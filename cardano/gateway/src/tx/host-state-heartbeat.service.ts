import {
  checkedHeartbeatSchedule,
  HEARTBEAT_MAX_VALIDITY_MS,
  heartbeatWindowAllowed,
  nextHeartbeatTime,
  type HeartbeatSchedule,
} from '@cardano-ibc/tx-builder-runtime/heartbeatSchedule';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Network, TxBuilder, UTxO } from '@lucid-evolution/lucid';

import { TRANSACTION_SET_COLLATERAL, TRANSACTION_TIME_TO_LIVE } from '~@/config/constant.config';
import {
  GrpcFailedPreconditionException,
  GrpcInternalException,
  GrpcInvalidArgumentException,
} from '~@/exception/grpc_exceptions';

import { IbcTreeStateStore } from '../shared/helpers/ibc-state-root';
import { epochTimingAtSlot } from '../shared/helpers/epoch-timing';
import { ogmiosRequest } from '../shared/helpers/ogmios';
import { computeLedgerAnchoredValidityWindow } from '../shared/helpers/time';
import { LucidService } from '../shared/modules/lucid/lucid.service';
import { HostStateDatum } from '../shared/types/host-state-datum';
import { HISTORY_SERVICE, HistoryService } from '../query/services/history.service';
import { BuildHostStateHeartbeatRequest, BuildHostStateHeartbeatResponse } from './dto/host-state-heartbeat.dto';
import { TxOperationRunnerService } from './tx-operation-runner.service';

type HeartbeatContext = {
  hostStateUtxo: UTxO;
  hostStateDatum: HostStateDatum;
  currentEpoch: number;
  hostStateEpoch: number;
  schedule: HeartbeatSchedule;
  epochStartTime: number;
  slotLengthMs: number;
};

@Injectable()
export class HostStateHeartbeatService {
  constructor(
    private readonly logger: Logger,
    private readonly configService: ConfigService,
    @Inject(LucidService) private readonly lucidService: LucidService,
    @Inject(HISTORY_SERVICE) private readonly historyService: HistoryService,
    private readonly txOperationRunnerService: TxOperationRunnerService,
    private readonly ibcTreeStore: IbcTreeStateStore,
  ) {}

