import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type Server, type Socket } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import {
  mapOgmiosProtocolParameters,
  ogmiosRequest,
  queryProtocolParametersCompat,
  retryWithBackoff,
  withKupoStringQuantityHeader,
} from './index';
import { assertCurrentParameters, assertTransactionLimits, requireBridgeParameters, requireMaxTxSize } from './protocolParameters';
import { CML, Lucid } from '@lucid-evolution/lucid';
import { assertExecutionBudget } from './executionBudget';

function protocolParameters(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: { major: 11, minor: 0 },
    minFeeCoefficient: 44,
    minFeeConstant: { ada: { lovelace: 155381 } },
    maxTransactionSize: { bytes: 16384 },
    maxValueSize: { bytes: 5000 },
    stakeCredentialDeposit: { ada: { lovelace: 2_000_000 } },
    stakePoolDeposit: { ada: { lovelace: 500_000_000 } },
    delegateRepresentativeDeposit: { ada: { lovelace: 500_000_000 } },
    governanceActionDeposit: { ada: { lovelace: 100_000_000_000 } },
    scriptExecutionPrices: {
      memory: '577/10000',
      cpu: [721, 10_000_000],
    },
    maxExecutionUnitsPerTransaction: {
      memory: 14_000_000,
      cpu: 10_000_000_000,
    },
    collateralPercentage: 150,
    maxCollateralInputs: 3,
    minFeeReferenceScripts: { base: 15, range: 25_600, multiplier: 1.2 },
    ...overrides,
  };
}

