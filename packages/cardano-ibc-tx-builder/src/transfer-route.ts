type ChannelEnd = {
  state: string | number;
  port_id: string;
  counterparty?: { port_id: string };
  connection_hops: string[];
};

type Token = { policyId: string; name: string };
type Output = { address: string; assets: Record<string, bigint>; datum?: string | null };
type Connection = {
  token: Token;
  state: {
    state: string;
    client_id: string;
    counterparty: { client_id: string; connection_id: string };
  };
};
type Client = { token: Token; state: { clientState: { chainId: string } } };

type RouteReader = {
  deployment: {
    hostStateNFT: Token;
    validators: {
      spendConnection: { address?: string };
      spendClient: { address?: string };
      mintConnectionStt: { scriptHash: string };
      mintClientStt: { scriptHash: string };
    };
  };
  cardanoChainId: string;
  outputs: (address: string, policy: string) => Promise<Output[]>;
  connectionUnit: (sequence: bigint) => string;
  clientUnit: (sequence: bigint) => string;
  decodeConnection: (datum: string) => Promise<Connection>;
  decodeClient: (datum: string) => Promise<Client>;
};

export type CardanoChannelRoute = {
  deployment_id: string;
  client_id: string;
  counterparty_chain_id: string;
  counterparty_connection_id: string;
  counterparty_client_id: string;
};

// Read each validator once per listing. Only decode outputs referenced by open
// transfer channels, even when several channels share a connection or client.
function datumReader<T extends { token: Token }>(
  reader: RouteReader,
  address: string | undefined,
  policy: string,
  decode: (datum: string) => Promise<T>,
) {
  async function indexOutputs() {
    if (!address) throw new Error('Missing route validator address');
    const byUnit = new Map<string, Output | null>();
    for (const row of await reader.outputs(address, policy)) {
      for (const unit of Object.keys(row.assets)) {
        if (unit.startsWith(policy)) byUnit.set(unit, byUnit.has(unit) ? null : row);
      }
    }
    return byUnit;
  }

  let outputs: ReturnType<typeof indexOutputs> | undefined;
  const cache = new Map<string, Promise<T | undefined>>();
  async function load(unit: string) {
    outputs ??= indexOutputs();
    const row = (await outputs).get(unit);
    if (!row || row.address !== address || row.assets[unit] !== 1n || !row.datum) return undefined;
    // A malformed datum only disqualifies this candidate. A failed provider
    // read above affects the entire listing and must reach the caller.
    try {
      const datum = await decode(row.datum);
      return datum.token.policyId + datum.token.name === unit ? datum : undefined;
    } catch {
      return undefined;
    }
  }
  return (unit: string) => {
    if (!cache.has(unit)) cache.set(unit, load(unit));
    return cache.get(unit)!;
  };
}

const text = (hex: string) => Buffer.from(hex, 'hex').toString('utf8');

export async function resolveChannelRoutes<T extends ChannelEnd>(
  channels: T[],
  reader: RouteReader,
): Promise<Array<T & { route?: CardanoChannelRoute }>> {
  const { validators, hostStateNFT } = reader.deployment;
  const deploymentId = `${reader.cardanoChainId}:${hostStateNFT.policyId}.${hostStateNFT.name}`;
  const connection = datumReader(
    reader,
    validators.spendConnection.address,
    validators.mintConnectionStt.scriptHash,
    reader.decodeConnection,
  );
  const client = datumReader(
    reader,
    validators.spendClient.address,
    validators.mintClientStt.scriptHash,
    reader.decodeClient,
  );

  return Promise.all(
    channels.map(async (channel) => {
      if (
        (channel.state !== 'Open' && channel.state !== 3) ||
        channel.port_id !== 'transfer' ||
        channel.counterparty?.port_id !== 'transfer' ||
        channel.connection_hops.length !== 1
      )
        return channel;
      const hop = /^connection-(0|[1-9][0-9]{0,7})$/.exec(channel.connection_hops[0]);
      if (!hop) return channel;
      const connectionDatum = await connection(reader.connectionUnit(BigInt(hop[1])));
      if (connectionDatum?.state.state !== 'Open') return channel;
      const { state } = connectionDatum;
      const clientId = text(state.client_id);
      const id = /^07-tendermint-(0|[1-9][0-9]{0,7})$/.exec(clientId);
      if (!id) return channel;
      const datum = await client(reader.clientUnit(BigInt(id[1])));
      if (!datum) return channel;
      return {
        ...channel,
        route: {
          deployment_id: deploymentId,
          client_id: clientId,
          counterparty_chain_id: text(datum.state.clientState.chainId),
          counterparty_connection_id: text(state.counterparty.connection_id),
          counterparty_client_id: text(state.counterparty.client_id),
        },
      };
    }),
  );
}
