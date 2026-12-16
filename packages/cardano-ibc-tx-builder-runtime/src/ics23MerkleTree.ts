// Merkle tree implementation used for `ibc_state_root`.
//
// Clones share unchanged paths. The logical tree still has 64 levels even
// when a single bucket represents a subtree with only one occupied path.
//
// - Keys are mapped to a fixed-depth binary tree via `sha256(key)`.
// - Each stored value is hashed first, so leaves always commit to 32 bytes.
// - Empty subtrees are represented by a 32-byte zero hash.
//
// This matches the on-chain `ibc_state_commitment.ak` logic used by `host_state_stt`.

import { Buffer } from 'node:buffer';
import {
  type BucketEntry, MERKLE_DEPTH_BITS, EMPTY_HASH, keyHash, hash,
  innerHash, bucketHash, sortBucket, encodeBucket, needsBucketWitness, witnessLeaf,
} from './ibcStateCommitment.ts';

function keyIndex64(key: string): bigint {
  return keyHash(key).readBigUInt64BE();
}

/**
 * Represents an inner step of a proof.
 *
 * This intentionally mirrors the existing "ICS23InnerOp" shape used in the
 * Gateway codebase and can be serialized into standard protobuf `MerkleProof`
 * bytes for Hermes/Cosmos verification.
 *
 * Convention:
 * - An optional first operation has `prefix = 0x02 || bucket entries` and an empty suffix.
 * - If `suffix` is non-empty, the current node is the LEFT child and `suffix` is the sibling hash.
 * - If `suffix` is empty, the current node is the RIGHT child and `prefix` contains `0x01 || leftSiblingHash`.
 */
export interface ICS23InnerOp {
  hash: number;
  prefix: Buffer;
  suffix: Buffer;
}

export interface ICS23LeafOp {
  hash: number;
  prehash_key: number;
  prehash_value: number;
  length: number;
  prefix: Buffer;
}

export interface ICS23ExistenceProof {
  key: Buffer;
  value: Buffer;
  leaf: ICS23LeafOp;
  path: ICS23InnerOp[];
}

export interface ICS23NonExistenceProof {
  key: Buffer;
  left: ICS23ExistenceProof | null;
  right: ICS23ExistenceProof | null;
}

// A terminal bucket can stand for a whole subtree with just one occupied
// 64-bit path. Keep the original keys and bytes for queries and snapshots.
type Entry = BucketEntry & { key: string; value: Buffer; order: number };
type Bucket = { index: bigint; entries: Entry[] };
type Branch = { left?: TreeNode; right?: TreeNode };
type TreeNode = (Bucket | Branch) & { digest?: Buffer };

function isRight(index: bigint, height: number): boolean {
  return ((index >> BigInt(height - 1)) & 1n) !== 0n;
}

function bucketDigest(bucket: Bucket, height: number): Buffer {
  let digest = bucketHash(bucket.entries);
  for (let level = 1; level <= height; level++) {
    digest = isRight(bucket.index, level) ? innerHash(EMPTY_HASH, digest) : innerHash(digest, EMPTY_HASH);
  }
  return digest;
}

// Nodes are immutable after publication apart from memoizing their hash.
// Hash lazily so rebuilding from many leaves still hashes each branch once.
function digest(node: TreeNode | undefined, height: number): Buffer {
  if (!node) return EMPTY_HASH;
  return node.digest ??= 'entries' in node
    ? bucketDigest(node, height)
    : innerHash(digest(node.left, height - 1), digest(node.right, height - 1));
}

function replaceBucket(
  node: TreeNode | undefined,
  height: number,
  index: bigint,
  bucket: Bucket | undefined,
): TreeNode | undefined {
  if (!node || ('entries' in node && node.index === index)) return bucket;

  let left: TreeNode | undefined;
  let rightChild: TreeNode | undefined;
  if ('entries' in node) {
    // Splitting a compressed path changes the bucket's height, so its cached
    // digest cannot follow it. Keep the old node intact for existing snapshots.
    const child = { index: node.index, entries: node.entries };
    if (isRight(node.index, height)) rightChild = child;
    else left = child;
  } else {
    left = node.left;
    rightChild = node.right;
  }
  if (isRight(index, height)) rightChild = replaceBucket(rightChild, height - 1, index, bucket);
  else left = replaceBucket(left, height - 1, index, bucket);

  if (!left || !rightChild) {
    const only = left ?? rightChild;
    if (!only) return undefined;
    if ('entries' in only) return { index: only.index, entries: only.entries };
  }
  return { left, right: rightChild };
}

