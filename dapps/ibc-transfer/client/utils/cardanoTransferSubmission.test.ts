/* global globalThis */
// eslint-disable-next-line import/no-extraneous-dependencies -- IndexedDB for Node tests.
import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { submitSavedCardanoTransfer } from './cardanoTransferSubmission';
import {
  readResumableTransfer,
  type ResumableTransferRecord,
} from './resumableTransfer';

const record: ResumableTransferRecord = {
  version: 1,
  sourceTxHash: 'ab'.repeat(32),
  sourceChainId: 'cardano-devnet',
  destinationChainId: 'cosmos-testnet',
  intent: {
    hash: 'ab'.repeat(32),
    channel: 'channel-0',
    signer: 'funding-wallet',
  },
  cardanoSubmission: { signedTxCbor: 'deadbeef', status: 'pending' },
  createdAt: '2026-01-01T00:00:00.000Z',
};

async function withBrowser(
  run: (values: Map<string, string>) => Promise<void>,
) {
  const original = (globalThis as any).window;
  const values = new Map<string, string>();
  const location = { href: 'https://transfer.example/transfer', search: '' };
  (globalThis as any).window = {
    localStorage: {
      setItem: (key: string, value: string) => values.set(key, value),
      getItem: (key: string) => values.get(key) ?? null,
    },
    location,
    history: {
      replaceState: (_state: unknown, _unused: string, url: string) => {
        location.href = url;
        location.search = new URL(url).search;
      },
    },
  };
  try {
    await run(values);
  } finally {
    (globalThis as any).window = original;
  }
}

test('lost submission response retains the signed transaction and tracking metadata for reload and exact retry', async () => {
  await withBrowser(async (values) => {
    let savedBeforeSubmit = false;
    let submissions = 0;
    await assert.rejects(
      submitSavedCardanoTransfer(
        record,
        async (transaction) => {
          submissions += 1;
          assert.equal(savedBeforeSubmit, true);
          const storedValue = [...values.values()][0];
          assert.equal(JSON.parse(storedValue).version, 2);
          assert.ok(
            !storedValue.includes(record.cardanoSubmission!.signedTxCbor),
          );
          assert.ok(!storedValue.includes(record.intent!.signer));
          assert.deepEqual(await readResumableTransfer(), record);
          assert.equal(
            transaction.signedTxCbor,
            record.cardanoSubmission!.signedTxCbor,
          );
          throw new Error('Response lost after node acceptance');
        },
        () => {
          savedBeforeSubmit = true;
        },
      ),
      /Response lost/,
    );
    const restored = (await readResumableTransfer())!;
    assert.deepEqual(restored, record);
    const retried = await submitSavedCardanoTransfer(
      restored,
      async (transaction) => {
        submissions += 1;
        assert.deepEqual(transaction, {
          txHash: record.sourceTxHash,
          signedTxCbor: record.cardanoSubmission!.signedTxCbor,
        });
        return transaction.txHash;
      },
      () => {},
    );
    assert.equal(submissions, 2);
    assert.equal(retried.cardanoSubmission!.status, 'submitted');
    assert.deepEqual(await readResumableTransfer(), retried);
  });
});

['blocked', 'full', 'discarded'].forEach((mode) => {
  test(`${mode} storage prevents broadcasting`, async () => {
    await withBrowser(async (values) => {
      const storage = (globalThis as any).window.localStorage;
      storage.setItem = () => {
        if (mode !== 'discarded') throw new Error(mode);
      };
      let submissions = 0;
      await assert.rejects(
        submitSavedCardanoTransfer(
          record,
          async () => {
            submissions += 1;
            return record.sourceTxHash;
          },
          () => {
            assert.fail('Must not enter tracking before the record is saved');
          },
        ),
        /not broadcast/,
      );
      assert.equal(submissions, 0);
      assert.equal(values.size, 0);
      assert.equal((globalThis as any).window.location.search, '');
    });
  });
});

test('closing the page after saving leaves a pending record before any broadcast', async () => {
  await withBrowser(async () => {
    let submissions = 0;
    await assert.rejects(
      submitSavedCardanoTransfer(
        record,
        async () => {
          submissions += 1;
          return record.sourceTxHash;
        },
        () => {
          throw new Error('Page closed');
        },
      ),
      /Page closed/,
    );
    assert.equal(submissions, 0);
    assert.deepEqual(await readResumableTransfer(), record);
  });
});

test('an unexpected response hash leaves the original submission pending', async () => {
  await withBrowser(async () => {
    await assert.rejects(
      submitSavedCardanoTransfer(
        record,
        async () => 'cd'.repeat(32),
        () => {},
      ),
      /different transaction hash/,
    );
    assert.deepEqual(await readResumableTransfer(), record);
  });
});

test('failure to save an acknowledgement does not hide a successful submission', async () => {
  await withBrowser(async () => {
    const submitted = await submitSavedCardanoTransfer(
      record,
      async () => {
        (globalThis as any).window.localStorage.setItem = () => {
          throw new Error('Storage now full');
        };
        return record.sourceTxHash;
      },
      () => {},
    );
    assert.equal(submitted.cardanoSubmission!.status, 'submitted');
    assert.equal(
      (await readResumableTransfer())!.cardanoSubmission!.status,
      'pending',
    );
  });
});

test('unavailable encryption prevents broadcast without writing plaintext', async (t) => {
  await withBrowser(async (values) => {
    t.mock.method(crypto.subtle, 'encrypt', async () => {
      throw new Error('Encryption unavailable');
    });
    await assert.rejects(
      submitSavedCardanoTransfer(
        record,
        async () => assert.fail('broadcast'),
        () => assert.fail('saved'),
      ),
      /not broadcast/,
    );
    assert.equal(values.size, 0);
  });
});
