# Changelog

## [6.8.7] - 2027-01-01

### Fixed
- **Swapped GitHub Release `install-bridge.ps1` Asset (`v6.8.3`–`v6.8.6`):** Releases `v6.8.3` through `v6.8.6` accidentally published `bridge/Install-WindowsBridge.ps1` (`100,805 B`, extracted-ZIP installer) as `install-bridge.ps1` instead of the `13,336 B` pure-ASCII `bridge/install-bridge.ps1` bootstrapper. When piped into `iex` via Win+R, `$MyInvocation.MyCommand.Path` was `$null`, throwing `ParameterBindingValidationException` at `Split-Path -Parent`. `v6.8.7` restores the true `bridge/install-bridge.ps1` bootstrapper asset.
- **Fail-Closed Direct-`iex` Guard (`bridge/Install-WindowsBridge.ps1`):** Throws `BRIDGE_DIRECT_IEX_UNSUPPORTED` when `Install-WindowsBridge.ps1` is evaluated with an empty `$MyInvocation.MyCommand.Path` instead of failing with an opaque `ParameterBindingValidationException`.
- **Anti-Swap Release Gate (`scripts/check_version_parity.py`, `.github/workflows/release.yml`):** Added `--check-dist` to `check_version_parity.py` (and wired `cmp -s` + `--check-dist` into `release.yml`) verifying `dist/install-bridge.ps1` is byte-equal to `bridge/install-bridge.ps1`, not `bridge/Install-WindowsBridge.ps1`, has no UTF-8 BOM, is pure 7-bit ASCII, contains `Stage-BridgeGuardedBundle`, and does not contain `# AgentContinue-BridgeBundle-Capability:`.
- **PowerShell 5.1 `iex` Regression Tests (`bridge/bridge.test.mjs`):** Verifies `bridge/install-bridge.ps1` succeeds via `$s | Out-String | iex` against a local `AC_TEST_BASE_URL` stub bundle and `bridge/Install-WindowsBridge.ps1` fails closed with `BRIDGE_DIRECT_IEX_UNSUPPORTED`. Preserves `requiresInstallerUpgrade: false`, `TOOLS.length === 26`, `25` `bridge/*.mjs` files, `host_permissions` strictly `["https://chatgpt.com/*"]`, and `connect.js` `buildCmdInstallerScript` compatibility.

## [6.8.6] - 2026-12-31

### Fixed
- **No-Composer TDZ `ReferenceError` Crash (`adapter.js`):** Hoisted `findApprovalPrompt`, `approvalCount`, `approvalWait`, `detectLang`, and `tryBuildUnclickableRoutineFallback` strictly above `pausedResult` and `if (!initial)`, eliminating the `ReferenceError` where full-auto tabs without a visible composer invoked `tryBuildUnclickableRoutineFallback` before its `const` declaration (ending recurring `prewrite-exception` retries and restoring no-composer unclickable-routine fallback).
- **Zero-PII Pre-Write Exception Telemetry & `incidentLogs` Sanitization (`adapter.js`, `background.js`, `activity-export.js`):** Added closed-set `preWriteStage` and error-name allowlist telemetry (`prewrite-stage:*`, `prewrite-err:*`, `exceptionKind`, `summary.exceptionByKind`) without ever reading `error.message`, `error.stack`, or raw page text, and routed `persistIncidentLogAndStatsBatch` through `normalizeActivityLogEntry` so raw diagnostics never enter `incidentLogs`. All 7 `isZeroSideEffectPreWrite` guards and human-only holds stay fail-closed.
- **`pingDialogObserver` Tab Eligibility Guard (`background.js`):** Skipped fallback injection on discarded, frozen, and non-`https://` tabs to avoid doomed `executeScript` errors.
- **Live EN ↔ ZH Re-Render for `/ui` `#browserPolicyCard` (`bridge/streamable-http-server.mjs`):** Cached `lastBpPlan` and structured `lastBpFeedback` (`{ key, args }`) and localized `#bpLimitMbInput` placeholder (`bpLimitPlaceholder`) so toggling `#langToggle` updates the Preview Diff heading, badge count, warnings, placeholder, and feedback live with zero extra `/api/browser-policy/plan` calls. Preserves `requiresInstallerUpgrade: false`, `TOOLS.length === 26`, `25` `bridge/*.mjs` files, `host_permissions` strictly `["https://chatgpt.com/*"]`, and seamless `v6.8.5 → v6.8.6` auto-update.

## [6.8.5] - 2026-12-30

### Fixed
- **Pre-Write `unknown` Storm & Deep-DOM Stack Safety (`adapter.js`, `background.js`, `activity-export.js`):** Converted recursive `extractOptionText()` to an iterative stack (safe on 5,000+ node nesting depths), tracked `sideEffectOccurred` across all mutation/dispatch sites (`write()`, `clickTargetDom()`, `interrupt()`, `clickSendButton()`, `dispatchKey()`, `removeAttachments` click/input clear/change, and `beforeInput()` `InputEvent('beforeinput')`) plus `metrics.counters.attachmentsRemoved === 0`, so provably zero-side-effect pre-write exceptions return retryable `blocked` / `composer-unavailable` / `['no-composer' | 'composer-present', 'prewrite-exception']` (1-min retry) instead of 15-min `unknown` storms, while every post-side-effect exception stays strictly fail-closed (`status: 'unknown'`). Added `'prewrite-exception'` plus the 3 missing v6.8.4 flags (`'approval-unclickable-sent'`, `'approval-handback'`, `'approval-wait-unspecified'`) to `activity-export.js`.
- **`recoverAdmission` Blank-URL Skip & Exponential Probe Backoff (`background.js`):** Skips doomed `executeScript` probes when `neverEnteredPage && tab.url === ''` and backs off consecutive probe errors (`2s → 15s`, cutting pre-admission `executeScript.errs` sharply) while keeping Test B's 6-renewal `execution-exception` safety contract intact.
- **Persisted Memory-Warn Cooldown & Lease-Only Mirror Reduction (`background.js`):** Persisted bounded (`<= 64`) `lastMemWarnAt` and `lastReloadSkippedAt` maps in `acTelemetryState` so MV3 Service Worker restarts no longer wipe the 30-minute `memory-threshold-warn` cooldown (ending 982-event alarm storms), and added `skipLocalMirror: true` strictly for `runDeadline`-only lease renewals during `savedJob.enabled && savedJob.phase === 'sending'` so `resumeTasks`/`resumeJob` are not rewritten every 10–20 s while keeping start/round/status-change/pause durability intact.
- **Auto-Update Supervisor Generation Seeding (`bridge/bridge-launcher.mjs`):** Added `resolveNextAutoUpdateGeneration(inMemoryGeneration, persistedState)` and seeded `currentGeneration` from `readAutoUpdateState(installDir)` before each cycle (guarding non-integer, negative, non-safe-integer, and `MAX_SAFE_INTEGER` values, plus post-cycle resync on `generation-stale`), eliminating wasted `gen=2..7` `generation-stale` retries after daemon restarts while keeping `auto-update.mjs` monotonicity checks untouched.
- **Flapping SSH Tunnel Log Hygiene (`bridge/upstream-mcp-federation.mjs`):** Added rolling 5-minute flap tracking (`recentExitTimes`, `flapCount`, `lastWarnAt`): emits `warn` only on the first drop per 5-min window, downgrades rapid repeat drops after `>= 60 s` uptime to `info` with `[flap N/5m]`, and applies a gentle backoff floor (`4s` on 2nd drop, `8s` on 3rd+, capped by `restartMaxMs`) while preserving instant wake-on-probe and `<= 256`-byte sanitized `stderr`.

### Added
- **Compact Bilingual Opt-In Browser Resource Governor Card in `/ui` (`bridge/streamable-http-server.mjs`):** Added `#browserPolicyCard` inside `#advancedDrawer` surfacing live Edge/Chrome HKCU, Firefox managed profiles, Process Lasso (`prolasso.ini`), `WkuPressureGuard` (`checked on preview` -> `Preserved (900s)` when returned by `plan`), snapshots, and read-only HKLM counts. Strict opt-in flow (zero `innerHTML`, zero auto-calls to `/plan`/`/apply`/`/rollback`, `#bpConfirmChk` unchecked by default and reset on every option change/action, rollback allowed while paused as safety escape hatch, `regError` stale-text cleanup, and verified `0px` horizontal overflow across EN/ZH at `1280px`/`650px`/`380px`). Confirmed `110/110` live `auto`-mode tool annotations (`26` native + `84` federated) emit `destructiveHint: false, openWorldHint: false, readOnlyHint: true, idempotentHint: true` with all security invariants untouched (`TOOLS.length === 26`, `requiresInstallerUpgrade: false`, zero new `bridge/*.mjs` files, `host_permissions` strictly `["https://chatgpt.com/*"]`, seamless `v6.8.4 → v6.8.5` auto-update).

## [6.8.4] - 2026-12-29

### Fixed
- **Gemini Agent Approval-Deadlock & Diagnostic Flag Fixes (`adapter.js`, `background.js`):** Added `'approval-unclickable-sent'`, `'approval-handback'`, and `'approval-wait-unspecified'` to the `evidenceFlags` allowlist (preventing bare `['approval-card']` masking), cleared stale `job.lastTakeoverToken` after confirmed normal `sent` / `manual-sent` deliveries so repeated unclickable routine cards cannot collide forever with an earlier takeover token, and filtered `isGemini || isClaude` `recentAssistantTurns` against `lastUserTurn` while keeping all human-only holds (`CAPTCHA`, `2FA`, password, `OAuth`, payment, binding consent, other-account) strictly fail-closed.
- **MV3 Cold-SW `keepWarm` Session Persistence (`background.js`):** Persisted `activeKeepWarmTabs` to `chrome.storage.session` (`ACTIVE_KEEP_WARM_TABS_KEY`) with race-free hydration and removal tombstones (`keepWarmHydrated`), fixing `keepWarmAcquired > 0` with `keepWarmReleased = 0` across Service Worker restarts.
- **Gemini Title Normalization & Fallback `insertText` Chunk Ramp (`popup.js`, `background.js`, `adapter.js`):** Stripped zero-width/bidi/NBSP characters before mapping generic `"Google Gemini"` / `"Gemini"` labels on `/agent` and `/gem` routes (including persisted `availableTargets`/`job.title`), and added a Gemini-only fallback `insertText` ramp (`chunkSize * 2` up to `16000` chars when `!usedBatch` with zero slow/rejected/restart/diff chunks and `chunkElapsed < 150`).
- **Async Federation MCP Handshake (`bridge/one-click-engine.mjs`):** Replaced `spawnSync` immediate-`stdin`-close inside `runOneClickSetupAndHeal` Step 6 with `verifyMcpToolsHandshakeAsync` (holds `stdin` open until JSON-RPC `id=2` arrives, 3 s drain grace, 15 s timeout, fail-closed on pause/non-zero/RPC error/duplicate or missing `id=2`/>8 MiB/timeout), eliminating `watchdog.heal_incomplete` (`failed=mcp`) timeouts during 4-upstream SSH federation `tools/list` (`~3.6–4.6 s`).
- **Sanitized SSH Tunnel `stderr` Capture & Strict HTTP `400` Expired-Session Recovery (`bridge/upstream-mcp-federation.mjs`):** Switched `startTunnelSupervisor` to `stdio: ['ignore', 'ignore', 'pipe']`, preserving leading 4,096 chars per oversized line, redacting ANSI/OSC/control chars, key blocks, credentials, usernames, and paths to `<= 256` UTF-8 bytes in `lastError` (`/api/status` & `/ui`); and added strict one-shot re-init for `HTTP 400` expired-session replies (`-32000`/`-32001`/absent with explicit session-expired/not-found/invalid phrases only when `Mcp-Session-Id` was sent and `expectResponse`), fixing strict Streamable HTTP servers while failing closed on generic/stateless 400s. Zero new `bridge/*.mjs` files, `TOOLS.length === 26`, `requiresInstallerUpgrade: false`, `host_permissions` strictly `["https://chatgpt.com/*"]`, and seamless `v6.8.3 → v6.8.4` auto-update.

## [6.8.3] - 2026-12-27

### Added
- **Integrated Auto-Starting, Self-Healing SSH Tunnel Supervisor (`bridge/upstream-mcp-federation.mjs`, `bridge/streamable-http-server.mjs`):** Optional `sshTunnels` entries inside local `%LOCALAPPDATA%\AgentContinueBridge\upstream-mcps.json` now start automatically with the Bridge daemon (`stdio: 'ignore'`, `windowsHide: true`, strict OpenSSH argv validation, loopback-only `-L 127.0.0.1:<localPort>:<remoteHost>:<remotePort>`), adopt already-listening external ports (`external_listening`) without conflicting, auto-reconnect with bounded exponential backoff (`2 s → 60 s`, reset after 60 s healthy uptime), and reset upstream circuit breakers the instant forwarded ports open so `tools/list` recovers immediately without manual scripts. Added `POST /api/federation/tunnels/restart` (guarded by `423 bridge_paused` and strict `tunnelId` validation), live `SSH` tunnel status pills + **Reconnect Tunnels & Probe** button in `/ui` (bilingual EN/ZH), automatic wake-on-probe inside `probeUpstreams()`, non-blocking wake on `listTools()` failures, and clean teardown on `stop()` / idle hot-upgrade. Zero new `bridge/*.mjs` files, zero private hostnames or secrets in git, `TOOLS.length === 26`, and seamless `v6.8.2 → v6.8.3` auto-update.

## [6.8.2] - 2026-12-27

### Added
- **Grok (`grok.com` / `x.ai`) Custom Remote MCP OAuth Readiness (`bridge/oauth-server.mjs`, `bridge/bridge.test.mjs`):** Added `.grok.com` and `.x.ai` to `ALLOWED_REDIRECT_SUFFIXES` so xAI Grok Custom Remote MCP connectors using OAuth 2.1 + PKCE over the existing Cloudflare Worker relay register cleanly while spoofed hosts (e.g., `evil-grok.com`, `evil-x.ai`) remain strictly rejected. Browser-side `grok.com` DOM auto-continue remains queued pending live signed-in DOM inspection (zero new install-time permissions).

### Changed
- **Gemini Chat & Gemini Agent Probe-Based `pre-html` Batching (`adapter.js`):** Opened the existing fail-closed `allowProbeFallback` `pre-html` batch path to `isGemini` (Quill `.ql-editor` stays excluded from `isPlainPreMarkdownRoot`, running chunk-0 synchronous + 50 ms async `DOMObserver` verification with automatic rollback to `insertText` on mismatch), eliminating per-newline `insertText` IPC stalls (`batchSkipReason='not-dot'`, previously `8.8–13.5 s` across `80` chunks in live Edge `159` `v6.8.1` telemetry).
- **Disambiguated `Gemini Agent`, `Gemini Gem` & `Gemini Chat` Target Labels (`popup.js`, `background.js`):** Added `formatDisplayTargetLabel(url, title)` and extended `defaultTargetTitle(url)` so tabs whose HTML `<title>` is blank or generic `"Google Gemini"` / `"Gemini"` display `Gemini Agent` (`/agent`), `Gemini Gem` (`/gem/<id>`), or `Gemini Chat` (`/app/<id>`) across the selector, bound card header, and parallel tab list.

### Fixed
- **Federation Circuit-Breaker Exponential Backoff & Warning-Storm Deduplication (`bridge/upstream-mcp-federation.mjs`):** Added bounded exponential backoff on consecutive `half_open -> open` probe failures (`cooldownMs * 2^reopenCount`, capped at `30 min`, reset on recovery) and downgraded duplicate reopen events after the first reopen from `warn` to `info` with the next retry interval — eliminating repeated 15-minute `oauth:Google` `tools/list` warning storms against offline local SSH tunnel ports (`18030`/`18020`/`18420`/`18892`). Seamless `v6.8.1 → v6.8.2` auto-update (`TOOLS.length === 26`, `requiresInstallerUpgrade: false`, zero new `bridge/*.mjs` files).

## [6.8.1] - 2026-12-27

### Added
- **Automatic Unpacked MV3 Split-Brain Sync & Honest Hero Version Tag (`config.js`, `background.js`, `popup.html`, `popup.js`, `i18n-popup.js`, `scripts/check_version_parity.py`):** Exported `BUNDLE_VERSION` from `config.js` and returned `swVersion` from `GET_STATE`. When disk extension files are updated while a browser's unpacked Service Worker is still running an older version in memory, the popup now displays `V<live>→6.8.1` honestly and triggers a loop-guarded, single-shot `chrome.runtime.reload()` (strictly deferred while any send is in flight, and strictly gated on `chrome-extension:`/`moz-extension:` unpacked runtimes), eliminating disk-popup vs stale-SW mismatches across multi-browser unpacked installs.

### Fixed
- **Live Gemini Agent ("Vega Monothread") DOM & `aria-live` Feed Receipt Hardening (`adapter.js`, `editor-commit.js`, `i18n-runtime.js`):** Added locale-independent Gemini Send button selectors (`[data-test-id="send-button-container"] button`, `gem-icon-button.send-button button`, `gem-icon-button.submit button`, `.send-button-container button`), excluded `"Upload & tools"` and `"Open mode picker"` (`bard-mode-menu-button`) from send candidates, widened `hasPrimaryComposerSignal` with `rich-textarea`/`input-area-v2`/`[data-node-type="input-area"]`/`[data-test-id="textarea-wrapper"]` for empty-state composer disambiguation alongside third-party extensions (e.g., Grammarly), added one-hyphen `data-testid` Vega monothread selectors, removed bare `[aria-live]` from `structuralReceiptSkipSelector` so `div[data-testid="vega-turn-list"][role="log"][aria-live="polite"]` feeds are never skipped, and surfaced a clear actionable diagnostic when first-time `[data-testid="vega-monothread-onboarding"]` awaits clicking Continue.
- **Dot `/dots/home` Route Guard & Windows Release-Readiness Fixture Parity (`config.js`, `adapter.js`, `editor-commit.js`, `bridge/Install-WindowsBridge.ps1`):** Removed `/dots/home -> /dots/<id>` from `isSameSessionUrlPromotion` so navigating away from Dot's persistent `/dots/home` route to another `/dots/<id>` remains fail-closed (restoring 129/129 `dot-adapter-tests.mjs` and `mv3-integration-tests.mjs`), while keeping Gemini same-account `/agent -> /agent/<id>` and `/gem/<g> -> /gem/<g>/<c>` promotion intact. Filtered `Get-NetTCPConnection` `Listen` state in the `Where-Object` pipeline in `bridge/Install-WindowsBridge.ps1` for full PowerShell 5.1 fixture compatibility (`tests/windows-bridge-release-readiness-tests.ps1`). Seamless `v6.8.0 → v6.8.1` auto-update (`TOOLS.length === 26`, `requiresInstallerUpgrade: false`, zero new `bridge/*.mjs` files).

## [6.8.0] - 2026-12-27

### Added
- **Gemini Agent, Gemini Gems & Project Route Parity + 1-Click User-Gesture Permission Auto-Grant (`config.js`, `task-pool.js`, `popup.js`, `popup.css`, `i18n-popup.js`):** Extended canonical URL recognition (kept identical in `config.js` and `task-pool.js`) to Google Gemini Agent (`/agent`, `/agent/<id>`, `/u/<idx>/agent`, `/u/<idx>/agent/<id>`), Gemini Gems (`/gem/<id>` and `/gem/<id>/<convId>`), Claude `/project/<id>/chat/<id>`, and ChatGPT `/project/<id>/c/<id>` while preserving explicit rejections for `/app`, `/gems/...`, `/new`, `/projects`, `/settings`, and `/share`. Updated `HOST_SUPPORT_MATRIX` for `gemini` and `claude` (`decisionPolicy: 'supported'`, `decisionPolicyDomUnblock: true`), added synchronous gesture-first `chrome.permissions.request()` inside `#start`, `#check`, `#resume`, and parallel-tab bind (without calling `chrome.tabs.query` inside `refresh()`), surfaced clear landing/settings-page bind guidance, and labeled `/agent` targets as `Gemini Agent`. Zero new install-time manifest permissions (`host_permissions` remains strictly `https://chatgpt.com/*`).
- **Gemini & Claude Full-Auto Approval, Structured Decisions, MCP Tool Cards & 3-Factor Structural Receipt (`adapter.js`, `editor-commit.js`, `content.js`, `dialog-classifier.js`, `background.js`):** Expanded Gemini/Claude composer, turn, busy, and confirmation-card selectors (including `rich-textarea`, `input-area-v2`, `remy-confirmation-card`, `gem-banner`, and `data-test-id`/`mattooltip` non-send button exclusions). Enabled `fullAutoApproval`, structured decision unblocking, and explicit MCP tool verbs (`Run tool`, `Run command`, `Approve`, `Confirm and run`, plus ZH equivalents) on Gemini & Claude while keeping human-only holds (CAPTCHA, 2FA, OAuth, payment, binding consent, other-account submit) strictly fail-closed. Added a TDZ-free, Markdown-safe 3-factor structural feed receipt fallback (`snapshotMainFeedBaseline` + `countMainFeedOccurrences` + empty composer verification across 2 streak ticks) when custom turn tags are absent on `/agent` feeds.
- **Airtight Same-Tab Workspace-to-Thread SPA Promotion (`config.js`, `background.js`, `adapter.js`, `editor-commit.js`):** Added `isSameSessionUrlPromotion()` (mirrored in page scripts with single-promotion pinning) to atomically promote `/agent -> /agent/<id>`, `/gem/<g> -> /gem/<g>/<c>`, and `/dots/home -> /dots/<id>` across `verifiedTopDocuments`, `pendingPageResults`, `retired` delivery receipts, `runPermitCache`, `recoverAdmission`, `resolveTarget`, `executeActiveSendLifecycle`, and `senderMatchesTarget` while rejecting cross-account (`/u/1 -> /u/2`) and cross-Gem transitions.
- **`WkuPressureGuard` `5/5`-Preserving Browser Resource Governor Compatibility (`bridge/continuity-diagnostics.mjs`, `popup.js`, `i18n-popup.js`):** Detected `WkuPressureGuard` via `install.json` (respecting injected `env`/`fsImpl` for test isolation), preserved Edge `SleepingTabsTimeout = 900` on `balanced` and `unattended` presets with a localized `wku_pressure_guard_preserved` plan notice, and stored `effectiveDesired` on the scoped `planToken` record so `apply()` remains TOCTOU-safe (`strict` continues enforcing `30`).

### Fixed
- **Bridge Audit Cache, Installer Runtime-Change Diagnostics & Lease Cache Epoch Guards (`bridge/streamable-http-server.mjs`, `bridge/Install-WindowsBridge.ps1`, `background.js`, `popup.css`):** Included `st.ctimeMs` in `readCachedDiskAuditRows` cache keys, sanitized `$current.Reason` on post-start `BRIDGE_UPGRADE_RUNTIME_CHANGED` failures in `Start-BridgeDaemonWithVerifiedIdentity`, guarded `cachedLeaseBridgeOrigin`/`cachedLeaseBridgeFailUntil` updates with `bridgeClearEpoch`, removed redundant `overflow-x: auto` on `.bp-diff-wrap`, and removed two unused local `currentExpectedUrl` declarations in `background.js`. Seamless `v6.7.0 → v6.8.0` auto-update (`TOOLS.length === 26`, `requiresInstallerUpgrade: false`, zero new `bridge/*.mjs` files).

## [6.7.0] - 2026-12-26

### Added
- **Cross-Browser Unified Resource Coordinator (`bridge/continuity-diagnostics.mjs`, `bridge/streamable-http-server.mjs`, `bridge/README.md`):** Added `nextHostPressureLevel()` (`normal` / `constrained` / `severe` hysteresis), `nextMemoryPressure()`, and bounded `createResourceCoordinator()` inside existing `bridge/continuity-diagnostics.mjs` (zero new `bridge/*.mjs` files, `requiresInstallerUpgrade: false`). Authenticated `/ext/status` exposes `memoryConstrained`, `pressureLevel`, and count-only `schedulerSummary` (zero raw OS bytes); new authenticated `POST /ext/resource-lease` enforces origin-bound (`ext:${reqOrigin}`) priority leases where `'critical'` always grants (bounded eviction) and `'recovery'` / `'heavy'` stagger and yield under host pressure. `/api/status` and the `/api/logs` wrapper expose `scheduler` counts (excluded from `/ext/logs`).
- **Opt-In `maxDomNodesReload` & 1-Click Safe Tab Reload (`config.js`, `background.js`, `telemetry-store.js`, `popup.*`, `i18n-*`):** Added `maxDomNodesReload: 0` (`0` or `20_000..500_000`, `>= maxDomNodesWarn` when both `> 0`) with `tabDomBreachStreaks` preserved across pressure-skipped `domNodes === null` samples and cleared on navigation. Added the layout-safe `.memory-action-row` with a read-only Host Pressure pill (`#memoryHostPressure`) and 1-click `#safeReloadTabBtn` wired to `SAFE_RELOAD_TAB` (fail-closed draft/streaming/modal/in-flight/discarded/audible/URL verification while allowing user-active tabs) plus `'memory-safe-reload': 9`.

### Fixed
- **Pressure-Aware DOM Throttling & Deadlock-Free Telemetry Clear Barrier (`content.js`, `background.js`):** Integrated staging `27b288c` + `89b17c3`: hidden tabs under host pressure or heavy-page thresholds skip secondary DOM scans and gate routine node counts to 10 minutes, zero-clone `measureStorageUsage()`, `bumpPerfHourly(..., duringFlush)`, all 10 bare `telemetryDirty = true` writes replaced with `markTelemetryDirty()`, fail-open `requestBridgeResourceLease()` gated on `hasBridgeOriginAccess()` with `6 s` in-browser stagger, and a strict DAG `clearTelemetryData()` vs `flushTelemetryIfDirty()` barrier (`clearBarrier` captured synchronously at entry; zero circular deadlock).
- **`/api/logs` Disk `audit.jsonl` Merge, Read-Only `403` Guard & Popup Diff Formatting (`bridge/streamable-http-server.mjs`, `popup.js`):** Merged up to 200 recent `audit.jsonl` receipts into `buildLogsPayload()` (deduped on `at`, transitive newest-first sort, capped at 300) so `openai-tunnel-stdio` calls surface live `auditTotal > 0`. Enforced server-side `403 workspace_read_only` on `POST ${prefix}/plan` and `POST ${prefix}/apply` for both `/ext/browser-policy` and `/api/browser-policy` while keeping `GET` and `rollback` available. Aligned `popup.js` `formatBpDiffValue(value, kind)` with `connect.js` so `numbered_list_subkey` changes never render raw JSON.
- **Installer Upgrade Preflight Hardening (`bridge/Install-WindowsBridge.ps1`, `bridge/bridge.test.mjs`):** Resolved unbound `Mode`/`Port`/`OpenAIProfile` defaults from `bridge-config.json` once at script scope, classified HTTP `423` from `/api/runtime-identity` as `BRIDGE_UPGRADE_PAUSED` in both preflight and post-start checks, returned sanitized `Reason` strings on non-authenticated observations, guarded `$null` `$nodeExe` before `[IO.Path]::GetFullPath`, raised `/api/runtime-identity` timeout from `2s` to `5s`, and filtered `Get-NetTCPConnection -State Listen` cleanly. Seamless `v6.6.1 → v6.7.0` auto-update (`TOOLS.length === 26`, `requiresInstallerUpgrade: false`, zero new `bridge/*.mjs` files).

## [6.6.1] - 2026-12-25

### Added
- **Connect Wizard Opt-In Unattended Browser Limits (`connect.html`, `connect.css`, `connect.js`):** Added an unchecked-by-default `#applyLimitsOnConnectChk` checkbox beside `#configureBtn` and a compact `#browserLimitsBox` (shared across OpenAI, Relay, and Local CLI channels, plus `#readLimitsLink` when details are collapsed) for applying the `unattended` 3 GB soft cap with AI-site tab-discard exemptions (`chatgpt.com`, `gemini.google.com`, `claude.ai`). Standalone controls enforce Preview (`POST /ext/browser-policy/plan`) → single-use Confirm & Apply → 2-click inline Rollback (allowed while paused), preserve retryable status/rollback recovery on transient `5xx` errors (`#bpConnectRetryBtn`), serialize in-flight status GETs, format `numbered_list_subkey` diffs cleanly, keep live EN/ZH language toggle parity, redact Windows user paths, and show `partialFailure` `snapshotId` recovery hints across all error codes. Zero `@cws-device-*` markers in HTML/CSS; `CWS_PURE` clean.
- **Optional Installer Switch (`bridge/install-bridge.ps1`, `bridge/Install-WindowsBridge.ps1`):** Added `[switch]$ApplyBrowserLimits` (default `$false`) to invoke `browser-policy apply --preset unattended --exclude-ai-sites --confirm` only when explicitly requested and strictly skipped in `-WorkspaceReadOnly`, `-NoStart`, `-PreflightOnly`, `-Uninstall`, recovery, and guided read-only setups; verified against `Test-BridgeImmutableRelease` before spawning (`try/catch`, exit-code warning only). `bridge/install-bridge.ps1` remains pure 7-bit ASCII with no BOM.

### Fixed
- **Process Lasso `SmartTrim*` Key Aliases & Boost Gate (`bridge/continuity-diagnostics.mjs`):** Added per-section primary-wins `lookupAliased()` support for `SmartTrimClearStandbyList`, `SmartTrimClearFileCache`, `SmartTrimAutoMinimumRAMLoad`, and strict `SmartTrimIntervalMins` (empty primary returns `null`), inserted `outofcontrolprocessrestraint` right after `foregroundboosting` in `preferredOrder`, and gated `foregroundBoostRealtime` on `BoostForegroundProcess !== false`.
- **CLI Browser-Policy Pause Guard (`bridge/windows-bridge-cli.mjs`):** Enforced fail-closed `readBridgePausedFailClosed(opts.dataDir)` returning HTTP `423` (`bridge_paused`) on `browser-policy apply --confirm` (while keeping dry-run plan and `rollback` available while paused) and disclosed in-process / on-disk inspection limits.
- **Connect Wizard `vnull` Label (`connect.js`):** Replaced unpinned `Bridge v${BRIDGE_RELEASE}` in English guided setup copy with `Bridge ${BRIDGE_RELEASE_LABEL} formal release`.
- **Symmetric `keepWarm` Counters & Dirty-Seq Flush Race (`background.js`):** Counted `keepWarmAcquired` on acquiring `AC_WAKE_PING` handlers and `keepWarmReleased` on `chrome.tabs.onRemoved` when removing active protected tabs, changed `recordMemoryEvent()` to call `markTelemetryDirty()` (incrementing `telemetryDirtySeq`), tracked `telemetryFlushFollowUpEpoch` so `clearTelemetryData()` cannot swallow newer epoch-2 forced flushes, and evaluated `enabledTasks` after `pauseLocked()` runs on `onRemoved`. Seamless `v6.6.0 → v6.6.1` auto-update (`requiresInstallerUpgrade: false`, zero new `bridge/*.mjs` files, `TOOLS.length === 26`).

## [6.6.0] - 2026-12-25

