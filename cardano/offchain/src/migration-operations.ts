import { requireMaxTxSize } from "../../../packages/cardano-ibc-tx-builder-runtime/src/protocolParameters.ts";
import {
  Data,
  fromText,
  type LucidEvolution,
  type UTxO,
  validatorToRewardAddress,
  validatorToScriptHash,
} from "@lucid-evolution/lucid";
import {
  bech32Address,
  type RegistryRedeemer,
} from "../types/plutus/Migration.ts";
import { HostStateDatum, isShuttingDown } from "../types/plutus/HostState.ts";
import {
  buildReferenceBatchTx,
  completeReferenceBatchTx,
  referencePublicationFee,
} from "./deployment-transactions.ts";
import { buildMigrationTransaction } from "./migration-transactions.ts";
import {
  implementationAccount,
  inspectMigration,
  type MigrationArtifact,
  validateMigrationArtifact,
} from "./migration.ts";
import { canonicalMigrationJson, roleValidators } from "./migration-plan.ts";
import { requireHistoryBootstrap } from "../../../packages/cardano-ibc-tx-builder-runtime/src/historyBootstrap.ts";
import { type DeploymentTemplate } from "./utils.ts";
import { assertRetainedManifest } from "./migration-manifest.ts";
import type { MigrationSubmit } from "./migration-submission.ts";

export async function migrationArtifactDigest(
  artifact: MigrationArtifact,
): Promise<string> {
  return Array.from(
    new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(canonicalMigrationJson(artifact)),
      ),
    ),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

export async function migrationControl(
  lucid: LucidEvolution,
  deployment: DeploymentTemplate,
  action: RegistryRedeemer,
  timing: { validFrom: number; validTo: number },
  signers: string[] = [],
) {
  const { registry, utxo, baseline } = await inspectMigration(
    lucid,
    deployment,
  );
  const references = await lucid.utxosAt(
    bech32Address(
      lucid.config().network || "Custom",
      registry.identity.reference_holder,
    ),
  );
  const reference = references.find((entry) =>
    entry.scriptRef &&
    validatorToScriptHash(entry.scriptRef) ===
      baseline.implementationRegistry!.hash
  );
  if (!reference) {
    throw new Error(
      "Publish the original registry reference script before continuing",
    );
  }
  const object = action === "GraduateDeployer"
    ? await lucid.utxoByUnit(registry.host_policy + fromText("ibc_host_state"))
    : undefined;
  const hostCredential = registry.current.addresses[0].payment_credential;
  const objectReference =
    action === "GraduateDeployer" && "Script" in hostCredential
      ? references.find((entry) =>
        entry.scriptRef &&
        validatorToScriptHash(entry.scriptRef) === hostCredential.Script[0]
      )
      : undefined;
  return buildMigrationTransaction(lucid, deployment.migration!.registryUnit, {
    registry: utxo,
    registryReference: reference,
    object,
    objectReference,
    ...timing,
    signers,
  }, action);
}

/** Reuse canonical publications. Exact signed bytes are measured by the repository's
 * deployment builder. Deposits and fees come solely from the executor wallet.
 */
