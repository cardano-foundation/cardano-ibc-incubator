use aiken/collection/list
use aiken/collection/pairs
use cardano/address.{Credential, Script}
use cardano/certificate.{Certificate, UnregisterCredential}
use cardano/transaction.{Transaction, Withdraw}
use ibc/client/ics_007_tendermint_client/client_redeemer.{
  ReclaimImplementationDeposits,
}

/// Bind a guard to one execution of a pinned script and its exact redeemer.
pub fn require_zero(
  credential: Credential,
  redeemer: Data,
  transaction: Transaction,
) -> Bool {
  expect Script(_) = credential
  and {
    pairs.get_all(transaction.withdrawals, credential) == [0],
    pairs.get_all(transaction.redeemers, Withdraw(credential)) == [redeemer],
  }
}

/// The administrative script already authenticates shutdown. Retire forwarded
/// credentials in the same transaction as that pinned script's deregistration
/// so ordinary scripts need not carry another copy of shutdown authorization.
pub fn deregister_with(
  administrative_script: ByteArray,
  certificate: Certificate,
  transaction: Transaction,
) -> Bool {
  expect UnregisterCredential { .. } = certificate
  list.any(
    transaction.certificates,
    fn(cert) {
      when cert is {
        UnregisterCredential { credential, .. } ->
          credential == Script(administrative_script)
        _ -> False
      }
    },
  )
}

/// Later registrations can have a different deposit. The pinned recovery
/// validator checks the same shutdown authority when it authorizes an earlier
/// refund batch by withdrawal. Its own certificate is reserved for the last batch.
pub fn deregister_implementation(
  administrative_script: ByteArray,
  certificate: Certificate,
  transaction: Transaction,
) -> Bool {
  let refund: Data = ReclaimImplementationDeposits
  deregister_with(administrative_script, certificate, transaction) || require_zero(
    Script(administrative_script),
    refund,
    transaction,
  )
}
