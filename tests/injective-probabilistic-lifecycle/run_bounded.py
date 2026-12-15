#!/usr/bin/env python3
"""Run the native Injective binary with a controlled clock through socket ABCI."""
import argparse
import json
import shutil
import subprocess
import time
from pathlib import Path
from harness import Node, read, write

parser = argparse.ArgumentParser()
parser.add_argument('output', type=Path)
parser.add_argument('--fixture', choices=['size', 'limit', 'combined', 'lifecycle'], default='size')
parser.add_argument('--small-proposal', action='store_true')
parser.add_argument('--compare-openings', action='store_true', help='compare full blocks with Gateway openings in independent application databases')
parser.add_argument('--resume', action='store_true')
parser.add_argument('--discard-attacks', action='store_true', help='interleave a second account\'s discard attempts with an honest challenge')
parser.add_argument('--image', default='local/injective-bounded-verification')
parser.add_argument('--helper', default='local/injective-bounded-verification-probe')
args = parser.parse_args()
if args.compare_openings and (args.fixture == 'lifecycle' or args.small_proposal or args.discard_attacks or args.resume):
    parser.error('the comparison needs a fresh boundary fixture with the same producer table in both runs')
root = args.output.resolve()
if root.exists() and not args.resume:
    raise RuntimeError('Use a fresh output directory or --resume')
root.mkdir(parents=True, exist_ok=True)
if args.compare_openings:
    (root / 'compare-openings').touch()
if args.discard_attacks:
    (root / 'test-session-discard').touch()
repo = Path(__file__).resolve().parents[2]


def helper(*command):
    return subprocess.check_output(['docker', 'run', '--rm', '-v', f'{root}:/out', args.helper, *command], text=True)


def select_openings(header):
    # Only pass CBOR bytes through JS. JSON numbers would lose timestamp precision.
    blocks = [*header.get('bridge_blocks', []), header['anchor_block']]
    result = subprocess.run(
        ['node', '-r', 'ts-node/register/transpile-only', str(Path(__file__).resolve().with_name('select-openings.cjs'))],
        cwd=repo / 'cardano/gateway', input=json.dumps([b['block_cbor'] for b in blocks]),
        text=True, stdout=subprocess.PIPE, check=True,
    )
    selected = json.loads(result.stdout)
    if not any(selected):
        raise RuntimeError('Gateway did not select any openings')
    for block, opening in zip(blocks, selected, strict=True):
        if opening:
            del block['block_cbor']
            block['opening_cbor'] = opening
    print(f'Gateway opened {sum(bool(o) for o in selected)} of {len(blocks)} blocks')


if not args.resume:
    shutil.copytree(Path(__file__).parent / 'evidence/network-snapshot', root / 'network-snapshot')
    if args.fixture != 'lifecycle':
        shutil.copy(repo / f'cosmos/cardano-probabilistic-light-client-core/testdata/native-boundary-{args.fixture}.json.gz', root / 'fixture.json.gz')

    (root / 'operator-address.txt').write_text(helper('address'))
    helper('key', '/out/operator-key.hex')
    if args.fixture == 'lifecycle':
        import os
        env = os.environ.copy()
        env.update(GOWORK='off', INJECTIVE_LIFECYCLE_FIXTURE_DIR=str(root), INJECTIVE_LIFECYCLE_RECEIVER=(root / 'operator-address.txt').read_text().strip())
        subprocess.run(['go', 'test', '-run', '^TestExportInjectiveLifecycleHistory$', '-count=1'], cwd=repo / 'cosmos/cardano-probabilistic-light-client-v8', env=env, check=True)
        helper('lifecycle', '/out', 'normal', '/out')
        helper('bounded-prepare', '/out/source-history.json', 'expanded', '/out')
    else:
        helper('bounded-prepare', '/out/fixture.json.gz', 'expanded', '/out', *(['small-proposal'] if args.small_proposal else []))
    bootstrap = read(root / 'bootstrap.json')
    # Node also accepts the original single-client fixture format.
    bootstrap.update(client=bootstrap['clients'][0], consensus=bootstrap['consensuses'][0], metadata=bootstrap['metadatas'][0])
    node = Node(root, args.image, 'testnet', 0)
    node.initialize(bootstrap)


def replay(root):
    name = 'cardano-injective-bounded-' + args.fixture
    subprocess.run(['docker', 'run', '-d', '--name', name, '-v', f'{root}:/out', args.helper, 'bounded-serve', '/out/testnet'], check=True)
    try:
        for _ in range(120):
            logs = subprocess.check_output(["docker", "logs", name], text=True, stderr=subprocess.STDOUT)
            if "ABCI server ready" in logs:
                break
            time.sleep(0.5)
        else:
            raise RuntimeError("Native application server did not start")
        subprocess.run(['docker', 'run', '--rm', '--network', f'container:{name}', '-v', f'{root}:/out', args.helper,
                        'bounded-run', '/out'], check=True)
    finally:
        with (root / 'node.log').open('w') as output:
            subprocess.run(['docker', 'logs', name], stdout=output, stderr=subprocess.STDOUT)
        subprocess.run(['docker', 'stop', name], check=True)
        subprocess.run(['docker', 'rm', name], check=True)


if args.compare_openings:
    totals = {}
    runs = {}
    for label in ('full', 'opening'):
        # Two clients in one database can reuse each other's snapshot pages.
        # Copy only the configuration so both databases start empty.
        run = root / label
        config = run / 'testnet/config'
        config.mkdir(parents=True)
        for name in ('app.toml', 'genesis.json'):
            shutil.copy(root / 'testnet/config' / name, config)
        shutil.copy(root / 'opening-certificate.json', run)
        (run / 'compare-openings').touch()
        fixture = read(root / 'fixture.json')
        if label == 'opening':
            select_openings(fixture['Header'])
        write(run / 'fixture.json', fixture)
        replay(run)

        transactions = read(run / 'bounded-transactions.json')
        steps = transactions[1:]
        if not steps or transactions[0]['label'] != 'certificate' or any(tx['execution']['code'] for tx in transactions):
            raise RuntimeError(f'Incomplete {label} replay')
        runs[label] = (
            read(run / 'initial-state.json'),
            [(tx['label'], tx['height']) for tx in steps],
            read(run / 'final-state.json'),
        )
        totals[label] = dict(transactions=len(steps), signed_bytes=sum(tx['signed_bytes'] for tx in steps),
                             execution_gas=sum(int(tx['execution']['gas_used']) for tx in steps))
    if runs['full'] != runs['opening']:
        raise RuntimeError('The two runs have different client states or observation steps')
    write(root / 'opening-comparison.json', totals)
    print(json.dumps(totals, indent=2))
else:
    replay(root)
