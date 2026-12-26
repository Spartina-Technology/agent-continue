# Design: Agent Continue v6.6.1 — Unattended Onboarding, Process Lasso Key Aliases & Keep-Warm Counter Symmetry (Rev 3)

Status: Rev 3 (all Goldfish Pass 1 & Pass 2 `BLOCKER`/`MAJOR`/`MINOR` findings resolved; ready for disjoint implementation + Goldfish code review)
Base commit: `7084069` (`v6.6.0`)
Builds on: [DESIGN-v6.6.0-BROWSER-RESOURCE-GOVERNOR.md](DESIGN-v6.6.0-BROWSER-RESOURCE-GOVERNOR.md) (Goldfish-approved `GO`)
Auto-update strategy: **Option A** — zero new `bridge/*.mjs` files, `requiresInstallerUpgrade: false`, seamless auto-update from `v6.6.0`.

## 1. Problem

After shipping the opt-in Browser Resource Governor in `v6.6.0`, four concrete friction points and bugs remain:

1. **Process Lasso memory-cleaner flags mis-read on real machines.** Live `C:\ProgramData\ProcessLasso\config\prolasso.ini` files store standby-list clearing, file-cache clearing, and the minimum RAM threshold with a `SmartTrim` prefix (`SmartTrimClearStandbyList`, `SmartTrimClearFileCache`, `SmartTrimAutoMinimumRAMLoad`), so the parser reports them as disabled or missing even when active. It also ignores `BoostForegroundProcess=false` when checking for the dangerous RealTime foreground boost value (`0x100`).
2. **One-click onboarding does not surface the unattended browser-limit option, and CLI `apply` lacks a pause guard.** Users setting up the Windows Bridge in the Connect wizard (`connect.html`) or running the PowerShell installer must hunt inside the Logs tab to apply the `unattended` memory limit preset with AI sites (`chatgpt.com`, `gemini.google.com`, `claude.ai`) kept unthrottled in background tabs. Meanwhile, English onboarding copy displays `"Bridge vnull"` when no release version is pinned, and `windows-bridge-cli.mjs browser-policy apply --confirm` runs in-process without checking `readBridgePausedFailClosed`.
3. **Keep-warm tab telemetry under-reports releases and wake acquisitions and has a dirty-counter race.** In real `v6.5.0` Chrome 159 logs, `keepWarmAcquired: 4` paired with `keepWarmReleased: 0`. Closing a protected tab removes it from tracking without counting a release, waking a tab acquires protection without counting an acquisition, `recordMemoryEvent` omits `telemetryDirtySeq` increment, and tearing down the last tab clears the alarm without flushing telemetry.
4. **Process Lasso beginner setup gap.** Users running many browsers at once need an explicit, reversible, elevated PowerShell command based on verified Bitsum documentation; because `prolasso.ini` is writable only by Administrators/SYSTEM, the Bridge continues to detect conflicts read-only and never attempts silent elevation or registry/INI mutation during background updates. The standalone elevated helper script is delivered externally to the user (outside the repo and outside `v6.6.1` release assets).

## 2. Technical Plan

### 2.1 `parseProlassoIni` key aliases & determinism (`bridge/continuity-diagnostics.mjs`)

- Insert `'outofcontrolprocessrestraint'` into `preferredOrder` **immediately after `'foregroundboosting'`** so the order is `['smarttrim', 'memorymanagement', 'foregroundboosting', 'outofcontrolprocessrestraint', 'processdefaults', 'options', 'general']`.
- Resolve `SmartTrim*` aliases **per section in `preferredOrder`** (before falling back to lower-priority sections), using nullish coalescing (`??`) so an explicit unprefixed `false` or `0` in the same section is never overwritten by a prefixed alias:
  - `lookupAliased(primaryKey, aliasKey)`: iterate `preferredOrder` then remaining section keys; within the first section that defines either key, return `section[primaryKey]` if present, else `section[aliasKey]`.
  - `clearStandbyList`: `parseIniBool(lookupAliased('clearstandbylist', 'smarttrimclearstandbylist')) === true`
  - `clearFileCache`: `parseIniBool(lookupAliased('clearfilecache', 'smarttrimclearfilecache')) === true`
  - `autoMinimumRamLoad`: `parseIniInt(lookupAliased('autominimumramload', 'smarttrimautominimumramload'))`
  - `smartTrimIntervalMins`: `parseIniInt(lookupAliased('smarttrimintervalmins', 'intervalmins'))` (strict: an empty `SmartTrimIntervalMins=` alongside `IntervalMins=5` in the same section yields `null` instead of falling back; stored section values are trimmed strings so "if present, else" matches `??`).
