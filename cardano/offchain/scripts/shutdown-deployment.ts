import { queryLedgerValidityWindow } from "../src/external_cardano.ts";
import { Registry } from "../types/plutus/Migration.ts";
import {
  shutdownRegistryReference,
  withShutdownAuthority,
} from "../src/shutdown.ts";
import { deploymentFromManifest } from "../src/deployment-artifacts.ts";
import { toOgmiosScript } from "../src/ogmios-script.ts";
import {
  assertNoDeploymentState,
  assertStateDrained,
  buildReclaimEscrowTx,
  buildReclaimStateTx,
  buildRetirePacketLanesTx,
  packetShutdownReferences,
  scanDeploymentState,
} from "../src/shutdown.ts";
import {
  applyDoubleCborEncoding,
  Constr,
  Data,
  fromUnit,
  getAddressDetails,
  Kupmios,
  type LucidEvolution,
  type UTxO,
  validatorToScriptHash,
} from "@lucid-evolution/lucid";
import {
  installManagedCardanoAuthFetch,
  resolveManagedKupmiosHeaders,
  resolveManagedKupoAuthUrl,
  resolveManagedKupoRequestVariants,
  resolveManagedKupoUrl,
  resolveManagedOgmiosUrl,
} from "../src/http_auth.ts";
import {
  queryOgmiosJsonRpc,
  resolveOgmiosHttpUrl,
} from "../src/external_cardano.ts";
import { buildLucidWithCompatibleProtocolParameters } from "../src/protocol_parameters.ts";
import {
  type CachedTendermintDeployment,
  type DeployedScriptReference,
  type DeploymentTemplate,
  readValidator,
  submitTx,
} from "../src/utils.ts";
import {
  HostStateDatum,
  type HostStateDatum as HostStateDatumType,
  HostStateNftRedeemer,
  HostStateRedeemer,
  type HostStateRedeemer as HostStateRedeemerType,
  isShuttingDown,
} from "../types/index.ts";

import {
  type MintLockAction as MintLockCommand,
  prepareMintLock,
} from "../../../packages/cardano-ibc-tx-builder-runtime/src/mintLock.ts";

type Command =
  | MintLockCommand
  | "status"
  | "enter"
  | "reclaim-state"
  | "reclaim-reference-scripts"
  | "finalize";

type ScriptArgs = {
  command: Command;
  manifestPath: string;
  gracePeriodEnd?: number;
  gracePeriodMs?: number;
  batchSize: number;
  signers?: string[];
  out?: string;
};

const DEFAULT_BRIDGE_MANIFEST_PATH = "./deployments/bridge-manifest.json";
const DEFAULT_REFERENCE_RECLAIM_BATCH_SIZE = 10;
const DEFAULT_KUPMIOS_SUBMIT_TIMEOUT_MS = 60000;
const TX_VALIDITY_WINDOW_MS = 10 * 60 * 1000;
// Keep aligned with the on-chain minimum shutdown grace period.
export const MIN_SHUTDOWN_GRACE_PERIOD_MS = 24 * 60 * 60 * 1000;

export function shutdownTiming(
  lucid: Pick<
    LucidEvolution,
    "config" | "unixTimeToSlot" | "slotToUnixTime"
  >,
  grace: Pick<ScriptArgs, "gracePeriodEnd" | "gracePeriodMs">,
  now = Date.now(),
  expiry = now + TX_VALIDITY_WINDOW_MS,
) {
  if (
    (grace.gracePeriodEnd === undefined) === (grace.gracePeriodMs === undefined)
  ) {
    throw new Error("Specify exactly one grace period duration or end time");
  }
  const network = lucid.config().network;
  if (!network) {
    throw new Error("Shutdown requires a configured Cardano network");
  }
  const validFrom = lucid.slotToUnixTime(lucid.unixTimeToSlot(now));
  const validTo = lucid.slotToUnixTime(
    lucid.unixTimeToSlot(expiry),
  );
  const gracePeriodEnd = grace.gracePeriodEnd ?? validTo + grace.gracePeriodMs!;
  if (
    !Number.isSafeInteger(validFrom) || !Number.isSafeInteger(validTo) ||
    validTo <= validFrom || !Number.isSafeInteger(gracePeriodEnd) ||
    gracePeriodEnd - validTo < MIN_SHUTDOWN_GRACE_PERIOD_MS
  ) {
    throw new Error(
      `Shutdown requires at least ${MIN_SHUTDOWN_GRACE_PERIOD_MS} ms of grace after transaction expiry ${validTo}`,
    );
  }
  return { validFrom, validTo, gracePeriodEnd };
}

function toJson(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, entry) => typeof entry === "bigint" ? entry.toString() : entry,
    2,
  );
}

type RawKupoValue = {
  coins: number;
  assets: Record<string, number>;
};

type RawKupoUtxo = {
  transaction_id: string;
  output_index: number;
  address: string;
  value: RawKupoValue;
  datum_hash: string | null;
  datum_type?: "hash" | "inline";
  script_hash: string | null;
};

function toOgmiosAdditionalUtxos(utxos: any[] = []): any[] {
  const toOgmiosAssets = (assets: Record<string, bigint>) => {
    const mapped: Record<string, Record<string, number>> = {};
    Object.entries(assets ?? {}).forEach(([unit, amount]) => {
      if (unit === "lovelace") {
        return;
      }

      const { policyId, assetName } = fromUnit(unit);
      if (!mapped[policyId]) {
        mapped[policyId] = {};
      }
      mapped[policyId][assetName || ""] = Number(amount);
    });
    return mapped;
  };

  return utxos.map((utxo) => ({
    transaction: { id: utxo.txHash },
    index: utxo.outputIndex,
    address: utxo.address,
    value: {
      ada: { lovelace: Number(utxo.assets["lovelace"]) },
      ...toOgmiosAssets(utxo.assets),
    },
    datumHash: utxo.datumHash,
    datum: utxo.datum,
    script: toOgmiosScript(utxo.scriptRef),
  }));
}

function parsePositiveIntEnv(name: string, defaultValue: number): number {
  const rawValue = Deno.env.get(name);
  if (!rawValue) {
    return defaultValue;
  }

  const parsed = Number.parseInt(rawValue, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    console.warn(
      `Invalid ${name} value '${rawValue}', using default ${defaultValue}.`,
    );
    return defaultValue;
  }

  return parsed;
}

class KupmiosWithExtendedSubmitTimeout extends Kupmios {
  #ogmiosUrl: string;
  #submitTimeoutMs: number;

  constructor(
    kupoUrl: string,
    ogmiosProviderUrl: string,
    ogmiosRpcUrl: string,
    submitTimeoutMs: number,
    headers?: Record<string, Record<string, string>>,
  ) {
    super(kupoUrl, ogmiosProviderUrl, headers);
    this.#ogmiosUrl = ogmiosRpcUrl;
    this.#submitTimeoutMs = submitTimeoutMs;
  }

  override async submitTx(cbor: string): Promise<string> {
    const parsedResponse = await queryOgmiosJsonRpc(
      this.#ogmiosUrl,
      "submitTransaction",
      {
        transaction: { cbor },
      },
      this.#submitTimeoutMs,
      5,
    );

    const transactionId = parsedResponse?.result?.transaction?.id;
    if (!transactionId) {
      throw new Error(
        `submitTransaction returned no transaction id: ${
          JSON.stringify(parsedResponse)
        }`,
      );
    }

    return transactionId;
  }

