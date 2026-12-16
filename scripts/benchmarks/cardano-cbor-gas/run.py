"""Reproduce local decoder calibration. Run without concurrent CPU workloads."""
import datetime
import json
import hashlib
import os
from pathlib import Path
import platform
import subprocess
import sys
import tempfile

root = Path(__file__).resolve().parents[3]
benchmarks = root / 'scripts/benchmarks/light-client'
go_test = [sys.executable, str(root / 'scripts/test-light-client.py'), '--benchmarks', 'core']
core = root / 'cosmos/cardano-probabilistic-light-client-core'
adapter = root / 'cosmos/cardano-probabilistic-light-client-v8'
out = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else Path(tempfile.mkdtemp(prefix='cardano-cbor-gas-'))
out.mkdir(parents=True, exist_ok=True)
def capture(*args, cwd=root):
    return subprocess.check_output(args, cwd=cwd, text=True).strip()
command = [*go_test, '.', '-run', '^$', '-bench', '^BenchmarkCBORCalibration$', '-benchtime=30x', '-count=3']
environment = {
    'recorded_at': datetime.datetime.now(datetime.timezone.utc).isoformat(),
    'base_commit': capture('git', 'rev-parse', 'HEAD'),
    'diff': capture('git', 'diff', '--stat'),
    'platform': platform.platform(), 'go': capture('go', 'version', cwd=core),
    'cpu': capture('sysctl', '-n', 'machdep.cpu.brand_string') if sys.platform == 'darwin' else platform.processor(),
    'go_env': json.loads(capture('go', 'env', '-json', 'GOARCH', 'GOOS', 'CGO_ENABLED', 'GOGC', 'GOMEMLIMIT', 'GOFLAGS', 'GOVERSION', 'GOTOOLCHAIN', cwd=core)),
    'command': command,
    'source_sha256': {str(p.relative_to(root)): hashlib.sha256(p.read_bytes()).hexdigest() for p in [core / 'cardano_block.go', core / 'block_envelope.go', core / 'cbor_limits.go', benchmarks / 'core/cbor_calibration_test.go']},
    'notes': 'Local candidate calibration, not Injective hardware or a universal worst-case bound. Allocation is cumulative, not peak memory. Synthetic bodies are not ledger-valid signed blocks. SDK default signature prices are a comparison baseline, not Injective configuration.'
}
(out / 'environment.json').write_text(json.dumps(environment, indent=2) + '\n')
with (out / 'decoder.txt').open('w') as output:
    subprocess.run(command, cwd=core, stdout=output, stderr=subprocess.STDOUT, check=True)
print('Warm decoder measurements complete', flush=True)
with tempfile.TemporaryDirectory(prefix='cardano-cbor-gas-') as temp:
    work = Path(temp).resolve()
    subprocess.run([*go_test, '.', '-run', '^TestExportCBORCalibrationInputs$', '-count=1'], cwd=core, env=dict(os.environ, CBOR_CALIBRATION_EXPORT=str(work)), check=True)
    binary = work / 'decoder.test'
    subprocess.run([*go_test, '-c', '-o', str(binary), '.'], cwd=core, check=True)
    with (out / 'first-use.jsonl').open('w') as output:
        for index, path in enumerate(sorted([*work.glob('*.cbor'), *work.glob('*.opening')])):
            for mode in (['opening'] if path.suffix == '.opening' else ['full', 'envelope']):
                for sample in range(3):
                    env = dict(os.environ, CBOR_CALIBRATION_INPUT=str(path), CBOR_CALIBRATION_PATH=mode)
                    result = subprocess.run([str(binary), '-test.run=^TestCBORCalibrationFirstUse$', '-test.count=1'], cwd=core, env=env, capture_output=True, text=True, timeout=30, check=True)
                    row = json.loads(next(line.removeprefix('CBOR_CALIBRATION ') for line in result.stdout.splitlines() if line.startswith('CBOR_CALIBRATION ')))
                    row['sample'] = sample
                    output.write(json.dumps(row) + '\n')
            if index % 10 == 0:
                print('Fresh-process cases:', index + 1, flush=True)
    overlay = work / 'overlay.json'
    overlay.write_text(json.dumps({'Replace': {str(adapter / 'cbor_gas_reference_test.go'): str(Path(__file__).with_name('sdk_reference_test.go'))}}))
    with (out / 'sdk-reference.txt').open('w') as output:
        subprocess.run(['go', 'test', '-overlay=' + str(overlay), '.', '-run', '^$', '-bench', '^BenchmarkCBORGasReference$', '-benchtime=500ms', '-count=3'], cwd=adapter, stdout=output, stderr=subprocess.STDOUT, check=True)
subprocess.run([sys.executable, str(Path(__file__).with_name('analyze.py')), str(out)], check=True)
print(f'Calibration results: {out}', flush=True)
