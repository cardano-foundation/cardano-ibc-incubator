"""Prepare, resume or deploy on a cold five-pool network before IBC bootstrap."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import importlib.util
import json
import re
from pathlib import Path
import shutil
import subprocess
import sys
import time
import uuid

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]


def load(name):
    spec = importlib.util.spec_from_file_location(name, HERE / (name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


devkit = load('migration-devkit')
clock = load('migration-clock-profile')
checkpoint = load('restore-migration-checkpoint')
profile = devkit.profile
EPOCH = 432_000
# Leave enough of the epoch for both approval delays. A heartbeat, if
# necessary, can only be submitted in the second half of the epoch.
TARGET = clock.POOL_AGING_SECONDS // EPOCH * EPOCH + EPOCH // 2 + 300
MITHRIL = ['mithril-aggregator', *profile.MITHRIL_SIGNERS]


def run(*command):
    subprocess.run(command, check=True, cwd=ROOT)


def require_profile(genesis):
    if (genesis['networkMagic'], genesis['securityParam'], genesis['activeSlotsCoeff'],
            genesis['epochLength'], genesis['slotLength']) != (42, 2160, 0.05, EPOCH, 1):
        raise ValueError('Expected the five-day epoch pool-aging profile')
    clock.require_aging_headroom(genesis)


def certificates(net, epoch):
    # Bootstrap trusts the signing key named by the first certificate. The
    # second must certify the table used to elect leaders in this epoch.
    # The production light client still verifies the signatures and table.
    if epoch < 3:
        return None
    hashes = {}
    next_key = None
    for stake_epoch in (epoch - 3, epoch - 2):
        base = net.mithril_endpoint()
        distribution = profile.http(f'{base}/artifact/cardano-stake-distribution/epoch/{stake_epoch}')
        digest = distribution.get('certificate_hash')
        if distribution.get('epoch') != stake_epoch or not distribution.get('stake_distribution') or not re.fullmatch('[0-9a-f]{64}', digest or ''):
            return None
        certificate = profile.http(f'{base}/certificate/{digest}')
        parts = certificate.get('protocol_message', {}).get('message_parts', {})
        if (certificate.get('hash') != digest or parts.get('cardano_stake_distribution_epoch') != str(stake_epoch)
                or parts.get('current_epoch') != str(stake_epoch + 1)):
            return None
        if stake_epoch == epoch - 2 and certificate.get('aggregate_verification_key') != next_key:
            return None
        next_key = parts.get('next_aggregate_verification_key')
        if not next_key:
            return None
        hashes[str(stake_epoch)] = digest
    return hashes


def require_certificates(net):
    epoch = net.tip()['epoch']
    result = profile.wait_for(f'Mithril bootstrap certificates for epoch {epoch}',
                              lambda: certificates(net, epoch), timeout=600)
    if net.tip()['epoch'] != epoch:
        raise RuntimeError('Epoch changed during Mithril readiness check')
    print(json.dumps({'epoch': epoch, 'stakeCertificates': result}), flush=True)
    return result


def agreed_tip(net, minimum):
    with ThreadPoolExecutor(len(devkit.NODES)) as pool:
        tips = list(pool.map(net.tip, devkit.NODES))
    first = tips[0]
    if first.get('hash') and first.get('slot', -1) >= minimum and all(t.get('hash') == first['hash'] for t in tips):
        return first


def indexed(net, tip):
    # Each producer has already adopted this point. Require a single chain
    # from the replayed genesis block and one canonical nonce for each epoch.
    height, epoch = int(tip['block']), int(tip['epoch'])
    sql = f"""WITH headers AS (
        SELECT number, hash, prev_hash, lag(hash) OVER (ORDER BY number) AS parent
        FROM block WHERE number BETWEEN 0 AND {height}
    ) SELECT hash FROM headers WHERE number={height}
        AND (SELECT count(*)={height + 1} AND count(DISTINCT number)={height + 1}
             AND bool_and(number=0 OR prev_hash IS NOT DISTINCT FROM parent) FROM headers)
        AND NOT EXISTS (SELECT e.epoch FROM generate_series(0, {epoch}) e(epoch)
            LEFT JOIN epoch_nonce n ON n.epoch=e.epoch
            LEFT JOIN block b ON b.number=n.block AND b.slot=n.slot AND b.epoch=n.epoch
            GROUP BY e.epoch HAVING count(b.number) <> 1)"""
    return net.sql(sql) == tip['hash']


def capture_epoch(net, tip):
    profile.wait_for('canonical Yaci history and nonces', lambda: indexed(net, tip), timeout=300)
    net.settle_epoch(tip['epoch'])
    run(sys.executable, HERE / 'capture-migration-stake.py', '--runtime', net.root,
        '--project', net.project, '--reuse-canonical-epoch')
    if net.tip()['epoch'] != tip['epoch']:
        raise RuntimeError('An epoch was skipped before the stake capture')


def has_immutable_history(net):
    # Mithril ignores the newest (open) chunk. Both signers and the
    # aggregator need a completed immutable file in their own node DB.
    if net.tip()['block'] <= 2160:
        return False
    for node in ['devkit', 'producer-2', 'producer-3']:
        count = net.compose('exec', '-T', node, 'sh', '-c',
            'find /clusters/nodes/default/node/db/immutable -name "*.chunk" | wc -l', capture=True)
        if int(count) < 2:
            return False
    return True


def jump(net, target):
    state_file = net.root / 'clock-state.json'
    state = json.loads(state_file.read_text())
    tip = net.tip()
    if target <= tip['slot']:
        return tip
    # Yaci Store can ignore a rollback over a gap of more than 2160 slots.
    # Let it replay the agreed chain from its own cursor after this epoch.
    net.compose('stop', 'history')
    while tip['slot'] < target:
        step = min(86400, target - tip['slot'])
        state['offset'] += step
        if state['offset'] > -259200:
            raise RuntimeError('Insufficient clock headroom for rehearsal')
        net.set_clock(state['offset'])
        rc = net.root / 'runtime/migration-clock.rc'
        pending = rc.with_suffix('.next')
        pending.write_text(f"{state['offset']:+d}s\n")
        pending.replace(rc)
        minimum = tip['slot'] + step
        tip = profile.wait_for('five producers on the same advanced tip',
                               lambda: agreed_tip(net, minimum), timeout=300, quiet=True)
        state['steps'].append({'advance': step, 'tip': tip})
    net.compose('start', 'history')
    capture_epoch(net, tip)
    profile.write_json(state_file, state)
    print(json.dumps({'epoch': tip['epoch'], 'block': tip['block'], 'slot': tip['slot']}), flush=True)
    return tip


def certify(net):
    if net.tip()['epoch'] != 0 or not has_immutable_history(net):
        raise RuntimeError('Continue warming the epoch-zero network until all Mithril nodes have immutable history')
    for epoch in range(1, TARGET // EPOCH + 1):
        tip = jump(net, epoch * EPOCH + 240)
        if tip['epoch'] != epoch:
            raise RuntimeError(f'Expected epoch {epoch}')
    jump(net, TARGET)
    return require_certificates(net)


def initialize(net):
    net.start()
    net.export_genesis()
    require_profile(json.loads((net.root / 'runtime/genesis-shelley.json').read_text()))
    params = json.loads(net.cli('conway', 'query', 'protocol-parameters', '--testnet-magic', '42'))
    if params['protocolVersion']['major'] != 11 or net.tip()['epoch'] != 0:
        raise RuntimeError('Expected a fresh protocol 11 network in epoch zero')
    profile.write_json(net.root / 'result.json', {
        'project': net.project, 'networkRuntime': str(net.root), 'artifacts': str(net.root),
        'poolCount': 5, 'protocolVersion': params['protocolVersion'], 'clockOffsetSeconds': net.clock_offset()})
    profile.write_json(net.root / 'clock-state.json', {'offset': net.clock_offset(), 'steps': []})
    run('node', HERE / 'migration-genesis-history.cjs', net.root)
    capture_epoch(net, net.tip())
    # Put the first few blocks and the following k blocks in distinct chunks.
    # Continue forging at normal speed in epoch zero until the first is closed.
    jump(net, 86400)


def restart(net, metadata):
    require_profile(json.loads((net.root / 'runtime/genesis-shelley.json').read_text()))
    net.compose('up', '-d', '--no-build', '--pull', 'never')
    tip = profile.wait_for('all producers advancing after restore',
                           lambda: agreed_tip(net, metadata['tip']['slot'] + 1), timeout=600)
    if tip['epoch'] != metadata['tip']['epoch']:
        raise RuntimeError('Restore skipped a Cardano epoch')
    # DevKit waits for a new block before starting its HTTP services. The
    # node sockets can already report a shared tip while Ogmios is offline.
    profile.wait_for('restored Ogmios block production',
                     lambda: profile.block_production_ready(net.endpoint('DEVKIT_OGMIOS_PORT')), timeout=600)
    profile.wait_for('restored Kupo', lambda: profile.http(net.endpoint('DEVKIT_KUPO_PORT') + '/health'),
                     timeout=300)
    profile.wait_for('saved chain point after restart', lambda: indexed(net, metadata['tip']), timeout=300)
    run('node', HERE / 'migration-genesis-history.cjs', net.root, '--check')
    capture_epoch(net, tip)
    if metadata['phase'] == 'certified':
        clock.require_mature_history(json.loads((net.root / 'runtime/genesis-shelley.json').read_text()), tip)
        if require_certificates(net) != metadata['stakeCertificates']:
            raise RuntimeError('Restored Mithril certificates differ from the checkpoint')


def save(net, destination, stake):
    """Publish metadata only after every archive has been written and checked."""
    config = json.loads((net.root / 'compose.json').read_text())
    if 'cosmos' in config['services'] or (net.root / 'bridge-manifest.json').exists():
        raise ValueError('Only the empty Cardano network can be saved')
    # bootstrap is a one-shot key generator. Its data already lives on a
    # volume and it must never run again on this chain.
    config['services'].pop('bootstrap', None)
    tip = profile.wait_for('a shared checkpoint tip', lambda: agreed_tip(net, 1))
    if (stake and tip['epoch'] != TARGET // EPOCH) or (not stake and tip['epoch'] != 0):
        raise RuntimeError('Unexpected epoch at checkpoint')
    images = {}
    for service in config['services']:
        container = net.compose('ps', '-q', service, capture=True)
        images[service] = subprocess.check_output(
            ['docker', 'inspect', '-f', '{{.Image}}', container], text=True).strip()
    net.compose('stop', '-t', '120')
    if net.compose('ps', '-q', capture=True):
        raise RuntimeError('Containers still running at checkpoint')
    virtual_time = int(time.time()) + net.clock_offset()
    destination.mkdir(mode=0o700, parents=True)
    files = destination / 'files'
    files.mkdir()
    for name in ['runtime', 'epoch-stake', '.caribic/devkit']:
        shutil.copytree(net.root / name, files / name)
    for name in ['result.json', 'node.properties', 'yaci.properties', 'clock-state.json', 'genesis-history-replay.json']:
        shutil.copyfile(net.root / name, files / name)
    profile.write_json(files / 'compose.json', config)
    run('docker', 'image', 'save', '-o', destination / 'images.tar', *sorted(set(images.values())))
    volumes = []
    for logical, volume in sorted(config['volumes'].items()):
        name = volume['name']
        if name != f'{net.project}_{logical}':
            raise ValueError('Volume is outside the disposable project')
        archive = destination / (logical + '.tar.gz')
        with archive.open('xb') as output:
            subprocess.run(['docker', 'run', '--rm', '--network', 'none', '--read-only',
                            '--entrypoint', 'tar', '-v', name + ':/data:ro', images['devkit'],
                            '-czf', '-', '-C', '/data', '.'], stdout=output, check=True)
        volumes.append({'logical': logical, 'file': archive.name, 'sha256': checkpoint.sha256(archive)})
    metadata = {'format': checkpoint.NETWORK_FORMAT, 'sourceRuntime': str(net.root),
                'project': net.project, 'tip': tip, 'virtualTime': virtual_time,
                'clockState': json.loads((files / 'clock-state.json').read_text()),
                'genesisSha256': checkpoint.sha256(files / 'runtime/genesis-shelley.json'),
                'volumes': volumes, 'files': checkpoint.file_inventory(files), 'images': images,
                'imagesSha256': checkpoint.sha256(destination / 'images.tar'),
                'phase': 'certified' if stake else 'warming', 'stakeCertificates': stake}
    profile.write_json(destination / 'checkpoint.json', metadata)
    print(json.dumps({'checkpoint': str(destination), 'phase': metadata['phase'], 'tip': tip}), flush=True)


def warm(net, seconds):
    deadline = time.monotonic() + seconds
    while not has_immutable_history(net) and time.monotonic() < deadline:
        tip = net.tip()
        if tip['epoch'] != 0:
            raise RuntimeError('Passed epoch zero before Mithril was ready')
        print(json.dumps({'waitingForImmutableHistory': tip['block']}), flush=True)
        time.sleep(min(120, max(0, deadline - time.monotonic())))


def deploy(net, artifacts):
    run(sys.executable, HERE.parent / 'test-cardano-migration-deployment.py',
        '--migration-baseline', '--existing-network', '--compose', net.compose_file,
        '--project', net.project, '--artifacts-dir', artifacts, '--clock-offset-seconds', str(net.clock_offset()))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['warm', 'certify', 'deploy'])
    parser.add_argument('--checkpoint', type=Path, help='Trusted local checkpoint from the preceding stage')
    parser.add_argument('--out', type=Path, required=True, help='New checkpoint or deployment artifact directory')
    parser.add_argument('--seconds', type=int, default=18 * 3600, help='Wall time budget for one warm-up job')
    args = parser.parse_args()
    if args.command != 'warm' and not args.checkpoint:
        parser.error('An input checkpoint is required')
    out = args.out.resolve()
    if out.exists() or args.seconds < 0:
        parser.error('Expected a new output directory and nonnegative time budget')
    if args.command == 'deploy' and not out.is_relative_to(ROOT / '.deployment-smoke'):
        parser.error('Deployment artifacts must be inside .deployment-smoke')
    project = 'cardano-deployment-test-' + uuid.uuid4().hex[:12]
    root = ROOT / '.deployment-smoke' / project
    print(f'Preparing {project} in {root}', flush=True)
    if args.checkpoint:
        source = args.checkpoint.resolve()
        metadata = json.loads((source / 'checkpoint.json').read_text())
        if metadata['format'] != checkpoint.NETWORK_FORMAT:
            parser.error('Expected an empty Cardano network checkpoint')
        checkpoint.restore(source, root, project, ROOT / 'cardano/onchain/plutus.json',
                           network_only=True, warming=args.command != 'deploy')
    net = devkit.MigrationRuntime(root, project, clock.initial_offset(), EPOCH, 2637, 2742,
                                  existing=bool(args.checkpoint), pool_aging=True)
    try:
        if args.checkpoint:
            restart(net, metadata)
        else:
            initialize(net)
        if args.command == 'deploy':
            deploy(net, out)
        else:
            if args.command == 'warm':
                warm(net, args.seconds)
            save(net, out, certify(net) if args.command == 'certify' else None)
    except Exception:
        with (root / 'startup-diagnostics-checkpoint.log').open('w') as log:
            subprocess.run(['docker', 'compose', '-p', project, '-f', str(net.compose_file),
                            'logs', '--no-color', '--tail', '300', 'devkit', 'history', 'nonce', *MITHRIL],
                           stdout=log, stderr=subprocess.STDOUT)
        raise


if __name__ == '__main__':
    main()
