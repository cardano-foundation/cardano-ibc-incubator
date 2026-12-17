import { requireMaxTxSize } from "@cardano-ibc/tx-builder-runtime/protocolParameters";
import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { TxBuilder, UTxO } from "@lucid-evolution/lucid";
import {
  PageRequest,
  PageResponse,
} from "@cardano-ibc/proto-types/build/cosmos/base/query/v1beta1/pagination";
import { MetricsService } from "../../health/metrics.service";
import {
  hashSha3_256,
} from "../../shared/helpers/hex";
import { decodeVerifiedVoucherCip68MetadataDatum } from "../../shared/helpers/cip68-voucher-metadata";
import { splitFullDenomTrace } from "../../shared/helpers/denom-trace";
import { paginate } from "../../shared/helpers/pagination";
import { deriveVoucherPresentation } from "../../shared/helpers/voucher-presentation";
import {
  buildIbcDenomHashFromFullDenom,
  buildVoucherDenomHashFromFullDenom,
  buildVoucherReferenceTokenNameFromDenomHash,
  buildVoucherUserTokenNameFromDenomHash,
  deriveVoucherReferenceAssetId,
  expectVoucherAssetName,
  VOUCHER_DENOM_HASH_HEX_LENGTH,
} from "../../shared/helpers/voucher-asset";
import { LucidService } from "../../shared/modules/lucid/lucid.service";
import {
  decodeTraceRegistryDatum,
  encodeTraceRegistryDatum,
  encodeTraceRegistryRedeemer,
  TRACE_REGISTRY_LIMITS,
  TraceRegistryDirectoryBucket,
  TraceRegistryDirectoryDatum,
  TraceRegistryShardDatum,
} from "../../shared/types/trace-registry";

type TraceRegistryTokenConfig = {
  policyId: string;
  name: string;
};

type TraceRegistryConfig = {
  address: string;
  shardPolicyId: string;
  directory: TraceRegistryTokenConfig;
};

type OnChainTraceEntry = {
  hash: string;
  fullDenom: string;
  bucketIndex: number;
  shardUtxo?: UTxO;
  shardTokenName?: string;
};

type LoadedBucketShard = {
  tokenName: string;
  tokenUnit: string;
  utxo: UTxO;
  datum: TraceRegistryShardDatum;
};

type TraceRegistryExistingProofContext = {
  kind: "existing";
  traceRegistryMappingWitnessUtxos: UTxO[];
};

type TraceRegistryAppendInsertContext = {
  kind: "append";
  traceRegistryDirectoryUtxo: UTxO;
  traceRegistryShardUtxo: UTxO;
  traceRegistryArchivedShardWitnessUtxos: UTxO[];
  encodedTraceRegistryRedeemer: string;
  encodedUpdatedTraceRegistryDatum: string;
};

type TraceRegistryRolloverInsertContext = {
  kind: "rollover";
  traceRegistryDirectoryUtxo: UTxO;
  traceRegistryShardUtxo: UTxO;
  traceRegistryArchivedShardWitnessUtxos: UTxO[];
  traceRegistryMintNonceUtxo: UTxO;
  encodedTraceRegistryDirectoryRedeemer: string;
  encodedUpdatedTraceRegistryDirectoryDatum: string;
  encodedTraceRegistryRedeemer: string;
  encodedArchivedTraceRegistryDatum: string;
  encodedNewActiveTraceRegistryDatum: string;
  newActiveTraceRegistryShardTokenUnit: string;
  encodedMintIdentifierRedeemer: string;
};

type TraceRegistryInsertContext =
  | TraceRegistryExistingProofContext
  | TraceRegistryAppendInsertContext
  | TraceRegistryRolloverInsertContext;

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

export type TraceRegistryShardStats = {
  tokenName: string;
  tokenUnit: string;
  entryCount: number;
  datumBytes: number;
  isActive: boolean;
};

export type TraceRegistryBucketStats = {
  bucketIndex: number;
  activeShardName: string;
  shardCount: number;
  rolloverCount: number;
  totalEntries: number;
  activeShardEntryCount: number;
  activeShardDatumBytes: number;
  shards: TraceRegistryShardStats[];
};

export type TraceRegistrySummary = {
  maxTxSize: number;
  txHeadroomBytes: number;
  projectedMaxShardDatumBytesUpperBound: number;
  protocolLimits: typeof TRACE_REGISTRY_LIMITS;
  totalEntries: number;
  buckets: TraceRegistryBucketStats[];
};

export type TraceRegistrySimulationSample = {
  step: number;
  voucherHash: string;
  fullDenom: string;
  rolledOver: boolean;
  activeShardSequence: number;
  activeShardEntryCount: number;
  activeShardDatumBytes: number;
};

export type TraceRegistryBucketGrowthSimulation = {
  sizeModel: "protocol-capacity";
  bucketIndex: number;
  simulatedInserts: number;
  admittedInserts: number;
  admissionExhausted: boolean;
  firstRejectedStep?: number;
  projectedRollovers: number;
  initialBucket: TraceRegistryBucketStats;
  projectedBucket: {
    totalEntries: number;
    shardCount: number;
    rolloverCount: number;
    activeShardSequence: number;
    activeShardEntryCount: number;
    activeShardDatumBytes: number;
  };
  sampleInserts: TraceRegistrySimulationSample[];
  maxTxSize: number;
  txHeadroomBytes: number;
  projectedMaxShardDatumBytesUpperBound: number;
};

const TRACE_REGISTRY_TX_SIZE_HEADROOM_BYTES = 1024;
const MAX_DENOM_PAGE_LIMIT = 100n;

/**
 * Canonical resolver for Cardano voucher reverse lookups.
 *
 * The trace registry is fully on-chain. The directory UTxO is the only source of
 * truth for which shard is currently writable for each bucket, and archived
 * shard token names remain discoverable there after rollovers.
 */
