import { PacketAlreadyClearedError, PacketAlreadyReceivedError, PacketLaneAccountingCapacityError } from '@cardano-ibc/tx-builder-runtime/packetLaneTransactions';
import { Controller, UseGuards } from '@nestjs/common';
import { GrpcMethod } from '@nestjs/microservices';
import {
  MsgCreateClientResponse,
  MsgCreateClient,
  MsgUpgradeClient,
  MsgUpgradeClientResponse,
  MsgRecoverClient,
  MsgRecoverClientResponse,
  MsgUpdateClient,
  MsgUpdateClientResponse,
} from '@cardano-ibc/proto-types/build/ibc/core/client/v1/tx';
import {
  MsgConnectionOpenAck,
  MsgConnectionOpenAckResponse,
  MsgConnectionOpenConfirm,
  MsgConnectionOpenConfirmResponse,
  MsgConnectionOpenInit,
  MsgConnectionOpenInitResponse,
  MsgConnectionOpenTry,
  MsgConnectionOpenTryResponse,
} from '@cardano-ibc/proto-types/build/ibc/core/connection/v1/tx';
import {
  MsgAcknowledgement,
  MsgAcknowledgementResponse,
  MsgChannelCloseConfirm,
  MsgChannelCloseConfirmResponse,
  MsgChannelOpenAck,
  MsgChannelOpenAckResponse,
  MsgChannelOpenConfirm,
  MsgChannelOpenConfirmResponse,
  MsgChannelOpenInit,
  MsgChannelOpenInitResponse,
  MsgChannelOpenTry,
  MsgChannelOpenTryResponse,
  MsgRecvPacket,
  MsgRecvPacketResponse,
  ResponseResultType,
  MsgTimeout,
  MsgTimeoutOnClose,
  MsgTimeoutOnCloseResponse,
  MsgTimeoutResponse,
  MsgTransfer,
  MsgTransferResponse,
  MsgChannelCloseInit,
  MsgChannelCloseInitResponse,
} from '@cardano-ibc/proto-types/build/ibc/core/channel/v1/tx';
import { ConnectionService } from './connection.service';
import { ClientService } from './client.service';
import { ChannelService } from './channel.service';
import { ChannelUpgradeService } from './channel-upgrade.service';
import {
  MsgChannelUpgradeInit,
  MsgChannelUpgradeInitResponse,
  MsgChannelUpgradeTry,
  MsgChannelUpgradeTryResponse,
  MsgChannelUpgradeAck,
  MsgChannelUpgradeAckResponse,
  MsgChannelUpgradeConfirm,
  MsgChannelUpgradeConfirmResponse,
  MsgChannelUpgradeOpen,
  MsgChannelUpgradeOpenResponse,
  MsgChannelUpgradeTimeout,
  MsgChannelUpgradeTimeoutResponse,
  MsgChannelUpgradeCancel,
  MsgChannelUpgradeCancelResponse,
  MsgChannelUpgradeFlush,
  MsgChannelUpgradeFlushResponse,
} from '@cardano-ibc/proto-types/build/ibc/core/channel/v1/tx';
import { PacketLaneService, BuildPacketBatchRequest, BuildPacketBatchResponse } from './packet-lane.service';
import { PacketService } from './packet.service';
import { SubmissionService } from './submission.service';
import { SubmitSignedTxRequest, SubmitSignedTxResponse } from './dto/submit-signed-tx.dto';
import { BuildHostStateHeartbeatRequest, BuildHostStateHeartbeatResponse } from './dto/host-state-heartbeat.dto';
import {
  CompactPacketBalancesRequest,
  MsgPrunePacketHistory,
  MsgPrunePacketHistoryResponse,
} from '@cardano-ibc/proto-types/build/ibc/cardano/v1/tx';
import { validateAndFormatPrunePacketHistoryParams } from './helper/packet.validate';
import { GATEWAY_GRPC_ERROR_CODE, gatewayGrpcError, GrpcFailedPreconditionException, GrpcUnavailableException } from '../exception/grpc_exceptions';
import { PacketInputsBusyError } from './tx-input-reservations';
import { HostStateHeartbeatService } from './host-state-heartbeat.service';
import { GrpcAuthGuard } from '../security/grpc-auth.guard';
import { HistoricalReadOnlyGuard } from '../security/historical-read-only.guard';
import { ObserveTxRequest, ObserveTxResponse } from './dto/observe-tx.dto';

