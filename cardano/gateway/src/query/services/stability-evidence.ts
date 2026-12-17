import { Logger } from '@nestjs/common';
import {
  ClientState as ProbabilisticClientState,
  PoolProductionHistory,
} from '@cardano-ibc/proto-types/ibc/lightclients/probabilistic/v1/probabilistic';
import { settlementReferenceForEpoch } from './settlement-credit';
import { productionAtAnchor } from './pool-production';
import {
  GATEWAY_GRPC_ERROR_CODE,
  gatewayGrpcError,
  GrpcFailedPreconditionException,
  GrpcInternalException,
  GrpcInvalidArgumentException,
  GrpcNotFoundException,
} from '~@/exception/grpc_exceptions';
import {
  HistoryBlock,
  HistoryEpochVerificationContext,
  HistoryEpochContextAtBlock,
  HistoryService,
  HistoryStakeDistributionEntry,
  HistoryTxEvidence,
} from './history.service';
import {
  assertEpochStakeDistributionAvailable,
  assertStabilityThresholds,
  computePoolRegistrationCutoffSlot,
  computeStabilityMetrics,
  getStabilityPolicy,
  getStabilityLookaheadDepth,
  getStabilityThresholdFailure,
  scoreDescendantBlocks,
  StabilityMetrics,
  StabilityPolicy,
} from './stability-scoring';

declare const cardanoHeightBrand: unique symbol;
declare const epochNumberBrand: unique symbol;
const MAX_SUPPORTED_KES_EVOLUTIONS = 64;

export type CardanoHeight = bigint & {
  readonly [cardanoHeightBrand]: 'CardanoHeight';
};
export type EpochNumber = number & {
  readonly [epochNumberBrand]: 'EpochNumber';
};

export type StakeWeightedStabilityEvidence = {
  anchorHeight: CardanoHeight;
  anchorEpoch: EpochNumber;
  anchorBlock: HistoryBlock;
  descendantBlocks: HistoryBlock[];
  epochStakeDistribution: HistoryStakeDistributionEntry[];
  epochVerificationContext: HistoryEpochVerificationContext;
  stabilityPolicy: StabilityPolicy;
  metrics: StabilityMetrics;
};

export type StakeWeightedStabilityTxEvidence = StakeWeightedStabilityEvidence & {
  hostStateTxEvidence: HistoryTxEvidence;
};

export type StakeWeightedStabilityHeaderEvidence = {
  anchorHeight: CardanoHeight;
  anchorEpoch: EpochNumber;
  anchorBlock: HistoryBlock;
  descendantBlocks: HistoryBlock[];
  epochStakeDistribution: HistoryStakeDistributionEntry[];
  epochVerificationContext: HistoryEpochVerificationContext;
  nextEpochContext?: HistoryEpochContextAtBlock;
  trustedHeight: CardanoHeight;
  trustedEpoch: EpochNumber;
  bridgeBlocks: HistoryBlock[];
};

function assertBlocksRemainWithinEpochSlotBounds(
  blocks: HistoryBlock[],
  epochVerificationContext: HistoryEpochVerificationContext,
  context: string,
): void {
  const violatingBlock = blocks.find(
    (block) =>
      block.slotNo < epochVerificationContext.currentEpochStartSlot ||
      block.slotNo >= epochVerificationContext.currentEpochEndSlotExclusive,
  );
  if (violatingBlock) {
    throw new GrpcInternalException(
      `${context} crosses trusted epoch slot bounds at height ${violatingBlock.height}: slot ${violatingBlock.slotNo.toString()} not in [${epochVerificationContext.currentEpochStartSlot.toString()}, ${epochVerificationContext.currentEpochEndSlotExclusive.toString()})`,
    );
  }
}

function findFirstEpochBoundaryViolation(
  blocks: HistoryBlock[],
  expectedEpoch: number,
  epochVerificationContext: HistoryEpochVerificationContext,
): number {
  return blocks.findIndex(
    (block) =>
      block.epochNo !== expectedEpoch ||
      block.slotNo < epochVerificationContext.currentEpochStartSlot ||
      block.slotNo >= epochVerificationContext.currentEpochEndSlotExclusive,
  );
}

