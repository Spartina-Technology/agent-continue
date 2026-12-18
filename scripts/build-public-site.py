"""Build the two-file public documentation site using only the standard library."""

import argparse
from html import escape
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
REPOSITORY = "https://github.com/Spartina-Technology/agent-continue"
PORTFOLIO = "https://1235357.github.io/"
PORTFOLIO_SHOWCASE = "https://1235357.github.io/agent-continue.html"
BLOG = "https://1235357.github.io/blog.html"
AGENT_CONTINUE_BLOG = "https://1235357.github.io/agent-continue-blog.html"
EMAIL = "zhentongye2028@u.northwestern.edu"
LINKEDIN = "https://www.linkedin.com/in/tony-zhentong-ye/"
PAGE_NAMES = {"index.html", "privacy.html"}

STYLE = """
:root {
  color-scheme: light dark;
  --grey-1: #f7f8fa;
  --paper: #ffffff;
  --paper-2: #f4f5f8;
  --ink: #0a0a0a;
  --body: #171717;
  --secondary: #525252;
  --line: #e2e5ea;
  --line-subtle: #edf0f5;
  --accent: #002fa7;
  --accent-soft: #e6edfa;
  --ok: #15803d;
  --ok-soft: #ecfdf5;
  --coral: #c2410c;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  color: var(--ink);
  background: var(--grey-1);
  font: 1rem/1.65 system-ui, -apple-system, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif;
  -webkit-font-smoothing: antialiased;
}
main {
  position: relative;
  overflow: hidden;
  max-width: 56rem;
  margin: 2rem auto;
  padding: 2.25rem 2rem 3rem;
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: 6px;
  box-shadow: 0 1px 4px rgba(15, 23, 42, 0.04);
}
main::before {
  content: "";
  position: absolute;
  inset: 0 0 auto 0;
  height: 3px;
  background: linear-gradient(90deg, #002fa7 0% 25%, #ff6b35 25% 50%, #c5e803 50% 75%, #ffd500 75% 100%);
}
nav {
  border-bottom: 1px solid var(--line-subtle);
  padding-bottom: 1rem;
  display: flex;
  align-items: center;
  gap: 1.25rem;
}
.brand-link {
  display: inline-flex;
  align-items: center;
  gap: 0.6rem;
  color: var(--ink);
  text-decoration: none;
  font-weight: 700;
  margin-right: auto;
}
.brand-link:hover { text-decoration: none; }
.brand-svg { width: 28px; height: 28px; display: block; flex: none; }
.eyebrow {
  display: inline-block;
  max-width: 100%;
  margin-top: 1.25rem;
  padding: 0.2rem 0.65rem;
  border-radius: 3px;
  background: var(--accent-soft);
  border: 1px solid var(--line);
  font: 600 0.75rem/1.4 ui-monospace, Consolas, monospace;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  white-space: nowrap;
  color: var(--accent);
}
h1 { font-size: 2rem; line-height: 1.2; margin: 0.75rem 0 0.5rem; letter-spacing: -0.02em; color: var(--ink); text-wrap: balance; }
h2 { font-size: 1.15rem; margin: 0 0 0.75rem; color: var(--ink); text-wrap: balance; }
p { color: var(--body); }
a { color: var(--accent); text-underline-offset: 0.2em; overflow-wrap: anywhere; font-weight: 600; }
a:hover { color: var(--ok); }
a:focus-visible { outline: 2px solid var(--ok); outline-offset: 3px; }
ul { padding-left: 1.25rem; margin: 0.75rem 0 0; }
li { margin: 0.5rem 0; color: var(--body); }
.card {
  background: var(--paper-2);
  border: 1px solid var(--line);
  border-top: 3px solid var(--accent);
  border-radius: 6px;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04), 0 6px 18px rgba(15, 23, 42, 0.025);
  padding: 1.15rem 1.35rem;
  margin-top: 1.5rem;
}
.policy {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-family: ui-monospace, Consolas, monospace;
  font-size: 0.9rem;
  color: var(--body);
  background: var(--paper-2);
  border: 1px solid var(--line);
  border-radius: 6px;
  padding: 1.25rem;
}
@media (prefers-color-scheme: dark) {
  :root {
    --grey-1: #0b1020;
    --paper: #131a2e;
    --paper-2: #19223c;
    --ink: #f1f5f9;
    --body: #e2e8f0;
    --secondary: #94a3b8;
    --line: #33446e;
    --line-subtle: #233052;
    --accent: #93c5fd;
    --accent-soft: rgba(37, 99, 235, 0.24);
    --ok: #34d399;
    --ok-soft: rgba(16, 185, 129, 0.16);
    --coral: #fdba74;
  }
  main { box-shadow: 0 6px 24px rgba(2, 6, 23, 0.45); }
}
@media (max-width: 640px) {
  main { margin: 0.75rem; padding: 1.5rem 1.15rem 2rem; }
  .eyebrow { font-size: 0.68rem; letter-spacing: 0.04em; padding: 0.18rem 0.5rem; }
}
"""

