# Design: Agent Continue v6.5.0 — Memory Optimization, Multi-Browser Efficiency & Full Telemetry (Rev 2)

> Status: Rev 2 (incorporates all 12 findings — 5 BLOCKER, 6 MAJOR, 1 MINOR — from fresh-context Goldfish design review `1d48d66f-ff85-46f8-817d-0368e4bbda6d`).
> Baseline: `v6.4.0 @ 7cb2b91` (live Bridge `6.4.0-3b86e141dbf4`)
> Evidence inputs: Live Windows host RAM profile (`#722`, 631 procs on 31.71 GB host), telemetry architecture audit (`#723`), static leak & `agent-continue-activity (6).json` forensic audit (`#724`, all 52 historical logs inspected).

## 1. Problem

A user running six separate Chromium browser binaries with Agent Continue reported severe laptop memory exhaustion (task manager at `31.3 / 31.7 GB` RAM and `D:` pagefile SSD pegged at 100%) and suspected a multi-GB memory leak in the browser extension. Our live host profiling and forensic audit of all historical activity logs prove that **Agent Continue is not leaking gigabytes** (its Node Bridge stack totals `276.3 MB`, its extension storage is `0.15–5.27 MB` per profile, and steady-state in-tab JS heap is `~1–5 MB`; in fact, continuing the exact same Dot session from `v6.0.0` log `(2)` to `v6.4.0` log `(6)` saw renderer `heapUsedMb` **drop** from `2,445 MB` to `2,016 MB` across `+491` scans / `+14.1 h`). The real multi-GB RAM consumption comes from:

1. Six separate browser binaries (`chrome`, `msedge`, `Chrome-SxS`, `Edge-Beta`, `Edge-SxS`, `Edge-Dev`) using `24.86 GB` private commit (`4.24 GB`/browser avg, including a `3.41 GB` Chrome-SxS Canary main-process leak), heavy third-party extensions (`2.87 GB` Adblock Plus, `212 MB` Grammarly), and `30.2 GB` private commit from non-browser desktop apps.
2. Agent Continue **intentionally** holding `autoDiscardable: false` and an exclusive WebLock (`agent-continue-keepwarm-...`, toggled via runtime message `AC_KEEP_WARM`) 24/7 on bound tabs, which prevents Chromium Memory Saver / Edge Sleeping Tabs / BFCache from freeing multi-day `1–3.5 GB` Dot SPA heaps even when idle.
3. High background storage/GC churn and slow sends in Agent Continue (`PAGE_PERF_SAMPLE` rewriting the entire `tasks`/`resumeTasks` job objects including 30–200 KB prompts every 60 s per tab; `WAIT_RUN` calling `checkRun()` + `storage.session.get` twice per `50 ms` wait; re-injecting 343 KB `pageAction` and 39 KB `editorCommit` on Dot where `editorCommit` always returns `unsupported-view`; `pre-html` chunk ceiling capped at `12,000` chars).
4. Severe telemetry blind spots and incident-log noise (`51.5%` of `incidentLogs` are benign 20 s lease renewals; `leaseRenewals > 0` evicts real failures from `incidentDeliveries`; no time-series memory/DOM/SW/storage/`executeScript` telemetry; only 1 tab's single `pagePerf` snapshot exported; `logs: 200` / `deliveries: 20` ring buffers are too small; `support.js` omits `pagePerf` & `deliveryEvictions`; Bridge `/api/logs` omits `process.memoryUsage()` and OS free RAM).
5. Small real leak-hygiene gaps and a misleading `composer-unavailable` diagnostic when `waitCancelled` fires without revocation.

This release eliminates Agent Continue's own RAM/I/O overhead, lets Chromium reclaim idle tab heaps safely by default (`keepWarmMode: 'active-only'` + opt-in safe idle reload), fixes the small leak-hygiene and diagnostic-noise defects, and upgrades telemetry to a privacy-safe, strictly bounded `< 1.5 MB` schema (`version: 8`) so future multi-browser memory spikes can be diagnosed instantly from exported logs or the Logs tab UI.

## 2. Technical Plan

### 2.1 Memory Policy, Dedicated Telemetry Alarm & Controlled Keep-Warm Lifecycle (`config.js`, `background.js`, `popup.*`, `i18n-*`)

Store `memoryPolicy` as a **dedicated browser-wide key** `chrome.storage.local.memoryPolicy` (leaving per-task `DEFAULT_CONFIG` / `readConfig()` shape 100% unchanged):

```js
export const DEFAULT_MEMORY_POLICY = Object.freeze({
  keepWarmMode: 'active-only',          // 'always' | 'active-only' | 'off'
  autoReleaseKeepWarmOnIdleMs: 120_000, // 0 or 10_000..3_600_000
  maxTabHeapWarnMb: 768,                // 0 (off) or 128..8192
  maxTabHeapReloadMb: 0,                // 0 (default off, opt-in) or 256..16384 (>= warn when both > 0)
  maxDomNodesWarn: 15_000,              // 0 (off) or 1000..200_000
  idleReloadCooldownMin: 30,            // 5..1440
});
```

- `readMemoryPolicy(raw)`: validates strict own-data types/bounds (`maxTabHeapReloadMb > 0 && maxTabHeapWarnMb > 0 && maxTabHeapReloadMb < maxTabHeapWarnMb` throws), throws localized `Error` via `t(...)` on invalid input, returns plain object with all 6 fields. Legacy missing/null resolves to `{ ...DEFAULT_MEMORY_POLICY }`.
- **Privileged SW message authorization (FIX BLOCKER #1):** Add `'GET_MEMORY_POLICY'`, `'SET_MEMORY_POLICY'`, and `'GET_TELEMETRY_SUMMARY'` to the `ownExtensionPage` guard at `background.js:6291` (blocking `sender.tab` and any non-extension-page caller). `SET_MEMORY_POLICY` validates via `readMemoryPolicy()`, writes `chrome.storage.local.memoryPolicy`, updates in-memory `cachedMemoryPolicy`, and immediately re-syncs keep-warm + `autoDiscardable` + `TELEMETRY_ALARM` across all bound tabs.
- **Dedicated lightweight alarm (FIX BLOCKER #3):** Do NOT piggyback on `ALARM_NAME` (`background.js:2272-2276`), whose first firing waits `intervalMinutes` (20 min..7 days). Create `TELEMETRY_ALARM = 'ac-telemetry-keepwarm'` with `periodInMinutes: 1` (created when any task is enabled, cleared on `PAUSE_ALL` / `CLEAR_DATA` / zero enabled tasks). Each tick:
  1. Evaluates `shouldProtectTabNow()` on bound tabs and releases idle `agent-continue-keepwarm-...` WebLocks + sets `autoDiscardable: true` once idle past `autoReleaseKeepWarmOnIdleMs`.
  2. Every `>= 120_000 ms` since `lastPerfPullAt`, sends `AC_PERF_PING` to bound tabs (skipping tabs without active jobs), updates `tabPerfLatest` + `telemetryBuffer`, runs idle-reload evaluation if `maxTabHeapReloadMb > 0`, and flushes dirty telemetry keys to `chrome.storage.local`.
- **Single protection predicate & self-heal coordination (FIX BLOCKER #2):**
  Add `shouldProtectTabNow(job, policy, now = Date.now())`:
  - If `!job?.enabled || job.preventDiscard === false`: returns `{ keepWarm: false, preventDiscard: false }`.
  - If `policy.keepWarmMode === 'always'`: returns `{ keepWarm: true, preventDiscard: true }` (exact `v6.4.0` behavior).
  - If `policy.keepWarmMode === 'off'`: returns `{ keepWarm: false, preventDiscard: job.phase === 'sending' || inFlightTaskIds.has(job.id) }`.
  - If `policy.keepWarmMode === 'active-only'` (default): returns `true` for BOTH `keepWarm` and `preventDiscard` when `job.phase === 'sending' || inFlightTaskIds.has(job.id) || job.awaitingReply || job.manualSubmissionPending || job.pendingRecovery || (now - lastTabActivityAt(job, now)) < policy.autoReleaseKeepWarmOnIdleMs` (where `lastTabActivityAt` takes `Math.max(job.startedAt || 0, job.lastAttemptAt || 0, job.lastUserStartAt || 0, tabLastActiveAt.get(job.tabId) || 0)` — so immediately after task start, `autoDiscardable` is `false`, preserving `background-state-tests.mjs:152-155`, `background-v2-tests.mjs:4247-4276`, `mv3-integration-tests.mjs:362`, and `v522-resilience-perf-tests.mjs:1929`!). Once idle past `autoReleaseKeepWarmOnIdleMs`, returns `{ keepWarm: false, preventDiscard: false }`.
  - **Every** keep-warm / `autoDiscardable` call site MUST go through `shouldProtectTabNow()` (`protectFromDiscard`, `onUpdated` `autoDiscardable === true` at `6868-6893`, `isComplete` at `7075`, `frozen === false` at `7129`, `rebindOrphanedJobIfUnique` at `6250`, frozen wake `AC_WAKE_PING` at `4512-4559`, and `3503`, `3543`, `3574`, `START`/`RESUME`).
  - Maintain bounded `intentionallyUnprotectedTabs = new Set()` (cap 64): before calling `chrome.tabs.update(tabId, { autoDiscardable: true })`, add `tabId` (and re-clear on re-protect or `tabs.onRemoved`). Inside `onUpdated({ autoDiscardable: true })`, if `intentionallyUnprotectedTabs.has(tabId)` or `!shouldProtectTabNow(...).preventDiscard`, do NOT self-heal `autoDiscardable` back to `false` (prevents infinite ping-pong!).
  - Track `keepwarm-acquired` / `keepwarm-released` in `telemetryMeta.tabLifecycle` and `memoryEvents` (never spam main `logs` on routine keep-warm transitions).
- **Opt-in safe idle tab reload (`maxTabHeapReloadMb > 0`, default `0` = off; FIX MAJOR #6):**
  - Track consecutive samples exceeding `maxTabHeapReloadMb` per `tabId` in `tabHeapBreachStreaks` (reset on drop below threshold, navigation, reload, or `CLEAR_DATA`).
  - Trigger `chrome.tabs.reload(tabId, { bypassCache: false })` **only when ALL** guardrails pass:
    1. `policy.maxTabHeapReloadMb > 0` and `consecutiveOverThreshold >= 2`.
    2. `job.enabled === true && job.phase === 'idle'`.
    3. `!job.awaitingReply && !job.manualSubmissionPending && !job.pendingRecovery && !job.needsAttention && !inFlightTaskIds.has(job.id)`.
    4. `tab` exists, `tab.active === false`, `tab.discarded !== true`, `tab.status === 'complete'`, `tab.audible !== true`, URL still matches `siteKindFromUrl` / `normalizeUrl(job.url)`.
    5. `(job.submissionFenceUntil || 0) <= now`.
    6. `job.nextAt - now >= 30_000`.
    7. `now - (lastIdleReloadAt.get(tabId) || 0) >= policy.idleReloadCooldownMin * 60_000`.
    8. **Fail-closed live check:** fresh `AC_PERF_PING` sent right before reload returns `{ ok: true, sample: { composerHasDraft: false, assistantBusy: false, modalOpen: false, ... } }`. If the ping fails, times out, or any of the three flags is not strictly `false`, skip reload and emit `memory-reload-skipped` (rate-limited once per cooldown window per tab).
  - Delete `pendingDiscardWakeTabIds.delete(tabId)` before calling `chrome.tabs.reload(tabId, { bypassCache: false })` so `onUpdated` `isComplete` does not trigger a fast-wake send 1.5 s after reload. Do NOT trigger fake `unknown` pause or increment `unknownCount`. Record `memory-idle-reload` in `logs`, `incidentLogs`, `memoryEvents`, and `perfHourly.memReloads`.
  - Non-blocking `memory-threshold-warn` fires (rate-limited once per 30 min per tab) whenever `heapUsedMb >= maxTabHeapWarnMb` (`> 0`) or `domNodes >= maxDomNodesWarn` (`> 0`).
- **No `setJob()` on `PAGE_PERF_SAMPLE` (`background.js:6258-6272`):**
  - `handlePagePerfSample()` validates sender + `sanitizePagePerfSample(message)`, updates in-memory `tabPerfLatest` (`Map<tabId, { at, targetKind, sample }>`, cap 64) + appends to `telemetryBuffer`, and marks `perfLatestSummaryDirty = true`. **Zero `transact()`, zero `setJob()`, zero `storage.session.set`, zero `storage.local.set` per 60 s ping!**
  - `stored.perfLatestSummary` exact schema: `{ updatedAt, sample: { longTasks, maxLongTaskMs, scanCount, scanMsMax, scanMsP95, heapUsedMb?, heapPeakMb? } }` (same 5+2 keys as `activity-export.js` `sanitizePagePerf`, written during the `<= 120 s` telemetry flush / export / popup summary / `onSuspend`). `popup.js` and `support.js` read `telemetrySummary.pagePerf ?? stored.perfLatestSummary?.sample ?? sessionJob?.pagePerf ?? stored.resumeJob?.pagePerf`.
  - Update the two existing tests that assert `job.pagePerf` (`tests/auto-allow-optin-tests.mjs:3236-3237` and `tests/background-v2-tests.mjs:6154-6172`) to assert zero `setJob()` rewrite and updated `perfLatestSummary` / `GET_TELEMETRY_SUMMARY` instead!

### 2.2 Bounded Telemetry Store & `version: 8` Export Schema (`telemetry-store.js`, `delivery-diagnostics.js`, `activity-export.js`, `background.js`, `content.js`)

Create pure zero-`chrome.*` module `telemetry-store.js` (AND add `"telemetry-store.js"` to **both** `CWS_PURE_RUNTIME_FILES` and `RUNTIME_FILES` in `scripts/package.py` — **FIX BLOCKER #5**!):

| Storage Key (`chrome.storage.local`) | Cap | Encoding | Typical | Worst Case |
| --- | ---: | --- | ---: | ---: |
| `logs` | **500** (was 200) | `{ at, event, message (<=240 chars), diagnostic }` | ~180 KB | ~375 KB |
| `deliveryDiagnostics` | **60** (was 20) | Existing trace (`history <= 64`) | ~120 KB | ~288 KB |
| `incidentLogs` | **300** (was 200) | Failures/holds/anomalies only (routine excluded) | ~120 KB | ~225 KB |
| `incidentDeliveries` | **60** (was 20) | 30 reserved real-failure + 30 recent non-routine | ~120 KB | ~288 KB |
| `perfTimeline` | **360** tuples | `[dtSec, slotIdx, targetCode, flags, heapUsedMb, heapTotalMb, heapLimitMb, domNodes, turns, iframes, svgs, longTasksD, maxLtMs, scansD, scanMaxMs, scanP95Ms, mutRecD, mutIgnD, visCode, keepWarm, extListeners]` (`~85 B/row`) | ~15 KB | ~31 KB |
| `swTimeline` | **180** tuples | `[dtSec, uptimeSec, heapUsedMb, heapTotalMb, storageKb, activeTabs, enabledTabs, kwDesired, kwActive, execScriptD, execErrD, execMaxMs, transactPeak, lockWaitMaxMs, mapEntriesTotal]` (`~68 B/row`) | ~8 KB | ~13 KB |
| `perfHourly` | **72** buckets | `[hourOffset, samples, heapMin, heapP50, heapMax, domMax, ltSum, sends, failures, timeouts, discards, freezes, memWarns, memReloads, swBoots, storageKbMax]` (`~160 B/row`) | ~6 KB | ~12 KB |
| `memoryEvents` | **60** tuples | `[at, kindCode, slotIdx, targetCode, heapUsedMb, heapLimitMb, domNodes, actionCode]` (`~80 B/row`) | ~2 KB | ~5 KB |
| `telemetryMeta` | 1 object | `swBootCount`, `swBootReason`, `swStartedAt`, `storageBytesTotal`, `storageBytesByKey` (fixed allowlist), `inMemoryMapSizes` (explicit allowlist below), `executeScript` `{calls, errs, argBytesHist, resBytesHist, msHist}`, `promptLenHist`, `chunkCountHist`, `chunkSizeHist`, `tabLifecycle`, `contention`, `shedCount` | ~10 KB | ~18 KB |
| `perfLatestSummary` | 1 object | `{ updatedAt, sample }` (5+2 `pagePerf` keys) | <1 KB | <1 KB |
| `activityStats` + `deliveryEvictions` + `diagnosticsHealth` | existing | Cumulative fixed-enum maps | ~4 KB | ~9 KB |
| **TOTAL TELEMETRY** | — | **100% bounded** | **~585 KB** | **~1.26 MB** |

- **Exact `inMemoryMapSizes` allowlist (`telemetry-store.js`)**: `lastDialogPingAt`, `pendingPageResults`, `revokedRuns`, `runWaiters`, `verifiedTopDocuments`, `pendingStopIntentsByTask`, `pendingRunIds`, `recoveryVerifyByTask`, `inFlightTaskIds`, `lastOriginDispatchAt`, `activeKeepWarmTabs`, `desiredKeepWarmTabs`, `autoDiscardProtectAt`, `pendingDiscardWakeTabIds`, `orphanWakeAttempts`, `spaRebindTimers`, `unboundTabRetries`, `chunkFailureStreaks`, `nativeBridgeDiagnosticTimes`, `exceptionDedupMap`, `diagnosticSnapshots`, `activityEvents`, `incidentStatsEvents`, `tabPerfLatest`, `runPermitCache`, `unsupportedEditorDocs`, `tabHeapBreachStreaks`, `lastIdleReloadAt`, `intentionallyUnprotectedTabs`, `pendingStartReservationByTask`, `intentVersionByTask`, `failedStopVersionByTask` (32 explicit fixed-key integer counts; `>= 0`).
- **Flush cadence & byte-quota shedder**: flush dirty telemetry at most every `120 s` (via `TELEMETRY_ALARM`), and eagerly on export, `GET_TELEMETRY_SUMMARY`, `memory-threshold-warn` / `memory-idle-reload`, and best-effort `chrome.runtime.onSuspend` (MV3 does not guarantee `onSuspend` completes). Before flushing, check `chrome.storage.local.getBytesInUse?.(null)` (fallback to cached UTF-8 byte estimate). If total `> 8.5 MB` OR telemetry `> 1.5 MB`, shed oldest `25%` of `logs` + `deliveryDiagnostics` (and `perfTimeline` if telemetry alone still `> 1.5 MB`), increment `telemetryMeta.shedCount`, record `telemetry-shed`, surface `coverage.telemetryShed`, and never block `setJob` / `PAUSE` / user config.
- **Content script pull (`content.js`) — ZERO `setInterval`**:
  - Keep `PAGE_PERF_SAMPLE` shape **100% backward-compatible** (`{ type: 'PAGE_PERF_SAMPLE', longTasks, maxLongTaskMs, scanCount, scanMsMax, scanMsP95 }`, plus optional `heapUsedMb`/`heapPeakMb` only when `performance.memory` exists).
  - Add new monotonic counters inside `content.js`: `mutRecTotal` (incremented by `records.length` in `MutationObserver` callback), `mutIgnTotal` (incremented per ignored mutation record), `scanSkippedHidden` (incremented when a scan skips due to hidden throttling), `scanErrors` (incremented in scan `catch`).
  - Add `AC_PERF_PING` handler in `content.js` `onMessage` returning `{ ok: true, sample: { heapUsedMb, heapTotalMb, heapLimitMb, domNodes, turns, iframes, svgs, canvases, styleSheets, longTasks, maxLongTaskMs, scanCount, scanMsMax, scanMsP95, scanSkippedHidden, scanErrors, mutRecTotal, mutIgnTotal, visibilityState, keepWarmHeld, extListeners, viewportBucket, dprBucket, composerHasDraft, assistantBusy, modalOpen } }` (`null` for unavailable metrics like `performance.memory` on Firefox; `extListeners` counts active extension-owned listeners on window/document, NOT host listeners). `composerHasDraft`, `assistantBusy`, and `modalOpen` are strict booleans computed fail-safely from lightweight DOM checks for the idle-reload guard.
  - Note: `onUpdated` at `background.js:6859` MUST be expanded to also observe `changeInfo.discarded === true` and `changeInfo.frozen === true` so `tab-discarded` / `tab-frozen` telemetry events actually fire!
- **Incident log & delivery noise fixes (`background.js`)**:
  - `EXECUTION_MS` stays `20_000`. Inside `inspectLease()` (`2957-2964`), raise `waitingReported` threshold to **`60 s` (`3 * EXECUTION_MS`) or `leaseRenewals >= 2`**, emitting code `'lease-waiting'`.
  - `isIncidentTrace(trace)` (`714-720`): remove `(c.leaseRenewals || 0) > 0` alone; treat `leaseRenewals >= 6` (`>= 2 min`) OR `state !== 'sent'` OR `slowChunks > 0` OR `chunkSettlementRestarts > 0` OR `transportErrors > 0` OR `emptyComposerRecoveries > 0` OR `reason === 'takeover-replied'` OR `reason === 'approval-prompt-replied'` OR `reason === 'receipt-timeout'` as incidents. Update `retainIncidentTraces()` cap from `20` (`10`/`10`) to **`60` (`30` reserved / `30` recent)**.
  - `incidentLogs` (`1430-1434`): exclude `['sent', 'manual-sent']` AND `bridge-heal` (`bridge-healthy`/`bridge-paused`) AND `busy` with `code === 'lease-waiting'` AND routine events (`started`, `start`, `resumed`, `resume`, `reply-check-complete`, `auto-allowed`, `progress-observed`, `agent-resumed`, `decision-dismissed`, `ready`, `quiet`, `skipped`) — **NOTE:** keep the source shape readable so `tests/background-state-tests.mjs:2012` is updated cleanly alongside `tests/auto-allow-optin-tests.mjs:728` (verify whether `'paused'` is emitted before line 728!). Retain last **`300`** (was `200`).
  - Cap stored `logs[].message` to `240` chars inside `normalizeActivityLogEntry()`.
- **ALL Diagnostic Allowlists Synchronized (FIX MAJOR #9):**
  - New `EVENTS` (`activity-export.js`): `memory-threshold-warn`, `memory-idle-reload`, `memory-reload-skipped`, `keepwarm-acquired`, `keepwarm-released`, `tab-discarded`, `tab-frozen`, `telemetry-shed`.
  - New `DIAGNOSTICS` (`activity-export.js`): `lease-waiting`, `wait-deadline-expired`, `wait-page-changed`, `wait-reply-invalid`, `memory-threshold-warn`, `memory-idle-reload`, `memory-reload-skipped`, `tab-discarded`, `telemetry-shed`.
  - `delivery-diagnostics.js` `REASONS`: `lease-waiting`, `wait-deadline-expired`, `wait-page-changed`, `wait-reply-invalid`.
  - `adapter.js:5836-5837` (`metrics.reason` allowlist): `wait-deadline-expired`, `wait-page-changed`, `wait-reply-invalid`.
  - `background.js:4487` (`TRACE_BLOCKED_REASONS`): `wait-deadline-expired`, `wait-page-changed`, `wait-reply-invalid`.
  - `background.js:1321` (`codes` allowlist): ALL 9 new diagnostics above (`lease-waiting`, `wait-deadline-expired`, `wait-page-changed`, `wait-reply-invalid`, `memory-threshold-warn`, `memory-idle-reload`, `memory-reload-skipped`, `tab-discarded`, `telemetry-shed`).
- **Schema `version: 8` (`activity-export.js`)**:
  - Bump `version: 7` → **`8`**, `DELIVERY_LIMIT = 20` → **`60`**, and parameterize **`sanitizeLogCollection(source, limit = 500)`** (`500` for `logs`, `300` for `incidentLogs` — FIX MAJOR #9!).
  - `retention: { logs: 500, deliveries: 60, incidentLogs: 300, incidentDeliveries: 60 }`.
  - Additive top-level keys: `perfTimeline`, `swTimeline`, `perfHourly`, `memoryEvents`, `telemetryMeta` (plus `coverage.telemetryShed` and coarse `environment` fields: `browserFlavor`, `browserMajor`, `viewportBucket`, `dprBucket`), all sanitized with strict `Object.getOwnPropertyDescriptor` own-data guards.
  - Update `scripts/activity-latency.mjs` and `scripts/activity-recovery.mjs` for dual-read `version === 7 || version === 8` (`200/20` for v7, `500/60` for v8).
- **`CLEAR_LOGS` vs `CLEAR_DATA`**:
  - `CLEAR_LOGS` (`background.js:1557`) and `CLEAR_DATA` (`background.js:6649`) remove `perfTimeline`, `swTimeline`, `perfHourly`, `memoryEvents`, `telemetryMeta`, `perfLatestSummary` and reset in-memory telemetry buffers & `tabPerfLatest`.
  - `memoryPolicy` is **preserved** on `CLEAR_LOGS` and **reset/removed** on `CLEAR_DATA` (restoring defaults cleanly).
- **Privacy & Bridge `/api/logs` + `/ext/logs`**:
  - `PRIVACY.md` documents `schema 8`, new retention caps (`500/60/300/60`), and every new top-level key in backticks (`` `perfTimeline` ``, `` `swTimeline` ``, `` `perfHourly` ``, `` `memoryEvents` ``, `` `telemetryMeta` `` — satisfies `tests/public-documentation-tests.mjs:53-55`). Also update `README.md`, `README.zh-CN.md`, `docs/STORE-LISTING.en.md` to reference `schema 8`, and update `tests/test_public_site.py:126` to expect `Schema 8 fixed-field snapshots`.
  - `bridge/streamable-http-server.mjs` `buildLogsPayload()` (reused by authenticated loopback `/ext/logs` and `/api/logs`): add `runtime.memory: { rssMb, heapUsedMb, heapTotalMb, externalMb, arrayBuffersMb, osTotalMb, osFreeMb }`, `runtime.sessions: { mcpSessions: sessions.size, sseStreams: activeSseStreams.size, selfTestTokens: selfTestTokens.size }`, and `runtime.eventLoopLagMs`. Note explicitly that `osTotalMb`/`osFreeMb` reveals host RAM capacity on authenticated loopback endpoints only and is never added to extension `agent-continue-activity.json`.

### 2.3 Send-Latency, Injection Overhead & Wait-Reason Precision (`background.js`, `adapter.js`, `editor-commit.js`)

1. **Fast `runPermitCache` + `taskStateEpoch` in `WAIT_RUN` (`background.js:3644-3649`; FIX MAJOR #7):**
   - `runPermitCache = new Map()` (`runId → { epoch, taskId, tabId, url, documentId, runDeadline, allowed }`, cap `32`, deleted on `runRound` finally / `removeTask` / `stop` / `CLEAR_DATA`).
   - Increment `taskStateEpoch` synchronously in `initialize()`, `CLEAR_DATA`, `setJob()`, `revokeRun()`, `removeTask()`, AND at the very top of `chrome.permissions.onRemoved` (clearing `runPermitCache` before `ensureInitialized()`!).
   - Cache hit requires ALL of: `entry.epoch === taskStateEpoch`, `!revokedRuns.has(runId)`, `!pending?.retiredForReplacement`, `pendingRunAllowed(pending)`, `!pending?.approvalProbe`, `entry.runDeadline - Date.now() > EXECUTION_MS / 2`, AND valid `documentId` (`if (!entry.documentId && sender.documentId) || (entry.documentId && entry.documentId !== sender.documentId)` → cache miss!). For optional origins (`gemini`, `claude`), always verify `await hasOptionalSitePermissionForUrl(entry.url)` (zero cost on `chatgpt`/`dot`).
   - On cache hit, skip `transact(getTasks)` pre-sleep (and post-sleep if still hitting), while still incrementing `authorizationChecks`! Otherwise run full `checkRun()`.
2. **Cache `dot-editor-unsupported` per valid `(tabId, documentId)` (`background.js`, `editor-commit.js`; FIX MAJOR #8):**
   - In `editor-commit.js:405`, distinguish normal view absence by adding `reasonDetail: 'no-prosemirror-view'` (never set on catch-block errors at line `684`).
   - In `background.js`, maintain `unsupportedEditorDocs` (`Map<string, number>`, value = cached timestamp, cap `64`, TTL `10 min`, pruned on `tabs.onRemoved` / `onUpdated` / `CLEAR_DATA` / any `composer-unavailable` or failed send on that tab).
   - Cache ONLY when `typeof documentId === 'string' && documentId.length > 0 && siteKind === 'dot' && prepared?.supported === false && prepared?.dispatched === false && prepared?.code === 'unsupported-view' && prepared?.reasonDetail === 'no-prosemirror-view' && prepared?.modelCommitKind === 'unsupported'`.
   - When short-circuiting `editorCommit`, preserve `pending.stage = 'prepare'`, `pending.ownsModelStages = false`, `metrics.observations.modelCommitKind = 'unsupported'`, and `setActiveDomInvocation` (`background.js:3851-3869`).
3. **Raise `pre-html` `chunkSize` fast ceiling safely (`adapter.js:4823-4826`; FIX MAJOR #11):**
   - Keep `let chunkSize = 1000;` and the existing `chunkSize < 12000` ramp untouched.
   - Insert right after line `4826` (before `const isolatedStall =` so `tests/chunk-window-tests.mjs:36-41` stays intact):
     ```js
     else if (usedBatch && !batchUnavailable && !metrics.counters.slowChunks
         && !metrics.counters.rejectedChunks && !metrics.counters.chunkRestarts
         && !metrics.counters.chunkDifferences && chunkElapsed < 200
         && chunkSize >= 12000 && chunkSize < 32000) {
       chunkSize = Math.min(32000, chunkSize + 12000);
     }
     ```
   - Emit integer-only `promptLen`, `chunkCount`, `maxChunkSize` telemetry fields (never prompt text!) for `telemetryMeta` histograms.
4. **Distinguish `waitCancelled` causes (`adapter.js:832-847, 5797-5837`):**
   - Track `let waitCancelReason = '';`: `reply?.ok !== true` → `'wait-reply-invalid'`, `!samePage()` → `'wait-page-changed'`, `!withinDeadline()` → `'wait-deadline-expired'` (after one `grantedDeadline(reply.runDeadline)` refresh when `reply.allowed === true`).
   - When `error === waitCancelled && !revoked`, map `waitCancelReason || 'composer-unavailable'` into `result('blocked', ..., code)`. Update `tests/dot-adapter-tests.mjs:2768` to expect `'wait-deadline-expired'` on expired `WAIT_RUN` deadline!

### 2.4 Minor Leak-Hygiene Fixes (`background.js`, `editor-commit.js`, `connect.js`)

1. `background.js:343, 6699-6714`: add `PENDING_START_TTL_MS = 5 * 60_000` + cap `64` with oldest-entry pruning to `pendingStartReservationByTask`.
2. `background.js:6491-6496` (`REMOVE_TASK`): delete `intentVersionByTask.delete(taskId)`, `failedStopVersionByTask.delete(taskId)`, `tabPerfLatest.delete(tabId)`, `intentionallyUnprotectedTabs.delete(tabId)`, and `unsupportedEditorDocs` entries for that `tabId`.
3. `background.js:4972` (`rejoinDomInvocation`): wrap `registerPendingRunId` lifecycle in `try { ... } finally { ... }` so thrown errors cannot leave stale `runId → taskId` pairs in `pendingRunIds`.
4. `editor-commit.js:168-176`: call `scheduleExpiryCleanup()` immediately after inserting a `receiptState` entry so early returns do not pin detached DOM/`EditorView` refs until next call or `pagehide`.
5. `connect.js:1416`: collect all `ResizeObserver` instances created in the banner `.forEach` loop into an array; disconnect all on `pagehide` (`3475-3483`) and re-observe on `pageshow` BFCache restore (`3484`).
6. **Keep `__agentContinueErrorRetryCounts` exhausted-turn invariant INTACT (FIX BLOCKER #4):** Do NOT evict exhausted turns (`count >= 5`) at 256 (`tests/page-invocation-tests.mjs:28-29` explicitly enforces this safety boundary).

### 2.5 Logs Tab Memory & Storage Health UI (`popup.html`, `popup.js`, `popup.css`, `i18n-html.js`, `i18n-popup.js`, `support.js`)

- Compact **Memory & Storage Health** card inside Logs tab (Sunlit Paper 2.0 tokens, light/dark, `380 / 650 / 1280 px`): storage usage (`X.XX / 10 MB` bar + shed count when `> 0`), SW uptime & boot count, `keepWarm` held vs desired, Bridge `rssMb` / `osFreeMb` (when paired), compact per-slot table (`slotIdx · targetKind · heap/limit MB · DOM · turns · vis · keepWarm`), warning highlight at `>= maxTabHeapWarnMb`, plus collapsible `<details>` **Memory Policy** controls (`keepWarmMode`, `maxTabHeapWarnMb`, `maxTabHeapReloadMb` opt-in default `0`, `maxDomNodesWarn`, `idleReloadCooldownMin`).
- `popup.js` `exportLogs()` and `support.js` pass `environment`, `deliveryEvictions`, `perfTimeline`, `swTimeline`, `perfHourly`, `memoryEvents`, `telemetryMeta`, and `pagePerf` into `buildActivityExport()`.
- Update `whats-new.js` highlights for `v6.5.0` (EN + `zh_CN`).

### 2.6 Non-Goals & Preserved Contracts
- Zero new `manifest.json` permissions (`["activeTab", "scripting", "storage", "alarms"]`); no `tabs` permission added.
- Do NOT touch user browser profiles or processes automatically.
- Static `adapter-page.js` extraction deferred as a future follow-up.
- Preserve `support-info.js`, `#targetSelect.disabled`, `href="support.html"`, `connect.js` `@cws-device-*` markers, `TOOLS.length === 26`, `CWS_PURE_BANNED_CODE_TOKENS` cleanliness, zero `setInterval` in `content.js`, `tests/chunk-window-tests.mjs` source slices, and `sponsorship.js` (`null` donation URLs).

## 3. Alternatives Considered

1. Keep `PAGE_PERF_SAMPLE` calling `setJob()` (throttled to 5 min) → rejected: still rewrites full prompts/queues inside `transact()`.
2. Piggyback `120 s` telemetry on `ALARM_NAME` → rejected (Goldfish BLOCKER #3): first firing waits `intervalMinutes` (up to 7 days).
3. LRU-evict `__agentContinueErrorRetryCounts` at 256 → rejected (Goldfish BLOCKER #4): breaks exhausted-turn retry safety invariant (`tests/page-invocation-tests.mjs:28-29`).
4. Add `setInterval` in `content.js` → rejected: breaks `tests/page-perf-sample-tests.mjs:430` and keeps idle renderers awake.
5. Add `tabs` permission for `chrome.tabs.discard()` → rejected: triggers CWS upgrade permission warning; releasing keep-warm + `autoDiscardable: true` achieves native Memory Saver / Sleeping Tabs with zero permission change.
6. Enable `maxTabHeapReloadMb` by default → rejected: surprising automatic reloads without opt-in consent.
7. Keep `version: 7` while expanding caps to `500/60` → rejected: violates offline analyzer contracts.
8. Keep `leaseRenewals > 0` in `isIncidentTrace()` → rejected: 63/63 normal sends >20 s polluted `incidentLogs` (`51.5%`).
9. Store `memoryPolicy` in `DEFAULT_CONFIG` → rejected: conflates browser-wide policy with per-task prompt configs.

## 4. Implementation Plan

Disjoint parallel workstreams (in bracket-free git worktrees under `scratch/wt-v650/`):

- **WS1 (`config.js`, `telemetry-store.js`, `delivery-diagnostics.js`, `activity-export.js`, `scripts/activity-latency.mjs`, `scripts/activity-recovery.mjs`, `scripts/package.py`, `tests/telemetry-budget-tests.mjs`):**
  - Export `DEFAULT_MEMORY_POLICY`, `readMemoryPolicy()` from `config.js`.
  - Create pure `telemetry-store.js` (columnar encoders/sanitizers, exact 32-key `inMemoryMapSizes` allowlist, histograms, `perfHourly`, quota shedder, own-data guards).
  - Update `delivery-diagnostics.js` (`DELIVERY_LIMIT = 60`, 4 new `REASONS`).
  - Update `activity-export.js` (`version: 8`, parameterized `sanitizeLogCollection(source, limit)`, caps `500/60/300/60`, additive telemetry keys, coarse `environment`, `coverage.telemetryShed`, new `EVENTS`/`DIAGNOSTICS`).
  - Update `scripts/activity-latency.mjs` and `scripts/activity-recovery.mjs` for dual-read `v7 || v8`.
  - Add `"telemetry-store.js"` to **both** `CWS_PURE_RUNTIME_FILES` and `RUNTIME_FILES` in `scripts/package.py`.
  - Add `tests/telemetry-budget-tests.mjs` (`< 1.5 MB` worst-case, privacy fuzzing, quota shedding, own-data safety, `readMemoryPolicy()`, dual-read analyzers, `package.py` inclusion check).
- **WS2 (`background.js`):**
  - `ownExtensionPage` guard on `GET_MEMORY_POLICY`, `SET_MEMORY_POLICY`, `GET_TELEMETRY_SUMMARY`.
  - Dedicated `TELEMETRY_ALARM` (`periodInMinutes: 1`), `shouldProtectTabNow()` helper wired into ALL keep-warm/`autoDiscardable` sites, `intentionallyUnprotectedTabs`, opt-in safe idle reload with all 8 guardrails (incl. fail-closed `AC_PERF_PING` + `tab.status === 'complete'` + `tab.audible !== true` + `pendingDiscardWakeTabIds.delete(tabId)`).
  - Zero `setJob()` on `PAGE_PERF_SAMPLE`; `tabPerfLatest` + `perfLatestSummary` + `120 s` telemetry flush + quota shedder + `onUpdated` `discarded === true` / `frozen === true` tracking.
  - Raise `waitingReported` to `60 s` / `2+` renewals (`lease-waiting`); fix `isIncidentTrace` (`leaseRenewals >= 6`) & `retainIncidentTraces` (`60`: `30/30`); filter routine events from `incidentLogs` (`300`); cap stored `logs[].message` to `240` chars; `logs` cap `500`, `deliveries` cap `60`.
  - Sync ALL 9 new diagnostic codes into `background.js:1321` and 3 `wait-*` codes into `TRACE_BLOCKED_REASONS` (`4487`).
  - `runPermitCache` + `taskStateEpoch` (with `hasOptionalSitePermissionForUrl`, `permissions.onRemoved` sync clear, `documentId` check); `unsupportedEditorDocs` (non-empty `documentId`, `dot` only, `no-prosemirror-view`, 10 min TTL).
  - Instrument `executeScript`, `transact`, `inMemoryMapSizes` (32 keys), `tabLifecycle`, prompt/chunk histograms, `swBootCount`/`swBootReason`/`swUptimeMs`.
  - Leak hygiene: `pendingStartReservationByTask` TTL/cap, `REMOVE_TASK` cleanup, `rejoinDomInvocation` `finally` guard.
  - `CLEAR_LOGS`/`CLEAR_DATA` cleanup (`memoryPolicy` preserved on `CLEAR_LOGS`, cleared on `CLEAR_DATA`).
- **WS3 (`content.js`, `adapter.js`, `editor-commit.js`, `connect.js`):**
  - `content.js`: `AC_PERF_PING` handler (zero `setInterval`!), `mutRecTotal`/`mutIgnTotal`/`scanSkippedHidden`/`scanErrors`/`extListeners`/`composerHasDraft`/`assistantBusy`/`modalOpen`/coarse viewport+DPR; keep `PAGE_PERF_SAMPLE` backward-compatible.
  - `adapter.js`: `waitCancelled` reason codes + single deadline refresh + `metrics.reason` allowlist (`5836-5837`), `pre-html` `32000` tier gated on `!slowChunks` after line `4826`, integer `promptLen`/`chunkCount`/`maxChunkSize` telemetry fields. **Keep `__agentContinueErrorRetryCounts` exhausted-turn invariant intact.**
  - `editor-commit.js`: `reasonDetail: 'no-prosemirror-view'` at line `405` (not catch block `684`), call `scheduleExpiryCleanup()` right after inserting `receiptState`.
  - `connect.js`: array of `ResizeObserver`s disconnected on `pagehide` and re-observed on `pageshow`.
- **WS4 (`popup.html`, `popup.js`, `popup.css`, `i18n-html.js`, `i18n-popup.js`, `support.js`, `bridge/streamable-http-server.mjs`, `PRIVACY.md`):**
  - Compact **Memory & Storage Health** card in Logs tab + collapsible `memoryPolicy` controls (light/dark Sunlit Paper 2.0).
  - Pass `environment`, `deliveryEvictions`, `perfLatestSummary`, and all new telemetry keys in `popup.js` & `support.js` exports; show/export Bridge `runtime.memory`.
  - Bridge `buildLogsPayload()` (`/api/logs` & `/ext/logs`): add `runtime.memory`, `runtime.sessions`, `runtime.eventLoopLagMs`.
  - Update `PRIVACY.md` (`schema 8`, `500/60/300/60`, backticked new top-level keys, zero analytics upload).
- **Coordinator Integration, Complete Pinned Test Updates & Release:**
  - Update ALL 15 pinned tests/contracts from Goldfish review:
    - `tests/auto-allow-optin-tests.mjs:3236-3237` (and verify `:728`)
    - `tests/background-v2-tests.mjs:6154-6172`
    - `tests/background-state-tests.mjs:1142, 1647-1656, 2012`
    - `tests/v522-resilience-perf-tests.mjs:2509-2558`
    - `tests/dot-adapter-tests.mjs:2768`
    - `tests/delivery-diagnostics-tests.mjs:459-500`
    - `tests/support-tests.mjs:36-38, 70, 203-207, 384, 540`
    - `tests/ui-v2-tests.mjs:1542`
    - `tests/public-documentation-tests.mjs:36-56`
    - `tests/test_public_site.py:126`
    - `tests/activity-latency-tests.mjs` & `tests/activity-recovery.test.mjs` (add `v8` cases alongside `v7`)
  - Bump `6.4.0 → 6.5.0` across manifest/package/lock/bridge/native/direct `native/bootstrap/payload/*`/CHANGELOG/`README.md`/`README.zh-CN.md`/`docs/STORE-LISTING.en.md`/LOAD-UNPACKED/`docs/ENGINEERING-BLOG*`/`hero-*.svg`/`docs/figures/*.drawio` (re-render 4 SVGs)/`whats-new.*`/`SKILL.md`/version-pinned tests.
  - Full test verification + Playwright visual cold-read (light/dark, 380/650/1280 px) + fresh-context Goldfish mean code review, build 6 `dist/` assets (`--firefox` after `--dev-unpacked`), tag/push `v6.5.0` as `Yingda-Yu`, stream via `tar | ssh yingda-18` to publish `Latest` GitHub Release (NO `--latest` flag), upgrade live local Bridge to `6.5.0`.
