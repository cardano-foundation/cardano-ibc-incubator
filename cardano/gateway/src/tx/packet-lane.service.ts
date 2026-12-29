import { PacketLaneAccountingCapacityError, receiveAcknowledgement, VOUCHER_LIMIT_ACK } from '@cardano-ibc/tx-builder-runtime/packetLaneTransactions';
import { PacketInputsBusyError } from './tx-input-reservations';
import { consensusHistoryWitnessSchema } from '../shared/types/consensus-state-datum';
import { HISTORY_SERVICE, type HistoryService } from '../query/services/history.service';
import { PacketStateService } from '../query/services/packet-state.service';
import { DenomTraceService } from '../query/services/denom-trace.service';
import { gatewayGrpcError, GATEWAY_GRPC_ERROR_CODE, GrpcFailedPreconditionException } from '../exception/grpc_exceptions';
import { registrationTransaction, validateRegistrationTrace } from '@cardano-ibc/tx-builder-runtime/voucherBuilder';
import { buildVoucherDenomHashFromFullDenom } from '../shared/helpers/voucher-asset';
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Constr, Data, Network, TxBuilder, UTxO } from '@lucid-evolution/lucid';
import {
  acknowledgementField,
  assertSendWindow,
  packetSendCutoff,
  buildLiquidityRetirement,
  FragmentedPacketLiquidityError,
  buildTransferIntent,
  buildTransferIntentCancellation,
  buildPacketSendBatch,
  buildPacketBalanceCompaction,
  makeRoomForPacket,
  buildPacketLaneInitialization,
  usableTransferIntent,
  selectPacketLiquidity,
  buildPacketAcknowledgement,
  buildPacketAcknowledgementBatch,
  decodeHistoryWitness,
  buildPacketTimeout,
  buildPacketTimeoutOnClose,
  buildPacketRejection,
  buildPacketReceive,
  record,
  variant,
  localAssetUnit,
  type PacketLaneDeployment,
} from '@cardano-ibc/tx-builder-runtime/packetLaneTransactions';
import { MerkleProof } from '@cardano-ibc/proto-types/build/ibc/core/commitment/v1/commitment';
import type { Packet } from '@cardano-ibc/proto-types/build/ibc/core/channel/v1/channel';
import {
  MsgTransfer,
  MsgRecvPacket,
  MsgAcknowledgement,
  MsgTimeout,
  MsgTimeoutOnClose,
} from '@cardano-ibc/proto-types/build/ibc/core/channel/v1/tx';
import type { Height } from '@cardano-ibc/proto-types/build/ibc/core/client/v1/client';
import type { DeploymentConfig } from '../config/bridge-manifest';
import type { HostStateDatum } from '../shared/types/host-state-datum';
import type { ChannelDatum } from '../shared/types/channel/channel-datum';
import type { ConnectionDatum } from '../shared/types/connection/connection-datum';
import { LucidService } from '../shared/modules/lucid/lucid.service';
import { parseClientSequence, parseConnectionSequence } from '../shared/helpers/sequence';
import { computeLedgerAnchoredValidityWindow } from '../shared/helpers/time';
import { TxOperationRunnerService } from './tx-operation-runner.service';
import { validateAndFormatSendPacketParams } from './helper/packet.validate';

// Allow time for remote construction, independent evaluation and block inclusion.
const PACKET_TRANSACTION_TIME_TO_LIVE = 300_000;

export type BuildPacketBatchRequest = {
  signer: string; port_id: string; channel_id: string; intent_tx_hash?: string;
  acknowledgements?: Uint8Array[];
};
export type BuildPacketBatchResponse = {
  stage: string;
  unsigned_tx?: { type_url: string; value: Uint8Array };
  intent_tx_hashes: string[];
  included_tx_hash?: string;
};

// Nest's protobuf loader supplies Long objects at runtime. Generated protobuf
// types describe bigint values, so normalize before passing them to the runtime.
const rpcInteger = (value: bigint): bigint => BigInt(value.toString());
const rpcHeight = (height: Height): Height => ({
  revision_number: rpcInteger(height?.revision_number ?? 0n),
  revision_height: rpcInteger(height?.revision_height ?? 0n),
});

@Injectable()
export class PacketLaneService {
  private readonly logger = new Logger(PacketLaneService.name);
  private readonly deferredIntents = new Map<string, number>();
  private readonly intentCursor = new Map<string, Pick<UTxO, 'txHash' | 'outputIndex'>>();
  constructor(
    private readonly config: ConfigService,
    private readonly lucid: LucidService,
    private readonly runner: TxOperationRunnerService,
    private readonly traces: DenomTraceService,
    private readonly packetState: PacketStateService,
    @Inject(HISTORY_SERVICE) private readonly history: HistoryService,
  ) {}

