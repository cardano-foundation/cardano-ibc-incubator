"""Summarize measured costs against the candidate rates and SDK reference."""
import json
import hashlib
from pathlib import Path
import re
import sys

root = Path(__file__).resolve().parents[3]
out = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else Path(__file__).parent / 'results'
source = (root / 'cosmos/cardano-probabilistic-light-client-core/state/cbor_gas.go').read_text()
rates = {name: int(value.replace('_', '')) for name, value in re.findall(r'(CBOR\w+Gas)\s+uint64\s*=\s*([\d_]+)', source)}
def benchmarks(path):
    rows = []
    for line in path.read_text().splitlines():
        if not line.startswith('Benchmark'):
            continue
        parts = line.split()
        row = {parts[i+1]: float(parts[i]) for i in range(2, len(parts)-1, 2)}
        row['name'] = parts[0]
        rows.append(row)
    return rows
warm = benchmarks(out / 'decoder.txt')
fresh = [json.loads(line) for line in (out / 'first-use.jsonl').read_text().splitlines()]
reference = max(r['gas/op'] / r['ns/op'] for r in benchmarks(out / 'sdk-reference.txt'))
full = [{'case': r['name'], 'nanoseconds': r['ns/op'], 'bytes': r['input-B'], 'allocated_bytes': r['B/op'], 'run': 'warm'} for r in warm if re.search(r'/full(?:-[0-9]+)?$', r['name'])]
full += [dict(r, run='fresh') for r in fresh if r['path'] == 'full']
# Compare the entire opening path to just the typed decoding budget.
openings = [dict(case=r['name'], nanoseconds=r['ns/op'], bytes=r['input-B'], allocated_bytes=r['B/op'], run='warm') for r in warm if re.search(r'/opening(?:-[0-9]+)?$', r['name'])]
openings += [dict(r, run='fresh') for r in fresh if r['path'] == 'opening']
for row in full + openings:
    row['gas'] = rates['CBORDecodeBaseGas'] + rates['CBORDecodeByteGas'] * row['bytes']
    row['sdk_reference_margin'] = row['gas'] / (row['nanoseconds'] * reference)
scan = []
for row in fresh:
    if row['path'] != 'envelope':
        continue
    gas = rates['CBORScanBaseGas'] + rates['CBORScanByteGas'] * row['bytes']
    # Conservatively allow two cold envelope+commitment passes per witness.
    scan.append(dict(row, gas=gas, sdk_reference_margin=gas / (2 * row['nanoseconds'] * reference)))
summary = {
    'rates': rates,
    'rate_source_sha256': hashlib.sha256(source.encode()).hexdigest(),
    'warm_samples': len(warm), 'fresh_samples': len(fresh),
    'fixture_count': len({r['name'].split('/')[1] for r in warm}),
    'sdk_reference_gas_per_microsecond': reference * 1000,
    'opening_samples': len(openings),
    'lowest_opening_margin': min(openings, key=lambda r: r['sdk_reference_margin'], default=None),
    'slowest_full_decode': max(full, key=lambda r: r['nanoseconds']),
    'lowest_full_decode_margin': min(full, key=lambda r: r['sdk_reference_margin']),
    'lowest_two_pass_scan_margin': min(scan, key=lambda r: r['sdk_reference_margin']),
    'maximum_witness_decode_gas': rates['CBORDecodeBaseGas'] + rates['CBORDecodeByteGas'] * 98304,
    'one_maximum_witness_native_scan_decode_gas': (200000 + rates['CBORScanBaseGas'] + rates['CBORScanByteGas'] * 98304 + rates['CBORDecodeBaseGas'] + rates['CBORDecodeByteGas'] * 98304),
    'block_batch_budget_gas': 20000000,
    'limitations': 'Observed margins against SDK default signature pricing on one local CPU. They are not production guarantees or a proof of the worst case. Synthetic bodies need not be ledger-valid. Allocated bytes are cumulative, not peak RAM. Other verification and SDK store work are excluded from the batch gas subtotal.'
}
(out / 'summary.json').write_text(json.dumps(summary, indent=2) + '\n')
print(json.dumps(summary, indent=2))
