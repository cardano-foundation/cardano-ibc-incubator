import { isDeepStrictEqual } from 'node:util';
import type { CML, ProtocolParameters } from '@lucid-evolution/lucid';
import { assertExecutionBudget, parseExecutionLimit } from './executionBudget.ts';

function integer(value: unknown, field: string, minimum = 0): number {
  const n = typeof value === 'bigint' || (typeof value === 'string' && /^(0|-?[1-9]\d*)$/.test(value))
    ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < minimum) {
    throw new Error(`Missing or invalid ledger parameter ${field}`);
  }
  return n;
}

function lovelace(value: any, field: string): bigint {
  const raw = value?.ada?.lovelace ?? value?.lovelace ?? value;
  if (typeof raw === 'bigint' && raw >= 0n) return raw;
  if (typeof raw === 'string' && /^(0|[1-9]\d*)$/.test(raw)) return BigInt(raw);
  return BigInt(integer(raw, field));
}

export function requireMaxTxSize(parameters?: { maxTxSize?: unknown }): number {
  return integer(parameters?.maxTxSize, 'maxTxSize', 1);
}

// Lucid converts prices to CML SubCoin using this denominator. Reject a
// price the installed builder cannot encode instead of rounding its fees.
const PRICE_SCALE = 100_000_000;
function executionPrice(value: any, field: string): number {
  const price = parsePrice(value, field);
  if (!Number.isSafeInteger(price * PRICE_SCALE)) {
    throw new Error(`Lucid cannot represent ${field} exactly`);
  }
  return price;
}

function parsePrice(value: any, field: string): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string' && /^(0|[1-9]\d*)(\.\d+)?$/.test(value) && Number.isFinite(Number(value))) {
    return Number(value);
  }
  const pair = typeof value === 'string' ? value.split('/') : Array.isArray(value) ? value
    : [value?.numerator ?? value?.num ?? value?.[0], value?.denominator ?? value?.den ?? value?.[1]];
  if (pair.length !== 2) throw new Error(`Invalid Ogmios ratio for ${field}`);
  const numerator = integer(pair[0], field);
  const denominator = integer(pair[1], field, 1);
  if (BigInt(numerator) * BigInt(PRICE_SCALE) % BigInt(denominator) !== 0n) {
    throw new Error(`Lucid cannot represent ${field} exactly`);
  }
  return numerator / denominator;
}

function costModel(model: unknown, language: string): number[] {
  // Lucid needs an array for each language. Never substitute another language's costs.
  if (model == null) return [];
  if (typeof model !== 'object' || Object.keys(model).some((key, i) => key !== String(i))) {
    throw new Error(`Ogmios protocol parameters response contains invalid ${language} cost model`);
  }
  const values = Object.values(model);
  // Some ledgers publish Int64 sentinels for disabled older builtins. These
  // bridge validators only run V3. Leave an unrepresentable older model unused.
  if (language !== 'plutus:v3' && values.some(v => String(v) === '9223372036854775807' || v === 2 ** 63)) {
    return [];
  }
  return values.map(v => integer(v, `${language} cost model`, Number.MIN_SAFE_INTEGER));
}

