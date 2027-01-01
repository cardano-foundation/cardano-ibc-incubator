use crate::{
    blocks, check, invalid,
    stake::{self, Certified},
    state::{Client, Row, Snapshot, Table},
    store, Crypto,
};
use cosmwasm_std::{from_json, Binary, Deps, Env, StdResult, Storage};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

#[derive(Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum Update {
    Certificate {
        certificate: Binary,
    },
    Stake {
        rows: Vec<Row>,
    },
    Stage {
        base: Option<u64>,
        blocks: Vec<Binary>,
    },
    Extend {
        candidate: Binary,
        blocks: Vec<Binary>,
    },
    ChallengeStaged {
        candidate: Binary,
        headers: Vec<Binary>,
    },
    Settle {
        candidate: Binary,
        headers: Vec<Binary>,
    },
    Observe {
        blocks: Vec<Binary>,
        headers: Vec<Binary>,
    },
    Challenge {
        base: u64,
        blocks: Vec<Binary>,
        headers: Vec<Binary>,
    },
    ChallengeCertificate {
        epoch: u64,
        certificate: Binary,
    },
    Prune {
        height: u64,
    },
}
#[derive(Serialize, Deserialize)]
pub struct Candidate {
    base: u64,
    generation: u64,
    snapshot: Snapshot,
}
pub enum Change {
    Certified(Certified),
    Table(Table),
    Stage(Candidate),
    Commit(Snapshot),
    Freeze,
    Prune(u64),
}
impl Change {
    pub fn freeze(&self) -> bool {
        matches!(self, Self::Freeze)
    }
}

pub fn parse(raw: &Binary) -> StdResult<Update> {
    check(raw.len() <= 900_000, "oversize operation")?;
    from_json(raw)
}
pub fn active(s: &dyn Storage, prefix: &str, c: &Client, env: &Env) -> StdResult<bool> {
    Ok(!c.frozen
        && c.rules.fresh(c.head.slot, env.block.time.nanos())?
        && store::record(s, prefix, c, c.head.height)?.point == c.head
        && s.get(format!("{prefix}snapshot/{}", c.head.height).as_bytes())
            .is_some())
}

