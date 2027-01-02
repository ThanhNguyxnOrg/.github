import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { posix as path } from 'node:path';
import { evaluateRequiredChecks, getRepositoryProfile, matchesPathPattern } from './check-policy.mjs';
import { analyzeDependencyUpdate, hasSecuritySignal, isDependencyManifestPath } from './agent-controller.mjs';
import { releaseBodyFromChangelog } from './release-changelog.mjs';
import { parseSemver, compareVersions, classifyConventionalCommit, makeReleaseNotes, releaseIntent, notesSincePublishedRelease } from './release-notes.mjs';
export { classifyConventionalCommit, makeReleaseNotes, releaseIntent } from './release-notes.mjs';
export { releaseNotesFromChangelog, releaseBodyFromChangelog } from './release-changelog.mjs';

const TOKEN = process.env.GH_TOKEN;
const ORG = process.env.ORG || 'ThanhNguyxnOrg';
const API = process.env.GITHUB_API_URL || 'https://api.github.com';
const API_VERSION = '2022-11-28';
const VERSION_EMAIL = '296222857+thanhnguyxnagent[bot]@users.noreply.github.com';
const VERSION_NAME = 'ThanhNguyxnAgent[bot]';
export const RELEASE_BRANCH = 'thanhnguyxnagent/release';
const config = JSON.parse(fs.readFileSync(new URL('../../release-policy.json', import.meta.url), 'utf8'));

export function selectReleaseEntries(repository = '') {
  const entries = Object.entries(config.repositories || {});
  if (repository === '') return entries;
  const entry = entries.find(([name]) => name.toLowerCase() === repository.toLowerCase());
  if (!entry) throw new Error('Unknown release repository: ' + repository);
  return [entry];
}

export function githubApiHeaders(token, hasBody = false) {
  const headers = {
    Authorization: 'Bearer ' + token,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': API_VERSION
  };
  if (hasBody) headers['Content-Type'] = 'application/json';
  return headers;
}

class GitHubError extends Error {
  constructor(status, message, path, details = []) {
    super(message);
    this.status = status;
    this.path = path;
    this.details = Array.isArray(details) ? details : [];
  }
}

export function isGitObjectId(value) {
  const sha = String(value || '');
  return /^[0-9a-f]{40}$/i.test(sha) || /^[0-9a-f]{64}$/i.test(sha);
}

export function isDuplicateGitReferenceError(error) {
  if (Number(error?.status) !== 422) return false;
  const details = Array.isArray(error.details)
    ? error.details
    : Array.isArray(error.errors) ? error.errors : [];
  return /reference already exists/i.test(String(error.message || '')) ||
    details.some(detail =>
      String(detail?.code || '').toLowerCase() === 'already_exists' ||
      /reference already exists/i.test(String(detail?.message || ''))
    );
}

async function api(path, options = {}) {
  if (!TOKEN) throw new Error('GH_TOKEN is required');
  const retryable = new Set([429, 500, 502, 503, 504]);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await fetch(API + path, {
      method: options.method || 'GET',
      headers: githubApiHeaders(TOKEN, options.body !== undefined),
      body: options.body === undefined ? undefined : JSON.stringify(options.body)
    });
    const raw = await response.text();
    let data = null;
    if (raw) {
      try { data = JSON.parse(raw); } catch { data = raw; }
    }
    if (response.ok) return data;

    const message = (data && data.message) || response.statusText || 'GitHub API request failed';
    if (!retryable.has(response.status) || attempt === 2) {
      throw new GitHubError(response.status, message, path, data?.errors);
    }

    const retryAfter = Number(response.headers.get('retry-after') || 0);
    const delayMs = Math.min(10000, retryAfter > 0 ? retryAfter * 1000 : 1000 * (2 ** attempt));
    console.warn('[api-retry]', response.status, path, 'attempt', attempt + 1, 'waiting', delayMs + 'ms');
    await new Promise(resolve => setTimeout(resolve, delayMs));
  }
  throw new Error('GitHub API retry loop ended unexpectedly for ' + path);
}

export function bumpSemver(current, level) {
  const parsed = parseSemver(current);
  if (!parsed) throw new Error('Unsupported current version: ' + current);
  if (level === 'major') return (parsed.major + 1) + '.0.0';
  if (level === 'minor') return parsed.major + '.' + (parsed.minor + 1) + '.0';
  if (level === 'patch') return parsed.major + '.' + parsed.minor + '.' + (parsed.patch + 1);
  throw new Error('Unsupported release level: ' + level);
}

// initialVersion is a floor when onboarding baseline is ahead of the newest
// tag (e.g. package already declares 3.0.0 while last tag is v2.4.0): first
// controller release is exactly initialVersion, never a downgrade bump.
export function initialVersionFloor(latestTag, rule, base) {
  if (!latestTag || !rule?.initialVersion || base !== rule.baselineSha) return null;
  return compareVersions(rule.initialVersion, latestTag.replace(/^v/, '')) > 0
    ? rule.initialVersion : null;
}
export function nextReleaseVersion(latestTag, rule, base, level) {
  return initialVersionFloor(latestTag, rule, base) ||
    bumpSemver(latestTag ? latestTag.replace(/^v/, '') : rule.initialVersion, level);
}

export function highestReleaseLevel(commits) {
  const rank = { patch: 1, minor: 2, major: 3 };
  let best = null;
  for (const commit of commits) {
    const parsed = classifyConventionalCommit(commit.message || commit.commit?.message || '');
    if (parsed && (!best || rank[parsed.level] > rank[best])) best = parsed.level;
  }
  return best;
}

function touchesCore(files, ignoredPaths) {
  return files.some(file => [file.filename, file.previous_filename].some(
    filename => filename && !ignoredPaths.some(pattern => matchesPathPattern(filename, pattern))
  ));
}

export async function releaseLevelForChanges(fullName, comparison, rule, request = api) {
  const ignoredPaths = rule.ignoredPaths ?? config.ignoredPaths;
  if (!Array.isArray(comparison.files)) {
    console.warn('[release-hold]', fullName, 'comparison has no changed-file evidence');
    return null;
  }
  if (!touchesCore(comparison.files, ignoredPaths)) {
    if (comparison.files.length >= 300) {
      console.warn('[release-hold]', fullName, 'comparison reached the file limit without showing core changes');
    }
    return null;
  }

  const classified = comparison.commits.map(commit => ({
    sha: commit.sha,
    level: classifyConventionalCommit(commit.commit?.message)?.level
  }));
  // The comparison proves that the release has core changes. Only commits
  // touching core may raise the bump above the default patch.
  for (const level of ['major', 'minor']) {
    for (const { sha } of classified.filter(commit => commit.level === level)) {
      for (let page = 1; page <= 30; page += 1) {
        const { files } = await request('/repos/' + fullName + '/commits/' + sha + '?per_page=100&page=' + page);
        if (touchesCore(files, ignoredPaths)) return level;
        if (files.length < 100) break;
      }
    }
  }
  return 'patch';
}

