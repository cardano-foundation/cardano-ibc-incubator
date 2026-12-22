import { ConfigService } from '@nestjs/config';
import { QueryPacketDelayRequest, QueryPacketDelayResponse } from '@cardano-ibc/proto-types/build/ibc/cardano/v1/query';
import { GrpcFailedPreconditionException, GrpcInvalidArgumentException } from '../../exception/grpc_exceptions';
import { queryLedgerTime } from '../../shared/helpers/time';
import { getProcessedHeight } from '../../shared/helpers/verify';
import { LucidService } from '../../shared/modules/lucid/lucid.service';
import { State } from '../../shared/types/connection/state';
import { ConnectionService } from '../services/connection.service';

jest.mock('../../shared/helpers/time', () => ({ queryLedgerTime: jest.fn() }));

const second = 1_000_000_000n;
const start = 1_700_000_000n * second;
const request: QueryPacketDelayRequest = {
  client_id: '07-tendermint-3',
  connection_id: 'connection-7',
  revision_number: 2n,
  revision_height: 40n,
};

function setup(delay = 60n * second, processed = start + 120n * second) {
  const height = { revisionNumber: 2n, revisionHeight: 40n };
  const latest = { revisionNumber: 2n, revisionHeight: 41n };
  const connection = {
    state: State.Open,
    client_id: Buffer.from(request.client_id).toString('hex'),
    delay_period: delay,
  };
  const state = {
    processedTimes: new Map([
      [latest, start + 240n * second],
      [height, processed],
    ]),
    processedHeights: new Map([
      [latest, getProcessedHeight(start + 240n * second)],
      [height, getProcessedHeight(processed)],
    ]),
  };
  const lucid = {
    LucidImporter: { SLOT_CONFIG_NETWORK: { Preview: { zeroTime: 0, zeroSlot: 0, slotLength: 1000 } } },
    getConnectionTokenUnit: jest.fn(() => ['connection', 'token']),
    getClientTokenUnit: jest.fn(() => 'client'),
    findUtxoByUnit: jest.fn(async (unit) => ({ datum: unit })),
    decodeDatum: jest.fn(async () => ({ state: connection })),
    resolveClientAtHeights: jest.fn(async () => ({ clientDatum: { state } })),
  };
  const service = new ConnectionService(
    null!,
    new ConfigService({ cardanoNetwork: 'Preview', ogmiosEndpoint: 'mock' }),
    lucid as unknown as LucidService,
    null!,
    null!,
    null!,
    null!,
  );
  jest.mocked(queryLedgerTime).mockResolvedValue({ currentSlot: 0, currentLedgerTime: Number(start / 1_000_000n) });
  return { service, lucid, state, connection };
}

describe('Cardano packet delay', () => {
  it('uses the requested consensus record and the ledger tip even when the update validity end is in the future', async () => {
    const { service, lucid } = setup();
    const result = await service.queryPacketDelay(request);
    expect(lucid.getConnectionTokenUnit).toHaveBeenCalledWith(7n);
    expect(lucid.getClientTokenUnit).toHaveBeenCalledWith('3');
    expect(lucid.resolveClientAtHeights).toHaveBeenCalledWith({ datum: 'client' }, [
      { revisionNumber: 2n, revisionHeight: 40n },
    ]);
    expect(result).toEqual({ current_time_ns: start, earliest_valid_time_ns: start + 180n * second });
    expect(QueryPacketDelayResponse.decode(QueryPacketDelayResponse.encode(result).finish())).toEqual(result);
  });

  it.each([
    [0n, 120n, 0n], // Zero delay skips both checks, including a future upper bound.
    [1n, 0n, 4n], // The rounded block delay dominates.
    [5n * second, 3n, 8n], // Both deadlines coincide.
    [6n * second + 1n, 3n, 10n], // The time delay dominates and rounds up to a slot start.
    [60n * second, 0n, 60n],
  ])('computes the earliest slot for delay %s and offset %s', async (delay, offset, seconds) => {
    const { service } = setup(delay, start + offset * second);
    expect((await service.queryPacketDelay(request)).earliest_valid_time_ns).toBe(start + seconds * second);
  });

  it('requires a matching open connection and complete metadata at the requested revision', async () => {
    const { service, state, connection } = setup();
    await expect(service.queryPacketDelay({ ...request, client_id: '07-tendermint-2' })).rejects.toThrow(
      GrpcFailedPreconditionException,
    );
    await expect(service.queryPacketDelay({ ...request, revision_number: 1n })).rejects.toThrow(
      GrpcFailedPreconditionException,
    );
    state.processedHeights.clear();
    await expect(service.queryPacketDelay(request)).rejects.toThrow(GrpcFailedPreconditionException);
    connection.state = State.Init;
    await expect(service.queryPacketDelay(request)).rejects.toThrow('Connection is not open');
  });

  it('rejects invalid inputs before looking up ledger state', async () => {
    const { service, lucid } = setup();
    for (const fields of [{ connection_id: 'connection--1' }, { revision_height: 0n }, { client_id: 'other-3' }]) {
      await expect(service.queryPacketDelay({ ...request, ...fields })).rejects.toThrow(GrpcInvalidArgumentException);
    }
    expect(lucid.findUtxoByUnit).not.toHaveBeenCalled();
  });
});
