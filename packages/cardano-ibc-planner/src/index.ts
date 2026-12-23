export type ResolvedCardanoAssetTrace = {
  path: string;
  baseDenom: string;
  fullDenom: string;
};

export type TransferPlanRequest = {
  fromChainId: string;
  toChainId: string;
  tokenDenom: string;
  /** Explicitly escrow a Cardano voucher on another source port/channel instead of redeeming it. */
  wrapVoucherVia?: string;
  expectedChainPath?: string[];
};

export type TransferRouteAvailabilityRequest = {
  fromChainId: string;
  toChainId: string;
  signal?: AbortSignal;
};

export type TransferChannelEnd = {
  chainId: string;
  deploymentId?: string;
  connectionId: string;
  clientId: string;
  portId: string;
  channelId: string;
};

export type TransferChannelPair = {
  source: TransferChannelEnd;
  destination: TransferChannelEnd;
};

export type TransferRouteAvailabilityResponse = {
  status: 'available' | 'unavailable' | 'unknown';
  chains: string[];
  routes: string[];
  channelPair?: TransferChannelPair;
  failureCode?:
    | 'invalid-request'
    | 'unsupported-route'
    | 'no-open-channel'
    | 'discovery-timeout'
    | 'discovery-failed'
    | 'discovery-aborted';
  failureMessage?: string;
};

export type MissingTransferRouteHop = {
  fromChainId: string;
  toChainId: string;
  reason:
    | 'no-outbound-channel'
    | 'no-channel-to-destination'
    | 'blocked-by-visited-chain';
  availableDestChainIds: string[];
};

export type TransferRouteDiagnostics = {
  expectedChainPath: string[];
  missingHops: MissingTransferRouteHop[];
};

export type TransferPlanResponse = {
  foundRoute: boolean;
  channelPair?: TransferChannelPair;
  mode: 'same-chain' | 'native-forward' | 'wrap' | 'unwind' | 'unwind-then-forward' | null;
  chains: string[];
  routes: string[];
  tokenTrace: {
    kind: 'native' | 'ibc_voucher';
    path: string;
    baseDenom: string;
    fullDenom: string;
  } | null;
  failureCode?:
    | 'invalid-request'
    | 'missing-unwind-hop'
    | 'ambiguous-unwind-hop'
    | 'no-forward-route'
    | 'ambiguous-forward-route'
    | 'ambiguous-forward-hop'
    | 'channels-not-loaded'
    | 'source-chain-unavailable'
    | 'destination-chain-unavailable'
    | 'no-outbound-channels'
    | 'no-route-found';
  failureMessage?: string;
  routeDiagnostics?: TransferRouteDiagnostics;
};

export type TransferPlannerClientConfig = {
  cardanoChainId: string;
  /** Pin the expected deployment when reading channels from a separate Gateway. */
  cardanoDeploymentId?: string;
  cardanoRestEndpoint?: string;
  /** The Gateway can read its own channel ends without an HTTP request. */
  readCardanoChannels?: () => Promise<unknown[]>;
  /** Standalone channel reader backed by the local bridge manifest. */
  cardanoChannelEndsUrl?: string;
  counterpartyChainId: string;
  counterpartyRestEndpoint: string;
  routeDiscoveryTimeoutMs?: number;
  preferredChannels?: PreferredChannel[];
  /** Required for Cardano assets other than lovelace. Return null only for a confirmed native asset. */
  resolveCardanoAssetDenomTrace?: (
    assetId: string,
    signal?: AbortSignal,
  ) => Promise<ResolvedCardanoAssetTrace | null>;
  fetchImpl?: typeof fetch;
};

export type PreferredChannel = {
  fromChainId: string;
  toChainId: string;
  srcPort: string;
  srcChannel: string;
};

