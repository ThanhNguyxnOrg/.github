# ThanhNguyxnAgent — Organization automation

The organization uses one central GitHub App control plane in this repository. Do not create a second governance bot or copy merge/release policy into product repositories.

## Control plane and project adapters

The central control plane owns organization-wide policy and decisions:

- `.github/workflows/agent-controller.yml`: hourly organization reconciliation, automatic PR workflow onboarding, and missed-event recovery. Completed PR workflows feed a metadata-only `workflow_run` Signal and a relay to the central reusable Worker. The Signal uploads a small JSON envelope containing the repository, PR number, and head identity; the Worker validates the PR against the GitHub API before processing.
- `.github/workflows/release-controller.yml`: Core-path release eligibility, Conventional Commit version bumps, version/changelog release PRs for owner approval, tags, drafts, build-result checks and asset verification. The managed Agent Worker wakes it for one repository after a release PR merges, related CI completes, or the configured tag build succeeds. Scheduled all-repository reconciliation remains a fallback.
- `.github/workflows/stale.yml`: organization-wide stale issue/PR lifecycle (daily).
- `agent-policy.json`, `ci-policy.json` and `release-policy.json`: central policy registries.
- `.github/scripts/*-controller.mjs`: shared control-plane implementations.

Product repositories keep their native adapters for stack-specific tests, compilation, packaging, signing and artifact upload. A Go project, Electron app, CMake project and Tauri app do not need the same build commands.

## Central CI profile registry

**Required checks are declared once in `ci-policy.json` in this repository. No CI-policy file is uploaded into each product repository.**

Each profile records the default branch and exact required GitHub Actions check/job names. Low-risk Dependabot patch/minor auto-merge is enabled by default, but only repositories with a non-empty, correctly mapped requiredChecks list are eligible. Repositories with missing or unmapped CI gates fail closed and require manual review.

A required check must exist on the commit and finish with the exact `success` conclusion. The newest attempt for each exact check name is authoritative, so a successful rerun supersedes an older failed attempt. Missing checks, skipped/neutral required checks, pending jobs and failures all hold the gate. Unconfigured repositories fail closed and require human review. A green unrelated check cannot substitute for a missing required job.

Path-scoped entries live only in this central registry and mirror the native workflow's `paths` filters. For pull requests, the controller evaluates check runs and commit statuses on the current PR head SHA; the synthetic merge SHA is only a fallback when a head SHA is unavailable. It refreshes PR metadata before CI evaluation and defers when the head changed since the initial repository listing.

A required-check object may optionally set `workflow` to its member workflow filename (for example, `node.yml`). For releases, path applicability covers the release tag/baseline-to-HEAD diff. If current default-branch HEAD has missing checks and no failed/pending checks, the Release Controller dispatches mapped workflows on that branch, once per workflow and HEAD, then keeps waiting for successful evidence. The member workflow must support input-free `workflow_dispatch` and preserve the required check names; unmapped checks still hold the gate. The release token requests Actions write for dispatch; denied or unavailable dispatches never bypass checks.

PR labels are routing metadata, not merge authorization. PR opened, reopened, synchronize, ready-for-review, and edited events are routed to the central controller. All non-draft PRs receive classification labels. High-risk changes, failed or persistently missing required checks, workflow edits, sensitive paths, major/downgrade/unknown/security dependency updates, and non-auto-merge PRs receive `needs-review` and maintainer routing. Missing required checks have a 20-minute CI-registration grace anchored to the newer of PR creation and the latest head commit (not label updates); inside the grace they read as `ci-pending`, missing checks still block merge throughout, and hourly reconciliation re-checks after the grace expires. Actual failures, unconfigured profiles and independent risk holds are never deferred. Only low-risk PRs entering the guarded auto-merge path (eligible Dependabot patch/minor updates, the trusted GitHub Actions path below, or explicitly opted-in auto-merge PRs in repositories with mapped required CI checks) leave the human-review queue. Head SHAs from SHA-256 repositories (64 hex characters) are accepted alongside SHA-1 (40) in event routing and check lookup.

## Pull request safety

| Change | Agent behavior |
|---|---|
| Every non-draft pull request | Classify from title, author and changed files; apply type/area labels; route to a human only when risk or required-check policy demands it |
| Dependabot/Renovate or other bot PR | Add `automated`; dependency bots also receive `dependencies`; use the same risk and CI rules as other PRs |
| Major, downgrade, unknown or security-sensitive dependency update | Add the appropriate dependency/security labels and require human review |
| GitHub Actions or repository workflow changes | Add `workflow-update`; require human review, except the trusted Dependabot action path below |
| Failed, pending, missing, skipped or unconfigured required CI | Add the corresponding `ci-failed`, `ci-pending` or `ci-missing` label |
| Merge conflict or protected path | Add `merge-conflict` or retain `needs-review`; require human resolution |

