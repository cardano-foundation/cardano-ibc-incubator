import { resolveStateQueryContext, assertStateQueryContext } from './proof-context';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Network } from '@lucid-evolution/lucid';
import type { QueryPacketDelayRequest, QueryPacketDelayResponse } from '@cardano-ibc/proto-types/build/ibc/cardano/v1/query';
import { State } from '../../shared/types/connection/state';
import { getHeightMapValue, earliestPacketTime } from '../../shared/helpers/verify';
import { queryLedgerTime } from '../../shared/helpers/time';
import { ConnectionDatum, decodeConnectionDatum } from 'src/shared/types/connection/connection-datum';
import { LucidService } from 'src/shared/modules/lucid/lucid.service';
import { KupoService } from '../../shared/modules/kupo/kupo.service';

import {
  CLIENT_ID_PREFIX,
  CONNECTION_ID_PREFIX,
  CONNECTION_TOKEN_PREFIX,
  STATE_MAPPING_CONNECTION,
} from '../../constant';
import {
  QueryClientConnectionsRequest,
  QueryClientConnectionsResponse,
  QueryConnectionRequest,
  QueryConnectionResponse,
  QueryConnectionsRequest,
  QueryConnectionsResponse,
} from '@cardano-ibc/proto-types/build/ibc/core/connection/v1/query';
import { paginate } from '../../shared/helpers/pagination';
import { AuthToken } from '../../shared/types/auth-token';
import {
  ConnectionEnd,
  IdentifiedConnection,
  State as StateConnectionEnd,
  stateFromJSON,
} from '@cardano-ibc/proto-types/build/ibc/core/connection/v1/connection';
import { getConnectionIdByTokenName } from '../../shared/helpers/connection';
import { convertHex2String, fromHex } from '../../shared/helpers/hex';
import { validQueryConnectionParam } from '../helpers/connection.validate';
import {
  GrpcInternalException,
  GrpcFailedPreconditionException,
  GrpcInvalidArgumentException,
  GrpcNotFoundException,
} from '~@/exception/grpc_exceptions';
import { IbcTreeStateStore } from '../../shared/helpers/ibc-state-root';
import { serializeExistenceProof } from '../../shared/helpers/ics23-proof-serialization';
import { HISTORY_SERVICE, HistoryService } from './history.service';
import {
  assertProofContextHostState,
  resolveProofContextForQuery,
  resolveProofHeightForCurrentRoot,
} from './proof-context';
import { IbcTreeCacheService } from '../../shared/services/ibc-tree-cache.service';
import { ProofQueryOptions, requireAcceptedQueryHeight } from '../helpers/query-height';

@Injectable()
export class ConnectionService {
  constructor(
    private readonly logger: Logger,
    private configService: ConfigService,
    @Inject(LucidService) private lucidService: LucidService,
    @Inject(KupoService) private kupoService: KupoService,
    @Inject(HISTORY_SERVICE) private historyService: HistoryService,
    @Inject(IbcTreeCacheService) private ibcTreeCacheService: IbcTreeCacheService,
    private readonly ibcTreeStore: IbcTreeStateStore,
  ) {}

