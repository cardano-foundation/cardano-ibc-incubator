import { assertCurrentParameters, assertTransactionLimits, mapOgmiosProtocolParameters, requireBridgeParameters } from './protocolParameters';
export { mapOgmiosProtocolParameters };
import { registrationCost, VoucherRegistrations } from './voucherRegistration';
import { prepareRegistration, registrationTransaction, validateRegistrationTrace } from './voucherBuilder';
export { validateRegistrationTrace } from './voucherBuilder';
import { buildVoucherDenomHashFromFullDenom, deriveVoucherReferenceAssetId, readVoucherReferences, createTraceRegistryClient } from "@cardano-ibc/trace-registry";
import { operationalSlotConfig, validityWindow } from './slotTiming';
import { type SendPacketOperator } from "@cardano-ibc/tx-builder";
import type {
  LucidEvolution,
  Network,
  TxBuilder,
  UTxO,
} from "@lucid-evolution/lucid";
import WebSocket from "ws";
import { buildWalletMintLock, readMintLockState, type MintLockAction } from "./mintLock";
export type { MintLockAction } from "./mintLock";
import { AsyncMutex } from "./asyncMutex";
import { createTransferState, IntentError, type IntentReference } from './transferState';
import { normalizeWalletLookup } from './walletLookup';
export { IntentError } from './transferState';
import { createKupoConsensusHistoryReader } from "./consensusHistoryKupo";
import type { HistoryBootstrap } from "./historyBootstrap";
import { LucidIbcAdapter } from "./lucidIbcAdapter";
import {
  requireMigrationConfig,
  type MigrationRuntimeConfig,
} from "./migrationRuntime";


export { normalizeWalletLookup } from './walletLookup';
export { AsyncMutex } from './asyncMutex';
export { transferEscrowShardTokenName } from './transferEscrowIdentity';

const LOOKUP_RETRY_OPTIONS = {
  maxAttempts: 6,
  retryDelayMs: 1000,
} as const;
const TRANSACTION_TIME_TO_LIVE = 10 * 60 * 1000;
// Keep the collateral floor aligned with the Gateway and within Hermes's default loss limit.
// Lucid still raises this when protocol collateral requirements exceed the floor.
const TRANSACTION_SET_COLLATERAL = BigInt(5_000_000);
export const OGMIOS_PROTOCOL_PARAMETERS_REQUEST_TIMEOUT_MS = 10_000;
export const OGMIOS_WEBSOCKET_REQUEST_TIMEOUT_MS = 10_000;
const PROTOCOL_PARAMETERS_MAX_ATTEMPTS = 5;
const PROTOCOL_PARAMETERS_BASE_DELAY_MS = 1000;
// Respect provider rate limits without allowing one response to stall startup indefinitely.
const PROTOCOL_PARAMETERS_RETRY_AFTER_MAX_MS = 60_000;
const TRANSIENT_STARTUP_ERROR_MARKERS = [
  'timeoutexception',
  'timeout',
  'timed out',
  'etimedout',
  'econnreset',
  'econnrefused',
  'requesterror',
  'request error',
  'transport error',
  'kupmioserror',
  'socket hang up',
  'network error',
  'fetch failed',
];

type RefUtxo = {
  txHash: string;
  outputIndex: number;
};

type AuthToken = {
  policyId: string;
  name: string;
};

type DeploymentRefValidator = {
  scriptHash: string;
  refUtxo: RefUtxo;
};

type DeploymentValidator = {
  scriptHash: string;
  address?: string;
  refUtxo: RefUtxo;
};

type DeploymentSpendChannelValidator = DeploymentValidator & {
  refValidator: {
    acknowledge_packet: DeploymentRefValidator;
    chan_close_confirm: DeploymentRefValidator;
    chan_close_init: DeploymentRefValidator;
    chan_open_ack: DeploymentRefValidator;
    chan_open_confirm: DeploymentRefValidator;
    recv_packet: DeploymentRefValidator;
    prune_packet_history: DeploymentRefValidator;
    send_packet: DeploymentRefValidator;
    timeout_packet: DeploymentRefValidator;
    // Channel upgrades are not built by this runtime.
    chan_upgrade?: DeploymentRefValidator;
    chan_upgrade_handshake?: DeploymentRefValidator;
    chan_upgrade_finish?: DeploymentRefValidator;
  };
};

type DeploymentModule = {
  identifier: string;
  address: string;
};

type DeploymentTraceRegistry = {
  address: string;
  shardPolicyId: string;
  directory: {
    policyId: string;
    name: string;
  };
};

type DeploymentConfig = {
  packetState?: { guardAddress: string; configToken?: AuthToken };
  migration: MigrationRuntimeConfig;
  deployedAt: string;
  consensusHistoryFormat: 'proof-backed-v1';
  history?: HistoryBootstrap;
  ics20PacketCodec: 'legacy-cardano-json' | 'ics20-classic-json-v1';
  hostStateNFT: AuthToken;
  validators: {
    hostStateStt: DeploymentValidator;
    spendClient: DeploymentValidator;
    spendConnection: DeploymentValidator;
    spendChannel: DeploymentSpendChannelValidator;
    spendTraceRegistry?: DeploymentValidator;
    spendTransferModule: DeploymentValidator;
    mintIdentifier: DeploymentValidator;
    verifyProof: DeploymentValidator;
    verifyMembership?: DeploymentValidator;
    mintClientStt: DeploymentValidator;
    mintConnectionStt: DeploymentValidator;
    mintChannelStt: DeploymentValidator;
    voucherMetadata?: {address: string};
    mintVoucher: DeploymentValidator;
    mintTransferEscrowShard: DeploymentValidator;
    mintPort: DeploymentValidator;
  };
  modules: {
    transfer: DeploymentModule;
    mock?: DeploymentModule;
  };
  traceRegistry?: DeploymentTraceRegistry;
};

