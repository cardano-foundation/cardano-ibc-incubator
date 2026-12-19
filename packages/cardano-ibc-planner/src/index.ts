export type ResolvedCardanoAssetTrace = {
  path: string;
  baseDenom: string;
  fullDenom: string;
};

export type TransferPlanRequest = {
  fromChainId: string;
  toChainId: string;
  tokenDenom: string;
  expectedChainPath?: string[];
};

export type TransferRouteAvailabilityRequest = {
  fromChainId: string;
  toChainId: string;
  signal?: AbortSignal;
};

export type TransferRouteAvailabilityResponse = {
  status: 'available' | 'unavailable' | 'unknown';
  chains: string[];
  routes: string[];
  channelPair?: {
    source: { portId: string; channelId: string };
    destination: { portId: string; channelId: string };
  };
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
  mode: 'same-chain' | 'native-forward' | 'unwind' | 'unwind-then-forward' | null;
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
  cardanoRestEndpoint?: string;
  /** A standalone reader provides channel ends without Gateway's legacy fallback. */
  cardanoChannelEndsUrl?: string;
  counterpartyChainId: string;
  counterpartyRestEndpoint: string;
  routeDiscoveryTimeoutMs?: number;
  preferredChannels?: PreferredChannel[];
  resolveCardanoAssetDenomTrace?: (
    assetId: string,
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
const QUERY_ALL_CHANNELS_URL =
  `${QUERY_CHANNELS_PREFIX_URL}?pagination.count_total=true&pagination.limit=10000`;
const QUERY_CARDANO_CHANNELS_URL =
  '/api/cardano/channel-ends?key=&offset=0&limit=10000&countTotal=true&reverse=false';
const QUERY_LEGACY_CARDANO_CHANNELS_URL =
  '/api/channels?key=&offset=0&limit=10000&countTotal=true&reverse=false';
export const DEFAULT_ROUTE_DISCOVERY_TIMEOUT_MS = 10_000;

type QueryChannelResponse = {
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
    client_state?: {
      chain_id?: string;
    };
  };
};

type CounterpartyChannelResponse = {
  state: string | number;
  counterparty: {
    channel_id: string;
    port_id: string;
  };
};

type DirectChannelPair = {
  cardanoPort: string;
  cardanoChannel: string;
  counterpartyPort: string;
  counterpartyChannel: string;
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

      if (!resolvedConfig.cardanoChannelEndsUrl && !resolvedConfig.cardanoRestEndpoint?.trim()) {
        return {
          status: 'unknown',
          chains,
          routes: [],
          failureCode: 'discovery-failed',
          failureMessage:
            'A Cardano channel endpoint is required to verify both ends of the IBC channel pair.',
        };
      }

      try {
        const directPair = await withRouteDiscoveryTimeout(
          (signal) => fetchDirectChannelPair(resolvedConfig, signal),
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

        const sourceChannel = isCardanoToCounterparty
          ? {
              portId: directPair.cardanoPort,
              channelId: directPair.cardanoChannel,
            }
          : {
              portId: directPair.counterpartyPort,
              channelId: directPair.counterpartyChannel,
            };
        const destinationChannel = isCardanoToCounterparty
          ? {
              portId: directPair.counterpartyPort,
              channelId: directPair.counterpartyChannel,
            }
          : {
              portId: directPair.cardanoPort,
              channelId: directPair.cardanoChannel,
            };

        return {
          status: 'available',
          chains,
          routes: [`${sourceChannel.portId}/${sourceChannel.channelId}`],
          channelPair: {
            source: sourceChannel,
            destination: destinationChannel,
          },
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
      const tokenDenom = request.tokenDenom.trim();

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

      const directPair = await withRouteDiscoveryTimeout(
        (signal) => fetchDirectChannelPair(resolvedConfig, signal),
        resolvedConfig.routeDiscoveryTimeoutMs,
      );
      if (isCardanoToCounterparty) {
        if (!directPair) {
          return noDirectRoute(fromChainId, toChainId, request.expectedChainPath);
        }
        return {
          foundRoute: true,
          mode: 'native-forward',
          chains: [fromChainId, toChainId],
          routes: [`transfer/${directPair.cardanoChannel}`],
          tokenTrace: {
            kind: 'native',
            path: '',
            baseDenom: tokenDenom,
            fullDenom: tokenDenom,
          },
        };
      }

      if (isCounterpartyToCardano) {
        if (!directPair) {
          return noDirectRoute(fromChainId, toChainId, request.expectedChainPath);
        }
        return {
          foundRoute: true,
          mode: 'native-forward',
          chains: [fromChainId, toChainId],
          routes: [`transfer/${directPair.counterpartyChannel}`],
          tokenTrace: {
            kind: tokenDenom.startsWith('ibc/') ? 'ibc_voucher' : 'native',
            path: '',
            baseDenom: tokenDenom,
            fullDenom: tokenDenom,
          },
        };
      }

      return noDirectRoute(fromChainId, toChainId, request.expectedChainPath);
    },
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

async function fetchDirectChannelPair(
  config: PlannerConfig,
  signal?: AbortSignal,
): Promise<DirectChannelPair | null> {
  if (config.cardanoChannelEndsUrl || config.cardanoRestEndpoint?.trim()) {
    const channels = await fetchOpenCardanoChannels(config, signal);
    const candidates = [...channels].sort((a, b) =>
      compareChannelId(b.channel_id, a.channel_id),
    );
    let firstQueryError: unknown;
    for (const candidate of candidates) {
      throwIfAborted(signal);
      try {
        if (await isMatchingOpenCounterpartyChannel(config, candidate, signal)) {
          return {
            cardanoPort: candidate.port_id,
            cardanoChannel: candidate.channel_id,
            counterpartyPort: candidate.counterparty.port_id,
            counterpartyChannel: candidate.counterparty.channel_id,
          };
        }
      } catch (error) {
        throwIfAborted(signal);
        firstQueryError ??= error;
      }
    }
    if (firstQueryError) {
      throw firstQueryError;
    }
    return null;
  }

  const channels = await fetchOpenCounterpartyChannels(config, signal);
  const selected = selectLatestChannel(channels);
  return selected
    ? {
        cardanoPort: selected.counterparty.port_id,
        cardanoChannel: selected.counterparty.channel_id,
        counterpartyPort: selected.port_id,
        counterpartyChannel: selected.channel_id,
      }
    : null;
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
  if (config.cardanoChannelEndsUrl) {
    const url = config.cardanoChannelEndsUrl;
    const data = await fetchJson<{ channels?: unknown }>(url, config.fetchImpl, signal);
    return parseChannelList(data.channels, url).filter(isOpenTransferChannel);
  }
  const restEndpoint = normalizeRestEndpoint(config.cardanoRestEndpoint!);
  let url = `${restEndpoint}${QUERY_CARDANO_CHANNELS_URL}`;
  let data: { channels?: unknown };
  try {
    data = await fetchJson<{ channels?: unknown }>(
      url,
      config.fetchImpl,
      signal,
    );
  } catch (error) {
    throwIfAborted(signal);
    if (!(error instanceof RouteDiscoveryHttpError) || error.status !== 404) {
      throw error;
    }

    url = `${restEndpoint}${QUERY_LEGACY_CARDANO_CHANNELS_URL}`;
    data = await fetchJson<{ channels?: unknown }>(
      url,
      config.fetchImpl,
      signal,
    );
  }
  return parseChannelList(data.channels, url).filter(isOpenTransferChannel);
}

async function isMatchingOpenCounterpartyChannel(
  config: PlannerConfig,
  cardanoChannel: QueryChannelResponse,
  signal?: AbortSignal,
): Promise<boolean> {
  const restEndpoint = normalizeRestEndpoint(config.counterpartyRestEndpoint);
  const channelId = encodeURIComponent(cardanoChannel.counterparty.channel_id);
  const portId = encodeURIComponent(cardanoChannel.counterparty.port_id);
  const url = `${restEndpoint}${QUERY_CHANNELS_PREFIX_URL}/${channelId}/ports/${portId}`;
  let data: { channel?: unknown };
  try {
    data = await fetchJson<{ channel?: unknown }>(
      url,
      config.fetchImpl,
      signal,
    );
  } catch (error) {
    throwIfAborted(signal);
    if (error instanceof RouteDiscoveryHttpError && error.status === 404) {
      return false;
    }
    throw error;
  }
  const channel = parseCounterpartyChannel(data.channel, url);
  return Boolean(
    isOpenChannelState(channel.state) &&
      channel.counterparty.channel_id === cardanoChannel.channel_id &&
      channel.counterparty.port_id === cardanoChannel.port_id,
  );
}

async function fetchOpenCounterpartyChannels(
  config: PlannerConfig,
  signal?: AbortSignal,
): Promise<QueryChannelResponse[]> {
  const channels: QueryChannelResponse[] = [];
  let firstQueryError: unknown;
  let nextKey: string | undefined;

  do {
    throwIfAborted(signal);
    const url = nextKey
      ? `${config.counterpartyRestEndpoint}${QUERY_ALL_CHANNELS_URL}&pagination.key=${encodeURIComponent(nextKey)}`
      : `${config.counterpartyRestEndpoint}${QUERY_ALL_CHANNELS_URL}`;
    const data: {
      channels?: unknown;
      pagination?: { next_key?: string };
    } = await fetchJson<{
      channels?: unknown;
      pagination?: { next_key?: string };
    }>(url, config.fetchImpl, signal);

    for (const channel of parseChannelList(data.channels, url)) {
      throwIfAborted(signal);
      if (!isOpenTransferChannel(channel)) {
        continue;
      }
      try {
        const clientState = await fetchClientStateFromChannel(
          config.counterpartyRestEndpoint,
          channel.channel_id,
          channel.port_id,
          config.fetchImpl,
          signal,
        );
        const clientChainId =
          clientState?.identified_client_state?.client_state?.chain_id;
        if (!clientChainId) {
          throw new RouteDiscoveryResponseError(
            `${config.counterpartyRestEndpoint}${QUERY_CHANNELS_PREFIX_URL}/${channel.channel_id}/ports/${channel.port_id}/client_state`,
            'identified client chain_id is required.',
          );
        }
        if (clientChainId === config.cardanoChainId) {
          channels.push(channel);
        }
      } catch (error) {
        throwIfAborted(signal);
        firstQueryError ??= error;
      }
    }

    nextKey = data.pagination?.next_key;
  } while (nextKey);

  if (channels.length === 0 && firstQueryError) {
    throw firstQueryError;
  }

  return channels;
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

async function fetchClientStateFromChannel(
  restUrl: string,
  channelId: string,
  portId: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<QueryClientStateResponse> {
  return fetchJson<QueryClientStateResponse>(
    `${restUrl}${QUERY_CHANNELS_PREFIX_URL}/${channelId}/ports/${portId}/client_state`,
    fetchImpl,
    signal,
  );
}

function selectLatestChannel(
  channels: QueryChannelResponse[],
): QueryChannelResponse | undefined {
  return channels.reduce<QueryChannelResponse | undefined>((selected, channel) => {
    if (!selected) return channel;
    return compareChannelId(channel.channel_id, selected.channel_id) > 0
      ? channel
      : selected;
  }, undefined);
}

function compareChannelId(a: string, b: string): number {
  const aSequence = parseChannelSequence(a);
  const bSequence = parseChannelSequence(b);
  if (aSequence !== undefined && bSequence !== undefined) {
    return aSequence === bSequence ? 0 : aSequence > bSequence ? 1 : -1;
  }
  return a.localeCompare(b);
}

function parseChannelSequence(channelId: string): bigint | undefined {
  const match = /^channel-(\d+)$/.exec(channelId);
  return match ? BigInt(match[1]) : undefined;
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