  override async evaluateTx(
    tx: string,
    additionalUTxOs: any[],
  ): Promise<any[]> {
    const parsedResponse = await queryOgmiosJsonRpc(
      this.#ogmiosUrl,
      "evaluateTransaction",
      {
        transaction: { cbor: tx },
        additionalUtxo: toOgmiosAdditionalUtxos(additionalUTxOs),
      },
      this.#submitTimeoutMs,
      5,
    );

    const result = parsedResponse?.result ?? [];
    return result.map((item: any) => ({
      ex_units: {
        mem: item.budget.memory,
        steps: item.budget.cpu,
      },
      redeemer_index: item.validator.index,
      redeemer_tag: item.validator.purpose,
    }));
  }
}

class ManagedDmtrKupmios extends KupmiosWithExtendedSubmitTimeout {
  #kupoAuthUrl: string;
  #kupoMatchesUrl: string;
  #kupoRequestVariants: Array<{
    baseUrl: string;
    headers?: Record<string, string>;
  }>;
  #kupoMatchHeaders?: Record<string, string>;

  constructor(
    kupoAuthUrl: string,
    kupoMatchesUrl: string,
    ogmiosProviderUrl: string,
    ogmiosRpcUrl: string,
    submitTimeoutMs: number,
    headers?: Record<string, Record<string, string>>,
  ) {
    super(
      kupoAuthUrl,
      ogmiosProviderUrl,
      ogmiosRpcUrl,
      submitTimeoutMs,
      headers,
    );
    this.#kupoAuthUrl = kupoAuthUrl;
    this.#kupoMatchesUrl = kupoMatchesUrl;
    this.#kupoRequestVariants = resolveManagedKupoRequestVariants(
      kupoAuthUrl,
      Deno.env.get("KUPO_API_KEY")?.trim(),
    );
    this.#kupoMatchHeaders = headers?.kupoHeader;
  }

  async #curlJson<T>(
    variants: Array<{
      url: string;
      headers?: Record<string, string>;
    }>,
  ): Promise<T> {
    let lastError: Error | null = null;
    const maxAttempts = 15;
    const retryDelayMs = 2000;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      for (const variant of variants) {
        const args = [
          "-sS",
          "--connect-timeout",
          "10",
          "--max-time",
          "20",
        ];
        for (const [name, value] of Object.entries(variant.headers ?? {})) {
          args.push("-H", `${name}: ${value}`);
        }
        args.push(variant.url, "-w", "\n%{http_code}");

        const output = await new Deno.Command("/usr/bin/curl", {
          args,
          stdout: "piped",
          stderr: "piped",
        }).output();

        const stderr = new TextDecoder().decode(output.stderr).trim();
        if (!output.success) {
          lastError = new Error(stderr || `curl failed for ${variant.url}`);
          continue;
        }

        const stdout = new TextDecoder().decode(output.stdout);
        const separator = stdout.lastIndexOf("\n");
        const body = separator >= 0 ? stdout.slice(0, separator) : stdout;
        const statusText = separator >= 0
          ? stdout.slice(separator + 1).trim()
          : "500";
        const status = Number.parseInt(statusText, 10) || 500;
        if (status >= 200 && status < 300) {
          return JSON.parse(body) as T;
        }

        const headerNames = Object.keys(variant.headers ?? {});
        lastError = new Error(
          `${status} GET ${variant.url} (headers=${
            headerNames.join(",") || "none"
          }): ${body || stderr}`,
        );

        if (status < 500 && status !== 401 && status !== 429) {
          break;
        }
      }

      if (attempt < maxAttempts) {
        console.warn(
          `Retrying managed Kupo request ${attempt}/${maxAttempts}: ${
            String(lastError)
          }`,
        );
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
    }

    throw lastError ?? new Error("curl failed for every managed Kupo variant");
  }

  async #fetchJson<T>(
    url: string,
    headers?: Record<string, string>,
  ): Promise<T> {
    if (
      url.startsWith(this.#kupoMatchesUrl) ||
      url.startsWith(this.#kupoAuthUrl)
    ) {
      const parsedUrl = new URL(url);
      const requestPath = `${parsedUrl.pathname}${parsedUrl.search}`;
      const variants = this.#kupoRequestVariants.map((variant) => ({
        url: `${variant.baseUrl}${requestPath}`,
        headers: {
          ...(variant.headers ?? {}),
          ...(headers ?? {}),
        },
      }));
      return await this.#curlJson<T>(variants);
    }

    const response = await fetch(url, { headers });
    const responseText = await response.text();
    if (!response.ok) {
      throw new Error(`${response.status} GET ${url}: ${responseText}`);
    }
    return JSON.parse(responseText) as T;
  }

  #toAssets(value: RawKupoValue): Record<string, bigint> {
    const assets: Record<string, bigint> = {
      lovelace: BigInt(value.coins),
    };
    for (const [unit, amount] of Object.entries(value.assets ?? {})) {
      assets[unit.replace(".", "")] = BigInt(amount);
    }
    return assets;
  }

  async #fetchDatum(
    datumType?: string,
    datumHash?: string | null,
  ): Promise<string | undefined> {
    if (datumType !== "inline" || !datumHash) {
      return undefined;
    }
    const result = await this.#fetchJson<{ datum: string }>(
      `${this.#kupoAuthUrl}/datums/${datumHash}`,
    );
    return result.datum;
  }

  async #fetchScript(scriptHash?: string | null): Promise<any> {
    if (!scriptHash) {
      return undefined;
    }
    const result = await this.#fetchJson<{ language: string; script: string }>(
      `${this.#kupoAuthUrl}/scripts/${scriptHash}`,
    );
    switch (result.language) {
      case "native":
        return { type: "Native", script: result.script };
      case "plutus:v1":
        return {
          type: "PlutusV1",
          script: applyDoubleCborEncoding(result.script),
        };
      case "plutus:v2":
        return {
          type: "PlutusV2",
          script: applyDoubleCborEncoding(result.script),
        };
      case "plutus:v3":
        return {
          type: "PlutusV3",
          script: applyDoubleCborEncoding(result.script),
        };
      default:
        return undefined;
    }
  }

  async #toLucidUtxos(utxos: RawKupoUtxo[]): Promise<any[]> {
    return await Promise.all(utxos.map(async (utxo) => ({
      txHash: utxo.transaction_id,
      outputIndex: utxo.output_index,
      address: utxo.address,
      assets: this.#toAssets(utxo.value),
      datumHash: utxo.datum_type === "hash"
        ? utxo.datum_hash ?? undefined
        : undefined,
      datum: await this.#fetchDatum(utxo.datum_type, utxo.datum_hash),
      scriptRef: await this.#fetchScript(utxo.script_hash),
    })));
  }

  async #fetchMatchUtxos(pattern: string): Promise<any[]> {
    const rawUtxos = await this.#fetchJson<RawKupoUtxo[]>(
      pattern,
      this.#kupoMatchHeaders,
    );
    return await this.#toLucidUtxos(rawUtxos);
  }

  override async getUtxos(addressOrCredential: any): Promise<any[]> {
    const isAddress = typeof addressOrCredential === "string";
    const queryPredicate = isAddress
      ? addressOrCredential
      : addressOrCredential.hash;
    return await this.#fetchMatchUtxos(
      `${this.#kupoMatchesUrl}/matches/${queryPredicate}${
        isAddress ? "" : "/*"
      }?unspent`,
    );
  }

  override async getUtxosWithUnit(
    addressOrCredential: any,
    unit: string,
  ): Promise<any[]> {
    const isAddress = typeof addressOrCredential === "string";
    const queryPredicate = isAddress
      ? addressOrCredential
      : addressOrCredential.hash;
    const { policyId, assetName } = fromUnit(unit);
    return await this.#fetchMatchUtxos(
      `${this.#kupoMatchesUrl}/matches/${queryPredicate}${
        isAddress ? "" : "/*"
      }?unspent&policy_id=${policyId}${
        assetName ? `&asset_name=${assetName}` : ""
      }`,
    );
  }

  override async getUtxoByUnit(unit: string): Promise<any> {
    const { policyId, assetName } = fromUnit(unit);
    const utxos = await this.#fetchMatchUtxos(
      `${this.#kupoMatchesUrl}/matches/${policyId}.${
        assetName ? assetName : "*"
      }?unspent`,
    );
    if (utxos.length > 1) {
      throw new Error("Unit needs to be an NFT or only held by one address.");
    }
    return utxos[0];
  }

  override async getUtxosByOutRef(
    outRefs: Array<{ txHash: string; outputIndex: number }>,
  ): Promise<any[]> {
    const queryHashes = [...new Set(outRefs.map((outRef) => outRef.txHash))];
    const utxos = (
      await Promise.all(
        queryHashes.map((txHash) =>
          this.#fetchMatchUtxos(
            `${this.#kupoMatchesUrl}/matches/*@${txHash}?unspent`,
          )
        ),
      )
    ).flat();
    return utxos.filter((utxo) =>
      outRefs.some(
        (outRef) =>
          utxo.txHash === outRef.txHash &&
          utxo.outputIndex === outRef.outputIndex,
      )
    );
  }

  override async awaitTx(txHash: string): Promise<boolean> {
    const timeoutAt = Date.now() + 160000;
    while (Date.now() < timeoutAt) {
      const utxos = await this.#fetchMatchUtxos(
        `${this.#kupoMatchesUrl}/matches/*@${txHash}?unspent`,
      );
      if (utxos.length > 0) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 20000));
    }
    throw new Error(`Timed out waiting for tx ${txHash} to settle`);
  }

  /** Includes spent outputs, for resolving an interrupted migration submission. */
  async getTransactionOutputs(txHash: string): Promise<UTxO[]> {
    if (!/^[0-9a-f]{64}$/.test(txHash)) {
      throw new Error("Invalid transaction hash");
    }
    return await this.#fetchMatchUtxos(
      `${this.#kupoMatchesUrl}/matches/*@${txHash}`,
    );
  }
}

