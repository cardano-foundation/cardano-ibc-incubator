"""Run two injectived binaries in sequence against one prepared local validator."""
import argparse
import base64
import hashlib
import json
import subprocess
import time
from pathlib import Path
from urllib.error import URLError
from urllib.request import urlopen


def query(url):
    with urlopen(url, timeout=5) as response:
        return json.load(response)


def wait(probe, timeout, process):
    until = time.monotonic() + timeout
    while time.monotonic() < until:
        if process.poll() is not None:
            raise RuntimeError(f"node exited with status {process.returncode}")
        try:
            result = probe()
            if result:
                return result
        except (URLError, ConnectionError, TimeoutError):
            pass
        time.sleep(0.5)
    raise TimeoutError(f"node did not reach the required state within {timeout}s")


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def run(args):
    home = args.home.resolve(strict=True)
    if not (home / "data" / "priv_validator_state.json").is_file():
        raise ValueError("expected a prepared disposable validator home")
    args.output.mkdir(exist_ok=False, parents=True)
    result = {"plan": args.plan, "height": args.height, "scenario": args.scenario}
    api = args.api.rstrip("/")
    rpc = args.rpc.rstrip("/")
    def tip():
        return int(query(rpc + "/status")["result"]["sync_info"]["latest_block_height"])

    def block_id(height):
        return query(f"{rpc}/block?height={height}")["result"]["block_id"]["hash"]

    def clients():
        return query(api + "/ibc/core/client/v1/client_states?pagination.limit=1000")

    def observe_packet():
        channel = query(f"{api}/ibc/core/channel/v1/channels/{args.channel}/ports/transfer")["channel"]
        connection = query(f"{api}/ibc/core/connection/v1/connections/{channel['connection_hops'][0]}")["connection"]
        if channel["state"] != "STATE_OPEN" or connection["state"] != "STATE_OPEN":
            raise ValueError("expected an open channel and connection")
        if connection["client_id"] != args.client:
            raise ValueError("channel does not use the expected client")
        path = f"/ibc/core/channel/v1/channels/{args.channel}/ports/transfer/packet_commitments/{args.sequence}"
        commitment = query(api + path)["commitment"]
        if len(base64.b64decode(commitment, validate=True)) != 32:
            raise ValueError("invalid packet commitment")
        return [channel, connection, commitment]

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
                    plan = query(api + "/cosmos/upgrade/v1beta1/current_plan")["plan"]
                    if (plan["name"], int(plan["height"])) != (args.plan, args.height):
                        raise ValueError("wrong on-chain upgrade plan")
                    if args.scenario == "empty":
                        state = clients()
                        if state["pagination"].get("next_key") or any(c["client_id"].startswith("08-cardano-") for c in state["client_states"]):
                            raise ValueError("expected no Cardano clients")
                    else:
                        result["pending_packet"] = observe_packet()
                    old_height = tip()
                    if old_height >= args.height:
                        raise ValueError("old binary crossed the upgrade height")
                    result["old_height"] = old_height
                    result["last_observed_old_block"] = block_id(old_height)
                    node.wait(timeout=args.timeout)
                    marker = json.loads((home / "data" / "upgrade-info.json").read_text())
                    if (marker["name"], int(marker["height"])) != (args.plan, args.height):
                        raise ValueError("old binary exited without the expected upgrade marker")
                else:
                    wait(lambda: tip() >= args.height + 1, args.timeout, node)
                    if block_id(result["old_height"]) != result["last_observed_old_block"]:
                        raise ValueError("candidate does not share the old chain history")
                    applied = query(f"{api}/cosmos/upgrade/v1beta1/applied_plan/{args.plan}")
                    if int(applied["height"]) != args.height:
                        raise ValueError("upgrade handler did not apply the scheduled plan")
                    versions = query(api + "/cosmos/upgrade/v1beta1/module_versions")
                    version = next((entry["version"] for entry in versions["module_versions"]
                                    if entry["name"] == "08-cardano-probabilistic"), None)
                    if str(version) != "2":
                        raise ValueError("expected Cardano module consensus version 2")
                    if args.scenario == "populated" and observe_packet() != result["pending_packet"]:
                        raise ValueError("pending packet or route changed during upgrade")
                    result["candidate_height"] = tip()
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
    parser.add_argument("--api", default="http://127.0.0.1:1317")
    parser.add_argument("--timeout", type=int, default=180)
    options = parser.parse_args()
    if options.scenario == "populated" and not (options.client and options.channel and options.sequence):
        parser.error("populated scenario requires client, channel and sequence")
    run(options)
