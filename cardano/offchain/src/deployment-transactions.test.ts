import { Registry } from "../types/plutus/Migration.ts";
import { DEPLOYMENT_PLAN_FIXTURE } from "./deployment-plan.ts";
import {
  heartbeatWindowAllowed,
  nextHeartbeatTime,
} from "../../../packages/cardano-ibc-tx-builder-runtime/src/heartbeatSchedule.ts";
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  Data,
  fromText,
  getAddressDetails,
  Lucid,
  PROTOCOL_PARAMETERS_DEFAULT,
  type TxSigned,
  type UTxO,
  validatorToScriptHash,
  walletFromSeed,
} from "@lucid-evolution/lucid";
import { Emulator } from "@lucid-evolution/provider";
import { validatorToRewardAddress as logicAddress } from "@lucid-evolution/lucid";
import { forwardSpend } from "../../../packages/cardano-ibc-tx-builder-runtime/src/migrationRuntime.ts";
import { createCardanoScalusEvaluator } from "./scalus-evaluator.ts";
import {
  HostStateDatum,
  HostStateNftRedeemer,
  HostStateRedeemer,
} from "../types/index.ts";
import { loadDeploymentPlan } from "./deployment-plan.ts";
import { shouldUseDedicatedReferenceFunding } from "./deployment.ts";
import {
  buildHostStateBootstrapTx,
  buildMockTokenMintTx,
  buildReferenceBatchTx,
  completeReferenceBatchTx,
  referencePublicationFee,
  verifyReferencePublications,
} from "./deployment-transactions.ts";

const MAX_TX_SIZE = 16_384;
// Public BIP-39 test vector; this wallet is only funded inside the Emulator.
const TEST_SEED = "abandon ".repeat(11) + "about";
const TEST_TIME = 1_700_000_000_000;

const RELAYER_SEED =
  "legal winner thank year wave sausage worth useful legal winner thank yellow";

async function deploymentFixture(
  benchmarkVoucherEnabled = true,
) {
  const address = walletFromSeed(TEST_SEED, {
    addressType: "Base",
    accountIndex: 0,
    network: "Custom",
  }).address;
  const emulator = new Emulator(
    [
      ...[1_000_000_000n, 5_000_000n, 20_000_000n, 20_000_000n, 20_000_000n]
        .map((lovelace) => ({
          seedPhrase: TEST_SEED,
          privateKey: "",
          address,
          assets: { lovelace },
        })),
      {
        seedPhrase: RELAYER_SEED,
        privateKey: "",
        address: walletFromSeed(RELAYER_SEED, {
          addressType: "Base",
          accountIndex: 0,
          network: "Custom",
        }).address,
        assets: { lovelace: 100_000_000n },
      },
    ],
    { ...PROTOCOL_PARAMETERS_DEFAULT, maxTxSize: MAX_TX_SIZE },
  );
  emulator.time = TEST_TIME;
  const lucid = await Lucid(emulator, "Custom", {
    evaluator: createCardanoScalusEvaluator(),
  });
  lucid.selectWallet.fromSeed(TEST_SEED);
  const walletUtxos = await lucid.wallet().getUtxos();
  const nonceUtxo = walletUtxos.find(({ outputIndex }) => outputIndex === 2)!;
  const paymentCredential = getAddressDetails(address).paymentCredential;
  assert(paymentCredential?.type === "Key");
  const outref = (index: number) => ({
    transaction_id: nonceUtxo.txHash,
    output_index: BigInt(index),
  });
  const plan = await loadDeploymentPlan(lucid, {
    migration: DEPLOYMENT_PLAN_FIXTURE.migration,
    heartbeatSchedule: {
      epochOriginMs: TEST_TIME - 216_000_000,
      epochLengthMs: 432_000_000,
    },
    hostStateNonce: outref(2),
    transferModuleNonce: outref(3),
    traceDirectoryNonce: outref(4),
    deployerPaymentKeyHash: paymentCredential.hash,
    benchmarkVoucherEnabled,
  });
  return { lucid, emulator, address, nonceUtxo, plan };
}

