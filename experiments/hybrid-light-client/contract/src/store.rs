// The host reads protobuf Any values at the standard ICS-02 client store keys.
use super::{
    check, invalid, registry,
    state::{Client as State, Point, Snapshot},
};
use cosmwasm_std::{
    from_json, from_msgpack, to_json_vec, to_msgpack_vec, Binary, Env, StdResult, Storage,
};
use prost::Message;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::collections::BTreeSet;

#[derive(Message)]
struct Any {
    #[prost(string, tag = "1")]
    type_url: String,
    #[prost(bytes, tag = "2")]
    value: Vec<u8>,
}

#[derive(Message, Serialize, Deserialize, Clone)]
pub struct Height {
    #[prost(uint64, tag = "1")]
    #[serde(default)]
    pub revision_number: u64,
    #[prost(uint64, tag = "2")]
    pub revision_height: u64,
}

#[derive(Message)]
struct Client {
    #[prost(bytes, tag = "1")]
    data: Vec<u8>,
    #[prost(bytes, tag = "2")]
    checksum: Vec<u8>,
    #[prost(message, required, tag = "3")]
    latest_height: Height,
}

#[derive(Message)]
struct Consensus {
    #[prost(bytes, tag = "1")]
    data: Vec<u8>,
}
const CLIENT: &str = "/ibc.lightclients.wasm.v1.ClientState";

const CONSENSUS: &str = "/ibc.lightclients.wasm.v1.ConsensusState";
pub const SUBJECT: &str = "subject/";
pub const SUBSTITUTE: &str = "substitute/";

#[derive(Serialize, Deserialize)]
pub struct Record {
    pub base: u64,
    pub generation: u64,
    pub point: Point,
    pub timestamp: u64,
    pub processed_ns: u64,
    pub processed_height: u64,
    pub revision: u64,
    pub root: cosmwasm_std::Binary,
}
pub fn revision(env: &Env) -> u64 {
    env.block
        .chain_id
        .rsplit_once('-')
        .and_then(|(_, r)| r.parse().ok())
        .unwrap_or(0)
}
fn get(s: &dyn Storage, k: &str) -> StdResult<Vec<u8>> {
    s.get(k.as_bytes())
        .ok_or_else(|| invalid(format!("missing {k}")))
}
pub fn load(s: &dyn Storage, prefix: &str) -> StdResult<(State, Vec<u8>)> {
    let raw = get(s, &format!("{prefix}clientState"))?;
    let any = Any::decode(raw.as_slice()).map_err(invalid)?;
    check(any.type_url == CLIENT, "wrong client type")?;
    let c = Client::decode(any.value.as_slice()).map_err(invalid)?;
    let state: State = from_json(c.data)?;
    #[cfg(feature = "arbitrary-era")]
    let state = crate::arbitrary_era::load(s, prefix, state)?;
    check(
        c.latest_height.revision_number == 0
            && c.latest_height.revision_height == state.head.height,
        "client height mismatch",
    )?;
    Ok((state, c.checksum))
}
pub fn save(s: &mut dyn Storage, prefix: &str, state: &State, checksum: &[u8]) -> StdResult<()> {
    let c = Client {
        data: to_json_vec(state)?,
        checksum: checksum.to_vec(),
        latest_height: height(state.head.height),
    };
    s.set(
        format!("{prefix}clientState").as_bytes(),
        &Any {
            type_url: CLIENT.into(),
            value: c.encode_to_vec(),
        }
        .encode_to_vec(),
    );
    Ok(())
}
pub fn height(h: u64) -> Height {
    Height {
        revision_number: 0,
        revision_height: h,
    }
}
pub fn record(s: &dyn Storage, prefix: &str, c: &State, h: u64) -> StdResult<Record> {
    check(h > 0 && h <= c.head.height, "unsettled height")?;
    let rec = raw_record(s, prefix, h)?;
    check(
        rec.point.height == h
            && rec.generation == c.generation
            && rec.timestamp == c.rules.timestamp(rec.point.slot)?,
        "discarded or invalid consensus",
    )?;
    Ok(rec)
}
pub fn existing(s: &dyn Storage, h: u64) -> StdResult<Record> {
    raw_record(s, "", h)
}
fn raw_record(s: &dyn Storage, prefix: &str, h: u64) -> StdResult<Record> {
    let raw = get(s, &format!("{prefix}consensusStates/0-{h}"))?;
    let any = Any::decode(raw.as_slice()).map_err(invalid)?;
    check(any.type_url == CONSENSUS, "wrong consensus type")?;
    let rec: Record = from_json(
        Consensus::decode(any.value.as_slice())
            .map_err(invalid)?
            .data,
    )?;
    Ok(rec)
}

