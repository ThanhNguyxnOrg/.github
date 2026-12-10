import test from 'node:test';
import assert from 'node:assert/strict';
import { getRepositoryProfile } from './check-policy.mjs';
import {
  classifyPullRequestLabels,
  analyzeDependencyUpdate,
  analyzeTrustedGitHubActionsUpdate,
  reconcileTrustedActionsReasons,
  assessPullRequestRisk,
  assessReviewFeedback,
  isReviewedMajorCandidate,
  classifyVersionUpdate,
  requiredCheckReviewReason,
  isAutoMergeCheckReady,
  domainVerificationState,
  isPolicyAutoMergeCandidate,
  reconcilePolicyTriageReason,
  buildEnablePullRequestAutoMergeRequest,
  expandChangedFilePaths,
  getBlockingPullRequestLabels,
  getControllerOwnedStaleRiskLabels,
  shouldDisableAutoMergeForDeferredState,
  shouldDisableAutoMergeForKnownReviewHold,
  isTransientAutoMergeError,
  evaluateCheckRollup,
  isDependencyManifestPath,
  pullRequestCheckSha,
  resolvePullRequestEvent,
  matchesPullRequestEvent,
  processPullRequest
} from './agent-controller.mjs';

test('dependency labels stay descriptive and do not themselves force review', () => {
  const labels = classifyPullRequestLabels(
    { title: 'Bump lodash from 4.17.20 to 4.17.21', user: { login: 'dependabot[bot]' } },
    ['package.json', 'package-lock.json']
  );
  assert.ok(labels.includes('automated'));
  assert.ok(labels.includes('dependencies'));
  assert.ok(!labels.includes('needs-review'));
});

test('explicit breaking changes in human PR titles or bodies require the breaking label', () => {
  const base = { user: { login: 'contributor' } };
  assert.ok(classifyPullRequestLabels({
    ...base,
    title: 'feat: change skill inputs',
    body: 'BREAKING CHANGE: rename required inputs'
  }, ['skills/new-skill.md']).includes('breaking'));
  assert.ok(classifyPullRequestLabels({
    ...base,
    title: 'feat!: change skill inputs',
    body: 'This updates the contribution format.'
  }, ['skills/new-skill.md']).includes('breaking'));
});

test('major and downgrade dependency updates receive the major-update label', () => {
  const major = classifyPullRequestLabels(
    { title: 'Bump package from 1.4.0 to 2.0.0', user: { login: 'dependabot[bot]' } },
    ['package.json']
  );
  const downgrade = classifyPullRequestLabels(
    { title: 'Bump package from 2.0.0 to 1.9.0', user: { login: 'renovate[bot]' } },
    ['package.json']
  );
  assert.ok(major.includes('major-update'));
  assert.ok(downgrade.includes('major-update'));
});

test('PR title and changed files produce useful type and area labels', () => {
  const labels = classifyPullRequestLabels(
    { title: 'feat(editor): add keyboard shortcuts', user: { login: 'contributor' } },
    ['src/components/Editor.tsx', 'tests/editor.test.ts']
  );
  assert.ok(labels.includes('enhancement'));
  assert.ok(labels.includes('frontend'));
  assert.ok(labels.includes('tests'));
  assert.ok(!labels.includes('triage-needed'));
});

test('Dependabot compatibility-score URLs do not create false security risk', () => {
  const pr = {
    title: 'chore(deps): bump dotenv from 18.0.9 to 18.0.10',
    body: '[Dependabot compatibility score](https://docs.github.com/en/github/managing-security-vulnerabilities/about-security-updates)',
    user: { login: 'dependabot[bot]' }
  };
  const labels = classifyPullRequestLabels(pr, ['package.json', 'package-lock.json']);
  const risk = assessPullRequestRisk(pr, ['package.json', 'package-lock.json']);
  assert.ok(!labels.includes('security'));
  assert.equal(risk.requiresHumanReview, false);
  assert.equal(risk.dependency.versionRisk, 'patch');
  assert.deepEqual(risk.dependency.reasons, []);
});

test('Dependabot release-note history does not create false security or breaking holds', () => {
  const pr = {
    title: 'chore(deps): bump source-map-js from 1.2.1 to 1.2.2',
    body: [
      'Bumps source-map-js from 1.2.1 to 1.2.2.',
      '<details>',
      '<summary>Release notes</summary>',
      'This historical release text mentions security fixes, vulnerabilities, CVE-2026-93749, and breaking changes.',
      '</details>'
    ].join('\n'),
    user: { login: 'dependabot[bot]' }
  };
  const files = ['package.json', 'package-lock.json'];
  const labels = classifyPullRequestLabels(pr, files);
  const risk = assessPullRequestRisk(pr, files);
  const dependency = analyzeDependencyUpdate(pr, files);

  assert.ok(!labels.includes('security'));
  assert.ok(!labels.includes('breaking'));
  assert.equal(risk.requiresHumanReview, false);
  assert.equal(dependency.eligible, true);
  assert.deepEqual(dependency.reasons, []);
});

test('explicit security and breaking signals in the Dependabot summary still require review', () => {
  const security = {
    title: 'Bump openssl to fix CVE-2026-12345',
    body: 'Security update for CVE-2026-12345.<details><summary>Release notes</summary>History.</details>',
    user: { login: 'dependabot[bot]' }
  };
  const breaking = {
    title: 'Bump framework from 1.2.0 to 1.3.0',
    body: 'Breaking: this update changes the public API.<details><summary>Release notes</summary>History.</details>',
    user: { login: 'dependabot[bot]' }
  };

  assert.ok(classifyPullRequestLabels(security, ['package.json']).includes('security'));
  assert.ok(classifyPullRequestLabels(breaking, ['package.json']).includes('breaking'));
  assert.ok(assessPullRequestRisk(security, ['package.json']).requiresHumanReview);
  assert.ok(assessPullRequestRisk(breaking, ['package.json']).requiresHumanReview);
});


test('stale classification labels are removed only when the latest label event belongs to the controller bot', () => {
  const pullRequest = {
    labels: [{ name: 'security' }, { name: 'breaking' }, { name: 'major-update' }]
  };
  const events = [
    {
      id: 1, event: 'labeled', created_at: '2026-11-16T10:00:00Z',
      label: { name: 'security' }, actor: { login: 'maintainer' }
    },
    {
      id: 2, event: 'labeled', created_at: '2026-11-16T10:01:00Z',
      label: { name: 'security' }, actor: { login: 'thanhnguyxnagent[bot]' }
    },
    {
      id: 3, event: 'labeled', created_at: '2026-11-16T10:02:00Z',
      label: { name: 'breaking' }, actor: { login: 'maintainer' }
    },
    {
      id: 4, event: 'labeled', created_at: '2026-11-16T10:03:00Z',
      label: { name: 'major-update' }, actor: { login: 'other-bot[bot]' }
    }
  ];

  assert.deepEqual(
    getControllerOwnedStaleRiskLabels(pullRequest, [], events),
    ['security']
  );
});

test('stale label cleanup fails closed for unknown provenance, missing history, and a later human veto', () => {
  const pullRequest = {
    labels: [{ name: 'security' }, { name: 'breaking' }, { name: 'major-update' }]
  };
  const events = [
    {
      id: 1, event: 'labeled', created_at: '2026-11-16T10:00:00Z',
      label: { name: 'security' }, actor: { login: 'thanhnguyxnagent[bot]' }
    },
    {
      id: 2, event: 'labeled', created_at: '2026-11-16T10:01:00Z',
      label: { name: 'security' }, actor: { login: 'maintainer' }
    },
    {
      id: 3, event: 'unlabeled', created_at: '2026-11-16T10:02:00Z',
      label: { name: 'breaking' }, actor: { login: 'thanhnguyxnagent[bot]' }
    }
  ];

  assert.deepEqual(getControllerOwnedStaleRiskLabels(pullRequest, [], events), []);
  assert.deepEqual(getControllerOwnedStaleRiskLabels(pullRequest, [], []), []);
});

test('a risk label still supported by refreshed metadata is never considered stale', () => {
  const pullRequest = { labels: [{ name: 'security' }, { name: 'breaking' }] };
  const events = [{
    id: 1, event: 'labeled', created_at: '2026-11-16T10:00:00Z',
    label: { name: 'security' }, actor: { login: 'thanhnguyxnagent[bot]' }
  }];
  assert.deepEqual(
    getControllerOwnedStaleRiskLabels(pullRequest, ['security'], events),
    []
  );
});

test('unresolved review threads and changes-requested reviews keep PRs in human review', () => {
  const unresolved = assessReviewFeedback(
    [{ state: 'COMMENTED' }],
    [{ isResolved: false }, { isResolved: true }]
  );
  const changesRequested = assessReviewFeedback(
    [{ user: { login: 'reviewer' }, state: 'CHANGES_REQUESTED', submitted_at: '2026-11-14T10:00:00Z' }],
    [{ isResolved: true }]
  );
  const supersededRequest = assessReviewFeedback(
    [
      { user: { login: 'reviewer' }, state: 'CHANGES_REQUESTED', submitted_at: '2026-11-14T10:00:00Z' },
      { user: { login: 'reviewer' }, state: 'APPROVED', submitted_at: '2026-11-14T11:00:00Z' }
    ],
    [{ isResolved: true }]
  );
  const clean = assessReviewFeedback(
    [{ state: 'APPROVED' }],
    [{ isResolved: true }]
  );

  assert.equal(unresolved.requiresHumanReview, true);
  assert.ok(unresolved.reasons.includes('unresolved-review-threads'));
  assert.equal(unresolved.unresolvedThreads, 1);
  assert.equal(changesRequested.requiresHumanReview, true);
  assert.ok(changesRequested.reasons.includes('changes-requested'));
  assert.equal(supersededRequest.requiresHumanReview, false);
  assert.equal(clean.requiresHumanReview, false);
  assert.deepEqual(clean.reasons, []);
});

