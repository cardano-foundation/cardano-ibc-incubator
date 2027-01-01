use aiken/collection/list
use aiken/fuzz
use aiken/interval
use ibc/auth
use ibc/core/ics_025_handler_interface/heartbeat.{HeartbeatSchedule}
use ibc/core/ics_025_handler_interface/host_state.{
  Active, HostState, HostStateControl, HostStateDatum, ModuleRegistration,
  ShuttingDown, validate_create_channel, validate_create_client,
  validate_create_connection, validate_heartbeat, validate_retire_state,
  validate_update_only_root,
}

fn fixture(seed: Int) -> HostStateDatum {
  HostStateDatum {
    state: HostState {
      version: seed,
      ibc_state_root: "old root",
      next_client_sequence: seed + 1,
      next_connection_sequence: seed + 2,
      next_channel_sequence: seed + 3,
      bound_port: [],
      last_update_time: seed,
    },
    nft_policy: "policy",
    deployer: "deployer",
    control: HostStateControl {
      last_heartbeat_time: 0,
      port_registry: [],
      shutdown: Active,
      live_clients: 0,
      live_connections: 0,
      live_channels: 0,
    },
  }
}

test retirement_decrements_only_the_selected_live_count() {
  let initial = fixture(0)
  let old =
    HostStateDatum {
      ..initial,
      control: HostStateControl {
        ..initial.control,
        live_clients: 1,
        live_connections: 1,
        live_channels: 1,
      },
    }
  let next =
    HostStateDatum {
      ..old,
      state: HostState { ..old.state, version: old.state.version + 1 },
      control: HostStateControl { ..old.control, live_clients: 0 },
    }
  and {
    validate_retire_state(old, next, 0),
    !validate_retire_state(old, next, 1),
    !validate_retire_state(old, next, 2),
    !validate_retire_state(old, next, 3),
    !validate_retire_state(next, next, 0),
  }
}

fn rejects_protected_field_changes(
  old: HostStateDatum,
  new: HostStateDatum,
  validate: fn(HostStateDatum, HostStateDatum) -> Bool,
) -> Bool {
  and {
    validate(old, new),
    list.all(
      [
        HostStateDatum { ..new, nft_policy: "different policy" },
        HostStateDatum { ..new, deployer: "different deployer" },
        HostStateDatum {
          ..new,
          control: HostStateControl {
            ..new.control,
            port_registry: [
              Pair(
                "transfer",
                ModuleRegistration {
                  module_script_hash: "module",
                  port_token: auth.AuthToken { policy_id: "port", name: "port" },
                  module_token: auth.AuthToken {
                    policy_id: "module",
                    name: "module",
                  },
                },
              ),
            ],
          },
        },
        HostStateDatum {
          ..new,
          control: HostStateControl {
            ..new.control,
            shutdown: ShuttingDown { initiated_at: 0, grace_period_end: 1 },
          },
        },
        HostStateDatum {
          ..new,
          state: HostState { ..new.state, version: old.state.version },
        },
        HostStateDatum {
          ..new,
          state: HostState { ..new.state, bound_port: [1] },
        },
        HostStateDatum {
          ..new,
          state: HostState {
            ..new.state,
            next_client_sequence: new.state.next_client_sequence + 1,
          },
        },
        HostStateDatum {
          ..new,
          state: HostState {
            ..new.state,
            next_connection_sequence: new.state.next_connection_sequence + 1,
          },
        },
        HostStateDatum {
          ..new,
          state: HostState {
            ..new.state,
            next_channel_sequence: new.state.next_channel_sequence + 1,
          },
        },
      ],
      fn(changed) { !validate(old, changed) },
    ),
  }
}

fn created_client(updated: HostStateDatum) -> HostStateDatum {
  HostStateDatum {
    ..updated,
    state: HostState {
      ..updated.state,
      next_client_sequence: updated.state.next_client_sequence + 1,
    },
    control: HostStateControl {
      ..updated.control,
      live_clients: updated.control.live_clients + 1,
    },
  }
}

fn created_connection(updated: HostStateDatum) -> HostStateDatum {
  HostStateDatum {
    ..updated,
    state: HostState {
      ..updated.state,
      next_connection_sequence: updated.state.next_connection_sequence + 1,
    },
    control: HostStateControl {
      ..updated.control,
      live_connections: updated.control.live_connections + 1,
    },
  }
}

fn created_channel(updated: HostStateDatum) -> HostStateDatum {
  HostStateDatum {
    ..updated,
    state: HostState {
      ..updated.state,
      next_channel_sequence: updated.state.next_channel_sequence + 1,
    },
    control: HostStateControl {
      ..updated.control,
      live_channels: updated.control.live_channels + 1,
    },
  }
}

