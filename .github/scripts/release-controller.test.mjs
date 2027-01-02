import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { bumpSemver, classifyConventionalCommit, highestReleaseLevel, insertChangelogSection, applyVersionFile, releaseNotesFromChangelog, releaseBodyFromChangelog, pendingDraftReleases, missingRequiredAssets, planOrphanAssetRecovery, changedFilesForPolicy, releaseMatchesTag, githubApiHeaders, isDuplicateGitReferenceError, isGitObjectId, selectReleaseByTag, selectOrphanDraftForTag } from './release-controller.mjs';
import { createCommit, shouldPrepareFromHeadCheck, shouldReprepareRelease, releaseIntent, releasePrMarker, parseReleasePrMarker, keepReleaseCommit, releasePrDeclined, ensureReleasePr, cleanupReleaseBranch, dispatchMissingChecks, listAllCheckRuns, prepareReleaseChanges, makeReleaseNotes, releaseLevelForChanges, shouldDeferDependencyRelease, RELEASE_BRANCH, selectReleaseEntries, initialVersionFloor, nextReleaseVersion } from './release-controller.mjs';


test('GitHub API mutations explicitly declare JSON content type', () => {
  const readHeaders = githubApiHeaders('test-token');
  assert.equal(readHeaders['Content-Type'], undefined);
  assert.equal(readHeaders.Authorization, 'Bearer test-token');

  const writeHeaders = githubApiHeaders('test-token', true);
  assert.equal(writeHeaders['Content-Type'], 'application/json');
  assert.equal(writeHeaders.Accept, 'application/vnd.github+json');
});

test('Git object IDs support SHA-1 and SHA-256 repositories', () => {
  assert.equal(isGitObjectId('a'.repeat(40)), true);
  assert.equal(isGitObjectId('b'.repeat(64)), true);
  assert.equal(isGitObjectId('a'.repeat(39)), false);
  assert.equal(isGitObjectId('b'.repeat(65)), false);
  assert.equal(isGitObjectId('g'.repeat(40)), false);
});

test('only treats an explicit duplicate-ref 422 as a concurrent tag creation', () => {
  assert.equal(isDuplicateGitReferenceError({
    status: 422,
    message: 'Reference already exists'
  }), true);

  assert.equal(isDuplicateGitReferenceError({
    status: 422,
    message: 'Validation Failed',
    errors: [{ resource: 'Reference', code: 'already_exists', field: 'ref' }]
  }), true);

  assert.equal(isDuplicateGitReferenceError({
    status: 422,
    message: 'Validation Failed',
    details: [{ resource: 'Reference', code: 'already_exists', field: 'ref' }]
  }), true);

  assert.equal(isDuplicateGitReferenceError({
    status: 422,
    message: 'Reference update failed',
    errors: [{ resource: 'Reference', code: 'invalid', field: 'sha', message: 'Object does not exist' }]
  }), false);

  assert.equal(isDuplicateGitReferenceError({
    status: 422,
    message: 'Protected tag creation is not allowed'
  }), false);

  assert.equal(isDuplicateGitReferenceError({
    status: 404,
    message: 'Not Found'
  }), false);
});
test('routine dependency releases batch from the oldest verified merge and fail open to manual release on uncertainty', async () => {
  const fullName = 'org/project';
  const repo = { full_name: fullName };
  const now = Date.parse('2026-12-06T12:00:00Z');
  const sha = 'a'.repeat(40);
  const files = [{ filename: 'Cargo.lock', status: 'modified' }];
  const commit = { sha, commit: { message: 'chore(deps): bump toml (#42)' } };
  const comparison = { total_commits: 1, commits: [commit], files };
  const rule = { dependencyReleaseBatchHours: 48 };
  const pr = {
    title: 'Bump toml from 1.2.2 to 1.2.3', body: '',
    merged: true, merge_commit_sha: sha, merged_at: new Date(now - 3600_000).toISOString(),
    user: { login: 'dependabot[bot]' }, merged_by: { login: 'thanhnguyxnagent[bot]' },
    head: { repo }, base: { repo, ref: 'main' }, labels: []
  };
  const request = (overrides = {}) => async url => {
    if (url.includes('/pulls?')) return overrides.open ?? [];
    if (url.endsWith('/files?per_page=100')) return overrides.files ?? files;
    if (url.endsWith('/pulls/42')) return { ...pr, ...overrides.pr };
    if (url.endsWith('/pulls/43')) return { ...pr, ...overrides.second };
    throw new Error('unexpected URL: ' + url);
  };
  const defer = (c = comparison, p = rule, api = request(), timestamp = now) =>
    shouldDeferDependencyRelease(fullName, 'main', c, p, api, timestamp);
  assert.equal(await defer(), true);
  const sha256 = 'c'.repeat(64);
  const sha256Comparison = {
    ...comparison,
    commits: [{ ...commit, sha: sha256 }]
  };
  assert.equal(await defer(sha256Comparison, rule, request({ pr: { merge_commit_sha: sha256 } })), true);
  assert.equal(await defer(comparison, {}), false);
  assert.equal(await defer(comparison, rule, request(), now + 47 * 3600_000), false);
  assert.equal(await defer({ ...comparison, files: [{ filename: 'src/main.rs', status: 'modified' }] }), false);
  assert.equal(await defer({ ...comparison, total_commits: 2 }), false);
  assert.equal(await defer({ ...comparison, commits: [{ ...commit, commit: { message: 'fix: urgent bug (#42)' } }] }), false);
  assert.equal(await defer(comparison, rule, request({ open: [{ number: 99 }] })), false);
  assert.equal(await defer(comparison, rule, request({ files: [{ filename: 'src/lib.rs', status: 'modified' }] })), false);
  for (const override of [
    { merged_by: { login: 'some-user' } },
    { merge_commit_sha: 'b'.repeat(40) },
    { body: 'Security advisory CVE-2026-12345' },
    { body: '<details>Breaking changes: removed API</details>' },
    { title: 'Bump toml from 1.2.2 to 2.0.0' },
    { merged_at: 'unknown' },
    { labels: [{ name: 'security' }] }
  ]) assert.equal(await defer(comparison, rule, request({ pr: override })), false, JSON.stringify(override));
  const sha2 = 'b'.repeat(40);
  const two = { ...comparison, total_commits: 2, commits: [commit,
    { sha: sha2, commit: { message: 'chore(deps): bump another (#43)' } }] };
  assert.equal(await defer(two, rule, request({ second: { merge_commit_sha: sha2, merged_at: new Date(now - 10 * 60_000).toISOString() } })), true);
  assert.equal(await defer(two, rule, request({ pr: { merged_at: new Date(now - 49 * 3600_000).toISOString() },
    second: { merge_commit_sha: sha2, merged_at: new Date(now - 10 * 60_000).toISOString() } })), false);
});

test('missing HEAD checks dispatch their configured workflows once per workflow', async () => {
  const requiredChecks = [
    { name: 'python ubuntu', workflow: 'test.yml' },
    { name: 'python windows', workflow: 'test.yml' },
    { name: 'node', workflow: 'node.yml' },
    { name: 'unmapped' },
    { name: 'already green', workflow: 'other.yml' },
    'string check'
  ];
  const result = { state: 'missing', missing: ['python ubuntu', 'python windows', 'node', 'unmapped', 'string check'], failed: [], pending: [] };
  const request = test.mock.fn(async () => ({ workflow_runs: [] }));
  await dispatchMissingChecks('org/project', 'main', 'head', 'head', result, requiredChecks, request);
  assert.deepEqual(request.mock.calls.map(call => call.arguments), [
    ['/repos/org/project/actions/workflows/test.yml/runs?head_sha=head&event=workflow_dispatch&per_page=1'],
    ['/repos/org/project/actions/workflows/test.yml/dispatches', { method: 'POST', body: { ref: 'main' } }],
    ['/repos/org/project/actions/workflows/node.yml/runs?head_sha=head&event=workflow_dispatch&per_page=1'],
    ['/repos/org/project/actions/workflows/node.yml/dispatches', { method: 'POST', body: { ref: 'main' } }]
  ]);
});

test('an existing dispatch on HEAD prevents another dispatch regardless of run state', async () => {
  for (const status of ['queued', 'in_progress', 'completed']) {
    const request = test.mock.fn(async () => ({ workflow_runs: [{ html_url: 'run-url', status }] }));
    await dispatchMissingChecks('org/project', 'main', 'head', 'head',
      { state: 'missing', missing: ['node'] }, [{ name: 'node', workflow: 'node.yml' }], request);
    assert.equal(request.mock.callCount(), 1);
    assert.equal(request.mock.calls[0].arguments[0], '/repos/org/project/actions/workflows/node.yml/runs?head_sha=head&event=workflow_dispatch&per_page=1');
  }
});

test('missing checks without workflow metadata do not dispatch', async () => {
  const request = test.mock.fn();
  await dispatchMissingChecks('org/project', 'main', 'head', 'head',
    { state: 'missing', missing: ['unmapped', 'string check'] },
    [{ name: 'unmapped' }, 'string check', { name: 'other', workflow: 'other.yml' }], request);
  assert.equal(request.mock.callCount(), 0);
});

test('dispatch recovery never runs for failed, pending, successful or non-HEAD evaluations', async () => {
  const request = test.mock.fn();
  const checks = [{ name: 'node', workflow: 'node.yml' }];
  for (const state of ['failure', 'pending', 'success', 'unconfigured', 'not-applicable']) {
    await dispatchMissingChecks('org/project', 'main', 'head', 'head', { state, missing: ['node'] }, checks, request);
  }
  for (const extra of [{ failed: ['other'] }, { pending: ['other'] }, { missing: [] }]) {
    await dispatchMissingChecks('org/project', 'main', 'head', 'head', { state: 'missing', missing: ['node'], ...extra }, checks, request);
  }
  await dispatchMissingChecks('org/project', 'main', 'old-prepared', 'head',
    { state: 'missing', missing: ['node'] }, checks, request);
  assert.equal(request.mock.callCount(), 0);
});

