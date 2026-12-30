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
        keys.encode(p.first).map_err(invalid)?;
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
        let first = k.decode().map_err(invalid)?;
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        state::{Nonce, Point},
        transactions::{Bridge, Out},
    };

    #[test]
    fn registration_age_survives_retirement_and_storage() {
        let key = Binary::from([7; 32]);
        let mut snapshot = Snapshot {
            path: vec![],
            point: Point {
                epoch: 1,
                slot: 20_000_000,
                height: 100,
                hash: key.clone(),
            },
            nonce: Nonce {
                epoch: key.clone(),
                candidate: key.clone(),
                evolving: key.clone(),
                last_block: key.clone(),
                last_epoch: key.clone(),
            },
            pools: BTreeMap::new(),
            table: Table::default(),
            bridge: Bridge {
                host: Out(key.clone(), 0),
                root: key.clone(),
                lanes: vec![],
            },
        };
        let zero = Binary::from([1; 28]);
        let older = Binary::from([2; 28]);
        let placeholder = Binary::from([3; 28]);
        let new = Binary::from([4; 28]);
        for (id, first) in [(&zero, 0), (&older, 123)] {
            let p = snapshot.pools.entry(id.clone()).or_default();
            p.register(key.clone(), first);
            p.retirement = Some(2);
        }
        let table = Table {
            amounts: BTreeMap::from([(placeholder.clone(), 10)]),
            total: 10,
        };
        snapshot.rollover(2, table).unwrap();
        let (keys, rows) = pack(&snapshot).unwrap();
        snapshot.pools.clear();
        unpack(&keys, &rows, &mut snapshot).unwrap();

        assert_eq!(snapshot.pools[&placeholder].first, None);
        assert!(!snapshot.pools.contains_key(&new));
        let slot = snapshot.point.slot;
        for (id, expected) in [(zero, 0), (older, 123), (placeholder, slot), (new, slot)] {
            let p = snapshot.pools.entry(id).or_default();
            assert!(p.registered.is_none());
            p.register(key.clone(), slot);
            p.register(key.clone(), slot + 1);
            assert_eq!(p.first, Some(expected));
        }
    }
}
