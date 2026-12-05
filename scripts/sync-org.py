"""Sync the organization profile and docs from live GitHub data.

Every generated section lives between HTML comment markers, so hand-written
content around them is never touched:

- profile/README.md: org badges, animated tech stack, showcase cards, latest releases
- docs/projects.md: full repository table and repository count badge
- docs/stack.md: language counts and per-technology repository index

Tech stack logos come from the Tech Stack Studio catalog
(https://github.com/ThanhNguyxnOrg/Techstack-Studio): each repository's
languages and topics are matched against the catalog ids, names and aliases.

Usage:
    python scripts/sync-org.py [--org ThanhNguyxnOrg] [--check]

--check prints a diff summary and exits 1 without writing anything.
Stdlib only: no third-party dependencies.
"""

import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from collections import Counter

API = "https://api.github.com"
STUDIO = "https://thanhnguyxnorg.github.io/Techstack-Studio"
CATALOG_URL = f"{STUDIO}/catalog.json"
TOP6_START = "<!-- AUTO-TOP6-START -->"
TOP6_END = "<!-- AUTO-TOP6-END -->"
FULL_START = "<!-- AUTO-FULL-START -->"
FULL_END = "<!-- AUTO-FULL-END -->"
STACK_START = "<!-- AUTO-STACK-START -->"
STACK_END = "<!-- AUTO-STACK-END -->"
BADGES_START = "<!-- AUTO-BADGES-START -->"
BADGES_END = "<!-- AUTO-BADGES-END -->"
TECH_START = "<!-- AUTO-TECHSTACK-START -->"
TECH_END = "<!-- AUTO-TECHSTACK-END -->"
TECH_INDEX_START = "<!-- AUTO-TECHSTACK-INDEX-START -->"
TECH_INDEX_END = "<!-- AUTO-TECHSTACK-INDEX-END -->"
RELEASES_START = "<!-- AUTO-RELEASES-START -->"
RELEASES_END = "<!-- AUTO-RELEASES-END -->"
SKIP_NAMES = {".github"}
MAX_DESC = 100
CARD_DESC = 120
RELEASE_LIMIT = 6
ICON_SIZE = 44
# A language counts for a repository once it holds this share of its bytes.
LANGUAGE_MIN_SHARE = 0.05
# Topics whose catalog alias would name an unrelated technology.
IGNORED_TOPICS = {"api", "free", "ios", "pydantic", "readme", "svg", "workflows"}
CATEGORY_ORDER = [
    "Programming languages",
    "Frontend",
    "Backend",
    "Databases",
    "AI and machine learning",
    "Cloud and DevOps",
    "Developer tools",
    "Embedded development",
]
CATEGORY_LABELS = {
    "Programming languages": "Languages",
    "AI and machine learning": "AI & Agents",
    "Cloud and DevOps": "Cloud & DevOps",
    "Embedded development": "Embedded",
}
LANG_COLORS = {
    "TypeScript": "3178C6",
    "JavaScript": "F7DF1E",
    "Python": "3776AB",
    "Go": "00ADD8",
    "Rust": "DEA584",
    "C++": "00599C",
    "PowerShell": "5391FE",
    "HTML": "E34F26",
}


def api_request(url, token, accept="application/vnd.github+json"):
    headers = {"Accept": accept, "User-Agent": "thanhnguyxnorg-sync-org"}
    if url.startswith(API):
        headers["X-GitHub-Api-Version"] = "2022-11-28"
        if token:
            headers["Authorization"] = f"Bearer {token}"
    return urllib.request.Request(url, headers=headers)


def api_get(url, token):
    with urllib.request.urlopen(api_request(url, token)) as res:
        data = json.load(res)
        links = res.headers.get("Link", "")
    nxt = None
    for part in links.split(","):
        if 'rel="next"' in part:
            nxt = part[part.index("<") + 1 : part.index(">")]
    return data, nxt


def api_get_optional(url, token):
    """GET a JSON resource; None when it does not exist or cannot be read."""
    try:
        return api_get(url, token)[0]
    except (urllib.error.URLError, ValueError) as err:
        if not (isinstance(err, urllib.error.HTTPError) and err.code == 404):
            print(f"::warning::could not read {url}: {err}", file=sys.stderr)
        return None


def fetch_repos(org, token):
    repos, url = [], f"{API}/orgs/{org}/repos?per_page=100&type=public"
    while url:
        data, url = api_get(url, token)
        repos.extend(data)
    return [r for r in repos if not r.get("archived", False)]


