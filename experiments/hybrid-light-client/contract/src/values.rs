//! Cardano authenticates Plutus Data. ibc-go supplies the canonical protobuf
//! encoding of the expected value. Reconstruct that encoding from the leaf so
//! that fields such as the trust level and proof specs cannot be ignored.
use crate::{check, invalid, ledger::*};
use cosmwasm_std::StdResult;
use prost::encoding::encode_varint;

#[derive(Default)]
struct Message(Vec<u8>);

impl Message {
    fn number(&mut self, field: u64, value: u64) {
        if value != 0 {
            encode_varint(field << 3, &mut self.0);
            encode_varint(value, &mut self.0);
        }
    }
    fn field(&mut self, field: u64, value: &[u8]) {
        encode_varint((field << 3) | 2, &mut self.0);
        encode_varint(value.len() as u64, &mut self.0);
        self.0.extend_from_slice(value)
    }
    fn scalar(&mut self, field: u64, raw: Raw) -> StdResult<()> {
        let value = plutus_bytes(raw)?;
        if !value.is_empty() {
            self.field(field, &value)
        }
        Ok(())
    }
    fn repeated(&mut self, field: u64, raw: Raw) -> StdResult<()> {
        for v in array(raw)? {
            self.field(field, &plutus_bytes(v)?)
        }
        Ok(())
    }
    fn pair(&mut self, field: u64, a: u64, b: u64) {
        let mut parts = Message::default();
        parts.number(1, a);
        parts.number(2, b);
        self.field(field, &parts.0);
    }
    fn time(&mut self, field: u64, raw: Raw) -> StdResult<()> {
        let ns = uint(raw)?;
        check(ns <= i64::MAX as u64, "invalid nanoseconds")?;
        self.pair(field, ns / 1_000_000_000, ns % 1_000_000_000);
        Ok(())
    }
}

fn fields(raw: Raw, min: usize, max: usize) -> StdResult<Vec<Raw>> {
    let (constructor, inner) = tag(raw)?;
    check(constructor == 121, "expected Plutus record")?;
    let parts = array(inner)?;
    check(
        (min..=max).contains(&parts.len()),
        "wrong Plutus field count",
    )?;
    Ok(parts)
}
fn variant(raw: Raw, max: u64) -> StdResult<u64> {
    let (n, inner) = tag(raw)?;
    check(
        (121..=121 + max).contains(&n) && array(inner)?.is_empty(),
        "invalid enum",
    )?;
    Ok(n - 121)
}

fn channel(raw: Raw) -> StdResult<Message> {
    let f = fields(raw, 5, 6)?;
    let mut m = Message::default();
    m.number(1, variant(f[0], 6)?);
    m.number(2, variant(f[1], 2)?);
    let cp = fields(f[2], 2, 2)?;
    let mut counterparty = Message::default();
    counterparty.scalar(1, cp[0])?;
    counterparty.scalar(2, cp[1])?;
    m.field(3, &counterparty.0);
    m.repeated(4, f[3])?;
    m.scalar(5, f[4])?;
    // ibc-go v10 has no upgrade sequence.
    if let Some(seq) = f.get(5) {
        uint(seq)?;
    }
    Ok(m)
}
fn connection(raw: Raw) -> StdResult<Message> {
    let f = fields(raw, 5, 5)?;
    let mut m = Message::default();
    m.scalar(1, f[0])?;
    for version in array(f[1])? {
        let v = fields(version, 2, 2)?;
        let mut entry = Message::default();
        entry.scalar(1, v[0])?;
        entry.repeated(2, v[1])?;
        m.field(2, &entry.0);
    }
    m.number(3, variant(f[2], 3)?);
    let cp = fields(f[3], 3, 3)?;
    let mut counterparty = Message::default();
    counterparty.scalar(1, cp[0])?;
    counterparty.scalar(2, cp[1])?;
    let mut prefix = Message::default();
    prefix.scalar(1, fields(cp[2], 1, 1)?[0])?;
    counterparty.field(3, &prefix.0);
    m.field(4, &counterparty.0);
    m.number(5, uint(f[4])?);
    Ok(m)
}

