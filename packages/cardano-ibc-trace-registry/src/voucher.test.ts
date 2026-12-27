import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as RealLucid from '@lucid-evolution/lucid';
import {
  assertUniqueTraceRegistryEntries,
  buildIbcDenomHashFromFullDenom,
  buildVoucherAssetId,
  buildVoucherCip68Metadata,
  buildVoucherDenomHashFromFullDenom,
  buildVoucherReferenceTokenNameFromDenomHash,
  buildVoucherUserTokenNameFromDenomHash,
  CIP67_FT_LABEL_HEX,
  CIP67_REFERENCE_NFT_LABEL_HEX,
  createTraceRegistryClient,
  decodeVerifiedVoucherCip68MetadataDatum,
  decodeVoucherCip68MetadataDatum,
  deriveVoucherCanonicalLabel,
  deriveVoucherPresentation,
  encodeVoucherCip68MetadataDatum,
  expectVoucherAssetName,
  LABELED_VOUCHER_TOKEN_NAME_HEX_LENGTH,
  parseVoucherAssetName,
  splitFullDenomTrace,
  VOUCHER_DENOM_HASH_HEX_LENGTH,
  type LucidDataModule,
} from './index';

const lucid = RealLucid as unknown as LucidDataModule;

describe('voucher asset naming', () => {
  it('does not resolve reference NFTs or assets from another policy as user vouchers', async () => {
    const policy = 'ab'.repeat(28);
    const hash = buildVoucherDenomHashFromFullDenom('transfer/channel-0/uatom');
    const client = createTraceRegistryClient({
      bridgeManifestUrl: 'https://example.test/manifest',
      kupmiosUrl: 'https://example.test/kupo,https://example.test/ogmios',
      fetchImpl: async () => new Response(JSON.stringify({
        validators: { mint_voucher: { script_hash: policy } },
      })),
    });
    const reference = policy + buildVoucherReferenceTokenNameFromDenomHash(hash);
    const foreign = 'cd'.repeat(28) + buildVoucherUserTokenNameFromDenomHash(hash);
    const traces = await Promise.all([
      client.lookupCardanoAssetDenomTrace(reference),
      client.lookupCardanoAssetDenomTrace(foreign),
    ]);
    assert.deepEqual(traces.map((trace) => trace.kind), ['native', 'native']);
    assert.deepEqual(traces.map((trace) => trace.assetId), [reference, foreign]);
  });

  it('derives CIP-67 user and reference asset names from a full denom trace', () => {
    const fullDenom = 'transfer/channel-0/transfer/channel-22/uosmo';
    const denomHash = buildVoucherDenomHashFromFullDenom(fullDenom);
    const userTokenName = buildVoucherUserTokenNameFromDenomHash(denomHash);
    const referenceTokenName =
      buildVoucherReferenceTokenNameFromDenomHash(denomHash);

    assert.match(denomHash, /^[0-9a-f]{56}$/);
    assert.equal(denomHash.length, VOUCHER_DENOM_HASH_HEX_LENGTH);
    assert.equal(userTokenName, `${CIP67_FT_LABEL_HEX}${denomHash}`);
    assert.equal(
      referenceTokenName,
      `${CIP67_REFERENCE_NFT_LABEL_HEX}${denomHash}`,
    );
    assert.equal(userTokenName.length, LABELED_VOUCHER_TOKEN_NAME_HEX_LENGTH);
    assert.deepEqual(parseVoucherAssetName(userTokenName), {
      kind: 'ft',
      voucherDenomHash: denomHash,
    });
    assert.deepEqual(expectVoucherAssetName(referenceTokenName), {
      kind: 'reference_nft',
      voucherDenomHash: denomHash,
    });
    assert.equal(
      buildVoucherAssetId('AA'.repeat(28), userTokenName.toUpperCase()),
      `${'aa'.repeat(28)}${userTokenName}`,
    );
  });
});

