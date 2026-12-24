"""Build the two-file public documentation site using only the standard library."""

import argparse
from html import escape
import json
from pathlib import Path
import re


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

SEMVER_RE = re.compile(r"^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$")
LINK_RE = re.compile(r"\[([^\]]+)\]\(([^)\s]+)\)")
ORDERED_ITEM_RE = re.compile(r"^\d+\.\s+(.*)$")
TABLE_SEP_RE = re.compile(r"^\|(?:\s*:?-{3,}:?\s*\|)+\s*$")
SAFE_REL_PATH_RE = re.compile(r"^[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*$")
SAFE_FRAGMENT_RE = re.compile(r"^#[a-z0-9-]+$")
UPDATED_DATE_RE = re.compile(r"\bUpdated:\s*(\d{4}-\d{2}-\d{2})\b")

EXACT_ALLOWED_HREFS = frozenset({
    REPOSITORY,
    f"{REPOSITORY}/issues",
    f"{REPOSITORY}/issues/new/choose",
    PORTFOLIO,
    PORTFOLIO_SHOWCASE,
    UNIVERSE,
    ENGINEERING_NOTES_INDEX,
    AGENT_CONTINUE_NOTE,
    f"mailto:{EMAIL}",
    LINKEDIN,
    "index.html",
    "privacy.html",
})

