The probabilistic client has one storage format. The native replay verifies bounded transactions against the pinned Injective application and captured destination limits. Historical reports under `evidence/` show why the removed inline implementation could not fit those limits. That implementation is no longer selectable or executable.

The [live readiness rehearsal](READINESS.md) adds real CometBFT RPC, Hermes signing and event collection to the native application run. Its local parameter profile and remaining production gates are recorded separately from the controlled-clock evidence below.

The snapshot format has a bounded execution replay. Its [recorded results](evidence/bounded-results.json) use the same pinned native `InjectiveApp` and captured gas parameters. A separate socket ABCI process executes the actual application with persistent stores and a controlled clock. The source CLI does not support standalone ABCI. This replay therefore does not measure public CometBFT inclusion or elapsed detection time. It uses seven days of source trust for the deliberately sparse synthetic Cardano history.

Prepare the native graph with the bounded helper target. `prepare.sh` still builds `injectived`. The bounded helper constructs that same native application for the controlled-clock replay.

```sh
INJECTIVE_PROBE_IMAGE=local/injective-bounded-verification \
INJECTIVE_PROBE_BUILDER_IMAGE=local/injective-bounded-verification-builder \
INJECTIVE_PROBE_HELPER_IMAGE=local/injective-bounded-verification-probe \
INJECTIVE_PROBE_TARGET=bounded-probe \
bash tests/injective-probabilistic-lifecycle/prepare.sh "$HOME/injective-bounded-build"

python3 tests/injective-probabilistic-lifecycle/run_bounded.py "$HOME/injective-bounded-size" --fixture size
python3 tests/injective-probabilistic-lifecycle/run_bounded.py "$HOME/injective-bounded-limit" --fixture limit
python3 tests/injective-probabilistic-lifecycle/run_bounded.py "$HOME/injective-bounded-small-proposal" --fixture limit --small-proposal
python3 tests/injective-probabilistic-lifecycle/run_bounded.py "$HOME/injective-bounded-combined" --fixture combined --small-proposal
python3 tests/injective-probabilistic-lifecycle/run_bounded.py "$HOME/injective-bounded-lifecycle" --fixture lifecycle
python3 tests/injective-probabilistic-lifecycle/run_bounded.py "$HOME/injective-bounded-lifecycle" --fixture lifecycle --resume
python3 tests/injective-probabilistic-lifecycle/run_bounded.py "$HOME/injective-session-discard" --fixture size --discard-attacks
```

The [ICS-20 regression baseline](evidence/opening-deliveries.csv) records gas, fees, signed bytes, packing and delivery time. The `full` and `selective` rows come from `65ce34bbd`. The `v1` rows use an opening for every body. An empty block costs slightly more. The median-size 16-body and 97-body updates still saved about 17% in fees over full blocks.

Each size uses four windows from the [mainnet replay](../../scripts/benchmarks/cardano-block-openings/). The percentile ranks the original window by bytes. We kept the transaction data and added a packet transition at the anchor in a locally signed history. Each run used a fresh local Injective chain with 2,500 pools and Hermes packing up to four blocks per step. The median-size rows report medians of five deliveries. Other rows report one delivery.

Totals cover the client update through a successful voucher mint. The `update_` columns exclude packet receipt. Fees are actual local debits in atomic INJ at `500000000inj` per gas with the Hermes `1.8` multiplier. Timing starts with the evidence ready. It excludes Cardano settlement and acknowledgement relay back to Cardano.

For a repeatable decoder regression install Gateway dependencies and run `python3 tests/injective-probabilistic-lifecycle/run_bounded.py "$HOME/injective-bounded-openings" --fixture size --benchmark-openings`. The benchmark starts a fresh database and writes `opening-benchmark.json`. It excludes the stake certificate and holds packing at one block per step. The 35 bodies have padded auxiliary data. This fixture used 133 transactions and 274,033 signed bytes with about 186.2 million gas. The historical full-block run used 1,705,817 signed bytes and 360.8 million gas.

