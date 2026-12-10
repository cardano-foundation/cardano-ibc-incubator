"""Compare two Injective binaries on identical signed blocks and database state."""
import argparse
import json
import os
import platform
import shutil
import subprocess
import tempfile
from pathlib import Path

import run as replay


def verified_binaries(build):
    nodes = {"blst": build / "injectived", "gnark": build / "injectived-gnark"}
    for name, node in nodes.items():
        # Check the built executable even when replaying an existing fixture.
        info = json.loads(subprocess.check_output(["go", "version", "-m", "-json", node]))
        settings = {item["Key"]: item.get("Value", "") for item in info["Settings"]}
        cgo, tags = settings.get("CGO_ENABLED"), settings.get("-tags", "")
        if cgo != "1" or ("mithril_blst" in tags.split(",")) != (name == "blst"):
            raise RuntimeError(f"expected {name} in {node}, found CGO_ENABLED={cgo} and -tags={tags}")
    return nodes


def compare(nodes, seed, rounds):
    rows = {name: {kind: [] for kind in ("ordinary", "mithril-661")} for name in nodes}
    expected = {}
    for i in range(rounds):
        for name in (list(rows) if i % 2 == 0 else reversed(rows)):
            node = nodes[name]
            for kind, samples in rows[name].items():
                with tempfile.TemporaryDirectory() as tmp:
                    trial = Path(tmp)
                    home = trial / "home"
                    shutil.copytree(seed / "seed", home)
                    output = trial / "result.json"
                    env = dict(os.environ, BLOCK_BUDGET_REQUEST=str(seed / f"{kind}.block.json"),
                               BLOCK_BUDGET_RESULT=str(output))
                    with (trial / "node.log").open("w+") as log:
                        try:
                            replay.run(replay.node_args(node, home), env=env, stdout=log, stderr=log)
                        except Exception:
                            log.seek(0)
                            print(log.read())
                            raise
                    row = replay.read(output)
                    identity = (row["app_hash"], row["gas_used"], row["transactions"])
                    if expected.setdefault(kind, identity) != identity:
                        raise RuntimeError(f"{name} {kind} produced divergent committed state or gas")
                    samples.append(row)
    return {name: {kind: replay.summarize(samples) for kind, samples in variants.items()}
            for name, variants in rows.items()}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("build", type=Path)
    parser.add_argument("seed", type=Path)
    parser.add_argument("--prepare", action="store_true", help="create the populated home and signed inputs")
    parser.add_argument("--samples", type=int, default=20)
    args = parser.parse_args()
    if args.samples < 1:
        parser.error("samples must be positive")
    build, seed = args.build.resolve(), args.seed.resolve()
    nodes = verified_binaries(build)
    if args.prepare:
        seed.mkdir(parents=True, exist_ok=False)
        replay.prepare(build, seed)
    result = compare(nodes, seed, args.samples)
    summary = dict(machine=platform.machine(), platform=platform.platform(), samples=args.samples, workloads=result)
    if args.prepare:
        replay.write(seed / "bls-comparison.json", summary)
    print(json.dumps(summary, indent=2))
