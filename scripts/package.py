#!/usr/bin/env python3
"""Build public extension ZIPs; --source adds extension-scoped development files.

Only explicitly approved project paths are read. Personal bundles and user
uploads are never searched, opened, or copied by this release packager.
"""
from pathlib import Path, PurePosixPath
import argparse
from fnmatch import fnmatchcase
import hashlib
import io
import json
import os
import re
import stat
import shutil
import subprocess
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
ZIP_TIMESTAMP = (1980, 1, 1, 0, 0, 0)
REVIEWED_PDF_VERSION = "6.4.299"
REVIEWED_PDF_INTEGRITY = "sha512-AVl138zALtfaAPvADulE0PZThbYzCBS79nL4pOSL/6Sm/4AH5A21BD9VHt97OlCuzJuCpmeZtAtkinisF4Vb1g=="
REVIEWED_PDF_FILE_COUNT = 188
WINDOWS_PREVIEW_PRIVACY = "docs/WINDOWS-PREVIEW-PRIVACY.md"
WINDOWS_SETUP_ARCHIVE = "agent-continue-setup.zip"
WINDOWS_BRIDGE_LOOPBACK_ORIGIN = "http://127.0.0.1:39140"
WINDOWS_BRIDGE_LOOPBACK_ORIGINS = tuple(f"http://127.0.0.1:{port}" for port in range(39140, 39151))
PORTLESS_LOOPBACK_ORIGIN_PATTERN = "http://127.0.0.1/*"
DEV_UNPACKED_LOOPBACK_ORIGINS = " ".join(WINDOWS_BRIDGE_LOOPBACK_ORIGINS)
DEV_UNPACKED_CSP = f"script-src 'self'; object-src 'self'; worker-src 'self'; connect-src 'self' {DEV_UNPACKED_LOOPBACK_ORIGINS}; frame-src 'self'"
DEV_UNPACKED_EXTRA_FILES = ("manifest.chromium.json", "manifest.firefox.json", "scripts/switch-manifest.mjs", "LOAD-UNPACKED.md")
OPTIONAL_ASSISTANT_ORIGINS = (
    "https://gemini.google.com",
    "https://claude.ai",
)
WINDOWS_INSTALLER_DOWNLOAD_ORIGINS = (
    "https://github.com",
    "https://release-assets.githubusercontent.com",
    "https://objects.githubusercontent.com",
)
WINDOWS_RELEASE_CSP = {
    "script-src": ["'self'"], "object-src": ["'self'"],
    "worker-src": ["'self'"],
    "connect-src": ["'self'", *WINDOWS_BRIDGE_LOOPBACK_ORIGINS, *WINDOWS_INSTALLER_DOWNLOAD_ORIGINS],
    "frame-src": ["'self'", "http://127.0.0.1:*"],
}
CWS_PURE_CSP = f"script-src 'self'; object-src 'self'; worker-src 'self'; connect-src 'self' {DEV_UNPACKED_LOOPBACK_ORIGINS}; frame-src 'self'"
CWS_PURE_RUNTIME_FILES = (
    "manifest.json", "background.js", "bridge-origin.mjs", "dialog-classifier.js", "content.js", "adapter.js", "editor-commit.js",
    "config.js", "preset.js", "file-import.js", "task-pool.js", "sponsorship.js", "popup.html", "popup.css", "popup.js", "whats-new.html", "whats-new.css", "whats-new.js",
    "connect.html", "connect.css", "connect.js",
    "README.md", "README.zh-CN.md",
    "i18n.js", "i18n-html.js", "i18n-popup.js", "i18n-runtime.js", "static-locale.js",
    "support.html", "support.css", "support.js", "support-info.js", "activity-export.js", "delivery-diagnostics.js", "telemetry-store.js",
    "_locales/en/messages.json", "_locales/zh_CN/messages.json",
    "LICENSE", "CHANGELOG.md", "PRIVACY.md", "VALIDATION.md", "ALTERNATIVES.md", "CONTRIBUTING.md",
    "icons/icon-16.png", "icons/icon-32.png", "icons/icon-48.png", "icons/icon-128.png",
)
CWS_PURE_STRIP_FILES = ("background.js", "activity-export.js", "connect.js")
CWS_PURE_BANNED_CODE_TOKENS = (
    b"nativeMessaging",
    b"connectNative",
    b"sendNativeMessage",
    b"install.ps1",
    b"install-administrator.ps1",
    b"devices.html",
    b"setup.html",
)
CWS_PURE_FORBIDDEN_LOOPBACK_RE = re.compile(
    rb"https?://(?:127(?:\.\d{1,3}){3}(?!:391(?:4\d|50)(?:[^\d]|$))|localhost|\[::1\])",
    re.IGNORECASE,
)
SOURCE_SCOPE = "SOURCE-SCOPE.md"
SOURCE_REPOSITORY = "https://github.com/Spartina-Technology/agent-continue"
FIREFOX_GECKO_ID = "agent-continue@zhentongye.dev"
BRIDGE_PACKAGE_ENTRIES = (
    ("bridge/Install-AgentContinue-Bridge.cmd", "Install-AgentContinue-Bridge.cmd"),
    ("bridge/Install-WindowsBridge.ps1", "bridge/Install-WindowsBridge.ps1"),
    ("bridge/AgentContinueBridgeTray.ps1", "bridge/AgentContinueBridgeTray.ps1"),
    ("bridge/Launch-BridgeTray.ps1", "bridge/Launch-BridgeTray.ps1"),
    ("bridge/Run-HiddenBridge.vbs", "bridge/Run-HiddenBridge.vbs"),
    ("bridge/bridge-events.mjs", "bridge/bridge-events.mjs"),
    ("bridge/bridge-launcher.mjs", "bridge/bridge-launcher.mjs"),
    ("bridge/auto-update.mjs", "bridge/auto-update.mjs"),
    ("bridge/continuity-diagnostics.mjs", "bridge/continuity-diagnostics.mjs"),
    ("bridge/extension-pairing.mjs", "bridge/extension-pairing.mjs"),
    ("bridge/mcp-security.mjs", "bridge/mcp-security.mjs"),
    ("bridge/mcp-stdio-launcher.mjs", "bridge/mcp-stdio-launcher.mjs"),
    ("bridge/oauth-server.mjs", "bridge/oauth-server.mjs"),
    ("bridge/one-click-engine.mjs", "bridge/one-click-engine.mjs"),
    ("bridge/public-endpoint.mjs", "bridge/public-endpoint.mjs"),
    ("bridge/release-manager.mjs", "bridge/release-manager.mjs"),
    ("bridge/release-policy.json", "bridge/release-policy.json"),
    ("bridge/streamable-http-server.mjs", "bridge/streamable-http-server.mjs"),
    ("bridge/tunnel-supervisor.mjs", "bridge/tunnel-supervisor.mjs"),
    ("bridge/upstream-mcp-federation.mjs", "bridge/upstream-mcp-federation.mjs"),
    ("bridge/worker-relay-client.mjs", "bridge/worker-relay-client.mjs"),
    ("bridge/windows-bridge-cli.mjs", "bridge/windows-bridge-cli.mjs"),
    ("bridge/README.md", "bridge/README.md"),
    ("native/desktop-commander/windows-full-mcp.mjs", "native/desktop-commander/windows-full-mcp.mjs"),
    ("native/bootstrap/ssh-preflight.mjs", "native/bootstrap/ssh-preflight.mjs"),
)

