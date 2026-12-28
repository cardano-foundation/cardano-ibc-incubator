# Cardano voucher registration

Before sending ATOM to Cardano over `channel-7`, someone must register
`transfer/channel-7/uatom` once. Anyone with a funded Cardano wallet can
do this. Everyone using that trace shares the same
[CIP-68 reference NFT](https://cips.cardano.org/cip/CIP-0068).
The NFT records the trace. It does not certify the issuer or create any
spendable ATOM. Minting vouchers still requires a verified IBC packet.

## Register an asset

Open **Register asset** in the dapp and choose the source chain and asset.
The list includes configured assets and tokens reported by that chain's
bank module. Opening registration from a transfer preselects both options.
The dapp verifies the transfer route and displays the channel and full
trace for review. If it cannot identify a unique route, it stops before
asking for a signature.

Review the ADA that will stay locked and the network fee before signing.
The sponsor cannot reclaim that ADA. Even a return of the entire circulating
supply leaves the NFT in place. Only authorized shutdown can reclaim it
after voucher dependencies have drained.

Wait for confirmation before sending. The dapp checks the registration
before a Cosmos send. A packet sent from another app can arrive first.
Hermes defers that receive until registration or packet timeout and can
continue relaying unrelated packets. Returning assets from escrow and
acknowledging oversized mints require no registration.

The dapp uses the SDK's `isVoucherRegistered(fullDenom)` and
`buildVoucherRegistration(fullDenom, signer)`. The latter returns either
`registered: true` or an unsigned transaction with the locked lovelace and
fee. Gateway clients can request an unsigned transaction by posting
`full_denom` and `signer` to `/api/cardano/vouchers/register`.
If another registration spends the same bucket first, check the status
again and review a fresh transaction before signing.

## Worked example

For `transfer/channel-7/ada`, the Cardano voucher token name is `0014df10e642eadec7484f574b3f69ed0efecfe09b4530787b72417084675d8f`. The first four bytes are the CIP-67 fungible-token label. The remaining 28 bytes are the hash used to look up the full trace.

Replace the label `0014df10` with `000643b0` and keep the policy ID to locate
the reference NFT. Check that its output is at the deployed metadata script
and holds exactly one such token. Compare the decoded Plutus data with
the expected fields in contract order. Equivalent CBOR encodings are valid.
Recompute the 28-byte BLAKE2b hash of `fullDenom` before using the trace.

Hashing that recovered trace with SHA-256 gives the Cosmos denomination
`ibc/295902A2AC8AF68262566DB16795B73ED2D2B31C5B05FFF6A3299008DCB42FB1`.
This is a different lookup key. The Gateway and SDK resolve it by reading
verified metadata at the script address. They use the same records to list
assets. A direct lookup by Cardano asset ID needs only the matching NFT.

The Gateway orders pages by full denomination. The first page needs all
traces, so it requests the inline datums together using Kupo's
`resolve_hashes`. Each refresh checks the current unspent outputs. It reuses
verified metadata only for unchanged outputs and fetches missing datums in
groups of up to 16. A failed refresh returns an error.

## Registration proof

A transaction can omit an existing NFT from its reference inputs. A validator
therefore needs a proof that this particular voucher has never been registered
before it allows the transaction to mint a new reference NFT.

The first four bits of the voucher hash select one of 16 buckets. Each holds
a 32-byte sparse Merkle root. An immutable directory identifies the bucket
tokens. The existing `trace_registry` manifest fields identify the directory,
validator address and identifier policy. These outputs are local to Cardano
and do not change the IBC state root or counterparty proofs.

The tree key is the uppercase hexadecimal voucher hash encoded as UTF-8.
The registered value is the single byte `01`. The transaction proves absence
against the spent root and inserts that value. The transaction must
mint exactly one matching reference NFT with the correct datum. It cannot
mint spendable vouchers.
The validator requires the exact next root and preserves the bucket token
and ADA reserve. The proof can omit consecutive empty siblings starting at
the leaf. The remaining path must still reach the root at depth 64.

The Gateway rebuilds a bucket from the names of unspent reference NFTs after
a restart, rollback or competing update. It can do this without reading
their metadata. It only uses a cached tree if the root equals
the current bucket root. An incomplete reconstruction or provider failure
stops preparation. All voucher receives and refunds reference the NFT directly
and need no bucket update.

## Limits and deployment

The old entry and archive limits are gone. New denominations still have a
256-byte limit and at most eight trace hops. New registrations in one bucket
compete for its output. Each new voucher still needs an NFT output with
minimum ADA. Packet lane balance limits and transaction execution budgets
apply independently.

Deploy a fresh bridge with matching contracts and builders. The previous
directory and list datums are incompatible. Initializing empty roots over an
existing set of vouchers would lose the uniqueness record.

## Voucher amounts

Send at most `9223372036854775807` base units per packet that mints a Cardano
voucher. For an 18-decimal asset this is `9.223372036854775807` tokens. ICS-20
preserves the original integer amount. Changing the display decimals cannot
increase the [Cardano mint limit](https://github.com/IntersectMBO/cardano-ledger/blob/master/eras/conway/impl/cddl/data/conway.cddl#L519-L525).

If an incoming packet exceeds this limit, Cardano verifies the packet and
records a receipt with `{"error":"Cardano voucher mint limit exceeded"}`.
It leaves balances and the registration set unchanged. A relayer can submit
the acknowledgement proof to refund the sender before the packet times out.

The same limit applies when returning vouchers because a timeout or error
acknowledgement must be able to mint the full refund. Gateway retries one
request at a time if the combined burn of one asset would exceed the
signed 64-bit range. Releasing native assets from escrow does not mint vouchers.