test sequence_transitions_preserve_protected_fields(seed via fuzz.int()) {
  fuzz.label(@"fuzz.unit.host.state.protected_fields")
  let old = fixture(seed)
  // Root and time can change independently of these field checks. The spending
  // validator separately verifies the root against the operation's witnesses.
  let updated =
    HostStateDatum {
      ..old,
      state: HostState {
        ..old.state,
        version: old.state.version + 1,
        ibc_state_root: "new root",
        last_update_time: seed + 100,
      },
    }
  and {
    rejects_protected_field_changes(old, updated, validate_update_only_root),
    rejects_protected_field_changes(
      old,
      created_client(updated),
      validate_create_client,
    ),
    rejects_protected_field_changes(
      old,
      created_connection(updated),
      validate_create_connection,
    ),
    rejects_protected_field_changes(
      old,
      created_channel(updated),
      validate_create_channel,
    ),
  }
}

fn shutting_down(datum: HostStateDatum, at: Int) -> HostStateDatum {
  HostStateDatum {
    ..datum,
    control: HostStateControl {
      ..datum.control,
      shutdown: ShuttingDown { initiated_at: at, grace_period_end: at + 1 },
    },
  }
}

test shutdown_permits_root_updates_but_no_creation(seed via fuzz.int()) {
  fuzz.label(@"fuzz.unit.host.state.shutdown")
  let old = fixture(seed)
  let updated =
    HostStateDatum {
      ..old,
      state: HostState {
        ..old.state,
        version: old.state.version + 1,
        ibc_state_root: "new root",
      },
    }
  let client = created_client(updated)
  let connection = created_connection(updated)
  let channel = created_channel(updated)
  let stopped = shutting_down(old, seed)
  and {
    validate_update_only_root(old, updated),
    validate_update_only_root(stopped, shutting_down(updated, seed)),
    validate_create_client(old, client),
    !validate_create_client(stopped, shutting_down(client, seed)),
    validate_create_connection(old, connection),
    !validate_create_connection(stopped, shutting_down(connection, seed)),
    validate_create_channel(old, channel),
    !validate_create_channel(stopped, shutting_down(channel, seed)),
  }
}

fn heartbeat_after(old: HostStateDatum, from: Int, to: Int) -> Bool {
  let next =
    HostStateDatum {
      ..old,
      state: HostState {
        ..old.state,
        version: old.state.version + 1,
        last_update_time: to,
      },
      control: HostStateControl { ..old.control, last_heartbeat_time: to },
    }
  validate_heartbeat(
    old,
    next,
    interval.between(from, to),
    HeartbeatSchedule { epoch_origin_ms: 0, epoch_length_ms: 432_000_000 },
  )
}

test heartbeat_rejects_early_and_repeated_epochs_but_allows_late_retries() {
  let old = fixture(0)
  let previous =
    HostStateDatum {
      ..old,
      control: HostStateControl {
        ..old.control,
        last_heartbeat_time: 216_001_000,
      },
    }
  and {
    !heartbeat_after(old, 216_000_000 - 1, 216_001_000),
    heartbeat_after(old, 216_000_000, 216_001_000),
    heartbeat_after(old, 400_000_000, 400_001_000),
    !heartbeat_after(previous, 400_000_000, 400_001_000),
    heartbeat_after(previous, 648_000_000, 648_001_000),
    !heartbeat_after(previous, 864_000_000 - 1, 864_000_001),
    heartbeat_after(
      HostStateDatum {
        ..old,
        state: HostState { ..old.state, last_update_time: 999_999_999_999 },
      },
      216_000_000,
      216_001_000,
    ),
  }
}

test heartbeat_rejects_unbounded_future_clock_and_wide_windows() {
  let old = fixture(0)
  let next =
    HostStateDatum {
      ..old,
      state: HostState {
        ..old.state,
        version: old.state.version + 1,
        last_update_time: 2_000,
      },
      control: HostStateControl {
        ..old.control,
        last_heartbeat_time: 999_999_999_999,
      },
    }
  and {
    !validate_heartbeat(
      old,
      next,
      interval.between(216_000_000, 216_001_000),
      HeartbeatSchedule { epoch_origin_ms: 0, epoch_length_ms: 432_000_000 },
    ),
    !heartbeat_after(old, 0, 120_001),
    !heartbeat_after(old, -1, 1_000),
    !heartbeat_after(old, 1_000, 1_000),
  }
}

test heartbeat_requires_finite_bounds() fail {
  let old = fixture(0)
  validate_heartbeat(
    old,
    old,
    interval.everything,
    HeartbeatSchedule { epoch_origin_ms: 0, epoch_length_ms: 432_000_000 },
  )
}

test ordinary_operations_cannot_reset_the_heartbeat_clock() {
  let old = fixture(0)
  let next =
    HostStateDatum {
      ..old,
      state: HostState { ..old.state, version: old.state.version + 1 },
      control: HostStateControl { ..old.control, last_heartbeat_time: 1_000 },
    }
  !validate_update_only_root(old, next)
}
