"""Run a local governance hard fork and check both sides with the IBC client."""

import argparse
import hashlib
import http.server
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import ExitStack, contextmanager
from datetime import datetime, timezone

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
CORE = ROOT / "cosmos/cardano-probabilistic-light-client-core"
OFFCHAIN = ROOT / "cardano/offchain"
POOL = "pools-keys/pool1"
GOV = "utxo-keys/utxo1/utxo"
OWNER = "utxo-keys/utxo2/utxo"


def run(*args, cwd=None):
    proc = subprocess.run(args, text=True, capture_output=True, cwd=cwd, timeout=120)
    if proc.returncode:
        raise RuntimeError(f"{' '.join(map(str, args))} failed\n{proc.stdout}\n{proc.stderr}")
    return proc.stdout.strip()


def cli(*args):
    return run("cardano-cli", *args)


def query(*args):
    return json.loads(cli("latest", "query", *args))


def wait_for(description, check, seconds=25):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(0.4)
    raise RuntimeError(f"Timed out waiting for {description}")


def address(key):
    return cli("address", "build", "--payment-verification-key-file", f"{key}.vkey")


def utxos(*args):
    return query("utxo", *args, "--output-json")


def funding(key):
    entries = utxos("--address", address(key))
    return max(entries, key=lambda ref: entries[ref]["value"]["lovelace"])


def submit(era, name, key, *options, signers=()):
    tx = (era, "transaction")
    cli(*tx, "build", *options, "--change-address", address(key), "--out-file", name + ".body")
    keys = [arg for k in (key, *signers) for arg in ("--signing-key-file", f"{k}.skey")]
    cli(*tx, "sign", "--tx-body-file", name + ".body", *keys, "--out-file", name + ".tx")
    txid = json.loads(cli(*tx, "txid", "--tx-file", name + ".tx"))["txhash"]
    cli(*tx, "submit", "--tx-file", name + ".tx")
    wait_for(name, lambda: utxos("--tx-in", txid + "#0"))
    print(f"{name} confirmed {txid}", flush=True)
    return txid


