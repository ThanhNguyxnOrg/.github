import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { releaseBodyFromChangelog } from '../../scripts/release-changelog.mjs';
import { notesSincePublishedRelease } from '../../scripts/release-notes.mjs';

const token = process.env.GH_TOKEN;
const repository = process.env.REPOSITORY || '';
const tag = process.env.RELEASE_TAG || '';
const assetPath = path.resolve(process.env.ASSET_PATH || 'dist/release');
const policyRef = process.env.POLICY_REF || 'main';
const api = process.env.API_URL || 'https://api.github.com';
const org = 'ThanhNguyxnOrg';

function fail(message) {
  throw new Error(message);
}

export function expandRequiredAssets(patterns, releaseTag) {
  const version = String(releaseTag || '').replace(/^v/, '');
  return (Array.isArray(patterns) ? patterns : []).map(pattern =>
    String(pattern).replaceAll('{tag}', releaseTag).replaceAll('{version}', version)
  );
}

export function collectReleaseAssets(directory) {
  const files = [];
  const seen = new Set();
  function visit(current) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const filePath = path.join(current, entry.name);
      if (entry.isSymbolicLink()) fail('Symbolic links are not allowed in release artifacts: ' + filePath);
      if (entry.isDirectory()) {
        visit(filePath);
      } else if (entry.isFile()) {
        if (seen.has(entry.name)) fail('Duplicate release asset filename across platform artifacts: ' + entry.name);
        seen.add(entry.name);
        files.push({ name: entry.name, filePath });
      } else {
        fail('Unsupported release artifact entry: ' + filePath);
      }
    }
  }
  visit(directory);
  return files.sort((a, b) => a.name.localeCompare(b.name));
}

export function planAssetUpload(localAssets, expectedNames, existingAssets) {
  const allowed = new Set(expectedNames);
  const local = new Map(localAssets.map(item => [item.name, item]));
  const existing = new Map((existingAssets || []).map(item => [item.name, item]));
  const missing = expectedNames.filter(name => !local.has(name));
  const unexpected = localAssets
    .map(item => item.name)
    .filter(name => !allowed.has(name))
    .sort((a, b) => a.localeCompare(b));
  const uploads = localAssets.filter(item => allowed.has(item.name)).map(item => {
    const previous = existing.get(item.name);
    return {
      ...item,
      action: previous && previous.state === 'uploaded' && previous.digest === item.digest ? 'skip' : previous ? 'replace' : 'upload',
      existingId: previous?.id ?? null
    };
  });
  return { missing, unexpected, uploads };
}

export function selectDraftRelease(releases, releaseTag) {
  const matches = (Array.isArray(releases) ? releases : [])
    .filter(release => release && release.tag_name === releaseTag && release.draft === true)
    .sort((a, b) => Number(a.id) - Number(b.id));
  return matches[0] || null;
}

export function selectOrphanDraftRelease(releases, releaseTag, targetSha) {
  const tag = String(releaseTag || '');
  const expectedSha = String(targetSha || '').toLowerCase();
  if (!tag || !/^[0-9a-f]{40}$/.test(expectedSha)) return null;

  const matches = (Array.isArray(releases) ? releases : [])
    .filter(release => {
      if (!release || release.draft !== true) return false;
      if (!/^untagged-[0-9a-f]{8,}$/i.test(String(release.tag_name || ''))) return false;
      if (String(release.target_commitish || '').toLowerCase() !== expectedSha) return false;
      const nameParts = String(release.name || '').trim().split(/\s+/);
      return nameParts[nameParts.length - 1] === tag;
    })
    .sort((a, b) => {
      const aDate = String(a.updated_at || a.created_at || '');
      const bDate = String(b.updated_at || b.created_at || '');
      return bDate.localeCompare(aDate);
    });
  return matches[0] || null;
}

