/* global globalThis */
// eslint-disable-next-line import/no-extraneous-dependencies -- IndexedDB for Node tests.
import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createStore, del, set } from 'idb-keyval';
import {
  clearResumableTransfer,
  persistResumableTransfer,
  readResumableTransfer,
  type ResumableTransferRecord,
} from './resumableTransfer';

const record: ResumableTransferRecord = {
  version: 1,
  sourceTxHash: 'ab'.repeat(32),
  sourceChainId: 'cardano-devnet',
  destinationChainId: 'v8-classic-1',
  createdAt: '2026-01-01T00:00:00.000Z',
};

const quotaExceeded = () => {
  throw new DOMException('Storage is full', 'QuotaExceededError');
};

const browserLocation = { href: '', search: '' };

const withBrowser = async (
  storage: Partial<Storage>,
  run: () => void | Promise<void>,
) => {
  const original = (globalThis as any).window;
  browserLocation.href = 'https://transfer.example/transfer';
  browserLocation.search = '';
  (globalThis as any).window = {
    localStorage: storage,
    location: browserLocation,
    history: {
      replaceState: (_state: unknown, _unused: string, url: string) => {
        browserLocation.href = url;
        browserLocation.search = new URL(url).search;
      },
    },
  };
  try {
    await run();
  } finally {
    (globalThis as any).window = original;
  }
};

test('persisting a transfer survives full storage and still writes the URL', async () => {
  await withBrowser(
    { setItem: quotaExceeded, getItem: () => null },
    async () => {
      assert.deepEqual(await persistResumableTransfer(record), {
        stored: false,
        urlUpdated: true,
      });
      const params = new URL(browserLocation.href).searchParams;
      assert.equal(params.get('sourceTxHash'), record.sourceTxHash);
      assert.equal(params.get('sourceChainId'), record.sourceChainId);
      assert.equal(params.get('destinationChainId'), record.destinationChainId);
      assert.equal(
        (await readResumableTransfer())?.sourceTxHash,
        record.sourceTxHash,
      );
    },
  );
});

test('persisting a transfer reports a stored record', async () => {
  const values = new Map<string, string>();
  await withBrowser(
    {
      setItem: (key, value) => values.set(key, value),
      getItem: (key) => values.get(key) ?? null,
    },
    async () => {
      assert.deepEqual(await persistResumableTransfer(record), {
        stored: true,
        urlUpdated: true,
      });
      assert.deepEqual(await readResumableTransfer(), record);
    },
  );
});

test('clearing a transfer survives blocked storage and still clears the URL', async () => {
  await withBrowser(
    {
      setItem: quotaExceeded,
      removeItem: () => {
        throw new DOMException('Storage is blocked', 'SecurityError');
      },
    },
    async () => {
      await persistResumableTransfer(record);
      assert.notEqual(browserLocation.search, '');
      assert.doesNotThrow(() => clearResumableTransfer());
      assert.equal(browserLocation.search, '');
    },
  );
});

const previousStorageKey = 'ibc-swap:resumable-transfer:v1';
const currentStorageKey = 'ibc-transfer:resumable-transfer:v1';
const memoryStorage = (values: Map<string, string>): Partial<Storage> => ({
  getItem: (key) => values.get(key) ?? null,
  setItem: (key, value) => values.set(key, value),
  removeItem: (key) => values.delete(key),
});

test('an encrypted pending transfer migrates and restores without its old key', async () => {
  const previousKeys = createStore('ibc-swap-recovery', 'keys');
  const key = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  await set('transfer-record', key, previousKeys);
  const pending = {
    ...record,
    cardanoSubmission: { signedTxCbor: 'deadbeef', status: 'pending' },
  };
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(JSON.stringify(pending)),
  );
  const values = new Map([
    [
      previousStorageKey,
      JSON.stringify({
        version: 2,
        iv: Array.from(iv),
        ciphertext: Array.from(new Uint8Array(ciphertext)),
      }),
    ],
  ]);
  await withBrowser(memoryStorage(values), async () => {
    assert.deepEqual(await readResumableTransfer(), pending);
    assert.deepEqual([...values.keys()], [currentStorageKey]);
    assert.equal(JSON.parse(values.get(currentStorageKey)!).version, 2);
    assert.ok(!values.get(currentStorageKey)!.includes('deadbeef'));
    await del('transfer-record', previousKeys);
    assert.deepEqual(await readResumableTransfer(), pending);
  });
});

test('an older plaintext record stays recoverable when migration cannot save it', async () => {
  const values = new Map([[previousStorageKey, JSON.stringify(record)]]);
  await withBrowser(
    { ...memoryStorage(values), setItem: quotaExceeded },
    async () => {
      assert.deepEqual(await readResumableTransfer(), record);
      assert.deepEqual([...values.keys()], [previousStorageKey]);
      clearResumableTransfer();
      assert.equal(await readResumableTransfer(), null);
    },
  );
});

test('migration preserves a newer record and respects a clear during recovery', async () => {
  const values = new Map([[previousStorageKey, JSON.stringify(record)]]);
  const newer = { ...record, sourceTxHash: 'cd'.repeat(32) };
  await withBrowser(memoryStorage(values), async () => {
    const migrating = readResumableTransfer();
    values.set(currentStorageKey, JSON.stringify(newer));
    assert.deepEqual(await migrating, newer);
    values.delete(currentStorageKey);
    const interrupted = readResumableTransfer();
    clearResumableTransfer();
    assert.equal(await interrupted, null);
    assert.equal(values.size, 0);
  });
});
