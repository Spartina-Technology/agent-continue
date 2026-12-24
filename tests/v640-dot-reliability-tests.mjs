import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import { editorCommit } from '../editor-commit.js';

const wsRoot = new URL('../', import.meta.url);
const adapterSource = readFileSync(new URL('adapter.js', wsRoot), 'utf8');
const contentSource = readFileSync(new URL('content.js', wsRoot), 'utf8');

function extractSlice(source, startMarker, endMarker) {
  const i = source.indexOf(startMarker);
  assert.ok(i >= 0, `Missing start marker: ${startMarker}`);
  const j = source.indexOf(endMarker, i);
  assert.ok(j > i, `Missing end marker: ${endMarker}`);
  return source.slice(i, j);
}

// ---------------------------------------------------------------------------
// 1. adapter.js: bounded confirmSubmission() even when unlimitedReadiness=true
// ---------------------------------------------------------------------------

function makeConfirmSubmissionHarness(opts = {}) {
  let now = opts.startAt ?? 1_000_000;
  let waitCalls = 0;
  const waitedDelays = [];
  let stopVisible = opts.stopVisible ?? false;
  let streamingCheckCalls = 0;
  const metrics = {
    counters: { receiptChecks: 0, authorizationChecks: 0, transportErrors: 0 },
    observations: { receiptFound: false, receiptNew: false, receiptMatched: false, busy: false },
  };
  const body = extractSlice(adapterSource, 'const confirmSubmission = async () => {', '\n  let caughtError = null;');
  const fn = vm.runInNewContext(
    `(async (ctx) => {
      const { args, metrics, progress, result, samePage, stillAllowed, lastMessageNode, messageNodes, messageKey, modernMessageKey, plainDraft, turnTextOf, matchesReceipt, normalizeRenderedPayload, clean, hasVisibleMainMatch, stopSelector, document, currentOverlayScope, beforeMessages, beforeKeys, history, wait, Date, Math, Number, Boolean, WeakMap, Promise, setTimeout, chrome, revoked, manualPending, submitted, prompt, preparedText, useKeyboardOnly, isDot, isGemini, isClaude, waitCancelled } = ctx;
      ${body}
      return confirmSubmission();
    })`,
    {}
  );
  const ctx = {
    args: {
      unlimitedReadiness: true,
      runDeadline: now + 3_600_000,
      runId: 'run-1',
      ...opts.args,
    },
    metrics,
    progress: () => {},
    result: (status, message, diagnosticCode) => ({ status, message, diagnosticCode }),
    samePage: () => true,
    stillAllowed: async () => true,
    lastMessageNode: () => opts.lastNode ?? null,
    messageNodes: () => [],
    messageKey: () => null,
    modernMessageKey: () => null,
    plainDraft: () => opts.receiptText ?? null,
    turnTextOf: () => opts.receiptText ?? null,
    matchesReceipt: () => Boolean(opts.matched),
    normalizeRenderedPayload: s => String(s ?? ''),
    clean: s => String(s ?? '').trim(),
    hasVisibleMainMatch: () => {
      streamingCheckCalls++;
      return typeof stopVisible === 'function' ? Boolean(stopVisible(now)) : Boolean(stopVisible);
    },
    stopSelector: 'button[data-testid="stop-button"]',
    document: {},
    currentOverlayScope: () => () => false,
    beforeMessages: new Set(),
    beforeKeys: new Set(),
    history: { beforeLastUserText: '', beforeTotalUserCount: 0, beforeUserCount: 0 },
    wait: async ms => {
      waitCalls++;
      waitedDelays.push(ms);
      if (opts.onWait) opts.onWait(ms, waitCalls, t => { now = t; }, v => { stopVisible = v; });
      else now += ms;
    },
    Date: { now: () => now },
    Math,
    Number,
    Boolean,
    WeakMap,
    Promise,
    setTimeout,
    chrome: { runtime: { sendMessage: async () => ({ ok: true, allowed: true }) } },
    revoked: false,
    manualPending: false,
    submitted: true,
    prompt: 'hello',
    preparedText: 'hello',
    useKeyboardOnly: false,
    isDot: true,
    isGemini: false,
    isClaude: false,
    waitCancelled: {},
  };
  return {
    run: () => fn(ctx),
    metrics,
    getWaitCalls: () => waitCalls,
    getWaitedDelays: () => waitedDelays,
    getStreamingCheckCalls: () => streamingCheckCalls,
    getNow: () => now,
  };
}

