"""Bounded, offline contracts for the public Pages artifact and workflow."""

from html.parser import HTMLParser
import json
from pathlib import Path
import re
import runpy
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
BUILDER = ROOT / "scripts/build-public-site.py"
WORKFLOW = ROOT / ".github/workflows/pages.yml"
REPO_BLOB_RE = re.compile(
    r"^https://github\.com/Spartina-Technology/agent-continue/"
    r"(?:blob/main/[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*|issues/new/choose)$"
)
PUBLIC_LINKS = {
    "https://github.com/Spartina-Technology/agent-continue",
    "https://github.com/Spartina-Technology/agent-continue/issues",
    "https://github.com/Spartina-Technology/agent-continue/releases/latest",
    "https://github.com/Spartina-Technology/agent-continue/blob/main/bridge/README.md#workspace-read-check",
    "https://1235357.github.io/figures/agent-continue-architecture.html",
    "https://1235357.github.io/figures/agent-continue-architecture.excalidraw",
    "https://1235357.github.io/figures/agent-continue-architecture.drawio",
    "https://1235357.github.io/figures/agent-continue-architecture.svg",
    "https://1235357.github.io/",
    "https://1235357.github.io/#universe",
    "https://1235357.github.io/projects/agent-continue.html",
    "https://1235357.github.io/agent-delivery-handbook/notes/",
    "https://1235357.github.io/agent-delivery-handbook/notes/blog-ac-03-l1-l6-recovery.html",
    "mailto:zhentongye2028@u.northwestern.edu",
    "https://www.linkedin.com/in/tony-zhentong-ye/",
}


class Page(HTMLParser):
    def __init__(self, source):
        super().__init__(convert_charrefs=True)
        self.elements = []
        self.ids = set()
        self.policy = []
        self.policy_tag = None
        self.policy_depth = 0
        self.feed(source)
        self.close()

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        self.elements.append((tag, attrs))
        if "id" in attrs:
            self.ids.add(attrs["id"])
        if attrs.get("id") == "privacy-content":
            self.policy_tag = tag
            self.policy_depth = 1
        elif self.policy_depth > 0 and tag == self.policy_tag:
            self.policy_depth += 1

    def handle_endtag(self, tag):
        if self.policy_depth > 0 and tag == self.policy_tag:
            self.policy_depth -= 1

    def handle_data(self, data):
        if self.policy_depth > 0:
            self.policy.append(data)


