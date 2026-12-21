import { requireMaxTxSize } from "../../../packages/cardano-ibc-tx-builder-runtime/src/protocolParameters.ts";
import { DeploymentJournal, deploymentJournal } from "./deployment-journal.ts";
import { awaitWalletTx, confirmSignedTx } from "./utils.ts";
import { writeDeploymentArtifacts } from "./deployment-artifacts.ts";
import { deriveCardanoNetwork } from "../../../packages/cardano-ibc-tx-builder-runtime/src/bridgeManifest.ts";
import { Buffer } from "node:buffer";
import {
  type BucketEntry,
  bucketHash,
  encodeBucket,
  hash as commitmentHash,
  keyHash as commitmentKeyHash,
  needsBucketWitness,
  sortBucket,
} from "../../../packages/cardano-ibc-tx-builder-runtime/src/ibcStateCommitment.ts";
import {
  assertEmergencyAuthority,
  type Authority,
} from "../types/plutus/Migration.ts";
import {
  type HistoryBootstrap,
  requireHistoryBootstrap,
  requireHistoryStart,
} from "../../../packages/cardano-ibc-tx-builder-runtime/src/historyBootstrap.ts";
import {
  type DeploymentPlan,
  GENERIC_MODULE_SPEND_VALIDATOR_TITLE,
  loadDeploymentPlan,
  type PlannedValidator,
} from "./deployment-plan.ts";
export {
  buildChannelValidators,
  GENERIC_MODULE_SPEND_VALIDATOR_TITLE,
  loadStagedTendermintValidators,
} from "./deployment-plan.ts";
import {
  buildHostStateBootstrapTx,
  buildIdentifierThreadMintTx,
  buildMockTokenMintTx,
  buildReferenceBatchTx,
  buildReferenceFundingTx,
  buildRegistryBootstrapTx,
  completeReferenceBatchTx,
  IDENTIFIER_THREAD_COMPLETE_OPTIONS,
  type IdentifierThreadMint,
  referencePublicationFee,
  verifyReferencePublications,
} from "./deployment-transactions.ts";
import {
  CML,
  Constr,
  coreToUtxo,
  credentialToAddress,
  Data,
  fromText,
  getAddressDetails,
  LucidEvolution,
  type MintingPolicy,
  type Script,
  ScriptHash,
  type SpendingValidator,
  type TxSignBuilder,
  type TxSigned,
  UTxO,
  validatorToRewardAddress,
  validatorToScriptHash,
} from "@lucid-evolution/lucid";
import {
  completeAndSignTx,
  DeploymentTemplate,
  generateIdentifierTokenName,
  generatePortTokenName,
  getLiveWalletUtxos,
  resetDeploymentCostReport,
  type SignedDeploymentTx,
  signedTxOutputs,
  submitTx,
  submitTxBatch,
} from "./utils.ts";
import {
  DEPLOYMENT_NONCE_SPLIT_AMOUNT,
  EMULATOR_ENV,
  ICQ_MODULE_PORT,
  MOCK_MODULE_PORT,
  RESERVED_DEPLOYMENT_NONCE_COUNT,
  TRACE_REGISTRY_DIRECTORY_NONCE_COUNT,
  TRACE_REGISTRY_SHARD_COUNT,
  TRANSFER_MODULE_PORT,
} from "./constants.ts";
import {
  AuthToken,
  HostStateDatum,
  HostStateNftRedeemer,
  HostStateRedeemer,
  MintPortRedeemer,
  ModuleRegistration,
  OutputReference,
  type TraceRegistryDirectoryDatum,
  type TraceRegistryShardDatum,
  TransferModuleDatum,
} from "../types/index.ts";
import {
  assertGovernance,
  type Governance,
  Registry,
} from "../types/plutus/Migration.ts";
import { canonicalMigrationJson, MIGRATION_PROFILE } from "./migration-plan.ts";

// deno-lint-ignore no-explicit-any
(BigInt.prototype as any).toJSON = function () {
  const int = Number.parseInt(this.toString());
  return int ?? this.toString();
};

const buildOutputReference = (utxo: UTxO): OutputReference => ({
  transaction_id: utxo.txHash,
  output_index: BigInt(utxo.outputIndex),
});

const utxoRefKey = (utxo: UTxO): string => `${utxo.txHash}#${utxo.outputIndex}`;

const utxoLovelace = (utxo: UTxO): bigint => utxo.assets.lovelace ?? 0n;

const getPaymentCredentialHash = (address: string): string => {
  const paymentCredential = getAddressDetails(address).paymentCredential;
  if (!paymentCredential || paymentCredential.type !== "Key") {
    throw new Error(
      `Deployment wallet address does not have a key payment credential: ${address}`,
    );
  }
  return paymentCredential.hash;
};

const isAdaOnlyUtxo = (utxo: UTxO): boolean =>
  Object.keys(utxo.assets).every((unit) => unit === "lovelace");

const sortUtxosByLovelaceAsc = (utxos: UTxO[]): UTxO[] =>
  [...utxos].sort((a, b) => {
    const aLovelace = utxoLovelace(a);
    const bLovelace = utxoLovelace(b);
    if (aLovelace === bLovelace) return 0;
    return aLovelace < bLovelace ? -1 : 1;
  });

const encodeRawDatum = (value: unknown): string =>
  // Lucid's generic `Data.to` typings are schema-oriented, so manually
  // constructed nested `Constr` values need a small cast even though the
  // runtime encoding is correct and validated by the on-chain tests.
  Data.to(value as never, undefined as never, { canonical: true });

const MERKLE_DEPTH_BITS = 64;
const EMPTY_HASH = "00".repeat(32);

const concatBytes = (...parts: Uint8Array[]): Uint8Array => {
  const length = parts.reduce((sum, part) => sum + part.length, 0);
  const result = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
};

const hexToBytes = (hex: string): Uint8Array => {
  if (hex.length % 2 !== 0) throw new Error(`Invalid hex length ${hex.length}`);
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
};

const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const sha256Hex = async (bytes: Uint8Array): Promise<string> => {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    bytes as unknown as BufferSource,
  );
  return bytesToHex(new Uint8Array(digest));
};

const innerHash = (left: string, right: string): Promise<string> => {
  if (left === EMPTY_HASH && right === EMPTY_HASH) {
    return Promise.resolve(EMPTY_HASH);
  }
  return sha256Hex(
    concatBytes(new Uint8Array([1]), hexToBytes(left), hexToBytes(right)),
  );
};

const keyIndex64 = (key: string): Promise<bigint> =>
  Promise.resolve(commitmentKeyHash(key).readBigUInt64BE());

export class DeploymentIbcTree {
  private leaves = new Map<string, string>();
  private buckets = new Map<bigint, BucketEntry[]>();
  private root = EMPTY_HASH;
  private dirty = true;
  private nodesByHeight: Array<Map<bigint, string>> = [];

  snapshot(): Array<[string, string]> {
    return [...this.leaves];
  }

  set(key: string, valueHex: string): void {
    if (valueHex.length === 0) {
      this.leaves.delete(key);
    } else {
      this.leaves.set(key, valueHex);
    }
    this.dirty = true;
  }

  /** Delete a leaf from a built tree in O(depth), without rescanning inventory. */
  async remove(key: string): Promise<void> {
    await this.rebuildIfNeeded();
    if (!this.leaves.delete(key)) {
      throw new Error("Cannot remove absent tree leaf");
    }
    let index = await keyIndex64(key);
    const digest = commitmentKeyHash(key);
    const remaining = (this.buckets.get(index) ?? []).filter((entry) =>
      !entry.keyHash.equals(digest)
    );
    if (remaining.length) {
      this.buckets.set(index, remaining);
      this.nodesByHeight[0].set(index, bucketHash(remaining).toString("hex"));
    } else {
      this.buckets.delete(index);
      this.nodesByHeight[0].delete(index);
    }
    for (let height = 0; height < MERKLE_DEPTH_BITS; height++) {
      const parent = index >> 1n;
      const value = await innerHash(
        this.nodesByHeight[height].get(parent << 1n) ?? EMPTY_HASH,
        this.nodesByHeight[height].get((parent << 1n) | 1n) ?? EMPTY_HASH,
      );
      if (value === EMPTY_HASH) this.nodesByHeight[height + 1].delete(parent);
      else this.nodesByHeight[height + 1].set(parent, value);
      index = parent;
    }
    this.root = this.nodesByHeight[MERKLE_DEPTH_BITS].get(0n) ?? EMPTY_HASH;
  }

  async getRoot(): Promise<string> {
    await this.rebuildIfNeeded();
    return this.root;
  }

  async getSiblings(key: string): Promise<string[]> {
    await this.rebuildIfNeeded();
    const digest = commitmentKeyHash(key);
    let index = digest.readBigUInt64BE();
    const bucket = this.buckets.get(index) ?? [];
    const siblings: string[] = needsBucketWitness(bucket, digest)
      ? [encodeBucket(bucket).toString("hex")]
      : [];

    for (let height = 0; height < MERKLE_DEPTH_BITS; height++) {
      const siblingIndex = index ^ 1n;
      siblings.push(this.nodesByHeight[height].get(siblingIndex) ?? EMPTY_HASH);
      index >>= 1n;
    }

    return siblings;
  }

  private async rebuildIfNeeded(): Promise<void> {
    if (!this.dirty) return;

    const nodesByHeight = Array.from(
      { length: MERKLE_DEPTH_BITS + 1 },
      () => new Map<bigint, string>(),
    );

    const buckets = new Map<bigint, BucketEntry[]>();
    for (const [key, value] of this.leaves.entries()) {
      const digest = commitmentKeyHash(key);
      const path = digest.readBigUInt64BE();
      const bucket = buckets.get(path) ?? [];
      bucket.push({
        keyHash: digest,
        valueHash: commitmentHash(Buffer.from(value, "hex")),
      });
      buckets.set(path, bucket);
    }
    for (const [path, bucket] of buckets) {
      nodesByHeight[0].set(
        path,
        bucketHash(sortBucket(bucket)).toString("hex"),
      );
    }

    for (let height = 0; height < MERKLE_DEPTH_BITS; height++) {
      const currentLevel = nodesByHeight[height];
      const parentLevel = nodesByHeight[height + 1];
      const parentIndexes = new Set<bigint>();

      for (const index of currentLevel.keys()) {
        parentIndexes.add(index >> 1n);
      }

      for (const parentIndex of parentIndexes) {
        const left = currentLevel.get(parentIndex << 1n) ?? EMPTY_HASH;
        const right = currentLevel.get((parentIndex << 1n) | 1n) ?? EMPTY_HASH;
        const parentHash = await innerHash(left, right);
        if (parentHash !== EMPTY_HASH) parentLevel.set(parentIndex, parentHash);
      }
    }

    this.buckets = buckets;
    this.nodesByHeight = nodesByHeight;
    this.root = nodesByHeight[MERKLE_DEPTH_BITS].get(0n) ?? EMPTY_HASH;
    this.dirty = false;
  }
}

const portCommitmentKey = (portId: string): string => `ports/${portId}`;