function usage(): never {
  throw new Error(
    [
      "Usage:",
      "  deno run --env-file=.env.default --allow-net --allow-env --allow-read --allow-run --allow-ffi scripts/shutdown-deployment.ts status [--manifest <path>]",
      "  deno run --env-file=.env.default --allow-net --allow-env --allow-read --allow-write --allow-run --allow-ffi scripts/shutdown-deployment.ts enter (--grace-period-ms <ms> | --grace-period-end <unix-ms>) [--manifest <path>] [--signers <key-hashes> --out <unsigned.json>]",
      "  deno run --env-file=.env.default --allow-net --allow-env --allow-read --allow-run --allow-ffi scripts/shutdown-deployment.ts reclaim-state [--batch-size <n>] [--manifest <path>]",
      "  deno run --env-file=.env.default --allow-net --allow-env --allow-read --allow-run --allow-ffi scripts/shutdown-deployment.ts reclaim-reference-scripts [--batch-size <n>] [--manifest <path>]",
      "  deno run --env-file=.env.default --allow-net --allow-env --allow-read --allow-run --allow-ffi scripts/shutdown-deployment.ts finalize [--manifest <path>]",
      "",
      "  deno task shutdown:deployment (mint-lock | propose-mint-unlock | apply-mint-unlock) [--manifest <path>] [--signers <key-hashes>] --out <unsigned.json>",
      "",
      "Before finalizing, close or migrate every connected counterparty client. Finalizing burns the HostState NFT and permanently stops state updates.",
    ].join("\n"),
  );
}

function parsePositiveInt(raw: string | undefined, name: string): number {
  if (!raw) {
    usage();
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive safe integer, received ${raw}`);
  }
  return parsed;
}

function isMintLockCommand(
  command: string | undefined,
): command is MintLockCommand {
  return command === "mint-lock" || command === "propose-mint-unlock" ||
    command === "apply-mint-unlock";
}

function parseArgs(argv: string[]): ScriptArgs {
  const command = argv[0] as Command | undefined;
  if (
    command !== "status" &&
    command !== "enter" &&
    !isMintLockCommand(command) &&
    command !== "reclaim-state" &&
    command !== "reclaim-reference-scripts" &&
    command !== "finalize"
  ) {
    usage();
  }

  let manifestPath = DEFAULT_BRIDGE_MANIFEST_PATH;
  let gracePeriodEnd: number | undefined;
  let gracePeriodMs: number | undefined;
  let batchSize = DEFAULT_REFERENCE_RECLAIM_BATCH_SIZE;
  let signers: string[] | undefined;
  let out: string | undefined;

  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case "--signers":
        signers = (argv[++index] ?? "").split(",");
        if (signers.some((key) => !/^[0-9a-f]{56}$/.test(key))) {
          throw new Error(
            "--signers requires comma-separated payment key hashes",
          );
        }
        break;
      case "--out":
        out = argv[++index];
        if (!out) throw new Error("--out requires a path");
        break;
      case "--manifest":
        manifestPath = argv[index + 1];
        index += 1;
        break;
      case "--grace-period-end":
        gracePeriodEnd = parsePositiveInt(argv[index + 1], arg);
        index += 1;
        break;
      case "--grace-period-ms":
        gracePeriodMs = parsePositiveInt(argv[index + 1], arg);
        index += 1;
        break;
      case "--batch-size":
        batchSize = parsePositiveInt(argv[index + 1], arg);
        index += 1;
        break;
      case "--help":
      case "-h":
        usage();
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (command !== "enter" && !isMintLockCommand(command) && (signers || out)) {
    throw new Error("--signers and --out require a governance operation");
  }
  if (isMintLockCommand(command) && !out) {
    throw new Error("MintLock requires --out");
  }
  if (command === "apply-mint-unlock" && signers) {
    throw new Error(
      "Applying an approved reopening does not require governance signers",
    );
  }

  if (!manifestPath) {
    usage();
  }

  if (command === "enter" && !gracePeriodEnd && !gracePeriodMs) {
    throw new Error(
      "enter requires --grace-period-ms or --grace-period-end",
    );
  }
  if (command !== "enter" && (gracePeriodEnd || gracePeriodMs)) {
    throw new Error(
      "--grace-period-ms and --grace-period-end are only valid for enter",
    );
  }
  if (gracePeriodEnd && gracePeriodMs) {
    throw new Error("Use only one of --grace-period-ms or --grace-period-end");
  }

  return {
    command,
    manifestPath,
    gracePeriodEnd,
    gracePeriodMs,
    batchSize,
    signers,
    out,
  };
}

export async function buildOperationalLucid(
  options: {
    keyEnvironment?: string;
    walletAddress?: string;
    readOnly?: boolean;
  } = {},
): Promise<LucidEvolution> {
  const deployerSk = Deno.env.get(options.keyEnvironment ?? "DEPLOYER_SK");
  const kupoUrl = Deno.env.get("KUPO_URL");
  const ogmiosUrl = Deno.env.get("OGMIOS_URL");
  const cardanoNetworkMagic = Deno.env.get("CARDANO_NETWORK_MAGIC");
  const kupoApiKey = Deno.env.get("KUPO_API_KEY")?.trim();
  const ogmiosApiKey = Deno.env.get("OGMIOS_API_KEY")?.trim();

  if (
    (!deployerSk && !options.readOnly && !options.walletAddress) || !kupoUrl ||
    !ogmiosUrl || !cardanoNetworkMagic
  ) {
    throw new Error("Missing required Cardano offchain environment variables");
  }

  installManagedCardanoAuthFetch();
  const ogmiosProviderUrl = resolveManagedOgmiosUrl(
    resolveOgmiosHttpUrl(ogmiosUrl),
    ogmiosApiKey,
  );
  const kupmiosSubmitTimeoutMs = parsePositiveIntEnv(
    "KUPMIOS_SUBMIT_TIMEOUT_MS",
    DEFAULT_KUPMIOS_SUBMIT_TIMEOUT_MS,
  );
  const provider = new ManagedDmtrKupmios(
    resolveManagedKupoAuthUrl(kupoUrl),
    resolveManagedKupoUrl(kupoUrl, kupoApiKey),
    ogmiosProviderUrl,
    ogmiosUrl,
    kupmiosSubmitTimeoutMs,
    resolveManagedKupmiosHeaders(
      kupoUrl,
      ogmiosProviderUrl,
      kupoApiKey,
      ogmiosApiKey,
    ),
  );
  const lucid = await buildLucidWithCompatibleProtocolParameters(
    provider,
    ogmiosUrl,
    cardanoNetworkMagic,
  );
  if (deployerSk) lucid.selectWallet.fromPrivateKey(deployerSk);
  else if (options.walletAddress) {
    lucid.selectWallet.fromAddress(
      options.walletAddress,
      await lucid.utxosAt(options.walletAddress),
    );
  }
  return lucid;
}

async function loadDeployment(path: string): Promise<DeploymentTemplate> {
  return deploymentFromManifest(JSON.parse(await Deno.readTextFile(path)));
}

function normalizeAssets(
  assets: Record<string, bigint | number | string>,
): Record<string, bigint> {
  return Object.fromEntries(
    Object.entries(assets).map(([unit, amount]) => [
      unit,
      typeof amount === "bigint" ? amount : BigInt(amount),
    ]),
  );
}

function normalizeUtxo(utxo: UTxO): UTxO {
  return {
    ...utxo,
    assets: normalizeAssets(
      utxo.assets as Record<string, bigint | number | string>,
    ),
  };
}

async function refreshUtxoByRef(lucid: LucidEvolution, utxo: UTxO) {
  const [liveUtxo] = await lucid.utxosByOutRef([
    {
      txHash: utxo.txHash,
      outputIndex: utxo.outputIndex,
    },
  ]);
  if (!liveUtxo) {
    throw new Error(`UTxO ${utxo.txHash}#${utxo.outputIndex} is not live`);
  }
  return liveUtxo;
}