type BridgeManifest = {
  packet_state?: { format: string; guard: { address: string }; config_token?: {policy_id: string; token_name: string} };
  migration: MigrationRuntimeConfig;
  schema_version: number;
  consensus_history_format?: 'proof-backed-v1';
  deployed_at: string;
  history?: HistoryBootstrap;
  ics20_packet_codec?: 'legacy-cardano-json' | 'ics20-classic-json-v1';
  cardano: {
    network: string;
  };
  host_state_nft: {
    policy_id: string;
    token_name: string;
  };
  validators: {
    voucher_metadata?: {address: string};
    host_state_stt: {
      script_hash: string;
      address: string;
      ref_utxo: { tx_hash: string; output_index: number };
    };
    spend_client: {
      script_hash: string;
      address: string;
      ref_utxo: { tx_hash: string; output_index: number };
    };
    spend_consensus_state?: {
      script_hash: string;
      address: string;
      ref_utxo: { tx_hash: string; output_index: number };
    };
    spend_connection: {
      script_hash: string;
      address: string;
      ref_utxo: { tx_hash: string; output_index: number };
    };
    spend_channel: {
      script_hash: string;
      address: string;
      ref_utxo: { tx_hash: string; output_index: number };
      ref_validator: {
        acknowledge_packet: {
          script_hash: string;
          ref_utxo: { tx_hash: string; output_index: number };
        };
        chan_close_confirm: {
          script_hash: string;
          ref_utxo: { tx_hash: string; output_index: number };
        };
        chan_close_init: {
          script_hash: string;
          ref_utxo: { tx_hash: string; output_index: number };
        };
        chan_open_ack: {
          script_hash: string;
          ref_utxo: { tx_hash: string; output_index: number };
        };
        chan_open_confirm: {
          script_hash: string;
          ref_utxo: { tx_hash: string; output_index: number };
        };
        recv_packet: {
          script_hash: string;
          ref_utxo: { tx_hash: string; output_index: number };
        };
        prune_packet_history: {
          script_hash: string;
          ref_utxo: { tx_hash: string; output_index: number };
        };
        send_packet: {
          script_hash: string;
          ref_utxo: { tx_hash: string; output_index: number };
        };
        timeout_packet: {
          script_hash: string;
          ref_utxo: { tx_hash: string; output_index: number };
        };
        chan_upgrade?: {
          script_hash: string;
          ref_utxo: { tx_hash: string; output_index: number };
        };
        chan_upgrade_handshake?: {
          script_hash: string;
          ref_utxo: { tx_hash: string; output_index: number };
        };
        chan_upgrade_finish?: {
          script_hash: string;
          ref_utxo: { tx_hash: string; output_index: number };
        };
      };
    };
    spend_trace_registry?: {
      script_hash: string;
      address: string;
      ref_utxo: { tx_hash: string; output_index: number };
    };
    spend_transfer_module: {
      script_hash: string;
      address: string;
      ref_utxo: { tx_hash: string; output_index: number };
    };
    mint_identifier: {
      script_hash: string;
      address: string;
      ref_utxo: { tx_hash: string; output_index: number };
    };
    verify_proof: {
      script_hash: string;
      address: string;
      ref_utxo: { tx_hash: string; output_index: number };
    };
    verify_membership?: {
      script_hash: string;
      address: string;
      ref_utxo: { tx_hash: string; output_index: number };
    };
    mint_client_stt: {
      script_hash: string;
      address: string;
      ref_utxo: { tx_hash: string; output_index: number };
    };
    mint_connection_stt: {
      script_hash: string;
      address: string;
      ref_utxo: { tx_hash: string; output_index: number };
    };
    mint_channel_stt: {
      script_hash: string;
      address: string;
      ref_utxo: { tx_hash: string; output_index: number };
    };
    mint_voucher: {
      script_hash: string;
      address: string;
      ref_utxo: { tx_hash: string; output_index: number };
    };
    mint_transfer_escrow_shard: {
      script_hash: string;
      address: string;
      ref_utxo: { tx_hash: string; output_index: number };
    };
    mint_port: {
      script_hash: string;
      address: string;
      ref_utxo: { tx_hash: string; output_index: number };
    };
  };
  modules: {
    transfer: { identifier: string; address: string };
    mock?: { identifier: string; address: string };
  };
  trace_registry?: {
    address: string;
    shard_policy_id: string;
    directory: {
      policy_id: string;
      token_name: string;
    };
  };
};

type TransferApiRequestBody = {
  source_port?: string;
  source_channel?: string;
  token?: {
    denom?: string;
    amount?: string;
  };
  sender?: string;
  receiver?: string;
  timeout_height?: {
    revision_number?: string;
    revision_height?: string;
  };
  timeout_timestamp?: string;
  memo?: string;
  signer?: string;
  wallet_utxos?: WalletUtxoInput[];
};

type WalletUtxoInput = {
  txHash?: string;
  outputIndex?: number;
  address?: string;
  assets?: Record<string, string | number | bigint>;
  datumHash?: string | null;
  datum?: string | null;
  scriptRef?: unknown;
};

type LocalUnsignedTransferResponse = {
  intentChannel: string;
  result: number;
  unsignedTx: {
    type_url: string;
    unsignedTxCborHex: string;
  };
  feeLovelace: string;
};

type SubmitSignedTransactionApiRequestBody = {
  signed_tx_cbor?: unknown;
  description?: unknown;
};

type LocalSubmitSignedTransactionResponse = {
  txHash: string;
};

type RuntimeLogger = {
  log: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
};

type KupmiosAuthHeaders = {
  kupoHeader?: Record<string, string>;
  ogmiosHeader?: Record<string, string>;
};

export function withKupoStringQuantityHeader(headers?: KupmiosAuthHeaders): KupmiosAuthHeaders {
  const kupoHeader = Object.fromEntries(
    Object.entries(headers?.kupoHeader ?? {}).filter(([name]) => name.toLowerCase() !== 'accept'),
  );
  kupoHeader.accept = 'application/json;asset-quantity=string';
  return {
    ...(headers ?? {}),
    kupoHeader,
  };
}

type BuilderRuntimeConfig = {
  bridgeManifestUrl: string;
  kupmiosUrl: string;
  kupmiosHeaders?: KupmiosAuthHeaders;
  fetchImpl?: typeof fetch;
  logger?: RuntimeLogger;
};

type BuilderContext = {
  lucid: LucidEvolution;
  deployment: DeploymentConfig;
  lucidService: LucidIbcAdapter;
  logger: RuntimeLogger;
  cardanoNetwork: Network;
  ogmiosEndpoint: string;
  kupmiosHeaders?: KupmiosAuthHeaders;
  traceRegistryClient: ReturnType<typeof createTraceRegistryClient>;
};

type OgmiosPoint = { slot: number; id: string };
type LucidModule = typeof import('@lucid-evolution/lucid');
const LUCID_NETWORKS = ['Mainnet', 'Preprod', 'Preview', 'Custom'] as const;

function defaultLogger(scope: string): RuntimeLogger {
  return {
    log: (...args: unknown[]) => console.log(`[${scope}]`, ...args),
    warn: (...args: unknown[]) => console.warn(`[${scope}]`, ...args),
    error: (...args: unknown[]) => console.error(`[${scope}]`, ...args),
  };
}

function startTimer(): bigint {
  return process.hrtime.bigint();
}

function elapsedMs(start: bigint): string {
  const elapsed = Number(process.hrtime.bigint() - start) / 1_000_000;
  return `${Math.round(elapsed)}ms`;
}

function normalizeCardanoNetwork(network: string): Network {
  const normalized = network.trim().toLowerCase();
  switch (normalized) {
    case 'mainnet':
      return 'Mainnet';
    case 'preprod':
      return 'Preprod';
    case 'preview':
      return 'Preview';
    case 'custom':
    case 'devnet':
    case 'cardano-devnet':
      return 'Custom';
    default:
      throw new Error(
        `Unsupported Cardano network "${network}" in bridge manifest. Expected one of ${LUCID_NETWORKS.join(', ')}.`,
      );
  }
}

async function timed<T>(logger: RuntimeLogger, scope: string, label: string, operation: () => Promise<T>): Promise<T> {
  const startedAt = startTimer();
  try {
    const result = await operation();
    logger.log(`${scope} ${label} completed in ${elapsedMs(startedAt)}`);
    return result;
  } catch (error) {
    logger.error(`${scope} ${label} failed in ${elapsedMs(startedAt)}`, error);
    throw error;
  }
}

function describeFetchFailure(error: unknown): string {
  const cause = error instanceof Error ? (error as Error & { cause?: unknown }).cause : undefined;
  const causeRecord = typeof cause === 'object' && cause !== null ? (cause as Record<string, unknown>) : undefined;
  const code = typeof causeRecord?.code === 'string' ? causeRecord.code : undefined;
  const address = typeof causeRecord?.address === 'string' ? causeRecord.address : undefined;
  const port = typeof causeRecord?.port === 'string' || typeof causeRecord?.port === 'number' ? String(causeRecord.port) : undefined;
  const causeMessage = cause instanceof Error ? cause.message : undefined;

  if (code && address && port) {
    return `${code} while connecting to ${address}:${port}`;
  }

  if (code) {
    return causeMessage ? `${code}: ${causeMessage}` : code;
  }

  if (causeMessage) {
    return causeMessage;
  }

  if (error instanceof Error && error.message.trim()) {
    return error.message;
  }

  return String(error);
}

function mapRefUtxo(refUtxo: { tx_hash: string; output_index: number }): RefUtxo {
  return {
    txHash: refUtxo.tx_hash,
    outputIndex: refUtxo.output_index,
  };
}

function mapValidator(validator: { script_hash: string; address: string; ref_utxo: { tx_hash: string; output_index: number } }): DeploymentValidator {
  return {
    scriptHash: validator.script_hash,
    address: validator.address,
    refUtxo: mapRefUtxo(validator.ref_utxo),
  };
}