test('confirmSubmission enforces default 90s idle timeout when unlimitedReadiness=true without touching busy', async () => {
  const h = makeConfirmSubmissionHarness({ stopVisible: false });
  const res = await h.run();
  assert.equal(res.status, 'unknown');
  assert.equal(res.diagnosticCode, 'receipt-timeout');
  assert.equal(h.metrics.observations.busy, false);
  assert.ok(h.getNow() - 1_000_000 >= 90_000);
  assert.ok(h.getNow() - 1_000_000 < 92_000);
  assert.ok(h.getStreamingCheckCalls() >= 1);
});

test('confirmSubmission keeps waiting while pure read-only streaming is active until hard timeout 180s', async () => {
  const h = makeConfirmSubmissionHarness({ stopVisible: true });
  const res = await h.run();
  assert.equal(res.status, 'unknown');
  assert.equal(res.diagnosticCode, 'receipt-timeout');
  assert.equal(h.metrics.observations.busy, false);
  assert.ok(h.getNow() - 1_000_000 >= 180_000);
  assert.ok(h.getNow() - 1_000_000 < 182_000);
});

test('confirmSubmission respects clamped timeout overrides and checks before await wait()', async () => {
  // Too-small override clamps to 1000ms and exits before waiting again past deadline
  const h = makeConfirmSubmissionHarness({
    args: { receiptHardTimeoutMs: 50, receiptIdleTimeoutMs: 50 },
    stopVisible: false,
  });
  const res = await h.run();
  assert.equal(res.status, 'unknown');
  assert.equal(res.diagnosticCode, 'receipt-timeout');
  assert.ok(h.getNow() - 1_000_000 >= 1_000);
  assert.ok(h.getNow() - 1_000_000 <= 1_200);
});

test('confirmSubmission skips stopSelector query when isTakeoverReply=true', async () => {
  const h = makeConfirmSubmissionHarness({
    args: { isTakeoverReply: true, receiptIdleTimeoutMs: 2_000, receiptHardTimeoutMs: 5_000 },
    stopVisible: true,
  });
  const res = await h.run();
  assert.equal(res.status, 'unknown');
  assert.equal(res.diagnosticCode, 'receipt-timeout');
  assert.equal(h.getStreamingCheckCalls(), 0);
});

// ---------------------------------------------------------------------------
// 2. adapter.js: fast pre-html start, hidden bailout, safe empty-draft fallback
// ---------------------------------------------------------------------------

test('adapter.js preserves chunkSize=1000 baseline, boosts empty Dot pre-html to 8000, and guards hidden bailout', () => {
  assert.ok(adapterSource.includes('let chunkSize = 1000;'));
  assert.ok(adapterSource.includes("batchMode === 'pre-html' && !allowProbeFallback && previousPlainText === '' && args.persistentDelivery === true"));
  assert.ok(adapterSource.includes('chunkSize = Math.max(chunkSize, 8000);'));
  assert.ok(adapterSource.includes('let consecutiveSlowBatchChunks = 0;'));
  assert.ok(adapterSource.includes("document.visibilityState === 'hidden'"));
  assert.ok(adapterSource.includes('consecutiveSlowBatchChunks >= 2'));
});

