use aiken/collection/list
use aiken/collection/pairs
use cardano/address.{Credential}
use cardano/certificate.{Certificate}
use cardano/transaction.{OutputReference, Spend, Transaction}
use ibc/auth.{AuthToken}
use ibc/core/ics_005/types/ibc_module_redeemer.{IBCModuleRedeemer}
use ibc/implementation/spending_transfer_module
use ibc/utils/forwarding

validator transfer(
  host_policy: ByteArray,
  channel_policy: ByteArray,
  escrow_policy: ByteArray,
  port_token: AuthToken,
  module_token: AuthToken,
  voucher_policy: ByteArray,
  shutdown_hash: ByteArray,
) {
  withdraw(
    refs: List<OutputReference>,
    _account: Credential,
    transaction: Transaction,
  ) {
    expect refs != [] && list.length(refs) <= 2 && list.unique(refs) == refs
    list.all(
      refs,
      fn(own_ref) {
        expect Some(raw) =
          pairs.get_first(transaction.redeemers, Spend(own_ref))
        expect redeemer: IBCModuleRedeemer = raw
        spending_transfer_module.validate(
          True,
          port_token,
          module_token,
          "transfer",
          escrow_policy,
          channel_policy,
          voucher_policy,
          host_policy,
          shutdown_hash,
          None,
          redeemer,
          own_ref,
          transaction,
        )
      },
    )
  }

  publish(_redeemer: Void, certificate: Certificate, tx: Transaction) {
    forwarding.deregister_implementation(shutdown_hash, certificate, tx)
  }

  else(_) {
    fail
  }
}