export type TransferPlannerClient = {
  checkTransferRouteAvailability: (
    request: TransferRouteAvailabilityRequest,
  ) => Promise<TransferRouteAvailabilityResponse>;
  planTransferRoute: (
    request: TransferPlanRequest,
  ) => Promise<TransferPlanResponse>;
};

const QUERY_CHANNELS_PREFIX_URL = '/ibc/core/channel/v1/channels';
const QUERY_CARDANO_CHANNELS_URL =
  '/api/cardano/channel-ends?key=&offset=0&limit=10000&countTotal=true&reverse=false';
export const DEFAULT_ROUTE_DISCOVERY_TIMEOUT_MS = 10_000;

type QueryChannelResponse = {
  connection_hops: unknown;
  route: unknown;
  channel_id: string;
  port_id: string;
  state: string | number;
  counterparty: {
    channel_id: string;
    port_id: string;
  };
};

type QueryClientStateResponse = {
  identified_client_state?: {
    client_id?: string;
    client_state?: {
      chain_id?: string;
      host_state_nft_policy_id?: string;
      host_state_nft_token_name?: string;
    };
  };
};

type CounterpartyChannelResponse = {
  connection_hops: unknown;
  state: string | number;
  counterparty: {
    channel_id: string;
    port_id: string;
  };
};

type PlannerConfig = Omit<
  TransferPlannerClientConfig,
  'fetchImpl' | 'routeDiscoveryTimeoutMs'
> & {
  fetchImpl: typeof fetch;
  routeDiscoveryTimeoutMs: number;
};

export class RouteDiscoveryTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    const duration =
      timeoutMs % 1000 === 0
        ? `${timeoutMs / 1000} seconds`
        : `${timeoutMs} milliseconds`;
    super(`IBC route discovery timed out after ${duration}.`);
    this.name = 'RouteDiscoveryTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

class RouteDiscoveryHttpError extends Error {
  readonly status: number;

  constructor(url: string, response: Response) {
    super(
      `Request failed for ${url}: ${response.status} ${response.statusText}`,
    );
    this.name = 'RouteDiscoveryHttpError';
    this.status = response.status;
  }
}

class RouteDiscoveryResponseError extends Error {
  constructor(url: string, detail: string) {
    super(`Invalid route discovery response from ${url}: ${detail}`);
    this.name = 'RouteDiscoveryResponseError';
  }
}

function normalizeRouteDiscoveryTimeoutMs(timeoutMs?: number): number {
  return typeof timeoutMs === 'number' &&
    Number.isFinite(timeoutMs) &&
    timeoutMs > 0
    ? timeoutMs
    : DEFAULT_ROUTE_DISCOVERY_TIMEOUT_MS;
}

async function withRouteDiscoveryTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let removeExternalAbortListener: (() => void) | undefined;
  const timeoutError = new RouteDiscoveryTimeoutError(timeoutMs);
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      controller.abort(timeoutError);
      reject(timeoutError);
    }, timeoutMs);
  });
  const operations: Promise<T | never>[] = [
    Promise.resolve().then(() => operation(controller.signal)),
    timeout,
  ];

  if (externalSignal) {
    operations.push(
      new Promise<never>((_, reject) => {
        const abort = () => {
          const abortError = new Error('IBC route discovery was cancelled.');
          abortError.name = 'RouteDiscoveryAbortedError';
          controller.abort(abortError);
          reject(abortError);
        };

        if (externalSignal.aborted) {
          abort();
          return;
        }

        externalSignal.addEventListener('abort', abort, { once: true });
        removeExternalAbortListener = () =>
          externalSignal.removeEventListener('abort', abort);
      }),
    );
  }

  try {
    return await Promise.race(operations);
  } finally {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
    removeExternalAbortListener?.();
  }
}

function resolvePlannerConfig(config: TransferPlannerClientConfig): PlannerConfig {
  return {
    ...config,
    counterpartyChainId: config.counterpartyChainId.trim(),
    fetchImpl: config.fetchImpl || fetch,
    routeDiscoveryTimeoutMs: normalizeRouteDiscoveryTimeoutMs(
      config.routeDiscoveryTimeoutMs,
    ),
  };
}

