# Agent Continue v6.8.0 Design (Rev 2 — Goldfish-Hardened) — Gemini Agent & Multi-Site Parity + WkuPressureGuard Compatibility

- **Version Target:** `6.8.0` (seamless Option A auto-update from `6.7.0`: zero new `bridge/*.mjs` files, `requiresInstallerUpgrade: false`, `TOOLS.length === 26`, single `../../bridge/mcp-security.mjs` import in `native/desktop-commander/windows-full-mcp.mjs`).
- **Date:** `2026-12-27`
- **Status:** Rev 2 — all 4 BLOCKERs, 5 MAJORs, and 6 MINORs from fresh-context Goldfish Design Review (`aa6d27fe`) folded in cleanly.

---

## 1. Problem Statement & Verified Root Causes

A live screenshot of Google Gemini's new **`✦ Agent NEW`** surface (`https://gemini.google.com/u/6/agent`) running `Agent Continue Windows Full Mcp` exposed five compounding gaps compared to OpenAI Dot (`https://chatgpt.com/dots/home`), plus a Windows `WkuPressureGuard` Browser Resource Governor conflict:

1. **Hardcoded URL path regexes (`config.js:260-276`, `task-pool.js:48-65`)** rejected `/u/6/agent`, `/agent`, `/agent/<id>`, `/gem/<gemId>(/<convId>)`, Claude `/project/<id>/chat/<id>`, and ChatGPT `/project/<id>/c/<id>`.
2. **Two-step optional host permission dead-end (`popup.js:2520-2585`, `popup.js:1049-1115`, `background.js:4570`)**: clicking `#start`, `#check`, `#resume`, or `#addParallelTaskBtn` on an unauthorized `gemini.google.com` or `claude.ai` tab did not request optional host permissions inside the user click gesture.
3. **Same-tab workspace-to-thread SPA promotion (`background.js`, `adapter.js`, `editor-commit.js`)**: promoting `/u/6/agent -> /u/6/agent/<convId>`, `/u/6/gem/<g> -> /u/6/gem/<g>/<c>`, or `/dots/home -> /dots/<id>` mid-run wiped `verifiedTopDocuments`, rejected live IPC in `senderMatchesTarget`, tripped `inspectLease` / `recoverAdmission`, and unbound the task as `target-changed`.
4. **Gemini Agent DOM & structural receipt resilience (`adapter.js`, `editor-commit.js`, `content.js`, `dialog-classifier.js`)**: narrow Gemini `editorSelector` / `userSelector` / `assistantSelector`, missing `data-test-id`/`mattooltip` checks in `isExcludedNonSendButton`, and `receipt-timeout` when custom turn tags are absent on `/agent` bubble feeds.
5. **`fullAutoApproval`, structured decision cards, and MCP tool buttons disabled on Gemini & Claude (`adapter.js`, `content.js`, `background.js`, `config.js`)**: `isFullAutoHost`, `findStructuredDecisionCandidate`, `checkAndHandleStructuredDecision`, `decisionTargetAllowed`, `standaloneDotPair`, and `content.js` MutationObserver were gated on `isChatGptHost` / `isDot`.
6. **`WkuPressureGuard` (`Set-WindowsPressureGuard.ps1`) compatibility & `v6.7.0` Goldfish minor polish (`bridge/continuity-diagnostics.mjs`, `bridge/streamable-http-server.mjs`, `bridge/Install-WindowsBridge.ps1`, `background.js`, `popup.css`)**.

---

## 2. Exact Contracts & File Ownership (3 Disjoint Workstreams)

### Workstream 1 (`v680-ws1-routing-ui`)
**Owned files ONLY:** `config.js`, `task-pool.js`, `popup.js`, `popup.css`, `i18n-popup.js`, `i18n-runtime.js`, `tests/multi-site-adapters-tests.mjs`.

