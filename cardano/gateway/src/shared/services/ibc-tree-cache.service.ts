import { Injectable, Logger } from '@nestjs/common';
import { InjectEntityManager } from '@nestjs/typeorm';
import { EntityManager } from 'typeorm';
import zlib from 'zlib';
import { ICS23MerkleTree } from '../helpers/ics23-merkle-tree';
import { IbcTreeHostStateRef } from '../helpers/ibc-state-root';

export const CURRENT_IBC_TREE_CACHE_ID = 'current';

export function ibcTreeCacheIdForRoot(root: string): string {
  return `root:${root.toLowerCase()}`;
}

export function ibcTreeCacheIdForHeight(height: bigint | number | string): string {
  return `height:${height.toString()}`;
}

export function ibcTreeCacheIdForHostState(hostState: IbcTreeHostStateRef): string {
  return `host-state:${hostState.txHash}#${hostState.outputIndex}`;
}

function cacheLimit(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
  return value;
}

@Injectable()
export class IbcTreeCacheService {
  private readonly logger = new Logger(IbcTreeCacheService.name);
  private readonly maxAliases = cacheLimit('IBC_TREE_CACHE_MAX_HISTORY_ALIASES', 128);
  private readonly maxBytes = cacheLimit('IBC_TREE_CACHE_MAX_HISTORY_BYTES', 64 * 1024 * 1024);

  constructor(@InjectEntityManager('gateway') private readonly entityManager: EntityManager) {}

  private async write(update: (db: EntityManager) => Promise<void>): Promise<void> {
    await this.entityManager.transaction(async (db) => {
      // A historical proof and a confirmation may save the same root concurrently.
      // Serialize publication and reclamation. Readers use a single consistent join.
      await db.query("SELECT pg_advisory_xact_lock(hashtext('ibc_state_tree_cache'))");
      await update(db);
      await this.prune(db);
    });
  }

