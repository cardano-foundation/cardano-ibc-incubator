"""Reproduce the current accounting gaps without making them CI requirements."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile

root = Path(__file__).resolve().parents[3]
core = root/'cosmos/cardano-probabilistic-light-client-core'
out = Path(sys.argv[1]).resolve()
with tempfile.TemporaryDirectory(prefix='cbor-state-probe-') as work:
    overlay = Path(work)/'overlay.json'
    overlay.write_text(json.dumps({'Replace':{str(core/'state/cbor_cost_investigation_test.go'):str(Path(__file__).with_name('state_probe_test.go'))}}))
    with (out/'state-probes.txt').open('w') as output:
        subprocess.run(['go','test','-overlay='+str(overlay),'./state','-run','^TestInvestigation','-count=1','-v'],cwd=core,stdout=output,stderr=subprocess.STDOUT,check=True)
