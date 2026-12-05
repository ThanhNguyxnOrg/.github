import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  MANAGED_MARKER,
  assertOnboardingSuccess,
  decideWorkflowWrite,
  isEligibleRepository,
  normalizeTargetRepository,
  ensureRepositoryAutoMerge,
  onboardRepositories,
  renderDependabotConfig
} from './agent-onboard.mjs';

const quietLog = { log() {}, warn() {} };

function mockOnboardingApi(repo, { files = new Map(), tree = [], readBlob, archived, refError, moveBranch } = {}) {
  const requests = [];
  const blobs = new Map();
  let revision = 0;
  let pendingTree;
  const branch = repo.default_branch;
  const prefix = '/repos/' + repo.full_name;
  const fetchImpl = async (url, options) => {
    const { pathname, searchParams } = new URL(url);
    const { method } = options;
    const body = options.body ? JSON.parse(options.body) : null;
    requests.push({ path: pathname, method, body });
    if (pathname === '/orgs/ThanhNguyxnOrg/repos') return Response.json(archived ? [repo, archived] : [repo]);
    if (pathname === prefix) return Response.json(repo);
    assert.ok(pathname.startsWith(prefix + '/'), pathname);
    const path = pathname.slice(prefix.length);
    if (path === '/git/ref/heads/' + branch) {
      return Response.json({ object: { sha: moveBranch && pendingTree ? 'other-head' : 'head-' + revision } });
    }
    if (path === '/git/commits/head-' + revision) return Response.json({ tree: { sha: 'tree-' + revision } });
    if (path.startsWith('/contents/')) {
      assert.equal(method, 'GET');
      assert.equal(searchParams.get('ref'), 'head-' + revision);
      const name = path.slice('/contents/'.length);
      return files.has(name) ? Response.json({
        encoding: 'base64',
        content: Buffer.from(files.get(name)).toString('base64')
      }) : Response.json({}, { status: 404 });
    }
    if (path === '/git/trees/tree-' + revision) {
      assert.equal(searchParams.get('recursive'), '1');
      return Response.json({ tree });
    }
    if (path.startsWith('/git/blobs/')) return readBlob(path.slice('/git/blobs/'.length));
    if (path === '/git/blobs' && method === 'POST') {
      const sha = 'blob-' + blobs.size;
      assert.equal(body.encoding, 'base64');
      blobs.set(sha, Buffer.from(body.content, 'base64').toString('utf8'));
      return Response.json({ sha });
    }
    if (path === '/git/trees' && method === 'POST') {
      assert.equal(body.base_tree, 'tree-' + revision);
      pendingTree = body.tree;
      return Response.json({ sha: 'tree-' + (revision + 1) });
    }
    if (path === '/git/commits' && method === 'POST') {
      assert.deepEqual(body.parents, ['head-' + revision]);
      assert.equal(body.tree, 'tree-' + (revision + 1));
      return Response.json({ sha: 'head-' + (revision + 1) });
    }
    if (path === '/git/refs/heads/' + branch && method === 'PATCH') {
      assert.deepEqual(body, { sha: 'head-' + (revision + 1), force: false });
      if (refError) return Response.json({ message: refError.message }, { status: refError.status });
      for (const { path, sha } of pendingTree) {
        if (sha === null) files.delete(path);
        else files.set(path, blobs.get(sha));
      }
      revision += 1;
      return Response.json({});
    }
    throw new Error('Unexpected request: ' + method + ' ' + url);
  };
  return {
    fetchImpl,
    requests,
    writes: () => requests.filter(request => request.method !== 'GET'),
    commits: () => requests.filter(request => request.path.endsWith('/git/commits'))
  };
}

