"""Measure default SDK signature pricing alongside decoder costs."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile

root = Path(__file__).resolve().parents[3]
adapter = root/'cosmos/cardano-probabilistic-light-client-v8'
out = Path(sys.argv[1]).resolve()
with tempfile.TemporaryDirectory(prefix='cbor-sdk-reference-') as work:
    overlay = Path(work)/'overlay.json'
    overlay.write_text(json.dumps({'Replace':{str(adapter/'cbor_gas_reference_test.go'):str(Path(__file__).with_name('sdk_reference_test.go'))}}))
    with (out/'sdk-reference.txt').open('w') as output:
        subprocess.run(['go','test','-overlay='+str(overlay),'.','-run','^$','-bench','^BenchmarkCBORGasReference$','-benchtime=500ms','-count=3'],cwd=adapter,stdout=output,stderr=subprocess.STDOUT,check=True)
