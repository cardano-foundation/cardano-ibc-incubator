//! Read fields from the signed ledger bytes. Never re-encode a CBOR item for hashing.
use crate::{check, invalid};
use cosmwasm_std::StdResult;
use minicbor::{data::Type, Decoder};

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
        check(items.len() < 32768, "too many CBOR fields")?;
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
