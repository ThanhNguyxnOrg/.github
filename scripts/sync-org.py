"""Sync the organization profile and docs from live GitHub data.

Every generated section lives between HTML comment markers, so hand-written
content around them is never touched:

- profile/README.md: org badges, animated tech stack, showcase cards, latest releases
- profile/assets/techstack-{dark,light}.svg: themed tech stack banners with the logos inlined
- profile/assets/techstack.json: the same stack as data for the org website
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
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from collections import Counter

API = "https://api.github.com"
STUDIO = "https://thanhnguyxnorg.github.io/Techstack-Studio"
STUDIO_REPO_RAW = "https://raw.githubusercontent.com/ThanhNguyxnOrg/Techstack-Studio/main/public"
CATALOG_URL = f"{STUDIO_REPO_RAW}/catalog.json"
FETCH_TIMEOUT = 20
FETCH_ATTEMPTS = 3
FETCH_RETRYABLE_HTTP_CODES = {429, 500, 502, 503, 504}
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
ASSET_DIR = "profile/assets"
THEMES = {
    "dark": {"tile": "#161B22", "stroke": "#30363D", "label": "#8B949E"},
    # Tech Stack Studio logos are tuned for dark surfaces, so light pages keep dark tiles.
    "light": {"tile": "#1F2328", "stroke": "#D0D7DE", "label": "#57606A"},
}
FONT = "-apple-system,BlinkMacSystemFont,Segoe UI,Helvetica,Arial,sans-serif"
PER_ROW = 12
TILE = 60
TILE_GAP = 8
ICON_INSET = 7
PAD = 16
LABEL_HEIGHT = 24
SECTION_GAP = 10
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
    """GET a JSON resource; None only when it does not exist.

    Any other failure (rate limit, outage) aborts the run, so partial data never
    overwrites the last good sync.
    """
    try:
        return api_get(url, token)[0]
    except urllib.error.HTTPError as err:
        if err.code == 404:
            return None
        raise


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


def fetch_bytes(url):
    """Fetch a Tech Stack Studio asset with bounded retries for transient failures."""
    for attempt in range(FETCH_ATTEMPTS):
        try:
            with urllib.request.urlopen(api_request(url, ""), timeout=FETCH_TIMEOUT) as res:
                return res.read()
        except urllib.error.HTTPError as err:
            if err.code not in FETCH_RETRYABLE_HTTP_CODES or attempt + 1 == FETCH_ATTEMPTS:
                raise
            reason = f"HTTP {err.code}"
        except urllib.error.URLError as err:
            if attempt + 1 == FETCH_ATTEMPTS:
                raise
            reason = str(err.reason)

        delay = 2 ** attempt
        print(
            f"::warning::Tech Stack Studio request failed ({reason}); retrying in {delay}s",
            file=sys.stderr,
        )
        time.sleep(delay)

    raise RuntimeError("unreachable")


def studio_asset_url(path):
    """Resolve a catalog asset against the source files in Tech Stack Studio's public directory."""
    path = urllib.parse.quote(path.lstrip("/"), safe="/")
    return f"{STUDIO_REPO_RAW}/{path}"


def fetch_catalog():
    try:
        data = json.loads(fetch_bytes(CATALOG_URL).decode("utf-8"))
        return data.get("icons") or []
    except (urllib.error.URLError, ValueError) as err:
        print(f"::warning::Tech Stack Studio catalog unavailable, keeping the old tech stack: {err}", file=sys.stderr)
        return []


def fetch_svg(url):
    return fetch_bytes(url).decode("utf-8")


def load_icon_svgs(stack, catalog, fetch=fetch_svg):
    """Return id -> SVG markup, falling back to the static Tech Stack Studio logo when needed."""
    by_id = {icon["id"]: icon for icon in catalog}
    svgs = {}
    for icon_id in sorted(stack):
        icon = by_id[icon_id]
        source_svg = icon.get("sourceSvg")
        animated_url = studio_asset_url(icon["svg"])
        try:
            markup = fetch(animated_url)
        except urllib.error.HTTPError as err:
            if err.code != 404 or not source_svg:
                raise
            print(
                f"::warning::animated logo for {icon_id} is missing; using the static logo",
                file=sys.stderr,
            )
            icon["svg"] = source_svg
            markup = fetch(studio_asset_url(source_svg))

        try:
            ET.fromstring(markup)
        except ET.ParseError:
            if not source_svg or icon["svg"] == source_svg:
                continue
            print(f"::warning::animated logo for {icon_id} is not valid SVG; using the static logo", file=sys.stderr)
            icon["svg"] = source_svg
            markup = fetch(studio_asset_url(source_svg))
        svgs[icon_id] = markup
    return svgs


