import { ChildProcess, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { encodeCanonical } from 'cbor';
import { bech32 } from 'bech32';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync, copyFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { Cbor, CborArray, CborBytes, CborUInt } from '@harmoniclabs/cbor';
import {
  ClientState,
  ConsensusState,
  ProbabilisticHeader,
} from '@cardano-ibc/proto-types/ibc/lightclients/probabilistic/v1/probabilistic';
import { QueryNewClientRequest, QueryNewClientResponse } from '@cardano-ibc/proto-types/ibc/core/client/v1/query';
import { MAX_STAKE_ENTRIES, QueryService } from '../services/query.service';
import { ICS23MerkleTree } from '../../shared/helpers/ics23-merkle-tree';
import { serializeExistenceProof } from '../../shared/helpers/ics23-proof-serialization';
import { queryPraosNoncesAtPoint } from '../../shared/helpers/ogmios';

// These integration cases start a real Mithril aggregator and Go preparer.
jest.setTimeout(30_000);

jest.mock('../../shared/helpers/ogmios', () => ({
  ...jest.requireActual('../../shared/helpers/ogmios'),
  queryPraosNoncesAtPoint: jest.fn(),
}));

let directory: string;
const originalEnvironment = process.env;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'cardano-initialization-'));
  process.env = { ...originalEnvironment, CONSENSUS_HISTORY_CACHE_DIR: directory };
});
afterEach(() => {
  process.env = originalEnvironment;
  rmSync(directory, { recursive: true, force: true });
});

// A local Mithril network certifies each test's initial stake table, because
// a client starts only from Mithril-certified stake.
let aggregatorBinary: string;
const aggregators: ChildProcess[] = [];
beforeAll(() => {
  aggregatorBinary = join(mkdtempSync(join(tmpdir(), 'mithril-test-aggregator-')), 'aggregator');
  const result = spawnSync('go', ['build', '-o', aggregatorBinary, './mithril/mithriltest/cmd/aggregator'], {
    cwd: resolve(__dirname, '../../../../../cosmos/cardano-probabilistic-light-client-core'),
    env: { ...process.env, GOWORK: 'off', CGO_ENABLED: '1' },
    encoding: 'utf8',
  });
  if (result.status !== 0) throw new Error(`Building the test Mithril aggregator failed: ${result.stderr}`);
}, 300_000);
afterEach(() => aggregators.splice(0).forEach((child) => child.kill()));

function localAggregator(epoch: bigint, table: { pool_id: string; stake: bigint }[]): Promise<string> {
  const child = spawn(aggregatorBinary, [], { stdio: ['pipe', 'pipe', 'inherit'] });
  aggregators.push(child);
  const distribution = table.map((row) => `${JSON.stringify(row.pool_id)}:${row.stake.toString()}`).join(',');
  child.stdin!.end(`{"epoch":${epoch.toString()},"stake_distribution":{${distribution}}}`);
  return new Promise((accept, reject) => {
    child.stdout!.once('data', (data) => accept(String(data).trim()));
    child.once('exit', (code) => reject(new Error(`The test Mithril aggregator exited with ${code}`)));
  });
}

function blockHeader(block: { height: number; slotNo: bigint }, previousHash: Uint8Array) {
  return Cbor.encode(
    new CborArray([
      new CborArray([new CborUInt(BigInt(block.height)), new CborUInt(block.slotNo), new CborBytes(previousHash)]),
    ]),
  ).toBuffer();
}