function assertSignedTransactionFits(signed: TxSigned, label: string) {
  const transaction = signed.toTransaction();
  const body = transaction.body();
  assert(body.fee() > 0n, `${label}: the balanced transaction has a fee`);
  assertEquals(transaction.witness_set().vkeywitnesses()?.len(), 1);
  const signedBytes = signed.toCBOR().length / 2;
  // The HostState publication uses one dedicated funding input and one output.
  // Keep its tighter limit measured against the actual signed transaction.
  const headroom = 200;
  assert(
    signedBytes <= MAX_TX_SIZE - headroom,
    `${label}: signed transaction is ${signedBytes} bytes, leaving less than ${headroom} bytes below ${MAX_TX_SIZE}`,
  );
  console.log(
    `${label}: ${signedBytes} signed bytes, fee ${body.fee()} lovelace`,
  );
}

Deno.test("publication funding follows the ledger fee and size parameters", () => {
  assertEquals(
    referencePublicationFee({
      maxTxSize: 20_000,
      minFeeA: 88,
      minFeeB: 600_000,
    }),
    2_360_000n,
  );
  assertThrows(() => referencePublicationFee(undefined));
});

Deno.test("every applied reference validator fits its signed production transaction", async (t) => {
  for (const benchmarkVoucherEnabled of [false, true]) {
    const mode = benchmarkVoucherEnabled ? "local-benchmark" : "production";
    const { plan: inventory } = await deploymentFixture(
      benchmarkVoucherEnabled,
    );
    for (const { title } of inventory.referenceValidators) {
      await t.step(
        `${mode}/${title}`,
        async () => {
          const { lucid, emulator, address, plan } = await deploymentFixture(
            benchmarkVoucherEnabled,
          );
          const validator = plan.referenceValidators.find((entry) =>
            entry.title === title
          )!;
          const validators = [validator.script];
          let dedicatedFunding: UTxO | undefined;
          if (shouldUseDedicatedReferenceFunding(validators, MAX_TX_SIZE)) {
            const { totalOutputAssets } = await buildReferenceBatchTx(
              lucid,
              plan.referenceHolder.address,
              validators,
            ).config();
            const fundingLovelace = totalOutputAssets.lovelace +
              referencePublicationFee(lucid.config().protocolParameters);
            const funding = await lucid.newTx()
              .pay.ToAddress(address, { lovelace: fundingLovelace })
              .complete();
            const signedFunding = await funding.sign.withWallet().complete();
            assertSignedTransactionFits(signedFunding, `fund ${title}`);
            const fundingHash = await signedFunding.submit();
            emulator.awaitBlock();
            dedicatedFunding = (await lucid.wallet().getUtxos()).find((utxo) =>
              utxo.txHash === fundingHash &&
              utxo.assets.lovelace === fundingLovelace
            );
            assert(dedicatedFunding);
          }

          const result = await completeReferenceBatchTx(
            lucid,
            plan.referenceHolder.address,
            validators,
            dedicatedFunding && { utxo: dedicatedFunding, leftoverAsFee: true },
          );
          assertSignedTransactionFits(result.signedTx, title);
          const referenceOutputs = result.outputs.filter(({ scriptRef }) =>
            scriptRef
          );
          assertEquals(referenceOutputs.length, 1);
          assertEquals(
            referenceOutputs[0].address,
            plan.referenceHolder.address,
          );
          assertEquals(referenceOutputs[0].datum, undefined);
          assertEquals(
            validatorToScriptHash(referenceOutputs[0].scriptRef!),
            validator.hash,
          );
          assertEquals(referenceOutputs[0].txHash, result.signedTx.toHash());
          assert(result.consumedWalletInputs.length > 0);
          const body = result.signedTx.toTransaction().body();
          if (dedicatedFunding) {
            assertEquals(body.inputs().len(), 1);
            assertEquals(body.outputs().len(), 1);
            assertEquals(
              body.fee(),
              referencePublicationFee(lucid.config().protocolParameters),
            );
            assertEquals(result.consumedWalletInputs, [dedicatedFunding]);
          } else {
            assert(result.outputs.some((output) => output.address === address));
          }
          const inputLovelace = result.consumedWalletInputs.reduce(
            (total, input) => total + input.assets.lovelace,
            0n,
          );
          const outputLovelace = result.outputs.reduce(
            (total, output) => total + output.assets.lovelace,
            0n,
          );
          assertEquals(inputLovelace, outputLovelace + body.fee());
          assertEquals(
            await result.signedTx.submit(),
            result.signedTx.toHash(),
          );
          emulator.awaitBlock();
          const published = await lucid.utxosAt(plan.referenceHolder.address);
          assertEquals(published.length, 1);
          assertEquals(published[0].txHash, result.signedTx.toHash());
          assertEquals(
            verifyReferencePublications(
              result.signedTx.toHash(),
              plan.referenceHolder.address,
              validators,
              result.outputs,
              published,
            ),
            published,
          );
          for (
            const mutation of [
              "hash",
              "index",
              "address",
              "assets",
              "datum",
              "duplicate",
            ] as const
          ) {
            const incorrect = structuredClone(published);
            if (mutation === "hash") incorrect[0].txHash = "00".repeat(32);
            if (mutation === "index") incorrect[0].outputIndex++;
            if (mutation === "address") incorrect[0].address = address;
            if (mutation === "assets") incorrect[0].assets.lovelace++;
            if (mutation === "datum") incorrect[0].datum = Data.to(1n);
            if (mutation === "duplicate") incorrect.push(incorrect[0]);
            assertThrows(
              () =>
                verifyReferencePublications(
                  result.signedTx.toHash(),
                  plan.referenceHolder.address,
                  validators,
                  result.outputs,
                  incorrect,
                ),
              Error,
              mutation === "duplicate" ? "unique" : "signed publication",
            );
          }
        },
      );
    }
  }
});