function assertEpochVerificationContextAvailable(
  epochVerificationContext: HistoryEpochVerificationContext | null,
  epoch: number,
  context: string,
): asserts epochVerificationContext is HistoryEpochVerificationContext {
  if (!epochVerificationContext) {
    throw new GrpcInternalException(`Epoch verification context unavailable for ${context} in epoch ${epoch}`);
  }
  if (!epochVerificationContext.epochNonce) {
    throw new GrpcInternalException(`Epoch nonce unavailable for ${context} in epoch ${epoch}`);
  }
  if (epochVerificationContext.slotsPerKesPeriod <= 0) {
    throw new GrpcInternalException(`Slots-per-KES-period unavailable for ${context} in epoch ${epoch}`);
  }
  if (
    !Number.isSafeInteger(epochVerificationContext.maxKesEvolutions) ||
    epochVerificationContext.maxKesEvolutions <= 0 ||
    epochVerificationContext.maxKesEvolutions > MAX_SUPPORTED_KES_EVOLUTIONS
  ) {
    throw new GrpcInternalException(`Max KES evolutions unavailable for ${context} in epoch ${epoch}`);
  }
  if (
    epochVerificationContext.activeSlotCoefficientNumerator <= 0n ||
    epochVerificationContext.activeSlotCoefficientDenominator <= 0n ||
    epochVerificationContext.activeSlotCoefficientNumerator > epochVerificationContext.activeSlotCoefficientDenominator
  ) {
    throw new GrpcInternalException(`Invalid active-slot coefficient for ${context} in epoch ${epoch}`);
  }
  if (epochVerificationContext.currentEpochEndSlotExclusive <= epochVerificationContext.currentEpochStartSlot) {
    throw new GrpcInternalException(`Invalid epoch slot bounds for ${context} in epoch ${epoch}`);
  }
}

function assertStakeVerificationContextAvailable(
  epochStakeDistribution: HistoryStakeDistributionEntry[],
  epoch: number,
  context: string,
): void {
  const missingVrfKey = epochStakeDistribution.find((entry) => !entry.vrfKeyHash);
  if (missingVrfKey) {
    throw new GrpcInternalException(
      `VRF key hash unavailable for pool ${missingVrfKey.poolId} in ${context} for epoch ${epoch}`,
    );
  }
  const missingRelativeStake = epochStakeDistribution.find(
    (entry) =>
      entry.relativeStakeNumerator <= 0n ||
      entry.relativeStakeDenominator <= 0n ||
      entry.relativeStakeNumerator > entry.relativeStakeDenominator,
  );
  if (missingRelativeStake) {
    throw new GrpcInternalException(
      `Exact relative stake unavailable for pool ${missingRelativeStake.poolId} in ${context} for epoch ${epoch}`,
    );
  }
}

type LoadStakeWeightedStabilityEvidenceByHeightParams = {
  historyService: HistoryService;
  height: bigint;
  logger?: Logger;
  stabilityPolicy?: StabilityPolicy;
  requireThresholds?: boolean;
  requireFullEpochVerificationContext?: boolean;
  missingAnchorBlockMessage?: string;
  settlementCreditClient?: ProbabilisticClientState;
  resolveProductionHistory?: (block: HistoryBlock) => PoolProductionHistory;
  resolvePoolBindings?: (
    block: HistoryBlock,
    entries: HistoryStakeDistributionEntry[],
  ) => HistoryStakeDistributionEntry[];
};

type LoadStakeWeightedStabilityEvidenceForTxHashParams = {
  historyService: HistoryService;
  txHash: string;
  logger?: Logger;
  stabilityPolicy?: StabilityPolicy;
  requireThresholds?: boolean;
  missingTxEvidenceMessage?: string;
  missingAnchorBlockMessage?: string;
};

type LoadStakeWeightedStabilityHeaderEvidenceParams = LoadStakeWeightedStabilityEvidenceByHeightParams & {
  trustedHeight: bigint;
};