test('dispatch lookup and write errors warn without throwing and continue other workflows', async () => {
  for (const status of [403, 404, 422]) {
    for (const failLookup of [true, false]) {
      const writes = [];
      const request = async (path, options) => {
        if (path.includes('/node.yml/') && (failLookup || options?.method === 'POST')) {
          throw Object.assign(new Error('dispatch denied'), { status });
        }
        if (options?.method === 'POST') writes.push(path);
        return { workflow_runs: [] };
      };
      const result = { state: 'missing', missing: ['node', 'python'] };
      await dispatchMissingChecks('org/project', 'main', 'head', 'head', result,
        [{ name: 'node', workflow: 'node.yml' }, { name: 'python', workflow: 'test.yml' }], request);
      assert.deepEqual(writes, ['/repos/org/project/actions/workflows/test.yml/dispatches']);
      assert.equal(result.state, 'missing');
    }
  }
});

test('unexpected dispatch service errors remain visible', async () => {
  await assert.rejects(dispatchMissingChecks('org/project', 'main', 'head', 'head',
    { state: 'missing', missing: ['node'] }, [{ name: 'node', workflow: 'node.yml' }],
    async () => { throw Object.assign(new Error('service unavailable'), { status: 500 }); }), /service unavailable/);
});

test('only explicitly mapped release workflows opt into dispatch recovery', () => {
  const ci = JSON.parse(fs.readFileSync(new URL('../../ci-policy.json', import.meta.url), 'utf8'));
  const mapped = Object.entries(ci.repositories).flatMap(([repo, profile]) =>
    profile.requiredChecks.filter(check => check.workflow).map(check => [repo, check.name, check.workflow]));
  assert.deepEqual(mapped, [
    ['LayoutLingua', 'test (ubuntu-latest) / Test (ubuntu-latest)', 'test.yml'],
    ['LayoutLingua', 'test (windows-latest) / Test (windows-latest)', 'test.yml'],
    ['LayoutLingua', 'test (macos-latest) / Test (macos-latest)', 'test.yml'],
    ['LayoutLingua', 'verify / Node (Ubuntu)', 'node.yml'],
    ['Pixelcraft', 'skills (18)', 'validate.yml'],
    ['Pixelcraft', 'skills (24)', 'validate.yml'],
    ['cp-sync', 'archive', 'e2e.yml'],
    ['cp-sync', 'Published v1 / public Aizu archive', 'e2e.yml']
  ]);
});

test('release intent accepts original and squash subjects for both modes', () => {
  for (const [mode, subject] of [['tag', 'chore(release): prepare v1.2.0'], ['commit', 'release: v1.2.0']]) {
    for (const suffix of ['', ' (#12)']) {
      assert.equal(releaseIntent(subject + suffix + '\n\nDetails', mode), '1.2.0');
    }
    assert.equal(releaseIntent(subject + '-rc.1 (#3)', mode), '1.2.0-rc.1');
    assert.equal(releaseIntent(subject + ' other text', mode), null);
    assert.equal(releaseIntent('', mode), null);
    assert.equal(releaseIntent('fix: repair bug', mode), null);
  }
  assert.equal(releaseIntent('release: v1.2.0', 'tag'), null);
  assert.equal(releaseIntent('chore(release): prepare v1.2.0', 'commit'), null);
});

test('release PR markers round-trip and reject absent or malformed metadata', () => {
  const base = 'a'.repeat(40);
  const marker = releasePrMarker(base, '1.2.0-rc.1');
  assert.equal(marker, `<!-- thanhnguyxnagent-release base=${base} version=1.2.0-rc.1 -->`);
  assert.deepEqual(parseReleasePrMarker('Notes\n\n' + marker), { base, version: '1.2.0-rc.1' });
  const sha256Base = 'b'.repeat(64);
  assert.deepEqual(parseReleasePrMarker(releasePrMarker(sha256Base, '1.2.0')), {
    base: sha256Base,
    version: '1.2.0'
  });
  for (const body of [undefined, '', marker.replace(base, 'invalid'), marker.replace('1.2.0-rc.1', 'invalid')]) {
    assert.equal(parseReleasePrMarker(body), null);
  }
});

test('release branch stays current only with one exact HEAD parent and matching subject', async () => {
  const commit = { parents: [{ sha: 'head' }], message: 'release: v1.2.0\n\nDetails' };
  assert.equal(await keepReleaseCommit('org/repo', commit, 'head', 'release: v1.2.0', [], []), true);
  assert.equal(await keepReleaseCommit('org/repo', commit, 'new-head', 'release: v1.2.0'), false);
  assert.equal(await keepReleaseCommit('org/repo', commit, 'head', 'release: v1.3.0'), false);
  for (const parents of [[], [{ sha: 'head' }, { sha: 'other' }]]) {
    assert.equal(await keepReleaseCommit('org/repo', { ...commit, parents }, 'head', 'release: v1.2.0'), false);
  }
  assert.equal(await keepReleaseCommit('org/repo', undefined, 'head', 'release: v1.2.0'), false);
});

test('release commit content comparison requires the exact generated blobs and no other changed files', async () => {
  const commit = { parents: [{ sha: 'head' }], message: 'release: v1.2.0', tree: { sha: 'tree' } };
  const changes = [{ path: 'version.txt', content: 'hello\n' }];
  const files = [{ filename: 'version.txt', status: 'modified', sha: 'ce013625030ba8dba906f756967f9e9ca394464a' }];
  const request = async path => {
    if (path.endsWith('/git/commits/head')) return { tree: { sha: 'tree' } };
    if (path.endsWith('/git/trees/tree')) return { tree: [{ path: 'version.txt', mode: '100644' }] };
    assert.fail(path);
  };
  assert.equal(await keepReleaseCommit('org/repo', commit, 'head', commit.message, changes, files, request), true);
  const sha256Blob = createHash('sha256')
    .update('blob ' + Buffer.byteLength(changes[0].content) + '\0' + changes[0].content)
    .digest('hex');
  assert.equal(await keepReleaseCommit('org/repo', commit, 'head', commit.message, changes,
    [{ ...files[0], sha: sha256Blob }], request), true);
  assert.equal(await keepReleaseCommit('org/repo', commit, 'head', commit.message, [{ ...changes[0], content: 'different\n' }], files), false);
  assert.equal(await keepReleaseCommit('org/repo', commit, 'head', commit.message, [...changes, { path: 'new.txt', content: 'new' }], files), false);
  assert.equal(await keepReleaseCommit('org/repo', commit, 'head', commit.message, changes, [...files, { filename: 'unrelated.txt' }]), false);
  assert.equal(await keepReleaseCommit('org/repo', commit, 'head', commit.message, changes, [{ ...files[0], filename: 'other.txt' }]), false);
  for (const status of ['removed', 'renamed']) {
    assert.equal(await keepReleaseCommit('org/repo', commit, 'head', commit.message, changes, [{ ...files[0], status }]), false);
  }
  assert.equal(await keepReleaseCommit('org/repo', commit, 'head', commit.message, changes, undefined), false);
});

test('release PR keeps matching content and modes and rebuilds for changed content, files, or modes', async () => {
  const head = 'a'.repeat(40);
  const subject = 'release: v2.0.1';
  let pr = { number: 65, html_url: 'pr-url', title: subject, body: '' };
  let changes = [
    { path: '_version.py', content: '__version__ = "2.0.1"\n' },
    { path: 'CHANGELOG.md', content: '# Changelog\n\n## [2.0.1] - 2026-01-01\n\nNotes\n' }
  ];
  const files = changes.map(change => ({
    filename: change.path, status: 'modified',
    sha: createHash('sha1').update('blob ' + Buffer.byteLength(change.content) + '\0' + change.content).digest('hex')
  }));
  let releaseVersionMode = '100755';
  const request = async (path, options) => {
    if (path.includes('state=open')) return [pr];
    if (path.includes('/git/ref/')) return { object: { sha: 'release-head' } };
    if (path.endsWith('/git/commits/' + head)) return { tree: { sha: 'base-tree' } };
    if (path.endsWith('/git/commits/release-head')) return {
      sha: 'release-head', message: subject, parents: [{ sha: head }], tree: { sha: 'release-tree' }
    };
    if (path.endsWith('/git/trees/base-tree')) return { tree: [{ path: '_version.py', mode: '100755' }] };
    if (path.endsWith('/git/trees/release-tree')) return { tree: [
      { path: '_version.py', mode: releaseVersionMode }, { path: 'CHANGELOG.md', mode: '100644' }
    ] };
    if (path.endsWith('/compare/' + head + '...release-head')) return { files };
    if (path.endsWith('/pulls/65')) { pr = { ...pr, ...options.body }; return pr; }
    assert.fail(path);
  };
  const build = test.mock.fn();
  const prepare = test.mock.fn(async () => changes);
  const ensure = () => ensureReleasePr('org/repo', 'main', head, '2.0.1', 'Notes', subject, build, request, prepare);
  await ensure();
  assert.equal(build.mock.callCount(), 0);
  assert.equal(prepare.mock.callCount(), 1);
  const originalChanges = changes;
  changes = changes.map(change => change.path === '_version.py' ? { ...change, content: "__version__ = '2.0.1'\n" } : change);
  await ensure();
  assert.equal(build.mock.callCount(), 1);
  assert.equal(build.mock.calls[0].arguments[0], changes);
  changes = [...originalChanges, { path: 'package.json', content: '{"version":"2.0.1"}\n' }];
  await ensure();
  assert.equal(build.mock.callCount(), 2);
  assert.equal(build.mock.calls[1].arguments[0], changes);
  assert.equal(prepare.mock.callCount(), 3);
  changes = originalChanges;
  releaseVersionMode = '100644';
  await ensure();
  assert.equal(build.mock.callCount(), 3);
  assert.equal(build.mock.calls[2].arguments[0], changes);
});