RUNTIME_FILES = (
    "manifest.json", "background.js", "bridge-origin.mjs", "official-browser-recovery.js", "browser-wake.js", "admin-browser.js", "admin-control.js", "admin-installation-pause.js", "dialog-classifier.js", "content.js", "adapter.js", "editor-commit.js", "config.js", "preset.js",
    "file-import.js", "task-pool.js", "sponsorship.js", "popup.html", "popup.css", "popup.js", "popup-device-status.js", "whats-new.html", "whats-new.css", "whats-new.js",
    "connect.html", "connect.css", "connect.js", "README.md", "README.zh-CN.md",
    "i18n.js", "i18n-html.js", "i18n-popup.js", "i18n-runtime.js", "static-locale.js",
    "support.html", "support.css", "support.js", "support-info.js", "activity-export.js", "delivery-diagnostics.js", "telemetry-store.js",
    "devices.html", "devices.css", "devices.js", "device-control.js", "native-bridge-diagnostics.js",
    "setup.html", "setup.css", "setup.js", "setup-model.js", "setup-handoff.js", "setup-controller.js", "setup-client.js", "setup-payload-audit.js",
    "setup-entry.js", "setup-entry-release.js", "current-account-setup.js",
    "native/bootstrap/install-plan.mjs", "native/bootstrap/registration-status-view.mjs",
    "native/bootstrap/payload-manifest.json",
    "_locales/en/messages.json", "_locales/zh_CN/messages.json",
    "LICENSE", "CHANGELOG.md", "PRIVACY.md", "VALIDATION.md", "ALTERNATIVES.md",
    "CONTRIBUTING.md",
    "icons/icon-16.png", "icons/icon-32.png", "icons/icon-48.png", "icons/icon-128.png",
)
# New documentation and images require explicit review before public inclusion.
PUBLIC_DOCS = (
    "docs/COMPOSER-PRIORITY.md",
    "docs/FILE_FORMATS.md",
    "docs/ROADMAP.md",
    "docs/STORE-LISTING.en.md",
)
SOURCE_FILES = (
    "package.json", "package-lock.json", ".gitignore", "native/bootstrap/browser-control.mjs",
    "native/bootstrap/device-setup.mjs", "native/bootstrap/client-acquisition.mjs",
    "native/bootstrap/bootstrap.mjs", "native/bootstrap/payload-layout.mjs",
    "native/bootstrap/browser-wake-registration.mjs", "native/bootstrap/WindowsSetupGui.cs",
    "native/bootstrap/acceptance-evidence.mjs", "native/bootstrap/native-publishers.json",
    "scripts/build-windows-graphical-installer.py",
    "scripts/prepare-windows-graphical-release.mjs", "scripts/Sign-WindowsRelease.ps1",
    "scripts/verify-acceptance.mjs", "scripts/observe-wku-boot-readiness.ps1",
    "tests/windows-graphical-installer-tests.py", "tests/acceptance-evidence-tests.mjs",
)
BLOCKED_COMPONENTS = frozenset({
    "node_modules", "dist", "private", "upload", "uploads", ".git",
    "__pycache__", "test-results", "playwright-report",
})
PDF_PATH = re.compile(
    r"(?:pdf(?:\.worker)?\.mjs|LICENSE|cmaps/(?:LICENSE|[A-Za-z0-9_-]+\.bcmap)"
    r"|standard_fonts/(?:LICENSE_(?:FOXIT|LIBERATION)|[A-Za-z0-9_-]+\.(?:pfb|ttf)))"
)


class PackageError(ValueError):
    """A release input did not pass the public packaging checks."""


def safe_path(root, filename, *, directory=False, allow_setup_archive=False):
    """Reject traversal and every symlink component before opening a path."""
    relative = PurePosixPath(filename)
    if (not filename or relative.is_absolute() or relative.as_posix() != filename
            or any(part in ("", ".", "..") for part in relative.parts)
            or any(part.lower() in BLOCKED_COMPONENTS for part in relative.parts)
            or "\\" in filename or ":" in filename
            or any(ord(character) < 32 for character in filename)
            or (relative.suffix.lower() == ".zip" and not (allow_setup_archive and filename == WINDOWS_SETUP_ARCHIVE))):
        raise PackageError("A path outside the public release allowlist was requested.")
    current = root
    for index, part in enumerate(relative.parts):
        current = current / part
        try:
            metadata = current.lstat()
        except FileNotFoundError:
            raise PackageError(f"Missing required public release input: {filename}") from None
        if stat.S_ISLNK(metadata.st_mode):
            raise PackageError(f"Symlinks are forbidden in release inputs: {filename}")
        must_be_directory = index < len(relative.parts) - 1 or directory
        if must_be_directory and not stat.S_ISDIR(metadata.st_mode):
            raise PackageError(f"Expected a release directory: {filename}")
        if not must_be_directory and not stat.S_ISREG(metadata.st_mode):
            raise PackageError(f"Expected a regular release file: {filename}")
    return current


def read_public(root, filename, cache):
    if filename not in cache:
        file = safe_path(root, filename)
        descriptor = os.open(file, os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0))
        with os.fdopen(descriptor, "rb") as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                raise PackageError(f"Expected a regular release file: {filename}")
            cache[filename] = stream.read()
    return cache[filename]


def read_json(root, filename, cache):
    try:
        value = json.loads(read_public(root, filename, cache))
    except (UnicodeError, json.JSONDecodeError):
        raise PackageError(f"Invalid JSON in public release input: {filename}") from None
    if not isinstance(value, dict):
        raise PackageError(f"Expected a JSON object: {filename}")
    return value


def approved_tree(root, folder, suffixes):
    """Scan only an allowlisted public tree, without following symlinks."""
    files = set()
    pending = [folder]
    while pending:
        relative = pending.pop()
        directory = safe_path(root, relative, directory=True)
        with os.scandir(directory) as entries:
            for entry in sorted(entries, key=lambda item: item.name):
                # Never descend into excluded trees, even if someone creates
                # one inside an otherwise approved documentation/test folder.
                if entry.name.lower() in BLOCKED_COMPONENTS or entry.name.startswith("."):
                    continue
                child = f"{relative}/{entry.name}"
                if entry.is_symlink():
                    raise PackageError(f"Symlinks are forbidden in release inputs: {child}")
                if entry.is_dir(follow_symlinks=False):
                    pending.append(child)
                elif entry.is_file(follow_symlinks=False) and Path(entry.name).suffix.lower() in suffixes:
                    files.add(child)
    return files


