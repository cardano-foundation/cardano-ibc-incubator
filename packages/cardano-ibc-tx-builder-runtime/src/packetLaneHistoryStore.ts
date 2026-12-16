import { DatabaseSync } from "node:sqlite";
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

  // Trees can outlive the checkpoint that supplied them, including speculative
  // transactions and concurrent historical queries. Do not keep them alive here.
  private readonly readers = new Set<WeakRef<PacketMerkleTree>>();
  private readonly released = new FinalizationRegistry<WeakRef<PacketMerkleTree>>(
    (ref) => this.readers.delete(ref),
  );
  private readonly track = (tree: PacketMerkleTree) => {
    const ref = new WeakRef(tree);
    this.readers.add(ref);
    this.released.register(tree, ref);
  };
  private published = 0;

  constructor(path = ":memory:", readonly maxVersions = 256) {
    if (!Number.isSafeInteger(maxVersions) || maxVersions < 1) {
      throw new Error("Packet history requires a positive checkpoint limit");
    }
    this.db = new DatabaseSync(path);
    // Keep the page cache at 8 MiB. A larger WAL checkpoint interval batches
    // random index writes during replay without retaining more pages in RAM.
    this.db.exec(
      "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA cache_size = -8192; PRAGMA wal_autocheckpoint = 8192",
    );
    this.nodes = new IbcTreeNodeStore(this.db);
    const empty = "00".repeat(32);
    this.db.exec(`CREATE TABLE IF NOT EXISTS packet_lane_versions (
      namespace TEXT NOT NULL, tx_hash TEXT NOT NULL, output_index INTEGER NOT NULL,
      version TEXT NOT NULL, block_no INTEGER NOT NULL, block_hash TEXT NOT NULL,
      tx_index INTEGER NOT NULL, state TEXT NOT NULL, output TEXT NOT NULL,
      PRIMARY KEY (namespace, tx_hash, output_index)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS packet_lane_version_order ON packet_lane_versions(namespace, version DESC, block_no DESC);

    -- Every mutation writes a complete path. Removing an obsolete root can
    -- reclaim its path up to the first node shared by another parent.
    CREATE INDEX IF NOT EXISTS packet_tree_roots ON ibc_versioned_nodes(hash) WHERE height = 64;
    CREATE INDEX IF NOT EXISTS packet_tree_left ON ibc_versioned_nodes(left_hash)
      WHERE left_hash <> '${empty}';
    CREATE INDEX IF NOT EXISTS packet_tree_right ON ibc_versioned_nodes(right_hash)
      WHERE right_hash <> '${empty}';
    PRAGMA recursive_triggers = ON;
    CREATE TEMP TRIGGER packet_tree_release AFTER DELETE ON ibc_versioned_nodes
    WHEN OLD.height > 0 BEGIN
      DELETE FROM ibc_versioned_nodes
      WHERE hash IN (OLD.left_hash, OLD.right_hash)
        AND NOT EXISTS (SELECT 1 FROM ibc_versioned_nodes p WHERE p.left_hash = ibc_versioned_nodes.hash AND p.left_hash <> '${empty}')
        AND NOT EXISTS (SELECT 1 FROM ibc_versioned_nodes p WHERE p.right_hash = ibc_versioned_nodes.hash AND p.right_hash <> '${empty}');
    END;`);
    // Apply a reduced budget to existing files and recover abandoned writes.
    this.db.prepare(`DELETE FROM packet_lane_versions WHERE rowid IN (
      SELECT rowid FROM (
        SELECT rowid, row_number() OVER (
          PARTITION BY namespace ORDER BY version DESC, block_no DESC, tx_index DESC, rowid DESC
        ) AS rank FROM packet_lane_versions
      ) WHERE rank > ?
    )`).run(maxVersions);
    this.collect();
  }

  private collect(): void {
    const pinned = new Set<string>();
    for (const ref of this.readers) {
      const tree = ref.deref();
      if (tree) {
        const state = tree.state();
        pinned.add(state.root);
        for (const hash of Object.values(state.indices)) pinned.add(hash);
      }
    }
    // Only top-level nodes can be roots. All three sequence indexes must
    // survive alongside the proof root, across every lane in this file.
    this.db.prepare(`DELETE FROM ibc_versioned_nodes WHERE height = 64 AND hash NOT IN (
      SELECT value FROM json_each(?)
      UNION ALL SELECT json_extract(state, '$.root') FROM packet_lane_versions
      UNION ALL SELECT value FROM packet_lane_versions, json_each(state, '$.indices')
    )`).run(JSON.stringify([...pinned]));
    this.published = 0;
  }

  empty(unit: string, batchPolicy: string): PacketLaneHistory {
    return new PacketLaneHistory(
      unit,
      batchPolicy,
      new PacketLaneTree(new PacketMerkleTree(this.nodes, undefined, this.track)),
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

  discard(checkpoint: PacketLaneCheckpoint): void {
    const output = checkpoint.history.current()!;
    this.db.prepare(
      "DELETE FROM packet_lane_versions WHERE namespace = ? AND tx_hash = ? AND output_index = ?",
    )
      .run(
        `${checkpoint.unit}:${checkpoint.batchPolicy}`,
        output.txHash,
        output.outputIndex,
      );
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
      // Keep each synchronous cleanup small, even on a busy lane.
      this.published += checkpoints.length;
      if (this.published >= 16) this.collect();
      this.db.exec("RELEASE packet_versions_publish");
    } catch (error) {
      this.db.exec(
        "ROLLBACK TO packet_versions_publish; RELEASE packet_versions_publish",
      );
      throw error;
    }
  }

  close(): void {
    // No outstanding tree can be read after closing this connection.
    this.readers.clear();
    try {
      this.collect();
    } finally {
      this.db.close();
    }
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
    const tree = new PacketMerkleTree(this.nodes, state, this.track);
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