def fetch_languages(org, repos, token):
    out = {}
    for r in repos:
        data = api_get_optional(f"{API}/repos/{org}/{r['name']}/languages", token)
        if isinstance(data, dict):
            out[r["name"]] = data
    return out


def fetch_latest_releases(org, repos, token):
    releases = []
    for r in repos:
        if r["name"] in SKIP_NAMES:
            continue
        rel = api_get_optional(f"{API}/repos/{org}/{r['name']}/releases/latest", token)
        if isinstance(rel, dict) and rel.get("tag_name") and rel.get("published_at"):
            releases.append(
                {
                    "repo": r["name"],
                    "tag": rel["tag_name"],
                    "url": rel.get("html_url") or f"https://github.com/{org}/{r['name']}/releases",
                    "published_at": rel["published_at"],
                }
            )
    return releases


def fetch_catalog():
    try:
        with urllib.request.urlopen(api_request(CATALOG_URL, "")) as res:
            return json.load(res).get("icons") or []
    except (urllib.error.URLError, ValueError) as err:
        print(f"::warning::Tech Stack Studio catalog unavailable, keeping the old tech stack: {err}", file=sys.stderr)
        return []


def svg_is_valid(url):
    try:
        with urllib.request.urlopen(api_request(url, "")) as res:
            ET.fromstring(res.read())
        return True
    except (urllib.error.URLError, ET.ParseError, ValueError):
        return False


def resolve_icon_paths(stack, catalog, validator=svg_is_valid):
    """Use each animated logo, falling back to the static source when the animated SVG cannot render."""
    by_id = {icon["id"]: icon for icon in catalog}
    for icon_id in stack:
        icon = by_id[icon_id]
        if not validator(f"{STUDIO}/{icon['svg']}") and icon.get("sourceSvg"):
            print(f"::warning::animated logo for {icon_id} is not valid SVG; using the static logo", file=sys.stderr)
            icon["svg"] = icon["sourceSvg"]


def clean(text, limit=MAX_DESC):
    text = (text or "").replace("|", "/").replace("\r", " ").replace("\n", " ")
    text = " ".join(text.split())
    if len(text) > limit:
        text = text[:limit].rsplit(" ", 1)[0] + "..."
    return text


def html_escape(text):
    return (text or "").replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;")


def badge_text(text):
    return urllib.parse.quote(str(text).replace("-", "--").replace("_", "__"), safe="")


def ranked(repos):
    return sorted(repos, key=lambda r: (-r.get("stargazers_count", 0), r["name"].lower()))


def top6(repos):
    return [r for r in ranked(repos) if r["name"] not in SKIP_NAMES][:6]


def render_top6(repos, org="ThanhNguyxnOrg"):
    cards = []
    for r in top6(repos):
        name = r["name"]
        lang = r.get("language") or "Docs"
        color = LANG_COLORS.get(lang, "64748B")
        cards.append(
            '<td width="50%" valign="top">\n'
            f'<h4><a href="https://github.com/{org}/{name}">{html_escape(name)}</a></h4>\n'
            f"<sub>{html_escape(clean(r.get('description'), CARD_DESC))}</sub><br /><br />\n"
            f'<img src="https://img.shields.io/badge/{badge_text(lang)}-{color}?style=flat-square" alt="{html_escape(lang)}" />\n'
            f'<img src="https://img.shields.io/github/stars/{org}/{name}?style=flat-square&logo=github&label=stars&color=FBBF24" alt="{html_escape(name)} stars" />\n'
            f'<img src="https://img.shields.io/github/last-commit/{org}/{name}?style=flat-square&label=updated&color=22C55E" alt="{html_escape(name)} last commit" />\n'
            "</td>"
        )
    rows = ["<tr>\n" + "\n".join(cards[i : i + 2]) + "\n</tr>" for i in range(0, len(cards), 2)]
    return "<table>\n" + "\n".join(rows) + "\n</table>"


def render_full(repos):
    lines = ["| Project | Description | Stack | Topics |", "|---|---|---|---|"]
    for r in ranked(repos):
        topics = ", ".join((r.get("topics") or [])[:3]) or "-"
        lines.append(
            f"| [{r['name']}](https://github.com/ThanhNguyxnOrg/{r['name']})"
            f" | {clean(r.get('description'))} | {r.get('language') or '-'} | {topics} |"
        )
    return "\n".join(lines)


