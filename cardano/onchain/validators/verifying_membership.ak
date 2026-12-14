use aiken/builtin
use cardano/assets.{PolicyId}
use cardano/transaction.{Transaction}
use ibc/client/ics_007_tendermint_client/client_datum
use ibc/client/ics_007_tendermint_client/client_state
use ibc/client/ics_007_tendermint_client/types/verify_proof_redeemer.{
  VerifyMembershipParams,
}
use ibc/core/ics_002_client_semantics/proof_statement
use ibc/core/ics_002_client_semantics/verify_proof_redeemer as packet_proof
use ibc/core/ics_023_vector_commitments/ics23/proof
use ibc/core/ics_023_vector_commitments/ics23/proofs.{
  CommitmentProof_Exist, ExistenceProof,
}
use ibc/core/ics_023_vector_commitments/merkle.{MerklePath}
use ibc/utils/validator_utils

fn verify_member(member: VerifyMembershipParams, current_time: Int) -> Bool {
  client_state.verify_membership(
    member.cs,
    member.cons_state,
    member.height,
    member.processed_time,
    member.processed_height,
    current_time,
    client_datum.processed_height_from_time(current_time),
    member.delay_time_period,
    member.delay_block_period,
    member.proof,
    member.path,
    member.value,
  )
}

// Separate entry point keeps non-membership and client-upgrade execution out
// of the script referenced by ordinary packet receives and acknowledgements.
validator verify_membership {
  mint(
    redeemer: packet_proof.VerifyProofEnvelope,
    policy_id: PolicyId,
    transaction: Transaction,
  ) {
    expect
      validator_utils.require_exact_marker_mint(
        transaction.mint,
        policy_id,
        "",
        1,
      )
    let current_time =
      validator_utils.get_tx_valid_from(transaction.validity_range) * 1_000_000
    let request = builtin.un_constr_data(redeemer.proof)
    let kind = builtin.fst_pair(request)
    if kind == 0 {
      expect member: VerifyMembershipParams = redeemer.proof
      verify_member(member, current_time)
    } else if kind == proof_statement.acknowledgement_pair {
      expect [member, inner, path] = builtin.snd_pair(request)
      expect first: VerifyMembershipParams = member
      expect second: ExistenceProof = inner
      expect second_path: MerklePath = path
      // Authenticate the height, delay and complete first path to app_hash.
      expect verify_member(first, current_time)
      // The outer proof's value is now the authenticated IBC store root.
      expect [iavl, _] = first.cs.proof_specs
      expect [_, outer] = first.proof.proofs
      expect CommitmentProof_Exist { exist: store } = outer.proof
      expect [prefix, key] = second_path.key_path
      expect prefix == store.key
      proof.calculate_checked_existence_root(second, iavl, key, first.value) == store.value
    } else {
      False
    }
  }

  else(_) {
    fail
  }
}
