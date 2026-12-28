import { voucherReferenceHash } from '@cardano-ibc/trace-registry';
import { registrationBucket } from './voucherRegistration';
import * as Lucid from '@lucid-evolution/lucid';
import { packetLaneTokenName } from '@cardano-ibc/tx-builder/dist/packet-lanes';
import { resolveChannelRoutes } from '@cardano-ibc/tx-builder/dist/transfer-route';
import { type channelSchemas, decodeChannelDatum } from './channelDatum';
import { LucidIbcAdapter, decodeClientDatum, decodeConnectionDatum } from './lucidIbcAdapter';
import { normalizeBridgeManifestConfig } from './bridgeManifest';

const { Data, Constr, fromText, toText } = Lucid;

type ChannelDatum = Lucid.Data.Static<ReturnType<typeof channelSchemas>['Datum']>;

export type IntentReference = { channel: string; hash: string; outputIndex?: number };

export class IntentError extends Error {
  constructor(readonly status: 400 | 403 | 409, message: string) {
    super(message);
  }
}

export function createTransferState(
  manifest: unknown,
  endpoint: string,
  headers: Record<string, string> | undefined,
  fetchImpl: typeof fetch,
) {
  const { deployment, bridgeManifest } = normalizeBridgeManifestConfig(manifest);
  const { validators, hostStateNFT, packetState } = deployment;
  const { guard, laneCount, state } = packetState;
  if (!validators.spendChannel.address || !guard.address) throw new Error('Missing channel or packet guard address');
  const guardAddress = guard.address;
  const channelAddress = validators.spendChannel.address;
  const policy = validators.mintChannelStt.scriptHash;
  const prefix = policy + LucidIbcAdapter.channelTokenName(hostStateNFT, 0n).slice(0, 48);

  // A single policy-filtered read gives a consistent view of all the lanes.
  async function matches(pattern: string, policyId?: string, resolve = true) {
    const filter = policyId ? '&policy_id=' + policyId : '';
    const response = await fetchImpl(`${endpoint.replace(/\/$/, '')}/matches/${pattern}?unspent${resolve ? '&resolve_hashes' : ''}${filter}`, {
      headers, cache: 'no-store', signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`Kupo lookup failed (${response.status})`);
    const rows = await response.json();
    if (!Array.isArray(rows)) throw new Error('Invalid Kupo matches');
    return rows.map((row) => {
      if (row.spent_at !== null || typeof row.transaction_id !== 'string' || !/^[0-9a-f]{64}$/.test(row.transaction_id) ||
          typeof row.address !== 'string' || (resolve && row.datum_type === 'inline' && !row.datum) ||
          !Number.isSafeInteger(row.output_index) || row.output_index < 0) {
        throw new Error('Invalid unspent output from Kupo');
      }
      const assets = new Map(Object.entries(row.value.assets).map(([key, value]) =>
        [key.replace('.', ''), BigInt(String(value))] as const));
      return {
        address: String(row.address), txHash: String(row.transaction_id), outputIndex: Number(row.output_index),
        datum: row.datum_type === 'inline' ? String(row.datum) : '', assets,
      };
    });
  }

  async function channels() {
    const rows = await matches(channelAddress, policy);
    const seen = new Set<string>();
    const result = [];
    for (const row of rows) {
      const units = [...row.assets.keys()].filter((unit) => unit.startsWith(prefix));
      if (!units.length) continue;
      const [unit] = units;
      const suffix = toText(unit.slice(prefix.length));
      if (units.length !== 1 || row.address !== channelAddress || row.assets.get(unit) !== 1n ||
          !/^(0|[1-9][0-9]{0,7})$/.test(suffix) || seen.has(unit) ||
          unit !== policy + LucidIbcAdapter.channelTokenName(hostStateNFT, BigInt(suffix))) {
        throw new Error('Invalid or duplicate channel token');
      }
      seen.add(unit);
      const datum = await decodeChannelDatum<ChannelDatum>(row.datum, Lucid);
      if (datum.token.policyId + datum.token.name !== unit) throw new Error('Mismatched channel datum');
      const { channel } = datum.state;
      result.push({
        txHash: row.txHash, outputIndex: row.outputIndex, datum,
        end: {
          channel_id: `channel-${suffix}`, port_id: toText(datum.port), state: String(channel.state),
          connection_hops: channel.connection_hops.map((hop) => toText(hop)),
          counterparty: { channel_id: toText(channel.counterparty.channel_id), port_id: toText(channel.counterparty.port_id) },
        },
      });
    }
    return result;
  }

  // Only the ordered-channel warning needs these live commitments. Retained
  // acknowledgements and historical packet events require a separate history reader.
  async function orderedChannelCommitments(channel: string, port: string) {
    const find = async () => (await channels()).find(({ end }) => end.channel_id === channel && end.port_id === port);
    const current = await find();
    if (!current) throw new Error('Channel not found');
    if (current.datum.state.channel.ordering !== 'Ordered') return [];
    const sequences = new Set<bigint>(current.datum.state.packet_commitment.keys());
    const rows = await matches(guardAddress, state.scriptHash);
    for (let lane = 0; lane < laneCount; lane += 1) {
      const unit = state.scriptHash + packetLaneTokenName(port, channel, lane, laneCount);
      const inputs = rows.filter((row) => row.assets.has(unit));
      const [input] = inputs;
      if (inputs.length !== 1 || input.address !== guardAddress || input.assets.get(unit) !== 1n) {
        throw new Error('Missing or ambiguous packet lane');
      }
      const datum = Data.from(input.datum);
      if (!(datum instanceof Constr) || datum.index !== 0 || datum.fields.length !== 12 ||
          datum.fields[0] !== fromText(port) || datum.fields[1] !== fromText(channel) ||
          datum.fields[2] !== BigInt(lane) || datum.fields[3] !== BigInt(laneCount) ||
          !(datum.fields[6] instanceof Map)) throw new Error('Mismatched packet lane');
      for (const seq of datum.fields[6].keys()) {
        if (typeof seq !== 'bigint' || seq < 1n) throw new Error('Invalid packet sequence');
        sequences.add(seq);
      }
    }
    const latest = await find();
    if (current.txHash !== latest?.txHash || current.outputIndex !== latest.outputIndex) {
      throw new Error('Channel changed during health query');
    }
    return [...sequences].sort((a, b) => a < b ? -1 : 1);
  }

  async function findIntent({ channel, hash, outputIndex }: IntentReference) {
    if (!/^[0-9a-f]{64}$/.test(hash) || !/^channel-(0|[1-9][0-9]{0,7})$/.test(channel) ||
        (outputIndex !== undefined && (!Number.isInteger(outputIndex) || outputIndex < 0 || outputIndex > 0xffffffff))) {
      throw new IntentError(400, 'Invalid intent reference');
    }
    let pending;
    for (const row of await matches(`*@${hash}`)) {
      if (row.txHash !== hash || row.address !== guardAddress || !row.datum ||
          (outputIndex !== undefined && row.outputIndex !== outputIndex)) continue;
      const datum = Data.from(row.datum);
      if (!(datum instanceof Constr) || datum.index !== 0 || datum.fields.length !== 5 ||
          datum.fields[0] !== fromText('transfer') || datum.fields[1] !== fromText(channel)) continue;
      const owner = datum.fields[2];
      if (typeof owner !== 'string' || !/^[0-9a-f]{56}$/.test(owner)) throw new Error('Invalid intent owner');
      if (pending) throw new IntentError(400, 'Multiple intents found. Specify the output index');
      pending = { datum: row.datum, outputIndex: row.outputIndex, owner };
    }
    return pending;
  }

  return {
    // Reconstruct a cold bucket from token names in one Kupo read. The
    // registration proof builder verifies the result against its spent root.
    async registrationHashes(bucket: number) {
      const address = validators.voucherMetadata?.address;
      const voucherPolicy = validators.mintVoucher.scriptHash;
      if (!address) throw new Error('Missing voucher metadata address');
      const outputs = await matches(address, voucherPolicy, false);
      return outputs.flatMap((row) => {
        const hash = voucherReferenceHash({
          address: row.address, assets: Object.fromEntries(row.assets),
        }, voucherPolicy, address);
        return hash && registrationBucket(hash) === bucket ? [hash] : [];
      });
    },
    guardAddress, guardRef: guard.refUtxo, findIntent, orderedChannelCommitments,
    channelEnds: async () => resolveChannelRoutes((await channels()).map(({ end }) => end), {
      deployment,
      cardanoChainId: bridgeManifest.cardano.chain_id,
      outputs: async (address, policy) => (await matches(address, policy)).map((row) => ({
        ...row, assets: Object.fromEntries(row.assets),
      })),
      connectionUnit: (id) => LucidIbcAdapter.connectionTokenUnit(deployment, id).join(''),
      clientUnit: (id) => LucidIbcAdapter.clientTokenUnit(deployment, id),
      decodeConnection: (datum) => decodeConnectionDatum(datum, Lucid),
      decodeClient: (datum) => decodeClientDatum(datum, Lucid),
    }),
  };
}
