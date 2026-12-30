use crate::{
    check, invalid,
    stake::{self, Anchor, Certified},
    transactions::Bridge,
};
use blake2::{Blake2s256, Digest};
use cosmwasm_std::{Binary, StdResult};
use num_rational::BigRational;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use time::{Date, OffsetDateTime};

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Rules {
    // On creation this comes from the bootstrap. Thereafter the separate
    // schedule record supplies it, including on subject/substitute recovery.
    #[cfg(feature = "arbitrary-era")]
    #[serde(default, skip_serializing)]
    pub arbitrary_epoch: u64,
    pub chain: String,
    pub start_ns: u64,
    pub slot_ns: u64,
    pub first_epoch: u64,
    pub first_slot: u64,
    pub epoch_slots: u64,
    pub window: u64,
    pub kes_slots: u64,
    pub max_kes: u64,
    pub active_num: u64,
    pub active_den: u64,
    pub trusting_ns: u64,
    pub drift_ns: u64,
    pub host_policy: Binary,
    pub host_name: Binary,
    pub lane_policy: Binary,
}

impl Rules {
    pub fn validate(&self) -> StdResult<()> {
        check(
            !self.chain.is_empty()
                && self.chain.len() <= 50
                && self.start_ns > 0
                && self.slot_ns > 0
                && self.epoch_slots > 0
                && self.window > 0
                && self.window < self.epoch_slots
                && self.kes_slots > 0
                && (1..=64).contains(&self.max_kes)
                && self.active_num > 0
                && self.active_num <= self.active_den
                && self.trusting_ns > self.drift_ns
                && self.drift_ns > 0
                && self.host_policy.len() == 28
                && (1..=32).contains(&self.host_name.len())
                && self.lane_policy.len() == 28
                && self.host_policy != self.lane_policy,
            "invalid network rules",
        )
    }
    pub fn timestamp(&self, slot: u64) -> StdResult<u64> {
        slot.checked_mul(self.slot_ns)
            .and_then(|x| self.start_ns.checked_add(x))
            .ok_or_else(|| invalid("timestamp overflow"))
    }
    pub fn epoch(&self, slot: u64) -> StdResult<u64> {
        slot.checked_sub(self.first_slot)
            .and_then(|n| self.first_epoch.checked_add(n / self.epoch_slots))
            .ok_or_else(|| invalid("epoch outside schedule"))
    }
    pub fn fresh(&self, slot: u64, now: u64) -> StdResult<bool> {
        let t = self.timestamp(slot)?;
        Ok(t <= now.saturating_add(self.drift_ns) && t.saturating_add(self.trusting_ns) > now)
    }
}

// The stake distribution authenticates amounts only. VRF bindings and registration
// age come from the trusted checkpoint and the certificates in later bodies.
#[derive(Clone, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct Pool {
    pub effective: Option<Binary>,
    pub mark: Option<Binary>,
    pub registered: Option<Binary>,
    // Stake alone supplies no registration age. Slot zero is a known age.
    pub first: Option<u64>,
    #[serde(default)]
    pub pending: Option<Binary>,
    #[serde(default)]
    pub retirement: Option<u64>,
    #[serde(default)]
    pub sequence: u64,
    #[serde(default)]
    pub produced: bool,
    #[serde(default)]
    pub history: u8,
    #[serde(skip)]
    pub credit: Option<BigRational>,
}

impl Pool {
    pub fn register(&mut self, key: Binary, slot: u64) {
        self.first.get_or_insert(slot);
        if self.registered.is_none() {
            self.registered = Some(key);
            self.pending = None;
        } else {
            self.pending = Some(key);
        }
        self.retirement = None;
    }
}

#[derive(Clone, Serialize, Deserialize, Default)]
pub struct Table {
    pub amounts: BTreeMap<Binary, u64>,
    pub total: u64,
}
#[derive(Deserialize)]
pub struct Row {
    pub pool: Binary,
    pub amount: u64,
}

