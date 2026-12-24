# Design: Agent Continue v6.4.0 — Dot Reliability, Receipt Bounds, Fast Delivery & Performance (Rev 2)

> Rev 2 incorporates all 12 findings (3 BLOCKER, 5 MAJOR, 4 MINOR) from the fresh-context Goldfish design review (`9d56fa5f-78de-4347-9536-74292df05042`).

## 1. Problem

Six real-world production activity logs (including live `v6.3.0`) reveal five systemic defects affecting daily multi-hour Dot workflows in Agent Continue:

1. **Infinite receipt polling can strand a tab forever.** In `v6.3.0` (`Log 3`, `seq 729`), one Dot send remained stuck waiting for a matching message receipt for **8.4 hours** (`30,300,800 ms`, `28,932` receipt checks, `57,919` authorization checks via `waitRun()` calling `checkRun()` twice per `WAIT_RUN`, `1,515` lease renewals) even though the page was visible, the composer was present, and the agent was idle (`busy: false`).
2. **Unbound-tab retries evict all real delivery diagnostics.** When a browser restarts or a target tab closes (`tabBound: false`), background retries create a full delivery trace before confirming a tab exists, record a `1–14 ms` `blocked / page / starting` snapshot with zero page admissions, and push it into the 20-slot delivery ring buffer — evicting `3,481` (`Log 1`) and `393` (`Log 3`, live `v6.3.0`) real `sent` snapshots.
3. **Every Dot send falls back to slow small-chunk HTML writes, and batch failures dead-end into `chunk-mismatch`.** Across all logs with delivery snapshots, 100% of Dot sends report `modelCommitKind: "unsupported"`, fall back to `pre-html` `insertHTML` starting at `1,000` characters per chunk (`20–72` synchronous DOM writes for a `28.5 KB` prompt, taking `35–130 s` and up to `22 min` under renderer stalls), and repeat `chunk-mismatch` (`53×` in `Log 2`, `101×` in `Log 4`) without safe recovery or circuit-breaker backoff.
4. **Heavy full-document scans cause severe page jank and multi-GB heap growth.** On long Dot threads, production logs show up to `1,811` long tasks (`maxLongTaskMs: 23,912 ms`), `scanMsP95: 1,565 ms`, `heapPeakMb: 3,557 MB`, and a transient diagnostic write failure that permanently leaves `diagnosticsHealth.persistence` in `"degraded"`.
5. **Conversational prose mentioning OAuth/login (including inside code/quotes) triggers false human-only holds.** In `Logs 5–6`, inline Dot decision cards and assistant turns merely *discussing* login/OAuth concepts triggered `hold-human-only` (`oauth-or-login` / `captcha-or-2fa`) even without a real login form, OAuth link, or CAPTCHA widget.

This release fixes all five defects while strictly preserving every human-only safety boundary (real CAPTCHAs, 2FA/password inputs, OAuth consent dialogs/redirects, payment confirmations, legally binding agreements, and other-account submissions), existing test contracts, and Chrome Web Store compliance.

## 2. Technical Plan

### 2.1 Bounded Receipt Confirmation (`adapter.js`, `delivery-diagnostics.js`, `activity-export.js`, `background.js`)
- In `adapter.js` `confirmSubmission()`:
  - Keep fast polling (`180 ms`) for the first 36 checks, then `1,000 ms` on Dot when no new row is hydrating.
  - Enforce explicit receipt wait ceilings **even when `args.unlimitedReadiness === true`**:
    - `receiptHardTimeoutMs`: default `180_000` (clamp caller override to finite integer `[1_000, 600_000]`).
    - `receiptIdleTimeoutMs`: default `90_000` (clamp caller override to finite integer `[1_000, 600_000]`, and `effectiveIdleMs = Math.min(receiptIdleTimeoutMs, receiptHardTimeoutMs)`).
    - `receiptIdleGraceMs`: `Math.min(45_000, effectiveIdleMs)` (if caller supplies `receiptIdleTimeoutMs`, settle when `elapsed >= effectiveIdleMs && idleFor >= receiptIdleGraceMs`).
    - Track `receiptStartedAt = Date.now()` and `lastActiveSignalAt = receiptStartedAt`.
    - Check timeouts **before** `await wait(receiptDelay)` so short overrides (e.g., `1_000 ms` in tests) exit promptly.
    - Use a **pure read-only active-streaming check** (`hasVisibleMainMatch(stopSelector, document, receiptScope)` — never call `busy()`, never treat `isDotPaused()` as active, never mutate `metrics.observations.busy`, and do not trip `stopSelector` assumptions in `editor-commit-tests.mjs` when `isTakeoverReply`). Refresh `lastActiveSignalAt = Date.now()` only when a new hydrating receipt row appears (`newReceipt && !isKeylessRemountOfPriorLast`) or pure streaming is active.
    - When timed out, return `result('unknown', ..., 'receipt-timeout')` (never replaying the prompt blindly!).
  - Note on `authorizationChecks`: `confirmSubmission()` already makes zero extra `CHECK_RUN` calls when `wait()` succeeds; `background.js:3592-3598` (`waitRun()`) invokes `checkRun()` twice per `WAIT_RUN`. Bounding `confirmSubmission()` to `180 s` naturally bounds `authorizationChecks` from `57,919` down to ~`360`.