function heightNotFound(height: bigint, message?: string): GrpcNotFoundException {
  return new GrpcNotFoundException(
    gatewayGrpcError(GATEWAY_GRPC_ERROR_CODE.HEIGHT_NOT_FOUND, message ?? `Height ${height.toString()} not found`, {
      height: height.toString(),
    }),
  );
}

function heightNotAccepted(height: bigint, message: string): GrpcFailedPreconditionException {
  return new GrpcFailedPreconditionException(
    gatewayGrpcError(GATEWAY_GRPC_ERROR_CODE.HEIGHT_NOT_ACCEPTED, message, {
      height: height.toString(),
    }),
  );
}

function historyNotReady(message: string): GrpcFailedPreconditionException {
  return new GrpcFailedPreconditionException(gatewayGrpcError(GATEWAY_GRPC_ERROR_CODE.HISTORY_NOT_READY, message));
}

function invalidTrustedHeight(trustedHeight: bigint, height: bigint, message: string): GrpcInvalidArgumentException {
  return new GrpcInvalidArgumentException(
    gatewayGrpcError(GATEWAY_GRPC_ERROR_CODE.INVALID_TRUSTED_HEIGHT, message, {
      trustedHeight: trustedHeight.toString(),
      height: height.toString(),
    }),
  );
}

async function hydrateDescendantProducerRegistrationSlots(
  historyService: HistoryService,
  stakeDistribution: HistoryStakeDistributionEntry[],
  descendantBlocks: HistoryBlock[],
  anchorBlock: Pick<HistoryBlock, 'slotNo' | 'timestampUnixNs'>,
): Promise<HistoryStakeDistributionEntry[]> {
  const entriesByPoolId = new Map(stakeDistribution.map((entry) => [entry.poolId, entry]));
  const missingProducerPoolIds = Array.from(
    new Set(
      descendantBlocks
        .map((block) => block.slotLeader)
        .filter((poolId) => {
          if (!poolId) {
            return false;
          }
          const entry = entriesByPoolId.get(poolId);
          return Boolean(entry && (entry.firstRegistrationSlot == null || entry.firstRegistrationSlot < 0n));
        }),
    ),
  );

  if (missingProducerPoolIds.length === 0) {
    return stakeDistribution;
  }

  const firstRegistrationSlots = await historyService.findFirstPoolRegistrationSlots(
    missingProducerPoolIds,
    anchorBlock,
  );
  const assumedRegistrationSlot = getAssumedPoolRegistrationSlot();
  if (firstRegistrationSlots.size === 0 && assumedRegistrationSlot === undefined) {
    return stakeDistribution;
  }

  return stakeDistribution.map((entry) => {
    const firstRegistrationSlot = firstRegistrationSlots.get(entry.poolId) ?? assumedRegistrationSlot;
    return firstRegistrationSlot === undefined || !missingProducerPoolIds.includes(entry.poolId)
      ? entry
      : { ...entry, firstRegistrationSlot };
  });
}

function getAssumedPoolRegistrationSlot(): bigint | undefined {
  const configuredSlot = process.env.CARDANO_STABILITY_ASSUME_POOL_REGISTRATION_SLOT;
  return configuredSlot ? BigInt(configuredSlot) : undefined;
}

