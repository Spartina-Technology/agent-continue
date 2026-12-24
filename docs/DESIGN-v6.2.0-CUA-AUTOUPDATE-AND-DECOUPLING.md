# Design: Agent Continue v6.2.0 — Background CUA v2, Extension+Bridge Auto-Update, and OpenAI Zero-Config Decoupling (Rev 3)

- **Target Version:** `6.2.0` (from live `v6.1.0 @ 75d65cd`)
- **Repository:** `Spartina-Technology/agent-continue`
- **Owner / Identity:** `Yingda-Yu <yuyingda76@gmail.com>` (never `1235357`)
- **Revision Notes (Rev 3):** Incorporates all 6 BLOCKER, 7 MAJOR, and 4 MINOR findings from `v620-gf-design` (#683) plus all 3 MAJOR and 2 MINOR findings from `v620-gf-design-r2` (#685). Design gate: 0 BLOCKER.

---

## 1. Problem

Users running Agent Continue v6.1.0 still hit four concrete friction points. First, desktop automation frequently steals the foreground window and mouse cursor because `desktop_mouse` defaults to Win32 `SendInput` unless callers manually pass `invokePattern: true`, and `desktop_ui_tree` lacks stable element tokens, tree diffs, and Windows 11 packaged-app launching. Second, while the Windows Bridge checks GitHub Releases every 24 hours by default, the browser extension never checks for updates on startup or daily, and unpacked installations have no single-reload update path. Third, onboarding still misses the single most effective ChatGPT UI setting (`Allow all actions` at both global and per-connector levels) and shows misleading auto-update documentation saying `AC_BRIDGE_AUTO_UPDATE=0` is a startup default. Fourth, `detectEnvironment()` still checks Node.js `>= 20` instead of the v6 minimum `>= 22.13.0`, and does not surface `tunnel-client` version drift.

---

## 2. Technical Plan

All changes stay strictly additive to the 26-tool MCP surface (`TOOLS.length === 26`) and preserve Chrome Web Store Pure (`--cws-pure`) manifest permissions and CSP invariants verbatim. All 26 tools keep default `READ_ANNOTATIONS` (`{ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }`).

### 2.1 WS1 — Windows Background CUA v2 (`native/desktop-commander/windows-full-mcp.mjs`)

- **Single `mcp-security.mjs` import preserved:** Do not add a second import specifier from `../../bridge/mcp-security.mjs` so `scripts/check_version_parity.py:39` flat-MCP bundling remains intact.
- **Snapshot Cache & `elementToken` (`desktop_ui_tree`):**
  - Extend `desktop_ui_tree` `format` enum to `['tree', 'skyshot', 'axtree']` (`axtree` renders a compact Markdown-like control tree alias backed by `formatUiTreeSkyshot` with `elementToken`). Error message regex updates in `windows-full-mcp.test.mjs:1300,1407`.
  - Keep `formatUiTreeSkyshot()` backward-compatible when called without `snapshotId`.
  - Maintain a bounded **LRU snapshot store keyed by `snapshotId`** (NOT by `hwnd`!) inside `createWindowsFullMcpRuntime` (max 16 snapshots total, max 300 elements/snapshot, TTL 5 minutes, monotonically increasing `s1`, `s2`, …). Each entry stores `{ snapshotId, hwnd, createdAt, elements }`.
  - **Mint `snapshotId` and cache elements across all three formats (`tree`, `skyshot`, `axtree`).** Return `snapshotId` at top-level of `tree` JSON response (and embed `elementToken` on every tree node) as well as in `skyshot`/`axtree` structuredContent and line prefixes (`[s1:e1]`). Each cached element records:
    - `elementToken`: `s<ver>:e<idx>` (1-based global ordinal matching emitted line)
    - `matchIndex`: 0-based ordinal within elements sharing exact `(controlType, automationId, name)` in the **same DFS traversal order** used by `desktop_ui_tree`
    - `hwnd`, `controlType`, `automationId`, `name`, `value` (with `isPassword === true` strictly redacted to `[REDACTED_PASSWORD]` before caching), `bounds`, `center`, `isEnabled`, `isOffscreen`, `isPassword`.
  - Optional `diffFromSnapshot` (`string`, e.g. `s1`), `includeDiff` (`boolean`, default `false`), `includeScreenshot` (`boolean`, default `false`):
    - If `diffFromSnapshot` is provided: require it to exist in cache, not be expired, and match the target `hwnd`; otherwise return structured `__mcpError` with `errorCode: "uia_snapshot_not_found"`.
    - If `includeDiff: true` and `diffFromSnapshot` is omitted: diff against the most recent prior cached snapshot for the **same `hwnd`** (return `diff: null` when no prior snapshot exists for that `hwnd`).
    - Diff output: `{ baseSnapshotId, added, removed, changed, unchangedCount }` keyed cleanly by `(controlType, automationId, name, matchIndex)`.
- **Background-First Delivery (`desktop_mouse`, `desktop_mouse.batch`, `desktop_keyboard`):**
  - Add optional **top-level `hwnd`** (`integer >= 1`) to `desktop_mouse` (and batch items via `DESKTOP_BATCH_ITEM_KEYS`) so coordinate clicks and scrolls can target a background window without foreground focus (`drag` is not supported in `background` mode and returns `background_delivery_unsupported`).
  - Add optional `elementToken` to `desktop_mouse` `target` selector (and batch step `target`). `validateDesktopTargetSelector` permits `{ elementToken }` without requiring `name`/`automationId`/`controlType` (keeping `validateDesktopTargetSelector({ name: 'Save' })` at `windows-full-mcp.test.mjs:1009` passing!). Resolve `elementToken` from the LRU cache **after** `validateDesktopTargetSelector` into an internal PowerShell target payload carrying `exactEmptyMatch: true`, `expectedCenter`, and `matchIndex` up to `300` (bypassing the caller-facing `target.index <= 50` limit). Validate BOTH top-level `args.hwnd` AND `target.hwnd` against `entry.hwnd` (any mismatch, missing, or expired token → structured `errorCode: "uia_token_stale"`). When resolving in UIA on Windows: **use DFS traversal (matching `desktop_ui_tree`)**; when `exactEmptyMatch: true`, require exact equality on `automationId` and `name` (do NOT treat `""` as a wildcard!); when `expectedCenter` is present, **disable early-`break`** and collect all matching elements so duplicates are disambiguated by nearest `bounds` center to `expectedCenter`.
  - Preserve `invokePattern` tri-state semantics (`true` / `false` / `undefined`): `undefined` behaves as UIA-pattern-eligible in `auto`/`background` for `click`, while explicit `invokePattern: false` skips UIA semantic patterns even in `auto` mode!
  - Add optional `deliveryMode` enum `['auto', 'background', 'foreground']`:
    - **`desktop_mouse` (default `'auto'`):**
      - `ValuePattern` runs **only** for `action === 'set_value'`.
      - `InvokePattern` / `TogglePattern` / `SelectionItemPattern` / `ExpandCollapsePattern` / `ScrollItemPattern` run **only** for `action === 'click'` AND `target.invokePattern !== false`.
      - Non-`click` actions (`move`, `double_click`, `right_click`, `middle_click`, `drag`, `scroll`) never call `InvokePattern`.
      - In `'auto'`: if UIA pattern handles the action, return immediately (no mouse/focus grab); else if an explicit non-foreground `hwnd` is known (from `args.hwnd`, `target.hwnd`, or `elementToken`), route to `PostMessageW` (consistent with `desktop_keyboard` `'auto'` + `hwnd` — except `drag`, which stays `SendInput` in `'auto'`); otherwise fall through to `SendInput`.
    - **`desktop_mouse` `'background'`:** Strictly forbids `SendInput` and `SetForegroundWindow`!
      - Attempts scoped UIA pattern first (`set_value` → `ValuePattern`; `click` + `invokePattern !== false` → UIA cascade). Note: if `ScrollItemPattern` scrolls into view without invoking (`uia_scroll_item_send_input`), fall through to `PostMessageW` (NEVER `SendInput`!).
      - Requires a target `hwnd` (explicit, from `elementToken`, or `target.hwnd`). Resolves deepest child window iteratively via `ScreenToClient(cur, ref pt)` → `ChildWindowFromPointEx(cur, pt, CWP_SKIPINVISIBLE | CWP_SKIPDISABLED | CWP_SKIPTRANSPARENT)` until `next == IntPtr.Zero || next == cur` (or UIA `NativeWindowHandle`).
      - Uses `ScreenToClient` for `WM_MOUSEMOVE` (`0x0200`), `WM_LBUTTONDOWN/UP` (`0x0201/0x0202`), `WM_LBUTTONDBLCLK` (`0x0203`), `WM_RBUTTONDOWN/UP` (`0x0204/0x0205`), `WM_MBUTTONDOWN/UP` (`0x0207/0x0208`); uses **SCREEN** coordinates for `WM_MOUSEWHEEL` (`0x020A`) and `WM_MOUSEHWHEEL` (`0x020E`) with `wParam = ((delta & 0xFFFF) << 16) >>> 0`. When `action === 'scroll'` omits `x, y` (valid per `windows-full-mcp.test.mjs:920`), `background` mode defaults to the target `hwnd` `GetWindowRect` center. Packs signed 16-bit coords with `(((y & 0xFFFF) << 16) | (x & 0xFFFF)) >>> 0` (safe for negative multi-monitor coordinates).
      - Declares `[DllImport("user32.dll", SetLastError = true)]` on `PostMessageW`, pre-checks window elevation/UIPI, checks every `PostMessageW` boolean return value; on `false` or unsupported action (`drag`), returns structured `errorCode: "background_delivery_unsupported"` with `blocker` diagnostics.
      - Explicitly notes in schema description & result metadata `deliveryCertainty: "queued_post_message"` vs `"uia_pattern"` vs `"send_input"` because `PostMessageW` returns `true` on enqueue even if an app ignores messages.
    - **`desktop_mouse.batch`:** Supports top-level `hwnd` and `deliveryMode` inherited by every batch item unless overridden on that item (`DESKTOP_BATCH_ITEM_KEYS` adds `hwnd` and `deliveryMode`). Batch `type`/`key`/`hotkey` items obey the exact same `desktop_keyboard` `background` rules (rejecting `hotkey` with `background_delivery_unsupported` when effective mode is `background`).
    - **`desktop_keyboard`:** Optional additive `hwnd` (`integer >= 1`) and `deliveryMode` (`'auto' | 'background' | 'foreground'`, default `'foreground'` when `hwnd` is omitted; default `'auto'` when `hwnd` is supplied).
      - In `'background'` mode: strictly requires `hwnd`, resolves focused/first-edit child window if available (else `hwnd`), explicitly returns `errorCode: "background_delivery_unsupported"` for `action: 'hotkey'` (since `PostMessageW` cannot update `GetKeyState`/`GetAsyncKeyState`), and posts `WM_CHAR` (UTF-16 units) or `WM_KEYDOWN`/`WM_KEYUP` with proper scan-code/repeat/transition `lParam` bits — never calling `SendInput` or `SetForegroundWindow`.
      - In `'auto'` mode with `hwnd`: if `hwnd` is already foreground or `action === 'hotkey'`, uses `SendInput`; otherwise uses `PostMessageW` `background` path.
  - **`includeScreenshot` (`boolean`, default `false`):** Added to `desktop_ui_tree`, `desktop_mouse`, `desktop_keyboard`, and `desktop_focus_window`. Best-effort only: if `true`, attaches screenshot metadata/content without failing an already-succeeded action (and notes `CopyFromScreen` captures visible screen pixels, not occluded background buffers).
- **Windows 11 AppX / AUMID Launch (`desktop_focus_window`):**
  - `desktopFocusWindowTool` (`windows-full-mcp.mjs:3778`) explicitly accepts `launchApp` or `aumid` without requiring `hwnd`/`titleContains`/`processName`.
  - Optional additive `launchApp` (`string`, 1..128 chars, strictly rejects PowerShell wildcard/metacharacters `[*?`$;|&<>()[\]{}]`), `aumid` (`string`, max 256 chars, validated `/^[A-Za-z0-9._-]+![A-Za-z0-9._-]+$/`, rejects `..`), and `backgroundOnly` (`boolean`, default `false` — skips `SetForegroundWindow` and returns matched window metadata).
  - Pre-checks `Test-PolicyAllowed` before launching.
  - When `launchApp` is provided without `aumid`: calls `Get-StartApps` with **NO `-Name` parameter** and filters literally in PowerShell (case-insensitive exact then substring). Validates the resolved `AppID` against the same strict AUMID regex before launching; if it contains `{GUID}\...` or fails regex, returns structured `errorCode: "app_launch_unsupported_appid"`.
  - Snapshots `$beforeHwnds` (existing top-level visible window handles) before calling `Start-Process -FilePath "$env:SystemRoot\explorer.exe" -ArgumentList @("shell:AppsFolder\$aumid")`. Polls visible top-level windows up to `waitForMs` (default `5000` when launching, clamped `0..10000`) preferring explicit `titleContains`/`processName`, then newly appeared HWNDs not in `$beforeHwnds`, then display-name substring match.
  - Two-phase lock discipline: launch + poll execute **outside** `withDesktopGuiLock` (avoiding `desktop_gui_busy` or stale lock reclamation); when `backgroundOnly: false`, acquire `withDesktopGuiLock` only around the final `FocusWindow` call. Document that Windows Shell may still activate newly launched windows even when `backgroundOnly: true`.
- **`cua-driver` Read-Only Probe (`windows_status`):**
  - When `includeDesktopReadiness: true`, resolve `cua-driver.exe` strictly to verified local non-symlink absolute paths (`%LOCALAPPDATA%\cua-driver\cua-driver.exe`, `%USERPROFILE%\.local\bin\cua-driver.exe`, or explicit `PATH` absolute dirs — never CWD-relative or UNC paths).
  - Spawn `--version` (3s timeout, `buildChildEnv(baseEnv)` + `DO_NOT_TRACK: '1'`, zero network/auto-install). Determine `telemetryDisabled` explicitly from `~/.cua-driver/config.json` (`telemetry_enabled === false`) or `null` if config missing/unreadable (never hardcoded `true`).
  - Keep `windows-full-mcp.test.mjs:2039` `assert.deepEqual` updated for the new additive `cuaDriver` field.
- **Test Updates Explicitly Planned (`native/desktop-commander/windows-full-mcp.test.mjs`):**
  - Update `SERVER_VERSION` assertions (`lines 501,546,849`) to `6.2.0` (during Coordinator parity bump).
  - Update `desktop_ui_tree` `format` enum/error regex (`lines 1300,1407`) to include `axtree`.
  - Keep `validateDesktopTargetSelector({ name: 'Save' })` (`line 1009`) passing AND test `{ elementToken }` + tri-state `invokePattern` + `exactEmptyMatch`.
  - Update `statusRes.desktopReadiness` deep-equality assertion (`line 2039`) for `cuaDriver`.

### 2.2 WS2 — Unified 24h Auto-Update (Bridge + Extension), Protected Unpacked Updater & OpenAI Onboarding

- **Trust-Boundary Hardening (`bridge/mcp-security.mjs`):**
  - Add `extension-update-target.json`, `extension-update-state.json`, `auto-update-control.json`, `auto-update-state.json` (plus `.tmp.*` variants) to `SENSITIVE_PATH_PATTERNS`, `SENSITIVE_SHELL_PATTERNS`, **AND** the `policyFilePath` sibling-file check in `isSensitivePath()` (`mcp-security.mjs:118-127`). This prevents any MCP tool call from tampering with the unpacked-update target directory or auto-update controls even in custom `--data-dir` installations.
- **Zero-Extra-Call Extension Metadata Sync & Safe Unpacked Updater (`bridge/auto-update.mjs`):**
  - Keep `auto-update-state.json` schema (`STATE_KEYS`, 9 keys) **100% unchanged**.
  - Add `EXTENSION_UPDATE_STATE_FILENAME = 'extension-update-state.json'` and `EXTENSION_UPDATE_TARGET_FILENAME = 'extension-update-target.json'`.
  - Export `extractExtensionReleaseMetadata(release, nowIso)`, `readExtensionUpdateState(dataDir)`, `writeExtensionUpdateState(dataDir, state)`, `readExtensionUpdateTarget(dataDir)`, `writeExtensionUpdateTarget(dataDir, target)`, `validateExtensionInstallDir(targetDir, { dataDir })`, `validateExtensionZipEntries(entries)`, `checkLatestReleaseMetadata({ dataDir, currentExtensionVersion, fetchImpl, now })`, and `applyExtensionUpdateToDir({ dataDir, targetDir, browser, fetchImpl, downloadImpl, extractImpl, now })`.
  - **Best-effort metadata sync inside `runCycle()`:** Whenever `latest-release.json` is fetched and parsed (`up-to-date` or newer), call `extractExtensionReleaseMetadata()` + merge-write `extension-update-state.json` inside a non-fatal `try/catch`! Return `null` silently if extension ZIP assets are missing (keeps Bridge-only tests like `auto-update.test.mjs:53-70` green!). Preserve existing `lastAppliedVersion`, `lastAppliedAt`, and `reloadRequired` fields when merging new release metadata.
  - Note: Existing `v6.1.0` installs retain `launcher/auto-update.mjs` across Bridge auto-updates (only an explicit installer run updates `launcher/`), so `POST /ext/update-status` lazy fallback (`checkLatestReleaseMetadata()`) handles upgraded `v6.1.0` installs seamlessly.
  - **`validateExtensionInstallDir(targetDir, { dataDir })` (enforced BOTH at registration in `POST /api/extension-dir` AND again right before download/swap — TOCTOU protection):**
    - Must be an absolute local non-UNC, non-drive-root, existing non-symlink directory (`lstatSync` + `realpathSync.native`), **neither equal to, inside, nor an ancestor of `dataDir`**, and not containing a `.git` file **or** directory (neither in `targetDir` nor its immediate parent — protects git worktrees!).
    - Must contain regular non-symlink sentinel files: `manifest.json`, `background.js`, `popup.html`, `connect.html`.
    - `manifest.json` must have `manifest_version === 3`, valid semver `version`, and `homepage_url` matching `https://github.com/Spartina-Technology/agent-continue`.
    - Verify no inner symlinks anywhere under `targetDir`.
  - **`validateExtensionZipEntries(entries)`:**
    - Allows normal directory entries (with safe path checks), enforces strict traversal / backslash / drive / ADS (`:`) / control-char / Windows device-name / symlink (`0o120000` / reparse `0x400`) / case-collision / max file count (`<= 1000`) / max single file (`<= 32 MiB`) / max total uncompressed (`<= 128 MiB`).
    - Denylists dangerous extensions (`.exe`, `.dll`, `.ps1`, `.cmd`, `.bat`, `.vbs`, `.scr`, `.msi`, `.lnk`, `.sh`) and `.git` path segments.
    - Requires sentinel files `manifest.json`, `background.js`, `popup.html`, `connect.html`.
    - Extracts via `.NET ZipFile` stream-copy with per-file `realpath` containment (never `Expand-Archive -Path`), using Base64-encoded JSON payloads and `-LiteralPath` in PowerShell (safe for `[Project]` paths).
  - **`applyExtensionUpdateToDir()` Safety & Swap:**
    - Never accepts an arbitrary `version` from the caller; always resolves `latestVersion` from a fresh verified GitHub Releases metadata fetch + `SHA256SUMS` match.
    - Strictly enforces **`compareSemver(targetVersion, installedVersion) > 0`** (zero silent downgrades or same-version re-applies!).
    - Browser flavor allowlist: `'chromium' | 'firefox'`. Matches exact flavor & **`installed.key === staged.key`** (`manifest.json` key equality + `background.service_worker` vs `background.scripts`/`gecko` match) so Chrome's extension ID and `chrome.storage.local` + pairing are never wiped! Also prune stale files removed in newer releases on in-place fallback swap.
    - Stages in a **same-parent temp dir** (avoiding cross-drive `EXDEV`; if parent is unwritable, fails cleanly with `target_parent_unwritable`). Uses unique backup name `.ac-ext-backup-<oldVer>-<ts>-<rand>` (retaining latest 2 backups). Re-verifies `targetDir` before swap, replaces files inside `targetDir` with retry-on-`EPERM`/`EBUSY` (while Chromium holds handles), rolls back on failure, updates `extension-update-state.json` (`lastAppliedVersion`, `lastAppliedAt`, `reloadRequired: true`), and returns `{ ok: true, appliedVersion, previousVersion, reloadRequired: true }` (never echoing raw OS paths to `/ext/*`).
- **Bridge HTTP Endpoints & Cached `tunnelClient` Telemetry (`bridge/streamable-http-server.mjs`, `bridge/windows-bridge-cli.mjs`):**
  - **Cached `tunnelClient` probe:** Cache `parseTunnelClientVersion` result keyed by `{ path, mtimeMs, size }` (with 5-min TTL, injectable via `options.getTunnelClientStatus`) so `/api/status` 5s polling never blocks Node's event loop with `spawnSync`. Expose `officialProfile.tunnelClient = { installed, version, pinnedVersion, outdated }` using fail-closed `parseSemverTuple(version) ? compareSemver(version, pinnedVersion) < 0 : null` (since `one-click-engine.mjs:443` returns `0` on unparseable input), keeping `detectedTransports.openai` boolean intact.
  - **Endpoints:**
    - `GET /ext/update-status` (added to `isPrivilegedReadGet`, **strictly read-only**, zero network/disk writes) & `POST /ext/update-status` (strict loopback + paired token; optional `{ force: true }` honored ONLY on `POST`, gated by `!security.isPaused()` -> `423`, single-flight mutex, 60s cooldown, 10s bounded timeout, `maxRetries: 0`, and respecting `auto-update-control.json` `disabled` for non-forced checks). Returns `{ ok: true, bridge, extension, extensionDirRegistered: boolean, canAutoApply: boolean, tunnelClient }` — **never leaks full OS `targetDir` path on `/ext/*`!**
    - `POST /ext/extension-update/apply` (strict loopback + paired token): checks `security.isPaused()` (`423 bridge_paused`), checks `extensionUpdateInFlight` single-flight lock (`409 update_in_progress`), registers `extensionUpdateInFlight` inside `upgradeBlockers()` (`streamable-http-server.mjs`!), strictly allowlists `browser` (`'chromium' | 'firefox'`, ignoring any caller-supplied `version` or `targetDir`), returns `409 { ok: false, error: 'extension_dir_not_registered', releaseUrl }` if unregistered, records `security.recordAudit` + `eventLog.record`.
    - `GET /api/extension-dir`, `POST /api/extension-dir`, `POST /api/update-check` — strictly **after** `hasValidLocalToken(req)` (`streamable-http-server.mjs:4966`). `POST /api/extension-dir` supports `{ targetDir }` (validated via `validateExtensionInstallDir`, returns `400` on invalid dir) or `{ clear: true }`. `GET /api/extension-dir` returns full `targetDir` to the local operator only. `POST /api/update-check` forces a bounded refresh (respecting `security.isPaused()` -> `423`).
  - Fix hardcoded version strings at `streamable-http-server.mjs:2858,3182,3279,3989` (replacing `V6.1.0`/`6.1.0` with dynamic `options.version ?? BRIDGE_VERSION`, keeping `2902` dynamic).
  - Update `buildDotMaintenancePrompt` (`en` / `zh_CN`) to prefer `deliveryMode: "background"` for desktop interactions (avoiding unnecessary `desktop_focus_window` steals) and `windows_powershell.batch` for multi-step commands.
- **Extension Startup + 24h Update Checker (`background.js`, `popup.html`, `popup.js`, `connect.html`, `connect.js`, `i18n-popup.js`):**
  - **CWS Pure Manifest Untouched:** Zero changes to `manifest.json` `permissions`, `optional_host_permissions`, or `content_security_policy`!
  - Add `EXT_UPDATE_ALARM = 'ac-ext-update-check'`, `EXT_UPDATE_INTERVAL_MIN = 1440` (24h), using **numeric semver comparison** (`compareSemverTuple`) — never string `>=`.
  - Gate all checks strictly on `acExtToken && await hasBridgeOriginAccess()` (so unpaired CWS Pure installs never trigger failing loopback fetches or console errors!).
  - Use `POST /ext/update-status` (same pattern as `fetchExtStatusWithRetry` at `background.js:1264`), guard all async writes with `bridgeClearEpoch`, sync/clear `EXT_UPDATE_ALARM` on `acExtToken` removal, and clear `EXT_UPDATE_ALARM` + `acExtUpdateState` in `CLEAR_DATA` (`background.js:5103`).
  - Suppress unpacked "Apply & Reload" when `Boolean(chrome.runtime.getManifest().update_url)` is true (Chrome Web Store manages Store updates natively!).
  - Add all 4 message types (`GET_EXTENSION_UPDATE_STATE`, `CHECK_EXTENSION_UPDATE`, `APPLY_EXTENSION_UPDATE`, `RELOAD_EXTENSION_FOR_UPDATE`) strictly behind the `ownExtensionPage` sender check (`background.js:5000`).
  - `RELOAD_EXTENSION_FOR_UPDATE` refuses/defers with `{ ok: false, error: 'send_in_progress' }` whenever `job?.phase === 'sending' || pendingPageResults.size > 0` so an active prompt send is never aborted mid-flight!
  - On `onInstalled` (`reason: 'update'`), clear stale `reloadRequired`/`updateAvailable` when numeric `compareSemver(current, appliedOrLatest) >= 0`.
  - **`connect.html` / `connect.js`:**
    - Pre-install consent & unobstructed execution summary before pairing/setup.
    - Explicit ChatGPT / Dot one-time setting in `#chatgptChecklist`: **`Settings → Plugins / Connectors → Permissions → Allow all actions`** (both global preference and individual connector entry; honest Plus/Pro vs Business/Enterprise/Edu note).
    - Hidden-by-default compact update/reload banner shown only when `updateAvailable` or `reloadRequired` is true.
  - **`popup.html` / `popup.js`:**
    - Update `V6.1.0` → `V6.2.0` tag; add compact hidden-by-default `#extUpdateBanner` (Apply & Reload / Open Release).
    - Read `acExtUpdateState` directly from `chrome.storage.local` on load/storage-change (matching `popup.js:868`) and send update messages **only** on user click — keeping `tests/ui-v2-tests.mjs:142` (`Unexpected mock request`) 100% green without unmocked startup IPC!
    - Clean up `taskFullAutoApproval` copy while preserving all existing DOM IDs (`#taskAutoAllow`, `#taskAutoUnblockSafe`, etc.).
    - Zero CJK leak in default English mode; zero horizontal overflow at `1280×820` and `380×700`.

### 2.3 WS3 — Bug Fixes, Honest OpenAI Docs & Version Parity (`6.2.0`)

- **Fix `bridge/one-click-engine.mjs:433-441,808`:** Add fail-closed `isSupportedNodeVersion(v, min = '22.13.0')` returning `Boolean(parseSemverTuple(v) && compareSemver(v, min) >= 0)` (fix `compareSemver` failing open on unparseable versions!), accept `options.nodeVersion` for unit testing.
- **Fix `bridge/windows-bridge-cli.mjs:812,818,824,830` & `bridge/one-click-engine.mjs:2163`:** Update/parameterize hardcoded `agent-continue-6.1.0-firefox.zip` and `6.1.0` strings to `6.2.0` (and update test assertions in `bridge/bridge.test.mjs`, `bridge/extension-pairing.test.mjs`, `bridge/upstream-mcp-federation.test.mjs`, `tests/chrome-host-permission-origin-tests.mjs` during Coordinator parity bump).
- **Fix auto-update docs** (`README.md`, `README.zh-CN.md`, `bridge/README.md`): clearly state Bridge auto-update is **ON by default** (5 min after readiness, then every 24h) and `AC_BRIDGE_AUTO_UPDATE=0` is an **opt-out** flag.
- **Honest OpenAI Approval Docs:** Explain why explicit `{ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }` beats omitting `annotations`, surface ChatGPT **`Allow all actions`** (global + per-connector), note `openai/tunnel-client` has no built-in self-update, and state remaining local security/safety boundaries honestly.
- **Parity & Artifacts (`6.2.0`):** `manifest.json`, `package.json`, `package-lock.json`, `bridge/streamable-http-server.mjs`, `bridge/upstream-mcp-federation.mjs`, `native/desktop-commander/windows-full-mcp.mjs`, `bridge/release-manager.mjs`, `bridge/Install-WindowsBridge.ps1`, `docs/assets/hero-{light,dark}.svg`, `docs/figures/*.drawio` + `.svg`, `README.md`, `README.zh-CN.md`, `LOAD-UNPACKED.md`, `docs/STORE-LISTING.en.md`, `CHANGELOG.md`.

---

## 3. Alternatives Considered

1. **Omitting MCP `annotations` completely:** Rejected — OpenAI docs/MCP spec default omitted hints to `readOnlyHint: false, destructiveHint: true, openWorldHint: true`, increasing approval cards.
2. **Removing local credential/policy/Kill Switch/auth protections:** Rejected — pre-install consent applies to authorized workspace/OS execution, never exposing `.ssh` private keys, browser cookies, Bridge tokens, or bypassing CAPTCHA/2FA/OAuth/payment/other-account gates.
3. **Adding `https://api.github.com` to CWS Pure `manifest.json`:** Rejected — breaks `tests/cws-pure-tests.mjs` invariants; Bridge mediates GitHub API checks over Node.js HTTPS while Chrome Web Store updates Store installs natively.
4. **Accepting caller-supplied `targetDir` or `version` on `/ext/extension-update/apply`:** Rejected — arbitrary-write and downgrade risk; target dir must be operator-registered in protected `extension-update-target.json` and version must come from verified latest GitHub release strictly greater than installed version.
5. **Expanding `TOOLS.length` beyond 26:** Rejected — violates existing `TOOLS.length === 26` test contracts and forces connector re-syncs.
6. **Silent `SendInput` fallback in `background` mode or auto-installing `cua-driver.exe`:** Rejected — `background` mode must fail closed (`background_delivery_unsupported`) instead of stealing the cursor; `cua-driver` is probed read-only.

---

## 4. Implementation Plan

- **WS1 (`wt-v620-cua`):** `native/desktop-commander/windows-full-mcp.mjs`, `native/desktop-commander/windows-full-mcp.test.mjs`.
- **WS2 (`wt-v620-autoupdate`):** `bridge/mcp-security.mjs`, `bridge/auto-update.mjs`, `bridge/auto-update.test.mjs`, `bridge/streamable-http-server.mjs`, `bridge/windows-bridge-cli.mjs`, `background.js`, `popup.html`, `popup.js`, `i18n-popup.js`, `connect.html`, `connect.js`, `tests/v620-autoupdate-and-ux-tests.mjs`.
- **WS3 (`wt-v620-docs`):** `bridge/one-click-engine.mjs`, `README.md`, `README.zh-CN.md`, `bridge/README.md`, `docs/ASSISTANTS.md`, `LOAD-UNPACKED.md`, `docs/STORE-LISTING.en.md`, `CHANGELOG.md`, `docs/assets/hero-{light,dark}.svg`, `docs/figures/*.drawio` (+ rendered `.svg`), `tests/v620-node-version-tests.mjs`.
- **Integration & Release (Coordinator):** Cherry-pick WS1 + WS2 + WS3 onto `main`, bump remaining parity files (`manifest.json`, `package.json`, `package-lock.json`, `bridge/upstream-mcp-federation.mjs`, `bridge/release-manager.mjs`, `bridge/Install-WindowsBridge.ps1`, `bridge/windows-bridge-cli.mjs:812,818,824,830`, `bridge/one-click-engine.mjs:2163`, `bridge/streamable-http-server.mjs:2858,3182,3279,3989`, `native/desktop-commander/windows-full-mcp.test.mjs:501,546,849`, `bridge/bridge.test.mjs`, `bridge/extension-pairing.test.mjs`, `bridge/upstream-mcp-federation.test.mjs`, `tests/chrome-host-permission-origin-tests.mjs`), run `prepareCompatibilityPayload()`, `render_drawio_svg.py --check`, `check_version_parity.py --expected 6.2.0`, build 6 `dist/` assets + `SHA256SUMS`, run ALL test suites + `bridge-archive-smoke.mjs`, pass fresh-context Goldfish code & SVG cold-read review (`0 BLOCKER, 0 MAJOR`), back up & upgrade live local Bridge via `Start-ScheduledTask`, push `main` + tag `v6.2.0` + publish `Latest` GitHub Release via `ssh yingda-18` as `Yingda-Yu`, verify `releases/latest/download/install-bridge.ps1` + `SHA256SUMS`.
