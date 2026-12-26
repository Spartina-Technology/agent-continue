# Design: Agent Continue v6.7.0 — Cross-Browser Resource Coordinator, Pressure-Aware DOM Throttling & Reliability Hardening (Rev 2)

Status: Rev 3 (all Goldfish Pass 1 & Pass 2 `BLOCKER`/`MAJOR`/`MINOR` findings resolved; ready for disjoint implementation)
Base commit: `8546432` (`v6.6.1`)
Staging source integrated: `D:\Desktop\GitHub-Staging\ac-windows-pressure-1225` (`fix/windows-pressure-1225`: `27b288c`, `89b17c3`)
Auto-update strategy: **Option A** — zero new `bridge/*.mjs` files, `requiresInstallerUpgrade: false`, seamless auto-update from `v6.6.1`.

## 1. Problem

Live 32 GB Windows telemetry (`2026-12-25 20:18` to `2026-12-26 01:44`) shows that after stopping Process Lasso SmartTrim and installing the Lenovo Process Management guard (`WKU-Dispatcher-PressureGuard`), the laptop still experienced `631 / 1,142` samples under host memory pressure (`RAM < 1,536 MiB` for `3,415 s`, minimum `12 MiB` free during an `rg.exe` disk spike, and concurrent browser bursts of `+3,572 MiB` in 60 seconds). Five concrete gaps remain:

1. **No cross-browser pressure sharing or staggering on `main`.** Colleague commits `27b288c` and `89b17c3` reduced hidden-tab DOM enumeration during host pressure on a staging branch, but are not yet integrated and provide only a boolean hint without staggered cross-browser lease coordination for tab wakes, discard recovery, and idle reloads.
2. **Idle auto-reload is blind to DOM bloat.** Real Dot tabs reached `315,640` DOM nodes while JS heap stayed under configured reload thresholds; there is no `maxDomNodesReload` trigger and no 1-click safe reload button in the popup.
3. **Ten bare `telemetryDirty = true` writes and a `clearTelemetryData()` race remain** in `background.js` (fixed partially in staging `27b288c`, minus the clear-vs-flush barrier).
4. **Live Bridge visibility & safety gaps.** `/api/logs` reports `auditTotal: 0` even when `audit.jsonl` has active `openai-tunnel-stdio` entries (`1.14 MB` on disk); `/ext/browser-policy` and `/api/browser-policy` lack a server-side `workspaceReadOnly` `403` guard; `popup.js` mirrors the old `numbered_list_subkey` raw-JSON diff bug already fixed in `connect.js`.
5. **Opaque Bridge upgrade preflight failures.** `Install-WindowsBridge.ps1` `Get-BridgeDaemonObservation` collapses HTTP `423` (paused), unbound non-default `bridge-config.json` values, Node path normalization mismatches, and slow 2-second timeouts into a silent `BRIDGE_UPGRADE_IDENTITY_UNVERIFIED` error.

## 2. Technical Plan

### 2.1 Host Pressure Hysteresis & Cross-Browser Resource Coordinator (`bridge/continuity-diagnostics.mjs`, `bridge/streamable-http-server.mjs`)

- **No new `bridge/*.mjs` files.** Keep `REQUIRED_BRIDGE_FILES` and `BRIDGE_PACKAGE_ENTRIES` unchanged.
- Export `nextMemoryPressure(previous, free, total)` from `bridge/streamable-http-server.mjs` (exact staging `27b288c` contract: turns on below `min(8% * total, 3 GiB)`, clears at `>= 1.5 * threshold`; invalid inputs return `false`).
- Export `nextHostPressureLevel(previousLevel, free, total)` from `bridge/continuity-diagnostics.mjs`:
  - Returns `'normal' | 'constrained' | 'severe'`. Unknown `previousLevel` is treated as `'normal'`.
  - Invalid inputs (`!Number.isFinite`, `total <= 0`, `free < 0`, `free > total`) return `'normal'`.
  - `constrainedThreshold = Math.min(total * 0.08, 3 * 1024 ** 3)`.
  - `severeThreshold = Math.min(total * 0.04, 1.5 * 1024 ** 3)`.
  - Enters `'severe'` if `free < severeThreshold`; stays `'severe'` while `previousLevel === 'severe' && free < 1.5 * severeThreshold`.
  - Otherwise enters `'constrained'` if `free < constrainedThreshold`; stays `'constrained'` while `previousLevel !== 'normal' && free < 1.5 * constrainedThreshold`.
  - `memoryConstrained` is strictly `level !== 'normal'`.
