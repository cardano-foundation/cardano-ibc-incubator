//! Fictional fork used only for the governance rehearsal. No new host call.
use crate::{check, invalid, state::Client, store, Crypto};
use cosmwasm_std::{
    entry_point, from_json, to_json_vec, DepsMut, Env, Response, StdResult, Storage,
};
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Migration {
    activation_epoch: u64,
}

#[derive(Serialize, Deserialize)]
struct Schedule {
    schema: u8,
    activation_epoch: u64,
}

pub fn save(s: &mut dyn Storage, epoch: u64) -> StdResult<()> {
    check(epoch > 0, "missing activation epoch")?;
    s.set(
        b"eraSchedule",
        &to_json_vec(&Schedule {
            schema: 3,
            activation_epoch: epoch,
        })?,
    );
    Ok(())
}

pub fn load(s: &dyn Storage, prefix: &str, mut c: Client) -> StdResult<Client> {
    let value = s
        .get(format!("{prefix}eraSchedule").as_bytes())
        .ok_or_else(|| invalid("missing era schedule"))?;
    let schedule: Schedule = from_json(value)?;
    check(
        schedule.schema == 3 && schedule.activation_epoch > 0,
        "invalid era schedule",
    )?;
    c.rules.arbitrary_epoch = schedule.activation_epoch;
    Ok(c)
}

#[entry_point]
pub fn migrate(deps: DepsMut<Crypto>, _: Env, msg: Migration) -> StdResult<Response> {
    let s = deps.storage;
    check(
        s.get(b"version").as_deref() == Some(b"2") && s.get(b"eraSchedule").is_none(),
        "expected v2 store",
    )?;
    // Migration executes in the host's transactional cache. Validate the
    // converted state before deleting the old record or accepting new work.
    save(s, msg.activation_epoch)?;
    let (c, _) = store::load(s, "")?;
    check(msg.activation_epoch > c.head.epoch, "fork already settled")?;
    store::snapshot(s, "", &c, c.head.height)?;
    // Unsettled work may contain old-format blocks past activation.
    store::discard(s, "", "pending")?;
    s.remove(b"version");
    Ok(Response::new())
}