test('adapter.js safe one-shot plain-text fallback only runs when draft is empty or unchanged (zero destructive deletes)', () => {
  const catchSlice = extractSlice(adapterSource, 'const insertChunkedText = async () => {', 'if (editor instanceof HTMLTextAreaElement)');
  assert.ok(catchSlice.includes('currentDraftAfterBatchFail === \'\''));
  assert.ok(catchSlice.includes('currentDraftAfterBatchFail === lastBatchPreviousPlainText'));
  assert.ok(catchSlice.includes("metrics.observations.batchSkipReason = 'mismatch-fallback'"));
  assert.ok(catchSlice.includes("metrics.observations.batchMode = 'none'"));
  assert.ok(!catchSlice.includes("execCommand('delete'"), 'safe fallback must never issue delete');
});

// ---------------------------------------------------------------------------
// 3. adapter.js: prose/code-block oauth-or-login false-positive fix
// ---------------------------------------------------------------------------

function compileImperativeAuthPattern() {
  const match = adapterSource.match(/const imperativeAuthPattern = (\/.*\/[a-z]*);/);
  assert.ok(match, 'imperativeAuthPattern not found in adapter.js');
  return vm.runInNewContext(match[1]);
}

test('imperativeAuthPattern ignores technical prose discussing OAuth/login but catches real EN/ZH auth requests', () => {
  const re = compileImperativeAuthPattern();
  const nonCodeCheck = extractSlice(adapterSource, 'const last = lastMessageNode(\'assistant\', scope);', 'const generationErrorPattern =');
  assert.ok(nonCodeCheck.includes('extractNonCodeText(last, 16384)'));
  assert.ok(nonCodeCheck.includes('imperativeAuthPattern.test(bodyText)'));

  // False positives MUST NOT match
  for (const prose of [
    'We refactored the OAuth callback handler and added unit tests for login redirects.',
    'The sign-in flow uses PKCE and stores tokens in memory.',
    '本次更新修复了登录态刷新时的竞态条件。',
    '文档里补充了 OAuth 回调地址的说明。',
  ]) {
    assert.equal(re.test(prose), false, `Should NOT trigger oauth-or-login on prose: ${prose}`);
  }

  // Real auth requests MUST match (zero fall-through to takeover-needed)
  for (const prompt of [
    'Please complete the OAuth sign-in in the browser window.',
    'Please manually log in to your account to continue.',
    'I need you to authorize the GitHub app before I can push.',
    'I am asking you to connect your account.',
    'Your session has expired.',
    'This step requires account linking.',
    '请先完成登录授权后再继续。',
    '需要您手动重新授权 OAuth。',
    '请去绑定账号。',
    '会话已过期',
    '需要重新登录',
  ]) {
    assert.equal(re.test(prompt), true, `MUST trigger oauth-or-login on: ${prompt}`);
  }
});

// ---------------------------------------------------------------------------
// 4. editor-commit.js: safe step (3) descendant .ProseMirror / child pmViewDesc
// ---------------------------------------------------------------------------

