#!/usr/bin/env python3
"""Verify release version parity, retired doc references, and synced MCP payload SHA-256."""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import sys


ROOT = Path(__file__).resolve().parents[1]
STALE_VERSION_RE = re.compile(r"\b(?:2\.2\.0|4\.1\.\d+|4\.1\.x)\b")


def read_text(rel_path: str) -> str:
    path = ROOT / rel_path
    if not path.is_file():
        raise FileNotFoundError(f"Missing expected file: {rel_path}")
    return path.read_text(encoding="utf-8")


def check_flat_mcp(root: Path) -> list[str]:
    """Reconstruct the one permitted import rewrite independently of the builder."""
    name = "windows-full-mcp.mjs"
    bootstrap = root / "native/bootstrap"
    try:
        source = (root / "native/desktop-commander" / name).read_bytes()
        guard = (root / "bridge/mcp-security.mjs").read_bytes()
        payload = (bootstrap / "payload" / name).read_bytes()
        manifest = json.loads((bootstrap / "payload-manifest.json").read_bytes())
    except (OSError, ValueError):
        return ["Missing or unreadable MCP inputs; run prepareCompatibilityPayload before checking parity"]
    specifier = b"../../bridge/mcp-security.mjs"
    if not guard or source.count(specifier) != 1 or b"\n} from '" + specifier + b"';" not in source:
        return ["Unexpected Windows MCP guard import or empty guard"]
    expected = source.replace(specifier, b"data:text/javascript;base64," + base64.b64encode(guard))
    if payload != expected:
        return ["Flat MCP bytes differ from the current source and embedded guard"]
    files = manifest.get("files") if isinstance(manifest, dict) else None
    if not isinstance(files, list) or not all(isinstance(row, dict) for row in files):
        return ["Invalid MCP payload manifest"]
    rows = [row for row in files if row.get("path") == name]
    if rows != [{"path": name, "bytes": len(expected), "sha256": hashlib.sha256(expected).hexdigest()}]:
        return ["Missing, duplicate or mismatched Windows MCP manifest entry"]
    return []


def check_dist_bootstrapper(root: Path) -> list[str]:
    """Verify dist/install-bridge.ps1 is the pure-ASCII bootstrapper, not Install-WindowsBridge.ps1."""
    dist_path = root / "dist/install-bridge.ps1"
    src_path = root / "bridge/install-bridge.ps1"
    inner_path = root / "bridge/Install-WindowsBridge.ps1"
    errors: list[str] = []
    if not dist_path.is_file():
        return ["dist/install-bridge.ps1 is missing"]
    try:
        dist_bytes = dist_path.read_bytes()
        src_bytes = src_path.read_bytes()
        inner_bytes = inner_path.read_bytes()
    except OSError as exc:
        return [f"Failed reading bootstrapper files for --check-dist: {exc}"]
    if dist_bytes == inner_bytes:
        errors.append("dist/install-bridge.ps1 matches bridge/Install-WindowsBridge.ps1 (swapped installer asset)")
    if dist_bytes != src_bytes:
        errors.append(
            f"dist/install-bridge.ps1 is not byte-equal to bridge/install-bridge.ps1 "
            f"(dist={len(dist_bytes)} B, bridge={len(src_bytes)} B)"
        )
    if dist_bytes.startswith(b"\xef\xbb\xbf"):
        errors.append("dist/install-bridge.ps1 must not contain a UTF-8 BOM")
    non_ascii = [b for b in dist_bytes if b > 0x7F]
    if non_ascii:
        errors.append(f"dist/install-bridge.ps1 must be pure 7-bit ASCII (found {len(non_ascii)} non-ASCII bytes)")
    if not dist_bytes.startswith(b"<#"):
        errors.append("dist/install-bridge.ps1 must start with '<#'")
    if b"Stage-BridgeGuardedBundle" not in dist_bytes:
        errors.append("dist/install-bridge.ps1 is missing Stage-BridgeGuardedBundle")
    if dist_bytes.lstrip().startswith(b"# AgentContinue-BridgeBundle-Capability:") or re.search(
        rb"(?m)^[ \t]*# AgentContinue-BridgeBundle-Capability:", dist_bytes
    ):
        errors.append("dist/install-bridge.ps1 must not declare a '# AgentContinue-BridgeBundle-Capability:' header")
    return errors