function deployerPaymentKeyHash(address: string): string {
  const paymentCredential = getAddressDetails(address).paymentCredential;
  if (!paymentCredential || paymentCredential.type !== "Key") {
    throw new Error(
      `Deployment wallet address does not have a key payment credential: ${address}`,
    );
  }
  return paymentCredential.hash;
}

function hostStateUnit(deployment: DeploymentTemplate): string {
  if (!deployment.hostStateNFT) {
    throw new Error("bridge-manifest.json does not contain host_state_nft");
  }
  return deployment.hostStateNFT.policyId + deployment.hostStateNFT.name;
}

function hostStateNftPolicy(deployment: DeploymentTemplate) {
  const hostStateNFT = deployment.hostStateNFT;
  if (!hostStateNFT?.script) {
    throw new Error(
      "bridge-manifest.json does not contain the burn-capable HostState NFT policy script. Deployments created before burn support must be migrated instead of finalized",
    );
  }

  const policy = {
    type: "PlutusV3" as const,
    script: hostStateNFT.script,
  };
  if (validatorToScriptHash(policy) !== hostStateNFT.policyId) {
    throw new Error(
      "HostState NFT policy script does not match hostStateNFT.policyId",
    );
  }
  return policy;
}

function sameOutRef(left: UTxO, right: UTxO): boolean {
  return left.txHash === right.txHash && left.outputIndex === right.outputIndex;
}

const CACHED_WITHDRAWAL_ROLES = [
  "update",
  "updateCore",
  "generalUpdateCore",
  "stagedUpdate",
] as const;
const CACHED_SCRIPT_TITLES = {
  update: "update_cached_client.update_cached_client.withdraw",
  updateCore: "verify_cached_client.verify_cached_client.withdraw",
  generalUpdateCore:
    "verify_general_cached_client.verify_general_cached_client.withdraw",
  stagedUpdate: "update_staged_client.update_staged_client.withdraw",
  cacheSpend: "upgradeable/validator_cache.validator_cache.spend",
  cacheMint: "minting_validator_cache.mint_validator_cache.mint",
} as const;

function cachedShutdownValidators(
  deployment: DeploymentTemplate,
): CachedTendermintDeployment["validators"] | undefined {
  const cached = deployment.cachedTendermint;
  const usesCachedClient = [
    "upgradeable/cached_client.cached_client.spend",
    "forwarding/guard.client.spend",
  ].includes(deployment.validators.spendClient?.title) ||
    deployment.validators.updateClient?.title === CACHED_SCRIPT_TITLES.update;
  if (!cached) {
    if (usesCachedClient) {
      throw new Error(
        "Cached deployment shutdown requires its complete script inventory",
      );
    }
    return undefined;
  }
  if (
    cached.format !== "authenticated-validator-cache-v1" ||
    Object.entries(CACHED_SCRIPT_TITLES).some(([role, title]) => {
      const validator = cached.validators
        ?.[role as keyof typeof CACHED_SCRIPT_TITLES];
      const expected = title;
      return !validator || validator.title !== expected || !validator.refUtxo;
    })
  ) {
    throw new Error(
      "Cached deployment shutdown script inventory is incomplete",
    );
  }
  return cached.validators;
}

/** All finite withdrawal credentials must be checked before HostState removal. */
export function shutdownStakeValidators(
  deployment: DeploymentTemplate,
): DeployedScriptReference[] {
  const cached = cachedShutdownValidators(deployment);
  const recovery = deployment.validators.recoverClient;
  if (!recovery) {
    if (cached) {
      throw new Error(
        "Cached deployment shutdown requires its recovery validator",
      );
    }
    return [];
  }
  const validators = [
    ...(deployment.validators.updateClient
      ? [deployment.validators.updateClient]
      : []),
    ...(cached ? CACHED_WITHDRAWAL_ROLES.map((role) => cached[role]) : []),
    recovery,
    ...(deployment.migration?.implementations ?? []),
    ...(deployment.migration?.inactiveImplementations ?? []),
    ...(deployment.migration?.governanceAuthority
      ? [deployment.migration.governanceAuthority]
      : []),
  ];
  return [
    ...new Map(validators.map((validator) => [validator.address, validator]))
      .values(),
  ];
}