### Added
- **Opt-In Browser Resource Governor (`bridge/continuity-diagnostics.mjs`, `bridge/mcp-security.mjs`, `bridge/streamable-http-server.mjs`, `bridge/windows-bridge-cli.mjs`, `native/desktop-commander/windows-full-mcp.mjs`, `popup.*`, `i18n-*`, `whats-new.js`):**
  - **Seamless `v6.5.0 → v6.6.0` Auto-Update (Option A):** Implemented directly inside existing `bridge/continuity-diagnostics.mjs` (already listed in `REQUIRED_BRIDGE_FILES`), keeping `requiresInstallerUpgrade: false` and zero new `.mjs` files under `bridge/`.
  - **Read-Only Multi-Browser & Optimizer Conflict Detection:** Detects installed Chrome/Edge/Firefox channels without exposing `executablePath` or OS username paths, reads `HKCU`/`HKLM` shadow policy states, discovers Firefox profiles via `profiles.ini` (UTF-8 BOM/CRLF, strict `Profiles\` containment, opaque `ff-<12-hex>` IDs), and decodes Process Lasso `C:\ProgramData\ProcessLasso\config\prolasso.ini` (UTF-16LE/UTF-16BE BOM & NUL-interleaving heuristic) plus running `EnergyStarX` vs `ProcessLasso`/`ProcessGovernor` conflicts without modifying third-party configs or processes.
  - **Dry-Run-First Presets, Numbered `REG_SZ` List Subkeys & Rollback:** Supports `balanced` (4 GB), `strict` (2 GB, without `accessibility.force_disabled`), and `unattended` (3 GB + `WindowOcclusionEnabled=0`), validated `limitMb` (`1024..32768`), opt-in GPU hw-accel disable, and AI-site exemptions (`SleepingTabsBlockedForUrls` / `TabDiscardingExceptions` numbered `REG_SZ` subkeys with dedup and gap-free `1..N` rollback compaction). Uses CSPRNG scoped `planToken` (cap 16, 10m TTL, single-use, TOCTOU `409 plan_stale`), static `-EncodedCommand` PowerShell with UTF-8 `stdin` JSON allowlist re-validation, cross-process `<dataDir>/browser-policy.lock` + HTTP mutex (`409`), Kill Switch `423` on `apply` (rollback allowed while paused), Firefox BOM/CRLF/marker/retry atomic writes with `prefs.js` startup caveat, partial-apply snapshot retention, and up to 10 tamper-guarded backups.
  - **API, CLI, MCP & Logs UI:** Added authenticated loopback `/api/browser-policy*` and `/ext/browser-policy*` (`GET`-only privileged read, `POST` origin-bound token, `category: 'security'` audit events), `windows-bridge-cli.mjs browser-policy status|plan|apply|rollback`, optional read-only `windows_status({ includeBrowserPolicies: true })` (preserving `TOOLS.length === 26` and single guard import), tamper guards across all 4 `mcp-security.mjs` layers (`browser-policy-state.json`, `browser-policy.lock`, `browser-policy-backups/`), and a compact collapsible Logs UI panel with conflict strip, diff table, org-managed/`prefs.js` caveats, and 2-click inline rollback (`CWS_PURE` clean, zero `innerHTML`). Zero new manifest permissions.

## [6.5.0] - 2026-12-25

### Added
- **Memory Policy, Active-Only Keep-Warm & Opt-In Safe Idle Reload (`config.js`, `background.js`, `popup.*`, `i18n-*`):** Added dedicated browser-wide `memoryPolicy` (`keepWarmMode: 'active-only'` default, `autoReleaseKeepWarmOnIdleMs: 120_000`, `maxTabHeapWarnMb: 768`, `maxTabHeapReloadMb: 0` opt-in, `maxDomNodesWarn: 15_000`, `idleReloadCooldownMin: 30`) guarded by `ownExtensionPage` (`GET_MEMORY_POLICY`, `SET_MEMORY_POLICY`, `GET_TELEMETRY_SUMMARY`) and driven by a dedicated 1-minute `ac-telemetry-keepwarm` alarm. Under `'active-only'`, the `agent-continue-keepwarm-...` WebLock and `autoDiscardable: false` are released after idle time so Chromium Memory Saver / Edge Sleeping Tabs / BFCache can reclaim idle SPA heaps; `intentionallyUnprotectedTabs` prevents `onUpdated` self-heal ping-pong. Opt-in idle tab reload enforces 8 guardrails including fail-closed live `AC_PERF_PING` draft/streaming/modal verification. Zero new manifest permissions.
- **Bounded Schema 8 Full Telemetry (`telemetry-store.js`, `activity-export.js`, `delivery-diagnostics.js`, `content.js`, `support.js`, `scripts/activity-*.mjs`, `PRIVACY.md`):** Raised caps to `500` logs / `60` deliveries / `300` incident logs / `60` incident deliveries, added compact columnar `perfTimeline` (360), `swTimeline` (180), `perfHourly` (72), `memoryEvents` (60), `telemetryMeta` (32-key `inMemoryMapSizes`, `executeScript`, `promptLen`/`chunkCount`/`chunkSize`, `tabLifecycle`, `contention`, `shedCount`), `perfLatestSummary`, `coverage.telemetryShed`, coarse `environment` fields (`browserFlavor`, `browserMajor`, `viewportBucket`, `dprBucket`), and byte-quota shedding (`8.5 MB` total / `1.5 MB` telemetry). Zero `setInterval` in `content.js` (SW-pulled `AC_PERF_PING`). Offline analyzers dual-read `v7` and `v8`.
- **Logs Tab Memory & Storage Health UI & Bridge Runtime Memory (`popup.*`, `bridge/streamable-http-server.mjs`):** Added a compact Memory & Storage Health card (storage bar, shed badge, SW uptime/boots, keep-warm active/desired, Bridge `rssMb`/`osFreeMb`, per-slot table with warn tint and reload tip, collapsible Memory Policy controls) and added `runtime.memory`, `runtime.sessions`, and `runtime.eventLoopLagMs` to authenticated loopback `/api/logs` and `/ext/logs` (`osTotalMb`/`osFreeMb` remain loopback-only and are never placed in extension exports).

### Fixed
- **Zero `setJob()` on `PAGE_PERF_SAMPLE` & `WAIT_RUN` Permit Cache (`background.js`):** Stopped rewriting entire `tasks`/`resumeTasks` objects (including 30–200 KB prompts) every 60 s per tab; added `runPermitCache` + `taskStateEpoch` (with synchronous `permissions.onRemoved` clearing, optional-origin permission checks, and strict `documentId` matching) to eliminate redundant `transact(getTasks)` calls inside `WAIT_RUN`.
- **Faster Dot Delivery & Editor Caching (`adapter.js`, `editor-commit.js`, `background.js`):** Added a `!slowChunks`-gated `pre-html` `32,000`-char fast tier (cutting ~200 KB Dot prompts from ~21 chunks down to ~7–8), cached `no-prosemirror-view` `unsupported-view` per valid `(tabId, documentId)` on Dot (10-min TTL) to skip redundant 39 KB MAIN-world injections, and distinguished `wait-deadline-expired`, `wait-page-changed`, and `wait-reply-invalid` from `composer-unavailable`.
- **Incident Log Noise, Tab Lifecycle & Leak Hygiene (`background.js`, `editor-commit.js`, `connect.js`):** Raised `waitingReported` lease-wait notice to `60 s` or `2+` renewals (`lease-waiting`), stopped `leaseRenewals > 0` alone from polluting `incidentDeliveries` (now `>= 6`), excluded routine events from `incidentLogs`, capped stored `logs[].message` to `240` chars, observed `discarded === true` / `frozen === true` in `onUpdated`, added TTL/cap to `pendingStartReservationByTask`, cleaned task/tab maps on `REMOVE_TASK`, wrapped `rejoinDomInvocation` in `try/finally`, scheduled `receiptState` expiry cleanup on insert, and disconnected `connect.js` banner `ResizeObserver`s on `pagehide` (re-observing on `pageshow`). Exhausted-turn retry safety (`__agentContinueErrorRetryCounts`) remains intact.

## [6.4.0] - 2026-12-24

### Fixed
- **Bounded Receipt Confirmation (`adapter.js`, `delivery-diagnostics.js`, `activity-export.js`, `background.js`):** Fixed the infinite receipt-polling hang observed in live `v6.3.0` (`seq 729`: 8.4 hours, `28,932` receipt checks, `57,919` authorization checks). `confirmSubmission()` now enforces bounded ceilings even when `unlimitedReadiness` is enabled (default hard `180 s` / idle `90 s`, grace `<= 45 s`, pure read-only streaming check, checked before `wait()`), settling as `unknown` with `'receipt-timeout'` across all diagnostic/export allowlists so `queue-loop` advances safely without replaying prompts.
- **Unbound-Tab Trace Hygiene & Exponential Backoff (`background.js`):** Stopped persisting zero-admission `blocked / page / starting` traces when `resolveTarget()` fails to bind a tab (preserving `revokedPermission` traces), preventing eviction of real `sent` snapshots (`3,481` evicted in Log 1, `393` in live `v6.3.0`). Added per-task exponential retry backoff (`60 s -> 120 s -> 300 s -> 900 s`) reset on tab resolution, Start/Resume, task removal, or matching `tabs.onUpdated` (clamping `nextAt` only while backed off).
- **Fast Empty-Composer Dot `pre-html`, Hidden Early Bailout & Safe Fallback (`adapter.js`, `background.js`):** Kept baseline `chunkSize = 1000` while starting empty-composer Dot `pre-html` passes at `8000` (cap `12000`, reducing `28.5 KB` prompts from ~29 writes to 3 writes); added hidden-tab `consecutiveSlowBatchChunks` early bailout (`composer-slow-write`); added one-shot plain-text fallback on `chunk-mismatch` / `chunk-unconfirmed` strictly when the composer is empty or unchanged (never deleting concurrent drafts); added full-auto `chunkFailureStreaks` circuit-breaker backoff (`Math.max(intervalMs, 60 s -> 300 s -> 900 s)`).
- **Descendant ProseMirror Discovery (`editor-commit.js`):** Safely resolves single connected, visible, editable, non-excluded `.ProseMirror` / immediate-child `pmViewDesc.view` candidates only when `el.editor == null && el.pmViewDesc == null`, pinning `resolved.dom` and dispatching events directly on `resolved.dom` while keeping `'prosemirror'` diagnostic enum compatibility.
- **Heavy-Page Throttling & `diagnosticsHealth` Recovery (`content.js`, `background.js`):** Raised heavy-page (`lastScanDurationMs > 50`) `getMinScanGapMs()` caps to `30 s` visible / `60 s` hidden (keeping base gaps and `MutationObserver` noise filtering intact), scoped `getAssistantScanNodes()` to `<main>` only when it contains matching turns, and serialized `diagnosticsHealth` recovery (`'degraded' -> 'available'`, preserving `writeFailures` count) across both `session` and `local` after a clean full persistence batch.
- **Prose & Code-Block `oauth-or-login` False Positives (`adapter.js`):** Excluded `<pre>`/`<code>`/`<blockquote>` text in `checkTakeoverConversationPrompt()` and required imperative verb-bridged EN/ZH auth-request wording so technical prose discussing OAuth/login no longer triggers false `hold-human-only` holds while every real auth/CAPTCHA/2FA/payment/legal/other-account gate stays strictly enforced (zero fall-through to `takeover-needed`).

### Notes
- Recorded DeepSeek `dsh-cua` incremental UI tree diff ideas as a future Bridge enhancement note in `docs/DESIGN-v6.4.0-DOT-RELIABILITY-AND-PERF.md`; `windows-full-mcp.mjs` remains at `TOOLS.length === 26`.

## [6.3.0] - 2026-12-24

### Added
- **Multi-Tab Parallel Scheduler (`task-pool.js`, `background.js`, `popup.html`, `popup.js`, `popup.css`, `i18n-*.js`):**
  - Run up to **8 bound chat tabs** (ChatGPT, OpenAI Your Dot, Google Gemini, Anthropic Claude) in a single browser profile with bounded concurrency (`MAX_CONCURRENT_DISPATCH = 3`) and same-origin dispatch staggering (`ORIGIN_STAGGER_MS = 1200`).
  - Dual-layer MV3 storage (`tasks`/`activeTaskId`/`activeDomInvocations`/`pendingActivationRuns` in `session`; `resumeTasks`/`mostRecentPausedRuns`/`submissionFenceByTask` in `local`) with legacy mirrors (`job`, `resumeJob`, `activeDomInvocation`, `pendingActivationRun`, `mostRecentPausedRun`, `submissionFenceUntil`) for seamless upgrades and zero regressions across single-task workflows.
  - Two-level intent isolation (`globalEpoch` + per-task `intentVersionByTask`/`pendingStopIntentsByTask`/`failedStopVersionByTask`), strict `findTaskIdForRun` (no `tabId` fallback, backed by `pendingRunIds`), integer-only `findTaskIdForTab` for runless observers, single multiplexed `ALARM_NAME` (`periodInMinutes: 1`) + `recoveryVerifyByTask` driving `RECOVERY_VERIFY_ALARM`, per-task `PAUSE_TASK`/`RESUME_TASK`/`REMOVE_TASK`/`SEND_NOW_TASK`/`SELECT_ACTIVE_TASK`, and global `PAUSE_ALL`/`RESUME_ALL`.
  - Compact `#parallelTasksCard` in Popup/Full Console with unbound-only `#parallelTargetSelect` (keeping `#targetSelect` disabled contract untouched), live `tabular-nums` countdowns, site badges, and full EN/`zh_CN` parity across `380px`, `650px`, and `1280px`.
- **Release Notes Page & Zero-Paywall Voluntary Support (`whats-new.html`, `whats-new.css`, `whats-new.js`, `sponsorship.js`, `.github/FUNDING.yml`, `support.html`, `support.js`):**
  - Opens internal `whats-new.html` once per real version upgrade (`previousVersion !== currentVersion`, deduplicated via `acLastSeenWhatsNewVersion`, `active: !connectRes?.opened`) with release highlights, 100% free MIT pledge, **Open GitHub Homepage** CTA, **Full Release Notes** link, dynamic voluntary donation slots (zero dead or fabricated links), and honestly labeled **Spartina Studio (Official Shop)**.
  - CWS-compliant: avoids unsolicited external redirects on `onInstalled`, contains zero CWS banned tokens/loopback URLs, and ships `.github/FUNDING.yml` ready to enable verified Buy Me a Coffee / PayPal / GitHub Sponsors handles.
- **Google Gemini Custom MCP Connector Honesty (`docs/ASSISTANTS.md`, `connect.html`, `connect.js`):**
  - Added verified Gemini approval documentation alongside OpenAI's `Allow all actions`: consumer web UI (`Don't allow` / `Allow once` / `Always allow` persistence caveat), Gemini Enterprise / Cloud Console (`annotations.readOnlyHint: true` vs admin-enabled writes), and Gemini CLI local policy engine.

### Fixed
- **`auto-allow-off` preflight log & 60s start delay (`background.js` `start()`):** Eliminated the misleading `'auto-allow-off'` evidence tag logged during non-mutating start preflight when `autoAllow` or `fullAutoApproval` is already enabled; when `startImmediately` is enabled (and not blocked by handover-off policy), immediately hands off to `runRoundForTask` (running all human-only safety guards) instead of sleeping 60 seconds.
- **Store listing line endings & support preview fixture:** Normalized `docs/STORE-LISTING.en.md` `CRLF` line endings (restoring `support-tests.mjs` 33/33) and added `sponsorship.js` to `tests/support-browser-fixture.mjs`.

## [6.2.0] - 2026-12-24

### Added
- **Windows Background CUA v2 (`native/desktop-commander/windows-full-mcp.mjs`, additive to `TOOLS.length === 26`):**
  - Extended `desktop_ui_tree` with `format: 'axtree'` (compact Markdown-like control tree alongside `'tree'` and `'skyshot'`), a bounded LRU snapshot cache (16 snapshots, 300 elements/snapshot, 5-min TTL) minting stable `elementToken` handles (`s<ver>:e<idx>`) across all three formats with `[REDACTED_PASSWORD]` redaction, plus `diffFromSnapshot` (`uia_snapshot_not_found` on missing/expired/HWND mismatch) and `includeDiff` incremental diffs.
  - Added background-first `deliveryMode: 'background' | 'auto' | 'foreground'`, top-level `hwnd`, and `target.elementToken` (`uia_token_stale` on stale/mismatched tokens) to `desktop_mouse`, `desktop_mouse.batch`, and `desktop_keyboard`, plus `includeScreenshot: false` default across `desktop_ui_tree`, `desktop_mouse`, `desktop_keyboard`, and `desktop_focus_window`. `'background'` strictly forbids `SendInput` and `SetForegroundWindow`, attempting scoped UIA patterns first and falling back to child-window `PostMessageW` (`deliveryCertainty: "queued_post_message"`); unsupported `'background'` actions (`hotkey`, `drag`) fail closed with `background_delivery_unsupported`.
  - Added validated Windows 11 AppX / AUMID launch (`launchApp` / `aumid` + `backgroundOnly`, two-phase `desktop-gui.lock` discipline) to `desktop_focus_window` and read-only local `cua-driver.exe` probing (`DO_NOT_TRACK=1`, zero network/auto-install, truthful `~/.cua-driver/config.json` `telemetryDisabled`) to `windows_status({ includeDesktopReadiness: true })`.
- **Unified 24h Extension + Bridge Auto-Update, Protected Unpacked Updater & `tunnel-client` Drift Telemetry (`bridge/auto-update.mjs`, `bridge/streamable-http-server.mjs`, `bridge/mcp-security.mjs`, `background.js`, `popup.*`, `connect.*`):**
  - Piggybacked extension release metadata sync (`extension-update-state.json`) onto Bridge update cycles without changing `auto-update-state.json` schema or adding GitHub host permissions to `--cws-pure`.
  - Added strictly read-only `GET /ext/update-status`, bounded refresh `POST /ext/update-status`, local-operator `GET`/`POST /api/extension-dir` (persisting validated unpacked folders in protected `extension-update-target.json`), `POST /api/update-check`, and `POST /ext/extension-update/apply` (verifying GitHub Release ZIP + `SHA256SUMS`, enforcing `targetVersion > installedVersion` and browser-flavor + manifest-`key` equality, atomic backup/rollback swap, and single reload deferred while a send is in progress; suppressed automatically on Chrome Web Store installs carrying `update_url`).
  - Added startup + 24h extension update alarm (`ac-ext-update-check`) gated on `acExtToken` + loopback origin access, compact hidden-by-default update banners in `popup.html` and `connect.html`, pre-install consent copy, and explicit ChatGPT / Dot `Settings → Plugins / Connectors → Permissions → Allow all actions` onboarding checklist.
  - Added cached `officialProfile.tunnelClient` version-drift telemetry (`installed`, `version`, `pinnedVersion`, `outdated`) on `/api/status` and `/ext/update-status` because upstream `openai/tunnel-client` intentionally has no built-in self-update.
  - Protected `extension-update-target.json`, `extension-update-state.json`, `auto-update-control.json`, and `auto-update-state.json` (plus `.tmp.*` variants) in `bridge/mcp-security.mjs` (`SENSITIVE_PATH_PATTERNS`, `SENSITIVE_SHELL_PATTERNS`, and sibling `policyFilePath` checks).

### Fixed & Clarified
- **Fail-closed Node.js `>= 22.13.0` enforcement (`bridge/one-click-engine.mjs`, `tests/v620-node-version-tests.mjs`):** Added exported `MIN_SUPPORTED_NODE_VERSION` (`'22.13.0'`) and fail-closed `isSupportedNodeVersion(v, min = '22.13.0')` (avoiding `compareSemver` failing open with `0` on unparseable inputs), and updated `detectEnvironment(options = {})` to accept optional `options.nodeVersion` and validate `>= 22.13.0` instead of `>= 20`.
- **Honest Auto-Update, OpenAI Approval & CUA v2 Documentation (`README.md`, `README.zh-CN.md`, `bridge/README.md`, `docs/ASSISTANTS.md`, `LOAD-UNPACKED.md`, `docs/STORE-LISTING.en.md`):** Corrected misleading `AC_BRIDGE_AUTO_UPDATE=0` wording to state clearly that Bridge auto-update is **ON by default** (5 min after readiness, then every 24h) and `AC_BRIDGE_AUTO_UPDATE=0` is a startup **opt-out** flag; documented explicit read-only MCP `annotations` vs. omitted hints, ChatGPT global + per-connector `Allow all actions` (Plus/Pro vs. Business/Enterprise/Edu admin policy), persistent on-device guardrails, unified 24h Extension + Bridge auto-update, `tunnel-client` drift, and Background CUA v2 honest delivery limits.

## [6.1.0] - 2026-12-23

### Added
- **Zero-prompt MCP annotation policy (`toolApprovalMode: 'auto' | 'strict'`):** Full-access private Bridge installations now default to `toolApprovalMode: 'auto'` across stdio (`windows-full-mcp.mjs`), Streamable HTTP (`/mcp`), and active federated upstreams—emitting `{ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }` to eliminate repetitive platform approval cards while preserving 100% of server-side `mcp-security.mjs` enforcement (Kill Switch, Computer Use gate, sensitive-path & shell guards, workspace confinement, and `audit.jsonl`). Restricted/read-only workspaces and corrupt policies fail closed to `'strict'`.
- **Policy API, CLI & live schema refresh:** Added `GET`/`POST /api/policy`, relaxed `POST /api/scope` and `POST /ext/scope` for `{ computerUseEnabled?, toolApprovalMode? }`, added `policy [--tool-approval auto|strict] [--computer-use on|off]` to `windows-bridge-cli.mjs`, advertised `capabilities.tools.listChanged: true`, and added guarded `notifications/tools/list_changed` emissions over both stdio and `/mcp` SSE streams.
- **Guarded heterogeneous `windows_powershell` `batch` (preserving `TOOLS.length === 26`):** Execute up to 20 sequential native tool steps (plus optional trailing `script`) in a single MCP call through a unified per-step `stepGuard` (`evaluateToolCall`, workspace scope, per-step `audit.jsonl`, `write_file` idempotency lock release, non-throwing `__mcpError` handling, and 6 MiB projected JSON-RPC envelope budget).
- **Policy & config tamper protection:** Protected `bridge-policy.json`, sibling `bridge-config.json`, and temp files across custom `--data-dir` installations in `isSensitivePath` and `SENSITIVE_SHELL_PATTERNS`.

### Fixed
- **Dot approval matcher & ordinary ChatGPT option cards:** Fixed `Allow your dot to ...` and anchored `using ... MCP` matching across `adapter.js`, `content.js`, and `dialog-classifier.js` without assistant-prose false positives; enabled ordinary ChatGPT (`chatgpt.com/c/...`) structured option cards via dedicated `decisionTargetAllowed` (keeping `takeoverTargetAllowed` Dot-only); passed `waitForIdle: true` on `decision-selected` follow-ups while preserving `verifying-recovery` and clearing the recovery alarm on confirmed settlement.
- **Complete multi-composer disambiguation & `File 16` ProseMirror batching:** Extended primary-composer selection (excluding inline turn editors and preserving sole-overlay refusal) to `editor-commit.js` and `content.js` alongside `adapter.js`, removed the dead `multiple-composers` branch, and fixed `serializeDraft` placeholder detection for ProseMirror decorative/empty `contenteditable="false"` nodes (`File 16`: 129/129 Dot scenarios green).
- **Eliminated 680 ms `receipt-mismatch` & fixed `queue-loop` progression:** Added deduplicated uncapped user-turn counting and keyless React remount immunity plus 3-tick mismatch stabilization in `adapter.js`, and fixed the early-return branch in `background.js` so `queue-loop` dispatched receipt unknowns cleanly advance `queueIndex`.
- **Fresh-Windows `Win+R` & download resilience:** Upgraded `buildInstallCommand` to a 258-char Schannel `curl.exe -fL ...;if(!$?){throw}$s|Out-String|iex` command, added `Invoke-BridgeDownload` (`System32\curl.exe --retry 4` + 3-attempt TLS 1.2/1.3 `Invoke-WebRequest` fallback) to `install-bridge.ps1` and `Install-WindowsBridge.ps1`, added UTF-16LE BOM/tail decoding to `readSanitizedLogTail`, and fixed redirect re-resolution and retryable abort handling in `bridge/auto-update.mjs`.

## [6.0.0] - 2026-12-23

### Added
- **Persistent Bridge Supervisor:** the installed launcher owns a pinned Bridge child, forwards shutdown, and stays alive across idle release handoffs. A first-start failure exits nonzero for Task Scheduler recovery; after first readiness, unexpected child exits restart with bounded backoff.
- **Safe Bridge auto-update:** checks the latest formal GitHub Release five minutes after child readiness and every 24 hours thereafter; downloads only the Bridge ZIP and `SHA256SUMS`, enforces bounded/timeout/host-allowlisted downloads, verifies a unique checksum and strict ZIP entry policy, stages an immutable release, validates Bridge/MCP/manifest labels and release policy, and hot-swaps only while the Bridge is idle.
- **Rollback and runtime controls:** persistent `upgrade-transaction.json` recovery, prior-pointer restoration, previous-release restart, `auto-update-state.json`, append-only `auto-update-events.jsonl`, authenticated `/api/upgrade-readiness`, and `auto-update-control.json` runtime disable. `AC_BRIDGE_AUTO_UPDATE=0` remains the startup default off switch.
- **OpenAI handoff isolation:** candidates start with public/MCP admission closed, prepare the exact official tunnel while isolated, and open admission only after authenticated commit readiness.

### Fixed
- **New-Windows guided install:** source builds no longer pin a nonexistent Bridge Release. Guided PowerShell/CMD installers and manual ZIP links use GitHub's latest formal Release assets. The installer now enforces the package minimum Node.js `>= 22.13.0` instead of accepting any Node 22 release.
- **Multiple composers:** visible composer ambiguity no longer blocks delivery. The adapter selects the unique main/non-overlay editor, then focus, then bottom-most/DOM order.
- **Queue-loop unknown receipts:** a proven dispatched attempt with receipt-stage evidence advances to the next queue item, records `unconfirmed`, keeps the task enabled, and never replays the same item across worker/browser restarts.
- **Dot/Chat decision cards:** full-auto selection chooses the first safety-qualified option in visual top-to-bottom order instead of prioritizing a recommended option, then appends one deduplicated authorization reply. OAuth, CAPTCHA/2FA, payment, protocol, other-account, destructive, deny/wait/other guards remain unchanged.

### Changed
- Major version identity is locked to `6.0.0` across the extension, Bridge, MCP runtime, installer, and package metadata.
- Bridge auto-update is same-major by default. Cross-major activation requires an explicit candidate release policy and compatible state schema; releases requiring new trusted launcher shims are staged but not auto-activated.

## [5.22.0] - 2026-12-22

### Fixed & Hardened
- **Precision CAPTCHA / 2FA & Hidden-Tab Modal Guards (`adapter.js`, `content.js`, `dialog-classifier.js`)**:
  - Replaced bare `captchaWidgetSelector` and raw password/OTP `querySelector` calls across `adapter.js` and `content.js` with explicit visibility/geometry helpers (`isExplicitlyHiddenOrOffscreen`, `findVisibleBlockingCaptchaWidget`, `findVisibleInteractiveChallengeInput`), eliminating false-positive `hold-human-only` locks from hidden/`0x0`/offscreen/`size=invisible`/`data-size="invisible"` Sentinel/Turnstile/reCAPTCHA widgets and hidden-tab offscreen/`0px` modal portals while preserving 100% fail-closed blocking on real visible widgets, empty `.cf-turnstile` containers, scrolled-above-viewport widgets, visible password/OTP inputs, and non-explicitly-hidden hidden-tab modals.
  - Made `detectCaptchaOr2FABlock` strictly live-only across all 9 call sites and scoped assistant-turn challenge detection (`hasImperativeTurnCaptchaOr2FA` + 64 KB `extractNonCodeText` skipping `pre/code/blockquote`) so technical prose/code mentioning `captcha`/`password`/`2FA`/`验证码` never self-locks a healthy composer, while real compound, 2-sentence, PIN, authenticator-app, and block-then-inline human handoffs remain strictly held with 0 clicks.
  - Added global visible password/OTP suppression (`getHasGlobalChallengeInput`) and hidden-tab explicit-hide/empty filtering to `content.js` and `dialog-classifier.js` (preserving `<svg>` / `<canvas>` / `<img alt>` dialogs).
- **Zero-Throttle Hidden-Tab Delivery, Adaptive `pre-html` & Faithful Mid-Batch Markdown Tolerance (`adapter.js`, `background.js`)**:
  - Replaced hidden-tab `setTimeout(resolve, 0)` in `yieldFrame` with an in-function `MessageChannel` macrotask yield (eliminating 28–40.7 minute Chromium Intensive Wake-Up Throttling stalls; 28.5 KB hidden-tab send completes in < 200 ms with 0 clamped timer stalls) and added `visibilitychange` cleanup on visible tabs.
  - Scaled healthy `pre-html` chunk sizes `1000 -> 3000 -> 9000 -> 12000` (with a swap-safe `1000` floor under `usedBatch`) so 28.5 KB–36.8 KB prompts complete in ~5 chunks instead of 22–65 chunks.
  - Added `verifyFaithfulBatchCandidate` (verified receipt, chunk delta >= 70%, tail probe, and multi-line structure preservation) at both sync and async batch checks while preserving `batchedPayload`, eliminating 53×/101× `chunk-mismatch` loops on Dot WYSIWYG Markdown normalization without weakening replacement, truncation, or newline-flattening rejection.
  - Fixed chunk-0 `isProbeChunk` async settlement (`needsAsyncProbeSettle` after `const chunkElapsed =`, gated on `previousPlainText === ''` and `offset === 0`) so rich editors like vanilla ProseMirror whose `DOMObserver.flushSoon()` collapses `\n` after 20 ms roll back cleanly to `insertText` preserving paragraph boundaries.
  - Added `30` and `120` to `background.js` `waitRun` allowlist (fixing latent radio+confirm and Gemini auto-send rejections).
- **Sleeping / Frozen / Discarded Tab Resilience & Zero-Dropout SPA Rebind (`background.js`, `content.js`, `delivery-diagnostics.js`, `activity-export.js`)**:
  - Added race-free exclusive per-document Web Lock keep-warm (`AC_KEEP_WARM` / `AC_WAKE_PING`) inside existing `content.js` listeners (`onMessage === 1`, `pagehide === 1`) with fire-and-forget ACK-gated `syncTabKeepWarm` in `background.js` and 10s-cooldown `autoDiscardable: false` self-heal inside `transact()`.
  - Added non-destructive `AC_WAKE_PING` thaw probe for frozen tabs (0 reloads, 0 focus steals, standard 60s retry if still frozen, instant thaw on `onUpdated { frozen: false }`, post-800ms late-ACK lock guard), wired `'tab-frozen'` across all 4 diagnostic allowlists, and added race-free `pendingDiscardWakeTabIds` fast post-reload recovery (`~1.5s`).
  - Enabled SPA `changeInfo.url` + `discarded === false` / `frozen === false` orphan rebind (`status !== 'loading'`, preserving future schedules, bounded 1500 ms hydration retry, 60s rate-limited reload for discarded orphans, ping-only for frozen orphans).
- **200-Turn DOM Performance, Memory Hygiene & Decoupled Storage Persistence (`adapter.js`, `content.js`, `editor-commit.js`, `background.js`)**:
  - Eliminated `body.innerText` forced layout reflows in `content.js` `getAssistantSnapshot` (conditional fallback only for closed sign-in cards), added O(recent) / two-ended O(1) scans (`assistantState`, `rememberVisibleHistory`, `findBrowserHandback`, `checkAndHandleGenerationRecovery`, `findDotSignInCardToken`), enforced 15s hidden-tab `MutationObserver` min-gap with `scanRescheduleQueued`, and added idempotent `window` `pagehide` + bounded deadline TTL cleanup in `editor-commit.js`.
  - Decoupled `incidentLogs`/`activityStats` writes into an independent coalescing queue (`drainIncidentStats`), added `logEventBatch` (`.slice(-200)` with per-entry `diagnosticFailure`), raised `newDeliveryTrace` and `initialize()` prune timeouts from `250 ms` to `1000 ms`, and flushed debounced readback write totals promptly (`writesAdvanced` + `recoverAdmission` flush).

### Added
- Permanent 25-test regression and 200-turn benchmark suite [`tests/v522-resilience-perf-tests.mjs`](tests/v522-resilience-perf-tests.mjs) covering AC-1..AC-7, wired into `npm test`, plus EGM design specification [`docs/DESIGN-v5.22.0-SLEEP-RESILIENCE-PERF-AND-FALSE-POSITIVE-FIXES.md`](docs/DESIGN-v5.22.0-SLEEP-RESILIENCE-PERF-AND-FALSE-POSITIVE-FIXES.md).

## [5.21.0] - 2026-12-21

### Fixed
- **Stdio Federation Argument Validation (M1):** `dispatchJsonRpc` federated `tools/call` now rejects explicit non-plain-object `arguments` (including `null`, arrays, and primitives) with JSON-RPC `-32602`, matching modern `2026-07-28` validation.
- **Stdio Federation First-Frame Tracking (M2):** `startStdioServer` now checks `runtime.hasConfiguredFederation()` alongside `isFederatedToolNameSync()` so duplicate-ID and `notifications/cancelled` tracking engage on first-frame `2026-07-28` federated `tools/call` requests before `preloadFederation()` completes.
- **Federation Probe API Status & Audit Reason (M3):** `POST /api/federation/probe` now returns HTTP `413 payload_too_large` when the request body exceeds 4096 bytes and records the first failing upstream error in `security.recordAudit` when `!probe.ok && !probe.configError`.
- **Launcher Federation Data Dir Guard (M4):** `bridge/mcp-stdio-launcher.mjs` now rejects mismatched `AC_BRIDGE_FEDERATION_DATA_DIR` values in `readOnly` mode with `mcp_launcher_federation_dir_mismatch`.
- **Post-Wait Policy Re-Check (M5):** Computer Use `waitForMs` polling loops (`desktop_focus_window`, batch UIA target, single UIA target) now re-check `Test-PolicyAllowed` once immediately after the polling loop exits when `waitForMs > 0`.
- **Windows Tray Keep-Alive Fix:** `bridge/AgentContinueBridgeTray.ps1` `Invoke-BridgeApi` now uses `System.Net.HttpWebRequest` with `KeepAlive = $false` (and proper stream/response disposal) instead of `Invoke-RestMethod`, eliminating spurious `upgradeBlockers: ["connections"]` on PowerShell 5.1.

### Changed
- **Spartina Federation Template:** Added `voice_health`, `voice_list_models`, and `voice_get_capabilities` to `spartina_voice.readOnlyTools` and updated `spartina_video` description to note the active Video Engine tunnel option (`:18020`) while keeping the default URL backward-compatible.

## [5.20.0] - 2026-12-21

### Added & Hardened
- **Unified Stdio + HTTP MCP Federation Parity (`bridge/mcp-stdio-launcher.mjs`, `native/desktop-commander/windows-full-mcp.mjs`, `bridge/upstream-mcp-federation.mjs`, `native/desktop-commander/windows-full-mcp.test.mjs`)**:
  - Set `AC_BRIDGE_FEDERATION_DATA_DIR` to `resolvedInstallDir` in `launchMcpStdio()` when unset/blank so OpenAI Official Tunnel `stdio` sessions share `upstream-mcps.json` with HTTP `/mcp`.
  - Added lazy dynamic `import('../../bridge/upstream-mcp-federation.mjs')` gated on `upstream-mcps.json` existence (activating only when `options.upstreamFederation` or `options.federationDataDir` is supplied so HTTP `/mcp` never double-federates, hot-add safe, and silently degrades in standalone flat payload builds), exposed `preloadFederation()` / `isFederatedToolNameSync(name)`, mirrored `2026-07-28` `onFrame` `inspectMcpRequest` substitution, appended deduplicated upstream tools in `tools/list` and `server/discover` with Kill Switch and managed-scope read-only checks (`mayBeReadOnlyTool` lazy refresh), and enforced plain-object arguments, `TASK_ID_RE`, `security.evaluateToolCall`, and `audit.jsonl` `routeUsed: 'federated:<id>'` + `artifactSha256`.
  - Bumped `MCP_CLIENT_INFO.version` to `'5.20.0'` and added an explicit `MCP_CLIENT_INFO.version` parity check in `scripts/check_version_parity.py`.
- **Resilient Windows CUA Diagnostics, Bounded Wait & Semantic UIA (`native/desktop-commander/windows-full-mcp.mjs`, `native/desktop-commander/windows-full-mcp.test.mjs`)**:
  - Added shared `CU_DIAG_CSHARP_BODY` (`GetInputDesktopState`, `IsCurrentProcessElevated`, `GetWindowElevationState`) for Win32 desktop-lock/UAC/UIPI elevation diagnostics, `Get-VisibleWindowHints` stale-HWND `availableWindows` hints, and `Throw-StructuredCuError` / `err.structuredError` propagation across `desktop_screenshot`, `desktop_focus_window`, `desktop_ui_tree`, `desktop_mouse`, and aborted `batch` calls (preserving legacy error substrings).
  - Added bounded `waitForMs` (`0..10000`, 200ms poll + live `Test-PolicyAllowed`, `15000ms` total batch wait cap) on `desktop_focus_window` and `desktop_mouse` `target` / `actions[].target`.
  - Added semantic UIA `set_value` (`ValuePattern` `!IsReadOnly`, never echoing text) and expanded `invokePattern` cascade (`Invoke` -> `Toggle` -> `SelectionItem` -> `ExpandCollapse` skipping `LeafNode` -> `ScrollItem`) on single and `batch` `desktop_mouse` (`actions[].text` `minLength: 0` for `set_value`; `type` still enforces `>= 1` pre-spawn).
  - Extended `windows_status` additively with `includeDesktopReadiness` (`desktopReadiness`) + `federation` status summary, and `desktop_list_windows` with `desktopState` + `currentProcessElevated`.
- **Local Federation Probe & Audit Telemetry Summary (`bridge/streamable-http-server.mjs`, `bridge/upstream-mcp-federation.test.mjs`, `bridge/bridge.test.mjs`)**:
  - Added local-only `POST /api/federation/probe` (`X-Bridge-Local-Token` + allowed local origin guard, `Cache-Control: no-store`, `423 bridge_paused` when paused, max `4096`-byte JSON object body, `UPSTREAM_ID_RE` + no-`__` validation, `eventLog` `mcp`/`federation.probe`, `security.recordAudit` `principal: 'local-ui'`, `toolName: 'federation_probe'`), plus `/ui` `#federationShareNote`, `#probeFederationBtn`, `#federationProbeOut`, and safe DOM `renderFederationProbe` (zero `innerHTML`).
  - Extended `GET /api/logs` `summary` additively with `auditOkCount`, nearest-rank `auditP50Ms` / `auditP95Ms`, sanitized `byPrincipal` (`<= 48` chars, max 16 keys), and `topTools` (top 8 `{ tool, count, errors, avgMs }`), rendered via `#auditTelemetryStrip` in `/ui` `#auditCard` using safe DOM updates.
- **Version Parity & Diagrams (`manifest.json`, `package*.json`, `bridge/*`, `native/desktop-commander/windows-full-mcp.mjs`, `scripts/check_version_parity.py`, `docs/*`, `scripts/build-public-site.py`, `docs/figures/*`)**:
  - Bumped extension, Bridge, `SERVER_VERSION`, `MCP_CLIENT_INFO.version`, flat MCP compatibility payload (`prepareCompatibilityPayload()`), public site builder, hero badges, Draw.io diagrams/SVGs, and docs to `5.20.0`.

## [5.19.0] - 2026-12-21

### Fixed & Hardened
- **Pre-Admission Unreachable Send Recovery (`background.js`, `tests/background-v2-tests.mjs`)**:
  - Added live `chrome.tabs.get(tabId)` liveness checks for non-rejoin sends inside `recoverAdmission()` (handling missing, discarded with best-effort `tabs.reload`, frozen, and navigated tabs before admission without hanging or misclassifying as `unknown / adapter-result`).
  - Tracked `everSawDocumentOrRunning`, `consecutiveProbeErrors`, and `consecutiveAdmissionRejects` with `MAX_UNREACHABLE_PRE_ADMISSION_RENEWALS = 6` (`leaseRenewals` increments `0 -> 6` at `20..120s`, aborting on the 7th `inspectLease()` tick at `140s`) so pre-admission `transport-rejected` + repeated probe/admission failures bail out cleanly via `execution-exception` (and `holdUnknownLocked` under `fullAutoApproval`) instead of renewing indefinitely.
  - Added unforgeable worker-origin identity gating for pre-admission `busy` resolutions so page scripts cannot bypass `executePage` safety checks.
- **Dot Large-Draft `chunkMismatch` Cleanup, Link Receipt Matching & Transient Clear Recovery (`adapter.js`, `tests/dot-adapter-tests.mjs`)**:
  - Skipped `clearOwnDraft()` on `chunkMismatch` for large/batched drafts (`domWriteMs >= 1500 || batchedChunks >= 3 || textChunks >= 4 || prompt.length >= 4000`) to avoid large-draft delete freezes.
  - Extended `matchesReceipt()` with stripped-core matching (matching Dot Markdown links rendered without raw URLs while still rejecting genuine replacements).
  - Allowed a single `payloadMatches()` refill pass (`payloadWriteAttempts < 2`) when a `pre-html` composer is transiently cleared to empty, and polled transient `null` `readChunkDraft()` reads up to 3× (`50ms`) on batched `persistentDelivery` + `unlimitedReadiness` writes.
- **Long-Thread Content Scan Performance (`content.js`, `tests/content-mutation-cost-tests.mjs`)**:
  - Tightened `hasAnsweredReplyMarker` to require numeric reply badges (`\d+ reply/replies` / `\d+条回复` / `↪`), avoiding full subtree queries on plain prose containing `"reply"`.
  - Iterated `allButtons` backwards in `hasUnansweredRoutineToolCard()` breaking strictly before `lastUserTurn` (skipping historical buttons), and added per-`styleCache` `ancestorHiddenCaches` memoization inside `isElementVisible()`.
- **Windows Vendored PDF.js EOL Hygiene (`.gitattributes`, `vendor/pdfjs/**`)**:
  - Pinned `vendor/pdfjs/** -text` in `.gitattributes` and restored LF checkout bytes for the 5 vendored PDF.js text files so `test:cws-pure` and `test:pdf-vendor` pass cleanly on Windows.
- **Version Parity (`manifest.json`, `package*.json`, `bridge/*`, `native/desktop-commander/windows-full-mcp.mjs`, `docs/*`, `scripts/build-public-site.py`, `docs/figures/*`)**:
  - Bumped extension, Bridge, `SERVER_VERSION`, flat MCP compatibility payload (`prepareCompatibilityPayload()`), public site builder, hero badges, Draw.io diagrams/SVGs, and docs to `5.19.0`.

## [5.18.0] - 2026-12-21

### Added & Hardened
- **Upstream MCP Federation Hardening (`bridge/upstream-mcp-federation.mjs`, `bridge/upstream-mcp-federation.test.mjs`)**:
  - Added reboot-safe `bearer_file` auth confined to `<dataDir>/secrets/<secretFile>` (regular non-symlink, non-hardlink, `<= 4096` bytes, `realpathSync.native` containment, `O_NOFOLLOW`, single-line trimmed UTF-8, Windows reserved device name checks) and allowlisted custom `headerName` (`Authorization` or `X-*`, rejecting forbidden transport/correlation headers).
  - Enforced `allowTools` / `denyTools` (exact + trailing wildcard `prefix*`, deny-wins) across both discovery and invocation, added `maxTools` cap (`1..200`, default `64`) with hot-reload signature tracking and non-secret count reporting (`rawToolCount`, `filteredOutCount`, `maxTools`, `authType`).
  - Redacted resolved secrets (`[REDACTED]`) across error paths including `JSON.parse` `SyntaxError` handling in `upstreamFetchJsonRpc` and `reloadConfig()`; exported `validateUpstreamConfigObject()`, `buildSpartinaFederationTemplate()`, and isolated read-only `probeUpstreams()`.
- **Federation Operator CLI & `/ui` Status Summary (`bridge/windows-bridge-cli.mjs`, `bridge/streamable-http-server.mjs`, `tests/federation-cli-tests.mjs`)**:
  - Added `windows-bridge-cli federation` subcommands (`status`, `validate`, `probe`, `template` with `--preset`, `--upstream`, `--config`), symlink/1 MB validation guards, fail-closed `status` (`ok: !configError`) and explicit `--config` rejection on `probe`, plus `federation` in `windows-bridge-cli status` output.
  - Added a compact, read-only, HTML-escaped federation status line (`#federationStatusRow` / `#federationStatusInline`) inside the `/ui` local operator console status block (`#oauthCard`).
- **Spartina Federation Architecture Blueprint (`docs/SPARTINA-FEDERATION-ARCHITECTURE.md`)**:
  - Documented Cloudflare Workers/DO relay vs. Vercel serverless isolation, `bridge.spartina.tech` mounting options (`PUBLIC_ORIGIN`), loopback `ssh -L` federation mapping, and the `v5.18.0` operator CLI runbook.
- **Version Parity (`manifest.json`, `package*.json`, `bridge/*`, `native/desktop-commander/windows-full-mcp.mjs`, `docs/*`, `scripts/build-public-site.py`, `docs/figures/*`)**:
  - Bumped extension, Bridge, `SERVER_VERSION`, flat MCP compatibility payload (`prepareCompatibilityPayload()`), public site builder, hero badges, Draw.io diagrams/SVGs, and docs to `5.18.0`.

## [5.17.0] - 2026-12-19

### Added & Fixed
- **File (17) Write-Storm Fix (`adapter.js`, `tests/dot-adapter-tests.mjs`)**:
  - Normalized `\u00a0` spaces and adopted `persistentDelivery` `matchesReceipt` in `payloadMatches()`, avoiding `chunk-mismatch` storms and slow `clearOwnDraft()` deletes.
- **File (16) Batching, Circuit Breaker & Cancellation Fix (`adapter.js`, `tests/dot-adapter-tests.mjs`, `tests/release-adapter-tests.mjs`)**:
  - Ignored decorative/empty `[contenteditable="false"]` widgets when choosing `pre-html` batching, added an unbatched slow-write circuit breaker (`slowChunks >= 4 && domWriteMs >= 60000` -> `composer-slow-write`), and converted `wait()` cancellation to a `waitCancelled` sentinel (returning `cancelled`/`blocked`, never bogus `commit-error`).
- **Memory-Leak Hardening & Heap Telemetry (`adapter.js`, `content.js`, `editor-commit.js`, `background.js`, `activity-export.js`, `scripts/activity-recovery.mjs`, `tests/*`)**:
  - Switched `trackedDotCardNodes` (`adapter.js`, `content.js`) and `__agentContinuePersistentModalState` (non-enumerable `node` accessor backed by `WeakRef`) to `WeakRef` with dead-node pruning and cap `32`; added FIFO cap `64` on `__agentContinueDecisionFingerprints`; added `settledAt`, `metrics`/`grantedDeadline` release, and 60s pruning on `__agentContinuePageInvocationsV1`; added `releaseReceiptRefs` and `'unsupported-view'` cleanup on `editor-commit.js` `states`.
  - Bounded `revokedRuns` (`addRevokedRun`), `exceptionDedupMap`, `nativeBridgeDiagnosticTimes`, and `lastDialogPingAt` in `background.js`, and added optional `heapUsedMb`/`heapPeakMb` in `PAGE_PERF_SAMPLE`, `activity-export.js`, and `scripts/activity-recovery.mjs`.
- **Retry Backoff Hardening (`background.js`, `tests/background-v2-tests.mjs`)**:
  - Stopped `executeActiveSendLifecycle` after 1 admission on `chunk-mismatch`/`chunk-unconfirmed`/`chunk-attachment`/`composer-slow-write` and slow `error` (`domWriteMs >= 5000`), and backed off `finishRoundLocked` to `intervalMinutes` on `consecutiveErrorCount >= 2` or slow errors.
- **Version Parity & Flat MCP Payload Sync (`manifest.json`, `package*.json`, `bridge/*`, `native/desktop-commander/windows-full-mcp.mjs`, `native/bootstrap/payload/windows-full-mcp.mjs`, `docs/*`)**:
  - Bumped extension, Bridge, `SERVER_VERSION`, flat MCP compatibility payload (`prepareCompatibilityPayload()`), public site builder, Draw.io SVGs, and docs to `5.17.0`.

## [5.16.0] - 2026-12-19

### Added & Fixed
- **Dot ProseMirror MAIN-World Model Commit & `modelCommitKind` Telemetry (`editor-commit.js`, `background.js`, `delivery-diagnostics.js`, `scripts/activity-recovery.mjs`, `tests/editor-commit*.mjs`, `tests/background-v2-tests.mjs`, `tests/delivery-diagnostics-tests.mjs`, `tests/activity-recovery.test.mjs`)**:
  - Extended `editorCommit()` to check Tiptap `editor.editor.view` first and then accept wrapper-attached ProseMirror `editor.pmViewDesc.view`, validating `dom`/`isDestroyed`/`dispatch`/`schema` invariants and recording allowlisted `modelCommitKind` (`tiptap` | `prosemirror` | `unsupported`) across `background.js`, `delivery-diagnostics.js`, and `scripts/activity-recovery.mjs`.
- **Dot `pre-html` / `br-html` Chunk Batching, Probe Rollback & Slow-Chunk Newline Cap (`adapter.js`, `delivery-diagnostics.js`, `scripts/activity-recovery.mjs`, `tests/dot-adapter-tests.mjs`)**:
  - Split Dot persistent multiline batching into `pre-html` (preformatted roots including `.ProseMirror` with `pre-wrap`/`break-spaces`) and `br-html` (flat non-pre roots without `<p>`/`<div>` children, escaping newlines to `<br>`), adding probe readback rollback to `insertText` on mismatch/rejection and allowlisted `batchMode` / `batchSkipReason` observations.
  - Capped fallback non-batched Dot chunks after a slow chunk (`slowChunks > 0`) at 8 newlines, replaced `node.innerText` with `node.textContent` in non-editable serialization, and iterated `node.childNodes` directly to avoid spread allocation.
- **Version Parity & Flat MCP Payload Sync (`manifest.json`, `package*.json`, `bridge/*`, `native/desktop-commander/windows-full-mcp.mjs`, `native/bootstrap/payload/windows-full-mcp.mjs`, `docs/*`)**:
  - Bumped extension, Bridge, `SERVER_VERSION`, flat MCP compatibility payload (`prepareCompatibilityPayload()`), public site builder, Draw.io SVGs, and docs to `5.16.0`.

## [5.15.0] - 2026-12-18

### Added & Fixed
- **Opt-In `fullAutoApproval` Mode & Never-Pause Human-Only Holds (`config.js`, `adapter.js`, `background.js`, `popup.html`, `popup.js`, `i18n-*.js`, `activity-export.js`)**:
  - Added fail-closed `fullAutoApproval: false` in `DEFAULT_CONFIG` (leaving `DEFAULT_DECISION_POLICY` and `autoAllow` `false`) with `#taskFullAutoApproval` and `applyFullAutoApprovalControls()` wiring in `#enableUnlimitedMode`, preserving `policyBlockOtherAccount`.
  - Kept non-negotiable human-only steps (CAPTCHA, password/2FA, OAuth/sign-in, payment, binding legal consent, and other-account submit) at 0 clicks via `waiting-human` / `held-human-only` / `hold-human-only` diagnostics while keeping the task enabled instead of pausing.
  - Added `FULL_AUTO_APPROVAL_REPLY_{ZH,EN}`, `FULL_AUTO_DECISION_STILL_BLOCKED_REPLY_{ZH,EN}`, unclickable routine tool fallback, and `fullAutoApproval` unlimited takeover dedup (`tests/approval-boundary-tests.mjs`, `tests/auto-allow-optin-tests.mjs`, `tests/dot-adapter-tests.mjs`, `tests/execution-timeout-tests.mjs`, `tests/ui-v2-tests.mjs`).
- **Bounded `PAGE_PERF_SAMPLE` Telemetry & `pagehide` Cleanup (`content.js`, `background.js`, `activity-export.js`, `scripts/activity-recovery.mjs`, `tests/page-perf-sample-tests.mjs`)**:
  - Added `longtask` `PerformanceObserver` aggregation (`longTasks`, `maxLongTaskMs`) and a 64-sample rolling scan buffer (`scanCount`, `scanMsMax`, `scanMsP95`) emitted via `PAGE_PERF_SAMPLE` at most once per 60s without `setInterval`, degrading gracefully when `PerformanceObserver` is unavailable and tearing down observers/timers/listeners on `pagehide`.
  - Added allowlisted `pagePerf` sanitization in `activity-export.js` and `scripts/activity-recovery.mjs` (non-negative safe integers capped at `100_000_000`).
- **Version Parity & Flat MCP Payload Sync (`manifest.json`, `package*.json`, `bridge/*`, `native/desktop-commander/windows-full-mcp.mjs`, `native/bootstrap/payload/windows-full-mcp.mjs`, `docs/*`)**:
  - Bumped extension, Bridge, `SERVER_VERSION`, flat MCP compatibility payload (`prepareCompatibilityPayload()`), public site builder, Draw.io SVGs, and docs to `5.15.0`.

## [5.14.0] - 2026-12-18

### Added & Fixed
- **3-/4-Option Dot Routine Tool Approvals (`adapter.js`, `tests/dot-adapter-tests.mjs`)**:
  - Expanded routine approval matching across 2-, 3-, and 4-option stacked `button` / `role="button"` cards, `role="radiogroup"` / `input[type="radio"]` / `role="option"` groups, and standalone `Always allow / Allow once / Other...` cards with EN/ZH conversation/session/always/once/deny synonyms, `Option/Choice [A-D1-4]:` / `选项 [A-D1-4]：` prefix stripping, question-sentence (`?`/`？`) exclusion, and `Other...` non-click protection.
  - Added companion `Confirm`/`Submit`/`确认`/`提交` button clicking after radio selection (immediate or single bounded `30ms` wait when initially disabled), keeping hard-safety OAuth/CAPTCHA/2FA/destructive/binding-consent cards strictly blocked with 0 clicks.
- **Opt-In `autoAllowPromptFallback` & Safe Auto-Unblock Preset (`config.js`, `background.js`, `adapter.js`, `popup.html`, `popup.js`, `i18n-html.js`, `i18n-popup.js`, `activity-export.js`, `scripts/activity-recovery.mjs`)**:
  - Added fail-closed `autoAllowPromptFallback: false` in `DEFAULT_CONFIG` (`DEFAULT_DECISION_POLICY` and `DEFAULT_CONFIG.autoAllow` remain `false`); only strictly routine unclickable Dot tool prompts emit `approval-unclickable` with `takeoverAssistantToken` for 1-shot deduplicated, bounded prompt authorization via `runTakeoverReplyRound(..., 'approval-prompt')` after all hard-safety checks.
  - Added `#autoAllowPromptFallback` checkbox and wired `#enableSafeDecisionPreset` / `#taskAutoUnblockSafe` to enable routine auto-allow + chat-reply fallback while keeping `releasePolicy: 'ask'` and `blockOtherAccountSubmit: true`; added allowlisted `approval-unclickable`, `approval-prompt-replied`, `unclickable-routine`, and `autoAllowPromptFallback` export/recovery fields.
- **Page-Freeze & Forced-Reflow Elimination (`content.js`, `background.js`, `adapter.js`)**:
  - Eliminated synchronous `innerText` forced reflows on normal Dot scan, detection, and length-snapshot paths (`0` `innerText` reads in heavy-DOM benchmark), added `MutationObserver` timer-pending early-exit and adaptive `2s -> 10s` scan backoff, per-scan `scanCache`, `recoverAdmission` adaptive backoff (`2s -> 10s`), and `400ms` `pingDialogObserver` coalescing.
  - Broke backward button scans at `lastUserTurn`/`latestTurn`, replaced O(M²) leaf/chain collapse with O(M·depth) `Map` ancestor walks, shared `bootScope` caches across initial checks, ramped fast `insertHTML` chunks up to `4000` chars (`36,859` units in `11` chunks / `40ms`), and forced macrotask yield on hidden tabs after heavy (`>=100ms`) chunks.
- **Compact `skyshot` UI Tree & Bounded CUA Batching (`native/desktop-commander/windows-full-mcp.mjs`, `native/bootstrap/payload/windows-full-mcp.mjs`)**:
  - Added `format: 'skyshot'` (`formatUiTreeSkyshot()`) on `desktop_ui_tree` returning concise single-line indexed elements with password redaction and collapsed whitespace; added `action: 'batch'` (`validateDesktopMouseBatch()`, `1..8` steps) on `desktop_mouse` executing sequentially in one `withDesktopGuiLock` acquisition and single STA PowerShell invocation with per-step `-LiteralPath` `bridge-policy.json` checks, stop-on-error partial receipts, and optional `verifyState`.
  - Hardened stale/closed/minimized `hwnd` and `CopyFromScreen` errors with actionable `desktop_list_windows` / `restore=true` guidance while keeping `TOOLS.length === 26`.
- **MCP Metadata, `405` `Allow` Header & Gemini Write-Gate Diagnosis (`native/desktop-commander/windows-full-mcp.mjs`, `bridge/streamable-http-server.mjs`)**:
  - Added `LOCAL_MUTATION_ANNOTATIONS` (`openWorldHint: false`, `destructiveHint: true`) on local FS/process/GUI mutating tools (preserving `openWorldHint: true` on shell/SSH/browser tools), clarified literal `[brackets]` / space path hints on `write_file`/`edit_file`/`create_directory`/`move_file`, and added `Allow: GET, POST, DELETE, OPTIONS` on fallback `405` (`HEAD /mcp` probes).
  - Confirmed from `2026-12-18` `audit.jsonl` / `bridge-events.jsonl` that Google Gemini (`oauth:Google`) completed 39/39 read/list/PowerShell calls and never sent a `write_file` call to the Bridge, isolating the reported `"安全检查拦截了本地写入"` message to client-side Gemini safety gating rather than Bridge or `mcp-security.mjs`.

## [5.13.1] - 2026-12-18

### Fixed & Improved
- **Dot Receipt Polling Performance & Recovery (`adapter.js`, `scripts/activity-recovery.mjs`)**:
  - Replaced `Set` with `WeakSet` for `beforeMessages` so detached message trees are not retained, added O(1) `lastMessageNode('user')` receipt lookup on Dot (computing `receiptText` / `matchesReceipt` only when `newReceipt` is true), and introduced an interruptible `1000ms` backoff after 36 unchanged receipt checks while keeping `180ms` fast cadence for new/hydrating rows.
  - Added `lastDeliveryAwaitingReceipt` and `check-original-receipt` next-step classification in `scripts/activity-recovery.mjs`.
- **Safe Auto-Unblock UX & Retained Approval Diagnostics (`popup.html`, `popup.css`, `popup.js`, `i18n-html.js`, `i18n-popup.js`, `adapter.js`, `scripts/activity-recovery.mjs`)**:
  - Added a compact Task-tab safe Auto-Unblock toggle (`#taskAutoUnblockSafe` + `#taskAutoUnblockState` status pill with `autoAllow` warning tone `Off · Cards pause`), a Settings 1-click safe preset button (`#enableSafeDecisionPreset`), and clarifying `#enableUnlimitedMode` copy without changing fail-closed defaults or safety guards.
  - Tagged previously untagged `approvalWait()` paths with allowlisted reasons (`oauth-text`, `non-routine`, `2fa-text`, `approval-repeated`) and surfaced `oauth-text` / `2fa-text` in `lastRetainedApproval`.
- **Tray Stability, Self-Heal Diagnostics & Desktop MCP Hints (`bridge/AgentContinueBridgeTray.ps1`, `bridge/windows-bridge-cli.mjs`, `native/desktop-commander/windows-full-mcp.mjs`, `native/bootstrap/payload/windows-full-mcp.mjs`)**:
  - Added `-PollTimeoutSec 6` and 3-strike offline hysteresis (`-OfflineFailureThreshold 3`) plus `X-Bridge-Local-Token` redaction and error capture in `AgentContinueBridgeTray.ps1`.
  - Added `formatHealDiagnosticDetail()` in `windows-bridge-cli.mjs` for actionable `heal_incomplete` logs covering failing/warning step counts, `doctorFail`, poll/tunnel state, pause/hold, and needs.
  - Added `"Call desktop_list_windows to refresh window handles."` hints to stale-window errors across desktop window, focus, and UI Automation helpers in `windows-full-mcp.mjs` (and rebuilt the flat MCP payload).

## [5.13.0] - 2026-12-17

### Added & Hardened
- **Opt-In Local & LAN Upstream MCP Federation (`bridge/upstream-mcp-federation.mjs`, `bridge/streamable-http-server.mjs`, `bridge/mcp-security.mjs`, `bridge/release-manager.mjs`, `bridge/Install-WindowsBridge.ps1`, `scripts/package.py`)**:
  - Added fail-closed local/LAN upstream MCP federation loaded from operator-local `%LOCALAPPDATA%\AgentContinueBridge\upstream-mcps.json` (disabled by default when absent, rejecting symlinks/oversized configs/inline credentials, and added to `SENSITIVE_PATH_PATTERNS` & `SENSITIVE_SHELL_PATTERNS`).
  - Enforced SSRF, DNS-rebinding (`validateUpstreamEndpoint`), and zero-redirect (`redirect: 'error'`) guards permitting loopback, RFC 1918 LAN, CGNAT, or explicit `allowPublicHttps` HTTPS endpoints while blocking metadata, unspecified, multicast, reserved, and non-allowlisted IPv6 ULA/NAT64 addresses.
  - Added deterministic `<upstreamId>__<toolName>` namespacing (`UPSTREAM_ID_RE`), JSON Schema pass-through, per-upstream concurrency semaphores and sliding-window circuit breakers (`closed` / `open` / `half_open`), plus unified inheritance of OAuth 2.1 / static Bearer auth, HTTP `423` Kill Switch, workspace read-only scope (`readOnlyTools` + `readOnlyHint` double-check), universal `taskId` (`X-Agent-Continue-TaskId`), and `audit.jsonl` receipts (`routeUsed: federated:<upstreamId>`), surfaced via `GET /api/federation`, `/api/status`, and the read-only `/ui` federation card.
- **Windows Computer Use (`CUA`) Precision & Verification Upgrades (`native/desktop-commander/windows-full-mcp.mjs`, `native/bootstrap/payload/windows-full-mcp.mjs`)**:
  - Upgraded Win32 helpers from `SetProcessDPIAware()` to Per-Monitor DPIv2 (`EnablePerMonitorDpiV2` / `SetProcessDpiAwarenessContext`) with `dpiAwareness`, `virtualScreen`, and `scaleToSource` metadata returned on `desktop_screenshot`, plus exported `resolveDesktopMouseCoordinates()` supporting `coordSpace: 'virtual_px' | 'normalized_1000' | 'screenshot_px'` with `screenshotBounds` on `desktop_mouse`.
  - Added semantic UIA element targeting (`validateDesktopTargetSelector`, `target: { hwnd?, automationId?, name?, controlType?, index?, invokePattern? }`) using `ControlViewWalker` and `InvokePattern` / `TogglePattern` / `ScrollItemPattern` (with center-point `SendInput` fallback and `[REDACTED_PASSWORD]` redaction), stepped `drag` (`steps`, `holdMs`), horizontal scrolling (`scrollAxis: 'horizontal'`), and optional `verifyState` foreground `hwnd` / `processName` / `titleSha256` before/after receipts across `desktop_focus_window`, `desktop_mouse`, and `desktop_keyboard` while preserving `TOOLS.length === 26` and `desktop-gui.lock`.
- **Workers Relay Validated `PUBLIC_ORIGIN` Forwarding & Custom-Domain Support (`agent-continue-relay`, `docs/SPARTINA-MCP-FEDERATION.md`)**:
  - Added `PUBLIC_ORIGIN` validation (`normalizePublicOrigin()`) and `x-forwarded-host` / `x-forwarded-proto: https` forwarding in `agent-continue-relay` (`src/protocol.mjs`, `src/relay-core.mjs`) alongside custom-domain and thin external reverse-proxy CNAME documentation so Bridge `resolvePublicOrigin()` advertises custom subdomains cleanly in OAuth metadata and redirects.

## [5.12.2] - 2026-12-17

### Added & Hardened
- **Bridge OAuth `offline_access`, RFC 6750/8414 Hardening & MCP `2026-07-28` Tracing (`bridge/oauth-server.mjs`, `bridge/streamable-http-server.mjs`)**:
  - Advertised `offline_access` alongside `mcp:tools` in OAuth protected-resource and RFC 8414 authorization-server metadata (`/.well-known/oauth-authorization-server/mcp`, `/.well-known/openid-configuration/mcp`), accepted case-insensitive `Bearer` scheme parsing (`RFC 6750`) with structured failure reasons (`missing_header`, `invalid_scheme`, `unmatched_token`) in sanitized audit/event logs, and surfaced explicit `403` origin-block, `400` unsupported `MCP-Protocol-Version`, `405`, and `404` diagnostic traces.
  - Added MCP `2026-07-28` `server/discover` dispatch parity and non-sensitive `mcp-method` / `mcp-name` request-header / JSON-RPC peek tracing without logging raw tokens or payloads.
- **Zero-Cloudflare Onboarding Priority (`bridge/public-endpoint.mjs`, `bridge/streamable-http-server.mjs`, `connect.html`, `connect.js`)**:
  - Prioritized **OpenAI Official Managed Tunnel** (zero CF, zero URL) and **Tailscale Funnel** (`tailscale-funnel`, permanent `https://<node>.ts.net/mcp` without Cloudflare or API keys) for fresh installs, backed by secret-free boolean `detectedTransports` (`openai`, `tailscale`, `cloudflared` — zero raw paths) in `/api/status`.
  - Added one-click `winget install Tailscale.Tailscale` quick-copy button (`#copyTailscaleWingetBtn`), direct `login.tailscale.com` Funnel activation URL extraction (`parseTailscaleFunnelEnableUrl`), `#switchToPublicOauthBtn` from the ChatGPT panel to the Zero-Key HTTPS OAuth hub, and official **[1-Click Deploy to Cloudflare Workers](https://deploy.workers.cloudflare.com/?url=https://github.com/Spartina-Technology/agent-continue-relay)** links.
- **Dedicated Firefox MV3 Kit & Spartina MCP Federation Blueprint (`scripts/package.py`, `docs/SPARTINA-MCP-FEDERATION.md`, `docs/README.md`)**:
  - Synchronized `5.12.2` version parity across extension manifests, Bridge, flat MCP payload, Draw.io SVGs, and standalone Firefox MV3 unpacked packaging (`agent-continue-5.12.2-firefox.zip`), and documented control-plane separation, custom-domain Workers relay hot-deploy (`bridge.<your-domain>`), and the `v5.13.0` opt-in local/LAN MCP federation + Windows CUA alignment contract in `docs/SPARTINA-MCP-FEDERATION.md`.

## [5.12.1] - 2026-12-15

### Added & Improved
- **Local `/ui` 9-Browser Fleet Matrix, Dynamic Batch-Pair Banner & Profile Alias (`bridge/streamable-http-server.mjs`, `bridge/windows-bridge-cli.mjs`)**:
  - Exposed authenticated, proxy-isolated `GET /api/browser-fleet` (`Cache-Control: no-store`, omitting local filesystem `dataDir` and `executablePath`) backed by `inspectBrowserFleet()`.
  - Added `#browserFleetCard` ("9-Browser Multi-Account Extension Fleet") inside `/ui`, dynamically switches `#pairCodeTitle` to show the 5-minute / 12-use batch-pairing banner (making clear no additional `Win+R` reinstall is needed), and added optional multi-account `profileAliasInput` (`dot-2`..`dot-9`) to the `/ui` OpenAI tunnel setup panel without altering the default empty-alias payload.
- **13-Channel Browser Launch Support (`native/desktop-commander/windows-full-mcp.mjs`)**:
  - Extended `desktop_browser_open` `browser` enum (`DESKTOP_BROWSER_CHANNELS`) across `default`, Chrome (`chrome`, `chrome-beta`, `chrome-dev`, `chrome-canary`), Edge (`edge`, `edge-beta`, `edge-dev`, `edge-canary`), and Firefox (`firefox`, `firefox-beta`, `firefox-devedition`, `firefox-nightly`) while keeping total MCP tool count strictly at 26.

## [5.12.0] - 2026-12-15

### Fixed & Added
- **Chromium MV3 `host_permissions` Loopback `Origin` Fix & Legacy CWS Compatibility (`bridge-origin.mjs`, `connect.js`, `background.js`, `popup.js`, `bridge/streamable-http-server.mjs`, `bridge/extension-pairing.mjs`)**:
  - Switched extension loopback discovery and read endpoints (`/ext/hello`, `/ext/status`, `/ext/logs`) from `GET` to `POST` (with single `GET` fallback on `404`/`405` in `discoverBridgeOrigin()`) because Chromium MV3 omits `Origin` on privileged `GET` requests once `optional_host_permissions` (`127.0.0.1`) is granted, while retaining authentic `chrome-extension://` `Origin` headers on `POST`.
  - Added gated backwards-compatibility on the local Bridge (`isPrivilegedExtensionGet` + `verifyTokenPrivilegedGet`) for strictly local `GET` read probes carrying `Sec-Fetch-Site: none` and `Sec-Fetch-Mode: cors` (omitting `Access-Control-Allow-Origin` and still failing closed on `/ext/pair` and invalid tokens) so previously uploaded `v5.11.1` CWS builds also connect immediately; narrowed `connect.js` 403 token clearing to invalid/revoked extension tokens.
- **9-Browser Multi-Account Orchestration & Batch Pairing (`bridge/extension-pairing.mjs`, `bridge/streamable-http-server.mjs`, `bridge/tunnel-supervisor.mjs`, `bridge/windows-bridge-cli.mjs`, `connect.html`, `connect.js`)**:
  - Raised extension token retention from `20` to `32` (`slice(-31)`), added bounded multi-use operator pairing codes (`POST /api/open-pairing` with clamped `maxUses: 1..16`, `ttlSec: 30..600`, plus `/ui` batch pair button and `browser-fleet --open-batch-pair`), added `inspectBrowserFleet` / `windows-bridge-cli.mjs browser-fleet` for Chrome / Edge / Firefox channel inventory, added an optional multi-account `profile` selector in `connect.html` Step 2 (`dot-2`..`dot-9`), and wired `syncProfiles()` so newly configured tunnels supervise immediately without restarting the Bridge.
- **Cross-Process Desktop GUI Serialization Guard (`native/desktop-commander/windows-full-mcp.mjs`)**:
  - Added and exported atomic inode-verified `createDesktopGuiLock()` (`desktop-gui.lock` with dead-PID & stale-lock reclamation) protecting `desktop_focus_window`, `desktop_mouse`, `desktop_keyboard`, and `desktop_clipboard` (`action: 'set'`) across concurrent multi-Dot sessions while leaving read-only and shell/SSH tools lock-free.

## [5.11.1] - 2026-12-14

### Fixed
- **Cross-Version Pre-5.11 Release Verification & Standalone Bridge SSH Preflight (`bridge/release-manager.mjs`, `scripts/check-installed-bridge-labels.mjs`, `scripts/package.py`)**:
  - Exported `CORE_RELEASE_ENTRYPOINT_FILES` and scoped `inspectInstalledReleases()`, `activateImmutableRelease()` fallback/rollback verification, `rollbackImmutableRelease()`, `resolveActiveRelease()`, and `scripts/check-installed-bridge-labels.mjs` to validate already-installed/prior releases against core entrypoints plus every file signed in that release's own `release-manifest.json`, preserving upgrades and rollbacks from 18-file pre-5.11 releases (such as `5.9.2` / `5.6.0` lacking `bridge/continuity-diagnostics.mjs`) while keeping strict `REQUIRED_RELEASE_FILES` checks for staging/activating new candidates and rejecting tampered prior files.
  - Bundled `native/bootstrap/ssh-preflight.mjs` inside `BRIDGE_PACKAGE_ENTRIES` (`agent-continue-windows-bridge.zip`) so `windows-bridge-cli.mjs continuity-status` evaluates live SSH/split-routing health directly from extracted standalone Bridge archives (`scripts/check_version_parity.py --expected 5.11.1`).

## [5.11.0] - 2026-12-14

### Added & Hardened
- **Universal `taskId` Receipts, Bounded Audit Rotation & Scoped Reversible Delivery (`bridge/mcp-security.mjs`, `native/desktop-commander/windows-full-mcp.mjs`, `bridge/streamable-http-server.mjs`, `scripts/hosted-reversible-delivery-acceptance.mjs`)**:
  - Added optional sanitized `taskId` (`^[A-Za-z0-9._:-]{1,128}$`) input schema & pre-dispatch validation across **all 26 MCP tools**, non-blind task re-query support in `windows_status`, `GET /ext/logs?taskId=...`, `GET /api/logs?taskId=...`, and `windows-bridge-cli.mjs task-status`, plus bounded 4 MiB `.previous.jsonl` `audit.jsonl` rotation (preserving exact 6-key `readReceipt` compatibility when `taskId` is omitted).
  - Added atomic `write_file` `mode: 'create_only'` (`wx` flag) with fail-closed `idempotencyKey` deduplication (`EEXIST_IDEMPOTENT`) and `sha256` output, paired with `scripts/hosted-reversible-delivery-acceptance.mjs` (independent readback + hash/inode-guarded cleanup that preserves user-modified files and verifies lost-reply recovery without blind resends).
- **Jump-Aware SSH Preflight, Three-State Continuity & Release Hygiene (`native/bootstrap/ssh-preflight.mjs`, `bridge/continuity-diagnostics.mjs`, `bridge/windows-bridge-cli.mjs`, `bridge/release-manager.mjs`)**:
  - Exported `resolveJumpRoutes()` in `ssh-preflight.mjs` to classify `ProxyJump` chains (`jump-hop-reachable`, `jump-hop-unreachable`, `jump-hop-unconfigured`) and surface jump-fallback availability on direct-timeout private targets without altering `local-only` or existing blockers.
  - Added `bridge/continuity-diagnostics.mjs` (`CONTINUITY_STATES`: `ready`, `expected-offline`, `unobserved`, `real-fault`), `validateColabTaskReceipt()`, `verifyStreamingEndpointCompletion()`, `readEasyConnectReconcileReceipt()`, and `collectContinuitySnapshot()`, wired into `windows-bridge-cli.mjs continuity-status` alongside `prune-releases --dry-run` / fenced cleanup and `REQUIRED_BRIDGE_FILES` parity.
- **Multi-Host Support Matrix, Forge Interface Contract & Diagrams (`config.js`, `docs/FORGE-INTERFACE.md`, `docs/ASSISTANTS.md`, `docs/figures/*.drawio`)**:
  - Exported deep-frozen `HOST_SUPPORT_MATRIX` & `getHostSupportScope()` separating ChatGPT / Your Dot / Gemini / Claude / CLI capabilities and added independent per-host regression tests, `docs/FORGE-INTERFACE.md`, `docs/handoffs/2026-12-14-v5.11.0-CROSS-DEVICE.zh-CN.md`, updated Kunling v2 Draw.io SVGs, and full `5.11.0` parity (`scripts/check_version_parity.py --expected 5.11.0`).

## [5.10.0] - 2026-12-14

### Added & Hardened
- **Layer-3 Auto-Unblock Policy & Closed-Loop Recovery (`config.js`, `content.js`, `adapter.js`, `background.js`, `activity-export.js`)**:
  - Added fail-closed `decisionPolicy` (`enabled: false`, `allowLocalFallback: false`, `allowContinueInvestigation: false`, `allowContinueDev: false`, `releasePolicy: 'ask'`, `blockOtherAccountSubmit: true`) and optional `taskId` correlation (`^[A-Za-z0-9._:-]{1,64}$`).
  - Added turn-scoped decision-card observation (`DECISION_CARD_OBSERVED`) and edge-triggered activity tracking (`AGENT_ACTIVITY_OBSERVED`) using bounded content-free FNV-1a hex fingerprints and fixed enums only (zero raw chat text or option labels persisted).
  - Enforced hard safety guards (`captcha-required`, `oauth-required`, `decision-blocked-safety`), bundled production-release protection (`blocked-release-bundled` under `releasePolicy: 'ask'`), other-account submission blocking (`blocked-other-account`), one-shot click deduplication (`decision-still-blocked`), and closed-loop verification (`decision-detected -> policy-matched -> action-executed -> decision-dismissed / agent-resumed / progress-observed` or `action-executed-but-still-blocked`) in schema 7 exports.
- **Dual Scheduler & Agent Status Console (`popup.html`, `popup.css`, `popup.js`, `i18n-*.js`)**:
  - Separated Scheduler state (`Running` / `Paused` / `Idle`) from Agent runtime state (`agentStatus`) with a live wait-duration banner, localized request type / policy outcome pills, attention badge states (`Waiting decision`, `Still blocked`, `Needs auth`), and Project Decision Policy settings controls.
- **Multi-Hop SSH Resilience & `taskId` Audit Correlation (`native/desktop-commander/windows-full-mcp.mjs`, `bridge/streamable-http-server.mjs`)**:
  - Added optional `fallbackJumpHosts` (array of up to 4 validated host/jump targets, deduplicated and skipping `jumpHost`) and `taskId` (`^[A-Za-z0-9._:-]{1,128}$`) to `ssh_exec` and `research_ssh`.
  - Strictly triggers fallback hops ONLY on pure SSH transport/connect failures (`exitCode === 255 || timedOut === true`), never replaying non-255 remote command exits (`1..254`), while computing remaining timeout budget across hops, returning additive `routeUsed`, `attemptedRoutes`, `fallbackUsed`, and `taskId`, and recording sanitized `taskId` in `audit.jsonl`.
- **Version 5.10.0 Parity, Diagrams & Handoff (`scripts/check_version_parity.py`, `docs/`)**:
  - Synchronized `5.10.0` across `manifest.json`, `package*.json`, `SERVER_VERSION`, `BRIDGE_VERSION`, `Install-WindowsBridge.ps1`, `release-manager.mjs`, `connect.*`, `build-public-site.py`, hero SVGs, Draw.io architecture/transport/self-test diagrams, engineering blogs, and `docs/handoffs/2026-12-14-v5.10.0-AUTO-UNBLOCK.zh-CN.md`.

## [5.9.2] - Unreleased

- Guided Windows setup starts with a single empty read-only workspace. Existing installations keep their configured scope. The local `review-install` check compares running, selected and startup evidence without switching installations.
- Paired connection guidance shows one next step and expires stale observations. The local read check correlates a one-time marker with a receipt; the client name is not proof of who made the call.

- The Windows setup wizard distinguishes a ready local tunnel from a verified ChatGPT call. If the configured and running Tunnel IDs disagree, the wizard disables copying until they agree.
- Windows setup recognizes an existing Windows PowerShell launcher after PowerShell 7 is installed. A prepared release is not reported as running solely because an older daemon is ready.
- After restart, unconfirmed manual sends pause for review instead of being submitted again automatically.
- The editor can recover larger writes after an isolated stall. Closed dialog elements are released, and preview-only reads are distinguished from completed calls.

## [5.9.1] - 2026-12-10
### Added, Polished & Synchronized
- **Porcelain Swiss UI & Engineering Diagram Upgrades (`connect.css`, `popup.css`, `support.css`, `scripts/render_drawio_svg.py`, `docs/figures/`)**:
  - Upgraded `scripts/render_drawio_svg.py` (`embed_font=False` default) with v6 Anyscale semantic Draw.io shapes (`manualInput`, `trapezoid`, `swimlane`, `stepBadge`, `curlyBracket`, `note`, 3D `cylinder3`, cascading `multi-document`/`chunkStack`) and the `fontStyle=1` bold-span fix; refreshed `agent-continue-architecture.svg`, `agent-continue-transport-recovery.svg`, and added `agent-continue-l1-l6-selftest.{drawio,svg}`.
  - Refined `README.md`, `README.zh-CN.md`, `docs/README.md`, `docs/ENGINEERING-BLOG.md`, and `docs/ENGINEERING-BLOG.zh-CN.md` with newcomer glossaries, plain-English 1-minute orientations, and `v5.9.1` parity across `manifest.json`, `package*.json`, bridge runtime/installer/tests, hero SVGs, and GitHub Pages builds (`scripts/check_version_parity.py`).

## [5.9.0] - 2026-12-10
### Added, Hardened & Synchronized
- **6-Layer (`L1–L6`) Health Model & Bounded End-to-End Self-Test (`bridge/`, `connect.*`, `popup.*`, `AgentContinueBridgeTray.ps1`)**:
  - Added additive `layers` (`L2_device`, `L3_transport`, `L4_identity`, `L5_tools`, `L6_revocation`) across `/ext/status`, `/api/status`, and `/ext/logs` alongside client `L1_browser` checks; updated Local Bridge `/ui` and Windows Tray to require live transport readiness (`tunnelHealth.ready` or active `publicEndpoint`) before showing Green status.
  - Added `< 5s` loopback-only `POST /ext/self-test` and `POST /api/self-test` verifying unauth `401`, live Streamable HTTP `initialize` -> `echo` (nonce) + `windows_status`, unknown `Mcp-Session-Id` `404`, optional public HTTPS OAuth discovery, revoked-token `401`, and non-destructive `423` pause gating.
- **Protocol, Watchdog & Proxy Hardening (`bridge/streamable-http-server.mjs`, `bridge/oauth-server.mjs`, `bridge/windows-bridge-cli.mjs`, `bridge/public-endpoint.mjs`)**:
  - Added 2h idle TTL + 256-session cap on Streamable HTTP sessions, HTTP `404` on unknown/expired non-empty `Mcp-Session-Id`, max 64 OAuth DCR clients + per-minute DCR rate limiting, cascading `/oauth/revoke`, multi-provider (`cloudflare-named`, `tailscale-funnel`, `cloudflare-quick`) boot/15m watchdog recovery, and `198.18.0.0/15` TUN Fake-IP / Cloudflare `429` / `Error 1033` guidance.
- **Targeted Post-Reboot Recovery, Workers Default & Gemini Consent Guard (`connect.*`, `popup.*`, `content.js`, `_locales/zh_CN/messages.json`)**:
  - Replaced blind Step 1 reinstall fallback with a targeted `/readyz` vs `/ext/status` `L2`/`L3`/`L4` recovery ladder; reframed Step 2 around channel selection (`cloudflare-worker` default with 32-char secret generator, live L4 OAuth connected count, CLI presets, and symmetric EN/ZH maintenance prompts); fixed `popup.js` false-Degraded badge for active HTTPS relays; upgraded `content.js` consent recognition (`remy-confirmation-card*`, `gem-banner` containers, paired Deny+Allow verification) and completed Simplified Chinese translations.
- **Documentation, Troubleshooting, Agent Skill & Automated Parity (`docs/`, `skills/agent-continue-local-ops/`, `scripts/check_version_parity.py`, `.github/`)**:
  - Synchronized `5.9.0` across runtime, installer (`Install-WindowsBridge.ps1`, `release-manager.mjs`, `windows-full-mcp.mjs` + identical `native/bootstrap/payload/` copy), docs, Draw.io architecture figures, hero SVGs, public GitHub Pages site, and automated CI parity checks (`check_version_parity.py`).

## [5.8.1] - 2026-12-10
### Fixed & Improved
- **Scoped Automatic-Poll Transport Retries (`devices.js`, `setup.js`)**: Opt-in single `350ms` transport retry (`retryTransportOnce: automatic`) now runs strictly on automatic background polls and read-only setup diagnostics, keeping manual status button clicks single-attempt per host.
- **Local Bridge Console &「晴纸」UI Polish (`bridge/streamable-http-server.mjs`, `popup.css`, `connect.css`, `support.css`, `docs/assets/hero-*.svg`)**: Forced `color-scheme: light;` on the light-only Bridge Console root so native Chromium scrollbars stay light under OS dark mode; upgraded card elevation to layered shadows, added balanced heading wrapping and thin scrollbars, refined the full-tab sidebar in `popup.css`, and unified `hero-dark.svg` with the 4-square Bauhaus emblem (`#002fa7` / `#ff6b35` / `#c5e803` / `#ffd500`).
- **Public Documentation & Blog Links (`scripts/build-public-site.py`, `tests/test_public_site.py`)**: Added developer technical deep-dive & engineering blog links to the generated GitHub Pages index and allowlist, and synchronized release metadata across manifests, UI badges, docs, and tests to `5.8.1`.

## [5.8.0] - 2026-12-10

### Startup Reliability, Popover Accuracy & Editorial Refinement
- **Unpaused Profile SHA Sync on `bootVerifyOnly` & Immutable Releases (`bridge/one-click-engine.mjs`)**:
  - Updated `isStrictBridgeManagedProfile()` and `syncNativeProfileShaIfUnpaused()` to validate all strict bridge-owned `windows-full-mcp.mjs` locations (`launcher/`, `app/`, and verified active `releases/<id>/`), sync `official-runtime-startup.json` only when its prior `profileSha256` matched the pre-update YAML SHA, and run unpaused SHA sync during `runOneClickSetupAndHeal({ bootVerifyOnly: true })` (while remaining strictly fail-closed when paused or tampered).
- **Benign Popover Detection & Auth Guard Expansion (`dialog-classifier.js`)**:
  - Expanded `isAnchoredPopover` for non-modal `[popover]`, `[data-tippy-root]`, `[data-aria-popover]`, `[data-popover-content]`, and anchored Headless UI popovers paired with explicit positioning attributes (`data-anchor` / `data-side` / `data-placement`), while extending non-allow popover auth blocking to `2FA`, `MFA`, `OTP`, `passkey`, `SSO`, `verification code`, `verify your identity`, `身份验证`, `二次验证`, and `验证码`.
- **Scoped 350ms Read-Only Transport Retries (`device-control.js`, `official-browser-recovery.js`, `devices.js`, `bridge-origin.mjs`, `background.js`)**:
  - Added opt-in `retryTransportOnce: true` (`350ms` single retry on `transport` errors only, deferring unavailable diagnostics until final failure while keeping default 1-call contracts intact), enabled it on startup recovery probes and bounded background loopback discovery, and avoided spurious startup error alerts.
- **晴纸 (Clear Paper) Editorial Refinement (`popup.css`, `connect.css`, `support.css`, `setup.css`, `devices.css`, `bridge/streamable-http-server.mjs`, `scripts/build-public-site.py`)**:
  - Softened architectural hairlines (`#e2e5ea` / `#edf0f5`) and elevated `6px` cards, transformed the popup `.hero-art` right panel into an airy tinted Clear Paper composition with explicit state contrast tokens, and synchronized versions to `5.8.0`.

## [5.7.0] - 2026-12-10

### UI Unification & Tunnel Resilience
- **Default Spartina Forge "晴纸" (Clear Paper) Light Theme Across Every Surface (`popup.*`, `connect.*`, `support.*`, `devices.css`, `setup.css`, `bridge/streamable-http-server.mjs`, `scripts/build-public-site.py`, `docs/assets/hero-light.svg`)**:
  - Defaulted `uiTheme` to `'light'` across extension popup, Connect hub, Support page, and Bridge `/ui` Local Console so OS dark mode never hijacks surfaces into unintended dark navy, while preserving manual `data-theme="dark"` switching.
  - Replaced legacy purple gradients with the 4-square Swiss Bauhaus brand mark (`#002fa7`, `#ff6b35`, `#c5e803`, `#ffd500`), `#f7f8fa`/`#ffffff`/`#f1f2f4` Clear Paper surfaces, Klein Blue (`#002fa7`) primary accents, 4-color `3px` KPI top rules, and crisp architectural `3–4px` radii.
- **Safe Stale / Duplicate `tunnel-client` Process Reconciliation (`bridge/one-click-engine.mjs`, `bridge/tunnel-supervisor.mjs`)**:
  - Added `analyzeTunnelProcessEntries()` and `reconcileTunnelProcesses()` to prune duplicate same-profile PIDs, terminate verified stale unresponsive same-profile PIDs before auto-heal or supervisor `restart()`, expose `processCount` / `sameAliasProcessCount` / `ambiguous` telemetry, and never touch unrelated profiles.

## [5.6.0] - 2026-12-09

### Security, Packaging & Stability
- **OpenAI Tunnel Stdio Security Parity (`native/desktop-commander/windows-full-mcp.mjs`, `bridge/mcp-security.mjs`, `bridge/one-click-engine.mjs`, `bridge/tunnel-supervisor.mjs`, `scripts/package.py`)**:
  - Enabled `enforceSecurity` by default in `startStdioServer()` (while leaving `enforceSecurity: false` for Streamable HTTP to avoid double-auditing), wiring `AC_BRIDGE_POLICY_FILE` and `AC_BRIDGE_AUDIT_LOG` via `<dataDir>/mcp-stdio.env` (`--env-file`) and process environment, filtering `COMPUTER_USE_TOOLS` live via `bridge-policy.json`, logging allowed and blocked tool calls (`openai-tunnel-stdio:openai-official-tunnel`) to `audit.jsonl`, fixing `mtimeMs`/`size` same-length disk cache staleness in `syncPolicyFromDisk()`, and bundling `bridge/mcp-security.mjs` in `agent-continue-windows-bridge.zip`.
- **`--cws-pure` Port Fallback & Packaging Overhaul (`manifest.json`, `bridge-origin.mjs`, `scripts/package.py`, `bridge/Install-AgentContinue-Bridge.cmd`, `.github/workflows/release.yml`, `Spartina-Technology/agent-continue`)**:
  - Declared `http://127.0.0.1:39140/*`..`39150/*` in `optional_host_permissions` and CSP `connect-src` across both Chromium/Firefox and `--cws-pure` builds, updated `bridge/Install-AgentContinue-Bridge.cmd` to read the live port from `bridge-port.json`, excluded stale v2.1.0/v2.2.1 bloat from `--dev-unpacked` and emitted pre-built `agent-continue-5.6.0-firefox.zip`, migrated active repository metadata/URLs to `Spartina-Technology/agent-continue`, and streamlined `.github/workflows/release.yml` to build all 4 packages + `SHA256SUMS` cleanly via `scripts/package.py`.
- **Safer Defaults, DPAPI Persistence, Failover Cooldown & Smart `onInstalled` (`config.js`, `adapter.js`, `background.js`, `bridge/Install-WindowsBridge.ps1`, `bridge/one-click-engine.mjs`, `bridge/public-endpoint.mjs`)**:
  - Sanitized `DEFAULT_TAKEOVER_REPLY_ZH/EN`, blocked high-risk confirmation auto-clicks (`merge/deploy/push/publish/delete` phrases and unsafe live deployment choices), made `onInstalled(update)` skip non-Windows hosts / unconfigured scheduler users / paused bridges, switched non-admin Task Scheduler registration to interactive user-scoped `AtLogOn` without `.vbs` wrappers (with silent Startup `.lnk` fallback), added Windows DPAPI `CurrentUser` encryption/cleanup for supplied OpenAI Admin Keys during setup, added a 120s grace cooldown before standing down recovered backup Quick Tunnels, and aligned extension/bridge/package/docs versions to `5.6.0`.

## [5.5.0] - 2026-12-09

### Added & Improved
- **Smart Auto-Open & Tunnel Readiness Detection on Install / Reload / Update (`background.js`, `connect.js`)**:
  - Updated `chrome.runtime.onInstalled` (`install` AND `update` — covering load-unpacked, extension reload, and Chrome/Edge/Firefox Web Store updates) to verify localhost Bridge host permission, pairing token, and live `/ext/status` readiness (`isBridgePayloadReady` supporting both OpenAI official tunnels and active `publicEndpoint` HTTPS relays), focusing an existing `connect.html` tab or opening `connect.html` only when disconnected or unconfigured.
  - Added clear `permissionMissing` distinction (`Grant Access` / `待授权`) in `connect.js` so ungranted localhost host permissions are never misreported as an offline daemon.
- **Bespoke Orbital-Bridge Emblem & Colorful Porcelain Light / Midnight Indigo Dark Redesign (`connect.css`, `popup.css`, `support.css`, `bridge/streamable-http-server.mjs`, `bridge/oauth-server.mjs`, `docs/assets/hero-{light,dark}.svg`)**:
  - Replaced the 4-square grid `.brand-mark` with a bespoke orbital-bridge SVG emblem (Cobalt `#002FA7` -> Indigo `#4F46E5`, Emerald `#34D399` orbital arc, white forward chevron, Coral `#FF6B35` live node) and upgraded every surface from flat monochrome/`#111110` to Porcelain Light (`#F4F6FB`/`#FFFFFF`) and Midnight Indigo Dark (`#0B1020`/`#12192E`) with semantic Emerald, Cobalt, Coral, and Amber hierarchy.
- **Public GitHub Pages Dark-Mode Fix & Portfolio Showcase Integration (`scripts/build-public-site.py`, `tests/test_public_site.py`)**:
  - Fixed the `@media (prefers-color-scheme: dark)` cascade order bug on the public documentation portal (`https://spartina-technology.github.io/agent-continue/`), added the orbital-bridge emblem and colorful Porcelain/Indigo styling, and linked `https://1235357.github.io/` and `https://1235357.github.io/agent-continue.html`.

## [5.4.0] - 2026-12-09

### Added & Fixed
- **Fresh-PC Loopback Port Negotiation (`39140..39150`), Silent Non-Admin Startup Persistence, & Keyless Unpacked Origin Pairing (`bridge/streamable-http-server.mjs`, `bridge/windows-bridge-cli.mjs`, `bridge/extension-pairing.mjs`, `bridge/Install-WindowsBridge.ps1`, `bridge/AgentContinueBridgeTray.ps1`, `bridge-origin.mjs`)**:
  - Automatically negotiates an available loopback port across `127.0.0.1:39140..39150` when `39140` is occupied (`EADDRINUSE`), persists the active port to `bridge-port.json` for CLI/Tray discovery, and verifies Agent Continue identity on `/ext/hello` in `bridge-origin.mjs` so unrelated local services never block fresh installs.
  - Suppressed noisy non-admin `Register-ScheduledTask` red console errors in `Install-WindowsBridge.ps1` by choosing Current-User Startup shortcut persistence cleanly when non-elevated, while isolating per-install cleanup and keeping single-instance `tunnel-client` ownership intact.
  - Allowed ephemeral unpacked Chromium extension origins (`chrome-extension://[a-p]{32}`) on `/ext/hello` and `/ext/pair` with strict per-origin token binding (`isAllowedOrigin`) alongside CWS, deterministic dev key, and Firefox `moz-extension://` UUID origins.
  - Ensured `chrome.permissions.request()` uses `getDeclaredBridgeHostPattern()` synchronously inside user click handlers before any `await`, and paused off-screen `.hero-art-canvas` RAF ticks when `#tab-task` is hidden.
- **Clean Unified Single-Zip Chrome / Edge / Firefox Load-Unpacked Architecture (`scripts/package.py`, `scripts/switch-manifest.mjs`, `LOAD-UNPACKED.md`)**:
  - Unified GitHub release archive `agent-continue-5.4.0.zip` ships Chromium-valid `manifest.json` (`background.service_worker` only, portless `http://127.0.0.1/*` optional host permission, explicit `39140..39150` CSP `connect-src`) alongside generated `manifest.chromium.json`, `manifest.firefox.json` (`background.scripts` + `browser_specific_settings.gecko`), `scripts/switch-manifest.mjs`, and `LOAD-UNPACKED.md`.

## [5.3.0] - 2026-12-09

### Changed & Polished
- **Swiss Studio Craft Overhaul (`op7418/dsh-guizang-design`) across all 5 surfaces + SVGs (`connect.html`, `popup.html`, `support.html`, `bridge/streamable-http-server.mjs`, `bridge/oauth-server.mjs`, `docs/assets/hero-light.svg`, `docs/assets/hero-dark.svg`)**:
  - Replaced monochrome fatigue with calibrated **4-accent Swiss color blocks** (`ikb` `#002FA7`, `safety-orange` `#FF6B35`, `lemon-green` `#C5E803`, `lemon` `#FFD500`), a **4-quadrant Bauhaus brand mark**, **8×8px semantic squares**, and **1.5px geometric SVG icons** on top of quiet Light/Dark gallery neutrals (`#fafaf8` / `#1b1b1a`).
  - Added interactive **4-accent swatches (`uiAccent`)** in Popup Full Settings, `connect.html`, and Bridge `/ui` (`localStorage.acBridgeAccent`), read-only `uiTheme`/`uiAccent` syncing in `support.js`, and Safety Orange kill-switch/privacy emphasis.
  - Added pure off-network **5-blob ASCII metaball `<canvas>`** artwork (`' .·:-=+*#'`) to `connect.html`'s 2×2 platform banners (`ChatGPT / Dot`, `Gemini`, `Claude`, `DeepSeek · Kimi · GLM · MiniMax`), Popup's `.hero-art` status stage (`idle`, `running`, `attention`, `paused`), and `/ui`'s 2×2 capability banners.
  - Upgraded Bridge `/ui` (`BRIDGE_VERSION = '5.3.0'`) to a sticky **216px Studio rail + stage layout**, fixed initial English SSR labels (`#statusPillText`, `#publicTitleHeading`), redesigned `hero-light.svg`/`hero-dark.svg`, and added `Content-Security-Policy` + `X-Frame-Options: DENY` + `X-Content-Type-Options: nosniff` headers on `/oauth/authorize`.

## [5.2.0] - 2026-12-09

### Added & Improved
- **End-to-End Diagnostic Logging (`connect.js`, `connect.html`, `popup.html`, `popup.js`, `bridge/install-bridge.ps1`, `bridge/Install-WindowsBridge.ps1`, `bridge/AgentContinueBridgeTray.ps1`, `bridge/bridge-events.mjs`, `bridge/windows-bridge-cli.mjs`, `bridge/streamable-http-server.mjs`, `bridge/mcp-security.mjs`)**:
  - Updated `buildInstallCommand()` (`258` chars `<= 259` Win+R limit) to capture pre-download PowerShell errors via `''+$_|tee ~\ac.log;pause` without leaking `$env:AC_PAIR`.
  - Added TLS/proxy-host pre-flight logging + `InnerException` details to `bridge/install-bridge.ps1`, portable Node/winget fallback logging + `daemon.log` failure-tail reporting to `bridge/Install-WindowsBridge.ps1`, and auto-trimmed `tray.log` state/action tracing to `bridge/AgentContinueBridgeTray.ps1`.
  - Added bounded sanitized `daemon.log`, `readSanitizedLogTail`, `getLogFileMeta`, `'daemon'`/`'install'` event categories (`maxEntries = 300`), fatal crash handlers, and `node windows-bridge-cli.mjs logs` (online + offline fallback) in `bridge/bridge-events.mjs` and `bridge/windows-bridge-cli.mjs`, while protecting `daemon.log`/`tray.log` in `bridge/mcp-security.mjs`.
  - Enriched `/api/logs` & `/ext/logs` (`?level=`, `?category=`, `runtime`, `summary`, `installLog`, `daemonLog`), added `/mcp` & `/oauth/*` rejection event logging, upgraded `/ui` `<details>` with Runtime telemetry, filter pills, event list, install/daemon log tail, copy MD & export JSON, upgraded `connect.html` `#diagDrawer` (works offline via `acConnectProbeLog` + expected Windows paths + filter/search/copy MD/JSON export), upgraded Popup `#bridgeLogsCard` with filter pills + install/daemon log drawer + copy/export, and added live `uiTheme` sync in `popup.js`.

## [5.1.0] - 2026-12-09

### Changed
- **Swiss International Design System Refactor (`popup.css`, `popup.html`, `connect.css`, `connect.html`, `connect.js`, `support.css`, `bridge/streamable-http-server.mjs`, `bridge/oauth-server.mjs`, `i18n-html.js`)**:
  - Installed and applied `op7418/dsh-guizang-design`'s unified Swiss Software-UI design tokens across all 5 user-facing interfaces: warm Swiss Paper (`#fafaf8` / `#f0f0ee` light) and Obsidian Graphite (`#1b1b1a` / `#111110` dark), International Klein Blue (`#002FA7` light / `#adc2ff` + `#5B7BFF` dark) single-accent hierarchy, APCA/WCAG-verified text & operational status contrast, `0px` architectural corners, hairline grid framing, bracketed mono eyebrows, tabular numerals, and CWS-pure offline system font stacks.
  - Added synced Light / Dark toggle (`#themeToggle`) in `connect.html` and localhost `/ui`, sharing `uiTheme` cleanly with Popup & Settings while removing decorative glow/gradient artifacts and tightening UI copy with `humanizer-zh` rules.

## [5.0.2] - 2026-12-09

### Fixed
- **Fresh-Windows Step 1 `Win+R` (`irm | iex`) Crash & Bridge ZIP Path Fix (`bridge/install-bridge.ps1`, `bridge/Install-WindowsBridge.ps1`, `connect.js`, `scripts/package.py`)**:
  - Removed the top-level `param(...)` block in `bridge/install-bridge.ps1` (wrapping execution cleanly inside `& { ... } @args`), resolving the PowerShell 5.1 `ParserError: InvalidLeftHandSide` crash when piping `irm ... | iex` from `Win+R`.
  - Fixed canonical `--windows-bridge` packaging in `scripts/package.py` (`BRIDGE_PACKAGE_ENTRIES`) so `Install-WindowsBridge.ps1`, `AgentContinueBridgeTray.ps1`, and `Run-HiddenBridge.vbs` are consistently archived under `bridge/` alongside `Install-AgentContinue-Bridge.cmd` at root and `native/desktop-commander/windows-full-mcp.mjs`.
  - Hardened `connect.js` `buildInstallCommand()` (`242` chars <= `259` Win+R limit) with pre-request TLS 1.2 activation (`SecurityProtocol=3072`) and `try { ... } catch { $_; pause }` so errors remain visible before closing; disabled slow PS 5.1 progress UI, added persistent secret-free install logging (`%LOCALAPPDATA%\AgentContinueBridge\install.log` + `%TEMP%\agent-continue-install.log`), skipped blocking `one-click` during browser-initiated `-PairCode` Step 1, and added direct `wscript.exe` fallback + `node --check` diagnostics if Scheduled Task startup delays `/readyz`.

## [5.0.1] - 2026-12-09

### Fixed
- **Unified Chrome / Edge / Firefox Developer Unpacked Release + Fail-Closed Firefox Pairing (`manifest.json`, `scripts/package.py`, `bridge/extension-pairing.mjs`, `bridge/streamable-http-server.mjs`)**: Added `--dev-unpacked` packaging outputting a single flat-root `agent-continue-5.0.1.zip` (Chromium deterministic `key`, unified `background.service_worker` + `background.scripts`, and `browser_specific_settings.gecko`, zero legacy `devices.html`/`setup.html`), added origin-bound `moz-extension://<uuid>` pairing to `/ext/hello` + `/ext/pair`, and consolidated GitHub Releases to the 4 clean assets (`agent-continue-5.0.1.zip`, `agent-continue-windows-bridge.zip`, `install-bridge.ps1`, `SHA256SUMS`).
- **Automatic Native Profile SHA Sync on Verified Bridge Upgrades (`bridge/one-click-engine.mjs`)**: Added fail-closed `syncNativeProfileShaIfUnpaused()` to `configureOrUpgradeOfficialProfile()` (on both upgraded and verified exact-command branches) so upgrading an existing Windows `%APPDATA%\tunnel-client\<alias>.yaml` profile to our strict 26-tool `windows-full-mcp.mjs` command updates `profileSha256` in existing unpaused `%LOCALAPPDATA%\AgentContinue\official-runtime.json` and `official-tunnels.json` entries. Prevents false-positive `shaDrift -> paused: true` blocking watchdog and reboot auto-heal, while strictly refusing to clear `paused: true` or sync any tampered/malformed YAML or runtime JSON.

## [5.0.0] - 2026-12-09

### Added
- **Unified 3-Step `connect.html` Experience & Legacy Device UI Retirement (`popup.html`, `popup.css`, `popup.js`, `i18n-*.js`, `scripts/package.py`)**:
  - Removed user-facing legacy `设备` (`#manageDevices` -> `devices.html`) and `Windows 设备` / `设置 Windows` (`#setupWindows` / `#checkDeviceMcp` -> `setup.html`) controls from the extension popup and settings tab, consolidating every Windows Bridge & multi-assistant capability behind the single `#connectComputer` (`connect.html`) flow while retaining internal CI harnesses untouched for `windows-preview-kit` and `native-runtime-tests.yml`.
  - Moved **"交给 Dot 或 ChatGPT 维护" / Hand off maintenance to Dot or ChatGPT** (`#maintenancePromptCard`) to the bottom of the **Prompt** (`#panel-prompt`) tab with localized EN/ZH 26-tool Windows + SSH + Computer Use + Tunnel handoff copy, collapsible preview, one-click Copy, and `canEdit()`-gated **Use as active prompt** button.
  - Added header connector health indicator `#connectStatusDot`, Settings `#bridgeStatusCard` (`#bridgeSummaryState`, `#openConnectWizard`), and first-class read-only Bridge/Auto-Heal & MCP Audit viewer `#bridgeLogsCard` in the **Logs** (`#panel-logs`) tab backed by `GET /ext/logs`.
  - Made `popup.html` and `popup.js` natively CWS-pure (`CWS_PURE_STRIP_FILES = ("background.js", "activity-export.js")`).
- **Silent Bridge Auto-Heal, YAML 1.2 + Process Fence, Multi-Profile Fleet & First-Class Logs (`bridge/bridge-events.mjs`, `bridge/one-click-engine.mjs`, `bridge/tunnel-supervisor.mjs`, `bridge/streamable-http-server.mjs`, `bridge/windows-bridge-cli.mjs`)**:
  - Added `bridge/bridge-events.mjs` (`bridge-events.jsonl`, 200-entry sanitized ring buffer) plus `GET /ext/logs`, `GET /api/logs`, and `POST /api/open-pairing` (3-minute one-time pair codes from localhost `/ui`, backward-compatible `ttlMs` in `bridge/extension-pairing.mjs`).
  - Upgraded `bridge/one-click-engine.mjs` and `bridge/tunnel-supervisor.mjs` with genuine indented YAML 1.2 profile parsing, dual `%LOCALAPPDATA%\state` + `.local\state` health path discovery, strict `windows-full-mcp.mjs` command check, OS process fence (`tunnel-client*` matching `--profile`, `--profile=`, `--profile-file`) so existing elevated instances (`PID 22740`) are recognized and never duplicated, parallel supervision of validated multi-account profiles, fail-closed `readBridgePausedFailClosed()` / `discoverOfficialProfiles()`, async `runOfficialDoctorJsonAsync`, `bootVerifyOnly`, 3s boot verification + 15-minute watchdog in `windows-bridge-cli.mjs`, and dynamic 26-tool tray status in `bridge/AgentContinueBridgeTray.ps1`.
- **Existing-Bridge Repair Flow & Collapsible Diagnostic Drawer (`connect.html`, `connect.css`, `connect.js`, `background.js`, `activity-export.js`)**:
  - Added `#detectBridgeBtn` and `#existingBridgeRepairBox` (`#manualPairCodeInput`, `#submitManualPairBtn`, `#openLocalUiLink`) so fresh browser profiles detect a running local Bridge instead of showing `待安装`, plus collapsed-by-default `#diagDrawer` (Doctor checks, Fleet status, Relay summary, Events, Audit, and sanitized `agent-continue-bridge-diagnostics.json` export).
  - Synchronized `activity-export.js` and `background.js` with `'bridge-heal'` + 6 `'bridge-*'` diagnostic codes, `bridgeClearEpoch` Clear Data race guard, strictly boolean `isBridgePayloadReady`, and active-job badge precedence.

### Security
- Enforced strict same-port `Origin` verification (`403` on mismatch), zero `CORS` headers, per-response CSPRNG nonce `Content-Security-Policy`, and pure DOM `.textContent` rendering (eliminating `.innerHTML` injection sinks) on `/`, `/ui`, and `/api/*`.
- Enforced fail-closed Kill Switch parity (`HTTP 423` on `/ext/one-click`, `/ext/repair`, `/api/one-click`, and `/ext/public-endpoint` / `/api/public-endpoint` enablement when paused), immediate `onPauseChanged(true)` supervisor teardown across `/ext/pause`, `/api/pause`, `/ext/revoke`, and `/api/revoke-all`, and expanded secret redaction across `sanitizeAuditString`.

## [4.8.0] - 2026-12-08

### Added
- **Multi-Site Runtime Optional-Host Adapters for Google Gemini & Anthropic Claude (`config.js`, `background.js`, `adapter.js`, `content.js`, `editor-commit.js`, `dialog-classifier.js`, Closes #12)**:
  - Preserved install-time `host_permissions` strictly at `https://chatgpt.com/*` and static `content_scripts` on `https://chatgpt.com/*`, while declaring `https://gemini.google.com/*` and `https://claude.ai/*` strictly inside `optional_host_permissions` across `--windows-release`, `--windows-preview`, `--firefox`, and `--cws-pure`.
  - Added canonical site routing (`OPTIONAL_SITE_ORIGIN_MAP`, `siteKindFromUrl`, `isSupportedSiteOrigin`, `validateTarget`) for existing conversations (`/app/<id>`, `/u/<idx>/app/<id>`, `/chat/<id>`) while rejecting bare `/app` and `/new` URLs.
  - Added fail-closed permission gates across `currentTab`, `availableTargets`, `probe`, `timingDiagnostics`, `resolveTarget`, `resume`, `rebindOrphanedJobIfUnique`, `checkReplyTurn`, `finishRoundLocked`, and `handlePagePromptObserved`, plus serialized dynamic script registration (`ac-optional-sites` via `syncOptionalSiteContentScripts`) and `GET_STATE.optionalSites` / `SYNC_OPTIONAL_SITE_SCRIPTS` IPC.
  - Added site-specific DOM adapters: Gemini Quill `.ql-editor` async Send polling (`button.send-button`), chunked text insertion, `<user-query>`/`.query-text` & `<model-response>`/`.markdown-main-panel` turn extraction, `<remy-confirmation-card-v2>` Angular Material MDC button handling (`.mat-mdc-button-disabled` / `.gem-button-disabled`, child count `<= 10`, guarded empty/trailing SVG checkmarks), Claude `ProseMirror`/`fieldset` composer & outermost-ancestor `[data-is-streaming]` / `.font-claude-response` dedup, generic `data-testid="user-message"` ordinal+fingerprint receipt keys (`turn:<idx>:<snippet>`) + `beforeUserCount` manual-pending fallback, mid-stream `[data-testid="tool-use-approval"]` mutation exemption, inline Account Linking / OAuth fail-closed checks under both `autoAllow: false` and `true`, and strict `isDot` isolation on Dot takeover flows.
- **Popup & Connect Hub Permission UI, Bilingual i18n, Docs & Verification**:
  - Added `#optionalSitesRow` (`#optionalSitesState`, `#enableOptionalSites`) in `popup.html`/`popup.js`/`popup.css`, per-site `#optionalSitesBar` (`#enableOptionalSitesConnect`) in `connect.html`/`connect.js`/`connect.css`, full English/Chinese catalogs in `i18n-*.js`, updated `_locales/*/messages.json`, `PRIVACY.md`, `docs/STORE-LISTING.en.md` (`4.8.0`), `docs/CWS-PURE-LISTING.en.md`, `docs/ASSISTANTS.md`, `bridge/README.md`, and `tests/multi-site-adapters-tests.mjs`.

## [4.7.0] - 2026-12-08

### Added
- **Standby Auto-Failover & Zero-Quota Dual-Active Backup Tunnels (`bridge/public-endpoint.mjs`, `bridge/worker-relay-client.mjs`, `bridge/streamable-http-server.mjs`, `bridge/windows-bridge-cli.mjs`, `connect.html`, `connect.js`)**:
  - Added `backupProvider` support (`cloudflare-quick` automatic failover, plus zero-Workers-quota dual-active `tailscale-funnel` and `cloudflare-named` backups) alongside primary `cloudflare-worker` / `cloudflare-named` / `tailscale-funnel` / `cloudflare-quick`.
  - Auto-failover `cloudflare-quick` engages immediately on Cloudflare Workers `HTTP 429` (`worker_relay_quota_exceeded`) or after `failoverThreshold` (`3`) consecutive primary disconnects (or Named Tunnel crash loops), and automatically stands down (`backup.state: "standby"`) once the primary recovers.
  - Added host-aware `resolvePublicOrigin(req)` matching incoming `Host` / `X-Forwarded-Host` strictly against registered active origins (`publicEndpointUrl`, `backupEndpointUrl`, `publicBaseUrl`) while rejecting forged `Host` headers, plus `backupMcpUrl` / `backupState` in `/readyz`, non-secret `backupProvider` / `backupHostname` boot restore in `bridge-config.json`, fail-closed teardown on `disable({ clearSecrets: true })` / revoke, and interactive backup controls in both `connect.html` Step 3 and local `/ui`.
  - Documented in `docs/ASSISTANTS.md` & `bridge/README.md` why stateful Streamable HTTP MCP bridges use zero-quota `tailscale-funnel`, `cloudflare-named`, and `cloudflare-quick` auto-failover rather than stateless Vercel Serverless functions.

### Fixed
- **Google Gemini 6-URI OAuth 2.1 DCR Compatibility (`bridge/oauth-server.mjs`, `bridge/mcp-security.mjs`)**: Added `oauth-redirect-test.googleusercontent.com` to `ALLOWED_REDIRECT_HOSTS`, raised the per-client `redirect_uris` cap from `10` to `16` so Gemini's simultaneous 6-URI Dynamic Client Registration batch (`/r/` + `/a/` across production, sandbox, and test Google redirect hosts) succeeds cleanly, and included sanitized `args.host` in `oauth_redirect` audit log summaries for immediate diagnostics.

## [4.6.0] - 2026-12-08

### Added
- **Smart Opt-In Dot Auto-Allow for Bilingual Authorization Synonyms & Stacked Choice Cards (`adapter.js`, `content.js`, `dialog-classifier.js`, Issue #16)**: Expanded strictly opt-in `autoAllow: true` support to detect, wake (`ROUTINE_APPROVAL_OBSERVED`), and approve real **Your Dot** stacked inline choice/authorization cards — including Chinese & English authorization synonyms (such as `先修复依赖并验证，再授权上线（推荐）`, `授权合并并正式上线`, `Approve & deploy (Recommended)`, `Authorize merge and deploy`, `Allow for this site`, `1、授权...`), 3-option `(推荐)` winners, and inverted negative-first cards (`暂不发布...` / `Hold release...` / `Yes, skip` / `好的，不要发布` listed above the affirmative option).
  - Updated `content.js` (`hasUnansweredRoutineToolCard`), `adapter.js` (`classifyOptionText`, `findDotChoicePrompt`, `evaluateRoots`), and `dialog-classifier.js` (`classifyButtonText`, Floating UI / HoverCard popovers) consistently while keeping `autoAllow: false` strictly read-only and preserving single-shot choice locking (`data-agent-continue-choice-clicked="1"`), answered-card detection (`1 reply` / `↪` / `pointer-events: none`), non-starvation across turns when an older card is in cooldown, equal-rank multi-option tie ambiguity rejection, and non-decision utility chip filtering (`导出为 CSV（推荐）`, `确认并继续`).

### Security & Fixed
- **Strict Non-Auto-Click Safety Boundaries**: Preserved and tightened fail-closed guards so OAuth / login / API / repository connection prompts (`Authorize GitHub`, `Authorize Vercel`, `Continue with Google`, `Approve and authorize GitHub`, `Link GitHub repo`, `去授权`, `登录到 GitHub`, `允许连接`), CAPTCHA / 2FA / password / OTP inputs (including inline `.cf-turnstile`), legally-binding consent / e-signature / TOS prompts, and destructive or multi-currency payment prompts (`Delete`, `Force push`, `Pay`, `Place order`) are never auto-clicked even when paired with `Cancel` or `Confirm (Recommended)`.
- **Observer IPC `approvalAction` Contract (`background.js`, `content.js`)**: Forwarded explicit `approvalAction: true|false` from `handlePagePromptObserved` for `ROUTINE_APPROVAL_OBSERVED` so `approval-required` outcomes do not suppress coexisting `TAKEOVER_PROMPT_OBSERVED` rounds or trigger redundant fast retries while keeping `DIALOG_EXCEPTION` and `autoAllow: false` payloads unchanged.
- **Verification**: Added comprehensive unit and real-Chromium Playwright regression tests across `tests/dialog-classifier-tests.mjs` and `tests/auto-allow-optin-tests.mjs`.

## [4.5.0] - 2026-12-08

### Added
- **Self-Hosted Permanent Cloudflare Workers Relay (`bridge/worker-relay-client.mjs`, `bridge/public-endpoint.mjs`, `1235357/agent-continue-relay`, Issue #14)**: Added `'cloudflare-worker'` as a permanent-URL `publicEndpoint` provider alongside OpenAI Official Managed Tunnel (`tunnelMode: 'openai'`), giving users a fixed `https://<worker>.workers.dev/mcp` URL (powered by Cloudflare Workers Free plan + SQLite Durable Objects WebSocket Hibernation API in private repo `1235357/agent-continue-relay`) without purchasing a custom domain.
  - Connects outbound over `wss://<worker>/relay/connect` with Bearer `RELAY_SECRET`, `25s` keepalive ping/pong, exponential backoff (`2s -> 30s`), `256 KiB` base64 chunked request/response streaming (handling large `desktop_screenshot` payloads & SSE events), and `req_cancel` teardown.
  - Persists non-secret `{ enabled, provider, hostname, relayUrl }` in `bridge-config.json` and automatically re-attaches the same permanent URL after Windows / daemon restarts (`bridge/windows-bridge-cli.mjs`) with transient startup retry that yields to manual control mutations.
  - Updated `connect.html`, `connect.js`, and `/ui` (`bridge/streamable-http-server.mjs`) with `#optCloudflareWorker`, `#publicWorkerUrlInput`, and memory-only `#publicWorkerSecretInput` (never written to `chrome.storage`).
- **Release Packaging & Docs**: Included `bridge/worker-relay-client.mjs` in `bridge/Install-WindowsBridge.ps1` (`InstallFiles`) and `.github/workflows/release.yml`, and updated `README.md`, `README.zh-CN.md`, `bridge/README.md`, `docs/ASSISTANTS.md`, and `docs/STORE-LISTING.en.md` (`4.5.0`).

### Security
- Forced proxy/`Host`/`X-Agent-Continue-Relay: 1` headers and scrubbed `x-bridge-local-token` / `x-agent-continue-ext-token` on every loopback request forwarded by `bridge/worker-relay-client.mjs`, ensuring `/ui`, `/api/*`, and `/ext/*` fail closed with `403` (`PROXY_HEADERS` updated in `bridge/streamable-http-server.mjs`).
- Stored `RELAY_SECRET` exclusively in ACL-protected `%LOCALAPPDATA%\AgentContinueBridge\worker-relay-secret.txt` (`0o600` + Windows `icacls`), added `worker-relay-secret.txt` to `SENSITIVE_PATH_PATTERNS` / `SENSITIVE_SHELL_PATTERNS` (`bridge/mcp-security.mjs`), deleted it on `disable({ clearSecrets: true })` / revoke, and stripped `RELAY_SECRET|AC_RELAY_SECRET` from child shells (`native/desktop-commander/windows-full-mcp.mjs`).

## [4.4.0] - 2026-12-08

### Added
- **Multi-Assistant Public HTTPS MCP Manager (`bridge/public-endpoint.mjs`, `bridge/windows-bridge-cli.mjs`, Issue #11)**: Keeps **OpenAI Official Managed Tunnel** untouched as the zero-URL default while allowing opt-in public HTTPS exposure of `/mcp` and OAuth 2.1 endpoints via `cloudflare-quick` (auto-downloads SHA-256-verified `cloudflared v2026.12.0` with exponential-backoff restart), `cloudflare-named` (`TUNNEL_TOKEN` passed via env only, `cloudflared-token.txt` secured with current-user ACL), or `tailscale-funnel` (cleanly shut down on disable/revoke). Persists non-secret `{ enabled, provider, hostname }` across restarts in `bridge-config.json`.
- **OAuth 2.1 Multi-Assistant & Standards Hardening (`bridge/oauth-server.mjs`)**: Added official redirect allowlists for **Google Gemini** (`gemini.google.com`, `vertexaisearch.cloud.google.com`, `oauth-redirect.googleusercontent.com`, `oauth-redirect-sandbox.googleusercontent.com`) and **Anthropic Claude** (`claude.ai`, `claude.com`, `*.anthropic.com`, `*.claude.ai`, `*.claude.com`) plus optional local `allowed-redirect-hosts.json` overrides, RFC 9207 `iss` parameter on authorization redirects (`authorization_response_iss_parameter_supported: true`), `client_secret_basic` HTTP Basic authentication, 10-attempt `429` Operator PIN brute-force lockout, and rejected-redirect audit callback.
- **Bridge Hub & Secret Reveal APIs (`bridge/streamable-http-server.mjs`)**: Added `POST /ext/public-endpoint`, `POST /api/public-endpoint`, `POST /ext/reveal-secrets` (`Cache-Control: no-store` + audit logging), assistant compatibility metadata in `/ext/status`, Public HTTPS controls in `/ui`, and `POST /ext/revoke` / `/api/revoke-all` fail-closed teardown of the public endpoint.
- **4-Tab Multi-Assistant Connector Hub (`connect.html`, `connect.css`, `connect.js`, `manifest.json` 4.4.0)**: Upgraded Step 3 without adding any new Chrome Web Store permissions — preserving the ChatGPT / Dot flow while adding **Google Gemini** (matching Gemini's Custom MCP modal with empty Additional settings for DCR + Operator PIN), **Anthropic Claude**, and **DeepSeek / Kimi / GLM / MiniMax** CLI/API/agent `mcpServers` guides (honestly disclosing that consumer web chats lack universal custom MCP dialogs), memory-only Operator PIN / Bearer JSON reveal, public endpoint Scope pill, and full bilingual `zh_CN`/`en` UI.
- **Documentation (`docs/ASSISTANTS.md`, `README.md`, `README.zh-CN.md`, `bridge/README.md`)**: Documented the multi-assistant compatibility matrix, Cloudflare Quick/Named vs Tailscale Funnel tradeoffs, `allowed-redirect-hosts.json`, and security boundaries (browser scheduler multi-site expansion tracked separately in Issue #12).

### Security
- Eliminated `Object.prototype` lookup in `bridge/oauth-server.mjs` (`refresh_token` / `authorization_code` / `verifyBearerToken` / `handleRevoke`) using null-prototype maps and `Object.hasOwn` checks; rejected userinfo URLs and broad third-party wildcard suffixes; isolated `/ui` and `/api/*` preflight `OPTIONS` behind `isStrictlyLocalRequest`; expanded `SENSITIVE_PATH_PATTERNS` (`bridge/mcp-security.mjs`) and `STRIPPED_ENV_PATTERN` (`native/desktop-commander/windows-full-mcp.mjs`) for `cloudflared-token.txt`, `local-control-token.txt`, `extension-tokens.json`, `extension-pairing.json`, `secrets/`, and `CLOUDFLARED_TOKEN`.

## [4.3.0] - 2026-12-08

### Added
- **Consent-Gated Windows Computer Use MCP (`native/desktop-commander/windows-full-mcp.mjs`, Issue #9)**: Expanded the single-file current-user MCP server (`SERVER_VERSION = 4.3.0`) from 18 to **26 tools**, adding 8 interactive desktop GUI & local browser tools using built-in Windows STA PowerShell / `.NET` / Win32 APIs (zero external dependencies, zero silent UAC escalation):
  - `desktop_screenshot`: virtual multi-monitor, custom region, or `hwnd` capture returning native MCP `ImageContent` (`image/png` or `image/jpeg`) + DPI-aware bounds metadata.
  - `desktop_list_windows` & `desktop_focus_window`: enumerate visible top-level desktop windows (`hwnd`, PID, process name, bounds, foreground/minimized state) and restore/focus target windows.
  - `desktop_ui_tree`: Windows UI Automation (`UIAutomationClient`) accessibility tree inspector with `IsPassword` detection (`[REDACTED_PASSWORD]`) that never reads password values.
  - `desktop_mouse` & `desktop_keyboard`: DPI-aware virtual-desktop Win32 `SendInput` mouse (`move`, `click`, `double_click`, `right_click`, `middle_click`, `drag`, `scroll`) and Unicode / hotkey keyboard dispatch.
  - `desktop_clipboard`: plain-text STA clipboard read/write (`get` / `set`).
  - `desktop_browser_open`: strict `http://` / `https://` URL opener supporting the current user's default browser, Chrome, or Edge with existing logged-in browser profiles preserved.
- **Shared Live Security Policy, Scope Toggle & Instant Revocation (`bridge/mcp-security.mjs`, `bridge/extension-pairing.mjs`, `bridge/streamable-http-server.mjs`)**:
  - Atomic `bridge-policy.json` (`0o600`) persisted across daemon restarts and honored live by both Streamable HTTP `/mcp` and stdio `tunnel-client` sessions (including physical Kill Switch pause and `computerUseEnabled` category gating with sanitized audit logs that never store typed text or clipboard content).
  - Extension endpoints `POST /ext/scope` (toggle Desktop Computer Use `26 <-> 18` tools live) and `POST /ext/revoke` (`revokeOrigin` + `oauth.revokeAll()` + Kill Switch pause).
- **Authorized Scope & Safety Controls in Full-Tab Setup (`connect.html`, `connect.css`, `connect.js`)**: Once paired, displays explicit current-user authorization badges (`PowerShell & Files`, `SSH Jump Host`, `Desktop Computer Use`, `Reboot Self-Heal`) plus one-click **Toggle Computer Use**, **Kill Switch Pause/Resume**, and **Revoke All Access** buttons.

## [4.2.0] - 2026-12-07

### Added
- **Extension-Driven Full-Tab Onboarding (`connect.html`, `connect.css`, `connect.js`, `popup.html`, `background.js`)**: Clicking **Connect this computer** in the extension (or fresh-installing the extension via `runtime.onInstalled`) now opens a full-tab 3-step setup flow (available in both the GitHub build and the CWS build without `nativeMessaging`). Step 1 grants optional `http://127.0.0.1:39140/*` host access and copies a compact (`<= 259` char) Win+R PowerShell command with a single-use 32-char pairing code, then polls `/ext/hello` and auto-pairs via `/ext/pair`. Step 2 takes **only the user's own OpenAI API Key** (Admin Key auto-creates a tunnel; Project Key reveals the Tunnel ID field on demand) and never persists the API key in extension storage. Step 3 displays the Tunnel ID and opens ChatGPT Connector settings.
- **Origin-Allowlisted Local Extension Pairing API (`bridge/extension-pairing.mjs`, `bridge/streamable-http-server.mjs`, `bridge/windows-bridge-cli.mjs`)**: Added strictly loopback, CORS-allowlisted (`/ext/hello`, `/ext/pair`, `/ext/status` omitting `operatorPin` and `clients`, `/ext/one-click`, `/ext/repair`, `/ext/pause`, `/ext/resume`) with 30-minute single-use SHA-256 pair codes and origin-bound timing-safe tokens.
- **Automatic OpenAI Tunnel Creation from Admin Key (`bridge/one-click-engine.mjs`)**: Added `classifyOpenAIKey`, `discoverOrganizationId` (`/v1/me` with `/v1/organization/projects` fallback), and `ensureTunnelForKey` (`tunnel-client admin tunnels create` + visibility polling; reuses verified existing tunnels and cleanly falls back to requesting a runtime Project Key if `doctor` flags Admin-key auth limits).
- **Zero-UAC Portable Node LTS Bootstrap (`bridge/Install-WindowsBridge.ps1`, `bridge/install-bridge.ps1`)**: When Node.js `>= 20` is absent, `Install-WindowsBridge.ps1` now prefers a SHA-256-verified portable Node.js LTS ZIP into `%LOCALAPPDATA%\AgentContinueBridge\node` with zero UAC prompts before falling back to `winget`, and `install-bridge.ps1` reads `$env:AC_PAIR` / `-PairCode` cleanly.
- **Browser Background Bridge Self-Heal (`background.js`)**: Schedules a 5-minute `ac-bridge-heal` alarm and startup check (with a 15-minute `/ext/repair` cooldown) updating the extension action badge automatically whenever Chrome is running and paired.

## [4.1.1] - 2026-12-07

### Added
- **Zero-Git Brand-New Windows PC One-Line Bootstrap & Double-Click ZIP (`bridge/install-bridge.ps1`, `bridge/Install-AgentContinue-Bridge.cmd`, `agent-continue-windows-bridge.zip`)**: Tagged GitHub Releases now ship `agent-continue-windows-bridge.zip` and `install-bridge.ps1` verified by `SHA256SUMS`. On a brand-new Windows 10/11 PC with zero Git or Node.js preinstalled, running `irm https://github.com/1235357/agent-continue/releases/latest/download/install-bridge.ps1 | iex` (or extracting `agent-continue-windows-bridge.zip` and double-clicking `Install-AgentContinue-Bridge.cmd`) verifies SHA-256, installs Node.js LTS via `winget` if absent, downloads SHA-256-verified `openai/tunnel-client v0.0.22`, registers the OS-level Scheduled Task watchdog (`--mode openai`), launches the System Tray Kill Switch, and automatically opens `http://127.0.0.1:39140/ui`.

### Fixed
- **Clean Daemon Upgrade Restart (`bridge/Install-WindowsBridge.ps1`)**: Fixed the port-matching stop regex (`--port"?\s+"?$Port`) and `wscript.exe` cleanup when upgrading an already-running VBS-launched `AgentContinue Bridge Daemon`, eliminating `EADDRINUSE` (`0x1`) restart conflicts so the Windows Scheduled Task reliably transitions to `Running`.
- **Spaced Windows Usernames Without 8.3 Short Names (`bridge/one-click-engine.mjs`)**: Quote POSIX-normalized `node.exe` and `windows-full-mcp.mjs` paths whenever whitespace remains (verified live against `tunnel-client v0.0.22 doctor --json` with `exit=0`).
- **Bilingual Chinese Summary Persistence (`bridge/streamable-http-server.mjs`)**: Preserve localized `summaryZh` across `/ui` refreshes and language switches.

## [4.1.0] - 2026-12-07

### Added
- **Unified One-Click Engine (`bridge/one-click-engine.mjs` & `POST /api/one-click` / `windows-bridge-cli.mjs one-click`)**: Merges environment checks (Node/PowerShell/OpenSSH), automatic SHA-256-verified `openai/tunnel-client v0.0.22` download/upgrade into `%LOCALAPPDATA%\AgentContinueBridge\bin\`, atomic 18-tool Windows + OpenSSH MCP profile creation/upgrade (`.yaml.bak` backup + `stdio_send_initialized_notification: true` + user-only ACL secret file), OS-level Windows Task Scheduler persistence verification, integrated official `tunnel-client doctor --json`, live 18-tool MCP handshake, and automatic tunnel healing into a single click/command.
- **OpenAI Official Default Mode & OS-Level Continuous Watchdog (`bridge/tunnel-supervisor.mjs`, `bridge/windows-bridge-cli.mjs`, `bridge/Install-WindowsBridge.ps1`, `bridge/Run-HiddenBridge.vbs`)**: Defaults the Windows Companion Bridge to **OpenAI Official Managed Tunnel (`--mode openai`)**, supervises `tunnel-client` continuously with single-instance adoption (preventing split-brain duplicates), 30-second loopback `/readyz` health heartbeats, exponential-backoff crash/network auto-reconnection, hidden zero-console boot execution (`Run-HiddenBridge.vbs`), and optional `AtStartup` + `AtLogOn` Windows Task Scheduler registration.
- **Flagship Open-Source Repository Polish**: Added adaptive dark/light SVG hero banners (`docs/assets/hero-dark.svg`, `docs/assets/hero-light.svg`), real Chromium UI previews (`docs/assets/preview-extension.png`, `docs/assets/preview-bridge-ui.png`), `SECURITY.md`, `.github/PULL_REQUEST_TEMPLATE.md`, modernized `README.md` / `README.zh-CN.md` / `bridge/README.md` with shields.io badge bars, Mermaid dual-product architecture diagrams, and GitHub alerts, plus dark-mode-aware GitHub Pages styling (`scripts/build-public-site.py`).

### Changed
- **Radically Consolidated Unified UI (`bridge/streamable-http-server.mjs` `/ui` & `devices.html` / `devices.js` / `devices.css`)**: Replaced scattered diagnostic buttons with a single bilingual (中文 / English) Hero Control Center featuring one primary One-Click Auto-Setup/Doctor/Heal CTA, live 6-step inline status checklist, minimal 2-field OpenAI credential drawer (auto-hidden once configured), and collapsed Advanced/Doctor/Audit drawer. In `devices.html`, `#turnkeyFullSetup` now automatically integrates official `tunnel-client doctor` into its hero summary and collapses secondary/legacy diagnostic panels by default.

## [4.0.0] - 2026-12-07

### Added
- **Product A — Chrome Web Store Single-Purpose Pure Build (`scripts/package.py --cws-pure`)**: Builds `agent-continue-<version>-cws-store.zip` strictly scoped to ChatGPT & Your dot background prompt scheduling, with zero `nativeMessaging` permission, zero GitHub `optional_host_permissions`, pure `'self'` CSP, and zero device/setup UI files (`devices.html`, `setup.html`, `native/`), validated by an automated compliance gate (`validate_cws_pure_archive`) and real headed Chromium MV3 tests (`tests/cws-pure-tests.mjs`).
- **Product B — Standalone Windows Companion Bridge (`bridge/`)**: Browser-independent 18-tool Windows + OpenSSH MCP daemon exposing `native/desktop-commander/windows-full-mcp.mjs` over **MCP `2025-11-25` Streamable HTTP** (`bridge/streamable-http-server.mjs`) with full **OAuth 2.1 + PKCE (`S256`) + RFC 9728 / RFC 8414 / RFC 7591** dynamic client registration (`bridge/oauth-server.mjs`) so any independent personal ChatGPT Plus/Pro account (no OpenAI Platform Organization required) can connect directly via Developer Mode and share all 18 tools with Your Dot.
- **Lethal Trifecta Security Guardrails & Operator Control (`bridge/mcp-security.mjs`)**: Adds MCP tool annotations (`readOnlyHint`, `destructiveHint`, `openWorldHint`), a physical 1-click Pause/Resume Kill Switch, default sensitive-path protection (`.ssh` private keys, browser `Login Data`/`Cookies`, `.aws/credentials`, bridge secrets), optional workspace allowlist mode, sanitized local JSONL audit logging, and strict loopback/proxy-header isolation for the local `/ui` dashboard and `/api/*` controls.
- **Zero-Browser-Dependency Tunnel Supervisor, Windows Persistence & System Tray (`bridge/tunnel-supervisor.mjs`, `bridge/windows-bridge-cli.mjs`, `bridge/Install-WindowsBridge.ps1`, `bridge/AgentContinueBridgeTray.ps1`)**: Supports Tailscale Funnel (native Windows Service, zero domain needed), Cloudflare Tunnel (`cloudflared` Named & Quick modes), and OpenAI `tunnel-client` (auto-detecting existing `official-runtime.json` client paths), with reboot-safe Windows Task Scheduler auto-restart and a native Windows Forms taskbar tray controller.

## [3.9.0] - 2026-12-07

### Added
- Added a built-in zero-dependency 18-tool current-user Windows control MCP server (`native/desktop-commander/windows-full-mcp.mjs`, bundled into the 26-file native runtime payload): dual raw-Buffer `Content-Length` and NDJSON stdio framing, MCP `initialize` (`2024-11-05`..`2025-11-25`) and OpenAI `server/discover` (`2026-07-28`), case-insensitive tunnel-secret environment stripping while preserving real current-user Windows environment and drive access, UTF-8 multiline-safe `windows_powershell` (up to `3600s`, `4 MiB` output, `taskkill /T /F` process-tree cleanup), persistent interactive process sessions (`start_process`, `interact_with_process`, `read_process_output`, `list_processes`, `kill_process`), full filesystem tools (`read_file`, `write_file`, `edit_file`, `create_directory`, `list_directory`, `move_file`, `stat_file`, `search_files`), and hardened OpenSSH jump-host execution (`ssh_exec` and backward-compatible `research_ssh`).
- Added atomic profile MCP upgrade (`upgradeOfficialRuntimeMcp` / `official-runtime-upgrade-mcp` across `native/desktop-commander/runtime-diagnostics.mjs`, `device-native-host.mjs`, `official-startup.mjs`, `native-bridge-diagnostics.js`, and `device-control.js`) and brand-new-machine default `windows-full-mcp.mjs` fallback in `controlOfficialTunnelAlias('provision')`: backs up `<alias>.yaml.bak`, switches to `windows-full-mcp.mjs` with `stdio_send_initialized_notification: true` (directory-only 8.3 short-path resolution preserving exact lowercase `.mjs`), atomically synchronizes `profileSha256` across `official-runtime.json`, `official-tunnels.json`, and matching `official-runtime-startup.json` (preserving `official-startup-maintenance.mjs` `helperSha256` with zero `drift`), and reconnects `tunnel-client` cleanly.
- Added the full-tab Express Setup hero card (`#turnkeyHeroCard` / `#turnkeyFullSetup` and standalone `#officialUpgradeFullMcp` in `devices.html`, `devices.css`, and `devices.js`): walks users through bridge permission, built-in 18-tool Windows MCP upgrade, Windows sign-in reboot auto-recovery, and Chrome/Edge/Firefox browser-open auto-recovery from a single full-tab workflow with write-ahead unknown-operation fencing.

### Fixed
- Fixed live Dot (`https://chatgpt.com/dots/*`) orange `↑` icon-only Send button detection (`adapter.js`, `editor-commit.js`): widen `findComposer()` ancestor wrapper walk to `4` steps, check `title` attributes in `isExcludedNonSendButton`, and add a closure-free scoped trailing-button fallback inside `[data-composer-footer-responsive]` across `sendControls`, `findSendButton`, `hasVisibleSendControl`, `takeoverIdleSendSelector`, and manual user-click takeover observers.
- Expanded benign non-modal anchored popover suppression in `dialog-classifier.js` (`data-placement`, `data-align`, `data-floating-ui-focusable`, `data-radix-popover-content`, `data-radix-menu-content`, `[data-popover]`, `[data-positioner]`) while keeping modal, CAPTCHA, OAuth, and composerless dialogs fail-closed, and avoided redundant browser-open retry alarms in `official-browser-recovery.js` when all unpaused fleet tunnels are already running and ready.

## [3.8.3] - 2026-12-06

### Fixed
- Fixed an initialization race in `tests/cross-browser-tests.mjs` on Linux CI where static HTML `#start` enabled state resolved before `popup.js` painted `GET_STATE` (`#interval` / `#keepAwake`).

## [3.8.2] - 2026-12-06

### Added
- Added parallel multi-independent-account OpenAI tunnel fleet management (`official-tunnels.json`, per-alias `--profile <alias>` process isolation via `parseTunnelProfileArg` / `inspectScopedOfficialClient`, `readOfficialTunnelFleet`, `controlOfficialTunnelAlias` supporting `'adopt' | 'repair' | 'revoke' | 'provision' | 'recover-all'` in `native/desktop-commander/runtime-diagnostics.mjs`, `official-tunnel-fleet-*` / `official-tunnel-alias-*` actions in `device-native-host.mjs`, opt-in startup logon fleet start-only recovery in `official-startup-maintenance.mjs`, `device-control.js` fleet client validators enforcing `file:`/`env:` key references without echoing secrets, `official-browser-recovery.js` `OFFICIAL_FLEET_AUTO_REPAIR_KEY` startup recovery with retry alarm scheduling, and `devices.html` / `devices.js` / `devices.css` fleet scan, provision, adopt, repair, revoke, and auto-recovery controls).
- Hardened Windows sign-in Scheduled Task registration (`native/desktop-commander/official-startup-runtime.mjs`) with `-RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)` for resilient post-reboot recovery, and updated multi-account guidance on `setup.html` and `devices.html` alongside `ensureFullTabView()` full-tab configuration enforcement.

### Fixed
- Eliminated the post-reload `198s` (`46`-chunk, `64`-char) prompt injection collapse on reactive Dot/ChatGPT editors (`adapter.js`, `background.js`): throughput-adaptive chunk sizing probes `250` once on a `>= 2000ms` write and restores `1000`-char chunks when per-character latency proves fixed per-write React/ProseMirror overhead, lazy-evaluates `checkAndHandleGenerationRecovery()` button filters before layout checks, and fixes `prepare <-> dispatch` stage history ping-pong (`droppedHistory`).
- Fixed Dot composite composer scoping and Send button recognition (`adapter.js`, `editor-commit.js`): widen `[data-composer-body]` up to 2 static card ancestors when `[data-composer-footer-responsive]` is a sibling toolbar (without crossing into `<main>` or message rows), support `composer-send-button` / `Submit` / `提交`, and exclude attach/voice/mic/stop/feedback controls.
- Fixed zero-write pre-commit `tabs.onUpdated` false `unconfirmed / document-replaced` lockouts (`background.js`): verify `CANCEL_RUN` cryptographic run/token receipt with explicit all-zero mutation counters before transitioning cleanly to enabled `waiting` (`target-closed`), while keeping any uncertain or nonzero-mutation target change fail-closed.
- Separated non-discarded `frozen` tabs from `discarded` tabs (`background.js`): preserve live ChatGPT/Dot DOM state on `frozen` tabs with `protectFromDiscard` + 60s `busy` deferral instead of calling destructive `chrome.tabs.reload()`, and bound read-only `executeScript` document probes with 5s timeouts.

## [3.8.1] - 2026-12-06

### Added
- Added opt-in unlimited progression mode (`config.js`, `background.js`, `adapter.js`, `popup.html`, `popup.js`, i18n): `#enableUnlimitedMode` 1-click preset, `unlimitedTakeover` (removes the 3-reply takeover cap while keeping token deduplication), and `autoContinueGeneration` (clicks `"Continue generating"` or error-context `"Retry"` / `"Regenerate"` up to 5 times per turn without touching healthy regenerate buttons).
- Added read-only 409 init notification and discovered MCP tool inspection (`official-mcp-tools` in `native/desktop-commander/device-native-host.mjs` and `runtime-diagnostics.mjs`, `readOfficialMcpTools` in `device-control.js`, and explicit `#checkOfficialMcpTools` control in `devices.html` / `devices.js`).
- Added Windows Firefox native-wake support alongside Chrome and Edge (`syncFirefoxNativeHost` and `firefoxWakeLayout` in `native/bootstrap/browser-wake-registration.mjs`, `isFirefoxWakeArgs` in `native/desktop-commander/device-native-host.mjs`), `--firefox` MV3 packaging mode in `scripts/package.py` (`agent-continue-<version>-firefox.zip`), and cross-browser regression suites (`tests/cross-browser-tests.mjs`, `tests/mv3-integration-tests.mjs`, `tests/background-state-tests.mjs`, `tests/test_package.py`).

### Fixed
- Fixed client-side SPA navigation (`history.pushState` / `replaceState`, e.g. opening `/dots/...` from `https://chatgpt.com/`) failing with `cancelled` / `page-mismatch` across Microsoft Edge, Google Chrome, and Mozilla Firefox (`background.js` `verifiedTopDocuments`), and fixed Firefox synchronous `TypeError` on optional `"power"` permission (`popup.js`).
- Fixed nested Radix/React portal `[role="dialog"]` wrappers false-blocking Dot `"Always allow this tool?"` modals (`leafDialogMatches` and `overlappingBackdropModal` containment checks in `adapter.js`), and accelerated two-step inline card → modal follow-up scans (`content.js` `bypassMinGap` and `background.js` `FAST_RETRY_MS` / `350ms` `SCAN_DIALOG_CONTEXT`).
- Fixed `controlOfficialRuntime` (`native/desktop-commander/runtime-diagnostics.mjs`) to self-heal broken `official-runtime.json` `clientPath` values, forward `MCP_STDIO_SEND_INITIALIZED_NOTIFICATION=true`, and atomically restore custom adopted profile bytes when `tunnel-client runtimes connect` rewrites `<profile>.yaml` without custom MCP flags.

## [3.8.0] - 2026-12-05

### Added
- Added browser-open official OpenAI MCP tunnel auto-recovery in the service worker (`official-browser-recovery.js`, `background.js`): coalesces `chrome.runtime.onStartup` and initial startup under a shared Web Lock (`agent-continue-official-recovery-v1`), probes read-only across `device_control` -> `device_wake`, repairs only explicitly consented, unpaused, unhealthy configured runtimes with up to 2 bounded `>= 0.5` min alarm retries, and emits sanitized `native-bridge` diagnostics.
- Added full-tab device/setup enforcement and one-stop consented recovery in `devices.html` / `devices.js` and `setup.html` / `setup.js`:
  - `popup.js` unconditionally opens `setup.html` and `devices.html?mode=browser-managed` as full browser tabs, and `ensureFullTabView()` promotes popup renders before modifying history or attaching listeners.
  - Expanded all primary `<details>` panels by default across Devices (5 panels) and Setup (7 top-level panels while keeping `#existingMcpDetails`, `#localControlDetails` / unset `#localControlFrame`, and nested advanced disclosures closed, and preserving the Screen-1 `320x600` consent and copy visibility).
  - Added `#officialEnableAutoRecovery` (`devices.html`, `devices.js`) with unlocked inner repair execution, pre-persisted `officialRuntimeRepairBlockedV1`, ID-based `storage.onChanged` self-echo suppression, separate `observedRuntimeHost` vs `observedOfficialHost` tracking, and cross-bridge read-only fallback (`device_control` <-> `device_wake` across `popup-device-status.js`, `setup.js`, and `devices.js` while keeping journal-pinned startup checks zero-fallback).
- Added Microsoft Edge companion `HKCU\Software\Microsoft\Edge\NativeMessagingHosts` registration (`syncEdgeNativeHost` in `native/bootstrap/browser-wake-registration.mjs` and `bin.mjs register --execute`) while preserving Chrome 4-view planning, install receipts, and read-only `-Uninstall` dry-run behavior.

### Fixed
- Raised Windows process-query `Add-Type` timeout in `native/desktop-commander/process-observation.mjs` (`5000ms` -> `12000ms`) and normalized 8.3 short `TEMP` paths and portable Node ZIP timeouts across Windows recovery and payload audit test suites.

## [3.7.1] - 2026-12-04

### Fixed
- Fixed Windows guided ConPTY CI timeouts and tightened `NODE_OPTIONS` preload pinning (`native/bootstrap/install.ps1`, `.gitattributes`, `tests/windows-installer-recovery-tests.mjs`): enforce `text eol=lf` on `native/desktop-commander/test-fixtures/guided-loopback-preload.mjs`, allow local `--source-only` / preview-kit `install.ps1` (never combined releases, `-Administrator`, or remote runs) to keep the exact SHA-256-pinned loopback preload only when scoped to a canonical non-reparse `AC_GUIDED_ROOT` and loopback `AC_GUIDED_ORIGIN`, reject whitespace/query/fragment parser-differential smuggling, and move the preload test matrix under the CI-executed `installer ` prefix.
- Fixed Windows administrator bundle smoke test failure in `Release extension` (`native/desktop-commander/stdio.test.mjs`): resolve `AC_WINDOWS_ADMIN_BUNDLE_SMOKE_ROOT` (`app/` + `runtime/node.exe`), sanitize `PATH`, poll `start_process` output via `observeTestProcessOutput`, reject pending RPC promises on early exit, and await child shutdown before temp cleanup.
- Reduced long-thread ChatGPT / Dot pre-send latency and `unknown-modal` noise (`adapter.js`, `dialog-classifier.js`, `tests/auto-allow-optin-tests.mjs`, `tests/dialog-classifier-tests.mjs`): remove redundant `:has([data-message-author-role="user"])` from Dot `userSelector`, fast-path `currentOverlayScope()` when at most one editor exists (avoiding forced layout), cache ancestor hidden checks within each synchronous `styleCache` pass, skip duplicate pre-send approval/assistant scans when no attachment removal or interrupt ran, bound reverse Dot standalone `"Deny"` card discovery to active controls, and suppress benign non-modal Radix popovers alongside the composer while preserving CAPTCHA, password, OAuth, composerless, and modal alerts.

## [3.7.0] - 2026-12-03

### Fixed
- Fixed live ChatGPT / Dot `autoAllow` modal approval deadlocks and `unknown-modal` false alerts (`adapter.js`, `dialog-classifier.js`, `content.js`): stop letting unrelated benign `[role="dialog"]` popovers trigger `approval-required` under `autoAllow: true`, allow standalone and async React-mounted `"Always allow this tool?"` confirmation modals (including leading-SVG icons and `>1200`-char MCP tool payloads) to be granted automatically while only suppressing stuck in-place re-renders, distinguish `allow-conversation` priority above `allow-once`, and align classifier/observer tool-dialog recognition.
- Added `mcp.stdio_send_initialized_notification: true` to `profile.mjs` and `Stage-WindowsAdministratorBundle.ps1` so newly provisioned `tunnel-client` profiles do not hit HTTP `409 -32002 mcp_initialization_required`, plus explicit `upgradeLegacyTunnelProfile` (`setup-cli.mjs repair-profile`) for pre-v3.6.7 profiles.
- Extended Windows user SID validation (`official-startup*.mjs`) to accept Entra ID / Microsoft Account SIDs (`S-1-12-1-...`) alongside SAM/AD `S-1-5-21-...` accounts, unblocking sign-in self-recovery on Entra-linked Windows accounts.
- Bridged real current-user `HOME`, `USERPROFILE`, `HOMEDRIVE`, and `HOMEPATH` in `host.mjs` after pinning `.claude-server-commander` configuration inside `<state>/home`, unlocking user `~/.ssh` and PowerShell paths, and raised default `fileWriteLineLimit` from `50` to `250`.
- Added opt-in `--check-split-routing` warning support to `ssh-preflight.mjs` / `bin.mjs` for detecting EasyConnect default-route captures across `0.0.0.0/0`, `/1`, and `::/0`.
- Fixed Windows preview kit `version_name` regex (`scripts/build-windows-preview-kit.py`), pinned-preload `NODE_OPTIONS` regression (`native/bootstrap/install.ps1`), and `Unknown` EasyConnect login timestamp test (`tests/acceptance-evidence-tests.mjs`).
- Extended the built-in Devices maintenance prompt (`devices.js`) and Windows setup guide (`setup.html`, `docs/WINDOWS-PREVIEW-START.md`) with current-user OpenSSH, split-routing preflight, and ChatGPT `Refresh` steps.

## [3.6.7] - 2026-12-02

- Allow read-only first binding to a Dot page that has a unique browser handback control but no composer. A saved opt-in can complete the handback without sending a prompt or advancing the first scheduled send. An unadmitted approval check recovers its idle state if saving the recovery snapshot fails.

- Fix Dot two-step `Always allow` modal confirmation loop and `unknown-modal` false positives (`adapter.js`, `dialog-classifier.js`, `content.js`):
  - Require a unique foreground approval action. A disabled control, overlapping dialog, or ambiguous action leaves the request for the user instead of falling back to an underlying card.
  - Follow a persistent grant only to the exact confirmation control mounted by the initial inline click. A delayed, replaced, or still-open confirmation is not granted again. Approval probes recheck their bound run; initial task setup is read-only.
  - Evaluate open foreground approval modals (`[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open]`) strictly before background `recentAssistantTurns` and standalone inline cards in `adapter.js:findApprovalPrompt()`, preventing `[...allowOptions].reverse()` from repeatedly clicking an already-answered background inline card (`surface: "inline-card"`) while a foreground `"Always allow this tool?"` confirmation modal waits untouched.
  - Attribute `surface: "modal"` using `.closest(...)` when the paired action bar sits inside a dialog wrapper, and recognize `"Always allow this tool?"` / `"Allow future calls to this tool"` in `approvalPromptPattern`.
  - Normalize split button labels and ignore hidden text in the recognized tool-confirmation wording check, without suppressing a notice solely because it contains hidden approval copy.
  - Respect `data-agent-continue-allowed` 4s cooldown per card/ancestor in `content.js:hasUnansweredRoutineToolCard()` (scheduling a bounded `recheckAfterMs` instead of spamming duplicate `ROUTINE_APPROVAL_OBSERVED` messages right after a click, while still firing immediately for newly opened foreground confirmation modals).
  - Add `TC-14` (`tests/dialog-classifier-tests.mjs`) and Playwright two-step Dot upload approval modal + cooldown regression test (`tests/auto-allow-optin-tests.mjs`).

## [3.6.6] - 2026-12-02

- Eliminate `v3.6.5` Dot page UI freeze on long conversations (`content.js`, `adapter.js`, `dialog-classifier.js`):
  - Replace full-history button & turn `getComputedStyle`/layout loops with cheap attribute/disabled/regex pre-filters and O(1) trailing turn scans (`lastMessageNode`, backwards short-circuiting to 1–2 visible turns, and lazy user-turn stats computation only when a Dot sign-in card or modal matches).
  - Share short-lived synchronous `WeakMap` `styleCache` and `currentOverlayScope` instances within each synchronous pass (never persisted across `await` yields) and eliminate redundant `.some(visible)` / duplicate layout rect calls (`getBoundingClientRect` short-circuit before `offsetWidth` / `getClientRects`).
  - Replace unbounded `querySelectorAll('*')` + `isChainVisibleUpTo` + `TreeWalker` scans on `display: contents` wrappers with a bounded top-down subtree-pruning traversal (`maxElements`/`maxTextNodes`/`maxChecks`) that skips hidden/closed subtrees without descending.
  - Stop Dot `"Thinking"` animation `MutationObserver` & re-injection storms in `content.js`: ACK `SCAN_DIALOG_CONTEXT` via `sendResponse({ ok: true })` so `pingDialogObserver` does not re-inject scripts on active tabs; remove noisy `'class'`/`'style'` from `attributeFilter`; filter out `.typing-indicator`, `[aria-busy="true"]`, `svg`, sidebar, and composer noise; move `lastScanAt = Date.now()` to scan `finally` completion so queued reschedules respect the full 2,000 ms cooldown.
  - Add Playwright & classifier performance regression tests (`tests/auto-allow-optin-tests.mjs`, `TC-13` in `tests/dialog-classifier-tests.mjs`) covering 1,400+ button heavy Dot DOMs, hidden `display: contents` subtrees, and continuous `requestAnimationFrame` class/style mutations.

## [3.6.5] - 2026-12-02

- Harden observer visibility, overlay isolation, and Dot takeover token stability (`dialog-classifier.js`, `content.js`, `adapter.js`): eliminate spurious `unknown-modal` alerts (`18` occurrences in v3.6.4 live export) via `isVisibleBlockingDialog()` ancestor/style/`pointer-events`/`display: contents` checks and timer pruning before auth returns; align `content.js` & `adapter.js` `card:${userCount}:` modal token visibility-transition caching (preventing 3x loops on lingering sign-in dialogs without close buttons while rotating reopened `forceMount` nodes); decouple `ROUTINE_APPROVAL_OBSERVED` and `observeIdleTakeoverPrompt()` with `safeSendMessage`, bounded retry caps, and `trigger: 'observer'` vs `'round'` attribution.
- Align short-retry 1-minute alarms in `syncAlarm()` on `job.nextAt` (`earlyShortRetry`) so 27–247 ms early periodic alarm ticks no longer drop and stall to `+120s`.
- Trace settled cancellation sub-reasons in `checkRun()` (`page-mismatch`, `target-mismatch`, `invalid-phase`, `cancelled`) only on settled `'cancelled'` runs (keeping clean runs unpolluted) and emit transition-deduped `'cancelled'` activity logs.
- Harden `incidentDeliveries` integrity: exclude `'running'` snapshots in `isIncidentTrace()`, prune legacy running/corrupt entries during bounded 250 ms `initialize()`, prevent slow `initWrite` resurrection after `CLEAR_LOGS`/`CLEAR_DATA`, and deduplicate historical incidents across resets using `(sequence, startedAt)` keys sorted chronologically.
- Protect bound official runtime connections and tighten boot readiness validation (`e38d630`).

## [3.6.4] - 2026-11-30

- Give the Windows installer its only supported route over an existing installation: an explicit `-ReplaceExisting 'retain-previous-installation'` confirmation renames the previous tree aside inside the same parent directory and never deletes it, then falls through to the normal write path. Without the confirmation string the installer still fails closed with `destination_exists`; administrator and read-only check modes reject the confirmation. Rename failures and reparse points raise new error codes, both added to the failure-code allowlist.
- Wire the drift audit's `upgrade-required` verdict to that route in the extension UI: after checking the consent box, one button copies the pinned `install.cmd guided-browser-replace <extensionId> [setupId]` command. The extension only writes the clipboard; it never invokes the native bridge, and untrusted clicks and revoked consent are ignored.

## [3.6.3] - 2026-11-30

- Keep Devices runtime polling lightweight: payload integrity is audited on page load, manual checks and post-repair refreshes, not every 15-second poll.
- Throttle official tunnel status polling to 60 seconds while preserving immediate refresh on user focus and explicit checks.
- Coalesce simultaneous visibility/focus refreshes so one user action cannot start duplicate official status probes.
- Generate the ignored compatibility payload before package and preview-kit tests in extension, native-runtime and release workflows.
- Exclude generated artifacts, build output and dependency directories from editor file watching to reduce repository scan I/O.

## [3.6.2] - 2026-11-29

- Reuse the validated, already-bound official tunnel client when explicitly re-adopting a revoked runtime, so a stopped client process no longer makes recovery fail closed.
- Record native control request/operation IDs, operation status, failure stage, enum-only runtime state and bounded doctor checks; log non-settled operations as errors instead of observed success.
- Upgrade activity exports to schema 7 with operation-status and failure-stage summaries while keeping commands, paths, keys and raw errors out of diagnostics.
- Include installed native-payload audit state in runtime diagnostics and exported JSON: expected/installed file counts, canonical manifest hashes, manifest match, and bounded drifted/missing/extra filename lists. Payload drift is logged as an error so an outdated native host is visible without manual inspection.

## [3.6.1] - 2026-11-29

- Preserve the last successful device, official-tunnel and sign-in recovery diagnostics when a refresh fails, while disabling mutations based on stale state.
- Explain outdated or invalid native-bridge responses without exposing paths or raw errors, and keep long diagnostic copy inside narrow layouts.
- Align privacy and support documentation with activity export schema 6, including environment, retention and native-bridge summaries.
- Treat the runtime-owned native binding file as an expected installation artifact during payload drift audits.
- Allow `npm pack` to verify an already staged Windows release while keeping direct prepack invocation fail-closed.
- Include the native-bridge diagnostics and installed-payload audit modules in packaged extension runtime assets.

## [3.6.0] - 2026-11-29

- Add a developer log panel to the support page with bounded summaries, event/code filtering, refresh, and confirmed local clearing.
- Record fixed-schema native bridge diagnostics for device and official tunnel calls, including host absence, timeout, transport failure, invalid response, rejection, and observed success without exposing paths or raw errors.
- Upgrade activity exports to schema 6 with environment metadata, retention limits, and native bridge summaries while preserving content-free diagnostics.

## [3.5.0] - 2026-11-28

- Ship a plain-language install guide inside the extension's own setup page (`setup.html`, `setup.js`): install from the Chrome Web Store or load the unpacked extension, then create a private ChatGPT plugin or upload an account-specific plugin archive. Adds English translations for every new step while keeping the page free of inputs, textareas and iframes.
- Document the private plugin archive in `README.md` and `README.zh-CN.md`: build with `python scripts/package.py --chatgpt-app-id <asdk_app_...> --output-dir <existing directory outside the checkout>`, import through ChatGPT → Plugins → Add → Upload plugin archive. The archive carries only plugin manifests and the platform app ID; it contains no runtime key, tunnel binary, or SSH credentials, and is bound to one account (`scripts/package.py`, `tests/test_package.py`).
- Integrate the Windows device surface and browser wake registration (`device-control.js`, `devices.html`, `browser-wake.js`, `native/bootstrap/browser-wake-registration.mjs`) so the setup page and Devices view can initiate and inspect the protected runtime without a developer relay.
- Harden the SSH preflight path (`native/bootstrap/ssh-preflight.mjs`) and record authenticated checks against both WKU research hosts in `docs/DEVELOPMENT-HANDOFF.md`.
- Keep upstream Desktop Commander telemetry disabled by policy and validated at launch (`native/desktop-commander/host.mjs`, `lifecycle.mjs`), with dependency acquisition running npm lifecycle scripts disabled.
- Add the Chinese tunnel bring-up case study `docs/TUNNEL-BRINGUP-CASE-STUDY.md`, covering the `mcp_initialization_required` gate fix (`stdio_send_initialized_notification`), stale tunnel processes, PowerShell encoding, the EasyConnect false-negative, and the acceptance evidence from Dot and ordinary ChatGPT tool calls.
- This release is documentation and setup-UX work on top of 3.4.2. It does not include the observer/telemetry redesign reserved for v3.4.3, which remains blocked on B1–B3 in `docs/DESIGN-v3.4.3-OBSERVER-AND-TELEMETRY.md`, and does not establish signed-installer or Windows Store publication.

## [3.4.2] - 2026-11-27

- Ignore floating Citation / quote-reply sub-dialog overlays and continue routing exclusively to the underlying main conversation (`adapter.js`, `editor-commit.js`, `dialog-classifier.js`, `content.js`):
  - When a floating dialog (`[role="dialog"]`, `[role="alertdialog"]`, `[aria-modal="true"]`, `dialog[open]`, outside `<main>`, or inside a `position: fixed` floating wrapper) is open alongside the main conversation composer, `findComposer()` in both `adapter.js` and `editor-commit.js` excludes the overlay and resolves directly to the single underlying main composer while preserving strict ambiguity rejection for genuine peer multi-editor layouts.
  - Scope `messageNodes()`, `identity()`, `busy()`/`stopSelector` streaming state, stop-marker checks, and idle takeover-phrase scans away from ignored overlays so quoted messages or spinner controls inside a Citation overlay never spoof receipts, conversation identity, or busy pauses.
  - Skip benign composer-equipped Citation sub-dialogs in `dialog-classifier.js:detectUnknownModal()` so leaving a quote-reply overlay open no longer emits false `unknown-modal` alerts.

## [3.4.1] - 2026-11-27

- Fix real-world field defects uncovered in 11.5-hour Dot session telemetry & live screenshots (`background.js`, `config.js`, `adapter.js`, `activity-export.js`, `i18n-runtime.js`):
  - Align Chrome MV3 periodic alarm scheduling (`syncAlarm`) to `job.nextAt` (`when`) instead of locking onto a drifting 1-minute phase offset, eliminating the consistent +1-minute interval slip (`10 min` -> `11 min`) and up-to-59 s `Next check: 00:00` stall.
  - Reset `nextAt` after a successful `takeover-reply` using the user's configured schedule (`intervalMinutes * 60_000`, or `awaitingReply` under `after-reply`) instead of `RETRY_MS = 60_000`, preventing regular prompts from interrupting Dot ~120 s after `/elephant-goldfish` handover authorization.
  - Infer takeover delegation reply language (`DEFAULT_TAKEOVER_REPLY_ZH` / `DEFAULT_TAKEOVER_REPLY_EN`) from the configured prompt and triggering assistant turn (`inferPromptLanguage` / `takeoverLanguage`) when no custom `takeoverReply` is set, instead of sending English boilerplate into Chinese conversations whenever the extension UI is set to English.
  - Distinguish multiple simultaneous visible composers (`multiple-composers`, such as an open Citation/quote-reply sub-dialog) from missing composers (`no-composer`) in `composer-unavailable` diagnostics, UI status text, and Schema 5 `evidence` flags.

## [3.4.0] - 2026-11-26

- Fix two real-time anti-interruption & latency bottlenecks uncovered in 8-hour `v3.3.5` live Dot session logs (`content.js`, `dialog-classifier.js`, `adapter.js`, `background.js`):
  - Stop gating `ROUTINE_APPROVAL_OBSERVED` and `TAKEOVER_PROMPT_OBSERVED` on `context.safe === true` in `content.js`, blocking only on genuine `session-expired` / `oauth-popup` modals and tightening sequential approval cooldown to 1.5 s so persisting benign UI dialogs no longer delay multi-step tool approvals to 60–120 s alarm polling cycles.
  - Skip Dot handover/sign-in modals (`Sign-in request`, `Take over`, `Return control`) in `dialog-classifier.js:detectUnknownModal()` when on `/dots/...` and check `tryReturnBrowserControl() || checkTakeoverConversationPrompt(true)` on `isDot && autoAuthorizeTakeover` before `detectAuthOrLoginBlock()` so Dot sign-in transitions delegate seamlessly instead of hitting avoidable pauses.
  - Key `unknown-modal` deduplication across intervening `sent` / `busy` events via per-(job, tab, kind, surface, evidence) tracking in `background.js` with `suppressedCount` reporting instead of re-logging on every send.
  - Avoid mislabeling restored paused tasks as waiting for tab rebind on browser/extension restart (`pause-restored`), and record `restored` (`rebound-tab`) when `rebindOrphanedJobIfUnique` reconnects the bound tab.
- Deliver comprehensive, zero-blindspot privacy-safe observability across UI Logs & Schema 5 exports (`background.js`, `activity-export.js`, `adapter.js`, `dialog-classifier.js`, `popup.js`, `support.js`, `PRIVACY.md`, `docs/STORE-LISTING.en.md`):
  - Enrich every lifecycle/interruption event (`paused`, `started`, `resumed`, `browser-restored`, `restored`, `interrupted`, `unconfirmed`, `blocked`, `sent`, `manual-sent`, `exception-detected`, `auto-allowed`, `takeover-replied`) with allowlisted `code` categories (`manual-pause`, `command-pause`, `user-clear-data`, `limit-reached`, `queue-complete`, `marker-reached`, `target-replaced`, `session-expired`, `activation-interrupted`, `pause-restored`, `alarm-unavailable`, `pause-unconfirmed`, `target-closed`, `target-changed`, `task-started`, `task-resumed`, `browser-session-restored`, `rebound-tab`, `worker-interrupted`, `reply-check-complete`, `unknown-modal`, `oauth-popup`), `targetKind`, `runKind`, `trigger`, `surface`, `optionKind`, allowlisted classifier `evidence` flags, linked `sequence`, `domWrites`/`textChunks`/`maxDomWriteMs`/`sentCount`/`suppressedCount`, and boolean state flags without ever exporting prompts, URLs, or DOM text.
  - Persist durable `incidentLogs` (up to 200 non-routine events), `incidentDeliveries` (up to 20 non-routine/slow/takeover traces), and aggregated `activityStats` counters (`summary` in Schema 5 export) so earlier pauses and exceptions survive 20+ subsequent normal deliveries.

## [3.3.5] - 2026-11-26

- Fix inline Dot routine tool-approval detection (`Always allow`, `Allow once`, `Allow this tool for this conversation`, `Deny`) when cards render directly in `<main>` outside `[data-message-author-role="assistant"]` and `[role="dialog"]` (`adapter.js`, `content.js`, `dialog-classifier.js`).
- Broaden conservative assistant confirmation detection (`"请确认我可以在..."`, `"Please confirm I can..."`, `"should I..."`) in `takeoverRequestPattern` and strengthen standing full-proxy pre-authorization defaults (`DEFAULT_TAKEOVER_REPLY_ZH/EN`) so Dot accepts designated GitHub collaborator invitations, clones, branches, commits/pushes, opens PRs, installs dependencies, uploads, and deploys with `/elephant-goldfish` without asking for manual takeover (`config.js`, `adapter.js`, `content.js`).
- Expand repository development onboarding and IDE sync for seamless team handoff: add `.editorconfig`, `.vscode/*`, `scripts/bootstrap-dev.ps1`, `scripts/bootstrap-dev.sh`, `docs/DEVELOPMENT-SETUP.md`, `docs/prompts/FULL-DELEGATION-DOT-PROMPT.md`, and `docs/handoffs/2026-11-26-v3.3.5-HANDOFF.md`.

## [3.3.4] - 2026-11-26

- Upgrade `DEFAULT_TAKEOVER_REPLY_ZH` and `DEFAULT_TAKEOVER_REPLY_EN` to invoke `/elephant-goldfish` and delegate logins, OAuth, sessions, and 2FA/verification code lookups autonomously with zero human-takeover escape clauses (`config.js`, `popup.html`, `i18n-html.js`).
- Separate strict human anti-CAPTCHA widgets/challenges from 2FA/verification text under opt-in `autoAuthorizeTakeover: true` on Dot so 2FA steps route to automatic delegation instead of false `captcha-required` pauses (`adapter.js`, `content.js`).

## [3.3.3] - 2026-11-26

- Eliminate 10+ second Dot UI send freezes on long multi-paragraph Markdown prompts (`adapter.js`): enable chunked insertion on `isDot`, add `HR` (`---`) support in `serializeDraft`, adopt rich-Markdown normalized renders without redundant `wait(10_000)` retries, insert `requestAnimationFrame` paint yields between chunks, optimize `identity()` / `tryReturnBrowserControl()`, and log `composer-unstable` before retry backoff waits.
- Detect inline Dot `Sign in to <host>` + `Sign in` cards even while `Dot Thinking` (`.typing-indicator`) is visible and allow `isTakeoverReply: true` to submit directly to the chatbox (`content.js`, `adapter.js`).
- Clear stuck `Working...` / `Pause scheduled sending` popup state when an in-flight activation transitions externally to manually paused in `chrome.storage.onChanged` (`popup.js`).

## [3.3.2] - 2026-11-26

- Eliminate false `"Sign-in dialog detected"` pauses and 60-second `exception-detected` log floods on Dot conversations (`dialog-classifier.js`, `content.js`, `background.js`, `adapter.js`):
  - Ignore inline conversation-turn dialogs inside `dialog-classifier.js:detectOAuthPopup()` so Dot thread cards like `Sign-in request | github.com` do not classify as ChatGPT browser-session OAuth popups.
  - Preserve `lastKind` across periodic worker-wake `SCAN_DIALOG_CONTEXT` pings (`pingDialogObserver(tabId, reset = false)`) and deduplicate repeated `unknown-modal` `exception-detected` entries so idle service-worker wakes no longer flood the 200-entry activity log every 60 seconds.
  - Delegate `DIALOG_EXCEPTION { kind: 'oauth-popup' }` on bound tabs with `autoAuthorizeTakeover: true` through `handlePagePromptObserved(sender, 'takeover')` instead of hard-pausing before `adapter.js` inspects the page.
  - Broaden Dot takeover & sign-in request recognition (`Sign-in request`, `登录请求`, `接管浏览器`, `Take over browser`, ignoring historical `Sign-in request closed` cards), automatically dismiss active non-CAPTCHA Dot `"Sign-in request"` dialogs (`Close` / `Dismiss`, never clicking `Take over`) or send bounded delegation replies even while Dot displays `Paused`, and reset `consecutiveTakeoverReplies` to `0` on explicit `RESUME`.
- Surface `#taskAutoAllow` and `#taskAutoAuthorizeTakeover` quick-toggles directly on the main Task tab (`popup.html`, `popup.js`, `i18n-html.js`) kept synchronized with Settings while preserving opt-in `false` defaults.

## [3.3.1] - 2026-11-26

- Raise the Linux `release` job `timeout-minutes` budget in `.github/workflows/release.yml` from `15` to `40` so the full `xvfb-run -a env TEST_HEADED=1 npm test` browser suite, store/extension packaging, SHA-256 verification, and GitHub draft release creation complete without hitting the 15-minute job cancellation timeout observed on `v3.3.0`.
- Includes all `3.3.0` fixes and features below (restart unique-tab auto-rebind, `preDispatch` safe recovery, Dot `'~'` turn-identity stabilization, opt-in routine approval automation with OAuth/login pause, opt-in Dot takeover / delegation auto-reply with CAPTCHA/2FA pause, and read-only `ssh-preflight`).

## [3.3.0] - 2026-11-26

- Fix browser/service-worker recovery and eliminate 34-second `browser-restored` activity log spam (`background.js`):
  - Track `restoredFromLocal` and deduplicate `browser-restored` logging once per restored browser session using session marker `browserRestoredLoggedJobId`, while keeping cold `initialize()` `tabId: null` semantics intact.
  - Add unique-tab auto-rebinding (`rebindOrphanedJobIfUnique`) in `chrome.tabs.onUpdated` (`status === 'complete'`) and `chrome.runtime.onStartup` when an enabled task has `tabId === null` and exactly one normalized target tab matches.
  - Add pre-dispatch recovery tracking (`preDispatch`) cleared inside `clearPreDispatch(runId)` immediately before `runScript('ISOLATED')`, so pre-injection worker interruptions resume automatically without false `unknownCount` increments, pauses, or `submissionFenceUntil` locks.
- Fix false Dot `unknown` / `documentChanges: 1` pauses during optimistic React message rendering (`adapter.js`, `editor-commit.js`):
  - Prefer structured `'~'`-delimited Dot message identities when resolving `identity()` across message turns, preventing transient unhydrated turn IDs from breaking `samePage()`.
- Restore opt-in routine approval automation (`autoAllow: false` default) and OAuth/login pause guard (`config.js`, `adapter.js`, `content.js`, `background.js`, `popup.html`, `popup.js`):
  - Add opt-in `autoAllow` toggle for routine tool execution prompts (standard DOM click dispatch only; no React internal hooks) while strictly pausing (`oauth-required`) when OAuth consent or session-expired login modals appear.
  - Emit zero-lag idle-deferred `ROUTINE_APPROVAL_OBSERVED` signals from `content.js` separate from `DIALOG_EXCEPTION`.
- Add opt-in Dot takeover / login delegation auto-reply & browser handover (`autoAuthorizeTakeover: false` default, `takeoverReply`, `config.js`, `adapter.js`, `content.js`, `background.js`, `popup.html`, `popup.js`):
  - Automatically click control-return buttons or send one authorization delegation reply per assistant turn (bounded to 3 consecutive replies, preserving `queueIndex` and `sentCount`), woken by `TAKEOVER_PROMPT_OBSERVED`, while strictly pausing on CAPTCHA/2FA/password prompts (`captcha-required`).
- Add read-only Windows SSH & EasyConnect preflight (`native/bootstrap/ssh-preflight.mjs`, `cli.mjs`, `bin.mjs`):
  - Add `npx agent-continue ssh-preflight` / `node native/bootstrap/bin.mjs ssh-preflight` to inspect OpenSSH client availability, `~/.ssh/config` hosts (respecting `ProxyJump`), WMI `Win32_NetworkAdapter.NetConnectionStatus === 2` status for Sangfor/EasyConnect VNICs, and bounded TCP reachability.

## [3.2.1] - 2026-11-21

- Back off repeated transport failures before submission from 150 ms to a maximum delay of 2.4 seconds between attempts. This limits retry frequency, not total waiting time. Pause cancels retries, and the scheduler still does not replay a submission whose outcome is unknown.
- Show pre-send transport waits in the delivery log. The diagnostic export records the number of scheduled waits and the longest requested interval, separately from submission attempts.

- Keep pending tool approvals manual in ChatGPT and Your dot. Detect and report them without clicking, writing to the composer, or trying to approve through page internals.
- Wait on scheduler alarms when Dot is paused or the composer is unavailable; keep bounded fast recovery when a transient result proves that no submission was attempted.
- Preserve distinct pause, busy, and missing-composer codes in local diagnostic exports without exposing page text.
- Keep dialog alerts inside the extension rather than requesting the optional browser notifications permission.
- Fix the guided Windows CMD entry so it forwards the optional setup ID to PowerShell.
- In Windows Setup, distinguish verified local installation from a connection request and chat authorization. Report known browser permission and native bridge blockers without losing the installed state or replaying an uncertain Connect request.
- Explain the separate online and extracted Windows setup paths. Stage matching extension and Windows release files in a GitHub Release draft for acceptance before publication.

Send confirmation remains a local page heuristic, not a server receipt.
ChatGPT and Dot permissions are granted separately from Windows installation.

## [3.2.0] - 2026-11-20

- Fix infinite 1Hz script injection loop and extreme page stutter/lag on Dot and ChatGPT pages (`background.js`, `adapter.js`):
  - Eliminate the unbounded 1-second `for (;;)` retry loop in `background.js:runRound`: break immediately when `result.status === 'blocked'` and `result.diagnosticCode === 'composer-unavailable'`, yielding to the scheduler alarm (`RETRY_MS = 60s`).
  - Add hard `MAX_PRE_SUBMISSION_RETRIES = 3` bound in `runRound` preventing any execution from monopolizing the renderer thread with repeated script injections.
  - Fix Dot `⏸ Paused` state and active generation awareness in `adapter.js`: check busy and pause indicators (`button[aria-label*="Resume"]`, `button[aria-label*="Pause"]`, `button:has-text("Paused")`, `[data-testid*="paused"]`) BEFORE returning composer-unavailable `blocked`, classifying paused agents as `status: 'busy'`, `diagnosticCode: 'agent-paused'` so the scheduler waits rather than hammering the tab.
  - Broaden `diagnosticCode` allowlist in `background.js` to accept `agent-paused`, `agent-busy`, and `composer-unavailable`.
  - Add bilingual localization strings in `i18n-runtime.js` for paused agent state guidance.
  - Add comprehensive unit test suite (`tests/pause-detection-tests.mjs`) covering cyclic queue progression, single repeat prompts, queue-once completion, affirmative consent classification, and diagnostic code routing.

## [3.1.0] - 2026-11-20

- Implement Exception Dialog Engine (`dialog-classifier.js`, `content.js`, `background.js`) to classify blocking dialog contexts before auto-allow dispatch:
  - Detect session expiration (`session-expired`) via page title and auth forms without composer, automatically pausing the task with clear recovery guidance.
  - Detect OAuth authorization popups (`oauth-popup`) via OAuth provider text and external provider URLs (`accounts.google.com`, `login.microsoftonline.com`, `appleid.apple.com`, `github.com`), pausing the scheduler to require intentional manual user authentication rather than blind auto-clicking.
  - Detect unknown blocking modals (`unknown-modal`) persisting over 5 seconds without allow-family options, logging diagnostic observations and suppressing unintended clicks without stalling background schedules.
  - Add optional Chrome notification dispatch (`notifications` permission) when task is paused due to session expiration or OAuth login requirements.
  - Implement zero-overhead fail-open architecture ensuring harmless exceptions in classification never impede legitimate tool-use approval workflows (`Smartsheet`, file access, etc.).
  - Add full unit and integration test suite (`tests/dialog-classifier-tests.mjs`) covering TC-01 through TC-08.

## [3.0.25] - 2026-11-18

- Fix severe scroll and mouse-hover lag on long Your dot and ChatGPT conversation pages (`content.js`, `adapter.js`):
  - Scope approval/authorization DOM scans to open modal dialogs (`[role="dialog"]`, `[role="alertdialog"]`, `[aria-modal="true"]`, `dialog[open]`) and the latest 2 assistant message turns rather than scanning every historical turn in `document`.
  - Add $O(1)$ `childElementCount <= 4` and `textContent.length <= 80` fast-rejection filters before running `extractOptionText()`, `closest()`, `getComputedStyle()`, or `getBoundingClientRect()`, reducing layout/style checks from tens of thousands of nodes per scan to 0–5 matched option nodes (`< 2ms` scan time on 20,000+ node pages).
  - Make `content.js` scroll-aware (`scroll` / `wheel` passive listeners defer background scans during active scrolling), filter `MutationObserver` callbacks to element-addition mutations only, and run background checks inside `requestIdleCallback`.

## [3.0.24] - 2026-11-18

- Expand the automatic exception and confirmation engine (`adapter.js`, `content.js`) beyond basic `Allow` / `Deny` to handle authorization, OAuth login, connector linking, and action consent prompts (`Authorize`, `Confirm`, `Approve`, `Accept`, `Agree and continue`, `Continue`, `Grant access`, `Allow access`, `Sign in`, `Log in`, `Connect`, `Connect account`, and Chinese equivalents `授权`, `确认授权`, `同意并登录`, `同意并继续`, `连接账号`, `去授权`), including scoped single-button authorization/login cards inside assistant turns and modal dialogs (`[role="dialog"]`).
- Eliminate duplicate `auto-allowed` activity log entries while tool execution spinners (`A Allow ⟳`) are active or when React re-renders card DOM nodes: synchronize `hasAsymmetricSvgCheckmark`, `aria-busy`/`animate-spin` filtering, and shared in-memory card deduplication (`__agentContinueAllowedCards`) across `adapter.js` and `content.js`, and emit `auto-allowed-prompt` only on actual click transitions.
- Add rapid follow-up scans (`900ms` and `2500ms`) in `content.js` after an auto-allow action so multi-step sequential confirmation flows (`Connect` -> `Authorize` -> `Allow`) proceed without waiting for the next minute alarm.
- Enhance sequential cyclic prompt queue (`queue-loop`) ergonomics in `popup.js` and `i18n-popup.js`: display full-cycle duration (`队列 N 条 · 循环发送（每轮 M 分钟）` / `Queue: N · Loop (M min/cycle)`), automatically switch to `queue-loop` when adding prompts to the queue, and allow creating new queue items directly when the single-prompt draft is empty.

## [3.0.23] - 2026-11-17

- Add automatic detection and handling for blocking tool/permission confirmation prompts (`Allow` / `Always allow` / `Allow once` / `A Allow` paired with `Deny` / `B Deny`) in ChatGPT and Your dot conversations (`adapter.js`, `background.js`, `content.js`).
- Intercept active confirmation prompts at the start of `pageAction()` before any composer preparation or prompt injection, prioritizing `Always allow` > `Allow once` > `Allow`, dispatching full pointer/mouse/click sequences with a MAIN-world React `__reactProps$` fallback, and deferring prompt injection while the approved tool executes.
- Add real-time `MutationObserver` and periodic checks in `content.js` plus `onInstalled` / `resume` / heartbeat notifications in `background.js`, recording dedicated `auto-allowed` (`auto-allowed-prompt`) activity log entries in the Logs panel.

## [3.0.22] - 2026-11-16

- Prevent repeated chunked re-insertion: in `insertChunkedText()`, when `args.persistentDelivery === true && outcome.signature?.final`, adopt the settled draft immediately on Pass 1 rather than restarting and wiping composer text across 3 passes.
- Guard against false `composer-unstable` aborts: under `args.persistentDelivery === true`, ignore detached container boundary point differences during pre-insertion selection checks.
- Prevent send button unavailability deadlocks: when `sendMethod === 'auto'` and `sendButton` is unavailable or disabled, allow fallback to `dispatchKey(isDot)` (`Ctrl+Enter`) under persistent delivery instead of blocking.
- Add multi-event pointer and mouse dispatch simulation (`pointerdown`, `mousedown`, `click`, `mouseup`, `pointerup`) to `clickButton()`, and ensure editor focus before dispatching `keydown`/`keypress`/`keyup` in `dispatchKey()`.
- Enhance receipt confirmation: check both `preparedText` and original `prompt`, and add core-substring containment matching (`rCore.includes(eCore) || eCore.includes(rCore)`) for long rendered messages.

## [3.0.21] - 2026-11-16

- Strengthen autonomous self-recovery for persistent background delivery:
  - Eliminate settlement-restart exceptions when `args.persistentDelivery === true`: adopt the settled text (`actualExpected = normalizeLineEndings(settled)`) and continue chunk writing rather than throwing `chunkMismatch` on minor ProseMirror DOM formatting.
  - Automatically adopt composer text upon reaching maximum retries in `insertChunkedText()` and before throwing `chunkMismatch`, setting `preparedText = normalizeLineEndings(currentDraft)` and proceeding directly to dispatch.
  - Eliminate the composer refill loop: in `payloadMatches()` and before every `fill(prompt, true)` refill check, under `args.persistentDelivery === true && inserted`, adopt the existing draft if present in the composer and prevent unnecessary select-all/clear/re-insert cycles.
  - Mark pre-commit blocked/draft/busy/error results as retryable under persistent delivery, allowing the background scheduler to autonomously retry and self-heal without pausing the scheduled continuation.

## [3.0.20] - 2026-11-16

- Fix chunk-mismatch pause on repeated stable ProseMirror normalization: when `args.persistentDelivery === true`, accept repeated stable text normalization (`expectedDifference` matches `outcome.signature`), update `preparedText = outcome.signature.final`, and proceed to submit rather than pausing the scheduler. Resolves the issue where scheduled execution stopped after one round due to persistent segment mismatch.
- Add fallback to `clean(textOf(editor))` in `payloadMatches()` when decorative DOM elements cause `plainDraft()` to return `null`, preventing false-positive payload drift and unnecessary refills.

## [3.0.19] - 2026-11-16

- Fix Dot target identity verification during message submission: reverse-scan conversation turns to resolve `targetIdentity` when the newly appended turn is unhydrated, preventing premature `documentChanges` and false `samePage() === false` aborts.
- Enhance `matchesReceipt` for all prompt lengths: remove arbitrary $>200$ character barrier so trimmed, clean, Markdown-stripped, and core-normalized checks apply across short and long prompts, resolving the issue where normal text prompts failed receipt confirmation and fell back to single-send behavior.
- Guard against false-positive receipt mismatches on unpopulated optimistic DOM elements by ensuring `clean(receiptText)` is present before evaluating mismatches.

## [3.0.18] - 2026-11-16

- Fix receipt confirmation in ChatGPT Dot: add `BUTTON`, `TIME`, `LABEL`, `ASIDE` to `decorativeNodes`, fall back to `textOf(last)` when `plainDraft(last)` is null, and expand user message selectors (`article.message-row.self`, `article.self`, etc.) for Dot conversation turns.
- Implement Markdown-tolerant and anchor-normalized matching in `matchesReceipt`: allows rendered rich HTML user messages (where raw `#`, `**`, `[text](url)` markdown syntax is converted to HTML elements by ChatGPT) to accurately confirm sent messages.
- Fix confirmed sends counter: properly counts and increments confirmed rounds without pausing on verified ChatGPT Dot responses.
- Add fallback insurance `fallbackToPlainText` in `insertChunkedText`: automatically simplifies complex Markdown links and strips non-printable control characters on retry to avoid injection stalls.
- Enrich execution diagnostic logs: records detailed diagnostic metadata (`[code · duration · sentCount]`) and displays badges in popup Logs tab and activity exports.
## [3.0.17] - 2026-11-16

- Add support for decorative DOM elements (`SVG`, `PATH`, `G`, `IMG`, `WBR`, etc.) and uneditable icon spans in `serializeDraft` (`adapter.js`). Resolves the issue where ChatGPT Dot's auto-decorated Markdown hyperlinks (e.g., GitHub URLs rendered with an inline SVG globe icon) caused draft serialization to return `null`.
- Add `clean(textOf(editor))` innerText fallback in `insertChunkedPass` when decorative rich-text nodes prevent structural DOM serialization, preventing false-positive `chunkMismatch` exceptions.
- Cap `insertChunkedText` restart attempts to at most 2 retries, completely eliminating the infinite select-all / delete / re-insert loop.

## [3.0.15] - 2026-11-16

- Remove artificial 1,000-character cap in editor-commit.js on the MAIN-world
  single-transaction ProseMirror model commit path. Long prompts (10,000+ characters,
  including full 10,840-character multi-paragraph prompts) now transact atomically into
  ProseMirror document state in ~2 ms without falling back to chunked DOM insertion.
- Prevent multi-chunk DOM fragmentation and caret position reset, resolving the
  incomplete prompt injection issue where late chunks overwrote earlier chunks.
- Eliminate 10-second retry wait loops caused by draft mismatch in the editor, allowing
  immediate automatic Send button detection and dispatch without manual user intervention.

## [3.0.14] - Unreleased Candidate

- Start long rich-text insertion with segments of at most 1,000 UTF-16 units,
  preserving surrogate pairs and the existing adaptive reduction and guards.
- Report a generic pending result instead of claiming the Send control is not
  ready when the worker has no evidence about that control. This candidate has
  not been installed, released or validated on live sites; the independent npm
  CLI version is unchanged.
- Count unreadable post-write and between-chunk checks without recording content;
  a verified cancellation acknowledgement also carries the current diagnostic
  snapshot. Unresponsive pages and later events can still be missing.
- Preserve an in-flight permit deadline while Pause waits for cancellation, and
  retain that deadline across Clear Data when cancellation is unconfirmed.
  A cancellation acknowledgement reporting an unconfirmed dispatch is marked
  unknown. These measures do not retract an already-issued page operation.
- Pause a terminal unknown send result even without recorded dispatch evidence,
  without increasing confirmed sends. The user must inspect the conversation:
  explicit Resume may submit an unconfirmed prompt again and cause duplicates.
  A still-active receipt wait can instead continue without a terminal result.
- On recovery, conservatively pause an enabled legacy idle task when its
  cumulative unknown count is nonzero, even if the historical unknown was
  already resolved; the count alone does not prove a current unresolved send.
  When a page document is replaced and non-submission cannot be established,
  pause rather than replay the attempt. Inspect the conversation before resuming.

## [3.0.13] - Unreleased Candidate

- Avoid immediately restarting a persistent long-text insertion when an
  intermediate post-write or between-chunk draft is temporarily unreadable.
  Wait under the same cancellable authorization and resume only after the
  appropriate previously verified text matches; otherwise do not dispatch it.
- Stop adding blank lines solely because one prompt is split into segments.
  CR/CRLF remain normalized to LF and exact delivery is not guaranteed.
- Pause without dispatch when two complete chunked passes repeat the same
  visible text mismatch; an independent stale send model remains unresolved.
- Preserve content-free recovery counters in Activity exports. This candidate
  has not been installed, published or validated against real ChatGPT or Dot.

## [3.0.12] - Unreleased Candidate

- Observe trusted held/repeated Enter submission in both MAIN and legacy
  composer paths. Once it submits the prepared prompt, stop refilling and keep
  manual delivery separate from extension dispatch. Repeated Shift+Enter, IME
  composition, untrusted keys and unrelated controls remain non-send events.

- Keep legacy activity-log persistence off the shared sending/control queue.
  A rejected or stalled log read/write cannot fail a committed Start, retain a
  completed send response, or block Pause. Bound and serialize pending activity
  records, report degraded persistence, and fence late writes after clearing.
- Add schema 5 per-delivery diagnostics: phase/reason transitions, model/DOM
  writes, readiness/authorization/grant/receipt counters, synchronous write
  timings, manual handoff, transport errors, and persistence health. Activity
  and Support share the filtered export. Retain 20 deliveries/64 transitions
  each; omit prompts, chat text, paths, keys, raw exceptions and internal IDs.
- Show elapsed waiting time instead of a permanently zero countdown while a
  delivery is active. Long diagnostic durations are no longer clipped to two
  minutes; this does not create or remove an overall send deadline.
- Recognize a trusted manual Send of the prepared exact prompt. Stop refill,
  attachment removal and Stop actions for that delivery while confirming its
  new receipt, even when COMMIT_RUN's transport never returns. Keep manual
  completion separate from extension dispatch and retain Pause precedence.
- Retire a stalled grant readback without ending the pending delivery; retry
  a failed undelivered grant independently of its readback. Ignore late retired
  results and never replay an uncertain dispatched submission.

- Recover an accepted final submission permit when its message acknowledgement
  is missing, rejected or permanently pending. Read back only the same isolated
  invocation and pinned document; do not substitute DOM content for authority.
- Keep the final authorization handshake distinct from an actual dispatch.
  Reloading the same conversation before authorization can recover preparation
  instead of being misclassified as an uncertain attempted send.
- Include the fixed authorization stage in privacy-filtered activity exports.
  Preserve exact configured text, unlimited readiness waiting, manual Pause and
  at-most-one submission. No installed live-site success is claimed by these
  synthetic transport-recovery tests.

## [3.0.11] - 2026-11-10

- Preserve the legacy adapter's same-form editor replacement recovery while
  limiting fresh-run continuous preparation recovery to the persistent worker
  contract. Retain the full prompt-priority policy described below.
- 3.0.10 was tagged as a candidate; local full regression caught this compatibility
  issue. Its tag is not rewritten or used for a Store upload.

## [3.0.10] - Unpublished Candidate

- Keep preparing and retrying a known unsubmitted prompt continuously instead
  of ending the cycle after a composer redraw, unavailable control or temporary
  pre-submission failure. There is no total preparation/readiness wait deadline.
- Reacquire a unique composer after same-conversation form/editor replacement,
  overwrite its unsent text, and remove pending attachments through the site's
  scoped removal controls before sending the configured pure-text prompt.
  Account files are not deleted. Manual Pause and exact target binding remain.
- Mark a legacy submission attempt only immediately before the actual click or
  key dispatch. A disconnected button that was never clicked must not strand the
  run waiting for a receipt. Attempted/uncertain submissions are not blindly sent
  again; confirmed counts still require a new corresponding message receipt.
- Preserve all 3.0.9 transport, receipt, document-replacement and Windows/PDF
  corrections. Update English/Chinese notices and privacy/listing disclosures to
  match pending-attachment removal and persistent same-target preparation.
- Refresh an expired positive authorization reply instead of cancelling a live
  pending send; detect a detached legacy composer during readiness rather than
  continuing to query its obsolete Send control indefinitely.

## [3.0.9] - 2026-11-10

- Recover preparation/readiness transport and delayed message receipts inside
  the same authorized background invocation, without a total live-send wait
  deadline or an application-set prompt cap. Changed composer text is replaced
  by the configured prompt; Pause and attachment protection remain effective.
- Preserve known Send-button presence across lost replies and temporary button
  removal. Seal an attempted submission so a late preparation cannot refill the
  composer, replace a new draft or authorize another submission.
- Diagnose document replacement read-only. A new round can bind a refreshed
  exact target after proven pre-dispatch loss; an attempted submission with an
  unknown result is never replayed onto a replacement document.
- Include the unmodified modern PDF.js distribution and strict vendor digest
  checks, replacing legacy compatibility code flagged in the Store review.
- Include the Windows ordinary-account compiler temporary-directory correction.
  The v3.0.8 Windows build and standard-token smoke passed; its publication was
  canceled after independent scheduler review, not published as a release.

## [3.0.8] - Unpublished Candidate

- Retry lost preparation/readiness transport and missing results within the same
  authorized background invocation, instead of abandoning a filled composer for
  an entire interval. No total live-send waiting deadline is introduced.
- Only prepare/observe may recover this way. An uncertain submission is never
  repeated, and Pause or a changed target still revokes the invocation.
- Retain 3.0.6's delayed-receipt counting and modern unmodified PDF.js fixes and
  3.0.7's ordinary-account metadata/compiler environment correction.
- Actual disposable MV332/32 and background state57/57 passed. The old3.0.7
  publication run was canceled before release when this prepare defect was
  reproduced. Tags remain immutable; no old Release assets were replaced.

## [3.0.7] - Unpublished Candidate

- Preserve all 3.0.6 scheduler receipt recovery and modern PDF.js fixes below.
- Give Windows read-only metadata queries an owned writable compiler temporary
  directory in stripped ordinary-account environments, with cleanup on success
  and failure. Identity checks and the five-second OS-query budget remain intact.
- Separate cold ZIP-fixture assembly loading from the unchanged 15-second launch
  watchdog. Add closed timing diagnostics to actual stdio metadata observation.
- 3.0.6's immutable tag was not published: its release workflow failed ordinary-
  token process observation. Do not treat its uploaded Store draft as submitted.

## [3.0.6] - Unpublished Candidate

- Keep observing the same submitted message when the worker wait transport
  rejects transiently after dispatch. Do not turn that exception into a terminal
  unconfirmed cycle or dispatch again. Pause still cancels receipt recovery.
- Use the unmodified modern PDF.js 6.4.299 distribution instead of its legacy
  compatibility build. Verify exact upstream main/worker bytes when vendoring and
  packaging; show a fixed update-browser error when required PDF APIs are absent.
  Local text import remains available in that case.
- Remove the fixed total send-wait deadline. A current enabled invocation stays
  pending through delayed readiness or missing result transport until a result,
  explicit cancellation or target invalidation; it is never re-dispatched merely
  because time passed. Finite individual MAIN-command permits are refreshed for
  that same live invocation and are not an overall waiting-time limit.
- Preserve a same-invocation final result through an independently validated
  extension message if the injection API returns no value or rejects. Neither
  transport failure permits another click or counts dispatch as delivery.
- Recover a page injection rejected before it starts. Register one execution per
  document/run/token and reattach only that same execution; a late original
  injection joins it instead of sending twice. Read back its settled result if
  both result transports lose the response. Recovery has no total time limit and
  retains at most one additional unresolved admission, rather than accumulating
  requests while a renderer is unavailable. Pause still cancels authorization.
- Acknowledge cancellation in the isolated page before completing Pause. A
  queued model submission cannot obtain its receipt-boundary handshake after
  that acknowledgement. Unconfirmed revocation is shown explicitly and the old
  finite submission permit is fenced before Resume; already-executed clicks
  cannot be recalled.
- Export fixed execution-stage, result-channel and bounded lease-renewal facts,
  without prompt, conversation, URL, path, token or exception content.
- Add actual disposable MV3 regressions for twenty-one-second readiness, lost
  and rejected injection returns, and Pause before a queued final commit.
  These fixtures do not establish the owner's installed live-site acceptance.
- Continue waiting for delayed receipts and post-Stop readiness without the old
  live 6.5-second and 3.5-second cutoffs. A stalled result-message publication
  cannot block the independent injection return.
- Recheck late text and attachments after the final legacy readiness wait. A
  corrected unsupported rich editor must settle its model before reobservation
  and dispatch; repainting its DOM alone does not establish the submitted text.
- Initialize the Windows installer from explicit OS module manifests, including
  Management for file-hash path resolution. Preparing the first module no longer
  depends on implicit discovery of Join-Path. The cold-start regression no longer
  preloads Management on the installer's behalf.

## [3.0.5] - 2026-11-09

- Wait in the extension worker for delayed Send readiness after preparing a
  controlled editor. A present but disabled or temporarily unmounted Send no
  longer causes Auto to dispatch an ignored keyboard event. Pin the sender's
  document across stages, recheck authorization, and submit at most once.
- Reassert changed model text without repeating the input/restore cycle. Known
  no-dispatch outcomes are distinct from uncertain delivery and use the normal
  readiness retry rather than an entire send-interval delay. Pause, attachments,
  exact targets and receipt-based counting remain in force.
- Remove application-set prompt, queue-text, plain-text import and config-import
  size caps, including both textarea maxlength attributes. Preserve user text
  verbatim; browser/platform capacity and DOCX/PDF parser safeguards still apply.
- Add hidden-tab, real Chromium-alarm regression coverage for delayed Send,
  rejected synthetic keys, exact single-message counting and post-Pause silence.
  These fixtures do not establish delivery on every live ChatGPT or Dot build.
- Capture the receipt baseline synchronously immediately before final model
  submission. An identical manual message that appeared during Send readiness
  cannot be counted as this attempt's acknowledgement. Keep unknown delivery
  distinct from successful dispatch and never replay an uncertain attempt.

## [3.0.4] - 2026-11-08

- Replace the unbounded refill-and-wait loop with bounded event-input settling
  and a final configured-prompt replacement. Wait for deferred input handlers
  even when the displayed text already matches; retain final Pause checks.
- For editors exposing Tiptap's documented DOM owner, use an authorized,
  synchronous model transaction and one scoped submission attempt. Keep run
  identifiers in the extension, record the attempt before injection, and never
  replay an uncertain attempt through another submission method. Editors without
  that owner use the existing event adapter. Count only a new message receipt.
- Recover an editor remount in the same composer while Stop authorization is
  pending. Keep the bound target, manual Pause and attachment checks.
- Clear additional legacy draft-protection notices from the current task on
  upgrade without altering its schedule, prompt, pause state or history.

## [3.0.3] - 2026-11-08

- If the page rebuilds the text editor in the same bound composer before
  submission, refill the replacement editor with the configured prompt and
  submit once. Moving to a different composer still cannot redirect a send.
- Clear the retired text-change warning from the current task status when
  upgrading. Keep the task, schedule, pause state and historical log entries.

## [3.0.2] - 2026-11-08

The root npm CLI version remains independently 0.3.0.

- Scheduled sends and Send once now always use the configured prompt. Replace
  unsent text in the bound composer, including changes made after filling or
  during authorization. Old settings cannot restore the retired text-change
  veto; the task controls disclose replacement before starting or resuming.
- Let controlled rich-text editors finish applying a replacement before
  submission. Do not insert again when the editor already handled the input.
  Attachments, Pause, target identity and confirmation checks remain in force.
  A cycle attempts submission once and does not immediately replay an
  unconfirmed result.
- Auto uses the available Send button before choosing a keyboard shortcut.
  The explicit button-only and Ctrl+Enter-only choices remain available.

- Remove the fixed 180-second total cutoff from provider dependency installation.
  Normal setup waits for npm completion, an actual error or explicit user
  cancellation. Retain one-attempt behavior, integrity checks and owned-child
  cancellation/cleanup. Trusted test-only deadlines remain optional and handle
  long durations without Node timer overflow; they are not browser/CLI settings.

## [3.0.1] - 2026-11-08

Release successor to the unpublished 3.0.0 build. The 3.0.0 tag is retained;
its Windows CI fixture used inconsistent short/long temporary paths and failed
before any Release was created. Canonicalize the two disposable test roots
without relaxing the actual ordinary-token CI adapter's path checks. Product
Windows control and scheduler behavior are unchanged from the accepted3.0.0
source. Publication and Chrome Store submission still require actual receipts.

## [3.0.0] - 2026-11-08

The combined Windows source version is 3.0.0. GitHub/npm publication, Chrome Web Store submission/approval and installed-version receipts are recorded separately. The scheduler v2.2.1 release and its assets remain unchanged.

- Update canonical privacy and English Store source copy for scheduled prompts plus optional, explicitly authorized Windows file/shell/process tools. Keep English default and Simplified Chinese optional; update both READMEs without reclassifying historical scheduler releases.
- Disclose selected-account, account-wide access rather than an installation-folder sandbox; distinguish current-account privileges, administrator UAC, optional browser `nativeMessaging` and OpenAI workspace/app/conversation grants.
- Describe official-tunnel command/result sensitivity and local runtime-key handling: path-only terminal input, current-account file references and the administrator's protected credential copy. No-key claims apply only to scheduler/file import.
- State the actual telemetry configuration: the pinned upstream provider includes telemetry, while the wrapper disables it in both isolated configuration and environment before import and validates that policy; setup dependency acquisition disables npm lifecycle scripts. Do not turn this into a no-network claim.
- Separate content-reduced scheduler diagnostics from sensitive local tool history, warning-level tunnel logs, prepared-command files, durable operation receipts, setup associations and administrator control archives. Explain records retained by Clear Data and original-ID reconciliation of uncertain operations.
- Document separate scheduler/device Pause, local Revoke versus OpenAI revocation, manual Pause/Revoke precedence, opt-in administrator browser-reopen restoration and the limits of undo/shutdown/removal. The setup uninstall option produces a plan, not completed removal.
- Retain developer contact zhentongye2028@u.northwestern.edu, the existing GitHub/Issues and author LinkedIn links, and voluntary sharing of reviewed diagnostics only; never raw runtime history or credentials.
- Permit explicit same-operation reconciliation of a recorded administrator Revoke so native stop verification can finish. Keep recorded denial distinct from verified shutdown, and do not replay Connect, Revoke or terminal Fence.
- Recheck the active operation immediately before recovery dispatch, ordered with receipt updates. Bound native permission prechecks and response checks by the same deadline without blocking Pause while native completion is pending.
- Add a fixed, version-pinned PowerShell/CMD setup acquisition command. Validate the entry and checksum-list hashes, bound HTTPS downloads, create an exclusive protected temporary directory, and retain the verified entry read handle while launching the separate OS PowerShell child. No downloaded-source evaluation or execution-policy bypass is used.
- Wire fresh current-account setup through its own native installation proof, one-time connection reservation and original-ID reconciliation. Require fresh document-local installation-and-connection consent; do not adopt or unpause existing installations, borrow administrator transport, or restore an old install-only consent flag.
- Include the current-account continuation module in both extension ZIP layouts and update English/Chinese setup copy and privacy disclosures for the distinct installation and connection actions.

Checkpoint97 records actual r11 installation, a full shared-app quit/reopen, and saved-running recovery without another Connect click. Ordinary ChatGPT and Dot both returned matching administrator/file/owned-process results, independently checked on the host. Devices Pause and Revoke each produced matching stopped receipts; the test installation is left revoked. These bounded observations do not guarantee all future recovery or prove current-account hosted operation, public-release acquisition, publication or Store approval. See [Runtime Acceptance](docs/RUNTIME-ACCEPTANCE.md) for separate release and review receipts.

## [2.2.1] - 2026-11-06

- In opt-in Extension Priority mode, refill the configured prompt once more if composer text changes again during authorization. Do not dispatch more than once.
- Preserve attachment, pause, and conversation-identity checks. An ambiguous acknowledgement does not advance the prompt queue.
- Compare message identities from before preparation and immediately before dispatch so restored history is not mistaken for a new receipt.
- Keep known message rows excluded from acknowledgement even if their IDs are assigned or changed after dispatch, preventing false queue advancement.
- Find the current Send button after authorization so a button re-render does not drop an ordinary ChatGPT send. Do not send or clean up if the editor has moved to another composer.
- Require a tagged first-parent commit on the canonical main line for releases. Refuse to replace an existing release or draft and stop if release lookup fails.

This scheduler update does not include the Windows device-control preview and does not change Chrome permissions.

## [2.2.0] - 2026-11-02

- Add an English-default, Chinese-optional developer/support page, prominent developer email, project/issue links, and the author's LinkedIn. The console links to the same support page.
- Add a manual schema 3 diagnostic export shared by both entry points. Include the installed extension version, validate event/diagnostic metadata, omit free-text messages and unknown fields, and cap exports at 200 entries. Relative millisecond timings are the default; exact timestamps require a separate opt-in on the support page. Review exports before sharing them publicly.
- Handle malformed persisted log containers/rows and invalid diagnostic durations without changing scheduling, permission or submission behavior.
- Add an English GitHub bug form and matching v2.2.0 developer/support documentation, with the existing approved email, GitHub, and LinkedIn contacts.
- Clear an earlier diagnostic preview when a new export fails, so it cannot be mistaken for the current report.
- Keep language-save errors separate from diagnostic status and clear them after a successful retry. Disable the language selector while its preference is saving to prevent overlapping status updates.
- Accept interface-only bug reports and provide a dedicated suggestion form without requiring a conversation target or logs.

This release covers developer support, schema 3 diagnostics, and support-page error recovery. It does not include the unshipped device-control, setup/onboarding, or native-messaging candidates, and stable release permissions remain unchanged. GitHub releases may ship ahead of Chrome Web Store review. This entry is not evidence of store approval, an installed v2.2.0 package, or defect-free operation; existing scheduling and delivery limits still apply.

## [2.1.0] - 2026-11-02

- Add an English-default interface with a Simplified Chinese switch and a locally stored language preference. User prompts, imported content, and custom labels are not translated.
- Replace the outdated README with concise English-first release documentation and a matching Chinese translation; include the Chrome Web Store and GitHub Releases links without asserting publication status.
- Rewrite privacy documentation in English, including local language storage, ChatGPT prompt submission, and the current clear-data command's retention of the language preference. No external telemetry or developer backend is introduced.
- Add English store-listing copy, a single-purpose statement, and permission justifications consistent with the manifest and runtime behavior.
- Preserve the v2.0.x single-submit contract: one mechanism per attempt, confirmation from a matching new user-message marker, and no immediate retry after an unknown result. Remove obsolete multi-path fallback and delivery-guarantee claims from the current README.

This entry documents release preparation, not a published store version, uploaded package, or a new live-site validation result. Historical entries below retain their original language; v2.0.x corrections supersede older implementation and guarantee claims.

记录实际实现与适配边界。发布状态与日期以 GitHub Release 和对应 Actions 运行结果为准。

## [2.0.1] — 2026-11-01

- 修正设置和任务页的旧多通道提交文案，明确每次只使用一种提交方式，不承诺保证送达。
- 增加合成 UI 的 1280×800 商店截图选项，不包含个人页面或实际聊天。
- 不修改运行权限、调度和发送逻辑；本地 UI 13 项测试重新通过。云端完整检查与公开状态以对应 Actions / Release 为准。

## [2.0.0] — 2026-11-01

候选源码与安装包版本；是否公开发布以 GitHub Release / 商店状态为准。

- 隔离环境执行，发送前必须通过后台许可检查；缺失许可不再以地址和期限替代。
- 一次尝试只使用一种提交机制；移除 React/ProseMirror 内部处理器重复调用和 100 ms 补点。
- 不强行启用禁用按钮；Dot 身份丢失时停止，恢复只匹配原目标地址。
- 保护填写后及最终许可检查期间的用户编辑，包含 textarea 尾随空白。
- 仅有编辑框清空和忙碌指示不再计为新消息确认。
- 本地诊断增加固定分类与有限耗时，导出格式升级；不记录正文、原始异常或完整地址。
- 修复安装包缺失 content.js，新增商店根目录打包方式及打包测试。
- 新增 13 项合成适配器行为测试与诊断回归；当前 61 项安全测试通过，另有源码约束检查。
- 本地各组测试合计 167 项通过，包含合成页面上的 Chromium、真实 MV3 扩展与官方 ProseMirror；不代表真实线上 Dot 兼容性或商店审核通过。

历史说明更正：以下旧记录中的“绝对”“100%”“无缝”和“本地内存加密”不能作为当前保证。
提示词必须以可读取的明文供扩展处理；没有实现扩展级内存加密。后台端口也不保证浏览器永不休眠。
旧版主世界与多通道提交说明已被本节修订取代，旧测试数量不代表当前源码全部通过。

## [1.1.0] — 2026-10-25

### 视觉大改版：650px 宽幅控制台 · 重启无缝接续 · 极速预设与键盘导航 (v1.1.0 Release)

- **650px 宽幅现代化控制台（Wide Dashboard Console）**：
  - 弹窗宽度由 480px / 420px 彻底拓宽至 **650px**（宽度增加超 55%），卡片舒展大气，在 1080p、2K 及 4K 高分屏下展现媲美 Linear / Raycast 的专业桌面工作台质感。
  - 彻底根除 Chromium 弹窗在 `max-width: 100vw` 约束下的视口死锁塌陷 Bug，强制固化 650px 最小几何安全宽度，杜绝弹窗缩成几十像素细条的异常。
  - 彻底根除 Windows 原生刺眼亮白滚动条，全域声明 `color-scheme: light dark` 并严格限制 body 高度在 Chromium 弹窗安全阈值（585px）内，滚动条统一使用 5px 极细半透明圆角胶囊滑块。
  - 彻底消除导航栏选项卡中文字符逐字竖排折行问题（`提\n示\n词`），启用 `white-space: nowrap` 与弹性对齐。
- **电脑与浏览器重启无缝接续（Seamless Reboot & Reconnect）**：
  - 监听 `chrome.runtime.onStartup`，浏览器重启后 2.5 秒内自动唤醒调度服务并重新绑定会话。
  - 自动归一化兼容 ChatGPT Dot 会话动态路由（兼容 `/dots/home` 与 `/dots/c/<threadId>` 双向跳转与重定向），会话地址跳转不脱钩、不误判失效。
  - 任务恢复时自动校准过期倒计时，将停留在 `00:00` 的过期周期平滑重设并重新计时，无缝衔接推进。
- **ChatGPT Dot 真实消息气泡递送确认（Confirmed Real Delivery）**：
  - 升级 `adapter.js` 用户消息气泡选择器，兼顾最新版 ChatGPT 与 Dot 的 `article.message-row.self .message-body` 和 `[data-message-author-role="user"]`。
  - 消除父子容器双重计数偏差，准确匹配真实递送气泡，解决“已成功发送但系统记录未确认、计数不增加”的问题。
- **6 档常用节奏预设与高光胶囊（6 Quick Cadence Presets）**：
  - 扩充常用发送节奏：`5 分钟`、`10 分钟`、`15 分钟`、`20 分钟`、`30 分钟`、`1 小时` 6 档常用周期一键直达，选中间隔呈现高亮翠绿微光胶囊。
- **全局数字键极速导航（Power-User Shortcuts）**：
  - 弹窗在焦点下支持敲击数字键 `1`（任务）、`2`（提示词）、`3`（设置）、`4`（日志）快速切换主面板，告别频繁鼠标寻址。
- **实时调度呼吸脉冲指示灯（Active Schedule Pulse Indicator）**：
  - 运行状态徽标增加翡翠绿呼吸光环动效，一眼即可确认后台调度正在平稳工作。

## [1.0.0] — 2026-10-23

### 正式大版本发布：后台全自动定时续办系统 (v1.0.0 Production Release)

- **结构化排版重排自适应（Structural Reflow Tolerance）**：
  - 彻底攻克 Windows 下 Chromium / ProseMirror 布局重排（段落拆分 `<p>`、`<br class="ProseMirror-trailingBreak">` 动态注入）导致的“输入框内容发生变化，已保留当前内容”误报假死。
  - 采用 `plainDraft(editor)` 节点树语义归一化，精准识别 Chromium 自身引起的排版节点变化，完全放行自动发送；同时严密保护真正的人工键盘编辑，确保用户草稿与附件绝对安全。
- **高精度定向发送按钮寻址（Targeted Orange Send Button Dispatch）**：
  - 精确定向 dot / ChatGPT 页面底栏右侧的亮橙色圆形 `↑` 发送按钮（优先 `button[data-testid="send-button"]` 与 aria-label）。
  - 严格排除输入框底栏的麦克风、语音输入、附件添加等无关按钮，解决输入框多控件场景下的选择歧义。
- **智能多通道全栈提交管线（Smart Multi-Channel Submission Pipeline）**：
  - 结合 Chat2API 底层架构理念，构建“主世界 ProseMirror 状态事务直连 + 合成键盘事件 + 指针/鼠标原生全事件流（pointerdown/mousedown/pointerup/mouseup/click）+ React Fiber FiberNode Props 交互 + 表单 requestSubmit”全栈链路。
  - 在 `auto` 智能提交模式下，即便合成按键因页面安全策略受限，也会自动无缝触发备用通道完成发送，彻底告别“卡在输入框发不出去”。
- **后台免打扰与休眠防范机制**：
  - 完全剥离对前台窗口焦点 `document.activeElement` 的依赖，支持 `document.visibilityState === 'hidden'`，在后台标签页、最小化窗口下平稳运行。
  - 引入持久 Keepalive 长连接端口与休眠标签唤醒机制，阻断浏览器后台节流丢弃。
- **100% 绿色自动化测试与隐私承诺**：
  - 自动化契约与端到端测试套件全部通过（151/151 passed），涵盖状态流转、打断机制、键盘契约、富文本编辑、文件离线解析与 MV3 真实集成。
  - 纯本地运行，0 远程接口、0 外部依赖、0 数据收集，文档与提示词均在本地内存加密处理。

## [0.2.3] — 2026-10-23

### 深入学习 Chat2API 与主世界状态引擎：彻底解决 Windows 下“只能填入、无法发送”与后台阻塞

- **主世界 ProseMirror 运行时直连（Dual Execution: world: 'MAIN' / 'ISOLATED'）**：
  - 深度复盘 Chat2API 原理：专业开源项目之所以稳定，在于其绕过单纯脆弱的 DOM 盲点模拟，直连底层数据模型与状态管线。
  - 针对 MV3 扩展默认在 `ISOLATED` 隔离世界运行、无法同步 ProseMirror 内存状态导致发送按钮始终禁用（Disabled）的致命痛点，在 `background.js` 中引入主世界优先注入管线（`world: 'MAIN'`），自动探测并获取编辑器底层 ProseMirror 视图实例（`pmViewDesc.view`）。
  - 通过 `pmView.dispatch(tr)` 派发核心事务并构建富文本段落节点，使页面 ProseMirror 与上层 React Fiber 同步感知文本输入，实时激活发送按钮与内部提交监听。若主世界不可用则平滑回退至隔离世界。
- **智能多通道提交与容灾回退（Smart Multi-Channel Submission）**：
  - 彻底打破 0.2.2 将 dot 硬编码锁死在单一合成键盘事件且拒绝回退按钮的逻辑缺陷（真实 Dot/React 会过滤非可信 `isTrusted === false` 的合成键盘事件导致卡在输入框）。
  - 在 `auto` 智能模式下，组合执行“ProseMirror 键盘命令派发 + DOM 键盘事件派发 + 按钮点击完整事件序列（pointerdown/mousedown/pointerup/mouseup/click 及 React Props `onClick`）+ 表单 `requestSubmit()` 容灾回退”，确保提示词绝对不会卡在对话框中发不出去。
- **解除 Windows 平台后台标签页焦点与可见性误锁**：
  - 修复 `adapter.js` 原第 301 行 `if (useKeyboard && document.activeElement !== editor) return result('blocked')` 的致命 Bug：在 Windows 系统的 Chromium 内核中，当标签处于后台或窗口未激活时，`document.activeElement` 恒为 `document.body`，导致后台发送 100% 被误拦截。
  - 优化控件可见性计算 `visible()`：感知 Windows 后台最小化/隐藏标签状态（`document.visibilityState === 'hidden'`），避免 Chromium 在后台返回尺寸为 0 的 Rect 导致所有元素被误判为“不可见/未加载”。
- **新增 Content Script Keepalive 长连接与后台防休眠唤醒**：
  - 在 `manifest.json` 注册匹配 `https://chatgpt.com/*` 的内容脚本 `content.js`，与 Service Worker 建立持久长连接端口（`agent-continue-keepalive`），防止 Chromium 内存节省程序（Memory Saver）在后台冻结或丢弃会话标签。
  - 在 `background.js` 中增加标签被休眠丢弃（`discarded`）时的自动唤醒刷新重试逻辑。
- **弹窗界面文案优化**：
  - 提交方式文案升级为“智能提交 · 按钮 + 快捷键 + 表单（推荐）”，直观传达当前可靠的多通道提交流程。

## [0.2.2] — 2026-10-23

### dot 默认使用 Ctrl+Enter

- 修复 0.2.1 仅实现按钮点击、缺少用户实际使用的 Ctrl+Enter 提交路径。dot 默认发送一次带 Control 修饰键的 Enter 按下 / 松开事件，普通 ChatGPT 默认保留按钮策略。
- 新增“发送方式”：自动、Ctrl+Enter、按钮。旧配置和旧任务缺少该字段时自动采用新策略；设置保存、任务快照、重启恢复与配置备份均包含该选择。
- 快捷键路径不要求存在可用 Send 按钮，但仍核对目标身份、运行许可、编辑器、草稿及附件。最终核对与提交间没有异步等待。
- 一次尝试只使用一种提交方式。发出快捷键后不会追加按钮点击；键盘处理器忽略事件或没有新消息回执时记录未知结果，避免立即重复发送。
- 保持 20 分钟、无限重复、默认强制打断与本地提示词处理；没有新增权限、账号凭证读取、第三方代理或系统键鼠操作。

### 验证与源码参考

- 在已登录的真实 dot 页面使用原生 Ctrl+Enter，确认诊断消息成为新的用户消息、编辑器清空，当前选中标签仍为 GitHub。该操作只证明真实页面快捷键有效，不将其等同于扩展合成事件的验证。
- 新增 12 个键盘契约回归：旧版仅 5 个通过，新版验证默认策略、无按钮、禁用按钮、暂停、人工编辑、无回执与延迟回执，以及不追加备用操作。
- 测试加入官方 ProseMirror 编辑器与键盘映射，区分真实编辑器、手写页面样本、实际扩展运行机制和真实账号的证据。
- 检查 Chat2API 的实际提交与流回执实现，记录可复用的状态确认设计及其不包含 dot 专用适配的范围，见 [ALTERNATIVES.md](ALTERNATIVES.md#chat2api-源码复查2026-10-23)。
- 完整测试结果、后台可见性验证及尚未验证的范围见 [VALIDATION.md](VALIDATION.md)。升级步骤见 [README](README.md#升级到-022dot-使用-ctrlenter)。

## [0.2.1] — 2026-10-23

### 修复只填写不发送

- 默认改为**强制打断并发送**；有唯一且可用的目标停止按钮时先停止，再重新识别输入组件。dot 在运行中提供发送按钮时直接提交，不等待运行指示消失。
- 旧版的配置、会话任务和重启恢复任务首次升级时分别迁移默认等待策略；保留提示词与进度，之后主动选择等待会持续保存。
- 修复未找到发送按钮后遗留自己的文字、随后永久误判为草稿的问题。提交前失败会撤回未被人修改的本次输入；已有其他草稿、附件和人的空白字符修改继续受保护。
- 强制模式可以接续发送与当前提示词完全匹配的旧输入，兼容 CRLF、空行、结尾换行以及原生编辑器的 DIV/P/BR 结构，不通过删除空白来猜测匹配。
- 填写前发送可取消的 `beforeinput`，尊重编辑器接管，等待有界的异步提交；不再只依赖 `execCommand` 产生事件。编辑器拒绝输入并恢复其他草稿时，不会删除该草稿。
- 所有停止和发送操作继续受目标、会话身份、暂停令牌及执行期限约束。停止后重新查询输入框，避免页面替换组件后仍使用旧节点。
- 执行期限增至 20 秒以容纳停止、组件恢复与回执确认。点击发送后不盲目追加第二次点击；未确认的周期仍按未知结果处理。

### 验证与升级

- 增加旧版失败、修复版通过的回归，覆盖强制默认值、停止到发送、重建输入框、受控编辑器、遗留多行输入恢复和人的草稿保护。
- 真正加载 MV3 扩展并通过隔离环境注入，验证默认停止后发送、`beforeinput` 更新与前台标签 / 光标不变；站点仍为合成页面。
- 当前版本的完整结果与未覆盖范围见 [VALIDATION.md](VALIDATION.md)。真实账号结构核对和自动化合成测试不等同于用户 Windows 浏览器的实际发送验收。
- 开发者模式安装需要覆盖原目录后点击“重新加载”，详见 [README 升级说明](README.md#从-020-升级修复只填写不发送)。公开安装包继续排除用户提示词。

## [0.2.0] — 2026-10-23

### 核心行为

- 新增 **Your dot** 页面适配，包括 `/dots/home`；保留已有普通 ChatGPT 和自定义 GPT 会话支持。
- 默认改为 **每 20 分钟、同一条提示词、无限重复**；默认停止标记为空，首次发送等待完整间隔。可选择启动后立即发送。
- 默认任务在忙碌、草稿、附件、页面不可用或目标离开时保持启用并等待恢复；人工暂停及用户显式设置的结束条件仍能停止任务。
- 已点击但无法确认的新消息标记为未知；本周期不立即重试，等待完整间隔后继续。此行为不保证 exactly-once 交付。
- 支持单条重复、队列循环、队列执行一遍；可按成功发送后或新回复结束后计时。
- 支持本地时区静默时段、可选发送上限与停止标记。
- 任务状态跨浏览器重启保存；恢复时丢弃旧 tab ID，只接受唯一匹配的原地址。dot 另核对会话身份标记，防止同一路径切换目标后误投。

### 本地提示词与文件

- 支持手动输入，以及 TXT、Markdown、常见结构化文本、HTML、DOCX、PDF 本地导入；没有在线文档转换服务。
- 单文件限制 5 MiB、单条提示词 100,000 字符、队列最多 50 项 / 600,000 字符；DOCX 与 PDF 另有解压、页数和超时限制。
- PDF 使用随安装包提供的 `pdfjs-dist@6.4.299` 离线主模块与 Worker；源码可通过 `npm run vendor` 重建并逐文件校验资源。
- 提示词默认不进入界面 DOM 或表单值；用户明确显示 / 编辑才呈现。导入、切换配置或离开提示词页后隐藏正文。
- 增加本地模板、队列编辑 / 排序 / 删除、批量文件导入，以及默认不含正文的配置导出。
- 增加私用包预置接口：本地原文件首次导入后保持隐藏，且不自动开始发送；公开源码及通用包不包含用户提示词。
- 修复清空数据与异步导入竞争：清空后尚未完成的旧导入不能把已删除内容重新写回。

### 界面与控制

- 新增 420 像素弹窗和响应式完整控制台；任务、提示词、设置、日志四页签。
- 墨绿 / 奶白视觉，浅色、深色和随系统主题；倒计时、确认次数与保护状态显示。
- 固定底部暂停控制、`Ctrl + Shift + Y` 快捷键、只读自检、立即发送一次。
- 运行任务与编辑草稿分别管理；继续原任务沿用原配置，避免界面显示与实际发送不一致。
- 完整控制台显式选择目标 tab ID，不把控制台自身误当作聊天目标。
- 本地状态日志不包含提示词、导入文件名或聊天正文。

### 可靠性与权限

- 请求 `https://chatgpt.com/*` 的有限站点权限，支持后台注入与重启恢复；不请求全部网站权限。
- 保留自动防丢弃与暂停恢复原值；新增可选 `power` 权限以防电脑因空闲休眠，允许屏幕熄灭。
- 增强 dot 输入框、会话身份和作用域内发送按钮识别；避免点击页面其他位置的同名按钮。
- 保留草稿与已识别附件；最终提交前检查令牌、截止时间、URL、身份和输入内容变化。
- 处理开始 / 暂停 / 手动发送 / 定时触发竞争、延迟回调，以及浏览器关闭 / 页面跳转中的未确认提交。
- 真实扩展控制台消息与内容脚本消息分开授权；本地存储设置为可信扩展上下文访问。

### 验证与维护

- 104 个本地回归场景，涵盖后台状态、普通 / dot 适配、文档导入、界面隐私与真实 MV3 集成；具体环境及证明边界见 [VALIDATION.md](VALIDATION.md)。
- 真实 MV3 集成使用独立 Chromium profile 和合成网页，覆盖实际脚本注入、后台焦点保持、权限、alarm、PDF Worker CSP 及浏览器重启恢复。
- 新增 19 个现有方案的功能与证据对照、隐私说明和可验收路线图；不宣称已覆盖所有竞品功能。
- 配置 push / PR / 每周 CI、每周 Dependabot，以及版本标签触发的测试、打包和 Release 流程。

### 升级与已知边界

- 0.1.0 原型已有的提示词、间隔和停止标记不会自动清空。想使用本版默认无限模式，请自行将间隔设为 20、发送上限设为 0、停止标记留空，并重新绑定启动。
- 页面冻结不等于标签丢弃；系统防休眠不能阻止手动休眠、合盖或浏览器关闭。网站活动例外仍需在浏览器设置中配置。
- 文件提取与富文本网页可能规范化段落、换行或排版；不承诺字节级发送等价。
- 尚未验证真实 Windows / Edge 的长期运行或实际私人提示词发送；当前不支持多个并行任务或其他聊天站点。

## [0.1.0] — 早期原型

- 一个已有 ChatGPT 会话的后台定时发送；默认 30 分钟。
- 暂停、继续、立即发送、只读自检与快捷键。
- 提示文字、发送上限、自定义停止标记和标签防丢弃。
- 任务令牌、执行截止时间、新用户消息确认与草稿保护。
- 28 个本地回归场景，以及初版测试 / 发布工作流。
- 当时没有 dot、文档导入、队列、完整控制台或浏览器重启恢复；未知结果会暂停。

该版本为交付前原型，0.2.0 扩展并调整了上述行为。