test('security and workflow changes are explicitly classified', () => {
  const labels = classifyPullRequestLabels(
    { title: 'fix: patch CVE-2026-12345', body: 'Resolves a dependency vulnerability.', user: { login: 'contributor' } },
    ['.github/workflows/ci.yml']
  );
  assert.ok(labels.includes('security'));
  assert.ok(labels.includes('workflow-update'));
  assert.ok(labels.includes('bug'));
});

test('unclassified PRs receive the triage-needed label', () => {
  const labels = classifyPullRequestLabels(
    { title: 'Update project files', user: { login: 'contributor' } },
    ['misc/data.bin']
  );
  assert.ok(labels.includes('triage-needed'));
});

test('dependency update classification remains SemVer-aware across grouped summaries', () => {
  assert.equal(classifyVersionUpdate('Bump foo from 1.2.3 to 1.2.4'), 'patch');
  assert.equal(classifyVersionUpdate('Bump foo from 1.2.3 to 1.4.0'), 'minor');
  assert.equal(classifyVersionUpdate('Bump foo from 1.2.3 to 2.0.0'), 'major');
  assert.equal(classifyVersionUpdate('Bump actions/checkout from 4 to 5'), 'major');
  assert.equal(classifyVersionUpdate('chore(deps): update platformdirs requirement from >=4.3.0 to >=4.12.4'), 'minor');
  assert.equal(classifyVersionUpdate('chore(deps): update numpy requirement from >=2.0.0 to >=2.2.6'), 'minor');
  assert.equal(classifyVersionUpdate('chore(deps): update pymupdf requirement from >=1.25.0 to >=1.28.2'), 'minor');
  assert.equal(classifyVersionUpdate('Updates foo from 1.2.3 to 1.2.4\nUpdates bar from 0.9.1 to 0.10.0'), 'major');
  assert.equal(classifyVersionUpdate('| Package | From | To |\n| [foo](https://example.com) | \x601.0.0\x60 | \x602.0.0\x60 |'), 'major');
  assert.equal(classifyVersionUpdate('| Package | From | To |\n| foo | \x602.0.0\x60 | \x601.9.0\x60 |'), 'downgrade');
  assert.equal(classifyVersionUpdate('Update dependencies'), 'unknown');
  assert.equal(
    classifyVersionUpdate('chore(deps-dev): update ruff requirement from <1.0,>=0.17.4 to >=0.17.5,<1.0 in /requirements'),
    'patch'
  );
  assert.equal(
    classifyVersionUpdate('Bump package requirement from >=1.2.0,<2.0.0 to >=1.2.1,<3.0.0'),
    'unknown',
    'changing more than one constraint bound must not be treated as a patch'
  );
  assert.equal(
    classifyVersionUpdate('Bump package requirement from >=1.2.0,<2.0.0 to >=1.2.1,<2.0.0'),
    'patch',
    'a single lower-bound update with an unchanged upper bound can be classified'
  );
  assert.equal(
    classifyVersionUpdate('deps(cargo): bump toml from 1.2.0+spec-1.1.0 to 1.2.1+spec-1.1.0 in /src-tauri'),
    'patch'
  );
  assert.equal(
    classifyVersionUpdate('Bump Python package from 1.2.0+local.1 to 1.2.1+local.1'),
    'unknown',
    'PEP 440 local versions must not be treated as Cargo build metadata'
  );
  assert.equal(
    classifyVersionUpdate('Bump Python package from 1!9.0 to 1.1.0'),
    'unknown',
    'PEP 440 epoch prefixes must not be partially parsed as ordinary releases'
  );
  assert.equal(
    classifyVersionUpdate('Bump foo from 1.2.* to 1.3.*'),
    'unknown',
    'npm X-ranges must not be normalized into ordinary version numbers'
  );
  assert.equal(
    classifyVersionUpdate('Bump foo from 1.2.* to 1.3.*.'),
    'unknown',
    'trailing prose punctuation must not hide a wildcard range'
  );
  assert.equal(
    classifyVersionUpdate('Bump foo requirement from 1.2.*,>=*1.2.3* to 1.3.*,>=*1.2.4*'),
    'unknown',
    'a wildcard in one comparator must not pair with Markdown emphasis in another'
  );
  assert.equal(
    classifyVersionUpdate('Bump foo from *1.2.3* to *1.2.4*'),
    'patch',
    'paired Markdown emphasis around concrete versions remains supported'
  );
  assert.equal(
    classifyVersionUpdate('Bump foo from *1.2.3* to *1.2.4*.'),
    'patch',
    'trailing sentence punctuation after Markdown emphasis remains supported'
  );
  const unsafeWildcardRange = analyzeDependencyUpdate(
    {
      title: 'chore(deps): bump foo from 1.2.* to 1.3.*',
      body: 'Bumps foo from 1.2.* to 1.3.*',
      user: { login: 'dependabot[bot]' }
    },
    ['package.json']
  );
  assert.equal(unsafeWildcardRange.eligible, false);
  assert.equal(unsafeWildcardRange.versionRisk, 'unknown');
  assert.equal(
    classifyVersionUpdate('Updates foo from 1.2.3 to 1.2.4\n\n| bar | 1.2.* | 2.0.* |'),
    'unknown',
    'wildcard-only headerless table rows must not be ignored behind a safe prose patch'
  );
  const unsafeMixedWildcardGroup = analyzeDependencyUpdate(
    {
      title: 'chore(deps): bump grouped dependencies with 2 updates',
      body: 'Updates foo from 1.2.3 to 1.2.4\n\n| bar | 1.2.* | 2.0.* |',
      user: { login: 'dependabot[bot]' }
    },
    ['package.json']
  );
  assert.equal(unsafeMixedWildcardGroup.eligible, false);
  assert.equal(unsafeMixedWildcardGroup.versionRisk, 'unknown');
  assert.equal(
    classifyVersionUpdate('Updates foo from 1.2.3 to 1.2.4\n\n| bar | 1.x | 2.x |'),
    'unknown',
    'npm x-ranges in a headerless table must not be ignored behind a safe prose patch'
  );
  assert.equal(
    classifyVersionUpdate('Updates foo from 1.2.3 to 1.2.4\n\n| bar | _1.2.*_ | _2.0.*_ |'),
    'unknown',
    'Markdown-emphasized npm wildcard endpoints must remain fail-closed'
  );
  assert.equal(
    classifyVersionUpdate('Updates foo from 1.2.3 to 1.2.4\n\n| bar | =1.x | =2.x |'),
    'unknown',
    'equality-prefixed npm X-ranges in grouped tables must fail closed'
  );
  const unsafeXRangeGroup = analyzeDependencyUpdate(
    {
      title: 'chore(deps): bump grouped dependencies with 2 updates',
      body: 'Updates foo from 1.2.3 to 1.2.4\n\n| bar | 1.x | 2.x |',
      user: { login: 'dependabot[bot]' }
    },
    ['package.json']
  );
  assert.equal(unsafeXRangeGroup.eligible, false);
  assert.equal(unsafeXRangeGroup.versionRisk, 'unknown');
  assert.equal(
    classifyVersionUpdate('Updates foo from 1.2.3 to 1.2.4\n\n| bar | >=1.0,==1.2.* | >=1.0,==2.0.* |'),
    'unknown',
    'wildcard components inside compound constraints must prevent table skipping'
  );
  assert.equal(
    classifyVersionUpdate('Updates foo from 1.2.3 to 1.2.4\n\n| bar | >=1.0,==_1.2.*_ | >=1.0,==_2.0.*_ |'),
    'unknown',
    'emphasized wildcard components inside compound constraints must fail closed'
  );
  assert.equal(
    classifyVersionUpdate('Updates foo from 1.2.3 to 1.2.4\n\n| bar | >=1.0,==**1.2.*** | >=1.0,==**2.0.*** |'),
    'unknown',
    'asterisk-emphasized wildcard components inside compound constraints must fail closed'
  );
  const unsafeCompoundWildcardGroup = analyzeDependencyUpdate(
    {
      title: 'chore(deps): bump grouped dependencies with 2 updates',
      body: 'Updates foo from 1.2.3 to 1.2.4\n\n| bar | >=1.0,==1.2.* | >=1.0,==2.0.* |',
      user: { login: 'dependabot[bot]' }
    },
    ['requirements.txt']
  );
  assert.equal(unsafeCompoundWildcardGroup.eligible, false);
  assert.equal(unsafeCompoundWildcardGroup.versionRisk, 'unknown');
  assert.equal(
    classifyVersionUpdate('Updates foo from 1.2.3 to 1.2.4\n\n| bar | 1.x.x | 2.x.x |'),
    'unknown',
    'multiple npm x-range components must not be ignored beside a safe prose patch'
  );
  assert.equal(
    classifyVersionUpdate('Updates foo from 1.2.3 to 1.2.4\n\n| bar | 1.*.* | 2.*.* |'),
    'unknown',
    'multiple npm wildcard components must remain fail-closed'
  );
  assert.equal(
    classifyVersionUpdate('Updates foo from 1.2.3 to 1.2.4\n\n| bar | *1.x.x* | *2.x.x* |'),
    'unknown',
    'single-asterisk Markdown emphasis around repeated x-ranges must remain fail-closed'
  );
  const unsafeMultiWildcardGroup = analyzeDependencyUpdate(
    {
      title: 'chore(deps): bump grouped dependencies with 2 updates',
      body: 'Updates foo from 1.2.3 to 1.2.4\n\n| bar | 1.x.x | 2.x.x |',
      user: { login: 'dependabot[bot]' }
    },
    ['package.json']
  );
  assert.equal(unsafeMultiWildcardGroup.eligible, false);
  assert.equal(unsafeMultiWildcardGroup.versionRisk, 'unknown');
  assert.equal(
    classifyVersionUpdate('Bump foo requirement from ^1.0.0 >=1.2.0 to ^2.0.0 >=1.2.1'),
    'unknown',
    'unsupported npm range operators must not be discarded during extraction'
  );
  assert.equal(
    classifyVersionUpdate('Updates foo from 1.2.3 to 1.2.4\nUpdates bar from 1.0.0 to 2.0.0 || 3.0.0'),
    'unknown',
    'npm range alternatives in prose must not be removed as Markdown table syntax'
  );
  const unsafeNpmRange = analyzeDependencyUpdate(
    {
      title: 'chore(deps): update foo requirement',
      body: 'Updates foo requirement from ^1.0.0 >=1.2.0 to ^2.0.0 >=1.2.1',
      user: { login: 'dependabot[bot]' }
    },
    ['package.json']
  );
  assert.equal(unsafeNpmRange.eligible, false);
  assert.equal(unsafeNpmRange.versionRisk, 'unknown');
  assert.equal(
    classifyVersionUpdate('| foo | 1.2.3 | 1.2.4 |\n| bar | unknown | latest |'),
    'unknown',
    'unparseable rows in a grouped version table must not be dropped'
  );
  assert.equal(
    classifyVersionUpdate('| foo | unknown | latest |\n| bar | 1.2.3 | 1.2.4 |'),
    'unknown',
    'an unparseable first row in a headerless grouped version table must fail closed'
  );
  const unsafeHeaderlessGroup = analyzeDependencyUpdate(
    {
      title: 'build(deps): bump grouped group with 2 updates',
      body: '| foo | unknown | latest |\n| bar | 1.2.3 | 1.2.4 |',
      user: { login: 'dependabot[bot]' }
    },
    ['package-lock.json']
  );
  assert.equal(unsafeHeaderlessGroup.eligible, false);
  assert.equal(unsafeHeaderlessGroup.versionRisk, 'unknown');
  assert.equal(
    classifyVersionUpdate('Bump package from 1.2.3-rc.1 to 1.2.3'),
    'unknown',
    'prerelease transitions must fail closed until their ecosystem-specific ordering is parsed'
  );
  assert.equal(classifyVersionUpdate('Bump golang.org/x/crypto from 0.58.0 to 0.59.0'), 'major');
  assert.equal(
    classifyVersionUpdate('Bump foo from 1.2.3 to 1.2.4\nBump bar from 2.0.0 to latest'),
    'unknown',
    'unparseable members of a grouped update must fail closed'
  );
});
test('grouped Dependabot summaries classify documented breaking changes', () => {
  const labels = classifyPullRequestLabels(
    {
      title: 'build(deps): bump the rust-dependencies group in /src-tauri with 3 updates',
      body: 'Updates uuid from 1.29.0 to 1.29.1\nUpdates mft from 0.9.1 to 0.10.0\n<li><strong>Breaking:</strong> mft no longer depends on winstructs.</li>',
      user: { login: 'dependabot[bot]' }
    },
    ['src-tauri/Cargo.lock', 'src-tauri/Cargo.toml']
  );
  assert.ok(labels.includes('automated'));
  assert.ok(labels.includes('dependencies'));
  assert.ok(labels.includes('backend'));
  assert.ok(labels.includes('maintenance'));
  assert.ok(labels.includes('breaking'));
  assert.ok(!labels.includes('triage-needed'));
});

