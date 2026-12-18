import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import ciPolicy from '../../ci-policy.json' with { type: 'json' };
import releasePolicy from '../../release-policy.json' with { type: 'json' };
import { createClient, isEligibleRepository } from './agent-onboard.mjs';
import { getRepositoryProfile, matchesPathPattern } from './check-policy.mjs';

const sampleSize = 10;
const lookbackDays = 30;
const workflowPath = /^\.github\/workflows\/[^/]+\.ya?ml$/;

function requiredWorkflowPaths(checks) {
  return new Set(checks.flatMap(check => {
    if (typeof check === 'string') return [];
    const explicit = check.workflow && (check.workflow.startsWith('.github/workflows/')
      ? check.workflow
      : '.github/workflows/' + check.workflow);
    return [explicit, ...(check.paths || [])].filter(path => path && workflowPath.test(path));
  }));
}

async function checkEvidence(request, prefix, branch, includeStatuses, since) {
  const recent = 'status=completed&per_page=30&created=' + encodeURIComponent('>=' + since);
  const [defaultRuns, prRuns] = await Promise.all([
    request(prefix + '/actions/runs?' + recent + '&branch=' + encodeURIComponent(branch)),
    request(prefix + '/actions/runs?' + recent + '&event=pull_request')
  ]);
  const heads = [...new Set([...defaultRuns.workflow_runs, ...prRuns.workflow_runs]
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .map(run => run.head_sha).filter(Boolean))].slice(0, sampleSize);
  const checkRuns = [];
  const statuses = [];
  let incomplete = 0;
  for (const sha of heads) {
    const commit = prefix + '/commits/' + encodeURIComponent(sha);
    try {
      const [checks, status] = await Promise.all([
        request(commit + '/check-runs?per_page=100'),
        includeStatuses ? request(commit + '/status?per_page=100') : null
      ]);
      checkRuns.push(...checks.check_runs);
      statuses.push(...(status?.statuses || []));
      if (checks.total_count > checks.check_runs.length || status?.total_count > status?.statuses.length) {
        incomplete++;
      }
    } catch (error) {
      if (error.status !== 404 && error.status !== 422) throw error;
      incomplete++;
    }
  }
  return { heads: heads.length, incomplete, checkRuns, statuses };
}