  async ensureSchema(): Promise<void> {
    await this.write(async (db) => {
      await db.query(`
        CREATE TABLE IF NOT EXISTS ibc_tree_snapshots (
          root TEXT PRIMARY KEY,
          leaves_gzip BYTEA NOT NULL
        )
      `);
      const [legacy] = await db.query(`
        SELECT 1 FROM pg_attribute
        WHERE attrelid = to_regclass('ibc_state_tree_cache') AND attname = 'leaves_gzip' AND NOT attisdropped
      `);
      if (legacy) await db.query('ALTER TABLE ibc_state_tree_cache RENAME TO ibc_state_tree_cache_legacy');
      await db.query(`
        CREATE TABLE IF NOT EXISTS ibc_state_tree_cache (
          id TEXT PRIMARY KEY,
          root TEXT NOT NULL REFERENCES ibc_tree_snapshots(root) ON DELETE CASCADE,
          host_state JSONB,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      if (legacy) {
        // Copy only the retained window. Dropping the old relation in this same
        // transaction also releases the space occupied by its duplicate payloads.
        await db.query(
          `
          WITH retained AS MATERIALIZED (
            SELECT id, root, leaves_gzip, updated_at FROM ibc_state_tree_cache_legacy
            ORDER BY (id = 'current') DESC, updated_at DESC, id DESC LIMIT $1
          ), snapshots AS (
            INSERT INTO ibc_tree_snapshots (root, leaves_gzip)
            SELECT DISTINCT ON (root) root, leaves_gzip FROM retained
            ORDER BY root, (id = 'current') DESC, updated_at DESC
            RETURNING root
          )
          INSERT INTO ibc_state_tree_cache (id, root, updated_at)
          SELECT id, root, updated_at FROM retained JOIN snapshots USING (root)
        `,
          [this.maxAliases + 1],
        );
        await db.query('DROP TABLE ibc_state_tree_cache_legacy');
      }
    });
  }

  private async prune(db: EntityManager): Promise<void> {
    // A heartbeat can create a new HostState key without changing the tree.
    await db.query(
      `
      DELETE FROM ibc_state_tree_cache WHERE id IN (
        SELECT id FROM ibc_state_tree_cache WHERE id <> 'current'
        ORDER BY updated_at DESC, id DESC OFFSET $1
      )
    `,
      [this.maxAliases],
    );
    // Count compressed bytes once per root. Keep the newest prefix that fits,
    // always excluding the live root, even if it also has historical aliases.
    await db.query(
      `
      WITH history AS (
        SELECT root, MAX(updated_at) AS saved FROM ibc_state_tree_cache
        GROUP BY root HAVING NOT bool_or(id = 'current')
      ), sizes AS (
        SELECT root, SUM(octet_length(leaves_gzip)) OVER (ORDER BY saved DESC, root) AS bytes
        FROM history JOIN ibc_tree_snapshots USING (root)
      )
      DELETE FROM ibc_tree_snapshots s
      WHERE NOT EXISTS (SELECT 1 FROM ibc_state_tree_cache a WHERE a.root = s.root)
         OR s.root IN (SELECT root FROM sizes WHERE bytes > $1)
    `,
      [this.maxBytes],
    );
  }

  async load(id: string = CURRENT_IBC_TREE_CACHE_ID): Promise<{ tree: ICS23MerkleTree; root: string } | null> {
    const [row] = await this.entityManager.query(
      'SELECT root, leaves_gzip FROM ibc_state_tree_cache JOIN ibc_tree_snapshots USING (root) WHERE id = $1',
      [id],
    );
    if (!row) return null;

    try {
      const jsonBytes = zlib.gunzipSync(row.leaves_gzip);
      const parsed = JSON.parse(jsonBytes.toString('utf8')) as { leaves: Record<string, string>; root?: string };
      const tree = ICS23MerkleTree.fromJSON(parsed);
      const computedRoot = tree.getRoot();

      if (row.root !== computedRoot) {
        this.logger.warn(
          `Cached tree root mismatch for id=${id}, stored=${row.root.substring(0, 16)}..., computed=${computedRoot.substring(0, 16)}..., ignoring cache`,
        );
        return null;
      }

      return { tree, root: computedRoot };
    } catch (error) {
      this.logger.warn(`Failed to decode cached tree for id=${id}, ignoring cache, error=${error?.message ?? error}`);
      return null;
    }
  }

  async save(
    tree: ICS23MerkleTree,
    id: string = CURRENT_IBC_TREE_CACHE_ID,
    hostState?: IbcTreeHostStateRef,
  ): Promise<{ root: string }> {
    return this.saveAliases(tree, [id], hostState);
  }

  async saveAliases(tree: ICS23MerkleTree, ids: string[], hostState?: IbcTreeHostStateRef): Promise<{ root: string }> {
    const uniqueIds = [...new Set(ids.filter((id) => id && id.trim().length > 0))];
    const root = tree.getRoot();
    if (!uniqueIds.length) return { root };
    const payload = zlib.gzipSync(JSON.stringify(tree.toJSON()));
    await this.write(async (db) => {
      // Replace a corrupted payload on rebuild without rewriting identical bytes.
      await db.query(
        `
        INSERT INTO ibc_tree_snapshots (root, leaves_gzip) VALUES ($1, $2)
        ON CONFLICT (root) DO UPDATE SET leaves_gzip = EXCLUDED.leaves_gzip
        WHERE ibc_tree_snapshots.leaves_gzip IS DISTINCT FROM EXCLUDED.leaves_gzip
      `,
        [root, payload],
      );
      await db.query(
        `
        INSERT INTO ibc_state_tree_cache (id, root, host_state, updated_at)
        SELECT id, $2, $3::jsonb, statement_timestamp() FROM unnest($1::text[]) AS aliases(id)
        ON CONFLICT (id) DO UPDATE
        SET root = EXCLUDED.root, host_state = EXCLUDED.host_state, updated_at = EXCLUDED.updated_at
      `,
        [uniqueIds, root, hostState ?? null],
      );
    });
    return { root };
  }
}