export async function loadStakeWeightedStabilityEvidenceByHeight({
  historyService,
  height,
  logger,
  stabilityPolicy = getStabilityPolicy(),
  requireThresholds = true,
  requireFullEpochVerificationContext = true,
  missingAnchorBlockMessage,
  resolvePoolBindings,
  resolveProductionHistory,
  settlementCreditClient,
}: LoadStakeWeightedStabilityEvidenceByHeightParams): Promise<StakeWeightedStabilityEvidence> {
  const anchorBlock = await historyService.findBlockByHeight(height);
  if (!anchorBlock) {
    throw heightNotFound(height, missingAnchorBlockMessage ?? `Height ${height.toString()} not found`);
  }

  const descendantBlocks = await historyService.findDescendantBlocks(
    BigInt(anchorBlock.height),
    getStabilityLookaheadDepth(stabilityPolicy),
  );
  const anchorEpochContext = await historyService.findEpochContextAtBlock(anchorBlock);
  if (!anchorEpochContext) {
    throw new GrpcInternalException(
      `Epoch context unavailable for anchor height ${anchorBlock.height} in epoch ${anchorBlock.epochNo}`,
    );
  }
  const { verificationContext: epochVerificationContext } = anchorEpochContext;
  const epochStakeDistribution = resolvePoolBindings
    ? resolvePoolBindings(anchorBlock, anchorEpochContext.stakeDistribution)
    : anchorEpochContext.stakeDistribution;
  assertEpochStakeDistributionAvailable(
    epochStakeDistribution,
    `anchor height ${anchorBlock.height} in epoch ${anchorBlock.epochNo}`,
  );
  assertStakeVerificationContextAvailable(
    epochStakeDistribution,
    anchorBlock.epochNo,
    `anchor height ${anchorBlock.height}`,
  );
  if (!epochVerificationContext) {
    throw new GrpcInternalException(
      `Epoch verification context unavailable for anchor height ${anchorBlock.height} in epoch ${anchorBlock.epochNo}`,
    );
  }
  if (requireFullEpochVerificationContext) {
    assertEpochVerificationContextAvailable(
      epochVerificationContext,
      anchorBlock.epochNo,
      `anchor height ${anchorBlock.height}`,
    );
  }
  assertBlocksRemainWithinEpochSlotBounds(
    [anchorBlock],
    epochVerificationContext,
    `Stake-weighted stability anchor block for height ${anchorBlock.height}`,
  );
  const scoredDescendantBlocks = scoreDescendantBlocks(descendantBlocks, epochStakeDistribution, logger);
  const firstInvalidDescendantIndex = findFirstEpochBoundaryViolation(
    scoredDescendantBlocks,
    anchorBlock.epochNo,
    epochVerificationContext,
  );
  const eligibleDescendantBlocks =
    firstInvalidDescendantIndex >= 0
      ? scoredDescendantBlocks.slice(0, firstInvalidDescendantIndex)
      : scoredDescendantBlocks;
  const hydratedEpochStakeDistribution = await hydrateDescendantProducerRegistrationSlots(
    historyService,
    epochStakeDistribution,
    eligibleDescendantBlocks,
    anchorBlock,
  );

  const checkpoint = settlementCreditClient?.latest_checkpoint_height ?? settlementCreditClient?.latest_height;
  let productionBridge: HistoryBlock[] = [];
  if (settlementCreditClient) {
    const anchorHeight = BigInt(anchorBlock.height);
    if (!checkpoint || checkpoint.revision_height <= 0n || checkpoint.revision_height >= anchorHeight) {
      throw new GrpcInvalidArgumentException('Production history requires a checkpoint preceding the anchor');
    }
    productionBridge = await historyService.findBridgeBlocks(checkpoint.revision_height, anchorHeight);
    if (
      BigInt(productionBridge.length) !== anchorHeight - checkpoint.revision_height - 1n ||
      productionBridge.some((block, index) => BigInt(block.height) !== checkpoint.revision_height + BigInt(index) + 1n)
    ) {
      throw historyNotReady('Incomplete or non-contiguous bridge segment for production history');
    }
  }
  const poolProduction = settlementCreditClient
    ? productionAtAnchor(settlementCreditClient, productionBridge, anchorBlock)
    : resolveProductionHistory
      ? resolveProductionHistory(anchorBlock)
      : await historyService.findObservedPoolProductionAtBlock?.(anchorBlock);

  let acceptedDescendantBlocks = eligibleDescendantBlocks;
  const { slotLengthNs } = epochVerificationContext;
  if (settlementCreditClient?.slot_length_ns && settlementCreditClient.slot_length_ns !== slotLengthNs) {
    throw new GrpcInternalException('Cardano epoch slot length differs from the trusted client clock');
  }
  const poolRegistrationCutoffSlot = computePoolRegistrationCutoffSlot(anchorBlock, slotLengthNs);
  const settlementCreditReference = settlementCreditClient
    ? settlementReferenceForEpoch(settlementCreditClient, BigInt(anchorBlock.epochNo))
    : undefined;
  let metrics = computeStabilityMetrics(eligibleDescendantBlocks, hydratedEpochStakeDistribution, stabilityPolicy, {
    poolRegistrationCutoffSlot,
    settlementCreditReference,
    poolProduction,
  });

  const thresholdDepth = Number(stabilityPolicy.threshold_depth || 0n);
  if (requireThresholds) {
    for (
      let prefixLength = Math.max(thresholdDepth, 1);
      prefixLength <= eligibleDescendantBlocks.length;
      prefixLength += 1
    ) {
      const candidateDescendantBlocks = eligibleDescendantBlocks.slice(0, prefixLength);
      const candidateMetrics = computeStabilityMetrics(
        candidateDescendantBlocks,
        hydratedEpochStakeDistribution,
        stabilityPolicy,
        { poolRegistrationCutoffSlot, settlementCreditReference, poolProduction },
      );

      if (
        !getStabilityThresholdFailure(
          candidateMetrics,
          stabilityPolicy,
          anchorBlock.height.toString(),
          candidateDescendantBlocks.length,
        )
      ) {
        acceptedDescendantBlocks = candidateDescendantBlocks;
        metrics = candidateMetrics;
        break;
      }
    }
  }

  if (requireThresholds) {
    const thresholdFailure = getStabilityThresholdFailure(
      metrics,
      stabilityPolicy,
      anchorBlock.height.toString(),
      acceptedDescendantBlocks.length,
    );
    if (thresholdFailure) {
      if (!scoredDescendantBlocks.some((block) => block.epochNo === anchorBlock.epochNo + 1))
        assertStabilityThresholds(
          metrics,
          stabilityPolicy,
          anchorBlock.height.toString(),
          acceptedDescendantBlocks.length,
        );
      const extended = await crossEpochSettlementWindow(
        historyService,
        anchorBlock,
        scoredDescendantBlocks,
        hydratedEpochStakeDistribution,
        epochVerificationContext,
        stabilityPolicy,
        { poolRegistrationCutoffSlot, settlementCreditReference, poolProduction },
      );
      acceptedDescendantBlocks = extended.descendants;
      metrics = computeStabilityMetrics(acceptedDescendantBlocks, hydratedEpochStakeDistribution, stabilityPolicy, {
        poolRegistrationCutoffSlot,
        settlementCreditReference,
        poolProduction,
        qualificationEpoch: BigInt(anchorBlock.epochNo),
        nextEpochStakeDistribution: extended.nextEpochContext.stakeDistribution,
      });
    }
  }

  return {
    anchorHeight: BigInt(anchorBlock.height) as CardanoHeight,
    anchorEpoch: anchorBlock.epochNo as EpochNumber,
    anchorBlock,
    descendantBlocks: acceptedDescendantBlocks,
    epochStakeDistribution: hydratedEpochStakeDistribution,
    epochVerificationContext,
    stabilityPolicy,
    metrics,
  };
}