BRAND_MARK_SVG = (
    '<svg class="brand-svg" viewBox="0 0 36 36" fill="none" aria-hidden="true">'
    '<rect x="1.5" y="1.5" width="33" height="33" rx="4" fill="#ffffff" stroke="#e2e5ea" stroke-width="1.5"/>'
    '<rect x="6" y="6" width="10.5" height="10.5" rx="1" fill="#002fa7"/>'
    '<rect x="19.5" y="6" width="10.5" height="10.5" rx="1" fill="#ff6b35"/>'
    '<rect x="6" y="19.5" width="10.5" height="10.5" rx="1" fill="#c5e803"/>'
    '<rect x="19.5" y="19.5" width="10.5" height="10.5" rx="1" fill="#ffd500"/>'
    '</svg>'
)


def render_page(title: str, content: str) -> str:
    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>{escape(title)}</title>
<style>{STYLE}</style>
</head>
<body>
<main>
<nav aria-label="Documentation"><a class="brand-link" href="index.html">{BRAND_MARK_SVG}<span>Agent Continue</span></a><a href="index.html">Home</a><a href="privacy.html">Privacy</a></nav>
{content}
</main>
</body>
</html>
"""


def render_index() -> str:
    return render_page("Agent Continue", f"""<span class="eyebrow">OPEN-SOURCE BRIDGE · V5.14.0</span>
<h1>Agent Continue</h1>
<p>Autonomous background prompt scheduler for ChatGPT, Your Dot, Gemini, and Claude, paired with a 6-layer verifiable (L1–L6) OS-persistent 26-tool Windows + OpenSSH MCP bridge (18 Core + 8 Toggleable Computer Use).</p>
<div class="card">
<h2>Developer, Showcase &amp; Support</h2>
<p>Developer: Zhentong Ye</p>
<ul>
<li><a href="{PORTFOLIO_SHOWCASE}">Agent Continue architecture showcase (Zhentong Ye portfolio)</a></li>
<li><a href="{AGENT_CONTINUE_BLOG}">Agent Continue technical deep-dive &amp; engineering blog</a></li>
<li><a href="{BLOG}">Engineering &amp; research blog (Zhentong Ye)</a></li>
<li><a href="{PORTFOLIO}">Zhentong Ye AI engineering &amp; research homepage</a></li>
<li><a href="{REPOSITORY}">GitHub source repository</a></li>
<li><a href="{REPOSITORY}/issues">GitHub issues</a></li>
<li>Email: <a href="mailto:{EMAIL}">{EMAIL}</a></li>
<li><a href="{LINKEDIN}">Zhentong Ye on LinkedIn</a></li>
<li><a href="privacy.html">Privacy and Data Handling</a></li>
</ul>
</div>""")


def render_privacy(policy: str) -> str:
    # Render the whole canonical document as text, never as active HTML/Markdown.
    return render_page("Privacy and Data Handling | Agent Continue", f"""<h1>Privacy and Data Handling</h1>
<p><a href="{REPOSITORY}/blob/main/PRIVACY.md">Canonical PRIVACY.md source</a></p>
<div id="privacy-content" class="policy">{escape(policy)}</div>""")


def build_site(output_dir: Path) -> None:
    pages = {
        "index.html": render_index(),
        "privacy.html": render_privacy((ROOT / "PRIVACY.md").read_text(encoding="utf-8")),
    }
    if output_dir.is_symlink() or (output_dir.exists() and not output_dir.is_dir()):
        raise ValueError("Site output must be a dedicated directory, not a link or file")
    if output_dir.exists():
        for entry in output_dir.iterdir():
            if entry.name not in PAGE_NAMES or entry.is_symlink() or not entry.is_file():
                raise ValueError("Site output contains unexpected entries; use a dedicated directory")
    output_dir.mkdir(parents=True, exist_ok=True)
    for name, source in pages.items():
        with (output_dir / name).open("w", encoding="utf-8", newline="\n") as output:
            output.write(source)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=ROOT / "dist/public-site",
                        help="Dedicated output directory (default: dist/public-site)")
    args = parser.parse_args()
    try:
        build_site(args.output)
    except (OSError, ValueError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
