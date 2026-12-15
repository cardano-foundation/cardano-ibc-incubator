import { Data } from "@lucid-evolution/lucid";

export const AuthTokenSchema = Data.Object({
  policy_id: Data.Bytes(),
  name: Data.Bytes(),
});
export type AuthToken = Data.Static<typeof AuthTokenSchema>;
export const AuthToken = AuthTokenSchema as unknown as AuthToken;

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

const SiblingHashesSchema = Data.Array(Data.Bytes());

const CreateClientSchema = Data.Object({
  client_state_siblings: SiblingHashesSchema,
  consensus_state_siblings: SiblingHashesSchema,
});

const CreateConnectionSchema = Data.Object({
  connection_siblings: SiblingHashesSchema,
});

const CreateChannelSchema = Data.Object({
  channel_siblings: SiblingHashesSchema,
  next_sequence_send_siblings: SiblingHashesSchema,
  next_sequence_recv_siblings: SiblingHashesSchema,
  next_sequence_ack_siblings: SiblingHashesSchema,
});

const BindPortSchema = Data.Object({
  port_id: Data.Bytes(),
  registration: ModuleRegistrationSchema,
  port_siblings: SiblingHashesSchema,
});

const UpdateClientSchema = Data.Object({
  client_state_siblings: SiblingHashesSchema,
  consensus_state_siblings: SiblingHashesSchema,
});

const UpdateChannelSchema = Data.Object({
  channel_siblings: SiblingHashesSchema,
});

const HandlePacketSchema = Data.Object({
  channel_siblings: SiblingHashesSchema,
  next_sequence_send_siblings: SiblingHashesSchema,
  next_sequence_recv_siblings: SiblingHashesSchema,
  next_sequence_ack_siblings: SiblingHashesSchema,
  packet_commitment_siblings: SiblingHashesSchema,
  packet_receipt_siblings: SiblingHashesSchema,
  packet_acknowledgement_siblings: SiblingHashesSchema,
});

const EnterShutdownSchema = Data.Object({
  grace_period_end: Data.Integer(),
});

export const HostStateRedeemerSchema = Data.Enum([
  Data.Object({ CreateClient: CreateClientSchema }),
  Data.Object({ CreateConnection: CreateConnectionSchema }),
  Data.Object({ CreateChannel: CreateChannelSchema }),
  Data.Object({ BindPort: BindPortSchema }),
  Data.Object({ UpdateClient: UpdateClientSchema }),
  Data.Object({ UpdateConnection: CreateConnectionSchema }),
  Data.Object({ UpdateChannel: UpdateChannelSchema }),
  Data.Object({ HandlePacket: HandlePacketSchema }),
  Data.Object({ EnterShutdown: EnterShutdownSchema }),
  Data.Literal("FinalizeShutdown"),
  Data.Literal("Heartbeat"),
  Data.Literal("AuthorizeFinalization"),
  Data.Object({
    RetireState: Data.Object({
      kind: Data.Integer(),
      token_name: Data.Bytes(),
    }),
  }),
  Data.Literal("UpgradeChannel"),
  Data.Literal("EnableMintLock"),
  Data.Literal("ProposeMintUnlock"),
  Data.Literal("ApplyMintUnlock"),
]);

export type HostStateRedeemer = Data.Static<typeof HostStateRedeemerSchema>;
export const HostStateRedeemer =
  HostStateRedeemerSchema as unknown as HostStateRedeemer;
