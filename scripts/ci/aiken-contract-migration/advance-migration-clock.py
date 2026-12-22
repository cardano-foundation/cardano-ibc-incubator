#!/usr/bin/env python3
"""Advance only the disposable Cardano/Cosmos producer clocks in bounded steps.

Run with Gateway/Hermes stopped, then restart them using the recorded new offset.
The on-chain approval delay and all counterparty verification rules stay intact.
"""
import argparse
import datetime
from fractions import Fraction
import fcntl
import importlib.util
import json
import os
import math
from pathlib import Path
import re
import subprocess
import time

ROOT = Path(__file__).resolve().parents[3]
_clock_spec = importlib.util.spec_from_file_location('migration_clock_profile', Path(__file__).with_name('migration-clock-profile.py'))
_clock = importlib.util.module_from_spec(_clock_spec)
_clock_spec.loader.exec_module(_clock)


def history_query(points):
    # Retained clock entries must all be on one uninterrupted chain before
    # using the indexed headers to compute nonces or prove a transition.
    rows = []
    for point in points:
        if not re.fullmatch('[0-9a-f]{64}', point['hash']):
            raise ValueError('Malformed producer block hash')
        rows.append(f"({int(point['block'])},{int(point['slot'])},'{point['hash']}')")
    height = int(points[-1]['block'])
    epoch = int(points[-1]['epoch'])
    return f"""WITH points(number, slot, hash) AS (VALUES {','.join(rows)}),
        headers AS (SELECT number, hash, prev_hash, lag(hash) OVER (ORDER BY number) AS parent
                    FROM block WHERE number BETWEEN 0 AND {height})
        SELECT 'missing producer tip ' || p.number FROM points p
        LEFT JOIN block b USING(number, slot, hash) WHERE b.hash IS NULL
        UNION ALL
        SELECT 'gap or duplicate in indexed heights' FROM headers
        HAVING count(*) <> {height + 1} OR count(DISTINCT number) <> {height + 1}
        UNION ALL
        SELECT 'broken ancestry at ' || number FROM headers WHERE number > 0 AND prev_hash IS DISTINCT FROM parent
        UNION ALL
        SELECT 'missing or conflicting nonce for epoch ' || e.epoch FROM generate_series(0, {epoch}) e(epoch)
        LEFT JOIN epoch_nonce n ON n.epoch=e.epoch
        LEFT JOIN block b ON b.number=n.block AND b.slot=n.slot AND b.epoch=n.epoch
        GROUP BY e.epoch HAVING count(b.number) <> 1"""


