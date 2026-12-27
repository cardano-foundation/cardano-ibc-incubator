use aiken/builtin
use aiken/primitive/bytearray
use ibc/apps/transfer/trace_registry.{full_denom_is_within_limits}

test trace_registry_capacity_preserves_trace_limits() {
  let full =
    bytearray.concat(
      "transfer/channel-0/",
      builtin.integer_to_bytearray(True, 237, 1),
    )
  and {
    full_denom_is_within_limits(full),
    !full_denom_is_within_limits(bytearray.concat(full, "x")),
    full_denom_is_within_limits(
      "transfer/channel-0/transfer/channel-1/transfer/channel-2/transfer/channel-3/transfer/channel-4/transfer/channel-5/transfer/channel-6/transfer/channel-7/uatom",
    ),
    !full_denom_is_within_limits(
      "transfer/channel-0/transfer/channel-1/transfer/channel-2/transfer/channel-3/transfer/channel-4/transfer/channel-5/transfer/channel-6/transfer/channel-7/transfer/channel-8/uatom",
    ),
  }
}