  async deployment(channelId: string): Promise<PacketLaneDeployment> {
    if (!/^channel-(0|[1-9][0-9]*)$/.test(channelId)) throw new Error('Invalid channel identifier');
    const manifest = this.config.getOrThrow<DeploymentConfig>('deployment');
    const config = manifest.packetState;
    const channel = await this.lucid.findUtxoByUnit(
      this.lucid.getChannelTokenUnit(BigInt(channelId.slice(8))).join(''),
    );
    const datum = await this.lucid.decodeDatum<ChannelDatum>(channel.datum!, 'channel');
    const connection = await this.lucid.findUtxoByUnit(
      this.lucid
        .getConnectionTokenUnit(
          parseConnectionSequence(this.lucid.LucidImporter.toText(datum.state.channel.connection_hops[0])),
        )
        .join(''),
    );
    const connectionDatum = await this.lucid.decodeDatum<ConnectionDatum>(connection.datum!, 'connection');
    const client = await this.lucid.findUtxoByUnit(
      this.lucid.getClientTokenUnit(
        parseClientSequence(this.lucid.LucidImporter.toText(connectionDatum.state.client_id)),
      ),
    );
    const scriptReferences = new Map([
      [config.state.scriptHash, config.state.refUtxo],
      [config.batch.scriptHash, config.batch.refUtxo],
      [config.guard.scriptHash, config.guard.refUtxo],
      [manifest.validators.mintVoucher.scriptHash, manifest.validators.mintVoucher.refUtxo],
    ]);
    const scripts = [
      await this.lucid.findUtxoByUnit(config.configToken.policyId + config.configToken.name),
      await this.lucid.findUtxoByUnit(manifest.hostStateNFT.policyId + manifest.hostStateNFT.name),
      await this.lucid.findUtxoByUnit(manifest.migration.registryUnit),
    ];
    const host = await this.lucid.decodeDatum<HostStateDatum>(scripts[1].datum!, 'host_state');
    const operations: PacketLaneDeployment['operations'] = {};
    const operationRefs = await this.lucid.lucid.utxosByOutRef(Object.values(config.operations).map((v) => v.refUtxo));
    for (const [name, validator] of Object.entries(config.operations)) {
      const reference = operationRefs.find(
        (u) => u.txHash === validator.refUtxo.txHash && u.outputIndex === validator.refUtxo.outputIndex,
      );
      if (!reference) throw new Error(`Missing packet operation reference: ${name}`);
      operations[name] = { policy: validator.scriptHash, reference };
    }
    const resolveVerifier = async (validator: DeploymentConfig['validators']['verifyProof'], name: string) => {
      const [reference] = await this.lucid.lucid.utxosByOutRef([validator.refUtxo]);
      if (!reference) throw new Error(`Missing packet ${name} verifier reference`);
      return { policy: validator.scriptHash, reference };
    };
    const [proofVerifier, membershipVerifier] = await Promise.all([
      resolveVerifier(manifest.validators.verifyProof, 'proof'),
      manifest.validators.verifyMembership
        ? resolveVerifier(manifest.validators.verifyMembership, 'membership')
        : undefined,
    ]);
    return {
      operations,
      issuanceOpen: host.control.shutdown === 'Active',
      sendCutoff: packetSendCutoff(scripts[2]),
      proofVerifier,
      ...(membershipVerifier ? { membershipVerifier } : {}),
      voucherPolicy: manifest.validators.mintVoucher.scriptHash,
      batchPolicy: config.batch.scriptHash,
      batchAddress: config.batch.address!,
      guardAddress: config.guard.address!,
      statePolicy: config.state.scriptHash,
      laneCount: config.laneCount,
      acknowledgementProof: config.acknowledgementProof,
      channel,
      connection,
      client,
      scripts,
      resolveLaneTree: async (input) => {
        const tip = await this.history.findLatestBlock();
        if (!tip) throw new Error('Packet history tip is unavailable');
        return this.history.rebuildPacketLaneTreeAtBlock(BigInt(tip.height), input);
      },
      resolveScriptReferences: async (hashes) => {
        const refs = hashes.map((hash) => {
          const ref = scriptReferences.get(hash);
          if (!ref) throw new Error(`Unknown packet reference script: ${hash}`);
          return ref;
        });
        return this.lucid.lucid.utxosByOutRef(refs);
      },
    };
  }

