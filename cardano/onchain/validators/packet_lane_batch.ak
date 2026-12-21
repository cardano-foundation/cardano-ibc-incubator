use aiken/builtin
use aiken/collection/list
use cardano/address.{Script}
use cardano/assets.{PolicyId}
use cardano/transaction.{OutputReference, Transaction}
use ibc/apps/transfer/packet_batch.{
  Acknowledge, AcknowledgeBatch, AuthorizedOperation, Consolidate, Receive,
  Reject, RetireEmpty, RetireLanes, SendBatch, Timeout, TimeoutOnClose,
}
use ibc/auth.{AuthToken}
use ibc/migration/auth as migration
use ibc/migration/types.{
  Phase, Proposed, Replace, Standard, registry_token_name,
}
use ibc/utils/validator_utils

// Only the authenticated registry reference can select a proposal. A send
// whose validity overlaps the cutoff could be included too late.
fn packet_allowed(tx: Transaction, policy: PolicyId, sending: Bool) -> Bool {
  let input =
    migration.unique_input(
      tx.reference_inputs,
      AuthToken { policy_id: policy, name: registry_token_name },
    )
  expect [_,
    _,
    _,
    _,
    _,
    _,
    phase_data,
    emergency,
    _] =
    builtin.un_constr_data(validator_utils.get_inline_datum(input.output)).2nd
  expect [_, _, mask, _] = builtin.un_constr_data(emergency).2nd
  expect migration.permitted(builtin.un_i_data(mask), 1)
  if sending {
    expect phase: Phase = phase_data
    when phase is {
      Proposed { proposal: Replace { mode: Standard, .. }, ready_at, .. } ->
        validator_utils.get_tx_valid_to(tx.validity_range) < ready_at
      _ -> True
    }
  } else {
    True
  }
}

// Canonical transfer packet execution. Channel configuration is read by NFT.
pub type OperationPolicies {
  send: PolicyId,
  acknowledge: PolicyId,
  timeout: PolicyId,
  reject: PolicyId,
  receive: PolicyId,
  timeout_on_close: PolicyId,
  retire: PolicyId,
  funds: PolicyId,
  send_funds: PolicyId,
}

validator packet_lane_batch(
  registry_policy: PolicyId,
  channel_policy: PolicyId,
  policies: OperationPolicies,
) {
  mint(
    authorized: AuthorizedOperation,
    _policy: PolicyId,
    transaction: Transaction,
  ) {
    expect authorized.channel_token.policy_id == channel_policy
    // Terminal lane retirement is authorized separately by the shutdown validator.
    expect
      when authorized.operation is {
        RetireLanes -> True
        SendBatch { .. } -> packet_allowed(transaction, registry_policy, True)
        _ -> packet_allowed(transaction, registry_policy, False)
      }
    let delegate =
      when authorized.operation is {
        SendBatch { .. } -> policies.send
        Acknowledge { .. } | AcknowledgeBatch { .. } -> policies.acknowledge
        Timeout { .. } -> policies.timeout
        Reject { .. } -> policies.reject
        Receive { .. } -> policies.receive
        TimeoutOnClose { .. } -> policies.timeout_on_close
        RetireEmpty { .. } | Consolidate { .. } | RetireLanes -> policies.retire
      }
    let funds_policy =
      when authorized.operation is {
        SendBatch { .. } -> policies.send_funds
        _ -> policies.funds
      }
    expect
      when authorized.operation is {
        SendBatch { .. } |
        Timeout { .. } |
        TimeoutOnClose { .. } |
        Reject { .. } |
        Receive { .. } ->
          validator_utils.require_exact_marker_mint(
            transaction.mint,
            funds_policy,
            "",
            1,
          )
        _ -> True
      }
    validator_utils.require_exact_marker_mint(transaction.mint, delegate, "", 1)
  }

  spend(
    _datum: Option<Data>,
    _redeemer: Void,
    ref: OutputReference,
    transaction: Transaction,
  ) {
    let input = packet_batch.input_at(transaction, ref)
    expect Script(policy) = input.output.address.payment_credential
    when packet_batch.operation(transaction, policy) is {
      Timeout { liquidity_refs, .. } |
      TimeoutOnClose { liquidity_refs, .. } |
      Reject { liquidity_refs, .. } |
      Receive { liquidity_refs, .. } |
      RetireEmpty { liquidity_refs } |
      Consolidate { liquidity_refs, .. } -> list.has(liquidity_refs, ref)
      _ -> False
    }
  }

  else(_) {
    fail
  }
}
