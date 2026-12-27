import { requireMaxTxSize } from "../../../packages/cardano-ibc-tx-builder-runtime/src/protocolParameters.ts";
import { deploymentFromManifest } from "../src/deployment-artifacts.ts";
import {
  applyParamsToScript,
  Constr,
  credentialToAddress,
  Data,
  fromText,
  Kupmios,
  LucidEvolution,
  type TxBuilder,
  type UTxO,
  validatorToScriptHash,
} from "@lucid-evolution/lucid";
import {
  buildVoucherDenomHashFromFullDenom,
  parseVoucherAssetName,
} from "../../../packages/cardano-ibc-trace-registry/src/voucher.ts";
import {
  registrationBucket,
  VoucherRegistrations,
} from "../../../packages/cardano-ibc-tx-builder-runtime/src/voucherRegistration.ts";
import {
  buildLucidWithCompatibleProtocolParameters,
} from "../src/protocol_parameters.ts";
import { AuthTokenSchema } from "../types/index.ts";

const BENCHMARK_VOUCHER_AMOUNT = 1n;
const BENCHMARK_SINK_LOVELACE = 2_000_000n;
const BENCHMARK_SINK_PAYMENT_KEY_HASH = "11".repeat(28);

type ScriptArgs = {
  bucket: number;
  inserts: number;
  json: boolean;
};

type RefUtxo = {
  txHash: string;
  outputIndex: number;
};

type DeploymentInfo = {
  hostStateNFT: { policyId: string; name: string };
  validators: {
    voucherMetadata: { address: string };
    mintVoucher: {
      scriptHash: string;
    };
    spendTraceRegistry: {
      script: string;
      scriptHash: string;
      refUtxo: RefUtxo;
    };
    mintIdentifier: {
      script: string;
      scriptHash: string;
      refUtxo: RefUtxo;
    };
    mintTraceRegistryBenchmarkVoucher?: {
      script: string;
      scriptHash: string;
      refUtxo: RefUtxo;
    };
  };
  traceRegistry?: {
    address: string;
    shardPolicyId: string;
    directory: {
      policyId: string;
      name: string;
    };
  };
};

type PlutusBlueprint = {
  validators?: Array<{
    title?: string;
    hash?: string;
    compiledCode?: string;
  }>;
};

type TraceRegistryConfig = NonNullable<DeploymentInfo["traceRegistry"]>;

type BenchmarkReferenceScripts = {
  spendTraceRegistryValidator: { type: "PlutusV3"; script: string };
  mintTraceRegistryBenchmarkVoucherPolicy: {
    type: "PlutusV3";
    script: string;
  };
};

function usage(): string {
  return ("Usage: deno run --env-file=.env.default --allow-net --allow-env --allow-read --allow-ffi scripts/benchmark-trace-registry-inserts.ts --bucket <0-15> [--inserts <count>] [--json]");
}

function repoRootPath(): string {
  return new URL("../../..", import.meta.url).pathname;
}

function cardanoComposePath(): string {
  return new URL("../../../chains/cardano/docker-compose.yaml", import.meta.url)
    .pathname;
}

function parseArgs(argv: string[]): ScriptArgs {
  let bucket: number | undefined;
  let inserts = 1;
  let json = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case "--bucket": {
        const raw = argv[index + 1];
        if (!raw) {
          throw new Error(usage());
        }
        bucket = Number(raw);
        index += 1;
        break;
      }
      case "--inserts": {
        const raw = argv[index + 1];
        if (!raw) {
          throw new Error(usage());
        }
        inserts = Number(raw);
        index += 1;
        break;
      }
      case "--json":
        json = true;
        break;
      case "--help":
      case "-h":
        console.log(usage());
        Deno.exit(0);
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (
    bucket === undefined || !Number.isInteger(bucket) || bucket < 0 ||
    bucket > 15
  ) {
    throw new Error(
      `${usage()}\n--bucket must be an integer between 0 and 15, received ${
        String(bucket)
      }`,
    );
  }
  if (!Number.isInteger(inserts) || inserts < 1) {
    throw new Error(
      `${usage()}\n--inserts must be an integer >= 1, received ${
        String(inserts)
      }`,
    );
  }

  return {
    bucket,
    inserts,
    json,
  };
}

