"""Swap a block producer binary without changing the Cardano ledger protocol."""

import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

from rehearse import (
    check_chain, configure, node, phase, prepare_network, producer_context,
    query, record_epoch, run, wait_for,
)


def capture(praos):
    Path("praos.json").write_text(json.dumps(praos))
    tip = query("tip")["hash"]
    records = run("./observe", "node.socket", tip, "praos.json")
    blocks = [json.loads(line) for line in records.splitlines()]
    check_chain(blocks, tip)
    for block in blocks:
        if block.get("ibc_error"):
            raise RuntimeError(f"Block {block['height']}: {block['ibc_error']}")
        if block["era"] != "Conway" or block["slot"] >= praos["epoch_length"]:
            raise RuntimeError("Expected a single Conway epoch")
    return blocks


def boundary(before, after, old_version, new_version):
    # The first process may produce a few more blocks while we read its tip.
    if after[:len(before)] != before:
        raise RuntimeError("The upgraded node did not preserve the original chain")
    split = next((i for i, b in enumerate(after) if b["advertised"] != old_version), len(after))
    if split < len(before) or split == len(after) or old_version == new_version:
        raise RuntimeError("Expected the advertised version to change after the restart")
    if any(b["advertised"] != new_version for b in after[split:]):
        raise RuntimeError("Unexpected advertised version after the upgrade")
    return split


def rehearse(work, output, args):
    prepare_network(work, args.before, epoch_length=1200)
    # Experimental mode would make both releases advertise 12.0.
    configure(experimental_hard_forks=False)
    praos = producer_context()
    with node(args.before):
        first = phase("Conway", 11)
        record_epoch(praos)
        before = capture(praos)
    with node(args.after):
        height = query("tip")["block"]
        wait_for("blocks from the upgraded node", lambda: query("tip")["block"] >= height + 5)
        second = phase("Conway", 11)
        if first != second:
            raise RuntimeError("Ledger protocol, era or epoch changed during the upgrade")
        # Keep the original producer binding and nonce throughout the replay.
        after = capture(praos)

    split = boundary(before, after, args.old_version, args.new_version)
    report = {
        "nodes": [run(path, "--version").splitlines()[0] for path in (args.before, args.after)],
        "ledger_before": first,
        "ledger_after": second,
        "praos": praos,
        "blocks_before": split,
        "blocks_after": len(after) - split,
        "boundary": after[split - 1:split + 1],
    }
    (output / "blocks.jsonl").write_text("".join(json.dumps(b) + "\n" for b in after))
    (output / "node-upgrade.json").write_text(json.dumps(report, indent=2) + "\n")
    print(f"Verified {len(after)} blocks. Advertised {args.old_version} through block "
          f"{split - 1} and {args.new_version} from block {split}.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="New directory for the report and captured blocks")
    parser.add_argument("--before", required=True, type=Path, help="Path to the original cardano-node")
    parser.add_argument("--after", required=True, type=Path, help="Path to the upgraded cardano-node")
    parser.add_argument("--old-version", default="11.1", help="Expected original header version")
    parser.add_argument("--new-version", default="11.3", help="Expected upgraded header version")
    args = parser.parse_args()
    for tool in ("cardano-cli", "cardano-testnet", "go"):
        if not shutil.which(tool):
            parser.error(f"Missing {tool}")
    args.before, args.after = args.before.resolve(), args.after.resolve()
    for path in (args.before, args.after):
        if not path.is_file() or not os.access(path, os.X_OK):
            parser.error(f"Expected an executable at {path}")
    output = args.output.resolve()
    output.mkdir()
    original = Path.cwd()
    with tempfile.TemporaryDirectory(prefix="ibc-", dir="/tmp") as tmp:
        try:
            rehearse(Path(tmp).resolve() / "net", output, args)
        finally:
            os.chdir(original)


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, OSError, subprocess.TimeoutExpired) as exc:
        sys.exit(f"Node upgrade rehearsal failed. {exc}")
