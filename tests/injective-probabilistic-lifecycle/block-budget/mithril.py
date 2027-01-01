"""Measure one signed Mithril update on a local Injective host."""
import argparse
import gzip
import hashlib
import json
import os
import platform
import random
import shutil
import statistics
import tempfile
from pathlib import Path

import run as budget


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('build', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--samples', type=int, default=5)
    args = parser.parse_args()
    if args.samples < 1:
        parser.error('samples must be positive')
    build, root = args.build.resolve(), args.output.resolve()
    root.mkdir(parents=True, exist_ok=False)
    fixture = budget.REPO / 'scripts/benchmarks/light-client/testdata/benchmark-chain.jsonl.gz'
    with gzip.open(fixture) as stream:
        certs = stream.read().splitlines()
    cert = json.loads(certs[-1])
    parts = json.loads(certs[-2])['protocol_message']['message_parts']
    anchor = (cert['protocol_message']['message_parts']['current_epoch'],
              parts['next_aggregate_verification_key'], parts['next_protocol_parameters'])
    budget.prepare(build, root, (anchor, certs[-1]))
    measure(build, root, certs[-1], args.samples)


def measure(build, root, certificate, rounds):
    node = build / 'injectived'
    phases = [(phase, warm) for phase in ('simulate', 'check', 'recheck', 'commit') for warm in (False, True)]
    rng = random.Random(1213)
    samples = []
    for i in range(rounds):
        rng.shuffle(phases)
        for phase, warm in phases:
            with tempfile.TemporaryDirectory(dir=root) as tmp:
                home = Path(tmp) / 'home'
                shutil.copytree(root / 'seed', home)
                output = Path(tmp) / 'measurement.json'
                env = dict(os.environ, BLOCK_BUDGET_REQUEST=str(root / 'certificate.block.json'),
                           BLOCK_BUDGET_RESULT=str(output), MITHRIL_BENCH_PHASE=phase,
                           MITHRIL_BENCH_WARM=str(int(warm)))
                with (root / 'worker.log').open('w') as log:
                    budget.run(budget.node_args(node, home), stdout=log, stderr=log, env=env)
                row = dict(round=i+1, phase=phase, warm=warm, **budget.read(output))
                admission = phase in ('check', 'recheck')
                expected = (int(admission), int(admission and not warm))
                observed = (row['decoder_lookups'], row['decoder_misses'])
                if observed != expected:
                    raise ValueError(f'{phase} warm={warm}: expected decoder lookups and misses {expected}, got {observed}')
                with (root / 'samples.jsonl').open('a') as stream:
                    print(json.dumps(row), file=stream)
                samples.append(row)
        print(f'Completed {i+1}/{rounds}', flush=True)
    summary = {}
    for phase, warm in phases:
        group = [s for s in samples if (s['phase'], s['warm']) == (phase, warm)]
        states = {(s['gas'], s['app_hash']) for s in samples if s['phase'] == phase}
        if len(states) != 1 or group[0]['gas'] <= 0:
            raise ValueError(f'{phase} replay diverged: {states}')
        summary[f"{phase}-{'warm' if warm else 'cold'}"] = dict(
            gas=group[0]['gas'], **{k: statistics.median(s[k] for s in group)
            for k in ('cpu_ns', 'elapsed_ns', 'process_peak_rss_bytes')})
    budget.write(root / 'summary.json', dict(platform=platform.platform(), rounds=rounds,
        certificate_sha256=hashlib.sha256(certificate).hexdigest(), certificate_bytes=len(certificate),
        signed_bytes=samples[0]['signed_bytes'], measurements=summary))


if __name__ == '__main__':
    main()
