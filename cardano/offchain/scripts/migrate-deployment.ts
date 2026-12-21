import { dirname } from "@std/path";
import { atomicDeploymentWrite } from "../src/deployment-journal.ts";
import { requireMaxTxSize } from "../../../packages/cardano-ibc-tx-builder-runtime/src/protocolParameters.ts";
import {
  type BridgeManifest,
  createBridgeManifest,
  normalizeBridgeManifestConfig,
} from "../../../packages/cardano-ibc-tx-builder-runtime/src/bridgeManifest.ts";
import { HostStateDatum } from "../types/plutus/HostState.ts";
import { Data, fromText, type TxBuilder } from "@lucid-evolution/lucid";
import { buildOperationalLucid } from "./shutdown-deployment.ts";
import {
  authorizeMigration,
  inspectMigration,
  type MigrationArtifact,
  nextMigrationStep,
  prepareMigration,
  validateMigrationArtifact,
} from "../src/migration.ts";
import {
  migrationArtifactDigest,
  migrationControl,
  publishMigration,
  verifyAndInstallMigration,
} from "../src/migration-operations.ts";
import {
  canonicalMigrationJson,
  type SuccessorBlueprint,
} from "../src/migration-plan.ts";
import { assertGovernance } from "../types/plutus/Migration.ts";
import type { DeploymentTemplate } from "../src/utils.ts";
import { migrationSubmitter } from "../src/migration-submission.ts";
import { migrationTiming } from "../src/migration-timing.ts";

const commands = [
  "restrict",
  "propose-restoration",
  "rotate-emergency",
  "restore",
  "cancel-restoration",
  "prepare",
  "inspect",
  "publish",
  "authorize",
  "cancel",
  "rotate",
  "activate-authority",
  "nominate-deployer",
  "nominate-client-recovery",
  "graduate-deployer",
  "activate",
  "verify",
];
export function parseMigrationArgs(args: string[]) {
  const [command, ...rest] = args;
  if (!commands.includes(command)) {
    throw new Error(`Command must be one of: ${commands.join(", ")}`);
  }
  const flags: Record<string, string> = {};
  const allowed = new Set([
    "mode",
    "mask",
    "emergency-authority",
    "manifest",
    "plan",
    "blueprint",
    "out",
    "outbox",
    "governance",
    "signers",
    "successor",
    "subject-client-unit",
    "substitute-client-unit",
    "wallet-address",
    "expires-at",
    "submit",
  ]);
  for (let index = 0; index < rest.length; index++) {
    const key = rest[index].slice(2);
    if (!rest[index].startsWith("--") || !allowed.has(key) || key in flags) {
      throw new Error(`Unknown or duplicate option ${rest[index]}`);
    }
    if (key === "submit") flags[key] = "true";
    else {
      const value = rest[++index];
      if (!value || value.startsWith("--")) {
        throw new Error(`Missing value for --${key}`);
      }
      flags[key] = value;
    }
  }
  if (
    flags.mode && (!["prepare", "authorize"].includes(command) ||
      !["standard", "repair"].includes(flags.mode))
  ) {
    throw new Error(
      "--mode standard or --mode repair is only available for prepare and authorize",
    );
  }
  if (!flags.manifest) {
    throw new Error(
      "--manifest must identify the original deployment manifest (including its migration baseline)",
    );
  }
  if (command === "nominate-client-recovery") {
    const subject = flags["subject-client-unit"];
    const substitute = flags["substitute-client-unit"];
    const valid = (unit: string) =>
      /^[0-9a-f]{58,120}$/.test(unit) && unit.length % 2 === 0;
    if (
      !valid(subject) || !valid(substitute) || subject === substitute ||
      subject.slice(0, 56) !== substitute.slice(0, 56)
    ) {
      throw new Error(
        "nominate-client-recovery requires distinct --subject-client-unit and --substitute-client-unit from the same client policy",
      );
    }
  }
  if (["prepare", "verify"].includes(command) && !flags.out) {
    throw new Error(
      `${command} requires --out; the original manifest is never overwritten implicitly`,
    );
  }
  if (command === "prepare" && !flags.blueprint) {
    throw new Error(
      "prepare requires --blueprint pointing to the reviewed compiled successor contracts",
    );
  }
  if (
    ["publish", "authorize", "activate", "verify"].includes(command) &&
    !flags.plan
  ) {
    throw new Error(
      `${command} requires the backed-up approved --plan artifact`,
    );
  }
  if (command === "publish" && !flags.submit) {
    throw new Error(
      "publish updates the operator manifest and funds script and staking deposits. Pass --submit to publish",
    );
  }
  if (
    [
      "authorize",
      "cancel",
      "rotate",
      "activate-authority",
      "nominate-deployer",
      "nominate-client-recovery",
      "graduate-deployer",
      "activate",
      "restrict",
      "propose-restoration",
      "rotate-emergency",
      "restore",
      "cancel-restoration",
    ]
      .includes(command) && !flags.submit && !flags.out
  ) {
    throw new Error(
      "Use --out to export an unsigned transaction, or --submit with an explicitly configured executor wallet",
    );
  }
  if (
    command === "rotate-emergency" &&
    (!flags["emergency-authority"] || flags.mask)
  ) {
    throw new Error(
      "rotate-emergency requires --emergency-authority and does not accept --mask; it preserves restrictions",
    );
  }

  return { command, flags };
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await Deno.readTextFile(path)) as T;
}
async function writeJson(path: string, value: unknown) {
  // createNew protects the reviewed plan and baseline from accidental replacement.
  await Deno.writeTextFile(path, canonicalMigrationJson(value) + "\n", {
    createNew: true,
  });
}

