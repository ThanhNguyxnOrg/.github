import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./rollback-moving-tag.sh', import.meta.url));

test('restores only the moving tag to a retained snapshot on main', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tag-rollback-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '--bare', 'remote.git');
  git('init', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.com');
  git('remote', 'add', 'origin', './remote.git');
  git('commit', '--allow-empty', '-m', 'previous');
  const previous = git('rev-parse', 'HEAD');
  const snapshot = 'ci-v1-20260101-0000-' + previous.slice(0, 7);
  git('tag', '-a', snapshot, '-m', 'snapshot');
  git('commit', '--allow-empty', '-m', 'current');
  const current = git('rev-parse', 'HEAD');
  git('tag', '-a', 'ci-v1', '-m', 'current');
  git('switch', '-c', 'untrusted');
  git('commit', '--allow-empty', '-m', 'not on main');
  const offMain = 'ci-v1-20260102-0000-' + git('rev-parse', 'HEAD').slice(0, 7);
  git('tag', '-a', offMain, '-m', 'not on main');
  git('push', 'origin', 'main', '--tags');

  const restore = name => spawnSync('bash', ['-c',
    "gh() { git --git-dir=remote.git rev-parse 'refs/tags/ci-v1^{commit}'; }; export -f gh; bash \"$@\"",
    'rollback-test', script, 'ci-v1', name], {
    cwd, encoding: 'utf8', env: { ...process.env, GITHUB_REPOSITORY: 'fixture/.github' }
  });
  const remoteRef = ref => git('--git-dir=remote.git', 'rev-parse', ref);
  for (const invalid of ['ci-v1', snapshot.replace('ci-v1', 'agent-v1'), offMain]) {
    assert.notEqual(restore(invalid).status, 0);
    assert.equal(remoteRef('refs/tags/ci-v1^{commit}'), current);
  }
  const result = restore(snapshot);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(remoteRef('refs/tags/ci-v1'), remoteRef('refs/tags/' + snapshot));
  assert.equal(remoteRef('refs/tags/ci-v1^{commit}'), previous);
  assert.equal(remoteRef('refs/heads/main'), current);
});