export function createTransferPlannerClient(
  config: TransferPlannerClientConfig,
): TransferPlannerClient {
  const resolvedConfig = resolvePlannerConfig(config);

  return {
    async checkTransferRouteAvailability(request) {
      const fromChainId = request.fromChainId.trim();
      const toChainId = request.toChainId.trim();
      const chains = [fromChainId, toChainId].filter(Boolean);

      if (!fromChainId || !toChainId) {
        return {
          status: 'unknown',
          chains,
          routes: [],
          failureCode: 'invalid-request',
          failureMessage: 'fromChainId and toChainId are required.',
        };
      }

      if (fromChainId === toChainId) {
        return {
          status: 'available',
          chains: [fromChainId],
          routes: [],
        };
      }

      const isCardanoToCounterparty =
        fromChainId === resolvedConfig.cardanoChainId &&
        toChainId === resolvedConfig.counterpartyChainId;
      const isCounterpartyToCardano =
        fromChainId === resolvedConfig.counterpartyChainId &&
        toChainId === resolvedConfig.cardanoChainId;

      if (!isCardanoToCounterparty && !isCounterpartyToCardano) {
        return {
          status: 'unavailable',
          chains,
          routes: [],
          failureCode: 'unsupported-route',
          failureMessage: `No configured direct transfer route exists from ${fromChainId} to ${toChainId}.`,
        };
      }

      try {
        const [directPair] = await withRouteDiscoveryTimeout(
          (signal) => fetchDirectChannelPairs(resolvedConfig, isCardanoToCounterparty, signal, 'any'),
          resolvedConfig.routeDiscoveryTimeoutMs,
          request.signal,
        );
        if (!directPair) {
          return {
            status: 'unavailable',
            chains,
            routes: [],
            failureCode: 'no-open-channel',
            failureMessage: `No mutually open IBC transfer channel pair exists from ${fromChainId} to ${toChainId}.`,
          };
        }

        return {
          status: 'available',
          chains,
          routes: [`${directPair.source.portId}/${directPair.source.channelId}`],
          channelPair: directPair,
        };
      } catch (error) {
        const failureCode =
          error instanceof RouteDiscoveryTimeoutError
            ? 'discovery-timeout'
            : error instanceof Error &&
              error.name === 'RouteDiscoveryAbortedError'
            ? 'discovery-aborted'
            : 'discovery-failed';
        const detail =
          error instanceof Error && error.message.trim()
            ? error.message
            : 'The route discovery endpoints did not return a usable response.';
        return {
          status: 'unknown',
          chains,
          routes: [],
          failureCode,
          failureMessage:
            failureCode === 'discovery-timeout' ||
            failureCode === 'discovery-aborted'
              ? detail
              : `Unable to verify IBC route availability. ${detail}`,
        };
      }
    },

    async planTransferRoute(request) {
      const fromChainId = request.fromChainId.trim();
      const toChainId = request.toChainId.trim();
      const asset = request.tokenDenom.trim();
      const tokenDenom = fromChainId === resolvedConfig.cardanoChainId && /^[0-9a-f]{56,120}$/i.test(asset)
        ? asset.toLowerCase()
        : asset;

      if (!fromChainId || !toChainId || !tokenDenom) {
        return {
          foundRoute: false,
          mode: null,
          chains: [],
          routes: [],
          tokenTrace: null,
          failureCode: 'invalid-request',
          failureMessage: 'fromChainId, toChainId, and tokenDenom are required.',
        };
      }

      if (fromChainId === toChainId) {
        if (request.wrapVoucherVia !== undefined) {
          return {
            foundRoute: false,
            mode: null,
            chains: [fromChainId],
            routes: [],
            tokenTrace: null,
            failureCode: 'invalid-request',
            failureMessage: 'Wrapping requires a cross-chain transfer.',
          };
        }
        return {
          foundRoute: true,
          mode: 'same-chain',
          chains: [fromChainId],
          routes: [],
          tokenTrace: {
            kind: 'native',
            path: '',
            baseDenom: tokenDenom,
            fullDenom: tokenDenom,
          },
        };
      }

      const isCardanoToCounterparty =
        fromChainId === resolvedConfig.cardanoChainId &&
        toChainId === resolvedConfig.counterpartyChainId;
      const isCounterpartyToCardano =
        fromChainId === resolvedConfig.counterpartyChainId &&
        toChainId === resolvedConfig.cardanoChainId;

      if (!isCardanoToCounterparty && !isCounterpartyToCardano) {
        return noDirectRoute(fromChainId, toChainId, request.expectedChainPath);
      }

      return withRouteDiscoveryTimeout(
        (signal) => planDirectTransfer(
          resolvedConfig,
          { ...request, fromChainId, toChainId, tokenDenom },
          isCardanoToCounterparty,
          signal,
        ),
        resolvedConfig.routeDiscoveryTimeoutMs,
      );
    },
  };
}

