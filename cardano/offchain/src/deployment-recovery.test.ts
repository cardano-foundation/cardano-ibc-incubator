import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  CML,
  Lucid,
  PROTOCOL_PARAMETERS_DEFAULT,
  walletFromSeed,
} from "@lucid-evolution/lucid";
import { Emulator } from "@lucid-evolution/provider";
import { createDeployment } from "./deployment.ts";
import { testDeploymentGovernance } from "./testing/deployment-governance.ts";
import {
  createCardanoScalusEvaluator,
  customEmulatorSlotConfig,
} from "./scalus-evaluator.ts";

Deno.test("interrupted deployment resumes signed nonce split and partial batches without a new identity", async () => {
  const directory = await Deno.makeTempDir();
  const seed = "abandon ".repeat(11) + "about";
  const address =
    walletFromSeed(seed, { network: "Custom", addressType: "Enterprise" })
      .address;
  const emulator = new Emulator([{
    address,
    seedPhrase: seed,
    privateKey: "",
    assets: { lovelace: 50_000_000_000n },
  }], { ...PROTOCOL_PARAMETERS_DEFAULT, maxTxSize: 16384 });
  emulator.time = Math.floor(Date.now() / 1000) * 1000;
  const originalKupo = Deno.env.get("KUPO_URL");
  const originalMagic = Deno.env.get("CARDANO_NETWORK_MAGIC");
  Deno.env.delete("KUPO_URL");
  Deno.env.set("CARDANO_NETWORK_MAGIC", "42");
  const submitted = new Set<string>();
  emulator.awaitTx = async (hash) =>
    (await emulator.getTransactionStatus(hash)).status === "confirmed";
  let loseFirstResponse = true;
  const submit = emulator.submitTx.bind(emulator);
  emulator.submitTx = async (cbor) => {
    const state = JSON.parse(
      await Deno.readTextFile(`${directory}/journal.json`),
    );
    const hash = CML.hash_transaction(
      CML.Transaction.from_cbor_hex(cbor).body(),
    ).to_hex();
    assert(
      Object.values(state.transactions).some((tx: any) =>
        tx.hash === hash && tx.cbor === cbor
      ),
    );
    assert(
      state.values["initial/applied-plan"],
      "complete plan must precede every broadcast, including nonce split",
    );
    const result = await submit(cbor);
    submitted.add(result);
    emulator.awaitBlock();
    if (loseFirstResponse) {
      loseFirstResponse = false;
      throw new Error("response lost after acceptance");
    }
    return result;
  };
  const rename = Deno.rename;
  let interruptAt = 1;
  let interruptPhase = "";
  Deno.rename = async (from, to) => {
    if (String(to) === `${directory}/journal.json` && interruptPhase) {
      const pending = JSON.parse(await Deno.readTextFile(from));
      if (Object.hasOwn(pending.values, interruptPhase)) {
        interruptPhase = "";
        throw new Error("simulated process interruption");
      }
    }
    await rename(from, to);
    if (String(to) === `${directory}/journal.json` && interruptAt > 0) {
      const state = JSON.parse(await Deno.readTextFile(to));
      if (Object.keys(state.transactions).length === interruptAt) {
        interruptAt = 0;
        throw new Error("simulated process interruption");
      }
    }
  };
  const deploy = async () => {
    const lucid = await Lucid(emulator, "Custom", {
      evaluator: createCardanoScalusEvaluator(),
      slotConfig: customEmulatorSlotConfig(emulator),
    });
    lucid.selectWallet.fromSeed(seed, { addressType: "Enterprise" });
    return await createDeployment(lucid, "emulator", {
      journalDirectory: directory,
      migration: await testDeploymentGovernance(lucid),
    });
  };
  try {
    for (const count of [1, "registry/result", 3, 12, 40]) {
      interruptAt = typeof count === "number" ? count : 0;
      interruptPhase = typeof count === "string" ? count : "";
      await assertRejects(
        async () => {
          await deploy();
        },
        Error,
        "simulated process interruption",
      );
    }
    const deployment = await deploy();
    const count = submitted.size;
    const repeated = await deploy();
    assertEquals(JSON.stringify(repeated), JSON.stringify(deployment));
    assertEquals(submitted.size, count);
    const state = JSON.parse(
      await Deno.readTextFile(`${directory}/journal.json`),
    );
    assert(Object.values(state.transactions).every((tx: any) => tx.confirmed));
    assertEquals(count, Object.keys(state.transactions).length);
  } finally {
    Deno.rename = rename;
    if (originalKupo === undefined) Deno.env.delete("KUPO_URL");
    else Deno.env.set("KUPO_URL", originalKupo);
    if (originalMagic === undefined) Deno.env.delete("CARDANO_NETWORK_MAGIC");
    else Deno.env.set("CARDANO_NETWORK_MAGIC", originalMagic);
    await Deno.remove(directory, { recursive: true });
  }
});
