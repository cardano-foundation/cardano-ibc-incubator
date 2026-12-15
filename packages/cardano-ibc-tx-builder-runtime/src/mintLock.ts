import {
  Constr,
  Data,
  getAddressDetails,
  type LucidEvolution,
  type OutRef,
  validatorToScriptHash,
} from "@lucid-evolution/lucid";
import {
  HostStateDatum,
  HostStateRedeemer,
  isShuttingDown,
  type ShutdownState,
} from "./hostState.ts";
import {
  type GovernanceAuthority,
  migrationReference,
  type MigrationRuntimeDeployment,
  registryGovernance,
} from "./migrationRuntime.ts";

export type MintLockAction =
  | "mint-lock"
  | "propose-mint-unlock"
  | "apply-mint-unlock";
type Deployment = MigrationRuntimeDeployment & {
  validators: { hostStateStt: { refUtxo: OutRef } };
};

export async function readMintLockState(
  lucid: LucidEvolution,
  deployment: Deployment,
) {
  const unit = deployment.hostStateNFT.policyId + deployment.hostStateNFT.name;
  const [reference, host] = await Promise.all([
    migrationReference(lucid, deployment, false, 0n),
    lucid.utxoByUnit(unit),
  ]);
  if (
    !host.datum ||
    host.address !== deployment.validators.hostStateStt.address ||
    host.assets[unit] !== 1n
  ) {
    throw new Error("Missing authenticated bridge HostState");
  }
  const datum = Data.from(host.datum, HostStateDatum);
  return { reference, host, datum, registry: registryGovernance(reference) };
}

export async function prepareMintLock(
  lucid: LucidEvolution,
  deployment: Deployment,
  authority: GovernanceAuthority | undefined,
  action: MintLockAction,
  signers: string[],
) {
  const { reference, host, datum, registry } = await readMintLockState(
    lucid,
    deployment,
  );
  if (!authority) {
    throw new Error(
      "The bridge manifest is missing its governance authority reference",
    );
  }
  if (
    getAddressDetails(authority.address).stakeCredential?.hash !==
      registry.authority
  ) {
    throw new Error(
      "Deployment governance authority does not match the bridge registry",
    );
  }
  if (action !== "mint-lock" && !registry.ready) {
    throw new Error("Governance requires a Ready registry");
  }
  if (
    action !== "apply-mint-unlock" &&
    registry.signers.filter((key) => signers.includes(key)).length <
      registry.quorum
  ) {
    throw new Error("Specify the governance quorum with --signers");
  }
  const mode = datum.control.shutdown;
  if (isShuttingDown(mode)) throw new Error("Shutdown is permanent");
  const now = Date.now();
  const validFrom = lucid.slotToUnixTime(lucid.unixTimeToSlot(now));
  const validTo = lucid.slotToUnixTime(lucid.unixTimeToSlot(now + 10 * 60_000));
  let shutdown: ShutdownState;
  let redeemer: HostStateRedeemer;
  switch (action) {
    case "mint-lock":
      if (mode === "MintLocked") throw new Error("MintLock is already active");
      shutdown = "MintLocked";
      redeemer = "EnableMintLock";
      break;
    case "propose-mint-unlock":
      if (mode === "Active") throw new Error("MintLock is not active");
      shutdown = {
        MintUnlockPending: {
          ready_at: BigInt(validTo) + registry.delay,
          registry_nonce: registry.nonce,
          emergency_epoch: registry.epoch,
        },
      };
      redeemer = "ProposeMintUnlock";
      break;
    case "apply-mint-unlock": {
      if (typeof mode !== "object") {
        throw new Error("No pending reopening vote");
      }
      const ticket = mode.MintUnlockPending;
      if (BigInt(validFrom) < ticket.ready_at) {
        throw new Error("The reopening delay has not elapsed");
      }
      if (
        ticket.registry_nonce !== registry.nonce ||
        ticket.emergency_epoch !== registry.epoch
      ) throw new Error("The reopening vote is stale");
      if ((registry.mask & 1n) !== 0n) {
        throw new Error("Bridge traffic is emergency-restricted");
      }
      shutdown = "Active";
      redeemer = "ApplyMintUnlock";
      break;
    }
    default:
      throw new Error("Unknown MintLock action");
  }
  const updated = {
    ...datum,
    state: {
      ...datum.state,
      version: datum.state.version + 1n,
      last_update_time: BigInt(validTo),
    },
    control: { ...datum.control, shutdown },
  };
  const scripts = await lucid.utxosByOutRef([
    deployment.validators.hostStateStt.refUtxo,
    authority.refUtxo,
  ]);
  if (
    scripts.length !== 2 ||
    !scripts.some((s) =>
      s.scriptRef && validatorToScriptHash(s.scriptRef) === registry.authority
    )
  ) {
    throw new Error("Missing live governance or HostState reference script");
  }
  const tx = lucid.newTx().readFrom([reference, ...scripts])
    .collectFrom(
      [host],
      Data.to(redeemer, HostStateRedeemer, { canonical: true }),
    )
    .pay.ToContract(
      host.address,
      {
        kind: "inline",
        value: Data.to(updated, HostStateDatum, { canonical: true }),
      },
      host.assets,
      host.scriptRef ?? undefined,
    )
    .withdraw(authority.address, 0n, Data.to(new Constr(1, [])))
    .validFrom(validFrom).validTo(validTo);
  for (const key of new Set(signers)) tx.addSignerKey(key);
  return { tx, expiresAt: validTo, registry, reference, host };
}