1. **Canonical URL Matching (`config.js:260-276` & `task-pool.js:48-65` — MUST remain 100% identical):**
   - Require `url.protocol === 'https:'` and `!url.port`.
   - `chatgpt.com`:
     - `'dot'`: `/^\/dots\/(?:home|[A-Za-z0-9_-]+(?:~[A-Za-z0-9_-]+)?)\/?$/`
     - `'chatgpt'`: `/^\/(?:(?:g|project)\/[^/]+\/)?c\/[A-Za-z0-9_-]+\/?$/`
   - `gemini.google.com`:
     - `'gemini'`: `/^\/(?:u\/\d+\/)?(?:app\/[A-Za-z0-9_-]+|agent(?:\/[A-Za-z0-9_-]+)?|gem\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)?)\/?$/`
     - Explicit rejections preserved: `/app`, `/u/1/app`, `/gems/...`, `/customize/...`, `/scheduled`, `/share/...`, `/dots/home`.
   - `claude.ai`:
     - `'claude'`: `/^\/(?:project\/[A-Za-z0-9_-]+\/)?chat\/[A-Za-z0-9_-]+\/?$/`
     - Explicit rejections preserved: `/new`, `/projects`, `/settings/...`, `/share/...`, `/dots/home`.
2. **Same-Session Workspace-to-Thread Promotion (`config.js` export `isSameSessionUrlPromotion(fromUrl, toUrl)`):**
   - Returns `true` ONLY when both parse as valid `https:` URLs with `!port`, identical `origin`, `normalizeUrl(fromUrl) !== normalizeUrl(toUrl)`, and (stripping trailing slashes to `fromPath`, `toPath`):
     - `chatgpt.com`: `fromPath === '/dots/home'` AND `/^\/dots\/[A-Za-z0-9_-]+(?:~[A-Za-z0-9_-]+)?$/.test(toPath)` AND `toPath !== '/dots/home'`.
     - `gemini.google.com`: extract `^(\/u\/\d+)?(\/.*)$` from both; `fromAcct === toAcct` (rejects cross-account `/u/1/agent -> /u/2/agent/abc`), AND either:
       - `fromRest === '/agent'` AND `/^\/agent\/[A-Za-z0-9_-]+$/.test(toRest)`, OR
       - `fromRest` matches `/^\/gem\/([A-Za-z0-9_-]+)$/` AND `toRest` matches `/^\/gem\/([A-Za-z0-9_-]+)\/[A-Za-z0-9_-]+$/` with identical `<gemId>`.
   - All other transitions return `false`.
3. **`HOST_SUPPORT_MATRIX` (`config.js:218-242`):**
   - Update `gemini` and `claude` entries to `decisionPolicy: 'supported'`, `decisionPolicyDomUnblock: true`. Keep `optionalHostPermission: true`, `takeoverDelegation: false`.