  private async complete(
    signer: string,
    name: string,
    build: (
      from: number,
      to: number,
      availableInputs: (inputs: UTxO[]) => UTxO[],
    ) => Promise<TxBuilder | { tx: TxBuilder; inputs?: UTxO[]; input?: UTxO }>,
  ) {
    if (!signer) throw new Error('Signer address required');
    const network = this.config.getOrThrow<Network>('cardanoNetwork');
    const clock = this.lucid.LucidImporter.SLOT_CONFIG_NETWORK[network];
    const window = await computeLedgerAnchoredValidityWindow(
      this.config.getOrThrow('ogmiosEndpoint'),
      clock,
      PACKET_TRANSACTION_TIME_TO_LIVE,
    );
    // Build and complete under the same wallet lock. Concurrent admissions must
    // never inherit another request's wallet selection.
    const result = await this.runner.runChain({
      operationName: name,
      ...(name !== 'transferIntent' && name !== 'cancelTransferIntent' && name !== 'registerVoucher'
        ? { reservation: { now: window.validFromTime, expiresAt: window.validToTime } }
        : {}),
      wallet: { mode: 'refresh_from_address', address: signer, context: name },
      build: async (scope) => {
        const built = await build(window.validFromTime, window.validToTime, scope.availableInputs);
        const completed = await scope.complete({
          operationName: name,
          requireWalletInput: name !== 'cancelTransferIntent',
          unsignedTx: 'tx' in built ? built.tx : built,
          spendingInputs: 'tx' in built ? (built.inputs ?? (built.input ? [built.input] : undefined)) : undefined,
          validity: { apply: (tx) => tx.validFrom(window.validFromTime).validTo(window.validToTime) },
        });
        if (name === 'packetAcknowledgementBatch') {
          const { CML } = this.lucid.LucidImporter;
          const tx = CML.Transaction.from_cbor_hex(completed.unsignedTxCbor);
          const units = CML.compute_total_ex_units(tx.witness_set().redeemers()!);
          const limits = this.lucid.lucid.config().protocolParameters!;
          if (units.mem() * 5n > BigInt(limits.maxTxExMem) * 4n ||
            units.steps() * 5n > BigInt(limits.maxTxExSteps) * 4n ||
            (completed.unsignedTxCbor.length / 2 + 112) * 5 > limits.maxTxSize * 4) {
            throw new Error('Acknowledgement batch exceeds the execution or size safety margin');
          }
        }
        return completed;
      },
    });
    return { type_url: '', value: result.value.unsignedTxBytes };
  }

  async admit(request: MsgTransfer) {
    const operator = validateAndFormatSendPacketParams(request);
    if (
      operator.sourcePort !== 'transfer' ||
      operator.timeoutHeight.revisionHeight !== 0n ||
      operator.timeoutHeight.revisionNumber !== 0n
    ) {
      throw new Error('Transfer intents require transfer port and timestamp timeout');
    }
    const deployment = await this.deployment(operator.sourceChannel);
    let denom = operator.token.denom;
    if (denom.startsWith('ibc/')) {
      const trace = await this.traces.findByIbcDenomHash(denom.slice(4));
      if (!trace) throw new Error('Unknown IBC denomination');
      denom = trace.path ? `${trace.path}/${trace.base_denom}` : trace.base_denom;
    } else if (deployment.voucherPolicy && denom.startsWith(deployment.voucherPolicy)) {
      const trace = await this.traces.findByHash(denom.slice(64));
      if (!trace) throw new Error('Unknown voucher denomination');
      denom = trace.path ? `${trace.path}/${trace.base_denom}` : trace.base_denom;
    }
    if (denom === 'lovelace') denom = this.lucid.LucidImporter.fromText(denom);
    const unsigned_tx = await this.complete(operator.signer, 'transferIntent', async (from, to) => {
      assertSendWindow(deployment.sendCutoff, operator.timeoutTimestamp, from, to);
      return buildTransferIntent(this.lucid.lucid, deployment, {
        amount: operator.token.amount,
        assetUnit: localAssetUnit(denom, deployment),
        fullDenom: denom,
        receiver: operator.receiver,
        timeoutTimestamp: operator.timeoutTimestamp,
        memo: operator.memo,
      });
    });
    return { result: 0, unsigned_tx };
  }

