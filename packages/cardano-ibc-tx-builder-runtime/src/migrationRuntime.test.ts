import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { normalizeBridgeManifestConfig } from './bridgeManifest';
import { normalizeBridgeManifest } from './index';
import assert from 'node:assert/strict';
import { Constr, credentialToAddress, Data, type LucidEvolution, type UTxO, validatorToScriptHash, type TxBuilder } from '@lucid-evolution/lucid';
import { assertSendWindow, packetSendCutoff } from './packetLaneTransactions';
import { migrationReference, StaleImplementationRegistryError, type MigrationRuntimeDeployment, requireMigrationConfig, withClientRecoveryApproval } from './migrationRuntime';

const hash = (n: number) => n.toString(16).padStart(2, '0').repeat(28);
const rec = (...fields: Data[]) => new Constr(0, fields);
const scriptAddress = (n: number) => credentialToAddress('Custom', {type: 'Script', hash: hash(n)});
const rawAddress = (n: number) => rec(new Constr(1, [hash(n)]), new Constr(1, []));
function fixture(phase = 0, generation = 1n, mask = 0n) {
  const addresses = [1, 2, 3, 4, 5].map(scriptAddress);
  const registryUnit = hash(9) + '6962635f696d706c656d656e746174696f6e5f7265676973747279';
  const compatibility = 'ab'.repeat(32);
  const deployment: MigrationRuntimeDeployment = {
    migration: {profile: 'cardano-ibc-forwarding-v1', registryUnit, registryAddress: scriptAddress(10), generation: '1', compatibility, originalAddresses: addresses},
    hostStateNFT: {policyId: hash(8), name: '6962635f686f73745f7374617465'},
    validators: {
      hostStateStt: {address: addresses[0]}, spendClient: {address: addresses[1]}, spendConnection: {address: addresses[2]},
      spendChannel: {address: addresses[3]}, spendTransferModule: {address: addresses[4]},
      mintClientStt: {scriptHash: hash(11)}, mintConnectionStt: {scriptHash: hash(12)}, mintChannelStt: {scriptHash: hash(13)}, mintTransferEscrowShard: {scriptHash: hash(14)},
    }, modules: {transfer: {address: addresses[4]}},
  };
  const datum = rec(rec(hash(9), registryUnit.slice(56)), hash(8), rec(hash(11), hash(12), hash(13), hash(14), rawAddress(15)),
    rec([hash(16)], 1n, 86_400_000n), 0n, rec(generation, [1, 2, 3, 4, 5].map(rawAddress), compatibility, [21,22,23,24,25].map(hash)), new Constr(phase, []), rec(rec([hash(17)], 1n), 0n, mask, new Constr(1, [])), hash(19));
  const utxo: UTxO = {txHash: 'aa'.repeat(32), outputIndex: 0, address: scriptAddress(10), assets: {[registryUnit]: 1n, lovelace: 5_000_000n}, datum: Data.to(datum)};
  const lucid = {config: () => ({network: 'Custom'}), utxoByUnit: async (unit: string) => { assert.equal(unit, registryUnit); return utxo; }} as unknown as LucidEvolution;
  return {deployment, utxo, lucid};
}

test('the signing manifest exports only the five active script hashes and reference inputs in role order', () => {
  const { deployment } = fixture();
  const roles = [21, 22, 23, 24, 25].map((n, outputIndex) => ({
    scriptHash: hash(n), refUtxo: { txHash: '12'.repeat(32), outputIndex },
  }));
  const manifest = { ...deployment.migration, inactiveImplementations: roles,
    implementations: roles.map(role => ({...role, script: 'abcd', refUtxo: {...role.refUtxo, datum: '1234'}})) };
  const config = requireMigrationConfig(manifest);
  assert.deepEqual(config.implementations, roles);
  assert.ok(!('inactiveImplementations' in config));
  for (const invalid of [roles.slice(1), [...roles.slice(1), roles[1]], [...roles.slice(1), {...roles[0], refUtxo: roles[1].refUtxo}]]) {
    assert.throws(() => requireMigrationConfig({...manifest, implementations: invalid}), /Invalid implementation/);
  }
});

test('only standard code replacements set an outbound cutoff', () => {
  const {utxo} = fixture();
  assert.equal(packetSendCutoff(utxo), undefined);
  const root = Data.from(utxo.datum!) as Constr<Data>;
  const cutoff = (proposal: Constr<Data>) => {
    root.fields[6] = new Constr(1, [proposal, 20_000n, 40_000n, 0n]);
    return packetSendCutoff({...utxo, datum: Data.to(root)});
  };
  assert.equal(cutoff(rec(1n, 1n, root.fields[5], new Constr(0, []))), 20_000n);
  assert.equal(cutoff(rec(1n, 1n, root.fields[5], new Constr(1, []))), undefined);
  assert.equal(cutoff(new Constr(1, [1n, root.fields[3]])), undefined);
});