def count_langs_topics(repos):
    langs = Counter(r.get("language") or "Other" for r in repos)
    topics = Counter(t for r in repos for t in (r.get("topics") or []))
    return langs, topics


def render_stack(repos):
    langs, topics = count_langs_topics(repos)
    lang_line = " \u00b7 ".join(f"{lang}: {langs[lang]}" for lang in sorted(langs, key=lambda l: (-langs[l], l)))
    top_topics = ", ".join(t for t, _ in topics.most_common(5)) or "-"
    return (
        "## By the numbers (live)\n\n"
        f"- Repositories tracked: {len(repos)}\n"
        f"- {lang_line}\n"
        f"- Top topics: {top_topics}"
    )


def render_badges(repos, releases):
    langs, _ = count_langs_topics(repos)
    stars = sum(r.get("stargazers_count", 0) for r in repos)
    top_langs = [l for l in sorted(langs, key=lambda l: (-langs[l], l)) if l != "Other"][:4]
    badges = [
        ("Repositories", len(repos), "6366F1", "github"),
        ("Stars", stars, "F59E0B", "github"),
        ("Released projects", len(releases), "22C55E", "githubactions"),
        ("Top languages", " \u00b7 ".join(top_langs) or "-", "06B6D4", "codeforces"),
    ]
    imgs = [
        f'  <img src="https://img.shields.io/badge/{badge_text(label)}-{badge_text(value)}-{color}?style=for-the-badge&logo={logo}&logoColor=white&labelColor=0B1220" alt="{label}: {html_escape(str(value))}" />'
        for label, value, color, logo in badges
    ]
    return '<p align="center">\n' + "\n".join(imgs) + "\n</p>"


def normalize(text):
    return re.sub(r"[^a-z0-9+#]", "", (text or "").lower())


def build_catalog_index(catalog):
    index = {}
    for icon in catalog:
        keys = [icon["id"], icon.get("name", "")] + list(icon.get("aliases") or [])
        for key in keys:
            index.setdefault(normalize(key), icon)
    return index


def detect_stack(repos, languages, catalog):
    """Map catalog icon id -> sorted repository names using that technology."""
    index = build_catalog_index(catalog)
    found = {}
    for r in repos:
        name = r["name"]
        terms = set()
        langs = languages.get(name) or {}
        total = sum(langs.values())
        for lang, size in langs.items():
            if total and size / total >= LANGUAGE_MIN_SHARE:
                terms.add(lang)
        if not langs and r.get("language"):
            terms.add(r["language"])
        terms.update(t for t in (r.get("topics") or []) if t not in IGNORED_TOPICS)
        for term in terms:
            icon = index.get(normalize(term))
            if icon:
                found.setdefault(icon["id"], set()).add(name)
    return {k: sorted(v, key=str.lower) for k, v in found.items()}


def group_stack(stack, catalog):
    by_id = {icon["id"]: icon for icon in catalog}
    groups = {}
    for icon_id, repo_names in stack.items():
        icon = by_id[icon_id]
        groups.setdefault(icon.get("category") or "Developer tools", []).append((icon, repo_names))
    order = CATEGORY_ORDER + sorted(c for c in groups if c not in CATEGORY_ORDER)
    return [
        (cat, sorted(groups[cat], key=lambda item: (-len(item[1]), item[0]["name"].lower())))
        for cat in order
        if cat in groups
    ]


def render_techstack(stack, catalog, repo_count):
    lines = []
    for cat, items in group_stack(stack, catalog):
        icons = []
        for icon, repo_names in items:
            plural = "repo" if len(repo_names) == 1 else "repos"
            title = html_escape(f"{icon['name']} \u00b7 {len(repo_names)} {plural}")
            href = html_escape(icon.get("docsUrl") or STUDIO)
            icons.append(
                f'  <a href="{href}" title="{title}"><img src="{STUDIO}/{icon["svg"]}" width="{ICON_SIZE}" height="{ICON_SIZE}" alt="{html_escape(icon["name"])}" /></a>'
            )
        label = html_escape(CATEGORY_LABELS.get(cat, cat).upper())
        lines.append(f'<p align="center"><sub><b>{label}</b></sub></p>\n<p align="center">\n' + "&nbsp;\n".join(icons) + "\n</p>")
    total = len(stack)
    lines.append(
        f'<p align="center"><sub>{total} technologies detected across {repo_count} repositories \u00b7 '
        f'animated logos by <a href="https://github.com/ThanhNguyxnOrg/Techstack-Studio">Tech Stack Studio</a></sub></p>'
    )
    return "\n\n".join(lines)