function makeDescendantFixture(opts = {}) {
  const events = [];
  const pmEvents = [];
  const clicks = [];
  let focusTarget = null;

  const makeStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1', position: 'static' });
  const makeNode = (init = {}) => ({
    tagName: init.tagName || 'DIV',
    isConnected: init.isConnected ?? true,
    isContentEditable: init.isContentEditable ?? true,
    disabled: false,
    readOnly: false,
    id: init.id || '',
    attributes: { ...(init.attributes || {}) },
    children: init.children || [],
    parentElement: init.parentElement || null,
    getAttribute(n) { return this.attributes[n] ?? null; },
    hasAttribute(n) { return n in this.attributes; },
    matches(sel) {
      if (sel.includes('[contenteditable="true"]') && this.isContentEditable) return true;
      if (sel.includes('send-button') && this.attributes['data-testid'] === 'send-button') return true;
      return false;
    },
    closest() { return null; },
    contains(other) {
      let cur = other;
      while (cur) { if (cur === this) return true; cur = cur.parentElement; }
      return false;
    },
    querySelectorAll(sel) {
      if (sel === '.ProseMirror') return init.proseMirrorMatches || [];
      if (sel.includes('send-button')) return init.sendButtons || [];
      return [];
    },
    querySelector() { return null; },
    getClientRects() { return [{ width: 100, height: 40 }]; },
    getBoundingClientRect() { return { top: 100, left: 0, width: 100, height: 40 }; },
    offsetWidth: 100,
    offsetHeight: 40,
    focus() { focusTarget = this; },
    dispatchEvent(ev) {
      if (this === pmChild) pmEvents.push(ev.type);
      else events.push(ev.type);
      if (ev.type.startsWith('agent-continue-receipt-')) return false;
      return true;
    },
    click() { clicks.push(this); },
    ...init.extra,
  });

  const docFromText = text => ({
    content: { size: text.length },
    textBetween: () => text,
  });
  let currentText = '';
  const schema = {
    nodes: { paragraph: { create: (_a, content) => ({ text: content?.text || '' }) } },
    text: t => ({ text: t }),
  };

  const pmChild = makeNode({
    isContentEditable: opts.childEditable ?? true,
    isConnected: opts.childConnected ?? true,
    attributes: { class: 'ProseMirror' },
  });
  const pmView = {
    dom: pmChild,
    isDestroyed: false,
    editable: true,
    state: {
      doc: docFromText(''),
      schema,
      tr: {
        replaceWith(_f, _t, paragraphs) {
          const next = paragraphs.map(p => p.text).join('\n');
          return { doc: { ...docFromText(next), check() {} }, _next: next };
        },
      },
    },
    dispatch(tr) {
      currentText = tr._next;
      pmView.state = { ...pmView.state, doc: docFromText(currentText) };
    },
  };
  if (opts.attachView !== false) pmChild.pmViewDesc = { view: pmView };

  const editor = makeNode({
    attributes: { 'data-composer-markdown': 'true', role: 'textbox' },
    children: opts.children ?? [pmChild],
    proseMirrorMatches: opts.proseMirrorMatches ?? [pmChild],
  });
  pmChild.parentElement = editor;
  if (opts.invalidOwner) editor.editor = { view: null };
  if (opts.invalidPmViewDesc) editor.pmViewDesc = { view: null };

  const sendBtn = makeNode({
    tagName: 'BUTTON',
    attributes: { 'data-testid': 'send-button', 'aria-label': 'Send' },
  });
  const composer = makeNode({
    attributes: { 'data-composer-root': '' },
    children: [editor, sendBtn],
    sendButtons: opts.sendButtons ?? [sendBtn],
  });
  editor.parentElement = composer;
  sendBtn.parentElement = composer;

  const row = { getAttribute: n => n === 'data-message-id' ? 'msg-1' : null, querySelector: () => null };
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevLoc = globalThis.location;
  const prevGCS = globalThis.getComputedStyle;
  const prevPerf = globalThis.performance;
  const prevEvent = globalThis.Event;
  const prevKE = globalThis.KeyboardEvent;
  const prevEl = globalThis.Element;

  const install = () => {
    globalThis.document = {
      hidden: false,
      visibilityState: 'visible',
      body: {},
      documentElement: {},
      activeElement: null,
      addEventListener() {},
      removeEventListener() {},
      querySelectorAll(sel) {
        if (sel.includes('data-message-author-role')) return [row];
        if (sel.includes('data-composer-input')) return [editor];
        return [];
      },
    };
    globalThis.window = { addEventListener() {}, removeEventListener() {} };
    globalThis.location = { href: 'https://chatgpt.com/dots/test' };
    globalThis.getComputedStyle = makeStyle;
    globalThis.performance = { now: () => 1 };
    globalThis.Event = class Event { constructor(type, i) { this.type = type; Object.assign(this, i); } };
    globalThis.KeyboardEvent = class KeyboardEvent { constructor(type, i) { this.type = type; Object.assign(this, i); } };
    globalThis.Element = class Element {};
  };
  const restore = () => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.location = prevLoc;
    globalThis.getComputedStyle = prevGCS;
    globalThis.performance = prevPerf;
    globalThis.Event = prevEvent;
    globalThis.KeyboardEvent = prevKE;
    globalThis.Element = prevEl;
  };
  return {
    editor,
    pmChild,
    pmView,
    composer,
    events,
    pmEvents,
    clicks,
    getFocusTarget: () => focusTarget,
    run(extraArgs = {}) {
      install();
      try {
        return editorCommit({
          expectedUrl: 'https://chatgpt.com/dots/test',
          targetIdentity: 'msg-1',
          prompt: 'hello world',
          deadline: Date.now() + 10_000,
          receiptBoundaryToken: randomUUID(),
          ...extraArgs,
        });
      } finally {
        restore();
      }
    },
  };
}

