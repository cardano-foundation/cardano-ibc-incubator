import { Test, TestingModule } from '@nestjs/testing';
import { Metadata } from '@grpc/grpc-js';
import { QueryController } from '../query.controller';
import { QueryService } from '../services/query.service';
import { ConnectionService } from '../services/connection.service';
import { ChannelService } from '../services/channel.service';
import { PacketService } from '../services/packet.service';
import { DenomTraceService } from '../services/denom-trace.service';
import { BridgeManifestService } from '../services/bridge-manifest.service';

describe('QueryController (modern)', () => {
  let controller: QueryController;
  let queryServiceMock: Record<string, jest.Mock>;
  let connectionServiceMock: Record<string, jest.Mock>;
  let channelServiceMock: Record<string, jest.Mock>;
  let packetServiceMock: Record<string, jest.Mock>;
  let bridgeManifestServiceMock: Record<string, jest.Mock>;

  beforeEach(async () => {
    // These are controller-level tests: every downstream service is mocked so we
    // can verify routing/shape behavior without coupling to service internals.
    queryServiceMock = {
      queryClientState: jest.fn(),
      queryClientStates: jest.fn(),
      queryConsensusState: jest.fn(),
      queryConsensusStates: jest.fn(),
      queryConsensusStateHeights: jest.fn(),
      latestHeight: jest.fn(),
      queryNewClient: jest.fn(),
      queryBlockResults: jest.fn(),
      queryBlockSearch: jest.fn(),
      queryTransactionByHash: jest.fn(),
      queryIBCHeader: jest.fn(),
      queryEvents: jest.fn(),
      queryDenom: jest.fn(),
      queryDenoms: jest.fn(),
    };

    connectionServiceMock = {
      queryConnections: jest.fn(),
      queryClientConnections: jest.fn(),
      queryConnection: jest.fn(),
    };

    channelServiceMock = {
      queryChannels: jest.fn(),
      queryChannel: jest.fn(),
      queryConnectionChannels: jest.fn(),
    };

    packetServiceMock = {
      queryPacketAcknowledgement: jest.fn(),
      queryPacketAcknowledgements: jest.fn(),
      queryPacketCommitment: jest.fn(),
      queryPacketCommitments: jest.fn(),
      queryPacketReceipt: jest.fn(),
      queryUnreceivedPackets: jest.fn(),
      queryUnreceivedAcks: jest.fn(),
      queryProofUnreceivedPackets: jest.fn(),
      queryNextSequenceReceive: jest.fn(),
      QueryNextSequenceAck: jest.fn(),
    };

    bridgeManifestServiceMock = {
      getGrpcBridgeManifestResponse: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [QueryController],
      providers: [
        { provide: QueryService, useValue: queryServiceMock },
        { provide: ConnectionService, useValue: connectionServiceMock },
        { provide: ChannelService, useValue: channelServiceMock },
        { provide: PacketService, useValue: packetServiceMock },
        { provide: DenomTraceService, useValue: {} },
        { provide: BridgeManifestService, useValue: bridgeManifestServiceMock },
      ],
    }).compile();

    controller = module.get<QueryController>(QueryController);
  });

  // Shared helper that enforces the same contract for each controller endpoint:
  // call the expected service method with the raw request and return service output unchanged.
  async function expectDelegation(
    controllerMethod: string,
    serviceMock: Record<string, jest.Mock>,
    serviceMethod: string,
    request: any,
    expected: any,
  ) {
    serviceMock[serviceMethod].mockResolvedValue(expected);

    const response = await (controller as any)[controllerMethod](request);

    expect(serviceMock[serviceMethod]).toHaveBeenCalled();
    expect(serviceMock[serviceMethod].mock.calls[0][0]).toBe(request);
    expect(response).toBe(expected);
  }

  it('delegates queryClientState to QueryService', async () => {
    await expectDelegation('queryClientState', queryServiceMock, 'queryClientState', { client_id: 'c0' }, { ok: 1 });
  });

  it('delegates queryClientStates to QueryService', async () => {
    await expectDelegation(
      'queryClientStates',
      queryServiceMock,
      'queryClientStates',
      { pagination: {} },
      { client_states: [] },
    );
  });

  it('delegates queryConsensusState to QueryService', async () => {
    await expectDelegation(
      'queryConsensusState',
      queryServiceMock,
      'queryConsensusState',
      { client_id: 'c0', revision_number: 1n, revision_height: 2n },
      { ok: 1 },
    );
  });

  it('delegates consensus-state list queries to QueryService', async () => {
    await expectDelegation(
      'queryConsensusStates',
      queryServiceMock,
      'queryConsensusStates',
      { client_id: 'c0' },
      { consensus_states: [] },
    );
    await expectDelegation(
      'queryConsensusStateHeights',
      queryServiceMock,
      'queryConsensusStateHeights',
      { client_id: 'c0' },
      { consensus_state_heights: [] },
    );
  });

  it('delegates LatestHeight to QueryService', async () => {
    await expectDelegation('LatestHeight', queryServiceMock, 'latestHeight', {}, { height: 777n });
  });

  it('delegates NewClient to QueryService and returns its response', async () => {
    const request = { height: 123n } as any;
    const expected = {
      client_state: { type_url: '/ibc.lightclients.probabilistic.v1.ClientState', value: Buffer.from('01', 'hex') },
      consensus_state: {
        type_url: '/ibc.lightclients.probabilistic.v1.ConsensusState',
        value: Buffer.from('02', 'hex'),
      },
    } as any;
    queryServiceMock.queryNewClient.mockResolvedValue(expected);

    const response = await controller.NewClient(request);

    expect(queryServiceMock.queryNewClient).toHaveBeenCalledWith(request);
    expect(response).toBe(expected);
  });

  it('propagates NewClient errors from QueryService', async () => {
    const request = { height: 999n } as any;
    queryServiceMock.queryNewClient.mockRejectedValue(new Error('Not found: "height" 999 not found'));

    await expect(controller.NewClient(request)).rejects.toThrow('Not found: "height" 999 not found');
  });

  it('delegates BlockResults to QueryService', async () => {
    await expectDelegation('BlockResults', queryServiceMock, 'queryBlockResults', { height: 10n }, { txs_results: [] });
  });

  it('delegates queryConnections to ConnectionService', async () => {
    await expectDelegation(
      'queryConnections',
      connectionServiceMock,
      'queryConnections',
      { pagination: {} },
      { connections: [] },
    );
  });

  it('delegates queryClientConnections to ConnectionService', async () => {
    await expectDelegation(
      'queryClientConnections',
      connectionServiceMock,
      'queryClientConnections',
      { client_id: '07-tendermint-0' },
      { connection_paths: ['connection-0'] },
    );
  });

  it('delegates queryConnection to ConnectionService', async () => {
    await expectDelegation(
      'queryConnection',
      connectionServiceMock,
      'queryConnection',
      { connection_id: 'connection-0' },
      { connection: {} },
    );
  });

  it('delegates queryChannels to ChannelService', async () => {
    await expectDelegation('queryChannels', channelServiceMock, 'queryChannels', { pagination: {} }, { channels: [] });
  });

  it('forwards a proof-free channel read at the requested height', async () => {
    const metadata = new Metadata();
    metadata.set('x-cardano-include-proof', 'false');
    metadata.set('x-cosmos-block-height', '123');
    const request = { port_id: 'transfer', channel_id: 'channel-1' };
    await controller.queryChannel(request, metadata);
    expect(channelServiceMock.queryChannel).toHaveBeenCalledWith(request, { includeProof: false, queryHeight: 123n });
  });

  it('delegates queryChannel to ChannelService', async () => {
    await expectDelegation(
      'queryChannel',
      channelServiceMock,
      'queryChannel',
      { channel_id: 'channel-0' },
      { channel: {} },
    );
  });

  it('delegates queryConnectionChannels to ChannelService', async () => {
    await expectDelegation(
      'queryConnectionChannels',
      channelServiceMock,
      'queryConnectionChannels',
      { connection: 'connection-0' },
      { channels: [] },
    );
  });

  it('delegates queryPacketAcknowledgement to PacketService', async () => {
    await expectDelegation(
      'queryPacketAcknowledgement',
      packetServiceMock,
      'queryPacketAcknowledgement',
      { port_id: 'transfer', channel_id: 'channel-0', sequence: 1n },
      { acknowledgement: Buffer.from('ok') },
    );
  });

  it('delegates queryPacketAcknowledgements to PacketService', async () => {
    await expectDelegation(
      'queryPacketAcknowledgements',
      packetServiceMock,
      'queryPacketAcknowledgements',
      { port_id: 'transfer', channel_id: 'channel-0' },
      { acknowledgements: [] },
    );
  });

  it('delegates queryPacketCommitment to PacketService', async () => {
    await expectDelegation(
      'queryPacketCommitment',
      packetServiceMock,
      'queryPacketCommitment',
      { port_id: 'transfer', channel_id: 'channel-0', sequence: 1n },
      { commitment: Buffer.from('c') },
    );
  });

  it('passes x-cosmos-block-height metadata to proof-bearing packet queries', async () => {
    const metadata = new Metadata();
    metadata.add('x-cosmos-block-height', '123');
    const request = { port_id: 'transfer', channel_id: 'channel-0', sequence: 1n };
    const expected = { commitment: Buffer.from('c') };
    packetServiceMock.queryPacketCommitment.mockResolvedValue(expected);

    const response = await controller.queryPacketCommitment(request as any, metadata);

    expect(packetServiceMock.queryPacketCommitment).toHaveBeenCalledWith(request, { queryHeight: 123n });
    expect(response).toBe(expected);
  });

  it('delegates queryPacketCommitments to PacketService', async () => {
    await expectDelegation(
      'queryPacketCommitments',
      packetServiceMock,
      'queryPacketCommitments',
      { port_id: 'transfer', channel_id: 'channel-0' },
      { commitments: [] },
    );
  });

  it('delegates queryPacketReceipt to PacketService', async () => {
    await expectDelegation(
      'queryPacketReceipt',
      packetServiceMock,
      'queryPacketReceipt',
      { port_id: 'transfer', channel_id: 'channel-0', sequence: 1n },
      { received: true },
    );
  });

  it('delegates queryUnreceivedPackets to PacketService', async () => {
    await expectDelegation(
      'queryUnreceivedPackets',
      packetServiceMock,
      'queryUnreceivedPackets',
      { port_id: 'transfer', channel_id: 'channel-0', packet_commitment_sequences: [1n, 2n] },
      { sequences: [2n] },
    );
  });

  it('delegates queryUnreceivedAcknowledgements to PacketService', async () => {
    // Controller method name differs from the PacketService method (`queryUnreceivedAcks`);
    // this test guards that mapping.
    await expectDelegation(
      'queryUnreceivedAcknowledgements',
      packetServiceMock,
      'queryUnreceivedAcks',
      { port_id: 'transfer', channel_id: 'channel-0', packet_ack_sequences: [1n] },
      { sequences: [] },
    );
  });

  it('delegates queryBlockSearch to QueryService', async () => {
    await expectDelegation('queryBlockSearch', queryServiceMock, 'queryBlockSearch', { page: 1n }, { blocks: [] });
  });

  it('delegates queryTransactionByHash to QueryService', async () => {
    await expectDelegation(
      'queryTransactionByHash',
      queryServiceMock,
      'queryTransactionByHash',
      { hash: 'abc123' },
      { tx: {} },
    );
  });

  it('delegates queryProofUnreceivedPackets to PacketService', async () => {
    await expectDelegation(
      'queryProofUnreceivedPackets',
      packetServiceMock,
      'queryProofUnreceivedPackets',
      { port_id: 'transfer', channel_id: 'channel-0', packet_commitment_sequences: [1n] },
      { sequence: 1n, proof: Buffer.from('p') },
    );
  });

  it('delegates queryIBCHeader to QueryService', async () => {
    await expectDelegation(
      'queryIBCHeader',
      queryServiceMock,
      'queryIBCHeader',
      { height: 500n },
      { header: { type_url: '/ibc.lightclients.probabilistic.v1.ProbabilisticHeader', value: Buffer.from([1]) } },
    );
  });

  it('delegates queryNextSequenceReceive to PacketService', async () => {
    await expectDelegation(
      'queryNextSequenceReceive',
      packetServiceMock,
      'queryNextSequenceReceive',
      { port_id: 'transfer', channel_id: 'channel-0' },
      { next_sequence_receive: 2n },
    );
  });

  it('delegates queryNextSequenceAck to PacketService.QueryNextSequenceAck', async () => {
    await expectDelegation(
      'queryNextSequenceAck',
      packetServiceMock,
      'QueryNextSequenceAck',
      { port_id: 'transfer', channel_id: 'channel-0' },
      { next_sequence_receive: 3n },
    );
  });

  it('delegates queryEvents to QueryService', async () => {
    await expectDelegation('queryEvents', queryServiceMock, 'queryEvents', { key: 'tx.height' }, { events: [] });
  });

  it('delegates queryBridgeManifest to BridgeManifestService', async () => {
    bridgeManifestServiceMock.getGrpcBridgeManifestResponse.mockReturnValue({
      manifest: { deployment_id: 'cardano-devnet:policy.token' },
    });

    const response = await controller.queryBridgeManifest({});

    expect(bridgeManifestServiceMock.getGrpcBridgeManifestResponse).toHaveBeenCalledWith();
    expect(response).toEqual({
      manifest: { deployment_id: 'cardano-devnet:policy.token' },
    });
  });

  it('delegates denom to QueryService', async () => {
    await expectDelegation(
      'denom',
      queryServiceMock,
      'queryDenom',
      { hash: 'abc123' },
      { denom: { base: 'stake', trace: [{ port_id: 'transfer', channel_id: 'channel-0' }] } },
    );
  });

  it('delegates denoms to QueryService', async () => {
    await expectDelegation('denoms', queryServiceMock, 'queryDenoms', { pagination: {} }, { denoms: [] });
  });
});
