<div align="center">
  <img src="https://capsule-render.vercel.app/api?type=waving&color=0:120D0B,52:9A3412,100:F97316&height=165&section=header&text=ThanhNguyxnOrg%20.github&fontSize=34&fontColor=FFF7ED&animation=fadeIn&fontAlignY=40" width="100%" alt="ThanhNguyxnOrg .github header" />
</div>

<div align="center">
  <img src="https://img.shields.io/badge/Organization-Meta_Repository-EA580C?style=for-the-badge&labelColor=120D0B" alt="Meta Repository" />
  <img src="https://img.shields.io/badge/Docs-Markdown-78350F?style=for-the-badge&labelColor=120D0B" alt="Markdown Docs" />
  <img src="https://img.shields.io/badge/Maintained_by-ThanhNguyxn-C2410C?style=for-the-badge&labelColor=120D0B" alt="Maintained by ThanhNguyxn" />
</div>

---

# Organization `.github` repository

> Tools built in the open, kept alive.

This repository is the control plane for **ThanhNguyxnOrg**: the public organization profile, shared community files, reusable CI/CD workflows, and organization-wide automation policies.

## What's inside

- `profile/README.md` — public organization profile rendered on GitHub
- `CONTRIBUTING.md` — contribution guidelines inherited across repositories
- `SUPPORT.md` — help and support expectations
- `SECURITY.md` — responsible vulnerability reporting
- `CODE_OF_CONDUCT.md` — community behavior expectations
- `PULL_REQUEST_TEMPLATE.md` — default pull request template
- `.github/ISSUE_TEMPLATE/` — default issue templates and chooser config (GitHub inherits them from this path)
- `docs/` — architecture, philosophy, migration notes, and policy guides
- `agent-policy.json`, `ci-policy.json`, `release-policy.json` — centralized organization automation policies
- `.github/workflows/` — central Agent, Release, Stale, and showcase-sync controllers, plus shared CI and npm publish reusable workflows
- `docs/agent-automation.md` — control-plane rules, CI profiles, release adapters, and onboarding
- `docs/organization-secrets.md` — canonical inventory, scope, and least-privilege access policy for Actions secrets
- `docs/organization-variables.md` — canonical inventory and scope policy for organization and repository Actions variables
- `docs/reusable-workflows.md` — shared CI/release workflow contracts and publishing credential guidance
- `scripts/sync-org.py` — syncs profile badges, tech stack SVG, showcase cards, latest releases, and docs tables from live GitHub data
- `.github/workflows/sync-org.yml` — runs every 6 hours (cron + manual dispatch)
- `.github/workflows/policy-drift-report.yml` — daily, read-only summary comparing CI and release policy branches and declared workflows with member repositories (required check names are sampled from recent runs; an unobserved name is not proof of drift, and the report does not gate PRs or releases)

## Goals

This workspace is independent, not corporate. It exists to stay:

- **Clear** — easy to navigate on first visit
- **Structured** — consistent defaults across repositories
- **Documented** — decisions and setup kept beside the code
- **Maintainable** — automated sync and policy checks instead of manual upkeep

<div align="center">
  <img src="https://capsule-render.vercel.app/api?type=waving&color=0:F97316,52:9A3412,100:120D0B&height=95&section=footer" width="100%" alt="Footer" />
</div>