- Add `'receipt-timeout'` to ALL allowlists:
  - `delivery-diagnostics.js` `REASONS`
  - `background.js` `TRACE_UNKNOWN_REASONS`
  - `background.js` `recordActivityEvent` / diagnostic `codes` allowlist (around line `1273`)
  - `activity-export.js` `DIAGNOSTICS` (lines `15–28`)
- Confirm `finishRoundLocked` (around line `4072`) intentionally leaves `'receipt-timeout'` out of the pause list so `queue-loop` advances cleanly without stranding the task.

### 2.2 Unbound-Tab Trace Hygiene & Exponential Backoff (`background.js`)
- In `executeActiveSendLifecycle()`:
  - When `!resolved.tab && !resolved.revokedPermission` (missing/closed/ambiguous target tab — NOT revoked optional site permission!), set `delivery.skipEmptyUnboundTrace = true`. Preserve `revokedPermission` incident traces!
- In `settleSendLifecycle()`:
  - When `delivery?.skipEmptyUnboundTrace === true` and `(trace?.counters?.pageAdmissions || 0) === 0`, skip calling `persistDeliveryTrace()` so the 20-slot `deliveries` ring buffer never evicts real `sent` snapshots.
- Unbound-tab retry backoff:
  - Return internal non-exported flag `unboundTabRetry: true` from `resolveTarget()` when `matches.length !== 1` (do not touch exported diagnostic enums).
  - Track consecutive unbound retries in memory (`unboundTabRetries = new Map()` mapping `taskId → count`). In `finishRoundLocked()` (`busy` branch without `diagnosticCode`), when `result.unboundTabRetry === true`, apply `nextAt = now + [60_000, 120_000, 300_000, 900_000][Math.min(count - 1, 3)]` (always `>= job.intervalMinutes * 60_000`? Keep `Math.max(RETRY_MS, backoffMs)` because unbound tasks are waiting for the tab to reopen, not waiting for the send interval).
  - Reset `unboundTabRetries.delete(taskId)` on successful tab resolution, user Start/Resume/Bind, task removal, and inside the existing `chrome.tabs.onUpdated` listener (`6754`) when a tab URL matches an enabled task currently present in `unboundTabRetries` — clamping `nextAt = Math.min(nextAt, Date.now() + 1000)` **only** when `unboundTabRetries.has(task.id)` (never accelerating normal future schedules, preserving `background-v2-tests.mjs:5812`).
  - Document honestly that MV3 service-worker restarts reset in-memory backoff maps.

### 2.3 Composer Discovery, Fast `pre-html` Start, Safe Empty-Draft Fallback & Circuit Breaker (`editor-commit.js`, `adapter.js`, `background.js`)
- **`editor-commit.js` (`resolveProseMirrorView` & `matchesResolvedView`)**:
  - Keep priority (1) `el?.editor?.view` (Tiptap) and (2) `el?.pmViewDesc?.view` (direct ProseMirror).
  - Enter step (3) **only when `el.editor == null && el.pmViewDesc == null`** (preserving owner pinning when either property exists but is invalid, per `editor-commit-tests.mjs:1050-1105`).
  - Use optional chaining for mock compatibility (`el?.querySelectorAll?.('.ProseMirror')`, `el?.children || []`). Collect unique candidate DOM nodes with `cand?.pmViewDesc?.view` where `cand !== el && el.contains?.(cand) && cand.isConnected && cand.isContentEditable && visible(cand) && !cand.closest?.('[contenteditable="false"], [inert], [hidden], [aria-disabled="true"]') && !cand.closest?.(overlaySelector) && !cand.closest?.(turnBoundarySelector)` and `isValidView(cand, cand.pmViewDesc.view)` and `typeof el?.focus === 'function'`.
  - Require **strictly `matches.length === 1`**. Return `{ kind: 'prosemirror', owner: null, view: cand.pmViewDesc.view, dom: cand, isDescendant: true }` (keeping `delivery-diagnostics.js` `modelCommitKind` enum at `['tiptap', 'prosemirror', 'unsupported']`).
  - Pin both `resolved.kind` and `resolved.dom` in `matchesResolvedView()` and `guard()`.
  - Dispatch `focus`, `input`, `change`, `keydown`, and `keyup` on `resolved.dom || editor` so ProseMirror receives keyboard events directly (events bubble up, never down).
  - Do **not** inspect React internals (`__reactFiber$` / `__reactProps$`). Keep `'unsupported-view'` honest when no valid view exists.
