use crate::{check, invalid, store, transactions::Bridge, update, values};
use cosmwasm_std::{Binary, Env, StdResult, Storage};
use prost::Message;
use serde::Deserialize;
use sha2::{Digest, Sha256};

#[derive(Deserialize)]
pub struct MerklePath {
    key_path: Vec<Binary>,
}
#[derive(Deserialize)]
pub struct Request {
    height: store::Height,
    delay_time_period: u64,
    delay_block_period: u64,
    proof: Binary,
    merkle_path: MerklePath,
    value: Option<Binary>,
}

#[derive(Message, Deserialize)]
struct Proof {
    #[prost(message, repeated, tag = "1")]
    proofs: Vec<Commitment>,
}
#[derive(Message, Deserialize)]
struct Commitment {
    #[prost(message, optional, tag = "1")]
    exist: Option<Exist>,
    #[prost(message, optional, tag = "2")]
    nonexist: Option<Absent>,
}
#[derive(Message, Deserialize)]
struct Exist {
    #[serde(default, deserialize_with = "decode_hex")]
    #[prost(bytes, tag = "1")]
    key: Vec<u8>,
    #[serde(default, deserialize_with = "decode_hex")]
    #[prost(bytes, tag = "2")]
    value: Vec<u8>,
    #[prost(message, repeated, tag = "4")]
    path: Vec<Inner>,
}
#[derive(Message, Deserialize)]
struct Absent {
    #[serde(default, deserialize_with = "decode_hex")]
    #[prost(bytes, tag = "1")]
    key: Vec<u8>,
    #[prost(message, optional, tag = "2")]
    left: Option<Exist>,
    #[prost(message, optional, tag = "3")]
    right: Option<Exist>,
}
#[derive(Message, Deserialize)]
struct Inner {
    #[serde(default = "sha256_code")]
    #[prost(int32, tag = "1")]
    hash: i32,
    #[serde(default, deserialize_with = "decode_hex")]
    #[prost(bytes, tag = "2")]
    prefix: Vec<u8>,
    #[serde(default, deserialize_with = "decode_hex")]
    #[prost(bytes, tag = "3")]
    suffix: Vec<u8>,
}

// Gateway JSON encodes byte strings as hex. Both transports use the
// same key, leaf, direction and root checks below.
fn decode_hex<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<u8>, D::Error> {
    hex::decode(String::deserialize(d)?).map_err(serde::de::Error::custom)
}
fn sha256_code() -> i32 {
    1
}

fn route<'a>(bridge: &'a Bridge, key: &str) -> StdResult<(&'a Binary, bool)> {
    let mut parts = key.split('/');
    if !matches!(parts.next(), Some("commitments" | "receipts" | "acks"))
        || parts.next() != Some("ports")
        || parts.next() != Some("transfer")
    {
        return Ok((&bridge.root, false));
    }
    let [_, _, _, channels, channel, sequences, number] = key.split('/').collect::<Vec<_>>()[..]
    else {
        return Err(invalid("invalid packet path"));
    };
    let seq = number.parse::<u64>().map_err(invalid)?;
    check(
        channels == "channels" && sequences == "sequences" && seq > 0 && seq.to_string() == number,
        "invalid packet path",
    )?;
    let lane = bridge
        .lanes
        .iter()
        .find(|l| {
            l.port == "transfer"
                && l.channel == channel
                && seq % u64::from(l.count) == u64::from(l.index)
        })
        .ok_or_else(|| invalid("no authenticated packet lane"))?;
    Ok((&lane.root, true))
}

fn hash(b: &[u8]) -> [u8; 32] {
    Sha256::digest(b).into()
}

