import { buildIbcDenomHashFromFullDenom } from '@cardano-ibc/trace-registry';
import type { TransferPlanResponse } from '@cardano-ibc/planner';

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
