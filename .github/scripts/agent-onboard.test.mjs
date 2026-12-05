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
  const requests = [];
  const repo = {
    name: 'demo',
    full_name: 'ThanhNguyxnOrg/demo',
    owner: { login: 'ThanhNguyxnOrg' },
    default_branch: 'trunk',
    archived: false,
    fork: false
  };
  const fetchImpl = async (url, options = {}) => {
    requests.push({ url, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null });
    if (url.endsWith('/orgs/ThanhNguyxnOrg/repos?type=all&per_page=100&page=1')) {
      return new Response(JSON.stringify([repo]), { status: 200 });
    }
    if (url.includes('/contents/') && options.method === 'GET') {
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    }
    if (options.method === 'PUT') return new Response(JSON.stringify({ content: { path: 'workflow.yml' } }), { status: 201 });
    throw new Error('Unexpected request: ' + url);
  };

  const summary = await onboardRepositories({
    token: 'test-token',
    organization: 'ThanhNguyxnOrg',
    fetchImpl,
    manageDependabot: false,
    log: quietLog
  });

  assert.deepEqual(summary, {
    repositories: 1,
    created: 3,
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
  const writes = requests.filter(request => request.method === 'PUT');
  assert.equal(writes.length, 3);
  assert.ok(writes.every(write => write.body.branch === 'trunk'));
  assert.ok(writes.every(write => write.url.includes('/repos/ThanhNguyxnOrg/demo/contents/')));
  const trigger = writes.find(write => write.url.endsWith('/contents/.github/workflows/agent-pr-trigger.yml'));
  assert.equal(Buffer.from(trigger.body.content, 'base64').toString('utf8'),
    fs.readFileSync(new URL('../templates/agent-pr-trigger.yml', import.meta.url), 'utf8'));
});

test('onboarding replaces CODEOWNERS before removing legacy copies and does not rewrite it on later runs', async t => {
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
    const requests = [];
    const files = new Map(legacyPaths.map((path, index) => [path, { sha: 'legacy-' + index, content: oldContents }]));
    if (scenario.seed) files.set(canonicalPath, { sha: 'old-sha', content: scenario.contents ?? oldContents });
    const fetchImpl = async (url, options) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname === '/orgs/ThanhNguyxnOrg/repos') {
        return Response.json([repo, { ...repo, name: 'archived', full_name: 'ThanhNguyxnOrg/archived', archived: true }]);
      }
      const prefix = '/repos/ThanhNguyxnOrg/demo/contents/';
      assert.ok(pathname.startsWith(prefix), pathname);
      const path = pathname.slice(prefix.length);
      if (options.method === 'GET') {
        assert.equal(searchParams.get('ref'), repo.default_branch);
        return files.has(path) ? Response.json(files.get(path)) : new Response(null, { status: 404 });
      }
      const body = JSON.parse(options.body);
      requests.push({ method: options.method, path, body });
      if (options.method === 'PUT' && scenario.fail) {
        return Response.json({ message: 'Branch rules blocked the write' }, { status: 403 });
      }
      if (options.method === 'PUT') files.set(path, { sha: 'new-sha', encoding: 'base64', content: body.content });
      if (options.method === 'DELETE') files.delete(path);
      return Response.json({});
    };
    const run = () => onboardRepositories({
      token: 'onboarding-token', fetchImpl, workflows: [], manageDependabot: false, codeowners, log: quietLog
    });

    const summary = await run();
    assert.equal(summary.failed, scenario.fail ? 1 : 0);
    assert.equal(summary.skipped, 1);
    assert.deepEqual(requests.shift(), {
      method: 'PUT', path: canonicalPath, body: {
        message: 'chore: sync centrally managed CODEOWNERS',
        content: Buffer.from(codeowners).toString('base64'),
        branch: repo.default_branch,
        ...(scenario.seed ? { sha: 'old-sha' } : {})
      }
    });
    if (scenario.fail) {
      assert.deepEqual(requests, []);
      assert.deepEqual([...files.keys()], [...legacyPaths, canonicalPath]);
      return;
    }
    assert.deepEqual(requests.splice(0), legacyPaths.map((path, index) => ({
      method: 'DELETE', path, body: {
        message: 'chore: remove superseded CODEOWNERS', branch: repo.default_branch, sha: 'legacy-' + index
      }
    })));
    assert.deepEqual([...files.keys()], [canonicalPath]);
    assert.equal((await run()).unchanged, 1);
    assert.deepEqual(requests, []);
  });
});