// Chunk large internal records. The IBC client and consensus records stay small.
const PAGE: usize = 48 * 1024;
fn pages(s: &dyn Storage, k: &str) -> StdResult<u8> {
    match s.get(k.as_bytes()) {
        None => Ok(0),
        Some(n) if n.len() == 1 && n[0] <= 64 => Ok(n[0]),
        _ => Err(invalid("bad page count")),
    }
}
pub fn read<T: DeserializeOwned>(s: &dyn Storage, k: &str) -> StdResult<T> {
    from_msgpack(read_bytes(s, k)?)
}
fn read_bytes(s: &dyn Storage, k: &str) -> StdResult<Vec<u8>> {
    let n = pages(s, k)?;
    check(n > 0, "missing snapshot")?;
    let mut bytes = Vec::new();
    for i in 0..n {
        bytes.extend(get(s, &format!("{k}/{i}"))?)
    }
    Ok(bytes)
}
fn replace(s: &mut dyn Storage, k: &str, data: &[u8]) -> StdResult<()> {
    let old = pages(s, k)?;
    let n = data.len().div_ceil(PAGE);
    check(n <= 64, "snapshot exceeds capacity")?;
    for (i, page) in data.chunks(PAGE).enumerate() {
        s.set(format!("{k}/{i}").as_bytes(), page)
    }
    for i in n..old as usize {
        s.remove(format!("{k}/{i}").as_bytes())
    }
    if n == 0 {
        s.remove(k.as_bytes())
    } else {
        s.set(k.as_bytes(), &[n as u8])
    }
    Ok(())
}
pub fn write(s: &mut dyn Storage, k: &str, data: &impl Serialize) -> StdResult<()> {
    replace(s, k, &to_msgpack_vec(data)?)
}
pub fn clear(s: &mut dyn Storage, k: &str) -> StdResult<()> {
    replace(s, k, &[])
}
pub fn snapshot(s: &dyn Storage, prefix: &str, c: &State, h: u64) -> StdResult<Snapshot> {
    snapshot_for(s, prefix, c, h, None)
}

pub fn snapshot_for(
    s: &dyn Storage,
    prefix: &str,
    c: &State,
    h: u64,
    selected: Option<&BTreeSet<Binary>>,
) -> StdResult<Snapshot> {
    let rec = record(s, prefix, c, h)?;
    let mut snap: Snapshot = read(s, &format!("{prefix}snapshot/{h}"))?;
    load_registry(s, prefix, &format!("snapshot/{h}"), &mut snap, selected)?;
    check(
        snap.point == rec.point && snap.bridge.root == rec.root,
        "checkpoint mismatch",
    )?;
    Ok(snap)
}
pub fn commit(
    s: &mut dyn Storage,
    prefix: &str,
    c: &State,
    snap: &Snapshot,
    env: &Env,
) -> StdResult<()> {
    let h = snap.point.height;
    retain(
        s,
        &format!("{prefix}epoch/{}/{}", c.generation, snap.point.epoch),
    )?;
    let rec = Record {
        base: h - snap.path.len() as u64,
        generation: c.generation,
        point: snap.point.clone(),
        timestamp: c.rules.timestamp(snap.point.slot)?,
        processed_ns: env.block.time.nanos(),
        processed_height: env.block.height,
        revision: revision(env),
        root: snap.bridge.root.clone(),
    };
    let value = Consensus {
        data: to_json_vec(&rec)?,
    }
    .encode_to_vec();
    s.set(
        format!("{prefix}consensusStates/0-{h}").as_bytes(),
        &Any {
            type_url: CONSENSUS.into(),
            value,
        }
        .encode_to_vec(),
    );
    for (i, hash) in snap.path.iter().enumerate() {
        let height = rec.base + 1 + i as u64;
        s.set(
            format!("{prefix}history/{}/{height}", c.generation).as_bytes(),
            hash,
        );
    }
    // Packet proofs should never need to load a full historical stake table.
    write(s, &format!("{prefix}bridge/{h}"), &snap.bridge)?;
    save_registry(s, prefix, &format!("snapshot/{h}"), snap)?;
    write(s, &format!("{prefix}snapshot/{h}"), snap)
}