4. **1-Click User-Gesture Optional Origin Permission Request (`popup.js` — Rev 2 Goldfish-safe):**
   - **CRITICAL (`tests/ui-v2-tests.mjs:1014-1020` invariant):** NEVER call `chrome.tabs.query` inside `refresh()`!
   - Maintain `let activePopupTab = null;` and `let permissionRequestInFlight = false;`.
   - Populate `activePopupTab` **once at popup boot** when `!fullView` (next to `void refresh();` around `:3777`), using `chrome.tabs?.query?.({ active: true, currentWindow: true })`, and update it via `chrome.tabs?.onActivated` and `chrome.tabs?.onUpdated` listeners (guarding `tab?.active` / `activePopupTab?.id`).
   - Check `permissionRequestInFlight` inside `canEdit()`, `paint()` (disable action buttons while in-flight), `#start`, `#check`, `#resume`, `addParallelTask()`, and `#enableOptionalSites`.
   - Add synchronous `resolveGestureTargetCandidate(actionKind)`:
     - `'start'` or `'check'`: if `$('targetSelect').value` is a positive tab id, return matching item's `url` from `targets`; else if `!fullView && !latestJob?.enabled && !explicitTargetSelection && selectedTabId === null`, return `activePopupTab?.url || ''`; else `''`.
     - `'resume'`: return `latestJob?.url || ''`.
     - `'parallel'`: inspect `$('parallelTargetSelect')?.value` against `getUnboundTargets()` and return its `url` (or `''`).
   - Add `ensureOptionalSitePermissionInGesture(candidateUrl)`:
     - Derive `kind = siteKindFromUrl(candidateUrl)` (import `siteKindFromUrl` & `isSupportedSiteOrigin` from `./config.js`).
     - If `kind !== 'gemini' && kind !== 'claude'` OR `optionalSites[kind] === true` -> return `{ ok: true, requested: false }`.
     - If `typeof chrome.permissions?.request !== 'function'` -> return `{ ok: false, error: t('当前浏览器环境不支持请求扩展主机权限。') }`.
     - Set `permissionRequestInFlight = true;` and call `await chrome.permissions.request({ origins: [optionalSiteOrigins[kind]] })` **as the VERY FIRST `await` inside the click handler** (zero preceding `await`s, before `PREPARE_START`, `selectedTarget()`, or `paint()` async work!).
     - In `finally`, clear `permissionRequestInFlight = false;`.
     - If denied (`granted !== true`), return `{ ok: false, error: t('未授予 Gemini / Claude 页面权限；请点击允许后再绑定或检查会话。') }`.
     - If granted: set `optionalSites[kind] = true`, call `await request({ type: 'SYNC_OPTIONAL_SITE_SCRIPTS' }).catch(() => null)`, call `await refresh()` (so `targets` & optional-sites bar update cleanly), and return `{ ok: true, requested: true }`.
   - Wire into `#start`, `#check`, `#resume`, and `addParallelTask()` (re-checking live state after `await` before continuing; note in `popup.html?view=full`, `#resume` covers `latestJob.url` while `#enableOptionalSites` remains the initial grant entry for full view).
   - In `currentTarget()` (`popup.js:2248-2256`): if `Number.isInteger(tab?.id) && tab.id >= 0 && typeof tab.url === 'string' && isSupportedSiteOrigin(tab.url) && !validateTarget(tab.url)`, throw `new Error(t('当前标签页是首页、设置或分享页；请先进入具体对话或 Agent 页面后再绑定。'))`.
   - In `fallbackTargetLabel(url)` (`popup.js:479-484`): return `'Gemini Agent'` when `/^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?agent(?:\/|$)/.test(u)`.
   - In `#bpPlanWarnings` (`popup.js:3192-3194`): map `'wku_pressure_guard_preserved'` to a clean human-readable localized note (`t('已检测到 WkuPressureGuard，已保留 Edge 900 秒休眠与 Chrome 省内存配置，仅追加内存上限与保活策略。')`).
5. **i18n & CSS (`i18n-popup.js`, `i18n-runtime.js`, `popup.css`):**
   - Add EN translations (0 CJK in EN, 0 duplicate keys) in `i18n-popup.js` for the 3 new `popup.js` strings (`未授予 Gemini / Claude 页面权限...`, `当前标签页是首页、设置或分享页...`, `已检测到 WkuPressureGuard...`).
   - Confirm `i18n-runtime.js` covers any runtime string used by WS2.
   - `popup.css:2280`: remove redundant `overflow-x: auto;` from `.bp-diff-wrap` (`.bp-table-wrap:2301` retains it).
6. **Tests (`tests/multi-site-adapters-tests.mjs`):**
   - Update `:844-847` (`decisionPolicy: 'supported'`, `decisionPolicyDomUnblock: true`) AND change `:832`'s freeze-mutation attempt from `'supported'` to `'mutated'`.
   - Add exhaustive URL tests (`/u/6/agent`, `/agent`, `/agent/abc_123`, `/u/6/agent/abc_123`, `/gem/my-gem`, `/u/2/gem/my-gem/thread-9`, `/project/proj-1/chat/conv-2`, `/project/proj-1/c/conv-3`), `siteKindFromUrl === siteKindFromUrlPure` parity, and `isSameSessionUrlPromotion` positive/negative tests (including cross-account `/u/1/agent -> /u/2/agent/x` = `false` and cross-Gem = `false`).

---

### Workstream 2 (`v680-ws2-adapter-bg`)
**Owned files ONLY:** `adapter.js`, `editor-commit.js`, `content.js`, `dialog-classifier.js`, `background.js`, `tests/gemini-consent-tests.mjs`, `tests/gemini-agent-parity.test.mjs` (new).

