import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const bgUrl = pathToFileURL(path.join(root, 'background.js')).href;

let seq = 0;
const copy = value => (value === undefined ? undefined : structuredClone(value));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label = 'condition', timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await delay(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const CJK_RE = /[\u4e00-\u9fff]/;

async function createHarness(seed = {}) {
  const listeners = {
    onMessage: [],
    onAlarm: [],
    onRemoved: [],
    onUpdated: [],
    onStartup: [],
    onInstalled: [],
    onCommand: [],
    onPermAdded: [],
    onPermRemoved: [],
    onChanged: [],
  };
  const state = {
    session: copy(seed.session || {}),
    local: copy(seed.local || { uiLanguage: 'en', config: { prompt: 'BASE_DRAFT', intervalMinutes: 5 } }),
    tabs: copy(seed.tabs || [
      { id: 1, url: 'https://chatgpt.com/c/alpha', title: 'Alpha Chat', windowId: 10, autoDiscardable: true },
      { id: 2, url: 'https://gemini.google.com/app/beta', title: 'Beta Gemini', windowId: 10, autoDiscardable: true },
      { id: 3, url: 'https://claude.ai/chat/gamma', title: 'Gamma Claude', windowId: 10, autoDiscardable: true },
      { id: 4, url: 'https://chatgpt.com/c/delta', title: 'Delta Chat', windowId: 10, autoDiscardable: true },
    ]),
    alarms: new Map(),
    createdUrls: [],
    updatedTabs: [],
    focusedWindows: [],
    injections: [],
    powerState: 'released',
    powerCalls: [],
    badge: { text: '', color: '', title: '' },
  };
  const grantedOrigins = new Set(seed.grantedOrigins || ['https://gemini.google.com/*', 'https://claude.ai/*']);
  const grantedPermissions = new Set(seed.grantedPermissions || ['power']);
  const manifestVersion = seed.version || '6.5.0';
  const h = {
    state,
    listeners,
    grantedOrigins,
    grantedPermissions,
    beforeStorageGet: seed.beforeStorageGet || null,
    beforeStorageSet: seed.beforeStorageSet || null,
    beforeStorageRemove: seed.beforeStorageRemove || null,
    pageResult: seed.pageResult || (args => args.mode === 'send' ? { status: 'sent', identity: 'id-' + args.expectedUrl } : { status: 'ready', identity: 'id-' + args.expectedUrl }),
    sends: () => state.injections.filter(item => item.args?.[0]?.mode === 'send'),
    chrome: null,
    extSender: (page = 'popup.html') => ({ id: 'ext-v630-test', url: `chrome-extension://ext-v630-test/${page}` }),
    tabSender: (tabId, url, documentId = 'doc-' + tabId) => ({
      id: 'ext-v630-test',
      frameId: 0,
      tab: { id: tabId, url },
      url,
      documentId,
    }),
  };

  const makeArea = name => ({
    async get(key) {
      await h.beforeStorageGet?.(name, key);
      if (key === null || key === undefined) return copy(state[name]);
      const keys = Array.isArray(key) ? key : (typeof key === 'string' ? [key] : Object.keys(key));
      return Object.fromEntries(keys.map(k => [k, copy(state[name][k])]));
    },
    async set(value) {
      await h.beforeStorageSet?.(name, value);
      Object.assign(state[name], copy(value));
      if (name === 'local') {
        const changes = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, { newValue: copy(v) }]));
        for (const fn of listeners.onChanged) fn(changes, 'local');
      }
    },
    async remove(key) {
      await h.beforeStorageRemove?.(name, key);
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
      requestKeepAwake(level) { state.powerState = level; state.powerCalls.push('request:' + level); },
      releaseKeepAwake() { state.powerState = 'released'; state.powerCalls.push('release'); },
    },
    windows: {
      async update(id, upd) { state.focusedWindows.push({ id, ...upd }); return { id }; },
    },
    tabs: {
      async query() { return state.tabs.map(copy); },
      async get(id) {
        const found = state.tabs.find(tab => tab.id === id);
        if (!found) throw new Error('No tab with id ' + id);
        return copy(found);
      },
      async create(opts) {
        state.createdUrls.push(opts);
        const tab = { id: state.tabs.length + 100, url: opts.url, title: opts.url, active: opts.active !== false, windowId: 10 };
        state.tabs.push(tab);
        return copy(tab);
      },
      async update(id, upd) {
        state.updatedTabs.push({ id, ...upd });
        const tab = state.tabs.find(t => t.id === id);
        if (tab) Object.assign(tab, upd);
        return copy(tab);
      },
      async reload() {},
      async sendMessage() { return { revoked: true }; },
      onRemoved: { addListener: fn => listeners.onRemoved.push(fn) },
      onUpdated: { addListener: fn => listeners.onUpdated.push(fn) },
    },
    scripting: {
      async getRegisteredContentScripts() { return []; },
      async registerContentScripts() {},
      async unregisterContentScripts() {},
      async executeScript(details) {
        state.injections.push({ target: copy(details.target), world: details.world, files: copy(details.files), args: copy(details.args), funcName: details.func?.name });
        if (Array.isArray(details.files)) {
          return [{ frameId: 0, documentId: 'doc-' + details.target.tabId }];
        }
        const args = details.args?.[0];
        if (details.func?.name === 'pageInvocationState') {
          return [{ frameId: 0, documentId: 'doc-' + details.target.tabId, result: { state: 'absent' } }];
        }
        const res = await h.pageResult(args, details);
        return [{ frameId: 0, documentId: 'doc-' + details.target.tabId, result: res }];
      },
    },
    runtime: {
      id: 'ext-v630-test',
      getManifest: () => ({ version: manifestVersion, optional_host_permissions: ['http://127.0.0.1/*', 'https://gemini.google.com/*', 'https://claude.ai/*'] }),
      getPlatformInfo: async () => ({ os: 'win' }),
      getURL: p => 'chrome-extension://ext-v630-test/' + p,
      reload() { state.reloaded = true; },
      onMessage: { addListener: fn => listeners.onMessage.push(fn) },
      onStartup: { addListener: fn => listeners.onStartup.push(fn) },
      onInstalled: { addListener: fn => listeners.onInstalled.push(fn) },
      async sendMessage() {},
    },
    commands: { onCommand: { addListener: fn => listeners.onCommand.push(fn) } },
  };

  globalThis.chrome = h.chrome;
  await import(`${bgUrl}?mt-test=${++seq}`);
  await delay(20);

  h.message = (message, sender = h.extSender()) => new Promise(resolve => {
    listeners.onMessage[0](message, sender, resolve);
  });
  h.fireAlarm = (name = 'agent-continue-heartbeat') => {
    for (const fn of listeners.onAlarm) fn({ name });
  };
  return h;
}