def render_techstack_index(stack, catalog, org="ThanhNguyxnOrg"):
    lines = []
    for cat, items in group_stack(stack, catalog):
        lines += [f"### {CATEGORY_LABELS.get(cat, cat)}", "", "| | Technology | Repositories |", "|---|---|---|"]
        for icon, repo_names in items:
            repos_md = ", ".join(f"[{n}](https://github.com/{org}/{n})" for n in repo_names)
            lines.append(
                f'| <img src="{STUDIO}/{icon["svg"]}" width="28" height="28" alt="{html_escape(icon["name"])}" />'
                f" | {icon['name']} | {repos_md} |"
            )
        lines.append("")
    return "\n".join(lines).rstrip()


def render_releases(releases, org="ThanhNguyxnOrg"):
    latest = sorted(releases, key=lambda r: r["published_at"], reverse=True)[:RELEASE_LIMIT]
    if not latest:
        return "_No published releases yet._"
    lines = ["| Project | Latest release | Published |", "|---|---|---|"]
    for rel in latest:
        repo = rel["repo"]
        lines.append(
            f"| [{repo}](https://github.com/{org}/{repo})"
            f' | <a href="{rel["url"]}"><img src="https://img.shields.io/badge/{badge_text(rel["tag"])}-6366F1?style=flat-square&logo=github" alt="{html_escape(rel["tag"])}" /></a>'
            f" | {rel['published_at'][:10]} |"
        )
    return "\n".join(lines)


def replace_block(content, start, end, block):
    new_block = f"{start}\n{block}\n{end}"
    if start not in content or end not in content:
        return content
    old_start, old_end = content.index(start), content.index(end) + len(end)
    return content[:old_start] + new_block + content[old_end:]


def update_file(path, start, end, block):
    with open(path, encoding="utf-8") as f:
        content = f.read()
    new_content = replace_block(content, start, end, block)
    if new_content == content:
        return False
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(new_content)
    return True


def replace_count_badges(content, count):
    content = re.sub(r"badge/\d+-Repositories", f"badge/{count}-Repositories", content)
    return re.sub(r'alt="\d+ repositories"', f'alt="{count} repositories"', content)


def plan_updates(paths_blocks, count):
    """Return {path: new content} for every file whose content would change."""
    changes = {}
    for path, blocks in paths_blocks.items():
        with open(path, encoding="utf-8") as f:
            old = f.read()
        new = old
        for start, end, block in blocks:
            new = replace_block(new, start, end, block)
        new = replace_count_badges(new, count)
        if new != old:
            changes[path] = new
    return changes


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--org", default="ThanhNguyxnOrg")
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()

    token = os.environ.get("GITHUB_TOKEN", "")
    repos = fetch_repos(args.org, token)
    releases = fetch_latest_releases(args.org, repos, token)
    catalog = fetch_catalog()

    readme = [
        (TOP6_START, TOP6_END, render_top6(repos, args.org)),
        (BADGES_START, BADGES_END, render_badges(repos, releases)),
        (RELEASES_START, RELEASES_END, render_releases(releases, args.org)),
    ]
    stack_doc = [(STACK_START, STACK_END, render_stack(repos))]
    if catalog:
        stack = detect_stack(repos, fetch_languages(args.org, repos, token), catalog)
        resolve_icon_paths(stack, catalog)
        readme.append((TECH_START, TECH_END, render_techstack(stack, catalog, len(repos))))
        stack_doc.append((TECH_INDEX_START, TECH_INDEX_END, render_techstack_index(stack, catalog, args.org)))

    changes = plan_updates(
        {
            "profile/README.md": readme,
            "docs/projects.md": [(FULL_START, FULL_END, render_full(repos))],
            "docs/stack.md": stack_doc,
        },
        len(repos),
    )

    if args.check:
        print("would update: " + (", ".join(sorted(changes)) or "nothing"))
        return 1 if changes else 0

    for path, content in changes.items():
        with open(path, "w", encoding="utf-8", newline="") as f:
            f.write(content)
    print("updated: " + (", ".join(sorted(changes)) or "nothing"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
