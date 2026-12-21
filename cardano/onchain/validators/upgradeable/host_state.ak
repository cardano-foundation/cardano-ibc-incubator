use aiken/builtin
use cardano/assets
use cardano/transaction.{OutputReference, Transaction}
use ibc/core/ics_025_handler_interface/heartbeat.{HeartbeatSchedule}
use ibc/core/ics_025_handler_interface/host_state as host
use ibc/implementation/host_transition
use ibc/migration/auth as migration

validator host_state(
  registry_policy: ByteArray,
  generation: Int,
  heartbeat_schedule: HeartbeatSchedule,
  shutdown_authority: ByteArray,
  shutdown_host_policy: ByteArray,
) {
  spend(
    // Keep the canonical datum schema in the blueprint for the wire schema lock.
    _datum: Option<host.HostStateDatum>,
    raw: Data,
    own_ref: OutputReference,
    transaction: Transaction,
  ) {
    if migration.is_migration(raw) {
      migration.graduation_witness(transaction, registry_policy)
    } else if migration.is_host_control(raw) {
      expect Some(input) = transaction.find_input(transaction.inputs, own_ref)
      expect
        assets.has_nft(
          input.output.value,
          shutdown_host_policy,
          host.host_state_token_name,
        )
      if raw == builtin.constr_data(9, []) {
        // The immutable NFT policy validates deployer, grace, drained ports and counts.
        assets.quantity_of(
          transaction.mint,
          shutdown_host_policy,
          host.host_state_token_name,
        ) == -1
      } else {
        // The fixed authority authenticates the current registry, HostState and transition.
        migration.host_control_witness(transaction, shutdown_authority)
      }
    } else {
      let registry = migration.recovery_registry(transaction, registry_policy)
      expect registry.current.generation == generation
      host_transition.validate(
        registry,
        heartbeat_schedule,
        raw,
        own_ref,
        transaction,
      )
    }
  }

  else(_) {
    fail
  }
}