function deploymentReferenceOutRefs(
  deployment: DeploymentTemplate,
): UTxO[] {
  const refs: UTxO[] = [];
  for (const validator of Object.values(deployment.validators)) {
    if (!validator) {
      continue;
    }
    if ("refUtxo" in validator) {
      refs.push(validator.refUtxo);
    }
    if ("refValidator" in validator && validator.refValidator) {
      refs.push(
        ...Object.values(validator.refValidator).map((entry) => entry.refUtxo),
      );
    }
  }
  if (deployment.migration) {
    refs.push(
      deployment.migration.registryReference,
      ...deployment.migration.implementations.map((v) => v.refUtxo),
      ...(deployment.migration.inactiveImplementations ?? []).map((v) =>
        v.refUtxo
      ),
      deployment.migration.governanceAuthority!.refUtxo,
    );
  }
  const cached = cachedShutdownValidators(deployment);
  if (cached) {
    refs.push(...Object.values(cached).map((validator) => validator.refUtxo));
  }
  if (deployment.packetState) {
    for (
      const validator of [
        deployment.packetState.state,
        deployment.packetState.batch,
        deployment.packetState.guard,
        ...Object.values(deployment.packetState.operations),
      ]
    ) {
      if (validator.refUtxo) refs.push(validator.refUtxo);
    }
  }
  return [...new Map(
    refs.map((utxo) => [`${utxo.txHash}#${utxo.outputIndex}`, utxo]),
  ).values()];
}

function requireTerminalHostStateReference(
  deployment: DeploymentTemplate,
  referenceUtxo: UTxO,
): UTxO {
  const expected = normalizeUtxo(deployment.validators.hostStateStt.refUtxo);
  if (!sameOutRef(referenceUtxo, expected)) {
    throw new Error(
      "The sole terminal reference UTxO is not the deployed HostState STT reference",
    );
  }
  if (!referenceUtxo.scriptRef) {
    throw new Error("The HostState STT reference UTxO has no reference script");
  }

  const expectedHostScript = {
    type: "PlutusV3" as const,
    script: deployment.validators.hostStateStt.script,
  };
  const expectedHostScriptHash = validatorToScriptHash(expectedHostScript);
  if (
    expectedHostScriptHash !== deployment.validators.hostStateStt.scriptHash ||
    validatorToScriptHash(referenceUtxo.scriptRef) !== expectedHostScriptHash
  ) {
    throw new Error(
      "The HostState STT reference script does not match the deployed validator",
    );
  }
  return referenceUtxo;
}

export function partitionShutdownReferences(
  deployment: DeploymentTemplate,
  referenceScriptUtxos: UTxO[],
): { terminalReference: UTxO; reclaimableReferences: UTxO[] } {
  const knownOutRefs = new Set(
    deploymentReferenceOutRefs(deployment).map((utxo) =>
      `${utxo.txHash}#${utxo.outputIndex}`
    ),
  );
  const knownReferences = referenceScriptUtxos.filter((utxo) =>
    knownOutRefs.has(`${utxo.txHash}#${utxo.outputIndex}`)
  );
  const expectedTerminalReference = normalizeUtxo(
    deployment.validators.hostStateStt.refUtxo,
  );
  const terminalReferences = knownReferences.filter((utxo) =>
    sameOutRef(utxo, expectedTerminalReference)
  );
  if (terminalReferences.length !== 1) {
    throw new Error(
      "The deployed HostState STT reference UTxO is not live, refusing to remove the finalization witness",
    );
  }
  const terminalReference = requireTerminalHostStateReference(
    deployment,
    terminalReferences[0],
  );
  return {
    terminalReference,
    reclaimableReferences: knownReferences.filter((utxo) =>
      !sameOutRef(utxo, terminalReference)
    ),
  };
}

function readReferenceValidator(
  lucid: LucidEvolution,
  deployment: DeploymentTemplate,
) {
  if (!deployment.hostStateNFT) {
    throw new Error("bridge-manifest.json does not contain host_state_nft");
  }
  return readValidator(
    "reference_validator.refer_only.else",
    lucid,
    [deployment.hostStateNFT.policyId],
    Data.Tuple([Data.Bytes()]) as unknown as [string],
  );
}

function reclaimableHostStateAssets(
  hostUtxo: UTxO,
  nftUnit: string,
): Record<string, bigint> {
  if (hostUtxo.assets[nftUnit] !== 1n) {
    throw new Error(
      "HostState UTxO does not contain exactly one HostState NFT",
    );
  }

  return Object.fromEntries(
    Object.entries(hostUtxo.assets).filter(([unit]) => unit !== nftUnit),
  );
}

async function getHostStateUtxo(
  lucid: LucidEvolution,
  deployment: DeploymentTemplate,
): Promise<UTxO> {
  const utxo = await lucid.utxoByUnit(hostStateUnit(deployment));
  if (!utxo.datum) {
    throw new Error(
      `HostState UTxO ${utxo.txHash}#${utxo.outputIndex} has no inline datum`,
    );
  }
  return utxo;
}

function decodeHostStateDatum(utxo: UTxO): HostStateDatumType {
  if (!utxo.datum) {
    throw new Error(
      `HostState UTxO ${utxo.txHash}#${utxo.outputIndex} has no inline datum`,
    );
  }
  return Data.from(utxo.datum, HostStateDatum) as HostStateDatumType;
}

function shutdownGracePeriodEnd(datum: HostStateDatumType): bigint | undefined {
  if (!isShuttingDown(datum.control.shutdown)) {
    return undefined;
  }
  return datum.control.shutdown.ShuttingDown.grace_period_end;
}

function requireShutdownGracePeriodEnd(datum: HostStateDatumType): number {
  const gracePeriodEnd = shutdownGracePeriodEnd(datum);
  if (gracePeriodEnd === undefined) {
    throw new Error("HostState is active; enter shutdown before reclaiming");
  }
  const parsed = Number(gracePeriodEnd);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(
      `Shutdown grace_period_end is not a safe JavaScript timestamp: ${gracePeriodEnd.toString()}`,
    );
  }
  return parsed;
}

type ShutdownWindow = { validFrom: number; validTo: number };

async function shutdownWindow(
  lucid: LucidEvolution,
  gracePeriodEnd?: number,
  ttlMs = TX_VALIDITY_WINDOW_MS,
) {
  const url = Deno.env.get("OGMIOS_URL");
  if (!url) throw new Error("OGMIOS_URL is required for shutdown timing");
  const window = await queryLedgerValidityWindow(lucid, url, ttlMs);
  if (gracePeriodEnd !== undefined && window.validFrom < gracePeriodEnd) {
    throw new Error(
      `Shutdown grace period has not elapsed: ledger time=${window.validFrom}, grace_period_end=${gracePeriodEnd}`,
    );
  }
  return window;
}