async function nodeHasLiveUtxo(
  txHash: string,
  outputIndex: number,
): Promise<boolean> {
  const command = new Deno.Command("docker", {
    args: [
      "compose",
      "-f",
      cardanoComposePath(),
      "exec",
      "-T",
      "cardano-node",
      "cardano-cli",
      "query",
      "utxo",
      "--testnet-magic",
      "42",
      "--tx-in",
      `${txHash}#${outputIndex}`,
      "--output-json",
    ],
    cwd: repoRootPath(),
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  });

  const output = await command.output();
  if (!output.success) {
    const stderr = new TextDecoder().decode(output.stderr).trim();
    throw new Error(
      `Failed to query node-backed UTxO liveness for ${txHash}#${outputIndex}: ${stderr}`,
    );
  }

  const stdout = new TextDecoder().decode(output.stdout).trim();
  if (!stdout) {
    return false;
  }

  const parsed = JSON.parse(stdout) as Record<string, unknown>;
  return Object.keys(parsed).length > 0;
}

async function filterNodeLiveUtxos(utxos: UTxO[]): Promise<UTxO[]> {
  const live: UTxO[] = [];
  for (const utxo of utxos) {
    if (await nodeHasLiveUtxo(utxo.txHash, utxo.outputIndex)) {
      live.push(utxo);
    }
  }
  return live;
}

async function refreshWalletFromNodeLiveUtxos(
  lucid: LucidEvolution,
): Promise<void> {
  const walletAddress = await lucid.wallet().address();
  const walletUtxos = await lucid.utxosAt(walletAddress);
  const liveWalletUtxos = await filterNodeLiveUtxos(walletUtxos);

  if (liveWalletUtxos.length === 0) {
    throw new Error(
      `Unable to find any node-live wallet UTxOs at ${walletAddress} for the benchmark wallet`,
    );
  }

  // Keep the private-key wallet selected so signing still works, but constrain
  // coin selection to UTxOs the node itself agrees are currently spendable.
  lucid.wallet().overrideUTxOs(liveWalletUtxos);
}

async function waitForBenchmarkStateToBeSpendable(
  lucid: LucidEvolution,
  registryUnit: string,
  expectedHash: string,
): Promise<void> {
  const maxAttempts = 20;
  const retryDelayMs = 1000;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const registryUtxo = await lucid.utxoByUnit(registryUnit);
      if (
        registryUtxo?.txHash === expectedHash &&
        await nodeHasLiveUtxo(registryUtxo.txHash, registryUtxo.outputIndex)
      ) {
        await refreshWalletFromNodeLiveUtxos(lucid);
        return;
      }
    } catch {
      // Retry until both indexer and node converge on the new writable shard.
    }

    if (attempt < maxAttempts) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }

  throw new Error(
    `Timed out waiting for benchmark state to become node-spendable for unit ${registryUnit}`,
  );
}

