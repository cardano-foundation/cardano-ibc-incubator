//! Replay every valid transaction through the anchor. Discover state by its
//! live input and policy token, never by an index supplied by the relayer.
use crate::{
    blocks::hash,
    check, invalid,
    ledger::*,
    state::{Rules, Snapshot},
    Crypto,
};
use blake2::{digest::consts::U28, Blake2b};
use cosmwasm_std::{Binary, Deps, StdResult};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq, Ord, PartialOrd)]
pub struct Out(pub Binary, pub u32);
#[derive(Clone, Serialize, Deserialize)]
pub struct Lane {
    pub port: String,
    pub channel: String,
    pub index: u32,
    pub count: u32,
    pub version: u64,
    pub root: Binary,
    pub output: Out,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Bridge {
    pub host: Out,
    pub root: Binary,
    pub lanes: Vec<Lane>,
}

impl Lane {
    fn token(&self) -> StdResult<Binary> {
        let channel = self
            .channel
            .strip_prefix("channel-")
            .ok_or_else(|| invalid("invalid channel"))?;
        check(
            channel.parse::<u64>().map_err(invalid)?.to_string() == channel
                && (2..=128).contains(&self.port.len())
                && self
                    .port
                    .bytes()
                    .all(|v| v.is_ascii_alphanumeric() || b"._+-#[]<>".contains(&v))
                && self.count <= 64
                && self.index < self.count
                && self.root.len() == 32
                && self.output.0.len() == 32,
            "invalid lane",
        )?;
        let mut h = Sha256::new();
        h.update(b"cardano-ibc/packet-lane-token/v1\0");
        for v in [&self.port, &self.channel] {
            h.update((v.len() as u32).to_be_bytes());
            h.update(v.as_bytes())
        }
        Ok(h.chain_update(self.index.to_be_bytes())
            .finalize()
            .to_vec()
            .into())
    }
}
impl Bridge {
    pub fn validate(&self) -> StdResult<()> {
        check(
            self.host.0.len() == 32 && self.root.len() == 32,
            "invalid HostState checkpoint",
        )?;
        let mut ids = BTreeSet::new();
        let mut counts = BTreeMap::new();
        let mut outputs = BTreeSet::from([&self.host]);
        for lane in &self.lanes {
            check(
                outputs.insert(&lane.output)
                    && ids.insert(lane.token()?)
                    && counts
                        .insert((&lane.port, &lane.channel), lane.count)
                        .is_none_or(|n| n == lane.count),
                "ambiguous lane",
            )?;
        }
        Ok(())
    }
}

fn inputs(raw: Raw) -> StdResult<BTreeSet<Out>> {
    let mut result = BTreeSet::new();
    for i in set(raw)? {
        let f = record(i, 2)?;
        let tx = bytes(f[0])?;
        check(
            tx.len() == 32
                && result.insert(Out(tx.into(), uint(f[1])?.try_into().map_err(invalid)?)),
            "bad input",
        )?;
    }
    Ok(result)
}

fn policy<'a>(raw: Raw<'a>, id: &Binary) -> StdResult<BTreeMap<Binary, i64>> {
    let mut items = BTreeMap::new();
    for (p, v) in map(raw)? {
        if bytes(p)? != id.as_slice() {
            continue;
        }
        for (name, amount) in map(v)? {
            let n = minicbor::Decoder::new(amount).i64().map_err(invalid)?;
            check(
                items.insert(bytes(name)?.into(), n).is_none(),
                "duplicate asset",
            )?;
        }
    }
    Ok(items)
}
fn inline(raw: Option<Raw>) -> StdResult<Option<Raw>> {
    let Some(v) = raw else { return Ok(None) };
    let d = record(v, 2)?;
    if uint(d[0])? != 1 {
        return Ok(None);
    }
    let (n, wrapped) = tag(d[1])?;
    check(n == 24, "bad inline datum")?;
    Ok(Some(bytes(wrapped)?))
}