pub struct Replay<'a> {
    pub log: Option<num_bigint::BigUint>,
    pub deps: Deps<'a, Crypto>,
    pub client: &'a Client,
    pub now: u64,
    pub verify: bool,
}
impl Replay<'_> {
    fn next(&self, state: &Snapshot) -> StdResult<Option<Table>> {
        if state.source.is_some() {
            return Ok(None);
        }
        let epoch = state.point.epoch;
        let c = self.client;
        if epoch < c.head.epoch || (epoch == c.head.epoch && c.next_ready) {
            return Ok(Some(store::read(self.deps.storage, &table_key(c, epoch))?));
        }
        Ok(None)
    }
    fn anchor(&self, base: u64, blocks: Vec<Binary>) -> StdResult<Snapshot> {
        let mut state = store::snapshot(self.deps.storage, "", self.client, base)?;
        state.path.clear();
        self.extend(&mut state, blocks)?;
        Ok(state)
    }
    fn extend(&self, state: &mut Snapshot, blocks: Vec<Binary>) -> StdResult<()> {
        check(
            !blocks.is_empty() && state.path.len() + blocks.len() <= 97,
            "invalid anchor batch",
        )?;
        let mut next = self.next(state)?;
        for raw in blocks {
            blocks::advance(self, state, &raw, false, &mut next)?;
            state.path.push(state.point.hash.clone());
        }
        check(
            self.client.rules.fresh(state.point.slot, self.now)?,
            "stale anchor",
        )
    }
    fn pending(&self, hash: Binary) -> StdResult<Candidate> {
        let mut p: Candidate = store::read(self.deps.storage, "pending")?;
        check(
            p.generation == self.client.generation
                && p.snapshot.point.hash == hash
                && self.client.rules.fresh(p.snapshot.point.slot, self.now)?,
            "wrong staged anchor",
        )?;
        store::record(self.deps.storage, "", self.client, p.base)?;
        store::load_registry(self.deps.storage, "", "pending", &mut p.snapshot, None)?;
        Ok(p)
    }
    fn conflict(&self, base: u64, snap: &Snapshot, headers: Vec<Binary>) -> StdResult<Change> {
        let c = self.client;
        check(base < c.head.height, "challenge needs a historical base")?;
        // Only settled ancestry is evidence. Different descendants beyond
        // the earlier settled height do not imply conflicting anchors.
        let h = snap.point.height.min(c.head.height);
        let hash = self
            .deps
            .storage
            .get(format!("history/{}/{h}", c.generation).as_bytes())
            .ok_or_else(|| invalid("settled ancestry unavailable"))?;
        check(
            hash != snap.path[(h - base - 1) as usize].as_slice(),
            "no settled conflict",
        )?;
        self.settle(snap, headers)?;
        Ok(Change::Freeze)
    }
    fn observe(&self, blocks: Vec<Binary>, headers: Vec<Binary>) -> StdResult<Snapshot> {
        check((1..=97).contains(&blocks.len()), "invalid anchor batch")?;
        check_depth(blocks.len(), headers.len())?;
        let c = self.client;
        let selected = blocks::selected(c, &blocks, &headers)?;
        let mut snap =
            store::snapshot_for(self.deps.storage, "", c, c.head.height, selected.as_ref())?;
        snap.path.clear();
        self.extend(&mut snap, blocks)?;
        self.settle(&snap, headers)?;
        Ok(snap)
    }
    fn settle(&self, anchor: &Snapshot, headers: Vec<Binary>) -> StdResult<()> {
        check_depth(anchor.path.len(), headers.len())?;
        let mut next = self.next(anchor)?;
        // A partial snapshot already contains only required producers.
        // Across an epoch boundary every pool must be rolled forward.
        let mut tail = if next.is_some() || anchor.source.is_some() {
            anchor.clone()
        } else {
            let mut state = Snapshot {
                source: None,
                path: vec![],
                point: anchor.point.clone(),
                nonce: anchor.nonce.clone(),
                pools: Default::default(),
                table: Table {
                    amounts: Default::default(),
                    total: anchor.table.total,
                },
                bridge: anchor.bridge.clone(),
            };
            for raw in &headers {
                let (id, _) = blocks::producer(raw)?;
                if state.pools.contains_key(&id) {
                    continue;
                }
                let pool = anchor
                    .pools
                    .get(&id)
                    .ok_or_else(|| invalid("unknown producer"))?;
                state.pools.insert(id.clone(), pool.clone());
                if let Some(amount) = anchor.table.amounts.get(&id) {
                    state.table.amounts.insert(id, *amount);
                }
            }
            state
        };
        let mut producers = BTreeSet::new();
        for raw in headers {
            producers.insert(blocks::advance(self, &mut tail, &raw, true, &mut next)?);
        }
        anchor.settled(&self.client.rules, producers, &tail)
    }
}

fn check_depth(blocks: usize, headers: usize) -> StdResult<()> {
    check(
        headers >= 24 && headers + blocks <= 128,
        "insufficient or excessive settlement depth",
    )
}