@Controller()
@UseGuards(GrpcAuthGuard, HistoricalReadOnlyGuard)
export class TxController {
  constructor(
    private readonly clientService: ClientService,
    private readonly connectionService: ConnectionService,
    private readonly channelService: ChannelService,
    private readonly channelUpgradeService: ChannelUpgradeService,
    private readonly packetService: PacketService,
    private readonly packetLaneService: PacketLaneService,
    private readonly submissionService: SubmissionService,
    private readonly hostStateHeartbeatService: HostStateHeartbeatService,
  ) {}

  @GrpcMethod('CardanoMsg', 'CompactPacketBalances')
  async CompactPacketBalances(data: CompactPacketBalancesRequest): Promise<MsgPrunePacketHistoryResponse> {
    return this.packetLaneService.compactBalances(data);
  }

  @GrpcMethod('Msg', 'CreateClient')
  async CreateClient(data: MsgCreateClient): Promise<MsgCreateClientResponse> {
    const response: MsgCreateClientResponse = await this.clientService.createClient(data);
    return response;
  }
  @GrpcMethod('Msg', 'UpdateClient')
  async UpdateClient(data: MsgUpdateClient): Promise<MsgUpdateClientResponse> {
    const response: MsgUpdateClientResponse = await this.clientService.updateClient(data);
    return response;
  }
  @GrpcMethod('Msg', 'UpgradeClient')
  async UpgradeClient(data: MsgUpgradeClient): Promise<MsgUpgradeClientResponse> {
    return this.clientService.upgradeClient(data);
  }

  @GrpcMethod('Msg', 'RecoverClient')
  async RecoverClient(data: MsgRecoverClient): Promise<MsgRecoverClientResponse> {
    return this.clientService.recoverClient(data);
  }
  @GrpcMethod('Msg', 'ConnectionOpenInit')
  async ConnectionOpenInit(data: MsgConnectionOpenInit): Promise<MsgConnectionOpenInitResponse> {
    const response: MsgUpdateClientResponse = await this.connectionService.connectionOpenInit(data);
    return response;
  }
  /* istanbul ignore next */
  @GrpcMethod('Msg', 'ConnectionOpenTry')
  async ConnectionOpenTry(data: MsgConnectionOpenTry): Promise<MsgConnectionOpenTryResponse> {
    const response: MsgConnectionOpenTryResponse = await this.connectionService.connectionOpenTry(data);
    return response;
  }
  @GrpcMethod('Msg', 'ConnectionOpenAck')
  async ConnectionOpenAck(data: MsgConnectionOpenAck): Promise<MsgConnectionOpenAckResponse> {
    const response: MsgConnectionOpenAckResponse = await this.connectionService.connectionOpenAck(data);
    return response;
  }
  /* istanbul ignore next */
  @GrpcMethod('Msg', 'ConnectionOpenConfirm')
  async ConnectionOpenConfirm(data: MsgConnectionOpenConfirm): Promise<MsgConnectionOpenConfirmResponse> {
    const response: MsgConnectionOpenConfirmResponse = await this.connectionService.connectionOpenConfirm(data);
    return response;
  }
  @GrpcMethod('Msg', 'ChannelOpenInit')
  async ChannelOpenInit(data: MsgChannelOpenInit): Promise<MsgChannelOpenInitResponse> {
    const response: MsgChannelOpenInitResponse = await this.channelService.channelOpenInit(data);
    return response;
  }
  /* istanbul ignore next */
  @GrpcMethod('Msg', 'ChannelOpenTry')
  async ChannelChannelOpenTry(data: MsgChannelOpenTry): Promise<MsgChannelOpenTryResponse> {
    const response: MsgChannelOpenTryResponse = await this.channelService.channelOpenTry(data);
    return response;
  }
  @GrpcMethod('Msg', 'ChannelOpenAck')
  async ChannelOpenAck(data: MsgChannelOpenAck): Promise<MsgChannelOpenAckResponse> {
    const response: MsgChannelOpenAckResponse = await this.channelService.channelOpenAck(data);
    return response;
  }
  /* istanbul ignore next */
  @GrpcMethod('Msg', 'ChannelOpenConfirm')
  async ChannelOpenConfirm(data: MsgChannelOpenConfirm): Promise<MsgChannelOpenConfirmResponse> {
    const response: MsgChannelOpenConfirmResponse = await this.channelService.channelOpenConfirm(data);
    return response;
  }
  @GrpcMethod('Msg', 'RecvPacket')
  async RecvPacket(data: MsgRecvPacket): Promise<MsgRecvPacketResponse> {
    if (data.packet?.destination_port === 'transfer') {
      try {
        return await this.packetLaneService.settle(data, 'receive');
      } catch (error) {
        if (error instanceof PacketAlreadyReceivedError) {
          return { result: ResponseResultType.RESPONSE_RESULT_TYPE_NOOP };
        }
        if (error instanceof PacketLaneAccountingCapacityError) {
          throw new GrpcFailedPreconditionException(gatewayGrpcError(GATEWAY_GRPC_ERROR_CODE.PACKET_LANE_FULL, error.message));
        }
        if (error instanceof PacketInputsBusyError) {
          throw new GrpcUnavailableException(gatewayGrpcError(GATEWAY_GRPC_ERROR_CODE.PACKET_INPUTS_BUSY, error.message));
        }
        throw error;
      }
    }
    const response: MsgRecvPacketResponse = await this.packetService.recvPacket(data);
    return response;
  }
  @GrpcMethod('CardanoMsg', 'BuildPacketBatch')
  async BuildPacketBatch(data: BuildPacketBatchRequest): Promise<BuildPacketBatchResponse> {
    try {
      return await this.packetLaneService.batch(data);
    } catch (error) {
      // A cleared packet says nothing about its partner. Retry each acknowledgement separately.
      if (data.acknowledgements?.length && error instanceof PacketAlreadyClearedError) {
        return { stage: 'retry_single', intent_tx_hashes: [] };
      }
      throw error;
    }
  }