export function normalizeBridgeManifest(manifest: BridgeManifest): {
  deployment: DeploymentConfig;
  bridgeManifest: BridgeManifest;
} {
  if (manifest.consensus_history_format !== 'proof-backed-v1') {
    throw new Error('A fresh proof-backed deployment is required: missing or unsupported consensus-history format. Regenerate deployment artifacts; adding a marker does not migrate old contracts.');
  }
  if (manifest.schema_version !== 6) {
    throw new Error('Unsupported bridge manifest schema_version: expected 6. A fresh channel-upgrade deployment is required');
  }
  for (const operation of ['chan_upgrade', 'chan_upgrade_handshake', 'chan_upgrade_finish'] as const) {
    if (!manifest.validators?.spend_channel?.ref_validator?.[operation]) {
      throw new Error(`A fresh schema 6 deployment is required: missing ${operation} reference script`);
    }
  }
  const ics20PacketCodec = manifest.ics20_packet_codec ?? 'legacy-cardano-json';
  if (
    ics20PacketCodec !== 'legacy-cardano-json' &&
    ics20PacketCodec !== 'ics20-classic-json-v1'
  ) {
    throw new Error(`Unsupported ICS-20 packet codec: ${String(ics20PacketCodec)}`);
  }
  return {
    bridgeManifest: {
      ...manifest,
      ics20_packet_codec: ics20PacketCodec,
    },
    deployment: {
      ...(manifest.packet_state?.format === 'packet-lanes-v1' ? { packetState: {
        guardAddress: manifest.packet_state.guard.address,
        ...(manifest.packet_state.config_token ? {configToken: {
          policyId: manifest.packet_state.config_token.policy_id, name: manifest.packet_state.config_token.token_name,
        }} : {}),
      }} : {}),
      deployedAt: manifest.deployed_at,
      migration: requireMigrationConfig(manifest.migration),
      consensusHistoryFormat: manifest.consensus_history_format,
      ...(manifest.history ? { history: manifest.history } : {}),
      ics20PacketCodec,
      hostStateNFT: {
        policyId: manifest.host_state_nft.policy_id,
        name: manifest.host_state_nft.token_name,
      },
      validators: {
        hostStateStt: mapValidator(manifest.validators.host_state_stt),
        spendClient: mapValidator(manifest.validators.spend_client),
        spendConnection: mapValidator(manifest.validators.spend_connection),
        spendChannel: {
          ...mapValidator(manifest.validators.spend_channel),
          refValidator: {
            acknowledge_packet: {
              scriptHash: manifest.validators.spend_channel.ref_validator.acknowledge_packet.script_hash,
              refUtxo: mapRefUtxo(manifest.validators.spend_channel.ref_validator.acknowledge_packet.ref_utxo),
            },
            chan_close_confirm: {
              scriptHash: manifest.validators.spend_channel.ref_validator.chan_close_confirm.script_hash,
              refUtxo: mapRefUtxo(manifest.validators.spend_channel.ref_validator.chan_close_confirm.ref_utxo),
            },
            chan_close_init: {
              scriptHash: manifest.validators.spend_channel.ref_validator.chan_close_init.script_hash,
              refUtxo: mapRefUtxo(manifest.validators.spend_channel.ref_validator.chan_close_init.ref_utxo),
            },
            chan_open_ack: {
              scriptHash: manifest.validators.spend_channel.ref_validator.chan_open_ack.script_hash,
              refUtxo: mapRefUtxo(manifest.validators.spend_channel.ref_validator.chan_open_ack.ref_utxo),
            },
            chan_open_confirm: {
              scriptHash: manifest.validators.spend_channel.ref_validator.chan_open_confirm.script_hash,
              refUtxo: mapRefUtxo(manifest.validators.spend_channel.ref_validator.chan_open_confirm.ref_utxo),
            },
            recv_packet: {
              scriptHash: manifest.validators.spend_channel.ref_validator.recv_packet.script_hash,
              refUtxo: mapRefUtxo(manifest.validators.spend_channel.ref_validator.recv_packet.ref_utxo),
            },
            prune_packet_history: {
              scriptHash: manifest.validators.spend_channel.ref_validator.prune_packet_history.script_hash,
              refUtxo: mapRefUtxo(
                manifest.validators.spend_channel.ref_validator.prune_packet_history.ref_utxo,
              ),
            },
            send_packet: {
              scriptHash: manifest.validators.spend_channel.ref_validator.send_packet.script_hash,
              refUtxo: mapRefUtxo(manifest.validators.spend_channel.ref_validator.send_packet.ref_utxo),
            },
            timeout_packet: {
              scriptHash: manifest.validators.spend_channel.ref_validator.timeout_packet.script_hash,
              refUtxo: mapRefUtxo(manifest.validators.spend_channel.ref_validator.timeout_packet.ref_utxo),
            },
            ...Object.fromEntries(
              (['chan_upgrade', 'chan_upgrade_handshake', 'chan_upgrade_finish'] as const).flatMap((name) => {
                const validator = manifest.validators.spend_channel.ref_validator[name];
                return validator
                  ? [[name, { scriptHash: validator.script_hash, refUtxo: mapRefUtxo(validator.ref_utxo) }]]
                  : [];
              }),
            ),
          },
        },
        ...(manifest.validators.spend_trace_registry
          ? {
              spendTraceRegistry: mapValidator(manifest.validators.spend_trace_registry),
            }
          : {}),
        spendTransferModule: mapValidator(manifest.validators.spend_transfer_module),
        mintIdentifier: mapValidator(manifest.validators.mint_identifier),
        verifyProof: mapValidator(manifest.validators.verify_proof),
        ...(manifest.validators.verify_membership
          ? { verifyMembership: mapValidator(manifest.validators.verify_membership) }
          : {}),
        mintClientStt: mapValidator(manifest.validators.mint_client_stt),
        mintConnectionStt: mapValidator(manifest.validators.mint_connection_stt),
        mintChannelStt: mapValidator(manifest.validators.mint_channel_stt),
        ...(manifest.validators.voucher_metadata ? { voucherMetadata: {address: manifest.validators.voucher_metadata.address} } : {}),
        mintVoucher: mapValidator(manifest.validators.mint_voucher),
        mintTransferEscrowShard: mapValidator(manifest.validators.mint_transfer_escrow_shard),
        mintPort: mapValidator(manifest.validators.mint_port),
      },
      modules: {
        transfer: manifest.modules.transfer,
        ...(manifest.modules.mock ? { mock: manifest.modules.mock } : {}),
      },
      ...(manifest.trace_registry
        ? {
            traceRegistry: {
              address: manifest.trace_registry.address,
              shardPolicyId: manifest.trace_registry.shard_policy_id,
              directory: {
                policyId: manifest.trace_registry.directory.policy_id,
                name: manifest.trace_registry.directory.token_name,
              },
            },
          }
        : {}),
    },
  };
}

function splitKupmiosUrl(kupmiosUrl: string): {
  kupoEndpoint: string;
  ogmiosEndpoint: string;
} {
  const [kupoEndpoint, ogmiosEndpoint] = kupmiosUrl.split(',').map((value) => value.trim());
  if (!kupoEndpoint || !ogmiosEndpoint) {
    throw new Error('kupmiosUrl must be "<kupoEndpoint>,<ogmiosEndpoint>"');
  }
  return { kupoEndpoint, ogmiosEndpoint };
}

function isDemeterHost(hostname: string): boolean {
  return hostname.endsWith('.dmtr.host') || hostname.endsWith('.demeter.run');
}

function normalizeDemeterOgmiosEndpoint(
  ogmiosEndpoint: string,
  headers?: KupmiosAuthHeaders,
): { ogmiosEndpoint: string; headers?: KupmiosAuthHeaders } {
  const apiKey = headers?.ogmiosHeader?.['dmtr-api-key']?.trim();

  try {
    const parsed = new URL(ogmiosEndpoint);
    if (parsed.protocol === 'wss:') {
      parsed.protocol = 'https:';
    } else if (parsed.protocol === 'ws:') {
      parsed.protocol = 'http:';
    }

    if (!apiKey || !isDemeterHost(parsed.hostname)) {
      return { ogmiosEndpoint: parsed.toString().replace(/\/$/, ''), headers };
    }
    if (!parsed.host.startsWith(`${apiKey}.`)) {
      parsed.host = `${apiKey}.${parsed.host}`;
    }
    const nextHeaders: KupmiosAuthHeaders = { ...headers };
    // Demeter Ogmios uses host-based auth for HTTP JSON-RPC; the same key as a
    // header can leave POST requests waiting until the provider timeout.
    delete nextHeaders.ogmiosHeader;
    return {
      ogmiosEndpoint: parsed.toString().replace(/\/$/, ''),
      headers:
        nextHeaders.kupoHeader || nextHeaders.ogmiosHeader
          ? nextHeaders
          : undefined,
    };
  } catch {
    return { ogmiosEndpoint, headers };
  }
}

