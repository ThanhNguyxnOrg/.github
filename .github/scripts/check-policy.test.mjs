import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateRequiredChecks, getRepositoryProfile, matchesPathPattern } from './check-policy.mjs';
import { isPolicyAutoMergeCandidate } from './agent-controller.mjs';
import organizationRepositories from '../../organization-repositories.json' with { type: 'json' };

test('repository profiles inherit organization defaults and keep repository-specific CI gates', () => {
  assert.equal(getRepositoryProfile('WriteCanvas').defaultBranch, 'master');
  assert.equal(getRepositoryProfile('WriteCanvas').autoMergeDependabot, true);
  assert.deepEqual(getRepositoryProfile('WriteCanvas').requiredChecks, [
    'tests (ubuntu-latest, 22.x) / ubuntu-latest / node 22.x',
    'tests (ubuntu-latest, 24.x) / ubuntu-latest / node 24.x',
    'tests (windows-latest, 22.x) / windows-latest / node 22.x',
    'tests (macos-latest, 22.x) / macos-latest / node 22.x',
    'syntax / syntax check'
  ]);
  assert.deepEqual(getRepositoryProfile('unregistered-repo'), {
    autoMergeDependabot: true,
    requiredChecks: []
  });
  assert.equal(getRepositoryProfile('StepDSA').autoMergeDependabot, true);
  assert.deepEqual(getRepositoryProfile('StepDSA').requiredChecks, ['test / test']);
});

test('central profiles inherit one organization-wide auto-merge policy and keep CI gates explicit', () => {
  const names = organizationRepositories.filter(name => name !== '.github');
  for (const name of names) assert.ok(getRepositoryProfile(name), 'missing central CI profile: ' + name);
  for (const name of names) {
    const profile = getRepositoryProfile(name);
    assert.ok(profile.defaultBranch, name + ' must declare its default branch');
    assert.equal(profile.autoMergeDependabot, true, name + ' must inherit the organization-wide auto-merge policy');
  }
  assert.equal(getRepositoryProfile('ForgeHelm').autoMergeDependabot, true);
  assert.equal(getRepositoryProfile('Snapbooth').autoMergeDependabot, true);
  assert.equal(getRepositoryProfile('StepDSA').autoMergeDependabot, true);
  assert.equal(getRepositoryProfile('SkillGauge').autoMergeDependabot, true);
  assert.deepEqual(getRepositoryProfile('ForgeHelm').requiredChecks, ['verify / Verify (ForgeHelm)']);
  assert.deepEqual(getRepositoryProfile('ThanhNguyxnOrg.github.io').requiredChecks, ['verify / Verify (Website)']);
  assert.equal(getRepositoryProfile('SkillGauge').pendingLabel, 'skill-verification-pending');
  assert.ok(getRepositoryProfile('SkillGauge').requiredChecks.includes('verify / Verify (SkillGauge)'));
});

test('every required check must be present and successful', () => {
  const checks = [
    { name: 'unit tests', status: 'completed', conclusion: 'success' },
    { name: 'typecheck', status: 'completed', conclusion: 'success' }
  ];
  assert.equal(evaluateRequiredChecks(checks, {}, ['unit tests', 'typecheck']).state, 'success');
  assert.deepEqual(evaluateRequiredChecks(checks, {}, ['unit tests', 'build']).missing, ['build']);
});

test('MobiTether and Chess on Glass require their verified GitHub Actions CI jobs', () => {
  const checks = {
    MobiTether: [
      'Rust Core, CLI & Oracle (ubuntu-latest)',
      'Rust Core, CLI & Oracle (macos-latest)',
      'Rust Core, CLI & Oracle (windows-latest)',
      'Python mitmproxy Addon Tests',
      'Desktop Frontend Build',
      'Tauri 2 Rust Backend Check (macOS)'
    ],
    'chess-on-glass': ['verify (ubuntu-latest)', 'verify (macos-latest)', 'verify (windows-latest)']
  };
  for (const [repo, names] of Object.entries(checks)) {
    const profile = getRepositoryProfile(repo);
    assert.equal(profile.autoMergeDependabot, true);
    assert.deepEqual(profile.requiredChecks, names.map(name => ({ name, appSlug: 'github-actions' })));
  }
});

test('missing policy is unconfigured rather than implicitly green', () => {
  assert.equal(evaluateRequiredChecks([{ name: 'build', status: 'completed', conclusion: 'success' }], {}, []).state, 'unconfigured');
});

test('skipped or neutral required checks are not accepted', () => {
  assert.equal(evaluateRequiredChecks([{ name: 'build', status: 'completed', conclusion: 'skipped' }], {}, ['build']).state, 'failure');
  assert.equal(evaluateRequiredChecks([{ name: 'build', status: 'completed', conclusion: 'neutral' }], {}, ['build']).state, 'failure');
});

