import { latestPacketProofAnchor } from './settled-proof-height';
import { Logger } from '@nestjs/common';
import { StaleImplementationRegistryError } from '@cardano-ibc/tx-builder-runtime/migrationRuntime';
import { LucidService } from '@shared/modules/lucid/lucid.service';
import { HostStateDatum } from '../../shared/types/host-state-datum';
import { GrpcInternalException, GrpcFailedPreconditionException } from '~@/exception/grpc_exceptions';
import { HistoryService } from './history.service';
import { loadStakeWeightedStabilityEvidenceByHeight } from './stability-evidence';
import {
  ibcTreeCacheIdForHostState,
  ibcTreeCacheIdForHeight,
  ibcTreeCacheIdForRoot,
  IbcTreeCacheService,
} from '../../shared/services/ibc-tree-cache.service';
import {
  IbcTreeStateStore,
  StaleIbcTreeStateError,
  type IbcTreeHostStateRef,
  type IbcTreeSnapshot,
} from '../../shared/helpers/ibc-state-root';

type ProofContextDeps = {
  logger: Logger;
  lucidService: LucidService;
  historyService: HistoryService;
  context: string;
  maxAttempts?: number;
  delayMs?: number;
  liveHostState?: IbcTreeHostStateRef;
  targetSnapshot?: Pick<IbcTreeSnapshot, 'root' | 'hostState'>;
};

type HistoricalProofContextDeps = ProofContextDeps & {
  ibcTreeCacheService: IbcTreeCacheService;
  requestedHeight?: bigint;
  ibcTreeStore: IbcTreeStateStore;
};

type ProofQueryContext = IbcTreeSnapshot & {
  historical: boolean;
  proofHeight: bigint;
  anchorBlockHash?: string;
};

export async function assertProofContextHostState(
  proofContext: Pick<ProofQueryContext, 'proofHeight' | 'hostState' | 'root' | 'anchorBlockHash'>,
  historyService: HistoryService,
  lucidService: LucidService,
): Promise<void> {
  const { proofHeight, hostState: capturedHostState, root } = proofContext;
  const hostState = await historyService.findHostStateUtxoAtOrBeforeBlockNo(proofHeight);
  if (hostState.txHash !== capturedHostState.txHash || hostState.outputIndex !== capturedHostState.outputIndex) {
    throw new StaleIbcTreeStateError(
      `HostState at proof height ${proofHeight} no longer identifies the captured output`,
    );
  }
  if (!hostState.datum) {
    throw new GrpcInternalException(`HostState at proof height ${proofHeight} is missing datum`);
  }
  const datum = await lucidService.decodeDatum<HostStateDatum>(hostState.datum, 'host_state');
  if (datum.state.ibc_state_root.toLowerCase() !== root.toLowerCase()) {
    throw new StaleIbcTreeStateError(`HostState root at proof height ${proofHeight} does not match the captured tree`);
  }
  await assertProofContextAnchor(proofContext, historyService);
}

