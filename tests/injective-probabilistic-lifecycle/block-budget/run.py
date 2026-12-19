#!/usr/bin/env python3
"""Replay signed blocks against independent copies of a populated Injective home."""
import argparse
import gzip
import hashlib
import json
import math
import os
import platform
import random
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
PROFILE = HERE.parent / 'evidence/network-snapshot'
CHAIN = 'injective-777'


def read(path):
    return json.loads(path.read_bytes())


def write(path, value):
    path.write_text(json.dumps(value, indent=2) + '\n')


def run(args, **kwargs):
    return subprocess.run(args, check=True, text=True, **kwargs)


def prepare(build, root, certificate=None):
    address = export_history(build, root)
    prepare_seed(build, root, address, certificate)


def export_history(build, root):
    probe = build / 'probe'
    address = subprocess.check_output([probe, 'address'], text=True).strip()
    env = dict(os.environ, GOWORK='off', GOTOOLCHAIN='go1.26.11', CGO_ENABLED='1',
               CGO_CFLAGS='-O2 -D__BLST_PORTABLE__', INJECTIVE_BLOCK_BUDGET='1',
               INJECTIVE_LIFECYCLE_FIXTURE_DIR=str(root), INJECTIVE_LIFECYCLE_RECEIVER=address)
    run(['go', 'test', '-tags=mithril_blst', '-run', '^TestExportInjectiveLifecycleHistory$', '-count=1'],
        cwd=REPO / 'cosmos/cardano-probabilistic-light-client-v8', env=env)
    return address


def prepare_seed(build, root, address, certificate=None):
    node, probe = build / 'injectived', build / 'probe'
    home = root / 'seed'
    certs = REPO / 'cosmos/cardano-probabilistic-light-client-core/testdata/mithril'
    if certificate is None:
        with gzip.open(certs / 'mainnet-epoch-660-certificate.json.gz') as stream:
            parts = json.load(stream)['protocol_message']['message_parts']
        anchor = ('661', parts['next_aggregate_verification_key'], parts['next_protocol_parameters'])
        with gzip.open(certs / 'mainnet-epoch-661-certificate.json.gz') as stream:
            raw_certificate = stream.read()
    else:
        anchor, raw_certificate = certificate
    run([probe, 'checkpoint-prepare', root, anchor[1], anchor[2], anchor[0]])
    run([probe, 'key', root / 'operator.hex'])

    def cli(*args, **kwargs):
        run([node, *args, '--home', home], stdout=subprocess.DEVNULL, **kwargs)

    cli('init', 'block-budget', '--chain-id', CHAIN)
    cli('keys', 'unsafe-import-eth-key', 'operator', (root / 'operator.hex').read_text().strip(),
        '--keyring-backend', 'test', input='local-test-only\n')
    cli('genesis', 'add-genesis-account', address, '1000000000000000000000000000000inj,100000000000000000000stake', '--chain-id', CHAIN)
    cli('genesis', 'gentx', 'operator', '50000000000000000000stake', '--chain-id', CHAIN,
        '--keyring-backend', 'test')
    cli('genesis', 'collect-gentxs')
    genesis_path = home / 'config/genesis.json'
    genesis = read(genesis_path)
    genesis['consensus']['params']['block'] = read(PROFILE / 'consensus-params.json')['params']['block']
    app = genesis['app_state']
    app['txfees']['params'] = read(PROFILE / 'txfees-params.json')['params']
    bootstrap = read(root / 'bootstrap.json')
    (root / 'certificate.json').write_bytes(raw_certificate)
    app['08-cardano-probabilistic'] = bootstrap['shared_objects']
    ibc = app['ibc']
    ibc['client_genesis'].update(clients=bootstrap['clients'], clients_consensus=bootstrap['consensuses'],
        clients_metadata=bootstrap['metadatas'], next_client_sequence='2')
    ibc['connection_genesis'].update(connections=[bootstrap['connection']], next_connection_sequence='1')
    write(genesis_path, genesis)
    cli('genesis', 'validate')

    with tempfile.TemporaryDirectory() as temp, (root / 'seed.log').open('w') as log:
        socket = Path(temp) / 'abci.sock'
        env = dict(os.environ, BLOCK_BUDGET_SOCKET=str(socket))
        server = subprocess.Popen(node_args(node, home), env=env, stdout=log, stderr=log)
        try:
            for _ in range(600):
                if server.poll() is not None:
                    raise RuntimeError(f'seed server exited, see {log.name}')
                if socket.exists():
                    break
                time.sleep(.1)
            else:
                raise RuntimeError(f'seed server did not start, see {log.name}')
            run([probe, 'budget-plan' if certificate is None else 'certificate-plan', root], env=env)
        finally:
            if server.poll() is None:
                server.terminate()
            server.wait(timeout=30)
        if server.returncode:
            raise RuntimeError(f'seed server failed to close, see {log.name}')


