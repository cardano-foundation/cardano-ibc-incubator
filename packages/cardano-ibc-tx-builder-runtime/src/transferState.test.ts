import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import * as Lucid from '@lucid-evolution/lucid';
import { packetLaneTokenName } from '@cardano-ibc/tx-builder/dist/packet-lanes';
import { createTransferState } from './transferState';
import { validateRegistrationTrace } from './voucherBuilder';
import { createTxBuilderRuntime } from './index';
import { normalizeBridgeManifestConfig } from './bridgeManifest';
import { LucidIbcAdapter } from './lucidIbcAdapter';
import { encodeChannelDatum, initialChannelUpgradeState } from './channelDatum';

const manifest = JSON.parse(readFileSync(join(__dirname,
  '../../../manifests/preview/cardano-preview-bridge-manifest.json'), 'utf8'));
manifest.migration.profile = 'cardano-ibc-forwarding-v1';
const { packet_state: packet, validators } = manifest;
const { Data, fromText, Constr } = Lucid;
const transfer = fromText('transfer');
const channelId = 'channel-3';
const channel = fromText(channelId);
const record = (...fields: Lucid.Data[]) => new Constr(0, fields);
const hash = 'ab'.repeat(32);

function runtime(read: (pattern: string) => unknown) {
  return createTxBuilderRuntime({
    bridgeManifestUrl: 'https://static.test/manifest',
    kupmiosUrl: 'https://kupo.test,https://ogmios.test',
    kupmiosHeaders: { kupoHeader: { 'dmtr-api-key': 'private' } },
    fetchImpl: async (input, options) => {
      if (input === 'https://static.test/manifest') return Response.json(manifest);
      const url = new URL(String(input));
      assert.equal(url.origin, 'https://kupo.test');
      assert.equal(new Headers(options?.headers).get('dmtr-api-key'), 'private');
      assert.ok(url.searchParams.has('unspent'));
      assert.ok(url.searchParams.has('resolve_hashes'));
      return Response.json(read(url.pathname.slice('/matches/'.length)));
    },
  });
}

function row(address: string, datum: string, unit?: string) {
  return {
    transaction_id: hash, output_index: 1, address, datum, datum_type: 'inline',
    spent_at: null, value: { assets: unit ? { [unit]: '1' } : {} },
  };
}

test('live channel discovery and ordered backlog use authenticated Kupo outputs only', async () => {
  const policyId = validators.mint_channel_stt.script_hash;
  const name = LucidIbcAdapter.channelTokenName({
    policyId: manifest.host_state_nft.policy_id, name: manifest.host_state_nft.token_name,
  }, 3n);
  const height = { revisionNumber: 0n, revisionHeight: 0n };
  const encode = (ordering: 'Ordered' | 'Unordered') => encodeChannelDatum({
    token: { policyId, name }, port: transfer,
    state: {
      channel: {
        state: 'Open', ordering, counterparty: { channel_id: fromText('channel-9'), port_id: transfer },
        connection_hops: [fromText('connection-1')], version: fromText('ics20-1'), upgrade_sequence: 0n,
      },
      next_sequence_send: 7n, next_sequence_recv: 1n, next_sequence_ack: 1n,
      packet_commitment: new Map(), packet_receipt: new Map(), packet_acknowledgement: new Map(),
      minimum_receive_proof_height: height, maximum_receive_proof_height: height, upgrade: initialChannelUpgradeState(),
    },
  }, Lucid);
  const address = validators.spend_channel.address;
  const end = row(address, await encode('Ordered'), policyId + '.' + name);
  const count = packet.lane_count;
  const lanes = Array.from({ length: count }, (_, i) => row(packet.guard.address,
    Data.to(record(transfer, channel, BigInt(i), BigInt(count), 0n, '00'.repeat(32),
      new Map(i === 0 ? [[4n, 'aa'], [2n, 'bb']] : []), [], new Map(), record(0n, 0n), record(0n, 0n), new Map())),
    packet.state.script_hash + '.' + packetLaneTokenName('transfer', channelId, i, count)));
  const { deployment } = normalizeBridgeManifestConfig(manifest);
  const [connPolicy, connName] = LucidIbcAdapter.connectionTokenUnit(deployment, 1n);
  const clientUnit = LucidIbcAdapter.clientTokenUnit(deployment, 4n);
  const clientToken = record(clientUnit.slice(0, 56), clientUnit.slice(56));
  const connection = row(validators.spend_connection.address, Data.to(record(
    record(fromText('07-tendermint-4'), [], new Constr(3, []),
      record(fromText('cardano-5'), fromText('connection-7'), record(fromText('ibc'))), 0n),
    record(connPolicy, connName),
  )), connPolicy + '.' + connName);
  const clientState = record(fromText('chain-a'), record(1n, 3n), 10n, 20n, 1n,
    record(0n, 0n), record(0n, 1n), [], []);
  const client = row(validators.spend_client.address, Data.to(record(
    record(clientState, new Map(), new Map(), new Map()), clientToken, '00'.repeat(32),
  )), clientUnit);
  const clients = [client];
  const reader = runtime((pattern) => {
    if (pattern === address) return [end, row(address, 'd87980')];
    if (pattern === validators.spend_connection.address) return [connection];
    if (pattern === validators.spend_client.address) return clients;
    return lanes;
  });
  assert.deepEqual(await reader.channelEnds(), [{
    channel_id: channelId, port_id: 'transfer', state: 'Open',
    counterparty: { channel_id: 'channel-9', port_id: 'transfer' },
    connection_hops: ['connection-1'],
    route: {
      deployment_id: manifest.deployment_id,
      client_id: '07-tendermint-4',
      counterparty_chain_id: 'chain-a',
      counterparty_connection_id: 'connection-7',
      counterparty_client_id: 'cardano-5',
    },
  }]);
  for (const failedAddress of [validators.spend_connection.address, validators.spend_client.address]) {
    const offline = runtime((pattern) => {
      if (pattern === failedAddress) throw new Error('Kupo offline');
      if (pattern === address) return [end];
      return [connection];
    });
    await assert.rejects(offline.channelEnds(), /Kupo offline/);
  }
  clients.push(client);
  assert.equal((await reader.channelEnds())[0].route, undefined);
  clients.pop();
  client.datum = Data.to(record(
    record(clientState, new Map(), new Map(), new Map()), record(connPolicy, connName), '00'.repeat(32),
  ));
  assert.equal((await reader.channelEnds())[0].route, undefined);
  assert.deepEqual(await reader.orderedChannelCommitments(channelId, 'transfer'), [2n, 4n]);
  lanes.pop();
  await assert.rejects(reader.orderedChannelCommitments(channelId, 'transfer'), /packet lane/);
  end.datum = await encode('Unordered');
  assert.deepEqual(await reader.orderedChannelCommitments(channelId, 'transfer'), []);
  await assert.rejects(runtime(() => [end, end]).channelEnds(), /duplicate/);
  await assert.rejects(runtime(() => null).channelEnds(), /Invalid Kupo/);
});

