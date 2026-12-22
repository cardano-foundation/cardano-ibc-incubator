import * as settledHeight from '../services/settled-proof-height';
import { createPacketStateMock } from '../../shared/testing/packet-state-test-mock';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Constr, Data } from '@lucid-evolution/lucid';
import { loadSync, ServiceDefinition } from '@grpc/proto-loader';
import { createGrpcOptions } from '../../grpc-client.options';
import { ClientState, ConsensusState } from '@cardano-ibc/proto-types/build/ibc/lightclients/tendermint/v1/tendermint';
import { DenomTraceService } from '../services/denom-trace.service';
import { ChannelService } from '../services/channel.service';
import { ConnectionService } from '../services/connection.service';
import { PacketService } from '../services/packet.service';
import { QueryService } from '../services/query.service';
import { KupoService } from '../../shared/modules/kupo/kupo.service';
import { LucidService } from '../../shared/modules/lucid/lucid.service';
import { MiniProtocalsService } from '../../shared/modules/mini-protocals/mini-protocals.service';
import { HistoryService, HistoryTxEvidence } from '../services/history.service';
import { UtxoDto } from '../dtos/utxo.dto';
import { decodeChannelDatum } from '../../shared/types/channel/channel-datum';
import { decodeConnectionDatum } from '../../shared/types/connection/connection-datum';
import { decodeClientDatum } from '@shared/types/client-datum';
import { normalizeClientStateFromDatum } from '@shared/helpers/client-state';
import { normalizeConsensusStateFromDatum } from '@shared/helpers/consensus-state';
import { IbcTreeStateStore } from '../../shared/helpers/ibc-state-root';
import { hashSHA256 } from '../../shared/helpers/hex';
import { decodeSpendChannelRedeemer } from '../../shared/types/channel/channel-redeemer';
import { decodeIBCModuleRedeemer } from '../../shared/types/port/ibc_module_redeemer';
import * as stabilityEvidence from '../services/stability-evidence';
import { validChannelIdentifiers } from '../helpers/channel.validate';
import { GrpcInvalidArgumentException, GrpcNotFoundException } from '../../exception/grpc_exceptions';

jest.mock('../../shared/types/channel/channel-datum', () => ({
  decodeChannelDatum: jest.fn(),
}));
jest.mock('../../shared/types/connection/connection-datum', () => ({ decodeConnectionDatum: jest.fn() }));

jest.mock('@shared/types/client-datum', () => ({
  decodeClientDatum: jest.fn(),
}));

jest.mock('@shared/helpers/client-state', () => ({
  normalizeClientStateFromDatum: jest.fn(),
}));

jest.mock('@shared/helpers/consensus-state', () => ({
  normalizeConsensusStateFromDatum: jest.fn(),
}));

jest.mock('../../shared/helpers/ics23-proof-serialization', () => ({
  serializeExistenceProof: jest.fn(() => Buffer.from('existence-proof')),
  serializeNonExistenceProof: jest.fn(() => Buffer.from('non-existence-proof')),
}));

jest.mock('../../shared/types/channel/channel-redeemer', () => ({
  decodeSpendChannelRedeemer: jest.fn(),
}));

jest.mock('../../shared/types/port/ibc_module_redeemer', () => ({
  decodeIBCModuleRedeemer: jest.fn(),
}));

const HISTORICAL_HEIGHT = 123n;
const LATEST_ACCEPTED_HEIGHT = 200n;
const HISTORICAL_ROOT = 'ab'.repeat(32);
const CHANNEL_TOKEN_UNIT = 'policychannel-token';
const CLIENT_POLICY_ID = 'aa'.repeat(28);
const CLIENT_TOKEN_NAME = 'bb'.repeat(24) + '30';
const CLIENT_TOKEN_UNIT = CLIENT_POLICY_ID + CLIENT_TOKEN_NAME;
const CONSENSUS_VALUE = Data.to(new Constr(0, [1_000n, '11'.repeat(32), new Constr(0, ['22'.repeat(32)])]));
const SUCCESS_ACKNOWLEDGEMENT_HEX = toHex(JSON.stringify({ result: 'AQ==' }));
const SUCCESS_ACKNOWLEDGEMENT_COMMITMENT = hashSHA256(SUCCESS_ACKNOWLEDGEMENT_HEX);
const PACKET_COMMITMENT_HEX = '12'.repeat(32);

function channelQueryWireResponse(methodName: string, response: object): any {
  const options = createGrpcOptions({}).options;
  const definition = loadSync(options.protoPath!, options.loader);
  const method = (definition['ibc.core.channel.v1.Query'] as ServiceDefinition)[methodName];
  return method.responseDeserialize(method.responseSerialize(response));
}

function consensusWireRequest(revision: bigint, height: bigint) {
  const options = createGrpcOptions({}).options;
  const definition = loadSync(options.protoPath!, options.loader);
  const method = (definition['ibc.core.client.v1.Query'] as ServiceDefinition).ConsensusState;
  return method.requestDeserialize(
    method.requestSerialize({
      client_id: '07-tendermint-0',
      revision_number: revision.toString(),
      revision_height: height.toString(),
      latest_height: false,
    }),
  ) as Parameters<QueryService['queryConsensusState']>[0];
}

function toHex(value: string): string {
  return Buffer.from(value, 'utf8').toString('hex');
}

function makeLogger(): Logger {
  return {
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  } as unknown as Logger;
}

function makeChannelDatum(overrides: Record<string, unknown> = {}) {
  return {
    port: toHex('mock'),
    state: {
      channel: {
        state: 'Open',
        ordering: 'Unordered',
        counterparty: {
          port_id: toHex('mock'),
          channel_id: toHex('channel-7'),
        },
        connection_hops: [toHex('connection-0')],
        version: toHex('ics20-1'),
      },
      next_sequence_send: 9n,
      next_sequence_recv: 10n,
      next_sequence_ack: 8n,
      minimum_receive_proof_height: { revisionNumber: 0n, revisionHeight: 0n },
      maximum_receive_proof_height: { revisionNumber: 0n, revisionHeight: 0n },
      packet_commitment: new Map([[7n, PACKET_COMMITMENT_HEX]]),
      packet_receipt: new Map([[7n, '01']]),
      packet_acknowledgement: new Map([[7n, SUCCESS_ACKNOWLEDGEMENT_COMMITMENT]]),
      ...overrides,
    },
    token: {
      policyId: 'policy',
      name: 'name',
    },
  };
}

function makeHistoricalTree() {
  const tree = {
    get: jest.fn((path: string) =>
      path === 'clients/07-tendermint-0/consensusStates/0-77' ? Buffer.from(CONSENSUS_VALUE, 'hex') : undefined,
    ),
    generateProof: jest.fn((path: string) => ({ path })),
    generateNonExistenceProof: jest.fn((path: string) => ({ path })),
    clone: jest.fn(),
  };
  tree.clone.mockReturnValue(tree);
  return tree;
}