async function status(lucid: LucidEvolution, deployment: DeploymentTemplate) {
  const walletAddress = await lucid.wallet().address();
  const hostUtxo = await getHostStateUtxo(lucid, deployment);
  const hostDatum = decodeHostStateDatum(hostUtxo);
  const [, , referenceValidatorAddress] = await readValidator(
    "reference_validator.refer_only.else",
    lucid,
    [deployment.hostStateNFT!.policyId],
    Data.Tuple([Data.Bytes()]) as unknown as [string],
  );
  const referenceScriptUtxos = (await lucid.utxosByOutRef(
    deploymentReferenceOutRefs(deployment),
  ))
    .filter((utxo) => utxo.scriptRef);

  console.log(toJson({
    walletAddress,
    hostState: {
      unit: hostStateUnit(deployment),
      utxo: `${hostUtxo.txHash}#${hostUtxo.outputIndex}`,
      deployer: hostDatum.deployer,
      shutdown: hostDatum.control.shutdown,
    },
    state: (await scanDeploymentState(lucid, deployment)).map((group) => ({
      kind: group.kind,
      remainingUtxos: group.utxos.length,
      lovelace: group.utxos.reduce(
        (total, utxo) => total + (utxo.assets.lovelace ?? 0n),
        0n,
      ),
    })),
    recoveryStakeRegistered: (await shutdownStakeDeposits(deployment)).size > 0,
    referenceScripts: {
      address: referenceValidatorAddress,
      liveUtxos: referenceScriptUtxos.length,
    },
  }));
}

export async function buildEnterShutdownTx(
  lucid: LucidEvolution,
  deployment: DeploymentTemplate,
  grace: Pick<
    ScriptArgs,
    "gracePeriodEnd" | "gracePeriodMs" | "signers" | "out"
  >,
  window?: ShutdownWindow,
) {
  const hostUtxo = await getHostStateUtxo(lucid, deployment);
  const currentDatum = decodeHostStateDatum(hostUtxo);
  if (isShuttingDown(currentDatum.control.shutdown)) {
    throw new Error("HostState is already shutting down");
  }

  const { validFrom, validTo, gracePeriodEnd } = shutdownTiming(
    lucid,
    grace,
    window?.validFrom,
    window?.validTo,
  );

  const walletAddress = await lucid.wallet().address();
  const signerKeyHash = deployerPaymentKeyHash(walletAddress);
  const updatedDatum: HostStateDatumType = {
    ...currentDatum,
    state: {
      ...currentDatum.state,
      version: currentDatum.state.version + 1n,
      last_update_time: BigInt(validTo),
    },
    control: {
      ...currentDatum.control,
      shutdown: {
        ShuttingDown: {
          initiated_at: BigInt(validTo),
          grace_period_end: BigInt(gracePeriodEnd),
        },
      },
    },
  };
  const redeemer: HostStateRedeemerType = {
    EnterShutdown: { grace_period_end: BigInt(gracePeriodEnd) },
  };
  const registryReferences = await shutdownRegistryReference(lucid, deployment);
  const signers = [
    ...new Set([
      signerKeyHash,
      currentDatum.deployer,
      ...(grace.signers ?? []),
    ]),
  ];
  {
    const registry = Data.from(registryReferences[0].datum!, Registry);
    if (BigInt(gracePeriodEnd - validTo) < registry.governance.delay_ms) {
      throw new Error("Shutdown grace must cover the governance delay");
    }
    if (
      BigInt(
        registry.governance.signers.filter((key) => signers.includes(key))
          .length,
      ) < registry.governance.quorum
    ) {
      throw new Error(
        "Shutdown requires the governance quorum as required signers",
      );
    }
  }
  return buildHostControlTx(
    lucid,
    deployment,
    hostUtxo,
    updatedDatum,
    redeemer,
    registryReferences,
    signers,
    validFrom,
    validTo,
  );
}

async function buildHostControlTx(
  lucid: LucidEvolution,
  deployment: DeploymentTemplate,
  hostUtxo: UTxO,
  updatedDatum: HostStateDatumType,
  redeemer: HostStateRedeemerType,
  registryReferences: UTxO[],
  signers: string[],
  validFrom: number,
  validTo: number,
) {
  const hostStateSttReferenceUtxo = await refreshUtxoByRef(
    lucid,
    normalizeUtxo(deployment.validators.hostStateStt.refUtxo),
  );

  const tx = lucid
    .newTx()
    .readFrom([hostStateSttReferenceUtxo, ...registryReferences])
    .collectFrom(
      [hostUtxo],
      Data.to(redeemer, HostStateRedeemer, { canonical: true }),
    )
    .pay.ToContract(
      deployment.validators.hostStateStt.address,
      {
        kind: "inline",
        value: Data.to(updatedDatum, HostStateDatum, { canonical: true }),
      },
      hostUtxo.assets,
      hostUtxo.scriptRef ?? undefined,
    )
    .validFrom(validFrom)
    .validTo(validTo);
  for (const key of signers) tx.addSignerKey(key);
  return withShutdownAuthority(tx, deployment);
}

export async function buildMintLockTx(
  lucid: LucidEvolution,
  deployment: DeploymentTemplate,
  command: MintLockCommand,
  signers: string[] = [],
  window: ShutdownWindow,
) {
  const hostStateNFT = deployment.hostStateNFT;
  if (!hostStateNFT) throw new Error("Missing bridge HostState NFT");
  const { tx } = await prepareMintLock(
    lucid,
    { ...deployment, hostStateNFT },
    deployment.migration?.governanceAuthority,
    command,
    signers,
    window,
  );
  return tx;
}

export async function enterShutdown(
  lucid: LucidEvolution,
  deployment: DeploymentTemplate,
  grace: Pick<
    ScriptArgs,
    "gracePeriodEnd" | "gracePeriodMs" | "signers" | "out"
  >,
  window?: ShutdownWindow,
) {
  if (!grace.out) {
    throw new Error(
      "Shutdown requires --out for signing the exact transaction with the deployer and governance quorum",
    );
  }
  const tx = await buildEnterShutdownTx(lucid, deployment, grace, window);
  if (grace.out) {
    const completed = await tx.complete({ localUPLCEval: false });
    await Deno.writeTextFile(
      grace.out,
      toJson({
        format: "cardano-ibc-shutdown-unsigned-v1",
        cbor: completed.toCBOR(),
      }),
    );
    console.log(`Unsigned shutdown transaction written to ${grace.out}`);
    return;
  }
}

// A deployment registers the client scripts together and the governance
// authority separately. Lucid uses one refund amount per transaction.
export function groupStakeRefunds<
  T extends { address: string; scriptHash: string },
>(
  result: unknown,
  validators: T[],
): Map<bigint, T[]> {
  const invalid = () =>
    new Error("Invalid Ogmios shutdown stake deposit response");
  if (!result || typeof result !== "object") throw invalid();
  const refunds = new Map<bigint, T[]>();
  const seen = new Set<string>();
  for (const [key, summary] of Object.entries(result)) {
    // Earlier Ogmios releases keyed summaries by credential.
    const list = Array.isArray(result);
    if (list && summary?.from !== "script") throw invalid();
    const hash = list ? summary.credential : key;
    const validator = validators.find((v) =>
      v.scriptHash === hash || (!list && v.address === key)
    );
    if (!validator || seen.has(validator.scriptHash)) throw invalid();
    seen.add(validator.scriptHash);
    const value = summary?.deposit?.ada?.lovelace;
    if (
      (typeof value !== "bigint" && !Number.isSafeInteger(value)) || value < 0
    ) throw invalid();
    const amount = BigInt(value);
    const group = refunds.get(amount) ?? [];
    group.push(validator);
    refunds.set(amount, group);
  }
  return refunds;
}