def node_args(binary, home):
    return [binary, 'start', '--with-comet=false', '--home', home,
            '--minimum-gas-prices', '500000000inj']


def measure(build, root, samples):
    node = build / 'injectived'
    plans = sorted(root.glob('*.block.json'))
    results = {plan.name.split('.')[0]: [] for plan in plans}
    if len(plans) != 5:
        raise RuntimeError('expected five prepared workloads')
    rng = random.Random(1265)
    for iteration in range(samples):
        rng.shuffle(plans)
        for plan in plans:
            with tempfile.TemporaryDirectory(dir=root) as tmp:
                trial = Path(tmp)
                home = trial / 'home'
                shutil.copytree(root / 'seed', home)
                output = trial / 'result.json'
                with (root / 'worker.log').open('w') as log:
                    run(node_args(node, home), stdout=log, stderr=log, env=dict(os.environ,
                        BLOCK_BUDGET_REQUEST=str(plan), BLOCK_BUDGET_RESULT=str(output)))
                row = read(output)
                rows = results[plan.name.split('.')[0]]
                if rows and (row['app_hash'], row['gas_used']) != (rows[0]['app_hash'], rows[0]['gas_used']):
                    raise RuntimeError(f'{plan.name} replay diverged on iteration {iteration + 1}')
                rows.append(row)
                with (root / 'samples.jsonl').open('a') as stream:
                    print(json.dumps(dict(workload=plan.name.split('.')[0], round=iteration+1, **row)), file=stream)
        print(f'Completed round {iteration + 1}/{samples}', flush=True)
    return results


def summarize(rows):
    result = {k: rows[0][k] for k in ('height', 'transactions', 'signed_tx_bytes', 'gas_used', 'gas_wanted')}
    for metric in ('finalize_ns', 'commit_ns', 'total_ns', 'process_peak_rss_bytes'):
        values = sorted(row[metric] for row in rows)
        result[metric] = {'max': values[-1]}
        for percentile in (50, 95, 99):
            if len(rows) >= {50: 1, 95: 20, 99: 100}[percentile]:
                result[metric][f'p{percentile}'] = values[math.ceil(percentile * len(rows) / 100) - 1]
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('build', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--samples', type=int, default=100)
    args = parser.parse_args()
    if args.samples <= 0:
        parser.error('--samples must be positive')
    build, root = args.build.resolve(), args.output.resolve()
    root.mkdir(parents=True, exist_ok=False)
    prepare(build, root)
    samples = measure(build, root, args.samples)
    cpu = (subprocess.check_output(['sysctl', '-n', 'machdep.cpu.brand_string'], text=True).strip()
           if platform.system() == 'Darwin' else next((line.split(':', 1)[1].strip() for line in
           Path('/proc/cpuinfo').read_text().splitlines() if line.startswith('model name')), platform.machine()))
    with (build / 'injectived').open('rb') as binary:
        digest = hashlib.file_digest(binary, 'sha256').hexdigest()
    write(root / 'summary.json', dict(platform=platform.platform(), cpu=cpu, logical_cpus=os.cpu_count(),
        samples_per_workload=args.samples, go_version=(build / 'build-info.txt').read_text().splitlines()[0].split()[-1],
        injective_commit='6632cef271f7482f39f9c5d4b085adc1370e8b7e', module_commit=(build / 'module-commit.txt').read_text().strip(),
        injectived_sha256=digest,
        transaction_gas_limit=read(PROFILE / 'txfees-params.json')['params']['max_gas_wanted_per_tx'],
        block_limits=read(PROFILE / 'consensus-params.json')['params']['block'],
        seed_database_bytes=sum(p.stat().st_size for p in (root / 'seed/data').rglob('*') if p.is_file()),
        workloads={name: summarize(rows) for name, rows in samples.items()}))


if __name__ == '__main__':
    main()