  @GrpcMethod('Msg', 'Transfer')
  async Transfer(data: MsgTransfer): Promise<MsgTransferResponse> {
    const response: MsgTransferResponse = await this.packetLaneService.admit(data);
    return response;
  }
  @GrpcMethod('Msg', 'Acknowledgement')
  async Acknowledgement(data: MsgAcknowledgement): Promise<MsgAcknowledgementResponse> {
    if (data.packet?.source_port === 'transfer') {
      try {
        return await this.packetLaneService.settle(data, 'acknowledge');
      } catch (error) {
        if (error instanceof PacketAlreadyClearedError) {
          return { result: ResponseResultType.RESPONSE_RESULT_TYPE_NOOP };
        }
        throw error;
      }
    }
    const response: MsgAcknowledgementResponse = await this.packetService.acknowledgementPacket(data);
    return response;
  }
  @GrpcMethod('Msg', 'Timeout')
  async Timeout(data: MsgTimeout): Promise<MsgTimeoutResponse> {
    if (data.packet?.source_port === 'transfer') return this.packetLaneService.settle(data, 'timeout');
    const response: MsgTimeoutResponse = await this.packetService.timeoutPacket(data);
    return response;
  }
  @GrpcMethod('Msg', 'TimeoutOnClose')
  async TimeoutOnClose(data: MsgTimeoutOnClose): Promise<MsgTimeoutOnCloseResponse> {
    if (data.packet?.source_port === 'transfer') return this.packetLaneService.settle(data, 'timeout');
    const response: MsgTimeoutOnCloseResponse = await this.packetService.timeoutOnClosePacket(data);
    return response;
  }
  @GrpcMethod('Msg', 'ChannelCloseInit')
  async ChannelCloseInit(data: MsgChannelCloseInit): Promise<MsgChannelCloseInitResponse> {
    const response: MsgChannelCloseInitResponse = await this.channelService.channelCloseInit(data);
    return response;
  }
  @GrpcMethod('Msg', 'ChannelCloseConfirm')
  async ChannelCloseConfirm(data: MsgChannelCloseConfirm): Promise<MsgChannelCloseConfirmResponse> {
    const response: MsgChannelCloseConfirmResponse = await this.channelService.channelCloseConfirm(data);
    return response;
  }