The discard regression funds a second account and interleaves its signed discard attempts with every step of an honest challenge. It checks transaction admission and sends each attempt into a block to require rejection during consensus execution. Each attempt must fail without changing the persisted session. The challenger must finish and commit the freeze before the proposal's deadline. The driver then advances the controlled host clock past the sessions' expiry. The second account must be able to discard an abandoned session and clean up the expired challenge session while the subject client is frozen. `bounded-session-discard-result.json` records the two accounts and the committed results.

The [captured run](evidence/session-discard-results.json) rejected all 131 discard attempts during admission and block execution. The honest freeze committed with 40,530 seconds left before the deadline. Both expired cleanup transactions then committed under the second account.

The earlier full-block size and near-limit observations admitted their proposals and committed honest challenges on the resulting state. One case gives the proposal 13 pool rows and the alternative 4,000 rows. Including the approximately 80 KiB body case, their largest signed transaction is 83,360 bytes. Peak execution is about 2.48 million gas. The largest requested allowance is about 4.45 million gas after the `1.8` multiplier. Their public client is 531 bytes and the final receipt challenge uses about 161,000 execution gas. These are measurements of these fixtures rather than worst-case certification for every supported mutation pattern.

The lifecycle opens a channel and receives a packet. It then commits the proposal and challenge, rejects frozen proof use and rejects unauthorized recovery. Expedited governance approves the replacement. The bounded recovery continuation installs generation `2`. Early proof use fails. Proofs at a genuinely accepted height from the discarded generation still fail after the fresh window. Subsequent packets produce 300 voucher units and three successful acknowledgements. Restart checks the persisted client and those acknowledgements.

The [single-format regression](evidence/single-format-results.json) reran the two-account scenario after removing inline storage. The honest challenge completed and froze the client 40,530 seconds before its deadline. All 131 active-session discard attempts were rejected. Expired discard and cleanup remained permissionless.

Client creation has a separate native replay that uses the client state, consensus state and import messages from Gateway's 5,376-row initialization plan. It starts with no IBC client in genesis. Every signed `MsgCreateClient` and bounded `MsgUpdateClient` passes simulation, CheckTx, ReCheckTx and committed execution. The application restarts after sixteen imports and resumes the same client from its saved cursor. The replay uses the captured destination gas limits and a controlled ABCI clock. It does not exercise a live Hermes connection or CometBFT inclusion.

In the [5,376-row replay](evidence/stake-table-capacity.json) the fixture retained 32,256 registered pools. The application committed all 3,915 imports and reached the Gateway checkpoint. Peak execution used 23,264,518 gas against the 36 million target.

In the earlier [32 MiB input calibration at 4,608 rows](evidence/stake-table-capacity-32mib.json) the fixture retained 27,648 registered pools across six epochs. The native application resumed all 3,471 imports and reached the Gateway checkpoint. Peak execution used 23,131,885 gas.

The earlier [5,000-row replay with a smaller registry](evidence/stake-table-5000-results.json) committed creation and all 1,442 imports. Its largest signed transaction was 8,427 bytes and peak execution was 16,565,232 gas. The client reached the checkpoint supplied by Gateway.

The earlier [4,000-row creation replay](evidence/client-initialization-results.json) committed creation and all 992 imports. The signed creation transaction was 2,562 bytes. The largest transaction was 8,012 bytes and peak execution was 1,129,587 gas. The client finished with `bootstrap_pending = false` and status `Active`.

After building the Gateway dependencies and preparing the native builder above, run:

```sh
CLIENT_INITIALIZATION_FIXTURE=/tmp/cardano-client-initialization.pb.json \
  npm --prefix cardano/gateway test -- --runTestsByPath src/query/test/client-initialization.spec.ts
docker build --build-context probe_src=tests/injective-probabilistic-lifecycle/probe \
  -f tests/injective-probabilistic-lifecycle/Dockerfile.initialization \
  -t local/injective-client-initialization .
python3 tests/injective-probabilistic-lifecycle/run_initialization.py \
  /tmp/cardano-client-initialization.pb.json /tmp/cardano-client-creation-results
```

The runner creates its own Docker volume and containers. It copies the evidence to the requested fresh output directory and removes those Docker resources when it finishes.

### Whole-block validator benchmark