async function buildLucid(): Promise<LucidEvolution> {
  const deployerSk = Deno.env.get("DEPLOYER_SK");
  const kupoUrl = Deno.env.get("KUPO_URL");
  const ogmiosUrl = Deno.env.get("OGMIOS_URL");
  const cardanoNetworkMagic = Deno.env.get("CARDANO_NETWORK_MAGIC");

  if (!deployerSk || !kupoUrl || !ogmiosUrl || !cardanoNetworkMagic) {
    throw new Error("Missing required Cardano offchain environment variables");
  }

  const provider = new Kupmios(kupoUrl, ogmiosUrl);
  const originalEvaluateTx = (provider as any).evaluateTx?.bind(provider);
  if (typeof originalEvaluateTx === "function") {
    (provider as any).evaluateTx = async (
      tx: string,
      additionalUTxOs?: any[],
    ) => {
      try {
        return await originalEvaluateTx(tx, additionalUTxOs);
      } catch (error) {
        const dumpId = Date.now();
        const dumpTxPath =
          `/tmp/trace-registry-benchmark-evaluateTx-${dumpId}.tx`;
        const dumpContextPath =
          `/tmp/trace-registry-benchmark-evaluateTx-${dumpId}.context.json`;

        try {
          Deno.writeTextFileSync(dumpTxPath, tx);
          Deno.writeTextFileSync(
            dumpContextPath,
            JSON.stringify(
              {
                additionalUTxOs: additionalUTxOs ?? [],
              },
              (_key, value) =>
                typeof value === "bigint" ? value.toString() : value,
              2,
            ),
          );
          console.error(
            `[DEBUG] benchmark evaluateTx dumped failing tx to ${dumpTxPath}`,
          );
          console.error(
            `[DEBUG] benchmark evaluateTx dumped failure context to ${dumpContextPath}`,
          );
        } catch (dumpError) {
          console.error(
            "[DEBUG] benchmark evaluateTx failed to dump tx/context:",
            dumpError,
          );
        }

        console.error("[DEBUG] benchmark evaluateTx failed:", error);
        throw error;
      }
    };
  }
  const lucid = await buildLucidWithCompatibleProtocolParameters(
    provider,
    ogmiosUrl,
    cardanoNetworkMagic,
  );

  lucid.selectWallet.fromPrivateKey(deployerSk);
  await refreshWalletFromNodeLiveUtxos(lucid);
  return lucid;
}

function loadDeploymentInfo(): DeploymentInfo {
  const manifestPath = Deno.env.get("BRIDGE_MANIFEST_PATH") ??
    "./deployments/bridge-manifest.json";
  return deploymentFromManifest(
    JSON.parse(Deno.readTextFileSync(manifestPath)),
  ) as unknown as DeploymentInfo;
}

function loadCurrentBlueprintValidators(): Record<
  string,
  { hash?: string; compiledCode?: string }
> {
  const plutusJsonUrl = new URL("../../onchain/plutus.json", import.meta.url);
  const blueprint = JSON.parse(
    Deno.readTextFileSync(plutusJsonUrl),
  ) as PlutusBlueprint;

  return Object.fromEntries(
    (blueprint.validators ?? [])
      .filter((validator) => validator.title)
      .map((validator) => [
        validator.title!,
        {
          hash: validator.hash?.toLowerCase(),
          compiledCode: validator.compiledCode,
        },
      ]),
  );
}

