import { ogmiosRequest } from '../../shared/helpers/ogmios';
jest.mock('../../shared/helpers/ogmios', () => ({ ogmiosRequest: jest.fn() }));
import * as Lucid from '@lucid-evolution/lucid';
import { consensusHistoryWitnessSchema } from '../../shared/types/consensus-state-datum';
import { PacketInputsBusyError } from '../tx-input-reservations';
import { PacketLaneService } from '../packet-lane.service';
import { MsgAcknowledgement, MsgTransfer } from '@cardano-ibc/proto-types/build/ibc/core/channel/v1/tx';
import { BuildPacketBatchRequest as PacketBatchCodec } from '@cardano-ibc/proto-types/build/ibc/cardano/v1/tx';
import {
  encode,
  PacketLaneAccountingCapacityError,
  buildPacketSendBatch,
  buildPacketAcknowledgementBatch,
  buildTransferIntentCancellation,
  buildPacketBalanceCompaction,
  buildPacketReceive,
  makeRoomForPacket,
  usableTransferIntent,
} from '@cardano-ibc/tx-builder-runtime/packetLaneTransactions';

jest.mock('@cardano-ibc/tx-builder-runtime/packetLaneTransactions', () => ({
  ...jest.requireActual('@cardano-ibc/tx-builder-runtime/packetLaneTransactions'),
  packetSendCutoff: jest.fn(),
  buildPacketSendBatch: jest.fn(),
  buildPacketAcknowledgementBatch: jest.fn(),
  buildTransferIntentCancellation: jest.fn(),
  buildPacketBalanceCompaction: jest.fn(),
  buildPacketReceive: jest.fn(),
  makeRoomForPacket: jest.fn().mockImplementation((_wallet, _deployment, error) => { throw error; }),
  usableTransferIntent: jest.fn(),
}));
jest.mock('../../query/services/packet-state.service', () => ({ PacketStateService: class {} }));

class Datum {
  index = 0;
  fields: unknown[];
  constructor(port = 'transfer', channel = 'channel-0') {
    this.fields = [port, channel, 'owner', {}, 1n];
  }
}

