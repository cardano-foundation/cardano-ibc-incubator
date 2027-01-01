#!/usr/bin/env python3
"""Rehearse populated V1->V2->V3 using an owned, freshly deployed five-pool baseline.

Prerequisites: actual test-cardano-migration-deployment.py --migration-baseline output,
compiled Gateway/Hermes, the disposable Cosmos clock image, and two reviewed
compiled successor fixtures. No mainnet, operator keys, synthetic IBC proofs or
modified approval delays are supported. Logs and rejected attempts are retained.
The production migration CLI owns recovery; this acceptance driver stops on any
ambiguous attempt. --from-stage permits an explicit continuation with existing
evidence; final verification rechecks every required packet receipt canonically.
"""
import argparse
import datetime
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import signal
import socket
import subprocess
import time
import urllib.error
import urllib.request
import uuid

from migration_network import MITHRIL, devkit, require_certificates

ROOT = Path(__file__).resolve().parents[3]
_clock_spec = importlib.util.spec_from_file_location('migration_clock_profile', Path(__file__).with_name('migration-clock-profile.py'))
_clock = importlib.util.module_from_spec(_clock_spec)
_clock_spec.loader.exec_module(_clock)
STAGES = ['bootstrap', 'populate', 'approve-v2', 'drain-v2', 'handover-v2', 'settle-v2',
          'approve-v3', 'drain-v3', 'handover-v3', 'settle-v3', 'verify-all']


def rehearsal_governance(value):
    # Exact public fixture, including the independently configured emergency
    # quorum. Never accept operator/live keys through this disposable harness.
    expected = {'signers': ['8f310f79f977bdf0befedfae3374a625e64c9a69a40c3c8fca607dac'],
                'quorum': '1', 'delay_ms': '86400000',
                'emergency': {'signers': ['832616310bff22a9f1519fc81916b3c6b8ba93324817f24544b8f6cd'],
                              'quorum': '1'}}
    if value != expected:
        raise RuntimeError('Only the explicitly configured public rehearsal governance and emergency authorities are supported')
    return value


def preflight_gateway_ports(ports=(8800, 5501), wait_seconds=0):
    deadline = time.monotonic() + wait_seconds
    for port in ports:
        while True:
            try:
                socket.create_connection(('127.0.0.1', port), timeout=1).close()
            except ConnectionRefusedError:
                break
            if time.monotonic() >= deadline:
                raise RuntimeError(f'Gateway port {port} is occupied. Stop that rehearsal process explicitly before handover')
            time.sleep(0.5)


def read_gateway_readiness(url='http://127.0.0.1:8800/health/ready'):
    try:
        try:
            # The Gateway's proof check has a 25-second deadline. Allow its
            # explanatory response to arrive instead of timing out first.
            response = urllib.request.urlopen(url, timeout=35)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            raw = response.read(65537)
            if len(raw) > 65536:
                raise ValueError('Gateway readiness response exceeds 64 KiB')
            return {'httpStatus': response.status, 'body': json.loads(raw)}
    except (OSError, ValueError) as error:
        return {'error': str(error)}


def gateway_proof_ready(body, minimum_height=None):
    if body.get('status') != 'ready':
        return False
    if minimum_height is None:
        return True
    height = body.get('proofHeight')
    return isinstance(height, str) and height.isdecimal() and int(height) >= minimum_height


def verify_bootstrap_heartbeat(output):
    # Hermes also exits successfully when the heartbeat is too early.
    response = json.loads(output.strip().splitlines()[-1])
    result = response.get('result', {})
    current = result.get('current_epoch')
    if response.get('status') == 'success' and type(current) is int and current > 0:
        if result.get('required') is True and re.fullmatch('[a-f0-9]{64}', result.get('tx_hash', '')):
            return
        # A deployment made on an already mature checkpoint can be current.
        if result.get('required') is False and result.get('host_state_epoch') == current:
            return
    raise RuntimeError(f'Bootstrap needs a current HostState block before proof readiness: {response}')


