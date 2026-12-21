import { shutdownRegistryReference } from "../src/shutdown.ts";
import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  Data,
  fromText,
  getAddressDetails,
  Lucid,
  type LucidEvolution,
  type Script,
  type UTxO,
  validatorToScriptHash,
} from "@lucid-evolution/lucid";
import { Emulator, generateEmulatorAccount } from "@lucid-evolution/provider";
import { createCardanoScalusEvaluator } from "../src/scalus-evaluator.ts";
import { shutdownFixture } from "../src/testing/shutdown-fixture.ts";
import { evaluatedUpdateBudget } from "../src/tendermint-cache-routing.ts";
import { type DeploymentTemplate, readValidator } from "../src/utils.ts";
import { governedHostFixture } from "../src/testing/governed-host.ts";
import {
  HostStateDatum,
  HostStateNftRedeemer,
  HostStateRedeemer,
  OutputReferenceSchema,
} from "../types/index.ts";
import {
  buildFinalizeShutdownTx,
  buildReclaimRecoveryStakeTx,
  groupStakeRefunds,
  MIN_SHUTDOWN_GRACE_PERIOD_MS,
  partitionShutdownReferences,
  shutdownStakeValidators,
  shutdownTiming,
} from "./shutdown-deployment.ts";

const HOST_STATE_TOKEN_NAME = "6962635f686f73745f7374617465";
const MAINNET_MAX_TX_SIZE = 16_384;
const TX_SIZE_HEADROOM = 750;
const HOST_STATE_POLICY = {
  type: "PlutusV3",
  script: "590100",
} as const satisfies Script;
const HOST_STATE_SCRIPT = {
  type: "PlutusV3",
  script: "590101",
} as const satisfies Script;

type RecordedCall = {
  mintingPolicies: Script[];
  spendingValidators: Script[];
  collections: Array<{ utxos: UTxO[]; redeemer: string }>;
  mints: Array<{ assets: Record<string, bigint>; redeemer: string }>;
  payments: Array<{ address: string; assets: Record<string, bigint> }>;
};

function recordingLucid() {
  const calls: RecordedCall = {
    mintingPolicies: [],
    spendingValidators: [],
    collections: [],
    mints: [],
    payments: [],
  };
  const builder: Record<string, unknown> = {};

  builder.attach = {
    MintingPolicy: (policy: Script) => {
      calls.mintingPolicies.push(policy);
      return builder;
    },
    SpendingValidator: (validator: Script) => {
      calls.spendingValidators.push(validator);
      return builder;
    },
  };
  builder.collectFrom = (utxos: UTxO[], redeemer: string) => {
    calls.collections.push({ utxos, redeemer });
    return builder;
  };
  builder.mintAssets = (
    assets: Record<string, bigint>,
    redeemer: string,
  ) => {
    calls.mints.push({ assets, redeemer });
    return builder;
  };
  builder.pay = {
    ToAddress: (address: string, assets: Record<string, bigint>) => {
      calls.payments.push({ address, assets });
      return builder;
    },
  };
  builder.addSignerKey = () => builder;
  builder.validFrom = () => builder;
  builder.validTo = () => builder;

  return {
    lucid: {
      config: () => ({ network: "Preprod" }),
      newTx: () => builder,
    } as unknown as LucidEvolution,
    calls,
  };
}

function testDeployment(): DeploymentTemplate {
  return {
    hostStateNFT: {
      policyId: validatorToScriptHash(HOST_STATE_POLICY),
      name: HOST_STATE_TOKEN_NAME,
      script: HOST_STATE_POLICY.script,
    },
    validators: {
      hostStateStt: {
        script: HOST_STATE_SCRIPT.script,
        scriptHash: validatorToScriptHash(HOST_STATE_SCRIPT),
        refUtxo: testTerminalReference(),
      },
      spendClient: {
        refUtxo: testReclaimableReference(),
      },
    },
  } as unknown as DeploymentTemplate;
}

function testHostUtxo(nftUnit: string): UTxO {
  return {
    txHash: "aa".repeat(32),
    outputIndex: 0,
    address: "addr_test1_host_state",
    assets: {
      lovelace: 5_000_000n,
      [nftUnit]: 1n,
      ["bb".repeat(28) + "01"]: 7n,
    },
  };
}