  private async initialize(request: Pick<BuildPacketBatchRequest, 'signer' | 'channel_id'>) {
    const config = this.config.getOrThrow<DeploymentConfig>('deployment').packetState;
    const { Data } = this.lucid.LucidImporter;
    const registry = await this.lucid.findUtxoByUnit(
      config.state.scriptHash + this.lucid.LucidImporter.fromText('ibc_packet_registry'),
    );
    const nextChannel = (Data.from(registry.datum!) as Constr<Data>).fields[0] as bigint;
    const requestedChannel = BigInt(request.channel_id.slice(8));
    if (nextChannel <= requestedChannel) {
      const pending = await this.deployment(`channel-${nextChannel}`);
      const configuration = await this.lucid.findUtxoByUnit(config.configToken.policyId + config.configToken.name);
      return await this.complete(request.signer, 'initializePacketLanes', async () =>
        buildPacketLaneInitialization(
          this.lucid.lucid,
          {
            ...pending,
            scripts: pending.scripts.filter(
              (u) => u.txHash !== configuration.txHash || u.outputIndex !== configuration.outputIndex,
            ),
          },
          configuration,
          config.state.address!,
        ),
      );
    }
    return undefined;
  }

  async cancelIntent(channelId: string, hash: string, signer: string, outputIndex?: number) {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new BadRequestException('Invalid intent transaction hash');
    if (outputIndex !== undefined && (!Number.isInteger(outputIndex) || outputIndex < 0 || outputIndex > 0xffffffff))
      throw new BadRequestException('Invalid intent output index');
    const deployment = await this.deployment(channelId);
    const unsigned_tx = await this.complete(signer, 'cancelTransferIntent', async () => {
      const { Data, Constr, fromText } = this.lucid.LucidImporter;
      const intents = (await this.lucid.lucid.utxosAt(deployment.guardAddress)).filter((input) => {
        if (input.txHash !== hash || (outputIndex !== undefined && input.outputIndex !== outputIndex) || !input.datum)
          return false;
        try {
          const datum = Data.from(input.datum);
          return (
            datum instanceof Constr &&
            datum.index === 0 &&
            datum.fields.length === 5 &&
            datum.fields[0] === fromText('transfer') &&
            datum.fields[1] === fromText(channelId)
          );
        } catch {
          return false;
        }
      });
      if (!intents.length)
        throw new ConflictException('Intent is no longer pending. Refresh its status before cancelling');
      if (intents.length > 1)
        throw new BadRequestException('Multiple intent outputs found. Specify the intent output index');
      const intent = intents[0];
      const tx = await buildTransferIntentCancellation(this.lucid.lucid, deployment, intent);
      return { tx, inputs: [intent] };
    }).catch((error) => {
      if (error instanceof PacketInputsBusyError) throw new ConflictException(error.message);
      if (error instanceof Error && error.message === 'Only the intent owner can cancel')
        throw new ForbiddenException(error.message);
      throw error;
    });
    return { unsigned_tx };
  }

  async intentStatus(channelId: string, hash: string) {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('Invalid intent transaction hash');
    const deployment = await this.deployment(channelId);
    const pending = (await this.lucid.lucid.utxosAt(deployment.guardAddress)).some((u) => u.txHash === hash);
    if (pending) return { stage: 'funded' as const };
    return this.resolveConsumedIntent(deployment, channelId, hash);
  }

  private async resolveConsumedIntent(deployment: PacketLaneDeployment, channel: string, hash: string) {
    const consuming = await this.history.findIntentSpendingTransaction(hash, deployment.guardAddress);
    if (!consuming) return { stage: 'pending' as const };
    const events = await this.packetState.events(consuming.txHash);
    const event = events.find((event) => {
      const attribute = (key: string) => event.event_attribute?.find((attribute) => attribute.key === key)?.value;
      return (
        event.type === 'send_packet' &&
        attribute('intent_tx_hash') === hash &&
        attribute('packet_src_port') === 'transfer' &&
        attribute('packet_src_channel') === channel &&
        /^[1-9][0-9]*$/.test(attribute('packet_sequence') ?? '')
      );
    });
    if (!event) return { stage: 'cancelled' as const };
    return {
      stage: 'sent' as const,
      packetTxHash: consuming.txHash,
      packetSequence: event.event_attribute.find((attribute) => attribute.key === 'packet_sequence')!.value,
    };
  }