function makeDeps() {
  const capturedTree = makeHistoricalTree();
  const treeStore = {
    getCurrentTree: jest.fn(() => ({ generateProof: jest.fn(), generateNonExistenceProof: jest.fn() })),
    isTreeAligned: jest.fn(() => true),
    alignTreeWithChain: jest.fn(async () => ({ root: 'aligned-root' })),
    getAlignedSnapshot: jest.fn(async () => ({
      version: 1,
      root: HISTORICAL_ROOT,
      hostState: { txHash: 'live-host-state-tx', outputIndex: 0 },
      tree: capturedTree,
    })),
  };
  const historicalTree = makeHistoricalTree();
  const logger = makeLogger();
  const configService = {
    get: jest.fn((key: string) => {
      if (key === 'cardanoChainId') return 'cardano-devnet';
      if (key === 'deployment')
        return {
          hostStateNFT: { policyId: 'host-policy', name: 'host-token' },
          validators: { mintConnectionStt: { scriptHash: 'connection-policy' } },
        };
      return undefined;
    }),
  } as unknown as ConfigService;
  const lucidService = {
    LucidImporter: {},
    decodeDatum: jest.fn(async (_datum: string, schema: string) => {
      if (schema === 'host_state') {
        return {
          state: {
            ibc_state_root: HISTORICAL_ROOT,
          },
        };
      }
      if (schema === 'channel') {
        return makeChannelDatum();
      }
      return {};
    }),
    findUtxoAtHostStateNFT: jest.fn(async () => ({
      txHash: 'live-host-state-tx',
      outputIndex: 0,
      datum: 'live-host-state-datum',
    })),
    findUtxoByUnit: jest.fn(async () => ({
      txHash: 'live-utxo',
      outputIndex: 0,
      datum: 'live-datum',
    })),
    consensusHistoryRecords: jest.fn(async () => [
      {
        datum: {
          clientToken: { policyId: CLIENT_POLICY_ID, name: CLIENT_TOKEN_NAME },
          height: { revisionNumber: 0n, revisionHeight: 77n },
          consensusState: { timestamp: 1_000n, next_validators_hash: '11'.repeat(32), root: { hash: '22'.repeat(32) } },
          processedTime: 2_000n,
          processedHeight: 20n,
        },
        consensusValue: CONSENSUS_VALUE,
        archived: false,
      },
    ]),
    getChannelTokenUnit: jest.fn(() => ['policy', 'channel-token']),
    getClientAuthTokenUnit: jest.fn(() => CLIENT_TOKEN_UNIT),
    generateTokenName: jest.fn(() => 'connection-token'),
    findUtxoAtWithUnit: jest.fn(),
  };
  const historyService = {
    findBlockByHeight: jest.fn().mockImplementation(async (height: bigint) => ({
      height: Number(height),
      hash: height === LATEST_ACCEPTED_HEIGHT + 24n ? 'accepted-descendant' : 'accepted-anchor',
    })),
    findHostStateUtxoAtOrBeforeBlockNo: jest.fn(async (height: bigint) => ({
      txHash: height === LATEST_ACCEPTED_HEIGHT ? 'live-host-state-tx' : 'historical-host-state-tx',
      outputIndex: 0,
      datum: 'historical-host-state-datum',
    })),
    findUtxoByUnitAtOrBeforeBlockNo: jest.fn(async () => ({
      txHash: 'historical-utxo',
      outputIndex: 0,
      datum: 'historical-datum',
    })),
    findUtxosByPolicyIdAndPrefixTokenName: jest.fn(async (): Promise<UtxoDto[]> => []),
    findTransactionEvidenceByHash: jest.fn(async (): Promise<HistoryTxEvidence | null> => null),
  };
  const ibcTreeCacheService = {
    load: jest.fn(async () => ({
      root: HISTORICAL_ROOT,
      tree: historicalTree,
    })),
  };

  return {
    historicalTree,
    capturedTree,
    treeStore: treeStore as unknown as IbcTreeStateStore,
    logger,
    configService,
    lucidService: lucidService as unknown as LucidService,
    historyService: historyService as unknown as HistoryService,
    ibcTreeCacheService,
    mocks: {
      lucidService,
      historyService,
      ibcTreeCacheService,
      treeStore,
    },
  };
}

function resetProofServiceMocks() {
  jest.clearAllMocks();
  (decodeSpendChannelRedeemer as jest.Mock).mockReset();
  (decodeIBCModuleRedeemer as jest.Mock).mockReset();
  (decodeChannelDatum as jest.Mock).mockResolvedValue(makeChannelDatum());
  (decodeConnectionDatum as jest.Mock).mockResolvedValue({
    state: {
      client_id: toHex('07-tendermint-0'),
      versions: [],
      state: 'Open',
      delay_period: 0n,
      counterparty: {
        client_id: toHex('07-tendermint-1'),
        connection_id: toHex('connection-2'),
        prefix: { key_prefix: toHex('ibc') },
      },
    },
  });
  (decodeClientDatum as jest.Mock).mockResolvedValue({
    token: {
      policyId: CLIENT_POLICY_ID,
      name: CLIENT_TOKEN_NAME,
    },
    state: {
      clientState: {
        latestHeight: {
          revisionNumber: 0n,
          revisionHeight: 77n,
        },
      },
      consensusStates: new Map([
        [
          { revisionNumber: 0n, revisionHeight: 77n },
          {
            timestamp: 1_000n,
            next_validators_hash: '11'.repeat(32),
            root: { hash: '22'.repeat(32) },
          },
        ],
      ]),
      processedTimes: new Map([[{ revisionNumber: 0n, revisionHeight: 77n }, 2_000n]]),
      processedHeights: new Map([[{ revisionNumber: 0n, revisionHeight: 77n }, 20n]]),
    },
  });
  (normalizeClientStateFromDatum as jest.Mock).mockReturnValue(
    ClientState.fromPartial({
      chain_id: 'counterparty',
      latest_height: {
        revision_number: 0n,
        revision_height: 77n,
      },
    }),
  );
  (normalizeConsensusStateFromDatum as jest.Mock).mockReturnValue(
    ConsensusState.fromPartial({
      timestamp: {
        seconds: 1n,
        nanos: 0,
      },
      root: {
        hash: new Uint8Array([1]),
      },
      next_validators_hash: new Uint8Array([2]),
    }),
  );
}

// Stability accepts the live HostState at LATEST_ACCEPTED_HEIGHT unless a test
// says otherwise.
let stabilitySpies: jest.SpyInstance[] = [];
function acceptLatestHostState() {
  stabilitySpies = [
    jest.spyOn(settledHeight, 'latestPacketProofHeight').mockResolvedValue(LATEST_ACCEPTED_HEIGHT),
    jest.spyOn(settledHeight, 'latestPacketProofAnchor').mockResolvedValue({
      proofHeight: LATEST_ACCEPTED_HEIGHT,
      anchorBlockHash: 'accepted-anchor',
      lastDescendant: { height: Number(LATEST_ACCEPTED_HEIGHT) + 24, hash: 'accepted-descendant' },
    }),
    jest
      .spyOn(stabilityEvidence, 'loadStakeWeightedStabilityEvidenceByHeight')
      .mockImplementation(
        async ({ height }) => ({ anchorHeight: height, anchorBlock: { hash: 'accepted-anchor' } }) as never,
      ),
  ];
}

