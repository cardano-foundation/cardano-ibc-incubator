"""Build or replay the candidate reader without modifying the partner module."""

import argparse
import json
from pathlib import Path
import shutil
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
CORE = HERE.parents[1] / "cosmos/cardano-probabilistic-light-client-core"
CANDIDATE = HERE / "dijkstra"


def overlay(directory):
    # The reader needs to participate in the real opening and observation
    # paths. Patch only temporary copies of their dispatch sites. A change to
    # those sites must fail the rehearsal instead of testing a stale verifier.
    files = {}
    for name in ("block_envelope.go", "block_opening.go", "cardano_block.go",
                 "host_state.go", "state/observation_plan.go"):
        copy = directory / name
        copy.parent.mkdir(exist_ok=True)
        shutil.copyfile(CORE / name, copy)
        files[name] = str(copy)
    subprocess.run(
        ["git", "apply", "--ignore-space-change", CANDIDATE / "dispatch.patch"],
        cwd=directory, check=True,
    )
    for source in (CANDIDATE, HERE / "go/core"):
        for path in source.rglob("*.go"):
            name = str(path.relative_to(source))
            if (CORE / name).exists() or name in files:
                raise ValueError(f"overlay would hide an existing file: {name}")
            files[name] = str(path)
    config = directory / "overlay.json"
    config.write_text(json.dumps({"Replace": files}))
    return config


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["build", "run", "test", "vet"])
    parser.add_argument("args", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as tmp:
        config = overlay(Path(tmp))
        result = subprocess.run(
            ["go", args.command, f"-overlay={config}", *args.args], cwd=CORE,
        )
        return result.returncode


if __name__ == "__main__":
    raise SystemExit(main())