- Export `createResourceCoordinator({ now = () => Date.now(), getMemoryInfo = () => ({ free: os.freemem(), total: os.totalmem() }), maxLeases = 64, maxPerScope = 8 } = {})` from `bridge/continuity-diagnostics.mjs`:
  - Import `os` in `bridge/continuity-diagnostics.mjs` for default `getMemoryInfo`. Clamp `maxLeases >= 1`, `maxPerScope >= 1`. Wraps `getMemoryInfo()` in `try/catch`; on throw or invalid reading, updates `pressureLevel = 'normal'` safely without crashing callers.
  - Maintains bounded in-memory `Map` of active leases (`<= maxLeases`), pruned on every call by `expiresAt <= ts`.
  - `ttlMs`: if `Number.isFinite(ttlMs)` use it, else default `25_000`; then clamp to `[5_000, 60_000]`.
  - `callerScope` is bound server-side to `ext:${reqOrigin}` (never accepted from client JSON).
  - Per-scope cap: count active leases for `callerScope` within the same priority class (`critical` vs non-critical `recovery`/`heavy`). If a single scope already holds `>= maxPerScope` active leases in that class, evict that scope's oldest lease in that class (for `critical`) or deny `{ granted: false, reason: 'scope_limit', retryAfterMs: 10_000 }` (for `recovery`/`heavy`).
  - Priority classes (`kind`):
    - `'critical'` (active send / approval / receipt): **always `granted: true`**, never blocked by pressure or lower-priority leases. If `leases.size >= maxLeases`, evict the oldest `'heavy'`, then oldest `'recovery'`, then oldest `'critical'` lease so the `Map` stays strictly bounded `<= maxLeases`.
    - `'recovery'` (tab wake / discard recovery / safe reload):
      - `severe`: `{ granted: false, reason: 'host_memory_severe', retryAfterMs: 15_000 }`.
      - `constrained`: yields if any active `'critical'` lease (`reason: 'critical_active', retryAfterMs: 6_000`), or `activeRecovery >= 1` (`reason: 'recovery_busy', retryAfterMs: 8_000`), or `ts - lastGrantedAt.recovery < 8_000` (`reason: 'stagger_cooldown', retryAfterMs: remaining`).
      - `normal`: `maxConcurrent = 2`, `minGapMs = 2_000`.
    - `'heavy'` (idle auto-reload / heavy background diagnostics):
      - `constrained` or `severe`: `{ granted: false, reason: 'host_memory_constrained' | 'host_memory_severe', retryAfterMs: 30_000 }`.
      - `normal`: yields if any active `critical`/`recovery`/`heavy` lease (`retryAfterMs: 30_000`), or `ts - lastGrantedAt.heavy < 10_000` (`reason: 'stagger_cooldown', retryAfterMs: remaining`).
  - Before inserting any non-`'critical'` lease (`'recovery'` or `'heavy'`), deny `{ granted: false, reason: 'capacity_limit', retryAfterMs: 10_000 }` when `leases.size >= maxLeases` so total active leases never exceed `maxLeases`.
  - `release({ leaseId, callerScope })`: deletes only if `entry && entry.callerScope === callerScope`; preserves `lastGrantedAt[kind]` so stagger spacing stays intact; returns `{ ok: true, released: boolean }`.
  - `refreshPressure()`: prunes expired leases, refreshes `pressureLevel` from `getMemoryInfo()`, returns `{ pressureLevel, memoryConstrained }`.
  - `getSummary()`: calls `refreshPressure()` (prunes expired leases + refreshes pressure) and returns `{ pressureLevel, memoryConstrained, active: { critical, recovery, heavy }, grantedCount, deferredCount }` — **zero** OS byte sizes, PIDs, URLs, or cross-origin lease IDs.