test('release changes use the HEAD commit date so repeated runs across days are identical', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-01-02T00:00:00Z') });
  const sources = { 'package.json': '{"version":"2.0.0"}\n', 'CHANGELOG.md': '# Changelog\n' };
  const request = async path => {
    if (path.endsWith('/git/commits/head')) return { committer: { date: '2026-01-01T23:59:00Z' } };
    const file = Object.keys(sources).find(name => path.includes('/contents/' + name + '?ref=head'));
    if (!file) assert.fail(path);
    return { encoding: 'base64', content: Buffer.from(sources[file]).toString('base64') };
  };
  const rule = { versionFiles: [{ path: 'package.json', kind: 'json', jsonPaths: [['version']] }] };
  const first = await prepareReleaseChanges('org/repo', 'head', '2.0.1', 'Notes', rule, request);
  t.mock.timers.setTime(new Date('2026-02-03T00:00:00Z').getTime());
  assert.deepEqual(await prepareReleaseChanges('org/repo', 'head', '2.0.1', 'Notes', rule, request), first);
  assert.equal(first[0].content, '{\n  "version": "2.0.1"\n}\n');
  assert.match(first[1].content, /## \[2\.0\.1\] - 2026-01-01\n\nNotes/);
  const changedNotes = await prepareReleaseChanges('org/repo', 'head', '2.0.1', 'Updated notes', rule, request);
  assert.notEqual(changedNotes[1].content, first[1].content);
  sources['package.json'] = first[0].content;
  sources['CHANGELOG.md'] = first[1].content;
  assert.deepEqual(await prepareReleaseChanges('org/repo', 'head', '2.0.1', 'Notes', rule, request), []);
  await assert.rejects(prepareReleaseChanges('org/repo', 'head', '2.0.1', 'Notes', rule,
    async () => { throw new Error('lookup failed'); }), /lookup failed/);
});

test('release preparation updates only named local Cargo packages in tracked lockfiles', async () => {
  const manifest = name => '[package]\nname = "' + name + '"\nversion = "0.2.0"\n';
  const locked = name => '[[package]]\nname = "' + name + '"\nversion = "0.2.0"\n';
  const header = '# Generated by Cargo\nversion = 4\n\n';
  const external = locked('cogmint') + 'source = "registry+https://github.com/rust-lang/crates.io-index"\n';
  const sources = {
    'src-tauri/Cargo.toml': manifest('cogmint'),
    'src-tauri/Cargo.lock': (header + external + '\n' + locked('cogmint') + '\n' + locked('other')).replaceAll('\n', '\r\n'),
    'Cargo.toml': '[workspace.package]\nversion = "0.2.0"\n',
    'Cargo.lock': header + locked('member-a') + '\n' + locked('member-b') + '\n' + locked('other'),
    'crates/a/Cargo.toml': manifest('member-a'),
    'crates/b/Cargo.toml': manifest('member-b'),
    'examples/unlocked/Cargo.toml': manifest('unlocked'),
    'CHANGELOG.md': '# Changelog\n',
  };
  const request = async route => {
    if (route.endsWith('/git/commits/head')) return { tree: { sha: 'tree' }, committer: { date: '2026-01-01T00:00:00Z' } };
    if (route.endsWith('/git/trees/tree?recursive=1')) return { tree: [] };
    const file = route.match(/^\/repos\/org\/repo\/contents\/(.+)\?ref=head$/)?.[1];
    if (!(file in sources)) throw Object.assign(new Error('Not found: ' + route), { status: 404 });
    return { encoding: 'base64', content: Buffer.from(sources[file]).toString('base64') };
  };
  const versionFiles = Object.keys(sources).filter(file => file.endsWith('Cargo.toml')).map(path => ({
    path, kind: 'regex', pattern: '^(version\\s*=\\s*")[^"]+(")', replacement: '$1{{version}}$2',
  }));
  const changes = await prepareReleaseChanges('org/repo', 'head', '0.3.0', 'Notes', { versionFiles }, request);
  assert.deepEqual(changes.filter(change => change.path.endsWith('Cargo.lock')), [
    {
      path: 'src-tauri/Cargo.lock',
      content: (header + external + '\n' + locked('cogmint').replace('0.2.0', '0.3.0') + '\n' + locked('other')).replaceAll('\n', '\r\n'),
    },
    {
      path: 'Cargo.lock',
      content: header + locked('member-a').replace('0.2.0', '0.3.0') + '\n' +
        locked('member-b').replace('0.2.0', '0.3.0') + '\n' + locked('other'),
    },
  ]);
  for (const change of changes) sources[change.path] = change.content;
  assert.deepEqual(await prepareReleaseChanges('org/repo', 'head', '0.3.0', 'Notes', { versionFiles }, request), []);
});

test('release preparation updates inherited Cargo versions in workspace and standalone lockfiles', async (t) => {
  const member = '[package]\nname = "member"\nversion.workspace = true\n';
  const standalone = '[package]\nname = "desktop"\nversion = "0.2.0"\n';
  const unchanged = '[package]\nname = "unchanged"\nversion = "0.2.0"\n';
  const locked = (name, version) => '[[package]]\nname = "' + name + '"\nversion = "' + version + '"\n\n';
  const external = locked('member', '0.2.0').trimEnd() + '\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n\n';
  const desktopLock = (desktopVersion, memberVersion) => locked('desktop', desktopVersion).trimEnd() +
    '\ndependencies = [\n "member ' + memberVersion + '",\n "member 0.2.0 (registry+https://github.com/rust-lang/crates.io-index)",\n]\n\n';
  const sources = {
    'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\nexclude = ["apps/desktop", "apps/other", "vendor/member"]\n[workspace.package]\nversion = "0.2.0"\n',
    'crates/member/Cargo.toml': member,
    'crates/unchanged/Cargo.toml': unchanged,
    'Cargo.lock': locked('member', '0.2.0') + locked('unchanged', '0.2.0'),
    'apps/desktop/Cargo.toml': standalone + '[dependencies]\nmember = { path = "../../crates/member" }\n',
    'apps/desktop/Cargo.lock': desktopLock('0.2.0', '0.2.0') + locked('member', '0.2.0') + external,
    'apps/other/Cargo.toml': standalone.replace('"desktop"', '"other-app"') + '[dependencies]\nmember = { path = "../../vendor/member" }\n',
    'apps/other/Cargo.lock': locked('other-app', '0.2.0') + locked('member', '0.2.0'),
    'vendor/member/Cargo.toml': unchanged.replace('"unchanged"', '"member"'),
    'CHANGELOG.md': '# Changelog\n',
  };
  const request = async route => {
    if (route.endsWith('/git/commits/head')) return { tree: { sha: 'tree' }, committer: { date: '2026-01-01T00:00:00Z' } };
    if (route.endsWith('/git/trees/tree?recursive=1')) return {
      tree: Object.keys(sources).map(path => ({ path, type: 'blob' })),
    };
    const file = route.match(/^\/repos\/org\/repo\/contents\/(.+)\?ref=head$/)?.[1];
    if (!(file in sources)) throw Object.assign(new Error('Not found: ' + route), { status: 404 });
    return { encoding: 'base64', content: Buffer.from(sources[file]).toString('base64') };
  };
  const versionFiles = ['Cargo.toml', 'apps/desktop/Cargo.toml', 'apps/other/Cargo.toml'].map(path => ({
    path, kind: 'regex', pattern: '^(version\\s*=\\s*")[^"]+(")', replacement: '$1{{version}}$2',
  }));
  const changes = await prepareReleaseChanges('org/repo', 'head', '0.3.0', 'Notes', { versionFiles }, request);
  const byPath = new Map(changes.map(change => [change.path, change.content]));
  assert.equal(byPath.get('Cargo.lock'), locked('member', '0.3.0') + locked('unchanged', '0.2.0'));
  await Promise.all([
    t.test('keeps references to the local and registry copies distinct', () => {
      assert.equal(byPath.get('apps/desktop/Cargo.lock'), desktopLock('0.3.0', '0.3.0') + locked('member', '0.3.0') + external);
    }),
    t.test('does not bump an unrelated path dependency with the same name and version', () => {
      assert.equal(byPath.get('apps/other/Cargo.lock'), locked('other-app', '0.3.0') + locked('member', '0.2.0'));
    }),
  ]);
  await t.test('ignores a malformed Cargo manifest outside the resolved paths', async () => {
    sources['test-fixtures/bad/Cargo.toml'] = 'not = [valid';
    try {
      assert.deepEqual(await prepareReleaseChanges('org/repo', 'head', '0.3.0', 'Notes', { versionFiles }, request), changes);
    } finally {
      delete sources['test-fixtures/bad/Cargo.toml'];
    }
  });
  await t.test('resolves workspace members selected by a character-class glob', async () => {
    const root = sources['Cargo.toml'];
    sources['Cargo.toml'] = root.replace('crates/*', 'crates/[m]ember');
    try {
      const globbed = await prepareReleaseChanges('org/repo', 'head', '0.3.0', 'Notes', { versionFiles }, request);
      assert.equal(globbed.find(change => change.path === 'Cargo.lock')?.content, byPath.get('Cargo.lock'));
    } finally {
      sources['Cargo.toml'] = root;
    }
  });
  for (const change of changes) sources[change.path] = change.content;
  assert.deepEqual(await prepareReleaseChanges('org/repo', 'head', '0.3.0', 'Notes', { versionFiles }, request), []);
});

