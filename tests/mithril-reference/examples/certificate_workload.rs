//! Emit synthetic stake certificates as compact JSON lines.
use fixed::types::U8F24;
use mithril_stm::{
    AggregateSignatureType, AncillaryGenesisData, AncillaryProofInput, Clerk, Initializer,
    KeyRegistration, MithrilMembershipDigest, Parameters, Signer,
};
use rand_chacha::ChaCha20Rng;
use rand_core::SeedableRng;
use rayon::prelude::*;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::{self, BufWriter, Write};

type D = MithrilMembershipDigest;

struct Committee {
    signers: Vec<Signer<D>>,
    clerk: Clerk<D>,
    key: String,
}

impl Committee {
    fn new(
        params: Parameters,
        registered: usize,
        signing: usize,
        signer_stake: u64,
        seed: u8,
        collect: u64,
    ) -> Self {
        assert!(signing > 0 && signing <= registered);
        let mut rng = ChaCha20Rng::from_seed([seed; 32]);
        let mut registration = KeyRegistration::initialize();
        let mut participants = Vec::new();
        for i in 0..registered {
            let stake = if i < signing { signer_stake } else { 1 };
            let init = Initializer::new(params, stake, &mut rng);
            registration
                .register(
                    stake,
                    &init.get_verification_key_proof_of_possession_for_concatenation(),
                )
                .unwrap();
            if i < signing {
                participants.push(init);
            }
        }
        let closed = registration.close_registration(&params).unwrap();
        let signers: Vec<_> = participants
            .into_iter()
            .map(|p| p.try_create_signer(&closed).unwrap())
            .collect();
        // Collect extra winning indices without changing the parameters signed
        // in the certificate or the quorum checked by either verifier.
        assert!((params.k..=params.m).contains(&collect));
        let clerk = Clerk::new_clerk_from_closed_key_registration(
            &Parameters {
                k: collect,
                ..params
            },
            &closed,
        );
        let avk = clerk.compute_aggregate_verification_key();
        let key = hex::encode(
            serde_json::to_vec(avk.to_concatenation_aggregate_verification_key()).unwrap(),
        );
        Self {
            signers,
            clerk,
            key,
        }
    }

    fn certificate(&self, epoch: u64, params: Parameters, next: &Committee) -> Value {
        let mut ph = Sha256::new();
        ph.update(params.k.to_be_bytes());
        ph.update(params.m.to_be_bytes());
        ph.update(U8F24::from_num(params.phi_f).to_bits().to_be_bytes());
        // The protocol message hash uses Mithril's part order.
        let parts = [
            ("next_aggregate_verification_key", next.key.clone()),
            ("next_protocol_parameters", hex::encode(ph.finalize())),
            ("current_epoch", epoch.to_string()),
            ("cardano_stake_distribution_epoch", (epoch - 1).to_string()),
            (
                "cardano_stake_distribution_merkle_root",
                hex::encode(Sha256::digest(epoch.to_be_bytes())),
            ),
        ];
        let mut digest = Sha256::new();
        for (name, value) in &parts {
            digest.update(name);
            digest.update(value);
        }
        let message = hex::encode(digest.finalize());
        let signatures = self
            .signers
            .par_iter()
            .filter_map(|s| s.create_single_signature(message.as_bytes()).ok())
            .collect::<Vec<_>>();
        let (aggregate, _) = self
            .clerk
            .aggregate_signatures_with_type(
                &signatures,
                message.as_bytes(),
                AggregateSignatureType::Concatenation,
                AncillaryProofInput::new(None, AncillaryGenesisData::new()),
            )
            .unwrap();
        aggregate
            .verify(
                message.as_bytes(),
                &self.clerk.compute_aggregate_verification_key(),
                &params,
                None,
                None,
            )
            .unwrap();
        json!({
            "aggregate_verification_key": self.key,
            "signed_message": message,
            "multi_signature": hex::encode(serde_json::to_vec(&aggregate).unwrap()),
            "metadata": {"parameters": {"k": params.k, "m": params.m, "phi_f": params.phi_f}},
            "protocol_message": {"message_parts": parts.into_iter().collect::<std::collections::BTreeMap<_,_>>()},
            "genesis_signature": "",
        })
    }
}

// The benchmark reads public synthetic certificates from stdout as JSON Lines.
fn write_certificate(certificate: Value) -> io::Result<()> {
    let mut output = BufWriter::new(io::stdout().lock());
    serde_json::to_writer(&mut output, &certificate)?;
    output.write_all(b"\n")?;
    output.flush()
}

fn main() -> io::Result<()> {
    let params = Parameters {
        k: 1944,
        m: 16948,
        phi_f: 0.2,
    };
    let args: Vec<_> = std::env::args().skip(1).collect();
    if let [flag, registered, signing, stake, seed, collect] = args.as_slice() {
        assert_eq!(flag, "--single");
        let committee = Committee::new(
            params,
            registered.parse().unwrap(),
            signing.parse().unwrap(),
            stake.parse().unwrap(),
            seed.parse().unwrap(),
            collect.parse().unwrap(),
        );
        return write_certificate(committee.certificate(708, params, &committee));
    }
    if args == ["--larger"] {
        let large = Committee::new(params, 2661, 585, 5, 9, params.k);
        return write_certificate(large.certificate(708, params, &large));
    }
    assert!(args.is_empty());
    let small = Committee::new(params, 1, 1, 12, 7, params.k);
    let large = Committee::new(params, 2661, 270, 12, 8, params.k);
    for epoch in 701..=708 {
        let current = if epoch == 708 { &large } else { &small };
        let next = if epoch >= 707 { &large } else { &small };
        write_certificate(current.certificate(epoch, params, next))?;
    }
    Ok(())
}
