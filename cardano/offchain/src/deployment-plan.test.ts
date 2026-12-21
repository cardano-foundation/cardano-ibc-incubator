import { testDeploymentGovernance } from "./testing/deployment-governance.ts";
import { readValidator } from "./utils.ts";
import { loadCachedTendermintValidators } from "./tendermint-cache-validators.ts";
import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
} from "@std/assert";
import {
  Constr,
  Lucid,
  type LucidEvolution,
  PROTOCOL_PARAMETERS_DEFAULT,
  walletFromSeed,
} from "@lucid-evolution/lucid";
import { Emulator } from "@lucid-evolution/provider";
import { createCardanoScalusEvaluator } from "./scalus-evaluator.ts";
import {
  DEPLOYMENT_PLAN_FIXTURE,
  loadDeploymentPlan,
  loadStagedTendermintValidators,
} from "./deployment-plan.ts";
import {
  buildReferenceValidatorSizeReport,
  createDeployment,
} from "./deployment.ts";
import { RESERVED_DEPLOYMENT_NONCE_COUNT } from "./constants.ts";

const lucidLoader = {
  config: () => ({ network: "Preview" }),
} as unknown as LucidEvolution;
const inputs = { ...DEPLOYMENT_PLAN_FIXTURE, benchmarkVoucherEnabled: false };

Deno.test("mainnet uses the same explicit governance model", async () => {
  const plan = await loadDeploymentPlan(
    { config: () => ({ network: "Mainnet" }) } as unknown as LucidEvolution,
    inputs,
  );
  assertEquals(plan.hostState.title, "forwarding/guard.host_guard.spend");
  assertEquals(plan.registry.governance, inputs.migration.governance);
});

Deno.test("production plan is deterministic and partitions every loaded script by publication", async () => {
  const plan = await loadDeploymentPlan(lucidLoader, inputs);
  assertEquals(await loadDeploymentPlan(lucidLoader, inputs), plan);
  assertEquals(
    plan.validators.length,
    plan.referenceValidators.length + plan.inlineValidators.length,
  );
  assertEquals(
    new Set(plan.validators.map(({ title }) => title)).size,
    plan.validators.length,
  );
  assertEquals(
    new Set(plan.referenceValidators.map(({ hash }) => hash)).size,
    plan.referenceValidators.length,
  );
  assert(plan.referenceValidators.includes(plan.hostState));
  assert(plan.referenceValidators.includes(plan.genericModule));
  assert(plan.inlineValidators.includes(plan.hostNft));
  assert(plan.inlineValidators.includes(plan.mockToken));
  assert(
    plan.referenceValidators.every(({ publication }) =>
      publication === "bootstrap" || publication === "runtime"
    ),
  );
  assert(
    plan.inlineValidators.every(({ publication }) => publication === "inline"),
  );
});

Deno.test("the optional benchmark policy is inventoried and pins the registry variant", async () => {
  const production = await loadDeploymentPlan(lucidLoader, inputs);
  const benchmark = await loadDeploymentPlan(lucidLoader, {
    ...inputs,
    benchmarkVoucherEnabled: true,
  });
  assertEquals(production.benchmarkVoucher, null);
  assert(benchmark.benchmarkVoucher);
  assert(benchmark.referenceValidators.includes(benchmark.benchmarkVoucher));
  assertEquals(
    benchmark.referenceValidators.length,
    production.referenceValidators.length + 1,
  );
  assertNotEquals(benchmark.traceRegistry.hash, production.traceRegistry.hash);
  for (
    const validator of production.validators.filter(({ title }) =>
      title !== production.traceRegistry.title
    )
  ) {
    assertEquals(
      benchmark.validators.find(({ title }) => title === validator.title),
      validator,
    );
  }
});

Deno.test("the standard client publishes direct verification and staged fallback", async () => {
  const plan = await loadDeploymentPlan(lucidLoader, inputs);
  const staged = loadStagedTendermintValidators(
    lucidLoader,
    plan.hostNft.hash,
    plan.recoverClient.hash,
    "ee".repeat(28),
  );
  assertEquals(plan.updateClient.hash, staged.updateClient.scriptHash);
  assertEquals(plan.sessionSpend.hash, staged.sessionSpend.scriptHash);
  assertEquals(plan.sessionMint.hash, staged.sessionMint.policyId);
  const cached = loadCachedTendermintValidators(
    lucidLoader,
    plan.hostNft.hash,
    plan.recoverClient.hash,
    plan.mintImplementationRegistry.hash,
  );
  assertEquals(plan.spendClient.hash, cached.clientSpend[1]);
  assertEquals(plan.cacheMint.hash, cached.cacheMint[1]);
  assertEquals(plan.cachedUpdateClient.hash, cached.update[1]);
  assertEquals(
    plan.spendClient.title,
    "forwarding/guard.client.spend",
  );
  for (
    const validator of [
      plan.sessionSpend,
      plan.sessionMint,
      plan.spendClient,
      plan.recoverClient,
      plan.updateClient,
      plan.cachedUpdateClient,
      plan.verifyCachedClient,
      plan.verifyGeneralCachedClient,
      plan.cacheSpend,
      plan.cacheMint,
    ]
  ) {
    assert(plan.referenceValidators.includes(validator));
  }
});

