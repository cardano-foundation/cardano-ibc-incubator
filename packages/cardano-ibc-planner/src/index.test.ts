import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createTransferPlannerClient,
  RouteDiscoveryTimeoutError,
} from './index';

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

const policy = 'ab'.repeat(28);
const deploymentId = (chain: string) => `${chain}:${policy}.aabb`;
const cardanoEnd = {
  channel_id: 'channel-8',
  port_id: 'transfer',
  state: 'STATE_OPEN',
  connection_hops: ['connection-3'],
  counterparty: { channel_id: 'channel-2', port_id: 'transfer' },
  route: {
    deployment_id: deploymentId('cardano-preprod'),
    client_id: '07-tendermint-4',
    counterparty_chain_id: 'injective-888',
    counterparty_connection_id: 'connection-7',
    counterparty_client_id: 'cardano-5',
  },
};
const cosmosEnd = {
  state: 'STATE_OPEN',
  connection_hops: ['connection-7'],
  counterparty: { channel_id: 'channel-8', port_id: 'transfer' },
};
const verifiedCardano = {
  chainId: 'cardano-preprod', deploymentId: deploymentId('cardano-preprod'),
  connectionId: 'connection-3', clientId: '07-tendermint-4', portId: 'transfer', channelId: 'channel-8',
};
const verifiedCosmos = {
  chainId: 'injective-888', connectionId: 'connection-7', clientId: 'cardano-5',
  portId: 'transfer', channelId: 'channel-2',
};

function clientState(chain = 'cardano-preprod') {
  return {
    identified_client_state: {
      client_id: 'cardano-5',
      client_state: {
        chain_id: chain,
        host_state_nft_policy_id: Buffer.from(policy, 'hex').toString('base64'),
        host_state_nft_token_name: Buffer.from('aabb', 'hex').toString('base64'),
      },
    },
  };
}

