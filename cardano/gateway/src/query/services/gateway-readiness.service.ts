import { Inject, Injectable, Logger } from '@nestjs/common';
import { finalize, firstValueFrom, from, Observable, shareReplay, timeout } from 'rxjs';
import type { IbcTreeHostStateRef } from '../../shared/helpers/ibc-state-root';
import { LucidService } from '../../shared/modules/lucid/lucid.service';
import { HISTORY_SERVICE, HistoryService } from './history.service';
import { resolveProofHeightForCurrentRoot } from './proof-context';
import { getStabilityPolicy } from './stability-scoring';

type GatewayReadinessReason = 'ready' | 'waiting_for_yaci_history' | 'waiting_for_stability' | 'history_status_unknown' | 'proof_check_timeout';

type GatewayHistoryReadinessStatus = {
  backend: 'yaci';
  reason: GatewayReadinessReason;
  latestIndexedBlock: string | null;
  latestIndexedSlot: string | null;
  liveHostStateTxBlock: string | null;
  indexedDescendantDepth: string | null;
  requiredDescendantDepth: string;
  message: string;
};

type GatewayReadinessStatus = {
  status: 'ready' | 'not_ready';
  reason: GatewayReadinessReason;
  liveHostStateTxHash: string | null;
  proofHeight: string | null;
  detail: string;
  cause?: string;
  history: GatewayHistoryReadinessStatus;
};

function readinessProofTimeoutMs(): number {
  const value = Number(process.env.GATEWAY_READINESS_PROOF_TIMEOUT_MS ?? 25_000);
  if (!Number.isSafeInteger(value) || value <= 0 || value > 300_000) {
    throw new Error('GATEWAY_READINESS_PROOF_TIMEOUT_MS must be an integer between 1 and 300000');
  }
  return value;
}

class ProofCheckPending extends Error {
  constructor(readonly reason: 'proof_check_timeout' | 'waiting_for_stability', message: string) {
    super(message);
  }
}

@Injectable()
export class GatewayReadinessService {
  private readonly logger = new Logger(GatewayReadinessService.name);
  private readonly proofCheckTimeoutMs = readinessProofTimeoutMs();
  private proofCheck?: { hostStateRef: string; height: Observable<bigint> };

  constructor(
    private readonly lucidService: LucidService,
    @Inject(HISTORY_SERVICE) private readonly historyService: HistoryService,
  ) {}

  private waitForProof(liveHostState: IbcTreeHostStateRef): Promise<bigint> {
    const hostStateRef = `${liveHostState.txHash}#${liveHostState.outputIndex}`;
    if (!this.proofCheck) {
      const proof = resolveProofHeightForCurrentRoot({
        logger: this.logger,
        lucidService: this.lucidService,
        historyService: this.historyService,
        liveHostState,
        context: 'health/ready',
        maxAttempts: 1,
        delayMs: 0,
      });
      // Keep the check alive even if all probes time out. Only its completion or failure frees the slot.
      const height = from(proof).pipe(
        finalize(() => {
          this.proofCheck = undefined;
        }),
        shareReplay({ bufferSize: 1, refCount: false }),
      );
      this.proofCheck = { hostStateRef, height };
    }

    if (this.proofCheck.hostStateRef !== hostStateRef) {
      throw new ProofCheckPending('waiting_for_stability', 'HostState changed during the pending readiness check');
    }

    return firstValueFrom(
      this.proofCheck.height.pipe(
        timeout({
          first: this.proofCheckTimeoutMs,
          with: () => {
            throw new ProofCheckPending(
              'proof_check_timeout',
              `Gateway proof readiness check timed out after ${this.proofCheckTimeoutMs}ms`,
            );
          },
        }),
      ),
    );
  }

  async getReadinessStatus(): Promise<GatewayReadinessStatus> {
    let liveHostStateTxHash: string | null = null;

    try {
      const liveHostStateUtxo = await this.lucidService.findUtxoAtHostStateNFT(0n);
      liveHostStateTxHash = liveHostStateUtxo.txHash;

      const proofHeight = await this.waitForProof(liveHostStateUtxo);
      const history = await this.buildHistoryReadinessStatus(liveHostStateTxHash, true);

      return {
        status: 'ready',
        reason: 'ready',
        liveHostStateTxHash,
        proofHeight: proofHeight.toString(),
        detail: 'Current HostState root is ready for proof serving',
        history,
      };
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      const pending = error instanceof ProofCheckPending ? error : undefined;
      const history = await this.buildHistoryReadinessStatus(liveHostStateTxHash, false, pending);
      return {
        status: 'not_ready',
        reason: pending?.reason ?? history.reason,
        liveHostStateTxHash,
        proofHeight: null,
        detail:
          pending || history.reason === 'history_status_unknown'
            ? `${cause}; ${history.message}`
            : history.message,
        cause,
        history,
      };
    }
  }

