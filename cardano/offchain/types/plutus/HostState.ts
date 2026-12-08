import { Data } from "@lucid-evolution/lucid";
import { AuthTokenSchema } from "./AuthToken.ts";

export const ModuleRegistrationSchema = Data.Object({
  module_script_hash: Data.Bytes(),
  port_token: AuthTokenSchema,
  module_token: AuthTokenSchema,
});

export type ModuleRegistration = Data.Static<typeof ModuleRegistrationSchema>;
export const ModuleRegistration =
  ModuleRegistrationSchema as unknown as ModuleRegistration;

export const ShutdownStateSchema = Data.Enum([
  Data.Literal("Active"),
  Data.Object({
    ShuttingDown: Data.Object({
      initiated_at: Data.Integer(),
      grace_period_end: Data.Integer(),
    }),
  }),
  Data.Literal("MintLocked"),
  Data.Object({
    MintUnlockPending: Data.Object({
      ready_at: Data.Integer(),
      registry_nonce: Data.Integer(),
      emergency_epoch: Data.Integer(),
    }),
  }),
]);

export type ShutdownState = Data.Static<typeof ShutdownStateSchema>;
export const ShutdownState = ShutdownStateSchema as unknown as ShutdownState;

export function isShuttingDown(
  mode: ShutdownState,
): mode is Extract<ShutdownState, { ShuttingDown: unknown }> {
  return typeof mode === "object" && "ShuttingDown" in mode;
}

// HostState - STT Architecture
//
// Represents the canonical IBC host state maintained in a single UTXO
// identified by the IBC Host State NFT.
//
// STT Properties:
// - Exactly one HostState UTXO exists at any time (enforced by NFT uniqueness)
// - Version increments monotonically (prevents replay/rollback)
// - ibc_state_root is the ICS-23 Merkle commitment to all IBC state
// - NFT traces complete state history
export const HostStateSchema = Data.Object({
  version: Data.Integer(), // Monotonic version counter
  ibc_state_root: Data.Bytes(), // 32-byte ICS-23 Merkle root
  next_client_sequence: Data.Integer(),
  next_connection_sequence: Data.Integer(),
  next_channel_sequence: Data.Integer(),
  // Legacy ABI padding expected by the light client already shipped by Injective.
  bound_port: Data.Array(Data.Integer()),
  last_update_time: Data.Integer(), // Unix epoch milliseconds
});

export type HostState = Data.Static<typeof HostStateSchema>;
export const HostState = HostStateSchema as unknown as HostState;

export const HostStateControlSchema = Data.Object({
  port_registry: Data.Map(Data.Bytes(), ModuleRegistrationSchema),
  shutdown: ShutdownStateSchema,
  live_clients: Data.Integer(),
  live_connections: Data.Integer(),
  live_channels: Data.Integer(),
  last_heartbeat_time: Data.Integer(),
});

export type HostStateControl = Data.Static<typeof HostStateControlSchema>;
export const HostStateControl =
  HostStateControlSchema as unknown as HostStateControl;

// HostStateDatum wraps the state with the NFT policy for verification
export const HostStateDatumSchema = Data.Object({
  state: HostStateSchema,
  nft_policy: Data.Bytes(), // Policy ID of the IBC Host State NFT
  deployer: Data.Bytes(),
  // The fourth field is opaque to Injective's decoder and Cardano-controlled.
  control: HostStateControlSchema,
});

export type HostStateDatum = Data.Static<typeof HostStateDatumSchema>;
export const HostStateDatum = HostStateDatumSchema as unknown as HostStateDatum;