The Agent is the organization's single decision and routing authority. It may enable guarded GitHub Auto-merge only for low-risk Dependabot patch/minor updates and the trusted GitHub Actions path below, after validating changed paths, non-empty required checks, repository settings and the current head SHA. All other risky changes are routed to a human maintainer. It does not check out or execute pull-request code; it reads PR metadata, changed-file names, mergeability, checks and commit statuses through the GitHub API. Transient GitHub merge-state errors do not become human-review blockers: the Agent adds `automerge-pending` and retries during hourly reconciliation. Missing, unconfigured, failed or non-applicable required checks remain fail-closed. Missing checks route to a maintainer after the bounded registration grace; other hard holds route immediately.

**Trusted GitHub Actions Dependabot path:** A same-repository Dependabot PR (never a fork) may auto-merge across majors only when every changed line in every file is a `uses:` ref bump of the same allowlisted official action — `actions/checkout`, `actions/cache`, or `actions/setup-*` — inside `.github/workflows/*.yml`/`*.yaml`, with no input, permission, `run:`, secret, or other line changes. `actions/upload-artifact` and `actions/download-artifact` are excluded from major auto-merge (artifact majors break cross-job compatibility and release workflows are not exercised by PR CI); they may auto-merge only patch/minor bumps. Grouped PRs must pass for 100% of changed lines, so one third-party action holds the whole PR. Floating refs such as `@main`, action swaps, downgrades, bare SHA pins without a Dependabot version comment, and unpinning a SHA-pinned action to a mutable tag fail closed. Required CI must still succeed, and breaking/security text signals remain a secondary veto; the allowlist plus diff shape are the primary gate. Runtime dependency majors and third-party action majors still require human review.

**Reviewed major dependency pilot (Cogmint):** A same-repository, manifest-only Dependabot major/pre-1.0 update may merge after one explicit APPROVED review from a configured `dependencyReviewApprovers` account, bound to the exact current head. The owner must still review the dependency; the bot does not reinterpret a potentially breaking version as low risk. A new commit invalidates the approval. All four CI checks must come from GitHub Actions and succeed, the head must include the current base, and the PR must be clean, with no unresolved threads or changes-requested decisions. Security, explicit breaking changes, source changes, downgrades, unknown versions, conflicts and other vetoes never enter this path. The bot re-reads state, approval and CI and performs an immediate head-SHA-guarded merge rather than leaving a major update queued. A comment alone does not supersede an approval or a changes-requested decision. Other repositories retain the original major-update policy unless explicitly opted in.

## Event security and automatic onboarding

The central `.github` repository mirrors the managed Trigger and Signal workflows for its own pull requests. Its privileged relay uses the separate filename `.github/workflows/agent-pr-worker-relay.yml` because `.github/workflows/agent-pr-worker.yml` is reserved for the reusable `workflow_call` implementation. The central repository is included in PR triage but excluded from product-repository auto-onboarding.


The auto-onboarder installs three managed workflows on each active, non-fork organization repository's default branch:

1. `agent-pr-trigger.yml` runs a no-op on pull request lifecycle events without a base-branch filter. It uses no permissions, secrets, checkout, or artifacts. Its completion allows the Agent to pick up stacked PRs even when repository CI only runs for PRs targeting the default branch.
2. `agent-pr-signal.yml` listens for completed workflows with the `workflow_run` filter `**`, including the Trigger and slash-bearing CI workflow names. Its job admits only runs associated with a pull request, excludes the Signal and Worker workflows themselves, and records the upstream event type (`pull_request` or `pull_request_target`) as `source_event`. It uses no Actions secrets or write permissions and writes only GitHub-supplied metadata to a short-lived JSON artifact. It never checks out PR code or consumes artifacts from the Trigger or CI.
3. `agent-pr-worker.yml` runs after the Signal completes. A read-only validation job checks for the metadata artifact and validates its repository, PR identity, and original source event before queueing the processing job. Both workers continue to accept `pull_request_target` source events, including artifacts from older Signal runs. The central reusable worker repeats the validation before minting the target-repository write token. The relay passes only the `BOT_PRIVATE_KEY` organization secret; the called workflow reads `BOT_APP_CLIENT_ID` from the organization variable context.

GitHub's [default Actions policy for public repositories](https://gh.io/securely-using-pull_request_target#default-policy-for-pull_request_target) blocks direct `pull_request_target` triggers. Neither the Trigger nor the Signal needs that exception. Hourly reconciliation still handles missing events, including when a stacked PR predates the workflow or GitHub omits the PR association. Normal CI still signals when it finishes so the controller can reassess check status; repeat runs re-read current PR state and only request missing reviewers and assignees.