test('onboarding only targets active non-fork repositories owned by the organization', () => {
  const base = {
    name: 'demo',
    full_name: 'ThanhNguyxnOrg/demo',
    owner: { login: 'ThanhNguyxnOrg' },
    default_branch: 'main',
    archived: false,
    fork: false
  };
  assert.equal(isEligibleRepository(base), true);
  assert.equal(isEligibleRepository({ ...base, archived: true }), false);
  assert.equal(isEligibleRepository({ ...base, fork: true }), false);
  assert.equal(isEligibleRepository({ ...base, owner: { login: 'someone-else' } }), false);
  assert.equal(isEligibleRepository({ ...base, default_branch: null }), false);
  assert.equal(isEligibleRepository(base, 'ThanhNguyxnOrg', ['demo']), false);
});

test('onboarding creates missing workflows, leaves custom workflows untouched, and updates only managed files', () => {
  const desired = MANAGED_MARKER + '\nname: managed\n';
  const managed = Buffer.from(MANAGED_MARKER + '\nname: old\n').toString('base64');
  const custom = Buffer.from('# user-owned workflow\nname: custom\n').toString('base64');
  assert.equal(decideWorkflowWrite(null, desired), 'create');
  assert.equal(decideWorkflowWrite({ encoding: 'base64', content: Buffer.from(desired).toString('base64') }, desired), 'unchanged');
  assert.equal(decideWorkflowWrite({ encoding: 'base64', content: managed }, desired), 'update');
  assert.equal(decideWorkflowWrite({ encoding: 'base64', content: custom }, desired), 'conflict');
});

test('onboarding writes all managed templates to each eligible default branch', async () => {
  const repo = {
    name: 'demo',
    full_name: 'ThanhNguyxnOrg/demo',
    owner: { login: 'ThanhNguyxnOrg' },
    default_branch: 'trunk',
    archived: false,
    fork: false
  };
  const files = new Map([['CODEOWNERS', '* @example/team' + '\n']]);
  const api = mockOnboardingApi(repo, { files });

  const summary = await onboardRepositories({
    token: 'test-token',
    organization: 'ThanhNguyxnOrg',
    fetchImpl: api.fetchImpl,
    codeowners: '# Central CODEOWNERS\n',
    log: quietLog
  });

  assert.deepEqual(summary, {
    repositories: 1,
    created: 5,
    updated: 0,
    unchanged: 0,
    warned: 0,
    conflicts: 0,
    failed: 0,
    settingsUpdated: 0,
    settingsUnchanged: 0,
    settingsSkipped: 1,
    settingsFailed: 0,
    skipped: 0
  });
  assert.equal(api.commits().length, 1);
  assert.equal(api.commits()[0].body.message, 'chore: sync ThanhNguyxnAgent managed files');
  assert.deepEqual(api.writes().map(({ method }) => method), ['POST', 'POST', 'POST', 'POST', 'POST', 'POST', 'POST', 'PATCH']);
  assert.equal(files.size, 5);
  assert.ok(!files.has('CODEOWNERS'));
  assert.equal(files.get('.github/CODEOWNERS'), '# Central CODEOWNERS\n');
  assert.equal(files.get('.github/dependabot.yml'), renderDependabotConfig([]));
  assert.equal(files.get('.github/workflows/agent-pr-trigger.yml'),
    fs.readFileSync(new URL('../templates/agent-pr-trigger.yml', import.meta.url), 'utf8'));
});

test('unchanged non-workflow files do not prevent skipping CI for a workflow-only batch', async () => {
  const repo = { name: 'demo', full_name: 'ThanhNguyxnOrg/demo', default_branch: 'main' };
  const codeowners = '# Central CODEOWNERS\n';
  const files = new Map([['.github/CODEOWNERS', codeowners]]);
  const api = mockOnboardingApi(repo, { files });
  const summary = await onboardRepositories({
    token: 'test-token', fetchImpl: api.fetchImpl, codeowners, manageDependabot: false,
    workflows: [{ path: '.github/workflows/agent-pr-signal.yml', content: MANAGED_MARKER + '\nname: signal\n' }],
    log: quietLog
  });
  assert.equal(summary.created, 1);
  assert.equal(summary.unchanged, 1);
  assert.equal(api.commits()[0].body.message, 'chore: sync ThanhNguyxnAgent managed files [skip ci]');
});