export async function buildWalletMintLock(
  lucid: LucidEvolution,
  deployment: Deployment,
  authority: GovernanceAuthority | undefined,
  action: MintLockAction,
  feeAddress: string,
  signers: string[],
) {
  const cardanoNetwork = lucid.config().network;
  if (!cardanoNetwork) throw new Error("Missing bridge network");
  const { paymentCredential, networkId } = getAddressDetails(feeAddress);
  if (
    paymentCredential?.type !== "Key" ||
    networkId !== (cardanoNetwork === "Mainnet" ? 1 : 0)
  ) {
    throw new Error("Choose a payment address on the bridge network");
  }
  const utxos = await lucid.utxosAt(feeAddress);
  if (!utxos.length) {
    throw new Error(
      "The selected payment address needs funds for fees and collateral",
    );
  }
  lucid.selectWallet.fromAddress(feeAddress, utxos);
  const prepared = await prepareMintLock(
    lucid,
    deployment,
    authority,
    action,
    signers,
  );
  if (
    new Set(signers).size !== signers.length ||
    signers.some((key) => !prepared.registry.signers.includes(key))
  ) {
    throw new Error("Select distinct current governors");
  }
  if (
    action === "apply-mint-unlock"
      ? signers.length !== 0
      : !signers.includes(paymentCredential.hash)
  ) {
    throw new Error(
      "The funding wallet must be one of the selected governors for a vote",
    );
  }
  // Name the fee key even for permissionless execution so wallets can review every required signer.
  if (!signers.includes(paymentCredential.hash)) {
    prepared.tx.addSignerKey(paymentCredential.hash);
  }
  const completed = await prepared.tx.complete({ localUPLCEval: false });
  return {
    hash: completed.toHash(),
    cbor: completed.toCBOR(),
    action,
    feeAddress,
    expiresAt: prepared.expiresAt,
    network: cardanoNetwork,
    bridge: deployment.migration!.registryUnit,
    registryRef:
      `${prepared.reference.txHash}#${prepared.reference.outputIndex}`,
    hostRef: `${prepared.host.txHash}#${prepared.host.outputIndex}`,
    fee: completed.toTransaction().body().fee().toString(),
    required: [...new Set([...signers, paymentCredential.hash])],
  };
}
