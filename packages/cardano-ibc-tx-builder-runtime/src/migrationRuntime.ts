import { Constr, credentialToAddress, Data, getAddressDetails, validatorToRewardAddress, validatorToScriptHash, type LucidEvolution, type Network, type OutRef, type TxBuilder, type UTxO } from '@lucid-evolution/lucid';

export class StaleImplementationRegistryError extends Error {
  constructor() {
    super('Registry predates the installed implementation manifest');
    this.name = 'StaleImplementationRegistryError';
  }
}

export type GovernanceAuthority = { address: string; refUtxo: OutRef };

export type MigrationRuntimeConfig = {
  governanceAuthority?: GovernanceAuthority;
  profile: 'cardano-ibc-forwarding-v1';
  registryUnit: string;
  registryAddress: string;
  generation: string;
  compatibility: string;
  originalAddresses: string[];
  implementations?: { scriptHash: string; refUtxo: OutRef }[];
};

export type MigrationRuntimeDeployment = {
  migration?: MigrationRuntimeConfig;
  hostStateNFT: { policyId: string; name: string };
  validators: Record<'hostStateStt' | 'spendClient' | 'spendConnection' | 'spendChannel' | 'spendTransferModule', { address?: string }> &
    Record<'mintClientStt' | 'mintConnectionStt' | 'mintChannelStt' | 'mintTransferEscrowShard', { scriptHash: string }>;
  modules: { transfer: { address: string } };
};

export function requireMigrationConfig(value: unknown): MigrationRuntimeConfig {
  const input = value as MigrationRuntimeConfig;
  if (!input || !['cardano-ibc-forwarding-v1'].includes(input.profile) ||
    !/^[0-9a-f]{58,120}$/.test(input.registryUnit) || !input.registryAddress ||
    !/^[1-9][0-9]*$/.test(input.generation) || !/^[0-9a-f]{64}$/.test(input.compatibility) ||
    !Array.isArray(input.originalAddresses) || input.originalAddresses.length !== 5 || input.originalAddresses.some((a) => typeof a !== 'string' || !a)) {
    throw new Error('Unsupported or incomplete migration manifest; export the verified upgrade-capable deployment');
  }
  // Hermes pins these five references in registry role order. Do not publish
  // script bytes, inactive credentials or the rest of the operator inventory.
  const roles = input.implementations;
  if (roles !== undefined && (!Array.isArray(roles) || roles.length !== 5 ||
    roles.some(role => typeof role?.scriptHash !== 'string' || !/^[0-9a-f]{56}$/.test(role.scriptHash) ||
      typeof role.refUtxo?.txHash !== 'string' || !/^[0-9a-f]{64}$/.test(role.refUtxo.txHash) ||
      !Number.isSafeInteger(role.refUtxo.outputIndex) || role.refUtxo.outputIndex < 0) ||
    new Set(roles.map(role => role.scriptHash)).size !== roles.length ||
    new Set(roles.map(role => role.refUtxo.txHash + '#' + role.refUtxo.outputIndex)).size !== roles.length
  )) throw new Error('Invalid implementation references in bridge manifest');
  // Gateway discovery returns only the address and out-ref needed to build a vote.
  const authority = input.governanceAuthority;
  if (authority !== undefined && (
    !authority || typeof authority.address !== 'string' || !authority.address ||
    typeof authority.refUtxo?.txHash !== 'string' || !/^[a-f0-9]{64}$/.test(authority.refUtxo.txHash) ||
    !Number.isSafeInteger(authority.refUtxo.outputIndex) || authority.refUtxo.outputIndex < 0
  )) throw new Error('Invalid governance authority reference in bridge manifest');
  return {
    ...(roles && { implementations: roles.map(({scriptHash, refUtxo}) => ({
      scriptHash, refUtxo: { txHash: refUtxo.txHash, outputIndex: refUtxo.outputIndex },
    })) }),
    ...(authority && { governanceAuthority: {
      address: authority.address,
      refUtxo: { txHash: authority.refUtxo.txHash, outputIndex: authority.refUtxo.outputIndex },
    } }),
    profile: input.profile, registryUnit: input.registryUnit, registryAddress: input.registryAddress,
    generation: input.generation, compatibility: input.compatibility, originalAddresses: [...input.originalAddresses] };
}