test('onboarding replaces CODEOWNERS in the same commit as legacy removals and does not rewrite it on later runs', async t => {
  const codeowners = fs.readFileSync(new URL('../CODEOWNERS', import.meta.url), 'utf8');
  assert.deepEqual(codeowners.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#')), []);

  const repo = {
    name: 'demo',
    full_name: 'ThanhNguyxnOrg/demo',
    owner: { login: 'ThanhNguyxnOrg' },
    default_branch: 'release/default',
    archived: false
  };
  const canonicalPath = '.github/CODEOWNERS';
  const legacyPaths = ['CODEOWNERS', 'docs/CODEOWNERS'];
  const oldContents = 'src/ @RealThanhNguyxn\n';

  for (const scenario of [
    { name: 'create', seed: false, fail: false },
    { name: 'update', seed: true, fail: false },
    { name: 'replace the previous owner rule', seed: true, fail: false, contents: '* @ThanhNguyxnOrg/owner\n' },
    { name: 'failed update keeps the old files', seed: true, fail: true }
  ]) await t.test(scenario.name, async () => {
    const files = new Map(legacyPaths.map(path => [path, oldContents]));
    if (scenario.seed) files.set(canonicalPath, scenario.contents ?? oldContents);
    const api = mockOnboardingApi(repo, {
      files,
      archived: { ...repo, name: 'archived', full_name: 'ThanhNguyxnOrg/archived', archived: true },
      refError: scenario.fail && { status: 403, message: 'Branch rules blocked the write' }
    });
    const run = () => onboardRepositories({
      token: 'onboarding-token', fetchImpl: api.fetchImpl, workflows: [], manageDependabot: false, codeowners, log: quietLog
    });

    const summary = await run();
    assert.equal(summary.failed, scenario.fail ? 3 : 0);
    assert.equal(summary.skipped, 1);
    assert.equal(api.commits().length, 1);
    assert.equal(api.commits()[0].body.message, 'chore: sync ThanhNguyxnAgent managed files');
    const entries = api.writes().find(({ path }) => path.endsWith('/git/trees')).body.tree;
    assert.deepEqual(entries, [
      { path: canonicalPath, mode: '100644', type: 'blob', sha: 'blob-0' },
      ...legacyPaths.map(path => ({ path, mode: '100644', type: 'blob', sha: null }))
    ]);
    if (scenario.fail) {
      assert.equal(summary.created + summary.updated, 0);
      assert.deepEqual([...files.keys()], [...legacyPaths, canonicalPath]);
      return;
    }
    assert.equal(summary[scenario.seed ? 'updated' : 'created'], 1);
    assert.deepEqual([...files.keys()], [canonicalPath]);
    assert.equal(files.get(canonicalPath), codeowners);
    api.requests.length = 0;
    assert.equal((await run()).unchanged, 1);
    assert.deepEqual(api.writes(), []);
  });
});

test('onboarding reports a custom-file conflict without overwriting it', async () => {
  const repo = { name: 'demo', full_name: 'ThanhNguyxnOrg/demo', default_branch: 'main' };
  const path = '.github/workflows/agent-pr-signal.yml';
  const files = new Map([[path, '# existing user workflow\nname: custom\n']]);
  const api = mockOnboardingApi(repo, { files });
  const summary = await onboardRepositories({
    token: 'test-token',
    fetchImpl: api.fetchImpl,
    manageDependabot: false,
    workflows: [{ path, content: MANAGED_MARKER + '\nname: signal\n' }],
    log: quietLog
  });
  assert.equal(summary.conflicts, 1);
  assert.equal(summary.failed, 0);
  assert.deepEqual(api.writes(), []);
});


test('onboarding reports failed writes and never forces a ref after a race', async t => {
  const repo = { name: 'demo', full_name: 'ThanhNguyxnOrg/demo', default_branch: 'main' };
  const path = '.github/workflows/agent-pr-signal.yml';
  const existing = MANAGED_MARKER + '\nname: old\n';
  for (const scenario of [
    { name: 'permissions error', refError: { status: 403, message: 'Resource not accessible by integration' } },
    { name: 'ref moved before preflight', moveBranch: true },
    { name: 'ref moved after preflight', refError: { status: 422, message: 'Update is not a fast forward' } }
  ]) await t.test(scenario.name, async () => {
    const files = new Map([[path, existing]]);
    const api = mockOnboardingApi(repo, { ...scenario, files });
    const warnings = [];
    const summary = await onboardRepositories({
      token: 'test-token',
      fetchImpl: api.fetchImpl,
      manageDependabot: false,
      workflows: [{ path, content: MANAGED_MARKER + '\nname: signal\n' }],
      log: { log() {}, warn(message) { warnings.push(message); } }
    });

    assert.equal(summary.failed, 1);
    assert.equal(summary.created, 0);
    assert.equal(summary.updated, 0);
    assert.equal(api.writes().filter(request => request.method === 'PATCH').length, scenario.moveBranch ? 0 : 1);
    assert.equal(files.get(path), existing);
    assert.ok(warnings[0].includes(scenario.refError?.message ?? 'Default branch moved'));
  });
});


test('target repository validation rejects cross-organization and malformed names', () => {
  assert.equal(normalizeTargetRepository('ThanhNguyxnOrg/demo', 'ThanhNguyxnOrg'), 'ThanhNguyxnOrg/demo');
  assert.throws(() => normalizeTargetRepository('someone-else/demo', 'ThanhNguyxnOrg'), /outside the configured organization/);
  assert.throws(() => normalizeTargetRepository('ThanhNguyxnOrg/demo/extra', 'ThanhNguyxnOrg'), /owner\/repository pair/);
  assert.throws(() => normalizeTargetRepository('../demo', 'ThanhNguyxnOrg'), /owner\/repository pair/);
});

test('scoped onboarding only fetches and writes the requested organization repository', async () => {
  const repo = {
    name: 'demo',
    full_name: 'ThanhNguyxnOrg/demo',
    owner: { login: 'ThanhNguyxnOrg' },
    default_branch: 'main',
    archived: false,
    fork: false
  };
  const api = mockOnboardingApi(repo);

  const summary = await onboardRepositories({
    token: 'single-repo-token',
    organization: 'ThanhNguyxnOrg',
    targetRepository: 'ThanhNguyxnOrg/demo',
    fetchImpl: api.fetchImpl,
    manageDependabot: false,
    workflows: [
      { path: '.github/workflows/agent-pr-signal.yml', content: MANAGED_MARKER + '\\nname: signal\\n' },
      { path: '.github/workflows/agent-pr-worker.yml', content: MANAGED_MARKER + '\\nname: worker\\n' }
    ],
    log: quietLog
  });

  assert.deepEqual(summary, {
    repositories: 1,
    created: 2,
    updated: 0,
    unchanged: 0,
    warned: 0,
    conflicts: 0,
    failed: 0,
    settingsUpdated: 0,
    settingsUnchanged: 0,
    settingsSkipped: 1,
    settingsFailed: 0,
    skipped: 0
  });
  assert.ok(api.requests.every(request => request.path.startsWith('/repos/ThanhNguyxnOrg/demo')));
  assert.equal(api.commits().length, 1);
});

test('scoped onboarding fails before API access when the target belongs to another owner', async () => {
  let calls = 0;
  await assert.rejects(
    () => onboardRepositories({
      token: 'single-repo-token',
      organization: 'ThanhNguyxnOrg',
      targetRepository: 'someone-else/demo',
      fetchImpl: async () => { calls += 1; throw new Error('must not call API'); },
      workflows: [],
      log: quietLog
    }),
    /outside the configured organization/
  );
  assert.equal(calls, 0);
});

test('managed Dependabot includes standalone Cargo crates and omits workspace members', () => {
  const tree = [
    'Cargo.toml', 'crates/core/Cargo.toml', 'apps/desktop/package.json', 'apps/desktop/pnpm-lock.yaml',
    'apps/desktop/src-tauri/Cargo.toml', 'tools/rust/Cargo.toml', 'tools/rust/crates/worker/Cargo.toml',
    'examples/samples/demo/Cargo.toml',
    'tools/py/requirements.txt', 'tools/py/pyproject.toml', 'tools/go/go.mod',
    'tools/bun/package.json', 'tools/bun/bun.lock'
  ].map(path => ({ path, type: 'blob', mode: '100644' }));
  const cargoManifests = {
    'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\nexclude = ["apps/desktop/src-tauri", "examples", "tools/rust"]\n',
    'crates/core/Cargo.toml': '[package]\nname = "core"\n',
    'apps/desktop/src-tauri/Cargo.toml': '[package]\nname = "desktop"\n',
    'examples/samples/demo/Cargo.toml': '[package]\nname = "demo"\n',
    'tools/rust/Cargo.toml': '[workspace]\nmembers = ["crates/*"]\n',
    'tools/rust/crates/worker/Cargo.toml': '[package]\nname = "worker"\n'
  };
  const config = renderDependabotConfig(tree, cargoManifests);
  assert.ok(config.startsWith(MANAGED_MARKER + '\nversion: 2\n'));
  assert.match(config, /package-ecosystem: cargo\n    directories:\n      - "\/"\n      - "\/apps\/desktop\/src-tauri"\n      - "\/examples\/samples\/demo"\n      - "\/tools\/rust"\n    schedule:/);
  assert.match(config, /package-ecosystem: npm\n    directories:\n      - "\/apps\/desktop"/);
  assert.match(config, /package-ecosystem: gomod\n    directories:\n      - "\/tools\/go"/);
  assert.match(config, /package-ecosystem: pip\n    directories:\n      - "\/tools\/py"\n    schedule:/);
  assert.doesNotMatch(config, /crates\/core|crates\/worker|tools\/bun/);
  assert.ok(config.includes('dependency-name: "ThanhNguyxnOrg/.github/*"'));
});

test('default onboarding creates and refreshes managed Dependabot config without replacing custom configs', async () => {
  const repo = { name: 'demo', full_name: 'ThanhNguyxnOrg/demo', default_branch: 'trunk' };
  const tree = [{ path: 'Cargo.toml', type: 'blob', mode: '100644', sha: 'cargo-sha' }];
  const manifest = '[package]\nname = "demo"\n';
  const desired = renderDependabotConfig(tree, { 'Cargo.toml': manifest });
  for (const [current, legacy, expected] of [
    [null, false, 'created'],
    [MANAGED_MARKER + '\nversion: 2\n', false, 'updated'],
    [desired, false, 'unchanged'],
    ['# custom config\nversion: 2\n', false, null],
    [null, true, null]
  ]) {
    const path = '.github/dependabot.yml';
    const files = new Map(current ? [[path, current]] : []);
    const api = mockOnboardingApi(repo, {
      files,
      tree: legacy ? [{ path: '.github/dependabot.yaml' }] : tree,
      readBlob(sha) {
        assert.equal(sha, 'cargo-sha');
        return Response.json({ encoding: 'base64', content: Buffer.from(manifest).toString('base64') });
      }
    });

    const summary = await onboardRepositories({
      token: 'test-token',
      targetRepository: repo.full_name,
      fetchImpl: api.fetchImpl,
      workflows: [],
      log: quietLog
    });
    assert.equal(summary.failed, 0);
    assert.equal(summary.conflicts, 0);
    if (expected) assert.equal(summary[expected], 1);
    if (expected === 'created' || expected === 'updated') {
      assert.equal(api.commits().length, 1);
      assert.equal(api.commits()[0].body.message, 'chore: sync ThanhNguyxnAgent managed files');
      assert.equal(files.get(path), desired);
    } else {
      assert.deepEqual(api.writes(), []);
      assert.equal(files.get(path), current ?? undefined);
    }
    if (current?.startsWith('# custom')) {
      assert.ok(!api.requests.some(request => request.path.includes('/git/trees/')));
    }
  }
});

const cargoPackage = '[package]\nname = "example"\n';
test('incomplete Cargo discovery preserves managed config or creates a non-Cargo fallback', async () => {
  const repo = { name: 'demo', full_name: 'ThanhNguyxnOrg/demo', default_branch: 'trunk' };
  const tree = [
    { path: 'Cargo.toml', type: 'blob', mode: '100644', sha: 'root' },
    { path: 'tools/Cargo.toml', type: 'blob', mode: '100644', sha: 'tools' },
    { path: 'go.mod', type: 'blob', mode: '100644' }
  ];
  const existing = renderDependabotConfig(tree, { 'Cargo.toml': cargoPackage, 'tools/Cargo.toml': cargoPackage });
  for (const fetchFails of [false, true]) {
    for (const hasExisting of [false, true]) {
      const warnings = [];
      const path = '.github/dependabot.yml';
      const files = new Map(hasExisting ? [[path, existing]] : []);
      const api = mockOnboardingApi(repo, {
        files, tree,
        readBlob(sha) {
          if (sha === 'root') {
            return fetchFails ? Response.json({}, { status: 500 }) : Response.json({ content: '[package\n' });
          }
          assert.equal(sha, 'tools');
          return Response.json({ content: cargoPackage });
        }
      });
      const summary = await onboardRepositories({
        token: 'test-token', targetRepository: repo.full_name, workflows: [],
        log: { log() {}, warn(message) { warnings.push(message); } },
        fetchImpl: api.fetchImpl
      });
      assert.equal(summary.warned, 1);
      assert.equal(summary.updated + summary.created + summary.unchanged + summary.failed, 0);
      assert.match(warnings[0], fetchFails ? /Could not read Cargo manifests/ : /Could not parse Cargo.toml/);
      if (hasExisting) {
        assert.deepEqual(api.writes(), []);
        assert.equal(files.get(path), existing);
        assert.match(warnings[1], /left unchanged/);
      } else {
        assert.equal(api.commits().length, 1);
        const content = files.get(path);
        assert.match(content, /package-ecosystem: gomod/);
        assert.doesNotMatch(content, /package-ecosystem: cargo/);
        assert.match(warnings[1], /created without Cargo entries/);
      }
    }
  }
});

const invalidCargoWorkspace = 'rust/invalid/Cargo.toml';
for (const [name, manifests, expected, skipped = []] of [
  ['preserves sibling packages and valid nested workspaces when a manifest cannot be parsed', {
    [invalidCargoWorkspace]: '[workspace\n',
    'rust/invalid/member/Cargo.toml': cargoPackage,
    'rust/invalid/nested/Cargo.toml': '[workspace]\nmembers = ["member"]\n',
    'rust/invalid/nested/member/Cargo.toml': cargoPackage,
    'rust/valid/Cargo.toml': cargoPackage
  }, ['/rust/invalid/nested', '/rust/valid'], [invalidCargoWorkspace]],
  ['ignores non-string package.workspace values', {
    'tools/Cargo.toml': cargoPackage + 'workspace = true\n',
    'other/Cargo.toml': cargoPackage
  }, ['/other', '/tools']],
  ['includes crates beneath excluded parent directories', {
    'Cargo.toml': '[workspace]\nexclude = ["examples"]\n',
    'examples/nested/demo/Cargo.toml': cargoPackage
  }, ['/', '/examples/nested/demo']],
  ['skips packages that explicitly reference an unreadable workspace', {
    [invalidCargoWorkspace]: '[workspace\n',
    'tools/external/Cargo.toml': cargoPackage + 'workspace = "../../rust/invalid"\n',
    'tools/valid/Cargo.toml': cargoPackage
  }, ['/tools/valid'], [invalidCargoWorkspace]],
  ['includes the MobiTether desktop crate without a lockfile', {
    'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\nexclude = ["apps/desktop/src-tauri"]\n',
    'crates/mobitether-core/Cargo.toml': cargoPackage,
    'apps/desktop/src-tauri/Cargo.toml': cargoPackage
  }, ['/', '/apps/desktop/src-tauri']]
]) {
  test('managed Dependabot ' + name, () => {
    const tree = [...Object.keys(manifests), 'package.json', 'go.mod']
      .map(path => ({ path, type: 'blob', mode: '100644' }));
    const warnings = [];
    const config = renderDependabotConfig(tree, manifests, message => warnings.push(message));
    assert.deepEqual(warnings, skipped.map(path => 'Could not parse ' + path + '; skipping this Cargo manifest'));
    const cargo = config.match(/package-ecosystem: cargo\n    directories:\n((?:      - ".*"\n)+)/)?.[1];
    assert.deepEqual([...cargo.matchAll(/- "(.*)"/g)].map(match => match[1]), expected);
    assert.match(config, /package-ecosystem: gomod/);
    assert.match(config, /package-ecosystem: npm/);
  });
}


test('onboarding completion rejects failed writes and unresolved user-owned path conflicts', () => {
  assert.doesNotThrow(() => assertOnboardingSuccess({ failed: 0, conflicts: 0 }));
  assert.throws(() => assertOnboardingSuccess({ failed: 1, conflicts: 0 }), /failed for 1 managed file operation/);
  assert.throws(() => assertOnboardingSuccess({ failed: 0, conflicts: 2 }), /2 repository workflow conflict/);
  assert.throws(() => assertOnboardingSuccess({ failed: 0, conflicts: 0, settingsFailed: 1 }), /Repository settings sync failed/);
  assert.throws(() => assertOnboardingSuccess({ failed: 0, conflicts: 0, settingsSkipped: 1 }), /Repository settings sync was skipped/);
  assert.throws(() => assertOnboardingSuccess({ failed: 0, conflicts: 0, settingsSkipped: 1 }), /Allow auto-merge state is not verified/);
});

test('repository settings sync enables only Allow auto-merge on its validated single-repository target', async () => {
  const requests = [];
  const fetchImpl = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null;
    requests.push({ url, method: options.method || 'GET', body });
    if ((options.method || 'GET') === 'GET') {
      return new Response(JSON.stringify({
        full_name: 'ThanhNguyxnOrg/demo',
        archived: false,
        fork: false,
        allow_auto_merge: false
      }), { status: 200 });
    }
    if (options.method === 'PATCH') {
      return new Response(JSON.stringify({ allow_auto_merge: true }), { status: 200 });
    }
    throw new Error('Unexpected request: ' + url);
  };

  const result = await ensureRepositoryAutoMerge({
    token: 'single-repo-settings-token',
    repositoryFullName: 'ThanhNguyxnOrg/demo',
    organization: 'ThanhNguyxnOrg',
    fetchImpl
  });

  assert.deepEqual(result, { changed: true, skipped: false });
  assert.equal(requests.length, 2);
  assert.equal(requests[1].method, 'PATCH');
  assert.deepEqual(requests[1].body, { allow_auto_merge: true });
  assert.ok(requests.every(request => request.url.endsWith('/repos/ThanhNguyxnOrg/demo')));
});

test('repository settings sync leaves an already-enabled repository unchanged', async () => {
  const result = await ensureRepositoryAutoMerge({
    token: 'single-repo-settings-token',
    repositoryFullName: 'ThanhNguyxnOrg/demo',
    organization: 'ThanhNguyxnOrg',
    fetchImpl: async () => new Response(JSON.stringify({
      full_name: 'ThanhNguyxnOrg/demo',
      archived: false,
      fork: false,
      allow_auto_merge: true
    }), { status: 200 })
  });
  assert.deepEqual(result, { changed: false, skipped: false });
});

test('repository settings sync rejects targets outside the configured organization before API access', async () => {
  let calls = 0;
  await assert.rejects(
    () => ensureRepositoryAutoMerge({
      token: 'single-repo-settings-token',
      repositoryFullName: 'someone-else/demo',
      organization: 'ThanhNguyxnOrg',
      fetchImpl: async () => { calls += 1; throw new Error('must not call API'); }
    }),
    /outside the configured organization/
  );
  assert.equal(calls, 0);
});
