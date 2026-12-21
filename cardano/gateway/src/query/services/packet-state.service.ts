import { StaleImplementationRegistryError } from '@cardano-ibc/tx-builder-runtime/migrationRuntime';
import { GrpcFailedPreconditionException } from '../../exception/grpc_exceptions';
import { PacketMerkleTree, receiveAcknowledgement } from '@cardano-ibc/tx-builder-runtime/packetLaneTransactions';
import { packetLane, packetLaneTokenName } from '@cardano-ibc/tx-builder/dist/packet-lanes';
import type { Constr, Data } from '@lucid-evolution/lucid';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { encodeCanonical } from 'cbor';
import type { DeploymentConfig } from '../../config/bridge-manifest';
import { serializeExistenceProof, serializeNonExistenceProof } from '../../shared/helpers/ics23-proof-serialization';
import { LucidService } from '../../shared/modules/lucid/lucid.service';
import type { HostStateDatum } from '../../shared/types/host-state-datum';
import { HISTORY_SERVICE, type HistoryService } from './history.service';
import { latestPacketProofHeight } from './settled-proof-height';
import { loadStakeWeightedStabilityEvidenceByHeight } from './stability-evidence';


export { latestPacketProofHeight } from './settled-proof-height';

type PacketEntrySelection = {
  sequences?: readonly bigint[];
  offset?: number;
  limit?: number;
  reverse?: boolean;
  after?: bigint;
  blockHash?: string;
};

function selectedPacketPage(entries: Map<bigint, string>, selection: PacketEntrySelection) {
  const reverse = selection.reverse ?? false;
  const ordered = [...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  if (reverse) ordered.reverse();
  const after = selection.after;
  const remaining = after === undefined ? ordered : ordered.filter(([sequence]) => reverse ? sequence < after : sequence > after);
  const offset = selection.offset ?? 0;
  const limit = selection.limit ?? remaining.length;
  const page = new Map(remaining.slice(offset, offset + limit));
  return { entries: page, total: entries.size, hasMore: offset + page.size < remaining.length };
}

function snapshotInteger(value: bigint | number): number {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 0) throw new Error('Snapshot integer exceeds supported exact range');
  return result;
}

@Injectable()
export class PacketStateService {
  constructor(
    private readonly config: ConfigService,
    private readonly lucid: LucidService,
    @Inject(HISTORY_SERVICE) private readonly history: HistoryService,
    private readonly logger: Logger,
  ) {}

  async height(requested?: bigint) {
    if (requested && requested > 0n) {
      await loadStakeWeightedStabilityEvidenceByHeight({
        historyService: this.history,
        logger: this.logger,
        height: requested,
      });
      return requested;
    }
    try {
      await this.lucid.assertMigrationOperational();
    } catch (error) {
      if (error instanceof StaleImplementationRegistryError) {
        throw new GrpcFailedPreconditionException(error.message);
      }
      throw error;
    }
    return latestPacketProofHeight(this.history, this.logger);
  }

  async laneMetadata(port: string, channel: string, lane: number, height: bigint) {
    const config = this.config.getOrThrow<DeploymentConfig>('deployment').packetState;
    const name = packetLaneTokenName(port, channel, lane, config.laneCount);
    const output = await this.history.findUtxoByUnitAtOrBeforeBlockNo(config.state.scriptHash + name, height);
    const { Data, Constr, toText } = this.lucid.LucidImporter;
    if (!output.datum) throw new Error('Packet lane datum is unavailable');
    const datum = Data.from(output.datum);
    if (
      !(datum instanceof Constr) ||
      datum.index !== 0 ||
      datum.fields.length !== 12 ||
      toText(String(datum.fields[0])) !== port ||
      toText(String(datum.fields[1])) !== channel ||
      datum.fields[2] !== BigInt(lane) ||
      datum.fields[3] !== BigInt(config.laneCount) ||
      typeof datum.fields[5] !== 'string' || !/^[0-9a-f]{64}$/.test(datum.fields[5]) ||
      !(datum.fields[6] instanceof Map) || !Array.isArray(datum.fields[7]) || datum.fields[7].length !== 0 ||
      !(datum.fields[8] instanceof Map) || datum.fields[8].size !== 0
    )
      throw new Error('Invalid historical packet lane identity');
    return { output, datum, name };
  }

  async lane(port: string, channel: string, lane: number, height: bigint) {
    const { output, datum, name } = await this.laneMetadata(port, channel, lane, height);
    const config = this.config.getOrThrow<DeploymentConfig>('deployment').packetState;
    const tree = await this.history.rebuildPacketLaneTreeAtBlock(height, {
      txHash: output.txHash,
      outputIndex: output.outputIndex,
      address: output.address,
      datum: output.datum,
      assets: { [config.state.scriptHash + name]: 1n },
    });
    return { output, datum, tree: tree.tree, name };
  }