test('a late periodic heartbeat after PAUSE clears itself without dispatching', async () => {
  const h = await createHarness();
  const start = await h.message({ type: 'START', tabId: 1, targetUrl: 'https://chatgpt.com/c/alpha',
    config: { prompt: 'Late heartbeat', intervalMinutes: 10, keepAwake: false } });
  assert.equal(start.ok, true);
  const paused = await h.message({ type: 'PAUSE' });
  assert.equal(paused.ok, true);
  assert.equal(paused.job.enabled, false);
  const name = 'agent-continue-heartbeat';
  assert.equal(h.state.alarms.has(name), false);
  const before = h.sends().length;
  h.state.alarms.set(name, { name, scheduledTime: Date.now(), periodInMinutes: 1 });
  h.fireAlarm(name);
  await until(() => !h.state.alarms.has(name), 'clear late heartbeat');
  assert.equal(h.sends().length, before);
});

test('parallel START on two origins keeps both active, preserves config, and isolates PAUSE_TASK', async () => {
  const h = await createHarness();
  const baseConfig = { prompt: 'BASE_DRAFT', intervalMinutes: 5 };
  h.state.local.config = copy(baseConfig);

  const rA = await h.message({
    type: 'START',
    tabId: 1,
    targetUrl: 'https://chatgpt.com/c/alpha',
    config: { prompt: 'Prompt Alpha', intervalMinutes: 10, keepAwake: false },
  });
  assert.equal(rA.ok, true, JSON.stringify(rA));
  assert.equal(rA.job.enabled, true);

  // Save a draft config that must NOT be overwritten when parallel START adds Tab B
  h.state.local.config = copy({ prompt: 'USER_EDITOR_DRAFT', intervalMinutes: 7 });

  const rB = await h.message({
    type: 'START',
    parallel: true,
    tabId: 2,
    targetUrl: 'https://gemini.google.com/app/beta',
    config: { prompt: 'Prompt Beta', intervalMinutes: 5, keepAwake: true },
  });
  assert.equal(rB.ok, true);
  assert.equal(h.state.local.config.prompt, 'USER_EDITOR_DRAFT', 'parallel START must not overwrite local.config while task A runs');
  assert.equal(h.state.powerState, 'system', 'keepAwake enabled by task B');

  const st = await h.message({ type: 'GET_STATE' });
  assert.equal(st.ok, true);
  assert.equal(st.tasks.length, 2);
  assert.equal(st.activeTaskId, rB.job.id);
  assert.equal(st.job.id, rB.job.id);
  assert.equal(st.maxTasks, 8);
  assert.equal(st.parallelStats.enabled, 2);
  assert.equal(st.parallelStats.maxConcurrent, 3);
  assert.equal(Object.hasOwn(st.tasks[0], 'prompt'), false, 'task summaries must strip prompt text');
  assert.equal(h.state.alarms.get('agent-continue-heartbeat')?.periodInMinutes, 1);
  assert.equal(h.state.badge.text, '2');

  // Start an in-flight send on B, then PAUSE_TASK on A 鈥?B must NOT be cancelled!
  const bSendDeferred = deferred();
  h.pageResult = args => args.mode === 'send' && args.expectedUrl.includes('gemini')
    ? bSendDeferred.promise
    : { status: 'ready', identity: 'id-' + args.expectedUrl };
  const bRound = h.message({ type: 'SEND_NOW_TASK', taskId: rB.job.id });
  await until(() => h.sends().length === 1, 'B send in flight');
  const bRunId = h.sends()[0].args[0].runId;

  const pausedA = await h.message({ type: 'PAUSE_TASK', taskId: rA.job.id });
  assert.equal(pausedA.ok, true);
  assert.equal(pausedA.job.enabled, false);

  const checkB = await h.message({ type: 'CHECK_RUN', runId: bRunId }, h.tabSender(2, 'https://gemini.google.com/app/beta'));
  assert.equal(checkB.allowed, true, 'PAUSE_TASK on A must not cancel B');
  assert.equal(h.state.alarms.has('agent-continue-heartbeat'), true, 'alarm stays armed for B');
  assert.equal(h.state.powerState, 'system', 'power stays awake for B');

  bSendDeferred.resolve({ status: 'sent', identity: 'id-https://gemini.google.com/app/beta' });
  const bDone = await bRound;
  assert.equal(bDone.ok, true);
  assert.equal(bDone.job.sentCount, 1);

  // Now PAUSE_TASK on B releases power and clears alarm
  await h.message({ type: 'PAUSE_TASK', taskId: rB.job.id });
  assert.equal(h.state.alarms.has('agent-continue-heartbeat'), false);
  assert.equal(h.state.powerState, 'released');
});