function testTerminalReference(): UTxO {
  return {
    txHash: "dd".repeat(32),
    outputIndex: 0,
    address: "addr_test1_reference",
    assets: { lovelace: 70_000_000n },
    scriptRef: HOST_STATE_SCRIPT,
  };
}

function testReclaimableReference(): UTxO {
  return {
    ...testTerminalReference(),
    txHash: "ee".repeat(32),
    scriptRef: HOST_STATE_POLICY,
  };
}

Deno.test("shutdown grace starts at the slot-aligned transaction expiry", async () => {
  const account = generateEmulatorAccount({ lovelace: 1_000_000_000n });
  const emulator = new Emulator([account]);
  const lucid = await Lucid(emulator, "Preprod", {
    evaluator: createCardanoScalusEvaluator(),
  });
  lucid.selectWallet.fromSeed(account.seedPhrase);
  const now = emulator.now() + 123;
  const timing = shutdownTiming(lucid, {
    gracePeriodMs: MIN_SHUTDOWN_GRACE_PERIOD_MS,
  }, now);
  const nearFork = shutdownTiming(
    lucid,
    {
      gracePeriodMs: MIN_SHUTDOWN_GRACE_PERIOD_MS,
    },
    now,
    timing.validFrom + 5_000,
  );
  assertEquals(nearFork.validTo, timing.validFrom + 5_000);
  assertEquals(
    nearFork.gracePeriodEnd,
    nearFork.validTo + MIN_SHUTDOWN_GRACE_PERIOD_MS,
  );
  const completed = await lucid.newTx()
    .pay.ToAddress(account.address, { lovelace: 5_000_000n })
    .validFrom(timing.validFrom)
    .validTo(timing.validTo)
    .complete();
  const body = completed.toTransaction().body();
  assertEquals(
    timing.validTo,
    lucid.slotToUnixTime(Number(body.ttl())),
  );
  assertEquals(
    timing.validFrom,
    lucid.slotToUnixTime(Number(body.validity_interval_start())),
  );
  assert(timing.validTo <= now + 10 * 60 * 1000);
  assert(timing.validTo > now);
  assertEquals(
    timing.gracePeriodEnd,
    timing.validTo + MIN_SHUTDOWN_GRACE_PERIOD_MS,
  );
  assertEquals(
    shutdownTiming(lucid, { gracePeriodEnd: timing.gracePeriodEnd }, now),
    timing,
  );
  for (
    const grace of [
      { gracePeriodMs: MIN_SHUTDOWN_GRACE_PERIOD_MS - 1 },
      { gracePeriodEnd: timing.gracePeriodEnd - 1 },
      { gracePeriodEnd: now + MIN_SHUTDOWN_GRACE_PERIOD_MS },
      { gracePeriodMs: Number.MAX_SAFE_INTEGER },
    ]
  ) {
    assertThrows(() => shutdownTiming(lucid, grace, now), Error, "at least");
  }
});

Deno.test("shutdown timing requires exactly one grace period input", () => {
  const { lucid } = recordingLucid();
  for (
    const grace of [{}, {
      gracePeriodMs: 86_400_000,
      gracePeriodEnd: 100_000_000,
    }]
  ) {
    assertThrows(() => shutdownTiming(lucid, grace), Error, "exactly one");
  }
});

Deno.test("reference reclamation uses only known deployment outrefs", () => {
  const deployment = testDeployment();
  const terminalReference = testTerminalReference();
  const reclaimableReference = testReclaimableReference();
  const thirdPartyHostReference = {
    ...testTerminalReference(),
    txHash: "ff".repeat(32),
  };

  assertEquals(
    partitionShutdownReferences(
      deployment,
      [reclaimableReference, thirdPartyHostReference, terminalReference],
    ),
    {
      terminalReference,
      reclaimableReferences: [reclaimableReference],
    },
  );
});

