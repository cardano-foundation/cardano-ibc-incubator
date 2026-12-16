import zlib from 'zlib';
import { DataSource, QueryRunner } from 'typeorm';
import { ICS23MerkleTree } from '../helpers/ics23-merkle-tree';
import { IbcTreeCacheService, ibcTreeCacheIdForHostState, ibcTreeCacheIdForRoot } from './ibc-tree-cache.service';

const url = process.env.BRIDGE_HISTORY_TEST_DATABASE_URL;
const schema = `ibc_tree_cache_test_${process.pid}`;

function tree(value = '01') {
  const result = new ICS23MerkleTree();
  result.set('ports/transfer', value);
  return result;
}

(url ? describe : describe.skip)('IbcTreeCacheService on PostgreSQL', () => {
  let source: DataSource;
  let db: QueryRunner;

  function open(aliases = 3, bytes = 4096) {
    const env = process.env;
    try {
      process.env = {
        ...env,
        IBC_TREE_CACHE_MAX_HISTORY_ALIASES: String(aliases),
        IBC_TREE_CACHE_MAX_HISTORY_BYTES: String(bytes),
      };
      return new IbcTreeCacheService(db.manager);
    } finally {
      process.env = env;
    }
  }

  beforeAll(async () => {
    source = await new DataSource({ type: 'postgres', url, extra: { connectionString: url } }).initialize();
  });
  afterAll(async () => {
    await source?.destroy();
  });
  beforeEach(async () => {
    db = source.createQueryRunner();
    await db.startTransaction();
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema}`);
  });
  afterEach(async () => {
    await db.rollbackTransaction();
    await db.release();
  });

  it('keeps separate HostState references for a shared snapshot and bounds heartbeat keys', async () => {
    const cache = open(2);
    await cache.ensureSchema();
    const snapshot = tree();
    const refs = [1, 2, 3].map((n) => ({ txHash: String(n).repeat(64), outputIndex: n }));
    for (const ref of refs) {
      const id = ibcTreeCacheIdForHostState(ref);
      await cache.saveAliases(snapshot, [id, id, 'current'], ref);
    }
    expect(await cache.load(ibcTreeCacheIdForHostState(refs[0]))).toBeNull();
    expect(await db.query('SELECT root FROM ibc_tree_snapshots')).toEqual([{ root: snapshot.getRoot() }]);
    for (const ref of refs.slice(1)) {
      const id = ibcTreeCacheIdForHostState(ref);
      expect(await db.query('SELECT host_state FROM ibc_state_tree_cache WHERE id = $1', [id])).toEqual([
        { host_state: ref },
      ]);
      expect((await cache.load(id))!.tree.toJSON()).toEqual(snapshot.toJSON());
    }
  });

  it('migrates existing rows once and protects current when the retention budget shrinks', async () => {
    const snapshot = tree();
    const root = snapshot.getRoot();
    const payload = zlib.gzipSync(
      JSON.stringify({ ...snapshot.toJSON(), hostState: { txHash: 'aa', outputIndex: 1 } }),
    );
    await db.query(`CREATE TABLE ibc_state_tree_cache (
      id TEXT PRIMARY KEY, root TEXT NOT NULL, leaves_gzip BYTEA NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await db.query(
      "INSERT INTO ibc_state_tree_cache (id, root, leaves_gzip) VALUES ('current', $1, $2), ('height:1', $1, $2)",
      [root, payload],
    );
    const cache = open();
    await cache.ensureSchema();
    expect((await cache.load('height:1'))!.root).toBe(root);
    expect(await db.query('SELECT root FROM ibc_tree_snapshots')).toEqual([{ root }]);
    await cache.save(tree('02'), 'height:2');
    const restarted = open(1, 1);
    await restarted.ensureSchema();
    expect((await restarted.load())!.tree.toJSON()).toEqual(snapshot.toJSON());
    expect(await restarted.load('height:1')).toBeNull();
    expect(await restarted.load('height:2')).toBeNull();
    expect(await db.query('SELECT root FROM ibc_tree_snapshots')).toEqual([{ root }]);
  });

  it('counts each payload once and releases it only after its last reference goes away', async () => {
    const snapshot = tree();
    const rootId = ibcTreeCacheIdForRoot(snapshot.getRoot());
    const cache = open(8, zlib.gzipSync(JSON.stringify(snapshot.toJSON())).length);
    await cache.ensureSchema();
    await cache.saveAliases(snapshot, [rootId, 'height:1', 'current']);
    await cache.save(tree('02'));
    expect((await cache.load(rootId))!.root).toBe(snapshot.getRoot());
    expect((await cache.load('height:1'))!.root).toBe(snapshot.getRoot());
    await cache.save(tree('03'), 'height:3');
    expect(await cache.load(rootId)).toBeNull();
    expect(await cache.load('height:1')).toBeNull();
    expect((await cache.load())!.root).toBe(tree('02').getRoot());
    await cache.save(tree('04'));
    expect(await db.query('SELECT root FROM ibc_tree_snapshots WHERE root = $1', [tree('02').getRoot()])).toEqual([]);
  });

  it('rejects and repairs a corrupt shared payload', async () => {
    const cache = open();
    await cache.ensureSchema();
    await cache.saveAliases(tree(), ['current', 'height:1']);
    await db.query('UPDATE ibc_tree_snapshots SET leaves_gzip = $1', [
      zlib.gzipSync(JSON.stringify(tree('02').toJSON())),
    ]);
    expect(await cache.load()).toBeNull();
    await cache.save(tree(), 'height:1');
    expect((await cache.load())!.root).toBe(tree().getRoot());
  });
});
