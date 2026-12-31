import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { editorCommit } from '../editor-commit.js';
import { pageAction } from '../adapter.js';
import { isSameSessionUrlPromotion } from '../config.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readFile = name => fs.readFileSync(path.join(root, name), 'utf8');
const bgUrl = pathToFileURL(path.join(root, 'background.js')).href;
let bgSeq = 0;

const copy = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitUntil(pred, label, timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = pred();
    if (val) return val;
    await delay(10);
  }
  throw new Error('Timed out waiting for: ' + label);
}

async function createBgHarness(options = {}) {
  const state = {
    local: copy(options.local || {}),
    session: copy(options.session || {}),
    tabs: copy(options.tabs || [
      { id: 1, url: 'https://gemini.google.com/u/6/agent', title: '', active: true, discarded: false, frozen: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true },
    ]),
    alarms: new Map(),
    badge: { text: '', color: '', title: '' },
    tabMessages: [],
    reloads: [],
    executeCalls: [],
  };
  const listeners = {
    onMessage: [],
    onAlarm: [],
    onRemoved: [],
    onUpdated: [],
    onChanged: [],
    onStartup: [],
    onInstalled: [],
    onCommand: [],
    onPermAdded: [],
    onPermRemoved: [],
  };
  const grantedOrigins = new Set(options.grantedOrigins || [
    'http://127.0.0.1:39140/*',
    'https://gemini.google.com/*',
    'https://claude.ai/*',
  ]);
  const grantedPermissions = new Set(options.grantedPermissions || ['alarms', 'storage', 'power', 'tabs', 'scripting']);

  const h = {
    state,
    listeners,
    onTabMessage: options.onTabMessage || (() => ({ ok: true })),
    onExecuteScript: options.onExecuteScript || null,
    extSender: () => ({ id: 'ext-gap-test', url: 'chrome-extension://ext-gap-test/popup.html' }),
    tabSender: (tabId, { url, tabUrl, documentId = 'doc-' + tabId, frameId = 0 } = {}) => {
      const liveTab = state.tabs.find(t => t.id === tabId);
      const effectiveTabUrl = tabUrl !== undefined ? tabUrl : (liveTab?.url || '');
      return {
        id: 'ext-gap-test',
        frameId,
        documentId,
        url: url !== undefined ? url : effectiveTabUrl,
        tab: { id: tabId, url: effectiveTabUrl },
      };
    },
  };

  const makeArea = name => ({
    async get(keys) {
      if (keys === null || keys === undefined) return copy(state[name]);
      const list = Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(keys);
      const out = {};
      for (const k of list) {
        if (Object.hasOwn(state[name], k)) out[k] = copy(state[name][k]);
        else if (keys && !Array.isArray(keys) && typeof keys === 'object' && Object.hasOwn(keys, k)) out[k] = copy(keys[k]);
      }
      return out;
    },
    async set(value) {
      Object.assign(state[name], copy(value));
      if (name === 'local') {
        const changes = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, { newValue: copy(v) }]));
        for (const fn of listeners.onChanged) fn(changes, 'local');
      }
    },
    async remove(key) {
      for (const k of Array.isArray(key) ? key : [key]) delete state[name][k];
    },
    async setAccessLevel() {},
  });

  h.chrome = {
    storage: {
      session: makeArea('session'),
      local: makeArea('local'),
      onChanged: { addListener: fn => listeners.onChanged.push(fn) },
    },
    action: {
      async setBadgeText({ text }) { state.badge.text = text; },
      async setBadgeBackgroundColor({ color }) { state.badge.color = color; },
      async setTitle({ title }) { state.badge.title = title; },
    },
    alarms: {
      async get(name) { return copy(state.alarms.get(name) || null); },
      async clear(name) { return state.alarms.delete(name); },
      async create(name, info) {
        const when = Number.isFinite(info.when) ? info.when : Date.now() + (info.delayInMinutes || info.periodInMinutes || 1) * 60_000;
        state.alarms.set(name, { name, scheduledTime: when, periodInMinutes: info.periodInMinutes, delayInMinutes: info.delayInMinutes });
      },
      onAlarm: { addListener: fn => listeners.onAlarm.push(fn) },
    },
    permissions: {
      async contains({ origins, permissions } = {}) {
        if (Array.isArray(origins)) return origins.every(o => grantedOrigins.has(o));
        if (Array.isArray(permissions)) return permissions.every(p => grantedPermissions.has(p));
        return true;
      },
      onAdded: { addListener: fn => listeners.onPermAdded.push(fn) },
      onRemoved: { addListener: fn => listeners.onPermRemoved.push(fn) },
    },
    power: {
      requestKeepAwake() {},
      releaseKeepAwake() {},
    },
    windows: {
      async update(id) { return { id }; },
    },
    tabs: {
      async query() { return state.tabs.map(copy); },
      async get(id) {
        const found = state.tabs.find(tab => tab.id === id);
        if (!found) throw new Error('No tab with id ' + id);
        return copy(found);
      },
      async create(opts) {
        const tab = { id: state.tabs.length + 100, url: opts.url, title: opts.url, active: opts.active !== false, windowId: 10 };
        state.tabs.push(tab);
        return copy(tab);
      },
      async update(id, upd) {
        const tab = state.tabs.find(t => t.id === id);
        if (tab) Object.assign(tab, upd);
        return copy(tab);
      },
      async reload(tabId, opts) {
        state.reloads.push({ tabId, opts: copy(opts) });
      },
      async sendMessage(tabId, msg) {
        state.tabMessages.push({ tabId, msg: copy(msg) });
        return h.onTabMessage(tabId, msg);
      },
      onRemoved: { addListener: fn => listeners.onRemoved.push(fn) },
      onUpdated: { addListener: fn => listeners.onUpdated.push(fn) },
    },
    scripting: {
      async getRegisteredContentScripts() { return []; },
      async registerContentScripts() {},
      async unregisterContentScripts() {},
      async executeScript(details) {
        state.executeCalls.push({
          tabId: details.target?.tabId,
          documentIds: details.target?.documentIds,
          funcName: details.func?.name || (details.files ? 'files' : 'unknown'),
          args: copy(details.args),
        });
        if (h.onExecuteScript) {
          const custom = await h.onExecuteScript(details, state);
          if (custom !== undefined) return custom;
        }
        if (Array.isArray(details.files)) {
          return [{ frameId: 0, documentId: 'doc-' + details.target.tabId }];
        }
        const args = details.args?.[0];
        if (details.func?.name === 'pageInvocationState') {
          return [{ frameId: 0, documentId: 'doc-' + details.target.tabId, result: { state: 'absent' } }];
        }
        const tabObj = state.tabs.find(t => t.id === details.target.tabId);
        const dotIdentity = tabObj && /\/dots\//.test(tabObj.url || '') ? 'acct~dot' : null;
        return [{ frameId: 0, documentId: 'doc-' + details.target.tabId, result: { status: args?.mode === 'send' ? 'sent' : 'ready', identity: dotIdentity } }];
      },
    },
    runtime: {
      id: 'ext-gap-test',
      getManifest: () => ({ version: '6.8.6', optional_host_permissions: ['http://127.0.0.1:39140/*', 'https://gemini.google.com/*', 'https://claude.ai/*'] }),
      getPlatformInfo: async () => ({ os: 'win' }),
      getURL: p => 'chrome-extension://ext-gap-test/' + p,
      reload() {},
      onMessage: { addListener: fn => listeners.onMessage.push(fn) },
      onStartup: { addListener: fn => listeners.onStartup.push(fn) },
      onInstalled: { addListener: fn => listeners.onInstalled.push(fn) },
      async sendMessage() {},
    },
    commands: { onCommand: { addListener: fn => listeners.onCommand.push(fn) } },
  };

  globalThis.chrome = h.chrome;
  await import(`${bgUrl}?gap-test=${++bgSeq}`);
  await delay(20);

  h.message = (message, sender = h.extSender()) => new Promise(resolve => {
    listeners.onMessage[0](message, sender, resolve);
  });
  h.fireTabUpdated = (tabId, changeInfo) => {
    const tab = state.tabs.find(t => t.id === tabId);
    if (tab && changeInfo.url) tab.url = changeInfo.url;
    if (tab && changeInfo.status) tab.status = changeInfo.status;
    for (const fn of listeners.onUpdated) fn(tabId, changeInfo, copy(tab));
  };
  return h;
}

