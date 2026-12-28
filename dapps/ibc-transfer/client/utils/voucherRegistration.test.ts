/* global globalThis */
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildIbcDenomHashFromFullDenom } from '@cardano-ibc/trace-registry';
import { incomingVoucher } from './voucherRegistration';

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