const buildBindPortHostStateUpdate = async (
  currentDatum: HostStateDatum,
  portIdText: string,
  registration: ModuleRegistration,
  tree: DeploymentIbcTree,
): Promise<{
  redeemer: HostStateRedeemer;
  datum: HostStateDatum;
  commit: () => void;
}> => {
  const portId = fromText(portIdText);
  const portKey = portCommitmentKey(portIdText);
  const portSiblings = await tree.getSiblings(portKey);
  const portValue = Data.to(registration, ModuleRegistration);
  tree.set(portKey, portValue);
  const newRoot = await tree.getRoot();
  const updatedDatum: HostStateDatum = {
    ...currentDatum,
    state: {
      ...currentDatum.state,
      version: currentDatum.state.version + 1n,
      ibc_state_root: newRoot,
      last_update_time: BigInt(Date.now()),
    },
    control: {
      ...currentDatum.control,
      port_registry: sortPortRegistrations(
        new Map(currentDatum.control.port_registry).set(portId, registration),
      ),
    },
  };

  return {
    redeemer: {
      BindPort: { port_id: portId, registration, port_siblings: portSiblings },
    },
    datum: updatedDatum,
    commit: () => {},
  };
};

export type DeploymentOptions = {
  journalDirectory?: string;
  heartbeatSchedule?:
    import("../../../packages/cardano-ibc-tx-builder-runtime/src/heartbeatSchedule.ts").HeartbeatSchedule;
  migration: {
    governance: Governance;
    emergency: Authority;
    bootstrapSigners: string[];
    signRegistryBootstrap?: (transaction: TxSignBuilder) => Promise<TxSigned>;
  };
};

export const createDeployment = async (
  lucid: LucidEvolution,
  mode: string | undefined,
  options: DeploymentOptions,
) => {
  const publish = async (deployment: DeploymentTemplate) => {
    if (mode !== undefined && mode != EMULATOR_ENV) {
      const networkMagic = Number(Deno.env.get("CARDANO_NETWORK_MAGIC") || 42);
      const network = deriveCardanoNetwork(networkMagic);
      await writeDeploymentArtifacts(
        deployment,
        {
          chain_id: Deno.env.get("CARDANO_CHAIN_ID") ||
            (network === "Custom"
              ? "cardano-devnet"
              : `cardano-${network.toLowerCase()}`),
          network_magic: networkMagic,
          network,
        },
        "./deployments",
      );
      console.log(
        "Bridge manifest saved to ./deployments",
      );
    }

    return deployment;
  };
  const directory = (options.journalDirectory?.trim() || undefined) ??
    (Deno.env.get("DEPLOYMENT_JOURNAL_DIR")?.trim() || undefined) ??
    (mode !== undefined && mode !== EMULATOR_ENV
      ? "./deployments/recovery"
      : undefined);
  if (!directory) {
    return await publish(await createDeploymentInner(lucid, mode, options));
  }
  const sources = await Promise.all([
    "deployment.ts",
    "utils.ts",
    "deployment-journal.ts",
    "deployment-plan.ts",
    "deployment-transactions.ts",
    "../deno.lock",
    "../../onchain/plutus.json",
  ].map(async (path) =>
    await Deno.readTextFile(new URL(path, import.meta.url))
  ));
  const fingerprint = await sha256Hex(
    new TextEncoder().encode(sources.join("\n")),
  );
  const journal = await DeploymentJournal.open(directory, {
    fingerprint,
    wallet: await lucid.wallet().address(),
    network: lucid.config().network,
    protocolParameters: lucid.config().protocolParameters,
    networkMagic: Deno.env.get("CARDANO_NETWORK_MAGIC") || "42",
    history: [
      "YACI_SYNC_START_SLOT",
      "YACI_SYNC_START_BLOCKHASH",
      "YACI_SYNC_START_BLOCK_NO",
    ]
      .map((key) => Deno.env.get(key) ?? ""),
    heartbeatSchedule: options.heartbeatSchedule,
    governance: options.migration.governance,
    emergency: options.migration.emergency,
    bootstrapSigners: options.migration.bootstrapSigners,
  });
  journal.attach(lucid);
  try {
    await journal.reconcile((hash) =>
      awaitWalletTx(lucid, hash, 1000, 30000, true)
    );
    return await publish(
      await journal.value(
        "complete",
        () => createDeploymentInner(lucid, mode, options),
      ),
    );
  } finally {
    journal.close(lucid);
  }
};