def handover_transactions(receipt, generation, manifest):
    if (receipt.get('format') != 'populated-migration-handover-v1' or
            receipt.get('generation') != generation or receipt.get('manifest') != str(manifest)):
        raise RuntimeError('Handover receipt does not describe the selected successor')
    transactions = receipt.get('transactions')
    if (not isinstance(transactions, list) or not transactions or
            any(not isinstance(tx, str) or not re.fullmatch('[0-9a-f]{64}', tx) for tx in transactions) or
            len(set(transactions)) != len(transactions)):
        raise RuntimeError('Handover receipt has an invalid transaction inventory')
    return transactions


def bind_handover_snapshots(before, approved, after, source, target, generation, genesis_sha):
    roles = ['host_state_stt', 'spend_client', 'spend_connection', 'spend_channel', 'spend_transfer_module']
    unit = source['migration']['registryUnit']
    if (target['migration']['registryUnit'] != unit or source['host_state_nft'] != target['host_state_nft'] or
            int(source['migration']['generation']) != generation - 1 or
            int(target['migration']['generation']) != generation):
        raise RuntimeError('Selected manifests do not describe this bridge handover')
    for snapshot, manifest, expected_generation in [(before, source, generation - 1),
                                                  (approved, source, generation - 1),
                                                  (after, target, generation)]:
        registry = snapshot['registry']
        if (snapshot['genesisSha256'] != genesis_sha or
                registry['token']['policy_id'] + registry['token']['name'] != unit or
                registry['host_policy'] != source['host_state_nft']['policy_id'] or
                int(registry['current']['generation']) != expected_generation):
            raise RuntimeError('Snapshot genesis, deployment or generation differs from selected handover')
        # This rehearsal's production planner creates enterprise script addresses.
        # Compare the full Plutus credential representation, including absent stake.
        addresses = [{'payment_credential': {'Script': [manifest['validators'][role]['script_hash']]},
                      'stake_credential': None} for role in roles]
        if (registry['current']['addresses'] != addresses or
                registry['current']['compatibility'] != manifest['migration']['compatibility']):
            raise RuntimeError('Snapshot successor configuration differs from installed manifest')


def bind_counterparty_continuity(generation, packet_row, activation):
    messages = packet_row.get('packetMessages', [])
    if (len(messages) != 1 or messages[0].get('packetMessageVerified') is not True or
            int(messages[0]['proofHeight']) < int(activation['inclusion']['block'])):
        raise RuntimeError('Old acknowledgement does not prove continuity at a post-activation root')
    return {'generation': generation, 'activationBlock': str(activation['inclusion']['block']), **messages[0]}