Deno.test("the plan carries nonce changes through the full applied dependency graph", async () => {
  const original = await loadDeploymentPlan(lucidLoader, inputs);
  const hostChanged = await loadDeploymentPlan(lucidLoader, {
    ...inputs,
    hostStateNonce: { ...inputs.hostStateNonce, output_index: 24n },
  });
  for (
    const key of [
      "hostNft",
      "hostState",
      "mintPort",
      "updateClient",
      "sessionSpend",
      "sessionMint",
      "spendClient",
      "spendConnection",
      "spendTransferModule",
      "genericModule",
      "traceRegistry",
      "referenceHolder",
    ] as const
  ) {
    assertNotEquals(hostChanged[key].hash, original[key].hash, key);
  }
  assertEquals(hostChanged.verifyProof, original.verifyProof);
  const transferChanged = await loadDeploymentPlan(lucidLoader, {
    ...inputs,
    transferModuleNonce: { ...inputs.transferModuleNonce, output_index: 24n },
  });
  assertNotEquals(transferChanged.mintVoucher.hash, original.mintVoucher.hash);
  assertNotEquals(
    transferChanged.implementations[4].hash,
    original.implementations[4].hash,
  );
  assertEquals(
    transferChanged.spendTransferModule.hash,
    original.spendTransferModule.hash,
  );
  assertNotEquals(
    transferChanged.traceRegistry.hash,
    original.traceRegistry.hash,
  );
  assertEquals(transferChanged.hostState, original.hostState);
  const directoryChanged = await loadDeploymentPlan(lucidLoader, {
    ...inputs,
    traceDirectoryNonce: { ...inputs.traceDirectoryNonce, output_index: 24n },
  });
  assertNotEquals(
    directoryChanged.directoryAuthToken,
    original.directoryAuthToken,
  );
  assertNotEquals(directoryChanged.mintVoucher.hash, original.mintVoucher.hash);
  assertNotEquals(
    directoryChanged.traceRegistry.hash,
    original.traceRegistry.hash,
  );
});

Deno.test("every governed deployment reference satisfies the publication guard", async () => {
  for (const benchmarkVoucherEnabled of [false, true]) {
    const plan = await loadDeploymentPlan(lucidLoader, {
      ...inputs,
      benchmarkVoucherEnabled,
    });
    const report = buildReferenceValidatorSizeReport(
      plan.referenceValidators.map(({ script }) => script),
      16_384,
    );
    const intrinsicallyOversized = report.filter((
      { intrinsicallyOversized },
    ) => intrinsicallyOversized).map((entry) => ({
      title: plan.referenceValidators[entry.index].title,
      ...entry,
    }));
    assertEquals(
      intrinsicallyOversized,
      [],
      `benchmarkVoucherEnabled=${benchmarkVoucherEnabled}`,
    );
  }
});

for (const splitRequired of [false, true]) {
  Deno.test(`deployment preflight aborts before submitting ${splitRequired ? "nonce split" : "recovery registration"}`, async () => {
    // Public BIP-39 test vector. This wallet exists only in the Emulator.
    const seed = "abandon ".repeat(11) + "about";
    const address = walletFromSeed(seed, { network: "Custom" }).address;
    const funding = splitRequired
      ? [2_000_000_000n]
      : Array(RESERVED_DEPLOYMENT_NONCE_COUNT + 16).fill(30_000_000n);
    const emulator = new Emulator(
      funding.map((lovelace) => ({
        seedPhrase: seed,
        privateKey: "",
        address,
        assets: { lovelace },
      })),
      {
        ...PROTOCOL_PARAMETERS_DEFAULT,
        maxTxSize: 5_000,
      },
    );
    const lucid = await Lucid(emulator, "Custom", {
      evaluator: createCardanoScalusEvaluator(),
    });
    lucid.selectWallet.fromSeed(seed);
    let submissions = 0;
    emulator.submitTx = () => {
      submissions++;
      return Promise.reject(new Error("Preflight must stop before submission"));
    };
    await assertRejects(
      async () =>
        createDeployment(lucid, undefined, {
          migration: await testDeploymentGovernance(lucid),
        }),
      Error,
      "complete deployment validator preflight",
    );
    assertEquals(submissions, 0);
  });
}

Deno.test("channel upgrade deployment fixture pins its applied validators", async () => {
  const pins = JSON.parse(
    Deno.readTextFileSync(
      new URL(
        "../../../tests/ibc-state-commitment/channel-upgrade-deployment.json",
        import.meta.url,
      ),
    ),
  );
  const plan = await loadDeploymentPlan(lucidLoader, inputs);
  const validators = [
    plan.spendingChannel.base,
    plan.implementations[3],
    plan.implementations[0],
    ...Object.values(plan.spendingChannel.referredScripts).filter(({ title }) =>
      title.includes("chan_upgrade")
    ),
    plan.hostState,
    plan.verifyProof,
  ];
  assertEquals(pins.schema_version, 6);
  assertEquals(
    Object.fromEntries(validators.map(({ title, hash }) => [title, hash])),
    pins.validators,
  );
});

Deno.test("packet proof routes pin membership separately and publish both references", async () => {
  const plan = await loadDeploymentPlan(lucidLoader, inputs);
  assertNotEquals(plan.verifyMembership.hash, plan.verifyProof.hash);
  assert(plan.referenceValidators.includes(plan.verifyMembership));
  assert(plan.referenceValidators.includes(plan.verifyProof));
  for (
    const name of [
      "acknowledge",
      "receive",
      "timeout",
      "reject",
      "timeout_on_close",
    ]
  ) {
    const params = [
      new Constr(0, [
        plan.packetConfigToken.policy_id,
        plan.packetConfigToken.name,
      ]),
      plan.mintChannel.hash,
      plan.packetState.hash,
      plan.mintClient.hash,
      plan.mintConnection.hash,
      BigInt(plan.packetLaneCount),
      plan.mintVoucher.hash,
      ["acknowledge", "receive"].includes(name)
        ? plan.verifyMembership.hash
        : plan.verifyProof.hash,
    ];
    const [, hash] = readValidator(
      `packet_${name}.packet_${name}.mint`,
      lucidLoader,
      params,
    );
    assertEquals(plan.packetOperations[name].hash, hash, name);
  }
});