async function setup(network = 'Preview', stakeRows = 13, { mithril = true, fullTurnover = false, poolPrefix = '' } = {}) {
  const raw = JSON.parse(
    gunzipSync(
      readFileSync(
        resolve(
          __dirname,
          '../../../../../cosmos/cardano-probabilistic-light-client-core/testdata/native-boundary-control.json.gz',
        ),
      ),
    ).toString(),
  );
  for (const field of ['trusting_period', 'max_clock_drift'])
    raw.client[field] = { seconds: String(BigInt(raw.client[field]) / 1_000_000_000n), nanos: 0 };
  const client = ClientState.fromJSON(raw.client);
  const consensus = ConsensusState.fromJSON(raw.consensus);
  // Current producers and the previous five epochs use disjoint pool IDs.
  const registeredPools = fullTurnover ? 6 * stakeRows : stakeRows;
  const registry = client.latest_checkpoint_pool_registry!;
  for (let index = client.epoch_stake_distribution.length; index < registeredPools; index++) {
    const key = createHash('sha256').update(`initial-pool-${poolPrefix}${index}`).digest();
    const binding = { pool_id: bech32.encode('pool', bech32.toWords(key.subarray(0, 28))), vrf_key_hash: key, first_registration_slot: 1n };
    registry.pools.push({ registration: binding, registered: true, pending_vrf_key_hash: new Uint8Array(), pending_effective_epoch: 0n, retirement_epoch: 0n });
    registry.mark.push(binding);
    registry.effective.push(binding);
    if (index < stakeRows) {
      const stake = fullTurnover ? 1_234_567_890_123n : 1n;
      client.epoch_stake_distribution.push({ ...binding, stake, relative_stake_numerator: 1n, relative_stake_denominator: 1n });
    }
  }
  const counters = new Map<string, bigint>();
  if (fullTurnover) {
    for (const pool of registry.pools) {
      pool.pending_vrf_key_hash = createHash('sha256').update(pool.registration!.vrf_key_hash).digest();
      pool.pending_effective_epoch = client.current_epoch + 1n;
      counters.set(pool.registration!.pool_id, 1n);
    }
    registry.mark = registry.mark.map((binding) => ({
      ...binding,
      vrf_key_hash: createHash('sha256').update(binding.pool_id).digest(),
    }));
    client.latest_checkpoint_pool_production!.pools = registry.effective.map((binding, index) => ({
      pool_id: binding.pool_id,
      produced_current_epoch: index < stakeRows,
      completed_epochs_bitmap: index < stakeRows ? 0 : 1 << (Math.floor(index / stakeRows) - 1),
    }));
  }
  const total = client.epoch_stake_distribution.reduce((sum, row) => sum + row.stake, 0n);
  client.epoch_stake_distribution.forEach((row) => { row.relative_stake_numerator = row.stake; row.relative_stake_denominator = total; });
  client.epoch_contexts[0].stake_distribution = client.epoch_stake_distribution;
  const block = {
    height: Number(client.latest_checkpoint_height!.revision_height),
    hash: client.latest_checkpoint_block_hash,
    slotNo: client.latest_checkpoint_slot,
    epochNo: Number(client.current_epoch),
    timestampUnixNs: client.latest_checkpoint_timestamp,
  };
  const context = client.epoch_contexts[0];
  const mithrilEndpoint = mithril ? await localAggregator(client.current_epoch, context.stake_distribution) : undefined;
  const values = {
    mithrilEndpoint,
    cardanoChainId: client.chain_id,
    cardanoNetwork: network,
    ogmiosEndpoint: 'ws://operator-node',
    cardanoClientTrustingPeriodSeconds: 172800,
    cardanoClientMaxClockDriftSeconds: Number(client.max_clock_drift!.seconds),
    cardanoRandomnessStabilisationWindowSlots: client.randomness_stabilisation_window_slots.toString(),
    deployment: {
      packetState: { state: { scriptHash: Buffer.from(client.packet_lane_policy_id).toString('hex') } },
      hostStateNFT: {
        policyId: Buffer.from(client.host_state_nft_policy_id).toString('hex'),
        name: Buffer.from(client.host_state_nft_token_name).toString('hex'),
      },
    },
  };
  const history = {
    findLatestBlock: jest.fn().mockResolvedValue(block),
    findBlockByHeight: jest.fn().mockResolvedValue(block),
    findHostStateUtxoAtOrBeforeBlockNo: jest.fn().mockResolvedValue({ datum: 'host-state', blockNo: block.height }),
    findEpochContextAtBlock: jest.fn().mockResolvedValue({
      epoch: block.epochNo,
      stakeDistribution: context.stake_distribution.map((r) => ({
        poolId: r.pool_id,
        stake: r.stake,
        vrfKeyHash: Buffer.from(r.vrf_key_hash).toString('hex'),
        relativeStakeNumerator: r.relative_stake_numerator,
        relativeStakeDenominator: r.relative_stake_denominator,
        firstRegistrationSlot: r.first_registration_slot,
      })),
      verificationContext: {
        epochNonce: Buffer.from(context.epoch_nonce).toString('hex'),
        slotsPerKesPeriod: Number(context.slots_per_kes_period),
        maxKesEvolutions: Number(client.max_kes_evolutions),
        slotLengthNs: client.slot_length_ns,
        currentEpochStartSlot: context.epoch_start_slot,
        currentEpochEndSlotExclusive: context.epoch_end_slot_exclusive,
        activeSlotCoefficientNumerator: client.active_slot_coefficient_numerator,
        activeSlotCoefficientDenominator: client.active_slot_coefficient_denominator,
      },
    }),
    findInitialPoolRegistryAtBlock: jest.fn().mockResolvedValue(client.latest_checkpoint_pool_registry),
    findObservedPoolProductionAtBlock: jest.fn().mockResolvedValue(client.latest_checkpoint_pool_production),
    findOperationalCertificateCountersAtBlock: jest.fn().mockResolvedValue(counters),
    findDescendantBlocks: jest.fn().mockRejectedValue(new Error('Creation must not require settlement descendants')),
  };
  const nonce = client.latest_checkpoint_nonce_state!;
  jest.mocked(queryPraosNoncesAtPoint).mockResolvedValue(nonce as never);
  const lucid = {
    decodeDatum: jest
      .fn()
      .mockResolvedValue({ state: { ibc_state_root: Buffer.from(consensus.ibc_state_root).toString('hex') } }),
    LucidImporter: {
      SLOT_CONFIG_NETWORK: {
        [network]: {
          zeroTime: Number(client.system_start_unix_ns / 1_000_000n),
          slotLength: Number(client.slot_length_ns / 1_000_000n),
        },
      },
    },
  };
  const mini = {
    fetchBlockCbor: jest.fn().mockResolvedValue(Buffer.alloc(0)),
    extractBlockHeaderCbor: jest.fn().mockReturnValue(blockHeader(block, nonce.last_applied_block_nonce)),
  };
  const packet = { snapshot: jest.fn().mockResolvedValue(consensus.packet_state_snapshot) };
  const create = () =>
    new QueryService(
      {} as never,
      { get: (key: keyof typeof values) => values[key] } as never,
      lucid as never,
      {} as never,
      history as never,
      mini as never,
      {} as never,
      {} as never,
      {} as never,
      packet as never,
      undefined,
      { getCardanoStakeDistributionByEpoch: async (epoch: number) => {
        const response = await fetch(`${mithrilEndpoint}/artifact/cardano-stake-distribution/epoch/${epoch}`);
        return response.status === 404 ? undefined : response.json();
      } } as never,
    );
  return { service: create(), create, history, block, nonce, lucid, mini, packet };
}