type TokenTrace = NonNullable<TransferPlanResponse['tokenTrace']>;

async function resolveTokenTrace(
  config: PlannerConfig,
  denom: string,
  fromCardano: boolean,
  signal: AbortSignal,
): Promise<TokenTrace> {
  if (fromCardano && denom !== 'lovelace') {
    if (!config.resolveCardanoAssetDenomTrace) {
      throw new Error('A trace resolver is required for Cardano assets other than lovelace.');
    }
    const trace = await config.resolveCardanoAssetDenomTrace(denom, signal);
    throwIfAborted(signal);
    if (trace !== null) {
      const { path, baseDenom, fullDenom } = trace;
      if (
        !baseDenom?.trim() ||
        !/^[^/\s]+\/channel-\d+(?:\/[^/\s]+\/channel-\d+)*$/.test(path) ||
        fullDenom !== `${path}/${baseDenom}`
      ) {
        throw new Error('Invalid Cardano voucher trace.');
      }
      return { kind: 'ibc_voucher', path, baseDenom, fullDenom };
    }
    if (denom.includes('/')) throw new Error('Expected a Cardano asset ID.');
  }
  return {
    kind: !fromCardano && denom.startsWith('ibc/') ? 'ibc_voucher' : 'native',
    path: '',
    baseDenom: denom,
    fullDenom: denom,
  };
}

async function planDirectTransfer(
  config: PlannerConfig,
  request: TransferPlanRequest,
  fromCardano: boolean,
  signal: AbortSignal,
): Promise<TransferPlanResponse> {
  const { fromChainId, toChainId, tokenDenom, wrapVoucherVia } = request;
  const tokenTrace = await resolveTokenTrace(config, tokenDenom, fromCardano, signal);
  const chains = [fromChainId, toChainId];
  function failure(
    failureCode: NonNullable<TransferPlanResponse['failureCode']>,
    failureMessage: string,
  ): TransferPlanResponse {
    return { foundRoute: false, mode: null, chains, routes: [], tokenTrace, failureCode, failureMessage };
  }

  // Only the outermost hop identifies the local channel that burns this voucher.
  const unwind = tokenTrace.path.split('/', 2).join('/');
  let mode: TransferPlanResponse['mode'];
  let sources: Set<string>;
  if (wrapVoucherVia !== undefined) {
    if (!unwind || wrapVoucherVia === unwind || !/^transfer\/channel-\d+$/.test(wrapVoucherVia)) {
      return failure('invalid-request', 'Wrapping requires a Cardano voucher and a different transfer channel.');
    }
    mode = 'wrap';
    sources = new Set([wrapVoucherVia]);
  } else if (unwind) {
    mode = 'unwind';
    sources = new Set([unwind]);
  } else {
    mode = 'native-forward';
    sources = new Set(
      (config.preferredChannels ?? [])
        .filter((channel) => channel.fromChainId === fromChainId && channel.toChainId === toChainId)
        .map((channel) => `${channel.srcPort}/${channel.srcChannel}`),
    );
  }

  const pairs = await fetchDirectChannelPairs(config, fromCardano, signal, sources);
  if (!pairs.length) {
    if (mode === 'unwind') {
      return failure('missing-unwind-hop', `Cannot redeem ${tokenTrace.fullDenom} through ${unwind} on ${fromChainId}.`);
    }
    if (sources.size) {
      return failure('no-forward-route', `No requested transfer channel connects ${fromChainId} to ${toChainId}.`);
    }
    return noDirectRoute(fromChainId, toChainId, request.expectedChainPath);
  }
  if (pairs.length > 1) {
    return failure(
      mode === 'unwind' ? 'ambiguous-unwind-hop' : 'ambiguous-forward-hop',
      `Multiple verified transfer channels match the request from ${fromChainId} to ${toChainId}.`,
    );
  }

  const [channelPair] = pairs;
  return {
    foundRoute: true,
    mode,
    chains,
    routes: [`${channelPair.source.portId}/${channelPair.source.channelId}`],
    channelPair,
    tokenTrace,
  };
}