test('the newest check-run attempt controls a duplicated required check name', () => {
  const checks = [
    { id: 1, name: 'build', status: 'completed', conclusion: 'failure', created_at: '2026-11-09T10:00:00Z' },
    { id: 2, name: 'build', status: 'completed', conclusion: 'success', created_at: '2026-11-09T10:05:00Z' }
  ];
  assert.equal(evaluateRequiredChecks(checks, {}, ['build']).state, 'success');
});

test('pending required checks hold the gate', () => {
  assert.equal(evaluateRequiredChecks([{ name: 'build', status: 'in_progress' }], {}, ['build']).state, 'pending');
  assert.equal(evaluateRequiredChecks([{ name: 'build', status: 'completed', conclusion: 'success' }], { statuses: [{ context: 'ci', state: 'pending' }] }, [{ name: 'ci', kind: 'status' }]).state, 'pending');
});

test('optional checks do not override the explicit required-check policy', () => {
  const checks = [
    { name: 'build', status: 'completed', conclusion: 'success' },
    { name: 'optional-preview', status: 'completed', conclusion: 'failure' },
    { name: 'unrelated-deploy', status: 'queued' }
  ];
  assert.equal(evaluateRequiredChecks(checks, { statuses: [{ context: 'optional', state: 'error' }] }, ['build']).state, 'success');
});

test('legacy commit statuses require their exact configured context', () => {
  assert.equal(evaluateRequiredChecks([], { statuses: [{ context: 'ci', state: 'success' }] }, [{ name: 'ci', kind: 'status' }]).state, 'success');
  assert.equal(evaluateRequiredChecks([], { statuses: [{ context: 'ci', state: 'success' }] }, [{ name: 'other', kind: 'status' }]).state, 'missing');
});

test('commit-status requirements are evaluated for the exact SkillGauge verification context and current SHA', () => {
  const required = [{ name: 'skillgauge/verification', kind: 'status', paths: ['skills/**/*.md'] }];
  assert.equal(evaluateRequiredChecks([], { statuses: [] }, required, ['skills/new.md']).state, 'missing');
  assert.equal(evaluateRequiredChecks([], { statuses: [{ context: 'skillgauge/verification', state: 'pending' }] }, required, ['skills/new.md']).state, 'pending');
  assert.equal(evaluateRequiredChecks([], { statuses: [{ context: 'skillgauge/verification', state: 'failure' }] }, required, ['skills/new.md']).state, 'failure');
  assert.equal(evaluateRequiredChecks([], { statuses: [{ context: 'skillgauge/verification', state: 'success' }] }, required, ['skills/new.md']).state, 'success');
  assert.equal(evaluateRequiredChecks([], { statuses: [{ context: 'unrelated', state: 'success' }] }, required, ['skills/new.md']).state, 'missing');
  assert.equal(evaluateRequiredChecks([], { statuses: [] }, required, ['README.md']).state, 'not-applicable');
});



test('path globs support repository-root and nested paths', () => {
  assert.equal(matchesPathPattern('README.md', '**/*.md'), true);
  assert.equal(matchesPathPattern('docs/guide/setup.md', '**/*.md'), true);
  assert.equal(matchesPathPattern('apis/provider.yaml', 'apis/**'), true);
  assert.equal(matchesPathPattern('src/provider.ts', 'apis/**'), false);
  assert.equal(matchesPathPattern('.github/workflows/link-checker.yml', '.github/workflows/link-checker.yml'), true);
});

test('path-scoped required checks run only when their files are changed', () => {
  const checks = [
    { name: 'check-links', status: 'completed', conclusion: 'success' },
    { name: 'regression-tests', status: 'completed', conclusion: 'success' },
    { name: 'markdown-lint', status: 'completed', conclusion: 'success' }
  ];
  const required = [
    { name: 'check-links', paths: ['apis/**', 'scripts/**'] },
    { name: 'regression-tests', paths: ['scripts/**'] },
    { name: 'markdown-lint', paths: ['**/*.md'] }
  ];

  assert.deepEqual(evaluateRequiredChecks(checks, {}, required, ['scripts/check.py']).required, ['check-links', 'regression-tests']);
  assert.deepEqual(evaluateRequiredChecks(checks, {}, required, ['README.md']).required, ['markdown-lint']);
  assert.equal(evaluateRequiredChecks(checks, {}, required, ['scripts/check.py']).state, 'success');
  assert.equal(evaluateRequiredChecks(checks, {}, required, ['README.md']).state, 'success');
});