1. **Broader Gemini Agent & Multi-Site DOM Selectors (`adapter.js`, `editor-commit.js`, `content.js`, `dialog-classifier.js`):**
   - **Gemini `editorSelector`** (`adapter.js`, `editor-commit.js`, `content.js`):
     ```js
     'rich-textarea .ql-editor[contenteditable="true"], .ql-editor[contenteditable="true"][role="textbox"], rich-textarea [contenteditable="true"], input-area-v2 [contenteditable="true"], .input-area [contenteditable="true"], div[contenteditable="true"][aria-label*="Gemini" i], div[contenteditable="true"][role="textbox"], textarea[aria-label*="Gemini" i], rich-textarea textarea, input-area-v2 textarea'
     ```
   - **`dialog-classifier.js:325, 358, 403, 464`**: add `rich-textarea [contenteditable="true"], input-area-v2 [contenteditable="true"], rich-textarea textarea, input-area-v2 textarea` to the 4 inline `hasComposer` queries.
   - **Gemini turn & busy selectors** (`adapter.js`, `editor-commit.js`, `content.js`):
     - User: `'user-query, user-query-content, agent-user-query, [data-turn-role="user"], [data-message-author-role="user"], [data-test-id*="user-query" i], [data-test-id*="user-message" i]'`
     - Assistant: `'model-response, model-response-content, agent-model-response, agent-response, [data-turn-role="model"], [data-turn-role="assistant"], [data-message-author-role="assistant"], [data-message-author-role="model"], [data-test-id*="model-response" i], [data-test-id*="agent-response" i]'`
     - Busy (`adapter.js:367`): `'.markdown.markdown-main-panel[aria-busy="true"], model-response [aria-busy="true"], agent-response [aria-busy="true"], [data-turn-role="model"] [aria-busy="true"]'`.
   - **`sendSelector` & `isExcludedNonSendButton`** (`adapter.js:391-396, 5540-5545`, `editor-commit.js:212-217`, `content.js:364-369`):
     - Append `, button[data-test-id*="send" i], button[mattooltip*="Send" i], button[mattooltip*="发送" i]` to `sendSelector`.
     - Extend `nonSendButtonPattern` with `|shield|safety|double[- ]?check|verify[- ]?response|核对`.
     - Inspect `btn.getAttribute?.('data-test-id') || ''` and `btn.getAttribute?.('mattooltip') || ''` in `isExcludedNonSendButton` across ALL 3 files and in `adapter.js:5540-5545`.
2. **3-Factor Structural Receipt Fallback (`adapter.js` — Rev 2 TDZ-free & Markdown-safe):**
   - Helper `normalizeFeedComparable(raw)`: `clean(stripMarkdown(normalizeLineEndings(String(raw ?? '')))).replace(/\s+/g, ' ').trim()`.
   - Helper `countMainFeedOccurrences(needleRaw, scope = null)`:
     - Compute `needle = normalizeFeedComparable(needleRaw)`. If `!needle`, return `0`.
     - Root = `document.querySelector('main') || document.body`. If `!root`, return `0`.
     - Walk visible text nodes inside `root` using `TreeWalker(root, NodeFilter.SHOW_TEXT)`, skipping any text node whose parent element is missing, matches or is inside `composer`, `editor`, `sidebarSelector`, `overlaySelector`, `script, style, noscript, template, svg, textarea, [hidden], [inert], [aria-hidden="true"], [aria-live], [role="status"], .cdk-visually-hidden, .sr-only`, or fails `visible(parentEl, cache)`.
     - Join collected visible text pieces with spaces, normalize via `normalizeFeedComparable(joined)`, and count non-overlapping `indexOf(needle, pos)` occurrences.
   - **Timing (zero TDZ!):** Declare `let beforeMainFeedCount = null; let beforeMainPromptCount = null;` AFTER `let preparedText` (`:4129`). Add `snapshotMainFeedBaseline(scope)` called strictly **right before dispatch** — after `preparedText` adoption in `captureReceiptBoundary` (`:5418`) AND immediately before clicking Send / pressing Enter (`:5792`), ONLY when `(isGemini || isClaude) && history.beforeUserCount === 0`!
   - Inside `confirmSubmission`: if `!newReceipt && (isGemini || isClaude) && !manualPending && submitted === true && history.beforeUserCount === 0 && (currentUserNodes?.length || 0) === 0 && beforeMainFeedCount !== null`:
     - Check `(a)` composer draft is empty (`clean(plainDraft(curEditor, true) ?? textOf(curEditor)) === ''`) AND `(b)` `countMainFeedOccurrences(expectedText) > beforeMainFeedCount` (or `beforeMainPromptCount !== null && countMainFeedOccurrences(prompt) > beforeMainPromptCount`).
     - On `(a) && (b)`: increment `structuralReceiptStreak` AND refresh `lastActiveSignalAt = nowAfterCheck` on `structuralReceiptStreak === 1`; at `structuralReceiptStreak >= 2`, set `metrics.observations.receiptFound = true; metrics.observations.receiptNew = true; metrics.observations.receiptMatched = true; metrics.observations.structuralFeedReceipt = true;` and return `result('sent', ...)`. Otherwise reset `structuralReceiptStreak = 0`.
