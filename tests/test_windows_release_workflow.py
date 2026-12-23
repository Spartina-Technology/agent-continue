"""Release source contracts and disposable sidecar transport checks; no publishing."""

import ast
import importlib.util
import json
from pathlib import Path
import re
import shlex
import stat
import tempfile
import unittest
from unittest import mock
import zipfile


ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github/workflows/release.yml"
ASSETS = {
    "agent-continue-setup.zip", "install.ps1", "SHA256SUMS.txt",
    "agent-continue-windows-administrator-x64.zip", "install-administrator.ps1",
    "Stage-WindowsAdministratorBundle.ps1",
}


def job(source, name):
    match = re.search(r"^  " + re.escape(name) + r":\n(.*?)(?=^  [\w-]+:|\Z)", source, re.M | re.S)
    if not match:
        raise AssertionError(f"Missing job: {name}")
    return match.group(1)


def step(source, name):
    match = re.search(r"^      - name: " + re.escape(name) + r"\n(.*?)(?=^      - |\Z)", source, re.M | re.S)
    if not match:
        raise AssertionError(f"Missing step: {name}")
    return match.group(1)


class WindowsReleaseWorkflowTests(unittest.TestCase):
    def setUp(self):
        self.source = WORKFLOW.read_text(encoding="utf-8")

    def test_control_ledger_step_budget_preserves_individual_fixture_limits(self):
        source = (ROOT / ".github/workflows/native-runtime-tests.yml").read_text(encoding="utf-8")
        core = job(source, "core")
        block = step(core, "Verify read-only control projections, durable IDs and native-to-PowerShell contract")
        timeout = int(re.search(r"^        timeout-minutes: (\d+)$", block, re.M).group(1))
        self.assertEqual(timeout, 20)
        self.assertGreater(timeout * 60, 17 * 60 + 10)
        self.assertIn("if: runner.os == 'Windows'", block)
        self.assertIn("working-directory: .", block)
        self.assertIn("run: npm run test:admin-control-ledger", block)
        job_timeout = re.search(r"^    timeout-minutes: (\d+)$", core, re.M)
        if job_timeout:
            self.assertGreaterEqual(int(job_timeout.group(1)), timeout)
        fixture = (ROOT / "tests/windows-admin-control-ledger-tests.mjs").read_text(encoding="utf-8")
        self.assertIn("const windows = { skip: process.platform !== 'win32', timeout: 65_000 };", fixture)
        self.assertIn("    timeout: 60_000,", fixture)
        self.assertIn("timeout: 10_000,", fixture)

    def test_standalone_zip_refusals_run_once_before_expensive_native_phases(self):
        source = (ROOT / ".github/workflows/native-runtime-tests.yml").read_text(encoding="utf-8")
        core = job(source, "core")
        name = "Verify standalone installer ZIP after extraction"
        self.assertEqual(core.count("- name: " + name), 1)
        self.assertEqual(step(core, name).strip(), "working-directory: .\n        run: python tests/setup-release-tests.py")
        self.assertLess(core.index("uses: actions/setup-python@v6"), core.index("- name: " + name))
        self.assertLess(core.index("- name: " + name), core.index("- name: Verify pinned download retries"))
        self.assertLess(core.index("- name: " + name), core.index("- name: Verify read-only control projections"))

    def test_complete_protocol_fixture_runs_early_without_duplicate_or_weakened_bounds(self):
        source = (ROOT / ".github/workflows/native-runtime-tests.yml").read_text(encoding="utf-8")
        core = job(source, "core")
        acquire = "Acquire pinned official runtime for isolated protocol fixtures"
        windows = "Windows packaged manager IPC and official tunnel loopback exchange"
        linux = "Generated-profile exchange in the disposable CI runner"
        for name in (acquire, windows, linux):
            self.assertEqual(core.count("- name: " + name), 1)
        self.assertLess(core.index("- name: " + acquire), core.index("- name: " + windows))
        self.assertLess(core.index("- name: " + windows), core.index("- name: Verify pinned download retries"))
        block = step(core, windows)
        self.assertIn("timeout-minutes: 7", block)
        self.assertIn("$env:TUNNEL_CLIENT_TEST_PACKAGED = '1'", block)
        self.assertIn("node --test --test-concurrency=1 tunnel.test.mjs", block)
        self.assertNotIn("--test-skip", block)
        self.assertNotIn("--test-name-pattern", block)
        self.assertIn("if ($LASTEXITCODE -ne 0)", block)

    def test_packaged_browser_fixture_uses_the_visible_windows_first_setup(self):
        helper = (ROOT / "tests/guided-extension-control.mjs").read_text(encoding="utf-8")
        self.assertIn("page.locator('#windowsAccessScope').selectOption('current-account')", helper)
        self.assertNotIn("page.locator('#target').selectOption", helper)
        self.assertNotIn("page.locator('#installOsWindows').click", helper)
        source = (ROOT / ".github/workflows/native-runtime-tests.yml").read_text(encoding="utf-8")
        core = job(source, "core")
        name = "Test guided browser-managed registration and standalone control from the Windows preview kit"
        self.assertEqual(core.count("- name: " + name), 1)
        self.assertLess(core.index("- name: Build and verify the Windows preview kit"), core.index("- name: " + name))
        self.assertLess(core.index("- name: " + name), core.index("- name: Verify pinned download retries"))
        block = step(core, name)
        self.assertIn("timeout-minutes: 9", block)
        self.assertIn("guided-installer-(chromium|browser-managed)", block)
        self.assertIn("if ($LASTEXITCODE -ne 0)", block)

    def test_current_account_protocol_fixtures_explicitly_request_source_only_bundles(self):
        source = (ROOT / "native/desktop-commander/tunnel.test.mjs").read_text(encoding="utf-8")
        calls = re.findall(r"await run\(python, \[([^\n]*'[^'\n]*build-setup-release\.py'[^\n]*)\]", source)
        self.assertEqual(len(calls), 2)
        for call in calls:
            self.assertIn("'--source-only'", call)
            self.assertIn("'--output', release", call)

    def test_guided_protocol_uses_canonical_fixture_paths_and_runs_before_long_bootstrap(self):
        fixture = (ROOT / "native/desktop-commander/tunnel.test.mjs").read_text(encoding="utf-8")
        self.assertIn("fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentcontinue-tunnel-')))", fixture)
        source = (ROOT / ".github/workflows/native-runtime-tests.yml").read_text(encoding="utf-8")
        core = job(source, "core")
        names = ("Windows guided PowerShell install and pause over loopback",
                 "Windows cold CMD provisioning and pause over loopback")
        patterns = ("guided-installer-paired", "guided-installer-cmd-unpaired")
        test_budget = int(re.search(r"\? (\d+) : 45000", fixture).group(1))
        for name, pattern in zip(names, patterns):
            self.assertEqual(core.count("- name: " + name), 1)
            self.assertLess(core.index("- name: Windows packaged manager"), core.index("- name: " + name))
            self.assertLess(core.index("- name: " + name), core.index("- name: Verify pinned download retries"))
            block = step(core, name)
            timeout = int(re.search(r"timeout-minutes: (\d+)", block).group(1))
            self.assertEqual(timeout, 8)
            self.assertGreater(timeout * 60_000, test_budget + 60_000)
            self.assertIn("$env:TUNNEL_CLIENT_TEST_GUIDED = '1'", block)
            self.assertIn("--test-name-pattern=" + pattern + " tunnel.test.mjs", block)
            self.assertIn("if ($LASTEXITCODE -ne 0)", block)
            self.assertNotIn("--test-skip", block)
        self.assertLess(core.index("- name: " + names[0]), core.index("- name: " + names[1]))
        self.assertIn("$env:TUNNEL_CLIENT_TEST_GUIDED_CMD_COLD = '1'", step(core, names[1]))
        self.assertNotIn("TUNNEL_CLIENT_TEST_GUIDED_CMD_COLD", step(core, names[0]))
        self.assertNotIn("--test-name-pattern=guided-installer tunnel.test.mjs", core)

    def test_guided_installer_failures_allow_independent_evidence_but_block_upload(self):
        source = (ROOT / ".github/workflows/native-runtime-tests.yml").read_text(encoding="utf-8")
        core = job(source, "core")
        dependency = "Install the Windows ConPTY fixture dependency"
        gate = "Require both Windows guided installer outcomes"
        upload = "uses: actions/upload-artifact@"
        deferred = {
            "Windows guided PowerShell install and pause over loopback": "windows-guided-powershell",
            "Windows cold CMD provisioning and pause over loopback": "windows-guided-cold-cmd",
        }
        self.assertNotIn("continue-on-error", step(core, dependency))
        self.assertEqual(core.count("continue-on-error: true"), len(deferred))
        for name, step_id in deferred.items():
            self.assertLess(core.index("- name: " + dependency), core.index("- name: " + name))
            self.assertIn("id: " + step_id, step(core, name))
            self.assertIn("continue-on-error: true", step(core, name))
            self.assertIn("steps." + step_id + ".outcome", step(core, gate))
        self.assertEqual(re.findall(r"^        if: (.*)$", step(core, gate), re.M),
                         ["runner.os == 'Windows' && !cancelled()"])
        self.assertIn("$env:POWERSHELL_INSTALL_OUTCOME -ne 'success' -or $env:COLD_CMD_INSTALL_OUTCOME -ne 'success'",
                      step(core, gate))
        self.assertIn("throw", step(core, gate))
        self.assertNotIn("continue-on-error", step(core, gate))
        self.assertLess(core.index("id: windows-preview-browser-recovery"), core.index("- name: " + gate))
        self.assertLess(core.index("- name: " + gate), core.index(upload))
        upload_step = re.split(r"^      - ", core[core.index(upload):], maxsplit=1, flags=re.M)[0]
        self.assertEqual(re.findall(r"^        if: (.*)$", upload_step, re.M),
                         ["success() && runner.os == 'Windows' && github.ref == 'refs/heads/main'"
                          " && github.event_name != 'pull_request'"])

    def test_native_bootstrap_phases_cover_each_original_file_once_with_bounded_children(self):
        ordinary = (ROOT / ".github/workflows/native-runtime-tests.yml").read_text(encoding="utf-8")
        core = job(ordinary, "core")
        for event in ("push", "pull_request"):
            trigger = re.search(r"^  " + event + r":\n(.*?)(?=^  [\w-]+:|\Z)", ordinary, re.M | re.S)
            self.assertIsNotNone(trigger)
            self.assertIn("      - 'tests/test_windows_release_workflow.py'", trigger.group(1))
        groups = {
            "Zero-dependency bootstrap and pinned client acquisition":
                ["bootstrap.test.mjs", "client-acquisition.test.mjs"],
            "Zero-dependency browser control and device setup":
                ["browser-control.test.mjs", "device-setup.test.mjs"],
            "Official assets and installed-tarball acquisition":
                ["official-assets.test.mjs", "packed.test.mjs", "../../tests/setup-model-tests.mjs"],
        }
        seen = []
        for name, expected in groups.items():
            block = step(core, name)
            self.assertIn("timeout-minutes: 8", block)
            self.assertIn("shell: pwsh", block)
            self.assertIn("working-directory: native/bootstrap", block)
            self.assertIn("$env:AGENT_CONTINUE_REAL_CACHE = (npm config get cache).Trim()", block)
            self.assertIn("$env:AGENT_CONTINUE_OFFICIAL_CLIENT = '1'", block)
            self.assertIn("if ($LASTEXITCODE -ne 0)", block)
            command = re.findall(r"^          node --test --test-concurrency=1 (.+)$", block, re.M)
            self.assertEqual(len(command), 1)
            files = command[0].split()
            self.assertEqual(files, expected)
            self.assertNotIn("--test-skip", block)
            seen.extend(files)
        self.assertEqual(len(seen), 7)
        self.assertEqual(len(set(seen)), 7)

    def test_current_account_continuation_is_in_regular_and_native_checks(self):
        ordinary = (ROOT / ".github/workflows/native-runtime-tests.yml").read_text(encoding="utf-8")
        for event in ("push", "pull_request"):
            trigger = re.search(r"^  " + event + r":\n(.*?)(?=^  [\w-]+:|\Z)", ordinary, re.M | re.S)
            self.assertIsNotNone(trigger)
            for item in ("current-account-setup.js", "tests/current-account-*"):
                self.assertIn("      - '" + item + "'", trigger.group(1))
        entry = step(job(ordinary, "core"), "Verify fresh current-account setup with local fixtures only")
        scripts = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["scripts"]
        self.assertIn("npm run test:current-account-setup", scripts["test:setup"])
        for fixture in ("current-account-setup-tests.mjs", "current-account-native-protocol-tests.mjs",
                        "current-account-setup-integration-tests.mjs", "current-account-installer-runner-tests.mjs"):
            self.assertIn("../../tests/" + fixture, entry)
            self.assertIn("tests/" + fixture, scripts["test:current-account-setup"])

    def test_offline_payload_fixture_changes_trigger_native_checks(self):
        ordinary = (ROOT / ".github/workflows/native-runtime-tests.yml").read_text(encoding="utf-8")
        for event in ("push", "pull_request"):
            with self.subTest(event=event):
                trigger = re.search(r"^  " + event + r":\n(.*?)(?=^  [\w-]+:|\Z)", ordinary, re.M | re.S)
                self.assertIsNotNone(trigger)
                self.assertIn("      - 'tests/windows-offline-payload-tests.mjs'", trigger.group(1))

    def test_pinned_publisher_checkout_rule_changes_trigger_native_checks(self):
        attributes = (ROOT / ".gitattributes").read_text(encoding="ascii")
        self.assertIn("native/bootstrap/native-publishers.json text eol=lf", attributes.splitlines())
        ordinary = (ROOT / ".github/workflows/native-runtime-tests.yml").read_text(encoding="utf-8")
        for event in ("push", "pull_request"):
            trigger = re.search(r"^  " + event + r":\n(.*?)(?=^  [\w-]+:|\Z)", ordinary, re.M | re.S)
            self.assertIsNotNone(trigger)
            self.assertIn("      - '.gitattributes'", trigger.group(1))

    def test_release_workflow_uses_clean_single_job_package_py_pipeline(self):
        jobs = re.findall(r"^  ([\w-]+):$", re.search(r"^jobs:\n(.*)$", self.source, re.M | re.S).group(1), re.M)
        self.assertEqual(jobs, ["release"])
        release = job(self.source, "release")
        for forbidden in (
            "windows-sidecar",
            "check_release_source.py",
            "Invoke-WindowsReleaseOrdinaryTokenCI.ps1",
            "build-setup-release.py",
            "agent-continue-windows-administrator-x64.zip",
            "--windows-release",
        ):
            self.assertNotIn(forbidden, release)
        prepare = step(release, "Prepare compatibility payload manifest")
        self.assertIn("prepareCompatibilityPayload()", prepare)
        self.assertLess(release.index("run: npm run vendor"), release.index("prepareCompatibilityPayload()"))
        self.assertLess(release.index("prepareCompatibilityPayload()"), release.index("npm run check"))
        self.assertLess(release.index("prepareCompatibilityPayload()"), release.index("scripts/package.py"))

    def test_release_uses_self_hosted_runner_and_package_check(self):
        release = job(self.source, "release")
        self.assertIn("runs-on: [self-hosted, linux, x64]", release)
        checks = step(release, "Run release syntax, bridge, and packaging checks")
        self.assertIn("npm run check", checks)

    def test_package_scripts_include_supervisor_update_checks(self):
        data = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
        for name in ("check", "test:bridge"):
            for fixture in ("bridge/auto-update.test.mjs", "bridge/release-transaction.test.mjs",
                            "bridge/supervisor-launcher.test.mjs", "bridge/immutable-upgrade.test.mjs"):
                self.assertEqual(data["scripts"][name].split().count(fixture), 1)
        self.assertIn("node --check bridge/auto-update.mjs", data["scripts"]["check"])

    def test_release_packages_all_four_archives_and_checksums_safely(self):
        release = job(self.source, "release")
        pack = step(release, "Package all 4 release archives")
        for flag in ("--dev-unpacked", "--cws-pure", "--firefox", "--windows-bridge"):
            self.assertIn(f"python3 scripts/package.py {flag}", pack)
        self.assertIn("cp bridge/install-bridge.ps1 dist/install-bridge.ps1", pack)

        verify = step(release, "Verify packaged extension and Windows Bridge archives")
        self.assertIn("bridge/mcp-security.mjs", verify)
        self.assertIn("tests/cross-browser-tests.mjs", verify)
        self.assertIn("tests/cws-pure-tests.mjs", verify)

        checksums = step(release, "Generate and verify SHA-256 checksums")
        for asset in (
            'agent-continue-${RELEASE_VERSION}.zip',
            'agent-continue-${RELEASE_VERSION}-cws-store.zip',
            'agent-continue-${RELEASE_VERSION}-firefox.zip',
            'agent-continue-windows-bridge.zip',
            'install-bridge.ps1',
        ):
            self.assertIn(asset, checksums)
        self.assertIn("sha256sum --check SHA256SUMS", checksums)

    def test_release_uploads_only_canonical_assets_with_immutable_draft_guard(self):
        create = step(job(self.source, "release"), "Create the GitHub Release draft without replacing assets")
        command = create.split('gh release create "$RELEASE_TAG"', 1)[1]
        for text in ('"$archive"', '"$cws_pure"', '"$firefox"', '"$bridge_zip"', '"$bridge_installer"', '"$sums"',
                     "--draft", "--verify-tag"):
            self.assertIn(text, command)
        guard = "bash scripts/check-release-tag-unused.sh"
        self.assertIn(guard, create)
        self.assertLess(create.index(guard), create.index('gh release create "$RELEASE_TAG"'))
        preflight = step(job(self.source, "release"), "Reject an existing release before building")
        self.assertIn(guard, preflight)
        self.assertIn("GITHUB_TOKEN:", preflight)

    def test_notes_separate_extension_install_from_optional_bridge(self):
        self.assertIn("No Node.js or build tools are required to install the browser extension", self.source)
        self.assertIn("Optional Windows Bridge", self.source)
        self.assertIn("Node.js >= 22", self.source)
        self.assertIn("127.0.0.1:39140..39150", self.source)

    def test_no_custom_launcher_signing_mutable_upload_or_ignored_failures(self):
        for forbidden in ("Build-NativeLauncher", "Build-ReleaseNativeLauncher", "NativeLauncher.cs",
                          "Sign-WindowsRelease", "AGENT_CONTINUE_WINDOWS_LAUNCHER", "--clobber",
                          "gh release upload", "gh release edit", "continue-on-error:", "if: always()", "|| true"):
            self.assertNotIn(forbidden, self.source)


if __name__ == "__main__":
    unittest.main()
