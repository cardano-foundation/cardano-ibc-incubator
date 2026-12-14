import { Cbor, CborArray, CborTag, CborUInt, LazyCborArray, LazyCborMap } from '@harmoniclabs/cbor';
import { blake2b } from '@noble/hashes/blake2b';

// Transaction body key 4 carries certificates. Conway sets can use tag 258.
function needsPoolSignatures(body: Uint8Array): boolean {
  const parsed = Cbor.parseLazy(body);
  if (!(parsed instanceof LazyCborMap)) return true;
  // @harmoniclabs/cbor 1.6 exposes "array" at runtime despite declaring "map".
  const fields = parsed.map ?? (parsed as LazyCborMap & { array: LazyCborMap['map'] }).array;
  for (const field of fields) {
    const key = Cbor.parse(field.k);
    if (!(key instanceof CborUInt)) return true;
    if (key.num !== 4n) continue;
    const value = Cbor.parse(field.v);
    const certs = value instanceof CborTag && value.tag === 258n ? value.data : value;
    if (!(certs instanceof CborArray)) return true;
    for (const cert of certs.array) {
      if (!(cert instanceof CborArray) || !(cert.array[0] instanceof CborUInt)) return true;
      const kind = cert.array[0].num;
      if (kind === 3n || kind === 4n) return true;
    }
  }
  return false;
}

// Preserve the original CBOR for every committed component. A full block is
// always the fallback when local inspection cannot establish eligibility.
export function selectBlockOpening(raw: Uint8Array): Buffer | undefined {
  try {
    const { parsed, offset } = Cbor.parseLazyWithOffset(raw);
    if (!(parsed instanceof LazyCborArray) || parsed.array.length !== 5 || offset !== raw.length) return;
    const [header, bodies, witnesses, auxiliary, invalid] = parsed.array;
    // Array and version, followed by two 32-byte CBOR byte strings plus the disclosed fields.
    if (70 + header.length + bodies.length + invalid.length >= raw.length) return;
    const transactions = Cbor.parseLazy(bodies);
    const indices = Cbor.parse(invalid);
    if (!(transactions instanceof LazyCborArray) || !(indices instanceof CborArray)) return;
    const skip = new Set<number>();
    for (const index of indices.array) {
      if (!(index instanceof CborUInt) || index.num >= BigInt(transactions.array.length)) return;
      skip.add(Number(index.num));
    }
    if (transactions.array.some((body, i) => !skip.has(i) && needsPoolSignatures(body))) return;
    const digestPrefix = Buffer.from([0x58, 32]);
    return Buffer.concat([
      Buffer.from([0x86, 1]),
      header,
      bodies,
      digestPrefix,
      blake2b(witnesses, { dkLen: 32 }),
      digestPrefix,
      blake2b(auxiliary, { dkLen: 32 }),
      invalid,
    ]);
  } catch {
    return undefined;
  }
}