def configure(*, experimental_hard_forks=True):
    # Make the short testnet start in Conway at PV11. Dijkstra must be
    # enacted by the ledger. Forcing the era by epoch can leave PV11 active.
    start = int(time.time()) + 4
    byron = json.loads(Path("byron-genesis.json").read_text())
    byron["startTime"] = start
    shelley = json.loads(Path("shelley-genesis.json").read_text())
    shelley["systemStart"] = datetime.fromtimestamp(start, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    shelley["protocolParams"]["protocolVersion"]["major"] = 11
    alonzo = json.loads(Path("alonzo-genesis.json").read_text())
    params = json.loads((ROOT / "chains/cardano/config/protocol-parameters.json").read_text())
    alonzo["extraConfig"]["costModels"] = params["costModels"]
    config = json.loads(Path("configuration.yaml").read_text())
    testing = config["Configuration"]["Testing"]
    testing["ExperimentalHardForksEnabled"] = experimental_hard_forks
    if "TestDijkstraHardForkAtEpoch" in testing:
        raise RuntimeError("Expected a governance-driven Dijkstra fork")
    for era, data in [("Byron", byron), ("Shelley", shelley), ("Alonzo", alonzo)]:
        path = f"{era.lower()}-genesis.json"
        Path(path).write_text(json.dumps(data))
        if era == "Byron":
            digest = cli("byron", "genesis", "print-genesis-hash", "--genesis-json", path)
        else:
            digest = cli("hash", "genesis-file", "--genesis", path)
        config["Configuration"]["Protocol"][era + "GenesisHash"] = digest
    Path("config.json").write_text(json.dumps(config))


@contextmanager
def node(binary="cardano-node"):
    args = [
        binary,
        "run",
        "--config",
        "config.json",
        "--topology",
        "node-data/node1/topology.json",
        "--database-path",
        "db",
        "--socket-path",
        "node.socket",
        "--host-addr",
        "127.0.0.1",
        "--port",
        Path("node-data/node1/port").read_text().strip(),
        "--shelley-vrf-key",
        f"{POOL}/vrf.skey",
        "--shelley-kes-key",
        f"{POOL}/kes.skey",
        "--shelley-operational-certificate",
        f"{POOL}/opcert.cert",
        "--byron-delegation-certificate",
        f"{POOL}/byron-delegation.cert",
        "--byron-signing-key",
        f"{POOL}/byron-delegate.key",
        "+RTS",
        "-N2",
        "-RTS",
    ]
    # The previous process can leave its socket behind on shutdown.
    Path("node.socket").unlink(missing_ok=True)
    with open("node.log", "a") as log:
        proc = subprocess.Popen(args, stdout=log, stderr=subprocess.STDOUT)
        try:

            def ready():
                if proc.poll() is not None:
                    raise RuntimeError(Path("node.log").read_text()[-2000:])
                if not Path("node.socket").exists():
                    return False
                try:
                    return (query("tip").get("block") or 0) >= 2
                except RuntimeError as exc:
                    if "Connection refused" in str(exc):
                        return False
                    raise

            wait_for("a chain tip", ready)
            yield
        finally:
            if proc.poll() is None:
                proc.send_signal(signal.SIGINT)
                try:
                    proc.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()


def vote():
    # cardano-cli fetches the governance anchor when building a proposal.
    metadata = b'{"title":"Local IBC hard fork rehearsal"}'

    class Anchor(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(metadata)

    with http.server.HTTPServer(("127.0.0.1", 0), Anchor) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            cli(
                "conway",
                "governance",
                "action",
                "create-hardfork",
                "--testnet",
                "--governance-action-deposit",
                str(query("protocol-parameters")["govActionDeposit"]),
                "--deposit-return-stake-verification-key-file",
                "stake-delegators/delegator1/staking.vkey",
                "--anchor-url",
                f"http://127.0.0.1:{server.server_port}/hfc",
                "--anchor-data-hash",
                hashlib.blake2b(metadata, digest_size=32).hexdigest(),
                "--protocol-major-version",
                "12",
                "--protocol-minor-version",
                "0",
                "--out-file",
                "action",
            )
            proposal = submit("conway", "proposal", GOV, "--tx-in", funding(GOV), "--proposal-file", "action")
        finally:
            server.shutdown()
    keys = [f"drep-keys/drep{i}/drep" for i in range(1, 4)] + [f"{POOL}/cold"]
    votes = []
    for key in keys:
        role = "drep" if key.startswith("drep") else "cold"
        cli(
            "conway",
            "governance",
            "vote",
            "create",
            "--yes",
            "--governance-action-tx-id",
            proposal,
            "--governance-action-index",
            "0",
            f"--{role}-verification-key-file",
            key + ".vkey",
            "--out-file",
            key + ".vote",
        )
        votes.extend(["--vote-file", key + ".vote"])
    voting = submit(
        "conway",
        "votes",
        GOV,
        "--tx-in",
        funding(GOV),
        "--witness-override",
        str(len(keys) + 1),
        *votes,
        signers=keys,
    )
    return proposal, voting


def prepare_intent():
    output = Path.cwd() / "intent.json"
    run(
        "deno",
        "run",
        "--frozen",
        "--allow-env",
        "--allow-read",
        f"--allow-write={output}",
        "scripts/hard-fork-intent.ts",
        address(OWNER),
        output,
        cwd=OFFCHAIN,
    )
    intent = json.loads(output.read_text())
    Path("guard.plutus").write_text(
        json.dumps(
            {
                "type": "PlutusScriptV3",
                "description": "",
                "cborHex": intent["script"],
            }
        )
    )
    if cli("address", "build", "--payment-script-file", "guard.plutus") != intent["address"]:
        raise RuntimeError("Packet guard script does not match intent address")
    for name in ("datum", "cancel"):
        Path(name + ".cbor").write_bytes(bytes.fromhex(intent[name]))
    return intent


def fund(intent):
    return submit(
        "conway",
        "intent",
        OWNER,
        "--tx-in",
        funding(OWNER),
        "--tx-out",
        f"{intent['address']}+{intent['lovelace']}",
        "--tx-out-inline-datum-cbor-file",
        "datum.cbor",
        "--tx-out",
        address(OWNER) + "+100000000",
        "--tx-out-reference-script-file",
        "guard.plutus",
    )


def cancel(txid):
    owner = cli("address", "key-hash", "--payment-verification-key-file", OWNER + ".vkey")
    return submit(
        "dijkstra",
        "cancel",
        OWNER,
        "--tx-in",
        txid + "#0",
        "--spending-tx-in-reference",
        txid + "#1",
        "--spending-plutus-script-v3",
        "--spending-reference-tx-in-inline-datum-present",
        "--spending-reference-tx-in-redeemer-cbor-file",
        "cancel.cbor",
        "--tx-in-collateral",
        txid + "#2",
        "--required-signer-hash",
        owner,
    )


def phase(era, version):
    tip = query("tip")
    pv = query("protocol-parameters")["protocolVersion"]
    print(f"{tip['era']} protocol {pv['major']}.{pv['minor']} epoch {tip['epoch']}", flush=True)
    if tip["era"] != era or pv["major"] != version:
        raise RuntimeError(f"Expected {era} protocol version {version}")
    return {"era": era, "protocol_version": pv, "epoch": tip["epoch"]}


def check_balance(txid, cancellation, amount):
    if utxos("--tx-in", txid + "#0"):
        raise RuntimeError("Intent still unspent after cancellation")
    result = utxos("--tx-in", cancellation + "#0")[cancellation + "#0"]
    returned = result["value"]["lovelace"]
    view = json.loads(cli("debug", "transaction", "view", "--tx-file", "cancel.tx", "--output-json"))
    fee = int(view["fee"].split()[0])
    if (
        view["inputs"] != [txid + "#0"]
        or view["reference inputs"] != [txid + "#1"]
        or result["address"] != address(OWNER)
        or returned + fee != amount
    ):
        raise RuntimeError("Cancellation did not return the intent minus the fee to its owner")
    return {"funded": amount, "returned": returned, "fee": fee}


def check_chain(blocks, tip):
    if not blocks or blocks[0]["height"] != 0 or blocks[-1]["hash"] != tip:
        raise RuntimeError("Expected a capture from genesis to the requested tip")
    for left, right in zip(blocks, blocks[1:]):
        if (
            left["hash"] != right["parent"]
            or left["height"] + 1 != right["height"]
            or left["slot"] >= right["slot"]
        ):
            raise RuntimeError("Discontinuous ChainSync capture")


def summarize(blocks, tip, transactions):
    check_chain(blocks, tip)
    eras = [b["era"] for b in blocks]
    fork = eras.count("Conway")
    if not 0 < fork < len(blocks) or eras != ["Conway"] * fork + ["Dijkstra"] * (len(blocks) - fork):
        raise RuntimeError("Expected a single Conway to Dijkstra transition")
    for name, txid in transactions.items():
        expected = "Dijkstra" if name == "cancel" else "Conway"
        if [b["era"] for b in blocks if txid in b.get("transactions", [])] != [expected]:
            raise RuntimeError(f"Expected {name} exactly once in {expected}")
    failed = [b for b in blocks if b.get("ibc_error")]
    return {
        "conway_blocks": fork,
        "dijkstra_blocks": len(blocks) - fork,
        "first_dijkstra_height": blocks[fork]["height"],
        "ibc_failures": len(failed),
        "first_failure": {k: failed[0][k] for k in ("era", "height", "hash", "ibc_error")}
        if failed
        else None,
    }


def producer_context():
    genesis = json.loads(Path("shelley-genesis.json").read_text())
    if genesis["activeSlotsCoeff"] != 0.5:
        raise RuntimeError("Expected a single producer with active slot coefficient 1/2")
    return {
        "pool": cli("latest", "stake-pool", "id", "--cold-verification-key-file", f"{POOL}/cold.vkey", "--output-hex"),
        "vrf": cli("node", "key-hash-VRF", "--verification-key-file", f"{POOL}/vrf.vkey"),
        "slots_per_kes_period": genesis["slotsPerKESPeriod"],
        "max_kes_evolutions": genesis["maxKESEvolutions"],
        "epoch_length": genesis["epochLength"],
        "nonces": {},
    }


def record_epoch(context):
    state = query("protocol-state", "--output-json")
    epoch = (state["lastSlot"] or 0) // context["epoch_length"]
    context["nonces"][epoch] = state["epochNonce"]


def prepare_network(work, node_binary, epoch_length, *, dijkstra=False):
    os.environ.update(CARDANO_NODE=str(node_binary), CARDANO_CLI=shutil.which("cardano-cli"))
    run(
        "cardano-testnet",
        "create-env",
        "--nodes",
        "spo",
        "--testnet-magic",
        "42",
        "--epoch-length",
        str(epoch_length),
        "--slot-length",
        "0.2",
        "--active-slots-coeff",
        "0.5",
        "--output",
        work,
        cwd=work.parent,
    )
    os.chdir(work)
    os.environ.update(CARDANO_NODE_SOCKET_PATH=str(work / "node.socket"), CARDANO_NODE_NETWORK_ID="42")
    compiler = [sys.executable, HERE / "dijkstra.py"] if dijkstra else ["go"]
    run(*compiler, "build", "-mod=readonly", "-o", work / "observe", HERE / "observe.go", cwd=CORE)


def rehearse(work, output, restart):
    os.environ.pop("PACKET_LANE_NODE_URL", None)
    prepare_network(work, shutil.which("cardano-node"), epoch_length=100, dijkstra=True)
    intent = prepare_intent()
    configure()
    praos = producer_context()
    with ExitStack() as stack:
        stack.enter_context(node())
        pre = phase("Conway", 11)
        txid = fund(intent)
        record_epoch(praos)
        refs = ("--tx-in", txid + "#0", "--tx-in", txid + "#1")
        before = utxos(*refs)
        funded = before[txid + "#0"]
        if (
            funded["address"] != intent["address"]
            or funded["value"]["lovelace"] != intent["lovelace"]
            or funded["inlineDatumRaw"] != intent["datum"]
            or not before[txid + "#1"]["referenceScript"]
        ):
            raise RuntimeError("Missing funded intent or packet guard")
        proposal, voting = vote()

        def forked():
            tip = query("tip")
            if tip["epoch"] not in praos["nonces"]:
                record_epoch(praos)
            return tip["era"] == "Dijkstra"

        wait_for("Dijkstra", forked, 100)
        post = phase("Dijkstra", 12)
        if utxos(*refs) != before:
            raise RuntimeError("Intent or reference script changed during the fork")
        if restart:
            # Keep a few Dijkstra blocks on disk before restarting the same database.
            target = query("tip")["block"] + 6
            wait_for("post-fork blocks", lambda: query("tip")["block"] >= target)
            stack.close()
            stack.enter_context(node())
            phase("Dijkstra", 12)
            if utxos(*refs) != before:
                raise RuntimeError("Intent or reference script changed during restart")
        cancellation = cancel(txid)
        balance = check_balance(txid, cancellation, intent["lovelace"])
        record_epoch(praos)
        Path("praos.json").write_text(json.dumps(praos))
        tip = query("tip")["hash"]
        records = run("./observe", "node.socket", tip, "praos.json")
    (output / "blocks.jsonl").write_text(records + "\n")
    blocks = [json.loads(line) for line in records.splitlines()]
    transactions = {"intent": txid, "proposal": proposal, "votes": voting, "cancel": cancellation}
    client = summarize(blocks, tip, transactions)
    report = {
        "node": run("cardano-node", "--version").splitlines()[0],
        "cli": run("cardano-cli", "--version").splitlines()[0],
        "before": pre,
        "after": post,
        "restart_before_cancel": restart,
        "transactions": transactions,
        "lovelace": balance,
        "ibc": client,
        "praos": praos,
    }
    (output / "report.json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report, indent=2))
    return int(client["ibc_failures"] > 0)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="New directory for the report and captured blocks")
    parser.add_argument("--restart", action="store_true", help="Restart the node before cancellation")
    args = parser.parse_args()
    for tool in ("cardano-node", "cardano-cli", "cardano-testnet", "deno", "go"):
        if not shutil.which(tool):
            parser.error(f"Missing {tool}")
    output = args.output.resolve()
    if not (ROOT / "cardano/onchain/plutus.json").is_file():
        parser.error("Build cardano/onchain/plutus.json with Aiken before running the rehearsal")
    output.mkdir()
    original = Path.cwd()
    with tempfile.TemporaryDirectory(prefix="ibc-", dir="/tmp") as tmp:
        try:
            return rehearse(Path(tmp).resolve() / "net", output, args.restart)
        finally:
            os.chdir(original)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (RuntimeError, OSError, subprocess.TimeoutExpired) as exc:
        sys.exit(f"Rehearsal failed before a complete report could be written. {exc}")