  @GrpcMethod('Msg', 'ChannelUpgradeInit')
  async ChannelUpgradeInit(data: MsgChannelUpgradeInit): Promise<MsgChannelUpgradeInitResponse> {
    return this.channelUpgradeService.channelUpgradeInit(data);
  }
  @GrpcMethod('Msg', 'ChannelUpgradeTry')
  async ChannelUpgradeTry(data: MsgChannelUpgradeTry): Promise<MsgChannelUpgradeTryResponse> {
    return this.channelUpgradeService.channelUpgradeTry(data);
  }
  @GrpcMethod('Msg', 'ChannelUpgradeAck')
  async ChannelUpgradeAck(data: MsgChannelUpgradeAck): Promise<MsgChannelUpgradeAckResponse> {
    return this.channelUpgradeService.channelUpgradeAck(data);
  }
  @GrpcMethod('Msg', 'ChannelUpgradeConfirm')
  async ChannelUpgradeConfirm(data: MsgChannelUpgradeConfirm): Promise<MsgChannelUpgradeConfirmResponse> {
    return this.channelUpgradeService.channelUpgradeConfirm(data);
  }
  @GrpcMethod('Msg', 'ChannelUpgradeOpen')
  async ChannelUpgradeOpen(data: MsgChannelUpgradeOpen): Promise<MsgChannelUpgradeOpenResponse> {
    return this.channelUpgradeService.channelUpgradeOpen(data);
  }
  @GrpcMethod('Msg', 'ChannelUpgradeTimeout')
  async ChannelUpgradeTimeout(data: MsgChannelUpgradeTimeout): Promise<MsgChannelUpgradeTimeoutResponse> {
    return this.channelUpgradeService.channelUpgradeTimeout(data);
  }
  @GrpcMethod('Msg', 'ChannelUpgradeCancel')
  async ChannelUpgradeCancel(data: MsgChannelUpgradeCancel): Promise<MsgChannelUpgradeCancelResponse> {
    return this.channelUpgradeService.channelUpgradeCancel(data);
  }
  @GrpcMethod('Msg', 'ChannelUpgradeFlush')
  async ChannelUpgradeFlush(data: MsgChannelUpgradeFlush): Promise<MsgChannelUpgradeFlushResponse> {
    return this.channelUpgradeService.channelUpgradeFlush(data);
  }

  /**
   * Submits a signed Cardano transaction.
   * Called by Hermes relayer after signing the unsigned transaction.
   */
  @GrpcMethod('CardanoMsg', 'SubmitSignedTx')
  async SubmitSignedTx(data: SubmitSignedTxRequest): Promise<SubmitSignedTxResponse> {
    const response: SubmitSignedTxResponse = await this.submissionService.submitSignedTransaction(data);
    return response;
  }

  /**
   * Finalizes Gateway state for a transaction Hermes submitted directly to a
   * trusted Cardano node. No signed transaction bytes cross this RPC boundary.
   */
  @GrpcMethod('CardanoMsg', 'ObserveTx')
  async ObserveTx(data: ObserveTxRequest): Promise<ObserveTxResponse> {
    return this.submissionService.observeTransaction(data);
  }

  @GrpcMethod('CardanoMsg', 'BuildHostStateHeartbeat')
  async BuildHostStateHeartbeat(data: BuildHostStateHeartbeatRequest): Promise<BuildHostStateHeartbeatResponse> {
    return this.hostStateHeartbeatService.buildHeartbeat(data);
  }

  @GrpcMethod('CardanoMsg', 'PrunePacketHistory')
  async PrunePacketHistory(data: MsgPrunePacketHistory): Promise<MsgPrunePacketHistoryResponse> {
    return this.packetService.prunePacketHistory(validateAndFormatPrunePacketHistoryParams(data));
  }
}