def load_icon_tones(stack, catalog, fetch=fetch_svg):
    """Return id -> tone of the static logo, whose flat brand colors show how it reads on a theme."""
    by_id = {icon["id"]: icon for icon in catalog}
    return {
        icon_id: icon_tone(fetch(studio_asset_url(by_id[icon_id]["sourceSvg"])))
        for icon_id in sorted(stack)
        if by_id[icon_id].get("sourceSvg")
    }


def luminance(hex_color):
    hex_color = hex_color.lstrip("#")
    if len(hex_color) == 3:
        hex_color = "".join(c * 2 for c in hex_color)
    r, g, b = (int(hex_color[i : i + 2], 16) / 255 for i in (0, 2, 4))
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def relative_luminance(hex_color):
    hex_color = hex_color.lstrip("#")
    if len(hex_color) == 3:
        hex_color = "".join(c * 2 for c in hex_color)
    channels = [int(hex_color[i : i + 2], 16) / 255 for i in (0, 2, 4)]
    r, g, b = (c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4 for c in channels)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


TONE_FILTERS = {
    "dark": "invert(1) hue-rotate(180deg)",
    "dim": "brightness(1.8) saturate(1.2)",
}


def icon_tone(markup):
    """'dark' or 'light' when every painted color of a logo sits at one end of the luminance range."""
    colors = re.findall(r'(?:fill|stroke)(?:="|:)\s*(#[0-9a-fA-F]{6}|#[0-9a-fA-F]{3})\b', markup)
    lums = [luminance(c) for c in colors]
    if not lums:
        return "dark"
    if max(lums) < 0.22:
        return "dark"
    # Below ~4:1 contrast against the dark tiles (WCAG relative luminance).
    if max(relative_luminance(c) for c in colors) < 0.19:
        return "dim"
    if min(lums) > 0.85:
        return "light"
    return None


def nest_svg(markup, x, y, size):
    markup = re.sub(r"^\s*(<\?xml[^>]*\?>\s*)?", "", markup)
    return re.sub(r"^<svg\b", f'<svg x="{x}" y="{y}" width="{size}" height="{size}"', markup, count=1)


def render_techstack_svg(stack, catalog, svgs, theme, repo_count, tones=None):
    colors = THEMES[theme]
    width = PER_ROW * TILE + (PER_ROW - 1) * TILE_GAP + 2 * PAD
    parts, y = [], PAD
    for cat, items in group_stack(stack, catalog):
        items = [item for item in items if item[0]["id"] in svgs]
        if not items:
            continue
        label = html_escape(CATEGORY_LABELS.get(cat, cat).upper())
        parts.append(
            f'<text x="{width / 2:g}" y="{y + 12}" text-anchor="middle" font-family="{FONT}" font-size="11" '
            f'font-weight="700" letter-spacing="1.6" fill="{colors["label"]}">{label}</text>'
        )
        y += LABEL_HEIGHT
        for row_start in range(0, len(items), PER_ROW):
            row = items[row_start : row_start + PER_ROW]
            row_width = len(row) * TILE + (len(row) - 1) * TILE_GAP
            x = (width - row_width) / 2
            for icon, repo_names in row:
                plural = "repo" if len(repo_names) == 1 else "repos"
                inner = nest_svg(svgs[icon["id"]], f"{x + ICON_INSET:g}", f"{y + ICON_INSET:g}", TILE - 2 * ICON_INSET)
                tone = tones.get(icon["id"]) if tones is not None else icon_tone(svgs[icon["id"]])
                if tone in TONE_FILTERS:
                    inner = f'<g style="filter:{TONE_FILTERS[tone]}">{inner}</g>'
                parts.append(
                    f'<g><title>{html_escape(icon["name"])} \u00b7 {len(repo_names)} {plural}</title>'
                    f'<rect x="{x:g}" y="{y}" width="{TILE}" height="{TILE}" rx="14" fill="{colors["tile"]}" '
                    f'stroke="{colors["stroke"]}"/>{inner}</g>'
                )
                x += TILE + TILE_GAP
            y += TILE + TILE_GAP
        y += SECTION_GAP
    parts.append(
        f'<text x="{width / 2:g}" y="{y + 6}" text-anchor="middle" font-family="{FONT}" font-size="11" '
        f'fill="{colors["label"]}">{len(svgs)} technologies across {repo_count} repositories \u00b7 '
        "animated logos by Tech Stack Studio</text>"
    )
    height = y + 6 + PAD
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" viewBox="0 0 {width} {height}" '
        f'role="img" aria-label="Tech stack">\n' + "\n".join(parts) + "\n</svg>\n"
    )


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
            f"<p>{html_escape(clean(r.get('description'), CARD_DESC))}</p>\n"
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


