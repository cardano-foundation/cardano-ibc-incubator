import { assertEmergencyAuthority } from "../types/plutus/Migration.ts";
import {
  Constr,
  Data,
  fromHex,
  fromText,
  type LucidEvolution,
  toHex,
  type UTxO,
  validatorToRewardAddress,
  validatorToScriptHash,
} from "@lucid-evolution/lucid";
import { blake2b } from "@noble/hashes/blake2b";
import { HostStateDatum } from "../types/plutus/HostState.ts";
import {
  bech32Address,
  Registry,
  RegistryRedeemer,
} from "../types/plutus/Migration.ts";
export const MIGRATION_SPEND = Data.to(new Constr(100, []));
const HOST_NAME = fromText("ibc_host_state");
export type MigrationInputs = {
  registry: UTxO;
  registryReference: UTxO;
  object?: UTxO;
  objectReference?: UTxO;
  successorReferences?: UTxO[];
  drain?: { references: UTxO[]; total: bigint };
  validFrom: number;
  validTo: number;
  signers?: string[];
};

export function readRegistry(utxo: UTxO, expectedUnit: string): Registry {
  if (!utxo.datum || utxo.assets[expectedUnit] !== 1n) {
    throw new Error("Missing authenticated registry NFT or inline datum");
  }
  const registry = Data.from(utxo.datum, Registry);
  if (registry.token.policy_id + registry.token.name !== expectedUnit) {
    throw new Error("Registry datum identifies a different deployment");
  }
  return registry;
}

const tokenUnit = (token: { policy_id: string; name: string }) =>
  token.policy_id + token.name;