describe('Ogmios protocol parameter compatibility', () => {
  const live = (changes: Record<string, unknown> = {}) => requireBridgeParameters(mapOgmiosProtocolParameters(
    protocolParameters({
      minUtxoDepositCoefficient: 4310,
      plutusCostModels: { 'plutus:v3': [7, -1] },
      ...changes,
    }),
  ));

  it('reads enacted versions, fee schedules, deposits, prices and limits from the same response', () => {
    const changed = live({
      version: { major: 11, minor: 2 }, minUtxoDepositCoefficient: 5000,
      minFeeCoefficient: 62, minFeeConstant: 215000, stakePoolDeposit: 0,
      minFeeReferenceScripts: { base: 19, range: 25600, multiplier: 1.2 },
      maxTransactionSize: { bytes: 23000 }, maxValueSize: { bytes: 3000 },
      scriptExecutionPrices: { memory: '1/50', cpu: '5/10000' },
      collateralPercentage: 190, maxCollateralInputs: 1,
    });
    assert.equal(changed.protocolMajorVersion, 11);
    assert.equal(changed.protocolMinorVersion, 2);
    assert.equal(changed.coinsPerUtxoByte, 5000n);
    assert.equal(changed.poolDeposit, 0n);
    assert.equal(changed.minFeeA, 62);
    assert.equal(changed.minFeeB, 215000);
    assert.equal(changed.minFeeRefScriptCostPerByte, 19);
    assert.equal(requireMaxTxSize(changed), 23000);
    assert.equal(changed.maxValSize, 3000);
    assert.equal(changed.maxCollateralInputs, 1);
    assert.equal(changed.collateralPercentage, 190);
    assert.equal(changed.priceMem, 0.02);
    assert.equal(changed.priceStep, 0.0005);
    assertCurrentParameters(changed, structuredClone(changed));
    assert.throws(() => assertCurrentParameters(changed, { ...changed, minFeeA: 63 }), /rebuild/);
    assert.throws(() => assertCurrentParameters(changed, live()), /rebuild/);
  });

  it('fails closed on missing fields, incompatible schedules, versions and inexact V3 models', () => {
    for (const key of ['version', 'minFeeCoefficient', 'minFeeConstant', 'minFeeReferenceScripts',
      'maxTransactionSize', 'maxValueSize', 'stakePoolDeposit', 'stakeCredentialDeposit',
      'delegateRepresentativeDeposit', 'governanceActionDeposit', 'collateralPercentage', 'maxCollateralInputs']) {
      assert.throws(() => live({ [key]: undefined }), key);
    }
    for (const major of [10, 12]) {
      assert.throws(() => live({ version: { major, minor: 0 } }), /protocol version 11/);
    }
    assert.throws(() => live({ minFeeReferenceScripts: { base: 15, range: 20000, multiplier: 1.2 } }), /schedule/);
    assert.throws(() => live({ scriptExecutionPrices: { memory: '1/3', cpu: '1/1000' } }), /represent/);
    assert.throws(() => live({ minUtxoDepositConstant: 5 }), /nonzero/);
    assert.throws(() => live({ utxoCostPerByte: 4500 }), /Conflicting/);
    assert.throws(() => live({ plutusCostModels: { 'plutus:v2': [1] } }), /plutus:v3/);
    for (const model of [[], [0.5], [2 ** 63], [''], [false], { 1: 3 }]) {
      assert.throws(() => live({ plutusCostModels: { 'plutus:v3': model } }), /cost model/);
    }
    assert.throws(() => requireMaxTxSize(), /maxTxSize/);
  });

  it('rechecks actual serialized outputs, including collateral return, at the new ADA price', () => {
    const outputs = CML.TransactionOutputList.new();
    const address = CML.Address.from_hex('60' + '11'.repeat(28));
    const output = CML.TransactionOutput.new(address, CML.Value.from_coin(1_000_000n));
    outputs.add(output);
    const body = CML.TransactionBody.new(CML.TransactionInputList.new(), outputs, 200000n);
    const serialize = () => CML.Transaction.new(body, CML.TransactionWitnessSet.new(), true).to_cbor_hex();
    assertTransactionLimits(CML, serialize(), live());
    assert.throws(() => assertTransactionLimits(CML, serialize(), live({ minFeeConstant: 200000 })), /fees/);
    assert.throws(() => assertTransactionLimits(CML, serialize(), live({ minUtxoDepositCoefficient: 9000 })), /minimum ADA/);
    assert.throws(() => assertTransactionLimits(CML, serialize(), live({ maxTransactionSize: { bytes: 10 } })), /maxTxSize/);
    assert.throws(() => assertTransactionLimits(CML, serialize(), live({ maxValueSize: { bytes: 1 } })), /maxValueSize/);
    const collateral = CML.TransactionInputList.new();
    for (const index of [0n, 1n]) {
      collateral.add(CML.TransactionInput.new(CML.TransactionHash.from_hex('aa'.repeat(32)), index));
    }
    body.set_collateral_inputs(collateral);
    assert.throws(() => assertTransactionLimits(CML, serialize(), live({ maxCollateralInputs: 1 })), /maxCollateralInputs/);
    body.set_total_collateral(300000n);
    assert.throws(() => assertTransactionLimits(CML, serialize(), live({ collateralPercentage: 200 })), /collateral percentage/);
    body.set_collateral_return(CML.TransactionOutput.new(address, CML.Value.from_coin(1000n)));
    assert.throws(() => assertTransactionLimits(CML, serialize(), live()), /minimum ADA/);
  });

  it('validates raw execution limits before coercion and final budget checks', () => {
    const map = (memory: unknown, cpu: unknown) => mapOgmiosProtocolParameters(protocolParameters({
      utxoCostPerByte: 4310, maxExecutionUnitsPerTransaction: { memory, cpu },
      plutusCostModels: { 'plutus:v1': [1, 2], 'plutus:v2': [3, 4] },
    }));
    for (const value of [10, 10n, '10']) {
      assert.deepEqual(assertExecutionBudget(undefined, map(value, value)), { memory: 0n, steps: 0n });
    }
    for (const value of [undefined, null, true, false, [], [10], {}, '', ' 10', '+10', '010', '1e1', '0x10', 0, -1, 1.1, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => assertExecutionBudget(undefined, map(value, 10)), /invalid ledger execution limit memory/);
      assert.throws(() => assertExecutionBudget(undefined, map(10, value)), /invalid ledger execution limit cpu/);
    }
  });
  it('maps the legacy UTxO-cost alias without inventing Plutus V3 parameters', () => {
    const mapped = mapOgmiosProtocolParameters(
      protocolParameters({
        utxoCostPerByte: 4310,
        plutusCostModels: {
          'plutus:v1': [1, 2],
          'plutus:v2': { 1: '4', 0: '3' },
        },
      }),
    );

    assert.equal(mapped.coinsPerUtxoByte, 4310n);
    assert.deepEqual(mapped.costModels, {
      PlutusV1: [1, 2],
      PlutusV2: [3, 4],
      PlutusV3: [],
    });
  });

  it('maps minUtxoDepositCoefficient and preserves a supplied Plutus V3 model', () => {
    const mapped = mapOgmiosProtocolParameters(
      protocolParameters({
        minUtxoDepositCoefficient: '4310',
        plutusCostModels: {
          'plutus:v1': [1, 2],
          'plutus:v2': [5, 6],
          'plutus:v3': { 1: '8', 0: '7' },
        },
      }),
    );

    assert.equal(mapped.coinsPerUtxoByte, 4310n);
    assert.deepEqual(mapped.costModels, {
      PlutusV1: [1, 2],
      PlutusV2: [5, 6],
      PlutusV3: [7, 8],
    });
  });

  it('produces a cost-model shape accepted by the locked Lucid runtime', async () => {
    const mapped = mapOgmiosProtocolParameters(
      protocolParameters({
        utxoCostPerByte: 4310,
        plutusCostModels: {
          'plutus:v1': [1, 2],
          'plutus:v2': [3, 4],
        },
      }),
    );

    assert.deepEqual(mapped.costModels.PlutusV3, []);
    await assert.doesNotReject(
      Lucid(undefined, 'Preprod', { presetProtocolParameters: mapped }),
    );
  });

  it('rejects malformed protocol parameters', () => {
    assert.throws(
      () => mapOgmiosProtocolParameters(protocolParameters()),
      /missing utxoCostPerByte\/minUtxoDepositCoefficient/,
    );
    assert.throws(
      () =>
        mapOgmiosProtocolParameters(
          protocolParameters({
            utxoCostPerByte: 4310,
          }),
        ),
      /missing a non-empty Plutus cost model/,
    );
    assert.throws(
      () =>
        mapOgmiosProtocolParameters(
          protocolParameters({
            utxoCostPerByte: 4310,
            plutusCostModels: { 'plutus:v3': 'not-a-cost-model' },
          }),
        ),
      /invalid plutus:v3 cost model/,
    );
  });

  it('aborts and rejects stalled requests at the configured deadline', async () => {
    let observedSignal: AbortSignal | undefined;
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      observedSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    }) as typeof fetch;

    await assert.rejects(
      queryProtocolParametersCompat('https://ogmios.test', undefined, fetchImpl, 10),
      /timed out after 10ms/,
    );
    assert.equal(observedSignal?.aborted, true);
  });

  it('also bounds a response body that never finishes', async () => {
    const fetchImpl = (async () => ({
      ok: true,
      status: 200,
      text: async () => new Promise<string>(() => undefined),
    })) as unknown as typeof fetch;

    await assert.rejects(
      queryProtocolParametersCompat('https://ogmios.test', undefined, fetchImpl, 10),
      /timed out after 10ms/,
    );
  });

  it('retries 429 and temporary 5xx responses', async () => {
    const statuses = [429, 520];
    let attempts = 0;
    const result = await retryWithBackoff(
      async () => {
        const status = statuses[attempts];
        attempts += 1;
        if (status !== undefined) {
          throw Object.assign(new Error(`HTTP ${status}`), { status });
        }
        return 'ready';
      },
      async () => undefined,
    );

    assert.equal(result, 'ready');
    assert.equal(attempts, 3);
  });

  it('does not retry an ordinary client error', async () => {
    let attempts = 0;

    await assert.rejects(
      retryWithBackoff(
        async () => {
          attempts += 1;
          throw Object.assign(new Error('bad request'), { status: 400 });
        },
        async () => undefined,
      ),
      /bad request/,
    );
    assert.equal(attempts, 1);
  });

  it('honors Retry-After from a 429 response before retrying', async () => {
    const result = protocolParameters({
      utxoCostPerByte: 4310,
      plutusCostModels: {
        'plutus:v1': [1, 2],
        'plutus:v2': [3, 4],
      },
    });
    const responses = [
      new Response('rate limited', {
        status: 429,
        headers: { 'retry-after': '30' },
      }),
      new Response(JSON.stringify({ result }), { status: 200 }),
    ];
    const fetchImpl = (async () => responses.shift()!) as typeof fetch;
    const waits: number[] = [];

    const mapped = await retryWithBackoff(
      () =>
        queryProtocolParametersCompat(
          'https://ogmios.test',
          undefined,
          fetchImpl,
          50,
        ),
      async (durationMs) => {
        waits.push(durationMs);
      },
    );

    assert.equal(mapped.coinsPerUtxoByte, 4310n);
    assert.deepEqual(waits, [30_000]);
    assert.equal(responses.length, 0);
  });
});