it.each(['Custom', 'Preview'])(
  'creates a shared-storage client on %s without an operator file or settlement descendants',
  async (network) => {
    const { service, history, block } = await setup(network);
    const response = await service.queryNewClient(QueryNewClientRequest.fromPartial({ height: 0n }));
    const client = ClientState.decode(response.client_state!.value);
    const consensus = ConsensusState.decode(response.consensus_state!.value);
    expect(client.storage_version).toBe(3);
    expect(client.bootstrap_pending).toBe(true);
    expect(client.mithril_epoch).toBe(client.current_epoch - 1n);
    expect(client.latest_height!.revision_height).toBe(BigInt(block.height));
    expect(client.epoch_stake_distribution).toEqual([]);
    expect(consensus.packet_state_snapshot).toHaveLength(0);
    expect(response.client_state!.value.length).toBeLessThanOrEqual(4096);
    expect(response.consensus_state!.value.length).toBeLessThanOrEqual(1024);
    expect(response.initialization_message).toBeUndefined();
    expect(history.findDescendantBlocks).not.toHaveBeenCalled();
    expect(history.findHostStateUtxoAtOrBeforeBlockNo).toHaveBeenCalledWith(BigInt(block.height));
  },
);

it('uses the configured Mithril budget when preparing a bootstrap', async () => {
  const { service } = await setup();
  const request = QueryNewClientRequest.fromPartial({ height: 0n });
  process.env.CARDANO_MITHRIL_PREPARATION_GAS_LIMIT = '1';
  await expect(service.queryNewClient(request)).rejects.toThrow('Mithril verification exceeds the operation gas budget');
  process.env.CARDANO_MITHRIL_PREPARATION_GAS_LIMIT = '60000000';
  const response = await service.queryNewClient(request);
  expect(ClientState.decode(response.client_state!.value).bootstrap_pending).toBe(true);
});