describe('packet reference collection', () => {
  function fixture(split = false) {
    const ref = (name: string) => ({ txHash: name, outputIndex: 0 });
    const validator = (name: string) => ({ scriptHash: name, address: name, refUtxo: ref(name) });
    const state = validator('state'), batch = validator('batch'), guard = validator('guard');
    const voucher = validator('voucher'), proof = validator('proof'), operation = validator('send');
    const membership = validator('membership');
    const manifest = {
      packetState: {
        state,
        batch,
        guard,
        laneCount: 16,
        ...(split ? { acknowledgementProof: 'shared-store-v1', acknowledgementBatchSize: 2 } : {}),
        configToken: { policyId: 'config', name: 'token' },
        operations: { send: operation },
      },
      validators: { mintVoucher: voucher, verifyProof: proof, ...(split ? { verifyMembership: membership } : {}) },
      hostStateNFT: { policyId: 'host', name: 'token' },
      migration: { registryUnit: 'registrytoken' },
    };
    const data = (unit: string) => ({ ...ref(unit), address: 'data', assets: { lovelace: 5_000_000n, [unit]: 1n }, datum: unit });
    const lucid = {
      LucidImporter: { toText: (value: string) => value },
      getChannelTokenUnit: () => ['channel', '0'],
      getConnectionTokenUnit: () => ['connection', '0'],
      getClientTokenUnit: () => ['client', '0'],
      findUtxoByUnit: jest.fn(async (unit: string) => data(unit)),
      decodeDatum: jest.fn(async (_datum: string, kind: string) => kind === 'channel'
        ? { state: { channel: { connection_hops: ['connection-0'] } } }
        : kind === 'host_state' ? { control: { shutdown: 'MintLocked' } } : { state: { client_id: '07-tendermint-0' } }),
      lucid: { utxosByOutRef: jest.fn(async (refs: Array<{ txHash: string; outputIndex: number }>) => refs.map((entry) => ({ ...entry, address: 'reference', assets: { lovelace: 5_000_000n } }))) },
    };
    const service = new PacketLaneService({ getOrThrow: () => manifest } as any, lucid as any, {} as any, {} as any, {} as any, {} as any);
    return { service, lucid, state, batch, guard, voucher, proof, membership, operation };
  }

  it('fetches common scripts only when the builder requests their identities', async () => {
    const f = fixture();
    const deployment = await f.service.deployment('channel-0');
    expect(f.lucid.lucid.utxosByOutRef.mock.calls).toEqual([[[f.operation.refUtxo]], [[f.proof.refUtxo]]]);
    expect(deployment.scripts.map((u) => u.datum)).toEqual(['configtoken', 'hosttoken', 'registrytoken']);
    expect(deployment.issuanceOpen).toBe(false);
    expect(deployment.membershipVerifier).toBeUndefined();
    expect(deployment.acknowledgementProof).toBeUndefined();
    expect(deployment.proofVerifier.policy).toBe(f.proof.scriptHash);
    await deployment.resolveScriptReferences!([f.batch.scriptHash, f.guard.scriptHash]);
    expect(f.lucid.lucid.utxosByOutRef).toHaveBeenLastCalledWith([f.batch.refUtxo, f.guard.refUtxo]);
    await deployment.resolveScriptReferences!([f.voucher.scriptHash]);
    expect(f.lucid.lucid.utxosByOutRef).toHaveBeenLastCalledWith([f.voucher.refUtxo]);
    await deployment.resolveScriptReferences!([f.state.scriptHash]);
    expect(f.lucid.lucid.utxosByOutRef).toHaveBeenLastCalledWith([f.state.refUtxo]);
  });

  it('loads both pinned verifiers without adding them to the common script pool', async () => {
    const f = fixture(true);
    const deployment = await f.service.deployment('channel-0');
    expect(deployment.acknowledgementProof).toBe('shared-store-v1');
    expect(deployment.membershipVerifier).toEqual({
      policy: f.membership.scriptHash,
      reference: expect.objectContaining(f.membership.refUtxo),
    });
    expect(deployment.proofVerifier.policy).toBe(f.proof.scriptHash);
    expect(deployment.scripts.map((u) => u.datum)).toEqual(['configtoken', 'hosttoken', 'registrytoken']);
    expect(f.lucid.lucid.utxosByOutRef).toHaveBeenCalledWith([f.membership.refUtxo]);
  });

  it('fails when an advertised membership reference is unavailable', async () => {
    const f = fixture(true);
    f.lucid.lucid.utxosByOutRef.mockImplementation(async (refs) =>
      refs[0].txHash === f.membership.refUtxo.txHash ? [] : refs.map((ref) => ({ ...ref, address: 'reference', assets: { lovelace: 5_000_000n } })),
    );
    await expect(f.service.deployment('channel-0')).rejects.toThrow('Missing packet membership verifier reference');
  });

  it('rejects a request for a script outside the pinned deployment', async () => {
    const f = fixture();
    const deployment = await f.service.deployment('channel-0');
    await expect(deployment.resolveScriptReferences!(['unrecognized'])).rejects.toThrow('Unknown packet reference script');
    expect(f.lucid.lucid.utxosByOutRef).toHaveBeenCalledTimes(2);
  });
});

