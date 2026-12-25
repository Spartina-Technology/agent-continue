# Design: Agent Continue v6.6.0 — Opt-In Browser Resource Governor (Bridge + Extension + MCP)

> Status: **Approved Rev 2 (`GO` from Goldfish `47efd9b9` — 0 BLOCKER, 0 MAJOR, 5 MINOR folded in)**
> Baseline: `v6.5.0 @ 991d6e4` (live Bridge `6.5.0-778746bf1d9f`)
> Scope: Opt-in, dry-run-first, reversible per-vendor/per-profile browser resource policy management across the Windows Bridge, local CLI, Extension Logs UI, and read-only `windows_status` MCP telemetry — **never** silently mutating registry keys, browser profiles, or third-party tools on install/update.
> Compatibility guarantee: **Seamless `v6.5.0 -> v6.6.0` auto-update** (`requiresInstallerUpgrade: false`, zero new files added to `REQUIRED_BRIDGE_FILES`).

## 1. Problem

Users running many separate browser binaries and engines (Chrome Stable/Dev/Canary, Edge Stable/Beta/Dev/Canary, Firefox Beta/Nightly) alongside Agent Continue hit 90–98% RAM load and heavy `D:\pagefile.sys` thrashing. Browser MV3 extensions are strictly sandboxed and **cannot** write Windows registry policies or Firefox profile `user.js` files. Asking users to hand-edit `HKCU\SOFTWARE\Policies\*` or locate every Firefox profile `user.js` is error-prone and easy to break without backups. Meanwhile, third-party optimizers (like Process Lasso `SmartTrim` every 1 minute, `ForegroundBoostPriorityClass=0x100` RealTime priority, or running both Process Lasso and Energy Star X together) actively cause severe SSD thrashing and focus stalls without surfacing any diagnostic warning in Agent Continue.