def render_techstack_json(stack, catalog, org="ThanhNguyxnOrg", tones=None):
    """Machine-readable stack for other org surfaces (the org website bakes it)."""
    groups = [
        {
            "category": CATEGORY_LABELS.get(cat, cat),
            "items": [
                {
                    "id": icon["id"],
                    "name": icon["name"],
                    "svg": f"{STUDIO}/{icon['svg']}",
                    "docsUrl": icon.get("docsUrl") or STUDIO,
                    "repos": repo_names,
                    "filter": TONE_FILTERS.get((tones or {}).get(icon["id"])),
                }
                for icon, repo_names in items
            ],
        }
        for cat, items in group_stack(stack, catalog)
    ]
    return json.dumps({"org": org, "source": STUDIO, "groups": groups}, indent=2) + "\n"


def techstack_asset_url(org, theme):
    return f"https://raw.githubusercontent.com/{org}/.github/main/{ASSET_DIR}/techstack-{theme}.svg?sanitize=true"


def render_techstack(stack, catalog, org="ThanhNguyxnOrg"):
    names = ", ".join(icon["name"] for _, items in group_stack(stack, catalog) for icon, _ in items)
    return (
        '<p align="center">\n'
        f'  <a href="https://github.com/{org}/.github/blob/main/docs/stack.md">\n'
        "    <picture>\n"
        f'      <source media="(prefers-color-scheme: dark)" srcset="{techstack_asset_url(org, "dark")}" />\n'
        f'      <source media="(prefers-color-scheme: light)" srcset="{techstack_asset_url(org, "light")}" />\n'
        f'      <img src="{techstack_asset_url(org, "dark")}" alt="Tech stack: {html_escape(names)}" />\n'
        "    </picture>\n"
        "  </a>\n"
        "</p>"
    )


def render_techstack_index(stack, catalog, org="ThanhNguyxnOrg"):
    lines = []
    for cat, items in group_stack(stack, catalog):
        lines += [f"### {CATEGORY_LABELS.get(cat, cat)}", "", "| | Technology | Repositories |", "|---|---|---|"]
        for icon, repo_names in items:
            repos_md = ", ".join(f"[{n}](https://github.com/{org}/{n})" for n in repo_names)
            lines.append(
                f'| <img src="{STUDIO}/{icon["svg"]}" width="40" height="40" alt="{html_escape(icon["name"])}" />'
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
    assets = {}
    if catalog:
        stack = detect_stack(repos, fetch_languages(args.org, repos, token), catalog)
        svgs = load_icon_svgs(stack, catalog)
        tones = load_icon_tones(stack, catalog)
        for theme in THEMES:
            assets[f"{ASSET_DIR}/techstack-{theme}.svg"] = render_techstack_svg(
                stack, catalog, svgs, theme, len(repos), tones
            )
        assets[f"{ASSET_DIR}/techstack.json"] = render_techstack_json(stack, catalog, args.org, tones)
        readme.append((TECH_START, TECH_END, render_techstack(stack, catalog, args.org)))
        stack_doc.append((TECH_INDEX_START, TECH_INDEX_END, render_techstack_index(stack, catalog, args.org)))

    changes = plan_updates(
        {
            "profile/README.md": readme,
            "docs/projects.md": [(FULL_START, FULL_END, render_full(repos))],
            "docs/stack.md": stack_doc,
        },
        len(repos),
    )

    for path, content in assets.items():
        if not os.path.exists(path) or open(path, encoding="utf-8").read() != content:
            changes[path] = content

    if args.check:
        print("would update: " + (", ".join(sorted(changes)) or "nothing"))
        return 1 if changes else 0

    for path, content in changes.items():
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8", newline="") as f:
            f.write(content)
    print("updated: " + (", ".join(sorted(changes)) or "nothing"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
