// The host reads protobuf Any values at the standard ICS-02 client store keys.
use super::{check, invalid, State};
use cosmwasm_std::{from_json, to_json_vec, StdResult, Storage};
use prost::Message;
use serde::Serialize;

#[derive(Message)]
struct Any {
    #[prost(string, tag = "1")]
    type_url: String,
    #[prost(bytes, tag = "2")]
    value: Vec<u8>,
}

#[derive(Message, Serialize)]
pub struct Height {
    #[prost(uint64, tag = "1")]
    revision_number: u64,
    #[prost(uint64, tag = "2")]
    revision_height: u64,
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

pub(super) fn load(store: &dyn Storage) -> StdResult<(State, Vec<u8>)> {
    let raw = store
        .get(b"clientState")
        .ok_or_else(|| invalid("missing client"))?;
    let any = Any::decode(raw.as_slice()).map_err(invalid)?;
    check(any.type_url == CLIENT, "wrong client type")?;
    let client = Client::decode(any.value.as_slice()).map_err(invalid)?;
    let state: State = from_json(client.data)?;
    check(
        client.latest_height.revision_height == state.height(),
        "wrong height",
    )?;
    Ok((state, client.checksum))
}

pub(super) fn save(
    store: &mut dyn Storage,
    state: &State,
    checksum: &[u8],
    consensus: &[u8],
) -> StdResult<Height> {
    let height = state.height();
    let client = Client {
        data: to_json_vec(state)?,
        checksum: checksum.to_vec(),
        latest_height: Height {
            revision_number: 0,
            revision_height: height,
        },
    };
    store.set(
        b"clientState",
        &Any {
            type_url: CLIENT.into(),
            value: client.encode_to_vec(),
        }
        .encode_to_vec(),
    );
    let value = Consensus {
        data: consensus.to_vec(),
    }
    .encode_to_vec();
    store.set(
        format!("consensusStates/0-{height}").as_bytes(),
        &Any {
            type_url: "/ibc.lightclients.wasm.v1.ConsensusState".into(),
            value,
        }
        .encode_to_vec(),
    );
    Ok(client.latest_height)
}