describe('proof-bearing services with captured query heights', () => {
  beforeEach(() => {
    resetProofServiceMocks();
    acceptLatestHostState();
  });
  afterEach(() => stabilitySpies.forEach((spy) => spy.mockRestore()));

  it('serves channel proofs from the cached tree at the requested height', async () => {
    const deps = makeDeps();
    const service = new ChannelService(
      deps.logger,
      deps.configService,
      deps.lucidService,
      {} as KupoService,
      deps.historyService,
      deps.ibcTreeCacheService as any,
      deps.treeStore,
    );

    const response = await service.queryChannel({ port_id: 'mock', channel_id: 'channel-0' } as any, {
      queryHeight: HISTORICAL_HEIGHT,
    });

    expect(deps.mocks.historyService.findUtxoByUnitAtOrBeforeBlockNo).toHaveBeenCalledWith(
      CHANNEL_TOKEN_UNIT,
      HISTORICAL_HEIGHT,
    );
    expect(deps.mocks.lucidService.findUtxoByUnit).not.toHaveBeenCalled();
    expect(deps.historicalTree.generateProof).toHaveBeenCalledWith('channelEnds/ports/mock/channels/channel-0');
    expect(deps.treeStore.getCurrentTree).not.toHaveBeenCalled();
    expect(response.proof_height?.revision_height).toBe(HISTORICAL_HEIGHT);
  });

  it('serves packet commitment proofs from the cached tree at the requested height', async () => {
    const deps = makeDeps();
    const service = new PacketService(
      deps.logger,
      deps.configService,
      deps.lucidService,
      deps.historyService,
      deps.ibcTreeCacheService as any,
      deps.treeStore,
      createPacketStateMock() as any,
    );

    const response = await service.queryPacketCommitment(
      { channel_id: 'channel-0', port_id: 'mock', sequence: 7n } as any,
      { queryHeight: HISTORICAL_HEIGHT },
    );

    expect(deps.mocks.historyService.findUtxoByUnitAtOrBeforeBlockNo).toHaveBeenCalledWith(
      CHANNEL_TOKEN_UNIT,
      HISTORICAL_HEIGHT,
    );
    expect(deps.historicalTree.generateProof).toHaveBeenCalledWith(
      'commitments/ports/mock/channels/channel-0/sequences/7',
    );
    expect(deps.treeStore.getCurrentTree).not.toHaveBeenCalled();
    expect(channelQueryWireResponse('PacketCommitment', response).commitment).toEqual(
      Buffer.from(PACKET_COMMITMENT_HEX, 'hex'),
    );
    expect(response.proof_height?.revision_height).toBe(HISTORICAL_HEIGHT);
  });

  it('returns canonical JSON acknowledgement bytes for committed transfer success acknowledgements', async () => {
    const deps = makeDeps();
    (decodeChannelDatum as jest.Mock).mockResolvedValueOnce(
      makeChannelDatum({
        packet_acknowledgement: new Map([[7n, SUCCESS_ACKNOWLEDGEMENT_COMMITMENT]]),
      }),
    );
    const service = new PacketService(
      deps.logger,
      deps.configService,
      deps.lucidService,
      deps.historyService,
      deps.ibcTreeCacheService as any,
      deps.treeStore,
      createPacketStateMock() as any,
    );

    const response = await service.queryPacketAcknowledgement(
      { channel_id: 'channel-0', port_id: 'mock', sequence: 7n } as any,
      { queryHeight: HISTORICAL_HEIGHT },
    );

    expect(deps.historicalTree.generateProof).toHaveBeenCalledWith('acks/ports/mock/channels/channel-0/sequences/7');
    expect(channelQueryWireResponse('PacketAcknowledgement', response).acknowledgement).toEqual(
      Buffer.from('{"result":"AQ=="}'),
    );
    expect(deps.mocks.historyService.findUtxosByPolicyIdAndPrefixTokenName).not.toHaveBeenCalled();
    expect(response.proof_height?.revision_height).toBe(HISTORICAL_HEIGHT);
  });

  it('resolves non-standard acknowledgement bytes from the recv-packet module redeemer history', async () => {
    const deps = makeDeps();
    const errorAckHex = toHex(JSON.stringify({ error: 'async failed' }));
    const errorAckCommitment = hashSHA256(errorAckHex);
    (decodeChannelDatum as jest.Mock).mockResolvedValueOnce(
      makeChannelDatum({
        packet_acknowledgement: new Map([[7n, errorAckCommitment]]),
      }),
    );
    deps.mocks.historyService.findUtxosByPolicyIdAndPrefixTokenName.mockResolvedValueOnce([
      {
        txHash: 'recv-packet-tx',
        txId: 0,
        outputIndex: 0,
        address: '',
        assetsPolicy: '',
        assetsName: '',
        datum: 'historical-datum',
        blockNo: Number(HISTORICAL_HEIGHT),
        blockId: Number(HISTORICAL_HEIGHT),
        index: 0,
      },
    ]);
    deps.mocks.historyService.findTransactionEvidenceByHash.mockResolvedValueOnce({
      txHash: 'recv-packet-tx',
      blockNo: Number(HISTORICAL_HEIGHT),
      txIndex: 0,
      txCborHex: '',
      txBodyCborHex: '',
      redeemers: [
        { type: 'spend', data: 'channel-recv-redeemer', index: 0 },
        { type: 'spend', data: 'module-callback-redeemer', index: 1 },
      ],
    });
    (decodeSpendChannelRedeemer as jest.Mock).mockImplementation((data: string) => {
      if (data !== 'channel-recv-redeemer') throw new Error('not a channel redeemer');
      return {
        RecvPacket: {
          packet: {
            sequence: 7n,
            source_port: toHex('mock'),
            source_channel: toHex('channel-7'),
            destination_port: toHex('mock'),
            destination_channel: toHex('channel-0'),
          },
        },
      };
    });
    (decodeIBCModuleRedeemer as jest.Mock).mockImplementation((data: string) => {
      if (data !== 'module-callback-redeemer') throw new Error('not a module redeemer');
      return {
        Callback: [
          {
            OnRecvPacket: {
              acknowledgement: {
                response: {
                  AcknowledgementError: {
                    err: toHex('async failed'),
                  },
                },
              },
            },
          },
        ],
      };
    });
    const service = new PacketService(
      deps.logger,
      deps.configService,
      deps.lucidService,
      deps.historyService,
      deps.ibcTreeCacheService as any,
      deps.treeStore,
      createPacketStateMock() as any,
    );

    const response = await service.queryPacketAcknowledgement(
      { channel_id: 'channel-0', port_id: 'mock', sequence: 7n } as any,
      { queryHeight: HISTORICAL_HEIGHT },
    );

    expect(deps.mocks.historyService.findUtxosByPolicyIdAndPrefixTokenName).toHaveBeenCalledWith(
      'policy',
      'channel-token',
    );
    expect(deps.mocks.historyService.findTransactionEvidenceByHash).toHaveBeenCalledWith('recv-packet-tx');
    expect(channelQueryWireResponse('PacketAcknowledgement', response).acknowledgement).toEqual(
      Buffer.from('{"error":"async failed"}'),
    );
    expect(response.proof_height?.revision_height).toBe(HISTORICAL_HEIGHT);
  });

  it.each([
    ['queryPacketCommitments', 'PacketCommitments', 'commitments', PACKET_COMMITMENT_HEX],
    ['queryPacketAcknowledgements', 'PacketAcknowledgements', 'acknowledgements', SUCCESS_ACKNOWLEDGEMENT_COMMITMENT],
  ] as const)(
    'preserves raw stored hashes on the paginated %s protobuf wire',
    async (method, rpc, field, expectedHex) => {
      const deps = makeDeps();
      const service = new PacketService(
        deps.logger,
        deps.configService,
        deps.lucidService,
        deps.historyService,
        deps.ibcTreeCacheService as any,
        deps.treeStore,
        createPacketStateMock() as any,
      );
      const response = await service[method]({ channel_id: 'channel-0', port_id: 'mock' } as any);
      const wire = channelQueryWireResponse(rpc, response);
      expect(wire[field]).toHaveLength(1);
      expect(wire[field][0].channel_id).toBe('channel-0');
      expect(wire[field][0].data).toEqual(Buffer.from(expectedHex, 'hex'));
    },
  );

  it('pages packet commitments in sequence order with offsets and continuation keys', async () => {
    const deps = makeDeps();
    const commitments = new Map([10n, 2n, 7n].map((sequence) => [sequence, PACKET_COMMITMENT_HEX]));
    (decodeChannelDatum as jest.Mock).mockResolvedValue(makeChannelDatum({ packet_commitment: commitments }));
    const service = new PacketService(
      deps.logger,
      deps.configService,
      deps.lucidService,
      deps.historyService,
      deps.ibcTreeCacheService as any,
      deps.treeStore,
      createPacketStateMock() as any,
    );
    const request = (pagination: object) => ({ channel_id: 'channel-0', port_id: 'mock', pagination }) as any;

    const first = await service.queryPacketCommitments(request({ offset: 1n, limit: 1n, count_total: true }));
    const next = await service.queryPacketCommitments(request({ key: first.pagination?.next_key, limit: 1n }));

    expect(first.commitments.map((commitment) => commitment.sequence)).toEqual(['7']);
    expect(first.pagination?.total).toBe(3n);
    expect(next.commitments.map((commitment) => commitment.sequence)).toEqual(['10']);
    expect(next.pagination?.next_key).toEqual(new Uint8Array());
  });

  it('serves packet receipt non-existence proofs from the cached tree at the requested height', async () => {
    const deps = makeDeps();
    (decodeChannelDatum as jest.Mock).mockResolvedValueOnce(makeChannelDatum({ packet_receipt: new Map() }));
    const service = new PacketService(
      deps.logger,
      deps.configService,
      deps.lucidService,
      deps.historyService,
      deps.ibcTreeCacheService as any,
      deps.treeStore,
      createPacketStateMock() as any,
    );

    const response = await service.queryPacketReceipt(
      { channel_id: 'channel-0', port_id: 'mock', sequence: 8n } as any,
      { queryHeight: HISTORICAL_HEIGHT },
    );

    expect(deps.historicalTree.generateNonExistenceProof).toHaveBeenCalledWith(
      'receipts/ports/mock/channels/channel-0/sequences/8',
    );
    expect(response.received).toBe(false);
    expect(response.proof_height?.revision_height).toBe(HISTORICAL_HEIGHT);
  });

  it('serves next sequence receive proofs from the cached tree at the requested height', async () => {
    const deps = makeDeps();
    const service = new PacketService(
      deps.logger,
      deps.configService,
      deps.lucidService,
      deps.historyService,
      deps.ibcTreeCacheService as any,
      deps.treeStore,
      createPacketStateMock() as any,
    );

    const response = await service.queryNextSequenceReceive({ channel_id: 'channel-0', port_id: 'mock' } as any, {
      queryHeight: HISTORICAL_HEIGHT,
    });

    expect(deps.historicalTree.generateProof).toHaveBeenCalledWith('nextSequenceRecv/ports/mock/channels/channel-0');
    expect(response.next_sequence_receive).toBe('10');
    expect(response.proof_height?.revision_height).toBe(HISTORICAL_HEIGHT);
  });

  it.each([true, false])('serves client state at the requested height with includeProof=%s', async (includeProof) => {
    const deps = makeDeps();
    const service = new QueryService(
      deps.logger,
      deps.configService,
      deps.lucidService,
      {} as KupoService,
      deps.historyService,
      {} as MiniProtocalsService,
      {} as DenomTraceService,
      deps.ibcTreeCacheService as any,
      deps.treeStore,
      createPacketStateMock() as any,
    );

    const response = await service.queryClientState({ client_id: '07-tendermint-0' } as any, {
      queryHeight: HISTORICAL_HEIGHT,
      includeProof,
    });

    expect(deps.mocks.historyService.findUtxoByUnitAtOrBeforeBlockNo).toHaveBeenCalledWith(
      CLIENT_TOKEN_UNIT,
      HISTORICAL_HEIGHT,
    );
    expect(deps.mocks.historyService.findHostStateUtxoAtOrBeforeBlockNo).toHaveBeenCalledTimes(includeProof ? 2 : 0);
    if (includeProof)
      expect(deps.historicalTree.generateProof).toHaveBeenCalledWith('clients/07-tendermint-0/clientState');
    else {
      expect(deps.historicalTree.generateProof).not.toHaveBeenCalled();
      expect((deps.ibcTreeCacheService as any).load).not.toHaveBeenCalled();
      expect(response.proof).toHaveLength(0);
    }
    expect(response.proof_height?.revision_height).toBe(HISTORICAL_HEIGHT);
  });

  it.each([true, false])(
    'serves consensus state at the requested height with includeProof=%s',
    async (includeProof) => {
      const deps = makeDeps();
      const service = new QueryService(
        deps.logger,
        deps.configService,
        deps.lucidService,
        {} as KupoService,
        deps.historyService,
        {} as MiniProtocalsService,
        {} as DenomTraceService,
        deps.ibcTreeCacheService as any,
        deps.treeStore,
        createPacketStateMock() as any,
      );

      const response = await service.queryConsensusState(
        {
          client_id: '07-tendermint-0',
          revision_number: 0n,
          revision_height: 77n,
          latest_height: false,
        } as any,
        { queryHeight: HISTORICAL_HEIGHT, includeProof },
      );

      expect(normalizeConsensusStateFromDatum).toHaveBeenCalledWith(expect.any(Map), 77n);
      expect(deps.mocks.historyService.findHostStateUtxoAtOrBeforeBlockNo).toHaveBeenCalledTimes(includeProof ? 2 : 0);
      if (includeProof)
        expect(deps.historicalTree.generateProof).toHaveBeenCalledWith('clients/07-tendermint-0/consensusStates/0-77');
      else {
        expect(deps.historicalTree.generateProof).not.toHaveBeenCalled();
        expect((deps.ibcTreeCacheService as any).load).not.toHaveBeenCalled();
        expect(response.proof).toHaveLength(0);
      }
      expect(response.proof_height?.revision_height).toBe(HISTORICAL_HEIGHT);
    },
  );

  it.each(
    [449n, 9_007_199_254_740_993n].flatMap((height) => [true, false].map((includeProof) => ({ height, includeProof }))),
  )('looks up protobuf consensus height $height with includeProof=$includeProof', async ({ height, includeProof }) => {
    const request = consensusWireRequest(1n, height);
    expect(typeof request.revision_height).toBe('object');
    expect(request.revision_height.toString()).toBe(height.toString());
    const datum = new Map([
      [
        { revisionNumber: 1n, revisionHeight: height },
        {
          timestamp: 1_000_000_001n,
          root: { hash: 'ab'.repeat(32) },
          next_validators_hash: 'cd'.repeat(32),
        },
      ],
    ]);
    (decodeClientDatum as jest.Mock).mockResolvedValue({
      token: { policyId: CLIENT_POLICY_ID, name: CLIENT_TOKEN_NAME },
      state: {
        clientState: { latestHeight: { revisionNumber: 1n, revisionHeight: height } },
        consensusStates: datum,
      },
    });
    (normalizeConsensusStateFromDatum as jest.Mock).mockImplementation(
      jest.requireActual('@shared/helpers/consensus-state').normalizeConsensusStateFromDatum,
    );
    const deps = makeDeps();
    deps.mocks.lucidService.consensusHistoryRecords.mockResolvedValue([
      {
        datum: {
          clientToken: { policyId: CLIENT_POLICY_ID, name: CLIENT_TOKEN_NAME },
          height: { revisionNumber: 1n, revisionHeight: height },
          consensusState: datum.values().next().value!,
          processedTime: 2_000n,
          processedHeight: 20n,
        },
        consensusValue: CONSENSUS_VALUE,
        archived: false,
      },
    ]);
    deps.historicalTree.get.mockImplementation((path) =>
      path === `clients/07-tendermint-0/consensusStates/1-${height}` ? Buffer.from(CONSENSUS_VALUE, 'hex') : undefined,
    );
    const service = new QueryService(
      deps.logger,
      deps.configService,
      deps.lucidService,
      {} as KupoService,
      deps.historyService,
      {} as MiniProtocalsService,
      {} as DenomTraceService,
      deps.ibcTreeCacheService as any,
      deps.treeStore,
      createPacketStateMock() as any,
    );
    const response = await service.queryConsensusState(request, { queryHeight: HISTORICAL_HEIGHT, includeProof });
    expect(ConsensusState.decode(response.consensus_state!.value).timestamp).toEqual({ seconds: 1n, nanos: 1 });
    if (includeProof)
      expect(deps.historicalTree.generateProof).toHaveBeenCalledWith(
        `clients/07-tendermint-0/consensusStates/1-${height}`,
      );
    else expect(response.proof).toHaveLength(0);
    expect(response.proof_height?.revision_height).toBe(HISTORICAL_HEIGHT);
  });

  const latestQueries = [
    {
      name: 'channel',
      unit: CHANNEL_TOKEN_UNIT,
      path: 'channelEnds/ports/mock/channels/channel-0',
      run: (deps: ReturnType<typeof makeDeps>) =>
        new ChannelService(
          deps.logger,
          deps.configService,
          deps.lucidService,
          {} as KupoService,
          deps.historyService,
          deps.ibcTreeCacheService as any,
          deps.treeStore,
        ).queryChannel({ port_id: 'mock', channel_id: 'channel-0' } as any),
    },
    {
      name: 'connection',
      unit: 'connection-policyconnection-token',
      path: 'connections/connection-0',
      run: (deps: ReturnType<typeof makeDeps>) =>
        new ConnectionService(
          deps.logger,
          deps.configService,
          deps.lucidService,
          {} as KupoService,
          deps.historyService,
          deps.ibcTreeCacheService as any,
          deps.treeStore,
        ).queryConnection({ connection_id: 'connection-0' } as any),
    },
    {
      name: 'packet commitment',
      unit: CHANNEL_TOKEN_UNIT,
      path: 'commitments/ports/mock/channels/channel-0/sequences/7',
      run: (deps: ReturnType<typeof makeDeps>) =>
        new PacketService(
          deps.logger,
          deps.configService,
          deps.lucidService,
          deps.historyService,
          deps.ibcTreeCacheService as any,
          deps.treeStore,
          createPacketStateMock() as any,
        ).queryPacketCommitment({ channel_id: 'channel-0', port_id: 'mock', sequence: 7n } as any),
    },
    {
      name: 'client',
      unit: CLIENT_TOKEN_UNIT,
      path: 'clients/07-tendermint-0/clientState',
      run: (deps: ReturnType<typeof makeDeps>) =>
        new QueryService(
          deps.logger,
          deps.configService,
          deps.lucidService,
          {} as KupoService,
          deps.historyService,
          {} as MiniProtocalsService,
          {} as DenomTraceService,
          deps.ibcTreeCacheService as any,
          deps.treeStore,
          createPacketStateMock() as any,
        ).queryClientState({ client_id: '07-tendermint-0' } as any),
    },
    {
      name: 'consensus state',
      unit: CLIENT_TOKEN_UNIT,
      path: 'clients/07-tendermint-0/consensusStates/0-77',
      run: (deps: ReturnType<typeof makeDeps>) =>
        new QueryService(
          deps.logger,
          deps.configService,
          deps.lucidService,
          {} as KupoService,
          deps.historyService,
          {} as MiniProtocalsService,
          {} as DenomTraceService,
          deps.ibcTreeCacheService as any,
          deps.treeStore,
          createPacketStateMock() as any,
        ).queryConsensusState({
          client_id: '07-tendermint-0',
          revision_number: 0n,
          revision_height: 77n,
          latest_height: false,
        } as any),
    },
  ];
  const packetLists = [
    ['queryPacketCommitments', {}],
    ['queryPacketAcknowledgements', {}],
    ['queryUnreceivedPackets', { packet_commitment_sequences: [7n, 8n] }],
    ['queryUnreceivedAcks', { packet_ack_sequences: [7n, 8n] }],
  ] as const;
  for (const [method, fields] of packetLists) {
    const run = (deps: ReturnType<typeof makeDeps>) =>
      new PacketService(
        deps.logger,
        deps.configService,
        deps.lucidService,
        deps.historyService,
        deps.ibcTreeCacheService as any,
        deps.treeStore,
        createPacketStateMock() as any,
      )[method]({ channel_id: 'channel-0', port_id: 'mock', ...fields } as any);
    it(`captures one canonical channel and accepted height for ${method}`, async () => {
      const deps = makeDeps();
      const response = await run(deps);
      expect(response.height?.revision_height).toBe(LATEST_ACCEPTED_HEIGHT);
      expect(deps.mocks.historyService.findUtxoByUnitAtOrBeforeBlockNo).toHaveBeenCalledWith(
        CHANNEL_TOKEN_UNIT,
        LATEST_ACCEPTED_HEIGHT,
      );
      expect(deps.mocks.historyService.findHostStateUtxoAtOrBeforeBlockNo).toHaveBeenLastCalledWith(
        LATEST_ACCEPTED_HEIGHT,
      );
      expect(deps.mocks.treeStore.getAlignedSnapshot).toHaveBeenCalledTimes(1);
      expect(deps.mocks.lucidService.findUtxoAtWithUnit).not.toHaveBeenCalled();
      if (method === 'queryUnreceivedPackets') expect((response as any).sequences).toEqual([8n]);
      if (method === 'queryUnreceivedAcks') expect((response as any).sequences).toEqual([7n]);
    });
    it(`fails closed without an accepted root for ${method}`, async () => {
      const deps = makeDeps();
      deps.mocks.treeStore.getAlignedSnapshot.mockRejectedValue(
        new Error('Registry is moving; current root unavailable'),
      );
      await expect(run(deps)).rejects.toThrow('Registry is moving; current root unavailable');
      expect(deps.mocks.historyService.findUtxoByUnitAtOrBeforeBlockNo).not.toHaveBeenCalled();
      expect(deps.mocks.lucidService.findUtxoAtWithUnit).not.toHaveBeenCalled();
    });
    it(`rejects a changed canonical anchor while reading ${method}`, async () => {
      const deps = makeDeps();
      deps.mocks.historyService.findUtxoByUnitAtOrBeforeBlockNo.mockImplementationOnce(async () => {
        deps.mocks.historyService.findHostStateUtxoAtOrBeforeBlockNo.mockResolvedValue({
          txHash: 'replacement-host-state',
          outputIndex: 1,
          datum: 'replacement-datum',
        });
        return { txHash: 'captured-channel', outputIndex: 0, datum: 'captured-channel-datum' };
      });
      await expect(run(deps)).rejects.toThrow(/no longer identifies the captured output/);
    });
    it.each([false, true])(
      `checks the accepted stability block hash for ${method} even with unchanged HostState (rollback=%s)`,
      async (rollback) => {
        const deps = makeDeps();
        const settled = jest.spyOn(settledHeight, 'latestPacketProofAnchor').mockResolvedValue({
          proofHeight: LATEST_ACCEPTED_HEIGHT,
          anchorBlockHash: 'accepted-anchor',
          lastDescendant: { height: Number(LATEST_ACCEPTED_HEIGHT) + 24, hash: 'accepted-descendant' },
        });
        const evidence = jest.spyOn(stabilityEvidence, 'loadStakeWeightedStabilityEvidenceByHeight').mockResolvedValue({
          anchorHeight: LATEST_ACCEPTED_HEIGHT,
          anchorBlock: { hash: 'accepted-anchor' },
        } as never);
        (decodeChannelDatum as jest.Mock).mockImplementationOnce(async () => {
          if (rollback)
            deps.mocks.historyService.findBlockByHeight.mockResolvedValue({
              height: Number(LATEST_ACCEPTED_HEIGHT),
              hash: 'replacement-anchor',
            });
          return makeChannelDatum();
        });
        try {
          if (rollback) await expect(run(deps)).rejects.toThrow('Canonical anchor changed');
          else expect((await run(deps)).height?.revision_height).toBe(LATEST_ACCEPTED_HEIGHT);
          expect(settled).toHaveBeenCalled();
          expect(evidence).not.toHaveBeenCalled();
          expect(deps.mocks.historyService.findBlockByHeight).toHaveBeenLastCalledWith(LATEST_ACCEPTED_HEIGHT);
        } finally {
          settled.mockRestore();
          evidence.mockRestore();
        }
      },
    );
    it(`does not fabricate a height when stability fails after snapshot capture for ${method}`, async () => {
      jest.useFakeTimers();
      const deps = makeDeps();
      const settled = jest.spyOn(settledHeight, 'latestPacketProofAnchor').mockResolvedValue({
        proofHeight: LATEST_ACCEPTED_HEIGHT,
        anchorBlockHash: 'accepted-anchor',
        lastDescendant: { height: Number(LATEST_ACCEPTED_HEIGHT) + 24, hash: 'accepted-descendant' },
      });
      settled.mockRejectedValue(new Error('Captured anchor lacks required stability'));
      try {
        const rejected = expect(run(deps)).rejects.toThrow('Captured anchor lacks required stability');
        await jest.runAllTimersAsync();
        await rejected;
        expect(deps.mocks.treeStore.getAlignedSnapshot).toHaveBeenCalledTimes(1);
        expect(settled).toHaveBeenCalled();
        expect(deps.mocks.historyService.findUtxoByUnitAtOrBeforeBlockNo).not.toHaveBeenCalled();
      } finally {
        settled.mockRestore();
        jest.useRealTimers();
      }
    });
  }
  for (const query of latestQueries) {
    it(`serves latest ${query.name} values and proofs from the captured accepted height`, async () => {
      const deps = makeDeps();
      const response = await query.run(deps);
      expect(deps.mocks.historyService.findUtxoByUnitAtOrBeforeBlockNo).toHaveBeenCalledWith(
        query.unit,
        LATEST_ACCEPTED_HEIGHT,
      );
      expect(deps.capturedTree.generateProof).toHaveBeenCalledWith(query.path);
      expect(deps.treeStore.getCurrentTree).not.toHaveBeenCalled();
      if (query.name === 'consensus state') {
        expect(deps.mocks.lucidService.findUtxoByUnit).toHaveBeenCalledWith(CLIENT_TOKEN_UNIT);
        expect(deps.mocks.lucidService.consensusHistoryRecords).toHaveBeenCalledWith(
          expect.objectContaining({ txHash: 'live-utxo' }),
        );
      } else {
        expect(deps.mocks.lucidService.findUtxoByUnit).not.toHaveBeenCalled();
      }
      expect(deps.mocks.lucidService.findUtxoAtWithUnit).not.toHaveBeenCalled();
      expect(response.proof_height?.revision_height).toBe(LATEST_ACCEPTED_HEIGHT);
    });
  }

  it('does not switch trees when another snapshot is published while the entity lookup waits', async () => {
    const deps = makeDeps();
    let lookupStarted!: () => void;
    let releaseLookup!: () => void;
    const started = new Promise<void>((resolve) => {
      lookupStarted = resolve;
    });
    deps.mocks.historyService.findUtxoByUnitAtOrBeforeBlockNo.mockImplementationOnce(async () => {
      lookupStarted();
      await new Promise<void>((resolve) => {
        releaseLookup = resolve;
      });
      return { txHash: 'captured-channel', outputIndex: 0, datum: 'captured-channel-datum' };
    });
    const pending = latestQueries[0].run(deps);
    await started;
    const newerTree = makeHistoricalTree();
    deps.mocks.treeStore.getAlignedSnapshot.mockResolvedValue({
      version: 2,
      root: 'bb'.repeat(32),
      tree: newerTree,
      hostState: { txHash: 'newer-host-state', outputIndex: 1 },
    });
    releaseLookup();
    const response = await pending;
    expect(response.proof_height?.revision_height).toBe(LATEST_ACCEPTED_HEIGHT);
    expect(decodeChannelDatum).toHaveBeenCalledWith('captured-channel-datum', deps.lucidService.LucidImporter);
    expect(deps.capturedTree.generateProof).toHaveBeenCalledTimes(1);
    expect(newerTree.generateProof).not.toHaveBeenCalled();
    expect(deps.treeStore.getCurrentTree).not.toHaveBeenCalled();
    expect(deps.treeStore.getAlignedSnapshot).toHaveBeenCalledTimes(1);
  });

  for (const historical of [false, true]) {
    for (const changedRoot of [false, true]) {
      it(`rejects a rollback replacing the ${historical ? 'historical' : 'latest'} HostState ${changedRoot ? 'with a different root' : 'without changing the root'} during an entity lookup`, async () => {
        const deps = makeDeps();
        let lookupStarted!: () => void;
        let releaseLookup!: () => void;
        const started = new Promise<void>((resolve) => {
          lookupStarted = resolve;
        });
        deps.mocks.historyService.findUtxoByUnitAtOrBeforeBlockNo.mockImplementationOnce(async () => {
          lookupStarted();
          await new Promise<void>((resolve) => {
            releaseLookup = resolve;
          });
          return { txHash: 'replacement-channel', outputIndex: 0, datum: 'replacement-channel-datum' };
        });
        const service = new ChannelService(
          deps.logger,
          deps.configService,
          deps.lucidService,
          {} as KupoService,
          deps.historyService,
          deps.ibcTreeCacheService as any,
          deps.treeStore,
        );
        const pending = service.queryChannel({ port_id: 'mock', channel_id: 'channel-0' } as any, {
          queryHeight: historical ? HISTORICAL_HEIGHT : undefined,
        });
        await started;
        deps.mocks.historyService.findHostStateUtxoAtOrBeforeBlockNo.mockResolvedValue({
          txHash: 'replacement-host-state',
          outputIndex: 1,
          datum: 'replacement-host-state-datum',
        });
        deps.mocks.lucidService.decodeDatum.mockResolvedValue({
          state: { ibc_state_root: changedRoot ? 'cd'.repeat(32) : HISTORICAL_ROOT },
        });
        releaseLookup();

        await expect(pending).rejects.toThrow(/no longer identifies the captured output/);
        expect(deps.mocks.historyService.findHostStateUtxoAtOrBeforeBlockNo).toHaveBeenLastCalledWith(
          historical ? HISTORICAL_HEIGHT : LATEST_ACCEPTED_HEIGHT,
        );
        expect(deps.capturedTree.generateProof).not.toHaveBeenCalled();
        expect(deps.historicalTree.generateProof).not.toHaveBeenCalled();
      });
    }
  }
});

