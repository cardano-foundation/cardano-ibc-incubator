"""Run repository proof vectors or benchmarks against the checked-out Go modules."""
import argparse
import json
from pathlib import Path
import subprocess
import tempfile

root = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--benchmarks", action="store_true")
parser.add_argument("module", choices=["core", "v8", "v10"])
parser.add_argument("go_test_args", nargs=argparse.REMAINDER)
args = parser.parse_args()

module = root / "cosmos" / ("cardano-probabilistic-light-client-" + args.module)
suite = "scripts/benchmarks/light-client" if args.benchmarks else "tests/ibc-state-commitment/go"
source = root / suite / args.module
# Match paths relative to the module so tests can use package-private helpers.
files = {}
for path in source.rglob("*_test.go"):
    target = module / path.relative_to(source)
    if target.exists():
        parser.error(f"overlay would hide an existing test: {target}")
    files[str(target)] = str(path)
if not files:
    parser.error(f"no test files in {source}")

with tempfile.TemporaryDirectory() as tmp:
    overlay = Path(tmp) / "overlay.json"
    overlay.write_text(json.dumps({"Replace": files}))
    result = subprocess.run(["go", "test", "-overlay=" + str(overlay), *args.go_test_args], cwd=module)
    raise SystemExit(result.returncode)