test('onboarding reports a custom-file conflict without overwriting it', async () => {
  const custom = Buffer.from('# existing user workflow\nname: custom\n').toString('base64');
  const fetchImpl = async (url, options = {}) => {
    if (url.includes('/orgs/')) {
      return new Response(JSON.stringify([{
        name: 'demo',
        full_name: 'ThanhNguyxnOrg/demo',
        owner: { login: 'ThanhNguyxnOrg' },
        default_branch: 'main',
        archived: false,
        fork: false
      }]), { status: 200 });
    }
    if (url.includes('/contents/')) return new Response(JSON.stringify({ encoding: 'base64', content: custom, sha: 'blob-sha' }), { status: 200 });
    throw new Error('Unexpected request: ' + url);
  };
  const summary = await onboardRepositories({
    token: 'test-token',
    fetchImpl,
    manageDependabot: false,
    workflows: [{ path: '.github/workflows/agent-pr-signal.yml', content: MANAGED_MARKER + '\nname: signal\n' }],
    log: quietLog
  });
  assert.equal(summary.conflicts, 1);
  assert.equal(summary.failed, 0);
});


test('onboarding reports failed writes so the controller can fail visibly', async () => {
  let putAttempted = false;
  const fetchImpl = async (url, options = {}) => {
    if (url.includes('/orgs/')) {
      return new Response(JSON.stringify([{
        name: 'demo',
        full_name: 'ThanhNguyxnOrg/demo',
        owner: { login: 'ThanhNguyxnOrg' },
        default_branch: 'main',
        archived: false,
        fork: false
      }]), { status: 200 });
    }
    if (url.includes('/contents/') && options.method === 'GET') {
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    }
    if (options.method === 'PUT') {
      putAttempted = true;
      return new Response(JSON.stringify({ message: 'Resource not accessible by integration' }), { status: 403 });
    }
    throw new Error('Unexpected request: ' + url);
  };

  const summary = await onboardRepositories({
    token: 'test-token',
    fetchImpl,
    manageDependabot: false,
    workflows: [{ path: '.github/workflows/agent-pr-signal.yml', content: MANAGED_MARKER + '\\nname: signal\\n' }],
    log: quietLog
  });

  assert.equal(summary.failed, 1);
  assert.equal(summary.created, 0);
  assert.equal(putAttempted, true);
});


test('target repository validation rejects cross-organization and malformed names', () => {
  assert.equal(normalizeTargetRepository('ThanhNguyxnOrg/demo', 'ThanhNguyxnOrg'), 'ThanhNguyxnOrg/demo');
  assert.throws(() => normalizeTargetRepository('someone-else/demo', 'ThanhNguyxnOrg'), /outside the configured organization/);
  assert.throws(() => normalizeTargetRepository('ThanhNguyxnOrg/demo/extra', 'ThanhNguyxnOrg'), /owner\/repository pair/);
  assert.throws(() => normalizeTargetRepository('../demo', 'ThanhNguyxnOrg'), /owner\/repository pair/);
});

