use crate::{check, invalid, Crypto};
use crate::{
    ledger::item,
    state::{combine, Point, Snapshot, Table},
    transactions,
};
use blake2::{
    digest::consts::{U28, U32},
    Blake2b, Digest,
};

use cosmwasm_std::{Binary, StdResult};
use minicbor::Decoder;
use serde::Serialize;

#[derive(Serialize, Clone)]
pub struct Praos {
    issuer: Binary,
    op_message: Binary,
    op_signature: Binary,
    hot: Binary,
    period: u64,
    body: Binary,
    kes: Binary,
    key: Binary,
    proof: Binary,
    output: Binary,
    nonce: Binary,
    slot: u64,
}

pub fn hash(data: &[u8]) -> Binary {
    Binary::from(Blake2b::<U32>::digest(data).as_slice())
}

fn bytes(d: &mut Decoder, size: usize) -> StdResult<Binary> {
    let value = d.bytes().map_err(invalid)?;
    check(value.len() == size, "wrong byte string length")?;
    Ok(Binary::from(value))
}

fn array(d: &mut Decoder, n: u64) -> StdResult<()> {
    check(d.array().map_err(invalid)? == Some(n), "unexpected array")
}

fn header<'a>(raw: &'a [u8], descendant: bool, d: &mut Decoder<'a>) -> StdResult<(&'a [u8], bool)> {
    check(!raw.is_empty() && raw.len() <= 96 * 1024, "oversize block")?;
    let result = if descendant {
        (raw, false)
    } else {
        let opening = match d.array().map_err(invalid)? {
            Some(5) => false,
            Some(6) if cfg!(feature = "v2") && d.u64().map_err(invalid)? == 1 => true,
            _ => return Err(invalid("unsupported block format")),
        };
        (item(d)?, opening)
    };
    check(result.0.len() <= 1100, "oversize header")?;
    Ok(result)
}

fn issuer_id(issuer: &[u8]) -> Binary {
    Binary::from(Blake2b::<U28>::digest(issuer).as_slice())
}

// Look ahead only to choose which stored rows to read. advance still checks
// the original bytes. A raw block or a disclosed witness set can contain pool
// certificates, so it needs the full registry.
pub fn selected(
    client: &crate::state::Client,
    blocks: &[Binary],
    headers: &[Binary],
) -> StdResult<Option<std::collections::BTreeSet<Binary>>> {
    let mut ids = std::collections::BTreeSet::new();
    for raw in blocks {
        let mut d = Decoder::new(raw);
        let (header, opening) = header(raw, false, &mut d)?;
        if !opening {
            return Ok(None);
        }
        item(&mut d)?;
        if d.datatype().map_err(invalid)? != minicbor::data::Type::Bytes {
            return Ok(None);
        }
        ids.insert(producer(header)?.0);
    }
    // Every valid chain has strictly increasing slots. A partial update
    // never receives a next table, so it cannot roll over even on bad input.
    for raw in headers {
        let (id, slot) = producer(raw)?;
        if client.rules.epoch(slot)? != client.head.epoch {
            return Ok(None);
        }
        ids.insert(id);
    }
    Ok(Some(ids))
}

fn body_fields(d: &mut Decoder) -> StdResult<u64> {
    match d.array().map_err(invalid)? {
        Some(10) => Ok(10),
        #[cfg(feature = "arbitrary-era")]
        Some(11) => Ok(11),
        _ => Err(invalid("unexpected header body")),
    }
}

pub fn producer(header: &[u8]) -> StdResult<(Binary, u64)> {
    check(header.len() <= 1100, "oversize header")?;
    let mut h = Decoder::new(header);
    array(&mut h, 2)?;
    body_fields(&mut h)?;
    h.u64().map_err(invalid)?;
    let slot = h.u64().map_err(invalid)?;
    bytes(&mut h, 32)?;
    Ok((issuer_id(&bytes(&mut h, 32)?), slot))
}