async function resolveTagCommitSha(owner, repo, releaseTag) {
  const refUrl = `${api}/repos/${owner}/${repo}/git/ref/tags/${encodeURIComponent(releaseTag)}`;
  let ref;
  try {
    ref = await request(refUrl);
  } catch (error) {
    if (String(error.message).startsWith('GitHub API 404:')) return null;
    throw error;
  }
  if (ref.object?.type === 'commit') return ref.object.sha;
  if (ref.object?.type === 'tag') {
    const annotated = await request(`${api}/repos/${owner}/${repo}/git/tags/${ref.object.sha}`);
    return annotated.object?.sha || null;
  }
  return null;
}

async function request(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(options.headers || {})
    }
  });
  const text = await response.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = text; }
  }
  if (!response.ok) {
    const message = (data && data.message) || response.statusText || 'GitHub API request failed';
    throw new Error(`GitHub API ${response.status}: ${message} (${url})`);
  }
  return data;
}

async function draftBody(owner, repo, releaseTag, targetSha, profile) {
  const changelogPath = profile.changelogPath || 'CHANGELOG.md';
  const contents = await request(`${api}/repos/${owner}/${repo}/contents/${changelogPath.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(targetSha)}`);
  releaseBodyFromChangelog(Buffer.from(contents.content, 'base64').toString('utf8'), releaseTag);
  return notesSincePublishedRelease(`${owner}/${repo}`, releaseTag, targetSha, profile, path => request(api + path));
}

