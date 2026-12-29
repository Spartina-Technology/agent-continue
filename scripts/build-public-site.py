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
DIAGRAM = PORTFOLIO + "figures/agent-continue-architecture"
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
    f"{REPOSITORY}/releases/latest",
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
  --sheet: #fbfaf8;
  --paper: #fffefa;
  --ink: #1b1a18;
  --body: #33312d;
  --muted: #56534e;
  --line: #d4d0c8;
  --blue: #002fa7;
  --tint: #eef2fc;
  --serif: 'Newsreader', Georgia, 'Times New Roman', serif;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  background: var(--sheet);
  color: var(--body);
  font: 1.05rem/1.65 system-ui, -apple-system, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif;
  overflow-wrap: anywhere;
}
a { color: var(--blue); text-underline-offset: .21em; text-decoration-thickness: 1px; }
a:hover { text-decoration-thickness: 2px; }
:focus-visible { outline: 3px solid var(--blue); outline-offset: 4px; }
[id] { scroll-margin-block-start: 1rem; }
:where(h1,h2,h3):target { text-decoration: underline; text-decoration-color: #8ba5ec; text-underline-offset: .16em; }
.skip-link { position: absolute; inset: .6rem auto auto .6rem; z-index: 1; padding: .65rem 1rem; background: var(--paper); }
.skip-link:not(:focus) { clip-path: inset(50%); width: 1px; height: 1px; overflow: hidden; }
.site-header { border-bottom: 1px solid var(--line); }
.header-inner, main, .page-footer {
  width: min(70rem, 100% - 2 * clamp(1.1rem, 5vw, 4rem));
  margin-inline: auto;
}
.header-inner, .header-inner nav, .page-footer, .actions {
  display: flex; align-items: center; flex-wrap: wrap; gap: .25rem clamp(1rem, 2vw, 1.5rem);
}
.header-inner { justify-content: space-between; padding-block: .55rem; }
.header-inner a, .actions a, .page-footer a, .index a {
  display: inline-flex; align-items: center; min-height: 44px; max-width: 100%;
  font-size: .97rem; line-height: 1.4; font-weight: 550;
}
.header-inner a { color: var(--ink); text-decoration: none; }
.header-inner a[aria-current], .header-inner a:hover, .index a:hover { color: var(--blue); text-decoration: underline; }
.header-inner .brand { font: 600 1.3rem/1.2 var(--serif); letter-spacing: -.025em; }
h1, h2, h3, strong, dt { color: var(--ink); }
h1, h2 { font-family: var(--serif); text-wrap: balance; }
h1 { margin: .55rem 0 1.15rem; font-size: clamp(2.45rem, 6.1vw, 4.8rem); font-weight: 500; line-height: 1.02; letter-spacing: -.04em; }
.brush-accent { color: var(--blue); position: relative; display: inline-block; }
.brush-underline { position: absolute; inset: auto auto -.12em 0; width: 100%; height: .14em; fill: none; stroke: currentColor; stroke-width: 2.6; stroke-linecap: round; }
h2 { margin: 0 0 .75rem; font-size: clamp(1.65rem, 3vw, 2.18rem); font-weight: 550; line-height: 1.16; letter-spacing: -.022em; }
h3 { margin: 0; font-size: 1.12rem; line-height: 1.4; }
p { margin: .7rem 0; }
ul, ol { padding-left: 1.4rem; }
li { padding-left: .18rem; margin-block: .5rem; }
li::marker { color: var(--blue); font-weight: 600; }
code {
  font: .9em/1.5 ui-monospace, 'Cascadia Mono', Consolas, monospace;
  background: #f0eee9; color: var(--ink); border-radius: .18rem; padding: .08em .27em;
}
.intro {
  display: grid; grid-template-columns: minmax(0, 2.3fr) minmax(15rem, 1fr);
  align-items: start; gap: clamp(2rem, 5vw, 5rem); padding-block: clamp(2rem, 5vw, 4.65rem);
}
.version { margin: 0; font-size: .95rem; color: var(--muted); }
.lead { max-width: 54ch; font-size: clamp(1.12rem, 1.7vw, 1.3rem); line-height: 1.55; }
.route-picks {
  display: grid; grid-template-columns: repeat(3, minmax(0,1fr));
  margin: 1.15rem 0; padding: 0; gap: .7rem; list-style: none;
}
.route-picks li { margin: 0; }
.route-picks a {
  display: grid; grid-template-rows: auto auto 1fr; gap: .18rem;
  padding: .8rem; height: 100%; text-decoration: none; border-top: 2px solid var(--blue);
  background: var(--paper); font-size: .97rem; line-height: 1.4;
}
.route-picks svg { width: 2.75rem; height: 2.1rem; margin-bottom: .3rem; }
.route-picks span { color: var(--muted); font-size: .9rem; }
.route-picks a:is(:hover,:focus-visible) { background: var(--tint); }
.route-picks a:is(:hover,:focus-visible) b { text-decoration: underline; }
.actions { margin-top: 1.1rem; }
.actions .primary { padding: .7rem 1.1rem; background: var(--blue); color: white; border-radius: .28rem; text-decoration: none; }
.actions .primary:hover { text-decoration: underline; }
.index { padding-left: 1.4rem; border-left: 2px solid var(--blue); }
.index h2 { font-size: 1.32rem; margin-bottom: .45rem; }
.index a { display: flex; color: var(--blue); text-decoration: none; padding-block: .3rem; }
.index a::before { content: ""; margin-right: .7rem; width: .42rem; height: .42rem; flex: none; border: solid currentColor; border-width: 1px 1px 0 0; transform: rotate(45deg); }
.guide, .policy-doc { max-width: 52rem; margin-inline: auto; }
.guide > section, .policy-doc h2 { border-top: 1px solid var(--line); padding-top: clamp(1.6rem, 3vw, 2.5rem); }
.guide > section { padding-bottom: clamp(1.6rem, 3vw, 2.5rem); }
.guide > section:last-child { padding-bottom: 0; }
.guide > section > :last-child, .comparison p { margin-bottom: 0; }
.comparison, .guarantees {
  display: grid; gap: 1rem 2rem; grid-template-columns: repeat(2, minmax(0, 1fr));
  margin-block: 1.4rem; padding: clamp(1rem, 2.3vw, 1.6rem); background: var(--tint);
}
.comparison p, .guarantees p { font-size: 1rem; line-height: 1.58; margin: .45rem 0 0; }
.comparison code, .guarantees code { background: var(--paper); }
.diagram-card { margin: 1.25rem 0; padding: .95rem 1.05rem; border: 1px solid var(--line); border-radius: .38rem; background: var(--paper); }
.diagram-card svg { display: block; width: 100%; height: auto; }
.diagram-card dl { display: none; }
.diagram-card figcaption { margin-top: .55rem; font-size: .9rem; color: var(--muted); line-height: 1.45; }
/* Below the diagram's native width, let the steps wrap instead of shrinking its labels. */
@media (max-width: 56rem) {
  .diagram-card svg { display: none; }
  .diagram-card dl { display: grid; gap: .65rem; margin: 0; font-size: 1rem; line-height: 1.5; }
  .diagram-card dl div { border-left: 3px solid var(--blue); background: var(--tint); padding: .55rem .75rem; }
  .diagram-card dl .ready { border-color: #155e4a; background: #edf6f3; }
  .diagram-card dl .wait { border-color: #7d5612; background: #fbf5e8; }
}
.checks { margin-block: 1.2rem; }
.checks div { display: grid; grid-template-columns: 12rem minmax(0, 1fr); gap: .3rem 1rem; padding-block: .85rem; border-block-start: 1px solid var(--line); }
.checks div:last-child { border-block-end: 1px solid var(--line); }
dt, summary { font-weight: 650; }
dd { margin: 0; }
details { margin: 1rem 0; padding: .35rem 1.1rem; border: 1px solid var(--line); background: var(--paper); }
summary { color: var(--blue); min-height: 44px; cursor: pointer; padding-block: .48rem; }
summary:hover { text-decoration: underline; text-underline-offset: .21em; }
details[open] { padding-bottom: .65rem; }
.policy-doc { margin-top: 2rem; }
.policy-doc h2 { margin-top: 2rem; }
.policy-doc h3 { margin-top: 1.25rem; }
.table-wrap { margin-block: 1.25rem; }
table { width: 100%; border-collapse: collapse; font-size: .98rem; line-height: 1.55; }
th, td { padding: .85rem 1rem; border-bottom: 1px solid var(--line); text-align: left; vertical-align: top; }
th { font-weight: 600; color: var(--ink); }
thead th { background: var(--tint); }
tbody th { width: 30%; }
.page-footer { gap: .3rem 1.35rem; border-top: 1px solid var(--line); padding: 1.1rem 0 2rem; margin-top: 3rem; }
.page-footer a { color: var(--muted); }
.page-footer a:first-child { color: var(--blue); margin-right: auto; }
@media (max-width: 51rem) {
  .intro { grid-template-columns: minmax(0, 1fr); gap: 1.6rem; }
  .index { padding-left: 1rem; }
  .index-links { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(13rem, 100%), 1fr)); gap: 0 .9rem; }
  .header-inner { gap: 0 1rem; }
}
@media (max-width: 40rem) {
  body { font-size: 1rem; }
  .header-inner nav { width: 100%; justify-content: space-between; gap: .1rem .65rem; }
  .header-inner nav a { font-size: clamp(.8rem, 3.62vw, .95rem); }
  .intro { padding-block: 1.3rem; gap: 1rem; }
  .route-picks { gap: .32rem; }
  .route-picks a { padding: .55rem .28rem; font-size: .9rem; }
  .route-picks span { font-size: .84rem; }
  .route-picks b { text-wrap: balance; }
  .actions { gap: .12rem .7rem; }
  .actions .primary { padding-inline: .65rem; }
  .header-inner a, .actions a, .index a, .page-footer a { font-size: .95rem; }
  .comparison, .guarantees, .checks div { grid-template-columns: minmax(0, 1fr); }
  .comparison > div + div, .guarantees > div + div { border-top: 1px solid #c5cfe9; padding-top: 1rem; }
  .table-wrap :is(table, tbody, tr, th, td) { display: block; width: 100%; }
  thead { position: absolute; clip-path: inset(50%); width: 1px; height: 1px; overflow: hidden; }
  tbody th { padding: .7rem .85rem; background: var(--tint); border: 0; }
  tbody td { padding: .7rem .85rem 1.1rem; border: 0; }
}
@media (max-width: 23rem) {
  .header-inner nav { display: grid; grid-template-columns: 1fr 1fr; }
  .route-picks { grid-template-columns: 1fr; }
  .route-picks a { grid-template-columns: auto 1fr; grid-template-rows: auto auto; column-gap: .7rem; }
  .route-picks svg { grid-row: 1 / 3; align-self: center; margin: 0; }
}
@media print {
  .skip-link, .site-header, .index, .page-footer { display: none; }
  .intro { display: block; padding: 0; }
  main { width: 100%; }
  a { color: inherit; }
  h1, h2, h3, th { break-after: avoid; }
  details > * { display: block; }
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
            head_html = "".join(f'<th scope="col" role="columnheader">{render_inline(cell, root=root)}</th>' for cell in headers)
            body_rows = []
            for row in rows:
                cells = [render_inline(cell, root=root) for cell in row]
                row_title = f'<th scope="row" role="rowheader">{cells[0]}</th>'
                values = "".join(f'<td role="cell">{cell}</td>' for cell in cells[1:])
                body_rows.append(f'<tr role="row">{row_title}{values}</tr>')
            blocks.append(
                '<div class="table-wrap"><table role="table">'
                f'<thead role="rowgroup"><tr role="row">{head_html}</tr></thead>'
                f"""<tbody role="rowgroup">{''.join(body_rows)}</tbody>"""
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
<a class="skip-link" href="#main-content">Skip to content</a>
<header class="site-header">
<div class="header-inner">
<a class="brand" href="{REPOSITORY}">Spartina Technology</a>
<nav aria-label="Documentation">
<a href="index.html"{home_current}>Agent Continue</a>
<a href="privacy.html"{privacy_current}>Privacy</a>
<a href="{PORTFOLIO_SHOWCASE}">Project case</a>
<a href="{PORTFOLIO}">Portfolio →</a>
</nav>
</div>
</header>
<main id="main-content" tabindex="-1">
{content}
</main>
<footer class="page-footer" aria-label="Related links">
<a href="#main-content">Back to top</a>
<a href="{AGENT_CONTINUE_NOTE}">How the six checks work</a>
<a href="{ENGINEERING_NOTES_INDEX}">Engineering notes</a>
<a href="{UNIVERSE}">Project map</a>
<a href="{PORTFOLIO}">Zhentong Ye’s portfolio</a>
</footer>
</body>
</html>
"""


BRUSH = '<svg class="brush-underline" viewBox="0 0 290 20" preserveAspectRatio="none" aria-hidden="true"><path d="M3 15Q131 -4 286 7 M46 16Q185 2 264 11"/></svg>'

SCHEDULER_SVG = """<figure class="diagram-card">
<svg viewBox="0 0 760 212" role="img" aria-label="Five ready chats entering three concurrent dispatch slots with a 1.2 second per-origin guard">
  <rect x="0" y="0" width="760" height="212" rx="6" fill="#fffefa"/>
  <text x="16" y="24" font-size="12" font-weight="700" fill="#56534e">ACTIVE DISPATCH SLOTS (MAX 3 CONCURRENT · UP TO 8 BOUND TABS)</text>
  <rect x="16" y="36" width="232" height="62" rx="6" fill="#edf6f3" stroke="#155e4a" stroke-width="1.5"/>
  <text x="28" y="57" font-size="12" font-weight="700" fill="#155e4a">Slot 1 · Dispatched (t = 0.0s)</text>
  <text x="28" y="79" font-size="14" font-weight="600" fill="#1b1a18">ChatGPT A · chatgpt.com</text>
  <rect x="264" y="36" width="232" height="62" rx="6" fill="#edf6f3" stroke="#155e4a" stroke-width="1.5"/>
  <text x="276" y="57" font-size="12" font-weight="700" fill="#155e4a">Slot 2 · Dispatched (t = 0.0s)</text>
  <text x="276" y="79" font-size="14" font-weight="600" fill="#1b1a18">Gemini · gemini.google.com</text>
  <rect x="512" y="36" width="232" height="62" rx="6" fill="#edf6f3" stroke="#155e4a" stroke-width="1.5"/>
  <text x="524" y="57" font-size="12" font-weight="700" fill="#155e4a">Slot 3 · Dispatched (t = 0.0s)</text>
  <text x="524" y="79" font-size="14" font-weight="600" fill="#1b1a18">Claude · claude.ai</text>
  <line x1="16" y1="116" x2="744" y2="116" stroke="#d4d0c8" stroke-dasharray="4 4"/>
  <text x="16" y="138" font-size="12" font-weight="700" fill="#7d5612">QUEUED BEHIND 1.2s SAME-ORIGIN COOLDOWN (chatgpt.com)</text>
  <rect x="16" y="150" width="350" height="48" rx="6" fill="#fbf5e8" stroke="#c9a66b" stroke-width="1.4"/>
  <text x="28" y="171" font-size="13" font-weight="600" fill="#1b1a18">ChatGPT B (chatgpt.com)</text>
  <text x="28" y="189" font-size="12" fill="#7d5612">Waits ≥ 1.2s + next free slot</text>
  <rect x="394" y="150" width="350" height="48" rx="6" fill="#fbf5e8" stroke="#c9a66b" stroke-width="1.4"/>
  <text x="406" y="171" font-size="13" font-weight="600" fill="#1b1a18">OpenAI Your Dot (chatgpt.com)</text>
  <text x="406" y="189" font-size="12" fill="#7d5612">Shares origin with ChatGPT A &amp; B</text>
</svg>
<dl>
  <div class="ready"><dt>3 slots in use · 0.0 s</dt>
    <dd>ChatGPT A, Gemini and Claude start together on three different sites.</dd></div>
  <div class="wait"><dt>2 tabs waiting · at least 1.2 s</dt>
    <dd>ChatGPT B and Your Dot share A’s origin. The next dispatch needs both a free slot and the end of the cooldown.</dd></div>
</dl>
<figcaption>Distinct origins start together; tabs sharing <code>chatgpt.com</code> queue cleanly behind the 1.2-second spacing guard.</figcaption>
</figure>"""

BRIDGE_SVG = """<figure class="diagram-card">
<svg viewBox="0 0 760 176" role="img" aria-label="Request path from Browser through Windows Bridge L1 to L6 checks to Local Tools and Self-Healing SSH Linux route">
  <rect x="0" y="0" width="760" height="176" rx="6" fill="#fffefa"/>
  <rect x="14" y="40" width="154" height="96" rx="6" fill="#eef2fc" stroke="#002fa7" stroke-width="1.6"/>
  <text x="26" y="66" font-size="12" font-weight="700" fill="#002fa7">L1 · BROWSER / WEB</text>
  <text x="26" y="88" font-size="13" font-weight="600" fill="#1b1a18">ChatGPT · Dot</text>
  <text x="26" y="106" font-size="13" font-weight="600" fill="#1b1a18">Gemini · Claude</text>
  <text x="26" y="124" font-size="11" fill="#56534e">Tunnel or HTTPS relay</text>
  <polyline points="168,88 206,88" fill="none" stroke="#002fa7" stroke-width="2"/>
  <polygon points="199,83 208,88 199,93" fill="#002fa7"/>
  <rect x="210" y="24" width="214" height="128" rx="6" fill="#fffefa" stroke="#1b1a18" stroke-width="1.6"/>
  <text x="224" y="48" font-size="12" font-weight="700" fill="#1b1a18">L2–L6 · WINDOWS BRIDGE</text>
  <text x="224" y="70" font-size="12" fill="#155e4a">L2 /readyz → 200 (ports 39140..50)</text>
  <text x="224" y="90" font-size="12" fill="#9e3b28">L4 /ext/status → 403 if key stale</text>
  <text x="224" y="110" font-size="12" fill="#7d5612">L6 Kill Switch → 423 when paused</text>
  <text x="224" y="132" font-size="11" fill="#56534e">DPAPI key custody + workspace gate</text>
  <polyline points="424,62 472,62" fill="none" stroke="#155e4a" stroke-width="2"/>
  <polygon points="465,57 474,62 465,67" fill="#155e4a"/>
  <polyline points="424,118 472,118" fill="none" stroke="#002fa7" stroke-width="2"/>
  <polygon points="465,113 474,118 465,123" fill="#002fa7"/>
  <rect x="476" y="26" width="270" height="58" rx="6" fill="#edf6f3" stroke="#155e4a" stroke-width="1.5"/>
  <text x="490" y="49" font-size="12" font-weight="700" fill="#155e4a">LOCAL WINDOWS MCP HOST</text>
  <text x="490" y="69" font-size="12" fill="#1b1a18">File · Shell · PTY · Optional UIA</text>
  <rect x="476" y="94" width="270" height="60" rx="6" fill="#eef2fc" stroke="#002fa7" stroke-width="1.5"/>
  <text x="490" y="117" font-size="12" font-weight="700" fill="#002fa7">SELF-HEALING SSH SUPERVISOR</text>
  <text x="490" y="137" font-size="12" fill="#1b1a18">Auto-reconnecting jump to Linux GPU</text>
</svg>
<dl>
  <div><dt>L1 · Browser</dt><dd>ChatGPT, Your Dot, Gemini or Claude connects through a tunnel or HTTPS relay.</dd></div>
  <div><dt>L2–L6 · Windows Bridge</dt><dd>Check the listener (200), stale key (403) and pause state (423). The Bridge protects keys with DPAPI and checks workspace access.</dd></div>
  <div class="ready"><dt>Local route · Windows</dt><dd>Use files, a shell, a PTY or optional desktop automation.</dd></div>
  <div><dt>Remote route · Linux</dt><dd>The SSH supervisor reconnects to the GPU host.</dd></div>
</dl>
<figcaption>A local <code>200</code> on <code>/readyz</code> only proves L2 is listening; identity (<code>403</code>), operator pause (<code>423</code>), and remote SSH stay separate boundaries.</figcaption>
</figure>"""

TOOLS_SVG = """<figure class="diagram-card">
<svg viewBox="0 0 760 96" role="img" aria-label="26 Windows Bridge tools split into 18 core background-capable tools and 8 opt-in unlocked-desktop tools">
  <rect x="0" y="0" width="760" height="96" rx="6" fill="#fffefa"/>
  <rect x="14" y="16" width="500" height="64" rx="6" fill="#edf6f3" stroke="#155e4a" stroke-width="1.5"/>
  <text x="28" y="41" font-size="13" font-weight="700" fill="#155e4a">18 Core Tools (69%) · Works While Screen Is Locked</text>
  <text x="28" y="63" font-size="12" fill="#1b1a18">File read/write · PowerShell · PTY sessions · Self-healing OpenSSH (PC awake)</text>
  <rect x="526" y="16" width="220" height="64" rx="6" fill="#fbf5e8" stroke="#7d5612" stroke-width="1.5"/>
  <text x="538" y="41" font-size="13" font-weight="700" fill="#7d5612">8 Desktop Tools (31%)</text>
  <text x="538" y="63" font-size="12" fill="#1b1a18">Screen &amp; clicks · Unlocked + opt-in</text>
</svg>
<dl>
  <div class="ready"><dt>18 core tools · 69%</dt><dd>Files, PowerShell, PTY sessions and OpenSSH work while the PC is awake and locked.</dd></div>
  <div class="wait"><dt>8 desktop tools · 31%</dt><dd>Screen access and clicks require an unlocked desktop and explicit opt-in.</dd></div>
</dl>
</figure>"""


def render_index(version: str | None = None) -> str:
    release_version = version or load_release_version()
    return render_page("Agent Continue · Browser scheduler and Windows Bridge", f"""<div class="intro">
<div>
<p class="version">Open source · v{escape(release_version)}</p>
<h1 id="ac-hero-title">Agent <em class="brush-accent">Continue{BRUSH}</em></h1>
<p class="lead">Schedule prompts in ChatGPT (including OpenAI Your Dot), Gemini and Claude. Add the Windows Bridge for local files and commands.</p>
<ol class="route-picks" aria-label="Choose a task">
  <li><a href="#ac-sub-title"><svg viewBox="0 0 52 38" fill="none" aria-hidden="true"><path d="M20 4h28v20M12 10h29v20" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><rect x="4" y="16" width="30" height="19" rx="3" fill="var(--tint)" stroke="currentColor" stroke-width="2"/><path d="M9 23h18M9 28h11" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg><b>Queue a prompt</b><span>Browser only</span></a></li>
  <li><a href="#ac-arch-title"><svg viewBox="0 0 52 38" fill="none" aria-hidden="true"><rect x="5" y="4" width="42" height="30" rx="3" fill="var(--tint)" stroke="currentColor" stroke-width="2"/><path d="M6 11h40M12 17l5 5-5 5m10 0h10" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg><b>Run a command</b><span>Windows Bridge</span></a></li>
  <li><a href="#ac-steps-title"><svg viewBox="0 0 52 38" fill="none" aria-hidden="true"><path d="M9 3h22l9 9v22H9ZM31 3v10h9M15 13h9M15 20h9" fill="var(--tint)" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><circle cx="38" cy="26" r="11" fill="#edf6f3" stroke="#155e4a" stroke-width="2"/><path d="m33 26 4 4 6-8" stroke="#155e4a" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg><b>Verify a read</b><span>Match the marker</span></a></li>
</ol>
<div class="actions">
<a class="primary" href="{REPOSITORY}/blob/main/README.md">Installation guide</a>
<a lang="zh-Hans" href="{REPOSITORY}/blob/main/README.zh-CN.md">中文指南</a>
<a href="{REPOSITORY}/releases/latest">Latest release</a>
</div>
</div>
<nav class="index" aria-labelledby="guide-index">
<h2 id="guide-index">In this guide</h2>
<div class="index-links">
<a href="#ac-sub-title">Schedule prompts</a>
<a href="#ac-arch-title">Connect Windows</a>
<a href="#ac-steps-title">Diagnose a connection</a>
<a href="#ac-tools-title">Work with a locked PC</a>
<a href="#support">Get support</a>
</div>
</nav>
</div>
<div class="guide">
<section aria-labelledby="ac-sub-title">
<h2 id="ac-sub-title">Why do two of five chats wait?</h2>
<p>The browser extension schedules prompts across up to eight chat tabs in Chrome, Edge and Firefox (English and Simplified Chinese) with no Windows software required. At most three scheduled dispatches run concurrently, and attempts on the same web origin stay at least 1.2 seconds apart.</p>
{SCHEDULER_SVG}
<div class="comparison">
<div><h3>Three can start</h3>
<p>In this example, ChatGPT A, Gemini and Claude each get a slot. They run on three different sites.</p></div>
<div><h3>Two wait</h3>
<p>ChatGPT B and Your Dot share <code>chatgpt.com</code> with A.
Only one advances after the 1.2-second interval and a free slot.</p></div>
</div>
<p>A slot records a scheduling decision. Quiet hours can still delay the prompt. Check the chat before you send it again.</p>
<div class="actions">
<a href="{REPOSITORY}/blob/main/tests/task-pool-tests.mjs">Scheduler test</a>
<a href="{REPOSITORY}/blob/main/docs/ENGINEERING-BLOG.md">Worked example</a>
</div>
</section>
<section aria-labelledby="ac-arch-title">
<h2 id="ac-arch-title">How does a file request reach Windows?</h2>
<p>For a local log, the request stops at the Windows PC. For a log on Linux, the Bridge opens a separate Secure Shell (SSH) connection.</p>
{BRIDGE_SVG}
<ol>
<li><strong>Pair the Windows Bridge.</strong> Enter a one-time pairing code to link the extension to the local daemon.</li>
<li><strong>Select a transport.</strong> ChatGPT and Your Dot can use the OpenAI tunnel, while clients such as Claude can use a persistent HTTPS relay.</li>
<li><strong>Scope workspace &amp; SSH access.</strong> Grant access to the directory you need. For a remote log, check the selected Linux host as well.</li>
</ol>
<p><a href="{DIAGRAM}.html">Trace a request in the interactive diagram</a> (independent of your PC’s live status).</p>
<div class="actions" role="group" aria-label="Diagram files">
<a href="{DIAGRAM}.excalidraw">Excalidraw source</a>
<a href="{DIAGRAM}.drawio">Draw.io source</a>
<a href="{DIAGRAM}.svg">Static SVG</a>
</div>
</section>
<section aria-labelledby="ac-steps-title">
<h2 id="ac-steps-title">The Bridge replies. Can the assistant read a file?</h2>
<p>The extension can detect a disconnected Bridge. Its six diagnostic checks (L1–L6) help locate the problem.
A reply from the local app tells you it is running. The next check is whether this assistant can open the file.</p>
<dl class="checks">
<div><dt>Browser and device</dt><dd>Check site access and whether the app is running.
If the browser cannot reach the app, first check its local address.</dd></div>
<div><dt>Route and identity</dt><dd>A tunnel or relay can be available while the app rejects the caller.
Check the selected connection and pairing. A missing status report alone does not mean the key expired.</dd></div>
<div><dt>Tools and revocation</dt><dd>Check the tools available to that client and look for an active pause or revoked access.
Leave an intentional pause in place.</dd></div>
</dl>
<details><summary>What the local self-test checks</summary>
<p>On an active Bridge, <code>POST /ext/self-test</code> checks an echo and a Windows status reply.
It also checks that the app rejects an unauthorized request (<code>401</code>),
an unknown session (<code>404</code>) and a tool call during a pause (<code>423</code>).
These are expected responses to the test requests. A Bridge already on pause stays paused.</p>
<p><a href="{REPOSITORY}/blob/main/bridge/bridge.test.mjs">Read the self-test cases</a></p>
</details>
<p>To check the client itself, choose <strong>Verify client read</strong> if your version offers it.
Create a temporary file in one authorized directory and ask the intended client to read it once.
Confirm that you saw its reply and that the returned marker matches in the local panel.
Test ChatGPT and Dot separately with fresh files. Check a remote SSH connection separately too.</p>
<div class="actions">
<a href="{REPOSITORY}/blob/main/bridge/README.md#workspace-read-check">Workspace read check</a>
<a href="{REPOSITORY}/blob/main/docs/TROUBLESHOOTING.md">Troubleshooting guide</a>
</div>
</section>
<section aria-labelledby="ac-tools-title">
<h2 id="ac-tools-title">What works when Windows is locked?</h2>
<p>Your policy controls all 26 tools. Locking the screen changes which ones can run.</p>
{TOOLS_SVG}
<div class="comparison">
<div><h3>18 core tools</h3>
<p>Authorized shell, file, terminal and SSH calls keep running with the screen locked while the PC stays awake.</p></div>
<div><h3>8 optional desktop tools</h3>
<p>Screenshots and UI clicks require an unlocked desktop. You can turn these controls off while keeping file and SSH tools active.</p></div>
</div>
<p>Before granting access, review <a href="privacy.html">what the extension and Bridge store and send</a>.</p>
</section>
<section aria-labelledby="support">
<h2 id="support">Versions and support</h2>
<p>The version above identifies the source. Check the version running on your device before comparing it with
the <a href="{REPOSITORY}/blob/main/CHANGELOG.md">release history</a>.
Check the Bridge package against the checksum published with its release.</p>
<p><a href="{REPOSITORY}/issues">GitHub issues</a> and their attachments are public.
Use a made-up example and remove private paths, keys and conversation links before sharing.</p>
<div class="actions">
<a href="{REPOSITORY}">Source code</a>
<a href="mailto:{EMAIL}">Email Zhentong Ye</a>
<a href="{LINKEDIN}">LinkedIn</a>
</div>
</section>
</div>""")


def render_privacy(policy: str, version: str | None = None) -> str:
    """Render PRIVACY.md as structured, XSS-safe HTML with collapsed release notes."""
    release_version = version or load_release_version()
    updated_date, scope_text, body_lines = split_policy_document(policy)
    body_html = render_markdown_blocks(body_lines)
    meta_line = f"Applies to Agent Continue v{escape(release_version)}"
    if updated_date:
        meta_line += f' · <span style="white-space: nowrap">Updated {escape(updated_date)}</span>'

    release_notes_html = ""
    if scope_text:
        release_notes_html = (
            '\n<details class="release-notes" id="release-specific-privacy-notes">\n'
            "<summary>Release-specific privacy notes</summary>\n"
            f"<p>{render_inline(scope_text)}</p>\n"
            "</details>"
        )

    # Only expose links that exist in the current policy. Synthetic or future
    # versions of PRIVACY.md may have different headings.
    shortcuts = (
        ("stored-data", "Stored data"),
        ("windows-transport-and-runtime-credentials", "Windows credentials"),
        ("permissions", "Permissions"),
        ("pause-and-deletion", "Pause and deletion"),
        ("developer-and-support", "Support"),
    )
    headings = {slugify_heading(line[3:]) for line in body_lines if line.startswith("## ")}
    policy_links = "".join(
        f'<a href="#{slug}">{label}</a>\n' for slug, label in shortcuts if slug in headings
    )
    return render_page("Privacy and data handling · Agent Continue", f"""<div class="intro">
<div>
<p class="version">{meta_line}</p>
<h1 id="ac-priv-title">Privacy and data <em class="brush-accent">handling{BRUSH}</em></h1>
<p class="lead">Your queue stays in this browser profile. When you send a prompt,
the service you chose receives it. Windows tools can also return file contents to that conversation.</p>
<div class="actions">
<a class="primary" href="#privacy-content">Read the full policy</a>
<a href="{REPOSITORY}/blob/main/PRIVACY.md">Source on GitHub</a>
</div>
</div>
<nav class="index" aria-labelledby="policy-index">
<h2 id="policy-index">In this policy</h2>
<div class="index-links">
<a href="#core-guarantees-heading">Overview</a>
{policy_links}</div>
</nav>
</div>
<div class="guide">
<section aria-labelledby="core-guarantees-heading">
<h2 id="core-guarantees-heading">Core privacy guarantees</h2>
<div class="guarantees">
<div><h3>Local storage</h3>
<p>The extension parses imported files locally. It saves prompts, queues and templates in your browser profile.
Hidden text remains readable to the extension.</p></div>
<div><h3>No automatic reports to the developer</h3>
<p>There is no developer collection server or third-party analytics.
Exporting diagnostic logs creates a local file. You choose whether to share it.</p></div>
<div><h3>You choose where to send</h3>
<p>Scheduling starts when you start a task. Prompts go to the conversation you select.
Connecting to the Windows app and authorizing an assistant to use its tools are separate decisions.</p></div>
<div><h3>Optional permissions</h3>
<p>Site access starts with <code>chatgpt.com</code>. Gemini, Claude, the local Bridge, native messaging,
installer downloads and keeping the PC awake require additional permission.</p></div>
</div>
<p>The extension can store a temporary pairing code and a local connection token.
Some clients ask for an operator PIN to approve a connection. Keep the Windows runtime key in a protected file on the PC.
See the policy below for what remains after you clear browser data.</p>
</section>
</div>
<article id="privacy-content" class="policy-doc" aria-label="Full privacy policy">
{body_html}{release_notes_html}
</article>""", active_page="privacy.html")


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