def validate_release(root, cache):
    manifest = read_json(root, "manifest.json", cache)
    package = read_json(root, "package.json", cache)
    lock = read_json(root, "package-lock.json", cache)
    version = manifest.get("version")
    if not isinstance(version, str) or not re.fullmatch(r"(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)", version):
        raise PackageError("The release version must use MAJOR.MINOR.PATCH.")
    # manifest.json is the extension release version, while package.json carries
    # the separate npm CLI version; npm only needs it to agree with its lockfile.
    npm_version = package.get("version")
    if not isinstance(npm_version, str) or not re.fullmatch(r"(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)", npm_version):
        raise PackageError("The npm package version must use MAJOR.MINOR.PATCH.")
    lock_versions = (lock.get("version"), lock.get("packages", {}).get("", {}).get("version"))
    if any(candidate != npm_version for candidate in lock_versions):
        raise PackageError("package.json and both package-lock.json versions must match.")
    if manifest.get("default_locale") != "en":
        raise PackageError("The public release requires English as its default locale.")
    references = set(re.findall(r"__MSG_([A-Za-z0-9_]+)__", json.dumps(manifest)))
    for locale in ("en", "zh_CN"):
        messages = read_json(root, f"_locales/{locale}/messages.json", cache)
        for key in references:
            if not isinstance(messages.get(key, {}).get("message"), str):
                raise PackageError(f"Missing manifest translation: {locale}/{key}")
    preset = read_public(root, "preset.js", cache).decode("utf-8")
    effective_preset = "\n".join(line for line in preset.splitlines() if not line.lstrip().startswith("//")).strip()
    if not re.fullmatch(r"export\s+const\s+BUNDLED_PROMPT\s*=\s*false\s*;", effective_preset):
        raise PackageError("Public releases require preset.js to contain only BUNDLED_PROMPT = false (plus comments).")
    dependency = lock.get("packages", {}).get("node_modules/pdfjs-dist", {})
    if (package.get("devDependencies", {}).get("pdfjs-dist") != REVIEWED_PDF_VERSION
            or dependency.get("version") != REVIEWED_PDF_VERSION
            or dependency.get("integrity") != REVIEWED_PDF_INTEGRITY):
        raise PackageError("The PDF.js dependency and lockfile must match the reviewed offline assets.")
    return version


def verified_vendor_files(root, cache):
    metadata_path = "vendor/pdfjs/SOURCE.json"
    source = read_json(root, metadata_path, cache)
    if source.get("build") != "modern":
        raise PackageError("PDF.js must use the reviewed modern build, not legacy compatibility code.")
    if (source.get("package") != "pdfjs-dist" or source.get("version") != REVIEWED_PDF_VERSION
            or source.get("integrity") != REVIEWED_PDF_INTEGRITY or source.get("license") != "Apache-2.0"):
        raise PackageError("PDF.js SOURCE.json does not match the reviewed dependency.")
    entries = source.get("files")
    if not isinstance(entries, list) or len(entries) != REVIEWED_PDF_FILE_COUNT:
        raise PackageError(f"PDF.js SOURCE.json must describe exactly {REVIEWED_PDF_FILE_COUNT} reviewed files.")
    names = set()
    for entry in entries:
        if not isinstance(entry, dict):
            raise PackageError("Invalid PDF.js asset manifest entry.")
        name, size, digest = entry.get("path"), entry.get("size"), entry.get("sha256")
        if (not isinstance(name, str) or not PDF_PATH.fullmatch(name) or name in names
                or type(size) is not int or size < 1
                or not isinstance(digest, str) or not re.fullmatch(r"[a-f0-9]{64}", digest)):
            raise PackageError("An invalid, duplicate or unapproved asset appears in PDF.js SOURCE.json.")
        names.add(name)
        filename = f"vendor/pdfjs/{name}"
        contents = read_public(root, filename, cache)
        if len(contents) != size or hashlib.sha256(contents).hexdigest() != digest:
            raise PackageError(f"PDF.js asset integrity mismatch: {filename}. Run npm run vendor to restore reviewed assets.")
    required = {"pdf.mjs", "pdf.worker.mjs", "LICENSE", "cmaps/LICENSE", "standard_fonts/LICENSE_FOXIT", "standard_fonts/LICENSE_LIBERATION"}
    if not required.issubset(names):
        raise PackageError("The PDF.js runtime or its required licenses are missing from SOURCE.json.")
    return {metadata_path, *(f"vendor/pdfjs/{name}" for name in names)}


def validate_manifest_files(manifest, files):
    """Check local manifest resources against archive members, not the disk."""
    references = set(manifest.get("icons", {}).values())
    background = manifest.get("background", {})
    references.update(background.get("scripts", []))
    if background.get("service_worker"):
        references.add(background["service_worker"])
    if background.get("page"):
        references.add(background["page"])
    for script in manifest.get("content_scripts", []):
        references.update(script.get("js", []))
        references.update(script.get("css", []))
    for key in ("action", "browser_action", "page_action"):
        action = manifest.get(key, {})
        if action.get("default_popup"):
            references.add(action["default_popup"])
        icons = action.get("default_icon", {})
        references.update([icons] if isinstance(icons, str) else icons.values())
    for key in ("options_ui", "side_panel"):
        page = manifest.get(key, {}).get("page" if key == "options_ui" else "default_path")
        if page:
            references.add(page)
    if manifest.get("options_page"):
        references.add(manifest["options_page"])
    if manifest.get("devtools_page"):
        references.add(manifest["devtools_page"])
    references.update(manifest.get("sandbox", {}).get("pages", []))
    references.update(manifest.get("chrome_url_overrides", {}).values())
    for entry in manifest.get("web_accessible_resources", []):
        references.update(entry.get("resources", []) if isinstance(entry, dict) else [entry])
    for reference in sorted(references):
        path = reference.split("?", 1)[0].split("#", 1)[0]
        if not any(fnmatchcase(filename, path) for filename in files):
            raise PackageError(f"Manifest resource missing from public archive: {reference}")
    if any(part.lower() in BLOCKED_COMPONENTS for name in files for part in PurePosixPath(name).parts):
        raise PackageError("A blocked path appears in the public archive.")


