import {
  createTransferPlannerClient,
  type ResolvedCardanoAssetTrace,
} from '@cardano-ibc/planner';
import { CARDANO_IBC_CHAIN_ID, dappApiPath } from '@/configs/runtime';
import { activeRuntimeConfig } from '@/configs/runtimeConfig';
import { verifyCardanoAssetTrace } from '@/utils/cardanoAssetPresentation';

async function resolveCardanoAssetTrace(
  assetId: string,
  signal?: AbortSignal,
): Promise<ResolvedCardanoAssetTrace | null> {
  const response = await fetch(
    dappApiPath(`/api/cardano/trace-registry/${encodeURIComponent(assetId)}`),
    { signal },
  );
  if (!response.ok)
    throw new Error('Unable to verify the Cardano asset trace.');
  const trace = verifyCardanoAssetTrace(assetId, await response.json());
  if (trace.kind === 'native') return null;

  const { path, baseDenom, fullDenom } = trace;
  return { path, baseDenom, fullDenom };
}

export const cardanoPlannerClient = createTransferPlannerClient({
  cardanoChainId: CARDANO_IBC_CHAIN_ID,
  cardanoChannelEndsUrl: dappApiPath('/api/cardano/channel-ends'),
  counterpartyChainId: activeRuntimeConfig.defaultCosmosChainId,
  counterpartyRestEndpoint: activeRuntimeConfig.plannerCounterpartyRestEndpoint,
  resolveCardanoAssetDenomTrace: resolveCardanoAssetTrace,
});