Deno.test("finalize shutdown atomically burns the HostState NFT and its reference", () => {
  const deployment = testDeployment();
  const nftUnit = deployment.hostStateNFT!.policyId +
    deployment.hostStateNFT!.name;
  const unrelatedUnit = "bb".repeat(28) + "01";
  const hostUtxo = testHostUtxo(nftUnit);
  const terminalReference = testTerminalReference();
  const { lucid, calls } = recordingLucid();

  buildFinalizeShutdownTx(
    lucid,
    deployment,
    hostUtxo,
    terminalReference,
    "addr_test1_deployer",
    "cc".repeat(28),
    1_000,
  );

  assertEquals(calls.mintingPolicies, [HOST_STATE_POLICY]);
  assertEquals(calls.spendingValidators[0], HOST_STATE_SCRIPT);
  assertEquals(calls.spendingValidators.length, 2);
  assertEquals(calls.collections.length, 2);
  assertEquals(calls.collections[0].utxos, [hostUtxo]);
  assertEquals(
    Data.from(calls.collections[0].redeemer, HostStateRedeemer),
    "FinalizeShutdown",
  );
  assertEquals(calls.collections[1].utxos, [terminalReference]);
  assertEquals(calls.collections[1].redeemer, Data.void());
  assertEquals(calls.mints.length, 1);
  assertEquals(calls.mints[0].assets, { [nftUnit]: -1n });
  assertEquals(
    Data.from(calls.mints[0].redeemer, HostStateNftRedeemer),
    "BurnFinal",
  );
  assertEquals(calls.payments, [{
    address: "addr_test1_deployer",
    assets: {
      lovelace: 5_000_000n,
      [unrelatedUnit]: 7n,
    },
  }]);
});

Deno.test("finalize shutdown rejects a deployment without its NFT policy", () => {
  const deployment = testDeployment();
  deployment.hostStateNFT!.script = undefined;
  const nftUnit = deployment.hostStateNFT!.policyId +
    deployment.hostStateNFT!.name;
  const { lucid } = recordingLucid();

  assertThrows(
    () =>
      buildFinalizeShutdownTx(
        lucid,
        deployment,
        testHostUtxo(nftUnit),
        testTerminalReference(),
        "addr_test1_deployer",
        "cc".repeat(28),
        1_000,
      ),
    Error,
    "must be migrated instead of finalized",
  );
});

Deno.test("finalize shutdown rejects the wrong terminal reference script", () => {
  const deployment = testDeployment();
  const nftUnit = deployment.hostStateNFT!.policyId +
    deployment.hostStateNFT!.name;
  const terminalReference = {
    ...testTerminalReference(),
    scriptRef: HOST_STATE_POLICY,
  };
  const { lucid } = recordingLucid();

  assertThrows(
    () =>
      buildFinalizeShutdownTx(
        lucid,
        deployment,
        testHostUtxo(nftUnit),
        terminalReference,
        "addr_test1_deployer",
        "cc".repeat(28),
        1_000,
      ),
    Error,
    "does not match the deployed validator",
  );
});