it('resumes a 5376-row initialization and exposes each bounded import through completion', async () => {
  const { service, create, history, block } = await setup('Preview', MAX_STAKE_ENTRIES, { fullTurnover: true });
  const initial = await service.queryNewClient(QueryNewClientRequest.fromPartial({ height: 0n }));
  const records = [Buffer.from(QueryNewClientResponse.encode(initial).finish()).toString('base64')];
  const restarted = create();
  history.findEpochContextAtBlock.mockRejectedValue(new Error('The original node point is no longer available'));
  history.findHostStateUtxoAtOrBeforeBlockNo.mockRejectedValue(new Error('Do not reread prepared HostState history'));
  for (let sequence = 1; sequence <= 4096; sequence++) {
    const request = QueryNewClientRequest.fromPartial({
      height: BigInt(block.height),
      initialization_sequence: sequence,
    });
    const response = await restarted.queryNewClient(request);
    expect(response.client_state!.type_url).toBe(initial.client_state!.type_url);
    expect(Buffer.from(response.client_state!.value).equals(initial.client_state!.value)).toBe(true);
    const retry = await restarted.queryNewClient(request);
    expect(retry.initialization_message!.type_url).toBe(response.initialization_message!.type_url);
    expect(Buffer.from(retry.initialization_message!.value).equals(response.initialization_message!.value)).toBe(true);
    const chunk = ProbabilisticHeader.decode(response.initialization_message!.value).observation_chunk!;
    expect(chunk.sequence).toBe(sequence);
    expect(response.initialization_message!.value.length).toBeLessThan(900000);
    records.push(Buffer.from(QueryNewClientResponse.encode(response).finish()).toString('base64'));
    if (chunk.operation === 11) break;
    expect(chunk.operation).toBe(10);
  }
  const last = QueryNewClientResponse.decode(Buffer.from(records[records.length - 1], 'base64'));
  const completion = ProbabilisticHeader.decode(last.initialization_message!.value).observation_chunk!;
  expect(completion.operation).toBe(11);
  // The final import carries the certificate of the initial stake table.
  expect(JSON.parse(Buffer.from(completion.objects).toString()).protocol_message.message_parts.current_epoch).toBe(
    (ClientState.decode(initial.client_state!.value).current_epoch - 1n).toString(),
  );
  expect(history.findEpochContextAtBlock).toHaveBeenCalledTimes(1);
  expect(history.findHostStateUtxoAtOrBeforeBlockNo).toHaveBeenCalledTimes(1);
  if (process.env.CLIENT_INITIALIZATION_FIXTURE)
    writeFileSync(process.env.CLIENT_INITIALIZATION_FIXTURE, JSON.stringify(records));
}, 60_000);

it('does not reuse a prepared plan when the canonical block changes', async () => {
  const { service, history, block } = await setup();
  await service.queryNewClient(QueryNewClientRequest.fromPartial({ height: 0n }));
  history.findBlockByHeight.mockResolvedValue({ ...block, hash: 'ab'.repeat(32) });
  history.findHostStateUtxoAtOrBeforeBlockNo.mockResolvedValue(undefined);
  await expect(service.queryNewClient(QueryNewClientRequest.fromPartial({
    height: BigInt(block.height), initialization_sequence: 1,
  }))).rejects.toThrow('HostState UTxO does not exist');
  expect(history.findHostStateUtxoAtOrBeforeBlockNo).toHaveBeenCalledTimes(2);
});

