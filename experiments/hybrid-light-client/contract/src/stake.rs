use crate::{check, invalid, Crypto};
use cosmwasm_std::{from_json, Binary, StdResult};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[derive(Clone, Serialize, Deserialize)]
pub struct Anchor {
    pub epoch: u64,
    pub avk: String,
    pub parameters: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Certificate {
    next_aggregate_verification_key: String,
    next_protocol_parameters: String,
    current_epoch: String,
    cardano_stake_distribution_epoch: String,
    cardano_stake_distribution_merkle_root: String,
    k: u64,
    m: u64,
    phi: u32,
    multi_signature: Binary,
    compression: Option<Compression>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Compression {
    Deflate,
}

#[derive(Serialize, Clone)]
pub struct Stm {
    avk: String,
    message: String,
    signature: Binary,
    #[serde(skip_serializing_if = "Option::is_none")]
    compression: Option<Compression>,
    k: u64,
    m: u64,
    phi: u32,
}

#[derive(Serialize, Deserialize)]
pub struct Certified {
    pub anchor: Anchor,
    pub root: Binary,
    pub next: Anchor,
}

pub fn advance(anchor: &Anchor, raw: &[u8]) -> StdResult<(Crypto, Certified)> {
    check(raw.len() <= 66_000, "oversize certificate")?;
    let c: Certificate = from_json(raw)?;
    // At most 63,000 base64 bytes leave room for the key and message in 64 KiB.
    check(
        c.multi_signature.len() <= 47_250
            && anchor.avk.len() <= 1024
            && anchor.avk.bytes().all(|c| c.is_ascii_hexdigit()),
        "oversize STM query",
    )?;
    check(
        c.current_epoch == anchor.epoch.to_string()
            && anchor.epoch.checked_sub(1).map(|n| n.to_string())
                == Some(c.cardano_stake_distribution_epoch.clone()),
        "wrong epoch",
    )?;
    let params = Sha256::new()
        .chain_update(c.k.to_be_bytes())
        .chain_update(c.m.to_be_bytes())
        .chain_update(c.phi.to_be_bytes())
        .finalize();
    check(
        hex::encode(params) == anchor.parameters,
        "wrong STM parameters",
    )?;
    let root = hex::decode(&c.cardano_stake_distribution_merkle_root).map_err(invalid)?;
    check(
        !root.is_empty()
            && root.len() <= 128
            && hex::decode(&c.next_protocol_parameters)
                .map_err(invalid)?
                .len()
                == 32
            && c.next_aggregate_verification_key.len() <= 1024
            && !hex::decode(&c.next_aggregate_verification_key)
                .map_err(invalid)?
                .is_empty(),
        "bad stake commitment or next anchor",
    )?;

    // This probe handles only the five signed parts of the stake certificate.
    // Reconstruct the digest in Mithril enum order even if JSON order changes.
    let mut hash = Sha256::new();
    for (name, value) in [
        (
            "next_aggregate_verification_key",
            &c.next_aggregate_verification_key,
        ),
        ("next_protocol_parameters", &c.next_protocol_parameters),
        ("current_epoch", &c.current_epoch),
        (
            "cardano_stake_distribution_epoch",
            &c.cardano_stake_distribution_epoch,
        ),
        (
            "cardano_stake_distribution_merkle_root",
            &c.cardano_stake_distribution_merkle_root,
        ),
    ] {
        hash.update(name);
        hash.update(value);
    }
    let next = Anchor {
        epoch: anchor
            .epoch
            .checked_add(1)
            .ok_or_else(|| invalid("epoch overflow"))?,
        avk: c.next_aggregate_verification_key,
        parameters: c.next_protocol_parameters,
    };
    Ok((
        Crypto::Stm(Stm {
            avk: anchor.avk.clone(),
            message: hex::encode(hash.finalize()),
            signature: c.multi_signature,
            compression: c.compression,
            k: c.k,
            m: c.m,
            phi: c.phi,
        }),
        Certified {
            anchor: anchor.clone(),
            root: root.into(),
            next,
        },
    ))
}

impl Anchor {
    pub fn valid(&self) -> bool {
        self.epoch > 0
            && self.parameters.len() == 64
            && hex::decode(&self.parameters).is_ok()
            && !self.avk.is_empty()
            && self.avk.len() <= 1024
            && hex::decode(&self.avk).is_ok()
    }
}