export async function publishMigration(
  lucid: LucidEvolution,
  deployment: DeploymentTemplate,
  artifact: MigrationArtifact,
  submit: MigrationSubmit,
  timing: () => Promise<{ validFrom: number; validTo: number }>,
  persistInventory: (deployment: DeploymentTemplate) => Promise<void>,
  report: (entry: unknown) => void = console.log,
) {
  const { registry } = await inspectMigration(lucid, deployment);
  validateMigrationArtifact(lucid, registry, artifact);
  const holder = bech32Address(
    lucid.config().network || "Custom",
    registry.identity.reference_holder,
  );
  const activeHost = async () => {
    const host = await lucid.utxoByUnit(
      registry.host_policy + fromText("ibc_host_state"),
    );
    if (
      isShuttingDown(Data.from(host.datum!, HostStateDatum).control.shutdown)
    ) {
      throw new Error("Cannot publish implementations during shutdown");
    }
    return host;
  };
  await activeHost();
  const wallet = await lucid.wallet().address();
  const migration = deployment.migration!;
  const toRegister: string[] = [];
  const publishReference = async (
    validator: MigrationArtifact["validators"][number],
  ): Promise<UTxO> => {
    const existing = (await lucid.utxosAt(holder)).find((entry) =>
      entry.scriptRef &&
      validatorToScriptHash(entry.scriptRef) === validator.hash
    );
    if (existing) {
      report({
        role: validator.title,
        reference: `${existing.txHash}#${existing.outputIndex}`,
        present: true,
      });
      return existing;
    }
    lucid.clearUTxOOverride();
    const scripts = [validator.script];
    const { totalOutputAssets } = await buildReferenceBatchTx(
      lucid,
      holder,
      scripts,
    ).config();
    const fundingAmount = totalOutputAssets.lovelace +
      referencePublicationFee(lucid.config().protocolParameters);
    const fundingHash = await submit({
      build: async (anchor) => {
        lucid.clearUTxOOverride();
        let tx = lucid.newTx().validTo((await timing()).validTo);
        if (anchor) tx = tx.collectFrom([anchor]);
        return await (await tx.pay.ToAddress(wallet, {
          lovelace: fundingAmount,
        }).complete()).sign.withWallet().complete();
      },
    }, `funding-${deployment.migration!.registryUnit}-${validator.hash}`);
    lucid.clearUTxOOverride();
    const dedicated = (await lucid.utxosAt(wallet)).find((entry) =>
      entry.txHash === fundingHash && entry.assets.lovelace === fundingAmount
    );
    if (!dedicated) {
      throw new Error(
        "Confirmed publication funding is not indexed; re-run publish after synchronization",
      );
    }
    let measured: { hash: string; bytes: number; fee: string } | undefined;
    const hash = await submit(
      {
        anchor: dedicated,
        build: async (anchor) => {
          if (!anchor) {
            throw new Error("Publication requires its original funding input");
          }
          lucid.clearUTxOOverride();
          const { signedTx } = await completeReferenceBatchTx(
            lucid,
            holder,
            scripts,
            { utxo: anchor, leftoverAsFee: true },
            (await timing()).validTo,
          );
          const bytes = signedTx.toCBOR().length / 2;
          if (
            bytes > requireMaxTxSize(lucid.config().protocolParameters)
          ) {
            throw new Error(
              `Successor ${validator.title} cannot be published within maxTxSize (${bytes} bytes)`,
            );
          }
          measured = {
            hash: signedTx.toHash(),
            bytes,
            fee: signedTx.toTransaction().body().fee().toString(),
          };
          return signedTx;
        },
      },
      `publication-${validator.hash}-${dedicated.txHash}-${dedicated.outputIndex}`,
    );
    report({
      role: validator.title,
      transaction: hash,
      ...(measured?.hash === hash ? measured : {}),
      deposit: totalOutputAssets.lovelace.toString(),
    });
    const [ref] = await lucid.utxosByOutRef([{ txHash: hash, outputIndex: 0 }]);
    if (
      ref?.address !== holder || !ref.scriptRef ||
      validatorToScriptHash(ref.scriptRef) !== validator.hash
    ) {
      throw new Error(
        "Publication is not indexed at the expected holder. Retry publish.",
      );
    }
    return ref;
  };

  // Never pay a registration deposit without a durable reference that can
  // witness its refund. A cancelled proposal never reaches installation.
  for (const validator of artifact.validators) {
    const { address, registered } = await implementationAccount(
      lucid,
      validator,
    );
    const refUtxo = await publishReference(validator);
    if (
      !migration.implementations.some((v) => v.scriptHash === validator.hash)
    ) {
      const inactive = new Map(
        (migration.inactiveImplementations ?? []).map((v) => [v.scriptHash, v]),
      );
      inactive.set(validator.hash, {
        title: validator.title,
        script: validator.script.script,
        scriptHash: validator.hash,
        address,
        refUtxo,
      });
      migration.inactiveImplementations = [...inactive.values()];
      await persistInventory(deployment);
    }
    if (!registered) toRegister.push(address);
  }
  if (toRegister.length) {
    await submit({
      build: async (anchor) => {
        lucid.clearUTxOOverride();
        const tx = lucid.newTx().readFrom([await activeHost()]).validTo(
          (await timing()).validTo,
        );
        if (anchor) tx.collectFrom([anchor]);
        for (const address of toRegister) tx.register.Stake(address);
        return await (await tx.complete()).sign.withWallet().complete();
      },
    }, "register-" + await migrationArtifactDigest(artifact));
  }
  lucid.clearUTxOOverride();
}

