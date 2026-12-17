import { parameters } from './ogmios-parameters.fixture';
import { ConfigService } from '@nestjs/config';
import { credentialToAddress, getAddressDetails } from '@lucid-evolution/lucid';
import * as time from '../../../helpers/time';
import { LucidClient } from '../lucid.provider';

jest.mock('@lucid-evolution/lucid', () => ({
  ...jest.requireActual('@lucid-evolution/lucid'),
  Kupmios: jest.fn(),
  Lucid: jest.fn(),
}));
const { Kupmios, Lucid } = jest.requireMock<{ Kupmios: jest.Mock; Lucid: jest.Mock }>('@lucid-evolution/lucid');

describe('Kupo wallet lookup boundary', () => {
  const hash = 'ab'.repeat(28);
  const address = credentialToAddress('Preprod', { type: 'Key', hash });
  let provider: {
    getUtxos: (address: string | { hash: string }) => Promise<unknown[]>;
    getUtxosWithUnit: (address: string | { hash: string }, unit: string) => Promise<unknown[]>;
  };
  let fetchMock: jest.SpyInstance;

  beforeEach(async () => {
    provider = { getUtxos: jest.fn(), getUtxosWithUnit: jest.fn() };
    jest.spyOn(time, 'queryLocalSlotConfig').mockResolvedValue({ zeroTime: 0, zeroSlot: 0, slotLength: 1000 });
    Kupmios.mockImplementationOnce(() => provider);
    Lucid.mockResolvedValueOnce(provider);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ result: parameters }));
    await LucidClient.useFactory(new ConfigService({
      cardanoNetwork: 'Preprod', kupoEndpoint: 'https://kupo.test',
      ogmiosEndpoint: 'https://ogmios.test', kupoApiKey: '', ogmiosApiKey: '',
    }));
    fetchMock.mockReset();
  });

  afterEach(() => jest.restoreAllMocks());

  it.each(['*', '*/*', '%2a', 'addr_test1*', 'addr_test1qsigner', '../matches/*', '*?unspent'])(
    'rejects %s without querying Kupo', async (input) => {
      await expect(provider.getUtxos(input)).rejects.toThrow('valid Cardano address');
      await expect(provider.getUtxosWithUnit(input, 'cd'.repeat(28))).rejects.toThrow('valid Cardano address');
      await expect(provider.getUtxos({ hash: input })).rejects.toThrow('valid Cardano address');
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('requires credential objects to contain a hash rather than an address', async () => {
    await expect(provider.getUtxos({ hash: address })).rejects.toThrow('28-byte hash');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('queries only the concrete address or credential requested', async () => {
    fetchMock.mockImplementation(async () => Response.json([]));
    await provider.getUtxos(getAddressDetails(address).address.hex);
    await provider.getUtxos({ hash: hash.toUpperCase() });
    await provider.getUtxosWithUnit(address, 'cd'.repeat(28));
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `https://kupo.test/matches/${address}?unspent`,
      `https://kupo.test/matches/${hash}/*?unspent`,
      `https://kupo.test/matches/${address}?unspent&policy_id=${'cd'.repeat(28)}`,
    ]);
  });
});
