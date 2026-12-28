use aiken/builtin
use aiken/collection/list
use aiken/primitive/bytearray
use cardano/assets.{PolicyId, quantity_of}
use cardano/transaction.{Input, Output, OutputReference, Transaction}
use ibc/apps/transfer/trace_registry.{
  Directory, InsertTrace, ReclaimTraceRegistry, Registered, TraceRegistryDatum,
  TraceRegistryDirectoryDatum, TraceRegistryRedeemer, bucket_index_for_hash,
  full_denom_is_within_limits,
}
use ibc/apps/transfer/voucher_asset_name
use ibc/apps/transfer/voucher_metadata
use ibc/utils/text_bytes
use ibc/auth.{AuthToken}
use ibc/core/ics_025_handler_interface/ibc_state_commitment as tree
use ibc/utils/shutdown
use ibc/utils/validator_utils

validator spend_trace_registry(
  shard_nft_policy_id: PolicyId,
  directory_auth_token: AuthToken,
  voucher_minting_policy_id: PolicyId,
  benchmark_voucher_minting_policy_id: PolicyId,
  host_state_nft_policy_id: PolicyId,
) {
  spend(
    datum: Option<TraceRegistryDatum>,
    redeemer: TraceRegistryRedeemer,
    spent_output_ref: OutputReference,
    transaction: Transaction,
  ) {
    if redeemer == ReclaimTraceRegistry {
      and {
        shutdown.burns_script_tokens(transaction, shard_nft_policy_id),
        shutdown.voucher_dependencies_drained(
          transaction,
          host_state_nft_policy_id,
        ),
        shutdown.reclaim(
          transaction,
          spent_output_ref,
          host_state_nft_policy_id,
          assets.zero,
        ),
      }
    } else {
      expect Some(Registered { root }) = datum
      expect InsertTrace { voucher_hash, full_denom, empty_levels, siblings } =
        redeemer
      // A public registration is not backed by packet parsing. Reject traces
      // that a UTF-8 reader could not reconstruct from the metadata.
      expect full_denom_is_within_limits(full_denom)
      expect builtin.encode_utf8(builtin.decode_utf8(full_denom)) == full_denom
      expect text_bytes.trim_ascii_spaces(full_denom) == full_denom
      expect bytearray.take(full_denom, 9) == "transfer/"
      expect voucher_metadata.split_full_denom_trace(full_denom).path != ""
      expect voucher_asset_name.voucher_denom_hash(full_denom) == voucher_hash
      expect Some(input) =
        transaction.find_input(transaction.inputs, spent_output_ref)
      let directory =
        find_unique_directory_datum(
          transaction.reference_inputs,
          input.output.address,
          directory_auth_token,
        )
      let id = bucket_index_for_hash(voucher_hash)
      expect Some(bucket) =
        list.find(directory.buckets, fn(bucket) { bucket.bucket_index == id })
      let nft =
        AuthToken {
          policy_id: shard_nft_policy_id,
          name: bucket.active_shard_name,
        }
      expect output_has_only_token(input.output, nft)
      expect quantity_of(transaction.mint, shard_nft_policy_id, nft.name) == 0
      let reference =
        voucher_asset_name.voucher_reference_token_name_from_denom_hash(
          voucher_hash,
        )
      let user =
        voucher_asset_name.voucher_user_token_name_from_denom_hash(voucher_hash)
      // Only local benchmark deployments set a benchmark policy.
      expect or {
          and {
            quantity_of(transaction.mint, voucher_minting_policy_id, reference) == 1,
            quantity_of(transaction.mint, voucher_minting_policy_id, user) == 0,
          },
          and {
            benchmark_voucher_minting_policy_id != #"",
            quantity_of(
              transaction.mint,
              benchmark_voucher_minting_policy_id,
              voucher_hash,
            ) == 1,
          },
        }
      let output =
        validator_utils.find_unique_continuation_output(
          input.output,
          transaction.outputs,
          nft,
        )
      expect output_has_only_token(output, nft)
      expect next: TraceRegistryDatum = validator_utils.get_inline_datum(output)
      // Match the transaction builder's uppercase hex UTF-8 tree keys.
      let key = builtin.encode_utf8(bytearray.to_hex(voucher_hash))
      let result = tree.insert(root, key, #"01", empty_levels, siblings)
      next == Registered { root: result }
    }
  }

  else(_) {
    fail
  }
}

fn output_has_only_token(output: Output, token: AuthToken) -> Bool {
  assets.without_lovelace(output.value) == assets.from_asset(
    token.policy_id,
    token.name,
    1,
  )
}

fn output_has_exact_directory_token(
  output: Output,
  expected_address,
  directory_auth_token: AuthToken,
) -> Bool {
  output.address == expected_address && output_has_only_token(
    output,
    directory_auth_token,
  )
}

fn find_unique_directory_datum(
  inputs: List<Input>,
  expected_address,
  directory_auth_token: AuthToken,
) -> TraceRegistryDirectoryDatum {
  // Filter and decode together: the exact authenticated witness, shape and
  // uniqueness checks are unchanged, but its directory is decoded only once.
  expect [directory] =
    list.filter_map(
      inputs,
      fn(input) {
        if output_has_exact_directory_token(
          input.output,
          expected_address,
          directory_auth_token,
        ) {
          expect datum: TraceRegistryDatum =
            validator_utils.get_inline_datum(input.output)
          when datum is {
            Directory(directory) -> Some(directory)
            _ -> None
          }
        } else {
          None
        }
      },
    )
  directory
}