/** Fixed-depth Merkle tree keyed by sha256(key). Clones share untouched paths. */
export class ICS23MerkleTree {
  private root?: TreeNode;
  private count = 0;
  private nextOrder = 0;

  clone(): ICS23MerkleTree {
    const cloned = new ICS23MerkleTree();
    cloned.root = this.root;
    cloned.count = this.count;
    cloned.nextOrder = this.nextOrder;
    return cloned;
  }

  private lookup(index: bigint, siblings?: Buffer[]): Entry[] {
    let node = this.root;
    let height = MERKLE_DEPTH_BITS;
    while (node && !('entries' in node)) {
      const goRight = isRight(index, height);
      height--;
      if (siblings) siblings[height] = Buffer.from(digest(goRight ? node.left : node.right, height));
      node = goRight ? node.right : node.left;
    }
    if (!node) return [];
    if (node.index === index) return node.entries;
    if (siblings) {
      // A missing key can diverge inside a compressed path. The occupied
      // side is the only nonempty sibling on that part of the path.
      const split = (index ^ node.index).toString(2).length - 1;
      siblings[split] = bucketDigest(node, split);
    }
    return [];
  }

  set(key: string, value: Buffer | string): void {
    const bytes = typeof value === 'string' ? Buffer.from(value, 'hex') : Buffer.from(value);
    const keyDigest = keyHash(key);
    const index = keyDigest.readBigUInt64BE();
    const current = this.lookup(index);
    const previous = current.find((entry) => entry.key === key);
    if (previous ? previous.value.equals(bytes) : !bytes.length) return;
    const entries = current.filter((entry) => entry.key !== key);
    if (bytes.length) {
      entries.push({ key, value: bytes, keyHash: keyDigest, valueHash: hash(bytes), order: previous?.order ?? this.nextOrder++ });
      sortBucket(entries);
    }
    this.root = replaceBucket(this.root, MERKLE_DEPTH_BITS, index, entries.length ? { index, entries } : undefined);
    this.count += entries.length - current.length;
  }

  get(key: string): Buffer | undefined {
    const entry = this.lookup(keyIndex64(key)).find((candidate) => candidate.key === key);
    return entry && Buffer.from(entry.value);
  }

  delete(key: string): void {
    this.set(key, '');
  }

  size(): number {
    return this.count;
  }

  private entries(): Entry[] {
    const entries: Entry[] = [];
    function visit(node?: TreeNode): void {
      if (!node) return;
      if ('entries' in node) entries.push(...node.entries);
      else {
        visit(node.left);
        visit(node.right);
      }
    }
    visit(this.root);
    return entries.sort((a, b) => a.order - b.order);
  }

  getKeys(): string[] {
    return this.entries().map((entry) => entry.key);
  }

  getRoot(): string {
    return digest(this.root, MERKLE_DEPTH_BITS).toString('hex');
  }

  // Return siblings from leaf to root. An occupied collision position
  // prepends its bucket descriptor for the on-chain update witness.
  getSiblings(key: string): Buffer[] {
    const keyDigest = keyHash(key);
    const siblings: Buffer[] = Array.from({ length: MERKLE_DEPTH_BITS }, () => Buffer.from(EMPTY_HASH));
    const bucket = this.lookup(keyDigest.readBigUInt64BE(), siblings);
    if (needsBucketWitness(bucket, keyDigest)) siblings.unshift(encodeBucket(bucket));
    return siblings;
  }

  /**
   * Generate a membership proof for an existing key.
   */
  generateProof(key: string): ICS23ExistenceProof {
    if (this.count === 0) {
      throw new Error(`Cannot generate proof: tree is empty`);
    }

    const value = this.get(key);
    if (!value) {
      throw new Error(`Cannot generate proof: key '${key}' not found in tree`);
    }

    const path = this.proofPath(key);

    return {
      key: Buffer.from(key, 'utf8'),
      value,
      // These fields are carried through for compatibility and potential future
      // tooling. Our current verification logic does not rely on them.
      leaf: {
        hash: 1,
        prehash_key: 0,
        prehash_value: 0,
        length: 0,
        prefix: Buffer.alloc(0),
      },
      path,
    };
  }

