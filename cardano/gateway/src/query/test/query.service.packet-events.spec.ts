import { createPacketStateMock } from '../../shared/testing/packet-state-test-mock';
import { createTestTreeStore } from '../../shared/testing/ibc-tree-test-store';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GrpcInvalidArgumentException, GrpcNotFoundException } from '~@/exception/grpc_exceptions';
import { ATTRIBUTE_KEY_PACKET, CHANNEL_TOKEN_PREFIX, EVENT_TYPE_PACKET } from '../../constant';
import { KupoService } from '../../shared/modules/kupo/kupo.service';
import { LucidService } from '../../shared/modules/lucid/lucid.service';
import { MiniProtocalsService } from '../../shared/modules/mini-protocals/mini-protocals.service';
import { IbcTreeCacheService } from '../../shared/services/ibc-tree-cache.service';
import { DenomTraceService } from '../services/denom-trace.service';
import { HistoryService } from '../services/history.service';
import { QueryService } from '../services/query.service';

describe('QueryService packet event queries', () => {
  const hostStateNFT = { policyId: 'host-policy', name: 'host-name' };
  const mintChannelScriptHash = 'mint-channel-policy';

  let service: QueryService;
  let configServiceMock: { get: jest.Mock };
  let historyServiceMock: {
    findBlockEventData: jest.Mock;
    findTxByHash: jest.Mock;
    findClientUtxosByBlockNo: jest.Mock;
    findUtxosByBlockNo: jest.Mock;
    findUtxosByPolicyIdAndPrefixTokenName: jest.Mock;
  };
  let lucidServiceMock: { generateTokenName: jest.Mock };

  const packetEvent = (type = EVENT_TYPE_PACKET.SEND_PACKET, overrides: Record<string, string> = {}) => ({
    type,
    event_attribute: Object.entries({
      [ATTRIBUTE_KEY_PACKET.PACKET_SEQUENCE]: '7',
      [ATTRIBUTE_KEY_PACKET.PACKET_SRC_PORT]: 'transfer',
      [ATTRIBUTE_KEY_PACKET.PACKET_SRC_CHANNEL]: 'channel-1',
      [ATTRIBUTE_KEY_PACKET.PACKET_DST_PORT]: 'transfer',
      [ATTRIBUTE_KEY_PACKET.PACKET_DST_CHANNEL]: 'channel-2',
      [ATTRIBUTE_KEY_PACKET.PACKET_DATA_HEX]: 'a1b2',
      ...overrides,
    }).map(([key, value]) => ({ key, value })),
  });

  const makeUtxo = (overrides: Record<string, unknown> = {}) =>
    ({
      txHash: 'abc123',
      txId: 1,
      outputIndex: 0,
      assetsPolicy: mintChannelScriptHash,
      assetsName: 'channel-token',
      datum: 'datum',
      blockNo: 42,
      ...overrides,
    }) as any;

  beforeEach(() => {
    const loggerMock = {
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
    } as unknown as Logger;

    configServiceMock = {
      get: jest.fn().mockImplementation((key: string) => {
        if (key !== 'deployment') return undefined;
        return {
          hostStateNFT,
          packetState: { state: { scriptHash: 'lane-policy' }, laneCount: 16 },
          validators: {
            mintConnectionStt: { scriptHash: 'connection-policy' },
            mintChannelStt: {
              scriptHash: mintChannelScriptHash,
            },
          },
        };
      }),
    };

    historyServiceMock = {
      findBlockEventData: jest.fn(),
      findTxByHash: jest.fn(),
      findClientUtxosByBlockNo: jest.fn().mockResolvedValue([]),
      findUtxosByBlockNo: jest.fn(),
      findUtxosByPolicyIdAndPrefixTokenName: jest.fn().mockResolvedValue([]),
    };

    lucidServiceMock = {
      generateTokenName: jest.fn((_baseToken, _prefix, channelNumber: bigint) => `channel-token-${channelNumber}`),
    };

    service = new QueryService(
      loggerMock,
      configServiceMock as unknown as ConfigService,
      lucidServiceMock as unknown as LucidService,
      {} as KupoService,
      historyServiceMock as unknown as HistoryService,
      {} as MiniProtocalsService,
      {} as DenomTraceService,
      {} as IbcTreeCacheService,
      createTestTreeStore(),
      createPacketStateMock() as any,
    );
  });

  it('preserves the event order and reads each packet transaction once per block', async () => {
    const client = makeUtxo({ assetsPolicy: 'client-policy' });
    const lane = makeUtxo({ assetsPolicy: 'lane-policy' });
    historyServiceMock.findBlockEventData.mockResolvedValue({
      utxos: [client, makeUtxo({ assetsPolicy: 'connection-policy' }), makeUtxo(), lane, { ...lane, outputIndex: 1 }],
      clientUtxos: [client],
      hasPoolRegistration: true,
      hasPoolRetirement: true,
    });
    const result = (type: string) => ({ code: 0, events: [{ type, event_attribute: [] }] });
    const clients = jest.spyOn(service as any, '_parseEventClient').mockResolvedValue([result('update_client')]);
    jest.spyOn(service as any, '_parseEventConnection').mockResolvedValue(result('connection_open_ack'));
    jest.spyOn(service as any, '_parseEventChannel').mockResolvedValue(result('channel_open_ack'));
    const packets = jest.spyOn((service as any).packetState, 'events').mockResolvedValue(result('send_packet').events);

    const response = await service.queryBlockResults({ height: 42n });

    expect(historyServiceMock.findBlockEventData).toHaveBeenCalledTimes(1);
    expect(historyServiceMock.findBlockEventData).toHaveBeenCalledWith(42);
    expect(clients).toHaveBeenCalledWith([client]);
    expect(packets).toHaveBeenCalledTimes(1);
    expect(packets).toHaveBeenCalledWith(lane.txHash);
    expect(response.block_results?.txs_results).toEqual(
      ['update_client', 'connection_open_ack', 'channel_open_ack', 'send_packet', 'register', 'unregister'].map(result),
    );
  });

  it('returns timeout events once for a confirmed transaction with multiple packet lanes', async () => {
    historyServiceMock.findTxByHash.mockResolvedValue({ hash: 'abc123', height: 42, gas_fee: 2807028, tx_size: 5821 });
    historyServiceMock.findUtxosByBlockNo.mockResolvedValue([
      makeUtxo({ txHash: 'ABC123', assetsPolicy: 'lane-policy' }),
      makeUtxo({ txHash: 'abc123', assetsPolicy: 'lane-policy', outputIndex: 1 }),
      makeUtxo({ txHash: 'other-tx', assetsPolicy: 'lane-policy', outputIndex: 2 }),
    ]);
    const timeout = packetEvent(EVENT_TYPE_PACKET.TIMEOUT_PACKET);
    const events = jest.spyOn((service as any).packetState, 'events').mockResolvedValue([timeout]);
    jest.spyOn(service as any, '_parseEventClient').mockResolvedValue([]);

    const response = await service.queryTransactionByHash({ hash: 'ABC123' });

    expect(historyServiceMock.findTxByHash).toHaveBeenCalledWith('abc123');
    expect(events).toHaveBeenCalledTimes(1);
    expect(events).toHaveBeenCalledWith('abc123');
    expect(response).toMatchObject({ hash: 'abc123', height: 42, gas_fee: 2807028, tx_size: 5821, events: [timeout] });
  });

  it('excludes events belonging to other transactions in the same block', async () => {
    historyServiceMock.findTxByHash.mockResolvedValue({ hash: 'abc123', height: 42 });
    historyServiceMock.findUtxosByBlockNo.mockResolvedValue([
      makeUtxo({ txHash: 'other-tx', assetsPolicy: 'lane-policy' }),
      makeUtxo({ txHash: 'other-tx', assetsPolicy: 'connection-policy' }),
      makeUtxo({ txHash: 'other-tx' }),
    ]);
    historyServiceMock.findClientUtxosByBlockNo.mockResolvedValue([makeUtxo({ txHash: 'other-tx' })]);
    const clients = jest.spyOn(service as any, '_parseEventClient').mockResolvedValue([]);
    const channels = jest.spyOn(service as any, '_parseEventChannel');
    const connections = jest.spyOn(service as any, '_parseEventConnection');
    const packets = jest.spyOn((service as any).packetState, 'events');

    const response = await service.queryTransactionByHash({ hash: 'abc123' });

    expect(response.events).toEqual([]);
    expect(clients).toHaveBeenCalledWith([]);
    expect(channels).not.toHaveBeenCalled();
    expect(connections).not.toHaveBeenCalled();
    expect(packets).not.toHaveBeenCalled();
  });

  it('returns client updates and handshake events from the requested transaction', async () => {
    historyServiceMock.findTxByHash.mockResolvedValue({ hash: 'abc123', height: 42 });
    const client = makeUtxo({ txHash: 'ABC123', assetsPolicy: 'client-policy' });
    const connection = makeUtxo({ assetsPolicy: 'connection-policy' });
    const channel = makeUtxo();
    historyServiceMock.findUtxosByBlockNo.mockResolvedValue([connection, channel]);
    historyServiceMock.findClientUtxosByBlockNo.mockResolvedValue([client, makeUtxo({ txHash: 'other-tx' })]);
    const update = { type: 'update_client', event_attribute: [] };
    const connected = { type: 'connection_open_ack', event_attribute: [] };
    const opened = { type: 'channel_open_ack', event_attribute: [] };
    const clients = jest.spyOn(service as any, '_parseEventClient').mockResolvedValue([{ events: [update] }]);
    jest.spyOn(service as any, '_parseEventConnection').mockResolvedValue({ events: [connected] });
    jest.spyOn(service as any, '_parseEventChannel').mockResolvedValue({ events: [opened] });

    const response = await service.queryTransactionByHash({ hash: 'abc123' });

    expect(clients).toHaveBeenCalledWith([client]);
    expect(response.events).toEqual([update, connected, opened]);
  });

  it('returns normalized packet events for a Cardano transaction hash', async () => {
    historyServiceMock.findTxByHash.mockResolvedValue({ hash: 'ABC123', height: 42 });
    historyServiceMock.findUtxosByBlockNo.mockResolvedValue([
      makeUtxo({ txHash: 'ABC123', outputIndex: 0 }),
      makeUtxo({ txHash: 'ABC123', outputIndex: 1, assetsPolicy: 'other-policy' }),
      makeUtxo({ txHash: 'other-tx', outputIndex: 2 }),
    ]);
    const parseSpy = jest.spyOn(service as any, '_parseEventChannel').mockResolvedValue({
      events: [
        packetEvent(EVENT_TYPE_PACKET.SEND_PACKET),
        packetEvent(EVENT_TYPE_PACKET.WRITE_ACKNOWLEDGEMENT, {
          [ATTRIBUTE_KEY_PACKET.PACKET_ACK_HEX]: 'beef',
        }),
        { type: 'create_client', event_attribute: [] },
      ],
    });

    const response = await service.queryPacketEventsByTxHash('ABC123');

    expect(historyServiceMock.findTxByHash).toHaveBeenCalledWith('abc123');
    expect(historyServiceMock.findUtxosByBlockNo).toHaveBeenCalledWith(42);
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(response).toEqual({
      tx_hash: 'ABC123',
      height: '42',
      indexed: true,
      events: [
        {
          tx_hash: 'ABC123',
          height: '42',
          type: EVENT_TYPE_PACKET.SEND_PACKET,
          attributes: {
            packet_sequence: '7',
            packet_src_port: 'transfer',
            packet_src_channel: 'channel-1',
            packet_dst_port: 'transfer',
            packet_dst_channel: 'channel-2',
            packet_data_hex: 'a1b2',
          },
          packet: {
            sequence: '7',
            source_port: 'transfer',
            source_channel: 'channel-1',
            destination_port: 'transfer',
            destination_channel: 'channel-2',
            data_hex: 'a1b2',
          },
        },
        {
          tx_hash: 'ABC123',
          height: '42',
          type: EVENT_TYPE_PACKET.WRITE_ACKNOWLEDGEMENT,
          attributes: {
            packet_sequence: '7',
            packet_src_port: 'transfer',
            packet_src_channel: 'channel-1',
            packet_dst_port: 'transfer',
            packet_dst_channel: 'channel-2',
            packet_data_hex: 'a1b2',
            packet_ack_hex: 'beef',
          },
          packet: {
            sequence: '7',
            source_port: 'transfer',
            source_channel: 'channel-1',
            destination_port: 'transfer',
            destination_channel: 'channel-2',
            data_hex: 'a1b2',
            acknowledgement_hex: 'beef',
          },
        },
      ],
    });
  });

  it('preserves malformed packet events without a normalized packet summary', async () => {
    historyServiceMock.findTxByHash.mockResolvedValue({ hash: 'abc123', height: 42 });
    historyServiceMock.findUtxosByBlockNo.mockResolvedValue([makeUtxo()]);
    jest.spyOn(service as any, '_parseEventChannel').mockResolvedValue({
      events: [
        {
          type: EVENT_TYPE_PACKET.TIMEOUT_PACKET,
          event_attribute: [{ key: ATTRIBUTE_KEY_PACKET.PACKET_SEQUENCE, value: '7' }],
        },
      ],
    });

    const response = await service.queryPacketEventsByTxHash('abc123');

    expect(response.events).toEqual([
      {
        tx_hash: 'abc123',
        height: '42',
        type: EVENT_TYPE_PACKET.TIMEOUT_PACKET,
        attributes: {
          packet_sequence: '7',
        },
        packet: null,
      },
    ]);
  });

  it('rejects missing and unknown transaction hashes', async () => {
    await expect(service.queryPacketEventsByTxHash('')).rejects.toThrow(GrpcInvalidArgumentException);

    historyServiceMock.findTxByHash.mockResolvedValue(null);

    await expect(service.queryPacketEventsByTxHash('missing')).rejects.toThrow(GrpcNotFoundException);
  });

  it('searches both packet channel endpoints and returns matching events sorted by height', async () => {
    const firstUtxo = makeUtxo({ txHash: 'older', outputIndex: 0, blockNo: 10 });
    const duplicateUtxo = makeUtxo({ txHash: 'newer', outputIndex: 1, blockNo: 12 });
    const unmatchedUtxo = makeUtxo({ txHash: 'newer', outputIndex: 2, blockNo: 12 });
    historyServiceMock.findUtxosByPolicyIdAndPrefixTokenName
      .mockResolvedValueOnce([duplicateUtxo, unmatchedUtxo])
      .mockResolvedValueOnce([firstUtxo, duplicateUtxo]);
    jest.spyOn(service as any, '_parseEventChannel').mockImplementation(async (utxo: any) => {
      if (utxo.txHash === 'older') {
        return {
          events: [
            packetEvent(EVENT_TYPE_PACKET.ACKNOWLEDGE_PACKET, {
              [ATTRIBUTE_KEY_PACKET.PACKET_ACK_HEX]: 'cafe',
            }),
          ],
        };
      }
      if (utxo.outputIndex === 1) {
        return {
          events: [
            packetEvent(EVENT_TYPE_PACKET.ACKNOWLEDGE_PACKET, {
              [ATTRIBUTE_KEY_PACKET.PACKET_ACK_HEX]: 'feed',
            }),
          ],
        };
      }
      return {
        events: [
          packetEvent(EVENT_TYPE_PACKET.ACKNOWLEDGE_PACKET, {
            [ATTRIBUTE_KEY_PACKET.PACKET_SEQUENCE]: '8',
          }),
        ],
      };
    });

    const response = await service.queryPacketEventsByPacket({
      sourceChannel: 'channel-1',
      destinationChannel: 'channel-2',
      sequence: '7',
      eventType: EVENT_TYPE_PACKET.ACKNOWLEDGE_PACKET,
    });

    expect(lucidServiceMock.generateTokenName).toHaveBeenNthCalledWith(1, hostStateNFT, CHANNEL_TOKEN_PREFIX, 1n);
    expect(lucidServiceMock.generateTokenName).toHaveBeenNthCalledWith(2, hostStateNFT, CHANNEL_TOKEN_PREFIX, 2n);
    expect(historyServiceMock.findUtxosByPolicyIdAndPrefixTokenName).toHaveBeenNthCalledWith(
      1,
      mintChannelScriptHash,
      'channel-token-1',
    );
    expect(historyServiceMock.findUtxosByPolicyIdAndPrefixTokenName).toHaveBeenNthCalledWith(
      2,
      mintChannelScriptHash,
      'channel-token-2',
    );
    expect(response.events).toMatchObject([
      {
        tx_hash: 'older',
        height: '10',
        type: EVENT_TYPE_PACKET.ACKNOWLEDGE_PACKET,
        packet: {
          sequence: '7',
          acknowledgement_hex: 'cafe',
        },
      },
      {
        tx_hash: 'newer',
        height: '12',
        type: EVENT_TYPE_PACKET.ACKNOWLEDGE_PACKET,
        packet: {
          sequence: '7',
          acknowledgement_hex: 'feed',
        },
      },
    ]);
  });

  it('rejects invalid packet event search parameters', async () => {
    await expect(
      service.queryPacketEventsByPacket({
        sourceChannel: 'bad-1',
        destinationChannel: 'channel-2',
        sequence: '7',
      }),
    ).rejects.toThrow(GrpcInvalidArgumentException);

    await expect(
      service.queryPacketEventsByPacket({
        sourceChannel: 'channel-1',
        destinationChannel: 'bad-2',
        sequence: '7',
      }),
    ).rejects.toThrow(GrpcInvalidArgumentException);

    await expect(
      service.queryPacketEventsByPacket({
        sourceChannel: 'channel-1',
        destinationChannel: 'channel-2',
        sequence: 'not-a-number',
      }),
    ).rejects.toThrow(GrpcInvalidArgumentException);
  });
});