/** Verify the registry and published logic. No inventory scan or port proof
 * is needed because activation cannot spend a single bridge object. */
export async function verifyAndInstallMigration(
  lucid: LucidEvolution,
  deployment: DeploymentTemplate,
  artifact: MigrationArtifact,
) {
  const { registry, utxo, baseline } = await inspectMigration(
    lucid,
    deployment,
  );
  const approved = validateMigrationArtifact(lucid, registry, artifact);
  if (
    registry.phase !== "Ready" || registry.nonce < approved.nonce ||
    canonicalMigrationJson(registry.current) !==
      canonicalMigrationJson(approved.target)
  ) throw new Error("Approved migration is not canonically activated");
  const network = lucid.config().network || "Custom";
  requireHistoryBootstrap(
    deployment.history,
    network === "Mainnet"
      ? 764824073
      : network === "Preprod"
      ? 1
      : network === "Preview"
      ? 2
      : 42,
  );
  const addresses = registry.current.addresses.map((address) =>
    bech32Address(network, address)
  );
  const hostUnit = registry.host_policy + fromText("ibc_host_state");
  const hostUtxo = await lucid.utxoByUnit(hostUnit);
  if (
    hostUtxo.address !== addresses[0] || hostUtxo.assets[hostUnit] !== 1n ||
    !hostUtxo.datum
  ) throw new Error("Missing successor HostState");
  const host = Data.from(hostUtxo.datum, HostStateDatum);
  await assertRetainedManifest(lucid, deployment, baseline, host);
  const registration = host.control.port_registry.get(fromText("transfer"));
  if (
    host.nft_policy !== registry.host_policy ||
    isShuttingDown(host.control.shutdown) ||
    registration?.module_script_hash !== baseline.spendTransferModule.hash
  ) {
    throw new Error(
      "HostState does not authorize the current transfer implementation",
    );
  }
  if (
    canonicalMigrationJson(addresses) !==
      canonicalMigrationJson(roleValidators(baseline).map((v) => v.address))
  ) {
    throw new Error("Permanent spending addresses changed");
  }
  const next = structuredClone(deployment);
  const references = await lucid.utxosAt(
    bech32Address(network, registry.identity.reference_holder),
  );
  const active = artifact.validators.map((validator) => {
    const refUtxo = references.find((entry) =>
      entry.scriptRef &&
      validatorToScriptHash(entry.scriptRef) === validator.hash
    );
    if (!refUtxo) throw new Error("Missing implementation " + validator.hash);
    return {
      title: validator.title,
      script: validator.script.script,
      scriptHash: validator.hash,
      address: validatorToRewardAddress(network, validator.script),
      refUtxo,
    };
  });
  const migration = next.migration!;
  migration.inactiveImplementations = [...new Map(
    [
      ...(migration.inactiveImplementations ?? []),
      ...migration.implementations,
    ].filter((v) => !registry.current.implementations.includes(v.scriptHash))
      .map((v) => [v.scriptHash, v]),
  ).values()];
  migration.implementations = active;
  migration.generation = registry.current.generation.toString();
  migration.registryDatum = utxo.datum!;
  const latest = await lucid.utxoByUnit(migration.registryUnit);
  if (
    latest.txHash !== utxo.txHash || latest.outputIndex !== utxo.outputIndex
  ) {
    throw new Error("Registry changed during verification");
  }
  return {
    deployment: next,
    evidence: {
      registry: utxo.txHash + "#" + utxo.outputIndex,
      generation: migration.generation,
      implementations: registry.current.implementations,
      suppliedArtifactSha256: await migrationArtifactDigest(artifact),
    },
  };
}