@Injectable()
export class DenomTraceService {
  constructor(
    private readonly logger: Logger,
    private readonly configService: ConfigService,
    private readonly lucidService: LucidService,
    @Optional() @Inject(MetricsService) private metricsService?: MetricsService,
  ) {}

  async prepareOnChainInsert(
    hash: string,
    fullDenom: string,
    opts?: { forceRollover?: boolean },
  ): Promise<TraceRegistryInsertContext> {
    const normalizedHash = hash.toLowerCase();
    const registry = this.getRequiredTraceRegistryConfig();
    const { utxo: directoryUtxo, datum: directoryDatum } = await this
      .loadDirectoryState(registry);

    // Existing mappings are proven with their immutable CIP-68 reference NFT.
    // The registry scan detects conflicts, but the proof placed in the tx has
    // constant size and does not grow with archived shard history.
    const existing = await this.findOnChainEntryByHash(
      normalizedHash,
      registry,
      directoryDatum,
    );
    if (existing) {
      if (existing.fullDenom !== fullDenom) {
        throw new Error(
          `Conflicting on-chain denom trace for hash ${normalizedHash}: existing=${existing.fullDenom}, incoming=${fullDenom}`,
        );
      }
      const mappingWitness = await this.loadExistingMappingWitness(
        normalizedHash,
        fullDenom,
      );
      return {
        kind: "existing",
        traceRegistryMappingWitnessUtxos: [mappingWitness],
      };
    }

    this.assertNewDenomWithinLimits(fullDenom);
    this.assertDirectoryWithinCapacity(directoryDatum);

    const bucketIndex = this.getBucketIndexForHash(normalizedHash);
    const bucket = this.getDirectoryBucket(directoryDatum, bucketIndex);
    const bucketShards = await this.loadBucketShardStates(
      registry,
      bucketIndex,
      bucket,
    );
    const activeShard = bucketShards.find((candidate) =>
      candidate.tokenName === bucket.active_shard_name
    );
    if (!activeShard) {
      throw new Error(
        `Active trace-registry shard ${bucket.active_shard_name} is missing for bucket ${bucketIndex}`,
      );
    }
    bucketShards.forEach((shard) => this.assertShardWithinCapacity(shard.datum));
    const archivedShardWitnessUtxos = bucketShards
      .filter((candidate) => candidate.tokenName !== bucket.active_shard_name)
      .map((candidate) => candidate.utxo);

    const updatedShardDatum: TraceRegistryShardDatum = {
      bucket_index: activeShard.datum.bucket_index,
      entries: [
        ...activeShard.datum.entries,
        {
          voucher_hash: normalizedHash,
          full_denom: fullDenom,
        },
      ],
    };
    const requiresRollover = !this.shardFitsCapacity(updatedShardDatum);

    if (!requiresRollover && !opts?.forceRollover) {
      return {
        kind: "append",
        traceRegistryDirectoryUtxo: directoryUtxo,
        traceRegistryShardUtxo: activeShard.utxo,
        traceRegistryArchivedShardWitnessUtxos: archivedShardWitnessUtxos,
        encodedTraceRegistryRedeemer: encodeTraceRegistryRedeemer(
          {
            InsertTrace: {
              voucher_hash: normalizedHash,
              full_denom: fullDenom,
            },
          },
          this.lucidService.LucidImporter,
        ),
        encodedUpdatedTraceRegistryDatum: encodeTraceRegistryDatum(
          {
            Shard: updatedShardDatum,
          },
          this.lucidService.LucidImporter,
        ),
      };
    }

    if (!requiresRollover) {
      throw new Error(
        "Trace-registry rollover was requested before the active shard reached its protocol capacity; " +
          "the append transaction exceeded a ledger budget below the configured safe bound",
      );
    }

    if (
      bucket.archived_shard_names.length >=
        TRACE_REGISTRY_LIMITS.maxArchivedShardsPerBucket
    ) {
      throw new Error(
        `Trace-registry bucket ${bucketIndex} has reached its admission limit ` +
          `(${TRACE_REGISTRY_LIMITS.maxArchivedShardsPerBucket} archived shards); ` +
          "new denominations in this bucket cannot be registered, but existing vouchers remain usable",
      );
    }

    const nonceUtxo = await this.selectUniqueIdentifierNonce(bucket);
    const newActiveShardName = this.generateIdentifierTokenName(nonceUtxo);
    const updatedDirectory: TraceRegistryDirectoryDatum = {
      buckets: directoryDatum.buckets.map((candidate) =>
        Number(candidate.bucket_index) === bucketIndex
          ? {
            bucket_index: candidate.bucket_index,
            active_shard_name: newActiveShardName,
            archived_shard_names: [
              ...candidate.archived_shard_names,
              candidate.active_shard_name,
            ],
          }
          : candidate
      ),
    };
    this.assertDirectoryWithinCapacity(updatedDirectory);

    const newActiveDatum: TraceRegistryShardDatum = {
      bucket_index: BigInt(bucketIndex),
      entries: [
        {
          voucher_hash: normalizedHash,
          full_denom: fullDenom,
        },
      ],
    };
    this.assertShardWithinCapacity(newActiveDatum);

    return {
      kind: "rollover",
      traceRegistryDirectoryUtxo: directoryUtxo,
      traceRegistryShardUtxo: activeShard.utxo,
      traceRegistryArchivedShardWitnessUtxos: archivedShardWitnessUtxos,
      traceRegistryMintNonceUtxo: nonceUtxo,
      encodedTraceRegistryDirectoryRedeemer: encodeTraceRegistryRedeemer(
        {
          AdvanceDirectory: {
            bucket_index: BigInt(bucketIndex),
            voucher_hash: normalizedHash,
            full_denom: fullDenom,
            previous_active_shard_name: bucket.active_shard_name,
            new_active_shard_name: newActiveShardName,
          },
        },
        this.lucidService.LucidImporter,
      ),
      encodedUpdatedTraceRegistryDirectoryDatum: encodeTraceRegistryDatum(
        {
          Directory: updatedDirectory,
        },
        this.lucidService.LucidImporter,
      ),
      encodedTraceRegistryRedeemer: encodeTraceRegistryRedeemer(
        {
          RolloverInsertTrace: {
            voucher_hash: normalizedHash,
            full_denom: fullDenom,
            new_active_shard_name: newActiveShardName,
          },
        },
        this.lucidService.LucidImporter,
      ),
      encodedArchivedTraceRegistryDatum: encodeTraceRegistryDatum(
        {
          Shard: activeShard.datum,
        },
        this.lucidService.LucidImporter,
      ),
      encodedNewActiveTraceRegistryDatum: encodeTraceRegistryDatum(
        {
          Shard: newActiveDatum,
        },
        this.lucidService.LucidImporter,
      ),
      newActiveTraceRegistryShardTokenUnit: registry.shardPolicyId +
        newActiveShardName,
      encodedMintIdentifierRedeemer: this.encodeIdentifierMintRedeemer(
        nonceUtxo,
      ),
    };
  }