export async function collectPolicyDrift({
  token, organization = releasePolicy.organization, fetchImpl = fetch, now = new Date()
}) {
  if (!token) throw new Error('GH_TOKEN is required');
  const { request, listAll } = createClient(token, fetchImpl);
  const repos = await listAll('/orgs/' + encodeURIComponent(organization) + '/repos?type=all');
  const byName = new Map(repos.map(repo => [repo.name.toLowerCase(), repo]));
  const declared = [...new Set([...Object.keys(ciPolicy.repositories), ...Object.keys(releasePolicy.repositories)])].sort();
  const since = new Date(now.getTime() - lookbackDays * 86_400_000).toISOString();
  const results = [];

  for (const name of declared) {
    const repo = byName.get(name.toLowerCase());
    const findings = [];
    const notes = [];
    results.push({ name, findings, notes });
    if (!repo) {
      notes.push('Repository is not visible to the report token; it may have been removed or renamed.');
      continue;
    }
    if (!isEligibleRepository(repo, organization)) {
      notes.push('Repository is archived, a fork, or has no default branch; not inspected.');
      continue;
    }
    const profile = getRepositoryProfile(name);
    const release = releasePolicy.repositories[name];
    for (const [policy, branch] of [['CI', profile?.defaultBranch], ['Release', release?.branch]]) {
      if (branch && branch !== repo.default_branch) {
        findings.push(policy + ' policy branch ' + branch + ' differs from default branch ' + repo.default_branch + '.');
      }
    }

    const prefix = '/repos/' + encodeURIComponent(organization) + '/' + encodeURIComponent(repo.name);
    const checks = profile?.requiredChecks || [];
    try {
      const files = await request(prefix + '/contents/.github/workflows?ref=' + encodeURIComponent(repo.default_branch))
        .catch(error => { if (error.status === 404) return []; throw error; });
      for (const path of requiredWorkflowPaths(checks)) {
        if (!files.some(file => file.type === 'file' && matchesPathPattern(file.path, path))) {
          findings.push('CI policy workflow path not found on the default branch: ' + path + '.');
        }
      }
      if (release?.releaseWorkflowName) {
        const workflows = await request(prefix + '/actions/workflows?per_page=100');
        const matching = workflows.workflows.filter(workflow =>
          workflow.name === release.releaseWorkflowName && files.some(file => file.path === workflow.path));
        if (!matching.some(workflow => workflow.state === 'active')) {
          const detail = matching.length ? ' is disabled.' : ' was not found on the default branch.';
          if (matching.length || workflows.total_count <= workflows.workflows.length) {
            findings.push('Release workflow ' + release.releaseWorkflowName + detail);
          } else {
            notes.push('The workflow inventory was truncated; release workflow presence could not be determined.');
          }
        }
      }
    } catch (error) {
      notes.push('Workflow evidence unavailable' + (error.status ? ' (HTTP ' + error.status + ')' : '') + '.');
    }

    if (!checks.length) continue;
    try {
      const evidence = await checkEvidence(request, prefix, repo.default_branch, checks.some(check => check.kind === 'status'), since);
      if (!evidence.heads) {
        notes.push('No recent completed runs to compare against required check names.');
        continue;
      }
      if (evidence.incomplete) {
        notes.push('Evidence incomplete for ' + evidence.incomplete + ' of ' + evidence.heads + ' sampled commit(s).');
      }
      for (const entry of checks) {
        const spec = typeof entry === 'string' ? { name: entry } : entry;
        const isStatus = spec.kind === 'status';
        const observed = (isStatus ? evidence.statuses : evidence.checkRuns).some(check =>
          (isStatus ? check.context : check.name) === spec.name && (!spec.appSlug || check.app?.slug === spec.appSlug));
        if (!observed && evidence.incomplete < evidence.heads) {
          notes.push('Required ' + (isStatus ? 'status' : 'check') + ' not observed: ' + spec.name
            + (spec.appSlug ? ' (' + spec.appSlug + ')' : '') + ' — ' + evidence.heads + ' sampled commit(s)'
            + (spec.paths?.length || spec.excludePaths?.length ? '; path-scoped' : '') + '.');
        }
      }
    } catch (error) {
      notes.push('Check-name evidence unavailable' + (error.status ? ' (HTTP ' + error.status + ')' : '') + '.');
    }
  }
  return results;
}

export function renderPolicyDrift(results) {
  const escape = value => String(value).replace(/[\r\n]+/g, ' ').replace(/[&<>]/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;'
  })[char]).replace(/[\\`*_\[\]@]/g, '\\$&');
  const lines = [
    '## Policy drift report', '',
    'Report only; no gating or repository changes. Check observations use up to ' + sampleSize
      + ' distinct commits from completed default-branch or pull-request runs in the last ' + lookbackDays + ' days.',
    'Unobserved names are leads, not proof of drift; path-scoped checks may not have been triggered.', '',
    'Repositories declared: ' + results.length + '. Drift findings: '
      + results.reduce((count, repo) => count + repo.findings.length, 0) + '.'
  ];
  for (const { name, findings, notes } of results) {
    if (!findings.length && !notes.length) continue;
    lines.push('', '### ' + escape(name), ...findings.map(item => '- **Drift:** ' + escape(item)),
      ...notes.map(item => '- **Observation:** ' + escape(item)));
  }
  return lines.join('\n') + '\n';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let summary;
  try {
    summary = renderPolicyDrift(await collectPolicyDrift({ token: process.env.GH_TOKEN }));
  } catch (error) {
    summary = '## Policy drift report\n\nReport unavailable'
      + (error.status ? ' (HTTP ' + error.status + ')' : '') + '; no drift assessment was made.\n';
  }
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  else process.stdout.write(summary);
}
