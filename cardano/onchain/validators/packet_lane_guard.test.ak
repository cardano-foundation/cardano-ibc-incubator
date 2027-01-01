use aiken/builtin
use aiken/collection/list
use aiken/crypto
use aiken/fuzz
use aiken/primitive/int
use cardano/address
use cardano/assets
use cardano/transaction.{
  InlineDatum, Input, Mint, Output, OutputReference, Transaction,
}
use ibc/apps/transfer/packet_batch.{
  Acknowledge, AuthorizedOperation, BatchOperation, LaneInputUpdate,
  PacketUpdate, Timeout,
}
use ibc/apps/transfer/types/fungible_token_packet_data.{FungibleTokenPacketData}
use ibc/auth.{AuthToken}
use ibc/client/ics_007_tendermint_client/height.{Height}
use ibc/core/ics_004/packet_lane_datum.{PacketLaneDatum}
use ibc/core/ics_004/packet_lanes
use ibc/core/ics_004/types/packet.{Packet}
use ibc/core/ics_023_vector_commitments/merkle.{MerkleProof}
use ibc/core/ics_024_host_requirements/packet_keys
use ibc/testing/sparse_tree
use packet_lane_guard.{Lane}

test removed_prune_operation_is_rejected() fail {
  let sequence: Data = 1
  let proof_height: Data = Height { revision_number: 1, revision_height: 20 }
  let proof: Data = MerkleProof { proofs: [] }
  let lane: Data =
    LaneInputUpdate {
      input_ref: OutputReference {
        transaction_id: #"2222222222222222222222222222222222222222222222222222222222222222",
        output_index: 0,
      },
      updates: [],
    }
  let raw = builtin.constr_data(7, [sequence, proof_height, proof, lane])
  expect operation: BatchOperation = raw
  builtin.serialise_data(operation) == builtin.serialise_data(raw)
}

const batch_policy = #"22222222222222222222222222222222222222222222222222222222"

const lane_policy = #"33333333333333333333333333333333333333333333333333333333"

// Dispatch the lane spending purpose with a real commitment witness. The
// batch minting purpose and the remote proof are outside this check.
test lane_spend_requires_exact_settlement_balance(
  sample via fuzz.tuple3(
    fuzz.int_between(1, 65535),
    fuzz.int_between(1, 1000000),
    fuzz.bool(),
  ),
) {
  let (sequence, amount, refund) = sample
  let index = packet_lanes.packet_lane("transfer", "channel-0", sequence, 16)
  let empty = packet_lane_datum.empty("transfer", "channel-0", index, 16)
  let data =
    FungibleTokenPacketData {
      denom: "transfer/channel-0/coin",
      amount: builtin.encode_utf8(int.to_string(amount)),
      sender: "alice",
      receiver: "bob",
      memo: "",
    }
  let asset = crypto.sha2_256(data.denom)
  let packet =
    Packet {
      sequence,
      source_port: "transfer",
      source_channel: "channel-0",
      destination_port: "transfer",
      destination_channel: "channel-7",
      data: fungible_token_packet_data.get_v10_bytes(data),
      timeout_height: Height { revision_number: 0, revision_height: 1 },
      timeout_timestamp: 10,
    }
  let key =
    packet_keys.packet_commitment_path("transfer", "channel-0", sequence)
  let commitment = packet.commit_packet(packet)
  let old =
    PacketLaneDatum {
      ..empty,
      commitments: [Pair(sequence, commitment)],
      root: sparse_tree.root([Pair(key, commitment)]),
      balances: [Pair(asset, 0)],
    }
  let input_ref =
    OutputReference {
      transaction_id: builtin.integer_to_bytearray(True, 32, sequence),
      output_index: 0,
    }
  let output =
    Output {
      address: address.from_script(lane_policy),
      value: assets.from_asset(
        lane_policy,
        packet_lanes.lane_token_name("transfer", "channel-0", index, 16),
        1,
      )
        |> assets.add("", "", 2000000),
      datum: InlineDatum(old),
      reference_script: None,
    }
  let lane =
    LaneInputUpdate {
      input_ref,
      updates: [
        PacketUpdate { packet_index: 0, siblings: [list.repeat(#"", 64)] },
      ],
    }
  let proof_height = Height { revision_number: 0, revision_height: 10 }
  let operation =
    if refund {
      fuzz.label(@"fuzz.contract.transfer.lane.timeout")
      Timeout {
        packet,
        data,
        proof_height,
        proof_index: 0,
        lane,
        liquidity_refs: [],
      }
    } else {
      fuzz.label(@"fuzz.contract.transfer.lane.ack")
      Acknowledge { packet, proof_height, proof_index: 0, lane }
    }
  let auth: Data =
    AuthorizedOperation {
      channel_token: AuthToken { policy_id: batch_policy, name: "channel" },
      operation,
      history_witness: None,
    }
  let datum: Data = old
  let spend =
    fn(balances) {
      let next = PacketLaneDatum { ..empty, version: old.version + 1, balances }
      packet_lane_guard.packet_lane_guard.spend(
        batch_policy,
        lane_policy,
        Some(datum),
        Lane,
        input_ref,
        Transaction {
          ..transaction.placeholder,
          inputs: [Input { output_reference: input_ref, output }],
          outputs: [Output { ..output, datum: InlineDatum(next) }],
          redeemers: [Pair(Mint(batch_policy), auth)],
        },
      )
    }
  if refund {
    spend([Pair(asset, amount)]) && !spend([Pair(asset, amount + 1)])
  } else {
    spend([]) && !spend([Pair(asset, 0)])
  }
}