  // Use the same connection, consensus history and slot clock as the packet builder.
  async queryPacketDelay(request: QueryPacketDelayRequest): Promise<QueryPacketDelayResponse> {
    const height = {
      revisionNumber: BigInt(request.revision_number?.toString() ?? '0'),
      revisionHeight: BigInt(request.revision_height?.toString() ?? '0'),
    };
    const connection = /^connection-(0|[1-9]\d{0,19})$/.exec(request.connection_id);
    const client = /^07-tendermint-(0|[1-9]\d{0,19})$/.exec(request.client_id);
    if (!connection || !client || height.revisionHeight <= 0n || height.revisionNumber < 0n) {
      throw new GrpcInvalidArgumentException('Expected a Cardano connection, Tendermint client and proof height');
    }

    const unit = this.lucidService.getConnectionTokenUnit(BigInt(connection[1])).join('');
    const utxo = await this.lucidService.findUtxoByUnit(unit);
    const { state } = await this.lucidService.decodeDatum<ConnectionDatum>(utxo.datum!, 'connection');
    if (state.state !== State.Open || convertHex2String(state.client_id) !== request.client_id) {
      throw new GrpcFailedPreconditionException('Connection is not open for the requested client');
    }
    const clientUtxo = await this.lucidService.findUtxoByUnit(this.lucidService.getClientTokenUnit(client[1]));
    const { clientDatum } = await this.lucidService.resolveClientAtHeights(clientUtxo, [height]);
    const time = getHeightMapValue(clientDatum.state.processedTimes, height);
    const processedHeight = getHeightMapValue(clientDatum.state.processedHeights, height);
    if (time == null || processedHeight == null || time < 0n || processedHeight < 0n || state.delay_period < 0n) {
      throw new GrpcFailedPreconditionException('Missing or invalid processing metadata for the packet proof');
    }

    const network = this.configService.getOrThrow<Network>('cardanoNetwork');
    const clock = this.lucidService.LucidImporter.SLOT_CONFIG_NETWORK[network];
    const { currentLedgerTime } = await queryLedgerTime(this.configService.getOrThrow('ogmiosEndpoint'), clock);
    const now = BigInt(currentLedgerTime) * 1_000_000n;
    const earliest = earliestPacketTime(time, processedHeight, state.delay_period, clock);
    if (earliest > 0xffff_ffff_ffff_ffffn) {
      throw new GrpcFailedPreconditionException('Packet delay exceeds the timestamp range');
    }
    return { earliest_valid_time_ns: state.delay_period === 0n ? now : earliest, current_time_ns: now };
  }

  private async getQueryHeight(): Promise<bigint> {
    return requireAcceptedQueryHeight(() =>
      resolveProofHeightForCurrentRoot({
        logger: this.logger,
        lucidService: this.lucidService,
        historyService: this.historyService,
        context: 'queryConnection',
      }),
    );
  }

  private async getProofContext(context: string, requestedHeight?: bigint) {
    return resolveProofContextForQuery({
      ibcTreeStore: this.ibcTreeStore,
      logger: this.logger,
      lucidService: this.lucidService,
      historyService: this.historyService,
      ibcTreeCacheService: this.ibcTreeCacheService,
      context,
      requestedHeight,
    });
  }

  async queryConnections(request: QueryConnectionsRequest): Promise<QueryConnectionsResponse> {
    this.logger.log('', 'queryConnections');

    const deploymentConfig = this.configService.get('deployment');
    const hostStateNFT = deploymentConfig.hostStateNFT as unknown as AuthToken;

    const baseToken = hostStateNFT;
    const mintConnScriptHash = deploymentConfig.validators.mintConnectionStt.scriptHash;

    const sampleConnectionTokenName = this.lucidService.generateTokenName(baseToken, CONNECTION_TOKEN_PREFIX, 0n);
    const connectionTokenPrefix = sampleConnectionTokenName.slice(0, 48);

    const utxos = await this.kupoService.queryUtxosAtAddressByPolicyAndTokenPrefix(
      deploymentConfig.validators.spendConnection.address,
      mintConnScriptHash,
      connectionTokenPrefix,
    );

    const identifiedConnections = await Promise.all(
      utxos.map(async (utxo) => {
        const connDatumDecoded: ConnectionDatum = await decodeConnectionDatum(
          utxo.datum!,
          this.lucidService.LucidImporter,
        );
        const tokenName = utxo.matchedTokenNames[0] ?? '';
        const identifiedConnection = {
          id: `${CONNECTION_ID_PREFIX}-${getConnectionIdByTokenName(tokenName, baseToken, CONNECTION_TOKEN_PREFIX)}`,
          /** client associated with this connection. */
          client_id: convertHex2String(connDatumDecoded.state.client_id),
          /**
           * IBC version which can be utilised to determine encodings or protocols for
           * channels or packets utilising this connection
           */
          versions: connDatumDecoded.state.versions.map((version) => ({
            identifier: convertHex2String(version.identifier),
            features: version.features.map((feature) => convertHex2String(feature)),
          })),
          /** current state of the connection end. */
          state: stateFromJSON(STATE_MAPPING_CONNECTION[connDatumDecoded.state.state]),
          /** counterparty chain associated with this connection. */
          counterparty: {
            client_id: convertHex2String(connDatumDecoded.state.counterparty.client_id),
            // identifies the connection end on the counterparty chain associated with a given connection.
            connection_id: convertHex2String(connDatumDecoded.state.counterparty.connection_id),
            // commitment merkle prefix of the counterparty chain.
            prefix: { key_prefix: fromHex(connDatumDecoded.state.counterparty.prefix.key_prefix) },
          },
          /** delay period associated with this connection. */
          delay_period: connDatumDecoded.state.delay_period,
        };

        return identifiedConnection as unknown as IdentifiedConnection;
      }),
    );

    const connectionFilters = identifiedConnections.reduce<Record<string, IdentifiedConnection>>(
      (accumulator, currentValue) => {
        const key = `${currentValue.client_id}_${currentValue.id}`;
        if (!accumulator[key] || accumulator[key].state < currentValue.state) accumulator[key] = currentValue;
        return accumulator;
      },
      {},
    );

    const { items: connections, pagination } = paginate(
      Object.values(connectionFilters),
      (connection) => connection.id,
      request.pagination,
    );

    const queryHeight = await this.getQueryHeight();
    const response = {
      connections: connections,
      pagination,
      height: {
        revision_number: BigInt(0), // Cardano uses revision 0; revision_height is an accepted anchor block number.
        revision_height: queryHeight,
      },
    } as unknown as QueryConnectionsResponse;

    return response;
  }

