import { readVoucherReferences, voucherReferenceHash, type Cip68VoucherMetadata } from '@cardano-ibc/trace-registry';
import { registrationBucket, VoucherRegistrations } from '@cardano-ibc/tx-builder-runtime/voucherRegistration';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PageRequest, PageResponse } from '@cardano-ibc/proto-types/build/cosmos/base/query/v1beta1/pagination';
import { MetricsService } from '../../health/metrics.service';
import { splitFullDenomTrace } from '../../shared/helpers/denom-trace';
import { paginate } from '../../shared/helpers/pagination';
import {
  buildIbcDenomHashFromFullDenom,
  buildVoucherDenomHashFromFullDenom,
  buildVoucherReferenceTokenNameFromDenomHash,
  buildVoucherUserTokenNameFromDenomHash,
  deriveVoucherReferenceAssetId,
  expectVoucherAssetName,
  VOUCHER_DENOM_HASH_HEX_LENGTH,
} from '../../shared/helpers/voucher-asset';
import { LucidService } from '../../shared/modules/lucid/lucid.service';
import {
  decodeTraceRegistryDatum,
  encodeTraceRegistryDatum,
  encodeTraceRegistryRedeemer,
  TRACE_REGISTRY_LIMITS,
  type TraceRegistryUpdate,
} from '../../shared/types/trace-registry';

type TraceRegistryTokenConfig = {
  policyId: string;
  name: string;
};

type TraceRegistryConfig = {
  address: string;
  shardPolicyId: string;
  directory: TraceRegistryTokenConfig;
};

export type ResolvedDenomTrace = {
  hash: string;
  path: string;
  base_denom: string;
  full_denom: string;
  voucher_token_name: string;
  voucher_reference_token_name: string;
  voucher_policy_id: string;
  ibc_denom_hash: string;
  cip68_reference_asset_id: string;
  metadata_version?: number;
  name: string;
  description: string;
  ticker?: string;
  decimals?: number;
  url?: string;
  logo?: string;
};

type VerifiedReference = {
  voucher_hash: string;
  full_denom: string;
  metadata: Cip68VoucherMetadata;
};

const MAX_DENOM_PAGE_LIMIT = 100n;
const DATUM_BATCH_SIZE = 16;

@Injectable()
export class DenomTraceService {
  constructor(
    private readonly logger: Logger,
    private readonly configService: ConfigService,
    private readonly lucidService: LucidService,
    @Optional() @Inject(MetricsService) private metricsService?: MetricsService,
  ) {}

  private readonly registrations = new VoucherRegistrations();

  private verified = new Map<string, VerifiedReference>();
  private refresh?: Promise<VerifiedReference[]>;

  private metadataAddress(): string {
    const address = this.configService.get('deployment').validators.voucherMetadata?.address;
    if (!address) throw new Error('Voucher metadata script address is missing');
    return address;
  }

  private async exactReference(hash: string) {
    const address = this.metadataAddress();
    const policy = this.getVoucherPolicyId();
    // Only a successful empty exact query can start registration.
    const unit = deriveVoucherReferenceAssetId(policy, hash);
    const outputs = await this.lucidService.lucid.utxosAtWithUnit(address, unit);
    return readVoucherReferences(outputs, policy, address, this.lucidService.LucidImporter, hash)[0];
  }

  private async liveReferences(resolveHashes: boolean, bucket?: number) {
    const address = this.metadataAddress();
    const policy = this.getVoucherPolicyId();
    const outputs = await this.lucidService.findPolicyOutputs(address, policy, resolveHashes);
    const live = new Map<string, (typeof outputs)[number]>();
    for (const output of outputs) {
      const hash = voucherReferenceHash(output, policy, address);
      if (!hash || (bucket !== undefined && registrationBucket(hash) !== bucket)) continue;
      if (live.has(hash)) throw new Error('Duplicate voucher reference NFT');
      if (!output.inlineHash || !/^[0-9a-f]{64}$/.test(output.inlineHash)) {
        throw new Error('Voucher reference NFT requires an inline datum');
      }
      live.set(hash, output);
    }
    return { address, policy, live };
  }

  private references() {
    this.refresh ??= this.refreshReferences().finally(() => {
      this.refresh = undefined;
    });
    return this.refresh;
  }