const createDeploymentInner = async (
  lucid: LucidEvolution,
  mode: string | undefined,
  options: DeploymentOptions,
) => {
  if (!options.migration) {
    throw new Error(
      "Every deployment requires migration governance and emergency authority",
    );
  }
  const journal = deploymentJournal(lucid);
  const phase = <T>(name: string, run: () => Promise<T>): Promise<T> =>
    journal ? journal.phase(name, run) : run();
  const snapshot = <T>(name: string, run: () => Promise<T>): Promise<T> =>
    journal ? journal.value(name, run) : run();
  console.log("Create governed deployment info");
  // Resolve the replay boundary before submitting any deployment transaction.
  // Public deployments reuse the stable checkpoint selected for their Yaci follower.
  const networkMagic = Number(Deno.env.get("CARDANO_NETWORK_MAGIC") || 42);
  const historyStart: HistoryBootstrap["start"] =
    [1, 2, 764824073].includes(networkMagic)
      ? {
        slot: Number(Deno.env.get("YACI_SYNC_START_SLOT")),
        block_hash: Deno.env.get("YACI_SYNC_START_BLOCKHASH") || "",
        block_height: Number(Deno.env.get("YACI_SYNC_START_BLOCK_NO")),
      }
      : "origin";
  requireHistoryStart(historyStart, networkMagic);
  const walletAddress = await lucid.wallet().address();
  const deployerPaymentKeyHash = getPaymentCredentialHash(walletAddress);
  const migration = options.migration;
  const nonceCount = RESERVED_DEPLOYMENT_NONCE_COUNT + 1;
  {
    assertGovernance(migration.governance);
    assertEmergencyAuthority(migration.emergency, migration.governance);
    const signers = new Set(migration.bootstrapSigners);
    if (
      BigInt(
        migration.governance.signers.filter((key) => signers.has(key)).length,
      ) < migration.governance.quorum
    ) {
      throw new Error(
        "Registry bootstrap requires an explicitly selected governance quorum",
      );
    }
    if (
      !migration.signRegistryBootstrap &&
      (signers.size !== 1 || !signers.has(deployerPaymentKeyHash))
    ) {
      throw new Error(
        "Multisigner registry bootstrap requires a signRegistryBootstrap callback; no fallback deployment key is permitted",
      );
    }
  }
  const deploymentReportEnabled = mode !== undefined && mode != EMULATOR_ENV;
  const deploymentWalletAddress = deploymentReportEnabled
    ? walletAddress
    : undefined;
  if (deploymentWalletAddress) {
    await snapshot("cost-report-initialized", () =>
      resetDeploymentCostReport(
        deploymentWalletAddress,
        mode,
        Deno.env.get("CARDANO_NETWORK_MAGIC")?.trim(),
      ));
  }

  // The HostState NFT policy id depends on this nonce output reference, so the
  // same UTxO must later be spent by the mint transaction.
  let signerUtxos = await snapshot(
    "initial-wallet",
    () => getLiveWalletUtxos(lucid),
  );
  if (signerUtxos.length < 1) throw new Error("No UTXO found.");

  const maxCollateralInputs = lucid.config().protocolParameters
    ?.maxCollateralInputs;
  if (
    !maxCollateralInputs || !Number.isSafeInteger(maxCollateralInputs) ||
    maxCollateralInputs < 1
  ) {
    throw new Error("Missing or invalid maxCollateralInputs");
  }
  let deploymentPlan: DeploymentPlan | undefined;
  let plannedNonceUtxos: UTxO[] | undefined;
  const prepareDeploymentPlan = async (walletUtxos: UTxO[]) => {
    const collateral = selectDeploymentCollateralHoldback(
      walletUtxos,
      maxCollateralInputs,
    );
    if (collateral.length === 0) {
      throw new Error(
        "Wallet does not have enough live ADA-only collateral to deploy.",
      );
    }
    const nonces = selectDeploymentNonceUtxos(
      walletUtxos,
      nonceCount,
      new Set(collateral.map(utxoRefKey)),
    );
    if (nonces.length < nonceCount) {
      throw new Error(
        `Not enough funded ADA-only nonce UTxOs to deploy (need ${nonceCount} with at least ${DEPLOYMENT_NONCE_SPLIT_AMOUNT} lovelace each).`,
      );
    }
    const plan = await loadDeploymentPlan(lucid, {
      heartbeatSchedule: options.heartbeatSchedule,
      hostStateNonce: buildOutputReference(nonces[0]),
      transferModuleNonce: buildOutputReference(nonces[1]),
      traceDirectoryNonce: buildOutputReference(
        nonces[2 + TRACE_REGISTRY_SHARD_COUNT],
      ),
      deployerPaymentKeyHash,
      benchmarkVoucherEnabled: Deno.env.get("CARDANO_NETWORK_MAGIC") === "42",
      migration: {
        registryNonce: buildOutputReference(nonces[nonceCount - 1]),
        governance: migration.governance,
        emergency: migration.emergency,
      },
    });
    assertDeploymentReferenceValidatorsFit(
      lucid,
      plan.referenceValidators.map(({ script }) => script),
      "complete deployment validator preflight",
    );
    const inventoryPath = Deno.env.get("DEPLOYMENT_PLAN_OUTPUT");
    if (inventoryPath) {
      await Deno.writeTextFile(
        inventoryPath,
        JSON.stringify(
          {
            inputs: plan.inputs,
            referenceValidators: plan.referenceValidators,
            inlineValidators: plan.inlineValidators,
          },
          (_key, value) => typeof value === "bigint" ? value.toString() : value,
          2,
        ) + "\n",
      );
    }
    await snapshot("applied-plan", () => Promise.resolve({ plan, nonces }));
    deploymentPlan = plan;
    plannedNonceUtxos = nonces;
  };

  // Reserve enough wallet UTxOs up front for every deployment-only mint that
  // needs a unique OutputReference nonce. Re-querying "the first wallet UTxO"
  // between sequential mints is fragile on local devnets because the indexer can
  // momentarily lag behind the just-submitted transaction set.
  const deploymentSplitOutputCount = nonceCount + 16;
  const initialCollateralRefs = new Set(
    selectDeploymentCollateralHoldback(signerUtxos, maxCollateralInputs).map(
      utxoRefKey,
    ),
  );
  const fundedNonceUtxos = selectDeploymentNonceUtxos(
    signerUtxos,
    nonceCount,
    initialCollateralRefs,
  );
  if (
    signerUtxos.length < deploymentSplitOutputCount ||
    fundedNonceUtxos.length < nonceCount
  ) {
    const address = await lucid.wallet().address();
    await snapshot("nonce-split-result", () =>
      submitTx(
        () => {
          const splitTx = lucid.newTx().collectFrom(signerUtxos);
          for (let index = 0; index < deploymentSplitOutputCount; index++) {
            splitTx.pay.ToAddress(address, {
              lovelace: DEPLOYMENT_NONCE_SPLIT_AMOUNT,
            });
          }
          return splitTx;
        },
        lucid,
        "SplitNonceUtxos",
        false,
        false,
        async (signedTx) => {
          // A nonce policy depends on the split body hash. Read the exact signed
          // outputs and preflight their applied scripts before submitting that body.
          const outputs = signedTx.toTransaction().body().outputs();
          const hash = CML.TransactionHash.from_hex(signedTx.toHash());
          const futureWalletUtxos: UTxO[] = [];
          for (let index = 0; index < outputs.len(); index++) {
            const output = outputs.get(index);
            const utxo = coreToUtxo(
              CML.TransactionUnspentOutput.new(
                CML.TransactionInput.new(hash, BigInt(index)),
                output,
              ),
            );
            if (utxo.address === walletAddress) futureWalletUtxos.push(utxo);
          }
          await prepareDeploymentPlan(futureWalletUtxos);
        },
      ));
    signerUtxos = await snapshot("split-wallet", () =>
      getLiveWalletUtxos(
        lucid,
        deploymentSplitOutputCount,
      ));
  }

  if (!deploymentPlan) await prepareDeploymentPlan(signerUtxos);
  // The plan is bound to exact nonce references, including a split body's hash.
  // An indexer may return additional wallet outputs after adoption; never reselect.
  const liveByRef = new Map(
    signerUtxos.map((utxo) => [utxoRefKey(utxo), utxo]),
  );
  const reservedNonceUtxos = plannedNonceUtxos!.map((utxo) => {
    const live = liveByRef.get(utxoRefKey(utxo));
    if (!live) {
      throw new Error(
        `Preflighted nonce ${
          utxoRefKey(utxo)
        } is not live after nonce preparation.`,
      );
    }
    return live;
  });

  // Keep collateral-sized UTxOs available for Lucid's Plutus collateral
  // selection. Registry nonces must also cover their own output and fee without
  // coin selection, so prefer the smallest sufficiently funded ADA-only UTxOs.
  const initialCollateralHoldbackUtxos = selectDeploymentCollateralHoldback(
    signerUtxos,
    maxCollateralInputs,
  );
  if (initialCollateralHoldbackUtxos.length === 0) {
    throw new Error(
      `Wallet does not have enough live ADA-only collateral to deploy (need ${DEPLOYMENT_COLLATERAL_LOVELACE.toString()} lovelace).`,
    );
  }
  const [
    hostStateNonceUtxo,
    transferModuleNonceUtxo,
    ...remainingNonceUtxos
  ] = reservedNonceUtxos;
  const reservedNonceRefs = new Set(reservedNonceUtxos.map(utxoRefKey));
  let reservedDeploymentRefs = new Set<string>(reservedNonceRefs);
  const setSpendableWalletUtxos = async (
    minCount = 1,
  ): Promise<Set<string>> => {
    const liveUtxos = await getLiveWalletUtxos(lucid);
    const spendableUtxos = liveUtxos.filter((utxo) =>
      !reservedNonceRefs.has(utxoRefKey(utxo))
    );
    const currentCollateralHoldbackUtxos = selectDeploymentCollateralHoldback(
      spendableUtxos,
      maxCollateralInputs,
    );
    if (currentCollateralHoldbackUtxos.length === 0) {
      throw new Error(
        `Wallet does not have enough live non-nonce collateral to deploy (need ${DEPLOYMENT_COLLATERAL_LOVELACE.toString()} lovelace).`,
      );
    }
    const currentCollateralHoldbackRefs = new Set(
      currentCollateralHoldbackUtxos.map(utxoRefKey),
    );
    const nonCollateralSpendableCount =
      spendableUtxos.filter((utxo) =>
        !currentCollateralHoldbackRefs.has(utxoRefKey(utxo))
      ).length;
    if (nonCollateralSpendableCount < minCount) {
      throw new Error(
        `Wallet only has ${nonCollateralSpendableCount} non-reserved, non-collateral live UTxO(s); need ${minCount}.`,
      );
    }
    lucid.overrideUTxOs(spendableUtxos);
    return new Set([...reservedNonceRefs, ...currentCollateralHoldbackRefs]);
  };
  reservedDeploymentRefs = await setSpendableWalletUtxos();
  const traceRegistryNonceUtxos = remainingNonceUtxos.slice(
    0,
    TRACE_REGISTRY_SHARD_COUNT + TRACE_REGISTRY_DIRECTORY_NONCE_COUNT,
  );
  const mockModuleNonceUtxo = remainingNonceUtxos.at(
    TRACE_REGISTRY_SHARD_COUNT + TRACE_REGISTRY_DIRECTORY_NONCE_COUNT,
  );
  const icqModuleNonceUtxo = remainingNonceUtxos.at(
    TRACE_REGISTRY_SHARD_COUNT + TRACE_REGISTRY_DIRECTORY_NONCE_COUNT + 1,
  );
  if (!mockModuleNonceUtxo || !icqModuleNonceUtxo) {
    throw new Error(
      "Missing reserved nonce UTxOs for generic module deployment.",
    );
  }

  const hostStateOutputReference: OutputReference = {
    transaction_id: hostStateNonceUtxo.txHash,
    output_index: BigInt(hostStateNonceUtxo.outputIndex),
  };

  const plan = deploymentPlan!;
  let implementationRegistryUtxo: UTxO | undefined;
  {
    if (
      !plan.registry || !plan.mintImplementationRegistry ||
      !plan.implementationRegistry
    ) throw new Error("Missing preflighted migration artifacts");
    implementationRegistryUtxo = await phase("registry", async () => {
      let signed = await journal?.savedTransaction("bootstrap", lucid);
      if (!signed) {
        const bootstrap = await buildRegistryBootstrapTx(lucid, {
          nonce: reservedNonceUtxos[nonceCount - 1],
          policy: plan.mintImplementationRegistry.script,
          address: plan.implementationRegistry.address,
          registry: plan.registry,
          signers: migration.bootstrapSigners,
        }).complete({ localUPLCEval: mode === EMULATOR_ENV });
        signed = migration.signRegistryBootstrap
          ? await migration.signRegistryBootstrap(bootstrap)
          : await bootstrap.sign.withWallet().complete();
        await journal?.saveTransaction("bootstrap", signed);
      }
      await confirmSignedTx(lucid, {
        txName: "Registry bootstrap",
        txHash: signed.toHash(),
        signedTx: signed,
        signedTxBytes: signed.toCBOR().length / 2,
      }, false);
      return await lucid.utxoByUnit(
        plan.registry!.token.policy_id + plan.registry!.token.name,
      );
    });
    reservedDeploymentRefs = await setSpendableWalletUtxos();
  }
  const referredValidators = plan.referenceValidators.map(({ script }) =>
    script
  );
  const mintHostStateNFTValidator = plan.hostNft.script;
  const mintHostStateNFTPolicyId = plan.hostNft.hash;
  const verifyProofValidator = plan.verifyProof.script;
  const verifyProofPolicyId = plan.verifyProof.hash;
  const mintPortValidator = plan.mintPort.script;
  const mintPortPolicyId = plan.mintPort.hash;
  // The staged client pins this registered withdrawal script for recovery.
  const recoverClientValidator = plan.recoverClient.script;
  const recoverClientScriptHash = plan.recoverClient.hash;
  const recoverClientAddress = validatorToRewardAddress(
    lucid.config().network || "Custom",
    recoverClientValidator,
  );
  const updateClientAddress = validatorToRewardAddress(
    lucid.config().network || "Custom",
    plan.updateClient.script,
  );
  const spendTendermintUpdateSessionValidator = plan.sessionSpend.script;
  const spendTendermintUpdateSessionScriptHash = plan.sessionSpend.hash;
  const spendTendermintUpdateSessionAddress = plan.sessionSpend.address;
  const mintTendermintUpdateSessionValidator = plan.sessionMint.script;
  const mintTendermintUpdateSessionPolicyId = plan.sessionMint.hash;
  const spendClientValidator = plan.spendClient.script;
  const spendClientScriptHash = plan.spendClient.hash;
  const spendClientAddress = plan.spendClient.address;
  const mintClientSttValidator = plan.mintClient.script;
  const mintClientSttPolicyId = plan.mintClient.hash;
  const spendConnectionValidator = plan.spendConnection.script;
  const spendConnectionScriptHash = plan.spendConnection.hash;
  const spendConnectionAddress = plan.spendConnection.address;
  const mintConnectionSttValidator = plan.mintConnection.script;
  const mintConnectionSttPolicyId = plan.mintConnection.hash;
  const spendingChannel = plan.spendingChannel;
  const mintChannelSttValidator = plan.mintChannel.script;
  const mintChannelSttPolicyId = plan.mintChannel.hash;

  const clientWithdrawalScripts = [
    ...plan.implementations,
    plan.recoverClient,
    plan.updateClient,
    plan.cachedUpdateClient,
    plan.verifyCachedClient,
    plan.verifyGeneralCachedClient,
  ];
  await phase("client-registration", async () =>
    await submitTx(
      () => {
        let tx = lucid.newTx();
        for (const validator of clientWithdrawalScripts) {
          tx = tx.register.Stake(
            validatorToRewardAddress(
              lucid.config().network || "Custom",
              validator.script,
            ),
          );
        }
        return tx;
      },
      lucid,
      "RegisterClientVerifiers",
      false,
    ));
  reservedDeploymentRefs = await setSpendableWalletUtxos();
  {
    const approvalAddress = validatorToRewardAddress(
      lucid.config().network || "Custom",
      plan.governanceAuthority.script,
    );
    await phase("governance-registration", async () =>
      await submitTx(
        () => lucid.newTx().register.Stake(approvalAddress),
        lucid,
        "RegisterGovernanceAuthority",
        false,
      ));
  }
  reservedDeploymentRefs = await setSpendableWalletUtxos();

  // Deploy HostState (STT Architecture)
  const {
    hostStateStt,
    hostStateNFT,
    hostStateMintOutput,
  } = await phase("host-state", async () =>
    await deployHostState(
      lucid,
      hostStateNonceUtxo,
      hostStateOutputReference,
      mintHostStateNFTValidator,
      mintHostStateNFTPolicyId,
      plan.hostState,
      deployerPaymentKeyHash,
      plan,
    ));
  const hostStateTree = new DeploymentIbcTree();
  const modulePhase = async <T>(
    name: string,
    run: () => Promise<T>,
  ): Promise<T> => {
    const saved = await phase(
      name,
      async () => ({ result: await run(), leaves: hostStateTree.snapshot() }),
    );
    for (const [key, value] of saved.leaves) hostStateTree.set(key, value);
    return saved.result;
  };

  // load mint identifier validator
  const mintIdentifierValidator = plan.mintIdentifier.script;

  const bootstrapRefUtxosInfo = await phase(
    "bootstrap-references",
    async () =>
      await createReferenceUtxos(
        lucid,
        plan.referenceHolder.address,
        plan.referenceValidators.filter(({ publication }) =>
          publication === "bootstrap"
        ).map(({ script }) => script),
        reservedDeploymentRefs,
      ),
  );
  reservedDeploymentRefs = await setSpendableWalletUtxos(0);
  const bootstrapReferenceScripts: BootstrapReferenceScripts = {
    governanceAuthority: requireReferenceUtxo(
      bootstrapRefUtxosInfo,
      plan.governanceAuthority.hash,
      "governance authority",
    ),
    governanceRewardAddress: validatorToRewardAddress(
      lucid.config().network || "Custom",
      plan.governanceAuthority.script,
    ),
    implementationRegistry: implementationRegistryUtxo,
    hostStateStt: requireReferenceUtxo(
      bootstrapRefUtxosInfo,
      hostStateStt.scriptHash,
      "HostState STT",
    ),
    mintPort: requireReferenceUtxo(
      bootstrapRefUtxosInfo,
      mintPortPolicyId,
      "mint-port",
    ),
    mintIdentifier: requireReferenceUtxo(
      bootstrapRefUtxosInfo,
      validatorToScriptHash(mintIdentifierValidator),
      "mint-identifier",
    ),
  };

  const traceRegistryDirectoryNonce =
    traceRegistryNonceUtxos[TRACE_REGISTRY_SHARD_COUNT];
  if (!traceRegistryDirectoryNonce) {
    throw new Error(
      "Missing reserved nonce UTxO for trace registry directory.",
    );
  }
  const traceRegistryDirectoryAuthToken = plan.directoryAuthToken;

  const {
    identifierTokenUnit: transferModuleIdentifier,
    mintTransferEscrowShard,
    mintVoucher,
    voucherMetadata,
    spendTransferModule,
  } = await modulePhase(
    "transfer-module",
    async () =>
      await deployTransferModule(
        lucid,
        hostStateStt,
        hostStateTree,
        mintPortValidator,
        mintIdentifierValidator,
        TRANSFER_MODULE_PORT,
        hostStateNFT,
        transferModuleNonceUtxo,
        bootstrapReferenceScripts,
        plan,
      ),
  );
  reservedDeploymentRefs = await setSpendableWalletUtxos(0);
  const traceRegistryBenchmarkVoucher = plan.benchmarkVoucher && {
    validator: plan.benchmarkVoucher.script,
    policyId: plan.benchmarkVoucher.hash,
  };

  const traceRegistry = await phase(
    "trace-registry",
    async () =>
      await deployTraceRegistry(
        lucid,
        mintIdentifierValidator,
        traceRegistryDirectoryAuthToken,
        traceRegistryNonceUtxos,
        plan.traceRegistry,
      ),
  );
  reservedDeploymentRefs = await setSpendableWalletUtxos(0);
  // Bootstrap the registry with the bridge so voucher mints can rely on an
  // on-chain reverse mapping from the first deployment onward.

  const {
    identifierTokenUnit: mockModuleIdentifier,
    spendModule: spendMockModule,
  } = await modulePhase("mock-module", async () =>
    await deployGenericModule(
      lucid,
      hostStateStt,
      hostStateTree,
      mintPortValidator,
      mintIdentifierValidator,
      MOCK_MODULE_PORT,
      hostStateNFT,
      mockModuleNonceUtxo,
      bootstrapReferenceScripts,
      plan.genericModule,
    ));
  reservedDeploymentRefs = await setSpendableWalletUtxos(0);

  const {
    identifierTokenUnit: icqModuleIdentifier,
    spendModule: spendIcqModule,
  } = await modulePhase("icq-module", async () =>
    await deployGenericModule(
      lucid,
      hostStateStt,
      hostStateTree,
      mintPortValidator,
      mintIdentifierValidator,
      ICQ_MODULE_PORT,
      hostStateNFT,
      icqModuleNonceUtxo,
      bootstrapReferenceScripts,
      plan.genericModule,
    ));
  reservedDeploymentRefs = await setSpendableWalletUtxos(0);

  // Only publish the runtime/bootstrap reference surface eagerly.
  // Deployment-only mint scripts still participate in bootstrap transactions,
  // but they do not need standalone public reference UTxOs once the bridge is live.
  const bootstrapRefHashes = new Set(Object.keys(bootstrapRefUtxosInfo));
  const remainingReferredValidators = referredValidators.filter((validator) =>
    !bootstrapRefHashes.has(validatorToScriptHash(validator))
  );
  const refUtxosInfo = {
    ...bootstrapRefUtxosInfo,
    ...await phase("runtime-references", async () =>
      await createReferenceUtxos(
        lucid,
        plan.referenceHolder.address,
        remainingReferredValidators,
        reservedDeploymentRefs,
      )),
  };
  await setSpendableWalletUtxos(0);

  const [mockTokenPolicyId, mockTokenName] = await phase(
    "mock-token",
    async () =>
      await mintMockToken(
        lucid,
        plan.mockToken,
      ),
  );

  const spendChannelRefValidator = Object.entries(
    spendingChannel.referredScripts,
  ).reduce<
    Record<string, { script: string; scriptHash: string; refUtxo: UTxO }>
  >((acc, [name, val]) => {
    acc[name] = {
      script: val.script.script,
      scriptHash: val.hash,
      refUtxo: refUtxosInfo[val.hash],
    };

    return acc;
  }, {});

  console.log("Deployment info created!");

  const deployedAt = await snapshot(
    "deployed-at",
    () => Promise.resolve(new Date().toISOString()),
  );

  const packetValidator = (planned: PlannedValidator) => ({
    title: planned.title,
    script: planned.script.script,
    scriptHash: planned.hash,
    address: planned.address,
    refUtxo: refUtxosInfo[planned.hash],
  });
  const cachedScript = (validator: typeof plan.updateClient) => ({
    title: validator.title,
    script: validator.script.script,
    scriptHash: validator.hash,
    address: validator.title.endsWith(".withdraw")
      ? validatorToRewardAddress(
        lucid.config().network || "Custom",
        validator.script,
      )
      : validator.title.endsWith(".mint")
      ? ""
      : validator.address,
    refUtxo: refUtxosInfo[validator.hash],
  });
  const deploymentInfo: DeploymentTemplate = {
    heartbeatSchedule: plan.inputs.heartbeatSchedule,
    cachedTendermint: {
      format: "authenticated-validator-cache-v1",
      validators: {
        update: cachedScript(plan.cachedUpdateClient),
        updateCore: cachedScript(plan.verifyCachedClient),
        generalUpdateCore: cachedScript(plan.verifyGeneralCachedClient),
        stagedUpdate: cachedScript(plan.updateClient),
        cacheSpend: cachedScript(plan.cacheSpend),
        cacheMint: cachedScript(plan.cacheMint),
      },
    },
    packetState: {
      configuration: packetValidator(plan.packetConfig),
      operations: Object.fromEntries(
        Object.entries(plan.packetOperations).map((
          [name, validator],
        ) => [name, packetValidator(validator)]),
      ),
      format: "packet-lanes-v1",
      receiptStorage: "merkle-history-v1",
      laneCount: plan.packetLaneCount,
      acknowledgementBatchSize: 2,
      acknowledgementProof: "shared-store-v1",
      configToken: {
        policyId: plan.packetConfig.hash,
        name: fromText("ibc_packet_config"),
      },
      state: packetValidator(plan.packetState),
      batch: packetValidator(plan.packetBatch),
      guard: packetValidator(plan.packetGuard),
    },
    ...({
      migration: {
        profile: MIGRATION_PROFILE,
        registryUnit: plan.registry.token.policy_id +
          plan.registry.token.name,
        registryAddress: plan.implementationRegistry.address,
        registryReference: refUtxosInfo[plan.implementationRegistry.hash],
        implementations: plan.implementations.map(cachedScript),
        governanceAuthority: plan.governanceAuthority
          ? cachedScript(plan.governanceAuthority)
          : undefined,
        registryDatum: Data.to(plan.registry, Registry),
        generation: "1",
        compatibility: plan.registry.current.compatibility,
        originalAddresses: [
          plan.hostState,
          plan.spendClient,
          plan.spendConnection,
          plan.spendingChannel.base,
          plan.spendTransferModule,
        ].map(({ address }) => address),
        baseline: JSON.parse(canonicalMigrationJson(plan)),
        lineage: [],
      },
    }),
    clientRegistrations: plan.clientRegistrations,
    deployedAt,
    consensusHistoryFormat: "proof-backed-v1",
    history: requireHistoryBootstrap({
      format: "cardano-history-v1",
      start: historyStart,
      host_state_nft_mint: hostStateMintOutput,
    }, networkMagic),
    ics20PacketCodec: "ics20-classic-json-v1",
    validators: {
      updateClient: {
        title: plan.updateClient.title,
        script: plan.updateClient.script.script,
        scriptHash: plan.updateClient.hash,
        address: updateClientAddress,
        refUtxo: refUtxosInfo[plan.updateClient.hash],
      },
      recoverClient: {
        title: plan.recoverClient.title,
        script: recoverClientValidator.script,
        scriptHash: recoverClientScriptHash,
        address: recoverClientAddress,
        refUtxo: refUtxosInfo[recoverClientScriptHash],
      },
      spendClient: {
        title: plan.spendClient.title,
        script: spendClientValidator.script,
        scriptHash: spendClientScriptHash,
        address: spendClientAddress,
        refUtxo: refUtxosInfo[spendClientScriptHash],
      },
      spendTendermintUpdateSession: {
        title:
          "spending_tendermint_update_session.spend_tendermint_update_session.spend",
        script: spendTendermintUpdateSessionValidator.script,
        scriptHash: spendTendermintUpdateSessionScriptHash,
        address: spendTendermintUpdateSessionAddress,
        refUtxo: refUtxosInfo[spendTendermintUpdateSessionScriptHash],
      },
      mintTendermintUpdateSession: {
        title:
          "minting_tendermint_update_session.mint_tendermint_update_session.mint",
        script: mintTendermintUpdateSessionValidator.script,
        scriptHash: mintTendermintUpdateSessionPolicyId,
        address: "",
        refUtxo: refUtxosInfo[mintTendermintUpdateSessionPolicyId],
      },
      spendConnection: {
        title: plan.spendConnection.title,
        script: spendConnectionValidator.script,
        scriptHash: spendConnectionScriptHash,
        address: spendConnectionAddress,
        refUtxo: refUtxosInfo[spendConnectionScriptHash],
      },
      spendChannel: {
        title: plan.spendingChannel.base.title,
        script: spendingChannel.base.script.script,
        scriptHash: spendingChannel.base.hash,
        address: spendingChannel.base.address,
        refUtxo: refUtxosInfo[spendingChannel.base.hash],
        refValidator: spendChannelRefValidator,
      },
      spendTransferModule: {
        title: plan.spendTransferModule.title,
        script: spendTransferModule.validator.script,
        scriptHash: spendTransferModule.scriptHash,
        address: spendTransferModule.address,
        refUtxo: refUtxosInfo[spendTransferModule.scriptHash],
      },
      spendMockModule: {
        title: GENERIC_MODULE_SPEND_VALIDATOR_TITLE,
        script: spendMockModule.validator.script,
        scriptHash: spendMockModule.scriptHash,
        address: spendMockModule.address,
        refUtxo: refUtxosInfo[spendMockModule.scriptHash],
      },
      mintIdentifier: {
        title: "minting_identifier.minting_identifier.mint",
        script: mintIdentifierValidator.script,
        scriptHash: validatorToScriptHash(mintIdentifierValidator),
        address: "",
        refUtxo: refUtxosInfo[validatorToScriptHash(mintIdentifierValidator)],
      },
      spendTraceRegistry: {
        title: "trace_registry.spend_trace_registry.spend",
        script: traceRegistry.base.validator.script,
        scriptHash: traceRegistry.base.scriptHash,
        address: traceRegistry.base.address,
        refUtxo: refUtxosInfo[traceRegistry.base.scriptHash],
      },
      mintVoucher: {
        title: "minting_voucher.mint_voucher.mint",
        script: mintVoucher.validator.script,
        scriptHash: mintVoucher.policyId,
        address: "",
        refUtxo: refUtxosInfo[mintVoucher.policyId],
      },
      mintTransferEscrowShard: {
        title: "minting_transfer_escrow_shard.mint_transfer_escrow_shard.mint",
        script: mintTransferEscrowShard.validator.script,
        scriptHash: mintTransferEscrowShard.policyId,
        address: "",
        refUtxo: refUtxosInfo[mintTransferEscrowShard.policyId],
      },
      mintPort: {
        title: "minting_port.mint_port.mint",
        script: mintPortValidator.script,
        scriptHash: mintPortPolicyId,
        address: "",
        refUtxo: refUtxosInfo[mintPortPolicyId],
      },
      voucherMetadata: {
        title: "voucher_metadata.voucher_metadata.spend",
        script: voucherMetadata.validator.script,
        scriptHash: voucherMetadata.scriptHash,
        address: voucherMetadata.address,
        refUtxo: refUtxosInfo[voucherMetadata.scriptHash],
      },
      ...(traceRegistryBenchmarkVoucher
        ? {
          mintTraceRegistryBenchmarkVoucher: {
            title:
              "minting_trace_registry_benchmark_voucher.mint_trace_registry_benchmark_voucher.mint",
            script: traceRegistryBenchmarkVoucher.validator.script,
            scriptHash: traceRegistryBenchmarkVoucher.policyId,
            address: "",
            refUtxo: refUtxosInfo[traceRegistryBenchmarkVoucher.policyId],
          },
        }
        : {}),
      verifyMembership: {
        title: plan.verifyMembership.title,
        script: plan.verifyMembership.script.script,
        scriptHash: plan.verifyMembership.hash,
        address: "",
        refUtxo: refUtxosInfo[plan.verifyMembership.hash],
      },
      verifyProof: {
        title: "verifying_proof.verify_proof.mint",
        script: verifyProofValidator.script,
        scriptHash: verifyProofPolicyId,
        address: "",
        refUtxo: refUtxosInfo[verifyProofPolicyId],
      },
      hostStateStt: {
        title: plan.hostState.title,
        script: hostStateStt.validator.script,
        scriptHash: hostStateStt.scriptHash,
        address: hostStateStt.address,
        refUtxo: refUtxosInfo[hostStateStt.scriptHash],
      },
      mintClientStt: {
        title: plan.mintClient.title,
        script: mintClientSttValidator.script,
        scriptHash: mintClientSttPolicyId,
        address: "",
        refUtxo: refUtxosInfo[mintClientSttPolicyId],
      },
      mintConnectionStt: {
        title: plan.mintConnection.title,
        script: mintConnectionSttValidator.script,
        scriptHash: mintConnectionSttPolicyId,
        address: "",
        refUtxo: refUtxosInfo[mintConnectionSttPolicyId],
      },
      mintChannelStt: {
        title: plan.mintChannel.title,
        script: mintChannelSttValidator.script,
        scriptHash: mintChannelSttPolicyId,
        address: "",
        refUtxo: refUtxosInfo[mintChannelSttPolicyId],
      },
    },
    hostStateNFT: {
      policyId: hostStateNFT.policy_id,
      name: hostStateNFT.name,
      script: hostStateNFT.script,
    },
    traceRegistry: {
      address: traceRegistry.base.address,
      shardPolicyId: traceRegistry.shardPolicyId,
      directory: {
        policyId: traceRegistry.directory.policy_id,
        name: traceRegistry.directory.name,
      },
    },
    modules: {
      transfer: {
        identifier: transferModuleIdentifier,
        address: spendTransferModule.address,
      },
      mock: {
        identifier: mockModuleIdentifier,
        address: spendMockModule.address,
      },
      icq: {
        identifier: icqModuleIdentifier,
        address: spendIcqModule.address,
      },
    },
    tokens: {
      mock: mockTokenPolicyId + mockTokenName,
    },
  };

  return deploymentInfo;
};

