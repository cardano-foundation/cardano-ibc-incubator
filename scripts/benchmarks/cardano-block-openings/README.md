# Cardano block openings

An empty block can grow when two short CBOR fields become 32-byte digests. This comparison uses the production opening for every block, including all 1,599 that grew. It never switches back to the full block. Four blocks needed pool signatures and retained their witness sets.

The sample covers the first day of mainnet epochs 600, 625 and 650. Gateway and Go produced identical openings for all 12,919 blocks. The original bodies with their headers took 149,244,086 bytes. The openings took 92,870,946 bytes.

Each update starts one block after the previous one and stays within one day. Both sides carry identical headers after the anchor. Across 12,847 updates with one body and 24 headers the median byte saving was 4.53%. All took seven append steps. Across 12,538 updates with 97 bodies and 31 headers the median saving was 33.95%. The middle 80% saved 22.16% to 41.66%. Advancing by 97 bodies at a time gave a median of 34.24% across 131 updates.

The [packing comparison](state/windows_test.go) uses the current gas rates and four-block limit for both sets of lengths. For large updates the mean witness charge fell from 154.64 million to 107.47 million gas. The mean step count fell from 32.47 to 32.02. Only 3,012 large updates needed fewer steps. These calculations exclude host charges. See the [Injective transfer measurements](../../../tests/injective-probabilistic-lifecycle/README.md) for fees.

The receiver took 5.09 seconds for all three days of openings. The previous full-block path took 7.41 seconds or 6.90 seconds with its duplicate commitment check removed. These are medians of five single-core runs on an Apple M5 with Go 1.26.11. They include decoding, body authentication and pool certificate checks. They exclude witness construction, header cryptography and state updates.

## Reproduction

Run from this directory. The first command checks individual fixtures and signed synthetic histories. It also replays packing from the saved sizes without downloading blocks. Go's test overlay lets the benchmark call the same private packing functions as the verifier.

```sh
python3 run.py
python3 run.py -run '^$' -bench '^BenchmarkSelectiveBlockOpening$' -benchmem -benchtime=300ms -count=5 -cpu=1
```

For a full replay, fetch the [Mithril immutable files](https://aggregator.release-mainnet.api.mithril.network/aggregator/artifact/cardano-database) with Bash. The replay pins each day's SHA-256 digest and checks consecutive heights, increasing slots, parent hashes and body commitments. It checks the packet scanner's inputs and outputs and compares pool certificates against the full decoder. It does not validate mainnet leader eligibility.

```bash
set -euo pipefail
export CARDANO_MAINNET_CHUNKS="$(mktemp -d)"
base=https://storage.googleapis.com/cdn.aggregator.release-mainnet.api.mithril.network/cardano-database/immutable
for n in 08048 08049 08050 08051 08548 08549 08550 08551 09048 09049 09050 09051
do
  curl -fsSL --retry 3 "$base/$n.tar.zst" | zstd -dc | tar -xOf - "immutable/$n.chunk" > "$CARDANO_MAINNET_CHUNKS/$n.chunk"
done
python3 run.py
python3 run.py -run '^$' -bench '^BenchmarkMainnetBlockOpenings$' -benchmem -benchtime=1x -count=5 -cpu=1
```

With Gateway dependencies installed, run `python3 run.py -run '^TestMainnetGatewayOpenings$'` to check every encoded byte against Gateway. Run `UPDATE_OPENING_SIZES=1 python3 run.py` to regenerate `testdata/mainnet-openings.csv.gz` from the downloaded chunks. It records epoch, block height, original size, opening size, header size and pool certificate count.

`pallas-blocks.json.gz` contains the 14 Babbage and Conway [Pallas fixtures](https://github.com/txpipe/pallas/tree/77b6e37bba66f054011cedd2a838c374154a1943/test_data) accepted by the full decoder. The pinned decoder rejected `conway4.block`, `conway5.block` and `conway8.block`. The samples include a pool certificate in `babbage10.block` and an 81,971-byte block in `babbage9.block`. They are a convenience sample. Copyright 2021 Santiago Carmuega. Distributed under [Apache 2.0](../../../LICENSE).

To regenerate the file, run this from this directory with `PALLAS` set to a checkout at `77b6e37bba66f054011cedd2a838c374154a1943`. The script decodes hex and removes the two-byte era wrapper. Only the original block CBOR counts towards benchmark sizes.

```sh
python3 - <<'PYTHON'
import base64, gzip, json, os
from pathlib import Path

samples = []
for path in sorted((Path(os.environ["PALLAS"]) / "test_data").glob("*.block")):
    if not path.stem.startswith(("babbage", "conway")) or path.stem in {"conway4", "conway5", "conway8"}:
        continue
    raw = bytes.fromhex(path.read_text())
    assert raw[:2] in (bytes([130, 6]), bytes([130, 7]))
    samples.append(dict(name=path.stem, raw=base64.b64encode(raw[2:]).decode()))
assert len(samples) == 14
data = (json.dumps(samples, separators=(",", ":")) + "\n").encode()
Path("testdata/pallas-blocks.json.gz").write_bytes(gzip.compress(data, mtime=0))
PYTHON
```