describe('route planning', () => {
  it('rejects unrelated open transfer/channel-0 pairs in both directions', async () => {
    const peer = { port_id: 'transfer', channel_id: 'channel-0' };
    const cardano = {
      ...cardanoEnd, ...peer, counterparty: peer,
      route: { ...cardanoEnd.route, counterparty_chain_id: 'chain-a' },
    };
    const chainB = { ...cosmosEnd, ...peer, counterparty: peer };
    let chainBClient = clientState('chain-c');
    const planner = createTransferPlannerClient({
      cardanoChainId: 'cardano-preprod',
      cardanoChannelEndsUrl: '/api/cardano/channel-ends',
      counterpartyChainId: 'chain-b',
      counterpartyRestEndpoint: 'https://chain-b.test',
      fetchImpl: async (url) => {
        if (url === '/api/cardano/channel-ends') return jsonResponse({ channels: [cardano] });
        if (String(url).endsWith('/client_state')) return jsonResponse(chainBClient);
        return jsonResponse({ channel: chainB });
      },
    });
    for (const request of [
      { fromChainId: 'cardano-preprod', toChainId: 'chain-b' },
      { fromChainId: 'chain-b', toChainId: 'cardano-preprod' },
    ]) {
      const result = await planner.checkTransferRouteAvailability(request);
      assert.equal(result.status, 'unavailable');
      assert.deepEqual(result.routes, []);
      const plan = await planner.planTransferRoute({ ...request, tokenDenom: 'lovelace' });
      assert.equal(plan.foundRoute, false);
      assert.deepEqual(plan.routes, []);
    }

    // A client on B that tracks the right deployment cannot override Cardano's client for A.
    chainBClient = clientState();
    const result = await planner.checkTransferRouteAvailability({
      fromChainId: 'cardano-preprod', toChainId: 'chain-b',
    });
    assert.equal(result.status, 'unavailable');
  });

  it('requires the reciprocal connection, client, chain and deployment even when channel IDs match', async () => {
    const request = { fromChainId: 'cardano-preprod', toChainId: 'injective-888' };
    const client = clientState().identified_client_state;
    const state = client.client_state;
    let channel = cosmosEnd;
    const planner = createTransferPlannerClient({
      cardanoChainId: request.fromChainId,
      readCardanoChannels: async () => [cardanoEnd],
      counterpartyChainId: request.toChainId,
      counterpartyRestEndpoint: 'http://injective.test',
      fetchImpl: async (url) => String(url).endsWith('/client_state')
        ? jsonResponse({ identified_client_state: client })
        : jsonResponse({ channel }),
    });
    const status = async () => (await planner.checkTransferRouteAvailability(request)).status;
    assert.equal(await status(), 'available');
    channel = { ...cosmosEnd, connection_hops: ['connection-8'] };
    assert.equal(await status(), 'unavailable');
    channel = cosmosEnd;
    client.client_id = 'cardano-6';
    assert.equal(await status(), 'unavailable');
    client.client_id = 'cardano-5';
    state.chain_id = 'chain-c';
    assert.equal(await status(), 'unavailable');
    state.chain_id = request.fromChainId;
    state.host_state_nft_token_name = 'AA==';
    assert.equal(await status(), 'unavailable');
    state.host_state_nft_token_name = '';
    assert.equal(await status(), 'unknown');
    await assert.rejects(planner.planTransferRoute({ ...request, tokenDenom: 'lovelace' }), /HostState NFT/);
  });

  it('skips an unverified channel and tries the next candidate', async () => {
    const channels: unknown[] = [{ ...cardanoEnd, channel_id: 'channel-10', route: undefined }];
    const planner = createTransferPlannerClient({
      cardanoChainId: 'cardano-preprod',
      cardanoChannelEndsUrl: '/api/cardano/channel-ends',
      counterpartyChainId: 'injective-888',
      counterpartyRestEndpoint: 'http://injective.test',
      fetchImpl: async (url) => {
        if (url === '/api/cardano/channel-ends') return jsonResponse({ channels });
        if (String(url).endsWith('/client_state')) return jsonResponse(clientState());
        return jsonResponse({ channel: cosmosEnd });
      },
    });
    const request = { fromChainId: 'cardano-preprod', toChainId: 'injective-888' };
    assert.equal((await planner.checkTransferRouteAvailability(request)).status, 'unknown');
    channels.push(cardanoEnd);
    assert.deepEqual((await planner.checkTransferRouteAvailability(request)).routes, ['transfer/channel-8']);
  });

  it('checks both ends with a standalone reader without falling back to Gateway', async () => {
    const calls: string[] = [];
    let available = true;
    const planner = createTransferPlannerClient({
      cardanoChainId: 'cardano-preview',
      cardanoChannelEndsUrl: '/ibc/api/cardano/channel-ends',
      counterpartyChainId: 'injective-888',
      counterpartyRestEndpoint: 'http://injective.test',
      fetchImpl: async (input) => {
        calls.push(String(input));
        if (input === '/ibc/api/cardano/channel-ends') {
          return available ? jsonResponse({ channels: [{
            ...cardanoEnd, route: { ...cardanoEnd.route, deployment_id: deploymentId('cardano-preview') },
            channel_id: 'channel-1', port_id: 'transfer', state: 'Open',
            counterparty: { channel_id: 'channel-2', port_id: 'transfer' },
          }] }) : new Response(null, { status: 404 });
        }
        if (String(input).endsWith('/client_state')) return jsonResponse(clientState('cardano-preview'));
        return jsonResponse({ channel: {
          ...cosmosEnd, counterparty: { channel_id: 'channel-1', port_id: 'transfer' },
        } });
      },
    });
    const pair = { fromChainId: 'cardano-preview', toChainId: 'injective-888' };
    assert.equal((await planner.checkTransferRouteAvailability(pair)).status, 'available');
    available = false;
    assert.equal((await planner.checkTransferRouteAvailability(pair)).status, 'unknown');
    assert.deepEqual(calls, [
      '/ibc/api/cardano/channel-ends',
      'http://injective.test/ibc/core/channel/v1/channels/channel-2/ports/transfer',
      'http://injective.test/ibc/core/channel/v1/channels/channel-2/ports/transfer/client_state',
      '/ibc/api/cardano/channel-ends',
    ]);
  });

  it('checks route availability without requiring a token denom', async () => {
    const requestedUrls: string[] = [];
    let traceResolutionCount = 0;
    const fetchImpl: typeof fetch = async (url) => {
      const requestUrl = String(url);
      requestedUrls.push(requestUrl);
      if (requestUrl.endsWith('/client_state')) return jsonResponse(clientState());
      return requestUrl.startsWith('http://cardano.test')
        ? jsonResponse({ channels: [cardanoEnd] })
        : jsonResponse({ channel: cosmosEnd });
    };
    const planner = createTransferPlannerClient({
      cardanoChainId: 'cardano-preprod',
      cardanoRestEndpoint: 'http://cardano.test',
      counterpartyChainId: 'injective-888',
      counterpartyRestEndpoint: 'http://injective.test',
      resolveCardanoAssetDenomTrace: async () => {
        traceResolutionCount += 1;
        return null;
      },
      fetchImpl,
    });

    const forward = await planner.checkTransferRouteAvailability({
      fromChainId: 'cardano-preprod',
      toChainId: 'injective-888',
    });
    const reverse = await planner.checkTransferRouteAvailability({
      fromChainId: 'injective-888',
      toChainId: 'cardano-preprod',
    });
    const sameChain = await planner.checkTransferRouteAvailability({
      fromChainId: 'cardano-preprod',
      toChainId: 'cardano-preprod',
    });

    assert.deepEqual(forward, {
      status: 'available',
      chains: ['cardano-preprod', 'injective-888'],
      routes: ['transfer/channel-8'],
      channelPair: {
        source: verifiedCardano,
        destination: verifiedCosmos,
      },
    });
    assert.deepEqual(reverse, {
      status: 'available',
      chains: ['injective-888', 'cardano-preprod'],
      routes: ['transfer/channel-2'],
      channelPair: {
        source: verifiedCosmos,
        destination: verifiedCardano,
      },
    });
    assert.equal(
      forward.routes[0],
      `${forward.channelPair?.source.portId}/${forward.channelPair?.source.channelId}`,
    );
    assert.equal(
      reverse.routes[0],
      `${reverse.channelPair?.source.portId}/${reverse.channelPair?.source.channelId}`,
    );
    assert.deepEqual(sameChain, {
      status: 'available',
      chains: ['cardano-preprod'],
      routes: [],
    });
    assert.equal(traceResolutionCount, 0);
    assert.equal(requestedUrls.length, 6);
    assert.equal(
      requestedUrls
        .filter((url) => url.startsWith('http://cardano.test'))
        .every((url) => url.includes('/api/cardano/channel-ends?')),
      true,
    );
    assert.equal(
      requestedUrls.some((url) => url.includes('/api/channels?')),
      false,
    );
  });

  it('preserves endpoint paths with long slash runs while trimming whitespace and trailing slashes', async () => {
    const path = `/proxy${'/'.repeat(100_000)}v1`;
    const cardanoEndpoint = `http://cardano.test${path}`;
    const counterpartyEndpoint = `http://injective.test${path}`;
    const requestedUrls: string[] = [];
    const planner = createTransferPlannerClient({
      cardanoChainId: 'cardano-preprod',
      cardanoRestEndpoint: ` \t${cardanoEndpoint}///\n`,
      counterpartyChainId: 'injective-888',
      counterpartyRestEndpoint: ` ${counterpartyEndpoint}\t`,
      fetchImpl: async (url) => {
        const requestUrl = String(url);
        requestedUrls.push(requestUrl);
        if (requestUrl.endsWith('/client_state')) return jsonResponse(clientState());
        return requestUrl.startsWith(cardanoEndpoint)
          ? jsonResponse({ channels: [cardanoEnd] })
          : jsonResponse({ channel: cosmosEnd });
      },
    });

    const result = await planner.checkTransferRouteAvailability({
      fromChainId: 'cardano-preprod',
      toChainId: 'injective-888',
    });

    assert.equal(result.status, 'available');
    assert.deepEqual(requestedUrls, [
      `${cardanoEndpoint}/api/cardano/channel-ends?key=&offset=0&limit=10000&countTotal=true&reverse=false`,
      `${counterpartyEndpoint}/ibc/core/channel/v1/channels/channel-2/ports/transfer`,
      `${counterpartyEndpoint}/ibc/core/channel/v1/channels/channel-2/ports/transfer/client_state`,
    ]);
  });

  it('does not fall back to a channel listing without client identities', async () => {
    const requestedUrls: string[] = [];
    const planner = createTransferPlannerClient({
      cardanoChainId: 'cardano-preprod',
      cardanoRestEndpoint: 'http://cardano.test',
      counterpartyChainId: 'injective-888',
      counterpartyRestEndpoint: 'http://injective.test',
      fetchImpl: async (url) => {
        requestedUrls.push(String(url));
        return new Response(null, { status: 404 });
      },
    });

    const result = await planner.checkTransferRouteAvailability({
      fromChainId: 'cardano-preprod',
      toChainId: 'injective-888',
    });

    assert.equal(result.status, 'unknown');
    assert.deepEqual(requestedUrls, [
      'http://cardano.test/api/cardano/channel-ends?key=&offset=0&limit=10000&countTotal=true&reverse=false',
    ]);
  });

  it('reports unavailable only after confirming there is no mutually open pair', async () => {
    const fetchImpl: typeof fetch = async (url) =>
      String(url).startsWith('http://cardano.test')
        ? jsonResponse({ channels: [cardanoEnd] })
        : jsonResponse({
            channel: {
              state: 'STATE_CLOSED',
              counterparty: {
                ...cardanoEnd,
            channel_id: 'channel-8',
                port_id: 'transfer',
              },
            },
          });
    const planner = createTransferPlannerClient({
      cardanoChainId: 'cardano-preprod',
      cardanoRestEndpoint: 'http://cardano.test',
      counterpartyChainId: 'injective-888',
      counterpartyRestEndpoint: 'http://injective.test',
      fetchImpl,
    });

    const result = await planner.checkTransferRouteAvailability({
      fromChainId: 'cardano-preprod',
      toChainId: 'injective-888',
    });

    assert.equal(result.status, 'unavailable');
    assert.equal(result.failureCode, 'no-open-channel');
    assert.deepEqual(result.routes, []);
    assert.equal(result.channelPair, undefined);
  });

  it('reports discovery failures as unknown instead of no channel', async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ message: 'rate limited' }), {
        status: 429,
        statusText: 'Too Many Requests',
        headers: { 'content-type': 'application/json' },
      });
    const planner = createTransferPlannerClient({
      cardanoChainId: 'cardano-preprod',
      cardanoRestEndpoint: 'http://cardano.test',
      counterpartyChainId: 'injective-888',
      counterpartyRestEndpoint: 'http://injective.test',
      fetchImpl,
    });

    const result = await planner.checkTransferRouteAvailability({
      fromChainId: 'cardano-preprod',
      toChainId: 'injective-888',
    });

    assert.equal(result.status, 'unknown');
    assert.equal(result.failureCode, 'discovery-failed');
    assert.match(result.failureMessage || '', /429 Too Many Requests/);
  });

  it('reports malformed successful responses as unknown', async () => {
    const planner = createTransferPlannerClient({
      cardanoChainId: 'cardano-preprod',
      cardanoRestEndpoint: 'http://cardano.test',
      counterpartyChainId: 'injective-888',
      counterpartyRestEndpoint: 'http://injective.test',
      fetchImpl: async () => jsonResponse({}),
    });

    const result = await planner.checkTransferRouteAvailability({
      fromChainId: 'cardano-preprod',
      toChainId: 'injective-888',
    });

    assert.equal(result.status, 'unknown');
    assert.equal(result.failureCode, 'discovery-failed');
    assert.match(result.failureMessage || '', /channels must be an array/);
  });

  it('reports malformed channel entries as unknown', async () => {
    const planner = createTransferPlannerClient({
      cardanoChainId: 'cardano-preprod',
      cardanoRestEndpoint: 'http://cardano.test',
      counterpartyChainId: 'injective-888',
      counterpartyRestEndpoint: 'http://injective.test',
      fetchImpl: async () => jsonResponse({ channels: [{}] }),
    });

    const result = await planner.checkTransferRouteAvailability({
      fromChainId: 'cardano-preprod',
      toChainId: 'injective-888',
    });

    assert.equal(result.status, 'unknown');
    assert.equal(result.failureCode, 'discovery-failed');
    assert.match(result.failureMessage || '', /channels\[0\]/);
  });

  it('reports malformed counterparty channel entries as unknown', async () => {
    const fetchImpl: typeof fetch = async (url) =>
      String(url).startsWith('http://cardano.test')
        ? jsonResponse({ channels: [cardanoEnd] })
        : jsonResponse({
            channel: {
              state: 'STATE_OPEN',
              counterparty: {},
            },
          });
    const planner = createTransferPlannerClient({
      cardanoChainId: 'cardano-preprod',
      cardanoRestEndpoint: 'http://cardano.test',
      counterpartyChainId: 'injective-888',
      counterpartyRestEndpoint: 'http://injective.test',
      fetchImpl,
    });

    const result = await planner.checkTransferRouteAvailability({
      fromChainId: 'cardano-preprod',
      toChainId: 'injective-888',
    });

    assert.equal(result.status, 'unknown');
    assert.equal(result.failureCode, 'discovery-failed');
    assert.match(result.failureMessage || '', /counterparty channel\/port ids/);
  });

  it('does not claim a mutually open pair without a Cardano channel endpoint', async () => {
    let fetchCount = 0;
    const planner = createTransferPlannerClient({
      cardanoChainId: 'cardano-preprod',
      counterpartyChainId: 'injective-888',
      counterpartyRestEndpoint: 'http://injective.test',
      fetchImpl: async () => {
        fetchCount += 1;
        return jsonResponse({ channels: [] });
      },
    });

    const result = await planner.checkTransferRouteAvailability({
      fromChainId: 'cardano-preprod',
      toChainId: 'injective-888',
    });

    assert.equal(result.status, 'unknown');
    assert.equal(result.failureCode, 'discovery-failed');
    assert.match(result.failureMessage || '', /Cardano channel endpoint/);
    await assert.rejects(planner.planTransferRoute({
      fromChainId: 'cardano-preprod', toChainId: 'injective-888', tokenDenom: 'lovelace',
    }), /Cardano channel endpoint/);
    assert.equal(fetchCount, 0);
  });

  it('treats a missing counterparty channel as a confirmed non-match', async () => {
    const fetchImpl: typeof fetch = async (url) =>
      String(url).startsWith('http://cardano.test')
        ? jsonResponse({ channels: [cardanoEnd] })
        : new Response(JSON.stringify({ message: 'channel not found' }), {
            status: 404,
            statusText: 'Not Found',
            headers: { 'content-type': 'application/json' },
          });
    const planner = createTransferPlannerClient({
      cardanoChainId: 'cardano-preprod',
      cardanoRestEndpoint: 'http://cardano.test',
      counterpartyChainId: 'injective-888',
      counterpartyRestEndpoint: 'http://injective.test',
      fetchImpl,
    });

    const result = await planner.checkTransferRouteAvailability({
      fromChainId: 'cardano-preprod',
      toChainId: 'injective-888',
    });

    assert.equal(result.status, 'unavailable');
    assert.equal(result.failureCode, 'no-open-channel');
  });

  it('cancels an obsolete preflight through its external signal', async () => {
    const controller = new AbortController();
    const captured: { signal?: AbortSignal } = {};
    const planner = createTransferPlannerClient({
      cardanoChainId: 'cardano-preprod',
      cardanoRestEndpoint: 'http://cardano.test',
      counterpartyChainId: 'injective-888',
      counterpartyRestEndpoint: 'http://injective.test',
      routeDiscoveryTimeoutMs: 1_000,
      fetchImpl: async (_input, init) => {
        captured.signal = init?.signal ?? undefined;
        return await new Promise<Response>(() => undefined);
      },
    });

    const pending = planner.checkTransferRouteAvailability({
      fromChainId: 'cardano-preprod',
      toChainId: 'injective-888',
      signal: controller.signal,
    });
    await Promise.resolve();
    controller.abort();
    const result = await pending;

    assert.equal(result.status, 'unknown');
    assert.equal(result.failureCode, 'discovery-aborted');
    assert.equal(captured.signal?.aborted, true);
  });

  it(
    'reports a preflight timeout as unknown and aborts the request',
    { timeout: 1_000 },
    async () => {
      const captured: { signal?: AbortSignal } = {};
      const fetchImpl: typeof fetch = async (_input, init) => {
        captured.signal = init?.signal ?? undefined;
        return await new Promise<Response>(() => undefined);
      };
      const planner = createTransferPlannerClient({
        cardanoChainId: 'cardano-preprod',
        cardanoRestEndpoint: 'http://cardano.test',
        counterpartyChainId: 'injective-888',
        counterpartyRestEndpoint: 'http://injective.test',
        routeDiscoveryTimeoutMs: 25,
        fetchImpl,
      });

      const result = await planner.checkTransferRouteAvailability({
        fromChainId: 'cardano-preprod',
        toChainId: 'injective-888',
      });

      assert.equal(result.status, 'unknown');
      assert.equal(result.failureCode, 'discovery-timeout');
      assert.equal(
        result.failureMessage,
        'IBC route discovery timed out after 25 milliseconds.',
      );
      assert.equal(captured.signal?.aborted, true);
    },
  );

  it('reports unsupported direct routes with diagnostics instead of inventing a path', async () => {
    let fetchCount = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCount += 1;
      return jsonResponse({ channels: [], pagination: {} });
    };
    const planner = createTransferPlannerClient({
      cardanoChainId: 'cardano-local',
      cardanoRestEndpoint: 'http://cardano.test',
      counterpartyChainId: 'v8-classic-1',
      counterpartyRestEndpoint: 'http://cosmos.test',
      fetchImpl,
    });

    const result = await planner.planTransferRoute({
      fromChainId: 'cardano-local',
      toChainId: 'noble-local',
      tokenDenom: 'lovelace',
      expectedChainPath: ['cardano-local', 'v8-classic-1', 'noble-local'],
    });

    assert.equal(result.foundRoute, false);
    assert.equal(result.mode, null);
    assert.deepEqual(result.routes, []);
    assert.equal(result.failureCode, 'no-route-found');
    assert.equal(
      result.failureMessage,
      'No direct transfer route exists from cardano-local to noble-local.',
    );
    assert.deepEqual(result.routeDiagnostics, {
      expectedChainPath: ['cardano-local', 'v8-classic-1', 'noble-local'],
      missingHops: [
        {
          fromChainId: 'cardano-local',
          toChainId: 'noble-local',
          reason: 'no-channel-to-destination',
          availableDestChainIds: [],
        },
      ],
    });
    assert.equal(fetchCount, 0);
  });

  it('propagates route planning outages', async () => {
    const planner = createTransferPlannerClient({
      cardanoChainId: 'cardano-local',
      cardanoRestEndpoint: 'http://cardano.test',
      counterpartyChainId: 'v8-classic-1',
      counterpartyRestEndpoint: 'http://cosmos.test',
      fetchImpl: async () =>
        new Response(null, {
          status: 503,
          statusText: 'Service Unavailable',
        }),
    });

    await assert.rejects(
      planner.planTransferRoute({
        fromChainId: 'cardano-local',
        toChainId: 'v8-classic-1',
        tokenDenom: 'lovelace',
      }),
      /503 Service Unavailable/,
    );
  });

  it('discovers configured Injective routes in both directions from Cardano channels', async () => {
    const requestedUrls: string[] = [];
    const fetchImpl: typeof fetch = async (url) => {
      const requestUrl = String(url);
      requestedUrls.push(requestUrl);
      if (requestUrl.endsWith('/client_state')) return jsonResponse(clientState());
      return requestUrl.startsWith('http://cardano.test')
        ? jsonResponse({ channels: [cardanoEnd] })
        : jsonResponse({ channel: cosmosEnd });
    };
    const planner = createTransferPlannerClient({
      cardanoChainId: 'cardano-preprod',
      cardanoRestEndpoint: 'http://cardano.test/',
      counterpartyChainId: 'injective-888',
      counterpartyRestEndpoint: 'http://injective.test',
      fetchImpl,
    });

    const cardanoToInjective = await planner.planTransferRoute({
      fromChainId: 'cardano-preprod',
      toChainId: 'injective-888',
      tokenDenom: 'lovelace',
    });
    const injectiveToCardano = await planner.planTransferRoute({
      fromChainId: 'injective-888',
      toChainId: 'cardano-preprod',
      tokenDenom: 'ibc/ABC123',
    });

    assert.deepEqual(cardanoToInjective.channelPair, { source: verifiedCardano, destination: verifiedCosmos });
    assert.deepEqual(injectiveToCardano.channelPair, { source: verifiedCosmos, destination: verifiedCardano });
    assert.equal(cardanoToInjective.foundRoute, true);
    assert.equal(cardanoToInjective.mode, 'native-forward');
    assert.deepEqual(cardanoToInjective.chains, [
      'cardano-preprod',
      'injective-888',
    ]);
    assert.deepEqual(cardanoToInjective.routes, ['transfer/channel-8']);
    assert.deepEqual(cardanoToInjective.tokenTrace, {
      kind: 'native',
      path: '',
      baseDenom: 'lovelace',
      fullDenom: 'lovelace',
    });
    assert.equal(injectiveToCardano.foundRoute, true);
    assert.equal(injectiveToCardano.mode, 'native-forward');
    assert.deepEqual(injectiveToCardano.chains, [
      'injective-888',
      'cardano-preprod',
    ]);
    assert.deepEqual(injectiveToCardano.routes, ['transfer/channel-2']);
    assert.deepEqual(injectiveToCardano.tokenTrace, {
      kind: 'ibc_voucher',
      path: '',
      baseDenom: 'ibc/ABC123',
      fullDenom: 'ibc/ABC123',
    });
    assert.deepEqual(requestedUrls, [
      'http://cardano.test/api/cardano/channel-ends?key=&offset=0&limit=10000&countTotal=true&reverse=false',
      'http://injective.test/ibc/core/channel/v1/channels/channel-2/ports/transfer',
      'http://injective.test/ibc/core/channel/v1/channels/channel-2/ports/transfer/client_state',
      'http://cardano.test/api/cardano/channel-ends?key=&offset=0&limit=10000&countTotal=true&reverse=false',
      'http://injective.test/ibc/core/channel/v1/channels/channel-2/ports/transfer',
      'http://injective.test/ibc/core/channel/v1/channels/channel-2/ports/transfer/client_state',
    ]);
  });

  it('filters channels with one bounded Gateway listing and targeted counterparty checks', async () => {
    const requestedUrls: string[] = [];
    const fetchImpl: typeof fetch = async (url) => {
      const requestUrl = String(url);
      requestedUrls.push(requestUrl);
      if (requestUrl.endsWith('/client_state')) return jsonResponse(clientState());
      if (!requestUrl.startsWith('http://cardano.test')) {
        if (requestUrl.includes('/channel-3/')) {
          return new Response(null, {
            status: 503,
            statusText: 'Service Unavailable',
          });
        }
        const matchesCardanoChannel = requestUrl.includes('/channel-2/');
        return jsonResponse({
          channel: {
            ...cosmosEnd,
            counterparty: {
              channel_id: matchesCardanoChannel ? 'channel-8' : 'channel-404',
              port_id: 'transfer',
            },
          },
        });
      }
      return jsonResponse({
        channels: [
          {
            channel_id: 'channel-100',
            port_id: 'icahost',
            state: 'STATE_OPEN',
            counterparty: {
              channel_id: 'channel-100',
              port_id: 'transfer',
            },
          },
          {
            channel_id: 'channel-99',
            port_id: 'transfer',
            state: 'STATE_OPEN',
            counterparty: {
              channel_id: 'channel-99',
              port_id: 'wasm.contract',
            },
          },
          {
            channel_id: 'channel-98',
            port_id: 'transfer',
            state: 'STATE_CLOSED',
            counterparty: {
              channel_id: 'channel-98',
              port_id: 'transfer',
            },
          },
          {
            ...cardanoEnd,
            channel_id: 'channel-9',
            counterparty: { channel_id: 'channel-3', port_id: 'transfer' },
          },
          cardanoEnd,
          {
            ...cardanoEnd,
            channel_id: 'channel-7',
            state: 3,
            counterparty: { channel_id: 'channel-1', port_id: 'transfer' },
          },
        ],
        pagination: {
          next_key: null,
          total: '6',
        },
      });
    };
    const planner = createTransferPlannerClient({
      cardanoChainId: 'cardano-preprod',
      cardanoRestEndpoint: 'http://cardano.test',
      counterpartyChainId: 'injective-888',
      counterpartyRestEndpoint: 'http://injective.test',
      fetchImpl,
    });

    const result = await planner.planTransferRoute({
      fromChainId: 'injective-888',
      toChainId: 'cardano-preprod',
      tokenDenom: 'inj',
    });

    assert.equal(result.foundRoute, true);
    assert.deepEqual(result.routes, ['transfer/channel-2']);
    assert.deepEqual(requestedUrls, [
      'http://cardano.test/api/cardano/channel-ends?key=&offset=0&limit=10000&countTotal=true&reverse=false',
      'http://injective.test/ibc/core/channel/v1/channels/channel-3/ports/transfer',
      'http://injective.test/ibc/core/channel/v1/channels/channel-2/ports/transfer',
      'http://injective.test/ibc/core/channel/v1/channels/channel-2/ports/transfer/client_state',
    ]);
  });

  it(
    'aborts and rejects route discovery after the overall timeout',
    { timeout: 1_000 },
    async () => {
      const captured: { signal?: AbortSignal } = {};
      let abortEvents = 0;
      const fetchImpl: typeof fetch = async (_input, init) => {
        captured.signal = init?.signal ?? undefined;
        captured.signal?.addEventListener(
          'abort',
          () => {
            abortEvents += 1;
          },
          { once: true },
        );
        return await new Promise<Response>(() => undefined);
      };
      const planner = createTransferPlannerClient({
        cardanoChainId: 'cardano-preprod',
        cardanoRestEndpoint: 'http://cardano.test',
        counterpartyChainId: 'injective-888',
        counterpartyRestEndpoint: 'http://injective.test',
        routeDiscoveryTimeoutMs: 25,
        fetchImpl,
      });

      await assert.rejects(
        planner.planTransferRoute({
          fromChainId: 'cardano-preprod',
          toChainId: 'injective-888',
          tokenDenom: 'lovelace',
        }),
        (error: unknown) => {
          assert.ok(error instanceof RouteDiscoveryTimeoutError);
          assert.equal(error.timeoutMs, 25);
          assert.equal(
            error.message,
            'IBC route discovery timed out after 25 milliseconds.',
          );
          return true;
        },
      );

      assert.ok(captured.signal);
      assert.equal(captured.signal.aborted, true);
      assert.equal(abortEvents, 1);
    },
  );

  it(
    'clears the deadline after route discovery finishes',
    { timeout: 1_000 },
    async () => {
      const captured: { signal?: AbortSignal } = {};
      const fetchImpl: typeof fetch = async (_input, init) => {
        captured.signal = init?.signal ?? undefined;
        return jsonResponse({ channels: [], pagination: {} });
      };
      const planner = createTransferPlannerClient({
        cardanoChainId: 'cardano-preprod',
        cardanoRestEndpoint: 'http://cardano.test',
        counterpartyChainId: 'injective-888',
        counterpartyRestEndpoint: 'http://injective.test',
        routeDiscoveryTimeoutMs: 25,
        fetchImpl,
      });

      const result = await planner.planTransferRoute({
        fromChainId: 'cardano-preprod',
        toChainId: 'injective-888',
        tokenDenom: 'lovelace',
      });
      await new Promise((resolve) => setTimeout(resolve, 50));

      assert.equal(result.foundRoute, false);
      assert.ok(captured.signal);
      assert.equal(captured.signal.aborted, false);
    },
  );
});