test('MAX_PARALLEL_TASKS cap enforces 8 tasks with EN localized error (zero CJK leak)', async () => {
  const tabs = Array.from({ length: 9 }, (_, i) => ({
    id: i + 1,
    url: `https://chatgpt.com/c/slot-${i + 1}`,
    title: `Chat ${i + 1}`,
    windowId: 10,
    autoDiscardable: true,
  }));
  const h = await createHarness({ tabs });
  for (let i = 1; i <= 8; i++) {
    const res = await h.message({
      type: 'START',
      parallel: true,
      tabId: i,
      targetUrl: tabs[i - 1].url,
      config: { prompt: `P${i}`, intervalMinutes: 5 },
    });
    assert.equal(res.ok, true, `task ${i} should succeed`);
  }
  const ninth = await h.message({
    type: 'START',
    parallel: true,
    tabId: 9,
    targetUrl: tabs[8].url,
    config: { prompt: 'P9', intervalMinutes: 5 },
  });
  assert.equal(ninth.ok, false);
  assert.equal(CJK_RE.test(ninth.error), false, `EN error leaked CJK: ${ninth.error}`);
  assert.match(ninth.error, /8 parallel tasks/i);

  // Replacing an existing integer tabId succeeds even at cap
  const replaced = await h.message({
    type: 'START',
    parallel: true,
    tabId: 3,
    targetUrl: tabs[2].url,
    config: { prompt: 'P3-new', intervalMinutes: 5 },
  });
  assert.equal(replaced.ok, true);
  assert.equal(Object.keys(h.state.session.tasks).length, 8);
});

