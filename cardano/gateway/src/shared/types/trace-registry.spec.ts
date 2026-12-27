import * as Lucid from '@lucid-evolution/lucid';
import { decodeTraceRegistryDatum, encodeTraceRegistryDatum, encodeTraceRegistryRedeemer } from './trace-registry';

describe('registration set codecs', () => {
  const buckets = Array.from({ length: 16 }, (_, i) => ({
    bucket_index: BigInt(i),
    active_shard_name: i.toString(16).padStart(2, '0'),
  }));

  it('round-trips the immutable directory and a single root', () => {
    for (const datum of [{ Directory: { buckets } }, { Registered: { root: 'ab'.repeat(32) } }]) {
      expect(decodeTraceRegistryDatum(encodeTraceRegistryDatum(datum, Lucid), Lucid)).toEqual(datum);
    }
  });

  it('rejects legacy entry lists, duplicate identifiers and malformed roots', () => {
    const legacy = Lucid.Data.to(new Lucid.Constr(0, [new Lucid.Constr(0, [0n, []])]));
    expect(() => decodeTraceRegistryDatum(legacy, Lucid)).toThrow();
    const duplicate = [...buckets.slice(0, 15), { ...buckets[15], active_shard_name: '01' }];
    for (const datum of [{ Directory: { buckets: duplicate } }, { Registered: { root: 'ab' } }]) {
      expect(() => decodeTraceRegistryDatum(encodeTraceRegistryDatum(datum, Lucid), Lucid)).toThrow();
    }
  });

  it('encodes the denomination in the redeemer with the compact absence proof', () => {
    const insert = {
      voucher_hash: 'ab'.repeat(28),
      full_denom: 'transfer/channel-0/uatom',
      emptyLevels: 62n,
      siblings: ['', 'cd'.repeat(32)],
    };
    const encoded = encodeTraceRegistryRedeemer(insert, Lucid);
    expect(Lucid.Data.from(encoded)).toEqual(
      new Lucid.Constr(0, [insert.voucher_hash, Lucid.fromText(insert.full_denom), 62n, insert.siblings]),
    );
  });
});
