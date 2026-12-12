import test from 'node:test';
import assert from 'node:assert/strict';
import policy from '../../release-policy.json' with { type: 'json' };
import organizationRepositories from '../../organization-repositories.json' with { type: 'json' };
import { applyVersionFile, bumpSemver, highestReleaseLevel } from './release-controller.mjs';
import { getRepositoryProfile } from './check-policy.mjs';

test('every organization repository has exactly one release classification', () => {
  const active = Object.keys(policy.repositories || {});
  const excluded = Object.keys(policy.excluded || {});
  const classified = [...active, ...excluded];
  assert.equal(new Set(classified).size, classified.length, 'release classification contains duplicate repository keys');
  assert.deepEqual(classified.sort(), [...organizationRepositories].sort());
});

test('automatic release profiles declare complete branch and version metadata', () => {
  for (const [name, rule] of Object.entries(policy.repositories || {})) {
    assert.ok(rule.branch, name + ' must declare its release branch');
    assert.ok(['tag', 'commit'].includes(rule.mode), name + ' must declare a supported release mode');
    assert.ok(rule.initialVersion, name + ' must declare an initial version');
    assert.ok(rule.changelogPath, name + ' must declare a changelog path');
    if (rule.dependencyReleaseBatchHours !== undefined) {
      assert.ok(Number.isInteger(rule.dependencyReleaseBatchHours) && rule.dependencyReleaseBatchHours >= 1 &&
        rule.dependencyReleaseBatchHours <= 168, name + ' must declare a bounded maintenance batching window');
    }
    if (rule.releaseWorkflowName) {
      assert.ok(Array.isArray(rule.requiredAssets) && rule.requiredAssets.length > 0,
        name + ' must declare required release assets when it has a build workflow');
    }
  }
});

test('BlendOps uses the central tag-only release contract from its verified v1.0.0 baseline', () => {
  const rule = policy.repositories.blendops;
  assert.ok(rule, 'BlendOps must be enabled in the automatic release policy');
  assert.equal(policy.excluded?.blendops, undefined);
  assert.equal(rule.branch, 'main');
  assert.equal(rule.mode, 'tag');
  assert.match(rule.baselineSha, /^[0-9a-f]{40}$/);
  assert.equal(rule.initialVersion, '1.0.0');
  assert.equal(rule.changelogPath, 'CHANGELOG.md');
  assert.equal(rule.requireSuccessfulChecks, true);
  assert.deepEqual(rule.versionFiles, [
    {
      path: 'package.json',
      kind: 'json',
      jsonPaths: [['version']]
    },
    {
      path: 'package-lock.json',
      kind: 'json',
      jsonPaths: [['version'], ['packages', '', 'version']]
    }
  ]);
  assert.equal(rule.releaseWorkflowName, undefined, 'source-only BlendOps releases do not need a binary build workflow');
  assert.equal(rule.requiredAssets, undefined, 'source-only BlendOps releases must not claim distributable assets');
});

test('agent-skills uses the central tag-only controller and gates release on catalog validation', () => {
  const rule = policy.repositories['agent-skills'];
  assert.ok(rule, 'agent-skills must be enabled in the central release policy');
  assert.equal(policy.excluded?.['agent-skills'], undefined);
  assert.equal(rule.branch, 'main');
  assert.equal(rule.mode, 'tag');
  assert.equal(rule.baselineSha, '58cdac940744a0b083d98cb27578af30996acf700306a4c9bfb0c0a71ac6470e');
  assert.equal(rule.initialVersion, '0.0.0');
  assert.deepEqual(rule.versionFiles, [
    { path: 'package.json', kind: 'json', jsonPaths: [['version']] }
  ]);
  assert.equal(rule.changelogPath, 'CHANGELOG.md');
  assert.equal(rule.requireSuccessfulChecks, true);
  assert.equal(rule.releaseWorkflowName, undefined, 'npm publishing follows the published GitHub Release in the project repository');
  assert.deepEqual(getRepositoryProfile('agent-skills').requiredChecks, ['validate']);
  assert.equal(
    bumpSemver(rule.initialVersion, highestReleaseLevel([{ message: 'feat(npm): add the public package' }])),
    '0.1.0'
  );
});

test('cp-sync releases GitHub tags from v1.0.6 after its CI and live smoke tests pass', () => {
  assert.equal(policy.excluded['cp-sync'], undefined);
  assert.deepEqual(policy.repositories['cp-sync'], {
    branch: 'main',
    mode: 'tag',
    baselineSha: '8829c8fdf9bb6ce9902f2036ee674ea657782592',
    initialVersion: '1.0.6',
    versionFiles: [],
    changelogPath: 'CHANGELOG.md',
    requireSuccessfulChecks: true
  });
  const profile = getRepositoryProfile('cp-sync');
  assert.deepEqual(profile.requiredChecks.map(check => check.name), [
    'test (3.11)', 'test (3.13)', 'Composite action / public Codeforces dry-run',
    'archive', 'Published v1 / public Aizu archive'
  ]);
});