fn leaf(key: &[u8; 32], value: &[u8], bucket: Option<&Inner>) -> StdResult<[u8; 32]> {
    let digest = hash(value);
    if let Some(op) = bucket {
        let bytes = &op.prefix;
        check(
            op.hash == 1
                && op.suffix.is_empty()
                && bytes.len() >= 65
                && bytes[0] == 2
                && (bytes.len() - 1) % 64 == 0,
            "invalid collision bucket",
        )?;
        let mut found = false;
        let mut previous: Option<&[u8]> = None;
        for pair in bytes[1..].chunks_exact(64) {
            let (k, v) = pair.split_at(32);
            check(
                k[..8] == key[..8] && previous.is_none_or(|p| k > p) && v != hash(&[]),
                "invalid collision entry",
            )?;
            if k == key {
                check(!value.is_empty() && v == digest, "bucket value mismatch")?;
                found = true;
            }
            previous = Some(k)
        }
        check(found != value.is_empty(), "missing bucket entry")?;
        if bytes.len() > 65 {
            return Ok(hash(bytes));
        }
        return Ok(hash(&[&[0][..], &bytes[1..]].concat()));
    }
    if value.is_empty() {
        return Ok([0; 32]);
    }
    Ok(hash(&[&[0][..], key, &digest].concat()))
}
fn root(key: &[u8], proof: &Exist, lane: bool) -> StdResult<[u8; 32]> {
    let key = hash(key);
    let path = &proof.path;
    check(matches!(path.len(), 64 | 65), "wrong sparse proof depth")?;
    let mut node = leaf(
        &key,
        &proof.value,
        if path.len() == 65 { path.first() } else { None },
    )?;
    for (depth, op) in path[path.len() - 64..].iter().enumerate() {
        let left = key[7 - depth / 8] & (1 << (depth % 8)) == 0;
        check(
            (op.hash == 1 || (!lane && op.hash == 0))
                && op.prefix.first() == Some(&1)
                && if left {
                    op.prefix.len() == 1 && op.suffix.len() == 32
                } else {
                    op.prefix.len() == 33 && op.suffix.is_empty()
                },
            "wrong sparse proof direction or hash",
        )?;
        if node == [0; 32]
            && (if left {
                &op.suffix[..]
            } else {
                &op.prefix[1..]
            }) == [0; 32]
        {
            continue;
        }
        node = Sha256::new()
            .chain_update(&op.prefix)
            .chain_update(node)
            .chain_update(&op.suffix)
            .finalize()
            .into();
    }
    Ok(node)
}

pub fn verify(s: &dyn Storage, env: &Env, q: Request, membership: bool) -> StdResult<()> {
    let (c, _) = store::load(s, "")?;
    check(
        update::active(s, "", &c, env)? && q.height.revision_number == 0,
        "inactive client or wrong revision",
    )?;
    let h = q.height.revision_height;
    let r = store::record(s, "", &c, h)?;
    let time = r
        .processed_ns
        .checked_add(q.delay_time_period)
        .ok_or_else(|| invalid("delay overflow"))?;
    let block = r
        .processed_height
        .checked_add(q.delay_block_period)
        .ok_or_else(|| invalid("delay overflow"))?;
    let revision = store::revision(env);
    check(
        time <= env.block.time.nanos()
            && (q.delay_block_period == 0 || (revision, env.block.height) >= (r.revision, block)),
        "proof delay has not passed",
    )?;
    let [prefix, key] = q.merkle_path.key_path.as_slice() else {
        return Err(invalid("wrong path length"));
    };
    check(
        prefix.as_slice() == b"ibc" && !key.is_empty(),
        "invalid commitment path",
    )?;
    let key_str = std::str::from_utf8(key).map_err(invalid)?;
    let bridge: Bridge = store::read(s, &format!("bridge/{h}"))?;
    check(bridge.root == r.root, "inconsistent proof checkpoint")?;
    let (expected, lane) = route(&bridge, key_str)?;
    check(q.proof.len() <= crate::MAX_PROOF_BYTES, "oversize proof")?;
    let mut proof: Proof = if q.proof.first() == Some(&b'{') {
        cosmwasm_std::from_json(q.proof)?
    } else {
        Proof::decode(q.proof.as_slice()).map_err(invalid)?
    };
    check(proof.proofs.len() == 1, "expected one commitment proof")?;
    let entry = proof.proofs.remove(0);
    let existence = match (membership, q.value, entry.exist, entry.nonexist) {
        (true, Some(value), Some(e), None) => {
            check(
                !value.is_empty() && !key_str.starts_with("receipts/ports/"),
                "unsupported membership",
            )?;
            if lane {
                check(e.value == value.as_slice(), "wrong packet value")?
            } else {
                values::compare(key_str, &e.value, &value)?
            }
            e
        }
        (false, None, None, Some(n)) => {
            check(
                (n.key == key.as_slice() || (!lane && n.key.is_empty())) && n.right.is_none(),
                "wrong absence key or neighbour",
            )?;
            let left = n
                .left
                .ok_or_else(|| invalid("missing sparse absence witness"))?;
            check(left.value.is_empty(), "nonempty absence leaf")?;
            left
        }
        _ => return Err(invalid("unexpected proof or value")),
    };
    check(
        existence.key == key.as_slice() || (!lane && existence.key.is_empty()),
        "proof key mismatch",
    )?;
    check(
        root(key, &existence, lane)? == expected.as_slice(),
        "proof root mismatch",
    )
}
