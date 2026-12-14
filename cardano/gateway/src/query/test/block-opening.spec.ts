import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { encodeCanonical } from 'cbor';
import { ProbabilisticBlock } from '@cardano-ibc/proto-types/ibc/lightclients/probabilistic/v1/probabilistic';
import { selectBlockOpening } from '../services/block-opening';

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
    const opening = selectBlockOpening(raw);
    expect(opening).toBeDefined();
    expect(createHash('sha256').update(opening!).digest('hex')).toEqual(digest);
    const block = ProbabilisticBlock.fromPartial({ opening_cbor: opening });
    const wire = ProbabilisticBlock.encode(block).finish();
    expect(wire[0]).toEqual((11 << 3) | 2);
    expect(Buffer.from(ProbabilisticBlock.decode(wire).opening_cbor)).toEqual(opening);
  });

  it.each([3, 4])('keeps witnesses for valid pool certificate %d', (kind) => {
    const bodies = [new Map([[4, [[kind]]]])];
    const raw = (invalid: number[]) => encodeCanonical([[], bodies, [Buffer.alloc(100)], {}, invalid]);
    expect(selectBlockOpening(raw([]))).toBeUndefined();
    expect(selectBlockOpening(raw([0]))).toBeDefined();
  });

  it('keeps a full block when inspecting it fails or the digests would cost more', () => {
    expect(selectBlockOpening(Buffer.from([0x85]))).toBeUndefined();
    expect(selectBlockOpening(encodeCanonical([[], [], [], {}, []]))).toBeUndefined();
  });
});
