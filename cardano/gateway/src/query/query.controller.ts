import { Controller } from '@nestjs/common';
import { GrpcMethod } from '@nestjs/microservices';
import { Metadata, ServerUnaryCall } from '@grpc/grpc-js';
import {
  QueryClientStateResponse,
  QueryClientStateRequest,
  QueryClientStatesRequest,
  QueryClientStatesResponse,
  QueryConsensusStateRequest,
  QueryConsensusStateResponse,
  QueryConsensusStatesRequest,
  QueryConsensusStatesResponse,
  QueryConsensusStateHeightsRequest,
  QueryConsensusStateHeightsResponse,
  QueryLatestHeightRequest,
  QueryLatestHeightResponse,
  QueryNewClientRequest,
  QueryNewClientResponse,
} from '@cardano-ibc/proto-types/build/ibc/core/client/v1/query';
import {
  QueryClientConnectionsRequest,
  QueryClientConnectionsResponse,
  QueryConnectionRequest,
  QueryConnectionResponse,
  QueryConnectionsRequest,
  QueryConnectionsResponse,
} from '@cardano-ibc/proto-types/build/ibc/core/connection/v1/query';

import {
  QueryChannelRequest,
  QueryUpgradeErrorRequest,
  QueryUpgradeErrorResponse,
  QueryUpgradeRequest,
  QueryUpgradeResponse,
  QueryChannelResponse,
  QueryChannelsRequest,
  QueryChannelsResponse,
  QueryConnectionChannelsRequest,
  QueryConnectionChannelsResponse,
  QueryPacketAcknowledgementRequest,
  QueryPacketAcknowledgementResponse,
  QueryPacketAcknowledgementsRequest,
  QueryPacketAcknowledgementsResponse,
  QueryPacketCommitmentRequest,
  QueryPacketCommitmentResponse,
  QueryPacketCommitmentsRequest,
  QueryPacketCommitmentsResponse,
  QueryPacketReceiptRequest,
  QueryPacketReceiptResponse,
  QueryUnreceivedPacketsRequest,
  QueryUnreceivedPacketsResponse,
  QueryUnreceivedAcksRequest,
  QueryUnreceivedAcksResponse,
  QueryProofUnreceivedPacketsRequest,
  QueryProofUnreceivedPacketsResponse,
  QueryNextSequenceReceiveRequest,
  QueryNextSequenceReceiveResponse,
} from '@cardano-ibc/proto-types/build/ibc/core/channel/v1/query';
import {
  QueryBlockResultsRequest,
  QueryBlockResultsResponse,
  QueryBlockSearchRequest,
  QueryBlockSearchResponse,
  QueryTransactionByHashRequest,
  QueryTransactionByHashResponse,
  QueryIBCHeaderRequest,
  QueryIBCHeaderResponse,
  QueryMithrilStakeCertificatesRequest,
  QueryMithrilStakeCertificatesResponse,
} from '@cardano-ibc/proto-types/build/ibc/core/types/v1/query';
import {
  QueryBridgeManifestRequest,
  QueryBridgeManifestResponse,
  QueryPacketDelayRequest,
  QueryPacketDelayResponse,
  QueryEventsRequest,
  QueryEventsResponse,
} from '@cardano-ibc/proto-types/build/ibc/cardano/v1/query';
import {
  QueryDenomRequest,
  QueryDenomResponse,
  QueryDenomsRequest,
  QueryDenomsResponse,
} from '@cardano-ibc/proto-types/build/ibc/applications/transfer/v1/query';
import { QueryService } from './services/query.service';
import { ConnectionService } from './services/connection.service';
import { ChannelService } from './services/channel.service';
import { PacketService } from './services/packet.service';
import { DenomTraceService } from './services/denom-trace.service';
import { BridgeManifestService } from './services/bridge-manifest.service';
import { getIncludeProofFromMetadata, getQueryHeightFromMetadata } from './helpers/query-height';

@Controller()
export class QueryController {
  constructor(
    private readonly queryService: QueryService,
    private readonly connectionService: ConnectionService,
    private readonly channelService: ChannelService,
    private readonly packetService: PacketService,
    private readonly denomTraceService: DenomTraceService,
    private readonly bridgeManifestService: BridgeManifestService,
  ) {}

  @GrpcMethod('Query', 'PacketDelay')
  async queryPacketDelay(request: QueryPacketDelayRequest): Promise<QueryPacketDelayResponse> {
    return this.connectionService.queryPacketDelay(request);
  }