fn proof_spec(raw: Raw) -> StdResult<Message> {
    let fields32 = |v: Raw| -> StdResult<u64> {
        let n = uint(v)?;
        check(n <= i32::MAX as u64, "invalid ICS23 integer")?;
        Ok(n)
    };
    let f = fields(raw, 5, 5)?;
    let l = fields(f[0], 5, 5)?;
    let mut leaf = Message::default();
    for (i, v) in l[..4].iter().enumerate() {
        leaf.number(i as u64 + 1, fields32(v)?)
    }
    leaf.scalar(5, l[4])?;
    let inner = fields(f[1], 6, 6)?;
    let mut branch = Message::default();
    let mut packed = Vec::new();
    for position in array(inner[0])? {
        encode_varint(fields32(position)?, &mut packed);
    }
    if !packed.is_empty() {
        branch.field(1, &packed)
    }
    for (i, v) in inner[1..4].iter().enumerate() {
        branch.number(i as u64 + 2, fields32(v)?)
    }
    branch.scalar(5, inner[4])?;
    branch.number(6, fields32(inner[5])?);
    let mut spec = Message::default();
    spec.field(1, &leaf.0);
    spec.field(2, &branch.0);
    spec.number(3, fields32(f[2])?);
    spec.number(4, fields32(f[3])?);
    spec.number(5, variant(f[4], 1)?);
    Ok(spec)
}

fn client(raw: Raw) -> StdResult<Message> {
    let f = fields(raw, 8, 9)?;
    let mut m = Message::default();
    m.scalar(1, f[0])?;
    let trust = fields(f[1], 2, 2)?;
    m.pair(2, uint(trust[0])?, uint(trust[1])?);
    for (i, v) in f[2..5].iter().enumerate() {
        m.time(i as u64 + 3, v)?;
    }
    for (i, v) in f[5..7].iter().enumerate() {
        let h = fields(v, 2, 2)?;
        m.pair(i as u64 + 6, uint(h[0])?, uint(h[1])?);
    }
    for spec in array(f[7])? {
        m.field(8, &proof_spec(spec)?.0);
    }
    if let Some(upgrade) = f.get(8) {
        m.repeated(9, upgrade)?;
    }
    Ok(m)
}
fn consensus(raw: Raw) -> StdResult<Message> {
    let f = fields(raw, 3, 3)?;
    let mut m = Message::default();
    m.time(1, f[0])?;
    let mut root = Message::default();
    root.scalar(1, fields(f[2], 1, 1)?[0])?;
    m.field(2, &root.0);
    m.scalar(3, f[1])?;
    Ok(m)
}

fn matches_tendermint(m: Message, expected: Raw, url: &[u8]) -> bool {
    if m.0 == expected {
        return true;
    }
    let mut any = Message::default();
    any.field(1, url);
    any.field(2, &m.0);
    any.0 == expected
}

pub fn compare(key: &str, committed: Raw, expected: Raw) -> StdResult<()> {
    let mut d = minicbor::Decoder::new(committed);
    item(&mut d)?;
    check(d.position() == committed.len(), "trailing leaf data")?;
    let valid = match key.split('/').collect::<Vec<_>>().as_slice() {
        ["connections", _] => connection(committed)?.0 == expected,
        ["channelEnds", "ports", _, "channels", _] => channel(committed)?.0 == expected,
        ["clients", _, "clientState"] => matches_tendermint(
            client(committed)?,
            expected,
            b"/ibc.lightclients.tendermint.v1.ClientState",
        ),
        ["clients", _, "consensusStates", _] => matches_tendermint(
            consensus(committed)?,
            expected,
            b"/ibc.lightclients.tendermint.v1.ConsensusState",
        ),
        ["nextSequenceRecv", "ports", _, "channels", _] => {
            uint(committed)?.to_be_bytes() == expected
        }
        ["acks" | "commitments", "ports", _, "channels", _, "sequences", _] => {
            plutus_bytes(committed)? == expected
        }
        _ => return Err(invalid("unsupported HostState path")),
    };
    check(valid, "HostState value mismatch")
}