test('Pixelcraft bootstraps from a feature and versions its package and native manifests together', () => {
  const rule = policy.repositories.Pixelcraft;
  assert.equal(policy.excluded.Pixelcraft, undefined);
  assert.equal(rule.mode, 'tag');
  assert.equal(rule.requireSuccessfulChecks, true);
  assert.equal(rule.releaseWorkflowName, 'Package and Publish Pixelcraft');
  assert.deepEqual(rule.requiredAssets, ['pixelcraft-skills.zip', 'pixelcraft-skills.tar.gz', 'SHA256SUMS.txt']);
  assert.deepEqual(getRepositoryProfile('Pixelcraft').requiredChecks, [
    { name: 'skills (18)', workflow: 'validate.yml', appSlug: 'github-actions' },
    { name: 'skills (24)', workflow: 'validate.yml', appSlug: 'github-actions' }
  ]);
  const level = highestReleaseLevel([{ message: 'feat(distribution): enroll Pixelcraft in managed publishing' }]);
  assert.equal(bumpSemver(rule.initialVersion, level), '0.1.0');
  const fixtures = {
    'package.json': { version: '0.1.0' },
    'plugin.json': { version: '0.1.0' },
    '.claude-plugin/plugin.json': { version: '0.1.0' },
    '.claude-plugin/marketplace.json': { plugins: [{ version: '0.1.0' }] },
    '.cursor-plugin/plugin.json': { version: '0.1.0' },
    '.cursor-plugin/marketplace.json': { metadata: { version: '0.1.0' } },
    '.antigravity-plugin/plugin.json': { version: '0.1.0' },
    '.codex-plugin/plugin.json': { version: '0.1.0' },
    '.github/plugin/marketplace.json': { metadata: { version: '0.1.0' }, plugins: [{ version: '0.1.0' }] },
    '.devin-plugin/plugin.json': { version: '0.1.0' },
    'gemini-extension.json': { version: '0.1.0' },
    'website/package.json': { version: '0.1.0' },
    'website/package-lock.json': { version: '0.1.0', packages: { '': { version: '0.1.0' } } },
    'website/src/generated/repo-meta.json': { version: '0.1.0' }
  };
  assert.deepEqual(rule.versionFiles.map(file => file.path).sort(), Object.keys(fixtures).sort());
  for (const file of rule.versionFiles) {
    const updated = JSON.parse(applyVersionFile(file, JSON.stringify(fixtures[file.path]), '0.2.0'));
    if (file.path === '.github/plugin/marketplace.json') {
      assert.equal(updated.metadata.version, '0.2.0', file.path);
      assert.equal(updated.plugins[0].version, '0.2.0', file.path);
    } else if (file.path === 'website/package-lock.json') {
      assert.equal(updated.version, '0.2.0', file.path);
      assert.equal(updated.packages[''].version, '0.2.0', file.path);
    } else {
      assert.equal(updated.plugins?.[0].version ?? updated.metadata?.version ?? updated.version, '0.2.0', file.path);
    }
  }
});

test('excluded repositories explain why automatic releases are disabled', () => {
  for (const [name, reason] of Object.entries(policy.excluded || {})) {
    assert.ok(typeof reason === 'string' && reason.trim().length > 10, name + ' needs a useful exclusion reason');
  }
});

test('MobiTether prepares v0.1.0 and leaves publication to the controller', () => {
  const rule = policy.repositories.MobiTether;
  assert.equal(policy.excluded.MobiTether, undefined);
  assert.equal(rule.uploadToDraftOnly, true);
  assert.equal(rule.requireSuccessfulChecks, true);
  assert.equal(rule.releaseWorkflowName, 'Release Binaries & Desktop Installers');
  assert.equal(bumpSemver(rule.initialVersion, highestReleaseLevel([{ message: 'feat: add desktop workbench' }])), '0.1.0');
  assert.equal(rule.requiredAssets.length, 10);
  assert.equal(new Set(rule.requiredAssets).size, 10);
  const fixtures = {
    'Cargo.toml': '[workspace.package]\nversion = "0.1.0"\n\n[workspace.dependencies]\nfoo = { version = "1.0" }\n',
    'apps/desktop/package.json': '{"version":"0.1.0"}',
    'apps/desktop/src-tauri/Cargo.toml': '[package]\nname = "mobitether-desktop"\nversion = "0.1.0"\n',
    'apps/desktop/src-tauri/tauri.conf.json': '{"version":"0.1.0"}'
  };
  assert.deepEqual(rule.versionFiles.map(file => file.path).sort(), Object.keys(fixtures).sort());
  for (const file of rule.versionFiles) {
    const source = fixtures[file.path];
    const updated = applyVersionFile(file, source, '0.2.0');
    if (file.kind === 'json') assert.equal(JSON.parse(updated).version, '0.2.0');
    else assert.equal(updated, source.replace('version = "0.1.0"', 'version = "0.2.0"'));
  }
});

test('git-account-switcher syncs CLI scripts and pinned README installer tags on release', () => {
  const rule = policy.repositories['git-account-switcher'];
  assert.ok(rule, 'git-account-switcher must be enabled in release-policy.json');
  const fixtures = {
    'bin/git-account-switcher': 'SCRIPT_VERSION="1.0.1"\n',
    'bin/git-account-switcher.ps1': '$SCRIPT_VERSION = "1.0.1"\n',
    'README.md': "The examples pin `v1.0.1`;\n    $tag = 'v1.0.1'\n  tag='v1.0.1'\n"
  };
  assert.deepEqual(rule.versionFiles.map(file => file.path).sort(), Object.keys(fixtures).sort());
  for (const file of rule.versionFiles) {
    const updated = applyVersionFile(file, fixtures[file.path], '1.1.0');
    assert.equal(updated, fixtures[file.path].replaceAll('1.0.1', '1.1.0'), file.path);
  }
});