async function shutdownStakeDeposits(
  deployment: DeploymentTemplate,
): Promise<Map<bigint, DeployedScriptReference[]>> {
  const validators = shutdownStakeValidators(deployment);
  if (validators.length === 0) return new Map();
  const ogmiosUrl = Deno.env.get("OGMIOS_URL");
  if (!ogmiosUrl) {
    throw new Error(
      "OGMIOS_URL is required to check the recovery staking deposit",
    );
  }
  const response = await queryOgmiosJsonRpc(
    ogmiosUrl,
    "queryLedgerState/rewardAccountSummaries",
    {
      scripts: validators.map((validator) => validator.scriptHash),
    },
    30000,
    5,
  );
  if (response.error) {
    throw new Error(
      `Cannot check recovery staking registration: ${toJson(response.error)}`,
    );
  }
  return groupStakeRefunds(response.result, validators);
}

// The fixed credentials retire together with recoverClient. Refund later
// implementations first so their withdrawals can still use that credential.
// Bound each extra batch to one release worth of reference scripts.
export function stakeRefundBatches(
  deployment: DeploymentTemplate,
  refunds: Map<bigint, DeployedScriptReference[]>,
) {
  const recovery = deployment.validators.recoverClient;
  const implementations = new Set([
    ...(deployment.migration?.implementations ?? []),
    ...(deployment.migration?.inactiveImplementations ?? []),
  ].map((v) => v.scriptHash));
  const earlier = [];
  const last = [];
  for (const [deposit, group] of refunds) {
    const fixed = group.filter((v) => !implementations.has(v.scriptHash));
    const candidates = group.filter((v) => implementations.has(v.scriptHash));
    const hasRecovery = fixed.some((v) =>
      v.scriptHash === recovery?.scriptHash
    );
    if (hasRecovery && candidates.length <= 5) {
      last.push({ deposit, validators: group, recovery: undefined });
      continue;
    }
    if (fixed.length) {
      last.push({ deposit, validators: fixed, recovery: undefined });
    }
    for (let i = 0; i < candidates.length; i += 5) {
      if (!recovery) throw new Error("Missing shutdown recovery credential");
      earlier.push({
        deposit,
        validators: candidates.slice(i, i + 5),
        recovery,
      });
    }
  }
  return [...earlier, ...last];
}

export function buildReclaimRecoveryStakeTx(
  lucid: LucidEvolution,
  validators: DeployedScriptReference[],
  hostUtxo: UTxO,
  signerKeyHash: string,
  window: number | ShutdownWindow,
  registryReferences: UTxO[],
  recordedDeposit: bigint,
  recovery?: DeployedScriptReference,
) {
  const tx = lucid.newTx().readFrom([
    hostUtxo,
    ...registryReferences,
    ...validators.map((validator) => normalizeUtxo(validator.refUtxo)),
  ]);
  if (recovery) {
    // ReclaimImplementationDeposits checks the deployer and elapsed grace period.
    tx.readFrom([normalizeUtxo(recovery.refUtxo)])
      .withdraw(recovery.address, 0n, Data.to(new Constr(6, [])));
  }
  // Deregistration returns the original deposit. Replace the parameter
  // object on this builder only so future registrations keep the live rate.
  const config = tx.lucidConfig();
  if (
    !config.protocolParameters || recordedDeposit < 0n ||
    validators.length === 0
  ) {
    throw new Error("Invalid stake refund batch");
  }
  config.protocolParameters = {
    ...config.protocolParameters,
    keyDeposit: recordedDeposit,
  };
  for (const validator of validators) {
    tx.deregister.Stake(validator.address, Data.void());
  }
  const { validFrom, validTo } = typeof window === "number"
    ? { validFrom: window, validTo: window + TX_VALIDITY_WINDOW_MS }
    : window;
  return tx.addSignerKey(signerKeyHash).validFrom(validFrom).validTo(validTo);
}

async function requireCleanupComplete(
  lucid: LucidEvolution,
  deployment: DeploymentTemplate,
) {
  assertNoDeploymentState(await scanDeploymentState(lucid, deployment));
  if ((await shutdownStakeDeposits(deployment)).size > 0) {
    throw new Error(
      "Reclaim all staking deposits before removing scripts or finalizing shutdown",
    );
  }
}

async function reclaimState(
  lucid: LucidEvolution,
  deployment: DeploymentTemplate,
  batchSize: number,
) {
  const walletAddress = await lucid.wallet().address();
  const signer = deployerPaymentKeyHash(walletAddress);
  const hostUtxo = await getHostStateUtxo(lucid, deployment);
  const graceEnd = requireShutdownGracePeriodEnd(
    decodeHostStateDatum(hostUtxo),
  );
  let groups = await scanDeploymentState(lucid, deployment);
  assertStateDrained(groups, deployment);
  await shutdownWindow(lucid, graceEnd);

  // Each shard is removed from the authenticated registry before the root can close.
  while (true) {
    const transfer = groups.find((group) => group.kind === "transfer");
    const policy = deployment.validators.mintTransferEscrowShard.scriptHash;
    const shard = transfer?.utxos.find((utxo) =>
      Object.keys(utxo.assets).some((unit) => unit.startsWith(policy))
    );
    if (!transfer || !shard) break;
    const window = await shutdownWindow(lucid, graceEnd);
    const tx = await buildReclaimEscrowTx(
      lucid,
      deployment,
      hostUtxo,
      transfer,
      shard,
      walletAddress,
      window.validFrom,
      window.validTo,
    );
    await submitTx(() => tx, lucid, "ReclaimEmptyEscrow");
    groups = await scanDeploymentState(lucid, deployment);
    assertStateDrained(groups, deployment);
  }

  for (
    const kind of [
      "channel",
      "connection",
      "client",
      "module",
      "trace",
      "metadata",
      "transfer",
      "packet-certificates",
      "packet-registry",
      "packet-config",
    ] as const
  ) {
    while (true) {
      groups = await scanDeploymentState(lucid, deployment);
      assertStateDrained(groups, deployment);
      const group = groups.find((entry) =>
        entry.kind === kind && entry.utxos.length > 0
      );
      if (!group) break;
      const batch = {
        ...group,
        utxos: group.utxos.slice(
          0,
          kind === "client" || kind === "connection" || kind === "channel"
            ? 1
            : batchSize,
        ),
      };
      const transferRoot = groups.find((entry) => entry.kind === "transfer")
        ?.utxos.find((utxo) =>
          utxo.assets[deployment.modules.transfer.identifier] === 1n
        );
      const liveHostUtxo = await getHostStateUtxo(lucid, deployment);
      if (kind === "channel") {
        const window = await shutdownWindow(lucid, graceEnd, 60_000);
        const retirement = await buildRetirePacketLanesTx(
          lucid,
          deployment,
          liveHostUtxo,
          batch.utxos[0],
          walletAddress,
          window.validFrom,
          window.validTo,
        );
        if (retirement) {
          await submitTx(() => retirement, lucid, "Retire packet lanes");
          continue;
        }
      }
      const packetReferences = await packetShutdownReferences(
        lucid,
        deployment,
        batch,
      );
      const window = await shutdownWindow(lucid, graceEnd);
      await submitTx(
        () =>
          buildReclaimStateTx(
            lucid,
            deployment,
            liveHostUtxo,
            batch,
            walletAddress,
            window.validFrom,
            ["packet-registry", "packet-certificates"].includes(kind)
              ? groups.find((entry) => entry.kind === "packet-config")?.utxos[0]
              : transferRoot,
            packetReferences,
            window.validTo,
          ),
        lucid,
        `Reclaim ${kind}`,
      );
    }
  }
  const refunds = await shutdownStakeDeposits(deployment);
  for (
    const { deposit, validators, recovery } of stakeRefundBatches(
      deployment,
      refunds,
    )
  ) {
    const liveHostUtxo = await getHostStateUtxo(lucid, deployment);
    const registryReferences = await shutdownRegistryReference(
      lucid,
      deployment,
    );
    const window = await shutdownWindow(lucid, graceEnd);
    await submitTx(
      () =>
        buildReclaimRecoveryStakeTx(
          lucid,
          validators,
          liveHostUtxo,
          signer,
          window,
          registryReferences,
          deposit,
          recovery,
        ),
      lucid,
      "ReclaimRecoveryStakingDeposit",
    );
  }
  await requireCleanupComplete(lucid, deployment);
  console.log(
    "Deployment state and all staking deposits have been reclaimed.",
  );
}