describe('voucher CIP-68 metadata', () => {
  it('uses the ordered Plutus maps required by the on-chain metadata datum', () => {
    const fullDenom = 'transfer/channel-0/utest';
    const params = {
      ...splitFullDenomTrace(fullDenom), fullDenom,
      voucherTokenName: buildVoucherUserTokenNameFromDenomHash(buildVoucherDenomHashFromFullDenom(fullDenom)),
      voucherPolicyId: 'ab'.repeat(28),
      ibcDenomHash: buildIbcDenomHashFromFullDenom(fullDenom),
    };
    const encoded = encodeVoucherCip68MetadataDatum(
      buildVoucherCip68Metadata(params), lucid,
    );
    const datum = RealLucid.Data.from(encoded) as RealLucid.Constr<RealLucid.Data>;
    const keys = (value: unknown) => [...(value as Map<string, unknown>).keys()]
      .map(key => Buffer.from(key, 'hex').toString('utf8'));
    // voucher_metadata.build_datum defines these Plutus map entry orders.
    assert.deepEqual(keys(datum.fields[0]), ['description', 'name', 'ticker']);
    assert.deepEqual(keys(datum.fields[2]), [
      'baseDenom', 'fullDenom', 'ibcDenomHash', 'path', 'traceVersion', 'voucherPolicyId', 'voucherTokenName',
    ]);
  });

  it('compares ordered Plutus data independently of CBOR framing', () => {
    const fullDenom = 'transfer/channel-0/uatom';
    const params = {
      ...splitFullDenomTrace(fullDenom), fullDenom,
      voucherTokenName: buildVoucherUserTokenNameFromDenomHash(buildVoucherDenomHashFromFullDenom(fullDenom)),
      voucherPolicyId: 'ab'.repeat(28),
      ibcDenomHash: buildIbcDenomHashFromFullDenom(fullDenom),
    };
    const expected = buildVoucherCip68Metadata(params);
    const encoded = encodeVoucherCip68MetadataDatum(expected, lucid);
    // Use a definite-length list for the same three constructor fields.
    assert.match(encoded, /^d8799f.*ff$/);
    const definite = 'd87983' + encoded.slice(6, -2);
    const verify = (datum: string) => decodeVerifiedVoucherCip68MetadataDatum(datum, params, lucid);
    assert.deepEqual(verify(definite), expected);
    assert.deepEqual(verify(encoded.replace('ff01bf', 'ff1801bf')), expected);

    // The two last display fields have the same value. Preserve their order
    // and multiplicity even though JS Map would discard a duplicate key.
    const name = '446e616d65457561746f6d';
    const ticker = '467469636b6572457561746f6d';
    for (const invalid of [
      encoded.replace(name + ticker, ticker + name),
      encoded.replace(name, name + name),
      encoded.replace(ticker, ''),
      encoded.replace('ff01bf', 'ff02bf'),
      encodeVoucherCip68MetadataDatum({ ...expected, decimals: 6 }, lucid),
      'd87984' + encoded.slice(6, -2) + '01',
    ]) {
      assert.throws(() => verify(invalid), /does not match the canonical voucher metadata/);
    }
  });

  it('encodes, decodes, and verifies canonical voucher metadata', () => {
    const fullDenom = 'transfer/channel-0/uosmo';
    const trace = splitFullDenomTrace(fullDenom);
    const params = {
      ...trace,
      fullDenom,
      voucherTokenName: buildVoucherUserTokenNameFromDenomHash(
        buildVoucherDenomHashFromFullDenom(fullDenom),
      ),
      voucherPolicyId: 'ab'.repeat(28),
      ibcDenomHash: buildIbcDenomHashFromFullDenom(fullDenom),
    };
    const metadata = {
      ...buildVoucherCip68Metadata(params),
      decimals: 6,
      url: 'https://example.test/uosmo',
      logo: 'ipfs://voucher-logo',
    };
    const encoded = encodeVoucherCip68MetadataDatum(metadata, lucid);

    assert.deepEqual(
      decodeVoucherCip68MetadataDatum(encoded, lucid),
      metadata,
    );
    assert.deepEqual(
      decodeVerifiedVoucherCip68MetadataDatum(
        encodeVoucherCip68MetadataDatum(
          buildVoucherCip68Metadata(params),
          lucid,
        ),
        params,
        lucid,
      ),
      buildVoucherCip68Metadata(params),
    );
    assert.throws(
      () =>
        decodeVerifiedVoucherCip68MetadataDatum(
          encoded,
          { ...params, baseDenom: 'uatom' },
          lucid,
        ),
      /does not match the canonical voucher metadata/,
    );
  });
});

describe('denom trace presentation', () => {
  for (const [fullDenom, baseDenom, symbol] of [
    ['transfer/channel-7/uatom', 'uatom', 'uatom'],
    ['transfer/channel-3/gamm/pool/1', 'gamm/pool/1', '1'],
    ['transfer/channel-8/factory/osmo1abcd/mytoken', 'factory/osmo1abcd/mytoken', 'mytoken'],
  ]) {
    it(`uses the full trace and final token segment for ${baseDenom}`, () => {
      assert.deepEqual(deriveVoucherPresentation(fullDenom, baseDenom), {
        displayName: fullDenom,
        displaySymbol: symbol,
        displayDescription: `IBC voucher for ${fullDenom}`,
      });
    });
  }

  it('matches the contract for channel-like segments and non-space whitespace', () => {
    assert.deepEqual(splitFullDenomTrace(' transfer/channel-0/factory/channel-01/asset '), {
      path: 'transfer/channel-0',
      baseDenom: 'factory/channel-01/asset',
    });
    assert.deepEqual(splitFullDenomTrace('transfer/channel-12/asset\t'), {
      path: 'transfer/channel-12',
      baseDenom: 'asset\t',
    });
    assert.equal(deriveVoucherCanonicalLabel(' asset\t '), 'asset\t');
  });

  it('splits IBC paths without treating base-denom slashes as route hops', () => {
    assert.deepEqual(
      splitFullDenomTrace('transfer/channel-0/transfer/channel-22/uosmo'),
      {
        path: 'transfer/channel-0/transfer/channel-22',
        baseDenom: 'uosmo',
      },
    );
    assert.deepEqual(splitFullDenomTrace('factory/osmo1contract/ufoo'), {
      path: '',
      baseDenom: 'factory/osmo1contract/ufoo',
    });
    assert.equal(deriveVoucherCanonicalLabel('factory/osmo1contract/ufoo'), 'ufoo');
    assert.deepEqual(
      deriveVoucherPresentation(
        'transfer/channel-0/factory/osmo1contract/ufoo',
        'factory/osmo1contract/ufoo',
      ),
      {
        displayName: 'transfer/channel-0/factory/osmo1contract/ufoo',
        displaySymbol: 'ufoo',
        displayDescription:
          'IBC voucher for transfer/channel-0/factory/osmo1contract/ufoo',
      },
    );
  });
});

describe('trace registry duplicate detection', () => {
  it('rejects duplicate voucher hashes regardless of casing', () => {
    const voucherHash = 'a'.repeat(56);
    assert.throws(
      () =>
        assertUniqueTraceRegistryEntries([
          { voucher_hash: voucherHash, full_denom: 'transfer/channel-0/uosmo' },
          {
            voucher_hash: voucherHash.toUpperCase(),
            full_denom: 'transfer/channel-7/uosmo',
          },
        ]),
      /Duplicate trace-registry entries detected/,
    );
  });
});
