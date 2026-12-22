import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CONSENSUS_HISTORY_FORMAT,
  ICS20_PACKET_CODEC,
  bridgeManifestsEqual,
  createBridgeManifest,
  loadBridgeConfigFromEnv,
  normalizeBridgeManifestConfig,
  normalizeDeploymentConfig,
} from './bridge-manifest';

function buildValidator(name: string) {
  return {
    title: `${name}.title`,
    script: `${name}.script`,
    scriptHash: `${name}-hash`,
    address: `${name}-address`,
    refUtxo: {
      txHash: `${name}-tx`,
      outputIndex: 1,
    },
  };
}

function buildDeploymentFixture() {
  return {
    packetState: {
      operations: Object.fromEntries(
        [
          'send',
          'acknowledge',
          'timeout',
          'reject',
          'receive',
          'timeout_on_close',
          'retire',
          'funds',
          'send_funds',
        ].map((name) => [name, buildValidator(`packet-${name}`)]),
      ),
      format: 'packet-lanes-v1',
      receiptStorage: 'merkle-history-v1',
      laneCount: 16,
      configToken: { policyId: 'config-policy', name: 'config-name' },
      state: buildValidator('packetState'),
      batch: buildValidator('packetBatch'),
      guard: buildValidator('packetGuard'),
    },
    migration: { profile: 'cardano-ibc-forwarding-v1', registryUnit: 'ab'.repeat(28) + '01', registryAddress: 'registry-address', generation: '1', compatibility: 'cd'.repeat(32), originalAddresses: ['host', 'client', 'connection', 'channel', 'transfer'] },
    deployedAt: '2026-04-01T12:34:56.000Z',
    consensusHistoryFormat: CONSENSUS_HISTORY_FORMAT,
    ics20PacketCodec: ICS20_PACKET_CODEC.STRICT,
    hostStateNFT: {
      policyId: 'host-policy',
      name: 'host-token',
    },
    validators: {
      hostStateStt: buildValidator('hostStateStt'),
      recoverClient: buildValidator('recoverClient'),
      spendClient: buildValidator('spendClient'),
      spendConnection: buildValidator('spendConnection'),
      spendChannel: {
        ...buildValidator('spendChannel'),
        refValidator: {
          acknowledge_packet: { scriptHash: 'ack-hash', refUtxo: { txHash: 'ack-tx', outputIndex: 2 } },
          chan_close_confirm: {
            scriptHash: 'close-confirm-hash',
            refUtxo: { txHash: 'close-confirm-tx', outputIndex: 3 },
          },
          chan_close_init: { scriptHash: 'close-init-hash', refUtxo: { txHash: 'close-init-tx', outputIndex: 4 } },
          chan_open_ack: { scriptHash: 'open-ack-hash', refUtxo: { txHash: 'open-ack-tx', outputIndex: 5 } },
          chan_open_confirm: {
            scriptHash: 'open-confirm-hash',
            refUtxo: { txHash: 'open-confirm-tx', outputIndex: 6 },
          },
          recv_packet: { scriptHash: 'recv-hash', refUtxo: { txHash: 'recv-tx', outputIndex: 7 } },
          prune_packet_history: { scriptHash: 'prune-hash', refUtxo: { txHash: 'prune-tx', outputIndex: 10 } },
          send_packet: { scriptHash: 'send-hash', refUtxo: { txHash: 'send-tx', outputIndex: 8 } },
          timeout_packet: { scriptHash: 'timeout-hash', refUtxo: { txHash: 'timeout-tx', outputIndex: 9 } },
          chan_upgrade: { scriptHash: 'upgrade-hash', refUtxo: { txHash: 'upgrade-tx', outputIndex: 11 } },
          chan_upgrade_handshake: {
            scriptHash: 'upgrade-handshake-hash',
            refUtxo: { txHash: 'upgrade-handshake-tx', outputIndex: 12 },
          },
          chan_upgrade_finish: {
            scriptHash: 'upgrade-finish-hash',
            refUtxo: { txHash: 'upgrade-finish-tx', outputIndex: 13 },
          },
        },
      },
      spendTraceRegistry: buildValidator('spendTraceRegistry'),
      spendTransferModule: buildValidator('spendTransferModule'),
      mintIdentifier: buildValidator('mintIdentifier'),
      verifyProof: buildValidator('verifyProof'),
      mintClientStt: buildValidator('mintClientStt'),
      mintConnectionStt: buildValidator('mintConnectionStt'),
      mintChannelStt: buildValidator('mintChannelStt'),
      mintVoucher: buildValidator('mintVoucher'),
      mintTransferEscrowShard: buildValidator('mintTransferEscrowShard'),
      mintPort: buildValidator('mintPort'),
      voucherMetadata: {
        address: 'voucher-metadata-address',
      },
    },
    modules: {
      transfer: {
        identifier: 'transfer-id',
        address: 'transfer-address',
      },
      mock: {
        identifier: 'mock-id',
        address: 'mock-address',
      },
    },
    traceRegistry: {
      address: 'trace-registry-address',
      shardPolicyId: 'trace-shard-policy',
      directory: {
        policyId: 'trace-shard-policy',
        name: 'trace-directory',
      },
    },
  };
}

