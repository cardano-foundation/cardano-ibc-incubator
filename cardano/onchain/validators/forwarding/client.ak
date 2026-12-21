use aiken/builtin
use aiken/collection/pairs
use cardano/address.{Credential, Script}
use cardano/certificate.{Certificate}
use cardano/transaction.{OutputReference, Spend, Transaction}
use ibc/auth.{AuthToken}
use ibc/client/ics_007_tendermint_client/cached/identity
use ibc/client/ics_007_tendermint_client/client_datum.{ClientDatum}
use ibc/implementation/spending_cached_client
use ibc/utils/forwarding
use ibc/utils/validator_utils

validator client(
  administrative_script: ByteArray,
  host_policy: ByteArray,
  staged_script: ByteArray,
  cached_script: ByteArray,
  cache_policy: ByteArray,
  recovery: Credential,
) {
  withdraw(own_ref: OutputReference, _account: Credential, tx: Transaction) {
    expect Some(input) = transaction.find_input(tx.inputs, own_ref)
    expect Some(raw) = pairs.get_first(tx.redeemers, Spend(own_ref))
    let encoded = validator_utils.get_inline_datum(input.output)
    if builtin.un_constr_data(raw).1st == 6 {
      // The pinned verifier decodes the full client state, checks the cache
      // name against this token and validates both continuations. Here bind
      // this particular input and the deployment's cache minting policy.
      expect Pair(0, [_, subject, _]) = builtin.un_constr_data(encoded)
      expect token: AuthToken = subject
      expect auth.contain_auth_token(input.output, token)
      expect identity.update_cache_token(raw).policy_id == cache_policy
      forwarding.require_zero(Script(cached_script), subject, tx)
    } else {
      expect datum: ClientDatum = encoded
      spending_cached_client.validate(
        True,
        host_policy,
        staged_script,
        cached_script,
        cache_policy,
        recovery,
        Some(datum),
        raw,
        own_ref,
        tx,
      )
    }
  }

  publish(_redeemer: Void, certificate: Certificate, tx: Transaction) {
    forwarding.deregister_implementation(administrative_script, certificate, tx)
  }

  else(_) {
    fail
  }
}