STYLE = """
:root {
  color-scheme: light;
  --grey-1: #fbfaf8;
  --paper: #fffefa;
  --paper-2: #f5f4f1;
  --ink: #181715;
  --body: #2b2926;
  --secondary: #585653;
  --line: #c7c4c0;
  --line-subtle: #d8d6d2;
  --line-strong: #aba9a4;
  --accent: #002fa7;
  --accent-deep: #001f75;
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
  font: 1rem/1.68 system-ui, -apple-system, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif;
  -webkit-font-smoothing: antialiased;
}
.site-header {
  width: 100%;
  background: var(--grey-1);
  border-bottom: 1px solid var(--line);
}
.header-inner {
  max-width: 100rem;
  min-height: 3.9rem;
  margin: 0 auto;
  padding: 0.52rem clamp(0.9rem, 2.4vw, 3rem);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.45rem 1.25rem;
}
.brand-signature {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.45rem;
  font: 560 clamp(1.08rem, 1.45vw, 1.32rem)/1.18 'Newsreader', Georgia, 'Times New Roman', serif;
  letter-spacing: -0.035em;
  color: var(--ink);
}
.brand-signature a {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
  color: var(--ink);
  text-decoration: none;
  font-weight: 560;
}
.brand-signature a:hover {
  color: var(--accent);
  text-decoration: underline;
  text-underline-offset: 0.21em;
}
.brand-sep {
  color: var(--line-strong);
  font-weight: 400;
  user-select: none;
}
.site-header nav {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.2rem clamp(0.65rem, 1.45vw, 1.5rem);
}
.site-header nav a {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
  font-size: 0.94rem;
  font-weight: 530;
  white-space: nowrap;
  color: var(--secondary);
  text-decoration: none;
}
.site-header nav a:hover {
  color: var(--ink);
  text-decoration: underline;
  text-underline-offset: 0.21em;
}
.site-header nav a[aria-current="page"] {
  color: var(--accent);
  font-weight: 600;
}
.site-header nav a:last-child {
  color: var(--accent);
  font-weight: 560;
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
  box-shadow: 0 1px 4px rgba(24, 23, 21, 0.04);
}
.eyebrow {
  display: inline-block;
  max-width: 100%;
  margin-top: 0.25rem;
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
h1 {
  font-family: 'Newsreader', Georgia, 'Times New Roman', serif;
  font-size: clamp(1.95rem, 3.2vw, 2.45rem);
  font-weight: 560;
  line-height: 1.16;
  margin: 0.85rem 0 0.65rem;
  letter-spacing: -0.02em;
  color: var(--ink);
  text-wrap: balance;
}
h1 em.brush-accent {
  font-style: italic;
  font-weight: 445;
  color: var(--blue, var(--accent, #002fa7));
  position: relative;
  display: inline-block;
  white-space: nowrap;
}
h1 em.brush-accent svg {
  position: absolute;
  left: -0.02em;
  bottom: -0.19em;
  width: 103%;
  height: 0.18em;
  overflow: visible;
  pointer-events: none;
  fill: none;
  stroke: currentColor;
  stroke-width: 2.55;
  stroke-linecap: round;
}
h2 {
  font-size: 1.15rem;
  margin: 0 0 0.75rem;
  color: var(--ink);
  text-wrap: balance;
}
.card h2 {
  font-family: 'Newsreader', Georgia, 'Times New Roman', serif;
  font-size: 1.32rem;
  font-weight: 580;
  line-height: 1.24;
  letter-spacing: -0.014em;
}
p { color: var(--body); margin: 0.75rem 0; }
.meta {
  font-size: 0.9rem;
  color: var(--secondary);
  margin: 0 0 0.25rem;
}
a { color: var(--accent); text-underline-offset: 0.2em; overflow-wrap: anywhere; font-weight: 600; }
a:hover { color: var(--ok); }
a:focus-visible { outline: 2px solid var(--ok); outline-offset: 3px; }
ul, ol { padding-left: 1.35rem; margin: 0.75rem 0 0.9rem; }
li { margin: 0.45rem 0; color: var(--body); }
code {
  font-family: ui-monospace, 'Cascadia Mono', Consolas, monospace;
  font-size: 0.86em;
  padding: 0.08em 0.3em;
  border-radius: 3px;
  background: var(--paper-2);
  border: 1px solid var(--line-subtle);
  color: var(--ink);
  overflow-wrap: anywhere;
}
strong { color: var(--ink); font-weight: 600; }
.card {
  background: var(--paper-2);
  border: 1px solid var(--line);
  border-top: 3px solid var(--accent);
  border-radius: 6px;
  box-shadow: 0 1px 2px rgba(18, 20, 23, 0.04), 0 6px 18px rgba(18, 20, 23, 0.025);
  padding: 1.15rem 1.35rem;
  margin-top: 1.35rem;
}
.guarantees-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.8rem 1rem;
  margin-top: 0.85rem;
}
.guarantee-item {
  background: var(--paper);
  border: 1px solid var(--line-subtle);
  border-radius: 5px;
  padding: 0.8rem 0.95rem;
}
.guarantee-title {
  font-size: 0.92rem;
  font-weight: 700;
  color: var(--ink);
  margin: 0 0 0.28rem;
}
.guarantee-desc {
  font-size: 0.88rem;
  line-height: 1.55;
  color: var(--body);
  margin: 0;
}
.policy-doc {
  margin-top: 1.5rem;
}
.policy-doc h2 {
  font-family: 'Newsreader', Georgia, 'Times New Roman', serif;
  font-size: 1.35rem;
  font-weight: 600;
  line-height: 1.3;
  letter-spacing: -0.01em;
  margin: 2rem 0 0.7rem;
  padding-top: 1.25rem;
  border-top: 1px solid var(--line-subtle);
  color: var(--ink);
}
.policy-doc h3 {
  font-size: 1.05rem;
  font-weight: 600;
  margin: 1.25rem 0 0.5rem;
  color: var(--ink);
}
.table-wrap {
  margin: 1rem 0 1.25rem;
  overflow-x: auto;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--paper);
}
table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.92rem;
  line-height: 1.55;
}
th, td {
  text-align: left;
  vertical-align: top;
  padding: 0.7rem 0.9rem;
  border-bottom: 1px solid var(--line-subtle);
  color: var(--body);
  overflow-wrap: anywhere;
}
thead th {
  background: var(--paper-2);
  color: var(--ink);
  font-weight: 600;
  font-size: 0.85rem;
  letter-spacing: 0.01em;
  border-bottom: 1px solid var(--line);
}
tbody tr:last-child td { border-bottom: none; }
tbody td:first-child { width: 30%; font-weight: 600; color: var(--ink); }
details.release-notes {
  margin-top: 2rem;
  background: var(--paper-2);
  border: 1px solid var(--line);
  border-radius: 6px;
  padding: 0.9rem 1.15rem;
}
details.release-notes summary {
  cursor: pointer;
  font-weight: 600;
  font-size: 0.95rem;
  color: var(--ink);
}
details.release-notes summary:hover { color: var(--accent); }
details.release-notes[open] summary {
  margin-bottom: 0.8rem;
  padding-bottom: 0.65rem;
  border-bottom: 1px solid var(--line);
}
details.release-notes p {
  font-size: 0.89rem;
  line-height: 1.62;
  margin: 0.55rem 0 0;
}
details.release-notes code {
  background: var(--paper);
  border-color: var(--line);
}
.notes-lead {
  color: var(--secondary);
}
.page-footer {
  margin-top: 2rem;
  padding-top: 1rem;
  border-top: 1px solid var(--line-subtle);
  display: flex;
  flex-wrap: wrap;
  gap: 0.45rem 1rem;
  font-size: 0.84rem;
  color: var(--secondary);
}
.page-footer a {
  color: var(--secondary);
  font-weight: 500;
  text-decoration: none;
}
.page-footer a:hover {
  color: var(--accent);
  text-decoration: underline;
}
@media (max-width: 640px) {
  .header-inner { min-height: 3.5rem; padding: 0.38rem 0.85rem; gap: 0.15rem 0.6rem; }
  .brand-signature { font-size: clamp(0.98rem, 4.1vw, 1.12rem); }
  .brand-signature a { min-height: 40px; }
  .site-header nav { gap: 0.1rem 0.85rem; }
  .site-header nav a { font-size: 0.86rem; min-height: 40px; }
  main { margin: 0.85rem; padding: 1.5rem 1.15rem 2rem; }
  .eyebrow { font-size: 0.68rem; letter-spacing: 0.04em; padding: 0.18rem 0.5rem; }
  .guarantees-grid { grid-template-columns: 1fr; }
  th, td { padding: 0.55rem 0.65rem; font-size: 0.86rem; }
  tbody td:first-child { width: auto; }
}
"""