test('a live intent is tied to the guard, channel, out-ref and owner', async () => {
  const input = row(packet.guard.address, Data.to(record(transfer, channel, '11'.repeat(28), record(), 123n)));
  const ref = { channel: channelId, hash, outputIndex: 1 };
  const rows = [input];
  const reader = runtime((pattern) => {
    assert.equal(pattern, '*@' + hash);
    return rows;
  });
  assert.ok(await reader.isIntentFunded(ref));
  assert.equal(await reader.isIntentFunded({ ...ref, channel: 'channel-2' }), false);
  assert.equal(await reader.isIntentFunded({ ...ref, outputIndex: 0 }), false);
  const wrongOwner = Lucid.credentialToAddress('Preview', { type: 'Key', hash: '22'.repeat(28) });
  await assert.rejects(reader.buildIntentCancellation(ref, wrongOwner), { status: 403 });
  rows.push({ ...input, output_index: 2 });
  await assert.rejects(reader.isIntentFunded({ channel: channelId, hash }), /Multiple intents/);
  rows.shift();
  await assert.rejects(reader.buildIntentCancellation(ref, wrongOwner), { status: 409 });
});

test('cold registration reads just reference token names for the selected bucket', async () => {
  const address = validators.voucher_metadata.address;
  const policy = validators.mint_voucher.script_hash;
  const a = 'ab'.repeat(28);
  const b = 'bc'.repeat(28);
  let requests = 0;
  const state = createTransferState(manifest, 'https://kupo.test', undefined, async (input) => {
    requests++;
    const url = new URL(String(input));
    assert.equal(url.pathname, '/matches/' + address);
    assert.equal(url.searchParams.get('policy_id'), policy);
    assert.ok(url.searchParams.has('unspent'));
    assert.ok(!url.searchParams.has('resolve_hashes'));
    return Response.json([
      row(address, '', policy + '.000643b0' + a),
      row(address, '', policy + '.000643b0' + b),
      row(address, '', policy + '.0014df10' + a),
    ]);
  });
  assert.deepEqual(await state.registrationHashes(10), [a]);
  assert.equal(requests, 1);
});

test('registration requires a full Cardano transfer trace with a valid base denomination', () => {
  validateRegistrationTrace('transfer/channel-7/transfer/channel-2/uatom');
  for (const invalid of [
    'uatom', 'transfer/channel-01/uatom', 'transfer/channel-1/', 'other/channel-1/uatom',
    'transfer/channel-1/uatom ', 'transfer/channel-1/\ud800', 'transfer/channel-1/' + 'a'.repeat(240),
  ]) assert.throws(() => validateRegistrationTrace(invalid));
});