  async queryClientConnections(request: QueryClientConnectionsRequest): Promise<QueryClientConnectionsResponse> {
    const clientId = request.client_id;
    if (!clientId) {
      throw new GrpcInvalidArgumentException('Invalid argument: "client_id" must be provided');
    }

    const clientIdPrefix = `${CLIENT_ID_PREFIX}-`;
    const clientSequence = clientId.startsWith(clientIdPrefix) ? clientId.slice(clientIdPrefix.length) : '';
    if (!/^\d+$/.test(clientSequence)) {
      throw new GrpcInvalidArgumentException(
        `Invalid argument: "client_id". Please use the prefix "${clientIdPrefix}" followed by a numeric sequence`,
      );
    }

    this.logger.log(clientId, 'queryClientConnections');

    const clientAuthTokenUnit = this.lucidService.getClientAuthTokenUnit(BigInt(clientSequence));
    try {
      await this.lucidService.findUtxoByUnit(clientAuthTokenUnit);
    } catch (error) {
      if (error instanceof GrpcNotFoundException) {
        throw new GrpcNotFoundException(`Not found: client "${clientId}"`);
      }
      throw error;
    }

    // ClientConnections is not paginated, so ask the shared connection listing
    // for its full result set before selecting the paths owned by this client.
    const response = await this.queryConnections({
      pagination: {
        key: new Uint8Array(),
        offset: 0n,
        limit: 18_446_744_073_709_551_615n,
        count_total: false,
        reverse: false,
      },
    });
    const connectionPaths = (response.connections || [])
      .filter((connection) => connection.client_id === clientId)
      .map((connection) => connection.id);

    return {
      connection_paths: connectionPaths,
      // ibc-go leaves this field at its protobuf zero value for ClientConnections.
      // There is no committed clients/{clientId}/connections path to prove on Cardano.
      proof: new Uint8Array(),
      proof_height: response.height,
    } as unknown as QueryClientConnectionsResponse;
  }

