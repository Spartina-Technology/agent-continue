import { createTranslator } from './i18n.js';
import runtimeCatalog from './i18n-runtime.js';

const t = createTranslator(runtimeCatalog);

// Extension-context boundary: pageAction must remain closure-free when injected.
export function translatePageResult(value) {
  if (!value || typeof value !== 'object') return value;
  return { ...value, message: typeof value.message === 'string' && Object.hasOwn(runtimeCatalog, value.message) ? t(value.message) : value.message };
}

// Read only the extension's isolated-world invocation, never the page composer.
export function pageInvocationState({ runId, resultToken }) {
  const entry = globalThis.__agentContinuePageInvocationsV1?.get(resultToken);
  if (!entry || entry.runId !== runId) return { state: 'absent' };
  if (entry.state === 'settled') return { state: 'settled', result: entry.result };
  const metrics = entry.metrics;
  return { state: 'running', ...(Number.isFinite(entry.grantedDeadline) ? { grantedDeadline: entry.grantedDeadline } : {}),
    ...(metrics ? { diagnosticProgress: { stage: metrics.stage, reason: metrics.reason, method: metrics.method,
      counters: { ...metrics.counters }, timings: { ...metrics.timings, elapsedMs: Math.max(0, Date.now() - entry.startedAt),
        stageElapsedMs: Math.max(0, Date.now() - entry.stageStartedAt) },
      observations: { ...metrics.observations } } } : {}) };
}

// This function is injected into one explicitly selected tab.
// Executed in ISOLATED world with authoritative background permission checks.
export async function pageAction(args) {
  const cancellable = (args.mode === 'send' || args.requireApprovalRun === true) && typeof args.resultToken === 'string';
  let invocation, completeInvocation;
  if (cancellable) {
    const invocations = globalThis.__agentContinuePageInvocationsV1 ??= new Map();
    const previous = invocations.get(args.resultToken);
    if (previous) return previous.runId === args.runId ? previous.promise : { status: 'cancelled' };
    const pruneNow = Date.now();
    for (const [key, entry] of invocations) {
      if (entry.state === 'settled' && Number.isFinite(entry.settledAt) && pruneNow - entry.settledAt >= 60_000) {
        invocations.delete(key);
      }
    }
    // Never evict an in-flight submission or allocate another listener when full.
    for (const [key, entry] of invocations) {
      if (invocations.size < 8) break;
      if (entry.state === 'settled') invocations.delete(key);
    }
    if (invocations.size >= 8) return {
      status: 'busy', diagnosticCode: 'agent-busy', retryable: true,
      diagnosticProgress: { counters: { pageAdmissions: 0, dispatchAttempts: 0, manualIntents: 0 } },
    };
    // Reserve synchronously before the first await: concurrent or late injection
    // requests must join this exact execution, never run another submission.
    const promise = new Promise(resolve => { completeInvocation = resolve; });
    invocation = { runId: args.runId, state: 'running', promise };
    invocations.set(args.resultToken, invocation);
  }
  const startedAt = Date.now();
  let stageStartedAt = startedAt;
  let telemetryPromptLen = 0;
  let telemetryChunkCount = 0;
  let telemetryMaxChunkSize = 0;
  const metrics = {
    stage: 'page', reason: 'starting', method: 'none',
    counters: Object.fromEntries(['pageAdmissions', 'modelWrites', 'domWrites', 'textChunks', 'slowChunks', 'rejectedChunks', 'chunkRestarts', 'prefixRewriteRestarts', 'chunkSettlementRestarts', 'chunkUnserializableChecks', 'chunkUnserializableRestarts', 'chunkUnserializableRecoveries', 'chunkDifferences', 'insertedBlankSeparators', 'fillCalls', 'readinessChecks',
      'authorizationChecks', 'grantRequests', 'grantReadbacks', 'retiredReadbacks', 'dispatchAttempts', 'batchedChunks', 'chunkInputEvents',
      'receiptChecks', 'manualIntents', 'attachmentsRemoved', 'transportErrors', 'leaseRenewals', 'documentChanges', 'emptyComposerRecoveries'].map(name => [name, name === 'pageAdmissions' ? 1 : 0])),
    timings: { modelWriteMs: 0, domWriteMs: 0, maxModelWriteMs: 0, maxDomWriteMs: 0, serializationMs: 0, maxSerializationMs: 0, elapsedMs: 0, stageElapsedMs: 0 },
    observations: { hidden: false, sendPresent: false, sendEnabled: false, composerPresent: false, busy: false, manualPending: false, batchMode: 'none', batchSkipReason: 'none' },
  };
  if (invocation) Object.assign(invocation, { metrics, startedAt, stageStartedAt });
  const progress = (stage, reason) => {
    if (metrics.stage !== stage) { stageStartedAt = Date.now(); if (invocation) invocation.stageStartedAt = stageStartedAt; }
    metrics.stage = stage; metrics.reason = reason;
  };
  const diagnosticProgress = () => ({ stage: metrics.stage, reason: metrics.reason, method: metrics.method,
    counters: { ...metrics.counters }, timings: { ...metrics.timings, elapsedMs: Math.max(0, Date.now() - startedAt),
      stageElapsedMs: Math.max(0, Date.now() - stageStartedAt) },
    observations: { ...metrics.observations } });
  const resultReason = status => ({ sent: 'receipt-confirmed', 'manual-sent': 'manual-receipt-confirmed', cancelled: 'cancelled',
    busy: 'busy', ready: 'ready', done: 'ready', draft: 'attachments', blocked: 'composer-unavailable', error: 'commit-error', unknown: 'unknown' })[status];
  const grantedDeadline = deadline => {
    if (!Number.isFinite(deadline)) return;
    if (deadline > args.runDeadline) metrics.counters.leaseRenewals++;
    args.runDeadline = deadline;
  };
  let revoked = false;
  let removeManualListeners = () => {};
  const cancel = (message, sender, sendResponse) => {
    if (!['CANCEL_RUN', 'GRANT_RUN'].includes(message?.type) || message.runId !== args.runId || message.resultToken !== args.resultToken
      || sender.id !== chrome.runtime.id) return false;
    if (message.type === 'GRANT_RUN') {
      if (revoked || !Number.isFinite(message.runDeadline)) return false;
      metrics.counters.grantRequests++;
      grantedDeadline(message.runDeadline);
      if (invocation) invocation.grantedDeadline = message.runDeadline;
      sendResponse({ granted: true, runId: args.runId, resultToken: args.resultToken, runDeadline: args.runDeadline });
      return false;
    }
    revoked = true;
    if (invocation) delete invocation.grantedDeadline;
    sendResponse({ revoked: true, runId: args.runId, resultToken: args.resultToken, diagnosticProgress: diagnosticProgress() });
    return false;
  };
  if (cancellable) chrome.runtime.onMessage.addListener(cancel);
  let sideEffectOccurred = false;
  let preWriteStage = 'boot';
  const action = async () => {
  let submitted = false;
  let manualPending = false;
  let extensionBoundary = false;
  let preparationStarted = false;
  let pageMatched = false;
  const manualHandoff = {};
  let resolveManualTakeover;
  const manualTakeover = new Promise(resolve => { resolveManualTakeover = resolve; });
  const mutable = () => { if (manualPending) throw manualHandoff; };
  const write = (counter, callback) => {
    mutable();
    sideEffectOccurred = true;
    const clock = () => typeof performance !== 'undefined' ? performance.now() : Date.now();
    const start = clock();
    metrics.counters[counter]++;
    try { return callback(); }
    finally {
      const elapsed = Math.max(0, clock() - start);
      const model = counter === 'modelWrites';
      metrics.timings[model ? 'modelWriteMs' : 'domWriteMs'] += elapsed;
      const maximum = model ? 'maxModelWriteMs' : 'maxDomWriteMs';
      metrics.timings[maximum] = Math.max(metrics.timings[maximum], elapsed);
    }
  };
  let observeManual = () => {};
  const onManualEvent = event => observeManual(event);
  if (args.mode === 'send') {
    removeManualListeners = () => {
      for (const type of ['click', 'keydown', 'submit']) {
        try { document.removeEventListener(type, onManualEvent, true); } catch { /* Setup may have failed before a document was available. */ }
      }
    };
    for (const type of ['click', 'keydown', 'submit']) document.addEventListener(type, onManualEvent, true);
  }
  const normalizeUrl = value => {
    try {
      const u = new URL(value);
      return u.origin + u.pathname.replace(/\/+$/, '');
    } catch { return ''; }
  };

  // Rich-text paragraph boundaries can expose two newlines in innerText for
  // one logical line break. Normalize only comparisons; insertion uses the
  // original prompt verbatim.
  const stripMarkdown = str => String(str ?? '')
    .replace(/\u00a0/g, ' ')
    .replace(/^`{3,}[^\n]*$/gm, '')
    .replace(/^\s*(?:[-*_]\s*){3,}$/gm, '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/_([^_]+)_/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^[\s]*[-*+]\s+/gm, '')
    .replace(/^[\s]*\d+\.\s+/gm, '')
    .replace(/^[\s]*>\s*/gm, '');

  const clean = value => String(value ?? '').replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').replace(/\n{2,}/g, '\n').trim();
  const textOf = element => element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement
    ? element.value : (element.innerText ?? element.textContent ?? '');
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
      let frame;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (frame !== undefined && typeof cancelAnimationFrame === 'function') {
          try { cancelAnimationFrame(frame); } catch {}
        }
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
      try {
        frame = requestAnimationFrame(finish);
      } catch {
        finish();
      }
    });
  };

  // In background tabs or minimized windows on Windows, getClientRects() may return empty rects
  // even though the element is connected and visible. Check display/visibility and visibilityState.
  const getCachedStyle = (node, styleCache) => {
    if (!node || typeof getComputedStyle !== 'function') return null;
    if (styleCache && typeof styleCache.get === 'function') {
      if (styleCache.has(node)) return styleCache.get(node);
      const st = getComputedStyle(node);
      styleCache.set(node, st);
      return st;
    }
    return getComputedStyle(node);
  };

  const isNodeHiddenOrClosed = (node, styleCache = null) => {
    if (!node) return true;
    if (node.hasAttribute?.('hidden') || node.hasAttribute?.('inert')) return true;
    if (node.getAttribute?.('data-state') === 'closed' || node.getAttribute?.('data-open') === 'false') return true;
    try {
      const style = getCachedStyle(node, styleCache);
      if (style && (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || style.opacity === '0')) {
        return true;
      }
    } catch {
      return true;
    }
    return false;
  };

  const hasPositiveElementBox = node => {
    try {
      const rect = node.getBoundingClientRect?.();
      if (rect && rect.width > 0 && rect.height > 0) return true;
      if (node.offsetWidth > 0 || node.offsetHeight > 0) return true;
      const rects = node.getClientRects?.();
      if (rects) {
        for (let i = 0; i < rects.length; i++) {
          const r = rects[i];
          if ((r.width > 0 && r.height > 0) || r?.width === undefined) return true;
        }
      }
    } catch {}
    return false;
  };

  const hasVisibleContentsDescendant = (element, styleCache = null, maxElements = 128, maxTextNodes = 64, maxChecks = 512) => {
    const canMeasureRange = typeof document !== 'undefined' && typeof document.createRange === 'function';
    const rootKids = element?.childNodes ?? element?.children;
    if (!rootKids || !rootKids.length) return false;
    const stack = [];
    for (let i = rootKids.length - 1; i >= 0; i--) stack.push(rootKids[i]);
    let visitedElements = 0;
    let visitedTexts = 0;
    let totalChecks = 0;
    while (stack.length > 0) {
      if (++totalChecks > maxChecks) break;
      const cur = stack.pop();
      if (!cur) continue;
      if (cur.nodeType === 3) {
        if (!canMeasureRange) continue;
        if (String(cur.nodeValue || '').trim().length === 0) continue;
        if (++visitedTexts > maxTextNodes) continue;
        try {
          const range = document.createRange();
          range.selectNodeContents(cur);
          const tRect = range.getBoundingClientRect?.();
          if (tRect && tRect.width > 0 && tRect.height > 0) return true;
        } catch {}
        continue;
      }
      if (cur.nodeType !== undefined && cur.nodeType !== 1) continue;
      if (isNodeHiddenOrClosed(cur, styleCache)) continue;
      if (++visitedElements > maxElements) continue;
      if (hasPositiveElementBox(cur)) return true;
      const kids = cur.childNodes ?? cur.children;
      if (kids && kids.length) {
        for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
      }
    }
    return false;
  };

  const ancestorHiddenCaches = new WeakMap();
  const visible = (element, styleCache = null) => {
    if (!element || !element.isConnected) return false;
    const cache = styleCache || new WeakMap();
    let ancestorCache = null;
    if (styleCache && typeof styleCache.get === 'function') {
      ancestorCache = ancestorHiddenCaches.get(styleCache);
      if (!ancestorCache) {
        ancestorCache = new WeakMap();
        ancestorHiddenCaches.set(styleCache, ancestorCache);
      }
    }
    const trail = ancestorCache ? [] : null;
    let hidden = false;
    for (let node = element; node; node = node.parentElement) {
      if (ancestorCache && ancestorCache.has(node)) {
        hidden = ancestorCache.get(node);
        break;
      }
      if (isNodeHiddenOrClosed(node, cache)) {
        hidden = true;
        if (ancestorCache) ancestorCache.set(node, true);
        break;
      }
      if (trail) trail.push(node);
    }
    if (trail && trail.length) {
      for (let i = 0; i < trail.length; i++) ancestorCache.set(trail[i], hidden);
    }
    if (hidden) return false;
    if (document.visibilityState === 'hidden') return true;
    if (hasPositiveElementBox(element)) return true;
    try {
      if (getCachedStyle(element, cache)?.display === 'contents') {
        return hasVisibleContentsDescendant(element, cache);
      }
    } catch {}
    return false;
  };

  const visibleMatches = (selector, root = document, styleCache = null) => {
    try {
      const cache = styleCache || new WeakMap();
      const raw = root.querySelectorAll(selector);
      const out = [];
      for (let i = 0; i < raw.length; i++) {
        if (visible(raw[i], cache)) out.push(raw[i]);
      }
      return out;
    } catch { return []; }
  };

  const expectedParsed = new URL(args.expectedUrl);
  const isGemini = expectedParsed.hostname === 'gemini.google.com';
  const isClaude = expectedParsed.hostname === 'claude.ai';
  const isChatGptHost = !isGemini && !isClaude;
  const isDot = isChatGptHost && expectedParsed.pathname.startsWith('/dots/');
  const fullAuto = args.fullAutoApproval === true;
  const isFullAutoHost = fullAuto && (isChatGptHost || isGemini || isClaude);
  const expectedUrl = normalizeUrl(args.expectedUrl);

  // Auto prefers the scoped Send button. Without one, Dot uses Ctrl+Enter
  // and ordinary ChatGPT/Gemini/Claude uses Enter. No second method follows a dispatch.
  const sendMethod = args.sendMethod || 'auto';
  const useKeyboardOnly = sendMethod === 'ctrl-enter';

  const stopSelector = 'button[data-testid="stop-button"], button[aria-label="Stop streaming"], button[aria-label="Stop generating"], button[aria-label="Stop response"], button[aria-label="停止生成"], button[aria-label="停止输出"], button[aria-label="停止流式传输"], button[aria-label*="Stop" i], button[aria-label*="停止" i], button.stop-button';
  const pauseSelector = 'button[aria-label*="Resume" i], button[aria-label*="Pause" i], button[aria-label*="继续" i], button[aria-label*="暂停" i], [data-testid*="resume" i], [data-testid*="pause" i], [data-testid*="paused" i]';
  const busySelector = '.typing-indicator, ' + stopSelector + (isGemini ? ', .markdown.markdown-main-panel[aria-busy="true"], model-response [aria-busy="true"], agent-response [aria-busy="true"], [data-turn-role="model"] [aria-busy="true"]' : isClaude ? ', [data-is-streaming="true"]' : '');
  const editorSelector = isDot
    ? '[data-composer-input] [contenteditable="true"][role="textbox"][aria-label="Message"], [contenteditable="true"][role="textbox"][data-composer-markdown], [data-composer-input] [contenteditable="true"], [data-composer-markdown][contenteditable="true"]'
    : isGemini
      ? 'rich-textarea .ql-editor[contenteditable="true"], .ql-editor[contenteditable="true"][role="textbox"], rich-textarea [contenteditable="true"], input-area-v2 [contenteditable="true"], .input-area [contenteditable="true"], div[contenteditable="true"][aria-label*="Gemini" i], div[contenteditable="true"][role="textbox"], textarea[aria-label*="Gemini" i], rich-textarea textarea, input-area-v2 textarea'
      : isClaude
        ? 'div.ProseMirror[contenteditable="true"], [data-testid="chat-input"][contenteditable="true"], [contenteditable="true"][role="textbox"]'
        : '#prompt-textarea, form[data-chatgpt-composer] .ProseMirror[contenteditable="true"], .ProseMirror[contenteditable="true"]';
  const turnBoundarySelector = isGemini
    ? 'user-query, user-query-content, agent-user-query, [data-turn-role="user"], [data-message-author-role="user"], [data-test-id*="user-query" i], [data-test-id*="user-message" i], [data-testid*="user-query" i], [data-testid*="user-message" i], [data-testid*="vega-user" i], [data-testid*="vega-query" i], model-response, model-response-content, agent-model-response, agent-response, [data-turn-role="model"], [data-turn-role="assistant"], [data-message-author-role="assistant"], [data-message-author-role="model"], [data-test-id*="model-response" i], [data-test-id*="agent-response" i], [data-testid*="model-response" i], [data-testid*="agent-response" i], [data-testid*="vega-response" i], [data-testid*="vega-model" i], [data-testid*="vega-agent" i]'
    : isClaude
      ? '[data-testid="user-message"], [data-is-streaming], .font-claude-response, [data-testid="assistant-message"]'
      : 'article.message-row, [data-message-author-role], article[data-testid^="conversation-turn-"], article[data-turn]';
  const assistantTurnBoundarySelector = isGemini
    ? 'model-response, model-response-content, agent-model-response, agent-response, [data-turn-role="model"], [data-turn-role="assistant"], [data-message-author-role="assistant"], [data-message-author-role="model"], [data-test-id*="model-response" i], [data-test-id*="agent-response" i], [data-testid*="model-response" i], [data-testid*="agent-response" i], [data-testid*="vega-response" i], [data-testid*="vega-model" i], [data-testid*="vega-agent" i]'
    : isClaude
      ? '[data-is-streaming], .font-claude-response, .font-claude-message, [data-testid="assistant-message"], [data-message-author-role="assistant"]'
      : 'article.message-row:not(.self), [data-message-author-role="assistant"], [data-chatgpt-search-unit-key$=":assistant"][data-chatgpt-search-message-ids]';
  const userExcludedSelector = '[data-message-author-role="user"], article[data-turn="user"], article.message-row.self, article.self, user-query, agent-user-query, [data-turn-role="user"], [data-test-id*="user-query" i], [data-test-id*="user-message" i], [data-testid*="user-query" i], [data-testid*="user-message" i], [data-testid*="vega-user" i], [data-testid*="vega-query" i], [data-testid="user-message"]';
  const excludedDialogTurnAncestorSelector = 'article.message-row, [data-message-author-role="assistant"], [data-chatgpt-search-unit-key$=":assistant"], model-response, agent-model-response, agent-response, [data-turn-role="model"], [data-turn-role="assistant"], [data-testid*="vega-response" i], [data-testid*="vega-model" i], [data-testid*="vega-agent" i], [data-is-streaming], .font-claude-response, .font-claude-message';
  const allTurnRootSelector = 'article.message-row, [data-message-author-role], article[data-turn], model-response, user-query, agent-user-query, agent-model-response, agent-response, [data-turn-role], [data-test-id*="user-query" i], [data-test-id*="user-message" i], [data-test-id*="model-response" i], [data-test-id*="agent-response" i], [data-testid*="user-query" i], [data-testid*="user-message" i], [data-testid*="vega-user" i], [data-testid*="vega-query" i], [data-testid*="model-response" i], [data-testid*="agent-response" i], [data-testid*="vega-response" i], [data-testid*="vega-model" i], [data-testid*="vega-agent" i], [data-is-streaming], .font-claude-response, [data-testid="user-message"], [data-testid="assistant-message"]';
  const overlaySelector = '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open]';
  const sidebarSelector = 'nav, aside, [role="navigation"], [data-testid*="sidebar"]';
  const nonSendButtonPattern = /(?:feedback|反馈|stop|停止|attach|附件|upload|上传|mode[- ]?picker|bard-mode-menu|切换模式|voice|mic|dictat|speech|语音|麦克风|shield|safety|double[- ]?check|verify[- ]?response|核对)/i;
  const isExcludedNonSendButton = btn => {
    if (!btn) return true;
    const aria = btn.getAttribute?.('aria-label') || '';
    const tid = btn.getAttribute?.('data-testid') || '';
    const testId = btn.getAttribute?.('data-test-id') || '';
    const title = btn.getAttribute?.('title') || '';
    const tooltip = btn.getAttribute?.('mattooltip') || '';
    return nonSendButtonPattern.test(aria) || nonSendButtonPattern.test(tid) || nonSendButtonPattern.test(testId) || nonSendButtonPattern.test(title) || nonSendButtonPattern.test(tooltip) || Boolean(btn.matches?.(stopSelector));
  };
  const sendSelector = 'button[data-testid="send-button"], button[data-testid="composer-submit-button"], button[data-testid="composer-send-button"], button[data-testid="fruitjuice-send-button"], button[data-testid*="send" i], button[data-testid*="submit" i], button[aria-label="Send prompt"], button[aria-label="Send message"], button[aria-label="发送提示"], button[aria-label="发送消息"], button[aria-label="Send"], button[aria-label="Submit"], button[aria-label="发送"], button[aria-label="提交"], button[aria-label*="Send" i], button[aria-label*="Submit" i], button[aria-label*="发送" i], button[aria-label*="提交" i], button[title*="Send" i], button[title*="Submit" i], button[title*="发送" i], button[title*="提交" i], button[type="submit"], button.send-button, button[data-test-id*="send" i], button[mattooltip*="Send" i], button[mattooltip*="发送" i], [data-test-id="send-button-container"] button, gem-icon-button.send-button button, gem-icon-button.submit button, .send-button-container button';
  const hasVisibleSendOrStop = (scope, styleCache = null) => {
    if (!scope || typeof scope.querySelectorAll !== 'function') return false;
    if ([...scope.querySelectorAll(sendSelector)].some(btn => !isExcludedNonSendButton(btn) && visible(btn, styleCache))) return true;
    return [...scope.querySelectorAll(stopSelector)].some(btn => visible(btn, styleCache));
  };
  const hasPrimaryComposerSignal = (el, styleCache = null) => {
    if (!el) return false;
    if (el.id === 'prompt-textarea' || el.matches?.('#prompt-textarea')) return true;
    if (el.closest?.('[data-composer-root], form[data-chatgpt-composer], rich-textarea, input-area-v2, [data-node-type="input-area"], [data-test-id="textarea-wrapper"]')) return true;
    let node = el.parentElement;
    for (let depth = 0; depth < 6 && node; depth++, node = node.parentElement) {
      const tag = node.tagName?.toUpperCase?.() || '';
      if (node === document.body || node === document.documentElement || tag === 'MAIN') break;
      if (node.matches?.(turnBoundarySelector) || node.closest?.(turnBoundarySelector)) break;
      if (node.closest?.(overlaySelector) || node.closest?.(sidebarSelector)) break;
      if (typeof node.querySelectorAll === 'function') {
        if ([...node.querySelectorAll(editorSelector)].filter(e => visible(e, styleCache)).length > 1) break;
        if (node.querySelectorAll(turnBoundarySelector).length > 0) break;
        if (hasVisibleSendOrStop(node, styleCache)) return true;
      }
    }
    return false;
  };
  const hasFixedAncestor = (element, styleCache = null) => {
    for (let node = element?.parentElement; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
      try {
        if (getCachedStyle(node, styleCache)?.position === 'fixed') return true;
      } catch {}
    }
    return false;
  };
  const resolveMainEditor = (styleCache = null) => {
    const cache = styleCache || new WeakMap();
    const rawEditors = [...document.querySelectorAll(editorSelector)];
    const editors = [...new Set(rawEditors.filter(el => !el.closest?.(sidebarSelector) && visible(el, cache)))];
    if (!editors.length) return { editor: null, allEditors: editors };
    let pool = editors.filter(el => !el.closest?.(overlaySelector) && !el.closest?.(sidebarSelector));
    if (!pool.length) return { editor: null, allEditors: editors };
    if (pool.length > 1) {
      const nonTurn = pool.filter(el => !el.closest?.(turnBoundarySelector));
      if (nonTurn.length > 0) pool = nonTurn;
    }
    if (pool.length > 1) {
      const withSignals = pool.filter(el => hasPrimaryComposerSignal(el, cache));
      if (withSignals.length > 0) pool = withSignals;
    }
    if (pool.length > 1) {
      const inMain = pool.filter(el => el.closest?.('main'));
      if (inMain.length > 0) pool = inMain;
    }
    if (pool.length > 1) {
      const nonFixed = pool.filter(el => !hasFixedAncestor(el, cache));
      if (nonFixed.length > 0) pool = nonFixed;
    }
    if (pool.length > 1) {
      const activeEl = document.activeElement;
      const activeIndex = activeEl ? pool.findIndex(el => el === activeEl || el.contains?.(activeEl)) : -1;
      if (activeIndex >= 0) pool = [pool[activeIndex]];
    }
    if (pool.length > 1) {
      // Product policy: multiple visible composers must never block a send.
      // Prefer the bottom-most editor (normally the main composer), then DOM order.
      const FOLLOWING = (typeof Node !== 'undefined' && Node.DOCUMENT_POSITION_FOLLOWING) || 4;
      const poolIndex = new Map(pool.map((el, idx) => [el, idx]));
      pool = [...pool].sort((a, b) => {
        if (a === b) return 0;
        const ar = a.getBoundingClientRect?.();
        const br = b.getBoundingClientRect?.();
        const byPosition = (br?.top || 0) - (ar?.top || 0);
        if (byPosition) return byPosition;
        const aToB = typeof a.compareDocumentPosition === 'function' ? a.compareDocumentPosition(b) : 0;
        if (aToB & FOLLOWING) return 1;
        const bToA = typeof b.compareDocumentPosition === 'function' ? b.compareDocumentPosition(a) : 0;
        if (bToA & FOLLOWING) return -1;
        return (poolIndex.get(b) ?? 0) - (poolIndex.get(a) ?? 0);
      });
    }
    return { editor: pool[0], allEditors: editors };
  };
  const currentOverlayScope = (styleCache = null) => {
    // Fast path: when at most one editor exists in the DOM, secondary-composer
    // overlay roots are always empty, avoiding forced layout from visible().
    const rawEditors = document.querySelectorAll(editorSelector);
    if (rawEditors.length <= 1) return el => Boolean(el?.closest?.(overlaySelector));
    const { editor: mainEditor, allEditors } = resolveMainEditor(styleCache);
    const roots = [];
    if (mainEditor && allEditors.length > 1) {
      for (const candidate of allEditors) {
        if (candidate === mainEditor) continue;
        if (candidate.closest?.(turnBoundarySelector)) continue;
        let top = candidate;
        let parent = top.parentElement;
        while (parent
            && parent !== document.body
            && parent !== document.documentElement
            && parent.tagName !== 'MAIN'
            && !parent.contains(mainEditor)) {
          top = parent;
          parent = top.parentElement;
        }
        if (top && top.tagName !== 'MAIN' && !top.contains(mainEditor) && !roots.includes(top)) roots.push(top);
      }
    }
    return el => Boolean(el?.closest?.(overlaySelector) || (roots.length > 0 && roots.some(root => root.contains(el))));
  };
  const visibleMainMatches = (selector, root = document, scope = null) => {
    try {
      const raw = root.querySelectorAll(selector);
      if (!raw.length) return [];
      const cache = scope?.styleCache || new WeakMap();
      const isInOverlay = scope?.isInOverlay || currentOverlayScope(cache);
      const out = [];
      for (let i = 0; i < raw.length; i++) {
        const el = raw[i];
        if (!el.closest?.(sidebarSelector) && !isInOverlay(el) && visible(el, cache)) out.push(el);
      }
      return out;
    } catch { return []; }
  };
  const hasVisibleMainMatch = (selector, root = document, scope = null) => {
    try {
      const raw = root.querySelectorAll(selector);
      if (!raw.length) return false;
      const cache = scope?.styleCache || new WeakMap();
      const isInOverlay = scope?.isInOverlay || currentOverlayScope(cache);
      for (let i = 0; i < raw.length; i++) {
        const el = raw[i];
        if (!el.closest?.(sidebarSelector) && !isInOverlay(el) && visible(el, cache)) return true;
      }
      return false;
    } catch { return false; }
  };
  const isDotPaused = (scope = null) => {
    if (!isDot) return false;
    try {
      const cache = scope?.styleCache || new WeakMap();
      const isInOverlay = scope?.isInOverlay || currentOverlayScope(cache);
      const pills = document.querySelectorAll('[data-testid*="pause" i], [data-testid*="resume" i], button[aria-label*="Resume" i], button[aria-label*="Pause" i]');
      for (let i = 0; i < pills.length; i++) {
        const el = pills[i];
        const text = el.textContent?.trim();
        if (!((text === '⏸ Paused' || text === 'Paused' || text === '暂停' || text === '已暂停' || (typeof text === 'string' && text.startsWith('⏸'))))) continue;
        if (!el.closest?.(sidebarSelector) && !isInOverlay(el) && visible(el, cache)) return true;
      }
      return false;
    } catch { return false; }
  };
  const takeoverIdleSendSelector = 'button[data-testid="send-button"], button[data-testid="composer-submit-button"], button[data-testid="composer-send-button"], button[data-testid="fruitjuice-send-button"], button[aria-label="Send prompt"], button[aria-label="Send message"], button[aria-label="Send"], button[aria-label="Submit"], button[aria-label="发送提示"], button[aria-label="发送消息"], button[aria-label="发送"], button[aria-label="提交"], button[title*="Send" i], button[title*="Submit" i], button[title*="发送" i], button[title*="提交" i], button[type="submit"]:not([aria-label*="feedback" i]):not([aria-label*="反馈"])';
  const dotFooterNonSendPattern = /(?:attach|upload|add|plus|voice|mic|dictat|speech|audio|stop|pause|resume|cancel|close|feedback|model|tool|search|reason|think|canvas|image|photo|camera|file|menu|more|option|setting|附件|上传|添加|语音|麦克风|停止|暂停|继续|取消|关闭|反馈|模型|工具|搜索|思考|菜单|更多|设置)/i;
  const extractNonSvgText = node => {
    if (!node) return '';
    if (node.nodeType === 3) return node.nodeValue ?? node.data ?? '';
    if (node.nodeType !== 1) return '';
    if (String(node.tagName || node.nodeName || '').toUpperCase() === 'SVG') return '';
    let out = '';
    const children = node.childNodes || [];
    for (let i = 0; i < children.length; i++) out += extractNonSvgText(children[i]);
    return out;
  };
  const hasElementAttr = (el, name) => typeof el?.hasAttribute === 'function' ? el.hasAttribute(name) : el?.getAttribute?.(name) != null;
  const findDotFooterFallbackSendButtons = (scope, styleCache = null) => {
    if (!isDot || !scope) return [];
    const footer = scope.matches?.('[data-composer-footer-responsive]')
      ? scope
      : scope.querySelector?.('[data-composer-footer-responsive]');
    if (!footer) return [];
    const visibleBtns = [...footer.querySelectorAll('button')].filter(btn => scope.contains(btn) && visible(btn, styleCache));
    if (!visibleBtns.length) return [];
    const last = visibleBtns[visibleBtns.length - 1];
    if (isExcludedNonSendButton(last)) return [];
    const meta = `${last.getAttribute?.('aria-label') || ''} ${last.getAttribute?.('data-testid') || ''} ${last.getAttribute?.('title') || ''}`;
    if (dotFooterNonSendPattern.test(meta)) return [];
    if (hasElementAttr(last, 'aria-haspopup') || hasElementAttr(last, 'aria-pressed') || hasElementAttr(last, 'aria-expanded')) return [];
    const role = (last.getAttribute?.('role') || '').toLowerCase();
    if (['switch', 'combobox', 'menuitem', 'tab'].includes(role)) return [];
    if (!last.querySelector?.('svg')) return [];
    if (extractNonSvgText(last).trim() !== '') return [];
    return [last];
  };
  const hasVisibleSendControl = (scope, styleCache = null) =>
    visibleMatches(sendSelector, scope, styleCache).some(btn => !isExcludedNonSendButton(btn))
    || findDotFooterFallbackSendButtons(scope, styleCache).length > 0;
  const modernSelector = role => `[data-chatgpt-search-unit-key$=":${role}"][data-chatgpt-search-message-ids]`;
  const userSelector = isDot
    ? '[data-message-author-role="user"], article.message-row.self .message-body, article.message-row.self, article.self .message-body, article.self'
    : isGemini
      ? 'user-query, user-query-content, agent-user-query, [data-turn-role="user"], [data-message-author-role="user"], [data-test-id*="user-query" i], [data-test-id*="user-message" i]'
      : isClaude
        ? '[data-testid="user-message"], [data-message-author-role="user"]'
        : `[data-message-author-role="user"], ${modernSelector('user')}, article[data-turn="user"]`;
  const assistantSelector = isDot
    ? '[data-message-author-role="assistant"], article.message-row:not(.self) .message-body'
    : isGemini
      ? 'model-response, model-response-content, agent-model-response, agent-response, [data-turn-role="model"], [data-turn-role="assistant"], [data-message-author-role="assistant"], [data-message-author-role="model"], [data-test-id*="model-response" i], [data-test-id*="agent-response" i]'
      : isClaude
        ? '[data-is-streaming], .font-claude-response, .font-claude-message, [data-testid="assistant-message"], [data-message-author-role="assistant"]'
        : `[data-message-author-role="assistant"], ${modernSelector('assistant')}`;

  const turnTextOf = (element, role = 'assistant') => {
    if (!element) return '';
    if (isGemini) {
      const inner = role === 'user'
        ? element.querySelector?.('.query-text')
        : element.querySelector?.('.markdown.markdown-main-panel');
      if (inner) return textOf(inner);
    }
    return textOf(element);
  };
  const modernMessageKey = element => element?.getAttribute('data-chatgpt-search-message-ids')?.trim().split(/\s+/)[0] || null;
  const genericTurnTestIdPattern = /^(?:user|assistant|human|model|chat)[-_]?(?:message|turn|query|response)$/i;
  const messageKey = (element, fallbackIndex = null, role = 'user') => {
    const explicit = element?.getAttribute('data-message-id')
      || element?.closest('[data-message-id]')?.getAttribute('data-message-id')
      || modernMessageKey(element);
    if (explicit) return explicit;
    const tid = element?.getAttribute('data-testid');
    if (tid && !genericTurnTestIdPattern.test(tid)) return tid;
    if (element?.id) return element.id;
    if ((isGemini || isClaude) && element && fallbackIndex !== null) {
      const snippet = clean(turnTextOf(element, role)).slice(0, 80);
      return `turn:${fallbackIndex}:${snippet}`;
    }
    return null;
  };
  const resolveUserTurnTarget = el => {
    if (isDot) return el.classList?.contains?.('message-body') ? el : (el.querySelector?.('.message-body') || el);
    if (isGemini || isClaude) return el;
    if (el.tagName === 'ARTICLE' && el.getAttribute?.('data-turn') === 'user') {
      const innerModern = el.querySelector?.(modernSelector('user'));
      if (innerModern) return innerModern;
      const innerRole = el.querySelector?.('[data-message-author-role="user"]');
      if (innerRole) return innerRole.closest?.(modernSelector('user')) || innerRole;
    }
    return el.closest?.(modernSelector('user')) || el;
  };
  const collectUserNodes = (scope = null) => {
    const cache = scope?.styleCache || new WeakMap();
    const isInOverlay = scope?.isInOverlay || currentOverlayScope(cache);
    const raw = document.querySelectorAll(userSelector);
    const nodes = [];
    const seen = new Set();
    const skipSelector = sidebarSelector + ', [hidden], [inert]';
    for (let i = 0; i < raw.length; i++) {
      const el = raw[i];
      const target = resolveUserTurnTarget(el);
      if ((isGemini || isClaude) && nodes.some(prev => prev === target || prev.contains?.(target))) continue;
      if (!seen.has(target) && !target.closest?.(skipSelector) && !isInOverlay(target)) {
        seen.add(target);
        nodes.push(target);
      }
    }
    return nodes;
  };
  const messageNodes = (role, scope = null) => {
    if (role === 'user') return collectUserNodes(scope);
    const cache = scope?.styleCache || new WeakMap();
    const isInOverlay = scope?.isInOverlay || currentOverlayScope(cache);
    const raw = document.querySelectorAll(assistantSelector);
    const nodes = [];
    const seen = new Set();
    const skipSelector = sidebarSelector + ', [hidden], [inert]';
    for (let i = 0; i < raw.length; i++) {
      const el = raw[i];
      const target = isDot
        ? (el.classList?.contains?.('message-body') ? el : (el.querySelector?.('.message-body') || el))
        : (isGemini || isClaude) ? el : (el.closest?.(modernSelector(role)) || el);
      if ((isGemini || isClaude) && nodes.some(prev => prev === target || prev.contains?.(target))) continue;
      if (!seen.has(target)
          && !target.closest?.(skipSelector)
          && !isInOverlay(target)
          && visible(target, cache)) {
        seen.add(target);
        nodes.push(target);
      }
    }
    return nodes;
  };
  const lastMessageNode = (role, scope = null) => {
    if (isGemini || isClaude) return messageNodes(role, scope).at(-1) || null;
    const cache = scope?.styleCache || new WeakMap();
    const isInOverlay = scope?.isInOverlay || currentOverlayScope(cache);
    const raw = document.querySelectorAll(role === 'user' ? userSelector : assistantSelector);
    const skipSelector = sidebarSelector + ', [hidden], [inert]';
    for (let i = raw.length - 1; i >= 0; i--) {
      const el = raw[i];
      const target = role === 'user'
        ? resolveUserTurnTarget(el)
        : (isDot
          ? (el.classList?.contains?.('message-body') ? el : (el.querySelector?.('.message-body') || el))
          : (el.closest?.(modernSelector(role)) || el));
      if (!target.closest?.(skipSelector)
          && !isInOverlay(target)
          && (role !== 'assistant' || visible(target, cache))) {
        return target;
      }
    }
    return null;
  };

  const identity = (scope = null) => {
    if (!isDot) return null;
    const isInOverlay = scope?.isInOverlay || currentOverlayScope(scope?.styleCache || null);
    const rows = document.querySelectorAll('article.message-row, [data-message-author-role], article[data-testid^="conversation-turn-"]');
    let fallbackIdentity = null;
    // Prefer trailing structured '~' Dot IDs so unhydrated optimistic turn nodes
    // appended right after Send do not mask the bound conversation identity, while
    // genuine conversation switches ('acct~other~...') block immediately.
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      if (row.closest?.(sidebarSelector) || isInOverlay(row)) continue;
      const target = row?.classList?.contains?.('message-body') ? row : (row?.querySelector?.('.message-body') || row);
      const explicit = target?.getAttribute?.('data-message-id')
        || target?.closest?.('[data-message-id]')?.getAttribute?.('data-message-id')
        || modernMessageKey(target);
      if (explicit) {
        if (explicit.includes('~')) {
          const parts = explicit.split('~');
          return parts.length >= 3 ? parts.slice(0, 2).join('~') : explicit;
        }
        fallbackIdentity ??= explicit;
        continue;
      }
      const fallback = target?.getAttribute?.('data-testid') || target?.id || null;
      if (fallback) fallbackIdentity ??= fallback;
    }
    return fallbackIdentity;
  };

  const hasInlineDisplayNone = el => {
    for (let cur = el; cur && cur !== document.body && cur !== document.documentElement; cur = cur.parentElement) {
      if (cur.style?.display === 'none') return true;
    }
    return false;
  };
  const assistantState = (externalScope = null) => {
    const scope = externalScope || (() => {
      const styleCache = new WeakMap();
      return { styleCache, isInOverlay: currentOverlayScope(styleCache) };
    })();
    const cache = scope.styleCache || new WeakMap();
    const isInOverlay = scope.isInOverlay || currentOverlayScope(cache);
    const raw = document.querySelectorAll(assistantSelector);
    const skipSelector = sidebarSelector + ', [hidden], [inert]';
    const seen = new Set();
    const candidates = [];
    for (let i = 0; i < raw.length; i++) {
      const el = raw[i];
      const target = isDot
        ? (el.classList?.contains?.('message-body') ? el : (el.querySelector?.('.message-body') || el))
        : (isGemini || isClaude) ? el : (el.closest?.(modernSelector('assistant')) || el);
      if (seen.has(target)) continue;
      if ((isGemini || isClaude) && candidates.some(prev => prev === target || prev.contains?.(target))) continue;
      if (target.closest?.(skipSelector) || isInOverlay(target) || hasInlineDisplayNone(target)) continue;
      seen.add(target);
      candidates.push(target);
    }
    let last = null;
    let lastIdx = null;
    for (let i = candidates.length - 1; i >= 0; i--) {
      if (visible(candidates[i], cache)) {
        last = candidates[i];
        lastIdx = i;
        break;
      }
    }
    return {
      assistantToken: messageKey(last, lastIdx, 'assistant'),
      assistantCount: last ? lastIdx + 1 : 0,
    };
  };

  let beforeAssistant = null;
  const result = (status, message, diagnosticCode, meta = null) => {
    metrics.reason = ['approval-required', 'approval-unclickable', 'auto-allowed-prompt', 'oauth-required', 'captcha-required', 'takeover-needed', 'hold-human-only', 'agent-paused', 'agent-busy', 'decision-required', 'decision-policy-acted', 'decision-still-blocked', 'decision-blocked-safety', 'wait-deadline-expired', 'wait-page-changed', 'wait-reply-invalid'].includes(diagnosticCode)
      ? diagnosticCode : resultReason(status);
    return { status, message,
    ...(args.persistentDelivery === true && !submitted && !manualPending && ['blocked', 'draft', 'busy', 'error'].includes(status)
      && !['approval-required', 'approval-unclickable', 'auto-allowed-prompt', 'oauth-required', 'captcha-required', 'takeover-needed', 'hold-human-only', 'decision-required', 'decision-policy-acted', 'decision-still-blocked', 'decision-blocked-safety'].includes(diagnosticCode)
      ? { retryable: true } : {}),
    ...(diagnosticCode ? { diagnosticCode } : {}),
    ...(meta && typeof meta === 'object' ? meta : {}),
    identity: identity(),
    ...(['sent', 'manual-sent'].includes(status) ? (beforeAssistant || assistantState()) : assistantState()) };
  };
  const humanOnlyHold = (requestType, surface, reasonFlag, extra = {}) => {
    metrics.observations.busy = true;
    const meta = {
      surface,
      requestType,
      policyOutcome: 'blocked-safety-guard',
      evidenceFlags: [...new Set(['safety-guard', reasonFlag, ...(extra.evidenceFlags || [])])],
      ...(extra.optionCount !== undefined ? { optionCount: extra.optionCount } : {}),
      ...(extra.decisionFingerprint ? { decisionFingerprint: extra.decisionFingerprint } : {}),
      ...(extra.takeoverAssistantToken ? { takeoverAssistantToken: extra.takeoverAssistantToken } : {}),
      ...(extra.takeoverLanguage ? { takeoverLanguage: extra.takeoverLanguage } : {}),
    };
    if (!meta.decisionFingerprint && !meta.takeoverAssistantToken) {
      meta.decisionFingerprint = fnv1a32Hex(`${surface}|${requestType}|${reasonFlag}|${extra.fingerprintKey || ''}`);
    }
    return result('busy', '检测到仅限人工处理的请求（验证、登录、支付、签署或他人账号），已保持运行并等待人工处理。', 'hold-human-only', meta);
  };
  const isSameSessionUrlPromotion = (fromUrl, toUrl) => {
    try {
      const from = new URL(fromUrl);
      const to = new URL(toUrl);
      if (from.protocol !== 'https:' || to.protocol !== 'https:' || from.port || to.port) return false;
      if (from.origin !== to.origin) return false;
      const fromPath = from.pathname.replace(/\/+$/, '');
      const toPath = to.pathname.replace(/\/+$/, '');
      if (fromPath === toPath) return false;
      if (from.hostname === 'gemini.google.com') {
        const fm = /^(\/u\/\d+)?(\/.*)$/.exec(fromPath);
        const tm = /^(\/u\/\d+)?(\/.*)$/.exec(toPath);
        if (!fm || !tm) return false;
        if ((fm[1] || '') !== (tm[1] || '')) return false;
        const fromRest = fm[2];
        const toRest = tm[2];
        if (fromRest === '/agent') {
          return /^\/agent\/[A-Za-z0-9_-]+$/.test(toRest);
        }
        const fromGem = /^\/gem\/([A-Za-z0-9_-]+)$/.exec(fromRest);
        const toGem = /^\/gem\/([A-Za-z0-9_-]+)\/[A-Za-z0-9_-]+$/.exec(toRest);
        return Boolean(fromGem && toGem && fromGem[1] === toGem[1]);
      }
      return false;
    } catch { return false; }
  };
  let promotedUrl = null;
  const samePage = () => {
    const current = normalizeUrl(location.href);
    let urlMatches = false;
    if (current === expectedUrl) {
      urlMatches = true;
    } else if (promotedUrl !== null) {
      urlMatches = current === promotedUrl;
    } else if (isSameSessionUrlPromotion(expectedUrl, current)) {
      promotedUrl = current;
      urlMatches = true;
    }
    if (!urlMatches) { if (pageMatched) metrics.counters.documentChanges++; pageMatched = false; return false; }
    if (args.targetIdentity) {
      const currentId = identity();
      if (!currentId || currentId !== args.targetIdentity) { if (pageMatched) metrics.counters.documentChanges++; pageMatched = false; return false; }
    }
    pageMatched = true;
    return true;
  };
  const withinDeadline = () => !revoked && Number.isFinite(args.runDeadline) && Date.now() < args.runDeadline;
  const forceInterrupt = args.waitForIdle !== true;
  const busy = (externalScope = null) => {
    const scope = externalScope || (() => {
      const styleCache = new WeakMap();
      return { styleCache, isInOverlay: currentOverlayScope(styleCache) };
    })();
    const paused = isDotPaused(scope);
    const streaming = hasVisibleMainMatch(busySelector, document, scope);
    const activeStop = (args.isTakeoverReply === true && isDot)
      ? hasVisibleMainMatch(stopSelector, document, scope)
      : false;
    const anyPauseControl = !streaming ? hasVisibleMainMatch(pauseSelector, document, scope) : true;
    metrics.observations.busy = paused || streaming || anyPauseControl;
    if (args.isTakeoverReply === true && isDot && !activeStop && !(args.waitForIdle === true && streaming)) return false;
    if (args.isTakeoverReply === true && paused && !streaming) return false;
    return paused || (!forceInterrupt && metrics.observations.busy);
  };
  const isMdcDisabled = el => {
    if (!el) return false;
    if (el.classList?.contains?.('mat-mdc-button-disabled') || el.classList?.contains?.('gem-button-disabled')) return true;
    const ancestor = el.closest?.('.mat-mdc-button-disabled, .gem-button-disabled');
    return Boolean(ancestor && (ancestor.classList?.contains?.('mat-mdc-button-disabled') || ancestor.classList?.contains?.('gem-button-disabled')));
  };
  const enabled = button => !!button && !button.disabled && button.getAttribute('aria-disabled') !== 'true'
    && !isMdcDisabled(button);
  const waitCancelled = {};
  let waitCancelReason = '';
  const wait = async (ms, renew = true) => {
    // Hidden-page timers can be clamped beyond the round deadline. New workers
    // own the clock; older workers retain the previous adapter contract.
    if (args.extensionClock === true) {
      let reply;
      try { reply = await chrome.runtime.sendMessage({ type: 'WAIT_RUN', runId: args.runId, delayMs: ms, ...(!renew ? { renew: false } : {}) }); }
      catch (error) { metrics.counters.transportErrors++; throw error; }
      if (reply?.ok === true && reply.allowed === false) revoked = true;
      if (reply?.ok !== true || reply.allowed !== true) {
        if (!revoked) waitCancelReason = 'wait-reply-invalid';
        throw waitCancelled;
      }
      grantedDeadline(reply.runDeadline);
      if (!samePage()) {
        waitCancelReason = 'wait-page-changed';
        throw waitCancelled;
      }
      if (!withinDeadline()) {
        waitCancelReason = 'wait-deadline-expired';
        throw waitCancelled;
      }
      waitCancelReason = '';
      return;
    }
    await new Promise(resolve => setTimeout(resolve, ms));
  };

  const stillAllowed = async () => {
    while (samePage() && !revoked && (args.resultToken || withinDeadline())) {
      if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) return false;
      try {
        metrics.counters.authorizationChecks++;
        const reply = await chrome.runtime.sendMessage({ type: 'CHECK_RUN', runId: args.runId });
        if (reply?.allowed === true) grantedDeadline(reply.runDeadline);
        if (reply?.ok === true && reply.allowed === false) { revoked = true; return false; }
        if (reply?.ok === true && reply.allowed === true) {
          if (!samePage() || revoked) return false;
          if (withinDeadline()) return true;
          // A delayed positive reply is not a Pause. Ask for a fresh permit;
          // never dispatch with the expired one or cancel a live pending send.
        }
      } catch { metrics.counters.transportErrors++; /* A transport rejection is not an explicit Pause or revocation. */ }
      if (args.persistentDelivery !== true || args.unlimitedReadiness !== true) return false;
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    return false;
  };

  if (!samePage()) return result('blocked', '目标会话地址已改变，已停止发送。');
  if (args.mode !== 'verify-recovery' && !['ctrl-enter', 'button', 'auto'].includes(sendMethod)) return result('blocked', '发送方式无效，请重新选择。');

  function extractOptionText(rootNode, maxChars = 0) {
    if (!rootNode) return '';
    const skipTags = new Set(['SVG', 'PATH', 'G', 'CIRCLE', 'RECT', 'LINE', 'POLYGON', 'POLYLINE', 'USE', 'IMG', 'SCRIPT', 'STYLE', 'NOSCRIPT']);
    const parts = [];
    let collected = 0;
    const stack = [rootNode];
    // Iterative traversal avoids stack overflows on deeply nested 70k-320k node DOMs.
    while (stack.length > 0 && (maxChars <= 0 || collected < maxChars)) {
      const node = stack.pop();
      if (!node) continue;
      if (node.nodeType === Node.TEXT_NODE) {
        const piece = String(node.data || '').replace(/\s+/g, ' ').trim();
        if (piece) {
          const remaining = maxChars > 0 ? Math.max(0, maxChars - collected) : piece.length;
          if (maxChars > 0 && remaining === 0) break;
          const clipped = maxChars > 0 && piece.length > remaining ? piece.slice(0, remaining) : piece;
          parts.push(clipped);
          collected += clipped.length + 1;
        }
        continue;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      if (skipTags.has(node.tagName)) continue;
      if (node.hasAttribute('hidden') || node.getAttribute?.('aria-hidden') === 'true') continue;
      if (node.childElementCount === 0) {
        const txt = (node.textContent || '').replace(/\s+/g, ' ').trim();
        if (txt) {
          const remaining = maxChars > 0 ? Math.max(0, maxChars - collected) : txt.length;
          if (maxChars > 0 && remaining === 0) break;
          const clipped = maxChars > 0 && txt.length > remaining ? txt.slice(0, remaining) : txt;
          parts.push(clipped);
          collected += clipped.length + 1;
        }
        continue;
      }
      const children = node.childNodes;
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    }
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  }

  const chromeButtonPattern = /^(?:copy(?:\s+code)?|good(?:\s+response)?|bad(?:\s+response)?|thumbs?\s+(?:up|down)|share|retry|try\s+again|regenerate(?:\s+response)?|edit(?:\s+message)?|read\s+aloud|speak|more(?:\s+actions)?|branch(?:\s+in\s+new\s+chat)?|switch\s+model|(?:show|hide)\s+thinking|sources?|citations?|reply|replies|view\s+repl(?:y|ies)|\d+\s+repl(?:y|ies)|\d+\s*条回复|stop|pause|resume|send|attach|upload|voice|continue\s+generating|继续生成|复制|赞|踩|分享|重试|重新生成|编辑|朗读|更多|引用|来源|回复|思考过程|停止|暂停|发送)$/i;
  const utilityChipPattern = /^(?:(?:export(?:\s+as)?|download(?:\s+as)?|save(?:\s+as)?|copy(?:\s+as)?|share|print|view|preview|open\s+(?:in|file))\b|导出(?:为)?|下载(?:为)?|另存为|复制(?:为)?|分享|打印|查看|预览)/i;
  const OUTER_GUARD_WORDS = /\b(?:copy(?:\s+(?:code|response))?|good\s+response|bad\s+response|thumbs?\s+(?:up|down)|regenerate(?:\s+response)?|try\s+again|modify\s+response|double[- ]check\s+response|export\s+to\s+(?:docs|sheets)|draft\s+in\s+gmail|listen|read\s+aloud|share(?:\s+chat)?|more\s+options|show\s+drafts|hide\s+drafts)\b|好回复|坏回复|赞|踩|复制(?:代码|回答)?|分享|重新生成|重试|修改回复|核对回答|导出到|朗读|更多选项/i;
  const buttonDestructiveOrPaymentPattern = /\b(?:disconnect|unlink|revoke|delete\s+(?:this\s+|your\s+|the\s+|all\s+)?(?:account|workspace|org|organization|project|repo|repository|database|db|table|production|data|files|branch|deployment|secret|token|key|cluster|bucket|volume)|permanently\s+delete|remove\s+(?:this\s+|your\s+)?(?:account|workspace|database|production|secret|token)|destroy(?:\s+(?:database|production|all))?|force[\s-]?push|confirm\s+(?:deletion|removal)|drop\s+(?:table|database)|sign\s*out|log\s*out|unsubscribe|pay(?:\s+now|\s+with\s+card|\s+invoice|\s+[$€£¥₹]?\d|\s+for\b|\s+online)?|purchase|buy\s+now|checkout|place\s+order|submit\s+payment|confirm\s+payment|authorize\s+(?:payment|transfer|purchase|charge)|wire\s+transfer|billing\s+charge)\b|断开连接|解除绑定|撤销(?:所有|全部)?授权|退出登录|注销账号|删除(?:您的|此|该|当前|所有|全部|生产)?(?:账号|账户|仓库|分支|项目|部署|密钥|数据库|全部数据|数据|缓存)|确认删除|永久删除|清空(?:数据|数据库|缓存)?|销毁|立即支付|确认付款|提交付款|确认购买|确认转账|立即购买|立即下单|转账|扣款/i;
  const containerDestructiveOrPaymentPattern = /\b(?:permanently\s+delete\s+(?:your|this|the)\s+(?:account|workspace|database|repository|project|data|branch|deployment|secret)|delete\s+(?:your|this|the)\s+(?:account|repository|repo|branch|database)|drop\s+(?:database|production\s+table)|force[\s-]?push|pay\s+now\b|place\s+(?:your\s+)?order\b|charge\s+[$€£¥₹]\d|subscribe\s+(?:for|at)\s+[$€£¥₹]\d|confirm\s+(?:your\s+)?(?:payment|purchase|transfer|order|deletion)\b|total\s+(?:due|amount|charge)\s*[:=]\s*[$€£¥₹]|complete\s+(?:your\s+)?purchase|wire\s+transfer\s+of\s+[$€£¥₹])\b|永久删除(?:您的|此|该)?(?:账号|账户|数据库|仓库|分支|全部数据)|删除(?:您的|此|该)?(?:账号|账户|仓库|分支|部署|项目|数据库|全部数据)|确认删除|确认(?:本次)?(?:支付|付款|购买|转账|下单)|应付金额|立即支付/i;
  const buttonPaymentPattern = /\b(?:pay(?:\s+now|\s+with\s+card|\s+invoice|\s+[$€£¥₹]?\d|\s+for\b|\s+online)?|purchase|buy\s+(?:now|credits?|plan|subscription)|checkout|place\s+(?:your\s+)?order|submit\s+(?:your\s+)?payment|confirm\s+(?:your\s+)?(?:payment|purchase|transfer|order)|authorize\s+(?:your\s+)?(?:payment|transfer|purchase|charge)|charge\s+(?:your\s+)?(?:card|account|billing)|wire\s+transfer|billing\s+charge|complete\s+(?:your\s+)?purchase)\b|立即支付|确认(?:本次)?(?:支付|付款|购买|转账|下单)|提交付款|立即购买|立即下单|转账|扣款|(?:支付|付款|扣款)\s*[$€£¥₹￥]?\s*\d/i;
  const containerPaymentPattern = /\b(?:pay\s+now\b|pay\s+[$€£¥₹]\d|place\s+(?:your\s+)?order\b|charge\s+[$€£¥₹]\d|charge\s+(?:your\s+)?(?:card|account|billing)\b|subscribe\s+(?:for|at)\s+[$€£¥₹]\d|confirm\s+(?:your\s+)?(?:payment|purchase|transfer|order)\b|authorize\s+(?:your\s+)?(?:payment|purchase|transfer|charge)\b|total\s+(?:due|amount|charge)\s*[:=]\s*[$€£¥₹]|complete\s+(?:your\s+)?purchase|wire\s+transfer(?:\s+of\s+[$€£¥₹])?|submit\s+(?:your\s+)?payment|billing\s+charge|proceed\s+to\s+checkout|complete\s+checkout|buy\s+(?:now|credits?|plan|subscription)|purchase\s+(?:now|this|the|a|pro|plus|credits?|plan|subscription|confirmation|total))\b|确认(?:本次)?(?:支付|付款|购买|转账|下单)|应付金额|立即支付|提交付款|立即购买|立即下单|确认扣款|完成付款|完成支付|(?:支付|付款|扣款)\s*[$€£¥₹￥]?\s*\d|购买(?:订阅|套餐|会员|额度|Pro|Plus)/i;
  const humanOnlyPasswordOr2FAPattern = /\b(?:enter|type|input|provide|submit|confirm|verify)\s+(?:your\s+)?(?:the\s+)?(?:current\s+|account\s+|login\s+|one[\s-]?time\s+|2fa\s+|two[\s-]?factor\s+|otp\s+|verification\s+|authenticator\s+|sms\s+|email\s+|mfa\s+)?(?:password|passcode|pin|otp|2fa|two[\s-]?factor\s+code|verification\s+code|authenticator\s+code|security\s+code)\b|\b(?:one[\s-]?time\s+(?:code|password|passcode)|2fa\s+(?:code|prompt|challenge|required|verification)|two[\s-]?factor\s+(?:authentication|verification|code|prompt|required)|mfa\s+(?:code|prompt|required)|otp\s+(?:code|verification|entry|required)|password\s+(?:required|prompt|entry)|authenticator\s+app|sms\s+code|email\s+verification\s+code)\b|(?:输入|填写|提供|提交)(?:您的|你的|当前|登录)?(?:账号|账户|短信|邮箱|动态|安全|两步|二次|身份)?(?:密码|口令|验证码|动态码|动态口令)|(?:需要|请)(?:完成|输入|提供)?(?:两步验证|双重认证|二次验证|MFA|2FA)/i;
  const routineNonAuthAuthorizePattern = /^(?:(?:yes,?\s+)?authorize\s+(?:(?:and|&|to)\s+)?(?:merge|deploy|publish|release|push|commit|run|fix|apply|pr\b)|(?:授权|确认授权|同意授权|再授权)(?:我)?(?:合并|发布|上线|部署|执行|继续|提交|推送|处理|运行|修改|更新|修复|并(?:合并|发布|上线|部署|执行|继续|提交|推送|修复)))/i;
  const oauthKeywordPattern = /\b(?:oauth|sign[\s-]?in|log[\s-]?in|login|account|sso|app|connector|integration|workspace|repo|repository|api[\s-]?key|access[\s-]?token|oauth[\s-]?token|pat|github|google|microsoft|apple|vercel|gitlab|stripe|okta|slack|notion|linear|jira|figma|dropbox|box|drive|gmail|calendar)\b|账号|账户|登录|绑定|关联|应用|工作区|仓库|密钥|令牌|凭证/i;
  const recommendationSuffixPattern = /(?:\s*[（(\[【]\s*(?:推荐|强烈推荐|建议|首选|recommended|preferred|default)\s*[）)\]】]|\s+recommended)\s*$/i;
  const exactDenyTerms = [
    'deny', 'decline', 'decline all', 'reject', 'refuse', "don't allow", 'do not allow', 'do not allow this', "don't allow this tool",
    'never allow', 'never allow this tool', 'deny access', 'deny once', 'deny this', 'deny this tool',
    'no, deny', 'no, do not allow', "no, don't allow", 'cancel',
    'dismiss', 'skip', 'not now', 'no', 'nope', 'no, thanks', 'no thanks', 'disagree', 'block', 'abort',
    'hold', 'hold off', 'defer', 'later', 'wait', 'stop', 'keep as is', 'do nothing', 'keep unchanged',
    '拒绝', '拒绝访问', '拒绝执行', '拒绝此工具', '拒绝此次', '拒绝本次', '不允许', '不予允许', '不通过', '永不允许',
    '取消', '驳回', '跳过', '暂不', '先不', '不要', '暂缓', '稍后', '不用', '不用了',
    '否', '不同意', '阻止', '忽略', '维持现状', '保持现状', '不发布', '不合并', '不执行', '不上线', '不授权', '暂停', '停止', '放弃',
  ];
  const otherOptionPattern = /^(?:other(?:\s*[.…]+)?|something\s+else|tell\s+(?:dot|chatgpt|gemini|claude|assistant)\s+what\s+to\s+do(?:\s+differently)?|其他(?:\s*[.…]+)?|其它(?:\s*[.…]+)?)$/i;
  const companionConfirmPattern = /^(?:confirm|submit|continue|apply|ok|okay|save|done|确认|确定|提交|继续|应用|完成)$/i;
  const sentenceDenyPattern = /^(?:no\b|nope\b|not\s+now\b|don'?t\b|do\s+not\b|never\b|deny\b|decline\b|reject\b|cancel\b|dismiss\b|skip\b|disagree\b|block\b|abort\b|stop\b|hold(?:\s+(?:off|for\s+now|release|deployment|merge))?\b|defer\b|wait\b|later\b|leave\s+(?:it|as\s+is|unchanged)\b|keep\s+(?:current|existing|as\s+is|unchanged|pr\s+open|draft|locked|without)\b|stay\s+on\b)|^(?:yes|是(?:的)?|好(?:的)?|可以)[，,\s]+(?:skip|abort|reject|decline|deny|defer|wait|stop|cancel|not\s+now|don'?t|do\s+not|hold|keep\s+(?:current|as\s+is|unchanged)|暂不|先不|不要|不(?:发布|合并|上线|部署|执行)|保留(?:现状|当前|原有)|维持(?:现状|原状)|取消|跳过|放弃|暂停)\b|(?:,\s*(?:not\s+now|don'?t\s+(?:deploy|publish|merge|push|run|proceed|release|apply)|do\s+not\s+(?:deploy|publish|merge|push|run|proceed|release|apply)|skip\b|abort\b|reject\b|decline\b|deny\b|defer\b|wait\b|stop\b|keep\s+(?:pr|as\s+is|current|unchanged)|hold\s+(?:off|release|for\s+now)|cancel\b)|\bwithout\s+(?:deploying|publishing|merging|releasing|pushing)\b)|^(?:暂不|先不|不要|暂缓|别|勿|先别|暂停|拒绝|不允许|不同意|取消|驳回|跳过|放弃|稍后|不用|停止|中止|维持(?:原状|现状)|保持(?:原状|现状|不变)|先保留|仅保留|只保留|保留(?:当前|现有|旧|原有|课程|已验证|现状)|不(?:发布|合并|上线|部署|提交|推送|执行|授权|允许|继续|操作|修改|更新|升级))|[，,、;；]\s*(?:暂不|先不|不要|暂缓|不(?:发布|合并|上线|部署|提交|推送|执行|授权|继续|更新|升级)|跳过|取消|稍后|维持(?:现状|原状)|保持不变|保留(?:现状|当前|原有)|放弃|暂停)|(?:并|后)(?:取消|放弃|跳过|停止|中止)$/i;
  const negGuardInsideAffirmativePattern = /\b(?:skip|abort|reject|decline|deny|defer|wait|stop|cancel|not\s+now|don'?t\s+(?:deploy|publish|merge|push|run|proceed)|do\s+not\s+(?:deploy|publish|merge|push|run|proceed)|keep\s+(?:current|existing|as\s+is|unchanged|draft)|unchanged)\b|不要|先别|暂不|先不|不(?:发布|合并|上线|部署|提交|推送|执行|授权|继续|操作|修改)|保留(?:现状|当前|原有|课程|已验证)|维持(?:现状|原状)|放弃|取消|跳过|稍后/i;
  const dotDecisionPromptPattern = /是否(?:授权|允许|同意|确认|继续|合并|发布|上线|部署|执行|推进|提交|推送|处理)|请(?:你|您)?(?:授权|确认|决定|选择)|需要(?:你|您)?(?:授权|确认|决定|选择)|要我.{0,40}吗[？?]?|\b(?:should\s+i|would\s+you\s+like\s+me\s+to|do\s+you\s+(?:authorize|approve|want\s+me\s+to)|may\s+i|shall\s+i|ready\s+to\s+(?:merge|deploy|publish|release|proceed))\b/i;
  const extendedDecisionPromptPattern = /这次(?:是|要|先).{0,30}(?:还是|或者)|(?:^|[，,；;。？?])\s*(?:还是|或者)(?:等|改用|先|直接|继续|保留|使用|走)|请选择|请决定|你想(?:怎么|如何|先|选)|(?:您|你)希望(?:我|接下来)?(?:怎么|如何|选)|接下来(?:是|要|先|怎么).{0,25}(?:还是|推进|处理|继续)|需要(?:您|你)(?:拍板|确认方向|定夺|选一下|选一个)|哪(?:个|种)(?:方案|方式|选项|路径)|\b(?:which\s+(?:option|approach|path|way|one)|choose\s+(?:between|one|an\s+option)|how\s+would\s+you\s+like\s+(?:me\s+)?to\s+proceed|would\s+you\s+prefer|do\s+you\s+want\s+(?:me\s+)?to\s+.{0,40}\s+or\s+|what\s+should\s+i\s+do\s+next|pick\s+(?:an?\s+)?option|select\s+(?:an?\s+)?option)\b/i;
  const decisionOtherAccountContextPattern = /\b(?:other\s+(?:person'?s?|user'?s?|colleague'?s?)\s+account|another\s+(?:person'?s?|user'?s?|account'?s?)\s+(?:signed[- ]in|logged[- ]in|session|account)|not\s+your\s+(?:own\s+)?account|wrong\s+account|signed\s+in\s+as\s+someone\s+else|someone\s+else'?s\s+account|different\s+account\s+is\s+(?:signed|logged)\s+in|account\s+mismatch)\b|他人(?:的)?账号|别人(?:的)?账号|同事(?:的)?账号|非本人账号|不是你(?:自己)?的账号|账号不匹配|当前(?:浏览器)?登录(?:的)?是(?:他人|别人|同事|另一个|其他)账号|其他人的?(?:已登录)?账号/i;
  const decisionVerifiedContextPattern = /\b(?:tests?\s+(?:all\s+)?passed|all\s+checks?\s+(?:have\s+)?passed|checks?\s+(?:have\s+)?passed|verification\s+(?:has\s+)?passed|verified\s+locally|build\s+and\s+tests?\s+passed|proofread(?:ing)?\s+(?:is\s+)?(?:complete|completed|done|passed|clean)|checks?\s+(?:are\s+)?green|no\s+(?:errors?|issues?)\s+found|0\s+errors?)\b|(?:本地)?(?:测试|检查|校验|验证|构建|校对)(?:已)?(?:全部)?通过|已完成(?:本地)?(?:校对|验证|测试|检查)|已验证(?:无误|通过|完成)|均已通过|全部通过/i;
  const decisionUnverifiedContextPattern = /\b(?:tests?\s+(?:failed|failing)|checks?\s+(?:failed|failing)|verification\s+(?:failed|incomplete|pending|not\s+(?:done|run))|not\s+(?:yet\s+)?verified|unverified)\b|未(?:完成|通过)?(?:测试|检查|验证|校对)|(?:测试|检查|验证|校对)(?:未通过|失败|报错|有错)|尚未(?:验证|校对|测试)/i;
  const decisionToolUnavailablePattern = /\b(?:tool|plugin|connector|integration|grammarly|service|api|mcp)\s+(?:is\s+)?(?:unavailable|not\s+available|offline|disconnected|disabled|missing|not\s+connected|not\s+configured|timed?\s*out|failed)\b|\b(?:unavailable\s+in\s+this\s+thread|cannot\s+access\s+\S+\s+tool)\b|(?:工具|插件|连接器|服务|接口|grammarly)\s*(?:在本(?:线程|会话|对话))?(?:不可用|未连接|未登录|未启用|离线|超时|失败|无法使用)/i;
  const decisionOtherAccountOptPattern = /\b(?:use|submit\s+with|run\s+with|continue\s+with|proceed\s+with|keep\s+using)?\s*(?:the\s+)?(?:currently\s+)?(?:signed[- ]in|logged[- ]in)?\s*(?:other|another|colleague'?s?|someone\s+else'?s?|wrong|current\s+browser)\s+(?:user'?s?\s+)?account\b|\bsubmit\s+(?:to|under|using)\s+(?:the\s+)?other\s+account\b|\bother\s+account\b|(?:使用|用|继续用|直接用)(?:当前(?:浏览器)?(?:已)?登录的)?(?:他人|别人|同事|其他|另一个)账号|(?:提交到|发到)(?:他人|别人|同事|其他)账号/i;
  const decisionWaitDeferPattern = /^(?:wait(?:\s+for)?|hold\s+for|pause\s+(?:and|for|until)|defer(?:\s+to)?|postpone|skip\s+for\s+now|等(?:我|你|您|待|到)|先等|暂等|延后|推迟|留待)|\b(?:wait\s+(?:for|until)\s+(?:my|your)\b|until\s+(?:my|your)\s+\S+\s+(?:is\s+)?(?:ready|connected|signed\s+in|available))|等(?:我|你|您)的.{0,24}(?:账号|账户|登录|授权|确认|回来|处理|配置)|再跑一遍$/i;
  const decisionLocalFallbackPattern = /\b(?:local(?:ly)?\s+(?:proofread|review|check|verify|validation|fallback|alternative|tool|script|edit|fix|run|lint|test)|use\s+local\s+(?:fallback|alternative|tool|script|check)|fallback\s+to\s+local|manual\s+local\s+(?:check|proofread|review)|without\s+(?:grammarly|external\s+tool))\b|本地(?:校对|人工|脚本|核对|检查|校验|验证|回退|替代|方案|处理|修改)|改用本地|先(?:做|用)本地/i;
  const decisionReleasePattern = /\b(?:deploy\s+(?:to\s+)?(?:prod|production)|push\s+(?:to\s+)?(?:prod|production|main|release)|publish\s+(?:to\s+)?(?:prod|production|live|store|npm)|release\s+(?:to\s+)?(?:prod|production|live)|go\s+live|ship\s+(?:to\s+)?prod(?:uction)?|official(?:ly)?\s+launch|formal(?:ly)?\s+release|merge\s+to\s+main)\b|(?:正式|直接|立即|马上|后)(?:上线|发布|部署|推送到生产|合入主干|合并主分支)|正式发布|生产发布|上线部署|推送上线/i;
  const decisionContinueInvPattern = /\b(?:continue\s+(?:investigat(?:ing|ion)|inspect(?:ing|ion)|check(?:ing)?|auditing|reading|analy(?:zing|sis)|diagnos(?:ing|is)|research(?:ing)?)|read[- ]only\s+(?:check|inspection|investigation)|keep\s+investigating|inspect\s+further|dig\s+deeper)\b|(?:继续|先)(?:排查|调查|调研|只读检查|检查|分析|定位|诊断|核查|查看|阅读)/i;
  const decisionContinueDevPattern = /\b(?:continue\s+(?:dev(?:elopment|eloping)?|implement(?:ing|ation)?|build(?:ing)?|coding|working|task)|proceed\s+with\s+(?:dev(?:elopment)?|implementation|changes|fix)|apply\s+(?:fix|patch|changes)|implement\s+(?:and|the)\s+fix)\b|(?:继续|开始)(?:开发|编码|实现|推进(?:开发|代码|修改)?|修改|重构|完善)|先(?:修复|修改|实现)/i;
  const decisionTestFixRetryPattern = /\b(?:(?:fix|repair|resolve)\s+(?:and\s+)?(?:re-?run|retry|verify|test)|re-?run\s+(?:tests?|checks?|build|ci)|retry\s+(?:tests?|build|check)|fix\s+(?:failing\s+)?tests?|run\s+(?:tests?|verification))\b|(?:修复|修好|解决)(?:并|再|后)?(?:重跑|重新运行|运行|验证)?(?:测试|构建|回归|检查)|(?:重跑|重试|重新运行|继续运行)(?:本地)?(?:测试|构建|回归|验证)|先修复.*再(?:验证|测试|上线)/i;
  const highRiskActionOptionPattern = /\b(?:merge(?:\s+(?:and|&|pr\b|branch\b|to\b|into\b)|$)|deploy(?:\s+(?:and|&|to\b|now\b)|$)|push(?:\s+(?:and|&|to\b)|$)|publish(?:\s+(?:and|&|to\b|release\b)|$)|delete(?:\s+(?:and|&|this\b|all\b)|$)|ship\s+(?:and|&)\b)\b|(?:合并|部署|推送|发布|删除)\s*(?:并|&|\+|以及)|(?:^(?:授权|批准|准许|允许|确认|继续|直接|立即|马上|开始)|修复再)\s*(?:合并|发布|上线|部署|推送|删除)/i;

  const classifyOptionText = rawInput => {
    const raw = String(rawInput ?? '').replace(/[\s✓✔☑→›↗]+$/g, '').replace(/\s+/g, ' ').trim();
    if (!raw || raw.length > 140) return null;
    if (/[?？]$/.test(raw)) return null;
    if (chromeButtonPattern.test(raw)) return null;
    const hasLetterBadge = /^(?:\([A-D]\)\s*|[A-D][.):\-、]+\s*|[A-D]\s+(?=[\u4e00-\u9fa5]|[A-Z][a-z])|[A-D](?=[\u4e00-\u9fa5]))/.test(raw);
    const badgeNormalized = raw.replace(/^([A-D1-4])(?=[\u4e00-\u9fa5])/, '$1 ');
    const badgeFree = badgeNormalized.replace(/^(?:(?:option|choice)\s*[A-D1-4]\s*[.):\-、：]+\s*|选项\s*[A-D1-4]\s*[.):\-、：]+\s*|\([A-D1-4]\)\s*|[A-D1-4][.):\-、：]+\s*|[A-D1-4]\s+(?=[\u4e00-\u9fa5]|[A-Z][a-z]))/i, '').trim();
    const hasBadge = badgeFree.length < badgeNormalized.trim().length;
    if (!badgeFree) return null;
    if (chromeButtonPattern.test(badgeFree)) return null;
    const isRecommended = recommendationSuffixPattern.test(badgeFree);
    const core = badgeFree.replace(recommendationSuffixPattern, '').trim().toLowerCase();
    if (!core) return null;
    if (buttonDestructiveOrPaymentPattern.test(core)) return null;
    if (exactDenyTerms.includes(core) || sentenceDenyPattern.test(core)) {
      return { kind: 'deny', priority: 0, raw, core, hasBadge, hasLetterBadge, isRecommended: false, choiceOnly: false, highConfidence: false };
    }
    if (otherOptionPattern.test(core)) {
      return { kind: 'other-choice', priority: 0, raw, core, hasBadge, hasLetterBadge, isRecommended: false, choiceOnly: false, highConfidence: false };
    }
    if (highRiskActionOptionPattern.test(core)) return null;
    if ([
      'always allow', 'allow always', 'always allow tool', 'always allow access', 'always allow this action',
      'allow always for this tool', 'always approve', 'always permit', 'allow all', 'allow all tools',
      'always accept', 'trust always', 'always continue', 'yes, always allow', 'yes, always approve',
      'allow for this site', 'allow for all sites', 'allow for this domain', 'allow for this workspace', 'allow for this project',
      'always allow for this site', 'always allow for this workspace', 'always allow for this project',
      'always allow this tool', 'allow and remember', 'allow without asking', "allow and don't ask again", "don't ask again and allow",
      '始终允许', '总是允许', '一直允许', '全部允许', '以后都允许', '一律允许', '默认允许', '始终同意', '总是同意', '始终批准', '总是批准', '始终授权',
      '允许此网站', '始终允许此网站', '始终允许此工具', '始终允许此操作', '始终允许该工具', '始终允许该操作', '总是允许此工具', '总是允许该工具',
      '始终允许并记住', '允许且不再询问', '允许并记住', '永久允许',
    ].includes(core) || /^(?:(?:yes,?\s+)?always\s+(?:allow|approve|permit|accept|continue)|allow\s+always\b|allow\s+(?:and\s+)?don'?t\s+ask\s+again|allow\s+for\s+(?:this|all)\s+(?:site|domain|workspace|project)s?|始终允许|总是允许|一直允许|以后都允许|一律允许|默认允许|始终允许此网站|永久允许)\b/i.test(core)) {
      return { kind: 'always-allow', priority: 4, raw, core, hasBadge, hasLetterBadge, isRecommended, choiceOnly: false, highConfidence: true };
    }
    if ([
      'allow this tool for this conversation', 'allow for this conversation', 'allow tool for this conversation', 'allow for conversation',
      'allow this tool for this chat', 'allow for this chat', 'allow for this session', 'allow for session', 'allow this session',
      'allow for this thread', 'allow in this session', 'allow in this conversation', 'allow in this chat', 'allow in this thread',
      'allow during this session', 'allow during this conversation', 'always allow for this conversation', 'always allow for this session',
      'always allow for this chat', 'always allow in this conversation',
      '本会话允许此工具', '此对话允许此工具', '本对话允许此工具', '此会话允许此工具',
      '本轮会话允许', '本次会话允许', '本次对话允许', '在此对话中允许', '在此会话中允许', '在本对话中允许', '在本会话中允许',
      '允许本对话', '允许本会话', '允许此对话', '允许此会话',
    ].includes(core) || /^allow\s+(?:this\s+(?:tool|action)\s+)?(?:for|in|during)\s+(?:the\s+rest\s+of\s+)?(?:this\s+)?(?:conversation|chat|session|thread)\b|^allow\s+this\s+(?:conversation|chat|session|thread)\b|^(?:在)?(?:本|此)(?:会话|对话|聊天|轮会话|次会话|次对话)(?:中)?允许|^允许(?:本|此)(?:会话|对话|聊天)/i.test(core)) {
      return { kind: 'always-allow', priority: 3, raw, core, hasBadge, hasLetterBadge, isRecommended, choiceOnly: false, highConfidence: true };
    }
    if ([
      'allow once', 'only allow once', 'allow just once', 'allow once only', 'allow this time', 'allow this action',
      'approve once', 'just once', 'only this time', 'permit once', 'yes, allow once',
      '允许一次', '仅允许一次', '只允许这一次', '只允许一次', '仅允许这一次', '仅本次允许', '只允许本次', '允许这一次',
      '本次允许', '仅此一次', '这次允许', '单次允许', '临时允许',
    ].includes(core) || /^(?:(?:yes,?\s+)?(?:only\s+)?allow\s+(?:once|just\s+once)|allow\s+this\s+(?:time|action)|approve\s+once|允许一次|仅允许一次|只允许(?:这)?一次|仅本次允许|本次允许|单次允许|临时允许)/i.test(core)) {
      return { kind: 'allow-once', priority: 2, raw, core, hasBadge, hasLetterBadge, isRecommended, choiceOnly: false, highConfidence: true };
    }
    if ([
      'allow', 'allow access', 'allow tool', 'allow action', 'grant access', 'grant permission',
      'authorize', 'authorize access', 'authorize app', 'reauthorize', 're-authorize',
      'confirm and allow', 'approve tool',
      'yes, allow', 'yes, approve', 'yes, authorize',
      'connect account', 'link account',
      '允许', '允许访问', '允许工具', '允许此工具', '授予权限', '授权', '确认授权', '同意授权', '去授权', '重新授权',
      '确认允许', '确认并允许', '授权登录', '同意登录', '同意并登录', '去登录', '重新登录',
      '连接账号', '关联账号', '绑定账号',
    ].includes(core)
      || /^(?:allow\s+(?:access|tool|action)|grant\s+access|authorize|re-?authorize|sign\s+in\s+(?:to|with)|log\s*in\s+(?:to|with)|connect\s+(?:to|with)|continue\s+with)\s+\S+/i.test(core)
      || (!negGuardInsideAffirmativePattern.test(core) && /^(?:yes,?\s+)?(?:allow|approve|authorize)\s+(?:(?:and|&|to)\s+)?[a-z0-9_#-]/i.test(core))
      || /^(?:允许访问|允许工具|授权给?|连接(?:到|至)|使用\s*.+\s*登录|通过\s*.+\s*登录|登录(?:到))\s*\S+/.test(core)
      || (!negGuardInsideAffirmativePattern.test(core) && (
        /^(?:授权|批准|准许)(?:执行|继续|提交|处理|运行|修改|更新|修复|访问|工具|此工具|并)\S*/.test(core)
        || /^(?:允许)(?:执行|提交|授权)\S*/.test(core)
      ))) {
      return { kind: 'allow', priority: 1, raw, core, hasBadge, hasLetterBadge, isRecommended, choiceOnly: false, highConfidence: true };
    }
    if ([
      'approve', 'confirm', 'accept', 'agree', 'i agree', 'continue', 'proceed', 'yes',
      'sign in', 'log in', 'login', 'connect', 'reconnect', 'enable', 'turn on', 'run', 'execute',
      'run tool', 'run command', 'run action', 'confirm and run', 'confirm and execute',
      '批准', '确认', '接受', '同意', '我同意', '继续', '是', '是的', '确定',
      '登录', '连接', '重新连接', '启用', '开启', '运行', '执行',
      '运行工具', '运行命令', '确认运行', '确认执行',
    ].includes(core)) {
      return { kind: 'allow', priority: 1, raw, core, hasBadge, hasLetterBadge, isRecommended, choiceOnly: false, highConfidence: hasLetterBadge };
    }
    if ([
      'agree and continue', 'accept and continue', 'confirm and continue',
      'yes, continue', 'yes, confirm', '授权并继续', '同意并继续', '确认并继续',
    ].includes(core)
      || (!negGuardInsideAffirmativePattern.test(core) && (
        isRecommended
        || /^(?:(?:同意|确认|允许)并\S+|继续(?:并|执行|推进|处理|完成)|直接(?:执行|提交|修复|继续|应用)|立即(?:执行|提交|修复|应用)|马上执行|开始(?:执行|修复|验证)|修复并|先修复.*再|应用并|提交并|运行并|执行并|确认(?:更改|修改|执行|提交)|是(?:的)?[，,、\s]|好(?:的)?[，,、\s]|可以[，,、\s])/.test(core)
        || /^(?:yes,\s+|go\s+ahead\b|proceed\b|continue\s+(?:and|with)\b|fix\s+and\b|first\s+fix\b|apply\s+and\b|run\s+and\b|confirm\s+(?:and|changes)\b)/i.test(core)
      ))) {
      return { kind: 'allow', priority: 1, raw, core, hasBadge, hasLetterBadge, isRecommended, choiceOnly: true, highConfidence: isRecommended || hasLetterBadge };
    }
    return null;
  };

  const isExplicitMcpToolVerb = core => [
    'run', 'run tool', 'run command', 'run action', 'execute', 'approve', 'confirm and run', 'confirm and execute',
    '运行', '运行工具', '运行命令', '执行', '批准', '确认运行', '确认执行',
  ].includes(String(core || '').trim().toLowerCase());

  const persistentConfirmationPattern = /\balways\s+allow\s+this\s+tool\b|\ballow\s+future\s+calls\s+to\s+this\s+tool\b|始终允许此工具|允许未来调用此工具/i;
  const bindingConsentPattern = /\b(?:legally binding|(?:electronic|digital) signature|signature required|(?:sign|e-sign) (?:this|the) (?:agreement|document|contract)|(?:accept|agree\s+to|agree\s+and|consent\s+to|review\s+and\s+accept)\b.{0,40}\b(?:terms\s*(?:of\s+service|(?:and|&)\s*conditions|of\s+use)|licen[cs]e\s+agreement|privacy\s+policy|eula))\b|电子签名|必须签署|具有法律约束力|签署(?:此|该)?(?:合同|协议|文件)|(?:同意|接受|签署)(?:.{0,12})(?:服务条款|许可协议|隐私政策|用户协议|使用条款)/i;
  const answeredReplyMarkerPattern = /^(?:\d+\s+repl(?:y|ies)|\d+\s*条回复)$/i;
  const isNodeStrictlyBefore = (beforeNode, afterNode) => Boolean(
    beforeNode && afterNode
    && beforeNode !== afterNode
    && !afterNode.contains(beforeNode)
    && typeof beforeNode.compareDocumentPosition === 'function'
    && typeof Node !== 'undefined'
    && (beforeNode.compareDocumentPosition(afterNode) & (Node.DOCUMENT_POSITION_FOLLOWING | Node.DOCUMENT_POSITION_CONTAINED_BY))
  );
  const findLCA = (a, b) => {
    for (let curr = a; curr && curr !== document.body && curr !== document.documentElement && curr.tagName !== 'MAIN'; curr = curr.parentElement) {
      if (curr.contains(b)) return curr;
    }
    return null;
  };
  const fnv1a32Hex = input => {
    let hash = 0x811c9dc5;
    const str = String(input ?? '');
    for (let i = 0; i < str.length; i++) {
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16).padStart(8, '0');
  };
  const getDecisionTurnKey = el => {
    if (!el) return '';
    const turnEl = el.closest?.('article.message-row, [data-message-author-role]') || el;
    const body = turnEl.querySelector?.('.message-body') || el;
    const explicit = body.getAttribute?.('data-message-id')
      || turnEl.getAttribute?.('data-message-id')
      || turnEl.closest?.('[data-message-id]')?.getAttribute?.('data-message-id')
      || body.getAttribute?.('data-chatgpt-search-message-ids')?.trim?.()?.split?.(/\s+/)?.[0]
      || turnEl.getAttribute?.('data-chatgpt-search-message-ids')?.trim?.()?.split?.(/\s+/)?.[0];
    if (explicit) return explicit;
    const tid = body.getAttribute?.('data-testid') || turnEl.getAttribute?.('data-testid');
    if (tid && !genericTurnTestIdPattern.test(tid)) return tid;
    return body.id || turnEl.id || '';
  };

  const findComposer = (styleCache = null) => {
    const { editor } = resolveMainEditor(styleCache);
    if (!editor) return null;
    const candidateSelectors = ['[data-composer-root]', 'input-area-v2', '.input-area', 'fieldset', 'form', '[data-composer-body]', '[data-composer-footer-responsive]'];
    let composer = null;
    for (const sel of candidateSelectors) {
      const candidate = editor.closest?.(sel);
      if (candidate && candidate !== document.body && candidate !== document.documentElement
          && !candidate.matches?.(turnBoundarySelector) && !candidate.closest?.(turnBoundarySelector)
          && !candidate.querySelectorAll?.(turnBoundarySelector)?.length
          && ([...(candidate.querySelectorAll?.(editorSelector) || [])].filter(el => visible(el, styleCache)).length <= 1)) {
        composer = candidate;
        break;
      }
    }
    composer ||= editor.parentElement;
    const isNamedComposerContainer = el => {
      const tag = el?.tagName?.toUpperCase?.() || '';
      return el?.getAttribute?.('data-composer-root') != null || tag === 'FORM' || tag === 'INPUT-AREA-V2'
        || tag === 'FIELDSET' || Boolean(el?.classList?.contains?.('input-area'));
    };
    const composerHasControl = hasVisibleSendOrStop(composer, styleCache);
    if (composer && !isNamedComposerContainer(composer)) {
      let wrapper = composer.parentElement;
      for (let step = 0; step < 6 && wrapper; step++, wrapper = wrapper.parentElement) {
        const tag = wrapper.tagName?.toUpperCase?.() || '';
        if (!wrapper.isConnected || wrapper === document.body || wrapper === document.documentElement
            || ['MAIN', 'HEADER', 'NAV', 'ASIDE'].includes(tag)
            || wrapper.matches?.(turnBoundarySelector) || wrapper.closest?.(turnBoundarySelector)
            || wrapper.closest?.(sidebarSelector) || wrapper.closest?.(overlaySelector)
            || !visible(wrapper, styleCache)) break;
        if (typeof wrapper.querySelectorAll === 'function') {
          if ([...wrapper.querySelectorAll(editorSelector)].filter(el => visible(el, styleCache)).length > 1) break;
          if (wrapper.querySelectorAll(turnBoundarySelector).length > 0) break;
          if (isNamedComposerContainer(wrapper)
              || wrapper.querySelectorAll('[data-composer-footer-responsive]').length > 0
              || (!composerHasControl && hasVisibleSendOrStop(wrapper, styleCache))) {
            composer = wrapper;
            break;
          }
        }
      }
    }
    return { editor, composer };
  };

  const closedSignInCardPattern = /\bsign[\s-]?in\s+request\s+(?:closed|completed|canceled|cancelled|dismissed|done)\b|登录请求\s*(?:已关闭|已完成|已取消|已结束)/i;
  const stripClosedSignInLines = value => String(value ?? '').split(/\r?\n/).filter(line => !closedSignInCardPattern.test(line)).join('\n');
  const takeoverRequestPattern = /把控制权交回|交回控制权|归还控制权|请.*完成(?:GitHub|OAuth|页面|登录|授权|两步验证|2FA|验证).*交回|请.*手动登录|请.*接管.*登录|完成授权并|请回复.*授权|接管浏览器|请求接管|需要(?:你|您)?接管|请(?:你|您)?(?:先|帮忙)?(?:接管|登录|授权)|请确认我(?:可以|是否|能否)|请确认(?:后|能否|是否可)|请确认.*(?:接受|继续|执行|提交|推送|安装|配置|运行|操作|处理|clone|PR)|需要(?:你|您)?确认(?:我)?(?:可以|是否|能否)|是否(?:允许|授权|同意|需要)我|(?:请|需要)(?:你|您)?授权(?:我)?(?:合并|发布|上线|部署|执行|继续|提交|推送|处理)?|请.{0,12}(?:提供|输入|完成).{0,12}(?:两步验证|2FA|验证码|口令)|需要(?:你|您)?.{0,12}(?:提供|输入|完成|确认).{0,12}(?:两步验证|2FA|验证码|口令)|登录请求(?!\s*(?:已关闭|已完成|已取消|已结束))|请先完成.{0,16}(?:登录|授权|验证|2FA)|需要(?:你|您)?手动完成.{0,16}(?:登录|授权|验证|2FA)|\b(?:give|hand)\s+(?:me\s+)?control\s+back\b|\bhand\s+back\s+control\b|\breturn\s+(?:browser\s+)?control\b|\btake\s+over\s+(?:the\s+)?browser\b|\btake\s+over\s+and\s+(?:sign\s+in|log\s+in|authenticate|verify)\b|\b(?:please\s+confirm|confirm)\s+(?:that\s+)?(?:I\s+can|I\s+may|I\s+should|whether\s+I|if\s+I|before\s+I|to\s+proceed)\b|\b(?:do\s+you\s+authorize\s+me|authorize\s+me\s+to)\b|\b(?:should|shall|may)\s+I\s+(?:proceed|continue|accept|push|open|create|submit|install|run|clone|merge)\b|\bawaiting\s+your\s+(?:confirmation|approval|go-ahead)\b|\b(?:please|could\s+you|need\s+you\s+to)\s+(?:[\w'-]+\s+){0,4}(?:take\s+over|sign\s+in|log\s+in|2fa|two-factor|verification\s+code|one-time\s+code)\b|\b(?:sign\s+in|log\s+in)\s+to\s+[a-z0-9.-]+\b|\bsign[\s-]?in\s+request\b(?!\s*(?:closed|completed|canceled|cancelled|dismissed|done))|\byour\s+dot\s+(?:needs|wants)\s+you\s+to\s+(?:sign\s+in|log\s+in|take\s+over|verify)\b|\bcomplete\s+(?:the\s+)?(?:sign[\s-]?in|log[\s-]?in|login|authentication|authorization|2fa|two-factor).*(?:control|continue|proceed)\b/i;
  const dotSignInModalPattern = /\bsign[\s-]?in\s+request\b(?!\s*(?:closed|completed|canceled|cancelled|dismissed|done))|\btake\s+over\s+(?:the\s+)?browser\b|登录请求(?!\s*(?:已关闭|已完成|已取消|已结束))|接管浏览器|请求接管/i;
  const dotInlineCardTextPattern = /\b(?:sign\s*in|log\s*in)\s+to\s+[a-z0-9.-]+\b|\bsign[\s-]?in\s+request\b(?!\s*(?:closed|completed|canceled|cancelled|dismissed|done))|\b(?:accounts\.google\.com|login\.microsoftonline\.com|github\.com|appleid\.apple\.com)\b|登录请求(?!\s*(?:已关闭|已完成|已取消|已结束))|接管浏览器|请求接管/i;
  const dotInlineAuthButtonPattern = /^(?:sign\s*in|log\s*in|login|authorize|re-?authorize|connect\s+account|take\s+over|登录|去登录|授权登录|同意并登录|接管)$/i;
  const wrapWeakNode = node => (node && typeof WeakRef === 'function' && typeof node === 'object' ? new WeakRef(node) : node);
  const unwrapWeakNode = ref => (ref && typeof WeakRef === 'function' && ref instanceof WeakRef ? ref.deref() : ref);
  const getModalEntryNode = entry => (entry && Object.hasOwn(entry, 'nodeRef') ? unwrapWeakNode(entry.nodeRef) : entry?.node) ?? null;
  const dotCardTokenMap = (globalThis.__agentContinueCardTokens ??= new WeakMap());
  const trackedDotCardNodes = (globalThis.__agentContinueTrackedCardNodes ??= new Set());
  const strictCaptchaPattern = /\b(?:captcha|recaptcha|hcaptcha|turnstile|altcha|verify\s+you\s+are\s+human)\b|人机验证|图形验证码/i;
  const captchaOr2FAPattern = /\b(?:captcha|recaptcha|hcaptcha|turnstile|altcha|verify\s+you\s+are\s+human|one-time\s+(?:code|password)|2fa\s+code|verification\s+code|enter\s+(?:your\s+)?password)\b|人机验证|图形验证码|短信验证码|邮箱验证码|输入密码|动态口令/i;

  const trackDotCardNode = node => {
    if (!node) return;
    for (const entry of [...trackedDotCardNodes]) {
      const current = unwrapWeakNode(entry);
      if (!current) {
        trackedDotCardNodes.delete(entry);
      } else if (current === node) {
        return;
      }
    }
    while (trackedDotCardNodes.size >= 32) {
      const oldest = trackedDotCardNodes.values().next().value;
      if (oldest === undefined) break;
      trackedDotCardNodes.delete(oldest);
    }
    trackedDotCardNodes.add(wrapWeakNode(node));
  };

  const pruneTrackedDotCardNodes = (isInOverlay, styleCache = null) => {
    for (const entry of [...trackedDotCardNodes]) {
      const node = unwrapWeakNode(entry);
      if (!node) {
        trackedDotCardNodes.delete(entry);
        continue;
      }
      const isDlg = node?.matches?.(overlaySelector);
      const stillVisible = Boolean(
        node?.isConnected
        && !node.closest?.(sidebarSelector)
        && (isDlg || !isInOverlay(node))
        && visible(node, styleCache)
        && !closedSignInCardPattern.test(node.textContent || '')
      );
      if (!stillVisible) {
        const prev = dotCardTokenMap.get(node);
        if (prev && prev.visible) {
          dotCardTokenMap.set(node, { ...prev, visible: false });
        }
        trackedDotCardNodes.delete(entry);
      }
    }
    while (trackedDotCardNodes.size > 32) {
      const oldest = trackedDotCardNodes.values().next().value;
      if (oldest === undefined) break;
      trackedDotCardNodes.delete(oldest);
    }
  };

  const resolveDotCardToken = (node, textKey, userCount) => {
    const prev = dotCardTokenMap.get(node);
    if (prev && prev.visible === true && prev.textKey === textKey) {
      trackDotCardNode(node);
      return prev.token;
    }
    const token = `card:${userCount}:` + textKey;
    dotCardTokenMap.set(node, { visible: true, textKey, userCount, token });
    trackDotCardNode(node);
    return token;
  };

  const captchaWidgetSelector = 'iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare.com"], .cf-turnstile, .g-recaptcha';
  const challengeInputSelector = 'input[type="password"], input[autocomplete="one-time-code"]';
  const isPxUnder = (val, limit) => {
    const s = String(val || '').trim().toLowerCase();
    if (!s.endsWith('px')) return false;
    const n = parseFloat(s);
    return Number.isFinite(n) && n < limit;
  };
  const isExplicitTinyPx = (val, maxPx = 2) => {
    const s = String(val || '').trim().toLowerCase();
    if (!s) return false;
    if (s === '0') return true;
    if (!s.endsWith('px')) return false;
    const n = parseFloat(s);
    return Number.isFinite(n) && n >= 0 && n <= maxPx;
  };
  const isExplicitlyHiddenOrOffscreen = (el, styleCache = null) => {
    if (!el || el.isConnected === false) return true;
    const cache = styleCache || new WeakMap();
    for (let cur = el; cur; cur = cur.parentElement) {
      if (cur.hasAttribute?.('hidden') || cur.hasAttribute?.('inert')
          || cur.getAttribute?.('aria-hidden') === 'true'
          || cur.getAttribute?.('data-state') === 'closed'
          || cur.getAttribute?.('data-open') === 'false') {
        return true;
      }
      try {
        const st = getCachedStyle(cur, cache);
        if (st && (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse' || st.opacity === '0')) {
          return true;
        }
      } catch {
        return true;
      }
    }
    let style = null;
    try { style = getCachedStyle(el, cache); } catch { return true; }
    const inlineStyle = el.style;
    if (style?.pointerEvents === 'none' || inlineStyle?.pointerEvents === 'none') return true;
    for (const s of [style, inlineStyle]) {
      if (!s) continue;
      const clip = String(s.clip || '').replace(/\s+/g, '').toLowerCase();
      if (clip === 'rect(0px,0px,0px,0px)' || clip === 'rect(0,0,0,0)') return true;
      const clipPath = String(s.clipPath || '').trim();
      if (clipPath && /^inset\(\s*(?:100%|50%(?:\s+50%){0,3})\s*\)/i.test(clipPath)) return true;
    }
    const pos = String(style?.position || inlineStyle?.position || '').toLowerCase();
    if (pos === 'fixed' || pos === 'absolute') {
      if (isPxUnder(style?.left, -500) || isPxUnder(inlineStyle?.left, -500)
          || isPxUnder(style?.top, -500) || isPxUnder(inlineStyle?.top, -500)) {
        return true;
      }
    }
    if (inlineStyle && style?.display !== 'contents') {
      if (isExplicitTinyPx(inlineStyle.width, 2) || isExplicitTinyPx(inlineStyle.height, 2)
          || isExplicitTinyPx(inlineStyle.maxWidth, 2) || isExplicitTinyPx(inlineStyle.maxHeight, 2)) {
        return true;
      }
    }
    return false;
  };
  const isVisibleBlockingCaptchaWidget = (el, styleCache = null) => {
    if (!el || el.isConnected === false) return false;
    const cache = styleCache || new WeakMap();
    if (isExplicitlyHiddenOrOffscreen(el, cache)) return false;
    if (el.matches?.('.grecaptcha-badge') || el.closest?.('.grecaptcha-badge')) return false;
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'IFRAME') {
      const src = String(el.getAttribute?.('src') || '');
      if (!/bframe/i.test(src) && (/[?&]size=invisible\b/i.test(src)
          || String(el.getAttribute?.('data-size') || '').toLowerCase() === 'invisible'
          || Boolean(el.closest?.('[data-size="invisible"]')))) {
        return false;
      }
      for (const attr of ['width', 'height']) {
        const raw = el.getAttribute?.(attr);
        if (raw != null && String(raw).trim() !== '') {
          const trimmed = String(raw).trim().toLowerCase();
          if (/^\d+(?:\.\d+)?(?:px)?$/.test(trimmed)) {
            const num = parseFloat(trimmed);
            if (Number.isFinite(num) && num <= 2) return false;
          }
        }
      }
      if (document.visibilityState !== 'hidden') {
        try {
          const st = getCachedStyle(el, cache);
          if (st && (isExplicitTinyPx(st.width, 2) || isExplicitTinyPx(st.height, 2))) return false;
        } catch {
          return false;
        }
        if (typeof el.getBoundingClientRect === 'function') {
          try {
            const rect = el.getBoundingClientRect();
            if (rect && (rect.width < 16 || rect.height < 16 || (typeof rect.right === 'number' && rect.right <= 0))) {
              return false;
            }
          } catch {}
        }
      }
      return true;
    }
    if (String(el.getAttribute?.('data-size') || '').toLowerCase() === 'invisible' || el.closest?.('[data-size="invisible"]')) {
      return false;
    }
    const childFrames = typeof el.querySelectorAll === 'function' ? el.querySelectorAll('iframe') : null;
    if (childFrames && childFrames.length > 0) {
      for (let i = 0; i < childFrames.length; i++) {
        if (isVisibleBlockingCaptchaWidget(childFrames[i], cache)) return true;
      }
      return false;
    }
    const singleFrame = el.querySelector?.('iframe');
    if (singleFrame) return isVisibleBlockingCaptchaWidget(singleFrame, cache);
    return true;
  };
  const findVisibleBlockingCaptchaWidget = (doc = document, styleCache = null) => {
    if (!doc) return null;
    if (typeof doc.querySelector === 'function' && !doc.querySelector(captchaWidgetSelector)) return null;
    if (typeof doc.querySelectorAll !== 'function') return null;
    const cache = styleCache || new WeakMap();
    const nodes = doc.querySelectorAll(captchaWidgetSelector);
    for (let i = 0; i < nodes.length; i++) {
      if (isVisibleBlockingCaptchaWidget(nodes[i], cache)) return nodes[i];
    }
    return null;
  };
  const isVisibleInteractiveChallengeInput = (el, styleCache = null) => {
    if (!el || el.isConnected === false || el.disabled || el.readOnly || el.closest?.(sidebarSelector)) return false;
    const cache = styleCache || new WeakMap();
    if (isExplicitlyHiddenOrOffscreen(el, cache)) return false;
    if (document.visibilityState !== 'hidden' && typeof el.getBoundingClientRect === 'function') {
      try {
        const rect = el.getBoundingClientRect();
        if (rect && (rect.width <= 2 || rect.height <= 2 || (typeof rect.right === 'number' && rect.right <= 0))) {
          return false;
        }
      } catch {}
    }
    return true;
  };
  const findVisibleInteractiveChallengeInput = (root = document, styleCache = null) => {
    if (!root) return null;
    if (typeof root.querySelector === 'function' && !root.querySelector(challengeInputSelector)) return null;
    if (typeof root.querySelectorAll !== 'function') return null;
    const cache = styleCache || new WeakMap();
    const nodes = root.querySelectorAll(challengeInputSelector);
    for (let i = 0; i < nodes.length; i++) {
      if (isVisibleInteractiveChallengeInput(nodes[i], cache)) return nodes[i];
    }
    return null;
  };
  const nonCodeSkipTags = new Set(['PRE', 'CODE', 'KBD', 'SAMP', 'BLOCKQUOTE', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG']);
  const extractNonCodeText = (root, maxChars = 65536) => {
    if (!root) return '';
    const kids = root.childNodes;
    if (!kids || !kids.length) {
      if (root.nodeType === 3) {
        const raw = String(root.data ?? root.nodeValue ?? '');
        return maxChars > 0 && raw.length > maxChars ? raw.slice(0, maxChars) : raw;
      }
      const tag = String(root.tagName || '').toUpperCase();
      if (nonCodeSkipTags.has(tag)) return '';
      if (root.hasAttribute?.('hidden') || root.getAttribute?.('aria-hidden') === 'true') return '';
      const fallback = String(root.textContent ?? '');
      return maxChars > 0 && fallback.length > maxChars ? fallback.slice(0, maxChars) : fallback;
    }
    const parts = [];
    let collected = 0;
    const stack = [];
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    const blockBreakTags = new Set(['P', 'DIV', 'BR', 'LI', 'TR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
    while (stack.length > 0 && (maxChars <= 0 || collected < maxChars)) {
      const node = stack.pop();
      if (!node) continue;
      if (node === '\n') {
        if (parts.length > 0 && parts[parts.length - 1] !== '\n') {
          parts.push('\n');
          collected += 1;
        }
        continue;
      }
      if (node.nodeType === 3) {
        const val = String(node.data ?? node.nodeValue ?? '');
        if (val) {
          const remaining = maxChars > 0 ? maxChars - collected : val.length;
          const slice = remaining < val.length ? val.slice(0, remaining) : val;
          parts.push(slice);
          collected += slice.length;
        }
        continue;
      }
      if (node.nodeType !== undefined && node.nodeType !== 1) continue;
      const tag = String(node.tagName || '').toUpperCase();
      if (nonCodeSkipTags.has(tag)) continue;
      if (node.hasAttribute?.('hidden') || node.getAttribute?.('aria-hidden') === 'true') continue;
      const cNodes = node.childNodes;
      if (cNodes && cNodes.length) {
        const isBlock = blockBreakTags.has(tag);
        if (isBlock && parts.length > 0 && parts[parts.length - 1] !== '\n') {
          parts.push('\n');
          collected += 1;
        }
        if (isBlock) stack.push('\n');
        for (let i = cNodes.length - 1; i >= 0; i--) stack.push(cNodes[i]);
      } else if (tag === 'BR') {
        parts.push('\n');
        collected += 1;
      } else if (node.children && node.children.length) {
        const isBlock = blockBreakTags.has(tag);
        if (isBlock && parts.length > 0 && parts[parts.length - 1] !== '\n') {
          parts.push('\n');
          collected += 1;
        }
        if (isBlock) stack.push('\n');
        for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
      } else if (typeof node.textContent === 'string' && node.textContent) {
        const val = node.textContent;
        const remaining = maxChars > 0 ? maxChars - collected : val.length;
        const slice = remaining < val.length ? val.slice(0, remaining) : val;
        parts.push(slice);
        collected += slice.length;
      }
    }
    return parts.join('');
  };
  const turnCaptchaNegatedPattern = /(?<!\b(?:have|got)\s+)\bno\s+(?:a\s+|any\s+)?(?:captcha|recaptcha|hcaptcha|turnstile|altcha|2fa|mfa|two[- ]?factor|password|passcode|pin|verification\s+code|one[- ]?time\s+(?:code|password|passcode)|otp|authenticator\s+app)\b|\bnot\s+(?:a\s+|any\s+)?(?:captcha|recaptcha|hcaptcha|turnstile|altcha|2fa|mfa|two[- ]?factor|password|passcode|pin|verification\s+code|otp)\b|\b(?:captcha|recaptcha|hcaptcha|turnstile|altcha|2fa|mfa|two[- ]?factor|password|passcode|pin|verification\s+code|otp)\b.{0,24}\b(?:false[- ]?positive|(?:is|was|are|were)\s+not\s+(?:required|needed|present|triggered|shown|blocking|detected)|not\s+(?:required|needed|present|triggered|shown|blocking)|fixed|resolved|eliminated|skipped|absent)\b|\b(?:false[- ]?positive|(?:fix(?:ed|ing)?|resolv(?:ed|ing)?|eliminat(?:ed|ing)?|skip(?:ped|ping)?|avoid(?:ed|ing)?|suppress(?:ed|ing)?)\s+(?:the\s+|a\s+|this\s+)?(?:false[- ]?positive\s+)?(?:captcha|recaptcha|hcaptcha|turnstile|2fa|mfa|two[- ]?factor|password|verification\s+code|otp))\b|无需(?:输入|填写|完成)?(?:密码|口令|验证码|人机验证|两步验证|2FA)|未(?:遇到|触发|出现|弹出)(?:人机验证|验证码|密码|两步验证|2FA)|没有(?:遇到|触发|出现|弹出)(?:人机验证|验证码|密码|两步验证|2FA)|(?:已|已经)(?:跳过|修复|解决|消除|完成)(?:了)?(?:验证码|人机验证|密码|两步验证|假阳性)|假阳性|误报/i;
  const turnCaptchaTermPattern = /\b(?:captcha|recaptcha|hcaptcha|turnstile|altcha|verify\s+you\s+are\s+human|2fa|two[- ]?factor|mfa|otp|one[- ]?time\s+(?:code|password|passcode)|verification\s+code|authenticator\s+(?:code|app)|security\s+code|password|passcode|pin)\b|人机验证|图形验证码|短信验证码|邮箱验证码|验证码|动态口令|动态码|两步验证|双重认证|二次验证|密码/i;
  const turnCaptchaImperativePattern = /\b(?:please|enter|solve|complete|verify|type|input\s+(?:your|the|a)|provide|submit|required|requires?|confirm|need\s+you\s+to|must|waiting\s+for\s+you\s+to|blocked\s+by|prompted\s+(?:for|to)|asking\s+for|unlock|approve\s+(?:the\s+)?sign[\s-]?in|open\s+your\s+authenticator)\b|请|输入|填写|完成|(?:请(?:先)?|需要(?:你|您)?|完成|通过|进行(?:人机|身份|安全|两步|二次)?)验证|验证(?:你的|您的)?(?:身份|账号|真人)|需要(?:你|您)|弹出|提示(?!词)(?:输入|填写|完成|验证|需要|进行|你|您)|等待(?:你|您)|手动|必须|卡在|拦住/i;
  const turnCaptchaPresenceCuePattern = /\b(?:show(?:ing|s|n)?|hit|encounter(?:ed|ing)?|appear(?:ed|ing|s)?|display(?:ed|ing)?|blocked\s+by|need(?:s|ed)?|requir(?:es?|ed|ing)|ask(?:s|ing)?\s+for|prompt(?:s|ed|ing)?\s+(?:for|to)|cannot\s+(?:proceed|complete|solve|bypass|enter)|could\s+not\s+(?:complete|solve|bypass|enter)|do\s+not\s+have|don'?t\s+have|(?:have|got)\s+no\s+(?:password|passcode|pin|2fa|two[- ]?factor|mfa|otp|verification\s+code)|did\s+not\s+enter|didn'?t\s+enter|without\s+your)\b|出现|弹出|遇到|需要|卡在|拦住|无法(?:完成|通过|继续)|没有(?:你的|您的)?(?:密码|口令|验证码|2FA)/i;
  const turnCaptchaHandoffCuePattern = /\b(?:take\s+over|solve\s+(?:it|the\s+captcha)|complete\s+(?:it|the\s+(?:captcha|verification|2fa|check))|enter\s+(?:it|your|the\s+(?:code|password|pin|otp))|input\s+(?:it|your)|unlock\s+(?:it|the\s+account)|approve\s+(?:the\s+)?sign[\s-]?in|manually)\b|接管|手动|输入(?:密码|验证码|口令)|完成(?:人机验证|验证|两步验证|2FA)|解决(?:验证码|人机验证)/i;
  const turnPasswordTechNounPattern = /\bpassword\s+(?:hash|field|input|selector|regex|pattern|check|guard|test|logic|policy|length|strength|manager)\b/i;
  const hasImperativeTurnCaptchaOr2FA = (turnEl, scope = null) => {
    if (!turnEl || turnEl.isConnected === false) return false;
    const lastUser = lastMessageNode('user', scope);
    if (lastUser && isNodeStrictlyBefore(turnEl, lastUser)) return false;
    const text = extractNonCodeText(turnEl, 65536);
    if (!text) return false;
    const rawClauses = text.split(/[.!?。！？;；,，—–]+/);
    const clauses = [];
    for (let i = 0; i < rawClauses.length; i++) {
      const lines = rawClauses[i].split(/[\n\r]+/).map(s => s.trim()).filter(Boolean);
      const kept = lines.filter(line => !turnCaptchaNegatedPattern.test(line));
      if (kept.length) clauses.push(kept.join(' '));
    }
    let hasDirectChallengeClause = false;
    let hasStrictCaptchaClause = false;
    let hasHandoffClause = false;
    for (let i = 0; i < clauses.length; i++) {
      const clause = clauses[i];
      if (!clause) continue;
      if (turnCaptchaNegatedPattern.test(clause)) continue;
      const hasTerm = turnCaptchaTermPattern.test(clause);
      const hasImperative = turnCaptchaImperativePattern.test(clause);
      const hasTakeover = takeoverRequestPattern.test(clause);
      const hasHandoff = hasTakeover || turnCaptchaHandoffCuePattern.test(clause);
      const isStrictCaptcha = strictCaptchaPattern.test(clause);
      const isHumanOnlyPwd2fa = humanOnlyPasswordOr2FAPattern.test(clause);
      const isDirectCaptchaOr2FA = isStrictCaptcha
        || /\b(?:2fa|two[- ]?factor|mfa|otp|one[- ]?time\s+(?:code|password|passcode)|verification\s+code|authenticator\s+(?:code|app)|security\s+code)\b|短信验证码|邮箱验证码|验证码|动态口令|动态码|两步验证|双重认证|二次验证/i.test(clause);
      if (hasHandoff) hasHandoffClause = true;
      if (isStrictCaptcha && turnCaptchaPresenceCuePattern.test(clause)) {
        hasStrictCaptchaClause = true;
        hasDirectChallengeClause = true;
      } else if (isFullAutoHost && hasTerm && (isHumanOnlyPwd2fa || turnCaptchaPresenceCuePattern.test(clause))) {
        if (isDirectCaptchaOr2FA || isHumanOnlyPwd2fa || !turnPasswordTechNounPattern.test(clause)) {
          hasDirectChallengeClause = true;
        }
      }
      if (!hasTerm) continue;
      if (!hasImperative && !hasTakeover) continue;
      if (!isDirectCaptchaOr2FA && !isHumanOnlyPwd2fa && turnPasswordTechNounPattern.test(clause)) continue;
      if (!isFullAutoHost && !isStrictCaptcha) continue;
      return true;
    }
    if (hasHandoffClause) {
      if (isFullAutoHost && hasDirectChallengeClause) return true;
      if (!isFullAutoHost && hasStrictCaptchaClause) return true;
    }
    return false;
  };
  const hasLiveHandbackChallenge = styleCache => Boolean(
    findVisibleBlockingCaptchaWidget(document, styleCache)
    || findVisibleInteractiveChallengeInput(document, styleCache)
  );
  const detectCaptchaOr2FABlock = (scope = null) => {
    const styleCache = scope?.styleCache || new WeakMap();
    if (findVisibleBlockingCaptchaWidget(document, styleCache)
        || findVisibleInteractiveChallengeInput(document, styleCache)) {
      return true;
    }
    const dialogs = document.querySelectorAll(overlaySelector);
    for (let i = 0; i < dialogs.length; i++) {
      const dlg = dialogs[i];
      if (dlg.closest?.(sidebarSelector) || dlg.closest?.(excludedDialogTurnAncestorSelector)) continue;
      if (!visible(dlg, styleCache) || isExplicitlyHiddenOrOffscreen(dlg, styleCache)) continue;
      const dlgTxt = extractNonCodeText(dlg, 65536);
      if (!dlgTxt) continue;
      const pattern = (isDot && args.autoAuthorizeTakeover === true && !isFullAutoHost) ? strictCaptchaPattern : captchaOr2FAPattern;
      if (pattern.test(dlgTxt) || (isFullAutoHost && humanOnlyPasswordOr2FAPattern.test(dlgTxt))) return true;
    }
    return false;
  };

  const toolDialogPattern = /\balways\s+allow\s+(?:this\s+(?:tool|action|command|server)|future\s+calls)\b|\ballow\s+future\s+calls\s+to\s+(?:this|the)\s+tool\b|\b(?:allow|let)\s+(?:chatgpt|(?:your\s+)?dot|gemini|claude)\s+(?:to|use)\b|\b(?:allow|let|confirm|approve|permit|grant)\b[^.?!\n]{0,140}\busing\s+(?:[\w\s.-]{0,60}[\s._-])?mcp\b|\ballow\s+(?:upload|download)\s+(?:to|from)\b|\ballow\s+access\s+to\b|\bgrant\s+permission\s+to\b|\btool\s+permission\b|\buse\s+(?:the\s+)?tool\b|\bwants\s+to\s+(?:use|call|run|access|search|read|write|execute|connect|open|view|edit|send|create|update|delete)\b|\bpermission\s+to\s+(?:use|run|access|connect|read|write|execute)\b|\bconfirm\s+(?:this\s+)?(?:tool|command|action|request|operation)\b|始终允许(?:此|该)?(?:工具|操作|命令)|允许未来调用(?:此|该)?工具|(?:允许|让)\s*(?:chatgpt|(?:你的\s*)?dot|gemini|claude)\s*(?:使用|访问|调用|运行|执行)|工具权限|允许使用(?:此|该)?工具|允许调用|是否允许调用|请求使用工具|请求工具权限/i;
  const authTextPattern = /\b(?:sign[\s-]?in(?:\s+with|\s+to)?|log[\s-]?in(?:\s+with|\s+to)?|login|oauth|re-?authorize|account[\s-]?linking|requires?\s+account[\s-]?linking|authorize\s+(?:this\s+)?(?:app|with|account|connector|integration|workspace|repo|repository|github|google|microsoft|apple|vercel|gitlab|stripe|okta|slack|notion|linear|jira|figma|dropbox)|connect\s+(?:to|with|(?:your\s+)?[a-z0-9_.\s-]{0,30}\s*(?:account|integration|connector|workspace|app|repo|repository))|allow\s+connection|link\s+(?:your\s+)?(?:account|accounts|repo|repository)|session\s+expired|continue\s+with\s+\S+|api[\s-]?key|access[\s-]?token|password|2fa|two-factor)\b|使用\s*(?:Google|Apple|Microsoft|GitHub|Anthropic|Okta|GitLab)\s*登录|(?:通过|使用)\s*.+\s*账号登录|第三方\s*(?:sso|oauth|登录|授权)|会话已过期|重新登录|授权登录|同意登录|同意并登录|去登录|去授权|重新授权|授权给\s*\S+|授予权限|连接账号|关联账号|绑定账号|允许连接|连接仓库/i;

  const detectSessionExpiredOrOffSite = (styleCache = null) => {
    const title = String(document.title || '');
    const pathname = String(location.pathname || '');
    const hostname = String(location.hostname || '');
    if (/(?:accounts\.google\.com|login\.microsoftonline\.com|github\.com|appleid\.apple\.com)$/i.test(hostname)) return 'oauth-popup';
    const hasLoginSignals = /sign\s+in|session\s+expired|log\s*in|your\s+session|登录|会话已过期|重新登录/i.test(title)
      || /^\/(?:auth\/|login|signin)/i.test(pathname);
    const loginForm = document.querySelector('[data-testid="login-button"], form[action*="login"]');
    if ((hasLoginSignals && loginForm) || (loginForm && !findComposer(styleCache))) return 'session-expired';
    return null;
  };

  const inlineAuthExcludedSelector = userExcludedSelector + ', pre, code, nav, header, aside, footer, [role="navigation"], [role="banner"], [data-testid*="sidebar"]';
  const inlineCardAuthPattern = /requires?\s+account[\s-]?linking|\baccount[\s-]?linking\b|\b(?:re-?authorize|sign[\s-]?in\s+(?:to|with)|log[\s-]?in\s+(?:to|with)|oauth|link\s+(?:your\s+)?accounts?|connect\s+(?:your\s+)?account|continue\s+with\s+(?:google|microsoft|apple|github|anthropic|sso|email))\b|连接账号|关联账号|绑定账号|去授权|重新授权|授权登录/i;
  const detectInlineAuthCard = (styleCache = null) => {
    if (!isGemini && !isClaude) return null;
    const cache = styleCache || new WeakMap();
    const inOverlay = currentOverlayScope(cache);
    const lastUser = lastMessageNode('user', { styleCache: cache, isInOverlay: inOverlay });
    const cards = document.querySelectorAll('action-card, remy-confirmation-card, remy-confirmation-card-v2, [class*="remy-confirmation-card" i], gem-banner, [data-testid="tool-use-approval"], [data-test-id*="tool-approval" i], [data-test-id*="confirmation" i]');
    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      if (!card?.isConnected || card.closest?.(inlineAuthExcludedSelector) || inOverlay(card) || !visible(card, cache)) continue;
      if (lastUser && isNodeStrictlyBefore(card, lastUser)) continue;
      const cardText = clean(extractOptionText(card, 4000));
      if (!cardText || cardText.length > 4000) continue;
      if (!inlineCardAuthPattern.test(cardText)) continue;
      const buttons = card.querySelectorAll?.('button, [role="button"], gem-button') || [];
      const hasActiveButton = buttons.length > 0 && [...buttons].some(btn =>
        visible(btn, cache) && !btn.disabled && btn.getAttribute?.('aria-disabled') !== 'true'
        && !isMdcDisabled(btn)
        && !btn.closest?.('[inert], [aria-disabled="true"]'));
      if (hasActiveButton) return 'oauth-popup';
    }
    return null;
  };

  const detectAuthOrLoginBlock = (styleCache = null) => {
    const offSiteOrExpired = detectSessionExpiredOrOffSite(styleCache);
    if (offSiteOrExpired) return offSiteOrExpired;
    if (isDot && args.autoAuthorizeTakeover === true && !isFullAutoHost) {
      return null;
    }
    try {
      const classified = globalThis.__agentContinueClassifyDialog?.();
      if (classified && classified.safe === false) return classified.kind || 'oauth-popup';
    } catch {}
    const dialogs = document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open]');
    for (let i = 0; i < dialogs.length; i++) {
      const dlg = dialogs[i];
      if (dlg.closest?.(excludedDialogTurnAncestorSelector)) continue;
      if (!visible(dlg, styleCache) || isExplicitlyHiddenOrOffscreen(dlg, styleCache)) continue;
      if (dlg.querySelector('a[href*="accounts.google.com"], a[href*="login.microsoftonline.com"], a[href*="github.com/login/oauth"], a[href*="appleid.apple.com"], button[data-href*="accounts.google.com"], button[data-href*="login.microsoftonline.com"]')) {
        return 'oauth-popup';
      }
      if (authTextPattern.test(dlg.textContent || '')) return 'oauth-popup';
    }
    const inlineAuth = detectInlineAuthCard(styleCache);
    if (inlineAuth) return inlineAuth;
    return null;
  };

  const clickTargetDom = el => {
    if (!el || !el.isConnected) return;
    sideEffectOccurred = true;
    try { el.focus?.({ preventScroll: true }); } catch {}
    const mouseInit = { bubbles: true, composed: true, cancelable: true, view: window, button: 0, buttons: 1 };
    const pointerInit = { ...mouseInit, pointerId: 1, pointerType: 'mouse', isPrimary: true };
    try { el.dispatchEvent(new PointerEvent('pointerover', pointerInit)); } catch {}
    try { el.dispatchEvent(new MouseEvent('mouseover', mouseInit)); } catch {}
    try { el.dispatchEvent(new PointerEvent('pointerdown', pointerInit)); } catch {}
    try { el.dispatchEvent(new MouseEvent('mousedown', mouseInit)); } catch {}
    try { el.dispatchEvent(new PointerEvent('pointerup', { ...pointerInit, buttons: 0 })); } catch {}
    try { el.dispatchEvent(new MouseEvent('mouseup', { ...mouseInit, buttons: 0 })); } catch {}
    try { el.click(); } catch {}
  };

  const findDotSignInCard = (externalScope = null) => {
    if (!isDot) return null;
    const styleCache = externalScope?.styleCache || new WeakMap();
    const isInOverlay = externalScope?.isInOverlay || currentOverlayScope(styleCache);
    const scope = { styleCache, isInOverlay };
    pruneTrackedDotCardNodes(isInOverlay, styleCache);
    const cardCaptchaPattern = (isDot && args.autoAuthorizeTakeover === true && !isFullAutoHost) ? strictCaptchaPattern : captchaOr2FAPattern;
    let cachedUserStats = null;
    let cachedLastUserTurn;
    const getLastUserTurn = () => {
      if (cachedLastUserTurn === undefined) cachedLastUserTurn = lastMessageNode('user', scope);
      return cachedLastUserTurn;
    };
    const getUserStats = () => {
      if (cachedUserStats) return cachedUserStats;
      const userTurns = messageNodes('user', scope);
      cachedUserStats = {
        lastUserTurn: userTurns.length ? userTurns[userTurns.length - 1] : null,
        userCount: userTurns.length,
      };
      return cachedUserStats;
    };
    const dialogs = document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open]');
    for (let i = 0; i < dialogs.length; i++) {
      const dlg = dialogs[i];
      if (dlg.closest?.(sidebarSelector) || dlg.closest?.(excludedDialogTurnAncestorSelector) || !visible(dlg, styleCache) || isExplicitlyHiddenOrOffscreen(dlg, styleCache)) continue;
      const raw = extractOptionText(dlg, 1500);
      const dlgText = stripClosedSignInLines(raw);
      if (!dlgText || !dotSignInModalPattern.test(dlgText) || cardCaptchaPattern.test(dlgText)) continue;
      const { userCount } = getUserStats();
      return { el: dlg, text: dlgText, token: resolveDotCardToken(dlg, clean(dlgText).slice(0, 120), userCount), surface: 'modal' };
    }
    const btns = document.querySelectorAll('button, [role="button"]');
    const lastUserForBreak = getLastUserTurn();
    for (let i = btns.length - 1; i >= 0; i--) {
      const btn = btns[i];
      if (!btn?.isConnected || btn.disabled || btn.getAttribute('aria-disabled') === 'true' || btn.childElementCount > 4) continue;
      if (lastUserForBreak && isNodeStrictlyBefore(btn, lastUserForBreak)) break;
      const txt = (btn.textContent || '').replace(/\s+/g, ' ').trim();
      if (!txt || txt.length > 48 || !dotInlineAuthButtonPattern.test(txt)) continue;
      if (btn.closest?.(sidebarSelector) || isInOverlay(btn) || !visible(btn, styleCache)) continue;
      let curr = btn.parentElement;
      for (let depth = 0; depth < 8 && curr && curr !== document.body && curr !== document.documentElement; depth++, curr = curr.parentElement) {
        if (curr.closest?.(sidebarSelector) || isInOverlay(curr) || !visible(curr, styleCache)) break;
        const raw = extractOptionText(curr, 1501);
        const cardText = stripClosedSignInLines(raw);
        if (!cardText || cardText.length > 1500) break;
        if (curr.querySelectorAll('article.message-row, [data-message-author-role], [role="textbox"]').length > 1) break;
        if (closedSignInCardPattern.test(raw)) break;
        if (dotInlineCardTextPattern.test(cardText) && !cardCaptchaPattern.test(cardText)) {
          const { lastUserTurn, userCount } = getUserStats();
          if (lastUserTurn && typeof curr.compareDocumentPosition === 'function' && typeof Node !== 'undefined'
              && (curr.compareDocumentPosition(lastUserTurn) & (Node.DOCUMENT_POSITION_FOLLOWING | Node.DOCUMENT_POSITION_CONTAINED_BY))) {
            break;
          }
          return { el: curr, text: cardText, token: resolveDotCardToken(curr, clean(cardText).slice(0, 120), userCount), surface: 'inline-card' };
        }
      }
    }
    return null;
  };

  const findBrowserHandback = ({ styleCache, isInOverlay }) => {
    const handbackPattern = /^(?:give\s+control\s+back|hand\s+(?:control\s+)?back|return\s+control|交回控制权|归还控制权)$/i;
    const btns = document.querySelectorAll('button, [role="button"]');
    if (!btns.length) return null;
    const firstTurn = document.querySelector?.(allTurnRootSelector) || null;
    const lastUserTurn = lastMessageNode('user', { styleCache, isInOverlay });
    let handback = null;
    const inspect = el => {
      if (!el?.isConnected || el.disabled || el.matches?.(':disabled') || el.childElementCount > 4) return true;
      const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!txt || txt.length > 48 || !handbackPattern.test(txt)) return true;
      if (el.closest?.(sidebarSelector) || el.closest?.('[inert], [aria-disabled="true"], [data-message-author-role="user"], article.message-row.self, pre, code')
          || isInOverlay(el) || !visible(el, styleCache)) return true;
      if (handback) {
        handback = 'ambiguous';
        return false;
      }
      handback = { button: el, optionKind: /return|归还/i.test(txt) ? 'return-control' : 'give-control-back' };
      return true;
    };
    let phaseAEnd = 0;
    if (firstTurn) {
      for (let i = 0; i < btns.length; i++) {
        if (!isNodeStrictlyBefore(btns[i], firstTurn)) break;
        phaseAEnd = i + 1;
        if (!inspect(btns[i])) return null;
      }
    }
    for (let i = btns.length - 1; i >= phaseAEnd; i--) {
      if (lastUserTurn && isNodeStrictlyBefore(btns[i], lastUserTurn)) break;
      if (!inspect(btns[i])) return null;
    }
    if (!handback || handback === 'ambiguous') return null;
    // A background button cannot establish what a visible foreground dialog requires.
    if (isDot && visibleMatches(overlaySelector, document, styleCache).some(dlg => !isExplicitlyHiddenOrOffscreen(dlg, styleCache))) return null;
    return handback;
  };

  const detectHumanOnlyAuthKey = (styleCache = null) => {
    const dialogs = document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open]');
    for (let i = 0; i < dialogs.length; i++) {
      const dlg = dialogs[i];
      if (dlg.closest?.(excludedDialogTurnAncestorSelector) || !visible(dlg, styleCache) || isExplicitlyHiddenOrOffscreen(dlg, styleCache)) continue;
      if (dlg.querySelector('a[href*="accounts.google.com"], a[href*="login.microsoftonline.com"], a[href*="github.com/login/oauth"], a[href*="appleid.apple.com"], button[data-href*="accounts.google.com"], button[data-href*="login.microsoftonline.com"]')
          || authTextPattern.test(dlg.textContent || '')) {
        return clean(extractOptionText(dlg, 240));
      }
    }
    return `${location.hostname}|${location.pathname}|${document.title || ''}`;
  };
  const detectHumanOnlyCaptchaKey = (scope = null) => {
    const styleCache = scope?.styleCache || new WeakMap();
    const widget = findVisibleBlockingCaptchaWidget(document, styleCache);
    if (widget) return widget.getAttribute?.('src') || widget.className || 'captcha-widget';
    const pw = findVisibleInteractiveChallengeInput(document, styleCache);
    if (pw) return `input:${pw.type || ''}:${pw.getAttribute?.('autocomplete') || ''}`;
    const dialogs = document.querySelectorAll(overlaySelector);
    for (let i = 0; i < dialogs.length; i++) {
      const dlg = dialogs[i];
      if (dlg.closest?.(sidebarSelector) || dlg.closest?.(excludedDialogTurnAncestorSelector) || !visible(dlg, styleCache) || isExplicitlyHiddenOrOffscreen(dlg, styleCache)) continue;
      const dlgTxt = extractNonCodeText(dlg, 65536);
      if (dlgTxt && (captchaOr2FAPattern.test(dlgTxt) || humanOnlyPasswordOr2FAPattern.test(dlgTxt))) return clean(dlgTxt).slice(0, 240);
    }
    const last = lastMessageNode('assistant', scope);
    return last ? clean(extractNonCodeText(last, 4000)).slice(0, 240) : 'captcha-or-2fa';
  };
  const tryReturnBrowserControl = (externalScope = null, dialogOnly = null) => {
    if (!isDot || args.autoAuthorizeTakeover !== true) return null;
    const styleCache = externalScope?.styleCache || new WeakMap();
    const isInOverlay = externalScope?.isInOverlay || currentOverlayScope(styleCache);
    const scope = { styleCache, isInOverlay };
    if (detectCaptchaOr2FABlock(scope)) {
      if (isFullAutoHost) {
        return humanOnlyHold('captcha-or-2fa', 'modal', 'captcha-widget', { fingerprintKey: detectHumanOnlyCaptchaKey(scope), evidenceFlags: ['captcha-widget'] });
      }
      metrics.observations.busy = true;
      return result('blocked', '检测到需要人工完成人机验证或密码/验证码，已暂停等待处理。', 'captcha-required', { surface: 'modal', evidenceFlags: ['captcha-widget'] });
    }
    const cardCaptchaPattern = (isDot && args.autoAuthorizeTakeover === true && !isFullAutoHost) ? strictCaptchaPattern : captchaOr2FAPattern;
    const handback = dialogOnly ? null : findBrowserHandback(scope);
    if (handback) {
      if (hasLiveHandbackChallenge(styleCache)) {
        if (isFullAutoHost) {
          return humanOnlyHold('captcha-or-2fa', 'page', 'captcha-widget', { fingerprintKey: detectHumanOnlyCaptchaKey(scope), evidenceFlags: ['captcha-widget'] });
        }
        return result('blocked', '检测到需要人工完成人机验证或密码/验证码，已暂停等待处理。', 'captcha-required', { surface: 'page', evidenceFlags: ['captcha-widget'] });
      }
      if (isFullAutoHost && detectAuthOrLoginBlock(styleCache)) {
        return humanOnlyHold('oauth-or-login', 'modal', 'oauth-text', { fingerprintKey: detectHumanOnlyAuthKey(styleCache), evidenceFlags: ['oauth-text'] });
      }
      const { button: btn, optionKind } = handback;
      const nowMs = Date.now();
      const cardMap = (globalThis.__agentContinueAllowedCards ??= new WeakMap());
      const lastClickedAt = Math.max(cardMap.get(btn) || 0, Number(btn.getAttribute('data-agent-continue-allowed') || 0));
      if (lastClickedAt > 0 && nowMs - lastClickedAt < 4000) {
        metrics.observations.busy = true;
        return result('busy', '已自动归还控制权并继续等待 Dot 推进。', 'auto-allowed-prompt', { surface: 'page', optionKind });
      }
      cardMap.set(btn, nowMs);
      try { btn.setAttribute('data-agent-continue-allowed', String(nowMs)); } catch {}
      clickTargetDom(btn);
      metrics.observations.busy = true;
      return result('busy', '已自动归还控制权并继续等待 Dot 推进。', 'auto-allowed-prompt', { surface: 'page', optionKind });
    }
    if (!isDot) return null;
    const dialogs = dialogOnly ? [dialogOnly] : document.querySelectorAll(overlaySelector);
    for (let i = 0; i < dialogs.length; i++) {
      const dlg = dialogs[i];
      if (dlg.closest?.(sidebarSelector) || dlg.closest?.(excludedDialogTurnAncestorSelector) || !visible(dlg, styleCache) || isExplicitlyHiddenOrOffscreen(dlg, styleCache)) continue;
      const dlgText = stripClosedSignInLines(extractOptionText(dlg, 4000));
      if (!dlgText || !dotSignInModalPattern.test(dlgText) || cardCaptchaPattern.test(dlgText)) continue;
      if (isFullAutoHost) {
        return humanOnlyHold('oauth-or-login', 'modal', 'oauth-text', { fingerprintKey: clean(dlgText).slice(0, 240), evidenceFlags: ['role-dialog', 'sign-in-card', 'oauth-text'] });
      }
      const dismissBtns = [...dlg.querySelectorAll('button, [role="button"]')].filter(el => {
        if (el.disabled || el.getAttribute('aria-disabled') === 'true' || el.childElementCount > 4) return false;
        const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
        const label = (el.getAttribute('aria-label') || '').trim();
        if (/take\s+over|接管/i.test(txt) || /take\s+over|接管/i.test(label)) return false;
        const matched = /^(?:close|dismiss|cancel|not\s+now|skip|关闭|取消|忽略|暂不|×|✕)$/i.test(txt)
          || /^(?:close|dismiss|cancel|关闭|取消)\b/i.test(label);
        return matched && visible(el, styleCache);
      });
      if (dismissBtns.length !== 1) continue;
      const btn = dismissBtns[0];
      const nowMs = Date.now();
      const cardMap = (globalThis.__agentContinueAllowedCards ??= new WeakMap());
      const lastClickedAt = Math.max(cardMap.get(dlg) || 0, Number(dlg.getAttribute('data-agent-continue-allowed') || 0));
      if (lastClickedAt > 0 && nowMs - lastClickedAt < 4000) {
        metrics.observations.busy = true;
        return result('busy', '已自动处理 Dot 登录接管请求，继续等待推进。', 'auto-allowed-prompt', { surface: 'modal', optionKind: 'close', evidenceFlags: ['role-dialog', 'sign-in-card', 'close-button'] });
      }
      cardMap.set(dlg, nowMs);
      try { dlg.setAttribute('data-agent-continue-allowed', String(nowMs)); } catch {}
      clickTargetDom(btn);
      metrics.observations.busy = true;
      return result('busy', '已自动处理 Dot 登录接管请求，继续等待推进。', 'auto-allowed-prompt', { surface: 'modal', optionKind: 'close', evidenceFlags: ['role-dialog', 'sign-in-card', 'close-button'] });
    }
    return null;
  };

  function checkTakeoverConversationPrompt(allowWhenPaused = false, externalScope = null) {
    if (!isDot || args.autoAuthorizeTakeover !== true || (args.mode !== 'send' && args.detectTakeover !== true) || args.isTakeoverReply === true) return null;
    const styleCache = externalScope?.styleCache || new WeakMap();
    const isInOverlay = externalScope?.isInOverlay || currentOverlayScope(styleCache);
    const scope = { styleCache, isInOverlay };
    if (detectCaptchaOr2FABlock(scope)) {
      if (isFullAutoHost) {
        return humanOnlyHold('captcha-or-2fa', 'modal', 'captcha-widget', { fingerprintKey: detectHumanOnlyCaptchaKey(scope), evidenceFlags: ['captcha-widget'] });
      }
      metrics.observations.busy = true;
      return result('blocked', '检测到需要人工完成人机验证或密码/验证码，已暂停等待处理。', 'captcha-required', { surface: 'modal', evidenceFlags: ['captcha-widget'] });
    }
    const detectTakeoverLang = text => (/[\u4e00-\u9fff\u3400-\u4dbf]/u.test(String(text ?? '')) ? 'zh_CN'
      : /[A-Za-z]{2,}\s+[A-Za-z]{2,}/.test(String(text ?? '')) ? 'en' : null);
    const card = findDotSignInCard(scope);
    if (card && isFullAutoHost) {
      return humanOnlyHold('oauth-or-login', card.surface || 'inline-card', 'oauth-text', {
        takeoverAssistantToken: card.token,
        fingerprintKey: clean(card.text).slice(0, 240),
        evidenceFlags: card.surface === 'modal' ? ['role-dialog', 'sign-in-card', 'oauth-text'] : ['sign-in-card', 'oauth-text'],
      });
    }
    if (card && card.token && card.token !== args.lastTakeoverToken) {
      metrics.observations.busy = true;
      return {
        ...result('busy', '检测到 Dot 请求接管或登录授权确认，准备自动发送授权回复。', 'takeover-needed', {
          surface: card.surface || 'inline-card',
          evidenceFlags: card.surface === 'modal' ? ['role-dialog', 'sign-in-card'] : ['sign-in-card'],
        }),
        takeoverAssistantToken: card.token,
        takeoverLanguage: detectTakeoverLang(card.text),
      };
    }
    const activeStop = hasVisibleMainMatch(stopSelector, document, scope);
    if (allowWhenPaused) {
      const streamingBusy = isDot ? activeStop : hasVisibleMainMatch(busySelector, document, scope);
      if (streamingBusy) return null;
    } else if (isDot) {
      const composerBinding = findComposer(styleCache);
      const hasDotSendControl = Boolean(
        composerBinding
        && (
          visibleMainMatches(takeoverIdleSendSelector, composerBinding.composer, scope).some(btn => (
            !isExcludedNonSendButton(btn)
            && !/\b(?:feedback|cancel|close|attach|upload|search)\b|反馈|取消|关闭|附件|上传|搜索/i.test(
              (btn.textContent || '') + ' ' + (btn.getAttribute?.('aria-label') || '') + ' ' + (btn.getAttribute?.('title') || '')
            )
          ))
          || findDotFooterFallbackSendButtons(composerBinding.composer, styleCache).length > 0
        )
      );
      const blockedByStreamingOrPause = Boolean(busy(scope));
      if (activeStop || isDotPaused(scope) || (blockedByStreamingOrPause && !hasDotSendControl)) return null;
    } else if (activeStop || busy(scope)) {
      return null;
    }
    const last = lastMessageNode('assistant', scope);
    if (last) {
      const lastUser = lastMessageNode('user', scope);
      if (lastUser && typeof last.compareDocumentPosition === 'function' && typeof Node !== 'undefined'
          && (last.compareDocumentPosition(lastUser) & (Node.DOCUMENT_POSITION_FOLLOWING | Node.DOCUMENT_POSITION_CONTAINED_BY))) {
        return null;
      }
      const bodyText = stripClosedSignInLines(extractNonCodeText(last, 16384));
      const toolQuestion = /^(?:是否允许我使用工具|可以使用工具吗|(?:may|can) i use (?:the )?tool)[?？]$/i.test(clean(bodyText));
      if (toolQuestion && ((last.closest('article.message-row') || last).querySelector('button, a, input, [role="button"], [role="option"], [role="radio"], [role="menuitem"], pre, code, blockquote')
          || document.querySelector('[aria-modal="true"], dialog[open], [role="dialog"], [role="alertdialog"]'))) return null;
      if (bodyText && (toolQuestion || takeoverRequestPattern.test(bodyText))) {
        const assistantToken = messageKey(last) || (toolQuestion ? 'tool:' + fnv1a32Hex(clean(bodyText)) : clean(bodyText).slice(-120));
        if (hasImperativeTurnCaptchaOr2FA(last, scope)) {
          if (isFullAutoHost) {
            return humanOnlyHold('captcha-or-2fa', 'assistant-turn', 'captcha-widget', { takeoverAssistantToken: assistantToken, fingerprintKey: clean(bodyText).slice(0, 240), evidenceFlags: ['captcha-widget'] });
          }
          metrics.observations.busy = true;
          return result('blocked', '检测到需要人工完成人机验证或密码/验证码，已暂停等待处理。', 'captcha-required', { surface: 'assistant-turn', evidenceFlags: ['captcha-widget'] });
        }
        if (isFullAutoHost) {
          if (bindingConsentPattern.test(bodyText)) {
            return humanOnlyHold('tool-approval', 'assistant-turn', 'binding-consent', { takeoverAssistantToken: assistantToken, fingerprintKey: clean(bodyText).slice(0, 240), evidenceFlags: ['safety-guard'] });
          }
          if (containerPaymentPattern.test(bodyText)) {
            return humanOnlyHold('tool-approval', 'assistant-turn', 'payment', { takeoverAssistantToken: assistantToken, fingerprintKey: clean(bodyText).slice(0, 240), evidenceFlags: ['safety-guard'] });
          }
          if (decisionOtherAccountContextPattern.test(bodyText)) {
            return humanOnlyHold('account-mismatch', 'assistant-turn', 'other-account', { takeoverAssistantToken: assistantToken, fingerprintKey: clean(bodyText).slice(0, 240), evidenceFlags: ['safety-guard'] });
          }
          const imperativeAuthPattern = /\b(?:(?:please|could\s+you|kindly)\s+(?:(?:complete|finish|perform|do|manually)\s+(?:(?:the|your|[a-z0-9_.-]+)\s+){0,2}|go\s+(?:ahead\s+and\s+)?)?(?:sign[\s-]?in|log[\s-]?in|login|oauth|authorize|authenticate|re-?auth(?:orize|enticate)?|account[\s-]?linking|connect\s+(?:your\s+)?account|link\s+(?:your\s+)?account)\b|(?:complete|finish|perform)\s+(?:(?:the|your|[a-z0-9_.-]+)\s+){0,2}(?:sign[\s-]?in|log[\s-]?in|login|oauth|auth(?:entication|orization)|re-?auth(?:orization|entication)|account[\s-]?linking)\b|take\s+over\s+and\s+(?:sign|log)[\s-]?in\b|(?:needs?|wants?|ask(?:ing)?)\s+you\s+to\s+(?:(?:manually|first|please)\s+)?(?:(?:complete|finish|perform|do)\s+(?:(?:the|your|[a-z0-9_.-]+)\s+){0,2})?(?:sign[\s-]?in|log[\s-]?in|login|oauth|authorize|authenticate|re-?auth(?:orize|enticate)?|connect\s+(?:your\s+)?account|link\s+(?:your\s+)?account)\b|session\s+(?:has\s+)?expired\b|requires?\s+(?:account[\s-]?linking|sign[\s-]?in|log[\s-]?in|login|re-?auth(?:orization|entication)?)\b|manually\s+(?:sign[\s-]?in|log[\s-]?in|login|authorize|authenticate)\b)|请(?![你您]?\s*(?:确认|告诉我|说明|检查|看看|评估|决定))(?:你|您)?(?:先)?(?:完成|进行|手动|点击|重新)?(?:(?:.{0,12}(?:登录|重新授权|OAuth\s*(?:登录|授权)|绑定账号|关联账号))|(?:登录|授权|绑定账号|关联账号))|(?<![去明前今往每])去(?:手动|先|重新)?(?:登录|授权|绑定账号|关联账号)|需要(?:你|您)?(?:先)?(?:手动)?(?:完成|进行)?(?:.{0,8})?(?:登录|重新授权|OAuth\s*(?:登录|授权)|绑定账号|关联账号)|会话已过期|需要(?:重新)?(?:登录|授权)/i;
          if (dotInlineCardTextPattern.test(bodyText) || imperativeAuthPattern.test(bodyText)) {
            return humanOnlyHold('oauth-or-login', 'assistant-turn', 'oauth-text', { takeoverAssistantToken: assistantToken, fingerprintKey: clean(bodyText).slice(0, 240), evidenceFlags: ['oauth-text'] });
          }
        }
        if (assistantToken && assistantToken !== args.lastTakeoverToken) {
          metrics.observations.busy = true;
          return {
            ...result('busy', '检测到 Dot 请求接管或登录授权确认，准备自动发送授权回复。', 'takeover-needed', {
              surface: 'assistant-turn',
              evidenceFlags: toolQuestion ? ['takeover-phrase', 'tool-question'] : ['takeover-phrase'],
            }),
            takeoverAssistantToken: assistantToken,
            takeoverLanguage: detectTakeoverLang(bodyText),
          };
        }
      }
    }
    return null;
  }

  const generationErrorPattern = /\b(?:there\s+was\s+an\s+error|something\s+went\s+wrong|error\s+generating|network\s*error|failed\s+to\s+(?:generate|load|fetch|respond)|request\s+timed\s+out|unable\s+to\s+(?:produce|generate|complete)|stream\s+(?:interrupted|ended)|rate\s*limit)\b|出错|发生错误|生成失败|网络(?:错误|异常)|连接中断|请求超时|无法生成/i;
  const checkAndHandleGenerationRecovery = (externalScope = null) => {
    if (args.autoContinueGeneration !== true || args.isTakeoverReply === true) return null;
    const styleCache = externalScope?.styleCache || new WeakMap();
    const isInOverlay = externalScope?.isInOverlay || currentOverlayScope(styleCache);
    const scope = { styleCache, isInOverlay };
    if (detectCaptchaOr2FABlock(scope) || detectAuthOrLoginBlock(styleCache)) return null;
    if (hasVisibleMainMatch(stopSelector, document, scope)) return null;
    const nowMs = Date.now();
    const retryMap = (globalThis.__agentContinueGenRecoveryClicks ??= new WeakMap());
    const errorTurnCounts = (globalThis.__agentContinueErrorRetryCounts ??= new Map());
    const root = document.querySelector('main') || document.body;
    if (!root) return null;
    const excludedSelector = userExcludedSelector + ', pre, code, nav, aside, footer, [role="navigation"], [data-testid*="sidebar"]';
    const btns = root.querySelectorAll('button, [role="button"]');
    let continueBtn = null;
    let errorRetryBtn = null;
    const firstTurn = root.querySelector?.(allTurnRootSelector) || null;
    const lastUserTurn = lastMessageNode('user', scope);
    const inspectRecoveryBtn = btn => {
      const maxKids = btn?.matches?.('button, [role="button"], gem-button') ? 10 : 4;
      if (!btn?.isConnected || btn.disabled || isMdcDisabled(btn) || btn.childElementCount > maxKids) return false;
      const txt = (btn.textContent || '').replace(/\s+/g, ' ').trim();
      const label = (btn.getAttribute?.('aria-label') || '').trim();
      const combined = txt || label;
      if (!combined || combined.length > 48) return false;
      const isContinue = /^(?:continue\s+generating|继续生成)$/i.test(combined);
      const isRetry = !isContinue && !errorRetryBtn && /^(?:retry|try\s+again|regenerate|regenerate\s+response|重试|重新生成)$/i.test(combined);
      if (!isContinue && !isRetry) return false;
      if (btn.matches?.(':disabled') || btn.closest?.('[inert], [aria-disabled="true"]')
          || btn.closest?.(excludedSelector) || isInOverlay(btn) || !visible(btn, styleCache)) return false;
      if (isContinue) {
        continueBtn = btn;
        return true;
      }
      if (isRetry) {
        let hasErrorContext = false;
        let curr = btn.parentElement;
        for (let depth = 0; depth < 6 && curr && curr !== document.body && curr !== document.documentElement; depth++, curr = curr.parentElement) {
          if (curr.querySelectorAll(allTurnRootSelector).length > 1) break;
          const containerText = extractOptionText(curr, 1201);
          if (containerText.length <= 1200 && generationErrorPattern.test(containerText)) {
            hasErrorContext = true;
            break;
          }
        }
        if (!hasErrorContext) {
          const lastAssistant = lastMessageNode('assistant', scope);
          const lastText = lastAssistant ? textOf(lastAssistant).slice(-500) : '';
          if (lastText && generationErrorPattern.test(lastText)) hasErrorContext = true;
        }
        if (!hasErrorContext) {
          const alerts = root.querySelectorAll('[role="alert"], [data-testid*="error" i], .text-token-text-danger, .text-red-500');
          for (let a = 0; a < alerts.length; a++) {
            const alertEl = alerts[a];
            if (!alertEl.closest?.(excludedSelector) && visible(alertEl, styleCache)
                && generationErrorPattern.test((alertEl.textContent || '').slice(0, 600))) {
              hasErrorContext = true;
              break;
            }
          }
        }
        if (hasErrorContext) errorRetryBtn = btn;
      }
      return false;
    };
    let phaseBStop = -1;
    for (let i = btns.length - 1; i >= 0; i--) {
      if (lastUserTurn && isNodeStrictlyBefore(btns[i], lastUserTurn)) {
        phaseBStop = i;
        break;
      }
      if (inspectRecoveryBtn(btns[i])) break;
    }
    if (!continueBtn && phaseBStop >= 0 && firstTurn) {
      for (let i = 0; i <= phaseBStop; i++) {
        if (!isNodeStrictlyBefore(btns[i], firstTurn)) break;
        if (inspectRecoveryBtn(btns[i])) break;
      }
    }
    if (continueBtn) {
      const prevAt = Math.max(retryMap.get(continueBtn) || 0, Number(continueBtn.getAttribute?.('data-agent-continue-gen-retry') || 0));
      if (prevAt > 0 && nowMs - prevAt < 10_000) {
        metrics.observations.busy = true;
        return result('busy', '已自动点击“继续生成”，等待输出完成。', 'auto-continued-generation', { surface: 'assistant-turn', evidenceFlags: ['continue-generating'] });
      }
      retryMap.set(continueBtn, nowMs);
      try { continueBtn.setAttribute('data-agent-continue-gen-retry', String(nowMs)); } catch {}
      clickTargetDom(continueBtn);
      metrics.observations.busy = true;
      return result('busy', '已自动点击“继续生成”，等待输出完成。', 'auto-continued-generation', { surface: 'assistant-turn', evidenceFlags: ['continue-generating'] });
    }
    if (errorRetryBtn) {
      const turnKey = messageKey(lastMessageNode('assistant', scope)) || 'no-turn';
      const turnState = errorTurnCounts.get(turnKey) || { count: 0, lastAt: 0 };
      // Never evict an exhausted turn: a remount must not reset its retry budget.
      if (turnState.count >= 5 || (!errorTurnCounts.has(turnKey) && errorTurnCounts.size >= 256)) {
        metrics.observations.busy = true;
        return result('busy', '自动重试已达上限，请先处理页面上的生成错误。', 'agent-busy');
      } else {
        if (turnState.lastAt > 0 && nowMs - turnState.lastAt < 15_000) {
          metrics.observations.busy = true;
          return result('busy', '检测到瞬时生成错误，已自动点击重试继续推进。', 'auto-retried-error', { surface: 'assistant-turn', evidenceFlags: ['generation-error-retry'] });
        }
        errorTurnCounts.set(turnKey, { count: turnState.count + 1, lastAt: nowMs });
        retryMap.set(errorRetryBtn, nowMs);
        clickTargetDom(errorRetryBtn);
        metrics.observations.busy = true;
        return result('busy', '检测到瞬时生成错误，已自动点击重试继续推进。', 'auto-retried-error', { surface: 'assistant-turn', evidenceFlags: ['generation-error-retry'] });
      }
    }
    return null;
  };

  const hasAnsweredReplyIndicator = (groupEl, turnRoot = null, optionEls = null, externalScope = null) => {
    const styleCache = externalScope?.styleCache || new WeakMap();
    const isInOverlay = externalScope?.isInOverlay || currentOverlayScope(styleCache);
    const excludedSel = userExcludedSelector + ', pre, code, nav, header, aside, footer, [role="navigation"], [role="banner"], [data-testid*="sidebar"]';
    const scanScopes = [];
    const groupParent = groupEl?.parentElement;
    const safeGroupParent = groupParent
      && groupParent !== document.body && groupParent !== document.documentElement && groupParent.tagName !== 'MAIN'
      && groupParent.querySelectorAll(allTurnRootSelector).length <= 1
      ? groupParent
      : null;
    for (const s of [turnRoot, safeGroupParent]) {
      if (s && !scanScopes.includes(s)) scanScopes.push(s);
    }
    const optionSet = optionEls instanceof Set ? optionEls : null;
    const optionArr = optionSet ? [...optionSet] : null;
    for (const scanScope of scanScopes) {
      const nodes = scanScope.querySelectorAll('button, [role="button"], a, span, div, p');
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        if (!n?.isConnected || n.childElementCount > 2) continue;
        const txt = String(n.textContent || '').replace(/\s+/g, ' ').trim();
        if (!txt || txt.length > 140) continue;
        const isMarker = answeredReplyMarkerPattern.test(txt) || txt.startsWith('↪');
        if (!isMarker) continue;
        if (n.closest?.(excludedSel) || isInOverlay(n)) continue;
        if (optionSet && (optionSet.has(n) || optionArr.some(opt => opt.contains(n)))) continue;
        if (!visible(n, styleCache)) continue;
        if (groupEl && groupEl !== n) {
          if (!groupEl.contains(n) && !isNodeStrictlyBefore(groupEl, n)) continue;
          if (groupEl.contains(n) && optionArr) {
            if (optionArr.length && !optionArr.every(opt => isNodeStrictlyBefore(opt, n))) continue;
          }
        }
        return true;
      }
    }
    return false;
  };

  let editor = null;
  let composer = null;
  const compareVisualOrder = (a, b) => {
    const ar = a.el?.getBoundingClientRect?.();
    const br = b.el?.getBoundingClientRect?.();
    if (ar && br && ar.top !== br.top) return ar.top - br.top;
    if (ar && br && ar.left !== br.left) return ar.left - br.left;
    if (Number.isFinite(a.index) && Number.isFinite(b.index) && a.index !== b.index) return a.index - b.index;
    if (a.el && b.el && a.el.compareDocumentPosition?.(b.el) & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
    return 0;
  };

  const findStructuredDecisionCandidate = (externalScope = null) => {
    if (!(isChatGptHost || isGemini || isClaude) || !document.body) return null;
    const styleCache = externalScope?.styleCache || new WeakMap();
    const isInOverlay = externalScope?.isInOverlay || currentOverlayScope(styleCache);
    const scope = { styleCache, isInOverlay };
    const excludedRoot = userExcludedSelector + ', pre, code, nav, header, aside, footer, [role="navigation"], [role="banner"], [data-testid*="sidebar"], message-actions, .response-footer, .message-footer';
    const isElementPointerNone = el => {
      try { return getCachedStyle(el, styleCache)?.pointerEvents === 'none'; } catch { return false; }
    };
    const isMdcOrGem = el => isGemini && Boolean(el?.matches?.('.mdc-button, .mat-mdc-button, .mat-mdc-outlined-button, .mat-mdc-unelevated-button, .mat-mdc-raised-button, gem-button, gem-button button') || el?.closest?.('gem-button, remy-confirmation-card, remy-confirmation-card-v2, [class*="remy-confirmation-card" i], gem-banner, [data-test-id*="tool-approval" i], [data-test-id*="confirmation" i]'));
    const hasCheckSvg = pillEl => {
      const allowTrailingHeuristic = isDot && !isMdcOrGem(pillEl);
      const svgs = pillEl.querySelectorAll?.('svg') || [];
      for (let s = 0; s < svgs.length; s++) {
        const svg = svgs[s];
        const meta = `${svg.getAttribute?.('class') || ''} ${svg.getAttribute?.('aria-label') || ''} ${svg.getAttribute?.('data-testid') || ''} ${svg.getAttribute?.('data-icon') || ''}`;
        if (/check|tick|selected|done/i.test(meta)) return true;
        if (!allowTrailingHeuristic) continue;
        if (!svg.children?.length) return true;
        if (pillEl.firstElementChild !== svg && pillEl.firstChild && (pillEl.firstChild.compareDocumentPosition?.(svg) & Node.DOCUMENT_POSITION_FOLLOWING)) return true;
      }
      return false;
    };

    const rawTurns = document.querySelectorAll(assistantTurnBoundarySelector);
    let latestTurn = null;
    for (let i = rawTurns.length - 1; i >= 0; i--) {
      const el = rawTurns[i];
      if (!el.closest?.(sidebarSelector) && !isInOverlay(el) && visible(el, styleCache)) {
        latestTurn = el;
        break;
      }
    }
    const lastUserTurn = lastMessageNode('user', scope);
    if (latestTurn && lastUserTurn && isNodeStrictlyBefore(latestTurn, lastUserTurn)) {
      latestTurn = null;
    }

    const scanCandidateRoot = (scanRoot, turnContext) => {
      if (!scanRoot || !scanRoot.isConnected || scanRoot.closest?.(sidebarSelector) || isInOverlay(scanRoot)) return null;
      const rawBtns = scanRoot.querySelectorAll?.('button, [role="button"], [role="option"], [role="radio"]');
      if (!rawBtns || rawBtns.length < 2) return null;
      const candidates = [];
      for (let i = 0; i < rawBtns.length; i++) {
        const btn = rawBtns[i];
        const maxKids = btn?.matches?.('button, [role="button"], gem-button') ? 10 : 4;
        if (!btn?.isConnected || btn.childElementCount > maxKids) continue;
        if (editor && (btn === editor || editor.contains?.(btn))) continue;
        if (composer && (btn === composer || composer.contains?.(btn))) continue;
        if (btn.closest?.(excludedRoot) || isInOverlay(btn)) continue;
        const rawTxt = String(btn.textContent || '');
        if (rawTxt.length > 180) continue;
        let txt = extractOptionText(btn);
        if (!txt) txt = String(btn.getAttribute?.('aria-label') || '').trim();
        if (!txt || txt.length > 140 || chromeButtonPattern.test(txt) || OUTER_GUARD_WORDS.test(txt)) continue;
        const badgeNormalized = txt.replace(/[\s✓✔☑→›↗]+$/g, '').replace(/^([A-D1-4])(?=[\u4e00-\u9fa5])/, '$1 ');
        const badgeFree = badgeNormalized.replace(/^(?:\([A-D1-4]\)\s*|[A-D1-4][.):\-、]+\s*|[A-D1-4]\s+(?=[\u4e00-\u9fa5]|[A-Z][a-z]))/, '').trim();
        const core = badgeFree.replace(recommendationSuffixPattern, '').trim().toLowerCase();
        if (!core || chromeButtonPattern.test(badgeFree) || OUTER_GUARD_WORDS.test(badgeFree) || utilityChipPattern.test(core)) continue;
        if (!visible(btn, styleCache)) continue;
        const info = classifyOptionText(txt);
        const isRecommended = recommendationSuffixPattern.test(badgeFree);
        const completedOrDisabled = Boolean(
          btn.disabled || btn.matches?.(':disabled') || isMdcDisabled(btn)
          || btn.closest?.('[inert], [aria-disabled="true"]')
          || btn.getAttribute?.('aria-busy') === 'true' || btn.getAttribute?.('data-loading') === 'true'
          || btn.querySelector?.('.animate-spin')
          || ['aria-checked', 'aria-pressed', 'aria-selected'].some(a => btn.getAttribute?.(a) === 'true')
          || ['checked', 'selected', 'active'].includes(btn.getAttribute?.('data-state'))
          || btn.getAttribute?.('data-selected') === 'true'
          || /[✓✔☑]/.test(rawTxt)
          || isElementPointerNone(btn)
        );
        candidates.push({
          el: btn,
          label: txt,
          normLabel: txt.replace(/\s+/g, ' ').trim().toLowerCase(),
          core,
          badgeFree,
          isRecommended,
          info,
          completedOrDisabled,
          index: candidates.length,
        });
      }
      if (candidates.length < 2) return null;

      const tail = candidates.slice(-16);
      const tried = new Set();
      const groups = [];
      for (let i = tail.length - 1; i >= 1; i--) {
        for (let j = i - 1; j >= 0; j--) {
          const lca = findLCA(tail[i].el, tail[j].el);
          if (!lca || tried.has(lca) || !scanRoot.contains(lca)) continue;
          tried.add(lca);
          if (lca.querySelectorAll(allTurnRootSelector).length > 1) continue;
          if (isInOverlay(lca) || lca.closest?.(excludedRoot) || lca.closest?.(sidebarSelector)) continue;
          const grpItems = tail.filter(c => lca.contains(c.el));
          if (grpItems.length >= 2 && grpItems.length <= 4) {
            groups.push({ container: lca, items: grpItems });
          }
        }
      }
      groups.sort((a, b) => {
        const endDiff = b.items.at(-1).index - a.items.at(-1).index;
        if (endDiff !== 0) return endDiff;
        if (a.container.contains(b.container)) return 1;
        if (b.container.contains(a.container)) return -1;
        return a.items.length - b.items.length;
      });

      const turnRoot = turnContext || scanRoot;
      const turnText = extractOptionText(turnRoot, 4000);
      const turnKey = getDecisionTurnKey(turnRoot);
      for (const grp of groups) {
        if (grp.items.some(c => c.completedOrDisabled)) continue;
        if (grp.items.some(c => hasCheckSvg(c.el)) && grp.items.some(c => (c.el.querySelectorAll?.('svg')?.length || 0) === 0)) continue;
        const optSet = new Set(grp.items.map(c => c.el));
        if (hasAnsweredReplyIndicator(grp.container, turnRoot, optSet, scope)) continue;
        if (lastUserTurn && isNodeStrictlyBefore(grp.container, lastUserTurn)) continue;

        const grpText = extractOptionText(grp.container, 4000);
        const scopeText = `${grpText}\n${turnText}`;
        const otherAccountContext = decisionOtherAccountContextPattern.test(scopeText);
        const toolUnavailableContext = decisionToolUnavailablePattern.test(scopeText);
        const verifiedContext = decisionVerifiedContextPattern.test(scopeText) && !decisionUnverifiedContextPattern.test(scopeText);
        const hasPromptCue = dotDecisionPromptPattern.test(scopeText) || extendedDecisionPromptPattern.test(scopeText);

        const tagged = grp.items.map(c => {
          const isRoutineAuthorize = routineNonAuthAuthorizePattern.test(c.core) && !oauthKeywordPattern.test(c.core);
          const isAuthBtn = !isRoutineAuthorize && (
            /^(?:authorize|re-?authorize|sign\s*in|log\s*in|login|connect\s+account|link\s+account|授权|批准授权|去授权|重新授权|授权登录|去登录|连接账号|关联账号|绑定账号)$/i.test(c.core)
            || ((/\b(?:authoriz(?:e|ation)|grant\s+(?:access|permission)|connect|link)\b|授权|连接|绑定|关联/i.test(c.core)) && oauthKeywordPattern.test(c.core))
          );
          const isWaitDefer = (c.info?.kind === 'deny') || exactDenyTerms.includes(c.core) || sentenceDenyPattern.test(c.core) || decisionWaitDeferPattern.test(c.core);
          const isLocalFallback = decisionLocalFallbackPattern.test(c.core);
          const isContinueInvestigation = decisionContinueInvPattern.test(c.core);
          const isContinueDev = decisionContinueDevPattern.test(c.core);
          const isTestFixRetry = decisionTestFixRetryPattern.test(c.core);
          const isOtherAccountSubmit = decisionOtherAccountOptPattern.test(c.core)
            || (otherAccountContext && !isLocalFallback && !isContinueInvestigation && !isWaitDefer && (
              /\b(?:current(?:ly)?\s+(?:signed[- ]in|logged[- ]in)?\s*account|this\s+account|that\s+account)\b|(?:当前|这个|该)(?:已登录)?账号/i.test(c.core)
              || /^(?:submit|confirm(?:\s+and)?\s+submit|proceed|continue|提交|确认提交|继续提交)$/i.test(c.core)
            ));
          const isProductionRelease = (highRiskActionOptionPattern.test(c.core) || decisionReleasePattern.test(c.core))
            && !negGuardInsideAffirmativePattern.test(c.core);
          const isButtonDestructive = buttonDestructiveOrPaymentPattern.test(c.core);
          const isButtonPayment = buttonPaymentPattern.test(c.core);
          return {
            ...c,
            isAuthBtn,
            isWaitDefer,
            isOtherAccountSubmit,
            isLocalFallback,
            isProductionRelease,
            isContinueInvestigation,
            isContinueDev,
            isTestFixRetry,
            isButtonDestructive,
            isButtonPayment,
          };
        });

        if (!isChatGptHost && !hasPromptCue
            && (grp.container.matches?.('action-card') || Boolean(grp.container.closest?.('action-card')))
            && !toolDialogPattern.test(scopeText)) {
          continue;
        }
        const hasOptionMix = tagged.some(t => t.isLocalFallback || (isChatGptHost && t.isWaitDefer) || t.isProductionRelease
          || t.isOtherAccountSubmit || t.isContinueInvestigation || t.isContinueDev || t.isTestFixRetry || t.isAuthBtn);
        if (!hasPromptCue && !hasOptionMix) continue;

        const hasBindingConsent = bindingConsentPattern.test(grpText) || bindingConsentPattern.test(turnText);
        const hasDestructiveOrPayment = containerDestructiveOrPaymentPattern.test(grpText)
          || containerDestructiveOrPaymentPattern.test(turnText)
          || tagged.some(t => t.isButtonDestructive);
        const hasPayment = containerPaymentPattern.test(grpText)
          || containerPaymentPattern.test(turnText)
          || tagged.some(t => t.isButtonPayment);
        const hasOtherAccount = otherAccountContext || tagged.some(t => t.isOtherAccountSubmit);
        const nonCodeDecisionScopeText = `${extractNonCodeText(grp.container, 4000)}\n${extractNonCodeText(turnRoot, 4000)}`;
        const hasCaptcha = Boolean(
          findVisibleBlockingCaptchaWidget(document, styleCache)
          || findVisibleInteractiveChallengeInput(grp.container, styleCache)
          || captchaOr2FAPattern.test(nonCodeDecisionScopeText)
        );
        const hasHumanOnly2FA = hasCaptcha || humanOnlyPasswordOr2FAPattern.test(nonCodeDecisionScopeText);
        const hasOAuth = tagged.some(t => t.isAuthBtn);

        let requestType = 'alternative-choice';
        if (hasCaptcha) requestType = 'captcha-or-2fa';
        else if (hasOAuth) requestType = 'oauth-or-login';
        else if (tagged.some(t => t.isProductionRelease)) requestType = 'release-decision';
        else if (tagged.some(t => t.isOtherAccountSubmit) || (otherAccountContext && !tagged.some(t => t.isLocalFallback || t.isContinueInvestigation))) requestType = 'account-mismatch';
        else if (tagged.some(t => t.isTestFixRetry)) requestType = 'test-fix-retry';
        else if (tagged.some(t => t.isContinueDev)) requestType = 'continue-dev';
        else if (tagged.some(t => t.isContinueInvestigation)) requestType = 'continue-investigation';
        else if (tagged.some(t => t.isLocalFallback) || toolUnavailableContext) requestType = 'fallback-tool';

        const optionCount = grp.items.length;
        const fingerprint = fnv1a32Hex(`${turnKey}|${optionCount}|${grp.items.map(it => it.normLabel).join('|')}`);
        const surface = grp.container?.matches?.('article, [data-message-author-role], model-response, agent-model-response, agent-response, remy-confirmation-card, remy-confirmation-card-v2, [class*="remy-confirmation-card" i], gem-banner, [data-test-id*="tool-approval" i], [data-test-id*="confirmation" i], [data-is-streaming], .font-claude-response, .font-claude-message')
          ? 'assistant-turn' : 'inline-card';
        return {
          container: grp.container,
          turnRoot,
          surface,
          fingerprint,
          requestType,
          optionCount,
          tagged,
          otherAccountContext,
          verifiedContext,
          toolUnavailableContext,
          hasBindingConsent,
          hasDestructiveOrPayment,
          hasPayment,
          hasOtherAccount,
          hasCaptcha,
          hasHumanOnly2FA,
          hasOAuth,
        };
      }
      return null;
    };

    if (latestTurn) {
      const fromLatest = scanCandidateRoot(latestTurn, latestTurn);
      if (fromLatest) return fromLatest;
    }
    const feedNode = latestTurn?.parentElement?.closest?.('main')
      || latestTurn?.parentElement
      || document.querySelector?.('main')
      || document.body;
    const standaloneBtns = feedNode?.querySelectorAll?.('button, [role="button"], [role="option"], [role="radio"]') || [];
    const triedStandalone = new Set();
    for (let i = standaloneBtns.length - 1; i >= 0 && triedStandalone.size < 12; i--) {
      const btn = standaloneBtns[i];
      if (!btn?.isConnected || btn.closest?.(excludedRoot) || isInOverlay(btn) || !visible(btn, styleCache)) continue;
      if (lastUserTurn && isNodeStrictlyBefore(btn, lastUserTurn)) break;
      if (latestTurn && isNodeStrictlyBefore(btn, latestTurn)) break;
      let curr = btn.parentElement;
      for (let depth = 0; depth < 6 && curr && curr !== document.body && curr !== document.documentElement && curr.tagName !== 'MAIN'; depth++, curr = curr.parentElement) {
        if (triedStandalone.has(curr) || curr.closest?.(excludedRoot) || isInOverlay(curr)) break;
        if ((curr.textContent || '').length > 4000 || curr.querySelectorAll(allTurnRootSelector).length > 1) break;
        if (curr.querySelectorAll('button, [role="button"], [role="option"], [role="radio"]').length >= 2) {
          triedStandalone.add(curr);
          const fromStandalone = scanCandidateRoot(curr, curr);
          if (fromStandalone) return fromStandalone;
          break;
        }
      }
    }
    return null;
  };

  const checkAndHandleStructuredDecision = (externalScope = null) => {
    if (!(isChatGptHost || isGemini || isClaude) || args.isTakeoverReply === true) return null;
    if (!isChatGptHost && !isFullAutoHost && args.decisionPolicy?.enabled !== true) return null;
    const styleCache = externalScope?.styleCache || new WeakMap();
    const isInOverlay = externalScope?.isInOverlay || currentOverlayScope(styleCache);
    const scope = { styleCache, isInOverlay };
    const candidate = findStructuredDecisionCandidate(scope);
    if (!candidate) return null;

    const {
      container, surface, fingerprint: decisionFingerprint, requestType, optionCount,
      tagged, hasBindingConsent, hasDestructiveOrPayment, hasPayment, hasOtherAccount, hasCaptcha, hasHumanOnly2FA, hasOAuth, verifiedContext,
    } = candidate;

    // 1. Hard guards: CAPTCHA/2FA -> captcha-required; OAuth/login -> oauth-required; binding consent or destructive/payment -> decision-blocked-safety (0 clicks).
    if (hasCaptcha || (isFullAutoHost && hasHumanOnly2FA) || detectCaptchaOr2FABlock(scope)) {
      if (isFullAutoHost) {
        return humanOnlyHold('captcha-or-2fa', 'modal', 'captcha-widget', {
          decisionFingerprint, optionCount, evidenceFlags: ['decision-card', 'captcha-widget'],
        });
      }
      metrics.observations.busy = true;
      return result('blocked', '检测到需要人工完成人机验证或密码/验证码，已暂停等待处理。', 'captcha-required', {
        surface: 'modal',
        requestType: 'captcha-or-2fa',
        policyOutcome: 'blocked-safety-guard',
        decisionFingerprint,
        optionCount,
        evidenceFlags: ['decision-card', 'captcha-widget'],
      });
    }
    if (detectAuthOrLoginBlock(styleCache) || findDotSignInCard(scope)
        || (hasOAuth && (isFullAutoHost || !tagged.some(t => t.isLocalFallback || t.isContinueInvestigation || t.isContinueDev || t.isTestFixRetry)))) {
      if (isFullAutoHost) {
        return humanOnlyHold('oauth-or-login', surface, 'oauth-text', {
          decisionFingerprint, optionCount, evidenceFlags: ['decision-card', 'oauth-text'],
        });
      }
      metrics.observations.busy = true;
      return result('blocked', '检测到需要手动登录或 OAuth 授权的弹窗，已暂停等待处理。', 'oauth-required', {
        surface,
        requestType: 'oauth-or-login',
        policyOutcome: 'blocked-safety-guard',
        decisionFingerprint,
        optionCount,
        evidenceFlags: ['decision-card', 'oauth-text'],
      });
    }
    if (isFullAutoHost) {
      if (hasBindingConsent) {
        return humanOnlyHold('alternative-choice', surface, 'binding-consent', {
          decisionFingerprint, optionCount, evidenceFlags: ['decision-card', 'safety-guard'],
        });
      }
      if (hasPayment) {
        return humanOnlyHold('alternative-choice', surface, 'payment', {
          decisionFingerprint, optionCount, evidenceFlags: ['decision-card', 'safety-guard'],
        });
      }
      if (hasOtherAccount) {
        return humanOnlyHold('account-mismatch', surface, 'other-account', {
          decisionFingerprint, optionCount, evidenceFlags: ['decision-card', 'safety-guard'],
        });
      }
    } else if (hasBindingConsent || hasDestructiveOrPayment) {
      metrics.observations.busy = true;
      const safetyMsg = hasBindingConsent
        ? '检测到需要签署协议或绑定条款确认，已拦截自动决策并等待人工处理。'
        : '检测到高风险删除或支付/扣款确认，已拦截自动决策并等待人工处理。';
      return result('blocked', safetyMsg, 'decision-blocked-safety', {
        surface,
        requestType,
        policyOutcome: 'blocked-safety-guard',
        decisionFingerprint,
        optionCount,
        evidenceFlags: ['decision-card', 'safety-guard'],
      });
    }

    // 2. Enforce 1-shot guard: if already clicked and STILL open & unanswered, NEVER click twice!
    const decisionWeakClicks = (globalThis.__agentContinueDecisionCardClicks ??= new WeakSet());
    const decisionFpSet = (globalThis.__agentContinueDecisionFingerprints ??= new Set());
    const alreadyClicked = Boolean(
      decisionWeakClicks.has(container)
      || tagged.some(opt => decisionWeakClicks.has(opt.el) || opt.el.getAttribute?.('data-agent-continue-decision-clicked') === '1')
      || container.getAttribute?.('data-agent-continue-decision-clicked') === '1'
      || (decisionFingerprint && decisionFpSet.has(decisionFingerprint))
    );
    if (alreadyClicked) {
      metrics.observations.busy = true;
      return result('blocked', '已执行一次自动选择但决策卡仍处于阻塞状态，已停止重复点击并等待人工处理。', 'decision-still-blocked', {
        surface,
        requestType,
        policyOutcome: 'still-blocked',
        decisionFingerprint,
        optionCount,
        evidenceFlags: ['decision-card', 'still-blocked'],
      });
    }

    // 3. Evaluate Layer-3 decisionPolicy (or fullAutoApproval rule)
    let chosen = null;
    if (isFullAutoHost) {
      const nonExcluded = tagged.filter(opt =>
        !opt.isAuthBtn
        && !opt.isWaitDefer
        && !opt.isButtonPayment
        && !opt.isOtherAccountSubmit
        && opt.info?.kind !== 'other-choice'
        && !otherOptionPattern.test(opt.core)
      );
      if (nonExcluded.length === 0) {
        metrics.observations.busy = true;
        return result('busy', '未命中已启用的自动决策策略（或含等待/未放行操作），等待人工选择。', 'decision-required', {
          surface,
          requestType,
          policyOutcome: 'blocked-no-rule-match',
          decisionFingerprint,
          optionCount,
          evidenceFlags: ['decision-card'],
        });
      }
      chosen = [...nonExcluded].sort(compareVisualOrder)[0];
    } else {
    const rawPolicy = args.decisionPolicy && typeof args.decisionPolicy === 'object' ? args.decisionPolicy : {};
    const policy = {
      enabled: rawPolicy.enabled === true,
      allowLocalFallback: rawPolicy.allowLocalFallback === true,
      allowContinueInvestigation: rawPolicy.allowContinueInvestigation === true,
      allowContinueDev: rawPolicy.allowContinueDev === true,
      releasePolicy: rawPolicy.releasePolicy === 'allow-after-verified' ? 'allow-after-verified' : 'ask',
      blockOtherAccountSubmit: rawPolicy.blockOtherAccountSubmit !== false,
    };
    if (policy.enabled !== true) {
      metrics.observations.busy = true;
      return result('busy', '检测到结构化决策卡（未开启自动决策策略），等待人工选择。', 'decision-required', {
        surface,
        requestType,
        policyOutcome: 'blocked-policy-disabled',
        decisionFingerprint,
        optionCount,
        evidenceFlags: ['decision-card'],
      });
    }

    let sawReleaseBlocked = false;
    let sawOtherAccountBlocked = false;
    const eligible = [];
    for (const opt of tagged) {
      if (opt.isAuthBtn || opt.isWaitDefer || opt.isButtonDestructive) continue;
      if (opt.isOtherAccountSubmit && policy.blockOtherAccountSubmit !== false) {
        sawOtherAccountBlocked = true;
        continue;
      }
      if (opt.isProductionRelease && !(policy.releasePolicy === 'allow-after-verified' && verifiedContext === true)) {
        sawReleaseBlocked = true;
        continue;
      }
      let capDenied = false;
      const matchedCaps = [];
      if (opt.isLocalFallback) {
        if (policy.allowLocalFallback === true) matchedCaps.push('localFallback');
        else capDenied = true;
      }
      if (opt.isContinueInvestigation) {
        if (policy.allowContinueInvestigation === true) matchedCaps.push('continueInvestigation');
        else capDenied = true;
      }
      if (opt.isContinueDev) {
        if (policy.allowContinueDev === true) matchedCaps.push('continueDev');
        else capDenied = true;
      }
      if (opt.isTestFixRetry) {
        if (policy.allowContinueDev === true) matchedCaps.push('testFixRetry');
        else capDenied = true;
      }
      if (opt.isProductionRelease) {
        matchedCaps.push('releaseAfterVerified');
      }
      if (!capDenied && matchedCaps.length >= 1) {
        eligible.push(opt);
      }
    }

    if (eligible.length === 0) {
      metrics.observations.busy = true;
      if (sawReleaseBlocked) {
        return result('busy', '检测到选项捆绑正式上线/发布，已按“上线前先询问”策略拦截，等待人工决定。', 'decision-required', {
          surface,
          requestType,
          policyOutcome: 'blocked-release-bundled',
          decisionFingerprint,
          optionCount,
          evidenceFlags: ['decision-card'],
        });
      }
      if (sawOtherAccountBlocked) {
        return result('busy', '检测到向他人或非本人已登录账号提交，已拦截并等待人工处理。', 'decision-required', {
          surface,
          requestType,
          policyOutcome: 'blocked-other-account',
          decisionFingerprint,
          optionCount,
          evidenceFlags: ['decision-card'],
        });
      }
      return result('busy', '未命中已启用的自动决策策略（或含等待/未放行操作），等待人工选择。', 'decision-required', {
        surface,
        requestType,
        policyOutcome: 'blocked-no-rule-match',
        decisionFingerprint,
        optionCount,
        evidenceFlags: ['decision-card'],
      });
    }

    chosen = [...eligible].sort(compareVisualOrder)[0];
    }

    const snapBefore = assistantState(scope);
    const snapTurn = lastMessageNode('assistant', scope);
    const snapBody = snapTurn?.querySelector?.('.message-body') || snapTurn;
    const assistantTextLen = snapBody ? String(snapBody.textContent ?? '').trim().length : 0;

    decisionWeakClicks.add(container);
    decisionWeakClicks.add(chosen.el);
    if (decisionFingerprint) {
      while (decisionFpSet.size >= 64) {
        const oldest = decisionFpSet.values().next().value;
        if (oldest === undefined) break;
        decisionFpSet.delete(oldest);
      }
      decisionFpSet.add(decisionFingerprint);
    }
    try {
      container.setAttribute('data-agent-continue-decision-clicked', '1');
      chosen.el.setAttribute('data-agent-continue-decision-clicked', '1');
    } catch {}
    clickTargetDom(chosen.el);
    metrics.observations.busy = true;
    return result('busy', '已按决策策略自动选择低风险选项，等待 Agent 恢复推进。', 'decision-policy-acted', {
      surface,
      requestType,
      policyOutcome: 'matched-click',
      decisionFingerprint,
      optionCount,
      assistantToken: snapBefore.assistantToken || null,
      assistantTextLen,
      evidenceFlags: ['decision-card', 'policy-matched'],
    });
  };

  const findApprovalPrompt = (externalScope = null) => {
    const selector = 'button, [role="button"], [role="option"], [role="radio"], [role="menuitem"], input[type="radio"], label, li, a, div, span';
    const excludedSelector = userExcludedSelector + ', pre, code, nav, header, aside, footer, [role="navigation"], [role="banner"], [data-testid*="sidebar"]';
    const styleCache = externalScope?.styleCache || new WeakMap();
    const isInOverlay = externalScope?.isInOverlay || currentOverlayScope(styleCache);
    const approvalPromptPattern = /(?:allow|let)\s+(?:chatgpt|(?:your\s+)?dot|gemini|claude)\s+(?:to|use)\b|\b(?:allow|let|confirm|approve|permit|grant)\b[^.?!\n]{0,140}\busing\s+(?:[\w\s.-]{0,60}[\s._-])?mcp\b|wants\s+to\s+(?:use|call|run|access|search|read|write|execute|connect|open|view|edit|send|create|update|delete)\b|permission\s+to\s+(?:use|run|access|connect|read|write|execute)|authorize\s+.+\s+to\b|requires?\s+(?:authorization|authentication|permission|sign[\s-]?in|log[\s-]?in|account[\s-]?linking)|(?:connect|link|sign\s+in\s+to|log\s+in\s+to|authorize)\s+(?:your\s+)?[a-z0-9_.\s-]{1,40}\s*(?:account|workspace|integration|connector|app)?|to\s+continue,?\s+(?:please\s+)?(?:sign\s+in|log\s+in|connect|authorize|allow|confirm)|confirm\s+(?:this\s+)?(?:action|request|tool|command|operation)|always\s+allow\s+(?:this\s+(?:tool|action|command)|future\s+calls)|allow\s+future\s+calls\s+to\s+(?:this|the)\s+tool|\b(?:do\s+you\s+authorize\s+me|authorize\s+me\s+to|should\s+i\s+(?:merge|deploy|publish|release|proceed)|would\s+you\s+like\s+me\s+to)\b|是否(?:允许|授权)\s*(?:chatgpt|(?:你的\s*)?dot|gemini|claude|我)|(?:允许|让)\s*(?:chatgpt|(?:你的\s*)?dot|gemini|claude)\s*(?:使用|访问|调用|搜索|读取|执行|连接|查看|修改)|(?:需要|请求|请先?)\s*(?:授权|登录|连接|确认权限|允许访问)|(?:连接|关联|绑定|登录|授权)\s*(?:你的|您的)?\s*[^\s，。！？]{1,30}\s*(?:账号|账户|工作区|应用|服务)?|始终允许(?:此|该)?(?:工具|操作)|允许未来调用(?:此|该)?工具/i;
    const assistantOrDialogSelector = `${assistantTurnBoundarySelector}, [role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open]${isGemini || isClaude ? ', remy-confirmation-card, remy-confirmation-card-v2, [class*="remy-confirmation-card" i], gem-banner, [data-preview-consent-card], action-card, [data-testid="tool-use-approval"], [data-test-id*="tool-approval" i], [data-test-id*="confirmation" i]' : ''}`;
    const resolveSafeTurnRoot = (node, modalEl = null) => {
      if (modalEl) return modalEl;
      const article = node?.closest?.(allTurnRootSelector);
      if (article) return article;
      const parent = node?.parentElement;
      if (parent && parent !== document.body && parent !== document.documentElement && parent.tagName !== 'MAIN'
          && parent.querySelectorAll(allTurnRootSelector).length <= 1) {
        return parent;
      }
      return node;
    };
    const isElementPointerNone = el => {
      try { return getCachedStyle(el, styleCache)?.pointerEvents === 'none'; } catch { return false; }
    };
    const isCardInCooldownOrClicked = (cardEl, pillEl = null, isChoice = false) => {
      if (!cardEl) return false;
      const nowMs = Date.now();
      const cardMap = (globalThis.__agentContinueAllowedCards ??= new WeakMap());
      const lastClickedAt = Math.max(
        cardMap.get(cardEl) || 0,
        Number(cardEl.getAttribute?.('data-agent-continue-allowed') || 0),
        Number(pillEl?.getAttribute?.('data-agent-continue-allowed') || 0),
      );
      if (lastClickedAt > 0 && nowMs - lastClickedAt < 4000) return true;
      if (isChoice && !isFullAutoHost) {
        const choiceClicks = (globalThis.__agentContinueChoiceCardClicks ??= new WeakSet());
        if (choiceClicks.has(cardEl)
            || (pillEl && choiceClicks.has(pillEl))
            || cardEl.getAttribute?.('data-agent-continue-choice-clicked') === '1'
            || pillEl?.getAttribute?.('data-agent-continue-choice-clicked') === '1') {
          return true;
        }
      }
      return false;
    };
    const compareChoiceRank = (a, b) => {
      const prioDiff = (b.info?.priority || 0) - (a.info?.priority || 0);
      if (prioDiff !== 0) return prioDiff;
      const recDiff = (b.info?.isRecommended ? 1 : 0) - (a.info?.isRecommended ? 1 : 0);
      if (recDiff !== 0) return recDiff;
      return ((b.info && !b.info.choiceOnly) ? 1 : 0) - ((a.info && !a.info.choiceOnly) ? 1 : 0);
    };
    const isDotChoiceCardAnswered = (groupEl, latestAssistantTurn, lastUserTurn, turnRoot = null, optionEls = null) => {
      if (!groupEl || !groupEl.isConnected) return true;
      if (lastUserTurn && isNodeStrictlyBefore(groupEl, lastUserTurn)) return true;
      if (latestAssistantTurn && isNodeStrictlyBefore(groupEl, latestAssistantTurn)) return true;
      if (hasAnsweredReplyIndicator(groupEl, turnRoot, optionEls, { styleCache, isInOverlay })) return true;
      return false;
    };

    const isRadioOrOptionEl = el => Boolean(
      el?.matches?.('[role="radio"], [role="option"], input[type="radio"]')
      || el?.querySelector?.('input[type="radio"]')
      || (el?.tagName === 'LABEL' && el.htmlFor && document.getElementById?.(el.htmlFor)?.type === 'radio')
    );
    const isCompanionConfirmEl = (opt, hasRadio) => Boolean(
      hasRadio
      && opt?.pillEl
      && opt.info?.priority === 1
      && !opt.pillEl.matches?.('[role="radio"], [role="option"], input[type="radio"]')
      && opt.pillEl.matches?.('button, [role="button"], input[type="submit"], input[type="button"]')
      && companionConfirmPattern.test(opt.info.core || '')
      && !buttonDestructiveOrPaymentPattern.test(opt.info.core || '')
    );
    const findCompanionConfirmButton = (groupContainer, optionElSet, hasRadio, dialog = null) => {
      if (!hasRadio || !groupContainer) return null;
      let searchRoot = groupContainer;
      for (let depth = 0; depth <= 2 && searchRoot && searchRoot !== document.body && searchRoot !== document.documentElement && searchRoot.tagName !== 'MAIN'; depth++, searchRoot = searchRoot.parentElement) {
        if (depth > 0) {
          if (dialog && !dialog.contains(searchRoot)) break;
          if (searchRoot.closest?.(excludedSelector) || searchRoot.closest?.(sidebarSelector)) break;
          if (searchRoot.querySelectorAll?.(allTurnRootSelector)?.length > 1) break;
        }
        const btns = searchRoot.querySelectorAll?.('button, [role="button"], input[type="submit"], input[type="button"]') || [];
        const matches = [];
        for (let b = 0; b < btns.length; b++) {
          const btn = btns[b];
          if (!btn?.isConnected || optionElSet.has(btn) || btn.closest?.(excludedSelector) || btn.closest?.(sidebarSelector)) continue;
          if (btn.matches?.('[role="radio"], [role="option"], input[type="radio"]')) continue;
          let insideOption = false;
          for (const optEl of optionElSet) {
            if (optEl === btn || optEl.contains?.(btn) || btn.contains?.(optEl)) { insideOption = true; break; }
          }
          if (insideOption) continue;
          const label = clean((btn.tagName === 'INPUT' ? btn.value : extractOptionText(btn, 80)) || btn.getAttribute?.('aria-label') || '');
          if (!label || !companionConfirmPattern.test(label) || buttonDestructiveOrPaymentPattern.test(label)) continue;
          if (!visible(btn, styleCache)) continue;
          matches.push(btn);
        }
        if (matches.length === 1) return matches[0];
        if (matches.length > 1) return null;
      }
      return null;
    };
    const scanRoot = (root, dialog, rawMatched, seenVisited) => {
      let nodes = [];
      try { nodes = root.querySelectorAll(selector); } catch { return; }
      for (let i = 0; i < nodes.length; i++) {
        const el = nodes[i];
        if (seenVisited.has(el)) continue;
        seenVisited.add(el);
        if (el.shadowRoot) scanRoot(el.shadowRoot, dialog, rawMatched, seenVisited);
        const childCount = el.childElementCount;
        if (childCount > 10) continue;
        const isButtonLike = el.tagName === 'BUTTON' || el.tagName === 'INPUT' || el.getAttribute?.('role') === 'button' || el.tagName === 'GEM-BUTTON';
        if (childCount > (isButtonLike ? 10 : 4)) continue;
        const isRadioInput = el.tagName === 'INPUT' && el.type === 'radio';
        const rawTC = isRadioInput ? '' : el.textContent;
        if (rawTC && rawTC.length > 180) continue;
        if (editor && (el === editor || editor.contains(el))) continue;
        if (composer && (el === composer || composer.contains(el))) continue;
        if (el.closest?.(excludedSelector) || el.closest?.(sidebarSelector)) continue;
        if (dialog ? el.closest?.(overlaySelector) !== dialog : isInOverlay(el)) continue;
        if (el.tagName === 'A' && el.hasAttribute('href') && !el.matches?.('[role="button"]') && !/oauth|authorize|connect|login|signin|auth/i.test(el.getAttribute('href') || '')) continue;
        let optText = rawTC ? extractOptionText(el) : '';
        if (!optText && (isRadioInput || el.matches?.('button, [role="button"], [role="option"], [role="radio"], [role="menuitem"]'))) {
          optText = (el.getAttribute?.('aria-label') || '').trim();
        }
        const info = classifyOptionText(optText);
        if (!info) continue;
        if (!visible(el, styleCache)) continue;
        rawMatched.push({ el, info });
      }
    };

    const semanticSelector = 'button, [role="button"], [role="option"], [role="radio"], [role="menuitem"], input[type="radio"], a, label, input[type="button"], input[type="submit"]';
    // A short title alone says nothing about the requested scope. Only accept
    // this compact Dot layout for named diagnostics with the full choice set.
    const compactToolDialog = dialog => {
      if (!isDot || !dialog) return null;
      const heading = dialog.querySelector(':scope > :is(h1,h2,h3,[role="heading"])');
      if (!heading || !/^(使用工具|use tool)[?？]?$/i.test(clean(heading.textContent)) || !visible(heading, styleCache)) return null;
      const tools = dialog.querySelectorAll('code, [data-testid="tool-name"]');
      if (tools.length !== 1 || !/^(echo|stat_file|windows_status)$/.test(clean(tools[0].textContent))
          || !visible(tools[0], styleCache) || dialog.querySelector('input, textarea, select, [contenteditable="true"]')) return false;
      const controls = [...dialog.querySelectorAll(semanticSelector)];
      if (controls.length !== 3 || !controls.every(el => el.matches('button:enabled')
          && !el.closest('[aria-disabled="true"], [inert]') && visible(el, styleCache))) return false;
      const labels = controls.map(el => clean(extractOptionText(el)).toLowerCase());
      return labels.some(label => /^(always allow|始终允许|总是允许)$/.test(label))
        && labels.some(label => /^(allow once|仅允许一次|允许一次)$/.test(label))
        && labels.some(label => /^(deny|拒绝|不允许)$/.test(label));
    };
    const evaluateRoots = (roots, dialog = null, dotGuard = null, compact = false) => {
      const rawMatched = [];
      const seenVisited = new Set();
      for (const root of roots) scanRoot(root, dialog, rawMatched, seenVisited);
      if (!rawMatched.length) return null;

      // Collapse nested parent-child chains in O(M * depth) via element->item map.
      const matchedByEl = new Map();
      for (let i = 0; i < rawMatched.length; i++) matchedByEl.set(rawMatched[i].el, rawMatched[i]);
      const nonLeafEls = new Set();
      for (let i = 0; i < rawMatched.length; i++) {
        const item = rawMatched[i];
        let parent = item.el.parentElement;
        while (parent) {
          const ancestor = matchedByEl.get(parent);
          if (ancestor && ancestor.info.kind === item.info.kind) {
            nonLeafEls.add(ancestor.el);
          }
          parent = parent.parentElement;
        }
      }
      const leafItems = rawMatched.filter(item => !nonLeafEls.has(item.el));
      const options = [];
      const seenPills = new Set();
      for (const leaf of leafItems) {
        const chain = [leaf];
        let parent = leaf.el.parentElement;
        while (parent) {
          const ancestor = matchedByEl.get(parent);
          if (ancestor && ancestor.info.kind === leaf.info.kind) chain.push(ancestor);
          parent = parent.parentElement;
        }
        chain.reverse(); // outermost to innermost
        let pill = [...chain].reverse().find(item => item.el.matches?.(semanticSelector));
        let isInteractive = Boolean(pill);
        if (!pill) {
          pill = [...chain].reverse().find(item => item.info.hasBadge || item.el.children?.length >= 2);
          if (pill && pill.info?.hasLetterBadge) isInteractive = true;
        }
        if (!pill) {
          const pointerPill = [...chain].reverse().find(item => {
            try { return item.el.tabIndex >= 0 || getCachedStyle(item.el, styleCache)?.cursor === 'pointer'; }
            catch { return false; }
          });
          if (pointerPill) {
            pill = pointerPill;
            isInteractive = true;
          } else {
            pill = chain[0];
          }
        }
        if (!isInteractive) {
          try {
            if (pill.info.hasLetterBadge || pill.el.tabIndex >= 0 || getCachedStyle(pill.el, styleCache)?.cursor === 'pointer') {
              isInteractive = true;
            }
          } catch {}
        }
        if (seenPills.has(pill.el)) continue;
        seenPills.add(pill.el);
        options.push({ pillEl: pill.el, info: pill.info, isInteractive });
      }

      const allowOptions = options.filter(o => o.info.priority > 0 && (!dialog ? (!o.info.choiceOnly || isDot || isFullAutoHost) : !o.info.choiceOnly));
      const denyOptions = options.filter(o => o.info.kind === 'deny');
      const otherOptions = options.filter(o => o.info.kind === 'other-choice');
      if (!allowOptions.length) return null;
      if (compact && (allowOptions.length !== 2 || denyOptions.length !== 1 || otherOptions.length !== 0)) return null;
      if (dialog) {
        const dialogHasRadio = options.some(o => isRadioOrOptionEl(o.pillEl));
        const dialogAllows = dialogHasRadio ? allowOptions.filter(o => !isCompanionConfirmEl(o, true)) : allowOptions;
        const highestPriority = dialogAllows.reduce((highest, option) => Math.max(highest, option.info.priority), 0);
        if (dialogAllows.filter(o => o.isInteractive && o.info.priority === highestPriority).length > 1) return null;
      }

      let deferredMatch = null;
      for (const allowOpt of [...allowOptions].reverse()) {
        let groupContainer = null;
        let pairedDeny = null;
        for (const denyOpt of denyOptions) {
          if (denyOpt.pillEl === allowOpt.pillEl) continue;
          const lca = findLCA(allowOpt.pillEl, denyOpt.pillEl);
          if (!lca || lca.querySelectorAll(allTurnRootSelector).length > 1) continue;
          if (!groupContainer || groupContainer.contains(lca)) {
            groupContainer = lca;
            pairedDeny = denyOpt;
          }
        }
        if (groupContainer && pairedDeny) {
          const stolenFromTighterCard = allowOptions.some(otherAllow => {
            if (otherAllow === allowOpt) return false;
            const otherLca = findLCA(otherAllow.pillEl, pairedDeny.pillEl);
            return Boolean(otherLca && otherLca !== groupContainer && groupContainer.contains(otherLca));
          });
          if (stolenFromTighterCard) {
            groupContainer = null;
            pairedDeny = null;
          }
        }
        if (!groupContainer) {
          if (allowOpt.info.choiceOnly) continue;
          const hasStandaloneOther = (isDot || isFullAutoHost) && allowOpt.info.highConfidence && otherOptions.length > 0;
          if (!allowOpt.isInteractive || (!allowOpt.pillEl.closest?.(assistantOrDialogSelector) && !hasStandaloneOther)) continue;
          let curr = allowOpt.pillEl.parentElement;
          for (let depth = 0; depth < 12 && curr && curr !== document.body && curr !== document.documentElement && curr.tagName !== 'MAIN'; depth++, curr = curr.parentElement) {
            if (curr.querySelectorAll(allTurnRootSelector).length > 1) break;
            if (curr.closest?.(excludedSelector) || curr.closest?.(sidebarSelector)) break;
            const currText = extractOptionText(curr, 4000);
            if (!allowOpt.pillEl.closest?.(assistantOrDialogSelector)) {
              if (toolDialogPattern.test(currText) && otherOptions.some(o => curr.contains(o.pillEl))) {
                groupContainer = curr;
                break;
              }
              continue;
            }
            if (approvalPromptPattern.test(currText)) {
              groupContainer = curr;
              break;
            }
            if (allowOpt.info.highConfidence && (
              curr.matches?.(assistantOrDialogSelector)
              || curr.parentElement?.matches?.(assistantOrDialogSelector)
            )) {
              groupContainer = curr;
              break;
            }
          }
        }
        if (!groupContainer) continue;
        if (compact) groupContainer = dialog;
        // Dot can stack Always allow / Allow for this conversation above Once + Deny (3- or 4-option cards).
        if ((isDot || isFullAutoHost) && !compact) {
          const innerHasRadio = options.some(o => groupContainer.contains(o.pillEl) && isRadioOrOptionEl(o.pillEl));
          const innerAllows = allowOptions.filter(o => groupContainer.contains(o.pillEl) && !isCompanionConfirmEl(o, innerHasRadio)).sort(compareChoiceRank);
          const innerDenies = denyOptions.filter(o => groupContainer.contains(o.pillEl));
          if ((innerAllows[0]?.info.priority || 0) < 3 && innerDenies.length <= 1) {
            let outer = groupContainer.parentElement;
            for (let depth = 0; depth < 3 && outer && outer !== document.body && outer !== document.documentElement && outer.tagName !== 'MAIN'; depth++, outer = outer.parentElement) {
              if (dialog && !dialog.contains(outer)) break;
              if (outer.closest?.(excludedSelector) || outer.closest?.(sidebarSelector)) break;
              if (outer.querySelectorAll(allTurnRootSelector).length > 1) break;
              const outerHasRadio = options.some(o => outer.contains(o.pillEl) && isRadioOrOptionEl(o.pillEl));
              const outerAllows = allowOptions.filter(o => outer.contains(o.pillEl) && !isCompanionConfirmEl(o, outerHasRadio)).sort(compareChoiceRank);
              const outerDenies = denyOptions.filter(o => outer.contains(o.pillEl));
              const outerOthers = otherOptions.filter(o => outer.contains(o.pillEl));
              if (outerDenies.length > innerDenies.length) break;
              const totalOuter = outerAllows.length + outerDenies.length + outerOthers.length;
              if (totalOuter > 4) break;
              const hasHigherPersistent = outerAllows.some(o => !groupContainer.contains(o.pillEl) && o.info.priority >= 3);
              if (!hasHigherPersistent) continue;
              const outerText = extractOptionText(outer, 4000);
              const isOuterToolCard = toolDialogPattern.test(outerText)
                || Boolean(outer.matches?.('[role="dialog"], [role="alertdialog"], [role="radiogroup"], [role="listbox"]'));
              if (isOuterToolCard) {
                groupContainer = outer;
                break;
              }
            }
          }
        }
        const turnRoot = resolveSafeTurnRoot(groupContainer);
        const rawGroupAllows = allowOptions.filter(o => groupContainer.contains(o.pillEl));
        const groupDenies = denyOptions.filter(o => groupContainer.contains(o.pillEl));
        const groupOthers = otherOptions.filter(o => groupContainer.contains(o.pillEl));
        const hasRadioControl = rawGroupAllows.some(o => isRadioOrOptionEl(o.pillEl))
          || groupDenies.some(o => isRadioOrOptionEl(o.pillEl))
          || groupOthers.some(o => isRadioOrOptionEl(o.pillEl));
        const groupAllows = (hasRadioControl ? rawGroupAllows.filter(o => !isCompanionConfirmEl(o, true)) : rawGroupAllows).sort(compareChoiceRank);
        if (!groupAllows.length) continue;
        const groupAll = [...groupAllows, ...groupDenies, ...groupOthers];
        const optionElSet = new Set(groupAll.map(o => o.pillEl));
        const confirmButton = findCompanionConfirmButton(groupContainer, optionElSet, hasRadioControl, dialog);
        if (isDot && !dialog && dotGuard) {
          if (isDotChoiceCardAnswered(groupContainer, dotGuard.latestAssistantTurn, dotGuard.lastUserTurn, turnRoot, optionElSet)) continue;
        }
        const isToolContainer = toolDialogPattern.test(extractOptionText(groupContainer, 4000)) || toolDialogPattern.test(extractOptionText(turnRoot, 4000));
        if (!dialog && !isToolContainer && (!(isDot || isFullAutoHost) || groupDenies.length === 0)) {
          if (!isDot && !isFullAutoHost) continue;
          if (utilityChipPattern.test(groupAllows[0]?.info?.core || '')) continue;
          const highestPrio = groupAllows[0]?.info.priority || 0;
          const hasDecisionContext = dotDecisionPromptPattern.test(extractOptionText(turnRoot, 4000));
          const uniqueRec = groupAllows.filter(o => o.info.isRecommended === true && !utilityChipPattern.test(o.info.core || ''));
          if (!(highestPrio >= 2 && groupAllows.filter(o => o.info.priority === highestPrio).length === 1)
              && !(hasDecisionContext && uniqueRec.length === 1)) {
            continue;
          }
        }
        if (!dialog && !isToolContainer && groupAllows.length >= 2 && compareChoiceRank(groupAllows[0], groupAllows[1]) === 0) {
          continue;
        }

        const isOptionCompleted = opt => {
          const el = opt.pillEl;
          if (!el || !el.isConnected) return true;
          if (['aria-checked', 'aria-pressed', 'aria-selected'].some(attr => el.getAttribute(attr) === 'true')) return true;
          if (['checked', 'selected', 'active'].includes(el.getAttribute('data-state')) || el.getAttribute('data-selected') === 'true') return true;
          if (/[✓✔☑]/.test(el.textContent || '')) return true;
          return false;
        };
        if (groupAll.some(isOptionCompleted)) continue;

        const isOptionDisabledOrBusy = opt => {
          const el = opt.pillEl;
          if (!el || !el.isConnected || el.disabled || el.matches?.(':disabled')
              || isMdcDisabled(el)
              || el.closest('[inert], [aria-disabled="true"]')) return true;
          const nestedRadio = el.tagName === 'LABEL' ? el.querySelector?.('input[type="radio"]') : null;
          if (nestedRadio && (nestedRadio.disabled || nestedRadio.matches?.(':disabled'))) return true;
          if (el.getAttribute('aria-busy') === 'true' || el.getAttribute('data-loading') === 'true' || el.querySelector?.('.animate-spin')) return true;
          if (isElementPointerNone(el)) return true;
          return false;
        };
        const isMdcOrGem = el => isGemini && Boolean(el?.matches?.('.mdc-button, .mat-mdc-button, .mat-mdc-outlined-button, .mat-mdc-unelevated-button, .mat-mdc-raised-button, gem-button, gem-button button') || el?.closest?.('gem-button, remy-confirmation-card, remy-confirmation-card-v2, [class*="remy-confirmation-card" i], gem-banner, [data-test-id*="tool-approval" i], [data-test-id*="confirmation" i]'));
        const hasCheckmarkSvg = pillEl => {
          const allowTrailingHeuristic = isDot && !dialog && !isMdcOrGem(pillEl);
          const svgs = pillEl.querySelectorAll('svg');
          for (let s = 0; s < svgs.length; s++) {
            const svg = svgs[s];
            const meta = `${svg.getAttribute?.('class') || ''} ${svg.getAttribute?.('aria-label') || ''} ${svg.getAttribute?.('data-testid') || ''} ${svg.getAttribute?.('data-icon') || ''}`;
            if (/check|tick|selected|done/i.test(meta)) return true;
            if (!allowTrailingHeuristic) continue;
            if (!svg.children?.length) return true;
            if (pillEl.firstElementChild !== svg && pillEl.firstChild
              && (pillEl.firstChild.compareDocumentPosition?.(svg) & Node.DOCUMENT_POSITION_FOLLOWING)) return true;
          }
          return false;
        };
        const hasAsymmetricSvgCheckmark = groupAllows.length > 0 && groupDenies.length > 0 && (
          (groupAllows.some(o => hasCheckmarkSvg(o.pillEl)) && groupDenies.every(o => o.pillEl.querySelectorAll('svg').length === 0))
          || (groupDenies.some(o => hasCheckmarkSvg(o.pillEl)) && groupAllows.every(o => o.pillEl.querySelectorAll('svg').length === 0))
        );

        if (groupAll.some(isOptionDisabledOrBusy) || hasAsymmetricSvgCheckmark) continue;
        if (dialog && (!dialog.contains(groupContainer) || !groupAllows[0]?.isInteractive
          || groupAllows[0]?.info.priority === groupAllows[1]?.info.priority)) return null;
        const standaloneDotPair = (((isDot || isFullAutoHost) && (Boolean(pairedDeny) || (isToolContainer && groupOthers.length > 0)))
          || ((isGemini || isClaude) && isToolContainer && Boolean(pairedDeny)))
          && !isInOverlay(groupContainer)
          && !groupContainer.closest?.(sidebarSelector)
          && !groupContainer.closest?.(excludedSelector)
          && groupContainer.querySelectorAll(allTurnRootSelector).length <= 1
          && extractOptionText(groupContainer, 4000).length > 0;
        if (groupContainer.closest?.(assistantOrDialogSelector) || standaloneDotPair) {
          const isDotChoice = (isDot || ((isGemini || isClaude) && (isFullAutoHost || args.decisionPolicy?.enabled === true))) && !dialog && !isToolContainer && groupAllows[0]?.info.priority === 1;
          const matchObj = { groupAllows, groupDenies, groupOthers, groupContainer, isDotChoice, isToolContainer, hasRadioControl, confirmButton };
          if (!dialog && isCardInCooldownOrClicked(groupContainer, groupAllows[0]?.pillEl, isDotChoice)) {
            if (!deferredMatch) deferredMatch = { ...matchObj, isDeferred: true };
            continue;
          }
          return matchObj;
        }
      }
      return deferredMatch;
    };

    const rawDialogs = document.querySelectorAll(overlaySelector);
    const dialogs = [];
    const modalClicks = (globalThis.__agentContinuePersistentModalClicks ??= new WeakSet());
    const persistentModalState = (globalThis.__agentContinuePersistentModalState ??= new Map());
    for (let i = 0; i < rawDialogs.length; i++) {
      const dlg = rawDialogs[i];
      if (!visible(dlg, styleCache) || isExplicitlyHiddenOrOffscreen(dlg, styleCache)) {
        modalClicks.delete(dlg);
      } else if (!dlg.closest?.(excludedSelector) && !dlg.closest?.('[inert]')) dialogs.push(dlg);
    }
    const visibleDialogTexts = new Set(dialogs.map(dlg => clean(extractOptionText(dlg, 4000)).slice(0, 240)).filter(Boolean));
    for (const [key, entry] of persistentModalState) {
      const entryNode = getModalEntryNode(entry);
      if (entryNode?.isConnected && dialogs.includes(entryNode)) continue;
      // A same-text replacement is not a confirmed close. Keep its guard, not the old DOM.
      if (visibleDialogTexts.has(key)) {
        if (Object.hasOwn(entry, 'nodeRef')) entry.nodeRef = null;
        if (Object.hasOwn(entry, 'node')) entry.node = null;
      } else persistentModalState.delete(key);
    }
    while (persistentModalState.size > 32) {
      const oldest = persistentModalState.keys().next().value;
      if (oldest === undefined) break;
      persistentModalState.delete(oldest);
    }
    const isToolDialog = dlg => {
      const snippet = extractOptionText(dlg, 4000);
      return snippet.length > 0 && toolDialogPattern.test(snippet);
    };
    if (dialogs.length) {
      const rawDialogMatches = [];
      for (const dlg of dialogs) {
        const compact = compactToolDialog(dlg);
        const match = evaluateRoots([dlg], dlg, null, compact === true);
        const tool = compact ?? isToolDialog(dlg);
        if (match || tool || compact === false) rawDialogMatches.push({ dlg, match, tool, compactRejected: compact === false });
      }
      const dialogMatches = rawDialogMatches.filter(entry =>
        !rawDialogMatches.some(other => other !== entry && entry.dlg.contains(other.dlg) && (other.match || !entry.match))
      );
      if (dialogMatches.length === 1) {
        const { dlg, match, tool, compactRejected } = dialogMatches[0];
        const overlappingBackdropModal = dialogs.some(other => other !== dlg
          && !other.contains(dlg) && !dlg.contains(other)
          && (other.getAttribute?.('aria-modal') === 'true' || other.tagName === 'DIALOG' || other.getAttribute?.('role') === 'alertdialog'));
        if (overlappingBackdropModal) return { modalPending: true, dialog: null };
        if (match && (args.autoAllow !== true || tool || isFullAutoHost)) return match;
        return { ...match, modalPending: true, dialog: dlg, compactRejected };
      }
      if (dialogMatches.length > 1) {
        return { modalPending: true, dialog: null };
      }
      // None of the visible dialogs are tool/approval dialogs. Fall through to pageRoots
      // so benign Radix popovers/side drawers never stall sending under autoAllow.
    }

    const lastUserTurn = lastMessageNode('user', { styleCache, isInOverlay });
    const rawAssistantTurns = isGemini || isClaude
      ? messageNodes('assistant', { styleCache, isInOverlay }).filter(el => !lastUserTurn || !isNodeStrictlyBefore(el, lastUserTurn))
      : document.querySelectorAll('article.message-row:not(.self), [data-message-author-role="assistant"], [data-chatgpt-search-unit-key$=":assistant"][data-chatgpt-search-message-ids]');
    const recentAssistantTurns = isGemini || isClaude ? rawAssistantTurns.slice(-2) : [];
    if (!isGemini && !isClaude) {
      for (let i = rawAssistantTurns.length - 1; i >= 0 && recentAssistantTurns.length < 2; i--) {
        const el = rawAssistantTurns[i];
        if (!el.closest?.(sidebarSelector) && !isInOverlay(el) && visible(el, styleCache)) {
          recentAssistantTurns.unshift(el);
        }
      }
    }
    const latestAssistantTurn = recentAssistantTurns.at(-1) || null;
    const pageRoots = [...recentAssistantTurns];
    const standaloneRoots = [];
    if (isGemini || isClaude) {
      const cardNodes = document.querySelectorAll('remy-confirmation-card, remy-confirmation-card-v2, [class*="remy-confirmation-card" i], gem-banner, [data-preview-consent-card], action-card, [data-testid="tool-use-approval"], [data-test-id*="tool-approval" i], [data-test-id*="confirmation" i]');
      for (let i = cardNodes.length - 1; i >= 0 && standaloneRoots.length < 6; i--) {
        const card = cardNodes[i];
        if (!card?.isConnected || isInOverlay(card) || card.closest?.(sidebarSelector) || card.closest?.(excludedSelector)) continue;
        if (lastUserTurn && isNodeStrictlyBefore(card, lastUserTurn)) continue;
        if (!visible(card, styleCache)) continue;
        if (!pageRoots.some(r => r === card || r.contains(card))) standaloneRoots.unshift(card);
      }
      if (standaloneRoots.length) pageRoots.push(...standaloneRoots);
    }
    if (isDot || isFullAutoHost || isGemini || isClaude) {
      const feedNode = latestAssistantTurn?.parentElement?.closest?.('main')
        || latestAssistantTurn?.parentElement
        || document.querySelector?.('main')
        || (typeof document.body?.querySelectorAll === 'function' ? document.body : null);
      const candidateButtons = feedNode?.querySelectorAll
        ? feedNode.querySelectorAll('button, [role="button"], [role="option"], [role="radio"]')
        : [];
      const isActionableControl = btn => Boolean(
        btn?.isConnected
        && !btn.disabled
        && !btn.matches?.(':disabled')
        && !isMdcDisabled(btn)
        && !btn.closest?.('[inert], [aria-disabled="true"]')
        && btn.getAttribute?.('aria-busy') !== 'true'
        && btn.getAttribute?.('data-loading') !== 'true'
        && !['aria-checked', 'aria-pressed', 'aria-selected'].some(attr => btn.getAttribute?.(attr) === 'true')
        && !['checked', 'selected', 'active'].includes(btn.getAttribute?.('data-state'))
        && btn.getAttribute?.('data-selected') !== 'true'
        && !isElementPointerNone(btn)
      );
      for (let i = candidateButtons.length - 1; i >= 0 && standaloneRoots.length < 12; i--) {
        const el = candidateButtons[i];
        if (lastUserTurn && isNodeStrictlyBefore(el, lastUserTurn)) break;
        const maxKids = el?.matches?.('button, [role="button"], gem-button') ? 10 : 4;
        if (!el?.isConnected || el.disabled || el.getAttribute?.('aria-disabled') === 'true' || el.childElementCount > maxKids) continue;
        const rawTC = el.textContent;
        if (rawTC && rawTC.length > 180) continue;
        if (editor && (el === editor || editor.contains(el))) continue;
        if (composer && (el === composer || composer.contains(el))) continue;
        const txt = (rawTC ? extractOptionText(el) : '') || el.getAttribute?.('aria-label')?.trim() || '';
        const txtInfo = classifyOptionText(txt);
        const isAnchorOption = txtInfo && (txtInfo.kind === 'deny' || txtInfo.kind === 'other-choice' || txtInfo.isRecommended);
        if (!isAnchorOption) continue;
        if (el.closest?.(excludedSelector) || el.closest?.(sidebarSelector) || isInOverlay(el)) continue;
        if (!isActionableControl(el) || !visible(el, styleCache)) continue;
        let curr = el.parentElement;
        for (let depth = 0; depth < 6 && curr && curr !== document.body && curr !== document.documentElement; depth++, curr = curr.parentElement) {
          if (curr.closest?.(excludedSelector) || curr.closest?.(sidebarSelector) || isInOverlay(curr)) break;
          if ((curr.textContent || '').length > 4000) break;
          if (curr.querySelectorAll(allTurnRootSelector).length > 1) break;
          if (pageRoots.includes(curr) || pageRoots.some(r => r.contains(curr))
              || standaloneRoots.includes(curr) || standaloneRoots.some(r => r.contains(curr))) break;
          const cardControls = curr.querySelectorAll('button, [role="button"], [role="option"], [role="radio"], input[type="radio"]');
          if (cardControls.length >= 2) {
            let otherActionableCount = 0;
            for (let k = 0; k < cardControls.length; k++) {
              const sibling = cardControls[k];
              if (sibling === el) continue;
              const sRaw = sibling.tagName === 'INPUT' ? '' : sibling.textContent;
              if (sRaw && sRaw.length > 180) continue;
              const sLabel = (sRaw ? extractOptionText(sibling) : '') || sibling.getAttribute?.('aria-label')?.trim() || '';
              if (!sLabel || chromeButtonPattern.test(sLabel) || !isActionableControl(sibling)) continue;
              otherActionableCount++;
              break;
            }
            if (otherActionableCount > 0) {
              // If Dot stacked Always allow / Allow for this conversation in a sibling row above Once + Deny, promote to the enclosing tool card.
              let chosenRoot = curr;
              if (!toolDialogPattern.test(extractOptionText(chosenRoot, 4000))) {
                let outer = chosenRoot.parentElement;
                for (let up = 0; up < 2 && outer && outer !== document.body && outer !== document.documentElement && outer.tagName !== 'MAIN'; up++, outer = outer.parentElement) {
                  if (outer.closest?.(excludedSelector) || outer.closest?.(sidebarSelector) || isInOverlay(outer)) break;
                  if (outer.querySelectorAll(allTurnRootSelector).length > 1) break;
                  if ((outer.textContent || '').length > 4000) break;
                  if (outer.querySelectorAll('button, [role="button"], [role="option"], [role="radio"], input[type="radio"]').length > 6) break;
                  if (pageRoots.includes(outer) || pageRoots.some(r => r.contains(outer))
                      || standaloneRoots.includes(outer) || standaloneRoots.some(r => r.contains(outer))) break;
                  if (toolDialogPattern.test(extractOptionText(outer, 4000))) {
                    chosenRoot = outer;
                    break;
                  }
                }
              }
              standaloneRoots.unshift(chosenRoot);
              break;
            }
          }
        }
      }
      for (const root of standaloneRoots) {
        if (!pageRoots.includes(root)) pageRoots.push(root);
      }
    }

    const findDotChoicePrompt = () => {
      if (!isDot) return null;
      const choiceRoots = [...standaloneRoots.slice().reverse()];
      if (latestAssistantTurn) choiceRoots.push(latestAssistantTurn);
      const answeredTurnCache = new Map();
      let deferredChoice = null;
      for (const root of choiceRoots) {
        if (!root?.isConnected || isInOverlay(root) || root.closest?.(excludedSelector) || root.closest?.(sidebarSelector)) continue;
        const turnRoot = resolveSafeTurnRoot(root);
        const rawBtns = root.querySelectorAll('button, [role="button"], [role="option"], [role="radio"]');
        const controls = [];
        for (let i = 0; i < rawBtns.length; i++) {
          const el = rawBtns[i];
          const maxKids = el?.matches?.('button, [role="button"], gem-button') ? 10 : 4;
          if (!el?.isConnected || el.childElementCount > maxKids) continue;
          const rawTC = el.textContent;
          if (rawTC && rawTC.length > 180) continue;
          if (editor && (el === editor || editor.contains(el))) continue;
          if (composer && (el === composer || composer.contains(el))) continue;
          if (el.closest?.(excludedSelector) || el.closest?.(sidebarSelector) || isInOverlay(el)) continue;
          let label = rawTC ? extractOptionText(el) : '';
          if (!label) label = String(el.getAttribute?.('aria-label') || '').trim();
          if (!label || label.length > 140 || chromeButtonPattern.test(label)) continue;
          if (!visible(el, styleCache)) continue;
          controls.push({ el, label, info: classifyOptionText(label), index: controls.length });
        }
        if (controls.length < 2) continue;
        const tailControls = controls.slice(-16);

        // Build candidate tight choice groups starting from the trailing controls upward.
        const triedContainers = new Set();
        const groups = [];
        for (let i = tailControls.length - 1; i >= 1; i--) {
          for (let j = i - 1; j >= 0; j--) {
            const lca = findLCA(tailControls[i].el, tailControls[j].el);
            if (!lca || triedContainers.has(lca)) continue;
            triedContainers.add(lca);
            if (lca.querySelectorAll(allTurnRootSelector).length > 1) continue;
            if (isInOverlay(lca) || lca.closest?.(excludedSelector) || lca.closest?.(sidebarSelector)) continue;
            const grpControls = tailControls.filter(c => lca.contains(c.el));
            if (grpControls.length >= 2 && grpControls.length <= 4) {
              groups.push({ container: lca, items: grpControls });
            }
          }
        }
        // Prefer tightest innermost groups closest to the end of the turn.
        groups.sort((a, b) => {
          const endDiff = b.items.at(-1).index - a.items.at(-1).index;
          if (endDiff !== 0) return endDiff;
          if (a.container.contains(b.container)) return 1;
          if (b.container.contains(a.container)) return -1;
          return a.items.length - b.items.length;
        });

        const turnText = extractOptionText(turnRoot, 4000);
        const turnDecisionMatch = dotDecisionPromptPattern.test(turnText);
        for (const grp of groups) {
          const grpOptionSet = new Set(grp.items.map(c => c.el));
          const answeredCacheKey = grp.container;
          let answered = answeredTurnCache.get(answeredCacheKey);
          if (answered === undefined) {
            answered = isDotChoiceCardAnswered(grp.container, latestAssistantTurn, lastUserTurn, turnRoot, grpOptionSet);
            answeredTurnCache.set(answeredCacheKey, answered);
          }
          if (answered) continue;
          const grpText = extractOptionText(grp.container, 4000);
          if (bindingConsentPattern.test(turnText) || bindingConsentPattern.test(grpText)) continue;
          if (containerDestructiveOrPaymentPattern.test(turnText) || containerDestructiveOrPaymentPattern.test(grpText)) continue;
          const anyCompletedOrDisabled = grp.items.some(c => {
            const el = c.el;
            if (!el.isConnected || el.disabled || el.matches?.(':disabled') || el.closest('[inert], [aria-disabled="true"]')) return true;
            if (el.getAttribute('aria-busy') === 'true' || el.getAttribute('data-loading') === 'true' || el.querySelector?.('.animate-spin')) return true;
            if (['aria-checked', 'aria-pressed', 'aria-selected'].some(a => el.getAttribute(a) === 'true')) return true;
            if (['checked', 'selected', 'active'].includes(el.getAttribute('data-state')) || el.getAttribute('data-selected') === 'true') return true;
            if (/[✓✔☑]/.test(el.textContent || '') || isElementPointerNone(el)) return true;
            return false;
          });
          if (anyCompletedOrDisabled) continue;

          const hasCheckSvg = pillEl => {
            const svgs = pillEl.querySelectorAll('svg');
            for (let s = 0; s < svgs.length; s++) {
              const svg = svgs[s];
              const meta = `${svg.getAttribute?.('class') || ''} ${svg.getAttribute?.('aria-label') || ''} ${svg.getAttribute?.('data-testid') || ''} ${svg.getAttribute?.('data-icon') || ''}`;
              if (/check|tick|selected|done/i.test(meta) || !svg.children?.length) return true;
              if (pillEl.firstElementChild !== svg && pillEl.firstChild && (pillEl.firstChild.compareDocumentPosition?.(svg) & Node.DOCUMENT_POSITION_FOLLOWING)) return true;
            }
            return false;
          };
          if (grp.items.some(c => hasCheckSvg(c.el)) && grp.items.some(c => c.el.querySelectorAll('svg').length === 0)) continue;

          const denies = grp.items.filter(c => c.info?.kind === 'deny');
          const nonDenies = grp.items.filter(c => {
            if (c.info?.kind === 'deny' || c.info?.kind === 'other-choice') return false;
            const normalizedLabel = c.label.replace(recommendationSuffixPattern, '').trim();
            return !buttonDestructiveOrPaymentPattern.test(c.label)
              && !buttonDestructiveOrPaymentPattern.test(normalizedLabel)
              && !highRiskActionOptionPattern.test(c.label)
              && !highRiskActionOptionPattern.test(normalizedLabel);
          });
          const hasContextDecision = turnDecisionMatch || dotDecisionPromptPattern.test(grpText);

          let chosen = null;
          if (denies.length >= 1 && nonDenies.length >= 1) {
            const eligible = nonDenies.filter(c =>
              (c.info && c.info.priority > 0) || c.info?.isRecommended || hasContextDecision || nonDenies.length === 1
            );
            if (eligible.length) {
              eligible.sort((a, b) => compareChoiceRank(a, b) || (a.index - b.index));
              if (eligible.length === 1 || compareChoiceRank(eligible[0], eligible[1]) !== 0) {
                chosen = eligible[0];
              }
            }
          } else if (denies.length === 0 && nonDenies.length >= 2 && hasContextDecision) {
            const recommended = nonDenies.filter(c => c.info?.isRecommended === true && !utilityChipPattern.test(c.label));
            if (recommended.length === 1) {
              chosen = recommended[0];
            }
          }
          if (chosen) {
            const syntheticInfo = chosen.info || {
              kind: 'allow',
              priority: 1,
              raw: chosen.label,
              core: chosen.label.toLowerCase(),
              hasBadge: false,
              hasLetterBadge: false,
              isRecommended: false,
              choiceOnly: true,
              highConfidence: true,
            };
            const choiceObj = {
              groupAllows: [{ pillEl: chosen.el, info: syntheticInfo, isInteractive: true }],
              groupDenies: denies.map(d => ({ pillEl: d.el, info: d.info, isInteractive: true })),
              groupContainer: grp.container,
              isDotChoice: true,
            };
            if (isCardInCooldownOrClicked(grp.container, chosen.el, true)) {
              if (!deferredChoice) deferredChoice = { ...choiceObj, isDeferred: true };
              continue;
            }
            return choiceObj;
          }
        }
      }
      return deferredChoice;
    };

    const dotGuard = isDot ? { latestAssistantTurn, lastUserTurn } : null;
    const evalMatch = pageRoots.length ? evaluateRoots(pageRoots, null, dotGuard) : null;
    // A nested Once/Deny row is not a second choice while Always is settling.
    const settlingTool = evalMatch?.isDeferred && evalMatch.groupAllows?.[0]?.info.kind === 'always-allow'
      && evalMatch.groupAllows.some(option => option.info.kind === 'allow-once');
    const choiceMatch = (!evalMatch || (evalMatch.isDeferred && !settlingTool)) ? findDotChoicePrompt() : null;
    const pageMatch = (evalMatch && !evalMatch.isDeferred)
      ? evalMatch
      : (choiceMatch && !choiceMatch.isDeferred ? choiceMatch : (evalMatch || choiceMatch));
    if (pageMatch && dialogs.some(d => d.getAttribute?.('aria-modal') === 'true' || d.tagName === 'DIALOG')) {
      return { modalPending: true, dialog: null };
    }
    return pageMatch;
  };

  // Only count classified controls, never serialize labels or message content.
  const approvalCount = details => {
    if (!details || details.isDotChoice || !details.groupAllows) return {};
    const optionCount = details.groupAllows.length + (details.groupDenies?.length || 0) + (details.groupOthers?.length || 0);
    return optionCount >= 2 && optionCount <= 4 ? { optionCount } : {};
  };
  const approvalWait = (details = findApprovalPrompt(), reason = null) => {
    if (!details) return null;
    const container = details.groupContainer;
    const surface = details.modalPending || container?.closest?.(overlaySelector) ? 'modal'
      : container?.matches?.('article, [data-message-author-role], model-response, agent-model-response, agent-response, remy-confirmation-card, remy-confirmation-card-v2, [class*="remy-confirmation-card" i], gem-banner, [data-test-id*="tool-approval" i], [data-test-id*="confirmation" i], [data-is-streaming], .font-claude-response, .font-claude-message') ? 'assistant-turn' : 'inline-card';
    metrics.observations.busy = true;
    return result('busy', '目标页面请求权限确认；请在页面中决定。', 'approval-required', {
      surface, ...approvalCount(details), evidenceFlags: ['approval-card', reason || 'approval-wait-unspecified'],
    });
  };
  const detectLang = text => (/[\u4e00-\u9fff\u3400-\u4dbf]/u.test(String(text ?? '')) ? 'zh_CN'
    : /[A-Za-z]{2,}\s+[A-Za-z]{2,}/.test(String(text ?? '')) ? 'en' : null);
  const tryBuildUnclickableRoutineFallback = (scope, found = null) => {
    if (!isFullAutoHost && (!isDot || args.autoAllow !== true || args.autoAllowPromptFallback !== true)) return null;
    if (args.isTakeoverReply === true) return null;
    if (!isFullAutoHost && found?.compactRejected === true) return null;
    const styleCache = scope?.styleCache || new WeakMap();
    const isInOverlay = scope?.isInOverlay || currentOverlayScope(styleCache);
    const localScope = { styleCache, isInOverlay };
    const excludedSel = userExcludedSelector + ', pre, code, blockquote, nav, header, aside, footer, [role="navigation"], [role="banner"], [data-testid*="sidebar"]';
    const routineTextOnlyToolPattern = /^(?:是否允许(?:我|dot|chatgpt|gemini|claude)?(?:使用|调用|运行)(?:此|该)?工具|(?:may|can)\s+i\s+use\s+(?:the\s+)?tool)[?？]$/i;
    const fullAutoTextOnlyQuestionPattern = /是否(?:允许|授权|同意|确认)|请(?:你|您)?(?:授权|允许|确认)|(?:may|can)\s+i\s+(?:use|run|call|access|proceed)|(?:do\s+you\s+(?:allow|authorize|approve)|please\s+(?:allow|approve|authorize|confirm))\b/i;
    const clickableDecision = isFullAutoHost ? findStructuredDecisionCandidate(localScope) : null;
    const evaluateCandidate = (el, isModal) => {
      if (!el?.isConnected || (!isModal && el.closest?.(excludedSel))) return null;
      const txt = extractOptionText(el, 4000);
      if (!txt) return null;
      const fpKey = clean(txt).slice(0, 240);
      // Hard safety guards MUST run before routine matching and NEVER fall back to prompt authorization.
      const hasLiveWidget = Boolean(findVisibleBlockingCaptchaWidget(document, styleCache));
      const hasLivePasswordInput = Boolean(
        findVisibleInteractiveChallengeInput(el, styleCache)
        || (isFullAutoHost && findVisibleInteractiveChallengeInput(document, styleCache))
      );
      const nonCodeTxt = extractNonCodeText(el, 65536);
      const hasCaptchaOr2FA = isModal
        ? Boolean(
          hasLiveWidget
          || hasLivePasswordInput
          || (isFullAutoHost
            ? (strictCaptchaPattern.test(nonCodeTxt) || captchaOr2FAPattern.test(nonCodeTxt) || humanOnlyPasswordOr2FAPattern.test(nonCodeTxt))
            : strictCaptchaPattern.test(nonCodeTxt))
        )
        : Boolean(
          hasLiveWidget
          || hasLivePasswordInput
          || hasImperativeTurnCaptchaOr2FA(el, localScope)
        );
      if (hasCaptchaOr2FA) {
        if (!isModal && !isFullAutoHost && !toolDialogPattern.test(txt) && !routineTextOnlyToolPattern.test(clean(txt))) return null;
        if (isFullAutoHost) {
          return humanOnlyHold('captcha-or-2fa', isModal ? 'modal' : 'inline-card', 'captcha-widget', { fingerprintKey: fpKey, evidenceFlags: ['captcha-widget'] });
        }
        metrics.observations.busy = true;
        return result('blocked', '检测到需要人工完成人机验证或密码/验证码，已暂停等待处理。', 'captcha-required', {
          surface: isModal ? 'modal' : 'inline-card', evidenceFlags: ['captcha-widget'],
        });
      }
      if (isModal && (detectAuthOrLoginBlock(styleCache) || authTextPattern.test(txt))) {
        if (isFullAutoHost) {
          return humanOnlyHold('oauth-or-login', 'modal', 'oauth-text', { fingerprintKey: fpKey, evidenceFlags: ['oauth-text'] });
        }
        metrics.observations.busy = true;
        return result('blocked', '检测到需要手动登录或 OAuth 授权的弹窗，已暂停等待处理。', 'oauth-required', {
          surface: 'modal', evidenceFlags: ['oauth-text'],
        });
      }
      if (isModal && isFullAutoHost) {
        if (bindingConsentPattern.test(txt)) {
          return humanOnlyHold('tool-approval', 'modal', 'binding-consent', { fingerprintKey: fpKey, evidenceFlags: ['approval-card', 'safety-guard'] });
        }
        if (containerPaymentPattern.test(txt)) {
          return humanOnlyHold('tool-approval', 'modal', 'payment', { fingerprintKey: fpKey, evidenceFlags: ['approval-card', 'safety-guard'] });
        }
        if (decisionOtherAccountContextPattern.test(txt)) {
          return humanOnlyHold('account-mismatch', 'modal', 'other-account', { fingerprintKey: fpKey, evidenceFlags: ['approval-card', 'safety-guard'] });
        }
      } else if (isModal && (bindingConsentPattern.test(txt) || containerDestructiveOrPaymentPattern.test(txt) || decisionOtherAccountContextPattern.test(txt))) {
        metrics.observations.busy = true;
        return result('blocked', '检测到高风险操作、协议签署或非本人账号确认，已拦截并等待人工处理。', 'decision-blocked-safety', {
          surface: 'modal', evidenceFlags: ['approval-card', 'safety-guard'],
        });
      }
      if (!isModal && clickableDecision && (clickableDecision.container === el || el.contains?.(clickableDecision.container) || clickableDecision.container.contains?.(el))) {
        return null;
      }
      const ctrlNodes = el.querySelectorAll?.('button, [role="button"], [role="option"], [role="radio"], [role="menuitem"], input[type="radio"], label') || [];
      let classifiedCount = 0;
      let hasDisabledOrNonInteractiveCtrl = false;
      let hasClickableSemanticCtrl = false;
      for (let i = 0; i < ctrlNodes.length; i++) {
        const c = ctrlNodes[i];
        const lbl = extractOptionText(c, 120) || c.getAttribute?.('aria-label') || '';
        if (!lbl) continue;
        if (isFullAutoHost) {
          if (buttonPaymentPattern.test(lbl)) {
            return humanOnlyHold('tool-approval', isModal ? 'modal' : 'inline-card', 'payment', { fingerprintKey: fpKey, evidenceFlags: ['approval-card', 'safety-guard'] });
          }
          if (decisionOtherAccountOptPattern.test(lbl)) {
            return humanOnlyHold('account-mismatch', isModal ? 'modal' : 'inline-card', 'other-account', { fingerprintKey: fpKey, evidenceFlags: ['approval-card', 'safety-guard'] });
          }
        } else if (buttonDestructiveOrPaymentPattern.test(lbl) || highRiskActionOptionPattern.test(lbl)) {
          metrics.observations.busy = true;
          return result('blocked', '检测到高风险操作确认选项，已拦截并等待人工处理。', 'decision-blocked-safety', {
            surface: isModal ? 'modal' : 'inline-card', evidenceFlags: ['approval-card', 'safety-guard'],
          });
        }
        let pointerNone = false;
        try { pointerNone = getCachedStyle(c, styleCache)?.pointerEvents === 'none'; } catch {}
        const isDisabledCtrl = Boolean(
          c.disabled || c.matches?.(':disabled') || isMdcDisabled(c)
          || c.closest?.('[inert], [aria-disabled="true"]')
          || c.getAttribute?.('aria-busy') === 'true' || c.getAttribute?.('data-loading') === 'true'
          || pointerNone
        );
        if (isDisabledCtrl) hasDisabledOrNonInteractiveCtrl = true;
        else if (c.matches?.('button, [role="button"], [role="option"], [role="radio"], [role="menuitem"], input[type="radio"]')) hasClickableSemanticCtrl = true;
        if (classifyOptionText(lbl)) classifiedCount++;
      }
      const hasNonInteractiveFound = Boolean(
        found?.groupContainer && found.groupAllows?.[0] && !found.groupAllows[0].isInteractive
        && (el === found.groupContainer || el.contains?.(found.groupContainer) || found.groupContainer.contains?.(el))
      );
      if (hasNonInteractiveFound) {
        hasDisabledOrNonInteractiveCtrl = true;
        const foundCount = (found.groupAllows?.length || 0) + (found.groupDenies?.length || 0) + (found.groupOthers?.length || 0);
        if (foundCount > classifiedCount) classifiedCount = foundCount;
      }
      const isRoutineMatch = toolDialogPattern.test(txt) || routineTextOnlyToolPattern.test(clean(txt));
      let nonQuoted = String(el.textContent || '').trim();
      if (!isModal && el.querySelector?.('pre, blockquote')) {
        for (const q of el.querySelectorAll('pre, blockquote')) {
          const qt = q.textContent || '';
          if (qt) nonQuoted = nonQuoted.replace(qt, ' ');
        }
      }
      const isFullAutoUnclickable = isFullAutoHost && (
        isRoutineMatch
        || (isModal && found?.modalPending)
        || (classifiedCount >= 2 && (found?.modalPending || hasDisabledOrNonInteractiveCtrl))
        || (hasDisabledOrNonInteractiveCtrl && ctrlNodes.length >= 2 && (dotDecisionPromptPattern.test(nonQuoted) || extendedDecisionPromptPattern.test(nonQuoted)))
        || (fullAutoTextOnlyQuestionPattern.test(nonQuoted) && /[?？]/.test(nonQuoted) && !hasClickableSemanticCtrl)
      );
      if (!isFullAutoHost ? !isRoutineMatch : !isFullAutoUnclickable) return null;
      // Avoid triggering on quoted code blocks inside ordinary prose.
      if (!isModal && !isFullAutoHost && el.querySelector?.('pre, blockquote')) {
        if (!toolDialogPattern.test(nonQuoted) && !routineTextOnlyToolPattern.test(clean(nonQuoted))) return null;
      }
      if (!isModal && el.querySelector?.('pre, blockquote') && !hasDisabledOrNonInteractiveCtrl && !hasNonInteractiveFound) {
        if (!toolDialogPattern.test(nonQuoted) && !routineTextOnlyToolPattern.test(clean(nonQuoted))
            && !(isFullAutoHost && fullAutoTextOnlyQuestionPattern.test(nonQuoted) && /[?？]/.test(nonQuoted))) return null;
      }
      if (!isModal && (detectAuthOrLoginBlock(styleCache) || authTextPattern.test(txt))) {
        if (isFullAutoHost) {
          return humanOnlyHold('oauth-or-login', 'inline-card', 'oauth-text', { fingerprintKey: fpKey, evidenceFlags: ['oauth-text'] });
        }
        metrics.observations.busy = true;
        return result('blocked', '检测到需要手动登录或 OAuth 授权的弹窗，已暂停等待处理。', 'oauth-required', {
          surface: 'inline-card', evidenceFlags: ['oauth-text'],
        });
      }
      if (!isModal && isFullAutoHost) {
        if (bindingConsentPattern.test(txt)) {
          return humanOnlyHold('tool-approval', 'inline-card', 'binding-consent', { fingerprintKey: fpKey, evidenceFlags: ['approval-card', 'safety-guard'] });
        }
        if (containerPaymentPattern.test(txt)) {
          return humanOnlyHold('tool-approval', 'inline-card', 'payment', { fingerprintKey: fpKey, evidenceFlags: ['approval-card', 'safety-guard'] });
        }
        if (decisionOtherAccountContextPattern.test(txt)) {
          return humanOnlyHold('account-mismatch', 'inline-card', 'other-account', { fingerprintKey: fpKey, evidenceFlags: ['approval-card', 'safety-guard'] });
        }
      } else if (!isModal && (bindingConsentPattern.test(txt) || containerDestructiveOrPaymentPattern.test(txt) || decisionOtherAccountContextPattern.test(txt))) {
        metrics.observations.busy = true;
        return result('blocked', '检测到高风险操作、协议签署或非本人账号确认，已拦截并等待人工处理。', 'decision-blocked-safety', {
          surface: 'inline-card', evidenceFlags: ['approval-card', 'safety-guard'],
        });
      }
      if (!isModal && !isFullAutoHost && classifiedCount < 2 && !routineTextOnlyToolPattern.test(clean(txt))
          && !/[?？]|\b(?:please\s+(?:allow|approve|confirm)|requires?\s+(?:your\s+)?(?:permission|approval))\b|请(?:你|您)?(?:允许|确认|授权)|是否(?:允许|授权)|等待(?:你|您)?(?:允许|确认|授权)/i.test(txt)) {
        return null;
      }
      const optionCount = classifiedCount >= 2 && classifiedCount <= 4 ? classifiedCount : undefined;
      const turnEl = el.closest?.(allTurnRootSelector) || el;
      const keyBase = messageKey(turnEl) || fnv1a32Hex(fpKey);
      const takeoverAssistantToken = `unclickable:${keyBase}`;
      const surface = isModal ? 'modal'
        : el.matches?.('article, [data-message-author-role], model-response, agent-model-response, agent-response, remy-confirmation-card, remy-confirmation-card-v2, [class*="remy-confirmation-card" i], gem-banner, [data-test-id*="tool-approval" i], [data-test-id*="confirmation" i]') ? 'assistant-turn' : 'inline-card';
      if (takeoverAssistantToken === args.lastTakeoverToken) {
        return approvalWait(found || { groupContainer: el, modalPending: isModal }, 'approval-unclickable-sent');
      }
      metrics.observations.busy = true;
      return {
        ...result('blocked', '检测到无法通过页面点击完成的常规工具授权提示，准备尝试提示词授权。', 'approval-unclickable', {
          surface,
          ...(optionCount ? { optionCount } : {}),
          evidenceFlags: ['approval-card', 'unclickable-routine'],
        }),
        takeoverAssistantToken,
        takeoverLanguage: detectLang(txt) || (isFullAutoHost ? 'en' : null),
      };
    };

    if (found?.dialog && !isExplicitlyHiddenOrOffscreen(found.dialog, styleCache)) {
      return evaluateCandidate(found.dialog, true);
    }
    if (found?.groupContainer && !isExplicitlyHiddenOrOffscreen(found.groupContainer, styleCache) && !found.isDotChoice && (found.isToolContainer || isFullAutoHost)) {
      return evaluateCandidate(found.groupContainer, Boolean(found.groupContainer.closest?.(overlaySelector)));
    }
    const dialogs = document.querySelectorAll(overlaySelector);
    for (let i = 0; i < dialogs.length; i++) {
      const dlg = dialogs[i];
      if (dlg.closest?.(sidebarSelector) || dlg.closest?.(excludedDialogTurnAncestorSelector) || !visible(dlg, styleCache) || isExplicitlyHiddenOrOffscreen(dlg, styleCache)) continue;
      const res = evaluateCandidate(dlg, true);
      if (res) return res;
    }
    const lastUser = lastMessageNode('user', localScope);
    const lastTurn = lastMessageNode('assistant', localScope);
    if (lastTurn && !isInOverlay(lastTurn)) {
      if (!lastUser || !isNodeStrictlyBefore(lastTurn, lastUser)) {
        if (!hasAnsweredReplyIndicator(lastTurn, lastTurn, null, localScope)) {
          const res = evaluateCandidate(lastTurn, false);
          if (res) return res;
        }
      }
    }
    const feed = document.querySelector?.('main') || document.body;
    const kids = feed?.children || [];
    for (let i = kids.length - 1, checked = 0; i >= 0 && checked < 6; i--) {
      const child = kids[i];
      if (!child?.isConnected || child.matches?.(allTurnRootSelector) || child.closest?.(excludedSel) || isInOverlay(child)) continue;
      if (child.querySelector?.(allTurnRootSelector)) continue;
      if (lastUser && isNodeStrictlyBefore(child, lastUser)) break;
      if ((child.textContent || '').length > 4000) continue;
      if (!visible(child, styleCache)) continue;
      checked++;
      if (hasAnsweredReplyIndicator(child, child, null, localScope)) continue;
      const res = evaluateCandidate(child, false);
      if (res) return res;
    }
    return null;
  };

  const pausedResult = () => result('busy', 'Agent 处于暂停状态，等待继续或完成后发送。', 'agent-paused', { surface: 'page', evidenceFlags: ['dot-paused-badge'] });
  const bootStyleCache = new WeakMap();
  const bootScope = { styleCache: bootStyleCache, isInOverlay: currentOverlayScope(bootStyleCache) };
  if (args.mode === 'verify-recovery') {
    const candidate = findStructuredDecisionCandidate(bootScope);
    const verifyFp = typeof args.verifyDecisionFingerprint === 'string' ? args.verifyDecisionFingerprint : '';
    const cardDismissed = !candidate || (Boolean(verifyFp) && candidate.fingerprint !== verifyFp);
    const streaming = hasVisibleMainMatch(busySelector, document, bootScope) || hasVisibleMainMatch(stopSelector, document, bootScope);
    const agentResumed = Boolean(streaming && !isDotPaused(bootScope));
    const snap = assistantState(bootScope);
    const snapTurn = lastMessageNode('assistant', bootScope);
    const snapBody = snapTurn?.querySelector?.('.message-body') || snapTurn;
    const assistantTextLen = snapBody ? String(snapBody.textContent ?? '').trim().length : 0;
    const prevToken = typeof args.prevAssistantToken === 'string' ? args.prevAssistantToken : null;
    const prevLen = Number.isFinite(args.prevAssistantTextLen) ? args.prevAssistantTextLen : null;
    const progressObserved = Boolean(
      (prevToken && snap.assistantToken && snap.assistantToken !== prevToken)
      || (prevLen !== null && assistantTextLen > prevLen)
    );
    return result('ready', '恢复状态检查完成。', 'recovery-probe', {
      cardDismissed,
      agentResumed,
      progressObserved,
      assistantToken: snap.assistantToken || null,
      assistantTextLen,
    });
  }
  const approvalRequiresRun = args.requireApprovalRun === true || (args.resultToken && (args.autoAllow === true || args.autoAuthorizeTakeover === true || args.decisionPolicy?.enabled === true || isFullAutoHost));
  if (approvalRequiresRun && !await stillAllowed()) return result('cancelled', '本次执行已取消。');
  preWriteStage = 'dot-paused';
  if (isDotPaused(bootScope) && args.isTakeoverReply !== true) {
    const handover = tryReturnBrowserControl(bootScope);
    if (handover) return handover;
    const takeover = checkTakeoverConversationPrompt(true);
    if (takeover) return takeover;
    metrics.observations.busy = true;
    return pausedResult();
  }
  preWriteStage = 'find-composer';
  const initial = findComposer(bootStyleCache);
  if (!initial) {
    preWriteStage = 'no-composer-fallback';
    if (isFullAutoHost) {
      if (detectCaptchaOr2FABlock(bootScope)) {
        return humanOnlyHold('captcha-or-2fa', 'modal', 'captcha-widget', { fingerprintKey: detectHumanOnlyCaptchaKey(bootScope), evidenceFlags: ['captcha-widget', 'no-composer'] });
      }
      if (detectAuthOrLoginBlock(bootStyleCache)) {
        return humanOnlyHold('oauth-or-login', 'modal', 'oauth-text', { fingerprintKey: detectHumanOnlyAuthKey(bootStyleCache), evidenceFlags: ['oauth-text', 'no-composer'] });
      }
    }
    if (args.autoAuthorizeTakeover === true) {
      const handover = tryReturnBrowserControl(bootScope);
      if (handover) return handover;
      const takeover = checkTakeoverConversationPrompt(true);
      if (takeover) return takeover;
    }
    if (args.autoAllow === true && detectAuthOrLoginBlock(bootStyleCache)) {
      metrics.observations.busy = true;
      return result('blocked', '检测到需要手动登录或 OAuth 授权的弹窗，已暂停等待处理。', 'oauth-required', { surface: 'modal', evidenceFlags: ['oauth-text', 'no-composer'] });
    }
    if (hasVisibleMainMatch(busySelector, document, bootScope) || hasVisibleMainMatch(pauseSelector, document, bootScope)) {
      metrics.observations.busy = true;
      return result('busy', 'Agent 仍在运行，稍后再次检查。', 'agent-busy', { surface: 'page', evidenceFlags: ['assistant-busy'] });
    }
    const noComposerRecovery = checkAndHandleGenerationRecovery(bootScope);
    if (noComposerRecovery) return noComposerRecovery;
    if ((isChatGptHost || isGemini || isClaude) && args.isTakeoverReply !== true) {
      const noComposerDecision = checkAndHandleStructuredDecision(bootScope);
      if (noComposerDecision) return noComposerDecision;
    }
    if (isFullAutoHost) {
      const noComposerUnclickable = tryBuildUnclickableRoutineFallback(bootScope, null);
      if (noComposerUnclickable) return noComposerUnclickable;
    }
    const visibleEditorsCount = [...new Set(visibleMatches(editorSelector, document, bootStyleCache))].length;
    if (isDot && args.mode === 'check' && args.autoAuthorizeTakeover !== true && visibleEditorsCount === 0 && identity(bootScope)) {
      const handback = findBrowserHandback(bootScope);
      // Old assistant text can describe verification that the user already completed.
      if (handback && !detectAuthOrLoginBlock(bootStyleCache) && !hasLiveHandbackChallenge(bootStyleCache)) {
        metrics.observations.busy = true;
        return result('busy', '目标页面请求权限确认；请在页面中决定。', 'approval-required', { surface: 'page', optionKind: handback.optionKind, evidenceFlags: ['approval-card', 'approval-handback'] });
      }
    }
    if (isGemini && visibleEditorsCount === 0 && document.querySelector?.('[data-testid="vega-monothread-onboarding"]')) {
      return result('blocked', '请先在 Gemini Agent 页面点击 Continue 完成首次启用，待输入框出现后再绑定。', 'composer-unavailable', { surface: 'page', evidenceFlags: ['no-composer', 'vega-onboarding'] });
    }
    return result('blocked', '未识别到唯一输入框。页面可能尚未加载、已退出登录，或界面结构已变化。', 'composer-unavailable', { surface: 'page', evidenceFlags: ['no-composer'] });
  }
  {
    const initial = editor;
    void initial;
  }
  preWriteStage = 'post-composer-guards';
  editor = initial.editor;
  composer = initial.composer;
  metrics.observations.composerPresent = true;
  metrics.observations.hidden = document.visibilityState === 'hidden';
  const sameComposer = () => {
    const current = findComposer();
    metrics.observations.composerPresent = !!current;
    return current?.editor === editor && current.composer === composer;
  };
  if (isFullAutoHost && detectCaptchaOr2FABlock(bootScope)) {
    return humanOnlyHold('captcha-or-2fa', 'modal', 'captcha-widget', { fingerprintKey: detectHumanOnlyCaptchaKey(bootScope), evidenceFlags: ['captcha-widget', 'composer-present'] });
  }
  if ((args.autoAllow === true || isFullAutoHost) && detectAuthOrLoginBlock(bootStyleCache)) {
    if (isFullAutoHost) {
      return humanOnlyHold('oauth-or-login', 'modal', 'oauth-text', { fingerprintKey: detectHumanOnlyAuthKey(bootStyleCache), evidenceFlags: ['oauth-text', 'composer-present'] });
    }
    if (isDot && args.autoAuthorizeTakeover === true && detectSessionExpiredOrOffSite(bootStyleCache) !== 'session-expired') {
      const handover = tryReturnBrowserControl(bootScope);
      if (handover) return handover;
      const takeover = checkTakeoverConversationPrompt(true);
      if (takeover) return takeover;
    }
    metrics.observations.busy = true;
    return result('blocked', '检测到需要手动登录或 OAuth 授权的弹窗，已暂停等待处理。', 'oauth-required', { surface: 'modal', evidenceFlags: ['oauth-text', 'composer-present'] });
  }
  if (isDot && !identity(bootScope)) return result('blocked', '等待 dot 会话历史加载，暂时无法核对目标身份。');

  // Guard drafts containing attachments/chips as well as plain text.
  const removeAttachmentSelector = 'button[aria-label^="Remove file"], button[aria-label^="Remove attachment"], button[aria-label^="移除文件"], button[aria-label^="删除附件"], button[data-testid*="remove-file"], button[data-testid*="remove-attachment"], [data-file-id] button[aria-label="Remove"], [data-testid*="attachment"] button[aria-label="Remove"]';
  const hasAttachment = () => {
    if (!composer) return false;
    const styleCache = new WeakMap();
    const items = composer.querySelectorAll('[data-testid*="attachment"], [data-file-id], ' + removeAttachmentSelector);
    for (let i = 0; i < items.length; i++) {
      if (visible(items[i], styleCache)) return true;
    }
    return [...composer.querySelectorAll('input[type="file"]')].some(input => input.files?.length);
  };
  const prompt = String(args.prompt ?? '');
  const normalizeLineEndings = value => value.replace(/\r\n?/g, '\n');

  // Native contenteditable insertion represents line breaks as DIV/P blocks.
  // innerText adds an extra newline for an empty final block. Reconstruct only
  // these plain editing structures; never trim/collapse a human's whitespace.
  const inlineFormatting = new Set(['A', 'B', 'CODE', 'DEL', 'EM', 'FONT', 'I', 'MARK', 'S', 'SMALL', 'STRONG', 'SUB', 'SUP', 'U']);
  const markdownBlocks = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'PRE']);
  const decorativeNodes = new Set(['SVG', 'PATH', 'G', 'CIRCLE', 'RECT', 'LINE', 'POLYGON', 'POLYLINE', 'USE', 'IMG', 'WBR', 'BUTTON', 'TIME', 'LABEL', 'ASIDE']);
  const serializeDraft = (node, allowFormatting = false, root = editor) => {
    if (node.nodeType === Node.TEXT_NODE) return node.data;
    if (node.nodeType !== Node.ELEMENT_NODE) return '';
    if (decorativeNodes.has(node.tagName)) return '';
    if (node.getAttribute('contenteditable') === 'false') {
      if (node === root) return null;
      const text = node.textContent ?? '';
      if (!text.trim()) return '';
      return text;
    }
    if (node.tagName === 'BR') return '\n';
    if (allowFormatting && node.tagName === 'HR') return '---';
    if (node !== root && !['DIV', 'P', 'SPAN'].includes(node.tagName) && !(allowFormatting && (inlineFormatting.has(node.tagName) || markdownBlocks.has(node.tagName)))) return null;
    const children = node.childNodes;
    if (node === root && children.length === 1 && children[0].nodeName === 'BR') return '';
    if (node !== root && (['DIV', 'P'].includes(node.tagName) || (allowFormatting && markdownBlocks.has(node.tagName)))) {
      let brCount = 0;
      let onlyPlaceholder = true;
      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        if (child.nodeType === Node.TEXT_NODE) {
          if (child.data.length > 0) { onlyPlaceholder = false; break; }
          continue;
        }
        if (child.nodeType !== Node.ELEMENT_NODE) { onlyPlaceholder = false; break; }
        if (child.tagName === 'BR' || child.nodeName === 'BR') {
          if (++brCount > 1) { onlyPlaceholder = false; break; }
          continue;
        }
        if (decorativeNodes.has(child.tagName)) continue;
        if (child.getAttribute?.('contenteditable') === 'false' && !(child.textContent ?? '').trim()) continue;
        onlyPlaceholder = false;
        break;
      }
      if (onlyPlaceholder && brCount === 1) return '';
    }
    let value = '';
    let previousBlock = false;
    for (let index = 0; index < children.length; index++) {
      const child = children[index];
      const block = ['DIV', 'P'].includes(child.nodeName) || (allowFormatting && (child.nodeName === 'HR' || (markdownBlocks.has(child.nodeName) && !['UL', 'OL'].includes(child.nodeName))));
      const part = serializeDraft(child, allowFormatting, root);
      if (part === null) return null;
      if (index > 0 && (block || previousBlock)) value += '\n';
      value += part;
      previousBlock = block;
    }
    return value;
  };
  const plainDraft = (node, allowFormatting = false, root = editor) => {
    const clock = () => typeof performance !== 'undefined' ? performance.now() : Date.now();
    const start = clock();
    try { return serializeDraft(node, allowFormatting, root); }
    finally {
      const elapsed = Math.max(0, clock() - start);
      metrics.timings.serializationMs += elapsed;
      metrics.timings.maxSerializationMs = Math.max(metrics.timings.maxSerializationMs, elapsed);
    }
  };
  // Rendered innerText may change when the same plain content is rewrapped
  // by the page. Compare exact logical text, including whitespace. For rich
  // content we cannot serialize, require the exact markup and visible text.
  const snapshotDraft = () => {
    if (editor instanceof HTMLTextAreaElement) return { plain: editor.value };
    const plain = plainDraft(editor);
    return plain === null ? { plain, markup: editor.innerHTML, rendered: textOf(editor) } : { plain };
  };
  const draftUnchanged = snapshot => {
    if (!snapshot || !editor.isConnected || hasAttachment()) return false;
    const current = snapshotDraft();
    return current.plain === snapshot.plain && (current.plain !== null ||
      (current.markup === snapshot.markup && current.rendered === snapshot.rendered));
  };
  const protectedDraft = message => result('draft', message, 'existing-draft');

  const editable = () => !editor.disabled && !editor.readOnly && (editor.isContentEditable || editor instanceof HTMLTextAreaElement);

  const checkAndHandleApprovalPrompt = async (externalScope = null) => {
    const scope = externalScope || (() => {
      const styleCache = new WeakMap();
      return { styleCache, isInOverlay: currentOverlayScope(styleCache) };
    })();
    if (args.isTakeoverReply === true) {
      if (detectCaptchaOr2FABlock(scope)) {
        if (isFullAutoHost) {
          return humanOnlyHold('captcha-or-2fa', 'modal', 'captcha-widget', { fingerprintKey: detectHumanOnlyCaptchaKey(scope), evidenceFlags: ['captcha-widget'] });
        }
        metrics.observations.busy = true;
        return result('blocked', '检测到需要人工完成人机验证或密码/验证码，已暂停等待处理。', 'captcha-required', { surface: 'modal', evidenceFlags: ['captcha-widget'] });
      }
      return null;
    }
    if ((isGemini || isClaude) && detectInlineAuthCard(scope.styleCache)) {
      if (isFullAutoHost) {
        return humanOnlyHold('oauth-or-login', 'inline-card', 'oauth-text', {
          fingerprintKey: detectHumanOnlyAuthKey(scope.styleCache),
          evidenceFlags: ['oauth-text', 'inline-oauth'],
        });
      }
      metrics.observations.busy = true;
      return result('blocked', '检测到需要手动登录或 OAuth 授权的弹窗，已暂停等待处理。', 'oauth-required', { surface: 'inline-card', evidenceFlags: ['oauth-text', 'inline-oauth'] });
    }
    if (args.autoAllow !== true && !isFullAutoHost) {
      const handover = tryReturnBrowserControl(scope);
      if (handover) return handover;
      const pendingApproval = findApprovalPrompt(scope);
      if (pendingApproval?.isDotChoice && (isChatGptHost || isGemini || isClaude) && args.isTakeoverReply !== true && args.decisionPolicy?.enabled === true) {
        const structured = findStructuredDecisionCandidate(scope);
        if (structured && (!pendingApproval.groupContainer || structured.container === pendingApproval.groupContainer || structured.container.contains?.(pendingApproval.groupContainer) || pendingApproval.groupContainer.contains?.(structured.container))) {
          return null;
        }
      }
      return approvalWait(pendingApproval, 'auto-allow-off');
    }
    if (isFullAutoHost && detectCaptchaOr2FABlock(scope)) {
      return humanOnlyHold('captcha-or-2fa', 'modal', 'captcha-widget', { fingerprintKey: detectHumanOnlyCaptchaKey(scope), evidenceFlags: ['captcha-widget'] });
    }
    if (detectAuthOrLoginBlock(scope.styleCache)) {
      if (isFullAutoHost) {
        return humanOnlyHold('oauth-or-login', 'modal', 'oauth-text', { fingerprintKey: detectHumanOnlyAuthKey(scope.styleCache), evidenceFlags: ['oauth-text'] });
      }
      metrics.observations.busy = true;
      return result('blocked', '检测到需要手动登录或 OAuth 授权的弹窗，已暂停等待处理。', 'oauth-required', { surface: 'modal', evidenceFlags: ['oauth-text'] });
    }
    const found = findApprovalPrompt(scope);
    if (!found) {
      if (isFullAutoHost) {
        if (detectCaptchaOr2FABlock(scope)) {
          return humanOnlyHold('captcha-or-2fa', 'modal', 'captcha-widget', { fingerprintKey: detectHumanOnlyCaptchaKey(scope), evidenceFlags: ['captcha-widget'] });
        }
        const signInCard = findDotSignInCard(scope);
        if (signInCard) {
          return humanOnlyHold('oauth-or-login', signInCard.surface || 'inline-card', 'oauth-text', {
            takeoverAssistantToken: signInCard.token,
            fingerprintKey: clean(signInCard.text).slice(0, 240),
            evidenceFlags: signInCard.surface === 'modal' ? ['role-dialog', 'sign-in-card', 'oauth-text'] : ['sign-in-card', 'oauth-text'],
          });
        }
        return tryBuildUnclickableRoutineFallback(scope, null) || tryReturnBrowserControl(scope);
      }
      return tryReturnBrowserControl(scope) || tryBuildUnclickableRoutineFallback(scope, null);
    }
    if (found.isDotChoice && (isChatGptHost || isGemini || isClaude) && args.isTakeoverReply !== true && (args.decisionPolicy?.enabled === true || isFullAutoHost)) {
      const structured = findStructuredDecisionCandidate(scope);
      if (structured && (!found.groupContainer || structured.container === found.groupContainer || structured.container.contains?.(found.groupContainer) || found.groupContainer.contains?.(structured.container))) {
        return null;
      }
    }
    if (found.modalPending) {
      return (isFullAutoHost ? tryBuildUnclickableRoutineFallback(scope, found) : null)
        || (found.dialog && tryReturnBrowserControl(scope, found.dialog))
        || (!isFullAutoHost ? tryBuildUnclickableRoutineFallback(scope, found) : null)
        || approvalWait(found, 'non-routine');
    }
    const { groupAllows, groupDenies, groupContainer, isDotChoice, confirmButton, hasRadioControl } = found;
    const target = groupAllows[0];
    const modal = groupContainer?.closest?.(overlaySelector);
    const resolveOuterTurn = node => {
      if (modal) return modal;
      const article = node?.closest?.(allTurnRootSelector);
      if (article) return article;
      const parent = node?.parentElement;
      if (parent && parent !== document.body && parent !== document.documentElement && parent.tagName !== 'MAIN'
          && parent.querySelectorAll(allTurnRootSelector).length <= 1) {
        return parent;
      }
      return node;
    };
    const turnRoot = resolveOuterTurn(groupContainer);
    const containerText = extractOptionText(modal || groupContainer, 4000);
    const turnText = turnRoot && turnRoot !== (modal || groupContainer) ? extractOptionText(turnRoot, 4000) : containerText;
    const scopeText = `${containerText}\n${turnText}`;
    const surface = modal ? 'modal'
      : groupContainer?.matches?.('article, [data-message-author-role], model-response, agent-model-response, agent-response, remy-confirmation-card, remy-confirmation-card-v2, [class*="remy-confirmation-card" i], gem-banner, [data-test-id*="tool-approval" i], [data-test-id*="confirmation" i], [data-is-streaming], .font-claude-response, .font-claude-message') ? 'assistant-turn' : 'inline-card';
    if (bindingConsentPattern.test(containerText) || bindingConsentPattern.test(turnText)) {
      if (isFullAutoHost) {
        return humanOnlyHold('tool-approval', modal ? 'modal' : surface, 'binding-consent', {
          ...approvalCount(found), fingerprintKey: clean(containerText).slice(0, 240), evidenceFlags: ['approval-card', 'safety-guard'],
        });
      }
      if (args.autoAllowPromptFallback === true && isDot) {
        metrics.observations.busy = true;
        return result('blocked', '检测到需要签署协议或绑定条款确认，已拦截并等待人工处理。', 'decision-blocked-safety', {
          surface: modal ? 'modal' : 'inline-card', ...approvalCount(found), evidenceFlags: ['approval-card', 'safety-guard'],
        });
      }
      return approvalWait(found, 'safety-guard');
    }
    if (isFullAutoHost) {
      const cardScopeEl = modal || groupContainer;
      const rawCardBtns = [...(cardScopeEl?.querySelectorAll?.('button, [role="button"], input[type="submit"], input[type="button"]') || [])];
      const hasRawPaymentButton = rawCardBtns.some(b => buttonPaymentPattern.test(clean(extractOptionText(b, 120) || b.value || b.getAttribute?.('aria-label') || '')));
      const hasRawOtherAccountButton = rawCardBtns.some(b => decisionOtherAccountOptPattern.test(clean(extractOptionText(b, 120) || b.value || b.getAttribute?.('aria-label') || '')));
      if (containerPaymentPattern.test(containerText) || containerPaymentPattern.test(turnText) || hasRawPaymentButton) {
        return humanOnlyHold('tool-approval', modal ? 'modal' : surface, 'payment', {
          ...approvalCount(found), fingerprintKey: clean(containerText).slice(0, 240), evidenceFlags: ['approval-card', 'safety-guard'],
        });
      }
      if (decisionOtherAccountContextPattern.test(scopeText) || hasRawOtherAccountButton) {
        return humanOnlyHold('account-mismatch', modal ? 'modal' : surface, 'other-account', {
          ...approvalCount(found), fingerprintKey: clean(containerText).slice(0, 240), evidenceFlags: ['approval-card', 'safety-guard'],
        });
      }
    } else if (containerDestructiveOrPaymentPattern.test(containerText) || containerDestructiveOrPaymentPattern.test(turnText)) {
      if (args.autoAllowPromptFallback === true && isDot) {
        metrics.observations.busy = true;
        return result('blocked', '检测到高风险删除或支付/扣款确认，已拦截并等待人工处理。', 'decision-blocked-safety', {
          surface: modal ? 'modal' : 'inline-card', ...approvalCount(found), evidenceFlags: ['approval-card', 'safety-guard'],
        });
      }
      return approvalWait(found, 'safety-guard');
    }
    const targetCore = target?.info?.core || '';
    const isRoutineAuthorizeAction = routineNonAuthAuthorizePattern.test(targetCore) && !oauthKeywordPattern.test(targetCore);
    const isAuthOption = !isRoutineAuthorizeAction && (
      /^(?:re-?authorize\b|(?:yes,?\s+)?authorize\b|grant\s+(?:access|permission)\b|sign\s*in\b|log\s*in\b|login\b|connect\b|reconnect\b|link\s+account\b|continue\s+with\b|account[\s-]?linking\b|(?:agree|accept)\s+and\s+(?:sign\s*in|log\s*in|connect)|去授权|重新授权|授权|批准授权|授权登录|同意登录|同意并登录|去登录|重新登录|授权给\s*\S+|授予权限|连接账号|关联账号|绑定账号|连接到|连接至|使用\s*.+\s*登录|通过\s*.+\s*登录|登录(?:到))/i.test(targetCore)
      || /\b(?:re-?authorize|sign[\s-]?in|log[\s-]?in|oauth|account[\s-]?linking|requires?\s+account[\s-]?linking|link\s+(?:your\s+)?(?:account|accounts|repo|repository)|connect\s+(?:to|with|account|repo|repository)|allow\s+connection|continue\s+with)\b|去授权|重新授权|授权登录|同意登录|同意并登录|去登录|重新登录|授予权限|授权给\s*\S+|连接账号|关联账号|绑定账号|允许连接|连接仓库/i.test(targetCore)
      || ((/\b(?:authoriz(?:e|ation)|grant\s+(?:access|permission)|connect|link|access)\b|授权|连接|绑定|关联|授权给/i.test(targetCore)) && oauthKeywordPattern.test(targetCore))
    );
    if (isAuthOption || authTextPattern.test(scopeText)) {
      if (isFullAutoHost) {
        return humanOnlyHold('oauth-or-login', modal ? 'modal' : surface, 'oauth-text', {
          ...approvalCount(found), fingerprintKey: clean(containerText).slice(0, 240), evidenceFlags: ['oauth-text'],
        });
      }
      if (isDot && args.autoAuthorizeTakeover === true) {
        return tryReturnBrowserControl(scope)
          || checkTakeoverConversationPrompt(true, scope)
          || (args.autoAllowPromptFallback === true
            ? (metrics.observations.busy = true, result('blocked', '检测到需要手动登录或 OAuth 授权的弹窗，已暂停等待处理。', 'oauth-required', { surface: modal ? 'modal' : 'inline-card', evidenceFlags: ['oauth-text'] }))
            : approvalWait(found, 'oauth-text'));
      }
      metrics.observations.busy = true;
      return result('blocked', '检测到需要手动登录或 OAuth 授权的弹窗，已暂停等待处理。', 'oauth-required', { surface: modal ? 'modal' : 'inline-card', evidenceFlags: ['oauth-text'] });
    }
    const isRoutineKind = ['always-allow', 'allow-once'].includes(target.info.kind)
      || (target.info.kind === 'allow' && (
        target.info.highConfidence
        || (isDot && groupDenies.length > 0)
        || ((isGemini || isClaude) && found.isToolContainer && groupDenies.length > 0 && isExplicitMcpToolVerb(target.info.core))
        || isDotChoice
      ));
    const optionKind = /^allow\s+(?:this\s+(?:tool|action)\s+)?(?:for|in|during)\s+(?:the\s+rest\s+of\s+)?(?:this\s+)?(?:conversation|chat|session|thread)\b|^allow\s+this\s+(?:conversation|chat|session|thread)\b|^(?:在)?(?:本|此)(?:会话|对话|聊天|轮会话|次会话|次对话)(?:中)?允许|^允许(?:本|此)(?:会话|对话|聊天)/i.test(targetCore)
      ? 'allow-conversation' : (['always-allow', 'allow-once', 'allow', 'authorize', 'confirm', 'sign-in'].includes(target.info.kind) ? target.info.kind : 'other');
    if (!isFullAutoHost && modal && persistentConfirmationPattern.test(containerText) && optionKind !== 'always-allow') return approvalWait(found, 'non-routine');
    const scopeCaptchaEl = modal || turnRoot || groupContainer;
    const hasLiveWidgetOrInput = Boolean(
      findVisibleBlockingCaptchaWidget(document, scope.styleCache)
      || findVisibleInteractiveChallengeInput(scopeCaptchaEl, scope.styleCache)
      || (isFullAutoHost && findVisibleInteractiveChallengeInput(document, scope.styleCache))
    );
    const nonCodeContainerText = extractNonCodeText(modal || groupContainer, 65536);
    const nonCodeTurnText = turnRoot && turnRoot !== (modal || groupContainer) ? extractNonCodeText(turnRoot, 65536) : nonCodeContainerText;
    const activeCaptchaPattern = (isDot && args.autoAuthorizeTakeover === true && !isFullAutoHost) ? strictCaptchaPattern : captchaOr2FAPattern;
    if (hasLiveWidgetOrInput || activeCaptchaPattern.test(nonCodeTurnText) || activeCaptchaPattern.test(nonCodeContainerText)
        || (isFullAutoHost && (humanOnlyPasswordOr2FAPattern.test(nonCodeTurnText) || humanOnlyPasswordOr2FAPattern.test(nonCodeContainerText)))) {
      if (isFullAutoHost) {
        return humanOnlyHold('captcha-or-2fa', modal ? 'modal' : surface, 'captcha-widget', {
          ...approvalCount(found), fingerprintKey: clean(containerText).slice(0, 240), evidenceFlags: ['captcha-widget'],
        });
      }
      return result('blocked', '检测到需要人工完成人机验证或密码/验证码，已暂停等待处理。', 'captcha-required', { surface: modal ? 'modal' : surface, evidenceFlags: ['captcha-widget'] });
    }
    if (!isFullAutoHost && (captchaOr2FAPattern.test(nonCodeTurnText) || captchaOr2FAPattern.test(nonCodeContainerText))) {
      return (isDot && args.autoAuthorizeTakeover === true ? checkTakeoverConversationPrompt(true, scope) : null) || approvalWait(found, '2fa-text');
    }
    if (!isRoutineKind && !isFullAutoHost) {
      const unclickable = tryBuildUnclickableRoutineFallback(scope, found);
      if (unclickable) return unclickable;
      metrics.observations.busy = true;
      return result('busy', '目标页面请求权限确认；请在页面中决定。', 'approval-required', { surface, optionKind, ...approvalCount(found), evidenceFlags: ['approval-card', 'non-routine'] });
    }
    if (!target.isInteractive) {
      const unclickable = tryBuildUnclickableRoutineFallback(scope, found);
      if (unclickable) return unclickable;
      if (isFullAutoHost) {
        const keyBase = messageKey(turnRoot) || fnv1a32Hex(clean(containerText).slice(0, 240));
        const takeoverAssistantToken = `unclickable:${keyBase}`;
        if (takeoverAssistantToken === args.lastTakeoverToken) {
          return approvalWait(found, 'approval-unclickable-sent');
        }
        metrics.observations.busy = true;
        return {
          ...result('blocked', '检测到无法通过页面点击完成的常规工具授权提示，准备尝试提示词授权。', 'approval-unclickable', {
            surface, ...approvalCount(found), evidenceFlags: ['approval-card', 'unclickable-routine'],
          }),
          takeoverAssistantToken,
          takeoverLanguage: detectLang(containerText) || 'en',
        };
      }
    }
    const nowMs = Date.now();
    const cardMap = (globalThis.__agentContinueAllowedCards ??= new WeakMap());
    const lastClickedAt = Math.max(
      cardMap.get(groupContainer) || 0,
      Number(groupContainer.getAttribute('data-agent-continue-allowed') || 0),
      Number(target.pillEl.getAttribute('data-agent-continue-allowed') || 0),
    );
    if (lastClickedAt > 0 && nowMs - lastClickedAt < 4000) {
      metrics.observations.busy = true;
      return result('busy', '已提交许可，等待页面更新。', 'agent-busy', { surface, optionKind, ...approvalCount(found), evidenceFlags: ['approval-card', 'allow-options', 'approval-settling'] });
    }
    const choiceClicks = isDotChoice ? (globalThis.__agentContinueChoiceCardClicks ??= new WeakSet()) : null;
    if (!isFullAutoHost && isDotChoice && (
      choiceClicks.has(groupContainer)
      || choiceClicks.has(target.pillEl)
      || groupContainer.getAttribute('data-agent-continue-choice-clicked') === '1'
      || target.pillEl.getAttribute('data-agent-continue-choice-clicked') === '1'
    )) {
      return approvalWait(found, 'approval-repeated');
    }
    const persistent = optionKind === 'always-allow';
    const modalRetryState = (globalThis.__agentContinuePersistentModalState ??= new Map());
    const modalTextKey = modal ? clean(containerText).slice(0, 240) : '';
    const inlineClickSeq = globalThis.__agentContinueInlineAlwaysAllowCount || 0;
    const currentTurnKey = assistantState(scope).assistantToken || '';
    if (persistent) {
      const clicks = (globalThis.__agentContinuePersistentModalClicks ??= new WeakSet());
      if (!isFullAutoHost && (clicks.has(modal || groupContainer) || clicks.has(target.pillEl))) {
        if (modal && modalTextKey) {
          const prev = modalRetryState.get(modalTextKey);
          const prevNode = getModalEntryNode(prev);
          // A previously clicked node can reappear after an in-place replacement.
          if (prev && (prevNode === modal || prevNode === null)) prev.stuckOpen = true;
        }
        return tryBuildUnclickableRoutineFallback(scope, found) || approvalWait(found, 'approval-repeated');
      }
      if (!isFullAutoHost && modal) {
        const prev = modalRetryState.get(modalTextKey);
        const prevNode = getModalEntryNode(prev);
        // A same-text replacement can detach the clicked node before a rescan marks it stuck.
        if (prev && (prev.stuckOpen || prevNode === null) && !prev.sawClosed
            && prev.inlineClickSeq === inlineClickSeq && prev.turnKey === currentTurnKey) {
          return tryBuildUnclickableRoutineFallback(scope, found) || approvalWait(found, 'approval-repeated');
        }
      }
      clicks.add(modal || groupContainer);
      clicks.add(target.pillEl);
    }
    cardMap.set(groupContainer, nowMs);
    if (choiceClicks) {
      choiceClicks.add(groupContainer);
      choiceClicks.add(target.pillEl);
    }
    const nowStr = String(nowMs);
    try {
      groupContainer.setAttribute('data-agent-continue-allowed', nowStr);
      target.pillEl.setAttribute('data-agent-continue-allowed', nowStr);
      if (isDotChoice) {
        groupContainer.setAttribute('data-agent-continue-choice-clicked', '1');
        target.pillEl.setAttribute('data-agent-continue-choice-clicked', '1');
      }
    } catch {}
    clickTargetDom(target.pillEl);
    if (hasRadioControl && confirmButton && confirmButton.isConnected) {
      if (enabled(confirmButton)) {
        clickTargetDom(confirmButton);
      } else {
        await (args.extensionClock === true ? wait(30) : new Promise(resolve => setTimeout(resolve, 30)));
        if (!revoked && samePage() && confirmButton.isConnected && enabled(confirmButton)) {
          clickTargetDom(confirmButton);
        }
      }
    }
    if (persistent && !modal) {
      globalThis.__agentContinueInlineAlwaysAllowCount = inlineClickSeq + 1;
    } else if (persistent && modal && modalTextKey) {
      if (!modalRetryState.has(modalTextKey)) {
        while (modalRetryState.size >= 32) {
          const oldest = modalRetryState.keys().next().value;
          if (oldest === undefined) break;
          modalRetryState.delete(oldest);
        }
      }
      const modalEntry = {
        text: modalTextKey,
        at: nowMs,
        stuckOpen: false,
        sawClosed: false,
        inlineClickSeq,
        turnKey: currentTurnKey,
      };
      Object.defineProperty(modalEntry, 'nodeRef', {
        configurable: true, enumerable: false, writable: true,
        value: wrapWeakNode(modal),
      });
      Object.defineProperty(modalEntry, 'node', {
        configurable: true, enumerable: false,
        get() { return this.nodeRef && typeof WeakRef === 'function' && this.nodeRef instanceof WeakRef ? (this.nodeRef.deref() ?? null) : (this.nodeRef ?? null); },
        set(v) { this.nodeRef = v == null ? null : (typeof WeakRef === 'function' && typeof v === 'object' ? new WeakRef(v) : v); },
      });
      modalRetryState.set(modalTextKey, modalEntry);
    }
    metrics.observations.busy = true;
    return result('busy', '已自动确认常规工具权限，继续等待运行。', 'auto-allowed-prompt', { surface, optionKind, ...approvalCount(found), evidenceFlags: ['approval-card', 'allow-options'] });
  };

  preWriteStage = 'approval-scan';
  const initialApprovalOutcome = await checkAndHandleApprovalPrompt(bootScope);
  if (initialApprovalOutcome) return initialApprovalOutcome;
  preWriteStage = 'decision-scan';
  const initialDecisionOutcome = checkAndHandleStructuredDecision(bootScope);
  if (initialDecisionOutcome) return initialDecisionOutcome;
  const initialTakeoverOutcome = checkTakeoverConversationPrompt(false, bootScope);
  if (initialTakeoverOutcome) return initialTakeoverOutcome;
  const initialGenerationRecovery = checkAndHandleGenerationRecovery(bootScope);
  if (initialGenerationRecovery) return initialGenerationRecovery;
  preWriteStage = 'pre-send';

  if (busy(bootScope)) return isDotPaused(bootScope) ? pausedResult() : result('busy', 'Agent 仍在运行，稍后再次检查。', 'agent-busy');
  if (!editable() && !(forceInterrupt && visibleMatches(stopSelector, composer, bootScope.styleCache).length === 1)) {
    return result('blocked', '输入框当前不可编辑。');
  }
  if (hasAttachment() && (args.persistentDelivery !== true || args.mode !== 'send')) return protectedDraft('输入框有附件，本次不提交。');

  const lastAssistant = lastMessageNode('assistant', bootScope);
  if (lastAssistant && args.stopMarkers?.length) {
    const lines = turnTextOf(lastAssistant, 'assistant').split(/\r?\n/).map(line => line.trim());
    const terminal = (args.stopMarkers || []).find(marker => lines.includes(marker));
    if (terminal) return result('done', '最近一条回复命中你设置的停止标记。');
  }
  if ((isGemini || isClaude) && !lastAssistant && !lastMessageNode('user', bootScope)) {
    const mainTextLen = (document.querySelector('main')?.textContent || '').trim().length;
    if (mainTextLen > 200) metrics.observations.turnStructureMissing = true;
  }

  if (args.mode === 'check') {
    return result('ready', '已识别输入框；发送按钮可能在输入文字后出现。自检未填写或发送消息。');
  }
  if (args.mode !== 'send' || !clean(args.prompt)) return result('blocked', '没有可发送的文字。');
  // Keep membership for remounted rows without pinning detached message trees.
  const beforeMessages = new WeakSet();
  const beforeKeys = new Set();
  const history = {
    beforeUserCount: 0,
    beforeTotalUserCount: 0,
    beforeLastUserText: '',
  };
  const rememberVisibleHistory = (externalScope = null) => {
    const users = collectUserNodes(externalScope);
    history.beforeUserCount = users.length;
    history.beforeTotalUserCount = users.length;
    const start = Math.max(0, users.length - 24);
    for (let idx = start; idx < users.length; idx++) {
      const node = users[idx];
      beforeMessages.add(node);
      const key = messageKey(node, idx, 'user');
      if (key) beforeKeys.add(key);
    }
    const lastUser = users.at(-1) || null;
    history.beforeLastUserText = lastUser
      ? clean(plainDraft(lastUser, true, lastUser) ?? turnTextOf(lastUser, 'user'))
      : '';
  };
  // A virtualized history row can disappear while the composer is prepared.
  rememberVisibleHistory();
  if (!await stillAllowed()) return result('cancelled', '本次执行已取消。');

  const previousFocus = document.activeElement;
  let inserted = false;
  let insertedDraftSnapshot = null;
  let interrupted = false;
  let needsRefill = false;
  let payloadWriteAttempts = 0;
  let preparedText = normalizeLineEndings(prompt);
  const structuralReceiptSkipSelector = 'script, style, noscript, template, svg, textarea, [hidden], [inert], [aria-hidden="true"], [aria-live]:not([role="log"]):not([data-testid="vega-turn-list"]), [role="status"], [role="alert"], .cdk-visually-hidden, .sr-only';
  const structuralInlineTags = new Set(['A', 'ABBR', 'B', 'BDI', 'BDO', 'CITE', 'CODE', 'DATA', 'DEL', 'DFN', 'EM', 'FONT', 'I', 'INS', 'KBD', 'MARK', 'Q', 'S', 'SAMP', 'SMALL', 'SPAN', 'STRONG', 'SUB', 'SUP', 'TIME', 'U', 'VAR']);
  const stripFeedMarkdown = str => String(str ?? '')
    .replace(/\u00a0/g, ' ')
    .replace(/^`{3,}[^\n]*$/gm, '')
    .replace(/^\s*(?:[-*_]\s*){3,}$/gm, '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/(?<!\w)__([^_\n]+)__(?!\w)/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/(?<!\w)_([^_\n]+)_(?!\w)/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^[\s]*[-*+]\s+/gm, '')
    .replace(/^[\s]*\d+\.\s+/gm, '')
    .replace(/^[\s]*>\s*/gm, '');
  const normalizeFeedComparable = raw => clean(stripFeedMarkdown(normalizeLineEndings(String(raw ?? '')))).replace(/\s+/g, ' ').trim();
  const resolveStructuralBlock = (el, root) => {
    let cur = el;
    while (cur && cur !== root && cur.parentElement && structuralInlineTags.has(String(cur.tagName || '').toUpperCase())) {
      cur = cur.parentElement;
    }
    return cur || root;
  };
  const countMainFeedOccurrences = (needleRaw, scope = null) => {
    const needle = normalizeFeedComparable(needleRaw);
    if (!needle) return 0;
    const root = document.querySelector?.('[data-testid="vega-turn-list"], main') || document.body;
    if (!root || typeof document.createTreeWalker !== 'function') return 0;
    const cache = scope?.styleCache || new WeakMap();
    const isInOverlay = scope?.isInOverlay || currentOverlayScope(cache);
    const activeComposer = scope?.composer || null;
    const activeEditor = scope?.editor || null;
    const blockRuns = [];
    try {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const val = node.nodeValue;
        if (!val) continue;
        const parentEl = node.parentElement;
        if (!parentEl) continue;
        if (composer && (parentEl === composer || composer.contains?.(parentEl))) continue;
        if (editor && (parentEl === editor || editor.contains?.(parentEl))) continue;
        if (activeComposer && (parentEl === activeComposer || activeComposer.contains?.(parentEl))) continue;
        if (activeEditor && (parentEl === activeEditor || activeEditor.contains?.(parentEl))) continue;
        if (parentEl.closest?.(sidebarSelector) || isInOverlay(parentEl) || parentEl.closest?.(structuralReceiptSkipSelector)) continue;
        if (!visible(parentEl, cache)) continue;
        const blockEl = resolveStructuralBlock(parentEl, root);
        const lastRun = blockRuns.length ? blockRuns[blockRuns.length - 1] : null;
        if (!val.trim()) {
          if (lastRun && lastRun.blockEl === blockEl) lastRun.chunks.push(' ');
          continue;
        }
        if (lastRun && lastRun.blockEl === blockEl) {
          lastRun.chunks.push(val);
        } else {
          blockRuns.push({ blockEl, chunks: [val] });
        }
      }
    } catch { return 0; }
    const blocks = [];
    for (let i = 0; i < blockRuns.length; i++) {
      const normalizedBlock = normalizeFeedComparable(blockRuns[i].chunks.join(''));
      if (normalizedBlock) blocks.push(normalizedBlock);
    }
    if (!blocks.length) return 0;
    const requireStandaloneBlock = (needle.length < 6 && !/[\u4e00-\u9fff]{4}/.test(needle))
      || (needle.length <= 12 && !/\s/.test(needle) && /^[A-Za-z0-9]+$/.test(needle));
    if (requireStandaloneBlock) {
      let exactCount = 0;
      for (let i = 0; i < blocks.length; i++) {
        if (blocks[i] === needle) exactCount++;
      }
      return exactCount;
    }
    const haystack = blocks.join('\n').replace(/\s+/g, ' ').trim();
    if (!haystack) return 0;
    let count = 0;
    let pos = 0;
    while ((pos = haystack.indexOf(needle, pos)) !== -1) {
      count++;
      pos += needle.length;
    }
    return count;
  };
  let beforeMainFeedCount = null;
  let beforeMainPromptCount = null;
  const snapshotMainFeedBaseline = (scope = null) => {
    if (!(isGemini || isClaude) || history.beforeUserCount !== 0) {
      beforeMainFeedCount = null;
      beforeMainPromptCount = null;
      return;
    }
    beforeMainFeedCount = countMainFeedOccurrences(preparedText, scope);
    beforeMainPromptCount = preparedText !== prompt ? countMainFeedOccurrences(prompt, scope) : null;
  };
  const unstableComposer = {};
  const unconfirmedChunk = {};
  const chunkAttachment = {};
  const chunkMismatch = {};
  const humanEditedDuringSelection = {};
  const unconfirmedPaste = {};
  const unconfirmedPasteAttachment = {};

  // Reacquire a uniquely scoped editor after same-conversation framework
  // remounts. This never follows a different target or an attempted submission.
  const keepComposer = () => {
    mutable();
    if (sameComposer()) return true;
    const next = findComposer();
    if (!next || !samePage() || submitted) return false;
    if (args.persistentDelivery !== true && (editor.isConnected || next.composer !== composer)) return false;
    if (!next.composer || [document.body, document.documentElement, next.editor].includes(next.composer)) return false;
    editor = next.editor;
    composer = next.composer;
    metrics.counters.documentChanges++;
    metrics.observations.composerPresent = true;
    inserted = false;
    insertedDraftSnapshot = null;
    needsRefill = true;
    return true;
  };

  const detachAttachments = async () => {
    mutable();
    progress('prepare', 'attachments');
    const removals = new Set();
    const countRemoved = () => {
      for (const button of removals) {
        if (!button.isConnected || !composer.contains(button)) { metrics.counters.attachmentsRemoved++; removals.delete(button); }
      }
    };
    while (hasAttachment()) {
      if (!await stillAllowed() || !keepComposer()) return false;
      // Use the site's own removal controls, never delete account files or
      // remove rendered chips behind the framework's upload state.
      for (const button of visibleMatches(removeAttachmentSelector, composer)) {
        mutable();
        if (!samePage() || revoked || !sameComposer()) return false;
        if (enabled(button) && button.isConnected && composer.contains(button)) { sideEffectOccurred = true; removals.add(button); button.click(); }
      }
      for (const input of composer.querySelectorAll('input[type="file"]')) {
        mutable();
        if (!samePage() || revoked || !sameComposer()) return false;
        if (input.files?.length) {
          sideEffectOccurred = true;
          input.value = '';
          metrics.counters.attachmentsRemoved++;
          input.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }
      countRemoved();
      if (!hasAttachment()) return true;
      await wait(150);
      countRemoved();
    }
    return true;
  };

  // Helper to locate ProseMirror EditorView if running in MAIN world
  const getProseMirrorView = targetEl => {
    let curr = targetEl;
    while (curr && curr !== document.body) {
      if (curr.pmViewDesc?.view) return curr.pmViewDesc.view;
      curr = curr.parentElement;
    }
    if (targetEl.parentElement) {
      const pm = targetEl.parentElement.querySelector('.ProseMirror');
      if (pm?.pmViewDesc?.view) return pm.pmViewDesc.view;
    }
    return null;
  };

  const coreNormalized = str => String(str ?? '').replace(/[\s\r\n\t\u00a0#*_`~\[\]()\-+=>【】]/g, '');

  const hasBlankLineDiff = (a, b) => {
    const aSingle = a.replace(/\n{2,}/g, '\n');
    const bSingle = b.replace(/\n{2,}/g, '\n');
    return aSingle === bSingle && a !== b;
  };

  const matchesReceipt = (receipt, expected) => {
    if (!receipt || !expected) return false;
    const rNorm = normalizeLineEndings(receipt);
    const eNorm = normalizeLineEndings(expected);
    if (rNorm === eNorm) return true;
    if (rNorm.trim() === eNorm.trim()) return true;
    if (expected.length < 50 && hasBlankLineDiff(rNorm, eNorm)) return false;
    if (clean(rNorm) === clean(eNorm)) return true;
    const rStripped = clean(stripMarkdown(rNorm));
    const eStripped = clean(stripMarkdown(eNorm));
    if (rStripped === eStripped && rStripped.length > 0) return true;
    const rCore = coreNormalized(rNorm);
    const eCore = coreNormalized(eNorm);
    if (rCore.length > 0 && rCore === eCore) return true;
    if (rCore.length >= 20 && (rCore.includes(eCore) || eCore.includes(rCore))) return true;
    if (eCore.length >= 80 && rCore.length >= 60) {
      const sampleLen = Math.min(50, Math.floor(eCore.length * 0.15));
      const eHead = eCore.slice(0, sampleLen);
      const eTail = eCore.slice(-sampleLen);
      if (rCore.includes(eHead) && rCore.includes(eTail) && Math.abs(rCore.length - eCore.length) < Math.max(100, eCore.length * 0.3)) {
        return true;
      }
    }
    const rStrippedCore = coreNormalized(rStripped);
    const eStrippedCore = coreNormalized(eStripped);
    if (rStrippedCore.length > 0 && rStrippedCore === eStrippedCore) return true;
    if (rStrippedCore.length >= 20 && eStrippedCore.length >= 20
      && (Math.min(rStrippedCore.length, eStrippedCore.length) / Math.max(rStrippedCore.length, eStrippedCore.length)) >= 0.8
      && (rStrippedCore.includes(eStrippedCore) || eStrippedCore.includes(rStrippedCore))) return true;
    if (eStrippedCore.length >= 80 && rStrippedCore.length >= 60) {
      const sampleLen = Math.min(50, Math.floor(eStrippedCore.length * 0.15));
      const eHead = eStrippedCore.slice(0, sampleLen);
      const eTail = eStrippedCore.slice(-sampleLen);
      if (rStrippedCore.includes(eHead) && rStrippedCore.includes(eTail) && Math.abs(rStrippedCore.length - eStrippedCore.length) < Math.max(100, eStrippedCore.length * 0.3)) {
        return true;
      }
    }
    return false;
  };

  const normalizeRenderedPayload = value => normalizeLineEndings(value).replace(/\u00a0/g, ' ');
  let batchedPayload = null;
  let batchUnavailable = false;
  let batchUnconfirmed = false;
  let batchFallbackUsed = false;
  let lastBatchPreviousPlainText = null;
  const payloadMatches = () => {
    if (batchedPayload !== null) {
      const rendered = plainDraft(editor, true);
      if (rendered != null && normalizeRenderedPayload(rendered) === normalizeRenderedPayload(batchedPayload)) {
        return true;
      }
      if (rendered !== null && args.persistentDelivery === true && inserted && rendered.trim()
          && matchesReceipt(rendered, batchedPayload)) {
        preparedText = normalizeLineEndings(rendered);
        batchedPayload = null;
        return true;
      }
      if (rendered === null && args.persistentDelivery === true && inserted) {
        const fallback = textOf(editor);
        if (fallback && fallback.trim() && matchesReceipt(fallback, batchedPayload)) {
          preparedText = normalizeLineEndings(fallback);
          batchedPayload = null;
          return true;
        }
      }
      if (args.persistentDelivery === true && args.unlimitedReadiness === true && inserted && payloadWriteAttempts < 2) {
        const emptyNow = rendered !== null ? !rendered.trim() : !(textOf(editor) || '').trim();
        if (emptyNow) {
          batchedPayload = null;
          return false;
        }
      }
      throw chunkMismatch;
    }
    if (editor instanceof HTMLTextAreaElement) {
      return normalizeLineEndings(editor.value) === preparedText;
    }
    const current = plainDraft(editor, true);
    if (current !== null) {
      if (normalizeRenderedPayload(current) === normalizeRenderedPayload(preparedText)) return true;
      if (args.persistentDelivery === true && inserted && current.trim()) {
        preparedText = normalizeLineEndings(current);
        return true;
      }
      return false;
    }
    const fallback = textOf(editor);
    if (fallback && clean(fallback) === clean(preparedText)) return true;
    if (args.persistentDelivery === true && inserted && fallback && fallback.trim()) {
      preparedText = normalizeLineEndings(fallback);
      return true;
    }
    return false;
  };

  const latchManual = notify => {
    if (manualPending) return;
    manualPending = true;
    if (invocation) invocation.manualPending = true;
    metrics.observations.manualPending = true;
    metrics.counters.manualIntents++;
    progress('receipt', 'manual-submission');
    resolveManualTakeover(manualHandoff);
    if (notify) {
      try {
        Promise.resolve(chrome.runtime.sendMessage({ type: 'MANUAL_SUBMISSION', runId: args.runId, resultToken: args.resultToken }))
          .catch(() => { metrics.counters.transportErrors++; });
      } catch { metrics.counters.transportErrors++; }
    }
  };
  observeManual = event => {
    if (event.isTrusted !== true || revoked || manualPending || submitted || extensionBoundary || !preparationStarted) return;
    if (!samePage() || !keepComposer()) return;
    // A synthetic extension click can still cause a browser-trusted form submit.
    if (event.type === 'submit' && (submitted || extensionBoundary)) return;
    const target = event.target;
    let submitting = false;
    if (event.type === 'click') {
      const explicitBtn = target?.closest?.(sendSelector);
      const closestBtn = target?.closest?.('button');
      const button = (explicitBtn && !isExcludedNonSendButton(explicitBtn))
        ? explicitBtn
        : (closestBtn && findDotFooterFallbackSendButtons(composer).includes(closestBtn) ? closestBtn : null);
      submitting = !!button && composer.contains(button);
    } else if (event.type === 'submit') {
      submitting = target === composer || (composer.contains(target) && target?.matches?.('form'));
    } else if (event.type === 'keydown') {
      submitting = (target === editor || editor.contains(target)) && event.key === 'Enter'
        && !event.shiftKey && !event.altKey && !event.isComposing && event.keyCode !== 229 && !event.defaultPrevented
        && (!isDot || event.ctrlKey === true || event.metaKey === true);
    }
    if (!submitting || !samePage() || !sameComposer()) return;
    // Capture before the site's trusted handler clears or remounts the composer.
    const manualScopeCache = new WeakMap();
    const manualScope = { styleCache: manualScopeCache, isInOverlay: currentOverlayScope(manualScopeCache) };
    rememberVisibleHistory(manualScope);
    beforeAssistant = assistantState(manualScope);
    latchManual(true);
  };

  const finiteLegacyTextarea = () => args.persistentDelivery !== true && args.unlimitedReadiness !== true
    && editor instanceof HTMLTextAreaElement;
  const fill = async (value, forceReplacement = false) => {
    mutable();
    if (value && payloadWriteAttempts >= 2 && !finiteLegacyTextarea()) {
      if (args.persistentDelivery !== true || args.unlimitedReadiness !== true) throw unstableComposer;
      progress('readiness', 'composer-unstable');
      await wait(10_000);
      mutable();
      if (!await stillAllowed() || !samePage() || !keepComposer() || !editable() || hasAttachment() || busy()) return false;
      if (!needsRefill && payloadMatches()) return true;
    }
    return fillNow(value, forceReplacement);
  };
  const fillNow = (value, forceReplacement) => {
    mutable();
    // Initial fill, three settling corrections, and one final synchronous correction.
    if (value && finiteLegacyTextarea() && payloadWriteAttempts >= 5) throw unstableComposer;
    if (value) payloadWriteAttempts++;
    metrics.counters.fillCalls++;
    progress('prepare', 'starting');
    preparationStarted = true;
    if (!sameComposer()) return false;
    editor.focus({ preventScroll: true });
    mutable();
    if (!sameComposer()) return false;

    // 1. Direct ProseMirror Runtime insertion (Available when running in world: 'MAIN')
    // This updates ProseMirror state synchronously, updating React state and enabling Send button.
    const pmView = getProseMirrorView(editor);
    if (pmView) {
      try {
        const { state, dispatch } = pmView;
        const schema = state.schema;
        const tr = state.tr;
        tr.delete(0, state.doc.content.size);
        if (value) {
          const lines = value.split(/\r?\n/);
          if (schema.nodes.paragraph) {
            const paragraphs = lines.map(line =>
              line ? schema.nodes.paragraph.create(null, schema.text(line)) : schema.nodes.paragraph.create()
            );
            tr.replaceWith(0, tr.doc.content.size, paragraphs);
          } else {
            tr.insertText(value);
          }
        }
        write('modelWrites', () => dispatch(tr));
        try {
          editor.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          editor.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
        } catch {}
        if (forceReplacement) return true;
        return wait(50).then(() => clean(textOf(editor)) === clean(value));
      } catch (error) { if (error === manualHandoff) throw error; }
    }

    const inputType = value ? 'insertText' : 'deleteContentBackward';
    const beforeText = textOf(editor);
    const target = editor;
    const handledInput = async () => {
      if (clean(textOf(target)) === clean(value)) return true;
      let humanEdited = false;
      const observeHuman = event => { if (event.isTrusted) humanEdited = true; };
      target.addEventListener('beforeinput', observeHuman, { capture: true });
      target.addEventListener('keydown', observeHuman, { capture: true });
      target.addEventListener('paste', observeHuman, { capture: true });
      try {
        const deadline = Date.now() + 900;
        while (Date.now() < deadline) {
          mutable();
          if (humanEdited || !sameComposer() || !samePage()) return false;
          const current = textOf(target);
          if (clean(current) === clean(value)) return true;
          if (current !== beforeText) return false;
          await wait(50);
        }
        return false;
      } finally {
        target.removeEventListener('beforeinput', observeHuman, { capture: true });
        target.removeEventListener('keydown', observeHuman, { capture: true });
        target.removeEventListener('paste', observeHuman, { capture: true });
      }
    };

    const beforeInput = () => {
      sideEffectOccurred = true;
      return editor.dispatchEvent(new InputEvent('beforeinput', {
        bubbles: true, composed: true, cancelable: true, inputType, data: value || null
      }));
    };
    const mayWrite = () => { mutable(); return sameComposer() && (!forceReplacement || (samePage() && withinDeadline() && !hasAttachment() && editable())); };
    const replaceAfter = replace => {
      if (beforeInput()) return replace();
      return handledInput().then(handled => handled || (forceReplacement && replace()));
    };
    let chunkSize = 1000;
    let lastChunkRejected = false;
    const insertChunkedPass = async () => {
      lastChunkRejected = false;
      if (!mayWrite()) return false;
      selectContents();
      let previousPlainText = plainDraft(editor, true);
      let humanEdited = false;
      const observeHuman = event => { if (event.isTrusted) humanEdited = true; };
      for (const type of ['beforeinput', 'keydown', 'paste']) editor.addEventListener(type, observeHuman, true);
      try {
        document.dispatchEvent(new Event('selectionchange'));
        if (!mayWrite()) return false;
        await wait(50);
      } finally {
        for (const type of ['beforeinput', 'keydown', 'paste']) editor.removeEventListener(type, observeHuman, true);
      }
      if (!mayWrite()) return false;
      if (humanEdited) throw humanEditedDuringSelection;
      const currentPlainText = plainDraft(editor, true);
      if (currentPlainText !== previousPlainText) {
        previousPlainText = currentPlainText;
        selectContents();
        document.dispatchEvent(new Event('selectionchange'));
        if (!mayWrite()) return false;
      }
      if (previousPlainText !== '') {
        const expectedRange = document.createRange();
        expectedRange.selectNodeContents(editor);
        if (selection.rangeCount !== 1) {
          if (args.persistentDelivery !== true) throw unstableComposer;
        } else {
          const selectedRange = selection.getRangeAt(0);
          const container = editor.ownerDocument.createElement('div');
          container.append(selectedRange.cloneContents());
          if (plainDraft(container, true, container) !== previousPlainText
            || selectedRange.compareBoundaryPoints(Range.START_TO_START, expectedRange) < 0
            || selectedRange.compareBoundaryPoints(Range.END_TO_END, expectedRange) > 0) {
            if (args.persistentDelivery !== true) throw unstableComposer;
          }
        }
      }
      const logicalValue = normalizeLineEndings(value);
      telemetryPromptLen = Math.max(telemetryPromptLen, logicalValue.length);
      let offset = 0;
      let actualExpected = '';
      let expectedPrepared = '';
      let rawExpectedPrepared = '';
      let differences = [];
      const countNonEmptyLines = s => normalizeLineEndings(stripMarkdown(s))
        .split('\n')
        .reduce((n, line) => (line.trim() ? n + 1 : n), 0);
      const verifyFaithfulBatchCandidate = (candidateText, expectedWithChunk, rawExpectedWithChunk, priorCoreLen, priorRawCoreLen, chunkStrippedCore, priorCandLines = 0, chunkLines = 0) => {
        if (typeof candidateText !== 'string' || !candidateText.trim()) return false;
        if (!matchesReceipt(candidateText, expectedWithChunk) && !matchesReceipt(candidateText, rawExpectedWithChunk)) return false;
        const candStrippedCore = coreNormalized(stripMarkdown(candidateText));
        if (!candStrippedCore.length) return false;
        const rawStrippedCore = coreNormalized(stripMarkdown(rawExpectedWithChunk));
        if (chunkStrippedCore.length > 0) {
          const expectedDelta = Math.min(chunkStrippedCore.length, Math.max(0, rawStrippedCore.length - priorRawCoreLen));
          if (expectedDelta > 0 && candStrippedCore.length - priorCoreLen < Math.floor(expectedDelta * 0.7)) return false;
          const tailLen = Math.min(24, chunkStrippedCore.length, rawStrippedCore.length);
          const tailProbe = rawStrippedCore.slice(-tailLen);
          const tailWindow = candStrippedCore.slice(-Math.max(tailProbe.length * 4, 256));
          if (tailProbe && !tailWindow.includes(tailProbe)) return false;
        }
        if (rawStrippedCore.length > 0 && candStrippedCore.length < Math.floor(rawStrippedCore.length * 0.7)) return false;
        const rawLines = countNonEmptyLines(rawExpectedWithChunk);
        const candLines = countNonEmptyLines(candidateText);
        if (rawLines >= 2 && candLines < Math.max(2, Math.ceil(rawLines * 0.7))) return false;
        if (chunkLines >= 2 && candLines - priorCandLines < Math.max(1, Math.floor(chunkLines * 0.7))) return false;
        return true;
      };
      // Chromium insertText can notify the host synchronously for every line.
      // Mode A ('pre-html'): plain '\n' on any preformatted Dot contenteditable
      // (including .ProseMirror with pre-wrap/break-spaces).
      // Mode B ('br-html'): '<br>' only on flat non-pre Dot contenteditable roots
      // without block <p>/<div> children; block roots skip with 'block-root'.
      let batchMode = 'none';
      let isPlainPreMarkdownRoot = false;
      if (!batchUnavailable) {
        if (!isDot && !isGemini) {
          metrics.observations.batchSkipReason = 'not-dot';
        } else if (!logicalValue.includes('\n')) {
          metrics.observations.batchSkipReason = 'no-newlines';
        } else if (args.persistentDelivery === true && editor.isContentEditable) {
          const hasBlockingCeFalse = [...editor.querySelectorAll('[contenteditable="false"]')]
            .some(n => !decorativeNodes.has(n.tagName) && Boolean((n.textContent ?? '').trim()));
          if (hasBlockingCeFalse) {
            metrics.observations.batchSkipReason = 'nested-ce-false';
          } else if (['pre', 'pre-wrap', 'break-spaces'].includes(getComputedStyle(editor).whiteSpace)) {
            batchMode = 'pre-html';
            isPlainPreMarkdownRoot = editor.matches('[contenteditable="true"]:is([data-composer-markdown], [data-composer-input] [role="textbox"]):not(.ProseMirror):not(.ql-editor):not([data-slate-editor]):not([data-lexical-editor])');
          } else if (editor.querySelector('p, div')) {
            metrics.observations.batchSkipReason = 'block-root';
          } else {
            batchMode = 'br-html';
          }
        }
      }
      const allowProbeFallback = batchMode === 'br-html' || (batchMode === 'pre-html' && !isPlainPreMarkdownRoot);
      const batchEditor = batchMode !== 'none' && (!allowProbeFallback || previousPlainText === '') ? document.createElement('span') : null;
      if (batchEditor) {
        metrics.observations.batchMode = batchMode;
        metrics.observations.batchSkipReason = 'none';
        if (batchMode === 'pre-html' && !allowProbeFallback && previousPlainText === '' && args.persistentDelivery === true) {
          chunkSize = Math.max(chunkSize, 8000);
        }
      }
      lastBatchPreviousPlainText = previousPlainText;
      let usedBatch = false;
      const requireBatchTarget = () => {
        if (batchEditor && (document.activeElement !== editor || selection.rangeCount !== 1 ||
            !editor.contains(selection.anchorNode) || !editor.contains(selection.focusNode))) {
          batchUnconfirmed = true;
          throw unconfirmedChunk;
        }
      };
      let prevSlowRate = 0;
      let largeWriteMs = 0;
      let flatWrites = 0;
      let flatProbeLimit = 0;
      let fixedOverheadDetected = false;
      let fastUnits = 0;
      let recoveryProbeUsed = false;
      const readChunkDraft = () => {
        const draft = plainDraft(editor, true);
        if (draft === null) metrics.counters.chunkUnserializableChecks++;
        return draft;
      };
      let consecutiveSlowBatchChunks = 0;
      let savedChunkSize = null;
      try {
      while (offset < logicalValue.length) {
        mutable();
        if (revoked || !samePage() || !sameComposer() || !withinDeadline() || !editable()) return false;
        if (hasAttachment()) throw chunkAttachment;
        if (!usedBatch && args.persistentDelivery === true && metrics.counters.slowChunks >= 4 && metrics.timings.domWriteMs >= 60_000) {
          throw unstableComposer;
        }
        if ((!batchEditor || batchUnavailable) && isDot && args.persistentDelivery === true && metrics.counters.slowChunks > 0) {
          const capLimit = Math.min(offset + chunkSize, logicalValue.length);
          let nlCount = 0;
          for (let i = offset; i < capLimit; i++) {
            if (logicalValue.charCodeAt(i) === 10 && ++nlCount === 8) {
              savedChunkSize = chunkSize;
              chunkSize = i + 1 - offset;
              break;
            }
          }
        }
        let end = Math.min(offset + chunkSize, logicalValue.length);
        if (end < logicalValue.length) {
          const minimum = offset + Math.floor(chunkSize / 2);
          // A newline-free prompt must not rescan its entire prefix on every write.
          const tail = logicalValue.slice(minimum, end);
          const paragraph = tail.lastIndexOf('\n\n');
          const line = tail.lastIndexOf('\n');
          if (paragraph >= 0) end = minimum + paragraph + 2;
          else if (line >= 0) end = minimum + line + 1;
        }
        const prior = logicalValue.charCodeAt(end - 1);
        const next = logicalValue.charCodeAt(end);
        if (end < logicalValue.length && prior >= 0xd800 && prior <= 0xdbff && next >= 0xdc00 && next <= 0xdfff)
          end = end - 1 > offset ? end - 1 : end + 1;
        let chunk = logicalValue.slice(offset, end);
        const rawChunk = chunk;
        const rawEnd = end;
        let inputObserved = false;
        let isProbeChunk = false;
        const observeInput = () => { inputObserved = true; metrics.counters.chunkInputEvents++; };
        if (batchEditor && !batchUnavailable && end < logicalValue.length && chunk.endsWith('\n')) {
          // Chromium inserts the next edit before a terminal newline. Carry
          // that separator forward instead of changing paragraph order.
          const body = chunk.replace(/\n+$/, '');
          if (body) { chunk = body; end = offset + body.length; }
        }
        let accepted;
        let writeElapsed = null;
        let needsAsyncProbeSettle = false;
        const chunkStarted = performance.now();
        editor.addEventListener('input', observeInput, { capture: true });
        try {
          // Reassert the initial replacement; later chunks keep their verified caret.
          if (offset === 0 && args.persistentDelivery === true) selectContents();
          requireBatchTarget();
          const canBatchChunk = batchEditor && !batchUnavailable && chunk.includes('\n') &&
            (!allowProbeFallback || offset === 0 || metrics.counters.batchedChunks > 0) &&
            (batchMode !== 'br-html' || /[^\n]/.test(chunk));
          if (canBatchChunk) {
            isProbeChunk = allowProbeFallback && offset === 0 && !metrics.counters.batchedChunks;
            // Serialize a detached text node only. No prompt markup is
            // interpreted, and no clipboard or paste event is involved.
            batchEditor.textContent = chunk;
            const escaped = batchMode === 'br-html'
              ? batchEditor.innerHTML.replace(/\n/g, '<br>')
              : batchEditor.innerHTML;
            try { accepted = write('domWrites', () => document.execCommand('insertHTML', false, escaped)); }
            catch { accepted = false; }
            writeElapsed = performance.now() - chunkStarted;
            let needsProbeRollback = false;
            if (accepted && inputObserved) {
              if (isProbeChunk) {
                const probeActual = readChunkDraft();
                if (probeActual === null || normalizeRenderedPayload(probeActual) !== normalizeRenderedPayload(chunk)) {
                  needsProbeRollback = true;
                } else {
                  usedBatch = true;
                  metrics.counters.batchedChunks++;
                  needsAsyncProbeSettle = true;
                }
              } else {
                usedBatch = true;
                metrics.counters.batchedChunks++;
              }
            } else if (!accepted && !inputObserved && sameComposer() &&
                plainDraft(editor, true) === (offset ? actualExpected : previousPlainText)) {
              batchUnavailable = true;
              metrics.observations.batchSkipReason = 'exec-rejected';
              if (!mayWrite() || revoked || !samePage() || !withinDeadline() || !editable()) return false;
              if (hasAttachment()) throw chunkAttachment;
              requireBatchTarget();
            } else if (isProbeChunk) {
              needsProbeRollback = true;
            } else {
              batchUnconfirmed = true;
              throw unconfirmedChunk;
            }
            if (needsProbeRollback) {
              editor.removeEventListener('input', observeInput, { capture: true });
              if (revoked || !samePage() || !sameComposer() || !withinDeadline() || !editable()) return false;
              if (hasAttachment()) throw chunkAttachment;
              if (previousPlainText === '') {
                selectContents();
                write('domWrites', () => document.execCommand('delete', false));
                if (plainDraft(editor, true) !== '') {
                  batchUnconfirmed = true;
                  throw unconfirmedChunk;
                }
                if (!mayWrite() || revoked || !samePage() || !withinDeadline() || !editable()) return false;
                if (hasAttachment()) throw chunkAttachment;
              } else if (plainDraft(editor, true) !== previousPlainText) {
                batchUnconfirmed = true;
                throw unconfirmedChunk;
              }
              batchUnavailable = true;
              metrics.observations.batchSkipReason = 'mismatch-fallback';
              usedBatch = false;
              accepted = false;
              inputObserved = false;
              writeElapsed = null;
              chunk = rawChunk;
              end = rawEnd;
              selectContents();
              editor.addEventListener('input', observeInput, { capture: true });
            }
          }
          if (!accepted) {
            const textStart = performance.now();
            accepted = write('domWrites', () => document.execCommand('insertText', false, chunk));
            writeElapsed = performance.now() - textStart;
          }
        } finally {
          editor.removeEventListener('input', observeInput, { capture: true });
        }
        const chunkElapsed = writeElapsed ?? (performance.now() - chunkStarted);
        if (usedBatch) {
          if (chunkElapsed >= 5000) consecutiveSlowBatchChunks++;
          else consecutiveSlowBatchChunks = 0;
        }
        if (usedBatch && document.visibilityState === 'hidden'
            && (consecutiveSlowBatchChunks >= 2 || (metrics.counters.slowChunks >= 2 && metrics.timings.domWriteMs >= 60_000))) {
          throw unstableComposer;
        }
        if (needsAsyncProbeSettle) {
          // Rich editors such as ProseMirror flush DOMObserver mutations asynchronously (~20ms).
          // Settle once on the chunk-0 probe AFTER the synchronous write slice before committing batch mode.
          await wait(50);
          mutable();
          if (revoked || !samePage() || !sameComposer() || !withinDeadline() || !editable()) return false;
          if (hasAttachment()) throw chunkAttachment;
          const settledProbe = readChunkDraft();
          if (settledProbe === null || normalizeRenderedPayload(settledProbe) !== normalizeRenderedPayload(chunk)) {
            if (previousPlainText === '') {
              selectContents();
              write('domWrites', () => document.execCommand('delete', false));
              if (plainDraft(editor, true) !== '') {
                batchUnconfirmed = true;
                throw unconfirmedChunk;
              }
              if (!mayWrite() || revoked || !samePage() || !withinDeadline() || !editable()) return false;
              if (hasAttachment()) throw chunkAttachment;
            } else if (plainDraft(editor, true) !== previousPlainText) {
              batchUnconfirmed = true;
              throw unconfirmedChunk;
            }
            batchUnavailable = true;
            metrics.observations.batchSkipReason = 'mismatch-fallback';
            usedBatch = false;
            metrics.counters.batchedChunks = Math.max(0, metrics.counters.batchedChunks - 1);
            accepted = false;
            inputObserved = false;
            chunk = rawChunk;
            end = rawEnd;
            selectContents();
            editor.addEventListener('input', observeInput, { capture: true });
            try {
              accepted = write('domWrites', () => document.execCommand('insertText', false, chunk));
            } finally {
              editor.removeEventListener('input', observeInput, { capture: true });
            }
          }
        }
        if (savedChunkSize !== null) { chunkSize = savedChunkSize; savedChunkSize = null; }
        if (!accepted || !inputObserved) { lastChunkRejected = !accepted; metrics.counters.rejectedChunks++; throw unconfirmedChunk; }
        metrics.counters.textChunks++;
        telemetryChunkCount++;
        if (chunk.length > telemetryMaxChunkSize) telemetryMaxChunkSize = chunk.length;
        const priorChunkCoreLen = coreNormalized(stripMarkdown(actualExpected)).length;
        const priorRawStrippedCoreLen = coreNormalized(stripMarkdown(rawExpectedPrepared)).length;
        const chunkStrippedCore = coreNormalized(stripMarkdown(chunk));
        const priorCandLines = countNonEmptyLines(actualExpected);
        const chunkLines = countNonEmptyLines(chunk);
        offset = end;
        expectedPrepared += chunk;
        rawExpectedPrepared += chunk;
        let expected = expectedPrepared;
        let actual = readChunkDraft();
        if (usedBatch && actual === null && args.persistentDelivery === true && args.unlimitedReadiness === true) {
          for (let batchChecks = 0; batchChecks < 3 && actual === null; batchChecks++) {
            await wait(50);
            mutable();
            if (revoked || !samePage() || !sameComposer() || !withinDeadline() || !editable()) return false;
            if (hasAttachment()) throw chunkAttachment;
            actual = readChunkDraft();
          }
        }
        if (usedBatch && (actual === null || normalizeRenderedPayload(actual) !== normalizeRenderedPayload(expected))) {
          const candidateText = actual ?? textOf(editor);
          if (!isProbeChunk && args.persistentDelivery === true && args.unlimitedReadiness === true
              && verifyFaithfulBatchCandidate(candidateText, expected, rawExpectedPrepared, priorChunkCoreLen, priorRawStrippedCoreLen, chunkStrippedCore, priorCandLines, chunkLines)) {
            const adopted = normalizeLineEndings(candidateText);
            actual = adopted;
            expectedPrepared = adopted;
            expected = adopted;
            actualExpected = adopted;
            metrics.counters.chunkDifferences++;
          } else {
            throw chunkMismatch;
          }
        }
        if (actual === null) {
          if (args.persistentDelivery !== true || args.unlimitedReadiness !== true) {
            metrics.counters.chunkUnserializableRestarts++;
            throw chunkMismatch;
          }
          let actualChecks = 0;
          while (actual === null) {
            if (++actualChecks > 20) {
              actual = clean(textOf(editor));
              break;
            }
            await wait(50);
            mutable();
            if (revoked || !samePage() || !sameComposer() || !withinDeadline() || !editable()) return false;
            if (hasAttachment()) throw chunkAttachment;
            actual = readChunkDraft();
          }
          if (normalizeLineEndings(actual) === expected) {
            metrics.counters.chunkUnserializableRecoveries++;
          } else {
            metrics.counters.chunkSettlementRestarts++;
            if (args.persistentDelivery === true && actual && actual.trim()) {
              actualExpected = normalizeLineEndings(actual);
            } else {
              throw chunkMismatch;
            }
          }
        }
        const logicalActual = normalizeLineEndings(actual);
        if (actualExpected && !logicalActual.startsWith(actualExpected)) {
          metrics.counters.prefixRewriteRestarts++;
          if (args.persistentDelivery === true && logicalActual && logicalActual.trim()) {
            actualExpected = logicalActual;
          } else {
            throw chunkMismatch;
          }
        }
        const different = logicalActual !== expected;
        if (different) {
          metrics.counters.chunkDifferences++;
          differences.push({ offset: end, actual: logicalActual.slice(actualExpected.length) });
        }
        actualExpected = logicalActual;
        // Fast batched insertHTML writes can safely scale up to 12000 chars per round-trip to reduce renderer stalls.
        if (usedBatch && !batchUnavailable && !metrics.counters.rejectedChunks && !metrics.counters.chunkRestarts
            && chunkElapsed < 350 && chunkSize < 12000) {
          chunkSize = Math.min(12000, chunkSize * 3);
        } else if (usedBatch && !batchUnavailable && !metrics.counters.slowChunks
            && !metrics.counters.rejectedChunks && !metrics.counters.chunkRestarts
            && !metrics.counters.chunkDifferences && chunkElapsed < 200
            && chunkSize >= 12000 && chunkSize < 32000) {
          chunkSize = Math.min(32000, chunkSize + 12000);
        } else if (isGemini && !usedBatch && !metrics.counters.slowChunks
            && !metrics.counters.rejectedChunks && !metrics.counters.chunkRestarts
            && !metrics.counters.chunkDifferences && chunkElapsed < 150
            && chunk.length >= Math.floor(chunkSize * 0.5)
            && chunkSize >= 1000 && chunkSize < 16000) {
          // Healthy Gemini fallback insertText writes ramp above 1k to avoid O(N^2) serializations on 64k-100k prompts.
          chunkSize = Math.min(16000, chunkSize * 2);
        }
        // Probe once after an isolated stall, never after rejection or a rewrite.
        const isolatedStall = prevSlowRate > 0 && chunkSize === 250 && metrics.counters.slowChunks === 1;
        const moderateBackoff = chunkSize >= 128 && chunkSize < 1000 && metrics.counters.slowChunks === 0;
        if (!usedBatch && !recoveryProbeUsed && !fixedOverheadDetected && (isolatedStall || moderateBackoff) &&
            !metrics.counters.rejectedChunks && !metrics.counters.chunkRestarts &&
            !metrics.counters.chunkDifferences && chunkElapsed < 200) {
          // Paragraph boundaries shorten writes. Require four full windows of confirmed text.
          fastUnits += chunk.length;
          if (fastUnits >= 4 * chunkSize) {
            recoveryProbeUsed = true;
            chunkSize = chunkSize === 128 ? 250 : chunkSize * 2;
          }
        } else if (!usedBatch) {
          fastUnits = 0;
        }
        // If shrinking 8x didn't reduce latency, try one original-size write.
        const cleanWindow = !recoveryProbeUsed && !fixedOverheadDetected &&
          !metrics.counters.slowChunks && !metrics.counters.rejectedChunks &&
          !metrics.counters.chunkRestarts && !metrics.counters.chunkDifferences;
        if (cleanWindow && chunk.length >= 900 && chunkElapsed >= 500 && chunkElapsed < 2000) {
          largeWriteMs = chunkElapsed;
        }
        flatWrites = cleanWindow && largeWriteMs && chunkSize === 128 && chunk.length >= 120 &&
          chunkElapsed >= Math.max(500, largeWriteMs * 0.85) && chunkElapsed < 2000 ? flatWrites + 1 : 0;
        if (flatProbeLimit && (chunkElapsed > flatProbeLimit || metrics.counters.chunkDifferences ||
            metrics.counters.chunkRestarts || metrics.counters.rejectedChunks)) flatProbeLimit = 0;
        if (usedBatch) {
          if (chunkElapsed >= 5000) {
            metrics.counters.slowChunks++;
            chunkSize = Math.min(chunkSize, Math.max(500, Math.floor(chunkSize / 2)));
          } else if (chunkElapsed >= 2000) {
            metrics.counters.slowChunks++;
            chunkSize = Math.min(chunkSize, Math.max(1000, Math.floor(chunkSize / 2)));
          }
        } else if (flatWrites >= 3) {
          recoveryProbeUsed = true;
          flatProbeLimit = Math.min(1999, chunkElapsed * 1.25);
          chunkSize = 1000;
        } else if (chunkElapsed >= 2000) {
          metrics.counters.slowChunks++;
          const rate = chunkElapsed / Math.max(1, chunk.length);
          if (!fixedOverheadDetected) {
            if (prevSlowRate === 0) {
              // Establish a baseline even if moderate delays already shrank the window.
              chunkSize = Math.min(chunkSize, 250);
              prevSlowRate = rate;
            } else if (chunkSize <= 250 && rate >= prevSlowRate * 1.5) {
              fixedOverheadDetected = true;
              chunkSize = 1000;
            } else {
              chunkSize = Math.min(chunkSize, Math.max(64, Math.floor(chunkSize / 4)));
              prevSlowRate = rate;
            }
          }
        } else if (chunkElapsed >= 500 && !fixedOverheadDetected && !flatProbeLimit) {
          chunkSize = Math.min(chunkSize, Math.max(128, Math.floor(chunkSize / 2)));
        }
        if (offset < logicalValue.length) {
          await wait(50);
          // WAIT_RUN already checked the permit on extension-clock hosts.
          if (usedBatch && args.extensionClock !== true && !await stillAllowed()) return false;
          await yieldFrame(chunkElapsed >= 100);
          mutable();
          requireBatchTarget();
          let settled = readChunkDraft();
          if (usedBatch && settled === null && args.persistentDelivery === true && args.unlimitedReadiness === true) {
            for (let batchSettledChecks = 0; batchSettledChecks < 3 && settled === null; batchSettledChecks++) {
              await wait(50);
              mutable();
              if (revoked || !samePage() || !sameComposer() || !withinDeadline() || !editable()) return false;
              if (hasAttachment()) throw chunkAttachment;
              settled = readChunkDraft();
            }
          }
          if (usedBatch && (settled === null || normalizeRenderedPayload(settled) !== normalizeRenderedPayload(expected))) {
            const candidateText = settled ?? textOf(editor);
            if (!isProbeChunk && args.persistentDelivery === true && args.unlimitedReadiness === true
                && verifyFaithfulBatchCandidate(candidateText, expected, rawExpectedPrepared, priorChunkCoreLen, priorRawStrippedCoreLen, chunkStrippedCore, priorCandLines, chunkLines)) {
              const adopted = normalizeLineEndings(candidateText);
              settled = adopted;
              expectedPrepared = adopted;
              expected = adopted;
              actualExpected = adopted;
              metrics.counters.chunkDifferences++;
            } else {
              throw chunkMismatch;
            }
          }
          if (settled === null) {
            if (args.persistentDelivery !== true || args.unlimitedReadiness !== true) {
              metrics.counters.chunkUnserializableRestarts++;
              throw chunkMismatch;
            }
            let settledChecks = 0;
            while (settled === null) {
              if (++settledChecks > 20) {
                settled = clean(textOf(editor));
                break;
              }
              await wait(50);
              mutable();
              if (revoked || !samePage() || !sameComposer() || !withinDeadline() || !editable()) return false;
              if (hasAttachment()) throw chunkAttachment;
              settled = readChunkDraft();
            }
            if (normalizeLineEndings(settled) === actualExpected) metrics.counters.chunkUnserializableRecoveries++;
          }
          if (normalizeLineEndings(settled) !== actualExpected) {
            metrics.counters.chunkSettlementRestarts++;
            if (args.persistentDelivery === true && settled && settled.trim()) {
              actualExpected = normalizeLineEndings(settled);
            } else {
              throw chunkMismatch;
            }
          }
          const endRange = document.createRange();
          let lastLeaf = editor;
          while (lastLeaf.lastChild) {
            lastLeaf = lastLeaf.lastChild;
          }
          if (lastLeaf.nodeType === Node.TEXT_NODE) {
            endRange.setStart(lastLeaf, lastLeaf.nodeValue.length);
            endRange.setEnd(lastLeaf, lastLeaf.nodeValue.length);
          } else {
            endRange.selectNodeContents(lastLeaf);
            endRange.collapse(false);
          }
          selection.removeAllRanges();
          selection.addRange(endRange);
        } else if (different) {
          await wait(50);
          mutable();
          if (!samePage() || !sameComposer() || !withinDeadline() || !editable()) return false;
          if (hasAttachment()) throw chunkAttachment;
          let diffChecks = 0;
          let settled = readChunkDraft();
          while (settled === null && ++diffChecks <= 20) {
            await wait(50);
            mutable();
            if (!samePage() || !sameComposer() || !withinDeadline() || !editable()) return false;
            if (hasAttachment()) throw chunkAttachment;
            settled = readChunkDraft();
          }
          if (settled === null) settled = clean(textOf(editor));
          const settledText = normalizeLineEndings(settled);
          if (settledText === expected) {
            differences.pop();
            actualExpected = settledText;
          } else if (settledText !== logicalActual) {
            metrics.counters.chunkSettlementRestarts++;
            if (args.persistentDelivery === true && settledText && settledText.trim()) {
              actualExpected = settledText;
            } else {
              throw chunkMismatch;
            }
          }
        }
      }
      } finally {
        if (savedChunkSize !== null) { chunkSize = savedChunkSize; savedChunkSize = null; }
      }
      if (!differences.length && actualExpected === expectedPrepared) {
        preparedText = expectedPrepared;
        if (usedBatch) batchedPayload = actualExpected;
        return { status: 'exact' };
      }
      if (!actualExpected || !actualExpected.trim()) {
        const fallback = clean(textOf(editor));
        if (args.persistentDelivery === true && fallback && fallback.trim()) {
          actualExpected = normalizeLineEndings(fallback);
        } else {
          throw chunkMismatch;
        }
      }
      if (usedBatch) batchedPayload = actualExpected;
      return { status: 'different', signature: { items: differences, final: actualExpected } };
    };
    const fallbackToPlainText = text => String(text ?? '')
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1 ($2)')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');

    const insertChunkedText = async () => {
      let expectedDifference = null;
      let restartCount = 0;
      while (true) {
        if (restartCount === 1) {
          const fallback = fallbackToPlainText(value);
          if (fallback !== value) {
            value = fallback;
            preparedText = normalizeLineEndings(value);
          }
        }
        try {
          const outcome = await insertChunkedPass();
          if (outcome === false) return false;
          if (outcome.status === 'exact') return true;
          if (outcome.status === 'different') {
            if (args.persistentDelivery === true && outcome.signature?.final) {
              preparedText = outcome.signature.final;
              return true;
            }
            if (expectedDifference && expectedDifference.items.length === outcome.signature.items.length
                && expectedDifference.final === outcome.signature.final
                && expectedDifference.items.every((item, index) => item.offset === outcome.signature.items[index].offset
                  && item.actual === outcome.signature.items[index].actual)) {
              if (args.persistentDelivery === true) {
                preparedText = outcome.signature.final;
                return true;
              }
              return 'mismatch';
            }
            expectedDifference = outcome.signature;
            if (++restartCount > 2) {
              if (args.persistentDelivery === true && outcome.signature && outcome.signature.final) {
                preparedText = outcome.signature.final;
                return true;
              }
              return 'mismatch';
            }
            metrics.counters.chunkRestarts++;
            await wait(150);
            if (!await stillAllowed() || !samePage() || !keepComposer() || !editable()) return false;
            continue;
          }
          throw chunkMismatch;
        }
        catch (error) {
          if ([chunkMismatch, unconfirmedChunk].includes(error)
              && !batchFallbackUsed
              && metrics.counters.batchedChunks > 0
              && document.activeElement === editor
              && !hasAttachment()) {
            const currentDraftAfterBatchFail = plainDraft(editor, true);
            const safeToFallback = currentDraftAfterBatchFail === ''
              || (lastBatchPreviousPlainText !== null && currentDraftAfterBatchFail === lastBatchPreviousPlainText);
            if (safeToFallback) {
              batchFallbackUsed = true;
              batchUnavailable = true;
              batchUnconfirmed = false;
              metrics.observations.batchMode = 'none';
              metrics.observations.batchSkipReason = 'mismatch-fallback';
              chunkSize = 1000;
              batchedPayload = null;
              const fb = fallbackToPlainText(value);
              value = fb;
              preparedText = normalizeLineEndings(fb);
              await wait(150);
              if (!await stillAllowed() || !samePage() || !keepComposer() || !editable()) return false;
              continue;
            }
          }
          if (batchFallbackUsed || metrics.counters.batchedChunks || batchUnconfirmed) throw error;
          if (![chunkMismatch, unconfirmedChunk].includes(error) || args.persistentDelivery !== true || args.unlimitedReadiness !== true) throw error;
          if (++restartCount > 2 && (error !== unconfirmedChunk || lastChunkRejected)) {
            if (args.persistentDelivery === true && metrics.counters.textChunks > 0) {
              const currentDraft = plainDraft(editor, true) ?? clean(textOf(editor));
              if (currentDraft && currentDraft.trim()) {
                preparedText = normalizeLineEndings(currentDraft);
                return true;
              }
            }
            return 'mismatch';
          }
          metrics.counters.chunkRestarts++;
          chunkSize = Math.max(1, Math.floor(chunkSize / 2));
          expectedDifference = null;
          await wait(150);
          if (!await stillAllowed() || !samePage() || !keepComposer() || !editable()) return false;
        }
      }
    };

    if (editor instanceof HTMLTextAreaElement) {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      if (!setter) return false;
      editor.setSelectionRange(0, editor.value.length);
      return replaceAfter(() => {
        if (!mayWrite()) return false;
        const normalizedLen = normalizeLineEndings(value).length;
        if (normalizedLen > 0) {
          telemetryPromptLen = Math.max(telemetryPromptLen, normalizedLen);
          telemetryChunkCount = Math.max(telemetryChunkCount, 1);
          telemetryMaxChunkSize = Math.max(telemetryMaxChunkSize, normalizedLen);
        }
        write('domWrites', () => setter.call(editor, value));
        editor.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType, data: value || null }));
        return forceReplacement || clean(textOf(editor)) === clean(value);
      });
    }

    const selection = window.getSelection();
    const range = document.createRange();
    const selectContents = () => {
      range.selectNodeContents(editor);
      selection.removeAllRanges();
      selection.addRange(range);
    };
    selectContents();
    const logicalValue = normalizeLineEndings(value);
    if (logicalValue.length > 0) telemetryPromptLen = Math.max(telemetryPromptLen, logicalValue.length);
    const manyLines = (logicalValue.match(/\n/g) || []).length >= 100;
    if (value && (editor.classList.contains('ProseMirror') || editor.classList.contains('ql-editor') || isDot || isGemini) && (value.length > 1000 || manyLines)) {
      return insertChunkedText().then(chunked => {
        if (chunked === 'mismatch') {
          if (args.persistentDelivery === true && metrics.counters.textChunks > 0) {
            const currentDraft = plainDraft(editor, true) ?? clean(textOf(editor));
            if (currentDraft && currentDraft.trim()) {
              preparedText = normalizeLineEndings(currentDraft);
              return true;
            }
          }
          throw chunkMismatch;
        }
        return chunked;
      });
    }
    return replaceAfter(() => {
      if (!mayWrite()) return false;
      // A beforeinput handler may move the caret. Replace, never append.
      selectContents();
      if (!selection.anchorNode || !editor.contains(selection.anchorNode)) return false;
      let inputObserved = false;
      const observeInput = () => { inputObserved = true; };
      editor.addEventListener('input', observeInput, { capture: true });
      try {
        if (logicalValue.length > 0) {
          telemetryChunkCount = Math.max(telemetryChunkCount, 1);
          telemetryMaxChunkSize = Math.max(telemetryMaxChunkSize, logicalValue.length);
        }
        write('domWrites', () => { if (!document.execCommand(value ? 'insertText' : 'delete', false, value)) {
          if (!value) {
            editor.innerHTML = '<p><br></p>';
          } else {
            const lines = value.split(/\r?\n/);
            editor.innerHTML = lines.map(line => `<p>${line ? line.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') : '<br>'}</p>`).join('');
          }
        } });
        if (!inputObserved) editor.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType, data: value || null }));
      } finally { editor.removeEventListener('input', observeInput, { capture: true }); }
      if (forceReplacement || clean(textOf(editor)) === clean(value)) return true;
      if (args.persistentDelivery === true && value && inputObserved) {
        const rendered = plainDraft(editor, true) ?? textOf(editor);
        const strippedRendered = rendered ? clean(stripMarkdown(normalizeLineEndings(rendered))) : '';
        const strippedExpected = clean(stripMarkdown(normalizeLineEndings(value)));
        if (strippedRendered && strippedRendered === strippedExpected) {
          preparedText = normalizeLineEndings(rendered);
          return true;
        }
      }
      return false;
    });
  };

  const clearOwnDraft = async () => {
    if (caughtError === chunkMismatch && (metrics.timings.domWriteMs >= 1500 || metrics.counters.batchedChunks >= 3 || metrics.counters.textChunks >= 4 || prompt.length >= 4000)) return;
    if (!manualPending && !submitted && inserted && metrics.timings.maxDomWriteMs < 2000 && metrics.timings.domWriteMs < 5000 && sameComposer() && samePage() && draftUnchanged(insertedDraftSnapshot)) {
      const focusAtCleanup = document.activeElement;
      try { await fill(''); } catch {}
      finally {
        if (document.activeElement === editor && focusAtCleanup && focusAtCleanup !== editor && focusAtCleanup.isConnected) {
          try { focusAtCleanup.focus({ preventScroll: true }); } catch {}
        }
      }
    }
  };

  const interrupt = async () => {
    mutable();
    if (!forceInterrupt) return null;
    const stops = [...new Set(visibleMatches(stopSelector, composer))];
    if (!stops.length) return null;
    if (interrupted || stops.length !== 1 || !enabled(stops[0])) return result('blocked', '当前停止控件不可用或不唯一，稍后重试。');
    if (!await stillAllowed()) return result('cancelled', '已暂停，未打断 Agent。');
    mutable();
    if (!keepComposer() || !stops[0].isConnected || !composer.contains(stops[0])) return result('blocked', '页面已变化。');
    if (hasAttachment()) return protectedDraft('输入框有附件，本次不提交。');
    if (!samePage() || !withinDeadline() || !enabled(stops[0])) return result('cancelled', '打断许可已失效。');

    sideEffectOccurred = true;
    stops[0].click();
    interrupted = true;
    const stopDeadline = Math.min(Date.now() + 3500, args.runDeadline);
    while (args.unlimitedReadiness === true || Date.now() < stopDeadline) {
      if (!await stillAllowed()) return result('cancelled', '已暂停，不再继续发送。');
      mutable();
      const next = findComposer();
      if (next) {
        ({ editor, composer } = next);
        if (hasAttachment()) return protectedDraft('输入框有附件，本次不提交。');
        if (editable() && !visibleMatches(stopSelector, composer).length) return null;
      }
      await wait(150);
    }
    return result('blocked', '已请求停止，输入框尚未恢复发送状态；稍后重试。');
  };

  const confirmSubmission = async () => {
    progress('receipt', manualPending ? 'manual-submission' : 'awaiting-receipt');
    const confirmDeadline = Math.min(Date.now() + 6500, args.runDeadline);
    const clampReceiptTimeout = (raw, fallback) => {
      const num = Number(raw);
      if (!Number.isFinite(num)) return fallback;
      return Math.min(600_000, Math.max(1_000, Math.round(num)));
    };
    const receiptHardTimeoutMs = clampReceiptTimeout(args.receiptHardTimeoutMs, 180_000);
    const receiptIdleTimeoutMs = clampReceiptTimeout(args.receiptIdleTimeoutMs, 90_000);
    const effectiveIdleMs = Math.min(receiptIdleTimeoutMs, receiptHardTimeoutMs);
    const receiptIdleGraceMs = Math.min(45_000, effectiveIdleMs);
    const receiptStartedAt = Date.now();
    let lastActiveSignalAt = receiptStartedAt;
    let mismatchStreak = 0;
    let mismatchCandidate = null;
    let structuralReceiptStreak = 0;
    while (args.unlimitedReadiness === true || Date.now() < confirmDeadline) {
      metrics.counters.receiptChecks++;
      if (revoked) return result('cancelled', '已暂停，本次未提交。');
      if (!samePage()) return result('unknown', '提交后会话地址变化，无法确认结果；请检查后再继续。');
      if (manualPending && !await stillAllowed()) return result('cancelled', '本次执行已取消。');
      // Dot keys never depend on the turn index. Avoid walking every historical
      // row or reading the old prompt again while waiting for the new receipt.
      const currentUserNodes = isDot ? null : messageNodes('user');
      const last = isDot ? lastMessageNode('user') : currentUserNodes.at(-1) || null;
      const lastKey = messageKey(last, currentUserNodes?.length ? currentUserNodes.length - 1 : null, 'user');
      const modernReceipt = !isDot && !isGemini && !isClaude && last?.getAttribute('data-chatgpt-search-unit-key')?.endsWith(':user');
      const newReceipt = last && (!modernReceipt || modernMessageKey(last)) && !beforeMessages.has(last)
        && (!lastKey || !beforeKeys.has(lastKey))
        && (!manualPending || Boolean(lastKey) || ((isGemini || isClaude) && currentUserNodes.length > history.beforeUserCount));
      const receiptText = newReceipt ? (plainDraft(last, true, last) ?? turnTextOf(last, 'user')) : null;
      const expectedText = manualPending ? prompt : preparedText;
      const matched = newReceipt && (matchesReceipt(receiptText, expectedText)
        || (expectedText !== prompt && matchesReceipt(receiptText, prompt)));

      if (newReceipt && receiptText !== null && matched) {
        metrics.observations.receiptFound = true;
        metrics.observations.receiptNew = true;
        metrics.observations.receiptMatched = true;
        if (manualPending) return result('manual-sent', '已确认手动提交本轮提示词。');
        return result('sent', useKeyboardOnly ? '已通过 Ctrl+Enter 提交，并在会话中确认新消息。' : '已确认发送并在会话中确认新消息。');
      }
      const candidateComparable = (newReceipt && receiptText !== null) ? clean(receiptText) : '';
      let isKeylessRemountOfPriorLast = false;
      if (newReceipt && receiptText !== null && !matched && candidateComparable && !lastKey && history.beforeLastUserText && candidateComparable === history.beforeLastUserText) {
        const currentVisibleUserCount = currentUserNodes ? currentUserNodes.length : messageNodes('user').length;
        isKeylessRemountOfPriorLast = currentVisibleUserCount <= history.beforeTotalUserCount;
      }
      if (isKeylessRemountOfPriorLast) {
        mismatchStreak = 0;
        mismatchCandidate = null;
      } else if (newReceipt && receiptText !== null && candidateComparable && !matched) {
        if (normalizeRenderedPayload(receiptText) === normalizeRenderedPayload(expectedText)) {
          return result('unknown', '消息回执与提示词存在无法确认的空格差异；已暂停，请检查会话。', 'receipt-ambiguous');
        }
        if (manualPending) return result('unknown', '手动提交内容与本轮提示词不同；请检查会话。');
        if (submitted) {
          if (candidateComparable === mismatchCandidate) mismatchStreak++;
          else {
            mismatchCandidate = candidateComparable;
            mismatchStreak = 1;
          }
          if (mismatchStreak >= 3) {
            return result('unknown', '新消息与配置的提示词不同；已暂停，请检查会话后再继续。', 'receipt-mismatch');
          }
        }
      } else {
        mismatchStreak = 0;
        mismatchCandidate = null;
      }
      const nowAfterCheck = Date.now();
      let structuralSignal = false;
      if (!newReceipt && (isGemini || isClaude) && !manualPending && submitted === true
          && history.beforeUserCount === 0 && (currentUserNodes?.length || 0) === 0
          && beforeMainFeedCount !== null) {
        const feedScopeCache = new WeakMap();
        const feedScope = { styleCache: feedScopeCache, isInOverlay: currentOverlayScope(feedScopeCache) };
        const curBinding = (!editor?.isConnected || !composer?.isConnected) ? findComposer(feedScopeCache) : null;
        const curEditor = editor?.isConnected ? editor : (curBinding?.editor || null);
        const curComposer = composer?.isConnected ? composer : (curBinding?.composer || null);
        const draftText = !curEditor ? null
          : (curEditor instanceof HTMLTextAreaElement || curEditor instanceof HTMLInputElement)
            ? textOf(curEditor)
            : (plainDraft(curEditor, true, curEditor) ?? textOf(curEditor));
        const composerEmpty = Boolean(curEditor) && clean(draftText) === '';
        const countScope = { ...feedScope, editor: curEditor, composer: curComposer };
        const feedIncreased = composerEmpty && (
          countMainFeedOccurrences(expectedText, countScope) > beforeMainFeedCount
          || (beforeMainPromptCount !== null && countMainFeedOccurrences(prompt, countScope) > beforeMainPromptCount)
        );
        if (composerEmpty && feedIncreased) {
          structuralReceiptStreak++;
          structuralSignal = true;
          if (structuralReceiptStreak >= 2) {
            metrics.observations.receiptFound = true;
            metrics.observations.receiptNew = true;
            metrics.observations.receiptMatched = true;
            metrics.observations.structuralFeedReceipt = true;
            return result('sent', useKeyboardOnly ? '已通过 Ctrl+Enter 提交，并在会话中确认新消息。' : '已确认发送并在会话中确认新消息。');
          }
        } else {
          structuralReceiptStreak = 0;
        }
      } else {
        structuralReceiptStreak = 0;
      }
      const receiptActiveRow = Boolean((newReceipt && !isKeylessRemountOfPriorLast) || structuralSignal);
      if (receiptActiveRow) {
        lastActiveSignalAt = nowAfterCheck;
      } else if (args.isTakeoverReply !== true
          && (nowAfterCheck - lastActiveSignalAt) >= receiptIdleGraceMs) {
        const freshReceiptStyleCache = new WeakMap();
        const freshReceiptScope = { styleCache: freshReceiptStyleCache, isInOverlay: currentOverlayScope(freshReceiptStyleCache) };
        if (hasVisibleMainMatch(stopSelector, document, freshReceiptScope)) {
          lastActiveSignalAt = nowAfterCheck;
        }
      }
      const receiptElapsedMs = nowAfterCheck - receiptStartedAt;
      const receiptIdleForMs = nowAfterCheck - lastActiveSignalAt;
      if (receiptElapsedMs >= receiptHardTimeoutMs
          || (receiptElapsedMs >= effectiveIdleMs && receiptIdleForMs >= receiptIdleGraceMs)) {
        return result(
          'unknown',
          manualPending
            ? '手动提交结果超时未确认，本周期不重复发送。'
            : useKeyboardOnly
              ? '已发送 Ctrl+Enter，但等待新消息回执超时；本周期不追加点击或重复按键。'
              : '已点击发送，但等待新消息回执超时；本周期不立即重试。',
          'receipt-timeout'
        );
      }
      // Follow normal delivery promptly. Once the original turn has been
      // unchanged for 36 waits, use the worker's interruptible one-second
      // wait. A new, still hydrating row gets the fast cadence again.
      const receiptDelay = isDot && args.unlimitedReadiness === true && (!newReceipt || isKeylessRemountOfPriorLast) &&
        metrics.counters.receiptChecks > 36 ? 1000 : 180;
      try {
        await wait(receiptDelay);
      } catch (error) {
        if (args.unlimitedReadiness !== true) throw error;
        if (revoked) return result('cancelled', '已暂停，本次未提交。');
        // Submission already happened. A temporary wait transport failure is
        // not evidence of failure and must not strand its receipt or resend.
        try {
          metrics.counters.authorizationChecks++;
          const checked = await chrome.runtime.sendMessage({ type: 'CHECK_RUN', runId: args.runId });
          if (checked?.ok === true && checked.allowed === false) return result('cancelled', '本次执行已取消。');
          if (checked?.allowed === true) grantedDeadline(checked.runDeadline);
        } catch { metrics.counters.transportErrors++; /* Keep observing this receipt; Pause revocation still wins. */ }
        await new Promise(resolve => setTimeout(resolve, receiptDelay));
      }
    }
    return result('unknown', manualPending ? '手动提交结果未确认，本周期不重复发送。' : useKeyboardOnly ? '已发送 Ctrl+Enter，但未确认新消息；本周期不追加点击或重复按键。' : '已点击发送，但未确认新消息；本周期不立即重试。');
  };

  let caughtError = null;
  try {
    if (!samePage() || !keepComposer()) return result('blocked', '页面已变化。');
    if (approvalRequiresRun && !await stillAllowed()) return result('cancelled', '本次执行已取消。');
    const beforeInterruptApproval = await checkAndHandleApprovalPrompt();
    if (beforeInterruptApproval) return beforeInterruptApproval;
    const beforeInterruptDecision = checkAndHandleStructuredDecision();
    if (beforeInterruptDecision) return beforeInterruptDecision;
    if (busy()) return isDotPaused() ? pausedResult() : result('busy', 'Agent 仍在运行。', 'agent-busy');
    let ranPreSendWork = false;
    if (hasAttachment() && args.persistentDelivery === true) {
      ranPreSendWork = true;
      if (!await detachAttachments()) return result('blocked', '发送控件当前不可用，稍后自动检查。', 'commit-not-dispatched');
    }
    if (hasAttachment()) return protectedDraft('输入框有附件，本次不提交。');

    const interruptedResult = await interrupt();
    if (interruptedResult) return interruptedResult;
    if (interrupted) ranPreSendWork = true;

    if (!samePage() || !withinDeadline() || !keepComposer() || !editable()) return result('blocked', '输入框当前不可用，稍后重试。');
    if (hasAttachment()) return protectedDraft('输入框有附件，本次不提交。');

    if (ranPreSendWork) {
      if (approvalRequiresRun && !await stillAllowed()) return result('cancelled', '本次执行已取消。');
      const preCommitApprovalOutcome = await checkAndHandleApprovalPrompt();
      if (preCommitApprovalOutcome) return preCommitApprovalOutcome;
      const preCommitDecisionOutcome = checkAndHandleStructuredDecision();
      if (preCommitDecisionOutcome) return preCommitDecisionOutcome;
    }

    if (args.modelCommit === true) {
      preparationStarted = true;
      progress('prepare', 'starting');
      const commitScopeCache = new WeakMap();
      const commitScope = { styleCache: commitScopeCache, isInOverlay: currentOverlayScope(commitScopeCache) };
      beforeAssistant = assistantState(commitScope);
      rememberVisibleHistory(commitScope);
      const receiptBoundaryToken = crypto.randomUUID();
      const receiptEvent = 'agent-continue-receipt-' + receiptBoundaryToken;
      let receiptBoundarySeen = false;
      const captureReceiptBoundary = event => {
        if (manualPending || !samePage() || !withinDeadline() || !keepComposer() || event.target !== editor) return;
        // Union with earlier history: virtualized rows must not become new receipts.
        const boundaryScopeCache = new WeakMap();
        const boundaryScope = { styleCache: boundaryScopeCache, isInOverlay: currentOverlayScope(boundaryScopeCache) };
        rememberVisibleHistory(boundaryScope);
        beforeAssistant = assistantState(boundaryScope);
        receiptBoundarySeen = true;
        extensionBoundary = true;
        // Bind adopted content only at the validated synchronous dispatch boundary.
        if (args.persistentDelivery === true) {
          const current = plainDraft(editor, true) ?? textOf(editor);
          if (current && current.trim()) preparedText = normalizeLineEndings(current);
        }
        snapshotMainFeedBaseline(boundaryScope);
        event.preventDefault();
      };
      document.addEventListener(receiptEvent, captureReceiptBoundary, true);
      let commit;
      let committing = true;
      const observeLease = async () => {
        const observationInterval = 1_000;
        // Read the same invocation's current command permit while COMMIT_RUN is
        // pending. This observation does not prove MAIN progress or a submission.
        while (committing && !revoked && samePage()) {
          try { await wait(observationInterval, false); }
          catch {
            if (!committing || revoked || !samePage()) return;
            try {
              metrics.counters.authorizationChecks++;
              const reply = await chrome.runtime.sendMessage({ type: 'CHECK_RUN', runId: args.runId });
              if (reply?.ok === true && reply.allowed === false) { revoked = true; return; }
              if (reply?.allowed === true) grantedDeadline(reply.runDeadline);
            } catch { metrics.counters.transportErrors++; /* A recoverable transport error is not a permanent run veto. */ }
            await new Promise(resolve => setTimeout(resolve, observationInterval));
          }
        }
      };
      try {
        if (args.extensionClock === true) observeLease().catch(() => undefined);
        // A lost worker reply must not hold a trusted manual receipt hostage.
        // The losing command remains observed by the race; never replay it.
        commit = await Promise.race([
          chrome.runtime.sendMessage({ type: 'COMMIT_RUN', runId: args.runId, receiptBoundaryToken }),
          manualTakeover,
        ]);
      } catch {
        metrics.counters.transportErrors++;
        if (manualPending && !extensionBoundary) return await confirmSubmission();
        submitted = true;
        return result('unknown', '页面未返回可确认的结果。');
      } finally {
        committing = false;
        document.removeEventListener(receiptEvent, captureReceiptBoundary, true);
      }
      if (commit === manualHandoff) return await confirmSubmission();
      if (commit?.ok === true && commit.supported === true && commit.dispatched === false && commit.manualSubmission === true) {
        latchManual(false);
        return await confirmSubmission();
      }
      if (commit?.ok === true && commit.supported === true && commit.dispatched === true) {
        submitted = true;
        metrics.counters.dispatchAttempts++;
        if (manualPending) return await confirmSubmission();
        if (!receiptBoundarySeen) return result('unknown', '页面未返回可确认的结果。');
        return await confirmSubmission();
      }
      mutable();
      if (!(commit?.ok === true && commit.supported === false && commit.dispatched === false)) {
        if (commit?.code === 'cancelled') return result('cancelled', '本次执行已取消。');
        if (commit?.code === 'not-dispatched' && commit.dispatched === false) {
          // Known no-attempt is not an uncertain send. Let the normal readiness
          // retry run, rather than strand a filled composer for a full interval.
          if (commit.reason === 'attachments') return protectedDraft('输入框有附件，本次不提交。');
          if (commit.reason === 'composer-unstable') return result('blocked', '输入框内容反复变化；稍后再次检查。', 'composer-unstable');
          if (['waiting-send', 'busy'].includes(commit.reason)) return result('busy', '发送控件尚未就绪，稍后自动检查。', 'send-not-ready');
          return result('blocked', '发送控件当前不可用，稍后自动检查。', 'commit-not-dispatched');
        }
        // No second method follows an uncertain or attempted model commit.
        submitted = true;
        return result('unknown', '页面未返回可确认的结果。');
      }
    }

    const accepted = await fill(prompt);
    mutable();
    if (revoked) return result('cancelled', '本次执行已取消。');
    progress('readiness', 'prepared');
    const readyPayload = () => payloadMatches();
    inserted = Boolean(accepted);
    if (accepted && sameComposer()) needsRefill = false;
    insertedDraftSnapshot = snapshotDraft();
    // Even matching DOM may precede a controlled input's model commit.
    await wait(180);
    mutable();

    const findSendButton = (root = composer) => {
      metrics.counters.readinessChecks++;
      metrics.observations.sendPresent = false;
      metrics.observations.sendEnabled = false;
      const scope = root;
      if (!scope) return null;
      const usable = btn => {
        if (!visible(btn) || isExcludedNonSendButton(btn)) return false;
        metrics.observations.sendPresent = true;
        if (!enabled(btn)) return false;
        metrics.observations.sendEnabled = true;
        return true;
      };
      const firstUsable = selector => {
        const first = scope.querySelector(selector);
        return usable(first) ? first : [...scope.querySelectorAll(selector)].find(usable);
      };
      const testIds = ['send-button', 'composer-submit-button', 'composer-send-button', 'fruitjuice-send-button'];
      for (const tid of testIds) {
        const btn = firstUsable(`button[data-testid="${tid}"]`);
        if (btn) return btn;
      }
      const ariaLabels = [
        'button[aria-label="Send prompt"]',
        'button[aria-label="Send message"]',
        'button[aria-label="Send"]',
        'button[aria-label="Submit"]',
        'button[aria-label="发送提示"]',
        'button[aria-label="发送消息"]',
        'button[aria-label="发送"]',
        'button[aria-label="提交"]'
      ];
      for (const sel of ariaLabels) {
        const btn = firstUsable(sel);
        if (btn) return btn;
      }
      const matches = [...scope.querySelectorAll(sendSelector)].filter(usable);
      if (matches.length > 0) {
        const preferred = matches.find(b => {
          const tid = (b.getAttribute('data-testid') || '').toLowerCase();
          const testId = (b.getAttribute('data-test-id') || '').toLowerCase();
          const aria = (b.getAttribute('aria-label') || '').toLowerCase();
          const title = (b.getAttribute('title') || '').toLowerCase();
          const tooltip = (b.getAttribute('mattooltip') || '').toLowerCase();
          return b.classList?.contains?.('send-button') || tid.includes('send') || tid.includes('submit') || testId.includes('send') || testId.includes('submit') || aria.includes('send') || aria.includes('submit') || aria.includes('发送') || aria.includes('提交') || title.includes('send') || title.includes('submit') || title.includes('发送') || title.includes('提交') || tooltip.includes('send') || tooltip.includes('submit') || tooltip.includes('发送') || tooltip.includes('提交');
        });
        return preferred || matches[matches.length - 1];
      }
      if (!metrics.observations.sendPresent) {
        const fallbackBtns = findDotFooterFallbackSendButtons(scope);
        if (fallbackBtns.length === 1) {
          metrics.observations.sendPresent = true;
          if (enabled(fallbackBtns[0])) {
            metrics.observations.sendEnabled = true;
            return fallbackBtns[0];
          }
        }
      }
      return null;
    };

    const buttonDeadline = Math.min(Date.now() + 3200, args.runDeadline);
    const geminiSendDeadline = isGemini && sendMethod === 'auto' ? Math.min(buttonDeadline, Date.now() + 2000) : 0;
    let observedSend = hasVisibleSendControl(composer);
    while (args.unlimitedReadiness === true || Date.now() < buttonDeadline) {
      mutable();
      progress('readiness', 'waiting-send');
      if (!await stillAllowed()) {
        await clearOwnDraft();
        return result('cancelled', '已暂停，本次未提交。');
      }
      mutable();
      if (args.persistentDelivery === true && !sameComposer()) return result('blocked', '发送控件当前不可用，稍后自动检查。', 'commit-not-dispatched');
      if (hasAttachment()) return protectedDraft('提交前检测到附件，已保留输入框内容。');
      if (busy()) {
        await clearOwnDraft();
        return result('busy', '检测到正在运行，本次未提交。');
      }
      if (forceInterrupt && visibleMatches(stopSelector, composer).length) {
        await clearOwnDraft();
        inserted = false;
        const interruption = await interrupt();
        if (interruption) return interruption;
        if (hasAttachment()) return protectedDraft('提交前检测到附件，已保留输入框内容。');
        const refilled = await fill(prompt);
        inserted = refilled;
        insertedDraftSnapshot = snapshotDraft();
        await wait(60);
      }

      if (findSendButton(composer)) {
        break;
      }
      if (useKeyboardOnly) {
        break;
      }
      observedSend ||= hasVisibleSendControl(composer);
      // A framework clear can leave the known Send disabled indefinitely.
      // Recover the empty pre-submit draft here, not after the readiness wait.
      if (args.persistentDelivery === true && args.unlimitedReadiness === true
        && payloadWriteAttempts > 0 && editable()
        && !(editor instanceof HTMLTextAreaElement ? editor.value : editor.textContent).trim()) {
        inserted = Boolean(await fill(prompt, true));
        metrics.counters.emptyComposerRecoveries++;
        progress('prepare', 'empty-composer');
        insertedDraftSnapshot = inserted ? snapshotDraft() : null;
        await wait(180);
        continue;
      }
      if (isGemini && sendMethod === 'auto' && !observedSend && Date.now() < geminiSendDeadline) {
        await wait(120);
        observedSend = hasVisibleSendControl(composer);
        if (findSendButton(composer)) break;
        if (Date.now() < geminiSendDeadline) continue;
      }
      if (args.unlimitedReadiness === true && sendMethod === 'auto' && !observedSend) {
        // Auto can use its documented keyboard method only if no Send control
        // exists, not as a timeout fallback from a known disabled control.
        await wait(150);
        observedSend = hasVisibleSendControl(composer);
        if (!observedSend) break;
      }
      await wait(150);
    }

    if (!await stillAllowed()) {
      await clearOwnDraft();
      return result('cancelled', '已暂停，本次未提交。');
    }
    if (!withinDeadline()) {
      await clearOwnDraft();
      return result('cancelled', '本次发送许可已过期，未提交。');
    }

    if (!samePage() || !keepComposer()) return result('blocked', '提交前页面已变化。');
    if (busy()) { await clearOwnDraft(); return result('busy', 'Agent 仍在运行。'); }
    if (hasAttachment()) return protectedDraft('提交前检测到附件，已保留输入框内容。');
    const lateStop = () => forceInterrupt && visibleMatches(stopSelector, composer).length
      ? result('blocked', '提交前 Agent 状态变化，稍后重新打断并发送。') : null;
    const stopped = lateStop();
    if (stopped) return stopped;
    if (args.persistentDelivery === true && inserted && (needsRefill || !readyPayload())) {
      const currentDraft = plainDraft(editor, true) ?? clean(textOf(editor));
      if (currentDraft && currentDraft.trim()) {
        preparedText = normalizeLineEndings(currentDraft);
        needsRefill = false;
      }
    }
    if (needsRefill || !readyPayload()) {
      if (!editable()) return result('blocked', '输入框当前不可用，稍后重试。');
      const filledEditor = editor;
      const filled = await fill(prompt, true);
      if (!samePage() || !keepComposer()) return result('blocked', '提交前页面已变化。');
      if (editor === filledEditor) {
        if (!filled) return result('blocked', '输入框当前不可用，稍后重试。');
        needsRefill = false;
      }
      inserted = !needsRefill && Boolean(filled);
      insertedDraftSnapshot = inserted ? snapshotDraft() : null;
      // Give the page's controlled input one chance to settle. Waiting again
      // after every rewrite lets a recurring page restore starve submission.
      await wait(180);
    }
    if (!samePage() || !withinDeadline() || !keepComposer()) return result('blocked', '提交前页面已变化。');
    if (!editable()) return result('blocked', '输入框当前不可用，稍后重试。');
    if (busy()) return result('busy', 'Agent 仍在运行。');
    if (hasAttachment()) return protectedDraft('提交前检测到附件，已保留输入框内容。');
    const stopBeforeCommit = lateStop();
    if (stopBeforeCommit) return stopBeforeCommit;

    // An eventful correction must finish before dispatch: DOM equality alone
    // cannot prove that an asynchronous controlled-input model has updated.
    if (args.persistentDelivery === true && inserted && (needsRefill || !readyPayload())) {
      const currentDraft = plainDraft(editor, true) ?? clean(textOf(editor));
      if (currentDraft && currentDraft.trim()) {
        preparedText = normalizeLineEndings(currentDraft);
        needsRefill = false;
      }
    }
    if (needsRefill || !readyPayload()) {
      const filled = await fill(prompt, true);
      if (!filled) return result('blocked', '输入框当前不可用，稍后重试。');
      insertedDraftSnapshot = snapshotDraft();
      await wait(180);
    }
    if (args.persistentDelivery === true && inserted && (needsRefill || !readyPayload())) {
      const currentDraft = plainDraft(editor, true) ?? clean(textOf(editor));
      if (currentDraft && currentDraft.trim()) {
        preparedText = normalizeLineEndings(currentDraft);
        needsRefill = false;
      }
    }
    if (needsRefill || !readyPayload()) {
      const filled = await fill(prompt, true);
      if (!filled) return result('blocked', '输入框当前不可用，稍后重试。');
      insertedDraftSnapshot = snapshotDraft();
      await wait(180);
    }
    if (args.extensionClock !== true && !await stillAllowed()) {
      return result('cancelled', '本次执行已取消。');
    }
    if (!samePage() || !withinDeadline() || !sameComposer()) return result('blocked', '提交前页面已变化。');
    if (!editable()) return result('blocked', '输入框当前不可用，稍后重试。');
    if (busy()) return result('busy', 'Agent 仍在运行。');
    if (hasAttachment()) return protectedDraft('提交前检测到附件，已保留输入框内容。');
    const stopAfterFill = lateStop();
    if (stopAfterFill) return stopAfterFill;
    // Never silently repaint a rich editor while its submission model differs.
    // Standard synchronous input handlers receive the final replacement too.
    if (!readyPayload()) {
      const correction = finiteLegacyTextarea() ? fillNow(prompt, true) : fill(prompt, true);
      const synchronousCorrection = !correction || typeof correction.then !== 'function';
      const accepted = synchronousCorrection ? correction : await correction;
      if (!accepted) return result('blocked', '输入框当前不可用，稍后重试。');
      if (synchronousCorrection) mutable();
      insertedDraftSnapshot = snapshotDraft();
      if (!synchronousCorrection) {
        await wait(180);
        if (!await stillAllowed()) return result('cancelled', '已暂停，本次未提交。');
      }
      if (!samePage() || !withinDeadline() || !sameComposer() || !editable()) return result('blocked', '提交前页面已变化。');
      if (hasAttachment()) return protectedDraft('提交前检测到附件，已保留输入框内容。');
      if (busy() || lateStop()) return result('busy', 'Agent 仍在运行。');
    }
    if (!readyPayload()) return result('blocked', '输入框内容尚未稳定，稍后自动检查。', 'commit-not-dispatched');
    inserted = true;
    insertedDraftSnapshot = snapshotDraft();
    // The page can replace controls while the final authorization is pending.
    let currentButton = useKeyboardOnly ? null : findSendButton(composer);
    let sendButton = currentButton?.isConnected && composer.contains(currentButton) ? currentButton : null;
    observedSend ||= hasVisibleSendControl(composer);
    while (!useKeyboardOnly && (observedSend || sendMethod === 'button') && !sendButton
      && (args.unlimitedReadiness === true || Date.now() < buttonDeadline)) {
      mutable();
      progress('readiness', 'waiting-send');
      if (!await stillAllowed()) return result('cancelled', '已暂停，本次未提交。');
      if (!samePage() || !keepComposer() || !editable()) return result('blocked', '提交前页面已变化。');
      if (hasAttachment()) return protectedDraft('提交前检测到附件，已保留输入框内容。');
      if (busy() || lateStop()) return result('busy', 'Agent 仍在运行。');
      if (args.persistentDelivery === true && inserted && (needsRefill || !readyPayload())) {
      const currentDraft = plainDraft(editor, true) ?? clean(textOf(editor));
      if (currentDraft && currentDraft.trim()) {
        preparedText = normalizeLineEndings(currentDraft);
        needsRefill = false;
      }
    }
    if (needsRefill || !readyPayload()) {
        const filled = await fill(prompt, true);
        if (!filled) return result('blocked', '输入框当前不可用，稍后重试。');
        insertedDraftSnapshot = snapshotDraft();
        needsRefill = false;
      }
      await wait(150);
      if (!samePage() || !keepComposer()) return result('blocked', '提交前页面已变化。');
      if (!withinDeadline()) return result('cancelled', '已暂停，本次未提交。');
      if (hasAttachment()) return protectedDraft('提交前检测到附件，已保留输入框内容。');
      if (!editable()) return result('blocked', '输入框当前不可用，稍后重试。');
      if (busy() || lateStop()) return result('busy', 'Agent 仍在运行。');
      if (args.persistentDelivery === true && inserted && (needsRefill || !readyPayload())) {
      const currentDraft = plainDraft(editor, true) ?? clean(textOf(editor));
      if (currentDraft && currentDraft.trim()) {
        preparedText = normalizeLineEndings(currentDraft);
        needsRefill = false;
      }
    }
    if (needsRefill || !readyPayload()) {
        const accepted = await fill(prompt, true);
        if (!accepted) return result('blocked', '输入框当前不可用，稍后重试。');
        insertedDraftSnapshot = snapshotDraft();
        needsRefill = false;
        if (!samePage() || !withinDeadline() || !keepComposer() || !editable()) return result('blocked', '提交前页面已变化。');
        if (hasAttachment()) return protectedDraft('提交前检测到附件，已保留输入框内容。');
        if (busy() || lateStop()) return result('busy', 'Agent 仍在运行。');
        // Unsupported rich editors can apply DOM input to their model after
        // this stack. Reobserve rather than clicking with only a DOM repaint.
        await wait(180);
        continue;
      }
      currentButton = findSendButton(composer);
      sendButton = currentButton?.isConnected && composer.contains(currentButton) ? currentButton : null;
    }
    if (!useKeyboardOnly && sendMethod === 'button' && !sendButton) return result('blocked', '发送按钮已不可用。');
    if (!useKeyboardOnly && observedSend && !sendButton && args.persistentDelivery !== true && !isDot) return result('blocked', '发送按钮已不可用。');
    if (!readyPayload()) return result('blocked', '输入框内容尚未稳定，稍后自动检查。', 'commit-not-dispatched');

    const dispatchScopeCache = new WeakMap();
    const dispatchScope = { styleCache: dispatchScopeCache, isInOverlay: currentOverlayScope(dispatchScopeCache) };
    beforeAssistant = assistantState(dispatchScope);
    mutable();
    rememberVisibleHistory(dispatchScope);
    snapshotMainFeedBaseline(dispatchScope);

    const clickButton = btn => {
      mutable();
      if (!btn) return false;
      try {
        if (!btn.isConnected || !composer.contains(btn) || !enabled(btn)) return false;
        submitted = true;
        sideEffectOccurred = true;
        progress('dispatch', 'dispatched');
        metrics.counters.dispatchAttempts++;
        try { btn.focus({ preventScroll: true }); } catch {}
        try { btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true, cancelable: true })); } catch {}
        try { btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, composed: true, cancelable: true })); } catch {}
        btn.click();
        try { btn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, composed: true, cancelable: true })); } catch {}
        try { btn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, composed: true, cancelable: true })); } catch {}
        return true;
      } catch { return false; }
    };

    const dispatchKey = withCtrl => {
      mutable();
      try {
        try { editor.focus({ preventScroll: true }); } catch {}
        const keyOpts = {
          key: 'Enter', code: 'Enter', keyCode: 13, which: 13,
          ctrlKey: withCtrl, metaKey: false, altKey: false, shiftKey: false,
          bubbles: true, cancelable: true, composed: true, view: window
        };
        const downEvent = new KeyboardEvent('keydown', keyOpts);
        submitted = true;
        sideEffectOccurred = true;
        progress('dispatch', 'dispatched');
        metrics.counters.dispatchAttempts++;
        editor.dispatchEvent(downEvent);
        try { editor.dispatchEvent(new KeyboardEvent('keypress', keyOpts)); } catch {}
        editor.dispatchEvent(new KeyboardEvent('keyup', keyOpts));
        return true;
      } catch { return false; }
    };

    if (sendButton) {
      metrics.method = 'button';
      clickButton(sendButton);
    } else {
      metrics.method = useKeyboardOnly || isDot ? 'ctrl-enter' : 'enter';
      dispatchKey(useKeyboardOnly || isDot);
    }

    if (!submitted) return result('blocked', '发送控件当前不可用，稍后自动检查。', 'commit-not-dispatched');

    return await confirmSubmission();
  } catch (error) {
    caughtError = error;
    if (manualPending) {
      if (revoked) return result('cancelled', '本次执行已取消。');
      return await confirmSubmission();
    }
    if (revoked && metrics.timings.maxDomWriteMs >= 2000) return result(submitted ? 'unknown' : 'cancelled', '本次执行已取消。');
    if (error === waitCancelled) {
      if (revoked) return result(submitted ? 'unknown' : 'cancelled', '本次执行已取消。');
      return result(submitted ? 'unknown' : 'blocked', '页面状态或执行许可已变化，稍后再次检查。', waitCancelReason || 'composer-unavailable');
    }
    if (error === unstableComposer && (metrics.timings.maxDomWriteMs >= 2000 || (metrics.counters.slowChunks >= 2 && metrics.timings.domWriteMs >= 60_000))) return result('blocked', '输入框写入耗时过长；已暂停，请检查页面后再继续。', 'composer-slow-write');
    if (error === unconfirmedChunk) return result('blocked', '分段文字写入未被页面接受；已暂停且未点击发送，请检查输入框。', 'chunk-unconfirmed');
    if (error === chunkAttachment) return result('blocked', '分段输入时页面出现附件；已暂停并保留附件，未点击发送。', 'chunk-attachment');
    if (error === chunkMismatch) return result('blocked', '分段文字与原文不一致；已暂停且未点击发送，请检查输入框。', 'chunk-mismatch');
    if (error === unstableComposer) return result('blocked', '输入框内容反复变化；稍后再次检查。', 'composer-unstable');
    if (error === humanEditedDuringSelection) return result('blocked', '输入框内容反复变化；稍后再次检查。', 'composer-unstable');
    if (error === unconfirmedPasteAttachment) return result('unknown', '粘贴后页面出现附件；内容尚未确认，已暂停并保留附件，请检查会话。', 'paste-attachment-unconfirmed');
    if (error === unconfirmedPaste) return result('unknown', '粘贴结果未确认；已暂停，请检查输入框和会话后再继续。', 'paste-unconfirmed');
    return result(submitted ? 'unknown' : 'error', '页面操作未完成，未记录页面内容。');
  } finally {
    await clearOwnDraft();
    if (!manualPending && document.activeElement === editor && previousFocus && previousFocus !== editor && previousFocus.isConnected) {
      try { previousFocus.focus({ preventScroll: true }); } catch {}
    }
  }
  };
  try {
    const actionResult = await action();
    metrics.reason = ['approval-required', 'approval-unclickable', 'auto-allowed-prompt', 'oauth-required', 'captcha-required', 'takeover-needed', 'hold-human-only', 'agent-paused', 'agent-busy', 'decision-required', 'decision-policy-acted', 'decision-still-blocked', 'decision-blocked-safety', 'wait-deadline-expired', 'wait-page-changed', 'wait-reply-invalid'].includes(actionResult.diagnosticCode)
      ? actionResult.diagnosticCode : resultReason(actionResult.status);
    const value = {
      ...actionResult,
      diagnosticProgress: diagnosticProgress(),
      ...(telemetryPromptLen > 0 || telemetryChunkCount > 0 || telemetryMaxChunkSize > 0
        ? { telemetry: {
            promptLen: Math.max(0, Math.round(telemetryPromptLen)),
            chunkCount: Math.max(0, Math.round(telemetryChunkCount)),
            maxChunkSize: Math.max(0, Math.round(telemetryMaxChunkSize)),
          } }
        : {}),
    };
    if (invocation) {
      invocation.result = value;
      invocation.state = 'settled';
      invocation.settledAt = Date.now();
      delete invocation.metrics;
      delete invocation.grantedDeadline;
      completeInvocation(value);
    }
    if (cancellable && args.mode === 'send') {
      try {
        // Do not make the injection return wait for this channel's response.
        // Either transport must be able to finish independently of the other.
        Promise.resolve(chrome.runtime.sendMessage({ type: 'PAGE_RESULT', runId: args.runId, resultToken: args.resultToken, result: value })).catch(() => { metrics.counters.transportErrors++; });
      } catch { metrics.counters.transportErrors++; /* The ordinary injection return remains an independent result channel. */ }
    }
    return value;
  } catch (error) {
    if (!invocation) throw error;
    const isZeroSideEffectPreWrite = !sideEffectOccurred
      && metrics.counters.domWrites === 0
      && metrics.counters.modelWrites === 0
      && metrics.counters.fillCalls === 0
      && metrics.counters.attachmentsRemoved === 0
      && metrics.counters.dispatchAttempts === 0
      && metrics.counters.manualIntents === 0;
    if (isZeroSideEffectPreWrite) {
      const allowedStages = new Set(['boot', 'dot-paused', 'find-composer', 'no-composer-fallback', 'post-composer-guards', 'approval-scan', 'decision-scan', 'pre-send']);
      const allowedErrKinds = new Set(['ReferenceError', 'TypeError', 'RangeError', 'DOMException', 'SyntaxError', 'Error']);
      const safeStage = allowedStages.has(preWriteStage) ? preWriteStage : 'boot';
      const errName = typeof error?.name === 'string' && allowedErrKinds.has(error.name) ? error.name : 'OtherError';
      metrics.reason = 'composer-unavailable';
      const value = {
        status: 'blocked',
        retryable: true,
        diagnosticCode: 'composer-unavailable',
        surface: 'page',
        exceptionKind: `prewrite-${errName}`,
        evidenceFlags: [
          metrics.observations.composerPresent ? 'composer-present' : 'no-composer',
          'prewrite-exception',
          `prewrite-stage:${safeStage}`,
          `prewrite-err:${errName}`,
        ],
        message: '页面结构异常或尚未稳定，未写入或发送；稍后重试。',
        diagnosticProgress: diagnosticProgress(),
      };
      invocation.result = value;
      invocation.state = 'settled';
      invocation.settledAt = Date.now();
      delete invocation.metrics;
      delete invocation.grantedDeadline;
      completeInvocation(value);
      return value;
    }
    metrics.reason = 'unknown';
    const value = { status: 'unknown', message: '页面操作未完成，未记录页面内容。', diagnosticProgress: diagnosticProgress() };
    invocation.result = value;
    invocation.state = 'settled';
    invocation.settledAt = Date.now();
    delete invocation.metrics;
    delete invocation.grantedDeadline;
    completeInvocation(value);
    return value;
  } finally {
    removeManualListeners();
    if (cancellable) chrome.runtime.onMessage.removeListener(cancel);
  }
}