def check_parity(expected: str | None = None, check_dist: bool = False) -> list[str]:
    """Return a list of parity errors; empty list means clean parity."""
    errors: list[str] = []

    manifest = json.loads(read_text("manifest.json"))
    manifest_version = str(manifest.get("version", ""))
    target = expected or manifest_version
    if not target:
        errors.append("manifest.json is missing a non-empty version")
        return errors

    if manifest_version != target:
        errors.append(f"manifest.json: expected {target!r}, found {manifest_version!r}")

    package = json.loads(read_text("package.json"))
    pkg_version = str(package.get("version", ""))
    if pkg_version != target:
        errors.append(f"package.json: expected {target!r}, found {pkg_version!r}")

    lock = json.loads(read_text("package-lock.json"))
    lock_top = str(lock.get("version", ""))
    lock_root = str(lock.get("packages", {}).get("", {}).get("version", ""))
    if lock_top != target or lock_root != target:
        errors.append(
            f"package-lock.json: expected {target!r}, found top={lock_top!r}, root={lock_root!r}"
        )

    constant_checks = [
        (
            "config.js",
            r"export\s+const\s+BUNDLE_VERSION\s*=\s*['\"]([^'\"]+)['\"]",
            "BUNDLE_VERSION",
        ),
        (
            "bridge/streamable-http-server.mjs",
            r"const\s+BRIDGE_VERSION\s*=\s*['\"]([^'\"]+)['\"]",
            "BRIDGE_VERSION",
        ),
        (
            "bridge/upstream-mcp-federation.mjs",
            r"const\s+MCP_CLIENT_INFO\s*=\s*Object\.freeze\(\{[^}]*version:\s*['\"]([^'\"]+)['\"]",
            "MCP_CLIENT_INFO.version",
        ),
        (
            "native/desktop-commander/windows-full-mcp.mjs",
            r"export\s+const\s+SERVER_VERSION\s*=\s*['\"]([^'\"]+)['\"]",
            "SERVER_VERSION",
        ),
        (
            "bridge/Install-WindowsBridge.ps1",
            r"\[string\]\$Version\s*=\s*['\"]([^'\"]+)['\"]",
            "Install-WindowsBridge.ps1 default $Version",
        ),
        (
            "bridge/Install-WindowsBridge.ps1",
            r"Publish-BridgeImmutableRelease\b[^\n]*?-Version\s+['\"]([^'\"]+)['\"]",
            "Install-WindowsBridge.ps1 -Version call",
        ),
    ]
    for rel_path, pattern, label in constant_checks:
        text = read_text(rel_path)
        matches = re.findall(pattern, text)
        if not matches:
            errors.append(f"{rel_path}: missing {label}")
        elif any(val != target for val in matches):
            errors.append(f"{rel_path} ({label}): expected {target!r}, found {matches!r}")

    rm_text = read_text("bridge/release-manager.mjs")
    rm_matches = re.findall(r"(?:version\s*=\s*|version\s*\|\|\s*)['\"](\d+\.\d+\.\d+)['\"]", rm_text)
    if not rm_matches:
        errors.append("bridge/release-manager.mjs: missing default version constants")
    elif any(val != target for val in rm_matches):
        errors.append(
            f"bridge/release-manager.mjs: expected all default versions == {target!r}, found {rm_matches!r}"
        )

    changelog = read_text("CHANGELOG.md")
    if not re.search(rf"^## \[{re.escape(target)}\]", changelog, re.M):
        errors.append(f"CHANGELOG.md: missing ## [{target}] section heading")

    ver_re = re.escape(target)
    doc_markers = [
        ("README.md", f"agent-continue-{target}.zip", f"release link agent-continue-{target}.zip"),
        ("README.md", f"Version-v{target}", f"badge Version-v{target}"),
        ("README.zh-CN.md", f"agent-continue-{target}.zip", f"release link agent-continue-{target}.zip"),
        ("README.zh-CN.md", f"Version-v{target}", f"badge Version-v{target}"),
        ("LOAD-UNPACKED.md", f"agent-continue-{target}.zip", f"Chrome/Edge ZIP agent-continue-{target}.zip"),
        ("LOAD-UNPACKED.md", f"agent-continue-{target}-firefox.zip", f"Firefox ZIP agent-continue-{target}-firefox.zip"),
        ("popup.html", f"V{target}", f"popup hero badge V{target}"),
        ("docs/assets/hero-light.svg", f"V{target}", f"hero badge V{target}"),
        ("docs/assets/hero-dark.svg", f"V{target}", f"hero badge V{target}"),
        ("docs/figures/agent-continue-architecture.drawio", f"v{target}", f"diagram title v{target}"),
        ("docs/figures/agent-continue-transport-recovery.drawio", f"v{target}", f"diagram title v{target}"),
        ("docs/figures/agent-continue-l1-l6-selftest.drawio", f"v{target}", f"L1-L6 diagram title v{target}"),
        ("docs/STORE-LISTING.en.md", f"**{target}**", f"Store listing version **{target}**"),
    ]
    for rel_path, substring, label in doc_markers:
        text = read_text(rel_path)
        if not re.search(re.escape(substring), text, re.IGNORECASE):
            errors.append(f"{rel_path}: missing {label}")

    try:
        site_builder = runpy.run_path(str(ROOT / "scripts/build-public-site.py"))
        site_version = site_builder["load_release_version"](ROOT)
        if site_version != target:
            errors.append(f"scripts/build-public-site.py: expected {target!r}, loaded {site_version!r}")
        else:
            index_html = site_builder["render_index"](version=site_version)
            privacy_html = site_builder["render_privacy"](read_text("PRIVACY.md"), version=site_version)
            if not re.search(rf"\bv{re.escape(target)}\b", index_html, re.IGNORECASE):
                errors.append(f"scripts/build-public-site.py: rendered index.html missing v{target}")
            if not re.search(rf"\bv{re.escape(target)}\b", privacy_html, re.IGNORECASE):
                errors.append(f"scripts/build-public-site.py: rendered privacy.html missing v{target}")
    except (OSError, ValueError, KeyError) as exc:
        errors.append(f"scripts/build-public-site.py: failed version verification ({exc})")

    for stale_path in ("docs/ROADMAP.md", "SECURITY.md", ".github/SUPPORT.md"):
        text = read_text(stale_path)
        stale_hits = sorted(set(STALE_VERSION_RE.findall(text)))
        if stale_hits:
            errors.append(f"{stale_path}: contains retired version references {stale_hits!r}")

    errors.extend(check_flat_mcp(ROOT))
    if check_dist:
        errors.extend(check_dist_bootstrapper(ROOT))

    _ = ver_re
    return errors


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--expected",
        default=os.environ.get("RELEASE_VERSION") or None,
        help="Expected release version (defaults to manifest.json version).",
    )
    parser.add_argument(
        "--check-dist",
        action="store_true",
        help="Also verify dist/install-bridge.ps1 is byte-equal to bridge/install-bridge.ps1 and not swapped.",
    )
    args = parser.parse_args()
    errors = check_parity(args.expected, check_dist=args.check_dist)
    if errors:
        print("VERSION PARITY CHECK FAILED:", file=sys.stderr)
        for item in errors:
            print(f" - {item}", file=sys.stderr)
        return 1
    target = args.expected or json.loads(read_text("manifest.json"))["version"]
    extra = ", dist/install-bridge.ps1" if args.check_dist else ""
    print(f"VERSION PARITY PASS: v{target} across extension, bridge, native MCP SHA-256{extra}, docs, and diagrams.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
