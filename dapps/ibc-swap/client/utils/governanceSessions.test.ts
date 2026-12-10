import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import * as CML from '@anastasia-labs/cardano-multiplatform-lib-nodejs';
import { GovernanceSessions } from '../services/governanceSessions';
import type { GovernanceDraft } from '../types/governance';

function draftFor(
  keys: CML.PrivateKey[],
  expiresAt = Date.now() + 60000,
): GovernanceDraft {
  const body = CML.TransactionBody.new(
    CML.TransactionInputList.new(),
    CML.TransactionOutputList.new(),
    17n,
  );
  const required = CML.Ed25519KeyHashList.new();
  keys.forEach((key) => required.add(key.to_public().hash()));
  body.set_required_signers(required);
  const hash = CML.hash_transaction(body).to_hex();
  return {
    hash,
    cbor: CML.Transaction.new(
      body,
      CML.TransactionWitnessSet.new(),
      true,
    ).to_cbor_hex(),
    required: keys.map((k) => k.to_public().hash().to_hex()),
    expiresAt,
    action: 'mint-lock',
    fee: '17',
    feeAddress: 'test',
    network: 'Preview',
    bridge: 'bridge',
    hostRef: 'host',
    registryRef: 'registry',
  };
}

function sign(key: CML.PrivateKey, hash: string) {
  const set = CML.TransactionWitnessSet.new();
  const keys = CML.VkeywitnessList.new();
  keys.add(CML.make_vkey_witness(CML.TransactionHash.from_hex(hash), key));
  set.set_vkeywitnesses(keys);
  return set.to_cbor_hex();
}

test('independent signers share one immutable body across connections and retries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'governance-test-'));
  const database = join(dir, 'session.sqlite');
  const db1 = new DatabaseSync(database);
  const db2 = new DatabaseSync(database);
  try {
    const first = new GovernanceSessions(db1);
    const second = new GovernanceSessions(db2);
    const [alice, bob, other] = Array.from({ length: 3 }, () =>
      CML.PrivateKey.generate_ed25519(),
    );
    const draft = draftFor([alice, bob]);
    first.save(draft);
    const { hash } = draft;
    first.sign(hash, sign(alice, hash));
    assert.equal(second.sign(hash, sign(alice, hash)).signed.length, 1);
    await assert.rejects(
      second.submit(hash, async () => hash),
      /Waiting/,
    );
    assert.throws(() => second.sign(hash, sign(other, hash)), /required key/);
    assert.throws(
      () => second.sign(hash, sign(bob, 'ff'.repeat(32))),
      /Invalid signature/,
    );
    second.sign(hash, sign(bob, hash));
    await assert.rejects(
      first.submit(hash, async () => {
        throw new Error('offline');
      }),
      /offline/,
    );
    let calls = 0;
    const broadcast = async (cbor: string) => {
      calls += 1;
      const tx = CML.Transaction.from_cbor_hex(cbor);
      assert.equal(CML.hash_transaction(tx.body()).to_hex(), hash);
      assert.equal(tx.witness_set().vkeywitnesses()?.len(), 2);
      return hash;
    };
    await Promise.all([
      first.submit(hash, broadcast),
      second.submit(hash, broadcast),
    ]);
    assert.equal((await second.submit(hash, broadcast)).submitted, true);
    assert.equal(calls, 1);
  } finally {
    db1.close();
    db2.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an expired transaction cannot collect signatures or be submitted', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const sessions = new GovernanceSessions(db);
    const key = CML.PrivateKey.generate_ed25519();
    const draft = draftFor([key], Date.now() - 1);
    sessions.save(draft);
    assert.throws(
      () => sessions.sign(draft.hash, sign(key, draft.hash)),
      /expired/,
    );
    await assert.rejects(
      sessions.submit(draft.hash, async () => draft.hash),
      /expired/,
    );
  } finally {
    db.close();
  }
});