def validate_windows_release(manifest, version):
    components = version.split(".")
    numeric = tuple(int(part) for part in components)
    if (numeric <= (2, 2, 1) or any(str(number) != part or number > 65535
                                   for part, number in zip(components, numeric))):
        raise PackageError("Public Windows release identity requires a valid version newer than scheduler 2.2.1.")
    label = manifest.get("version_name", "")
    if not isinstance(label, str):
        raise PackageError("Public Windows version_name must be a string when present.")
    if re.search(r"preview|candidate", label, re.IGNORECASE):
        raise PackageError("A preview/candidate manifest cannot be converted into a public Windows release.")
    required = manifest.get("permissions", [])
    if (not isinstance(required, list) or not all(isinstance(item, str) for item in required)
            or len(required) != 4 or set(required) != {"activeTab", "scripting", "storage", "alarms"}):
        raise PackageError("Public Windows required permission scope must remain unchanged; nativeMessaging is optional.")
    optional = manifest.get("optional_permissions", [])
    if (not isinstance(optional, list) or not all(isinstance(item, str) for item in optional)
            or len(set(optional)) != len(optional) or optional.count("nativeMessaging") != 1
            or any(permission not in {"nativeMessaging", "power"} for permission in optional)):
        raise PackageError("Public Windows scope requires optional nativeMessaging and only reviewed optional permissions.")
    policy = manifest.get("content_security_policy", {})
    if not isinstance(policy, dict) or not isinstance(policy.get("extension_pages"), str):
        raise PackageError("Public Windows CSP scope requires an extension_pages policy string.")
    directives = [part.split() for part in policy["extension_pages"].split(";") if part.strip()]
    csp = {parts[0]: parts[1:] for parts in directives}
    if len(directives) != len(csp) or csp != WINDOWS_RELEASE_CSP:
        raise PackageError("Public Windows CSP scope permits loopback only in the reviewed frame-src directive.")
    if (manifest.get("host_permissions", []) != ["https://chatgpt.com/*"]
            or manifest.get("optional_host_permissions", []) != [
                *(origin + "/*" for origin in WINDOWS_INSTALLER_DOWNLOAD_ORIGINS),
                *(origin + "/*" for origin in WINDOWS_BRIDGE_LOOPBACK_ORIGINS),
                *(origin + "/*" for origin in OPTIONAL_ASSISTANT_ORIGINS),
            ]):
        raise PackageError("Public Windows host scope permits only the reviewed optional installer and local connector origins.")


def verify_distribution_pair(github_archive, store_archive, version):
    def inventory(archive, prefix):
        if archive.testzip() is not None:
            raise PackageError("Invalid distribution ZIP checksum.")
        files = {}
        normalized_names = set()
        for entry in archive.infolist():
            if entry.is_dir() or not entry.filename.startswith(prefix):
                raise PackageError("Unexpected distribution ZIP layout.")
            name = entry.filename.removeprefix(prefix)
            if not name or name.lower() in normalized_names:
                raise PackageError("Duplicate distribution ZIP member.")
            normalized_names.add(name.lower())
            files[name] = hashlib.sha256(archive.read(entry)).hexdigest()
        if "manifest.json" not in files:
            raise PackageError("Distribution ZIP manifest is missing.")
        manifest = json.loads(archive.read(prefix + "manifest.json"))
        if not isinstance(manifest, dict) or manifest.get("version") != version:
            raise PackageError("Distribution ZIP version does not match the release.")
        return files

    try:
        with zipfile.ZipFile(github_archive) as github, zipfile.ZipFile(store_archive) as store:
            if inventory(github, "AgentContinue/") != inventory(store, ""):
                raise PackageError("GitHub and Chrome Store packages contain different bytes.")
    except (OSError, zipfile.BadZipFile, ValueError) as error:
        if isinstance(error, PackageError):
            raise
        raise PackageError("Cannot verify both distribution ZIPs.") from error


