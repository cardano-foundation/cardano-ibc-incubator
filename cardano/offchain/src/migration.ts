import {
  Data,
  fromText,
  type LucidEvolution,
  type UTxO,
  validatorToAddress,
  validatorToRewardAddress,
  validatorToScriptHash,
} from "@lucid-evolution/lucid";
import {
  bech32Address,
  Proposal,
  Registry,
} from "../types/plutus/Migration.ts";
import { HostStateDatum, isShuttingDown } from "../types/plutus/HostState.ts";
import type { DeploymentPlan, PlannedValidator } from "./deployment-plan.ts";
import {
  canonicalMigrationJson,
  compatibilityDigest,
  loadSuccessorImplementation,
  MIGRATION_PROFILE,
  type SuccessorBlueprint,
} from "./migration-plan.ts";
import {
  buildMigrationTransaction,
  type MigrationInputs,
  readRegistry,
} from "./migration-transactions.ts";
import { type DeploymentTemplate } from "./utils.ts";
import { nextDrainCheck } from "./migration-drain.ts";
import { assertBaselineAliases } from "./migration-manifest.ts";

export type MigrationArtifact = {
  format: "cardano-ibc-upgrade-v1";
  registryUnit: string;
  proposal: string;
  validators: PlannedValidator[];
};
const HOST_NAME = fromText("ibc_host_state");
const outref = ({ txHash, outputIndex }: UTxO) => ({ txHash, outputIndex });
const unitOf = ({ policy_id, name }: { policy_id: string; name: string }) =>
  policy_id + name;

export async function loadMigrationBaseline(
  deployment: DeploymentTemplate,
): Promise<DeploymentPlan> {
  const manifest = deployment.migration;
  if (!manifest || manifest.profile !== MIGRATION_PROFILE) {
    throw new Error(
      "Unsupported deployment profile. Redeploy with the current governed contracts",
    );
  }
  const baseline = structuredClone(manifest.baseline) as DeploymentPlan;
  if (
    !baseline?.inputs?.migration || !baseline.implementationRegistry ||
    !baseline.mintImplementationRegistry || !baseline.governanceAuthority
  ) throw new Error("Missing original applied deployment artifacts");
  for (
    const nonce of [
      baseline.inputs.hostStateNonce,
      baseline.inputs.transferModuleNonce,
      baseline.inputs.traceDirectoryNonce,
      baseline.inputs.migration.registryNonce,
    ]
  ) nonce.output_index = BigInt(nonce.output_index);
  const governance = baseline.inputs.migration.governance;
  governance.quorum = BigInt(governance.quorum);
  governance.delay_ms = BigInt(governance.delay_ms);
  baseline.inputs.migration.emergency.quorum = BigInt(
    baseline.inputs.migration.emergency.quorum,
  );
  baseline.registry = Data.from(manifest.registryDatum, Registry);
  if (
    unitOf(baseline.registry.token) !== manifest.registryUnit ||
    baseline.mintImplementationRegistry.hash !==
      baseline.registry.token.policy_id ||
    baseline.implementationRegistry.address !== manifest.registryAddress ||
    baseline.governanceAuthority.hash !== baseline.registry.approval_authority
  ) throw new Error("Baseline registry identity mismatch");
  const digest = await compatibilityDigest(baseline);
  if (digest !== baseline.registry.current.compatibility) {
    throw new Error(
      `Baseline compatibility commitment mismatch: computed ${digest}, authenticated ${baseline.registry.current.compatibility}`,
    );
  }
  for (const artifact of baseline.validators) {
    if (validatorToScriptHash(artifact.script) !== artifact.hash) {
      throw new Error(`Corrupt retained script ${artifact.title}`);
    }
  }
  await assertBaselineAliases(baseline);
  return baseline;
}

/** A fresh NFT lookup, never a local 'last completed step' checkpoint. */
export async function inspectMigration(
  lucid: LucidEvolution,
  deployment: DeploymentTemplate,
) {
  const baseline = await loadMigrationBaseline(deployment);
  const manifest = deployment.migration!;
  const utxo = await lucid.utxoByUnit(manifest.registryUnit);
  const registry = readRegistry(utxo, manifest.registryUnit);
  if (
    utxo.address !== manifest.registryAddress ||
    registry.host_policy !== baseline.hostNft.hash ||
    canonicalMigrationJson(registry.current.addresses) !==
      canonicalMigrationJson(baseline.registry.current.addresses) ||
    registry.current.compatibility !==
      baseline.registry!.current.compatibility ||
    canonicalMigrationJson(registry.identity) !==
      canonicalMigrationJson(baseline.registry!.identity)
  ) {
    throw new Error(
      "Canonical registry does not authenticate the supplied deployment",
    );
  }
  return { utxo, registry, baseline };
}

