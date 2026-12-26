import { PacketAlreadyClearedError, PacketAlreadyReceivedError, PacketLaneAccountingCapacityError } from '@cardano-ibc/tx-builder-runtime/packetLaneTransactions';
import { ResponseResultType } from '@cardano-ibc/proto-types/build/ibc/core/channel/v1/tx';
import { status } from '@grpc/grpc-js';
import { GrpcFailedPreconditionException, GrpcUnavailableException } from '../../exception/grpc_exceptions';
import { PacketInputsBusyError } from '../tx-input-reservations';
import { PacketLaneService } from '../packet-lane.service';
import { Test, TestingModule } from '@nestjs/testing';
import { TxController } from '../tx.controller';
import { ClientService } from '../client.service';
import { ConnectionService } from '../connection.service';
import { ChannelService } from '../channel.service';
import { ChannelUpgradeService } from '../channel-upgrade.service';
import { PacketService } from '../packet.service';
import { SubmissionService } from '../submission.service';
import { HostStateHeartbeatService } from '../host-state-heartbeat.service';

describe('TxController - Packet (modern)', () => {
  let controller: TxController;
  const packetLaneMock = { admit: jest.fn(), settle: jest.fn(), batch: jest.fn() };
  let packetServiceMock: {
    recvPacket: jest.Mock;
    acknowledgementPacket: jest.Mock;
    timeoutPacket: jest.Mock;
    timeoutOnClosePacket: jest.Mock;
    prunePacketHistory: jest.Mock;
  };
  let channelServiceMock: {
    channelCloseInit: jest.Mock;
  };

  beforeEach(async () => {
    // Packet endpoints share one controller, but map to two services:
    // PacketService for packet flows and ChannelService for channel close init.
    packetServiceMock = {
      recvPacket: jest.fn(),
      acknowledgementPacket: jest.fn(),
      timeoutPacket: jest.fn(),
      timeoutOnClosePacket: jest.fn(),
      prunePacketHistory: jest.fn(),
    };

    channelServiceMock = {
      channelCloseInit: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [TxController],
      providers: [
        { provide: PacketLaneService, useValue: packetLaneMock },
        { provide: ClientService, useValue: {} },
        { provide: ConnectionService, useValue: {} },
        { provide: ChannelService, useValue: channelServiceMock },
        { provide: ChannelUpgradeService, useValue: {} },
        { provide: PacketService, useValue: packetServiceMock },
        { provide: SubmissionService, useValue: {} },
        { provide: HostStateHeartbeatService, useValue: {} },
      ],
    }).compile();

    controller = module.get<TxController>(TxController);
  });

  it('delegates RecvPacket to PacketService', async () => {
    const request = { signer: 'addr_test1...' } as any;
    const expected = { unsigned_tx: Buffer.from([1]) } as any;
    packetServiceMock.recvPacket.mockResolvedValue(expected);

    const response = await controller.RecvPacket(request);

    expect(packetServiceMock.recvPacket).toHaveBeenCalledWith(request);
    expect(response).toBe(expected);
  });

  it('propagates RecvPacket errors from PacketService', async () => {
    // Error passthrough is intentional: upstream callers need exact failure detail.
    const request = { signer: '' } as any;
    packetServiceMock.recvPacket.mockRejectedValue(new Error('Invalid constructed address: Signer is not valid'));

    await expect(controller.RecvPacket(request)).rejects.toThrow('Invalid constructed address: Signer is not valid');
  });

  it('admits Transfer as an independently funded intent', async () => {
    const request = { source_port: 'transfer', source_channel: 'channel-0' } as any;
    const expected = { unsigned_tx: Buffer.from([2]) } as any;
    packetLaneMock.admit.mockResolvedValue(expected);

    const response = await controller.Transfer(request);

    expect(packetLaneMock.admit).toHaveBeenCalledWith(request);
    expect(response).toBe(expected);
  });


  it.each([
    ['RecvPacket', 'destination_port', 'receive'],
    ['Acknowledgement', 'source_port', 'acknowledge'],
    ['Timeout', 'source_port', 'timeout'],
    ['TimeoutOnClose', 'source_port', 'timeout'],
  ] as const)('%s routes ICS-20 packets through packet lanes', async (method, portField, operation) => {
    const request = { packet: { [portField]: 'transfer' } } as any;
    const response = { unsigned_tx: Buffer.from([7]) } as any;
    packetLaneMock.settle.mockReset().mockResolvedValue(response);
    await expect(controller[method](request)).resolves.toBe(response);
    expect(packetLaneMock.settle).toHaveBeenCalledWith(request, operation);
    expect(packetServiceMock.recvPacket).not.toHaveBeenCalled();
    expect(packetServiceMock.acknowledgementPacket).not.toHaveBeenCalled();
    expect(packetServiceMock.timeoutPacket).not.toHaveBeenCalled();
    expect(packetServiceMock.timeoutOnClosePacket).not.toHaveBeenCalled();
  });

  it('returns a no-op without a transaction only for a receive with an existing receipt', async () => {
    const request = { packet: { destination_port: 'transfer' } } as any;
    const other = new Error('Packet already received');
    packetLaneMock.settle.mockRejectedValueOnce(new PacketAlreadyReceivedError()).mockRejectedValueOnce(other);
    await expect(controller.RecvPacket(request)).resolves.toEqual({ result: ResponseResultType.RESPONSE_RESULT_TYPE_NOOP });
    await expect(controller.RecvPacket(request)).rejects.toBe(other);
  });

  it('distinguishes a full accounting map from an outage or a reserved input', async () => {
    const request = { packet: { destination_port: 'transfer' } } as any;
    const full = new PacketLaneAccountingCapacityError();
    const other = new Error(full.message);
    packetLaneMock.settle.mockRejectedValueOnce(full).mockRejectedValueOnce(other);
    const error = await controller.RecvPacket(request).catch((e) => e);
    expect(error).toBeInstanceOf(GrpcFailedPreconditionException);
    const payload = error.getError();
    expect(payload.code).toBe(status.FAILED_PRECONDITION);
    expect(JSON.parse(payload.message).error.code).toBe('PACKET_LANE_FULL');
    await expect(controller.RecvPacket(request)).rejects.toBe(other);
  });

  it('identifies only reserved transfer inputs as retryable on receive', async () => {
    const request = { packet: { destination_port: 'transfer' } } as any;
    const other = new Error('reserved');
    packetLaneMock.settle.mockRejectedValueOnce(new PacketInputsBusyError('reserved')).mockRejectedValueOnce(other);

    const error = await controller.RecvPacket(request).catch((e) => e);
    expect(error).toBeInstanceOf(GrpcUnavailableException);
    const payload = error.getError();
    expect(payload.code).toBe(status.UNAVAILABLE);
    expect(JSON.parse(payload.message).error.code).toBe('PACKET_INPUTS_BUSY');
    await expect(controller.RecvPacket(request)).rejects.toBe(other);
  });

  it('only skips transfer acknowledgements that the builder identified as cleared', async () => {
    const request = { packet: { source_port: 'transfer' } } as any;
    const other = new Error('Packet commitment is absent');
    packetLaneMock.settle.mockRejectedValueOnce(new PacketAlreadyClearedError()).mockRejectedValueOnce(other);
    await expect(controller.Acknowledgement(request)).resolves.toEqual({ result: ResponseResultType.RESPONSE_RESULT_TYPE_NOOP });
    await expect(controller.Acknowledgement(request)).rejects.toBe(other);
  });

  it('splits a partly cleared acknowledgement batch instead of skipping both packets', async () => {
    packetLaneMock.batch.mockRejectedValueOnce(new PacketAlreadyClearedError());
    await expect(controller.BuildPacketBatch({
      signer: 'relayer', port_id: 'transfer', channel_id: 'channel-0',
      acknowledgements: [new Uint8Array([1]), new Uint8Array([2])],
    })).resolves.toEqual({ stage: 'retry_single', intent_tx_hashes: [] });
  });

  it('delegates Acknowledgement to PacketService', async () => {
    const request = { packet: { sequence: 1n } } as any;
    const expected = { unsigned_tx: Buffer.from([3]) } as any;
    packetServiceMock.acknowledgementPacket.mockResolvedValue(expected);

    const response = await controller.Acknowledgement(request);

    expect(packetServiceMock.acknowledgementPacket).toHaveBeenCalledWith(request);
    expect(response).toBe(expected);
  });

  it('delegates Timeout to PacketService', async () => {
    const request = { packet: { sequence: 2n } } as any;
    const expected = { unsigned_tx: Buffer.from([4]) } as any;
    packetServiceMock.timeoutPacket.mockResolvedValue(expected);

    const response = await controller.Timeout(request);

    expect(packetServiceMock.timeoutPacket).toHaveBeenCalledWith(request);
    expect(response).toBe(expected);
  });

  it('delegates TimeoutOnClose to PacketService', async () => {
    const request = { packet: { sequence: 3n }, proof_close: Uint8Array.from([1]) } as any;
    const expected = { unsigned_tx: Buffer.from([5]) } as any;
    packetServiceMock.timeoutOnClosePacket.mockResolvedValue(expected);

    const response = await controller.TimeoutOnClose(request);

    expect(packetServiceMock.timeoutOnClosePacket).toHaveBeenCalledWith(request);
    expect(response).toBe(expected);
  });

  it('normalizes and delegates CardanoMsg PrunePacketHistory to PacketService', async () => {
    const request = {
      signer: 'addr_test1signer',
      port_id: 'mock',
      channel_id: 'channel-7',
      sequence: 9n,
      // MerkleProof containing a recognized BatchProof variant.
      proof_commitment_absence: Uint8Array.from([0x0a, 0x02, 0x1a, 0x00]),
      proof_height: { revision_number: 0n, revision_height: 55n },
    };
    const expected = { unsigned_tx: { type_url: '', value: Uint8Array.from([1]) } };
    packetServiceMock.prunePacketHistory.mockResolvedValue(expected);

    await expect(controller.PrunePacketHistory(request)).resolves.toBe(expected);
    expect(packetServiceMock.prunePacketHistory).toHaveBeenCalledWith(
      expect.objectContaining({
        portId: 'mock',
        channelId: 'channel-7',
        sequence: 9n,
        proofHeight: { revisionNumber: 0n, revisionHeight: 55n },
      }),
    );
  });

  it('rejects transfer pruning before delegating to the legacy channel builder', async () => {
    await expect(controller.PrunePacketHistory({
      signer: 'addr_test1signer', port_id: 'transfer', channel_id: 'channel-7',
      sequence: 1n, proof_commitment_absence: new Uint8Array(),
      proof_height: { revision_number: 0n, revision_height: 1n },
    })).rejects.toThrow('cannot be pruned');
    expect(packetServiceMock.prunePacketHistory).not.toHaveBeenCalled();
  });

  it('routes transfer packet settlement through lanes by default', async () => {
    const request = { packet: { source_port: 'transfer', destination_port: 'transfer' } } as any;
    await controller.RecvPacket(request);
    expect(packetLaneMock.settle).toHaveBeenCalledWith(request, 'receive');
    await controller.Acknowledgement(request);
    expect(packetLaneMock.settle).toHaveBeenCalledWith(request, 'acknowledge');
    await controller.Timeout(request);
    expect(packetLaneMock.settle).toHaveBeenCalledWith(request, 'timeout');
    expect(packetServiceMock.recvPacket).not.toHaveBeenCalled();
  });

  it('delegates ChannelCloseInit to ChannelService', async () => {
    const request = { channel_id: 'channel-0' } as any;
    const expected = { unsigned_tx: Buffer.from([6]) } as any;
    channelServiceMock.channelCloseInit.mockResolvedValue(expected);

    const response = await controller.ChannelCloseInit(request);

    expect(channelServiceMock.channelCloseInit).toHaveBeenCalledWith(request);
    expect(response).toBe(expected);
  });
});
