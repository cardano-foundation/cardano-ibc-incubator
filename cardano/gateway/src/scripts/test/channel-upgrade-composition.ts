import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { WebSocketServer } from 'ws';
import * as Lucid from '@lucid-evolution/lucid';
import { createScalusEvaluator } from '@lucid-evolution/scalus-uplc';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MerkleProof as ProtoMerkleProof } from '@cardano-ibc/proto-types/build/ibc/core/commitment/v1/commitment';
import { sendSequencerTokenName } from '@cardano-ibc/tx-builder/dist/packet-lanes';
import { LucidService } from '../../shared/modules/lucid/lucid.service';
import { IbcTreeStateStore } from '../../shared/helpers/ibc-state-root';
import { ICS23MerkleTree } from '../../shared/helpers/ics23-merkle-tree';
import { IbcTreePendingUpdatesService } from '../../shared/services/ibc-tree-pending-updates.service';
import { ChannelUpgradeService } from '../../tx/channel-upgrade.service';
import { TxOperationRunnerService } from '../../tx/tx-operation-runner.service';
import { TxEventsService } from '../../tx/tx-events.service';
import { WalletContextService } from '../../tx/wallet-context.service';
import { clientDatumMockBuilder } from '../../tx/test/mock/client-datum';
import {
  ClientDatum,
  encodeClientDatum,
  encodeClientStateValue,
  encodeConsensusStateValue,
} from '../../shared/types/client-datum';
import { encodeConnectionDatum, encodeConnectionEndValue } from '../../shared/types/connection/connection-datum';
import {
  ChannelDatum,
  encodeChannelDatum,
  encodeChannelEndValue,
  encodeChannelUpgradeRecords,
  initialChannelUpgradeState,
} from '../../shared/types/channel/channel-datum';
import { decodeHostStateDatum, encodeHostStateDatum } from '../../shared/types/host-state-datum';
import { State as ConnectionState } from '../../shared/types/connection/state';
import { ChannelState } from '../../shared/types/channel/state';
import { Order } from '../../shared/types/channel/order';
import { initUpgrade, ackUpgrade } from '../../tx/helper/channel-upgrade';
import { encodeChannelProto, encodeUpgradeProto, upgradeToProto } from '../../shared/helpers/channel-upgrade-proto';

const hex = (value: string) => Buffer.from(value).toString('hex');
const bytes = (value: string) => Buffer.from(value, 'hex');
const hash = (value: string) => createHash('sha256').update(bytes(value)).digest('hex');
const record = (...fields: Lucid.Data[]) => new Lucid.Constr(0, fields);
const zeroHeight = { revisionNumber: 0n, revisionHeight: 0n };
const height = { revisionNumber: 1n, revisionHeight: 40n };
const fields = { ordering: Order.Unordered, connection_hops: [hex('connection-1')], version: hex('ics20-1') };
type Stage = 'Try' | 'Ack' | 'Confirm';
type Mutation = 'none' | 'channel-sibling' | 'upgrade-sibling' | 'swapped-proofs' | 'wrong-value';

// Two IAVL leaves under the same Cosmos multistore root. Both proofs must
// verify against the one consensus state authenticated by the current client.
function pairedProofs(entries: Array<{ key: string; value: string }>) {
  const ordered = [...entries].sort((a, b) => a.key.localeCompare(b.key));
  const varint = (value: number): string =>
    value < 128
      ? value.toString(16).padStart(2, '0')
      : ((value & 127) | 128).toString(16).padStart(2, '0') + varint(Math.floor(value / 128));
  const leaf = (prefix: string, key: string, value: string) =>
    hash(prefix + varint(key.length / 2) + key + '20' + hash(value));
  const hashes = ordered.map((entry) => leaf('000202', entry.key, entry.value));
  const innerRoot = hash('02040220' + hashes[0] + '20' + hashes[1]);
  const root = leaf('00', hex('ibc'), innerRoot);
  const existence = (
    key: string,
    value: string,
    prefix: string,
    path: Array<{ hash: number; prefix: string; suffix: string }>,
  ) => ({
    exist: {
      key: bytes(key),
      value: bytes(value),
      leaf: { hash: 1, prehash_key: 0, prehash_value: 1, length: 1, prefix: bytes(prefix) },
      path: path.map((op) => ({ ...op, prefix: bytes(op.prefix), suffix: bytes(op.suffix) })),
    },
  });
  return {
    root,
    proofs: entries.map((entry) => {
      const index = ordered.indexOf(entry);
      return ProtoMerkleProof.fromPartial({
        proofs: [
          existence(entry.key, entry.value, '000202', [
            index === 0
              ? { hash: 1, prefix: '02040220', suffix: '20' + hashes[1] }
              : { hash: 1, prefix: '02040220' + hashes[0] + '20', suffix: '' },
          ]),
          existence(hex('ibc'), innerRoot, '00', []),
        ],
      });
    }),
  };
}

