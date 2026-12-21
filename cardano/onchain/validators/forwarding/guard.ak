use aiken/builtin
use aiken/collection/list
use aiken/collection/pairs
use cardano/address.{Script}
use cardano/assets
use cardano/transaction.{OutputReference, Spend, Transaction, Withdraw}
use ibc/auth.{AuthToken}
use ibc/core/ics_003_connection_semantics/connection_datum.{ConnectionDatum}
use ibc/core/ics_004/channel_datum.{ChannelDatum}
use ibc/core/ics_025_handler_interface/host_state as host
use ibc/migration/auth as migration
use ibc/migration/types.{registry_token_name}
use ibc/native_value
use ibc/utils/validator_utils

// The role and the unique deployment token are fixed when this script is
// applied. A withdrawal names one actual spend. A second spend of the same
// role cannot reuse that witness, even if it copies the datum or redeemer.
fn dispatch(
  registry_policy: ByteArray,
  role: Int,
  restriction: Int,
  own_ref: OutputReference,
  tx: Transaction,
) -> Bool {
  // A reference to the one-shot NFT is sufficient. Only client recovery
  // spends it in the same transaction as an ordinary role.
  let registry =
    when
      list.find(
        tx.reference_inputs,
        fn(input) {
          native_value.quantity_of(
            input.output.value,
            registry_policy,
            registry_token_name,
          ) == 1
        },
      )
    is {
      Some(reference) -> reference
      None -> {
        expect role <= 1
        let input =
          migration.unique_input(
            tx.inputs,
            AuthToken { policy_id: registry_policy, name: registry_token_name },
          )
        let recovery: Data = types.ExecuteClientRecovery
        expect
          pairs.get_first(tx.redeemers, Spend(input.output_reference)) == Some(
            recovery,
          )
        input
      }
    }
  // Only the registry spending and minting scripts can create this inline datum.
  expect [_,
    _,
    _,
    _,
    _,
    current,
    _,
    emergency,
    _] =
    builtin.un_constr_data(validator_utils.get_inline_datum(registry.output)).2nd
  expect [_, _, _, implementations] = builtin.un_constr_data(current).2nd
  expect [_, _, mask, _] = builtin.un_constr_data(emergency).2nd
  expect Some(hash) = list.at(builtin.un_list_data(implementations), role)
  let restrictions = builtin.un_i_data(mask)
  expect
    if restriction == 3 {
      migration.permitted(restrictions, 1) && migration.permitted(
        restrictions,
        2,
      )
    } else {
      migration.permitted(restrictions, restriction)
    }
  let credential = Script(builtin.un_b_data(hash))
  // Withdrawals and redeemers are ledger maps, unique by credential and purpose.
  expect pairs.get_first(tx.withdrawals, credential) == Some(0)
  expect Some(witness) = pairs.get_first(tx.redeemers, Withdraw(credential))
  if role == types.transfer_role {
    // Retirement can reclaim a root and its shard together. The implementation
    // must validate every listed input. Each guard checks its own inclusion.
    let ref: Data = own_ref
    list.has(builtin.un_list_data(witness), ref)
  } else {
    let ref: Data = own_ref
    witness == ref
  }
}

validator client(registry_policy: ByteArray) {
  spend(
    _datum: Option<Data>,
    _raw: Data,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    dispatch(registry_policy, types.client_role, 2, own_ref, tx)
  }

  else(_) {
    fail
  }
}

validator connection(registry_policy: ByteArray) {
  spend(
    _datum: Option<ConnectionDatum>,
    _raw: Data,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    dispatch(registry_policy, types.connection_role, 1, own_ref, tx)
  }

  else(_) {
    fail
  }
}

validator channel(registry_policy: ByteArray) {
  spend(
    _datum: Option<ChannelDatum>,
    _raw: Data,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    dispatch(registry_policy, types.channel_role, 1, own_ref, tx)
  }

  else(_) {
    fail
  }
}

validator transfer(registry_policy: ByteArray) {
  spend(
    _datum: Option<Data>,
    _raw: Data,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    dispatch(registry_policy, types.transfer_role, 1, own_ref, tx)
  }

  else(_) {
    fail
  }
}

validator host_guard(
  registry_policy: ByteArray,
  authority: ByteArray,
  host_policy: ByteArray,
) {
  spend(
    _datum: Option<host.HostStateDatum>,
    raw: Data,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    if migration.is_migration(raw) {
      migration.graduation_witness(tx, registry_policy)
    } else if migration.is_host_control(raw) {
      expect Some(input) = transaction.find_input(tx.inputs, own_ref)
      expect
        assets.has_nft(
          input.output.value,
          host_policy,
          host.host_state_token_name,
        )
      if raw == builtin.constr_data(9, []) {
        assets.quantity_of(tx.mint, host_policy, host.host_state_token_name) == -1
      } else {
        migration.host_control_witness(tx, authority)
      }
    } else {
      let tag = builtin.un_constr_data(raw).1st
      let restriction =
        when tag is {
          0 -> 3
          10 -> 4
          4 -> 2
          _ -> 1
        }
      dispatch(registry_policy, types.host_role, restriction, own_ref, tx)
    }
  }

  else(_) {
    fail
  }
}