// VerifyClientMessage and sudo execute the same deterministic transition. The
// former authenticates the signatures. Neither provisional blocks nor settlement
// descendants change the published checkpoint.
pub fn prepare(
    deps: Deps<Crypto>,
    env: &Env,
    c: &mut Client,
    msg: Update,
    verify: bool,
) -> StdResult<Change> {
    let now = env.block.time.nanos();
    check(active(deps.storage, "", c, env)?, "inactive client")?;
    let replay = Replay {
        log: if matches!(
            msg,
            Update::Observe { .. }
                | Update::Stage { .. }
                | Update::Extend { .. }
                | Update::ChallengeStaged { .. }
                | Update::Settle { .. }
                | Update::Challenge { .. }
        ) {
            crate::leader::coefficient(c.rules.active_num, c.rules.active_den)?
        } else {
            None
        },
        deps,
        client: c,
        now,
        verify,
    };
    let result = match msg {
        Update::Certificate { certificate } => {
            check(
                c.anchor.epoch == c.head.epoch && c.next_root.is_none(),
                "wrong epoch or duplicate certificate",
            )?;
            let (crypto, cert) = stake::advance(&c.anchor, &certificate)?;
            if verify {
                crate::verify_crypto(deps, crypto)?
            }
            c.next_root = Some(cert.root.clone());
            c.anchor = cert.next.clone();
            Change::Certified(cert)
        }
        Update::Stake { rows } => {
            check(!c.next_ready, "stake table already installed")?;
            let table = Table::build(
                rows,
                c.next_root
                    .as_ref()
                    .ok_or_else(|| invalid("missing certificate"))?,
            )?;
            c.next_ready = true;
            Change::Table(table)
        }
        Update::Stage { base, blocks } => {
            let base = base.unwrap_or(c.head.height);
            Change::Stage(Candidate {
                base,
                generation: c.generation,
                snapshot: replay.anchor(base, blocks)?,
            })
        }
        Update::Extend { candidate, blocks } => {
            let mut pending = replay.pending(candidate)?;
            replay.extend(&mut pending.snapshot, blocks)?;
            Change::Stage(pending)
        }
        Update::Settle { candidate, headers } => {
            let pending = replay.pending(candidate)?;
            check(
                pending.base == c.head.height,
                "historical candidate cannot advance client",
            )?;
            replay.settle(&pending.snapshot, headers)?;
            Change::Commit(pending.snapshot)
        }
        Update::Observe { blocks, headers } => Change::Commit(replay.observe(blocks, headers)?),
        Update::Challenge {
            base,
            blocks,
            headers,
        } => {
            let snap = replay.anchor(base, blocks)?;
            replay.conflict(base, &snap, headers)?
        }
        Update::ChallengeStaged { candidate, headers } => {
            let pending = replay.pending(candidate)?;
            replay.conflict(pending.base, &pending.snapshot, headers)?
        }
        Update::ChallengeCertificate { epoch, certificate } => {
            let leaders = epoch
                .checked_add(1)
                .ok_or_else(|| invalid("epoch overflow"))?;
            let old: Certified = store::read(deps.storage, &cert_key(c.generation, leaders))?;
            let (crypto, other) = stake::advance(&old.anchor, &certificate)?;
            check(
                other.root != old.root
                    || other.next.avk != old.next.avk
                    || other.next.parameters != old.next.parameters,
                "identical certified message",
            )?;
            if verify {
                crate::verify_crypto(deps, crypto)?
            }
            Change::Freeze
        }
        Update::Prune { height } => {
            check(height < c.head.height, "cannot prune head")?;
            let raw = store::existing(deps.storage, height)?;
            check(
                raw.generation != c.generation
                    || raw.timestamp.saturating_add(c.rules.trusting_ns) <= now,
                "retained proof still live",
            )?;
            Change::Prune(height)
        }
    };
    Ok(result)
}
fn table_key(c: &Client, epoch: u64) -> String {
    format!("table/{}/{epoch}", c.generation)
}
// Keep the signing context for as long as any retained snapshot uses
// the resulting stake table, including the initial checkpoint.
fn cert_key(generation: u64, leader_epoch: u64) -> String {
    format!("cert/{generation}/{leader_epoch}")
}
pub fn save_certificate(s: &mut dyn Storage, c: &Client, cert: &Certified) -> StdResult<()> {
    store::write(s, &cert_key(c.generation, cert.next.epoch), cert)
}
pub fn commit(
    s: &mut dyn Storage,
    c: &mut Client,
    env: &Env,
    change: Change,
) -> StdResult<Vec<store::Height>> {
    let mut heights = vec![];
    match change {
        Change::Certified(cert) => save_certificate(s, c, &cert)?,
        Change::Table(table) => store::write(s, &table_key(c, c.head.epoch), &table)?,
        Change::Stage(pending) => {
            store::discard(s, "", "pending")?;
            store::save_registry(s, "", "pending", &pending.snapshot)?;
            store::write(s, "pending", &pending)?;
        }
        Change::Freeze => {
            c.frozen = true;
            store::discard(s, "", "pending")?;
        }
        Change::Prune(h) => {
            let rec = store::existing(s, h)?;
            for height in rec.base..h {
                s.remove(format!("history/{}/{}", rec.generation, height + 1).as_bytes());
            }
            let epoch = format!("{}/{}", rec.generation, rec.point.epoch);
            if store::release(s, &format!("epoch/{epoch}"))? {
                store::clear(s, &format!("cert/{epoch}"))?;
                store::clear(s, &format!("table/{epoch}"))?;
            }
            store::clear(s, &format!("bridge/{h}"))?;
            s.remove(format!("consensusStates/0-{h}").as_bytes());
            store::discard(s, "", &format!("snapshot/{h}"))?;
        }
        Change::Commit(snap) => {
            if snap.point.epoch != c.head.epoch {
                check(
                    c.next_ready && c.anchor.epoch == snap.point.epoch,
                    "missing authenticated epoch",
                )?;
                c.next_ready = false;
                c.next_root = None;
            }
            c.head = snap.point.clone();
            store::commit(s, "", c, &snap, env)?;
            store::discard(s, "", "pending")?;
            heights.push(store::height(c.head.height));
        }
    }
    Ok(heights)
}