3. **`fullAutoApproval`, Structured Decision & MCP Tool Confirmation Parity (`adapter.js`, `content.js`, `background.js` — Rev 2 test-safe):**
   - `adapter.js:357`: `const isFullAutoHost = fullAuto && (isChatGptHost || isGemini || isClaude);` (keep `isDot` strictly `isChatGptHost && expectedParsed.pathname.startsWith('/dots/')`).
   - **Structured decisions (`adapter.js:2069, 2225, 2316, 2629, 3168, 3779, 3815` + `content.js:1628-1629, 1780, 2017, 2058`)**:
     - Widen `adapter.js:2069, 2316, 2629, 3779, 3815` to `(isChatGptHost || isGemini || isClaude)`.
     - At `adapter.js:2316`, keep ChatGPT/Dot reporting `blocked-policy-disabled` unchanged, while on `!isChatGptHost` (`isGemini || isClaude`) return `null` unless `isFullAutoHost || args.decisionPolicy?.enabled === true`.
     - At `adapter.js:2225` and `content.js:1780`, on `!isChatGptHost` do NOT satisfy `hasOptionMix` from bare `t.isWaitDefer` alone (require `hasPromptCue` OR `isLocalFallback || isProductionRelease || isOtherAccountSubmit || isContinueInvestigation || isContinueDev || isTestFixRetry || isAuthBtn`), AND skip non-tool Gemini Workspace `<action-card>` lacking decision prompt cues (`tests/multi-site-adapters-tests.mjs:545-556` MUST stay `sent`!).
     - At `adapter.js:3168`: set `isDotChoice = (isDot || ((isGemini || isClaude) && (isFullAutoHost || args.decisionPolicy?.enabled === true))) && !dialog && !isToolContainer && groupAllows[0]?.info.priority === 1` so Gemini/Claude non-tool decision cards hand off cleanly at `:3779`/`:3815`.
     - Widen `content.js:1628, 2017, 2058` to `(isChatGptHostPage() || isGeminiSite() || isClaudeSite())` and add `input-area-v2, .input-area, fieldset` to `content.js:1629` (`rawComposer`).
   - **MCP Tool Verbs & Standalone Tool Cards (`adapter.js:1026-1033, 3161, 3263, 3533, 3700, 3771, 3909` + `content.js:351, 1181`)**:
     - Keep `adapter.js:1026-1032` at `choiceOnly: false` (DO NOT set `choiceOnly: true`!). Add `'run tool'`, `'run command'`, `'run action'`, `'confirm and run'`, `'confirm and execute'`, `'运行工具'`, `'运行命令'`, `'确认运行'`, `'确认执行'` to `:1026-1032`, and mirror into `content.js:351` (`allowOptionRegex`).
     - Add explicit helper `isExplicitMcpToolVerb(core)` matching `'run'`, `'run tool'`, `'run command'`, `'run action'`, `'execute'`, `'approve'`, `'confirm and run'`, `'confirm and execute'`, `'运行'`, `'运行工具'`, `'运行命令'`, `'执行'`, `'批准'`, `'确认运行'`, `'确认执行'` (strictly NOT generic `'confirm'`/`'continue'`/`'sign in'`).
     - At `adapter.js:3909`: allow `((isGemini || isClaude) && found.isToolContainer && groupDenies.length > 0 && isExplicitMcpToolVerb(target.info.core))`.
     - At `adapter.js:3161` (`standaloneDotPair`): widen to `((isDot || isFullAutoHost) || ((isGemini || isClaude) && isToolContainer && Boolean(pairedDeny)))`.
     - At `adapter.js:3263`: widen to `if (isDot || isFullAutoHost || isGemini || isClaude)`.
     - Expand Gemini/Claude confirmation card selectors (`adapter.js:1535, 2260, 2782, 3138, 3253, 3518, 3700, 3846` and `content.js:1181`) to include `[class*="remy-confirmation-card" i], gem-banner, [data-test-id*="tool-approval" i], [data-test-id*="confirmation" i]`.
     - At `adapter.js:3533` (`routineTextOnlyToolPattern`), include `gemini|claude`; at `:3771` (`detectInlineAuthCard`), return `humanOnlyHold(...)` directly when `isFullAutoHost`.
   - `background.js:167-170`: update `decisionTargetAllowed` to `['dot', 'chatgpt', 'gemini', 'claude'].includes(kind)`; update `defaultTargetTitle` (`:1722`) to return `'Gemini Agent'` for `/agent` URLs.