test('packet admission checks both validity bounds and the nanosecond deadline', () => {
  const last = (10_000n + 86_400_000n) * 1_000_000n;
  assert.doesNotThrow(() => assertSendWindow(20_000n, last, 10_000, 19_999));
  assert.throws(() => assertSendWindow(20_000n, last, 10_000, 20_000), /draining/);
  assert.throws(() => assertSendWindow(undefined, last + 1n, 10_000, 19_999), /24-hour/);
  assert.throws(() => assertSendWindow(undefined, 19_999_000_000n, 10_000, 19_999), /too early/);
});

test('runtime references the exact canonical registry before and during approval', async () => {
  for (const phase of [0, 1]) {
    const {deployment, utxo, lucid} = fixture(phase);
    assert.equal(await migrationReference(lucid, deployment), utxo);
  }
});

test('runtime rejects unknown phases and discovers new logic through the same addresses', async () => {
  const moving = fixture(2);
  await assert.rejects(migrationReference(moving.lucid, moving.deployment), /Unsupported registry phase/);
  const successor = fixture(0, 2n);
  assert.equal(await migrationReference(successor.lucid, successor.deployment), successor.utxo);
});

test('runtime rejects a registry older than the installed manifest', async () => {
  const { lucid, deployment } = fixture(0, 1n);
  deployment.migration!.generation = '2';
  await assert.rejects(migrationReference(lucid, deployment), StaleImplementationRegistryError);
});

test('runtime rejects forged identities and full-address substitutions independently', async () => {
  const cases: Array<[string, (f: ReturnType<typeof fixture>) => void, RegExp]> = [
    ['registry NFT', ({utxo}) => { utxo.assets = {lovelace: 5_000_000n}; }, /authenticated implementation registry/],
    ['registry custody', ({utxo}) => { utxo.address = scriptAddress(20); }, /authenticated implementation registry/],
    ['host name', ({deployment}) => { deployment.hostStateNFT.name = 'ff'; }, /different bridge/],
    ['compatibility', ({deployment}) => { deployment.migration!.compatibility = 'cd'.repeat(32); }, /compatibility profile/],
    ['state policy', ({deployment}) => { deployment.validators.mintClientStt.scriptHash = hash(20); }, /immutable state policy/],
    ['stake credential', ({deployment}) => { deployment.validators.spendChannel.address = credentialToAddress('Custom', {type: 'Script', hash: hash(4)}, {type: 'Key', hash: hash(21)}); }, /not the approved implementation/],
    ['module redirect', ({deployment}) => { deployment.modules.transfer.address = scriptAddress(20); }, /Transfer module address/],
  ];
  for (const [name, mutate, expected] of cases) {
    const f = fixture();
    assert.equal(await migrationReference(f.lucid, f.deployment), f.utxo, `${name} positive control`);
    mutate(f);
    await assert.rejects(migrationReference(f.lucid, f.deployment), expected, name);
  }
});

test('migration manifests fail closed instead of silently losing the feature marker', () => {
  const {deployment} = fixture();
  for (const mutate of [
    (x: Record<string, unknown>) => { x.profile = 'future-profile'; },
    (x: Record<string, unknown>) => { delete x.generation; },
    (x: Record<string, unknown>) => { x.registryUnit = ''; },
  ]) {
    const value = {...deployment.migration}; mutate(value);
    assert.throws(() => requireMigrationConfig(value), /Unsupported or incomplete/);
  }
});

test('old or missing deployment configurations are rejected', async () => {
  const f = fixture();
  for (const profile of ['cardano-ibc-compatible-v3', 'cardano-ibc-compatible-v4', 'cardano-ibc-compatible-v5']) {
    await assert.rejects(migrationReference(f.lucid, { ...f.deployment, migration: { ...f.deployment.migration!, profile } } as never), /Unsupported or incomplete/);
  }
  await assert.rejects(migrationReference(f.lucid, { ...f.deployment, migration: undefined }), /Unsupported or incomplete/);
  const datum = Data.from(f.utxo.datum!) as Constr<Data>;
  datum.fields[8] = '';
  f.utxo.datum = Data.to(datum);
  await assert.rejects(migrationReference(f.lucid, f.deployment), /Invalid fixed governance authority/);
});

test('emergency traffic restriction preserves client and heartbeat builder availability', async () => {
  for (const phase of [0, 1]) {
    const f = fixture(phase, 1n, 9n);
    await assert.rejects(migrationReference(f.lucid, f.deployment), /restrict/);
    assert.equal(await migrationReference(f.lucid, f.deployment, 2n), f.utxo);
    assert.equal(await migrationReference(f.lucid, f.deployment, 4n), f.utxo);
  }
  for (const bit of [1n, 2n, 4n]) {
    const f = fixture(0, 1n, 15n);
    await assert.rejects(migrationReference(f.lucid, f.deployment, bit), /restrict/);
    const moving = fixture(2, 1n, 0n);
    await assert.rejects(migrationReference(moving.lucid, moving.deployment, bit), /Unsupported registry phase/);
  }
});

