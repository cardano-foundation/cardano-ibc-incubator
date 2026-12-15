import * as cbor from 'cbor';
import { YaciRestHistoryChangedError } from '../../shared/helpers/yaci-rest';
import { restBlockFixture } from '../../test-config/rest-block';
import { restProvider } from '../../test-config/rest-provider';
import { YaciHistoryService } from '../services/yaci-history.service';

function setup() {
  const block = restBlockFixture();
  const { request, state } = restProvider([block]);
  const policyId = block.unit.slice(0, 56);
  const deployment = {
    hostStateNFT: { policyId },
    validators: { mintClientStt: { scriptHash: policyId } },
  };
  const service = new YaciHistoryService(
    {
      get: (key: string) => (key === 'yaciStoreEndpoint' ? 'https://yaci.example' : deployment),
      getOrThrow: () => deployment,
    } as never,
    { generateTokenName: () => block.unit.slice(56) } as never,
    {} as never,
  );
  return { block, request, state, service };
}

describe('Yaci event reads', () => {
  afterEach(() => jest.restoreAllMocks());

  it('downloads one block per poll and sees a replacement at the same height', async () => {
    const { block, request, state, service } = setup();
    const downloads = () => request.mock.calls.filter(([url]) => String(url).endsWith('/cbor'));
    const first = await service.findBlockEventData(100);
    expect(downloads()).toHaveLength(1);
    expect(first.utxos.map((u) => u.txHash)).toEqual([block.hashes[0]]);
    expect(first.clientUtxos).toEqual(first.utxos);

    const replacement = restBlockFixture(100, undefined, [1], 2);
    state.blocks[0] = replacement;
    const second = await service.findBlockEventData(100);
    expect(downloads()).toHaveLength(2);
    expect(second.clientUtxos.map((u) => u.txHash)).toEqual([replacement.hashes[0]]);
  });

  it.each([0, 1])('only reports pool retirement from a valid transaction (index %i)', async (index) => {
    const { block, service } = setup();
    const raw = cbor.decode(block.bytes);
    // Body field 4 contains certificates. The fixture marks transaction 1 invalid.
    raw[1][index].set(4, [[4, Buffer.alloc(28, 1), 12]]);
    block.bytes = cbor.encode(raw);
    await expect(service.findBlockEventData(100)).resolves.toMatchObject({
      hasPoolRetirement: index === 0,
      hasPoolRegistration: false,
    });
  });

  it('rejects a change in the canonical block during the read', async () => {
    const { request, service } = setup();
    const old = restBlockFixture(100, undefined, [1], 2);
    request.mockResolvedValueOnce(new Response(JSON.stringify(old.metadata)));
    await expect(service.findBlockEventData(100)).rejects.toBeInstanceOf(YaciRestHistoryChangedError);
  });
});