function noDirectRoute(
  fromChainId: string,
  toChainId: string,
  expectedChainPath?: string[],
): TransferPlanResponse {
  return {
    foundRoute: false,
    mode: null,
    chains: [fromChainId, toChainId],
    routes: [],
    tokenTrace: null,
    failureCode: 'no-route-found',
    failureMessage: `No direct transfer route exists from ${fromChainId} to ${toChainId}.`,
    routeDiagnostics: {
      expectedChainPath: expectedChainPath || [fromChainId, toChainId],
      missingHops: [
        {
          fromChainId,
          toChainId,
          reason: 'no-channel-to-destination',
          availableDestChainIds: [],
        },
      ],
    },
  };
}

async function fetchDirectChannelPairs(
  config: PlannerConfig,
  fromCardano: boolean,
  signal: AbortSignal,
  sources: 'any' | ReadonlySet<string>,
): Promise<TransferChannelPair[]> {
  const channels = await fetchOpenCardanoChannels(config, signal);
  const pairs: TransferChannelPair[] = [];
  let firstQueryError: unknown;
  for (const candidate of channels) {
    throwIfAborted(signal);
    const source = fromCardano ? candidate : candidate.counterparty;
    if (sources !== 'any' && sources.size && !sources.has(`${source.port_id}/${source.channel_id}`)) {
      continue;
    }
    try {
      const pair = await verifyChannelPair(config, candidate, signal);
      if (!pair) continue;
      pairs.push(fromCardano ? pair : { source: pair.destination, destination: pair.source });
      // Preflight only asks whether a pair exists. Planning must establish uniqueness.
      if (sources === 'any' || pairs.length === 2) break;
    } catch (error) {
      throwIfAborted(signal);
      firstQueryError ??= error;
    }
  }
  if (!pairs.length && firstQueryError) throw firstQueryError;
  return pairs;
}

function normalizeRestEndpoint(endpoint: string): string {
  const trimmed = endpoint.trim();
  let end = trimmed.length;
  while (end > 0 && trimmed[end - 1] === '/') {
    end -= 1;
  }
  return trimmed.slice(0, end);
}