async function run(
  input: any,
  endpoint: string,
  stage: Stage,
  mutation: Mutation,
  setClock: (emulator: Lucid.Emulator) => void,
) {
  process.stderr.write(`channel upgrade ${stage}: ${mutation}\n`);
  const emulator = new Lucid.Emulator([]);
  Object.assign(emulator, structuredClone(input.emulator));
  for (const key of [
    'coinsPerUtxoByte',
    'keyDeposit',
    'poolDeposit',
    'maxTxExMem',
    'maxTxExSteps',
    'drepDeposit',
    'govActionDeposit',
  ] as const) {
    if (emulator.protocolParameters[key] !== undefined)
      emulator.protocolParameters[key] = BigInt(emulator.protocolParameters[key]!);
  }
  setClock(emulator);
  const evaluator = createScalusEvaluator({ protocolMajorVersion: 11 });
  const lucid = await Lucid.Lucid(emulator, 'Custom', { evaluator, slotConfig: input.slotConfig });
  Lucid.SLOT_CONFIG_NETWORK.Custom = input.slotConfig;
  const deployment = structuredClone(input.deployment);
  const now = emulator.now(),
    validTo = BigInt(now + 120_000);
  let index = 0;
  const seed = (address: string, assets: Lucid.Assets, datum: string) => {
    const utxo: Lucid.UTxO = {
      txHash: 'ab'.repeat(32),
      outputIndex: index++,
      address,
      assets: { lovelace: 50_000_000n, ...assets },
      datum,
    };
    emulator.ledger[utxo.txHash + utxo.outputIndex] = { utxo, spent: false };
    return utxo;
  };
  const config = new ConfigService({ deployment, cardanoNetwork: 'Custom', ogmiosEndpoint: endpoint });
  const logger = new Logger('channel-upgrade-composition');
  const lucidService = new LucidService(Lucid, lucid, config);
  await lucidService.onModuleInit();
  const hostToken = deployment.hostStateNFT;
  const token = async (prefix: string, sequence: bigint, policyId: string) => ({
    policyId,
    name: lucidService.generateTokenName(hostToken, hex(prefix), sequence),
  });
  const channelToken = await token('channel', 0n, deployment.validators.mintChannelStt.scriptHash);
  const base: ChannelDatum = {
    token: channelToken,
    port: hex('transfer'),
    state: {
      channel: {
        state: ChannelState.Open,
        ordering: Order.Unordered,
        counterparty: { port_id: hex('transfer'), channel_id: hex('channel-7') },
        connection_hops: [hex('connection-0')],
        version: hex('ics20-1'),
        upgrade_sequence: 0n,
      },
      next_sequence_send: 1n,
      next_sequence_recv: 1n,
      next_sequence_ack: 1n,
      packet_commitment: new Map(),
      packet_receipt: new Map(),
      packet_acknowledgement: new Map(),
      minimum_receive_proof_height: zeroHeight,
      maximum_receive_proof_height: zeroHeight,
      upgrade: initialChannelUpgradeState(),
    },
  };
  const remoteUpgrade = {
    fields: { ...fields, connection_hops: [hex('connection-5')] },
    timeout: { height: zeroHeight, timestamp: (validTo + 3_600_000n) * 1_000_000n },
    next_sequence_send: 5n,
  };
  let before = initUpgrade(base, fields, 3_600_000n);
  if (stage === 'Confirm') {
    before = ackUpgrade(before, remoteUpgrade, BigInt(deployment.packetState.laneCount), validTo, 1n);
    // This endpoint has started flushing but has not recorded the peer's upgrade.
    before.state.upgrade.pending!.counterparty_upgrade = null;
  }
  const remoteChannel = {
    ...base.state.channel,
    state: stage === 'Try' ? ChannelState.Open : ChannelState.Flushing,
    counterparty: { port_id: hex('transfer'), channel_id: hex('channel-0') },
    connection_hops: [hex('connection-7')],
    upgrade_sequence: 1n,
  };
  const provenUpgrade =
    stage === 'Try'
      ? { ...remoteUpgrade, timeout: { height: zeroHeight, timestamp: 0n }, next_sequence_send: 0n }
      : remoteUpgrade;
  const pair = pairedProofs([
    {
      key: hex('channelEnds/ports/transfer/channels/channel-7'),
      value: Buffer.from(encodeChannelProto(remoteChannel)).toString('hex'),
    },
    {
      key: hex('channelUpgrades/upgrades/ports/transfer/channels/channel-7'),
      value: Buffer.from(encodeUpgradeProto(provenUpgrade)).toString('hex'),
    },
  ]);
  const tree = new ICS23MerkleTree();
  const clients: Lucid.UTxO[] = [],
    connections: Lucid.UTxO[] = [];
  for (let i = 0; i < 2; i++) {
    const subject = await token('ibc_client', BigInt(i), deployment.validators.mintClientStt.scriptHash);
    const client = clientDatumMockBuilder.build() as ClientDatum;
    client.token = subject;
    client.state.clientState.latestHeight = height;
    client.state.clientState.chainId = hex('proof-test-1');
    const consensus = {
      timestamp: BigInt(now - 60_000) * 1_000_000n,
      next_validators_hash: '11'.repeat(32),
      root: { hash: i === 0 ? pair.root : hash(pair.root) },
    };
    client.state.consensusStates = new Map([[height, consensus]]);
    client.state.processedTimes = new Map([[height, BigInt(now - 60_000) * 1_000_000n]]);
    client.state.processedHeights = new Map([[height, BigInt(now - 60_000) / 4000n]]);
    clients.push(
      seed(
        deployment.validators.spendClient.address,
        { [subject.policyId + subject.name]: 1n },
        await encodeClientDatum(client, Lucid),
      ),
    );
    tree.set(`clients/07-tendermint-${i}/clientState`, await encodeClientStateValue(client.state.clientState, Lucid));
    tree.set(`clients/07-tendermint-${i}/consensusStates/1-40`, await encodeConsensusStateValue(consensus, Lucid));
    const connectionToken = await token('connection', BigInt(i), deployment.validators.mintConnectionStt.scriptHash);
    const connection = {
      token: connectionToken,
      state: {
        client_id: hex(`07-tendermint-${i}`),
        versions: [{ identifier: hex('1'), features: [hex('ORDER_UNORDERED')] }],
        state: ConnectionState.Open,
        counterparty: {
          client_id: hex('08-cardano-0'),
          connection_id: hex(i === 0 ? 'connection-7' : 'connection-5'),
          prefix: { key_prefix: hex('ibc') },
        },
        delay_period: 0n,
      },
    };
    connections.push(
      seed(
        deployment.validators.spendConnection.address,
        { [connectionToken.policyId + connectionToken.name]: 1n },
        await encodeConnectionDatum(connection, Lucid),
      ),
    );
    tree.set(`connections/connection-${i}`, await encodeConnectionEndValue(connection.state, Lucid));
  }
  const channel = seed(
    deployment.validators.spendChannel.address,
    { [channelToken.policyId + channelToken.name]: 1n },
    await encodeChannelDatum(before, Lucid),
  );
  tree.set('channelEnds/ports/transfer/channels/channel-0', await encodeChannelEndValue(before.state.channel, Lucid));
  const records = await encodeChannelUpgradeRecords(before.state.upgrade, Lucid);
  tree.set('channelUpgrades/upgrades/ports/transfer/channels/channel-0', records.upgrade);
  tree.set('channelUpgrades/upgradeError/ports/transfer/channels/channel-0', records.errorReceipt);
  const hostUnit = hostToken.policyId + hostToken.name;
  const host = await lucid.utxoByUnit(hostUnit);
  const hostDatum = await decodeHostStateDatum(host.datum!, Lucid);
  for (const [port, registration] of hostDatum.control.port_registry) {
    tree.set(
      `ports/${Buffer.from(port, 'hex').toString()}`,
      Lucid.Data.to(
        record(
          registration.module_script_hash,
          record(registration.port_token.policy_id, registration.port_token.name),
          record(registration.module_token.policy_id, registration.module_token.name),
        ),
      ),
    );
  }
  hostDatum.state.next_client_sequence = 2n;
  hostDatum.state.next_connection_sequence = 2n;
  hostDatum.state.next_channel_sequence = 1n;
  hostDatum.control.live_clients = 2n;
  hostDatum.control.live_connections = 2n;
  hostDatum.control.live_channels = 1n;
  hostDatum.state.ibc_state_root = tree.getRoot();
  host.datum = await encodeHostStateDatum(hostDatum, Lucid);
  emulator.ledger[host.txHash + host.outputIndex].utxo = host;
  const statePolicy = deployment.packetState.state.scriptHash;
  seed(
    deployment.packetState.state.address,
    { [statePolicy + sendSequencerTokenName('transfer', 'channel-0')]: 1n },
    Lucid.Data.to(record(hex('transfer'), hex('channel-0'), hex('ics20-1'), 1n)),
  );
  let evaluations = 0,
    rejectedEvaluations = 0;
  let lastEvaluationFailure: unknown;
  emulator.evaluateTx = async (tx, additionalUTxOs = []) => {
    const config = lucid.config();
    try {
      const result = await evaluator.evaluate({
        tx,
        additionalUTxOs: [
          ...Object.values(emulator.ledger)
            .filter((entry) => !entry.spent)
            .map((entry) => entry.utxo),
          ...additionalUTxOs,
        ].filter((u, i, all) => all.findIndex((v) => u.txHash === v.txHash && u.outputIndex === v.outputIndex) === i),
        context: {
          protocolParameters: config.protocolParameters!,
          costModels: config.costModels!,
          network: 'Custom',
          slotConfig: input.slotConfig,
        },
      });
      assert.equal(result.length, 6, 'Evaluate both guards, both withdrawals, upgrade operation and proof verifier');
      assert.equal(result.filter((redeemer) => redeemer.redeemer_tag === 'mint').length, 2);
      assert.equal(result.filter((redeemer) => redeemer.redeemer_tag === 'spend').length, 2);
      evaluations++;
      return result;
    } catch (error) {
      lastEvaluationFailure = error;
      if (/Error evaluated|Builtin error/.test(String(error) + JSON.stringify(error))) rejectedEvaluations++;
      throw error;
    }
  };
  lucidService.queryLedgerStateUtxosAtAddresses = async (addresses) =>
    (await Promise.all(addresses.map((address) => lucid.utxosAt(address)))).flat().map((utxo) => ({
      ...utxo,
      datum: utxo.datum ?? undefined,
      datumHash: utxo.datumHash ?? undefined,
      scriptRef: utxo.scriptRef ?? undefined,
    }));
  const store = new IbcTreeStateStore(
    { network: 'Custom', hostStateNFT: hostToken, clientPolicyId: deployment.validators.mintClientStt.scriptHash },
    {
      queryAllClientUtxos: async () => clients,
      queryAllConnectionUtxos: async () => connections,
      queryAllChannelUtxos: async () => [channel],
    },
    lucidService,
  );
  await store.restoreTreeFromCache(tree);
  const pending = new IbcTreePendingUpdatesService();
  const runner = new TxOperationRunnerService(
    lucidService,
    new WalletContextService(logger, lucidService),
    new TxEventsService(),
    pending,
  );
  const service = new ChannelUpgradeService(logger, config, lucidService, runner, store);
  const proofs = structuredClone(pair.proofs);
  if (mutation === 'channel-sibling' || mutation === 'upgrade-sibling') {
    const inner = proofs[mutation === 'channel-sibling' ? 0 : 1].proofs[0].exist!.path[0];
    const target = inner.suffix.length ? inner.suffix : inner.prefix;
    // A right-hand proof embeds the sibling hash before its final 0x20 delimiter.
    const siblingByte = target.length - (inner.suffix.length ? 1 : 2);
    target[siblingByte] ^= 1;
  } else if (mutation === 'wrong-value') proofs[0].proofs[0].exist!.value[0] ^= 1;
  else if (mutation === 'swapped-proofs') proofs.reverse();
  const request = {
    port_id: 'transfer',
    channel_id: 'channel-0',
    signer: input.signer,
    proof_channel: ProtoMerkleProof.encode(proofs[0]).finish(),
    proof_upgrade: ProtoMerkleProof.encode(proofs[1]).finish(),
    proof_height: { revision_number: 1n, revision_height: 40n },
    counterparty_upgrade: upgradeToProto(remoteUpgrade),
  };
  const build = () =>
    stage === 'Try'
      ? service.channelUpgradeTry({
          ...request,
          proposed_upgrade_connection_hops: ['connection-1'],
          counterparty_upgrade_fields: upgradeToProto(provenUpgrade).fields,
          counterparty_upgrade_sequence: 1n,
        })
      : stage === 'Ack'
        ? service.channelUpgradeAck(request)
        : service.channelUpgradeConfirm({ ...request, counterparty_channel_state: 5 });
  if (mutation !== 'none') {
    await assert.rejects(build);
    assert(
      rejectedEvaluations > 0,
      `Mutation must reach compiled script evaluation: ${JSON.stringify(lastEvaluationFailure)}`,
    );
    return { stage, mutation, rejected: true };
  }
  const response = await build();
  const cbor = Buffer.from(response.unsigned_tx!.value).toString();
  await emulator.evaluateTx(cbor);
  assert(evaluations > 0);
  lucid.selectWallet.fromSeed(input.seedPhrase);
  const signedTx = await lucid.fromTx(cbor).sign.withWallet().complete();
  const transaction = signedTx.toTransaction();
  const minted = transaction.body().mint()!.keys();
  const policies = Array.from({ length: minted.len() }, (_, i) => minted.get(i).to_hex()).sort();
  assert.deepEqual(
    policies,
    [
      deployment.validators.verifyProof.scriptHash,
      deployment.validators.spendChannel.refValidator.chan_upgrade_handshake.scriptHash,
    ].sort(),
  );
  const units = Lucid.CML.compute_total_ex_units(transaction.witness_set().redeemers()!);
  const params = emulator.protocolParameters;
  const signedBytes = signedTx.toCBOR().length / 2;
  assert(signedBytes <= params.maxTxSize);
  assert(units.mem() <= params.maxTxExMem);
  assert(units.steps() <= params.maxTxExSteps);
  const txHash = await signedTx.submit();
  emulator.awaitBlock();
  assert.equal((await lucid.utxoByUnit(channelToken.policyId + channelToken.name)).txHash, txHash);
  assert.equal((await lucid.utxoByUnit(hostUnit)).txHash, txHash);
  return { stage, signedBytes, memory: String(units.mem()), cpu: String(units.steps()), scripts: 4, submitted: true };
}

