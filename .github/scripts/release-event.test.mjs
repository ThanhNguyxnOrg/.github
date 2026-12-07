import test from 'node:test';
import assert from 'node:assert/strict';
import { RELEASE_BRANCH, runReleaseController } from './release-controller.mjs';
import { releaseEventRepository } from './release-event.mjs';

const repo = { full_name: 'ThanhNguyxnOrg/MobiTether', default_branch: 'main' };
const prepareSha = 'a'.repeat(40);
const mergeSha = 'b'.repeat(40);
const pr = {
  merged: true,
  merged_at: '2026-12-05T00:00:00Z',
  merge_commit_sha: mergeSha,
  head: { ref: RELEASE_BRANCH, repo, sha: prepareSha },
  base: { ref: 'main', repo }
};
const run = {
  event: 'push', conclusion: 'success', repository: repo, head_repository: repo,
  head_branch: 'main', head_sha: mergeSha, name: 'CI'
};
const workflowEvent = overrides => ({ action: 'completed', repository: repo, workflow_run: { ...run, ...overrides } });
const notCalled = () => assert.fail('Unexpected API lookup');

test('a merged release PR wakes only its configured repository', async () => {
  const target = await releaseEventRepository('pull_request', { action: 'closed', repository: repo, pull_request: pr }, notCalled);
  assert.equal(target, 'MobiTether');
  const calls = [];
  await runReleaseController(target.toLowerCase(), name => calls.push(['reconcile', name]), name => calls.push(['publish', name]));
  assert.deepEqual(calls, [['reconcile', 'MobiTether'], ['publish', 'MobiTether']]);
  await assert.rejects(runReleaseController('other/repository', notCalled, notCalled), /Unknown release repository/);
  for (const pull_request of [
    { ...pr, merged: false },
    { ...pr, head: { ...pr.head, ref: 'feature' } },
    { ...pr, base: { ...pr.base, ref: 'staging' } }
  ]) {
    assert.equal(await releaseEventRepository('pull_request', { action: 'closed', repository: repo, pull_request }, notCalled), '');
  }
});

test('successful CI for the approved head or merge SHA can wake reconciliation again after a deferral', async () => {
  assert.equal(await releaseEventRepository('workflow_run', workflowEvent({ conclusion: 'failure' }), notCalled), '');
  for (const [head_sha, head_branch, event] of [
    [mergeSha, 'main', 'push'],
    [mergeSha, 'main', 'workflow_dispatch'],
    [prepareSha, RELEASE_BRANCH, 'pull_request']
  ]) {
    const notification = workflowEvent({ head_sha, head_branch, event });
    const associations = async path => {
      assert.equal(path, '/repos/' + repo.full_name + '/commits/' + head_sha + '/pulls');
      return [pr];
    };
    assert.equal(await releaseEventRepository('workflow_run', notification, associations), 'MobiTether');
    assert.equal(await releaseEventRepository('workflow_run', notification, async () => [{ ...pr, merged_at: null }]), '');
    assert.equal(await releaseEventRepository('workflow_run', notification, async () => []), '');
  }
});

test('only successful configured builds of a version tag wake publication', async () => {
  const tag = 'v0.1.0';
  const releaseRun = { event: 'create', name: 'Release Binaries & Desktop Installers', head_branch: tag, head_sha: prepareSha };
  const request = async path => {
    assert.equal(path, '/repos/' + repo.full_name + '/git/matching-refs/tags/v');
    return [{ ref: 'refs/tags/' + tag, object: { type: 'commit', sha: prepareSha } }];
  };
  for (const event of ['create', 'push', 'workflow_dispatch']) {
    assert.equal(await releaseEventRepository('workflow_run', workflowEvent({ ...releaseRun, event }), request), 'MobiTether');
  }
  assert.equal(await releaseEventRepository('workflow_run', workflowEvent({ ...releaseRun, head_sha: mergeSha }), request), '');
  for (const overrides of [
    { conclusion: 'failure' }, { conclusion: 'cancelled' },
    { name: 'Unrelated workflow' },
    { head_branch: 'not-a-version' },
    { head_repository: { full_name: 'Someone/MobiTether' } }
  ]) {
    assert.equal(await releaseEventRepository('workflow_run', workflowEvent({ ...releaseRun, ...overrides }), notCalled), '');
  }
});

test('successful base-branch CI after a normal merged PR wakes reconciliation to prepare a release PR', async () => {
  const featurePr = {
    merged: true,
    merged_at: '2026-12-07T12:45:05Z',
    merge_commit_sha: mergeSha,
    head: { ref: 'feat/new-tooling', repo, sha: prepareSha },
    base: { ref: 'main', repo }
  };
  const baseRun = workflowEvent({ head_sha: mergeSha, head_branch: 'main', event: 'push' });
  assert.equal(await releaseEventRepository('workflow_run', baseRun, async () => [featurePr]), 'MobiTether');
  assert.equal(
    await releaseEventRepository('workflow_run', baseRun, async () => [{ ...featurePr, base: { ref: 'staging', repo } }]),
    ''
  );
  assert.equal(
    await releaseEventRepository('workflow_run', workflowEvent({ head_sha: prepareSha, head_branch: RELEASE_BRANCH, event: 'pull_request' }), async () => [featurePr]),
    ''
  );
});