  async shouldRolloverForUnsignedTx(unsignedTx: TxBuilder): Promise<boolean> {
    const protocolParameters =
      this.lucidService.lucid.config().protocolParameters;
    const maxTxSize = requireMaxTxSize(protocolParameters);
    if (!protocolParameters || protocolParameters.maxTxExMem <= 0n || protocolParameters.maxTxExSteps <= 0n ||
        typeof protocolParameters.maxTxExMem !== "bigint" || typeof protocolParameters.maxTxExSteps !== "bigint") {
      throw new Error("Missing or invalid ledger transaction execution limits");
    }
    const { maxTxExMem, maxTxExSteps } = protocolParameters;

    try {
      const budget = await this.lucidService.estimateUnsignedTxBudget(
        unsignedTx,
      );
      const exceedsTxSize =
        budget.unsignedSizeBytes >=
          maxTxSize - TRACE_REGISTRY_TX_SIZE_HEADROOM_BYTES;
      const exceedsExecutionUnits =
        budget.executionUnits.memory >= maxTxExMem ||
        budget.executionUnits.cpu >= maxTxExSteps;

      if (exceedsExecutionUnits) {
        this.logger.warn(
          `Trace-registry append candidate exceeds tx execution budget ` +
            `(mem=${budget.executionUnits.memory}/${maxTxExMem}, ` +
            `cpu=${budget.executionUnits.cpu}/${maxTxExSteps}); forcing rollover`,
        );
      }

      return exceedsTxSize || exceedsExecutionUnits;
    } catch (error) {
      if (
        this.isLikelyTxSizeError(error) ||
        this.isLikelyTxExecutionBudgetError(error)
      ) {
        return true;
      }
      throw error;
    }
  }

  async findByHash(hash: string): Promise<ResolvedDenomTrace | null> {
    const startTime = Date.now();

    try {
      const normalizedHash = this.normalizeVoucherDenomHash(hash);
      const onChainEntry = await this.findOnChainEntryByHash(normalizedHash);
      if (!onChainEntry) {
        return null;
      }
      return await this.materializeTrace(
        onChainEntry.hash,
        onChainEntry.fullDenom,
      );
    } catch (error) {
      this.logger.error(
        `Failed to find denom trace by hash ${hash}: ${error.message}`,
      );
      throw error;
    } finally {
      this.observeQueryDuration("findByHash", startTime);
    }
  }

  async findAll(
    pagination?: PageRequest,
  ): Promise<{ traces: ResolvedDenomTrace[]; pagination: PageResponse }> {
    const startTime = Date.now();

    try {
      // Page the decoded registry entries first so CIP-68 metadata is only
      // resolved for the denoms actually returned. Full denoms are unique
      // because each one determines its voucher hash.
      const page = paginate(
        await this.findAllOnChainEntries(),
        (entry) => entry.fullDenom,
        pagination,
        { maxLimit: MAX_DENOM_PAGE_LIMIT },
      );
      const traces = await Promise.all(
        page.items.map((entry) =>
          this.materializeTrace(entry.hash, entry.fullDenom)
        ),
      );
      return { traces, pagination: page.pagination };
    } catch (error) {
      this.logger.error(`Failed to find all denom traces: ${error.message}`);
      throw error;
    } finally {
      this.observeQueryDuration("findAll", startTime);
    }
  }

  async findByIbcDenomHash(
    denomHash: string,
  ): Promise<ResolvedDenomTrace | null> {
    const startTime = Date.now();

    try {
      const normalizedHash = denomHash.toLowerCase();
      const onChainEntries = await this.findAllOnChainEntries();
      const match = onChainEntries.find((entry) => {
        return this.computeIbcDenomHashFromFullDenom(entry.fullDenom) ===
          normalizedHash;
      });
      if (!match) {
        return null;
      }
      return await this.materializeTrace(match.hash, match.fullDenom);
    } catch (error) {
      this.logger.error(
        `Failed to find denom trace by ibc hash ${denomHash}: ${error.message}`,
      );
      throw error;
    } finally {
      this.observeQueryDuration("findByIbcDenomHash", startTime);
    }
  }

  async findByBaseDenom(baseDenom: string): Promise<ResolvedDenomTrace[]> {
    const startTime = Date.now();

    try {
      const entries = (await this.findAllOnChainEntries())
        .filter((entry) =>
          splitFullDenomTrace(entry.fullDenom).baseDenom === baseDenom
        )
        .sort((left, right) => left.fullDenom.localeCompare(right.fullDenom));
      return await Promise.all(
        entries.map((entry) =>
          this.materializeTrace(entry.hash, entry.fullDenom)
        ),
      );
    } catch (error) {
      this.logger.error(
        `Failed to find denom traces by base denom ${baseDenom}: ${error.message}`,
      );
      throw error;
    } finally {
      this.observeQueryDuration("findByBaseDenom", startTime);
    }
  }