  async buildHeartbeat(request: BuildHostStateHeartbeatRequest): Promise<BuildHostStateHeartbeatResponse> {
    if (!request.signer?.trim()) {
      throw new GrpcInvalidArgumentException('HostState heartbeat signer is required');
    }

    const context = await this.resolveHeartbeatContext();
    let signerKeyHash: string | undefined;
    try {
      signerKeyHash = await this.lucidService.getPublicKeyHash(request.signer);
    } catch {
      throw new GrpcInvalidArgumentException('HostState heartbeat signer is not a valid Cardano address');
    }
    if (!signerKeyHash) {
      throw new GrpcInvalidArgumentException('HostState heartbeat signer must use a key payment credential');
    }
    const validity = await this.computeTxValidityWindow();
    const epochEnd = context.epochStartTime + context.schedule.epochLengthMs;
    if (validity.validFromTime < context.epochStartTime || validity.validFromTime >= epochEnd) {
      throw new GrpcFailedPreconditionException('Cardano history has not reached the heartbeat validity epoch');
    }
    const lastHeartbeat = context.hostStateDatum.control.last_heartbeat_time;
    let nextHeartbeat: number;
    try {
      nextHeartbeat = nextHeartbeatTime(context.schedule, lastHeartbeat, validity.validFromTime);
    } catch {
      throw new GrpcFailedPreconditionException('Invalid HostState heartbeat clock');
    }
    const nextMidpoint = epochEnd + Math.floor(context.schedule.epochLengthMs / 2);
    // Indexed block evidence identifies an ordinary HostState anchor. Datum
    // monitoring timestamps are caller-written and cannot establish its epoch.
    if (context.hostStateEpoch === context.currentEpoch) {
      return this.statusResponse(context, false, nextMidpoint - validity.validFromTime);
    }
    if (nextHeartbeat > validity.validFromTime) {
      return this.statusResponse(context, false, nextHeartbeat - validity.validFromTime);
    }
    validity.validToTime = Math.min(
      validity.validToTime,
      validity.validFromTime + HEARTBEAT_MAX_VALIDITY_MS,
      epochEnd - context.slotLengthMs,
    );
    if (!heartbeatWindowAllowed(context.schedule, lastHeartbeat, validity.validFromTime, validity.validToTime)) {
      return this.statusResponse(context, false, nextMidpoint - validity.validFromTime);
    }

    if (typeof context.hostStateDatum.control.shutdown === 'object' && 'ShuttingDown' in context.hostStateDatum.control.shutdown) {
      throw new GrpcFailedPreconditionException('HostState heartbeat is disabled while the bridge is shutting down');
    }

    const snapshot = await this.ibcTreeStore.getAlignedSnapshot();
    if (
      snapshot.root !== context.hostStateDatum.state.ibc_state_root ||
      snapshot.hostState.txHash !== context.hostStateUtxo.txHash ||
      snapshot.hostState.outputIndex !== context.hostStateUtxo.outputIndex
    ) {
      throw new GrpcFailedPreconditionException('HostState changed before heartbeat, retry with current inputs');
    }
    const treeUpdate = this.ibcTreeStore.computeRootWithHeartbeatUpdate(snapshot.root);

    const updatedHostStateDatum: HostStateDatum = {
      ...context.hostStateDatum,
      state: {
        ...context.hostStateDatum.state,
        version: context.hostStateDatum.state.version + 1n,
        last_update_time: BigInt(validity.validToTime),
      },
      control: {
        ...context.hostStateDatum.control,
        last_heartbeat_time: BigInt(validity.validToTime),
      },
    };

    const encodedHostStateRedeemer = await this.lucidService.encode('Heartbeat', 'host_state_redeemer');
    const encodedUpdatedHostStateDatum = await this.lucidService.encode(updatedHostStateDatum, 'host_state');
    const { unsignedTxBytes } = await this.txOperationRunnerService.run({
      operationName: 'hostStateHeartbeat',
      unsignedTx: () =>
        this.lucidService.createUnsignedHostStateHeartbeatTransaction(
          context.hostStateUtxo,
          encodedHostStateRedeemer,
          encodedUpdatedHostStateDatum,
          signerKeyHash,
        ),
      validity: {
        apply: (builder: TxBuilder) => builder.validFrom(validity.validFromTime).validTo(validity.validToTime),
      },
      wallet: {
        mode: 'refresh_from_address',
        address: request.signer,
        context: 'hostStateHeartbeat',
      },
      completeOptions: {
        localUPLCEval: false,
        setCollateral: TRANSACTION_SET_COLLATERAL,
      },
      // The tree stays unchanged but its HostState output reference must advance.
      pendingTreeUpdate: {
        expectedNewRoot: context.hostStateDatum.state.ibc_state_root,
        commit: treeUpdate.commit,
      },
    });

    this.logger.log(
      `Built HostState heartbeat from epoch ${context.hostStateEpoch} for current epoch ${context.currentEpoch}`,
    );
    return {
      ...this.statusResponse(context, true, nextMidpoint - validity.validFromTime),
      unsigned_tx: {
        type_url: '',
        value: unsignedTxBytes,
      },
    };
  }

