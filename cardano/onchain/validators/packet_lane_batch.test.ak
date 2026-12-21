use aiken/interval
use cardano/address.{from_script}
use cardano/assets
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}
use ibc/apps/transfer/packet_batch.{
  Acknowledge, AcknowledgeBatch, AuthorizedOperation, BatchOperation, Receive,
  SendBatch,
}
use ibc/apps/transfer/types/fungible_token_packet_data.{FungibleTokenPacketData}
use ibc/auth.{AuthToken}
use ibc/client/ics_007_tendermint_client/height.{Height}
use ibc/core/ics_004/types/packet.{Packet}
use ibc/migration/types.{
  Authority, Emergency, FixedIdentity, Governance, Implementation, Phase,
  Proposed, Ready, Registry, Repair, Replace, Standard, UpgradeMode,
  registry_token_name,
}
use packet_lane_batch.{OperationPolicies}

const channel_policy =
  #"11111111111111111111111111111111111111111111111111111111"

const batch_policy = #"22222222222222222222222222222222222222222222222222222222"

const policies =
  OperationPolicies {
    send: #"33333333333333333333333333333333333333333333333333333333",
    acknowledge: #"44444444444444444444444444444444444444444444444444444444",
    timeout: #"55555555555555555555555555555555555555555555555555555555",
    reject: #"66666666666666666666666666666666666666666666666666666666",
    receive: #"77777777777777777777777777777777777777777777777777777777",
    timeout_on_close: #"88888888888888888888888888888888888888888888888888888888",
    retire: #"99999999999999999999999999999999999999999999999999999999",
    funds: #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    send_funds: #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  }

fn acknowledgement() -> BatchOperation {
  Acknowledge {
    packet: Packet {
      sequence: 1,
      source_port: "transfer",
      source_channel: "channel-0",
      destination_port: "transfer",
      destination_channel: "channel-7",
      data: "packet",
      timeout_height: Height { revision_number: 0, revision_height: 0 },
      timeout_timestamp: 1,
    },
    proof_height: Height { revision_number: 1, revision_height: 10 },
    proof_index: 0,
    lane: packet_batch.LaneInputUpdate {
      input_ref: transaction.OutputReference {
        transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
        output_index: 0,
      },
      updates: [],
    },
  }
}

fn dispatch(op: BatchOperation, mint: assets.Value) -> Bool {
  dispatch_with_registry(op, mint, Ready, 0)
}

fn dispatch_with_registry(
  op: BatchOperation,
  mint: assets.Value,
  phase: Phase,
  mask: Int,
) -> Bool {
  let policy = batch_policy
  let token = AuthToken { policy_id: policy, name: registry_token_name }
  let address = from_script(policy)
  let registry =
    Registry {
      token,
      host_policy: policy,
      identity: FixedIdentity {
        client_policy: policy,
        connection_policy: policy,
        channel_policy,
        escrow_policy: policy,
        reference_holder: address,
      },
      governance: Governance {
        signers: [channel_policy],
        quorum: 1,
        delay_ms: 86_400_000,
      },
      nonce: 0,
      current: Implementation {
        generation: 1,
        addresses: [address],
        compatibility: #"",
        implementations: [],
      },
      phase,
      emergency: Emergency {
        authority: Authority { signers: [policy], quorum: 1 },
        epoch: 0,
        mask,
        restoration: None,
      },
      approval_authority: policy,
    }
  let reference =
    Input {
      output_reference: OutputReference {
        transaction_id: batch_policy,
        output_index: 0,
      },
      output: Output {
        address: from_script(policy),
        value: assets.from_asset(policy, registry_token_name, 1),
        datum: InlineDatum(registry),
        reference_script: None,
      },
    }
  packet_lane_batch.packet_lane_batch.mint(
    policy,
    channel_policy,
    policies,
    AuthorizedOperation {
      channel_token: AuthToken { policy_id: channel_policy, name: "channel" },
      operation: op,
      history_witness: None,
    },
    batch_policy,
    Transaction {
      ..placeholder,
      mint,
      reference_inputs: [reference],
      validity_range: interval.between(10, 20),
    },
  )
}

fn pending(mode: UpgradeMode, ready_at: Int) -> Phase {
  Proposed {
    checked_lanes: 0,
    proposal: Replace {
      mode,
      source_generation: 1,
      nonce: 1,
      target: Implementation {
        generation: 2,
        addresses: [],
        compatibility: #"",
        implementations: [],
      },
    },
    ready_at,
    expires_at: 100,
  }
}

fn send_with_proposal(mode: UpgradeMode, ready_at: Int) -> Bool {
  dispatch_with_registry(
    SendBatch {
      sequencer_ref: OutputReference {
        transaction_id: batch_policy,
        output_index: 0,
      },
      intents: [],
      packets: [],
      lanes: [],
    },
    assets.from_asset(policies.send, "", 1)
      |> assets.add(policies.send_funds, "", 1),
    pending(mode, ready_at),
    0,
  )
}

test send_window_ends_before_standard_cutoff() {
  send_with_proposal(Standard, 21)
}

test send_window_must_not_overlap_standard_cutoff() fail {
  send_with_proposal(Standard, 15)
}

test repair_does_not_pause_new_sends() {
  send_with_proposal(Repair, 1)
}

test packet_settlement_continues_during_drain() {
  let phase = pending(Standard, 1)
  dispatch_with_registry(
    acknowledgement(),
    assets.from_asset(policies.acknowledge, "", 1),
    phase,
    0,
  )
}

test packet_settlement_respects_emergency_traffic_hold() fail {
  dispatch_with_registry(
    acknowledgement(),
    assets.from_asset(policies.acknowledge, "", 1),
    Ready,
    1,
  )
}

test successful_acknowledgement_dispatch_needs_no_funds_policy() {
  dispatch(acknowledgement(), assets.from_asset(policies.acknowledge, "", 1))
}

test successful_acknowledgement_batch_dispatch_needs_no_funds_policy() {
  dispatch(
    AcknowledgeBatch { packets: [acknowledgement(), acknowledgement()] },
    assets.from_asset(policies.acknowledge, "", 1),
  )
}

test successful_acknowledgement_dispatch_requires_its_verifier() {
  !dispatch(acknowledgement(), assets.from_asset(policies.funds, "", 1))
}

test successful_acknowledgement_dispatch_rejects_extra_verifier_assets() {
  !dispatch(
    acknowledgement(),
    assets.from_asset(policies.acknowledge, "", 1)
      |> assets.add(policies.acknowledge, "extra", 1),
  )
}

test send_dispatch_still_requires_its_funds_policy() fail {
  expect _ =
    dispatch(
      SendBatch {
        sequencer_ref: transaction.OutputReference {
          transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
          output_index: 0,
        },
        intents: [],
        packets: [],
        lanes: [],
      },
      assets.from_asset(policies.send, "", 1),
    )
}

test receive_dispatch_still_requires_its_funds_policy() fail {
  expect Acknowledge { packet, proof_height, proof_index, lane } =
    acknowledgement()
  expect _ =
    dispatch(
      Receive {
        packet,
        proof_height,
        proof_index,
        lane,
        data: FungibleTokenPacketData {
          denom: "lovelace",
          amount: "1",
          sender: "sender",
          receiver: "receiver",
          memo: "",
        },
        liquidity_refs: [],
      },
      assets.from_asset(policies.receive, "", 1),
    )
}