function record(data: Data, length: number, index = 0): Data[] {
  if (!(data instanceof Constr) || data.index !== index || data.fields.length !== length) throw new Error('Unsupported migration registry datum');
  return data.fields;
}

/** Read signer policy from the registry UTxO authenticated by migrationReference. */
export function registryGovernance(reference: UTxO) {
  const [, , , policy, nonce, , phase, emergency, authority] = record(
    Data.from(reference.datum!),
    9
  );
  const [signers, quorum, delay] = record(policy, 3);
  const [, epoch, mask] = record(emergency, 4);
  if (
    !Array.isArray(signers) ||
    !signers.every(
      (key): key is string =>
        typeof key === 'string' && /^[0-9a-f]{56}$/.test(key)
    ) ||
    typeof quorum !== 'bigint' ||
    quorum < 1n ||
    quorum > BigInt(signers.length) ||
    typeof delay !== 'bigint' ||
    typeof nonce !== 'bigint' ||
    typeof epoch !== 'bigint' ||
    typeof mask !== 'bigint' ||
    typeof authority !== 'string' ||
    !(phase instanceof Constr)
  )
    throw new Error('Invalid bridge governance policy');
  return {
    signers,
    quorum: Number(quorum),
    delay,
    nonce,
    epoch,
    mask,
    authority,
    ready: phase.index === 0,
  };
}

function credential(data: Data) {
  if (!(data instanceof Constr) || ![0, 1].includes(data.index) || data.fields.length !== 1 || typeof data.fields[0] !== 'string' || !/^[0-9a-f]{56}$/.test(data.fields[0])) throw new Error('Invalid registry address credential');
  return {type: data.index === 0 ? 'Key' as const : 'Script' as const, hash: data.fields[0]};
}
function addressFromData(network: Network, data: Data): string {
  const [payment, option] = record(data, 2);
  if (!(option instanceof Constr)) throw new Error('Invalid stake credential');
  if (option.index === 1 && option.fields.length === 0) return credentialToAddress(network, credential(payment));
  const [stake] = record(option, 1);
  const [inline] = record(stake, 1);
  return credentialToAddress(network, credential(payment), credential(inline));
}

/** Read the canonical NFT and compare all role addresses, including stake parts.
 * The returned out-ref is included in the transaction: a concurrent handover
 * invalidates it at the ledger even if an indexer has temporarily served stale data.
 */