test('editorCommit step (3) discovers unique visible descendant .ProseMirror pmViewDesc.view and dispatches events on it', () => {
  const f = makeDescendantFixture({ sendButtons: [] });
  const prep = f.run({ phase: 'prepare', sendMethod: 'ctrl-enter' });
  assert.equal(prep.code, 'prepared');
  assert.equal(prep.diagnosticProgress.observations.modelCommitKind, 'prosemirror');
  assert.equal(f.getFocusTarget(), f.pmChild);
  assert.deepEqual(f.pmEvents, ['input', 'change']);
  assert.deepEqual(f.events, []);
});

test('editorCommit step (3) does NOT bypass invalid el.editor or el.pmViewDesc owner pinning', () => {
  const f1 = makeDescendantFixture({ invalidOwner: true });
  assert.equal(f1.run().code, 'unsupported-view');
  const f2 = makeDescendantFixture({ invalidPmViewDesc: true });
  assert.equal(f2.run().code, 'unsupported-view');
});

test('editorCommit step (3) rejects ambiguous multiple descendant views', () => {
  const f = makeDescendantFixture();
  const second = { ...f.pmChild, pmViewDesc: { view: { ...f.pmView } } };
  second.pmViewDesc.view.dom = second;
  f.editor.children.push(second);
  const origQSA = f.editor.querySelectorAll.bind(f.editor);
  f.editor.querySelectorAll = sel => sel === '.ProseMirror' ? [f.pmChild, second] : origQSA(sel);
  assert.equal(f.run().code, 'unsupported-view');
});

// ---------------------------------------------------------------------------
// 5. content.js: heavy-page minScanGapMs cap & safe <main> turn scoping
// ---------------------------------------------------------------------------

test('content.js raises minScanGapMs cap only when lastScanDurationMs > 50 and keeps MO filtering & document-scoped controls', () => {
  assert.ok(contentSource.includes('const maxGap = isHidden ? 60000 : 30000;'));
  assert.ok(contentSource.includes('return lastScanDurationMs > 50 ? Math.min(maxGap, Math.max(baseGap, Math.round(lastScanDurationMs * 40))) : baseGap;'));
  assert.ok(!contentSource.includes('records.length > 128'), 'must not bypass MO noise filtering');

  // Verify getAllControlNodes stays document-scoped
  const ctrlSlice = extractSlice(contentSource, 'function getAllControlNodes(', 'function getVisibleDialogs(');
  assert.ok(ctrlSlice.includes('document.querySelectorAll(allControlsSelector)'));

  // Verify getAssistantScanNodes checks <main> only when it contains matching turns
  const scanSlice = extractSlice(contentSource, 'function getAssistantScanNodes(', 'function getAllControlNodes(');
  assert.ok(scanSlice.includes("document.querySelector('main')"));
  assert.ok(scanSlice.includes('mainRaw && mainRaw.length > 0'));
  assert.ok(scanSlice.includes('document.querySelectorAll(assistantTurnScanSelector)'));
});
