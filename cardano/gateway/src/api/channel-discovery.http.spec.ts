import { createTransferPlannerClient } from '@cardano-ibc/planner';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { ChannelService } from '../query/services/channel.service';
import { KupoService } from '../shared/modules/kupo/kupo.service';
import { LucidService } from '../shared/modules/lucid/lucid.service';
import { ApiController } from './api.controller';

it('distinguishes a Kupo outage from an empty channel listing in the planner', async () => {
  const findUtxoAt = jest.fn().mockRejectedValueOnce(new Error('Kupo offline')).mockResolvedValueOnce([]);
  const config = new ConfigService({
    bridgeManifest: { cardano: { chain_id: 'cardano-devnet' } },
    deployment: {
      hostStateNFT: { policyId: '44'.repeat(28), name: 'aabb' },
      validators: {
        mintClientStt: {},
        mintConnectionStt: {},
        mintChannelStt: { scriptHash: '33'.repeat(28) },
        spendClient: {},
        spendConnection: {},
        spendChannel: { address: 'addr_test1channel' },
      },
    },
  });
  const module = await Test.createTestingModule({
    controllers: [ApiController],
    providers: [
      Logger,
      ChannelService,
      KupoService,
      { provide: ConfigService, useValue: config },
      { provide: LucidService, useValue: { findUtxoAt, generateTokenName: () => 'channel-prefix' } },
    ],
  })
    .useMocker(() => ({}))
    .compile();
  const app = module.createNestApplication();
  try {
    await app.listen(0, '127.0.0.1');
    const endpoint = await app.getUrl();
    const planner = createTransferPlannerClient({
      cardanoChainId: 'cardano-devnet',
      cardanoRestEndpoint: endpoint,
      counterpartyChainId: 'cosmos-1',
      counterpartyRestEndpoint: endpoint,
    });
    const pair = { fromChainId: 'cardano-devnet', toChainId: 'cosmos-1' };
    await expect(planner.checkTransferRouteAvailability(pair)).resolves.toMatchObject({
      status: 'unknown',
      failureCode: 'discovery-failed',
      failureMessage: expect.stringContaining('503'),
    });
    await expect(planner.checkTransferRouteAvailability(pair)).resolves.toMatchObject({
      status: 'unavailable',
      failureCode: 'no-open-channel',
    });
    expect(findUtxoAt).toHaveBeenCalledTimes(2);
  } finally {
    await app.close();
  }
});