export async function publishDraftRelease(owner, repo, releaseId) {
  const published = await request(`${api}/repos/${owner}/${repo}/releases/${releaseId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ draft: false })
  });
  if (!published || published.draft !== false) {
    fail(`Unable to publish draft release ${releaseId}: draft flag is still set`);
  }
  return published;
}

export async function main() {
  if (!token) fail('GH_TOKEN is required');
  if (!/^[^/]+\/[^/]+$/.test(repository)) fail('GITHUB_REPOSITORY is invalid');
  if (!/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag)) fail(`Invalid release tag: ${tag}`);
  if (!/^[A-Za-z0-9._/-]+$/.test(policyRef) || policyRef.includes('..')) fail('POLICY_REF contains unsupported characters');

  const [owner, repo] = repository.split('/');
  const repoPolicyUrl = `https://raw.githubusercontent.com/${org}/.github/${encodeURIComponent(policyRef)}/release-policy.json`;
  const policyResponse = await fetch(repoPolicyUrl, { headers: { Accept: 'application/json' } });
  if (!policyResponse.ok) fail(`Unable to read central release policy (${policyResponse.status})`);
  const policy = await policyResponse.json();
  const profile = policy.repositories?.[repo];
  if (!profile) fail(`No central release-policy profile exists for ${repo}`);
  const uploadToDraftOnly = profile.uploadToDraftOnly === true;
  const required = expandRequiredAssets(profile.requiredAssets, tag);
  if (!required.length) fail(`No requiredAssets manifest is configured for ${repo}`);
  if (new Set(required).size !== required.length) fail('Central requiredAssets manifest contains duplicate filenames');
  if (required.some(name => !name || path.basename(name) !== name || name === '.' || name === '..')) {
    fail('Central requiredAssets manifest must contain filenames only');
  }

  if (!fs.existsSync(assetPath) || !fs.statSync(assetPath).isDirectory()) {
    fail(`Release asset directory does not exist: ${assetPath}`);
  }
  const discoveredFiles = collectReleaseAssets(assetPath);
  const localAssets = discoveredFiles.map(({ name, filePath }) => {
    const bytes = fs.readFileSync(filePath);
    return {
      name,
      filePath,
      bytes,
      size: bytes.length,
      digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex')
    };
  });
  if (!localAssets.length) fail('No release assets were found');
  const localPlan = planAssetUpload(localAssets, required, []);
  if (localPlan.unexpected.length) fail(`Unlisted release assets are not allowed by the central manifest: ${localPlan.unexpected.join(', ')}`);
  if (localPlan.missing.length) fail(`Required assets missing from ${assetPath}: ${localPlan.missing.join(', ')}`);
  if (required.includes('checksums.txt')) {
    const listed = new Set();
    for (const line of localAssets.find(asset => asset.name === 'checksums.txt').bytes.toString('utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      const match = /^([0-9a-fA-F]{64}) [ *](.+)$/.exec(line);
      if (!match) fail('Invalid checksums.txt entry: ' + line);
      const [, digest, name] = match;
      const asset = localAssets.find(item => item.name === name);
      if (listed.has(name) || !asset || asset.digest !== 'sha256:' + digest.toLowerCase()) {
        fail('checksums.txt digest mismatch or duplicate entry: ' + name);
      }
      listed.add(name);
    }
    const missing = required.filter(name => name !== 'checksums.txt' && !listed.has(name));
    if (missing.length) fail('checksums.txt is missing required assets: ' + missing.join(', '));
  }
  const attempts = Number(process.env.RELEASE_LOOKUP_ATTEMPTS || 6);
  const delay = Number(process.env.RELEASE_LOOKUP_DELAY_MS ?? 5000);
  if (!Number.isInteger(attempts) || attempts < 1 || !Number.isFinite(delay) || delay < 0) {
    fail('Invalid release lookup retry configuration');
  }
  const releaseUrl = `${api}/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(tag)}`;
  const releaseListUrl = `${api}/repos/${owner}/${repo}/releases?per_page=100`;
  let release;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      release = await request(releaseUrl);
      break;
    } catch (error) {
      if (!String(error.message).startsWith('GitHub API 404:')) throw error;

      // GitHub can return 404 from GET /releases/tags/{tag} for a freshly
      // created draft even while GET /releases already exposes that draft.
      // Resolve by exact tag_name from the collection before assuming that the
      // central controller has not created the draft yet.
      const releases = await request(releaseListUrl);
      release = releases.find(item => item.tag_name === tag && item.draft === false) || selectDraftRelease(releases, tag);
      if (release) {
        console.log(`[release-lookup-fallback] resolved draft ${tag} from release collection (id=${release.id})`);
        break;
      }

      if (uploadToDraftOnly) {
        if (attempt === attempts - 1) break;
        console.log(`[release-wait] draft ${tag} is not visible yet; retry ${attempt + 1}/${attempts}`);
        await new Promise(resolve => setTimeout(resolve, delay));
        continue;
      }

      // Older controller runs could create a draft before its Git tag existed.
      // GitHub then retained an untagged-* release record. Recover only when
      // its target commit and final name both identify this exact tagged build.
      const targetSha = await resolveTagCommitSha(owner, repo, tag);
      const orphan = targetSha ? selectOrphanDraftRelease(releases, tag, targetSha) : null;
      if (orphan) {
        const body = await draftBody(owner, repo, tag, targetSha, profile);
        release = await request(`${api}/repos/${owner}/${repo}/releases/${orphan.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            tag_name: tag,
            target_commitish: targetSha,
            body,
            draft: true
          })
        });
        if (release.tag_name !== tag || release.draft !== true) {
          fail(`Unable to repair orphan draft ${orphan.id} to tag ${tag}`);
        }
        console.log(`[release-orphan-repaired] attached orphan draft ${orphan.id} to existing tag ${tag}`);
        break;
      }

      if (attempt === attempts - 1) {
        if (!targetSha) fail(`Git tag ${tag} does not exist; refusing to create a release without an existing tag`);
        const body = await draftBody(owner, repo, tag, targetSha, profile);
        const created = await request(`${api}/repos/${owner}/${repo}/releases`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            tag_name: tag, target_commitish: targetSha, name: `${repo} ${tag}`,
            body, draft: true, prerelease: tag.includes('-'), generate_release_notes: false
          })
        });
        const refreshed = await request(releaseListUrl);
        const drafts = refreshed.filter(item => item.tag_name === tag && item.draft === true);
        if (!drafts.some(item => item.id === created.id)) drafts.push(created);
        drafts.sort((a, b) => Number(a.id) - Number(b.id));
        release = refreshed.find(item => item.tag_name === tag && item.draft === false) || drafts[0];
        const ownDraft = drafts.find(item => item.id === created.id);
        if (ownDraft.id !== release.id && Array.isArray(ownDraft.assets) && ownDraft.assets.length === 0) {
          const ownDraftUrl = `${api}/repos/${owner}/${repo}/releases/${ownDraft.id}`;
          const current = await request(ownDraftUrl);
          if (current.draft === true && Array.isArray(current.assets) && current.assets.length === 0) {
            await request(ownDraftUrl, { method: 'DELETE' });
          }
        }
        break;
      }
      console.log(`[release-wait] draft ${tag} is not visible yet; retry ${attempt + 1}/${attempts}`);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
  if (!release) fail(`Central draft release was not created for ${tag}`);
  if (release.tag_name !== tag) fail(`Release tag mismatch: expected ${tag}, got ${release.tag_name}`);
  if (!release.draft) {
    verifyDigests(release);
    console.log(`[release-already-published-verified] ${repository} ${tag}`);
    return;
  }

  function verifyDigests(current) {
    for (const local of localAssets) {
      const remote = (current.assets || []).find(asset => asset.name === local.name && asset.state === 'uploaded');
      if (!remote || remote.digest !== local.digest) fail('Release asset missing or digest mismatch: ' + local.name);
    }
  }

  const plan = planAssetUpload(localAssets, required, release.assets || []);
  if (plan.unexpected.length) {
    fail(`Unlisted release assets are not allowed by the central manifest: ${plan.unexpected.join(', ')}`);
  }
  if (plan.missing.length) fail(`Required assets missing from ${assetPath}: ${plan.missing.join(', ')}`);

  const uploadBase = String(release.upload_url || '').replace(/\{\?.*$/, '');
  if (!uploadBase) fail('Draft release upload_url is missing');

  for (const item of plan.uploads) {
    if (item.action === 'skip') {
      console.log(`[asset-skip] ${item.name} already has the expected SHA-256 digest`);
      continue;
    }
    if (item.existingId) {
      await request(`${api}/repos/${owner}/${repo}/releases/assets/${item.existingId}`, { method: 'DELETE' });
      console.log(`[asset-replace] removed previous draft asset ${item.name}`);
    }
    const uploadUrl = new URL(uploadBase);
    uploadUrl.searchParams.set('name', item.name);
    const uploaded = await request(uploadUrl.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: item.bytes
    });
    if (uploaded.state !== 'uploaded' || Number(uploaded.size) !== item.size || uploaded.digest !== item.digest) {
      fail(`Asset verification failed for ${item.name}`);
    }
    console.log(`[asset-uploaded] ${item.name} ${item.size} bytes ${item.digest}`);
  }

  const verified = await request(`${api}/repos/${owner}/${repo}/releases/${release.id}`);
  const uploadedNames = new Set((verified.assets || [])
    .filter(asset => asset.state === 'uploaded')
    .map(asset => asset.name));
  const missingAfterUpload = required.filter(name => !uploadedNames.has(name));
  if (missingAfterUpload.length) fail(`Release is still missing required assets: ${missingAfterUpload.join(', ')}`);
  verifyDigests(verified);

  if (!uploadToDraftOnly) {
    await publishDraftRelease(owner, repo, release.id);
    console.log(`[release-published] published draft ${tag} (id=${release.id})`);
  }

  const summary = [
    '## ThanhNguyxnAgent release assets',
    '',
    `- Repository: \`${repository}\``,
    `- Tag: \`${tag}\``,
    `- Release: ${verified.html_url}`,
    `- Required assets verified: ${required.length}/${required.length}`,
    `- Assets uploaded or already verified: ${plan.uploads.length}`
  ].join('\n');
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + '\n');
  console.log(`[release-assets-verified] ${repository} ${tag}; ${required.length} required assets present`);
}

// Run automatically only when executed directly as the composite action
// entrypoint (node index.mjs). Importing the module from tests must not
// trigger a release run.
if (process.env.RELEASE_TAG && process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error.stack || error.message || String(error));
    process.exitCode = 1;
  });
}