test('ownExtensionPage allowlist blocks content script senders for all new parallel commands', async () => {
  const h = await createHarness();
  const contentSender = h.tabSender(1, 'https://chatgpt.com/c/alpha');
  for (const type of ['SELECT_ACTIVE_TASK', 'PAUSE_TASK', 'RESUME_TASK', 'SEND_NOW_TASK', 'REMOVE_TASK', 'PAUSE_ALL', 'RESUME_ALL', 'SEND_NOW']) {
    const res = await h.message({ type, taskId: 'x' }, contentSender);
    assert.equal(res.ok, false, `${type} must reject content script sender`);
    assert.equal(CJK_RE.test(res.error), false);
  }
});

test('REMOVE_TASK pauses sending task first, RELOAD blocks if any task sending, and tabs.onRemoved preserves orphan', async () => {
  const h = await createHarness();
  const r1 = await h.message({ type: 'START', parallel: true, tabId: 1, targetUrl: 'https://chatgpt.com/c/alpha', config: { prompt: 'A', intervalMinutes: 5 } });
  const r2 = await h.message({ type: 'START', parallel: true, tabId: 2, targetUrl: 'https://gemini.google.com/app/beta', config: { prompt: 'B', intervalMinutes: 5 } });

  // Switch active to r2, send on r1 (non-active) -> RELOAD_EXTENSION_FOR_UPDATE must still block!
  await h.message({ type: 'SELECT_ACTIVE_TASK', taskId: r2.job.id });
  const sendDef = deferred();
  h.pageResult = args => args.mode === 'send' ? sendDef.promise : { status: 'ready', identity: 'id-' + args.expectedUrl };
  const r1Send = h.message({ type: 'SEND_NOW_TASK', taskId: r1.job.id });
  await until(() => h.sends().length === 1);
  const reloadBlocked = await h.message({ type: 'RELOAD_EXTENSION_FOR_UPDATE' });
  assert.equal(reloadBlocked.ok, false);
  assert.equal(reloadBlocked.error, 'send_in_progress');

  // REMOVE_TASK on r1 pauses and removes it, leaving r2 intact
  const removed = await h.message({ type: 'REMOVE_TASK', taskId: r1.job.id });
  assert.equal(removed.ok, true);
  assert.equal(removed.removed, true);
  assert.equal(removed.activeTaskId, r2.job.id);
  sendDef.resolve({ status: 'cancelled' });
  await r1Send;
  assert.equal(Object.keys(h.state.session.tasks).length, 1);

  // tabs.onRemoved on r2 MUST NOT delete r2 鈥?sets tabId: null orphan
  h.state.tabs = h.state.tabs.filter(t => t.id !== 2);
  h.listeners.onRemoved[0](2);
  await delay(40);
  assert.equal(h.state.session.tasks[r2.job.id]?.tabId, null);
  assert.equal(h.state.session.tasks[r2.job.id]?.enabled, true);
});

test('strict runId routing rejects stale runId without tabId fallback', async () => {
  const h = await createHarness();
  const r1 = await h.message({ type: 'START', parallel: true, tabId: 1, targetUrl: 'https://chatgpt.com/c/alpha', config: { prompt: 'A', intervalMinutes: 5 } });
  const sendDef = deferred();
  h.pageResult = args => args.mode === 'send' ? sendDef.promise : { status: 'ready', identity: 'id-' + args.expectedUrl };
  const runP = h.message({ type: 'SEND_NOW_TASK', taskId: r1.job.id });
  await until(() => h.sends().length === 1);
  const args = h.sends()[0].args[0];

  const staleCheck = await h.message({ type: 'CHECK_RUN', runId: 'wrong-stale-run-id' }, h.tabSender(1, 'https://chatgpt.com/c/alpha'));
  assert.equal(staleCheck.allowed, false);

  const staleResult = await h.message({
    type: 'PAGE_RESULT',
    runId: 'wrong-stale-run-id',
    resultToken: args.resultToken,
    result: { status: 'sent' },
  }, h.tabSender(1, 'https://chatgpt.com/c/alpha'));
  assert.equal(staleResult.ok, false);

  sendDef.resolve({ status: 'sent', identity: 'id-https://chatgpt.com/c/alpha' });
  await runP;
});

