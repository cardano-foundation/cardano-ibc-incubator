"""Run two injectived binaries in sequence against one prepared local validator."""
import argparse
import base64
import hashlib
import json
import re
import subprocess
import time
from pathlib import Path
from urllib.error import URLError
from urllib.request import Request, urlopen


CARDANO_MODULE = "08-cardano-probabilistic"
CARDANO_CLIENT_TYPE = "/ibc.lightclients.probabilistic.v1.ClientState"


def query(url, height=None):
    request = Request(url)
    if height is not None:
        request.add_header("x-cosmos-block-height", str(height))
    with urlopen(request, timeout=5) as response:
        if height is not None:
            actual = (response.headers.get("x-cosmos-block-height")
                      or response.headers.get("grpc-metadata-x-cosmos-block-height"))
            if actual != str(height):
                raise ValueError(f"expected Cosmos height {height}, got {actual} at {url}")
        return json.load(response)


def wait(probe, timeout, process):
    until = time.monotonic() + timeout
    while time.monotonic() < until:
        status = process.poll()
        try:
            result = probe()
            if result:
                return result
        except (URLError, ConnectionError, TimeoutError):
            pass
        if status is not None:
            raise RuntimeError(f"node exited with status {status}")
        time.sleep(0.2)
    raise TimeoutError(f"node did not reach the required state within {timeout}s")


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def state_digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def observe_packet(api, args, height):
    """Sample one quiet host height. A checkpoint may be newer than the last IBC proof root."""
    def read(path):
        return query(api + "/ibc/core/" + path, height)

    port = f"channel/v1/channels/{args.channel}/ports/transfer"
    channel = read(port)["channel"]
    if len(channel["connection_hops"]) != 1:
        raise ValueError("expected one connection on the transfer channel")
    connection = read("connection/v1/connections/" + channel["connection_hops"][0])["connection"]
    if channel["state"] != "STATE_OPEN" or connection["state"] != "STATE_OPEN":
        raise ValueError("expected an open channel and connection")
    if connection["client_id"] != args.client or not re.fullmatch(rf"{CARDANO_MODULE}-[0-9]+", args.client):
        raise ValueError("channel does not use the expected Cardano client")

    client = read(f"client/v1/client_states/{args.client}")["client_state"]
    if client["@type"] != CARDANO_CLIENT_TYPE:
        raise ValueError(f"packet route uses {client['@type']}, expected {CARDANO_CLIENT_TYPE}")
    status = read(f"client/v1/client_status/{args.client}")["status"]
    if status != "Active" or client.get("bootstrap_pending"):
        raise ValueError(f"expected an active, initialized client, got {status}")
    proof_height = client["latest_height"]
    revision = int(proof_height["revision_number"])
    block = int(proof_height["revision_height"])
    path = f"client/v1/consensus_states/{args.client}/revision/{revision}/height/{block}"
    consensus = read(path)["consensus_state"]
    if consensus["@type"] != "/ibc.lightclients.probabilistic.v1.ConsensusState":
        raise ValueError("unexpected Cardano consensus state type")
    if len(base64.b64decode(consensus["ibc_state_root"], validate=True)) != 32:
        raise ValueError("invalid IBC state root")

    commitment = read(f"{port}/packet_commitments/{args.sequence}")["commitment"]
    if len(base64.b64decode(commitment, validate=True)) != 32:
        raise ValueError("invalid packet commitment")
    next_send = int(read(f"{port}/next_sequence_send")["next_sequence_send"])
    if next_send <= args.sequence:
        raise ValueError("next send sequence would reuse a pending packet")
    return {
        "channel_id": args.channel, "channel": channel, "connection": connection,
        "client_type": client["@type"], "client_status": status,
        "proof_height": proof_height, "client_sha256": state_digest(client),
        "consensus_sha256": state_digest(consensus), "next_sequence_send": next_send,
        "sequence": args.sequence, "commitment": commitment,
    }


def check_continuity(before, after):
    changed = sorted(key for key in before.keys() | after.keys()
                     if key not in before or key not in after or before[key] != after[key])
    if changed:
        raise ValueError(f"IBC state changed during host upgrade ({', '.join(changed)})")