export async function loadStakeWeightedStabilityEvidenceForTxHash({
  historyService,
  txHash,
  logger,
  stabilityPolicy = getStabilityPolicy(),
  requireThresholds = true,
  missingTxEvidenceMessage,
  missingAnchorBlockMessage,
}: LoadStakeWeightedStabilityEvidenceForTxHashParams): Promise<StakeWeightedStabilityTxEvidence> {
  const hostStateTxEvidence =
    (await historyService.findTransactionEvidenceByHash(txHash)) ??
    (await (async () => {
      const tx = await historyService.findTxByHash(txHash);
      if (!tx) {
        return null;
      }
      return {
        txHash: tx.hash,
        blockNo: tx.height,
        txIndex: 0,
        txCborHex: '',
        txBodyCborHex: '',
        redeemers: [],
      };
    })());
  if (!hostStateTxEvidence) {
    throw new GrpcInternalException(missingTxEvidenceMessage ?? `Historical tx evidence unavailable for tx ${txHash}`);
  }

  const evidence = await loadStakeWeightedStabilityEvidenceByHeight({
    historyService,
    height: BigInt(hostStateTxEvidence.blockNo),
    logger,
    stabilityPolicy,
    requireThresholds,
    missingAnchorBlockMessage,
  });

  return {
    ...evidence,
    hostStateTxEvidence,
  };
}