Deno.test("atomic finalization stays below the mainnet transaction size", async () => {
  const account = generateEmulatorAccount({ lovelace: 1_000_000_000n });
  const emulator = new Emulator([account]);
  const lucid = await Lucid(emulator, "Preprod", {
    evaluator: createCardanoScalusEvaluator(),
  });
  lucid.selectWallet.fromSeed(account.seedPhrase);

  const nonce = {
    transaction_id: "10".repeat(32),
    output_index: 0n,
  };
  const [nftPolicy, nftPolicyId] = readValidator(
    "host_state_nft.host_state_nft.mint",
    lucid,
    [nonce],
    Data.Tuple([OutputReferenceSchema]) as unknown as [typeof nonce],
  );
  const dummyHash = "20".repeat(28);
  const [hostValidator, hostValidatorHash, hostAddress] = governedHostFixture(
    lucid,
    emulator,
    nftPolicyId,
    dummyHash,
    dummyHash,
    dummyHash,
    "21".repeat(28),
    "22".repeat(28),
    "23".repeat(28),
  );
  const [, referenceValidatorHash, referenceAddress] = readValidator(
    "reference_validator.refer_only.else",
    lucid,
    [nftPolicyId],
    Data.Tuple([Data.Bytes()]) as unknown as [string],
  );
  const signer = getAddressDetails(account.address).paymentCredential;
  assert(signer?.type === "Key");
  const hostUnit = nftPolicyId + fromText("ibc_host_state");
  const now = emulator.now();
  const hostDatum = Data.to(
    {
      state: {
        version: 1n,
        ibc_state_root: "00".repeat(32),
        next_client_sequence: 0n,
        next_connection_sequence: 0n,
        next_channel_sequence: 0n,
        bound_port: [],
        last_update_time: BigInt(now),
      },
      nft_policy: nftPolicyId,
      deployer: signer.hash,
      control: {
        port_registry: new Map(),
        shutdown: {
          ShuttingDown: {
            initiated_at: BigInt(now),
            grace_period_end: BigInt(now),
          },
        },
        live_clients: 0n,
        live_connections: 0n,
        live_channels: 0n,
        last_heartbeat_time: 0n,
      },
    },
    HostStateDatum,
    { canonical: true },
  );
  const hostUtxo: UTxO = {
    txHash: "30".repeat(32),
    outputIndex: 0,
    address: hostAddress,
    assets: { lovelace: 10_000_000n, [hostUnit]: 1n },
    datum: hostDatum,
  };
  const terminalReference: UTxO = {
    txHash: "40".repeat(32),
    outputIndex: 0,
    address: referenceAddress,
    assets: { lovelace: 70_000_000n },
    datum: Data.void(),
    scriptRef: hostValidator,
  };
  emulator.ledger[hostUtxo.txHash + hostUtxo.outputIndex] = {
    utxo: hostUtxo,
    spent: false,
  };
  emulator.ledger[
    terminalReference.txHash + terminalReference.outputIndex
  ] = { utxo: terminalReference, spent: false };

  const deployment = {
    hostStateNFT: {
      policyId: nftPolicyId,
      name: fromText("ibc_host_state"),
      script: nftPolicy.script,
    },
    validators: {
      hostStateStt: {
        script: hostValidator.script,
        scriptHash: hostValidatorHash,
        address: hostAddress,
        refUtxo: terminalReference,
      },
    },
  } as unknown as DeploymentTemplate;
  const completed = await buildFinalizeShutdownTx(
    lucid,
    deployment,
    hostUtxo,
    terminalReference,
    account.address,
    signer.hash,
    now,
  ).complete({ localUPLCEval: true });
  const signed = await completed.sign.withWallet().complete();
  const transaction = signed.toTransaction();

  assertEquals(transaction.body().reference_inputs()?.len() ?? 0, 1);
  const inputs = transaction.body().inputs();
  assert(
    Array.from({ length: inputs.len() }, (_, index) => inputs.get(index)).some(
      (input) =>
        input.transaction_id().to_hex() === terminalReference.txHash &&
        Number(input.index()) === terminalReference.outputIndex,
    ),
  );
  const scripts = transaction.witness_set().plutus_v3_scripts();
  const witnessHashes = new Set(
    Array.from(
      { length: scripts?.len() ?? 0 },
      (_, index) => scripts!.get(index).hash().to_hex(),
    ),
  );
  assertEquals(witnessHashes.has(hostValidatorHash), false);
  assertEquals(witnessHashes.has(referenceValidatorHash), true);
  assertEquals(witnessHashes.has(nftPolicyId), true);
  assertEquals(witnessHashes.size, 2);
  const signedBytes = signed.toCBOR().length / 2;
  assert(
    signedBytes <= MAINNET_MAX_TX_SIZE - TX_SIZE_HEADROOM,
    `Atomic finalization is ${signedBytes} bytes, above the safe transaction budget`,
  );
  assertEquals(await signed.submit(), signed.toHash());
});