def load_release_version(root: Path = ROOT) -> str:
    """Read the canonical release version from manifest.json and package.json."""
    versions: dict[str, str] = {}
    for filename in ("manifest.json", "package.json"):
        path = root / filename
        if not path.is_file():
            continue
        data = json.loads(path.read_text(encoding="utf-8"))
        version = str(data.get("version", "")).strip()
        if not SEMVER_RE.fullmatch(version):
            raise ValueError(f"{filename} has an invalid release version: {version!r}")
        versions[filename] = version
    if not versions:
        raise ValueError("Cannot determine release version: missing manifest.json and package.json")
    unique = set(versions.values())
    if len(unique) != 1:
        detail = ", ".join(f"{name}={ver}" for name, ver in sorted(versions.items()))
        raise ValueError(f"Release version drift across canonical manifests: {detail}")
    return next(iter(unique))


def slugify_heading(text: str) -> str:
    slug = re.sub(r"[^a-z0-9\s-]", "", text.lower())
    slug = re.sub(r"\s+", "-", slug.strip())
    return slug or "section"


def resolve_safe_href(raw_href: str, root: Path = ROOT) -> str | None:
    """Allow only canonical project/portfolio/contact links, verified repo files, or local anchors."""
    href = raw_href.strip()
    if href in EXACT_ALLOWED_HREFS:
        return href
    if SAFE_FRAGMENT_RE.fullmatch(href):
        return href
    repo_prefix = f"{REPOSITORY}/blob/main/"
    if href.startswith(repo_prefix):
        rel = href[len(repo_prefix):]
        if SAFE_REL_PATH_RE.fullmatch(rel):
            return href
    if SAFE_REL_PATH_RE.fullmatch(href) and (root / href).is_file():
        return f"{repo_prefix}{href}"
    return None


def _find_bold_close(text: str, start: int) -> int:
    """Locate the matching closing ** while skipping inline backtick spans."""
    i = start
    n = len(text)
    while i < n:
        if text[i] == "`":
            end_code = text.find("`", i + 1)
            if end_code != -1:
                i = end_code + 1
                continue
        if text.startswith("**", i):
            return i
        i += 1
    return -1


def render_inline(text: str, *, allow_bold: bool = True, root: Path = ROOT) -> str:
    """Render safe Markdown inline code, bold, and allowlisted links with full HTML escaping."""
    out: list[str] = []
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if ch == "`":
            end = text.find("`", i + 1)
            if end != -1 and end > i + 1:
                out.append(f"<code>{escape(text[i + 1:end])}</code>")
                i = end + 1
                continue
        if allow_bold and text.startswith("**", i):
            end = _find_bold_close(text, i + 2)
            if end != -1 and end > i + 2:
                inner = render_inline(text[i + 2:end], allow_bold=False, root=root)
                out.append(f"<strong>{inner}</strong>")
                i = end + 2
                continue
        if ch == "[":
            match = LINK_RE.match(text, i)
            if match:
                label, raw_href = match.group(1), match.group(2)
                safe_href = resolve_safe_href(raw_href, root=root)
                if safe_href is not None:
                    label_html = render_inline(label, allow_bold=allow_bold, root=root)
                    out.append(f'<a href="{escape(safe_href, quote=True)}">{label_html}</a>')
                else:
                    out.append(escape(match.group(0)))
                i = match.end()
                continue
        out.append(escape(ch))
        i += 1
    return "".join(out)