async function assertProofContextAnchor(
  proofContext: Pick<ProofQueryContext, 'proofHeight' | 'anchorBlockHash'>,
  historyService: HistoryService,
): Promise<void> {
  const { proofHeight } = proofContext;
  if (proofContext.anchorBlockHash !== undefined) {
    const canonical = await historyService.findBlockByHeight(proofHeight);
    if (canonical?.hash !== proofContext.anchorBlockHash) {
      throw new StaleIbcTreeStateError(`Canonical anchor changed while generating historical proof at ${proofHeight}`);
    }
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function isMissingCurrentLiveHostStateEvidence(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('Historical tx evidence unavailable for current live HostState tx');
}
// A proof's accepted height must identify the same HostState output as its captured tree.
async function resolveProofAnchorForCurrentRoot(
  deps: ProofContextDeps,
): Promise<Pick<ProofQueryContext, 'proofHeight' | 'anchorBlockHash'>> {
  const { historyService, lucidService, targetSnapshot } = deps;
  const anchor = await resolveStabilityAcceptedProofHeightForCurrentRoot(deps);
  if (targetSnapshot) {
    await assertProofContextHostState({ ...targetSnapshot, ...anchor }, historyService, lucidService);
  }
  return anchor;
}

export async function resolveProofHeightForCurrentRoot(deps: ProofContextDeps): Promise<bigint> {
  return (await resolveProofAnchorForCurrentRoot(deps)).proofHeight;
}

export async function resolveProofContextForQuery({
  requestedHeight,
  ibcTreeCacheService,
  ibcTreeStore,
  ...deps
}: HistoricalProofContextDeps): Promise<ProofQueryContext> {
  if (requestedHeight === undefined || requestedHeight === 0n) {
    let snapshot: IbcTreeSnapshot;
    try {
      snapshot = await ibcTreeStore.getAlignedSnapshot();
    } catch (error) {
      if (error instanceof StaleImplementationRegistryError) {
        throw new GrpcFailedPreconditionException(error.message);
      }
      throw error;
    }
    const anchor = await resolveProofAnchorForCurrentRoot({ ...deps, targetSnapshot: snapshot });
    return {
      ...snapshot,
      historical: false,
      ...anchor,
    };
  }

  // Historical proofs authenticate their own canonical anchor. A stale live
  // registry or an unconfirmed latest root leaves that anchor intact.
  // Do not call the live transaction gate or weaken that gate for this query.
  const evidence = await loadStakeWeightedStabilityEvidenceByHeight({
    historyService: deps.historyService,
    height: requestedHeight,
    logger: deps.logger,
  });
  const anchorBlockHash = evidence.anchorBlock.hash;

  const hostStateUtxo = await deps.historyService.findHostStateUtxoAtOrBeforeBlockNo(requestedHeight);

  if (!hostStateUtxo.datum) throw new GrpcInternalException('Historical HostState datum unavailable');
  const hostStateDatum = await deps.lucidService.decodeDatum<HostStateDatum>(hostStateUtxo.datum, 'host_state');
  const root = hostStateDatum.state.ibc_state_root.toLowerCase();

  let cached =
    (await ibcTreeCacheService.load(ibcTreeCacheIdForRoot(root))) ??
    (await ibcTreeCacheService.load(ibcTreeCacheIdForHeight(requestedHeight)));

  const hostState = { txHash: hostStateUtxo.txHash, outputIndex: hostStateUtxo.outputIndex };
  if (!cached || cached.root.toLowerCase() !== root) {
    const rebuilt = await deps.historyService.rebuildIbcStateTreeAtBlock(requestedHeight, hostState);
    if (
      rebuilt.root !== root ||
      rebuilt.tree.getRoot() !== root ||
      rebuilt.hostState.txHash !== hostState.txHash ||
      rebuilt.hostState.outputIndex !== hostState.outputIndex
    ) {
      throw new GrpcInternalException(
        `Reconstructed IBC tree does not match HostState at proof height ${requestedHeight}`,
      );
    }
    await assertProofContextHostState(
      { proofHeight: requestedHeight, root, hostState, anchorBlockHash },
      deps.historyService,
      deps.lucidService,
    );
    cached = rebuilt;
    try {
      // Root/ref aliases are reusable across heights and never replace "current".
      await ibcTreeCacheService.saveAliases(
        rebuilt.tree,
        [ibcTreeCacheIdForRoot(root), ibcTreeCacheIdForHostState(hostState)],
        hostState,
      );
    } catch (error) {
      deps.logger.warn(`Could not cache reconstructed historical IBC tree: ${error.message}`);
    }
  }
  // The initial history read already supplies this height's HostState and root.
  // Recheck the canonical anchor here. Callers still re-read and validate the
  // HostState output and datum immediately before serving their proof.
  await assertProofContextAnchor({ proofHeight: requestedHeight, anchorBlockHash }, deps.historyService);

  return {
    historical: true,
    proofHeight: requestedHeight,
    anchorBlockHash,
    root,
    hostState: { txHash: hostStateUtxo.txHash, outputIndex: hostStateUtxo.outputIndex },
    tree: cached.tree.clone(),
  };
}

async function resolveStabilityAcceptedProofHeightForCurrentRoot({
  logger,
  lucidService,
  historyService,
  context,
  maxAttempts = 10,
  delayMs = 1500,
  liveHostState,
  targetSnapshot,
}: ProofContextDeps): Promise<{
  proofHeight: bigint;
  anchorBlockHash: string;
}> {
  const liveHostStateUtxo =
    targetSnapshot?.hostState ?? liveHostState ?? (await lucidService.findUtxoAtHostStateNFT(0n));

  let lastStabilityError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const anchor = await latestPacketProofAnchor(historyService, logger);
      const height = anchor.proofHeight;
      const host = await historyService.findHostStateUtxoAtOrBeforeBlockNo(height);
      if (host.txHash !== liveHostStateUtxo.txHash || host.outputIndex !== liveHostStateUtxo.outputIndex) {
        throw new Error('Current HostState root is not yet stability-accepted');
      }
      // Height selection already checked stability. Recheck the anchor and final
      // descendant after reading HostState instead of loading that evidence again.
      const canonical = await historyService.findBlockByHeight(height);
      if (canonical?.hash !== anchor.anchorBlockHash) {
        throw new StaleIbcTreeStateError('Canonical anchor changed while resolving the current proof height');
      }
      const descendant = await historyService.findBlockByHeight(BigInt(anchor.lastDescendant.height));
      if (descendant?.hash !== anchor.lastDescendant.hash) {
        throw new StaleIbcTreeStateError(
          'Canonical stability descendants changed while resolving the current proof height',
        );
      }
      return { proofHeight: height, anchorBlockHash: anchor.anchorBlockHash };
    } catch (error) {
      lastStabilityError = error;
      if (attempt + 1 < maxAttempts && isMissingCurrentLiveHostStateEvidence(error)) {
        logger.warn(`[${context}] ${error.message}; waiting for Yaci history to catch up before serving proofs`);
        await sleep(delayMs);
        continue;
      }

      if (attempt + 1 < maxAttempts) {
        logger.warn(`[${context}] ${error.message}; waiting for more stability before serving proofs`);
        await sleep(delayMs);
        continue;
      }
    }
  }

  const detail = lastStabilityError instanceof Error ? `: ${lastStabilityError.message}` : '';
  throw new GrpcInternalException(
    `Current HostState root is not yet stability-accepted for proof generation (${context})${detail}`,
  );
}

