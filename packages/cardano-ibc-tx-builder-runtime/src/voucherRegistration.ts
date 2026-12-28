import type { CML, Data as PlutusData, LucidEvolution, UTxO } from '@lucid-evolution/lucid';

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

export const TRACE_REGISTRY_LIMITS = {
  bucketCount: 16,
  maxFullDenomBytes: 256,
  maxTraceHops: 8,
} as const;

export type TraceRegistryUpdate =
  | { kind: 'existing'; traceRegistryMappingWitnessUtxos: UTxO[] }
  | {
      kind: 'register';
      traceRegistryDirectoryUtxo: UTxO;
      traceRegistryShardUtxo: UTxO;
      encodedTraceRegistryRedeemer: string;
      encodedUpdatedTraceRegistryDatum: string;
    };

type LucidModule = typeof import('@lucid-evolution/lucid');
type Bucket = { bucket_index: bigint; active_shard_name: string };
type TraceRegistryDatum = { Registered: { root: string } } | { Directory: { buckets: Bucket[] } };

export function encodeTraceRegistryDatum(datum: TraceRegistryDatum, { Constr, Data }: LucidModule) {
  if ('Registered' in datum) {
    return Data.to<PlutusData>(new Constr(0, [datum.Registered.root]), undefined, { canonical: true });
  }
  const buckets = datum.Directory.buckets.map((b) => new Constr(0, [b.bucket_index, b.active_shard_name]));
  return Data.to<PlutusData>(new Constr(1, [new Constr(0, [buckets])]), undefined, { canonical: true });
}

export function decodeTraceRegistryDatum(encoded: string, { Data, Constr }: LucidModule): TraceRegistryDatum {
  const datum = Data.from(encoded);
  if (!(datum instanceof Constr) || datum.fields.length !== 1) throw new Error('Invalid registration datum');
  const [value] = datum.fields;
  if (datum.index === 0 && typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) {
    return { Registered: { root: value } };
  }
  if (
    datum.index !== 1 ||
    !(value instanceof Constr) ||
    value.index !== 0 ||
    value.fields.length !== 1 ||
    !Array.isArray(value.fields[0]) ||
    value.fields[0].length !== TRACE_REGISTRY_LIMITS.bucketCount
  ) {
    throw new Error('Expected a registration root or a 16-bucket directory. Check the deployment version');
  }
  const names = new Set<string>();
  const buckets = value.fields[0].map((bucket, index) => {
    if (
      !(bucket instanceof Constr) ||
      bucket.index !== 0 ||
      bucket.fields.length !== 2 ||
      bucket.fields[0] !== BigInt(index) ||
      typeof bucket.fields[1] !== 'string' ||
      !/^(?:[a-f0-9]{2}){1,32}$/.test(bucket.fields[1]) ||
      names.has(bucket.fields[1])
    ) {
      throw new Error('Invalid registration directory bucket');
    }
    names.add(bucket.fields[1]);
    return { bucket_index: BigInt(index), active_shard_name: bucket.fields[1] };
  });
  return { Directory: { buckets } };
}

export function encodeTraceRegistryRedeemer(
  insert: { voucher_hash: string; full_denom: string; emptyLevels: bigint; siblings: string[] },
  { Constr, Data }: LucidModule,
) {
  return Data.to<PlutusData>(
    new Constr(0, [insert.voucher_hash, Buffer.from(insert.full_denom).toString('hex'), insert.emptyLevels, insert.siblings]),
    undefined,
    { canonical: true },
  );
}

/** Only the bucket is spent. The registrant's wallet supplies the output ADA and fee. */
export function buildReferenceMint(
  lucid: LucidEvolution,
  Lucid: LucidModule,
  update: Extract<TraceRegistryUpdate, { kind: 'register' }>,
  references: UTxO[],
  address: string,
  unit: string,
  datum: string,
) {
  const shard = update.traceRegistryShardUtxo;
  const redeemer = Lucid.Data.to<PlutusData>(new Lucid.Constr(5, [])); // RegisterMetadata
  return lucid.newTx()
    .readFrom([...references, update.traceRegistryDirectoryUtxo])
    .collectFrom([shard], update.encodedTraceRegistryRedeemer)
    .pay.ToContract(shard.address, { kind: 'inline', value: update.encodedUpdatedTraceRegistryDatum }, shard.assets)
    .mintAssets({ [unit]: 1n }, redeemer)
    .pay.ToContract(address, { kind: 'inline', value: datum }, { [unit]: 1n });
}

/** Quote exactly the reserves in the balanced transaction, including any bucket top-up. */
export function registrationCost(body: CML.TransactionBody, metadataAddress: string, shard: UTxO) {
  const outputs = body.outputs();
  let locked = 0n;
  let topUp: bigint | undefined;
  for (let i = 0; i < outputs.len(); i++) {
    const output = outputs.get(i);
    const destination = output.address().to_bech32();
    if (destination === metadataAddress) locked = output.amount().coin();
    if (destination === shard.address) topUp = output.amount().coin() - shard.assets.lovelace;
  }
  if (locked <= 0n || topUp === undefined || topUp < 0n) throw new Error('Invalid registration reserve');
  return { lockedLovelace: (locked + topUp).toString(), feeLovelace: body.fee().toString() };
}
