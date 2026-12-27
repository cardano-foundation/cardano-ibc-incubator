import assert from 'node:assert/strict';
import { it } from 'node:test';
import { computeIbcTreeWitnessRoot } from './incrementalIbcTree';
import { EMPTY_REGISTRATION_ROOT, VoucherRegistrations } from './voucherRegistration';

const first = 'ab'.repeat(28);
const second = 'ac'.repeat(28);
const third = 'ad'.repeat(28);
const otherBucket = 'bb'.repeat(28);
const noScan = (): Promise<string[]> => { throw new Error('Unexpected index rebuild'); };

it('reconstructs the old and new roots from the same compact proof', async () => {
  const index = new VoucherRegistrations();
  let root = EMPTY_REGISTRATION_ROOT;
  for (const hash of [first, second, third]) {
    const proof = await index.prepare(hash, root, noScan);
    const siblings = [...Array(Number(proof.emptyLevels)).fill(''), ...proof.siblings]
      .map((s) => s || EMPTY_REGISTRATION_ROOT);
    assert.equal(computeIbcTreeWitnessRoot(hash.toUpperCase(), '', siblings), root);
    assert.equal(computeIbcTreeWitnessRoot(hash.toUpperCase(), '01', siblings), proof.root);
    root = proof.root;
  }
  const rebuilt = new VoucherRegistrations();
  await assert.rejects(rebuilt.prepare(first, root, async () => [third, otherBucket, first, second]), /missing its metadata/);
  await assert.rejects(rebuilt.prepare(first, root, async () => [second, third]), /registration root/);
  await assert.rejects(rebuilt.prepare(first, root, async () => [first, first]), /Duplicate/);
});

it('discards an unconfirmed insertion after a failed submission or rollback', async () => {
  const index = new VoucherRegistrations();
  const initial = await index.prepare(first, EMPTY_REGISTRATION_ROOT, noScan);
  const pending = await index.prepare(second, initial.root, noScan);
  const retry = await index.prepare(second, initial.root, async () => [first]);
  assert.deepEqual(retry, pending);
  const alternative = await index.prepare(third, initial.root, async () => [first]);
  assert.notEqual(alternative.root, pending.root);
  const afterRollback = await index.prepare(third, pending.root, async () => [second, first]);
  const clean = await new VoucherRegistrations().prepare(third, pending.root, async () => [first, second]);
  assert.deepEqual(afterRollback, clean);
});
