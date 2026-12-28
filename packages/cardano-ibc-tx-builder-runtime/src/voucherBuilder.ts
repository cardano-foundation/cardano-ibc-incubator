import type { LucidEvolution, UTxO, OutRef } from '@lucid-evolution/lucid';
import {
  buildIbcDenomHashFromFullDenom,
  buildVoucherCip68Metadata,
  buildVoucherDenomHashFromFullDenom,
  buildVoucherUserTokenNameFromFullDenom,
  deriveVoucherReferenceAssetId,
  encodeVoucherCip68MetadataDatum,
  splitFullDenomTrace,
} from '@cardano-ibc/trace-registry';
import {
  buildReferenceMint,
  decodeTraceRegistryDatum,
  encodeTraceRegistryDatum,
  encodeTraceRegistryRedeemer,
  registrationBucket,
  TRACE_REGISTRY_LIMITS,
  type TraceRegistryUpdate,
  type VoucherRegistrations,
} from './voucherRegistration';

type LucidModule = typeof import('@lucid-evolution/lucid');
type Token = { policyId: string; name: string };
type Registry = { address: string; directory: Token; shardPolicyId: string };

export function validateRegistrationTrace(fullDenom: string): void {
  if (
    !/^transfer\/channel-(0|[1-9]\d*)\//.test(fullDenom) ||
    fullDenom.endsWith(' ') ||
    Buffer.from(fullDenom).toString() !== fullDenom
  ) {
    throw new Error('Expected a full voucher trace starting with transfer/channel-N/');
  }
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

export async function prepareRegistration(
  fullDenom: string,
  hash: string,
  trees: VoucherRegistrations,
  source: {
    Lucid: LucidModule;
    registry: () => Registry;
    reference: () => Promise<UTxO | undefined>;
    byUnit: (unit: string) => Promise<UTxO>;
    hashes: (bucket: number) => Promise<string[]>;
  },
): Promise<TraceRegistryUpdate> {
  async function thread(address: string, unit: string) {
    const utxo = await source.byUnit(unit);
    if (
      utxo.address !== address ||
      !utxo.datum ||
      utxo.datumHash ||
      utxo.assets[unit] !== 1n ||
      Object.keys(utxo.assets).some((k) => k !== 'lovelace' && k !== unit)
    ) {
      throw new Error('Invalid registration thread ' + unit);
    }
    return { utxo, datum: decodeTraceRegistryDatum(utxo.datum, source.Lucid) };
  }

  const key = hash.toLowerCase();
  if (buildVoucherDenomHashFromFullDenom(fullDenom) !== key)
    throw new Error('Voucher hash does not match denomination');
  const existing = await source.reference();
  if (existing) {
    return { kind: 'existing', traceRegistryMappingWitnessUtxos: [existing] };
  }
  validateRegistrationTrace(fullDenom);
  const registry = source.registry();
  const directory = await thread(registry.address, registry.directory.policyId + registry.directory.name);
  if (!('Directory' in directory.datum)) throw new Error('Expected the registration directory');
  const bucketIndex = registrationBucket(key);
  const bucket = directory.datum.Directory.buckets[bucketIndex];
  const shard = await thread(registry.address, registry.shardPolicyId + bucket.active_shard_name);
  if (!('Registered' in shard.datum)) throw new Error('Expected the registration root');
  const proof = await trees.prepare(key, shard.datum.Registered.root, () => source.hashes(bucketIndex));
  const Lucid = source.Lucid;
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

export async function registrationTransaction(
  lucid: LucidEvolution,
  Lucid: LucidModule,
  deployment: {
    validators: {
      voucherMetadata?: { address: string };
      mintVoucher: { scriptHash: string; refUtxo: OutRef };
      spendTraceRegistry?: { refUtxo: OutRef };
    };
    hostStateNFT: Token;
    packetState?: { configToken?: Token };
  },
  fullDenom: string,
  update: Extract<TraceRegistryUpdate, { kind: 'register' }>,
) {
  const { voucherMetadata, mintVoucher, spendTraceRegistry } = deployment.validators;
  const config = deployment.packetState?.configToken;
  if (!voucherMetadata || !spendTraceRegistry || !config) throw new Error('Missing registration deployment');
  const host = deployment.hostStateNFT;
  const [scripts, hostState, configuration] = await Promise.all([
    lucid.utxosByOutRef([mintVoucher.refUtxo, spendTraceRegistry.refUtxo]),
    lucid.utxoByUnit(host.policyId + host.name),
    lucid.utxoByUnit(config.policyId + config.name),
  ]);
  if (scripts.length !== 2) throw new Error('Missing voucher registration scripts');
  const unit = deriveVoucherReferenceAssetId(mintVoucher.scriptHash, buildVoucherDenomHashFromFullDenom(fullDenom));
  const metadata = buildVoucherCip68Metadata({
    ...splitFullDenomTrace(fullDenom),
    fullDenom,
    voucherTokenName: buildVoucherUserTokenNameFromFullDenom(fullDenom),
    voucherPolicyId: mintVoucher.scriptHash,
    ibcDenomHash: buildIbcDenomHashFromFullDenom(fullDenom),
  });
  return buildReferenceMint(
    lucid,
    Lucid,
    update,
    [...scripts, hostState, configuration],
    voucherMetadata.address,
    unit,
    encodeVoucherCip68MetadataDatum(metadata, Lucid),
  );
}