test('declined release requires the same base SHA and version', async () => {
  const head = 'a'.repeat(40);
  const closed = [
    { closed_at: '2026-01-03', merged_at: '2026-01-03', body: '' },
    { closed_at: '2026-01-01', body: '' },
    { closed_at: '2026-01-02', body: releasePrMarker(head, '0.0.1') }
  ];
  assert.equal(await releasePrDeclined('org/repo', 'main', head, '0.0.1', async () => closed), true);
  assert.equal(await releasePrDeclined('org/repo', 'main', head, '0.1.0', async () => closed), false);
  assert.equal(await releasePrDeclined('org/repo', 'main', 'b'.repeat(40), '0.0.1', async () => closed), false);
  assert.equal(await releasePrDeclined('org/repo', 'main', head, '0.1.0', async () => []), false);
  await assert.rejects(releasePrDeclined('org/repo', 'main', head, '0.0.1', async () => { throw new Error('lookup failed'); }), /lookup failed/);
});

test('release PR skips only a declined version on the same HEAD', async () => {
  const head = 'a'.repeat(40);
  const writes = [];
  const build = test.mock.fn();
  const request = async (path, options) => {
    if (path.includes('state=open')) return [];
    if (path.includes('state=closed')) return [{ body: releasePrMarker(head, '0.0.1'), closed_at: '2026-01-01' }];
    if (path.includes('/git/ref/')) throw Object.assign(new Error('missing'), { status: 404 });
    if (options?.method === 'POST') { writes.push(options.body); return { html_url: 'pr-url' }; }
    assert.fail(path);
  };

  assert.equal(await ensureReleasePr('org/repo', 'main', head, '0.0.1', 'Old notes', 'release: v0.0.1', build, request), undefined);
  assert.equal(build.mock.callCount(), 0);
  assert.deepEqual(writes, []);

  await ensureReleasePr('org/repo', 'main', head, '0.1.0', 'Correct notes', 'release: v0.1.0', build, request);
  assert.equal(build.mock.callCount(), 1);
  assert.deepEqual(writes[0], {
    head: RELEASE_BRANCH, base: 'main', title: 'release: v0.1.0',
    body: 'Correct notes\n\nMerge to approve this release (any merge method; squash keeps the title). Close to postpone until new commits land. ThanhNguyxnAgent keeps this PR updated with new commits.\n\n' + releasePrMarker(head, '0.1.0')
  });

  const newer = 'b'.repeat(40);
  await ensureReleasePr('org/repo', 'main', newer, '0.1.1', 'New notes', 'release: v0.1.1', build, request);
  assert.equal(build.mock.callCount(), 2);
  assert.deepEqual(writes[1], {
    head: RELEASE_BRANCH, base: 'main', title: 'release: v0.1.1',
    body: 'New notes\n\nMerge to approve this release (any merge method; squash keeps the title). Close to postpone until new commits land. ThanhNguyxnAgent keeps this PR updated with new commits.\n\n' + releasePrMarker(newer, '0.1.1')
  });
});

test('release PR updates metadata only when changed and keeps an unchanged commit', async () => {
  const head = 'a'.repeat(40);
  let pr = { number: 7, title: 'old title', body: '', html_url: 'pr-url' };
  let branchCommit = { sha: 'release-head', message: 'release: v1.2.0', parents: [{ sha: head }] };
  const build = test.mock.fn();
  const updates = [];
  const request = async (path, options) => {
    if (path.includes('state=open')) return [pr];
    if (path.includes('/git/ref/')) return { object: { sha: 'release-head' } };
    if (path.includes('/git/commits/')) return branchCommit;
    if (path.endsWith('/compare/' + head + '...release-head')) return { files: [] };
    if (path.endsWith('/pulls/7')) {
      assert.equal(options.method, 'PATCH');
      updates.push(options.body); pr = { ...pr, ...options.body }; return pr;
    }
    assert.fail(path);
  };
  for (let i = 0; i < 2; i += 1) await ensureReleasePr('org/repo', 'main', head, '1.2.0', 'Notes', 'release: v1.2.0', build, request);
  assert.equal(build.mock.callCount(), 0);
  assert.equal(updates.length, 1);
  assert.deepEqual(Object.keys(updates[0]), ['title', 'body']);
  branchCommit = { ...branchCommit, parents: [{ sha: 'old-head' }] };
  await ensureReleasePr('org/repo', 'main', head, '1.2.0', 'Notes', 'release: v1.2.0', build, request);
  assert.equal(build.mock.callCount(), 1);
  assert.equal(updates.length, 1);
});

test('release branch lookup errors fail closed', async () => {
  const build = test.mock.fn();
  await assert.rejects(ensureReleasePr('org/repo', 'main', 'head', '1.2.0', '', 'release: v1.2.0', build, async path => {
    if (path.includes('state=open')) return [{ number: 7 }];
    throw Object.assign(new Error('forbidden'), { status: 403 });
  }), /forbidden/);
  assert.equal(build.mock.callCount(), 0);
});

test('release commit creates a missing branch or force-updates the release branch only', async () => {
  for (const missing of [false, true]) {
    const calls = [];
    const request = async (path, options) => {
      calls.push({ path, options });
      if (path.endsWith('/commits/head')) return { tree: { sha: 'tree' } };
      if (path.endsWith('/git/trees/tree')) return { tree: [
        { path: 'bin', mode: '040000', sha: 'bin-tree', type: 'tree' }
      ] };
      if (path.endsWith('/git/trees/bin-tree')) return { tree: [
        { path: 'tool', mode: '100755', sha: 'old-blob', type: 'blob' }
      ] };
      if (path.endsWith('/git/blobs')) return { sha: 'blob' };
      if (path.endsWith('/git/trees')) return { sha: 'new-tree' };
      if (path.endsWith('/git/commits')) return { sha: 'commit' };
      if (path.includes('/git/ref/heads/') && missing) throw Object.assign(new Error('missing'), { status: 404 });
      return {};
    };
    await createCommit('org/repo', RELEASE_BRANCH, 'head', [
      { path: 'CHANGELOG.md', content: 'Notes' },
      { path: 'bin/tool', content: '#!/bin/sh' }
    ], 'release: v1.2.0', request, { force: true, create: true });
    assert.deepEqual(calls.find(call => call.path.endsWith('/git/trees')).options.body, {
      base_tree: 'tree',
      tree: [
        { path: 'CHANGELOG.md', mode: '100644', type: 'blob', sha: 'blob' },
        { path: 'bin/tool', mode: '100755', type: 'blob', sha: 'blob' }
      ]
    });
    const patch = calls.find(call => call.options?.method === 'PATCH');
    assert.equal(Boolean(patch), !missing);
    if (!missing) {
      assert.equal(patch.path, '/repos/org/repo/git/refs/heads/' + RELEASE_BRANCH);
      assert.deepEqual(patch.options.body, { sha: 'commit', force: true });
    }
    const create = calls.find(call => call.path.endsWith('/git/refs'));
    assert.equal(Boolean(create), missing);
    if (missing) assert.deepEqual(create.options.body, { ref: 'refs/heads/' + RELEASE_BRANCH, sha: 'commit' });
    const commit = calls.find(call => call.path.endsWith('/git/commits')).options.body;
    assert.deepEqual(commit.parents, ['head']);
    assert.equal(commit.tree, 'new-tree');
  }
  await assert.rejects(createCommit('org/repo', RELEASE_BRANCH, 'head', [], 'release: v1.2.0', async path => {
    if (path.endsWith('/commits/head')) return { tree: { sha: 'tree' } };
    if (path.endsWith('/git/commits')) return { sha: 'commit' };
    throw Object.assign(new Error('forbidden'), { status: 403 });
  }, { force: true, create: true }), /forbidden/);
});

test('merged release cleanup preserves any open PR and tolerates absent refs', async () => {
  for (const status of [null, 404, 422, 403]) {
    const request = test.mock.fn(async (path, options) => {
      if (!options) { assert.ok(!path.includes('&base=')); return []; }
      assert.equal(options.method, 'DELETE');
      if (status) throw Object.assign(new Error('delete failed'), { status });
    });
    if (status === 403) await assert.rejects(cleanupReleaseBranch('org/repo', 'main', request), /delete failed/);
    else await cleanupReleaseBranch('org/repo', 'main', request);
    assert.equal(request.mock.callCount(), 2);
  }
  const request = test.mock.fn(async () => [{ number: 1 }]);
  await cleanupReleaseBranch('org/repo', 'main', request);
  assert.equal(request.mock.callCount(), 1);
});

test('re-prepares a release with missing or failed checks only at a newer verified HEAD', async () => {
  for (const preparedState of ['missing', 'failure']) {
    assert.equal(await shouldReprepareRelease(preparedState, 'old', 'new', async () => 'success'), true);
    assert.equal(await shouldReprepareRelease(preparedState, 'old', 'new', async () => 'missing'), false);
    assert.equal(await shouldReprepareRelease(preparedState, 'old', 'new', async () => 'pending'), false);
  }

  const unexpectedCheck = async () => assert.fail('should wait without evaluating HEAD');
  assert.equal(await shouldReprepareRelease('missing', 'same', 'same', unexpectedCheck), false);
  assert.equal(await shouldReprepareRelease('pending', 'old', 'new', unexpectedCheck), false);
  assert.equal(await shouldReprepareRelease('unconfigured', 'old', 'new', unexpectedCheck), false);
});

const policy = JSON.parse(fs.readFileSync(new URL('../../release-policy.json', import.meta.url), 'utf8'));

const releaseRepo = 'ThanhNguyxnOrg/LayoutLingua';
const previousReleaseSha = 'a'.repeat(40);
const innerReleaseSha = 'b'.repeat(40);
const landedReleaseSha = 'c'.repeat(40);
const unrelatedHeadSha = 'd'.repeat(40);
const mergedReleasePr = {
  merged_at: '2026-12-19T04:40:14Z',
  base: { ref: 'main', repo: { full_name: releaseRepo } },
  head: { ref: RELEASE_BRANCH, sha: innerReleaseSha, repo: { full_name: releaseRepo } },
  body: releasePrMarker(previousReleaseSha, '2.0.4'),
  merge_commit_sha: landedReleaseSha
};