  @GrpcMethod('Query', 'ClientState')
  async queryClientState(request: QueryClientStateRequest, metadata?: Metadata): Promise<QueryClientStateResponse> {
    const response: QueryClientStateResponse = await this.queryService.queryClientState(request, {
      includeProof: getIncludeProofFromMetadata(metadata),
      queryHeight: getQueryHeightFromMetadata(metadata),
    });
    return response;
  }

  @GrpcMethod('Query', 'ClientStates')
  async queryClientStates(request: QueryClientStatesRequest): Promise<QueryClientStatesResponse> {
    // Hermes uses this batch query to enumerate the clients hosted by the chain.
    // Cardano previously implemented only the single-client query path, which meant
    // relayer tooling could discover `ClientState` for a known id but could not list
    // the ids that exist on-chain in the first place.
    const response: QueryClientStatesResponse = await this.queryService.queryClientStates(request);
    return response;
  }

  @GrpcMethod('Query', 'ConsensusState')
  async queryConsensusState(
    data: QueryConsensusStateRequest,
    metadata?: Metadata,
  ): Promise<QueryConsensusStateResponse> {
    const response: QueryConsensusStateResponse = await this.queryService.queryConsensusState(data, {
      includeProof: getIncludeProofFromMetadata(metadata),
      queryHeight: getQueryHeightFromMetadata(metadata),
    });
    return response;
  }

  @GrpcMethod('Query', 'ConsensusStates')
  async queryConsensusStates(
    data: QueryConsensusStatesRequest,
    metadata?: Metadata,
  ): Promise<QueryConsensusStatesResponse> {
    return this.queryService.queryConsensusStates(data, {
      queryHeight: getQueryHeightFromMetadata(metadata),
    });
  }

  @GrpcMethod('Query', 'ConsensusStateHeights')
  async queryConsensusStateHeights(
    data: QueryConsensusStateHeightsRequest,
    metadata?: Metadata,
  ): Promise<QueryConsensusStateHeightsResponse> {
    return this.queryService.queryConsensusStateHeights(data, {
      queryHeight: getQueryHeightFromMetadata(metadata),
    });
  }

  @GrpcMethod('Query', 'LatestHeight')
  async LatestHeight(
    data: QueryLatestHeightRequest,
    metadata?: Metadata,
    call?: ServerUnaryCall<QueryLatestHeightRequest, QueryLatestHeightResponse>,
  ): Promise<QueryLatestHeightResponse> {
    if (metadata?.get('x-cardano-include-timestamp')[0] === 'true') {
      const status = await this.queryService.latestAcceptedStatus();
      const responseMetadata = new Metadata();
      responseMetadata.set('x-cardano-block-timestamp-ns', status.timestampUnixNs.toString());
      call?.sendMetadata(responseMetadata);
      return { height: status.height };
    }
    return this.queryService.latestHeight(data);
  }

  @GrpcMethod('Query', 'NewClient')
  async NewClient(request: QueryNewClientRequest): Promise<QueryNewClientResponse> {
    const response: QueryNewClientResponse = await this.queryService.queryNewClient(request);
    return response;
  }

  @GrpcMethod('Query', 'BlockResults')
  async BlockResults(request: QueryBlockResultsRequest): Promise<QueryBlockResultsResponse> {
    const response: QueryBlockResultsResponse = await this.queryService.queryBlockResults(request);
    return response as unknown as QueryBlockResultsResponse;
  }

  @GrpcMethod('Query', 'Connections')
  async queryConnections(request: QueryConnectionsRequest): Promise<QueryConnectionsResponse> {
    const response: QueryConnectionsResponse = await this.connectionService.queryConnections(request);
    return response as unknown as QueryConnectionsResponse;
  }

  @GrpcMethod('Query', 'ClientConnections')
  async queryClientConnections(request: QueryClientConnectionsRequest): Promise<QueryClientConnectionsResponse> {
    const response: QueryClientConnectionsResponse = await this.connectionService.queryClientConnections(request);
    return response as unknown as QueryClientConnectionsResponse;
  }

  @GrpcMethod('Query', 'Connection')
  async queryConnection(request: QueryConnectionRequest, metadata?: Metadata): Promise<QueryConnectionResponse> {
    const response: QueryConnectionResponse = await this.connectionService.queryConnection(request, {
      includeProof: getIncludeProofFromMetadata(metadata),
      queryHeight: getQueryHeightFromMetadata(metadata),
    });
    return response as unknown as QueryConnectionResponse;
  }

