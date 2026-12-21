use aiken/collection/pairs
use cardano/address.{Credential}
use cardano/certificate.{Certificate}
use cardano/transaction.{OutputReference, Spend, Transaction}
use ibc/core/ics_004/channel_datum.{ChannelDatum}
use ibc/core/ics_004/channel_redeemer.{SpendChannelRedeemer}
use ibc/implementation/spending_channel
use ibc/utils/forwarding
use ibc/utils/validator_utils

validator channel(
  administrative_script: ByteArray,
  host_policy: ByteArray,
  operations: List<ByteArray>,
  packet_config_policy: ByteArray,
) {
  withdraw(
    own_ref: OutputReference,
    _account: Credential,
    transaction: Transaction,
  ) {
    expect Some(raw) = pairs.get_first(transaction.redeemers, Spend(own_ref))
    expect Some(input) = transaction.find_input(transaction.inputs, own_ref)
    expect datum: ChannelDatum = validator_utils.get_inline_datum(input.output)
    expect redeemer: SpendChannelRedeemer = raw
    expect [
      open_ack, open_confirm, close_init, close_confirm, recv, send, timeout,
      ack, prune, upgrade, upgrade_handshake, upgrade_finish,
    ] = operations
    spending_channel.validate(
      True,
      packet_config_policy,
      open_ack,
      open_confirm,
      close_init,
      close_confirm,
      recv,
      send,
      timeout,
      ack,
      prune,
      upgrade,
      upgrade_handshake,
      upgrade_finish,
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