`v6.6.0` adds a coordinated **Browser Resource Governor** inside the **existing** Bridge module `bridge/continuity-diagnostics.mjs` (already present in `v6.5.0`'s `REQUIRED_BRIDGE_FILES` allowlist), exposed through:
1. Authenticated loopback HTTP endpoints (`/api/browser-policy*` and `/ext/browser-policy*`),
2. CLI subcommands (`windows-bridge-cli.mjs browser-policy status|plan|apply|rollback`),
3. A compact opt-in panel inside the extension's **Memory & Storage Health** card (Logs tab), and
4. An optional read-only `includeBrowserPolicies: true` flag on `windows_status` (preserving `TOOLS.length === 26` and single guard import).

Updates ship normally via GitHub Releases (`v6.6.0`) and the existing 24-hour Bridge + Extension auto-update mechanism with **zero manual installer upgrade required**, while **policy application strictly requires an explicit preview diff (`planToken`) + user confirmation (`confirm: true`)** and saves an atomic backup snapshot for 1-click rollback.

## 2. Technical Plan

### 2.1 Module Placement & Seamless Auto-Update (Blocker #1 — Option A)
- Place the entire Browser Resource Governor implementation inside the existing **`bridge/continuity-diagnostics.mjs`** (already listed in `v6.5.0`'s `REQUIRED_BRIDGE_FILES` at `bridge/release-manager.mjs:40`).
- **Do NOT add any new `.mjs` file** under `bridge/`. Leave `scripts/package.py` (`BRIDGE_PACKAGE_ENTRIES`), `bridge/Install-WindowsBridge.ps1:1373` (`$bridgeFiles`), `bridge/release-manager.mjs:36-62` (`REQUIRED_BRIDGE_FILES`), `bridge/release-policy.json:4` (`requiresInstallerUpgrade: false`), and `bridge/release-transaction.test.mjs:107` **unchanged**.
- Result: existing `v6.5.0` launchers running `extractZipAllowlist(..., { allowedFiles: releaseManager.REQUIRED_RELEASE_FILES })` (`bridge/auto-update.mjs:1017`) extract the updated `bridge/continuity-diagnostics.mjs` cleanly — zero `ERR_MODULE_NOT_FOUND` rollback.
- Exported factory/helpers from `bridge/continuity-diagnostics.mjs`:
  - `BROWSER_POLICY_PRESETS`
  - `createBrowserResourceGovernor(options)` returning `{ getStatus, getMcpSummary, plan, apply, rollback, listSnapshots }`
  - `parseProlassoIni(buf)` (pure helper for direct unit testing)
  - `updateFirefoxUserJsText(existingBuffer, prefs)` (pure helper for direct unit testing)
  - `normalizePolicyUrlPattern(raw)` (pure helper for list-subkey deduplication)
- Preserve all existing exports and behavior of `bridge/continuity-diagnostics.mjs` untouched.

### 2.2 Pure / Injectable Architecture & Zero Raw OS Paths (Major #9)
- `createBrowserResourceGovernor({ platform, env, fsImpl, runPowerShell, listRunningProcesses, now, dataDir, eventLog })` runs 100% deterministically in unit tests with zero real registry, profile, or process mutations.
- Non-Windows platforms return `{ supported: false, reason: 'windows_only', browsers: [], conflicts: [], snapshots: [] }` cleanly without throwing.
- **Strict error & path hygiene**:
  - Never return or embed raw `inspectBrowserFleet` `executablePath` (`C:\Users\<username>\...`) or raw `fs`/PowerShell `err.message` strings anywhere in HTTP responses, MCP outputs, `bridge-events.jsonl`, or CLI stderr.
  - All thrown/returned failures use fixed error codes only (e.g., `windows_only`, `invalid_preset`, `invalid_limit_mb`, `invalid_plan_token`, `plan_expired`, `plan_scope_mismatch`, `plan_stale`, `confirmation_required`, `snapshot_invalid`, `snapshot_not_found`, `reg_read_failed`, `reg_write_failed`, `list_subkey_invalid_entry`, `user_js_symlink_blocked`, `user_js_marker_invalid`, `user_js_write_failed`, `partial_apply_failed`).
  - Firefox profiles are mapped to opaque deterministic IDs `ff-<12-hex-sha256>` (SHA-256 of canonical profile folder name only, stored in memory on the Bridge host for plan/apply/rollback lookup; never exposed as filesystem paths).

### 2.3 Read-Only Detection & Optimizer Conflict Inspection (Blocker #3)
- **Installed browser channels** (fixed path allowlist on Windows; reports `{ id, family, channel, installed }` only — no `executablePath`):
  - Chrome: `Stable`, `Beta`, `Dev`, `SxS`
  - Edge: `Stable`, `Beta`, `Dev`, `SxS`
  - Firefox: `Release`, `Beta`, `DevEdition`, `Nightly`
- **`HKCU` / `HKLM` Registry Policy Read**:
  - Allowlisted keys only:
    - Edge: `HKCU\SOFTWARE\Policies\Microsoft\Edge` (plus read-only `HKLM\SOFTWARE\Policies\Microsoft\Edge` shadow check)
    - Chrome: `HKCU\SOFTWARE\Policies\Google\Chrome` (plus read-only `HKLM\SOFTWARE\Policies\Google\Chrome` shadow check)
  - Note surfaced in UI/plan: all channels of a vendor share one `HKCU` policy key; `HKLM` is read-only informational check only (never written, zero UAC required). If `HKLM` defines a value/subkey that shadows a planned `HKCU` setting, emit plan warning `hklm_policy_shadow:<family>:<key>`.
- **Firefox Profiles Discovery (Major #7)**:
  - Check `%APPDATA%\Mozilla\Firefox` and `%APPDATA%\Mozilla\Firefox\Profiles` via `lstatSync` (reject symlinks/reparse points/non-directories).
  - Read `profiles.ini` safely (reject symlink, `nlink !== 1`, or `> 256 KiB`), stripping UTF-8 BOM (`EF BB BF`) and splitting on `\r?\n`.
  - Resolve `IsRelative=1` paths relative to `%APPDATA%\Mozilla\Firefox`, and reject any resolved path (or `IsRelative=0` path) whose canonical `realpathSync.native` is NOT strictly inside `realpathSync.native(%APPDATA%\Mozilla\Firefox\Profiles)`.
  - For each discovered profile directory (non-symlink), inspect `user.js` if present (`lstatSync`, must be regular file, non-symlink, `nlink === 1`, `<= 512 KiB`) and parse only exact trimmed marker lines:
    - `// BEGIN AgentContinue Lean Browser Policy`
    - `// END AgentContinue Lean Browser Policy`
- **Process Lasso `prolasso.ini` UTF-16LE + Energy Star X Conflict Detection (Blocker #3)**:
  - Target path: `C:\ProgramData\ProcessLasso\config\prolasso.ini` (read-only; never written).
  - Guardrails before reading: `lstatSync` must be regular file, non-symlink, `nlink === 1`, size `<= 1 MiB`.
  - Encoding detection matching `bridge/bridge-events.mjs:479-520` (duplicated locally since `hasUtf16LeNulInterleaving` is module-private):
    - `buf[0] === 0xFF && buf[1] === 0xFE` → decode as `utf16le` (even byte length).
    - `buf[0] === 0xFE && buf[1] === 0xFF` → copy `Buffer.from(buf.subarray(0, buf.length - (buf.length % 2))).swap16()` and decode as `utf16le` (UTF-16BE, avoids mutating caller buffer and odd-byte `ERR_INVALID_BUFFER_SIZE`).
    - Otherwise if odd-byte NUL interleaving heuristic matches (`oddNuls >= 2 && oddNuls > evenNuls * 2`, or short buffer `pairs <= 3 && oddNuls >= 1 && evenNuls === 0`) → decode as `utf16le`.
    - Otherwise decode as `utf8`.
    - Strip all `\uFEFF` BOM characters.
  - Parse INI `[Section]` headers and `Key=Value` pairs case-insensitively (ignoring `;` and `#` comments). Accept booleans `true`/`false`/`1`/`0` (case-insensitive) and integers supporting both hex (`0x100`) and decimal (`256`).
  - Conflict flags returned in `conflicts[]`:
    - `smartTrimAggressive`: `SmartTrimIsEnabled` is true AND (`ClearStandbyList` is true OR `ClearFileCache` is true OR `SmartTrimIntervalMins`/`IntervalMins <= 5` OR `AutoMinimumRAMLoad <= 85`).
    - `foregroundBoostRealtime`: `ForegroundBoostPriorityClass === 256` (`0x100`).
    - `dualOptimizerConflict`: running process list includes `EnergyStarX.exe` (or `EnergyStarX`) AND (`ProcessLasso.exe` or `ProcessGovernor.exe`).
    - Also report informational `efficiencyModeEnabled: true` when `UseEfficiencyMode` is true alongside `EnergyStarX`.
  - Strictly read-only: **never** modify `prolasso.ini` or stop/kill third-party processes.

### 2.4 Allowlisted Presets & Hard Bans (Minor #10)
- `balanced` (default): `totalMemoryLimitMb: 4096`
  - Edge scalars: `TotalMemoryLimitMb` (DWord), `SleepingTabsEnabled=1` (DWord), `SleepingTabsTimeout=300` (DWord), `StartupBoostEnabled=0` (DWord), `BackgroundModeEnabled=0` (DWord), `NewTabPageContentEnabled=0` (DWord), `HubsSidebarEnabled=0` (DWord), `EdgeShoppingAssistantEnabled=0` (DWord).
  - Chrome scalars: `TotalMemoryLimitMb` (DWord), `HighEfficiencyModeEnabled=1` (DWord), `MemorySaverModeSavings=1` (DWord), `BackgroundModeEnabled=0` (DWord), `BackForwardCacheEnabled=0` (DWord).
  - Firefox prefs: `dom.ipc.processCount.webIsolated=1`, `dom.ipc.processPrelaunch.enabled=false`, `browser.tabs.unloadOnLowMemory=true`, `browser.tabs.min_inactive_duration_before_unload=300000`, `browser.low_commit_space_threshold_mb=1024`, `browser.sessionhistory.max_total_viewers=1`, `browser.cache.memory.capacity=65536`, `network.prefetch-next=false`.
- `strict`: `totalMemoryLimitMb: 2048`
  - Edge: `SleepingTabsTimeout=30`; Chrome: `MemorySaverModeSavings=2`; Firefox: `browser.tabs.min_inactive_duration_before_unload=120000`, `browser.low_commit_space_threshold_mb=2048`, `browser.sessionhistory.max_total_viewers=0`, `browser.cache.memory.capacity=32768`.
  - **Minor #10 fix:** `accessibility.force_disabled=1` is **OMITTED** from `strict` default so screen readers and Agent Continue's own `desktop_ui_tree` Computer Use tool continue working on Firefox.
- `unattended`: `totalMemoryLimitMb: 3072`
  - Same lean caps as `balanced` **plus** `WindowOcclusionEnabled=0` (DWord) on Chrome & Edge so covered unattended Agent Continue windows avoid 1/min background timer throttling.
- Optional validated overrides:
  - `limitMb`: integer `1024..32768` (rejects `< 1024`, `> 32768`, floats, strings, NaN).
  - `disableHardwareAcceleration`: boolean (default `false`; sets `HardwareAccelerationModeEnabled=0` DWord on Chrome/Edge and `gfx.webrender.software=true` on Firefox).
  - `excludeAiSites`: boolean (default `false`; appends missing patterns from `['chatgpt.com', 'gemini.google.com', 'claude.ai']` to Chromium numbered list subkeys below).
- **Hard bans (never generated)**: `--disable-features=SitePerProcess`, low `--max-old-space-size`, `SmartTrim`/`EmptyWorkingSet`, `HKLM` writes, `fission.autostart=false`, `MOZ_DISABLE_CONTENT_SANDBOX`, `accessibility.force_disabled`.

### 2.5 `HKCU` Numbered `REG_SZ` List Subkeys & Rollback Schema (Blocker #2)
Both Microsoft Edge `SleepingTabsBlockedForUrls` and Google Chrome `TabDiscardingExceptions` are Chromium list policies stored as **subkeys** (`...\SleepingTabsBlockedForUrls`, `...\TabDiscardingExceptions`) with sequential integer-named **`REG_SZ`** values (`"1"`, `"2"`, `"3"`, ...) — **never** a comma string or `REG_MULTI_SZ`.
- Snapshot schema for list subkeys:
  ```json
  {
    "kind": "numbered_list_subkey",
    "subkeyExisted": true,
    "entries": [{ "name": "1", "type": "String", "value": "example.com" }],
    "addedPatterns": ["chatgpt.com", "gemini.google.com", "claude.ai"]
  }
  ```
- Snapshot schema for scalar values:
  ```json
  {
    "kind": "scalar",
    "present": true,
    "type": "DWord",
    "value": 4096
  }
  ```
- **Apply semantics (list subkey)**:
  - Preserve all existing numbered entries verbatim.
  - Fail closed (`list_subkey_invalid_entry`) if any existing entry is not `REG_SZ` (`String`) or has a value name failing `/^[1-9]\d*$/` (rejects `"0"` and `"01"`; ignores empty `(default)` value).
  - Deduplicate normalized patterns via `normalizePolicyUrlPattern` (lowercase, strip scheme `http://`/`https://`, strip `[*.]` prefix, strip trailing `/...` path/slash; e.g. `chatgpt.com` matches `https://chatgpt.com` and `[*.]chatgpt.com`).
  - Append only missing patterns sequentially starting at `maxExistingInt + 1`.
  - Record exact `addedPatterns` (exact strings written) in the snapshot.
- **Rollback semantics (list subkey)**:
  - Read current entries in the subkey.
  - If current entries match `snapshot.entries` + `snapshot.addedPatterns`, restore exact `snapshot.entries`.
  - If the user added/modified other entries after apply, remove only entries matching `addedPatterns` (exact match, plus only up to count added) and **compact remaining user entries sequentially `1..N` with zero gaps** so Chromium's sequential reader never truncates.
  - Delete the subkey itself **only if** `snapshot.subkeyExisted === false` AND no entries remain.
- **Scalar rollback**: restore exact `{ type, value }` via `RegistryValueKind`, or remove the value if `present === false`.

### 2.6 PowerShell Transport & Allowlist Re-Validation (Major #8)
- Fixed PowerShell script invoked with `-NoLogo -NoProfile -NonInteractive -EncodedCommand <static-utf16le-base64>` setting `[Console]::InputEncoding = [Text.Encoding]::UTF8; [Console]::OutputEncoding = [Text.Encoding]::UTF8` before reading `[Console]::In.ReadToEnd()` (checking `0 < len <= 65536`).
- **JSON payload sent exclusively via `stdin`** (never CLI encoded argument — avoids the 32 KB Windows command-line limit and process-list exposure!).
- Inside PowerShell, re-validate every action against strict hardcoded allowlists before touching the registry:
  - Registry roots strictly in `('SOFTWARE\Policies\Microsoft\Edge', 'SOFTWARE\Policies\Google\Chrome')` under `HKCU` (and read-only `HKLM` for shadow check).
  - Value/subkey names strictly in exact hardcoded maps; scalar types strictly `DWord` (integer range checked) or `String` (list subkeys only). Newly applied list additions must match hardcoded `('chatgpt.com', 'gemini.google.com', 'claude.ai')`; rollback restores/compacts snapshotted user entries allowing non-empty printable `REG_SZ` strings without `\0\r\n` (`<= 2048` chars) so existing URLs like `https://intranet.corp:8443/app` or `[*.]contoso.edu` are preserved!
  - Cross-process lockfile: guard `apply`/`rollback` with a lightweight `wx` lockfile `<dataDir>/browser-policy.lock` (stale-PID/age recovery) alongside the in-memory `browserPolicyInFlight` HTTP mutex so CLI and daemon cannot race.
  - Zero string interpolation of caller inputs into executable PowerShell code.

### 2.7 Firefox `user.js` Managed Block, Locking & Partial-Apply Recovery (Major #7)
- `updateFirefoxUserJsText(existingBuffer, prefs)`:
  - Detect and preserve leading UTF-8 BOM (`0xEF 0xBB 0xBF`) at **byte 0** (never insert `// BEGIN ...` ahead of the BOM!).
  - Preserve dominant line ending (`\r\n` if CRLF count >= LF count and > 0, else `\n`).
  - Match `// BEGIN AgentContinue Lean Browser Policy` and `// END AgentContinue Lean Browser Policy` as **exact trimmed lines**.
  - Fail closed (`user_js_marker_invalid`) on duplicate `BEGIN`/`END`, unclosed `BEGIN`, stray `END`, or inverted `END` before `BEGIN`.
  - Insert a single newline separator when appending to existing content lacking a trailing newline.
  - When restoring on rollback, if `hadManagedBlock === true` and `previousManagedPrefs` was snapshotted, restore those prior managed prefs via `updateFirefoxUserJsText(curBuf, previousManagedPrefs)`. When removing the block (`prefs === null`), leave all non-managed content verbatim; indicate `isEmptyAfterRemoval` so rollback deletes `user.js` **only if** `snapshot.existed === false` AND remaining content after removing our block is empty/whitespace.
- **Atomic writes & Windows lock retries**:
  - Verify `lstatSync` on parent dir (non-symlink) and existing `user.js` (non-symlink, regular file, `nlink === 1`).
  - Write temp file `.user.js.ac-<random>.tmp` in the same profile directory, then rename with bounded retry/backoff on `EPERM` / `EACCES` / `EBUSY` (up to `6` attempts, delay `20 + attempt * 20` ms matching `Move-BridgeFileAtomic` in `bridge/Install-WindowsBridge.ps1:699-711`). Unlink temp file on failure.
- **Partial-apply recovery**:
  1. Write backup snapshot `<dataDir>/browser-policy-backups/<13-digit-ts>-<12-hex>.json` FIRST (atomic rename, `0o600` on POSIX, pruned to latest `10` snapshots) before mutating anything.
  2. Apply `HKCU` changes, then Firefox `user.js` changes.
  3. If step 2 or 3 fails midway, keep the snapshot on disk so `listSnapshots()` includes it, and return `{ ok: false, error, snapshotId, partialFailure: true }` (no silently lost backup!).
  4. On full success, update `<dataDir>/browser-policy-state.json` atomically (`lastAppliedSnapshotId`, `lastAppliedPreset`, `lastAppliedAt`) and record a sanitized audit event.
- **Runtime caveat (surfaced in plan/UI/docs)**: Firefox copies `user.js` into `prefs.js` at startup, so removing the managed block on rollback prevents re-applying on future starts but does **not** automatically reset values already written into `prefs.js`.

### 2.8 `planToken` CSPRNG, Scope, TOCTOU & `snapshotId` Security (Major #6)
- `planToken`: generated with **`crypto.randomBytes(32).toString('base64url')`** (NOT deterministic SHA-256). Stored in an in-memory `Map` capped at `16` (evicting oldest), TTL `10 min`, bound to `callerScope` (`'local-ui'`, `ext:${reqOrigin}`, or `'cli'`).
- `apply({ confirm, planToken, callerScope })`:
  - Fails closed unless `confirm === true`, `planToken` exists, is unexpired, AND `entry.callerScope === callerScope`.
  - Deletes `planToken` single-use immediately before reading/applying.
  - **TOCTOU re-check**: re-reads current `HKCU` + Firefox `user.js` state and verifies every planned change's current value matches `entry.plan.changes[i].before`; on any drift returns `{ ok: false, error: 'plan_stale', status: 409 }`.
- `snapshotId`: strictly validated against `/^\d{13}-[a-f0-9]{12}$/`. Before read/restore:
  - Verify `<dataDir>/browser-policy-backups` and the snapshot file via `lstatSync` (regular file, non-symlink, `nlink === 1`, size `<= 512 KiB`).
  - Verify `realpathSync.native(snapshotPath)` stays strictly inside `realpathSync.native(backupsDir)` (same symlink/non-reparse check applied to `browser-policy-state.json`).

### 2.9 Event Log & Tamper Protection (Major #4, Major #5)
- **`bridge-events.jsonl` (Major #5):** Record under **existing** category **`'security'`** with codes `'browser_policy.applied'` and `'browser_policy.rolled_back'` (do NOT emit unregistered `'browser-policy'`, which `normalizeEventRecord` in `bridge/bridge-events.mjs:344-352` silently drops!).
- **`bridge/mcp-security.mjs` (Major #4):** Protect `browser-policy-state.json` (plus `.tmp.*`) and `browser-policy-backups` (plus all descendants) in **ALL four** guards:
  1. `SENSITIVE_PATH_PATTERNS` (anchored under `agentcontinuebridge/` AND standalone filename/dir match including descendants `browser-policy-backups(?:[\\/].*)?$`).
  2. `SENSITIVE_CONTAINER_DIR_PATTERNS` (add `/(?:^|[\\/])browser-policy-backups$/i`).
  3. `SENSITIVE_SHELL_PATTERNS` (block shell/PowerShell references to `browser-policy-state.json` and `browser-policy-backups`).
  4. `isSensitivePath`'s `protectedSiblings` (custom `--data-dir` support: exact/tmp match for `browser-policy-state.json` AND prefix match for `browser-policy-backups` + path separator descendants).

### 2.10 Bridge HTTP API (`bridge/streamable-http-server.mjs`) (Major #6)
- Wire `createBrowserResourceGovernor` (defaulting to real Windows impl when `options.browserPolicyGovernor` is omitted).
- Add **`/ext/browser-policy`** to `isPrivilegedReadGet` (`bridge/streamable-http-server.mjs:4969-4970`) for **`GET` only**; keep all `POST /ext/browser-policy/*` strictly on origin-bound `verifyToken(extToken, reqOrigin)`.
- Routes (all behind `isStrictlyLocalRequest` + existing `/api/` or `/ext/` auth; excluded from `controlEndpoint` so handoff returns `503`):
  - `GET /api/browser-policy` & `GET /ext/browser-policy` → status, detected browsers (no paths), current policy summary, conflict flags, snapshot metadata (`snapshotId`, `createdAt`, `preset`).
  - `POST /api/browser-policy/plan` & `POST /ext/browser-policy/plan` → `{ preset?, limitMb?, disableHardwareAcceleration?, excludeAiSites? }` → dry-run diff + scoped `planToken`.
  - `POST /api/browser-policy/apply` & `POST /ext/browser-policy/apply`:
    - Check `security.isPaused()` → `423 { ok: false, error: 'bridge_paused' }`!
    - Check `browserPolicyInFlight` mutex → `409 { ok: false, error: 'browser_policy_in_progress' }`!
    - Require `{ confirm: true, planToken }` matching caller scope (`'local-ui'` for `/api/`, `ext:${reqOrigin}` for `/ext/`). Return `409` on `plan_stale`, `400` on invalid/expired/missing confirm or token, `500` on partial/write failure (always returning `snapshotId` when created!).
  - `POST /api/browser-policy/rollback` & `POST /ext/browser-policy/rollback`:
    - **Explicitly allowed when `security.isPaused()` is true** (safety escape hatch so operators can revert browser policies while agent automation is paused).
    - Still serialized behind `browserPolicyInFlight` mutex (`409` if busy).
    - Without `confirm === true`, returns preview `{ ok: true, requiresConfirm: true, snapshotId, createdAt, restoreCount }`; with `confirm === true`, restores and logs `category: 'security', code: 'browser_policy.rolled_back'`.
- Record sanitized `security.recordAudit` entries for apply/rollback (never raw paths).

### 2.11 CLI (`bridge/windows-bridge-cli.mjs`) (Major #8)
- Extend `parseBridgeCliArgs` (`bridge/windows-bridge-cli.mjs:187-192`) so `command === 'browser-policy'` extracts `subcommand` (`status | plan | apply | rollback`, default `status`) and parses:
  - `--preset balanced|strict|unattended`
  - `--limit-mb <int 1024..32768>`
  - `--disable-hw-accel`
  - `--exclude-ai-sites`
  - `--confirm`
  - `--snapshot <id>`
  - `--json`
- `browser-policy apply` without `--confirm` prints the plan diff and exits non-mutating! With `--confirm`, runs `plan` then `apply` (scoped `'cli'`) immediately with fresh backup snapshot.
- `browser-policy rollback` without `--confirm` prints rollback preview and exits non-mutating!

### 2.12 MCP Read-Only Integration (`native/desktop-commander/windows-full-mcp.mjs`) (Minor #11)
- **Preserve `TOOLS.length === 26`** and **single `../../bridge/mcp-security.mjs` relative import** (`scripts/check_version_parity.py:37-40`).
- Add `includeBrowserPolicies: { type: 'boolean' }` to `windows_status.inputSchema` (`additionalProperties: false` at `:208`) and validate `typeof args.includeBrowserPolicies === 'boolean'` in `windowsStatusTool` (`:4207-4216`).
- When `includeBrowserPolicies === true`, invoke injected `options.browserPolicyProvider?.()` (wired from `bridge/streamable-http-server.mjs`), returning compact read-only `{ supported, browsers, hkcuSummary, conflicts, snapshotCount }` (strictly zero raw OS paths; standalone flat stdio returns `{ supported: false, reason: 'bridge_only' }`). Pre-existing top-level `username`/`homedir` on `windows_status` remain unchanged.

### 2.13 Extension UI & Store Compliance (`popup.html`, `popup.js`, `popup.css`, `i18n-html.js`, `i18n-popup.js`, `whats-new.js`) (Minor #13)
- Compact collapsible `<details class="small-details browser-policy-details" id="browserPolicyDetails">` inside the Logs tab's **Memory & Storage Health** card (Sunlit Paper 2.0 light/dark, CSP `script-src 'self'`, zero inline handlers, `0px` horizontal overflow at `380 / 650 / 1280 px`):
  - Conflict alert strip when `smartTrimAggressive`, `foregroundBoostRealtime`, or `dualOptimizerConflict` is reported (concise actionable guidance, never auto-mutates).
  - Compact summary of detected browsers & current `TotalMemoryLimitMb`.
  - Preset select (`Balanced 4 GB`, `Strict 2 GB`, `Unattended 3 GB`), optional `limitMb` override, `Disable GPU hw accel`, and `Exempt AI sites from discard` checkboxes.
  - **Preview Diff** (`POST /ext/browser-policy/plan`) renders diff table + explicit caveats:
    1. Chrome/Edge share one `HKCU` policy key per vendor and will display *"Managed by your organization"*.
    2. Restart browser or reload policies for changes to take effect.
    3. Firefox copies `user.js` into `prefs.js` at startup, so rollback stops re-applying on future launches but does not auto-reset prefs already copied to `prefs.js`.
  - **Apply Limits** (`POST /ext/browser-policy/apply` with `{ confirm: true, planToken }`, clears token after call) and **Rollback** (`POST /ext/browser-policy/rollback` with `{ confirm: true }`, enabled when backup snapshots exist).
- **`CWS_PURE` compliance:** Zero occurrences of `CWS_PURE_BANNED_CODE_TOKENS` or unpinned loopback URLs; zero untranslated CJK in English mode (`tests/cws-pure-tests.mjs:106-119`).
- Update `whats-new.js` EN/`zh_CN` highlights for `v6.6.0`.

## 3. Alternatives Considered

1. **Create a new file `bridge/browser-resource-policy.mjs` (Rev 1):** Rejected — breaks seamless `v6.5.0 -> v6.6.0` auto-update because `v6.5.0` launchers enforce `REQUIRED_RELEASE_FILES` allowlist extraction (`bridge/auto-update.mjs:1017`), causing `ERR_MODULE_NOT_FOUND` rollback and requiring a manual installer upgrade.
2. **Have the browser extension write registry keys directly:** Rejected — impossible under MV3 sandbox.
3. **Silently auto-apply browser policies on install/update:** Rejected — alters user browser behavior ("Managed by your organization") without consent.
4. **Modify `prolasso.ini` or kill `EnergyStarX.exe` automatically:** Rejected — mutating third-party optimizer configs without explicit user action risks breaking user setups or requiring elevation.
5. **Add a 27th MCP tool for browser-policy mutation:** Rejected — breaks `TOOLS.length === 26` contract and expands approval surface.
6. **Import a separate policy module inside `windows-full-mcp.mjs`:** Rejected — violates `scripts/check_version_parity.py`'s single-guard-import rewrite rule.
7. **Write `HKLM` or `C:\Program Files\...\distribution\policies.json`:** Rejected — requires UAC elevation; `HKCU` + Firefox `user.js` require zero elevation.
8. **Include `accessibility.force_disabled=1` in `strict` preset:** Rejected — breaks Firefox UIA (`desktop_ui_tree` Computer Use) and screen readers.

## 4. Implementation Plan

Disjoint parallel workstreams (in bracket-free git worktrees under `scratch/wt-v660/`):

- **WS1 (`bridge/continuity-diagnostics.mjs`, `bridge/mcp-security.mjs`, `tests/browser-resource-policy.test.mjs`):**
  - Append Browser Resource Governor (Option A — keeping all existing exports untouched) into `bridge/continuity-diagnostics.mjs`: detection, UTF-16LE/BE/UTF-8 `prolasso.ini` + `EnergyStarX` conflict inspection, 3 presets + validated overrides (no `accessibility.force_disabled`), numbered `REG_SZ` list subkey apply/dedup/compaction/rollback, `HKLM` shadow warnings, CSPRNG scoped `planToken` + TOCTOU `before` re-check, `snapshotId` strict validation + symlink/nlink/realpath checks, Firefox BOM/CRLF/marker/retry/`prefs.js`-caveat handling, partial-apply recovery, PowerShell stdin transport + allowlist re-validation, `category: 'security'` event codes, zero raw OS paths.
  - Protect `browser-policy-state.json` (plus `.tmp.*`) and `browser-policy-backups` (plus descendants) in all 4 guards in `bridge/mcp-security.mjs` (`SENSITIVE_PATH_PATTERNS`, `SENSITIVE_CONTAINER_DIR_PATTERNS`, `SENSITIVE_SHELL_PATTERNS`, `protectedSiblings` prefix match).
  - Unit tests in `tests/browser-resource-policy.test.mjs` covering every single blocker/major/minor edge case above.
- **WS2 (`bridge/streamable-http-server.mjs`, `bridge/windows-bridge-cli.mjs`, `native/desktop-commander/windows-full-mcp.mjs`):**
  - Wire `/api/browser-policy*` and `/ext/browser-policy*` (`GET` only in `isPrivilegedReadGet`, `423` pause guard on `apply` / allowed on `rollback`, `409` mutex, `category: 'security'` events, zero OS paths, `browserPolicyGovernor` injection for tests).
  - Extend `parseBridgeCliArgs` + implement `browser-policy status|plan|apply|rollback` (`--confirm` required to mutate).
  - Add optional boolean `includeBrowserPolicies` to `windows_status` (`additionalProperties: false` + runtime check + `options.browserPolicyProvider`, keeping `TOOLS.length === 26` and single guard import).
- **WS3 (`popup.html`, `popup.js`, `popup.css`, `i18n-html.js`, `i18n-popup.js`, `whats-new.js`):**
  - Add compact collapsible **Browser Resource Governor** panel inside Logs Memory & Storage Health card (conflict banner, preset controls, Preview Diff table, org-managed + `prefs.js` caveats, Apply & Rollback buttons, EN/`zh_CN` i18n, Sunlit Paper 2.0 light/dark, `380/650/1280px`, CWS-pure clean).
  - Update `whats-new.js` for `v6.6.0`.
- **Coordinator Integration, Version Bump (`6.5.0 → 6.6.0`) & Release:**
  - Merge 3 branches into `main`.
  - Update `PRIVACY.md` concisely (disclose read-only `prolasso.ini` inspection + `browser-policy-state.json` + `browser-policy-backups/`; verify combined rendered `index.html` + `privacy.html` `< 131,072` bytes per `tests/test_public_site.py:252`).
  - Bump `6.5.0 → 6.6.0` across manifest/package/UI/Bridge/MCP/flat payload/docs/diagrams **plus** all hardcoded test/CLI/UI pins:
    - `native/desktop-commander/windows-full-mcp.test.mjs:1001,1091,1697,5155`
    - `bridge/bridge.test.mjs:6303,6305,6315`
    - `bridge/extension-pairing.test.mjs:247,1563,1599,1883,2577`
    - `bridge/windows-bridge-cli.mjs:884,890,896,902`
    - `bridge/auto-update.test.mjs:1040`
    - `popup.html:48` (`V6.5.0` → `V6.6.0`)
  - Verify `check_version_parity.py --expected 6.6.0`, `render_drawio_svg.py --check`, `tests/browser-resource-policy.test.mjs`, `bridge/*.test.mjs`, `windows-full-mcp.test.mjs`, extension suites (`cws-pure-tests`, `public-documentation-tests`, `support-tests`, `telemetry-budget-tests`, `ui-v2-tests`), Python `unittest` (incl. `test_package.py` & `test_public_site.py`).
  - Playwright visual cold-read (`380/650/1280px`, light/dark, conflict strip + diff table) + fresh-context Goldfish mean code review (`0 BLOCKER, 0 MAJOR`).
  - Build all 6 `dist/` assets (`--firefox` AFTER `--dev-unpacked`, Python `shutil.copy2` for `install-bridge.ps1`), commit/tag/push `v6.6.0` as `Yingda-Yu`, publish `Latest` GitHub Release via `tar | ssh yingda-18` (NO `--latest` flag), upgrade live local Bridge to `6.6.0`, verify **read-only** `windows-bridge-cli.mjs browser-policy status --json` (confirming real detection of 9 browsers + `prolasso.ini` UTF-16LE SmartTrim/RealTime/EnergyStarX conflicts, **zero mutations applied to user host**).
