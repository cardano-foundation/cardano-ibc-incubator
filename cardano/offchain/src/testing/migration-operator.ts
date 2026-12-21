import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  CML,
  Data,
  getAddressDetails,
  type ProtocolParameters,
  type TxBuilder,
  validatorToRewardAddress,
} from "@lucid-evolution/lucid";
import { Proposal, Registry } from "../../types/plutus/Migration.ts";
import { accountingFixture, oracleRoot } from "./migration-accounting.ts";
import { loadImplementations, MIGRATION_PROFILE } from "../migration-plan.ts";
import {
  authorizeMigration,
  type MigrationArtifact,
  nextMigrationStep,
  prepareMigration,
} from "../migration.ts";
import type { DeploymentTemplate } from "../utils.ts";

/** The population and published scripts are seeded. All registry transactions
 * use the production builders and execute compiled validators. */
export async function runOperatorPopulation(
  shards: number,
  channels = 1,
  protocolParameters?: ProtocolParameters,
) {
  const f = await accountingFixture(462, {
    escrowShards: shards,
    channelCount: BigInt(channels),
    populateAllChannels: true,
    packetEntries: 0,
    initializeLanes: true,
    protocolParameters,
  });
  const { lucid, emulator, plan } = f;
  const initial = plan.registry;
  assertEquals(oracleRoot(f.committed), f.hostDatum.state.ibc_state_root);
  const deployment = {
    migration: {
      profile: MIGRATION_PROFILE,
      registryUnit: f.registryUnit,
      registryAddress: plan.implementationRegistry.address,
      registryDatum: Data.to(initial, Registry),
      baseline: plan,
    },
  } as unknown as DeploymentTemplate;
  const path = Deno.env.get("MIGRATION_SUCCESSOR_V2_BLUEPRINT");
  let artifact: MigrationArtifact;
  if (path) {
    artifact = await prepareMigration(
      lucid,
      deployment,
      JSON.parse(await Deno.readTextFile(path)),
    );
  } else {
    // Change an applied HostState parameter for a standalone rehearsal without
    // a second compiler run. CI supplies a separately compiled release.
    const validators = loadImplementations(lucid, {
      ...plan,
      inputs: {
        ...plan.inputs,
        heartbeatSchedule: { epochOriginMs: 0, epochLengthMs: 3_600_000 },
      },
    }, f.registration.module_token);
    const target = {
      ...initial.current,
      generation: 2n,
      implementations: validators.map((v) => v.hash),
    };
    artifact = {
      format: "cardano-ibc-upgrade-v1",
      registryUnit: f.registryUnit,
      validators,
      proposal: Data.to({
        Replace: { mode: "Standard", source_generation: 1n, nonce: 1n, target },
      }, Proposal),
    };
  }
  for (const validator of artifact.validators) {
    f.reference(validator.script);
    emulator.chain[validatorToRewardAddress("Custom", validator.script)] = {
      registeredStake: true,
      delegation: { poolId: null, rewards: 0n },
    };
  }
  const objects = structuredClone([
    f.host,
    f.root,
    ...f.channels,
    ...f.lanes,
    ...f.shards.map((s) => s.utxo),
  ]);
  const snapshot = async () =>
    assertEquals(await lucid.utxosByOutRef(objects), objects);
  await snapshot();
  const timing = () => ({
    validFrom: emulator.now(),
    validTo: emulator.now() + 60_000,
  });
  const submit = async (tx: TxBuilder) => {
    const complete = await tx.complete({ localUPLCEval: true });
    const signed = await complete.sign.withWallet().complete();
    const body = signed.toTransaction().body();
    assertEquals(body.mint(), undefined);
    const units = CML.compute_total_ex_units(
      signed.toTransaction().witness_set().redeemers()!,
    );
    const cost = {
      signedBytes: signed.toCBOR().length / 2,
      fee: Number(body.fee()),
      memory: Number(units.mem()),
      cpu: Number(units.steps()),
    };
    await signed.submit();
    emulator.awaitBlock();
    lucid.clearUTxOOverride();
    return cost;
  };
  const approval = await authorizeMigration(lucid, deployment, artifact, {
    ...timing(),
    expiresAt: BigInt(emulator.now() + 3 * 86_400_000),
  }, [getAddressDetails(f.address).paymentCredential!.hash]);
  const authorize = await submit(approval.tx);
  await snapshot();
  emulator.awaitSlot(86_500);
  const checkpoints = [];
  for (let channel = 0; channel < channels; channel++) {
    const step = await nextMigrationStep(lucid, deployment, artifact, timing());
    assert(!step.complete && step.action === "CheckLanes");
    // Discard the unsigned transaction and retry from the canonical NFT.
    const retry = await nextMigrationStep(
      lucid,
      deployment,
      structuredClone(artifact),
      timing(),
    );
    assert(!retry.complete && retry.action === "CheckLanes");
    assertEquals(retry.next, step.next);
    checkpoints.push(await submit(retry.tx));
  }
  const step = await nextMigrationStep(lucid, deployment, artifact, timing());
  assert(!step.complete && step.action === "Activate");
  const activation = await submit(step.tx);
  await snapshot();
  assert(
    (await nextMigrationStep(lucid, deployment, artifact, timing())).complete,
  );
  await assertRejects(
    () =>
      authorizeMigration(lucid, deployment, artifact, {
        ...timing(),
        expiresAt: BigInt(emulator.now() + 3 * 86_400_000),
      }, [getAddressDetails(f.address).paymentCredential!.hash]),
    Error,
    "stale",
  );
  return {
    shards,
    channels,
    checkpoints,
    unchangedOutputs: objects.length,
    authorize,
    activation,
  };
}