def _split_table_row(line: str) -> list[str]:
    stripped = line.strip()
    if stripped.startswith("|"):
        stripped = stripped[1:]
    if stripped.endswith("|"):
        stripped = stripped[:-1]
    return [cell.strip() for cell in stripped.split("|")]


def render_markdown_blocks(lines: list[str], *, root: Path = ROOT) -> str:
    """Convert constrained Markdown blocks (headings, paragraphs, lists, pipe tables) to safe HTML."""
    blocks: list[str] = []
    i = 0
    n = len(lines)
    while i < n:
        line = lines[i]
        stripped = line.strip()
        if not stripped:
            i += 1
            continue

        if stripped.startswith("### "):
            heading = stripped[4:].strip()
            blocks.append(f'<h3 id="{escape(slugify_heading(heading), quote=True)}">{render_inline(heading, root=root)}</h3>')
            i += 1
            continue
        if stripped.startswith("## "):
            heading = stripped[3:].strip()
            blocks.append(f'<h2 id="{escape(slugify_heading(heading), quote=True)}">{render_inline(heading, root=root)}</h2>')
            i += 1
            continue
        if stripped.startswith("# "):
            heading = stripped[2:].strip()
            blocks.append(f'<h2 id="{escape(slugify_heading(heading), quote=True)}">{render_inline(heading, root=root)}</h2>')
            i += 1
            continue

        if stripped.startswith("|") and i + 1 < n and TABLE_SEP_RE.fullmatch(lines[i + 1].strip()):
            headers = _split_table_row(stripped)
            i += 2
            rows: list[list[str]] = []
            while i < n and lines[i].strip().startswith("|"):
                rows.append(_split_table_row(lines[i]))
                i += 1
            head_html = "".join(f"<th>{render_inline(cell, root=root)}</th>" for cell in headers)
            body_rows = []
            for row in rows:
                cells = "".join(f"<td>{render_inline(cell, root=root)}</td>" for cell in row)
                body_rows.append(f"<tr>{cells}</tr>")
            blocks.append(
                '<div class="table-wrap"><table>'
                f"<thead><tr>{head_html}</tr></thead>"
                f"<tbody>{''.join(body_rows)}</tbody>"
                "</table></div>"
            )
            continue

        if ORDERED_ITEM_RE.match(stripped):
            items: list[str] = []
            while i < n:
                match = ORDERED_ITEM_RE.match(lines[i].strip())
                if not match:
                    break
                items.append(f"<li>{render_inline(match.group(1), root=root)}</li>")
                i += 1
            blocks.append(f"<ol>{''.join(items)}</ol>")
            continue

        if stripped.startswith("- "):
            items = []
            while i < n and lines[i].strip().startswith("- "):
                items.append(f"<li>{render_inline(lines[i].strip()[2:], root=root)}</li>")
                i += 1
            blocks.append(f"<ul>{''.join(items)}</ul>")
            continue

        para_lines: list[str] = []
        while i < n:
            cur = lines[i].strip()
            if (
                not cur
                or cur.startswith(("# ", "## ", "### ", "- "))
                or ORDERED_ITEM_RE.match(cur)
                or (cur.startswith("|") and i + 1 < n and TABLE_SEP_RE.fullmatch(lines[i + 1].strip()))
            ):
                break
            para_lines.append(cur)
            i += 1
        blocks.append(f"<p>{render_inline(' '.join(para_lines), root=root)}</p>")

    return "\n".join(blocks)


