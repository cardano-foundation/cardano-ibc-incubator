"""Run the partner installation from a clean external Go module."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
PREFIX = "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("adapter", choices=("v8", "v10"))
    parser.add_argument("--revision", help="test a candidate commit in place of the published pins")
    args = parser.parse_args()
    adapter = args.adapter
    readme = (ROOT / f"cosmos/cardano-probabilistic-light-client-{adapter}/README.md").read_text()
    pins = []
    for module in (adapter, "core"):
        path = PREFIX + module
        pin, = re.findall(r"^\s*" + re.escape(path) + r"@([\w.-]+)", readme, re.M)
        pins.append(path + "@" + (args.revision or pin))

    register = "mod := cardano.NewAppModule().WithStorage(app.AppCodec(), &app.IBCKeeper.ClientKeeper)"
    if adapter == "v10":
        register = """keeper := app.IBCKeeper.ClientKeeper
        client := cardano.NewLightClientModule(app.AppCodec(), keeper.GetStoreProvider())
        keeper.AddRoute(cardano.ModuleName, &client)
        mod := cardano.NewAppModule(client)"""

    env = dict(os.environ, GOWORK="off", PARTNER_FIXTURES=str(ROOT / "cosmos/cardano-probabilistic-light-client-core/testdata"))
    with tempfile.TemporaryDirectory() as tmp:
        def go(*args):
            subprocess.run(["go", *args], env=env, cwd=tmp, check=True)

        go("mod", "init", "example.org/cardano-partner")
        # Both SDK SimApps pin this GoLevelDB revision for reopening empty IAVL stores.
        go("mod", "edit", "-replace=github.com/syndtr/goleveldb=github.com/syndtr/goleveldb@v1.0.1-0.20210819022825-2ae1ddf74ef7")
        def versions(queries):
            return [json.loads(subprocess.check_output(["go", "list", "-m", "-json", q], cwd=tmp, env=env))["Version"]
                    for q in queries]

        go("get", *pins)
        selected = versions(pins)
        source = (HERE / "host_test.go.tmpl").read_text().replace("ADAPTER", adapter).replace("REGISTER_MODULE()", register)
        (Path(tmp) / "host_test.go").write_text(source)
        go("mod", "tidy")
        if versions([pin.split("@")[0] for pin in pins]) != selected:
            raise RuntimeError("host dependency resolution changed a documented module version")
        go("test", "-mod=readonly", "-count=1", "-v", ".")


if __name__ == "__main__":
    main()