  @GrpcMethod('Query', 'Channels')
  async queryChannels(request: QueryChannelsRequest): Promise<QueryChannelsResponse> {
    const response: QueryChannelsResponse = await this.channelService.queryChannels(request);
    return response as unknown as QueryChannelsResponse;
  }

  @GrpcMethod('Query', 'Channel')
  async queryChannel(request: QueryChannelRequest, metadata?: Metadata): Promise<QueryChannelResponse> {
    const response: QueryChannelResponse = await this.channelService.queryChannel(request, {
      includeProof: getIncludeProofFromMetadata(metadata),
      queryHeight: getQueryHeightFromMetadata(metadata),
    });
    return response as unknown as QueryChannelResponse;
  }

  @GrpcMethod('Query', 'Upgrade')
  async queryUpgrade(request: QueryUpgradeRequest, metadata?: Metadata): Promise<QueryUpgradeResponse> {
    return this.channelService.queryUpgrade(request, { queryHeight: getQueryHeightFromMetadata(metadata) });
  }

  @GrpcMethod('Query', 'UpgradeError')
  async queryUpgradeError(request: QueryUpgradeErrorRequest, metadata?: Metadata): Promise<QueryUpgradeErrorResponse> {
    return this.channelService.queryUpgradeError(request, { queryHeight: getQueryHeightFromMetadata(metadata) });
  }

  @GrpcMethod('Query', 'ConnectionChannels')
  async queryConnectionChannels(request: QueryConnectionChannelsRequest): Promise<QueryConnectionChannelsResponse> {
    const response: QueryConnectionChannelsResponse = await this.channelService.queryConnectionChannels(request);
    return response as unknown as QueryConnectionChannelsResponse;
  }

  @GrpcMethod('Query', 'PacketAcknowledgement')
  async queryPacketAcknowledgement(
    request: QueryPacketAcknowledgementRequest,
    metadata?: Metadata,
  ): Promise<QueryPacketAcknowledgementResponse> {
    const response: QueryPacketAcknowledgementResponse = await this.packetService.queryPacketAcknowledgement(request, {
      queryHeight: getQueryHeightFromMetadata(metadata),
    });
    return response as unknown as QueryPacketAcknowledgementResponse;
  }

  @GrpcMethod('Query', 'PacketAcknowledgements')
  async queryPacketAcknowledgements(
    request: QueryPacketAcknowledgementsRequest,
    metadata?: Metadata,
  ): Promise<QueryPacketAcknowledgementsResponse> {
    const response: QueryPacketAcknowledgementsResponse = await this.packetService.queryPacketAcknowledgements(request, { queryHeight: getQueryHeightFromMetadata(metadata) });
    return response as unknown as QueryPacketAcknowledgementsResponse;
  }

  @GrpcMethod('Query', 'PacketCommitment')
  async queryPacketCommitment(
    request: QueryPacketCommitmentRequest,
    metadata?: Metadata,
  ): Promise<QueryPacketCommitmentResponse> {
    const response: QueryPacketCommitmentResponse = await this.packetService.queryPacketCommitment(request, {
      queryHeight: getQueryHeightFromMetadata(metadata),
    });
    return response as unknown as QueryPacketCommitmentResponse;
  }

  @GrpcMethod('Query', 'PacketCommitments')
  async queryPacketCommitments(request: QueryPacketCommitmentsRequest, metadata?: Metadata): Promise<QueryPacketCommitmentsResponse> {
    const response: QueryPacketCommitmentsResponse = await this.packetService.queryPacketCommitments(request, { queryHeight: getQueryHeightFromMetadata(metadata) });
    return response as unknown as QueryPacketCommitmentsResponse;
  }