- **`adapter.js` (`insertChunkedPass` & `insertChunkedText`)**:
  - Preserve `let chunkSize = 1000;` so `tests/chunk-window-tests.mjs` and non-batched legacy behavior stay 100% intact.
  - Inside the Dot `pre-html` batched path only (`batchEditor && batchMode === 'pre-html' && previousPlainText === '' && args.persistentDelivery === true`), boost the pass start to `chunkSize = 8000` (keeping existing ceiling `12000`, so a `28.5 KB` prompt writes in **3 chunks** `8k + 12k + 8.5k` instead of ~29 chunks). Existing adaptive shrink (`500 / 2000 / 5000 ms`) steps down immediately if slow.
  - Add `let consecutiveSlowBatchChunks = 0;` (reset to `0` when `chunkElapsed < 5000`; incremented when `usedBatch && chunkElapsed >= 5000`). **Outside** the source slices extracted by `tests/chunk-window-tests.mjs:37-41`, on hidden tabs (`document.visibilityState === 'hidden'`), if `consecutiveSlowBatchChunks >= 2` or `(metrics.counters.slowChunks >= 2 && metrics.timings.domWriteMs >= 60_000)`, `throw unstableComposer;` (maps to `'composer-slow-write'` at `adapter.js:5741`).
  - **Safe one-shot plain-text fallback on `chunkMismatch` / `unconfirmedChunk` (ZERO destructive deletes!):**
    - Only allow one fallback pass (`!batchFallbackUsed`) when a batched pass fails with `chunkMismatch` or `unconfirmedChunk` **without** any attachment or human edit, **AND** the composer is currently empty (`''`) **OR** still equals `previousPlainText` (`readChunkDraft() === '' || readChunkDraft() === previousPlainText`). **Never** delete non-empty mismatched text (preserves concurrent user drafts and passes AC-3.2 / Test E / `deletes === 0` / `sends === 0`).
    - When safe fallback triggers: set `batchFallbackUsed = true`, `batchUnavailable = true`, `metrics.observations.batchMode = 'none'`, `metrics.observations.batchSkipReason = 'mismatch-fallback'`, `chunkSize = 1000`, `batchedPayload = null`, `const fb = fallbackToPlainText(value); value = fb; preparedText = normalizeLineEndings(fb);` and retry once via plain `insertText`.
- **`background.js` (`chunk-mismatch` / `chunk-unconfirmed` circuit breaker)**:
  - Keep non-full-auto `pauseLocked` intact (`background-v2-tests.mjs:6005-6019`).
  - Inside `holdUnknownLocked` (full-auto mode only), track consecutive `chunk-mismatch` / `chunk-unconfirmed` failures per task in memory (`chunkFailureStreaks = new Map()`, cleared on `sent`, `manual-sent`, prompt edit, or Start/Resume). Apply `nextAt = now + Math.max(job.intervalMinutes * 60_000, [60_000, 300_000, 900_000][Math.min(count - 1, 2)])` so backoff never *accelerates* a longer configured interval (e.g. `20 min`).

### 2.4 Content Script Heavy-Page Throttling & Diagnostic Health Recovery (`content.js`, `background.js`)
- **`content.js`**:
  - Keep `getMinScanGapMs()` `baseGap` (`hidden ? 15000 : 2000`) unchanged when `lastScanDurationMs <= 50` (preserves AC-6.2 at `v522-resilience-perf-tests.mjs:2323-2344`).
  - When `lastScanDurationMs > 50`, raise `maxGap` from `hidden ? 30000 : 10000` to `hidden ? 60000 : 30000` (`Math.min(maxGap, Math.max(baseGap, Math.round(lastScanDurationMs * 40)))`). Explicit modal/approval additions and `SCAN_DIALOG_CONTEXT` resets still bypass min-gap.
  - Do **NOT** bypass noise filtering on `records.length > 128` in `MutationObserver` (preserves `content-mutation-cost-tests.mjs:33-40`). Retain the existing `ignoredTargets` `Set` deduplication.
  - Keep `getAllControlNodes()` **document-scoped** (so top-of-page handback banners and composers outside `<main>` are never missed).
  - Scope `getAssistantScanNodes()` to `mainEl` only when `document.querySelector('main')` exists **and** contains at least one assistant turn node matching `assistantTurnScanSelector` (keeping `firstTurn` and backwards-until-visible turn walking untouched — do not slice raw NodeLists).
