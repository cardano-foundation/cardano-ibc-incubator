import { status } from '@grpc/grpc-js';
import { ConfigService } from '@nestjs/config';
import { GATEWAY_GRPC_ERROR_CODE, GrpcNotFoundException, GrpcUnavailableException } from '~@/exception/grpc_exceptions';
import { LucidService } from '../lucid/lucid.service';
import { KupoService } from './kupo.service';

function serviceWith(utxosAt: jest.Mock): KupoService {
  const config = new ConfigService({
    deployment: {
      validators: {
        mintClientStt: { scriptHash: '11'.repeat(28) },
        mintConnectionStt: { scriptHash: '22'.repeat(28) },
        mintChannelStt: { scriptHash: '33'.repeat(28) },
        spendClient: { address: 'addr_test1client' },
        spendConnection: { address: 'addr_test1connection' },
        spendChannel: { address: 'addr_test1channel' },
      },
    },
  });
  const lucid = Object.assign(Object.create(LucidService.prototype), { lucid: { utxosAt } });
  return new KupoService(lucid, config);
}

describe('KupoService address queries', () => {
  it.each(['queryAllClientUtxos', 'queryAllConnectionUtxos', 'queryAllChannelUtxos'] as const)(
    '%s returns an empty list only after a successful read',
    async (method) => {
      const cause = new Error('provider connection reset');
      const service = serviceWith(jest.fn().mockRejectedValueOnce(cause).mockResolvedValueOnce([]));
      const error = await service[method]().catch((error) => error);
      expect(error).toBeInstanceOf(GrpcUnavailableException);
      expect(error.cause).toBe(cause);
      expect(error.getError()).toMatchObject({
        code: status.UNAVAILABLE,
        message: expect.stringContaining(GATEWAY_GRPC_ERROR_CODE.KUPO_UNAVAILABLE),
      });
      expect(error.message).not.toContain(cause.message);
      await expect(service[method]()).resolves.toEqual([]);
    },
  );

  it('does not interpret a provider rejection as an empty address', async () => {
    const service = serviceWith(jest.fn().mockRejectedValue(new GrpcNotFoundException('missing endpoint')));
    await expect(service.queryAllClientUtxos()).rejects.toBeInstanceOf(GrpcUnavailableException);
  });

  it('returns an empty list when the address has no matching channel tokens', async () => {
    const policy = '33'.repeat(28);
    const utxosAt = jest.fn().mockResolvedValue([{ assets: { [policy + 'abcd']: 1n } }]);
    await expect(
      serviceWith(utxosAt).queryUtxosAtAddressByPolicyAndTokenPrefix('addr_test1channel', policy, 'ef'),
    ).resolves.toEqual([]);
  });

  it('only enumerates the configured client policy at its client address', async () => {
    const client = { txHash: 'aa'.repeat(32), outputIndex: 0, assets: { ['11'.repeat(28) + '01']: 1n } };
    const unrelated = { txHash: 'bb'.repeat(32), outputIndex: 0, assets: { ['44'.repeat(28) + '01']: 1n } };
    const utxosAt = jest.fn().mockResolvedValue([client, unrelated]);
    await expect(serviceWith(utxosAt).queryAllClientUtxos()).resolves.toEqual([client]);
    expect(utxosAt).toHaveBeenCalledWith('addr_test1client');
  });
});