  private async buildHistoryReadinessStatus(
    liveHostStateTxHash: string | null,
    proofReady: boolean,
    pending?: ProofCheckPending,
  ): Promise<GatewayHistoryReadinessStatus> {
    const requiredDescendantDepth = getStabilityPolicy().threshold_depth.toString();
    const baseStatus = {
      backend: 'yaci' as const,
      latestIndexedBlock: null,
      latestIndexedSlot: null,
      liveHostStateTxBlock: null,
      indexedDescendantDepth: null,
      requiredDescendantDepth,
    };

    try {
      const latestIndexedBlock = await this.historyService.findLatestBlock();
      if (!latestIndexedBlock) {
        return {
          ...baseStatus,
          reason: 'waiting_for_yaci_history',
          message:
            'Yaci history has not indexed any Cardano blocks yet. Keep Yaci running before starting proof-serving flows.',
        };
      }

      const withLatestBlock = {
        ...baseStatus,
        latestIndexedBlock: latestIndexedBlock.height.toString(),
        latestIndexedSlot: latestIndexedBlock.slotNo.toString(),
      };

      if (!liveHostStateTxHash) {
        return {
          ...withLatestBlock,
          reason: 'history_status_unknown',
          message: `Yaci has indexed through block ${latestIndexedBlock.height}, but Gateway could not identify the current HostState tx.`,
        };
      }

      const txEvidence = await this.historyService.findTransactionEvidenceByHash(liveHostStateTxHash);
      const tx = txEvidence ? null : await this.historyService.findTxByHash(liveHostStateTxHash);
      const liveHostStateTxBlock = txEvidence?.blockNo ?? tx?.height ?? null;

      if (liveHostStateTxBlock === null || liveHostStateTxBlock === undefined) {
        return {
          ...withLatestBlock,
          reason: 'waiting_for_yaci_history',
          message:
            `Yaci has indexed through block ${latestIndexedBlock.height}, but has not indexed the current HostState tx ` +
            `${liveHostStateTxHash}. Keep Yaci running until bridge history reaches that transaction.`,
        };
      }

      const indexedDescendantDepth = Math.max(0, latestIndexedBlock.height - liveHostStateTxBlock);
      const withHostStateTx = {
        ...withLatestBlock,
        liveHostStateTxBlock: liveHostStateTxBlock.toString(),
        indexedDescendantDepth: indexedDescendantDepth.toString(),
      };

      if (proofReady) {
        return {
          ...withHostStateTx,
          reason: 'ready',
          message:
            `Yaci has indexed the current HostState tx at block ${liveHostStateTxBlock} and Gateway has accepted ` +
            `it for proof serving.`,
        };
      }

      if (pending) {
        return {
          ...withHostStateTx,
          reason: pending.reason,
          message:
            `Yaci has indexed the current HostState tx at block ${liveHostStateTxBlock} with ` +
            `${indexedDescendantDepth} descendant block(s). ` +
            (pending.reason === 'proof_check_timeout'
              ? 'Proof readiness did not finish in time, so stability is unconfirmed.'
              : 'The previous HostState check is still running, so stability is unconfirmed.'),
        };
      }

      if (BigInt(indexedDescendantDepth) < BigInt(requiredDescendantDepth)) {
        return {
          ...withHostStateTx,
          reason: 'waiting_for_stability',
          message:
            `Yaci has indexed the current HostState tx at block ${liveHostStateTxBlock}, but only ` +
            `${indexedDescendantDepth} descendant block(s) are indexed; waiting for at least ` +
            `${requiredDescendantDepth} before proof serving can proceed.`,
        };
      }

      return {
        ...withHostStateTx,
        reason: 'waiting_for_stability',
        message:
          `Yaci has indexed the current HostState tx at block ${liveHostStateTxBlock} with ` +
          `${indexedDescendantDepth} descendant block(s), but stake-weighted stability thresholds are not met yet.`,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ...baseStatus,
        reason: 'history_status_unknown',
        message: `Unable to query Yaci history sync status: ${message}`,
      };
    }
  }
}