  /**
   * Generate a non-membership proof for a missing key.
   *
   * An empty value claims absence of this full key. At an occupied collision
   * position the proof includes the bucket to show that its other keys remain.
   */
  generateNonExistenceProof(key: string): ICS23NonExistenceProof {
    if (this.get(key)) {
      throw new Error(`Cannot generate non-existence proof: key '${key}' exists in tree`);
    }

    if (this.count === 0) {
      throw new Error(`Cannot generate non-existence proof: tree is empty`);
    }

    const path = this.proofPath(key);

    const emptyValueProof: ICS23ExistenceProof = {
      key: Buffer.from(key, 'utf8'),
      value: Buffer.alloc(0),
      leaf: {
        hash: 1,
        prehash_key: 0,
        prehash_value: 0,
        length: 0,
        prefix: Buffer.alloc(0),
      },
      path,
    };

    return {
      key: Buffer.from(key, 'utf8'),
      left: emptyValueProof,
      right: null,
    };
  }

  /**
   * Verify a proof against the current tree root.
   *
   * This is primarily used by unit tests to sanity-check the proof generator.
   */
  verifyProof(proof: ICS23ExistenceProof): boolean {
    try {
      const key = proof.key.toString('utf8');
      if (!Buffer.from(key, 'utf8').equals(proof.key)) return false;
      const hasBucket = proof.path.length === MERKLE_DEPTH_BITS + 1;
      const operations = hasBucket ? proof.path.slice(1) : proof.path;
      const witness: Buffer[] = [];
      if (hasBucket) {
        const descriptor = proof.path[0];
        if (!descriptor || descriptor.hash !== 1 || descriptor.suffix.length !== 0) return false;
        witness.push(descriptor.prefix);
      }
      if (operations.length !== MERKLE_DEPTH_BITS) return false;
      let index = keyIndex64(key);
      for (const op of operations) {
        if (!op || op.hash !== 1) return false;
        if ((index & 1n) === 0n) {
          if (!op.prefix.equals(Buffer.from([1])) || op.suffix.length !== 32) return false;
          witness.push(op.suffix);
        } else {
          if (op.suffix.length !== 0 || op.prefix.length !== 33 || op.prefix[0] !== 1) return false;
          witness.push(op.prefix.subarray(1));
        }
        index >>= 1n;
      }
      const { leaf, siblings } = witnessLeaf(keyHash(key), proof.value, witness);
      let current = leaf;
      index = keyIndex64(key);
      for (const sibling of siblings) {
        current = (index & 1n) === 0n ? innerHash(current, sibling) : innerHash(sibling, current);
        index >>= 1n;
      }
      return current.equals(digest(this.root, MERKLE_DEPTH_BITS));
    } catch {
      return false;
    }
  }

  private proofPath(key: string): ICS23InnerOp[] {
    const witness = this.getSiblings(key);
    const hasBucket = witness.length === MERKLE_DEPTH_BITS + 1;
    const siblings = hasBucket ? witness.slice(1) : witness;
    const path: ICS23InnerOp[] = hasBucket ? [{ hash: 1, prefix: witness[0], suffix: Buffer.alloc(0) }] : [];
    let index = keyIndex64(key);
    for (const sibling of siblings) {
      path.push((index & 1n) === 0n
        ? { hash: 1, prefix: Buffer.from([1]), suffix: sibling }
        : { hash: 1, prefix: Buffer.concat([Buffer.from([1]), sibling]), suffix: Buffer.alloc(0) });
      index >>= 1n;
    }
    return path;
  }

  toJSON(): { leaves: Record<string, string>; root: string } {
    const leaves = Object.fromEntries(this.entries().map(({ key, value }) => [key, value.toString('hex')]));
    return { leaves, root: this.getRoot() };
  }

  static fromJSON(data: { leaves: Record<string, string>; root?: string }): ICS23MerkleTree {
    const tree = new ICS23MerkleTree();
    for (const [key, value] of Object.entries(data.leaves)) {
      tree.set(key, Buffer.from(value, 'hex'));
    }
    return tree;
  }
}