  async queryConnection(
    request: QueryConnectionRequest,
    options: ProofQueryOptions = {},
  ): Promise<QueryConnectionResponse> {
    const { connection_id: connectionId } = validQueryConnectionParam(request);
    if (!connectionId) {
      throw new GrpcInvalidArgumentException('Invalid argument: "connection_id" must be provided');
    }
    this.logger.log(connectionId, 'queryConnection');
    try {
      const deploymentConfig = this.configService.get('deployment');
      const hostStateNFT = deploymentConfig.hostStateNFT as unknown as AuthToken;

      const baseToken = hostStateNFT;
      const mintConnScriptHash = deploymentConfig.validators.mintConnectionStt.scriptHash;

      const connectionTokenName = this.lucidService.generateTokenName(
        baseToken,
        CONNECTION_TOKEN_PREFIX,
        BigInt(connectionId),
      );

      const connTokenUnit = mintConnScriptHash + connectionTokenName;
      const proofContext =
        options.includeProof === false ? undefined : await this.getProofContext('queryConnection', options.queryHeight);
      const stateContext =
        proofContext ??
        (await resolveStateQueryContext({
          logger: this.logger,
          lucidService: this.lucidService,
          historyService: this.historyService,
          context: 'queryConnection',
          requestedHeight: options.queryHeight,
        }));
      const lookupStartedAt = Date.now();
      const utxo = await this.historyService.findUtxoByUnitAtOrBeforeBlockNo(connTokenUnit, stateContext.proofHeight);
      this.logger.debug(
        `[queryConnection] loaded connection UTxO ${utxo.txHash}#${utxo.outputIndex} in ${Date.now() - lookupStartedAt}ms`,
      );
      const connDatumDecoded: ConnectionDatum = await decodeConnectionDatum(
        utxo.datum!,
        this.lucidService.LucidImporter,
      );

      // Generate ICS-23 proof from the IBC state tree
      //
      // The proof contains sibling hashes that let Cosmos verify this connection state
      // is authentic by reconstructing the Merkle root accepted by the active Cardano client.
      // Even if Gateway is compromised, it cannot forge valid proofs.
      const ibcPath = `connections/${CONNECTION_ID_PREFIX}-${connectionId}`;
      let connectionProof: Buffer = Buffer.alloc(0);
      if (proofContext) {
        await assertProofContextHostState(proofContext, this.historyService, this.lucidService);
        const tree = proofContext.tree;
        try {
          const existenceProof = tree.generateProof(ibcPath);
          connectionProof = serializeExistenceProof(existenceProof);

          this.logger.log(
            `Generated ICS-23 proof for connection ${connectionId}, proof size: ${connectionProof.length} bytes`,
          );
        } catch (error) {
          this.logger.error(`Failed to generate ICS-23 proof for ${ibcPath}: ${error.message}`);
          throw new GrpcInternalException(`Proof generation failed: ${error.message}`);
        }
      } else {
        await assertStateQueryContext(stateContext, this.historyService);
      }

      const response: QueryConnectionResponse = {
        connection: {
          client_id: convertHex2String(connDatumDecoded.state.client_id),
          versions: connDatumDecoded.state.versions.map((version) => ({
            identifier: convertHex2String(version.identifier),
            features: version.features.map((feature) => convertHex2String(feature)),
          })),
          state:
            STATE_MAPPING_CONNECTION[connDatumDecoded.state.state] ??
            StateConnectionEnd.STATE_UNINITIALIZED_UNSPECIFIED,
          counterparty: {
            client_id: convertHex2String(connDatumDecoded.state.counterparty.client_id),
            // identifies the connection end on the counterparty chain associated with a given connection.
            connection_id: convertHex2String(connDatumDecoded.state.counterparty.connection_id),
            // commitment merkle prefix of the counterparty chain.
            prefix: { key_prefix: fromHex(connDatumDecoded.state.counterparty.prefix.key_prefix) },
          },
          delay_period: connDatumDecoded.state.delay_period,
        } as unknown as ConnectionEnd,
        proof: connectionProof, // ICS-23 Merkle proof
        proof_height: {
          revision_number: 0,
          revision_height: stateContext.proofHeight,
        },
      } as unknown as QueryConnectionResponse;
      return response;
    } catch (error) {
      this.logger.error(error, 'queryConnection');
      this.logger.error(error.message, 'queryConnection');
      throw new GrpcInternalException(error.message);
    }
  }
}