def clock_step(remaining, maximum, slot, epoch_length):
    """Keep the first block of each epoch close to its predecessor."""
    step = min(remaining, maximum, epoch_length - 30)
    # Yaci Store 2.0.7 ignores rollbacks farther than 2,160 slots. A fork
    # right after a day-long jump can leave its epoch nonce on the losing
    # block. Land near the boundary first, then cross it with room for
    # ordinary block production and indexer lag. This fixture uses 1s slots.
    distance = epoch_length - slot % epoch_length
    if step <= 1200 or step + 1200 < distance:
        return step
    if distance > 1200:
        return min(step, distance - 900)
    return min(step, distance + 240)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--runtime', type=Path, required=True)
    p.add_argument('--project', required=True)
    target = p.add_mutually_exclusive_group(required=True)
    target.add_argument('--seconds', type=int)
    target.add_argument('--until-ms', type=int, help='Stop once a canonical Cardano block reaches this POSIX millisecond timestamp')
    p.add_argument('--step-seconds', type=int, default=300,
                   help='Maximum jump between actual blocks, up to 300 seconds on the default fixture or 86400 on k=2160/f=0.05')
    p.add_argument('--resume', action='store_true', help='Reconcile a pending step before advancing the additional --seconds')
    p.add_argument('--file-clock', action='store_true', help='Use the shared disposable offset file; synchronize Cosmos when finished')
    p.add_argument('--pool-aging', action='store_true', help='Before IBC bootstrap only: age the explicitly selected k=2160 fixture through real canonical blocks')
    args = p.parse_args()
    runtime = args.runtime.resolve()
    if args.pool_aging and (runtime / 'fresh-deployment-required.json').exists():
        p.error('A restored mature network must not repeat pool aging. Check its canonical maturity before creating the fresh bridge.')
    if not runtime.is_relative_to(ROOT/'.deployment-smoke') or not args.project.startswith('cardano-deployment-test-'):
        p.error('Only an explicit disposable deployment-test runtime is supported')
    with (runtime/'clock.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        advance_clock(args, runtime, p)


def advance_clock(args, runtime, p):
    max_advance = _clock.BOOTSTRAP_SLOT if args.pool_aging else 172800
    if args.pool_aging and not args.file_clock:
        p.error('--pool-aging requires the shared --file-clock')
    if args.seconds is not None and (not 0 <= args.seconds <= max_advance or (args.seconds == 0 and not args.resume)):
        p.error('Advance exceeds the selected fixture bound; zero is only valid with --resume')
    if args.until_ms is not None and (args.until_ms <= 0 or args.until_ms > int(time.time()*1000)):
        p.error('A disposable clock target must be positive and no later than actual host time')
    file = runtime/'compose.json'
    config = json.loads(file.read_text())
    genesis = json.loads((runtime/'runtime/genesis-shelley.json').read_text())
    if genesis['networkMagic'] != 42: p.error('Only the owned magic-42 devnet is supported')
    aging_profile = (genesis['securityParam'] == 2160 and genesis['epochLength'] == 432000 and
                     genesis['slotLength'] == 1 and Fraction(str(genesis['activeSlotsCoeff'])) == Fraction(1, 20))
    max_step = 86400 if aging_profile else 300
    if not 1 <= args.step_seconds <= max_step: p.error(f'Step must be between one and {max_step} seconds')
    if args.pool_aging and not aging_profile:
        p.error('Pool aging requires the fresh k=2160, f=0.05, one-second-slot, five-day-epoch fixture')
    if args.pool_aging and any(runtime.glob('hermes*.toml')):
        p.error('Pool aging must finish before creating IBC clients or routes')
    def atomic(path, value):
        temporary = path.with_name(path.name+'.pending-write')
        with temporary.open('w') as output:
            output.write(value)
            output.flush()
            os.fsync(output.fileno())
        temporary.replace(path)
    state_file = runtime/'clock-state.json'
    pending_file = runtime/'clock-pending.json'
    if pending_file.exists() and not args.resume:
        p.error('A prior clock step is unresolved. Inspect clock-pending.json, actual producer settings and canonical history before advancing again')
    state = json.loads(state_file.read_text()) if state_file.exists() else {'offset':json.loads((runtime/'result.json').read_text())['clockOffsetSeconds'],'steps':[]}
    compose = ['docker','compose','-p',args.project,'-f',str(file)]
    actual_genesis = subprocess.check_output(compose + ['exec', '-T', 'devkit', 'cat',
        '/clusters/nodes/default/node/genesis/shelley-genesis.json'])
    if actual_genesis != (runtime/'runtime/genesis-shelley.json').read_bytes():
        p.error('Actual producer genesis differs from the selected runtime')
    if args.pool_aging:
        subprocess.run(['node', str(ROOT/'scripts/ci/aiken-contract-migration/assert-uninitialized-rehearsal.cjs'), str(runtime)], check=True)
    nodes = ['devkit','producer-2','producer-3','producer-4','producer-5']
    if any(node not in config['services'] for node in nodes): p.error('Five forging pools are required')
    if state['offset'] + (args.seconds or 0) > 0: p.error('Do not advance beyond the real host clock')
    def tip(node='devkit'):
        return json.loads(subprocess.check_output(compose+['exec','-T',node,'cardano-cli','conway','query','tip','--testnet-magic','42'],text=True))
    def wait(description, predicate):
        end = time.monotonic()+180
        last = None
        while time.monotonic() < end:
            try:
                result = predicate()
                if result: return result
            except Exception as error: last = str(error)
            time.sleep(2)
        raise RuntimeError(f'Timed out waiting for {description}: {last}. Stop advancing and restore canonical history before resuming.')
    def synchronized_producers(minimum_slot):
        points = {node: tip(node) for node in nodes}
        agreed = points['devkit']
        if int(agreed.get('slot', -1)) < minimum_slot or not re.fullmatch('[0-9a-f]{64}', agreed.get('hash', '')):
            return None
        if any(point.get(key) != agreed[key] for point in points.values() for key in ('slot', 'block', 'hash')):
            return None
        return points

    def check_history(point):
        # A live Yaci 2.0.7 can retain two blocks for a height if it observes
        # a fork immediately after a jump longer than its rollback window.
        # Replay from its own cursor once all producers agree. Check every
        # intermediate tip before crossing epochs or returning to the Gateway.
        first = state.get('historyPending', len(state['steps']))
        if 'historyPending' in state:
            subprocess.run(compose + ['start', 'history'], check=True)
        sql = history_query([step['tip'] for step in state['steps'][first:]] + [point])
        def indexed():
            errors = subprocess.check_output(compose + ['exec', '-T', 'history-db', 'psql',
                '-U', 'yaci', '-d', 'yaci_store', '-Atc', sql], text=True).strip()
            if errors:
                raise RuntimeError(errors)
            return True
        wait('canonical history for all five producers and every epoch nonce', indexed)
        subprocess.run(['python3', str(ROOT/'scripts/ci/aiken-contract-migration/capture-migration-stake.py'),
                        '--runtime', str(runtime), '--project', args.project, '--reuse-canonical-epoch'], check=True)
        state.pop('historyPending', None)

    def finish_step(pending, more=False):
        before, advance, offset = pending['before'], pending['advance'], pending['offset']
        if 'poolAging' in pending and pending['poolAging'] != args.pool_aging:
            raise RuntimeError('Resume must use the same pool-aging mode as the retained clock intent')
        if offset != state['offset']+advance or not 1 <= advance <= max_step:
            raise RuntimeError('Pending step does not extend the recorded bounded clock; inspect it manually')
        producers = wait('all five producers at the same tip in the advanced window',
                         lambda: synchronized_producers(before['slot'] + max(1, advance - 20)))
        after = producers['devkit']
        if pending.get('stopHistory'):
            state.setdefault('historyPending', len(state['steps']))
        # Keep the indexer stopped across consecutive long jumps within
        # one epoch. It must catch up before we record the next stake snapshot.
        defer = (more and args.pool_aging and 'historyPending' in state and
                 after['epoch'] == before['epoch'] and after['slotsToEpochEnd'] > 1200)
        if not defer:
            check_history(after)
        state['offset'] = offset
        state['steps'].append({'advance':advance,'tip':after,'producers':producers})
        atomic(state_file, json.dumps(state,indent=2)+'\n')
        pending_file.unlink()
        return after
    if pending_file.exists():
        pending = json.loads(pending_file.read_text())
        if pending.get('fileClock'):
            if (runtime/'runtime/migration-clock.rc').read_text().strip() != f"{pending['offset']:+d}s":
                raise RuntimeError('Shared producer clock does not match the pending intent')
        elif int(config['services']['cosmos']['environment']['MIGRATION_REHEARSAL_CLOCK_OFFSET_SECONDS']) < pending['offset']:
            raise RuntimeError('Producer configuration does not match pending advancement')
        point = finish_step(pending)
        print(json.dumps({'resumedOffset':state['offset'],'canonicalTip':point}),flush=True)
    clock_file = runtime/'runtime/migration-clock.rc'
    file_clock = all(config['services'][n]['environment'].get('DEVKIT_CLOCK_FILE') == '/runtime/migration-clock.rc' for n in nodes)
    if not file_clock:
        p.error('Expected the shared Yaci rehearsal clock configured before deployment')
    genesis_ms = int(datetime.datetime.fromisoformat(genesis['systemStart'].replace('Z','+00:00')).timestamp()*1000)
    slot_ms = int(genesis['slotLength']*1000)
    if slot_ms <= 0: p.error('Invalid genesis slot length')
    def until_remaining(point):
        return max(0, math.ceil((args.until_ms - genesis_ms - point['slot']*slot_ms)/1000))
    remaining = args.seconds if args.until_ms is None else until_remaining(tip())
    if remaining > max_advance: p.error('Clock target exceeds the selected fixture advance bound')
    advanced = 0
    initial = wait('all five producers synchronized before clock advancement',
                   lambda: synchronized_producers(tip()['slot']-30))
    check_history(initial['devkit'])
    atomic(state_file, json.dumps(state,indent=2)+'\n')
    while remaining:
        before = tip()
        if args.until_ms is not None:
            remaining = until_remaining(before)
            if remaining == 0: break
        # Large jumps can leave the local chain outside the node's forecast or
        # caught-up window. Require an accepted block after each bounded jump;
        # never change consensus/genesis settings to make a jump succeed.
        advance = clock_step(remaining, args.step_seconds, int(before['slot']), int(genesis['epochLength']))
        offset = state['offset']+advance
        advanced += advance
        if advanced > max_advance or offset > 0:
            raise RuntimeError('Clock advancement exceeds the selected fixture or host-time bound')
        # An interrupted step may have advanced Cosmos before Cardano. Catch
        # Cardano up without regressing already committed Cosmos timestamps.
        cosmos_offset = max(offset, int(config['services']['cosmos']['environment']['MIGRATION_REHEARSAL_CLOCK_OFFSET_SECONDS']))
        # Persist intent before restarting. A failed step may be resumed only by
        # inspecting these actual producer settings and the canonical tip.
        pending = {'offset':offset,'before':before,'advance':advance,'fileClock':file_clock,'poolAging':args.pool_aging}
        pending['stopHistory'] = advance > 1200 and 'historyPending' not in state
        atomic(pending_file, json.dumps(pending)+'\n')
        if pending['stopHistory']:
            subprocess.run(compose + ['stop', 'history'], check=True)
        if file_clock:
            atomic(clock_file, f'{offset:+d}s\n')
        else:
            config['services']['cosmos']['environment']['MIGRATION_REHEARSAL_CLOCK_OFFSET_SECONDS'] = str(cosmos_offset)
            atomic(file, json.dumps(config,indent=2)+'\n')
            subprocess.run(compose+['up','-d',*nodes,'cosmos'],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        after = finish_step(pending, more=remaining > advance + 180)
        remaining = remaining - advance if args.until_ms is None else until_remaining(after)
        print(json.dumps({'offset':offset,'epoch':after['epoch'],'height':after['block'],'remainingSeconds':remaining}),flush=True)
    if 'historyPending' in state:
        check_history(state['steps'][-1]['tip'])
        atomic(state_file, json.dumps(state,indent=2)+'\n')
    if file_clock:
        cosmos_offset = max(state['offset'], int(config['services']['cosmos']['environment']['MIGRATION_REHEARSAL_CLOCK_OFFSET_SECONDS']))
        config['services']['cosmos']['environment']['MIGRATION_REHEARSAL_CLOCK_OFFSET_SECONDS'] = str(cosmos_offset)
        atomic(file, json.dumps(config,indent=2)+'\n')
        subprocess.run(compose+['up','-d','cosmos'],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)

if __name__ == '__main__': main()