  private async refreshReferences() {
    const { address, policy, live } = await this.liveReferences(this.verified.size === 0);
    const next = new Map<string, VerifiedReference>();
    // A rollback can replace a voucher even when the inventory count is unchanged.
    // Only reuse a verification while its exact output is still unspent.
    const pending = [];
    for (const [hash, output] of live) {
      const key = [address, policy, hash, output.txHash, output.outputIndex, output.inlineHash].join(':');
      const cached = this.verified.get(key);
      if (cached) next.set(key, cached);
      else pending.push({ key, hash, output });
    }

    // Kupo normally returns all cold datums in the matches response. Bound
    // requests for new outputs and providers that omit the resolved bytes.
    for (let i = 0; i < pending.length; i += DATUM_BATCH_SIZE) {
      const batch = pending.slice(i, i + DATUM_BATCH_SIZE);
      const results = await Promise.allSettled(batch.map(async ({ key, hash, output }) => {
        const datum = await output.loadDatum();
        const [entry] = readVoucherReferences(
          [{ address, assets: output.assets, datum }],
          policy,
          address,
          this.lucidService.LucidImporter,
          hash,
        );
        next.set(key, { voucher_hash: hash, full_denom: entry.full_denom, metadata: entry.metadata });
      }));
      const error = results.find((result) => result.status === 'rejected');
      if (error) throw error.reason;
    }
    this.verified = next;
    return [...next.values()];
  }

  private async thread(address: string, unit: string) {
    const utxo = await this.lucidService.findUtxoByUnit(unit);
    if (
      utxo.address !== address ||
      !utxo.datum ||
      utxo.datumHash ||
      utxo.assets[unit] !== 1n ||
      Object.keys(utxo.assets).some((k) => k !== 'lovelace' && k !== unit)
    ) {
      throw new Error('Invalid registration thread ' + unit);
    }
    return { utxo, datum: decodeTraceRegistryDatum(utxo.datum, this.lucidService.LucidImporter) };
  }

  async prepareOnChainInsert(hash: string, fullDenom: string): Promise<TraceRegistryUpdate> {
    const key = hash.toLowerCase();
    if (buildVoucherDenomHashFromFullDenom(fullDenom) !== key)
      throw new Error('Voucher hash does not match denomination');
    const existing = await this.exactReference(key);
    if (existing) {
      if (existing.full_denom !== fullDenom) throw new Error('Conflicting voucher trace');
      return { kind: 'existing', traceRegistryMappingWitnessUtxos: [existing.output] };
    }
    this.assertNewDenomWithinLimits(fullDenom);
    const registry = this.getRequiredTraceRegistryConfig();
    const directory = await this.thread(registry.address, registry.directory.policyId + registry.directory.name);
    if (!('Directory' in directory.datum)) throw new Error('Expected the registration directory');
    const bucketIndex = registrationBucket(key);
    const bucket = directory.datum.Directory.buckets[bucketIndex];
    const shard = await this.thread(registry.address, registry.shardPolicyId + bucket.active_shard_name);
    if (!('Registered' in shard.datum)) throw new Error('Expected the registration root');
    const proof = await this.registrations.prepare(key, shard.datum.Registered.root, () =>
      this.registrationHashes(bucketIndex),
    );
    const Lucid = this.lucidService.LucidImporter;
    return {
      kind: 'register',
      traceRegistryDirectoryUtxo: directory.utxo,
      traceRegistryShardUtxo: shard.utxo,
      encodedTraceRegistryRedeemer: encodeTraceRegistryRedeemer(
        { voucher_hash: key, full_denom: fullDenom, ...proof },
        Lucid,
      ),
      encodedUpdatedTraceRegistryDatum: encodeTraceRegistryDatum({ Registered: { root: proof.root } }, Lucid),
    };
  }

  async registrationHashes(bucket?: number): Promise<string[]> {
    // The tree commits only to NFT names. VoucherRegistrations verifies the
    // reconstructed bucket against the spent root before constructing a proof.
    const { live } = await this.liveReferences(false, bucket);
    const hashes = [...live.keys()];
    const benchmarkPolicy =
      this.configService.get('deployment').validators.mintTraceRegistryBenchmarkVoucher?.scriptHash;
    if (benchmarkPolicy) {
      // Local benchmarks leave synthetic marker tokens at a dedicated sink.
      const address = this.lucidService.LucidImporter.credentialToAddress('Custom', {
        type: 'Key',
        hash: '11'.repeat(28),
      });
      for (const output of await this.lucidService.findUtxoAt(address)) {
        for (const unit of Object.keys(output.assets)) {
          if (!unit.startsWith(benchmarkPolicy)) continue;
          const hash = unit.slice(benchmarkPolicy.length);
          if (bucket === undefined || registrationBucket(hash) === bucket) hashes.push(hash);
        }
      }
    }
    return hashes;
  }

  async findByHash(hash: string): Promise<ResolvedDenomTrace | null> {
    return this.measure('findByHash', async () => {
      const match = await this.exactReference(this.normalizeVoucherDenomHash(hash));
      return match ? this.materializeTrace(match) : null;
    });
  }

  async findAll(pagination?: PageRequest): Promise<{ traces: ResolvedDenomTrace[]; pagination: PageResponse }> {
    return this.measure('findAll', async () => {
      const page = paginate(await this.references(), (entry) => entry.full_denom, pagination, {
        maxLimit: MAX_DENOM_PAGE_LIMIT,
      });
      return { traces: page.items.map((item) => this.materializeTrace(item)), pagination: page.pagination };
    });
  }

