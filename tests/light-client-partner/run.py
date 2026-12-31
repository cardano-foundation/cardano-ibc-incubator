"""Test fresh Cardano client installs, restarts and storage compatibility on external Cosmos hosts."""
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

V2_REVISION = "440b0dcf18cc"


def documented_pins(adapter):
    readme = (ROOT / f"cosmos/cardano-probabilistic-light-client-{adapter}/README.md").read_text()
    pins = []
    for module in (adapter, "core"):
        path = PREFIX + module
        pin, = re.findall(r"^\s*" + re.escape(path) + r"@([\w.-]+)", readme, re.M)
        pins.append(path + "@" + pin)
    return pins


def checkout_proxy(proxy, modules):
    # A fork's commit may be unavailable from the upstream module paths. Serve
    # its files as modules so Go ignores the adapter's local replace directive.
    commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    # Sort above the adapter's published core dependency and isolate Go cache entries by commit.
    version = "v1.999.0-checkout.g" + commit
    for module in modules:
        tree = f"{commit}:cosmos/{module.split('/')[-1]}"
        directory = proxy / module / "@v"
        directory.mkdir(parents=True)
        (directory / "list").write_text(version + "\n")
        (directory / f"{version}.info").write_text(json.dumps({"Version": version}))
        (directory / f"{version}.mod").write_bytes(subprocess.check_output(
            ["git", "show", tree + "/go.mod"], cwd=ROOT))
        subprocess.run(["git", "archive", "--format=zip", f"--prefix={module}@{version}/",
                        "-o", directory / f"{version}.zip", tree], cwd=ROOT, check=True)
    return version


def host_source(adapter):
    register = "mod := cardano.NewAppModule().WithStorage(app.AppCodec(), &app.IBCKeeper.ClientKeeper)"
    if adapter == "v10":
        register = """keeper := app.IBCKeeper.ClientKeeper
        client := cardano.NewLightClientModule(app.AppCodec(), keeper.GetStoreProvider())
        keeper.AddRoute(cardano.ModuleName, &client)
        mod := cardano.NewAppModule(client)"""
    return (HERE / "host_test.go.tmpl").read_text().replace("ADAPTER", adapter).replace("REGISTER_MODULE()", register)


def build_host(directory, adapter, pins, env, *, injective=False):
    directory.mkdir()
    binary = directory / "host.test"
    modules = [pin.split("@")[0] for pin in pins]

    def go(*args):
        subprocess.run(["go", *args], cwd=directory, env=env, check=True)

    def versions(queries):
        return [subprocess.check_output(["go", "list", "-m", "-f", "{{.Version}}", query],
                                        cwd=directory, env=env, text=True).strip() for query in queries]

    print(f"Building {directory.name} host with {', '.join(pins)}", flush=True)
    go("mod", "init", "example.org/cardano-partner")
    if injective:
        # This release still used blst unconditionally.
        env = dict(env, CGO_ENABLED="1")
        # Reproduce the Go replacements in Injective testnet's v1.21.1 binary.
        for path, tag in zip(modules, ("v0.1.9-inj.1", "v0.1.7-inj")):
            fork = path.replace("/cardano-foundation/", "/InjectiveLabs/")
            go("mod", "edit", f"-replace={path}={fork}@{tag}")
        # The stock SDK test app needs the upstream CometBFT and SDK APIs.
        for path, version in (("github.com/cometbft/cometbft", "v0.38.21"),
                              ("github.com/cosmos/cosmos-sdk", "v0.50.14"),
                              ("cosmossdk.io/core", "v0.11.1")):
            go("mod", "edit", f"-replace={path}={path}@{version}")
    go("get", *pins)
    selected = versions(pins)
    if versions(modules) != selected:
        raise RuntimeError("go get changed a requested module version")
    (directory / "partner.go").write_text(f'package partner\n\nimport _ "{modules[0]}"\n')
    go("build", "-mod=readonly", ".")

    # Only the on-disk SimApp needs this SDK override. Without it even an
    # unmodified SimApp fails to reopen empty IAVL stores on its first restart.
    go("mod", "edit", "-replace=github.com/syndtr/goleveldb=github.com/syndtr/goleveldb@v1.0.1-0.20210819022825-2ae1ddf74ef7")
    (directory / "host_test.go").write_text(host_source(adapter))
    go("mod", "tidy")
    if versions(modules) != selected:
        raise RuntimeError("SimApp changed a requested module version")
    go("test", "-mod=readonly", "-c", "-o", binary, ".")
    return binary


def rehearse(label, *steps):
    print(label, flush=True)
    with tempfile.TemporaryDirectory() as home:
        env = dict(os.environ, PARTNER_HOME=home,
                   PARTNER_FIXTURES=str(ROOT / "cosmos/cardano-probabilistic-light-client-core/testdata"))
        for binary, phase in steps:
            subprocess.run([binary, "-test.v"], cwd=home, env=dict(env, PARTNER_PHASE=phase), check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("adapter", choices=("v8", "v10"))
    parser.add_argument("--revision", help="use a published candidate revision instead of the checked-out commit")
    args = parser.parse_args()
    pins = documented_pins(args.adapter)
    modules = [pin.split("@")[0] for pin in pins]
    env = dict(os.environ, GOWORK="off", CGO_ENABLED="0")
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        documented = build_host(root / "documented", args.adapter, pins, env)
        rehearse("Documented installation", (documented, "install"), (documented, "resume"))
        legacy = build_host(root / "legacy", args.adapter, [m + "@" + V2_REVISION for m in modules], env)

        sources = [legacy]
        if args.adapter == "v8":
            versions = [modules[0] + "@v0.1.9", modules[1] + "@v0.1.7"]
            sources.append(build_host(root / "injective", args.adapter, versions, env, injective=True))

        revision = args.revision
        if not revision:
            proxy = root / "proxy"
            revision = checkout_proxy(proxy, modules)
            defaults = json.loads(subprocess.check_output(["go", "env", "-json", "GOPROXY", "GONOSUMDB"], env=env))
            env["GOPROXY"] = proxy.as_uri() + "," + defaults["GOPROXY"]
            env["GONOSUMDB"] = ",".join(filter(None, [defaults["GONOSUMDB"], *modules]))
        candidate = build_host(root / "candidate", args.adapter, [m + "@" + revision for m in modules], env)
        rehearse("Candidate installation", (candidate, "install"), (candidate, "resume"))
        rehearse("Resume documented version 3 client", (documented, "install"), (candidate, "resume"))
        rehearse("Reject version 2 and reopen with the original binary",
                 (legacy, "install-v2"), (candidate, "reject-v2"), (legacy, "resume"))
        for source in sources:
            rehearse(f"Migrate {source.parent.name} version 2 client and restart",
                     (source, "install-v2"), (candidate, "migrate-v2"), (candidate, "resume-migrated"))


if __name__ == "__main__":
    main()
