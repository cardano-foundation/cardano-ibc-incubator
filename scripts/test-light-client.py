"""Run external light client tests and benchmarks against the checked-out Go modules."""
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
suite.add_argument("--migration", dest="suite", action="store_const", const="tests/light-client-partner/go")
suite.add_argument("--initialization", dest="suite", action="store_const", const="tests/light-client")
parser.set_defaults(suite="tests/ibc-state-commitment/go")
parser.add_argument("module", choices=["core", "v8", "v10"])
parser.add_argument("go_test_args", nargs=argparse.REMAINDER)
args = parser.parse_args()

module = root / "cosmos" / ("cardano-probabilistic-light-client-" + args.module)
source = root / args.suite
versioned = source / args.module
# Go resolves overlay keys relative to its working directory. Keep them relative
# so a symlink in the checkout path cannot silently hide the added tests.
files = {}
for path in versioned.rglob("*_test.go"):
    target = path.relative_to(versioned)
    if (module / target).exists():
        parser.error(f"overlay would hide an existing test: {target}")
    files[str(target)] = str(path)
with tempfile.TemporaryDirectory() as tmp:
    # Both adapters run the same Gateway replay with their own ibc-go import.
    for template in source.glob("*_test.go.tmpl"):
        if args.module == "core":
            parser.error("adapter tests require v8 or v10")
        test = Path(tmp) / template.stem
        if (module / test.name).exists() or test.name in files:
            parser.error(f"overlay would hide an existing test: {test.name}")
        test.write_text(template.read_text().replace("ibc-go/ADAPTER/", f"ibc-go/{args.module}/"))
        files[test.name] = str(test)
    if not files:
        parser.error(f"no test files in {versioned}")
    overlay = Path(tmp) / "overlay.json"
    overlay.write_text(json.dumps({"Replace": files}))
    result = subprocess.run(["go", "test", "-overlay=" + str(overlay), *args.go_test_args], cwd=module)
    raise SystemExit(result.returncode)