const REFERENCE_UTXO_TX_OVERHEAD_BYTES = 4_000;
const REFERENCE_UTXO_OUTPUT_OVERHEAD_BYTES = 200;
const REFERENCE_UTXO_SAFE_TX_HEADROOM_BYTES = 1_000;
const REFERENCE_UTXO_SINGLE_TX_HEADROOM_BYTES = 750;
const REFERENCE_UTXO_DEDICATED_FUNDING_MARGIN_BYTES = 1_500;
const REFERENCE_UTXO_ADOPTION_TIMEOUT_MS = 60_000;
// Wallet reservation policy. Lucid also enforces the live fee percentage.
const DEPLOYMENT_COLLATERAL_LOVELACE = 5_000_000n;

type ReferenceValidatorBatch = {
  validators: Script[];
  startIndex: number;
};

type ReferenceUtxoMap = Record<string, UTxO>;

type BootstrapReferenceScripts = {
  governanceAuthority: UTxO;
  governanceRewardAddress: string;
  implementationRegistry?: UTxO;
  hostStateStt: UTxO;
  mintIdentifier: UTxO;
  mintPort: UTxO;
};

const filterReservedWalletUtxos = (
  utxos: UTxO[],
  reservedRefs: Set<string>,
): UTxO[] =>
  reservedRefs.size === 0
    ? utxos
    : utxos.filter((utxo) => !reservedRefs.has(utxoRefKey(utxo)));