async function fetchOpenCardanoChannels(
  config: PlannerConfig,
  signal?: AbortSignal,
): Promise<QueryChannelResponse[]> {
  throwIfAborted(signal);
  if (config.readCardanoChannels) {
    const channels = await config.readCardanoChannels();
    return parseChannelList(channels, 'Cardano').filter(isOpenTransferChannel);
  }
  const url = config.cardanoChannelEndsUrl || (config.cardanoRestEndpoint?.trim() &&
    normalizeRestEndpoint(config.cardanoRestEndpoint) + QUERY_CARDANO_CHANNELS_URL);
  if (!url) {
    throw new Error('A Cardano channel endpoint is required to verify both ends of the IBC channel pair.');
  }
  const data = await fetchJson<{ channels?: unknown }>(url, config.fetchImpl, signal);
  return parseChannelList(data.channels, url).filter(isOpenTransferChannel);
}

function connectionHop(hops: unknown, url: string): string {
  if (!Array.isArray(hops) || hops.length !== 1 || typeof hops[0] !== 'string' ||
      !/^connection-\d+$/.test(hops[0])) {
    throw new RouteDiscoveryResponseError(url, 'one connection hop is required.');
  }
  return hops[0];
}

// Cosmos REST encodes protobuf bytes as base64. Deployment IDs in the
// Cardano bridge manifest use the same HostState NFT in hexadecimal.
function nftHex(value: unknown, url: string): string {
  if (typeof value !== 'string' || !value || value.length > 44) {
    throw new RouteDiscoveryResponseError(url, 'invalid HostState NFT.');
  }
  return Array.from(atob(value), (ch) => ch.charCodeAt(0).toString(16).padStart(2, '0')).join('');
}

