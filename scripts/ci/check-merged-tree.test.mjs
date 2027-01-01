import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { reusableChecks } from './check-merged-tree.mjs';

const repo = mkdtempSync(join(tmpdir(), 'merged-tree-'));
after(() => rmSync(repo, { recursive: true, force: true }));
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
git('init', '-q');
git('config', 'user.email', 'ci@example.com');
git('config', 'user.name', 'CI');
git('commit', '--allow-empty', '-qm', 'test: create base');
const base = git('rev-parse', 'HEAD');
writeFileSync(join(repo, 'source'), 'merged');
git('add', 'source');
git('commit', '-qm', 'test: rebase change');
const pushed = git('rev-parse', 'HEAD');
const tree = git('rev-parse', 'HEAD^{tree}');
const head = 'b'.repeat(40);
const merge = 'c'.repeat(40);
const groups = ['common', 'hermes', 'validators', 'fuzz', 'offchain', 'migration', 'funds'];
const workflow = '.github/workflows/ci.yml';

function fixture() {
  const repository = { full_name: 'org/project' };
  const event = { before: base, after: pushed, ref: 'refs/heads/main', forced: false, repository };
  const pr = {
    number: 27, state: 'closed', merged_at: '2026-01-01T01:00:00Z', merge_commit_sha: pushed,
    base: { repo: repository, ref: 'main' }, head: { sha: head, repo: repository },
  };
  const done = { status: 'completed', conclusion: 'success' };
  const run = {
    ...done, id: 42, event: 'pull_request', path: workflow, run_attempt: 1,
    head_sha: head, repository, head_repository: repository, pull_requests: [],
    updated_at: '2026-01-01T00:55:00Z',
  };
  const job = { ...done, id: 1, head_sha: head, run_attempt: 1, run_id: 42, completed_at: run.updated_at };
  const record = {
    ...job, id: 2, name: 'Record tested tree',
    steps: [
      { ...done, name: `Tested PR 27 at ${merge}` },
      ...groups.map(group => ({ ...done, name: `Passed ${group}` })),
    ],
  };
  const commit = { sha: merge, parents: [{ sha: base }, { sha: head }], tree: { sha: tree } };
  const pulls = [pr];
  const runs = { total_count: 1, workflow_runs: [run] };
  const pages = [{ total_count: 2, jobs: [job] }, { total_count: 2, jobs: [record] }];
  const responses = {
    [`commits/${pushed}/pulls`]: [pulls],
    'actions/workflows/ci.yml/runs': [runs],
    'actions/runs/42/jobs': pages,
    [`git/commits/${merge}`]: [commit],
  };
  const options = { repo, workflow, eventName: 'push', event, api: async path => responses[path] };
  return { options, event, pr, pulls, runs, run, pages, job, record, commit };
}

test('a rebase can reuse the verified PR merge tree across paginated jobs', async () => {
  const { options, record, job } = fixture();
  assert.deepEqual(await reusableChecks(options), groups);
  options.summaryPath = join(repo, 'summary');
  job.conclusion = 'skipped';
  record.steps.find(step => step.name === 'Passed hermes').conclusion = 'skipped';
  assert.deepEqual(await reusableChecks(options), groups.filter(group => group !== 'hermes'));
  const summary = readFileSync(options.summaryPath, 'utf8');
  assert.equal(summary,
    'Reused common, validators, fuzz, offchain, migration, funds from ' +
    '[PR #27 CI](https://github.com/org/project/actions/runs/42) ' +
    `for the same Git tree \`${tree}\`.\n`);
});

test('only regular main pushes in CI look for prior runs', async () => {
  const { options } = fixture();
  let requests = 0;
  options.api = () => { requests++; };
  for (const patch of [
    { workflow: '.github/workflows/publish.yaml' }, { workflow: '.github/workflows/npm-packages.yml' },
    { eventName: 'workflow_dispatch' }, { eventName: 'pull_request' },
    ...[{ forced: true }, { created: true }, { deleted: true }, { ref: 'refs/heads/dev' }]
      .map(event => ({ event: { ...options.event, ...event } })),
  ]) {
    assert.deepEqual(await reusableChecks({ ...options, ...patch }), []);
  }
  assert.equal(requests, 0);
});

test('uncertain or incomplete evidence keeps every check enabled', async () => {
  for (const change of [
    f => { f.options.api = () => { throw new Error('unavailable'); }; },
    f => { f.event.after = head; },
    f => f.pulls.pop(),
    f => f.pulls.push(f.pr),
    f => { f.pr.head.repo = { full_name: 'fork/project' }; },
    f => { f.pr.merge_commit_sha = head; },
    f => { f.pr.merged_at = null; },
    f => { f.run.updated_at = f.pr.merged_at; },
    f => { f.run.status = 'in_progress'; },
    f => { f.run.conclusion = 'failure'; },
    f => { f.run.head_sha = pushed; },
    f => { f.run.path = '.github/workflows/other.yml'; },
    f => { f.run.run_attempt = 2; },
    f => f.runs.workflow_runs.push(f.run),
    f => f.pages.shift(),
    f => { f.job.id = f.record.id; },
    f => { f.job.run_id = 13; },
    f => { f.job.conclusion = 'cancelled'; },
    f => { f.job.completed_at = '2026-01-01T01:01:00Z'; },
    f => { f.record.conclusion = 'skipped'; },
    f => { f.record.steps[0].name = `Tested PR 28 at ${merge}`; },
    f => f.record.steps.pop(),
    f => f.record.steps.push(f.record.steps[1]),
    f => { f.record.steps[2].conclusion = 'failure'; },
    f => { f.commit.parents[0].sha = head; },
    f => { f.commit.parents[1].sha = base; },
    f => { f.commit.tree.sha = head; },
  ]) {
    const f = fixture();
    change(f);
    assert.deepEqual(await reusableChecks(f.options), [], String(change));
  }
});

test('the push detector schedules every missing suite independently', () => {
  const source = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const script = source.slice(source.indexOf('          set_outputs()'), source.indexOf('          pr_merge_base='))
    .replaceAll('${{ github.event_name }}', 'push');
  for (const group of groups) assert.ok(source.includes(`- name: Passed ${group}\n`));
  for (const reused of [[], groups, ['validators', 'offchain'], ['fuzz', 'migration', 'funds']]) {
    const output = join(repo, 'outputs');
    writeFileSync(output, '');
    execFileSync('bash', ['-e', '-c', script], {
      env: { ...process.env, REUSED: reused.join(','), GITHUB_OUTPUT: output },
    });
    const flags = Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').map(line => line.split('=')));
    for (const [suite, flag] of Object.entries({
      validators: 'aiken', fuzz: 'aiken_fuzz', offchain: 'offchain', migration: 'migration', funds: 'funds',
    })) {
      assert.equal(flags[`${flag}_changed`], String(!reused.includes(suite)));
    }
    assert.equal(flags.aiken_files_changed, flags.aiken_fuzz_changed);
  }
});