test('scoped onboarding only fetches and writes the requested organization repository', async () => {
  const requests = [];
  const repo = {
    name: 'demo',
    full_name: 'ThanhNguyxnOrg/demo',
    owner: { login: 'ThanhNguyxnOrg' },
    default_branch: 'main',
    archived: false,
    fork: false
  };
  const fetchImpl = async (url, options = {}) => {
    requests.push({ url, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null });
    if (url.endsWith('/repos/ThanhNguyxnOrg/demo')) {
      return new Response(JSON.stringify(repo), { status: 200 });
    }
    if (url.includes('/contents/') && options.method === 'GET') {
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    }
    if (options.method === 'PUT') return new Response(JSON.stringify({ content: { path: 'workflow.yml' } }), { status: 201 });
    throw new Error('Unexpected request: ' + url);
  };

  const summary = await onboardRepositories({
    token: 'single-repo-token',
    organization: 'ThanhNguyxnOrg',
    targetRepository: 'ThanhNguyxnOrg/demo',
    fetchImpl,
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
  assert.ok(requests.every(request => !request.url.includes('/orgs/ThanhNguyxnOrg/repos')));
  assert.equal(requests.filter(request => request.method === 'PUT').length, 2);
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
  const tree = { tree: [{ path: 'Cargo.toml', type: 'blob', mode: '100644', sha: 'cargo-sha' }] };
  const manifest = '[package]\nname = "demo"\n';
  const desired = renderDependabotConfig(tree.tree, { 'Cargo.toml': manifest });
  for (const [current, legacy, expected] of [
    [null, false, 'created'],
    [MANAGED_MARKER + '\nversion: 2\n', false, 'updated'],
    [desired, false, 'unchanged'],
    ['# custom config\nversion: 2\n', false, null],
    [null, true, null]
  ]) {
    const writes = [];
    const fetchImpl = async (url, options) => {
      const json = (body, status = 200) => Response.json(body, { status });
      if (url.endsWith('/repos/ThanhNguyxnOrg/demo')) return json(repo);
      if (url.endsWith('/git/trees/trunk?recursive=1')) {
        assert.ok(!current || current.startsWith(MANAGED_MARKER));
        return json(legacy ? { tree: [{ path: '.github/dependabot.yaml' }] } : tree);
      }
      if (url.endsWith('/git/blobs/cargo-sha')) {
        return json({ encoding: 'base64', content: Buffer.from(manifest).toString('base64') });
      }
      if (url.endsWith('/contents/.github/dependabot.yml?ref=trunk')) {
        return current ? json({ content: current, sha: 'existing-blob' }) : json({}, 404);
      }
      assert.ok(url.endsWith('/contents/.github/dependabot.yml'), url);
      assert.equal(options.method, 'PUT');
      writes.push(JSON.parse(options.body));
      return json({});
    };

    const summary = await onboardRepositories({
      token: 'test-token',
      targetRepository: repo.full_name,
      fetchImpl,
      workflows: [],
      log: quietLog
    });
    assert.equal(summary.failed, 0);
    assert.equal(summary.conflicts, 0);
    if (expected) assert.equal(summary[expected], 1);
    if (expected === 'created' || expected === 'updated') {
      assert.equal(writes.length, 1);
      assert.equal(writes[0].branch, 'trunk');
      assert.doesNotMatch(writes[0].message, /skip ci/);
      assert.equal(writes[0].sha, expected === 'updated' ? 'existing-blob' : undefined);
      assert.equal(Buffer.from(writes[0].content, 'base64').toString(), desired);
    } else {
      assert.deepEqual(writes, []);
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
      const writes = [];
      const summary = await onboardRepositories({
        token: 'test-token', targetRepository: repo.full_name, workflows: [],
        log: { log() {}, warn(message) { warnings.push(message); } },
        fetchImpl: async (url, options) => {
          if (url.endsWith('/repos/' + repo.full_name)) return Response.json(repo);
          if (url.endsWith('/git/trees/trunk?recursive=1')) return Response.json({ tree });
          if (url.endsWith('/git/blobs/root')) {
            return fetchFails ? Response.json({}, { status: 500 }) : Response.json({ content: '[package\n' });
          }
          if (url.endsWith('/git/blobs/tools')) return Response.json({ content: cargoPackage });
          if (url.endsWith('/contents/.github/dependabot.yml?ref=trunk')) {
            return hasExisting ? Response.json({ content: existing, sha: 'config-sha' }) : Response.json({}, { status: 404 });
          }
          assert.ok(url.endsWith('/contents/.github/dependabot.yml'), url);
          assert.equal(options.method, 'PUT');
          writes.push(JSON.parse(options.body));
          return Response.json({});
        }
      });
      assert.equal(summary.warned, 1);
      assert.equal(summary.updated + summary.created + summary.unchanged + summary.failed, 0);
      assert.match(warnings[0], fetchFails ? /Could not read Cargo manifests/ : /Could not parse Cargo.toml/);
      if (hasExisting) {
        assert.deepEqual(writes, []);
        assert.match(warnings[1], /left unchanged/);
      } else {
        assert.equal(writes.length, 1);
        assert.equal(writes[0].sha, undefined);
        const content = Buffer.from(writes[0].content, 'base64').toString();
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