async function main() {
  const input = JSON.parse(readFileSync(0, 'utf8'), (_key, value) =>
    value && typeof value === 'object' && Object.keys(value).length === 1 && 'bigint' in value
      ? BigInt(value.bigint)
      : value,
  );
  let emulator: Lucid.Emulator;
  const eraSummaries = [
    {
      start: { slot: input.slotConfig.zeroSlot, time: { seconds: 0 } },
      parameters: { slotLength: { milliseconds: input.slotConfig.slotLength }, safeZone: 4_320 },
    },
  ];
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => server.once('listening', resolve));
  server.on('connection', (socket) =>
    socket.on('message', (message) => {
      const request = JSON.parse(message.toString());
      let result;
      if (request.method === 'queryLedgerState/eraSummaries') {
        result = eraSummaries;
      } else {
        assert.equal(request.method, 'queryNetwork/tip');
        result = { slot: emulator.slot, id: '11'.repeat(32) };
      }
      socket.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
    }),
  );
  try {
    const report = [];
    const address = server.address() as { port: number };
    for (const stage of ['Try', 'Ack', 'Confirm'] as Stage[]) {
      for (const mutation of [
        'none',
        'channel-sibling',
        'upgrade-sibling',
        'swapped-proofs',
        'wrong-value',
      ] as Mutation[]) {
        report.push(
          await run(input, `ws://127.0.0.1:${address.port}`, stage, mutation, (value) => {
            emulator = value;
          }),
        );
      }
    }
    const result =
      JSON.stringify(
        {
          format: 'gateway-channel-upgrade-composition-v1',
          protocolMajorVersion: 11,
          proofsPerTransaction: 2,
          proofHeight: '1-40',
          limits: {
            signedBytes: input.emulator.protocolParameters.maxTxSize,
            memory: String(input.emulator.protocolParameters.maxTxExMem),
            cpu: String(input.emulator.protocolParameters.maxTxExSteps),
          },
          cases: report,
        },
        null,
        2,
      ) + '\n';
    if (process.env.CHANNEL_UPGRADE_COMPOSITION_REPORT)
      writeFileSync(process.env.CHANNEL_UPGRADE_COMPOSITION_REPORT, result);
    process.stdout.write(result);
  } finally {
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

Logger.overrideLogger(false);
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