export function insertChangelogSection(existing, version, date, notes) {
  const source = String(existing || '').replace(/\r/g, '');
  const escapedVersion = String(version).replace(/\./g, '\\.');
  const headingPattern = new RegExp('^##\\s+\\[?' + escapedVersion + '\\]?(?:\\s|$)', 'm');
  if (headingPattern.test(source)) throw new Error('CHANGELOG already contains version ' + version);
  const block = '## [' + version + '] - ' + date + '\n\n' + notes.trim() + '\n\n';
  const headings = [...source.matchAll(/^##\s+/gm)];
  const unreleased = headings.find(item => /^##\s+\[?Unreleased\]?/i.test(item[0]));
  let insertAt;
  if (unreleased) {
    const next = headings.find(item => item.index > unreleased.index);
    insertAt = next ? next.index : source.length;
  } else {
    const firstVersion = headings.find(item => /^\s*##\s+\[?v?\d+\.\d+\.\d+/i.test(item[0]));
    insertAt = firstVersion ? firstVersion.index : source.length;
  }
  if (!source.trim()) return '# Changelog\n\n' + block;
  return source.slice(0, insertAt).replace(/\s*$/, '\n\n') + block + source.slice(insertAt);
}

function highestVersionTag(refs) {
  const tags = refs.map(item => item.ref.replace(/^refs\/tags\//, ''))
    .filter(tag => parseSemver(tag) && !parseSemver(tag).prerelease);
  tags.sort(compareVersions);
  return tags.length ? tags[tags.length - 1] : null;
}

export function changedFilesForPolicy(comparison, requiredChecks = []) {
  const pathScoped = requiredChecks.some(entry => typeof entry !== 'string' && (
    (Array.isArray(entry.paths) && entry.paths.length) ||
    (Array.isArray(entry.excludePaths) && entry.excludePaths.length)
  ));
  if (!pathScoped) return undefined;
  if (!Array.isArray(comparison?.files) || comparison.files.length >= 300) return undefined;
  return comparison.files.map(file => String(file.filename || '')).filter(Boolean);
}

export async function dispatchMissingChecks(fullName, branch, sha, headSha, result, requiredChecks, request = api) {
  if (sha !== headSha || result.state !== 'missing' || result.failed?.length || result.pending?.length) return;
  const missing = new Set(result.missing || []);
  const workflows = new Set(requiredChecks
    .filter(entry => typeof entry === 'object' && entry && missing.has(entry.name) && entry.workflow)
    .map(entry => entry.workflow));
  for (const workflow of workflows) {
    const path = '/repos/' + fullName + '/actions/workflows/' + encodeURIComponent(workflow);
    try {
      const runs = await request(path + '/runs?head_sha=' + encodeURIComponent(sha) + '&event=workflow_dispatch&per_page=1');
      const existing = runs.workflow_runs?.[0];
      if (existing) {
        console.log('[release-check-dispatch-exists]', fullName, workflow, sha, existing.html_url, existing.status);
        continue;
      }
      await request(path + '/dispatches', { method: 'POST', body: { ref: branch } });
      console.log('[release-check-dispatched]', fullName, workflow, sha);
    } catch (error) {
      if (![403, 404, 422].includes(error.status)) throw error;
      console.warn('[release-check-dispatch-error]', fullName, workflow, sha, 'status=' + error.status, error.message);
    }
  }
}

export async function listAllCheckRuns(fullName, sha, request = api) {
  const collected = [];
  const maxPages = 100;

  for (let page = 1; page <= maxPages; page += 1) {
    const pageQuery = page === 1 ? '?per_page=100' : '?per_page=100&page=' + page;
    const response = await request(
      '/repos/' + fullName + '/commits/' + sha + '/check-runs' + pageQuery
    );
    const batch = Array.isArray(response?.check_runs) ? response.check_runs : [];
    collected.push(...batch);

    const totalCount = Number(response?.total_count);
    if (batch.length < 100 || (Number.isFinite(totalCount) && totalCount <= collected.length)) {
      return collected;
    }
  }

  throw new Error('Check-run pagination limit reached for ' + fullName + '@' + sha);
}

async function checkState(fullName, sha, repoName, changedFiles, headSha, branch) {
  const [checkRuns, statuses] = await Promise.all([
    listAllCheckRuns(fullName, sha),
    api('/repos/' + fullName + '/commits/' + sha + '/status')
  ]);
  const profile = getRepositoryProfile(repoName);
  const result = evaluateRequiredChecks(checkRuns, statuses, profile?.requiredChecks || [], changedFiles);
  if (result.state !== 'success') console.warn('[release-required-checks]', fullName, sha, JSON.stringify(result));
  await dispatchMissingChecks(fullName, branch, sha, headSha, result, profile?.requiredChecks || []);
  return result;
}

async function getFile(fullName, path, ref, request = api) {
  const encoded = path.split('/').map(encodeURIComponent).join('/');
  const result = await request('/repos/' + fullName + '/contents/' + encoded + '?ref=' + encodeURIComponent(ref));
  if (result.encoding !== 'base64') throw new Error('Unsupported encoding for ' + fullName + '/' + path);
  return Buffer.from(result.content.replace(/\n/g, ''), 'base64').toString('utf8');
}

export function applyVersionFile(file, source, version) {
  if (file.kind === 'json') {
    const parsed = JSON.parse(source);
    for (const path of file.jsonPaths || []) {
      let cursor = parsed;
      for (let index = 0; index < path.length - 1; index += 1) {
        if (!cursor || !Object.prototype.hasOwnProperty.call(cursor, path[index])) {
          throw new Error('JSON version path missing in ' + file.path + ': ' + path.join('.'));
        }
        cursor = cursor[path[index]];
      }
      const key = path[path.length - 1];
      if (!cursor || !Object.prototype.hasOwnProperty.call(cursor, key)) {
        throw new Error('JSON version key missing in ' + file.path + ': ' + path.join('.'));
      }
      cursor[key] = version;
    }
    return JSON.stringify(parsed, null, 2) + '\n';
  }
  if (file.kind === 'regex') {
    const flags = typeof file.flags === 'string' && file.flags.length ? file.flags : 'm';
    const expression = new RegExp(file.pattern, flags);
    if (!expression.test(source)) throw new Error('Version pattern did not match ' + file.path);
    expression.lastIndex = 0;
    const replacement = String(file.replacement).replace(/\{\{version\}\}/g, version);
    return source.replace(expression, replacement);
  }
  throw new Error('Unsupported version-file kind for ' + file.path);
}

function cargoSection(manifest, name) {
  return manifest.split(/(?=^[ \t]*\[)/m)
    .find(section => section.match(/^[ \t]*\[([^\]\r\n]+)\][ \t]*(?:#[^\r\n]*)?\r?\n/)?.[1].trim() === name) || '';
}

const cargoVersion = /^[ \t]*version[ \t]*=[ \t]*(["'])([^"'\r\n]+)\1/m;
const cargoName = /^[ \t]*name[ \t]*=[ \t]*(["'])([^"'\r\n]+)\1/m;
async function cargoManifestReader(fullName, headSha, manifests, request) {
  const repo = '/repos/' + fullName;
  const commit = await request(repo + '/git/commits/' + headSha);
  const result = await request(repo + '/git/trees/' + commit.tree.sha + '?recursive=1');
  if (result.truncated) throw new Error('Cannot discover Cargo workspace packages from a truncated tree');
  const dirs = new Set([...manifests.keys()].map(file => path.dirname(file)));
  for (const entry of result.tree) {
    if (entry.type === 'blob' && entry.mode !== '120000' && path.basename(entry.path) === 'Cargo.toml') {
      dirs.add(path.dirname(entry.path));
    }
  }
  const parsed = new Map();
  async function read(dir) {
    if (!dirs.has(dir)) return null;
    const file = path.join(dir, 'Cargo.toml');
    const source = manifests.get(file) ?? await getFile(fullName, file, headSha, request);
    const result = JSON.parse(execFileSync('python3', ['-c', `
import json
import sys
import tomllib

try:
    print(json.dumps({"manifest": tomllib.loads(sys.stdin.read())}, default=str))
except tomllib.TOMLDecodeError as error:
    print(json.dumps({"error": str(error)}))
`], { input: source, encoding: 'utf8' }));
    if (result.error) throw new Error('Invalid Cargo manifest ' + file + ': ' + result.error);
    return result.manifest;
  }
  return {
    dirs,
    get(dir) {
      if (!parsed.has(dir)) parsed.set(dir, read(dir));
      return parsed.get(dir);
    }
  };
}

async function cargoWorkspaceFor(dir, manifests) {
  const explicit = (await manifests.get(dir))?.package?.workspace;
  if (explicit) return path.join(dir, explicit);
  for (let parent = dir; ; parent = path.dirname(parent)) {
    if ((await manifests.get(parent))?.workspace) return parent;
    if (parent === '.') return null;
  }
}

async function cargoPathPackages(root, manifests) {
  const workspace = (await manifests.get(root))?.workspace;
  const matches = (relative, patterns = []) => patterns.some(pattern =>
    path.matchesGlob(relative, pattern.replace(/^\.\//, '').replace(/\/$/, '')));
  const pending = [root];
  if (workspace) {
    for (const dir of manifests.dirs) {
      const relative = path.relative(root, dir);
      if (relative && !relative.startsWith('../') && matches(relative, workspace.members) &&
          !matches(relative, workspace.exclude) && await cargoWorkspaceFor(dir, manifests) === root) pending.push(dir);
    }
  }

  const visited = new Set();
  const packages = new Map();
  while (pending.length) {
    const dir = pending.pop();
    if (visited.has(dir)) continue;
    visited.add(dir);
    const manifest = await manifests.get(dir);
    if (!manifest) continue;
    const owner = await cargoWorkspaceFor(dir, manifests);
    const workspaceDependencies = (await manifests.get(owner))?.workspace?.dependencies || {};
    if (manifest.package?.name) {
      const { name } = manifest.package;
      if (!packages.has(name)) packages.set(name, []);
      packages.get(name).push({ owner, inherited: manifest.package.version?.workspace === true });
    }
    for (const table of [manifest, ...Object.values(manifest.target || {})]) {
      for (const kind of ['dependencies', 'build-dependencies', 'dev-dependencies']) {
        for (const [name, dep] of Object.entries(table[kind] || {})) {
          if (dep?.workspace && workspaceDependencies[name]?.path) {
            pending.push(path.join(owner, workspaceDependencies[name].path));
          } else if (dep?.path) {
            pending.push(path.join(dir, dep.path));
          }
        }
      }
    }
    if (dir === root) {
      for (const registry of Object.values(manifest.patch || {})) {
        for (const dep of Object.values(registry)) {
          if (dep?.path) pending.push(path.join(dir, dep.path));
        }
      }
    }
  }
  return packages;
}

function updateCargoLock(lock, name, version, lockPath) {
  const packages = lock.split(/(?=^[ \t]*\[\[package\]\][ \t]*\r?$)/m);
  const matches = packages.filter(entry => /^[ \t]*\[\[package\]\]/.test(entry) &&
    entry.match(cargoName)?.[2] === name && !/^[ \t]*source[ \t]*=/m.test(entry));
  if (matches.length > 1) throw new Error('Ambiguous local Cargo package ' + name + ' in ' + lockPath);
  if (!matches.length) return null;
  const current = matches[0].match(cargoVersion)?.[2];
  if (!current) throw new Error('Missing Cargo lock version for ' + name + ' in ' + lockPath);
  if (current === version) return lock;
  packages[packages.indexOf(matches[0])] = matches[0].replace(cargoVersion,
    (field, quote, current) => field.slice(0, -current.length - 1) + version + quote);
  const local = JSON.stringify(name + ' ' + current);
  const replacement = JSON.stringify(name + ' ' + version);
  return packages.join('').replace(/(^[ \t]*dependencies[ \t]*=[ \t]*\[)([^\]]*)(\])/gm,
    (field, start, dependencies, end) => start + dependencies.replace(/"[^"\r\n]*"/g,
      dependency => dependency === local ? replacement : dependency) + end);
}

function conventionalCommitLink(fullName, commit) {
  const sha = commit.sha;
  const parsed = classifyConventionalCommit(commit.commit?.message || '');
  if (!parsed) return null;
  const subject = parsed.subject.replace(/\s+/g, ' ').trim();
  return '- ' + subject + ' ([' + sha.slice(0, 7) + '](https://github.com/' + fullName + '/commit/' + sha + '))';
}

function makeTagName(version) {
  return 'v' + version;
}

export function pendingDraftReleases(releases) {
  const items = Array.isArray(releases) ? releases : [];
  const publishedTags = new Set(items.filter(item => !item.draft).map(item => item.tag_name));
  const newestByTag = new Map();
  for (const item of items) {
    const tag = String(item.tag_name || '');
    if (!item.draft || !parseSemver(tag) || publishedTags.has(tag)) continue;
    const previous = newestByTag.get(tag);
    if (!previous || String(item.created_at || '') > String(previous.created_at || '')) newestByTag.set(tag, item);
  }
  return [...newestByTag.values()].sort((a, b) => String(a.tag_name).localeCompare(String(b.tag_name)));
}

export function missingRequiredAssets(assets, patterns, tag) {
  const uploadedNames = new Set((Array.isArray(assets) ? assets : [])
    .filter(asset => asset.state === 'uploaded')
    .map(asset => String(asset.name || '')));
  const version = String(tag || '').replace(/^v/, '');
  return (Array.isArray(patterns) ? patterns : [])
    .map(pattern => String(pattern).replaceAll('{tag}', tag).replaceAll('{version}', version))
    .filter(expected => !uploadedNames.has(expected));
}


export function planOrphanAssetRecovery(sourceAssets, destinationAssets, requiredPatterns, tag) {
  const version = String(tag || '').replace(/^v/, '');
  const required = (Array.isArray(requiredPatterns) ? requiredPatterns : [])
    .map(pattern => String(pattern).replaceAll('{tag}', tag).replaceAll('{version}', version));
  if (!required.length) {
    return { required, copy: [], missing: [], conflicts: [], safeToDelete: false };
  }

  const uploaded = assets => (Array.isArray(assets) ? assets : [])
    .filter(asset => asset && asset.state === 'uploaded' && asset.name);
  const source = new Map(uploaded(sourceAssets).map(asset => [String(asset.name), asset]));
  const destination = new Map(uploaded(destinationAssets).map(asset => [String(asset.name), asset]));
  const copy = [];
  const missing = [];
  const conflicts = [];

  for (const name of required) {
    const existing = destination.get(name);
    const candidate = source.get(name);
    if (existing) {
      if (candidate && (
        Number(candidate.size) !== Number(existing.size) ||
        !candidate.digest ||
        !existing.digest ||
        candidate.digest !== existing.digest
      )) conflicts.push(name);
      continue;
    }
    if (candidate) copy.push(candidate);
    else missing.push(name);
  }

  const sourceItems = Array.isArray(sourceAssets) ? sourceAssets : [];
  const safeToDelete = !missing.length && !conflicts.length &&
    sourceItems.length > 0 &&
    sourceItems.every(asset => {
      if (!asset || asset.state !== 'uploaded' || !required.includes(String(asset.name || ''))) return false;
      const copyInDestination = destination.get(String(asset.name));
      return Boolean(
        copyInDestination &&
        Number(asset.size) === Number(copyInDestination.size) &&
        asset.digest &&
        copyInDestination.digest &&
        asset.digest === copyInDestination.digest
      );
    });

  return { required, copy, missing, conflicts, safeToDelete };
}

async function downloadReleaseAsset(fullName, asset) {
  const response = await fetch(API + '/repos/' + fullName + '/releases/assets/' + asset.id, {
    headers: {
      Authorization: 'Bearer ' + TOKEN,
      Accept: 'application/octet-stream',
      'X-GitHub-Api-Version': API_VERSION
    }
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new GitHubError(response.status, detail || 'Release asset download failed', '/repos/' + fullName + '/releases/assets/' + asset.id);
  }

  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length !== Number(asset.size)) {
    throw new Error('Downloaded asset size mismatch for ' + asset.name + ': expected ' + asset.size + ', received ' + bytes.length);
  }
  const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  if (asset.digest && digest !== asset.digest) {
    throw new Error('Downloaded asset SHA-256 mismatch for ' + asset.name);
  }
  return { bytes, digest };
}

async function uploadReleaseAsset(fullName, destinationRelease, sourceAsset, bytes, digest) {
  const uploadBase = String(destinationRelease.upload_url || '').replace(/\{\?.*$/, '');
  if (!uploadBase) throw new Error('Release upload URL is missing for ' + fullName + ' #' + destinationRelease.id);
  const uploadUrl = uploadBase + '?name=' + encodeURIComponent(sourceAsset.name);
  const response = await fetch(uploadUrl, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + TOKEN,
      Accept: 'application/vnd.github+json',
      'Content-Type': sourceAsset.content_type || 'application/octet-stream',
      'X-GitHub-Api-Version': API_VERSION
    },
    body: bytes
  });
  const raw = await response.text();
  let result = null;
  if (raw) {
    try { result = JSON.parse(raw); } catch { result = raw; }
  }
  if (!response.ok) {
    const message = (result && result.message) || response.statusText || 'Release asset upload failed';
    throw new GitHubError(response.status, message, uploadUrl);
  }
  if (!result || result.state !== 'uploaded' || Number(result.size) !== bytes.length || result.digest !== digest) {
    throw new Error('Uploaded asset verification failed for ' + sourceAsset.name);
  }
  console.log('[release-asset-copied]', fullName, sourceAsset.name, bytes.length, digest);
  return result;
}

async function recoverOrphanReleaseAssets(fullName, orphanDraft, publishedRelease, rule) {
  const tag = String(orphanDraft.tag_name || '');
  if (!rule.releaseWorkflowName || !Array.isArray(rule.requiredAssets) || !rule.requiredAssets.length) {
    console.warn('[release-recovery-held]', fullName, tag, 'missing build workflow or required asset manifest; preserving draft', orphanDraft.id);
    return false;
  }

  const headSha = await getTagCommitSha(fullName, tag);
  const runs = await api('/repos/' + fullName + '/actions/runs?head_sha=' + encodeURIComponent(headSha) + '&per_page=100');
  const matching = (runs.workflow_runs || [])
    .filter(run => run.name === rule.releaseWorkflowName)
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  const latest = matching[0];
  if (!latest || latest.status !== 'completed' || latest.conclusion !== 'success') {
    console.warn('[release-recovery-held]', fullName, tag, 'matching build workflow is not successful for tag commit', headSha);
    return false;
  }

  let destination = await api('/repos/' + fullName + '/releases/' + publishedRelease.id);
  let plan = planOrphanAssetRecovery(orphanDraft.assets || [], destination.assets || [], rule.requiredAssets, tag);
  if (plan.conflicts.length) {
    console.error('[release-recovery-conflict]', fullName, tag, 'same-name assets differ; preserving orphan draft:', plan.conflicts.join(', '));
    return false;
  }
  if (plan.missing.length) {
    console.error('[release-recovery-incomplete]', fullName, tag, 'required assets are missing from both releases; preserving orphan draft:', plan.missing.join(', '));
    return false;
  }

  for (const asset of plan.copy) {
    const downloaded = await downloadReleaseAsset(fullName, asset);
    await uploadReleaseAsset(fullName, destination, asset, downloaded.bytes, downloaded.digest);
    destination = await api('/repos/' + fullName + '/releases/' + publishedRelease.id);
  }

  destination = await api('/repos/' + fullName + '/releases/' + publishedRelease.id);
  plan = planOrphanAssetRecovery(orphanDraft.assets || [], destination.assets || [], rule.requiredAssets, tag);
  const missingAfterCopy = missingRequiredAssets(destination.assets || [], rule.requiredAssets, tag);
  if (missingAfterCopy.length || !plan.safeToDelete) {
    console.error('[release-recovery-held]', fullName, tag, 'assets copied but the orphan cannot yet be safely deleted; missing:', missingAfterCopy.join(', ') || 'none', 'source assets fully mirrored:', plan.safeToDelete);
    return false;
  }

  await api('/repos/' + fullName + '/releases/' + orphanDraft.id, { method: 'DELETE' });
  console.log('[release-orphan-cleaned]', fullName, tag, 'all required assets verified on public release; removed draft', orphanDraft.id);
  return true;
}

export function releaseMatchesTag(release, tag) {
  return String(release?.tag_name || '') === String(tag || '');
}

export function selectReleaseByTag(releases, tag) {
  const matches = (Array.isArray(releases) ? releases : [])
    .filter(release => release && releaseMatchesTag(release, tag))
    .sort((a, b) => {
      if (Boolean(a.draft) !== Boolean(b.draft)) return Number(Boolean(a.draft)) - Number(Boolean(b.draft));
      const aDate = String(a.updated_at || a.created_at || '');
      const bDate = String(b.updated_at || b.created_at || '');
      return bDate.localeCompare(aDate);
    });
  return matches[0] || null;
}

export function selectOrphanDraftForTag(releases, tag, targetSha, expectedName) {
  const expectedTag = String(tag || '');
  const expectedCommit = String(targetSha || '').toLowerCase();
  const name = String(expectedName || '');
  if (!expectedTag || !isGitObjectId(expectedCommit) || !name) return null;

  const matches = (Array.isArray(releases) ? releases : [])
    .filter(release =>
      release &&
      release.draft === true &&
      /^untagged-[0-9a-f]{8,}$/i.test(String(release.tag_name || '')) &&
      String(release.name || '') === name &&
      String(release.target_commitish || '').toLowerCase() === expectedCommit
    )
    .sort((a, b) => {
      const aDate = String(a.updated_at || a.created_at || '');
      const bDate = String(b.updated_at || b.created_at || '');
      return bDate.localeCompare(aDate);
    });
  return matches[0] || null;
}


async function getTagCommitSha(fullName, tag) {
  const ref = await api('/repos/' + fullName + '/git/ref/tags/' + encodeURIComponent(tag));
  if (ref.object.type === 'commit') return ref.object.sha;
  if (ref.object.type === 'tag') {
    const annotated = await api('/repos/' + fullName + '/git/tags/' + ref.object.sha);
    return annotated.object.sha;
  }
  throw new Error('Unsupported tag object type for ' + fullName + ':' + tag);
}

async function ensureTagRef(fullName, tag, targetSha) {
  const expectedSha = String(targetSha || '');
  if (!isGitObjectId(expectedSha)) {
    return getTagCommitSha(fullName, tag);
  }

  try {
    const currentSha = await getTagCommitSha(fullName, tag);
    if (currentSha !== expectedSha) {
      throw new Error('Release tag ' + tag + ' already points to ' + currentSha + ', expected ' + expectedSha);
    }
    return currentSha;
  } catch (error) {
    if (!(error instanceof GitHubError) || error.status !== 404) throw error;
  }

  try {
    await api('/repos/' + fullName + '/git/refs', {
      method: 'POST',
      body: { ref: 'refs/tags/' + tag, sha: expectedSha }
    });
  } catch (error) {
    // GitHub returns 422 for several validation failures, not just an existing
    // ref. Treat it as a race only when the response explicitly identifies a
    // duplicate; otherwise preserve the original API error and its details.
    if (!isDuplicateGitReferenceError(error)) throw error;

    let currentSha;
    try {
      currentSha = await getTagCommitSha(fullName, tag);
    } catch (lookupError) {
      if (lookupError instanceof GitHubError && lookupError.status === 404) {
        throw new GitHubError(
          422,
          'GitHub reported a duplicate for release tag ' + tag +
            ', but the follow-up ref lookup returned 404: ' + error.message,
          '/repos/' + fullName + '/git/refs',
          error.details
        );
      }
      throw lookupError;
    }

    if (currentSha !== expectedSha) {
      throw new Error('Release tag ' + tag + ' was concurrently created at ' + currentSha + ', expected ' + expectedSha);
    }
    console.log('[tag-already-exists]', fullName, tag, currentSha);
    return currentSha;
  }

  console.log('[tag-created]', fullName, tag, expectedSha);
  return expectedSha;
}

export async function ensureDraftRelease(fullName, repoName, tag, version, targetSha, rule) {
  const changelog = await getFile(fullName, rule.changelogPath || 'CHANGELOG.md', targetSha);
  releaseBodyFromChangelog(changelog, version);
  const body = await notesSincePublishedRelease(fullName, tag, targetSha, rule, api);

  const prerelease = Boolean(parseSemver(version)?.prerelease);
  const name = repoName + ' ' + tag;
  // Create and verify the real Git tag before asking the Releases API to create
  // a draft. Draft tag lookup can still return 404 while the collection already
  // contains the exact draft, so the collection is the authoritative fallback.
  const tagSha = await ensureTagRef(fullName, tag, targetSha);
  let release;
  try {
    release = await api('/repos/' + fullName + '/releases/tags/' + encodeURIComponent(tag));
  } catch (error) {
    if (!(error instanceof GitHubError) || error.status !== 404) throw error;

    const releases = await api('/repos/' + fullName + '/releases?per_page=100');
    release = selectReleaseByTag(releases, tag);
    if (release) {
      console.log('[release-lookup-fallback]', fullName, tag, 'resolved exact tag from release collection', release.id);
    }

    if (!release) {
      const orphan = selectOrphanDraftForTag(releases, tag, tagSha, name);
      if (orphan) {
        release = await api('/repos/' + fullName + '/releases/' + orphan.id, {
          method: 'PATCH',
          body: { tag_name: tag, target_commitish: tagSha, name, body, draft: true, prerelease }
        });
        if (!releaseMatchesTag(release, tag)) {
          throw new Error('Unable to attach matching legacy draft ' + orphan.id + ' to tag ' + tag);
        }
        console.log('[release-orphan-repaired]', fullName, tag, 'reused exact target draft', release.id);
      }
    }

    if (!release) {
      release = await api('/repos/' + fullName + '/releases', {
        method: 'POST',
        body: {
          tag_name: tag,
          target_commitish: tagSha,
          name,
          body,
          draft: true,
          prerelease,
          generate_release_notes: false
        }
      });
      if (!releaseMatchesTag(release, tag)) {
        throw new Error('GitHub created an unexpected release record for ' + fullName + ' ' + tag + ': tag_name=' + release.tag_name);
      }
      console.log('[release-draft-created]', fullName, tag, release.html_url);
      return release;
    }
  }

  if (!releaseMatchesTag(release, tag)) {
    throw new Error('GitHub returned a release record for the wrong tag: expected ' + tag + ', received ' + release.tag_name);
  }
  if (!release.draft) {
    console.log('[release-already-published]', fullName, tag, release.html_url);
    return release;
  }

  release = await api('/repos/' + fullName + '/releases/' + release.id, {
    method: 'PATCH',
    body: { tag_name: tag, target_commitish: tagSha, name, body, draft: true, prerelease }
  });
  if (!releaseMatchesTag(release, tag) || release.draft !== true || release.body !== body || release.name !== name) {
    throw new Error('GitHub draft update failed tag, name, body, or draft verification for ' + fullName + ' ' + tag);
  }
  console.log('[release-draft-updated]', fullName, tag, release.html_url);
  return release;
}

export async function repairOrphanDraftReleases(fullName, repoName, releases, rule) {
  const prefix = repoName + ' ';
  for (const candidate of releases) {
    if (!candidate?.draft || !/^untagged-[0-9a-f]{8,}$/i.test(String(candidate.tag_name || ''))) continue;
    const name = String(candidate.name || '');
    if (!name.startsWith(prefix)) continue;
    const version = name.slice(prefix.length).replace(/^v/, '');
    if (!parseSemver(version)) continue;

    const tag = makeTagName(version);
    let tagSha;
    try {
      tagSha = await getTagCommitSha(fullName, tag);
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) continue;
      throw error;
    }

    const expectedName = repoName + ' ' + tag;
    const exactOrphan = selectOrphanDraftForTag(releases, tag, tagSha, expectedName);
    if (!exactOrphan || exactOrphan.id !== candidate.id) continue;

    const changelog = await getFile(fullName, rule.changelogPath || 'CHANGELOG.md', tagSha);
    releaseBodyFromChangelog(changelog, version);
    const body = await notesSincePublishedRelease(fullName, tag, tagSha, rule, api);
    const prerelease = Boolean(parseSemver(version)?.prerelease);
    const repaired = await api('/repos/' + fullName + '/releases/' + candidate.id, {
      method: 'PATCH',
      body: { tag_name: tag, target_commitish: tagSha, name: expectedName, body, draft: true, prerelease }
    });
    if (!releaseMatchesTag(repaired, tag) || repaired.draft !== true || repaired.target_commitish !== tagSha) {
      throw new Error('Orphan release repair failed exact tag, target SHA, or draft verification for ' + fullName + ' ' + tag);
    }
    console.log('[release-orphan-repaired]', fullName, tag, 'matched exact name and target SHA', candidate.id);

    if (!rule.releaseWorkflowName) {
      const published = await api('/repos/' + fullName + '/releases/' + candidate.id, {
        method: 'PATCH',
        body: { draft: false }
      });
      if (!releaseMatchesTag(published, tag) || published.draft !== false) {
        throw new Error('Orphan source-only release could not be published for ' + fullName + ' ' + tag);
      }
      console.log('[release-published]', fullName, tag, 'repaired source-only orphan draft');
    }
  }
}

export async function publishReadyDrafts(repoName, rule) {
  const fullName = ORG + '/' + repoName;
  const initialReleases = await api('/repos/' + fullName + '/releases?per_page=100');
  await repairOrphanDraftReleases(fullName, repoName, initialReleases, rule);
  const releases = await api('/repos/' + fullName + '/releases?per_page=100');
  const pendingDrafts = pendingDraftReleases(releases);
  const pendingIds = new Set(pendingDrafts.map(release => release.id));
  for (const release of releases) {
    const tag = String(release.tag_name || '');
    if (!release.draft || !/^v\d+\.\d+\.\d+/.test(tag)) continue;
    if (!pendingIds.has(release.id)) {
      const published = releases.find(item => !item.draft && item.tag_name === tag);
      if (release.assets?.length && published) {
        await recoverOrphanReleaseAssets(fullName, release, published, rule);
      } else {
        console.warn('[release-duplicate-draft]', fullName, tag, '— an existing published release or newer draft already owns this tag; skipping orphan draft', release.id);
      }
      continue;
    }
    const headSha = await getTagCommitSha(fullName, tag);
    const version = tag.replace(/^v/, '');
    const canonicalDraft = await ensureDraftRelease(fullName, repoName, tag, version, headSha, rule);
    if (!canonicalDraft.draft) continue;
    if (!rule.releaseWorkflowName) {
      await api('/repos/' + fullName + '/releases/' + canonicalDraft.id, {
        method: 'PATCH',
        body: { draft: false }
      });
      console.log('[release-published]', fullName, tag, 'no build workflow required');
      continue;
    }

    const runs = await api('/repos/' + fullName + '/actions/runs?head_sha=' + encodeURIComponent(headSha) + '&per_page=100');
    const matching = (runs.workflow_runs || [])
      .filter(run => run.name === rule.releaseWorkflowName)
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    if (!matching.length) {
      console.log('[release-await-build]', fullName, tag, 'workflow has not started:', rule.releaseWorkflowName);
      continue;
    }

    const latest = matching[0];
    if (latest.status !== 'completed') {
      console.log('[release-await-build]', fullName, tag, 'workflow status:', latest.status);
      continue;
    }
    if (latest.conclusion !== 'success') {
      console.warn('[release-build-failed]', fullName, tag, 'workflow conclusion:', latest.conclusion, '— draft kept unpublished');
      continue;
    }

    if (!Array.isArray(rule.requiredAssets) || !rule.requiredAssets.length) {
      console.error('[release-assets-unconfigured]', fullName, tag, '— build workflow is configured but requiredAssets is empty; draft kept unpublished');
      continue;
    }
    const missingAssets = missingRequiredAssets(canonicalDraft.assets || [], rule.requiredAssets, tag);
    if (missingAssets.length) {
      console.error('[release-assets-missing]', fullName, tag, '— draft kept unpublished; missing:', missingAssets.join(', '));
      continue;
    }

    await api('/repos/' + fullName + '/releases/' + canonicalDraft.id, {
      method: 'PATCH',
      body: { draft: false }
    });
    console.log('[release-published]', fullName, tag, 'after successful build workflow');
  }
}

function readTreeModes(fullName, request) {
  const trees = new Map();
  return async (treeSha, path) => {
    let sha = treeSha;
    let entry;
    for (const segment of path.split('/')) {
      if (!trees.has(sha)) {
        const result = await request('/repos/' + fullName + '/git/trees/' + sha);
        if (result.truncated) throw new Error('Cannot determine release file mode from a truncated tree');
        trees.set(sha, new Map(result.tree.map(item => [item.path, item])));
      }
      entry = trees.get(sha).get(segment);
      if (!entry) return undefined;
      sha = entry.sha;
    }
    return entry?.mode;
  };
}

const defaultReleaseFileMode = '100644';

export async function createCommit(fullName, branch, headSha, changes, message, request = api, options = {}) {
  const parent = await request('/repos/' + fullName + '/git/commits/' + headSha);
  let treeSha = parent.tree.sha;
  // Re-declaring an unchanged release only needs a new commit.
  if (changes.length) {
    const readMode = readTreeModes(fullName, request);
    const treeEntries = [];
    for (const change of changes) {
      const mode = (await readMode(treeSha, change.path)) ?? defaultReleaseFileMode;
      const blob = await request('/repos/' + fullName + '/git/blobs', {
        method: 'POST',
        body: { content: change.content, encoding: 'utf-8' }
      });
      treeEntries.push({ path: change.path, mode, type: 'blob', sha: blob.sha });
    }
    const tree = await request('/repos/' + fullName + '/git/trees', {
      method: 'POST',
      body: { base_tree: treeSha, tree: treeEntries }
    });
    treeSha = tree.sha;
  }
  const timestamp = new Date().toISOString();
  const commit = await request('/repos/' + fullName + '/git/commits', {
    method: 'POST',
    body: {
      message,
      tree: treeSha,
      parents: [headSha],
      author: { name: VERSION_NAME, email: VERSION_EMAIL, date: timestamp },
      committer: { name: VERSION_NAME, email: VERSION_EMAIL, date: timestamp }
    }
  });
  let createRef = false;
  if (options.create) {
    try {
      await request('/repos/' + fullName + '/git/ref/heads/' + branch);
    } catch (error) {
      if (error.status !== 404) throw error;
      createRef = true;
    }
  }
  if (createRef) {
    await request('/repos/' + fullName + '/git/refs', {
      method: 'POST', body: { ref: 'refs/heads/' + branch, sha: commit.sha }
    });
  } else {
    await request('/repos/' + fullName + '/git/refs/heads/' + branch, {
      method: 'PATCH',
      body: { sha: commit.sha, force: options.force === true }
    });
  }
  return commit.sha;
}

export function releasePrMarker(base, version) {
  return '<!-- thanhnguyxnagent-release base=' + base + ' version=' + version + ' -->';
}

export function parseReleasePrMarker(body) {
  const match = String(body || '').match(/<!-- thanhnguyxnagent-release base=((?:[0-9a-f]{40}|[0-9a-f]{64})) version=(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?) -->/);
  return match ? { base: match[1], version: match[2] } : null;
}

async function resolveLandedReleaseSha(fullName, branch, sha, version, commits) {
  const repository = fullName.toLowerCase();
  const pulls = await api('/repos/' + fullName + '/commits/' + sha + '/pulls');
  for (const pr of pulls) {
    if (!pr.merged_at || pr.base?.ref !== branch || pr.base.repo?.full_name?.toLowerCase() !== repository ||
        pr.head?.ref !== RELEASE_BRANCH || pr.head.repo?.full_name?.toLowerCase() !== repository ||
        parseReleasePrMarker(pr.body)?.version !== version || !isGitObjectId(pr.merge_commit_sha)) continue;
    const landed = commits.find(commit => commit.sha === pr.merge_commit_sha);
    if (landed && (landed.sha === sha ||
        (pr.head.sha === sha && landed.parents?.some(parent => parent.sha === sha)))) return landed.sha;
  }
  return sha;
}

function matchesReleaseCommit(commit, headSha, subject) {
  return commit?.parents?.length === 1 && commit.parents[0].sha === headSha &&
    String(commit.message || '').split('\n')[0] === subject;
}

export async function keepReleaseCommit(fullName, commit, headSha, subject, changes, files, request = api) {
  if (!matchesReleaseCommit(commit, headSha, subject) || !Array.isArray(files) || files.length >= 300 || files.length !== changes.length) return false;
  const expected = new Map(changes.map(change => {
    const header = 'blob ' + Buffer.byteLength(change.content, 'utf8') + '\0';
    const hashes = ['sha1', 'sha256'].map(algorithm =>
      createHash(algorithm).update(header).update(change.content, 'utf8').digest('hex')
    );
    return [change.path, hashes];
  }));
  if (!files.every(file => ['added', 'modified'].includes(file.status) &&
      expected.has(file.filename) && expected.get(file.filename).includes(file.sha))) return false;
  if (!changes.length) return true;

  const parent = await request('/repos/' + fullName + '/git/commits/' + headSha);
  const readMode = readTreeModes(fullName, request);
  for (const { path } of changes) {
    const mode = (await readMode(parent.tree.sha, path)) ?? defaultReleaseFileMode;
    if (await readMode(commit.tree.sha, path) !== mode) return false;
  }
  return true;
}

function releasePrQuery(fullName, branch, state) {
  return '/repos/' + fullName + '/pulls?state=' + state +
    '&head=' + encodeURIComponent(fullName.split('/')[0] + ':' + RELEASE_BRANCH) +
    (branch ? '&base=' + encodeURIComponent(branch) : '') + '&sort=updated&direction=desc&per_page=100';
}

export async function releasePrDeclined(fullName, branch, headSha, version, request = api) {
  const closed = [];
  for (let page = 1; ; page += 1) {
    const batch = await request(releasePrQuery(fullName, branch, 'closed') + '&page=' + page);
    closed.push(...batch);
    if (batch.length < 100) break;
  }
  return closed.some(pr => {
    if (pr.merged_at) return false;
    const marker = parseReleasePrMarker(pr.body);
    return marker?.base === headSha && marker.version === version;
  });
}

export async function ensureReleasePr(fullName, branch, headSha, version, notes, subject, buildCommit, request = api, prepareChanges = async () => []) {
  const open = await request(releasePrQuery(fullName, branch, 'open'));
  const existing = open[0];
  if (!existing && await releasePrDeclined(fullName, branch, headSha, version, request)) {
    console.log('[release-pr-declined]', fullName, 'HEAD ' + headSha);
    return;
  }

  let current;
  try {
    const ref = await request('/repos/' + fullName + '/git/ref/heads/' + RELEASE_BRANCH);
    current = await request('/repos/' + fullName + '/git/commits/' + ref.object.sha);
  } catch (error) {
    if (error.status !== 404) throw error;
  }
  const changes = await prepareChanges();
  let files;
  if (matchesReleaseCommit(current, headSha, subject)) {
    const comparison = await request('/repos/' + fullName + '/compare/' + headSha + '...' + current.sha);
    files = comparison.files;
  }
  const kept = await keepReleaseCommit(fullName, current, headSha, subject, changes, files, request);
  if (!kept) await buildCommit(changes);
  const body = notes.trim() + '\n\n' +
    'Merge to approve this release (any merge method; squash keeps the title). Close to postpone until new commits land. ThanhNguyxnAgent keeps this PR updated with new commits.' +
    '\n\n' + releasePrMarker(headSha, version);
  let pr = existing;
  let action = kept ? 'current' : 'updated';
  if (!existing) {
    pr = await request('/repos/' + fullName + '/pulls', {
      method: 'POST', body: { head: RELEASE_BRANCH, base: branch, title: subject, body }
    });
    action = 'opened';
  } else if (existing.title !== subject || existing.body !== body) {
    pr = await request('/repos/' + fullName + '/pulls/' + existing.number, {
      method: 'PATCH', body: { title: subject, body }
    });
    action = 'updated';
  }
  console.log('[release-pr-' + action + ']', fullName, pr.html_url);
  return pr;
}

export async function cleanupReleaseBranch(fullName, branch, request = api) {
  const open = await request(releasePrQuery(fullName, null, 'open'));
  if (open.length) return;
  try {
    await request('/repos/' + fullName + '/git/refs/heads/' + RELEASE_BRANCH, { method: 'DELETE' });
  } catch (error) {
    if (![404, 422].includes(error.status)) throw error;
  }
}

export async function prepareReleaseChanges(fullName, headSha, nextVersion, notes, rule, request = api) {
  const changes = [];
  const cargoLocks = new Map();
  const cargoManifests = new Map();
  const workspaceRoots = new Set();
  async function readCargoLock(lockPath) {
    if (!cargoLocks.has(lockPath)) {
      try {
        const lock = await getFile(fullName, lockPath, headSha, request);
        cargoLocks.set(lockPath, { source: lock, updated: lock });
      } catch (error) {
        if (error.status !== 404) throw error;
        cargoLocks.set(lockPath, null);
      }
    }
    return cargoLocks.get(lockPath);
  }
  for (const file of rule.versionFiles || []) {
    const source = await getFile(fullName, file.path, headSha, request);
    const updated = applyVersionFile(file, source, nextVersion);
    if (updated !== source) changes.push({ path: file.path, content: updated });
    if (path.basename(file.path) !== 'Cargo.toml') continue;
    cargoManifests.set(file.path, updated);
    const workspace = cargoSection(updated, 'workspace.package');
    if (workspace.match(cargoVersion)?.[2] === nextVersion) {
      const root = path.dirname(file.path);
      workspaceRoots.add(root);
      await readCargoLock(path.join(root, 'Cargo.lock'));
    }
    const manifestPackage = cargoSection(updated, 'package');
    const name = manifestPackage.match(cargoName)?.[2];
    if (!name || manifestPackage.match(cargoVersion)?.[2] !== nextVersion) continue;
    for (let dir = path.dirname(file.path); ; dir = path.dirname(dir)) {
      const lockPath = path.join(dir, 'Cargo.lock');
      const lock = await readCargoLock(lockPath);
      if (lock) {
        const result = updateCargoLock(lock.updated, name, nextVersion, lockPath);
        if (result !== null) {
          lock.updated = result;
          break;
        }
      }
      if (dir === '.') break;
    }
  }
  if (workspaceRoots.size) {
    const manifests = await cargoManifestReader(fullName, headSha, cargoManifests, request);
    for (const [lockPath, lock] of cargoLocks) {
      if (!lock) continue;
      const packages = await cargoPathPackages(path.dirname(lockPath), manifests);
      for (const [name, candidates] of packages) {
        if (!candidates.some(pkg => pkg.inherited && workspaceRoots.has(pkg.owner))) continue;
        const updated = updateCargoLock(lock.updated, name, nextVersion, lockPath);
        if (updated === null) continue;
        if (candidates.some(pkg => !pkg.inherited || !workspaceRoots.has(pkg.owner))) {
          throw new Error('Cannot distinguish Cargo paths for ' + name + ' in ' + lockPath);
        }
        lock.updated = updated;
      }
    }
  }
  for (const [lockPath, lock] of cargoLocks) {
    if (lock && lock.updated !== lock.source) changes.push({ path: lockPath, content: lock.updated });
  }

  const changelogPath = rule.changelogPath || 'CHANGELOG.md';
  let changelog;
  try {
    changelog = await getFile(fullName, changelogPath, headSha, request);
  } catch (error) {
    if (!(error instanceof GitHubError) || error.status !== 404) throw error;
    changelog = '# Changelog\n\n';
  }
  let updatedChangelog = changelog;
  try {
    const parent = await request('/repos/' + fullName + '/git/commits/' + headSha);
    const date = new Date(parent.committer.date).toISOString().slice(0, 10);
    updatedChangelog = insertChangelogSection(changelog, nextVersion, date, notes);
  } catch (error) {
    // A previous prepare attempt may already have written this version's
    // section; keep it instead of failing a re-declared release.
    if (!(error instanceof Error) || !/already contains version/.test(error.message)) throw error;
  }
  if (updatedChangelog !== changelog) changes.push({ path: changelogPath, content: updatedChangelog });

  return changes;
}

export async function prepareReleaseCommit(fullName, branch, headSha, nextVersion, notes, rule, baseLabel) {
  const publicNotes = await notesSincePublishedRelease(fullName, makeTagName(nextVersion), headSha, rule, api);
  const commitMessage = rule.mode === 'commit'
    ? 'release: v' + nextVersion
    : 'chore(release): prepare v' + nextVersion;
  return ensureReleasePr(fullName, branch, headSha, nextVersion, publicNotes, commitMessage, changes => {
    const body = 'Prepared automatically from changes since ' + baseLabel + '.\n\n' +
      'Co-authored-by: ' + VERSION_NAME + ' <' + VERSION_EMAIL + '>\n' +
      'Signed-off-by: ' + VERSION_NAME + ' <' + VERSION_EMAIL + '>';
    return createCommit(fullName, RELEASE_BRANCH, headSha, changes, commitMessage + '\n\n' + body, api, { force: true, create: true });
  }, api, () => prepareReleaseChanges(fullName, headSha, nextVersion, notes, rule));
}


export function shouldPrepareFromHeadCheck(state) {
  return state === 'success' || state === 'pending';
}

export async function shouldReprepareRelease(preparedState, preparedSha, headSha, checkHead) {
  return ['failure', 'missing'].includes(preparedState) && preparedSha !== headSha &&
    (await checkHead()) === 'success';
}

// Coalesce only proven routine dependency maintenance. Any source change,
// ambiguous history, failed lookup, security/breaking signal, already-open
// release PR, or expired window falls back to the normal manual release flow.
// The window is anchored to the oldest GitHub merge timestamp, not the newest
// commit, so continuous updates cannot postpone a release indefinitely.
export async function shouldDeferDependencyRelease(fullName, branch, comparison, rule, request = api, now = Date.now()) {
  const hours = rule.dependencyReleaseBatchHours;
  const commits = comparison?.commits;
  const files = comparison?.files;
  if (!Number.isInteger(hours) || hours < 1 || hours > 168 ||
      !Array.isArray(commits) || commits.length < 1 || commits.length > 20 ||
      comparison.total_commits !== commits.length ||
      !Array.isArray(files) || files.length < 1 || files.length >= 300 ||
      !files.every(file => file.status === 'modified' && !file.previous_filename &&
        isDependencyManifestPath(file.filename))) return false;
  try {
    const open = await request(releasePrQuery(fullName, branch, 'open'));
    if (!Array.isArray(open) || open.length) return false;
    const seen = new Set();
    let firstMerged = now;
    for (const commit of commits) {
      const subject = String(commit.commit?.message || '').split('\n')[0];
      const match = subject.match(/^(?:chore|build)\(deps(?:-[^)]+)?\): .+ \(#([1-9]\d*)\)$/i);
      if (!match || !isGitObjectId(commit.sha) || seen.has(match[1])) return false;
      seen.add(match[1]);
      const pr = await request('/repos/' + fullName + '/pulls/' + match[1]);
      const text = String(pr.title || '') + '\n' + String(pr.body || '');
      const labels = (pr.labels || []).map(label => String(label.name || '').toLowerCase());
      if (pr.merged !== true || pr.merge_commit_sha !== commit.sha ||
          String(pr.user?.login || '').toLowerCase() !== 'dependabot[bot]' ||
          String(pr.merged_by?.login || '').toLowerCase() !== 'thanhnguyxnagent[bot]' ||
          String(pr.head?.repo?.full_name || '').toLowerCase() !== fullName.toLowerCase() ||
          String(pr.base?.repo?.full_name || '').toLowerCase() !== fullName.toLowerCase() ||
          pr.base?.ref !== branch ||
          labels.some(label => ['security', 'breaking', 'breaking-change', 'major-update', 'do-not-merge'].includes(label)) ||
          hasSecuritySignal(text) || /\b(?:breaking(?:\s+changes?)?|backward[- ]incompatible)\b/i.test(text)) return false;
      const changed = await request('/repos/' + fullName + '/pulls/' + match[1] + '/files?per_page=100');
      if (!Array.isArray(changed) || !changed.length || changed.length >= 100 ||
          !changed.every(file => file.status === 'modified' && !file.previous_filename && isDependencyManifestPath(file.filename)) ||
          !analyzeDependencyUpdate(pr, changed.map(file => file.filename)).eligible) return false;
      const merged = Date.parse(pr.merged_at || '');
      if (!Number.isFinite(merged) || merged > now) return false;
      firstMerged = Math.min(firstMerged, merged);
    }
    return now - firstMerged < hours * 3_600_000;
  } catch (error) {
    console.warn('[dependency-release-batch]', fullName, 'cannot prove routine maintenance; keeping normal release flow:', error.message);
    return false;
  }
}

async function reconcileRepository(repoName, rule) {
  const fullName = ORG + '/' + repoName;
  const repo = await api('/repos/' + fullName);
  const branch = rule.branch || repo.default_branch;
  const headRef = await api('/repos/' + fullName + '/git/ref/heads/' + branch);
  const headSha = headRef.object.sha;
  const refs = await api('/repos/' + fullName + '/git/matching-refs/tags/v');
  const latestTag = highestVersionTag(refs);
  let base = latestTag || rule.baselineSha;

  if (latestTag && rule.baselineSha) {
    const baselineRelation = await api('/repos/' + fullName + '/compare/' + latestTag + '...' + rule.baselineSha);
    if (baselineRelation.status === 'ahead' || baselineRelation.status === 'identical') base = rule.baselineSha;
    else if (baselineRelation.status === 'behind') base = latestTag;
    else if (baselineRelation.status === 'diverged') {
      console.warn('[release-hold]', fullName, 'baseline and release history diverged; manual reconciliation required');
      return;
    }
  }

  const comparison = await api('/repos/' + fullName + '/compare/' + base + '...' + headSha);
  if (comparison.total_commits > 250 || comparison.commits.length < comparison.total_commits) {
    console.warn('[release-hold]', fullName, 'comparison exceeds the complete commit window; refusing an incomplete release');
    return;
  }

  const commits = comparison.commits || [];
  if (!commits.length) return;
  const changedFiles = changedFilesForPolicy(comparison, getRepositoryProfile(repoName)?.requiredChecks || []);

  const floor = initialVersionFloor(latestTag, rule, base);
  const pending = [...commits].reverse().find(commit => {
    const version = releaseIntent(commit.commit?.message, rule.mode);
    return version && !(floor && compareVersions(version, floor) < 0);
  });
  if (pending) {
    await cleanupReleaseBranch(fullName, branch);
    const version = releaseIntent(pending.commit.message, rule.mode);
    const tag = makeTagName(version);
    const releaseSha = await resolveLandedReleaseSha(fullName, branch, pending.sha, version, commits);
    const { state } = await checkState(fullName, releaseSha, repoName, changedFiles, headSha, branch);
    if (state !== 'success') {
      // Failed or missing checks on an old prepared commit can stall releases
      // after CI changes. A fresh prepared commit must still pass its own checks.
      const reprepare = await shouldReprepareRelease(
        state, releaseSha, headSha, async () => (await checkState(fullName, headSha, repoName, changedFiles, headSha, branch)).state
      );
      if (!reprepare) {
        console.log('[release-wait]', fullName, tag, '— CI state is ' + state);
        return;
      }
      // Recompute the version for the newer HEAD: commits that landed after
      // the failed prepare may require a higher bump, and reusing the old
      // version would ship them under the wrong SemVer level.
      let targetVersion = version;
      const reprepareLevel = await releaseLevelForChanges(fullName, comparison, rule);
      if (reprepareLevel) {
        const candidate = nextReleaseVersion(latestTag, rule, base, reprepareLevel);
        if (compareVersions(candidate, targetVersion) > 0) targetVersion = candidate;
      }
      const targetTag = makeTagName(targetVersion);
      if (refs.some(item => item.ref === 'refs/tags/' + targetTag)) {
        console.warn('[release-hold]', fullName, targetTag, 'already exists but was not selected as the latest tag');
        return;
      }
      const notes = 'Re-declared at ' + headSha.slice(0, 12) + ' after prepared commit ' +
        releaseSha.slice(0, 12) + ' had required checks in state ' + state + '.\n\n' +
        makeReleaseNotes(commits, fullName);
      await prepareReleaseCommit(fullName, branch, headSha, targetVersion, notes, rule, releaseSha);
      return;
    }
    const preparedRelease = await ensureDraftRelease(fullName, repoName, tag, version, releaseSha, rule);
    if (!rule.releaseWorkflowName) {
      // Source-only releases have no build matrix or asset manifest to wait for.
      // Publish the exact verified draft returned by ensureDraftRelease rather than
      // relying on a second list query that can observe stale release collection data.
      const published = await api('/repos/' + fullName + '/releases/' + preparedRelease.id, {
        method: 'PATCH',
        body: { draft: false }
      });
      if (!releaseMatchesTag(published, tag) || published.draft !== false) {
        throw new Error('Source-only release publication could not be verified for ' + fullName + ' ' + tag);
      }
      console.log('[release-published]', fullName, tag, 'source-only release; required CI passed');
    }
    return;
  }

  const level = await releaseLevelForChanges(fullName, comparison, rule);
  if (!level) return;
  if (level === 'patch' && latestTag && base === latestTag &&
      await shouldDeferDependencyRelease(fullName, branch, comparison, rule)) {
    console.log('[dependency-release-batch]', fullName, 'routine dependency-only changes are within the batching window');
    return;
  }

  const nextVersion = nextReleaseVersion(latestTag, rule, base, level);
  const tag = makeTagName(nextVersion);
  if (refs.some(item => item.ref === 'refs/tags/' + tag)) {
    console.warn('[release-hold]', fullName, tag, 'already exists but was not selected as the latest tag');
    return;
  }

  const checkResult = rule.requireSuccessfulChecks
    ? await checkState(fullName, headSha, repoName, changedFiles, headSha, branch)
    : { state: 'success' };
  if (!shouldPrepareFromHeadCheck(checkResult.state)) {
    console.log('[release-wait]', fullName, 'HEAD ' + headSha + ' — CI state is ' + checkResult.state);
    return;
  }

  const notes = makeReleaseNotes(commits, fullName);
  await prepareReleaseCommit(fullName, branch, headSha, nextVersion, notes, rule, latestTag || rule.baselineSha);
}

export async function runReleaseController(repository = '', reconcile = reconcileRepository, publish = publishReadyDrafts) {
  const entries = selectReleaseEntries(repository);
  const failures = [];
  console.log('[release] evaluating ' + entries.length + ' configured repositories');
  for (const [repoName, rule] of entries) {
    try {
      await reconcile(repoName, rule);
      await publish(repoName, rule);
    } catch (error) {
      const details = Array.isArray(error.details) && error.details.length
        ? ' details=' + JSON.stringify(error.details)
        : '';
      failures.push(repoName + ': ' + error.message + details);
      console.error('[release-error]', repoName, 'status=' + (error.status || 'unknown'), 'path=' + (error.path || 'unknown'), error.message + details);
    }
  }
  if (failures.length) {
    throw new Error('Release reconciliation was incomplete: ' + failures.join('; '));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runReleaseController(process.env.TARGET_REPOSITORY).catch(error => {
    console.error('[release-fatal]', error);
    process.exitCode = 1;
  });
}