The Worker serializes admitted PR events per repository with `queue: max`, allowing up to 100 pending jobs instead of replacing the previous pending event. Its reusable-workflow `uses` reference follows the `agent-v1` tag and callers omit `policy_ref`, so the reusable worker resolves `agent-v1` to a commit SHA itself, verifies that commit is on `main` (fail closed otherwise), and checks out the central policy repository at that exact revision. It then verifies that the PR is still open and its head SHA/repository still match the event. It uses a GitHub App installation token scoped to the single target repository. It never checks out, downloads, builds, or executes pull-request source code.

The central bootstrapper first creates a short-lived organization-wide token with `Metadata: read` only to enumerate active repositories. It then runs a bounded matrix (five repositories at a time), minting a separate installation token for each repository with only `Contents: write` and `Workflows: write`. The write token never spans multiple repositories. The bootstrapper creates missing workflow files and updates only files beginning with the Agent-managed marker. Existing user-owned files at those paths are left untouched and fail that repository's onboarding job visibly rather than being silently treated as enrolled. New repositories are enrolled on the next hourly reconciliation; that same pass also classifies their already-open PRs and registers them in the central policies: `policy-sync` adds a fail-closed `ci-policy.json` entry (`requiredChecks: []`) and a `release-policy.json` exclusion until a human maps the repository's real CI gates and release pipeline.

**Required GitHub App setup:** the Agent App installation needs `Metadata: read` for organization inventory, `Contents: write` and `Workflows: write` for per-repository onboarding tokens, and the existing `Issues: write`, `Pull requests: write`, Checks/Statuses read permissions for PR governance. `Administration: write` is additionally needed only for the repository-scoped token that enables GitHub's native **Allow auto-merge** setting; if the App does not have it, that setting-sync step is skipped and the PR controller must not assume the repository is enabled. The `BOT_APP_CLIENT_ID` organization variable and `BOT_PRIVATE_KEY` organization secret must be available to the central `.github` repository and every repository that receives the managed worker workflow. The Client ID is public; restrict access to the private key. Branch protection or rulesets can reject direct onboarding commits; those write failures make the onboarding workflow fail visibly instead of silently treating the repository as enrolled.

GitHub reads Dependabot version-update configuration from each repository's default branch, not from the organization `.github` repository. The same onboarding job creates and refreshes `.github/dependabot.yml` when it is Agent-managed, without changing repository-owned `.yml` or `.yaml` configurations. The default groups monthly Actions updates and checks detected Cargo, Go, npm (including pnpm and Yarn) and Python projects weekly. It detects Cargo workspace roots and standalone crates, including excluded crates without lockfiles. npm is detected at the root or in nested projects with their own lockfiles; Go and Python are detected by their manifests. The managed default excludes shared org references and the two artifact actions pinned in the managed PR templates. For a different ecosystem, layout or update policy, use a repository-owned config without the Agent-managed marker. Dependabot security updates are a separate GitHub security setting and are not changed by the onboarding job.

The central [CODEOWNERS file](../.github/CODEOWNERS) contains no ownership rules, so GitHub does not automatically request the `@ThanhNguyxnOrg/owner` team on behalf of the pull request author. Onboarding syncs this file to `.github/CODEOWNERS` on each eligible repository's default branch when the contents differ, then removes any superseded root or `docs/` copy. Edit the central file, not the member copies. A push to `main` that changes the source triggers the sync; hourly reconciliation also checks for drift.

When a pull request requires human review under the existing risk-based policy, the ThanhNguyxnAgent GitHub App requests the `owner` team and assigns both `RealThanhNguyxn` and `ThanhNguyxn07`. It does not remove and reissue an existing team request to change who appears as the requester.

## Release safety

The central release policy owns version files, changelog path, branch, release mode and project build-workflow identity. Each build adapter remains responsible for native tests, compilation and packaging.

After the configured HEAD checks pass, the controller maintains one release PR from `thanhnguyxnagent/release`, updating version files and CHANGELOG.md from the commits since the last tag. A release is due when that comparison includes a changed file outside the `ignoredPaths` globs in `release-policy.json`. The defaults exclude Markdown, docs, GitHub automation, license files, designated screenshot/demo directories and package-manager manifests in `Formula/`, `bucket/`, `scoop/` and `winget/`. A repository's own `ignoredPaths` replaces the default list. Both paths of a rename count. Core changes default to a patch regardless of commit title; a qualifying core `feat:` bumps minor and a Conventional Commit marked breaking bumps major. Ignored-path-only commits cannot trigger or raise the version bump, but are still eligible for release notes.

