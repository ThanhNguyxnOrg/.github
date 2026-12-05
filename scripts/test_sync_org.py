"""Regression tests for the organization showcase sync script."""
from __future__ import annotations

import importlib.util
import tempfile
import unittest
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

    def test_render_techstack_groups_by_category_with_animated_logos(self) -> None:
        stack = {"react": ["a", "b"], "typescript": ["a"]}
        rendered = sync_org.render_techstack(stack, self.CATALOG, 2)
        self.assertLess(rendered.index("LANGUAGES"), rendered.index("FRONTEND"))
        self.assertIn(f"{sync_org.STUDIO}/icons/animated/react.svg", rendered)
        self.assertIn('title="React \u00b7 2 repos"', rendered)

    def test_invalid_animated_logo_falls_back_to_static_source(self) -> None:
        catalog = [dict(icon, sourceSvg=icon["svg"].replace("animated", "source")) for icon in self.CATALOG]
        sync_org.resolve_icon_paths({"react": ["a"], "go": ["b"]}, catalog, validator=lambda url: "react" not in url)
        by_id = {icon["id"]: icon for icon in catalog}
        self.assertEqual(by_id["react"]["svg"], "icons/source/react.svg")
        self.assertEqual(by_id["go"]["svg"], "icons/animated/go.svg")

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