async function referenceFor(
  lucid: LucidEvolution,
  references: UTxO[],
  hash: string,
): Promise<UTxO> {
  const candidates = references.filter((utxo) =>
    utxo.scriptRef && validatorToScriptHash(utxo.scriptRef) === hash
  );
  for (const candidate of candidates) {
    const [live] = await lucid.utxosByOutRef([outref(candidate)]);
    if (live?.scriptRef && validatorToScriptHash(live.scriptRef) === hash) {
      return live;
    }
  }
  throw new Error(
    `Missing canonical reference script ${hash}; publish the approved applied artifact before continuing`,
  );
}

/** Reference scripts and stake registrations are separate ledger facts.
 * A published hash alone does not make a zero withdrawal usable. */
export async function implementationAccount(
  lucid: LucidEvolution,
  validator: PlannedValidator,
) {
  const { provider, network } = lucid.config();
  if (!provider?.getRewardAccount) {
    throw new Error("Provider cannot verify implementation registration");
  }
  const address = validatorToRewardAddress(
    network ?? "Custom",
    validator.script,
  );
  const account = await provider.getRewardAccount(address);
  if (account.rewards !== 0n) {
    throw new Error(
      "Implementation account has nonzero rewards: " + validator.title,
    );
  }
  return { address, registered: account.registered };
}

export async function prepareMigration(
  lucid: LucidEvolution,
  deployment: DeploymentTemplate,
  successorBlueprint?: SuccessorBlueprint,
  mode: "Standard" | "Repair" = "Standard",
): Promise<MigrationArtifact> {
  const { registry, baseline } = await inspectMigration(lucid, deployment);
  if (registry.phase !== "Ready") {
    throw new Error(
      "Cancel or complete the current transition before preparing another",
    );
  }
  const hostUtxo = await lucid.utxoByUnit(registry.host_policy + HOST_NAME);
  const host = Data.from(hostUtxo.datum!, HostStateDatum);
  const registration = host.control.port_registry.get(fromText("transfer"));
  if (!registration || isShuttingDown(host.control.shutdown)) {
    throw new Error("Active authenticated transfer port is required");
  }
  const successor = await loadSuccessorImplementation(
    lucid,
    { ...baseline, registry },
    registry.current.generation + 1n,
    registration.module_token,
    successorBlueprint,
  );
  if (
    canonicalMigrationJson(successor.implementation.implementations) ===
      canonicalMigrationJson(registry.current.implementations)
  ) {
    throw new Error("No implementation hashes changed");
  }
  const proposal: Proposal = {
    Replace: {
      mode,
      source_generation: registry.current.generation,
      nonce: registry.nonce + 1n,
      target: successor.implementation,
    },
  };
  return {
    format: "cardano-ibc-upgrade-v1",
    registryUnit: unitOf(registry.token),
    proposal: Data.to(proposal, Proposal),
    validators: successor.validators,
  };
}

export function validateMigrationArtifact(
  lucid: LucidEvolution,
  registry: Registry,
  artifact: MigrationArtifact,
) {
  if (
    artifact.format !== "cardano-ibc-upgrade-v1" ||
    artifact.registryUnit !== unitOf(registry.token)
  ) {
    throw new Error(
      "Migration plan belongs to another deployment or unsupported format",
    );
  }
  const proposal = Data.from(artifact.proposal, Proposal);
  if (
    !("Replace" in proposal) ||
    proposal.Replace.target.compatibility !== registry.current.compatibility ||
    artifact.validators.length !== 5
  ) throw new Error("Unsupported migration compatibility profile");
  const target = proposal.Replace.target;
  if (
    proposal.Replace.source_generation < 1n ||
    target.generation !== proposal.Replace.source_generation + 1n ||
    proposal.Replace.nonce < 1n || target.addresses.length !== 5
  ) throw new Error("Invalid migration generation, nonce, or role count");
  if (
    canonicalMigrationJson(target.addresses) !==
      canonicalMigrationJson(registry.current.addresses) ||
    target.implementations.length !== 5 ||
    new Set(target.implementations).size !== 5
  ) {
    throw new Error("Invalid implementation set or changed guard addresses");
  }
  for (const [role, validator] of artifact.validators.entries()) {
    if (
      validator.script.type !== "PlutusV3" ||
      validatorToScriptHash(validator.script) !== validator.hash ||
      validator.hash !== target.implementations[role] ||
      validator.address !==
        validatorToAddress(lucid.config().network ?? "Custom", validator.script)
    ) throw new Error("Substituted approval artifact for role " + role);
  }
  return proposal.Replace;
}

