import { forwardSpend } from "../../../../packages/cardano-ibc-tx-builder-runtime/src/migrationRuntime.ts";
import {
  deploymentHeartbeatSchedule,
  heartbeatScheduleData,
} from "../heartbeat-schedule.ts";
import { CHANNEL_OPERATION_NAMES } from "../migration-plan.ts";
import { governedHostFixture } from "./governed-host.ts";
import { clientRegistryData } from "../client-registry.ts";
import {
  applyDoubleCborEncoding,
  Constr,
  credentialToAddress,
  Data,
  fromHex,
  fromText,
  Lucid,
  PROTOCOL_PARAMETERS_DEFAULT,
  type Script,
  SLOT_CONFIG_NETWORK,
  toHex,
  type UTxO,
  validatorToRewardAddress,
} from "@lucid-evolution/lucid";
import { Emulator, generateEmulatorAccount } from "@lucid-evolution/provider";
import { createCardanoScalusEvaluator } from "../scalus-evaluator.ts";
import {
  buildChannelValidators,
  DeploymentIbcTree,
  GENERIC_MODULE_SPEND_VALIDATOR_TITLE,
} from "../deployment.ts";
import {
  generatePortTokenName,
  generateTokenName,
  readValidator,
} from "../utils.ts";
import { HostStateDatum, HostStateRedeemer } from "../../types/index.ts";