fn output(raw: Raw) -> StdResult<(Raw, Option<Raw>)> {
    if raw[0] >> 5 == 4 {
        let legacy = array(raw)?;
        check(legacy.len() >= 2, "bad legacy output")?;
        return Ok((legacy[1], None));
    }
    let f = fields(raw)?;
    Ok((
        *f.get(&1).ok_or_else(|| invalid("missing value"))?,
        f.get(&2).copied(),
    ))
}

fn advance_bridge(
    r: &Rules,
    b: &mut Bridge,
    tx: &BTreeMap<u64, Raw>,
    txid: Binary,
    valid: bool,
) -> StdResult<()> {
    let spent = inputs(
        tx.get(&if valid { 0 } else { 13 })
            .copied()
            .unwrap_or(&[0x80]),
    )?;
    let mut host_spent = spent.contains(&b.host);
    let mut old = BTreeMap::new();
    for lane in &b.lanes {
        if spent.contains(&lane.output) {
            old.insert(lane.token()?, lane.clone());
        }
    }
    if !valid {
        return check(
            !host_spent && old.is_empty(),
            "bridge state spent as collateral",
        );
    }
    let mint = policy(tx.get(&9).copied().unwrap_or(&[0xa0]), &r.lane_policy)?;
    b.lanes.retain(|v| !spent.contains(&v.output));
    let outputs = tx.get(&1).ok_or_else(|| invalid("missing outputs"))?;
    for (i, v) in array(outputs)?.into_iter().enumerate() {
        let (value, datum) = output(v)?;
        if value[0] >> 5 != 4 {
            continue;
        }
        let assets = record(value, 2)?[1];
        let reference = Out(txid.clone(), i as u32);
        if let Some(q) = policy(assets, &r.host_policy)?.get(&r.host_name) {
            check(*q == 1 && host_spent, "unlinked HostState output")?;
            let raw = inline(datum)?.ok_or_else(|| invalid("missing host datum"))?;
            let f = record(raw, 4)?;
            let state = record(f[0], 7)?;
            check(
                plutus_bytes(f[1])? == r.host_policy.as_slice(),
                "wrong HostState policy",
            )?;
            plutus_bytes(f[2])?;
            for i in [0, 2, 3, 4, 6] {
                uint(state[i])?;
            }
            for port in array(state[5])? {
                uint(port)?;
            }
            b.root = plutus_bytes(state[1])?.into_owned().into();
            b.host = reference.clone();
            host_spent = false;
        }
        for (name, amount) in policy(assets, &r.lane_policy)? {
            // The policy also issues sequencers. They cannot continue a spent lane.
            let Some(raw) = inline(datum)? else { continue };
            if tag(raw).map(|x| x.0) != Ok(121) {
                continue;
            }
            let Ok(f) = record(raw, 12) else { continue };
            let lane = Lane {
                port: String::from_utf8(plutus_bytes(f[0])?.into_owned()).map_err(invalid)?,
                channel: String::from_utf8(plutus_bytes(f[1])?.into_owned()).map_err(invalid)?,
                index: uint(f[2])?.try_into().map_err(invalid)?,
                count: uint(f[3])?.try_into().map_err(invalid)?,
                version: uint(f[4])?,
                root: plutus_bytes(f[5])?.into_owned().into(),
                output: reference.clone(),
            };
            check(lane.token()? == name && amount == 1, "wrong lane token")?;
            if let Some(prev) = old.remove(&name) {
                check(
                    lane.count == prev.count && prev.version.checked_add(1) == Some(lane.version),
                    "lane version mismatch",
                )?;
            } else {
                check(
                    lane.version == 0 && mint.get(&name) == Some(&1),
                    "missing lane issuance",
                )?;
            }
            b.lanes.push(lane);
        }
    }
    check(
        !host_spent && old.keys().all(|id| mint.get(id) == Some(&-1)),
        "missing bridge continuation",
    )?;
    b.validate()
}