Deno.test("cached shutdown refunds every forwarded credential deposit before HostState removal", async () => {
  const f = await shutdownFixture(0n, "cached");
  const validators = shutdownStakeValidators(f.deployment);
  assertEquals(validators.length, 11);
  for (const validator of validators) {
    assertEquals(
      (await f.emulator.getRewardAccount(validator.address)).registered,
      true,
    );
  }
  const balance = async () =>
    (await f.lucid.utxosAt(f.account.address)).reduce(
      (sum, utxo) => sum + utxo.assets.lovelace,
      0n,
    );
  const before = await balance();
  const recorded = f.lucid.config().protocolParameters!.keyDeposit;
  const current = recorded + 123n;
  f.lucid.config().protocolParameters = {
    ...f.lucid.config().protocolParameters!,
    keyDeposit: current,
  };
  const completed = await buildReclaimRecoveryStakeTx(
    f.lucid,
    validators,
    f.hostUtxo,
    f.hostDatum.deployer,
    f.emulator.now(),
    await shutdownRegistryReference(f.lucid, f.deployment),
    recorded,
  ).complete({ localUPLCEval: true });
  const signed = await completed.sign.withWallet().complete();
  assertEquals(f.lucid.config().protocolParameters!.keyDeposit, current);
  assertEquals(
    signed.toTransaction().body().certs()!.get(0).as_unreg_cert()!.deposit(),
    recorded,
  );
  assert(
    evaluatedUpdateBudget(signed, f.emulator.protocolParameters, 0)
      .withinLedger,
  );
  await signed.submit();
  f.emulator.awaitBlock();
  for (const validator of validators) {
    assertEquals(
      (await f.emulator.getRewardAccount(validator.address)).registered,
      false,
    );
  }
  assertEquals(
    await balance(),
    before +
      BigInt(f.emulator.protocolParameters.keyDeposit) *
        BigInt(validators.length) -
      signed.toTransaction().body().fee(),
  );
  const host = await f.lucid.utxoByUnit(
    f.deployment.hostStateNFT!.policyId + f.deployment.hostStateNFT!.name,
  );
  assertEquals(host.txHash, f.hostUtxo.txHash);
  assertEquals(host.outputIndex, f.hostUtxo.outputIndex);
});

Deno.test("cached shutdown refuses missing credential inventory", async () => {
  const f = await shutdownFixture(0n, "cached");
  const deployment = { ...f.deployment, cachedTendermint: undefined };
  assertThrows(
    () => shutdownStakeValidators(deployment),
    Error,
    "complete script inventory",
  );
});

Deno.test("cached shutdown keeps every additional script reference in its reclaim inventory", async () => {
  const f = await shutdownFixture(0n, "cached");
  const cached = f.deployment.cachedTendermint;
  assert(cached);
  const refs = [
    f.deployment.validators.hostStateStt.refUtxo,
    ...Object.values(cached.validators).map((validator) => validator.refUtxo),
  ];
  const partition = partitionShutdownReferences(f.deployment, refs);
  assertEquals(partition.terminalReference.txHash, refs[0].txHash);
  assertEquals(partition.terminalReference.outputIndex, refs[0].outputIndex);
  assertEquals(partition.reclaimableReferences.length, 6);
  const broken = structuredClone(f.deployment);
  delete (broken.cachedTendermint!.validators as Partial<
    NonNullable<DeploymentTemplate["cachedTendermint"]>["validators"]
  >).generalUpdateCore;
  assertThrows(
    () => shutdownStakeValidators(broken),
    Error,
    "inventory is incomplete",
  );
});

Deno.test("shutdown groups registered credentials by deposit across Ogmios formats", () => {
  const validators = ["a", "b", "c"].map((scriptHash) => ({
    scriptHash,
    address: "stake_" + scriptHash,
  }));
  const entry = (credential: string, lovelace: number) => ({
    from: "script",
    credential,
    deposit: { ada: { lovelace } },
  });
  const a = entry("a", 3_000_000), b = entry("b", 0);
  assertEquals(
    groupStakeRefunds([a, b], validators),
    new Map([[3_000_000n, [validators[0]]], [0n, [validators[1]]]]),
  );
  assertEquals(
    groupStakeRefunds({ a, stake_b: b }, validators),
    groupStakeRefunds([a, b], validators),
  );
  assertEquals(
    groupStakeRefunds([a, entry("c", 3_000_000)], validators).get(3_000_000n),
    [validators[0], validators[2]],
  );
  assertEquals(groupStakeRefunds([], validators).size, 0);
  for (
    const bad of [
      null,
      undefined,
      [a, a],
      [entry("unknown", 1)],
      [{ ...a, from: "verificationKey" }],
      [{ ...a, deposit: {} }],
      [entry("a", -1)],
    ]
  ) {
    assertThrows(
      () => groupStakeRefunds(bad, validators),
      Error,
      "Invalid Ogmios",
    );
  }
});