async function crossEpochSettlementWindow(
  historyService: HistoryService,
  anchor: HistoryBlock,
  descendants: HistoryBlock[],
  stake: HistoryStakeDistributionEntry[],
  anchorContext: HistoryEpochVerificationContext,
  policy: StabilityPolicy,
  options: Parameters<typeof computeStabilityMetrics>[3],
): Promise<{ descendants: HistoryBlock[]; nextEpochContext: HistoryEpochContextAtBlock }> {
  const firstNext = descendants.find((block) => block.epochNo === anchor.epochNo + 1);
  if (!firstNext)
    throw heightNotAccepted(
      BigInt(anchor.height),
      'Waiting for sufficient same-epoch or adjacent-epoch settlement evidence',
    );
  const context = await historyService.findEpochContextAtBlock(firstNext);
  if (!context) throw historyNotReady('Next epoch context is unavailable for boundary settlement');
  assertEpochVerificationContextAvailable(context.verificationContext, firstNext.epochNo, 'boundary settlement');
  if (
    context.epoch !== firstNext.epochNo ||
    context.verificationContext.currentEpochStartSlot !== anchorContext.currentEpochEndSlotExclusive ||
    context.verificationContext.currentEpochEndSlotExclusive - context.verificationContext.currentEpochStartSlot !==
      anchorContext.currentEpochEndSlotExclusive - anchorContext.currentEpochStartSlot
  ) {
    throw new GrpcInternalException(
      'Boundary settlement crosses epoch boundary with an invalid adjacent epoch schedule',
    );
  }
  assertEpochStakeDistributionAvailable(context.stakeDistribution, 'boundary settlement');
  const unsupported = descendants.findIndex((block) => block.epochNo > anchor.epochNo + 1);
  const eligible = unsupported < 0 ? descendants : descendants.slice(0, unsupported);
  assertBlocksRemainWithinEpochSlotBounds(
    eligible.filter((block) => block.epochNo === anchor.epochNo),
    anchorContext,
    'Boundary settlement old-epoch descendants',
  );
  assertBlocksRemainWithinEpochSlotBounds(
    eligible.filter((block) => block.epochNo === firstNext.epochNo),
    context.verificationContext,
    'Boundary settlement descendants',
  );
  const hydrated = await hydrateDescendantProducerRegistrationSlots(historyService, stake, eligible, anchor);
  for (let length = Number(policy.threshold_depth); length <= eligible.length; length++) {
    const candidate = eligible.slice(0, length);
    if (!candidate.some((block) => block.epochNo === firstNext.epochNo)) continue;
    const metrics = computeStabilityMetrics(candidate, hydrated, policy, {
      ...options,
      qualificationEpoch: BigInt(anchor.epochNo),
      nextEpochStakeDistribution: context.stakeDistribution,
    });
    if (!getStabilityThresholdFailure(metrics, policy, anchor.height.toString(), candidate.length)) {
      return { descendants: candidate, nextEpochContext: context };
    }
  }
  throw heightNotAccepted(
    BigInt(anchor.height),
    'Waiting for qualified participation within the bounded adjacent-epoch settlement window',
  );
}