test('drainDueTasks enforces MAX_CONCURRENT_DISPATCH=3, ORIGIN_STAGGER_MS=1200, and drains 4th task in finally', async () => {
  const h = await createHarness();
  const r1 = await h.message({ type: 'START', parallel: true, tabId: 1, targetUrl: 'https://chatgpt.com/c/alpha', config: { prompt: 'A', intervalMinutes: 5 } });
  const r2 = await h.message({ type: 'START', parallel: true, tabId: 2, targetUrl: 'https://gemini.google.com/app/beta', config: { prompt: 'B', intervalMinutes: 5 } });
  const r3 = await h.message({ type: 'START', parallel: true, tabId: 3, targetUrl: 'https://claude.ai/chat/gamma', config: { prompt: 'C', intervalMinutes: 5 } });
  const r4 = await h.message({ type: 'START', parallel: true, tabId: 4, targetUrl: 'https://chatgpt.com/c/delta', config: { prompt: 'D', intervalMinutes: 5 } });

  const past = Date.now() - 10_000;
  for (const id of [r1.job.id, r2.job.id, r3.job.id, r4.job.id]) {
    h.state.session.tasks[id].nextAt = past;
  }

  const sendDefs = new Map();
  h.pageResult = args => {
    if (args.mode !== 'send') return { status: 'ready', identity: 'id-' + args.expectedUrl };
    if (!sendDefs.has(args.expectedUrl)) sendDefs.set(args.expectedUrl, deferred());
    return sendDefs.get(args.expectedUrl).promise;
  };

  h.fireAlarm();
  await until(() => h.sends().length === 3, '3 distinct origins start immediately');
  const firstUrls = h.sends().map(s => s.args[0].expectedUrl).sort();
  assert.equal(firstUrls.includes('https://gemini.google.com/app/beta'), true);
  assert.equal(firstUrls.includes('https://claude.ai/chat/gamma'), true);
  const cgStarted = firstUrls.filter(u => u.startsWith('https://chatgpt.com'));
  assert.equal(cgStarted.length, 1, 'second chatgpt.com tab must be staggered');

  // Resolve all 3 first sends; the 4th task should drain after stagger window
  for (const def of sendDefs.values()) def.resolve({ status: 'sent' });
  await until(() => h.sends().length === 4, '4th staggered task drains', 3000);
});

test('partial local write failure on paused task preserves sibling resumeTasks and records per-task fence', async () => {
  const h = await createHarness();
  const rA = await h.message({ type: 'START', parallel: true, tabId: 1, targetUrl: 'https://chatgpt.com/c/alpha', config: { prompt: 'A', intervalMinutes: 5 } });
  const rB = await h.message({ type: 'START', parallel: true, tabId: 2, targetUrl: 'https://gemini.google.com/app/beta', config: { prompt: 'B', intervalMinutes: 5 } });

  const futureDeadline = Date.now() + 30_000;
  h.state.local.resumeTasks[rA.job.id].submissionFenceUntil = futureDeadline;
  let injectedFail = 0;
  h.beforeStorageSet = (area, val) => {
    if (area === 'local' && Object.hasOwn(val, 'resumeTasks') && val.resumeTasks?.[rA.job.id]?.enabled === false) {
      injectedFail += 1;
      throw new Error('SYNTHETIC_LOCAL_WRITE_FAILURE');
    }
  };
  const pausedA = await h.message({ type: 'PAUSE_TASK', taskId: rA.job.id });
  assert.equal(pausedA.ok, true);
  assert.ok(injectedFail >= 1);
  assert.equal(Object.hasOwn(h.state.local.resumeTasks, rA.job.id), false, 'failed paused task removed from resumeTasks');
  assert.equal(Object.hasOwn(h.state.local.resumeTasks, rB.job.id), true, 'sibling task preserved in resumeTasks');
  assert.ok(h.state.local.submissionFenceByTask?.[rA.job.id] >= futureDeadline, 'per-task fence recorded');
  assert.equal(h.state.local.submissionFenceByTask?.[rB.job.id], undefined, 'sibling task has no fence');
});

