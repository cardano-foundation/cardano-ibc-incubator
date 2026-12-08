# Use this file only as a regression test for the local devnet host patcher.
# Run it locally or in CI. It patches a temporary Injective source tree twice
# with Go hidden from the patcher and checks that exactly one current gouroboros pin remains.

import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[3]
PATCHER = ROOT / "chains/cosmos/patch_cardano_probabilistic_light_client.sh"
MODULE = "github.com/blinklabs-io/gouroboros"


def pins(modfile):
    parsed = subprocess.check_output(["go", "mod", "edit", "-json", modfile])
    return [r["Version"] for r in json.loads(parsed)["Require"] if r["Path"] == MODULE]


class HostPatcherTest(unittest.TestCase):
    def test_reapply_without_go(self):
        expected = pins(ROOT / "cosmos/cardano-probabilistic-light-client-core/go.mod")
        self.assertEqual(len(expected), 1)
        with tempfile.TemporaryDirectory() as tmp:
            host = Path(tmp)
            tools = host / "bin"
            tools.mkdir()
            for name in ("awk", "find", "grep", "mkdir", "perl", "python3", "rm", "tar"):
                (tools / name).symlink_to(shutil.which(name))
            app = host / "injective-chain/app/app.go"
            app.parent.mkdir(parents=True)
            app.write_text("package app\nfunc initGenesisOrder() []string { return []string{\n"
                           "\t\tcardanoprobabilistic.ModuleName,\n\t\tibcexported.ModuleName,\n} }\n"
                           "var modules = []any{cardanoprobabilistic.NewAppModule(),}\n"
                           "func mount() {\napp.SetAnteHandler(anteHandler)\napp.MountKVStores(keys)\n}\n")

            def patch():
                subprocess.run([PATCHER, host, ROOT], check=True, env={**os.environ, "PATH": str(tools)})

            modfile = host / "go.mod"
            for stale in (f"require {MODULE} v0.220.1", f"require (\n\t{MODULE} v0.220.1 // indirect\n)"):
                with self.subTest(stale=stale):
                    modfile.write_text("module github.com/InjectiveLabs/injective-core\n"
                                       "require github.com/cosmos/ibc-go/v8 v8.7.0\n" + stale + "\n")
                    patch()
                    self.assertEqual(pins(modfile), expected)
                    self.assertIn("ibcexported.ModuleName,\n\t\tcardanoprobabilistic.ModuleName,", app.read_text())
                    self.assertEqual(app.read_text().count(".WithGenesisStores("), 1)
                    first = modfile.read_bytes()
                    first_app = app.read_bytes()
                    patch()
                    self.assertEqual(modfile.read_bytes(), first)
                    self.assertEqual(app.read_bytes(), first_app)


if __name__ == "__main__":
    unittest.main()