function assertBenchmarkDeploymentMatchesCurrentValidators(
  deployment: DeploymentInfo,
) {
  const currentBlueprintValidators = loadCurrentBlueprintValidators();
  const traceRegistryBlueprint = currentBlueprintValidators[
    "trace_registry.spend_trace_registry.spend"
  ];
  const benchmarkVoucherBlueprint = currentBlueprintValidators[
    "minting_trace_registry_benchmark_voucher.mint_trace_registry_benchmark_voucher.mint"
  ];
  const expectedBenchmarkVoucherHash = benchmarkVoucherBlueprint?.hash;

  let expectedSpendTraceRegistryHash: string | undefined = undefined;
  if (traceRegistryBlueprint?.compiledCode) {
    // spendTraceRegistry is parameterized at deployment time, so comparing against the
    // raw blueprint hash produces a false "stale manifest" result even after a fresh
    // local redeploy. Recompute the current-branch script hash with the same runtime
    // parameters the deployer uses for this local deployment.
    const benchmarkVoucherPolicyId = deployment.validators
      .mintTraceRegistryBenchmarkVoucher?.scriptHash ?? "";
    const directoryAuthToken = deployment.traceRegistry
      ? {
        policy_id: deployment.traceRegistry.directory.policyId,
        name: deployment.traceRegistry.directory.name,
      }
      : {
        policy_id: "",
        name: "",
      };
    const parameterizedTraceRegistryScript = {
      type: "PlutusV3" as const,
      script: applyParamsToScript(
        traceRegistryBlueprint.compiledCode,
        [
          deployment.validators.mintIdentifier.scriptHash,
          directoryAuthToken,
          deployment.validators.mintVoucher.scriptHash,
          benchmarkVoucherPolicyId,
          deployment.hostStateNFT.policyId,
        ],
        Data.Tuple([
          Data.Bytes(),
          AuthTokenSchema,
          Data.Bytes(),
          Data.Bytes(),
          Data.Bytes(),
        ]) as unknown as [
          string,
          { policy_id: string; name: string },
          string,
          string,
          string,
        ],
      ),
    };
    expectedSpendTraceRegistryHash = validatorToScriptHash(
      parameterizedTraceRegistryScript,
    ).toLowerCase();
  }

  const deployedSpendTraceRegistryHash = deployment.validators
    .spendTraceRegistry.scriptHash.toLowerCase();
  const deployedBenchmarkVoucherHash = deployment.validators
    .mintTraceRegistryBenchmarkVoucher?.scriptHash?.toLowerCase();

  if (
    expectedSpendTraceRegistryHash &&
    deployedSpendTraceRegistryHash !== expectedSpendTraceRegistryHash
  ) {
    throw new Error(
      "Local bridge-manifest.json is stale for spendTraceRegistry: deployed hash " +
        `${deployedSpendTraceRegistryHash} does not match current branch hash ` +
        `${expectedSpendTraceRegistryHash}. Redeploy the local bridge with the current scripts.`,
    );
  }

  if (
    expectedBenchmarkVoucherHash &&
    deployedBenchmarkVoucherHash !== expectedBenchmarkVoucherHash
  ) {
    throw new Error(
      "Local bridge-manifest.json is stale for mintTraceRegistryBenchmarkVoucher: " +
        `deployed hash ${
          String(deployedBenchmarkVoucherHash)
        } does not match ` +
        `current branch hash ${expectedBenchmarkVoucherHash}. Redeploy the local bridge with the current scripts.`,
    );
  }
}

function getTraceRegistryConfig(
  deployment: DeploymentInfo,
): TraceRegistryConfig {
  if (
    !deployment.traceRegistry?.address || !deployment.traceRegistry.directory
  ) {
    throw new Error("Trace registry is not configured in bridge-manifest.json");
  }

  return deployment.traceRegistry;
}

function benchmarkVoucherPolicyId(deployment: DeploymentInfo): string {
  const policyId = deployment.validators.mintTraceRegistryBenchmarkVoucher
    ?.scriptHash;
  if (!policyId) {
    throw new Error(
      "Local benchmark voucher policy is missing from bridge-manifest.json. Deploy the local benchmark configuration first.",
    );
  }
  return policyId;
}

function expectConstr(
  value: unknown,
  expectedIndex?: number,
): { index: number; fields: unknown[] } {
  if (
    typeof value !== "object" ||
    value === null ||
    !("index" in value) ||
    !("fields" in value)
  ) {
    throw new Error("Expected trace-registry constructor data");
  }

  const constr = value as { index: number; fields: unknown[] };
  if (expectedIndex !== undefined && constr.index !== expectedIndex) {
    throw new Error(
      `Unexpected trace-registry constructor index ${constr.index}, expected ${expectedIndex}`,
    );
  }

  return constr;
}

function benchmarkSinkAddress(lucid: LucidEvolution): string {
  return credentialToAddress(lucid.config().network || "Custom", {
    type: "Key",
    hash: BENCHMARK_SINK_PAYMENT_KEY_HASH,
  });
}

async function findUtxoByUnit(
  lucid: LucidEvolution,
  unit: string,
): Promise<UTxO> {
  const maxAttempts = 10;
  const retryDelayMs = 1000;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const utxo = await lucid.utxoByUnit(unit);
    if (utxo) {
      if (await nodeHasLiveUtxo(utxo.txHash, utxo.outputIndex)) {
        return utxo;
      }
    }

    if (attempt < maxAttempts) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }

  throw new Error(`Unable to find live UTxO with unit ${unit}`);
}