test('DIALOG_EXCEPTION unknown-modal dedups per task+tab instead of cross-task logs.at(-1)', async () => {
  const h = await createHarness();
  await h.message({ type: 'START', parallel: true, tabId: 1, targetUrl: 'https://chatgpt.com/c/alpha', config: { prompt: 'A', intervalMinutes: 5 } });
  await h.message({ type: 'START', parallel: true, tabId: 2, targetUrl: 'https://gemini.google.com/app/beta', config: { prompt: 'B', intervalMinutes: 5 } });

  const res1 = await h.message(
    { type: 'DIALOG_EXCEPTION', kind: 'unknown-modal', surface: 'modal', evidence: ['role-dialog'] },
    h.tabSender(1, 'https://chatgpt.com/c/alpha')
  );
  assert.equal(res1.ok, true);
  assert.equal(res1.deduplicated, undefined);

  const res2 = await h.message(
    { type: 'DIALOG_EXCEPTION', kind: 'unknown-modal', surface: 'modal', evidence: ['role-dialog'] },
    h.tabSender(2, 'https://gemini.google.com/app/beta')
  );
  assert.equal(res2.ok, true);
  assert.equal(res2.deduplicated, undefined, 'different task must NOT be deduplicated via logs.at(-1)');

  const res1Dup = await h.message(
    { type: 'DIALOG_EXCEPTION', kind: 'unknown-modal', surface: 'modal', evidence: ['role-dialog'] },
    h.tabSender(1, 'https://chatgpt.com/c/alpha')
  );
  assert.equal(res1Dup.deduplicated, true);
});

test('PAUSE_ALL, RESUME_ALL skip reasons, CLEAR_DATA preserves acLastSeenWhatsNewVersion, permissions.onRemoved pauses all affected origins', async () => {
  const h = await createHarness();
  h.state.local.acLastSeenWhatsNewVersion = '6.2.0';
  const rA = await h.message({ type: 'START', parallel: true, tabId: 1, targetUrl: 'https://chatgpt.com/c/alpha', config: { prompt: 'A', intervalMinutes: 5, maxSends: 1 } });
  const rB = await h.message({ type: 'START', parallel: true, tabId: 2, targetUrl: 'https://gemini.google.com/app/beta', config: { prompt: 'B', intervalMinutes: 5 } });
  const rC = await h.message({ type: 'START', parallel: true, tabId: 3, targetUrl: 'https://claude.ai/chat/gamma', config: { prompt: 'C', intervalMinutes: 5 } });

  // Revoke Gemini permission -> only rB should pause
  h.grantedOrigins.delete('https://gemini.google.com/*');
  h.listeners.onPermRemoved[0]();
  await delay(50);
  assert.equal(h.state.session.tasks[rA.job.id].enabled, true);
  assert.equal(h.state.session.tasks[rB.job.id].enabled, false);
  assert.equal(h.state.session.tasks[rC.job.id].enabled, true);

  // PAUSE_ALL stops remaining tasks
  const pa = await h.message({ type: 'PAUSE_ALL' });
  assert.equal(pa.ok, true);
  assert.equal(pa.pausedCount, 2);

  // Mark rA at maxSends limit, restore Gemini, test RESUME_ALL skips rA only
  h.state.session.tasks[rA.job.id].sentCount = 1;
  h.grantedOrigins.add('https://gemini.google.com/*');
  const ra = await h.message({ type: 'RESUME_ALL' });
  assert.equal(rA.ok, true, JSON.stringify(rA));
  assert.deepEqual(ra.resumed.sort(), [rB.job.id, rC.job.id].sort());
  assert.equal(ra.skipped.length, 1);
  assert.equal(ra.skipped[0].id, rA.job.id);

  const cleared = await h.message({ type: 'CLEAR_DATA' });
  assert.equal(cleared.ok, true);
  assert.equal(h.state.local.acLastSeenWhatsNewVersion, '6.2.0', 'acLastSeenWhatsNewVersion must survive CLEAR_DATA');
  assert.equal(h.state.session.tasks, undefined);
});