export function mapOgmiosProtocolParameters(result: any): ProtocolParameters {
  if (!result) throw new Error('Ogmios protocol parameters response is missing result');
  // Protocol 11 is the bridge's tested compatibility boundary. Check it
  // before interpreting the remaining fields under the current rules.
  if (result.version?.major !== 11) throw new Error('Cardano protocol version 11 is required');
  const coefficient = result.utxoCostPerByte ?? result.minUtxoDepositCoefficient;
  if (coefficient == null) {
    throw new Error('Ogmios protocol parameters response is missing utxoCostPerByte/minUtxoDepositCoefficient');
  }
  const coinsPerUtxoByte = lovelace(coefficient, 'coinsPerUtxoByte');
  if (result.minUtxoDepositCoefficient != null &&
      coinsPerUtxoByte !== lovelace(result.minUtxoDepositCoefficient, 'minUtxoDepositCoefficient')) {
    throw new Error('Conflicting Ogmios UTxO cost coefficients');
  }
  if (result.minUtxoDepositConstant != null && lovelace(result.minUtxoDepositConstant, 'minUtxoDepositConstant') !== 0n) {
    throw new Error('Lucid cannot apply a nonzero minUtxoDepositConstant');
  }

  const models = result.plutusCostModels;
  const costModels = {
    PlutusV1: costModel(models?.['plutus:v1'], 'plutus:v1'),
    PlutusV2: costModel(models?.['plutus:v2'], 'plutus:v2'),
    PlutusV3: costModel(models?.['plutus:v3'], 'plutus:v3'),
  };
  if (Object.values(costModels).every(model => model.length === 0)) {
    throw new Error('Ogmios protocol parameters response is missing a non-empty Plutus cost model');
  }

  // CML takes only the base price. Its Conway tier width and multiplier are
  // internal, so a different schedule requires a builder upgrade.
  const pricing = result.minFeeReferenceScripts;
  if (pricing?.range !== 25_600 || pricing?.multiplier !== 1.2) {
    throw new Error('Missing or unsupported minFeeReferenceScripts schedule');
  }

  return {
    protocolMajorVersion: integer(result.version?.major, 'version.major', 1),
    protocolMinorVersion: integer(result.version?.minor, 'version.minor'),
    minFeeA: integer(result.minFeeCoefficient, 'minFeeCoefficient'),
    minFeeB: integer(lovelace(result.minFeeConstant, 'minFeeConstant'), 'minFeeConstant'),
    maxTxSize: requireMaxTxSize({ maxTxSize: result.maxTransactionSize?.bytes }),
    maxValSize: integer(result.maxValueSize?.bytes, 'maxValueSize.bytes', 1),
    keyDeposit: lovelace(result.stakeCredentialDeposit, 'stakeCredentialDeposit'),
    poolDeposit: lovelace(result.stakePoolDeposit, 'stakePoolDeposit'),
    drepDeposit: lovelace(result.delegateRepresentativeDeposit, 'delegateRepresentativeDeposit'),
    govActionDeposit: lovelace(result.governanceActionDeposit, 'governanceActionDeposit'),
    priceMem: executionPrice(result.scriptExecutionPrices?.memory, 'scriptExecutionPrices.memory'),
    priceStep: executionPrice(result.scriptExecutionPrices?.cpu, 'scriptExecutionPrices.cpu'),
    maxTxExMem: parseExecutionLimit(result.maxExecutionUnitsPerTransaction?.memory, 'memory'),
    maxTxExSteps: parseExecutionLimit(result.maxExecutionUnitsPerTransaction?.cpu, 'cpu'),
    coinsPerUtxoByte,
    collateralPercentage: integer(result.collateralPercentage, 'collateralPercentage'),
    maxCollateralInputs: integer(result.maxCollateralInputs, 'maxCollateralInputs', 1),
    minFeeRefScriptCostPerByte: integer(pricing.base, 'minFeeReferenceScripts.base'),
    costModels,
  };
}

/** Live bridge validators require V3 even when other cost models are available. */
export function requireBridgeParameters(parameters: ProtocolParameters): ProtocolParameters {
  if (!parameters.costModels.PlutusV3.length) {
    throw new Error('The bridge requires an active plutus:v3 cost model');
  }
  return parameters;
}

/** Lucid captures its fee calculator and cost models when it creates the builder.
 * Mutating the parameters in place would leave those other values stale. */
export function assertCurrentParameters(builtWith: ProtocolParameters | undefined, current: ProtocolParameters): void {
  if (!builtWith || !isDeepStrictEqual(builtWith, current)) {
    throw new Error('Cardano protocol parameters changed. Reinitialize the builder and rebuild the transaction.');
  }
}

export function assertTransactionLimits(
  cml: typeof CML, cbor: string, parameters: ProtocolParameters,
): void {
  if (cbor.length / 2 > requireMaxTxSize(parameters)) throw new Error('Transaction exceeds ledger maxTxSize');
  const tx = cml.Transaction.from_cbor_hex(cbor);
  const body = tx.body();
  assertExecutionBudget(tx.witness_set().redeemers(), parameters);
  // Reference script sizes require resolved UTxOs. The signed bytes alone
  // establish a lower bound covering the linear and execution fees.
  const linearFee = cml.LinearFee.new(
    BigInt(parameters.minFeeA), BigInt(parameters.minFeeB), BigInt(parameters.minFeeRefScriptCostPerByte),
  );
  const price = (value: number) => cml.SubCoin.new(BigInt(value * PRICE_SCALE), BigInt(PRICE_SCALE));
  const prices = cml.ExUnitPrices.new(price(parameters.priceMem), price(parameters.priceStep));
  if (body.fee() < cml.min_fee(tx, linearFee, prices, 0n)) {
    throw new Error('Transaction does not cover the ledger size and execution fees');
  }
  if ((body.collateral_inputs()?.len() ?? 0) > parameters.maxCollateralInputs) {
    throw new Error('Transaction exceeds ledger maxCollateralInputs');
  }
  const totalCollateral = body.total_collateral();
  if (totalCollateral !== undefined && totalCollateral * 100n < body.fee() * BigInt(parameters.collateralPercentage)) {
    throw new Error('Transaction does not cover the ledger collateral percentage');
  }
  const checkOutput = (output: CML.TransactionOutput) => {
    const value = output.amount();
    if (value.to_cbor_bytes().length > parameters.maxValSize) throw new Error('Output exceeds ledger maxValueSize');
    if (value.coin() < cml.min_ada_required(output, parameters.coinsPerUtxoByte)) {
      throw new Error('Output is below the current ledger minimum ADA');
    }
  };
  const outputs = body.outputs();
  for (let index = 0; index < outputs.len(); index++) checkOutput(outputs.get(index));
  const change = body.collateral_return();
  if (change) checkOutput(change);
}