- **HTTP wiring (`bridge/streamable-http-server.mjs`):**
  - Authenticated `/ext/status` (GET/POST, existing `verifyToken` + `extCors`): calls `resourceCoordinator.refreshPressure()` and includes `memoryConstrained`, `pressureLevel`, and `schedulerSummary` (counts only; **note:** `/ext/status` and `schedulerSummary` never expose `osFreeMb` / `osTotalMb`, though existing `/ext/logs` continues returning `runtime.memory.osTotalMb`/`osFreeMb` for `popup.js:1756`).
  - New authenticated `POST /ext/resource-lease` (existing `verifyToken` + `extCors`, `readBody(req, 2048, { destroyOnLimit: false })` returning `413 { ok: false, error: 'payload_too_large' }` with `Connection: 'close'` on limit error, `Cache-Control: no-store`, `callerScope: ext:${reqOrigin}`):
    - `{ action: 'status' }` -> `{ ok: true, summary: resourceCoordinator.getSummary() }`.
    - `{ action: 'acquire', kind, reason?, ttlMs? }` -> `{ ok: true, granted, leaseId?, expiresAt?, reason?, retryAfterMs?, pressureLevel, memoryConstrained }`. Validates `kind` in `{'critical','recovery','heavy'}`; sanitizes `reason` (`<= 48` safe chars).
    - `{ action: 'release', leaseId }` -> `{ ok: true, released, summary }`.
    - Unauthenticated requests receive `401`/`403` with zero pressure or lease fields.
  - Attach `scheduler: resourceCoordinator.getSummary()` to `/api/status` (`:5569`) and to the `/api/logs` route wrapper (`:5638`) — **NOT** inside shared `buildLogsPayload()` so `/ext/logs` (`:5307`) does not expose local scheduler details unnecessarily.
  - Update `bridge/README.md` with the pressure-sharing and lease contract.

### 2.2 `/api/logs` Disk Audit Merge & `workspaceReadOnly` Server Guard (`bridge/streamable-http-server.mjs`)

- In `buildLogsPayload()` (`streamable-http-server.mjs:1219-1228`), when `!hasTaskId`:
  - Read recent entries from disk via `readAuditReceipts({ auditLogPath: path.join(dataDir, 'audit.jsonl'), limit: 200 })` (`limit` hard-capped at `200` by `bridge/mcp-security.mjs:457-458`).
  - Merge with `security.getRecentAudit(300)` (preserving up to `maxAuditMemory = 200` in-memory rows at `:489` and up to `300` combined unique rows).
  - Deduplicate using the **real** field name **`at`** (`bridge/mcp-security.mjs:728`, NOT `ts`) via `JSON.stringify([a.at || '', a.principal || '', a.tool || '', a.outcome || '', a.durationMs ?? '', a.reason || '', a.summary || '', a.taskId || '', a.idempotencyKey || '', a.routeUsed || '', a.artifactSha256 || ''])` (preferring disk entries when identical).
  - Sort newest-first with a strictly transitive comparator: finite `Date.parse(a.at)` values before `NaN`, descending numerically when both finite, else descending `String(a.at || '')`, capped at `300`.
  - Keep in-memory fallback when `audit.jsonl` is absent or empty.
- In `handleBrowserPolicyRoute` (`streamable-http-server.mjs:4983-5082`, serving **both** `/ext/browser-policy` at `:5194` and `/api/browser-policy` at `:5582`):
  - On `POST ${prefix}/plan` (`:4995`) and `POST ${prefix}/apply` (`:5021`), if `security.getState().workspaceReadOnly === true`, return `403 { ok: false, error: 'workspace_read_only' }` before touching `browserPolicyGovernor`. Keep `GET ${prefix}` and `POST ${prefix}/rollback` (`:5083`) allowed.

### 2.3 Extension Pressure-Aware Throttling, Staggered Recovery, `maxDomNodesReload` & Telemetry Races (`config.js`, `content.js`, `background.js`, `telemetry-store.js`)