export async function loadStakeWeightedStabilityHeaderEvidence({
  historyService,
  height,
  trustedHeight,
  logger: _logger,
  stabilityPolicy = getStabilityPolicy(),
  requireThresholds = true,
  missingAnchorBlockMessage,
  settlementCreditClient,
}: LoadStakeWeightedStabilityHeaderEvidenceParams): Promise<StakeWeightedStabilityHeaderEvidence> {
  if (trustedHeight <= 0n) {
    throw invalidTrustedHeight(
      trustedHeight,
      height,
      `Invalid trusted height ${trustedHeight.toString()} for stability header`,
    );
  }
  if (trustedHeight >= height) {
    throw invalidTrustedHeight(
      trustedHeight,
      height,
      `Invalid stability header request: trusted height ${trustedHeight.toString()} must be less than anchor height ${height.toString()}`,
    );
  }

  const trustedBlock = await historyService.findBlockByHeight(trustedHeight);
  if (!trustedBlock) {
    throw invalidTrustedHeight(
      trustedHeight,
      height,
      `Trusted height ${trustedHeight.toString()} not found for stability header`,
    );
  }

  const anchorBlock = await historyService.findBlockByHeight(height);
  if (!anchorBlock) {
    throw heightNotFound(height, missingAnchorBlockMessage ?? `Height ${height.toString()} not found`);
  }

  if (anchorBlock.epochNo < trustedBlock.epochNo) {
    throw invalidTrustedHeight(
      trustedHeight,
      height,
      `Invalid stability header request: trusted epoch ${trustedBlock.epochNo} must not be greater than anchor epoch ${anchorBlock.epochNo}`,
    );
  }
  if (anchorBlock.epochNo > trustedBlock.epochNo + 1) {
    throw invalidTrustedHeight(
      trustedHeight,
      height,
      `Stability rollover currently supports only adjacent epoch transitions; trusted epoch ${trustedBlock.epochNo}, anchor epoch ${anchorBlock.epochNo}`,
    );
  }

  const anchorEpochContext = await historyService.findEpochContextAtBlock(anchorBlock);
  if (!anchorEpochContext) {
    throw historyNotReady(
      `Epoch context unavailable for anchor height ${anchorBlock.height} in epoch ${anchorBlock.epochNo}`,
    );
  }
  const epochVerificationContext = anchorEpochContext.verificationContext;
  assertBlocksRemainWithinEpochSlotBounds(
    [anchorBlock],
    epochVerificationContext,
    `Stake-weighted stability anchor block for height ${anchorBlock.height}`,
  );

  const trustedEpochContext =
    trustedBlock.epochNo === anchorBlock.epochNo
      ? anchorEpochContext
      : await historyService.findEpochContextAtBlock(trustedBlock);
  if (!trustedEpochContext) {
    throw historyNotReady(
      `Epoch context unavailable for trusted height ${trustedBlock.height} in epoch ${trustedBlock.epochNo}`,
    );
  }

  const bridgeBlocks = await historyService.findBridgeBlocks(trustedHeight, height);
  const expectedBridgeCount = Number(height - trustedHeight - 1n);
  if (bridgeBlocks.length !== expectedBridgeCount) {
    throw historyNotReady(
      `Incomplete stability bridge segment between trusted height ${trustedHeight.toString()} and anchor height ${height.toString()}`,
    );
  }

  for (let index = 0; index < bridgeBlocks.length; index++) {
    const expectedHeight = Number(trustedHeight) + index + 1;
    if (bridgeBlocks[index].height !== expectedHeight) {
      throw historyNotReady(
        `Non-contiguous stability bridge segment at height ${bridgeBlocks[index].height}; expected ${expectedHeight}`,
      );
    }
  }
  for (const block of bridgeBlocks) {
    if (block.epochNo === trustedBlock.epochNo) {
      assertBlocksRemainWithinEpochSlotBounds(
        [block],
        trustedEpochContext.verificationContext,
        `Stake-weighted stability bridge segment for anchor height ${height.toString()}`,
      );
      continue;
    }

    if (block.epochNo === anchorBlock.epochNo) {
      assertBlocksRemainWithinEpochSlotBounds(
        [block],
        anchorEpochContext.verificationContext,
        `Stake-weighted stability bridge segment for anchor height ${height.toString()}`,
      );
      continue;
    }

    throw historyNotReady(
      `Stake-weighted stability bridge segment for anchor height ${height.toString()} crosses unsupported epoch ${block.epochNo}`,
    );
  }

  const descendantBlocks = await historyService.findDescendantBlocks(
    BigInt(anchorBlock.height),
    getStabilityLookaheadDepth(stabilityPolicy),
  );
  const firstInvalidDescendantIndex = findFirstEpochBoundaryViolation(
    descendantBlocks,
    anchorBlock.epochNo,
    epochVerificationContext,
  );
  const eligibleDescendantBlocks =
    firstInvalidDescendantIndex >= 0 ? descendantBlocks.slice(0, firstInvalidDescendantIndex) : descendantBlocks;
  const hydratedAnchorStakeDistribution = await hydrateDescendantProducerRegistrationSlots(
    historyService,
    anchorEpochContext.stakeDistribution,
    eligibleDescendantBlocks,
    anchorBlock,
  );

  const poolProduction = settlementCreditClient
    ? productionAtAnchor(settlementCreditClient, bridgeBlocks, anchorBlock)
    : await historyService.findObservedPoolProductionAtBlock?.(anchorBlock);

  let acceptedDescendantBlocks = eligibleDescendantBlocks;
  let nextEpochContext: HistoryEpochContextAtBlock | undefined;
  const { slotLengthNs } = epochVerificationContext;
  if (settlementCreditClient?.slot_length_ns && settlementCreditClient.slot_length_ns !== slotLengthNs) {
    throw new GrpcInternalException('Cardano epoch slot length differs from the trusted client clock');
  }
  const poolRegistrationCutoffSlot = computePoolRegistrationCutoffSlot(anchorBlock, slotLengthNs);
  const settlementCreditReference = settlementCreditClient
    ? settlementReferenceForEpoch(settlementCreditClient, BigInt(anchorBlock.epochNo))
    : undefined;
  const metrics = computeStabilityMetrics(eligibleDescendantBlocks, hydratedAnchorStakeDistribution, stabilityPolicy, {
    poolRegistrationCutoffSlot,
    settlementCreditReference,
    poolProduction,
  });

  if (requireThresholds) {
    for (let length = Number(stabilityPolicy.threshold_depth); length <= eligibleDescendantBlocks.length; length++) {
      const candidate = eligibleDescendantBlocks.slice(0, length);
      const candidateMetrics = computeStabilityMetrics(candidate, hydratedAnchorStakeDistribution, stabilityPolicy, {
        poolRegistrationCutoffSlot,
        settlementCreditReference,
        poolProduction,
      });
      if (
        !getStabilityThresholdFailure(
          candidateMetrics,
          stabilityPolicy,
          anchorBlock.height.toString(),
          candidate.length,
        )
      ) {
        acceptedDescendantBlocks = candidate;
        break;
      }
    }
    const thresholdFailure = getStabilityThresholdFailure(
      metrics,
      stabilityPolicy,
      anchorBlock.height.toString(),
      acceptedDescendantBlocks.length,
    );
    if (thresholdFailure) {
      if (
        anchorBlock.epochNo !== trustedBlock.epochNo ||
        !descendantBlocks.some((block) => block.epochNo === anchorBlock.epochNo + 1)
      )
        throw heightNotAccepted(BigInt(anchorBlock.height), thresholdFailure);
      const extended = await crossEpochSettlementWindow(
        historyService,
        anchorBlock,
        descendantBlocks,
        hydratedAnchorStakeDistribution,
        epochVerificationContext,
        stabilityPolicy,
        { poolRegistrationCutoffSlot, settlementCreditReference, poolProduction },
      );
      acceptedDescendantBlocks = extended.descendants;
      nextEpochContext = extended.nextEpochContext;
    }
  }

  return {
    anchorHeight: BigInt(anchorBlock.height) as CardanoHeight,
    anchorEpoch: anchorBlock.epochNo as EpochNumber,
    anchorBlock,
    descendantBlocks: acceptedDescendantBlocks,
    epochStakeDistribution: hydratedAnchorStakeDistribution,
    epochVerificationContext: anchorEpochContext.verificationContext,
    nextEpochContext,
    trustedHeight: trustedHeight as CardanoHeight,
    trustedEpoch: trustedBlock.epochNo as EpochNumber,
    bridgeBlocks,
  };
}
