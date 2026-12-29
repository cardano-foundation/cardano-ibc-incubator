use crate::{check, invalid, Crypto};
use blake2::{
    digest::consts::{U28, U32},
    Blake2b, Digest,
};
use cosmwasm_std::{Binary, StdResult};
use minicbor::Decoder;
use serde::{Deserialize, Serialize};

// One trusted producer for a fixed slot range. No epoch or pool changes.
#[derive(Serialize, Deserialize)]
pub struct Tip {
    pub height: u64,
    pub slot: u64,
    pub hash: Binary,
    pub pool: Binary,
    pub vrf: Binary,
    pub nonce: Binary,
    pub major: u64,
    pub last_slot: u64,
    pub max_kes: u64,
    pub stake: u64,
    pub total: u64,
    pub active_den: u64,
}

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
    stake: u64,
    total: u64,
    active_den: u64,
}

fn hash(data: &[u8]) -> Binary {
    Binary::from(Blake2b::<U32>::digest(data).as_slice())
}

fn item<'a>(d: &mut Decoder<'a>) -> StdResult<&'a [u8]> {
    let start = d.position();
    d.skip().map_err(invalid)?;
    Ok(&d.input()[start..d.position()])
}

fn bytes(d: &mut Decoder, size: usize) -> StdResult<Binary> {
    let value = d.bytes().map_err(invalid)?;
    check(value.len() == size, "wrong byte string length")?;
    Ok(Binary::from(value))
}

fn array(d: &mut Decoder, n: u64) -> StdResult<()> {
    check(d.array().map_err(invalid)? == Some(n), "unexpected array")
}

pub fn advance(tip: &mut Tip, raw: &[u8]) -> StdResult<Crypto> {
    check(raw.len() <= 96 * 1024, "oversize block")?;
    let mut d = Decoder::new(raw);
    let opening = match d.array().map_err(invalid)? {
        Some(5) => false,
        Some(6) if cfg!(feature = "v2") && d.u64().map_err(invalid)? == 1 => true,
        _ => return Err(invalid("unsupported block format")),
    };
    let header = item(&mut d)?;
    check(header.len() <= 1100, "oversize header")?;
    let mut h = Decoder::new(header);
    array(&mut h, 2)?;
    let body = item(&mut h)?;
    let kes = bytes(&mut h, 448)?;
    let mut b = Decoder::new(body);
    array(&mut b, 10)?;
    let height = b.u64().map_err(invalid)?;
    let slot = b.u64().map_err(invalid)?;
    check(
        tip.height.checked_add(1) == Some(height) && slot > tip.slot && slot <= tip.last_slot,
        "unexpected height or slot",
    )?;
    check(bytes(&mut b, 32)? == tip.hash, "wrong parent")?;
    let issuer = bytes(&mut b, 32)?;
    let key = bytes(&mut b, 32)?;
    check(
        Blake2b::<U28>::digest(&issuer).as_slice() == tip.pool.as_slice() && hash(&key) == tip.vrf,
        "wrong pool or VRF key",
    )?;
    array(&mut b, 2)?;
    let output = bytes(&mut b, 64)?;
    let proof = bytes(&mut b, 80)?;
    let _size = b.u32().map_err(invalid)?;
    let commitment = bytes(&mut b, 32)?;
    array(&mut b, 4)?;
    let hot = bytes(&mut b, 32)?;
    let seq = b.u64().map_err(invalid)?;
    let start = b.u64().map_err(invalid)?;
    let op_signature = bytes(&mut b, 64)?;
    let period = (slot / 129600)
        .checked_sub(start)
        .ok_or_else(|| invalid("future KES key"))?;
    check(period < tip.max_kes, "expired KES key")?;
    let op_message = [hot.as_slice(), &seq.to_be_bytes(), &start.to_be_bytes()]
        .concat()
        .into();
    array(&mut b, 2)?;
    check(
        b.u64().map_err(invalid)? == tip.major,
        "unknown major version",
    )?;
    let _minor = b.u64().map_err(invalid)?;

    // Hash the exact encoded components. V2 also accepts digest-only witness sets
    // and metadata in the repository's version 1 opening.
    let mut digests = Vec::with_capacity(128);
    for i in 0..4 {
        let digest = if opening
            && (i == 2 || (i == 1 && d.datatype().map_err(invalid)? == minicbor::data::Type::Bytes))
        {
            bytes(&mut d, 32)?
        } else {
            hash(item(&mut d)?)
        };
        digests.extend_from_slice(&digest);
    }
    check(
        d.position() == raw.len() && hash(&digests) == commitment,
        "body commitment mismatch",
    )?;
    tip.height = height;
    tip.slot = slot;
    tip.hash = hash(header);
    Ok(Crypto::Praos(Praos {
        issuer,
        op_message,
        op_signature,
        hot,
        period,
        body: body.into(),
        kes,
        key,
        proof,
        output,
        nonce: tip.nonce.clone(),
        slot,
        stake: tip.stake,
        total: tip.total,
        active_den: tip.active_den,
    }))
}
