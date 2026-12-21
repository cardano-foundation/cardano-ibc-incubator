use aiken/collection/pairs
use cardano/address.{Credential}
use cardano/certificate.{Certificate}
use cardano/transaction.{OutputReference, Spend, Transaction}
use ibc/core/ics_025_handler_interface/heartbeat.{HeartbeatSchedule}
use ibc/implementation/host_transition
use ibc/migration/auth as migration
use ibc/utils/forwarding

validator host_state(
  administrative_script: ByteArray,
  registry_policy: ByteArray,
  schedule: HeartbeatSchedule,
) {
  withdraw(own_ref: OutputReference, _account: Credential, tx: Transaction) {
    expect Some(raw) = pairs.get_first(tx.redeemers, Spend(own_ref))
    host_transition.validate(
      migration.recovery_registry(tx, registry_policy),
      schedule,
      raw,
      own_ref,
      tx,
    )
  }

  publish(_redeemer: Void, certificate: Certificate, tx: Transaction) {
    forwarding.deregister_implementation(administrative_script, certificate, tx)
  }

  else(_) {
    fail
  }
}