  async proof(
    port: string,
    channel: string,
    sequence: bigint,
    kind: 'commitments' | 'receipts' | 'acks',
    requested?: bigint,
  ) {
    const height = await this.height(requested);
    const block = await this.history.findBlockByHeight(height);
    if (!block) throw new Error('Proof block missing');
    const count = this.config.getOrThrow<DeploymentConfig>('deployment').packetState.laneCount;
    const lane = await this.lane(port, channel, packetLane(port, channel, sequence, count), height);
    const key = `${kind}/ports/${port}/channels/${channel}/sequences/${sequence}`;
    const value = lane.tree.get(key)?.toString('hex');
    const proof = value
      ? serializeExistenceProof(lane.tree.generateProof(key))
      : serializeNonExistenceProof(lane.tree.generateNonExistenceProof(key));
    // Re-read the historical reference to detect a rollback during construction.
    const again = await this.laneMetadata(port, channel, Number(lane.datum.fields[2]), height);
    if ((await this.history.findBlockByHeight(height))?.hash !== block.hash) throw new Error('Proof block rolled back');
    if (again.output.txHash !== lane.output.txHash || again.output.outputIndex !== lane.output.outputIndex)
      throw new Error('Packet state rolled back during proof construction');
    return { value, proof, proof_height: { revision_number: 0n, revision_height: height } };
  }

