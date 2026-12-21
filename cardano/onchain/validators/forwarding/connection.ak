use aiken/collection/pairs
use cardano/address.{Credential}
use cardano/certificate.{Certificate}
use cardano/transaction.{OutputReference, Spend, Transaction}
use ibc/core/ics_003_connection_semantics/connection_datum.{ConnectionDatum}
use ibc/core/ics_003_connection_semantics/connection_redeemer.{
  SpendConnectionRedeemer,
}
use ibc/implementation/spending_connection
use ibc/utils/forwarding
use ibc/utils/validator_utils

validator connection(
  administrative_script: ByteArray,
  host_policy: ByteArray,
  client_policy: ByteArray,
  proof_policy: ByteArray,
) {
  withdraw(
    own_ref: OutputReference,
    _account: Credential,
    transaction: Transaction,
  ) {
    expect Some(raw) = pairs.get_first(transaction.redeemers, Spend(own_ref))
    expect Some(input) = transaction.find_input(transaction.inputs, own_ref)
    expect datum: ConnectionDatum =
      validator_utils.get_inline_datum(input.output)
    expect redeemer: SpendConnectionRedeemer = raw
    spending_connection.validate(
      True,
      client_policy,
      proof_policy,
      host_policy,
      Some(datum),
      redeemer,
      own_ref,
      transaction,
    )
  }

  publish(_redeemer: Void, certificate: Certificate, tx: Transaction) {
    forwarding.deregister_implementation(administrative_script, certificate, tx)
  }

  else(_) {
    fail
  }
}
