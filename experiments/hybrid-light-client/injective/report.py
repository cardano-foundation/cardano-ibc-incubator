"""Write operation totals and steady-state block timings from the Injective tests."""
import csv
import json
from collections import defaultdict
from decimal import Decimal
from pathlib import Path
from statistics import median


def records(filename, prefix):
    lines = Path(filename).read_text().splitlines()
    if not lines or lines[-1] != "PASS":
        raise ValueError(f"incomplete run in {filename}")
    for line in lines:
        if line.startswith(prefix):
            yield json.loads(line[len(prefix):])


def transactions():
    cases = defaultdict(lambda: defaultdict(list))
    for log in ["comparison.log", "migration.log"]:
        for tx in records(log, "TX "):
            name = tx["case"]
            if name.startswith("TestRoundtrip/"):
                continue
            if name.startswith("TestCompare/"):
                _, case, backend = name.split("/")
                case = "certificate-" + case if case in ("661", "671") else "pools-" + case
            else:
                case = {"TestMainnet": "bootstrap-2671", "TestMigration": "migration",
                        "TestResume": "restart"}[name]
                backend = "hybrid"
            cases[case, backend][tx["name"]].append(tx)

    with open("injective-transactions.csv", "w", newline="") as output:
        writer = csv.writer(output, lineterminator="\n")
        writer.writerow(["case", "backend", "operation", "transactions", "signed_bytes",
                         "gas_used", "peak_requested_gas", "fee_inj"])
        for (case, backend), costs in cases.items():
            if case.startswith("pools-"):
                # The Go client installs the stake table as part of its epoch operation.
                costs["epoch_total"] = costs["cert"] + costs.get("stake", []) + costs["epoch"]
            for operation, rows in costs.items():
                fee = sum(int(tx["fee"]) for tx in rows)
                writer.writerow([case, backend, operation, len(rows),
                                 sum(tx["bytes"] for tx in rows), sum(tx["gas"] for tx in rows),
                                 max(tx["wanted"] for tx in rows), Decimal(fee) / 10**18])


def blocks():
    samples = defaultdict(list)
    for block in records("packed.log", "PACKED "):
        samples[block["name"]].append(block)
    with open("injective-blocks.csv", "w", newline="") as output:
        writer = csv.writer(output, lineterminator="\n")
        writer.writerow(["operation", "transactions", "signed_bytes", "gas_used", "gas_requested",
                         "check_us", "prepare_us", "process_us", "finalize_and_commit_us"])
        for name in ["epoch", "one"]:
            rows = samples[name][1:]  # discard warmup
            if len(rows) != 5:
                raise ValueError(f"expected five trials for {name}")
            fields = ["count", "size", "gas", "wanted", "checkUS", "prepareUS", "processUS", "commitUS"]
            writer.writerow([name] + [median(r[field] for r in rows) for field in fields])


if __name__ == "__main__":
    transactions()
    blocks()