- **`background.js` (`diagnosticsHealth` recovery)**:
  - Inside `persistDeliveryTrace()`, capture `const failuresBeforeBatch = diagnosticWriteFailures;` and track `let batchHadFailure = false;`.
  - Only when the **entire** persistence batch succeeds with zero new failures (`diagnosticWriteFailures === failuresBeforeBatch && !batchHadFailure`) AND `diagnosticWriteFailures > 0` AND last known persistence was `'degraded'`, enqueue `{ epoch: currentEpoch, persistence: 'available', writeFailures: diagnosticWriteFailures }` through the **serialized** `diagnosticHealthPending` / `drainDiagnosticHealth()` queue!
  - In `drainDiagnosticHealth()`, write the pending `persistence` (`'degraded'` or `'available'`) to BOTH `chrome.storage.session` and `chrome.storage.local` (respecting `diagnosticClearBarrier` and `diagnosticEpoch`) so `session` `'degraded'` never permanently overrides `local` `'available'`, and `background-state-tests.mjs:1805-1812` stays green because recovery never runs inside the same failing batch.

### 2.5 Eliminate Prose & Code-Block `held-human-only` False Positives Safely (`adapter.js`)
- **Invariants preserved (zero weakening):** Real CAPTCHA widgets/iframes, password/OTP/2FA inputs, OAuth popup hostnames, login forms, OAuth consent `<a href>` / sign-in buttons, `findDotSignInCard` structural cards, payment confirmations, binding consent agreements, and other-account submissions MUST still return `hold-human-only`.
- **`adapter.js:1843` (`checkTakeoverConversationPrompt`)**:
  - Read `bodyText` for the prose auth/takeover check via `extractNonCodeText(last, 16384)` (falling back to `last.textContent` only when non-code text is empty? No: exclude `<pre>`, `<code>`, `<blockquote>` so mentioning `"OAuth"` or `"login"` inside code blocks/quotes does not trigger false `oauth-or-login` holds!). Check `extractNonCodeText` definition carefully so existing fixtures with plain `<p>` / `<div>` turns behave identically.
- **`adapter.js:1867` (imperative `oauth-or-login` regex)**:
  - Require either `dotInlineCardTextPattern.test(bodyText)` OR an expanded imperative/verb-bridged auth-request pattern covering EN and ZH:
    - EN: `\b(?:please\s+(?:complete|finish|perform|do|manually)?\s*.{0,24}(?:sign[\s-]?in|log[\s-]?in|oauth|re-?auth(?:orize|enticate)?|account[\s-]?linking)|(?:need|ask(?:ing)?)\s+you\s+to\s+.{0,24}(?:sign[\s-]?in|log[\s-]?in|authorize|authenticate|connect\s+(?:your\s+)?account|link\s+(?:your\s+)?account)|session\s+(?:has\s+)?expired|requires?\s+(?:account[\s-]?linking|sign[\s-]?in|log[\s-]?in|re-?auth(?:orization|entication)?)|manually\s+(?:sign[\s-]?in|log[\s-]?in|authorize|authenticate))\b`
    - ZH: `(?:请(?:你|您)?(?:先)?(?:完成|进行|手动|点击)?|需要(?:你|您)?(?:先)?(?:手动)?|去).{0,24}(?:登录|重新授权|OAuth|绑定账号|关联账号)|会话已过期|需要(?:重新)?(?:登录|授权)`
  - Verify zero fall-through to `takeover-needed` for any real OAuth/login request prompt!
- Keep `detectCaptchaOr2FABlock` `extractNonCodeText(dlg, 65536)` untouched so password/2FA text past 16 KB in large dialogs is never missed.