From the repository root, build the pinned `injectived` with the Cardano module and run 100 samples per workload on Linux or macOS. Both paths below must be new directories. The build uses Go 1.26.11 with portable BLST and the runner uses Python 3.11 or later.

```sh
tests/injective-probabilistic-lifecycle/block-budget/build.sh /tmp/injective-budget-build
python3 tests/injective-probabilistic-lifecycle/block-budget/run.py /tmp/injective-budget-build /tmp/injective-budget-results
```

Injective checks each proposal during setup. Each sample starts a fresh process, reopens a copy of the same populated database and executes one signed block through `FinalizeBlock` and `Commit`. Ordinary bank transfers fill the remaining requested gas in each block. The other workloads include the mainnet epoch 661 Mithril certificate, two consecutive continuations over a signed 257-registration fixture, and an IBC packet with either a protobuf or legacy JSON proof. The runner records actual gas, execution and commit times, and the process RSS high-water mark through commit in `samples.jsonl`. It writes percentiles and host details to `summary.json`. These timings cover application execution with a controlled block clock and exclude CometBFT proposal and network time.

The [local Apple M5 results](evidence/block-budget-macos-arm64/summary.json) include [all 500 samples](evidence/block-budget-macos-arm64/samples.jsonl.gz).

In 20 paired Linux replays of the 867-transaction block containing the epoch 661 certificate, p95 finalize-and-commit time was 343 ms with blst and 340 ms with gnark on amd64. On arm64 it was 316 ms and 321 ms respectively. Both verifiers committed the same app hash and charged 115,395,617 gas on each host. The gnark verifier met the 10% p95 regression budget for this workload. [Native Linux benchmark runs](https://github.com/cardano-foundation/cardano-ibc-incubator/actions/runs/48136194544)

### Mithril certificate workloads

With mainnet parameters, a 315,425-byte certificate with 250 contributing signers used 23,262,241 gas in the Go core. A 617,473-byte certificate with 504 contributing signers used 38,843,017. The second fits the 880,000-byte message limit. It exceeds the 36 million gas default in the standalone verifier and `cmd/bootstrap`. The [Gateway now allows 50 million gas](https://github.com/cardano-foundation/cardano-ibc-incubator/commit/c7e838a34aabc9dd3a5b1a48d373d7d052289613) per offline verification pass. The Rust reference harness generated and verified both proofs with 2,661 registered signers. They use synthetic stake and omit optional aggregator metadata. JP's simulation with the real stake distribution selected about 250 signers and averaged 527 KiB for the full certificate. [Fixture generator](../mithril-reference/README.md) · [Upstream simulation](https://github.com/IntersectMBO/mithril/issues/3748#issuecomment-7479104481)

The tables use medians of five runs on an Apple M5 with macOS 26.4 and Go 1.26.11. Both binaries use the blst backend from [light client revision `ccfef1b`](https://github.com/cardano-foundation/cardano-ibc-incubator/tree/ccfef1bea86fc8b23a07d3ced3d960f82fdd1a76/cosmos/cardano-probabilistic-light-client-core). Each core sample runs one verification in a new process with a meter large enough to finish. CPU includes all process threads during verification. Peak resident memory includes process startup and fixture setup. Allocated memory counts cumulative allocation during verification. [Raw core samples](evidence/mithril-certificate-workloads/core.jsonl)

| Core workload | Certificate bytes | Core gas | CPU ms | Allocated MiB | Peak resident MiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| Valid, 250 signers | 315,425 | 23,262,241 | 170 | 31.2 | 32.9 |
| Valid, 504 signers | 617,473 | 38,843,017 | 283 | 52.7 | 35.1 |
| Invalid Merkle proof | 315,425 | 13,165,825 | 118 | 21.5 | 33.2 |
| Invalid aggregate signature | 315,417 | 15,715,817 | 132 | 21.8 | 32.5 |
| Final lottery check fails | 315,419 | 23,262,235 | 161 | 31.2 | 33.8 |
| Invalid final byte in outer JSON | 880,000 | 1,080,000 | 3 | 0.8 | 31.2 |
| Wrong type for `k` | 880,000 | 1,080,000 | 3 | 1.2 | 30.6 |
| Truncated JSON in the 504-signer proof | 880,000 | 1,080,000 | 39 | 11.5 | 35.2 |
| Wrong type for the last `signer_index` in the 250-signer proof | 880,000 | 13,530,000 | 117 | 21.7 | 34.1 |
| Eight valid certificates | 880,000 | 139,509,356 | 674 | 191.4 | 34.8 |
| Eighth certificate fails its final lottery check | 880,000 | 139,509,356 | 664 | 191.4 | 35.2 |

The four malformed inputs use trailing whitespace to reach 880,000 bytes. The first two fail before the verifier decodes `multi_signature`. Removing the final brace from the JSON inside that field makes the verifier scan the entire proof. Quoting the last `signer_index` lets it decode 249 signatures and their verification keys before rejection. Those 498 point decodes cost 12,450,000 gas.

The 250-signer proof contains 1,944 distinct lottery indices and 31 Merkle proof nodes. The 504-signer proof contains 1,946 indices and 85 nodes. The batch covers eight consecutive epochs and includes the 250-signer certificate last. Its compact certificates total 586,566 bytes. Trailing JSON whitespace brings both batch cases to the byte limit. The core alone charges more than the captured Injective per-transaction limit of 75 million, so this batch would need to be split. Other signer distributions and proof shapes can cost more.

On [Injective revision `6632cef`](https://github.com/InjectiveFoundation/injective-core/commit/6632cef271f7482f39f9c5d4b085adc1370e8b7e) the 250-signer certificate produced a 315,868-byte signed update. Each host trial opened a copy of the same database in a new process.

For `CheckTx` and `ReCheckTx` the benchmark installs [Injective’s admission handler](https://github.com/InjectiveFoundation/injective-core/blob/6632cef271f7482f39f9c5d4b085adc1370e8b7e/injective-chain/app/app.go#L527-L540) with a fresh transaction decoder cache. Each recheck first admits the transaction and commits an empty block. Replacing the decoder after this setup keeps the transaction in the mempool. Warm trials decode the signed transaction once before measurement. The runner requires one cache miss in each cold trial and one hit in each warm trial.

Simulation and committed execution bypass that cache. For these paths a warm trial runs one extra simulation before measurement. The operating system can cache files throughout. CPU time excludes setup. The raw samples report the process RSS high-water mark before and after the measured call. The table shows the latter.

Within each phase all ten runs charged identical gas and all committed trials produced the same application hash. [Raw host samples](evidence/mithril-certificate-workloads/host.jsonl)

| Host path | Transaction gas | Cold CPU ms | Warm CPU ms | Cold peak MiB | Warm peak MiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| Simulation | 27,558,039 | 175 | 175 | 182.9 | 184.1 |
| `CheckTx` | 27,235,955 | 172 | 173 | 175.0 | 174.7 |
| `ReCheckTx` | 26,916,669 | 172 | 171 | 188.7 | 189.4 |
| `FinalizeBlock` and `Commit` | 27,563,059 | 179 | 175 | 176.8 | 187.1 |

#### Conservative upper bound for one valid certificate

Under these mainnet parameters each contributing signer has at least one distinct winning index. The verifier accepts at most `m = 16,948` distinct indices. A valid certificate therefore pays for at most 16,948 signer entries and lottery checks. The 880,000-byte limit caps the base, byte and fixed aggregate charges at 1,130,000 gas. Each signer needs two point decodes and one aggregation charge. Its Merkle path can cost one leaf hash and at most two hashes at each of 64 levels. Each index is visited twice.

The lottery accounts for most of the uncertainty. Its Taylor comparison stops after at most 1,000 terms. For `phi_f = 0.2` the binary64 value of `-ln(1 - phi_f)` has a denominator at most `2^55`. Multiplication by a signer's share of registered stake gives an argument `x < 1/4` with denominator `d < 2^119`. At term `n` the term and partial sum have denominators dividing `d^n × n!`. Since the sum is less than two and `n! ≤ 2^(10n)`, each tracked numerator and denominator fits in 2,048 words of 64 bits. The comparison value uses at most 513 bits.

Using the [current gas charges](../../cosmos/cardano-probabilistic-light-client-core/mithril/crypto/gas.go) gives a conservative ceiling of `1,130,000 + 16,948 × (60,000 + 129 × 100 + 2 × 50 + 1,500 + 1,000 × 32 × 2,048²) = 2,274,723,317,900,000` core gas. This assumes every index uses every Taylor term at the largest word size. It is too loose to size a transaction. The 38,843,017-gas fixture demonstrates that a valid certificate can exceed the standalone limit. Host transaction overhead is measured separately above.

#### Reproduce the measurements

Run all eleven workloads from the repository root. To reproduce a process peak, run one named case per invocation, for example with `-bench '^BenchmarkMithrilCertificateWorkloads$/^large$'`. The host benchmark needs a fresh output directory and the pinned build from the whole-block benchmark above.

```sh
python3 scripts/test-light-client.py --benchmarks core ./state -run '^$' -bench '^BenchmarkMithrilCertificateWorkloads$' -benchtime=1x -benchmem
python3 tests/injective-probabilistic-lifecycle/block-budget/mithril.py \
  /tmp/injective-budget-build /tmp/mithril-host-results --samples 5
```

#### Single certificates near the byte limit

A valid 869,395-byte certificate needed 50,555,747 gas in the Go verifier. Replaying that pass with the Gateway's default 50 million gas limit returned `ErrVerificationBudget`. The signed Injective update committed for 62,058,307 gas. All four updates fit the [captured 75 million gas limit](evidence/network-snapshot/capture.json). The highest observed cost leaves 7,896,837 gas. Other certificates can cost more.

| Case | Certificate bytes | Signers | Winning indices | Merkle nodes | Core gas | Signed bytes | Commit gas |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `spread` | 847,317 | 621 | 1,948 | 507 | 46,178,485 | 847,760 | 57,392,711 |
| `quorum` | 869,395 | 694 | 1,944 | 235 | 50,555,747 | 869,838 | 62,058,307 |
| `extra` | 850,005 | 703 | 2,400 | 87 | 52,838,365 | 850,448 | 64,088,723 |
| `dense` | 856,901 | 693 | 3,302 | 53 | 55,762,101 | 857,344 | 67,103,163 |

The [Rust generator](../mithril-reference/README.md) produced and verified each certificate with synthetic stake and no padding or optional aggregator metadata. The first two cases use the usual selection target of 1,944 distinct indices. The last two ask the clerk to collect at least 2,400 and 3,300 respectively. Both verifiers use the same mainnet parameter set as above in all four cases. The number of contributing signers and proof nodes also varies, so these measurements do not isolate the cost of any one field.

| Case | Core CPU ms | Core peak MiB | Signed update CPU ms | Host peak MiB |
| --- | ---: | ---: | ---: | ---: |
| `spread` | 300 | 35.3 | 346 | 197.2 |
| `quorum` | 324 | 35.5 | 371 | 199.2 |
| `extra` | 340 | 35.7 | 381 | 198.4 |
| `dense` | 361 | 35.4 | 408 | 199.0 |

These are medians of five fresh processes per case on an Apple M5 with macOS 26.4, Go 1.26.11 and `blst`. CPU covers core verification or a cold `FinalizeBlock` and `Commit` with one signed `MsgUpdateClient`. Peak resident memory includes process setup. Each core trial measures an unrestricted verification first and then checks the result with the offline gas meter. Each host trial uses a local Injective binary and a database initialized for that committee. The signed transaction requests the maximum gas allowed by the captured fee parameters. The [summary](evidence/mithril-certificate-limits/summary.json) and [raw samples](evidence/mithril-certificate-limits/samples.jsonl.gz) also cover simulation, `CheckTx`, `ReCheckTx` and warm trials.

Use the pinned build from the [whole-block benchmark](#whole-block-validator-benchmark) and a fresh output directory. All four certificates also passed a separate core replay with `--offline-gas 60000000`.

```sh
python3 tests/injective-probabilistic-lifecycle/block-budget/mithril_limits.py \
  /tmp/injective-budget-build /tmp/mithril-limit-results --samples 5
```
