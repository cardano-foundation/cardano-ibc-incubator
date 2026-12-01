import { BridgeMigrationInProgressError } from '@cardano-ibc/tx-builder-runtime/migrationRuntime';
import { GrpcFailedPreconditionException } from '../../exception/grpc_exceptions';
import { PacketStateService } from '../services/packet-state.service';
import * as settled from '../services/settled-proof-height';
import * as stability from '../services/stability-evidence';

describe('packet lane migration pause', () => {
  afterEach(() => jest.restoreAllMocks());
  function fixture() {
    const lucid = { assertMigrationOperational: jest.fn() };
    const history = { findBlockByHeight: jest.fn() };
    const service = new PacketStateService({} as any, lucid as any, history as any, {} as any);
    const latest = jest.spyOn(settled, 'latestPacketProofHeight').mockResolvedValue(100n);
    const accepted = jest.spyOn(stability, 'loadStakeWeightedStabilityEvidenceByHeight').mockResolvedValue({} as any);
    return { service, lucid, history, latest, accepted };
  }
  it.each([undefined, 0n])('rejects unpinned packet lists and proofs during Moving at height %s', async height => {
    const { service, lucid, history, latest } = fixture();
    lucid.assertMigrationOperational.mockRejectedValue(new BridgeMigrationInProgressError());
    await expect(service.entries('transfer', 'channel-0', 'commitments', height)).rejects.toBeInstanceOf(GrpcFailedPreconditionException);
    await expect(service.proof('transfer', 'channel-0', 1n, 'commitments', height)).rejects.toBeInstanceOf(GrpcFailedPreconditionException);
    expect(latest).not.toHaveBeenCalled();
    expect(history.findBlockByHeight).not.toHaveBeenCalled();
  });
  it('keeps explicitly pinned stable history available while the live bridge is paused', async () => {
    const { service, lucid, latest, accepted } = fixture();
    lucid.assertMigrationOperational.mockRejectedValue(new BridgeMigrationInProgressError());
    await expect(service.height(90n)).resolves.toBe(90n);
    expect(accepted).toHaveBeenCalledWith(expect.objectContaining({ height: 90n }));
    expect(lucid.assertMigrationOperational).not.toHaveBeenCalled();
    expect(latest).not.toHaveBeenCalled();
  });
  it('selects a settled height only after authenticating the live registry', async () => {
    const { service, lucid, latest } = fixture();
    await expect(service.height()).resolves.toBe(100n);
    expect(lucid.assertMigrationOperational).toHaveBeenCalledTimes(1);
    expect(lucid.assertMigrationOperational.mock.invocationCallOrder[0]).toBeLessThan(latest.mock.invocationCallOrder[0]);
  });
});
