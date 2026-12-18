import { DatabaseSync } from "node:sqlite";
import { clearImmediate, setImmediate } from "node:timers";
import { type Constr, Data, type UTxO } from "@lucid-evolution/lucid";
import { IbcTreeNodeStore } from "./incrementalIbcTree.ts";
import { PacketLaneHistory } from "./packetLaneHistory.ts";
import {
  PacketLaneTree,
  PacketMerkleTree,
  type PacketTreeState,
} from "./packetLaneTree.ts";

export type PacketLaneCheckpoint = {
  unit: string;
  batchPolicy: string;
  history: PacketLaneHistory;
  blockNo: number;
  blockHash: string;
  txIndex: number;
};

export function packetLaneVersion(output: UTxO): bigint {
  const value = (Data.from(output.datum!) as Constr<Data>).fields[4];
  if (typeof value !== "bigint" || value < 0n || value > 0xffffffffffffffffn) {
    throw new Error("Invalid packet lane version");
  }
  return value;
}

/** Disposable, per-deployment version index over shared immutable SQLite nodes.
 * Canonical block anchors must be rechecked by the history source before reuse.
 */
export class PacketLaneHistoryStore {
  private readonly db: DatabaseSync;
  private readonly nodes: IbcTreeNodeStore;

  // A proof or an in-flight replay can outlive its checkpoint. Clones share
  // one pin until their roots diverge. SQLite tracks durable references.
  private readonly readers = new Map<string, number>();
  private readonly released = new FinalizationRegistry<string[]>((roots) => {
    for (const root of roots) {
      const count = this.readers.get(root)!;
      if (count === 1) this.readers.delete(root);
      else this.readers.set(root, count - 1);
    }
    this.scheduleCleanup();
  });
  private readonly retain = (state: PacketTreeState) => {
    const roots = [state.root, ...Object.values(state.indices)];
    for (const root of roots) {
      this.readers.set(root, (this.readers.get(root) ?? 0) + 1);
    }
    const pin = {};
    this.released.register(pin, roots);
    return pin;
  };

  private cleanup?: ReturnType<typeof setImmediate>;
  private rescan = false;
  private closed = false;

