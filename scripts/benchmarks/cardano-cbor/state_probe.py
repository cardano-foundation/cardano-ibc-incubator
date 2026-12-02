"""Replay historical accounting gaps on the baseline used for the measurements."""
import json
import shutil
from pathlib import Path
import subprocess
import sys
import tempfile

root = Path(__file__).resolve().parents[3]
baseline = 'c8da29adb7f4031a20af11f92029be45c514dd44'
out = Path(sys.argv[1]).resolve()
out.mkdir(parents=True, exist_ok=True)
with tempfile.TemporaryDirectory(prefix='cbor-state-probe-') as work:
    checkout = Path(work)/'baseline'
    subprocess.run(['git', 'worktree', 'add', '--detach', str(checkout), baseline],
                   cwd=root, check=True)
    try:
        core = checkout/'cosmos/cardano-probabilistic-light-client-core'
        shutil.copyfile(Path(__file__).with_name('state_probe_test.go'),
                        core/'state/cbor_cost_investigation_test.go')
        (out/'state-probe-environment.json').write_text(json.dumps({
            'baseline_commit': baseline,
            'note': 'Historical vulnerability probe. Decoder benchmarks use the current checkout.'
        }, indent=2)+'\n')
        with (out/'state-probes.txt').open('w') as output:
            subprocess.run(['go','test','./state',
                            '-run','^TestInvestigation','-count=1','-v'],
                           cwd=core, stdout=output, stderr=subprocess.STDOUT, check=True)
    finally:
        subprocess.run(['git', 'worktree', 'remove', '--force', str(checkout)],
                       cwd=root, check=True)