test('GitHub transient unstable merge state waits instead of blocking Auto-merge', () => {
  assert.equal(isTransientAutoMergeError(new Error('Pull request is in unstable status')), true);
  assert.equal(isTransientAutoMergeError('Pull request Pull request is in unstable status'), true);
  assert.equal(isTransientAutoMergeError(new Error('Merge already in progress')), true);
  assert.equal(isTransientAutoMergeError(new Error('Validation failed: required status check failed')), false);
  assert.equal(isTransientAutoMergeError(new Error('Auto-merge is disabled for this repository')), false);
});

test('check rollup requires evidence and rejects failed or incomplete checks', () => {
  assert.equal(evaluateCheckRollup([], {}, ['tests']), 'missing');
  assert.equal(evaluateCheckRollup([{ name: 'tests', status: 'in_progress' }], {}, ['tests']), 'pending');
  assert.equal(evaluateCheckRollup([{ name: 'tests', status: 'completed', conclusion: 'failure' }], {}, ['tests']), 'failure');
  assert.equal(evaluateCheckRollup([{ name: 'tests', status: 'completed', conclusion: 'success' }], {}, ['tests']), 'success');
  assert.equal(evaluateCheckRollup([], {}, []), 'unconfigured');
});

test('required check failures, missing gates and non-applicable profiles route to human review', () => {
  assert.equal(requiredCheckReviewReason('failure'), 'required-checks-failure');
  assert.equal(requiredCheckReviewReason('missing'), 'required-checks-missing');
  assert.equal(requiredCheckReviewReason('unconfigured'), 'required-checks-unconfigured');
  assert.equal(requiredCheckReviewReason('not-applicable'), 'required-checks-not-applicable');
  assert.equal(requiredCheckReviewReason('pending'), null);
  assert.equal(requiredCheckReviewReason('success'), null);
});

test('CI registration grace anchors to the newer of PR creation and latest head commit', () => {
  const now = Date.parse('2026-12-06T12:00:00Z');
  const pr = headAge => ({
    // An old PR whose Dependabot branch was just rebased gets a fresh grace.
    created_at: new Date(now - 600 * 60_000).toISOString(),
    head_commit_at: new Date(now - headAge * 60_000).toISOString(),
    updated_at: new Date(now).toISOString()
  });
  assert.equal(requiredCheckReviewReason('missing', pr(0), now), null);
  assert.equal(requiredCheckReviewReason('missing', pr(19), now), null);
  assert.equal(requiredCheckReviewReason('missing', pr(20), now), 'required-checks-missing');
  assert.equal(requiredCheckReviewReason('missing', pr(60), now), 'required-checks-missing');
  assert.equal(requiredCheckReviewReason('missing', pr(-1), now), 'required-checks-missing');

  // A recently opened PR still gets registration grace even when its head
  // commit is old; PR creation is a fallback, not a replacement for head time.
  assert.equal(requiredCheckReviewReason('missing', {
    created_at: new Date(now).toISOString(),
    head_commit_at: new Date(now - 60 * 60_000).toISOString()
  }, now), null);
  assert.equal(requiredCheckReviewReason('missing', {
    created_at: new Date(now).toISOString()
  }, now), null);

  // Minor future clock skew is tolerated; larger skew and stale/unknown anchors fail closed.
  assert.equal(requiredCheckReviewReason('missing', {
    created_at: new Date(now + 20_000).toISOString()
  }, now), null);
  assert.equal(requiredCheckReviewReason('missing', {
    created_at: new Date(now + 31_000).toISOString()
  }, now), 'required-checks-missing');
  assert.equal(requiredCheckReviewReason('missing', {
    created_at: new Date(now - 60 * 60_000).toISOString(),
    head_commit_at: new Date(now - 60 * 60_000).toISOString()
  }, now), 'required-checks-missing');
  assert.equal(requiredCheckReviewReason('missing', {}, now), 'required-checks-missing');
  assert.equal(requiredCheckReviewReason('failure', pr(1), now), 'required-checks-failure');
  assert.equal(requiredCheckReviewReason('unconfigured', pr(1), now), 'required-checks-unconfigured');
  assert.equal(isAutoMergeCheckReady('missing'), false);
});

test('only a configured owner decision on the exact current head authorizes reviewed dependency updates', () => {
  const sha = 'a'.repeat(40);
  const pr = { head: { sha }, user: { login: 'dependabot[bot]' } };
  const approval = { user: { login: 'RealThanhNguyxn' }, state: 'APPROVED', commit_id: sha,
    author_association: 'OWNER', submitted_at: '2026-12-06T11:00:00Z' };
  const later = { ...approval, state: 'COMMENTED', submitted_at: '2026-12-06T11:30:00Z' };
  const veto = { ...approval, state: 'CHANGES_REQUESTED', submitted_at: '2026-12-06T11:20:00Z' };
  assert.equal(assessReviewFeedback([approval, later], [], pr).ownerApprovedCurrentHead, true);
  assert.equal(assessReviewFeedback([approval], [], { ...pr, head: { sha: 'b'.repeat(40) } }).ownerApprovedCurrentHead, false);
  assert.equal(assessReviewFeedback([{ ...approval, user: { login: 'someone-else' } }], [], pr).ownerApprovedCurrentHead, false);
  assert.equal(assessReviewFeedback([{ ...approval, author_association: 'NONE' }], [], pr).ownerApprovedCurrentHead, false);
  assert.equal(assessReviewFeedback([approval, veto, later], [], pr).requiresHumanReview, true);
  assert.equal(assessReviewFeedback([approval, veto, later], [], pr).ownerApprovedCurrentHead, false);
  assert.equal(assessReviewFeedback([approval, { ...approval, state: 'DISMISSED', submitted_at: later.submitted_at }], [], pr).ownerApprovedCurrentHead, false);
  assert.equal(assessReviewFeedback([approval], [{ isResolved: false }], pr).requiresHumanReview, true);
});