  @GrpcMethod('Query', 'PacketReceipt')
  async queryPacketReceipt(
    request: QueryPacketReceiptRequest,
    metadata?: Metadata,
  ): Promise<QueryPacketReceiptResponse> {
    const response: QueryPacketReceiptResponse = await this.packetService.queryPacketReceipt(request, {
      queryHeight: getQueryHeightFromMetadata(metadata),
    });
    return response as unknown as QueryPacketReceiptResponse;
  }
  // write api query UnreceivedPackets
  @GrpcMethod('Query', 'UnreceivedPackets')
  async queryUnreceivedPackets(request: QueryUnreceivedPacketsRequest): Promise<QueryUnreceivedPacketsResponse> {
    const response: QueryUnreceivedPacketsResponse = await this.packetService.queryUnreceivedPackets(request);
    return response as unknown as QueryUnreceivedPacketsResponse;
  }
  @GrpcMethod('Query', 'UnreceivedAcks')
  async queryUnreceivedAcknowledgements(request: QueryUnreceivedAcksRequest): Promise<QueryUnreceivedAcksResponse> {
    const response: QueryUnreceivedAcksResponse = await this.packetService.queryUnreceivedAcks(request);
    return response as unknown as QueryUnreceivedAcksResponse;
  }
  @GrpcMethod('Query', 'BlockSearch')
  async queryBlockSearch(request: QueryBlockSearchRequest): Promise<QueryBlockSearchResponse> {
    const response: QueryBlockSearchResponse = await this.queryService.queryBlockSearch(request);
    return response as unknown as QueryBlockSearchResponse;
  }
  @GrpcMethod('Query', 'TransactionByHash')
  async queryTransactionByHash(request: QueryTransactionByHashRequest): Promise<QueryTransactionByHashResponse> {
    const response: QueryTransactionByHashResponse = await this.queryService.queryTransactionByHash(request);
    return response as unknown as QueryTransactionByHashResponse;
  }
  @GrpcMethod('Query', 'ProofUnreceivedPackets')
  async queryProofUnreceivedPackets(
    request: QueryProofUnreceivedPacketsRequest,
  ): Promise<QueryProofUnreceivedPacketsResponse> {
    const response: QueryProofUnreceivedPacketsResponse = await this.packetService.queryProofUnreceivedPackets(request);
    return response as unknown as QueryProofUnreceivedPacketsResponse;
  }

  @GrpcMethod('Query', 'IBCHeader')
  async queryIBCHeader(request: QueryIBCHeaderRequest): Promise<QueryIBCHeaderResponse> {
    const response: QueryIBCHeaderResponse = await this.queryService.queryIBCHeader(request);
    return response as unknown as QueryIBCHeaderResponse;
  }

  @GrpcMethod('Query', 'MithrilStakeCertificates')
  async queryMithrilStakeCertificates(
    request: QueryMithrilStakeCertificatesRequest,
  ): Promise<QueryMithrilStakeCertificatesResponse> {
    return this.queryService.queryMithrilStakeCertificates(request);
  }
  @GrpcMethod('Query', 'NextSequenceReceive')
  async queryNextSequenceReceive(
    request: QueryNextSequenceReceiveRequest,
    metadata?: Metadata,
  ): Promise<QueryNextSequenceReceiveResponse> {
    const response: QueryNextSequenceReceiveResponse = await this.packetService.queryNextSequenceReceive(request, {
      queryHeight: getQueryHeightFromMetadata(metadata),
    });
    return response as unknown as QueryNextSequenceReceiveResponse;
  }
  @GrpcMethod('Query', 'NextSequenceAck')
  async queryNextSequenceAck(
    request: QueryNextSequenceReceiveRequest,
    metadata?: Metadata,
  ): Promise<QueryNextSequenceReceiveResponse> {
    const response: QueryNextSequenceReceiveResponse = await this.packetService.QueryNextSequenceAck(request, {
      queryHeight: getQueryHeightFromMetadata(metadata),
    });
    return response as unknown as QueryNextSequenceReceiveResponse;
  }

  @GrpcMethod('Query', 'Events')
  async queryEvents(request: QueryEventsRequest): Promise<QueryEventsResponse> {
    const response: QueryEventsResponse = await this.queryService.queryEvents(request);
    return response as unknown as QueryEventsResponse;
  }

  @GrpcMethod('Query', 'BridgeManifest')
  async queryBridgeManifest(_: QueryBridgeManifestRequest): Promise<QueryBridgeManifestResponse> {
    const response = this.bridgeManifestService.getGrpcBridgeManifestResponse();
    return response as unknown as QueryBridgeManifestResponse;
  }

  @GrpcMethod('Query', 'Denom')
  async denom(request: QueryDenomRequest): Promise<QueryDenomResponse> {
    const response: QueryDenomResponse = await this.queryService.queryDenom(request);
    return response;
  }

  @GrpcMethod('Query', 'Denoms')
  async denoms(request: QueryDenomsRequest): Promise<QueryDenomsResponse> {
    const response: QueryDenomsResponse = await this.queryService.queryDenoms(request);
    return response;
  }
}
