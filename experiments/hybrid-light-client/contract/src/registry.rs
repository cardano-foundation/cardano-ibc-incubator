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
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    ops::Range,
};

// Pool IDs are in byte order. A page holds at most 64 complete binding
// records, including the last ID in the index. The rows use the same order.
const PAGE: usize = 64;

#[derive(Serialize, Deserialize)]
pub struct Index {
    count: usize,
    pub ends: Vec<Binary>,
}

pub struct Registry {
    pub index: Index,
    pub bindings: Vec<Vec<u8>>,
    pub rows: Vec<u8>,
}

impl Registry {
    pub fn id(&self) -> Binary {
        use blake2::{digest::consts::U32, Blake2b, Digest};
        let mut hash = Blake2b::<U32>::new();
        for page in &self.bindings {
            hash.update(page);
        }
        Binary::from(hash.finalize().as_slice())
    }
}

// Only the production flag and operational certificate sequence can change
// in a compact opening without pool witnesses inside a single epoch.
pub struct Source {
    pub binding: Vec<u8>,
    data: Vec<u8>,
    edits: Vec<(Binary, Range<usize>)>,
}

fn counters(e: &mut Encoder<Vec<u8>>, p: &Pool) -> StdResult<()> {
    e.u64(p.sequence).map_err(invalid)?;
    e.u8(p.history | (u8::from(p.produced) << 5))
        .map_err(invalid)?;
    Ok(())
}

impl Source {
    pub fn updated(&self, s: &Snapshot) -> StdResult<Vec<u8>> {
        check(
            self.edits.len() == s.pools.len(),
            "unexpected registry mutation",
        )?;
        let mut data = Encoder::new(Vec::with_capacity(self.data.len()));
        let mut cursor = 0;
        for (id, range) in &self.edits {
            data.writer_mut()
                .extend_from_slice(&self.data[cursor..range.start]);
            counters(
                &mut data,
                s.pools.get(id).ok_or_else(|| invalid("missing pool"))?,
            )?;
            cursor = range.end;
        }
        data.writer_mut().extend_from_slice(&self.data[cursor..]);
        Ok(data.into_writer())
    }
}

pub fn pack(s: &Snapshot) -> StdResult<Registry> {
    check(s.source.is_none(), "cannot repack a partial registry")?;
    let count = s.pools.len();
    let mut index = Index {
        count,
        ends: Vec::new(),
    };
    let mut bindings = Vec::new();
    let mut keys = Encoder::new(Vec::new());
    let mut data = Encoder::new(Vec::new());
    for (i, (id, p)) in s.pools.iter().enumerate() {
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
        if (i + 1) % PAGE == 0 || i + 1 == count {
            index.ends.push(id.clone());
            bindings.push(std::mem::take(keys.writer_mut()));
        }
        counters(&mut data, p)?;
        data.u64(s.table.amounts.get(id).copied().unwrap_or(0))
            .map_err(invalid)?;
        if let Some(q) = &p.credit {
            data.bytes(&q.numer().to_bytes_be().1).map_err(invalid)?;
            data.bytes(&q.denom().to_bytes_be().1).map_err(invalid)?;
        } else {
            data.null().map_err(invalid)?;
        }
    }
    Ok(Registry {
        index,
        bindings,
        rows: data.into_writer(),
    })
}

fn pool(k: &mut Decoder, keep: bool) -> StdResult<Pool> {
    let first = k.decode().map_err(invalid)?;
    let retirement = k.decode().map_err(invalid)?;
    let mut previous = None;
    let mut binding = || -> StdResult<Option<Binary>> {
        if k.datatype().map_err(invalid)? == minicbor::data::Type::Null {
            k.null().map_err(invalid)?;
        } else {
            let key = k.bytes().map_err(invalid)?;
            check(matches!(key.len(), 0 | 32), "bad stored VRF key")?;
            previous = (keep && !key.is_empty()).then(|| Binary::from(key));
        }
        Ok(previous.clone())
    };
    Ok(Pool {
        effective: binding()?,
        mark: binding()?,
        registered: binding()?,
        pending: binding()?,
        first,
        retirement,
        ..Pool::default()
    })
}