test('reviewed-major scope does not bypass security, source changes, unknown versions or manual vetoes', () => {
  const repo = { full_name: 'ThanhNguyxnOrg/cogmint' };
  const pr = { title: 'Bump base64 from 0.22.1 to 0.23.1', user: { login: 'dependabot[bot]' },
    head: { repo }, base: { repo, ref: 'main' } };
  const files = ['src-tauri/Cargo.toml', 'src-tauri/Cargo.lock'];
  const policy = { autoMergeReviewedMajorDependencies: true };
  const profile = getRepositoryProfile('cogmint');
  const risk = assessPullRequestRisk(pr, files);
  assert.equal(isReviewedMajorCandidate(pr, risk, risk.reasons, policy, profile), true);
  assert.equal(isReviewedMajorCandidate(pr, risk, risk.reasons, {}, profile), false);
  assert.equal(isReviewedMajorCandidate(pr, risk, risk.reasons, policy, { ...profile, requiredChecks: [] }), false);
  for (const veto of ['do-not-merge', 'security', 'breaking', 'ci-failed', 'merge-conflict', 'workflow-update']) {
    assert.equal(isReviewedMajorCandidate(pr, risk, [...risk.reasons, veto], policy, profile), false, veto);
  }
  for (const changed of [
    { pr: { ...pr, title: 'Update base64' }, files },
    { pr: { ...pr, title: 'Bump base64 from 0.23.1 to 0.22.1' }, files },
    { pr: { ...pr, body: 'Security update for CVE-2026-12345' }, files },
    { pr, files: [...files, 'src-tauri/src/lib.rs'] },
    { pr: { ...pr, head: { repo: { full_name: 'fork/cogmint' } } }, files }
  ]) {
    const assessed = assessPullRequestRisk(changed.pr, changed.files);
    assert.equal(isReviewedMajorCandidate(changed.pr, assessed, assessed.reasons, policy, profile), false);
  }
});

test('Auto-merge is not admitted until every required check is successful', () => {
  assert.equal(isAutoMergeCheckReady('pending'), false);
  assert.equal(isAutoMergeCheckReady('failure'), false);
  assert.equal(isAutoMergeCheckReady('missing'), false);
  assert.equal(isAutoMergeCheckReady('unconfigured'), false);
  assert.equal(isAutoMergeCheckReady('success'), true);
});

test('SkillGauge requires a path-scoped commit status on the exact changed head', () => {
  const profile = getRepositoryProfile('SkillGauge');
  assert.ok(profile.requiredChecks.some(check =>
    typeof check === 'object' &&
    check.name === 'skillgauge/verification' &&
    check.kind === 'status' &&
    check.paths.includes('skills/**/*.md')
  ));
});

test('domain verification defers before handoff, preserves review holds, and recognizes completed handoff', () => {
  const profile = {
    pendingLabel: 'skill-verification-pending',
    reviewHoldLabel: 'skill-verification-review',
    autoMerge: {
      label: 'automerge',
      branchPrefix: 'contrib-',
      sameRepository: true,
      paths: ['skills/**/*.md'],
      deferUntilHandoff: true
    }
  };
  const repository = 'ThanhNguyxnOrg/SkillGauge';
  const scopedPr = {
    labels: [],
    head: { ref: 'contrib-add-skill', repo: { full_name: repository } },
    base: { repo: { full_name: repository } }
  };
  assert.equal(domainVerificationState({ labels: [{ name: 'skill-verification-pending' }] }, profile), 'pending');
  assert.equal(domainVerificationState({ labels: [{ name: 'skill-verification-review' }] }, profile), 'review');
  assert.equal(domainVerificationState(scopedPr, profile, ['skills/new-skill.md']), 'pending');
  assert.equal(domainVerificationState({ ...scopedPr, labels: [{ name: 'automerge' }] }, profile, ['skills/new-skill.md']), 'ready');
  assert.equal(domainVerificationState(scopedPr, profile, ['README.md']), 'ready');
});

test('Cogmint permits only labeled, same-repo Agent pricing refresh PRs through its CI gate', () => {
  const profile = getRepositoryProfile('cogmint');
  const repo = { full_name: 'ThanhNguyxnOrg/cogmint' };
  const pr = {
    title: 'chore: sync bundled model pricing',
    user: { login: 'thanhnguyxnagent[bot]' },
    labels: [{ name: 'pricing-sync' }],
    head: { ref: 'thanhnguyxnagent/pricing-sync', repo },
    base: { ref: 'main', repo }
  };
  const files = ['src-tauri/resources/pricing.json'];
  assert.ok(isPolicyAutoMergeCandidate(pr, files, profile));
  assert.ok(!assessPullRequestRisk(pr, files).requiresHumanReview);
  assert.ok(!isPolicyAutoMergeCandidate({ ...pr, labels: [{ name: 'automerge' }] }, files, profile));
  assert.ok(!isPolicyAutoMergeCandidate({ ...pr, user: { login: 'contributor' } }, files, profile));
  assert.ok(!isPolicyAutoMergeCandidate({ ...pr, head: { ...pr.head, ref: 'other-automation' } }, files, profile));
  assert.ok(!isPolicyAutoMergeCandidate({ ...pr, head: { ...pr.head, repo: { full_name: 'fork/cogmint' } } }, files, profile));
  assert.ok(!isPolicyAutoMergeCandidate(pr, [...files, 'src-tauri/src/usage/pricing.rs'], profile));
  assert.deepEqual(profile.requiredChecks, [
    'verify / Typecheck', 'rust (ubuntu-latest)', 'rust (macos-latest)', 'rust (windows-latest)'
  ].map(name => ({ name, appSlug: 'github-actions' })));
});

test('Conventional Commit breaking marker applies to every type and optional scope', () => {
  for (const title of [
    'chore!: rename required skill inputs',
    'docs(api)!: change response schema',
    'feat!: change required skill inputs',
    'fix(parser)!: reject legacy format'
  ]) {
    assert.ok(classifyPullRequestLabels({ user: { login: 'contributor' }, title, body: 'No other risk signals.' }, ['skills/new.md']).includes('breaking'), title);
  }
  assert.ok(!classifyPullRequestLabels({ user: { login: 'contributor' }, title: 'chore: update metadata', body: 'Routine maintenance.' }, ['skills/new.md']).includes('breaking'));
});

test('native Auto-merge mutation binds admission to the exact validated head SHA', () => {
  const pullRequest = {
    node_id: 'PR_kwDOExpectedHead',
    head: { sha: 'b'.repeat(40) }
  };
  const request = buildEnablePullRequestAutoMergeRequest(pullRequest, 'squash');
  assert.equal(request.variables.pullRequestId, pullRequest.node_id);
  assert.equal(request.variables.mergeMethod, 'SQUASH');
  assert.equal(request.variables.expectedHeadOid, pullRequest.head.sha);
  assert.match(request.query, /expectedHeadOid:\s*\$expectedHeadOid/);
  assert.throws(() => buildEnablePullRequestAutoMergeRequest({ node_id: pullRequest.node_id, head: {} }, 'squash'), /Validated PR head SHA is unavailable/);
});

test('renamed files are checked using both their previous and current paths', () => {
  const changedPaths = expandChangedFilePaths([
    { filename: 'skills/new/readme.md', previous_filename: 'README.md', status: 'renamed' },
    { filename: 'skills/new/meta.json', status: 'added' }
  ]);
  assert.deepEqual(changedPaths, ['skills/new/readme.md', 'README.md', 'skills/new/meta.json']);

  const profile = {
    autoMerge: {
      label: 'automerge',
      branchPrefix: 'contrib-',
      sameRepository: true,
      paths: ['skills/**/*.md']
    }
  };
  const repository = 'ThanhNguyxnOrg/SkillGauge';
  const pr = {
    user: { login: 'contributor' },
    labels: [{ name: 'automerge' }],
    head: { ref: 'contrib-add-skill', repo: { full_name: repository } },
    base: { repo: { full_name: repository } }
  };
  assert.equal(isPolicyAutoMergeCandidate(pr, changedPaths, profile), false);
});

test('known review holds cancel an already queued native Auto-merge while mergeability is unknown', () => {
  const queued = { node_id: 'PR_kwDOExample', auto_merge: { enabled_at: '2026-11-16T00:00:00Z' } };
  const notQueued = { node_id: 'PR_kwDOExample', auto_merge: null };
  assert.equal(shouldDisableAutoMergeForKnownReviewHold(queued, ['domain-verification-review']), true);
  assert.equal(shouldDisableAutoMergeForKnownReviewHold(queued, ['security']), true);
  assert.equal(shouldDisableAutoMergeForKnownReviewHold(queued, []), false);
  assert.equal(shouldDisableAutoMergeForKnownReviewHold(notQueued, ['security']), false);
});

test('deferred verification or a changed head cancels an already queued native Auto-merge', () => {
  const queued = { node_id: 'PR_kwDOExample', auto_merge: { enabled_at: '2026-11-16T00:00:00Z' } };
  const notQueued = { node_id: 'PR_kwDOExample', auto_merge: null };
  assert.equal(shouldDisableAutoMergeForDeferredState(queued, { verificationPending: true }), true);
  assert.equal(shouldDisableAutoMergeForDeferredState(queued, { headChanged: true }), true);
  assert.equal(shouldDisableAutoMergeForDeferredState(queued, { baseChanged: true }), true);
  assert.equal(shouldDisableAutoMergeForDeferredState(queued), false);
  assert.equal(shouldDisableAutoMergeForDeferredState(notQueued, { verificationPending: true }), false);
});

test('manual maintainer blocking labels veto policy-authorized auto-merge candidates', () => {
  const pr = { labels: [{ name: 'automerge' }, { name: 'security' }, { name: 'breaking' }] };
  assert.deepEqual(getBlockingPullRequestLabels(pr, ['needs-review', 'security', 'breaking']), ['security', 'breaking']);
  assert.deepEqual(getBlockingPullRequestLabels({ labels: [{ name: 'automerge' }] }, ['needs-review', 'security']), []);
  assert.deepEqual(getBlockingPullRequestLabels({ labels: [{ name: 'needs-review' }] }, ['needs-review']), []);
});