Deno.test("ordinary reference batches balance change and preserve every script output", async () => {
  const { lucid, emulator, address, plan } = await deploymentFixture();
  const validators = [plan.mintIdentifier.script, plan.mintPort.script];
  assertEquals(
    shouldUseDedicatedReferenceFunding(validators, MAX_TX_SIZE),
    false,
  );
  const result = await completeReferenceBatchTx(
    lucid,
    plan.referenceHolder.address,
    validators,
  );
  assertSignedTransactionFits(result.signedTx, "bootstrap reference batch");
  const references = result.outputs.filter(({ scriptRef }) => scriptRef);
  assertEquals(
    references.map(({ scriptRef }) => validatorToScriptHash(scriptRef!)).sort(),
    validators.map(validatorToScriptHash).sort(),
  );
  assert(result.outputs.some((output) => output.address === address));
  // Fixed inputs and witnesses make this a reproducible measurement.
  const repeated = await completeReferenceBatchTx(
    lucid,
    plan.referenceHolder.address,
    validators,
  );
  assertEquals(repeated.signedTx.toCBOR(), result.signedTx.toCBOR());
  assertEquals(await result.signedTx.submit(), result.signedTx.toHash());
  emulator.awaitBlock();
  assertEquals((await lucid.utxosAt(plan.referenceHolder.address)).length, 2);
});

Deno.test("HostState bootstrap evaluates and fits with inline policy, datum and wallet witness", async () => {
  const { lucid, emulator, nonceUtxo, plan } = await deploymentFixture();
  const hostStateNftUnit = plan.hostNft.hash + fromText("ibc_host_state");
  const datum: HostStateDatum = {
    state: {
      version: 0n,
      ibc_state_root: "00".repeat(32),
      next_client_sequence: 0n,
      next_connection_sequence: 0n,
      next_channel_sequence: 0n,
      bound_port: [],
      last_update_time: BigInt(TEST_TIME),
    },
    nft_policy: plan.hostNft.hash,
    deployer: plan.inputs.deployerPaymentKeyHash,
    control: {
      port_registry: new Map(),
      shutdown: "Active",
      live_clients: 0n,
      live_connections: 0n,
      live_channels: 0n,
      last_heartbeat_time: 0n,
    },
  };
  const encodedDatum = Data.to(datum, HostStateDatum, { canonical: true });
  const completed = await buildHostStateBootstrapTx(lucid, {
    packetPlan: plan,
    nonceUtxo,
    mintingPolicy: plan.hostNft.script,
    hostStateNftUnit,
    hostStateAddress: plan.hostState.address,
    encodedDatum,
    encodedRedeemer: Data.to("MintInitial", HostStateNftRedeemer, {
      canonical: true,
    }),
  }).complete({ localUPLCEval: true });
  const signed = await completed.sign.withWallet().complete();
  assertSignedTransactionFits(signed, "MintHostStateNFT");
  const transaction = signed.toTransaction();
  const scripts = transaction.witness_set().plutus_v3_scripts();
  assertEquals(scripts?.len(), 3);
  assertEquals(
    Array.from(
      { length: scripts!.len() },
      (_, i) => scripts!.get(i).hash().to_hex(),
    ).sort(),
    [plan.hostNft.hash, plan.packetConfig.hash, plan.packetState.hash].sort(),
  );
  assertEquals(transaction.body().reference_inputs()?.len() ?? 0, 0);
  assertEquals(await signed.submit(), signed.toHash());
  emulator.awaitBlock();
  const [host] = await lucid.utxosAt(plan.hostState.address);
  assertEquals(host.assets[hostStateNftUnit], 1n);
  assertEquals(host.datum, encodedDatum);
  assertEquals(host.scriptRef, undefined);
  assertEquals(await lucid.utxosByOutRef([nonceUtxo]), []);
});