export async function migrationReference(lucid: LucidEvolution, deployment: MigrationRuntimeDeployment, restriction = 1n): Promise<UTxO> {
  const manifest = requireMigrationConfig(deployment.migration);
  const utxo = await lucid.utxoByUnit(manifest.registryUnit);
  if (utxo.address !== manifest.registryAddress || utxo.assets[manifest.registryUnit] !== 1n || !utxo.datum) throw new Error('Missing authenticated implementation registry');
  const [token, hostPolicy, identity, , , implementation, phase, emergency, approvalAuthority] = record(Data.from(utxo.datum), 9);
  if (typeof approvalAuthority !== 'string' || !/^[0-9a-f]{56}$/.test(approvalAuthority)) throw new Error('Invalid fixed governance authority');
  const [policy, name] = record(token, 2);
  const [generation, addresses, compatibility, hashes] = record(implementation, 4);
  if (typeof generation !== 'bigint' || generation < 1n || !Array.isArray(hashes) || hashes.length !== 5 ||
    new Set(hashes).size !== 5 || hashes.some(hash => typeof hash !== 'string' || !/^[0-9a-f]{56}$/.test(hash))) {
    throw new Error('Invalid active implementation hashes');
  }
  if (generation < BigInt(manifest.generation)) throw new StaleImplementationRegistryError();
  if (typeof policy !== 'string' || typeof name !== 'string' || policy + name !== manifest.registryUnit || hostPolicy !== deployment.hostStateNFT.policyId || deployment.hostStateNFT.name !== '6962635f686f73745f7374617465' || compatibility !== manifest.compatibility) throw new Error('Registry identifies a different bridge or compatibility profile');
  if (!(phase instanceof Constr) || ![0, 1].includes(phase.index)) throw new Error('Unsupported registry phase');
  const [, , restrictionMask] = record(emergency, 4);
  if (typeof restrictionMask !== 'bigint' || restrictionMask < 0n || restrictionMask > 15n) throw new Error('Unsupported emergency restriction state');
  // Generic SDK packet builders fail before construction. Maintenance builders
  // remain governed independently by their precise on-chain operation scopes.
  if ((restrictionMask & restriction) !== 0n) throw new Error('Bridge operation is emergency-restricted; claims remain outstanding');
  const policies = record(identity, 5).slice(0, 4);
  const expectedPolicies = ['mintClientStt', 'mintConnectionStt', 'mintChannelStt', 'mintTransferEscrowShard'] as const;
  if (policies.some((policy, index) => policy !== deployment.validators[expectedPolicies[index]].scriptHash)) throw new Error('Manifest substitutes an immutable state policy');
  const roles = ['hostStateStt', 'spendClient', 'spendConnection', 'spendChannel', 'spendTransferModule'] as const;
  if (!Array.isArray(addresses) || addresses.length !== roles.length) throw new Error('Invalid registry role inventory');
  const network = lucid.config().network;
  if (!network) throw new Error('Cardano network is required');
  for (let index = 0; index < roles.length; index++) {
    if (addressFromData(network, addresses[index]) !== deployment.validators[roles[index]].address) throw new Error(`Manifest role ${roles[index]} is not the approved implementation`);
  }
  if (deployment.modules.transfer.address !== deployment.validators.spendTransferModule.address) throw new Error('Transfer module address differs from its authenticated implementation');
  return utxo;
}

/** Bind each approved withdrawal to the exact spending reference. The transfer
 * role alone may consume a root and a shard together during retirement. */
export function forwardSpend(tx: TxBuilder, network: Network, input: UTxO | UTxO[], reference: UTxO, approved: string): TxBuilder {
  if (reference.scriptRef?.type !== 'PlutusV3' || validatorToScriptHash(reference.scriptRef) !== approved) {
    throw new Error('Missing approved implementation reference');
  }
  const ref = (u: UTxO) => new Constr(0, [u.txHash, BigInt(u.outputIndex)]);
  const witness = Array.isArray(input) ? input.map(ref) : ref(input);
  return tx.readFrom([reference]).withdraw(validatorToRewardAddress(network, reference.scriptRef), 0n, Data.to(witness));
}

/** Resolve the active scripts from the same authenticated registry used by
 * this transaction. An activation invalidates stale pending transactions. */
export async function forwardRoles(lucid: LucidEvolution, tx: TxBuilder, registry: UTxO, inputs: UTxO[]) {
  if (!inputs.length) return tx;
  const network = lucid.config().network!;
  const fields = record(Data.from(registry.datum!), 9);
  const [, addresses, , hashes] = record(fields[5], 4);
  if (!Array.isArray(addresses) || !Array.isArray(hashes)) throw new Error('Missing registry roles');
  const holder = addressFromData(network, record(fields[2], 5)[4]);
  const references = await lucid.utxosAt(holder);
  for (let role = 0; role < addresses.length; role++) {
    const address = addressFromData(network, addresses[role]);
    const spent = inputs.filter(input => input.address === address);
    if (!spent.length) continue;
    if (spent.length > (role === 4 ? 2 : 1)) throw new Error('Too many spends for this role');
    const hash = hashes[role];
    const script = references.find(u => u.address === holder && u.scriptRef && validatorToScriptHash(u.scriptRef) === hash);
    if (typeof hash !== 'string' || !script) throw new Error('Missing implementation script for role ' + role);
    forwardSpend(tx, network, role === 4 ? spent : spent[0], script, hash);
  }
  return tx;
}

