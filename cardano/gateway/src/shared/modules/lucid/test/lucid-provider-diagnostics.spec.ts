import { parameters } from './ogmios-parameters.fixture';
import { ConfigService } from '@nestjs/config';
import fs from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import * as time from '../../../helpers/time';
import { gatewayDiagnostics } from '../../../helpers/gateway-diagnostics';
import { LucidClient } from '../lucid.provider';
import { CML, SLOT_CONFIG_NETWORK } from '@lucid-evolution/lucid';

jest.mock('@lucid-evolution/lucid', () => ({
  ...jest.requireActual('@lucid-evolution/lucid'),
  Kupmios: jest.fn(),
  Lucid: jest.fn(),
  SLOT_CONFIG_NETWORK: { Custom: { zeroTime: 0, zeroSlot: 0, slotLength: 0 } },
}));
const { Kupmios, Lucid } = jest.requireMock<{ Kupmios: jest.Mock; Lucid: jest.Mock }>('@lucid-evolution/lucid');

type EvaluationProvider = {
  submitTx: (tx: string) => Promise<string>;
  evaluateTx: (tx: string, additionalUTxOs?: unknown[]) => Promise<unknown>;
};

describe('Lucid provider evaluation diagnostics', () => {
  let temporaryDirectory: string;
  let directory: string;
  const originalEnabled = process.env.GATEWAY_DEBUG_DIAGNOSTICS;
  const originalDirectory = process.env.GATEWAY_DEBUG_DIAGNOSTICS_DIR;

  async function drainDiagnostics(): Promise<void> {
    const deadline = Date.now() + 2_000;
    while (gatewayDiagnostics['pending'] > 0) {
      if (Date.now() > deadline) throw new Error('Diagnostics did not drain');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  async function createProvider(
    evaluateTx: EvaluationProvider['evaluateTx'],
    submitTx: EvaluationProvider['submitTx'] = jest.fn(),
  ): Promise<EvaluationProvider> {
    const provider = { evaluateTx, submitTx };
    jest.spyOn(time, 'queryLocalSlotConfig').mockResolvedValue({ zeroTime: 0, zeroSlot: 0, slotLength: 1000 });
    Kupmios.mockImplementationOnce(() => provider);
    Lucid.mockResolvedValueOnce(provider);
    jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ result: parameters })));

    await LucidClient.useFactory(
      new ConfigService({
        cardanoNetwork: 'Preprod',
        kupoEndpoint: 'http://localhost:1442',
        ogmiosEndpoint: 'http://localhost:1337',
        kupoApiKey: '',
        ogmiosApiKey: '',
      }),
    );
    return provider;
  }

  it('checks for changed parameters and excess signed bytes before submitting', async () => {
    const provider = await createProvider(jest.fn());
    jest.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ result: { ...parameters, minFeeCoefficient: 60 } })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ result: parameters })));
    await expect(provider.submitTx('00')).rejects.toThrow('rebuild');
    await expect(provider.submitTx('00'.repeat(20_001))).rejects.toThrow('maxTxSize');
  });

  async function setupSubmissionRetry(retryParameters: typeof parameters) {
    const submit = jest.fn().mockRejectedValueOnce(new Error('ECONNRESET')).mockResolvedValue('tx-hash');
    const provider = await createProvider(jest.fn(), submit);
    jest.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ result: parameters }))
      .mockResolvedValueOnce(Response.json({ result: retryParameters }));

    const outputs = CML.TransactionOutputList.new();
    const address = CML.Address.from_hex('60' + '11'.repeat(28));
    outputs.add(CML.TransactionOutput.new(address, CML.Value.from_coin(1_000_000n)));
    const body = CML.TransactionBody.new(CML.TransactionInputList.new(), outputs, 200_000n);
    const cbor = CML.Transaction.new(body, CML.TransactionWitnessSet.new(), true).to_cbor_hex();
    return { provider, submit, cbor };
  }

  it('stops before resubmitting when the ledger fee changes during backoff', async () => {
    const { provider, submit, cbor } = await setupSubmissionRetry({ ...parameters, minFeeConstant: 500_000 });
    await expect(provider.submitTx(cbor)).rejects.toThrow('rebuild');
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('retries the same bytes when the ledger parameters are unchanged', async () => {
    const { provider, submit, cbor } = await setupSubmissionRetry(parameters);
    await expect(provider.submitTx(cbor)).resolves.toBe('tx-hash');
    expect(submit.mock.calls).toEqual([[cbor], [cbor]]);
  });

  it('passes actual Custom slot timing into Lucid before construction', async () => {
    const timing = { zeroTime: 1_000_000, zeroSlot: 0, slotLength: 200 };
    jest.spyOn(time, 'queryLocalSlotConfig').mockResolvedValue(timing);
    const construct = jest.fn(async () => ({}));
    Kupmios.mockImplementationOnce(() => ({}));
    Lucid.mockImplementationOnce(construct);
    jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ result: parameters })));
    await LucidClient.useFactory(new ConfigService({
      cardanoNetwork: 'Custom', kupoEndpoint: 'http://localhost:1442',
      ogmiosEndpoint: 'http://localhost:1337', kupoApiKey: '', ogmiosApiKey: '',
    }));
    expect(construct).toHaveBeenCalledWith(expect.anything(), 'Custom', expect.objectContaining({ slotConfig: timing }));
    expect(SLOT_CONFIG_NETWORK.Custom).toEqual(timing);
  });

  beforeEach(async () => {
    temporaryDirectory = await fs.promises.mkdtemp(join(tmpdir(), 'lucid-provider-diagnostics-test-'));
    directory = join(temporaryDirectory, 'diagnostics');
    delete process.env.GATEWAY_DEBUG_DIAGNOSTICS;
    process.env.GATEWAY_DEBUG_DIAGNOSTICS_DIR = directory;
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    await drainDiagnostics();
    jest.restoreAllMocks();
    if (originalEnabled === undefined) delete process.env.GATEWAY_DEBUG_DIAGNOSTICS;
    else process.env.GATEWAY_DEBUG_DIAGNOSTICS = originalEnabled;
    if (originalDirectory === undefined) delete process.env.GATEWAY_DEBUG_DIAGNOSTICS_DIR;
    else process.env.GATEWAY_DEBUG_DIAGNOSTICS_DIR = originalDirectory;
    await fs.promises.rm(temporaryDirectory, { recursive: true, force: true });
  });

  it('passes successful evaluation results through without recording diagnostics', async () => {
    process.env.GATEWAY_DEBUG_DIAGNOSTICS = 'true';
    const result = [{ redeemer_tag: 'spend', redeemer_index: 0, ex_units: { mem: 100, steps: 200 } }];
    const evaluateTx = jest.fn().mockResolvedValue(result);
    const provider = await createProvider(evaluateTx);
    const record = jest.spyOn(gatewayDiagnostics, 'record');
    const additionalUTxOs = [{ txHash: 'abc', outputIndex: 0 }];

    await expect(provider.evaluateTx('a100', additionalUTxOs)).resolves.toBe(result);

    expect(evaluateTx).toHaveBeenCalledTimes(1);
    expect(evaluateTx).toHaveBeenCalledWith('a100', additionalUTxOs);
    expect(evaluateTx.mock.contexts[0]).toBe(provider);
    expect(record).not.toHaveBeenCalled();
    expect(await fs.promises.readdir(temporaryDirectory)).toEqual([]);
  });

  it('evaluates an unsubmitted session dependency even when a reference script needs ledger fallback', async () => {
    const session = { txHash: 'session-init', outputIndex: 0, datum: 'd87980', assets: { lovelace: 2_000_000n } };
    const change = { txHash: 'session-init', outputIndex: 1, assets: { lovelace: 10_000_000n } };
    const reference = { txHash: 'published-script', outputIndex: 0, scriptRef: { type: 'PlutusV3', script: '00' } };
    const result = [{ redeemer_tag: 'spend', redeemer_index: 0, ex_units: { mem: 512534, steps: 176524731 } }];
    const evaluateTx = jest.fn(async (_tx: string, inputs?: unknown[]) => {
      // The session and its change do not exist on-chain until the earlier link
      // is submitted. Resolving only indexed inputs cannot evaluate this spend.
      if (!inputs?.includes(session) || !inputs.includes(change)) {
        throw new Error('Unknown transaction input: session-init#0');
      }
      if (inputs.includes(reference)) throw new Error("Invalid request: couldn't decode plutus script.");
      return result;
    });
    const provider = await createProvider(evaluateTx);

    await expect(provider.evaluateTx('session-advance', [session, change, reference])).resolves.toBe(result);
    expect(evaluateTx).toHaveBeenCalledTimes(2);
    expect(evaluateTx).toHaveBeenLastCalledWith('session-advance', [session, change]);
  });

  it('preserves the original rejection without serializing or writing diagnostics by default', async () => {
    const error = new Error('unsupported evaluation response');
    const evaluateTx = jest.fn().mockRejectedValue(error);
    const provider = await createProvider(evaluateTx);
    const toJSON = jest.fn(() => {
      throw new Error('must not serialize diagnostics');
    });
    const additionalUTxOs = [{ txHash: 'abc', outputIndex: 0, toJSON }];
    const writeFileSync = jest.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);
    const mkdir = jest.spyOn(fs.promises, 'mkdir');
    const open = jest.spyOn(fs.promises, 'open');

    await expect(provider.evaluateTx('a100', additionalUTxOs)).rejects.toBe(error);
    await new Promise((resolve) => setImmediate(resolve));

    expect(evaluateTx).toHaveBeenCalledTimes(1);
    expect(evaluateTx).toHaveBeenCalledWith('a100', additionalUTxOs);
    expect(evaluateTx.mock.contexts[0]).toBe(provider);
    expect(toJSON).not.toHaveBeenCalled();
    expect(writeFileSync).not.toHaveBeenCalled();
    expect(mkdir).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(await fs.promises.readdir(temporaryDirectory)).toEqual([]);
  });

  it('records an opted-in evaluation failure with its transaction and additional UTxOs', async () => {
    process.env.GATEWAY_DEBUG_DIAGNOSTICS = 'true';
    const error = new Error('unsupported evaluation response');
    const evaluateTx = jest.fn().mockRejectedValue(error);
    const provider = await createProvider(evaluateTx);
    const additionalUTxOs = [{ txHash: 'abc', outputIndex: 0, assets: { lovelace: 2_000_000n } }];

    await expect(provider.evaluateTx('a100', additionalUTxOs)).rejects.toBe(error);
    await drainDiagnostics();

    const filenames = await fs.promises.readdir(directory);
    expect(filenames).toHaveLength(2);
    const records = await Promise.all(filenames.map(async (filename) =>
      JSON.parse(await fs.promises.readFile(join(directory, filename), 'utf8')),
    ));
    expect(records.find((record) => record.scope === 'evaluateTx-body')?.details).toEqual({ txCbor: 'a100' });
    expect(records.find((record) => record.scope === 'evaluateTx-failure')).toEqual(
      expect.objectContaining({
        scope: 'evaluateTx-failure',
        details: {
          txCbor: 'a100',
          additionalUTxOs: [{ txHash: 'abc', outputIndex: 0, assets: { lovelace: '2000000' } }],
          error: { name: error.name, message: error.message, stack: error.stack },
        },
      }),
    );
  });

  it('keeps the existing rejection message for errors classified as non-retryable', async () => {
    process.env.GATEWAY_DEBUG_DIAGNOSTICS = 'true';
    const evaluateTx = jest.fn().mockRejectedValue(new Error('validator returned false'));
    const provider = await createProvider(evaluateTx);

    const rejection = await provider.evaluateTx('a100').catch((error: unknown) => error);
    expect(rejection).toBeInstanceOf(Error);
    expect((rejection as Error).message).toContain('non-retryable Cardano provider rejection');
    expect((rejection as Error).message).toContain('Not retrying.');
    expect(evaluateTx).toHaveBeenCalledTimes(1);
    await drainDiagnostics();

    const records = await Promise.all((await fs.promises.readdir(directory)).map(async (filename) =>
      JSON.parse(await fs.promises.readFile(join(directory, filename), 'utf8')),
    ));
    expect(records.find((record) => record.scope === 'evaluateTx-failure')?.details.error).toEqual({
      name: (rejection as Error).name,
      message: (rejection as Error).message,
      stack: (rejection as Error).stack,
    });
  });

  it('preserves non-Error rejections and records missing additional UTxOs as an empty array', async () => {
    process.env.GATEWAY_DEBUG_DIAGNOSTICS = 'true';
    const error = 'unsupported evaluation response';
    const evaluateTx = jest.fn().mockRejectedValue(error);
    const provider = await createProvider(evaluateTx);

    await expect(provider.evaluateTx('a100')).rejects.toBe(error);
    await drainDiagnostics();

    expect(evaluateTx).toHaveBeenCalledWith('a100', undefined);
    const records = await Promise.all((await fs.promises.readdir(directory)).map(async (filename) =>
      JSON.parse(await fs.promises.readFile(join(directory, filename), 'utf8')),
    ));
    expect(records.find((record) => record.scope === 'evaluateTx-failure')?.details).toEqual({
      txCbor: 'a100',
      additionalUTxOs: [],
      error,
    });
  });
});