function releaseReconciliationApi(t, {
  head = landedReleaseSha, landedState = 'success', innerState = 'missing',
  pulls = [mergedReleasePr], squash = false, openPulls = [], pullLookupStatus = 200
} = {}) {
  const pendingSha = squash ? landedReleaseSha : innerReleaseSha;
  const decl = { sha: pendingSha, commit: { message: squash ? 'release: v2.0.4 (#99)' : 'release: v2.0.4' } };
  const landed = {
    sha: landedReleaseSha, commit: { message: 'Merge pull request #99' },
    parents: [{ sha: previousReleaseSha }, { sha: innerReleaseSha }]
  };
  const commits = squash ? [decl] : [decl, landed];
  if (head !== landedReleaseSha) commits.push({
    sha: head, commit: { message: 'fix: unrelated follow-up' }, parents: [{ sha: landedReleaseSha }]
  });
  const checks = {
    [innerReleaseSha]: innerState,
    [landedReleaseSha]: landedState,
    [unrelatedHeadSha]: 'success'
  };
  const checkNames = [
    'test (ubuntu-latest) / Test (ubuntu-latest)', 'test (windows-latest) / Test (windows-latest)',
    'test (macos-latest) / Test (macos-latest)', 'verify / Node (Ubuntu)'
  ];
  const request = t.mock.method(globalThis, 'fetch', async (url, options) => {
    const prefix = 'https://api.github.com/repos/' + releaseRepo;
    assert.ok(url.startsWith(prefix), url);
    const route = url.slice(prefix.length);
    const method = options.method;
    if (!route) return Response.json({ default_branch: 'main' });
    if (route === '/git/ref/heads/main') return Response.json({ object: { sha: head } });
    if (route === '/git/matching-refs/tags/v') return Response.json([{ ref: 'refs/tags/v2.0.3' }]);
    if (route === '/compare/v2.0.3...' + policy.repositories.LayoutLingua.baselineSha) return Response.json({ status: 'behind' });
    if (route === '/compare/v2.0.3...' + head) return Response.json({
      commits, total_commits: commits.length, files: [{ filename: 'layoutlingua/_version.py' }, { filename: 'package.json' }]
    });
    if (route.startsWith('/pulls?state=open')) return Response.json(openPulls);
    if (route === '/git/refs/heads/' + RELEASE_BRANCH && method === 'DELETE') return new Response(null, { status: 204 });
    if (route === '/commits/' + pendingSha + '/pulls') return Response.json(pulls, { status: pullLookupStatus });
    const check = route.match(/^\/commits\/([^/]+)\/check-runs\?per_page=100$/);
    if (check) {
      const state = checks[check[1]];
      assert.ok(state, route);
      return Response.json({ check_runs: state === 'missing' ? [] : checkNames.map(name => ({
        name, status: state === 'pending' ? 'in_progress' : 'completed', conclusion: state
      })) });
    }
    if (route.endsWith('/status')) return Response.json({ statuses: [] });
    if (route.startsWith('/contents/CHANGELOG.md?ref=')) return Response.json({
      encoding: 'base64', content: Buffer.from('## [2.0.4]\n\nRelease notes\n').toString('base64')
    });
    if (route.startsWith('/releases?')) return Response.json([]);
    if (route === '/tags?per_page=100&page=1') return Response.json([{ name: 'v2.0.3', commit: { sha: previousReleaseSha } }]);
    if (route.startsWith('/compare/' + previousReleaseSha + '...')) return Response.json({ status: 'ahead', total_commits: 1, commits: [decl] });
    if (route === '/git/ref/tags/v2.0.4' || route === '/releases/tags/v2.0.4') return Response.json({}, { status: 404 });
    if (route === '/git/refs' && method === 'POST') return Response.json({});
    if (route === '/releases' && method === 'POST') return Response.json({ ...JSON.parse(options.body), html_url: 'draft-url' });
    assert.fail('Unexpected request: ' + method + ' ' + route);
  });
  return () => request.mock.calls.map(({ arguments: [url, options] }) => ({
    route: url.slice(('https://api.github.com/repos/' + releaseRepo).length),
    method: options.method, body: options.body && JSON.parse(options.body)
  }));
}