// State-only reads load the datum at the accepted height. A newer live HostState
// need not be stable yet because these reads never use its tree.
export async function resolveStateQueryContext(deps: ProofContextDeps & { requestedHeight?: bigint }) {
  if (!deps.requestedHeight) return latestPacketProofAnchor(deps.historyService, deps.logger);
  const evidence = await loadStakeWeightedStabilityEvidenceByHeight({
    historyService: deps.historyService,
    height: deps.requestedHeight,
    logger: deps.logger,
  });
  return { proofHeight: deps.requestedHeight, anchorBlockHash: evidence.anchorBlock.hash };
}

export async function assertStateQueryContext(
  context: { proofHeight: bigint; anchorBlockHash?: string; lastDescendant?: { height: number; hash: string } },
  historyService: HistoryService,
): Promise<void> {
  const block = await historyService.findBlockByHeight(context.proofHeight);
  if (!context.anchorBlockHash || block?.hash !== context.anchorBlockHash) {
    throw new StaleIbcTreeStateError('Canonical anchor changed during state-only query');
  }
  if (context.lastDescendant) {
    const descendant = await historyService.findBlockByHeight(BigInt(context.lastDescendant.height));
    if (descendant?.hash !== context.lastDescendant.hash) {
      throw new StaleIbcTreeStateError('Canonical stability descendants changed during state-only query');
    }
  }
}