- Integrate colleague commits `27b288c` and `89b17c3` completely:
  - `content.js`: `safeDomCount` null guard, `metricsOnly` skipping editor/overlay scans, `hostPressureUntil` + `heavyBackgroundPage` (`>= 50_000` nodes or `>= 1024 MB` heap), `omitNodeCount` 10-minute gate (`lastNodeCountAt`) on routine hidden pings under pressure, `sparse` skip of `turns`/`iframes`/`svgs`/`canvases`/`styleSheets`, `node.querySelector(turnSel)` short-circuit, `getMinScanGapMs` `15s -> 30s` under pressure/heavy hidden, and reset all **4** vars (`heavyBackgroundPage`, `hostPressureUntil`, `lastDetailSampleAt`, `lastNodeCountAt`) on teardown.
  - `background.js`: zero-clone `measureStorageUsage()`, `bumpPerfHourly(patch, now, duringFlush = false)` (passing `duringFlush = true` during flush), add `markTelemetryDirty()` in `instrumentedExecuteScript`'s `finally` block (when `meta === telemetryMeta`), change `flushTelemetryIfDirty` guard (`:825`) to **`if (!telemetryDirty || (!force && now - lastTelemetryFlushAt < TELEMETRY_FLUSH_INTERVAL_MS)) return;`** (matching staging `27b288c` — `force: true` is a no-op when clean!), replace ALL **10** remaining bare `telemetryDirty = true` lines (`:594, 648, 674, 678, 682, 1023, 1345, 5055, 7522, 8204`) with `markTelemetryDirty()`, add `updateHostPressure(health)` tracking both `hostPressureUntil` and `hostPressureLevel` (`'normal'|'constrained'|'severe'`, inferred as `'constrained'` if older Bridge only sends `memoryConstrained: true`), `sendPerfPing(tabId, timeoutMs, metricsOnly)` passing `metricsOnly` and `hostPressureUntil`, and `runBridgeSelfHealCheck` persisting `memoryConstrained` and `pressureLevel` inside `acBridgeHealth`.
  - Include `tests/manual/pressure-dom.mjs` and staging tests (`tests/execution-timeout-tests.mjs` including `markTelemetryDirty() {}` stub, `tests/page-perf-sample-tests.mjs`, `tests/telemetry-budget-tests.mjs`).
- **`telemetry-store.js` schema updates (added to WS2 ownership):**
  - Add `'tabDomBreachStreaks'` to `IN_MEMORY_MAP_KEYS` (`telemetry-store.js:43`).
  - Add `'memory-safe-reload': 9` to `MEMORY_EVENT_KIND_MAP` (`telemetry-store.js:106-117`).
  - Add `'memory-safe-reload'` to `normalizeActivityLogEntry()` `codes` (`background.js:2415`).
- **Deadlock-free `clearTelemetryData()` vs `flushTelemetryIfDirty()` barrier (`background.js:797-978`):**
  - Maintain `let telemetryClearInFlight = Promise.resolve();`.
  - `clearTelemetryData()` chains onto `telemetryClearInFlight`:
    ```js
    const prevClear = telemetryClearInFlight;
    const prevFlush = telemetryFlushInFlight;
    telemetryClearInFlight = prevClear
      .then(() => (prevFlush ? prevFlush.catch(() => undefined) : undefined))
      .then(() => chrome.storage?.local?.remove?.(removeKeys))
      .catch(() => undefined);
    ```
  - In `flushTelemetryIfDirty()`, **synchronously at entry** (BEFORE setting `telemetryFlushInFlight` or yielding!), capture `const clearBarrier = telemetryClearInFlight;`, then inside the `p = (async () => { ... })()` task `await clearBarrier;` and re-check `if (flushEpoch !== telemetryEpoch) return;` both after `clearBarrier` and right before `chrome.storage.local.set(patch)`.
  - This produces a strict DAG (`clear1 -> flush2 -> clear2`) with **zero** circular-wait deadlock and prevents any post-clear flush from racing ahead of `remove(removeKeys)`.
- **Opt-in `maxDomNodesReload` (`config.js`, `background.js`):**
  - Add `maxDomNodesReload: 0` to `DEFAULT_MEMORY_POLICY` (`config.js:63-70`). In `readMemoryPolicy()`, validate `0` or integer in `[20_000, 500_000]`, and when both `maxDomNodesReload > 0` and `maxDomNodesWarn > 0`, require `maxDomNodesReload >= maxDomNodesWarn` (matching `maxTabHeapReloadMb >= maxTabHeapWarnMb` at `config.js:116`).
  - In `background.js`: track `tabDomBreachStreaks = new Map()`, mirrored alongside `tabHeapBreachStreaks` in `collectInMemoryMapSizes` (via `telemetry-store.js`), `clearTabMemoryTracking` (`:692`), runtime state persist (`:908`) & hydrate (`:999`), `clearTelemetryData` (`:964`), `evaluateMemorySample` reload commit (`:1210`), and **`chrome.tabs.onUpdated` (`:8164`, `:8169`)** so navigation clears stale streaks.
  - Restructure `evaluateMemorySample` (`:1146-1149`) so it does **NOT** early-return when heap reload isn't configured/breached — evaluate `tabDomBreachStreaks` independently:
    - If `policy.maxDomNodesReload === 0`: `tabDomBreachStreaks.delete(tabId)`.
    - Else if `Number.isFinite(domNodes)`: increment if `domNodes >= policy.maxDomNodesReload`, else `tabDomBreachStreaks.delete(tabId)`.
    - **Crucial:** If `sample.domNodes === null` (pressure-skipped sample), **do NOT delete** `tabDomBreachStreaks`!
    - Proceed to the existing 8-guardrail safe idle reload when `heapStreak >= 2 || domStreak >= 2` (always running a fresh non-`metricsOnly` `sendPerfPing(tabId, 3000, false)` preflight — NEVER authorize reload from a `metricsOnly` sample!).