Deno.test("mock token mint fits with inline policy, wallet witness and token change", async () => {
  const { lucid, emulator, address, plan } = await deploymentFixture();
  const tokenUnit = plan.mockToken.hash + fromText("mock");
  const completed = await buildMockTokenMintTx(
    lucid,
    plan.mockToken.script,
    tokenUnit,
    address,
  ).complete({ localUPLCEval: true });
  const signed = await completed.sign.withWallet().complete();
  assertSignedTransactionFits(signed, "Mint mock token");
  const transaction = signed.toTransaction();
  const scripts = transaction.witness_set().plutus_v3_scripts();
  assertEquals(scripts?.len(), 1);
  assertEquals(scripts!.get(0).hash().to_hex(), plan.mockToken.hash);
  assertEquals(transaction.body().reference_inputs()?.len() ?? 0, 0);
  assertEquals(await signed.submit(), signed.toHash());
  emulator.awaitBlock();
  const mintedOutputs = (await lucid.utxosAt(address)).filter((utxo) =>
    utxo.txHash === signed.toHash()
  );
  assertEquals(mintedOutputs.length, 2);
  assertEquals(
    mintedOutputs.map((utxo) => utxo.assets[tokenUnit]).sort(),
    [999_999_999n, 9_000_000_000n].sort(),
  );
  assertEquals(
    mintedOutputs.reduce((total, utxo) => total + utxo.assets[tokenUnit], 0n),
    9_999_999_999n,
  );
});