pub fn unpack(
    index: &Index,
    mut page: impl FnMut(usize) -> StdResult<Vec<u8>>,
    binding: Vec<u8>,
    data: Vec<u8>,
    s: &mut Snapshot,
    selected: Option<&BTreeSet<Binary>>,
) -> StdResult<()> {
    check(
        (1..=65536).contains(&index.count) && index.ends.len() == index.count.div_ceil(PAGE),
        "invalid registry length",
    )?;
    let mut d = Decoder::new(&data);
    let mut pools = BTreeMap::new();
    let mut amounts = BTreeMap::new();
    let mut edits = Vec::new();
    let mut total = 0u64;
    let mut wanted = selected.into_iter().flatten().peekable();
    let mut lower: &[u8] = &[];
    for (i, end) in index.ends.iter().enumerate() {
        check(
            end.len() == 28 && end.as_slice() > lower,
            "invalid registry index",
        )?;
        let load = selected.is_none() || wanted.peek().is_some_and(|id| *id <= end);
        let raw = if load { page(i)? } else { Vec::new() };
        let mut k = Decoder::new(&raw);
        let mut previous = lower;
        for _ in 0..PAGE.min(index.count - i * PAGE) {
            let start = d.position();
            let sequence = d.u64().map_err(invalid)?;
            let flags = d.u8().map_err(invalid)?;
            let range = start..d.position();
            let amount = d.u64().map_err(invalid)?;
            // Every pool contributes to the denominator, even on skipped pages.
            total = total
                .checked_add(amount)
                .ok_or_else(|| invalid("stored stake overflow"))?;
            let credit = if d.datatype().map_err(invalid)? == minicbor::data::Type::Null {
                d.null().map_err(invalid)?;
                None
            } else {
                let n = d.bytes().map_err(invalid)?;
                let denom = d.bytes().map_err(invalid)?;
                // pack emits unsigned big-endian magnitudes without leading zeroes.
                check(
                    n.first().is_some_and(|v| *v != 0)
                        && denom.first().is_some_and(|v| *v != 0)
                        && (n.len(), n) <= (denom.len(), denom),
                    "bad stored settlement credit",
                )?;
                Some((n, denom))
            };
            if !load {
                continue;
            }
            let id = k.bytes().map_err(invalid)?;
            check(id.len() == 28 && id > previous, "invalid stored pool ID")?;
            previous = id;
            let keep = selected.is_none() || wanted.peek().is_some_and(|v| v.as_slice() == id);
            let mut p = pool(&mut k, keep)?;
            if !keep {
                continue;
            }
            let id = Binary::from(id);
            if selected.is_some() {
                wanted.next();
                edits.push((id.clone(), range));
            }
            if amount > 0 {
                amounts.insert(id.clone(), amount);
            }
            p.sequence = sequence;
            p.history = flags & 31;
            p.produced = flags & 32 != 0;
            p.credit = credit.map(|(n, denom)| {
                BigRational::new_raw(
                    BigInt::from_bytes_be(Sign::Plus, n),
                    BigInt::from_bytes_be(Sign::Plus, denom),
                )
            });
            pools.insert(id, p);
        }
        if load {
            check(
                previous == end.as_slice() && k.position() == raw.len(),
                "bad registry page",
            )?;
        }
        lower = end.as_slice();
    }
    check(
        total > 0 && d.position() == data.len(),
        "invalid stored registry",
    )?;
    check(wanted.next().is_none(), "unknown producer")?;
    s.pools = pools;
    s.table = Table { amounts, total };
    s.source = selected.map(|_| {
        std::rc::Rc::new(Source {
            binding,
            data,
            edits,
        })
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        state::{Nonce, Point},
        transactions::{Bridge, Out},
    };

    fn snapshot() -> Snapshot {
        let key = Binary::from([7; 32]);
        Snapshot {
            source: None,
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
        }
    }

    #[test]
    fn page_boundaries_and_counter_growth_match_full_encoding() {
        let mut full = snapshot();
        let id = |i: usize| {
            let mut key = [0; 28];
            key[..4].copy_from_slice(&(i as u32).to_be_bytes());
            Binary::from(key)
        };
        for i in 0..=3 * PAGE {
            let key = id(i);
            let p = full.pools.entry(key.clone()).or_default();
            p.register(Binary::from([i as u8; 32]), i as u64);
            p.sequence = 23;
            p.credit = Some(BigRational::new(1.into(), 200.into()));
            full.table.amounts.insert(key, i as u64 + 1);
            full.table.total += i as u64 + 1;
        }
        let selected = BTreeSet::from([id(PAGE - 1), id(PAGE), id(3 * PAGE)]);
        let r = pack(&full).unwrap();
        let mut partial = snapshot();
        let mut pages = Vec::new();
        unpack(
            &r.index,
            |i| {
                pages.push(i);
                Ok(r.bindings[i].clone())
            },
            vec![],
            r.rows.clone(),
            &mut partial,
            Some(&selected),
        )
        .unwrap();
        assert_eq!(pages, [0, 1, 3]);
        assert_eq!(partial.table.total, full.table.total);
        assert_eq!(partial.pools.len(), selected.len());
        for id in selected {
            assert_eq!(partial.credit(&id), full.credit(&id));
            for state in [&mut partial, &mut full] {
                let p = state.pools.get_mut(&id).unwrap();
                // Both fields grow to two CBOR bytes.
                p.sequence += 1;
                p.produced = true;
            }
        }
        let updated = partial.source.as_ref().unwrap().updated(&partial).unwrap();
        assert_eq!(updated, pack(&full).unwrap().rows);
        assert!(partial.rollover(2, Table::default()).is_err());
        let unknown = BTreeSet::from([id(3 * PAGE + 1)]);
        assert!(unpack(
            &r.index,
            |i| Ok(r.bindings[i].clone()),
            vec![],
            r.rows,
            &mut partial,
            Some(&unknown)
        )
        .is_err());
    }

    #[test]
    fn pruning_keeps_shared_pages_until_last_reference() {
        use crate::store::{discard, load_registry, save_registry};
        use cosmwasm_std::Storage;
        let mut storage = cosmwasm_std::testing::MockStorage::new();
        let mut state = snapshot();
        let id = Binary::from([1; 28]);
        state.pools.insert(id.clone(), Pool::default());
        state.table.amounts.insert(id.clone(), 1);
        state.table.total = 1;
        save_registry(&mut storage, "", "a", &state).unwrap();
        load_registry(&storage, "", "a", &mut state, Some(&BTreeSet::from([id]))).unwrap();
        save_registry(&mut storage, "", "b", &state).unwrap();
        discard(&mut storage, "", "a").unwrap();
        load_registry(&storage, "", "b", &mut state, None).unwrap();
        assert_eq!(state.table.total, 1);
        discard(&mut storage, "", "b").unwrap();
        let name = format!("registry/{}", hex::encode(pack(&state).unwrap().id()));
        for suffix in ["", "/0", "/refs", "/refs/0"] {
            assert!(storage.get(format!("{name}{suffix}").as_bytes()).is_none());
        }
    }

    #[test]
    fn rollover_credit_matches_rational_cap() {
        let key = Binary::from([1; 28]);
        for (amount, total) in [
            (1, 201),
            (1, 200),
            (1, 199),
            (u64::MAX / 200, u64::MAX),
            (u64::MAX / 200 + 1, u64::MAX),
        ] {
            for previous in [None, Some(BigRational::new(1.into(), 1000.into()))] {
                let mut snap = snapshot();
                snap.pools.entry(key.clone()).or_default().credit = previous.clone();
                snap.table.amounts.insert(key.clone(), amount);
                snap.table.total = total;
                let cap = previous.unwrap_or_default() + BigRational::new(1.into(), 200.into());
                let expected = cap.min(BigRational::new(amount.into(), total.into()));
                snap.rollover(2, Table::default()).unwrap();
                assert_eq!(snap.pools[&key].credit.as_ref(), Some(&expected));
            }
        }
    }

    #[test]
    fn registration_age_survives_retirement_and_storage() {
        let key = Binary::from([7; 32]);
        let mut snapshot = snapshot();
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
        let r = pack(&snapshot).unwrap();
        snapshot.pools.clear();
        unpack(
            &r.index,
            |i| Ok(r.bindings[i].clone()),
            vec![],
            r.rows,
            &mut snapshot,
            None,
        )
        .unwrap();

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