- **Cross-browser stagger lease & in-browser stagger (`background.js`):**
  - Add `requestBridgeResourceLease({ kind, reason, ttlMs, timeoutMs })` and `releaseBridgeResourceLease(leaseId)`:
    - Checks BOTH `acExtToken` AND `await hasBridgeOriginAccess()` (`background.js:3065`) before calling `discoverBridgeOrigin({ retryOnce: false })` (never triggers unconsented loopback probes!).
    - Caches last successful bridge origin/port with a `15_000 ms` negative-cache backoff on offline/error so offline checks don't fan out across `39140..39150` repeatedly.
    - Uses `fetch` with `AbortController` (`timeoutMs = 1500` for `'recovery'`/`'heavy'`, `400` for `'critical'`). Zero new manifest permissions and zero literal non-39140 loopback URLs (`CWS_PURE` clean).
    - **Strictly fail-open**: returns `{ granted: true, fallback: true }` when unpaired, missing host permission, offline, HTTP `404` (older Bridge), non-2xx, or timeout.
  - Maintain `let lastLocalRecoveryAt = 0;` (`LOCAL_RECOVERY_STAGGER_MS = 6_000`) to stagger concurrent reloads/discard wakes inside one browser even when unpaired.
  - Exact lease sites:
    1. `evaluateMemorySample` idle reload (`:1210-1225`): check `lastLocalRecoveryAt` and acquire `'heavy'` lease before `chrome.tabs.reload`; on deferral, call `logSkipped('bridge-stagger-deferred')` keeping streaks intact; update `lastLocalRecoveryAt` on reload; release in `finally`.
    2. `recoverAdmission` discarded-tab reload (`:3939`): check `lastLocalRecoveryAt` and acquire `'recovery'` lease; after awaiting, re-check `settled || pending.closed || pending.confirmedReceipt` and task state before `chrome.tabs.reload?.(tabId)`; release lease via `.finally(...)`. On deferral, leave `pendingDiscardWakeTabIds` clean and let retry cycle re-evaluate instead of stampeding.
    3. `rebindOrphanedJobIfUnique` discarded-tab reload (`:7448`): check `lastLocalRecoveryAt` and acquire `'recovery'` lease; on deferral, skip wake cleanly for this pass; release in `finally`.
    4. `executeActiveSendLifecycle` discarded-tab reload (`:5709`): active user send — proceed immediately without blocking, triggering an unawaited fire-and-forget `'critical'` lease when `hostPressureUntil > Date.now()` (releasing in `.finally` once the send settles) so peer browsers yield.
    5. `commitRun` (`:4830+`, post-`permit` validation, before `prepareStable()`): strictly unawaited (`void`) fire-and-forget `'critical'` lease when `hostPressureUntil > Date.now()` so peer browsers yield while the active send never incurs discovery latency; release on completion in `finally` if a `leaseId` was obtained.