it('prepares a checkpoint larger than 32 MiB with retained pools outside the election table', async () => {
  const { service, history, block } = await setup();
  const registry = await history.findInitialPoolRegistryAtBlock();
  for (let index = registry.pools.length; index < 48_000; index++) {
    const key = createHash('sha256').update(`retained-pool-${index}`).digest();
    const binding = {
      pool_id: bech32.encode('pool', bech32.toWords(key.subarray(0, 28))),
      vrf_key_hash: key,
      first_registration_slot: 1n,
    };
    registry.pools.push({
      registration: binding, registered: true, pending_vrf_key_hash: new Uint8Array(),
      pending_effective_epoch: 0n, retirement_epoch: 0n,
    });
    registry.mark.push(binding);
    registry.effective.push(binding);
  }
  const initial = await service.queryNewClient(QueryNewClientRequest.fromPartial({ height: 0n }));
  expect(ClientState.decode(initial.client_state!.value).bootstrap_pending).toBe(true);
  const cache = join(directory, 'client-initialization', 'v3');
  const plan = JSON.parse(readFileSync(join(cache, readdirSync(cache)[0]), 'utf8'));
  const final = await service.queryNewClient(QueryNewClientRequest.fromPartial({
    height: BigInt(block.height), initialization_sequence: plan.imports.length,
  }));
  expect(ProbabilisticHeader.decode(final.initialization_message!.value).observation_chunk!.operation).toBe(11);
}, 120_000);

it('reports the preparer input limit when the child closes stdin mid-write', async () => {
  const { encodeInitialClient } = await import('../services/client-initialization');
  // Base64 encoding this snapshot alone exceeds the 64 MiB preparer input.
  const consensus = ConsensusState.fromPartial({ packet_state_snapshot: new Uint8Array(50 * 1024 * 1024) });
  await expect(encodeInitialClient(ClientState.fromPartial({}), consensus, '')).rejects.toThrow(
    'checkpoint preparation input exceeds 67108864 bytes',
  );
});

it('refuses to prepare a client without a Mithril aggregator', async () => {
  const { service, history } = await setup('Preview', 13, { mithril: false });
  await expect(service.queryNewClient(QueryNewClientRequest.fromPartial({ height: 0n }))).rejects.toThrow(
    'requires MITHRIL_ENDPOINT',
  );
  expect(history.findEpochContextAtBlock).not.toHaveBeenCalled();
});

it('does not query ledger context before this instance has a HostState UTxO', async () => {
  const { service, history } = await setup();
  history.findHostStateUtxoAtOrBeforeBlockNo.mockResolvedValue(undefined);
  await expect(service.queryNewClient(QueryNewClientRequest.fromPartial({ height: 1n }))).rejects.toThrow(
    'HostState UTxO does not exist',
  );
  expect(history.findEpochContextAtBlock).not.toHaveBeenCalled();
  expect(history.findInitialPoolRegistryAtBlock).not.toHaveBeenCalled();
});

function planIdentity(client: ClientState) {
  return `${client.chain_id}:${Buffer.from(client.host_state_nft_policy_id).toString('hex')}.${Buffer.from(client.host_state_nft_token_name).toString('hex')}:${client.latest_checkpoint_block_hash}:${client.trusting_period!.seconds}:${client.max_clock_drift!.seconds}:${client.randomness_stabilisation_window_slots}`;
}

