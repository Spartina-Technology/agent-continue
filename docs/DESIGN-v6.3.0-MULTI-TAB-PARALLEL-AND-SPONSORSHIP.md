# Agent Continue `v6.3.0` Design Document (Elephant–Goldfish Protocol)

> **Status:** Final `Rev 3` — incorporates all Pass 1 (`B1–B5`, `M1–M5`, `MINOR 1–6`) and Pass 2 (`BLOCKER-1..2`, `MAJOR-1..2`, `MINOR-1..6`) Goldfish findings; ready for parallel `/swarm` implementation.
> **Baseline:** `main @ c70484a` (`v6.2.0` live GitHub Release & active local Windows Bridge `6.2.0-9898fe49048a`).
> **Scope:** Multi-tab parallel scheduling inside one browser, free-forever voluntary sponsorship + CWS-compliant update notes page, verified Google Gemini MCP connector notes, and the `auto-allow-off` start-time preflight bug observed in `agent-continue-activity.json`.

---

## 1. Problem

Today, Agent Continue can only watch and send messages to one chat tab at a time inside a browser profile, so someone running ChatGPT, OpenAI Your Dot, Gemini, and Claude side by side must keep switching or run separate browser profiles. In addition, when a task starts with auto-allow already turned on and a permission card is visible, the extension logs a misleading "auto-allow-off" note and waits a full minute before acting. Users also have no built-in update-notes page summarizing what changed after an extension upgrade or pointing them to the project's GitHub homepage and optional voluntary sponsorship links, and the setup documentation lacks clear notes on Google Gemini's custom connector approval behavior. We want to support smooth, bounded parallel automation across multiple tabs in one browser, fix the misleading startup delay and log tag, add honest Gemini approval documentation, and ship a clean, zero-paywall release-notes and voluntary support flow — without breaking any existing single-task workflow, security guardrail, or Chrome Web Store rule.

---

## 2. Technical Plan

### 2.1 Track A — Multi-Tab Parallel Scheduler (`task-pool.js` + `background.js` + `i18n-runtime.js`)

**Pure helper module `task-pool.js`** (ES module, zero `chrome.*` globals, zero localization calls, packaged in both `CWS_PURE_RUNTIME_FILES` and `RUNTIME_FILES` in `scripts/package.py`):

- Constants:
  - `MAX_PARALLEL_TASKS = 8` (hard cap on stored bound tasks per browser profile to bound memory and storage).
  - `MAX_CONCURRENT_DISPATCH = 3` (hard cap on simultaneous `executeScript` send/check rounds to keep CPU and RAM flat).
  - `ORIGIN_STAGGER_MS = 1200` (minimum spacing between dispatch starts targeting the same origin, e.g., two `chatgpt.com` tabs; distinct origins such as `chatgpt.com` and `gemini.google.com` may dispatch immediately in parallel).
