# Mithril reference vectors

This harness signs and aggregates STM certificates with the mithril-stm and
fixed crates that the Mithril mainnet aggregator 0.9.22 (`3f6cb73`) builds
with. The light client's Mithril verifier tests consume its output.

```sh
cargo run --release --manifest-path tests/mithril-reference/Cargo.toml \
  | gzip -9 > cosmos/cardano-probabilistic-light-client-core/testdata/mithril/stm-reference-vectors.json.gz
```

The output holds U8F24 conversions of phi_f values, including half points
between encodings, and certificates for several parameter sets and stake
distributions. For each certificate it has every signer's winning indices
and the aggregate signature. The signers use a fixed seed, so the output is
reproducible.

The `certificate_workload` example generates and verifies synthetic concatenation proofs with `mithril-stm 0.12.0`. It uses the mainnet parameters `k = 1944`, `m = 16948` and `phi_f = 0.2`. The default output is a chain of eight stake certificates. A single-signer committee signs the first seven epochs and hands over to the larger committee for the eighth. The final certificate has 250 contributing signers out of 2,661 registered. Passing `--larger` produces one certificate with 504 contributing signers out of 2,661. Both use synthetic stake distributions and only include certificate fields the Go verifier reads.

From the repository root, regenerate the compressed fixtures with these commands.

```sh
fixtures=cosmos/cardano-probabilistic-light-client-core/testdata/mithril
cargo run --release --manifest-path tests/mithril-reference/Cargo.toml --example certificate_workload \
  | gzip -n -9 > "$fixtures/benchmark-chain.jsonl.gz"
cargo run --release --manifest-path tests/mithril-reference/Cargo.toml --example certificate_workload -- --larger \
  | gzip -n -9 > "$fixtures/benchmark-larger.jsonl.gz"
```