def split_policy_document(policy: str) -> tuple[str | None, str | None, list[str]]:
    """Separate the top heading and dense historical Scope paragraph from the main policy body."""
    raw_lines = policy.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    idx = 0
    while idx < len(raw_lines) and not raw_lines[idx].strip():
        idx += 1

    # Omit a redundant top-level "# Privacy and Data Handling" heading because the page renders it as H1.
    if idx < len(raw_lines) and raw_lines[idx].strip().lower() == "# privacy and data handling":
        idx += 1

    body_lines: list[str] = []
    scope_notes: list[str] = []
    seen_section = False
    while idx < len(raw_lines):
        line = raw_lines[idx]
        stripped = line.strip()
        if stripped.startswith("## "):
            seen_section = True
        if not seen_section and not scope_notes and stripped.startswith("Scope:"):
            para: list[str] = []
            while idx < len(raw_lines) and raw_lines[idx].strip():
                para.append(raw_lines[idx].strip())
                idx += 1
            scope_notes.append(" ".join(para))
            continue
        body_lines.append(line)
        idx += 1

    scope_text = "\n\n".join(scope_notes) if scope_notes else None
    updated_match = UPDATED_DATE_RE.search(scope_text) if scope_text else None
    updated_date = updated_match.group(1) if updated_match else None
    return updated_date, scope_text, body_lines


def render_page(title: str, content: str, active_page: str = "index.html") -> str:
    home_current = ' aria-current="page"' if active_page == "index.html" else ""
    privacy_current = ' aria-current="page"' if active_page == "privacy.html" else ""
    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="theme-color" content="#fbfaf8">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>{escape(title)}</title>
<style>{STYLE}</style>
</head>
<body>
<header class="site-header"><div class="header-inner"><div class="brand-signature"><a href="{PORTFOLIO}">Zhentong (Tony) Ye</a><span class="brand-sep" aria-hidden="true">/</span><a href="index.html">Agent Continue</a></div><nav aria-label="Documentation"><a href="index.html"{home_current}>Home</a><a href="privacy.html"{privacy_current}>Privacy</a><a href="{PORTFOLIO_SHOWCASE}">← Case Study</a><a href="{AGENT_CONTINUE_NOTE}">Engineering Notes ↗</a><a href="{UNIVERSE}">3D Universe ↗</a><a href="{PORTFOLIO}">Portfolio →</a></nav></div></header>
<main>
{content}
</main>
</body>
</html>
"""


def render_index(version: str | None = None) -> str:
    release_version = version or load_release_version()
    return render_page("Agent Continue", f"""<span class="eyebrow">OPEN-SOURCE BRIDGE · V{escape(release_version)}</span>
<h1>Agent Continue: schedule &amp; bridge <em class="brush-accent">AI agents.<svg class="brush-underline" viewBox="0 0 290 20" preserveAspectRatio="none" aria-hidden="true"><path d="M3 15Q131 -4 286 7 M46 16Q185 2 264 11"/></svg></em></h1>
<p>Schedule prompts in ChatGPT (including OpenAI Your Dot), Gemini and Claude. The extension can bind up to eight chat tabs in one browser profile. Install the optional Windows Bridge if your assistant also needs access to local tools or SSH hosts.</p>
<p><a href="{REPOSITORY}/blob/main/README.md">Installation guide</a> · <a href="{REPOSITORY}/blob/main/README.zh-CN.md">中文指南</a> · <a href="{REPOSITORY}/blob/main/CHANGELOG.md">Release history</a></p>
<section class="card">
<h2>Five chats are due. Why do two wait?</h2>
<p>The scheduler can start up to three scheduled dispatches at once. It spaces attempts from the same web origin by 1.2 seconds. Here is an example with all three slots free and no recent dispatches.</p>
<div class="guarantees-grid">
<div class="guarantee-item">
<h3 class="guarantee-title">First batch</h3>
<p class="guarantee-desc">ChatGPT A, Gemini and Claude each use a different origin. All three can start.</p>
</div>
<div class="guarantee-item">
<h3 class="guarantee-title">Waiting for a slot and the interval</h3>
<p class="guarantee-desc">ChatGPT B and Your Dot share <code>chatgpt.com</code> with A. Only one can go next on that origin.</p>
</div>
</div>
<p>Check the chat to confirm delivery. <a href="{REPOSITORY}/blob/main/docs/ENGINEERING-BLOG.md">Read the walkthrough</a> or <a href="{REPOSITORY}/blob/main/tests/task-pool-tests.mjs">inspect the scheduler test</a>.</p>
</section>
<section class="card">
<h2>Can your assistant read a local file?</h2>
<p>The Bridge includes 26 built-in tools (18 Core + 8 Toggleable Computer Use). Your settings determine which tools a client can use. The L1–L6 checks help locate faults in the installation, transport or permissions.</p>
<p>To check client access, create a temporary marker in one authorized directory. Ask the intended client to read it once and compare the result locally. Test ChatGPT and Dot separately. <a href="{REPOSITORY}/blob/main/bridge/README.md">Follow the workspace read check</a>.</p>
</section>
<div class="card">
<h2>Project and support</h2>
<p>Spartina Technology · Project contact · Zhentong Ye</p>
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


