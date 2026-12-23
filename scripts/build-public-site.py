"""Build the two-file public documentation site using only the standard library."""

import argparse
from html import escape
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
REPOSITORY = "https://github.com/Spartina-Technology/agent-continue"
PORTFOLIO = "https://1235357.github.io/"
PORTFOLIO_SHOWCASE = "https://1235357.github.io/projects/agent-continue.html"
UNIVERSE = "https://1235357.github.io/#universe"
ENGINEERING_NOTES_INDEX = "https://1235357.github.io/agent-delivery-handbook/notes/"
AGENT_CONTINUE_NOTE = "https://1235357.github.io/agent-delivery-handbook/notes/blog-ac-03-l1-l6-recovery.html"
EMAIL = "zhentongye2028@u.northwestern.edu"
LINKEDIN = "https://www.linkedin.com/in/tony-zhentong-ye/"
PAGE_NAMES = {"index.html", "privacy.html"}

STYLE = """
:root {
  color-scheme: light dark;
  --grey-1: #fafaf8;
  --paper: #fdfdfb;
  --paper-2: #f3f3ef;
  --ink: #121417;
  --body: #252830;
  --secondary: #555b68;
  --line: #d5d5ce;
  --line-subtle: #e4e4df;
  --accent: #002fa7;
  --accent-soft: #ebf0fc;
  --ok: #155e4a;
  --ok-soft: #edf6f3;
  --coral: #9e3b28;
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
  max-width: 60rem;
  margin: 2rem auto;
  padding: 2.25rem 2rem 3rem;
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: 6px;
  box-shadow: 0 1px 4px rgba(18, 20, 23, 0.04);
}
main::before {
  content: "";
  position: absolute;
  inset: 0 0 auto 0;
  height: 2px;
  background: #002fa7;
}
nav {
  border-bottom: 1px solid var(--line-subtle);
  padding-bottom: 1rem;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.5rem 0.75rem;
}
nav a:not(.brand-link) {
  font-size: 0.84rem;
  white-space: nowrap;
}
nav a.nav-local {
  color: var(--ink);
  text-decoration: none;
  padding: 0.18rem 0.6rem;
  border-radius: 999px;
  border: 1px solid transparent;
}
nav a.nav-local:hover {
  color: var(--accent);
  background: var(--paper-2);
}
nav a[aria-current="page"] {
  background: var(--accent-soft);
  color: var(--accent);
  border-color: var(--line);
  text-decoration: none;
}
nav a.nav-ext {
  color: var(--secondary);
  font-weight: 500;
  text-decoration: none;
}
nav a.nav-ext:hover {
  color: var(--accent);
  text-decoration: underline;
}
.nav-sep {
  width: 1px;
  height: 1rem;
  background: var(--line);
  flex: none;
}
.brand-link {
  display: inline-flex;
  align-items: center;
  gap: 0.55rem;
  color: var(--ink);
  text-decoration: none;
  font-size: 0.92rem;
  font-weight: 700;
  white-space: nowrap;
  margin-right: auto;
}
.brand-link:hover { text-decoration: none; color: var(--accent); }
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
h1 { font-family: Georgia, 'Times New Roman', serif; font-size: 2.1rem; font-weight: 600; line-height: 1.2; margin: 0.8rem 0 0.6rem; letter-spacing: -0.015em; color: var(--ink); text-wrap: balance; }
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
  box-shadow: 0 1px 2px rgba(18, 20, 23, 0.04), 0 6px 18px rgba(18, 20, 23, 0.025);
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
    --grey-1: #121417;
    --paper: #181b20;
    --paper-2: #212b3d;
    --ink: #eceae4;
    --body: #d5d7dd;
    --secondary: #9ca3b0;
    --line: #2d323b;
    --line-subtle: #232830;
    --accent: #8ab0ff;
    --accent-soft: rgba(138, 176, 255, 0.16);
    --ok: #6fc7ae;
    --ok-soft: rgba(111, 199, 174, 0.16);
    --coral: #e8957e;
  }
  main { box-shadow: 0 6px 24px rgba(0, 0, 0, 0.45); }
  main::before { background: var(--accent); }
}
@media (max-width: 640px) {
  main { margin: 0.75rem; padding: 1.5rem 1.15rem 2rem; }
  .eyebrow { font-size: 0.68rem; letter-spacing: 0.04em; padding: 0.18rem 0.5rem; }
}
"""