async function closeNetServer(server: Server, sockets: Set<Socket>): Promise<void> {
  for (const socket of sockets) {
    socket.destroy();
  }
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

async function closeWebSocketServer(server: WebSocketServer): Promise<void> {
  for (const client of server.clients) {
    client.terminate();
  }
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

function webSocketServerUrl(server: WebSocketServer): string {
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected the test WebSocket server to have a TCP address');
  }
  return `ws://127.0.0.1:${address.port}`;
}

describe('Ogmios WebSocket request lifecycle', () => {
  it('returns the Ogmios result and closes the one-shot socket', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const serverSocketClosed = new Promise<void>((resolve) => {
      server.once('connection', (socket) => {
        socket.once('message', () => {
          socket.send(JSON.stringify({ result: { slot: 42, id: 'abc' } }));
        });
        socket.once('close', resolve);
      });
    });

    try {
      const result = await ogmiosRequest<{ slot: number; id: string }>(
        webSocketServerUrl(server),
        'queryNetwork/tip',
        {},
        undefined,
        1000,
      );
      assert.deepEqual(result, { slot: 42, id: 'abc' });
      await serverSocketClosed;
    } finally {
      await closeWebSocketServer(server);
    }
  });

  it('times out a WebSocket handshake that never completes', async () => {
    const sockets = new Set<Socket>();
    let acceptedConnection = false;
    const server = createServer((socket) => {
      acceptedConnection = true;
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');

    try {
      await assert.rejects(
        ogmiosRequest(`ws://127.0.0.1:${address.port}`, 'queryNetwork/tip', {}, undefined, 100),
        /timed out after 100ms while opening the WebSocket/,
      );
      assert.equal(acceptedConnection, true, 'the test server should accept the handshake connection');
    } finally {
      await closeNetServer(server, sockets);
    }
  });

  it('times out after opening while waiting for an Ogmios response', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    let serverSocket: WebSocket | undefined;
    const serverSocketClosed = new Promise<void>((resolve) => {
      server.once('connection', (socket) => {
        serverSocket = socket;
        socket.once('close', resolve);
      });
    });

    try {
      await assert.rejects(
        ogmiosRequest(webSocketServerUrl(server), 'queryNetwork/tip', {}, undefined, 100),
        /timed out after 100ms while waiting for a response/,
      );
      await serverSocketClosed;
      assert.equal(serverSocket?.readyState, WebSocket.CLOSED);
    } finally {
      await closeWebSocketServer(server);
    }
  });

  it('rejects immediately when Ogmios closes before returning a response', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    server.once('connection', (socket) => socket.close(1000, 'test close'));

    try {
      await assert.rejects(
        ogmiosRequest(webSocketServerUrl(server), 'queryNetwork/tip', {}, undefined, 1000),
        /WebSocket closed before a response was received \(code 1000: test close\)/,
      );
    } finally {
      await closeWebSocketServer(server);
    }
  });
});

describe('Kupo quantity negotiation', () => {
  it('forces string quantities without discarding authentication', () => {
    const original = {
      kupoHeader: {
        Accept: 'application/json',
        'dmtr-api-key': 'secret',
      },
      ogmiosHeader: { 'dmtr-api-key': 'ogmios-secret' },
    };

    assert.deepEqual(withKupoStringQuantityHeader(original), {
      kupoHeader: {
        accept: 'application/json;asset-quantity=string',
        'dmtr-api-key': 'secret',
      },
      ogmiosHeader: { 'dmtr-api-key': 'ogmios-secret' },
    });
    assert.equal(original.kupoHeader.Accept, 'application/json');
  });
});