/** Attach authorization as an ordinary builder action before returning it.
 * All completion APIs and composition therefore preserve the reference input.
 * A rejected transaction must be rebuilt from fresh canonical state.
 */
export async function withMigrationReference(lucid: LucidEvolution, tx: TxBuilder, deployment: MigrationRuntimeDeployment, restriction = 1n, inputs: UTxO[] = []): Promise<TxBuilder> {
  const reference = await migrationReference(lucid, deployment, restriction);
  tx.readFrom([reference]);
  return forwardRoles(lucid, tx, reference, inputs);
}

/** Consume the delayed approval in the same transaction as client recovery.
 * The caller must provide its instance clock for Custom network slot conversion.
 */
export async function withClientRecoveryApproval(
  lucid: LucidEvolution & { slotToUnixTime(slot: number): number },
  tx: TxBuilder,
  deployment: MigrationRuntimeDeployment,
  subjectUnit: string,
  substituteUnit: string,
  validFrom: number,
  validTo: number,
  inputs: UTxO[] = [],
): Promise<TxBuilder> {
  const manifest = requireMigrationConfig(deployment.migration);
  if (manifest.profile !== 'cardano-ibc-forwarding-v1') throw new Error('This deployment does not support quorum client recovery');
  const registry = await migrationReference(lucid, deployment, 2n);
  if (!registry?.datum) throw new Error('Missing authenticated recovery approval');
  const datum = Data.from(registry.datum);
  const fields = record(datum, 9);
  const phase = fields[6];
  if (!(phase instanceof Constr) || phase.index !== 1) throw new Error('No approved client recovery');
  const [proposal, readyAt, expiresAt] = record(phase, 4, 1);
  if (!(proposal instanceof Constr) || proposal.index !== 3) throw new Error('Approval is not a client recovery');
  const [nonce, generation, subject, substitute] = record(proposal, 4, 3);
  const tokenUnit = (token: Data) => {
    const [policy, name] = record(token, 2);
    if (typeof policy !== 'string' || typeof name !== 'string') throw new Error('Invalid recovery client identity');
    return policy + name;
  };
  if (nonce !== fields[4] || generation !== record(fields[5], 4)[0] || subjectUnit === substituteUnit ||
      tokenUnit(subject) !== subjectUnit || tokenUnit(substitute) !== substituteUnit) throw new Error('Recovery approval names a different subject, substitute or generation');
  const from = BigInt(lucid.slotToUnixTime(lucid.unixTimeToSlot(validFrom)));
  const to = BigInt(lucid.slotToUnixTime(lucid.unixTimeToSlot(validTo)));
  if (typeof readyAt !== 'bigint' || typeof expiresAt !== 'bigint' || from < readyAt || to > expiresAt || from > to) throw new Error('Recovery approval is delayed or expired');
  const holder = addressFromData(lucid.config().network!, record(fields[2], 5)[4]);
  const reference = (await lucid.utxosAt(holder)).find((entry) => entry.scriptRef && validatorToScriptHash(entry.scriptRef) === getAddressDetails(registry.address).paymentCredential?.hash);
  if (!reference) throw new Error('Publish the registry reference script before client recovery');
  await forwardRoles(lucid, tx, registry, inputs);
  fields[6] = new Constr(0, []);
  return tx.readFrom([reference]).collectFrom([registry], Data.to(new Constr(10, [])))
    .pay.ToContract(registry.address, {kind: 'inline', value: Data.to(datum)}, registry.assets, registry.scriptRef ?? undefined);
}
