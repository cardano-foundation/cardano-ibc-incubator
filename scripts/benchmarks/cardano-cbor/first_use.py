"""Measure first decode in fresh processes without fixture-generation warmup."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

root = Path(__file__).resolve().parents[3]
go_test = [sys.executable, str(root / 'scripts/test-light-client.py'), '--benchmarks', 'core']
core = root/'cosmos/cardano-probabilistic-light-client-core'
out = Path(sys.argv[1]).resolve()
fixtures = json.loads((out/'fixtures.json').read_text())
with tempfile.TemporaryDirectory(prefix='cardano-cbor-first-') as work:
    work = Path(work)
    env = dict(os.environ, CARDANO_CBOR_BENCH_INPUTS=str(work))
    subprocess.run([*go_test, '.','-run','^TestCardanoCBORBenchmarkFixtures$','-count=1'],cwd=core,env=env,check=True)
    binary = work/'decoder.test'
    subprocess.run([*go_test, '-c','-o',str(binary),'.'],cwd=core,check=True)
    with (out/'first-use.jsonl').open('w') as output:
        for fixture in fixtures:
            if fixture['header']:
                continue
            for sample in range(3):
                env = dict(os.environ, CARDANO_CBOR_FIRST_INPUT=str(work/(fixture['name']+'.cbor')))
                result = subprocess.run([str(binary),'-test.run=^TestCardanoCBORFirstDecode$','-test.count=1'],env=env,capture_output=True,text=True,timeout=30,check=True)
                row = json.loads(next(line.removeprefix('CBOR_FIRST_DECODE ') for line in result.stdout.splitlines() if line.startswith('CBOR_FIRST_DECODE ')))
                assert row['decoded']==fixture['decoded']
                row['sample']=sample
                output.write(json.dumps(row)+'\n')
            print(fixture['name'],flush=True)