describe('default funded packet batches', () => {
  it('uses the same acknowledgement batch wire fields as Hermes', () => {
    const encoded = PacketBatchCodec.encode(PacketBatchCodec.fromPartial({
      signer: 'a', port_id: 'p', channel_id: 'c',
      acknowledgements: [new Uint8Array([1, 2]), new Uint8Array([3])],
    })).finish();
    expect(Buffer.from(encoded).toString('hex')).toBe('0a01611201701a01632a0201022a0103');
  });
  let service: PacketLaneService;
  let pending: any[];
  let history: any;
  let events: any;
  let complete: jest.SpyInstance;
  const voucherWitness = jest.fn();
  const request = { signer: 'batcher', port_id: 'transfer', channel_id: 'channel-0', intent_tx_hash: 'bb' };
  beforeEach(() => {
    jest.clearAllMocks();
    pending = ['aa', 'bb', 'cc'].map((txHash) => ({ txHash, outputIndex: 0, datum: new Datum() }));
    history = { findIntentSpendingTransaction: jest.fn().mockResolvedValue(null) };
    events = { events: jest.fn().mockResolvedValue([]) };
    const lucid = {
      LucidImporter: { Data: { from: (data: any) => data }, Constr: Datum, fromText: (text: string) => text },
      lucid: { utxosAt: jest.fn(async () => pending) },
      resolveClientAtHeights: jest.fn(async () => ({ clientUtxo: {}, historyWitnesses: [] })),
    };
    service = new PacketLaneService(
      { getOrThrow: () => ({ packetState: { acknowledgementBatchSize: 2 } }) } as any,
      lucid as any,
      {} as any,
      { voucherWitness } as any,
      events,
      history,
    );
    jest.spyOn(service, 'deployment').mockResolvedValue({ guardAddress: 'guard' } as any);
    jest.spyOn(service as any, 'initialize').mockResolvedValue(undefined);
    complete = jest.spyOn(service as any, 'complete').mockImplementation(async (_signer, _name, build: any) => {
      await build(0, 1000, (inputs: Lucid.UTxO[]) => inputs);
      return { type_url: '', value: new Uint8Array([1]) };
    });
    jest.mocked(usableTransferIntent).mockReturnValue(true);
    jest.mocked(buildPacketSendBatch).mockResolvedValue({ tx: {} } as any);
  });

  const acknowledgement = (sequence: bigint, height = 10n) => MsgAcknowledgement.encode(
    MsgAcknowledgement.fromPartial({
      signer: 'batcher',
      packet: { sequence, source_port: 'transfer', source_channel: 'channel-0' },
      acknowledgement: Buffer.from('{"result":"AQ=="}'),
      proof_height: { revision_number: 1n, revision_height: height },
      proof_acked: new Uint8Array([1]),
    }),
  ).finish();

  it('pauses automatic batches and explains why a funded intent is waiting during a drain', async () => {
    jest.mocked(service.deployment).mockResolvedValue({ guardAddress: 'guard', sendCutoff: 1000n } as any);
    await expect(service.batch({ ...request, intent_tx_hash: '' })).resolves.toEqual({ stage: 'idle', intent_tx_hashes: [] });
    await expect(service.batch(request)).rejects.toThrow('Outbound transfers are draining');
    expect(buildPacketSendBatch).not.toHaveBeenCalled();
  });

  it('builds two already ready acknowledgements in one transaction', async () => {
    jest.spyOn(service as any, 'packet').mockReturnValue({});
    jest.spyOn(service as any, 'proof').mockReturnValue({});
    jest.mocked(buildPacketAcknowledgementBatch).mockResolvedValue({ tx: {}, inputs: [] } as any);
    const response = await service.batch({
      ...request, intent_tx_hash: '', acknowledgements: [acknowledgement(1n), acknowledgement(2n)],
    });
    expect(response.stage).toBe('acknowledge');
    expect(buildPacketAcknowledgementBatch).toHaveBeenCalledTimes(1);
    expect(buildPacketSendBatch).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('lets the runtime serialize the Gateway history witness for both acknowledgements', async () => {
    const witness = {
      record: {
        clientToken: { policyId: 'ab'.repeat(28), name: '00' },
        height: { revisionNumber: 1n, revisionHeight: 10n },
        consensusState: { timestamp: 2n, next_validators_hash: 'ab'.repeat(32), root: { hash: 'cd'.repeat(32) } },
        processedTime: 3n, processedHeight: 4n,
      },
      siblings: ['ef'.repeat(32)],
    };
    const lucid = service['lucid'];
    jest.replaceProperty(lucid, 'LucidImporter', Lucid);
    jest.mocked(lucid.resolveClientAtHeights).mockResolvedValue({ clientUtxo: {}, historyWitnesses: [witness] } as any);
    jest.spyOn(service as any, 'proof').mockReturnValue({});
    await service.batch({
      ...request, intent_tx_hash: '', acknowledgements: [acknowledgement(1n), acknowledgement(2n)],
    });
    const [, deployment] = jest.mocked(buildPacketAcknowledgementBatch).mock.calls[0];
    expect(encode(deployment.historyWitness!)).toBe(
      Lucid.Data.to(witness as never, consensusHistoryWitnessSchema(Lucid) as never),
    );
  });

  it('rejects incompatible acknowledgement proof heights before building', async () => {
    await expect(service.batch({
      ...request, intent_tx_hash: '', acknowledgements: [acknowledgement(1n), acknowledgement(2n, 11n)],
    })).rejects.toThrow('incompatible');
    expect(complete).not.toHaveBeenCalled();
  });

  it('does not collect a lone acknowledgement into a batch', async () => {
    await expect(service.batch({
      ...request, intent_tx_hash: '', acknowledgements: [acknowledgement(1n)],
    })).rejects.toThrow('two ready');
    expect(complete).not.toHaveBeenCalled();
  });

  it('cancels an expired funded request without trying to send it', async () => {
    const hash = 'ab'.repeat(32);
    pending = [{ txHash: hash, outputIndex: 0, datum: new Datum() }];
    jest.mocked(usableTransferIntent).mockReturnValue(false);
    const tx = {} as any;
    jest.mocked(buildTransferIntentCancellation).mockResolvedValue(tx);
    await expect(service.cancelIntent('channel-0', hash, 'owner')).resolves.toEqual({
      unsigned_tx: { type_url: '', value: new Uint8Array([1]) },
    });
    expect(buildTransferIntentCancellation).toHaveBeenCalledWith(expect.anything(), expect.anything(), pending[0]);
    expect(buildPacketSendBatch).not.toHaveBeenCalled();
  });

  it('propagates owner authorization failure and does not build a send', async () => {
    const hash = 'ab'.repeat(32);
    pending = [{ txHash: hash, outputIndex: 0, datum: new Datum() }];
    jest.mocked(buildTransferIntentCancellation).mockRejectedValueOnce(new Error('Only the intent owner can cancel'));
    await expect(service.cancelIntent('channel-0', hash, 'stranger')).rejects.toThrow('Only the intent owner');
    expect(buildPacketSendBatch).not.toHaveBeenCalled();
  });

  it('rejects a disappeared request and a request on another channel', async () => {
    const hash = 'ab'.repeat(32);
    pending = [];
    await expect(service.cancelIntent('channel-0', hash, 'owner')).rejects.toThrow('no longer pending');
    pending = [{ txHash: hash, outputIndex: 0, datum: new Datum('transfer', 'channel-1') }];
    await expect(service.cancelIntent('channel-0', hash, 'owner')).rejects.toThrow('no longer pending');
    expect(buildTransferIntentCancellation).not.toHaveBeenCalled();
  });

  it('requires a full output reference when one transaction funded several requests', async () => {
    const hash = 'ab'.repeat(32);
    pending = [0, 1].map((outputIndex) => ({ txHash: hash, outputIndex, datum: new Datum() }));
    await expect(service.cancelIntent('channel-0', hash, 'owner')).rejects.toThrow('Specify the intent output index');
    jest.mocked(buildTransferIntentCancellation).mockResolvedValue({} as any);
    await service.cancelIntent('channel-0', hash, 'owner', 1);
    expect(buildTransferIntentCancellation).toHaveBeenCalledWith(expect.anything(), expect.anything(), pending[1]);
  });

  it('builds evaluated accounting maintenance for the requested lane pair', async () => {
    jest.mocked(buildPacketBalanceCompaction).mockResolvedValue({ tx: {} } as any);
    const response = await service.compactBalances({
      signer: 'operator',
      port_id: 'transfer',
      channel_id: 'channel-0',
      left_lane: 1,
      right_lane: 2,
      left_denoms: ['asset-to-return'],
    });
    expect(response.unsigned_tx.value).toEqual(new Uint8Array([1]));
    expect(buildPacketBalanceCompaction).toHaveBeenCalledWith(expect.anything(), expect.anything(), 1, 2, [
      'asset-to-return',
    ]);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('accepts omitted protobuf defaults for lane zero and automatic compaction', async () => {
    jest.mocked(buildPacketBalanceCompaction).mockResolvedValue({ tx: {} } as any);
    await service.compactBalances({
      signer: 'operator',
      port_id: 'transfer',
      channel_id: 'channel-0',
      right_lane: 1,
    } as any);
    expect(buildPacketBalanceCompaction).toHaveBeenCalledWith(expect.anything(), expect.anything(), 0, 1, undefined);
  });

  it('rejects maintenance outside the transfer application', async () => {
    await expect(
      service.compactBalances({
        signer: 'operator',
        port_id: 'other',
        channel_id: 'channel-0',
        left_lane: 1,
        right_lane: 2,
        left_denoms: [],
      }),
    ).rejects.toThrow('Invalid packet accounting');
    expect(complete).not.toHaveBeenCalled();
  });

  it('prioritizes the requested funded input and bounds the batch to two', async () => {
    const response = await service.batch(request);
    expect(response.stage).toBe('send');
    expect(response.intent_tx_hashes).toEqual(['bb', 'aa']);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('rebuilds one request when two requests exceed evaluation limits', async () => {
    jest.mocked(buildPacketSendBatch).mockRejectedValueOnce(new Error('execution budget exceeded'));
    const response = await service.batch(request);
    expect(response.intent_tx_hashes).toEqual(['bb']);
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it('does not let a malformed unrelated intent block a funded request', async () => {
    pending[0].datum = { invalid: true };
    const response = await service.batch(request);
    expect(response.intent_tx_hashes).toEqual(['bb', 'cc']);
  });

  it('ignores a datum with malformed port and channel fields', async () => {
    pending[0].datum.fields[0] = { malformed: true };
    const response = await service.batch(request);
    expect(response.intent_tx_hashes).toEqual(['bb', 'cc']);
  });

  it('offers cancellation for a blocked deposit and still batches voucher returns', async () => {
    jest.mocked(service.deployment).mockResolvedValue({ guardAddress: 'guard', issuanceOpen: false } as any);
    jest.mocked(usableTransferIntent).mockImplementation((input, deployment) =>
      deployment.issuanceOpen !== false || input.txHash === 'cc',
    );
    await expect(service.batch(request)).rejects.toThrow('owner can cancel');
    const result = await service.batch({ ...request, intent_tx_hash: '' });
    expect(result.intent_tx_hashes).toEqual(['cc']);
  });

  it('requires canonical spending evidence when an intent disappears', async () => {
    pending = [];
    await expect(service.batch(request)).rejects.toThrow('not available in canonical indexed state');
    expect(complete).not.toHaveBeenCalled();
  });

  it('reports the consuming batch so competing builders can recover its events', async () => {
    pending = [];
    history.findIntentSpendingTransaction.mockResolvedValue({ txHash: 'consuming' });
    events.events.mockResolvedValue([
      {
        type: 'send_packet',
        event_attribute: [
          { key: 'intent_tx_hash', value: request.intent_tx_hash },
          { key: 'packet_src_port', value: 'transfer' },
          { key: 'packet_src_channel', value: 'channel-0' },
          { key: 'packet_sequence', value: '1' },
        ],
      },
    ]);
    await expect(service.batch(request)).resolves.toMatchObject({ stage: 'included', included_tx_hash: 'consuming' });
  });

  it.each([
    ['intent_tx_hash', 'other'],
    ['packet_src_channel', 'channel-1'],
    ['packet_src_port', 'other'],
    ['packet_sequence', ''],
  ])('rejects unrelated or incomplete send evidence for %s in both recovery paths', async (key, value) => {
    const hash = 'ab'.repeat(32);
    pending = [];
    history.findIntentSpendingTransaction.mockResolvedValue({ txHash: 'consuming' });
    const attributes = {
      intent_tx_hash: hash,
      packet_src_port: 'transfer',
      packet_src_channel: 'channel-0',
      packet_sequence: '1',
      [key]: value,
    };
    events.events.mockResolvedValue([
      { type: 'send_packet', event_attribute: Object.entries(attributes).map(([key, value]) => ({ key, value })) },
    ]);
    await expect(service.batch({ ...request, intent_tx_hash: hash })).rejects.toThrow('cancelled without sending');
    await expect(service.intentStatus('channel-0', hash)).resolves.toEqual({ stage: 'cancelled' });
    expect(complete).not.toHaveBeenCalled();
  });

  it('does not confuse cancellation with a completed transfer', async () => {
    pending = [];
    history.findIntentSpendingTransaction.mockResolvedValue({ txHash: 'cancellation' });
    await expect(service.batch(request)).rejects.toThrow('cancelled without sending');
  });
  it('tracks only the packet assigned to the requested funded intent', async () => {
    const hash = 'ab'.repeat(32);
    pending = [];
    history.findIntentSpendingTransaction.mockResolvedValue({ txHash: 'batch' });
    events.events.mockResolvedValue([
      {
        type: 'send_packet',
        event_attribute: [
          { key: 'intent_tx_hash', value: 'other' },
          { key: 'packet_sequence', value: '1' },
        ],
      },
      {
        type: 'send_packet',
        event_attribute: [
          { key: 'intent_tx_hash', value: hash },
          { key: 'packet_src_port', value: 'transfer' },
          { key: 'packet_src_channel', value: 'channel-0' },
          { key: 'packet_sequence', value: '2' },
        ],
      },
    ]);
    await expect(service.intentStatus('channel-0', hash)).resolves.toEqual({
      stage: 'sent',
      packetTxHash: 'batch',
      packetSequence: '2',
    });
    pending = [{ txHash: hash }];
    await expect(service.intentStatus('channel-0', hash)).resolves.toEqual({ stage: 'funded' });
  });

  it('does not call intent funding or cancellation a sent packet', async () => {
    const hash = 'ab'.repeat(32);
    pending = [];
    await expect(service.intentStatus('channel-0', hash)).resolves.toEqual({ stage: 'pending' });
    pending = [{ txHash: hash }];
    await expect(service.intentStatus('channel-0', hash)).resolves.toEqual({ stage: 'funded' });
    pending = [];
    history.findIntentSpendingTransaction.mockResolvedValue({ txHash: 'cancel' });
    await expect(service.intentStatus('channel-0', hash)).resolves.toEqual({ stage: 'cancelled' });
  });
  it('discovers browser-funded requests without a user signer or intent hint', async () => {
    const response = await service.batch({ signer: 'relayer-wallet', port_id: 'transfer', channel_id: 'channel-0' });
    expect(response.intent_tx_hashes).toEqual(['aa', 'bb']);
    expect(complete).toHaveBeenCalledWith('relayer-wallet', 'packetBatch', expect.any(Function));
  });

  it('does not initialize idle channels and binds initialization to a funded request', async () => {
    pending = [];
    await expect(service.batch({ ...request, intent_tx_hash: undefined })).resolves.toEqual({
      stage: 'idle',
      intent_tx_hashes: [],
    });
    expect((service as any).initialize).not.toHaveBeenCalled();
    pending = [{ txHash: 'aa', datum: new Datum() }];
    jest.mocked((service as any).initialize).mockResolvedValue({ value: new Uint8Array([1]) });
    await expect(service.batch({ ...request, intent_tx_hash: undefined })).resolves.toMatchObject({
      stage: 'initialize',
      intent_tx_hashes: ['aa'],
    });
  });
  it('drains valid backlog behind a request that passes shape checks but fails script evaluation', async () => {
    jest.mocked(buildPacketSendBatch).mockImplementation(async (_lucid, _deployment, inputs) => {
      if (inputs.some((input) => input.txHash === 'aa'))
        throw new Error('script validation failed for unusable intent');
      return { tx: {} } as any;
    });
    const response = await service.batch({ ...request, intent_tx_hash: '' });
    expect(response.intent_tx_hashes).toEqual(['bb', 'cc']);
    expect(complete).toHaveBeenCalledTimes(3);
    pending = pending.filter((input) => !response.intent_tx_hashes.includes(input.txHash));
    await expect(service.batch({ ...request, intent_tx_hash: '' })).resolves.toMatchObject({ stage: 'idle' });
  });

  it('builds compaction only for the single blocked intent and never reports it as sent', async () => {
    const error = new PacketLaneAccountingCapacityError(1, 'key');
    jest.mocked(buildPacketSendBatch).mockRejectedValue(error);
    jest.mocked(makeRoomForPacket).mockResolvedValueOnce({ tx: {} } as any);
    const response = await service.batch(request);
    expect(response.stage).toEqual('compact');
    expect(response.intent_tx_hashes).toEqual(['bb']);
    expect(makeRoomForPacket).toHaveBeenCalledTimes(1);
    expect(makeRoomForPacket).toHaveBeenCalledWith(expect.anything(), expect.anything(), error, expect.any(Function), pending[1]);
  });

  it('only offers lane compaction for a voucher receive after registration', async () => {
    const error = new PacketLaneAccountingCapacityError(1, 'key');
    jest.mocked(buildPacketReceive).mockRejectedValue(error);
    jest.spyOn(service as any, 'packet').mockReturnValue({});
    jest.spyOn(service as any, 'proof').mockReturnValue({});
    const receive = {
      signer: 'relayer',
      proof_height: { revision_number: 0n, revision_height: 2n },
      packet: {
        sequence: 1n, source_channel: 'channel-7', source_port: 'transfer',
        destination_channel: 'channel-0', destination_port: 'transfer',
        data: Buffer.from(JSON.stringify({ denom: 'uatom', amount: '1' })),
        timeout_timestamp: 10000n,
      },
    } as any;
    voucherWitness.mockResolvedValueOnce(undefined);
    const missing = await service.settle(receive, 'receive').catch((e) => e);
    expect(JSON.parse(missing.getError().message).error.code).toBe('VOUCHER_UNREGISTERED');
    expect(buildPacketReceive).not.toHaveBeenCalled();
    expect(makeRoomForPacket).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();

    voucherWitness.mockResolvedValue({ txHash: 'ac'.repeat(32), outputIndex: 0 });
    jest.mocked(makeRoomForPacket).mockResolvedValueOnce({ tx: {} } as any);
    const maintenance = await service.settle(receive, 'receive');
    expect(voucherWitness).toHaveBeenLastCalledWith('transfer/channel-0/uatom');
    expect(maintenance.unsigned_tx.type_url).toEqual('/ibc.cardano.v1.CompactPacketBalances');
    expect(makeRoomForPacket).toHaveBeenCalledTimes(1);
    await expect(service.settle(receive, 'receive')).rejects.toBe(error);
  });

  it('defers a new asset at accounting capacity and sends an already-accounted asset behind it', async () => {
    jest.mocked(buildPacketSendBatch).mockImplementation(async (_lucid, _deployment, inputs) => {
      if (inputs.some((input) => input.txHash === 'aa')) throw new PacketLaneAccountingCapacityError();
      return { tx: {} } as any;
    });
    const response = await service.batch({ ...request, intent_tx_hash: '' });
    expect(response.intent_tx_hashes).toEqual(['bb', 'cc']);
    expect(complete).toHaveBeenCalledTimes(3);
  });

  it('reports idle without building when every candidate fails complete datum validation', async () => {
    jest.mocked(usableTransferIntent).mockReturnValue(false);
    await expect(service.batch({ ...request, intent_tx_hash: '' })).resolves.toMatchObject({ stage: 'idle' });
    expect(complete).not.toHaveBeenCalled();
  });

  it('bounds evaluation attempts and leaves unusable requests available for owner cancellation', async () => {
    pending = Array.from({ length: 12 }, (_, i) => ({
      txHash: `${i}`.padStart(2, '0'),
      outputIndex: 0,
      datum: new Datum(),
    }));
    jest.mocked(buildPacketSendBatch).mockRejectedValue(new Error('script validation failed'));
    await expect(service.batch({ ...request, intent_tx_hash: '' })).resolves.toMatchObject({ stage: 'idle' });
    expect(complete).toHaveBeenCalledTimes(16);
    expect(pending).toHaveLength(12);
  });
  it('backs off unavailable fee inputs without quarantining otherwise valid requests', async () => {
    jest.mocked(buildPacketSendBatch).mockRejectedValueOnce(new PacketInputsBusyError('reserved'));
    await expect(service.batch({ ...request, intent_tx_hash: '' })).rejects.toThrow('reserved');
    expect(complete).toHaveBeenCalledTimes(1);
    jest.mocked(buildPacketSendBatch).mockResolvedValue({ tx: {} } as any);
    expect((await service.batch({ ...request, intent_tx_hash: '' })).intent_tx_hashes).toEqual(['aa', 'bb']);
  });

  it('propagates infrastructure failures instead of treating healthy requests as unusable', async () => {
    jest.mocked(buildPacketSendBatch).mockRejectedValue(new Error('node connection refused'));
    await expect(service.batch({ ...request, intent_tx_hash: '' })).rejects.toThrow('node connection refused');
  });
  it('advances past a long unusable prefix even when earlier cooldowns expire', async () => {
    pending = Array.from({ length: 64 }, (_, i) => ({
      txHash: `bad-${i.toString().padStart(2, '0')}`,
      outputIndex: 0,
      datum: new Datum(),
    }));
    pending.push({ txHash: 'valid', outputIndex: 0, datum: new Datum() });
    jest.mocked(buildPacketSendBatch).mockImplementation(async (_lucid, _deployment, inputs) => {
      if (inputs.some((input) => input.txHash !== 'valid')) throw new Error('script validation failed');
      return { tx: {} } as any;
    });
    let now = 0;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      for (let pass = 0; pass < 8; pass++) {
        expect((await service.batch({ ...request, intent_tx_hash: '' })).stage).toBe('idle');
        now += 6_000;
      }
      expect((await service.batch({ ...request, intent_tx_hash: '' })).intent_tx_hashes).toEqual(['valid']);
    } finally {
      clock.mockRestore();
    }
  });
});


describe('packet transaction validity', () => {
  it('leaves inclusion time after an old tip and a slow build without using the host clock', async () => {
    const tip = 1_000_000;
    const wallClock = jest.spyOn(Date, 'now').mockReturnValue(tip + 60_000);
    (ogmiosRequest as jest.Mock)
      .mockResolvedValueOnce({ slot: tip / 1000, id: 'tip' })
      .mockResolvedValueOnce([{
        start: { slot: 0 }, parameters: { slotLength: { milliseconds: 1000 }, safeZone: 4320 },
      }]);
    const tx = { validFrom: jest.fn().mockReturnThis(), validTo: jest.fn().mockReturnThis() };
    const complete = jest.fn(async (options) => {
      wallClock.mockReturnValue(tip + 60_000 + 71_000);
      options.validity.apply(tx);
      return { unsignedTxBytes: new Uint8Array([1]) };
    });
    const runner = { runChain: jest.fn(async (options) => ({ value: await options.build({
      availableInputs: (inputs: unknown[]) => inputs, complete,
    }) })) };
    const config = { getOrThrow: (key: string) => key === 'cardanoNetwork' ? 'Preview' : 'http://ogmios' };
    const lucid = { LucidImporter: { SLOT_CONFIG_NETWORK: { Preview: { zeroTime: 0, zeroSlot: 0, slotLength: 1000 } } } };
    const service = new PacketLaneService(config as any, lucid as any, runner as any, {} as any, {} as any, {} as any);
    try {
      await (service as any).complete('signer', 'packetBatch', async () => tx);
      const expiresAt = tx.validTo.mock.calls[0][0];
      expect(tx.validFrom).toHaveBeenCalledWith(tip);
      expect(expiresAt - Date.now()).toBeGreaterThanOrEqual(120_000);
      expect(runner.runChain.mock.calls[0][0].reservation.expiresAt).toBe(expiresAt);
    } finally {
      wallClock.mockRestore();
      jest.resetAllMocks();
    }
  });
});


describe('transfer signer validation', () => {
  it('rejects a wildcard signer before any deployment or wallet lookup', async () => {
    const service = new PacketLaneService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    const deployment = jest.spyOn(service, 'deployment');
    const request = MsgTransfer.fromJSON({
      source_port: 'transfer', source_channel: 'channel-0',
      token: { denom: 'lovelace', amount: '1' },
      sender: 'ab'.repeat(28), receiver: 'cosmos1receiver', signer: '*',
      timeout_timestamp: '4102444800000000000', memo: '',
    });
    await expect(service.admit(request)).rejects.toThrow(/signer/);
    expect(deployment).not.toHaveBeenCalled();
  });
});