function parseRequiredString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Invalid argument: "${fieldName}" is required`);
  }
  return value.trim();
}

function parseBigIntValue(value: unknown, fieldName: string): bigint {
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint') {
    throw new Error(`Invalid argument: "${fieldName}" must be a bigint-compatible value`);
  }

  try {
    return BigInt(value);
  } catch {
    throw new Error(`Invalid argument: "${fieldName}" must be a bigint-compatible value`);
  }
}

function parseSendPacketOperator(body: TransferApiRequestBody): SendPacketOperator {
  const sourcePort = parseRequiredString(body.source_port, 'source_port');
  const sourceChannel = parseRequiredString(body.source_channel, 'source_channel');
  if (!sourceChannel.startsWith('channel-')) {
    throw new Error('Invalid argument: "source_channel" must start with "channel-"');
  }

  return {
    sourcePort,
    sourceChannel,
    token: {
      denom: parseRequiredString(body.token?.denom, 'token.denom'),
      amount: parseBigIntValue(body.token?.amount, 'token.amount'),
    },
    sender: parseRequiredString(body.sender, 'sender'),
    receiver: parseRequiredString(body.receiver, 'receiver'),
    signer: parseRequiredString(body.signer, 'signer'),
    timeoutHeight: {
      revisionNumber: parseBigIntValue(body.timeout_height?.revision_number ?? '0', 'timeout_height.revision_number'),
      revisionHeight: parseBigIntValue(body.timeout_height?.revision_height ?? '0', 'timeout_height.revision_height'),
    },
    timeoutTimestamp: parseBigIntValue(body.timeout_timestamp ?? '0', 'timeout_timestamp'),
    memo: body.memo ?? '',
  };
}

function parseOptionalString(value: unknown, fieldName: string): string | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new Error(`Invalid argument: "${fieldName}" must be a string`);
  }
  return value;
}

function parseWalletUtxoAssets(value: unknown, fieldName: string): Record<string, bigint> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`Invalid argument: "${fieldName}" must be an asset map`);
  }

  const assets: Record<string, bigint> = {};
  for (const [unit, quantity] of Object.entries(value as Record<string, unknown>)) {
    assets[unit] = parseBigIntValue(quantity, `${fieldName}.${unit}`);
  }
  return assets;
}

function parseWalletUtxos(value: unknown): UTxO[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error('Invalid argument: "wallet_utxos" must be an array');
  }

  return value.map((utxo, index) => {
    if (typeof utxo !== 'object' || utxo === null || Array.isArray(utxo)) {
      throw new Error(`Invalid argument: "wallet_utxos[${index}]" must be an object`);
    }
    const item = utxo as WalletUtxoInput;
    const txHash = parseRequiredString(item.txHash, `wallet_utxos[${index}].txHash`);
    const outputIndex = Number(item.outputIndex);
    if (!Number.isInteger(outputIndex) || outputIndex < 0) {
      throw new Error(`Invalid argument: "wallet_utxos[${index}].outputIndex" must be a non-negative integer`);
    }

    return {
      txHash,
      outputIndex,
      address: parseRequiredString(item.address, `wallet_utxos[${index}].address`),
      assets: parseWalletUtxoAssets(item.assets, `wallet_utxos[${index}].assets`),
      datumHash: parseOptionalString(item.datumHash, `wallet_utxos[${index}].datumHash`),
      datum: parseOptionalString(item.datum, `wallet_utxos[${index}].datum`),
    };
  });
}



export function ogmiosRequest<T>(
  ogmiosUrl: string,
  methodName: string,
  args: unknown,
  headers?: Record<string, string>,
  timeoutMs = OGMIOS_WEBSOCKET_REQUEST_TIMEOUT_MS,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let client: WebSocket;
    try {
      client = new WebSocket(ogmiosUrl, headers ? { headers } : undefined);
    } catch (error) {
      reject(error);
      return;
    }

    let requestSent = false;
    let settled = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;

    const removeRequestListeners = () => {
      client.off('open', handleOpen);
      client.off('message', handleMessage);
      client.off('error', handleError);
      client.off('close', handleClose);
    };

    const destroyClient = () => {
      if (client.readyState === WebSocket.CLOSED) {
        return;
      }

      // `ws` emits an error when a connecting socket is terminated. Keep a
      // temporary listener until close so cleanup cannot create an unhandled error.
      const ignoreCleanupError = () => undefined;
      const removeCleanupErrorListener = () => client.off('error', ignoreCleanupError);
      client.once('error', ignoreCleanupError);
      client.once('close', removeCleanupErrorListener);

      try {
        client.terminate();
      } catch {
        client.off('error', ignoreCleanupError);
        client.off('close', removeCleanupErrorListener);
      }
    };

    const settle = (result: { value: T } | { error: unknown }) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timeout !== undefined) {
        clearTimeout(timeout);
      }
      removeRequestListeners();
      destroyClient();

      if ('error' in result) {
        reject(result.error);
      } else {
        resolve(result.value);
      }
    };

    const handleOpen = () => {
      requestSent = true;
      try {
        client.send(
          JSON.stringify({
            jsonrpc: '2.0',
            method: methodName,
            params: args,
          }),
          (error?: Error) => {
            if (error) {
              settle({ error });
            }
          },
        );
      } catch (error) {
        settle({ error });
      }
    };

    const handleMessage = (rawMessage: WebSocket.RawData) => {
      try {
        const payload = JSON.parse(rawMessage.toString());
        if (payload?.error) {
          settle({ error: new Error(payload.error.message ?? JSON.stringify(payload.error)) });
          return;
        }
        settle({ value: payload.result as T });
      } catch (error) {
        settle({ error });
      }
    };

    const handleError = (error: Error) => settle({ error });

    const handleClose = (code: number, reason: Buffer) => {
      const reasonText = reason.length > 0 ? `: ${reason.toString()}` : '';
      settle({
        error: new Error(
          `Ogmios ${methodName} WebSocket closed before a response was received (code ${code}${reasonText})`,
        ),
      });
    };

    client.once('open', handleOpen);
    client.once('message', handleMessage);
    client.once('error', handleError);
    client.once('close', handleClose);

    timeout = setTimeout(() => {
      const phase = requestSent ? 'waiting for a response' : 'opening the WebSocket';
      settle({
        error: new Error(`Ogmios ${methodName} request timed out after ${timeoutMs}ms while ${phase}`),
      });
    }, timeoutMs);
  });
}

async function querySystemStart(ogmiosUrl: string, headers?: Record<string, string>): Promise<number> {
  const systemStart = await ogmiosRequest<string>(ogmiosUrl, 'queryNetwork/startTime', {}, headers);
  return Date.parse(systemStart);
}

async function queryNetworkTipPoint(ogmiosUrl: string, headers?: Record<string, string>): Promise<OgmiosPoint | 'origin'> {
  const result = await ogmiosRequest<OgmiosPoint | 'origin'>(ogmiosUrl, 'queryNetwork/tip', {}, headers);
  if (result === 'origin') {
    return 'origin';
  }

  if (typeof result?.slot !== 'number' || typeof result?.id !== 'string') {
    throw new Error('Ogmios queryNetwork/tip returned an invalid point');
  }

  return {
    slot: result.slot,
    id: result.id,
  };
}

async function submitSignedTxCbor(
  ogmiosUrl: string,
  signedTxCbor: string,
  headers: Record<string, string> | undefined,
  fetchImpl: typeof fetch,
): Promise<string> {
  const response = await fetchImpl(ogmiosUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(headers ?? {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'submitTransaction',
      params: {
        transaction: { cbor: signedTxCbor },
      },
      id: null,
    }),
  });

  const responseText = await response.text();
  let payload: any;
  try {
    payload = responseText ? JSON.parse(responseText) : null;
  } catch {
    payload = null;
  }

  if (!response.ok) {
    throw new Error(
      `Ogmios submitTransaction failed (${response.status} ${response.statusText}): ${responseText.slice(0, 1000)}`,
    );
  }

  if (payload?.error) {
    throw new Error(
      `Ogmios submitTransaction rejected: ${payload.error.message ?? JSON.stringify(payload.error)}`,
    );
  }

  const txHash = payload?.result?.transaction?.id;
  if (typeof txHash !== 'string' || txHash.trim().length === 0) {
    throw new Error(
      `Ogmios submitTransaction returned an invalid response: ${responseText.slice(0, 1000)}`,
    );
  }

  return txHash;
}

function parseRetryAfterMs(headers: Headers | undefined): number | undefined {
  const retryAfter = headers?.get?.('retry-after')?.trim();
  if (!retryAfter) {
    return undefined;
  }

  if (/^\d+$/.test(retryAfter)) {
    return Number(retryAfter) * 1_000;
  }

  const retryAt = Date.parse(retryAfter);
  if (!Number.isFinite(retryAt)) {
    return undefined;
  }
  return Math.max(0, retryAt - Date.now());
}

export async function queryProtocolParametersCompat(
  ogmiosEndpoint: string,
  headers?: Record<string, string>,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = OGMIOS_PROTOCOL_PARAMETERS_REQUEST_TIMEOUT_MS,
): Promise<any> {
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timeoutError = new Error(`Ogmios protocol parameters query timed out after ${timeoutMs}ms`);
  timeoutError.name = 'TimeoutError';

  try {
    return await Promise.race([
      (async () => {
        const response = await fetchImpl(ogmiosEndpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(headers ?? {}),
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            method: 'queryLedgerState/protocolParameters',
            params: {},
            id: 'tx-builder-runtime-protocol-parameters',
          }),
          signal: controller.signal,
        });
        const text = await response.text();
        if (!response.ok) {
          const error = new Error(`Ogmios protocol parameters query failed with HTTP ${response.status}: ${text}`);
          Object.assign(error, {
            status: response.status,
            retryAfterMs: parseRetryAfterMs(response.headers),
          });
          throw error;
        }
        let payload: any;
        try {
          payload = JSON.parse(text);
        } catch (error) {
          throw new Error('Ogmios protocol parameters query returned invalid JSON', { cause: error });
        }
        if (payload.error) {
          throw new Error(`Ogmios protocol parameters query failed: ${JSON.stringify(payload.error)}`);
        }
        return mapOgmiosProtocolParameters(payload.result);
      })(),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          controller.abort(timeoutError);
          reject(timeoutError);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
  }
}

function collectErrorSignals(error: unknown): string[] {
  const signals: string[] = [];
  const visited = new Set<unknown>();

  const pushSignal = (value: unknown) => {
    if (typeof value !== 'string') {
      return;
    }
    const normalized = value.trim();
    if (normalized.length > 0) {
      signals.push(normalized);
    }
  };

  const visit = (value: unknown, depth: number) => {
    if (value == null || depth > 3 || visited.has(value)) {
      return;
    }
    visited.add(value);

    if (typeof value === 'string') {
      pushSignal(value);
      return;
    }

    if (value instanceof Error) {
      pushSignal(value.name);
      pushSignal(value.message);
      if (typeof value.stack === 'string') {
        pushSignal(value.stack.split('\n')[0]?.trim());
      }
    }

    if (typeof value === 'object') {
      const record = value as Record<string, unknown>;
      pushSignal(record.message);
      pushSignal(record.name);
      pushSignal(record.code);
      pushSignal(record.reason);
      pushSignal(record.details);
      pushSignal(record.type);
      pushSignal(record.statusText);
      if (typeof record.status === 'number') {
        pushSignal(`HTTP ${record.status}`);
      }

      visit(record.cause, depth + 1);
      visit(record.error, depth + 1);
      visit(record.originalError, depth + 1);
    }
  };

  visit(error, 0);
  return signals;
}

function hasTransientHttpStatus(normalizedSignals: string[]): boolean {
  return normalizedSignals.some((signal) => {
    const statusMatches = [
      ...signal.matchAll(/\bhttp\s+(\d{3})\b/g),
      ...signal.matchAll(/\bstatus(?:code)?\s*[:=]?\s*(\d{3})\b/g),
      ...signal.matchAll(/\((\d{3})\s+(?:get|post|put|delete|patch)\b/g),
    ];
    return statusMatches.some((match) => {
      const status = Number(match[1]);
      return status === 429 || (status >= 500 && status <= 599);
    });
  });
}

function isTransientStartupError(error: unknown): boolean {
  const normalizedSignals = collectErrorSignals(error).map((signal) => signal.toLowerCase());
  return (
    hasTransientHttpStatus(normalizedSignals) ||
    normalizedSignals.some((signal) => TRANSIENT_STARTUP_ERROR_MARKERS.some((marker) => signal.includes(marker)))
  );
}

function computeJitteredBackoffDelayMs(failedAttempt: number): number {
  const backoffDelay = PROTOCOL_PARAMETERS_BASE_DELAY_MS * 2 ** Math.max(0, failedAttempt - 1);
  const jitterMultiplier = 0.8 + Math.random() * 0.4;
  return Math.round(backoffDelay * jitterMultiplier);
}

function computeProtocolParametersRetryDelayMs(
  failedAttempt: number,
  error: unknown,
): number {
  const backoffDelayMs = computeJitteredBackoffDelayMs(failedAttempt);
  if (typeof error !== 'object' || error === null) {
    return backoffDelayMs;
  }

  const retryAfterMs = (error as { retryAfterMs?: unknown }).retryAfterMs;
  if (
    typeof retryAfterMs !== 'number' ||
    !Number.isFinite(retryAfterMs) ||
    retryAfterMs < 0
  ) {
    return backoffDelayMs;
  }

  return Math.max(
    backoffDelayMs,
    Math.min(retryAfterMs, PROTOCOL_PARAMETERS_RETRY_AFTER_MAX_MS),
  );
}

export async function retryWithBackoff<T>(
  operation: () => Promise<T>,
  wait: (durationMs: number) => Promise<void> = (durationMs) =>
    new Promise((resolve) => setTimeout(resolve, durationMs)),
): Promise<T> {
  for (let attempt = 1; attempt <= PROTOCOL_PARAMETERS_MAX_ATTEMPTS; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!isTransientStartupError(error) || attempt >= PROTOCOL_PARAMETERS_MAX_ATTEMPTS) {
        throw error;
      }
      const retryDelayMs = computeProtocolParametersRetryDelayMs(
        attempt,
        error,
      );
      await wait(retryDelayMs);
    }
  }

  throw new Error('Kupmios protocol parameters fetch failed');
}

export async function createLucidRuntime(
  kupoEndpoint: string,
  ogmiosEndpoint: string,
  cardanoNetwork: Network,
  logger: RuntimeLogger,
  headers?: KupmiosAuthHeaders,
  fetchImpl: typeof fetch = fetch,
): Promise<{ lucidImporter: LucidModule; lucid: LucidEvolution }> {
  const Lucid = await timed(logger, '[context]', 'import lucid', () => eval(`import('@lucid-evolution/lucid')`) as Promise<LucidModule>);
  const provider = new Lucid.Kupmios(kupoEndpoint, ogmiosEndpoint, withKupoStringQuantityHeader(headers));
  const evaluateOnLedger = provider.evaluateTx.bind(provider);
  // This runtime builds one transaction from live UTxOs, not an unconfirmed
  // chain. Resolve every input/reference from the node's ledger. Besides
  // rejecting stale or invented inputs, this avoids Ogmios's older explicit
  // JSON script decoder: it checks at the language's introduction version.
  // Do not retry with operator-supplied UTxOs or a local evaluator on failure.
  provider.evaluateTx = (transaction) => evaluateOnLedger(transaction);
  const protocolParameters = requireBridgeParameters(await timed(logger, '[context]', 'fetch protocol parameters', () => retryWithBackoff(() => queryProtocolParametersCompat(ogmiosEndpoint, headers?.ogmiosHeader, fetchImpl))));
  const [systemStart, summaries] = await Promise.all([
    querySystemStart(ogmiosEndpoint, headers?.ogmiosHeader),
    ogmiosRequest(ogmiosEndpoint, 'queryLedgerState/eraSummaries', {}, headers?.ogmiosHeader),
  ]);
  const slotConfig = operationalSlotConfig(
    systemStart, summaries, cardanoNetwork === 'Custom' ? undefined : Lucid.SLOT_CONFIG_NETWORK[cardanoNetwork],
  );
  const lucid = await timed(logger, '[context]', 'create lucid runtime', () =>
    Lucid.Lucid(provider, cardanoNetwork, {
      presetProtocolParameters: protocolParameters,
      slotConfig,
    }),
  );

  return {
    lucidImporter: Lucid,
    lucid,
  };
}

function dedupeUtxos(utxos: UTxO[]): UTxO[] {
  const seen = new Map<string, UTxO>();
  const orderedKeys: string[] = [];

  for (const utxo of utxos) {
    const key = utxoRef(utxo);
    if (!seen.has(key)) {
      orderedKeys.push(key);
    }
    seen.set(key, utxo);
  }

  return orderedKeys.map((key) => seen.get(key)).filter(Boolean) as UTxO[];
}

function utxoRef(utxo: Pick<UTxO, 'txHash' | 'outputIndex'>): string {
  return `${utxo.txHash}#${utxo.outputIndex}`;
}