function loadBenchmarkReferenceScripts(
  deployment: DeploymentInfo,
): BenchmarkReferenceScripts {
  const benchmarkPolicy =
    deployment.validators.mintTraceRegistryBenchmarkVoucher;
  if (!benchmarkPolicy?.script) {
    throw new Error(
      "Local benchmark voucher policy script is missing from bridge-manifest.json. Deploy the local benchmark configuration first.",
    );
  }
  if (!deployment.validators.spendTraceRegistry.script) {
    throw new Error(
      "Trace-registry spending validator script is missing from bridge-manifest.json",
    );
  }
  return {
    spendTraceRegistryValidator: {
      type: "PlutusV3",
      script: deployment.validators.spendTraceRegistry.script,
    },
    mintTraceRegistryBenchmarkVoucherPolicy: {
      type: "PlutusV3",
      script: benchmarkPolicy.script,
    },
  };
}

function chooseBenchmarkTrace(
  bucketIndex: number,
  runNonce: number,
  insertIndex: number,
  seenHashes: Set<string>,
): { voucherHash: string; fullDenom: string } {
  for (let attempt = 0; attempt < 100_000; attempt += 1) {
    const fullDenom =
      `transfer/channel-${bucketIndex}/benchmark-${runNonce}-${insertIndex}-${attempt}`;
    const voucherHash = buildVoucherDenomHashFromFullDenom(fullDenom);
    if (registrationBucket(voucherHash) !== bucketIndex) {
      continue;
    }
    if (seenHashes.has(voucherHash)) {
      continue;
    }
    return { voucherHash, fullDenom };
  }

  throw new Error(
    `Unable to derive a unique benchmark trace for bucket ${bucketIndex}`,
  );
}

async function submitCompletedTx(
  lucid: LucidEvolution,
  completedTx: Awaited<ReturnType<TxBuilder["complete"]>>,
  txName: string,
) {
  console.log("Submitting tx [", txName, "]");
  console.log(
    "Submitting tx [",
    txName,
    "]: size in bytes",
    completedTx.toCBOR().length / 2,
  );
  console.log("Submitting tx [", txName, "]: signing ...");
  const signedTx = await completedTx.sign.withWallet().complete();
  console.log(
    "Submitting tx [",
    txName,
    "]: signed tx size in bytes",
    signedTx.toCBOR().length / 2,
  );
  console.log("Submitting tx [", txName, "]: submitting ...");
  const txHash = await signedTx.submit();
  console.log("Submitting tx [", txName, "]: tx hash is", txHash);
  console.log("Submitting tx [", txName, "]: waiting for adoption ...");
  await lucid.awaitTx(txHash, 1000);
  console.log("Submitting tx [", txName, "]: done");
  return txHash;
}

async function loadHashes(lucid: LucidEvolution, deployment: DeploymentInfo) {
  const policy = deployment.validators.mintVoucher.scriptHash;
  const benchmark = benchmarkVoucherPolicyId(deployment);
  const hashes: string[] = [];
  for (
    const output of await lucid.utxosAt(
      deployment.validators.voucherMetadata.address,
    )
  ) {
    for (const unit of Object.keys(output.assets)) {
      if (!unit.startsWith(policy)) continue;
      const name = parseVoucherAssetName(unit.slice(policy.length));
      if (name?.kind === "reference_nft") hashes.push(name.voucherDenomHash);
    }
  }
  for (const output of await lucid.utxosAt(benchmarkSinkAddress(lucid))) {
    for (const unit of Object.keys(output.assets)) {
      if (unit.startsWith(benchmark)) hashes.push(unit.slice(benchmark.length));
    }
  }
  return hashes;
}