test('freshly added policy opt-in clears the earlier triage-needed reason', () => {
  const profile = { autoMerge: { allowTriageBypass: true } };
  assert.deepEqual(reconcilePolicyTriageReason(['triage-needed'], true, profile), []);
  assert.deepEqual(reconcilePolicyTriageReason(['triage-needed'], false, profile), ['triage-needed']);
  assert.deepEqual(reconcilePolicyTriageReason(['triage-needed'], true, { autoMerge: { allowTriageBypass: false } }), ['triage-needed']);
});

test('repository-authorized auto-merge requires the explicit label, allowed branch, same-repo head and only allowed paths', () => {
  const profile = {
    autoMerge: {
      label: 'automerge',
      branchPrefix: 'contrib-',
      sameRepository: true,
      paths: ['skills/**/*.md'],
      allowTriageBypass: true
    }
  };
  const repository = 'ThanhNguyxnOrg/SkillGauge';
  const pr = {
    user: { login: 'contributor' },
    labels: [{ name: 'automerge' }],
    head: { ref: 'contrib-add-skill', repo: { full_name: repository } },
    base: { repo: { full_name: repository } }
  };

  assert.equal(isPolicyAutoMergeCandidate(pr, ['skills/new-skill.md'], profile), true);
  assert.equal(isPolicyAutoMergeCandidate({ ...pr, labels: [] }, ['skills/new-skill.md'], profile), false);
  assert.equal(isPolicyAutoMergeCandidate({ ...pr, head: { ...pr.head, ref: 'feature/add-skill' } }, ['skills/new-skill.md'], profile), false);
  assert.equal(isPolicyAutoMergeCandidate({ ...pr, head: { ...pr.head, repo: { full_name: 'contributor/SkillGauge' } } }, ['skills/new-skill.md'], profile), false);
  assert.equal(isPolicyAutoMergeCandidate(pr, ['skills/new-skill.md', 'README.md'], profile), false);
});

test('PR checks prefer the head SHA and fall back to the synthetic merge SHA', () => {
  const headSha = 'b'.repeat(40);
  const mergeSha = 'a'.repeat(40);
  assert.equal(pullRequestCheckSha({ head: { sha: headSha }, merge_commit_sha: mergeSha }), headSha);
  assert.equal(pullRequestCheckSha({ head: { sha: 'c'.repeat(64) } }), 'c'.repeat(64));
  assert.equal(pullRequestCheckSha({ head: { sha: 'invalid' }, merge_commit_sha: mergeSha }), mergeSha);
  assert.equal(pullRequestCheckSha({ merge_commit_sha: null }), null);
  assert.equal(pullRequestCheckSha({ merge_commit_sha: 'invalid' }), null);
});

test('breaking changes later in long Dependabot release-note bodies are not truncated', () => {
  const longBody = 'Release notes\\n'.repeat(700) + '<li><strong>Breaking:</strong> API types changed.</li>';
  const labels = classifyPullRequestLabels(
    { title: 'build(deps): bump grouped dependencies', body: longBody, user: { login: 'dependabot[bot]' } },
    ['Cargo.lock']
  );
  assert.ok(labels.includes('breaking'));
});


test('PEP 440 lower-bound updates are eligible when they are same-major patch/minor manifest changes', () => {
  for (const update of [
    'chore(deps): update platformdirs requirement from >=4.3.0 to >=4.12.4',
    'chore(deps): update numpy requirement from >=2.0.0 to >=2.2.6',
    'chore(deps): update pymupdf requirement from >=1.25.0 to >=1.28.2'
  ]) {
    const result = analyzeDependencyUpdate(
      { title: update, body: update, user: { login: 'dependabot[bot]' } },
      ['pyproject.toml', 'requirements.txt']
    );
    assert.equal(result.eligible, true, update);
    assert.equal(result.versionRisk, 'minor', update);
  }
});

test('safe Dependabot patch and stable minor lockfile updates pass the low-risk gate', () => {
  const patch = analyzeDependencyUpdate(
    { title: 'Bump lodash from 4.17.20 to 4.17.21', body: 'Updates lodash from 4.17.20 to 4.17.21', user: { login: 'dependabot[bot]' } },
    ['package.json', 'package-lock.json']
  );
  const minor = analyzeDependencyUpdate(
    {
      title: 'build(deps): bump frontend group with 8 updates',
      body: '| Package | From | To |\n| --- | --- | --- |\n| [@lucide/svelte](https://github.com/lucide-icons/lucide) | \`1.66.0\` | \`1.70.0\` |\n| vite | \`8.3.5\` | \`8.3.6\` |\n\nUpdates @lucide/svelte from 1.66.0 to 1.70.0\n<details><summary>Release notes</summary>Renamed *-warning and *-alert to *-exclamation-point.</details>',
      user: { login: 'dependabot[bot]' }
    },
    ['package-lock.json']
  );
  assert.equal(patch.eligible, true);
  assert.equal(patch.versionRisk, 'patch');
  assert.equal(minor.eligible, true);
  assert.equal(minor.versionRisk, 'minor');
});

test('pre-1.0 minor, major, downgrade and unknown dependency updates require human review', () => {
  for (const update of [
    'Bump mft from 0.9.1 to 0.10.0',
    'Bump framework from 1.2.0 to 2.0.0',
    'Bump framework from 2.0.0 to 1.9.0',
    'Update dependencies'
  ]) {
    const result = analyzeDependencyUpdate(
      { title: update, body: update, user: { login: 'dependabot[bot]' } },
      ['Cargo.toml', 'Cargo.lock']
    );
    assert.equal(result.eligible, false, update);
  }
});

test('security, explicit breaking changes, workflow and source changes require review', () => {
  const security = analyzeDependencyUpdate(
    { title: 'Bump openssl to fix CVE-2026-12345', body: 'Security update for CVE-2026-12345', user: { login: 'dependabot[bot]' } },
    ['Cargo.toml', 'Cargo.lock']
  );
  const breaking = analyzeDependencyUpdate(
    { title: 'Bump mft from 1.2.0 to 1.3.0', body: '<strong>Breaking:</strong> API changed.', user: { login: 'dependabot[bot]' } },
    ['Cargo.toml', 'Cargo.lock']
  );
  const workflow = analyzeDependencyUpdate(
    { title: 'Bump actions/checkout from 4 to 5', body: 'Updates actions/checkout from 4 to 5', user: { login: 'dependabot[bot]' } },
    ['.github/workflows/ci.yml']
  );
  const source = analyzeDependencyUpdate(
    { title: 'Bump lodash from 4.17.20 to 4.17.21', body: 'Updates lodash from 4.17.20 to 4.17.21', user: { login: 'dependabot[bot]' } },
    ['package-lock.json', 'src/main.ts']
  );
  assert.equal(security.eligible, false);
  assert.equal(breaking.eligible, false);
  assert.equal(workflow.eligible, false);
  assert.equal(source.eligible, false);
});

test('risk assessment does not request human review for ordinary frontend work', () => {
  const risk = assessPullRequestRisk(
    { title: 'feat: add compact mode', user: { login: 'contributor' } },
    ['src/components/Panel.svelte']
  );
  assert.equal(risk.requiresHumanReview, false);
});

test('risk assessment routes security, workflow, breaking and sensitive-path changes to humans', () => {
  const security = assessPullRequestRisk(
    { title: 'fix: patch CVE-2026-12345', body: 'Vulnerability mitigation', user: { login: 'contributor' } },
    ['src/security.ts']
  );
  const workflow = assessPullRequestRisk(
    { title: 'chore: update workflow permissions', user: { login: 'contributor' } },
    ['.github/workflows/release.yml']
  );
  const sensitive = assessPullRequestRisk(
    { title: 'refactor: update application bootstrap', user: { login: 'contributor' } },
    ['main/index.ts'],
    { sensitivePaths: ['main/**'] }
  );
  assert.equal(security.requiresHumanReview, true);
  assert.equal(workflow.requiresHumanReview, true);
  assert.equal(sensitive.requiresHumanReview, true);
});

test('dependency manifest detection excludes runtime source and GitHub workflows', () => {
  assert.equal(isDependencyManifestPath('package-lock.json'), true);
  assert.equal(isDependencyManifestPath('src-tauri/Cargo.toml'), true);
  assert.equal(isDependencyManifestPath('requirements/development.txt'), true);
  assert.equal(isDependencyManifestPath('requirements/dev/constraints.txt'), true);
  assert.equal(isDependencyManifestPath('docs/development.txt'), false);
  assert.equal(isDependencyManifestPath('.github/workflows/ci.yml'), false);
  assert.equal(isDependencyManifestPath('src/main.ts'), false);
});

test('Dependabot Docker image updates in Dockerfiles can pass the manifest-path gate', () => {
  for (const path of ['Dockerfile', 'docker/Dockerfile.gojudge', 'images/worker.dockerfile', 'Containerfile']) {
    assert.equal(isDependencyManifestPath(path), true, path);
  }
  for (const path of ['docker/entrypoint.sh', 'docs/dockerfile-guide.md', 'docker-compose.yml']) {
    assert.equal(isDependencyManifestPath(path), false, path);
  }

  const pullRequest = {
    title: 'build(docker)(deps): bump criyle/go-judge from v1.14.0 to v1.14.1 in /docker in the docker-all group',
    body: 'Bumps the docker-all group in /docker with 1 update: criyle/go-judge.\n\nUpdates `criyle/go-judge` from v1.14.0 to v1.14.1',
    user: { login: 'dependabot[bot]' }
  };
  const result = analyzeDependencyUpdate(pullRequest, ['docker/Dockerfile.gojudge']);
  assert.equal(result.eligible, true);
  assert.equal(result.versionRisk, 'patch');
  assert.equal(assessPullRequestRisk(pullRequest, ['docker/Dockerfile.gojudge']).requiresHumanReview, false);

  const unparseableTag = analyzeDependencyUpdate(
    { title: 'build(docker): bump python from 3.12-slim to 3.13-slim', body: '', user: { login: 'dependabot[bot]' } },
    ['Dockerfile']
  );
  assert.equal(unparseableTag.eligible, false);
  assert.deepEqual(unparseableTag.reasons, ['version-risk-unknown']);
});