export const selectDeploymentCollateralHoldback = (
  utxos: UTxO[],
  maxInputs: number,
): UTxO[] => {
  const candidateGroups = [
    sortUtxosByLovelaceAsc(utxos.filter(isAdaOnlyUtxo)),
    sortUtxosByLovelaceAsc(utxos),
  ];

  for (const candidates of candidateGroups) {
    // Holding the largest output can strand nearly the entire deployment
    // balance after the nonce split. Reserve the smallest sufficient output;
    // keep the descending order below for the bounded multi-input fallback.
    const singleCollateral = sortUtxosByLovelaceAsc(candidates).find((utxo) =>
      utxoLovelace(utxo) >= DEPLOYMENT_COLLATERAL_LOVELACE
    );
    if (singleCollateral) {
      return [singleCollateral];
    }

    const selected: UTxO[] = [];
    let selectedLovelace = 0n;
    for (const utxo of [...candidates].reverse()) {
      selected.push(utxo);
      selectedLovelace += utxoLovelace(utxo);
      if (selectedLovelace >= DEPLOYMENT_COLLATERAL_LOVELACE) {
        return selected;
      }
      if (selected.length >= maxInputs) {
        break;
      }
    }
  }

  return [];
};

const selectDeploymentNonceUtxos = (
  utxos: UTxO[],
  count: number,
  collateralHoldbackRefs = new Set<string>(),
): UTxO[] => {
  const nonceCandidates = sortUtxosByLovelaceAsc(
    utxos.filter((utxo) =>
      !collateralHoldbackRefs.has(utxoRefKey(utxo)) &&
      isAdaOnlyUtxo(utxo) &&
      utxoLovelace(utxo) >= DEPLOYMENT_NONCE_SPLIT_AMOUNT
    ),
  );

  return nonceCandidates.slice(0, count);
};

const requireReferenceUtxo = (
  refUtxos: ReferenceUtxoMap,
  scriptHash: string,
  label: string,
): UTxO => {
  const refUtxo = refUtxos[scriptHash];
  if (!refUtxo) {
    throw new Error(`Missing ${label} reference UTxO for ${scriptHash}`);
  }
  return refUtxo;
};

const estimateReferenceValidatorSize = (validator: Script): number =>
  validator.script.length / 2 + REFERENCE_UTXO_OUTPUT_OVERHEAD_BYTES;

const validatorReportHash = (validator: Script): string => {
  try {
    return validatorToScriptHash(validator);
  } catch {
    return "<unavailable>";
  }
};

const referenceTxSafeMaxSize = (maxTxSize: number): number =>
  Math.max(1, maxTxSize - REFERENCE_UTXO_SAFE_TX_HEADROOM_BYTES);

const referenceTxPayloadBudget = (maxTxSize: number): number =>
  Math.max(
    1,
    referenceTxSafeMaxSize(maxTxSize) - REFERENCE_UTXO_TX_OVERHEAD_BYTES,
  );

const referenceSingleValidatorBudget = (maxTxSize: number): number =>
  Math.max(1, maxTxSize - REFERENCE_UTXO_SINGLE_TX_HEADROOM_BYTES);

export const shouldUseDedicatedReferenceFunding = (
  validators: Script[],
  maxTxSize: number,
): boolean =>
  validators.length === 1 &&
  estimateReferenceValidatorSize(validators[0]) >
    maxTxSize - REFERENCE_UTXO_DEDICATED_FUNDING_MARGIN_BYTES;

export const buildReferenceValidatorBatches = (
  validators: Script[],
  maxTxSize: number,
): ReferenceValidatorBatch[] => {
  const batches: ReferenceValidatorBatch[] = [];
  // Keep a small fixed overhead aside so we batch optimistically up front
  // without relying on the full Lucid builder for every split decision.
  const payloadBudget = referenceTxPayloadBudget(maxTxSize);

  let currentBatch: Script[] = [];
  let currentBatchBytes = 0;
  let currentStartIndex = 0;

  validators.forEach((validator, index) => {
    const estimatedValidatorBytes = estimateReferenceValidatorSize(validator);
    const wouldOverflow = currentBatch.length > 0 &&
      currentBatchBytes + estimatedValidatorBytes > payloadBudget;

    if (wouldOverflow) {
      batches.push({
        validators: currentBatch,
        startIndex: currentStartIndex,
      });
      currentBatch = [validator];
      currentBatchBytes = estimatedValidatorBytes;
      currentStartIndex = index;
      return;
    }

    if (currentBatch.length === 0) {
      currentStartIndex = index;
    }

    currentBatch.push(validator);
    currentBatchBytes += estimatedValidatorBytes;
  });

  if (currentBatch.length > 0) {
    batches.push({
      validators: currentBatch,
      startIndex: currentStartIndex,
    });
  }

  return batches;
};

export type ReferenceValidatorSizeReportEntry = {
  index: number;
  scriptHash: string;
  scriptBytes: number;
  estimatedReferenceOutputBytes: number;
  exceedsEstimatedSingleTxBudget: boolean;
  intrinsicallyOversized: boolean;
};

export const buildReferenceValidatorSizeReport = (
  validators: Script[],
  maxTxSize: number,
): ReferenceValidatorSizeReportEntry[] => {
  const singleValidatorBudget = referenceSingleValidatorBudget(maxTxSize);
  return validators
    .map((validator, index) => {
      const scriptBytes = validator.script.length / 2;
      const estimatedReferenceOutputBytes = estimateReferenceValidatorSize(
        validator,
      );
      return {
        index,
        scriptHash: validatorReportHash(validator),
        scriptBytes,
        estimatedReferenceOutputBytes,
        exceedsEstimatedSingleTxBudget:
          estimatedReferenceOutputBytes > singleValidatorBudget,
        intrinsicallyOversized: scriptBytes >= maxTxSize,
      };
    })
    .sort((left, right) =>
      right.estimatedReferenceOutputBytes - left.estimatedReferenceOutputBytes
    );
};

