#!/usr/bin/env python3
"""Execute and independently account for one approved populated devnet handover.

Activation can be retried from the authenticated registry after interruption.
This calls production transaction builders and the real node. It never approves
code, changes a clock, starts packet workers or infers completion from a journal.
Gateway must be quiescent; install/export the verified manifest before settlement.
"""
import argparse
import datetime
import time
import json
from pathlib import Path
import subprocess
import uuid

ROOT = Path(__file__).resolve().parents[3]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--runtime', type=Path, required=True)
    parser.add_argument('--artifacts-dir', type=Path, required=True)
    parser.add_argument('--manifest', type=Path, required=True)
    parser.add_argument('--plan', type=Path, required=True)
    parser.add_argument('--generation', type=int, choices=[2, 3], required=True)
    args = parser.parse_args()
    runtime, artifacts, manifest, plan = [p.resolve() for p in
                                         [args.runtime, args.artifacts_dir, args.manifest, args.plan]]
    for path in [runtime, artifacts, manifest, plan]:
        if not path.is_relative_to(ROOT / '.deployment-smoke') or not path.exists():
            parser.error('Explicit existing disposable artifacts are required')
    result = json.loads((runtime / 'result.json').read_text())
    if result['networkRuntime'] != str(runtime):
        parser.error('Deployment result belongs to another runtime')
    source = json.loads(manifest.read_text())
    if int(source['migration']['generation']) != args.generation - 1:
        parser.error('Source manifest is not the preceding generation')
    prefix = f'v{args.generation}'
    evidence = artifacts / f'{prefix}-handover'
    evidence.mkdir(exist_ok=True)
    control = ['python3', str(ROOT / 'scripts/ci/aiken-contract-migration/migration-control.py'), '--runtime', str(runtime),
               '--artifacts-dir', str(artifacts), '--manifest', str(manifest), '--executor', 'migration', '--']
    deno = ['deno', 'run', '-A', '--config', str(ROOT / 'cardano/offchain/deno.json'),
            '--import-map', str(artifacts / 'import-map.json')]

    def run(name, command):
        log = evidence / f'{name}-{uuid.uuid4().hex}.log'
        print(json.dumps({'step': name, 'log': str(log)}), flush=True)
        started = time.monotonic()
        started_at = datetime.datetime.now(datetime.timezone.utc).isoformat()
        with log.open('x') as output:
            completed = subprocess.run(command, cwd=ROOT, stdout=output, stderr=subprocess.STDOUT)
        log.with_suffix('.timing.json').write_text(json.dumps({
            'step': name, 'startedAt': started_at,
            'finishedAt': datetime.datetime.now(datetime.timezone.utc).isoformat(),
            'elapsedSeconds': time.monotonic() - started, 'exitCode': completed.returncode,
            'confirmationPolicy': 'provider inclusion plus canonical output adoption; no stability-depth guarantee',
        }, indent=2) + '\n')
        if completed.returncode:
            raise RuntimeError(f'{name} failed; retain journals and inspect canonical state and {log}')
        return log.read_text()

    def inspect():
        text = run('inspect', control + ['inspect'])
        return json.loads(text.splitlines()[-1])['registry']

    def capture(selected_manifest, output):
        return run('capture', deno + [str(ROOT / 'scripts/ci/aiken-contract-migration/capture-migration-population.ts'),
                                     str(runtime), str(selected_manifest), str(output)])

    registry = inspect()
    if registry['token']['policy_id'] + registry['token']['name'] != source['migration']['registryUnit']:
        raise RuntimeError('Observed registry belongs to another bridge')
    generation = int(registry['current']['generation'])
    phase = registry['phase']
    outbox = artifacts / f'{prefix}-outbox'
    options = ['--plan', str(plan), '--outbox', str(outbox), '--submit']
    if generation == args.generation - 1 and isinstance(phase, dict) and 'Proposed' in phase:
        run('activate', control + ['activate', *options])
    elif not (generation == args.generation and phase == 'Ready'):
        raise RuntimeError('Activation requires the approved source or already activated target')
    target = artifacts / f'manifest-{prefix}.json'
    if target.exists():
        raise RuntimeError('Verified target manifest already exists; retain it and reconcile later evidence explicitly')
    run('verify', control + ['verify', '--plan', str(plan), '--out', str(target)])
    after = artifacts / f'population-after-{prefix}.json'
    capture(target, after)
    run('conservation', deno + [str(ROOT / 'scripts/ci/aiken-contract-migration/verify-migration-population.ts'),
                               str(artifacts / f'population-before-{prefix}.json'),
                               str(artifacts / f'population-approved-{prefix}.json'), str(after)])
    # Walk the canonical registry spends backwards. An earlier run may
    # have submitted a checkpoint without recording its confirmation.
    approved = json.loads((artifacts / f'population-approved-{prefix}.json').read_text())['registryUtxo']
    cursor = json.loads(after.read_text())['registryUtxo']
    transactions = []
    reports = []
    while (cursor['txHash'], cursor['outputIndex']) != (approved['txHash'], approved['outputIndex']):
        transaction = cursor['txHash']
        if transaction in transactions:
            raise RuntimeError('Repeated registry transaction')
        transactions.append(transaction)
        report = evidence / f'{transaction}.measurement.json'
        # A previous measurement is not canonical progress evidence. Recheck
        # current inclusion into a new file, preserving every older observation.
        if report.exists():
            report = evidence / f'{transaction}.{uuid.uuid4().hex}.measurement.json'
        run('measure', ['node', str(ROOT / 'scripts/ci/aiken-contract-migration/measure-migration-transaction.cjs'),
                        str(runtime), transaction, str(report), '0', str(artifacts)])
        measurement = json.loads(report.read_text())
        executions = measurement['executions']
        if len(executions) != 1 or executions[0]['tag'] != 0:
            raise RuntimeError('Expected exactly one registry spend')
        cursor = measurement['inputs'][int(executions[0]['index'])]
        reports.append(str(report))
    transactions.reverse()
    reports.reverse()
    funding = run('funding', ['python3', str(ROOT / 'scripts/ci/aiken-contract-migration/verify-migration-funding.py'),
                              str(artifacts / f'population-approved-{prefix}.json'), str(after), *reports])
    measurements = [json.loads(Path(path).read_text()) for path in reports]
    slots = [int(m['inclusion']['slot']) for m in measurements]
    blocks = [int(m['inclusion']['block']) for m in measurements]
    genesis = json.loads((runtime / 'runtime/genesis-shelley.json').read_text())
    timing = {
        'custodyTransactions': len(transactions),
        'firstInclusionSlot': min(slots), 'activationInclusionSlot': max(slots),
        'canonicalUnavailableSlotSeconds': (max(slots) - min(slots)) * genesis['slotLength'],
        'canonicalBlockSpan': max(blocks) - min(blocks),
        'confirmationPolicy': 'provider inclusion plus canonical output adoption; no stability-depth guarantee',
        'commandTimings': [json.loads(path.read_text()) for path in sorted(evidence.glob('*.timing.json'))],
        'scope': 'Registry checkpoints through activation. Approval delay and Gateway restarts are excluded.',
    }
    receipt = {'format': 'populated-migration-handover-v1', 'generation': args.generation,
               'manifest': str(target), 'transactions': transactions,
               'funding': json.loads(funding.splitlines()[-1]), 'timing': timing,
               'scope': 'Canonical local custody and conservation; post-activation packet settlement is separate'}
    with (evidence / 'result.json').open('x') as output:
        json.dump(receipt, output, indent=2)
    print(json.dumps(receipt))


if __name__ == '__main__':
    main()
