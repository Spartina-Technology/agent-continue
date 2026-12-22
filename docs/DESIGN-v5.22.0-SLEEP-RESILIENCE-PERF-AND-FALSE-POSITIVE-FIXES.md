# AgentContinue v5.22.0 Design Specification (Rev 1.1 — Post-Goldfish Reconciled): Sleep/Swap Resilience, Background Delivery Speed, Performance Hygiene, and False-Positive Guard Precision

- **Target Release:** `v5.22.0` (baseline: `v5.21.0`, commit `4c9efaf` on `Spartina-Technology/agent-continue`)
- **Methodology:** Evidence-Gated Elephant-Goldfish (EGM) with Fresh-Context Cold Review (Design Review Reconciled: `v522-gf-design-1` + `v522-gf-design-2`, all BLOCKER & MAJOR items resolved in Section 5 below)
- **Evidence Corpus:** Six live `v5.21.0` `agent-continue-activity` JSON exports (spanning 121–281 hours across 6 concurrent Dot browser instances) + Windows Task Manager memory/swap capture (`31.3/31.7 GB` RAM at `99%`, `Disk 1 (D:) Page file: Yes` at `100%` active / `395 MB/s` read) + direct source audit of `adapter.js`, `background.js`, `content.js`, `dialog-classifier.js`, `editor-commit.js`, `delivery-diagnostics.js`, `activity-export.js`, `config.js`, and full existing test contract verification.

---

## Part 1: Goals, Evidence-Backed Problem Statement, and Non-Goals

### 1.1 Measured Production Failures in v5.21.0

| ID | Observed Production Symptom (6 Live Logs) | Exact Root Cause in Codebase |
|---|---|---|
| **RC-1** | False-positive `held-human-only` (`requestType: "captcha-or-2fa"`, `evidence: ["safety-guard", "captcha-widget", "composer-present"]`) permanently locking a live Dot tab across `seq 146` and `seq 558–567` (Log 2) even though no CAPTCHA/2FA challenge exists. | (a) Unchecked `document.querySelector(captchaWidgetSelector)` in `adapter.js:1038, 1229, 1733, 3036, 3393` and `content.js:574` (plus `hasLiveHandbackChallenge` at `1036` and raw password/OTP `querySelector` at `adapter.js:3037, 3394` & `content.js:741, 1332`) matches hidden / `0x0` / off-screen / `size=invisible` background Sentinel/Turnstile/reCAPTCHA iframes; (b) `detectCaptchaOr2FABlock(scope)` (called from 9 sites including `2174, 3265, 3278, 1248, 1323, 1426`) AND `tryBuildUnclickableRoutineFallback` (`3039-3044`) scan the entire raw `lastMessageNode('assistant').textContent` (including `pre/code/blockquote`) against `captchaOr2FAPattern` / `humanOnlyPasswordOr2FAPattern`, causing normal assistant prose/code discussing passwords, OTPs, or `captcha-or-2fa` to self-lock every future round forever; (c) `visible()` short-circuits to `true` when `document.visibilityState === 'hidden'`. |
| **RC-2** | 28–40.7 minute single-send stalls (`1,697,189 ms – 2,440,875 ms` in Log 2 `seq 56–65`), 15–47s routine `hidden: true` sends (Log 1 `seq 384–403`, Log 3 `seq 289`), and `62–65` `authorizationChecks` per send even when `domWriteMs` is only `0.4–2.5s`. | (a) **Critical hidden-tab timer bug:** `yieldFrame(chunkElapsed >= 100)` (`adapter.js:161-162`) falls back to in-page `setTimeout(resolve, 0)` when `document.visibilityState !== 'visible'`. Under Chromium Intensive Wake-Up Throttling (1s initially, 60s after 5 min hidden), 22–40 chunks × 60s = **22–40 minutes**! (b) `pre-html` caps `chunkSize` at `4000` only when `chunkElapsed < 100ms` and shrinks to `128` on a single `>=500ms` page-faulted chunk, splitting a 28.5 KB prompt into 22–65 chunks × 2 IPC storage transactions each; (c) `0ms -> prepare/starting` takes 4–12 seconds because pre-send checks walk all 200+ historical turns with `getComputedStyle`/`getBoundingClientRect` (`assistantState`, `rememberVisibleHistory`, `findBrowserHandback`, `checkAndHandleGenerationRecovery`); (d) latent `wait(30)` (`adapter.js:3502`) and `wait(120)` (`adapter.js:4834`) are missing from `background.js:2556` `waitRun` allowlist! |
| **RC-3** | 53× consecutive `chunk-mismatch` (Log 2 `seq 87–139`) and 101× consecutive `chunk-mismatch` (Log 3 `seq 172–243`, >33 hours completely stalled). | In `insertChunkedPass()` (`adapter.js:4144, 4259`), after chunk 0 probe succeeds (`usedBatch = true`), ANY mid-prompt markdown/whitespace normalization by Dot's WYSIWYG composer (e.g. links, HRs, headings, blank lines, NBSPs) fails strict `normalizeRenderedPayload(actual) !== normalizeRenderedPayload(expected)` and throws `chunkMismatch` WITHOUT checking faithful rendered-markdown equivalence (even though `payloadMatches()` at `adapter.js:3730` already accepts `matchesReceipt`!), and line `4399` refuses fallback whenever `batchedChunks > 0`. |
| **RC-4** | Sleeping / frozen / discarded / page-swapped tabs fail to wake and trigger sends reliably under 99% RAM (`31.3/31.7 GB` + `D:` page file `100%`). | (a) `background.js:3318-3330` short-circuits immediately when `resolved.tab.frozen === true` without attempting non-destructive wake (`AC_WAKE_PING`) or re-reading `chrome.tabs.get`; (b) `autoDiscardable: false` is never re-asserted if Chromium/Edge resets it via `onUpdated`; (c) bound tabs do not hold a clean, lifecycle-bounded Web Lock (`navigator.locks`) to signal `CannotFreezeReason::kHoldingWebLock` while enabled; (d) after `chrome.tabs.reload` wakes a discarded tab, the job waits a full 60s instead of running promptly once `status === 'complete'`. |
| **RC-5** | 6.1–6.3 hour `target-changed` dropouts (`tabBound: false`, `pageAdmissions: 0`, `state: "blocked", reason: "starting"`) across Logs 2, 3, 4, and 6. | `rebindOrphanedJobIfUnique` (`background.js:5063`) is ONLY invoked on `changeInfo.status === 'complete'`, NEVER on SPA `changeInfo.url` return (`pushState`/`replaceState`) or `changeInfo.discarded === false` / `changeInfo.frozen === false`, and strictly requires `candidate.status === 'complete'` (`4641, 4658`). Furthermore, `rebindOrphanedJobIfUnique` aborts permanently if the unique matching tab is `discarded` instead of triggering a rate-limited wake reload. |
| **RC-6** | Severe main-thread jank (`maxLongTaskMs: 10–22.4s`, `scanMsP95: 561ms`, `scanMsMax: 804ms`) and heavy memory churn (`heapPeakMb: 1,278–2,367 MB`). | (a) `content.js:1167` calls `body.innerText` on every decision/activity scan, forcing a 500ms synchronous full-page layout reflow; (b) `content.js:1707-1738` `MutationObserver` runs `closest`/`querySelector` on mutations even when `idleScanPending || scanInFlight` and uses a tight `2000ms` min-gap even on hidden tabs; (c) `content.js:991` iterates ALL buttons in the entire document from index 0 without skipping historical turn buttons; (d) `editor-commit.js` retains `preparedEditor`/`preparedView` strongly until next invocation if never dispatched. |
| **RC-7** | `diagnosticsHealth: { writeFailures: 1, persistence: "degraded" }` (Logs 2 & 5) and phantom `unknown-modal` (`evidence: ["role-dialog", "aria-modal", "composer-present"]`, Log 6). | (a) `drainActivityEvents` (`background.js:1029-1035`) waits for 4 sequential `chrome.storage.local` LevelDB calls (`logs` get/set + `incidentLogs/activityStats` get/set) inside `recordActivityEvent`'s 250ms caller wait while holding `activityDraining = true` (blocking back-to-back events too), and `newDeliveryTrace` (`704`) / `initialize` (`3746-3768`) use tight 250ms timeouts that false-trip under Windows page-file I/O; (b) `dialog-classifier.js:117` returns `true` for ANY non-`display:none` dialog when `visibilityState === 'hidden'`, ignoring explicitly hidden (`0px` inline, off-screen `<-500px`, full-collapse `clip`/`clip-path`) or completely empty portals. |

