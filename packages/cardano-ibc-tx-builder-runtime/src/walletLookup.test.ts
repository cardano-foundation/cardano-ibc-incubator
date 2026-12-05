import assert from 'node:assert/strict';
import { it, mock } from 'node:test';
import { credentialToAddress, getAddressDetails, type LucidEvolution } from '@lucid-evolution/lucid';
import { normalizeWalletLookup } from './walletLookup';
import { LucidIbcAdapter } from './lucidIbcAdapter';

const hash = 'ab'.repeat(28);
const address = credentialToAddress('Preprod', { type: 'Key', hash });

it('accepts concrete addresses and payment credential hashes', () => {
  assert.equal(normalizeWalletLookup(` ${hash.toUpperCase()} `), hash);
  assert.equal(normalizeWalletLookup(address), address);
  assert.equal(normalizeWalletLookup(getAddressDetails(address).address.hex), address);
  const base = credentialToAddress('Preprod', { type: 'Key', hash }, { type: 'Key', hash });
  assert.equal(normalizeWalletLookup(base), base);
  const script = credentialToAddress('Preprod', { type: 'Script', hash });
  assert.equal(normalizeWalletLookup(script), script);
});

it('rejects malformed wallet lookups before any provider request or retry', async () => {
  const utxosAt = mock.fn(async () => []);
  const utxosAtWithUnit = mock.fn(async () => []);
  const fromAddress = mock.fn();
  const lucid = { utxosAt, utxosAtWithUnit, selectWallet: { fromAddress } } as unknown as LucidEvolution;
  const adapter = new LucidIbcAdapter({} as never, lucid, {} as never);
  for (const input of ['*', '*/*', '*?unspent', '%2A', '../matches/*', 'addr_test1*', 'addr_test1qsigner', '', 'ab', '60' + hash + 'ff']) {
    assert.throws(() => normalizeWalletLookup(input), /valid Cardano address/);
    assert.throws(() => adapter.selectWalletFromAddress(input, []), /valid Cardano address/);
    await assert.rejects(adapter.findUtxoAt(input), /valid Cardano address/);
    await assert.rejects(adapter.findUtxoAtWithUnit(input, 'lovelace'), /valid Cardano address/);
    await assert.rejects(adapter.tryFindUtxosAt(input), /valid Cardano address/);
  }
  for (const input of [null, undefined, 123, {}, ['*']]) {
    assert.throws(() => normalizeWalletLookup(input), /valid Cardano address/);
  }
  assert.equal(utxosAt.mock.callCount(), 0);
  assert.equal(utxosAtWithUnit.mock.callCount(), 0);
  assert.equal(fromAddress.mock.callCount(), 0);
});

it('looks up supported signer representations at a concrete wallet address', async () => {
  const output = { txHash: '11'.repeat(32), outputIndex: 0, address, assets: { lovelace: 1n } };
  const utxosAt = mock.fn(async () => [output]);
  const lucid = { utxosAt, config: () => ({ network: 'Preprod' }) } as unknown as LucidEvolution;
  const adapter = new LucidIbcAdapter({} as never, lucid, {} as never);
  for (const input of [address, hash, getAddressDetails(address).address.hex]) {
    assert.deepEqual(await adapter.findUtxoAt(input), [output]);
  }
  assert.deepEqual(utxosAt.mock.calls.map(call => call.arguments), [[address], [address], [address]]);
});