describe('channel upgrade queries with captured query heights', () => {
  beforeEach(() => {
    resetProofServiceMocks();
    acceptLatestHostState();
  });
  afterEach(() => stabilitySpies.forEach((spy) => spy.mockRestore()));

  it('serves an upgrade in progress and its error receipt with proofs at the requested height', async () => {
    const deps = makeDeps();
    const upgrade = {
      fields: { ordering: 'Unordered', connection_hops: [toHex('connection-1')], version: toHex('ics20-1') },
      timeout: { height: { revisionNumber: 0n, revisionHeight: 0n }, timestamp: 5n },
      next_sequence_send: 4n,
    };
    (decodeChannelDatum as jest.Mock).mockResolvedValue(
      makeChannelDatum({
        upgrade: {
          pending: { upgrade, timeout_period: 3_600_000n, counterparty_upgrade: null, flushed_lanes: 0n },
          error_receipt: { sequence: 2n, message: toHex('ABCI code: 28: restored channel to pre-upgrade state') },
          recv_start_sequence: 0n,
        },
      }),
    );
    const service = new ChannelService(
      deps.logger,
      deps.configService,
      deps.lucidService,
      {} as KupoService,
      deps.historyService,
      deps.ibcTreeCacheService as any,
      deps.treeStore,
    );

    const upgradeResponse = await service.queryUpgrade({ port_id: 'mock', channel_id: 'channel-0' } as any, {
      queryHeight: HISTORICAL_HEIGHT,
    });
    const errorResponse = await service.queryUpgradeError({ port_id: 'mock', channel_id: 'channel-0' } as any, {
      queryHeight: HISTORICAL_HEIGHT,
    });

    expect(upgradeResponse.upgrade).toEqual({
      fields: { ordering: 1, connection_hops: ['connection-1'], version: 'ics20-1' },
      timeout: { height: { revision_number: 0n, revision_height: 0n }, timestamp: 5n },
      next_sequence_send: 4n,
    });
    expect(errorResponse.error_receipt).toEqual({
      sequence: 2n,
      message: 'ABCI code: 28: restored channel to pre-upgrade state',
    });
    expect(deps.historicalTree.generateProof).toHaveBeenCalledWith(
      'channelUpgrades/upgrades/ports/mock/channels/channel-0',
    );
    expect(deps.historicalTree.generateProof).toHaveBeenCalledWith(
      'channelUpgrades/upgradeError/ports/mock/channels/channel-0',
    );
    expect(upgradeResponse.proof_height?.revision_height).toBe(HISTORICAL_HEIGHT);
  });

  it('reports a missing upgrade as not found, as ibc-go does', async () => {
    const deps = makeDeps();
    (decodeChannelDatum as jest.Mock).mockResolvedValue(
      makeChannelDatum({ upgrade: { pending: null, error_receipt: null, recv_start_sequence: 0n } }),
    );
    const service = new ChannelService(
      deps.logger,
      deps.configService,
      deps.lucidService,
      {} as KupoService,
      deps.historyService,
      deps.ibcTreeCacheService as any,
      deps.treeStore,
    );

    await expect(service.queryUpgrade({ port_id: 'mock', channel_id: 'channel-0' } as any)).rejects.toThrow(
      /no upgrade/,
    );
    await expect(service.queryUpgradeError({ port_id: 'mock', channel_id: 'channel-0' } as any)).rejects.toThrow(
      /no upgrade error/,
    );
    expect(deps.historicalTree.generateProof).not.toHaveBeenCalled();
    deps.capturedTree.get.mockReturnValue(Buffer.from('01', 'hex'));
    await expect(service.queryUpgrade({ port_id: 'mock', channel_id: 'channel-0' } as any)).rejects.toThrow(
      /absence contradicts the captured commitment/,
    );
  });
});

