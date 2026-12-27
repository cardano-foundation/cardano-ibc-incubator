import { convertString2Hex } from '../helpers/hex';
import type { Data as PlutusData, UTxO } from '@lucid-evolution/lucid';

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
    new Constr(0, [insert.voucher_hash, convertString2Hex(insert.full_denom), insert.emptyLevels, insert.siblings]),
    undefined,
    { canonical: true },
  );
}
