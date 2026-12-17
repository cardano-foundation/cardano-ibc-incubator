import { assertEquals, assertRejects } from "@std/assert";
import {
  Data,
  getAddressDetails,
  walletFromSeed,
} from "@lucid-evolution/lucid";
import { HostStateDatum } from "../types/plutus/HostState.ts";
import { buildWalletMintLock } from "../../../packages/cardano-ibc-tx-builder-runtime/src/mintLock.ts";
import { deploymentScenario } from "./testing/shutdown-model.ts";
import {
  checkShutdownDrain,
  type DrainMode,
} from "./testing/shutdown-drain.ts";
for (const mode of ["timeout", "error-ack", "return"] as DrainMode[]) {
  Deno.test(`shutdown drains funded escrow through ${mode} before full reclamation`, async () => {
    await checkShutdownDrain({
      mode,
      amount: 7_000_000n,
      graceDays: 1,
      settleNearDeadline: mode === "return",
    });
  });
}

Deno.test("funded shutdown rejects dependency cleanup after grace until settlement", async () => {
  await checkShutdownDrain({
    mode: "error-ack",
    amount: 7_000_000n,
    graceDays: 1,
    settleAfterGrace: true,
  });
});

Deno.test("MintLock and shutdown both allow voucher returns and refunds", async () => {
  await checkShutdownDrain({
    mode: "voucher",
    amount: 7_000_000n,
    graceDays: 1,
  });
});

Deno.test("admin wallets independently sign and submit the same MintLock body", async () => {
  const seeds = [
    "abandon ".repeat(11) + "about",
    "legal winner thank year wave sausage worth useful legal winner thank yellow",
    "letter advice cage absurd amount doctor acoustic avoid letter advice cage above",
  ];
  const wallets = seeds.map((seed) =>
    walletFromSeed(seed, { network: "Custom" })
  );
  const signers = wallets.map((w) =>
    getAddressDetails(w.address).paymentCredential!.hash
  );
  const f = await deploymentScenario({
    migration: {
      governance: { signers, quorum: 2n, delay_ms: 86_400_000n },
      emergency: { signers: ["ee".repeat(28)], quorum: 1n },
      bootstrapSigners: signers.slice(0, 2),
      signRegistryBootstrap: (tx) =>
        tx.sign.withWallet().sign.withPrivateKey(wallets[1].paymentKey)
          .complete(),
    },
  });
  try {
    const deployment = {
      ...f.deployment,
      hostStateNFT: f.deployment.hostStateNFT!,
    };
    await f.useRegistryReference(false);
    const build = (keys: string[]) =>
      buildWalletMintLock(
        f.lucid,
        deployment,
        deployment.migration!.governanceAuthority,
        "mint-lock",
        f.address,
        keys,
        { validFrom: f.emulator.now(), validTo: f.emulator.now() + 600_000 },
      );
    await assertRejects(() => build([signers[0]]), Error, "quorum");
    // A previous request could have selected an entirely different wallet.
    f.lucid.selectWallet.fromSeed(seeds[2]);
    const draft = await build(signers.slice(0, 2));
    const parts = await Promise.all(
      wallets.slice(0, 2).map((w) =>
        f.lucid.fromTx(draft.cbor).partialSign.withPrivateKey(w.paymentKey)
      ),
    );
    const signed = await f.lucid.fromTx(draft.cbor).assemble(parts).complete();
    assertEquals(await signed.submit(), draft.hash);
    assertEquals(
      Data.from((await f.host()).datum!, HostStateDatum).control.shutdown,
      "MintLocked",
    );
  } finally {
    f.dispose();
  }
});
