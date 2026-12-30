//! Cardano light client for ibc-go's 08-wasm module.
#[cfg(feature = "arbitrary-era")]
mod arbitrary_era;
mod blocks;
mod leader;
mod ledger;
mod proofs;
mod registry;
mod stake;
mod state;
mod store;
mod transactions;
mod update;
mod values;

use cosmwasm_std::{
    entry_point, from_json, to_json_binary, Binary, CustomQuery, Deps, DepsMut, Empty, Env,
    MessageInfo, QueryRequest, Response, StdError, StdResult,
};
use serde::{Deserialize, Serialize};
use update::Update;

const MAX_PROOF_BYTES: usize = 128 * 1024;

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

#[derive(Serialize, Clone)]
#[serde(rename_all = "snake_case")]
pub enum Crypto {
    Praos(blocks::Praos),
    Stm(stake::Stm),
}
impl CustomQuery for Crypto {}
fn verify_crypto(deps: Deps<Crypto>, request: Crypto) -> StdResult<()> {
    let ok: bool = deps.querier.query(&QueryRequest::Custom(request))?;
    check(ok, "native verification rejected")
}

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
    ExportMetadata {},
    TimestampAtHeight { height: store::Height },
    VerifyClientMessage { client_message: Binary },
    CheckForMisbehaviour { client_message: Binary },
}
#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Sudo {
    UpdateState { client_message: Binary },
    UpdateStateOnMisbehaviour { client_message: Binary },
    VerifyMembership(proofs::Request),
    VerifyNonMembership(proofs::Request),
    MigrateClientStore {},
}
#[derive(Serialize)]
struct UpdateResult {
    heights: Vec<store::Height>,
}
#[derive(Serialize)]
struct Status {
    status: &'static str,
}
#[derive(Serialize)]
struct Timestamp {
    timestamp: u64,
}
#[derive(Serialize)]
struct Misbehaviour {
    found_misbehaviour: bool,
}

#[entry_point]
pub fn instantiate(
    deps: DepsMut<Crypto>,
    env: Env,
    _: MessageInfo,
    msg: Instantiate,
) -> StdResult<Response> {
    let bootstrap: state::Bootstrap = from_json(msg.client_state)?;
    let (client, snapshot, cert) = bootstrap.initialize(
        deps.as_ref(),
        from_json(msg.consensus_state)?,
        env.block.time.nanos(),
    )?;
    update::save_certificate(deps.storage, &client, &cert)?;
    store::save(deps.storage, "", &client, &msg.checksum)?;
    store::commit(deps.storage, "", &client, &snapshot, &env)?;
    #[cfg(feature = "arbitrary-era")]
    arbitrary_era::save(deps.storage, client.rules.arbitrary_epoch)?;
    #[cfg(not(feature = "arbitrary-era"))]
    deps.storage
        .set(b"version", if cfg!(feature = "v2") { b"2" } else { b"1" });
    Ok(Response::new())
}

#[derive(Serialize)]
struct Metadata {
    key: Binary,
    value: Binary,
}

#[derive(Serialize)]
struct Export {
    genesis_metadata: Vec<Metadata>,
}

#[entry_point]
pub fn query(deps: Deps<Crypto>, env: Env, msg: Query) -> StdResult<Binary> {
    let (mut c, _) = store::load(deps.storage, "")?;
    match msg {
        Query::ExportMetadata {} => {
            // IBC v8 exports the client and consensus records separately.
            let genesis_metadata = deps
                .storage
                .range(None, None, cosmwasm_std::Order::Ascending)
                .filter(|(key, _)| key != b"clientState" && !key.starts_with(b"consensusStates/"))
                .map(|(key, value)| Metadata {
                    key: Binary::from(key),
                    value: Binary::from(value),
                })
                .collect();
            to_json_binary(&Export { genesis_metadata })
        }
        Query::Status {} => {
            let status = if c.frozen {
                "Frozen"
            } else if update::active(deps.storage, "", &c, &env)? {
                "Active"
            } else {
                "Expired"
            };
            to_json_binary(&Status { status })
        }
        Query::TimestampAtHeight { height } => {
            check(height.revision_number == 0, "invalid revision")?;
            let record = store::record(deps.storage, "", &c, height.revision_height)?;
            to_json_binary(&Timestamp {
                timestamp: record.timestamp,
            })
        }
        Query::CheckForMisbehaviour { client_message } => {
            let msg = update::parse(&client_message)?;
            // ibc-go always verifies the exact message before classification.
            let found = matches!(
                msg,
                Update::Challenge { .. }
                    | Update::ChallengeStaged { .. }
                    | Update::ChallengeCertificate { .. }
            ) && update::prepare(deps, &env, &mut c, msg, false)?.freeze();
            to_json_binary(&Misbehaviour {
                found_misbehaviour: found,
            })
        }
        Query::VerifyClientMessage { client_message } => {
            update::prepare(deps, &env, &mut c, update::parse(&client_message)?, true)?;
            to_json_binary(&Empty {})
        }
    }
}

#[entry_point]
pub fn sudo(deps: DepsMut<Crypto>, env: Env, msg: Sudo) -> StdResult<Response> {
    let data = match msg {
        Sudo::MigrateClientStore {} => {
            update::recover(deps.storage, &env)?;
            to_json_binary(&Empty {})?
        }
        Sudo::VerifyMembership(p) => {
            proofs::verify(deps.storage, &env, p, true)?;
            to_json_binary(&Empty {})?
        }
        Sudo::VerifyNonMembership(p) => {
            proofs::verify(deps.storage, &env, p, false)?;
            to_json_binary(&Empty {})?
        }
        Sudo::UpdateState { .. } | Sudo::UpdateStateOnMisbehaviour { .. } => {
            let freeze = matches!(msg, Sudo::UpdateStateOnMisbehaviour { .. });
            let (Sudo::UpdateState { client_message }
            | Sudo::UpdateStateOnMisbehaviour { client_message }) = msg
            else {
                unreachable!()
            };
            let (mut c, checksum) = store::load(deps.storage, "")?;
            let change = update::prepare(
                deps.as_ref(),
                &env,
                &mut c,
                update::parse(&client_message)?,
                false,
            )?;
            check(change.freeze() == freeze, "wrong update entry point")?;
            let heights = update::commit(deps.storage, &mut c, &env, change)?;
            store::save(deps.storage, "", &c, &checksum)?;
            to_json_binary(&UpdateResult { heights })?
        }
    };
    Ok(Response::new().set_data(data))
}

#[cfg(not(feature = "arbitrary-era"))]
#[entry_point]
pub fn migrate(deps: DepsMut<Crypto>, _: Env, _: Empty) -> StdResult<Response> {
    check(
        cfg!(feature = "v2") && deps.storage.get(b"version").as_deref() == Some(b"1"),
        "unsupported migration",
    )?;
    let (c, _) = store::load(deps.storage, "")?;
    store::snapshot(deps.storage, "", &c, c.head.height)?;
    deps.storage.set(b"version", b"2");
    Ok(Response::new())
}