test('Dependabot updates to nested requirements manifests can pass the manifest-path gate', () => {
  const result = analyzeDependencyUpdate(
    {
      title: 'chore(deps-dev): update ruff requirement from <1.0,>=0.17.4 to >=0.17.5,<1.0',
      body: 'Updates ruff to 0.17.5',
      user: { login: 'dependabot[bot]' }
    },
    ['requirements/development.txt']
  );
  assert.equal(result.eligible, true);
  assert.equal(result.versionRisk, 'patch');
  assert.deepEqual(result.reasons, []);
});



test('event targets require a valid organization PR number and recorded head SHA', () => {
  assert.deepEqual(
    resolvePullRequestEvent('ThanhNguyxnOrg/blendops', '8', 'ThanhNguyxnOrg', 'a'.repeat(40), 'dependabot/deps-bump-zod'),
    {
      fullName: 'ThanhNguyxnOrg/blendops',
      number: 8,
      owner: 'ThanhNguyxnOrg',
      name: 'blendops',
      headSha: 'a'.repeat(40),
      headRepository: 'dependabot/deps-bump-zod'
    }
  );
  assert.throws(() => resolvePullRequestEvent('someone-else/repo', '8', 'ThanhNguyxnOrg', 'a'.repeat(40)), /outside the configured organization/);
  assert.throws(() => resolvePullRequestEvent('ThanhNguyxnOrg/repo/extra', '8', 'ThanhNguyxnOrg', 'a'.repeat(40)), /owner\/repository pair/);
  assert.throws(() => resolvePullRequestEvent('ThanhNguyxnOrg/repo', '0', 'ThanhNguyxnOrg', 'a'.repeat(40)), /positive integer/);
  assert.throws(() => resolvePullRequestEvent('ThanhNguyxnOrg/repo', '8.5', 'ThanhNguyxnOrg', 'a'.repeat(40)), /positive integer/);
  assert.equal(
    resolvePullRequestEvent('ThanhNguyxnOrg/agent-skills', '10', 'ThanhNguyxnOrg', 'd'.repeat(64)).headSha,
    'd'.repeat(64)
  );
  assert.throws(() => resolvePullRequestEvent('ThanhNguyxnOrg/repo', '8', 'ThanhNguyxnOrg'), /40- or 64-character hexadecimal head SHA/);
  assert.throws(() => resolvePullRequestEvent('ThanhNguyxnOrg/repo', '8', 'ThanhNguyxnOrg', 'not-a-sha'), /40- or 64-character hexadecimal head SHA/);
  assert.throws(() => resolvePullRequestEvent('ThanhNguyxnOrg/repo', '8', 'ThanhNguyxnOrg', 'a'.repeat(40), 'bad/name/with/slashes'), /must be an owner\/repository pair/);
});

test('event routing skips closed PRs and stale or mismatched head metadata', () => {
  const target = resolvePullRequestEvent(
    'ThanhNguyxnOrg/blendops',
    '8',
    'ThanhNguyxnOrg',
    'a'.repeat(40),
    'dependabot/deps-bump-zod'
  );
  const current = {
    state: 'open',
    head: { sha: 'a'.repeat(40), repo: { full_name: 'dependabot/deps-bump-zod' } }
  };
  assert.equal(matchesPullRequestEvent(current, target), true);
  assert.equal(matchesPullRequestEvent({ ...current, state: 'closed' }, target), false);
  assert.equal(matchesPullRequestEvent({ ...current, head: { ...current.head, sha: 'b'.repeat(40) } }, target), false);
  assert.equal(matchesPullRequestEvent({ ...current, head: { ...current.head, repo: { full_name: 'attacker/other-repo' } } }, target), false);
  assert.equal(matchesPullRequestEvent({ state: 'open', head: { sha: 'a'.repeat(40), repo: null } }, target), false);
});


test('trusted official action bumps may cross majors only through the strict diff gate', () => {
  const pr = {
    title: 'chore(deps): bump actions/setup-node from 6 to 7 in the github-actions group',
    user: { login: 'dependabot[bot]' },
    head: { repo: { full_name: 'ThanhNguyxnOrg/agent-skills' } },
    base: { ref: 'main', repo: { full_name: 'ThanhNguyxnOrg/agent-skills' } }
  };
  const file = (filename, patch) => ({ filename, status: 'modified', additions: 1, deletions: 1, patch });
  const setupNode = [
    file('.github/workflows/validate-catalog.yml',
      '@@ -21,7 +21,7 @@\n-        uses: actions/setup-node@v6\n+        uses: actions/setup-node@v7'),
    file('.github/workflows/release.yml',
      '@@ -44,7 +44,7 @@\n-        uses: actions/setup-node@v6\n+        uses: actions/setup-node@v7')
  ];
  const eligible = analyzeTrustedGitHubActionsUpdate(pr, setupNode);
  assert.equal(eligible.eligible, true);
  assert.deepEqual(eligible.updates.map(update => update.versionRisk), ['major', 'major']);
  assert.deepEqual(
    reconcileTrustedActionsReasons(
      ['major-update', 'workflow-update', 'non-dependency-files', 'version-risk-major', 'security'], eligible),
    ['security']
  );

  // Grouped trusted updates pass; SHA pins need their version comment.
  const grouped = analyzeTrustedGitHubActionsUpdate(pr, [
    file('.github/workflows/ci.yml',
      '@@ -1,2 +1,2 @@\n-      - uses: actions/checkout@' + 'a'.repeat(40) + ' # v6.0.0\n' +
      '+      - uses: actions/checkout@' + 'b'.repeat(40) + ' # v7.0.0'),
    file('.github/workflows/ci2.yaml',
      '@@ -1,2 +1,2 @@\n-        uses: actions/cache@v4.2.0\n+        uses: actions/cache@v4.3.0')
  ]);
  assert.equal(grouped.eligible, true);

  // Artifact actions may auto-merge patch/minor, never major.
  const artifactMinor = analyzeTrustedGitHubActionsUpdate(pr, [
    file('.github/workflows/release.yml',
      '@@ -1,2 +1,2 @@\n-        uses: actions/upload-artifact@v7.0.1\n+        uses: actions/upload-artifact@v7.0.2')
  ]);
  assert.equal(artifactMinor.eligible, true);
  const artifactMajor = analyzeTrustedGitHubActionsUpdate(pr, [
    file('.github/workflows/release.yml',
      '@@ -1,2 +1,2 @@\n-        uses: actions/download-artifact@v7\n+        uses: actions/download-artifact@v8')
  ]);
  assert.equal(artifactMajor.eligible, false);
  assert.ok(artifactMajor.reasons.includes('artifact-major-update'));
});

test('trusted action gate blocks grouped third-party, fork, floating and non-uses changes', () => {
  const pr = {
    user: { login: 'dependabot[bot]' },
    head: { repo: { full_name: 'ThanhNguyxnOrg/repo' } },
    base: { ref: 'main', repo: { full_name: 'ThanhNguyxnOrg/repo' } }
  };
  const file = (filename, patch, extra = {}) =>
    ({ filename, status: 'modified', additions: 1, deletions: 1, patch, ...extra });
  const cases = [
    // One trusted + one third-party action in a grouped PR: 100% must pass.
    [file('.github/workflows/ci.yml',
      '@@ -1,4 +1,4 @@\n-        uses: actions/setup-node@v6\n+        uses: actions/setup-node@v7\n' +
      '-        uses: docker/build-push-action@v6\n+        uses: docker/build-push-action@v7',
      { additions: 2, deletions: 2 })],
    // Other official actions outside the allowlist stay in review.
    [file('.github/workflows/ci.yml',
      '@@ -1,2 +1,2 @@\n-        uses: actions/deploy-pages@v4\n+        uses: actions/deploy-pages@v5')],
    // Floating branch ref.
    [file('.github/workflows/ci.yml',
      '@@ -1,2 +1,2 @@\n-        uses: actions/checkout@v6\n+        uses: actions/checkout@main')],
    // Action swap.
    [file('.github/workflows/ci.yml',
      '@@ -1,2 +1,2 @@\n-        uses: actions/checkout@v6\n+        uses: actions/setup-node@v7')],
    // Input change riding along.
    [file('.github/workflows/ci.yml',
      '@@ -1,4 +1,4 @@\n-        uses: actions/setup-node@v6\n+        uses: actions/setup-node@v7\n' +
      '-          node-version: "22"\n+          node-version: "24"',
      { additions: 2, deletions: 2 })],
    // File outside .github/workflows/*.y(a)ml.
    [file('.github/actions/setup/action.yml',
      '@@ -1,2 +1,2 @@\n-        uses: actions/setup-node@v6\n+        uses: actions/setup-node@v7')],
    [file('package.json', '@@ -1,2 +1,2 @@\n-    "x": "1"\n+    "x": "2"')],
    // A uses: deletion and addition separated by context or a hunk boundary must not be paired.
    [file('.github/workflows/ci.yml',
      '@@ -10,3 +10,2 @@\n-        uses: actions/checkout@v6\n         with:\n           fetch-depth: 0\n' +
      '@@ -30,2 +29,3 @@\n       - name: Build\n+        uses: actions/checkout@v7')],
    // Unpinning a SHA-pinned action to a mutable tag must fail closed.
    [file('.github/workflows/ci.yml',
      '@@ -1,2 +1,2 @@\n-        uses: actions/checkout@' + 'a'.repeat(40) + ' # v6.0.0' +
      '\n+        uses: actions/checkout@v7')],
    // Bare SHA without a version comment, downgrade, and missing patch.
    [file('.github/workflows/ci.yml',
      '@@ -1,2 +1,2 @@\n-        uses: actions/checkout@' + 'a'.repeat(40) +
      '\n+        uses: actions/checkout@' + 'b'.repeat(40))],
    [file('.github/workflows/ci.yml',
      '@@ -1,2 +1,2 @@\n-        uses: actions/checkout@v7\n+        uses: actions/checkout@v6')],
    [{ filename: '.github/workflows/ci.yml', status: 'modified', additions: 1, deletions: 1 }]
  ];
  for (const files of cases) {
    assert.equal(analyzeTrustedGitHubActionsUpdate(pr, files).eligible, false, JSON.stringify(files));
  }
  const good = [file('.github/workflows/ci.yml',
    '@@ -1,2 +1,2 @@\n-        uses: actions/checkout@v6\n+        uses: actions/checkout@v7')];
  const incompleteFileList = analyzeTrustedGitHubActionsUpdate({ ...pr, changed_files: 2 }, good);
  assert.equal(incompleteFileList.eligible, false);
  assert.ok(incompleteFileList.reasons.includes('changed-files-unavailable'));

  assert.equal(analyzeTrustedGitHubActionsUpdate(
    { ...pr, head: { repo: { full_name: 'attacker/repo' } } }, good).eligible, false);
  assert.equal(analyzeTrustedGitHubActionsUpdate(
    { ...pr, user: { login: 'contributor' } }, good).eligible, false);
});