// Keep emulator transaction limits aligned with the sole local provisioner.
const devkitParameters = new Map(
  Deno.readTextFileSync(
    new URL(
      "../../../../chains/cardano/devkit/node.properties",
      import.meta.url,
    ),
  ).split(/\r?\n/).filter((line) => line.includes("=")).map((line) => {
    const [key, value] = line.split("=");
    return [key, Number(value)] as const;
  }),
);
function localLimit(name: string): number {
  const value = devkitParameters.get(name);
  if (value === undefined || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Invalid DevKit transaction limit: ${name}`);
  }
  return value;
}

// These are complete, balanced transactions evaluated by Lucid's phase-two
// evaluator. Every script witness comes from the production Aiken blueprint;
// the emulator only seeds the authenticated state preceding each action.
const record = (...fields: Data[]) => new Constr(0, fields);
const variant = (index: number, ...fields: Data[]) => new Constr(index, fields);
const encode = (data: Data) => Data.to(data);
const hash = (byte: string) => byte.repeat(28);
const HEIGHT = record(1n, 10n);
const ZERO_HEIGHT = record(0n, 0n);
export interface ChannelParameters {
  channelSequence: number;
  clientSequence: number;
  connectionSequence: number;
  remoteChannelSequence: number;
  remoteConnectionSequence: number;
  port: string;
  remotePort: string;
  version: string;
  ordered: boolean;
  clientType: string;
  useLongClientType: boolean;
  reverseClientRegistry: boolean;
  reverseClientReferences: boolean;
}

export const defaultChannelParameters: ChannelParameters = {
  channelSequence: 0,
  clientSequence: 0,
  connectionSequence: 0,
  remoteChannelSequence: 7,
  remoteConnectionSequence: 2,
  port: "mock",
  remotePort: "remote",
  version: "mock-version",
  ordered: true,
  clientType: "07-tendermint",
  useLongClientType: false,
  reverseClientRegistry: false,
  reverseClientReferences: false,
};

export type ChannelMutation =
  | "none"
  | "missing_marker"
  | "extra_marker"
  | "wrong_marker_name"
  | "host_ada_sweep"
  | "channel_ada_sweep"
  | "host_asset_sweep"
  | "channel_asset_sweep"
  | "wrong_client_script"
  | "wrong_client_policy"
  | "wrong_client_datum_token"
  | "wrong_client_sequence"
  | "proof_from_other_client"
  | "missing_client_verifier";

export const channelActions = [
  {
    name: "ChanOpenInit",
    create: true,
    before: 0,
    after: 1,
    callback: 0,
    proofState: 0,
  },
  {
    name: "ChanOpenTry",
    create: true,
    before: 0,
    after: 2,
    callback: 1,
    proofState: 1,
  },
  {
    name: "ChanOpenAck",
    policy: "chan_open_ack",
    before: 1,
    after: 3,
    callback: 2,
    proofState: 2,
  },
  {
    name: "ChanOpenConfirm",
    policy: "chan_open_confirm",
    before: 2,
    after: 3,
    callback: 3,
    proofState: 3,
  },
  {
    name: "ChanCloseInit",
    policy: "chan_close_init",
    before: 3,
    after: 4,
    callback: 4,
    proofState: 0,
  },
  {
    name: "ChanCloseConfirm",
    policy: "chan_close_confirm",
    before: 3,
    after: 4,
    callback: 5,
    proofState: 4,
  },
] as const;
export type ChannelAction = typeof channelActions[number];

function varint(value: number): string {
  const bytes: number[] = [];
  do {
    const next = value & 0x7f;
    value = Math.floor(value / 128);
    bytes.push(next | (value > 0 ? 0x80 : 0));
  } while (value > 0);
  return toHex(new Uint8Array(bytes));
}

const bytesField = (field: number, value: string) =>
  value.length === 0
    ? ""
    : varint(field * 8 + 2) + varint(value.length / 2) + value;

// Counterparty channel ends are protobuf-encoded for ICS-23 membership.
// Cardano's own HostState tree below commits Aiken's Plutus Data encoding instead.
function counterpartyChannelBytes(
  action: ChannelAction,
  parameters: ChannelParameters,
): string {
  const PORT = parameters.port;
  const CHANNEL = `channel-${parameters.channelSequence}`;
  const REMOTE_CONNECTION = `connection-${parameters.remoteConnectionSequence}`;
  const VERSION = parameters.version;
  const counterparty = bytesField(1, fromText(PORT)) +
    bytesField(2, action.name === "ChanOpenTry" ? "" : fromText(CHANNEL));
  return "08" + varint(action.proofState) + "10" +
    varint(parameters.ordered ? 2 : 1) +
    bytesField(3, counterparty) +
    bytesField(4, fromText(REMOTE_CONNECTION)) +
    bytesField(5, fromText(VERSION));
}

async function sha256(hex: string): Promise<string> {
  return toHex(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new Uint8Array(fromHex(hex))),
    ),
  );
}

const leaf = (prefix: string) => record(1n, 0n, 1n, 1n, prefix);
const proofSpecs = [
  record(
    leaf("00"),
    record([0n, 1n], 33n, 4n, 12n, "", 1n),
    0n,
    0n,
    variant(0),
  ),
  record(leaf("00"), record([0n, 1n], 32n, 1n, 1n, "", 1n), 0n, 0n, variant(0)),
];

export async function membershipProof(key: string, value: string) {
  const makeLeaf = async (prefix: string, key: string, value: string) =>
    await sha256(
      prefix + varint(key.length / 2) + key + "20" + await sha256(value),
    );
  const innerRoot = await makeLeaf("000202", key, value);
  const root = await makeLeaf("00", fromText("ibc"), innerRoot);
  const existence = (key: string, value: string, prefix: string) =>
    record(variant(0, record(key, value, leaf(prefix), [])));
  return {
    root,
    proof: record([
      existence(key, value, "000202"),
      existence(fromText("ibc"), innerRoot, "00"),
    ]),
  };
}

export async function channelFixture(
  action: ChannelAction,
  parameters: ChannelParameters = defaultChannelParameters,
  mutation: ChannelMutation = "none",
  clock?: { time: number; slot: number },
) {
  const PORT = parameters.port;
  const CHANNEL = `channel-${parameters.channelSequence}`;
  const REMOTE_PORT = parameters.remotePort;
  const REMOTE_CHANNEL = `channel-${parameters.remoteChannelSequence}`;
  const CONNECTION = `connection-${parameters.connectionSequence}`;
  const REMOTE_CONNECTION = `connection-${parameters.remoteConnectionSequence}`;
  const VERSION = parameters.version;
  const CHANNEL_KEY = "channelEnds/ports/" + PORT + "/channels/" + CHANNEL;
  const REMOTE_KEY = "channelEnds/ports/" + REMOTE_PORT + "/channels/" +
    REMOTE_CHANNEL;
  const account = generateEmulatorAccount({ lovelace: 1_000_000_000n });
  const emulator = new Emulator([account], {
    ...PROTOCOL_PARAMETERS_DEFAULT,
    maxTxSize: localLimit("maxTxSize"),
    maxTxExMem: BigInt(localLimit("maxTxExUnitsMem")),
    maxTxExSteps: BigInt(localLimit("maxTxExUnitsSteps")),
  });
  const lucid = await Lucid(emulator, "Custom", {
    evaluator: createCardanoScalusEvaluator(),
  });
  if (clock) {
    emulator.time = clock.time;
    emulator.slot = clock.slot;
  }
  if (clock) {
    SLOT_CONFIG_NETWORK.Custom = {
      zeroTime: clock.time - clock.slot * 1_000,
      zeroSlot: 0,
      slotLength: 1_000,
    };
  }
  lucid.selectWallet.fromSeed(account.seedPhrase);
  const now = emulator.now();
  const clientPolicy = hash("11");
  const otherClientPolicy = hash("aa");
  const clientScript = hash("55");
  const otherClientScript = hash("bb");
  const longClientType = parameters.clientType + "-0";
  const clientType = parameters.useLongClientType
    ? longClientType
    : parameters.clientType;
  const otherClientType = parameters.useLongClientType
    ? parameters.clientType
    : longClientType;
  const connectionPolicy = hash("22");
  const portPolicy = hash("33");
  const hostPolicy = hash("44");
  const hostToken = { policy_id: hostPolicy, name: fromText("ibc_host_state") };
  const [verifyScript, verifyPolicy] = readValidator(
    "verifying_proof.verify_proof.mint",
    lucid,
  );
  // These are two independent instances of the shipped Tendermint adapter.
  // They share a sequence and proof implementation but have different state
  // policies and spending scripts. A different client algorithm is not mocked.
  const registrations = [{
    clientType,
    implementation: "tendermint" as const,
    mintPolicy: clientPolicy,
    spendValidator: clientScript,
    proofPolicy: verifyPolicy,
  }, {
    clientType: otherClientType,
    implementation: "tendermint" as const,
    mintPolicy: otherClientPolicy,
    spendValidator: otherClientScript,
    proofPolicy: verifyPolicy,
  }];
  const clients = clientRegistryData(
    parameters.reverseClientRegistry ? registrations.reverse() : registrations,
  );
  // Explicit registrations must select their own verifier. A different legacy
  // fallback catches accidental reads before resolving the connection's client.
  const legacyProofPolicy = hash("66");
  const channelScripts = buildChannelValidators(
    lucid,
    clients,
    connectionPolicy,
    portPolicy,
    legacyProofPolicy,
    hostPolicy,
    "ee".repeat(28),
  );
  const [shutdownScript, shutdownScriptHash] = readValidator(
    "governance_recover_client.governance_recover_client.withdraw",
    lucid,
    [hostPolicy, legacyProofPolicy, "ee".repeat(28)],
  );
  const [channelMint, channelPolicy] = readValidator(
    "upgradeable/mint_channel.mint_channel.mint",
    lucid,
    ["ee".repeat(28), portPolicy, verifyPolicy, shutdownScriptHash],
  );
  const [moduleScript, moduleHash, moduleAddress] = readValidator(
    GENERIC_MODULE_SPEND_VALIDATOR_TITLE,
    lucid,
    [hostPolicy],
  );
  const [hostLogic, hostHash] = readValidator(
    "forwarding/host_state.host_state.withdraw",
    lucid,
    [
      shutdownScriptHash,
      hash("ee"),
      heartbeatScheduleData(deploymentHeartbeatSchedule(lucid)),
    ],
  );
  const [channelLogic, channelHash] = readValidator(
    "forwarding/channel.channel.withdraw",
    lucid,
    [
      shutdownScriptHash,
      hostPolicy,
      CHANNEL_OPERATION_NAMES.map((name) =>
        channelScripts.referredScripts[name].hash
      ),
      "",
    ],
  );
  for (const script of [hostLogic, channelLogic]) {
    emulator.chain[validatorToRewardAddress("Custom", script)] = {
      registeredStake: true,
      delegation: { poolId: null, rewards: 0n },
    };
  }
  const [hostScript, , hostAddress] = governedHostFixture(
    lucid,
    emulator,
    hostPolicy,
    clients,
    hash("66"),
    channelScripts.base.hash,
    clientPolicy,
    connectionPolicy,
    channelPolicy,
    [hostHash, hash("71"), hash("72"), channelHash, hash("74")],
  );
  const channelToken = record(
    channelPolicy,
    await generateTokenName(
      hostToken,
      fromText("channel"),
      BigInt(parameters.channelSequence),
    ),
  );
  const clientToken = record(
    clientPolicy,
    await generateTokenName(
      hostToken,
      fromText("ibc_client"),
      BigInt(parameters.clientSequence),
    ),
  );
  const otherClientToken = record(otherClientPolicy, clientToken.fields[1]);
  const unregisteredClientToken = record(hash("cc"), clientToken.fields[1]);
  const connectionToken = record(
    connectionPolicy,
    await generateTokenName(
      hostToken,
      fromText("connection"),
      BigInt(parameters.connectionSequence),
    ),
  );
  const portToken = {
    policy_id: portPolicy,
    name: generatePortTokenName(fromText(PORT)),
  };
  const moduleToken = { policy_id: hash("77"), name: fromText("module") };
  const tokenUnit = (token: Constr<Data>) =>
    String(token.fields[0]) + String(token.fields[1]);

  let outputIndex = 0;
  const seed = (
    address: string,
    assets: Record<string, bigint>,
    datum: string,
    scriptRef?: Script,
  ): UTxO => {
    const utxo = {
      txHash: "ab".repeat(32),
      outputIndex: outputIndex++,
      address,
      assets,
      datum,
      scriptRef,
    };
    emulator.ledger[utxo.txHash + utxo.outputIndex] = { utxo, spent: false };
    return utxo;
  };
  // Provider UTxOs contain the ledger's CBOR-wrapped reference scripts, even
  // when the unparameterized blueprint entry has only one CBOR layer.
  const reference = (script: Script) =>
    seed(account.address, { lovelace: 100_000_000n }, Data.void(), {
      ...script,
      script: applyDoubleCborEncoding(script.script),
    });

  const membership = await membershipProof(
    fromText(REMOTE_KEY),
    counterpartyChannelBytes(action, parameters),
  );
  const clientState = record(
    fromText("testchain-1"),
    record(1n, 3n),
    1_209_600_000_000_000n,
    1_814_400_000_000_000n,
    10_000_000_000n,
    ZERO_HEIGHT,
    HEIGHT,
    proofSpecs,
    [],
  );
  const otherClientState = record(
    fromText("otherchain-1"),
    ...clientState.fields.slice(1),
  );
  const consensus = record(
    BigInt(now) * 1_000_000n,
    "00".repeat(32),
    record(membership.root),
  );
  const clientDatum = record(
    record(
      clientState,
      new Map([[HEIGHT, consensus]]),
      new Map([[HEIGHT, 0n]]),
      new Map([[HEIGHT, 0n]]),
    ),
    mutation === "wrong_client_datum_token"
      ? otherClientToken
      : mutation === "wrong_client_policy"
      ? unregisteredClientToken
      : clientToken,
    "00".repeat(32),
  );
  const connectionDatum = record(
    record(
      fromText(
        `${clientType}-${
          parameters.clientSequence +
          (mutation === "wrong_client_sequence" ? 1 : 0)
        }`,
      ),
      [record(fromText("1"), [
        fromText("ORDER_ORDERED"),
        fromText("ORDER_UNORDERED"),
      ])],
      variant(3),
      record(
        fromText("07-tendermint-1"),
        fromText(REMOTE_CONNECTION),
        record(fromText("ibc")),
      ),
      0n,
    ),
    connectionToken,
  );
  const otherClientDatum = record(
    record(
      otherClientState,
      new Map([[HEIGHT, consensus]]),
      new Map([[HEIGHT, 0n]]),
      new Map([[HEIGHT, 0n]]),
    ),
    otherClientToken,
    "00".repeat(32),
  );
  const seedClient = () =>
    seed(
      credentialToAddress("Custom", {
        type: "Script",
        hash: mutation === "wrong_client_script"
          ? otherClientScript
          : clientScript,
      }),
      {
        lovelace: 5_000_000n,
        [
          tokenUnit(
            mutation === "wrong_client_policy"
              ? unregisteredClientToken
              : clientToken,
          )
        ]: 1n,
      },
      encode(clientDatum),
    );
  const seedOtherClient = () =>
    seed(
      credentialToAddress("Custom", {
        type: "Script",
        hash: otherClientScript,
      }),
      { lovelace: 5_000_000n, [tokenUnit(otherClientToken)]: 1n },
      encode(otherClientDatum),
    );
  // Change the output indices too. Lucid sorts reference inputs before execution.
  const [client, otherClient] = parameters.reverseClientReferences
    ? (() => {
      const other = seedOtherClient();
      return [seedClient(), other];
    })()
    : [seedClient(), seedOtherClient()];
  const connection = seed(account.address, {
    lovelace: 5_000_000n,
    [tokenUnit(connectionToken)]: 1n,
  }, encode(connectionDatum));

  const channelEnd = (state: number) =>
    record(
      variant(state),
      variant(parameters.ordered ? 2 : 1),
      record(
        fromText(REMOTE_PORT),
        state === 1 ? "" : fromText(REMOTE_CHANNEL),
      ),
      [fromText(CONNECTION)],
      fromText(VERSION),
      0n,
    );
  const channelDatum = (state: number) =>
    record(
      record(
        channelEnd(state),
        1n,
        1n,
        1n,
        new Map(),
        new Map(),
        new Map(),
        ZERO_HEIGHT,
        ZERO_HEIGHT,
        // No upgrade has started.
        record(variant(1), variant(1), 0n),
      ),
      fromText(PORT),
      channelToken,
    );
  const isCreate = "create" in action;
  const tree = new DeploymentIbcTree();
  // Aiken cbor.serialise uses indefinite-length arrays for committed values.
  if (!isCreate) tree.set(CHANNEL_KEY, Data.to(channelEnd(action.before)));
  const oldRoot = await tree.getRoot();
  const channelSiblings = await tree.getSiblings(CHANNEL_KEY);
  tree.set(CHANNEL_KEY, Data.to(channelEnd(action.after)));
  const sequenceSiblings: string[][] = [];
  if (isCreate) {
    for (
      const prefix of [
        "nextSequenceSend",
        "nextSequenceRecv",
        "nextSequenceAck",
      ]
    ) {
      const key = prefix + "/ports/" + PORT + "/channels/" + CHANNEL;
      sequenceSiblings.push(await tree.getSiblings(key));
      tree.set(key, encode(1n));
    }
  }
  const hostDatum: HostStateDatum = {
    state: {
      version: 1n,
      ibc_state_root: oldRoot,
      next_client_sequence: BigInt(parameters.clientSequence) + 1n,
      next_connection_sequence: BigInt(parameters.connectionSequence) + 1n,
      next_channel_sequence: BigInt(parameters.channelSequence) +
        (isCreate ? 0n : 1n),
      bound_port: [],
      last_update_time: BigInt(now),
    },
    nft_policy: hostPolicy,
    deployer: hash("88"),
    control: {
      port_registry: new Map([[fromText(PORT), {
        module_script_hash: moduleHash,
        port_token: portToken,
        module_token: moduleToken,
      }]]),
      shutdown: "Active",
      live_clients: 1n,
      live_connections: 1n,
      live_channels: isCreate ? 0n : 1n,
      last_heartbeat_time: 0n,
    },
  };
  const newHostDatum: HostStateDatum = {
    ...hostDatum,
    state: {
      ...hostDatum.state,
      version: 2n,
      ibc_state_root: await tree.getRoot(),
      next_channel_sequence: BigInt(parameters.channelSequence) + 1n,
    },
    control: {
      ...hostDatum.control,
      live_channels: hostDatum.control.live_channels + (isCreate ? 1n : 0n),
    },
  };
  const unrelatedAsset = hash("fe") + fromText("reserve");
  const host = seed(hostAddress, {
    lovelace: 10_000_000n,
    [hostPolicy + hostToken.name]: 1n,
    ...(mutation === "host_asset_sweep" ? { [unrelatedAsset]: 7n } : {}),
  }, Data.to(hostDatum, HostStateDatum));
  const hostOutputAssets = { ...host.assets };
  if (mutation === "host_ada_sweep") hostOutputAssets.lovelace = 5_000_000n;
  if (mutation === "host_asset_sweep") delete hostOutputAssets[unrelatedAsset];
  const module = seed(moduleAddress, {
    lovelace: 10_000_000n,
    [portPolicy + portToken.name]: 1n,
    [moduleToken.policy_id + moduleToken.name]: 1n,
  }, Data.void());
  const hostRedeemer: HostStateRedeemer = isCreate
    ? {
      CreateChannel: {
        channel_siblings: channelSiblings,
        next_sequence_send_siblings: sequenceSiblings[0],
        next_sequence_recv_siblings: sequenceSiblings[1],
        next_sequence_ack_siblings: sequenceSiblings[2],
      },
    }
    : { UpdateChannel: { channel_siblings: channelSiblings } };

  function forwardChannel(tx: ReturnType<typeof lucid.newTx>, channel: UTxO) {
    return forwardSpend(
      tx,
      "Custom",
      channel,
      reference(channelLogic),
      channelHash,
    );
  }
  function forwardHost(tx: ReturnType<typeof lucid.newTx>) {
    return forwardSpend(tx, "Custom", host, reference(hostLogic), hostHash);
  }
  let tx = forwardHost(lucid.newTx())
    .readFrom([
      connection,
      client,
      otherClient,
      reference(hostScript),
      reference(moduleScript),
    ])
    .collectFrom([host], Data.to(hostRedeemer, HostStateRedeemer))
    .collectFrom(
      [module],
      encode(variant(0, variant(action.callback, fromText(CHANNEL)))),
    )
    .pay.ToContract(hostAddress, {
      kind: "inline",
      value: Data.to(newHostDatum, HostStateDatum),
    }, hostOutputAssets)
    .pay.ToContract(
      moduleAddress,
      { kind: "inline", value: module.datum! },
      module.assets,
    )
    .pay.ToContract(channelScripts.base.address, {
      kind: "inline",
      value: encode(channelDatum(action.after)),
    }, {
      lovelace: mutation === "channel_ada_sweep" ? 5_000_000n : 10_000_000n,
      [tokenUnit(channelToken)]: 1n,
    })
    .validFrom(now).validTo(now + 60_000);

  if (isCreate) {
    const redeemer = action.name === "ChanOpenInit"
      ? variant(0)
      : variant(1, fromText(VERSION), membership.proof, HEIGHT);
    tx = tx.readFrom([reference(channelMint)]).mintAssets({
      [tokenUnit(channelToken)]: 1n,
    }, encode(redeemer));
  } else {
    const channel = seed(channelScripts.base.address, {
      lovelace: 10_000_000n,
      [tokenUnit(channelToken)]: 1n,
      ...(mutation === "channel_asset_sweep" ? { [unrelatedAsset]: 7n } : {}),
    }, encode(channelDatum(action.before)));
    const redeemer = action.name === "ChanOpenAck"
      ? variant(0, fromText(VERSION), membership.proof, HEIGHT)
      : action.name === "ChanOpenConfirm"
      ? variant(1, membership.proof, HEIGHT)
      : action.name === "ChanCloseInit"
      ? variant(6)
      // The closed counterparty never upgraded.
      : variant(7, membership.proof, HEIGHT, 0n);
    const operation = channelScripts.referredScripts[action.policy];
    tx = forwardChannel(tx, channel).readFrom([
      reference(channelScripts.base.script),
      reference(operation.script),
    ])
      .collectFrom([channel], encode(redeemer));
    if (mutation !== "missing_marker") {
      const assetName = mutation === "wrong_marker_name"
        ? fromText("unexpected")
        : "";
      tx = tx.mintAssets(
        { [operation.hash + assetName]: mutation === "extra_marker" ? 2n : 1n },
        encode(channelToken),
      );
    }
  }
  if (action.proofState !== 0 && mutation !== "missing_client_verifier") {
    const verifyRedeemer = variant(
      0,
      mutation === "proof_from_other_client" ? otherClientState : clientState,
      consensus,
      HEIGHT,
      0n,
      0n,
      0n,
      0n,
      membership.proof,
      record([fromText("ibc"), fromText(REMOTE_KEY)]),
      counterpartyChannelBytes(action, parameters),
    );
    tx = tx.readFrom([reference(verifyScript)]).mintAssets({
      [verifyPolicy]: 1n,
    }, encode(record(verifyRedeemer, variant(1))));
  }
  return {
    tx,
    lucid,
    emulator,
    channelToken,
    expectedChannelDatum: channelDatum(action.after),
    channelScripts,
    channelMint: {
      script: channelMint.script,
      scriptHash: channelPolicy,
      refUtxo: reference(channelMint),
    },
    shutdownScript: {
      script: shutdownScript.script,
      scriptHash: shutdownScriptHash,
      address: validatorToRewardAddress("Custom", shutdownScript),
      refUtxo: reference(shutdownScript),
    },
    seed,
    reference,
    account,
    packetContext: {
      forwardChannel,
      forwardHost,
      clientState,
      consensus,
      clientDatum,
      client,
      connection,
      hostDatum,
      host,
      hostScript,
      hostAddress,
      verifyScript,
      verifyPolicy,
      channelDatum,
      module,
      moduleScript,
      moduleAddress,
      portToken,
      moduleToken,
      hostPolicy,
      shutdownScriptHash,
    },
  };
}