  async batch(request: BuildPacketBatchRequest): Promise<BuildPacketBatchResponse> {
    if (request.acknowledgements?.length) return this.acknowledgementBatch(request);
    if (request.port_id !== 'transfer') throw new Error('Expected transfer port');
    const deployment = await this.deployment(request.channel_id);
    const { Data, Constr, fromText } = this.lucid.LucidImporter;
    const now = Date.now();
    for (const [ref, until] of this.deferredIntents) if (until <= now) this.deferredIntents.delete(ref);
    const ref = (input: UTxO) => `${input.txHash}#${input.outputIndex}`;
    const candidates = await this.lucid.lucid.utxosAt(deployment.guardAddress);
    const pending = candidates
      .filter((input) => {
        if (!input.datum) return false;
        let datum: Data;
        try {
          datum = Data.from(input.datum);
        } catch {
          return false;
        }
        return (
          datum instanceof Constr &&
          datum.index === 0 &&
          datum.fields.length === 5 &&
          datum.fields[0] === fromText(request.port_id) &&
          datum.fields[1] === fromText(request.channel_id)
        );
      })
      .filter((input) => usableTransferIntent(input, deployment, 0))
      .sort((a, b) => a.txHash.localeCompare(b.txHash) || a.outputIndex - b.outputIndex);
    if (request.intent_tx_hash && !pending.some((input) => input.txHash === request.intent_tx_hash)) {
      if (deployment.issuanceOpen === false && candidates.some((input) =>
        input.txHash === request.intent_tx_hash && usableTransferIntent(input, { ...deployment, issuanceOpen: true }, 0),
      )) {
        throw new ConflictException('New voucher issuance is locked. The owner can cancel this funded intent.');
      }
      const resolved = await this.resolveConsumedIntent(deployment, request.channel_id, request.intent_tx_hash);
      if (resolved.stage === 'pending')
        throw new Error(
          'Funded intent is not available in canonical indexed state. Retry after inclusion or rollback recovery',
        );
      if (resolved.stage === 'cancelled') throw new Error('Funded intent was cancelled without sending a packet');
      return { stage: 'included', intent_tx_hashes: [request.intent_tx_hash], included_tx_hash: resolved.packetTxHash };
    }
    if (!request.intent_tx_hash) {
      const cursor = this.intentCursor.get(request.channel_id);
      if (cursor) {
        const next = pending.findIndex(
          (input) =>
            input.txHash.localeCompare(cursor.txHash) > 0 ||
            (input.txHash === cursor.txHash && input.outputIndex > cursor.outputIndex),
        );
        if (next > 0) pending.push(...pending.splice(0, next));
      }
    }
    // Always include the caller's funded request. The signer binds authorization
    // to this input even when another builder selected earlier requests.
    if (request.intent_tx_hash)
      pending.sort((a, b) => Number(b.txHash === request.intent_tx_hash) - Number(a.txHash === request.intent_tx_hash));
    if (!pending.length) {
      this.intentCursor.delete(request.channel_id);
      return { stage: 'idle', intent_tx_hashes: [] };
    }
    const initialization = await this.initialize(request);
    if (initialization)
      return { stage: 'initialize', intent_tx_hashes: [pending[0].txHash], unsigned_tx: initialization };
    let intents: UTxO[] = [];
    let noWork = false;
    let compacting = false;
    // Populated lanes or large payloads can make a two-intent transaction exceed
    // ledger limits. Evaluate it, then retry a single funded request if needed.
    const build = (limit: number) =>
      this.complete(request.signer, 'packetBatch', async (from, to, availableInputs) => {
        if (deployment.sendCutoff !== undefined && BigInt(to) >= deployment.sendCutoff) {
          if (request.intent_tx_hash) throw new ConflictException('Outbound transfers are draining. Wait for the upgrade or cancel the funded intent.');
          noWork = true;
          throw new Error('Outbound transfers are draining');
        }
        intents = pending
          .filter(
            (input) =>
              (request.intent_tx_hash || !this.deferredIntents.has(ref(input))) &&
              usableTransferIntent(input, deployment, to, from),
          )
          .slice(0, limit);
        noWork = !intents.length;
        if (
          !intents.length ||
          (request.intent_tx_hash && !intents.some((input) => input.txHash === request.intent_tx_hash))
        ) {
          throw new Error('Requested intent has an invalid timeout or cannot fund its declared transfer');
        }
        try {
          return await buildPacketSendBatch(this.lucid.lucid, deployment, intents, from, to);
        } catch (error) {
          if (!(error instanceof PacketLaneAccountingCapacityError) || intents.length !== 1) throw error;
          const maintenance = await makeRoomForPacket(this.lucid.lucid, deployment, error, availableInputs, intents[0]);
          compacting = true;
          return maintenance;
        }
      });
    // A well-shaped datum can still be unusable against current lane state.
    // Bound evaluation work, defer a failing single request, and try the next
    // candidate so an attacker cannot pin the head of a channel's queue.
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        compacting = false;
        let unsigned_tx;
        try {
          unsigned_tx = await build(2);
        } catch (error) {
          if (error instanceof PacketInputsBusyError || intents.length < 2) throw error;
          unsigned_tx = await build(1);
        }
        if (compacting) return { stage: 'compact', intent_tx_hashes: [intents[0].txHash], unsigned_tx };
        if (!request.intent_tx_hash) this.intentCursor.set(request.channel_id, intents[intents.length - 1]);
        return { stage: 'send', intent_tx_hashes: intents.map((u) => u.txHash), unsigned_tx };
      } catch (error) {
        if (request.intent_tx_hash || error instanceof PacketInputsBusyError) throw error;
        if (noWork) return { stage: 'idle', intent_tx_hashes: [] };
        if (
          !intents.length ||
          !(
            error instanceof PacketLaneAccountingCapacityError ||
            /(script|validator|exceeds|budget|invalid intent)/i.test(String(error))
          )
        )
          throw error;
        this.intentCursor.set(request.channel_id, intents[0]);
        this.logger.warn(`Deferring intent ${ref(intents[0])}: ${String(error).slice(0, 300)}`);
        this.deferredIntents.set(ref(intents[0]), Date.now() + 30_000);
      }
    }
    return { stage: 'idle', intent_tx_hashes: [] };
  }

  private async resolvePacketClient(deployment: PacketLaneDeployment, height: Height): Promise<void> {
    const { clientUtxo, historyWitnesses } = await this.lucid.resolveClientAtHeights(deployment.client, [
      { revisionNumber: height.revision_number, revisionHeight: height.revision_height },
    ]);
    deployment.client = clientUtxo;
    const [witness] = historyWitnesses;
    if (witness) {
      const lucid = this.lucid.LucidImporter;
      const cbor = lucid.Data.to(witness as never, consensusHistoryWitnessSchema(lucid) as never);
      deployment.historyWitness = decodeHistoryWitness(cbor);
    }
  }

  private async acknowledgementBatch(request: BuildPacketBatchRequest): Promise<BuildPacketBatchResponse> {
    if (this.config.getOrThrow<DeploymentConfig>('deployment').packetState.acknowledgementBatchSize !== 2) {
      throw new Error('Deployed packet contracts do not support acknowledgement batches');
    }
    if (request.port_id !== 'transfer' || request.intent_tx_hash || request.acknowledgements?.length !== 2) {
      throw new Error('Expected two ready transfer acknowledgements');
    }
    const packets = request.acknowledgements.map(value => MsgAcknowledgement.decode(value));
    const first = packets[0];
    const height = rpcHeight(first.proof_height);
    for (const entry of packets) {
      const proofHeight = rpcHeight(entry.proof_height);
      if (entry.signer !== request.signer || entry.packet?.source_port !== request.port_id ||
        entry.packet?.source_channel !== request.channel_id ||
        proofHeight.revision_number !== height.revision_number || proofHeight.revision_height !== height.revision_height ||
        Buffer.from(entry.acknowledgement).toString('utf8') !== '{"result":"AQ=="}') {
        throw new Error('Acknowledgement batch requests are incompatible');
      }
    }
    const deployment = await this.deployment(request.channel_id);
    await this.resolvePacketClient(deployment, height);
    const unsigned_tx = await this.complete(request.signer, 'packetAcknowledgementBatch', async (from, to) =>
      await buildPacketAcknowledgementBatch(this.lucid.lucid, deployment, packets.map(entry => ({
        packet: this.packet({
          ...entry.packet,
          sequence: rpcInteger(entry.packet.sequence),
          timeout_height: rpcHeight(entry.packet.timeout_height),
          timeout_timestamp: rpcInteger(entry.packet.timeout_timestamp),
        }),
        proofHeight: record(height.revision_number, height.revision_height),
        proof: this.proof(entry.proof_acked),
      })), from, to),
    );
    return { stage: 'acknowledge', intent_tx_hashes: [], unsigned_tx };
  }

  private packet(packet: Packet): Constr<Data> {
    const { fromText, toHex } = this.lucid.LucidImporter;
    return record(
      packet.sequence,
      ...[packet.source_port, packet.source_channel, packet.destination_port, packet.destination_channel].map(fromText),
      toHex(packet.data),
      record(packet.timeout_height?.revision_number ?? 0n, packet.timeout_height?.revision_height ?? 0n),
      packet.timeout_timestamp,
    );
  }

  private proof(bytes: Uint8Array): Constr<Data> {
    const proof = MerkleProof.decode(bytes);
    const hex = (value?: Uint8Array) => Buffer.from(value ?? []).toString('hex');
    const existence = (value: (typeof proof.proofs)[number]['exist']) =>
      record(
        hex(value?.key),
        hex(value?.value),
        record(
          BigInt(value?.leaf?.hash ?? 0),
          BigInt(value?.leaf?.prehash_key ?? 0),
          BigInt(value?.leaf?.prehash_value ?? 0),
          BigInt(value?.leaf?.length ?? 0),
          hex(value?.leaf?.prefix),
        ),
        (value?.path ?? []).map((step) => record(BigInt(step.hash), hex(step.prefix), hex(step.suffix))),
      );
    return record(
      proof.proofs.map((p) =>
        record(
          p.exist
            ? variant(0, existence(p.exist))
            : p.nonexist
              ? variant(1, record(hex(p.nonexist.key), existence(p.nonexist.left), existence(p.nonexist.right)))
              : (() => {
                  throw new Error('Unsupported commitment proof');
                })(),
        ),
      ),
    );
  }

  async compactBalances(
    request: import('@cardano-ibc/proto-types/build/ibc/cardano/v1/tx').CompactPacketBalancesRequest,
  ) {
    const leftDenoms = request.left_denoms ?? [];
    if (request.port_id !== 'transfer' || leftDenoms.length > 8)
      throw new Error('Invalid packet accounting compaction request');
    const deployment = await this.deployment(request.channel_id);
    return {
      unsigned_tx: await this.complete(
        request.signer,
        'compactPacketBalances',
        async () =>
          await buildPacketBalanceCompaction(
            this.lucid.lucid,
            deployment,
            request.left_lane ?? 0,
            request.right_lane ?? 0,
            leftDenoms.length ? leftDenoms : undefined,
          ),
      ),
    };
  }

  private async liquidity(
    deployment: PacketLaneDeployment,
    port: string,
    channel: string,
    denom: string,
    amount: bigint,
    sequence: bigint,
    availableInputs: (inputs: UTxO[]) => UTxO[],
  ) {
    return selectPacketLiquidity(
      availableInputs(await this.lucid.lucid.utxosAt(deployment.batchAddress)),
      deployment,
      port,
      channel,
      denom,
      amount,
      sequence,
    );
  }

  async registerVoucher(fullDenom: string, signer: string) {
    try {
      validateRegistrationTrace(fullDenom);
    } catch {
      throw new BadRequestException('Invalid voucher denomination trace');
    }
    const deployment = this.config.getOrThrow<DeploymentConfig>('deployment');
    const hash = buildVoucherDenomHashFromFullDenom(fullDenom);
    const update = await this.traces.prepareOnChainInsert(hash, fullDenom);
    if (update.kind === 'existing') return { registered: true };
    const unsigned = await this.complete(signer, 'registerVoucher', async () => ({
      tx: await registrationTransaction(this.lucid.lucid, this.lucid.LucidImporter, deployment, fullDenom, update),
      input: update.traceRegistryShardUtxo,
    }));
    return { registered: false, unsigned_tx: { value: Buffer.from(unsigned.value).toString('base64') } };
  }

  async settle(
    request: MsgRecvPacket | MsgAcknowledgement | MsgTimeout | MsgTimeoutOnClose,
    kind: 'receive' | 'acknowledge' | 'timeout',
  ) {
    const p: Packet = {
      ...request.packet,
      sequence: rpcInteger(request.packet.sequence),
      timeout_height: rpcHeight(request.packet.timeout_height),
      timeout_timestamp: rpcInteger(request.packet.timeout_timestamp),
    };
    const incoming = kind === 'receive';
    const channel = incoming ? p.destination_channel : p.source_channel;
    const port = incoming ? p.destination_port : p.source_port;
    const data = JSON.parse(Buffer.from(p.data).toString('utf8'));
    const ack =
      kind === 'acknowledge'
        ? JSON.parse(Buffer.from((request as MsgAcknowledgement).acknowledgement).toString('utf8'))
        : undefined;
    // The refund carries these exact bytes, escapes included, because the proof
    // commits to them. Reject other encodings before selecting liquidity.
    if (ack?.error) acknowledgementField((request as MsgAcknowledgement).acknowledgement, 'error');
    const prefix = `${p.source_port}/${p.source_channel}/`;
    const denom = incoming && data.denom.startsWith(prefix) ? data.denom.slice(prefix.length) : data.denom;
    const voucherDenom =
      incoming && !data.denom.startsWith(prefix)
        ? `${port}/${channel}/${data.denom}`
        : !incoming && (kind === 'timeout' || ack?.error) && data.denom.startsWith(`${port}/${channel}/`)
          ? data.denom
          : undefined;
    // Missing metadata defers only an otherwise valid voucher mint. Native
    // returns and error acknowledgements never need the reference NFT.
    const rejected = incoming && receiveAcknowledgement(p.source_port, p.source_channel, data) === VOUCHER_LIMIT_ACK;
    const reference = voucherDenom && !rejected ? await this.traces.voucherWitness(voucherDenom) : undefined;
    if (voucherDenom && !rejected && !reference) {
      if (!incoming) throw new Error('Missing registered voucher metadata for refund');
      throw new GrpcFailedPreconditionException(
        gatewayGrpcError(GATEWAY_GRPC_ERROR_CODE.VOUCHER_UNREGISTERED, 'Register this voucher on Cardano before receiving it'),
      );
    }
    if (incoming) {
      const initialization = await this.initialize({ signer: request.signer, channel_id: channel });
      if (initialization)
        return { result: 0, unsigned_tx: { ...initialization, type_url: '/ibc.cardano.v1.InitializePacketLanes' } };
    }
    const deployment = await this.deployment(channel);
    const packet = this.packet(p);
    const proofHeight = rpcHeight(request.proof_height);
    await this.resolvePacketClient(deployment, proofHeight);
    const height = record(proofHeight.revision_number, proofHeight.revision_height);
    const proof = this.proof(
      kind === 'receive'
        ? (request as MsgRecvPacket).proof_commitment
        : kind === 'timeout'
          ? (request as MsgTimeout).proof_unreceived
          : (request as MsgAcknowledgement).proof_acked,
    );
    let consolidating = false;
    let compacting = false;
    const unsigned_tx = await this.complete(request.signer, `packet${kind}`, async (from, to, availableInputs) => {
      let liquidity: UTxO[] = [];
      if (!voucherDenom && (kind !== 'acknowledge' || ack?.error)) {
        try {
          liquidity = await this.liquidity(deployment, port, channel, denom, BigInt(data.amount), p.sequence, availableInputs);
        } catch (error) {
          if (!(error instanceof FragmentedPacketLiquidityError)) throw error;
          // Reserve these inputs under the same wallet lock as settlement. Hermes
          // confirms this maintenance transaction before rebuilding the packet.
          const tx = await buildLiquidityRetirement(this.lucid.lucid, deployment, error.inputs, true);
          consolidating = true;
          return { tx, inputs: error.inputs };
        }
      }
      let built: Awaited<ReturnType<typeof buildPacketAcknowledgement>>;
      if (kind === 'receive') {
        try {
          built = await buildPacketReceive(this.lucid.lucid, deployment, packet, height, proof, liquidity, from, to);
        } catch (error) {
          if (!(error instanceof PacketLaneAccountingCapacityError)) throw error;
          const maintenance = await makeRoomForPacket(this.lucid.lucid, deployment, error, availableInputs);
          compacting = true;
          return maintenance;
        }
      } else if (kind === 'timeout' && 'proof_close' in request)
        built = await buildPacketTimeoutOnClose(
          this.lucid.lucid,
          deployment,
          packet,
          height,
          proof,
          this.proof(request.proof_close),
          BigInt(request.counterparty_upgrade_sequence ?? 0n),
          liquidity,
          from,
          to,
        );
      else if (kind === 'timeout')
        built = await buildPacketTimeout(this.lucid.lucid, deployment, packet, height, proof, liquidity, from, to);
      else if (ack?.error)
        built = await buildPacketRejection(
          this.lucid.lucid,
          deployment,
          packet,
          height,
          proof,
          liquidity,
          (request as MsgAcknowledgement).acknowledgement,
          from,
          to,
        );
      else {
        if (ack?.result !== 'AQ==') throw new Error('Unsupported transfer acknowledgement');
        built = await buildPacketAcknowledgement(this.lucid.lucid, deployment, packet, height, proof, from, to);
      }
      const tx = built.tx;
      if (reference) tx.readFrom([reference]);
      return { tx, inputs: [built.input, ...liquidity] };
    });
    if (compacting) {
      return { result: 0, unsigned_tx: { ...unsigned_tx, type_url: '/ibc.cardano.v1.CompactPacketBalances' } };
    }
    return {
      result: 0,
      unsigned_tx: consolidating
        ? { ...unsigned_tx, type_url: '/ibc.cardano.v1.ConsolidatePacketLiquidity' }
        : unsigned_tx,
    };
  }
}