  async findByIbcDenomHash(denomHash: string): Promise<ResolvedDenomTrace | null> {
    return this.measure('findByIbcDenomHash', async () => {
      const match = (await this.references()).find(
        (item) => item.metadata.extra.ibcDenomHash === denomHash.toLowerCase(),
      );
      return match ? this.materializeTrace(match) : null;
    });
  }

  async findByBaseDenom(baseDenom: string): Promise<ResolvedDenomTrace[]> {
    return this.measure('findByBaseDenom', async () =>
      (await this.references())
        .filter((item) => item.metadata.extra.baseDenom === baseDenom)
        .sort((a, b) => a.full_denom.localeCompare(b.full_denom))
        .map((item) => this.materializeTrace(item)),
    );
  }

  async getCount() {
    return (await this.references()).length;
  }

  private async measure<T>(operation: string, query: () => Promise<T>): Promise<T> {
    const start = Date.now();
    try {
      return await query();
    } catch (error) {
      this.logger.error('Voucher lookup failed in ' + operation, error);
      throw error;
    } finally {
      this.metricsService?.denomTraceQueryDuration.observe({ operation }, (Date.now() - start) / 1000);
    }
  }

  private getTraceRegistryConfig(): TraceRegistryConfig | null {
    const deployment = this.configService.get('deployment') as
      | {
          traceRegistry?: TraceRegistryConfig;
        }
      | undefined;
    if (!deployment?.traceRegistry?.address || !deployment.traceRegistry.directory) {
      return null;
    }
    return deployment.traceRegistry;
  }

  private getRequiredTraceRegistryConfig(): TraceRegistryConfig {
    const registry = this.getTraceRegistryConfig();
    if (!registry) {
      throw new Error('Trace registry deployment config is missing');
    }
    return registry;
  }

  private getVoucherPolicyId(): string {
    return this.configService.get('deployment').validators.mintVoucher.scriptHash;
  }

  private normalizeVoucherDenomHash(hashOrTokenName: string): string {
    const normalized = hashOrTokenName.trim().toLowerCase();
    if (!normalized) {
      throw new Error('Voucher hash cannot be empty');
    }

    if (new RegExp(`^[0-9a-f]{${VOUCHER_DENOM_HASH_HEX_LENGTH}}$`, 'i').test(normalized)) {
      return normalized;
    }

    return expectVoucherAssetName(normalized).voucherDenomHash;
  }

  private assertNewDenomWithinLimits(fullDenom: string): void {
    const fullDenomBytes = Buffer.byteLength(fullDenom, 'utf8');
    if (fullDenomBytes === 0 || fullDenomBytes > TRACE_REGISTRY_LIMITS.maxFullDenomBytes) {
      throw new Error(
        `New voucher denomination is ${fullDenomBytes} UTF-8 bytes; ` +
          `the trace-registry limit is ${TRACE_REGISTRY_LIMITS.maxFullDenomBytes}`,
      );
    }

    const trace = splitFullDenomTrace(fullDenom);
    const traceHops = trace.path === '' ? 0 : trace.path.split('/').length / 2;
    if (traceHops > TRACE_REGISTRY_LIMITS.maxTraceHops) {
      throw new Error(
        `New voucher denomination has ${traceHops} trace hops; ` +
          `the trace-registry limit is ${TRACE_REGISTRY_LIMITS.maxTraceHops}`,
      );
    }
  }

  private materializeTrace(entry: VerifiedReference): ResolvedDenomTrace {
    const { voucher_hash: hash, full_denom: fullDenom, metadata } = entry;
    const trace = splitFullDenomTrace(fullDenom);
    const voucherPolicyId = this.getVoucherPolicyId();
    const voucherTokenName = buildVoucherUserTokenNameFromDenomHash(hash);
    const voucherReferenceTokenName = buildVoucherReferenceTokenNameFromDenomHash(hash);
    const referenceAssetId = deriveVoucherReferenceAssetId(voucherPolicyId, hash);
    return {
      hash: hash.toLowerCase(),
      path: trace.path,
      base_denom: trace.baseDenom,
      full_denom: fullDenom,
      voucher_token_name: voucherTokenName,
      voucher_reference_token_name: voucherReferenceTokenName,
      voucher_policy_id: voucherPolicyId,
      ibc_denom_hash: buildIbcDenomHashFromFullDenom(fullDenom),
      cip68_reference_asset_id: referenceAssetId,
      name: metadata.name,
      description: metadata.description,
      ticker: metadata.ticker,
      ...(typeof metadata.version === 'number' ? { metadata_version: metadata.version } : {}),
      ...(typeof metadata.decimals === 'number' ? { decimals: metadata.decimals } : {}),
      ...(metadata.url ? { url: metadata.url } : {}),
      ...(metadata.logo ? { logo: metadata.logo } : {}),
    };
  }
}