describe('channel-scoped queries bound to the requested port', () => {
  beforeEach(() => {
    resetProofServiceMocks();
    acceptLatestHostState();
  });
  afterEach(() => stabilitySpies.forEach((spy) => spy.mockRestore()));

  const channelService = (deps: ReturnType<typeof makeDeps>) =>
    new ChannelService(
      deps.logger,
      deps.configService,
      deps.lucidService,
      {} as KupoService,
      deps.historyService,
      deps.ibcTreeCacheService as any,
      deps.treeStore,
    );
  const packetService = (deps: ReturnType<typeof makeDeps>) =>
    new PacketService(
      deps.logger,
      deps.configService,
      deps.lucidService,
      deps.historyService,
      deps.ibcTreeCacheService as any,
      deps.treeStore,
      createPacketStateMock() as any,
    );
  type Ids = { port_id: string; channel_id: string };
  const queries: Array<[string, (deps: ReturnType<typeof makeDeps>, ids: Ids) => Promise<unknown>]> = [
    ['queryChannel', (deps, ids) => channelService(deps).queryChannel(ids as any)],
    ['queryUpgrade', (deps, ids) => channelService(deps).queryUpgrade(ids as any)],
    ['queryUpgradeError', (deps, ids) => channelService(deps).queryUpgradeError(ids as any)],
    [
      'queryPacketAcknowledgement',
      (deps, ids) => packetService(deps).queryPacketAcknowledgement({ ...ids, sequence: 7n } as any),
    ],
    ['queryPacketAcknowledgements', (deps, ids) => packetService(deps).queryPacketAcknowledgements(ids as any)],
    [
      'queryPacketCommitment',
      (deps, ids) => packetService(deps).queryPacketCommitment({ ...ids, sequence: 7n } as any),
    ],
    ['queryPacketCommitments', (deps, ids) => packetService(deps).queryPacketCommitments(ids as any)],
    ['queryPacketReceipt', (deps, ids) => packetService(deps).queryPacketReceipt({ ...ids, sequence: 7n } as any)],
    [
      'queryUnreceivedPackets',
      (deps, ids) => packetService(deps).queryUnreceivedPackets({ ...ids, packet_commitment_sequences: [8n] } as any),
    ],
    [
      'queryUnreceivedAcks',
      (deps, ids) => packetService(deps).queryUnreceivedAcks({ ...ids, packet_ack_sequences: [7n] } as any),
    ],
    [
      'queryProofUnreceivedPackets',
      (deps, ids) =>
        packetService(deps).queryProofUnreceivedPackets({ ...ids, sequence: 8n, revision_height: 0n } as any),
    ],
    ['queryNextSequenceReceive', (deps, ids) => packetService(deps).queryNextSequenceReceive(ids as any)],
    ['QueryNextSequenceAck', (deps, ids) => packetService(deps).QueryNextSequenceAck(ids as any)],
  ];

  it.each(queries)('reports a channel bound to another port as not found for %s', async (_name, run) => {
    const deps = makeDeps();
    await expect(run(deps, { port_id: 'unrelated-port', channel_id: 'channel-0' })).rejects.toBeInstanceOf(
      GrpcNotFoundException,
    );
    for (const tree of [deps.capturedTree, deps.historicalTree]) {
      expect(tree.generateProof).not.toHaveBeenCalled();
      expect(tree.generateNonExistenceProof).not.toHaveBeenCalled();
    }
    expect(deps.mocks.historyService.findUtxosByPolicyIdAndPrefixTokenName).not.toHaveBeenCalled();
  });

  const invalidIds: Array<[string, Ids]> = [
    ['empty port', { port_id: '', channel_id: 'channel-0' }],
    ['1-character port', { port_id: 'a', channel_id: 'channel-0' }],
    ['port with "/"', { port_id: 'bad/port', channel_id: 'channel-0' }],
    ['129-character port', { port_id: 'p'.repeat(129), channel_id: 'channel-0' }],
    ['channel-channel-0', { port_id: 'mock', channel_id: 'channel-channel-0' }],
    ['channel-01', { port_id: 'mock', channel_id: 'channel-01' }],
  ];
  it.each(queries.flatMap(([name, run]) => invalidIds.map(([label, ids]) => [name, label, ids, run] as const)))(
    'rejects invalid identifiers before any history lookup for %s (%s)',
    async (_name, _label, ids, run) => {
      const deps = makeDeps();
      await expect(run(deps, { ...ids })).rejects.toBeInstanceOf(GrpcInvalidArgumentException);
      expect(deps.mocks.treeStore.getAlignedSnapshot).not.toHaveBeenCalled();
      expect(deps.mocks.historyService.findUtxoByUnitAtOrBeforeBlockNo).not.toHaveBeenCalled();
    },
  );

  it('accepts boundary-length ports and the full on-chain port alphabet', () => {
    expect(validChannelIdentifiers({ port_id: 'ab', channel_id: 'channel-0' })).toBe('0');
    expect(validChannelIdentifiers({ port_id: 'p'.repeat(128), channel_id: 'channel-10' })).toBe('10');
    expect(validChannelIdentifiers({ port_id: 'a.b_c+d-e#f[g]h<i>Z9', channel_id: 'channel-7' })).toBe('7');
  });
});