const logReferenceValidatorSizeReport = (
  validators: Script[],
  maxTxSize: number,
) => {
  const report = buildReferenceValidatorSizeReport(validators, maxTxSize);
  const safeMaxTxSize = referenceTxSafeMaxSize(maxTxSize);
  const payloadBudget = referenceTxPayloadBudget(maxTxSize);
  const singleValidatorBudget = referenceSingleValidatorBudget(maxTxSize);

  console.log(
    "Reference validator size preflight:",
    `${validators.length} validators,`,
    `maxTxSize=${maxTxSize},`,
    `safeTxBudget=${safeMaxTxSize},`,
    `estimatedBatchPayloadBudget=${payloadBudget},`,
    `estimatedSingleValidatorBudget=${singleValidatorBudget}`,
  );
  for (const entry of report) {
    console.log(
      `  #${entry.index + 1}`,
      entry.scriptHash,
      `script=${entry.scriptBytes}`,
      `estimatedRefOutput=${entry.estimatedReferenceOutputBytes}`,
      entry.intrinsicallyOversized
        ? "INTRINSICALLY OVERSIZED"
        : entry.exceedsEstimatedSingleTxBudget
        ? "NEAR LIMIT: exact signed size required"
        : "",
    );
  }
};

export const assertReferenceValidatorsFit = (
  validators: Script[],
  maxTxSize: number,
) => {
  const report = buildReferenceValidatorSizeReport(validators, maxTxSize);
  const oversized = report.filter((entry) => entry.intrinsicallyOversized);
  if (oversized.length === 0) {
    const nearLimit = report.filter((entry) =>
      entry.exceedsEstimatedSingleTxBudget
    );
    if (nearLimit.length > 0) {
      // These are batching estimates, not measured signed transaction sizes.
      // Near-limit single scripts use dedicated funding; the exact signed-size
      // guard below remains mandatory before any reference transaction submits.
      console.warn(
        `Reference preflight: ${nearLimit.length} validator(s) exceed the conservative single-reference estimate; proceeding with dedicated single-script funding and exact signed-size validation against maxTxSize ${maxTxSize}.`,
      );
    }
    return;
  }

  const details = oversized
    .map((entry) =>
      `#${
        entry.index + 1
      } ${entry.scriptHash}: script=${entry.scriptBytes} bytes, estimated reference output=${entry.estimatedReferenceOutputBytes} bytes`
    )
    .join("\n");
  throw new Error(
    `Reference script deployment preflight failed: ${oversized.length} validator(s) have script bytes alone at or above maxTxSize ${maxTxSize}.\n${details}\nBuild production validators with silent traces or split/refactor the oversized validator before deployment.`,
  );
};

export const assertSignedReferenceTransactionFits = (
  signedBytes: number,
  maxTxSize: number,
  batchLabel: string,
  validators: Script[],
) => {
  if (signedBytes > maxTxSize) {
    const hashes = validators.map(validatorToScriptHash).join(", ");
    throw new Error(
      `Reference batch ${batchLabel} completed at ${signedBytes} bytes, above maxTxSize ${maxTxSize}. Validators: ${hashes}`,
    );
  }
};