Deno.test("permissionless heartbeat agrees with Gateway timing and permits one per epoch", async () => {
  const { lucid, emulator, nonceUtxo, plan } = await deploymentFixture(false);
  // This isolated heartbeat fixture seeds the authenticated registry reference.
  // The full deployment model separately executes its one-shot mint.
  const registryReference: UTxO = {
    txHash: "ab".repeat(32),
    outputIndex: 0,
    address: plan.implementationRegistry.address,
    assets: {
      lovelace: 10_000_000n,
      [plan.registry.token.policy_id + plan.registry.token.name]: 1n,
    },
    datum: Data.to(plan.registry, Registry),
  };
  emulator.ledger[registryReference.txHash + registryReference.outputIndex] = {
    utxo: registryReference,
    spent: false,
  };
  const [reference, logic] = await (async () => {
    const refs: UTxO[] = [];
    for (
      const script of [plan.hostState.script, plan.implementations[0].script]
    ) {
      const published = await completeReferenceBatchTx(
        lucid,
        plan.referenceHolder.address,
        [script],
      );
      const hash = await published.signedTx.submit();
      emulator.awaitBlock();
      refs.push(
        (await lucid.utxosAt(plan.referenceHolder.address)).find((u) =>
          u.scriptRef && u.txHash === hash
        )!,
      );
    }
    return refs;
  })();
  const unit = plan.hostNft.hash + fromText("ibc_host_state");
  const datum: HostStateDatum = {
    state: {
      version: 0n,
      ibc_state_root: "00".repeat(32),
      next_client_sequence: 0n,
      next_connection_sequence: 0n,
      next_channel_sequence: 0n,
      bound_port: [],
      last_update_time: BigInt(TEST_TIME),
    },
    nft_policy: plan.hostNft.hash,
    deployer: plan.inputs.deployerPaymentKeyHash,
    control: {
      port_registry: new Map(),
      shutdown: "Active",
      live_clients: 0n,
      live_connections: 0n,
      live_channels: 0n,
      last_heartbeat_time: 0n,
    },
  };
  const bootstrap = await buildHostStateBootstrapTx(lucid, {
    packetPlan: plan,
    nonceUtxo,
    mintingPolicy: plan.hostNft.script,
    hostStateNftUnit: unit,
    hostStateAddress: plan.hostState.address,
    encodedDatum: Data.to(datum, HostStateDatum, { canonical: true }),
    encodedRedeemer: Data.to("MintInitial", HostStateNftRedeemer, {
      canonical: true,
    }),
  }).complete({ localUPLCEval: true });
  await (await bootstrap.sign.withWallet().complete()).submit();
  emulator.awaitBlock();
  emulator.chain[logicAddress("Custom", plan.implementations[0].script)] = {
    registeredStake: true,
    delegation: { poolId: null, rewards: 0n },
  };
  lucid.selectWallet.fromSeed(RELAYER_SEED);
  const relayerKey =
    getAddressDetails(await lucid.wallet().address()).paymentCredential;
  assert(relayerKey?.type === "Key");
  assert(relayerKey.hash !== datum.deployer);

  const buildHeartbeat = async (
    forgeClock = false,
    window?: [number, number],
  ) => {
    const [host] = await lucid.utxosAt(plan.hostState.address);
    const old = Data.from(host.datum!, HostStateDatum);
    const from = window?.[0] ?? emulator.now();
    const to = window?.[1] ?? from + 120_000;
    const next: HostStateDatum = {
      ...old,
      state: {
        ...old.state,
        version: old.state.version + 1n,
        last_update_time: BigInt(to),
      },
      control: {
        ...old.control,
        last_heartbeat_time: BigInt(to + (forgeClock ? 86_400_000 : 0)),
      },
    };
    const tx = await forwardSpend(
      lucid.newTx(),
      "Custom",
      host,
      logic,
      plan.implementations[0].hash,
    ).readFrom([reference, registryReference])
      .collectFrom(
        [host],
        Data.to("Heartbeat", HostStateRedeemer, { canonical: true }),
      )
      .pay.ToContract(plan.hostState.address, {
        kind: "inline",
        value: Data.to(next, HostStateDatum, { canonical: true }),
      }, host.assets)
      .validFrom(from).validTo(to).complete({ localUPLCEval: true });
    return { tx, next, host };
  };
  const heartbeat = async (forgeClock = false) => {
    const { tx, next, host } = await buildHeartbeat(forgeClock);
    const signed = await tx.sign.withWallet().complete();
    assertEquals(
      signed.toTransaction().witness_set().vkeywitnesses()?.len(),
      1,
    );
    await signed.submit();
    emulator.awaitBlock();
    const [updated] = await lucid.utxosAt(plan.hostState.address);
    assert(updated.assets.lovelace >= host.assets.lovelace);
    assertEquals(
      Object.fromEntries(
        Object.entries(updated.assets).filter(([asset]) =>
          asset !== "lovelace"
        ),
      ),
      Object.fromEntries(
        Object.entries(host.assets).filter(([asset]) => asset !== "lovelace"),
      ),
    );
    assertEquals(Data.from(updated.datum!, HostStateDatum), next);
    return next;
  };
  const schedule = plan.inputs.heartbeatSchedule!;
  const midpoint = TEST_TIME;
  const end = midpoint + schedule.epochLengthMs / 2;
  // Each decision is checked against the fully applied production validator.
  for (
    const [from, to, allowed] of [
      [midpoint - 1_000, midpoint + 1_000, false],
      [midpoint, midpoint + 1_000, true],
      [midpoint + 3_600_000, midpoint + 3_601_000, true],
      [end - 2_000, end - 1_000, true],
      [end - 1_000, end, false],
      [midpoint, midpoint + 121_000, false],
    ] as const
  ) {
    assertEquals(heartbeatWindowAllowed(schedule, 0n, from, to), allowed);
    if (allowed) await buildHeartbeat(false, [from, to]);
    else await assertRejects(() => buildHeartbeat(false, [from, to]));
  }
  const first = await heartbeat();
  await assertRejects(() => heartbeat());
  emulator.awaitSlot(21_600);
  await assertRejects(() => heartbeat());
  const next = nextHeartbeatTime(
    schedule,
    first.control.last_heartbeat_time,
    emulator.now(),
  );
  const delay = next - emulator.now();
  emulator.awaitSlot(Math.ceil(delay / 1_000));
  await assertRejects(() => heartbeat(true));
  const second = await heartbeat();
  assertEquals(second.state.version, first.state.version + 1n);
});
