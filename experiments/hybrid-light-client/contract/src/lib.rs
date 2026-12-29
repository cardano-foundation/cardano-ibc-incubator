//! Local 08-wasm feasibility probe. Two independent clients and no packet proofs.
mod blocks;
mod stake;
mod store;
use cosmwasm_std::{
    entry_point, from_json, to_json_binary, Binary, CustomQuery, Deps, DepsMut, Empty, Env,
    MessageInfo, QueryRequest, Response, StdError, StdResult,
};
use serde::{Deserialize, Serialize};

fn invalid(e: impl ToString) -> StdError {
    StdError::generic_err(e.to_string())
}
fn check(ok: bool, reason: &str) -> StdResult<()> {
    if ok {
        Ok(())
    } else {
        Err(invalid(reason))
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum State {
    Block(blocks::Tip),
    Stake(stake::Anchor),
}

impl State {
    fn height(&self) -> u64 {
        match self {
            Self::Block(t) => t.height,
            Self::Stake(a) => a.epoch,
        }
    }
    fn advance(&mut self, msg: &[u8]) -> StdResult<(Crypto, Binary)> {
        match self {
            Self::Block(t) => Ok((blocks::advance(t, msg)?, t.hash.clone())),
            Self::Stake(a) => stake::advance(a, msg),
        }
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "snake_case")]
pub enum Crypto {
    Praos(blocks::Praos),
    Stm(stake::Stm),
}
impl CustomQuery for Crypto {}

#[derive(Deserialize)]
pub struct Instantiate {
    client_state: Binary,
    consensus_state: Binary,
    checksum: Binary,
}
#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Query {
    Status {},
    VerifyClientMessage { client_message: Binary },
    CheckForMisbehaviour { client_message: Binary },
}
#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Sudo {
    UpdateState { client_message: Binary },
}
#[derive(Serialize)]
struct UpdateResult {
    heights: [store::Height; 1],
}

#[entry_point]
pub fn instantiate(
    deps: DepsMut<Crypto>,
    _: Env,
    _: MessageInfo,
    msg: Instantiate,
) -> StdResult<Response> {
    let state: State = from_json(msg.client_state)?;
    store::save(deps.storage, &state, &msg.checksum, &msg.consensus_state)?;
    deps.storage
        .set(b"version", if cfg!(feature = "v2") { b"2" } else { b"1" });
    Ok(Response::new())
}

#[entry_point]
pub fn query(deps: Deps<Crypto>, _: Env, msg: Query) -> StdResult<Binary> {
    match msg {
        Query::Status {} => Ok(Binary::from(br#"{"status":"Active"}"#)),
        Query::CheckForMisbehaviour { .. } => Ok(Binary::from(br#"{"found_misbehaviour":false}"#)),
        Query::VerifyClientMessage { client_message } => {
            let (mut state, _) = store::load(deps.storage)?;
            let (crypto, _) = state.advance(&client_message)?;
            let valid: bool = deps.querier.query(&QueryRequest::Custom(crypto))?;
            check(valid, "native verification rejected")?;
            to_json_binary(&Empty {})
        }
    }
}

// ibc-go's UpdateClient calls VerifyClientMessage for these same bytes before
// sudo. Recompute the proposed state, without paying for a second signature check.
#[entry_point]
pub fn sudo(
    deps: DepsMut<Crypto>,
    _: Env,
    Sudo::UpdateState { client_message }: Sudo,
) -> StdResult<Response> {
    let (mut state, checksum) = store::load(deps.storage)?;
    let (_, consensus) = state.advance(&client_message)?;
    let height = store::save(deps.storage, &state, &checksum, &consensus)?;
    Ok(Response::new().set_data(to_json_binary(&UpdateResult { heights: [height] })?))
}

#[entry_point]
pub fn migrate(deps: DepsMut<Crypto>, _: Env, _: Empty) -> StdResult<Response> {
    check(
        cfg!(feature = "v2") && deps.storage.get(b"version").as_deref() == Some(b"1"),
        "unsupported migration",
    )?;
    store::load(deps.storage)?;
    deps.storage.set(b"version", b"2");
    Ok(Response::new())
}
