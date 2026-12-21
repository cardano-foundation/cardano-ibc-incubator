use cardano/transaction.{OutputReference, Transaction}
use ibc/client/ics_007_tendermint_client/cached/types.{CacheDatum}
use ibc/implementation/spending_validator_cache

validator validator_cache(
  session_policy: ByteArray,
  cached_script: ByteArray,
  staged_script: ByteArray,
) {
  spend(
    datum: Option<CacheDatum>,
    raw: Data,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect redeemer: Void = raw
    spending_validator_cache.validate(
      session_policy,
      cached_script,
      staged_script,
      datum,
      redeemer,
      own_ref,
      tx,
    )
  }

  else(_) {
    fail
  }
}
