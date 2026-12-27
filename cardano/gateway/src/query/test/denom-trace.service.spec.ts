import * as Lucid from '@lucid-evolution/lucid';
import { ConfigService } from '@nestjs/config';
import { fetchKupoPolicyOutputs } from '../../shared/modules/lucid/lucid.provider';
import {
  buildIbcDenomHashFromFullDenom,
  buildVoucherCip68Metadata,
  buildVoucherDenomHashFromFullDenom as hash,
  buildVoucherUserTokenNameFromFullDenom,
  deriveVoucherReferenceAssetId,
  encodeVoucherCip68MetadataDatum,
  splitFullDenomTrace,
} from '@cardano-ibc/trace-registry';
import { ICS23MerkleTree } from '@cardano-ibc/tx-builder-runtime/ics23MerkleTree';
import { DenomTraceService } from '../services/denom-trace.service';
import { decodeTraceRegistryDatum, encodeTraceRegistryDatum } from '../../shared/types/trace-registry';

const policy = 'ab'.repeat(28);
const identifier = 'cc'.repeat(28);
const atom = 'transfer/channel-0/uatom';
const metadataAddress = Lucid.credentialToAddress('Preprod', { type: 'Script', hash: 'dc'.repeat(28) });
const tokens = Array.from({ length: 16 }, (_, i) => ({
  bucket_index: BigInt(i),
  active_shard_name: i.toString(16).padStart(2, '0'),
}));
const metadata = (fullDenom: string) => {
  const reference = deriveVoucherReferenceAssetId(policy, hash(fullDenom));
  const datum = encodeVoucherCip68MetadataDatum(
    buildVoucherCip68Metadata({
      ...splitFullDenomTrace(fullDenom),
      fullDenom,
      voucherTokenName: buildVoucherUserTokenNameFromFullDenom(fullDenom),
      voucherPolicyId: policy,
      ibcDenomHash: buildIbcDenomHashFromFullDenom(fullDenom),
    }),
    Lucid,
  );
  return {
    address: metadataAddress, assets: { [reference]: 1n }, datum,
    txHash: hash(fullDenom) + '00000000', outputIndex: 0, inlineHash: Lucid.datumToHash(datum),
    async loadDatum() { return this.datum; },
  };
};

function fixture() {
  const config = {
    validators: { mintVoucher: { scriptHash: policy }, voucherMetadata: { address: metadataAddress } },
    traceRegistry: { address: 'registry', shardPolicyId: identifier, directory: { policyId: identifier, name: 'aa' } },
  };
  const tree = new ICS23MerkleTree();
  const thread = jest.fn(async (unit: string) => ({
    assets: { [unit]: 1n },
    address: 'registry',
    datum: encodeTraceRegistryDatum(
      unit === identifier + 'aa' ? { Directory: { buckets: tokens } } : { Registered: { root: tree.getRoot() } },
      Lucid,
    ),
  }));
  const all = jest.fn().mockResolvedValue([]);
  const exact = jest.fn().mockResolvedValue([]);
  const service = new DenomTraceService(
    { error: jest.fn() } as never,
    { get: () => config } as never,
    {
      LucidImporter: Lucid,
      findUtxoByUnit: thread,
      findPolicyOutputs: all,
      lucid: { utxosAtWithUnit: exact },
    } as never,
  );
  return { service, tree, thread, all, exact, config };
}