- Exported pure functions:
  - `siteKindFromUrlPure(rawUrl)` → `'dot' | 'chatgpt' | 'gemini' | 'claude' | 'unknown'` (pure helper so `task-pool.js` has zero import coupling; matches `config.js` rules).
  - `normalizeTaskMap(rawTasks, legacyJob, fallbackActiveId)` → `{ tasks, activeTaskId }`:
    - **Hydration precedence:** If `rawTasks` is a non-null plain object with valid entries (or explicitly persisted as `{}` in storage once migrated), use `rawTasks` as authoritative (preserving `legacyJob` only when `rawTasks` is `undefined` / absent — pre-v6.3.0 upgrade). Drop malformed entries, enforce `MAX_PARALLEL_TASKS` (preserving enabled tasks first, then newest `lastRunAt`/`id`), and ensure `activeTaskId` points to an existing key (preferring `fallbackActiveId`, then `legacyJob?.id`, then first enabled task, then first remaining key, else `null`).
  - `upsertParallelTask(tasks, nextJob, options = { replaceAll: false, maxTasks: MAX_PARALLEL_TASKS })` → `{ ok: true, tasks, activeTaskId, replacedTaskIds } | { ok: false, errorCode: 'MAX_PARALLEL_TASKS' | 'INVALID_TASK' }`:
    - Returns structured `errorCode` (`background.js` localizes via `t(...)` + `i18n-runtime.js`; `task-pool.js` never emits UI prose).
    - When `replaceAll === true` (legacy `START` without `parallel: true`), replaces all entries with `{ [nextJob.id]: nextJob }`.
    - When `replaceAll === false` (`START` with `parallel: true`), replaces only an existing entry whose `tabId` is an **integer** (`Number.isInteger(existing.tabId) && Number.isInteger(nextJob.tabId) && existing.tabId === nextJob.tabId`). Two orphaned tasks (`tabId === null`) NEVER collide. If adding a new distinct task exceeds `maxTasks`, returns `{ ok: false, errorCode: 'MAX_PARALLEL_TASKS' }`.
  - `removeTaskFromMap(tasks, taskId, activeTaskId)` → `{ tasks, activeTaskId, removed }`: deletes `taskId` and chooses the next `activeTaskId` (keeping `activeTaskId` if unchanged, else first enabled task, else first remaining key, else `null`).
  - **`findTaskIdForRun(tasks, runId)`** → `string | null` (**strict, NO `tabId` fallback, fail-closed!**): used exclusively by run-bearing page messages (`CHECK_RUN`, `WAIT_RUN`, `COMMIT_RUN`, `PAGE_RESULT`, `MANUAL_SUBMISSION`). Matches exact non-empty string `runId` against `task.runId` (or **mandatory** in-memory `pendingRunIds` map `pending.runId -> taskId`, registered when launching a run and cleared in `settleSendLifecycle` `finally` at `4050`, so retired-document receipts/manual submissions survive `runId` replacement at `4003`). A stale `runId` NEVER falls back to routing by `tabId`.
  - **`findTaskIdForTab(tasks, tabId)`** → `string | null` (**requires `Number.isInteger(tabId)`!**): used exclusively by runless observer events (`ROUTINE_APPROVAL_OBSERVED`, `TAKEOVER_PROMPT_OBSERVED`, `DECISION_CARD_OBSERVED`, `AGENT_ACTIVITY_OBSERVED`, `PAGE_PERF_SAMPLE`, `DIALOG_EXCEPTION`). Never matches `tabId: null`.
  - `selectDueTaskIds(tasks, now)` → `string[]`: returns enabled `idle` task IDs with `Number.isFinite(task.nextAt) && task.nextAt <= now`, sorted earliest `nextAt` first, tie-broken by task `id`.
  - `pickNextDispatchBatch(tasks, dueIds, inFlightIds, lastOriginDispatchAt, now, maxConcurrent = MAX_CONCURRENT_DISPATCH, originStaggerMs = ORIGIN_STAGGER_MS)` → `{ readyIds, nextStaggerWaitMs }`: selects up to `maxConcurrent - inFlightIds.size` tasks whose origin elapsed time `>= originStaggerMs` (and skips already-`inFlightIds`), returning `nextStaggerWaitMs` (`number | null`) for the earliest eligible staggered origin.
  - `computeEarliestNextAt(tasks)` → `number | null`: minimum finite `nextAt` across all enabled `idle` tasks (for the single multiplexed `ALARM_NAME`).
  - `shouldKeepAwake(tasks)` → `boolean`: `true` iff at least one enabled task has `keepAwake === true`.
  - `computeAggregateBadge(tasks)` → `{ text, color, enabledCount, totalCount, attentionCount, sendingCount }`:
    - `0` tasks → `{ text: '', color: '#64748B', ... }`
    - Any enabled task with `needsAttention === true` → `{ text: '!', color: '#B45F2A', ... }`
    - `enabledCount > 1` → `{ text: String(enabledCount), color: '#156C52', ... }`
    - `enabledCount === 1` → `{ text: sendingCount > 0 ? '…' : 'ON', color: '#156C52', ... }`
    - Otherwise (all paused) → `{ text: 'Ⅱ', color: '#64748B', ... }`
  - `updateBadge` title format: `totalCount === 0` → default idle title; `totalCount === 1` → `Agent Continue — ${job.statusText}`; `totalCount > 1` → localized `Agent Continue — ${enabledCount}/${totalCount} running` (+ `, ${attentionCount} need check` when `attentionCount > 0`).
  - `sanitizeTaskSummary(task, now = Date.now())`: lightweight UI projection (no prompt text or queue bodies!) containing `id`, `tabId`, `url`, `title`, `siteKind` (via `siteKindFromUrlPure`), `enabled`, `phase`, `needsAttention`, `nextAt`, `remainingMs` (`task.enabled && Number.isFinite(task.nextAt) ? Math.max(0, task.nextAt - now) : null`), `sentCount`, `manualSentCount`, `unknownCount`, `intervalMinutes`, `mode`, `statusText`, `lastDiagnosticCode`, `agentStatus`, `fullAutoApproval`, `autoAllow`, `createdAt`.
  - `sortTaskSummaries(summaries)`: enabled tasks first, then `needsAttention`, then ascending `nextAt` (null last), then `id` — deterministic across popup refreshes!

**Dual-layer storage, crash-recovery markers & two-level concurrency isolation in `background.js`:**