test('WS2 selector, TDZ-free receipt, and MCP tool verb invariants across owned files', () => {
  const adapter = readFile('adapter.js');
  const editorCommitSrc = readFile('editor-commit.js');
  const content = readFile('content.js');
  const classifier = readFile('dialog-classifier.js');

  for (const [name, src] of [['adapter.js', adapter], ['editor-commit.js', editorCommitSrc], ['content.js', content]]) {
    assert.ok(src.includes('input-area-v2 [contenteditable="true"]'), `${name} widens Gemini editorSelector`);
    assert.ok(src.includes('rich-textarea textarea, input-area-v2 textarea'), `${name} supports Gemini textarea fallback`);
    assert.ok(src.includes('button[data-test-id*="send" i]'), `${name} includes data-test-id send selector`);
    assert.ok(src.includes('button[mattooltip*="Send" i]'), `${name} includes mattooltip Send selector`);
    assert.ok(src.includes("getAttribute?.('data-test-id')"), `${name} inspects data-test-id in isExcludedNonSendButton`);
    assert.ok(src.includes("getAttribute?.('mattooltip')"), `${name} inspects mattooltip in isExcludedNonSendButton`);
    assert.match(src, /shield\|safety\|double\[- \]\?check\|verify\[- \]\?response/, `${name} excludes Gemini safety/double-check controls`);
  }

  // dialog-classifier.js: all 4 inline hasComposer queries widened
  const dcMatches = classifier.match(/rich-textarea \[contenteditable="true"\], input-area-v2 \[contenteditable="true"\], rich-textarea textarea, input-area-v2 textarea/g) || [];
  assert.equal(dcMatches.length, 4, `dialog-classifier.js must widen all 4 inline hasComposer queries (found ${dcMatches.length})`);

  // adapter.js busySelector strictly uses aria-busy="true", never bare [aria-busy]
  const busyLine = adapter.match(/const busySelector =[^\n]+/)?.[0] || '';
  assert.ok(busyLine.includes('agent-response [aria-busy="true"]'), 'busySelector includes agent-response [aria-busy="true"]');
  assert.ok(busyLine.includes('[data-turn-role="model"] [aria-busy="true"]'), 'busySelector includes [data-turn-role="model"] [aria-busy="true"]');
  assert.equal(/\[aria-busy\]/.test(busyLine), false, 'busySelector must not use bare [aria-busy]');

  // adapter.js TDZ-free ordering: beforeMainFeedCount declared AFTER let preparedText
  const preparedIdx = adapter.indexOf('let preparedText = normalizeLineEndings(prompt);');
  const beforeFeedIdx = adapter.indexOf('let beforeMainFeedCount = null;');
  assert.ok(preparedIdx > 0 && beforeFeedIdx > preparedIdx, 'beforeMainFeedCount must be declared after let preparedText');
  assert.equal((adapter.match(/snapshotMainFeedBaseline\(/g) || []).length, 2, 'snapshotMainFeedBaseline called strictly at captureReceiptBoundary and pre-dispatch');

  // adapter.js isFullAutoHost & MCP tool verb guards
  assert.ok(adapter.includes('const isFullAutoHost = fullAuto && (isChatGptHost || isGemini || isClaude);'));
  assert.ok(adapter.includes("const isDot = isChatGptHost && expectedParsed.pathname.startsWith('/dots/');"), 'isDot remains strictly Dot-only');
  assert.ok(adapter.includes("'run tool', 'run command', 'run action', 'confirm and run', 'confirm and execute'"));
  assert.ok(adapter.includes("'运行工具', '运行命令', '确认运行', '确认执行'"));
  assert.ok(adapter.includes('isExplicitMcpToolVerb(target.info.core)'));
  assert.ok(content.includes('input-area-v2, .input-area, fieldset'));
});

test('background.js defaultTargetTitle returns Gemini Agent for /agent and decisionTargetAllowed includes Gemini & Claude', async () => {
  const h = await createBgHarness({
    tabs: [
      { id: 1, url: 'https://gemini.google.com/u/6/agent', title: '', active: true, discarded: false, frozen: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true },
      { id: 2, url: 'https://gemini.google.com/u/6/app/conv_abc', title: '', active: false, discarded: false, frozen: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true },
      { id: 3, url: 'https://claude.ai/chat/11112222-3333', title: '', active: false, discarded: false, frozen: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true },
    ],
  });

  const listed = await h.message({ type: 'GET_STATE' });
  assert.equal(listed.ok, true);
  assert.equal(listed.availableTargets.find(t => t.id === 1)?.title, 'Gemini Agent');
  assert.equal(listed.availableTargets.find(t => t.id === 2)?.title, 'Gemini Chat');
  assert.equal(listed.availableTargets.find(t => t.id === 3)?.title, 'Claude');

  // Start a Gemini Agent task with decisionPolicy enabled
  const startGem = await h.message({
    type: 'START',
    tabId: 1,
    targetUrl: 'https://gemini.google.com/u/6/agent',
    config: {
      prompt: 'Monitor Gemini Agent',
      intervalMinutes: 15,
      decisionPolicy: { enabled: true, allowLocalFallback: true },
    },
  });
  assert.equal(startGem.ok, true);
  assert.equal(startGem.job.title, 'Gemini Agent');

  // DECISION_CARD_OBSERVED on Gemini Agent must be accepted (decisionTargetAllowed === true)
  const decGem = await h.message(
    { type: 'DECISION_CARD_OBSERVED', fingerprint: 'a1b2c3d4', requestType: 'fallback-tool', optionCount: 2 },
    h.tabSender(1, { documentId: 'doc-1' }),
  );
  assert.equal(decGem.ok, true);
  assert.equal(decGem.handled, true);

  // Add parallel Claude task with fullAutoApproval: true -> DECISION_CARD_OBSERVED must also be accepted
  const startClaude = await h.message({
    type: 'START',
    tabId: 3,
    targetUrl: 'https://claude.ai/chat/11112222-3333',
    parallel: true,
    config: {
      prompt: 'Monitor Claude',
      intervalMinutes: 15,
      fullAutoApproval: true,
    },
  });
  assert.equal(startClaude.ok, true);
  const decClaude = await h.message(
    { type: 'DECISION_CARD_OBSERVED', fingerprint: 'b2c3d4e5', requestType: 'continue-dev', optionCount: 2 },
    h.tabSender(3, { documentId: 'doc-3' }),
  );
  assert.equal(decClaude.ok, true);
  assert.equal(decClaude.handled, true);
});

test('background.js idle SPA promotion promotes job.url & verifiedTopDocuments in-place and rejects second thread or cross-account', async () => {
  const h = await createBgHarness({
    tabs: [
      { id: 1, url: 'https://gemini.google.com/u/6/agent', title: 'Gemini Agent', active: true, discarded: false, frozen: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true },
      { id: 2, url: 'https://gemini.google.com/u/1/gem/my-gem', title: 'My Gem', active: false, discarded: false, frozen: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true },
      { id: 3, url: 'https://chatgpt.com/dots/home', title: 'Your dot', active: false, discarded: false, frozen: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true },
    ],
  });

  const startAgent = await h.message({
    type: 'START', tabId: 1, targetUrl: 'https://gemini.google.com/u/6/agent',
    config: { prompt: 'Agent idle promotion', intervalMinutes: 20, decisionPolicy: { enabled: true, allowLocalFallback: true } },
  });
  assert.equal(startAgent.ok, true);
  const agentTaskId = startAgent.job.id;

  // Promote /u/6/agent -> /u/6/agent/thread_42 (no status: 'loading')
  h.fireTabUpdated(1, { url: 'https://gemini.google.com/u/6/agent/thread_42' });
  await waitUntil(() => h.state.session.tasks[agentTaskId]?.url === 'https://gemini.google.com/u/6/agent/thread_42', 'idle agent job.url promoted');
  assert.equal(h.state.session.tasks[agentTaskId].tabId, 1);
  assert.equal(h.state.session.tasks[agentTaskId].enabled, true);

  // verifiedTopDocuments was promoted in-place: stale sender.url (/u/6/agent) with promoted tab.url + matching docId is accepted!
  const decAfterPromo = await h.message(
    { type: 'DECISION_CARD_OBSERVED', fingerprint: 'c3d4e5f6', requestType: 'fallback-tool', optionCount: 2 },
    h.tabSender(1, { url: 'https://gemini.google.com/u/6/agent', tabUrl: 'https://gemini.google.com/u/6/agent/thread_42', documentId: 'doc-1' }),
  );
  assert.equal(decAfterPromo.ok, true);
  assert.equal(decAfterPromo.handled, true);

  // Switching from thread_42 to a SECOND thread_99 is NOT a promotion -> must unbind as target-changed!
  h.fireTabUpdated(1, { url: 'https://gemini.google.com/u/6/agent/thread_99' });
  await waitUntil(() => h.state.session.tasks[agentTaskId]?.tabId === null, 'second thread unbinds task');
  assert.equal(h.state.session.tasks[agentTaskId].url, 'https://gemini.google.com/u/6/agent/thread_42');

  // Gem promotion: /u/1/gem/my-gem -> /u/1/gem/my-gem/conv_7 succeeds; cross-account /u/2/... unbinds
  const startGem = await h.message({
    type: 'START', tabId: 2, targetUrl: 'https://gemini.google.com/u/1/gem/my-gem', parallel: true,
    config: { prompt: 'Gem promo', intervalMinutes: 20 },
  });
  assert.equal(startGem.ok, true);
  const gemTaskId = startGem.job.id;
  h.fireTabUpdated(2, { url: 'https://gemini.google.com/u/1/gem/my-gem/conv_7' });
  await waitUntil(() => h.state.session.tasks[gemTaskId]?.url === 'https://gemini.google.com/u/1/gem/my-gem/conv_7', 'gem promoted');
  assert.equal(h.state.session.tasks[gemTaskId].tabId, 2);

  // Dot /dots/home is a persistent single-conversation route; navigating to /dots/acct~conv1 MUST unbind (not promote)
  const startDot = await h.message({
    type: 'START', tabId: 3, targetUrl: 'https://chatgpt.com/dots/home', parallel: true,
    config: { prompt: 'Dot route guard', intervalMinutes: 20 },
  });
  assert.equal(startDot.ok, true);
  const dotTaskId = startDot.job.id;
  h.fireTabUpdated(3, { url: 'https://chatgpt.com/dots/acct~conv1' });
  await waitUntil(() => h.state.session.tasks[dotTaskId]?.tabId === null, 'dot route change unbinds');
  assert.equal(h.state.session.tasks[dotTaskId].url, 'https://chatgpt.com/dots/home');

  // Cross-account promotion /u/1/agent -> /u/2/agent/abc MUST unbind
  h.state.tabs.push({ id: 4, url: 'https://gemini.google.com/u/1/agent', title: 'Gemini Agent', active: false, discarded: false, frozen: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true });
  const startCross = await h.message({
    type: 'START', tabId: 4, targetUrl: 'https://gemini.google.com/u/1/agent', parallel: true,
    config: { prompt: 'Cross account', intervalMinutes: 20 },
  });
  assert.equal(startCross.ok, true);
  h.fireTabUpdated(4, { url: 'https://gemini.google.com/u/2/agent/abc' });
  await waitUntil(() => h.state.session.tasks[startCross.job.id]?.tabId === null, 'cross-account navigation unbinds');
  assert.equal(h.state.session.tasks[startCross.job.id].url, 'https://gemini.google.com/u/1/agent');
});

test('background.js airtight mid-send SPA promotion survives pre-onUpdated IPC, onUpdated promotion, permit cache invalidation, and PAGE_RESULT receipt', async () => {
  let resolvePageAction;
  let capturedSendArgs = null;
  const h = await createBgHarness({
    tabs: [
      { id: 1, url: 'https://gemini.google.com/u/6/agent', title: 'Gemini Agent', active: true, discarded: false, frozen: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true },
    ],
    onExecuteScript: async details => {
      const args = details.args?.[0];
      if (details.func?.name === 'pageAction' && args?.mode === 'send') {
        capturedSendArgs = args;
        return await new Promise(resolve => { resolvePageAction = resolve; });
      }
      if (details.func?.name === 'pageInvocationState') {
        return [{ frameId: 0, documentId: 'doc-1', result: { state: 'running' } }];
      }
      return undefined;
    },
  });

  const started = await h.message({
    type: 'START', tabId: 1, targetUrl: 'https://gemini.google.com/u/6/agent',
    config: { prompt: 'Mid-send promotion test', intervalMinutes: 20, startImmediately: false },
  });
  assert.equal(started.ok, true);
  const taskId = started.job.id;

  // Kick off a send that blocks inside pageAction
  const runNowPromise = h.message({ type: 'SEND_NOW_TASK', taskId });
  await waitUntil(() => Boolean(capturedSendArgs), 'pageAction(send) entered');
  const { runId, resultToken } = capturedSendArgs;
  assert.ok(runId && resultToken);

  // Prime runPermitCache before promotion
  const preCheck = await h.message(
    { type: 'CHECK_RUN', runId },
    h.tabSender(1, { url: 'https://gemini.google.com/u/6/agent', tabUrl: 'https://gemini.google.com/u/6/agent', documentId: 'doc-1' }),
  );
  assert.equal(preCheck.ok, true);
  assert.equal(preCheck.allowed, true);

  // Step A: Pre-onUpdated race! tab.url advances BEFORE tabs.onUpdated runs.
  h.state.tabs[0].url = 'https://gemini.google.com/u/6/agent/conv_mid_1';

  // Forged sender without verified documentId MUST be rejected
  const forgedNoDoc = await h.message(
    { type: 'CHECK_RUN', runId },
    h.tabSender(1, { url: 'https://gemini.google.com/u/6/agent', tabUrl: 'https://gemini.google.com/u/6/agent/conv_mid_1', documentId: '' }),
  );
  assert.equal(forgedNoDoc.allowed, false);
  const forgedWrongDoc = await h.message(
    { type: 'CHECK_RUN', runId },
    h.tabSender(1, { url: 'https://gemini.google.com/u/6/agent', tabUrl: 'https://gemini.google.com/u/6/agent/conv_mid_1', documentId: 'doc-other' }),
  );
  assert.equal(forgedWrongDoc.allowed, false);

  // Legitimate pre-onUpdated IPC with verified documentId + same origin MUST succeed
  const preOnUpdatedCheck = await h.message(
    { type: 'CHECK_RUN', runId },
    h.tabSender(1, { url: 'https://gemini.google.com/u/6/agent', tabUrl: 'https://gemini.google.com/u/6/agent/conv_mid_1', documentId: 'doc-1' }),
  );
  assert.equal(preOnUpdatedCheck.ok, true);
  assert.equal(preOnUpdatedCheck.allowed, true);

  // Step B: tabs.onUpdated fires mid-send -> promotes job.url, pending.url, verifiedTopDocuments, clears stale runPermitCache
  h.fireTabUpdated(1, { url: 'https://gemini.google.com/u/6/agent/conv_mid_1' });
  await waitUntil(() => h.state.session.tasks[taskId]?.url === 'https://gemini.google.com/u/6/agent/conv_mid_1', 'mid-send job.url promoted');
  assert.equal(h.state.session.tasks[taskId].phase, 'sending');
  assert.equal(h.state.session.tasks[taskId].enabled, true);
  assert.equal(h.state.session.tasks[taskId].tabId, 1);

  // Post-onUpdated CHECK_RUN with stale Chromium sender.url + promoted tab.url succeeds
  const postOnUpdatedCheck = await h.message(
    { type: 'CHECK_RUN', runId },
    h.tabSender(1, { url: 'https://gemini.google.com/u/6/agent', tabUrl: 'https://gemini.google.com/u/6/agent/conv_mid_1', documentId: 'doc-1' }),
  );
  assert.equal(postOnUpdatedCheck.ok, true);
  assert.equal(postOnUpdatedCheck.allowed, true);

  // Step C: Deliver confirmed PAGE_RESULT via IPC with stale sender.url + promoted tab.url -> must settle cleanly!
  const receiptAck = await h.message(
    { type: 'PAGE_RESULT', runId, resultToken, result: { status: 'sent', message: 'ok', identity: null, assistantToken: 'turn:0:reply', assistantCount: 1 } },
    h.tabSender(1, { url: 'https://gemini.google.com/u/6/agent', tabUrl: 'https://gemini.google.com/u/6/agent/conv_mid_1', documentId: 'doc-1' }),
  );
  assert.equal(receiptAck.ok, true);

  // Also resolve the executeScript promise
  resolvePageAction([{ frameId: 0, documentId: 'doc-1', result: { status: 'sent', message: 'ok', identity: null, assistantToken: 'turn:0:reply', assistantCount: 1 } }]);
  const runOutcome = await runNowPromise;
  assert.equal(runOutcome.ok, true);
  assert.equal(h.state.session.tasks[taskId].phase, 'idle');
  assert.equal(h.state.session.tasks[taskId].sentCount, 1);
  assert.equal(h.state.session.tasks[taskId].url, 'https://gemini.google.com/u/6/agent/conv_mid_1');

  // Verify verifiedTopDocuments was NOT downgraded when executeScript returned (even though args.expectedUrl was /u/6/agent)
  const postSendDecision = await h.message(
    { type: 'DECISION_CARD_OBSERVED', fingerprint: 'd4e5f6a7', requestType: 'fallback-tool', optionCount: 2 },
    h.tabSender(1, { url: 'https://gemini.google.com/u/6/agent', tabUrl: 'https://gemini.google.com/u/6/agent/conv_mid_1', documentId: 'doc-1' }),
  );
  assert.equal(postSendDecision.ok, true);
});

test('background.js resolveTarget promotes bound tab URL in-place before onUpdated fires', async () => {
  const h = await createBgHarness({
    tabs: [
      { id: 1, url: 'https://gemini.google.com/u/6/agent', title: 'Gemini Agent', active: true, discarded: false, frozen: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true },
    ],
  });
  const started = await h.message({
    type: 'START', tabId: 1, targetUrl: 'https://gemini.google.com/u/6/agent',
    config: { prompt: 'ResolveTarget promo', intervalMinutes: 20 },
  });
  assert.equal(started.ok, true);
  const taskId = started.job.id;

  // Mutate tab URL directly without firing onUpdated first
  h.state.tabs[0].url = 'https://gemini.google.com/u/6/agent/conv_before_event';
  const res = await h.message({ type: 'SEND_NOW_TASK', taskId });
  assert.equal(res.ok, true);
  assert.equal(h.state.session.tasks[taskId].sentCount, 1);
  assert.equal(h.state.session.tasks[taskId].url, 'https://gemini.google.com/u/6/agent/conv_before_event');
});

test('background.js bridgeClearEpoch guards lease cache writes across token rotation race', async () => {
  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  let resolveFirstFetch;
  globalThis.fetch = async (_url, opts) => {
    fetchCalls += 1;
    const body = JSON.parse(opts.body);
    if (fetchCalls === 1) {
      return await new Promise(resolve => { resolveFirstFetch = resolve; });
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return body.action === 'acquire' ? { ok: true, granted: true, leaseId: 'lease-fresh-2' } : { ok: true, released: true };
      },
    };
  };
  try {
    const h = await createBgHarness({
      tabs: [
        { id: 1, url: 'https://chatgpt.com/c/epoch-test', title: 'Epoch', active: true, discarded: false, frozen: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true },
      ],
      onTabMessage: (_tabId, msg) => {
        if (msg?.type === 'AC_PERF_PING') {
          return { ok: true, sample: { heapUsedMb: 200, heapLimitMb: 4096, domNodes: 15_000, composerHasDraft: false, assistantBusy: false, modalOpen: false, longTasks: 0, maxLongTaskMs: 0, scanCount: 1, scanMsMax: 5, scanMsP95: 5 } };
        }
        return { ok: true, keepWarm: true };
      },
    });
    await h.chrome.storage.local.set({ acExtToken: 'tok-epoch-1' });
    await h.message({ type: 'START', tabId: 1, targetUrl: 'https://chatgpt.com/c/epoch-test', config: { prompt: 'Epoch', intervalMinutes: 30 } });

    const firstReload = h.message({ type: 'SAFE_RELOAD_TAB', tabId: 1 });
    await waitUntil(() => fetchCalls === 1, 'first lease fetch started');

    // CLEAR_DATA while first fetch is in flight -> increments bridgeClearEpoch
    const cleared = await h.message({ type: 'CLEAR_DATA' });
    assert.equal(cleared.ok, true);
    await h.chrome.storage.local.set({ acExtToken: 'tok-epoch-2' });
    const restarted = await h.message({ type: 'START', tabId: 1, targetUrl: 'https://chatgpt.com/c/epoch-test', config: { prompt: 'Epoch 2', intervalMinutes: 30 } });
    assert.equal(restarted.ok, true);

    // Resolve stale first fetch with 404; epoch guard MUST prevent negative-cache poisoning!
    resolveFirstFetch({ ok: false, status: 404, async json() { return {}; } });
    await firstReload;

    // Second reload must immediately hit fetch (not suppressed by stale negative cache)
    const secondReload = await h.message({ type: 'SAFE_RELOAD_TAB', tabId: 1 });
    assert.deepEqual(secondReload, { ok: true });
    assert.ok(fetchCalls >= 2, `stale 404 must not poison lease negative cache after epoch bump (fetchCalls=${fetchCalls})`);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('editorCommit enforces single-promotion pin and excludes Gemini safety/double-check buttons via data-test-id and mattooltip', () => {
  // Minimal mock browser environment for editorCommit
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    getComputedStyle: globalThis.getComputedStyle,
    Element: globalThis.Element,
    Event: globalThis.Event,
    KeyboardEvent: globalThis.KeyboardEvent,
    Node: globalThis.Node,
    performance: globalThis.performance,
  };
  let currentHref = 'https://gemini.google.com/u/6/agent';
  let sendClicks = 0;
  let safetyClicks = 0;
  let currentText = '';
  const mkEl = (tag, attrs = {}, parent = null) => {
    const el = {
      tagName: tag.toUpperCase(),
      nodeName: tag.toUpperCase(),
      nodeType: 1,
      isConnected: true,
      isContentEditable: attrs.contenteditable === 'true',
      disabled: false,
      readOnly: false,
      offsetWidth: 100,
      offsetHeight: 32,
      parentElement: parent,
      children: [],
      childNodes: [],
      classList: { contains: c => (attrs.class || '').split(/\s+/).includes(c) },
      getAttribute: k => Object.hasOwn(attrs, k) ? attrs[k] : null,
      hasAttribute: k => Object.hasOwn(attrs, k),
      getClientRects: () => [{ width: 100, height: 32 }],
      getBoundingClientRect: () => ({ top: 10, left: 10, width: 100, height: 32 }),
      contains: target => {
        let cur = target;
        while (cur) { if (cur === el) return true; cur = cur.parentElement; }
        return false;
      },
      closest: sel => {
        const parts = sel.split(',').map(s => s.trim());
        let cur = el;
        while (cur) {
          if (cur.matches && parts.some(p => cur.matches(p))) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      matches: sel => {
        return sel.split(',').map(s => s.trim()).some(part => {
          if (part === 'input-area-v2') return el.tagName === 'INPUT-AREA-V2';
          if (part === '.input-area') return el.classList.contains('input-area');
          if (part === 'button[data-test-id*="send" i]') return el.tagName === 'BUTTON' && /send/i.test(el.getAttribute('data-test-id') || '');
          if (part === 'button[mattooltip*="Send" i]') return el.tagName === 'BUTTON' && /send/i.test(el.getAttribute('mattooltip') || '');
          if (part === 'button[type="submit"]') return el.tagName === 'BUTTON' && el.getAttribute('type') === 'submit';
          if (part === 'input-area-v2 [contenteditable="true"]') return el.getAttribute('contenteditable') === 'true' && Boolean(el.closest('input-area-v2'));
          return false;
        });
      },
      querySelectorAll: sel => {
        const out = [];
        const walk = node => {
          for (const child of node.children) {
            if (child.matches(sel)) out.push(child);
            walk(child);
          }
        };
        walk(el);
        return out;
      },
      focus() {},
      dispatchEvent(ev) {
        if (ev.type?.startsWith('agent-continue-receipt-')) return false;
        return true;
      },
      click() {
        if (attrs.id === 'send-btn') sendClicks++;
        if (attrs.id === 'safety-btn') safetyClicks++;
      },
    };
    if (parent) { parent.children.push(el); parent.childNodes.push(el); }
    return el;
  };
  const body = mkEl('body');
  const composer = mkEl('input-area-v2', {}, body);
  const editorEl = mkEl('div', { contenteditable: 'true', role: 'textbox' }, composer);
  mkEl('button', { id: 'safety-btn', type: 'submit', 'data-test-id': 'double-check-response', mattooltip: 'Safety shield' }, composer);
  mkEl('button', { id: 'send-btn', 'data-test-id': 'agent-send-btn', mattooltip: 'Send message' }, composer);

  const view = {
    dom: editorEl,
    isDestroyed: false,
    editable: true,
    state: {
      doc: { content: { size: 0 }, textBetween: () => currentText },
      schema: {
        nodes: { paragraph: { create: (_a, txt) => txt || '' } },
        text: s => s,
      },
      tr: {
        replaceWith: (_a, _b, paras) => {
          const joined = paras.join('\n');
          return { doc: { check() {}, _text: joined, content: { size: joined.length }, textBetween: () => joined } };
        },
      },
    },
    dispatch(tr) {
      currentText = tr.doc._text;
      view.state = { ...view.state, doc: tr.doc };
    },
  };
  editorEl.pmViewDesc = { view };

  try {
    globalThis.Node = { DOCUMENT_POSITION_FOLLOWING: 4 };
    globalThis.Element = Object;
    globalThis.getComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1', position: 'static' });
    globalThis.location = { get href() { return currentHref; } };
    globalThis.window = {
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      addEventListener() {},
      removeEventListener() {},
    };
    globalThis.document = {
      hidden: false,
      visibilityState: 'visible',
      body,
      documentElement: body,
      activeElement: editorEl,
      querySelectorAll: sel => body.querySelectorAll(sel),
      addEventListener() {},
      removeEventListener() {},
    };

    // 1. Promote /u/6/agent -> /u/6/agent/conv_1: accepted & clicks real send button (ignoring safety shield button!)
    currentHref = 'https://gemini.google.com/u/6/agent/conv_1';
    const res1 = editorCommit({
      expectedUrl: 'https://gemini.google.com/u/6/agent',
      prompt: 'Hello Gemini Agent',
      sendMethod: 'button',
      deadline: Date.now() + 10_000,
      phase: 'commit',
    });
    assert.equal(res1.code, 'dispatched', JSON.stringify(res1));
    assert.equal(res1.dispatched, true);
    assert.equal(sendClicks, 1);
    assert.equal(safetyClicks, 0);

    // 2. Non-promotion /u/6/agent/conv_1 -> /u/6/agent/conv_2: rejected as page-mismatch!
    currentHref = 'https://gemini.google.com/u/6/agent/conv_2';
    const res2 = editorCommit({
      expectedUrl: 'https://gemini.google.com/u/6/agent/conv_1',
      prompt: 'Must not send',
      sendMethod: 'button',
      deadline: Date.now() + 10_000,
      phase: 'commit',
    });
    assert.equal(res2.code, 'page-mismatch');
    assert.equal(res2.dispatched, false);

    // 3. Cross-account /u/1/agent -> /u/2/agent/conv_1: rejected as page-mismatch!
    currentHref = 'https://gemini.google.com/u/2/agent/conv_1';
    const res3 = editorCommit({
      expectedUrl: 'https://gemini.google.com/u/1/agent',
      prompt: 'Must not send cross account',
      sendMethod: 'button',
      deadline: Date.now() + 10_000,
      phase: 'commit',
    });
    assert.equal(res3.code, 'page-mismatch');
    assert.equal(isSameSessionUrlPromotion('https://gemini.google.com/u/1/agent', 'https://gemini.google.com/u/2/agent/conv_1'), false);
  } finally {
    Object.assign(globalThis, saved);
  }
});


test('background.js mid-WAIT_RUN and mid-COMMIT_RUN SPA promotion accepts frozen pre-promotion sender.tab.url only with verified documentId', async () => {
  let resolvePageAction;
  let capturedSendArgs = null;
  let onCommitPrepare = null;
  const h = await createBgHarness({
    tabs: [
      { id: 1, url: 'https://gemini.google.com/u/6/agent', title: 'Gemini Agent', active: true, discarded: false, frozen: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true },
    ],
    onTabMessage: (_tabId, msg) => {
      if (msg?.type === 'GRANT_RUN') {
        return { granted: true, runId: msg.runId, resultToken: msg.resultToken, runDeadline: msg.runDeadline };
      }
      return { ok: true };
    },
    onExecuteScript: async details => {
      const args = details.args?.[0];
      if (details.func?.name === 'pageAction' && args?.mode === 'send') {
        capturedSendArgs = args;
        return await new Promise(resolve => { resolvePageAction = resolve; });
      }
      if (details.func?.name === 'editorCommit') {
        const docId = 'doc-' + details.target.tabId;
        if (args?.phase === 'prepare' && onCommitPrepare) {
          await onCommitPrepare();
          return [{ frameId: 0, documentId: docId, result: { supported: true, dispatched: false, code: 'prepared', hasSend: true } }];
        }
        if (args?.phase === 'observe') {
          return [{ frameId: 0, documentId: docId, result: { supported: true, dispatched: false, code: 'ready', hasSend: true } }];
        }
        if (args?.phase === 'commit') {
          return [{ frameId: 0, documentId: docId, result: { supported: true, dispatched: true, method: 'button', code: 'dispatched' } }];
        }
      }
      if (details.func?.name === 'pageInvocationState') {
        return [{ frameId: 0, documentId: 'doc-' + details.target.tabId, result: { state: 'running' } }];
      }
      return undefined;
    },
  });

  // 1. Mid-WAIT_RUN promotion: WAIT_RUN starts with frozen pre-promotion sender.tab.url (/u/6/agent),
  //    then tabs.onUpdated promotes job/pending/verifiedTopDocuments to /u/6/agent/conv_wait_1 while sleeping.
  const started1 = await h.message({
    type: 'START', tabId: 1, targetUrl: 'https://gemini.google.com/u/6/agent',
    config: { prompt: 'Mid-WAIT_RUN test', intervalMinutes: 20 },
  });
  assert.equal(started1.ok, true);
  const taskId1 = started1.job.id;
  const run1Promise = h.message({ type: 'SEND_NOW_TASK', taskId: taskId1 });
  await waitUntil(() => Boolean(capturedSendArgs), 'pageAction(send) #1 entered');
  const run1 = capturedSendArgs;

  const frozenSender = h.tabSender(1, {
    url: 'https://gemini.google.com/u/6/agent',
    tabUrl: 'https://gemini.google.com/u/6/agent',
    documentId: 'doc-1',
  });
  const waitRunPromise = h.message({ type: 'WAIT_RUN', runId: run1.runId, delayMs: 120 }, frozenSender);
  await delay(25);
  h.fireTabUpdated(1, { url: 'https://gemini.google.com/u/6/agent/conv_wait_1' });
  await waitUntil(() => h.state.session.tasks[taskId1]?.url === 'https://gemini.google.com/u/6/agent/conv_wait_1', 'waitRun job.url promoted');
  const waitRes = await waitRunPromise;
  assert.equal(waitRes.ok, true);
  assert.equal(waitRes.allowed, true, `mid-WAIT_RUN promotion must keep allowed:true (got ${JSON.stringify(waitRes)})`);

  // Forged pre-promotion sender with wrong or empty documentId MUST fail closed
  const forgedBadDoc = await h.message(
    { type: 'CHECK_RUN', runId: run1.runId },
    h.tabSender(1, { url: 'https://gemini.google.com/u/6/agent', tabUrl: 'https://gemini.google.com/u/6/agent', documentId: 'doc-wrong' }),
  );
  assert.equal(forgedBadDoc.allowed, false);
  const forgedEmptySenderUrlBadDoc = await h.message(
    { type: 'CHECK_RUN', runId: run1.runId },
    h.tabSender(1, { url: '', tabUrl: 'https://gemini.google.com/u/6/agent', documentId: '' }),
  );
  assert.equal(forgedEmptySenderUrlBadDoc.allowed, false);

  // Legitimate pre-promotion sender with empty sender.url + matching verified docId succeeds
  const validEmptySenderUrl = await h.message(
    { type: 'CHECK_RUN', runId: run1.runId },
    h.tabSender(1, { url: '', tabUrl: 'https://gemini.google.com/u/6/agent', documentId: 'doc-1' }),
  );
  assert.equal(validEmptySenderUrl.allowed, true);

  resolvePageAction([{ frameId: 0, documentId: 'doc-1', result: { status: 'sent', message: 'ok', identity: null, assistantCount: 1 } }]);
  await run1Promise;

  // 2. Mid-COMMIT_RUN promotion: COMMIT_RUN starts on /u/6/agent, then during prepare phase
  //    tabs.onUpdated promotes to /u/6/agent/conv_commit_1 while commitRun keeps its original frozen sender!
  h.state.tabs.push({ id: 2, url: 'https://gemini.google.com/u/6/agent', title: 'Gemini Agent 2', active: false, discarded: false, frozen: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true });
  capturedSendArgs = null;
  const started2 = await h.message({
    type: 'START', tabId: 2, targetUrl: 'https://gemini.google.com/u/6/agent', parallel: true,
    config: { prompt: 'Mid-COMMIT_RUN test', intervalMinutes: 20 },
  });
  assert.equal(started2.ok, true);
  const taskId2 = started2.job.id;
  onCommitPrepare = async () => {
    h.fireTabUpdated(2, { url: 'https://gemini.google.com/u/6/agent/conv_commit_1' });
    await waitUntil(() => h.state.session.tasks[taskId2]?.url === 'https://gemini.google.com/u/6/agent/conv_commit_1', 'commitRun job.url promoted');
  };
  const run2Promise = h.message({ type: 'SEND_NOW_TASK', taskId: taskId2 });
  await waitUntil(() => Boolean(capturedSendArgs), 'pageAction(send) #2 entered');
  const run2 = capturedSendArgs;
  const frozenCommitSender = h.tabSender(2, {
    url: 'https://gemini.google.com/u/6/agent',
    tabUrl: 'https://gemini.google.com/u/6/agent',
    documentId: 'doc-2',
  });
  const commitRes = await h.message(
    { type: 'COMMIT_RUN', runId: run2.runId, receiptBoundaryToken: '11111111-2222-4333-8444-555555555555' },
    frozenCommitSender,
  );
  assert.equal(commitRes.ok, true, `mid-COMMIT_RUN promotion must succeed (got ${JSON.stringify(commitRes)})`);
  assert.equal(commitRes.dispatched, true);
  assert.equal(h.state.session.tasks[taskId2].url, 'https://gemini.google.com/u/6/agent/conv_commit_1');

  resolvePageAction([{ frameId: 0, documentId: 'doc-2', result: { status: 'sent', message: 'ok', identity: null, assistantCount: 1 } }]);
  await run2Promise;
});

test('background.js promoted observer probe, recovery verify alarm, and RESUME/RESUME_ALL preserve SPA promotion', async () => {
  const verifyRecoveryExpectedUrls = [];
  const h = await createBgHarness({
    tabs: [
      { id: 1, url: 'https://gemini.google.com/u/6/agent', title: 'Gemini Agent', active: true, discarded: false, frozen: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true },
      { id: 2, url: 'https://gemini.google.com/u/6/gem/my-gem', title: 'My Gem', active: false, discarded: false, frozen: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true },
    ],
    onExecuteScript: async details => {
      const args = details.args?.[0];
      if (details.func?.name === 'pageAction' && args?.mode === 'verify-recovery') {
        verifyRecoveryExpectedUrls.push(args.expectedUrl);
        return [{ frameId: 0, documentId: 'doc-' + details.target.tabId, result: { status: 'ready', cardDismissed: true, agentResumed: true, progressObserved: true, assistantToken: 'turn:1:done', assistantTextLen: 42 } }];
      }
      if (details.func?.name === 'pageAction' && args?.mode === 'check' && args?.requireApprovalRun === true) {
        return [{
          frameId: 0,
          documentId: 'doc-' + details.target.tabId,
          result: {
            status: 'busy',
            diagnosticCode: 'decision-policy-acted',
            surface: 'inline-card',
            requestType: 'fallback-tool',
            policyOutcome: 'matched-click',
            decisionFingerprint: 'abcd1234',
            optionCount: 2,
            assistantToken: 'turn:0:ask',
            assistantTextLen: 12,
          },
        }];
      }
      return undefined;
    },
  });

  // 1. handlePagePromptObserved when tab promoted before onUpdated ran
  const started1 = await h.message({
    type: 'START', tabId: 1, targetUrl: 'https://gemini.google.com/u/6/agent',
    config: { prompt: 'Observer promo', intervalMinutes: 20, decisionPolicy: { enabled: true, allowLocalFallback: true } },
  });
  assert.equal(started1.ok, true);
  const taskId1 = started1.job.id;

  h.state.tabs[0].url = 'https://gemini.google.com/u/6/agent/conv_obs_1';
  h.state.tabs[0].pendingUrl = 'https://gemini.google.com/u/6/agent/conv_obs_1';
  const obsRes = await h.message(
    { type: 'DECISION_CARD_OBSERVED', fingerprint: 'abcd1234', requestType: 'fallback-tool', optionCount: 2 },
    h.tabSender(1, { url: 'https://gemini.google.com/u/6/agent', tabUrl: 'https://gemini.google.com/u/6/agent/conv_obs_1', documentId: 'doc-1' }),
  );
  assert.equal(obsRes.ok, true);
  assert.equal(obsRes.handled, true);
  assert.equal(obsRes.decisionHandled, true);
  assert.equal(h.state.session.tasks[taskId1].url, 'https://gemini.google.com/u/6/agent/conv_obs_1');
  assert.equal(h.state.session.tasks[taskId1].agentStatus?.state, 'verifying-recovery');

  // 2. handleRecoveryVerifyAlarmForTask when Gem tab promoted from /gem/my-gem -> /gem/my-gem/thread_rec_1
  const started2 = await h.message({
    type: 'START', tabId: 2, targetUrl: 'https://gemini.google.com/u/6/gem/my-gem', parallel: true,
    config: { prompt: 'Recovery promo', intervalMinutes: 20, decisionPolicy: { enabled: true, allowLocalFallback: true } },
  });
  assert.equal(started2.ok, true);
  const taskId2 = started2.job.id;
  // Arm verifying-recovery via observer while still on /gem/my-gem
  const obsGem = await h.message(
    { type: 'DECISION_CARD_OBSERVED', fingerprint: 'abcd1234', requestType: 'fallback-tool', optionCount: 2 },
    h.tabSender(2, { documentId: 'doc-2' }),
  );
  assert.equal(obsGem.decisionHandled, true);
  assert.equal(h.state.session.tasks[taskId2].agentStatus?.state, 'verifying-recovery');

  // Now promote tab 2 BEFORE recovery verify alarm fires (advance clock so both due tasks run)
  h.state.tabs[1].url = 'https://gemini.google.com/u/6/gem/my-gem/thread_rec_1';
  h.state.tabs[1].pendingUrl = 'https://gemini.google.com/u/6/gem/my-gem/thread_rec_1';
  const origNow = Date.now;
  Date.now = () => origNow() + 15_000;
  try {
    for (const alarmFn of h.listeners.onAlarm) alarmFn({ name: 'ac-decision-recovery-verify' });
    await waitUntil(() => verifyRecoveryExpectedUrls.includes('https://gemini.google.com/u/6/gem/my-gem/thread_rec_1'), 'recovery verify alarm promoted Gem URL');
  } finally {
    Date.now = origNow;
  }
  assert.equal(h.state.session.tasks[taskId2].url, 'https://gemini.google.com/u/6/gem/my-gem/thread_rec_1');

  // 3. RESUME_ALL and single RESUME promote paused workspace tab URLs cleanly
  h.state.tabs.push({ id: 3, url: 'https://gemini.google.com/u/6/agent', title: 'Paused Agent', active: false, discarded: false, frozen: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true });
  const started3 = await h.message({
    type: 'START', tabId: 3, targetUrl: 'https://gemini.google.com/u/6/agent', parallel: true,
    config: { prompt: 'Resume promo', intervalMinutes: 20 },
  });
  assert.equal(started3.ok, true);
  const taskId3 = started3.job.id;
  await h.message({ type: 'PAUSE_TASK', taskId: taskId3 });
  assert.equal(h.state.session.tasks[taskId3].enabled, false);
  // Tab promotes while paused
  h.state.tabs[2].url = 'https://gemini.google.com/u/6/agent/conv_resumed_1';
  const resumedAll = await h.message({ type: 'RESUME_ALL' });
  assert.equal(resumedAll.ok, true);
  assert.ok(resumedAll.resumed.includes(taskId3), `RESUME_ALL must resume promoted workspace tab (got ${JSON.stringify(resumedAll)})`);
  assert.equal(h.state.session.tasks[taskId3].enabled, true);
  assert.equal(h.state.session.tasks[taskId3].url, 'https://gemini.google.com/u/6/agent/conv_resumed_1');
});

test('adapter.js 3-factor structural receipt preserves snake_case underscores across bubbles and rejects short-needle substring false positives', async () => {
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    getComputedStyle: globalThis.getComputedStyle,
    Node: globalThis.Node,
    NodeFilter: globalThis.NodeFilter,
    HTMLInputElement: globalThis.HTMLInputElement,
    HTMLTextAreaElement: globalThis.HTMLTextAreaElement,
    Event: globalThis.Event,
    InputEvent: globalThis.InputEvent,
    PointerEvent: globalThis.PointerEvent,
    MouseEvent: globalThis.MouseEvent,
    chrome: globalThis.chrome,
  };

  class MockTextArea {}
  class MockInput {}
  const makeNode = (tag, attrs = {}, parent = null) => {
    const el = {
      tagName: tag.toUpperCase(),
      nodeName: tag.toUpperCase(),
      nodeType: 1,
      isConnected: true,
      isContentEditable: attrs.contenteditable === 'true',
      disabled: false,
      readOnly: false,
      offsetWidth: 120,
      offsetHeight: 30,
      parentElement: parent,
      children: [],
      childNodes: [],
      classList: { contains: c => (attrs.class || '').split(/\s+/).includes(c) },
      getAttribute: k => Object.hasOwn(attrs, k) ? attrs[k] : null,
      hasAttribute: k => Object.hasOwn(attrs, k),
      getClientRects: () => [{ width: 120, height: 30 }],
      getBoundingClientRect: () => ({ top: 10, left: 10, width: 120, height: 30 }),
      get textContent() {
        return el.childNodes.map(c => c.nodeType === 3 ? c.data : c.textContent).join('');
      },
      set textContent(v) {
        el.children = [];
        el.childNodes = v ? [{ nodeType: 3, data: String(v), nodeValue: String(v), parentElement: el }] : [];
      },
      get innerText() { return el.textContent; },
      get innerHTML() { return el.textContent; },
      set innerHTML(v) { el.textContent = String(v).replace(/<[^>]+>/g, ''); },
      get childElementCount() { return el.children.length; },
      contains: target => {
        let cur = target;
        while (cur) { if (cur === el) return true; cur = cur.parentElement; }
        return false;
      },
      closest: sel => {
        const parts = sel.split(',').map(s => s.trim());
        let cur = el;
        while (cur) {
          if (cur.matches && parts.some(p => cur.matches(p))) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      matches: sel => sel.split(',').map(s => s.trim()).some(p => {
        if (p === 'input-area-v2') return el.tagName === 'INPUT-AREA-V2';
        if (p === 'main') return el.tagName === 'MAIN';
        if (p === 'input-area-v2 [contenteditable="true"]') return el.getAttribute('contenteditable') === 'true' && Boolean(el.closest('input-area-v2'));
        if (p === 'button[data-test-id*="send" i]') return el.tagName === 'BUTTON' && /send/i.test(el.getAttribute('data-test-id') || '');
        return false;
      }),
      querySelector: sel => el.querySelectorAll(sel)[0] || null,
      querySelectorAll: sel => {
        const out = [];
        const walk = n => {
          for (const ch of n.children) {
            if (ch.matches(sel)) out.push(ch);
            walk(ch);
          }
        };
        walk(el);
        return out;
      },
      addEventListener() {},
      removeEventListener() {},
      focus() {},
      dispatchEvent() { return true; },
      click() { el._onClick?.(); },
    };
    if (parent) { parent.children.push(el); parent.childNodes.push(el); }
    return el;
  };
  const appendBubble = (main, text) => {
    const b = makeNode('div', {}, main);
    b.textContent = text;
    return b;
  };

  const runScenario = async ({ initialBubbles, promptText, onSendAppend, timeoutMs = 1500 }) => {
    const body = makeNode('body');
    const main = makeNode('main', {}, body);
    for (const b of initialBubbles) appendBubble(main, b);
    const composer = makeNode('input-area-v2', {}, body);
    const editor = makeNode('div', { contenteditable: 'true', role: 'textbox' }, composer);
    const sendBtn = makeNode('button', { 'data-test-id': 'agent-send-btn' }, composer);
    sendBtn._onClick = () => {
      editor.textContent = '';
      if (onSendAppend) appendBubble(main, onSendAppend);
    };

    const collectTextNodes = rootNode => {
      const list = [];
      const walk = n => {
        for (const ch of n.childNodes) {
          if (ch.nodeType === 3) list.push(ch);
          else walk(ch);
        }
      };
      walk(rootNode);
      return list;
    };

    globalThis.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1, DOCUMENT_POSITION_FOLLOWING: 4, DOCUMENT_POSITION_CONTAINED_BY: 16 };
    globalThis.NodeFilter = { SHOW_TEXT: 4 };
    globalThis.HTMLTextAreaElement = MockTextArea;
    globalThis.HTMLInputElement = MockInput;
    globalThis.getComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1', position: 'static', pointerEvents: 'auto' });
    globalThis.location = { href: 'https://gemini.google.com/u/6/agent', hostname: 'gemini.google.com', pathname: '/u/6/agent' };
    globalThis.Event = class { constructor(t) { this.type = t; } };
    globalThis.InputEvent = class { constructor(t) { this.type = t; } };
    globalThis.PointerEvent = class { constructor(t) { this.type = t; } };
    globalThis.MouseEvent = class { constructor(t) { this.type = t; } };
    globalThis.chrome = {
      runtime: {
        id: 'ext-struct-test',
        onMessage: { addListener() {}, removeListener() {} },
        sendMessage: async () => ({ ok: true, allowed: true, runDeadline: Date.now() + 10_000 }),
      },
    };
    let anchorNode = editor;
    globalThis.window = {
      getSelection: () => ({ anchorNode, removeAllRanges() {}, addRange() {} }),
    };
    globalThis.document = {
      title: 'Gemini Agent',
      visibilityState: 'visible',
      hidden: false,
      body,
      documentElement: body,
      activeElement: editor,
      querySelector: sel => sel === 'main' ? main : body.querySelector(sel),
      querySelectorAll: sel => body.querySelectorAll(sel),
      createRange: () => ({ selectNodeContents(el) { anchorNode = el; } }),
      execCommand: (_cmd, _ui, val) => { editor.textContent = val; return true; },
      createTreeWalker: rootNode => {
        const nodes = collectTextNodes(rootNode);
        let idx = -1;
        return { nextNode: () => (++idx < nodes.length ? nodes[idx] : null) };
      },
      addEventListener() {},
      removeEventListener() {},
    };

    return await pageAction({
      mode: 'send',
      expectedUrl: 'https://gemini.google.com/u/6/agent',
      prompt: promptText,
      sendMethod: 'button',
      runId: 'struct-' + Math.random().toString(36).slice(2, 8),
      runDeadline: Date.now() + timeoutMs + 2000,
      receiptHardTimeoutMs: timeoutMs,
      receiptIdleTimeoutMs: timeoutMs,
    });
  };

  try {
    // (a) Cross-bubble snake_case underscore preservation: windows_status + Check my_task now MUST confirm sent!
    const snakeOk = await runScenario({
      initialBubbles: ['Ran windows_status cleanly'],
      promptText: 'Check my_task now',
      onSendAppend: 'Check my_task now',
      timeoutMs: 3000,
    });
    assert.equal(snakeOk.status, 'sent', `windows_status + my_task must confirm sent (got ${JSON.stringify(snakeOk)})`);
    assert.equal(snakeOk.diagnosticProgress?.observations?.structuralFeedReceipt, true);

    // (b) Short needles MUST NOT false-confirm as substrings inside unrelated feed text
    const short1 = await runScenario({
      initialBubbles: [],
      promptText: '1',
      onSendAppend: '1 error',
      timeoutMs: 1000,
    });
    assert.equal(short1.status, 'unknown', 'short prompt "1" must NOT false-confirm against "1 error"');
    assert.notEqual(short1.diagnosticProgress?.observations?.structuralFeedReceipt, true);

    const shortOk = await runScenario({
      initialBubbles: [],
      promptText: 'ok',
      onSendAppend: 'token ok here',
      timeoutMs: 1000,
    });
    assert.equal(shortOk.status, 'unknown', 'short prompt "ok" must NOT false-confirm against "token ok here"');

    const shortContinue = await runScenario({
      initialBubbles: [],
      promptText: 'continue',
      onSendAppend: 'continue later',
      timeoutMs: 1000,
    });
    assert.equal(shortContinue.status, 'unknown', 'single-word prompt "continue" must NOT false-confirm against "continue later"');

    // (c) 2-3 char CJK prompt ("继续") MUST NOT substring-match unrelated text, while standalone "继续" DOES confirm
    const shortCjkFalse = await runScenario({
      initialBubbles: [],
      promptText: '继续',
      onSendAppend: '正在继续处理...',
      timeoutMs: 1000,
    });
    assert.equal(shortCjkFalse.status, 'unknown', 'short CJK prompt "继续" must NOT substring-match "正在继续处理..."');
    assert.notEqual(shortCjkFalse.diagnosticProgress?.observations?.structuralFeedReceipt, true);

    const exactCjk = await runScenario({
      initialBubbles: ['正在继续处理...'],
      promptText: '继续',
      onSendAppend: '继续',
      timeoutMs: 3000,
    });
    assert.equal(exactCjk.status, 'sent', `standalone CJK bubble "继续" must confirm sent (got ${JSON.stringify(exactCjk)})`);
    assert.equal(exactCjk.diagnosticProgress?.observations?.structuralFeedReceipt, true);

    // (d) Standalone exact short bubble DOES confirm sent
    const exactOk = await runScenario({
      initialBubbles: ['token ok here'],
      promptText: 'ok',
      onSendAppend: 'ok',
      timeoutMs: 3000,
    });
    assert.equal(exactOk.status, 'sent', `standalone bubble "ok" must confirm sent (got ${JSON.stringify(exactOk)})`);
    assert.equal(exactOk.diagnosticProgress?.observations?.structuralFeedReceipt, true);
  } finally {
    Object.assign(globalThis, saved);
  }
});

test('background.js fails closed when concurrent promotion rejects thread_1 -> thread_2 in observer and recovery verify probes', async () => {
  const pageActionInjections = [];
  let interceptTabGet = null;
  const h = await createBgHarness({
    tabs: [
      { id: 1, url: 'https://gemini.google.com/u/6/agent', title: 'Gemini Agent', active: true, discarded: false, frozen: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true },
      { id: 2, url: 'https://gemini.google.com/u/6/agent', title: 'Gemini Agent 2', active: false, discarded: false, frozen: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true },
    ],
    onExecuteScript: async details => {
      const args = details.args?.[0];
      if (details.func?.name === 'pageAction') {
        pageActionInjections.push({ tabId: details.target?.tabId, mode: args?.mode, expectedUrl: args?.expectedUrl });
        if (args?.mode === 'check' && args?.requireApprovalRun === true) {
          return [{
            frameId: 0,
            documentId: 'doc-' + details.target.tabId,
            result: {
              status: 'busy',
              diagnosticCode: 'decision-policy-acted',
              surface: 'inline-card',
              requestType: 'fallback-tool',
              policyOutcome: 'matched-click',
              decisionFingerprint: 'feed1234',
              optionCount: 2,
              assistantToken: 'turn:0:ask',
              assistantTextLen: 12,
            },
          }];
        }
      }
      return undefined;
    },
  });

  const origTabsGet = h.chrome.tabs.get;
  h.chrome.tabs.get = async id => {
    if (interceptTabGet) await interceptTabGet(id);
    return origTabsGet(id);
  };

  // 1. handlePagePromptObserved TOCTOU: task starts at /u/6/agent; right as observer calls tabs.get(1),
  //    storage already promoted to thread_1 while live tab navigated to thread_2 -> promoted === null MUST throw & inject 0 times!
  const started1 = await h.message({
    type: 'START', tabId: 1, targetUrl: 'https://gemini.google.com/u/6/agent',
    config: { prompt: 'Observer fail-closed', intervalMinutes: 20, decisionPolicy: { enabled: true, allowLocalFallback: true } },
  });
  assert.equal(started1.ok, true);
  const taskId1 = started1.job.id;
  pageActionInjections.length = 0;

  let observerTripped = false;
  interceptTabGet = async id => {
    if (id === 1 && !observerTripped) {
      observerTripped = true;
      // Real concurrent tabs.onUpdated promotes persisted + cached job to thread_1,
      // then the live tab jumps to a second thread_2 before tabs.get resolves!
      h.fireTabUpdated(1, { url: 'https://gemini.google.com/u/6/agent/thread_1' });
      await waitUntil(() => h.state.session.tasks[taskId1]?.url === 'https://gemini.google.com/u/6/agent/thread_1', 'concurrent thread_1 promotion');
      h.state.tabs[0].url = 'https://gemini.google.com/u/6/agent/thread_2';
    }
  };
  await h.message(
    { type: 'DECISION_CARD_OBSERVED', fingerprint: 'deadbeef', requestType: 'fallback-tool', optionCount: 2 },
    h.tabSender(1, { url: 'https://gemini.google.com/u/6/agent', tabUrl: 'https://gemini.google.com/u/6/agent', documentId: 'doc-1' }),
  );
  interceptTabGet = null;
  assert.equal(observerTripped, true);
  assert.equal(pageActionInjections.filter(x => x.tabId === 1).length, 0, `handlePagePromptObserved must perform 0 pageAction injections on rejected thread_2 (got ${JSON.stringify(pageActionInjections)})`);
  assert.equal(h.state.session.tasks[taskId1].url, 'https://gemini.google.com/u/6/agent/thread_1');

  // 2. handleRecoveryVerifyAlarmForTask TOCTOU: arm verifying-recovery on tab 2 at /u/6/agent;
  //    right as alarm calls tabs.get(2), real tabs.onUpdated promotes job to thread_1 while live tab moves to thread_2 -> 0 verify-recovery injections!
  const started2 = await h.message({
    type: 'START', tabId: 2, targetUrl: 'https://gemini.google.com/u/6/agent', parallel: true,
    config: { prompt: 'Recovery fail-closed', intervalMinutes: 20, decisionPolicy: { enabled: true, allowLocalFallback: true } },
  });
  assert.equal(started2.ok, true);
  const taskId2 = started2.job.id;
  const obs2 = await h.message(
    { type: 'DECISION_CARD_OBSERVED', fingerprint: 'feed1234', requestType: 'fallback-tool', optionCount: 2 },
    h.tabSender(2, { documentId: 'doc-2' }),
  );
  assert.equal(obs2.decisionHandled, true);
  assert.equal(h.state.session.tasks[taskId2].agentStatus?.state, 'verifying-recovery');
  pageActionInjections.length = 0;

  let recoveryTripped = false;
  interceptTabGet = async id => {
    if (id === 2 && !recoveryTripped) {
      recoveryTripped = true;
      h.fireTabUpdated(2, { url: 'https://gemini.google.com/u/6/agent/thread_1' });
      await waitUntil(() => h.state.session.tasks[taskId2]?.url === 'https://gemini.google.com/u/6/agent/thread_1', 'concurrent recovery thread_1 promotion');
      h.state.tabs[1].url = 'https://gemini.google.com/u/6/agent/thread_2';
    }
  };
  const origNow = Date.now;
  Date.now = () => origNow() + 15_000;
  try {
    for (const alarmFn of h.listeners.onAlarm) alarmFn({ name: 'ac-decision-recovery-verify' });
    await waitUntil(() => recoveryTripped, 'recovery alarm inspected tab 2');
    await delay(50);
  } finally {
    Date.now = origNow;
    interceptTabGet = null;
  }
  assert.equal(pageActionInjections.filter(x => x.tabId === 2 && x.mode === 'verify-recovery').length, 0, `handleRecoveryVerifyAlarmForTask must perform 0 verify-recovery injections on rejected thread_2 (got ${JSON.stringify(pageActionInjections)})`);
  assert.equal(h.state.session.tasks[taskId2].url, 'https://gemini.google.com/u/6/agent/thread_1');
});

test('background.js GET_STATE reports swVersion matching config.js BUNDLE_VERSION', async () => {
  const { BUNDLE_VERSION } = await import('../config.js');
  const h = await createBgHarness();
  const state = await h.message({ type: 'GET_STATE' });
  assert.equal(state.ok, true);
  assert.equal(state.swVersion, BUNDLE_VERSION);
});

test('popup formatDisplayTargetLabel and background defaultTargetTitle disambiguate Gemini Agent, Gem, and Chat', async () => {
  const popupSrc = readFile('popup.js');
  const fbMatch = popupSrc.match(/function fallbackTargetLabel\([\s\S]*?\n\}/);
  const fmtMatch = popupSrc.match(/function formatDisplayTargetLabel\([\s\S]*?\n\}/);
  assert.ok(fbMatch && fmtMatch, 'popup.js label helpers must exist');
  const fn = new Function('t', `${fbMatch[0]}\n${fmtMatch[0]}\nreturn formatDisplayTargetLabel;`)(s => s);
  assert.equal(fn('https://gemini.google.com/u/6/agent', 'Google Gemini'), 'Gemini Agent');
  assert.equal(fn('https://gemini.google.com/u/6/agent', ''), 'Gemini Agent');
  assert.equal(fn('https://gemini.google.com/u/6/agent/abc123', 'Gemini'), 'Gemini Agent');
  assert.equal(fn('https://gemini.google.com/u/6/gem/abc', 'Google Gemini'), 'Gemini Gem');
  assert.equal(fn('https://gemini.google.com/u/6/app/xyz', 'Google Gemini'), 'Gemini Chat');
  assert.equal(fn('https://gemini.google.com/u/6/app/xyz', 'My Research Chat'), 'My Research Chat');
  assert.equal(fn('https://gemini.google.com/u/6/agent/abc123', 'Custom Agent Thread'), 'Custom Agent Thread');

  const h = await createBgHarness({
    tabs: [
      { id: 1, url: 'https://gemini.google.com/u/6/agent', title: '', active: true, discarded: false, frozen: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true },
      { id: 2, url: 'https://gemini.google.com/u/6/gem/gem_1', title: '', active: false, discarded: false, frozen: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true },
      { id: 3, url: 'https://gemini.google.com/u/6/app/chat_1', title: '', active: false, discarded: false, frozen: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true },
    ],
  });
  const res = await h.message({ type: 'GET_STATE' });
  const byId = new Map((res.availableTargets || []).map(x => [x.id, x.title]));
  assert.equal(byId.get(1), 'Gemini Agent');
  assert.equal(byId.get(2), 'Gemini Gem');
  assert.equal(byId.get(3), 'Gemini Chat');
});

test('Gemini 1840-min deadlock regression: normal send clears lastTakeoverToken while approval-unclickable-sent is preserved in logs', async () => {
  let sentSeq = 0;
  let unclickableToken = 'unclickable:deadbeef';
  let phase = 'unclickable-1';
  const h = await createBgHarness({
    tabs: [
      { id: 1, url: 'https://gemini.google.com/u/6/agent', title: '\u200eGoogle\u00a0Gemini', active: true, discarded: false, frozen: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true },
    ],
    onExecuteScript: async details => {
      if (details.func?.name === 'pageInvocationState') {
        return [{ frameId: 0, documentId: 'doc-1', result: { state: 'absent' } }];
      }
      const args = details.args?.[0];
      if (args?.mode === 'check') {
        return [{ frameId: 0, documentId: 'doc-1', result: { status: 'ready', identity: null } }];
      }
      if (args?.isTakeoverReply === true) {
        return [{ frameId: 0, documentId: 'doc-1', result: { status: 'sent', assistantToken: 'takeover-reply-turn-' + (++sentSeq), assistantCount: sentSeq } }];
      }
      if (phase === 'unclickable-1') {
        return [{
          frameId: 0,
          documentId: 'doc-1',
          result: {
            status: 'blocked',
            diagnosticCode: 'approval-unclickable',
            surface: 'inline-card',
            takeoverAssistantToken: unclickableToken,
            takeoverLanguage: 'en',
            evidenceFlags: ['approval-card', 'unclickable-routine'],
            diagnosticProgress: { counters: { dispatchAttempts: 0, manualIntents: 0 } },
          },
        }];
      }
      if (phase === 'same-card-dedup') {
        assert.equal(args.lastTakeoverToken, unclickableToken, 'same-turn unclickable card keeps lastTakeoverToken before any normal send');
        return [{
          frameId: 0,
          documentId: 'doc-1',
          result: {
            status: 'busy',
            diagnosticCode: 'approval-required',
            surface: 'inline-card',
            evidenceFlags: ['approval-card', 'approval-unclickable-sent'],
            diagnosticProgress: { counters: { dispatchAttempts: 0, manualIntents: 0 } },
          },
        }];
      }
      if (phase === 'normal-send') {
        return [{ frameId: 0, documentId: 'doc-1', result: { status: 'sent', assistantToken: 'normal-turn-' + (++sentSeq), assistantCount: sentSeq } }];
      }
      if (phase === 'unclickable-2-after-normal-sends') {
        assert.equal(args.lastTakeoverToken, null, 'normal sends must clear stale lastTakeoverToken so identical routine card hashes cannot deadlock');
        return [{
          frameId: 0,
          documentId: 'doc-1',
          result: {
            status: 'blocked',
            diagnosticCode: 'approval-unclickable',
            surface: 'inline-card',
            takeoverAssistantToken: unclickableToken,
            takeoverLanguage: 'en',
            evidenceFlags: ['approval-card', 'unclickable-routine'],
            diagnosticProgress: { counters: { dispatchAttempts: 0, manualIntents: 0 } },
          },
        }];
      }
      return undefined;
    },
  });

  // Also verify invisible/NBSP "Google Gemini" title is normalized in GET_STATE.
  const stateBefore = await h.message({ type: 'GET_STATE' });
  assert.equal(stateBefore.availableTargets[0].title, 'Gemini Agent');

  const startRes = await h.message({
    type: 'START',
    tabId: 1,
    targetUrl: 'https://gemini.google.com/u/6/agent',
    config: {
      prompt: 'Keep working',
      intervalMinutes: 1,
      startImmediately: false,
      keepAwake: false,
      autoAllow: true,
      autoAllowPromptFallback: true,
      autoAuthorizeTakeover: true,
      fullAutoApproval: true,
    },
  });
  assert.equal(startRes.ok, true);
  assert.equal(startRes.job.title, 'Gemini Agent');

  // #482 -> #483: unclickable triggers auto approval-prompt-replied and stores lastTakeoverToken.
  await h.message({ type: 'SEND_NOW' });
  assert.equal(h.state.session.job.lastTakeoverToken, unclickableToken);

  // Before any normal send succeeds, repeating the same card deduplicates and preserves 'approval-unclickable-sent' in logs.
  phase = 'same-card-dedup';
  await h.message({ type: 'SEND_NOW' });
  const dedupLog = (h.state.local.logs || []).findLast(entry => entry.diagnostic?.code === 'approval-required');
  assert.ok(dedupLog, 'expected approval-required log entry');
  assert.deepEqual(dedupLog.diagnostic.evidence, ['approval-card', 'approval-unclickable-sent']);

  // #484-#492: confirmed normal sends advance the conversation and clear lastTakeoverToken.
  phase = 'normal-send';
  await h.message({ type: 'SEND_NOW' });
  assert.equal(h.state.session.job.lastTakeoverToken, null);
  assert.equal(h.state.session.job.sentCount, 1);

  // #493: a new unclickable card with the exact same text hash recovers via approval-prompt-replied instead of deadlocking.
  phase = 'unclickable-2-after-normal-sends';
  await h.message({ type: 'SEND_NOW' });
  assert.equal(h.state.session.job.lastTakeoverToken, unclickableToken);
  const repliedLogs = (h.state.local.logs || []).filter(entry => entry.diagnostic?.code === 'approval-prompt-replied');
  assert.equal(repliedLogs.length, 2, 'expected second approval-prompt-replied after normal send cleared stale token');
});

test('keepWarmAcquired persists active tabs in session storage across MV3 SW restarts and releases cleanly', async () => {
  const sharedLocal = {};
  const sharedSession = {};
  const tabs = [
    { id: 7, url: 'https://gemini.google.com/u/6/agent', title: 'Google Gemini', active: true, discarded: false, frozen: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true },
  ];
  const h1 = await createBgHarness({
    local: sharedLocal,
    session: sharedSession,
    tabs,
    onTabMessage: (_tabId, msg) => (msg?.type === 'AC_KEEP_WARM' ? { ok: true, keepWarm: msg.active === true } : { ok: true }),
  });
  const start = await h1.message({
    type: 'START',
    tabId: 7,
    targetUrl: 'https://gemini.google.com/u/6/agent',
    config: { prompt: 'Keep warm SW test', intervalMinutes: 10, startImmediately: false, keepAwake: false },
  });
  assert.equal(start.ok, true);
  await waitUntil(() => h1.state.session.activeKeepWarmTabs?.includes(7), 'tab 7 persisted in session activeKeepWarmTabs');
  await h1.message({ type: 'GET_TELEMETRY_SUMMARY' });
  assert.equal(h1.state.local.telemetryMeta.tabLifecycle.keepWarmAcquired, 1);
  assert.equal(h1.state.local.telemetryMeta.tabLifecycle.keepWarmReleased, 0);

  // Simulate MV3 Service Worker idle restart with the same storage state.
  const h2 = await createBgHarness({
    local: h1.state.local,
    session: h1.state.session,
    tabs,
    onTabMessage: (_tabId, msg) => (msg?.type === 'AC_KEEP_WARM' ? { ok: true, keepWarm: msg.active === true } : { ok: true }),
  });
  h2.fireTabUpdated(7, { status: 'complete' });
  await delay(40);
  await h2.message({ type: 'GET_TELEMETRY_SUMMARY' });
  assert.equal(h2.state.local.telemetryMeta.tabLifecycle.keepWarmAcquired, 1, 'SW restart must not double-count keepWarmAcquired');
  assert.equal(h2.state.local.telemetryMeta.tabLifecycle.keepWarmReleased, 0);

  // Pausing after SW restart must still send AC_KEEP_WARM(false) and increment keepWarmReleased.
  await h2.message({ type: 'PAUSE' });
  await waitUntil(
    () => h2.state.tabMessages.some(m => m.tabId === 7 && m.msg?.type === 'AC_KEEP_WARM' && m.msg?.active === false),
    'AC_KEEP_WARM false sent after SW restart',
  );
  await h2.message({ type: 'GET_TELEMETRY_SUMMARY' });
  assert.equal(h2.state.local.telemetryMeta.tabLifecycle.keepWarmReleased, 1);
  assert.deepEqual(h2.state.session.activeKeepWarmTabs, []);
});

test('onRemoved during cold SW startup before session hydration releases persisted tab without zombie entry', async () => {
  // Boot a fresh SW instance whose session.get('activeKeepWarmTabs') resolves slowly so onRemoved fires before hydration.
  const state = {
    local: {
      telemetryMeta: {
        schema: 8,
        swUptimeMs: 0,
        swBootCount: 1,
        swBootReason: 'startup',
        tabLifecycle: { keepWarmAcquired: 1, keepWarmReleased: 0, discarded: 0, frozen: 0, memWarns: 0, memReloads: 0, memReloadSkipped: 0 },
      },
    },
    session: { activeKeepWarmTabs: [42, 99] },
    tabs: [
      { id: 42, url: 'https://gemini.google.com/u/6/agent', title: 'Gemini Agent', active: true, discarded: false, frozen: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true },
      { id: 99, url: 'https://chatgpt.com/c/abc', title: 'ChatGPT', active: false, discarded: false, frozen: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true },
    ],
    alarms: new Map(),
  };
  let releaseHydration;
  const hydrationGate = new Promise(resolve => { releaseHydration = resolve; });
  let hydrationRequested;
  const hydrationRequestedPromise = new Promise(resolve => { hydrationRequested = resolve; });
  const listeners = { onMessage: [], onAlarm: [], onRemoved: [], onUpdated: [], onChanged: [], onStartup: [], onInstalled: [], onCommand: [], onPermAdded: [], onPermRemoved: [] };
  const makeArea = name => ({
    async get(keys) {
      if (name === 'session' && keys === 'activeKeepWarmTabs') {
        hydrationRequested();
        await hydrationGate;
      }
      if (keys === null || keys === undefined) return copy(state[name]);
      const list = Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(keys);
      const out = {};
      for (const k of list) {
        if (Object.hasOwn(state[name], k)) out[k] = copy(state[name][k]);
      }
      return out;
    },
    async set(value) { Object.assign(state[name], copy(value)); },
    async remove(key) { for (const k of Array.isArray(key) ? key : [key]) delete state[name][k]; },
    async setAccessLevel() {},
  });
  globalThis.chrome = {
    storage: { session: makeArea('session'), local: makeArea('local'), onChanged: { addListener: fn => listeners.onChanged.push(fn) } },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {}, async setTitle() {} },
    alarms: { async get() { return null; }, async clear() {}, async create() {}, onAlarm: { addListener: fn => listeners.onAlarm.push(fn) } },
    permissions: { async contains() { return true; }, onAdded: { addListener: fn => listeners.onPermAdded.push(fn) }, onRemoved: { addListener: fn => listeners.onPermRemoved.push(fn) } },
    power: { requestKeepAwake() {}, releaseKeepAwake() {} },
    windows: { async update(id) { return { id }; } },
    tabs: {
      async query() { return state.tabs.map(copy); },
      async get(id) { return copy(state.tabs.find(t => t.id === id)); },
      async update(id, upd) { return { id, ...upd }; },
      async reload() {},
      async sendMessage() { return { ok: true }; },
      onRemoved: { addListener: fn => listeners.onRemoved.push(fn) },
      onUpdated: { addListener: fn => listeners.onUpdated.push(fn) },
    },
    scripting: { async getRegisteredContentScripts() { return []; }, async registerContentScripts() {}, async unregisterContentScripts() {}, async executeScript() { return []; } },
    runtime: { id: 'ext-gap-test', getManifest: () => ({ version: '6.8.6' }), getPlatformInfo: async () => ({ os: 'win' }), getURL: p => p, reload() {}, onMessage: { addListener: fn => listeners.onMessage.push(fn) }, onStartup: { addListener: fn => listeners.onStartup.push(fn) }, onInstalled: { addListener: fn => listeners.onInstalled.push(fn) }, async sendMessage() {} },
    commands: { onCommand: { addListener: fn => listeners.onCommand.push(fn) } },
  };
  await import(`${bgUrl}?gap-cold-remove=${++bgSeq}`);
  await hydrationRequestedPromise;

  // Close tab 42 while hydrateActiveKeepWarmTabs() is still awaiting session.get('activeKeepWarmTabs').
  state.tabs = state.tabs.filter(t => t.id !== 42);
  for (const fn of listeners.onRemoved) fn(42);
  releaseHydration();

  await waitUntil(
    () => Array.isArray(state.session.activeKeepWarmTabs) && !state.session.activeKeepWarmTabs.includes(42),
    'dead tab 42 purged from session activeKeepWarmTabs',
  );
  await delay(30);
  const sendMsg = (msg) => new Promise(resolve => listeners.onMessage[0](msg, { id: 'ext-gap-test', url: 'chrome-extension://ext-gap-test/popup.html' }, resolve));
  await sendMsg({ type: 'GET_TELEMETRY_SUMMARY' });
  assert.deepEqual(state.session.activeKeepWarmTabs, [99], 'live tab 99 preserved and dead tab 42 must not resurrect');
  assert.equal(state.local.telemetryMeta.tabLifecycle.keepWarmReleased, 1, 'cold-SW onRemoved must increment keepWarmReleased exactly once');
});

test('popup formatDisplayTargetLabel strips invisible/NBSP characters from generic Google Gemini title', () => {
  const popupSrc = readFile('popup.js');
  const fbMatch = popupSrc.match(/function fallbackTargetLabel\([\s\S]*?\n\}/);
  const fmtMatch = popupSrc.match(/function formatDisplayTargetLabel\([\s\S]*?\n\}/);
  assert.ok(fbMatch && fmtMatch);
  const fn = new Function('t', `${fbMatch[0]}\n${fmtMatch[0]}\nreturn formatDisplayTargetLabel;`)(s => s);
  assert.equal(fn('https://gemini.google.com/u/6/agent', '\u200eGoogle\u00a0Gemini\u200b'), 'Gemini Agent');
  assert.equal(fn('https://gemini.google.com/u/6/gem/g1', '\ufeffGemini'), 'Gemini Gem');
});

test('adapter.js converts zero-side-effect pre-write exception into retryable blocked composer-unavailable with prewrite-exception flag and avoids deep-DOM stack overflow', async () => {
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    Node: globalThis.Node,
    chrome: globalThis.chrome,
  };
  try {
    globalThis.location = { href: 'https://chatgpt.com/dots/abc' };
    globalThis.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1, DOCUMENT_POSITION_FOLLOWING: 4, DOCUMENT_POSITION_CONTAINED_BY: 16 };
    globalThis.window = { getSelection: () => null };
    globalThis.chrome = {
      runtime: {
        id: 'ext-prewrite-test',
        onMessage: { addListener() {}, removeListener() {} },
        async sendMessage(msg) {
          if (msg?.type === 'CHECK_RUN') return { ok: true, allowed: true, runDeadline: Date.now() + 20_000 };
          return { ok: true };
        },
      },
    };
    globalThis.document = {
      visibilityState: 'visible',
      body: null,
      documentElement: null,
      addEventListener() {},
      removeEventListener() {},
      querySelector() { return null; },
      querySelectorAll() { throw new Error('SYNTHETIC_PREWRITE_DOM_FAULT'); },
    };

    const res = await pageAction({
      mode: 'send',
      expectedUrl: 'https://chatgpt.com/dots/abc',
      prompt: 'Safe check',
      runId: 'prewrite-fault-1',
      resultToken: 'tok-prewrite-1',
      runDeadline: Date.now() + 20_000,
      stopMarkers: [],
      persistentDelivery: true,
      unlimitedReadiness: true,
    });
    assert.equal(res.status, 'blocked', JSON.stringify(res));
    assert.equal(res.retryable, true);
    assert.equal(res.diagnosticCode, 'composer-unavailable');
    assert.equal(res.exceptionKind, 'prewrite-Error');
    assert.deepEqual(res.evidenceFlags, ['no-composer', 'prewrite-exception', 'prewrite-stage:boot', 'prewrite-err:Error']);
    assert.equal(JSON.stringify(res).includes('SYNTHETIC_PREWRITE_DOM_FAULT'), false, 'raw error message must never leak');
    assert.equal(res.diagnosticProgress.reason, 'composer-unavailable');
    assert.equal(res.diagnosticProgress.counters.domWrites, 0);
    assert.equal(res.diagnosticProgress.counters.dispatchAttempts, 0);

    // Verify extractOptionText handles deeply nested DOM (5,000 levels) iteratively without RangeError.
    const adapterSrc = readFile('adapter.js');
    const extractFnMatch = adapterSrc.match(/function extractOptionText\([\s\S]*?\n  \}/);
    assert.ok(extractFnMatch, 'extractOptionText must exist');
    const extractFn = new Function('Node', `${extractFnMatch[0]}\nreturn extractOptionText;`)({ TEXT_NODE: 3, ELEMENT_NODE: 1 });
    let leaf = { nodeType: 3, data: 'deep-ok' };
    for (let i = 0; i < 5000; i++) {
      leaf = {
        nodeType: 1,
        tagName: 'DIV',
        childElementCount: i === 0 ? 0 : 1,
        textContent: i === 0 ? 'deep-ok' : '',
        childNodes: [leaf],
        hasAttribute: () => false,
        getAttribute: () => null,
      };
    }
    assert.equal(extractFn(leaf, 100), 'deep-ok');
  } finally {
    globalThis.window = saved.window;
    globalThis.document = saved.document;
    globalThis.location = saved.location;
    globalThis.Node = saved.Node;
    globalThis.chrome = saved.chrome;
  }
});

test('adapter.js keeps post-side-effect exception fail-closed as status unknown (beforeinput and removeAttachments)', () => {
  const adapterSrc = readFile('adapter.js');
  // Confirm every pre-write DOM mutation site sets sideEffectOccurred = true and attachmentsRemoved === 0 is checked.
  assert.match(adapterSrc, /sideEffectOccurred\s*=\s*true;\s*removals\.add\(button\);\s*button\.click\(\)/);
  assert.match(adapterSrc, /sideEffectOccurred\s*=\s*true;\s*input\.value\s*=\s*'';\s*metrics\.counters\.attachmentsRemoved\+\+;/);
  assert.match(adapterSrc, /const beforeInput = \(\) => \{\s*sideEffectOccurred\s*=\s*true;\s*return editor\.dispatchEvent\(/);
  assert.match(adapterSrc, /metrics\.counters\.attachmentsRemoved\s*===\s*0/);
  assert.equal(adapterSrc.includes('preWritePhase'), false, 'unused preWritePhase removed');
});

test('adapter.js declares approval and unclickable fallback helpers strictly before action boot / if (!initial) (TDZ guard)', () => {
  const adapterSrc = readFile('adapter.js');
  const firstIfNoInitial = adapterSrc.indexOf('  if (!initial) {');
  const pausedResultIdx = adapterSrc.indexOf('  const pausedResult = ');
  assert.ok(firstIfNoInitial > 0 && pausedResultIdx > 0 && pausedResultIdx < firstIfNoInitial);
  for (const name of ['findApprovalPrompt', 'approvalCount', 'approvalWait', 'detectLang', 'tryBuildUnclickableRoutineFallback']) {
    const declIdx = adapterSrc.indexOf(`  const ${name} = `);
    assert.ok(declIdx > 0 && declIdx < pausedResultIdx, `${name} must be declared before pausedResult / if (!initial)`);
  }
});

test('background.js records closed-set prewrite exceptionKind into activityStats.exceptionByKind and drops raw strings', async () => {
  const { buildActivityExport } = await import('../activity-export.js');
  const h = await createBgHarness({
    tabs: [
      { id: 1, url: 'https://chatgpt.com/dots/prewrite-stats', title: 'Your dot', active: true, discarded: false, frozen: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true },
    ],
    onExecuteScript: async details => {
      if (details.func?.name === 'pageInvocationState') {
        return [{ frameId: 0, documentId: 'doc-1', result: { state: 'absent' } }];
      }
      const args = details.args?.[0];
      if (args?.mode === 'check') {
        return [{ frameId: 0, documentId: 'doc-1', result: { status: 'ready', identity: 'acct~dot' } }];
      }
      return [{
        frameId: 0,
        documentId: 'doc-1',
        result: {
          status: 'blocked',
          retryable: true,
          diagnosticCode: 'composer-unavailable',
          surface: 'page',
          exceptionKind: 'prewrite-ReferenceError',
          evidenceFlags: ['no-composer', 'prewrite-exception', 'prewrite-stage:no-composer-fallback', 'prewrite-err:ReferenceError', 'SECRET_LEAK'],
          diagnosticProgress: { counters: { dispatchAttempts: 0, manualIntents: 0, domWrites: 0 } },
        },
      }];
    },
  });
  const start = await h.message({
    type: 'START',
    tabId: 1,
    targetUrl: 'https://chatgpt.com/dots/prewrite-stats',
    config: { prompt: 'Check stats', intervalMinutes: 10, startImmediately: false, keepAwake: false, fullAutoApproval: true },
  });
  assert.equal(start.ok, true);
  await h.message({ type: 'SEND_NOW' });
  await waitUntil(() => (h.state.local.activityStats?.exceptionByKind?.['prewrite-ReferenceError'] || 0) === 1, 'exceptionByKind recorded');
  const logEntry = (h.state.local.logs || []).findLast(e => e.diagnostic?.code === 'composer-unavailable');
  assert.equal(logEntry.diagnostic.exceptionKind, 'prewrite-ReferenceError');
  assert.deepEqual(logEntry.diagnostic.evidence, ['no-composer', 'prewrite-exception', 'prewrite-stage:no-composer-fallback', 'prewrite-err:ReferenceError']);
  assert.equal(JSON.stringify(h.state.local).includes('SECRET_LEAK'), false);

  const exported = buildActivityExport({
    version: '6.8.6',
    logs: h.state.local.logs,
    activityStats: {
      ...h.state.local.activityStats,
      exceptionByKind: { ...h.state.local.activityStats.exceptionByKind, 'RAW_SECRET_NAME': 99 },
    },
    includeTimestamps: true,
  });
  assert.equal(exported.summary.exceptionByKind['prewrite-ReferenceError'], 1);
  assert.equal(Object.hasOwn(exported.summary.exceptionByKind, 'RAW_SECRET_NAME'), false);
  assert.deepEqual(exported.logs.findLast(e => e.diagnostic?.code === 'composer-unavailable').diagnostic.evidence, ['no-composer', 'prewrite-exception', 'prewrite-stage:no-composer-fallback', 'prewrite-err:ReferenceError']);
});