fn registry_name(prefix: &str, id: &[u8]) -> String {
    format!("{prefix}registry/{}", hex::encode(id))
}

pub fn load_registry(
    s: &dyn Storage,
    prefix: &str,
    key: &str,
    snap: &mut Snapshot,
    selected: Option<&BTreeSet<Binary>>,
) -> StdResult<()> {
    let id = get(s, &format!("{prefix}{key}/bindings"))?;
    let name = registry_name(prefix, &id);
    let index = from_msgpack(get(s, &name)?)?;
    let data = read_bytes(s, &format!("{prefix}{key}/rows"))?;
    registry::unpack(
        &index,
        |i| get(s, &format!("{name}/{i}")),
        id,
        data,
        snap,
        selected,
    )
}

pub fn save_registry(
    s: &mut dyn Storage,
    prefix: &str,
    key: &str,
    snap: &Snapshot,
) -> StdResult<()> {
    let (id, data) = if let Some(source) = &snap.source {
        let name = registry_name(prefix, &source.binding);
        check(
            !retain(s, &format!("{name}/refs"))?,
            "missing source registry",
        )?;
        (source.binding.clone(), source.updated(snap)?)
    } else {
        let packed = registry::pack(snap)?;
        let id = packed.id().to_vec();
        let name = registry_name(prefix, &id);
        if retain(s, &format!("{name}/refs"))? {
            s.set(name.as_bytes(), &to_msgpack_vec(&packed.index)?);
            for (i, page) in packed.bindings.iter().enumerate() {
                s.set(format!("{name}/{i}").as_bytes(), page);
            }
        }
        (id, packed.rows)
    };
    s.set(format!("{prefix}{key}/bindings").as_bytes(), &id);
    replace(s, &format!("{prefix}{key}/rows"), &data)
}

pub fn discard(s: &mut dyn Storage, prefix: &str, key: &str) -> StdResult<()> {
    let binding = format!("{prefix}{key}/bindings");
    if let Some(id) = s.get(binding.as_bytes()) {
        let name = registry_name(prefix, &id);
        if release(s, &format!("{name}/refs"))? {
            let index: registry::Index = from_msgpack(get(s, &name)?)?;
            for i in 0..index.ends.len() {
                s.remove(format!("{name}/{i}").as_bytes());
            }
            s.remove(name.as_bytes());
        }
        s.remove(binding.as_bytes());
        clear(s, &format!("{prefix}{key}/rows"))?;
    }
    clear(s, &format!("{prefix}{key}"))
}

// Return true when acquiring the first reference or releasing the last.
fn retain(s: &mut dyn Storage, key: &str) -> StdResult<bool> {
    let count: u64 = if pages(s, key)? == 0 {
        0
    } else {
        read(s, key)?
    };
    write(
        s,
        key,
        &count
            .checked_add(1)
            .ok_or_else(|| invalid("too many checkpoints"))?,
    )?;
    Ok(count == 0)
}
pub fn release(s: &mut dyn Storage, key: &str) -> StdResult<bool> {
    let count: u64 = read(s, key)?;
    check(count > 0, "unreferenced checkpoint")?;
    if count == 1 {
        clear(s, key)?
    } else {
        write(s, key, &(count - 1))?
    }
    Ok(count == 1)
}
