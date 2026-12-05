"""Summarize Go benchmark samples without treating them as latency percentiles."""
import json
import re
import statistics
import sys
from pathlib import Path

root = Path(sys.argv[1])
fixtures = {r['name']: r for r in json.loads((root/'fixtures.json').read_text())}
samples = {}
for line in (root/'decoder.txt').read_text().splitlines():
    match = re.match(r'BenchmarkCardanoCBOR/(.+)/(full|primary|fallback|raw_fields|header)(?:-\d+)?\s+(\d+)\s+(.+)', line)
    if not match:
        continue
    name, path, iterations, metrics = match.groups()
    values = {unit: float(value) for value, unit in re.findall(r'([\d.]+)\s+(ns/op|input-B|B/op|allocs/op)', metrics)}
    assert int(values['input-B']) == fixtures[name]['bytes']
    samples.setdefault((name, path), []).append(values)
rows = []
for (name, path), runs in samples.items():
    assert len(runs) == 3, (name, path, len(runs))
    row = {'case': name, 'path': path, 'bytes': fixtures[name]['bytes'], 'samples': len(runs),
           'median_ms': statistics.median(r['ns/op'] for r in runs)/1e6,
           'max_sample_ms': max(r['ns/op'] for r in runs)/1e6,
           'median_allocated_bytes': statistics.median(r['B/op'] for r in runs),
           'max_allocated_bytes': max(r['B/op'] for r in runs),
           'median_allocations': statistics.median(r['allocs/op'] for r in runs)}
    rows.append(row)
assert len(rows)==sum(1 if r['header'] else 4 for r in fixtures.values())
(root/'summary.json').write_text(json.dumps(rows,indent=2)+'\n')
full = [r for r in rows if r['path']=='full']
print('fixtures',len(fixtures),'case/path combinations',len(rows),'samples',sum(r['samples'] for r in rows))
print('Slowest full decoder cases:')
for row in sorted(full,key=lambda r:r['max_sample_ms'],reverse=True)[:8]: print(json.dumps(row))
print('Same-sized blocks:')
for row in full:
    if row['case'].startswith('same_bytes'): print(json.dumps(row))

first = [json.loads(line) for line in (root/'first-use.jsonl').read_text().splitlines()]
first_summary = []
for name in sorted({r['case'] for r in first}):
    rr = [r for r in first if r['case']==name]
    assert len(rr)==3
    first_summary.append({'case':name,'samples':3,'median_ms':statistics.median(r['elapsed_ns'] for r in rr)/1e6,'max_ms':max(r['elapsed_ns'] for r in rr)/1e6,'max_allocated_bytes':max(r['allocated_bytes'] for r in rr)})
(root/'first-use-summary.json').write_text(json.dumps(first_summary,indent=2)+'\n')