export async function computeTxValidityWindow(
  context: Pick<BuilderContext, 'lucid' | 'ogmiosEndpoint' | 'kupmiosHeaders' | 'cardanoNetwork'>,
) {
  const tip = await queryNetworkTipPoint(context.ogmiosEndpoint, context.kupmiosHeaders?.ogmiosHeader);
  const currentSlot = tip === 'origin' ? 0 : tip.slot;
  const clock = context.lucid.config().slotConfig;
  if (!clock) throw new Error('Missing Cardano slot configuration');
  const summaries = await ogmiosRequest(
    context.ogmiosEndpoint, 'queryLedgerState/eraSummaries', {}, context.kupmiosHeaders?.ogmiosHeader,
  );
  return validityWindow(clock, currentSlot, TRANSACTION_TIME_TO_LIVE, summaries);
}

export function createTxBuilderRuntime(config: BuilderRuntimeConfig) {
  const logger = config.logger ?? defaultLogger('txBuilderRuntime');
  let cachedContextPromise: Promise<BuilderContext> | null = null;
  const transferBuildQueue = new AsyncMutex();
  let transferBuildCounter = 0;

  const traceRegistryClient = createTraceRegistryClient({
    bridgeManifestUrl: config.bridgeManifestUrl,
    kupmiosUrl: config.kupmiosUrl,
    kupmiosHeaders: withKupoStringQuantityHeader(config.kupmiosHeaders),
    fetchImpl: config.fetchImpl,
  });

  let manifestPromise: Promise<BridgeManifest> | undefined;
  function getBridgeManifest() {
    manifestPromise ??= loadBridgeManifest().catch((error) => {
      manifestPromise = undefined;
      throw error;
    });
    return manifestPromise;
  }

  async function loadBridgeManifest(): Promise<BridgeManifest> {
    const fetchImpl = config.fetchImpl ?? fetch;
    let response: Response;
    try {
      response = await fetchImpl(config.bridgeManifestUrl, {
        cache: 'no-store',
      });
    } catch (error) {
      throw new Error(`Failed to load bridge manifest from ${config.bridgeManifestUrl}: ${describeFetchFailure(error)}`, { cause: error });
    }

    if (!response.ok) {
      throw new Error(`Failed to load bridge manifest from ${config.bridgeManifestUrl}: ${response.status} ${response.statusText}`);
    }
    return response.json() as Promise<BridgeManifest>;
  }

  // The read path only needs Kupo. Do not initialise a wallet or contact
  // Ogmios during route discovery or while polling a funded intent.
  let reader: ReturnType<typeof createTransferState> | undefined;
  async function transferState() {
    if (!reader) {
      const { kupoEndpoint } = splitKupmiosUrl(config.kupmiosUrl);
      reader = createTransferState(
        await getBridgeManifest(), kupoEndpoint, withKupoStringQuantityHeader(config.kupmiosHeaders).kupoHeader,
        config.fetchImpl ?? fetch,
      );
    }
    return reader;
  }

  async function createContext(): Promise<BuilderContext> {
    const contextStartedAt = startTimer();
    logger.log('[context] initializing shared Cardano tx-builder runtime context');

    const manifest = await timed(logger, '[context]', 'load bridge manifest', getBridgeManifest);
    const { deployment, bridgeManifest } = normalizeBridgeManifest(manifest);
    const { kupoEndpoint, ogmiosEndpoint: rawOgmiosEndpoint } = splitKupmiosUrl(config.kupmiosUrl);
    const { ogmiosEndpoint, headers: normalizedKupmiosHeaders } =
      normalizeDemeterOgmiosEndpoint(rawOgmiosEndpoint, config.kupmiosHeaders);
    const kupmiosHeaders = withKupoStringQuantityHeader(normalizedKupmiosHeaders);
    const cardanoNetwork = normalizeCardanoNetwork(bridgeManifest.cardano.network);

    const { lucidImporter, lucid } = await createLucidRuntime(
      kupoEndpoint,
      ogmiosEndpoint,
      cardanoNetwork,
      logger,
      kupmiosHeaders,
      config.fetchImpl ?? fetch,
    );
    if (bridgeManifest.validators.spend_consensus_state) {
      throw new Error('Archive-UTxO deployments are not supported, deploy the proof-backed client contracts');
    }
    const lucidService = new LucidIbcAdapter(lucidImporter, lucid, deployment,
      createKupoConsensusHistoryReader(kupoEndpoint, { fetchImpl: config.fetchImpl, headers: kupmiosHeaders.kupoHeader, allowScriptMigration: !!deployment.migration }));

    logger.log(`[context] initialized shared Cardano tx-builder runtime context in ${elapsedMs(contextStartedAt)}`);

    return {
      lucid,
      deployment,
      lucidService,
      logger,
      cardanoNetwork,
      ogmiosEndpoint,
      kupmiosHeaders,
      traceRegistryClient,
    };
  }

  async function getContext(): Promise<BuilderContext> {
    if (!cachedContextPromise) {
      cachedContextPromise = createContext().catch((error) => {
        cachedContextPromise = null;
        throw error;
      });
    }

    return cachedContextPromise;
  }

  async function checkLedgerParameters(context: BuilderContext) {
    const current = await queryProtocolParametersCompat(
      context.ogmiosEndpoint, context.kupmiosHeaders?.ogmiosHeader, config.fetchImpl ?? fetch,
    );
    try {
      assertCurrentParameters(context.lucid.config().protocolParameters, current);
    } catch (error) {
      cachedContextPromise = null;
      throw error;
    }
    return current;
  }

  async function buildUnsignedTransfer(
    body: TransferApiRequestBody,
  ): Promise<LocalUnsignedTransferResponse> {
    // Serialize wallet selection across requests sharing this runtime context.
    const buildId = ++transferBuildCounter;
    const scope = `[transfer:${buildId}]`;
    return transferBuildQueue.runExclusive(() => buildUnsignedTransferUnsafe(body, scope));
  }

  async function buildUnsignedTransferUnsafe(
    body: TransferApiRequestBody,
    scope: string,
  ): Promise<LocalUnsignedTransferResponse> {
    const buildStartedAt = startTimer();
    logger.log(`${scope} preparing unsigned Cardano transfer`);

    const context = await timed(logger, scope, 'get runtime context', getContext);
    const sendPacketOperator = parseSendPacketOperator(body);
    const providedWalletUtxos = parseWalletUtxos(body.wallet_utxos);
    logger.log(`${scope} parsed request for ${sendPacketOperator.signer}; provided wallet UTxOs=${providedWalletUtxos.length}`);
    const getWalletUtxos = async (address: string, options: { maxAttempts: number; retryDelayMs: number }) => {
      const providedWalletUtxosForAddress = dedupeUtxos(providedWalletUtxos.filter((utxo) => utxo.address === address));
      const providerWalletUtxos = await timed(logger, scope, `provider wallet UTxO lookup for ${address}`, () => context.lucidService.tryFindUtxosAt(address, options));

      if (providedWalletUtxosForAddress.length > 0) {
        const providerRefs = new Set(providerWalletUtxos.map(utxoRef));
        // Browser wallet UTxOs are hints; keep only refs still live according to the node.
        const liveProvidedWalletUtxos = providedWalletUtxosForAddress.filter((utxo) => providerRefs.has(utxoRef(utxo)));
        const staleProvidedCount = providedWalletUtxosForAddress.length - liveProvidedWalletUtxos.length;
        const mergedWalletUtxos = dedupeUtxos([...liveProvidedWalletUtxos, ...providerWalletUtxos]);
        logger.log(`${scope} wallet UTxO live validation for ${address}: provided=${providedWalletUtxosForAddress.length}, stale_provided=${staleProvidedCount}, provider=${providerWalletUtxos.length}, merged=${mergedWalletUtxos.length}`);
        return mergedWalletUtxos;
      }

      logger.log(`${scope} wallet UTxO lookup for ${address}: provider=${providerWalletUtxos.length}`);
      return providerWalletUtxos;
    };
    const initialWalletUtxos = await timed(logger, scope, 'load initial wallet UTxOs', () => getWalletUtxos(sendPacketOperator.signer, LOOKUP_RETRY_OPTIONS));
    if (initialWalletUtxos.length === 0) {
      throw new Error(`sendPacketBuilder failed: no spendable UTxOs found for ${sendPacketOperator.signer}`);
    }
    logger.log(`${scope} initial wallet UTxOs selected=${initialWalletUtxos.length}`);
    context.lucidService.selectWalletFromAddress(sendPacketOperator.signer, initialWalletUtxos);

    const packetState = context.deployment.packetState;
    if (!packetState?.guardAddress) throw new Error('A fresh packet-lane deployment is required for funded transfers');
    if (sendPacketOperator.sourcePort !== 'transfer' || sendPacketOperator.timeoutHeight.revisionHeight !== 0n || sendPacketOperator.timeoutHeight.revisionNumber !== 0n) {
      throw new Error('Transfer intents require transfer port and timestamp timeout');
    }
    const [policy, name] = context.lucidService.getChannelTokenUnit(BigInt(sendPacketOperator.sourceChannel.slice(8)));
    const channel = await context.lucidService.findUtxoByUnit(policy + name);
    let denom = sendPacketOperator.token.denom;
    if (denom.startsWith('ibc/')) {
      const trace = await context.traceRegistryClient.lookupIbcDenomTrace(denom.slice(4));
      if (!trace) throw new Error('Unknown IBC denomination');
      denom = trace.path ? `${trace.path}/${trace.baseDenom}` : trace.baseDenom;
    }
    if (denom === 'lovelace') denom = Buffer.from(denom).toString('hex');
    const { buildTransferIntent, localAssetUnit, packetSendCutoff, assertSendWindow } = await import('./packetLaneTransactions');
    const registry = await context.lucidService.findUtxoByUnit(context.deployment.migration.registryUnit);
    const unsignedTx = await buildTransferIntent(context.lucid, { channel, guardAddress: packetState.guardAddress }, {
      assetUnit: localAssetUnit(denom, { voucherPolicy: context.deployment.validators.mintVoucher.scriptHash }),
      fullDenom: denom,
      amount: sendPacketOperator.token.amount,
      receiver: sendPacketOperator.receiver,
      memo: sendPacketOperator.memo,
      timeoutTimestamp: sendPacketOperator.timeoutTimestamp,
    });
    const walletOverride = { address: sendPacketOperator.signer, utxos: initialWalletUtxos };

    const { currentSlot, validFromTime, validToSlot, validToTime } = await timed(logger, scope, 'compute validity window', () => computeTxValidityWindow(context));
    assertSendWindow(packetSendCutoff(registry), sendPacketOperator.timeoutTimestamp, validFromTime, validToTime);
    if (currentSlot > validToSlot) {
      throw new Error('sendPacket failed: tx time invalid');
    }

    const walletScopeId = context.lucidService.beginWalletSelectionScope();
    try {
      const refreshedUtxos = await timed(logger, scope, 'refresh wallet UTxOs before completion', () => getWalletUtxos(walletOverride.address, LOOKUP_RETRY_OPTIONS));
      const overrideUtxos = walletOverride.utxos ?? [];
      const mergedUtxos = dedupeUtxos([...overrideUtxos, ...refreshedUtxos]);
      const utxosToUse = mergedUtxos.length > 0 ? mergedUtxos : overrideUtxos;
      logger.log(`${scope} completion wallet UTxOs: override=${overrideUtxos.length}, refreshed=${refreshedUtxos.length}, using=${utxosToUse.length}`);

      context.lucidService.selectWalletFromAddress(walletOverride.address, utxosToUse);
      context.lucidService.assertWalletSelectionScopeSatisfied(walletScopeId, 'sendPacket');

      const completedUnsignedTx = await timed(logger, scope, 'complete unsigned tx', () =>
        (unsignedTx as TxBuilder).validFrom(validFromTime).validTo(validToTime).complete({
          // Standalone SDK consumers use their configured ledger evaluator.
          // Their npm graph need not contain the repository's patched local
          // evaluator; never fall back to an older cost-model implementation.
          localUPLCEval: false,
          setCollateral: TRANSACTION_SET_COLLATERAL,
        }),
      );

      // Evaluation alone does not check the final aggregate budget or serialized outputs.
      const parameters = await timed(logger, scope, 'check ledger parameters', () => checkLedgerParameters(context));
      const transaction = completedUnsignedTx.toTransaction();
      const unsignedTxCbor = completedUnsignedTx.toCBOR();
      assertTransactionLimits(context.lucidService.LucidImporter.CML, unsignedTxCbor, parameters);
      const feeLovelace = transaction.body().fee().toString();
      logger.log(`${scope} prepared unsigned Cardano transfer in ${elapsedMs(buildStartedAt)}`);

      return {
        intentChannel: sendPacketOperator.sourceChannel,
        result: 0,
        unsignedTx: {
          type_url: '',
          unsignedTxCborHex: unsignedTxCbor,
        },
        feeLovelace,
      };
    } finally {
      context.lucidService.endWalletSelectionScope(walletScopeId);
    }
  }

  const registrations = new VoucherRegistrations();

  async function buildVoucherRegistration(fullDenom: string, signer: string) {
    validateRegistrationTrace(fullDenom);
    return transferBuildQueue.runExclusive(async () => {
      const context = await getContext();
      const { deployment, lucid, lucidService } = context;
      const Lucid = lucidService.LucidImporter;
      const address = deployment.validators.voucherMetadata?.address;
      const policy = deployment.validators.mintVoucher.scriptHash;
      if (!address || !deployment.traceRegistry) throw new Error('Missing voucher registry');
      const wallet = Lucid.getAddressDetails(signer);
      if (wallet.paymentCredential?.type !== 'Key' || wallet.networkId !== Lucid.getAddressDetails(address).networkId) {
        throw new Error('Choose a payment address on the bridge network');
      }
      const hash = buildVoucherDenomHashFromFullDenom(fullDenom);
      const unit = deriveVoucherReferenceAssetId(policy, hash);
      const update = await prepareRegistration(fullDenom, hash, registrations, {
        Lucid,
        registry: () => deployment.traceRegistry!,
        byUnit: (id) => lucid.utxoByUnit(id),
        reference: async () => {
          const outputs = await lucid.utxosAtWithUnit(address, unit);
          const [match] = readVoucherReferences(outputs, policy, address, Lucid, hash);
          if (match && match.full_denom !== fullDenom) throw new Error('Conflicting voucher trace');
          return match?.output;
        },
        hashes: async (bucket) => (await transferState()).registrationHashes(bucket),
      });
      if (update.kind === 'existing') return { registered: true as const };
      lucidService.selectWalletFromAddress(signer, await lucid.utxosAt(signer));
      const tx = await registrationTransaction(lucid, Lucid, deployment, fullDenom, update);
      const { validFromTime, validToTime } = await computeTxValidityWindow(context);
      const completed = await tx.validFrom(validFromTime).validTo(validToTime).complete({
        localUPLCEval: false, setCollateral: TRANSACTION_SET_COLLATERAL,
      });
      const cbor = completed.toCBOR();
      assertTransactionLimits(Lucid.CML, cbor, await checkLedgerParameters(context));
      return {
        registered: false as const,
        cbor,
        unit,
        ...registrationCost(completed.toTransaction().body(), address, update.traceRegistryShardUtxo),
      };
    });
  }

  async function buildIntentCancellation(ref: IntentReference, signer: string) {
    return transferBuildQueue.runExclusive(async () => {
      const state = await transferState();
      const pending = await state.findIntent(ref);
      if (!pending) throw new IntentError(409, 'Intent is no longer pending');
      const { getAddressDetails } = await import('@lucid-evolution/lucid');
      let details;
      try {
        const address = normalizeWalletLookup(signer);
        details = getAddressDetails(address);
        if (address !== signer || details.networkId !== getAddressDetails(state.guardAddress).networkId) {
          throw new Error();
        }
      } catch {
        throw new IntentError(400, 'Choose a payment address on the bridge network');
      }
      if (details.paymentCredential?.type !== 'Key' || details.paymentCredential.hash !== pending.owner) {
        throw new IntentError(403, 'Only the intent owner can cancel');
      }
      const context = await getContext();
      const { lucid, lucidService } = context;
      const [inputs, wallet] = await Promise.all([
        lucid.utxosByOutRef([{ txHash: ref.hash, outputIndex: pending.outputIndex }, state.guardRef]),
        lucid.utxosAt(signer),
      ]);
      const intent = inputs.find((input) => input.txHash === ref.hash && input.outputIndex === pending.outputIndex);
      if (!intent || intent.address !== state.guardAddress || intent.datum !== pending.datum) {
        throw new IntentError(409, 'Intent is no longer pending');
      }
      const guard = inputs.find((input) => input.txHash === state.guardRef.txHash && input.outputIndex === state.guardRef.outputIndex);
      if (!guard?.scriptRef) throw new Error('Packet guard reference is unavailable');
      lucid.selectWallet.fromAddress(signer, wallet);
      const { buildTransferIntentCancellation, SpentInputError } = await import('./packetLaneTransactions');
      const tx = await buildTransferIntentCancellation(lucid, { guardAddress: state.guardAddress, scripts: [guard] }, intent)
        .catch((error) => {
          if (error instanceof SpentInputError) {
            throw new IntentError(409, 'Intent is no longer pending');
          }
          throw error;
        });
      const { validFromTime, validToTime } = await computeTxValidityWindow(context);
      const completed = await tx.validFrom(validFromTime).validTo(validToTime).complete({
        localUPLCEval: false, setCollateral: TRANSACTION_SET_COLLATERAL,
      });
      const cbor = completed.toCBOR();
      assertTransactionLimits(lucidService.LucidImporter.CML, cbor, await checkLedgerParameters(context));
      return cbor;
    });
  }

  async function submitSignedTransaction(body: SubmitSignedTransactionApiRequestBody): Promise<LocalSubmitSignedTransactionResponse> {
    const submitId = ++transferBuildCounter;
    const scope = `[submit:${submitId}]`;
    const submitStartedAt = startTimer();
    const signedTxCbor = parseRequiredString(body.signed_tx_cbor, 'signed_tx_cbor');
    const description =
      typeof body.description === 'string' && body.description.trim()
        ? body.description.trim()
        : 'Cardano signed transaction';

    if (!/^[0-9a-f]+$/i.test(signedTxCbor) || signedTxCbor.length % 2 !== 0) {
      throw new Error('Invalid argument: "signed_tx_cbor" must be even-length hex CBOR');
    }

    logger.log(`${scope} submitting ${description}; signedTxLength=${signedTxCbor.length}`);
    const context = await timed(logger, scope, 'get runtime context', getContext);
    const current = await checkLedgerParameters(context);
    assertTransactionLimits(context.lucidService.LucidImporter.CML, signedTxCbor, current);
    const txHash = await timed(logger, scope, 'submit signed transaction via Ogmios', () =>
      submitSignedTxCbor(
        context.ogmiosEndpoint,
        signedTxCbor,
        context.kupmiosHeaders?.ogmiosHeader,
        config.fetchImpl ?? fetch,
      ),
    );
    logger.log(`${scope} submitted signed Cardano transaction ${txHash} in ${elapsedMs(submitStartedAt)}`);
    return { txHash };
  }

  async function getGovernance() {
    const { lucid, deployment, cardanoNetwork } = await getContext();
    const { datum, registry, reference, host } = await readMintLockState(lucid, deployment);
    const mode = datum.control.shutdown;
    const pending = typeof mode === 'object' && 'MintUnlockPending' in mode ? mode.MintUnlockPending : null;
    return {
      network: cardanoNetwork,
      bridge: deployment.migration.registryUnit,
      signers: registry.signers,
      quorum: registry.quorum,
      registryRef: utxoRef(reference),
      hostRef: utxoRef(host),
      state: typeof mode === 'string' ? mode : pending ? 'MintUnlockPending' : 'ShuttingDown',
      ready: registry.ready,
      delayMs: Number(registry.delay),
      unlockAt: pending ? Number(pending.ready_at) : null,
      unlockValid:
        !!pending &&
        pending.registry_nonce === registry.nonce &&
        pending.emergency_epoch === registry.epoch &&
        (registry.mask & 1n) === 0n,
    };
  }

  async function buildGovernanceTransaction(action: MintLockAction, feeAddress: string, signers: string[]) {
    return transferBuildQueue.runExclusive(async () => {
      const context = await getContext();
      const { lucid, deployment } = context;
      const { validFromTime, validToTime } = await computeTxValidityWindow(context);
      const built = await buildWalletMintLock(lucid, deployment, deployment.migration.governanceAuthority, action, feeAddress, signers, {
        validFrom: validFromTime, validTo: validToTime,
      });
      const current = await checkLedgerParameters(context);
      assertTransactionLimits(context.lucidService.LucidImporter.CML, built.cbor, current);
      return built;
    });
  }

  return {
    channelEnds: async () => (await transferState()).channelEnds(),
    orderedChannelCommitments: async (channel: string, port: string) => (await transferState()).orderedChannelCommitments(channel, port),
    isIntentFunded: async (ref: IntentReference) => Boolean(await (await transferState()).findIntent(ref)),
    isVoucherRegistered: async (fullDenom: string) => {
      validateRegistrationTrace(fullDenom);
      return traceRegistryClient.isVoucherRegistered(fullDenom);
    },
    buildVoucherRegistration,
    buildIntentCancellation,
    getGovernance,
    buildGovernanceTransaction,
    buildUnsignedTransfer,
    submitSignedTransaction,
  };
}

export type {
	BuilderRuntimeConfig,
	KupmiosAuthHeaders,
	LocalSubmitSignedTransactionResponse,
	LocalUnsignedTransferResponse,
	SubmitSignedTransactionApiRequestBody,
	TransferApiRequestBody
};