  async entries(
    port: string, channel: string, kind: 'commitments' | 'acks' | 'receipts', requested?: bigint,
    selection: PacketEntrySelection = {},
  ) {
    const height = await this.height(requested);
    const block = await this.history.findBlockByHeight(height);
    if (!block) throw new Error('Packet entries block missing');
    if (selection.blockHash && selection.blockHash !== block.hash) throw new Error('Packet pagination snapshot rolled back');
    const config = this.config.getOrThrow<DeploymentConfig>('deployment').packetState;
    const count = config.laneCount;
    if (!/^channel-(0|[1-9][0-9]*)$/.test(channel)) throw new Error('Invalid packet channel ID');
    const { Data, Constr, toText } = this.lucid.LucidImporter;
    const registry = await this.history.findUtxoByUnitAtOrBeforeBlockNo(
      config.state.scriptHash + Buffer.from('ibc_packet_registry').toString('hex'), height,
    );
    const registryDatum = Data.from(registry.datum!);
    if (!(registryDatum instanceof Constr) || registryDatum.index !== 0 ||
        registryDatum.fields.length !== 1 || typeof registryDatum.fields[0] !== 'bigint' || registryDatum.fields[0] < 0n)
      throw new Error('Invalid historical packet registry');
    const channelIndex = BigInt(channel.slice(8));
    if (channelIndex >= registryDatum.fields[0]) {
      // Lanes are initialized in channel order. A real channel beyond this
      // authenticated boundary cannot have received or sent any packets yet.
      const output = await this.history.findUtxoByUnitAtOrBeforeBlockNo(
        this.lucid.getChannelTokenUnit(channelIndex).join(''), height,
      );
      if (!output?.datum) throw new Error('Historical channel datum is unavailable');
      const datum = Data.from(output.datum);
      if (!(datum instanceof Constr) || datum.index !== 0 || toText(String(datum.fields[1])) !== port)
        throw new Error('Invalid historical channel identity');
      if ((await this.history.findBlockByHeight(height))?.hash !== block.hash)
        throw new Error('Packet entries block rolled back');
      return { height: { revision_number: 0n, revision_height: height }, entries: new Map<bigint, string>(), total: 0, hasMore: false, blockHash: block.hash };
    }
    let result = new Map<bigint, string>();
    let total = 0;
    let hasMore = false;
    if (selection.sequences) {
      const groups = new Map<number, bigint[]>();
      for (const sequence of selection.sequences) {
        const index = packetLane(port, channel, sequence, count);
        const sequences = groups.get(index) ?? [];
        sequences.push(sequence);
        groups.set(index, sequences);
      }
      for (const [index, sequences] of groups) {
        const { tree } = await this.lane(port, channel, index, height);
        for (const sequence of sequences) {
          const value = tree.get(`${kind}/ports/${port}/channels/${channel}/sequences/${sequence}`);
          if (value) result.set(sequence, value.toString('hex'));
        }
      }
      const page = selectedPacketPage(result, selection);
      result = page.entries;
      total = page.total;
      hasMore = page.hasMore;
    } else {
      const offset = selection.offset ?? 0, limit = selection.limit ?? 100;
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 4096) throw new Error('Invalid packet pagination');
      const reverse = selection.reverse ?? false;
      const trees = await Promise.all(Array.from({ length: count }, async (_, index) => (await this.lane(port, channel, index, height)).tree));
      total = trees.reduce((sum, tree) => sum + tree.count(kind), 0);
      const after = selection.after;
      const boundary = after ?? (offset ? PacketMerkleTree.sequenceAt(trees, kind, offset, reverse) : undefined);
      let skipped = offset;
      if (after !== undefined) {
        skipped = trees.reduce((sum, tree) => sum + (reverse
          ? tree.count(kind) - tree.countBefore(kind, after)
          : tree.countBefore(kind, after + 1n)), 0);
      }
      if (!offset || boundary !== undefined) {
        const heads = trees.map(tree => {
          const position = boundary === undefined ? 0 : reverse
            ? tree.count(kind) - tree.countBefore(kind, boundary + (after === undefined ? 1n : 0n))
            : tree.countBefore(kind, boundary + (after === undefined ? 0n : 1n));
          return { tree, position, entry: tree.entriesPage(kind, position, 1, reverse)[0] };
        });
        while (result.size < limit) {
          const next = heads.filter(head => head.entry).sort((a, b) => {
            const order = a.entry[0] < b.entry[0] ? -1 : a.entry[0] > b.entry[0] ? 1 : 0;
            return reverse ? -order : order;
          })[0];
          if (!next) break;
          result.set(...next.entry);
          if (result.size < limit) next.entry = next.tree.entriesPage(kind, ++next.position, 1, reverse)[0];
        }
      }
      hasMore = skipped + result.size < total;
    }
    if ((await this.history.findBlockByHeight(height))?.hash !== block.hash) throw new Error('Packet entries block rolled back');
    return {
      height: { revision_number: 0n, revision_height: height }, entries: result, total,
      hasMore, blockHash: block.hash,
    };
  }

  async occupancy(port: string, channel: string) {
    const height = await this.height();
    const block = await this.history.findBlockByHeight(height);
    if (!block) throw new Error('Occupancy block missing');
    const count = this.config.getOrThrow<DeploymentConfig>('deployment').packetState.laneCount;
    const lanes = [];
    for (let index = 0; index < count; index++) {
      const { datum, tree } = await this.lane(port, channel, index, height);
      const commitments = (datum.fields[6] as Map<bigint, string>).size;
      const receipts = tree.count('receipts');
      const acknowledgements = tree.count('acks');
      const entries = commitments;
      lanes.push({
        lane: index,
        commitments,
        receipts,
        acknowledgements,
        entries,
        capacity: 64,
      });
    }
    if ((await this.history.findBlockByHeight(height))?.hash !== block.hash)
      throw new Error('Packet state rolled back during occupancy query');
    return { port_id: port, channel_id: channel, height: height.toString(), lanes };
  }

  async events(txHash: string) {
    const config = this.config.getOrThrow<DeploymentConfig>('deployment');
    const evidence = await this.history.findTransactionEvidenceByHash(txHash);
    if (!evidence) return [];
    const { CML, Data, Constr, toText } = this.lucid.LucidImporter;
    const policies = CML.TransactionBody.from_cbor_hex(evidence.txBodyCborHex).mint()?.keys();
    if (!policies) return [];
    const names = Array.from({ length: policies.len() }, (_, index) => policies.get(index).to_hex()).sort();
    const index = names.indexOf(config.packetState.batch.scriptHash);
    if (index < 0) return [];
    const redeemer = evidence.redeemers.find((r) => r.type === 'mint' && r.index === index);
    if (!redeemer) throw new Error('Indexed packet transaction lacks its batch redeemer');
    const authorized = Data.from(redeemer.data) as Constr<Data>;
    if (!(authorized instanceof Constr) || authorized.index !== 0 || authorized.fields.length !== 3)
      throw new Error('Invalid packet authorization');
    const token = authorized.fields[0] as Constr<Data>;
    if (token.fields[0] !== config.validators.mintChannelStt.scriptHash)
      throw new Error('Unexpected packet channel policy');
    const channel = await this.history.findUtxoByUnitAtOrBeforeBlockNo(
      String(token.fields[0]) + String(token.fields[1]),
      BigInt(evidence.blockNo),
    );
    const channelDatum = await this.lucid.decodeDatum<import('../../shared/types/channel/channel-datum').ChannelDatum>(
      channel.datum!,
      'channel',
    );
    const rootOperation = authorized.fields[1] as Constr<Data>;
    const operations = rootOperation.index === 9 ? rootOperation.fields[0] as Constr<Data>[] : [rootOperation];
    if (rootOperation.index === 9 && (operations.length !== 2 || operations.some(operation => operation.index !== 1))) {
      throw new Error('Invalid acknowledgement batch');
    }
    return operations.flatMap(operation => {
      if (![0, 1, 2, 5, 6, 7].includes(operation.index)) return [];
      const packets =
        operation.index === 0 ? (operation.fields[2] as Constr<Data>[]) : [operation.fields[0] as Constr<Data>];
      return packets.flatMap((packet, index) => {
        const height = packet.fields[6] as Constr<Data>;
        const attributes: Record<string, string> = {
          packet_sequence: String(packet.fields[0]),
          packet_src_port: toText(String(packet.fields[1])),
          packet_src_channel: toText(String(packet.fields[2])),
          packet_dst_port: toText(String(packet.fields[3])),
          packet_dst_channel: toText(String(packet.fields[4])),
          packet_data: toText(String(packet.fields[5])),
          packet_data_hex: String(packet.fields[5]),
          packet_timeout_height: `${height.fields[0]}-${height.fields[1]}`,
          packet_timeout_timestamp: String(packet.fields[7]),
          packet_channel_ordering: 'ORDER_UNORDERED',
          packet_connection: toText(channelDatum.state.channel.connection_hops[0]),
        };
        if (operation.index === 0) {
          const intent = (operation.fields[1] as Constr<Data>[])[index];
          attributes.intent_tx_hash = String(intent.fields[0]);
          attributes.intent_output_index = String(intent.fields[1]);
        }
        const make = (type: string, values = attributes) => ({
          type,
          event_attribute: Object.entries(values).map(([key, value]) => ({ key, value, index: true })),
        });
        if (operation.index === 5) {
          const ack = receiveAcknowledgement(
            attributes.packet_src_port,
            attributes.packet_src_channel,
            JSON.parse(attributes.packet_data),
          );
          return [
            make('recv_packet'),
            make('write_acknowledgement', {
              ...attributes,
              packet_ack: ack,
              packet_ack_hex: Buffer.from(ack).toString('hex'),
            }),
          ];
        }
        if (operation.index === 1 || operation.index === 6) {
          // Rebuild the proven bytes; a text round trip could alter the error.
          const ack =
            operation.index === 1
              ? Buffer.from('{"result":"AQ=="}')
              : Buffer.concat([
                  Buffer.from('{"error":"'),
                  Buffer.from(String(operation.fields[2]), 'hex'),
                  Buffer.from('"}'),
                ]);
          attributes.packet_ack = ack.toString('utf8');
          attributes.packet_ack_hex = ack.toString('hex');
        }
        return [
          make(
            operation.index === 0
              ? 'send_packet'
              : [2, 7].includes(operation.index)
                ? 'timeout_packet'
                : 'acknowledge_packet',
          ),
        ];
      });
    });
  }

  async snapshot(height: bigint): Promise<Uint8Array> {
    const config = this.config.getOrThrow<DeploymentConfig>('deployment').packetState;
    const block = await this.history.findBlockByHeight(height);
    if (!block) throw new Error('Snapshot block missing');
    const host = await this.history.findHostStateUtxoAtOrBeforeBlockNo(height);
    const hostDatum = await this.lucid.decodeDatum<HostStateDatum>(host.datum!, 'host_state');
    const registry = await this.history.findUtxoByUnitAtOrBeforeBlockNo(
      config.state.scriptHash + Buffer.from('ibc_packet_registry').toString('hex'),
      height,
    );
    const data = this.lucid.LucidImporter.Data.from(registry.datum!) as Constr<Data>;
    const channelCount = data.fields[0] as bigint;
    const lanes: Record<string, unknown> = {};
    for (let channelIndex = 0n; channelIndex < channelCount; channelIndex++) {
      const channel = `channel-${channelIndex}`;
      const unit = this.lucid.getChannelTokenUnit(channelIndex).join('');
      const output = await this.history.findUtxoByUnitAtOrBeforeBlockNo(unit, height);
      const channelDatum = this.lucid.LucidImporter.Data.from(output.datum!) as Constr<Data>;
      const port = this.lucid.LucidImporter.toText(String(channelDatum.fields[1]));
      for (let index = 0; index < config.laneCount; index++) {
        const lane = await this.laneMetadata(port, channel, index, height);
        lanes[lane.name] = {
          State: {
            Port: port,
            Channel: channel,
            Lane: index,
            LaneCount: config.laneCount,
            Height: snapshotInteger(height),
            Version: snapshotInteger(lane.datum.fields[4] as bigint),
            Root: Buffer.from(String(lane.datum.fields[5]), 'hex'),
          },
          TxHash: lane.output.txHash,
          OutputIndex: lane.output.outputIndex,
        };
      }
    }
    const after = await this.history.findBlockByHeight(height);
    if (after?.hash !== block.hash) throw new Error('Snapshot block rolled back');
    return encodeCanonical({
      Height: snapshotInteger(height),
      BlockHash: block.hash,
      HostTxHash: host.txHash,
      HostOutputIndex: host.outputIndex,
      HostRoot: Buffer.from(hostDatum.state.ibc_state_root, 'hex'),
      Lanes: lanes,
    });
  }
}