4. **Airtight Mid-Send & Idle Same-Tab SPA Promotion (`background.js`, `adapter.js`, `editor-commit.js` — Rev 2 Goldfish-hardened):**
   - Import `isSameSessionUrlPromotion` from `./config.js` in `background.js`; inline an identical pure helper inside `adapter.js` and `editor-commit.js`.
   - **Single-promotion pin in page scripts:** In `adapter.js` (`samePage`) and `editor-commit.js` (`sameLocation`), maintain `let promotedUrl = null;`:
     - If `current === expectedUrl` -> match.
     - Else if `promotedUrl !== null` -> match ONLY if `current === promotedUrl` (never accepts a second thread ID!).
     - Else if `isSameSessionUrlPromotion(expectedUrl, current)` -> set `promotedUrl = current` and match!
   - **Atomic promotion in `background.js`:**
     - `chrome.tabs.onUpdated:8531`: if `changeInfo.status !== 'loading'` and `verifiedTopDocuments.get(tabId)` exists with `isSameSessionUrlPromotion(prev.url, changeInfo.url)`, promote `verifiedTopDocuments` in-place (`{ url: normalizeUrl(changeInfo.url), documentId: prev.documentId }`) instead of clearing it!
     - `recordVerifiedTopDocument`: never downgrade an already-promoted `verifiedTopDocuments` entry (`isSameSessionUrlPromotion(url, existing.url)` -> keep `existing.url`).
     - `chrome.tabs.onUpdated` `phaseOne` (`:8636`) AND second transaction (`:8693`): when `isSameSessionUrlPromotion(job.url, currentTab.url)`:
       - Promote `job.url = normalizeUrl(currentTab.url)` via `setJob(promoted, job.id)`.
       - Update `pending.url = promoted.url` on ALL `pendingPageResults` entries matching `job.runId` or `pending.delivery?.runId === job.runId`, AND update `retired.url` / `delivery` entries so `evidenceMatchesJob` (`:3733`) passes!
       - Delete stale `runPermitCache.delete(job.runId)`.
       - Promote `verifiedTopDocuments` if present and return `{ done: false, leftTarget: false }`!
     - Inside `executePage`: derive `const activeExpectedUrl = () => pending?.url || args.expectedUrl;` and use it in `recoverAdmission`, `inspectLease`, and `recordVerifiedTopDocument`.
     - Accept `url === expected || isSameSessionUrlPromotion(expected, url)` in `recoverAdmission` (`:4125, 4186`), `resolveTarget` (`:5370`), `executeActiveSendLifecycle` (`:6009, 6084`, syncing `snapshot.url`), and `senderMatchesTarget` (`:373-385`, allowing pre-`onUpdated` promoted `sender.tab.url` ONLY with matching verified `documentId` + same origin!).
   - Also in `background.js:3225, 3232, 3236, 3242`: guard `cachedLeaseBridgeOrigin` / `cachedLeaseBridgeFailUntil` writes (both failure and success reset at `:3236`) with `if (epoch === bridgeClearEpoch)`.