BRAND_MARK_SVG = (
    '<svg class="brand-svg" viewBox="0 0 36 36" fill="none" aria-hidden="true">'
    '<rect x="1.5" y="1.5" width="33" height="33" rx="4" fill="#fdfdfb" stroke="#d5d5ce" stroke-width="1.5"/>'
    '<rect x="6" y="6" width="10.5" height="10.5" rx="1" fill="#002fa7"/>'
    '<rect x="19.5" y="6" width="10.5" height="10.5" rx="1" fill="#1d4996"/>'
    '<rect x="6" y="19.5" width="10.5" height="10.5" rx="1" fill="#334268"/>'
    '<rect x="19.5" y="19.5" width="10.5" height="10.5" rx="1" fill="#495163"/>'
    '</svg>'
)


def render_page(title: str, content: str, active_page: str = "index.html") -> str:
    home_current = ' aria-current="page"' if active_page == "index.html" else ""
    privacy_current = ' aria-current="page"' if active_page == "privacy.html" else ""
    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#fafaf8">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>{escape(title)}</title>
<style>{STYLE}</style>
</head>
<body>
<main>
<nav aria-label="Documentation"><a class="brand-link" href="index.html">{BRAND_MARK_SVG}<span>Zhentong (Tony) Ye · Agent Continue</span></a><a class="nav-local" href="index.html"{home_current}>Home</a><a class="nav-local" href="privacy.html"{privacy_current}>Privacy</a><span class="nav-sep" aria-hidden="true"></span><a class="nav-ext" href="{PORTFOLIO_SHOWCASE}">Case Study ↗</a><a class="nav-ext" href="{AGENT_CONTINUE_NOTE}">Engineering Notes ↗</a><a class="nav-ext" href="{UNIVERSE}">3D Universe ↗</a><a class="nav-ext" href="{PORTFOLIO}">Portfolio →</a></nav>
{content}
</main>
</body>
</html>
"""


def render_index() -> str:
    return render_page("Agent Continue", f"""<span class="eyebrow">OPEN-SOURCE BRIDGE · V5.22.0</span>
<h1>Agent Continue</h1>
<p>Agent Continue is a browser extension that keeps long-running tasks moving across ChatGPT (including OpenAI Your Dot), Gemini, and Claude, and optionally connects them to your local Windows desktop and SSH servers through a verified bridge. Built-in 6-step health checks (L1–L6) verify every hop across 26 local tools (18 Core + 8 Toggleable Computer Use).</p>
<div class="card">
<h2>Developer, Showcase &amp; Support</h2>
<p>Developer: Zhentong Ye</p>
<ul>
<li><a href="{PORTFOLIO_SHOWCASE}">Agent Continue case study &amp; architecture overview</a></li>
<li><a href="{AGENT_CONTINUE_NOTE}">Engineering note: L1–L6 recovery architecture</a></li>
<li><a href="{ENGINEERING_NOTES_INDEX}">Agent Delivery Handbook — engineering notes index</a></li>
<li><a href="{UNIVERSE}">3D Universe interactive map (Zhentong Ye)</a></li>
<li><a href="{PORTFOLIO}">Zhentong Ye portfolio homepage</a></li>
<li><a href="{REPOSITORY}">GitHub source repository</a></li>
<li><a href="{REPOSITORY}/issues">GitHub issues</a></li>
<li>Email: <a href="mailto:{EMAIL}">{EMAIL}</a></li>
<li><a href="{LINKEDIN}">Zhentong Ye on LinkedIn</a></li>
<li><a href="privacy.html">Privacy and Data Handling</a></li>
</ul>
</div>""", active_page="index.html")


def render_privacy(policy: str) -> str:
    # Render the whole canonical document as text, never as active HTML/Markdown.
    return render_page("Privacy and Data Handling | Agent Continue", f"""<h1>Privacy and Data Handling</h1>
<p><a href="{REPOSITORY}/blob/main/PRIVACY.md">Canonical PRIVACY.md source</a></p>
<div id="privacy-content" class="policy">{escape(policy)}</div>""", active_page="privacy.html")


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