impl Table {
    pub fn build(rows: Vec<Row>, root: &Binary) -> StdResult<Self> {
        check(!rows.is_empty() && rows.len() <= 5376, "stake table size")?;
        let mut amounts = BTreeMap::new();
        let mut total = 0u64;
        let mut peaks: Vec<(u32, Vec<u8>)> = Vec::new();
        let mut previous = String::new();
        for row in rows {
            check(row.pool.len() == 28 && row.amount > 0, "bad stake row")?;
            let name = bech32::encode::<bech32::Bech32>(
                bech32::Hrp::parse("pool").map_err(invalid)?,
                &row.pool,
            )
            .map_err(invalid)?;
            check(
                name > previous,
                "stake rows must be unique and in pool ID order",
            )?;
            total = total
                .checked_add(row.amount)
                .ok_or_else(|| invalid("stake overflow"))?;
            amounts.insert(row.pool, row.amount);
            let mut node = format!("{}{}", name, row.amount).into_bytes();
            previous = name;
            let mut height = 0;
            while peaks.last().is_some_and(|p| p.0 == height) {
                let (_, left) = peaks.pop().ok_or_else(|| invalid("missing stake peak"))?;
                node = merge(&left, &node);
                height += 1;
            }
            peaks.push((height, node));
        }
        let (_, mut result) = peaks.pop().ok_or_else(|| invalid("missing stake root"))?;
        for (_, peak) in peaks.into_iter().rev() {
            result = merge(&result, &peak);
        }
        check(
            result == root.as_slice(),
            "stake table differs from certified root",
        )?;
        Ok(Self { amounts, total })
    }
    fn share(&self, id: &Binary) -> BigRational {
        self.fraction(self.amounts.get(id).copied().unwrap_or(0))
    }
    fn fraction(&self, amount: u64) -> BigRational {
        // Both operands fit in u64. Reduce before widening for settlement math.
        let divisor = num_integer::Integer::gcd(&amount, &self.total);
        BigRational::new_raw((amount / divisor).into(), (self.total / divisor).into())
    }
}
fn merge(left: &[u8], right: &[u8]) -> Vec<u8> {
    Blake2s256::new()
        .chain_update(left)
        .chain_update(right)
        .finalize()
        .to_vec()
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
pub struct Point {
    pub height: u64,
    pub slot: u64,
    pub hash: Binary,
    pub epoch: u64,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Nonce {
    pub epoch: Binary,
    pub evolving: Binary,
    pub candidate: Binary,
    pub last_block: Binary,
    pub last_epoch: Binary,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Snapshot {
    // Present only during a direct update which cannot change pool bindings.
    #[serde(skip)]
    pub source: Option<std::rc::Rc<crate::registry::Source>>,
    // Only the authenticated prefix through this anchor can prove a fork.
    pub path: Vec<Binary>,
    pub point: Point,
    pub nonce: Nonce,
    #[serde(skip)]
    pub pools: BTreeMap<Binary, Pool>,
    #[serde(skip)]
    pub table: Table,
    pub bridge: Bridge,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Client {
    pub rules: Rules,
    pub head: Point,
    pub generation: u64,
    pub frozen: bool,
    pub anchor: Anchor,
    pub next_root: Option<Binary>,
    pub next_ready: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Bootstrap {
    pub rules: Rules,
    pub point: Point,
    pub nonce: Nonce,
    pub pools: Vec<(Binary, u64, Binding)>,
    pub certificate: Binary,
    pub anchor: Anchor,
}

// The same key usually appears in all three registry views. Carry it
// once for stable pools and use an explicit record during a transition.
#[derive(Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum Binding {
    Stable(Binary, u64, u64, u8, bool),
    Transition(Pool),
}

impl Bootstrap {
    pub fn initialize(
        self,
        deps: cosmwasm_std::Deps<crate::Crypto>,
        bridge: Bridge,
        now: u64,
    ) -> StdResult<(Client, Snapshot, Certified)> {
        let r = &self.rules;
        r.validate()?;
        bridge.validate()?;
        let n = &self.nonce;
        check(
            self.point.height > 0
                && self.point.hash.len() == 32
                && r.epoch(self.point.slot)? == self.point.epoch
                && r.fresh(self.point.slot, now)?
                && self.anchor.epoch.checked_add(1) == Some(self.point.epoch)
                && self.anchor.valid()
                && n.epoch.len() == 32
                && [&n.evolving, &n.candidate, &n.last_block, &n.last_epoch]
                    .iter()
                    .all(|v| v.is_empty() || v.len() == 32),
            "invalid bootstrap cursor",
        )?;
        let mut stake = Vec::new();
        check(
            !self.pools.is_empty() && self.pools.len() <= 65536,
            "invalid pool registry size",
        )?;
        let mut pools = BTreeMap::new();
        for (id, amount, binding) in self.pools {
            let pool = match binding {
                Binding::Stable(vrf, first, sequence, history, produced) => Pool {
                    mark: Some(vrf.clone()),
                    effective: Some(vrf.clone()),
                    registered: Some(vrf),
                    first: Some(first),
                    sequence,
                    history,
                    produced,
                    ..Pool::default()
                },
                Binding::Transition(pool) => pool,
            };
            if amount > 0 {
                stake.push(Row {
                    pool: id.clone(),
                    amount,
                });
            }
            let bindings = [&pool.registered, &pool.effective, &pool.mark, &pool.pending];
            let valid_age = match pool.first {
                Some(slot) => slot <= self.point.slot,
                None => {
                    bindings.iter().all(|v| v.is_none())
                        && pool.retirement.is_none()
                        && pool.history == 0
                        && !pool.produced
                        && pool.sequence == 0
                }
            };
            check(
                id.len() == 28
                    && valid_age
                    && pool.history < 32
                    && bindings
                        .iter()
                        .all(|v| v.as_ref().is_none_or(|v| v.len() == 32))
                    && pool.retirement.is_none_or(|e| e > self.point.epoch),
                "invalid pool",
            )?;
            check(pools.insert(id, pool).is_none(), "duplicate pool")?;
        }
        // For leaders in epoch C the trusted C-1 signing anchor verifies
        // the certificate for distribution C-2 and authenticates the C key.
        let (proof, cert) = stake::advance(&self.anchor, &self.certificate)?;
        let table = Table::build(stake, &cert.root)?;
        crate::verify_crypto(deps, proof)?;
        for (id, amount) in &table.amounts {
            let p = pools.entry(id.clone()).or_default();
            p.credit = Some(table.fraction(*amount));
        }
        check(pools.len() <= 65536, "pool registry capacity")?;
        let client = Client {
            rules: self.rules,
            head: self.point.clone(),
            generation: 1,
            frozen: false,
            anchor: cert.next.clone(),
            next_root: None,
            next_ready: false,
        };
        Ok((
            client,
            Snapshot {
                source: None,
                path: Vec::new(),
                point: self.point,
                nonce: self.nonce,
                pools,
                table,
                bridge,
            },
            cert,
        ))
    }
}

impl Snapshot {
    pub fn credit(&self, id: &Binary) -> BigRational {
        let reference = self
            .pools
            .get(id)
            .and_then(|p| p.credit.clone())
            .unwrap_or_else(|| BigRational::from_integer(0.into()));
        self.table
            .share(id)
            .min(reference + BigRational::new(1.into(), 200.into()))
    }
    pub fn rollover(&mut self, epoch: u64, next: Table) -> StdResult<()> {
        check(
            self.point.epoch.checked_add(1) == Some(epoch),
            "non-adjacent epoch",
        )?;
        check(
            self.source.is_none(),
            "epoch transition requires full registry",
        )?;
        for (id, p) in &mut self.pools {
            let old = p.credit.take();
            if let Some(amount) = self.table.amounts.get(id) {
                let share = self.table.fraction(*amount);
                // With nonnegative prior credit, a share at or below the
                // 1/200 increment always qualifies for the entire share.
                p.credit = Some(if *amount <= self.table.total / 200 {
                    share
                } else {
                    let cap = old.unwrap_or_else(|| BigRational::from_integer(0.into()))
                        + BigRational::new(1.into(), 200.into());
                    share.min(cap)
                });
            }
            p.history = ((p.history << 1) | u8::from(p.produced)) & 31;
            p.produced = false;
            p.effective = p.mark.take();
            p.mark = p.registered.clone();
            if let Some(vrf) = p.pending.take() {
                p.registered = Some(vrf)
            }
            if p.retirement == Some(epoch) {
                p.registered = None;
                p.retirement = None
            }
        }
        for id in next.amounts.keys() {
            self.pools.entry(id.clone()).or_default();
        }
        check(self.pools.len() <= 65536, "pool registry capacity")?;
        self.table = next;
        self.nonce.epoch = combine(&self.nonce.candidate, &self.nonce.last_epoch);
        self.nonce.last_epoch = self.nonce.last_block.clone();
        self.point.epoch = epoch;
        Ok(())
    }

    pub fn settled(
        &self,
        r: &Rules,
        producers: std::collections::BTreeSet<Binary>,
        tail: &Self,
    ) -> StdResult<()> {
        check(
            tail.point.height - self.point.height >= 24,
            "insufficient settlement depth",
        )?;
        let instant =
            OffsetDateTime::from_unix_timestamp_nanos(r.timestamp(self.point.slot)?.into())
                .map_err(invalid)?;
        let month = (instant.month() as u8 + 5) % 12 + 1;
        let year = instant.year() - i32::from(month > 6);
        let cutoff = (28..=instant.day().max(28))
            .rev()
            .map(|d| d.min(instant.day()))
            .find_map(|d| Date::from_calendar_date(year, month.try_into().ok()?, d).ok())
            .ok_or_else(|| invalid("bad settlement date"))?;
        let cutoff = instant.replace_date(cutoff).unix_timestamp_nanos();
        let mut count = 0;
        let mut stake = BigRational::from_integer(0.into());
        for id in producers {
            let Some(p) = self.pools.get(&id) else {
                continue;
            };
            let Some(first) = p.first else { continue };
            if p.effective.is_none()
                || p.history == 0
                || !self.table.amounts.contains_key(&id)
                || i128::from(r.timestamp(first)?) >= cutoff
            {
                continue;
            }
            count += 1;
            stake += self.credit(&id).min(tail.table.share(&id));
        }
        check(
            count >= 5 && stake >= BigRational::new(511.into(), 10_000.into()),
            "insufficient qualified producers or stake",
        )
    }
}

pub fn combine(left: &Binary, right: &Binary) -> Binary {
    if left.is_empty() {
        return right.clone();
    }
    if right.is_empty() {
        return left.clone();
    }
    crate::blocks::hash(&[left.as_slice(), right.as_slice()].concat())
}
