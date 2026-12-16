"""Run the opening comparison against the checked-out core and its packing rules."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

here = Path(__file__).resolve().parent
core = here.parents[2] / "cosmos/cardano-probabilistic-light-client-core"
# Go overlays let the benchmark call the real package-private packing functions.
files = {str(core / p.relative_to(here)): str(p) for p in here.rglob("*_test.go")}
args = sys.argv[1:] or ["-run", "^Test(SelectiveBlockOpening|MainnetOpeningWindows|MainnetBlockOpenings)"]
with tempfile.TemporaryDirectory() as tmp:
    overlay = Path(tmp) / "overlay.json"
    overlay.write_text(json.dumps({"Replace": files}))
    env = dict(os.environ, OPENING_TESTDATA=str(here / "testdata"))
    if env.get("CARDANO_MAINNET_CHUNKS"):
        env["CARDANO_MAINNET_CHUNKS"] = str(Path(env["CARDANO_MAINNET_CHUNKS"]).resolve())
    # Finish regenerating the CSV before state reads it.
    subprocess.run(["go", "test", "-overlay=" + str(overlay), "-p=1", ".", "./state",
                    "-v", "-count=1", *args], cwd=core, env=env, check=True)
