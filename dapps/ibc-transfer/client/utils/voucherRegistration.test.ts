/* global globalThis */
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildIbcDenomHashFromFullDenom } from '@cardano-ibc/trace-registry';
import {
  incomingVoucher,
  linkedAsset,
  registrationRoute,
  sourceAssets,
} from './voucherRegistration';

const end = (channelId: string) => ({
  channelId,
  portId: 'transfer',
  clientId: 'client',
  connectionId: 'connection',
  chainId: 'chain',
});
const plan = {
  channelPair: { source: end('channel-9'), destination: end('channel-2') },
  routes: ['transfer/channel-9'],
};

test('registration uses the Cardano channel and skips escrow returns', async () => {
  assert.equal(
    await incomingVoucher(plan, 'uatom'),
    'transfer/channel-2/uatom',
  );
  assert.equal(
    await incomingVoucher(plan, 'transfer/channel-9/ada'),
    undefined,
  );
  await assert.rejects(incomingVoucher({ routes: [] }, 'uatom'), /channel/);
});

test('resolve a Cosmos balance hash before deciding whether Cardano mints', async (t) => {
  const trace = 'transfer/channel-9/ada';
  const bank = `ibc/${buildIbcDenomHashFromFullDenom(trace).toUpperCase()}`;
  const source = 'http://localhost';
  const lookup = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      denom: {
        base: 'ada',
        trace: [{ port_id: 'transfer', channel_id: 'channel-9' }],
      },
    }),
  );
  assert.equal(await incomingVoucher(plan, bank, source), undefined);
  await assert.rejects(
    incomingVoucher(plan, `ibc/${'a'.repeat(64)}`, source),
    /hash/,
  );
  lookup.mock.mockImplementationOnce(
    async () => new Response(null, { status: 404 }),
  );
  lookup.mock.mockImplementationOnce(async () =>
    Response.json({
      denom_trace: { path: 'transfer/channel-1', base_denom: 'uatom' },
    }),
  );
  const wrapped = buildIbcDenomHashFromFullDenom('transfer/channel-1/uatom');
  assert.equal(
    await incomingVoucher(plan, `ibc/${wrapped}`, source),
    'transfer/channel-2/transfer/channel-1/uatom',
  );
  lookup.mock.mockImplementationOnce(
    async () => new Response(null, { status: 503 }),
  );
  await assert.rejects(incomingVoucher(plan, bank, source), /lookup failed/);
});

test('only list supplied denominations and follow the bank pagination key', async (t) => {
  const lookup = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      supply: [
        { denom: 'stake', amount: '20' },
        { denom: 'zero', amount: '0' },
        { denom: 'unsafe\u202e', amount: '1' },
        { denom: 'ibc/invalid', amount: '1' },
        { denom: 'factory/issuer/test', amount: '500' },
      ],
      pagination: { next_key: 'abc/+' },
    }),
  );
  const result = await sourceAssets('http://localhost/', 'previous/+');
  assert.deepEqual(result, {
    denoms: ['stake', 'factory/issuer/test'],
    next: 'abc/+',
  });
  assert.equal(
    new URL(String(lookup.mock.calls[0].arguments[0])).searchParams.get(
      'pagination.key',
    ),
    'previous/+',
  );
  lookup.mock.mockImplementationOnce(
    async () => new Response(null, { status: 503 }),
  );
  await assert.rejects(sourceAssets('http://localhost'), /unavailable/);
});

test('a link needs a matching source asset before it can preselect a coin outside the list', async (t) => {
  const lookup = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ amount: { denom: 'factory/issuer/test', amount: '10' } }),
  );
  const source = 'http://localhost';
  assert.equal(await linkedAsset(source, 'ibc/INVALID'), null);
  assert.equal(lookup.mock.callCount(), 0);
  assert.equal(await linkedAsset(source, 'typo'), null);
  assert.equal(
    await linkedAsset(source, 'factory/issuer/test'),
    'factory/issuer/test',
  );
  assert.match(
    String(lookup.mock.calls[1].arguments[0]),
    /by_denom\?denom=factory%2Fissuer%2Ftest$/,
  );
  lookup.mock.mockImplementationOnce(async () =>
    Response.json({ amount: { denom: 'uatom', amount: '0' } }),
  );
  assert.equal(await linkedAsset(source, 'uatom'), null);
  lookup.mock.mockImplementationOnce(
    async () => new Response(null, { status: 404 }),
  );
  assert.equal(await linkedAsset(source, 'uatom'), null);
});

test('registration derives the trace from a unique route and rejects a stale linked channel', async () => {
  const route = {
    ...plan,
    foundRoute: true,
    mode: null,
    chains: [],
    tokenTrace: null,
  };
  const source = 'http://localhost';
  assert.deepEqual(
    await registrationRoute(route, 'uatom', source, 'channel-2'),
    {
      source: 'channel-9',
      destination: 'channel-2',
      trace: 'transfer/channel-2/uatom',
    },
  );
  await assert.rejects(
    registrationRoute(route, 'uatom', source, 'channel-7'),
    /channel has changed/,
  );
  await assert.rejects(
    registrationRoute({ ...route, foundRoute: false }, 'uatom', source),
    /unique/,
  );
  assert.equal(
    (await registrationRoute(route, 'transfer/channel-9/ada', source)).trace,
    undefined,
  );
});