  async getCount(): Promise<number> {
    try {
      return (await this.findAllOnChainEntries()).length;
    } catch (error) {
      this.logger.error(`Failed to get denom trace count: ${error.message}`);
      throw error;
    }
  }

  async getSummary(): Promise<TraceRegistrySummary> {
    const registry = this.getTraceRegistryConfig();
    if (!registry) {
      throw new Error("Trace registry is not configured in deployment config");
    }

    const directory = await this.loadDirectoryDatum(registry);
    const buckets = await Promise.all(
      directory.buckets.map((bucket) =>
        this.buildBucketStats(registry, bucket)
      ),
    );

    return {
      maxTxSize: this.getMaxTxSize(),
      txHeadroomBytes: TRACE_REGISTRY_TX_SIZE_HEADROOM_BYTES,
      projectedMaxShardDatumBytesUpperBound: this
        .getProjectedMaxShardDatumBytesUpperBound(),
      protocolLimits: TRACE_REGISTRY_LIMITS,
      totalEntries: buckets.reduce(
        (sum, bucket) => sum + bucket.totalEntries,
        0,
      ),
      buckets: buckets.sort((left, right) =>
        left.bucketIndex - right.bucketIndex
      ),
    };
  }

  async simulateBucketGrowth(
    bucketIndex: number,
    simulatedInserts: number,
  ): Promise<TraceRegistryBucketGrowthSimulation> {
    if (!Number.isInteger(bucketIndex) || bucketIndex < 0 || bucketIndex > 15) {
      throw new Error(
        `Trace-registry bucket index must be between 0 and 15, received ${bucketIndex}`,
      );
    }
    if (!Number.isInteger(simulatedInserts) || simulatedInserts < 0) {
      throw new Error(
        `simulatedInserts must be a non-negative integer, received ${simulatedInserts}`,
      );
    }

    const registry = this.getTraceRegistryConfig();
    if (!registry) {
      throw new Error("Trace registry is not configured in deployment config");
    }

    const summary = await this.getSummary();
    const initialBucket = summary.buckets.find((candidate) =>
      candidate.bucketIndex === bucketIndex
    );
    if (!initialBucket) {
      throw new Error(`Missing trace-registry bucket ${bucketIndex}`);
    }

    const directory = await this.loadDirectoryDatum(registry);
    const bucket = this.getDirectoryBucket(directory, bucketIndex);
    const activeShard = await this.loadShardDatumByUnit(
      registry.shardPolicyId + bucket.active_shard_name,
      bucketIndex,
    );
    const allEntries = await this.loadBucketEntries(registry, bucket);

    const projectedMaxShardDatumBytesUpperBound = this
      .getProjectedMaxShardDatumBytesUpperBound();
    const seenHashes = new Set(
      allEntries.map((entry) => entry.voucher_hash.toLowerCase()),
    );
    let projectedRollovers = 0;
    let admittedInserts = 0;
    let admissionExhausted = false;
    let firstRejectedStep: number | undefined;
    let activeShardSequence = 0;
    let activeEntries = [...activeShard.entries];
    const sampleInserts: TraceRegistrySimulationSample[] = [];

    for (let step = 1; step <= simulatedInserts; step += 1) {
      const synthetic = this.buildSyntheticTraceForBucket(
        bucketIndex,
        step,
        seenHashes,
      );
      const appendedEntries = [
        ...activeEntries,
        {
          voucher_hash: synthetic.voucherHash,
          full_denom: synthetic.fullDenom,
        },
      ];
      let activeShardDatumBytes = this.measureShardDatumBytes({
        bucket_index: BigInt(bucketIndex),
        entries: appendedEntries,
      });
      let rolledOver = false;

      if (
        appendedEntries.length > TRACE_REGISTRY_LIMITS.maxEntriesPerShard ||
        activeShardDatumBytes > projectedMaxShardDatumBytesUpperBound
      ) {
        if (
          initialBucket.rolloverCount + projectedRollovers >=
            TRACE_REGISTRY_LIMITS.maxArchivedShardsPerBucket
        ) {
          admissionExhausted = true;
          firstRejectedStep = step;
          break;
        }
        rolledOver = true;
        projectedRollovers += 1;
        activeShardSequence += 1;
        activeEntries = [
          {
            voucher_hash: synthetic.voucherHash,
            full_denom: synthetic.fullDenom,
          },
        ];
        activeShardDatumBytes = this.measureShardDatumBytes({
          bucket_index: BigInt(bucketIndex),
          entries: activeEntries,
        });
      } else {
        activeEntries = appendedEntries;
      }

      seenHashes.add(synthetic.voucherHash);
      admittedInserts += 1;
      if (sampleInserts.length < 5 || rolledOver || step == simulatedInserts) {
        sampleInserts.push({
          step,
          voucherHash: synthetic.voucherHash,
          fullDenom: synthetic.fullDenom,
          rolledOver,
          activeShardSequence,
          activeShardEntryCount: activeEntries.length,
          activeShardDatumBytes,
        });
      }
    }

    return {
      sizeModel: "protocol-capacity",
      bucketIndex,
      simulatedInserts,
      admittedInserts,
      admissionExhausted,
      ...(firstRejectedStep === undefined ? {} : { firstRejectedStep }),
      projectedRollovers,
      initialBucket,
      projectedBucket: {
        totalEntries: initialBucket.totalEntries + admittedInserts,
        shardCount: initialBucket.shardCount + projectedRollovers,
        rolloverCount: initialBucket.rolloverCount + projectedRollovers,
        activeShardSequence,
        activeShardEntryCount: activeEntries.length,
        activeShardDatumBytes: this.measureShardDatumBytes({
          bucket_index: BigInt(bucketIndex),
          entries: activeEntries,
        }),
      },
      sampleInserts,
      maxTxSize: summary.maxTxSize,
      txHeadroomBytes: summary.txHeadroomBytes,
      projectedMaxShardDatumBytesUpperBound,
    };
  }

