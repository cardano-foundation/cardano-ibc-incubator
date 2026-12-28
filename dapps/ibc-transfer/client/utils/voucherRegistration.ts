import { buildIbcDenomHashFromFullDenom } from '@cardano-ibc/trace-registry';
import type { TransferPlanResponse } from '@cardano-ibc/planner';
import { safeAssetText } from './cardanoAssetPresentation';

type TraceHop = { port_id: string; channel_id: string };

// ICS-20 puts the expanded denomination in the packet, even when the
// source bank balance is shown as ibc/HASH. Check the expansion before use.
async function packetDenom(denom: string, endpoint?: string) {
  if (!denom.startsWith('ibc/')) return denom;
  const hash = denom.slice(4);
  if (!endpoint || !/^[a-f0-9]{64}$/i.test(hash)) {
    throw new Error('Cannot resolve the Cosmos denomination.');
  }
  const base = `${endpoint.replace(/\/$/, '')}/ibc/apps/transfer/v1`;
  let response = await fetch(`${base}/denoms/${hash}`);
  if (response.status === 404 || response.status === 501) {
    response = await fetch(`${base}/denom_traces/${hash}`);
  }
  if (!response.ok) throw new Error('Cosmos denomination lookup failed.');
  const { denom: current, denom_trace: legacy } = await response.json();
  const full = current
    ? [
        ...current.trace.map(
          (hop: TraceHop) => `${hop.port_id}/${hop.channel_id}`,
        ),
        current.base,
      ].join('/')
    : `${legacy.path}/${legacy.base_denom}`;
  if (buildIbcDenomHashFromFullDenom(full) !== hash.toLowerCase()) {
    throw new Error('Cosmos denomination does not match its IBC hash.');
  }
  return full;
}

export async function incomingVoucher(
  plan: Pick<TransferPlanResponse, 'channelPair' | 'routes'>,
  denom: string,
  restEndpoint?: string,
) {
  const { channelPair, routes } = plan;
  if (!channelPair || routes.length !== 1)
    throw new Error('Cannot verify the Cardano channel.');
  const { source, destination } = channelPair;
  const trace = await packetDenom(denom, restEndpoint);
  if (trace.startsWith(`${source.portId}/${source.channelId}/`))
    return undefined;
  return `${destination.portId}/${destination.channelId}/${trace}`;
}

type BankCoin = { denom: string; amount: string };

function validDenom(denom: string) {
  return (
    !!denom &&
    safeAssetText(denom) === denom &&
    denom.length <= 256 &&
    !denom.includes('//') &&
    (!denom.startsWith('ibc/') || /^ibc\/[a-f0-9]{64}$/i.test(denom))
  );
}

function hasSupply(coin: BankCoin) {
  return validDenom(coin?.denom) && /^[1-9][0-9]*$/.test(coin.amount);
}

export async function sourceAssets(
  endpoint: string,
  key?: string,
  signal?: AbortSignal,
) {
  const query = new URLSearchParams({ 'pagination.limit': '100' });
  if (key) query.set('pagination.key', key);
  const url = endpoint.replace(/\/$/, '');
  const response = await fetch(`${url}/cosmos/bank/v1beta1/supply?${query}`, {
    signal,
  });
  if (!response.ok) throw new Error('Asset list unavailable.');
  const { supply, pagination } = await response.json();
  if (!Array.isArray(supply)) throw new Error('Invalid asset list.');
  return {
    denoms: supply.filter(hasSupply).map((coin: BankCoin) => coin.denom),
    next: pagination?.next_key || undefined,
  };
}

// A transfer can link to a coin beyond the first page of the bank supply.
// Never add a denomination to the picker on the authority of a URL alone.
export async function linkedAsset(
  endpoint: string,
  denom: string,
  signal?: AbortSignal,
) {
  if (!validDenom(denom)) return null;
  const url = endpoint.replace(/\/$/, '');
  const query = new URLSearchParams({ denom });
  const response = await fetch(
    `${url}/cosmos/bank/v1beta1/supply/by_denom?${query}`,
    { signal },
  );
  if (!response.ok) return null;
  const { amount } = await response.json();
  return amount?.denom === denom && hasSupply(amount) ? denom : null;
}

export async function registrationRoute(
  plan: TransferPlanResponse,
  asset: string,
  endpoint: string,
  expectedChannel?: string,
) {
  if (!plan.foundRoute || !plan.channelPair) {
    throw new Error(plan.failureMessage || 'No unique open transfer route.');
  }
  const { source, destination } = plan.channelPair;
  if (expectedChannel && destination.channelId !== expectedChannel) {
    throw new Error('The channel has changed. Check the transfer route again.');
  }
  const trace = await incomingVoucher(plan, asset, endpoint);
  if (trace && safeAssetText(trace) !== trace) {
    throw new Error('Cannot display this asset trace safely.');
  }
  return {
    source: source.channelId,
    destination: destination.channelId,
    trace,
  };
}