fn certificates(
    deps: Deps<Crypto>,
    s: &mut Snapshot,
    raw: Raw,
    witness: Option<Raw>,
    txid: &Binary,
) -> StdResult<bool> {
    let mut required = BTreeSet::new();
    for cert in set(raw)? {
        let f = array(cert)?;
        let kind = uint(f.first().ok_or_else(|| invalid("empty certificate"))?)?;
        if !matches!(kind, 3 | 4) {
            continue;
        }
        check(
            f.len() == if kind == 3 { 10 } else { 3 },
            "invalid pool certificate",
        )?;
        let id = Binary::from(bytes(f[1])?);
        check(id.len() == 28, "invalid pool key")?;
        required.insert(id.clone());
        let p = s.pools.entry(id).or_default();
        if kind == 4 {
            let epoch = uint(f[2])?;
            check(
                p.registered.is_some() && epoch > s.point.epoch,
                "invalid pool retirement",
            )?;
            p.retirement = Some(epoch);
        } else {
            let key = bytes(f[2])?;
            check(key.len() == 32, "invalid registration VRF")?;
            if p.registered.is_none() {
                p.registered = Some(key.into());
                if p.first == 0 {
                    p.first = s.point.slot;
                }
                p.pending = None;
            } else {
                p.pending = Some(key.into())
            }
            p.retirement = None;
            for owner in set(f[7])? {
                required.insert(Binary::from(bytes(owner)?));
            }
        }
    }
    check(s.pools.len() <= 65536, "pool registry capacity")?;
    if required.is_empty() {
        return Ok(false);
    }
    let keys = fields(witness.ok_or_else(|| invalid("missing pool witnesses"))?)?;
    for w in set(keys
        .get(&0)
        .ok_or_else(|| invalid("missing vkey witnesses"))?)?
    {
        let f = record(w, 2)?;
        let public = bytes(f[0])?;
        let id = Binary::from(Blake2b::<U28>::digest(public).as_slice());
        if required.contains(&id)
            && deps
                .api
                .ed25519_verify(txid, bytes(f[1])?, public)
                .map_err(invalid)?
        {
            required.remove(&id);
        }
    }
    check(
        required.is_empty(),
        "missing pool operator or owner signature",
    )?;
    Ok(true)
}

pub fn apply(
    deps: Deps<Crypto>,
    r: &Rules,
    s: &mut Snapshot,
    parts: [Raw; 4],
    opening: bool,
) -> StdResult<()> {
    let bodies = array(parts[0])?;
    let mut invalid_indices = BTreeSet::new();
    for idx in array(parts[3])? {
        let i = uint(idx)?;
        check(
            i < bodies.len() as u64 && invalid_indices.insert(i),
            "bad invalid transaction index",
        )?;
    }
    let mut witnesses = BTreeMap::new();
    if !parts[1].is_empty() {
        if parts[1][0] >> 5 == 4 {
            let ws = array(parts[1])?;
            check(ws.len() == bodies.len(), "witness count")?;
            for (i, w) in ws.into_iter().enumerate() {
                witnesses.insert(i as u64, w);
            }
        } else {
            witnesses = fields(parts[1])?
        }
    }
    let mut signed_pools = false;
    for (i, raw) in bodies.into_iter().enumerate() {
        let tx = fields(raw)?;
        let txid = hash(raw);
        let valid = !invalid_indices.contains(&(i as u64));
        if let (true, Some(certs)) = (valid, tx.get(&4)) {
            signed_pools |=
                certificates(deps, s, certs, witnesses.get(&(i as u64)).copied(), &txid)?;
        }
        advance_bridge(r, &mut s.bridge, &tx, txid, valid)?;
    }
    check(
        !opening || signed_pools || parts[1].is_empty(),
        "opening must omit unused witness sets",
    )
}