test('onInstalled opens whats-new.html once per version update, reuses existing tab, and respects connectRes.opened', async () => {
  const h = await createHarness({ version: '6.5.0' });
  // Update with missing previousVersion -> skips whats-new.html
  h.listeners.onInstalled[0]({ reason: 'update' });
  await delay(40);
  assert.equal(h.state.createdUrls.some(o => o.url.includes('whats-new.html')), false);

  // Update with same version -> skips whats-new.html
  h.listeners.onInstalled[0]({ reason: 'update', previousVersion: '6.5.0' });
  await delay(40);
  assert.equal(h.state.createdUrls.some(o => o.url.includes('whats-new.html')), false);

  // Real version bump (never paired bridge -> connectRes.opened === false -> active: true)
  h.listeners.onInstalled[0]({ reason: 'update', previousVersion: '6.2.0' });
  await delay(50);
  const created = h.state.createdUrls.find(o => o.url.includes('whats-new.html'));
  assert.ok(created, 'whats-new.html must open on real update');
  assert.equal(created.active, true);
  assert.equal(h.state.local.acLastSeenWhatsNewVersion, '6.5.0');

  // Repeating same version -> skipped
  h.state.createdUrls.length = 0;
  h.listeners.onInstalled[0]({ reason: 'update', previousVersion: '6.2.0' });
  await delay(50);
  assert.equal(h.state.createdUrls.length, 0);

  // If paired Windows Bridge disconnected, connect.html opens active and whats-new.html opens inactive (reusing tab!)
  h.state.local.acLastSeenWhatsNewVersion = '6.1.0';
  h.state.local.acExtToken = 'tok-123';
  h.state.createdUrls.length = 0;
  h.listeners.onInstalled[0]({ reason: 'update', previousVersion: '6.2.0' });
  await delay(100);
  const connectCreated = h.state.createdUrls.find(o => o.url.includes('connect.html'));
  assert.ok(connectCreated);
  assert.equal(h.state.createdUrls.filter(o => o.url.includes('whats-new.html')).length, 0, 'existing whats-new tab should be reused');
});

test('auto-allow-off preflight fix: immediate handoff, evidence stripping, and handbackBlocked guard', async () => {
  // 1. startImmediately + autoAllow + routine approval-required -> immediate handoff, no duplicate preflight log, no 60s wait
  const h1 = await createHarness({
    pageResult: args => args.mode === 'check'
      ? { status: 'busy', diagnosticCode: 'approval-required', surface: 'inline-card', optionKind: 'allow-once', optionCount: 2, evidenceFlags: ['approval-card', 'auto-allow-off'] }
      : { status: 'sent', identity: 'id-https://chatgpt.com/c/alpha' },
  });
  const res1 = await h1.message({
    type: 'START',
    tabId: 1,
    targetUrl: 'https://chatgpt.com/c/alpha',
    config: { prompt: 'Run', intervalMinutes: 5, autoAllow: true, startImmediately: true },
  });
  assert.equal(res1.ok, true);
  assert.equal(h1.sends().length, 1, 'must dispatch immediate runRoundForTask bypassing 60s wait');
  assert.equal((h1.state.local.logs || []).some(e => e.diagnostic?.code === 'approval-required'), false, 'must skip duplicate preflight approval-required log');

  // 2. startImmediately: false + autoAllow: true -> strips misleading auto-allow-off flag
  const h2 = await createHarness({
    pageResult: () => ({ status: 'busy', diagnosticCode: 'approval-required', surface: 'inline-card', optionKind: 'allow-once', optionCount: 2, evidenceFlags: ['approval-card', 'auto-allow-off'] }),
  });
  await h2.message({
    type: 'START',
    tabId: 1,
    targetUrl: 'https://chatgpt.com/c/alpha',
    config: { prompt: 'Run', intervalMinutes: 5, autoAllow: true, startImmediately: false },
  });
  const prefLog2 = (h2.state.local.logs || []).find(e => e.diagnostic?.code === 'approval-required');
  assert.ok(prefLog2);
  assert.equal(prefLog2.diagnostic.evidence.includes('auto-allow-off'), false, 'must strip auto-allow-off when autoAllow is enabled');
  assert.equal(prefLog2.diagnostic.evidence.includes('approval-card'), true);

  // 3. handbackBlocked when optionKind is give-control-back without autoAuthorizeTakeover
  const h3 = await createHarness({
    pageResult: () => ({ status: 'busy', diagnosticCode: 'approval-required', surface: 'inline-card', optionKind: 'give-control-back', optionCount: 2, evidenceFlags: ['approval-card'] }),
  });
  const res3 = await h3.message({
    type: 'START',
    tabId: 1,
    targetUrl: 'https://chatgpt.com/c/alpha',
    config: { prompt: 'Run', intervalMinutes: 5, autoAllow: true, autoAuthorizeTakeover: false, startImmediately: true },
  });
  assert.equal(res3.ok, true);
  assert.equal(h3.sends().length, 0, 'handback option without autoAuthorizeTakeover must NOT immediately dispatch');
  assert.equal(res3.job.needsAttention, true);
});