async function main() {
  const { bucket, inserts, json } = parseArgs(Deno.args);
  const cardanoNetworkMagic = Deno.env.get("CARDANO_NETWORK_MAGIC");
  if (cardanoNetworkMagic !== "42") {
    throw new Error(
      `benchmark-trace-registry-inserts only supports the local Cardano devnet (network magic 42), received ${
        String(cardanoNetworkMagic)
      }`,
    );
  }

  const lucid = await buildLucid();
  const deployment = loadDeploymentInfo();
  assertBenchmarkDeploymentMatchesCurrentValidators(deployment);
  const registry = getTraceRegistryConfig(deployment);
  const benchmarkPolicyId = benchmarkVoucherPolicyId(deployment);
  const references = loadBenchmarkReferenceScripts(deployment);
  const directory = await findUtxoByUnit(
    lucid,
    registry.directory.policyId + registry.directory.name,
  );
  const inner = expectConstr(Data.from(directory.datum!), 1).fields[0];
  const buckets = expectConstr(inner, 0).fields[0];
  if (!Array.isArray(buckets)) {
    throw new Error("Invalid registration directory");
  }
  const entry = expectConstr(buckets[bucket], 0);
  if (entry.fields.length !== 2 || entry.fields[0] !== BigInt(bucket)) {
    throw new Error("Expected a registration set deployment");
  }
  const unit = registry.shardPolicyId + entry.fields[1];
  const registrations = new VoucherRegistrations();
  const seen = new Set(await loadHashes(lucid, deployment));
  const results = [];
  const nonce = Date.now();
  for (let insertIndex = 1; insertIndex <= inserts; insertIndex++) {
    const { voucherHash, fullDenom } = chooseBenchmarkTrace(
      bucket,
      nonce,
      insertIndex,
      seen,
    );
    const shard = await findUtxoByUnit(lucid, unit);
    const root = expectConstr(Data.from(shard.datum!), 0).fields[0];
    if (typeof root !== "string") {
      throw new Error("Expected a registration root");
    }
    const proof = await registrations.prepare(
      voucherHash,
      root,
      () => Promise.resolve([...seen]),
    );
    const redeemer = Data.to<Data>(
      new Constr<Data>(0, [
        voucherHash,
        fromText(fullDenom),
        proof.emptyLevels,
        proof.siblings,
      ]),
      undefined,
      { canonical: true },
    );
    const token = benchmarkPolicyId + voucherHash;
    const tx = lucid.newTx().readFrom([directory])
      .attach.SpendingValidator(references.spendTraceRegistryValidator)
      .attach.MintingPolicy(references.mintTraceRegistryBenchmarkVoucherPolicy)
      .collectFrom([shard], redeemer)
      .mintAssets({ [token]: BENCHMARK_VOUCHER_AMOUNT }, Data.void())
      .pay.ToContract(registry.address, {
        kind: "inline",
        value: Data.to(new Constr(0, [proof.root])),
      }, shard.assets)
      .pay.ToAddress(benchmarkSinkAddress(lucid), {
        lovelace: BENCHMARK_SINK_LOVELACE,
        [token]: BENCHMARK_VOUCHER_AMOUNT,
      });
    const completed = await tx.complete({ localUPLCEval: false });
    const bytes = completed.toCBOR().length / 2;
    if (bytes > requireMaxTxSize(lucid.config().protocolParameters)) {
      throw new Error("Registration exceeds transaction size limit");
    }
    const txHash = await submitCompletedTx(
      lucid,
      completed,
      "Register benchmark voucher",
    );
    await waitForBenchmarkStateToBeSpendable(lucid, unit, txHash);
    seen.add(voucherHash);
    results.push({
      insertIndex,
      voucherHash,
      fullDenom,
      bucket,
      txHash,
      bytes,
      redeemerBytes: redeemer.length / 2,
    });
  }
  console.log(JSON.stringify({ bucket, inserts, results }, null, json ? 2 : 0));
}

main().catch((error) => {
  console.error(
    `benchmark-trace-registry-inserts failed: ${
      error instanceof Error ? error.message : String(error)
    }`,
  );
  Deno.exit(1);
});
