// Candidate only. The caller authorizes immediately before MAIN-world injection
// and owns integration, receipts, and cross-call deduplication. No async gap is
// permitted between the model transaction and the single submission attempt.
// Args: { expectedUrl, targetIdentity?, prompt, sendMethod?, deadline, phase?, persistentDelivery? }.
// prepare writes without submitting; observe is read-only; commit is atomic.
// deadline is an absolute Date.now() deadline, not a runtime permission check.
export function editorCommit(args) {
  let supported = false;
  let dispatched = false;
  let method = null;
  let receiptState;
  let receiptStates;
  let createdReceiptState = false;
  const resolveTimerFn = name => {
    if (typeof window !== 'undefined' && typeof window[name] === 'function') {
      return window[name].bind(window);
    }
    const desc = Object.getOwnPropertyDescriptor(globalThis, name);
    return desc && typeof desc.value === 'function' ? desc.value : null;
  };
  const scheduleTimer = resolveTimerFn('setTimeout');
  const cancelTimer = resolveTimerFn('clearTimeout');
  const clearExpiryTimer = state => {
    if (!state || state.expiryTimer == null) return;
    const timerId = state.expiryTimer;
    state.expiryTimer = null;
    try { cancelTimer?.(timerId); } catch {}
  };
  const releaseReceiptRefs = state => {
    if (!state) return;
    clearExpiryTimer(state);
    state.releaseManualObserver?.();
    state.releaseManualObserver = null;
    state.preparedEditor = null;
    state.preparedComposer = null;
    state.preparedView = null;
    state.manualEditor = null;
  };
  const scheduleExpiryCleanup = (statesMap, token, state) => {
    if (!statesMap || !state || !scheduleTimer || state.dispatched || state.manualSubmission) return;
    clearExpiryTimer(state);
    const delay = Math.min(2_147_483_647, Math.max(0, state.deadline - Date.now()) + 1000);
    try {
      const timerId = scheduleTimer(() => {
        state.expiryTimer = null;
        if (state.dispatched || state.manualSubmission) return;
        if (Date.now() < state.deadline) {
          scheduleExpiryCleanup(statesMap, token, state);
          return;
        }
        releaseReceiptRefs(state);
        if (statesMap.get(token) === state && !state.dispatched && !state.manualSubmission) {
          statesMap.delete(token);
        }
      }, delay);
      timerId?.unref?.();
      state.expiryTimer = timerId;
    } catch {}
  };
  const observations = { hidden: document.hidden };
  const result = (code, extra = {}) => ({ supported, dispatched, method, code, ...extra,
    ...(receiptState ? { diagnosticProgress: {
      method: method || receiptState.method || 'none',
      counters: { ...receiptState.counters }, timings: { ...receiptState.timings },
      observations: { ...observations, manualPending: receiptState.manualSubmission === true },
    } } : {}),
  });

  try {
    if (!args || typeof args.expectedUrl !== 'string' || typeof args.prompt !== 'string'
        || !Number.isFinite(args.deadline)
        || (args.targetIdentity != null && (typeof args.targetIdentity !== 'string' || !args.targetIdentity))) {
      return result('invalid-arguments');
    }
    const sendMethod = args.sendMethod ?? 'auto';
    if (!['auto', 'button', 'ctrl-enter'].includes(sendMethod)) return result('invalid-method');
    const phase = args.phase ?? 'commit';
    if (!['prepare', 'observe', 'commit'].includes(phase)) return result('invalid-phase');
    if (args.receiptBoundaryToken != null && (typeof args.receiptBoundaryToken !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(args.receiptBoundaryToken))) {
      return result('invalid-arguments');
    }
    const prompt = args.prompt.replace(/\r\n?/g, '\n');
    if (!prompt.trim()) return result('empty-payload');
    const expected = new URL(args.expectedUrl);
    if (!['https:', 'http:'].includes(expected.protocol)) return result('invalid-url');
    const isGemini = expected.hostname === 'gemini.google.com';
    const isClaude = expected.hostname === 'claude.ai';
    const isDot = !isGemini && !isClaude && expected.pathname.startsWith('/dots/');
    const normalizeUrl = url => url.origin + url.pathname.replace(/\/+$/, '');
    const expectedNormalized = normalizeUrl(expected);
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
    const sameLocation = () => {
      const current = normalizeUrl(new URL(location.href));
      if (current === expectedNormalized) return true;
      if (promotedUrl !== null) return current === promotedUrl;
      if (isSameSessionUrlPromotion(expectedNormalized, current)) {
        promotedUrl = current;
        return true;
      }
      return false;
    };
    const identity = () => {
      const rows = [...document.querySelectorAll('article.message-row, [data-message-author-role], article[data-testid^="conversation-turn-"]')];
      let fallbackIdentity = null;
      for (let i = rows.length - 1; i >= 0; i--) {
        const row = rows[i];
        const node = row?.querySelector?.('.message-body') || row;
        const explicit = node?.getAttribute?.('data-message-id')
          || row?.getAttribute?.('data-message-id')
          || node?.closest?.('[data-message-id]')?.getAttribute?.('data-message-id')
          || node?.getAttribute?.('data-chatgpt-search-message-ids')?.trim?.()?.split?.(/\s+/)?.[0];
        if (explicit) {
          if (explicit.includes('~')) {
            const parts = explicit.split('~');
            return parts.length >= 3 ? parts.slice(0, 2).join('~') : explicit;
          }
          fallbackIdentity ??= explicit;
          continue;
        }
        const fallback = node?.getAttribute?.('data-testid') || node?.id || null;
        if (fallback) fallbackIdentity ??= fallback;
      }
      return fallbackIdentity;
    };
    const boundIdentity = isDot ? (args.targetIdentity ?? identity()) : null;
    const pageGuard = () => {
      if (Date.now() >= args.deadline) return 'expired';
      if (!sameLocation()) return 'page-mismatch';
      if ((isDot && (!boundIdentity || identity() !== boundIdentity))
          || (!isDot && args.targetIdentity != null)) return 'target-mismatch';
      return null;
    };
    const initialPageFailure = pageGuard();
    if (initialPageFailure) return result(initialPageFailure);

    // Keep non-content evidence across lost prepare/observe replies. A sealed
    // token must not refill a composer if its delayed preparation arrives later.
    if (args.receiptBoundaryToken) {
      const key = Symbol.for('agent-continue.editor-commit.v1');
      const states = globalThis[key] ??= new Map();
      if (!(states instanceof Map)) return result('commit-state-unavailable', { supported: true });
      const pagehideKey = Symbol.for('agentContinue.editorCommitPagehideInstalled');
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function' && !globalThis[pagehideKey]) {
        try {
          window.addEventListener('pagehide', () => {
            const map = globalThis[key];
            if (!(map instanceof Map)) return;
            for (const [token, st] of map) {
              try {
                if (st?.expiryTimer != null) {
                  const tid = st.expiryTimer;
                  st.expiryTimer = null;
                  try { cancelTimer?.(tid); } catch {}
                }
                st?.releaseManualObserver?.();
                if (st) {
                  st.releaseManualObserver = null;
                  st.preparedEditor = null;
                  st.preparedComposer = null;
                  st.preparedView = null;
                  st.manualEditor = null;
                }
              } catch {}
              map.delete(token);
            }
          });
          globalThis[pagehideKey] = true;
        } catch {}
      }
      receiptStates = states;
      for (const [token, state] of states)
        if (token !== args.receiptBoundaryToken && state.deadline <= Date.now()) {
          releaseReceiptRefs(state); states.delete(token);
        }
      receiptState = states.get(args.receiptBoundaryToken);
      if (!receiptState) {
        if (states.size >= 64) return result('commit-state-unavailable', { supported: true });
        receiptState = { deadline: args.deadline, hasSend: false, prepared: false, dispatched: false, method: null,
          counters: { modelWrites: 0, readinessChecks: 0, dispatchAttempts: 0, manualIntents: 0 },
          timings: { modelWriteMs: 0, maxModelWriteMs: 0 } };
        states.set(args.receiptBoundaryToken, receiptState);
        createdReceiptState = true;
        scheduleExpiryCleanup(states, args.receiptBoundaryToken, receiptState);
      }
      const prevDeadline = receiptState.deadline;
      receiptState.deadline = Math.max(receiptState.deadline, args.deadline);
      if (receiptState.expiryTimer != null && receiptState.deadline > prevDeadline) {
        scheduleExpiryCleanup(states, args.receiptBoundaryToken, receiptState);
      }
      if (receiptState.dispatched) return result('already-dispatched',
        { supported: true, dispatched: true, method: receiptState.method });
      if (receiptState.manualSubmission) return result('manual-submission',
        { supported: true, manualSubmission: true });
    }

    const visible = element => {
      if (!element?.isConnected || element.closest('[hidden], [inert]')) return false;
      for (let node = element; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.display === 'none' || style.visibility === 'hidden'
            || style.visibility === 'collapse' || style.opacity === '0') return false;
      }
      return document.visibilityState === 'hidden' || element.getClientRects().length > 0
        || element.offsetWidth > 0 || element.offsetHeight > 0;
    };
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
    const overlaySelector = '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open]';
    const sidebarSelector = 'nav, aside, [role="navigation"], [data-testid*="sidebar"]';
    const stopSelector = 'button[data-testid="stop-button"], button[aria-label="Stop streaming"], button[aria-label="Stop generating"], button[aria-label="Stop response"], button[aria-label="\u505c\u6b62\u751f\u6210"], button[aria-label="\u505c\u6b62\u8f93\u51fa"], button[aria-label="\u505c\u6b62\u6d41\u5f0f\u4f20\u8f93"], button[aria-label*="Stop" i], button[aria-label*="\u505c\u6b62" i], button.stop-button';
    const nonSendButtonPattern = /(?:feedback|\u53cd\u9988|stop|\u505c\u6b62|attach|\u9644\u4ef6|upload|\u4e0a\u4f20|mode[- ]?picker|bard-mode-menu|\u5207\u6362\u6a21\u5f0f|voice|mic|dictat|speech|\u8bed\u97f3|\u9ea6\u514b\u98ce|shield|safety|double[- ]?check|verify[- ]?response|\u6838\u5bf9)/i;
    const isExcludedNonSendButton = button => {
      if (!button) return true;
      const aria = button.getAttribute?.('aria-label') || '';
      const tid = button.getAttribute?.('data-testid') || '';
      const testId = button.getAttribute?.('data-test-id') || '';
      const title = button.getAttribute?.('title') || '';
      const tooltip = button.getAttribute?.('mattooltip') || '';
      return nonSendButtonPattern.test(aria) || nonSendButtonPattern.test(tid) || nonSendButtonPattern.test(testId) || nonSendButtonPattern.test(title) || nonSendButtonPattern.test(tooltip) || Boolean(button.matches?.(stopSelector));
    };
    const sendSelector = 'button[data-testid="send-button"], button[data-testid="composer-submit-button"], button[data-testid="composer-send-button"], button[data-testid="fruitjuice-send-button"], button[data-testid*="send" i], button[data-testid*="submit" i], button[aria-label="Send prompt"], button[aria-label="Send message"], button[aria-label="Send"], button[aria-label="Submit"], button[aria-label="\u53d1\u9001\u63d0\u793a"], button[aria-label="\u53d1\u9001\u6d88\u606f"], button[aria-label="\u53d1\u9001"], button[aria-label="\u63d0\u4ea4"], button[aria-label*="Send" i], button[aria-label*="Submit" i], button[aria-label*="\u53d1\u9001" i], button[aria-label*="\u63d0\u4ea4" i], button[title*="Send" i], button[title*="Submit" i], button[title*="\u53d1\u9001" i], button[title*="\u63d0\u4ea4" i], button[type="submit"], button.send-button, button[data-test-id*="send" i], button[mattooltip*="Send" i], button[mattooltip*="\u53d1\u9001" i], [data-test-id="send-button-container"] button, gem-icon-button.send-button button, gem-icon-button.submit button, .send-button-container button';
    const hasVisibleSendOrStop = scope => {
      if (!scope || typeof scope.querySelectorAll !== 'function') return false;
      if ([...scope.querySelectorAll(sendSelector)].some(btn => !isExcludedNonSendButton(btn) && visible(btn))) return true;
      return [...scope.querySelectorAll(stopSelector)].some(visible);
    };
    const hasPrimaryComposerSignal = el => {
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
          if ([...node.querySelectorAll(editorSelector)].filter(visible).length > 1) break;
          if (node.querySelectorAll(turnBoundarySelector).length > 0) break;
          if (hasVisibleSendOrStop(node)) return true;
        }
      }
      return false;
    };
    const hasFixedAncestor = element => {
      for (let node = element?.parentElement; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
        try {
          if (getComputedStyle(node).position === 'fixed') return true;
        } catch {}
      }
      return false;
    };
    const findComposer = () => {
      const rawEditors = [...document.querySelectorAll(editorSelector)];
      const editors = [...new Set(rawEditors.filter(el => !el.closest?.(sidebarSelector) && visible(el)))];
      if (!editors.length) return null;
      let pool = editors.filter(el => !el.closest?.(overlaySelector) && !el.closest?.(sidebarSelector));
      if (!pool.length) return null;
      if (pool.length > 1) {
        const nonTurn = pool.filter(el => !el.closest?.(turnBoundarySelector));
        if (nonTurn.length > 0) pool = nonTurn;
      }
      if (pool.length > 1) {
        const withSignals = pool.filter(hasPrimaryComposerSignal);
        if (withSignals.length > 0) pool = withSignals;
      }
      if (pool.length > 1) {
        const inMain = pool.filter(el => el.closest?.('main'));
        if (inMain.length > 0) pool = inMain;
      }
      if (pool.length > 1) {
        const nonFixed = pool.filter(el => !hasFixedAncestor(el));
        if (nonFixed.length > 0) pool = nonFixed;
      }
      if (pool.length > 1) {
        const activeEl = document.activeElement;
        const activeIndex = activeEl ? pool.findIndex(el => el === activeEl || el.contains?.(activeEl)) : -1;
        if (activeIndex >= 0) pool = [pool[activeIndex]];
      }
      if (pool.length > 1) {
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
      const editor = pool[0];
      const candidateSelectors = ['[data-composer-root]', 'input-area-v2', '.input-area', 'fieldset', 'form', '[data-composer-body]', '[data-composer-footer-responsive]'];
      let composer = null;
      for (const sel of candidateSelectors) {
        const candidate = editor.closest?.(sel);
        if (candidate && candidate !== document.body && candidate !== document.documentElement
            && !candidate.matches?.(turnBoundarySelector) && !candidate.closest?.(turnBoundarySelector)
            && !candidate.querySelectorAll?.(turnBoundarySelector)?.length
            && ([...(candidate.querySelectorAll?.(editorSelector) || [])].filter(visible).length <= 1)) {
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
      const composerHasControl = hasVisibleSendOrStop(composer);
      if (composer && !isNamedComposerContainer(composer)) {
        let wrapper = composer.parentElement;
        for (let step = 0; step < 6 && wrapper; step++, wrapper = wrapper.parentElement) {
          const tag = wrapper.tagName?.toUpperCase?.() || '';
          if (!wrapper.isConnected || wrapper === document.body || wrapper === document.documentElement
              || ['MAIN', 'HEADER', 'NAV', 'ASIDE'].includes(tag)
              || wrapper.matches?.(turnBoundarySelector) || wrapper.closest?.(turnBoundarySelector)
              || wrapper.closest?.(sidebarSelector) || wrapper.closest?.(overlaySelector)
              || !visible(wrapper)) break;
          if (typeof wrapper.querySelectorAll === 'function') {
            if ([...wrapper.querySelectorAll(editorSelector)].filter(visible).length > 1) break;
            if (wrapper.querySelectorAll(turnBoundarySelector).length > 0) break;
            if (isNamedComposerContainer(wrapper)
                || wrapper.querySelectorAll('[data-composer-footer-responsive]').length > 0
                || (!composerHasControl && hasVisibleSendOrStop(wrapper))) {
              composer = wrapper;
              break;
            }
          }
        }
      }
      if (!composer || composer === document.body || composer === document.documentElement
          || composer === editor || !composer.contains(editor) || !visible(composer)) return null;
      return { editor, composer };
    };
    const binding = findComposer();
    observations.composerPresent = Boolean(binding);
    if (!binding) return result('composer-unavailable');
    const { editor, composer } = binding;
    // Tiptap's Editor.createView stores its owner at view.dom.editor. Check
    // that first, then accept a wrapper-attached view on view.dom.pmViewDesc.
    // https://github.com/ueberdosis/tiptap/blob/main/packages/core/src/Editor.ts
    const isValidView = (el, candidate) => Boolean(
      candidate && candidate.dom === el && !candidate.isDestroyed
      && typeof candidate.dispatch === 'function'
      && typeof candidate.state?.schema?.nodes?.paragraph?.create === 'function'
      && typeof candidate.state.schema.text === 'function'
      && typeof el?.focus === 'function'
    );
    const resolveProseMirrorView = el => {
      const tiptapOwner = el?.editor;
      const tiptapView = tiptapOwner?.view;
      if (isValidView(el, tiptapView)) return { kind: 'tiptap', owner: tiptapOwner, view: tiptapView, dom: el, isDescendant: false };
      const pmView = el?.pmViewDesc?.view;
      if (isValidView(el, pmView)) return { kind: 'prosemirror', owner: null, view: pmView, dom: el, isDescendant: false };
      if (el?.editor == null && el?.pmViewDesc == null && typeof el?.focus === 'function') {
        const seen = new Set();
        const matches = [];
        const rawCandidates = [
          ...(el?.querySelectorAll?.('.ProseMirror') || []),
          ...(el?.children || []),
        ];
        for (const cand of rawCandidates) {
          if (!cand || seen.has(cand)) continue;
          seen.add(cand);
          if (cand === el || !el.contains?.(cand)) continue;
          if (!cand.isConnected || !cand.isContentEditable || !visible(cand)) continue;
          if (cand.closest?.('[contenteditable="false"], [inert], [hidden], [aria-disabled="true"]')) continue;
          if (cand.closest?.(overlaySelector) || cand.closest?.(turnBoundarySelector)) continue;
          const descView = cand?.pmViewDesc?.view;
          if (isValidView(cand, descView)) matches.push({ dom: cand, view: descView });
        }
        if (matches.length === 1) {
          return { kind: 'prosemirror', owner: null, view: matches[0].view, dom: matches[0].dom, isDescendant: true };
        }
      }
      return null;
    };
    const matchesResolvedView = (el, resolved) => {
      if (!resolved || resolved.view?.isDestroyed) return false;
      if (resolved.kind === 'tiptap') {
        return Boolean(el?.editor === resolved.owner && resolved.owner?.view === resolved.view && resolved.view.dom === el);
      }
      if (resolved.isDescendant) {
        return Boolean(
          el?.editor == null && el?.pmViewDesc == null
          && resolved.dom && resolved.dom !== el && el?.contains?.(resolved.dom)
          && resolved.dom.isConnected && resolved.dom.isContentEditable && visible(resolved.dom)
          && !resolved.dom.closest?.('[contenteditable="false"], [inert], [hidden], [aria-disabled="true"]')
          && !resolved.dom.closest?.(overlaySelector) && !resolved.dom.closest?.(turnBoundarySelector)
          && resolved.dom?.pmViewDesc?.view === resolved.view
          && resolved.view.dom === resolved.dom
        );
      }
      return Boolean(el?.pmViewDesc?.view === resolved.view && resolved.view.dom === el);
    };
    const resolvedView = resolveProseMirrorView(editor);
    if (!resolvedView) {
      if (createdReceiptState && receiptState && !receiptState.prepared && !receiptState.dispatched && !receiptState.manualSubmission) {
        releaseReceiptRefs(receiptState);
        receiptStates?.delete(args.receiptBoundaryToken);
      }
      observations.modelCommitKind = 'unsupported';
      return result('unsupported-view', { modelCommitKind: 'unsupported', reasonDetail: 'no-prosemirror-view' });
    }
    const { view } = resolvedView;
    observations.modelCommitKind = resolvedView.kind;
    const attachmentSelector = '[data-testid*="attachment"], [data-file-id], button[aria-label^="Remove file"], button[aria-label^="Remove attachment"], button[aria-label^="\u79fb\u9664\u6587\u4ef6"], button[aria-label^="\u5220\u9664\u9644\u4ef6"]';
    const guard = () => {
      const pageFailure = pageGuard();
      if (pageFailure) return pageFailure;
      const current = findComposer();
      if (current?.editor !== editor || current.composer !== composer) return 'composer-changed';
      if (!matchesResolvedView(editor, resolvedView)) return 'view-changed';
      if (!editor.isContentEditable || editor.disabled || editor.readOnly || view.editable !== true
          || editor.closest('[aria-disabled="true"], [inert]')) return 'not-editable';
      if ([...composer.querySelectorAll(attachmentSelector)].some(visible)
          || [...composer.querySelectorAll('input[type="file"]')].some(input => input.files?.length)) {
        return 'attachments';
      }
      observations.busy = [...composer.querySelectorAll(stopSelector)].some(visible);
      if (observations.busy) return 'busy';
      return null;
    };
    const initialFailure = guard();
    if (initialFailure) return result(initialFailure);
    // A present but disabled Send is not permission to fall back to a keyboard
    // event. Controlled frameworks may enable it in their next render.
    const dotFooterNonSendPattern = /(?:attach|upload|add|plus|voice|mic|dictat|speech|audio|stop|pause|resume|cancel|close|feedback|model|tool|search|reason|think|canvas|image|photo|camera|file|menu|more|option|setting|\u9644\u4ef6|\u4e0a\u4f20|\u6dfb\u52a0|\u8bed\u97f3|\u9ea6\u514b\u98ce|\u505c\u6b62|\u6682\u505c|\u7ee7\u7eed|\u53d6\u6d88|\u5173\u95ed|\u53cd\u9988|\u6a21\u578b|\u5de5\u5177|\u641c\u7d22|\u601d\u8003|\u83dc\u5355|\u66f4\u591a|\u8bbe\u7f6e)/i;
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
    const findDotFooterFallbackSendButtons = scope => {
      if (!isDot || !scope) return [];
      const footer = scope.matches?.('[data-composer-footer-responsive]')
        ? scope
        : scope.querySelector?.('[data-composer-footer-responsive]');
      if (!footer) return [];
      const visibleBtns = [...footer.querySelectorAll('button')].filter(btn => scope.contains(btn) && visible(btn));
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
    const sendControls = () => {
      let controls = [...new Set([...composer.querySelectorAll(sendSelector)]
        .filter(button => composer.contains(button) && !isExcludedNonSendButton(button) && visible(button)))];
      if (!controls.length) controls = findDotFooterFallbackSendButtons(composer);
      observations.sendPresent = controls.length > 0;
      if (controls.length && receiptState) receiptState.hasSend = true;
      return controls;
    };
    const isMdcDisabled = button => {
      if (!button) return false;
      if (button.classList?.contains?.('mat-mdc-button-disabled') || button.classList?.contains?.('gem-button-disabled')) return true;
      const ancestor = button.closest?.('.mat-mdc-button-disabled, .gem-button-disabled');
      return Boolean(ancestor && (ancestor.classList?.contains?.('mat-mdc-button-disabled') || ancestor.classList?.contains?.('gem-button-disabled')));
    };
    const enabledSend = button => !button.disabled && button.getAttribute('aria-disabled') !== 'true'
      && !isMdcDisabled(button)
      && !button.closest('[aria-disabled="true"], [inert]');
    const readiness = () => {
      if (receiptState) receiptState.counters.readinessChecks++;
      if (sendMethod === 'ctrl-enter') return 'ready';
      const controls = sendControls();
      const sends = controls.filter(enabledSend);
      observations.sendEnabled = sends.length === 1;
      if (sends.length > 1) return 'send-ambiguous';
      if (sends.length === 1) return 'ready';
      if (controls.length) return 'waiting-send';
      return args.requireButton === true || initiallyHasSend ? 'waiting-send' : sendMethod === 'button' ? 'send-unavailable' : 'ready';
    };
    const initiallyHasSend = sendControls().length > 0 || receiptState?.hasSend === true;
    const logicalText = doc => doc.textBetween(0, doc.content.size, '\n', '\n');
    if (receiptState && receiptState.manualEditor !== editor) {
      receiptState.releaseManualObserver?.();
      receiptState.releaseManualObserver = null;
    }
    if (receiptState && !receiptState.releaseManualObserver) {
      // A real user Send takes over this prepared delivery. Never refill the
      // cleared composer while its new history receipt is still being observed.
      const manualIntent = event => {
        if (!event.isTrusted || !receiptState.counters.modelWrites || receiptState.dispatched || receiptState.manualSubmission) return;
        // A trusted click can occur between a form remount and the queued
        // preparation's rebind. Fence that queued write from the current view.
        const currentBinding = findComposer();
        const currentEditor = currentBinding?.editor;
        const currentComposer = currentBinding?.composer;
        const currentResolved = resolveProseMirrorView(currentEditor);
        if (!matchesResolvedView(currentEditor, currentResolved)) return;
        if (!sameLocation() || (isDot && identity() !== boundIdentity)) return;
        const target = event.target instanceof Element ? event.target : event.target?.parentElement;
        const explicitBtn = target?.closest(sendSelector);
        const closestBtn = target?.closest('button');
        const button = (explicitBtn && !isExcludedNonSendButton(explicitBtn))
          ? explicitBtn
          : (closestBtn && findDotFooterFallbackSendButtons(currentComposer).includes(closestBtn) ? closestBtn : null);
        const click = event.type === 'click' && button && currentComposer.contains(button) && enabledSend(button);
        const enter = event.type === 'keydown' && (target === currentEditor || currentEditor.contains(target)) && event.key === 'Enter'
          && !event.shiftKey && !event.altKey && !event.isComposing && event.keyCode !== 229 && !event.defaultPrevented
          && (!isDot || event.ctrlKey || event.metaKey);
        if (!click && !enter) return;
        receiptState.manualSubmission = true;
        receiptState.counters.manualIntents++;
        releaseReceiptRefs(receiptState);
      };
      for (const type of ['click', 'keydown']) document.addEventListener(type, manualIntent, true);
      receiptState.releaseManualObserver = () => {
        for (const type of ['click', 'keydown']) document.removeEventListener(type, manualIntent, true);
      };
      receiptState.manualEditor = editor;
      scheduleExpiryCleanup(receiptStates, args.receiptBoundaryToken, receiptState);
    }
    const samePreparedBinding = receiptState?.prepared === true && receiptState.preparedEditor === editor
      && receiptState.preparedComposer === composer && receiptState.preparedView === view;
    if (phase === 'observe') {
      supported = true;
      // Observation cannot activate a replacement view. Let the caller retry
      // known-unsubmitted preparation instead of waiting on its stale binding.
      if (receiptState?.prepared && !samePreparedBinding) return result('composer-changed', { hasSend: initiallyHasSend });
      return result(readiness(), { hasSend: initiallyHasSend });
    }
    const writeModel = transaction => {
      const started = performance.now();
      try { view.dispatch(transaction); }
      finally {
        if (receiptState) {
          const duration = Math.max(0, performance.now() - started);
          receiptState.counters.modelWrites++;
          receiptState.timings.modelWriteMs += duration;
          receiptState.timings.maxModelWriteMs = Math.max(receiptState.timings.maxModelWriteMs, duration);
        }
      }
    };
    const prepare = state => {
      const paragraphs = prompt.split('\n').map(line =>
        state.schema.nodes.paragraph.create(null, line ? state.schema.text(line) : undefined));
      const transaction = state.tr.replaceWith(0, state.doc.content.size, paragraphs);
      transaction.doc.check();
      if (logicalText(transaction.doc) !== prompt) throw new Error('unsupported-document');
      return transaction;
    };
    const deferModelWrite = () => {
      receiptState.modelBackoffMs = Math.min(10_000, Math.max(300, (receiptState.modelBackoffMs || 150) * 2));
      receiptState.nextModelWriteAt = Date.now() + receiptState.modelBackoffMs;
    };
    let failure;
    let preparationApplied = samePreparedBinding;
    let preparedPayload = prompt;
    const adoptPreparedModel = () => {
      if (args.persistentDelivery !== true || !preparationApplied) return false;
      const current = logicalText(view.state.doc);
      if (!current.trim()) return false;
      preparedPayload = current;
      return true;
    };
    // After preparation, don't restart the framework's delayed activation by
    // redundantly dispatching the same model. Persistent delivery adopts its
    // changed nonempty model only after a real preparation of this binding.
    const repeatsPreparedModel = phase === 'prepare' && samePreparedBinding;
    const retainsPreparedModel = args.persistentDelivery === true && samePreparedBinding
      && logicalText(view.state.doc).trim();
    if (!retainsPreparedModel && ((!repeatsPreparedModel && args.phase !== 'commit') || logicalText(view.state.doc) !== prompt)) {
      const state = view.state;
      let transaction = prepare(state);
      supported = true;
      if (receiptState?.nextModelWriteAt > Date.now()) return result('composer-unstable');
      if (view.state !== state) transaction = prepare(view.state);
      failure = guard();
      if (failure) return result(failure);
      const beforeWrite = view.state;
      const beforeText = logicalText(beforeWrite.doc);
      writeModel(transaction);
      const writtenText = logicalText(view.state.doc);
      preparationApplied ||= writtenText === prompt || (view.state !== beforeWrite && writtenText !== beforeText);
      failure = guard();
      if (failure) return result(failure);
      if (args.phase !== 'commit') {
        const targetDom = resolvedView.dom || editor;
        targetDom.focus({ preventScroll: true });
        failure = guard();
        if (failure) return result(failure);
        for (const type of ['input', 'change']) {
          targetDom.dispatchEvent(new Event(type, { bubbles: true, composed: true }));
          failure = guard();
          if (failure) return result(failure);
        }
      }
    }
    supported = true;

    // Page-controlled content changes do not veto the send. Reassert once from
    // the current public model, without another event/settling cycle or a loop.
    if (logicalText(view.state.doc) !== prompt && !adoptPreparedModel()) {
      if (receiptState && receiptState.counters.modelWrites >= 2) {
        deferModelWrite();
        return result('composer-unstable');
      }
      const correction = prepare(view.state);
      failure = guard();
      if (failure) return result(failure);
      writeModel(correction);
    }
    const committedGuard = () => guard()
      || (logicalText(view.state.doc) !== preparedPayload ? 'model-not-synchronous' : null);
    failure = committedGuard();
    if (failure === 'model-not-synchronous' && receiptState?.counters.modelWrites >= 2) {
      deferModelWrite();
      return result('composer-unstable');
    }
    if (failure) return result(failure);
    if (phase === 'prepare') {
      if (receiptState) {
        Object.assign(receiptState, {
          prepared: true, preparedEditor: editor, preparedComposer: composer, preparedView: view,
        });
        scheduleExpiryCleanup(receiptStates, args.receiptBoundaryToken, receiptState);
      }
      return result('prepared', { hasSend: initiallyHasSend || sendControls().length > 0 });
    }

    // Exact known Send identifiers only, never a page-wide or generic control.
    const ready = readiness();
    if (ready !== 'ready') return result(ready);
    if (args.receiptBoundaryToken) {
      // The isolated adapter snapshots history synchronously, after all model
      // corrections and without another worker/message round trip before send.
      const boundary = new Event('agent-continue-receipt-' + args.receiptBoundaryToken,
        { bubbles: true, cancelable: true });
      if (editor.dispatchEvent(boundary)) return result('receipt-unavailable');
      const currentReady = readiness();
      if (currentReady !== 'ready') return result(currentReady);
    }
    const sends = sendMethod === 'ctrl-enter' ? [] : sendControls().filter(enabledSend);
    failure = committedGuard();
    if (failure) return result(failure);
    if (sends.length === 1) {
      method = 'button';
      dispatched = true;
      if (receiptState) {
        Object.assign(receiptState, { dispatched, method }); receiptState.counters.dispatchAttempts++;
        releaseReceiptRefs(receiptState);
      }
      sends[0].click();
    } else {
      const ctrlKey = sendMethod === 'ctrl-enter' || isDot;
      const init = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13,
        ctrlKey, metaKey: false, altKey: false, shiftKey: false,
        bubbles: true, cancelable: true, composed: true, view: window };
      const down = new KeyboardEvent('keydown', init);
      const up = new KeyboardEvent('keyup', init);
      failure = committedGuard();
      if (failure) return result(failure);
      method = ctrlKey ? 'ctrl-enter' : 'enter';
      dispatched = true;
      if (receiptState) {
        Object.assign(receiptState, { dispatched, method }); receiptState.counters.dispatchAttempts++;
        releaseReceiptRefs(receiptState);
      }
      const targetDom = resolvedView.dom || editor;
      targetDom.dispatchEvent(down);
      targetDom.dispatchEvent(up);
    }
    return result('dispatched');
  } catch {
    // Once dispatch was attempted, even an exception must never invite fallback.
    const code = dispatched ? 'dispatch-error' : supported ? 'commit-error' : 'unsupported-view';
    if (code === 'unsupported-view') {
      if (createdReceiptState && receiptState && !receiptState.prepared && !receiptState.dispatched && !receiptState.manualSubmission) {
        releaseReceiptRefs(receiptState);
        receiptStates?.delete(args.receiptBoundaryToken);
      }
      observations.modelCommitKind ||= 'unsupported';
      return result(code, { modelCommitKind: observations.modelCommitKind });
    }
    return result(code);
  }
}
