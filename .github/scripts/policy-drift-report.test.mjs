import assert from 'node:assert/strict';
import test from 'node:test';
import { collectPolicyDrift, renderPolicyDrift } from './policy-drift-report.mjs';

const repository = (name, branch = 'main', fields = {}) => ({
  name, default_branch: branch, owner: { login: 'ThanhNguyxnOrg' }, ...fields
});

function mockGitHub(repos, routes) {
  return async (url, { method }) => {
    assert.equal(method, 'GET');
    const { pathname, searchParams } = new URL(url);
    if (pathname === '/orgs/ThanhNguyxnOrg/repos') {
      assert.equal(searchParams.get('page'), '1');
      return Response.json(repos);
    }
    const match = routes[pathname.replace('/repos/ThanhNguyxnOrg/', '')];
    assert.ok(match !== undefined, 'Unexpected API request: ' + pathname);
    return typeof match === 'function' ? match(searchParams) : Response.json(match);
  };
}

test('reports branch and workflow drift, preserves exact check identity and deduplicates sampled commits', async () => {
  const seen = [];
  const run = { head_sha: 'sample', created_at: '2026-04-02T00:00:00Z' };
  const deleted = { head_sha: 'deleted', created_at: '2026-04-01T00:00:00Z' };
  const fetchImpl = mockGitHub([repository('LayoutLingua', 'trunk')], {
    'LayoutLingua/contents/.github/workflows': query => {
      assert.equal(query.get('ref'), 'trunk');
      return Response.json([{ type: 'file', path: '.github/workflows/node.yml' }]);
    },
    'LayoutLingua/actions/workflows': { total_count: 0, workflows: [] },
    'LayoutLingua/actions/runs': query => {
      seen.push(query.get('branch') || query.get('event'));
      assert.equal(query.get('created'), '>=2026-03-06T00:00:00.000Z');
      return Response.json({ workflow_runs: [run, deleted] });
    },
    'LayoutLingua/commits/sample/check-runs': () => {
      seen.push('commit');
      return Response.json({ total_count: 2, check_runs: [
        { name: 'test (macos-15) / Test (macos-15)' },
        { name: 'verify / Node (Ubuntu)' }
      ] });
    },
    'LayoutLingua/commits/deleted/check-runs': () => Response.json({}, { status: 404 })
  });
  const results = await collectPolicyDrift({ token: 'test', fetchImpl, now: new Date('2026-04-05') });
  const layout = results.find(repo => repo.name === 'LayoutLingua');
  assert.deepEqual(seen.sort(), ['commit', 'pull_request', 'trunk']);
  assert.match(layout.findings.join('\n'), /CI policy branch main differs from default branch trunk/);
  assert.match(layout.findings.join('\n'), /Release policy branch main differs from default branch trunk/);
  assert.match(layout.findings.join('\n'), /CI policy workflow path not found.*test\.yml/);
  assert.match(layout.findings.join('\n'), /Release workflow .* was not found/);
  assert.match(layout.notes.join('\n'), /Evidence incomplete for 1 of 2 sampled commit/);
  assert.match(layout.notes.join('\n'), /Required check not observed: test \(macos-latest\).*2 sampled commit\(s\); path-scoped/);
  assert.doesNotMatch(layout.notes.join('\n'), /verify \/ Node/);
});

test('distinguishes status contexts, inaccessible evidence and archived repositories from drift', async () => {
  const fetchImpl = mockGitHub([
    repository('SkillGauge'), repository('blendops', 'main', { archived: true })
  ], {
    'SkillGauge/contents/.github/workflows': () => Response.json({}, { status: 403 }),
    'SkillGauge/actions/runs': { workflow_runs: [{ head_sha: 'sample', created_at: '2026-04-02' }] },
    'SkillGauge/commits/sample/check-runs': { total_count: 0, check_runs: [] },
    'SkillGauge/commits/sample/status': { total_count: 1, statuses: [{ context: 'skillgauge/verification' }] }
  });
  const results = await collectPolicyDrift({ token: 'test', fetchImpl });
  const skillGauge = results.find(repo => repo.name === 'SkillGauge');
  assert.deepEqual(skillGauge.findings, []);
  assert.match(skillGauge.notes.join('\n'), /Workflow evidence unavailable \(HTTP 403\)/);
  assert.doesNotMatch(skillGauge.notes.join('\n'), /skillgauge\/verification/);
  assert.match(results.find(repo => repo.name === 'blendops').notes[0], /archived/);
  assert.match(results.find(repo => repo.name === 'LayoutLingua').notes[0], /not visible/);
  assert.match(renderPolicyDrift(results), /Drift findings: 0\./);
});

test('CI changed-path filters do not declare workflow files that must exist', async () => {
  const fetchImpl = mockGitHub([repository('apidex-hub')], {
    'apidex-hub/contents/.github/workflows': [{ type: 'file', path: '.github/workflows/ci.yml' }],
    'apidex-hub/actions/runs': { workflow_runs: [] }
  });
  const results = await collectPolicyDrift({ token: 'test', fetchImpl });
  assert.deepEqual(results.find(repo => repo.name === 'apidex-hub').findings, []);
});
