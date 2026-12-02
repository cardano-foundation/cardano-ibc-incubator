import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  createTransferPlannerClient,
  type TransferPlannerClient,
  type TransferPlannerClientConfig,
  type ResolvedCardanoAssetTrace,
} from '@cardano-ibc/planner';
import { DenomTraceService } from '~@/query/services/denom-trace.service';
import { parseVoucherAssetName } from '~@/shared/helpers/voucher-asset';

const CARDANO_POLICY_ID_HEX_LENGTH = 56;

@Injectable()
export class PlannerClientService {
  private plannerClient?: TransferPlannerClient;

  constructor(
    private readonly configService: ConfigService,
    private readonly denomTraceService: DenomTraceService,
  ) {}

  getClient(): TransferPlannerClient {
    if (!this.plannerClient) {
      this.plannerClient = createTransferPlannerClient(this.buildConfig());
    }

    return this.plannerClient;
  }

  private buildConfig(): TransferPlannerClientConfig {
    return {
      cardanoChainId:
        this.configService.get<string>('cardanoChainId') || 'cardano-devnet',
      cardanoRestEndpoint:
        this.configService.get<string>('cardanoRestEndpoint') ||
        process.env.CARDANO_REST_ENDPOINT,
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
    const parsedVoucherAssetName = parseVoucherAssetName(voucherTokenName);
    if (parsedVoucherAssetName?.kind !== 'ft') {
      return null;
    }

    const trace = await this.denomTraceService.findByHash(parsedVoucherAssetName.voucherDenomHash);
    if (!trace || trace.voucher_policy_id?.toLowerCase() !== policyId) {
      return null;
    }

    return {
      path: trace.path,
      baseDenom: trace.base_denom,
      fullDenom: trace.full_denom,
    };
  }
}
