/* global globalThis */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  CARDANO_BRIDGE_MANIFEST_URL,
  CARDANO_CHAIN_ID,
  CARDANO_IBC_CHAIN_ID,
  CARDANO_NETWORK,
} from '@/configs/runtime';
import { fetchCardanoResource } from '@/services/validatedBridgeManifestFetch';

test('a mounted manifest needs no Gateway and must match the configured network', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dapp-manifest-'));
  const file = join(dir, 'bridge-manifest.json');
  const previous = process.env.IBC_TRANSFER_CARDANO_BRIDGE_MANIFEST_FILE;
  process.env.IBC_TRANSFER_CARDANO_BRIDGE_MANIFEST_FILE = file;
  t.after(async () => {
    if (previous === undefined)
      delete process.env.IBC_TRANSFER_CARDANO_BRIDGE_MANIFEST_FILE;
    else process.env.IBC_TRANSFER_CARDANO_BRIDGE_MANIFEST_FILE = previous;
    await rm(dir, { recursive: true });
  });
  const network = t.mock.method(globalThis, 'fetch', () => {
    throw new Error('Unexpected outbound request');
  });
  const cardano = {
    network_magic: CARDANO_CHAIN_ID,
    network: CARDANO_NETWORK,
    chain_id: CARDANO_IBC_CHAIN_ID,
  };
  await writeFile(file, JSON.stringify({ cardano }));
  const response = await fetchCardanoResource(CARDANO_BRIDGE_MANIFEST_URL);
  assert.deepEqual(await response.json(), { cardano });
  await writeFile(
    file,
    JSON.stringify({ cardano: { ...cardano, network_magic: 'wrong' } }),
  );
  await assert.rejects(
    fetchCardanoResource(CARDANO_BRIDGE_MANIFEST_URL),
    /configured for/,
  );
  assert.equal(network.mock.callCount(), 0);
});
