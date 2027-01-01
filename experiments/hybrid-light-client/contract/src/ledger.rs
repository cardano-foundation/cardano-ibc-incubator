//! Read fields from the signed ledger bytes. Never re-encode a CBOR item for hashing.
use crate::{check, invalid};
use cosmwasm_std::StdResult;
use minicbor::{data::Type, Decoder};
use std::borrow::Cow;

const MAX_FIELDS: usize = 32768;

pub type Raw<'a> = &'a [u8];

pub fn item<'a>(d: &mut Decoder<'a>) -> StdResult<Raw<'a>> {
    let start = d.position();
    d.skip().map_err(invalid)?;
    Ok(&d.input()[start..d.position()])
}

pub fn uint(raw: Raw) -> StdResult<u64> {
    Decoder::new(raw).u64().map_err(invalid)
}
pub fn bytes(raw: Raw) -> StdResult<Raw> {
    Decoder::new(raw).bytes().map_err(invalid)
}

// Plutus serialiseData splits long byte strings into chunks of at most
// 64 bytes. Join them only for semantic comparisons. The proof and block
// commitments always hash the original CBOR.
pub fn plutus_bytes(raw: Raw<'_>) -> StdResult<Cow<'_, [u8]>> {
    check(raw.len() <= crate::MAX_PROOF_BYTES, "oversize Plutus bytes")?;
    let mut d = Decoder::new(raw);
    let value = if d.datatype().map_err(invalid)? == Type::BytesIndef {
        // The encoded size also bounds the concatenated payload. Never
        // reserve space based on a CBOR length from an untrusted chunk.
        let mut out = Vec::with_capacity(raw.len());
        for (i, chunk) in d.bytes_iter().map_err(invalid)?.enumerate() {
            let chunk = chunk.map_err(invalid)?;
            check(
                i < MAX_FIELDS && chunk.len() <= 64,
                "invalid Plutus byte chunk",
            )?;
            out.extend_from_slice(chunk);
        }
        Cow::Owned(out)
    } else {
        Cow::Borrowed(d.bytes().map_err(invalid)?)
    };
    check(d.position() == raw.len(), "trailing Plutus bytes")?;
    Ok(value)
}

pub fn tag(raw: Raw) -> StdResult<(u64, Raw)> {
    let mut d = Decoder::new(raw);
    let n = d.tag().map_err(invalid)?.as_u64();
    Ok((n, &raw[d.position()..]))
}

fn sequence(raw: Raw, map: bool) -> StdResult<Vec<Raw>> {
    let mut d = Decoder::new(raw);
    let count = if map {
        d.map().map_err(invalid)?
    } else {
        d.array().map_err(invalid)?
    };
    let mut items = Vec::new();
    let width = if map { 2 } else { 1 };
    loop {
        if let Some(n) = count {
            if items.len() / width == n as usize {
                break;
            }
        } else if d.datatype().map_err(invalid)? == Type::Break {
            d.skip().map_err(invalid)?;
            break;
        }
        check(items.len() < MAX_FIELDS, "too many CBOR fields")?;
        for _ in 0..width {
            items.push(item(&mut d)?)
        }
    }
    check(d.position() == raw.len(), "trailing CBOR")?;
    Ok(items)
}
pub fn array(raw: Raw) -> StdResult<Vec<Raw>> {
    sequence(raw, false)
}
pub fn set(raw: Raw) -> StdResult<Vec<Raw>> {
    if raw.first().map(|v| v >> 5) == Some(6) {
        let (n, v) = tag(raw)?;
        check(n == 258, "invalid ledger set")?;
        array(v)
    } else {
        array(raw)
    }
}
pub fn map(raw: Raw) -> StdResult<Vec<(Raw, Raw)>> {
    Ok(sequence(raw, true)?
        .chunks_exact(2)
        .map(|p| (p[0], p[1]))
        .collect())
}
pub fn fields(raw: Raw) -> StdResult<std::collections::BTreeMap<u64, Raw>> {
    let mut result = std::collections::BTreeMap::new();
    for (key, v) in map(raw)? {
        check(
            result.insert(uint(key)?, v).is_none(),
            "duplicate ledger field",
        )?
    }
    Ok(result)
}

pub fn record(raw: Raw, n: usize) -> StdResult<Vec<Raw>> {
    let raw = if raw.first().map(|x| x >> 5) == Some(6) {
        let (constructor, data) = tag(raw)?;
        check(constructor == 121, "expected constructor zero")?;
        data
    } else {
        raw
    };
    let parts = array(raw)?;
    check(parts.len() == n, "unexpected datum fields")?;
    Ok(parts)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plutus_byte_boundaries() {
        let mut raw = vec![0x5f];
        for _ in 0..2 {
            raw.extend([0x58, 64]);
            raw.extend([42; 64]);
        }
        raw.push(0xff);
        assert_eq!(plutus_bytes(&raw).unwrap().as_ref(), &[42; 128]);
        assert!(matches!(
            plutus_bytes(&[0x41, 42]).unwrap(),
            Cow::Borrowed(_)
        ));
        assert!(bytes(&raw).is_err());
    }

    #[test]
    fn rejects_malformed_or_oversize_chunks() {
        for raw in [
            &[0x5f, 0x41, 42][..],
            &[0x5f, 0x5f, 0xff, 0xff],
            &[0x5f, 0x61, 42, 0xff],
            &[0x5f, 0xff, 0x40],
        ] {
            assert!(plutus_bytes(raw).is_err());
        }
        let mut long = vec![0x5f, 0x58, 65];
        long.extend([42; 65]);
        long.push(0xff);
        assert!(plutus_bytes(&long).is_err());
        let mut many = vec![0x5f];
        many.extend([0x40; MAX_FIELDS + 1]);
        many.push(0xff);
        assert!(plutus_bytes(&many).is_err());
        let mut oversize = vec![0x5f];
        for _ in 0..crate::MAX_PROOF_BYTES / 64 {
            oversize.extend([0x58, 64]);
            oversize.extend([42; 64]);
        }
        oversize.push(0xff);
        assert!(plutus_bytes(&oversize).is_err());
    }
}