describe('state-only query authentication', () => {
  beforeEach(() => {
    resetProofServiceMocks();
    acceptLatestHostState();
  });
  afterEach(() => stabilitySpies.forEach((spy) => spy.mockRestore()));
  it.each([true, false])('serves connection state with includeProof=%s', async (includeProof) => {
    const deps = makeDeps();
    (decodeConnectionDatum as jest.Mock).mockResolvedValue({
      state: {
        client_id: toHex('07-tendermint-0'),
        versions: [],
        state: 'Init',
        delay_period: 0n,
        counterparty: { client_id: toHex('client-1'), connection_id: '', prefix: { key_prefix: '00' } },
      },
    });
    const service = new ConnectionService(
      deps.logger,
      deps.configService,
      deps.lucidService,
      {} as KupoService,
      deps.historyService,
      deps.ibcTreeCacheService as any,
      deps.treeStore,
    );
    const response = await service.queryConnection(
      { connection_id: 'connection-0' },
      { queryHeight: HISTORICAL_HEIGHT, includeProof },
    );
    expect(response.connection?.client_id).toBe('07-tendermint-0');
    expect(response.proof_height?.revision_height).toBe(HISTORICAL_HEIGHT);
    if (includeProof) expect(deps.historicalTree.generateProof).toHaveBeenCalled();
    else {
      expect(response.proof).toHaveLength(0);
      expect((deps.ibcTreeCacheService as any).load).not.toHaveBeenCalled();
      expect(deps.historicalTree.generateProof).not.toHaveBeenCalled();
    }
  });

  function readChannel(deps: ReturnType<typeof makeDeps>, queryHeight?: bigint) {
    const service = new ChannelService(
      deps.logger, deps.configService, deps.lucidService, {} as KupoService,
      deps.historyService, deps.ibcTreeCacheService as any, deps.treeStore,
    );
    return service.queryChannel({ port_id: 'mock', channel_id: 'channel-0' }, { includeProof: false, queryHeight });
  }

  it.each([undefined, HISTORICAL_HEIGHT])('reads channel state at %s without waiting for the live root', async (height) => {
    const deps = makeDeps();
    const expected = height ?? LATEST_ACCEPTED_HEIGHT;
    const response = await readChannel(deps, height);
    expect(deps.mocks.historyService.findUtxoByUnitAtOrBeforeBlockNo).toHaveBeenCalledWith(CHANNEL_TOKEN_UNIT, expected);
    expect(deps.mocks.lucidService.findUtxoAtHostStateNFT).not.toHaveBeenCalled();
    expect(deps.treeStore.getCurrentTree).not.toHaveBeenCalled();
    expect(response.proof_height?.revision_height).toBe(expected);
    expect(response.proof).toHaveLength(0);
  });

  it('rejects a state-only channel read if the stability descendants changed', async () => {
    const deps = makeDeps();
    deps.mocks.historyService.findBlockByHeight.mockResolvedValue({ hash: 'accepted-anchor' } as never);
    await expect(readChannel(deps)).rejects.toThrow('Canonical stability descendants changed');
  });

  it('rejects a rollback during a state-only client read', async () => {
    const deps = makeDeps();
    deps.mocks.historyService.findBlockByHeight.mockResolvedValue({ hash: 'replaced' } as never);
    const service = new QueryService(
      deps.logger,
      deps.configService,
      deps.lucidService,
      {} as KupoService,
      deps.historyService,
      {} as MiniProtocalsService,
      {} as DenomTraceService,
      deps.ibcTreeCacheService as any,
      deps.treeStore,
      createPacketStateMock() as any,
    );
    await expect(
      service.queryClientState(
        { client_id: '07-tendermint-0' },
        { queryHeight: HISTORICAL_HEIGHT, includeProof: false },
      ),
    ).rejects.toThrow('Canonical anchor changed');
  });

  function stateOnlyConsensusQuery(
    deps: ReturnType<typeof makeDeps>,
    revision: bigint,
    height: bigint,
    queryHeight?: bigint,
  ) {
    const service = new QueryService(
      deps.logger,
      deps.configService,
      deps.lucidService,
      {} as KupoService,
      deps.historyService,
      {} as MiniProtocalsService,
      {} as DenomTraceService,
      deps.ibcTreeCacheService as any,
      deps.treeStore,
      createPacketStateMock() as any,
    );
    return service.queryConsensusState(consensusWireRequest(revision, height), { queryHeight, includeProof: false });
  }

  it.each([
    [0n, 78n],
    [1n, 1n],
  ])(
    'skips proof and archive lookups for a state-only request above the client tip at %s/%s',
    async (revision, height) => {
      const deps = makeDeps();
      await expect(stateOnlyConsensusQuery(deps, revision, height)).rejects.toThrow(GrpcNotFoundException);
      expect(deps.mocks.historyService.findUtxoByUnitAtOrBeforeBlockNo).toHaveBeenCalledTimes(1);
      expect(deps.mocks.treeStore.getAlignedSnapshot).not.toHaveBeenCalled();
      expect(deps.mocks.lucidService.consensusHistoryRecords).not.toHaveBeenCalled();
    },
  );

  it('rechecks the selected snapshot before reporting a future consensus state missing', async () => {
    const deps = makeDeps();
    deps.mocks.historyService.findBlockByHeight.mockResolvedValue({ hash: 'replaced' });
    await expect(stateOnlyConsensusQuery(deps, 0n, 78n, HISTORICAL_HEIGHT)).rejects.toThrow('Canonical anchor changed');
    expect(deps.ibcTreeCacheService.load).not.toHaveBeenCalled();
    expect(deps.mocks.lucidService.consensusHistoryRecords).not.toHaveBeenCalled();
  });

  it.each([
    { revisionNumber: 0n, revisionHeight: 77n },
    { revisionNumber: 0n, revisionHeight: 78n },
    { revisionNumber: 1n, revisionHeight: 1n },
  ])(
    'authenticates archived state 0/77 at client tip $revisionNumber/$revisionHeight without a proof',
    async (latestHeight) => {
      const deps = makeDeps();
      (decodeClientDatum as jest.Mock).mockResolvedValue({
        token: { policyId: CLIENT_POLICY_ID, name: CLIENT_TOKEN_NAME },
        state: { clientState: { latestHeight }, consensusStates: new Map() },
      });
      const response = await stateOnlyConsensusQuery(deps, 0n, 77n, HISTORICAL_HEIGHT);
      expect(response.consensus_state).toBeDefined();
      expect(response.proof).toHaveLength(0);
      expect(deps.historicalTree.get).toHaveBeenCalledWith('clients/07-tendermint-0/consensusStates/0-77');
      expect(deps.historicalTree.generateProof).not.toHaveBeenCalled();
    },
  );
});
