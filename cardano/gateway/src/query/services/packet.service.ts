import { createHash } from 'node:crypto';
import { decodePacketCursor, encodePacketCursor } from '../helpers/packet-pagination';
import { PacketStateService } from './packet-state.service';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { LucidService } from '@shared/modules/lucid/lucid.service';
import {
  QueryPacketAcknowledgementRequest,
  QueryPacketAcknowledgementResponse,
  QueryPacketAcknowledgementsRequest,
  QueryPacketAcknowledgementsResponse,
  QueryPacketCommitmentRequest,
  QueryPacketCommitmentResponse,
  QueryPacketCommitmentsRequest,
  QueryPacketCommitmentsResponse,
  QueryPacketReceiptRequest,
  QueryPacketReceiptResponse,
  QueryUnreceivedPacketsRequest,
  QueryUnreceivedPacketsResponse,
  QueryUnreceivedAcksRequest,
  QueryUnreceivedAcksResponse,
  QueryProofUnreceivedPacketsRequest,
  QueryProofUnreceivedPacketsResponse,
  QueryNextSequenceReceiveRequest,
  QueryNextSequenceReceiveResponse,
} from '@cardano-ibc/proto-types/build/ibc/core/channel/v1/query';
import { paginate } from '../../shared/helpers/pagination';
import {
  ACK_RESULT,
  CHANNEL_ID_PREFIX,
  CHANNEL_TOKEN_PREFIX,
  REDEEMER_EMPTY_DATA,
  REDEEMER_TYPE,
} from '../../constant';
import { ChannelDatum, decodeChannelDatum } from '../../shared/types/channel/channel-datum';
import {
  assertChannelBoundToPort,
  validQueryPacketAcknowledgementParam,
  validQueryPacketAcknowledgementsParam,
  validQueryPacketCommitmentParam,
  validQueryPacketCommitmentsParam,
  validQueryPacketReceiptParam,
  validQueryUnreceivedPacketsParam,
  validQueryUnreceivedAcksParam,
  validQueryProofUnreceivedPacketsParam,
  validQueryNextSequenceReceiveParam,
} from '../helpers/channel.validate';
import { convertHex2String, convertString2Hex, hashSHA256 } from '../../shared/helpers/hex';
import {
  GrpcInvalidArgumentException,
  GrpcInternalException,
  GrpcNotFoundException,
} from '~@/exception/grpc_exceptions';
import { VOUCHER_LIMIT_ACK } from '@cardano-ibc/tx-builder-runtime/packetLaneTransactions';
import { IbcTreeStateStore } from '../../shared/helpers/ibc-state-root';
import { serializeExistenceProof, serializeNonExistenceProof } from '../../shared/helpers/ics23-proof-serialization';
import { HISTORY_SERVICE, HistoryService } from './history.service';
import { assertProofContextHostState, resolveProofContextForQuery } from './proof-context';
import { IbcTreeCacheService } from '../../shared/services/ibc-tree-cache.service';
import { ProofQueryOptions } from '../helpers/query-height';
import { decodeSpendChannelRedeemer } from '../../shared/types/channel/channel-redeemer';
import { decodeIBCModuleRedeemer } from '../../shared/types/port/ibc_module_redeemer';
import {
  acknowledgementCommitmentFromResponse,
  acknowledgementHexFromResponse,
} from '../../shared/helpers/acknowledgement';

const SUCCESS_ACKNOWLEDGEMENT_HEX = convertString2Hex(JSON.stringify({ result: ACK_RESULT }));
const SUCCESS_ACKNOWLEDGEMENT_COMMITMENT = hashSHA256(SUCCESS_ACKNOWLEDGEMENT_HEX).toLowerCase();
const TRANSFER_ACKS = new Map([
  [SUCCESS_ACKNOWLEDGEMENT_COMMITMENT, SUCCESS_ACKNOWLEDGEMENT_HEX],
  [hashSHA256(convertString2Hex(VOUCHER_LIMIT_ACK)).toLowerCase(), convertString2Hex(VOUCHER_LIMIT_ACK)],
]);

@Injectable()
export class PacketService {
  constructor(
    private readonly logger: Logger,
    private configService: ConfigService,
    @Inject(LucidService) private lucidService: LucidService,
    @Inject(HISTORY_SERVICE) private historyService: HistoryService,
    @Inject(IbcTreeCacheService) private ibcTreeCacheService: IbcTreeCacheService,
    private readonly ibcTreeStore: IbcTreeStateStore,
    private readonly packetState: PacketStateService,
  ) {}