test('multi-task recovery verify alarm and onStartup drain multiple tasks independently', async () => {
  const h = await createHarness();
  const rA = await h.message({ type: 'START', parallel: true, tabId: 1, targetUrl: 'https://chatgpt.com/c/alpha', config: { prompt: 'A', intervalMinutes: 5, fullAutoApproval: true } });
  const rB = await h.message({ type: 'START', parallel: true, tabId: 2, targetUrl: 'https://gemini.google.com/app/beta', config: { prompt: 'B', intervalMinutes: 5 } });

  // Verify onStartup arms multiplexed alarm for all enabled tasks
  h.state.alarms.clear();
  h.listeners.onStartup[0]();
  await until(() => h.state.alarms.has('agent-continue-heartbeat'), 'onStartup arms multiplexed alarm');
  assert.equal(h.state.alarms.get('agent-continue-heartbeat').periodInMinutes, 1);

  // Verify commands.onCommand pauses activeTaskId without touching sibling
  h.listeners.onCommand[0]('toggle-running');
  await until(() => h.state.session.tasks[rB.job.id].enabled === false, 'command pauses active task B');
  assert.equal(h.state.session.tasks[rA.job.id].enabled, true, 'sibling task A stays running after command toggle');

  // Verify recovery alarm with two pending tasks clears only settled one and keeps alarm armed
  h.state.session.tasks[rB.job.id].enabled = true;
  const now = Date.now();
  h.state.session.tasks[rA.job.id].agentStatus = { state: 'verifying-recovery', requestType: 'alternative-choice', policyOutcome: 'matched-click', sinceAt: now, decisionFingerprint: 'abcd1234', recoveryStep: 1, lastVerifiedAt: now };
  h.state.session.tasks[rA.job.id].pendingRecovery = { decisionFingerprint: 'abcd1234', requestType: 'alternative-choice', actedAt: now - 5000, verifyStep: 1, prevAssistantToken: 'tok-0', prevAssistantTextLen: 10, dismissedLogged: false, resumedLogged: false, progressLogged: false };
  h.state.session.tasks[rB.job.id].agentStatus = { state: 'verifying-recovery', requestType: 'alternative-choice', policyOutcome: 'matched-click', sinceAt: now, decisionFingerprint: 'ef012345', recoveryStep: 1, lastVerifiedAt: now };
  h.state.session.tasks[rB.job.id].pendingRecovery = { decisionFingerprint: 'ef012345', requestType: 'alternative-choice', actedAt: now - 5000, verifyStep: 1, prevAssistantToken: 'tok-0', prevAssistantTextLen: 10, dismissedLogged: false, resumedLogged: false, progressLogged: false };
  h.pageResult = args => {
    if (args.mode === 'verify-recovery' && args.expectedUrl.includes('alpha')) {
      return { status: 'ready', cardDismissed: true, agentResumed: true, progressObserved: true };
    }
    return { status: 'ready', cardDismissed: false, agentResumed: false, progressObserved: false };
  };
  h.fireAlarm('ac-decision-recovery-verify');
  await until(() => h.state.session.tasks[rA.job.id].pendingRecovery === undefined, 'task A recovery settles');
  assert.ok(h.state.session.tasks[rB.job.id].pendingRecovery, 'task B recovery stays pending');
  assert.equal(h.state.alarms.has('ac-decision-recovery-verify'), true, 'recovery alarm remains armed for task B');
});