/** Persist publications before signing any registration. The active generation
 * and the reviewed deployment baseline are unchanged until verify. */
export async function persistPublicationInventory(
  manifestPath: string,
  deployment: DeploymentTemplate,
) {
  const path = await Deno.realPath(manifestPath);
  const lock = await Deno.open(path + ".lock", { create: true, write: true });
  try {
    await lock.lock(true);
    const manifest = await readJson<BridgeManifest>(path);
    const current = manifest.migration as DeploymentTemplate["migration"];
    const next = deployment.migration!;
    if (
      current?.registryUnit !== next.registryUnit ||
      current.generation !== next.generation
    ) {
      throw new Error("Deployment changed during publication");
    }
    const inactive = new Map([
      ...(current.inactiveImplementations ?? []),
      ...(next.inactiveImplementations ?? []),
    ].map((v) => [v.scriptHash, v]));
    current.inactiveImplementations = [...inactive.values()];
    const mode = (await Deno.stat(path)).mode;
    await atomicDeploymentWrite(path, canonicalMigrationJson(manifest) + "\n");
    if (mode !== null) await Deno.chmod(path, mode & 0o777);
    const directory = await Deno.open(dirname(path), { read: true });
    try {
      await directory.sync();
    } finally {
      directory.close();
    }
  } finally {
    lock.close();
  }
}

