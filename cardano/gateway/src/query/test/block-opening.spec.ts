import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { decodeFirstSync, encodeCanonical } from 'cbor';
import { ProbabilisticBlock } from '@cardano-ibc/proto-types/ibc/lightclients/probabilistic/v1/probabilistic';
import { encodeBlockOpening } from '../services/block-opening';

describe('Cardano block openings', () => {
  it.each([
    ['babbage', '93f43578ef5db90ff362ab8ea01b4226c18e99752ea8f230bb4d75e781a0d660'],
    ['conway', 'f29381208ef978b048ab2ca3ab955f5571826c8e5cbeba3783cdef458d616ace'],
  ])('matches the Go opening for %s including raw CBOR', (era, digest) => {
    const path = resolve(
      __dirname,
      '../../../../../cosmos/cardano-probabilistic-light-client-core/testdata',
      era + '_block.hex',
    );
    const raw = Buffer.from(readFileSync(path, 'utf8').replace(/\s/g, ''), 'hex');
    const opening = encodeBlockOpening(raw);
    expect(createHash('sha256').update(opening).digest('hex')).toEqual(digest);
    const block = ProbabilisticBlock.fromPartial({ block_cbor: opening });
    const wire = ProbabilisticBlock.encode(block).finish();
    expect(wire[0]).toEqual((9 << 3) | 2);
    expect(Buffer.from(ProbabilisticBlock.decode(wire).block_cbor)).toEqual(opening);
  });

  it.each([3, 4])('keeps witnesses for valid pool certificate %d', (kind) => {
    const bodies = [new Map([[4, [[kind]]]])];
    const raw = (invalid: number[]) => encodeCanonical([[], bodies, [Buffer.alloc(100)], {}, invalid]);
    const valid = decodeFirstSync(encodeBlockOpening(raw([])));
    expect(valid[3]).toEqual([Buffer.alloc(100)]);
    expect(valid[4]).toHaveLength(32);
    const skipped = decodeFirstSync(encodeBlockOpening(raw([0])));
    expect(Buffer.isBuffer(skipped[3])).toBe(true);
    expect(skipped[3]).toHaveLength(32);
  });

  it('uses the same opening even for an empty block', () => {
    const raw = encodeCanonical([[], [], [], {}, []]);
    const opening = encodeBlockOpening(raw);
    expect(opening.length).toBeGreaterThan(raw.length);
    const [version, , bodies, witnesses, auxiliary, invalid] = decodeFirstSync(opening);
    expect([version, bodies, invalid]).toEqual([1, [], []]);
    expect(witnesses).toHaveLength(32);
    expect(auxiliary).toHaveLength(32);
  });

  it('fails instead of forwarding an unrecognized block', () => {
    expect(() => encodeBlockOpening(Buffer.from([0x85]))).toThrow();
    expect(() => encodeBlockOpening(encodeCanonical([[], [], [], {}, [0]]))).toThrow();
  });
});