- **`SAFE_RELOAD_TAB` message handler (`background.js`):**
  - Add `'SAFE_RELOAD_TAB'` to `ownExtensionPage` allowlist (`:7543`).
  - Validates integer `message.tabId` (optional `message.taskId` disambiguation) matching an existing task in `getTasks()` (else `{ ok: false, code: 'task_not_found' }`).
  - Checks `isSafeManualReloadJob(cur, ts)`: `cur.phase === 'idle' && (cur.submissionFenceUntil || 0) <= ts && !inFlightTaskIds.has(cur.id) && !cur.awaitingReply && !cur.manualSubmissionPending && !cur.pendingRecovery` (else `{ ok: false, code: 'in_flight' }`).
  - Fetches `liveTab = await chrome.tabs.get(tabId)`: rejects `tab_unavailable` if missing, `discarded`, `audible`, `status !== 'complete'`, or `!validateTarget(liveTab.url) || normalizeUrl(liveTab.url) !== job.url`. *(Allows `liveTab.active === true` because the user explicitly clicked the button!)*
  - Runs fresh non-`metricsOnly` `sendPerfPing(tabId, 3000, false)`; rejects fail-closed with `preflight_failed`, `draft_present`, `assistant_busy`, or `modal_open`.
  - Acquires `'recovery'` lease (fail-open if offline/older Bridge; if deferred, returns `{ ok: false, code: 'stagger_deferred', retryAfterMs }`).
  - Immediately before reloading, re-verifies inside `transact(...)`: `isSafeManualReloadJob(cur, Date.now())` and fresh `chrome.tabs.get(tabId)` (`!discarded && !audible && status === 'complete' && validateTarget(url) && normalizeUrl(url) === cur.url`), deleting `pendingDiscardWakeTabIds.delete(tabId)`, `tabHeapBreachStreaks.delete(tabId)`, `tabDomBreachStreaks.delete(tabId)`, and `tabPerfPrevCounters.delete(tabId)` atomically before releasing the lock.
  - Reloads `chrome.tabs.reload(tabId, { bypassCache: false })`, updates `lastLocalRecoveryAt`, records `'memory-safe-reload'` (`action: 'reload'`), releases lease in `finally`, and returns `{ ok: true }`.

### 2.4 Popup UI & Harness Fix (`popup.html`, `popup.js`, `popup.css`, `i18n-html.js`, `i18n-popup.js`, `tests/connect-page-tests.mjs`)

- Fix `popup.js:2916-2936` `formatBpDiffValue(value, kind)` (pass `change.kind` at `:3024-3025`): align with `connect.js:1716-1736` (`kind === 'numbered_list_subkey' || value.kind === 'numbered_list_subkey' || (Object.hasOwn(value, 'subkeyExisted') && Array.isArray(value.entries))`), handling `subkeyExisted === false` -> `t('未设置')`, `entries` / `addedPatterns` / `additions` cleanly (never raw JSON).
- Wire `maxDomNodesReload` into all 5 places in `popup.js`: `DEFAULT_MEMORY_POLICY_UI` (`:161`), `syncMemoryPolicyForm` (`:1730`), `saveMemoryPolicy` (`:1898-1916`), dirty-tracking `policyInputId` array (`:2798`), plus `#memoryMaxDomNodesReload` (`0` or `20000..500000`, step `1000`, default `0`) inside `popup.html:252-279`.
- **Layout-safe placement** (do NOT drop a 5th chip into the 4-column `.memory-metrics-grid` at `popup.html:217-234` / `popup.css:1991-1993, 2103`): place a compact full-width action/status bar (`.memory-action-row`) directly below `.memory-metrics-grid` (above `#memoryWarnHint`) containing:
  - Read-only Host Pressure pill (`#memoryHostPressure`: `Normal` / `Constrained` / `Severe` / `--`, populated from `acBridgeHealth.pressureLevel` or `memoryConstrained`, zero raw OS bytes).
  - 1-click `#safeReloadTabBtn` button calling `SAFE_RELOAD_TAB` for the active task's `tabId` + `taskId` (disabled when no valid integer `tabId`), with inline status feedback via `textContent` only (zero new `innerHTML`, zero `window.confirm`, zero CJK in EN).
- Add EN/ZH entries in `i18n-html.js` / `i18n-popup.js` cleanly.
- Fix `tests/connect-page-tests.mjs:235-239`: add `bannerResizeObservers: []` to VM `ctx`.

### 2.5 Installer Upgrade Diagnostics Hardening (`bridge/Install-WindowsBridge.ps1`, `bridge/bridge.test.mjs`)

