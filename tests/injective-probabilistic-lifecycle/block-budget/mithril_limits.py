"""Generate unpadded single certificates and replay them in the Go verifier and on Injective."""
import argparse
import gzip
import json
import os
import platform
import shutil
import statistics
import subprocess
import sys
import tempfile
from pathlib import Path

import mithril
import run as budget


# Registry size, participating signers, stake per participant, seed, indices to collect.
CASES = {
    'spread': (1340, 930, 1, 13, 1944),
    'quorum': (2661, 956, 3, 9, 1944),
    'extra': (2661, 780, 6, 11, 2400),
    'dense': (2661, 735, 1_000_000_000_000, 11, 3300),
}


def generate(params):
    result = subprocess.check_output([
        'cargo', 'run', '--release', '--manifest-path', 'tests/mithril-reference/Cargo.toml',
        '--example', 'certificate_workload', '--', '--single', *map(str, params),
    ], cwd=budget.REPO)
    return result.removesuffix(b'\n')


def core_sample(binary, path, limit):
    env = dict(os.environ, MITHRIL_BENCH_CERTIFICATE=str(path), MITHRIL_BENCH_OFFLINE_GAS=str(limit))
    result = budget.run([binary, '-test.run=^$', '-test.bench=^BenchmarkMithrilCertificateWorkloads$',
                         '-test.benchtime=1x', '-test.benchmem'], env=env, stdout=subprocess.PIPE)
    line, = (line for line in result.stdout.splitlines() if line.startswith('BenchmarkMithrilCertificateWorkloads/single'))
    fields = line.split()[2:]
    metrics = {key: int(float(value)) for value, key in zip(fields[::2], fields[1::2])}
    if metrics['wire-B/op'] != path.stat().st_size:
        raise ValueError('core measured a different certificate size')
    return dict(gas=metrics['gas/op'], cpu_ns=metrics['cpu-ns/op'], elapsed_ns=metrics['ns/op'],
                process_peak_rss_bytes=metrics['process-peak-B'], allocated_bytes=metrics['B/op'])


def measure(build, root, raw, rounds, limit, binary, output, address):
    cert = json.loads(raw)
    parts = cert['protocol_message']['message_parts']
    # The synthetic committee signs its own handover with fixed parameters.
    anchor = (parts['current_epoch'], cert['aggregate_verification_key'], parts['next_protocol_parameters'])
    aggregate = bytes.fromhex(cert['multi_signature'])
    proof = json.loads(aggregate)
    batch = json.dumps(proof['batch_proof'], separators=(',', ':')).encode()
    if batch not in aggregate:
        raise ValueError('unexpected Merkle proof serialization')
    indices = {i for signature, _ in proof['signatures'] for i in signature['indexes']}
    path = root / 'single.json'
    path.write_bytes(raw)
    samples = [core_sample(binary, path, limit) for _ in range(rounds)]
    if len({s['gas'] for s in samples}) != 1:
        raise ValueError('core verification gas changed between trials')
    for i, sample in enumerate(samples, 1):
        print(json.dumps(dict(case=root.name, phase='core', round=i, **sample)), file=output)
    budget.prepare_seed(build, root, address, (anchor, raw))
    mithril.measure(build, root, raw, rounds)
    for line in (root / 'samples.jsonl').read_text().splitlines():
        print(json.dumps(dict(case=root.name, **json.loads(line))), file=output)
    host = budget.read(root / 'summary.json')
    core = {k: statistics.median(s[k] for s in samples) for k in samples[0]}
    return dict(signers=len(proof['signatures']), winning_indices=len(indices),
                merkle_nodes=len(proof['batch_proof']['values']), merkle_proof_hex_bytes=2 * len(batch),
                core=core,
                offline_budget_exceeded=core['gas'] > limit,
                certificate_sha256=host['certificate_sha256'], certificate_bytes=len(raw),
                signed_bytes=host['signed_bytes'], host=host['measurements'])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('build', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--samples', type=int, default=5)
    parser.add_argument('--offline-gas', type=int, default=50_000_000)
    args = parser.parse_args()
    if args.samples < 1 or args.offline_gas < 1:
        parser.error('samples and offline gas must be positive')
    build, root = args.build.resolve(), args.output.resolve()
    root.mkdir(parents=True, exist_ok=False)
    with tempfile.TemporaryDirectory() as tmp:
        binary = Path(tmp) / 'core.test'
        env = dict(os.environ, GOWORK='off', CGO_ENABLED='1', CGO_CFLAGS='-O2 -D__BLST_PORTABLE__')
        budget.run([sys.executable, 'scripts/test-light-client.py', '--benchmarks', 'core', './state',
                    '-tags=mithril_blst', '-c', '-o', binary], cwd=budget.REPO, env=env)
        history = Path(tmp) / 'history'
        history.mkdir()
        address = budget.export_history(build, history)
        certificates = {name: generate(params) for name, params in CASES.items()}
        replay(build, root, history, address, binary, certificates, args.samples, args.offline_gas)


def replay(build, root, history, address, binary, certificates, rounds, offline_gas):
    limit = int(budget.read(budget.PROFILE / 'txfees-params.json')['params']['max_gas_wanted_per_tx'])
    results = {}
    with tempfile.TemporaryDirectory() as tmp, gzip.open(root / 'samples.jsonl.gz', 'wt') as output:
        for name, raw in certificates.items():
            print(f'Running {name}', flush=True)
            case = shutil.copytree(history, Path(tmp) / name)
            row = measure(build, case, raw, rounds, offline_gas, binary, output, address)
            peak = max(sample['gas'] for sample in row['host'].values())
            if peak > limit:
                raise ValueError(f'{name}: measured gas {peak} exceeded the signed transaction limit {limit}')
            results[name] = dict(row, host_gas_remaining=limit - peak)
    budget.write(root / 'summary.json', dict(platform=platform.platform(), rounds=rounds,
        go_version=(build / 'build-info.txt').read_text().splitlines()[0].split()[-1],
        client_revision=(build / 'module-commit.txt').read_text().strip(),
        injective_revision=budget.read(budget.PROFILE / 'capture.json')['source_commit'],
        offline_gas_limit=offline_gas, transaction_gas_limit=limit, cases=results))


if __name__ == '__main__':
    main()
