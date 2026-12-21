import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  applyDoubleCborEncoding,
  Data,
  fromText,
  getAddressDetails,
  type Script,
  type TxBuilder,
  validatorToRewardAddress,
  validatorToScriptHash,
} from "@lucid-evolution/lucid";
import {
  bech32Address,
  Registry,
  type RegistryRedeemer,
} from "../types/plutus/Migration.ts";
import {
  buildMigrationTransaction,
  readRegistry,
} from "./migration-transactions.ts";
import { nextDrainCheck } from "./migration-drain.ts";
import {
  buildPacketAcknowledgement,
  buildPacketSendBatch,
  buildTransferIntentCancellation,
  packetSendCutoff,
} from "./packet-lane-transactions.ts";
import { fixtureRegistryPolicy } from "./testing/governed-host.ts";
import {
  packetLaneFixture,
  signMeasured,
} from "./testing/packet-lane-fixture.ts";
import { readValidator } from "./utils.ts";

// Seed a live deployment and published hashes. The registry transitions and
// the transfer, acknowledgement and cancellation all run compiled scripts.
async function fixture() {
  const f = await packetLaneFixture();
  const { emulator, deployment } = f;
  const wallet = await f.wallet();
  const signer =
    getAddressDetails(await wallet.wallet().address()).paymentCredential!.hash;
  const unit = fixtureRegistryPolicy + fromText("ibc_implementation_registry");
  const config = deployment.scripts.find((input) =>
    Object.keys(input.assets).some(
      (asset) => asset.endsWith(fromText("ibc_packet_config")),
    )
  )!;
  const configPolicy = Object.keys(config.assets).find((asset) =>
    asset.endsWith(fromText("ibc_packet_config"))
  )!.slice(0, 56);
  const [kernel, , address] = readValidator(
    "implementation_registry.implementation_registry.spend",
    wallet,
    [configPolicy],
  );
  const [authority] = readValidator(
    "governance_authority.governance_authority.withdraw",
    wallet,
    [fixtureRegistryPolicy],
  );
  const index = deployment.scripts.findIndex((s) => s.assets[unit] === 1n);
  const original = deployment.scripts[index];
  const initial = readRegistry(original, unit);
  initial.governance.signers = [signer];
  Object.assign(emulator.ledger[original.txHash + original.outputIndex].utxo, {
    address,
    datum: Data.to(initial, Registry),
  });
  const holder = bech32Address("Custom", initial.identity.reference_holder);
  const publish = (script: Script) =>
    f.seed(holder, { lovelace: 100_000_000n }, Data.void(), {
      ...script,
      script: applyDoubleCborEncoding(script.script),
    });
  const registryReference = publish(kernel);
  publish(authority);
  emulator.chain[validatorToRewardAddress("Custom", authority)] = {
    registeredStake: true,
    delegation: { poolId: null, rewards: 0n },
  };
  const successorReferences = Object.values(deployment.operations).slice(0, 5)
    .map((o) => publish(o.reference.scriptRef!));
  const target = {
    ...initial.current,
    generation: 2n,
    implementations: successorReferences.map((u) =>
      validatorToScriptHash(u.scriptRef!)
    ),
  };
  const timing = () => ({
    validFrom: emulator.now(),
    validTo: emulator.now() + 60_000,
  });
  const current = async () => readRegistry(await wallet.utxoByUnit(unit), unit);
  const build = async (
    action: RegistryRedeemer,
    drain?: Awaited<ReturnType<typeof nextDrainCheck>>,
  ) =>
    (await buildMigrationTransaction(wallet, unit, {
      registry: await wallet.utxoByUnit(unit),
      registryReference,
      successorReferences,
      ...timing(),
      signers:
        typeof action === "object" && "Propose" in action || action === "Cancel"
          ? [signer]
          : [],
      drain,
    }, action)).tx;
  const submit = async (tx: TxBuilder, label: string) => {
    const signed = await signMeasured(wallet, tx, label);
    console.log(label, "fee", signed.toTransaction().body().fee());
    await signed.submit();
    emulator.awaitBlock();
    wallet.clearUTxOOverride();
    deployment.scripts[index] = await wallet.utxoByUnit(unit);
  };
  const approve = async (mode: "Standard" | "Repair") => {
    const old = await current();
    await submit(
      await build({
        Propose: {
          proposal: {
            Replace: {
              source_generation: 1n,
              nonce: old.nonce + 1n,
              target,
              mode,
            },
          },
          expires_at: BigInt(emulator.now() + 3 * 86_400_000),
        },
      }),
      "approve " + mode,
    );
    return packetSendCutoff(deployment.scripts[index]);
  };
  const check = async () => {
    const registry = await current();
    assert(typeof registry.phase === "object");
    return nextDrainCheck(
      wallet,
      registry,
      configPolicy,
      registry.phase.Proposed.checked_lanes,
    );
  };
  const send = async () => {
    const { intents, users } = await f.admit(1);
    const { validFrom, validTo } = timing();
    const batch = await buildPacketSendBatch(
      wallet,
      deployment,
      intents,
      validFrom,
      validTo,
    );
    return { batch, intent: intents[0], owner: users[0] };
  };
  return {
    f,
    wallet,
    emulator,
    deployment,
    approve,
    build,
    submit,
    check,
    current,
    send,
  };
}