test('a missing path-scoped required check still blocks the gate', () => {
  const required = [
    { name: 'check-links', paths: ['apis/**'] },
    { name: 'regression-tests', paths: ['scripts/**'] }
  ];
  const result = evaluateRequiredChecks([], {}, required, ['scripts/check.py']);
  assert.equal(result.state, 'missing');
  assert.deepEqual(result.missing, ['check-links', 'regression-tests'].filter(name => name === 'regression-tests'));
});

test('path-scoped policy cannot be evaluated without changed-file context', () => {
  const result = evaluateRequiredChecks([], {}, [{ name: 'docs', paths: ['**/*.md'] }]);
  assert.equal(result.state, 'unconfigured');
  assert.deepEqual(result.missing, ['docs (changed-file context unavailable)']);
});

test('a profile with no applicable required checks is neutral, not missing', () => {
  const result = evaluateRequiredChecks([], {}, [{ name: 'docs', paths: ['**/*.md'] }], ['src/main.ts']);
  assert.equal(result.state, 'not-applicable');
  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.required, []);
});


test('CI profiles match the real project gates and quarantine known failing or optional checks', () => {
  assert.deepEqual(getRepositoryProfile('judgeloom-core').requiredChecks, ['Lint • Typecheck • Test (Python 3.12)', 'go-test / Go worker test • vet']);
  assert.deepEqual(getRepositoryProfile('cogmint').requiredChecks, ['verify / Typecheck', 'rust (ubuntu-latest)', 'rust (macos-latest)', 'rust (windows-latest)'].map(name => ({ name, appSlug: 'github-actions' })));
  assert.deepEqual(getRepositoryProfile('lumeo').requiredChecks, ['verify / lint-and-syntax']);
  assert.deepEqual(getRepositoryProfile('Techstack-Studio').requiredChecks, ['verify / Verify']);
  assert.deepEqual(getRepositoryProfile('StepDSA').requiredChecks, ['test / test']);
  assert.deepEqual(getRepositoryProfile('awesome-cert-sherpa').requiredChecks, ['build / Build & Validate']);
  assert.deepEqual(getRepositoryProfile('AFTERFRAME-THE-LAST-LOOP').requiredChecks, ['verify / Verify (Bun)']);
  assert.deepEqual(getRepositoryProfile('Snapbooth').requiredChecks, ['verify / Smoke & E2E']);
  assert.equal(
    getRepositoryProfile('Locsight').requiredChecks.includes('verify / Registry & Release Script'),
    true,
  );
  assert.deepEqual(
    getRepositoryProfile('LayoutLingua').requiredChecks.map(check => typeof check === 'string' ? check : check.name),
    [
      'test (ubuntu-latest) / Test (ubuntu-latest)',
      'test (windows-latest) / Test (windows-latest)',
      'test (macos-latest) / Test (macos-latest)',
      'verify / Node (Ubuntu)',
    ],
  );
  assert.deepEqual(getRepositoryProfile('apidex-hub').requiredChecks.find(check => typeof check === 'object' && check.name.startsWith('regression-tests')).name, 'regression-tests / Python Regression Tests');
  assert.equal(getRepositoryProfile('cogmint').autoMergeDependabot, true);
  assert.deepEqual(getRepositoryProfile('chromadna').requiredChecks, [
    'test (ubuntu-latest, 3.10)', 'test (ubuntu-latest, 3.11)', 'test (ubuntu-latest, 3.12)',
    'test (windows-latest, 3.10)', 'test (windows-latest, 3.11)', 'test (windows-latest, 3.12)',
    'test (macos-latest, 3.10)', 'test (macos-latest, 3.11)', 'test (macos-latest, 3.12)',
  ]);
  assert.deepEqual(getRepositoryProfile('unregistered-repo').requiredChecks, [],
    'repositories without mapped CI checks remain ineligible for auto-merge');
  assert.deepEqual(getRepositoryProfile('PurgeKit').requiredChecks, [
    'frontend / Frontend (Svelte & TypeScript)',
    'Rust Compiler Check',
  ]);
  assert.equal(getRepositoryProfile('PurgeKit').autoMergeDependabot, true);
  assert.deepEqual(getRepositoryProfile('blendops').requiredChecks, ['verify / Verify (BlendOps)']);
  assert.deepEqual(getRepositoryProfile('lagvex').requiredChecks, [
    'verify / Verify (Lagvex Go)',
    '🔨 Cross-Compile Check (linux, amd64, bin/lagvex-client-linux-amd64)',
    '🔨 Cross-Compile Check (windows, amd64, bin/lagvex-client.exe)',
    '🔨 Cross-Compile Check (darwin, arm64, bin/lagvex-client-darwin-arm64)',
    '🔨 Cross-Compile Check (linux, amd64, bin/lagvex-relay, ./cmd/lagvex-relay)',
    '🔨 Cross-Compile Check (darwin, amd64, bin/lagvex-client-darwin-amd64)',
  ]);
  assert.deepEqual(getRepositoryProfile('ClipForge').requiredChecks, [
    'build-test-ubuntu / 🐧 g++ C++ backend (ubuntu)',
    '🪟 MSVC + NASM (windows)',
    '🔖 Version consistency',
  ]);
  assert.equal(getRepositoryProfile('ClipForge').requiredChecks.includes('🖥️ Qt 6 Quick (windows)'), false);
});


