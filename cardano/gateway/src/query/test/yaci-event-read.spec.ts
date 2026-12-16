import * as cbor from 'cbor';
import { YaciRestHistoryChangedError } from '../../shared/helpers/yaci-rest';
import { restBlockFixture } from '../../test-config/rest-block';
import { restProvider } from '../../test-config/rest-provider';
import { YaciHistoryService } from '../services/yaci-history.service';

function blockWithoutOutputs() {
  return restBlockFixture(100, undefined, [1], 1, undefined, true);
}

function setup(block = restBlockFixture()) {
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
  const downloads = () => request.mock.calls.filter(([url]) => String(url).endsWith('/cbor'));
  return { block, request, state, service, downloads, deployment };
}

describe('Yaci event reads', () => {
  afterEach(() => jest.restoreAllMocks());

  it('checks the canonical hash twice but skips the download when a block had no events', async () => {
    const { request, service, downloads } = setup(blockWithoutOutputs());
    const first = await service.findBlockEventData(100);
    expect(downloads()).toHaveLength(1);

    request.mockClear();
    await expect(service.findBlockEventData(100)).resolves.toEqual(first);
    expect(request).toHaveBeenCalledTimes(2);
    expect(downloads()).toHaveLength(0);
  });

  it('detects a rollback during a cache hit and reads the replacement at the same height', async () => {
    const { block, request, state, service, downloads } = setup(blockWithoutOutputs());
    await service.findBlockEventData(100);
    const replacement = restBlockFixture(100, undefined, [1], 2);
    state.blocks[0] = replacement;
    request.mockResolvedValueOnce(new Response(JSON.stringify(block.metadata)));
    await expect(service.findBlockEventData(100)).rejects.toBeInstanceOf(YaciRestHistoryChangedError);
    expect(downloads()).toHaveLength(1);

    const events = await service.findBlockEventData(100);
    expect(events.clientUtxos.map((u) => u.txHash)).toEqual([replacement.hashes[0]]);
    expect(downloads()).toHaveLength(2);
  });

  it('retries a failed download instead of caching an empty result', async () => {
    const { block, service, downloads } = setup(blockWithoutOutputs());
    const bytes = block.bytes;
    block.bytes = bytes.subarray(0, 10);
    await expect(service.findBlockEventData(100)).rejects.toThrow();
    block.bytes = bytes;
    await expect(service.findBlockEventData(100)).resolves.toMatchObject({ utxos: [] });
    expect(downloads()).toHaveLength(2);
  });

  it('rechecks a block when the deployment starts matching its outputs', async () => {
    const { block, service, deployment } = setup();
    deployment.hostStateNFT.policyId = 'aa'.repeat(28);
    deployment.validators.mintClientStt.scriptHash = deployment.hostStateNFT.policyId;
    await expect(service.findBlockEventData(100)).resolves.toMatchObject({ utxos: [] });
    deployment.validators.mintClientStt.scriptHash = block.unit.slice(0, 56);
    const events = await service.findBlockEventData(100);
    expect(events.clientUtxos.map((u) => u.txHash)).toEqual([block.hashes[0]]);
  });

  it('downloads blocks with protocol outputs on every poll', async () => {
    const { block, downloads, service } = setup();
    const first = await service.findBlockEventData(100);
    expect(downloads()).toHaveLength(1);
    expect(first.utxos.map((u) => u.txHash)).toEqual([block.hashes[0]]);
    expect(first.clientUtxos).toEqual(first.utxos);

    await expect(service.findBlockEventData(100)).resolves.toEqual(first);
    expect(downloads()).toHaveLength(2);
  });

  it.each([0, 1])('only reports pool retirement from a valid transaction (index %i)', async (index) => {
    const { block, service, downloads } = setup(blockWithoutOutputs());
    const raw = cbor.decode(block.bytes);
    // Body field 4 contains certificates. The fixture marks transaction 1 invalid.
    raw[1][index].set(4, [[4, Buffer.alloc(28, 1), 12]]);
    block.bytes = cbor.encode(raw);
    const first = await service.findBlockEventData(100);
    expect(first).toMatchObject({
      hasPoolRetirement: index === 0,
      hasPoolRegistration: false,
    });
    await expect(service.findBlockEventData(100)).resolves.toEqual(first);
    expect(downloads()).toHaveLength(index === 0 ? 2 : 1);
  });

  it('rejects a change in the canonical block during the read', async () => {
    const { request, service } = setup();
    const old = restBlockFixture(100, undefined, [1], 2);
    request.mockResolvedValueOnce(new Response(JSON.stringify(old.metadata)));
    await expect(service.findBlockEventData(100)).rejects.toBeInstanceOf(YaciRestHistoryChangedError);
  });
});