- **Resolve unbound `bridge-config.json` defaults ONCE at script scope** (before `$effectiveMode`, `Assert-BridgePayloadUpdateAllowed`, `Build-BridgeCliArgLine`, and `one-click`!):
  - When `!$PSBoundParameters.ContainsKey('Mode')`, `'Port'`, or `'OpenAIProfile'`, read `bridge-config.json` (if present and readable JSON) and validate `mode` (`openai|auto|tailscale|cloudflare|local`), `port` (`1024..65535`), and `openaiProfile` (`^[a-z0-9][a-z0-9_-]{0,48}$`) matching `bridge/windows-bridge-cli.mjs:462-477, 1995-1998`. Never silently fall back to re-registering a non-default daemon under default values!
- In `Get-BridgeDaemonObservation` (`bridge/Install-WindowsBridge.ps1:254-363`):
  - Return a descriptive sanitized `Reason` on every non-`Authenticated` / non-`Absent` branch (and in `catch`, never swallowing the reason silently).
  - Explicitly handle HTTP `423` from `/api/runtime-identity` as `@{ State = 'Paused'; Reason = 'bridge_paused_423' }`; throw a clear `BRIDGE_UPGRADE_PAUSED` message in `Assert-BridgePayloadUpdateAllowed` AND in `Start-BridgeDaemonWithVerifiedIdentity` (`:1549`) when `State -eq 'Paused'` (keep `423` enforced in `bridge/streamable-http-server.mjs:5540`!).
  - Guard `if (-not $nodeExe)` before `[IO.Path]::GetFullPath($nodeExe)` (because `:610` and `:632` call preflight while `$nodeExe` can be `$null`!) and normalize both `$nodeExe` and process `.Path` via `[IO.Path]::GetFullPath(...)` before `-ine` comparison.
  - Raise `/api/runtime-identity` `Invoke-RestMethod` timeout from `2s` to `5s`.
  - Filter `Get-NetTCPConnection -State Listen` explicitly, catching `ObjectNotFound` / empty listener results cleanly without swallowing genuine CIM failures.
  - Sanitize `Reason` before emitting in thrown error messages (never print tokens or user paths).
- Append targeted regression tests in `bridge/bridge.test.mjs` (keep `bridge/install-bridge.ps1` untouched, pure 7-bit ASCII without BOM).

## 3. Alternatives Considered

1. **Adding a new `bridge/resource-coordinator.mjs` file:** Rejected. Breaks Option A seamless auto-update from `v6.6.1`. Placing `nextHostPressureLevel` and `createResourceCoordinator` in `bridge/continuity-diagnostics.mjs` preserves zero new `bridge/*.mjs` files.
2. **Blocking active sends under `severe` host memory pressure:** Rejected. Active user/Dot sends must always progress (`critical` always grants); only lower-priority wakes, discard recoveries, and idle reloads yield.
3. **Removing HTTP `423` from `/api/runtime-identity` when paused:** Rejected. Preserves the Kill Switch pause contract; `Install-WindowsBridge.ps1` classifies `423` explicitly as `BRIDGE_UPGRADE_PAUSED`.
4. **Silently mutating `HKCU`, Firefox `user.js`, `prolasso.ini`, or restarting `LenovoProcessManagement`:** Rejected. `WKU-Dispatcher-PressureGuard` and `BrowserSavings` `5/5` are already deployed and live; `v6.7.0` leaves them completely untouched.
5. **Deduplicating `resumeJob` prompt storage in `v6.7.0`:** Deferred to `v6.8.0`. Fifteen test files assert `state.local.resumeJob` and prompt duplication is ~3.2% of the 10 MB quota.

## 4. Implementation Plan (Disjoint File Ownership)

