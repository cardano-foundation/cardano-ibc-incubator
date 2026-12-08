import { Data } from "@lucid-evolution/lucid";
import { ModuleRegistrationSchema } from "./HostState.ts";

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