class PublicSiteTests(unittest.TestCase):
    def setUp(self):
        self.assertTrue(BUILDER.is_file(), "The public site generator is missing")
        self.builder = runpy.run_path(str(BUILDER))
        self.version = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))["version"]
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.output = Path(self.temp.name) / "site"
        self.builder["build_site"](self.output)
        self.pages = {
            name: (self.output / name).read_text(encoding="utf-8")
            for name in ("index.html", "privacy.html")
        }

    def test_privacy_renders_structured_html_leading_with_plain_english_guarantees(self):
        canonical = (ROOT / "PRIVACY.md").read_text(encoding="utf-8")
        source = self.pages["privacy.html"]
        page = Page(source)
        tags = {tag for tag, _ in page.elements}
        policy_text = "".join(page.policy)

        # Structured HTML typography instead of a raw monospace Markdown dump.
        self.assertNotIn("<pre", source)
        self.assertNotIn("white-space: pre-wrap", source)
        self.assertTrue({"h1", "h2", "p", "ul", "ol", "li", "table", "code", "strong", "details", "summary"} <= tags)
        self.assertNotIn("# Privacy and Data Handling", policy_text)
        self.assertNotIn("`", policy_text)
        self.assertNotIn("#fbf8ef", source)
        self.assertNotIn("#fbf8ef", self.pages["index.html"])

        # Above-the-fold plain-English guarantees and overview lead before collapsed release notes.
        for guarantee in (
            "Core privacy guarantees",
            "Local storage",
            "No automatic reports to the developer",
            "You choose where to send",
            "Optional permissions",
            "temporary pairing code and a local connection token",
            "Windows runtime key in a protected file",
            "keeping the PC awake",
        ):
            self.assertIn(guarantee, source)

        guarantees_pos = source.index("Core privacy guarantees")
        overview_pos = source.index("Agent Continue processes scheduler configuration and imported documents locally")
        dev_support_pos = source.index('id="developer-and-support"')
        details_pos = source.index('<details class="release-notes"')
        self.assertLess(guarantees_pos, overview_pos)
        self.assertLess(overview_pos, dev_support_pos)
        self.assertLess(dev_support_pos, details_pos)
        self.assertIn("<summary>Release-specific privacy notes</summary>", source)

        # Collapsed by default: no "open" attribute on the release-notes <details> element.
        details_elems = [attrs for tag, attrs in page.elements
                         if tag == "details" and attrs.get("class") == "release-notes"]
        self.assertEqual(len(details_elems), 1)
        self.assertNotIn("open", details_elems[0])

        # Every canonical section heading and key compliance detail is preserved (zero loss).
        expected_headings = re.findall(r"^## (.+)$", canonical, re.M)
        self.assertGreaterEqual(len(expected_headings), 10)
        for heading in expected_headings:
            self.assertIn(heading, policy_text)
        for compliance_phrase in (
            "Schema 8 fixed-field snapshots",
            "home/.claude-server-commander/claude_tool_call.log",
            "home/.claude-server-commander/tool-history.jsonl",
            "GitHub issues and their attachments are public.",
            "bootVerifyOnly",
            "DPAPI at-rest protection",
            "v2.2.1 scheduler",
        ):
            self.assertIn(compliance_phrase, policy_text)

    def test_policy_markup_is_text_not_executable_html(self):
        policy = ('\n# Synthetic policy\n<script src="https://invalid.example/x.js">'
                  'alert(1)</script>\n</div><img src=x onerror="alert(2)">'
                  '\n[bad](javascript:alert(3)) [phish](https://evil.example/steal)'
                  '\n& < > " \' \u4e2d\u6587\n<!-- comment -->\nEND\n')
        source = self.builder["render_privacy"](policy)
        page = Page(source)
        rendered_text = "".join(page.policy)
        self.assertFalse({"script", "img", "iframe"} & {tag for tag, _ in page.elements})
        for _, attrs in page.elements:
            self.assertFalse(any(key.startswith("on") for key in attrs))
            href = attrs.get("href", "")
            self.assertFalse(href.startswith("javascript:"))
            self.assertNotIn("evil.example", href)
        for token in (
            "Synthetic policy",
            '<script src="https://invalid.example/x.js">alert(1)</script>',
            '<img src=x onerror="alert(2)">',
            '& < > " \' 中文',
            "<!-- comment -->",
            "END",
        ):
            self.assertIn(token, rendered_text)

    def test_homepage_and_privacy_share_canonical_version_identity_and_portfolio_links(self):
        pkg_version = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
        self.assertEqual(self.version, pkg_version)
        self.assertEqual(self.builder["load_release_version"](ROOT), self.version)

        source = self.pages["index.html"]
        privacy_source = self.pages["privacy.html"]
        links = {attrs.get("href") for tag, attrs in Page(source).elements if tag == "a"}
        self.assertTrue(PUBLIC_LINKS <= links)
        self.assertIn("privacy.html", links)
        self.assertIn("Agent Continue", source)
        self.assertIn("Zhentong Ye", source)
        self.assertIn(f"Open source · v{self.version}", source)
        self.assertIn("Privacy and data", privacy_source)
        self.assertIn(f"Applies to Agent Continue v{self.version}", privacy_source)
        self.assertIn("L1–L6", source)
        routes = source.split('<ol class="route-picks"', 1)[1].split("</ol>", 1)[0]
        for target, label in (("ac-sub-title", "Browser only"), ("ac-arch-title", "Windows Bridge"),
                              ("ac-steps-title", "Match the marker")):
            self.assertIn(f'href="#{target}"', routes)
            self.assertIn(label, routes)
        self.assertEqual(routes.count('<svg '), 3)
        self.assertIn("18 core tools", source)
        self.assertIn("8 optional desktop tools", source)
        privacy_links = {attrs.get("href") for tag, attrs in
                         Page(privacy_source).elements if tag == "a"}
        self.assertIn("index.html", privacy_links)
        self.assertIn("https://github.com/Spartina-Technology/agent-continue/blob/main/PRIVACY.md",
                      privacy_links)
        for nav_link in (
            "https://1235357.github.io/projects/agent-continue.html",
            "https://1235357.github.io/agent-delivery-handbook/notes/",
            "https://1235357.github.io/agent-delivery-handbook/notes/blog-ac-03-l1-l6-recovery.html",
            "https://1235357.github.io/#universe",
            "https://1235357.github.io/",
        ):
            self.assertIn(nav_link, privacy_links)
        self.assertIn('<meta name="theme-color" content="#fbfaf8">', source)
        self.assertIn('<meta name="theme-color" content="#fbfaf8">', privacy_source)
        for html in (source, privacy_source):
            self.assertIn('class="brand" href="https://github.com/Spartina-Technology/agent-continue">Spartina Technology</a>', html)
            self.assertIn("Zhentong Ye’s portfolio", html)
            self.assertIn("Project map", html)
            self.assertNotIn("3D Universe", html)
        self.assertIn("ChatGPT (including OpenAI Your Dot)", source)
        self.assertIn('href="index.html" aria-current="page"', source)
        self.assertIn('href="privacy.html" aria-current="page"', privacy_source)
        for legacy in ("#ff6b35", "#c5e803", "#ffd500", "#fbf8ef", "blog.html", "agent-continue-blog.html"):
            self.assertNotIn(legacy, source)
            self.assertNotIn(legacy, privacy_source)

    def test_bookmarks_reach_visible_headings_on_each_destination(self):
        guide = {
            "ac-hero-title": "h1", "ac-sub-title": "h2", "ac-arch-title": "h2",
            "ac-steps-title": "h2", "ac-tools-title": "h2", "support": "h2",
        }
        privacy = {
            "ac-priv-title": "h1", "core-guarantees-heading": "h2", "privacy-content": "article",
            "release-specific-privacy-notes": "details", "data-flow": "h2", "stored-data": "h2",
            "hidden-text-is-not-encryption": "h2", "imports-and-exports": "h2",
            "diagnostic-log-export": "h2", "optional-windows-access-and-approvals": "h2",
            "windows-transport-and-runtime-credentials": "h2",
            "windows-telemetry-logs-and-durable-records": "h2", "permissions": "h2",
            "pause-and-deletion": "h2", "developer-and-support": "h2",
        }
        for name, expected in (("index.html", guide), ("privacy.html", privacy)):
            with self.subTest(page=name):
                page = Page(self.pages[name])
                targets = {a["id"]: tag for tag, a in page.elements if "id" in a}
                self.assertEqual(len(targets), sum("id" in a for _, a in page.elements))
                self.assertEqual(sum(tag == "h1" for tag, _ in page.elements), 1)
                self.assertEqual(targets.get("main-content"), "main")
                for fragment, tag in expected.items():
                    self.assertEqual(targets.get(fragment), tag, fragment)
                links = [a["href"] for tag, a in page.elements if tag == "a"]
                self.assertEqual(links[0], "#main-content")
                self.assertIn("https://1235357.github.io/projects/agent-continue.html", links)
                self.assertIn('name="referrer" content="no-referrer"', self.pages[name])
                self.assertIn(":focus-visible", self.pages[name])
                self.assertIn("min-height: 44px", self.pages[name])
                for tag, attrs in page.elements:
                    if "aria-labelledby" in attrs:
                        self.assertIn(attrs["aria-labelledby"], targets)
                if name == "index.html":
                    self.assertTrue({"#" + key for key in guide if key != "ac-hero-title"} <= set(links))
                else:
                    self.assertIn("#privacy-content", links)
                    self.assertIn("#pause-and-deletion", links)
                    self.assertIn("#windows-transport-and-runtime-credentials", links)

    def test_policy_has_scoped_headers_and_preserves_the_original_links(self):
        source = self.pages["privacy.html"]
        page = Page(source)
        policy = (ROOT / "PRIVACY.md").read_text(encoding="utf-8")
        links = {a["href"] for tag, a in page.elements if tag == "a"}
        for href in re.findall(r"\]\(([^)\s]+)\)", policy):
            if not href.startswith(("#", "https://", "mailto:")):
                self.assertTrue((ROOT / href).is_file())
                href = "https://github.com/Spartina-Technology/agent-continue/blob/main/" + href
            self.assertIn(href, links)
        self.assertGreater(source.count('scope="row"'), 15)
        self.assertEqual(source.count('scope="row"'), source.count('<td role="cell">'))
        self.assertEqual(source.count('scope="col"'), 2 * source.count('<table role="table">'))
        self.assertIn('role="rowheader"', source)
        self.assertIn('role="columnheader"', source)

    def test_guide_preserves_setup_diagnostics_diagrams_and_locked_desktop_limits(self):
        source = self.pages["index.html"]
        for text in ("Chrome, Edge and Firefox", "Simplified Chinese", "pairing code",
                     "OpenAI tunnel", "persistent HTTPS relay", "Secure Shell (SSH)",
                     "POST /ext/self-test", "echo", "401", "404", "423", "intentional pause",
                     "Verify client read", "local panel", "26 tools", "18 core tools",
                     "8 optional desktop tools", "screen locked", "unlocked desktop",
                     "turn these controls off"):
            self.assertIn(text, source)
        self.assertNotIn("PIN pairs the browser", source)
        self.assertNotIn("No Keys in Chrome", self.pages["privacy.html"])
        self.assertIn("https://github.com/Spartina-Technology/agent-continue/releases/latest", source)
        for suffix in ("html", "drawio", "svg", "excalidraw"):
            self.assertIn(f'href="https://1235357.github.io/figures/agent-continue-architecture.{suffix}"', source)
        for link in re.findall(r'href="https://github.com/Spartina-Technology/agent-continue/blob/main/([^"#]+)', source):
            self.assertTrue((ROOT / link).is_file(), link)
        self.assertIn("## Workspace read check", (ROOT / "bridge/README.md").read_text(encoding="utf-8"))

    def test_scheduler_example_and_read_check_are_distinct(self):
        source = self.pages["index.html"]
        for label in ("eight chat tabs", "three scheduled dispatches", "1.2 seconds",
                      "ChatGPT B and Your Dot", "Test ChatGPT and Dot separately",
                      "/tests/task-pool-tests.mjs", "/bridge/README.md"):
            self.assertIn(label, source)
        self.assertNotIn("verify every hop", source)

    def test_version_drift_between_manifest_and_package_is_rejected(self):
        fake_root = Path(self.temp.name) / "drift-root"
        fake_root.mkdir()
        (fake_root / "manifest.json").write_text('{"version": "6.0.0"}', encoding="utf-8")
        (fake_root / "package.json").write_text('{"version": "5.22.0"}', encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "drift"):
            self.builder["load_release_version"](fake_root)

    def test_pages_have_no_active_content_external_assets_or_credentials(self):
        forbidden_tags = {"script", "iframe", "frame", "img", "picture", "source",
                          "video", "audio", "object", "embed", "form", "link", "base"}
        for name, source in self.pages.items():
            with self.subTest(page=name):
                page = Page(source)
                self.assertTrue(source.startswith("<!doctype html>"))
                self.assertIn('<meta charset="utf-8">', source)
                self.assertIn('name="viewport"', source)
                for tag, attrs in page.elements:
                    self.assertNotIn(tag, forbidden_tags)
                    self.assertFalse(any(key.startswith("on") for key in attrs))
                    self.assertFalse({"src", "srcset", "ping", "action", "data"} & attrs.keys())
                    if "href" in attrs:
                        href = attrs["href"]
                        if href.startswith("#"):
                            self.assertIn(href[1:], page.ids, f"Broken anchor {href} in {name}")
                        elif not REPO_BLOB_RE.fullmatch(href):
                            self.assertIn(href, PUBLIC_LINKS | {"index.html", "privacy.html"})
                csp = [attrs["content"] for tag, attrs in page.elements
                       if tag == "meta" and attrs.get("http-equiv") == "Content-Security-Policy"]
                self.assertEqual(len(csp), 1)
                self.assertIn("default-src 'none'", csp[0])
                styles = re.findall(r"<style>(.*?)</style>", source, re.S)
                self.assertEqual(len(styles), 1)
                self.assertNotRegex(styles[0], r"(?i)url\s*\(|@import")
                self.assertNotRegex(source, r"-----BEGIN [A-Z ]*PRIVATE KEY-----")
                self.assertNotRegex(source, r"(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[A-Z0-9]{16})")
                self.assertNotRegex(source, r"https?://[^\s<>\"]+:[^\s<>\"]+@")

    def test_artifact_is_exactly_two_small_deterministic_files(self):
        self.assertEqual({path.name for path in self.output.iterdir()}, set(self.pages))
        before = {name: (self.output / name).read_bytes() for name in self.pages}
        self.builder["build_site"](self.output)
        self.assertEqual(before, {name: (self.output / name).read_bytes() for name in self.pages})
        self.assertLess(sum(map(len, before.values())), 128 * 1024)

    def test_pages_are_locked_to_light_editorial_paper_with_brush_accent(self):
        for name, source in self.pages.items():
            with self.subTest(page=name):
                self.assertNotIn("prefers-color-scheme: dark", source)
                self.assertIn('content="light"', source)
                self.assertIn("color-scheme: light;", source)
                self.assertNotIn("color-scheme: light dark", source)
                self.assertNotIn("#100f0d", source)
                self.assertNotIn("#161513", source)
                self.assertIn('<em class="brush-accent">', source)
                self.assertIn('<svg class="brush-underline"', source)
                self.assertNotIn("1235357/agent-continue", source)

    def test_output_with_unexpected_files_is_rejected_without_deletion(self):
        unexpected = self.output / "runtime.key"
        unexpected.write_text("synthetic-not-a-key", encoding="utf-8")
        before = (self.output / "index.html").read_bytes()
        with self.assertRaises(ValueError):
            self.builder["build_site"](self.output)
        self.assertEqual(unexpected.read_text(encoding="utf-8"), "synthetic-not-a-key")
        self.assertEqual((self.output / "index.html").read_bytes(), before)

    def test_output_with_a_directory_named_as_a_page_is_rejected(self):
        (self.output / "privacy.html").unlink()
        (self.output / "privacy.html").mkdir()
        with self.assertRaises(ValueError):
            self.builder["build_site"](self.output)

    def test_cli_builds_from_an_unrelated_working_directory(self):
        output = Path(self.temp.name) / "cli-site"
        result = subprocess.run(
            [sys.executable, "-B", str(BUILDER), "--output", str(output)],
            cwd=self.temp.name, text=True, capture_output=True, timeout=15,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        for name in self.pages:
            self.assertEqual((output / name).read_text(encoding="utf-8"), self.pages[name])


class PagesWorkflowTests(unittest.TestCase):
    def setUp(self):
        self.assertTrue(WORKFLOW.is_file(), "The Pages workflow is missing")
        self.source = WORKFLOW.read_text(encoding="utf-8")

    def test_trigger_and_both_jobs_are_main_only(self):
        self.assertIn("branches: [main]", self.source)
        self.assertIn("workflow_dispatch:", self.source)
        for path in ("PRIVACY.md", "README.md", "docs/**", "scripts/build-public-site.py",
                     "tests/test_public_site.py", ".github/workflows/pages.yml"):
            self.assertIn("- '" + path + "'", self.source)
        self.assertEqual(self.source.count("if: github.ref == 'refs/heads/main'"), 2)
        for forbidden in ("pull_request", "workflow_run:", "schedule:", "gh-pages", "tags:"):
            self.assertNotIn(forbidden, self.source)

    def test_only_official_versioned_actions_and_exact_artifact_are_used(self):
        self.assertEqual(re.findall(r"uses: (\S+)", self.source), [
            "actions/checkout@v7", "actions/upload-pages-artifact@v4",
            "actions/configure-pages@v5", "actions/deploy-pages@v4",
        ])
        self.assertIn("persist-credentials: false", self.source)
        self.assertIn("python3 -B -m unittest discover -s tests -p test_public_site.py", self.source)
        self.assertIn("python3 -B scripts/build-public-site.py --output dist/public-site", self.source)
        self.assertIn("path: dist/public-site", self.source)
        self.assertIn("needs: build", self.source)
        self.assertIn("enablement: false", self.source)
        self.assertLess(self.source.index("-m unittest"), self.source.index("scripts/build-public-site.py --output"))
        self.assertLess(self.source.index("scripts/build-public-site.py --output"), self.source.index("actions/upload-pages-artifact@"))

    def test_least_permissions_concurrency_environment_and_no_installer(self):
        permissions = re.findall(r"^\s+(contents|pages|id-token): (read|write)$", self.source, re.M)
        self.assertEqual(permissions, [("contents", "read"), ("contents", "read"),
                                      ("pages", "write"), ("id-token", "write")])
        self.assertIn("group: pages", self.source)
        self.assertIn("cancel-in-progress: false", self.source)
        self.assertIn("name: github-pages", self.source)
        self.assertIn("url: ${{ steps.deployment.outputs.page_url }}", self.source)
        for forbidden in ("npm ", "pip ", "pip3 ", "apt ", "apt-get ", "curl ", "wget ",
                          "secrets.", "git push", "gh api", "enablement: true",
                          "continue-on-error:"):
            self.assertNotIn(forbidden, self.source)


if __name__ == "__main__":
    unittest.main()
