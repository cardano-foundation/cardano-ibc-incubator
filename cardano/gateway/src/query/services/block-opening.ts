import { Cbor, CborArray, CborTag, CborUInt, LazyCborArray, LazyCborMap } from '@harmoniclabs/cbor';
import { blake2b } from '@noble/hashes/blake2b';

// Transaction body key 4 carries certificates. Conway sets can use tag 258.
function needsPoolSignatures(body: Uint8Array): boolean {
  const parsed = Cbor.parseLazy(body);
  if (!(parsed instanceof LazyCborMap)) throw new Error('Malformed Cardano transaction or certificate');
  // @harmoniclabs/cbor 1.6 exposes "array" at runtime despite declaring "map".
  const fields = parsed.map ?? (parsed as LazyCborMap & { array: LazyCborMap['map'] }).array;
  for (const field of fields) {
    const key = Cbor.parse(field.k);
    if (!(key instanceof CborUInt)) throw new Error('Malformed Cardano transaction or certificate');
    if (key.num !== 4n) continue;
    const value = Cbor.parse(field.v);
    const certs = value instanceof CborTag && value.tag === 258n ? value.data : value;
    if (!(certs instanceof CborArray)) throw new Error('Malformed Cardano transaction or certificate');
    for (const cert of certs.array) {
      if (!(cert instanceof CborArray) || !(cert.array[0] instanceof CborUInt)) throw new Error('Malformed Cardano transaction or certificate');
      const kind = cert.array[0].num;
      if (kind === 3n || kind === 4n) return true;
    }
  }
  return false;
}

function digest(raw: Uint8Array): Buffer {
  return Buffer.concat([Buffer.from([0x58, 32]), blake2b(raw, { dkLen: 32 })]);
}

// Copy the ledger encodings verbatim. Only the witness field varies between
// the digest and the complete component needed to check pool signatures.
export function encodeBlockOpening(raw: Uint8Array): Buffer {
  const { parsed, offset } = Cbor.parseLazyWithOffset(raw);
  if (!(parsed instanceof LazyCborArray) || parsed.array.length !== 5 || offset !== raw.length) {
    throw new Error('Expected one complete Cardano block');
  }
  const [header, bodies, witnesses, auxiliary, invalid] = parsed.array;
  const transactions = Cbor.parseLazy(bodies);
  const indices = Cbor.parse(invalid);
  if (!(transactions instanceof LazyCborArray) || !(indices instanceof CborArray)) {
    throw new Error('Malformed transaction bodies or invalid transaction indices');
  }
  const skip = new Set<number>();
  for (const index of indices.array) {
    if (!(index instanceof CborUInt) || index.num >= BigInt(transactions.array.length) || skip.has(Number(index.num))) {
      throw new Error('Invalid transaction index');
    }
    skip.add(Number(index.num));
  }
  const disclose = transactions.array.some((body, i) => !skip.has(i) && needsPoolSignatures(body));
  return Buffer.concat([
    Buffer.from([0x86, 1]),
    header,
    bodies,
    disclose ? witnesses : digest(witnesses),
    digest(auxiliary),
    invalid,
  ]);
}