### 1.2 Hard Safety Boundaries & Non-Goals (MUST NOT VIOLATE)

1. **NEVER bypass, solve, click through, or weaken detection of a REAL CAPTCHA / 2FA / anti-bot / OAuth / payment / binding-consent / other-account challenge.** Every genuine visible interactive CAPTCHA iframe/widget, container `.cf-turnstile`/`.g-recaptcha`, visible password/OTP input, or visible blocking CAPTCHA/2FA/OAuth/payment/consent dialog MUST continue to trigger `hold-human-only` (in `fullAutoApproval` mode) or `captcha-required` / `oauth-required` / `decision-blocked-safety` with **0 clicks**.
2. **NEVER steal user tab/window focus (`chrome.tabs.update({ active: true })` or `chrome.windows.update({ focused: true })`) during background sends.** Existing contract `tests/background-v2-tests.mjs:5813` (`!('active' in update)`) MUST hold unconditionally.
3. **NEVER reload a non-discarded frozen tab (`chrome.tabs.reload` count MUST remain `0` for `frozen: true, discarded: false`).** Existing contracts `tests/background-v2-tests.mjs:5810` and `6177` MUST hold. Still-frozen retries remain on `RETRY_MS` (`60_000 ms`, preserving `tests/background-state-tests.mjs:1058`).
4. **NEVER relax genuine content-corruption protection (`chunk-mismatch` on unexpected replacement or truncation).** If the composer content is replaced with unrelated text (`'unexpected replacement'`, `'UNEXPECTED_POST_WRITE_CORRUPTION'`), truncated, or corrupted, `adapter.js` MUST still abort with `chunk-mismatch` and `0` sends and `0` deletes.
5. **NEVER weaken URL pinning or `targetIdentity` binding.** An orphaned task MUST ONLY rebind to a unique tab matching the exact `normalizeUrl(job.url)` and verified `targetIdentity`. Never call `protectFromDiscard` on an unverified orphan tab before `probe()` confirms binding.
6. **NEVER double-send on uncertain interrupted runs (`worker-interrupted`, `document-replaced`)** and **NEVER modify colleague repos or push as `1235357`** (all commits/pushes use `yingda` / `Yingda-Yu` identity as directed).
7. **Non-Goal:** Do not destructively mutate or prune Dot's own React conversation DOM (deleting React-owned turn nodes risks React reconciliation crashes).

---

## Part 2: Architecture, Contracts, and Invariants (Reconciled Rev 1.1)

### 2.1 Precision CAPTCHA / 2FA & Modal Visibility Contract (`adapter.js`, `content.js`, `dialog-classifier.js`)