- **Storage keys (session + local):**
  - Session: `tasks` (`{ [id]: job }`), `activeTaskId` (`string | null`), legacy mirror `job` (`tasks[activeTaskId] || null`).
  - Local: `resumeTasks` (`{ [id]: job }`), legacy mirror `resumeJob` (`resumeTasks[activeTaskId] || null`).
  - **Per-task crash-recovery markers (resolves B1 & Pass 2 BLOCKER-1):**
    - Session: `activeDomInvocations` (`{ [taskId]: invocation }`), `pendingActivationRuns` (`{ [taskId]: runId }`).
    - **Local (survives browser restarts!):** `mostRecentPausedRuns` (`{ [taskId]: runId }`).
    - Legacy scalar keys `session.activeDomInvocation` (`DOM_INVOCATION`), `session.pendingActivationRun` (`ACTIVATION_MARKER`), and **`local.mostRecentPausedRun` (`PAUSE_MARKER`)** are **kept mirrored** when `taskId === activeTaskId` or `Object.keys(tasks).length <= 1`, preserving `tests/background-v2-tests.mjs:5701-5753` 100%!
  - **Per-task submission fences (resolves B3):**
    - Session & local: `submissionFenceByTask` (`{ [taskId]: deadlineMs }`) + scalar `submissionFenceUntil` (`max` of active fences for legacy non-parallel calls and `CLEAR_DATA`).
    - `assertSubmissionReleased(targetJob, { parallel = false } = {})`: when `parallel === true`, checks ONLY `submissionFenceByTask[targetJob?.id]` and `targetJob?.submissionFenceUntil` (never blocks adding Tab B because Tab A is sending!); when `parallel === false` (legacy single-task / `CLEAR_DATA`), checks scalar `submissionFenceUntil` and all active fences.
  - **`setJob(job, taskId = null)` partial-write safety (resolves B3):**
    - Target key is `taskId || job?.id || activeTaskId`.
    - Updates `tasks[targetId]` (deleting on `job === null`), recomputes `activeTaskId` if deleted, writes `session.tasks`, `session.activeTaskId`, and mirror `session.job = tasks[activeTaskId] || null`. Writes `activeDomInvocations[targetId]` (clearing only `targetId` when `job?.phase !== 'sending'`, NEVER wiping sibling tasks' invocations!), mirroring `DOM_INVOCATION` only for `activeTaskId`.
    - Writes `local.resumeTasks` + mirror `local.resumeJob`. On local write failure for a **paused** task, **keeps ALL sibling entries in `resumeTasks` intact**; removes only `targetId` from `resumeTasks`, records `submissionFenceByTask[targetId]` (and updates scalar `submissionFenceUntil = max(...)` if legacy/single), and preserves the paused task in session storage.
- **Two-level intent & cancellation isolation (resolves B2):**
  - `globalEpoch` (integer, incremented ONLY by `PAUSE_ALL`, `CLEAR_DATA`, and legacy `START` with `replaceAll: true`). Also keep `intentVersion` alias synced to `globalEpoch` for legacy single-task compatibility!
  - Per-task maps:
    - `intentVersionByTask = new Map()` (`taskId -> number`, incremented on `PAUSE_TASK`, `RESUME_TASK`, `REMOVE_TASK`, same-tab `START(parallel:true)` replacement)
    - `pendingStopIntentsByTask = new Map()` (`taskId -> count`)
    - `failedStopVersionByTask = new Map()` (`taskId -> version`)
    - `pendingStartReservationByTask = new Map()` (`token -> { version, globalEpoch, taskId }`)
  - Helper `captureTaskIntent(taskId)`: returns `{ globalEpoch, taskVersion: intentVersionByTask.get(taskId) || 0 }`; `isTaskIntentCurrent(taskId, cap)` verifies `cap.globalEpoch === globalEpoch && cap.taskVersion === (intentVersionByTask.get(taskId) || 0) && !(pendingStopIntentsByTask.get(taskId) > 0) && failedStopVersionByTask.get(taskId) !== cap.taskVersion` (and global `pendingStopIntents === 0`).
  - `delivery.intent`: captures `{ globalEpoch, taskId, taskVersion }` (preserving numeric `delivery.version` for legacy single-task callers). **`deliveryIntentCurrent(delivery)` (`background.js:1956-1958`)** checks `isTaskIntentCurrent(delivery.intent.taskId, delivery.intent)` whenever `delivery.intent` is present (and falls back to legacy `delivery.version === intentVersion && pendingStopIntents === 0` only when `delivery.intent` is absent). Pausing Tab A via `PAUSE_TASK` ONLY bumps `intentVersionByTask` + `revokedRuns` for Tab A; Tab B's in-flight `delivery`, `onUpdated`, and `PREPARE_START` continue uninterrupted!
  - **`chrome.runtime.onMessage.addListener` (`background.js:5571-5609`, resolves Pass 2 BLOCKER-2):**
    - `PAUSE_ALL`, `CLEAR_DATA`, and legacy non-parallel `START` (without `parallel: true`), `PAUSE`, `RESUME` bump `globalEpoch` (and `PAUSE_ALL`, `CLEAR_DATA`, legacy `PAUSE` increment global `pendingStopIntents` / track `failedStopVersion`; legacy `START`/`RESUME` set `pendingActivationVersion`).
    - `START` with `message.parallel === true`, `PAUSE_TASK`, `RESUME_TASK`, `REMOVE_TASK`, and `SEND_NOW_TASK` **MUST NOT** bump `globalEpoch`, clear `pendingStartReservation`, or touch global `pendingStopIntents` — only `intentVersionByTask` (keyed by target `taskId` or per-tab reservation) and, for `PAUSE_TASK`/`REMOVE_TASK`, `pendingStopIntentsByTask` / `failedStopVersionByTask`.
- **Shared side-effect isolation & single multiplexed alarm dispatcher (resolves B3 + M4):**
  - `syncAlarm(tasksOrJob)`: accepts either a single `job` (legacy caller → uses current full `tasks` map after updating that entry) or full `tasks` map; computes `computeEarliestNextAt(tasks)`; keeps `ALARM_NAME` (`periodInMinutes: 1` preserved for MV3 + `background-v2-tests.mjs`) armed whenever ANY task is enabled, and clears `ALARM_NAME` ONLY when zero tasks are enabled.
  - `recoveryVerifyByTask = new Map()` (maps `taskId -> dueAtMs`): drives the single `RECOVERY_VERIFY_ALARM` (armed for earliest due verify time, cleared only when `recoveryVerifyByTask.size === 0`). All 9 direct `clearRecoveryVerifyAlarm()` call sites (`background.js:3547, 3613, 3624, 3640, 3656, 3866, 4953, 5121, 5276`) and `syncAlarm` (`1810`) become `clearRecoveryVerifyAlarm(taskId)` (deleting only `taskId` and re-arming if non-empty).
  - `syncPower(tasksOrJob)`: calls `chrome.power.requestKeepAwake('system')` iff `shouldKeepAwake(tasks)` is true; releases only when ZERO tasks with `keepAwake` remain enabled.
  - `pauseLocked(job, ..., taskId = null)`: cleans up **only** `taskId`'s `tabId` from `spaRebindTimers`, `pendingDiscardWakeTabIds`, `activeKeepWarmTabs`, `recoveryVerifyByTask`, and restores discard protection on that tab only; then recomputes `syncAlarm(nextTasks)`, `syncPower(nextTasks)`, and `updateBadge(nextTasks)`. Clears all timers globally **only** inside `PAUSE_ALL` / `CLEAR_DATA`.
  - **Dispatcher drain loop (`drainDueTasks`):**
    - Uses `inFlightTaskIds = new Set()` and `lastOriginDispatchAt = new Map()` (keyed by **origin string**, bounded to active supported origins; pruned of origins with no remaining tasks on `REMOVE_TASK` / `CLEAR_DATA`).
    - When `ALARM_NAME` fires or a fast-wake timer triggers: computes `dueIds = selectDueTaskIds(tasks, now)` → `{ readyIds, nextStaggerWaitMs } = pickNextDispatchBatch(...)`.
    - Launches each `readyId` independently with `void runRoundForTask(readyId, false, captureTaskIntent(readyId)).finally(() => { inFlightTaskIds.delete(readyId); void drainDueTasks(); })`. Thus when slot 1 of 3 finishes, a 4th distinct-origin due task starts immediately instead of waiting 60s!
    - Schedules a single `staggerTimer` (`setTimeout`) for `nextStaggerWaitMs` if non-null (explicitly documented as best-effort if the MV3 service worker suspends; the 1-minute `ALARM_NAME` guarantees eventual wakeup).
- **Mandatory `background.js` single-slot call-site checklist (resolves M1, M4, Pass 2 MAJOR-2, MINOR-1..4):**
  - `initialize()` (`4282-4473`): hydrate `tasks`/`resumeTasks` (precedence above), migrate legacy `job`/`resumeJob` if `tasks` absent, hydrate `local.mostRecentPausedRuns` + `local.mostRecentPausedRun`, validate `pendingActivationRuns` / `mostRecentPausedRuns` per task, use a per-task set instead of scalar `browserRestoredLoggedJobId` (`4448`), and rejoin **every** valid entry in `activeDomInvocations`.
  - `pause` (`2182`), `clearPreDispatch` (`2202`), `timingDiagnostics` (`2780-2818`), `resume` (`2950`), `runStillCurrent`/`resolveTarget` (`3345-3386`), `finishRound`/`finishRoundLocked` (`3447`), `rejoinDomInvocation` (`4273`): accept optional `taskId` (defaulting to `activeTaskId` for legacy callers) and mutate only that slot.
  - `checkRun` (`3015`), `commitRun` (`3077`), `receivePageResult` (`2559`), `receiveManualSubmission` (`2685`): resolve exclusively via strict **`findTaskIdForRun(tasks, message.runId)`** (mandatory `pendingRunIds` map, no `tabId` fallback!).
  - `executeActiveSendLifecycle` (`3876`), `settleSendLifecycle` (`4024`, clearing `pendingRunIds` in `finally` at `4050`), `runTakeoverReplyRound` (`4058`): accept explicit `taskId` parameter, mutating only that task slot.
  - `handleDialogException` (`4569`), `handlePagePromptObserved` (`4631`), `handleAgentActivityObserved` (`4976`), `handlePagePerfSample` (`5340`): resolve via **`findTaskIdForTab(tasks, sender?.tab?.id)`** (integer `tabId` required). In `handleDialogException` (`4586`, `4594-4596`), `dedupKey` already uses `${job.id}:${sender.tab.id}`; drop the cross-task `logs.at(-1)` check (do NOT use `diagnostic.taskId`, which is the user's optional correlation ID at `956`!) and rely strictly on `exceptionDedupMap` keyed by `${job.id}:${sender.tab.id}:...`.
  - `handleRecoveryVerifyAlarm` (`5124`): iterate all due entries in `recoveryVerifyByTask` and re-arm `RECOVERY_VERIFY_ALARM` for remaining entries.
  - `rebindOrphanedJobIfUnique` (`5283`): loop over **all** orphaned tasks (`tabId === null && enabled && phase === 'idle'`) whose `url` matches the updated tab (respecting unique `tabId` assignment — break once claimed by one task).
  - `tabs.onRemoved` (`5636`): **preserve existing orphan / unconfirmed-pause semantics!** If closed tab's task was `sending`, pause as `unconfirmed` (or `holdUnknownLocked` in `fullAutoApproval`) with `tabId: null`. If `idle`, set `tabId: null` waiting for auto-rebind. **NEVER delete** from `tasks` on tab close (only explicit `REMOVE_TASK` deletes!). Sibling tabs stay untouched.
  - `tabs.onUpdated`: check every task bound to `tabId` (and all orphaned tasks for rebind).
  - `chrome.runtime.onStartup` (`5940-5973`): sync `ALARM_NAME` across **all** enabled tasks in `tasks` and trigger `drainDueTasks()` (not single `getJob()` / single `runRound`).
  - `RELOAD_EXTENSION_FOR_UPDATE` (`5445`): block reload if **any** task in `tasks` has `phase === 'sending'`.
  - `CLEAR_DATA` (`5502`): bump `globalEpoch`, pause/cancel ALL tasks, **read and write scalar `local.submissionFenceUntil` (max across active fences) before deleting `tasks`/`resumeTasks`/`submissionFenceByTask`** (preserves `tests/background-v2-tests.mjs:1660-1663`!), clear `tasks`, `resumeTasks`, `job`, `resumeJob`, `activeTaskId`, `activeDomInvocations`, `pendingActivationRuns`, `local.mostRecentPausedRuns`, `local.mostRecentPausedRun` (`5536`), `recoveryVerifyByTask`, `inFlightTaskIds`, `lastOriginDispatchAt`, and **preserve `acLastSeenWhatsNewVersion`** (so clearing prompt/task data doesn't re-pop update notes for the same version!).
  - `chrome.commands.onCommand` (`5975`): toggles `activeTaskId` (or if multiple tasks exist and any is enabled, pauses active task — keeping exact single-task behavior for `<= 1` task).
  - `chrome.permissions.onRemoved` (`6025`): pause **every** enabled task whose origin lost optional host permission (not just `activeTaskId`).
- **New `dispatch()` message contract & security gates (resolves M1):**
  - Add to `ownExtensionPage` allowlist (`background.js:5371`): `'SELECT_ACTIVE_TASK'`, `'PAUSE_TASK'`, `'RESUME_TASK'`, `'SEND_NOW_TASK'`, `'REMOVE_TASK'`, `'PAUSE_ALL'`, `'RESUME_ALL'`, and `'SEND_NOW'` (previously guarded only by `sender.tab` check at `5386`).
  - Add `'RESUME_TASK'` and `'RESUME_ALL'` to `draftClearPending` guard (`5391`).
  - `GET_STATE`: adds `tasks: sortTaskSummaries(...)`, `activeTaskId`, `maxTasks: MAX_PARALLEL_TASKS`, `parallelStats: { total, enabled, sending, attention, maxConcurrent: MAX_CONCURRENT_DISPATCH }`. Legacy `job` field remains unchanged (projects `activeTaskId`).
  - `START`: if `message.parallel === true`, adds/replaces ONLY that integer `tabId` slot (up to `MAX_PARALLEL_TASKS`), does **NOT** overwrite `chrome.storage.local.config` if another task is already running (`config` stays saved for the user's editor draft unless explicitly single-task `replaceAll: true`!).
  - `SELECT_ACTIVE_TASK` (`{ taskId }`): sets `activeTaskId` + updates `job`/`resumeJob` mirror without pausing any task.
  - `PAUSE_TASK` (`{ taskId }`), `RESUME_TASK` (`{ taskId }`), `SEND_NOW_TASK` (`{ taskId }`): operate strictly on `taskId`.
  - `REMOVE_TASK` (`{ taskId }`): if `task.phase === 'sending'`, runs `pauseLocked` first (revoking `runId` & setting `submissionFenceByTask[taskId]`), restores discard protection on that tab only, then removes from `tasks`/`resumeTasks` and reassigns `activeTaskId`.
  - `PAUSE_ALL`: atomically pauses all tasks (`globalEpoch++`).
  - `RESUME_ALL`: attempts to resume each paused task; skips any task that has `maxSends` reached, `queue-once` completed, `revokedRuns.has(runId)`, active `submissionFenceByTask[id]`, revoked host permission, or closed/mismatched tab URL; returns `{ ok: true, resumed, skipped: [{ id, reason }] }`.
- **Localization (`i18n-runtime.js`):** Add EN translations for all new runtime strings (`MAX_PARALLEL_TASKS` error, parallel badge title, immediate preflight check text, `PAUSE_ALL`/`RESUME_ALL`/`REMOVE_TASK` messages).

### 2.2 Track B — Multi-Tab Parallel UI/UX (`popup.html`, `popup.js`, `popup.css`, `i18n-html.js`, `i18n-popup.js`)

- **Preserve existing `#targetSelect` contract (resolves B4):** Keep `$('targetSelect').disabled = !loaded || busy || enabled;` **100% unchanged** so `tests/ui-v2-tests.mjs:1074` stays green!
- **Add `#parallelTasksCard` inside `#panel-task` immediately above `Target conversation` (`<section class="card target-card">`):**
  - Compact header (`Parallel tabs` + `N / 8` tag + `+ Add tab` toggle button).
  - **Inline Add-Parallel-Tab drawer (`#parallelAddRow`, hidden by default, toggled by `+ Add tab`):**
    - Contains `<select id="parallelTargetSelect">` listing **currently unbound** granted supported tabs (filtering out any tab already bound in `tasks` and ignoring `null` IDs) + `<button id="addParallelTaskBtn" type="button" class="primary small-button">Start parallel tab</button>`.
    - **Config submitted on `START { parallel: true }` (resolves Pass 2 MINOR-5):** clones `draftConfig` directly (**NOT** `gatherConfig()`, because form inputs show `latestJob` and are disabled while `enabled === true`!), validates via `readConfig(clone(draftConfig))` + `isValidTaskId`, checks `power` permission if `keepAwake`, and shows an explicit inline error if `draftConfig` has no prompt content. Sends `{ type: 'START', parallel: true, tabId, targetUrl, config }`. If zero unbound tabs are open, shows a concise helper message (`Open another ChatGPT, Gemini, or Claude tab to add it here.`).
    - Explicitly enabled **even while the active task is running** (does NOT disturb `#targetSelect` or `#start`!).
  - **Active task list (`#parallelTaskList`, visible when `tasks.length >= 2`, or compact single chip when `tasks.length === 1`):**
    - When `tasks.length >= 2`: shows header controls `Pause all` (`#pauseAllTasksBtn`) and `Resume all` (`#resumeAllTasksBtn`) + scrollable list (`overflow-x: hidden; overflow-y: auto; max-height: 220px`).
    - Each row card displays: site badge (`Dot` / `ChatGPT` / `Gemini` / `Claude`), truncated tab title (`min-width: 0; overflow: hidden; text-overflow: ellipsis`), status chip (`Running` / `Sending` / `Needs check` / `Paused`), compact live countdown (`mm:ss` / `--:--`), per-row Pause/Resume button, and Remove (`×`) button. Clicking the row sends `SELECT_ACTIVE_TASK`.
  - **Zero horizontal overflow** at `380×700`, `650×585`, and `1280×820`. **Zero CJK leakage** in default English mode (all static copy in `i18n-html.js`, dynamic copy in `i18n-popup.js`).
  - **Update `popup.html` footer/Settings:** add a clean `What's new · Support` link to `whats-new.html` **while keeping existing `href="support.html"` anchors intact** (`popup.html:139, 211, 219` — preserves `tests/support-tests.mjs:266`!), with matching `i18n-html.js` entries.
  - **Theme fidelity:** Uses existing Bauhaus Clear Paper / Night Ink CSS variables and all 4 accent palettes.

### 2.3 Track C — Zero-Paywall Voluntary Sponsorship, Update Notes (`whats-new.html`), Gemini Docs & `auto-allow-off` Fix

1. **Verified Sponsorship Single Source of Truth (`sponsorship.js`, packaged in both `CWS_PURE_RUNTIME_FILES` and `RUNTIME_FILES`):**
   - Verified audit of colleague `50b49632` (`studio.spartina.tech`) confirmed **e-commerce PayPal Orders v2** for `米草科技（温州）有限责任公司` selling phone cases & wallpapers — **NO** `buymeacoffee.com/<handle>`, `paypal.me/<handle>`, or `github.com/sponsors/<handle>` URL exists anywhere in the repo or colleague transcript.
   - **Relationship to `support-info.js` (resolves Pass 2 MAJOR-1):** leave `support-info.js` **100% unchanged** (`tests/support-tests.mjs:14-22` asserts exact frozen 6-key `DEVELOPER_CONTACT`). `sponsorship.js` supplies `releasesUrl`, `organizationUrl`, `officialShopUrl`, `repositoryUrl`, `issuesUrl`, and nullable donation fields alongside `DEVELOPER_CONTACT`.
   - `sponsorship.js` exports **zero fabricated links**:
     - `repositoryUrl: 'https://github.com/Spartina-Technology/agent-continue'`
     - `releasesUrl: 'https://github.com/Spartina-Technology/agent-continue/releases/latest'`
     - `issuesUrl: 'https://github.com/Spartina-Technology/agent-continue/issues/new/choose'`
     - `organizationUrl: 'https://github.com/Spartina-Technology'`
     - `officialShopUrl: 'https://studio.spartina.tech'` *(explicitly labeled as Spartina Technology's official shop — phone cases & wallpapers — NOT misrepresented as a donation link! Plain `<a target="_blank" rel="noopener noreferrer">`, zero `host_permissions` or `fetch()`.)*
     - `buyMeACoffeeUrl: null` *(ready for verified handle)*
     - `paypalDonateUrl: null` *(ready for verified handle)*
     - `githubSponsorsUrl: null` *(ready for verified handle)*
   - `.github/FUNDING.yml`: official GitHub Funding config with `custom: ['https://studio.spartina.tech']` and clearly commented `github:`, `buy_me_a_coffee:`, and `ko_fi:` templates ready to activate once the user provides verified handles.
2. **Release Notes & Voluntary Support Page (`whats-new.html` / `whats-new.css` / `whats-new.js`):**
   - Packaged in **both** `CWS_PURE_RUNTIME_FILES` and `RUNTIME_FILES` (covers Chrome, Edge, Firefox, dev-unpacked, and `--cws-pure` builds).
   - **CWS Banned Token Guard (resolves M2):** `whats-new.*` and `sponsorship.js` must contain **zero** occurrences of `CWS_PURE_BANNED_CODE_TOKENS` (`nativeMessaging`, `connectNative`, `sendNativeMessage`, `install.ps1`, `install-administrator.ps1`, `devices.html`, `setup.html`) and **zero** forbidden loopback URLs (`localhost`, `127.0.0.1` without `:39140..39150`).
   - Clear Paper / Night Ink theme + accent sync + EN/`zh_CN` language toggle matching `support.html`.
   - Displays installed version (`v6.3.0`), concise release highlights (Multi-Tab Parallel Scheduler, `auto-allow-off` preflight fix, Gemini MCP connector honesty, voluntary support), zero-paywall / 100% free MIT pledge, prominent **`Open GitHub Homepage`** CTA, **`Full Release Notes`** link, dynamic voluntary donation buttons (hidden automatically while `null` — zero 404s!), and a clearly labeled **`Visit Spartina Studio (Official Shop)`** link.
   - **Policy-compliant `onInstalled` trigger (`background.js`, resolves M2):**
     - Runs `const connectRes = await ensureConnectPageIfDisconnected(reason)` first (preserving `connect-page-tests.mjs:1640-1820`!).
     - Triggers `openOrFocusWhatsNewPage({ active: !connectRes?.opened })` **only** when `reason === 'update' && typeof details.previousVersion === 'string' && details.previousVersion.length > 0 && currentVersion.length > 0 && details.previousVersion !== currentVersion` AND `stored.acLastSeenWhatsNewVersion !== currentVersion`.
     - Persists `acLastSeenWhatsNewVersion = currentVersion` (preserved across `CLEAR_DATA`!).
     - Reuses an existing tab matching `tab.url?.split(/[?#]/)[0] === chrome.runtime.getURL('whats-new.html')` instead of duplicating tabs.
     - **CWS honesty:** No unsolicited automatic redirect to external payment/donation sites on `onInstalled` (no hidden toggle, just clear one-click **`Open GitHub Homepage`** and voluntary support buttons on `whats-new.html`).
3. **Bug Fix — `auto-allow-off` Preflight Log & 60s Delay (`background.js`, resolves M5):**
   - Verified exact lines in `background.js`: `hasClaim` (`2713`), `probe(tab, config)` call (`2840`), `awaitingApproval` (`2857`), `deferredHandback` (`2860`), `recordActivityEvent` (`2918`, `evidenceFlags` at `2924`), `startImmediately` gate (`2943`).
   - Fix:
     - `const autoHandleEnabled = config.autoAllow === true || config.fullAutoApproval === true;`
     - `const isHandbackOption = ['give-control-back', 'return-control'].includes(result.optionKind);`
     - `const handbackBlocked = isHandbackOption && config.autoAuthorizeTakeover !== true && config.fullAutoApproval !== true;`
     - `const immediateApprovalHandoff = Boolean(config.startImmediately && awaitingApproval && autoHandleEnabled && !deferredHandback && !handbackBlocked);`
     - When `immediateApprovalHandoff` is true: set `needsAttention = false`, `nextAt = now`, `statusText = t('已开始，正在立即检查并处理待确认提示。')` (never stale "一分钟后再检查"!), and dispatch `runRoundForTask(response.job.id, true, ...)` (interactive user-initiated immediate `start()` registers in `inFlightTaskIds` cleanly and bypasses `lastOriginDispatchAt` stagger for immediate feedback).
     - When logging preflight `approval-required` in `start()`: if `immediateApprovalHandoff` is true, **skip** the duplicate preflight `approval-required` log (let the immediately following `runRound` run ALL human-only safety checks — `captcha`, `2fa`, `oauth`, `payment`, `other-account` — and emit the true verified outcome!). If `awaitingApproval && autoHandleEnabled && !immediateApprovalHandoff`, strip `'auto-allow-off'` from `evidence` before logging so telemetry never lies that `autoAllow` is off when the user enabled it!
   - **Honest note on `receipt-mismatch` (`D6..D10`):** Keep `adapter.js:5205-5227` mismatch guard intact — never loosen it without raw session evidence.
4. **Google Gemini Official Custom MCP Connector Docs (`docs/ASSISTANTS.md`, `connect.html`, `connect.js`):**
   - Note: `connect.js` owns runtime EN/`zh_CN` text overrides and is in `CWS_PURE_STRIP_FILES` — preserve **all** `@cws-device-start` / `@cws-device-end` markers (`connect.js:2411, 2421`)! If adding any new checklist item ID (e.g., `gemChk5`) in `connect.html`, also add it to the loop at `connect.js:1273` and both locale tables (`399-402`, `744-747`).
   - Document verified Gemini approval behavior alongside OpenAI's `Allow all actions`: consumer Web UI (`Don't allow` / `Allow once` / `Always allow`, noting the documented persistence bug across reloads/new chats), Gemini Enterprise / Cloud Console (`annotations.readOnlyHint: true` bypass for read-only tools, admin opt-in for write actions), and Gemini CLI local policy engine.
   - **Relative link safety (resolves M3):** In `README.md`, `README.zh-CN.md`, `PRIVACY.md`, and `docs/STORE-LISTING.en.md`, link to `docs/ASSISTANTS.md` and `.github/FUNDING.yml` via **absolute GitHub URLs** so `tests/public-documentation-tests.mjs:155-171` stays 100% green without expanding `PUBLIC_DOCS` (`tests/test_package.py`).

---

## 3. Alternatives Considered

1. **Unbounded per-tab `chrome.alarms` — REJECTED:** Wastes MV3 alarm slots and complicates cleanup. Single multiplexed `ALARM_NAME` (`periodInMinutes: 1`) + `computeEarliestNextAt` matches MV3 best practices and existing tests.
2. **Full rewrite removing `job` / `resumeJob` / scalar crash markers — REJECTED:** High regression risk across 6,035 lines and 406 `background-v2-tests.mjs` tests. Keeping `tasks`/`resumeTasks`/`activeDomInvocations` with mirrored legacy keys achieves full parallelism with zero breaking changes.
3. **Unlocking `#targetSelect` while running — REJECTED:** Directly breaks `tests/ui-v2-tests.mjs:1074`. Dedicated `#parallelTargetSelect` inside `#parallelTasksCard` keeps `#targetSelect` untouched and gives a cleaner UX.
4. **Fallback from stale `runId` to `tabId` — REJECTED:** Breaks run-isolation security when a tab is replaced or restarted mid-flight. Split strictly into `findTaskIdForRun` (no fallback) and `findTaskIdForTab` (runless observers only, integer `tabId`).
5. **Forced external redirect to `buymeacoffee.com` / `github.com` on `onInstalled` — REJECTED:** Risks Chrome Web Store rejection under Single Purpose / Unwanted Behavior policies and breaks `connect-page-tests.mjs`. Opening internal `whats-new.html` once per version bump with release notes, prominent `Open GitHub Homepage` CTA, and voluntary donation links is compliant and user-friendly.
6. **Fabricating PayPal / Buy Me a Coffee handles or labeling `studio.spartina.tech` as a donation link — REJECTED:** Honest verified links only; `studio.spartina.tech` is labeled clearly as the official shop.
7. **Loosening `receipt-mismatch` checks — REJECTED:** Would risk false `"sent"` confirmations.

---

## 4. Implementation Plan (Disjoint `/swarm` Workstreams)

Three strictly file-disjoint worktrees branched from `main @ c70484a` under `scratch/` (with `mklink /J node_modules`), followed by coordinator integration, version bump `6.2.0 → 6.3.0`, SVG re-render, flat MCP payload sync, full test suite, Goldfish code & pixel visual cold-read review, and official `v6.3.0` release as `Yingda-Yu`:

| Workstream | Owned Files (Strictly Disjoint) | Key Deliverables |
| --- | --- | --- |
| **WS1 — Multi-Tab Parallel Engine & Preflight Fix** | `task-pool.js` (new), `background.js`, `i18n-runtime.js`, `tests/task-pool-tests.mjs` (new), `tests/multi-tab-parallel-tests.mjs` (new) | Pure `task-pool.js` (`findTaskIdForRun` vs `findTaskIdForTab`, `siteKindFromUrlPure`, structured error codes); dual-layer `tasks`/`resumeTasks`/`activeDomInvocations`/`pendingActivationRuns`/`mostRecentPausedRuns`/`submissionFenceByTask` with legacy mirrors; two-level `globalEpoch` + `intentVersionByTask`; multiplexed `ALARM_NAME` + `recoveryVerifyByTask` + `drainDueTasks` (`MAX_CONCURRENT_DISPATCH=3`, `ORIGIN_STAGGER_MS=1200`); full M1 call-site migration; preserved `tabs.onRemoved` orphan semantics; `onInstalled` version-gated `whats-new.html` (`active: !connectRes?.opened`, `acLastSeenWhatsNewVersion` preserved across `CLEAR_DATA`); M5-safe `auto-allow-off` preflight fix; `i18n-runtime.js` EN entries. |
| **WS2 — Parallel Popup UI/UX** | `popup.html`, `popup.js`, `popup.css`, `i18n-html.js`, `i18n-popup.js`, `tests/ui-parallel-tabs-tests.mjs` (new) | `#parallelTasksCard` + `#parallelTargetSelect` (unbound tabs only, keeping `#targetSelect` disabled contract intact!) + `Pause all` / `Resume all` / per-row Pause/Resume/Remove + `SELECT_ACTIVE_TASK`; Settings & Footer `What's new · Support` link to `whats-new.html`; zero CJK leak in EN; zero horizontal overflow at `380×700`, `650×585`, `1280×820`; Playwright tests + screenshots. |
| **WS3 — Sponsorship, `whats-new.html`, Packaging & Gemini Docs** | `sponsorship.js` (new), `.github/FUNDING.yml` (new), `whats-new.html` (new), `whats-new.css` (new), `whats-new.js` (new), `support.html`, `support.js`, `scripts/package.py`, `docs/ASSISTANTS.md`, `connect.html`, `connect.js`, `tests/v630-sponsorship-and-whats-new-tests.mjs` (new) | Zero-paywall `sponsorship.js` (no fake handles; `officialShopUrl` labeled honestly as shop; `support-info.js` left untouched!); `.github/FUNDING.yml`; `whats-new.*` (zero CWS banned tokens/loopback URLs, EN/`zh_CN`, Clear Paper/Night Ink + accent sync); `support.*` links; `scripts/package.py` registers `task-pool.js`, `sponsorship.js`, `whats-new.*` in both `CWS_PURE_RUNTIME_FILES` and `RUNTIME_FILES` (note: WS3 must NOT create a stub `task-pool.js`; packaging tests run after WS1+WS3 merge); Gemini MCP approval honesty notes in `docs/ASSISTANTS.md`, `connect.html`, and `connect.js` (preserving `@cws-device-*` markers & `connect.js:1273` locale tables); Playwright/unit tests + screenshots. |

**Coordinator integration & release gate:**
1. Bump version `6.2.0 → 6.3.0` (`manifest.json`, `package.json`, `package-lock.json`, `popup.html` `V6.3.0`, `bridge/streamable-http-server.mjs`, `bridge/upstream-mcp-federation.mjs`, `bridge/release-manager.mjs`, `bridge/Install-WindowsBridge.ps1` [`$Version` & `-Version` call], `native/desktop-commander/windows-full-mcp.mjs`, `scripts/prepare-npm-payload.mjs`, `scripts/build-public-site.py`, `tests/v620-autoupdate-and-ux-tests.mjs` [update hardcoded `'V6.2.0'` assertions], `CHANGELOG.md`, `README.md`, `README.zh-CN.md` [absolute GitHub URLs for `docs/ASSISTANTS.md` & `.github/FUNDING.yml`], `LOAD-UNPACKED.md`, `docs/STORE-LISTING.en.md`, `docs/README.md`, `docs/assets/hero-*.svg`, `docs/figures/*.drawio` + `render_drawio_svg.py`).
2. Pass `scripts/check_version_parity.py --expected 6.3.0` and `scripts/render_drawio_svg.py --check`.
3. Rebuild 6 `dist/` assets + `SHA256SUMS` via `scripts/package.py` & `scripts/package.py --cws-pure`.
4. Full Wave 1 + Wave 2 + Wave 3 test suites (including `task-pool-tests.mjs`, `multi-tab-parallel-tests.mjs`, `ui-parallel-tabs-tests.mjs`, `v630-sponsorship-and-whats-new-tests.mjs`, `public-documentation-tests.mjs`, `background-v2-tests.mjs`, `ui-v2-tests.mjs`, `connect-page-tests.mjs`, `cws-pure-tests.mjs`).
5. Fresh-context Goldfish code & pixel visual cold-read review (`0 BLOCKER, 0 MAJOR`).
6. Commit, tag `v6.3.0`, push `main` + `v6.3.0`, publish `Latest` GitHub Release as **`Yingda-Yu`** via `ssh yingda-18`, verify `releases/latest/download/install-bridge.ps1` + `SHA256SUMS`, and upgrade live local Bridge to `6.3.0` via `Start-ScheduledTask`.
