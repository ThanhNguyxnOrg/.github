import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const workflow = fs.readFileSync('.github/workflows/sync-curated-agent-skills.yml', 'utf8');
const promotion = fs.readFileSync('.github/workflows/agent-policy-pin-sync.yml', 'utf8');

test('curated Agent Skills sync is a reusable workflow with an explicit secret contract', () => {
  assert.match(workflow, /^on:\n  workflow_call:/m);
  assert.match(workflow, /BOT_PRIVATE_KEY:\n\s+required: true/);
  assert.doesNotMatch(workflow, /secrets:\s*inherit/);
  assert.match(workflow, /permission-contents: write/);
  assert.match(workflow, /permission-pull-requests: write/);
  assert.match(workflow, /agent-git-identity@agent-v1/);
});

test('sync uses a repository-scoped bot token and never writes directly to the target branch', () => {
  assert.match(workflow, /uses: actions\/create-github-app-token@[0-9a-f]{40}/);
  assert.match(workflow, /uses: actions\/checkout@[0-9a-f]{40}/);
  assert.match(workflow, /git checkout -B "\$\{SYNC_BRANCH\}" "origin\/\$\{SYNC_BRANCH\}"/);
  assert.match(workflow, /git push origin "\$\{SYNC_BRANCH\}"/);
  assert.match(workflow, /gh pr create --base "\$\{TARGET_BRANCH\}"/);
  assert.doesNotMatch(workflow, /git push origin "\$\{TARGET_BRANCH\}"/);
  assert.match(workflow, /ruby scripts\/sync-upstream-skills\.rb/);
  assert.match(workflow, /ruby scripts\/validate-catalog\.rb/);
});

test('agent-v1 promotion tests and publishes the curated sync reusable workflow', () => {
  assert.ok(promotion.includes("      - '.github/workflows/sync-curated-agent-skills.yml'"));
  const gate = promotion.split('      - name: Run central policy regression tests\n')[1]
    .split('\n      - name:')[0];
  assert.ok(gate.includes('.github/scripts/agent-skills-sync-contract.test.mjs'));
  assert.ok(promotion.indexOf(gate) < promotion.indexOf('git tag -fa agent-v1'));
});