  constructor(path = ":memory:", readonly maxVersions = 256) {
    if (!Number.isSafeInteger(maxVersions) || maxVersions < 1) {
      throw new Error("Packet history requires a positive checkpoint limit");
    }
    this.db = new DatabaseSync(path);
    try {
      // REPLACE must also release the old checkpoint's references.
      this.db.exec(`PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = 5000;
        PRAGMA cache_size = -16384;
        PRAGMA wal_autocheckpoint = 8192;
        PRAGMA recursive_triggers = ON;`);
      this.nodes = new IbcTreeNodeStore(this.db);
      this.db.exec(`CREATE TABLE IF NOT EXISTS packet_lane_versions (
        namespace TEXT NOT NULL, tx_hash TEXT NOT NULL, output_index INTEGER NOT NULL,
        version TEXT NOT NULL, block_no INTEGER NOT NULL, block_hash TEXT NOT NULL,
        tx_index INTEGER NOT NULL, state TEXT NOT NULL, output TEXT NOT NULL,
        PRIMARY KEY (namespace, tx_hash, output_index)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS packet_lane_version_order ON packet_lane_versions(namespace, version DESC, block_no DESC)`);
      this.installRetention();
      this.db.prepare(`DELETE FROM packet_lane_versions WHERE rowid IN (
        SELECT rowid FROM (
          SELECT rowid, row_number() OVER (
            PARTITION BY namespace ORDER BY version DESC, block_no DESC, tx_index DESC, rowid DESC
          ) AS rank FROM packet_lane_versions
        ) WHERE rank > ?
      )`).run(maxVersions);
      this.scheduleCleanup();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private installRetention(): void {
    // Each immutable node contributes one reference to each distinct child.
    // A checkpoint owns the proof root and the three sequence indexes.
    if (!this.db.prepare(
      "SELECT 1 FROM pragma_table_info('ibc_versioned_nodes') WHERE name = 'refs'",
    ).get()) {
      this.db.exec(`BEGIN;
        ALTER TABLE ibc_versioned_nodes ADD COLUMN refs INTEGER NOT NULL DEFAULT 0 CHECK (refs >= 0);
        WITH edges(hash) AS (
          SELECT left_hash FROM ibc_versioned_nodes WHERE height > 0
          UNION ALL SELECT right_hash FROM ibc_versioned_nodes WHERE height > 0 AND left_hash <> right_hash
          UNION ALL SELECT hash FROM (
            SELECT rowid, json_extract(state, '$.root') AS hash FROM packet_lane_versions
            UNION SELECT v.rowid, value FROM packet_lane_versions v, json_each(state, '$.indices')
          )
        ), counts AS (SELECT hash, count(*) AS refs FROM edges GROUP BY hash)
        UPDATE ibc_versioned_nodes SET refs = counts.refs FROM counts WHERE counts.hash = ibc_versioned_nodes.hash;
        COMMIT;`);
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS packet_unused_nodes ON ibc_versioned_nodes(height) WHERE refs = 0;
      CREATE TEMP TRIGGER packet_link AFTER INSERT ON ibc_versioned_nodes WHEN NEW.height > 0 BEGIN
        UPDATE ibc_versioned_nodes SET refs = refs + 1 WHERE hash IN (NEW.left_hash, NEW.right_hash);
      END;
      CREATE TEMP TRIGGER packet_unlink AFTER DELETE ON ibc_versioned_nodes WHEN OLD.height > 0 BEGIN
        UPDATE ibc_versioned_nodes SET refs = refs - 1 WHERE hash IN (OLD.left_hash, OLD.right_hash);
      END;
      CREATE TEMP TRIGGER packet_keep AFTER INSERT ON packet_lane_versions BEGIN
        UPDATE ibc_versioned_nodes SET refs = refs + 1
        WHERE hash IN (SELECT json_extract(NEW.state, '$.root') UNION ALL SELECT value FROM json_each(NEW.state, '$.indices'));
      END;
      CREATE TEMP TRIGGER packet_release AFTER DELETE ON packet_lane_versions BEGIN
        UPDATE ibc_versioned_nodes SET refs = refs - 1
        WHERE hash IN (SELECT json_extract(OLD.state, '$.root') UNION ALL SELECT value FROM json_each(OLD.state, '$.indices'));
      END;`);
  }

  // Deleting a parent makes its last unshared children eligible for the
  // next batch. Never walk an entire discarded tree in a single DB call.
  private scheduleCleanup(after = 0): void {
    if (this.closed) return;
    if (this.cleanup) {
      // Readers may release a root behind the cursor while a sweep is running.
      this.rescan = true;
      return;
    }
    this.cleanup = setImmediate(() => {
      this.cleanup = undefined;
      try {
        const rows = this.db.prepare(`SELECT rowid, height, hash FROM ibc_versioned_nodes
          WHERE refs = 0 AND (height < 64 OR rowid > ?)
          ORDER BY height, rowid LIMIT 256`).all(after);
        const unused = rows.filter(({ height, hash }) =>
          height !== 64 || !this.readers.has(String(hash))
        );
        if (unused.length) {
          this.db.prepare(`DELETE FROM ibc_versioned_nodes WHERE refs = 0
            AND rowid IN (SELECT value FROM json_each(?))`).run(
              JSON.stringify(unused.map((row) => row.rowid)),
            );
        }
        const last = rows.at(-1);
        if (unused.length || rows.length === 256) {
          this.scheduleCleanup(last?.height === 64 ? Number(last.rowid) : after);
        } else if (this.rescan) {
          this.rescan = false;
          this.scheduleCleanup();
        }
      } catch (error) {
        process.emitWarning(`Packet history cleanup failed: ${error}`);
      }
    }).unref();
  }

  empty(unit: string, batchPolicy: string): PacketLaneHistory {
    return new PacketLaneHistory(
      unit,
      batchPolicy,
      new PacketLaneTree(new PacketMerkleTree(this.nodes, undefined, this.retain)),
    );
  }

  find(
    unit: string,
    batchPolicy: string,
    output: UTxO,
  ): PacketLaneCheckpoint | undefined {
    const row = this.db.prepare(
      "SELECT * FROM packet_lane_versions WHERE namespace = ? AND tx_hash = ? AND output_index = ?",
    )
      .get(`${unit}:${batchPolicy}`, output.txHash, output.outputIndex);
    return row ? this.restore(unit, batchPolicy, row) : undefined;
  }

  before(
    unit: string,
    batchPolicy: string,
    version: bigint,
    height: number,
  ): PacketLaneCheckpoint | undefined {
    const row = this.db.prepare(
      "SELECT * FROM packet_lane_versions WHERE namespace = ? AND version <= ? AND block_no <= ? ORDER BY version DESC, block_no DESC LIMIT 1",
    )
      .get(
        `${unit}:${batchPolicy}`,
        version.toString().padStart(20, "0"),
        height,
      );
    return row ? this.restore(unit, batchPolicy, row) : undefined;
  }

  newerAnchor(unit: string, batchPolicy: string, version: bigint, height: number) {
    const row = this.db.prepare(`SELECT block_no, block_hash FROM packet_lane_versions
      WHERE namespace = ? AND (version, block_no) > (?, ?)
      ORDER BY version DESC, block_no DESC LIMIT 1`)
      .get(`${unit}:${batchPolicy}`, version.toString().padStart(20, "0"), height);
    return row && {
      unit, batchPolicy, blockNo: Number(row.block_no), blockHash: String(row.block_hash),
    };
  }

  discard(checkpoint: Pick<
    PacketLaneCheckpoint, "unit" | "batchPolicy" | "blockNo" | "blockHash"
  >): void {
    this.db.prepare(
      "DELETE FROM packet_lane_versions WHERE namespace = ? AND block_no = ? AND block_hash = ?",
    ).run(`${checkpoint.unit}:${checkpoint.batchPolicy}`, checkpoint.blockNo, checkpoint.blockHash);
    this.scheduleCleanup();
  }

  publish(checkpoints: PacketLaneCheckpoint[]): void {
    if (!checkpoints.length) return;
    const insert = this.db.prepare(
      "INSERT OR REPLACE INTO packet_lane_versions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    this.db.exec("SAVEPOINT packet_versions_publish");
    try {
      const lanes = new Set<string>();
      for (const checkpoint of checkpoints) {
        const lane = `${checkpoint.unit}:${checkpoint.batchPolicy}`;
        lanes.add(lane);
        const output = checkpoint.history.current()!;
        insert.run(
          lane,
          output.txHash,
          output.outputIndex,
          packetLaneVersion(output).toString().padStart(20, "0"),
          checkpoint.blockNo,
          checkpoint.blockHash,
          checkpoint.txIndex,
          JSON.stringify(checkpoint.history.at(output).tree.state()),
          JSON.stringify(
            output,
            (_key, value) =>
              typeof value === "bigint" ? value.toString() : value,
          ),
        );
      }
      const trim = this.db.prepare(`DELETE FROM packet_lane_versions WHERE rowid IN (
        SELECT rowid FROM packet_lane_versions WHERE namespace = ?
        ORDER BY version DESC, block_no DESC, tx_index DESC, rowid DESC LIMIT -1 OFFSET ?
      )`);
      for (const lane of lanes) trim.run(lane, this.maxVersions);
      this.db.exec("RELEASE packet_versions_publish");
      this.scheduleCleanup();
    } catch (error) {
      this.db.exec(
        "ROLLBACK TO packet_versions_publish; RELEASE packet_versions_publish",
      );
      throw error;
    }
  }

  close(): void {
    this.closed = true;
    clearImmediate(this.cleanup);
    this.db.close();
  }

  private restore(
    unit: string,
    batchPolicy: string,
    row: Record<string, unknown>,
  ): PacketLaneCheckpoint {
    const output = JSON.parse(row.output as string) as UTxO;
    output.assets = Object.fromEntries(
      Object.entries(output.assets).map(([key, value]) => [key, BigInt(value)]),
    );
    const state = JSON.parse(row.state as string) as PacketTreeState;
    if (
      [
        state.root,
        state.indices.commitments,
        state.indices.receipts,
        state.indices.acks,
      ].some((value) => !/^[0-9a-f]{64}$/.test(value))
    ) throw new Error("Invalid packet tree checkpoint");
    if (
      output.txHash !== row.tx_hash ||
      output.outputIndex !== row.output_index ||
      packetLaneVersion(output).toString().padStart(20, "0") !== row.version
    ) throw new Error("Packet checkpoint metadata mismatch");
    const tree = new PacketMerkleTree(this.nodes, state, this.retain);
    if (
      tree.size() !==
        tree.count("commitments") + tree.count("receipts") + tree.count("acks")
    ) {
      throw new Error(
        "Packet checkpoint sequence indices disagree with its root",
      );
    }
    return {
      unit,
      batchPolicy,
      history: PacketLaneHistory.restore(
        unit,
        batchPolicy,
        output,
        new PacketLaneTree(tree),
      ),
      blockNo: Number(row.block_no),
      blockHash: String(row.block_hash),
      txIndex: Number(row.tx_index),
    };
  }
}
