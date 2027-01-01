import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const groups = ['common', 'hermes', 'validators', 'fuzz', 'offchain', 'migration', 'funds'];
const sha = /^[0-9a-f]{40}$/;
const succeeded = item => item?.status === 'completed' && item.conclusion === 'success';
const finished = item => item.status === 'completed' && ['success', 'skipped'].includes(item.conclusion);
const positive = value => Number.isSafeInteger(value) && value > 0;

function single(items) {
  if (items.length !== 1) throw new Error('missing or ambiguous evidence');
  return items[0];
}

// The push SHA changes on rebase. The PR head alone also omits changes from
// the base branch. Compare the actual PR merge tree and both of its parents.
export async function reusableChecks(options) {
  try {
    return await verifiedGroups(options);
  } catch (error) {
    console.log(`Running all checks because PR evidence could not be verified: ${error.message}`);
    return [];
  }
}

async function verifiedGroups({ eventName, event, workflow, api, summaryPath, repo = process.cwd() }) {
  if (workflow !== '.github/workflows/ci.yml' || eventName !== 'push' ||
      event.ref !== 'refs/heads/main' || event.forced !== false || event.created || event.deleted ||
      !sha.test(event.before) || !sha.test(event.after)) return [];

  const { before, after } = event;
  const repository = event.repository.full_name;
  if (!repository || before === after) return [];
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  if (git('rev-parse', 'HEAD') !== after) throw new Error('checkout differs from the push');
  git('merge-base', '--is-ancestor', before, after);

  const pr = single((await api(`commits/${after}/pulls`, { per_page: '100' })).flat());
  if (!positive(pr.number) || pr.state !== 'closed' || !pr.merged_at || pr.merge_commit_sha !== after ||
      pr.base.ref !== 'main' || pr.base.repo.full_name !== repository ||
      pr.head.repo?.full_name !== repository || !sha.test(pr.head.sha)) {
    throw new Error('push is not a single merged PR from this repository');
  }

  // The runs API often omits pull_requests after a branch is deleted.
  // The PR number and tested commit are recorded by the workflow itself.
  const runs = await api('actions/workflows/ci.yml/runs', {
    event: 'pull_request', head_sha: pr.head.sha, per_page: '100',
  });
  const run = single(runs.flatMap(page => page.workflow_runs));
  const mergedAt = Date.parse(pr.merged_at);
  if (!runs.every(page => page.total_count === 1) || !positive(run.id) ||
      run.run_attempt !== 1 || !succeeded(run) ||
      run.path !== workflow || run.event !== 'pull_request' || run.head_sha !== pr.head.sha ||
      run.head_repository?.full_name !== repository || run.repository?.full_name !== repository ||
      !(Date.parse(run.updated_at) < mergedAt)) {
    throw new Error('no unambiguous successful PR run completed before merge');
  }

  const pages = await api(`actions/runs/${run.id}/jobs`, { filter: 'latest', per_page: '100' });
  const jobs = pages.flatMap(page => page.jobs);
  if (!pages.every(page => page.total_count === jobs.length) ||
      new Set(jobs.map(job => job.id)).size !== jobs.length ||
      !jobs.every(job => positive(job.id) && job.run_attempt === 1 && job.run_id === run.id &&
        job.head_sha === run.head_sha && finished(job) && Date.parse(job.completed_at) < mergedAt)) {
    throw new Error('incomplete PR job results');
  }

  const record = single(jobs.filter(job => job.name === 'Record tested tree'));
  if (!succeeded(record) || !record.steps.every(finished)) throw new Error('incomplete test record');
  const marker = single(record.steps.filter(step => step.name.startsWith('Tested PR ')));
  const prefix = `Tested PR ${pr.number} at `;
  const merge = marker.name.slice(prefix.length);
  if (!succeeded(marker) || !marker.name.startsWith(prefix) || !sha.test(merge)) {
    throw new Error('invalid PR number or merge SHA');
  }
  const commit = single(await api(`git/commits/${merge}`, {}));
  if (commit.sha !== merge || commit.parents.length !== 2 ||
      commit.parents[0].sha !== before || commit.parents[1].sha !== pr.head.sha ||
      commit.tree.sha !== git('rev-parse', 'HEAD^{tree}')) throw new Error('tested tree or parents differ');

  const reused = groups.filter(group =>
    succeeded(single(record.steps.filter(step => step.name === `Passed ${group}`))));
  console.log(`PR #${pr.number}, run ${run.id}, tree ${commit.tree.sha} passed: ${reused.join(', ')}`);
  if (summaryPath && reused.length) {
    const url = `https://github.com/${repository}/actions/runs/${run.id}`;
    appendFileSync(summaryPath, `Reused ${reused.join(', ')} from [PR #${pr.number} CI](${url}) ` +
      `for the same Git tree \`${commit.tree.sha}\`.\n`);
  }
  return reused;
}
