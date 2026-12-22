import { ConfigService } from '@nestjs/config';
import { TransferPlannerService } from './transfer-planner.service';
import type { ChannelService } from '~@/query/services/channel.service';
import { DenomTraceService } from '~@/query/services/denom-trace.service';
import { PlannerClientService } from './planner-client.service';

const COUNTERPARTY_REST_ENDPOINT = 'http://v8-classic-1:1318';
const CARDANO_REST_ENDPOINT = 'http://gateway:3000';

describe('TransferPlannerService', () => {
  let service: TransferPlannerService;
  let cardanoEndpoint: string;
  const channelService = { listTransferChannelEnds: jest.fn() };
  let denomTraceServiceMock: {
    findByHash: jest.Mock;
  };

  beforeEach(() => {
    cardanoEndpoint = CARDANO_REST_ENDPOINT;
    denomTraceServiceMock = {
      findByHash: jest.fn(),
    };

    const configService = {
      get: jest.fn((key: string) => {
        if (key === 'cardanoChainId') return 'cardano-devnet';
        if (key === 'cardanoRestEndpoint') return cardanoEndpoint;
        if (key === 'bridgeManifest') return { deployment_id: 'cardano-devnet:host.token' };
        if (key === 'counterpartyChainId') return 'v8-classic-1';
        if (key === 'counterpartyRestEndpoint') return COUNTERPARTY_REST_ENDPOINT;
        return undefined;
      }),
    } as unknown as ConfigService;

    const plannerClientService = new PlannerClientService(
      configService,
      denomTraceServiceMock as unknown as DenomTraceService,
      channelService as unknown as ChannelService,
    );
    service = new TransferPlannerService(plannerClientService);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns a same-chain route without consulting a route chain', async () => {
    await expect(
      service.planTransferRoute({
        fromChainId: 'cardano-devnet',
        toChainId: 'cardano-devnet',
        tokenDenom: 'lovelace',
      }),
    ).resolves.toEqual({
      foundRoute: true,
      mode: 'same-chain',
      chains: ['cardano-devnet'],
      routes: [],
      tokenTrace: {
        kind: 'native',
        path: '',
        baseDenom: 'lovelace',
        fullDenom: 'lovelace',
      },
    });
  });

  it('fails closed when no direct channel is available', async () => {
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ channels: [] }), {
        headers: { 'content-type': 'application/json' },
      }),
    );

    await expect(
      service.planTransferRoute({
        fromChainId: 'cardano-devnet',
        toChainId: 'v8-classic-1',
        tokenDenom: 'lovelace',
      }),
    ).resolves.toMatchObject({
      foundRoute: false,
      mode: null,
      chains: ['cardano-devnet', 'v8-classic-1'],
      routes: [],
      tokenTrace: null,
      failureCode: 'no-route-found',
      routeDiagnostics: {
        expectedChainPath: ['cardano-devnet', 'v8-classic-1'],
        missingHops: [
          {
            fromChainId: 'cardano-devnet',
            toChainId: 'v8-classic-1',
            reason: 'no-channel-to-destination',
            availableDestChainIds: [],
          },
        ],
      },
    });
    expect(fetchMock).toHaveBeenCalledWith(
      `${CARDANO_REST_ENDPOINT}/api/cardano/channel-ends?key=&offset=0&limit=10000&countTotal=true&reverse=false`,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it('reads local channel identities when no Cardano REST endpoint is configured', async () => {
    cardanoEndpoint = ' ';
    channelService.listTransferChannelEnds.mockResolvedValue({ channels: [] });
    const fetchMock = jest.spyOn(globalThis, 'fetch');
    const result = await service.planTransferRoute({
      fromChainId: 'cardano-devnet',
      toChainId: 'v8-classic-1',
      tokenDenom: 'lovelace',
    });
    expect(result.foundRoute).toBe(false);
    expect(channelService.listTransferChannelEnds).toHaveBeenCalledWith(expect.anything());
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a remote listing for a different Cardano deployment before consulting Cosmos', async () => {
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
      channels: [{
        state: 'STATE_OPEN', port_id: 'transfer', channel_id: 'channel-0',
        counterparty: { port_id: 'transfer', channel_id: 'channel-0' },
        connection_hops: ['connection-0'],
        route: {
          client_id: '07-tendermint-0',
          deployment_id: 'cardano-devnet:other.token',
          counterparty_chain_id: 'v8-classic-1',
          counterparty_client_id: 'cardano-0',
          counterparty_connection_id: 'connection-0',
        },
      }],
    }));
    const result = await service.planTransferRoute({
      fromChainId: 'cardano-devnet',
      toChainId: 'v8-classic-1',
      tokenDenom: 'lovelace',
    });
    expect(result.foundRoute).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects incomplete route planning requests', async () => {
    await expect(
      service.planTransferRoute({
        fromChainId: 'cardano-devnet',
        toChainId: '',
        tokenDenom: 'lovelace',
      }),
    ).resolves.toMatchObject({
      foundRoute: false,
      mode: null,
      chains: [],
      routes: [],
      tokenTrace: null,
      failureCode: 'invalid-request',
    });
  });
});
