//! Keep stable pool identities and VRF bindings separate from the per-anchor
//! production, stake and counter data. Rows in both streams have the same
//! deterministic pool ID order. Unchanged registries are shared by checkpoints.
use crate::{
    check, invalid,
    state::{Pool, Snapshot, Table},
};
use cosmwasm_std::{Binary, StdResult};
use minicbor::{Decoder, Encoder};
use num_bigint::{BigInt, Sign};
use num_rational::BigRational;
use std::collections::BTreeMap;

pub fn pack(s: &Snapshot) -> StdResult<(Vec<u8>, Vec<u8>)> {
    let mut keys = Encoder::new(Vec::new());
    let mut data = Encoder::new(Vec::new());
    keys.u32(s.pools.len() as u32).map_err(invalid)?;
    for (id, p) in &s.pools {
        keys.bytes(id).map_err(invalid)?;
        keys.u64(p.first).map_err(invalid)?;
        keys.encode(p.retirement).map_err(invalid)?;
        let mut previous: &[u8] = &[];
        for field in [&p.effective, &p.mark, &p.registered, &p.pending] {
            let key = field.as_deref().unwrap_or_default();
            if previous == key {
                keys.null().map_err(invalid)?;
            } else {
                keys.bytes(key).map_err(invalid)?;
            }
            previous = key;
        }
        data.u64(p.sequence).map_err(invalid)?;
        data.u8(p.history | (u8::from(p.produced) << 5))
            .map_err(invalid)?;
        data.u64(s.table.amounts.get(id).copied().unwrap_or(0))
            .map_err(invalid)?;
        if let Some(q) = &p.credit {
            data.bytes(&q.numer().to_bytes_be().1).map_err(invalid)?;
            data.bytes(&q.denom().to_bytes_be().1).map_err(invalid)?;
        } else {
            data.null().map_err(invalid)?;
        }
    }
    Ok((keys.into_writer(), data.into_writer()))
}

pub fn unpack(keys: &[u8], data: &[u8], s: &mut Snapshot) -> StdResult<()> {
    let mut k = Decoder::new(keys);
    let mut d = Decoder::new(data);
    let mut pools = BTreeMap::new();
    let mut amounts = BTreeMap::new();
    let mut total = 0u64;
    let count = k.u32().map_err(invalid)?;
    check((1..=65536).contains(&count), "invalid registry length")?;
    for _ in 0..count {
        let id = Binary::from(k.bytes().map_err(invalid)?);
        let first = k.u64().map_err(invalid)?;
        let retirement = k.decode().map_err(invalid)?;
        let mut previous = None;
        let mut binding = || -> StdResult<Option<Binary>> {
            if k.datatype().map_err(invalid)? == minicbor::data::Type::Null {
                k.null().map_err(invalid)?;
            } else {
                let key = k.bytes().map_err(invalid)?;
                check(matches!(key.len(), 0 | 32), "bad stored VRF key")?;
                previous = (!key.is_empty()).then(|| Binary::from(key));
            }
            Ok(previous.clone())
        };
        let sequence = d.u64().map_err(invalid)?;
        let flags = d.u8().map_err(invalid)?;
        let amount = d.u64().map_err(invalid)?;
        if amount > 0 {
            amounts.insert(id.clone(), amount);
            total = total
                .checked_add(amount)
                .ok_or_else(|| invalid("stored stake overflow"))?;
        }
        let credit = if d.datatype().map_err(invalid)? == minicbor::data::Type::Null {
            d.null().map_err(invalid)?;
            None
        } else {
            let n = BigInt::from_bytes_be(Sign::Plus, d.bytes().map_err(invalid)?);
            let denom = BigInt::from_bytes_be(Sign::Plus, d.bytes().map_err(invalid)?);
            check(
                n > BigInt::default() && n <= denom,
                "bad stored settlement credit",
            )?;
            Some(BigRational::new_raw(n, denom))
        };
        let p = Pool {
            effective: binding()?,
            mark: binding()?,
            registered: binding()?,
            pending: binding()?,
            first,
            retirement,
            sequence,
            produced: flags & 32 != 0,
            history: flags & 31,
            credit,
        };
        check(
            id.len() == 28 && pools.insert(id, p).is_none(),
            "invalid stored pool ID",
        )?;
    }
    check(
        total > 0 && k.position() == keys.len() && d.position() == data.len(),
        "invalid stored registry",
    )?;
    s.pools = pools;
    s.table = Table { amounts, total };
    Ok(())
}
