"""Offline release archive regression tests; no browser or private inputs."""
from contextlib import redirect_stderr, redirect_stdout
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("release_package", ROOT / "scripts/package.py")
package = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(package)

PUBLIC_DOCS = (
    "docs/COMPOSER-PRIORITY.md",
    "docs/FILE_FORMATS.md",
    "docs/ROADMAP.md",
    "docs/STORE-LISTING.en.md",
)


class WindowsBridgeArchiveTests(unittest.TestCase):
    def test_supervisor_modules_and_policy_are_packaged_with_exact_bytes(self):
        with tempfile.TemporaryDirectory() as tmp:
            archive = package.package_windows_bridge(ROOT, Path(tmp))
            with zipfile.ZipFile(archive) as bundle:
                for name in ("bridge/auto-update.mjs", "bridge/release-policy.json"):
                    self.assertIn(name, bundle.namelist())
                    self.assertEqual(bundle.read(name), package.shipped_bytes(name, (ROOT / name).read_bytes()))
                policy = json.loads(bundle.read("bridge/release-policy.json"))
                self.assertEqual(set(policy), {"stateSchemaVersion", "autoUpdateAllowMajor", "requiresInstallerUpgrade"})
                self.assertEqual(policy["stateSchemaVersion"], 1)
                self.assertIsInstance(policy["autoUpdateAllowMajor"], bool)
                self.assertIsInstance(policy["requiresInstallerUpgrade"], bool)

    def test_bridge_rejects_mislabeled_runtime(self):
        payload = {name: (ROOT / src).read_bytes() for src, name in package.BRIDGE_PACKAGE_ENTRIES}
        version = package.validate_bridge_labels(payload)
        for name in ("bridge/streamable-http-server.mjs", "bridge/release-manager.mjs",
                     "native/desktop-commander/windows-full-mcp.mjs"):
            with self.subTest(name=name):
                changed = payload[name].replace(version, b"0.0.0")
                with self.assertRaises(package.PackageError):
                    package.validate_bridge_labels({**payload, name: changed})

    def test_extracted_bridge_starts_and_honors_pause(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            archive = package.package_windows_bridge(ROOT, root)
            extracted = root / "extracted"
            with zipfile.ZipFile(archive) as bundle:
                name = "bridge/tunnel-supervisor.mjs"
                self.assertEqual(bundle.read(name), package.shipped_bytes(name, (ROOT / name).read_bytes()))
                preflight = "native/bootstrap/ssh-preflight.mjs"
                self.assertIn(preflight, bundle.namelist())
                self.assertEqual(bundle.read(preflight), package.shipped_bytes(preflight, (ROOT / preflight).read_bytes()))
                bundle.extractall(extracted)
            # Resolve imports from the extracted payload, never from the checkout.
            subprocess.run(
                ["node", "--input-type=module", "-"],
                input=(ROOT / "tests/bridge-archive-smoke.mjs").read_text(encoding="utf-8"),
                text=True, cwd=extracted, check=True, timeout=30,
            )


class WindowsBridgeInstallerContractTests(unittest.TestCase):
    def setUp(self):
        self.source = (ROOT / "bridge/Install-WindowsBridge.ps1").read_text(encoding="utf-8")

    def test_installer_file_list_matches_trusted_release_allowlist(self):
        match = re.search(r"\$bridgeFiles = @\((.*?)\n\)", self.source, re.S)
        self.assertIsNotNone(match)
        files = re.findall(r"'([^']+)'", match.group(1))
        payload = {name: (ROOT / src).read_bytes() for src, name in package.BRIDGE_PACKAGE_ENTRIES}
        for required in ("auto-update.mjs", "release-policy.json", "bridge-events.mjs", "mcp-security.mjs"):
            self.assertIn(required, files)
        self.assertEqual(set(files), {name.removeprefix("bridge/") for name in payload
                                      if name.startswith("bridge/")} - {"README.md", "Install-AgentContinue-Bridge.cmd"})

    def test_trusted_shims_are_required_and_launcher_is_installed_last(self):
        match = re.search(r"\$supervisorShimFiles = @\((.*?)\n\s*\)", self.source, re.S)
        self.assertIsNotNone(match)
        files = re.findall(r"'([^']+)'", match.group(1))
        self.assertEqual(set(files), {"bridge-launcher.mjs", "auto-update.mjs", "release-manager.mjs",
                                      "bridge-events.mjs", "mcp-security.mjs"})
        self.assertEqual(files[-1], "bridge-launcher.mjs")
        self.assertIn("Install-BridgeTrustedShims", self.source)
        self.assertNotIn("if (Test-Path -LiteralPath $shimSrc -PathType Leaf)", self.source)

    def test_startup_argument_validation_accepts_only_one_supervisor_flag(self):
        engine = (ROOT / "bridge/one-click-engine.mjs").read_text(encoding="utf-8")
        self.assertIn("flag === '--workspace-only' || flag === '--workspace-read-only' || flag === '--supervisor'", engine)
        self.assertIn("if (flags.has(flag)) return null;", engine)
        installer_args = self.source.split("function Build-BridgeCliArgLine", 1)[1].split("function ", 1)[0]
        self.assertIn("$launcherArgLine = Build-BridgeCliArgLine $launcherCliEntry", self.source)
        self.assertRegex(installer_args, r"if \(\$Supervisor\).*?\+?=?\s*'--supervisor'")

    @unittest.skipUnless(shutil.which("powershell") or shutil.which("pwsh"), "PowerShell is unavailable")
    def test_installer_starts_supervisor_without_changing_child_arguments(self):
        shell = shutil.which("powershell") or shutil.which("pwsh")
        script = r'''
$ErrorActionPreference = 'Stop'
$source = [IO.File]::ReadAllText($env:INSTALLER_PATH)
$ast = [Management.Automation.Language.Parser]::ParseInput($source, [ref]$null, [ref]$null)
$node = $ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq 'Build-BridgeCliArgLine'}, $true)
. ([scriptblock]::Create($node.Extent.Text))
$effectiveMode='openai'; $Port=39140; $InstallDir='C:\fixture'; $OpenAIProfile='private-research'
$PublicUrl=''; $CloudflareToken=''; $WorkspaceOnly=$false; $WorkspaceReadOnly=$false; $Workspace=@('C:\work')
function Assert-Fixture([bool]$Value) { if (!$Value) { throw 'fixture failed' } }
$direct = Build-BridgeCliArgLine 'C:\fixture\app\bridge\windows-bridge-cli.mjs'
$supervised = Build-BridgeCliArgLine 'C:\fixture\launcher\bridge-launcher.mjs' $true
Assert-Fixture ($direct -cnotmatch '--supervisor')
Assert-Fixture (($supervised.Replace('--supervisor ','') -replace [regex]::Escape('C:\fixture\launcher\bridge-launcher.mjs'), 'ENTRY') -ceq ($direct -replace [regex]::Escape('C:\fixture\app\bridge\windows-bridge-cli.mjs'), 'ENTRY'))
$parts = $supervised -split ' '
Assert-Fixture (@($parts | Where-Object { $_ -ceq 'start' }).Count -eq 1)
Assert-Fixture (@($parts | Where-Object { $_ -ceq '--supervisor' }).Count -eq 1)
'PASS'
'''
        env = {**os.environ, "INSTALLER_PATH": str(ROOT / "bridge/Install-WindowsBridge.ps1")}
        result = subprocess.run([shell, "-NoProfile", "-NonInteractive", "-Command", script],
                                capture_output=True, text=True, env=env, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)

    @unittest.skipUnless(shutil.which("powershell") or shutil.which("pwsh"), "PowerShell is unavailable")
    def test_installer_observation_and_launch_require_live_supervisor_and_child(self):
        shell = shutil.which("powershell") or shutil.which("pwsh")
        script = r'''
$ErrorActionPreference = 'Stop'
$source = [IO.File]::ReadAllText($env:INSTALLER_PATH)
$ast = [Management.Automation.Language.Parser]::ParseInput($source, [ref]$null, [ref]$null)
foreach ($name in 'Get-BridgeDaemonObservation','Test-BridgeSameDaemonObservation','Start-BridgeDaemonWithVerifiedIdentity') {
  $node = $ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name}, $true)
  . ([scriptblock]::Create($node.Extent.Text))
}
function Assert-Fixture([bool]$Value, [string]$Label) { if (!$Value) { throw "fixture failed: $Label" } }
# Join-Path and the identity check use the host filesystem's path rules.
$InstallDir=[IO.Path]::GetFullPath((Join-Path ([IO.Path]::GetTempPath()) 'bridge-fixture'))
$Port=39140; $nodeExe=Join-Path $InstallDir 'node.exe'; $effectiveMode='openai'; $OpenAIProfile='fixture'
$started=[datetime]::new(2026,1,1,12,0,0,400,[DateTimeKind]::Utc)
$script:supervisorAlive=$true; $script:parentPid=45678; $script:receiptSupervisor=45678; $script:identitySupervisor=45678
function Read-BridgeRuntimeFile([string]$Path) {
  if ($Path.EndsWith('local-control-token.txt')) { return 'fixture' }
  return (@{port=$Port; pid=12345; supervisorPid=$script:receiptSupervisor; updatedAt='2026-01-01T12:00:00.401Z'} | ConvertTo-Json -Compress)
}
function Get-NetTCPConnection { [pscustomobject]@{State='Listen'; LocalAddress='127.0.0.1'; LocalPort=$Port; OwningProcess=12345} }
function Get-Process {
  [CmdletBinding()] param([int]$Id)
  if ($Id -eq 45678 -and !$script:supervisorAlive) { throw 'gone' }
  [pscustomobject]@{Id=$Id; Path=$nodeExe; StartTime=$started; HasExited=$false}
}
function Get-CimInstance {
  [CmdletBinding()] param($ClassName, $Filter)
  [pscustomobject]@{ProcessId=12345; ParentProcessId=$script:parentPid}
}
function Invoke-RestMethod {
  [CmdletBinding()] param($Uri, $Headers, [switch]$UseBasicParsing, [int]$TimeoutSec, [int]$MaximumRedirection)
  Assert-Fixture ($Headers['X-Bridge-Local-Token'] -ceq 'fixture') 'authenticated identity'
  [pscustomobject]@{ok=$true; pid=12345; supervisorPid=$script:identitySupervisor; port=$Port; dataDir=$InstallDir; mode='openai'; profile='fixture'; releaseId='5.22.0-abcdef123456'}
}
$matched=Get-BridgeDaemonObservation $InstallDir $Port
Assert-Fixture ($matched.State -eq 'Authenticated' -and $matched.SupervisorPid -eq 45678) 'supervised authenticated child'
foreach ($change in @(
  { $script:supervisorAlive=$false },
  { $script:parentPid=1 },
  { $script:receiptSupervisor=1 },
  { $script:identitySupervisor=1 }
)) {
  $script:supervisorAlive=$true; $script:parentPid=45678; $script:receiptSupervisor=45678; $script:identitySupervisor=45678
  & $change
  Assert-Fixture ((Get-BridgeDaemonObservation $InstallDir $Port).State -eq 'Unverified') 'reject broken supervisor relationship'
}
$script:supervisorAlive=$true; $script:parentPid=45678; $script:receiptSupervisor=45678; $script:identitySupervisor=45678
$matched=Get-BridgeDaemonObservation $InstallDir $Port
$script:parentPid=1
Assert-Fixture (!(Test-BridgeSameDaemonObservation $matched (Get-BridgeDaemonObservation $InstallDir $Port))) 'supervisor identity participates in stability'
$script:parentPid=45678
$script:receiptSupervisor=$null
$script:identitySupervisor=$null
$direct=Get-BridgeDaemonObservation $InstallDir $Port
Assert-Fixture ($direct.State -eq 'Authenticated' -and $direct.SupervisorPid -eq 0) 'legacy direct child retained'
$script:receiptSupervisor=45678
function Assert-BridgeStartupPreflight { @{Task=$null; Shortcut=$null} }
$launcherArgLine='fixture --supervisor'; $launcherCliEntry=$env:INSTALLER_PATH; $script:launches=0
function Start-Process {
  [CmdletBinding()] param($FilePath, $ArgumentList, $WorkingDirectory, $WindowStyle, [switch]$PassThru)
  Assert-Fixture ($ArgumentList -ceq $launcherArgLine) 'launch supervisor only'
  $script:launches++
  [pscustomobject]@{Id=45678; HasExited=$false}
}
$script:observations=[Collections.Queue]::new()
$script:observations.Enqueue(@{State='Absent'}); $script:observations.Enqueue(@{State='Absent'})
$script:observations.Enqueue(@{State='Authenticated'; SupervisorPid=45678; Pid=12345; Port=$Port; ReleaseId='5.22.0-abcdef123456'; Data=@{}})
$script:observationCalls=0
function Get-BridgeDaemonObservation {
  param($DataDir, $RequestedPort, $ExpectedPid, $ExpectedSupervisorPid)
  $script:observationCalls++
  if ($script:observationCalls -eq 3) { Assert-Fixture ($ExpectedSupervisorPid -eq 45678) 'readiness expected captured supervisor PID' }
  $script:observations.Dequeue()
}
$result=Start-BridgeDaemonWithVerifiedIdentity -ExpectedReleaseId '5.22.0-abcdef123456'
Assert-Fixture ($result.Origin -eq 'launched' -and $result.ReleaseId -ceq '5.22.0-abcdef123456' -and $script:launches -eq 1) 'verified supervisor launch'
'PASS'
'''
        env = {**os.environ, "INSTALLER_PATH": str(ROOT / "bridge/Install-WindowsBridge.ps1")}
        result = subprocess.run([shell, "-NoProfile", "-NonInteractive", "-Command", script],
                                capture_output=True, text=True, env=env, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)

    @unittest.skipUnless(shutil.which("powershell") or shutil.which("pwsh"), "PowerShell is unavailable")
    def test_missing_trusted_shim_fails_before_any_shim_write(self):
        shell = shutil.which("powershell") or shutil.which("pwsh")
        script = r'''
$ErrorActionPreference = 'Stop'
$source = [IO.File]::ReadAllText($env:INSTALLER_PATH)
$ast = [Management.Automation.Language.Parser]::ParseInput($source, [ref]$null, [ref]$null)
$node = $ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq 'Install-BridgeTrustedShims'}, $true)
if (!$node) { throw 'missing trusted shim installer' }
. ([scriptblock]::Create($node.Extent.Text))
$script:writes=[Collections.Generic.List[string]]::new()
function Assert-BridgeNonReparseDirectoryIfExists { param($DirPath,$ErrorCode) }
function Get-BridgeSha256([string]$Path) { return [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash([IO.File]::ReadAllBytes($Path))).Replace('-','').ToLowerInvariant() }
function Write-BridgeFileAtomic { param($DestinationPath,$Bytes) $script:writes.Add($DestinationPath) }
$root=Join-Path ([IO.Path]::GetTempPath()) ('ac-shim-test-'+[Guid]::NewGuid().ToString('N'))
try {
  $null=New-Item -ItemType Directory -Path (Join-Path $root 'source'),(Join-Path $root 'install\launcher') -Force
  foreach ($name in 'auto-update.mjs','release-manager.mjs','bridge-events.mjs','mcp-security.mjs','bridge-launcher.mjs','mcp-stdio-launcher.mjs') {
    Set-Content -LiteralPath (Join-Path $root "source\$name") -Value $name
  }
  Install-BridgeTrustedShims -SourceBridgeDir (Join-Path $root 'source') -TargetLauncherDir (Join-Path $root 'install\launcher')
  if ($script:writes[-1] -ine (Join-Path $root 'install\launcher\bridge-launcher.mjs')) { throw 'launcher activated before dependencies' }
  $script:writes.Clear()
  Remove-Item -LiteralPath (Join-Path $root 'source\mcp-security.mjs')
  try { Install-BridgeTrustedShims -SourceBridgeDir (Join-Path $root 'source') -TargetLauncherDir (Join-Path $root 'install\launcher'); throw 'unexpected success' }
  catch { if ($_.Exception.Message -notlike '*Required trusted supervisor shim missing*') { throw } }
  if ($script:writes.Count) { throw 'partial shim publication before source validation' }
  'PASS'
} finally { if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force } }
'''
        env = {**os.environ, "INSTALLER_PATH": str(ROOT / "bridge/Install-WindowsBridge.ps1")}
        result = subprocess.run([shell, "-NoProfile", "-NonInteractive", "-Command", script],
                                capture_output=True, text=True, env=env, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)


class FlatMcpParityTests(unittest.TestCase):
    def test_derived_entry_must_match_both_sources_and_unique_manifest_record(self):
        spec = importlib.util.spec_from_file_location("parity", ROOT / "scripts/check_version_parity.py")
        parity = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(parity)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            stage = root / "native/bootstrap"
            for rel in ("bridge/mcp-security.mjs", "native/desktop-commander/windows-full-mcp.mjs"):
                (root / rel).parent.mkdir(parents=True)
                (root / rel).write_bytes((ROOT / rel).read_bytes())
            subprocess.run(["node", str(ROOT / "native/bootstrap/build-package.mjs"), "--output", str(stage)],
                           check=True, capture_output=True)
            self.assertEqual(parity.check_flat_mcp(root), [])
            for file in (root / "bridge/mcp-security.mjs", root / "native/desktop-commander/windows-full-mcp.mjs",
                         stage / "payload/windows-full-mcp.mjs"):
                original = file.read_bytes()
                file.write_bytes(original + b"\n")
                self.assertTrue(parity.check_flat_mcp(root))
                file.write_bytes(original)
            path = stage / "payload-manifest.json"
            row = next(r for r in json.loads(path.read_bytes())["files"] if r["path"] == "windows-full-mcp.mjs")
            for rows in ([], [row, row], [dict(row, sha256="0" * 64)], [dict(row, bytes=0)]):
                path.write_text(json.dumps({"files": rows}), encoding="utf-8")
                self.assertTrue(parity.check_flat_mcp(root))


class PrivateChatGPTPackageTests(unittest.TestCase):
    app_id = "asdk_app_" + "a1" * 16

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.output_dir = Path(temp.name)

    def invoke(self, *args):
        with patch.object(sys, "argv", ["package.py", *args]), redirect_stdout(io.StringIO()) as output:
            package.main()
        return Path(output.getvalue().strip())

    def test_private_archive_contains_only_one_app_and_its_manifest(self):
        args = ("--chatgpt-app-id", self.app_id, "--output-dir", str(self.output_dir))
        output = self.invoke(*args)
        self.assertEqual(output, self.output_dir / "agent-continue-windows-private-chatgpt.zip")
        first = output.read_bytes()
        self.assertEqual(self.invoke(*args).read_bytes(), first)
        with zipfile.ZipFile(output) as archive:
            self.assertEqual(set(archive.namelist()), {".codex-plugin/plugin.json", ".app.json"})
            manifest = json.loads(archive.read(".codex-plugin/plugin.json"))
            self.assertEqual(manifest["apps"], "./.app.json")
            self.assertEqual(manifest["name"], "agent-continue-windows-private")
            self.assertNotIn(self.app_id, archive.read(".codex-plugin/plugin.json").decode())
            self.assertEqual(json.loads(archive.read(".app.json")),
                             {"apps": {manifest["name"]: {"id": self.app_id}}})
        self.assertEqual(list(self.output_dir.iterdir()), [output])

    def test_rejects_bad_app_references_and_public_modes_without_writing(self):
        for bad_id in ("tunnel_" + "1" * 32, "sk-example-not-a-key", "asdk_app_" + "1" * 31,
                       self.app_id + "\n", ""):
            with self.subTest(bad_id=bad_id), redirect_stderr(io.StringIO()) as errors, self.assertRaises(SystemExit):
                self.invoke("--chatgpt-app-id", bad_id, "--output-dir", str(self.output_dir))
            if bad_id:
                self.assertNotIn(bad_id, errors.getvalue())
            self.assertIn("registered ChatGPT app ID", errors.getvalue())
        for flag in ("--source", "--store", "--windows-release", "--windows-preview"):
            with self.subTest(flag=flag), redirect_stderr(io.StringIO()) as errors, self.assertRaises(SystemExit):
                self.invoke("--chatgpt-app-id", self.app_id, "--output-dir", str(self.output_dir), flag)
            self.assertNotIn("unrecognized arguments", errors.getvalue())
        self.assertEqual(list(self.output_dir.iterdir()), [])

    def test_requires_explicit_directory_outside_checkout(self):
        for directory_args in ((), ("--output-dir", str(ROOT / "dist"))):
            with self.subTest(directory_args=directory_args), redirect_stderr(io.StringIO()) as errors, self.assertRaises(SystemExit):
                self.invoke("--chatgpt-app-id", self.app_id, *directory_args)
            self.assertIn("outside the checkout", errors.getvalue())


class PackageTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        cache = {}
        names = set(package.RUNTIME_FILES) | set(package.SOURCE_FILES) | set(PUBLIC_DOCS)
        names.update({"scripts/prepare-npm-payload.mjs", "native/bootstrap/build-package.mjs",
                      "native/bootstrap/windows-release.mjs", "scripts/switch-manifest.mjs", "LOAD-UNPACKED.md"})
        names |= package.verified_vendor_files(ROOT, cache)
        for name in names:
            destination = self.root / name
            destination.parent.mkdir(parents=True, exist_ok=True)
            if name == "native/bootstrap/payload-manifest.json" and not (ROOT / name).exists():
                # CI's package-only job does not run the generated npm prepack stage.
                destination.write_text(json.dumps({"format": "agent-continue-payload", "version": 1,
                    "provider": {"name": "fixture", "version": "0.0.0"}, "files": []}) + "\n", encoding="utf-8")
                continue
            destination.write_bytes(package.read_public(ROOT, name, cache))
        for folder in ("tests", "scripts", ".github"):
            (self.root / folder).mkdir(exist_ok=True)
        self.manifest_path = self.root / "manifest.json"
        self.device_manifest = json.loads(self.manifest_path.read_bytes())
        stable = json.loads(self.manifest_path.read_bytes())
        stable["optional_permissions"].remove("nativeMessaging")
        loopback_set = {origin + "/*" for origin in package.WINDOWS_BRIDGE_LOOPBACK_ORIGINS}
        stable["optional_host_permissions"] = [
            item for item in stable.get("optional_host_permissions", [])
            if item not in loopback_set
        ]
        csp_ext = stable["content_security_policy"]["extension_pages"]
        for origin in package.WINDOWS_BRIDGE_LOOPBACK_ORIGINS:
            csp_ext = csp_ext.replace(" " + origin, "")
        stable["content_security_policy"]["extension_pages"] = csp_ext.split("; frame-src")[0]
        stable.pop("key", None)
        self.manifest_path.write_text(json.dumps(stable), encoding="utf-8")
        verifier_root = patch.object(package, "ROOT", self.root)
        verifier_root.start()
        self.addCleanup(verifier_root.stop)

    def test_release_versions_require_strict_semver_without_leading_zeroes(self):
        manifest_path = self.root / "manifest.json"
        original = json.loads(manifest_path.read_bytes())
        for version in ("01.2.3", "1.02.3", "1.2.03", "1.2", "1.2.3.4", "v1.2.3", "1.2.3-beta"):
            with self.subTest(version=version):
                manifest_path.write_text(json.dumps({**original, "version": version}), encoding="utf-8")
                with self.assertRaisesRegex(package.PackageError, "MAJOR.MINOR.PATCH"):
                    package.package_release(self.root)
                self.assertFalse((self.root / "dist").exists())
        manifest_path.write_text(json.dumps(original), encoding="utf-8")
        self.assertTrue(package.package_release(self.root).is_file())

    def test_runtime_allowlist_contains_imported_device_and_setup_modules(self):
        for name in ("native-bridge-diagnostics.js", "setup-payload-audit.js",
                     "native/bootstrap/payload-manifest.json"):
            self.assertIn(name, package.RUNTIME_FILES)

    def test_source_archive_includes_graphical_build_and_acceptance_tools(self):
        maintenance_files = (
            "native/bootstrap/native-publishers.json",
            "scripts/build-windows-graphical-installer.py",
            "scripts/prepare-windows-graphical-release.mjs",
            "scripts/Sign-WindowsRelease.ps1",
            "scripts/verify-acceptance.mjs",
            "scripts/observe-wku-boot-readiness.ps1",
            "tests/windows-graphical-installer-tests.py",
            "tests/acceptance-evidence-tests.mjs",
        )
        with zipfile.ZipFile(package.package_release(self.root, include_source=True)) as archive:
            names = set(archive.namelist())
            for name in maintenance_files:
                self.assertIn("AgentContinue/" + name, names)
        with zipfile.ZipFile(package.package_release(self.root)) as archive:
            names = set(archive.namelist())
            for name in maintenance_files:
                self.assertNotIn("AgentContinue/" + name, names)

    def test_boot_readiness_observer_is_read_only(self):
        source = (self.root / "scripts/observe-wku-boot-readiness.ps1").read_text(encoding="utf-8")
        for marker in ("Get-CimInstance", "Get-NetAdapter", "Get-ScheduledTask", "ActionsTaken = @()"):
            self.assertIn(marker, source)
        for forbidden in ("Start-Process", "Stop-Process", "Enable-ScheduledTask", "Disable-ScheduledTask",
                          "Start-ScheduledTask", "Stop-ScheduledTask", "Restart-NetAdapter", "Invoke-Expression"):
            self.assertNotIn(forbidden, source)

    def test_archive_layouts_and_manifest_resources(self):
        for source in (False, True):
            for store in (False, True):
                with self.subTest(source=source, store=store):
                    output = package.package_release(self.root, include_source=source, store=store)
                    first = output.read_bytes()
                    self.assertEqual(first, package.package_release(
                        self.root, include_source=source, store=store).read_bytes())
                    with zipfile.ZipFile(output) as archive:
                        prefix = "" if store else "AgentContinue/"
                        names = archive.namelist()
                        self.assertTrue(all(name.startswith(prefix) for name in names))
                        self.assertIn(prefix + "content.js", names)
                        self.assertIn(prefix + "current-account-setup.js", names)
                        self.assertEqual(archive.read(prefix + "current-account-setup.js"),
                                         (ROOT / "current-account-setup.js").read_bytes().replace(b"\r\n", b"\n"))
                        manifest = json.loads(archive.read(prefix + "manifest.json"))
                        relative = {name[len(prefix):] for name in names}
                        package.validate_manifest_files(manifest, relative)
                        self.assertFalse(any(part.lower() == "private" for name in names
                                             for part in Path(name).parts))
                        self.assertEqual("manifest.json" in names, store)

    def test_missing_content_file_is_rejected(self):
        (self.root / "content.js").unlink()
        with self.assertRaisesRegex(package.PackageError, "content.js"):
            package.package_release(self.root)
        self.assertFalse((self.root / "dist").exists())

    def test_pdf_legacy_or_unspecified_build_is_rejected(self):
        target = self.root / "vendor/pdfjs/SOURCE.json"
        source = json.loads(target.read_bytes())
        for build in (None, "legacy"):
            invalid = dict(source, build=build)
            target.write_text(json.dumps(invalid), encoding="utf-8")
            with self.subTest(build=build), self.assertRaisesRegex(package.PackageError, "modern"):
                package.package_release(self.root)
            self.assertFalse((self.root / "dist").exists())

    def test_only_reviewed_public_docs_are_read_and_packaged(self):
        # These ordinary eligible files are untracked in the temporary fixture.
        private_docs = (
            "docs/DEVELOPMENT-HANDOFF.md",
            "docs/RUNTIME-ACCEPTANCE.md",
            "docs/DEVICE-CONTROL.md",
            "docs/INSTALL-DESIGN.md",
            "docs/INSTALL-IMPLEMENTATION.md",
            "docs/REGISTRATION-REHEARSAL.md",
            "docs/WINDOWS-ADMIN-CONTROL-COMPLETION-DESIGN.md",
            "docs/WINDOWS-PREVIEW-START.md",
            "docs/WINDOWS-PREVIEW-PRIVACY.md",
            "docs/incidents/diagnostics.md",
            "docs/incidents/capture.png",
            "docs/plans/candidate-results.md",
            "docs/releases/next-candidate.md",
            "docs/new-public-guide.md",
        )
        for name in private_docs:
            target = self.root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(b"Synthetic operational material; never publish.\n")

        read_public = package.read_public

        def checked_read(root, filename, cache):
            self.assertNotIn(filename, private_docs, "Excluded documentation must not be read")
            return read_public(root, filename, cache)

        with patch.object(package, "read_public", side_effect=checked_read):
            for source in (False, True):
                for store in (False, True):
                    with self.subTest(source=source, store=store):
                        output = package.package_release(self.root, include_source=source, store=store)
                        with zipfile.ZipFile(output) as archive:
                            prefix = "" if store else "AgentContinue/"
                            docs = {name[len(prefix):] for name in archive.namelist()
                                    if name.startswith(prefix + "docs/")}
                            self.assertEqual(docs, set(PUBLIC_DOCS))
                            for name in PUBLIC_DOCS:
                                expected = (self.root / name).read_bytes()
                                if Path(name).suffix == ".md":
                                    expected = expected.replace(b"\r\n", b"\n")
                                self.assertEqual(archive.read(prefix + name), expected)

    def test_missing_reviewed_public_doc_is_rejected_before_output(self):
        (self.root / "docs/COMPOSER-PRIORITY.md").unlink()
        with self.assertRaisesRegex(package.PackageError, "COMPOSER-PRIORITY.md"):
            package.package_release(self.root, include_source=True)
        self.assertFalse((self.root / "dist").exists())

    def test_explicit_store_output_does_not_touch_default_dist(self):
        output_directory = self.root / "isolated-artifacts"
        output = package.package_release(self.root, store=True, output_directory=output_directory)
        self.assertEqual(output.parent, output_directory)
        self.assertFalse((self.root / "dist").exists())
        with zipfile.ZipFile(output) as archive:
            self.assertIn("setup.html", archive.namelist())
            self.assertFalse(any(name.startswith("tests/") for name in archive.namelist()))

    def test_windows_and_ci_line_endings_produce_identical_archive(self):
        output = package.package_release(self.root, store=True)
        before = output.read_bytes()
        target = self.root / "popup.js"
        target.write_bytes(target.read_bytes().replace(b"\r\n", b"\n").replace(b"\n", b"\r\n"))
        self.assertEqual(before, package.package_release(self.root, store=True).read_bytes())

    def test_github_and_store_release_payloads_match(self):
        github = package.package_release(self.root)
        store = package.package_release(self.root, store=True)
        version = self.device_manifest["version"]
        package.verify_distribution_pair(github, store, version)
        with self.assertRaisesRegex(package.PackageError, "version"):
            package.verify_distribution_pair(github, store, "999.0.0")

        source = self.root / "content.js"
        source.write_bytes(source.read_bytes() + b"\n// Store-only drift\n")
        changed = package.package_release(self.root, store=True)
        with self.assertRaisesRegex(package.PackageError, "different bytes"):
            package.verify_distribution_pair(github, changed, version)

    def test_distribution_pair_rejects_duplicate_and_case_colliding_members(self):
        github = package.package_release(self.root)
        store = package.package_release(self.root, store=True)
        version = self.device_manifest["version"]
        with zipfile.ZipFile(store, "a") as archive:
            archive.writestr("MANIFEST.JSON", archive.read("manifest.json"))
        with self.assertRaisesRegex(package.PackageError, "Duplicate"):
            package.verify_distribution_pair(github, store, version)

    def test_manifest_reference_not_in_allowlist_is_rejected(self):
        manifest_path = self.root / "manifest.json"
        manifest = json.loads(manifest_path.read_bytes())
        manifest["content_scripts"][0]["js"].append("missing-runtime.js")
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        with self.assertRaisesRegex(package.PackageError, "missing-runtime.js"):
            package.package_release(self.root, store=True)
        self.assertFalse((self.root / "dist").exists())

    def test_allowlist_omission_is_rejected(self):
        with patch.object(package, "RUNTIME_FILES", tuple(
                name for name in package.RUNTIME_FILES if name != "content.js")):
            with self.assertRaisesRegex(package.PackageError, "content.js"):
                package.package_release(self.root)

    def test_private_members_are_rejected(self):
        with self.assertRaises(package.PackageError):
            package.validate_manifest_files({}, {"private/secret.txt"})
        with self.assertRaises(package.PackageError):
            package.validate_manifest_files({"background": {"service_worker": "private/secret.js"}},
                                            {"background.js"})

    def test_device_candidate_cannot_take_the_stable_or_store_filename(self):
        self.manifest_path.write_text(json.dumps(self.device_manifest), encoding="utf-8")
        for store in (False, True):
            with self.subTest(store=store), self.assertRaisesRegex(package.PackageError, "use --windows-preview"):
                package.package_release(self.root, store=store)
        self.assertFalse((self.root / "dist").exists())

    def test_windows_preview_has_its_own_identity_label_and_privacy_scope(self):
        self.manifest_path.write_text(json.dumps(self.device_manifest), encoding="utf-8")
        privacy = self.root / package.WINDOWS_PREVIEW_PRIVACY
        privacy.write_text("Synthetic Windows preview privacy statement.\n", encoding="utf-8")
        (self.root / "docs" / "DEVELOPMENT-HANDOFF.md").write_text("unshipped maintainer material", encoding="utf-8")
        output = package.package_release(self.root, windows_preview=True)
        self.assertEqual(output.name, f"agent-continue-{self.device_manifest['version']}-windows-device-preview.zip")
        with zipfile.ZipFile(output) as archive:
            self.assertNotIn("manifest.json", archive.namelist())
            manifest = json.loads(archive.read("AgentContinue/manifest.json"))
            self.assertNotIn("key", manifest)
            self.assertIn("Windows device preview", manifest["version_name"])
            self.assertEqual(manifest["optional_permissions"], self.device_manifest["optional_permissions"])
            self.assertEqual(archive.read("AgentContinue/PRIVACY.md"), b"Synthetic Windows preview privacy statement.\n")
            self.assertFalse(any(name.endswith(("DEVELOPMENT-HANDOFF.md", "DEVICE-CONTROL.md")) for name in archive.namelist()))
        for options in ({"store": True}, {"include_source": True}):
            with self.subTest(options=options), self.assertRaisesRegex(package.PackageError, "unpacked candidate"):
                package.package_release(self.root, windows_preview=True, **options)

    def test_windows_preview_label_changes_with_shipped_bytes_at_same_version(self):
        self.manifest_path.write_text(json.dumps(self.device_manifest), encoding="utf-8")
        (self.root / package.WINDOWS_PREVIEW_PRIVACY).write_text("Synthetic privacy.\n", encoding="utf-8")

        def build():
            output = package.package_release(self.root, windows_preview=True)
            with zipfile.ZipFile(output) as archive:
                manifest = json.loads(archive.read("AgentContinue/manifest.json"))
            self.assertEqual(manifest["version"], self.device_manifest["version"])
            self.assertRegex(manifest["version_name"], r" Windows device preview \([a-f0-9]{16}\)$")
            return manifest["version_name"], output.read_bytes()

        original = build()
        target = self.root / "popup.js"
        normalized = target.read_bytes().replace(b"\r\n", b"\n")
        target.write_bytes(normalized.replace(b"\n", b"\r\n"))
        self.assertEqual(build(), original)
        (self.root / "unshipped-test.txt").write_text("not in the preview", encoding="utf-8")
        self.assertEqual(build(), original)
        target.write_bytes(normalized + b"\n// Same version, changed shipped input.\n")
        self.assertNotEqual(build()[0], original[0])

    def test_windows_preview_contains_local_static_module_imports(self):
        self.manifest_path.write_text(json.dumps(self.device_manifest), encoding="utf-8")
        (self.root / package.WINDOWS_PREVIEW_PRIVACY).write_text("Synthetic privacy.\n", encoding="utf-8")
        with zipfile.ZipFile(package.package_release(self.root, windows_preview=True)) as archive:
            members = [name.removeprefix("AgentContinue/") for name in archive.namelist()]
            modules = {name: archive.read("AgentContinue/" + name).decode("utf-8") for name in members
                       if not name.startswith("vendor/") and Path(name).suffix in (".js", ".mjs")}
        check = subprocess.run(["node", "--no-warnings", "--experimental-vm-modules", "--input-type=module", "-e", r"""
            import fs from 'node:fs';
            import { SourceTextModule } from 'node:vm';
            const { members, modules } = JSON.parse(fs.readFileSync(0, 'utf8'));
            const shipped = new Set(members), origin = 'https://extension.invalid';
            const missing = [];
            for (const [name, source] of Object.entries(modules)) {
              const module = new SourceTextModule(source, { identifier: name });
              const imports = module.moduleRequests?.map(request => request.specifier) ?? module.dependencySpecifiers;
              for (const specifier of imports) {
                if (!/^(?:\.\.?\/|\/)/.test(specifier)) continue;
                const url = new URL(specifier, `${origin}/${name}`);
                if (url.origin !== origin || !shipped.has(decodeURIComponent(url.pathname.slice(1)))) {
                  missing.push(`${name}: ${specifier}`);
                }
              }
            }
            console.log(JSON.stringify(missing));
        """], input=json.dumps({"members": members, "modules": modules}), text=True,
            capture_output=True, check=True, timeout=15)
        self.assertEqual(json.loads(check.stdout), [])

    def prepare_windows_release(self, version="3.0.0"):
        manifest = dict(self.device_manifest, version=version)
        manifest.pop("version_name", None)
        self.manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        (self.root / "PRIVACY.md").write_text(
            f"Canonical public Windows privacy for v{version}.\n"
            "Optional nativeMessaging; selected-account file/shell/process access.\n"
            "Separate OS/platform grants, official transport, Pause and Revoke.\n",
            encoding="utf-8")
        self.setup_inputs = self.synthetic_setup_closure(version)
        return manifest

    def synthetic_setup_closure(self, version):
        # Data-only fixtures exercise the real verifier. These opaque synthetic
        # ZIPs/receipts are not evidence of a builder, Plan, signing or installation.
        directory = self.root / "synthetic-sidecars"
        directory.mkdir(exist_ok=True)
        assets = {}
        self.setup_payload_manifest = (json.dumps({"format": "agent-continue-payload", "version": 1,
            "provider": {"name": "@wonderwhy-er/desktop-commander", "version": "0.3.1"},
            "files": [{"path": "official-startup-runtime.mjs", "bytes": 1, "sha256": "c" * 64}]}) + "\n").encode("ascii")
        for name in ("agent-continue-setup.zip", "agent-continue-windows-administrator-x64.zip"):
            with zipfile.ZipFile(directory / name, "w") as archive:
                archive.writestr("SYNTHETIC.txt", "Not a deployable Windows runtime.\n")
                if name == "agent-continue-setup.zip":
                    archive.writestr("payload-manifest.json", self.setup_payload_manifest)
            assets[name] = hashlib.sha256((directory / name).read_bytes()).hexdigest()
        sources = {"Stage-WindowsAdministratorBundle.ps1": b"# Synthetic stager; never executed.\n"}
        assets.update({name: hashlib.sha256(data).hexdigest() for name, data in sources.items()})
        sources["install-administrator.ps1"] = (
            f"$script:acReleaseTag = 'v{version}'\n"
            f"$script:acAdministratorBundleSha256 = '{assets['agent-continue-windows-administrator-x64.zip']}'\n"
            f"$script:acAdministratorStagerSha256 = '{assets['Stage-WindowsAdministratorBundle.ps1']}'\n"
        ).encode("ascii")
        assets["install-administrator.ps1"] = hashlib.sha256(sources["install-administrator.ps1"]).hexdigest()
        sources["install.ps1"] = (
            f"$script:acReleaseTag = 'v{version}'\n"
            f"$script:acAdministratorInstallerSha256 = '{assets['install-administrator.ps1']}'\n"
        ).encode("ascii")
        assets["install.ps1"] = hashlib.sha256(sources["install.ps1"]).hexdigest()
        sums = dict(assets, **{"bin.mjs": "a" * 64,
                              "payload-manifest.json": hashlib.sha256(self.setup_payload_manifest).hexdigest()})
        sources["SHA256SUMS.txt"] = "".join(f"{digest}  {name}\n" for name, digest in sorted(sums.items())).encode("ascii")
        assets["SHA256SUMS.txt"] = hashlib.sha256(sources["SHA256SUMS.txt"]).hexdigest()
        for name, data in sources.items():
            (directory / name).write_bytes(data)
        receipt = {
            "testOnly": "Synthetic closure, not an actual builder or stager Plan result",
            "built": True, "combinedBuilt": True, "deliveryContract": "combined-public",
            "administratorBundleVerified": True, "administratorStagerPlan": True,
            "installed": False, "published": False, "releaseTag": f"v{version}",
            "sha256": assets["agent-continue-setup.zip"],
            "administratorBundleSha256": assets["agent-continue-windows-administrator-x64.zip"],
            "assets": assets,
        }
        receipt_path = self.root / "synthetic-build-receipt.json"
        receipt_path.write_text(json.dumps(receipt), encoding="utf-8")
        return {"setup_release_dir": directory, "setup_release_receipt": receipt_path}

    def assert_setup_refusal_preserves_outputs(self, options):
        original = (self.root / "setup-entry-release.js").read_bytes()
        self.refusal_case = getattr(self, "refusal_case", 0) + 1
        fresh = self.root / f"fresh-output-{self.refusal_case}"
        existing = self.root / f"existing-output-{self.refusal_case}"
        existing.mkdir()
        outputs = {f"agent-continue-3.0.0{suffix}.zip": f"Previous {suffix or 'GitHub'} build".encode()
                   for suffix in ("", "-store", "-source")}
        outputs["unrelated.txt"] = b"Preserve unrelated output"
        for name, data in outputs.items():
            (existing / name).write_bytes(data)
        for destination in (fresh, existing):
            with self.subTest(destination=destination), \
                    patch.object(package, "stage_archive", wraps=package.stage_archive) as stage, \
                    patch.object(package.os, "replace", wraps=package.os.replace) as replace:
                with self.assertRaisesRegex(package.PackageError, "combined.*setup|setup.*verified"):
                    package.package_release(self.root, windows_release=True, include_source=True,
                                            source_revision="a1" * 20, output_directory=destination, **options)
                stage.assert_not_called()
                replace.assert_not_called()
            self.assertFalse(fresh.exists())
            self.assertEqual({p.name: p.read_bytes() for p in existing.iterdir()}, outputs)
            self.assertEqual((self.root / "setup-entry-release.js").read_bytes(), original)
            self.assertFalse((self.root / "dist").exists())

    def test_windows_release_requires_both_combined_setup_inputs_before_output(self):
        self.prepare_windows_release()
        for options in ({}, {"setup_release_dir": self.setup_inputs["setup_release_dir"]},
                        {"setup_release_receipt": self.setup_inputs["setup_release_receipt"]}):
            with self.subTest(options=options):
                self.assert_setup_refusal_preserves_outputs(options)

    def test_windows_release_cli_requires_explicit_closure_arguments(self):
        self.prepare_windows_release()
        for flags in ([], ["--setup-release-dir", str(self.setup_inputs["setup_release_dir"])],
                      ["--setup-release-receipt", str(self.setup_inputs["setup_release_receipt"])]):
            with self.subTest(flags=flags), \
                    patch("sys.argv", ["package.py", "--windows-release", *flags]), \
                    patch("sys.stderr", new_callable=io.StringIO) as errors, \
                    patch("sys.stdout", new_callable=io.StringIO) as output:
                with self.assertRaises(SystemExit) as exit_status:
                    package.main()
                self.assertEqual(exit_status.exception.code, 1)
                self.assertIn("combined setup", errors.getvalue())
                self.assertEqual(output.getvalue(), "")
                self.assertFalse((self.root / "dist").exists())

    def test_windows_release_rejects_invalid_or_wrong_version_builder_receipts_before_output(self):
        self.prepare_windows_release()
        receipt_path = self.setup_inputs["setup_release_receipt"]
        valid = json.loads(receipt_path.read_bytes())
        changes = (
            {"built": False}, {"combinedBuilt": False}, {"deliveryContract": "source-only"},
            {"administratorBundleVerified": False}, {"administratorStagerPlan": False},
            {"installed": True}, {"published": True}, {"releaseTag": "v9.9.9"},
            {"sha256": "0" * 64}, {"administratorBundleSha256": "0" * 64},
            {"assets": {}},
        )
        for data in (b"not-json", b"{}", b"null", b"[]", *(json.dumps(dict(valid, **c)).encode() for c in changes)):
            receipt_path.write_bytes(data)
            with self.subTest(receipt=data):
                self.assert_setup_refusal_preserves_outputs(self.setup_inputs)
        receipt_path.unlink()
        self.assert_setup_refusal_preserves_outputs(self.setup_inputs)

    def test_windows_release_checks_every_setup_asset_before_output(self):
        self.prepare_windows_release()
        directory = self.setup_inputs["setup_release_dir"]
        for asset in sorted(directory.iterdir()):
            original = asset.read_bytes()
            try:
                for data in (None, original + b"tampered"):
                    if data is None:
                        asset.unlink()
                    else:
                        asset.write_bytes(data)
                    with self.subTest(asset=asset.name, missing=data is None):
                        self.assert_setup_refusal_preserves_outputs(self.setup_inputs)
            finally:
                asset.write_bytes(original)

    def test_windows_release_rejects_receipt_and_setup_pin_mismatches_before_output(self):
        self.prepare_windows_release()
        directory = self.setup_inputs["setup_release_dir"]
        receipt_path = self.setup_inputs["setup_release_receipt"]
        valid = json.loads(receipt_path.read_bytes())
        original = {entry.name: entry.read_bytes() for entry in directory.iterdir()}
        cases = [
            ("install.ps1", b"v3.0.0", b"v9.9.9"),
            ("install-administrator.ps1", b"v3.0.0", b"v9.9.9"),
            ("install.ps1", valid["assets"]["install-administrator.ps1"].encode(), b"0" * 64),
            ("install-administrator.ps1", valid["assets"]["agent-continue-windows-administrator-x64.zip"].encode(), b"0" * 64),
            ("install-administrator.ps1", valid["assets"]["Stage-WindowsAdministratorBundle.ps1"].encode(), b"0" * 64),
        ]
        for name, before, after in cases:
            try:
                changed = dict(original)
                self.assertEqual(changed[name].count(before), 1)
                changed[name] = changed[name].replace(before, after)
                if name == "install-administrator.ps1":
                    changed["install.ps1"] = changed["install.ps1"].replace(
                        valid["assets"][name].encode(), hashlib.sha256(changed[name]).hexdigest().encode())
                assets = {asset: hashlib.sha256(data).hexdigest() for asset, data in changed.items()
                          if asset != "SHA256SUMS.txt"}
                sums = dict(assets, **{"bin.mjs": "a" * 64, "payload-manifest.json": "b" * 64})
                changed["SHA256SUMS.txt"] = "".join(f"{digest}  {asset}\n" for asset, digest in sorted(sums.items())).encode("ascii")
                assets["SHA256SUMS.txt"] = hashlib.sha256(changed["SHA256SUMS.txt"]).hexdigest()
                for asset, data in changed.items():
                    (directory / asset).write_bytes(data)
                receipt = dict(valid, assets=assets)
                receipt_path.write_text(json.dumps(receipt), encoding="utf-8")
                with self.subTest(asset=name, pin=before):
                    self.assertEqual(receipt["sha256"], assets["agent-continue-setup.zip"])
                    self.assertEqual(receipt["administratorBundleSha256"], assets["agent-continue-windows-administrator-x64.zip"])
                    check = package.subprocess.run([
                        "node", "--input-type=module", "-e",
                        "import fs from 'node:fs';import{pathToFileURL}from'node:url';"
                        "const api=await import(pathToFileURL(process.argv[1]));"
                        "const receipt=JSON.parse(fs.readFileSync(process.argv[3],'utf8'));"
                        "try{api.validateWindowsRelease(process.argv[2],api.metadataFromBuildReceipt(receipt,'3.0.0'));"
                        "console.log('accepted')}catch(error){console.log(error.message)}",
                        str(self.root / "native/bootstrap/windows-release.mjs"), str(directory), str(receipt_path)],
                        capture_output=True, timeout=45, check=False)
                    self.assertEqual(check.returncode, 0, check.stderr)
                    self.assertEqual(check.stdout.strip(), b"windows_release_pin",
                                     "All checksums must match; only the targeted embedded pin is invalid")
                    self.assert_setup_refusal_preserves_outputs(self.setup_inputs)
            finally:
                for asset, data in original.items():
                    (directory / asset).write_bytes(data)
                receipt_path.write_text(json.dumps(valid), encoding="utf-8")
        sums = directory / "SHA256SUMS.txt"
        invalid = original["SHA256SUMS.txt"].replace(valid["assets"]["install.ps1"].encode(), b"0" * 64)
        sums.write_bytes(invalid)
        receipt_path.write_text(json.dumps(dict(valid, assets=dict(valid["assets"], **{
            "SHA256SUMS.txt": hashlib.sha256(invalid).hexdigest()}))), encoding="utf-8")
        self.assert_setup_refusal_preserves_outputs(self.setup_inputs)

    def test_windows_release_rejects_a_projection_for_another_version_before_output(self):
        self.prepare_windows_release()
        descriptor = {"format": "agent-continue-windows-setup-entry", "version": 1,
                      "releaseTag": "v9.9.9", "entryUrl": package.SOURCE_REPOSITORY + "/releases/download/v9.9.9/install.ps1",
                      "entrySha256": "a" * 64, "sumsSha256": "b" * 64}
        result = type("Result", (), {"returncode": 0, "stderr": b"", "stdout": json.dumps(descriptor).encode()})()
        with patch.object(package.shutil, "which", return_value="node"), \
                patch.object(package.subprocess, "run", return_value=result):
            self.assert_setup_refusal_preserves_outputs(self.setup_inputs)

    def test_windows_release_builds_and_verifies_both_layouts_from_one_snapshot(self):
        manifest = self.prepare_windows_release()
        original = self.manifest_path.read_bytes()
        verify_pair = package.verify_distribution_pair

        def checked_pair(github, store, version):
            # Mutating an input after capture cannot split the two inventories.
            (self.root / "content.js").write_bytes(b"changed after capture")
            verify_pair(github, store, version)

        with patch.object(package, "verify_distribution_pair", side_effect=checked_pair) as verify:
            output = package.package_release(self.root, windows_release=True, **self.setup_inputs)
        store = output.with_name("agent-continue-3.0.0-store.zip")
        self.assertEqual(output.name, "agent-continue-3.0.0.zip")
        verify.assert_called_once()
        self.assertEqual(verify.call_args.args[2], "3.0.0")
        verify_pair(output, store, "3.0.0")
        self.assertEqual(self.manifest_path.read_bytes(), original)
        for path, prefix in ((output, "AgentContinue/"), (store, "")):
            with self.subTest(path=path), zipfile.ZipFile(path) as archive:
                shipped = json.loads(archive.read(prefix + "manifest.json"))
                self.assertNotIn("version_name", shipped)
                self.assertNotIn("key", shipped)
                self.assertEqual(shipped["optional_permissions"], manifest["optional_permissions"])
                self.assertEqual(shipped["content_security_policy"], manifest["content_security_policy"])
                self.assertEqual(archive.read(prefix + "PRIVACY.md"),
                                 (self.root / "PRIVACY.md").read_bytes().replace(b"\r\n", b"\n"))
                self.assertFalse(any("WINDOWS-PREVIEW" in name for name in archive.namelist()))

    def test_windows_release_store_selector_still_builds_verified_pair(self):
        self.prepare_windows_release()
        output = package.package_release(self.root, windows_release=True, store=True, **self.setup_inputs)
        self.assertEqual(output.name, "agent-continue-3.0.0-store.zip")
        package.verify_distribution_pair(output.with_name("agent-continue-3.0.0.zip"), output, "3.0.0")

    def test_setup_entry_projection_is_identical_in_both_archives_without_source_writes(self):
        self.prepare_windows_release()
        original = (self.root / "setup-entry-release.js").read_bytes()
        working_manifest = self.root / "native/bootstrap/payload-manifest.json"
        stale = b'{"format":"older-worktree-snapshot"}\n'
        working_manifest.write_bytes(stale)
        receipt = json.loads(self.setup_inputs["setup_release_receipt"].read_bytes())
        descriptor = {"format": "agent-continue-windows-setup-entry", "version": 1,
                      "releaseTag": "v3.0.0", "entryUrl": package.SOURCE_REPOSITORY + "/releases/download/v3.0.0/install.ps1",
                      "entrySha256": receipt["assets"]["install.ps1"],
                      "sumsSha256": receipt["assets"]["SHA256SUMS.txt"]}
        with patch.object(package.subprocess, "run", wraps=package.subprocess.run) as run:
            github = package.package_release(self.root, windows_release=True, **self.setup_inputs)
        self.assertIn("--setup-release-json", run.call_args.args[0])
        self.assertEqual(run.call_args.kwargs["timeout"], 45)
        run.assert_called_once()
        expected = ("export const SETUP_ENTRY_RELEASE = Object.freeze(" +
                    json.dumps(descriptor, separators=(",", ":"), ensure_ascii=True) + ");\n" +
                    "export const WINDOWS_GRAPHICAL_INSTALLER_RELEASE = Object.freeze(null);\n").encode("ascii")
        with zipfile.ZipFile(github) as archive, zipfile.ZipFile(github.with_name("agent-continue-3.0.0-store.zip")) as store:
            projected = archive.read("AgentContinue/setup-entry-release.js")
            self.assertEqual(projected, store.read("setup-entry-release.js"))
            self.assertEqual(projected, expected)
            self.assertEqual(archive.read("AgentContinue/native/bootstrap/payload-manifest.json"), self.setup_payload_manifest)
            self.assertEqual(store.read("native/bootstrap/payload-manifest.json"), self.setup_payload_manifest)
            for name, field in (("install.ps1", "entrySha256"), ("SHA256SUMS.txt", "sumsSha256")):
                self.assertEqual(descriptor[field], hashlib.sha256((self.setup_inputs["setup_release_dir"] / name).read_bytes()).hexdigest())
        self.assertEqual((self.root / "setup-entry-release.js").read_bytes(), original)
        self.assertEqual(working_manifest.read_bytes(), stale)

    def test_setup_payload_manifest_snapshot_rejects_archive_changed_after_setup_verification(self):
        self.prepare_windows_release()
        directory = self.setup_inputs["setup_release_dir"]
        archive = directory / "agent-continue-setup.zip"
        sums_digest = hashlib.sha256((directory / "SHA256SUMS.txt").read_bytes()).hexdigest()
        self.assertEqual(package.project_setup_payload_manifest(directory, sums_digest), self.setup_payload_manifest)
        archive.write_bytes(archive.read_bytes() + b"changed after projection")
        with self.assertRaisesRegex(package.PackageError, "combined Windows setup payload manifest"):
            package.project_setup_payload_manifest(directory, sums_digest)

    def test_setup_projection_validates_and_emits_the_graphical_descriptor(self):
        self.prepare_windows_release()
        receipt = json.loads(self.setup_inputs["setup_release_receipt"].read_bytes())
        setup_entry = {"format": "agent-continue-windows-setup-entry", "version": 1,
                       "releaseTag": "v3.0.0",
                       "entryUrl": package.SOURCE_REPOSITORY + "/releases/download/v3.0.0/install.ps1",
                       "entrySha256": receipt["assets"]["install.ps1"],
                       "sumsSha256": receipt["assets"]["SHA256SUMS.txt"]}
        graphical = {"format": "agent-continue-windows-graphical-installer", "version": 1,
                     "releaseTag": "v3.0.0", "arch": "x64", "byteLength": 512,
                     "sha256": "a" * 64, "publisherThumbprint": "b" * 40}
        output = json.dumps({"setupEntry": setup_entry, "graphicalInstaller": graphical}).encode()
        result = type("Result", (), {"returncode": 0, "stderr": b"", "stdout": output})()
        with patch.object(package.shutil, "which", return_value="node"), \
                patch.object(package.subprocess, "run", return_value=result):
            projected = package.project_setup_entry(self.root, self.root / "receipt.json", "3.0.0")
        self.assertEqual(projected, ("export const SETUP_ENTRY_RELEASE = Object.freeze(" +
                                    json.dumps(setup_entry, separators=(",", ":")) + ");\n" +
                                    "export const WINDOWS_GRAPHICAL_INSTALLER_RELEASE = Object.freeze(" +
                                    json.dumps(graphical, separators=(",", ":")) + ");\n").encode("ascii"))
        for change in ({"format": "wrong"}, {"version": True}, {"releaseTag": "v0.0.0"},
                       {"arch": "x86"}, {"byteLength": True}, {"byteLength": 0},
                       {"byteLength": 32 * 1024 * 1024 + 1}, {"sha256": "A" * 64},
                       {"publisherThumbprint": "b" * 39}, {"fileName": "extra.exe"}):
            invalid = dict(graphical, **change)
            output = json.dumps({"setupEntry": setup_entry, "graphicalInstaller": invalid}).encode()
            result = type("Result", (), {"returncode": 0, "stderr": b"", "stdout": output})()
            with self.subTest(change=change), patch.object(package.shutil, "which", return_value="node"), \
                    patch.object(package.subprocess, "run", return_value=result), self.assertRaises(package.PackageError):
                package.project_setup_entry(self.root, self.root / "receipt.json", "3.0.0")

    def test_setup_entry_projection_refuses_invalid_child_results_and_incomplete_options(self):
        for kwargs in ({"setup_release_dir": self.root}, {"setup_release_receipt": self.root / "receipt.json"}):
            with self.subTest(kwargs=kwargs), self.assertRaises(package.PackageError):
                package.package_release(self.root, **kwargs)
        for output, status, errors in ((b"{}", 0, b""), (b"not-json", 0, b""), (b"{}", 1, b"bad")):
            result = type("Result", (), {"returncode": status, "stderr": errors, "stdout": output})()
            with patch.object(package.shutil, "which", return_value="node"), \
                    patch.object(package.subprocess, "run", return_value=result), self.assertRaises(package.PackageError):
                package.project_setup_entry(self.root, self.root / "receipt.json", "3.0.0")

    def test_windows_release_requires_new_identity_and_preserves_scheduler_assets(self):
        output_dir = self.root / "outputs"
        output_dir.mkdir()
        scheduler = output_dir / "agent-continue-2.2.1.zip"
        scheduler.write_bytes(b"existing scheduler artifact")
        for version in ("0.9.0", "2.1.9", "2.2.0", "2.2.1", "02.2.2", "2.2.65536"):
            self.prepare_windows_release(version)
            with self.subTest(version=version), self.assertRaisesRegex(package.PackageError, "version|identity"):
                package.package_release(self.root, windows_release=True, output_directory=output_dir, **self.setup_inputs)
            self.assertEqual(list(output_dir.iterdir()), [scheduler])
            self.assertEqual(scheduler.read_bytes(), b"existing scheduler artifact")
        for version in ("2.2.2", "2.10.0", "3.0.0"):
            self.prepare_windows_release(version)
            output = package.package_release(self.root, windows_release=True, output_directory=output_dir, **self.setup_inputs)
            self.assertEqual(output.name, f"agent-continue-{version}.zip")

    def test_public_and_preview_modes_are_mutually_exclusive(self):
        self.prepare_windows_release()
        with self.assertRaisesRegex(package.PackageError, "cannot combine|mutually exclusive"):
            package.package_release(self.root, windows_preview=True, windows_release=True)
        self.assertFalse((self.root / "dist").exists())
        with patch("sys.argv", ["package.py", "--windows-preview", "--windows-release"]), \
                patch("sys.stderr", new_callable=io.StringIO), self.assertRaises(SystemExit) as error:
            package.main()
        self.assertEqual(error.exception.code, 2)

    def test_windows_release_does_not_silently_convert_a_preview(self):
        manifest = self.prepare_windows_release()
        for label in ("3.0.0 Windows device preview", "3.0.0 WINDOWS CANDIDATE"):
            self.manifest_path.write_text(json.dumps(dict(manifest, version_name=label)), encoding="utf-8")
            with self.subTest(label=label), self.assertRaisesRegex(package.PackageError, "preview|candidate"):
                package.package_release(self.root, windows_release=True, **self.setup_inputs)
        self.assertFalse((self.root / "dist").exists())

    def test_windows_release_rejects_unreviewed_native_and_loopback_scope(self):
        manifest = self.prepare_windows_release()
        mutations = []
        required_native = json.loads(json.dumps(manifest))
        required_native["permissions"].append("nativeMessaging")
        mutations.append(required_native)
        no_native = json.loads(json.dumps(manifest))
        no_native["optional_permissions"].remove("nativeMessaging")
        mutations.append(no_native)
        extra_optional = json.loads(json.dumps(manifest))
        extra_optional["optional_permissions"].append("debugger")
        mutations.append(extra_optional)
        for before, after in (("127.0.0.1", "localhost"),
                              ("http://127.0.0.1:*", "http://*:*"),
                              (f"connect-src 'self' {package.DEV_UNPACKED_LOOPBACK_ORIGINS}", "connect-src 'self' http://127.0.0.1:*"),
                              ("frame-src 'self' http://127.0.0.1:*", "frame-src 'self'")):
            changed = json.loads(json.dumps(manifest))
            changed["content_security_policy"]["extension_pages"] = (
                changed["content_security_policy"]["extension_pages"].replace(before, after))
            mutations.append(changed)
        for index, changed in enumerate(mutations):
            self.manifest_path.write_text(json.dumps(changed), encoding="utf-8")
            with self.subTest(index=index), self.assertRaisesRegex(package.PackageError, "optional|scope|CSP|nativeMessaging"):
                package.package_release(self.root, windows_release=True, **self.setup_inputs)
        self.assertFalse((self.root / "dist").exists())

    def test_required_native_permission_cannot_bypass_explicit_mode(self):
        manifest = self.prepare_windows_release()
        manifest["optional_permissions"].remove("nativeMessaging")
        manifest["permissions"].append("nativeMessaging")
        manifest["content_security_policy"]["extension_pages"] = (
            manifest["content_security_policy"]["extension_pages"].split("; frame-src")[0])
        self.manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        with self.assertRaisesRegex(package.PackageError, "explicit|windows-preview|windows-release"):
            package.package_release(self.root, store=True)
        self.assertFalse((self.root / "dist").exists())

    def test_windows_release_preserves_all_public_input_guards(self):
        manifest = self.prepare_windows_release()
        checks = (
            ("preset.js", b"export const BUNDLED_PROMPT = 'private';", "BUNDLED_PROMPT"),
            ("_locales/zh_CN/messages.json", b"{}", "translation"),
            ("vendor/pdfjs/pdf.mjs", b"tampered", "integrity"),
            ("manifest.json", json.dumps(dict(manifest, default_locale="zh_CN")).encode(), "English"),
        )
        for name, invalid, message in checks:
            target = self.root / name
            original = target.read_bytes()
            try:
                target.write_bytes(invalid)
                with self.subTest(name=name), self.assertRaisesRegex(package.PackageError, message):
                    package.package_release(self.root, windows_release=True, **self.setup_inputs)
                self.assertFalse((self.root / "dist").exists())
            finally:
                target.write_bytes(original)
        (self.root / "PRIVACY.md").unlink()
        with self.assertRaisesRegex(package.PackageError, "PRIVACY.md"):
            package.package_release(self.root, windows_release=True, **self.setup_inputs)
        self.assertFalse((self.root / "dist").exists())

    def test_windows_source_is_extension_scoped_and_pins_full_reproduction_repository(self):
        self.prepare_windows_release()
        revision = "a1" * 20
        private = self.root / "native/bootstrap/private"
        private.mkdir()
        (private / "secret.mjs").write_text("never read", encoding="utf-8")
        (self.root / "native/bootstrap/unreviewed.mjs").write_text("never read", encoding="utf-8")
        with patch.object(package, "read_public", wraps=package.read_public) as read:
            output = package.package_release(self.root, windows_release=True, include_source=True,
                                             source_revision=revision, **self.setup_inputs)
        self.assertEqual(output.name, "agent-continue-3.0.0-source.zip")
        self.assertFalse(any(call.args[1].endswith(("secret.mjs", "unreviewed.mjs"))
                             for call in read.call_args_list))
        with zipfile.ZipFile(output) as archive:
            scope = archive.read("AgentContinue/SOURCE-SCOPE.md").decode()
            self.assertIn("extension-scoped", scope)
            self.assertIn("not a complete Windows", scope)
            self.assertIn(f"https://github.com/Spartina-Technology/agent-continue/tree/{revision}", scope)
            self.assertIn("publication", scope)
            self.assertFalse(any(name.endswith(("secret.mjs", "unreviewed.mjs")) for name in archive.namelist()))
        github = output.with_name("agent-continue-3.0.0.zip")
        store = output.with_name("agent-continue-3.0.0-store.zip")
        package.verify_distribution_pair(github, store, "3.0.0")
        with zipfile.ZipFile(store) as archive:
            self.assertNotIn("SOURCE-SCOPE.md", archive.namelist())
            self.assertNotIn("package.json", archive.namelist())

    def test_windows_source_requires_explicit_immutable_source_pin(self):
        self.prepare_windows_release()
        for revision in (None, "main", "v3.0.0", "abc123", "../private", "g" * 40):
            with self.subTest(revision=revision), self.assertRaisesRegex(package.PackageError, "source.*revision|commit"):
                package.package_release(self.root, windows_release=True, include_source=True,
                                        source_revision=revision, **self.setup_inputs)
        self.assertFalse((self.root / "dist").exists())

    def test_windows_release_cli_reports_both_local_archives_not_publication(self):
        self.prepare_windows_release()
        with patch.object(package, "ROOT", self.root), \
                patch("sys.argv", ["package.py", "--windows-release",
                                   "--setup-release-dir", str(self.setup_inputs["setup_release_dir"]),
                                   "--setup-release-receipt", str(self.setup_inputs["setup_release_receipt"])]), \
                patch("sys.stdout", new_callable=io.StringIO) as output:
            package.main()
        lines = output.getvalue().splitlines()
        self.assertEqual({Path(line).name for line in lines},
                         {"agent-continue-3.0.0.zip", "agent-continue-3.0.0-store.zip"})

    def test_pair_output_paths_are_checked_before_replacing_any_archive(self):
        self.prepare_windows_release()
        output_dir = self.root / "outputs"
        output_dir.mkdir()
        github = output_dir / "agent-continue-3.0.0.zip"
        github.write_bytes(b"previous local build")
        (output_dir / "agent-continue-3.0.0-store.zip").mkdir()
        with self.assertRaisesRegex(package.PackageError, "non-file"):
            package.package_release(self.root, windows_release=True, output_directory=output_dir, **self.setup_inputs)
        self.assertEqual(github.read_bytes(), b"previous local build")

    def test_windows_release_accepts_only_the_closed_installer_download_policy(self):
        manifest = self.prepare_windows_release()
        origins = [
            "https://github.com",
            "https://release-assets.githubusercontent.com",
            "https://objects.githubusercontent.com",
        ]
        desired = dict(manifest)
        desired["optional_host_permissions"] = [
            *(origin + "/*" for origin in origins),
            *(origin + "/*" for origin in package.WINDOWS_BRIDGE_LOOPBACK_ORIGINS),
            *(origin + "/*" for origin in package.OPTIONAL_ASSISTANT_ORIGINS),
        ]
        desired["content_security_policy"] = dict(manifest["content_security_policy"])
        desired["content_security_policy"]["extension_pages"] = (
            "script-src 'self'; object-src 'self'; worker-src 'self'; "
            f"connect-src 'self' {package.DEV_UNPACKED_LOOPBACK_ORIGINS} {' '.join(origins)}; frame-src 'self' http://127.0.0.1:*"
        )
        package.validate_windows_release(desired, "3.0.0")
        invalid = (
            {"optional_host_permissions": []},
            {"optional_host_permissions": ["<all_urls>"]},
            {"optional_host_permissions": desired["optional_host_permissions"] + ["https://example.com/*"]},
            {"optional_host_permissions": [origin + "/*" for origin in origins] + ["http://127.0.0.1/*"]},
            {"optional_host_permissions": ["https://github.com/releases/*"] + [origin + "/*" for origin in origins[1:]]},
            {"host_permissions": manifest["host_permissions"] + ["https://github.com/*"]},
            {"host_permissions": manifest["host_permissions"] + ["https://gemini.google.com/*"]},
            {"host_permissions": manifest["host_permissions"] + ["https://claude.ai/*"]},
            {"content_security_policy": {"extension_pages": "connect-src 'self' https:"}},
            {"content_security_policy": {"extension_pages": "connect-src *"}},
            {"content_security_policy": {"extension_pages": "connect-src 'self' " + " ".join(origins[:-1])}},
            {"content_security_policy": {"extension_pages": (
                "connect-src 'self' " + " ".join(origins) + "; connect-src 'self'")}},
        )
        for change in invalid:
            candidate = dict(desired, **change)
            with self.subTest(change=change), self.assertRaisesRegex(package.PackageError, "CSP|host scope"):
                package.validate_windows_release(candidate, "3.0.0")

    def test_windows_release_rejects_unsafe_permission_and_label_shapes(self):
        manifest = self.prepare_windows_release()
        changes = (
            {"permissions": manifest["permissions"] + ["debugger"]},
            {"optional_permissions": None},
            {"optional_permissions": "nativeMessaging"},
            {"optional_permissions": ["nativeMessaging", "power", "power"]},
            {"version_name": None},
            {"version_name": ["public"]},
            {"host_permissions": manifest["host_permissions"] + ["http://127.0.0.1/*"]},
            {"optional_host_permissions": ["<all_urls>"]},
        )
        for change in changes:
            self.manifest_path.write_text(json.dumps(dict(manifest, **change)), encoding="utf-8")
            with self.subTest(change=change), self.assertRaisesRegex(package.PackageError, "scope|optional|version_name"):
                package.package_release(self.root, windows_release=True, **self.setup_inputs)
        self.assertFalse((self.root / "dist").exists())

    def test_pair_verification_failure_preserves_outputs_and_removes_staging(self):
        self.prepare_windows_release()
        output_dir = self.root / "outputs"
        output_dir.mkdir()
        outputs = (output_dir / "agent-continue-3.0.0.zip",
                   output_dir / "agent-continue-3.0.0-store.zip")
        for output in outputs:
            output.write_bytes(b"previous local build")
        with patch.object(package, "verify_distribution_pair", side_effect=package.PackageError("pair rejected")):
            with self.assertRaisesRegex(package.PackageError, "pair rejected"):
                package.package_release(self.root, windows_release=True, output_directory=output_dir, **self.setup_inputs)
        self.assertEqual(set(output_dir.iterdir()), set(outputs))
        self.assertTrue(all(output.read_bytes() == b"previous local build" for output in outputs))
        self.assertFalse((self.root / "dist").exists())

    def test_windows_release_pair_is_deterministic_across_line_endings(self):
        self.prepare_windows_release()
        output_dir = self.root / "isolated"
        github = package.package_release(self.root, windows_release=True, output_directory=output_dir, **self.setup_inputs)
        store = github.with_name("agent-continue-3.0.0-store.zip")
        before = (github.read_bytes(), store.read_bytes())
        target = self.root / "popup.js"
        target.write_bytes(target.read_bytes().replace(b"\r\n", b"\n").replace(b"\n", b"\r\n"))
        package.package_release(self.root, windows_release=True, output_directory=output_dir, **self.setup_inputs)
        self.assertEqual(before, (github.read_bytes(), store.read_bytes()))
        self.assertFalse((self.root / "dist").exists())

    def test_windows_release_cannot_omit_a_manifest_resource(self):
        self.prepare_windows_release()
        with patch.object(package, "RUNTIME_FILES", tuple(
                name for name in package.RUNTIME_FILES if name != "content.js")):
            with self.assertRaisesRegex(package.PackageError, "content.js"):
                package.package_release(self.root, windows_release=True, **self.setup_inputs)
        self.assertFalse((self.root / "dist").exists())

    def test_windows_release_manifest_cannot_borrow_source_only_members(self):
        manifest = self.prepare_windows_release()
        manifest["background"]["service_worker"] = "native/bootstrap/browser-control.mjs"
        self.manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        with self.assertRaisesRegex(package.PackageError, "browser-control.mjs"):
            package.package_release(self.root, windows_release=True, include_source=True,
                                    source_revision="a1" * 20, **self.setup_inputs)
        self.assertFalse((self.root / "dist").exists())

    def test_windows_release_source_cli_forwards_pin_and_lists_all_three_outputs(self):
        self.prepare_windows_release()
        revision = "a1" * 20
        with patch.object(package, "ROOT", self.root), \
                patch("sys.argv", ["package.py", "--windows-release", "--source", "--source-revision", revision,
                                   "--setup-release-dir", str(self.setup_inputs["setup_release_dir"]),
                                   "--setup-release-receipt", str(self.setup_inputs["setup_release_receipt"])]), \
                patch("sys.stdout", new_callable=io.StringIO) as output:
            package.main()
        self.assertEqual({Path(line).name for line in output.getvalue().splitlines()}, {
            "agent-continue-3.0.0.zip", "agent-continue-3.0.0-store.zip", "agent-continue-3.0.0-source.zip"})
        with zipfile.ZipFile(self.root / "dist/agent-continue-3.0.0-source.zip") as archive:
            self.assertIn(revision, archive.read("AgentContinue/SOURCE-SCOPE.md").decode())

    def test_windows_source_options_cannot_be_silently_ignored_or_shipped_to_store(self):
        self.prepare_windows_release()
        for options in ({"source_revision": "a1" * 20},
                        {"include_source": True, "store": True, "source_revision": "a1" * 20}):
            with self.subTest(options=options), self.assertRaises(package.PackageError):
                package.package_release(self.root, windows_release=True, **options, **self.setup_inputs)
        self.assertFalse((self.root / "dist").exists())

    def test_firefox_package_transforms_manifest_and_preserves_other_modes(self):
        self.manifest_path.write_text(json.dumps(self.device_manifest), encoding="utf-8")
        output = package.package_release(self.root, firefox=True)
        version = self.device_manifest["version"]
        self.assertEqual(output.name, f"agent-continue-{version}-firefox.zip")
        first = output.read_bytes()
        target = self.root / "popup.js"
        target.write_bytes(target.read_bytes().replace(b"\r\n", b"\n").replace(b"\n", b"\r\n"))
        self.assertEqual(package.package_release(self.root, firefox=True).read_bytes(), first)
        with zipfile.ZipFile(output) as archive:
            names = archive.namelist()
            self.assertIn("manifest.json", names)
            self.assertIn("background.js", names)
            shipped = json.loads(archive.read("manifest.json"))
            package.validate_manifest_files(shipped, set(names))
            self.assertNotIn("key", shipped)
            self.assertNotIn("minimum_chrome_version", shipped)
            self.assertNotIn("service_worker", shipped["background"])
            self.assertEqual(shipped["background"], {"scripts": ["background.js"], "type": "module"})
            self.assertEqual(shipped.get("host_permissions"), ["https://chatgpt.com/*"])
            self.assertIn("https://gemini.google.com/*", shipped.get("optional_host_permissions", []))
            self.assertIn("https://claude.ai/*", shipped.get("optional_host_permissions", []))
            self.assertNotIn("power", shipped.get("optional_permissions", []))
            self.assertEqual(shipped["browser_specific_settings"]["gecko"], {
                "id": package.FIREFOX_GECKO_ID,
                "strict_min_version": "140.0",
                "data_collection_permissions": {"required": ["none"]},
            })
        for options in ({"store": True}, {"include_source": True}, {"windows_preview": True}):
            with self.subTest(options=options), self.assertRaises(package.PackageError):
                package.package_release(self.root, firefox=True, **options)
        for bad_flags in (["--firefox", "--store"], ["--firefox", "--source"], ["--firefox", "--windows-preview"]):
            with self.subTest(bad_flags=bad_flags), patch("sys.argv", ["package.py", *bad_flags]), \
                    patch("sys.stderr", new_callable=io.StringIO), self.assertRaises(SystemExit):
                package.main()

    def test_dev_unpacked_package_splits_chromium_firefox_manifests_and_portless_loopback(self):
        self.manifest_path.write_text(json.dumps(self.device_manifest), encoding="utf-8")
        output = package.package_release(self.root, dev_unpacked=True)
        version = self.device_manifest["version"]
        self.assertEqual(output.name, f"agent-continue-{version}.zip")
        prebuilt_firefox = output.with_name(f"agent-continue-{version}-firefox.zip")
        self.assertTrue(prebuilt_firefox.is_file(), "dev_unpacked must also emit pre-built Firefox MV3 zip")
        with zipfile.ZipFile(prebuilt_firefox) as ff_archive:
            ff_names = set(ff_archive.namelist())
            self.assertIn("manifest.json", ff_names)
            self.assertNotIn("docs/releases/2.2.1.md", ff_names)
            self.assertNotIn("docs/store-2.1.0-en-console.png", ff_names)
            ff_shipped = json.loads(ff_archive.read("manifest.json"))
            self.assertEqual(ff_shipped["background"], {"scripts": ["background.js"], "type": "module"})
            self.assertIn("gecko", ff_shipped.get("browser_specific_settings", {}))
            package.validate_manifest_files(ff_shipped, ff_names)
        extract_dir = self.root / "unpacked-dev"
        extract_dir.mkdir()
        with zipfile.ZipFile(output) as archive:
            names = set(archive.namelist())
            self.assertNotIn("docs/releases/2.2.1.md", names)
            self.assertNotIn("docs/store-2.1.0-en-console.png", names)
            self.assertNotIn("docs/store-2.1.0-en-popup.png", names)
            for required in ("manifest.json", "manifest.chromium.json", "manifest.firefox.json",
                             "scripts/switch-manifest.mjs", "LOAD-UNPACKED.md", "bridge-origin.mjs"):
                self.assertIn(required, names)
            archive.extractall(extract_dir)
            chromium_mf = json.loads(archive.read("manifest.json"))
            firefox_mf = json.loads(archive.read("manifest.firefox.json"))
            self.assertEqual(chromium_mf["background"], {"service_worker": "background.js", "type": "module"})
            self.assertNotIn("browser_specific_settings", chromium_mf)
            self.assertIn("http://127.0.0.1/*", chromium_mf.get("optional_host_permissions", []))
            self.assertIn("http://127.0.0.1:39150", chromium_mf["content_security_policy"]["extension_pages"])
            self.assertEqual(firefox_mf["background"], {"scripts": ["background.js"], "type": "module"})
            self.assertNotIn("key", firefox_mf)
            self.assertIn("gecko", firefox_mf.get("browser_specific_settings", {}))
            self.assertIn("http://127.0.0.1/*", firefox_mf.get("optional_host_permissions", []))

        subprocess.run(["node", "scripts/switch-manifest.mjs", "firefox"], cwd=extract_dir, check=True, capture_output=True)
        swapped_ff = json.loads((extract_dir / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(swapped_ff["background"], {"scripts": ["background.js"], "type": "module"})
        subprocess.run(["node", "scripts/switch-manifest.mjs", "chromium"], cwd=extract_dir, check=True, capture_output=True)
        swapped_cr = json.loads((extract_dir / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(swapped_cr["background"], {"service_worker": "background.js", "type": "module"})

        cws_output = package.package_release(self.root, cws_pure=True)
        with zipfile.ZipFile(cws_output) as cws_arch:
            cws_mf = json.loads(cws_arch.read("manifest.json"))
            self.assertIn("http://127.0.0.1:39150/*", cws_mf["optional_host_permissions"])
            self.assertIn("http://127.0.0.1:39150", cws_mf["content_security_policy"]["extension_pages"])
        self.assertIsNone(package.CWS_PURE_FORBIDDEN_LOOPBACK_RE.search(b"http://127.0.0.1:39150"))
        self.assertIsNotNone(package.CWS_PURE_FORBIDDEN_LOOPBACK_RE.search(b"http://127.0.0.1:39151"))


if __name__ == "__main__":
    unittest.main()
