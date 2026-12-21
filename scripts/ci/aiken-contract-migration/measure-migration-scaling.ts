/** Offline, compiled standard upgrade costs at explicit retained protocol parameters.
 * State/NFTs are seeded: this is not evidence of their creation or a populated
 * lifecycle. The real node rehearsal supplies those independent checks. */
import type { ProtocolParameters } from "@lucid-evolution/lucid";
import { runOperatorPopulation } from "../../../cardano/offchain/src/testing/migration-operator.ts";
import { canonicalMigrationJson } from "../../../cardano/offchain/src/migration-plan.ts";

const [parametersPath, reportPath] = Deno.args;
if (!parametersPath || !reportPath) {
  throw new Error(
    "Usage: measure-migration-scaling.ts CARDANO_CLI_PROTOCOL_PARAMETERS NEW_REPORT_JSON",
  );
}
const raw = await Deno.readTextFile(parametersPath), p = JSON.parse(raw);
const inactiveModelAdjustments: { version: string; index: number }[] = [];
function costModel(version: "PlutusV1" | "PlutusV2" | "PlutusV3") {
  const costs: unknown = p.costModels?.[version];
  if (
    !Array.isArray(costs) || costs.some((cost) => !Number.isInteger(cost))
  ) {
    throw new Error(`Missing or invalid ${version} cost model`);
  }
  return costs.map((cost, index) => {
    if (Number.isSafeInteger(cost)) return cost;
    if (version === "PlutusV3") {
      throw new Error(
        "Cannot measure with an inexact active PlutusV3 cost model",
      );
    }
    // Lucid requires safe JS integers even for unused language models. These
    // fixtures execute only V3; retain a visible record of inactive sentinels.
    inactiveModelAdjustments.push({ version, index });
    return Math.sign(cost) * Number.MAX_SAFE_INTEGER;
  });
}
if (
  p.protocolVersion?.major !== 11 || !Array.isArray(p.costModels?.PlutusV3) ||
  p.costModels.PlutusV3.length !== 350
) {
  throw new Error(
    "This rehearsal cost profile requires actual protocol-11 Plutus V3 parameters (350 entries)",
  );
}
const parameters: ProtocolParameters = {
  minFeeA: p.txFeePerByte,
  minFeeB: p.txFeeFixed,
  maxTxSize: p.maxTxSize,
  maxValSize: p.maxValueSize,
  keyDeposit: BigInt(p.stakeAddressDeposit),
  poolDeposit: BigInt(p.stakePoolDeposit),
  drepDeposit: BigInt(p.dRepDeposit),
  govActionDeposit: BigInt(p.govActionDeposit),
  priceMem: p.executionUnitPrices.priceMemory,
  priceStep: p.executionUnitPrices.priceSteps,
  maxTxExMem: BigInt(p.maxTxExecutionUnits.memory),
  maxTxExSteps: BigInt(p.maxTxExecutionUnits.steps),
  coinsPerUtxoByte: BigInt(p.utxoCostPerByte),
  collateralPercentage: p.collateralPercentage,
  maxCollateralInputs: p.maxCollateralInputs,
  minFeeRefScriptCostPerByte: p.minFeeRefScriptCostPerByte,
  costModels: {
    PlutusV1: costModel("PlutusV1"),
    PlutusV2: costModel("PlutusV2"),
    PlutusV3: costModel("PlutusV3"),
  },
};
const measurements = [];
for (const shards of [2, 32, 512]) {
  measurements.push(await runOperatorPopulation(shards, 8, parameters));
}
const digest = Array.from(
  new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw)),
  ),
  (b) => b.toString(16).padStart(2, "0"),
).join("");
await Deno.writeTextFile(
  reportPath,
  canonicalMigrationJson({
    format: "cardano-ibc-upgrade-scaling-v1",
    parametersSha256: digest,
    executedLanguage: "PlutusV3",
    inactiveModelAdjustments,
    limits: {
      memory: parameters.maxTxExMem,
      cpu: parameters.maxTxExSteps,
      bytes: parameters.maxTxSize,
    },
    scope:
      "Offline compiled validators with seeded state and explicit protocol parameters; no node acceptance claim",
    measurements,
  }) + "\n",
  { createNew: true },
);
