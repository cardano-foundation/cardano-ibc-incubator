"""Fetch the pinned mainnet distributions and replay both verification paths."""
import csv
import json
from pathlib import Path
import re
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parent
BASE = "https://aggregator.release-mainnet.api.mithril.network/aggregator"


def fetch(dest, endpoint):
    if not dest.exists():
        data = subprocess.check_output([
            "curl", "--fail", "--silent", "--show-error", "--retry", "3",
            "--max-filesize", "2000000", "--max-time", "60", BASE + endpoint,
        ])
        json.loads(data)
        dest.write_bytes(data)
        time.sleep(0.25)
    return json.loads(dest.read_bytes())


def main(folder):
    import os

    folder.mkdir(parents=True, exist_ok=True)
    with (ROOT / "results/certificates.csv").open() as f:
        for row in csv.DictReader(f):
            n = int(row["distribution"])
            digest = row["certificate_hash"]
            if not re.fullmatch(r"[a-f0-9]{64}", digest):
                raise ValueError("invalid certificate ID")
            distribution = fetch(folder / f"stake-{n}.json", f"/artifact/cardano-stake-distribution/epoch/{n}")
            cert = fetch(folder / f"cert-{n}.json", f"/certificate/{digest}")
            if cert["hash"] != digest or distribution["certificate_hash"] != digest:
                raise ValueError(f"unexpected certificate at distribution {n}")
    subprocess.run([ROOT / "build-wasm.sh"], check=True)
    subprocess.run(["go", "test", "-mod=readonly", "-count=1", "-run", "^TestMainnetHistory$", "."],
                   cwd=ROOT / "simapp", check=True,
                   env=dict(os.environ, MITHRIL_HISTORY=str(folder), GOWORK="off"))
    print(folder / "verified.csv")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("usage: python3 replay-history.py CACHE_DIRECTORY")
    main(Path(sys.argv[1]).resolve())