test('apidex-hub site dependency changes require the Website CI build', () => {
  const checks = getRepositoryProfile('apidex-hub').requiredChecks;
  const website = checks.find(check => typeof check === 'object' && check.name === 'website / Website Build');
  assert.deepEqual(website, {
    name: 'website / Website Build',
    paths: [
      'site/**',
      'apis/**',
      'README.md',
      'scripts/parse_readme.py',
      '.github/workflows/ci.yml',
      '.github/workflows/deploy-website.yml'
    ]
  });
});

test('apidex-hub consolidated CI changes require all three CI checks', () => {
  const checks = getRepositoryProfile('apidex-hub').requiredChecks;
  const result = evaluateRequiredChecks([], {}, checks, ['.github/workflows/ci.yml']);
  assert.deepEqual(result.missing.sort(), [
    'lint',
    'regression-tests / Python Regression Tests',
    'website / Website Build',
  ]);
});

test('ApiDex confirmed-dead catalog remediation is scoped to bot PRs and required checks', () => {
  const profile = getRepositoryProfile('apidex-hub');
  assert.equal(profile.autoMerge.label, 'automerge');
  assert.equal(profile.autoMerge.branchPrefix, 'agent-remediation/');
  assert.equal(profile.autoMerge.sameRepository, true);
  assert.equal(profile.autoMerge.author, 'thanhnguyxnagent[bot]');
  assert.equal(profile.autoMerge.allowTriageBypass, true);
  assert.equal(profile.autoMerge.allowSensitivePaths, true);
  assert.deepEqual(profile.autoMerge.paths, ['apis/**', 'README.md', 'site/index.html', 'site/src/data/apis.json']);
  for (const path of ['apis/vendor/api.md', 'README.md', 'site/index.html', 'site/src/data/apis.json']) {
    assert.ok(profile.autoMerge.paths.some(pattern => matchesPathPattern(path, pattern)), path);
  }
  for (const path of ['scripts/remove_dead_links.py', '.github/workflows/link-checker.yml', 'site/src/main.ts']) {
    assert.ok(!profile.autoMerge.paths.some(pattern => matchesPathPattern(path, pattern)), path);
  }
  assert.deepEqual(profile.requiredChecks.map(check => typeof check === 'string' ? check : check.name), [
    'check-links', 'regression-tests / Python Regression Tests', 'lint', 'website / Website Build'
  ]);
});

test('ApiDex remediation admission enforces the real controller predicate', () => {
  const repository = 'ThanhNguyxnOrg/apidex-hub';
  const profile = getRepositoryProfile('apidex-hub');
  const base = {
    user: { login: 'thanhnguyxnagent[bot]' },
    labels: [{ name: 'automerge' }],
    head: { ref: 'agent-remediation/dead-api-incident-42', repo: { full_name: repository } },
    base: { ref: 'main', repo: { full_name: repository } }
  };
  const allowedPaths = ['apis/vendor/api.md', 'README.md', 'site/index.html', 'site/src/data/apis.json'];

  assert.equal(isPolicyAutoMergeCandidate(base, allowedPaths, profile), true);
  assert.equal(isPolicyAutoMergeCandidate({ ...base, head: { ...base.head, ref: 'feature/cleanup' } }, allowedPaths, profile), false);
  assert.equal(isPolicyAutoMergeCandidate({ ...base, head: { ...base.head, repo: { full_name: 'contributor/apidex-hub' } } }, allowedPaths, profile), false);
  assert.equal(isPolicyAutoMergeCandidate({ ...base, labels: [] }, allowedPaths, profile), false);
  assert.equal(isPolicyAutoMergeCandidate({ ...base, user: { login: 'alice' } }, allowedPaths, profile), false);
  assert.equal(isPolicyAutoMergeCandidate(base, ['apis/vendor/api.md', '.github/workflows/link-checker.yml'], profile), false);
  assert.equal(isPolicyAutoMergeCandidate(base, ['scripts/remove_dead_links.py'], profile), false);
});