describe('DenomTraceService', () => {
  afterEach(() => jest.restoreAllMocks());

  it('proves first registration in the bucket selected by the voucher hash', async () => {
    const { service, tree, thread, all } = fixture();
    const update = await service.prepareOnChainInsert(hash(atom), atom);
    if (update.kind !== 'register') throw new Error('expected registration');
    expect(thread.mock.calls.flat()).toEqual([identifier + 'aa', identifier + '0' + hash(atom)[0]]);
    expect(all).not.toHaveBeenCalled();
    tree.set(hash(atom).toUpperCase(), '01');
    expect(decodeTraceRegistryDatum(update.encodedUpdatedTraceRegistryDatum, Lucid)).toEqual({
      Registered: { root: tree.getRoot() },
    });
    expect(Lucid.Data.from(update.encodedTraceRegistryRedeemer)).toEqual(
      new Lucid.Constr(0, [hash(atom), Lucid.fromText(atom), 64n, []]),
    );
  });

  it('rebuilds a nonempty bucket from verified references and refuses an incomplete snapshot', async () => {
    const { service, tree, all } = fixture();
    let prior = '';
    for (let i = 0; hash(prior)[0] !== hash(atom)[0] || !prior; i++) prior = 'transfer/channel-0/prior-' + i;
    tree.set(hash(prior).toUpperCase(), '01');
    await expect(service.prepareOnChainInsert(hash(atom), atom)).rejects.toThrow(/registration root/);
    const existing = metadata(prior);
    const load = jest.spyOn(existing, 'loadDatum');
    all.mockResolvedValue([existing]);
    const update = await service.prepareOnChainInsert(hash(atom), atom);
    if (update.kind !== 'register') throw new Error('expected registration');
    tree.set(hash(atom).toUpperCase(), '01');
    expect(decodeTraceRegistryDatum(update.encodedUpdatedTraceRegistryDatum, Lucid)).toEqual({
      Registered: { root: tree.getRoot() },
    });
    expect(load).not.toHaveBeenCalled();
    await expect(service.prepareOnChainInsert(hash(atom), atom)).rejects.toThrow(/missing its metadata/);
  });

  it('accepts equivalent CBOR in exact lookups, the inventory and a cold rebuild of another bucket', async () => {
    const { service, tree, exact, all } = fixture();
    const equivalent = metadata(atom);
    expect(equivalent.datum.length / 2).toBe(413);
    equivalent.datum = 'd87983' + equivalent.datum.slice(6, -2);
    equivalent.inlineHash = Lucid.datumToHash(equivalent.datum);
    expect(equivalent.datum.length / 2).toBe(412);
    exact.mockResolvedValueOnce([equivalent]).mockResolvedValueOnce([equivalent]);
    expect(await service.findByHash(hash(atom))).toMatchObject({ full_denom: atom });
    expect(await service.prepareOnChainInsert(hash(atom), atom)).toMatchObject({
      kind: 'existing', traceRegistryMappingWitnessUtxos: [equivalent],
    });

    const prior = 'transfer/channel-0/token-0';
    const next = 'transfer/channel-0/token-1';
    expect(hash(next)[0]).toBe(hash(prior)[0]);
    expect(hash(next)[0]).not.toBe(hash(atom)[0]);
    const read = jest.spyOn(equivalent, 'loadDatum');
    all.mockResolvedValue([equivalent, metadata(prior)]);
    expect((await service.findAll()).traces.map((r) => r.full_denom)).toEqual([prior, atom]);
    expect(read).toHaveBeenCalledTimes(1);
    tree.set(hash(prior).toUpperCase(), '01');
    const update = await service.prepareOnChainInsert(hash(next), next);
    expect(read).toHaveBeenCalledTimes(1);
    if (update.kind !== 'register') throw new Error('expected registration');
    tree.set(hash(next).toUpperCase(), '01');
    expect(decodeTraceRegistryDatum(update.encodedUpdatedTraceRegistryDatum, Lucid)).toEqual({
      Registered: { root: tree.getRoot() },
    });
  });

  it('uses one exact NFT query for an existing voucher and never loads the directory', async () => {
    const { service, thread, exact, all } = fixture();
    const output = metadata(atom);
    exact.mockResolvedValue([output]);
    expect(await service.prepareOnChainInsert(hash(atom), atom)).toEqual({
      kind: 'existing',
      traceRegistryMappingWitnessUtxos: [output],
    });
    expect(exact).toHaveBeenCalledTimes(1);
    expect(exact).toHaveBeenCalledWith(metadataAddress, deriveVoucherReferenceAssetId(policy, hash(atom)));
    expect(await service.findByHash(buildVoucherUserTokenNameFromFullDenom(atom))).toMatchObject({
      full_denom: atom,
      hash: hash(atom),
    });
    expect(all).not.toHaveBeenCalled();
    expect(thread).not.toHaveBeenCalled();
  });

  it('propagates provider failures instead of attempting first registration', async () => {
    const { service, thread, exact, all } = fixture();
    const error = new Error('provider unavailable');
    exact.mockRejectedValue(error);
    all.mockRejectedValue(error);
    await expect(service.prepareOnChainInsert(hash(atom), atom)).rejects.toBe(error);
    await expect(service.findByHash(hash(atom))).rejects.toBe(error);
    await expect(service.findAll()).rejects.toBe(error);
    expect(thread).not.toHaveBeenCalled();
  });

  it('checks hash, byte and hop limits before spending a bucket', async () => {
    const { service, thread } = fixture();
    await expect(service.prepareOnChainInsert(hash(atom), atom + '2')).rejects.toThrow(/hash/);
    for (const invalid of ['transfer/channel-0/' + 'a'.repeat(238), 'transfer/channel-0/'.repeat(9) + 'a']) {
      await expect(service.prepareOnChainInsert(hash(invalid), invalid)).rejects.toThrow(/limit/);
    }
    expect(thread).not.toHaveBeenCalled();
  });

  it('rejects a missing registration deployment and a spoofed thread', async () => {
    const { service, config, thread } = fixture();
    thread.mockResolvedValue({ address: 'wrong', assets: {}, datum: '' });
    await expect(service.prepareOnChainInsert(hash(atom), atom)).rejects.toThrow(/thread/);
    Reflect.deleteProperty(config, 'traceRegistry');
    await expect(service.prepareOnChainInsert(hash(atom), atom)).rejects.toThrow(/config/);
  });

  it('rejects duplicate, mislabeled, mislocated and noncanonical metadata', async () => {
    const { service, exact } = fixture();
    const output = metadata(atom);
    for (const outputs of [
      [output, output],
      [{ ...output, datum: metadata(atom + '2').datum }],
      [{ ...output, address: 'other' }],
      [{ ...output, datumHash: 'hash' }],
      [{ ...output, assets: { ...output.assets, fake: 1n } }],
      [metadata(atom + '2')],
    ]) {
      exact.mockResolvedValue(outputs);
      await expect(service.findByHash(hash(atom))).rejects.toThrow();
    }
  });

  it('resolves Cosmos hashes and skips unsolicited assets sent to the metadata address', async () => {
    const { service, all } = fixture();
    all.mockResolvedValue([metadata(atom), { address: metadataAddress, assets: { lovelace: 10n }, datum: 'ff' }]);
    expect(await service.findByIbcDenomHash(buildIbcDenomHashFromFullDenom(atom).toUpperCase())).toMatchObject({
      full_denom: atom,
    });
    expect(await service.findByIbcDenomHash(hash(atom))).toBeNull();
    expect((await service.findAll()).traces).toMatchObject([{ base_denom: 'uatom' }]);
    expect(await service.findByHash(hash(atom))).toBeNull();
  });

  it.each([true, false])('bounds Kupo reads for one-item pages with bulk datums enabled=%s', async (bulk) => {
    const { service, all, tree } = fixture();
    const config = new ConfigService({ kupoEndpoint: 'https://kupo.test', kupoApiKey: '' });
    all.mockImplementation((address, id, resolve) => fetchKupoPolicyOutputs(config, address, id, resolve));

    const datums = new Map<string, string>();
    const rows = Array.from({ length: 480 }, (_, i) => {
      const denom = 'transfer/channel-0/token-' + String(i).padStart(4, '0');
      if (hash(denom)[0] === hash(atom)[0]) tree.set(hash(denom).toUpperCase(), '01');
      const output = metadata(denom);
      datums.set(output.inlineHash, output.datum);
      const unit = policy + '.' + Object.keys(output.assets)[0].slice(policy.length);
      return {
        transaction_id: output.txHash, output_index: 0, address: metadataAddress, spent_at: null,
        datum_hash: output.inlineHash, datum_type: 'inline', value: { coins: '2000000', assets: { [unit]: '1' } },
      };
    });

    let active = 0;
    let peak = 0;
    const http = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.startsWith('/datums/')) {
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => setImmediate(resolve));
        active--;
        return Response.json({ datum: datums.get(url.pathname.slice('/datums/'.length)) });
      }
      const resolve = bulk && url.searchParams.has('resolve_hashes');
      return Response.json(resolve ? rows.map((r) => ({ ...r, datum: datums.get(r.datum_hash) })) : rows);
    });

    const page = { limit: 1n, count_total: true } as never;
    const lastDenom = 'transfer/channel-0/token-0479';
    const [first, last] = await Promise.all([
      service.findAll(page),
      service.findByIbcDenomHash(buildIbcDenomHashFromFullDenom(lastDenom)),
    ]);
    expect(last?.full_denom).toBe(lastDenom);
    expect(first.traces.map((t) => t.full_denom)).toEqual(['transfer/channel-0/token-0000']);
    expect(first.pagination.total).toBe(480n);
    expect(http).toHaveBeenCalledTimes(bulk ? 1 : 481);
    expect(peak).toBe(bulk ? 0 : 16);
    expect(String(http.mock.calls[0][0])).toContain('?unspent&policy_id=' + policy + '&resolve_hashes');

    http.mockClear();
    expect(await service.findAll(page)).toEqual(first);
    expect(http).toHaveBeenCalledTimes(1);
    expect(String(http.mock.calls[0][0])).not.toContain('resolve_hashes');

    // Only the policy inventory is backed by HTTP here. The exact NFT,
    // directory and bucket lookups use the same fixture as the proof tests.
    http.mockClear();
    expect((await service.prepareOnChainInsert(hash(atom), atom)).kind).toBe('register');
    expect(http).toHaveBeenCalledTimes(1);
    expect(String(http.mock.calls[0][0])).not.toContain('resolve_hashes');
  });

  it('reconciles a rollback with the same count and never serves stale or partially verified results', async () => {
    const { service, all } = fixture();
    const stable = metadata(atom);
    const load = jest.spyOn(stable, 'loadDatum');
    const retired = metadata(atom + '2');
    const replacement = metadata(atom + '3');
    all.mockResolvedValue([stable, retired]);
    expect((await service.findAll()).traces).toHaveLength(2);
    all.mockRejectedValueOnce(new Error('Kupo offline'));
    await expect(service.findAll()).rejects.toThrow('Kupo offline');

    all.mockResolvedValue([stable, { ...replacement, loadDatum: async () => retired.datum }]);
    await expect(service.findAll()).rejects.toThrow(/does not match/);
    all.mockResolvedValue([stable, replacement]);
    expect((await service.findAll()).traces.map((t) => t.full_denom)).toEqual([atom, atom + '3']);
    expect(await service.findByIbcDenomHash(buildIbcDenomHashFromFullDenom(atom + '2'))).toBeNull();
    expect(load).toHaveBeenCalledTimes(1);

    // Reissuing the same reference at a different out-ref must revalidate it.
    all.mockResolvedValue([{ ...stable, outputIndex: 1, loadDatum: async () => retired.datum }]);
    await expect(service.findAll()).rejects.toThrow(/does not match/);
    all.mockResolvedValue([stable, stable]);
    await expect(service.findAll()).rejects.toThrow(/Duplicate/);
    all.mockResolvedValue([]);
    expect((await service.findAll()).traces).toHaveLength(0);
    all.mockResolvedValue([stable]);
    expect((await service.findAll()).traces).toHaveLength(1);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('orders references by full denomination and preserves pagination across pages', async () => {
    const { service, all, exact } = fixture();
    const denoms = Array.from({ length: 101 }, (_, i) => 'transfer/channel-' + String(i).padStart(3, '0') + '/uatom');
    all.mockResolvedValue(denoms.map(metadata).reverse());
    const first = await service.findAll({ limit: 100n, count_total: true } as never);
    const last = await service.findAll({ key: first.pagination.next_key } as never);
    expect([...first.traces, ...last.traces].map((t) => t.full_denom)).toEqual(denoms);
    expect(first.pagination.total).toBe(101n);
    expect(last.pagination.next_key).toHaveLength(0);
    expect(exact).not.toHaveBeenCalled();
  });
});