pub fn advance(
    replay: &crate::update::Replay,
    s: &mut Snapshot,
    raw: &[u8],
    descendant: bool,
    next: &mut Option<Table>,
) -> StdResult<Binary> {
    let r = &replay.client.rules;
    let deps = replay.deps;
    let mut d = Decoder::new(raw);
    let (header, opening) = header(raw, descendant, &mut d)?;
    let mut h = Decoder::new(header);
    array(&mut h, 2)?;
    let body = item(&mut h)?;
    let kes = bytes(&mut h, 448)?;
    check(h.position() == header.len(), "trailing header data")?;
    let mut b = Decoder::new(body);
    let field_count = body_fields(&mut b)?;
    let height = b.u64().map_err(invalid)?;
    let slot = b.u64().map_err(invalid)?;
    check(
        s.point.height.checked_add(1) == Some(height)
            && slot > s.point.slot
            && r.timestamp(slot)? <= replay.now.saturating_add(r.drift_ns),
        "unexpected height or slot",
    )?;
    let parent = bytes(&mut b, 32)?;
    check(parent == s.point.hash, "wrong parent")?;
    let epoch = r.epoch(slot)?;
    if epoch != s.point.epoch {
        s.rollover(
            epoch,
            next.take()
                .ok_or_else(|| invalid("missing certified epoch table"))?,
        )?;
    }
    let issuer = bytes(&mut b, 32)?;
    let id = issuer_id(&issuer);
    let key = bytes(&mut b, 32)?;
    let pool = s
        .pools
        .get_mut(&id)
        .ok_or_else(|| invalid("unknown producer"))?;
    check(
        pool.effective.as_ref() == Some(&hash(&key)),
        "wrong VRF binding",
    )?;
    let stake = *s
        .table
        .amounts
        .get(&id)
        .ok_or_else(|| invalid("producer has no stake"))?;
    array(&mut b, 2)?;
    let output = bytes(&mut b, 64)?;
    let proof = bytes(&mut b, 80)?;
    let _size = b.u32().map_err(invalid)?;
    let commitment = bytes(&mut b, 32)?;
    array(&mut b, 4)?;
    let hot = bytes(&mut b, 32)?;
    let seq = b.u64().map_err(invalid)?;
    check(
        pool.sequence
            .checked_add(1)
            .is_some_and(|max| seq >= pool.sequence && seq <= max),
        "operational certificate sequence",
    )?;
    pool.sequence = seq;
    if !descendant {
        pool.produced = true;
    }
    let start = b.u64().map_err(invalid)?;
    let op_signature = bytes(&mut b, 64)?;
    let period = (slot / r.kes_slots)
        .checked_sub(start)
        .ok_or_else(|| invalid("future KES key"))?;
    check(period < r.max_kes, "expired KES key")?;
    let op_message = [hot.as_slice(), &seq.to_be_bytes(), &start.to_be_bytes()]
        .concat()
        .into();
    array(&mut b, 2)?;
    let major = b.u64().map_err(invalid)?;
    let _minor = b.u64().map_err(invalid)?;
    #[cfg(feature = "arbitrary-era")]
    let after_fork = epoch >= r.arbitrary_epoch;
    #[cfg(not(feature = "arbitrary-era"))]
    let after_fork = false;
    if after_fork {
        check(
            field_count == 11 && major == 99 && b.u64().map_err(invalid)? == height - 1,
            "expected ArbitraryEra header",
        )?;
    } else {
        check(
            field_count == 10 && (7..=11).contains(&major),
            "unknown major version",
        )?;
    }

    if replay.verify {
        crate::verify_crypto(
            deps,
            Crypto::Praos(Praos {
                issuer,
                op_message,
                op_signature,
                hot,
                period,
                body: body.into(),
                kes,
                key,
                proof,
                output: output.clone(),
                nonce: s.nonce.epoch.clone(),
                slot,
            }),
        )?;
    }
    check(
        crate::leader::eligible(&output, stake, s.table.total, replay.log.as_ref()),
        "ineligible producer",
    )?;
    let contribution = hash(&hash(&[b"N".as_slice(), output.as_slice()].concat()));
    s.nonce.evolving = combine(&s.nonce.evolving, &contribution);
    if (slot - r.first_slot) % r.epoch_slots < r.epoch_slots - r.window {
        s.nonce.candidate = s.nonce.evolving.clone();
    }
    s.nonce.last_block = parent;
    s.point = Point {
        height,
        slot,
        epoch,
        hash: hash(header),
    };
    if !descendant {
        let mut fields = [&[][..]; 4];
        let mut digests = Vec::with_capacity(128);
        for (i, field) in fields.iter_mut().enumerate() {
            let digest = if opening
                && (i == 2
                    || (i == 1 && d.datatype().map_err(invalid)? == minicbor::data::Type::Bytes))
            {
                bytes(&mut d, 32)?
            } else {
                *field = item(&mut d)?;
                hash(field)
            };
            digests.extend_from_slice(&digest);
        }
        check(
            d.position() == raw.len() && hash(&digests) == commitment,
            "body commitment mismatch",
        )?;
        transactions::apply(deps, r, s, fields, opening)?;
    }
    Ok(id)
}
