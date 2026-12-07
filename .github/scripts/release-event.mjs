import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { RELEASE_BRANCH } from './release-controller.mjs';
import { parseSemver } from './release-notes.mjs';

const ORG = 'ThanhNguyxnOrg';
const policy = JSON.parse(fs.readFileSync(new URL('../../release-policy.json', import.meta.url), 'utf8'));

function sameRepo(repository, expected) {
  return repository?.full_name?.toLowerCase() === expected.toLowerCase();
}

function mergedToBranch(pr, repository, branch) {
  return Boolean(pr?.merged_at) &&
    pr.base?.ref === branch && sameRepo(pr.base.repo, repository);
}

function mergedRelease(pr, repository, branch) {
  return mergedToBranch(pr, repository, branch) &&
    pr.head?.ref === RELEASE_BRANCH && sameRepo(pr.head.repo, repository);
}

export async function releaseEventRepository(eventName, event, request) {
  const [owner, name, extra] = (event.repository?.full_name || '').split('/');
  if (owner?.toLowerCase() !== ORG.toLowerCase() || !name || extra !== undefined) return '';
  const entry = Object.entries(policy.repositories).find(([key]) => key.toLowerCase() === name.toLowerCase());
  if (!entry) return '';
  const [repoName, rule] = entry;
  const repository = ORG + '/' + repoName;
  const path = '/repos/' + repository;
  const branch = rule.branch || event.repository.default_branch;

  if (eventName === 'pull_request') {
    return event.action === 'closed' && event.pull_request?.merged === true &&
      mergedRelease(event.pull_request, repository, branch) ? repoName : '';
  }
  if (eventName !== 'workflow_run' || event.action !== 'completed') return '';
  const run = event.workflow_run;
  if (!run || run.conclusion !== 'success' ||
      !sameRepo(run.repository, repository) || !sameRepo(run.head_repository, repository) ||
      !/^[0-9a-f]{40}$/i.test(run.head_sha)) return '';

  const head = run.head_branch || '';
  if (rule.releaseWorkflowName && rule.releaseWorkflowName === run.name &&
      ['create', 'push', 'workflow_dispatch'].includes(run.event)) {
    const isVersionTag = head.startsWith('v') && parseSemver(head);
    if (!isVersionTag && run.event !== 'workflow_dispatch') return '';
    const refs = await request(path + '/git/matching-refs/tags/v');
    for (const ref of refs) {
      const tag = ref.ref?.replace(/^refs\/tags\//, '');
      if (!tag?.startsWith('v') || !parseSemver(tag) || (isVersionTag && tag !== head)) continue;
      if (ref.object?.type === 'commit' && ref.object.sha === run.head_sha) return repoName;
      if (ref.object?.type === 'tag') {
        const commit = await request(path + '/commits/' + encodeURIComponent(tag));
        if (commit.sha === run.head_sha) return repoName;
      }
    }
    return '';
  }

  const isReleasePrCheck = ['pull_request', 'pull_request_target'].includes(run.event) && head === RELEASE_BRANCH;
  const isBaseBranchCheck = ['push', 'workflow_dispatch'].includes(run.event) && head === branch;
  if (!isReleasePrCheck && !isBaseBranchCheck) return '';

  const pulls = await request(path + '/commits/' + run.head_sha + '/pulls');
  return pulls.some(pr => (isBaseBranchCheck ? mergedToBranch(pr, repository, branch) : mergedRelease(pr, repository, branch)) &&
    [pr.head?.sha, pr.merge_commit_sha].includes(run.head_sha)) ? repoName : '';
}

async function run() {
  const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const repository = await releaseEventRepository(process.env.GITHUB_EVENT_NAME, event, async path => {
    const response = await fetch(process.env.GITHUB_API_URL + path, {
      headers: {
        Authorization: 'Bearer ' + process.env.GH_TOKEN,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28'
      }
    });
    if (!response.ok) throw new Error('Release event lookup failed (' + response.status + '): ' + path);
    return response.json();
  });
  if (repository) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'repository=' + repository + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
