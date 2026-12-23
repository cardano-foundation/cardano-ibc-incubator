import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  createTransferPlannerClient,
  type TransferPlannerClient,
  type TransferPlannerClientConfig,
  type ResolvedCardanoAssetTrace,
} from '@cardano-ibc/planner';
import { QueryChannelsRequest } from '@cardano-ibc/proto-types/build/ibc/core/channel/v1/query';
import { ChannelService } from '~@/query/services/channel.service';
import { DenomTraceService } from '~@/query/services/denom-trace.service';
import { buildVoucherUserTokenNameFromFullDenom, parseVoucherAssetName } from '~@/shared/helpers/voucher-asset';

const CARDANO_POLICY_ID_HEX_LENGTH = 56;

@Injectable()
export class PlannerClientService {
  private plannerClient?: TransferPlannerClient;

  constructor(
    private readonly configService: ConfigService,
    private readonly denomTraceService: DenomTraceService,
    private readonly channelService: ChannelService,
  ) {}

  getClient(): TransferPlannerClient {
    if (!this.plannerClient) {
      this.plannerClient = createTransferPlannerClient(this.buildConfig());
    }

    return this.plannerClient;
  }

  private buildConfig(): TransferPlannerClientConfig {
    const cardanoRestEndpoint = this.configService.get<string>('cardanoRestEndpoint') ||
      process.env.CARDANO_REST_ENDPOINT;
    return {
      cardanoChainId:
        this.configService.get<string>('cardanoChainId') || 'cardano-devnet',
      cardanoDeploymentId: this.configService.get('bridgeManifest')?.deployment_id,
      cardanoRestEndpoint,
      readCardanoChannels: cardanoRestEndpoint?.trim() ? undefined : async () => {
        const request = QueryChannelsRequest.fromJSON({ pagination: { limit: 10000 } });
        return (await this.channelService.listTransferChannelEnds(request)).channels;
      },
      counterpartyChainId: this.requireConfig(
        'counterpartyChainId',
        'COUNTERPARTY_CHAIN_ID',
      ),
      counterpartyRestEndpoint: this.requireConfig(
        'counterpartyRestEndpoint',
        'COUNTERPARTY_REST_ENDPOINT',
      ),
      resolveCardanoAssetDenomTrace: (assetId) =>
        this.resolveCardanoAssetDenomTrace(assetId),
    };
  }

  private requireConfig(configKey: string, envKey: string): string {
    const value = this.configService.get<string>(configKey)?.trim();
    if (!value) {
      throw new Error(`${envKey} must be configured for Gateway planning APIs.`);
    }
    return value;
  }

  private async resolveCardanoAssetDenomTrace(
    assetId: string,
  ): Promise<ResolvedCardanoAssetTrace | null> {
    const normalized = assetId.trim().toLowerCase();
    if (
      normalized.length <= CARDANO_POLICY_ID_HEX_LENGTH ||
      !/^[0-9a-f]+$/i.test(normalized)
    ) {
      return null;
    }

    const policyId = normalized.slice(0, CARDANO_POLICY_ID_HEX_LENGTH);
    const voucherTokenName = normalized.slice(CARDANO_POLICY_ID_HEX_LENGTH);
    const voucherPolicy = this.configService.getOrThrow('deployment').validators.mintVoucher.scriptHash;
    if (policyId !== voucherPolicy.toLowerCase()) return null;

    const parsed = parseVoucherAssetName(voucherTokenName);
    if (parsed?.kind !== 'ft') throw new Error('Expected a fungible Cardano voucher.');
    const trace = await this.denomTraceService.findByHash(parsed.voucherDenomHash);
    if (
      !trace ||
      trace.voucher_policy_id?.toLowerCase() !== policyId ||
      buildVoucherUserTokenNameFromFullDenom(trace.full_denom) !== voucherTokenName
    ) {
      throw new Error('Unable to verify the Cardano voucher trace.');
    }

    return {
      path: trace.path,
      baseDenom: trace.base_denom,
      fullDenom: trace.full_denom,
    };
  }
}
