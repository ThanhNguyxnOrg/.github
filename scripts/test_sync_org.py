"""Regression tests for the organization showcase sync script."""
from __future__ import annotations

import importlib.util
import io
import tempfile
import json
import unittest
import xml.etree.ElementTree as ET
import urllib.error
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "sync-org.py"
SPEC = importlib.util.spec_from_file_location("sync_org", SCRIPT)
assert SPEC and SPEC.loader
sync_org = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(sync_org)


class SyncOrgTests(unittest.TestCase):
    def test_fetch_repos_excludes_archived_repositories(self) -> None:
        payload = [
            {"name": "active", "archived": False},
            {"name": "archived", "archived": True},
            {"name": "legacy-default", "archived": False},
        ]
        with patch.object(sync_org, "api_get", return_value=(payload, None)):
            repos = sync_org.fetch_repos("ThanhNguyxnOrg", "token")
        self.assertEqual([repo["name"] for repo in repos], ["active", "legacy-default"])

    def test_studio_assets_resolve_to_the_techstack_repository(self) -> None:
        self.assertEqual(
            sync_org.CATALOG_URL,
            f"{sync_org.STUDIO_REPO_RAW}/catalog.json",
        )
        self.assertEqual(
            sync_org.studio_asset_url("icons/animated/react.svg"),
            f"{sync_org.STUDIO_REPO_RAW}/icons/animated/react.svg",
        )

    def test_fetch_bytes_retries_transient_http_errors(self) -> None:
        unavailable = urllib.error.HTTPError("url", 503, "Service Unavailable", {}, None)
        response = io.BytesIO(b"<svg/>")
        with patch.object(
            sync_org.urllib.request,
            "urlopen",
            side_effect=[unavailable, response],
        ) as urlopen, patch.object(sync_org.time, "sleep") as sleep:
            self.assertEqual(sync_org.fetch_bytes("https://example.test/icon.svg"), b"<svg/>")
        self.assertEqual(urlopen.call_count, 2)
        sleep.assert_called_once_with(1)

    def test_fetch_bytes_does_not_retry_not_found(self) -> None:
        missing = urllib.error.HTTPError("url", 404, "Not Found", {}, None)
        with patch.object(sync_org.urllib.request, "urlopen", side_effect=missing) as urlopen, patch.object(
            sync_org.time, "sleep"
        ) as sleep:
            with self.assertRaises(urllib.error.HTTPError):
                sync_org.fetch_bytes("https://example.test/icon.svg")
        self.assertEqual(urlopen.call_count, 1)
        sleep.assert_not_called()

    def test_clean_protects_markdown_table_cells(self) -> None:
        self.assertEqual(sync_org.clean("alpha | beta\nline two"), "alpha / beta line two")

    def test_top_six_excludes_the_meta_repository(self) -> None:
        repos = [
            {"name": ".github", "stargazers_count": 999},
            {"name": "project-a", "stargazers_count": 10},
            {"name": "project-b", "stargazers_count": 2},
        ]
        rendered = sync_org.render_top6(repos)
        self.assertIn("project-a", rendered)
        self.assertNotIn(".github", rendered)

    def test_marker_update_is_idempotent(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "README.md"
            path.write_text("before\n<!-- START -->\nold\n<!-- END -->\nafter\n", encoding="utf-8")
            self.assertTrue(sync_org.update_file(str(path), "<!-- START -->", "<!-- END -->", "new"))
            self.assertFalse(sync_org.update_file(str(path), "<!-- START -->", "<!-- END -->", "new"))
            content = path.read_text(encoding="utf-8")
            self.assertEqual(content, "before\n<!-- START -->\nnew\n<!-- END -->\nafter\n")

    CATALOG = [
        {"id": "typescript", "name": "TypeScript", "category": "Programming languages", "aliases": ["ts"], "svg": "icons/animated/typescript.svg"},
        {"id": "go", "name": "Go", "category": "Programming languages", "aliases": ["golang"], "svg": "icons/animated/go.svg"},
        {"id": "css3", "name": "CSS", "category": "Programming languages", "aliases": ["css"], "svg": "icons/animated/css3.svg"},
        {"id": "react", "name": "React", "category": "Frontend", "aliases": [], "svg": "icons/animated/react.svg"},
        {"id": "fastapi", "name": "FastAPI", "category": "Backend", "aliases": ["pydantic"], "svg": "icons/animated/fastapi.svg"},
        {"id": "threedotjs", "name": "Three.js", "category": "Frontend", "aliases": [], "svg": "icons/animated/threedotjs.svg"},
    ]

    def test_detect_stack_matches_languages_and_topics(self) -> None:
        repos = [
            {"name": "web", "topics": ["react", "threejs", "pydantic"]},
            {"name": "relay", "topics": ["golang"]},
        ]
        languages = {"web": {"TypeScript": 900, "CSS": 10}, "relay": {"Go": 100}}
        stack = sync_org.detect_stack(repos, languages, self.CATALOG)
        self.assertEqual(stack["typescript"], ["web"])
        self.assertEqual(stack["go"], ["relay"])
        self.assertEqual(stack["react"], ["web"])
        self.assertEqual(stack["threedotjs"], ["web"])
        self.assertNotIn("css3", stack)
        self.assertNotIn("fastapi", stack)

    def test_invalid_animated_logo_falls_back_to_static_source(self) -> None:
        catalog = [dict(icon, sourceSvg=icon["svg"].replace("animated", "source")) for icon in self.CATALOG]
        good = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#61DAFB" d="M0 0h1"/></svg>'
        fetch = lambda url: '<svg a="1" a="2"></svg>' if url.endswith("animated/react.svg") else good
        svgs = sync_org.load_icon_svgs({"react": ["a"], "go": ["b"]}, catalog, fetch=fetch)
        by_id = {icon["id"]: icon for icon in catalog}
        self.assertEqual(by_id["react"]["svg"], "icons/source/react.svg")
        self.assertEqual(by_id["go"]["svg"], "icons/animated/go.svg")
        self.assertEqual(svgs["react"], good)

    def test_missing_animated_logo_falls_back_to_static_source(self) -> None:
        icon = dict(self.CATALOG[0], sourceSvg="icons/source/typescript.svg")
        missing = urllib.error.HTTPError("url", 404, "Not Found", {}, None)
        good = '<svg xmlns="http://www.w3.org/2000/svg"><path fill="#3178C6"/></svg>'
        requested = []

        def fetch(url: str) -> str:
            requested.append(url)
            if url.endswith("/icons/animated/typescript.svg"):
                raise missing
            return good

        svgs = sync_org.load_icon_svgs({"typescript": ["web"]}, [icon], fetch=fetch)
        self.assertEqual(svgs["typescript"], good)
        self.assertEqual(icon["svg"], "icons/source/typescript.svg")
        self.assertEqual(
            requested,
            [
                sync_org.studio_asset_url("icons/animated/typescript.svg"),
                sync_org.studio_asset_url("icons/source/typescript.svg"),
            ],
        )

    def test_icon_tone_flags_logos_unreadable_on_a_theme(self) -> None:
        self.assertEqual(sync_org.icon_tone('<path fill="#000000"/><path style="fill:#111"/>'), "dark")
        self.assertEqual(sync_org.icon_tone('<path fill="#FFFFFF"/>'), "light")
        self.assertIsNone(sync_org.icon_tone('<path fill="#3178C6"/><path fill="#FFFFFF"/>'))
        self.assertEqual(sync_org.icon_tone('<path fill="#008080"/>'), "dim")

    def test_techstack_svg_inlines_logos_and_inverts_dark_ones(self) -> None:
        svgs = {
            "react": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#61DAFB" d="M0 0h1"/></svg>',
            "go": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#000000" d="M0 0h1"/></svg>',
        }
        stack = {"react": ["a"], "go": ["a", "b"]}
        dark = sync_org.render_techstack_svg(stack, self.CATALOG, svgs, "dark", 2)
        light = sync_org.render_techstack_svg(stack, self.CATALOG, svgs, "light", 2)
        ET.fromstring(dark)
        self.assertEqual(dark.count("filter:invert(1)"), 1)
        self.assertEqual(light.count("filter:invert(1)"), 1)
        self.assertIn(sync_org.THEMES["light"]["label"], light)
        themed = sync_org.render_techstack_svg(stack, self.CATALOG, svgs, "dark", 2, tones={"react": "dark", "go": None})
        self.assertEqual(themed.count("filter:invert(1)"), 1)
        self.assertGreater(themed.index("filter:invert(1)"), themed.index("<title>React"))
        self.assertIn("<title>Go \u00b7 2 repos</title>", dark)
        self.assertLess(dark.index("LANGUAGES"), dark.index("FRONTEND"))

    def test_techstack_json_lists_groups_with_absolute_logo_urls(self) -> None:
        data = json.loads(sync_org.render_techstack_json({"react": ["a"], "go": ["a", "b"]}, self.CATALOG))
        self.assertEqual([g["category"] for g in data["groups"]], ["Languages", "Frontend"])
        self.assertEqual(data["groups"][0]["items"][0]["svg"], f"{sync_org.STUDIO}/icons/animated/go.svg")
        self.assertEqual(data["groups"][0]["items"][0]["repos"], ["a", "b"])
        self.assertIsNone(data["groups"][0]["items"][0]["filter"])
        dimmed = json.loads(sync_org.render_techstack_json({"go": ["a"]}, self.CATALOG, tones={"go": "dim"}))
        self.assertEqual(dimmed["groups"][0]["items"][0]["filter"], sync_org.TONE_FILTERS["dim"])

    def test_render_techstack_uses_themed_picture(self) -> None:
        rendered = sync_org.render_techstack({"react": ["a"]}, self.CATALOG)
        self.assertIn('media="(prefers-color-scheme: dark)"', rendered)
        self.assertIn("profile/assets/techstack-light.svg?sanitize=true", rendered)
        self.assertIn('alt="Tech stack: React"', rendered)

    def test_api_get_optional_only_swallows_missing_resources(self) -> None:
        def fail(code):
            return urllib.error.HTTPError("u", code, "err", {}, None)

        with patch.object(sync_org, "api_get", side_effect=fail(404)):
            self.assertIsNone(sync_org.api_get_optional("u", "t"))
        with patch.object(sync_org, "api_get", side_effect=fail(403)):
            with self.assertRaises(urllib.error.HTTPError):
                sync_org.api_get_optional("u", "t")

    def test_releases_are_newest_first_and_limited(self) -> None:
        releases = [
            {"repo": f"r{i}", "tag": f"v1.{i}.0", "url": "u", "published_at": f"2026-01-{i + 10:02d}T00:00:00Z"}
            for i in range(8)
        ]
        rendered = sync_org.render_releases(releases)
        self.assertEqual(rendered.count("| [r"), sync_org.RELEASE_LIMIT)
        self.assertLess(rendered.index("[r7]"), rendered.index("[r6]"))
        self.assertNotIn("[r0]", rendered)

    def test_plan_updates_keeps_text_outside_markers(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "README.md"
            path.write_text('a\n<!-- S -->\nold\n<!-- E -->\n<img src="badge/3-Repositories" alt="3 repositories" />\n', encoding="utf-8")
            changes = sync_org.plan_updates({str(path): [("<!-- S -->", "<!-- E -->", "new")]}, 5)
            self.assertEqual(
                changes[str(path)],
                'a\n<!-- S -->\nnew\n<!-- E -->\n<img src="badge/5-Repositories" alt="5 repositories" />\n',
            )

if __name__ == "__main__":
    unittest.main()