| Workstream | Files | Verification |
|---|---|---|
| **WS1** (Bridge coordinator + audit + guard) | `bridge/continuity-diagnostics.mjs`, `bridge/streamable-http-server.mjs`, `bridge/README.md`, `tests/host-pressure.test.mjs`, `tests/browser-resource-policy.test.mjs` | `node --test tests/host-pressure.test.mjs tests/browser-resource-policy.test.mjs` |
| **WS2** (Extension throttling + stagger + DOM reload + barrier) | `config.js`, `content.js`, `background.js`, `telemetry-store.js`, `tests/execution-timeout-tests.mjs`, `tests/page-perf-sample-tests.mjs`, `tests/telemetry-budget-tests.mjs`, `tests/manual/pressure-dom.mjs` | `node --test tests/execution-timeout-tests.mjs tests/page-perf-sample-tests.mjs tests/telemetry-budget-tests.mjs tests/multi-tab-parallel-tests.mjs` |
| **WS3** (Popup UI + connect test fix) | `popup.html`, `popup.js`, `popup.css`, `i18n-html.js`, `i18n-popup.js`, `tests/connect-page-tests.mjs` | `node --check popup.js`, `cws-pure-tests.mjs`, `connect-page-tests.mjs`, Playwright screenshots (light `650`, dark `1280`, narrow `380`, EN/ZH) |
| **WS4** (Installer preflight diagnostics) | `bridge/Install-WindowsBridge.ps1`, `bridge/bridge.test.mjs` | PowerShell AST `0` errors + `node --test bridge/bridge.test.mjs` |
| **Integration & Release** | Parity files (`manifest.json`, `package*.json`, `CHANGELOG.md`, `whats-new.*`, `README*.md`, `LOAD-UNPACKED.md`, `docs/*`, `docs/figures/*`, `native/bootstrap/payload/*`, version pins in tests) | Goldfish code review `GO`, visual cold-read, full Node + Playwright + Python suites, `check_version_parity.py --expected 6.7.0`, `render_drawio_svg.py --check`, build 6 `dist/` assets, commit/tag/push `v6.7.0` as `Yingda-Yu`, publish via `tar \| ssh yingda-18`, upgrade live Bridge & verify |

### Acceptance Criteria

1. Authenticated `/ext/status` exposes `memoryConstrained`, `pressureLevel`, and `schedulerSummary` (zero raw OS bytes); `POST /ext/resource-lease` enforces origin-bound leases with per-scope caps, `critical` always grants with bounded eviction, `recovery`/`heavy` defer under pressure; unauthenticated callers get `401`/`403` with zero pressure/lease fields; `scheduler` appears on `/api/status` & `/api/logs` wrapper (not `/ext/logs`).
2. `/api/logs` merges `audit.jsonl` (deduped on `at`, capped at `300`) so live `openai-tunnel-stdio` calls report `auditTotal > 0`; `/ext/browser-policy` and `/api/browser-policy` return `403 workspace_read_only` on `plan`/`apply` when `workspaceReadOnly === true` while keeping `GET` and `rollback` allowed.
3. Staging `27b288c` + `89b17c3` optimizations are integrated cleanly: hidden tabs under pressure skip secondary DOM counts & 10-min node counts; all 10 bare `telemetryDirty = true` lines use `markTelemetryDirty()`; `flushTelemetryIfDirty` captures `clearBarrier` synchronously at entry (zero deadlock!); `telemetry-store.js` includes `tabDomBreachStreaks` and `'memory-safe-reload': 9`; `maxDomNodesReload` defaults to `0`, enforces `>= maxDomNodesWarn` when both `> 0`, and preserves `tabDomBreachStreaks` when `domNodes === null`; `SAFE_RELOAD_TAB` fails closed on draft/busy/modal/in-flight/discarded/audible/url-mismatch while permitting user-active tabs; lease requests gate on `hasBridgeOriginAccess()` and fail open cleanly when offline/older Bridge.
4. `popup.js` renders `numbered_list_subkey` `before`/`after` cleanly without raw JSON, exposes `maxDomNodesReload`, layout-safe `.memory-action-row` with Host Pressure pill and 1-click `#safeReloadTabBtn` (EN/ZH, 0 CJK in EN, 0 overflow at `380`/`650`/`1280`, zero new `innerHTML`/`window.confirm`), and `tests/connect-page-tests.mjs` passes.
5. `Install-WindowsBridge.ps1` resolves unbound `bridge-config.json` defaults at script scope, returns sanitized `Reason`, handles HTTP `423` (`BRIDGE_UPGRADE_PAUSED`) in both preflight and post-start check, guards `$null` `$nodeExe` before `GetFullPath`, handles empty `Get-NetTCPConnection -State Listen`, uses 5s timeout, and parses with `0` AST errors.
6. `v6.7.0` passes fresh-context Goldfish code review (`GO`), rendered visual cold-read, full test/parity/diagram/ASCII-BOM gates, publishes 6 verified Release assets as `Yingda-Yu`, upgrades the live Bridge to `6.7.0-*` without altering `HKCU`/`prolasso.ini`/`WKU-Dispatcher-PressureGuard`, and confirms live `auditTotal > 0`.