- Gate `foregroundBoostRealtime` on boosting actually being enabled:
  - `const boostForegroundEnabled = parseIniBool(lookup('boostforegroundprocess'));`
  - `const foregroundBoostRealtime = boostForegroundEnabled !== false && foregroundBoostPriorityClass === 256;`
- Keep the returned object schema unchanged (`smartTrimIsEnabled`, `clearStandbyList`, `clearFileCache`, `smartTrimIntervalMins`, `autoMinimumRamLoad`, `foregroundBoostPriorityClass`, `useEfficiencyMode`, `smartTrimAggressive`, `foregroundBoostRealtime`). Keep `smartTrimAggressive` gated on `smartTrimIsEnabled === true`.

### 2.2 CLI pause guard (`bridge/windows-bridge-cli.mjs`)

- In `browser-policy` (`bridge/windows-bridge-cli.mjs:1633-1713`), which runs in-process (does not call HTTP and ignores `--port`):
  - Before calling `governor.apply(...)` when `opts.confirm` is true, check `readBridgePausedFailClosed(opts.dataDir)` (already imported at line 24).
  - If paused (fail-closed on unreadable policy), emit `{ ok: false, error: 'bridge_paused', status: 423 }` (formatted consistently with `--json` / human output), set `process.exitCode = 1`, and return without mutating any policy.
  - Keep `rollback` allowed while paused (matching `streamable-http-server.mjs:5073`).
  - Keep `governor.apply` single-process lock (`browser-policy.lock`, returning `409` on contention). Note in output/docs that CLI `apply` runs in-process directly, ignores `--port`, and `readBridgePausedFailClosed` inspects `bridge-policy.json` on disk (it cannot observe a running daemon's transient in-memory `probeHolds > 0`).

### 2.3 Opt-in unattended browser limits in installer (`bridge/Install-WindowsBridge.ps1`, `bridge/install-bridge.ps1`)

- Add `[switch]$ApplyBrowserLimits` (default `$false`) to both `bridge/install-bridge.ps1` and `bridge/Install-WindowsBridge.ps1`.
- In `bridge/install-bridge.ps1`:
  - Forward `$passParams.ApplyBrowserLimits = $true` **only** when `$ApplyBrowserLimits -and -not $WorkspaceReadOnly -and -not $guided` (where `$guided` reflects `$env:AC_GUIDE` / guided read-only pairing).
  - Preserve **pure 7-bit ASCII** and **no UTF-8 BOM** (enforced by `bridge/bridge.test.mjs:4769-4771`).
  - Note clearly in the comment that `-ApplyBrowserLimits` targets `v6.6.1+` Bridge bundles (forwarding it to a pre-`v6.6.1` pinned `-Version` would fail PowerShell parameter binding).
- In `bridge/Install-WindowsBridge.ps1`:
  - Run only when `$ApplyBrowserLimits -and -not $NoStart -and -not $PreflightOnly -and -not $Uninstall -and -not $WorkspaceReadOnly -and -not $recovered`.
  - Resolve the CLI script strictly from the **validated** `$publishedRelease.ReleaseId` path (`$InstallDir\releases\<id>\bridge\windows-bridge-cli.mjs`) **only after** `Test-BridgeImmutableRelease -TargetInstallDir $InstallDir -ReleaseId $policyReleaseId -ExpectedManifestSha256 $publishedRelease.Pointer.manifestSha256 -RequiredRelativeFiles @('bridge/windows-bridge-cli.mjs')` passes (matching the `'^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\z'` regex guard). Never fall back blindly to a potentially stale `$cliEntry` or unvalidated `$readyInfo.ReleaseId`.
  - If `$reusedDaemon -and ($readyInfo.ReleaseId -cne $publishedRelease.ReleaseId)` (including empty `$readyInfo.ReleaseId`), log a clear warning noting that the running daemon version differs from the CLI release executing `browser-policy` (and skip if `Test-BridgeImmutableRelease` fails or the release CLI file is missing).
  - Wrap the entire invocation in `try/catch` (because `$ErrorActionPreference = 'Stop'` turns spawn/binding errors into terminating exceptions) and check `$LASTEXITCODE` explicitly:
    ```powershell
    try {
      $global:LASTEXITCODE = 0
      & $nodeExe $policyCli 'browser-policy' 'apply' '--preset' 'unattended' '--exclude-ai-sites' '--confirm' '--data-dir' $InstallDir
      if ($LASTEXITCODE -ne 0) {
        Write-BridgeInstallLog "Opt-in browser-policy apply exited with code $LASTEXITCODE (daemon remains running)." 'WARN'
        Write-Warning "Browser resource limits were not applied (exit $LASTEXITCODE). Review logs or apply from Connect / Logs UI."
      }
    } catch {
      Write-BridgeInstallLog "Opt-in browser-policy apply failed: $($_.Exception.Message) (daemon remains running)." 'WARN'
      Write-Warning "Browser resource limits could not be applied: $($_.Exception.Message)"
    }
    ```
  - Because `-ApplyBrowserLimits` defaults to `$false`, normal installs, upgrades, and 24h auto-updates **never** modify browser policies. `-WorkspaceReadOnly` always skips it.

### 2.4 Opt-in unattended browser limits in Connect wizard (`connect.html`, `connect.js`, `connect.css`)

- Fix `connect.js:609` English string: replace `` `Guided setup uses Bridge v${BRIDGE_RELEASE}. Choose an empty local test folder. The client can only read it.` `` with `` `Guided setup uses Bridge ${BRIDGE_RELEASE_LABEL} formal release. Choose an empty local test folder. The client can only read it.` ``.
- Extend `fetchBridge` (`connect.js:1493-1507`) to accept an optional `timeoutMs` preserving existing per-route defaults (`timeoutMs ?? ((pathname.includes('one-click') || pathname.includes('repair') || pathname.includes('public-endpoint')) ? 90000 : 6000)`). Use:
  - `timeoutMs: 20000` for `GET /ext/browser-policy`
  - `timeoutMs: 35000` for `POST /ext/browser-policy/plan`, `POST /ext/browser-policy/apply`, and `POST /ext/browser-policy/rollback` (covers `PS_TIMEOUT_MS = 15000` at `:1630` + `defaultListRunningProcesses = 8000` at `:2660` and `read_all` + `apply_batch` = `30000` ms on cold hosts).
- **Exact DOM placement & visibility rules** (using the real state expression `lastStatus?.security?.workspaceReadOnly === true`; note server `/ext/browser-policy` enforces `security.isPaused()` `423` and leaves `workspaceReadOnly` gating to the UI & installer intentionally to keep the HTTP patch minimal):
  1. **Inside `#openaiSetup` (`connect.html:257-287`, beside `#configureBtn` at `:265`):** checkbox `#applyLimitsOnConnectChk` (**default UNCHECKED**) with concise disclosure label (same EN/ZH copy summary). Hidden/disabled when `!connected`, `isPaused`, `officialHold(lastStatus)`, or `lastStatus?.security?.workspaceReadOnly === true`.
  2. **Inside `#cardStep2 .step-body` immediately after `#step2CliBox` (`connect.html:306`):** compact section `#browserLimitsBox` shared by all 3 channels (OpenAI, Relay/Gemini/Claude, Local CLI). Hidden when unpaired (`.needs-pair`) or when `lastStatus?.security?.workspaceReadOnly === true`. On non-Windows (`GET /ext/browser-policy` returns `supported === false`), keep `#browserLimitsBox` visible, hide action buttons, and display a concise non-Windows note. Note that on paired OpenAI view, `#connectionDetails` is collapsed behind `#readMore` (`connect.js:1557-1568`); therefore add a small button/link `#readLimitsLink` inside `#readGuide` (shown only when paired, Windows, not `workspaceReadOnly`) that expands `#connectionDetails` (`detailsExpanded = true`) and scrolls `#browserLimitsBox` into view.
  3. **Zero `@cws-device-*` markers in `connect.html` or `connect.css`** (only `background.js`, `activity-export.js`, `connect.js` are in `CWS_PURE_STRIP_FILES` at `scripts/package.py:61`). Add **every** new element ID to `textIds` (`connect.js:1230-1266` inside `applyStaticCopy()` at `:1227`) so default English DOM contains zero CJK.
- **Consent, disclosure, and `runConfigure` integration:**
  - Disclosure text directly inside `#browserLimitsBox` (EN + ZH, zero CJK in EN): explains that applying `unattended` sets a 3,072 MB soft memory cap per Chromium vendor (`HKCU`, shared across Stable/Beta/Dev/Canary), disables background window occlusion (`WindowOcclusionEnabled=0`), keeps `chatgpt.com`, `gemini.google.com`, and `claude.ai` excluded from sleeping/discarding, updates Firefox `user.js` managed blocks (`prefs.js` requires restart), displays `"Managed by your organization"` in Chrome/Edge settings, leaves `HKLM` and Process Lasso untouched (read-only warnings only), and supports 1-click rollback.
  - **`#configureBtn` integration inside `runConfigure(useEmptyRepair, requireTunnelDown)` (`connect.js:2819-2886`):**
    - Snapshot `const applyLimitsChecked = !useEmptyRepair && Boolean($('applyLimitsOnConnectChk')?.checked);` at click time.
    - Immediately reset `$('applyLimitsOnConnectChk').checked = false` on completion (and also on disconnect, revoke, `selectBridgeOrigin`, `401`/`403`, or pause) so a later click never silently re-runs it.
    - Run the internal helper `applyUnattendedLimitsAfterConnect()` **only** when `!useEmptyRepair && res.ok && res.data?.ok === true && applyLimitsChecked`. Never run it for `#repairBtn` (`useEmptyRepair=true`) or `#ladderHealTunnelBtn` (`useEmptyRepair=true, requireTunnelDown=true`).
    - Because `busy` is already `true` inside `runConfigure`, `applyUnattendedLimitsAfterConnect()` is an internal helper that does **not** early-return on `busy === true`.
    - Inside `applyUnattendedLimitsAfterConnect()`, **after** `await refreshBridgeState()`, re-verify `extToken`, `lastStatus?.ok === true`, `!isBridgePaused(lastStatus)`, `lastStatus?.security?.workspaceReadOnly !== true`. Then `POST /ext/browser-policy/plan` `{ preset: 'unattended', excludeAiSites: true }`. If `supported === false` or `!changes.length`, show clear status and surface any `warnings`/`conflicts` without calling `/apply`. Otherwise immediately `POST /ext/browser-policy/apply` `{ preset: 'unattended', excludeAiSites: true, confirm: true, planToken }` (never send `callerScope`; server binds `ext:${reqOrigin}`). Failures never mask or revert the successful OpenAI tunnel setup — surface sanitized error toast + probe log event (including `snapshotId` if `partialFailure: true`).
  - **Standalone controls inside `#browserLimitsBox` (strict Preview → Confirm & Apply):**
    - `Preview Changes` (`#bpConnectPreviewBtn`): calls `POST /ext/browser-policy/plan` `{ preset: 'unattended', excludeAiSites: true }`, stores `bpConnectPlanToken` **in memory only**, renders concise summary + diff rows (`textContent` only, **zero new `innerHTML`**) + `warnings` (`hklm_policy_shadow:*`) + `conflicts` (Process Lasso / Energy Star X).
    - `Apply Unattended Limits` (`#bpConnectApplyBtn`): **disabled** until `Preview` succeeds with `supported !== false`, `changes.length > 0`, and a non-empty in-memory `bpConnectPlanToken`. On click, clears `bpConnectPlanToken` **immediately before** sending `POST /ext/browser-policy/apply` (single-use semantics matching `popup.js:3152-3153`).
    - `Rollback` (`#bpConnectRollbackBtn`): **2-click inline confirmation** (first click calls `{ confirm: false }` to fetch target snapshot summary, second click calls `{ confirm: true, snapshotId }`; **zero `window.confirm`**), allowed even while Bridge is paused.
  - **In-memory token & state clearing:** clear `bpConnectPlanToken`, rendered pending diff, and pending rollback confirmation before `/apply`, on `selectBridgeOrigin`, `pagehide` (`connect.js:3483`), disconnect/revoke (`res.data.revoked` at `:2901`), both `401`/`403` unpair paths (`probeRecoveryLadder` `:2589-2597` and `refreshBridgeState` `:2683-2691`), `#readMore` collapse (`:1631-1635`), and `!connected || isBridgePaused(lastStatus)` (`:1665`). Handle `403 plan_scope_mismatch` inside the browser-policy handler (it does not unpair). Never write `bpConnectPlanToken` to `acConnectProbeLog`, `chrome.storage`, or `exportDiagLogs()`.
  - **Explicit HTTP error handling:** handle `423` (`bridge_paused`), `409` (`browser_policy_in_progress`, `plan_stale`, `list_subkey_invalid_entry`, `user_js_marker_invalid`, `user_js_symlink_blocked`), `404` (`snapshot_not_found`), `403` (`plan_scope_mismatch`), `400` (`plan_expired` / `invalid_plan_token` / `snapshot_invalid`), `501` (`windows_only`), and `500` with `partialFailure: true` + `snapshotId` (display `snapshotId` prominently so the user can roll back).
  - Disable `Preview` / `Apply` / `#applyLimitsOnConnectChk` when `isBridgePaused(lastStatus)`; keep `Rollback` enabled while paused.
  - **Strict `CWS_PURE` compliance:** zero new `innerHTML`, zero `window.confirm`, zero inline handlers, zero banned tokens (`nativeMessaging`, `connectNative`, `sendNativeMessage`, `install.ps1`, `install-administrator.ps1`, `devices.html`, `setup.html`), zero unpinned loopback URLs, zero raw user paths, zero CJK in EN locale.

### 2.5 `keepWarm` counter symmetry & dirty-seq flush (`background.js`)

- Fix the `telemetryDirtySeq` lost-update bug in `recordMemoryEvent` (`background.js:584`): call `markTelemetryDirty()` (defined at `background.js:449`) instead of bare `telemetryDirty = true`, so mid-flush mutations are never dropped.
- In `chrome.tabs.onRemoved` (`background.js:8061-8065`):
  - Capture `const wasActive = activeKeepWarmTabs.delete(tabId); desiredKeepWarmTabs.delete(tabId);`.
  - When `wasActive` is `true`, call `ensureTelemetryMetaBuckets()`, increment `telemetryMeta.tabLifecycle.keepWarmReleased = (telemetryMeta.tabLifecycle.keepWarmReleased || 0) + 1`, and call `recordMemoryEvent('keepwarm-released', tabId, 'release')` (valid `MEMORY_ACTION_CODE_MAP` action code `5` in `telemetry-store.js:120-130`, matching `syncTabKeepWarm` at `:3412`; calls `markTelemetryDirty()`).
  - Because `tasks` are only loaded asynchronously inside `ensureInitialized().then(() => transact(...))` (`:8071-8072`) and `handleTelemetryAlarmTick` clears `TELEMETRY_ALARM` (`:1318-1321`) when the last enabled tab closes, perform the forced flush inside that async `onRemoved` tail when `wasActive && (activeKeepWarmTabs.size === 0 || enabledTasks.length === 0)` (or synchronously chain when `activeKeepWarmTabs.size === 0`). If `telemetryFlushInFlight` is non-null when forcing the final flush, chain a follow-up `flushTelemetryIfDirty({ force: true })` via `.finally(...)` while `telemetryDirty` remains true so the incremented `telemetryDirtySeq` cannot be dropped mid-flight.
- In both acquiring `AC_WAKE_PING` handlers (`background.js:5708` using `wakePingTabId`, and `:5732` using `resolved.tab.id`; note `:7411` passes `keepWarm: false` and does not acquire):
  - Before `activeKeepWarmTabs.add(...)`, check `const newlyAcquired = !activeKeepWarmTabs.has(id);`.
  - When `newlyAcquired` is `true`, call `ensureTelemetryMetaBuckets()`, increment `telemetryMeta.tabLifecycle.keepWarmAcquired = (telemetryMeta.tabLifecycle.keepWarmAcquired || 0) + 1`, and call `recordMemoryEvent('keepwarm-acquired', id, 'acquire')` (valid action code `4`, matching `syncTabKeepWarm` at `:3398`; calls `markTelemetryDirty()`).
- Do **not** alter `resumeJob` / `resumeTasks` storage shape in `v6.6.1` (15 existing test files assert `state.local.resumeJob`, `background.js:6202-6205` overlays it on restart, and total prompt duplication is ~336 KB / ~3.2% of the 10 MB quota).
- **Honest telemetry limits:** `activeKeepWarmTabs` is in-memory per Service Worker lifetime while `telemetryMeta` persists in `chrome.storage.local`, so SW restarts reset the active Set without retroactively emitting releases. Cap-64 eviction loops (`background.js:3401, 5709, 5733`) also evict silently without incrementing `keepWarmReleased`. Document both honestly rather than fabricating releases.

## 3. Alternatives Considered

1. **Silently applying `unattended` limits during 24h Bridge auto-updates or Step 1 default `Win+R`:** Rejected. Mutating `HKCU` browser policies (which add `"Managed by your organization"`) and Firefox `user.js` without explicit user action violates our `v6.6.0` consent boundary and breaks read-only guided test setups.
2. **Checking `#applyLimitsOnConnectChk` ON by default:** Rejected. A user clicking "One-Click Setup & Connect" solely to attach an OpenAI Tunnel would receive unexpected `"Managed by your organization"` banners across all browsers of that vendor. Default-unchecked opt-in with explicit standalone Preview → Apply / Rollback preserves both single-click convenience and zero-surprise consent.
3. **Mutating `C:\ProgramData\ProcessLasso\config\prolasso.ini` automatically from Bridge or extension:** Rejected. That file is writable only by `SYSTEM`/`Administrators` (`Users: RX`), and the Bridge strictly runs non-elevated with zero silent UAC elevation. Provide an explicit, verified elevated PowerShell script externally (in the user reply, outside the repo) instead.
4. **Deduplicating prompt text out of `resumeJob` in `v6.6.1`:** Rejected for this patch release. 15 test suites assert `state.local.resumeJob` and restart overlay code (`background.js:6202-6205`) depends on it; ~336 KB is only ~3.2% of the 10 MB quota.
5. **Adding new `bridge/*.mjs` files:** Rejected. Keeping zero new files preserves Option A seamless auto-update from `v6.6.0` (`REQUIRED_BRIDGE_FILES`, `BRIDGE_PACKAGE_ENTRIES`, `requiresInstallerUpgrade: false`).
6. **Switching CLI `browser-policy apply` to call HTTP instead of running in-process:** Rejected for `v6.6.1` patch scope. Adding `readBridgePausedFailClosed(opts.dataDir)` directly in `windows-bridge-cli.mjs` enforces the `423` pause gate while keeping offline CLI recovery (`rollback` while paused or daemon stopped) intact; dropping unused `--port` from `Install-WindowsBridge.ps1` removes the dead flag.

## 4. Implementation Plan (Disjoint Ownership)

| Workstream | Files | Changes | Verification |
|---|---|---|---|
| **WS-A** (Bridge parser + CLI pause guard) | `bridge/continuity-diagnostics.mjs`, `bridge/windows-bridge-cli.mjs`, `tests/browser-resource-policy.test.mjs` | Section-ordered `SmartTrim*` alias lookup, `'outofcontrolprocessrestraint'` after `'foregroundboosting'`, `boostForegroundEnabled !== false` gate, CLI `readBridgePausedFailClosed` `423` guard on `apply --confirm` (rollback allowed while paused), regression tests | `node --test tests/browser-resource-policy.test.mjs` |
| **WS-B** (Installer switch) | `bridge/Install-WindowsBridge.ps1`, `bridge/install-bridge.ps1` | Default-off `[switch]$ApplyBrowserLimits`, skip on `-WorkspaceReadOnly`/`$guided`/`-NoStart`/`-PreflightOnly`/`-Uninstall`, validate `$publishedRelease.ReleaseId` via `Test-BridgeImmutableRelease`, drop `--port`, check `$LASTEXITCODE`, pure 7-bit ASCII no-BOM in `install-bridge.ps1` | PowerShell AST parse (`0` errors) + ASCII/BOM check + `bridge/bridge.test.mjs` |
| **WS-C** (Connect UI) | `connect.html`, `connect.js`, `connect.css` | Fix `vnull` string, `timeoutMs` (`20000` GET / `35000` POST), `#applyLimitsOnConnectChk` (default unchecked) inside `#openaiSetup` + internal `applyUnattendedLimitsAfterConnect()` gated on `!useEmptyRepair && res.ok && res.data?.ok === true`, `#browserLimitsBox` inside `#cardStep2 .step-body` + `#readLimitsLink` inside `#readGuide`, `workspaceReadOnly` guard, `textIds` EN/ZH, zero new `innerHTML`/`window.confirm`, in-memory `bpConnectPlanToken` clearing, full error matrix (`423`/`409`/`403`/`400`/`501`/`500 partialFailure`) | `tests/cws-pure-tests.mjs`, `tests/v620-autoupdate-and-ux-tests.mjs`, mocked-paired Playwright screenshots (`light`/`dark`, `380`/`1280`, OpenAI/Relay/CLI, paused, diff, rollback) |
| **WS-D** (Keep-warm counters) | `background.js`, `tests/telemetry-budget-tests.mjs` | `markTelemetryDirty()` in `recordMemoryEvent`, symmetric `keepWarmReleased` on `onRemoved` + `flushTelemetryIfDirty` on last tab/empty active set, symmetric `keepWarmAcquired` on `AC_WAKE_PING` (`:5708`, `:5732`), unit coverage | `node --test tests/telemetry-budget-tests.mjs` + `tests/multi-tab-parallel-tests.mjs` |
| **Integration & Release** | Parity files (incl. `bridge/Install-WindowsBridge.ps1:1034,1404`, `popup.html:52`, `bridge/windows-bridge-cli.mjs`, test version pins), `CHANGELOG.md`, `whats-new.js`, `native/bootstrap/payload/*`, `docs/figures/*.svg` | Bump `6.6.0 -> 6.6.1`, sync flat MCP payload & SVGs, Goldfish code & visual cold review, full Node + Python + Playwright suites, build 6 `dist/` assets, commit/tag/push `v6.6.1` as `Yingda-Yu`, publish via `tar \| ssh yingda-18` (no `--verify-tag`, no `--latest`), upgrade live Bridge & verify | `check_version_parity.py --expected 6.6.1`, `render_drawio_svg.py --check`, live `/api/browser-policy` & `/api/status`, plus read-only Node call to `parseProlassoIni` on live `prolasso.ini` |

### Acceptance Criteria

1. `parseProlassoIni` returns `clearStandbyList: true`, `clearFileCache: true`, `autoMinimumRamLoad: 80` on a synthetic UTF-16LE `SmartTrim*` fixture AND when run read-only via Node against the live host `prolasso.ini` after upgrading the Bridge; returns `foregroundBoostRealtime: false` when `BoostForegroundProcess=false` even with `0x100`; unprefixed `false`/`0` in a section is never overridden by a prefixed alias; CLI `browser-policy apply --confirm` exits `1` with `error: 'bridge_paused'`, `status: 423` when paused while `rollback` remains allowed.
2. `bridge/install-bridge.ps1` remains pure 7-bit ASCII without BOM; both `.ps1` scripts parse with 0 AST errors; `-ApplyBrowserLimits` defaults to `$false`, is never forwarded under `-WorkspaceReadOnly`/`$guided`, validates the CLI via `Test-BridgeImmutableRelease`, omits `--port`, and logs warnings on non-zero `$LASTEXITCODE`.
3. `connect.html` / `connect.js` pass `cws-pure-tests.mjs`, show zero `"vnull"`, zero new `innerHTML`, zero `window.confirm`, zero CJK in EN (`textIds` complete), hide/skip limits in `workspaceReadOnly` mode, keep `#applyLimitsOnConnectChk` default unchecked and auto-reset, keep `bpConnectPlanToken` strictly in memory (cleared on all listed events), allow rollback while paused, handle `423`/`409`/`403`/`400`/`501`/`500 partialFailure`, expose `#readLimitsLink` on paired OpenAI `#readGuide`, and pass mocked-paired Playwright visual cold-read (`light`/`dark`, `380`/`1280`, zero overflow/clipping).
4. `background.js` calls `markTelemetryDirty()` in `recordMemoryEvent`, keeps `keepWarmAcquired` / `keepWarmReleased` symmetric across `onRemoved` and `AC_WAKE_PING` (`:5708`, `:5732`), flushes telemetry when the last active keep-warm tab closes, and leaves `resumeJob` shape unchanged.
5. `v6.6.1` passes fresh-context Goldfish code review (`GO`), full parity/build/test gates, publishes cleanly with 6 assets, and upgrades the live Bridge to `6.6.1`.