async function reclaimReferenceScripts(
  lucid: LucidEvolution,
  deployment: DeploymentTemplate,
  batchSize: number,
) {
  await requireCleanupComplete(lucid, deployment);
  const walletAddress = await lucid.wallet().address();
  const signerKeyHash = deployerPaymentKeyHash(walletAddress);
  const hostUtxo = await getHostStateUtxo(lucid, deployment);
  const hostDatum = decodeHostStateDatum(hostUtxo);
  const gracePeriodEnd = requireShutdownGracePeriodEnd(hostDatum);

  const [referenceValidator] = readReferenceValidator(lucid, deployment);
  const referenceScriptUtxos = (await lucid.utxosByOutRef(
    deploymentReferenceOutRefs(deployment),
  ))
    .filter((utxo) => utxo.scriptRef);
  const { terminalReference, reclaimableReferences } =
    partitionShutdownReferences(
      deployment,
      referenceScriptUtxos,
    );

  const txHashes: string[] = [];
  for (
    let index = 0;
    index < reclaimableReferences.length;
    index += batchSize
  ) {
    const { validFrom, validTo } = await shutdownWindow(lucid, gracePeriodEnd);
    const batch = reclaimableReferences.slice(index, index + batchSize);
    const txHash = await submitTx(
      () =>
        lucid
          .newTx()
          .readFrom([hostUtxo])
          .attach.SpendingValidator(referenceValidator)
          .collectFrom(batch, Data.void())
          .addSignerKey(signerKeyHash)
          .validFrom(validFrom)
          .validTo(validTo),
      lucid,
      `ReclaimReferenceScripts ${index + 1}-${index + batch.length}`,
    );
    txHashes.push(txHash);
  }

  console.log(toJson({
    reclaimedUtxos: reclaimableReferences.length,
    terminalHostStateReference:
      `${terminalReference.txHash}#${terminalReference.outputIndex}`,
    batchSize,
    txHashes,
  }));
}

async function finalizeShutdown(
  lucid: LucidEvolution,
  deployment: DeploymentTemplate,
) {
  await requireCleanupComplete(lucid, deployment);
  const walletAddress = await lucid.wallet().address();
  const signerKeyHash = deployerPaymentKeyHash(walletAddress);
  const hostUtxo = await getHostStateUtxo(lucid, deployment);
  const hostDatum = decodeHostStateDatum(hostUtxo);
  const gracePeriodEnd = requireShutdownGracePeriodEnd(hostDatum);
  const { validFrom, validTo } = await shutdownWindow(lucid, gracePeriodEnd);
  const liveReferences = (await lucid.utxosByOutRef(
    deploymentReferenceOutRefs(deployment),
  ))
    .filter((utxo) => utxo.scriptRef);
  const { terminalReference, reclaimableReferences } =
    partitionShutdownReferences(deployment, liveReferences);
  if (reclaimableReferences.length !== 0) {
    throw new Error(
      `Finalize requires all other deployment reference UTxOs to be reclaimed, found ${reclaimableReferences.length}`,
    );
  }

  console.warn(
    "Finalizing burns the HostState NFT permanently. Connected counterparty clients must already be closed or migrated.",
  );

  const registryReferences = await shutdownRegistryReference(lucid, deployment);
  const txHash = await submitTx(
    () =>
      buildFinalizeShutdownTx(
        lucid,
        deployment,
        hostUtxo,
        terminalReference,
        walletAddress,
        signerKeyHash,
        validFrom,
        registryReferences,
        validTo,
      ),
    lucid,
    "FinalizeDeploymentShutdown",
  );

  console.log(toJson({ txHash }));
}

export function buildFinalizeShutdownTx(
  lucid: LucidEvolution,
  deployment: DeploymentTemplate,
  hostUtxo: UTxO,
  terminalHostStateReference: UTxO,
  walletAddress: string,
  signerKeyHash: string,
  validFrom: number,
  registryReferences: UTxO[] = [],
  validTo = validFrom + TX_VALIDITY_WINDOW_MS,
) {
  const nftUnit = hostStateUnit(deployment);
  const nftPolicy = hostStateNftPolicy(deployment);
  const reclaimedAssets = reclaimableHostStateAssets(hostUtxo, nftUnit);
  const hostStateReference = requireTerminalHostStateReference(
    deployment,
    terminalHostStateReference,
  );
  const [referenceValidator] = readReferenceValidator(lucid, deployment);

  const tx = lucid.newTx();
  if (registryReferences.length) tx.readFrom(registryReferences);
  return tx.attach.SpendingValidator({
    type: "PlutusV3",
    script: deployment.validators.hostStateStt.script,
  })
    .attach.SpendingValidator(referenceValidator)
    .collectFrom(
      [hostUtxo],
      Data.to("FinalizeShutdown", HostStateRedeemer, { canonical: true }),
    )
    .collectFrom([hostStateReference], Data.void())
    .attach.MintingPolicy(nftPolicy)
    .mintAssets(
      { [nftUnit]: -1n },
      Data.to("BurnFinal", HostStateNftRedeemer, { canonical: true }),
    )
    .pay.ToAddress(walletAddress, reclaimedAssets)
    .addSignerKey(signerKeyHash)
    .validFrom(validFrom)
    .validTo(validTo);
}

async function main() {
  const args = parseArgs(Deno.args);
  const deployment = await loadDeployment(args.manifestPath);
  const lucid = await buildOperationalLucid(
    isMintLockCommand(args.command)
      ? {
        keyEnvironment: "MIGRATION_EXECUTOR_SK",
        walletAddress: Deno.env.get("MINTLOCK_FEE_ADDRESS"),
      }
      : {},
  );

  switch (args.command) {
    case "mint-lock":
    case "propose-mint-unlock":
    case "apply-mint-unlock": {
      const tx = await buildMintLockTx(
        lucid,
        deployment,
        args.command,
        args.signers,
        await shutdownWindow(lucid),
      );
      const completed = await tx.complete({ localUPLCEval: false });
      await Deno.writeTextFile(
        args.out!,
        toJson({
          format: "cardano-ibc-mintlock-unsigned-v1",
          cbor: completed.toCBOR(),
        }),
      );
      console.log(
        `Unsigned ${args.command} transaction written to ${args.out}`,
      );
      break;
    }
    case "status":
      await status(lucid, deployment);
      break;
    case "enter": {
      await enterShutdown(lucid, deployment, args, await shutdownWindow(lucid));
      break;
    }
    case "reclaim-state":
      await reclaimState(lucid, deployment, args.batchSize);
      break;
    case "reclaim-reference-scripts":
      await reclaimReferenceScripts(lucid, deployment, args.batchSize);
      break;
    case "finalize":
      await finalizeShutdown(lucid, deployment);
      break;
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(
      `shutdown-deployment failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    Deno.exit(1);
  });
}
