// One immutable directory authenticates the independent registration roots.
export type TraceRegistryDirectoryDatum = {
  buckets: Array<{
    bucket_index: bigint;
    active_shard_name: string;
  }>;
};