function recoveryFixture() {
  const f = fixture();
  f.deployment.migration!.profile = 'cardano-ibc-forwarding-v1';
  const script = {type: 'PlutusV3' as const, script: '49480100002221200101'};
  const address = credentialToAddress('Custom', {type: 'Script', hash: validatorToScriptHash(script)});
  f.deployment.migration!.registryAddress = address;
  f.utxo.address = address;
  const datum = Data.from(f.utxo.datum!) as Constr<Data>;
  datum.fields[4] = 1n;
  datum.fields[6] = new Constr(1, [new Constr(3, [1n, 1n, rec(hash(11), 'aa'), rec(hash(11), 'bb')]), 2000n, 10000n, 0n]);
  f.utxo.datum = Data.to(datum);
  const reference: UTxO = {txHash: 'bb'.repeat(32), outputIndex: 0, address: scriptAddress(15), assets: {lovelace: 10_000_000n}, scriptRef: script};
  Object.assign(f.lucid, {
    unixTimeToSlot: (time: number) => Math.floor(time / 1000),
    slotToUnixTime: (slot: number) => slot * 1000,
    utxosAt: async (holder: string) => { assert.equal(holder, reference.address); return [reference]; },
  });
  const calls: unknown[][] = [];
  const tx = {readFrom: (...args: unknown[]) => { calls.push(['read', ...args]); return tx; },
    collectFrom: (...args: unknown[]) => { calls.push(['spend', ...args]); return tx; },
    pay: {ToContract: (...args: unknown[]) => { calls.push(['pay', ...args]); return tx; }},
  } as unknown as TxBuilder;
  const build = (subject = hash(11) + 'aa', substitute = hash(11) + 'bb', from = 2000, to = 9000) =>
    withClientRecoveryApproval(f.lucid, tx, f.deployment, subject, substitute, from, to);
  return {...f, datum, reference, tx, calls, build, save: () => { f.utxo.datum = Data.to(datum); }};
}

test('recovery spends and clears the exact delayed registry approval', async () => {
  const f = recoveryFixture();
  const before = structuredClone(f.utxo.assets);
  assert.equal(await f.build(), f.tx);
  assert.deepEqual(f.calls[0], ['read', [f.reference]]);
  assert.deepEqual(f.calls[1], ['spend', [f.utxo], Data.to(new Constr(10, []))]);
  const output = f.calls[2];
  assert.equal(output[1], f.utxo.address);
  const next = Data.from((output[2] as {value:string}).value) as Constr<Data>;
  assert.deepEqual(next.fields[6], new Constr(0, []));
  const original = Data.from(f.utxo.datum!) as Constr<Data>;
  original.fields[6] = new Constr(0, []);
  assert.deepEqual(next, original);
  assert.deepEqual(output[3], before);
});

test('recovery rejects unapproved, stale, early, expired and retargeted decisions', async () => {
  const cases: Array<[(f: ReturnType<typeof recoveryFixture>) => void, RegExp]> = [
    [f => { f.datum.fields[6] = new Constr(0, []); }, /No approved/],
    [f => { (f.datum.fields[6] as Constr<Data>).fields[0] = new Constr(2, [1n,1n,hash(1)]); }, /not a client recovery/],
    [f => { ((f.datum.fields[6] as Constr<Data>).fields[0] as Constr<Data>).fields[0] = 2n; }, /different subject/],
    [f => { ((f.datum.fields[6] as Constr<Data>).fields[0] as Constr<Data>).fields[1] = 2n; }, /different subject/],
    [f => { (f.datum.fields[6] as Constr<Data>).fields[1] = 3000n; }, /delayed or expired/],
    [f => { (f.datum.fields[6] as Constr<Data>).fields[2] = 8000n; }, /delayed or expired/],
    [f => { (f.datum.fields[7] as Constr<Data>).fields[2] = 2n; }, /emergency-restricted/],
    [f => { delete f.reference.scriptRef; }, /registry reference/],
  ];
  for (const [mutate, expected] of cases) {
    const f = recoveryFixture(); mutate(f); f.save();
    await assert.rejects(f.build(), expected);
    assert.equal(f.calls.length, 0);
  }
  const f = recoveryFixture();
  await assert.rejects(f.build(hash(11)+'cc'), /different subject/);
  await assert.rejects(f.build(undefined, hash(11)+'cc'), /different subject/);
  Object.assign(f.deployment.migration!, { profile: 'cardano-ibc-compatible-v4' });
  await assert.rejects(f.build(), /Unsupported or incomplete/);
});

test('gateway discovery preserves the governance authority for the dApp builder', () => {
  const path = resolve(__dirname, '../../../manifests/preview/cardano-preview-bridge-manifest.json');
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  raw.migration.profile = 'cardano-ibc-forwarding-v1';
  const authority = raw.migration.governanceAuthority;
  const expected = {
    address: authority.address,
    refUtxo: { txHash: authority.refUtxo.txHash, outputIndex: authority.refUtxo.outputIndex },
  };
  const { bridgeManifest } = normalizeBridgeManifestConfig(raw);
  assert.deepEqual(bridgeManifest.migration.governanceAuthority, expected);
  // The HTTP response is a JSON document. The persisted operator manifest also carries the script.
  const builder = normalizeBridgeManifest(JSON.parse(JSON.stringify(bridgeManifest)));
  assert.deepEqual(builder.deployment.migration.governanceAuthority, expected);
});