  private observeQueryDuration(operation: string, startTime: number): void {
    const duration = (Date.now() - startTime) / 1000;
    this.metricsService?.denomTraceQueryDuration.observe(
      { operation },
      duration,
    );
  }

  private getTraceRegistryConfig(): TraceRegistryConfig | null {
    const deployment = this.configService.get("deployment") as {
      traceRegistry?: TraceRegistryConfig;
    } | undefined;
    if (
      !deployment?.traceRegistry?.address || !deployment.traceRegistry.directory
    ) {
      return null;
    }
    return deployment.traceRegistry;
  }

  private getRequiredTraceRegistryConfig(): TraceRegistryConfig {
    const registry = this.getTraceRegistryConfig();
    if (!registry) {
      throw new Error(
        "Trace registry deployment config is missing",
      );
    }
    return registry;
  }

  private getVoucherPolicyId(): string {
    return this.configService.get("deployment").validators.mintVoucher
      .scriptHash;
  }

  private getBucketIndexForHash(hash: string): number {
    if (!new RegExp(`^[0-9a-f]{${VOUCHER_DENOM_HASH_HEX_LENGTH}}$`, "i").test(hash)) {
      throw new Error(
        `Invalid voucher hash for trace-registry lookup: ${hash}`,
      );
    }
    return parseInt(hash[0], 16);
  }

  private normalizeVoucherDenomHash(hashOrTokenName: string): string {
    const normalized = hashOrTokenName.trim().toLowerCase();
    if (!normalized) {
      throw new Error("Voucher hash cannot be empty");
    }

    if (
      new RegExp(`^[0-9a-f]{${VOUCHER_DENOM_HASH_HEX_LENGTH}}$`, "i").test(
        normalized,
      )
    ) {
      return normalized;
    }

    return expectVoucherAssetName(normalized).voucherDenomHash;
  }

  private getMaxTxSize(): number {
    return requireMaxTxSize(this.lucidService.lucid.config().protocolParameters);
  }