test('processPullRequest reconciles stale CI and conflict vetoes in the same pass', async t => {
  const cases = [
    { name: 'both stale vetoes', labels: ['ci-failed', 'merge-conflict'], state: 'success' },
    { name: 'no prior vetoes', labels: [], state: 'success' },
    { name: 'low-risk PR drops the managed team request', labels: [], state: 'success', teamRequested: true,
      assignees: ['RealThanhNguyxn', 'ThanhNguyxn07', 'unmanaged'] },
    { name: 'current CI failure', labels: ['ci-failed', 'merge-conflict'], state: 'failure', hold: true },
    { name: 'new CI failure', labels: [], state: 'failure', hold: true },
    { name: 'Agent PR needing review', labels: [], state: 'failure', hold: true, author: 'ThanhNguyxnAgent[bot]' },
    { name: 'maintainer PR requests only the team', labels: [], state: 'failure', hold: true, author: 'RealThanhNguyxn' },
    { name: 'maintainer PR retains the team request', labels: [], state: 'failure', hold: true, author: 'RealThanhNguyxn', teamRequested: true },
    { name: 'existing maintainer PR adds the missing author without reassigning the other maintainer', labels: [], state: 'failure',
      hold: true, author: 'ThanhNguyxn07', teamRequested: true, assignees: ['RealThanhNguyxn'], missingAssignees: ['ThanhNguyxn07'] },
    { name: 'held PR removes legacy individual requests but retains existing assignments', labels: [], state: 'failure', hold: true,
      legacyRequested: true, assignees: ['realthanhnguyxn', 'ThanhNguyxn07', 'unmanaged'] },
    { name: 'team request rejected', labels: [], state: 'failure', hold: true, rejectTeam: true },
    { name: 'team request rejected with legacy reviewers', labels: [], state: 'failure', hold: true,
      rejectTeam: true, legacyRequested: true },
    { name: 'team already requested', labels: [], state: 'failure', hold: true, teamRequested: true },
    { name: 'team already requested with legacy reviewers', labels: [], state: 'failure', hold: true,
      teamRequested: true, legacyRequested: true },
    { name: 'current conflict', labels: ['ci-failed', 'merge-conflict'], state: 'success', conflict: true, hold: true },
    { name: 'new conflict', labels: [], state: 'success', conflict: true, hold: true },
    { name: 'pending checks clear stale CI veto', labels: ['ci-failed'], state: 'pending' },
    { name: 'missing checks retain review hold', labels: ['ci-failed'], state: 'missing', hold: true },
    { name: 'independent human veto', labels: ['ci-failed', 'merge-conflict', 'do-not-merge'], state: 'success', hold: true },
    { name: 'check lookup error fails closed', labels: ['ci-failed'], state: 'error', error: true }
  ];
  for (const scenario of cases) await t.test(scenario.name, async subtest => {
    const originalFetch = globalThis.fetch;
    const originalToken = process.env.GH_TOKEN;
    process.env.GH_TOKEN = 'test-agent-token';
    const requests = [];
    const pr = {
      number: 4322, node_id: 'PR_test', state: 'open', draft: false,
      title: 'Bump lodash from 4.17.20 to 4.17.21', body: '',
      user: { login: scenario.author || 'dependabot[bot]' },
      assignees: (scenario.assignees || []).map(login => ({ login })),
      requested_reviewers: scenario.legacyRequested
        ? [{ login: 'RealThanhNguyxn' }, { login: 'ThanhNguyxn07' }, { login: 'unmanaged' }]
        : [],
      requested_teams: scenario.teamRequested ? [{ slug: 'owner' }, { slug: 'unmanaged' }] : [],
      labels: [...scenario.labels, 'needs-review'].map(name => ({ name })),
      head: { sha: 'a'.repeat(40) }, base: { ref: 'main' },
      mergeable: !scenario.conflict, mergeable_state: scenario.conflict ? 'dirty' : 'clean'
    };
    globalThis.fetch = async (url, options = {}) => {
      const path = new URL(url).pathname;
      const body = options.body ? JSON.parse(options.body) : null;
      requests.push({ path, method: options.method || 'GET', body });
      let result = [];
      if (path.endsWith('/files')) result = [{ filename: 'package.json', status: 'modified' }];
      else if (path.endsWith('/pulls/4322')) result = pr;
      else if (path.endsWith('/requested_reviewers') && body?.team_reviewers && scenario.rejectTeam) {
        return new Response(JSON.stringify({
          message: 'Validation Failed',
          errors: [
            "Could not resolve to a node with the global id of 'T_test'.",
            { resource: 'PullRequest', field: 'team_reviewers', code: 'invalid' }
          ]
        }), { status: 422 });
      } else if (path.endsWith('/check-runs')) {
        if (scenario.error) return new Response(JSON.stringify({ message: 'check lookup failed' }), { status: 500 });
        result = { check_runs: scenario.state === 'missing' ? [] : [{
          name: 'verify / Node (Ubuntu)',
          status: scenario.state === 'pending' ? 'in_progress' : 'completed',
          conclusion: scenario.state === 'pending' ? null : scenario.state
        }] };
      } else if (path.endsWith('/LayoutLingua')) result = { allow_auto_merge: true, allow_squash_merge: true };
      else if (path === '/graphql') result = {
        data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } }
      };
      return new Response(JSON.stringify(result), { status: 200 });
    };
    try {
      const warn = scenario.rejectTeam ? subtest.mock.method(console, 'warn', () => {}) : null;
      const run = () => processPullRequest({ name: 'LayoutLingua', full_name: 'ThanhNguyxnOrg/LayoutLingua', default_branch: 'main' }, pr);
      if (scenario.error) await assert.rejects(run, /check lookup failed/);
      else await run();
      const removedReview = requests.some(r => r.method === 'DELETE' && r.path.endsWith('/labels/needs-review'));
      const addedReview = requests.some(r => r.method === 'POST' && r.body?.labels?.includes('needs-review'));
      const enabled = requests.some(r => r.body?.query?.includes('enablePullRequestAutoMerge'));
      assert.equal(removedReview, !scenario.hold && !scenario.error);
      assert.equal(addedReview, Boolean(scenario.hold));
      assert.equal(enabled, scenario.state === 'success' && !scenario.hold);
      const reviewRequests = requests.filter(r => r.path.endsWith('/requested_reviewers'));
      const expectedRequests = [];
      if (scenario.hold) {
        if (!scenario.teamRequested) expectedRequests.push({ method: 'POST', body: { team_reviewers: ['owner'] } });
      } else if (scenario.teamRequested) {
        expectedRequests.push({ method: 'DELETE', body: { team_reviewers: ['owner'] } });
      }
      if (scenario.legacyRequested && !scenario.rejectTeam) {
        expectedRequests.push({ method: 'DELETE', body: { reviewers: ['RealThanhNguyxn', 'ThanhNguyxn07'] } });
      }
      assert.deepEqual(reviewRequests.map(({ method, body }) => ({ method, body })), expectedRequests);
      const assignmentRequests = requests.filter(r => r.path.endsWith('/assignees'));
      let expectedAssignments = [];
      if (scenario.hold && (!scenario.assignees || scenario.missingAssignees)) {
        const assignees = scenario.missingAssignees || ['RealThanhNguyxn', 'ThanhNguyxn07'];
        expectedAssignments = [{ method: 'POST', body: { assignees } }];
      } else if (!scenario.hold && scenario.assignees) {
        expectedAssignments = [{ method: 'DELETE', body: { assignees: ['RealThanhNguyxn', 'ThanhNguyxn07'] } }];
      }
      assert.deepEqual(assignmentRequests.map(({ method, body }) => ({ method, body })), expectedAssignments);
      if (warn) {
        const teamWarnings = warn.mock.calls.map(call => call.arguments)
          .filter(([tag]) => tag === '[team-review-request]');
        assert.deepEqual(teamWarnings, [
          ['[team-review-request]', 'ThanhNguyxnOrg/LayoutLingua#4322', 'POST', 'owner',
            "Validation Failed: Could not resolve to a node with the global id of 'T_test'.; " +
            'PullRequest.team_reviewers: invalid']
        ]);
      }
    } finally {
      globalThis.fetch = originalFetch;
      if (originalToken === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = originalToken;
    }
  });
});