  private async resolveHeartbeatContext(): Promise<HeartbeatContext> {
    const [hostStateUtxo, latestBlock] = await Promise.all([
      this.lucidService.findUtxoAtHostStateNFT(4n),
      this.historyService.findLatestBlock(),
    ]);
    if (!latestBlock) {
      throw new GrpcFailedPreconditionException(
        'Cannot evaluate HostState heartbeat before Cardano block history is ready',
      );
    }
    if (!hostStateUtxo.datum) {
      throw new GrpcInternalException('HostState UTxO has no inline datum');
    }

    const hostStateEvidence = await this.historyService.findTransactionEvidenceByHash(hostStateUtxo.txHash);
    if (!hostStateEvidence) {
      throw new GrpcFailedPreconditionException(`HostState transaction ${hostStateUtxo.txHash} is not indexed yet`);
    }
    const hostStateBlock = await this.historyService.findBlockByHeight(BigInt(hostStateEvidence.blockNo));
    if (!hostStateBlock) {
      throw new GrpcFailedPreconditionException(
        `Block ${hostStateEvidence.blockNo} for HostState transaction ${hostStateUtxo.txHash} is not indexed yet`,
      );
    }
    if (hostStateBlock.epochNo > latestBlock.epochNo) {
      throw new GrpcFailedPreconditionException(
        `History tip epoch ${latestBlock.epochNo} is behind HostState epoch ${hostStateBlock.epochNo}`,
      );
    }

    let schedule: HeartbeatSchedule;
    try {
      schedule = checkedHeartbeatSchedule(this.configService.get('deployment')?.heartbeatSchedule);
    } catch (error) {
      throw new GrpcFailedPreconditionException(String(error));
    }
    const endpoint = this.configService.get<string>('ogmiosEndpoint');
    if (!endpoint) throw new GrpcFailedPreconditionException('Cannot schedule HostState heartbeat without Ogmios');
    const eras = await ogmiosRequest<Parameters<typeof epochTimingAtSlot>[0]>(
      endpoint,
      'queryLedgerState/eraSummaries',
      {},
    );
    const timing = epochTimingAtSlot(eras, latestBlock.slotNo, latestBlock.epochNo);
    const blockTime = Number(latestBlock.timestampUnixNs / 1_000_000n);
    const epochStartTime = blockTime - Number(latestBlock.slotNo - timing.firstEpochSlot) * timing.slotLengthMs;
    if (
      !Number.isSafeInteger(epochStartTime) ||
      schedule.epochLengthMs !== Number(timing.epochLengthSlots) * timing.slotLengthMs ||
      epochStartTime < schedule.epochOriginMs ||
      (epochStartTime - schedule.epochOriginMs) % schedule.epochLengthMs !== 0
    ) {
      throw new GrpcFailedPreconditionException('Deployment heartbeat epoch timing does not match Cardano');
    }
    return {
      hostStateUtxo,
      hostStateDatum: await this.lucidService.decodeDatum<HostStateDatum>(hostStateUtxo.datum, 'host_state'),
      currentEpoch: latestBlock.epochNo,
      hostStateEpoch: hostStateBlock.epochNo,
      schedule,
      epochStartTime,
      slotLengthMs: timing.slotLengthMs,
    };
  }

  private async computeTxValidityWindow() {
    const ogmiosEndpoint = this.configService.get<string>('ogmiosEndpoint');
    const network = this.configService.get('cardanoNetwork') as Network;
    const slotConfig = this.lucidService.LucidImporter.SLOT_CONFIG_NETWORK?.[network];
    if (!ogmiosEndpoint || !slotConfig || slotConfig.slotLength <= 0) {
      throw new GrpcInternalException(`HostState heartbeat has no valid Ogmios/slot configuration for ${network}`);
    }
    return computeLedgerAnchoredValidityWindow(ogmiosEndpoint, slotConfig, TRANSACTION_TIME_TO_LIVE);
  }

  private statusResponse(
    context: HeartbeatContext,
    heartbeatRequired: boolean,
    nextCheckDelayMs: number,
  ): BuildHostStateHeartbeatResponse {
    return {
      heartbeat_required: heartbeatRequired,
      current_epoch: context.currentEpoch,
      host_state_epoch: context.hostStateEpoch,
      next_check_delay_ms: Math.max(1_000, nextCheckDelayMs),
    };
  }
}
