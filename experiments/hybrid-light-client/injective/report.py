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
    for log in ["comparison.log", "migration.log", "lifecycle.log"]:
        for tx in records(log, "TX "):
            name = tx["case"]
            if name.startswith("TestRoundtrip/"):
                continue
            if name.startswith("TestTraffic/"):
                case, backend = "traffic", name.split("/")[1]
            elif name.startswith("TestCompare/"):
                _, case, backend = name.split("/")
                case = "certificate-" + case if case in ("661", "671") else "pools-" + case
            else:
                case = {"TestMainnet": "bootstrap-2671", "TestMigration": "migration",
                        "TestResume": "restart", "TestSnapshotRestore": "restore",
                        "TestArbitraryEra": "fork", "TestReplay": "devnet",
                        "TestCompeting": "competing"}[name]
                backend = "hybrid"
            cases[case, backend][tx["name"]].append(tx)

    for tx in records("lifecycle.log", "BURST "):
        backend = tx["case"].split("/")[1]
        cases["traffic", backend][tx["name"]].append(tx)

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
                writer.writerow([case, backend, operation, sum(tx.get("count", 1) for tx in rows),
                                 sum(tx["bytes"] for tx in rows), sum(tx["gas"] for tx in rows),
                                 max(tx.get("peak", tx["wanted"]) for tx in rows), Decimal(fee) / 10**18])


def storage():
    with open("injective-storage.csv", "w", newline="") as output:
        writer = csv.DictWriter(output, ["phase", "height", "checkpoints", "bytes"], lineterminator="\n")
        writer.writeheader()
        writer.writerows(records("lifecycle.log", "STORAGE "))


def trials(filename, prefix, names, columns):
    samples = defaultdict(list)
    for block in records("packed.log", prefix):
        samples[block["name"]].append(block)
    with open(filename, "w", newline="") as output:
        writer = csv.writer(output, lineterminator="\n")
        writer.writerow(["operation", *columns])
        for name in names:
            rows = samples[name][1:]  # discard warmup
            if len(rows) != 5:
                raise ValueError(f"expected five trials for {name}")
            writer.writerow([name] + [median(r[field] for r in rows) for field in columns.values()])


if __name__ == "__main__":
    transactions()
    storage()
    trials("injective-blocks.csv", "PACKED ", ["epoch", "one", "tight", "mixed"], {
        "transactions": "count", "signed_bytes": "size", "gas_used": "gas",
        "gas_requested": "wanted", "check_us": "checkUS", "prepare_us": "prepareUS",
        "process_us": "processUS", "finalize_and_commit_us": "commitUS",
    })
    trials("injective-limits.csv", "LIMIT ",
           ["body", "four", "seven", "oversize", "depth", "width", "badLast"], {
               "pools": "pools", "signed_bytes": "bytes", "check_code": "check",
               "execution_code": "code", "gas_used": "gas", "simulate_us": "simulationUS",
               "check_us": "checkUS", "finalize_and_commit_us": "commitUS",
           })