it('selects the committed import when a migrated and a fresh client share a height', async () => {
  const { service, block } = await setup('Preview', 655);
  await service.queryNewClient(QueryNewClientRequest.fromPartial({ height: 0n }));
  const generated = join(directory, 'client-initialization', 'v3');
  const prior = JSON.parse(readFileSync(join(generated, readdirSync(generated)[0]), 'utf8'));
  const client = ClientState.decode(Buffer.from(prior.client_state, 'base64'));
  client.storage_version = 2;
  prior.client_state = Buffer.from(ClientState.encode(client).finish()).toString('base64');

  // Recreate the version 2 disk layout on a new mount with no process cache.
  rmSync(directory, { recursive: true });
  directory = mkdtempSync(join(tmpdir(), 'migrated-gateway-'));
  process.env.CONSENSUS_HISTORY_CACHE_DIR = directory;
  const root = join(directory, 'client-initialization');
  mkdirSync(root);
  const key = createHash('sha256').update(root + planIdentity(client)).digest('hex');
  const path = join(root, `${key}.json`);
  const original = JSON.stringify(prior);
  writeFileSync(path, original);

  const { service: gateway, history } = await setup('Preview', 13);
  const request = (sequence: number, commitment: Uint8Array) => QueryNewClientRequest.decode(
    QueryNewClientRequest.encode(QueryNewClientRequest.fromPartial({
      height: BigInt(block.height), initialization_sequence: sequence, initialization_commitment: commitment,
    })).finish(),
  );
  const next = (plan: typeof prior, sequence: number) =>
    ProbabilisticHeader.decode(Buffer.from(plan.imports[sequence - 2], 'base64')).observation_chunk!.evidence_digest;
  const resumed = await gateway.queryNewClient(request(2, next(prior, 2)));
  const migrated = ClientState.decode(resumed.client_state!.value);
  expect(migrated.storage_version).toBe(3);
  expect(migrated.checkpoint_reference).toEqual(client.checkpoint_reference);
  expect(Buffer.from(resumed.initialization_message!.value).toString('base64')).toBe(prior.imports[1]);
  expect(history.findEpochContextAtBlock).not.toHaveBeenCalled();

  const fresh = await gateway.queryNewClient(QueryNewClientRequest.fromPartial({ height: BigInt(block.height) }));
  expect(ClientState.decode(fresh.client_state!.value).checkpoint_reference).not.toEqual(client.checkpoint_reference);
  const currentDir = join(root, 'v3');
  const current = JSON.parse(readFileSync(join(currentDir, readdirSync(currentDir)[0]), 'utf8'));
  const currentStep = await gateway.queryNewClient(request(2, next(current, 2)));
  expect(Buffer.from(currentStep.initialization_message!.value).toString('base64')).toBe(current.imports[1]);
  const final = await gateway.queryNewClient(request(prior.imports.length, next(prior, prior.imports.length)));
  expect(Buffer.from(final.initialization_message!.value).toString('base64')).toBe(prior.imports.at(-1));
  expect(readFileSync(path, 'utf8')).toBe(original);
  await expect(gateway.queryNewClient(request(0, next(prior, 2)))).rejects.toThrow('initialization commitment');
  await expect(gateway.queryNewClient(request(2, new Uint8Array(31)))).rejects.toThrow('initialization commitment');
  await expect(gateway.queryNewClient(request(2, next(prior, 3)))).rejects.toThrow('No matching bootstrap import');

  // After losing the old cache, never send a different plan to the pending client.
  rmSync(path);
  await jest.isolateModulesAsync(async () => {
    const { initialClientPlan } = await import('../services/client-initialization');
    const build = jest.fn();
    await expect(initialClientPlan(planIdentity(client), build, 2, next(prior, 2))).rejects.toThrow(
      'Restore the original Gateway initialization cache',
    );
    expect(build).not.toHaveBeenCalled();
  });
});

it('reloads the initial point from disk after the Gateway process loses its memory cache', async () => {
  const { service } = await setup();
  const response = await service.queryNewClient(QueryNewClientRequest.fromPartial({ height: 0n }));
  const client = ClientState.decode(response.client_state!.value);
  const identity = planIdentity(client);
  await jest.isolateModulesAsync(async () => {
    const { initialClientPlan } = await import('../services/client-initialization');
    const rebuild = jest.fn().mockRejectedValue(new Error('The old node point has been pruned'));
    const plan = await initialClientPlan(identity, rebuild);
    expect(Buffer.from(plan.client_state, 'base64')).toEqual(Buffer.from(response.client_state!.value));
    expect(rebuild).not.toHaveBeenCalled();
  });
});

