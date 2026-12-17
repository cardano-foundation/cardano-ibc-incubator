"""Run repository proof vectors, benchmarks or upgrade rehearsals against the checked-out Go modules."""
import argparse
import json
from pathlib import Path
import subprocess
import tempfile

root = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser(description=__doc__)
suite = parser.add_mutually_exclusive_group()
suite.add_argument("--benchmarks", dest="suite", action="store_const", const="scripts/benchmarks/light-client")
suite.add_argument("--rehearsal", dest="suite", action="store_const", const="tests/cardano-hard-fork/go")
parser.set_defaults(suite="tests/ibc-state-commitment/go")
parser.add_argument("module", choices=["core", "v8", "v10"])
parser.add_argument("go_test_args", nargs=argparse.REMAINDER)
args = parser.parse_args()

module = root / "cosmos" / ("cardano-probabilistic-light-client-" + args.module)
source = root / args.suite / args.module
# Go resolves overlay keys relative to its working directory. Keep them relative
# so a symlink in the checkout path cannot silently hide the added tests.
files = {}
for path in source.rglob("*_test.go"):
    target = path.relative_to(source)
    if (module / target).exists():
        parser.error(f"overlay would hide an existing test: {target}")
    files[str(target)] = str(path)
if not files:
    parser.error(f"no test files in {source}")

with tempfile.TemporaryDirectory() as tmp:
    overlay = Path(tmp) / "overlay.json"
    overlay.write_text(json.dumps({"Replace": files}))
    result = subprocess.run(["go", "test", "-overlay=" + str(overlay), *args.go_test_args], cwd=module)
    raise SystemExit(result.returncode)