test('release reconciliation uses the verified landed release PR commit', async t => {
  const testEnv = { GH_TOKEN: 'test-token', GITHUB_API_URL: 'https://api.github.com', ORG: 'ThanhNguyxnOrg' };
  const previousEnv = Object.fromEntries(Object.keys(testEnv).map(key => [key, process.env[key]]));
  let runReleaseController;
  try {
    Object.assign(process.env, testEnv);
    ({ runReleaseController } = await import('./release-controller.mjs?reconciliation-test'));
  } finally {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  const reconcile = () => runReleaseController('LayoutLingua', undefined, async () => {});
  const checkedShas = calls => calls.filter(call => call.route.includes('/check-runs?')).map(call => call.route.split('/')[2]);
  const writes = calls => calls.filter(call => call.method !== 'GET' && call.method !== 'DELETE');

  for (const [name, config] of [
    ['no-diff release PR with an unchecked inner commit and green merge commit', {}],
    ['release PR whose merge commit is behind unrelated main HEAD', { head: unrelatedHeadSha, openPulls: [{ number: 100 }] }],
    ['squash-merged release PR whose landed commit carries the release subject', { squash: true }]
  ]) {
    await t.test(name, async sub => {
      const calls = releaseReconciliationApi(sub, config);
      await reconcile();
      assert.deepEqual(checkedShas(calls()), [landedReleaseSha]);
      assert.deepEqual(writes(calls()).map(call => call.route), ['/git/refs', '/releases']);
      assert.deepEqual(writes(calls())[0].body, { ref: 'refs/tags/v2.0.4', sha: landedReleaseSha });
      assert.equal(writes(calls())[1].body.target_commitish, landedReleaseSha);
      if (config.openPulls) assert.ok(calls().every(call => call.method !== 'DELETE'));
    });
  }

  for (const [reason, pulls] of [
    ['absent', []],
    ['unmerged', [{ ...mergedReleasePr, merged_at: null }]],
    ['wrong base branch', [{ ...mergedReleasePr, base: { ...mergedReleasePr.base, ref: 'other' } }]],
    ['wrong base repository', [{ ...mergedReleasePr, base: { ...mergedReleasePr.base, repo: { full_name: 'other/LayoutLingua' } } }]],
    ['wrong release branch', [{ ...mergedReleasePr, head: { ...mergedReleasePr.head, ref: 'other' } }]],
    ['fork release branch', [{ ...mergedReleasePr, head: { ...mergedReleasePr.head, repo: { full_name: 'other/LayoutLingua' } } }]],
    ['missing marker', [{ ...mergedReleasePr, body: null }]],
    ['wrong version marker', [{ ...mergedReleasePr, body: releasePrMarker(previousReleaseSha, '2.0.5') }]],
    ['wrong PR head SHA', [{ ...mergedReleasePr, head: { ...mergedReleasePr.head, sha: unrelatedHeadSha } }]],
    ['merge SHA outside compared history', [{ ...mergedReleasePr, merge_commit_sha: 'e'.repeat(40) }]],
    ['unrelated HEAD claimed as merge SHA', [{ ...mergedReleasePr, merge_commit_sha: unrelatedHeadSha }]]
  ]) {
    await t.test('does not use green HEAD when PR evidence is ' + reason, async sub => {
      const calls = releaseReconciliationApi(sub, { pulls, head: unrelatedHeadSha, innerState: 'pending' });
      await reconcile();
      assert.deepEqual(checkedShas(calls()), [innerReleaseSha]);
      assert.deepEqual(writes(calls()), []);
    });
  }

  for (const landedState of ['pending', 'failure']) {
    await t.test('waits for ' + landedState + ' landed checks instead of using green inner checks', async sub => {
      const calls = releaseReconciliationApi(sub, { landedState, innerState: 'success' });
      await reconcile();
      assert.deepEqual(checkedShas(calls()), [landedReleaseSha]);
      assert.deepEqual(writes(calls()), []);
    });
  }

  await t.test('fails closed when the PR lookup errors', async sub => {
    const calls = releaseReconciliationApi(sub, { pullLookupStatus: 403 });
    await assert.rejects(reconcile(), /Release reconciliation was incomplete: LayoutLingua: GitHub API request failed/);
    assert.deepEqual(checkedShas(calls()), []);
    assert.deepEqual(writes(calls()), []);
  });
});

test('release commit reuses the parent tree when the prepared files are already current', async () => {
  const request = test.mock.fn(async path => {
    if (path.endsWith('/commits/current')) return { tree: { sha: 'existing-tree' } };
    if (path.endsWith('/git/commits')) return { sha: 'new-commit' };
    if (path.endsWith('/git/refs/heads/main')) return {};
    assert.fail(`Unexpected request ${path}`);
  });

  const message = 'chore(release): prepare v0.2.0';
  assert.equal(await createCommit('org/project', 'main', 'current', [], message, request), 'new-commit');
  assert.equal(request.mock.callCount(), 3);
  const [, commit, advanceRef] = request.mock.calls;
  assert.equal(commit.arguments[1].body.tree, 'existing-tree');
  assert.deepEqual(commit.arguments[1].body.parents, ['current']);
  assert.equal(commit.arguments[1].body.message, message);
  assert.deepEqual(advanceRef.arguments[1], { method: 'PATCH', body: { sha: 'new-commit', force: false } });
});

test('Conventional Commit types map to the configured SemVer levels', () => {
  assert.equal(classifyConventionalCommit('feat(ui): add palette switch').level, 'minor');
  assert.equal(classifyConventionalCommit('fix: guard empty file').level, 'patch');
  assert.equal(classifyConventionalCommit('feat!: remove legacy config').level, 'major');
  assert.equal(classifyConventionalCommit('refactor: simplify module'), null);
  assert.equal(classifyConventionalCommit('chore: update docs'), null);
  assert.equal(classifyConventionalCommit('fix(release): repair publisher').level, 'patch');
  assert.equal(classifyConventionalCommit('feat(release): v0.1.0 readiness').level, 'minor');
  assert.equal(classifyConventionalCommit('chore(release): prepare v0.1.0'), null);
  assert.equal(classifyConventionalCommit('feat(ci): adopt shared workflow'), null);
  assert.equal(classifyConventionalCommit('fix(build): update compiler contract'), null);
  assert.equal(classifyConventionalCommit('fix(docs): correct install guide'), null);
  assert.equal(classifyConventionalCommit('feat(meta): update repository metadata'), null);
  assert.equal(classifyConventionalCommit('feat: change auth\n\nBREAKING CHANGE: old tokens are rejected').level, 'major');
});


test('an unprefixed desktop redesign still prepares a patch release', async () => {
  const comparison = {
    files: [{ filename: 'apps/desktop/src/App.tsx' }, { filename: 'README.md' }],
    commits: [
      { commit: { message: 'Redesign the desktop workbench and harden evidence exports' } },
      { commit: { message: 'docs: show the Workbench preview at the top of the README' } }
    ]
  };
  const request = test.mock.fn();
  assert.equal(bumpSemver('0.1.0', await releaseLevelForChanges('org/MobiTether', comparison, {}, request)), '0.1.1');
  assert.equal(request.mock.callCount(), 0);
  for (const message of ['docs: update example', 'chore: update CLI', 'refactor: reorganize CLI', 'fix: guard empty argument']) {
    assert.equal(await releaseLevelForChanges('org/project', { ...comparison, commits: [{ commit: { message } }] }, {}, request), 'patch');
  }
});

test('non-core changes do not release even if titled as a feature', async () => {
  const comparison = {
    files: ['README.md', 'crates/cli/README.md', 'apps/desktop/docs/guide.html', '.github/workflows/ci.yml',
      '.gitignore', 'LICENSE', 'crates/cli/LICENSE.txt', 'assets/demo/workbench.gif', 'docs/screenshot.png',
      'assets/screenshots/preview.webp'].map(filename => ({ filename })),
    commits: [{ sha: 'feature', commit: { message: 'feat: update docs and CI' } }]
  };
  const request = test.mock.fn();
  assert.equal(await releaseLevelForChanges('org/project', comparison, {}, request), null);
  assert.equal(request.mock.callCount(), 0);
});

test('git-account-switcher v1.0.1 package metadata sync does not trigger a release', async () => {
  const repository = 'ThanhNguyxnOrg/git-account-switcher';
  const comparison = {
    files: [
      { filename: 'Formula/gswitch.rb', status: 'modified' },
      { filename: 'bucket/gswitch.json', status: 'modified' }
    ],
    commits: [
      { commit: { message: 'Merge pull request #7 from ThanhNguyxnOrg/thanhnguyxnagent/release' } },
      { commit: { message: 'chore: gswitch v1.0.1' } },
      { commit: { message: 'chore: gswitch v1.0.1' } }
    ]
  };
  const request = test.mock.fn();
  assert.equal(await releaseLevelForChanges(repository, comparison, {}, request), null);
  assert.equal(await releaseLevelForChanges(repository, {
    files: [...comparison.files, { filename: 'bin/git-account-switcher', status: 'modified' }],
    commits: [...comparison.commits, { commit: { message: 'chore: improve account switching' } }]
  }, {}, request), 'patch');
  assert.equal(await releaseLevelForChanges(repository, comparison, { ignoredPaths: ['bucket/**'] }, request), 'patch');
  assert.equal(request.mock.callCount(), 0);
});

test('Scoop and WinGet manifest paths are ignored by default', async () => {
  const comparison = {
    files: ['scoop/gswitch.json', 'winget/gswitch.yaml', 'winget/gswitch/gswitch.installer.yml'].map(filename => ({ filename })),
    commits: [{ commit: { message: 'chore: sync published package metadata' } }]
  };
  assert.equal(await releaseLevelForChanges('org/project', comparison, {}), null);
});

test('only core conventional changes can raise the patch bump', async () => {
  const comparison = {
    files: [{ filename: 'src/server.js' }, { filename: 'docs/guide.html' }],
    commits: [
      { sha: 'breaking-docs', commit: { message: 'feat!: reorganize documentation' } },
      { sha: 'feature', commit: { message: 'feat: add server' } }
    ]
  };
  const request = test.mock.fn(async path => ({ files: [{ filename: path.includes('/feature?') ? 'src/server.js' : 'docs/guide.html' }] }));
  assert.equal(await releaseLevelForChanges('org/project', comparison, {}, request), 'minor');
  assert.deepEqual(request.mock.calls.map(call => call.arguments[0]), [
    '/repos/org/project/commits/breaking-docs?per_page=100&page=1',
    '/repos/org/project/commits/feature?per_page=100&page=1'
  ]);
  comparison.commits[1].commit.message = 'fix: guard empty argument';
  assert.equal(await releaseLevelForChanges('org/project', comparison, {}, request), 'patch');
  comparison.commits[1].commit.message = 'feat!: remove old server';
  assert.equal(await releaseLevelForChanges('org/project', comparison, {}, request), 'major');
});

test('repository overrides replace default ignores and renames retain both paths', async () => {
  const comparison = {
    files: [{ filename: 'docs/example.js', previous_filename: 'src/example.js' }],
    commits: [{ commit: { message: 'Move obsolete example out of the runtime' } }]
  };
  assert.equal(await releaseLevelForChanges('org/project', comparison, {}), 'patch');
  assert.equal(await releaseLevelForChanges('org/project', comparison, { ignoredPaths: ['docs/**', 'src/**'] }), null);
  assert.equal(await releaseLevelForChanges('org/project', comparison, { ignoredPaths: ['src/**'] }), 'patch');
});

test('look past the first page of a feature commit to find a core file', async () => {
  const comparison = {
    files: [{ filename: 'src/server.js' }],
    commits: [{ sha: 'feature', commit: { message: 'feat: add server' } }]
  };
  const request = test.mock.fn(async path => ({ files: path.endsWith('page=1')
    ? Array.from({ length: 100 }, (_, i) => ({ filename: `docs/${i}.md` }))
    : [{ filename: 'src/server.js' }]
  }));
  assert.equal(await releaseLevelForChanges('org/project', comparison, {}, request), 'minor');
  assert.equal(request.mock.callCount(), 2);
});

test('release notes preserve conventional sections and append other changes in input order', () => {
  const messages = [
    'Fix multilingual prose detection, Argos routes, and translation chunking (#68)',
    'feat(ui): add palette (#69)',
    'fix: repair import (#70)',
    'chore: refresh dependencies (#71)',
    'revert: undo regression',
    'feat!: remove legacy API'
  ];
  const commits = messages.map((message, index) => ({ sha: String(index).repeat(40), commit: { message } }));
  const entry = (subject, index) => '- ' + subject + ' ([' + String(index).repeat(7) +
    '](https://github.com/org/project/commit/' + String(index).repeat(40) + '))';
  const notes = makeReleaseNotes(commits, 'org/project');
  assert.equal(notes, [
    '### Breaking Changes\n\n' + entry('remove legacy API', 5),
    '### Features\n\n' + entry('add palette (#69)', 1),
    '### Bug Fixes and Performance\n\n' + entry('repair import (#70)', 2),
    '### Reverts\n\n' + entry('undo regression', 4),
    '### Other changes\n\n' + entry(messages[0], 0) + '\n' + entry(messages[3], 3)
  ].join('\n\n'));
  const changelog = insertChangelogSection('', '1.2.0', '2026-11-23', notes);
  assert.equal(releaseNotesFromChangelog(changelog, '1.2.0'), notes);
  assert.match(releaseBodyFromChangelog(changelog, '1.2.0'), /Fix multilingual prose detection/);
});

test('release scope features appear in release notes while release preparation stays excluded', () => {
  const notes = makeReleaseNotes([
    { message: 'feat(release): v0.1.0 readiness', sha: 'abcdef123456' },
    { message: 'chore(release): prepare v0.1.0', sha: '123456abcdef' }
  ], 'org/project');
  assert.match(notes, /^### Features\n\n- v0\.1\.0 readiness/);
  assert.doesNotMatch(notes, /prepare v0\.1\.0/);
});

test('other changes exclude release intents and merge noise and omit empty sections', () => {
  const messages = [
    '', '  ', 'release: v1.2.0', 'release: 1.2.0-rc.1 (#12)',
    'chore(release): prepare v1.2.0 (#13)\n\nRelease notes',
    "Merge branch 'main'", 'Merge pull request #14 from org/topic',
    "Merge remote-tracking branch 'origin/main'"
  ];
  const commits = messages.map(message => ({ message, sha: 'abcdef123456' }));
  assert.equal(makeReleaseNotes(commits, 'org/project'), '');
  assert.equal(makeReleaseNotes([], 'org/project'), '');
  const fix = { message: 'fix: repair runtime', sha: '123456789abc' };
  assert.equal(makeReleaseNotes([...commits, fix], 'org/project'),
    '### Bug Fixes and Performance\n\n- repair runtime ([1234567](https://github.com/org/project/commit/123456789abc))');
});

test('other changes do not affect release eligibility or bump level', () => {
  const commits = ['Improve documentation (#72)', 'chore: refresh dependencies',
    'fix(docs): clarify setup', 'refactor: simplify parser', 'chore(release): refresh publishing']
    .map(message => ({ message, sha: 'abcdef123456' }));
  assert.equal(highestReleaseLevel(commits), null);
  const notes = makeReleaseNotes(commits, 'org/project');
  assert.match(notes, /^### Other changes\n/);
  for (const commit of commits) assert.ok(notes.includes(commit.message));
  assert.equal(highestReleaseLevel([...commits, { message: 'fix: repair runtime' }]), 'patch');
  assert.equal(highestReleaseLevel([...commits, { message: 'feat: add runtime' }]), 'minor');
});

test('release notes are extracted from the exact generated changelog section', () => {
  const changelog = [
    '# Changelog',
    '',
    '## [1.2.0] - 2026-11-09',
    '',
    '### Features',
    '',
    '- Add a new view.',
    '',
    '## [1.1.0] - 2026-10-01',
    '',
    'Old release.',
    ''
  ].join('\n');
  const notes = releaseNotesFromChangelog(changelog, '1.2.0');
  assert.match(notes, /### Features/);
  assert.match(notes, /Add a new view/);
  assert.doesNotMatch(notes, /Old release/);
});

test('release publication requires the exact version changelog section', () => {
  const changelog = ['# Changelog', '', '## [1.4.0] - 2026-11-14', '', '### Features', '', '- Add platform-aware packaging.', ''].join('\n');
  assert.match(releaseBodyFromChangelog(changelog, '1.4.0'), /Add platform-aware packaging/);
  assert.throws(
    () => releaseBodyFromChangelog(changelog, '1.3.9'),
    /has no release section for version 1.3.9/
  );
});

test('SemVer bump is deterministic', () => {
  assert.equal(bumpSemver('1.2.3', 'patch'), '1.2.4');
  assert.equal(bumpSemver('1.2.3', 'minor'), '1.3.0');
  assert.equal(bumpSemver('1.2.3', 'major'), '2.0.0');
});

test('CyberCore first feature release starts at v0.1.0', () => {
  const cyberCore = selectReleaseEntries('CyberCore')[0][1];
  assert.equal(cyberCore.initialVersion, '0.0.0');
  assert.equal(bumpSemver(cyberCore.initialVersion, 'minor'), '0.1.0');
});

test('highest release level selects the strongest commit', () => {
  assert.equal(highestReleaseLevel([{ message: 'fix: repair parser' }, { message: 'feat: add export' }]), 'minor');
  assert.equal(highestReleaseLevel([{ message: 'feat: add export' }, { message: 'fix!: break old parser' }]), 'major');
});

test('changelog section is inserted before previous releases without deleting content', () => {
  const original = '# Changelog\n\n## [Unreleased]\n\n## [1.0.0] - 2026-01-01\n\nOld release.\n';
  const updated = insertChangelogSection(original, '1.1.0', '2026-11-09', '### Features\n\n- Add export.');
  assert.match(updated, /## \[1.1.0\] - 2026-11-09/);
  assert.match(updated, /## \[1.0.0\] - 2026-01-01/);
  assert.match(updated, /Old release\./);
  assert.match(updated, /## \[Unreleased\]/);
});

test('every centrally managed version-file pattern compiles and updates its version', () => {
  const fixtures = {
    'ClipForge/CMakeLists.txt': 'project(ClipForge VERSION 0.2.0 LANGUAGES CXX)\n',
    'LayoutLingua/pyproject.toml': 'version = "2.0.0"\n',
    'LayoutLingua/layoutlingua/_version.py': '__version__ = "2.0.0"\n',
    'LayoutLingua/README.md': '# 🚀 LayoutLingua v2.0.0 🌟\n\n<img src="https://img.shields.io/badge/Version-2.0.0-0D9488?style=for-the-badge" alt="Version 2.0.0" />\n',
    'LayoutLingua/src/components/CreditsModal.tsx': "const APP_VERSION = '2.0.0'\n",
    'LayoutLingua/docs/API_REFERENCE.md': '{ "status": "ok", "version": "2.1.0", "engine": "PyMuPDF" }\n',
    'PurgeKit/src-tauri/Cargo.toml': 'version = "1.3.0"\n',
    'Locsight/src-tauri/Cargo.toml': 'version = "2.2.0"\n',
    'cogmint/src-tauri/Cargo.toml': 'version = "2.0.0"\n',
    'MobiTether/Cargo.toml': '[workspace.package]\nversion = "0.1.0"\n',
    'MobiTether/apps/desktop/src-tauri/Cargo.toml': '[package]\nversion = "0.1.0"\n',
    'git-account-switcher/bin/git-account-switcher': 'SCRIPT_VERSION="1.0.0"\n',
    'git-account-switcher/bin/git-account-switcher.ps1': '$SCRIPT_VERSION = "1.0.0"\n',
    'git-account-switcher/README.md': "The examples pin `v1.0.0`;\n    $tag = 'v1.0.0'\n  tag='v1.0.0'\n",
    'blendops/scripts/install-skills.mjs': "export const INSTALLER_VERSION = '1.0.0';\n",

    'research-paper-writing/SKILL.md': 'metadata:\n  version: "0.2.0"\n',

    'agent-method-kit/CHANGELOG.md': '# Changelog\n\n## 0.1.0 - 2026-12-30\n',
    'research-paper-writing/README.md': 'Version `0.2.0`.\n',
    'CyberCore/pyproject.toml': 'version = "0.1.0"\n',
    'CyberCore/src/cybercore/__init__.py': '__version__ = "0.1.0"\n',
    'CyberCore/src/cybercore/core/config.py': 'docker_image: str = "ghcr.io/thanhnguyxnorg/cybercore-worker:0.1.0"\n',
    'CyberCore/src/cybercore/runtime/docker.py': 'image: str = "ghcr.io/thanhnguyxnorg/cybercore-worker:0.1.0"\n'
  };
  for (const [repo, rule] of Object.entries(policy.repositories)) {
    for (const file of rule.versionFiles || []) {
      if (file.kind !== 'regex') continue;
      const key = repo + '/' + file.path;
      const fixture = fixtures[key];
      assert.ok(fixture, 'fixture must exist for ' + key);
      assert.doesNotThrow(() => new RegExp(file.pattern, 'm'), key + ' regex must compile');
      const updated = applyVersionFile(file, fixture, '9.8.7');
      assert.match(updated, /9\.8\.7/, key + ' must contain the new version');
      assert.doesNotMatch(updated, /(?:0\.2\.0|2\.0\.0|1\.3\.0|1\.0\.0)/, key + ' must not retain the old version');
      if (repo === 'CyberCore') {
        assert.equal(updated, fixture.replace('0.1.0', '9.8.7'), key + ' must replace the complete old version exactly');
      }
    }
  }
});

test('JSON version paths preserve the project manifest while updating configured values', () => {
  const purge = policy.repositories.PurgeKit.versionFiles;
  const fixture = { package: '{"version":"1.3.0","name":"purgekit"}\n', tauri: '{"version":"1.3.0","productName":"PurgeKit"}\n' };
  const packageFile = applyVersionFile(purge[0], fixture.package, '1.4.0');
  const tauriFile = applyVersionFile(purge[1], fixture.tauri, '1.4.0');
  assert.equal(JSON.parse(packageFile).version, '1.4.0');
  assert.equal(JSON.parse(packageFile).name, 'purgekit');
  assert.equal(JSON.parse(tauriFile).version, '1.4.0');
  assert.equal(JSON.parse(tauriFile).productName, 'PurgeKit');
});

test('LayoutLingua release policy keeps package, lock, README, credits and API versions aligned', () => {
  const files = policy.repositories.LayoutLingua.versionFiles;
  assert.equal(new Set(files.map(file => file.path)).size, files.length);
  const fixtures = {
    'pyproject.toml': 'version = "2.0.0"\n',
    'layoutlingua/_version.py': '__version__ = "2.0.0"\n',
    'package.json': '{"name":"layoutlingua","version":"2.0.0","dependencies":{"example":"2.0.0"}}',
    'package-lock.json': '{"version":"2.0.0","packages":{"":{"name":"layoutlingua","version":"2.0.0"},"node_modules/example":{"version":"2.0.0"}}}',
    'README.md': '# 🚀 LayoutLingua v2.0.0 🌟\n\n<img src="https://img.shields.io/badge/Version-2.0.0-0D9488?style=for-the-badge" alt="Version 2.0.0" />\n\nNode.js >= 22.0.0\n',
    'src/components/CreditsModal.tsx': "const APP_VERSION = '2.0.0'\n",
    'docs/API_REFERENCE.md': '{ "status": "ok", "version": "2.1.0", "engine": "PyMuPDF" }\n'
  };
  for (const version of ['2.0.1', '2.1.0-rc.1', '2.1.0']) {
    for (const file of files) fixtures[file.path] = applyVersionFile(file, fixtures[file.path], version);
    const pkg = JSON.parse(fixtures['package.json']);
    const lock = JSON.parse(fixtures['package-lock.json']);
    assert.equal(pkg.version, version);
    assert.equal(pkg.dependencies.example, '2.0.0');
    assert.equal(lock.version, version);
    assert.equal(lock.packages[''].version, version);
    assert.equal(lock.packages['node_modules/example'].version, '2.0.0');
    assert.ok(fixtures['README.md'].includes('# 🚀 LayoutLingua v' + version + ' 🌟'));
    assert.ok(fixtures['README.md'].includes('badge/Version-' + version + '-0D9488?style=for-the-badge'));
    assert.ok(fixtures['README.md'].includes('alt="Version ' + version + '"'));
    assert.ok(fixtures['README.md'].includes('Node.js >= 22.0.0'));
    assert.equal(fixtures['src/components/CreditsModal.tsx'], "const APP_VERSION = '" + version + "'\n");
    assert.equal(JSON.parse(fixtures['docs/API_REFERENCE.md']).version, version);
  }
  for (const file of files.filter(file => file.kind === 'regex')) {
    assert.throws(() => applyVersionFile(file, '', '2.0.1'), /Version pattern did not match/);
  }
});

test('only the newest unpublished draft per version is eligible for publication', () => {
  const olderDraft = { id: 1, tag_name: 'v1.1.1', draft: true, created_at: '2026-11-09T10:00:00Z' };
  const newerDraft = { id: 2, tag_name: 'v1.1.1', draft: true, created_at: '2026-11-10T10:00:00Z' };
  const published = { id: 3, tag_name: 'v1.1.1', draft: false };
  assert.deepEqual(pendingDraftReleases([olderDraft]), [olderDraft]);
  assert.deepEqual(pendingDraftReleases([olderDraft, newerDraft]), [newerDraft]);
  assert.deepEqual(pendingDraftReleases([olderDraft, published]), []);
  assert.deepEqual(pendingDraftReleases([{ id: 4, tag_name: 'untagged-abc', draft: true }]), []);
});

test('required release assets are verified by name and version placeholders', () => {
  const tag = 'v1.2.3';
  const manifest = ['app-{tag}.zip', 'checksums.txt', 'App-{version}.dmg'];
  const assets = [
    { name: 'app-v1.2.3.zip', state: 'uploaded' },
    { name: 'checksums.txt', state: 'uploaded' },
    { name: 'App-1.2.3.dmg', state: 'uploaded' }
  ];
  assert.deepEqual(missingRequiredAssets(assets, manifest, tag), []);
  assert.deepEqual(missingRequiredAssets(assets.slice(0, 2), manifest, tag), ['App-1.2.3.dmg']);
  assert.deepEqual(missingRequiredAssets([{ name: 'app-v1.2.3.zip', state: 'new' }], ['app-{tag}.zip'], tag), ['app-v1.2.3.zip']);
});


test('orphan release recovery copies only manifest assets and deletes only after digest-verified mirroring', () => {
  const source = [
    { id: 1, name: 'app-v1.2.3.zip', state: 'uploaded', size: 10, digest: 'sha256:app' },
    { id: 2, name: 'checksums.txt', state: 'uploaded', size: 20, digest: 'sha256:sum' }
  ];
  const required = ['app-{tag}.zip', 'checksums.txt'];
  const plan = planOrphanAssetRecovery(source, [], required, 'v1.2.3');
  assert.deepEqual(plan.copy.map(asset => asset.name), ['app-v1.2.3.zip', 'checksums.txt']);
  assert.deepEqual(plan.missing, []);
  assert.equal(plan.safeToDelete, false);

  const mirrored = planOrphanAssetRecovery(source, source.map(asset => ({ ...asset })), required, 'v1.2.3');
  assert.equal(mirrored.safeToDelete, true);
});

test('orphan release recovery refuses mismatched or unexpected assets', () => {
  const source = [
    { name: 'app-v1.2.3.zip', state: 'uploaded', size: 10, digest: 'sha256:source' },
    { name: 'unlisted-debug.zip', state: 'uploaded', size: 4, digest: 'sha256:debug' }
  ];
  const conflictingDestination = [
    { name: 'app-v1.2.3.zip', state: 'uploaded', size: 10, digest: 'sha256:other' }
  ];
  const conflict = planOrphanAssetRecovery(source, conflictingDestination, ['app-{tag}.zip'], 'v1.2.3');
  assert.deepEqual(conflict.conflicts, ['app-v1.2.3.zip']);
  assert.equal(conflict.safeToDelete, false);

  const extra = planOrphanAssetRecovery(source, [source[0]], ['app-{tag}.zip'], 'v1.2.3');
  assert.equal(extra.safeToDelete, false);
});

test('orphan release recovery fails closed when no asset manifest exists', () => {
  const plan = planOrphanAssetRecovery(
    [{ name: 'app.zip', state: 'uploaded', size: 10, digest: 'sha256:app' }],
    [],
    [],
    'v1.2.3'
  );
  assert.equal(plan.safeToDelete, false);
});

test('release check policy receives changed-file context when paths are configured', () => {
  const checks = [{name:'Test (ubuntu-latest)',paths:['layoutlingua/**']}];
  assert.deepEqual(changedFilesForPolicy({files:[{filename:'layoutlingua/_version.py'},{filename:'CHANGELOG.md'}]},checks),['layoutlingua/_version.py','CHANGELOG.md']);
  assert.equal(changedFilesForPolicy({files:[]},['Lint']),undefined);
  assert.equal(changedFilesForPolicy({files:Array.from({length:300},()=>({filename:'layoutlingua/x.py'}))},checks),undefined);
});

test('release matching trusts tag_name and actual tag identity, not a stale untagged html_url slug', () => {
  assert.equal(releaseMatchesTag({tag_name:'v1.1.2',html_url:'https://github.com/owner/repo/releases/tag/untagged-abc'},'v1.1.2'),true);
  assert.equal(releaseMatchesTag({tag_name:'v1.1.1',html_url:'https://github.com/owner/repo/releases/tag/v1.1.2'},'v1.1.2'),false);
});

test('release collection fallback reuses the exact draft when tag lookup returns 404', () => {
  const exactDraft = {
    id: 440246458,
    tag_name: 'v1.1.1',
    html_url: 'https://github.com/owner/repo/releases/tag/untagged-e3ee0aa97d6964c6b5df',
    draft: true,
    created_at: '2026-11-10T10:56:03Z'
  };
  assert.equal(selectReleaseByTag([exactDraft, { id: 9, tag_name: 'v1.1.10', draft: true }], 'v1.1.1').id, 440246458);
  assert.equal(selectReleaseByTag([{ id: 10, tag_name: 'v1.1.1', draft: false }, exactDraft], 'v1.1.1').id, 10);
  assert.equal(selectReleaseByTag([{ id: 11, tag_name: 'v1.1.10', draft: true }], 'v1.1.1'), null);
});

test('legacy untagged drafts are reused only when name and target SHA identify the exact release', () => {
  const targetSha = 'a'.repeat(40);
  const releases = [
    { id: 1, tag_name: 'untagged-e3ee0aa97d6964c6b5df', name: 'WriteCanvas v1.1.1', target_commitish: targetSha, draft: true },
    { id: 2, tag_name: 'untagged-bbbb1111222233334444', name: 'WriteCanvas v1.1.1', target_commitish: 'b'.repeat(40), draft: true },
    { id: 3, tag_name: 'untagged-cccc1111222233334444', name: 'WriteCanvas v1.1.1', target_commitish: targetSha, draft: false },
    { id: 4, tag_name: 'untagged-dddd1111222233334444', name: 'Other release', target_commitish: targetSha, draft: true }
  ];
  assert.equal(selectOrphanDraftForTag(releases, 'v1.1.1', targetSha, 'WriteCanvas v1.1.1').id, 1);
  const sha256Target = 'b'.repeat(64);
  const sha256Draft = {
    id: 5, tag_name: 'untagged-eeee1111222233334444',
    name: 'WriteCanvas v1.1.1', target_commitish: sha256Target, draft: true
  };
  assert.equal(selectOrphanDraftForTag([sha256Draft], 'v1.1.1', sha256Target, 'WriteCanvas v1.1.1').id, 5);
  assert.equal(selectOrphanDraftForTag(releases, 'v1.1.1', 'not-a-sha', 'WriteCanvas v1.1.1'), null);
  assert.equal(selectOrphanDraftForTag(releases, 'v1.1.1', targetSha, 'Wrong name'), null);
});

test('release PR preparation proceeds on success or pending HEAD CI while blocking failure and missing', () => {
  assert.equal(shouldPrepareFromHeadCheck('success'), true);
  assert.equal(shouldPrepareFromHeadCheck('pending'), true);
  assert.equal(shouldPrepareFromHeadCheck('failure'), false);
  assert.equal(shouldPrepareFromHeadCheck('missing'), false);
});



test('required check lookup paginates beyond the first 100 check runs', async () => {
  const requiredNames = [
    'verify (ubuntu-latest, Python 3.13)',
    'Build and smoke-test Python distributions'
  ];
  const firstPage = Array.from({ length: 100 }, (_, index) => ({
    id: index + 1,
    name: 'unrelated check ' + index,
    status: 'completed',
    conclusion: 'success',
    started_at: '2026-12-31T13:50:00Z'
  }));
  const secondPage = requiredNames.map((name, index) => ({
    id: 101 + index,
    name,
    status: 'completed',
    conclusion: 'success',
    started_at: '2026-12-31T13:50:24Z'
  }));
  const request = test.mock.fn(async url => {
    if (url.endsWith('?per_page=100')) return { total_count: 102, check_runs: firstPage };
    if (url.endsWith('&page=2')) return { total_count: 102, check_runs: secondPage };
    throw new Error('Unexpected check-run page: ' + url);
  });

  const checks = await listAllCheckRuns('org/project', 'a'.repeat(40), request);

  assert.equal(request.mock.calls.length, 2);
  assert.deepEqual(
    request.mock.calls.map(call => call.arguments[0]),
    [
      '/repos/org/project/commits/' + 'a'.repeat(40) + '/check-runs?per_page=100',
      '/repos/org/project/commits/' + 'a'.repeat(40) + '/check-runs?per_page=100&page=2'
    ]
  );
  assert.deepEqual(checks.slice(-2).map(check => check.name), requiredNames);
});

test('initialVersion floor beats stale tag and cancelled-check reprepare target', () => {
  const rule = { initialVersion: '3.0.0', baselineSha: 'base' };
  assert.equal(initialVersionFloor('v2.4.0', rule, 'base'), '3.0.0');
  assert.equal(nextReleaseVersion('v2.4.0', rule, 'base', 'minor'), '3.0.0');
  assert.equal(nextReleaseVersion('v2.4.0', rule, 'v2.4.0', 'minor'), '2.5.0');
  assert.equal(nextReleaseVersion(null, { initialVersion: '0.0.0' }, null, 'minor'), '0.1.0');
});