pub fn recover(s: &mut dyn Storage, env: &Env) -> StdResult<()> {
    use store::{SUBJECT, SUBSTITUTE};
    let (old, checksum) = store::load(s, SUBJECT)?;
    let (mut new, code) = store::load(s, SUBSTITUTE)?;
    check(
        checksum == code
            && new.rules == old.rules
            && !active(s, SUBJECT, &old, env)?
            && active(s, SUBSTITUTE, &new, env)?
            && new.head.height > old.head.height
            && new.head.slot > old.head.slot
            && new.anchor.epoch >= old.anchor.epoch,
        "incompatible recovery",
    )?;
    let previous = store::snapshot(s, SUBJECT, &old, old.head.height)?;
    let mut snapshot = store::snapshot(s, SUBSTITUTE, &new, new.head.height)?;
    snapshot.path.clear();
    for (id, p) in previous.pools {
        check(
            snapshot.pools.get(&id).map_or(0, |n| n.sequence) >= p.sequence,
            "recovery counter regression",
        )?;
    }
    if new.anchor.epoch == old.anchor.epoch {
        check(
            old.anchor.avk == new.anchor.avk && old.anchor.parameters == new.anchor.parameters,
            "recovery signer mismatch",
        )?;
    }
    check(
        old.head.epoch != new.head.epoch || previous.table.amounts == snapshot.table.amounts,
        "recovery stake conflict",
    )?;
    let source = new.generation;
    new.generation = old
        .generation
        .checked_add(1)
        .ok_or_else(|| invalid("generation overflow"))?;
    let epoch = new.head.epoch;
    if new.next_ready {
        let next: Table = store::read(s, &format!("substitute/table/{source}/{epoch}"))?;
        store::write(s, &format!("subject/{}", table_key(&new, epoch)), &next)?;
    }
    // Copy the current certificate and any already verified successor.
    for leaders in epoch..=new.anchor.epoch {
        let cert: Certified =
            store::read(s, &format!("{SUBSTITUTE}{}", cert_key(source, leaders)))?;
        store::write(
            s,
            &format!("{SUBJECT}{}", cert_key(new.generation, leaders)),
            &cert,
        )?;
    }
    // No checkpoint in the discarded generation can release a certificate
    // for an epoch that the subject never reached.
    if old.next_root.is_some() {
        store::clear(
            s,
            &format!("{SUBJECT}{}", cert_key(old.generation, old.anchor.epoch)),
        )?;
    }
    store::discard(s, SUBJECT, "pending")?;
    store::commit(s, SUBJECT, &new, &snapshot, env)?;
    store::save(s, SUBJECT, &new, &checksum)
}