function buildStagedDeploymentFixture() {
  const deployment = buildDeploymentFixture();
  return {
    ...deployment,
    validators: {
      ...deployment.validators,
      updateClient: buildValidator('updateClient'),
      spendTendermintUpdateSession: buildValidator('spendTendermintUpdateSession'),
      mintTendermintUpdateSession: buildValidator('mintTendermintUpdateSession'),
    },
  };
}

describe('bridge manifest normalization', () => {
  it('keeps complete implementation credentials for shutdown and exports only signing references', () => {
    const deployment = buildDeploymentFixture();
    const implementations = Array.from({ length: 5 }, (_, outputIndex) => ({
      ...buildValidator('implementation-' + outputIndex),
      scriptHash: ('0' + outputIndex).repeat(28),
      refUtxo: { txHash: 'ff'.repeat(32), outputIndex, assets: { lovelace: '1000000' } },
    }));
    Object.assign(deployment.migration, { implementations, inactiveImplementations: [buildValidator('retired')] });
    const persisted = createBridgeManifest(deployment, { chain_id: 'cardano-devnet', network_magic: 42, network: 'Custom' });
    const { bridgeManifest, deployment: reloaded } = normalizeBridgeManifestConfig(JSON.parse(JSON.stringify(persisted)));
    expect(reloaded.migration).toMatchObject(deployment.migration);
    expect(bridgeManifest.migration).not.toHaveProperty('inactiveImplementations');
    expect(bridgeManifest.migration.implementations).toEqual(
      implementations.map(({ scriptHash, refUtxo: { txHash, outputIndex } }) => ({ scriptHash, refUtxo: { txHash, outputIndex } })),
    );
  });

  it('retains an optional membership verifier through both manifest formats', () => {
    const source = buildDeploymentFixture();
    const membership = buildValidator('verifyMembership');
    const deployment = { ...source, validators: { ...source.validators, verifyMembership: membership } };
    const normalized = normalizeDeploymentConfig(deployment, {
      chain_id: 'cardano-devnet',
      network_magic: 42,
      network: 'Custom',
    });
    expect(normalized.deployment.validators.verifyMembership).toEqual(
      expect.objectContaining({ scriptHash: membership.scriptHash, refUtxo: membership.refUtxo }),
    );
    expect(normalized.bridgeManifest.validators.verify_membership).toEqual(
      expect.objectContaining({ script_hash: membership.scriptHash }),
    );
    expect(normalizeBridgeManifestConfig(normalized.bridgeManifest).deployment.validators.verifyMembership).toEqual(
      normalized.deployment.validators.verifyMembership,
    );
    const legacy = normalizeDeploymentConfig(source, {
      chain_id: 'cardano-devnet',
      network_magic: 42,
      network: 'Custom',
    });
    expect(legacy.bridgeManifest.validators.verify_membership).toBeUndefined();
    expect(normalizeBridgeManifestConfig(legacy.bridgeManifest).deployment.validators.verifyMembership).toBeUndefined();
  });

  it('rejects malformed membership verifier entries in either format', () => {
    const source = buildDeploymentFixture();
    expect(() =>
      normalizeDeploymentConfig(
        { ...source, validators: { ...source.validators, verifyMembership: null } },
        { chain_id: 'cardano-devnet', network_magic: 42, network: 'Custom' },
      ),
    ).toThrow('validators.verifyMembership');
    const normalized = normalizeDeploymentConfig(source, {
      chain_id: 'cardano-devnet',
      network_magic: 42,
      network: 'Custom',
    });
    expect(() =>
      normalizeBridgeManifestConfig({
        ...normalized.bridgeManifest,
        validators: { ...normalized.bridgeManifest.validators, verify_membership: {} },
      }),
    ).toThrow('validators.verify_membership');
  });

  it('retains the applied heartbeat timing through both deployment formats', () => {
    const heartbeatSchedule = { epochOriginMs: 1_700_000_000_000, epochLengthMs: 432_000_000 };
    const normalized = normalizeDeploymentConfig(
      { ...buildDeploymentFixture(), heartbeatSchedule },
      { chain_id: 'cardano-devnet', network_magic: 42, network: 'Custom' },
    );
    const restored = normalizeBridgeManifestConfig(normalized.bridgeManifest);
    expect(restored.deployment.heartbeatSchedule).toEqual(heartbeatSchedule);
    expect(restored.bridgeManifest.heartbeat_schedule).toEqual({
      epoch_origin_ms: heartbeatSchedule.epochOriginMs,
      epoch_length_ms: heartbeatSchedule.epochLengthMs,
    });
    expect(() =>
      normalizeDeploymentConfig(
        { ...buildDeploymentFixture(), heartbeatSchedule: { ...heartbeatSchedule, epochLengthMs: 0 } },
        { chain_id: 'cardano-devnet', network_magic: 42, network: 'Custom' },
      ),
    ).toThrow('heartbeat epoch timing');
  });

  it('rejects legacy packet receipt storage rather than interpreting it as history-backed state', () => {
    const deployment = buildDeploymentFixture();
    delete (deployment.packetState as any).receiptStorage;
    expect(() =>
      normalizeDeploymentConfig(deployment, {
        chain_id: 'cardano-devnet',
        network_magic: 42,
        network: 'Custom',
      }),
    ).toThrow('fresh history-backed packet-lane deployment');
  });
  it('advertises acknowledgement batching only for deployments that enable it', () => {
    const deployment = buildDeploymentFixture();
    const options = { chain_id: 'cardano-devnet', network_magic: 42, network: 'Custom' as const };
    const legacy = normalizeDeploymentConfig(deployment, options);
    expect(legacy.bridgeManifest.packet_state.acknowledgement_batch_size).toBeUndefined();
    const enabled = normalizeDeploymentConfig(
      {
        ...deployment,
        packetState: { ...deployment.packetState, acknowledgementBatchSize: 2 },
      },
      options,
    );
    expect(enabled.bridgeManifest.packet_state.acknowledgement_batch_size).toBe(2);
    expect(normalizeBridgeManifestConfig(enabled.bridgeManifest).deployment.packetState.acknowledgementBatchSize).toBe(
      2,
    );
  });

  it('requires an explicit shared proof capability and a pinned membership verifier', () => {
    const deployment = buildDeploymentFixture();
    const options = { chain_id: 'cardano-devnet', network_magic: 42, network: 'Custom' as const };
    const batch = {
      ...deployment,
      validators: { ...deployment.validators, verifyMembership: buildValidator('verifyMembership') },
      packetState: { ...deployment.packetState, acknowledgementBatchSize: 2 as const },
    };
    expect(normalizeDeploymentConfig(batch, options).bridgeManifest.packet_state.acknowledgement_proof).toBeUndefined();
    const shared = {
      ...batch,
      packetState: { ...batch.packetState, acknowledgementProof: 'shared-store-v1' as const },
    };
    const { bridgeManifest } = normalizeDeploymentConfig(shared, options);
    expect(bridgeManifest.packet_state.acknowledgement_proof).toBe('shared-store-v1');
    expect(normalizeBridgeManifestConfig(bridgeManifest).deployment.packetState.acknowledgementProof).toBe(
      'shared-store-v1',
    );
    expect(() => normalizeDeploymentConfig({ ...shared, validators: deployment.validators }, options)).toThrow(
      'membership verifier',
    );
    for (const change of [{ acknowledgement_proof: 'unknown' }, { acknowledgement_batch_size: undefined }]) {
      expect(() =>
        normalizeBridgeManifestConfig({
          ...bridgeManifest,
          packet_state: { ...bridgeManifest.packet_state, ...change },
        }),
      ).toThrow('acknowledgement proof capability');
    }
    delete bridgeManifest.validators.verify_membership;
    expect(() => normalizeBridgeManifestConfig(bridgeManifest)).toThrow('membership verifier');
  });

  it('authenticates the Gateway image smoke registry through the real provider', () => {
    const fixtureUrl = pathToFileURL(resolve(__dirname, '../../../../scripts/ci/image-smoke-fixture.mjs')).href;
    const manifest = JSON.parse(
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { smokeManifest, smokeRegistryDatum, fixtureHandler } from ${JSON.stringify(fixtureUrl)};
const require = createRequire(${JSON.stringify(resolve(__dirname, '../../package.json'))});
const lucid = await import(pathToFileURL(require.resolve('@lucid-evolution/lucid')));
const { migrationReference } = require('@cardano-ibc/tx-builder-runtime/migrationRuntime');
const { normalizeBridgeManifestConfig } = require('@cardano-ibc/tx-builder-runtime/bridgeManifest');
const manifest = smokeManifest();
const deployment = normalizeBridgeManifestConfig(manifest).deployment;
const server = createServer(fixtureHandler(manifest, 'd87980', {}, smokeRegistryDatum(manifest, lucid)));
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
try {
  const provider = new lucid.Kupmios(origin, origin);
  const context = { config: () => ({ network: 'Custom' }), utxoByUnit: unit => provider.getUtxoByUnit(unit) };
  const registry = await migrationReference(context, deployment);
  assert.equal(registry.address, manifest.migration.registryAddress);
  assert.equal(registry.assets[manifest.migration.registryUnit], 1n);
  await assert.rejects(() => migrationReference(context, {
    ...deployment, migration: { ...deployment.migration, generation: '2' },
  }), /Registry predates/);
  const observed = await fetch(origin + '/__smoke/status').then(response => response.json());
  assert.ok(observed.registry > 0 && observed.registryDatum > 0);
  assert.deepEqual(observed.unexpected, []);
} finally {
  await new Promise(resolve => server.close(resolve));
}
console.log(JSON.stringify(manifest))`,
        ],
        { encoding: 'utf8' },
      ),
    );
    const normalized = normalizeBridgeManifestConfig(manifest);
    expect(normalized.deployment.packetState.laneCount).toBe(16);
    expect(normalized.deployment.packetState.operations.timeout_on_close.refUtxo).toEqual({
      txHash: manifest.packet_state.operations.timeout_on_close.ref_utxo.tx_hash,
      outputIndex: manifest.packet_state.operations.timeout_on_close.ref_utxo.output_index,
    });
  });

  it.each([undefined, null, '', 'archive-nft-v1', 'proof-backed-v2'])(
    'rejects missing or unsupported history format %s before accepting old contracts',
    (format) => {
      const current = buildDeploymentFixture();
      expect(() =>
        normalizeDeploymentConfig(
          { ...current, consensusHistoryFormat: format },
          {
            chain_id: 'cardano-devnet',
            network_magic: 42,
            network: 'Custom',
          },
        ),
      ).toThrow('fresh proof-backed deployment is required');
      const normalized = normalizeDeploymentConfig(current, {
        chain_id: 'cardano-devnet',
        network_magic: 42,
        network: 'Custom',
      });
      expect(() =>
        normalizeBridgeManifestConfig({ ...normalized.bridgeManifest, consensus_history_format: format }),
      ).toThrow('fresh proof-backed deployment is required');
    },
  );

  it('requires public manifests and deployment configurations to declare the deployment history boundary', () => {
    const cardano = { chain_id: 'cardano-preview', network_magic: 2, network: 'Preview' };
    expect(() => normalizeDeploymentConfig(buildDeploymentFixture(), cardano)).toThrow('history is required');
    const local = normalizeDeploymentConfig(buildDeploymentFixture(), {
      chain_id: 'cardano-devnet',
      network_magic: 42,
      network: 'Custom',
    }).bridgeManifest;
    expect(() => normalizeBridgeManifestConfig({ ...local, cardano })).toThrow('history is required');
    const history = {
      format: 'cardano-history-v1',
      start: { slot: 100, block_height: 5, block_hash: 'aa'.repeat(32) },
      host_state_nft_mint: { tx_hash: 'bb'.repeat(32), output_index: 0 },
    };
    const loaded = normalizeDeploymentConfig({ ...buildDeploymentFixture(), history }, cardano);
    expect(loaded.bridgeManifest).toMatchObject({
      consensus_history_format: CONSENSUS_HISTORY_FORMAT,
      history,
    });
    expect(normalizeBridgeManifestConfig(loaded.bridgeManifest).deployment).toMatchObject({
      consensusHistoryFormat: CONSENSUS_HISTORY_FORMAT,
      history,
    });
  });

  it('normalizes deployment configuration into public discovery fields', () => {
    const loaded = normalizeDeploymentConfig(buildDeploymentFixture(), {
      chain_id: 'cardano-devnet',
      network_magic: 42,
      network: 'Custom',
    });

    expect(loaded.bridgeManifest).toMatchObject({
      schema_version: 6,
      consensus_history_format: CONSENSUS_HISTORY_FORMAT,
      deployment_id: 'cardano-devnet:host-policy.host-token',
      deployed_at: '2026-04-01T12:34:56.000Z',
      ics20_packet_codec: ICS20_PACKET_CODEC.STRICT,
      cardano: {
        chain_id: 'cardano-devnet',
        network_magic: 42,
        network: 'Custom',
      },
      host_state_nft: {
        policy_id: 'host-policy',
        token_name: 'host-token',
      },
    });
    expect(loaded.deployment.validators.voucherMetadata).toEqual({
      address: 'voucher-metadata-address',
    });
    expect(loaded.bridgeManifest.validators.voucher_metadata).toEqual({
      address: 'voucher-metadata-address',
    });
    expect(loaded.deployment.validators.recoverClient).toEqual({
      scriptHash: 'recoverClient-hash',
      address: 'recoverClient-address',
      refUtxo: {
        txHash: 'recoverClient-tx',
        outputIndex: 1,
      },
    });
    expect(loaded.bridgeManifest.validators.recover_client).toEqual({
      script_hash: 'recoverClient-hash',
      address: 'recoverClient-address',
      ref_utxo: {
        tx_hash: 'recoverClient-tx',
        output_index: 1,
      },
    });

    expect(loaded.deployment.validators.spendChannel.refValidator.chan_open_ack.scriptHash).toBe('open-ack-hash');
    expect(loaded.bridgeManifest.validators.spend_channel.ref_validator.chan_open_ack).toEqual({
      script_hash: 'open-ack-hash',
      ref_utxo: {
        tx_hash: 'open-ack-tx',
        output_index: 5,
      },
    });
    expect(loaded.bridgeManifest.validators.spend_channel.ref_validator.prune_packet_history).toEqual({
      script_hash: 'prune-hash',
      ref_utxo: { tx_hash: 'prune-tx', output_index: 10 },
    });
    expect(loaded.bridgeManifest.trace_registry).toEqual({
      address: 'trace-registry-address',
      shard_policy_id: 'trace-shard-policy',
      directory: {
        policy_id: 'trace-shard-policy',
        token_name: 'trace-directory',
      },
    });
  });

  it('normalizes a public manifest back into the internal deployment config', () => {
    const legacy = normalizeDeploymentConfig(buildDeploymentFixture(), {
      chain_id: 'cardano-devnet',
      network_magic: 42,
      network: 'Custom',
    });

    const manifestLoaded = normalizeBridgeManifestConfig(legacy.bridgeManifest);

    expect(manifestLoaded.deployment).toEqual(legacy.deployment);
    expect(bridgeManifestsEqual(manifestLoaded.bridgeManifest, legacy.bridgeManifest)).toBe(true);
  });

  it('rejects obsolete archive-NFT deployment fields rather than silently dropping them', () => {
    const current = buildDeploymentFixture();
    const identity = { chain_id: 'cardano-devnet', network_magic: 42, network: 'Custom' };
    expect(() =>
      normalizeDeploymentConfig(
        { ...current, validators: { ...current.validators, spendConsensusState: buildValidator('archive') } },
        identity,
      ),
    ).toThrow(/fresh proof-backed deployment is required/);
    const normalized = normalizeDeploymentConfig(current, {
      chain_id: 'cardano-devnet',
      network_magic: 42,
      network: 'Custom',
    });
    expect(() =>
      normalizeBridgeManifestConfig({
        ...normalized.bridgeManifest,
        validators: { ...normalized.bridgeManifest.validators, spend_consensus_state: {} },
      }),
    ).toThrow(/fresh proof-backed deployment is required/);
  });

  it('round-trips staged Tendermint session validators', () => {
    const staged = normalizeDeploymentConfig(buildStagedDeploymentFixture(), {
      chain_id: 'cardano-devnet',
      network_magic: 42,
      network: 'Custom',
    });

    expect(staged.deployment.validators.updateClient).toEqual({
      scriptHash: 'updateClient-hash',
      address: 'updateClient-address',
      refUtxo: { txHash: 'updateClient-tx', outputIndex: 1 },
    });
    expect(staged.bridgeManifest.validators.update_client).toEqual({
      script_hash: 'updateClient-hash',
      address: 'updateClient-address',
      ref_utxo: { tx_hash: 'updateClient-tx', output_index: 1 },
    });
    expect(staged.deployment.validators.spendTendermintUpdateSession).toEqual({
      scriptHash: 'spendTendermintUpdateSession-hash',
      address: 'spendTendermintUpdateSession-address',
      refUtxo: {
        txHash: 'spendTendermintUpdateSession-tx',
        outputIndex: 1,
      },
    });
    expect(staged.bridgeManifest.validators.mint_tendermint_update_session).toEqual({
      script_hash: 'mintTendermintUpdateSession-hash',
      address: 'mintTendermintUpdateSession-address',
      ref_utxo: {
        tx_hash: 'mintTendermintUpdateSession-tx',
        output_index: 1,
      },
    });

    const manifestLoaded = normalizeBridgeManifestConfig(staged.bridgeManifest);
    expect(manifestLoaded.deployment).toEqual(staged.deployment);
    expect(bridgeManifestsEqual(manifestLoaded.bridgeManifest, staged.bridgeManifest)).toBe(true);
  });

  it('retains all cached and staged scripts across both manifest formats', () => {
    const deployment = buildStagedDeploymentFixture();
    const roles = ['update', 'updateCore', 'generalUpdateCore', 'stagedUpdate', 'cacheSpend', 'cacheMint'];
    const cachedTendermint = {
      format: 'authenticated-validator-cache-v1',
      validators: Object.fromEntries(
        roles.map((role) => [
          role,
          role === 'stagedUpdate' ? deployment.validators.updateClient : buildValidator(role),
        ]),
      ),
    };
    const loaded = normalizeDeploymentConfig(
      { ...deployment, cachedTendermint },
      { chain_id: 'cardano-devnet', network_magic: 42, network: 'Custom' },
    );
    expect(loaded.deployment.cachedTendermint?.validators.cacheMint.scriptHash).toBe('cacheMint-hash');
    expect(normalizeBridgeManifestConfig(loaded.bridgeManifest).deployment).toEqual(loaded.deployment);
    for (const role of roles) {
      const incomplete = { ...cachedTendermint, validators: { ...cachedTendermint.validators, [role]: undefined } };
      expect(() =>
        normalizeDeploymentConfig(
          { ...deployment, cachedTendermint: incomplete },
          { chain_id: 'cardano-devnet', network_magic: 42, network: 'Custom' },
        ),
      ).toThrow();
    }
    expect(() =>
      normalizeDeploymentConfig(
        {
          ...deployment,
          cachedTendermint: {
            ...cachedTendermint,
            validators: { ...cachedTendermint.validators, stagedUpdate: buildValidator('another-staged-verifier') },
          },
        },
        { chain_id: 'cardano-devnet', network_magic: 42, network: 'Custom' },
      ),
    ).toThrow('different staged verifier');
  });

  it('rejects ordinary forwarding support without staged sessions', () => {
    const deployment = buildDeploymentFixture();
    const options = { chain_id: 'cardano-devnet', network_magic: 42, network: 'Custom' as const };
    expect(() =>
      normalizeDeploymentConfig(
        {
          ...deployment,
          validators: { ...deployment.validators, updateClient: buildValidator('updateClient') },
        },
        options,
      ),
    ).toThrow('Ordinary client forwarding requires staged Tendermint sessions');
    const manifest = normalizeDeploymentConfig(deployment, options).bridgeManifest;
    expect(() =>
      normalizeBridgeManifestConfig({
        ...manifest,
        validators: { ...manifest.validators, update_client: manifest.validators.recover_client },
      }),
    ).toThrow('Ordinary client forwarding requires staged Tendermint sessions');
  });

  it('accepts legacy deployments without Tendermint session validators', () => {
    const legacy = normalizeDeploymentConfig(buildDeploymentFixture(), {
      chain_id: 'cardano-devnet',
      network_magic: 42,
      network: 'Custom',
    });

    expect(legacy.deployment.validators.spendTendermintUpdateSession).toBeUndefined();
    expect(legacy.deployment.validators.mintTendermintUpdateSession).toBeUndefined();
    expect(legacy.bridgeManifest.validators.spend_tendermint_update_session).toBeUndefined();
    expect(legacy.bridgeManifest.validators.mint_tendermint_update_session).toBeUndefined();
  });

  it('rejects deployment configurations with only one Tendermint session validator', () => {
    const staged = buildStagedDeploymentFixture();
    const { mintTendermintUpdateSession: _mintSession, ...withoutMintSession } = staged.validators;
    const { spendTendermintUpdateSession: _spendSession, ...withoutSpendSession } = staged.validators;

    expect(() =>
      normalizeDeploymentConfig(
        { ...staged, validators: withoutMintSession },
        { chain_id: 'cardano-devnet', network_magic: 42, network: 'Custom' },
      ),
    ).toThrow('staged Tendermint spend and mint session validators must be configured together');
    expect(() =>
      normalizeDeploymentConfig(
        { ...staged, validators: withoutSpendSession },
        { chain_id: 'cardano-devnet', network_magic: 42, network: 'Custom' },
      ),
    ).toThrow('staged Tendermint spend and mint session validators must be configured together');
  });

  it('rejects public manifests with only one Tendermint session validator', () => {
    const staged = normalizeDeploymentConfig(buildStagedDeploymentFixture(), {
      chain_id: 'cardano-devnet',
      network_magic: 42,
      network: 'Custom',
    }).bridgeManifest;
    const { mint_tendermint_update_session: _mintSession, ...withoutMintSession } = staged.validators;
    const { spend_tendermint_update_session: _spendSession, ...withoutSpendSession } = staged.validators;

    expect(() => normalizeBridgeManifestConfig({ ...staged, validators: withoutMintSession })).toThrow(
      'staged Tendermint spend and mint session validators must be configured together',
    );
    expect(() => normalizeBridgeManifestConfig({ ...staged, validators: withoutSpendSession })).toThrow(
      'staged Tendermint spend and mint session validators must be configured together',
    );
  });

  it('keeps deployment configurations without a recovery validator loadable', () => {
    const current = buildDeploymentFixture();
    const { recoverClient: _recoverClient, ...legacyValidators } = current.validators;

    const loaded = normalizeDeploymentConfig(
      { ...current, validators: legacyValidators },
      {
        chain_id: 'cardano-devnet',
        network_magic: 42,
        network: 'Custom',
      },
    );

    expect(loaded.deployment.validators.recoverClient).toBeUndefined();
    expect(loaded.bridgeManifest.validators.recover_client).toBeUndefined();
  });

  it('keeps manifests without a recovery validator loadable', () => {
    const current = normalizeDeploymentConfig(buildDeploymentFixture(), {
      chain_id: 'cardano-devnet',
      network_magic: 42,
      network: 'Custom',
    }).bridgeManifest;
    const { recover_client: _recoverClient, ...legacyValidators } = current.validators;

    const loaded = normalizeBridgeManifestConfig({
      ...current,
      validators: legacyValidators,
    });

    expect(loaded.deployment.validators.recoverClient).toBeUndefined();
    expect(loaded.bridgeManifest.validators.recover_client).toBeUndefined();
  });

  it('defaults a proof-backed deployment without a packet codec to legacy packet encoding', () => {
    const { ics20PacketCodec: _codec, ...deploymentWithoutCodec } = buildDeploymentFixture();

    const loaded = normalizeDeploymentConfig(deploymentWithoutCodec, {
      chain_id: 'cardano-devnet',
      network_magic: 42,
      network: 'Custom',
    });

    expect(loaded.deployment.ics20PacketCodec).toBe(ICS20_PACKET_CODEC.LEGACY);
    expect(loaded.bridgeManifest.ics20_packet_codec).toBe(ICS20_PACKET_CODEC.LEGACY);
  });

  it('defaults a proof-backed schema-v4 manifest without a packet codec to legacy packet encoding', () => {
    const current = normalizeDeploymentConfig(buildDeploymentFixture(), {
      chain_id: 'cardano-devnet',
      network_magic: 42,
      network: 'Custom',
    });
    const { ics20_packet_codec: _codec, ...legacyManifest } = current.bridgeManifest;

    const loaded = normalizeBridgeManifestConfig(legacyManifest);

    expect(loaded.deployment.ics20PacketCodec).toBe(ICS20_PACKET_CODEC.LEGACY);
    expect(loaded.bridgeManifest.ics20_packet_codec).toBe(ICS20_PACKET_CODEC.LEGACY);
  });

  it('rejects unknown codec capabilities', () => {
    const current = normalizeDeploymentConfig(buildDeploymentFixture(), {
      chain_id: 'cardano-devnet',
      network_magic: 42,
      network: 'Custom',
    });

    expect(() =>
      normalizeBridgeManifestConfig({
        ...current.bridgeManifest,
        ics20_packet_codec: 'future-codec',
      }),
    ).toThrow('Invalid bridge config: "ics20_packet_codec"');
  });

  it('rejects bridge-manifest.json files without a deployment timestamp', () => {
    const { deployedAt: _deployedAt, ...deploymentWithoutTimestamp } = buildDeploymentFixture();

    expect(() =>
      normalizeDeploymentConfig(deploymentWithoutTimestamp, {
        chain_id: 'cardano-devnet',
        network_magic: 42,
        network: 'Custom',
      }),
    ).toThrow('Invalid bridge config: "deployedAt" must be a non-empty string');
  });

  it('rejects bridge manifests without deployed_at', () => {
    const legacy = normalizeDeploymentConfig(buildDeploymentFixture(), {
      chain_id: 'cardano-devnet',
      network_magic: 42,
      network: 'Custom',
    });

    const { deployed_at: _deployedAt, ...legacyManifest } = legacy.bridgeManifest;

    expect(() => normalizeBridgeManifestConfig(legacyManifest)).toThrow(
      'Invalid bridge config: "deployed_at" must be a non-empty string',
    );
  });

  it('rejects bridge manifests with an old schema version', () => {
    const legacy = normalizeDeploymentConfig(buildDeploymentFixture(), {
      chain_id: 'cardano-devnet',
      network_magic: 42,
      network: 'Custom',
    });

    expect(() =>
      normalizeBridgeManifestConfig({
        ...legacy.bridgeManifest,
        schema_version: 3,
      }),
    ).toThrow('Invalid bridge config: "schema_version" must be 6');
  });

  it('retains voucher metadata for maintenance and exposes its address for discovery', () => {
    const current = normalizeDeploymentConfig(buildDeploymentFixture(), {
      chain_id: 'cardano-devnet',
      network_magic: 42,
      network: 'Custom',
    });

    const legacyManifest = {
      ...current.bridgeManifest,
      schema_version: 6,
      validators: {
        ...current.bridgeManifest.validators,
        voucher_metadata: {
          script_hash: 'legacy-voucher-metadata-hash',
          address: 'voucher-metadata-address',
          ref_utxo: {
            tx_hash: 'legacy-voucher-metadata-tx',
            output_index: 12,
          },
        },
      },
    };

    const loaded = normalizeBridgeManifestConfig(legacyManifest);

    expect(loaded.deployment.validators.voucherMetadata).toEqual({
      address: 'voucher-metadata-address',
      scriptHash: 'legacy-voucher-metadata-hash',
      refUtxo: { txHash: 'legacy-voucher-metadata-tx', outputIndex: 12 },
    });
    expect(loaded.bridgeManifest.validators.voucher_metadata).toEqual({
      address: 'voucher-metadata-address',
    });
  });

  it('uses the public manifest as the startup source', () => {
    const legacy = normalizeDeploymentConfig(buildDeploymentFixture(), {
      chain_id: 'cardano-devnet',
      network_magic: 42,
      network: 'Custom',
    });
    const fs = {
      readFileSync: jest.fn().mockReturnValue(JSON.stringify(legacy.bridgeManifest)),
    };

    const loaded = loadBridgeConfigFromEnv(
      {
        BRIDGE_MANIFEST_PATH: '/tmp/bridge-manifest.json',
      },
      fs,
    );

    expect(fs.readFileSync).toHaveBeenCalledWith('/tmp/bridge-manifest.json', 'utf8');
    expect(loaded.deployment).toEqual(legacy.deployment);
  });

  it.each([{}, { BRIDGE_MANIFEST_PATH: '' }])('rejects startup without a manifest: %j', (env) => {
    const fs = { readFileSync: jest.fn() };
    expect(() => loadBridgeConfigFromEnv(env, fs)).toThrow(/BRIDGE_MANIFEST_PATH/);
    expect(fs.readFileSync).not.toHaveBeenCalled();
  });
});

describe('single governed deployment model', () => {
  it('rejects missing governance configuration at both normalization boundaries', () => {
    const handler = buildDeploymentFixture();
    expect(() => normalizeDeploymentConfig({ ...handler, migration: undefined }, { chain_id: 'devnet', network_magic: 42, network: 'Custom' })).toThrow('Unsupported or incomplete migration manifest');
    const manifest = normalizeDeploymentConfig(handler, { chain_id: 'devnet', network_magic: 42, network: 'Custom' }).bridgeManifest;
    expect(() => normalizeBridgeManifestConfig({ ...manifest, migration: undefined })).toThrow('Unsupported or incomplete migration manifest');
  });
  it.each(['legacy', 'upgradeable'])('rejects the removed deployment switch %s', (mode) => {
    expect(() => loadBridgeConfigFromEnv({ IBC_DEPLOYMENT_MODE: mode, BRIDGE_MANIFEST_PATH: 'fixture.json' }, { readFileSync: () => '' })).toThrow('IBC_DEPLOYMENT_MODE was removed');
  });
  it.each(['cardano-ibc-compatible-v3', 'cardano-ibc-compatible-v4', 'cardano-ibc-compatible-v5'])('rejects artifacts from the old contract profile %s', (profile) => {
    const handler = buildDeploymentFixture();
    expect(() => normalizeDeploymentConfig({ ...handler, migration: { ...handler.migration, profile } }, { chain_id: 'devnet', network_magic: 42, network: 'Custom' })).toThrow('Unsupported or incomplete migration manifest');
  });
  it('publishes the same governed configuration to the SDK', async () => {
    const { normalizeBridgeManifest } = await import('@cardano-ibc/tx-builder-runtime');
    const manifest = normalizeDeploymentConfig(buildDeploymentFixture(), { chain_id: 'devnet', network_magic: 42, network: 'Custom' }).bridgeManifest;
    expect(normalizeBridgeManifest(manifest).deployment.migration.profile).toBe('cardano-ibc-forwarding-v1');
  });
});
