import { encodePacketCursor } from '../helpers/packet-pagination';
import { createHash } from 'node:crypto';
import { PacketService } from '../services/packet.service';

describe('default transfer packet queries', () => {
  const request = { port_id: 'transfer', channel_id: 'channel-0', sequence: 3n };
  const height = { revision_number: 0n, revision_height: 42n };
  const encodedProof = Buffer.from([1, 2, 3]);
  const ack = Buffer.from('{"result":"AQ=="}');
  const proof = jest.fn();
  const entries = jest.fn();
  const service = new PacketService(
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    { proof, entries } as any,
  );
  beforeEach(() => jest.clearAllMocks());

  it('returns the raw packet commitment and lane proof at the requested height', async () => {
    proof.mockResolvedValue({ value: 'ab'.repeat(32), proof: encodedProof, proof_height: height });
    await expect(service.queryPacketCommitment(request, { queryHeight: 42n })).resolves.toEqual({
      commitment: Buffer.from('ab'.repeat(32), 'hex'),
      proof: encodedProof,
      proof_height: height,
    });
    expect(proof).toHaveBeenCalledWith('transfer', 'channel-0', 3n, 'commitments', 42n);
  });

  it('returns the acknowledgement preimage while proving its lane commitment', async () => {
    proof.mockResolvedValue({
      value: createHash('sha256').update(ack).digest('hex'),
      proof: encodedProof,
      proof_height: height,
    });
    await expect(service.queryPacketAcknowledgement(request, { queryHeight: 42n })).resolves.toEqual({
      acknowledgement: ack,
      proof: encodedProof,
      proof_height: height,
    });
    expect(proof).toHaveBeenCalledWith('transfer', 'channel-0', 3n, 'acks', 42n);
  });

  it('returns the exact voucher limit error and rejects unknown commitments', async () => {
    const error = Buffer.from('{"error":"Cardano voucher mint limit exceeded"}');
    proof.mockResolvedValueOnce({
      value: createHash('sha256').update(error).digest('hex'),
      proof: encodedProof,
      proof_height: height,
    });
    await expect(service.queryPacketAcknowledgement(request)).resolves.toEqual({
      acknowledgement: error,
      proof: encodedProof,
      proof_height: height,
    });
    proof.mockResolvedValueOnce({ value: 'ab'.repeat(32) });
    await expect(service.queryPacketAcknowledgement(request)).rejects.toThrow('Acknowledgement preimage unavailable');
  });

  it('uses a receipt absence proof without reading legacy channel state', async () => {
    proof.mockResolvedValue({ value: undefined, proof: encodedProof, proof_height: height });
    await expect(service.queryPacketReceipt(request, { queryHeight: 42n })).resolves.toEqual({
      received: false,
      proof: encodedProof,
      proof_height: height,
    });
    expect(proof).toHaveBeenCalledWith('transfer', 'channel-0', 3n, 'receipts', 42n);
  });

  it('passes pagination to the index rather than listing history first', async () => {
    entries.mockResolvedValue({ entries: new Map([[8n, 'ab']]), height, total: 1000, hasMore: true, blockHash: 'ab'.repeat(32) });
    const result = await service.queryPacketAcknowledgements({ port_id: 'transfer', channel_id: 'channel-0', pagination: { offset: 7n, limit: 1n, count_total: true } } as any);
    expect(entries).toHaveBeenCalledWith('transfer', 'channel-0', 'acks', undefined, { offset: 7, limit: 1, reverse: false, sequences: undefined, after: undefined, blockHash: undefined });
    expect(result.acknowledgements[0].sequence).toBe(8n);
    expect(result.pagination).toEqual({ next_key: encodePacketCursor({ scope: 'acks/transfer/channel-0/*', reverse: false, sequence: '8', height: '42', blockHash: 'ab'.repeat(32) }), total: 1000n });
  });

  it('checks requested unreceived sequences with point lookups', async () => {
    entries.mockResolvedValue({ entries: new Map([[1n, '01']]), height });
    expect((await service.queryUnreceivedPackets({ port_id: 'transfer', channel_id: 'channel-0', packet_commitment_sequences: [1n, 33n] })).sequences).toEqual([33n]);
    expect(entries).toHaveBeenCalledWith('transfer', 'channel-0', 'receipts', undefined, { sequences: [1n, 33n] });
  });
});
