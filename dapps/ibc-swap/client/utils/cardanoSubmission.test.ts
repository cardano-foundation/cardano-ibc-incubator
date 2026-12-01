/* global globalThis */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  prepareCardanoSubmission,
  retryCardanoSubmission,
  submitPreparedCardanoTransaction,
} from './cardanoSubmission';
import {
  readResumableTransfer,
  type ResumableTransferRecord,
} from './resumableTransfer';

const record: ResumableTransferRecord = {
  version: 1,
  sourceTxHash: 'ab'.repeat(32),
  sourceChainId: 'cardano-preview',
  destinationChainId: 'injective-888',
  intent: { hash: 'ab'.repeat(32), channel: 'channel-0', signer: 'wallet' },
  sendAmount: '5',
  createdAt: '2026-12-01T00:00:00.000Z',
};
const signed = 'deadbeef';

async function browser(
  run: (reload: () => void) => Promise<void>,
  blocked = false,
) {
  const previous = (globalThis as any).window;
  const values = new Map<string, string>();
  const reload = () => {
    (globalThis as any).window = {
      localStorage: {
        setItem: (key: string, value: string) => {
          if (blocked) throw new Error('Storage unavailable');
          values.set(key, value);
        },
        getItem: (key: string) => values.get(key) ?? null,
      },
      location: { href: 'https://swap.example/transfer', search: '' },
      history: { replaceState: () => {} },
    };
  };
  reload();
  try {
    await run(reload);
  } finally {
    (globalThis as any).window = previous;
  }
}

const save = (hash: string, cbor: string) => {
  assert.equal(hash, record.sourceTxHash);
  prepareCardanoSubmission(record, cbor);
};

test('lost acceptance response survives reload and retries identical bytes without signing', async () => {
  await browser(async (reload) => {
    const broadcasts: string[] = [];
    await assert.rejects(
      submitPreparedCardanoTransaction(
        record.sourceTxHash,
        signed,
        save,
        async (cbor) => {
          assert.equal(
            readResumableTransfer()?.submission?.signedTxCbor,
            signed,
          );
          broadcasts.push(cbor);
          throw new Error('Response lost after acceptance');
        },
      ),
      /Response lost/,
    );
    reload();
    const restored = readResumableTransfer()!;
    assert.equal(restored.submission?.status, 'unknown');
    assert.deepEqual(restored.intent, record.intent);
    assert.equal(restored.sendAmount, '5');
    await retryCardanoSubmission(restored, async (cbor) => {
      broadcasts.push(cbor);
      return restored.sourceTxHash;
    });
    assert.deepEqual(broadcasts, [signed, signed]);
  });
});

test('page closing before broadcast retains an unknown recoverable attempt', async () => {
  await browser(async (reload) => {
    prepareCardanoSubmission(record, signed);
    reload();
    assert.equal(readResumableTransfer()?.submission?.signedTxCbor, signed);
    assert.equal(readResumableTransfer()?.submission?.status, 'unknown');
  });
});

test('blocked storage prevents any broadcast and does not publish a tracking URL', async () => {
  await browser(async () => {
    let calls = 0;
    await assert.rejects(
      submitPreparedCardanoTransaction(
        record.sourceTxHash,
        signed,
        save,
        async () => {
          calls += 1;
          return record.sourceTxHash;
        },
      ),
      /No transaction was submitted/,
    );
    assert.equal(calls, 0);
    assert.equal(readResumableTransfer(), null);
  }, true);
});

test('a mismatched response hash never replaces the locally identified attempt', async () => {
  await browser(async (reload) => {
    await assert.rejects(
      submitPreparedCardanoTransaction(
        record.sourceTxHash,
        signed,
        save,
        async () => 'cd'.repeat(32),
      ),
      /different transaction hash/,
    );
    reload();
    assert.equal(readResumableTransfer()?.sourceTxHash, record.sourceTxHash);
    assert.equal(readResumableTransfer()?.submission?.status, 'unknown');
  });
});

test('an observed intent is not rebroadcast', async () => {
  const observed: ResumableTransferRecord = {
    ...record,
    submission: { signedTxCbor: signed, status: 'observed' },
  };
  await retryCardanoSubmission(observed, async () => {
    throw new Error('must not broadcast');
  });
});

test('another funding transaction cannot replace an unresolved saved attempt', async () => {
  await browser(async () => {
    prepareCardanoSubmission(record, signed);
    assert.throws(
      () =>
        prepareCardanoSubmission(
          { ...record, sourceTxHash: 'cd'.repeat(32) },
          'cafe',
        ),
      /still unresolved/,
    );
    assert.equal(readResumableTransfer()?.sourceTxHash, record.sourceTxHash);
    assert.equal(readResumableTransfer()?.submission?.signedTxCbor, signed);
  });
});