### 2.6 Non-Goals & Colleague Roadmap Note
- No OS-level Windows UIA diff engine in this browser-extension reliability release (`dsh-cua` incremental UI tree diffs noted in docs as a future Bridge enhancement; `windows-full-mcp.mjs` already provides 26 tools).
- Preserve `sponsorship.js`, `support-info.js`, `.github/FUNDING.yml`, `TOOLS.length === 26`, `#targetSelect.disabled`, `href="support.html"`, and `@cws-device-*` markers.

## 3. Alternatives Considered

1. **Delete non-empty mismatched text and retry plain text (`Rev 1` draft):** Rejected by Goldfish review — wipes concurrent user drafts and breaks AC-3.2 / Test E (`deletes === 0`).
2. **Bypass `MutationObserver` noise filtering when `records.length > 128` (`Rev 1` draft):** Rejected by Goldfish review — breaks `content-mutation-cost-tests.mjs:33-40` and triggers extra scans on streaming bursts.
3. **Update only `local.diagnosticsHealth` on recovery (`Rev 1` draft):** Rejected by Goldfish review — `session.diagnosticsHealth` overrides `local`, and in-batch recovery breaks `background-state-tests.mjs:1805-1812`.
4. **Scope `getAllControlNodes()` to `<main>` (`Rev 1` draft):** Rejected by Goldfish review — misses top-of-page handback banners and composers outside `<main>`.
5. **Walk React internals (`__reactFiber$` / `__reactProps$`):** Rejected — brittle and violates host-isolation hygiene.
6. **Drop `oauth-or-login` text check entirely or use overly narrow prose regex:** Rejected — risks fall-through to `takeover-needed` auto-replies on real login requests.

## 4. Implementation Plan

- **WS1 (`adapter.js`, `editor-commit.js`, `content.js`, `tests/v640-dot-reliability-tests.mjs`):**
  - `adapter.js`: pure read-only bounded `confirmSubmission()` (`receiptHardTimeoutMs=180_000`, `receiptIdleTimeoutMs=90_000`, grace `<=45_000`, check before `wait()`), Dot empty-composer `pre-html` `chunkSize=8000` (cap `12000`), `consecutiveSlowBatchChunks` hidden early bailout (outside `chunk-window-tests.mjs` slices), safe empty/unchanged-only one-shot plain-text fallback on `chunkMismatch`/`unconfirmedChunk`, `extractNonCodeText` + verb-bridged EN/ZH imperative `oauth-or-login` check (zero fall-through to `takeover-needed`).
  - `editor-commit.js`: step (3) strictly when `el.editor == null && el.pmViewDesc == null`, optional chaining, filtered single visible editable non-excluded `.ProseMirror`/child `pmViewDesc.view`, pin `resolved.dom` & `resolved.kind`, dispatch events on `resolved.dom`.
  - `content.js`: `getMinScanGapMs()` heavy-page cap `30 s / 60 s` (only when `lastScanDurationMs > 50`), keep `MutationObserver` noise filtering intact, keep `getAllControlNodes()` document-scoped, scope `getAssistantScanNodes()` to `<main>` only when it contains assistant turns.
  - Tests in `tests/v640-dot-reliability-tests.mjs`.
- **WS2 (`delivery-diagnostics.js`, `activity-export.js`, `background.js`, `tests/v640-background-hygiene-tests.mjs`):**
  - `delivery-diagnostics.js` + `activity-export.js`: add `'receipt-timeout'` to `REASONS` and `DIAGNOSTICS`.
  - `background.js`: add `'receipt-timeout'` to `TRACE_UNKNOWN_REASONS` and `codes` (`1273`), keep out of pause list; `delivery.skipEmptyUnboundTrace` for `!resolved.tab && !resolved.revokedPermission` with `pageAdmissions === 0`; `unboundTabRetry` flag + `unboundTabRetries` backoff (`60→120→300→900 s`) + `onUpdated` reset clamping `nextAt` only when backed off; `chunkFailureStreaks` inside `holdUnknownLocked` (`Math.max(intervalMs, backoffMs)`); serialized `diagnosticsHealth` recovery via `drainDiagnosticHealth()` only after full zero-failure batch.
  - Tests in `tests/v640-background-hygiene-tests.mjs`.
- **Coordinator:** Bump version parity `6.3.0 → 6.4.0` (incl. direct `native/bootstrap/payload/*` sync), docs/figures, full verification + Playwright E2E + Goldfish code review, build `dist/` (`--firefox` after `--dev-unpacked`), tag/push `v6.4.0` as `Yingda-Yu`, stream via `tar | ssh yingda-18` to publish `Latest` GitHub Release (no `--latest` flag), upgrade live local Bridge to `6.4.0`.