  private async lanePacketList(
    request: QueryPacketCommitmentsRequest | QueryPacketAcknowledgementsRequest,
    kind: 'commitments' | 'acks',
    options: ProofQueryOptions = {},
  ) {
    const pagination = request.pagination;
    const reverse = pagination?.reverse ?? false;
    const sequences = kind === 'acks' && 'packet_commitment_sequences' in request && request.packet_commitment_sequences?.length
      ? request.packet_commitment_sequences.map(BigInt)
      : undefined;
    const filter = sequences ? createHash('sha256').update([...new Set(sequences.map(String))].sort().join(',')).digest('hex') : '*';
    const scope = `${kind}/${request.port_id}/${request.channel_id}/${filter}`;
    const cursor = pagination?.key?.length ? decodePacketCursor(pagination.key, scope, reverse) : undefined;
    const offset = Number(pagination?.offset ?? 0);
    const limit = Number(pagination?.limit || 100n);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 4096 ||
        (cursor && offset !== 0))
      throw new GrpcInvalidArgumentException('Invalid packet pagination');
    if (cursor && options.queryHeight !== undefined && options.queryHeight !== BigInt(cursor.height))
      throw new GrpcInvalidArgumentException('Packet pagination snapshot height does not match requested height');
    const { entries, height, total, hasMore, blockHash } = await this.packetState.entries(
      request.port_id, request.channel_id, kind, cursor ? BigInt(cursor.height) : options.queryHeight,
      { offset, limit, reverse, sequences, after: cursor ? BigInt(cursor.sequence) : undefined, blockHash: cursor?.blockHash },
    );
    const selected = [...entries];
    return {
      packets: selected.map(([sequence, value]) => ({
        port_id: request.port_id,
        channel_id: request.channel_id,
        sequence,
        data: Buffer.from(value, 'hex'),
      })),
      height,
      pagination: {
        next_key:
          hasMore && selected.length ? encodePacketCursor({
            scope, reverse, sequence: selected[selected.length - 1][0].toString(),
            height: height.revision_height.toString(), blockHash,
          }) : new Uint8Array(),
        total: pagination?.count_total ? BigInt(total) : 0n,
      },
    };
  }

  private async getProofContext(requestedHeight?: bigint) {
    return resolveProofContextForQuery({
      ibcTreeStore: this.ibcTreeStore,
      logger: this.logger,
      lucidService: this.lucidService,
      historyService: this.historyService,
      ibcTreeCacheService: this.ibcTreeCacheService,
      context: 'queryPacketProof',
      requestedHeight,
    });
  }

  private async getChannelUtxo(channelId: string, queryHeight: bigint) {
    const [mintChannelPolicyId, channelTokenName] = this.lucidService.getChannelTokenUnit(BigInt(channelId));
    const channelTokenUnit = mintChannelPolicyId + channelTokenName;
    return this.historyService.findUtxoByUnitAtOrBeforeBlockNo(channelTokenUnit, queryHeight);
  }

  private packetMatchesAcknowledgementQuery(
    packet: any,
    params: {
      portId: string;
      channelId: string;
      sequence: bigint;
      counterpartyPortId: string;
      counterpartyChannelId: string;
    },
  ): boolean {
    const packetSequence = BigInt(packet.sequence);
    const destinationPort = convertHex2String(packet.destination_port);
    const destinationChannel = convertHex2String(packet.destination_channel);
    const sourcePort = convertHex2String(packet.source_port);
    const sourceChannel = convertHex2String(packet.source_channel);

    return (
      packetSequence === params.sequence &&
      destinationPort === params.portId &&
      destinationChannel === `${CHANNEL_ID_PREFIX}-${params.channelId}` &&
      (!params.counterpartyPortId || sourcePort === params.counterpartyPortId) &&
      (!params.counterpartyChannelId || sourceChannel === params.counterpartyChannelId)
    );
  }

  private findMatchingRecvPacketRedeemer(
    redeemers: Array<{ type: string; data: string }>,
    params: {
      portId: string;
      channelId: string;
      sequence: bigint;
      counterpartyPortId: string;
      counterpartyChannelId: string;
    },
  ): boolean {
    for (const redeemer of redeemers.filter((candidate) => candidate.type === REDEEMER_TYPE.SPEND)) {
      try {
        const channelRedeemer = decodeSpendChannelRedeemer(redeemer.data, this.lucidService.LucidImporter);
        const packet = (channelRedeemer as any).RecvPacket?.packet;
        if (packet && this.packetMatchesAcknowledgementQuery(packet, params)) {
          return true;
        }
      } catch {
        continue;
      }
    }

    return false;
  }

  private findAcknowledgementHexInModuleRedeemers(
    redeemers: Array<{ type: string; data: string }>,
    committedAcknowledgement: string,
  ): string | null {
    const normalizedCommitment = committedAcknowledgement.toLowerCase();

    for (const redeemer of redeemers.filter((candidate) => candidate.type === REDEEMER_TYPE.SPEND)) {
      try {
        const moduleRedeemer = decodeIBCModuleRedeemer(redeemer.data, this.lucidService.LucidImporter) as any;
        const callbacks = Array.isArray(moduleRedeemer.Callback) ? moduleRedeemer.Callback : [];
        for (const callback of callbacks) {
          const acknowledgementResponse = callback.OnRecvPacket?.acknowledgement?.response;
          if (!acknowledgementResponse) continue;

          const acknowledgementCommitment =
            acknowledgementCommitmentFromResponse(acknowledgementResponse).toLowerCase();
          if (acknowledgementCommitment === normalizedCommitment) {
            return acknowledgementHexFromResponse(acknowledgementResponse);
          }
        }
      } catch {
        continue;
      }
    }

    return null;
  }

  private async findRawAcknowledgementHexFromHistory(params: {
    channelId: string;
    portId: string;
    sequence: bigint;
    committedAcknowledgement: string;
    channelDatum: ChannelDatum;
    proofHeight?: bigint;
  }): Promise<string | null> {
    const [mintChannelPolicyId, channelTokenName] = this.lucidService.getChannelTokenUnit(BigInt(params.channelId));
    const utxos = await this.historyService.findUtxosByPolicyIdAndPrefixTokenName(
      mintChannelPolicyId,
      channelTokenName || CHANNEL_TOKEN_PREFIX,
    );
    const counterpartyPortId = convertHex2String(params.channelDatum.state.channel.counterparty.port_id);
    const counterpartyChannelId = convertHex2String(params.channelDatum.state.channel.counterparty.channel_id);
    const seenTxs = new Set<string>();

    for (const utxo of utxos) {
      if (params.proofHeight !== undefined && BigInt(utxo.blockNo) > params.proofHeight) continue;
      const normalizedTxHash = utxo.txHash.toLowerCase();
      if (seenTxs.has(normalizedTxHash)) continue;
      seenTxs.add(normalizedTxHash);

      const evidence = await this.historyService.findTransactionEvidenceByHash(normalizedTxHash);
      if (!evidence) continue;

      const redeemers = evidence.redeemers.filter((redeemer) => redeemer.data !== REDEEMER_EMPTY_DATA);
      const recvPacketMatches = this.findMatchingRecvPacketRedeemer(redeemers, {
        portId: params.portId,
        channelId: params.channelId,
        sequence: params.sequence,
        counterpartyPortId,
        counterpartyChannelId,
      });
      if (!recvPacketMatches) continue;

      const acknowledgementHex = this.findAcknowledgementHexInModuleRedeemers(
        redeemers,
        params.committedAcknowledgement,
      );
      if (acknowledgementHex) return acknowledgementHex;
    }

    return null;
  }

  private async resolveAcknowledgementHex(params: {
    channelId: string;
    portId: string;
    sequence: bigint;
    committedAcknowledgement: string;
    channelDatum: ChannelDatum;
    proofHeight?: bigint;
  }): Promise<string> {
    const normalizedCommitment = params.committedAcknowledgement.toLowerCase();
    if (normalizedCommitment === SUCCESS_ACKNOWLEDGEMENT_COMMITMENT) {
      return SUCCESS_ACKNOWLEDGEMENT_HEX;
    }

    const acknowledgementHex = await this.findRawAcknowledgementHexFromHistory(params);
    if (acknowledgementHex) return acknowledgementHex;

    throw new GrpcInternalException(
      `IBC acknowledgement bytes for ${params.portId}/channel-${params.channelId}/${params.sequence.toString()} could not be resolved from history; only commitment ${params.committedAcknowledgement} is stored on-chain`,
    );
  }

  async queryPacketAcknowledgement(
    request: QueryPacketAcknowledgementRequest,
    options: ProofQueryOptions = {},
  ): Promise<QueryPacketAcknowledgementResponse> {
    if (request.port_id === 'transfer') {
      const { value, ...proof } = await this.packetState.proof(
        request.port_id,
        request.channel_id,
        BigInt(request.sequence),
        'acks',
        options.queryHeight,
      );
      if (!value) throw new GrpcNotFoundException('Packet acknowledgement not found');
      const preimage = TRANSFER_ACKS.get(value);
      if (!preimage) throw new GrpcInternalException('Acknowledgement preimage unavailable');
      return { acknowledgement: Buffer.from(preimage, 'hex'), ...proof };
    }

    const { channel_id: channelId, port_id: portId, sequence } = validQueryPacketAcknowledgementParam(request);
    this.logger.log(`channelId = ${channelId}, portId = ${portId}, sequence=${sequence}`, 'QueryPacketAcknowledgement');

    const proofContext = await this.getProofContext(options.queryHeight);
    const utxo = await this.getChannelUtxo(channelId, proofContext.proofHeight);
    const channelDatumDecoded: ChannelDatum = await decodeChannelDatum(utxo.datum!, this.lucidService.LucidImporter);
    assertChannelBoundToPort(channelDatumDecoded.port, portId, channelId);
    const packetAcknowledgement = channelDatumDecoded.state.packet_acknowledgement.get(BigInt(sequence));
    if (!packetAcknowledgement) {
      throw new GrpcNotFoundException("Not found: 'Packet Acknowledgement' not found");
    }
    const acknowledgementHex = await this.resolveAcknowledgementHex({
      channelId,
      portId,
      sequence: BigInt(sequence),
      committedAcknowledgement: packetAcknowledgement,
      channelDatum: channelDatumDecoded,
      proofHeight: proofContext.proofHeight,
    });

    // Generate ICS-23 proof from the IBC state tree
    // Path: acks/ports/{portId}/channels/{channelId}/sequences/{sequence}
    const ibcPath = `acks/ports/${portId}/channels/channel-${channelId}/sequences/${sequence}`;
    await assertProofContextHostState(proofContext, this.historyService, this.lucidService);
    const tree = proofContext.tree;
    let ackProof: Buffer;
    try {
      const existenceProof = tree.generateProof(ibcPath);
      ackProof = serializeExistenceProof(existenceProof);

      this.logger.log(
        `Generated ICS-23 proof for packet ack ${channelId}/${sequence}, proof size: ${ackProof.length} bytes`,
      );
    } catch (error) {
      this.logger.error(`Failed to generate ICS-23 proof for ${ibcPath}: ${error.message}`);
      throw new GrpcInternalException(`Proof generation failed: ${error.message}`);
    }

    const response: QueryPacketAcknowledgementResponse = {
      acknowledgement: Buffer.from(acknowledgementHex, 'hex'),
      proof: ackProof, // ICS-23 Merkle proof
      proof_height: {
        revision_number: 0,
        revision_height: proofContext.proofHeight,
      },
    } as unknown as QueryPacketAcknowledgementResponse;
    return response;
  }

  async queryPacketAcknowledgements(
    request: QueryPacketAcknowledgementsRequest,
    options: ProofQueryOptions = {},
  ): Promise<QueryPacketAcknowledgementsResponse> {
    if (request.port_id === 'transfer') {
      const { packets, ...rest } = await this.lanePacketList(request, 'acks', options);
      return { acknowledgements: packets, ...rest };
    }

    const {
      channel_id: channelId,
      port_id: portId,
      pagination: paginationReq,
    } = validQueryPacketAcknowledgementsParam(request);
    this.logger.log(`channelId = ${channelId}, portId = ${portId}`, 'QueryPacketAcknowledgements');

    const proofContext = await this.getProofContext(options.queryHeight);
    const utxo = await this.getChannelUtxo(channelId, proofContext.proofHeight);
    const channelDatumDecoded: ChannelDatum = await decodeChannelDatum(utxo.datum!, this.lucidService.LucidImporter);
    assertChannelBoundToPort(channelDatumDecoded.port, portId, channelId);
    const requested = new Set(request.packet_commitment_sequences?.map(BigInt) ?? []);
    const { items: packetAckSeqs, pagination } = paginate(
      [...channelDatumDecoded.state.packet_acknowledgement.keys()].filter(sequence => !requested.size || requested.has(sequence)),
      (sequence) => sequence.toString().padStart(20, '0'),
      paginationReq,
    );

    await assertProofContextHostState(proofContext, this.historyService, this.lucidService);
    const queryHeight = proofContext.proofHeight;
    const response: QueryPacketAcknowledgementsResponse = {
      acknowledgements: packetAckSeqs.map((seq) => ({
        /** channel port identifier. */
        port_id: convertHex2String(channelDatumDecoded.port),
        /** channel unique identifier. */
        channel_id: `${CHANNEL_ID_PREFIX}-${request.channel_id}`,
        /** packet sequence. */
        sequence: seq.toString(),
        /** embedded data that represents packet state. */
        data: Buffer.from(channelDatumDecoded.state.packet_acknowledgement.get(seq)!, 'hex'),
      })),
      /** pagination response */
      pagination,
      /** query block height */
      height: {
        revision_number: BigInt(0), // Cardano uses revision 0; revision_height is an accepted anchor block number.
        revision_height: queryHeight,
      },
    } as unknown as QueryPacketAcknowledgementsResponse;
    return response;
  }

  async queryPacketCommitment(
    request: QueryPacketCommitmentRequest,
    options: ProofQueryOptions = {},
  ): Promise<QueryPacketCommitmentResponse> {
    if (request.port_id === 'transfer') {
      const { value, ...proof } = await this.packetState.proof(
        request.port_id,
        request.channel_id,
        BigInt(request.sequence),
        'commitments',
        options.queryHeight,
      );
      if (!value) throw new GrpcNotFoundException('Packet commitment not found');
      return { commitment: Buffer.from(value, 'hex'), ...proof };
    }

    const { channel_id: channelId, port_id: portId, sequence } = validQueryPacketCommitmentParam(request);
    this.logger.log(
      `channelId = ${channelId}, portId = ${portId}, sequence=${sequence}`,
      'QueryPacketCommitmentRequest',
    );

    const proofContext = await this.getProofContext(options.queryHeight);
    const utxo = await this.getChannelUtxo(channelId, proofContext.proofHeight);
    const channelDatumDecoded: ChannelDatum = await decodeChannelDatum(utxo.datum!, this.lucidService.LucidImporter);
    assertChannelBoundToPort(channelDatumDecoded.port, portId, channelId);
    const packetCommitment = channelDatumDecoded.state.packet_commitment.get(BigInt(sequence));
    if (!packetCommitment) {
      throw new GrpcNotFoundException("Not found: 'Packet Commitment' not found");
    }

    // Generate ICS-23 proof from the IBC state tree
    // Path: commitments/ports/{portId}/channels/{channelId}/sequences/{sequence}
    const ibcPath = `commitments/ports/${portId}/channels/channel-${channelId}/sequences/${sequence}`;
    await assertProofContextHostState(proofContext, this.historyService, this.lucidService);
    const tree = proofContext.tree;
    let commitmentProof: Buffer;
    try {
      const existenceProof = tree.generateProof(ibcPath);
      commitmentProof = serializeExistenceProof(existenceProof);

      this.logger.log(
        `Generated ICS-23 proof for packet commitment ${channelId}/${sequence}, proof size: ${commitmentProof.length} bytes`,
      );
    } catch (error) {
      this.logger.error(`Failed to generate ICS-23 proof for ${ibcPath}: ${error.message}`);
      throw new GrpcInternalException(`Proof generation failed: ${error.message}`);
    }

    const response: QueryPacketCommitmentResponse = {
      commitment: Buffer.from(packetCommitment, 'hex'),
      proof: commitmentProof, // ICS-23 Merkle proof
      proof_height: {
        revision_number: 0,
        revision_height: proofContext.proofHeight,
      },
    } as unknown as QueryPacketCommitmentResponse;
    return response;
  }

  async queryPacketCommitments(request: QueryPacketCommitmentsRequest, options: ProofQueryOptions = {}): Promise<QueryPacketCommitmentsResponse> {
    if (request.port_id === 'transfer') {
      const { packets, ...rest } = await this.lanePacketList(request, 'commitments', options);
      return { commitments: packets, ...rest };
    }

    const {
      channel_id: channelId,
      port_id: portId,
      pagination: paginationReq,
    } = validQueryPacketCommitmentsParam(request);
    this.logger.log(`channelId = ${channelId}, portId = ${portId}`, 'QueryPacketCommitments');

    const proofContext = await this.getProofContext(options.queryHeight);
    const utxo = await this.getChannelUtxo(channelId, proofContext.proofHeight);
    const channelDatumDecoded: ChannelDatum = await decodeChannelDatum(utxo.datum!, this.lucidService.LucidImporter);
    assertChannelBoundToPort(channelDatumDecoded.port, portId, channelId);
    const { items: packetCmmSeqs, pagination } = paginate(
      [...channelDatumDecoded.state.packet_commitment.keys()],
      (sequence) => sequence.toString().padStart(20, '0'),
      paginationReq,
    );

    await assertProofContextHostState(proofContext, this.historyService, this.lucidService);
    const queryHeight = proofContext.proofHeight;
    const response: QueryPacketCommitmentsResponse = {
      commitments: packetCmmSeqs.map((seq) => ({
        /** channel port identifier. */
        port_id: convertHex2String(channelDatumDecoded.port),
        /** channel unique identifier. */
        channel_id: `${CHANNEL_ID_PREFIX}-${request.channel_id}`,
        /** packet sequence. */
        sequence: seq.toString(),
        /** embedded data that represents packet state. */
        data: Buffer.from(channelDatumDecoded.state.packet_commitment.get(seq)!, 'hex'),
      })),
      /** pagination response */
      pagination,
      /** query block height */
      height: {
        revision_number: BigInt(0), // Cardano uses revision 0; revision_height is an accepted anchor block number.
        revision_height: queryHeight,
      },
    } as unknown as QueryPacketCommitmentsResponse;
    return response;
  }

  // write api service logic api grpc PacketReceiptb with request params QueryPacketReceiptRequest and return Promise QueryPacketReceiptResponse
  async queryPacketReceipt(
    request: QueryPacketReceiptRequest,
    options: ProofQueryOptions = {},
  ): Promise<QueryPacketReceiptResponse> {
    if (request.port_id === 'transfer') {
      const { value, ...proof } = await this.packetState.proof(
        request.port_id,
        request.channel_id,
        BigInt(request.sequence),
        'receipts',
        options.queryHeight,
      );
      return { received: value !== undefined, ...proof };
    }

    const { channel_id: channelId, port_id: portId, sequence } = validQueryPacketReceiptParam(request);
    this.logger.log(`channelId = ${channelId}, portId = ${portId}, sequence=${sequence}`, 'QueryPacketReceiptRequest');

    const proofContext = await this.getProofContext(options.queryHeight);
    const utxo = await this.getChannelUtxo(channelId, proofContext.proofHeight);
    const channelDatumDecoded: ChannelDatum = await decodeChannelDatum(utxo.datum!, this.lucidService.LucidImporter);
    assertChannelBoundToPort(channelDatumDecoded.port, portId, channelId);
    const packetReceipt = channelDatumDecoded.state.packet_receipt.has(BigInt(sequence));

    // Generate ICS-23 proof from the IBC state tree
    // Path: receipts/ports/{portId}/channels/{channelId}/sequences/{sequence}
    // If received=true: ExistenceProof showing receipt marker exists
    // If received=false: NonExistenceProof showing receipt marker doesn't exist
    const ibcPath = `receipts/ports/${portId}/channels/channel-${channelId}/sequences/${sequence}`;
    await assertProofContextHostState(proofContext, this.historyService, this.lucidService);
    const tree = proofContext.tree;
    let receiptProof: Buffer;
    try {
      if (packetReceipt) {
        const existenceProof = tree.generateProof(ibcPath);
        receiptProof = serializeExistenceProof(existenceProof);
        this.logger.log(
          `Generated ICS-23 existence proof for packet receipt ${channelId}/${sequence}, proof size: ${receiptProof.length} bytes`,
        );
      } else {
        const nonExistenceProof = tree.generateNonExistenceProof(ibcPath);
        receiptProof = serializeNonExistenceProof(nonExistenceProof);
        this.logger.log(
          `Generated ICS-23 non-existence proof for packet receipt ${channelId}/${sequence}, proof size: ${receiptProof.length} bytes`,
        );
      }
    } catch (error) {
      this.logger.error(`Failed to generate ICS-23 proof for ${ibcPath}: ${error.message}`);
      throw new GrpcInternalException(`Proof generation failed: ${error.message}`);
    }

    const response: QueryPacketReceiptResponse = {
      received: !!packetReceipt,
      proof: receiptProof, // ICS-23 Merkle proof (existence or non-existence)
      proof_height: {
        revision_number: 0,
        revision_height: proofContext.proofHeight,
      },
    } as unknown as QueryPacketReceiptResponse;
    return response;
  }

  // write logic service function queryUnreceivedPackets
  async queryUnreceivedPackets(request: QueryUnreceivedPacketsRequest): Promise<QueryUnreceivedPacketsResponse> {
    if (request.port_id === 'transfer') {
      const { entries, height } = await this.packetState.entries(request.port_id, request.channel_id, 'receipts', undefined, { sequences: request.packet_commitment_sequences.map(BigInt) });
      return { sequences: request.packet_commitment_sequences.filter((seq) => !entries.has(BigInt(seq))), height };
    }

    const {
      channel_id: channelId,
      port_id: portId,
      packet_commitment_sequences: packetCommitmentSequences,
    } = validQueryUnreceivedPacketsParam(request);
    this.logger.log(
      `channelId = ${channelId}, portId = ${portId}, packetCommitmentSequences=${packetCommitmentSequences}`,
      'QueryUnreceivedPacketsRequest',
    );

    const proofContext = await this.getProofContext();
    const utxo = await this.getChannelUtxo(channelId, proofContext.proofHeight);
    const channelDatumDecoded: ChannelDatum = await decodeChannelDatum(utxo.datum!, this.lucidService.LucidImporter);
    assertChannelBoundToPort(channelDatumDecoded.port, portId, channelId);
    const packetReceiptSeqs = channelDatumDecoded.state.packet_receipt;
    const sequences = request.packet_commitment_sequences.filter((seq) => !packetReceiptSeqs.has(BigInt(seq)));

    await assertProofContextHostState(proofContext, this.historyService, this.lucidService);
    const queryHeight = proofContext.proofHeight;
    const response: QueryUnreceivedPacketsResponse = {
      /** list of unreceived packet sequences */
      sequences: sequences,
      /** query block height */
      height: {
        revision_number: BigInt(0), // Cardano uses revision 0; revision_height is an accepted anchor block number.
        revision_height: queryHeight,
      },
    } as unknown as QueryUnreceivedPacketsResponse;
    return response;
  }

  async queryUnreceivedAcks(request: QueryUnreceivedAcksRequest): Promise<QueryUnreceivedAcksResponse> {
    if (request.port_id === 'transfer') {
      const { entries, height } = await this.packetState.entries(request.port_id, request.channel_id, 'commitments', undefined, { sequences: request.packet_ack_sequences.map(BigInt) });
      return { sequences: request.packet_ack_sequences.filter((seq) => entries.has(BigInt(seq))), height };
    }

    const {
      channel_id: channelId,
      port_id: portId,
      packet_ack_sequences: packetAcksSequences,
    } = validQueryUnreceivedAcksParam(request);
    this.logger.log(
      `channelId = ${channelId}, portId = ${portId}, packetAcksSequences=${packetAcksSequences}`,
      'QueryUnreceivedAcksRequest',
    );

    const proofContext = await this.getProofContext();
    const utxo = await this.getChannelUtxo(channelId, proofContext.proofHeight);
    const channelDatumDecoded: ChannelDatum = await decodeChannelDatum(utxo.datum!, this.lucidService.LucidImporter);
    assertChannelBoundToPort(channelDatumDecoded.port, portId, channelId);
    const packetCommitsSeqs = channelDatumDecoded.state.packet_commitment;
    const sequences = packetAcksSequences.filter((seq) => packetCommitsSeqs.has(BigInt(seq)));

    await assertProofContextHostState(proofContext, this.historyService, this.lucidService);
    const queryHeight = proofContext.proofHeight;
    const response: QueryUnreceivedAcksResponse = {
      /** list of unreceived packet sequences */
      sequences: sequences,
      /** query block height */
      height: {
        revision_number: BigInt(0), // Cardano uses revision 0; revision_height is an accepted anchor block number.
        revision_height: queryHeight,
      },
    } as unknown as QueryUnreceivedAcksResponse;
    return response;
  }
  async queryProofUnreceivedPackets(
    request: QueryProofUnreceivedPacketsRequest,
  ): Promise<QueryProofUnreceivedPacketsResponse> {
    if (request.port_id === 'transfer') {
      const { value, ...proof } = await this.packetState.proof(
        request.port_id,
        request.channel_id,
        BigInt(request.sequence),
        'receipts',
        BigInt(request.revision_height),
      );
      if (value) throw new GrpcInvalidArgumentException('Packet already received');
      return proof;
    }

    const {
      channel_id: channelId,
      port_id: portId,
      sequence,
      revision_height: revisionHeight,
    } = validQueryProofUnreceivedPacketsParam(request);
    this.logger.log(
      `channelId = ${channelId}, portId = ${portId}, sequence=${sequence}, revisionHeight=${revisionHeight}`,
      'QueryProofUnreceivedPacketsRequest',
    );

    const proofContext = await this.getProofContext(revisionHeight);
    const utxo = await this.getChannelUtxo(channelId, proofContext.proofHeight);
    const channelDatumDecoded: ChannelDatum = await decodeChannelDatum(utxo.datum!, this.lucidService.LucidImporter);
    assertChannelBoundToPort(channelDatumDecoded.port, portId, channelId);
    if (channelDatumDecoded.state.packet_receipt.has(sequence)) {
      throw new GrpcInvalidArgumentException(
        `Invalid sequence, sequence ${sequence} already exists in packet_receipt map`,
      );
    }
    // if (BigInt(proof.blockNo) > revisionHeight) {
    //   throw new GrpcInvalidArgumentException(
    //     `Invalid proof height, revision height ${revisionHeight} not match with proof height ${proof.blockNo}`,
    //   );
    // }

    // Generate ICS-23 non-existence proof from the IBC state tree
    // This proves that the receipt does NOT exist (packet is unreceived)
    // Path: receipts/ports/{portId}/channels/{channelId}/sequences/{sequence}
    const ibcPath = `receipts/ports/${portId}/channels/channel-${channelId}/sequences/${sequence}`;
    await assertProofContextHostState(proofContext, this.historyService, this.lucidService);
    const tree = proofContext.tree;
    let unreceivedProof: Buffer;
    try {
      const nonExistenceProof = tree.generateNonExistenceProof(ibcPath);
      unreceivedProof = serializeNonExistenceProof(nonExistenceProof);

      this.logger.log(
        `Generated ICS-23 non-existence proof for unreceived packet ${channelId}/${sequence}, proof size: ${unreceivedProof.length} bytes`,
      );
    } catch (error) {
      this.logger.error(`Failed to generate ICS-23 proof for ${ibcPath}: ${error.message}`);
      throw new GrpcInternalException(`Proof generation failed: ${error.message}`);
    }

    const response: QueryPacketAcknowledgementResponse = {
      proof: unreceivedProof, // ICS-23 non-existence proof
      proof_height: {
        revision_number: 0,
        revision_height: proofContext.proofHeight,
      },
    } as unknown as QueryPacketAcknowledgementResponse;
    return response;
  }
  async queryNextSequenceReceive(
    request: QueryNextSequenceReceiveRequest,
    options: ProofQueryOptions = {},
  ): Promise<QueryNextSequenceReceiveResponse> {
    const { channel_id: channelId, port_id: portId } = validQueryNextSequenceReceiveParam(request);
    this.logger.log(`channelId = ${channelId}, portId = ${portId}`, 'QueryNextSequenceReceiveRequest');

    const proofContext = await this.getProofContext(options.queryHeight);
    const channelUtxo = await this.getChannelUtxo(channelId, proofContext.proofHeight);
    const channelDatum = await this.lucidService.decodeDatum<ChannelDatum>(channelUtxo.datum!, 'channel');
    assertChannelBoundToPort(channelDatum.port, portId, channelId);
    const nextSequenceRecv = channelDatum.state.next_sequence_recv;

    // Generate ICS-23 proof from the IBC state tree
    // Path: nextSequenceRecv/ports/{portId}/channels/{channelId}
    const ibcPath = `nextSequenceRecv/ports/${portId}/channels/channel-${channelId}`;
    await assertProofContextHostState(proofContext, this.historyService, this.lucidService);
    const tree = proofContext.tree;
    let nextSeqProof: Buffer;
    try {
      const existenceProof = tree.generateProof(ibcPath);
      nextSeqProof = serializeExistenceProof(existenceProof);

      this.logger.log(
        `Generated ICS-23 proof for next sequence receive ${channelId}, proof size: ${nextSeqProof.length} bytes`,
      );
    } catch (error) {
      this.logger.error(`Failed to generate ICS-23 proof for ${ibcPath}: ${error.message}`);
      throw new GrpcInternalException(`Proof generation failed: ${error.message}`);
    }

    const response: QueryNextSequenceReceiveResponse = {
      next_sequence_receive: nextSequenceRecv.toString(),
      proof: nextSeqProof, // ICS-23 Merkle proof
      proof_height: {
        revision_number: 0,
        revision_height: proofContext.proofHeight,
      },
    } as unknown as QueryNextSequenceReceiveResponse;
    return response;
  }
  async QueryNextSequenceAck(
    request: QueryNextSequenceReceiveRequest,
    options: ProofQueryOptions = {},
  ): Promise<QueryNextSequenceReceiveResponse> {
    const { channel_id: channelId, port_id: portId } = validQueryNextSequenceReceiveParam(request);
    this.logger.log(`channelId = ${channelId}, portId = ${portId}`, 'QueryNextSequenceAckRequest');

    const proofContext = await this.getProofContext(options.queryHeight);
    const channelUtxo = await this.getChannelUtxo(channelId, proofContext.proofHeight);
    const channelDatum = await this.lucidService.decodeDatum<ChannelDatum>(channelUtxo.datum!, 'channel');
    assertChannelBoundToPort(channelDatum.port, portId, channelId);
    const nextSequenceAck = channelDatum.state.next_sequence_ack;

    // Generate ICS-23 proof from the IBC state tree
    // Path: nextSequenceAck/ports/{portId}/channels/{channelId}
    const ibcPath = `nextSequenceAck/ports/${portId}/channels/channel-${channelId}`;
    await assertProofContextHostState(proofContext, this.historyService, this.lucidService);
    const tree = proofContext.tree;
    let nextAckProof: Buffer;
    try {
      const existenceProof = tree.generateProof(ibcPath);
      nextAckProof = serializeExistenceProof(existenceProof);

      this.logger.log(
        `Generated ICS-23 proof for next sequence ack ${channelId}, proof size: ${nextAckProof.length} bytes`,
      );
    } catch (error) {
      this.logger.error(`Failed to generate ICS-23 proof for ${ibcPath}: ${error.message}`);
      throw new GrpcInternalException(`Proof generation failed: ${error.message}`);
    }

    const response: QueryNextSequenceReceiveResponse = {
      next_sequence_receive: nextSequenceAck.toString(),
      proof: nextAckProof, // ICS-23 Merkle proof
      proof_height: {
        revision_number: 0,
        revision_height: proofContext.proofHeight,
      },
    } as unknown as QueryNextSequenceReceiveResponse;
    return response;
  }
}