#### 2.1.1 Strict Explicit-Hide & Geometry Guard (Hidden-Tab Safe & Mock-DOM Safe)
In all three files, add pure helpers that **always** guard optional DOM/CSS properties (supporting `FakeElement` in `tests/dialog-classifier-tests.mjs` where `isConnected === undefined`, `el.style === undefined`, and `getComputedStyle` omits `width/height/clip/clipPath/left/top`):
- Use `el.isConnected === false` (NEVER `!el.isConnected`!).
- **Helper `isExplicitlyHiddenOrOffscreen(el, styleCache)`:**
  - Reject if `!el || el.isConnected === false`.
  - Walk ancestors (`for (let cur = el; cur; cur = cur.parentElement)`): reject if `cur.hasAttribute?.('hidden')`, `cur.hasAttribute?.('inert')`, `cur.getAttribute?.('aria-hidden') === 'true'`, `cur.getAttribute?.('data-state') === 'closed'`, `cur.getAttribute?.('data-open') === 'false'`, or computed style has `display === 'none'`, `visibility === 'hidden' | 'collapse'`, `opacity === '0'`.
  - Check element's own computed style (`style = readStyle(el, styleCache)`) and inline style (`inlineStyle = el.style`):
    - Reject if `style.pointerEvents === 'none'`.
    - Reject full-collapse clipping: `String(style.clip || '').replace(/\s+/g, '') === 'rect(0px,0px,0px,0px)'` OR `/^inset\(\s*(?:100%|50%(?:\s+50%){0,3})\s*\)/i.test(String(style.clipPath || '').trim())` (note: do NOT reject `inset(50% 0px 0px 0px)`!).
    - Reject offscreen fixed/absolute positioning: when `style.position === 'fixed' || style.position === 'absolute'`, if `left` or `top` (from computed or inline style) ends in `'px'` and `parseFloat(v) < -500`.
    - Reject **explicit inline** zero/tiny sizing (safe even when `visibilityState === 'hidden'`!): if `inlineStyle` explicitly sets `width`/`height`/`maxWidth`/`maxHeight` in `'px'` with `parseFloat(v) <= 2` (and `style.display !== 'contents'`).
    - **CRITICAL HIDDEN-TAB SAFETY RULE (Goldfish-1 #2):** When `document.visibilityState === 'hidden'`, DO NOT reject based on layout-resolved `getComputedStyle(el).width === '0px'` or `getBoundingClientRect() === 0x0`, because minimized/backgrounded Windows tabs collapse layout metrics to `0px` even on real modals!
- **Helper `isVisibleBlockingCaptchaWidget(el, styleCache)` & `findVisibleBlockingCaptchaWidget(doc, styleCache)`:**
  - **Query budget fast-exit (Goldfish-2 #10):** `if (!doc?.querySelector?.(captchaWidgetSelector)) return null;` BEFORE calling `doc.querySelectorAll(captchaWidgetSelector)` — zero extra `querySelectorAll` calls on clean pages (`tests/auto-allow-optin-tests.mjs:2973` `queryCalls <= 7` & `tests/editor-commit-tests.mjs:165-170` selector whitelist)!
  - For each matched element `el`:
    - Reject if `isExplicitlyHiddenOrOffscreen(el, styleCache)` is true.
    - Reject `.grecaptcha-badge` (`el.matches?.('.grecaptcha-badge')` or `el.closest?.('.grecaptcha-badge')`) or `el.getAttribute?.('data-size') === 'invisible'`.
    - Distinguish **`<iframe>` widgets** vs **container `<div>` placeholders (`.cf-turnstile`, `.g-recaptcha`)** (Goldfish-2 #4):
      - **If `el.tagName?.toUpperCase() === 'IFRAME'`:**
        - Check `src = String(el.getAttribute?.('src') || '')`: reject if `/[?&]size=invisible\b/i.test(src)` AND NOT `/bframe/i.test(src)` (do NOT reject `badge=inline` on visible `/anchor` checkboxes!).
        - Reject HTML attribute `width` or `height` if explicitly numeric and `<= 2` (e.g. `<iframe width="0" height="0">`).
        - When `document.visibilityState !== 'hidden'`:
          - Check `style = readStyle(el, styleCache)`: if `width`/`height` ends in `'px'` and `parseFloat <= 2`, reject.
          - If `typeof el.getBoundingClientRect === 'function'`: require `rect.width >= 16 && rect.height >= 16` and NOT horizontally offscreen (`rect.right > 0`). (Do NOT require `rect.bottom > 0` so in-flow CAPTCHAs scrolled above the viewport on long threads still block!)
      - **If container element (e.g., `<div class="cf-turnstile">`, `<div class="g-recaptcha">`):**
        - If it contains a child `iframe` (`const childFrame = el.querySelector?.('iframe')`): delegate visibility check to `childFrame` (if hidden/0x0/invisible iframe inside container, reject; if visible iframe, accept!).
        - If it has NO child `iframe` (e.g., an empty `<div class="cf-turnstile"></div>` placeholder as in `tests/auto-allow-optin-tests.mjs:2559`): accept as long as `isExplicitlyHiddenOrOffscreen(el, styleCache)` is false (do NOT require `rect.height >= 16`!).
- **Helper `isVisibleInteractiveChallengeInput(el, styleCache)`** (for `input[type="password"], input[autocomplete="one-time-code"]`):
  - Reject if `!el || el.isConnected === false || el.disabled || el.readOnly || el.closest?.(sidebarSelector)`.
  - Reject if `isExplicitlyHiddenOrOffscreen(el, styleCache)`.
  - When `document.visibilityState !== 'hidden'` and `typeof el.getBoundingClientRect === 'function'`: reject if `rect.width <= 2 || rect.height <= 2 || rect.right <= 0`.
  - Provide `findVisibleInteractiveChallengeInput(root, styleCache)` with fast-exit `if (!root?.querySelector?.(challengeInputSelector)) return null;` before `querySelectorAll`.
- Replace EVERY bare `document.querySelector(captchaWidgetSelector)` and raw password/OTP `querySelector` in `adapter.js` (`1036, 1038, 1229, 1733, 3036, 3037, 3393, 3394`) and `content.js` (`574, 741, 1332`) with `findVisibleBlockingCaptchaWidget` / `findVisibleInteractiveChallengeInput`.

#### 2.1.2 Separating Live Interactive Challenges from Assistant Conversation Prose (`adapter.js`)
**Complete Call-Site Reconciliation (Goldfish-1 #1):**
1. **`detectCaptchaOr2FABlock(scope)` (strictly live-only across ALL 9 call sites: `1248, 1323, 1426, 1821, 2116, 2174, 3265, 3278` + `hasLiveHandbackChallenge:1036`):**
   - Returns `true` ONLY for genuine live interactive challenges on the page:
     1. `Boolean(findVisibleBlockingCaptchaWidget(document, styleCache))`
     2. `Boolean(findVisibleInteractiveChallengeInput(document, styleCache))` (outside `sidebarSelector`)
     3. Visible blocking modal dialog (`overlaySelector`, outside `sidebarSelector` and `excludedDialogTurnAncestorSelector`, passing `visible(dlg) && !isExplicitlyHiddenOrOffscreen(dlg)`) whose non-code text (`extractNonCodeText(dlg)`) matches `captchaOr2FAPattern` or `humanOnlyPasswordOr2FAPattern`.
   - **Never** scans `lastMessageNode('assistant').textContent` globally! Thus at `adapter.js:2174` (and `1248, 1323, 1426, 1821, 2116, 3265, 3278`) a live healthy composer can NEVER be permanently self-locked by assistant prose or code mentioning `"captcha"`, `"password"`, `"2FA"`, `"验证码"`, or `"输入密码"`.
2. **Helper `extractNonCodeText(root, maxChars = 65536)`:**
   - Walks DOM text nodes skipping any descendant inside `pre, code, kbd, samp, blockquote, script, style` (no full-tree clone needed — fast `TreeWalker` or recursive child walk with bounded total chars up to 64 KB, preserving `tests/auto-allow-optin-tests.mjs:1069-1076`'s 40 KB captcha-before-tail test!).
   - Fallback to `root.textContent` only when DOM traversal APIs are absent in minimal synthetic mocks.
3. **Helper `hasImperativeTurnCaptchaOr2FA(turnEl, scope)` (ONLY for approval/decision/takeover candidate evaluation at `adapter.js:3039-3044` and takeover prompts):**
   - Ignore turns strictly before `lastMessageNode('user', scope)`.
   - Extract non-code text via `extractNonCodeText(turnEl, 65536)`.
   - Split into lines / sentences (`text.split(/[\n\r.!?。！？;；]+/)`) — **per-sentence negation scoping (Goldfish-1 #2)**!
   - For each sentence: skip if negated/meta-descriptive (e.g. `/\b(?:no|not|without|skip(?:ped)?|fixed?|false[- ]?positive|resolved?|none)\s+(?:a\s+|any\s+)?(?:captcha|recaptcha|turnstile|2fa|two[- ]factor|password|verification\s+code|otp)\b|无需(?:输入)?(?:密码|验证码)|未遇到(?:人机验证|验证码)|已跳过(?:验证码|人机验证)|假阳性/i`), and check remaining non-negated sentences for BOTH a CAPTCHA/2FA/password term AND an imperative/blocking request cue (e.g. `please`, `enter`, `solve`, `complete`, `verify`, `type`, `required`, `confirm`, `need you to`, `请`, `输入`, `完成`, `验证`, `需要你`, `弹出`, `提示`).
   - In `evaluateCandidate(el, isDialog)` (`adapter.js:3036-3044`):
     - When `isDialog === true`: keep strict modal protection (live widget / visible password/OTP input / non-code `captchaOr2FAPattern` or `humanOnlyPasswordOr2FAPattern` → `hold-human-only` immediately!).
     - When `isDialog === false` (assistant turn via `tryBuildUnclickableRoutineFallback(scope, null)` at `3289`): require `hasLiveWidget || hasLivePasswordInput || hasImperativeTurnCaptchaOr2FA(el, scope)`! If none match (e.g. assistant wrote prose/code mentioning `captcha` or `password` with no approval request), return `null` instead of `hold-human-only`!
   - Meanwhile, all 6 human-only categories in `tests/dot-adapter-tests.mjs:2203` and `tests/approval-boundary-tests.mjs:353` (modal CAPTCHA, modal password input, modal 2FA/OTP text, modal OAuth, modal payment, modal binding consent, modal/decision other-account, inline sign-in card) remain **100% caught with 0 clicks**.

#### 2.1.3 Hidden-Tab Guard in `dialog-classifier.js`
In `dialog-classifier.js:isVisibleBlockingDialog(dialog, styleCache)`:
- Keep `dialog.isConnected === false` (NEVER `!dialog.isConnected`, preserving `FakeElement` in `tests/dialog-classifier-tests.mjs`!).
- Guard every optional CSS property (`String(style?.clip || '')`, `String(dialog.style?.width || '')`, etc.).
- Even when `document.visibilityState === 'hidden'`, reject ONLY:
  1. Explicitly hidden ancestors or `display: none` / `visibility: hidden | collapse` / `opacity: 0` / `pointer-events: none` / `aria-hidden="true"` / `inert` / `hidden` / `data-state="closed"`;
  2. Full-collapse `clip: rect(0px, 0px, 0px, 0px)` or `clip-path: inset(100%)` / `inset(50%)` (not `inset(50% 0 0 0)`), offscreen fixed/absolute `left/top < -500px`, or explicit **inline** `0px` (`<=2px`) width/height;
  3. Completely empty phantom portals: zero non-whitespace text AND zero interactive controls (`button, a[href], input, select, textarea, [role="button"], [role="radio"], [role="option"], iframe`) AND zero media placeholders (`svg, canvas, img[alt]` — preserving `tests/dialog-classifier-tests.mjs` TC-12!).

---

### 2.2 Background-Safe Fast Delivery & `chunk-mismatch` Elimination (`adapter.js`, `background.js`)

#### 2.2.1 Zero-Throttle Macrotask Yield in Hidden Tabs (`yieldFrame`) & `waitRun` Allowlist
- **Source-slice constraint (Goldfish-2 #9):** `tests/chunk-window-tests.mjs:122-129` slices `const yieldFrame =`..`// In background tabs` into an isolated VM without `MessageChannel` or outer helper functions!
- Therefore define the `MessageChannel` macrotask helper **inside** `yieldFrame` (with `typeof MessageChannel === 'function'` guard + `port1.onmessageerror` cleanup + `Promise.resolve()` fallback), and preserve the exact `// In background tabs` anchor comment:
  ```js
  const yieldFrame = (forceMacrotask = false) => {
    if (document.visibilityState !== 'visible' || typeof requestAnimationFrame !== 'function') {
      if (!forceMacrotask) return Promise.resolve();
      if (typeof MessageChannel === 'function') {
        return new Promise(resolve => {
          try {
            const ch = new MessageChannel();
            const done = () => {
              try { ch.port1.close(); } catch {}
              try { ch.port2.close(); } catch {}
              resolve();
            };
            ch.port1.onmessage = done;
            ch.port1.onmessageerror = done;
            ch.port2.postMessage(0);
          } catch {
            resolve();
          }
        });
      }
      return Promise.resolve();
    }
    return new Promise(resolve => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (typeof document.removeEventListener === 'function') {
          document.removeEventListener('visibilitychange', onVisibility);
        }
        resolve();
      };
      const onVisibility = () => {
        if (document.visibilityState !== 'visible') finish();
      };
      const timer = setTimeout(finish, 32);
      if (typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', onVisibility, { once: true });
      }
      requestAnimationFrame(finish);
    });
  };
  // In background tabs ...
  ```
- **Latent `waitRun` bug fix (`background.js:2556`):** Add BOTH `30` (`adapter.js:3502` radio+confirm card wait) and `120` (`adapter.js:4834` Gemini auto-send settle wait) to `waitRun`'s allowlist: `[30, 50, 60, 120, 150, 180, 1_000, 10_000]`. Keep `30` scoped to the radio+confirm card path (preserving `tests/release-adapter-tests.mjs:215`).

#### 2.2.2 Adaptive `pre-html` Chunk Sizing (4–6 Chunks Instead of 22–65 Chunks)
- **Source-slice constraint (Goldfish-2 #9):** `tests/chunk-window-tests.mjs:37-41` slices `let prevSlowRate = 0;`..`const readChunkDraft` and `const isolatedStall =`..`if (offset < logicalValue.length)` with `usedBatch = false` and `batchUnavailable` undefined!
- Preserve ALL 9 slice anchors in `adapter.js` untouched:
  - Keep initial `chunkSize = 1000` (chunk 0 probe stays 1 KB, preserving `batchedChunks > 1` / `textChunks > 1`).
  - **Above** `const isolatedStall =` (`adapter.js:4189`): when `usedBatch === true && !batchUnavailable && !metrics.counters.rejectedChunks && !metrics.counters.chunkRestarts` (do NOT let faithful mid-batch markdown normalizations block scale-up!):
    - If `chunkElapsed < 350 && chunkSize < 12000`, ramp `chunkSize = Math.min(12000, chunkSize * 3)` (`1000 → 3000 → 9000 → 12000`).
    - When `usedBatch === true` and `chunkElapsed >= 350`, skip the `else` text-mode 128-char backoff unless `chunkElapsed >= 2000` (in which case shrink only to floor `1000`, or `500` if `chunkElapsed >= 5000`), guarded strictly by `if (usedBatch)` so `usedBatch === false` in `chunk-window-tests.mjs` exercises the exact unchanged text-mode windowing!

#### 2.2.3 Mid-Batch Faithful Markdown Normalization Tolerance (Reconciled With Goldfish-1 #3 & Goldfish-2 #16)
In `adapter.js:insertChunkedPass()`:
1. Track `let rawExpectedPrepared = ''` (accumulating `rawExpectedPrepared += chunk` for each chunk) and **BEFORE** line `4187` (`actualExpected = logicalActual`) snapshot `const priorChunkCoreLen = coreNormalized(stripMarkdown(actualExpected)).length;` and `const chunkStrippedCore = coreNormalized(stripMarkdown(chunk));`!
2. Define deterministic helper `verifyFaithfulBatchCandidate(candidateText, expectedWithChunk, rawExpectedWithChunk, priorCoreLen, chunkStrippedCore)`:
   - Must have `typeof candidateText === 'string' && candidateText.trim().length > 0`.
   - Must satisfy `matchesReceipt(candidateText, expectedWithChunk) || matchesReceipt(candidateText, rawExpectedWithChunk)` (where `stripMarkdown` handles markdown links `[label](url) → label`, heading `#`, HRs `---`/`***`, emphasis, fenced ticks, and NBSPs).
   - **Anti-truncation & anti-replacement delta guard:**
     - Let `candStrippedCore = coreNormalized(stripMarkdown(candidateText))`.
     - If `chunkStrippedCore.length > 0`:
       - Require `candStrippedCore.length - priorCoreLen >= Math.floor(chunkStrippedCore.length * 0.7)` (prevents dropping chunks or silent truncation!).
       - Require chunk-tail presence: let `tailProbe = chunkStrippedCore.slice(-Math.min(24, chunkStrippedCore.length))`; require `candStrippedCore.slice(-Math.max(tailProbe.length * 4, 256)).includes(tailProbe)` (proves the newly inserted chunk actually landed at the end of the draft!).
     - Also require cumulative sanity: `candStrippedCore.length >= Math.floor(coreNormalized(stripMarkdown(rawExpectedWithChunk)).length * 0.7)`.
3. **At BOTH chunk-check sites (`4144` immediate post-write AND `4259` async post-settle):**
   - Chunk 0 (`isProbeChunk` when `allowProbeFallback === true`): UNCHANGED — mismatch cleanly falls back to `insertText` with `batchSkipReason: 'mismatch-fallback'`.
   - Any non-probe chunk (`!isProbeChunk`, including `offset === 0` on `isPlainPreMarkdownRoot` where `allowProbeFallback === false`!):
     - Fast path: `actual !== null && normalizeRenderedPayload(actual) === normalizeRenderedPayload(expected)` → exact match.
     - Otherwise, ONLY when `args.persistentDelivery === true && args.unlimitedReadiness === true`:
       - Let `candidateText = actual ?? textOf(editor)`.
       - If `verifyFaithfulBatchCandidate(candidateText, expected, rawExpectedPrepared, priorChunkCoreLen, chunkStrippedCore)` is TRUE:
         - Adopt `const adopted = normalizeLineEndings(candidateText)`: assign `actual = adopted` (at `4144`) or `settled = adopted` (at `4259`), update `expectedPrepared = adopted`, `actualExpected = adopted`, increment `metrics.counters.chunkDifferences++` (without pushing to `differences` array so `batchedPayload` is NOT nulled out!), and continue cleanly!
       - If FALSE (e.g., `'unexpected replacement'`, `'UNEXPECTED_POST_WRITE_CORRUPTION'`, truncation, cleared editor): **throw `chunkMismatch` immediately with 0 sends and 0 deletes!**
4. **Always retain `batchedPayload` (`adapter.js:4333`):**
   - Set `if (usedBatch) batchedPayload = actualExpected;` before returning from `insertChunkedPass()` so `payloadMatches()` (`3724-3772`) ALWAYS enforces `matchesReceipt` against `batchedPayload` and `prompt` (never falling through to `batchedPayload === null` blind acceptance!).

#### 2.2.4 Pre-Send O(Recent) Fast Paths in `adapter.js` (Cutting `0ms -> prepare/starting` from 8.4s to <150ms)
1. **`assistantState(externalScope)` (`adapter.js:603`):**
   - Count deduplicated non-sidebar, non-overlay, non-`hidden`/`inert`/`aria-hidden="true"`, non-inline-`style.display === 'none'` assistant turn nodes in O(N) pure attribute checks (**zero `getComputedStyle` / `getBoundingClientRect` calls on historical turns!**).
   - Find `last` by walking backwards from the end calling `visible()` ONLY until the first visible trailing assistant turn is found (O(1) layout checks!).
2. **Two-ended O(1) scans (`findBrowserHandback:1202` and `checkAndHandleGenerationRecovery:1434` — Goldfish-1 #7):**
   - Note: `findDotSignInCard` (`1171-1174`) already has a backwards break — leave intact!
   - For `findBrowserHandback` (`1202`) and `checkAndHandleGenerationRecovery` (`1434`, preserving `tests/page-invocation-tests.mjs:12-14` anchors `if (errorRetryBtn) {`..`const pausedResult =`!):
     - Phase A (forward from index `0`): check header/top-banner buttons and `break` as soon as `!isNodeStrictlyBefore(el, firstTurn)` (never misses top-banner handback/error buttons!).
     - Phase B (backward from `length - 1`): check trailing buttons and `break` as soon as `lastUserTurn && isNodeStrictlyBefore(el, lastUserTurn)` (skips 100% of 200 historical turn buttons!).
3. **`rememberVisibleHistory(externalScope)` (`adapter.js:3575`):**
   - Walk `userSelector` nodes backwards from the end, deduplicating by `resolveMessageTarget` and stopping once `seen.size >= 24` (24 deduplicated turns, Goldfish-1 #13).

---

### 2.3 Sleeping / Frozen / Discarded Tab Resilience & Zero-Dropout Rebind (`background.js`, `content.js`, `delivery-diagnostics.js`, `activity-export.js`)

#### 2.3.1 Preventive Keep-Warm Web Lock Without Leaks or Test Breakage (`content.js` + `background.js`)
- **`content.js` (Goldfish-1 #11 & Goldfish-2 #10):**
  - Handle `AC_KEEP_WARM` and `AC_WAKE_PING` inside the **existing** `onRuntimeMessage` listener (keeping `onMessageListeners.length === 1`!) and release inside the **existing** `teardown()` (`windowListeners.get('pagehide')?.length === 1`!).
  - Track `keepWarmDesired = false`, `keepWarmGen = 0`, `keepWarmRelease = null`, `keepWarmPending = false`, and per-document `keepWarmLockName = 'agent-continue-keepwarm-' + (chrome.runtime?.id || 'ac') + '-' + Math.random().toString(36).slice(2, 10)`.
  - On `AC_KEEP_WARM { active: true }` (or `AC_WAKE_PING { keepWarm: true }`):
    - Set `keepWarmDesired = true`; if `!keepWarmRelease && !keepWarmPending` and `typeof navigator !== 'undefined' && typeof navigator?.locks?.request === 'function'`:
      - Capture `const gen = ++keepWarmGen; keepWarmPending = true;`.
      - Call `navigator.locks.request(keepWarmLockName, { mode: 'exclusive' }, () => new Promise(resolve => { keepWarmPending = false; if (!keepWarmDesired || tornDown || gen !== keepWarmGen) { resolve(); return; } keepWarmRelease = () => { keepWarmRelease = null; resolve(); }; })).catch(() => { keepWarmPending = false; });`.
    - Reply `{ ok: true, keepWarm: keepWarmDesired, hasLocks: typeof navigator?.locks?.request === 'function' }`.
  - On `AC_KEEP_WARM { active: false }` or `teardown()`:
    - Set `keepWarmDesired = false; keepWarmGen++;` and if `keepWarmRelease`, call `keepWarmRelease()`.
  - On `AC_WAKE_PING`: also reply `{ ok: true, awake: true, visibilityState: document.visibilityState, keepWarm: keepWarmDesired }` immediately.
- **`background.js` (Goldfish-1 #4, #10 & Goldfish-2 #1):**
  - Maintain `const activeKeepWarmTabs = new Set();` and `const autoDiscardProtectAt = new Map();` (10s cooldown per `tabId`).
  - `syncTabKeepWarm(tabId, active)` is **always fire-and-forget** (NEVER `await`ed inside `transact()` / `pauseLocked`!):
    - If `active === true`: send `chrome.tabs.sendMessage(tabId, { type: 'AC_KEEP_WARM', active: true })`; ONLY when the response explicitly has `resp?.ok === true && resp?.keepWarm === true`, add `tabId` to `activeKeepWarmTabs`!
    - If `active === false`: ONLY send `chrome.tabs.sendMessage(tabId, { type: 'AC_KEEP_WARM', active: false })` if `activeKeepWarmTabs.delete(tabId)` returned `true`! (Zero extra `sendMessage` calls in legacy `PAUSE` test harnesses whose mocks return `{ revoked: true }`, preserving all 9 `CANCEL_RUN` tests!)
  - In `chrome.tabs.onUpdated`:
    - Expand trigger filter at `background.js:4951` to handle `changeInfo.autoDiscardable === true`, `changeInfo.discarded === false`, `changeInfo.frozen === false` WITHOUT dropping updates when `tab?.url` is undefined (`4953` must not early-return before checking `autoDiscardable`/`frozen`/`discarded`!).
    - When `changeInfo.autoDiscardable === true`: inside `transact()`, ONLY re-apply `protectFromDiscard` if `job.enabled && job.tabId === tabId && job.preventDiscard !== false && pendingStopIntents === 0`, live `chrome.tabs.get(tabId)` still matches `normalizeUrl(liveTab.url) === job.url`, and `Date.now() - (autoDiscardProtectAt.get(tabId) || 0) >= 10_000` (prevents fighting `restoreDiscard(job)` or looping!).

#### 2.3.2 Non-Destructive Frozen Tab Wake, `'tab-frozen'` Allowlists & Race-Free Discarded Tab Wake (`background.js`, `delivery-diagnostics.js`, `activity-export.js`)
- **Add `'tab-frozen'` to ALL 4 allowlists (Goldfish-1 #5 & Goldfish-2 #13):**
  - `background.js:898` (`logEvent` `codes`)
  - `background.js:3298` (`TRACE_BUSY_REASONS`)
  - `delivery-diagnostics.js:32-41` (`REASONS` — do NOT add trace `counterNames` so `delivery-diagnostics-tests.mjs:48, 244` exact counter count stays green!)
  - `activity-export.js:15-29` (`DIAGNOSTICS`)
  - Also emit `diagnosticCode: 'tab-frozen'` at `background.js:1853-1856` (`executePage` frozen branch).
- **Frozen non-discarded tab (`background.js:3318-3330` — Goldfish-1 #5 & Goldfish-2 #2, #15):**
  1. Re-apply `const protection = await protectFromDiscard(resolved.tab, snapshot.preventDiscard)` and sync `Object.assign(snapshot, protection)` (NEVER setting `active: true`!).
  2. Attempt a non-destructive wake ping: `const wakeResp = await raceWithTimeout(chrome.tabs.sendMessage(resolved.tab.id, { type: 'AC_WAKE_PING', keepWarm: snapshot.preventDiscard !== false }).catch(() => null), 800, null)`.
  3. ONLY if `wakeResp?.ok === true`: re-read `const refreshedTab = await chrome.tabs.get(resolved.tab.id).catch(() => resolved.tab)`.
  4. **If `wakeResp?.ok === true && refreshedTab && !refreshedTab.frozen && !refreshedTab.discarded && normalizeUrl(refreshedTab.url) === snapshot.url`:**
     - **Post-await cancellation fence:** re-check `if (!(await runStillCurrent(snapshot)) || !deliveryIntentCurrent(delivery) || hasDeliveryEvidence(delivery)) return ...` BEFORE proceeding to `buildStep(refreshedTab, snapshot)`!
  5. **Otherwise (still frozen or mock returned `{ revoked: true }`):** DO NOT reload (`reloads === 0`) and DO NOT steal focus (`!('active' in update)`). Return `{ status: 'busy', diagnosticCode: 'tab-frozen', message: t('目标标签已冻结或休眠，请设置网站始终保持活动。') }`, keeping standard `RETRY_MS` (`60_000 ms`, preserving `tests/background-state-tests.mjs:1058`), while `onUpdated` `frozen === false` provides instant thaw wakeup!
- **Discarded tab race-free fast wake (`background.js:1846, 3311-3317, 3259, 4951-5067` — Goldfish-1 #6):**
  1. Track `pendingDiscardWakeTabIds = new Map()` (`tabId -> { at, jobId, version, completed }`). Clear entries on `onRemoved`, `pauseLocked`, `CLEAR_DATA`, and TTL (`120_000 ms`).
  2. Record `pendingDiscardWakeTabIds.set(tabId, { at: Date.now(), jobId: snapshot.id, version: snapshot.version, completed: false })` **BEFORE** `await chrome.tabs.reload(tabId)` (at BOTH `3313` and `1846`).
  3. When `chrome.tabs.onUpdated` observes `changeInfo.status === 'complete'` for a tab in `pendingDiscardWakeTabIds`:
     - Inside `transact()`: verify `job.enabled && job.tabId === tabId && job.id === pending.jobId && intentVersion === pending.version` and `normalizeUrl(liveTab.url) === job.url`.
     - Re-apply `protectFromDiscard` + `syncTabKeepWarm(tabId, true)`.
     - If `job.phase === 'sending'`: set `pending.completed = true` so `finishRoundLocked` (`3259`) sets `nextAt = now + 1500`, calls `syncAlarm(updated)`, and schedules `runRound(false, updated.id, version)` in `1500 ms`!
     - If `job.phase === 'idle'`: delete entry, set `nextAt = Math.min(job.nextAt, now + 1500)`, persist + `syncAlarm(updated)`, and schedule `runRound(false, updated.id, version)` in `1500 ms`!

#### 2.3.3 Zero-Dropout Rebind (`background.js:4632–4670` & `4951–5067` — Goldfish-1 #10 & Goldfish-2 #14)
- Invoke `rebindOrphanedJobIfUnique(version, tabId, { allowSpa: Boolean(changeInfo.url) })` on:
  - `changeInfo.status === 'complete'` (existing),
  - `Boolean(changeInfo.url)` when `job.tabId === null && normalizeUrl(changeInfo.url) === job.url` (fixes SPA `pushState` return!),
  - `changeInfo.discarded === false || changeInfo.frozen === false` when `job.tabId === null`.
- Inside `rebindOrphanedJobIfUnique`:
  - Relax status check from `candidate.status === 'complete'` to `candidate.status !== 'loading'` (keeping `!candidate.discarded && !candidate.frozen`), supporting both SPA URL updates and synthetic test tabs where `status` is `undefined`.
  - **Future schedule invariant (`tests/background-v2-tests.mjs:5729`):** NEVER accelerate `job.nextAt` on rebind when `job.nextAt > Date.now()`; only trigger immediate `runRound` if `job.nextAt <= Date.now()`.
  - If `sameUrlTabs.length === 1 && candidate.discarded === true`: trigger a rate-limited (1 per 60s per `tabId`, bounded `orphanWakeAttempts` Map) `chrome.tabs.reload(candidate.id)` so the discarded tab loads and completes rebind via `status === 'complete'`.
  - If `sameUrlTabs.length === 1 && candidate.frozen === true && !candidate.discarded`: send ONLY a rate-limited `AC_WAKE_PING` (do **NOT** call `protectFromDiscard` before `probe()` verifies `targetIdentity` and binds `job.tabId`!).
  - If SPA `changeInfo.url` immediate `rebindOrphanedJobIfUnique` returns `false` (React hasn't mounted the composer yet), schedule ONE bounded `1500 ms` retry guarded by `intentVersion === version && job.enabled && job.tabId === null`.

---

### 2.4 Content Script Performance & Memory Hygiene (`content.js`, `editor-commit.js`)

1. **Zero forced layout reflows in `content.js` (Goldfish-1 #8):**
   - Line `1167` (`getAssistantSnapshot`): replace `body.innerText ?? body.textContent` with `getNodeText(body, scanCache)` (`textContent`).
   - Line `1123` (`observeIdleTakeoverPrompt`): use `rawTc` directly whenever `!closedSignInCardPattern.test(rawTc)` (0 reflows on 99.9% of scans!), and ONLY fall back to `body.innerText` when `closedSignInCardPattern.test(rawTc)` actually matches (preserving `stripClosedSignInLines`!).
2. **Zero wasted MutationObserver work (`content.js:1709-1748` — Goldfish-1 #8 & Goldfish-2 #5):**
   - At the very top of the `MutationObserver` callback:
     ```js
     if (tornDown) return;
     if (scanInFlight) { scanRescheduleQueued = true; return; }
     if (idleScanPending) return;
     if (scanTimer !== null) {
       const nowMs = Date.now();
       const nextPossibleAt = nowMs + Math.max(500, lastScanAt + getMinScanGapMs() - nowMs);
       if (nextPossibleAt + 25 >= scanTimerTargetAt) return;
     }
     ```
   - Make `getMinScanGapMs()` visibility-aware using strictly `document.visibilityState === 'hidden'` (NOT `!== 'visible'`, preserving VM mocks where `visibilityState === undefined`!):
     - When `document.visibilityState === 'hidden'`: base gap `15_000 ms` (max `30_000 ms`) unless `bypassMinGap === true`.
     - Otherwise: existing `2_000 ms` (scaling up to `10_000 ms` if `lastScanDurationMs > 50`).
   - **DO NOT bypass `isExemptNode()` on `records.length > 64`** (Goldfish-2 #5: preserves `tests/content-mutation-cost-tests.mjs:33-40` where 10,000 mutations target exempt `editor` and `ignoredTargets` Set already deduplicates in O(1)!).
3. **Two-ended O(1) control scan in `findDotSignInCardToken` (`content.js:991` — Goldfish-1 #7):**
   - Hoist `isStrictlyBefore(a, b)` to module scope in `content.js`.
   - Phase A (forward from `0`, `break` when `firstTurn && !isStrictlyBefore(btn, firstTurn)` — checks header/top-banner handback buttons).
   - Phase B (backward from `length - 1`, `break` when `lastUserTurn && isStrictlyBefore(btn, lastUserTurn)` — skips 100% of historical turn buttons).
4. **Release `editor-commit.js` DOM references on `window` `pagehide` + bounded TTL (Goldfish-1 #13 & Goldfish-2 #7):**
   - Attach `pagehide` listener on **`window`** (NEVER `document`, preserving `tests/editor-commit-tests.mjs` `document.listenerCount() === 0`!), guarded by `typeof window !== 'undefined' && typeof window.addEventListener === 'function'` and idempotent via `Symbol.for('agentContinue.editorCommitPagehideInstalled')`.
   - Also schedule a single bounded cleanup timer (`deadline - Date.now() + 1000`, cleared on dispatch/cancel/re-prepare and `.unref?.()` if Node) that calls `releaseReceiptRefs(state)` and removes orphaned capture listeners if a prepared send is abandoned on a long-lived tab.

---

### 2.5 Storage Write Coalescing & False `degraded` Elimination (`background.js`)

1. **Decoupled `logs` vs `incidentLogs/activityStats` queues + per-entry failure accounting (Goldfish-1 #9 & Goldfish-2 #6, #9):**
   - Keep existing `logEvent` intact and standalone (`async function logEvent(`..`\nasync function updateBadge(`) so `tests/background-state-tests.mjs:13-26`'s VM source slice stays 100% intact!
   - Add `logEventBatch(entries, epoch, expectedClearBarrier)` using exact `chrome.storage.local.get('logs')` and `chrome.storage.local.set({ logs: [...logs, ...normalizedEntries].slice(-200) })` shapes (preserving `tests/background-v2-tests.mjs:5116, 5131, 5265`!).
   - If `logEventBatch` fails, invoke `diagnosticFailure(entry.diagnosticEpoch)` **once per entry in the batch** (preserving `tests/background-v2-tests.mjs:5277, 5314, 5354` exact `writeFailures === 32 / 3` counts!).
   - Resolve every `entry.resolve()` IMMEDIATELY after `logEventBatch` settles!
   - Move `persistIncidentLogAndStats` into its own serial coalescing queue (`incidentStatsEvents` + `drainIncidentStats`, fenced by `activityEpoch` / `activityClearBarrier` and awaited by `clearActivityLog` via `incidentStatsStorageWrite`) so slow `incidentLogs` writes NEVER hold `activityDraining = true` or stall back-to-back `recordActivityEvent` calls!
2. **`newDeliveryTrace()` (`background.js:704`) & `initialize()` incident prune (`background.js:3743–3781` — Goldfish-1 #9 & Goldfish-2 #12):**
   - Increase `newDeliveryTrace` read timeout from `250 ms` → `1000 ms`.
   - In `initialize()`, keep `await raceWithTimeout(..., 1000)` and assign `diagnosticStorageWrite = initWrite` BEFORE awaiting (preserving `tests/background-state-tests.mjs:1702, 1755` `CLEAR_LOGS` fencing and serializing cleanly with `diagnosticQueue`!).
   - Keep `persistDeliveryTrace`'s `2000 ms` `healthTimer` (`624`) and `recordActivityEvent`'s `250 ms` caller wait (`1053`) untouched!

---

### 2.6 Rejected Alternatives (and Why)

| Alternative Considered | Why Rejected |
|---|---|
| Force `chrome.tabs.update(tabId, { active: true })` to thaw frozen tabs | Prohibited by `tests/background-v2-tests.mjs:5813` (`!('active' in update)`) and disrupts user focus. Replaced with preventive Web Lock keep-warm (`AC_KEEP_WARM`), `autoDiscardable: false` re-assertion, and non-destructive `AC_WAKE_PING`. |
| Auto-reload non-discarded `tab.frozen` tabs or shorten frozen retry to 30s | Prohibited by `tests/background-v2-tests.mjs:5810, 6177` (`reloads === 0`) and `tests/background-state-tests.mjs:1058` (`nextAt > now + 59_000`). Reload stays strictly for `tab.discarded === true`; `onUpdated` `frozen === false` handles instant thaw wakeup. |
| Reject `getComputedStyle(el).width <= 2px` when `visibilityState === 'hidden'` | Unsafe: minimized/backgrounded Windows tabs collapse CSSOM used layout `width` to `'0px'` even on real blocking CAPTCHA/OAuth/2FA modals. Hidden-tab guard checks only explicit inline sizing, HTML attrs, full-collapse `clip`/`clip-path`, and offscreen `fixed/absolute`. |
| Bypass `isExemptNode()` when `records.length > 64` | Breaks `tests/content-mutation-cost-tests.mjs:33-40` (10,000 exempt editor mutations); `ignoredTargets` Set already deduplicates in O(1). |
| Merge `storage.local.get('logs')` with `incidentLogs`/`activityStats` | Breaks `key === 'logs'` test mocks (`tests/background-v2-tests.mjs:5131, 5265`). Decoupling `incidentStatsEvents` into a separate coalesced queue + batching `logs` keeps exact call shapes while eliminating stalls. |

---

## Part 3: File-Level Implementation Blueprint & Parallel Swarm Ownership

### 3.1 Disjoint Worker Partitioning (Zero Shared-File Contention)

| Worker | Exclusive File Ownership | Responsibilities |
|---|---|---|
| `w522-adapter-guard` | `adapter.js`, `dialog-classifier.js`, `editor-commit.js` | (1) Reconciled `isExplicitlyHiddenOrOffscreen` + `findVisibleBlockingCaptchaWidget` (iframe vs container div) + `findVisibleInteractiveChallengeInput` + live-only `detectCaptchaOr2FABlock` across all 9 call sites + `extractNonCodeText` (64 KB) + per-sentence `hasImperativeTurnCaptchaOr2FA` for `evaluateCandidate(el, false)` (RC-1); (2) In-function `MessageChannel` `yieldFrame` preserving `// In background tabs` slice anchor + `visibilitychange` fallback + adaptive `pre-html` `chunkSize` (1000→3000→9000→12000, swap floor 1000 under `if (usedBatch)`, preserving all 9 `chunk-window-tests.mjs` anchors) + reconciled `verifyFaithfulBatchCandidate` (pre-mutation `priorChunkCoreLen`, delta+tail check, `actual`/`settled` adoption without nulling `batchedPayload`) (RC-2 & RC-3); (3) O(recent) `assistantState` (skipping inline `style.display === 'none'`), trailing-24-dedup `rememberVisibleHistory`, two-ended O(1) `findBrowserHandback` & `checkAndHandleGenerationRecovery` preserving `page-invocation-tests.mjs` anchors (RC-2c); (4) `dialog-classifier.js` `isConnected === false` + hidden-tab explicit-hide/empty guard preserving `svg/canvas/img[alt]` (RC-7b); (5) `editor-commit.js` guarded `window` `pagehide` + bounded TTL cleanup (RC-6d). |
| `w522-lifecycle-bg` | `background.js`, `delivery-diagnostics.js`, `activity-export.js` | (1) Add `30` & `120` to `waitRun` allowlist (`2556`); (2) Add `'tab-frozen'` to all 4 allowlists (`background.js:898`, `3298`, `delivery-diagnostics.js:32-41`, `activity-export.js:15-29`) and `executePage:1853-1856`; (3) Fire-and-forget `syncTabKeepWarm` with `activeKeepWarmTabs` ACK gating + `onUpdated` `autoDiscardable === true` re-assertion inside `transact()` with `pendingStopIntents === 0`, live URL check, and 10s cooldown (RC-4a/b); (4) Non-destructive `AC_WAKE_PING` (800ms race, requires `resp?.ok && !refreshedTab.frozen` + post-await cancellation fence, keeps `RETRY_MS` 60s if still frozen) + race-free `pendingDiscardWakeTabIds` (`completed` flag coordinated with `finishRoundLocked` at both `3313` & `1846`) (RC-4c/d); (5) SPA `changeInfo.url` / `discarded === false` / `frozen === false` rebind (`status !== 'loading'`, preserves future schedule, bounded 1500ms SPA hydration retry, rate-limited reload for discarded orphan, ping-only for frozen orphan) (RC-5); (6) Standalone `logEvent` preserved + `logEventBatch` (`.slice(-200)`, per-entry `diagnosticFailure`) + decoupled `incidentStatsEvents` queue + `1000 ms` timeout on `newDeliveryTrace` & `initialize` prune (keeping `diagnosticStorageWrite` fence) (RC-7a). |
| `w522-content-perf` | `content.js` | (1) `AC_KEEP_WARM` (exclusive per-doc Web Lock with `keepWarmDesired`/`keepWarmGen` race guard + release inside existing `teardown()`) and `AC_WAKE_PING` inside existing `onRuntimeMessage`; (2) `findVisibleBlockingCaptchaWidget` (with `querySelector` fast-exit) + `findVisibleInteractiveChallengeInput` replacing bare queries at `574, 741, 1332`; (3) Remove `body.innerText` reflow in `getAssistantSnapshot` (`1167`), and make `1123` conditional on `closedSignInCardPattern.test(rawTc)`; (4) Fast-exit `MutationObserver` (`scanInFlight -> scanRescheduleQueued = true; return;`, `idleScanPending -> return;`, `document.visibilityState === 'hidden'` 15s min-gap, NO `records.length > 64` bypass!); (5) Hoist `isStrictlyBefore` + two-ended O(1) scan in `findDotSignInCardToken` (`991`) checking header banners + post-`lastUserTurn` only. |
| `w522-tests-suite` | `tests/v522-resilience-perf-tests.mjs` (new comprehensive regression suite) | Runs after core workers pass: reproduces ALL 7 v5.21.0 failure modes + edge cases caught by Goldfish review + 200-turn hidden-tab latency & scan benchmark. |

### 3.2 Complete Version Parity Touchpoints (`v5.21.0` -> `v5.22.0`, Coordinator Final Pass)
- Parity-checked files (`scripts/check_version_parity.py`): `manifest.json`, `package.json`, `package-lock.json`, `bridge/streamable-http-server.mjs`, `bridge/upstream-mcp-federation.mjs`, `bridge/release-manager.mjs`, `bridge/Install-WindowsBridge.ps1`, `bridge/windows-bridge-cli.mjs`, `bridge/one-click-engine.mjs`, `native/desktop-commander/windows-full-mcp.mjs`, `connect.html`, `connect.js`, `popup.html`, `CHANGELOG.md`, `README.md`, `README.zh-CN.md`, `LOAD-UNPACKED.md`, `VALIDATION.md`, `docs/STORE-LISTING.en.md`, `docs/assets/hero-*.svg`, `docs/figures/*.drawio` + `.svg`, `scripts/build-public-site.py`.
- Test files hardcoding version constant (Goldfish-2 #8): `bridge/bridge.test.mjs`, `bridge/extension-pairing.test.mjs`, `bridge/upstream-mcp-federation.test.mjs`, `native/desktop-commander/windows-full-mcp.test.mjs`, `tests/chrome-host-permission-origin-tests.mjs`, `tests/test_public_site.py`.
- Run `npm run prepack` (`prepare-npm-payload.mjs`) and verify `python scripts/check_version_parity.py` returns `VERSION PARITY PASS: v5.22.0`.

---

## Part 4: Acceptance Criteria & Verification Plan

| Criterion | Exact Automated Test / Check | Pass Condition |
|---|---|---|
| **AC-1 (False-positive CAPTCHA fixed, real CAPTCHA preserved)** | `tests/v522-resilience-perf-tests.mjs` + `tests/dot-adapter-tests.mjs` + `tests/approval-boundary-tests.mjs` + `tests/auto-allow-optin-tests.mjs` | (a) Hidden / `0x0` / `opacity:0` / offscreen / `size=invisible` Turnstile/reCAPTCHA iframe + live composer → **sends cleanly**; (b) Last assistant turn prose/code mentioning `"captcha"`, `"password"`, `"2FA"`, `"验证码"`, `"输入密码"` + live composer → **sends cleanly** (all 9 call sites + `tryBuildUnclickableRoutineFallback`); (c) Visible `>=16x16` Turnstile/reCAPTCHA iframe, empty visible `.cf-turnstile` div, visible password/OTP input, or visible CAPTCHA/2FA modal (including hidden-tab non-explicitly-hidden modals and scrolled-above-fold CAPTCHAs) → **STILL holds (`hold-human-only` / `captcha-required`, 0 clicks)**. |
| **AC-2 (No 28–40min hidden-tab timer stall & fast 28.5 KB pre-html)** | `tests/v522-resilience-perf-tests.mjs` + `tests/dot-adapter-tests.mjs` + `tests/chunk-window-tests.mjs` | (a) Mock `document.visibilityState === 'hidden'` + clamped `setTimeout` (simulated 60s throttle) sending 28.5 KB prompt completes in **< 2s** (`yieldFrame` uses `MessageChannel`, 0 in-page timer stalls) in **<= 8 chunks**; (b) `waitRun` accepts `delayMs: 30` and `120`. |
| **AC-3 (No 53×/101× `chunk-mismatch` on WYSIWYG markdown, corruption/truncation still rejected)** | `tests/v522-resilience-perf-tests.mjs` + `tests/dot-adapter-tests.mjs` | (a) 28.5 KB prompt containing markdown links, `----` HRs, headings, and NBSPs normalized synchronously OR asynchronously mid-batch by Dot composer sends in **1 attempt (`status: 'sent'`)** with `batchedPayload` intact; (b) Genuine unexpected replacement (`'unexpected replacement'`, `'UNEXPECTED_POST_WRITE_CORRUPTION'`) AND silent late-chunk truncation STILL return `chunk-mismatch` with `0` sends and `0` deletes. |
| **AC-4 (Frozen/Discarded tab wake & Web Lock keep-warm)** | `tests/v522-resilience-perf-tests.mjs` + `tests/background-v2-tests.mjs` + `tests/background-state-tests.mjs` | (a) `AC_KEEP_WARM` acquires exclusive Web Lock on bind, handles acquire-after-release race with 0 leaks, releases on pause/teardown, and never sends unrequested messages to legacy PAUSE mocks; (b) Frozen tab receives `AC_WAKE_PING` and proceeds immediately if thawed (with post-await cancel fence), or defers (`diagnosticCode: 'tab-frozen'`, `reloads === 0`, `autoDiscardable === false`, `!('active' in update)`, `nextAt > now + 59_000`) if still frozen; (c) Discarded tab reloads and auto-triggers fast post-load send upon `status === 'complete'` (even when `onUpdated` fires before `finishRoundLocked`); (d) `onUpdated` `autoDiscardable: true` re-protects inside `transact()` with cooldown without fighting `restoreDiscard`. |
| **AC-5 (Zero 6.3h `target-changed` SPA rebind dropout)** | `tests/v522-resilience-perf-tests.mjs` + `tests/background-v2-tests.mjs` | (a) Orphaned job (`tabId: null`) rebinds on SPA `changeInfo.url` matching `job.url` WITHOUT `status: 'complete'` (with 1500ms hydration retry if composer mounts late, and without accelerating future `nextAt`); (b) Orphaned job matching a discarded tab triggers rate-limited reload and rebinds on completion; frozen orphan receives `AC_WAKE_PING` only (no premature `protectFromDiscard`). |
| **AC-6 (Scan latency & long-task reduction on 200-turn Dot DOM)** | `tests/v522-resilience-perf-tests.mjs` + `tests/content-mutation-cost-tests.mjs` + `tests/page-perf-sample-tests.mjs` | (a) 200-turn synthetic Dot DOM `content.js` scan runs in **< 50ms** with **0 `innerText` calls** on assistant snapshot and top-banner handback buttons still found; (b) Hidden-tab `MutationObserver` applies 15s debounce while preserving `scanRescheduleQueued` and `isExemptNode` memoization; (c) `adapter.js` `assistantState` does not call `getComputedStyle` on old turns; (d) `editor-commit.js` releases refs on `window` `pagehide` & TTL with 0 `document` listeners. |
| **AC-7 (No false `diagnosticsHealth: degraded` & no hidden-tab phantom `unknown-modal`)** | `tests/v522-resilience-perf-tests.mjs` + `tests/dialog-classifier-tests.mjs` + `tests/background-v2-tests.mjs` | (a) Slow `incidentLogs` write (400ms) after fast `logs` write (50ms) does NOT degrade `diagnosticsHealth` even on back-to-back events; (b) Burst of 10 events coalesces cleanly into <= 200 entries with per-entry `writeFailures` preserved on failure; (c) Hidden-tab explicitly hidden/empty `role="dialog" aria-modal="true"` is NOT `unknown-modal` while `svg` dialog TC-12 and non-explicitly-hidden hidden-tab modals remain protected. |
| **AC-8 (Full Regression, Unhooked Perf Suites, Parity, Live Runtime, and `yingda` Push)** | `npm test`, `npm run test:cws-pure`, `node --test tests/content-mutation-cost-tests.mjs tests/page-perf-sample-tests.mjs tests/v522-resilience-perf-tests.mjs`, `python scripts/check_version_parity.py`, `python -m unittest tests/test_public_site.py`, live Bridge `/healthz`, `git push` via `Yingda-Yu` | **0 failures** across all suites, `VERSION PARITY PASS: v5.22.0`, Fresh-Context Goldfish Code Review `0 BLOCKER, 0 MAJOR`, live Bridge & unpacked extension verified, pushed to `Spartina-Technology/agent-continue` `main` using `yingda` identity. |

---

## Part 5: Goldfish Design Review Reconciliation Ledger

| Reviewer Finding | Severity | Resolution Incorporated in Rev 1.1 |
|---|---|---|
| `gf-1 #1`: 8 other `detectCaptchaOr2FABlock` callers + `tryBuildUnclickableRoutineFallback` + raw password/OTP selectors | BLOCKER | Made `detectCaptchaOr2FABlock` strictly live-only across all 9 call sites; updated `hasLiveHandbackChallenge` & all password/OTP queries; gated `evaluateCandidate(el, false)` on live widget/input or per-sentence `hasImperativeTurnCaptchaOr2FA`. |
| `gf-1 #2` & `gf-2 #3/#4`: Hidden-tab `getComputedStyle.width === '0px'` safety trap, scrolled CAPTCHAs, `/anchor` `badge=`, `inset(50% 0 0 0)`, `FakeElement` `isConnected === undefined`, empty `.cf-turnstile` div, TC-12 `<svg>` | BLOCKER | Scoped hidden-tab size check to explicit inline/attr/clip/offscreen only; separated `<iframe>` (>=16x16 visible) vs container `<div>`; dropped `rect.bottom > 0`; matched exact `size=invisible` & full-collapse `inset`; used `isConnected === false` & preserved `svg/canvas/img[alt]`. |
| `gf-1 #3` & `gf-2 #16`: Mid-batch `priorChunkCoreLen` snapshot for `4259` async settle, delta+tail anti-truncation guard, `actual === null` assignment, preserving `batchedPayload` | BLOCKER | Added `rawExpectedPrepared`, pre-`4187` `priorChunkCoreLen` + chunk-tail delta check, `actual`/`settled` adoption without pushing to `differences`, and unconditional `if (usedBatch) batchedPayload = actualExpected`. |
| `gf-1 #4` & `gf-2 #1`: `syncTabKeepWarm(tabId, false)` in `pauseLocked` breaks 9 `CANCEL_RUN` tests | BLOCKER | Fire-and-forget `syncTabKeepWarm` gated by `activeKeepWarmTabs` populated ONLY on explicit `{ ok: true, keepWarm: true }` ACK. |
| `gf-2 #2`: Frozen tab 30s retry breaks `background-state-tests.mjs:1058` | BLOCKER | Kept `RETRY_MS` (`60_000 ms`) when still frozen; instant wakeup comes from `onUpdated` `frozen === false` + preventive `AC_KEEP_WARM`. |
| `gf-2 #5`: `records.length > 64` bypass breaks `content-mutation-cost-tests.mjs:33-40` | BLOCKER | Removed `records.length > 64` bypass; used exact `document.visibilityState === 'hidden'`. |
| `gf-2 #6`: Batch `logEventBatch` failure must count per-entry `writeFailures` | BLOCKER | Failed `logEventBatch` invokes `diagnosticFailure(entry.diagnosticEpoch)` for every entry in the batch. |
| `gf-2 #7`: `editor-commit.js` `pagehide` on `document` breaks `editor-commit-tests.mjs` | BLOCKER | Attached `pagehide` on guarded `window` (`typeof window?.addEventListener === 'function'`) + bounded expiry TTL timer. |
| `gf-2 #8`: 6 test files hardcode `'5.21.0'` | BLOCKER | Added all 6 test files to Part 3.2 version-parity pass. |
| `gf-1 #5/#6/#7/#8/#9/#10/#11/#12/#13` & `gf-2 #9/#10/#11/#12/#13/#14/#15/#17/#18` | MAJOR / MINOR | Incorporated all: `'tab-frozen'` in 4 allowlists, post-await cancel fence, `pendingDiscardWakeTabIds.completed` handshake, two-ended O(1) banner+recent scans, `scanRescheduleQueued` on `scanInFlight`, conditional `innerText` on `closedSignInCardPattern`, decoupled `incidentStatsEvents` queue + `.slice(-200)`, `transact()`-fenced `autoDiscardable` cooldown + ping-only frozen orphan + 1500ms SPA hydration retry, `keepWarmGen` race guard, `wait(120)` allowlist, all 4 source-slicing anchors, `querySelector` fast-exit budget, 64 KB non-code text extraction, `initialize()` `diagnosticStorageWrite` fence, and unhooked perf suites in AC-8. |