test('processPullRequest disables native Auto-merge for a review hold when mergeability is unknown', async () => {
  const originalFetch = globalThis.fetch;
  const originalToken = process.env.GH_TOKEN;
  const requests = [];
  process.env.GH_TOKEN = 'test-agent-token';

  const headSha = 'a'.repeat(40);
  const pullRequest = {
    number: 4321,
    node_id: 'PR_kwDOTest123',
    state: 'open',
    draft: false,
    title: 'Update skill definition',
    body: '',
    user: { login: 'contributor' },
    labels: [{ name: 'skill-verification-review' }],
    head: {
      sha: headSha,
      ref: 'contrib-test-skill',
      repo: { full_name: 'ThanhNguyxnOrg/SkillGauge' }
    },
    base: {
      ref: 'main',
      repo: { full_name: 'ThanhNguyxnOrg/SkillGauge' }
    },
    mergeable: null,
    mergeable_state: 'unknown',
    auto_merge: { enabled_at: '2026-11-16T00:00:00Z' }
  };

  globalThis.fetch = async (url, options = {}) => {
    const parsedUrl = new URL(url);
    const requestPath = parsedUrl.pathname + parsedUrl.search;
    const requestBody = options.body ? JSON.parse(options.body) : null;
    requests.push({ path: requestPath, method: options.method || 'GET', body: requestBody });

    if (requestPath.includes('/pulls/4321/files')) {
      return new Response(JSON.stringify([
        { filename: 'skills/example/SKILL.md', status: 'modified' }
      ]), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (requestPath === '/repos/ThanhNguyxnOrg/SkillGauge/pulls/4321') {
      return new Response(JSON.stringify(pullRequest), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (requestPath === '/graphql' && options.method === 'POST') {
      return new Response(JSON.stringify({
        data: { disablePullRequestAutoMerge: { pullRequest: { number: 4321 } } }
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('', { status: 200 });
  };

  try {
    await processPullRequest(
      { name: 'SkillGauge', full_name: 'ThanhNguyxnOrg/SkillGauge', default_branch: 'main' },
      pullRequest
    );

    const disableRequest = requests.find(request =>
      request.path === '/graphql' &&
      request.method === 'POST' &&
      request.body?.query?.includes('disablePullRequestAutoMerge')
    );
    assert.ok(disableRequest, 'controller must cancel native Auto-merge before deferring unknown mergeability');
    assert.equal(disableRequest.body.variables.pullRequestId, 'PR_kwDOTest123');
    assert.equal(requests.some(request => request.body?.query?.includes('enablePullRequestAutoMerge')), false);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = originalToken;
  }
});

test('processPullRequest routes low-risk non-auto-merge PRs to human review instead of leaving them unassigned', async () => {
  const originalFetch = globalThis.fetch;
  const originalToken = process.env.GH_TOKEN;
  process.env.GH_TOKEN = 'test-agent-token';
  const requests = [];
  const headSha = 'f'.repeat(40);
  const pullRequest = {
    number: 56,
    node_id: 'PR_kwDOPixelcraft56',
    state: 'open',
    draft: false,
    title: 'feat(website): upgrade showcase hero and gallery',
    body: 'Low-risk website update.',
    user: { login: 'ThanhNguyxn07' },
    assignees: [],
    requested_reviewers: [],
    requested_teams: [],
    labels: [{ name: 'enhancement' }, { name: 'frontend' }],
    head: {
      sha: headSha,
      ref: 'feat/website-upgrade',
      repo: { full_name: 'ThanhNguyxnOrg/Pixelcraft' }
    },
    base: {
      ref: 'main',
      repo: { full_name: 'ThanhNguyxnOrg/Pixelcraft' }
    },
    mergeable: true,
    mergeable_state: 'clean',
    auto_merge: null
  };

  globalThis.fetch = async (url, options = {}) => {
    const parsedUrl = new URL(url);
    const requestPath = parsedUrl.pathname;
    const requestBody = options.body ? JSON.parse(options.body) : null;
    requests.push({ path: requestPath, method: options.method || 'GET', body: requestBody });

    if (requestPath.endsWith('/pulls/56/files')) {
      return new Response(JSON.stringify([
        { filename: 'website/src/components/Hero.tsx', status: 'modified' }
      ]), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (requestPath.endsWith('/pulls/56')) {
      return new Response(JSON.stringify(pullRequest), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (requestPath.endsWith('/check-runs')) {
      return new Response(JSON.stringify({
        check_runs: [
          { name: 'skills (18)', status: 'completed', conclusion: 'success' },
          { name: 'skills (24)', status: 'completed', conclusion: 'success' }
        ]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (requestPath === '/graphql') {
      return new Response(JSON.stringify({
        data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } }
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  try {
    await processPullRequest(
      { name: 'Pixelcraft', full_name: 'ThanhNguyxnOrg/Pixelcraft', default_branch: 'main' },
      pullRequest
    );

    assert.equal(
      requests.some(r => r.method === 'POST' && r.path.endsWith('/issues/56/labels') && r.body?.labels?.includes('needs-review')),
      true,
      'non-auto-merge PR must receive needs-review'
    );
    assert.equal(
      requests.some(r => r.method === 'DELETE' && r.path.endsWith('/labels/needs-review')),
      false,
      'non-auto-merge PR must not strip needs-review'
    );
    assert.deepEqual(
      requests.filter(r => r.path.endsWith('/requested_reviewers')).map(({ method, body }) => ({ method, body })),
      [{ method: 'POST', body: { team_reviewers: ['owner'] } }],
      'non-auto-merge PR must request the owner team'
    );
    assert.deepEqual(
      requests.filter(r => r.path.endsWith('/assignees')).map(({ method, body }) => ({ method, body })),
      [{ method: 'POST', body: { assignees: ['RealThanhNguyxn', 'ThanhNguyxn07'] } }],
      'non-auto-merge PR must assign human maintainers'
    );
    assert.equal(
      requests.some(r => r.body?.query?.includes('enablePullRequestAutoMerge')),
      false
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = originalToken;
  }
});


test('processPullRequest auto-merges a trusted setup-node major in a SHA-256 repository', async () => {
  const originalFetch = globalThis.fetch;
  const originalToken = process.env.GH_TOKEN;
  process.env.GH_TOKEN = 'test-token';
  const requests = [];
  const headSha = 'e'.repeat(64);
  const pr = {
    number: 10, node_id: 'PR_test', state: 'open', draft: false,
    title: 'chore(deps): bump actions/setup-node from 6 to 7 in the github-actions group',
    body: 'Bumps the github-actions group with 1 update: actions/setup-node.\n\nUpdates `actions/setup-node` from 6 to 7',
    user: { login: 'dependabot[bot]' },
    assignees: [], requested_reviewers: [], requested_teams: [{ slug: 'owner' }],
    labels: ['dependencies', 'github_actions', 'automated', 'major-update', 'maintenance',
      'workflow-update', 'ci-missing', 'needs-review'].map(name => ({ name })),
    head: { sha: headSha, ref: 'dependabot/github_actions/github-actions-eefdb6dedd',
      repo: { full_name: 'ThanhNguyxnOrg/agent-skills' } },
    base: { ref: 'main', sha: 'f'.repeat(64), repo: { full_name: 'ThanhNguyxnOrg/agent-skills' } },
    mergeable: true, mergeable_state: 'clean'
  };
  const patch = '@@ -21,7 +21,7 @@\n-        uses: actions/setup-node@v6\n+        uses: actions/setup-node@v7';
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    const body = options.body ? JSON.parse(options.body) : null;
    requests.push({ path, method: options.method || 'GET', body });
    let result = [];
    if (path.endsWith('/files')) {
      result = [
        { filename: '.github/workflows/validate-catalog.yml', status: 'modified', additions: 1, deletions: 1, patch },
        { filename: '.github/workflows/release.yml', status: 'modified', additions: 1, deletions: 1, patch }
      ];
    } else if (path.endsWith('/pulls/10')) result = pr;
    else if (path.endsWith('/check-runs')) {
      result = { check_runs: [{ name: 'validate', status: 'completed', conclusion: 'success' }] };
    } else if (path.endsWith('/agent-skills')) result = { allow_auto_merge: true, allow_squash_merge: true };
    else if (path === '/graphql' && body?.query?.includes('enablePullRequestAutoMerge')) {
      result = { data: { enablePullRequestAutoMerge: { pullRequest: { number: 10, autoMergeRequest: { enabledAt: '2026-12-10T02:02:00Z', mergeMethod: 'SQUASH' } } } } };
    } else if (path === '/graphql') {
      result = { data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } };
    }
    return new Response(JSON.stringify(result), { status: 200 });
  };
  try {
    await processPullRequest(
      { name: 'agent-skills', full_name: 'ThanhNguyxnOrg/agent-skills', default_branch: 'main' }, pr);
    assert.equal(requests.some(r => r.body?.query?.includes('enablePullRequestAutoMerge')), true);
    assert.equal(requests.some(r =>
      r.method === 'DELETE' && r.path.endsWith('/labels/needs-review')), true);
    assert.equal(requests.some(r =>
      r.method === 'POST' && r.body?.labels?.includes('needs-review')), false);
    assert.equal(requests.some(r => r.path.includes('/commits/' + headSha + '/check-runs')), true);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = originalToken;
  }
});