const assertDeploymentReferenceValidatorsFit = (
  lucid: LucidEvolution,
  validators: Script[],
  label: string,
) => {
  const maxTxSize = requireMaxTxSize(lucid.config().protocolParameters);
  try {
    assertReferenceValidatorsFit(validators, maxTxSize);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${label}: ${detail}`);
  }
};

const isLikelyReferenceBatchTooLarge = (error: unknown) => {
  const errorMessage = error instanceof Error ? error.message : String(error);
  const normalizedMessage = errorMessage.toLowerCase();

  return [
    "max transaction size",
    "maximum transaction size",
    "transaction too large",
    "max tx size",
    "tx too large",
    "maximum value size exceeded",
    "maximum transaction size exceeded",
  ].some((pattern) => normalizedMessage.includes(pattern));
};

// Mirror Aiken's canonical CBOR byte-key order so HostState maps serialize identically off-chain.
const compareCanonicalBytes = (leftHex: string, rightHex: string): number => {
  const left = hexToBytes(leftHex);
  const right = hexToBytes(rightHex);
  if (left.length !== right.length) {
    return left.length - right.length;
  }
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      return left[index] - right[index];
    }
  }
  return 0;
};

export const sortPortRegistrations = (
  registrations: Map<string, ModuleRegistration>,
) =>
  new Map(
    [...registrations.entries()].sort(([left], [right]) =>
      compareCanonicalBytes(left, right)
    ),
  );

async function mintMockToken(lucid: LucidEvolution, planned: PlannedValidator) {
  // load mint mock token validator
  const mintMockTokenValidator = planned.script;
  const mintMockTokenPolicyId = planned.hash;

  const tokenName = fromText("mock");

  const tokenUnit = mintMockTokenPolicyId + tokenName;

  const walletAddress = await lucid.wallet().address();

  await submitTx(
    () =>
      buildMockTokenMintTx(
        lucid,
        mintMockTokenValidator,
        tokenUnit,
        walletAddress,
      ),
    lucid,
    "Mint mock token",
  );

  return [mintMockTokenPolicyId, tokenName];
}

/**
 * Publish reference scripts with one funding transaction and one transaction per
 * batch, all submitted together. The funding transaction pays one wallet output
 * per batch; each batch spends only its own funding output, so the batches share
 * no input and chain only on the funding transaction. They are adopted in one or
 * a few blocks instead of one block per batch.
 */
export async function createReferenceUtxos(
  lucid: LucidEvolution,
  referenceAddress: string,
  referredValidators: Script[],
  reservedWalletRefs = new Set<string>(),
): Promise<ReferenceUtxoMap> {
  try {
    console.log("Create reference utxos starting ...");

    const walletAddress = await lucid.wallet().address();

    const maxTxSize = requireMaxTxSize(lucid.config().protocolParameters);
    const publicationFee = referencePublicationFee(
      lucid.config().protocolParameters,
    );
    // Lucid sizes change using a base address even for enterprise wallets.
    // Use the same address shape for this estimate only.
    const { paymentCredential, type } = getAddressDetails(walletAddress);
    const changeAddress = type === "Enterprise" && paymentCredential
      ? credentialToAddress(
        lucid.config().network!,
        paymentCredential,
        paymentCredential,
      )
      : walletAddress;
    const change = await lucid.newTx().pay.ToAddress(changeAddress, {
      lovelace: 1n,
    }).config();
    const changeReserve = change.totalOutputAssets.lovelace;
    logReferenceValidatorSizeReport(referredValidators, maxTxSize);
    assertReferenceValidatorsFit(referredValidators, maxTxSize);

    let pendingBatches = buildReferenceValidatorBatches(
      referredValidators,
      maxTxSize,
    );
    const safeMaxTxSize = referenceTxSafeMaxSize(maxTxSize);

    console.log(
      "Submitting",
      pendingBatches.length,
      "reference transactions for",
      referredValidators.length,
      "validators ...",
    );

    const result: ReferenceUtxoMap = {};
    const batchLabel = (batch: ReferenceValidatorBatch) =>
      `${batch.startIndex + 1}-${batch.startIndex + batch.validators.length}`;
    const splitBatch = (
      batch: ReferenceValidatorBatch,
    ): ReferenceValidatorBatch[] => {
      const midpoint = Math.ceil(batch.validators.length / 2);
      return [
        {
          validators: batch.validators.slice(0, midpoint),
          startIndex: batch.startIndex,
        },
        {
          validators: batch.validators.slice(midpoint),
          startIndex: batch.startIndex + midpoint,
        },
      ];
    };

    while (pendingBatches.length > 0) {
      const batches = pendingBatches;
      pendingBatches = [];

      // Clear Lucid's override before querying the provider so the funding
      // transaction selects from live wallet state, excluding reserved nonces
      // and collateral.
      lucid.clearUTxOOverride();
      const spendableWalletUtxos = filterReservedWalletUtxos(
        await getLiveWalletUtxos(lucid),
        reservedWalletRefs,
      );
      lucid.overrideUTxOs(spendableWalletUtxos);

      const fundingPlan: Array<{
        batch: ReferenceValidatorBatch;
        leftoverAsFee: boolean;
        lovelace: bigint;
      }> = [];
      for (const batch of batches) {
        const leftoverAsFee = shouldUseDedicatedReferenceFunding(
          batch.validators,
          maxTxSize,
        );
        const outputLovelace = (await buildReferenceBatchTx(
          lucid,
          referenceAddress,
          batch.validators,
        ).config()).totalOutputAssets.lovelace ?? 0n;
        fundingPlan.push({
          batch,
          leftoverAsFee,
          lovelace: outputLovelace + publicationFee +
            (leftoverAsFee ? 0n : changeReserve),
        });
      }

      const fundingLabel = `${batches[0].startIndex + 1}-${
        batches.at(-1)!.startIndex + batches.at(-1)!.validators.length
      }`;
      const fundingTx = await completeAndSignTx(
        () =>
          buildReferenceFundingTx(
            lucid,
            walletAddress,
            fundingPlan.map(({ lovelace }) => lovelace),
          ),
        lucid,
        `Prepare reference funding ${fundingLabel}`,
        false,
      );
      const fundingOutputs = signedTxOutputs(fundingTx.signedTx);
      fundingPlan.forEach(({ lovelace }, index) => {
        const output = fundingOutputs[index];
        if (
          output?.address !== walletAddress ||
          !isAdaOnlyUtxo(output) ||
          utxoLovelace(output) !== lovelace
        ) {
          throw new Error(
            `Reference funding output ${index} does not pay ${lovelace} lovelace to the wallet.`,
          );
        }
      });
      // The wallet signs only inputs it can see, and the funding outputs are
      // not on chain yet. Coin selection is still pinned per batch below.
      lucid.overrideUTxOs([
        ...spendableWalletUtxos,
        ...fundingOutputs.slice(0, fundingPlan.length),
      ]);

      const signedBatches: Array<{
        batch: ReferenceValidatorBatch;
        signed: SignedDeploymentTx;
        outputs: UTxO[];
      }> = [];
      for (const [index, { batch, leftoverAsFee }] of fundingPlan.entries()) {
        const label = batchLabel(batch);
        console.log(
          "Preparing reference batch for validators",
          label,
          `(${batch.validators.length} validators) ...`,
        );
        let completed:
          | Pick<
            Awaited<ReturnType<typeof completeReferenceBatchTx>>,
            "signedTx" | "outputs"
          >
          | undefined;
        try {
          const saved = await deploymentJournal(lucid)?.savedTransaction(
            `Reference validators ${label}`,
            lucid,
          );
          completed = saved
            ? { signedTx: saved, outputs: signedTxOutputs(saved) }
            : await completeReferenceBatchTx(
              lucid,
              referenceAddress,
              batch.validators,
              { utxo: fundingOutputs[index], leftoverAsFee },
            );
        } catch (error) {
          if (
            batch.validators.length > 1 &&
            isLikelyReferenceBatchTooLarge(error)
          ) {
            // The coarse size estimate can still under-shoot once fees/change are
            // fully materialized, so split and retry instead of failing the whole deploy.
            console.warn(
              `Reference batch ${label} exceeded the transaction size budget; splitting it for the next funding round.`,
            );
            pendingBatches.push(...splitBatch(batch));
            continue;
          }
          throw error;
        }
        const signedBytes = completed.signedTx.toCBOR().length / 2;
        if (batch.validators.length > 1 && signedBytes > safeMaxTxSize) {
          console.warn(
            `Reference batch ${label} completed at ${signedBytes} bytes, above safe budget ${safeMaxTxSize}; splitting it for the next funding round.`,
          );
          pendingBatches.push(...splitBatch(batch));
          continue;
        }
        assertSignedReferenceTransactionFits(
          signedBytes,
          maxTxSize,
          label,
          batch.validators,
        );
        await deploymentJournal(lucid)?.saveTransaction(
          `Reference validators ${label}`,
          completed.signedTx,
        );
        signedBatches.push({
          batch,
          outputs: completed.outputs,
          signed: {
            txName: `Reference validators ${label}`,
            txHash: completed.signedTx.toHash(),
            signedTx: completed.signedTx,
            signedTxBytes: signedBytes,
          },
        });
      }

      // A split batch leaves its funding output in the wallet for a later round.
      await submitTxBatch(
        lucid,
        [fundingTx, ...signedBatches.map(({ signed }) => signed)],
        { adoptionTimeoutMs: REFERENCE_UTXO_ADOPTION_TIMEOUT_MS },
      );

      for (const { batch, signed, outputs } of signedBatches) {
        console.log(
          "Submitted reference batch",
          `${batchLabel(batch)}:`,
          signed.txHash,
        );
        const adoptionDeadline = Date.now() +
          REFERENCE_UTXO_ADOPTION_TIMEOUT_MS;
        let observed: UTxO[];
        while (true) {
          observed = (await lucid.utxosAt(referenceAddress)).filter((utxo) =>
            utxo.txHash === signed.txHash
          );
          if (
            batch.validators.every((validator) =>
              observed.some((utxo) =>
                utxo.scriptRef &&
                validatorToScriptHash(utxo.scriptRef) ===
                  validatorToScriptHash(validator)
              )
            )
          ) break;
          if (Date.now() >= adoptionDeadline) {
            throw new Error(
              `Timed out waiting for canonical reference outputs ${signed.txHash}`,
            );
          }
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
        const publications = verifyReferencePublications(
          signed.txHash,
          referenceAddress,
          batch.validators,
          outputs,
          observed,
        );
        for (const output of publications) {
          if (!output.scriptRef) {
            continue;
          }
          result[validatorToScriptHash(output.scriptRef)] = output;
        }
      }
    }

    return result;
  } catch (error) {
    console.error("createReferenceUtxos ERR: ", error);
    throw error;
  }
}

const deployTransferModule = async (
  lucid: LucidEvolution,
  hostStateStt: {
    validator: SpendingValidator;
    scriptHash: ScriptHash;
    address: string;
  },
  hostStateTree: DeploymentIbcTree,
  mintPortValidator: MintingPolicy,
  mintIdentifierValidator: MintingPolicy,
  portIdText: string,
  hostStateNFT: AuthToken,
  nonceUtxo: UTxO,
  bootstrapReferenceScripts: BootstrapReferenceScripts,
  plan: DeploymentPlan,
) => {
  console.log("Create Transfer Module");

  // generate identifier token
  const outputReference = buildOutputReference(nonceUtxo);
  const mintIdentifierPolicyId = validatorToScriptHash(mintIdentifierValidator);
  const identifierTokenName = await generateIdentifierTokenName(
    outputReference,
  );
  const identifierToken: AuthToken = {
    policy_id: mintIdentifierPolicyId,
    name: identifierTokenName,
  };
  const identifierTokenUnit = mintIdentifierPolicyId + identifierTokenName;
  const voucherMetadataValidator = plan.voucherMetadata.script;
  const voucherMetadataScriptHash = plan.voucherMetadata.hash;
  const voucherMetadataAddress = plan.voucherMetadata.address;
  const mintVoucherValidator = plan.mintVoucher.script;
  const mintVoucherPolicyId = plan.mintVoucher.hash;

  // NOTE: IBC port identifiers are part of on-chain commitment paths and are exchanged
  // over IBC. For the transfer module we use the canonical Cosmos port ID so Hermes can
  // operate without any Cardano-specific port mapping.
  const portId = fromText(portIdText);
  const mintPortPolicyId = validatorToScriptHash(mintPortValidator);
  const portTokenName = generatePortTokenName(portId);
  const portTokenUnit = mintPortPolicyId + portTokenName;
  const portToken: AuthToken = {
    policy_id: mintPortPolicyId,
    name: portTokenName,
  };

  const mintTransferEscrowShardValidator = plan.mintTransferEscrowShard.script;
  const mintTransferEscrowShardPolicyId = plan.mintTransferEscrowShard.hash;
  const spendTransferModuleValidator = plan.spendTransferModule.script;
  const spendTransferModuleScriptHash = plan.spendTransferModule.hash;
  const spendTransferModuleAddress = plan.spendTransferModule.address;

  const hostStateUnit = hostStateNFT.policy_id + hostStateNFT.name;
  const journal = deploymentJournal(lucid);
  const hostStateUtxo = journal
    ? await journal.value("input-host", () => lucid.utxoByUnit(hostStateUnit))
    : await lucid.utxoByUnit(hostStateUnit);
  const currentHostStateDatum = Data.from(hostStateUtxo.datum!, HostStateDatum);
  const registration: ModuleRegistration = {
    module_script_hash: spendTransferModuleScriptHash,
    port_token: portToken,
    module_token: identifierToken,
  };
  const hostStateUpdate = await buildBindPortHostStateUpdate(
    currentHostStateDatum,
    portIdText,
    registration,
    hostStateTree,
  );

  const mintPortRedeemer: MintPortRedeemer = {
    spend_module_script_hash: spendTransferModuleScriptHash,
    port_id: portId,
  };
  assertDeploymentReferenceValidatorsFit(
    lucid,
    [
      mintVoucherValidator,
      mintTransferEscrowShardValidator,
      spendTransferModuleValidator,
    ],
    "transfer module validator preflight",
  );

  const buildMintTransferModuleTx = () =>
    lucid
      .newTx()
      .readFrom([
        ...(bootstrapReferenceScripts.implementationRegistry
          ? [bootstrapReferenceScripts.implementationRegistry]
          : []),
        bootstrapReferenceScripts.hostStateStt,
        bootstrapReferenceScripts.mintPort,
        bootstrapReferenceScripts.mintIdentifier,
        bootstrapReferenceScripts.governanceAuthority,
      ])
      .withdraw(
        bootstrapReferenceScripts.governanceRewardAddress,
        0n,
        Data.to(new Constr(1, [])),
      )
      .collectFrom([nonceUtxo], Data.void())
      .collectFrom(
        [hostStateUtxo],
        // Match the registration CBOR committed by buildBindPortHostStateUpdate.
        Data.to(hostStateUpdate.redeemer, HostStateRedeemer),
      )
      .mintAssets(
        {
          [portTokenUnit]: 1n,
        },
        Data.to(mintPortRedeemer, MintPortRedeemer, { canonical: true }),
      )
      .mintAssets(
        {
          [identifierTokenUnit]: 1n,
        },
        // Match the nonce CBOR hashed by generateIdentifierTokenName.
        Data.to(outputReference, OutputReference),
      )
      .pay.ToContract(
        hostStateStt.address,
        {
          kind: "inline",
          value: Data.to(hostStateUpdate.datum, HostStateDatum, {
            canonical: true,
          }),
        },
        hostStateUtxo.assets,
      )
      .pay.ToContract(
        spendTransferModuleAddress,
        {
          kind: "inline",
          value: Data.to(
            {
              escrow_shard_registry_root: "00".repeat(32),
              outstanding_voucher_obligation: 0n,
            },
            TransferModuleDatum,
            { canonical: true },
          ),
        },
        {
          [identifierTokenUnit]: 1n,
          [portTokenUnit]: 1n,
        },
      )
      .addSignerKey(currentHostStateDatum.deployer);

  await submitTx(buildMintTransferModuleTx, lucid, "Mint Transfer Module");
  hostStateUpdate.commit();

  return {
    identifierTokenUnit,
    mintVoucher: {
      validator: mintVoucherValidator,
      policyId: mintVoucherPolicyId,
    },
    mintTransferEscrowShard: {
      validator: mintTransferEscrowShardValidator,
      policyId: mintTransferEscrowShardPolicyId,
    },
    voucherMetadata: {
      validator: voucherMetadataValidator,
      scriptHash: voucherMetadataScriptHash,
      address: voucherMetadataAddress,
    },
    spendTransferModule: {
      validator: spendTransferModuleValidator,
      scriptHash: spendTransferModuleScriptHash,
      address: spendTransferModuleAddress,
    },
  };
};

const deployGenericModule = async (
  lucid: LucidEvolution,
  hostStateStt: {
    validator: SpendingValidator;
    scriptHash: ScriptHash;
    address: string;
  },
  hostStateTree: DeploymentIbcTree,
  mintPortValidator: MintingPolicy,
  mintIdentifierValidator: MintingPolicy,
  portIdText: string,
  hostStateNFT: AuthToken,
  nonceUtxo: UTxO,
  bootstrapReferenceScripts: BootstrapReferenceScripts,
  planned: PlannedValidator,
) => {
  console.log("Create Generic Module", portIdText);

  const outputReference = buildOutputReference(nonceUtxo);
  const mintIdentifierPolicyId = validatorToScriptHash(mintIdentifierValidator);
  const identifierTokenName = await generateIdentifierTokenName(
    outputReference,
  );
  const identifierToken: AuthToken = {
    policy_id: mintIdentifierPolicyId,
    name: identifierTokenName,
  };
  const identifierTokenUnit = mintIdentifierPolicyId + identifierTokenName;

  const portId = fromText(portIdText);
  const mintPortPolicyId = validatorToScriptHash(mintPortValidator);
  const portTokenName = generatePortTokenName(portId);
  const portTokenUnit = mintPortPolicyId + portTokenName;
  const portToken: AuthToken = {
    policy_id: mintPortPolicyId,
    name: portTokenName,
  };

  const spendModuleValidator = planned.script;
  const spendModuleScriptHash = planned.hash;
  const spendModuleAddress = planned.address;

  const hostStateUnit = hostStateNFT.policy_id + hostStateNFT.name;
  const journal = deploymentJournal(lucid);
  const hostStateUtxo = journal
    ? await journal.value("input-host", () => lucid.utxoByUnit(hostStateUnit))
    : await lucid.utxoByUnit(hostStateUnit);
  const currentHostStateDatum = Data.from(hostStateUtxo.datum!, HostStateDatum);
  const registration: ModuleRegistration = {
    module_script_hash: spendModuleScriptHash,
    port_token: portToken,
    module_token: identifierToken,
  };
  const hostStateUpdate = await buildBindPortHostStateUpdate(
    currentHostStateDatum,
    portIdText,
    registration,
    hostStateTree,
  );

  const mintPortRedeemer: MintPortRedeemer = {
    spend_module_script_hash: spendModuleScriptHash,
    port_id: portId,
  };
  assertDeploymentReferenceValidatorsFit(
    lucid,
    [spendModuleValidator],
    `${portIdText} module validator preflight`,
  );

  const buildMintGenericModuleTx = () =>
    lucid
      .newTx()
      .readFrom([
        ...(bootstrapReferenceScripts.implementationRegistry
          ? [bootstrapReferenceScripts.implementationRegistry]
          : []),
        bootstrapReferenceScripts.hostStateStt,
        bootstrapReferenceScripts.mintPort,
        bootstrapReferenceScripts.mintIdentifier,
        bootstrapReferenceScripts.governanceAuthority,
      ])
      .withdraw(
        bootstrapReferenceScripts.governanceRewardAddress,
        0n,
        Data.to(new Constr(1, [])),
      )
      .collectFrom([nonceUtxo], Data.void())
      .collectFrom(
        [hostStateUtxo],
        Data.to(hostStateUpdate.redeemer, HostStateRedeemer),
      )
      .mintAssets(
        {
          [portTokenUnit]: 1n,
        },
        Data.to(mintPortRedeemer, MintPortRedeemer, { canonical: true }),
      )
      .mintAssets(
        {
          [identifierTokenUnit]: 1n,
        },
        Data.to(outputReference, OutputReference),
      )
      .pay.ToContract(
        hostStateStt.address,
        {
          kind: "inline",
          value: Data.to(hostStateUpdate.datum, HostStateDatum, {
            canonical: true,
          }),
        },
        hostStateUtxo.assets,
      )
      .pay.ToAddress(
        spendModuleAddress,
        {
          [identifierTokenUnit]: 1n,
          [portTokenUnit]: 1n,
        },
      )
      .addSignerKey(currentHostStateDatum.deployer);

  await submitTx(buildMintGenericModuleTx, lucid, `Mint ${portIdText} Module`);
  hostStateUpdate.commit();

  return {
    identifierTokenUnit,
    spendModule: {
      validator: spendModuleValidator,
      scriptHash: spendModuleScriptHash,
      address: spendModuleAddress,
      portId,
      portToken,
      identifierToken,
    },
  };
};

export const deployTraceRegistry = async (
  lucid: LucidEvolution,
  mintIdentifierValidator: MintingPolicy,
  directoryAuthToken: AuthToken,
  nonceUtxos: UTxO[],
  planned: PlannedValidator,
) => {
  console.log("Create Trace Registry");

  // Shards are keyed by the first four bits of the voucher hash. That keeps append
  // contention bounded instead of forcing every new voucher trace through one UTxO.
  // The registry is deployed alongside the bridge so voucher mint paths have the
  // canonical on-chain reverse-lookup state available immediately.
  const shardPolicyId = validatorToScriptHash(mintIdentifierValidator);
  if (directoryAuthToken.policy_id !== shardPolicyId) {
    throw new Error(
      "Trace registry directory auth token policy does not match the shard policy.",
    );
  }
  const directoryNonce = nonceUtxos[TRACE_REGISTRY_SHARD_COUNT];
  if (!directoryNonce) {
    throw new Error(
      "Missing reserved nonce UTxO for trace registry directory.",
    );
  }
  const validator = planned.script;
  const scriptHash = planned.hash;
  const address = planned.address;
  assertDeploymentReferenceValidatorsFit(
    lucid,
    [validator],
    "trace registry validator preflight",
  );

  const shards: Array<{ index: bigint; token: AuthToken }> = [];
  const threadMints: Array<{ txName: string; thread: IdentifierThreadMint }> =
    [];
  for (
    let shardIndex = 0;
    shardIndex < TRACE_REGISTRY_SHARD_COUNT;
    shardIndex++
  ) {
    const shardNonce = nonceUtxos[shardIndex];
    if (!shardNonce) {
      throw new Error(
        `Missing reserved nonce UTxO for trace registry shard ${shardIndex.toString()}.`,
      );
    }
    const { token, thread } = await prepareTraceRegistryShard(
      mintIdentifierValidator,
      address,
      BigInt(shardIndex),
      shardNonce,
    );
    shards.push({
      index: BigInt(shardIndex),
      token,
    });
    threadMints.push({
      txName: `Mint Trace Registry Shard ${shardIndex.toString()}`,
      thread,
    });
  }
  const { token: directory, thread: directoryThread } =
    await prepareTraceRegistryDirectory(
      mintIdentifierValidator,
      address,
      shards,
      directoryNonce,
      directoryAuthToken,
    );
  threadMints.push({
    txName: "Mint Trace Registry Directory",
    thread: directoryThread,
  });

  // Every shard and the directory spend only their own reserved nonce, and the
  // directory needs only the shard token names, which are known offchain. None
  // of these transactions depends on another, so they are adopted together.
  const signedThreadMints: SignedDeploymentTx[] = [];
  for (const { txName, thread } of threadMints) {
    signedThreadMints.push(
      await completeAndSignTx(
        () => buildIdentifierThreadMintTx(lucid, thread),
        lucid,
        txName,
        true,
        { localUPLCEval: false, ...IDENTIFIER_THREAD_COMPLETE_OPTIONS },
      ),
    );
  }
  await submitTxBatch(lucid, signedThreadMints);

  return {
    shardPolicyId,
    base: {
      validator,
      scriptHash,
      address,
    },
    shards,
    directory,
  };
};

const prepareTraceRegistryShard = async (
  mintIdentifierValidator: MintingPolicy,
  traceRegistryAddress: string,
  shardIndex: bigint,
  nonceUtxo: UTxO,
): Promise<{ token: AuthToken; thread: IdentifierThreadMint }> => {
  const outputReference = buildOutputReference(nonceUtxo);
  const shardPolicyId = validatorToScriptHash(mintIdentifierValidator);
  const shardTokenName = await generateIdentifierTokenName(outputReference);
  const shardTokenUnit = shardPolicyId + shardTokenName;

  const emptyShardDatum: TraceRegistryShardDatum = {
    bucket_index: shardIndex,
    entries: [],
  };
  const encodedShardDatum = encodeRawDatum(
    new Constr(0, [
      new Constr(0, [
        emptyShardDatum.bucket_index,
        [],
      ]),
    ]),
  );

  // Each shard starts as its own append-only thread UTxO with a unique shard NFT
  // and an empty entry list. Later mint transactions spend exactly one shard when
  // they need to record a first-seen voucher trace.
  return {
    token: {
      policy_id: shardPolicyId,
      name: shardTokenName,
    },
    thread: {
      nonceUtxo,
      mintingPolicy: mintIdentifierValidator,
      tokenUnit: shardTokenUnit,
      encodedRedeemer: Data.to(outputReference, OutputReference),
      address: traceRegistryAddress,
      encodedDatum: encodedShardDatum,
    },
  };
};

const prepareTraceRegistryDirectory = async (
  mintIdentifierValidator: MintingPolicy,
  traceRegistryAddress: string,
  shards: Array<{ index: bigint; token: AuthToken }>,
  nonceUtxo: UTxO,
  directoryAuthToken: AuthToken,
): Promise<{ token: AuthToken; thread: IdentifierThreadMint }> => {
  const outputReference = buildOutputReference(nonceUtxo);
  const shardPolicyId = validatorToScriptHash(mintIdentifierValidator);
  const expectedDirectoryTokenName = await generateIdentifierTokenName(
    outputReference,
  );
  if (expectedDirectoryTokenName !== directoryAuthToken.name) {
    throw new Error(
      "Trace registry directory auth token does not match the reserved nonce UTxO.",
    );
  }
  const directoryTokenUnit = shardPolicyId + directoryAuthToken.name;

  const directoryDatum: TraceRegistryDirectoryDatum = {
    buckets: shards.map((shard) => ({
      bucket_index: shard.index,
      active_shard_name: shard.token.name,
      archived_shard_names: [],
    })),
  };

  const encodedDirectoryDatum = encodeRawDatum(
    new Constr(1, [
      new Constr(0, [
        directoryDatum.buckets.map((bucket) =>
          new Constr(0, [
            bucket.bucket_index,
            bucket.active_shard_name,
            bucket.archived_shard_names,
          ])
        ),
      ]),
    ]),
  );

  return {
    token: {
      policy_id: shardPolicyId,
      name: directoryAuthToken.name,
    },
    thread: {
      nonceUtxo,
      mintingPolicy: mintIdentifierValidator,
      tokenUnit: directoryTokenUnit,
      encodedRedeemer: Data.to(outputReference, OutputReference),
      address: traceRegistryAddress,
      encodedDatum: encodedDirectoryDatum,
    },
  };
};

const deployHostState = async (
  lucid: LucidEvolution,
  nonceUtxo: UTxO,
  outputReference: OutputReference,
  mintHostStateNFTValidator: MintingPolicy,
  mintHostStateNFTPolicyId: string,
  planned: PlannedValidator,
  deployerPaymentKeyHash: string,
  packetPlan: DeploymentPlan,
) => {
  console.log("Deploy HostState (STT Architecture)");

  // Ensure we mint with the same UTxO reference used to parameterize the policy id.
  const expectedOutRef: OutputReference = {
    transaction_id: nonceUtxo.txHash,
    output_index: BigInt(nonceUtxo.outputIndex),
  };
  if (
    expectedOutRef.transaction_id !== outputReference.transaction_id ||
    expectedOutRef.output_index !== outputReference.output_index
  ) {
    throw new Error(
      "HostState nonce UTxO does not match policy parameter outref.",
    );
  }

  const hostStateSttValidator = planned.script;
  const hostStateSttScriptHash = planned.hash;
  const hostStateSttAddress = planned.address;

  const HOST_STATE_TOKEN_NAME = fromText("ibc_host_state");
  const hostStateNFTUnit = mintHostStateNFTPolicyId + HOST_STATE_TOKEN_NAME;

  // Create initial HostState datum
  // ibc_state_root initialized to empty tree root (32 bytes of 0x00)
  const EMPTY_TREE_ROOT =
    "0000000000000000000000000000000000000000000000000000000000000000";
  const currentTime = Date.now();

  const initHostStateDatum: HostStateDatum = {
    state: {
      version: 0n,
      ibc_state_root: EMPTY_TREE_ROOT,
      next_client_sequence: 0n,
      next_connection_sequence: 0n,
      next_channel_sequence: 0n,
      bound_port: [],
      last_update_time: BigInt(currentTime),
    },
    nft_policy: mintHostStateNFTPolicyId,
    deployer: deployerPaymentKeyHash,
    control: {
      port_registry: new Map(),
      shutdown: "Active",
      live_clients: 0n,
      live_connections: 0n,
      live_channels: 0n,
      last_heartbeat_time: 0n,
    },
  };

  // Create and send tx to mint NFT and create HostState UTXO
  const encodedRedeemer = Data.to("MintInitial", HostStateNftRedeemer, {
    canonical: true,
  });

  const encodedDatum = Data.to(initHostStateDatum, HostStateDatum, {
    canonical: true,
  });
  assertDeploymentReferenceValidatorsFit(
    lucid,
    [hostStateSttValidator],
    "host state validator preflight",
  );

  await submitTx(
    () =>
      buildHostStateBootstrapTx(lucid, {
        packetPlan,
        nonceUtxo,
        mintingPolicy: mintHostStateNFTValidator,
        hostStateNftUnit: hostStateNFTUnit,
        hostStateAddress: hostStateSttAddress,
        encodedDatum,
        encodedRedeemer,
      }),
    lucid,
    "MintHostStateNFT",
  );

  console.log("HostState NFT minted and HostState UTXO created");
  const mintedHost = await lucid.utxoByUnit(hostStateNFTUnit);

  return {
    hostStateMintOutput: {
      tx_hash: mintedHost.txHash,
      output_index: mintedHost.outputIndex,
    },
    hostStateStt: {
      validator: hostStateSttValidator,
      scriptHash: hostStateSttScriptHash,
      address: hostStateSttAddress,
    },
    hostStateNFT: {
      policy_id: mintHostStateNFTPolicyId,
      name: HOST_STATE_TOKEN_NAME,
      script: mintHostStateNFTValidator.script,
    },
  };
};
