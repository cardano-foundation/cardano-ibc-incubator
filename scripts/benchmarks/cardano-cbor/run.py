"""Reproduce local CBOR resource measurements without changing gas prices."""
import datetime
import json
import os
from pathlib import Path
import platform
import subprocess
import sys
import tempfile

root = Path(__file__).resolve().parents[3]
go_test = [sys.executable, str(root / 'scripts/test-light-client.py'), '--benchmarks', 'core']
core = root/'cosmos/cardano-probabilistic-light-client-core'
out = Path(sys.argv[1]).resolve() if len(sys.argv)>1 else Path(tempfile.mkdtemp(prefix='cardano-cbor-'))
print(f'Benchmark output: {out}', flush=True)
out.mkdir(parents=True,exist_ok=True)
def capture(*args):
    return subprocess.check_output(args,cwd=root,text=True).strip()
command = [*go_test, '.','-run','^$','-bench','^BenchmarkCardanoCBOR$','-benchtime=30x','-count=3','-timeout=10m']
environment = {'recorded_at':datetime.datetime.now(datetime.timezone.utc).isoformat(),'base_commit':capture('git','rev-parse','HEAD'),'platform':platform.platform(),'cpu':platform.processor(),'go':capture('go','version'),'go_env':json.loads(capture('go','env','-json','GOARCH','GOOS','CGO_ENABLED','GOGC','GOMEMLIMIT','GOFLAGS')),'command':command,'notes':'Wall time per operation, not isolated CPU cycles. Allocated bytes are cumulative allocation per operation, not peak resident memory. Local calibration only.'}
if sys.platform=='darwin':
    environment['cpu']=capture('sysctl','-n','machdep.cpu.brand_string')
(out/'environment.json').write_text(json.dumps(environment,indent=2)+'\n')
env = dict(os.environ,CARDANO_CBOR_BENCH_MANIFEST=str(out/'fixtures.json'))
subprocess.run([*go_test, '.','-run','^TestCardanoCBORBenchmarkFixtures$','-count=1'],cwd=core,env=env,check=True)
with (out/'decoder.txt').open('w') as output:
    subprocess.run(command,cwd=core,stdout=output,stderr=subprocess.STDOUT,check=True)
for script in ['first_use.py','sdk_reference.py','state_probe.py','analyze.py']:
    subprocess.run([sys.executable,str(Path(__file__).with_name(script)),str(out)],check=True)
