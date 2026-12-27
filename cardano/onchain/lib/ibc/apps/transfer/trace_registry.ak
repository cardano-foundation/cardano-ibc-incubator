use aiken/collection/list
use aiken/primitive/bytearray
use ibc/apps/transfer/voucher_metadata.{DenomTrace, split_full_denom_trace}
use ibc/utils/text_bytes

// These are protocol limits, not relayer tuning knobs. Keep the mirrored
// constants in the Gateway's `shared/types/trace-registry.ts` aligned when
// changing them.
pub const bucket_count = 16

pub const max_full_denom_bytes = 256

pub const max_trace_hops = 8

// The directory is immutable. It pins the unique identifier for each of the
// 16 independent registration roots. Only the metadata NFT stores the trace.
pub type TraceRegistryDirectoryBucket {
  bucket_index: Int,
  active_shard_name: ByteArray,
}

pub type TraceRegistryDirectoryDatum {
  buckets: List<TraceRegistryDirectoryBucket>,
}

pub type TraceRegistryDatum {
  Registered { root: ByteArray }
  Directory(TraceRegistryDirectoryDatum)
}

pub type TraceRegistryRedeemer {
  InsertTrace {
    voucher_hash: ByteArray,
    full_denom: ByteArray,
    empty_levels: Int,
    siblings: List<ByteArray>,
  }
  ReclaimTraceRegistry
}

// The first four bits of the voucher hash pick the owning shard, so any client can
// derive the registry location from the Cardano asset id alone.
pub fn bucket_index_for_hash(voucher_hash: ByteArray) -> Int {
  expect bytearray.length(voucher_hash) > 0
  bytearray.at(voucher_hash, 0) / 16
}

pub fn full_denom_is_within_limits(full_denom: ByteArray) -> Bool {
  let full_denom_bytes = bytearray.length(full_denom)

  if full_denom_bytes == 0 || full_denom_bytes > max_full_denom_bytes {
    False
  } else {
    let DenomTrace { path, .. } = split_full_denom_trace(full_denom)
    let trace_hops =
      if path == "" {
        0
      } else {
        list.length(
          text_bytes.split_on_ascii_byte(path, text_bytes.ascii_slash),
        ) / 2
      }

    trace_hops <= max_trace_hops
  }
}
