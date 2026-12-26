"""Deterministic v2 Kunling SVG compiler, sanitization, and blog/README alignment tests."""
from pathlib import Path
import re
import sys
import unittest


ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(ROOT / "scripts"))

import render_drawio_svg  # noqa: E402


FIGURES = (
    "agent-continue-scheduler",
    "agent-continue-architecture",
    "agent-continue-transport-recovery",
    "agent-continue-l1-l6-selftest",
)

SANITIZED_DOCS = (
    ROOT / "docs" / "figures" / "agent-continue-scheduler.drawio",
    ROOT / "docs" / "figures" / "agent-continue-scheduler.svg",
    ROOT / "docs" / "figures" / "agent-continue-architecture.drawio",
    ROOT / "docs" / "figures" / "agent-continue-architecture.svg",
    ROOT / "docs" / "figures" / "agent-continue-transport-recovery.drawio",
    ROOT / "docs" / "figures" / "agent-continue-transport-recovery.svg",
    ROOT / "docs" / "figures" / "agent-continue-l1-l6-selftest.drawio",
    ROOT / "docs" / "figures" / "agent-continue-l1-l6-selftest.svg",
    ROOT / "docs" / "ENGINEERING-BLOG.md",
    ROOT / "docs" / "ENGINEERING-BLOG.zh-CN.md",
    ROOT / "README.md",
    ROOT / "README.zh-CN.md",
)

EXTRA_SECRET_RE = re.compile(r"\bsk-admin-[A-Za-z0-9_-]{8,}|\u2197")


class EngineeringDiagramsTests(unittest.TestCase):
    def test_compiled_svgs_match_drawio_sources_deterministically(self):
        for stem in FIGURES:
            drawio_path = ROOT / "docs" / "figures" / f"{stem}.drawio"
            svg_path = ROOT / "docs" / "figures" / f"{stem}.svg"
            self.assertTrue(drawio_path.is_file(), f"Missing {drawio_path}")
            self.assertTrue(svg_path.is_file(), f"Missing {svg_path}")
            warnings: list[str] = []
            rendered = render_drawio_svg.render_drawio_to_svg(
                drawio_path,
                embed_font=False,
                overflow_warnings=warnings,
            )
            errors = render_drawio_svg.validate_svg_and_drawio(drawio_path, rendered, warnings)
            self.assertEqual(errors, [], f"v2 check failed for {stem}: {errors}")
            committed = svg_path.read_text(encoding="utf-8")
            self.assertEqual(committed, rendered, f"{svg_path.name} is stale; run python scripts/render_drawio_svg.py --check")
            self.assertIn('viewBox="0 0 1440 720"', committed)

    def test_diagrams_and_blogs_are_free_of_private_leaks(self):
        for path in SANITIZED_DOCS:
            text = path.read_text(encoding="utf-8")
            self.assertIsNone(
                render_drawio_svg.FORBIDDEN_LEAK_RE.search(text),
                f"{path.name} triggered FORBIDDEN_LEAK_RE",
            )
            self.assertIsNone(
                EXTRA_SECRET_RE.search(text),
                f"{path.name} contains raw sk-admin- key or U+2197 glyph",
            )

    def test_readmes_embed_compiled_architecture_svg_and_blog_links(self):
        for name, blog_name in (("README.md", "ENGINEERING-BLOG.md"), ("README.zh-CN.md", "ENGINEERING-BLOG.zh-CN.md")):
            text = (ROOT / name).read_text(encoding="utf-8")
            self.assertNotIn("```mermaid", text, f"{name} still uses raw Mermaid instead of compiled SVG")
            self.assertIn("docs/figures/agent-continue-scheduler.svg", text)
            self.assertIn("docs/figures/agent-continue-architecture.svg", text)
            self.assertIn("docs/figures/agent-continue-transport-recovery.drawio", text)
            self.assertIn(f"docs/{blog_name}", text)
            self.assertIn("https://1235357.github.io/agent-delivery-handbook/notes/agent-continue-blog.html", text)

    def test_engineering_blogs_cover_five_stages_and_decomposition(self):
        for rel in ("docs/ENGINEERING-BLOG.md", "docs/ENGINEERING-BLOG.zh-CN.md"):
            text = (ROOT / rel).read_text(encoding="utf-8")
            self.assertIn("figures/agent-continue-scheduler.svg", text)
            self.assertIn("figures/agent-continue-architecture.svg", text)
            self.assertIn("figures/agent-continue-architecture.drawio", text)
            self.assertIn("figures/agent-continue-transport-recovery.svg", text)
            self.assertIn("figures/agent-continue-transport-recovery.drawio", text)
            for marker in ("①", "②", "③", "④"):
                self.assertIn(marker, text, f"{rel} missing diagram walkthrough arrow {marker}")
            stages = re.findall(r"^## (?:Stage|阶段)\s*(?:[1-5]|[一二三四五])", text, re.M)
            self.assertEqual(len(stages), 5, f"{rel} should contain all 5 progressive stages")
            self.assertRegex(text, r"System Functional Decomposition|系统功能拆解")


if __name__ == "__main__":
    unittest.main()