Deno.test("standard upgrade waits for an acknowledgement then certifies all lanes before activation", async () => {
  const {
    f,
    wallet,
    emulator,
    deployment,
    approve,
    build,
    submit,
    check,
    current,
    send,
  } = await fixture();
  const cutoff = await approve("Standard");
  assert(cutoff);
  const empty = await check();
  assert(empty.action);
  const { batch } = await send();
  await submit(batch.tx, "send during delay");
  emulator.awaitSlot(86_500);
  const blocked = await send();
  await assertRejects(
    () => signMeasured(wallet, blocked.batch.tx, "late send"),
    Error,
    "failed script execution",
  );
  await (await signMeasured(
    blocked.owner,
    await buildTransferIntentCancellation(
      blocked.owner,
      deployment,
      blocked.intent,
    ),
    "cancel unsent intent",
  )).submit();
  emulator.awaitBlock();
  await assertRejects(check, Error, "Waiting for transfer/channel-0");
  // Bypass the operator preflight and present the live lane carrying the
  // commitment. All other references are still current.
  const references = await Promise.all(
    empty.references.map((input) =>
      wallet.utxoByUnit(
        Object.keys(input.assets).find((unit) => unit !== "lovelace")!,
      )
    ),
  );
  const pending = await build(empty.action, { ...empty, references });
  await assertRejects(
    () => signMeasured(wallet, pending, "pending lane"),
    Error,
    "failed script execution",
  );
  const proof = f.proofs.get(1n)!;
  const ack = await buildPacketAcknowledgement(
    wallet,
    deployment,
    batch.packets[0],
    proof.height,
    proof.proof,
    emulator.now(),
    emulator.now() + 60_000,
  );
  await submit(ack.tx, "acknowledge during drain");
  const drain = await check();
  assert(drain.action);
  assertEquals(drain.total, 16n);
  // Bypass builder preflight. The registry must reject a forged empty inventory.
  const early = await build("Activate", {
    ...drain,
    total: 0n,
    references: drain.references.slice(0, 2),
  });
  await assertRejects(
    () => signMeasured(wallet, early, "skipped drain"),
    Error,
    "failed script execution",
  );
  const missing = await build(drain.action, {
    ...drain,
    references: drain.references.slice(0, -1),
  });
  await assertRejects(
    () => signMeasured(wallet, missing, "missing lane"),
    Error,
    "failed script execution",
  );
  await submit(await build(drain.action, drain), "check 16 lanes");
  const complete = await check();
  assertEquals(complete.action, undefined);
  await submit(await build("Activate", complete), "activate standard");
  assertEquals((await current()).current.generation, 2n);
  assertEquals((await wallet.utxosAt(deployment.batchAddress)).length, 1);
});

Deno.test("cancel discards drain progress and a separately delayed repair can preserve an outstanding packet", async () => {
  const { emulator, approve, build, submit, check, current, send } =
    await fixture();
  await approve("Standard");
  emulator.awaitSlot(86_500);
  const drain = await check();
  assert(drain.action);
  await submit(await build(drain.action, drain), "certify before cancellation");
  await submit(await build("Cancel"), "cancel upgrade");
  await submit((await send()).batch.tx, "send after cancellation");
  await approve("Standard");
  const pending = (await current()).phase;
  assert(typeof pending === "object");
  assertEquals(pending.Proposed.checked_lanes, 0n);
  await submit(await build("Cancel"), "cancel second upgrade");
  assertEquals(await approve("Repair"), undefined);
  await assertRejects(() => build("Activate"), Error, "delayed");
  emulator.awaitSlot(86_500);
  await assertRejects(check, Error, "Waiting for transfer/channel-0");
  await submit(await build("Activate"), "activate repair with pending packet");
  assertEquals((await current()).current.generation, 2n);
});

Deno.test("packet sends enforce the 24 hour timeout from the lower validity bound", async () => {
  const { wallet, emulator, send } = await fixture();
  emulator.awaitSlot(86_400);
  // The same packet times out one hour from now. Backdate only the final
  // lower bound to bypass the builder check and exercise the compiled policy.
  const { batch } = await send();
  const tx = batch.tx.validFrom(emulator.now() - 86_400_000);
  await assertRejects(
    () => signMeasured(wallet, tx, "timeout beyond limit"),
    Error,
    "failed script execution",
  );
});
