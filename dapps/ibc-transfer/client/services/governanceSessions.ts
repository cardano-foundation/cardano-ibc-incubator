import { DatabaseSync } from 'node:sqlite';
import * as CML from '@anastasia-labs/cardano-multiplatform-lib-nodejs';
import type { GovernanceDraft, GovernanceSession } from '@/types/governance';

export class GovernanceSessions {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS governance_sessions (
        hash TEXT PRIMARY KEY, draft TEXT NOT NULL, expires INTEGER NOT NULL,
        submitted INTEGER NOT NULL DEFAULT 0, lease INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS governance_witnesses (
        hash TEXT NOT NULL REFERENCES governance_sessions(hash) ON DELETE CASCADE,
        signer TEXT NOT NULL, witness TEXT NOT NULL, PRIMARY KEY(hash, signer)
      );
      PRAGMA foreign_keys = ON;
    `);
  }

  save(draft: GovernanceDraft) {
    this.db
      .prepare('DELETE FROM governance_sessions WHERE expires < ?')
      .run(Date.now() - 86400000);
    this.db
      .prepare(
        'INSERT OR IGNORE INTO governance_sessions(hash, draft, expires) VALUES (?, ?, ?)',
      )
      .run(draft.hash, JSON.stringify(draft), draft.expiresAt);
    return this.read(draft.hash);
  }

  read(hash: string): GovernanceSession {
    const row = this.db
      .prepare(
        'SELECT draft, submitted, lease FROM governance_sessions WHERE hash = ?',
      )
      .get(hash);
    if (!row) throw new Error('Unknown or expired governance transaction');
    const witnesses = this.db
      .prepare(
        'SELECT signer FROM governance_witnesses WHERE hash = ? ORDER BY signer',
      )
      .all(hash);
    return {
      ...JSON.parse(String(row.draft)),
      signed: witnesses.map((w) => String(w.signer)),
      submitted: !!row.submitted,
      submitting: Number(row.lease) > Date.now(),
    };
  }

  sign(hash: string, witnessHex: string) {
    const session = this.read(hash);
    if (session.submitted) return session;
    if (Date.now() >= session.expiresAt)
      throw new Error('Transaction expired. Prepare a new transaction.');
    const list =
      CML.TransactionWitnessSet.from_cbor_hex(witnessHex).vkeywitnesses();
    if (!list?.len()) throw new Error('The wallet returned no signing keys');
    const insert = this.db.prepare(
      'INSERT OR IGNORE INTO governance_witnesses VALUES (?, ?, ?)',
    );
    const witnesses = [];
    for (let i = 0; i < list.len(); i += 1) {
      const witness = list.get(i);
      const key = witness.vkey();
      const signer = key.hash().to_hex();
      if (!session.required.includes(signer)) continue;
      if (!key.verify(Buffer.from(hash, 'hex'), witness.ed25519_signature()))
        throw new Error('Invalid signature for this transaction');
      witnesses.push({ signer, cbor: witness.to_cbor_hex() });
    }
    if (!witnesses.length)
      throw new Error('Wallet did not sign with a required key');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const w of witnesses) insert.run(hash, w.signer, w.cbor);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.read(hash);
  }

  async submit(hash: string, broadcast: (cbor: string) => Promise<string>) {
    const session = this.read(hash);
    if (session.submitted || session.submitting) return session;
    if (Date.now() >= session.expiresAt)
      throw new Error('Transaction expired. Prepare a new transaction.');
    if (session.required.some((key) => !session.signed.includes(key)))
      throw new Error('Waiting for required signatures');

    const tx = CML.Transaction.from_cbor_hex(session.cbor);
    const witnesses = tx.witness_set();
    const keys = CML.VkeywitnessList.new();
    const rows = this.db
      .prepare(
        'SELECT witness FROM governance_witnesses WHERE hash = ? ORDER BY signer',
      )
      .all(hash);
    for (const row of rows)
      keys.add(CML.Vkeywitness.from_cbor_hex(String(row.witness)));
    witnesses.set_vkeywitnesses(keys);
    const signed = CML.Transaction.new(
      tx.body(),
      witnesses,
      tx.is_valid(),
      tx.auxiliary_data(),
    );
    // Release an abandoned submission after a restart. A retry sends the same transaction hash.
    const now = Date.now();
    const lease = now + 60_000;
    const claimed = this.db
      .prepare(
        'UPDATE governance_sessions SET lease = ? WHERE hash = ? AND submitted = 0 AND lease <= ?',
      )
      .run(lease, hash, now);
    if (claimed.changes) {
      try {
        if ((await broadcast(signed.to_cbor_hex())) !== hash)
          throw new Error('Unexpected submitted transaction hash');
        this.db
          .prepare(
            'UPDATE governance_sessions SET submitted = 1 WHERE hash = ?',
          )
          .run(hash);
      } finally {
        this.db
          .prepare(
            'UPDATE governance_sessions SET lease = 0 WHERE hash = ? AND lease = ?',
          )
          .run(hash, lease);
      }
    }
    return this.read(hash);
  }
}
