use aiken/builtin
use aiken/collection/list
use aiken/fuzz
use aiken/primitive/bytearray
use cardano/address.{from_script}
use cardano/assets.{add, from_asset}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}
use ibc/apps/transfer/trace_registry.{
  Directory, InsertTrace, Registered, TraceRegistryDirectoryBucket,
  TraceRegistryDirectoryDatum, bucket_index_for_hash,
}
use ibc/apps/transfer/voucher_asset_name
use ibc/auth.{AuthToken}
use ibc/core/ics_025_handler_interface/ibc_state_commitment as tree
use trace_registry as registry

const denom = "transfer/channel-7/uatom"

fn ref(n: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"29cb4f757221692c87f44398681f46322575ce72d5ebf08e14548b9c41a75a5a",
    output_index: n,
  }
}

fn run(levels: Int, siblings: List<ByteArray>, mutation: ByteArray) -> Bool {
  let hash = voucher_asset_name.voucher_denom_hash(denom)
  let key = builtin.encode_utf8(bytearray.to_hex(hash))
  let path = list.concat(list.repeat(#"", levels), siblings)
  let before = tree.compute_value_root(key, #"", path)
  let after = tree.compute_value_root(key, #"01", path)
  let initial =
    Registered {
      root: if mutation == "duplicate" {
        after
      } else {
        before
      },
    }
  let next =
    Registered {
      root: if mutation == "wrong-root" {
        before
      } else {
        after
      },
    }
  let id = bucket_index_for_hash(hash)
  let token = AuthToken { policy_id: "identifier", name: "directory" }
  let address = from_script("registry")
  let bucket =
    TraceRegistryDirectoryBucket {
      bucket_index: if mutation == "index" {
        id + 1
      } else {
        id
      },
      active_shard_name: if mutation == "token" {
        "another"
      } else {
        "bucket"
      },
    }
  let directory =
    Input {
      output_reference: ref(0),
      output: Output {
        address: if mutation == "address" {
          from_script("other")
        } else {
          address
        },
        value: from_asset(
          token.policy_id,
          if mutation == "directory" {
            "decoy"
          } else {
            token.name
          },
          1,
        ),
        datum: InlineDatum(
          Directory(TraceRegistryDirectoryDatum { buckets: [bucket] }),
        ),
        reference_script: None,
      },
    }
  let input =
    Input {
      output_reference: ref(1),
      output: Output {
        address,
        value: from_asset(token.policy_id, "bucket", 1)
          |> add(#"", #"", 5_000_000),
        datum: InlineDatum(initial),
        reference_script: None,
      },
    }
  let updated =
    Output {
      ..input.output,
      datum: InlineDatum(next),
      value: input.output.value
        |> add(
            #"",
            #"",
            if mutation == "sweep" {
              -1
            } else {
              1
            },
          ),
    }
  let mint =
    if mutation == "benchmark" || mutation == "disabled" {
      from_asset("benchmark", hash, 1)
    } else {
      from_asset(
        "voucher",
        voucher_asset_name.voucher_reference_token_name_from_denom_hash(hash),
        if mutation == "reference" {
          0
        } else {
          1
        },
      )
        |> add(
            "voucher",
            voucher_asset_name.voucher_user_token_name_from_denom_hash(hash),
            if mutation == "mint" {
              0
            } else {
              100
            },
          )
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [input],
      outputs: [updated],
      reference_inputs: [directory],
      mint,
    }
  let action =
    InsertTrace {
      voucher_hash: hash,
      full_denom: if mutation == "denom" {
        "transfer/channel-7/fake"
      } else {
        denom
      },
      empty_levels: if mutation == "length" {
        levels - 1
      } else {
        levels
      },
      siblings: if mutation == "proof" {
        list.repeat(#"", 64 - levels)
      } else {
        siblings
      },
    }
  registry.spend_trace_registry.spend(
    token.policy_id,
    token,
    "voucher",
    if mutation == "benchmark" {
      "benchmark"
    } else {
      #""
    },
    #"00000000000000000000000000000000000000000000000000000000",
    Some(initial),
    action,
    ref(1),
    tx,
  )
}

test trace_registry_insert_trace_succeeds_with_matching_voucher_mint() {
  run(64, [], #"")
}

test trace_registry_dense_insertion() {
  run(0, list.repeat(builtin.sha2_256("sibling"), 64), #"")
}

test prop_registration_compact_proof_matches_full_path(
  n via fuzz.int_between(1, 64),
) {
  fuzz.label(@"fuzz.contract.trace.register.valid")
  run(n, list.repeat(builtin.sha2_256("sibling"), 64 - n), #"")
}

test prop_registration_rejects_duplicate(n via fuzz.int_between(1, 63)) fail {
  fuzz.label(@"fuzz.contract.trace.register.invalid_duplicate")
  run(n, list.repeat(builtin.sha2_256("sibling"), 64 - n), "duplicate")
}

test prop_registration_rejects_changed_proof(n via fuzz.int_between(1, 63)) fail {
  fuzz.label(@"fuzz.contract.trace.register.invalid_changed_proof")
  run(n, list.repeat(builtin.sha2_256("sibling"), 64 - n), "proof")
}

test prop_registration_rejects_short_path(n via fuzz.int_between(1, 63)) fail {
  fuzz.label(@"fuzz.contract.trace.register.invalid_short_path")
  run(n, list.repeat(builtin.sha2_256("sibling"), 64 - n), "length")
}

test prop_registration_rejects_wrong_root(n via fuzz.int_between(1, 63)) {
  fuzz.label(@"fuzz.contract.trace.register.invalid_wrong_root")
  !run(n, list.repeat(builtin.sha2_256("sibling"), 64 - n), "wrong-root")
}

test prop_registration_rejects_wrong_bucket(n via fuzz.int_between(1, 63)) fail {
  fuzz.label(@"fuzz.contract.trace.register.invalid_wrong_bucket")
  run(n, list.repeat(builtin.sha2_256("sibling"), 64 - n), "index")
}

test prop_registration_rejects_wrong_token(n via fuzz.int_between(1, 63)) fail {
  fuzz.label(@"fuzz.contract.trace.register.invalid_wrong_token")
  run(n, list.repeat(builtin.sha2_256("sibling"), 64 - n), "token")
}

test prop_registration_rejects_wrong_directory(
  n via fuzz.int_between(1, 63),
) fail {
  fuzz.label(@"fuzz.contract.trace.register.invalid_wrong_directory")
  run(n, list.repeat(builtin.sha2_256("sibling"), 64 - n), "directory")
}

test prop_registration_rejects_wrong_address(n via fuzz.int_between(1, 63)) fail {
  fuzz.label(@"fuzz.contract.trace.register.invalid_wrong_address")
  run(n, list.repeat(builtin.sha2_256("sibling"), 64 - n), "address")
}

test prop_registration_rejects_missing_reference_nft(
  n via fuzz.int_between(1, 63),
) fail {
  fuzz.label(@"fuzz.contract.trace.register.invalid_missing_reference_nft")
  run(n, list.repeat(builtin.sha2_256("sibling"), 64 - n), "reference")
}

test prop_registration_rejects_missing_voucher(
  n via fuzz.int_between(1, 63),
) fail {
  fuzz.label(@"fuzz.contract.trace.register.invalid_missing_voucher")
  run(n, list.repeat(builtin.sha2_256("sibling"), 64 - n), "mint")
}

test prop_registration_rejects_wrong_denom(n via fuzz.int_between(1, 63)) fail {
  fuzz.label(@"fuzz.contract.trace.register.invalid_wrong_denom")
  run(n, list.repeat(builtin.sha2_256("sibling"), 64 - n), "denom")
}

test state_value_trace_append_rejects_surplus_ada_sweep() fail {
  run(64, [], "sweep")
}

test state_value_trace_append_accepts_datum_growth_top_up() {
  run(64, [], #"")
}

test registration_allows_local_benchmark() {
  run(64, [], "benchmark")
}

test prop_registration_rejects_disabled_benchmark(
  n via fuzz.int_between(1, 63),
) fail {
  fuzz.label(@"fuzz.contract.trace.register.invalid_disabled_benchmark")
  run(n, list.repeat(builtin.sha2_256("sibling"), 64 - n), "disabled")
}