New default-branch commits refresh the PR; unchanged HEADs do not rewrite its commit. The owner merges to approve (any merge method; keep the release title when squashing), or closes to postpone until new commits land. Only after the release commit reaches the default branch does the existing required-check, tag, draft, build and asset-publication pipeline proceed. Release PRs require human review and are not auto-merged.

**Routine dependency release batching (Cogmint pilot):** `dependencyReleaseBatchHours: 48` batches new patch-release requests only when every change since the last stable tag is a manifest/lockfile-only, ordinary Dependabot patch/minor update already merged by ThanhNguyxnAgent. The controller verifies each merged PR and exact merge SHA. The 48-hour window starts at the oldest merge, so later updates cannot extend it indefinitely. Source changes, security/breaking signals, major updates, unverifiable or incomplete history, first releases and already-open release PRs keep the normal release flow. Release approval, required checks, tag builds and asset publication gates remain unchanged.

Release PR and GitHub draft bodies aggregate changes since the previous published stable release (excluding the target itself), falling back to the previous stable tag and then the policy baseline, while CHANGELOG sections stay per-version.

Before publishing a draft, the controller verifies:
1. the configured release workflow completed successfully for the exact tag commit;
2. every asset in that repository's central `requiredAssets` manifest exists and is uploaded.

If a build job is green but an expected archive is missing, the draft stays unpublished. The asset publisher may delete only an empty duplicate draft created by its own run after selecting the lowest release ID for the tag; other duplicate/orphan drafts are preserved. When a published release already owns the same tag, the controller may recover an orphan draft only after the exact tag's build workflow succeeded: it downloads each source asset, verifies its byte count and SHA-256, uploads it to the published release, verifies the uploaded asset's name/size/digest, then re-reads both release records. The orphan is deleted only when every source asset is mirrored byte-for-byte, every required manifest entry exists on the destination, and the source contains no unlisted extras. Missing, conflicting, unverifiable or unlisted assets keep the source draft intact.

A repository profile with `uploadToDraftOnly: true` makes the asset publisher wait for the exact-tag draft and upload and verify assets without creating, repairing or publishing the release. The central controller publishes after it sees a successful tag build and all required assets.

Lumeo store releases remain manually approved because tag creation can trigger browser-store submission. APIDex remains excluded from generic product releases because its API catalog has a separate health/remediation lifecycle.

## Stale issue and PR lifecycle

The central stale controller scans active organization repositories daily. It marks items inactive for 14 days, then closes them after a further 5-day grace period only when there has been no new activity. Items with `keep-me`, `incident`, `automated`, `security`, active CI/merge-review or workflow labels are exempt. A stable timestamp comment prevents reruns from resetting the close window. Draft pull requests and locked conversations are excluded, and a configurable five-minute tolerance prevents the bot's own label/comment updates from immediately reactivating stale items.

## Adding a new repository

1. Keep the project's own CI workflow and make it run on pull requests to the default branch.
2. Add one entry under `repositories` in central `ci-policy.json`: exact required job names and default branch. The organization default permits only eligible Dependabot patch/minor auto-merge; leave the required-check list empty only when a repository must remain manual-review-only.
3. For automatic releases, add an entry in central `release-policy.json`: branch, baseline SHA, initial version, version files, changelog, release mode, build workflow name and required asset filenames.
4. Keep the project release workflow as a build/package adapter only. It should build from the central tag and upload files to that tag's draft release; it must not independently bump versions or create a second release.
5. Verify the first CI run, release build and asset manifest before treating the repository as eligible for guarded Dependabot auto-merge.

The worksheet is in `docs/repository-profile-template.md`. A plain-language note is a useful handoff; the machine-readable entry in this central repository is what the bot executes.

## APIDex Hub — domain-specific exception

`ThanhNguyxnOrg/apidex-hub` has a domain-specific link-health and catalog-remediation pipeline. It remains independent of generic PR/release automation:

- Daily two-stage link checks: fast CLI scan followed by Playwright verification.
- HTTP 401/403/418/429, WAF challenges, timeouts, SSL failures and 5xx are inconclusive, not proof an API is dead.
- Remove a catalog row only for confirmed 404/410 or NXDOMAIN after verification and canonical-documentation/replacement checks.
- Keep the `--max-delete` safety brake, incident issue, idempotent retry, catalog regeneration and dashboard update.
- API entries live under `apis/`; generated site data is handled by the APIDex CI pipeline.

Changes to the API checker or deletion behavior require APIDex-specific regression tests and review.
