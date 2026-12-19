# Go light client benchmarks

Run from the repository root. The first two commands exercise each workload once. Increase `-benchtime` and `-count` for timing comparisons.

```sh
python3 scripts/test-light-client.py --benchmarks core ./... -run '^$' -bench . -benchtime=1x
python3 scripts/test-light-client.py --benchmarks v8 . -run '^$' -bench . -benchtime=1x
python3 scripts/test-light-client.py --benchmarks core ./state -run '^$' -bench '^BenchmarkMithrilCertificateWorkloads$' -benchmem -benchtime=1x
```

The [Mithril reference harness](../../../tests/mithril-reference/) generates the compressed certificate fixtures. The [single-certificate benchmark](../../../tests/injective-probabilistic-lifecycle/README.md#single-certificates-near-the-byte-limit) measures the same inputs in this Go overlay and in signed Injective transactions. The [decoder](../cardano-cbor/run.py) and [gas calibration](../cardano-cbor-gas/run.py) scripts also use these Go test overlays. They prepare their own inputs and run cold decodes in fresh processes.