def counterparty_needs_update(state, accepted_height):
    client = state['client_state']
    height = client['latest_height']
    if (client['@type'] != '/ibc.lightclients.probabilistic.v1.ClientState' or
            int(height['revision_number']) != 0 or int(accepted_height) <= 0 or
            int(height['revision_height']) <= 0 or int(height['revision_height']) > int(accepted_height)):
        raise RuntimeError('Counterparty client differs from the accepted Cardano chain; reconcile before approval')
    return int(height['revision_height']) < int(accepted_height)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--exercise-rollback', action='store_true', help='Require an actual five-node minority-fork rollback before V2 completion')
    parser.add_argument('--runtime', type=Path, required=True)
    parser.add_argument('--artifacts-dir', type=Path, required=True)
    parser.add_argument('--v2-blueprint', type=Path, required=True)
    parser.add_argument('--v3-blueprint', type=Path, required=True)
    parser.add_argument('--history-schema', default='migration_rehearsal')
    parser.add_argument('--database-prefix', default='migration_rehearsal')
    parser.add_argument('--from-stage', choices=STAGES, default='bootstrap')
    parser.add_argument('--through-stage', choices=STAGES, default='verify-all')
    parser.add_argument('--retry-read-failure', metavar='STEP', help='Explicit one-step settlement retry after checking retained read-failure logs for construction/submission evidence; canonical pending state remains authoritative')
    args = parser.parse_args()
    runtime, artifacts = args.runtime.resolve(), args.artifacts_dir.resolve()
    if (runtime / 'fresh-deployment-required.json').exists() and artifacts == runtime:
        parser.error('This checkpoint restores chain history only. Deploy the selected contracts into a fresh artifact directory before rehearsing.')
    if any(not p.is_relative_to(ROOT / '.deployment-smoke') or not p.is_dir() for p in [runtime, artifacts]):
        parser.error('Explicit owned disposable runtime and artifacts required')
    if any(not re.fullmatch('migration_[a-z0-9_]+', s) for s in [args.history_schema, args.database_prefix]):
        parser.error('Private database/schema names must begin migration_')
    baseline = json.loads((artifacts / 'result.json').read_text())
    if baseline['networkRuntime'] != str(runtime) or baseline['poolCount'] != 5:
        parser.error('Expected the actual five-pool deployment result')
    genesis_bytes = (runtime / 'runtime/genesis-shelley.json').read_bytes()
    genesis = json.loads(genesis_bytes)
    if genesis['networkMagic'] != 42 or genesis['epochLength'] != 432000 or genesis['slotLength'] != 1:
        parser.error('This rehearsal requires a fresh magic-42 five-day-epoch genesis')
    _clock.require_aging_headroom(genesis)
    if not -63072000 <= baseline['clockOffsetSeconds'] <= -259200:
        parser.error('The fresh fixture needs at least three days of isolated clock headroom')
    if STAGES.index(args.from_stage) > STAGES.index(args.through_stage):
        parser.error('Stage interval is reversed')
    project = baseline['project']
    compose = ['docker', 'compose', '-p', project, '-f', str(runtime / 'compose.json')]
    genesis_sha = hashlib.sha256(genesis_bytes).hexdigest()
    run_dir = artifacts / ('rehearsal-' + uuid.uuid4().hex)
    run_dir.mkdir()
    children = {}
    opened_logs = []
    source = artifacts / 'bridge-manifest.json'
    deno = ['deno', 'run', '-A', '--config', str(ROOT / 'cardano/offchain/deno.json'),
            '--import-map', str(artifacts / 'import-map.json')]
    channels = ['channel-0', 'channel-1']
    client = '08-cardano-probabilistic-0'
    selected = STAGES[STAGES.index(args.from_stage):STAGES.index(args.through_stage) + 1]

    def offset():
        state = runtime / 'clock-state.json'
        return json.loads(state.read_text())['offset'] if state.exists() else baseline['clockOffsetSeconds']

    def run(label, command, input_text=None):
        logfile = run_dir / f'{label}-{uuid.uuid4().hex}.log'
        print(json.dumps({'step': label, 'log': str(logfile)}), flush=True)
        with logfile.open('x') as log:
            result = subprocess.run(command, cwd=ROOT, stdout=log, stderr=subprocess.STDOUT,
                                    input=input_text, text=True)
        if result.returncode:
            raise RuntimeError(f'{label} failed; inspect {logfile}; retain all journals and chain data')
        return logfile.read_text()

    def runtime_command(command, manifest, database=None, extra=()):
        return ['python3', str(ROOT / 'scripts/ci/aiken-contract-migration/migration-runtime.py'), command,
                '--runtime', str(runtime), '--project', project, '--clock-offset-seconds', str(offset()),
                '--manifest', str(manifest), '--history-schema', args.history_schema,
                '--gateway-database', database or args.database_prefix, *extra]

    def stop(name):
        process = children.pop(name, None)
        if process is None:
            return
        # Only process groups created by this driver; never discover/kill peers.
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGTERM)
            try:
                process.wait(timeout=15)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait(timeout=15)
        if name == 'gateway':
            # The wrapper can exit before its Node child releases both listeners.
            preflight_gateway_ports(wait_seconds=20)

    def start(name, command, env=None):
        stop(name)
        log = (run_dir / f'{name}-{uuid.uuid4().hex}.log').open('x')
        opened_logs.append(log)
        children[name] = subprocess.Popen(command, cwd=ROOT, stdout=log, stderr=subprocess.STDOUT,
                                          env=env, start_new_session=True)

    def stop_operational():
        stop('gateway')
        stop('history')

    def wait_http(ready, minimum_height=None):
        deadline = time.monotonic() + (_clock.proof_readiness_timeout(genesis) if ready else 600)
        evidence = run_dir / ('gateway-readiness-' + uuid.uuid4().hex + '.log')
        last = None
        with evidence.open('x') as log:
            while time.monotonic() < deadline:
                if children['gateway'].poll() is not None:
                    raise RuntimeError('Owned Gateway exited; inspect its retained log')
                observation = read_gateway_readiness()
                log.write(json.dumps({'observedAt': time.time(), **observation}) + '\n')
                log.flush()
                if observation != last:
                    print(json.dumps({'step': 'gateway-readiness', 'observation': observation, 'log': str(evidence)}), flush=True)
                    last = observation
                status, body = observation.get('httpStatus'), observation.get('body')
                if status == 200 and isinstance(body, dict) and (not ready or gateway_proof_ready(body, minimum_height)):
                    return
                if not ready and status == 503 and isinstance(body, dict):
                    return
                time.sleep(2)
        requirement = f'proof height {minimum_height}' if minimum_height is not None else 'required readiness'
        raise RuntimeError(f'Gateway did not reach {requirement}. Last observation: {last}. Evidence: {evidence}')

    def history(manifest):
        run('init-history', runtime_command('init-history', manifest))

    def gateway(manifest, historical=False, proof_ready=True):
        stop('gateway')
        preflight_gateway_ports()
        generation = json.loads(manifest.read_text())['migration']['generation']
        database = args.database_prefix + ('_cold_' if historical else '_active_') + str(generation)
        if historical:
            # init-history preserves existing databases. An invocation-specific
            # name is required to demonstrate reconstruction from an empty cache.
            database += '_' + uuid.uuid4().hex[:12]
        run('init-gateway-cache', runtime_command('init-history', manifest, database))
        env = dict(os.environ)
        if historical:
            env['GATEWAY_HISTORICAL_READ_ONLY'] = 'true'
        else:
            env.pop('GATEWAY_HISTORICAL_READ_ONLY', None)
        start('gateway', runtime_command('gateway', manifest, database), env)
        wait_http(not historical and proof_ready)

    def hermes(operation):
        return ['python3', str(ROOT / 'scripts/ci/aiken-contract-migration/migration-hermes.py'), 'run', '--runtime', str(runtime),
                '--artifacts-dir', str(artifacts), '--clock-offset-seconds', str(offset()),
                '--wait-ready', '--', '--json', *operation]

    def traffic(phase, verify=False):
        output = run(phase + ('-verify' if verify else ''), ['python3', str(ROOT / 'scripts/ci/aiken-contract-migration/migration-rehearsal-traffic.py'),
            '--runtime', str(runtime), '--artifacts-dir', str(artifacts), '--clock-offset-seconds', str(offset()),
            '--cosmos-channels', *channels, '--phase', phase, *(['--verify-only'] if verify else []),
            *(['--retry-read-failure', args.retry_read_failure] if args.retry_read_failure and not verify else [])])
        if not verify: args.retry_read_failure = None
        return output

    def control(manifest, command):
        return ['python3', str(ROOT / 'scripts/ci/aiken-contract-migration/migration-control.py'), '--runtime', str(runtime),
                '--artifacts-dir', str(artifacts), '--manifest', str(manifest), '--', *command]

    def capture(manifest, name):
        run(name, deno + [str(ROOT / 'scripts/ci/aiken-contract-migration/capture-migration-population.ts'), str(runtime),
                         str(manifest), str(artifacts / (name + '.json'))])

    def balances(manifest, snapshot, phase, generation):
        run('balances-' + phase, ['python3', str(ROOT / 'scripts/ci/aiken-contract-migration/verify-migration-traffic-balances.py'),
            '--manifest', str(manifest), '--snapshot', str(artifacts / (snapshot + '.json')),
            '--wallet-population', str(runtime / 'wallet-population.json'), '--phase', phase,
            '--generation', str(generation), '--genesis-sha256', genesis_sha, '--cosmos-channels', *channels])

    def installed(generation):
        return source if generation == 1 else artifacts / f'manifest-v{generation}.json'

    def remeasure(transaction, report):
        run('recheck-handover-transaction', ['node', str(ROOT / 'scripts/ci/aiken-contract-migration/measure-migration-transaction.cjs'),
            str(runtime), transaction, str(report), '0', str(artifacts)])

    def ensure_active(generation):
        manifest = installed(generation)
        if 'gateway' not in children:
            history(manifest)
            gateway(manifest)
        return manifest

    try:
        for stage in selected:
            print(json.dumps({'stage': stage, 'offset': offset()}), flush=True)
            if stage == 'bootstrap':
                if (artifacts / 'hermes.toml').exists():
                    raise RuntimeError('Bootstrap requires a fresh bridge; do not recreate existing clients/routes')
                run('services', runtime_command('services', source))
                run('reference-preflight', ['python3', str(ROOT / 'scripts/ci/aiken-contract-migration/deployment-references.py'),
                    '--runtime', str(runtime), '--artifacts', str(artifacts),
                    '--output', str(run_dir / 'reference-preflight-services.json')])
                # Wait for real Yaci schema and at least block one; genesis replay
                # is performed before any later epoch nonce can be indexed.
                deadline = time.monotonic() + 600
                while time.monotonic() < deadline:
                    query = subprocess.run(compose + ['exec', '-T', 'history-db', 'psql', '-U', 'yaci',
                        '-d', 'yaci_store', '-Atc', 'SELECT count(*) FROM block WHERE number=1'],
                        capture_output=True, text=True)
                    if query.returncode == 0 and query.stdout.strip() == '1': break
                    time.sleep(2)
                else:
                    run('startup-diagnostics', compose + ['logs', '--no-color', '--tail', '400', 'history', 'history-db', 'devkit'])
                    raise RuntimeError('Yaci did not index the fresh canonical chain; inspect retained startup diagnostics')
                run('genesis-history', ['node', str(ROOT / 'scripts/ci/aiken-contract-migration/migration-genesis-history.cjs'), str(runtime),
                    *(['--check'] if (runtime / 'genesis-history-replay.json').exists() else [])])
                run('stake', ['python3', str(ROOT / 'scripts/ci/aiken-contract-migration/capture-migration-stake.py'),
                              '--runtime', str(runtime), '--project', project])
                genesis_start = datetime.datetime.fromisoformat(genesis['systemStart'].replace('Z', '+00:00'))
                bootstrap_ms = int(genesis_start.timestamp() * 1000) + _clock.BOOTSTRAP_SLOT * 1000
                if (runtime / 'fresh-deployment-required.json').exists():
                    current_tip = json.loads(run('verify-mature-history', compose + ['exec', '-T', 'devkit',
                        'cardano-cli', 'conway', 'query', 'tip', '--testnet-magic', '42']))
                    _clock.require_mature_history(genesis, current_tip)
                    run('verify-uninitialized', ['node', str(ROOT / 'scripts/ci/aiken-contract-migration/assert-uninitialized-rehearsal.cjs'),
                        str(runtime), str(artifacts)])
                else:
                    run('pool-aging', ['python3', str(ROOT / 'scripts/ci/aiken-contract-migration/advance-migration-clock.py'),
                        '--runtime', str(runtime), '--project', project, '--file-clock', '--pool-aging',
                        '--step-seconds', '86400', '--until-ms', str(bootstrap_ms)])
                history(source)
                run('manifest-v1', runtime_command('export', source))
                gateway(source, proof_ready=False)
                run('hermes-setup', ['python3', str(ROOT / 'scripts/ci/aiken-contract-migration/migration-hermes.py'), 'setup',
                    '--runtime', str(runtime), '--artifacts-dir', str(artifacts), '--clock-offset-seconds', str(offset())])
                # The original HostState was published before its pools aged.
                # Produce a real current root-bearing block before asking for
                # an eligible anchor or creating a foreign client.
                heartbeat = run('bootstrap-heartbeat', ['python3', str(ROOT / 'scripts/ci/aiken-contract-migration/migration-hermes.py'),
                    'heartbeat', '--runtime', str(runtime), '--artifacts-dir', str(artifacts),
                    '--clock-offset-seconds', str(offset())])
                verify_bootstrap_heartbeat(heartbeat)
                wait_http(True)
                run('wallet-population', deno + [str(ROOT / 'scripts/ci/aiken-contract-migration/migration-wallet.ts'), str(runtime)])
                require_certificates(devkit.MigrationRuntime(runtime, project, offset(), genesis['epochLength'],
                                                              2637, 2742, existing=True))
                run('connection', hermes(['create', 'connection', '--a-chain', 'cardano-devnet', '--b-chain', 'migration-462-1']))
                for index in range(2):
                    run('channel-' + str(index), hermes(['create', 'channel', '--a-chain', 'cardano-devnet',
                        '--a-connection', 'connection-0', '--a-port', 'transfer', '--b-port', 'transfer',
                        '--order', 'unordered', '--channel-version', 'ics20-1']))
            elif stage == 'populate':
                ensure_active(1)
                traffic('populate')
            elif stage.startswith('approve-'):
                generation = int(stage[-1])
                manifest = ensure_active(generation - 1)
                plan = artifacts / f'migration-v{generation}-populated.json'
                outbox = artifacts / f'v{generation}-outbox'
                accepted = json.loads(run('accepted-cardano-height',
                    ['node', str(ROOT / 'scripts/ci/aiken-contract-migration/verify-migration-packet.cjs')],
                    input_text=json.dumps({'manifest': str(artifacts / 'hermes-bridge-manifest.json'),
                                           'channel': 'channel-0', 'mode': 'chain-time'})).splitlines()[-1])
                with urllib.request.urlopen('http://127.0.0.1:1527/ibc/core/client/v1/client_states/' + client) as response:
                    state = json.load(response)
                if counterparty_needs_update(state, accepted['height']):
                    run('counterparty-catch-up', hermes(['update', 'client', '--host-chain', 'migration-462-1', '--client', client]))
                    with urllib.request.urlopen('http://127.0.0.1:1527/ibc/core/client/v1/client_states/' + client) as response:
                        state = json.load(response)
                    if int(state['client_state']['latest_height']['revision_height']) < int(accepted['height']):
                        raise RuntimeError('Counterparty update did not reach the accepted Cardano height')
                # Require a retained IBC root and actual historical proof access
                # before approving, including when no update was necessary.
                run('counterparty-anchor', ['node', str(ROOT / 'scripts/ci/aiken-contract-migration/capture-migration-historical-proof.cjs'),
                    str(runtime), str(manifest), client, state['client_state']['latest_height']['revision_height'],
                    'channel-0', '1', str(artifacts / f'counterparty-pre-v{generation}-proof.json')])
                with (artifacts / f'counterparty-pre-v{generation}-client-state.json').open('x') as output:
                    json.dump(state, output, indent=2)
                run('prepare', control(manifest, ['prepare', '--blueprint', str(
                    args.v2_blueprint.resolve() if generation == 2 else args.v3_blueprint.resolve()), '--out', str(plan)]))
                run('publish', control(manifest, ['publish', '--plan', str(plan), '--outbox', str(outbox), '--submit']))
                capture(manifest, f'population-before-v{generation}')
                balances(manifest, f'population-before-v{generation}', 'populated' if generation == 2 else 'settled', generation - 1)
                tip = json.loads(subprocess.check_output(compose + ['exec', '-T', 'devkit', 'cardano-cli',
                    'conway', 'query', 'tip', '--testnet-magic', '42']))
                genesis_start_ms = int(datetime.datetime.fromisoformat(genesis['systemStart'].replace('Z', '+00:00')).timestamp() * 1000)
                expiry = genesis_start_ms + tip['slot'] * 1000 + 259200000
                authority = rehearsal_governance(json.loads((artifacts / 'migration-governance.json').read_text()))
                run('authorize', control(manifest, ['authorize', '--plan', str(plan), '--signers', authority['signers'][0],
                    '--expires-at', str(expiry), '--outbox', str(outbox), '--submit']))
                observed = json.loads(run('inspect-approved', control(manifest, ['inspect'])).splitlines()[-1])
                stop_operational()
                ready = int(observed['registry']['phase']['Proposed']['ready_at']) + 120000
                run('approval-delay', ['python3', str(ROOT / 'scripts/ci/aiken-contract-migration/advance-migration-clock.py'),
                    '--runtime', str(runtime), '--project', project, '--file-clock', '--until-ms', str(ready),
                    '--step-seconds', '86400' if genesis['securityParam'] == 2160 else '300'])
            elif stage.startswith('drain-'):
                generation = int(stage[-1])
                manifest = ensure_active(generation - 1)
                traffic(stage)
                # Settlement changes the client, escrow and wallet balances.
                # Account for activation from the last pre-checkpoint snapshot.
                capture(manifest, f'population-approved-v{generation}')
            elif stage.startswith('handover-'):
                generation = int(stage[-1])
                manifest = installed(generation - 1)
                stop_operational()
                preflight_gateway_ports()
                history(manifest)
                handover = ['python3', str(ROOT / 'scripts/ci/aiken-contract-migration/rehearse-migration-handover.py'),
                    '--runtime', str(runtime), '--artifacts-dir', str(artifacts), '--manifest', str(manifest),
                    '--plan', str(artifacts / f'migration-v{generation}-populated.json'), '--generation', str(generation)]
                gateway(manifest, historical=True)
                run('historical-read-only', ['node', str(ROOT / 'scripts/ci/aiken-contract-migration/verify-historical-read-only.cjs'),
                    str(artifacts / f'cold-approved-v{generation}-read-only.json')])
                accepted = json.loads((artifacts / f'counterparty-pre-v{generation}-client-state.json').read_text())
                height = accepted['client_state']['latest_height']['revision_height']
                run('cold-history', ['node', str(ROOT / 'scripts/ci/aiken-contract-migration/capture-migration-historical-proof.cjs'),
                    str(runtime), str(manifest), client, str(height), 'channel-0', '1',
                    str(artifacts / f'cold-approved-v{generation}-proof.json')])
                stop('gateway')
                if args.exercise_rollback and generation == 2:
                    run('rollback-v2', ['python3', str(ROOT / 'scripts/ci/aiken-contract-migration/rehearse-migration-rollback.py'),
                        '--runtime', str(runtime), '--artifacts-dir', str(artifacts), '--manifest', str(manifest),
                        '--plan', str(artifacts / 'migration-v2-populated.json')])
                run('activate-' + str(generation), handover)
                stop('history')
                target = installed(generation)
                balances(target, f'population-after-v{generation}', 'drained' if generation == 2 else 'settled', generation)
                history(target)
                run('manifest-' + str(generation), runtime_command('export', target))
                run('install-' + str(generation), ['python3', str(ROOT / 'scripts/ci/aiken-contract-migration/migration-hermes.py'),
                    'install-manifest', '--runtime', str(runtime), '--artifacts-dir', str(artifacts),
                    '--clock-offset-seconds', str(offset()), '--generation', str(generation)])
                gateway(target)
            elif stage.startswith('settle-'):
                generation = int(stage[-1])
                manifest = ensure_active(generation)
                # The current HostState root can be proof-ready before the registry
                # activation is stable. Recheck its inclusion even on a resumed run.
                after = json.loads((artifacts / f'population-after-v{generation}.json').read_text())
                receipt = json.loads((artifacts / f'v{generation}-handover/result.json').read_text())
                activation_tx = handover_transactions(receipt, generation, manifest)[-1]
                if activation_tx != after['registryUtxo']['txHash']:
                    raise RuntimeError('Activation transaction differs from the installed registry output')
                report = run_dir / f'v{generation}-activation.measurement.json'
                remeasure(activation_tx, report)
                activation_block = int(json.loads(report.read_text())['inclusion']['block'])
                wait_http(ready=True, minimum_height=activation_block)
                traffic(stage)
                capture(manifest, f'population-settled-v{generation}')
                balances(manifest, f'population-settled-v{generation}', 'settled' if generation == 2 else 'settled-v3', generation)
            elif stage == 'verify-all':
                ensure_active(3)
                packet_rows, continuity = {}, []
                for phase in ['populate', 'drain-v2', 'settle-v2', 'drain-v3', 'settle-v3']:
                    for line in traffic(phase, verify=True).splitlines():
                        try: row = json.loads(line)
                        except ValueError: continue
                        if row.get('canonicalReceiptReused') is True:
                            packet_rows[row['step']] = row
                for generation in [2, 3]:
                    read = lambda path: json.loads(path.read_text())
                    bind_handover_snapshots(
                        read(artifacts / f'population-before-v{generation}.json'),
                        read(artifacts / f'population-approved-v{generation}.json'),
                        read(artifacts / f'population-after-v{generation}.json'),
                        read(installed(generation - 1)), read(installed(generation)), generation, genesis_sha)
                    run('verify-conservation', deno + [str(ROOT / 'scripts/ci/aiken-contract-migration/verify-migration-population.ts'),
                        str(artifacts / f'population-before-v{generation}.json'),
                        str(artifacts / f'population-approved-v{generation}.json'),
                        str(artifacts / f'population-after-v{generation}.json')])
                    evidence = artifacts / f'v{generation}-handover/result.json'
                    receipt = json.loads(evidence.read_text())
                    reports = []
                    for transaction in handover_transactions(receipt, generation, installed(generation)):
                        report = run_dir / f'v{generation}-{transaction}.measurement.json'
                        remeasure(transaction, report)
                        reports.append(str(report))
                    # Recompute accounting from canonically remeasured bodies,
                    # bound to this handover's approved and activated snapshots.
                    funding = json.loads(run('recheck-handover-funding', ['python3',
                        str(ROOT / 'scripts/ci/aiken-contract-migration/verify-migration-funding.py'),
                        str(artifacts / f'population-approved-v{generation}.json'),
                        str(artifacts / f'population-after-v{generation}.json'), *reports]).splitlines()[-1])
                    if funding != receipt.get('funding'):
                        raise RuntimeError('Recomputed funding differs from the handover receipt')
                    activated_tx = read(artifacts / f'population-after-v{generation}.json')['registryUtxo']['txHash']
                    activation = next(read(Path(report)) for report in reports if read(Path(report))['transaction'] == activated_tx)
                    # These are old foreign-origin obligations acknowledged on
                    # the original route after each respective activation.
                    step = 'foreign-primary-ack' if generation == 2 else 'foreign-pending-ack'
                    continuity.append(bind_counterparty_continuity(generation, packet_rows[step], activation))
                balances(installed(3), 'population-settled-v3', 'settled-v3', 3)
                run('standalone-sdk-build', ['env', 'FAKETIME_DONT_FAKE_MONOTONIC=1', 'faketime', '-f', f'{offset():+d}s', 'node',
                    str(ROOT / 'scripts/ci/aiken-contract-migration/verify-migration-sdk-build.cjs'), str(runtime), str(artifacts)])
                rollback = []
                if args.exercise_rollback:
                    for path in (artifacts / 'v2-handover').glob('rollback-*.json'):
                        item = json.loads(path.read_text())
                        if item.get('status') == 'rollback-observed' and item.get('networkReconnected') is True:
                            rollback.append({'path': str(path), 'sha256': hashlib.sha256(path.read_bytes()).hexdigest()})
                    if not rollback:
                        raise RuntimeError('Required real minority-fork rollback was not demonstrated')
                with (run_dir / 'result.json').open('x') as output:
                    json.dump({'format': 'populated-migration-rehearsal-v1', 'genesisSha256': genesis_sha,
                        'deployment': json.loads(source.read_text())['migration']['registryUnit'],
                        'stagesExecuted': selected, 'allPacketReceiptsCanonicallyRechecked': True,
                        'counterpartyContinuity': continuity, 'rollbackEvidence': rollback,
                        'scope': 'Owned two-chain rehearsal and independent accounting, not a public-network finality certificate or independent audit'},
                        output, indent=2)
        print(json.dumps({'completedStages': selected, 'evidence': str(run_dir)}))
    except Exception:
        # Public logs from this explicitly owned network only; retain the node
        # and indexer view when startup or later canonical evidence fails.
        try:
            run('startup-diagnostics', compose + ['logs', '--no-color', '--tail', '400', 'devkit', 'history', 'nonce', *MITHRIL])
        except Exception:
            pass
        raise
    finally:
        for name in list(children): stop(name)
        for log in opened_logs: log.close()


if __name__ == '__main__':
    main()