export async function main(args = Deno.args) {
  const { command, flags } = parseMigrationArgs(args);
  const manifest = await readJson<BridgeManifest>(flags.manifest);
  const deployment = normalizeBridgeManifestConfig(manifest)
    .deployment as unknown as DeploymentTemplate;
  const readOnly = ["prepare", "inspect", "verify"].includes(command);
  const lucid = await buildOperationalLucid({
    keyEnvironment: "MIGRATION_EXECUTOR_SK",
    walletAddress: flags["wallet-address"],
    readOnly,
  });
  const observed = await inspectMigration(lucid, deployment);
  const signers = flags.signers ? flags.signers.split(",") : [];
  if (
    signers.some((key) => !/^[0-9a-f]{56}$/.test(key)) ||
    new Set(signers).size !== signers.length
  ) throw new Error("--signers requires distinct 28-byte payment key hashes");
  const timing = () => migrationTiming(lucid, Deno.env.get("OGMIOS_URL")!);
  const submit = migrationSubmitter(
    lucid,
    flags.outbox ?? `${flags.plan ?? flags.manifest}.migration-outbox`,
    (entry) => console.log(canonicalMigrationJson(entry)),
    3,
    async () => BigInt((await timing()).slot),
  );
  const expiration = () => {
    const value = flags["expires-at"];
    if (!value || !/^[0-9]+$/.test(value)) {
      throw new Error(
        "Approval requires an explicit --expires-at POSIX timestamp in milliseconds",
      );
    }
    return BigInt(value);
  };
  const emit = async (tx: TxBuilder, label: string) => {
    const completed = await tx.complete({ localUPLCEval: false });
    if (!flags.submit) {
      await writeJson(flags.out, {
        format: "cardano-ibc-migration-unsigned-v1",
        action: label,
        cbor: completed.toCBOR(),
        requiredSigners: signers,
        registry: `${observed.utxo.txHash}#${observed.utxo.outputIndex}`,
        note:
          "Sign this exact body with the required quorum and executor; stale inputs require rebuilding and re-signing.",
      });
      return;
    }
    const signed = await completed.sign.withWallet().complete();
    const bytes = signed.toCBOR().length / 2;
    if (bytes > requireMaxTxSize(lucid.config().protocolParameters)) {
      throw new Error(`Transaction exceeds maxTxSize: ${bytes} bytes`);
    }
    const hash = await submit(signed, `${label}-${signed.toHash()}`);
    console.log(
      canonicalMigrationJson({
        action: label,
        transaction: hash,
        bytes,
        fee: signed.toTransaction().body().fee(),
      }),
    );
    lucid.clearUTxOOverride();
  };
  if (command === "inspect") {
    const host = await lucid.utxoByUnit(
      observed.registry.host_policy + fromText("ibc_host_state"),
    );
    console.log(canonicalMigrationJson({
      registry: observed.registry,
      deployer: Data.from(host.datum!, HostStateDatum).deployer,
      outref: {
        txHash: observed.utxo.txHash,
        outputIndex: observed.utxo.outputIndex,
      },
      finality: "canonical provider observation; no finality assertion",
    }));
    return;
  }
  if (command === "prepare") {
    const artifact = await prepareMigration(
      lucid,
      deployment,
      await readJson<SuccessorBlueprint>(flags.blueprint),
      flags.mode === "repair" ? "Repair" : "Standard",
    );
    await writeJson(flags.out, artifact);
    console.log(canonicalMigrationJson({
      path: flags.out,
      mode: flags.mode ?? "standard",
      sha256: await migrationArtifactDigest(artifact),
      instruction:
        "Review all five applied scripts, complete addresses and the compatibility boundary; back up this artifact before approval.",
    }));
    return;
  }
  if (
    [
      "restrict",
      "propose-restoration",
      "rotate-emergency",
      "restore",
      "cancel-restoration",
    ]
      .includes(command)
  ) {
    const maskText = flags.mask;
    if (
      ["restrict", "propose-restoration"].includes(command) &&
      (!maskText || !/^[0-9]+$/.test(maskText) || BigInt(maskText) > 15n)
    ) {
      throw new Error(
        "--mask must be 0–15: traffic/topology=1, clients=2, heartbeat=4, code-migration=8",
      );
    }
    const input = flags["emergency-authority"]
      ? await readJson<{ signers: string[]; quorum: string }>(
        flags["emergency-authority"],
      )
      : observed.registry.emergency.authority;
    const authority = { signers: input.signers, quorum: BigInt(input.quorum) };
    const action = command === "restrict"
      ? { Restrict: { mask: BigInt(maskText) } }
      : command === "propose-restoration"
      ? {
        ProposeRestoration: {
          mask: BigInt(maskText),
          authority,
          expires_at: expiration(),
        },
      }
      : command === "rotate-emergency"
      ? { ProposeEmergencyRotation: { authority, expires_at: expiration() } }
      : command === "restore"
      ? "Restore" as const
      : "CancelRestoration" as const;
    await emit(
      (await migrationControl(
        lucid,
        deployment,
        action,
        await timing(),
        signers,
      )).tx,
      command,
    );
    return;
  }
  if (command === "nominate-client-recovery") {
    const token = (name: string) => {
      const unit = flags[name];
      if (!unit || !/^[0-9a-f]{58,120}$/.test(unit) || unit.length % 2 !== 0) {
        throw new Error(`--${name} requires a full client token unit`);
      }
      return { policy_id: unit.slice(0, 56), name: unit.slice(56) };
    };
    const built = await migrationControl(
      lucid,
      deployment,
      {
        Propose: {
          proposal: {
            RecoverClient: {
              nonce: observed.registry.nonce + 1n,
              source_generation: observed.registry.current.generation,
              subject_token: token("subject-client-unit"),
              substitute_token: token("substitute-client-unit"),
            },
          },
          expires_at: expiration(),
        },
      },
      await timing(),
      signers,
    );
    await emit(built.tx, command);
    return;
  }
  if (command === "nominate-deployer") {
    const successor = (flags.successor ?? "").trim()
      .toLowerCase();
    if (!/^[0-9a-f]{56}$/.test(successor)) {
      throw new Error(
        "nominate-deployer requires --successor payment key hash",
      );
    }
    const host = await lucid.utxoByUnit(
      observed.registry.host_policy + fromText("ibc_host_state"),
    );
    if (Data.from(host.datum!, HostStateDatum).deployer === successor) {
      throw new Error("The nominated successor is already the deployer");
    }
    await emit(
      (await migrationControl(
        lucid,
        deployment,
        {
          Propose: {
            proposal: {
              NominateDeployer: {
                nonce: observed.registry.nonce + 1n,
                source_generation: observed.registry.current.generation,
                successor,
              },
            },
            expires_at: expiration(),
          },
        },
        await timing(),
        signers,
      )).tx,
      command,
    );
    return;
  }
  if (command === "graduate-deployer") {
    await emit(
      (await migrationControl(
        lucid,
        deployment,
        "GraduateDeployer",
        await timing(),
        signers,
      )).tx,
      command,
    );
    return;
  }
  if (command === "cancel" || command === "activate-authority") {
    await emit(
      (await migrationControl(
        lucid,
        deployment,
        command === "cancel" ? "Cancel" : "RotateAuthority",
        await timing(),
        signers,
      )).tx,
      command,
    );
    return;
  }
  if (command === "rotate") {
    if (!flags.governance) {
      throw new Error(
        "rotate requires --governance JSON with explicit signers, quorum and delay_ms",
      );
    }
    const input = await readJson<
      { signers: string[]; quorum: string; delay_ms: string }
    >(flags.governance);
    const governance = {
      ...input,
      quorum: BigInt(input.quorum),
      delay_ms: BigInt(input.delay_ms),
    };
    assertGovernance(governance);
    await emit(
      (await migrationControl(
        lucid,
        deployment,
        {
          Propose: {
            proposal: {
              Rotate: { nonce: observed.registry.nonce + 1n, governance },
            },
            expires_at: expiration(),
          },
        },
        await timing(),
        signers,
      )).tx,
      command,
    );
    return;
  }
  const artifact = await readJson<MigrationArtifact>(flags.plan);
  const mode = validateMigrationArtifact(lucid, observed.registry, artifact)
    .mode.toLowerCase();
  if (command === "authorize" && (flags.mode ?? "standard") !== mode) {
    throw new Error(
      "Upgrade mode differs from the reviewed plan. A repair skips draining and requires explicit --mode repair at approval.",
    );
  }
  console.log(
    canonicalMigrationJson({
      mode,
      planSha256: await migrationArtifactDigest(artifact),
    }),
  );
  if (command === "publish") {
    await publishMigration(
      lucid,
      deployment,
      artifact,
      submit,
      timing,
      (updated) => persistPublicationInventory(flags.manifest, updated),
      (entry) => console.log(canonicalMigrationJson(entry)),
    );
    return;
  }
  if (command === "authorize") {
    await emit(
      (await authorizeMigration(lucid, deployment, artifact, {
        ...await timing(),
        expiresAt: expiration(),
      }, signers)).tx,
      command,
    );
    return;
  }
  if (command === "verify") {
    const verified = await verifyAndInstallMigration(
      lucid,
      deployment,
      artifact,
    );
    await writeJson(
      flags.out,
      createBridgeManifest(verified.deployment, manifest.cardano),
    );
    console.log(canonicalMigrationJson(verified.evidence));
    return;
  }
  // Confirm each checkpoint before reading the next prefix. An interrupted
  // executor or an offline signer can resume from the canonical registry.
  for (;;) {
    const step = await nextMigrationStep(
      lucid,
      deployment,
      artifact,
      await timing(),
    );
    if (step.complete) {
      console.log("Already activated. Run verify to export the manifest.");
      return;
    }
    await emit(
      step.tx,
      step.action === "Activate" ? "activate" : "check-lanes",
    );
    if (!flags.submit || step.action === "Activate") return;
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(
      `migration failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    Deno.exit(1);
  });
}