---

### Workstream 3 (`v680-ws3-bridge-guard`)
**Owned files ONLY:** `bridge/continuity-diagnostics.mjs`, `bridge/streamable-http-server.mjs`, `bridge/Install-WindowsBridge.ps1`, `tests/browser-resource-policy.test.mjs`, `bridge/bridge.test.mjs`.

1. **`WkuPressureGuard` (`Set-WindowsPressureGuard.ps1`) Compatibility (`bridge/continuity-diagnostics.mjs:2805, 3654, 3750-3795` — Rev 2 test-isolated & TOCTOU-safe):**
   - In `createBrowserResourceGovernor(options = {})` (`:2805`), accept optional `wkuGuardReceiptPath` (defaulting on `win32` to `path.join(env?.PROGRAMFILES || env?.ProgramFiles || 'C:\\Program Files', 'WkuPressureGuard', 'install.json')` using the injected `env` — NEVER reading live `process.env.ProgramFiles` when a fake `env` is injected in tests! — and `null` on non-win32).
   - Check `hasWkuPressureGuardInstalled()` using injected `fsImpl.lstatSync` (`!st.isSymbolicLink() && st.isFile()`), catching any error as `false`.
   - Inside `plan()`, clone `desired` into `effectiveDesired`; when `(preset === 'balanced' || preset === 'unattended') && hasWkuPressureGuardInstalled() && regState.hkcu.edge.scalars.SleepingTabsEnabled?.value === 1 && regState.hkcu.edge.scalars.SleepingTabsTimeout?.value === 900`, set `effectiveDesired.edge.SleepingTabsTimeout = 900` and push `'wku_pressure_guard_preserved'` onto `warnings`.
   - Store `desired: effectiveDesired` on `planRecord` (`planTokens` entry) so `apply()` (`:3750-3795`) re-validates against `planRecord.desired` and can NEVER drift into an unplanned `SleepingTabsTimeout -> 300` write!
2. **v6.7.0 Goldfish Minor Cleanups:**
   - `bridge/streamable-http-server.mjs:411`: include `st.ctimeMs` in `readCachedDiskAuditRows` `statPart` -> `` `${st.size}:${st.mtimeMs}:${st.ctimeMs}` ``.
   - `bridge/Install-WindowsBridge.ps1:1678-1680`: in `Start-BridgeDaemonWithVerifiedIdentity` post-start re-check, when `-not (Test-BridgeSameDaemonObservation $before $current)` and `$current.State -notin 'Absent','Authenticated'` (after `'Paused'` -> `BRIDGE_UPGRADE_PAUSED`), sanitize `$current.Reason` (`^[A-Za-z0-9_.:-]{1,64}\z`, fallback `unknown`) and throw `"BRIDGE_UPGRADE_RUNTIME_CHANGED: The Windows Bridge runtime changed during startup inspection (Reason=$safeReason); no daemon was launched."`. Keep pure 7-bit ASCII, no BOM, LF-only, AST `0` errors.
3. **Tests:** Add unit tests in `tests/browser-resource-policy.test.mjs` (WkuPressureGuard receipt present -> `unattended`/`balanced` preserves `900` & emits `'wku_pressure_guard_preserved'`, `apply()` stays TOCTOU-safe, `strict` still enforces `30`; receipt absent -> normal `300`) and `bridge/bridge.test.mjs` (`startChangedUnverified` assertion matching `BRIDGE_UPGRADE_RUNTIME_CHANGED:.*\(Reason=...\)`).