def render_privacy(policy: str, version: str | None = None) -> str:
    """Render PRIVACY.md as structured, XSS-safe plain-English HTML with collapsed release notes."""
    release_version = version or load_release_version()
    updated_date, scope_text, body_lines = split_policy_document(policy)
    body_html = render_markdown_blocks(body_lines)

    meta_parts = [f"Applies to Agent Continue v{escape(release_version)}"]
    if updated_date:
        meta_parts.append(f"Policy updated {escape(updated_date)}")
    meta_parts.append(f'<a href="{REPOSITORY}/blob/main/PRIVACY.md">Canonical PRIVACY.md source</a>')
    meta_line = " · ".join(meta_parts)

    release_notes_html = ""
    if scope_text:
        release_notes_html = (
            '\n<details class="release-notes" id="release-specific-privacy-notes">\n'
            "<summary>Release-specific privacy notes</summary>\n"
            '<p class="notes-lead">Historical release scope notes and compliance disclaimers preserved from <code>PRIVACY.md</code>:</p>\n'
            f"<p>{render_inline(scope_text)}</p>\n"
            "</details>"
        )

    return render_page("Privacy and Data Handling | Agent Continue", f"""<span class="eyebrow">PRIVACY &amp; DATA HANDLING · V{escape(release_version)}</span>
<h1>Privacy and <em class="brush-accent">Data Handling<svg class="brush-underline" viewBox="0 0 290 20" preserveAspectRatio="none" aria-hidden="true"><path d="M3 15Q131 -4 286 7 M46 16Q185 2 264 11"/></svg></em></h1>
<p class="meta">{meta_line}</p>
<section class="card" aria-labelledby="core-guarantees-heading">
<h2 id="core-guarantees-heading">Core Privacy Guarantees</h2>
<div class="guarantees-grid">
<div class="guarantee-item">
<div class="guarantee-title">Local-first processing &amp; storage</div>
<p class="guarantee-desc">Prompts, queues, templates, and imported files are parsed and stored locally in your browser profile (<code>chrome.storage.local</code>), with no cloud sync or developer database.</p>
</div>
<div class="guarantee-item">
<div class="guarantee-title">Zero developer telemetry</div>
<p class="guarantee-desc">No developer collection backend, third-party analytics, or automatic log uploads. Diagnostic exports save locally as JSON and are shared only if you choose.</p>
</div>
<div class="guarantee-item">
<div class="guarantee-title">Explicit user approval</div>
<p class="guarantee-desc">Nothing sends automatically on install. Prompts go only to your chosen ChatGPT, Gemini, or Claude conversation, and optional Windows tools require separate setup and consent.</p>
</div>
<div class="guarantee-item">
<div class="guarantee-title">Scoped, opt-in permissions</div>
<p class="guarantee-desc">Install-time site access is limited to <code>chatgpt.com</code>. Gemini, Claude, local Bridge loopback (<code>127.0.0.1</code>), native messaging, and installer downloads remain opt-in.</p>
</div>
</div>
</section>
<article id="privacy-content" class="policy-doc">
{body_html}{release_notes_html}
</article>
<footer class="page-footer" aria-label="Related links">
<a href="index.html">← Agent Continue Home</a>
<a href="{PORTFOLIO_SHOWCASE}">Case Study ↗</a>
<a href="{ENGINEERING_NOTES_INDEX}">Engineering Notes Index ↗</a>
<a href="{UNIVERSE}">3D Universe ↗</a>
<a href="{PORTFOLIO}">Portfolio →</a>
</footer>""", active_page="privacy.html")


def build_site(output_dir: Path) -> None:
    version = load_release_version()
    pages = {
        "index.html": render_index(version=version),
        "privacy.html": render_privacy((ROOT / "PRIVACY.md").read_text(encoding="utf-8"), version=version),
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