it('creates a fresh client after losing the Gateway volume and the original ledger point', async () => {
  const { service, create, history, block, nonce, lucid, mini, packet } = await setup('Preview', 256);
  const request = (height: number, sequence = 0) =>
    QueryNewClientRequest.fromPartial({ height: BigInt(height), initialization_sequence: sequence });
  const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
  const start = async (gateway: QueryService) => {
    const reply = await gateway.queryNewClient(request(0));
    return { client: base64(reply.client_state!.value), consensus: base64(reply.consensus_state!.value) };
  };
  const abandoned = await start(service);
  const firstImport = (await service.queryNewClient(request(block.height, 1))).initialization_message!.value;
  expect(ProbabilisticHeader.decode(firstImport).observation_chunk!.operation).toBe(10);

  // A new empty mount also prevents a hit in the process cache keyed by directory.
  rmSync(directory, { recursive: true });
  directory = mkdtempSync(join(tmpdir(), 'replacement-gateway-'));
  process.env.CONSENSUS_HISTORY_CACHE_DIR = directory;
  const fresh = create();
  jest.mocked(queryPraosNoncesAtPoint).mockImplementation(async (_, point) => {
    if (point.hash === block.hash) throw new Error('The original ledger point has been pruned');
    return nonce as never;
  });
  await expect(fresh.queryNewClient(request(block.height, 2))).rejects.toThrow('original ledger point has been pruned');

  // Give the next checkpoint a real membership proof for the SDK replay.
  const next = {
    ...block,
    height: block.height + 1,
    slotNo: block.slotNo + 20n,
    timestampUnixNs: block.timestampUnixNs + 20_000_000_000n,
    hash: 'ab'.repeat(32),
  };
  history.findLatestBlock.mockResolvedValue(next);
  history.findBlockByHeight.mockImplementation(async (height) => (height === BigInt(block.height) ? block : next));
  history.findHostStateUtxoAtOrBeforeBlockNo.mockResolvedValue({ datum: 'host-state', blockNo: next.height });
  mini.extractBlockHeaderCbor.mockReturnValue(blockHeader(next, Buffer.from(block.hash, 'hex')));
  const key = 'nextSequenceRecv/ports/transfer/channels/channel-0';
  const tree = new ICS23MerkleTree();
  tree.set(key, '07');
  lucid.decodeDatum.mockResolvedValue({ state: { ibc_state_root: tree.getRoot() } });
  packet.snapshot.mockResolvedValue(
    encodeCanonical({
      Height: next.height,
      BlockHash: next.hash,
      HostTxHash: '33'.repeat(32),
      HostOutputIndex: 0,
      HostRoot: Buffer.from(tree.getRoot(), 'hex'),
      Lanes: {},
    }),
  );
  const replacement = await start(fresh);
  const imports: string[] = [];
  let complete = false;
  for (let sequence = 1; sequence <= 4096; sequence++) {
    const reply = await fresh.queryNewClient(request(next.height, sequence));
    const message = reply.initialization_message!.value;
    imports.push(base64(message));
    complete = ProbabilisticHeader.decode(message).observation_chunk!.operation === 11;
    if (complete) break;
  }
  expect(complete).toBe(true);
  if (process.env.CLIENT_REPLACEMENT_FIXTURE) {
    writeFileSync(
      process.env.CLIENT_REPLACEMENT_FIXTURE,
      JSON.stringify({
        abandoned: { ...abandoned, imports: [base64(firstImport)] },
        replacement: { ...replacement, imports },
        key,
        proof: base64(serializeExistenceProof(tree.generateProof(key))),
      }),
    );
  }
});

it('preserves pending initialization data when the automatic cache reaches capacity', async () => {
  const { service } = await setup();
  const response = await service.queryNewClient(QueryNewClientRequest.fromPartial({ height: 0n }));
  const client = ClientState.decode(response.client_state!.value);
  const cache = join(directory, 'client-initialization', 'v3');
  const original = join(cache, readdirSync(cache)[0]);
  const encoded = readFileSync(original, 'utf8');
  for (let index = 0; index < 63; index++) copyFileSync(original, join(cache, `${index.toString(16).padStart(64, '0')}.json`));
  const clock = jest.spyOn(Date, 'now').mockReturnValue(Number(client.latest_checkpoint_timestamp / 1_000_000n) + 1000);
  try {
    const { initialClientPlan } = await import('../services/client-initialization');
    await expect(initialClientPlan('another point', async () => JSON.parse(encoded))).rejects.toThrow('full of unexpired checkpoints');
    expect(existsSync(original)).toBe(true);
    expect(readdirSync(cache)).toHaveLength(64);
  } finally { clock.mockRestore(); }
});