  private isLikelyTxExecutionBudgetError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return message.includes("maximumExecutionUnits") ||
      message.includes("providedExecutionUnits") ||
      message.includes("execution budget") ||
      message.includes("ExUnits");
  }

  private getProjectedMaxShardDatumBytesUpperBound(): number {
    return TRACE_REGISTRY_LIMITS.maxShardDatumBytes;
  }

  private async findOnChainEntryByHash(
    hash: string,
    registryArg?: TraceRegistryConfig,
    directoryArg?: TraceRegistryDirectoryDatum,
  ): Promise<OnChainTraceEntry | null> {
    const registry = registryArg ?? this.getRequiredTraceRegistryConfig();

    const directoryDatum = directoryArg ?? await this.loadDirectoryDatum(registry);
    const bucketIndex = this.getBucketIndexForHash(hash);
    const bucket = this.getDirectoryBucket(directoryDatum, bucketIndex);
    const bucketShards = await this.loadBucketShardStates(
      registry,
      bucketIndex,
      bucket,
    );
    const matches = bucketShards.flatMap((shard) =>
      shard.datum.entries
        .filter((candidate) =>
          candidate.voucher_hash.toLowerCase() === hash.toLowerCase()
        )
        .map((entry) => ({
          entry,
          shard,
        }))
    );

    if (matches.length > 1) {
      throw new Error(
        `Duplicate trace-registry entries detected for hash ${hash.toLowerCase()} in bucket ${bucketIndex}`,
      );
    }
    if (matches.length === 1) {
      const [{ entry, shard }] = matches;
      return {
        hash: entry.voucher_hash.toLowerCase(),
        fullDenom: entry.full_denom,
        bucketIndex,
        shardUtxo: shard.utxo,
        shardTokenName: shard.tokenName,
      };
    }

    return null;
  }

  private async findAllOnChainEntries(): Promise<OnChainTraceEntry[]> {
    const registry = this.getRequiredTraceRegistryConfig();

    const directory = await this.loadDirectoryDatum(registry);
    const shardEntries = await Promise.all(
      directory.buckets.map(async (bucket) => {
        const shards = await this.loadBucketShardStates(
          registry,
          Number(bucket.bucket_index),
          bucket,
        );

        return shards.flatMap((shard) =>
          shard.datum.entries.map((entry) => ({
            hash: entry.voucher_hash.toLowerCase(),
            fullDenom: entry.full_denom,
            bucketIndex: Number(bucket.bucket_index),
          }))
        );
      }),
    );
    const entries = shardEntries.flat();
    const seen = new Set<string>();
    for (const entry of entries) {
      if (seen.has(entry.hash)) {
        throw new Error(
          `Duplicate trace-registry entries detected for hash ${entry.hash}`,
        );
      }
      seen.add(entry.hash);
    }

    return entries;
  }

  private async loadBucketShardStates(
    registry: TraceRegistryConfig,
    bucketIndex: number,
    bucket: TraceRegistryDirectoryBucket,
  ): Promise<LoadedBucketShard[]> {
    const tokenNames = [
      bucket.active_shard_name,
      ...bucket.archived_shard_names,
    ];
    const uniqueTokenNames = [...new Set(tokenNames)];

    return await Promise.all(
      uniqueTokenNames.map(async (tokenName) => {
        const tokenUnit = registry.shardPolicyId + tokenName;
        const utxo = await this.lucidService.findUtxoByUnit(tokenUnit);
        return {
          tokenName,
          tokenUnit,
          utxo,
          datum: this.loadShardDatumFromUtxo(
            utxo,
            bucketIndex,
            tokenUnit,
          ),
        };
      }),
    );
  }

  private async buildBucketStats(
    registry: TraceRegistryConfig,
    bucket: TraceRegistryDirectoryBucket,
  ): Promise<TraceRegistryBucketStats> {
    const loadedShards = await this.loadBucketShardStates(
      registry,
      Number(bucket.bucket_index),
      bucket,
    );
    const seen = new Set<string>();
    for (const shard of loadedShards) {
      for (const entry of shard.datum.entries) {
        const normalizedHash = entry.voucher_hash.toLowerCase();
        if (seen.has(normalizedHash)) {
          throw new Error(
            `Duplicate trace-registry entries detected for hash ${normalizedHash} in bucket ${Number(bucket.bucket_index)}`,
          );
        }
        seen.add(normalizedHash);
      }
    }
    const shards = loadedShards.map((shard) => ({
      tokenName: shard.tokenName,
      tokenUnit: shard.tokenUnit,
      entryCount: shard.datum.entries.length,
      datumBytes: this.measureShardDatumBytes(shard.datum),
      isActive: shard.tokenName === bucket.active_shard_name,
    }));
    const activeShard = shards.find((candidate) => candidate.isActive);
    if (!activeShard) {
      throw new Error(
        `Missing active trace-registry shard for bucket ${bucket.bucket_index.toString()}`,
      );
    }

    return {
      bucketIndex: Number(bucket.bucket_index),
      activeShardName: bucket.active_shard_name,
      shardCount: loadedShards.length,
      rolloverCount: bucket.archived_shard_names.length,
      totalEntries: shards.reduce((sum, shard) => sum + shard.entryCount, 0),
      activeShardEntryCount: activeShard.entryCount,
      activeShardDatumBytes: activeShard.datumBytes,
      shards,
    };
  }

  private async loadBucketEntries(
    registry: TraceRegistryConfig,
    bucket: TraceRegistryDirectoryBucket,
  ): Promise<TraceRegistryShardDatum["entries"]> {
    const tokenNames = [
      ...new Set([bucket.active_shard_name, ...bucket.archived_shard_names]),
    ];
    const shards = await Promise.all(
      tokenNames.map((tokenName) =>
        this.loadShardDatumByUnit(
          registry.shardPolicyId + tokenName,
          Number(bucket.bucket_index),
        )
      ),
    );

    return shards.flatMap((shard) => shard.entries);
  }

  private buildSyntheticTraceForBucket(
    bucketIndex: number,
    step: number,
    seenHashes: Set<string>,
  ): { voucherHash: string; fullDenom: string } {
    let attempt = 0;
    while (true) {
      const fullDenom =
        `transfer/channel-${bucketIndex}/denom-registry-benchmark-${step}-${attempt}`;
      const voucherHash = this.computeVoucherHashFromFullDenom(fullDenom);
      if (
        this.getBucketIndexForHash(voucherHash) === bucketIndex &&
        !seenHashes.has(voucherHash)
      ) {
        return { voucherHash, fullDenom };
      }
      attempt += 1;
    }
  }

  private async loadDirectoryState(
    registry: TraceRegistryConfig,
  ): Promise<{ utxo: UTxO; datum: TraceRegistryDirectoryDatum }> {
    const directoryUnit = registry.directory.policyId + registry.directory.name;
    const directoryUtxo = await this.lucidService.findUtxoByUnit(directoryUnit);
    if (!directoryUtxo.datum) {
      throw new Error("Trace-registry directory is missing inline datum");
    }

    const decoded = decodeTraceRegistryDatum(
      directoryUtxo.datum,
      this.lucidService.LucidImporter,
    );
    if (!("Directory" in decoded)) {
      throw new Error(
        "Trace-registry directory UTxO does not carry a directory datum",
      );
    }

    return {
      utxo: directoryUtxo,
      datum: decoded.Directory,
    };
  }

  private async loadDirectoryDatum(
    registry: TraceRegistryConfig,
  ): Promise<TraceRegistryDirectoryDatum> {
    return (await this.loadDirectoryState(registry)).datum;
  }

  private getDirectoryBucket(
    directory: TraceRegistryDirectoryDatum,
    bucketIndex: number,
  ): TraceRegistryDirectoryBucket {
    const bucket = directory.buckets.find((candidate) =>
      Number(candidate.bucket_index) === bucketIndex
    );
    if (!bucket) {
      throw new Error(`Missing trace-registry directory bucket ${bucketIndex}`);
    }
    return bucket;
  }

  private async loadShardDatumByUnit(
    unit: string,
    expectedBucketIndex: number,
  ) {
    const shardUtxo = await this.lucidService.findUtxoByUnit(unit);
    return this.loadShardDatumFromUtxo(shardUtxo, expectedBucketIndex, unit);
  }

  private loadShardDatumFromUtxo(
    shardUtxo: UTxO,
    expectedBucketIndex: number,
    unit: string,
  ) {
    if (!shardUtxo.datum) {
      throw new Error(`Trace-registry shard ${unit} is missing inline datum`);
    }

    const decoded = decodeTraceRegistryDatum(
      shardUtxo.datum,
      this.lucidService.LucidImporter,
    );
    if (!("Shard" in decoded)) {
      throw new Error(
        `Trace-registry shard ${unit} does not carry a shard datum`,
      );
    }
    if (Number(decoded.Shard.bucket_index) !== expectedBucketIndex) {
      throw new Error(
        `Trace-registry shard datum mismatch: expected bucket ${expectedBucketIndex}, found ${decoded.Shard.bucket_index.toString()}`,
      );
    }
    return decoded.Shard;
  }

  private assertNewDenomWithinLimits(fullDenom: string): void {
    const fullDenomBytes = Buffer.byteLength(fullDenom, "utf8");
    if (
      fullDenomBytes === 0 ||
      fullDenomBytes > TRACE_REGISTRY_LIMITS.maxFullDenomBytes
    ) {
      throw new Error(
        `New voucher denomination is ${fullDenomBytes} UTF-8 bytes; ` +
          `the trace-registry limit is ${TRACE_REGISTRY_LIMITS.maxFullDenomBytes}`,
      );
    }

    const trace = splitFullDenomTrace(fullDenom);
    const traceHops = trace.path === "" ? 0 : trace.path.split("/").length / 2;
    if (traceHops > TRACE_REGISTRY_LIMITS.maxTraceHops) {
      throw new Error(
        `New voucher denomination has ${traceHops} trace hops; ` +
          `the trace-registry limit is ${TRACE_REGISTRY_LIMITS.maxTraceHops}`,
      );
    }
  }

  private assertDirectoryWithinCapacity(
    directory: TraceRegistryDirectoryDatum,
  ): void {
    const directoryBytes = this.measureDirectoryDatumBytes(directory);
    if (directory.buckets.length > TRACE_REGISTRY_LIMITS.bucketCount) {
      throw new Error(
        `Trace-registry directory has ${directory.buckets.length} buckets; ` +
          `the protocol limit is ${TRACE_REGISTRY_LIMITS.bucketCount}`,
      );
    }
    if (directoryBytes > TRACE_REGISTRY_LIMITS.maxDirectoryDatumBytes) {
      throw new Error(
        `Trace-registry directory datum is ${directoryBytes} bytes; ` +
          `the protocol limit is ${TRACE_REGISTRY_LIMITS.maxDirectoryDatumBytes}`,
      );
    }

    const bucketIndices = new Set<number>();
    for (const bucket of directory.buckets) {
      const bucketIndex = Number(bucket.bucket_index);
      if (
        !Number.isInteger(bucketIndex) ||
        bucketIndex < 0 ||
        bucketIndex >= TRACE_REGISTRY_LIMITS.bucketCount ||
        bucketIndices.has(bucketIndex)
      ) {
        throw new Error(
          `Trace-registry directory contains an invalid or duplicate bucket index ${bucketIndex}`,
        );
      }
      bucketIndices.add(bucketIndex);

      if (
        bucket.archived_shard_names.length >
          TRACE_REGISTRY_LIMITS.maxArchivedShardsPerBucket
      ) {
        throw new Error(
          `Trace-registry bucket ${bucketIndex} has ${bucket.archived_shard_names.length} archived shards; ` +
            `the protocol limit is ${TRACE_REGISTRY_LIMITS.maxArchivedShardsPerBucket}`,
        );
      }

      const shardNames = [
        bucket.active_shard_name,
        ...bucket.archived_shard_names,
      ];
      const normalizedNames = shardNames.map((name) => name.toLowerCase());
      if (new Set(normalizedNames).size !== normalizedNames.length) {
        throw new Error(
          `Trace-registry bucket ${bucketIndex} contains duplicate shard token names`,
        );
      }
      for (const name of shardNames) {
        if (
          !/^[0-9a-f]+$/i.test(name) ||
          name.length % 2 !== 0 ||
          name.length > 64
        ) {
          throw new Error(
            `Trace-registry bucket ${bucketIndex} contains an invalid shard token name`,
          );
        }
      }
    }
  }

  private shardFitsCapacity(shard: TraceRegistryShardDatum): boolean {
    return shard.entries.length <= TRACE_REGISTRY_LIMITS.maxEntriesPerShard &&
      this.measureShardDatumBytes(shard) <=
        TRACE_REGISTRY_LIMITS.maxShardDatumBytes;
  }

  private assertShardWithinCapacity(shard: TraceRegistryShardDatum): void {
    const bucketIndex = Number(shard.bucket_index);
    if (
      !Number.isInteger(bucketIndex) ||
      bucketIndex < 0 ||
      bucketIndex >= TRACE_REGISTRY_LIMITS.bucketCount
    ) {
      throw new Error(
        `Trace-registry shard has invalid bucket index ${bucketIndex}`,
      );
    }

    const datumBytes = this.measureShardDatumBytes(shard);
    if (
      shard.entries.length > TRACE_REGISTRY_LIMITS.maxEntriesPerShard ||
      datumBytes > TRACE_REGISTRY_LIMITS.maxShardDatumBytes
    ) {
      throw new Error(
        `Trace-registry shard ${bucketIndex} exceeds protocol capacity ` +
          `(entries=${shard.entries.length}/${TRACE_REGISTRY_LIMITS.maxEntriesPerShard}, ` +
          `datumBytes=${datumBytes}/${TRACE_REGISTRY_LIMITS.maxShardDatumBytes})`,
      );
    }
  }

  private async loadExistingMappingWitness(
    voucherDenomHash: string,
    fullDenom: string,
  ): Promise<UTxO> {
    const voucherPolicyId = this.getVoucherPolicyId();
    const referenceAssetId = deriveVoucherReferenceAssetId(
      voucherPolicyId,
      voucherDenomHash,
    );
    let utxo: UTxO;
    try {
      utxo = await this.lucidService.findUtxoByUnit(referenceAssetId);
    } catch (error) {
      throw new Error(
        `Existing trace-registry mapping ${voucherDenomHash} is missing its immutable ` +
          `CIP-68 reference NFT ${referenceAssetId}: ${error.message}`,
      );
    }
    if (!utxo.datum) {
      throw new Error(
        `Existing trace-registry mapping ${voucherDenomHash} has no CIP-68 metadata datum`,
      );
    }

    const trace = splitFullDenomTrace(fullDenom);
    try {
      decodeVerifiedVoucherCip68MetadataDatum(
        utxo.datum,
        {
          path: trace.path,
          baseDenom: trace.baseDenom,
          fullDenom,
          voucherTokenName: buildVoucherUserTokenNameFromDenomHash(
            voucherDenomHash,
          ),
          voucherPolicyId,
          ibcDenomHash: this.computeIbcDenomHashFromFullDenom(fullDenom),
        },
        this.lucidService.LucidImporter,
      );
    } catch (error) {
      throw new Error(
        `Existing trace-registry mapping ${voucherDenomHash} has invalid CIP-68 metadata: ${error.message}`,
      );
    }

    return utxo;
  }

  private async materializeTrace(
    hash: string,
    fullDenom: string,
  ): Promise<ResolvedDenomTrace> {
    const trace = splitFullDenomTrace(fullDenom);
    const voucherPolicyId = this.getVoucherPolicyId();
    const voucherTokenName = buildVoucherUserTokenNameFromDenomHash(hash);
    const voucherReferenceTokenName = buildVoucherReferenceTokenNameFromDenomHash(
      hash,
    );
    const referenceAssetId = deriveVoucherReferenceAssetId(
      voucherPolicyId,
      hash,
    );
    const presentation = deriveVoucherPresentation(fullDenom, trace.baseDenom);
    const metadata = await this.resolveVoucherMetadata(hash, fullDenom);

    return {
      hash: hash.toLowerCase(),
      path: trace.path,
      base_denom: trace.baseDenom,
      full_denom: fullDenom,
      voucher_token_name: voucherTokenName,
      voucher_reference_token_name: voucherReferenceTokenName,
      voucher_policy_id: voucherPolicyId,
      ibc_denom_hash: this.computeIbcDenomHashFromFullDenom(fullDenom),
      cip68_reference_asset_id: referenceAssetId,
      name: metadata?.name ?? presentation.displayName,
      description: metadata?.description ?? presentation.displayDescription,
      ticker: metadata?.ticker ?? presentation.displaySymbol,
      ...(typeof metadata?.version === "number"
        ? { metadata_version: metadata.version }
        : {}),
      ...(typeof metadata?.decimals === "number"
        ? { decimals: metadata.decimals }
        : {}),
      ...(metadata?.url ? { url: metadata.url } : {}),
      ...(metadata?.logo ? { logo: metadata.logo } : {}),
    };
  }

  private computeIbcDenomHashFromFullDenom(fullDenom: string): string {
    return buildIbcDenomHashFromFullDenom(fullDenom);
  }

  private computeVoucherHashFromFullDenom(fullDenom: string): string {
    return buildVoucherDenomHashFromFullDenom(fullDenom).toLowerCase();
  }

  private async resolveVoucherMetadata(
    voucherDenomHash: string,
    fullDenom: string,
  ): Promise<ReturnType<typeof decodeVerifiedVoucherCip68MetadataDatum> | null> {
    const trace = splitFullDenomTrace(fullDenom);
    const voucherPolicyId = this.getVoucherPolicyId();
    const referenceAssetId = deriveVoucherReferenceAssetId(
      voucherPolicyId,
      voucherDenomHash,
    );

    try {
      const utxo = await this.lucidService.findUtxoByUnit(referenceAssetId);
      if (!utxo?.datum) {
        return null;
      }
      return decodeVerifiedVoucherCip68MetadataDatum(
        utxo.datum,
        {
          path: trace.path,
          baseDenom: trace.baseDenom,
          fullDenom,
          voucherTokenName: buildVoucherUserTokenNameFromDenomHash(
            voucherDenomHash,
          ),
          voucherPolicyId,
          ibcDenomHash: this.computeIbcDenomHashFromFullDenom(fullDenom),
        },
        this.lucidService.LucidImporter,
      );
    } catch (error) {
      this.logger.warn(
        `Failed to resolve CIP-68 voucher metadata for ${referenceAssetId}: ${error.message}`,
      );
      return null;
    }
  }

  private measureShardDatumBytes(shardDatum: TraceRegistryShardDatum): number {
    return (
      encodeTraceRegistryDatum(
        {
          Shard: shardDatum,
        },
        this.lucidService.LucidImporter,
      ).length / 2
    );
  }

  private measureDirectoryDatumBytes(
    directoryDatum: TraceRegistryDirectoryDatum,
  ): number {
    return (
      encodeTraceRegistryDatum(
        {
          Directory: directoryDatum,
        },
        this.lucidService.LucidImporter,
      ).length / 2
    );
  }

  private async selectUniqueIdentifierNonce(
    bucket: TraceRegistryDirectoryBucket,
  ): Promise<UTxO> {
    const walletUtxos = await this.lucidService.lucid.wallet().getUtxos();
    if (walletUtxos.length === 0) {
      throw new Error(
        "Trace-registry rollover requires a selected wallet with at least one spendable UTxO",
      );
    }

    const reserved = new Set(
      [bucket.active_shard_name, ...bucket.archived_shard_names].map((name) =>
        name.toLowerCase()
      ),
    );
    const candidate = walletUtxos.find((utxo) =>
      !reserved.has(this.generateIdentifierTokenName(utxo).toLowerCase())
    );
    if (!candidate) {
      throw new Error(
        "Unable to derive a fresh trace-registry shard identifier from the selected wallet UTxOs",
      );
    }
    return candidate;
  }

  private generateIdentifierTokenName(utxo: UTxO): string {
    const { Data } = this.lucidService.LucidImporter;
    const OutputReferenceSchema = Data.Object({
      transaction_id: Data.Bytes(),
      output_index: Data.Integer(),
    });

    // The identifier policy hashes the non-canonical OutputReference CBOR bytes,
    // so we must mirror that exact encoding here instead of using canonical CBOR.
    const serialized = Data.to(
      {
        transaction_id: utxo.txHash,
        output_index: BigInt(utxo.outputIndex),
      },
      OutputReferenceSchema as unknown as {
        transaction_id: string;
        output_index: bigint;
      },
    );

    return hashSha3_256(serialized);
  }

  private encodeIdentifierMintRedeemer(utxo: UTxO): string {
    const { Data } = this.lucidService.LucidImporter;
    const OutputReferenceSchema = Data.Object({
      transaction_id: Data.Bytes(),
      output_index: Data.Integer(),
    });

    return Data.to(
      {
        transaction_id: utxo.txHash,
        output_index: BigInt(utxo.outputIndex),
      },
      OutputReferenceSchema as unknown as {
        transaction_id: string;
        output_index: bigint;
      },
    );
  }

  private isLikelyTxSizeError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    const normalized = message.toLowerCase();

    return [
      "max transaction size",
      "maximum transaction size",
      "transaction too large",
      "max tx size",
      "tx too large",
      "maximum transaction size exceeded",
    ].some((pattern) => normalized.includes(pattern));
  }
}