async function verifyChannelPair(
  config: PlannerConfig,
  candidate: QueryChannelResponse,
  signal: AbortSignal,
): Promise<TransferChannelPair | null> {
  const { route, counterparty } = candidate;
  const hop = connectionHop(candidate.connection_hops, candidate.channel_id);
  if (!isRecord(route) || typeof route.deployment_id !== 'string' || !route.deployment_id ||
      typeof route.client_id !== 'string' || !route.client_id ||
      typeof route.counterparty_chain_id !== 'string' || !route.counterparty_chain_id ||
      typeof route.counterparty_connection_id !== 'string' || !route.counterparty_connection_id ||
      typeof route.counterparty_client_id !== 'string' || !route.counterparty_client_id) {
    throw new RouteDiscoveryResponseError(candidate.channel_id, 'missing Cardano connection or client identity.');
  }
  if (route.counterparty_chain_id !== config.counterpartyChainId ||
      (config.cardanoDeploymentId && route.deployment_id !== config.cardanoDeploymentId)) {
    return null;
  }

  const restEndpoint = normalizeRestEndpoint(config.counterpartyRestEndpoint);
  const url = `${restEndpoint}${QUERY_CHANNELS_PREFIX_URL}/${counterparty.channel_id}/ports/${counterparty.port_id}`;
  let data: { channel?: unknown };
  try {
    data = await fetchJson(url, config.fetchImpl, signal);
  } catch (error) {
    throwIfAborted(signal);
    if (error instanceof RouteDiscoveryHttpError && error.status === 404) return null;
    throw error;
  }
  const channel = parseCounterpartyChannel(data.channel, url);
  if (!isOpenChannelState(channel.state) ||
      channel.counterparty.channel_id !== candidate.channel_id ||
      channel.counterparty.port_id !== candidate.port_id ||
      connectionHop(channel.connection_hops, url) !== route.counterparty_connection_id) return null;

  // ibc-go resolves the client through the channel's connection hop.
  const clientUrl = `${url}/client_state`;
  const response = await fetchJson<QueryClientStateResponse>(clientUrl, config.fetchImpl, signal);
  const client = response.identified_client_state;
  const state = client?.client_state;
  if (typeof client?.client_id !== 'string' || !client.client_id ||
      typeof state?.chain_id !== 'string' || !state.chain_id) {
    throw new RouteDiscoveryResponseError(clientUrl, 'identified client and chain_id are required.');
  }
  if (client.client_id !== route.counterparty_client_id || state.chain_id !== config.cardanoChainId) return null;
  const policy = nftHex(state.host_state_nft_policy_id, clientUrl);
  const name = nftHex(state.host_state_nft_token_name, clientUrl);
  if (policy.length !== 56 || !name || name.length > 64) {
    throw new RouteDiscoveryResponseError(clientUrl, 'invalid HostState NFT.');
  }
  if (route.deployment_id !== `${state.chain_id}:${policy}.${name}`) return null;

  return {
    source: {
      chainId: state.chain_id,
      deploymentId: route.deployment_id,
      connectionId: hop,
      clientId: route.client_id,
      portId: candidate.port_id,
      channelId: candidate.channel_id,
    },
    destination: {
      chainId: route.counterparty_chain_id,
      connectionId: route.counterparty_connection_id,
      clientId: client.client_id,
      portId: counterparty.port_id,
      channelId: counterparty.channel_id,
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseChannelList(
  value: unknown,
  url: string,
): QueryChannelResponse[] {
  if (!Array.isArray(value)) {
    throw new RouteDiscoveryResponseError(url, 'channels must be an array.');
  }

  return value.map((candidate, index) => {
    const counterparty = isRecord(candidate) ? candidate.counterparty : null;
    const state = isRecord(candidate) ? candidate.state : undefined;
    if (
      !isRecord(candidate) ||
      typeof candidate.channel_id !== 'string' ||
      typeof candidate.port_id !== 'string' ||
      (typeof state !== 'string' && typeof state !== 'number') ||
      !isRecord(counterparty) ||
      typeof counterparty.channel_id !== 'string' ||
      typeof counterparty.port_id !== 'string'
    ) {
      throw new RouteDiscoveryResponseError(
        url,
        `channels[${index}] is missing a channel id, port, state, or counterparty.`,
      );
    }

    return {
      route: candidate.route,
      connection_hops: candidate.connection_hops,
      channel_id: candidate.channel_id,
      port_id: candidate.port_id,
      state,
      counterparty: {
        channel_id: counterparty.channel_id,
        port_id: counterparty.port_id,
      },
    };
  });
}

function parseCounterpartyChannel(
  value: unknown,
  url: string,
): CounterpartyChannelResponse {
  const counterparty = isRecord(value) ? value.counterparty : null;
  const state = isRecord(value) ? value.state : undefined;
  if (
    !isRecord(value) ||
    (typeof state !== 'string' && typeof state !== 'number') ||
    !isRecord(counterparty) ||
    typeof counterparty.channel_id !== 'string' ||
    typeof counterparty.port_id !== 'string'
  ) {
    throw new RouteDiscoveryResponseError(
      url,
      'channel state and counterparty channel/port ids are required.',
    );
  }

  return {
    connection_hops: value.connection_hops,
    state,
    counterparty: {
      channel_id: counterparty.channel_id,
      port_id: counterparty.port_id,
    },
  };
}

function isOpenTransferChannel(channel: QueryChannelResponse): boolean {
  return (
    isOpenChannelState(channel.state) &&
    channel.port_id === 'transfer' &&
    channel.counterparty?.port_id === 'transfer' &&
    /^channel-\d+$/.test(channel.channel_id) &&
    /^channel-\d+$/.test(channel.counterparty.channel_id)
  );
}

function isOpenChannelState(state: string | number | undefined): boolean {
  return state === 'STATE_OPEN' || state === 'OPEN' || state === 'Open' || state === 3 || state === '3';
}

async function fetchJson<T>(
  url: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<T> {
  throwIfAborted(signal);
  const response = await fetchImpl(url, signal ? { signal } : undefined);
  throwIfAborted(signal);
  if (!response.ok) {
    throw new RouteDiscoveryHttpError(url, response);
  }
  const data = (await response.json()) as T;
  throwIfAborted(signal);
  return data;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) {
    return;
  }

  if (signal.reason instanceof Error) {
    throw signal.reason;
  }

  throw new Error('IBC route discovery was aborted.');
}