def project_setup_payload_manifest(directory, sums_digest):
    def bounded(filename, limit):
        file = safe_path(directory, filename, allow_setup_archive=filename == WINDOWS_SETUP_ARCHIVE)
        descriptor = os.open(file, os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0))
        with os.fdopen(descriptor, "rb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= limit:
                raise ValueError("invalid_setup_input")
            contents = stream.read(limit + 1)
            if len(contents) != info.st_size:
                raise ValueError("changed_setup_input")
            return contents

    setup_name, manifest_name = WINDOWS_SETUP_ARCHIVE, "payload-manifest.json"
    try:
        sums = bounded("SHA256SUMS.txt", 65536)
        if hashlib.sha256(sums).hexdigest() != sums_digest:
            raise ValueError("changed_setup_sums")
        pins = {}
        for line in sums.decode("ascii").splitlines():
            digest, name = line.split("  ", 1)
            if name in (setup_name, manifest_name):
                if name in pins or not re.fullmatch(r"[a-f0-9]{64}", digest):
                    raise ValueError("invalid_setup_pin")
                pins[name] = digest
        archive_bytes = bounded(setup_name, 32 * 1024 * 1024)
        if hashlib.sha256(archive_bytes).hexdigest() != pins[setup_name]:
            raise ValueError("changed_setup_archive")
        with zipfile.ZipFile(io.BytesIO(archive_bytes)) as archive:
            matches = [entry for entry in archive.infolist() if entry.filename.lower() == manifest_name]
            if (len(matches) != 1 or matches[0].filename != manifest_name or matches[0].is_dir()
                    or not 0 < matches[0].file_size <= 65536):
                raise ValueError("invalid_setup_manifest")
            with archive.open(matches[0]) as stream:
                manifest = stream.read(65537)
        if (len(manifest) != matches[0].file_size or b"\r" in manifest
                or hashlib.sha256(manifest).hexdigest() != pins[manifest_name]):
            raise ValueError("changed_setup_manifest")
        value = json.loads(manifest)
        if (not isinstance(value, dict) or value.get("format") != "agent-continue-payload"
                or type(value.get("version")) is not int or value["version"] != 1
                or not isinstance(value.get("files"), list) or not value["files"]):
            raise ValueError("invalid_setup_manifest")
        return manifest
    except (OSError, zipfile.BadZipFile, RuntimeError, ValueError, KeyError):
        raise PackageError("The combined Windows setup payload manifest could not be verified.") from None


def project_setup_entry(directory, receipt, version, *, include_payload=False):
    node = shutil.which("node")
    if not node:
        raise PackageError("Node is required to verify the combined Windows setup closure.")
    try:
        result = subprocess.run([node, str(ROOT / "scripts/prepare-npm-payload.mjs"), "--setup-release-json",
                                 "--combined-release-dir", str(Path(directory).resolve()),
                                 "--combined-release-receipt", str(Path(receipt).resolve())],
                                capture_output=True, timeout=45, check=False)
        value = json.loads(result.stdout)
        entry_fields = {"format", "version", "releaseTag", "entryUrl", "entrySha256", "sumsSha256"}
        graphical_fields = {"format", "version", "releaseTag", "arch", "byteLength", "sha256", "publisherThumbprint"}
        if (result.returncode != 0 or result.stderr or len(result.stdout) > 4096
                or not isinstance(value, dict) or set(value) != {"setupEntry", "graphicalInstaller"}):
            raise ValueError("invalid_entry_projection")
        entry = value["setupEntry"]
        graphical = value["graphicalInstaller"]
        if (not isinstance(entry, dict) or set(entry) != entry_fields
                or entry["format"] != "agent-continue-windows-setup-entry" or type(entry["version"]) is not int
                or entry["version"] != 1 or entry["releaseTag"] != f"v{version}"
                or entry["entryUrl"] != f"{SOURCE_REPOSITORY}/releases/download/v{version}/install.ps1"
                or any(not isinstance(entry[key], str) or not re.fullmatch(r"[a-f0-9]{64}", entry[key])
                       for key in ("entrySha256", "sumsSha256"))):
            raise ValueError("invalid_entry_projection")
        if graphical is not None and (
                not isinstance(graphical, dict) or set(graphical) != graphical_fields
                or graphical["format"] != "agent-continue-windows-graphical-installer"
                or type(graphical["version"]) is not int or graphical["version"] != 1
                or graphical["releaseTag"] != f"v{version}" or graphical["arch"] not in ("x64", "arm64")
                or type(graphical["byteLength"]) is not int
                or not 1 <= graphical["byteLength"] <= 32 * 1024 * 1024
                or not isinstance(graphical["sha256"], str)
                or not re.fullmatch(r"[a-f0-9]{64}", graphical["sha256"])
                or not isinstance(graphical["publisherThumbprint"], str)
                or not re.fullmatch(r"[a-f0-9]{40}", graphical["publisherThumbprint"])):
            raise ValueError("invalid_graphical_projection")
    except (OSError, subprocess.TimeoutExpired, ValueError, KeyError, TypeError):
        raise PackageError("The combined Windows setup entry could not be verified.") from None
    entry_source = ("export const SETUP_ENTRY_RELEASE = Object.freeze(" +
            json.dumps(entry, separators=(",", ":"), ensure_ascii=True) + ");\n" +
            "export const WINDOWS_GRAPHICAL_INSTALLER_RELEASE = Object.freeze(" +
            json.dumps(graphical, separators=(",", ":"), ensure_ascii=True) + ");\n").encode("ascii")
    if include_payload:
        return entry_source, project_setup_payload_manifest(Path(directory).resolve(), entry["sumsSha256"])
    return entry_source


def strip_cws_device_blocks(filename, data):
    """Strip @cws-device-start .. @cws-device-end blocks for the CWS Pure Single-Purpose package."""
    text = data.decode("utf-8")
    if filename.endswith(".html"):
        pattern = re.compile(r"<!--\s*@cws-device-start\s*-->.*?<!--\s*@cws-device-end\s*-->", re.S)
    else:
        pattern = re.compile(r"/\*\s*@cws-device-start\s*\*/.*?/\*\s*@cws-device-end\s*\*/", re.S)
    cleaned, count = pattern.subn("", text)
    if count == 0:
        raise PackageError(f"Expected @cws-device markers in {filename} for --cws-pure build.")
    if "@cws-device-" in cleaned:
        raise PackageError(f"Unbalanced @cws-device markers in {filename}.")
    return cleaned.encode("utf-8")


def validate_cws_pure_archive(archive_path, version):
    """Enforce Chrome Web Store Single-Purpose & zero-native-bridge invariants on the generated ZIP."""
    with zipfile.ZipFile(archive_path) as archive:
        if archive.testzip() is not None:
            raise PackageError("Invalid CWS Pure ZIP checksum.")
        names = [entry.filename for entry in archive.infolist() if not entry.is_dir()]
        if "manifest.json" not in names:
            raise PackageError("CWS Pure ZIP must place manifest.json at archive root.")
        manifest = json.loads(archive.read("manifest.json"))
        if manifest.get("version") != version:
            raise PackageError("CWS Pure manifest version mismatch.")
        if "key" in manifest:
            raise PackageError("CWS Pure manifest must not contain key.")
        expected_cws_pure_optional = [
            *(origin + "/*" for origin in WINDOWS_BRIDGE_LOOPBACK_ORIGINS),
            *(origin + "/*" for origin in OPTIONAL_ASSISTANT_ORIGINS),
        ]
        if manifest.get("optional_host_permissions", []) != expected_cws_pure_optional:
            raise PackageError("CWS Pure optional_host_permissions must contain only the exact local connector and reviewed assistant origins.")
        if set(manifest.get("permissions", [])) != {"activeTab", "scripting", "storage", "alarms"}:
            raise PackageError("CWS Pure permissions mismatch.")
        if manifest.get("optional_permissions", []) != ["power"]:
            raise PackageError("CWS Pure optional_permissions must contain only ['power'].")
        if manifest.get("host_permissions", []) != ["https://chatgpt.com/*"]:
            raise PackageError("CWS Pure host_permissions must remain strictly https://chatgpt.com/*.")
        if manifest.get("content_security_policy", {}).get("extension_pages") != CWS_PURE_CSP:
            raise PackageError("CWS Pure CSP must restrict directives to 'self' plus the local connector connect-src.")
        for name in names:
            if name.startswith("native/") or name in ("devices.html", "devices.js", "devices.css", "setup.html", "setup.js", "setup.css"):
                raise PackageError(f"Disallowed device/native file in CWS Pure archive: {name}")
            if Path(name).suffix.lower() in {".js", ".mjs", ".html", ".css", ".json"} and not name.startswith("vendor/"):
                raw = archive.read(name)
                for banned in CWS_PURE_BANNED_CODE_TOKENS:
                    if banned in raw:
                        raise PackageError(f"Banned CWS Pure token {banned.decode('ascii')} found in {name}.")
                if CWS_PURE_FORBIDDEN_LOOPBACK_RE.search(raw):
                    raise PackageError(f"Disallowed unpinned loopback origin found in CWS Pure member {name}.")


def package_release(root, include_source=False, store=False, output_directory=None, *,
                    windows_preview=False, windows_release=False, firefox=False, cws_pure=False, dev_unpacked=False,
                    source_revision=None, setup_release_dir=None, setup_release_receipt=None,
                    preview_payload_manifest=None):
    """Return the requested ZIP; public Windows mode requires a verified setup closure.

    With --source, the additional GitHub source ZIP is extension-scoped; the
    runtime GitHub/Store pair remains free of development-only members.
    """
    if sum(bool(flag) for flag in (windows_preview, windows_release, firefox, cws_pure, dev_unpacked)) > 1:
        raise PackageError("Cannot combine mutually exclusive Windows preview, Windows release, Firefox, CWS pure, and dev unpacked modes.")
    if (firefox or cws_pure or dev_unpacked) and (store or include_source):
        raise PackageError("Firefox, CWS pure, and dev unpacked packaging produce root-layout archives and cannot be combined with --store or --source.")
    if windows_release and store and include_source:
        raise PackageError("Public Windows source is a GitHub extension-scoped asset, not a Store package.")
    if source_revision is not None and not include_source:
        raise PackageError("A source revision requires --source.")
    if ((windows_release and include_source) or source_revision is not None) and (
            not isinstance(source_revision, str) or not re.fullmatch(r"[a-f0-9]{40}", source_revision)):
        raise PackageError("Windows source requires an explicit immutable 40-character source commit revision.")
    root = Path(root)
    if root.is_symlink() or not root.is_dir():
        raise PackageError("The project root must be a regular directory, not a symlink.")
    cache = {}
    if preview_payload_manifest is not None:
        if not windows_preview or setup_release_dir is not None or not isinstance(preview_payload_manifest, bytes):
            raise PackageError("Inline payload requires a standalone Windows preview.")
        cache["native/bootstrap/payload-manifest.json"] = preview_payload_manifest
    version = validate_release(root, cache)
    manifest = read_json(root, "manifest.json", cache)
    if windows_release:
        validate_windows_release(manifest, version)
        if setup_release_dir is None or setup_release_receipt is None:
            raise PackageError("Both combined setup release inputs are required for --windows-release.")
    if (setup_release_dir is None) != (setup_release_receipt is None):
        raise PackageError("Both combined setup release inputs are required.")
    if setup_release_dir is not None:
        if not (windows_release or windows_preview):
            raise PackageError("Setup entry projection requires an explicit Windows package mode.")
        entry_source, payload_manifest = project_setup_entry(setup_release_dir, setup_release_receipt, version, include_payload=True)
        cache["setup-entry-release.js"] = entry_source
        cache["native/bootstrap/payload-manifest.json"] = payload_manifest
    service_worker = manifest.get("background", {}).get("service_worker", "background.js")
    device_candidate = (
        "nativeMessaging" in manifest.get("optional_permissions", [])
        or "nativeMessaging" in manifest.get("permissions", [])
        or re.search(r"https?://(?:127(?:\.\d{1,3}){3}|localhost|\[::1\])(?=[:/\s\";]|$)",
                     json.dumps([manifest.get("content_security_policy", {}),
                                 manifest.get("host_permissions", []),
                                 manifest.get("optional_host_permissions", [])]), re.IGNORECASE)
    )
    if windows_preview:
        if store or include_source or not device_candidate:
            raise PackageError("Windows device preview is an unpacked candidate, not a store or source package.")
        manifest.pop("key", None)
        manifest.pop("browser_specific_settings", None)
        manifest["background"] = {"service_worker": service_worker, "type": "module"}
        manifest["version_name"] = f"{version} Windows device preview"
        cache["manifest.json"] = (json.dumps(manifest, indent=2) + "\n").encode("utf-8")
        cache["PRIVACY.md"] = read_public(root, WINDOWS_PREVIEW_PRIVACY, cache)
    elif windows_release:
        # Drop the development identity, never promote a preview label or policy.
        manifest.pop("key", None)
        manifest.pop("browser_specific_settings", None)
        manifest["background"] = {"service_worker": service_worker, "type": "module"}
        cache["manifest.json"] = (json.dumps(manifest, indent=2) + "\n").encode("utf-8")
    elif firefox:
        manifest.pop("key", None)
        manifest.pop("minimum_chrome_version", None)
        manifest["background"] = {"scripts": [service_worker], "type": "module"}
        if "optional_permissions" in manifest:
            manifest["optional_permissions"] = [
                permission for permission in manifest["optional_permissions"] if permission != "power"
            ]
        if "optional_host_permissions" in manifest:
            loopback_patterns = {origin + "/*" for origin in WINDOWS_BRIDGE_LOOPBACK_ORIGINS}
            seen_loopback = False
            ff_optional_hosts = []
            for item in manifest["optional_host_permissions"]:
                if item in loopback_patterns or item == PORTLESS_LOOPBACK_ORIGIN_PATTERN:
                    if not seen_loopback:
                        ff_optional_hosts.append(PORTLESS_LOOPBACK_ORIGIN_PATTERN)
                        seen_loopback = True
                else:
                    ff_optional_hosts.append(item)
            manifest["optional_host_permissions"] = ff_optional_hosts
        manifest["content_security_policy"] = {"extension_pages": DEV_UNPACKED_CSP}
        manifest["browser_specific_settings"] = {
            "gecko": {
                "id": FIREFOX_GECKO_ID,
                "strict_min_version": "140.0",
                "data_collection_permissions": {"required": ["none"]},
            }
        }
        cache["manifest.json"] = (json.dumps(manifest, indent=2) + "\n").encode("utf-8")
    elif cws_pure:
        manifest.pop("key", None)
        manifest.pop("browser_specific_settings", None)
        manifest["background"] = {"service_worker": service_worker, "type": "module"}
        manifest["optional_host_permissions"] = [
            *(origin + "/*" for origin in WINDOWS_BRIDGE_LOOPBACK_ORIGINS),
            *(origin + "/*" for origin in OPTIONAL_ASSISTANT_ORIGINS),
        ]
        manifest["optional_permissions"] = ["power"]
        manifest["host_permissions"] = ["https://chatgpt.com/*"]
        manifest["content_security_policy"] = {"extension_pages": CWS_PURE_CSP}
        cache["manifest.json"] = (json.dumps(manifest, indent=2) + "\n").encode("utf-8")
        for strip_name in CWS_PURE_STRIP_FILES:
            cache[strip_name] = strip_cws_device_blocks(strip_name, read_public(root, strip_name, cache))
    elif dev_unpacked:
        manifest.pop("browser_specific_settings", None)
        manifest["background"] = {"service_worker": service_worker, "type": "module"}
        manifest["optional_host_permissions"] = [
            PORTLESS_LOOPBACK_ORIGIN_PATTERN,
            *(origin + "/*" for origin in OPTIONAL_ASSISTANT_ORIGINS),
        ]
        manifest["optional_permissions"] = ["power"]
        manifest["host_permissions"] = ["https://chatgpt.com/*"]
        manifest["content_security_policy"] = {"extension_pages": DEV_UNPACKED_CSP}
        encoded_chromium = (json.dumps(manifest, indent=2) + "\n").encode("utf-8")
        cache["manifest.json"] = encoded_chromium
        cache["manifest.chromium.json"] = encoded_chromium

        ff_manifest = json.loads(encoded_chromium)
        ff_manifest.pop("key", None)
        ff_manifest.pop("minimum_chrome_version", None)
        ff_manifest["background"] = {"scripts": [service_worker], "type": "module"}
        ff_manifest["optional_permissions"] = []
        ff_manifest["browser_specific_settings"] = {
            "gecko": {
                "id": FIREFOX_GECKO_ID,
                "strict_min_version": "140.0",
                "data_collection_permissions": {"required": ["none"]},
            }
        }
        cache["manifest.firefox.json"] = (json.dumps(ff_manifest, indent=2) + "\n").encode("utf-8")
        for strip_name in CWS_PURE_STRIP_FILES:
            cache[strip_name] = strip_cws_device_blocks(strip_name, read_public(root, strip_name, cache))
    elif device_candidate:
        raise PackageError("The device candidate needs an explicit mode; use --windows-preview or --dev-unpacked. "
                           "A reviewed public release requires --windows-release and a new version.")
    files = set(CWS_PURE_RUNTIME_FILES if (cws_pure or dev_unpacked) else RUNTIME_FILES) | verified_vendor_files(root, cache)
    if dev_unpacked:
        files.update(DEV_UNPACKED_EXTRA_FILES)
    if windows_preview:
        files.add("docs/FILE_FORMATS.md")
    else:
        files.update(PUBLIC_DOCS)
    runtime_files = files.copy()
    if include_source:
        files.update(SOURCE_FILES)
        files |= approved_tree(root, "tests", {".py", ".mjs", ".html", ".md"})
        files |= approved_tree(root, "scripts", {".py", ".mjs"})
        files |= approved_tree(root, ".github", {".yml", ".yaml", ".md"})
        files.add(SOURCE_SCOPE)
        revision = source_revision or f"v{version}"
        cache[SOURCE_SCOPE] = (
            "# Extension Source Scope\n\n"
            "This is an extension-scoped development archive, not a complete Windows "
            "native/setup reproduction kit. Included scripts and tests may require "
            "native inputs that are intentionally absent.\n\n"
            f"Full Windows native/setup reproduction requires the complete reviewed repository: "
            f"{SOURCE_REPOSITORY}/tree/{revision}\n\n"
            "The release coordinator must verify that source pin against the finalized release. "
            "This local archive does not verify remote availability, source/commit agreement, "
            "native reproduction, installation, Store acceptance, or actual publication.\n"
        ).encode("utf-8")

    # Capture and validate every member before creating/replacing an archive.
    # The cached bytes are exactly those whose preset and vendor hashes passed.
    for filename in sorted(files):
        read_public(root, filename, cache)
    if windows_preview:
        # Hash the normalized shipped members before adding the label to the manifest itself.
        digest = hashlib.sha256()
        for filename in sorted(runtime_files):
            digest.update(filename.encode("utf-8") + b"\0")
            digest.update(hashlib.sha256(shipped_bytes(filename, cache[filename])).digest())
        manifest["version_name"] += f" ({digest.hexdigest()[:16]})"
        cache["manifest.json"] = (json.dumps(manifest, indent=2) + "\n").encode("utf-8")
    validate_manifest_files(read_json(root, "manifest.json", cache), runtime_files if windows_release else files)
    if dev_unpacked:
        validate_manifest_files(read_json(root, "manifest.firefox.json", cache), files)

    dev_firefox_cache = None
    dev_firefox_files = None
    if dev_unpacked:
        dev_firefox_cache = dict(cache)
        dev_firefox_cache["manifest.json"] = dev_firefox_cache["manifest.firefox.json"]
        dev_firefox_files = set(CWS_PURE_RUNTIME_FILES) | verified_vendor_files(root, dev_firefox_cache)
        if windows_preview:
            dev_firefox_files.add("docs/FILE_FORMATS.md")
        else:
            dev_firefox_files.update(PUBLIC_DOCS)
        for filename in sorted(dev_firefox_files):
            read_public(root, filename, dev_firefox_cache)
        validate_manifest_files(read_json(root, "manifest.json", dev_firefox_cache), dev_firefox_files)

    output_directory = root / "dist" if output_directory is None else Path(output_directory)
    if output_directory.is_symlink():
        raise PackageError("The release output directory must not be a symlink.")
    output_directory.mkdir(exist_ok=True)
    if not stat.S_ISDIR(output_directory.lstat().st_mode):
        raise PackageError("The release output path must be a directory.")
    suffix = "-cws-store" if cws_pure else "-firefox" if firefox else "-windows-device-preview" if windows_preview else "" if dev_unpacked else ("-store" if store else "") + ("-source" if include_source else "")
    output = output_directory / f"agent-continue-{version}{suffix}.zip"
    builds = [(output, files, store or firefox or cws_pure or dev_unpacked, cache)]
    if dev_unpacked:
        firefox_output = output_directory / f"agent-continue-{version}-firefox.zip"
        builds.append((firefox_output, dev_firefox_files, True, dev_firefox_cache))
    if windows_release:
        github = output_directory / f"agent-continue-{version}.zip"
        store_output = output_directory / f"agent-continue-{version}-store.zip"
        builds = [(github, runtime_files, False, cache), (store_output, runtime_files, True, cache)]
        if include_source:
            builds.append((output, files, False, cache))
    for destination, _, _, _ in builds:
        if destination.is_symlink() or (destination.exists() and not destination.is_file()):
            raise PackageError("Refusing to overwrite a non-file release output.")

    staged = {}
    try:
        for destination, members, flat, member_cache in builds:
            staged[destination] = stage_archive(destination, members, member_cache, store=flat)
        if windows_release:
            verify_distribution_pair(staged[github], staged[store_output], version)
        if cws_pure:
            validate_cws_pure_archive(staged[output], version)
        for destination, temporary in staged.items():
            os.replace(temporary, destination)
    finally:
        for temporary in staged.values():
            temporary.unlink(missing_ok=True)
    return output


def shipped_bytes(filename, contents):
    # Normalize first-party text, without altering the hash-verified PDF assets.
    if not filename.startswith("vendor/") and (
            Path(filename).suffix in {".js", ".mjs", ".json", ".html", ".css", ".md", ".py", ".yml", ".yaml"}
            or filename == "LICENSE"):
        return contents.replace(b"\r\n", b"\n")
    return contents


def stage_archive(output, files, cache, *, store):
    """Write deterministic cached bytes without replacing any final archive yet."""
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(prefix=".agent-continue-public-", suffix=".tmp", dir=output.parent, delete=False) as stream:
            temporary = Path(stream.name)
            with zipfile.ZipFile(stream, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
                for filename in sorted(files):
                    member = zipfile.ZipInfo(filename if store else f"AgentContinue/{filename}", date_time=ZIP_TIMESTAMP)
                    member.create_system = 3
                    member.external_attr = (stat.S_IFREG | 0o644) << 16
                    member.compress_type = zipfile.ZIP_DEFLATED
                    member.extra = b""
                    member.comment = b""
                    archive.writestr(member, shipped_bytes(filename, cache[filename]),
                                     compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
        return temporary
    except BaseException:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
        raise


def package_private_chatgpt(app_id, output_directory):
    if not re.fullmatch(r"asdk_app_[0-9a-f]{32}", app_id):
        raise PackageError("Use a registered ChatGPT app ID (asdk_app_...), not a tunnel ID or credential.")
    if output_directory is None:
        raise PackageError("Use --output-dir to select an existing directory outside the checkout.")
    output_directory = output_directory.resolve()
    if output_directory.is_relative_to(ROOT.resolve()) or not output_directory.is_dir():
        raise PackageError("The private ZIP requires an existing output directory outside the checkout.")
    name = "agent-continue-windows-private"
    manifests = {
        ".codex-plugin/plugin.json": {
            "name": name,
            "version": "1.0.0",
            "description": "Use an authorized Windows device through the private Agent Continue connection.",
            "author": {"name": "Agent Continue"},
            "interface": {"displayName": "Agent Continue Windows (Private)"},
            "apps": "./.app.json",
        },
        ".app.json": {"apps": {name: {"id": app_id}}},
    }
    cache = {path: (json.dumps(value, indent=2, sort_keys=True) + "\n").encode("utf-8")
             for path, value in manifests.items()}
    output = output_directory / f"{name}-chatgpt.zip"
    temporary = stage_archive(output, cache, cache, store=True)
    try:
        os.replace(temporary, output)
    finally:
        temporary.unlink(missing_ok=True)
    return output


def validate_bridge_labels(payload):
    """Compare embedded runtime labels with both immutable-release defaults."""
    versions = set()
    for filename, declaration, count in (
        ("bridge/streamable-http-server.mjs", b"const BRIDGE_VERSION", 1),
        ("native/desktop-commander/windows-full-mcp.mjs", b"export const SERVER_VERSION", 1),
        ("bridge/release-manager.mjs", b"version", 2),
    ):
        matches = re.findall(rb"\b" + declaration + rb"""\s*=\s*['"](\d+\.\d+\.\d+)['"]""", payload[filename])
        if len(matches) != count:
            raise PackageError(f"Cannot verify Windows Bridge version in {filename}")
        versions.update(matches)
    if len(versions) != 1:
        raise PackageError("Windows Bridge runtime and release versions disagree")
    return versions.pop()


def package_windows_bridge(root, output_directory=None):
    """Build the canonical standalone Windows Bridge archive with exact bridge/ layout."""
    root = Path(root)
    if root.is_symlink() or not root.is_dir():
        raise PackageError("The project root must be a regular directory, not a symlink.")
    out_dir = root / "dist" if output_directory is None else Path(output_directory)
    if out_dir.is_symlink():
        raise PackageError("The release output directory must not be a symlink.")
    out_dir.mkdir(parents=True, exist_ok=True)
    if not stat.S_ISDIR(out_dir.lstat().st_mode):
        raise PackageError("The release output path must be a directory.")
    output = out_dir / "agent-continue-windows-bridge.zip"
    if output.is_symlink() or (output.exists() and not output.is_file()):
        raise PackageError("Refusing to overwrite a non-file bridge archive output.")

    staged_bytes = {}
    for rel_src, arcname in BRIDGE_PACKAGE_ENTRIES:
        src_path = safe_path(root, rel_src)
        descriptor = os.open(src_path, os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0))
        with os.fdopen(descriptor, "rb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode):
                raise PackageError(f"Windows Bridge entry is not a regular file: {rel_src}")
            staged_bytes[arcname] = stream.read()
    validate_bridge_labels(staged_bytes)

    temporary = None
    try:
        with tempfile.NamedTemporaryFile(prefix=".agent-continue-bridge-", suffix=".tmp", dir=out_dir, delete=False) as stream:
            temporary = Path(stream.name)
            with zipfile.ZipFile(stream, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
                for _, arcname in BRIDGE_PACKAGE_ENTRIES:
                    member = zipfile.ZipInfo(arcname, date_time=ZIP_TIMESTAMP)
                    member.create_system = 3
                    member.external_attr = (stat.S_IFREG | 0o644) << 16
                    member.compress_type = zipfile.ZIP_DEFLATED
                    member.extra = b""
                    member.comment = b""
                    archive.writestr(member, shipped_bytes(arcname, staged_bytes[arcname]),
                                     compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
        with zipfile.ZipFile(temporary) as verify:
            if verify.testzip() is not None:
                raise PackageError("Invalid Windows Bridge ZIP checksum.")
            present = set(verify.namelist())
            expected = {arcname for _, arcname in BRIDGE_PACKAGE_ENTRIES}
            if present != expected:
                raise PackageError(f"Windows Bridge archive inventory mismatch: {sorted(expected - present)}")
        os.replace(temporary, output)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
    return output


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", action="store_true", help="Add extension-scoped development files, not a full Windows source kit")
    parser.add_argument("--store", action="store_true", help="Build a separate Chrome Store ZIP with manifest.json at its root")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--windows-preview", action="store_true", help="Build the unpacked Windows device preview (not a Store ZIP)")
    modes.add_argument("--windows-release", action="store_true", help="Build verified public Windows GitHub/Store ZIPs; requires both setup release inputs; does not publish")
    modes.add_argument("--firefox", action="store_true", help="Build a Firefox-compatible MV3 ZIP with background.scripts and Gecko metadata")
    modes.add_argument("--cws-pure", action="store_true", help="Build a Chrome Web Store Single-Purpose pure scheduler ZIP with zero nativeMessaging, GitHub host permissions, or device setup pages")
    modes.add_argument("--dev-unpacked", action="store_true", help="Build a unified Chrome, Edge, and Firefox developer Load Unpacked ZIP (flat root with deterministic Chromium key + Gecko metadata)")
    modes.add_argument("--windows-bridge", action="store_true", help="Build agent-continue-windows-bridge.zip with canonical bridge/ directory layout")
    modes.add_argument("--chatgpt-app-id", help="Build a separate private ZIP using a verified registered ChatGPT app ID; requires an external --output-dir")
    parser.add_argument("--source-revision", help="Reviewed full repository commit (40 lowercase hex characters); required for Windows --source")
    parser.add_argument("--setup-release-dir", type=Path, help="Completed combined Windows setup asset directory")
    parser.add_argument("--setup-release-receipt", type=Path, help="Matching completed combined build receipt")
    parser.add_argument("--output-dir", type=Path, help="Write to this directory instead of the project dist directory")
    args = parser.parse_args()
    if args.windows_bridge:
        if args.source or args.store or any(value is not None for value in (
                args.source_revision, args.setup_release_dir, args.setup_release_receipt)):
            parser.error("The Windows Bridge ZIP cannot be combined with extension packaging flags.")
        try:
            output = package_windows_bridge(ROOT, output_directory=args.output_dir)
        except (PackageError, OSError, UnicodeError) as error:
            parser.exit(1, f"Windows Bridge packaging failed: {error}\n")
        print(output)
        return
    if args.chatgpt_app_id is not None:
        if args.source or args.store or args.firefox or args.cws_pure or args.dev_unpacked or args.windows_bridge or any(value is not None for value in (
                args.source_revision, args.setup_release_dir, args.setup_release_receipt)):
            parser.error("The private ChatGPT ZIP cannot be combined with public packaging options.")
        try:
            output = package_private_chatgpt(args.chatgpt_app_id, args.output_dir)
        except (PackageError, OSError, RuntimeError) as error:
            parser.exit(1, f"Private ChatGPT packaging failed: {error}\n")
        print(output)
        return
    try:
        output = package_release(ROOT, include_source=args.source, store=args.store, output_directory=args.output_dir,
                                 windows_preview=args.windows_preview, windows_release=args.windows_release,
                                 firefox=args.firefox, cws_pure=args.cws_pure, dev_unpacked=args.dev_unpacked,
                                 source_revision=args.source_revision, setup_release_dir=args.setup_release_dir,
                                 setup_release_receipt=args.setup_release_receipt)
    except (PackageError, OSError, UnicodeError) as error:
        parser.exit(1, f"Public packaging failed: {error}\n")
    if args.windows_release:
        stem = "agent-continue-" + re.search(r"[0-9]+\.[0-9]+\.[0-9]+", output.name).group()
        print(output.with_name(stem + ".zip"))
        print(output.with_name(stem + "-store.zip"))
        if args.source:
            print(output)
    elif args.dev_unpacked:
        print(output)
        print(output.with_name(f"{output.stem}-firefox.zip"))
    else:
        print(output)


if __name__ == "__main__":
    main()