def run(args):
    home = args.home.resolve(strict=True)
    if not (home / "data" / "priv_validator_state.json").is_file():
        raise ValueError("expected a prepared disposable validator home")
    marker_path = home / "data" / "upgrade-info.json"

    def at_upgrade():
        if not marker_path.is_file():
            return False
        try:
            marker = json.loads(marker_path.read_text())
        except json.JSONDecodeError:
            # The upgrade keeper writes this file in place.
            return False
        return (marker["name"], int(marker["height"])) == (args.plan, args.height)

    if at_upgrade():
        raise ValueError("expected a validator that has not reached the scheduled upgrade")
    args.output.mkdir(exist_ok=False, parents=True)
    result = {"plan": args.plan, "height": args.height, "scenario": args.scenario}
    api = args.api.rstrip("/")
    rpc = args.rpc.rstrip("/")

    def tip():
        return int(query(rpc + "/abci_info")["result"]["response"]["last_block_height"])

    def block_id(height):
        return query(f"{rpc}/block?height={height}")["result"]["block_id"]["hash"]

    def store_mounted(height):
        path = f"/abci_query?path=%22/store/{CARDANO_MODULE}/key%22&data=0x01&height={height}"
        reply = query(rpc + path)["result"]["response"]
        if int(reply["code"]) == 0 and int(reply["height"]) == height:
            return True
        if (reply.get("codespace") == "store" and int(reply["code"]) == 4
                and f"no such store: {CARDANO_MODULE}" in reply["log"]):
            return False
        raise ValueError(f"unexpected Cardano store query response: {reply}")

    for role in ("old", "candidate"):
        binary = getattr(args, role).resolve(strict=True)
        actual = digest(binary)
        if actual != getattr(args, role + "_sha256"):
            raise ValueError(f"{role} binary digest mismatch")
        result[role + "_sha256"] = actual

    for role in ("old", "candidate"):
        binary = getattr(args, role).resolve(strict=True)
        with (args.output / (role + ".log")).open("wb") as log:
            node = subprocess.Popen([binary, "start", "--home", home], stdout=log, stderr=subprocess.STDOUT)
            try:
                if role == "old":
                    wait(lambda: tip() > 0, args.timeout, node)
                    plan = wait(lambda: query(api + "/cosmos/upgrade/v1beta1/current_plan")["plan"],
                                args.timeout, node)
                    if (plan["name"], int(plan["height"])) != (args.plan, args.height):
                        raise ValueError("wrong on-chain upgrade plan")
                    old_height = tip()
                    result["old_store_mounted"] = store_mounted(old_height)
                    if result["old_store_mounted"] != (args.scenario == "populated"):
                        raise ValueError("wrong old Cardano store for this scenario")
                    if args.scenario == "populated":
                        result["snapshot_height"] = old_height
                        result["pending_packet"] = observe_packet(api, args, old_height)
                    wait(lambda: tip() >= args.height - 1, args.timeout, node)
                    result["old_height"] = tip()
                    if result["old_height"] != args.height - 1:
                        raise ValueError("old binary crossed the upgrade height")
                    result["last_observed_old_block"] = block_id(result["old_height"])
                    # CometBFT can stop consensus at the upgrade and keep serving RPC.
                    wait(at_upgrade, args.timeout, node)
                else:
                    wait(lambda: tip() >= args.height + 1, args.timeout, node)
                    result["candidate_store_mounted"] = store_mounted(args.height)
                    if not result["candidate_store_mounted"]:
                        raise ValueError("candidate did not mount the Cardano store at the upgrade height")
                    if block_id(result["old_height"]) != result["last_observed_old_block"]:
                        raise ValueError("candidate does not share the old chain history")
                    applied = wait(lambda: query(f"{api}/cosmos/upgrade/v1beta1/applied_plan/{args.plan}"),
                                   args.timeout, node)
                    result["applied_height"] = int(applied["height"])
                    if result["applied_height"] != args.height:
                        raise ValueError("upgrade handler did not apply the scheduled plan")
                    versions = query(api + "/cosmos/upgrade/v1beta1/module_versions")
                    version = next((entry["version"] for entry in versions["module_versions"]
                                    if entry["name"] == CARDANO_MODULE), None)
                    if str(version) != "2":
                        raise ValueError("expected Cardano module consensus version 2")
                    result["module_version"] = int(version)
                    result["candidate_height"] = tip()
                    if args.scenario == "populated":
                        for height in (args.height, result["candidate_height"]):
                            check_continuity(result["pending_packet"], observe_packet(api, args, height))
            finally:
                if node.poll() is None:
                    node.terminate()
                    try:
                        node.wait(timeout=30)
                    except subprocess.TimeoutExpired:
                        node.kill()
                        node.wait()
    (args.output / "boundary.json").write_text(json.dumps(result, indent=2) + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("old", "candidate", "home", "output"):
        parser.add_argument("--" + name, required=True, type=Path)
    for name in ("old-sha256", "candidate-sha256", "plan"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--height", type=int, required=True)
    parser.add_argument("--scenario", choices=["empty", "populated"], required=True)
    parser.add_argument("--client")
    parser.add_argument("--channel")
    parser.add_argument("--sequence", type=int)
    parser.add_argument("--rpc", default="http://127.0.0.1:26657")
    parser.add_argument("--api", default="http://127.0.0.1:10337")
    parser.add_argument("--timeout", type=int, default=180)
    options = parser.parse_args()
    if options.scenario == "populated" and not (options.client and options.channel and options.sequence):
        parser.error("populated scenario requires client, channel and sequence")
    run(options)