it('bootstraps with every certified pool instead of a partial table and synthetic remainder', async () => {
  const { service, history, block } = await setup();
  const context = await history.findEpochContextAtBlock();
  const originalPools = context.stakeDistribution.map((row: any) => row.poolId);
  history.findEpochContextAtBlock.mockResolvedValue({ ...context, stakeDistribution: [{
    poolId: `__historical_unproduced_stake__:${block.epochNo}`, stake: 1n,
    vrfKeyHash: '00'.repeat(32), relativeStakeNumerator: 1n, relativeStakeDenominator: 1n,
  }] });
  const response = await service.queryNewClient(QueryNewClientRequest.fromPartial({ height: 0n }));
  expect(response.client_state).toBeDefined();
  const requiredPools = history.findInitialPoolRegistryAtBlock.mock.calls[0][1];
  expect(requiredPools).toEqual(expect.arrayContaining(originalPools));
  expect(requiredPools).not.toContain(`__historical_unproduced_stake__:${block.epochNo}`);
});

describe('one batch of bootstrap headroom under full producer turnover', () => {
  const reserveRows = MAX_STAKE_ENTRIES + 128;
  let buildDirectory: string;
  let preparer: string;

  beforeAll(() => {
    // Only this test binary may accept the reserve batch. Exercise the real
    // planner with its normal input, output and import limits.
    buildDirectory = mkdtempSync(join(tmpdir(), 'checkpoint-headroom-'));
    preparer = join(buildDirectory, 'prepare-client');
    const cosmos = resolve(__dirname, '../../../../../cosmos');
    const capacity = join(cosmos, 'cardano-probabilistic-light-client-core/state/capacity.go');
    const source = readFileSync(capacity, 'utf8');
    const declaration = new RegExp(`(MaxStakeEntries\\s*=\\s*)${MAX_STAKE_ENTRIES}\\b`);
    expect(source).toMatch(declaration);
    const replacement = join(buildDirectory, 'capacity.go');
    writeFileSync(replacement, source.replace(declaration, (_, prefix) => prefix + reserveRows));
    const overlay = join(buildDirectory, 'overlay.json');
    writeFileSync(overlay, JSON.stringify({ Replace: { [capacity]: replacement } }));
    const result = spawnSync('go', ['build', '-tags=mithril_blst', '-overlay', overlay, '-o', preparer, './cmd/prepare-client'], {
      cwd: join(cosmos, 'cardano-probabilistic-light-client-v8'),
      env: { ...process.env, GOWORK: 'off', CGO_ENABLED: '1', GOAMD64: 'v1', CGO_CFLAGS: '-O2 -D__BLST_PORTABLE__' },
      encoding: 'utf8',
    });
    if (result.status !== 0) throw new Error(`Building the calibration preparer failed: ${result.stderr}`);
  }, 300_000);

  afterAll(() => rmSync(buildDirectory, { recursive: true, force: true }));

  it.each(['', 'b-', 'c-', 'd-'])('prepares the reserve batch with pool ID prefix "%s"', async (poolPrefix) => {
    process.env.CARDANO_CLIENT_PREPARER = preparer;
    const { service } = await setup('Preview', reserveRows, { fullTurnover: true, poolPrefix });
    const initial = await service.queryNewClient(QueryNewClientRequest.fromPartial({ height: 0n }));
    expect(ClientState.decode(initial.client_state!.value).bootstrap_pending).toBe(true);
  }, 120_000);
});

it('refuses to prepare a 5377-row certified election table', async () => {
  const { service } = await setup('Preview', 5377);
  await expect(service.queryNewClient(QueryNewClientRequest.fromPartial({ height: 0n })))
    .rejects.toThrow(/stake table exceeds the challenge capacity bound|stake table must have 1 to 5376 pools/);
}, 60_000);
