import { ICS23MerkleTree } from './ics23MerkleTree.ts';
import { EMPTY_HASH, MERKLE_DEPTH_BITS } from './ibcStateCommitment.ts';

export const EMPTY_REGISTRATION_ROOT = EMPTY_HASH.toString('hex');

export function registrationBucket(hash: string): number {
  if (!/^[0-9a-f]{56}$/i.test(hash)) throw new Error('Invalid voucher denomination hash');
  return parseInt(hash[0], 16);
}

/** A disposable index. Only a root read from the authenticated bucket can select a tree. */
export class VoucherRegistrations {
  private readonly trees = new Map<number, ICS23MerkleTree>();

  async prepare(hash: string, root: string, loadHashes: () => Promise<readonly string[]>) {
    const bucket = registrationBucket(hash);
    let tree = this.trees.get(bucket);
    if (!tree || tree.getRoot() !== root) {
      tree = new ICS23MerkleTree();
      if (root !== EMPTY_REGISTRATION_ROOT) {
        for (const prior of await loadHashes()) {
          if (registrationBucket(prior) !== bucket) continue;
          // Aiken's bytearray.to_hex returns uppercase text.
          const key = prior.toUpperCase();
          if (tree.get(key)) throw new Error('Duplicate voucher registration');
          tree.set(key, '01');
        }
        if (tree.getRoot() !== root) throw new Error('Voucher metadata does not reproduce the registration root');
      }
    }
    const key = hash.toUpperCase();
    if (tree.get(key)) throw new Error('Registered voucher is missing its metadata witness');
    const path = tree.getSiblings(key);
    // A collision descriptor must remain in front of the full path.
    let skip = 0;
    if (path.length === MERKLE_DEPTH_BITS) {
      while (skip < path.length && path[skip].equals(EMPTY_HASH)) skip++;
    }
    const next = tree.clone();
    next.set(key, '01');
    // Speculative until the next caller observes this root on chain. A stale
    // transaction, restart or rollback just causes reconstruction on demand.
    this.trees.set(bucket, next);
    return {
      root: next.getRoot(),
      emptyLevels: BigInt(skip),
      siblings: path.slice(skip).map((b) => b.equals(EMPTY_HASH) ? '' : b.toString('hex')),
    };
  }
}