export async function authorizeMigration(
  lucid: LucidEvolution,
  deployment: DeploymentTemplate,
  artifact: MigrationArtifact,
  timing: { validFrom: number; validTo: number; expiresAt: bigint },
  signers: string[],
) {
  const observed = await inspectMigration(lucid, deployment);
  const approved = validateMigrationArtifact(
    lucid,
    observed.registry,
    artifact,
  );
  // The registry nonce changes on every proposal, including authority rotation
  // and cancellation. Together with the source generation it binds the reviewed
  // authority/implementation epoch without pinning frequently consumed objects.
  if (
    observed.registry.phase !== "Ready" ||
    approved.nonce !== observed.registry.nonce + 1n ||
    approved.source_generation !== observed.registry.current.generation
  ) {
    throw new Error(
      "Reviewed authority or source generation is stale; prepare and review a fresh plan",
    );
  }
  const host = await lucid.utxoByUnit(
    observed.registry.host_policy + HOST_NAME,
  );
  if (
    host.assets[observed.registry.host_policy + HOST_NAME] !== 1n || !host.datum
  ) {
    throw new Error("Missing authenticated HostState");
  }
  const state = Data.from(host.datum, HostStateDatum);
  const registration = state.control.port_registry.get(fromText("transfer"));
  const transferCredential =
    observed.registry.current.addresses[4].payment_credential;
  if (
    !registration || isShuttingDown(state.control.shutdown) ||
    state.nft_policy !== observed.registry.host_policy ||
    !("Script" in transferCredential) ||
    registration.module_script_hash !== transferCredential.Script[0]
  ) {
    throw new Error("Incompatible authenticated transfer registration");
  }
  const references = await lucid.utxosAt(
    bech32Address(
      lucid.config().network || "Custom",
      observed.registry.identity.reference_holder,
    ),
  );
  return buildMigrationTransaction(lucid, deployment.migration!.registryUnit, {
    registry: observed.utxo,
    registryReference: await referenceFor(
      lucid,
      references,
      observed.baseline.implementationRegistry!.hash,
    ),
    validFrom: timing.validFrom,
    validTo: timing.validTo,
    signers,
  }, {
    Propose: {
      proposal: Data.from(artifact.proposal, Proposal),
      expires_at: timing.expiresAt,
    },
  });
}

/** Return the next permissionless step. The caller submits, confirms, and re-reads. */
export async function nextMigrationStep(
  lucid: LucidEvolution,
  deployment: DeploymentTemplate,
  artifact: MigrationArtifact,
  timing: { validFrom: number; validTo: number },
) {
  const observed = await inspectMigration(lucid, deployment);
  const { registry, baseline } = observed;
  const approved = validateMigrationArtifact(lucid, registry, artifact);
  if (registry.phase === "Ready") {
    if (
      registry.nonce >= approved.nonce &&
      canonicalMigrationJson(registry.current) ===
        canonicalMigrationJson(approved.target)
    ) return { complete: true as const, registry };
    throw new Error(
      "No approved migration is executing; authorize the exact plan first",
    );
  }
  if (
    registry.nonce !== approved.nonce ||
    registry.current.generation !== approved.source_generation
  ) throw new Error("Plan is stale or has been replayed");
  const network = lucid.config().network || "Custom";
  const references = await lucid.utxosAt(
    bech32Address(network, registry.identity.reference_holder),
  );
  const inputs: MigrationInputs = {
    ...timing,
    registry: observed.utxo,
    registryReference: await referenceFor(
      lucid,
      references,
      baseline.implementationRegistry!.hash,
    ),
  };
  if (
    Data.to(registry.phase.Proposed.proposal, Proposal) !== artifact.proposal
  ) {
    throw new Error("The pending proposal differs from the reviewed upgrade");
  }
  if (approved.mode === "Standard") {
    const pending = registry.phase.Proposed;
    if (
      BigInt(timing.validFrom) < pending.ready_at ||
      BigInt(timing.validTo) > pending.expires_at
    ) {
      throw new Error("Approval is delayed or expired");
    }
    const drain = await nextDrainCheck(
      lucid,
      registry,
      baseline.packetConfig.hash,
      pending.checked_lanes,
    );
    inputs.drain = drain;
    if (drain.action) {
      const { tx, next } = await buildMigrationTransaction(
        lucid,
        artifact.registryUnit,
        inputs,
        drain.action,
      );
      return {
        complete: false as const,
        action: "CheckLanes" as const,
        tx,
        next,
      };
    }
  }
  inputs.successorReferences = await Promise.all(
    approved.target.implementations.map((hash) =>
      referenceFor(lucid, references, hash)
    ),
  );
  await Promise.all(artifact.validators.map(async (validator) => {
    if (!(await implementationAccount(lucid, validator)).registered) {
      throw new Error(
        "Unregistered implementation. Run publish for " + validator.title,
      );
    }
  }));
  const { tx, next } = await buildMigrationTransaction(
    lucid,
    artifact.registryUnit,
    inputs,
    "Activate",
  );
  return { complete: false as const, action: "Activate" as const, tx, next };
}