function requireToken(utxo: UTxO, unit: string): void {
  if (utxo.assets[unit] !== 1n || !utxo.datum) {
    throw new Error(`Missing authenticated object ${unit}`);
  }
}
export function escrowShardName(channel: string, denom: string): string {
  const fields = [fromHex(channel), fromHex(denom)];
  const domain = new TextEncoder().encode(
    "cardano-ibc/transfer-escrow-shard/v1\0",
  );
  const input = new Uint8Array(
    domain.length + 8 + fields[0].length + fields[1].length,
  );
  input.set(domain);
  let offset = domain.length;
  for (const field of fields) {
    new DataView(input.buffer).setUint32(offset, field.length);
    offset += 4;
    input.set(field, offset);
    offset += field.length;
  }
  return toHex(blake2b(input, { dkLen: 28 }));
}
/** Build one bounded step from a canonical registry snapshot. Never submit here. */
export async function buildMigrationTransaction(
  lucid: LucidEvolution,
  unit: string,
  inputs: MigrationInputs,
  action: RegistryRedeemer,
) {
  const old = readRegistry(inputs.registry, unit);
  const next: Registry = structuredClone(old);
  if (
    !Number.isSafeInteger(inputs.validFrom) ||
    !Number.isSafeInteger(inputs.validTo) || inputs.validFrom > inputs.validTo
  ) {
    throw new Error(
      "Migration requires a finite, ordered millisecond validity interval",
    );
  }
  const network = lucid.config().network || "Custom";
  // The ledger carries slots. Bind the output datum to the exact millisecond
  // bounds validators receive, including networks whose slot origin is nonzero.
  inputs = {
    ...inputs,
    validFrom: lucid.slotToUnixTime(lucid.unixTimeToSlot(inputs.validFrom)),
    validTo: lucid.slotToUnixTime(lucid.unixTimeToSlot(inputs.validTo)),
  };
  const roleAddress = (implementation: Registry["current"], role: number) =>
    bech32Address(network, implementation.addresses[role]);
  const from = BigInt(inputs.validFrom), to = BigInt(inputs.validTo);
  let destination: string | undefined;
  let objectDatum: string | undefined = inputs.object?.datum ?? undefined;
  let references = [inputs.registryReference];
  const requireObject = (
    role: number,
    token: string,
    implementation = old.current,
  ) => {
    if (!inputs.object || !inputs.objectReference) {
      throw new Error(
        "Migration step requires the authenticated object and its reference script",
      );
    }
    requireToken(inputs.object, token);
    if (inputs.object.address !== roleAddress(implementation, role)) {
      throw new Error(
        "Object is at the wrong implementation or stake credential",
      );
    }
    references.push(inputs.objectReference);
    return inputs.object;
  };
  const ready = () => {
    if (typeof old.phase !== "object" || !("Proposed" in old.phase)) {
      throw new Error("No approved plan");
    }
    if (
      from < old.phase.Proposed.ready_at || to > old.phase.Proposed.expires_at
    ) throw new Error("Approval is delayed or expired");
    return old.phase.Proposed;
  };
  let needsApproval = false;
  const authority = () => {
    needsApproval = true;
    const signers = new Set(inputs.signers ?? []);
    if (
      BigInt(old.governance.signers.filter((key) => signers.has(key)).length) <
        old.governance.quorum
    ) throw new Error("Explicit governance quorum is required");
  };
  const permitted = (bit: bigint) => old.emergency.mask / bit % 2n === 0n;
  const validMask = (mask: bigint) => mask >= 0n && mask <= 15n;
  const handover = action === "Activate";
  if (handover && !permitted(8n)) {
    throw new Error(
      "Emergency handover hold is active; delayed governance restoration is required",
    );
  }
  if (typeof action === "object" && "Restrict" in action) {
    const { mask } = action.Restrict;
    if (
      !validMask(mask) ||
      [1n, 2n, 4n, 8n].some((bit) => !permitted(bit) && mask / bit % 2n === 0n)
    ) throw new Error("Emergency authority may only tighten restrictions");
    if (
      BigInt(
        old.emergency.authority.signers.filter((key) =>
          inputs.signers?.includes(key)
        ).length,
      ) < old.emergency.authority.quorum
    ) throw new Error("Explicit emergency quorum is required");
    next.emergency = {
      ...old.emergency,
      mask,
      epoch: old.emergency.epoch + 1n,
      restoration: old.emergency.restoration?.mask === null
        ? old.emergency.restoration
        : null,
    };
  } else if (
    typeof action === "object" &&
    ("ProposeRestoration" in action || "ProposeEmergencyRotation" in action)
  ) {
    authority();
    const proposal = "ProposeRestoration" in action
      ? action.ProposeRestoration
      : { ...action.ProposeEmergencyRotation, mask: null };
    const { mask, authority: emergencyAuthority, expires_at } = proposal;
    if (mask !== null && !validMask(mask)) {
      throw new Error("Unsupported restriction mask");
    }
    assertEmergencyAuthority(emergencyAuthority, old.governance);
    const ready_at = to + old.governance.delay_ms;
    if (expires_at <= ready_at) {
      throw new Error("Restoration expires before its activation delay");
    }
    next.emergency.restoration = {
      registry_nonce: old.nonce,
      generation: old.current.generation,
      epoch: old.emergency.epoch,
      mask,
      authority: emergencyAuthority,
      ready_at,
      expires_at,
    };
  } else if (action === "CancelRestoration") {
    authority();
    next.emergency.restoration = null;
  } else if (action === "Restore") {
    const approval = old.emergency.restoration;
    if (
      !approval || approval.registry_nonce !== old.nonce ||
      approval.generation !== old.current.generation ||
      (approval.mask !== null && approval.epoch !== old.emergency.epoch) ||
      from < approval.ready_at ||
      to > approval.expires_at
    ) throw new Error("Restoration is absent, stale, delayed or expired");
    assertEmergencyAuthority(approval.authority, old.governance);
    next.emergency = {
      authority: approval.authority,
      epoch: old.emergency.epoch + 1n,
      mask: approval.mask ?? old.emergency.mask,
      restoration: null,
    };
  } else if (typeof action === "object" && "Propose" in action) {
    if (old.phase !== "Ready") {
      throw new Error("Registry already has a pending transition");
    }
    authority();
    const proposal = action.Propose.proposal;
    if ("Rotate" in proposal) {
      assertEmergencyAuthority(
        old.emergency.authority,
        proposal.Rotate.governance,
      );
    }
    const details = "Replace" in proposal
      ? proposal.Replace
      : "Rotate" in proposal
      ? proposal.Rotate
      : "NominateDeployer" in proposal
      ? proposal.NominateDeployer
      : proposal.RecoverClient;
    if (
      "NominateDeployer" in proposal && (
        !/^[0-9a-f]{56}$/.test(proposal.NominateDeployer.successor) ||
        proposal.NominateDeployer.source_generation !== old.current.generation
      )
    ) throw new Error("Invalid successor payment key hash or stale generation");
    if ("RecoverClient" in proposal) {
      const recovery = proposal.RecoverClient;
      if (
        recovery.source_generation !== old.current.generation ||
        recovery.subject_token.policy_id !== old.identity.client_policy ||
        recovery.substitute_token.policy_id !== old.identity.client_policy ||
        recovery.subject_token.name === recovery.substitute_token.name ||
        [recovery.subject_token.name, recovery.substitute_token.name].some((
          name,
        ) => !/^[0-9a-f]{2,64}$/.test(name) || name.length % 2 !== 0)
      ) throw new Error("Invalid recovery subject, substitute or generation");
      const clients = await Promise.all([
        lucid.utxoByUnit(tokenUnit(recovery.subject_token)),
        lucid.utxoByUnit(tokenUnit(recovery.substitute_token)),
      ]);
      clients.forEach((client, index) => {
        requireToken(
          client,
          tokenUnit(
            index === 0 ? recovery.subject_token : recovery.substitute_token,
          ),
        );
        if (client.address !== roleAddress(old.current, 1)) {
          throw new Error(
            "Recovery client is not at the active implementation",
          );
        }
      });
      references.push(...clients);
    }
    if (details.nonce !== old.nonce + 1n) {
      throw new Error("Stale approval nonce");
    }
    if (
      "Replace" in proposal &&
      (proposal.Replace.source_generation !== old.current.generation ||
        proposal.Replace.target.generation !== old.current.generation + 1n ||
        proposal.Replace.target.compatibility !== old.current.compatibility)
    ) {
      throw new Error(
        "Unsupported identity, generation or compatibility change",
      );
    }
    const ready_at = to + old.governance.delay_ms;
    if (action.Propose.expires_at <= ready_at) {
      throw new Error("Approval expires before its activation delay");
    }
    next.nonce++;
    next.phase = {
      Proposed: {
        proposal,
        ready_at,
        expires_at: action.Propose.expires_at,
        checked_lanes: 0n,
      },
    };
  } else if (action === "Cancel") {
    if (typeof old.phase !== "object" || !("Proposed" in old.phase)) {
      throw new Error("No pending proposal to cancel");
    }
    if (from <= old.phase.Proposed.expires_at) authority();
    next.phase = "Ready";
  } else if (action === "RotateAuthority") {
    const proposed = ready();
    if (!("Rotate" in proposed.proposal)) {
      throw new Error("Approval is not an authority rotation");
    }
    assertEmergencyAuthority(
      old.emergency.authority,
      proposed.proposal.Rotate.governance,
    );
    next.governance = proposed.proposal.Rotate.governance;
    next.emergency = { ...old.emergency, restoration: null };
    next.phase = "Ready";
  } else if (action === "GraduateDeployer") {
    const proposed = ready();
    if (!("NominateDeployer" in proposed.proposal)) {
      throw new Error("Approval is not a deployer handover");
    }
    const approval = proposed.proposal.NominateDeployer;
    if (
      approval.nonce !== old.nonce ||
      approval.source_generation !== old.current.generation
    ) {
      throw new Error("Stale deployer handover approval");
    }
    const object = requireObject(0, old.host_policy + HOST_NAME);
    const host = Data.from(object.datum!, HostStateDatum);
    if (
      host.nft_policy !== old.host_policy ||
      host.deployer === approval.successor ||
      !/^[0-9a-f]{56}$/.test(approval.successor)
    ) {
      throw new Error(
        "Deployer handover requires a distinct approved successor",
      );
    }
    host.deployer = approval.successor;
    host.state.version++;
    objectDatum = Data.to(host, HostStateDatum, { canonical: true });
    destination = object.address;
    next.phase = "Ready";
  } else if (typeof action === "object" && "CheckLanes" in action) {
    const approval = ready();
    const { count } = action.CheckLanes;
    if (
      !("Replace" in approval.proposal) ||
      approval.proposal.Replace.mode !== "Standard" ||
      !inputs.drain || count < 1n || count > 16n ||
      approval.checked_lanes + count > inputs.drain.total
    ) throw new Error("Invalid standard upgrade lane check");
    references.push(...inputs.drain.references);
    next.phase = {
      Proposed: { ...approval, checked_lanes: approval.checked_lanes + count },
    };
  } else if (action === "Activate") {
    const { proposal, checked_lanes } = ready();
    if (!("Replace" in proposal)) {
      throw new Error("Pending proposal is not a code upgrade");
    }
    const { target, source_generation, nonce } = proposal.Replace;
    if (source_generation !== old.current.generation || nonce !== old.nonce) {
      throw new Error("Stale proposal");
    }
    if (proposal.Replace.mode === "Standard") {
      if (!inputs.drain || checked_lanes !== inputs.drain.total) {
        throw new Error("Standard activation requires a complete packet drain");
      }
      references.push(...inputs.drain.references);
    }
    for (const hash of target.implementations) {
      const script = inputs.successorReferences?.find((ref) =>
        ref.address === bech32Address(network, old.identity.reference_holder) &&
        ref.scriptRef?.type === "PlutusV3" &&
        validatorToScriptHash(ref.scriptRef) === hash
      );
      if (!script) throw new Error("Unpublished implementation " + hash);
      references.push(script);
    }
    next.current = target;
    next.phase = "Ready";
  } else {
    throw new Error("Unsupported governance operation");
  }
  if (!destination && inputs.object) {
    throw new Error("Control actions cannot consume bridge objects");
  }
  let approvalReference: UTxO | undefined;
  if (needsApproval) {
    approvalReference = (await lucid.utxosAt(
      bech32Address(network, old.identity.reference_holder),
    )).find((entry) =>
      entry.scriptRef &&
      validatorToScriptHash(entry.scriptRef) === old.approval_authority
    );
    if (!approvalReference?.scriptRef) {
      throw new Error(
        "Publish the fixed governance authority reference script before approval",
      );
    }
    references.push(approvalReference);
  }
  references = [
    ...new Map(
      references.map((utxo) => [`${utxo.txHash}#${utxo.outputIndex}`, utxo]),
    ).values(),
  ];
  let tx = lucid.newTx().readFrom(references).collectFrom(
    [inputs.registry],
    Data.to(action, RegistryRedeemer),
  )
    .pay.ToContract(
      inputs.registry.address,
      { kind: "inline", value: Data.to(next, Registry) },
      { ...inputs.registry.assets },
      inputs.registry.scriptRef ?? undefined,
    )
    .validFrom(inputs.validFrom).validTo(inputs.validTo);
  if (approvalReference?.scriptRef) {
    tx = tx.withdraw(
      validatorToRewardAddress(network, approvalReference.scriptRef),
      0n,
      Data.void(),
    );
  }
  if (destination) {
    tx = tx.collectFrom([inputs.object!], MIGRATION_SPEND)
      .pay.ToContract(destination, { kind: "inline", value: objectDatum! }, {
        ...inputs.object!.assets,
      }, inputs.object!.scriptRef ?? undefined);
  }
  for (const signer of new Set(inputs.signers ?? [])) {
    tx = tx.addSignerKey(signer);
  }
  return { tx, next };
}
