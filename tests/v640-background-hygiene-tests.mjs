// Synthetic unit tests for Agent Continue v6.4.0 Workstream 2 (background hygiene & recovery).
import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(process.env.EXTENSION_ROOT || path.dirname(here));
const { createDeliveryTrace, updateDeliveryTrace, sanitizeDeliveryDiagnostics } = await import(
  pathToFileURL(path.join(root, 'delivery-diagnostics.js'))
);
const { buildActivityExport } = await import(
  pathToFileURL(path.join(root, 'activity-export.js'))
);

const chatUrl = 'https://chatgpt.com/c/v640-ws2-synth';
const claudeUrl = 'https://claude.ai/chat/v640-ws2-synth';
const alarmName = 'agent-continue-heartbeat';
const copy = value => (value === undefined ? undefined : structuredClone(value));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let importId = 0;

async function until(condition, description = 'expected state', attempts = 250) {
  for (let i = 0; i < attempts; i += 1) {
    if (await condition()) return;
    await delay(2);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

function makeEvent() {
  const listeners = [];
  return {
    listeners,
    addListener(cb) { listeners.push(cb); },
    removeListener(cb) {
      const idx = listeners.indexOf(cb);
      if (idx >= 0) listeners.splice(idx, 1);
    },
    emit(...args) { for (const cb of listeners) cb(...args); },
  };
}

async function harness(seed = {}) {
  const state = {
    session: copy(seed.session || {}),
    local: copy(seed.local || {}),
    alarms: new Map(seed.alarms || []),
    tabs: new Map((seed.tabs || [{ id: 7, url: chatUrl, active: true, status: 'complete' }])
      .map(tab => [tab.id, { title: 'Synthetic', autoDiscardable: true, ...copy(tab) }])),
    permissionGranted: seed.permissionGranted ?? true,
    injections: [],
  };

  const makeArea = name => ({
    async get(key) {
      await h.beforeStorageGet?.(name, key);
      const keys = Array.isArray(key) ? key : [key];
      return Object.fromEntries(keys.map(k => [k, copy(state[name][k])]));
    },
    async set(value) {
      await h.beforeStorageSet?.(name, value);
      Object.assign(state[name], copy(value));
    },
    async remove(key) {
      await h.beforeStorageRemove?.(name, key);
      const keys = Array.isArray(key) ? key : [key];
      for (const k of keys) delete state[name][k];
    },
    async setAccessLevel() {},
  });

  const storageChanges = makeEvent();
  const localArea = makeArea('local');
  const origLocalSet = localArea.set;
  localArea.set = async value => {
    const prev = copy(state.local);
    await origLocalSet(value);
    const changes = Object.fromEntries(
      Object.keys(value).map(k => [k, { oldValue: prev[k], newValue: copy(state.local[k]) }])
    );
    storageChanges.emit(changes, 'local');
  };

  const messageEvent = makeEvent();
  const alarmEvent = makeEvent();
  const tabUpdated = makeEvent();
  const tabRemoved = makeEvent();
  const startupEvent = makeEvent();
  const installedEvent = makeEvent();

  const chrome = {
    storage: { session: makeArea('session'), local: localArea, onChanged: storageChanges },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {}, async setTitle() {} },
    alarms: {
      async get(name) { return state.alarms.get(name); },
      async clear(name) { return state.alarms.delete(name); },
      async create(name, value) { state.alarms.set(name, { name, ...value }); },
      onAlarm: alarmEvent,
    },
    permissions: {
      async contains() { return state.permissionGranted; },
      onAdded: makeEvent(),
      onRemoved: makeEvent(),
    },
    power: { requestKeepAwake() {}, releaseKeepAwake() {} },
    commands: { onCommand: makeEvent() },
    tabs: {
      async query(query = {}) {
        return [...state.tabs.values()]
          .filter(tab => !query.active || tab.active)
          .filter(tab => !query.url || (Array.isArray(query.url) ? query.url : [query.url]).some(p => {
            const prefix = p.replace(/\*.*$/, '');
            return tab.url?.startsWith(prefix);
          }))
          .map(copy);
      },
      async get(id) {
        if (!state.tabs.has(id)) throw new Error('Tab not found');
        return copy(state.tabs.get(id));
      },
      async update(id, info) {
        const tab = state.tabs.get(id);
        if (!tab) throw new Error('Tab not found');
        Object.assign(tab, info);
        return copy(tab);
      },
      async sendMessage() { return { ok: true }; },
      async reload() {},
      onUpdated: tabUpdated,
      onRemoved: tabRemoved,
    },
    scripting: {
      async executeScript(details) {
        const args = details.args || [];
        const fnName = details.func?.name || '';
        state.injections.push({ tabId: details.target?.tabId, fnName, args: copy(args) });
        if (fnName === 'pageInvocationState') {
          return [{ frameId: 0, documentId: 'doc-synth-1', result: { exists: false } }];
        }
        const firstArg = args[0] || {};
        const value = await h.pageResult(firstArg, details);
        return [{ frameId: 0, documentId: 'doc-synth-1', result: value }];
      },
      async registerContentScripts() {},
      async unregisterContentScripts() {},
      async getRegisteredContentScripts() { return []; },
    },
    runtime: {
      id: 'synth-ext-id',
      getURL(p = '') { return `chrome-extension://synth-ext-id/${p}`; },
      getManifest() { return { version: '6.4.0', name: 'Agent Continue' }; },
      async sendMessage() {},
      onMessage: messageEvent,
      onStartup: startupEvent,
      onInstalled: installedEvent,
    },
  };

  globalThis.chrome = chrome;
  const h = {
    state,
    chrome,
    beforeStorageGet: null,
    beforeStorageSet: null,
    beforeStorageRemove: null,
    pageResult: async args => (args.mode === 'check'
      ? { status: 'ready', identity: 'id-1' }
      : { status: 'sent', assistantToken: 'ok', assistantCount: 1, diagnosticProgress: { stage: 'receipt', counters: { dispatchAttempts: 1, pageAdmissions: 1 } } }),
    async message(msg, sender = { id: 'synth-ext-id', url: 'chrome-extension://synth-ext-id/popup.html' }) {
      return new Promise((resolve, reject) => {
        let settled = false;
        const respond = value => { if (!settled) { settled = true; resolve(value); } };
        try {
          for (const cb of messageEvent.listeners) cb(msg, sender, respond);
        } catch (err) {
          reject(err);
        }
      });
    },
    async start(overrides = {}, tabId = 7, url = chatUrl) {
      const config = {
        prompt: 'SYNTHETIC PROMPT',
        intervalMinutes: 10,
        maxSends: 0,
        mode: 'repeat',
        ...overrides,
      };
      const res = await h.message({ type: 'START', config, tabId, targetUrl: url });
      assert.equal(res.ok, true, `START failed: ${res.error || JSON.stringify(res)}`);
      return res;
    },
  };

  const url = `${pathToFileURL(path.join(root, 'background.js')).href}?v640ws2=${++importId}`;
  await import(url);
  await delay(10);
  return h;
}

test('receipt-timeout round-trips through delivery-diagnostics, activity-export, and background queue-loop', async () => {
  const base = createDeliveryTrace(1, 1000);
  const updated = updateDeliveryTrace(base, { state: 'unknown', stage: 'receipt', reason: 'receipt-timeout' }, 2500);
  assert.equal(updated.reason, 'receipt-timeout');
  assert.equal(sanitizeDeliveryDiagnostics(updated)?.reason, 'receipt-timeout');

  const exported = buildActivityExport({
    logs: [{ at: 2500, event: 'unconfirmed', diagnostic: { code: 'receipt-timeout', stage: 'receipt' } }],
    deliveries: [updated],
    activityStats: { totalLogged: 1, countsByEvent: { unconfirmed: 1 }, countsByCode: { 'receipt-timeout': 1 } },
  });
  assert.equal(exported.logs[0].diagnostic.code, 'receipt-timeout');
  assert.equal(exported.deliveries[0].reason, 'receipt-timeout');
  assert.equal(exported.summary.countsByCode['receipt-timeout'], 1);

  const h = await harness();
  await h.start({ mode: 'queue-loop', queue: [{ text: 'MSG_A' }, { text: 'MSG_B' }], intervalMinutes: 10 });
  h.pageResult = async args => {
    if (args.mode === 'check') return { status: 'ready', identity: 'id-1' };
    return {
      status: 'unknown',
      diagnosticCode: 'receipt-timeout',
      diagnosticProgress: { stage: 'receipt', counters: { dispatchAttempts: 1, pageAdmissions: 1 } },
    };
  };
  const sendRes = await h.message({ type: 'SEND_NOW' });
  assert.equal(sendRes.job.enabled, true, 'queue-loop receipt-timeout must advance instead of pausing');
  assert.equal(sendRes.job.queueIndex, 1, 'queue-loop should advance to next queue item');
  assert.equal(sendRes.job.lastDiagnosticCode, 'receipt-timeout');

  await until(() => h.state.local.deliveryDiagnostics?.at(-1)?.reason === 'receipt-timeout', 'receipt-timeout trace');
  assert.equal(h.state.local.deliveryDiagnostics.at(-1).state, 'unknown');
  assert.ok(h.state.local.logs?.some(entry => entry.diagnostic?.code === 'receipt-timeout'));
});

test('unbound-tab retries suppress empty blocked/page/starting snapshots while keeping revokedPermission incident traces', async () => {
  const h = await harness();
  await h.start({ intervalMinutes: 1 });
  const firstSend = await h.message({ type: 'SEND_NOW' });
  assert.equal(firstSend.job.sentCount, 1);
  await until(() => h.state.local.deliveryDiagnostics?.some(t => t.state === 'sent'), 'initial sent trace');
  const sentSnapshotCount = h.state.local.deliveryDiagnostics.length;

  // Close the tab so resolveTarget returns unboundTabRetry: true
  h.state.tabs.delete(7);
  for (let i = 0; i < 4; i += 1) {
    const res = await h.message({ type: 'SEND_NOW' });
    assert.equal(res.job.enabled, true);
  }
  await delay(40);
  assert.equal(
    h.state.local.deliveryDiagnostics.length,
    sentSnapshotCount,
    'empty unbound-tab retries must not evict or append to deliveryDiagnostics'
  );
  assert.equal(h.state.local.deliveryDiagnostics.at(-1).state, 'sent');

  // Revoked optional site permission must STILL persist an incident trace
  const hRevoked = await harness({
    tabs: [{ id: 9, url: claudeUrl, active: true, status: 'complete' }],
    permissionGranted: true,
  });
  await hRevoked.start({ intervalMinutes: 1 }, 9, claudeUrl);
  hRevoked.state.permissionGranted = false;
  const revokedRes = await hRevoked.message({ type: 'SEND_NOW' });
  assert.equal(revokedRes.job.enabled, false, 'revoked permission should pause job');
  await until(
    () => (hRevoked.state.local.incidentDeliveries || []).some(t => t.reason === 'composer-unavailable'),
    'revoked permission incident trace'
  );
});

test('unbound-tab exponential backoff 60->120->300->900s and onUpdated clamp only when backed off', async () => {
  const h = await harness();
  await h.start({ intervalMinutes: 10 });
  h.state.tabs.delete(7);

  const expectedBackoffs = [60_000, 120_000, 300_000, 900_000, 900_000];
  for (const expected of expectedBackoffs) {
    const before = Date.now();
    const res = await h.message({ type: 'SEND_NOW' });
    const delta = res.job.nextAt - before;
    assert.ok(delta >= expected - 2000 && delta <= expected + 5000, `expected ~${expected}ms, got ${delta}ms`);
  }

  // Simulate tab URL re-appearing while backed off WITH stale non-null tabId (MAJOR #3)
  h.state.tabs.set(12, { id: 12, url: chatUrl, active: true, status: 'complete', autoDiscardable: true });
  const beforeUpdate = Date.now();
  h.chrome.tabs.onUpdated.emit(12, { url: chatUrl, status: 'complete' }, copy(h.state.tabs.get(12)));
  await until(() => (h.state.session.job.nextAt - beforeUpdate) < 10_000, 'onUpdated clamp for backed-off unbound task with stale non-null tabId');

  // Verify normal future schedule without backoff is NOT accelerated
  const saved = {
    ...copy(h.state.session.job),
    id: 'task-normal-future',
    enabled: true,
    tabId: null,
    phase: 'idle',
    nextAt: Date.now() + 600_000,
    url: 'https://chatgpt.com/c/normal-future',
  };
  const hNormal = await harness({
    session: { job: copy(saved), tasks: { [saved.id]: copy(saved) }, activeTaskId: saved.id },
    local: { resumeJob: copy(saved) },
    tabs: [{ id: 15, url: saved.url, active: true, status: 'complete' }],
  });
  hNormal.chrome.tabs.onUpdated.emit(15, { url: saved.url, status: 'complete' }, copy(hNormal.state.tabs.get(15)));
  await until(() => hNormal.state.session.job.tabId === 15, 'normal orphan rebind');
  assert.ok(hNormal.state.session.job.nextAt > Date.now() + 60_000, 'normal future schedule must not accelerate');
});

test('chunk-mismatch / chunk-unconfirmed circuit breaker preserves non-full-auto pause, never accelerates 20m interval, and resets on sent', async () => {
  // Non-full-auto still pauses immediately
  for (const code of ['chunk-mismatch', 'chunk-unconfirmed']) {
    const hPause = await harness();
    await hPause.start({ intervalMinutes: 20, fullAutoApproval: false });
    hPause.pageResult = async args => (args.mode === 'check'
      ? { status: 'ready', identity: 'id-1' }
      : { status: 'blocked', retryable: true, diagnosticCode: code, diagnosticProgress: { counters: { dispatchAttempts: 0, manualIntents: 0 } } });
    const res = await hPause.message({ type: 'SEND_NOW' });
    assert.equal(res.job.enabled, false, `${code} must pause non-full-auto job`);
    assert.equal(res.job.lastDiagnosticCode, code);
  }

  // Full-auto with 20m interval never accelerates below 20m
  const hLong = await harness();
  await hLong.start({ intervalMinutes: 20, fullAutoApproval: true });
  hLong.pageResult = async args => (args.mode === 'check'
    ? { status: 'ready', identity: 'id-1' }
    : { status: 'blocked', retryable: true, diagnosticCode: 'chunk-mismatch', diagnosticProgress: { counters: { dispatchAttempts: 0, manualIntents: 0 } } });
  const beforeLong = Date.now();
  const longRes = await hLong.message({ type: 'SEND_NOW' });
  assert.equal(longRes.job.enabled, true);
  assert.ok(longRes.job.nextAt - beforeLong >= 20 * 60_000 - 2000, '20m interval must never accelerate');

  // Full-auto with 1m interval escalates 60s -> 300s -> 900s and resets on sent
  const hShort = await harness();
  await hShort.start({ intervalMinutes: 1, fullAutoApproval: true });
  hShort.pageResult = async args => (args.mode === 'check'
    ? { status: 'ready', identity: 'id-1' }
    : { status: 'blocked', retryable: true, diagnosticCode: 'chunk-unconfirmed', diagnosticProgress: { counters: { dispatchAttempts: 0, manualIntents: 0 } } });
  for (const expected of [60_000, 300_000, 900_000]) {
    const before = Date.now();
    const res = await hShort.message({ type: 'SEND_NOW' });
    const delta = res.job.nextAt - before;
    assert.ok(delta >= expected - 2000 && delta <= expected + 5000, `expected ~${expected}ms, got ${delta}ms`);
  }

  // Reset on sent
  hShort.pageResult = async args => (args.mode === 'check'
    ? { status: 'ready', identity: 'id-1' }
    : { status: 'sent', assistantToken: 'ok', assistantCount: 1, diagnosticProgress: { stage: 'receipt', counters: { dispatchAttempts: 1, pageAdmissions: 1 } } });
  assert.equal((await hShort.message({ type: 'SEND_NOW' })).job.sentCount, 1);

  hShort.pageResult = async args => (args.mode === 'check'
    ? { status: 'ready', identity: 'id-1' }
    : { status: 'blocked', retryable: true, diagnosticCode: 'chunk-mismatch', diagnosticProgress: { counters: { dispatchAttempts: 0, manualIntents: 0 } } });
  const beforeReset = Date.now();
  const afterResetRes = await hShort.message({ type: 'SEND_NOW' });
  const resetDelta = afterResetRes.job.nextAt - beforeReset;
  assert.ok(resetDelta >= 58_000 && resetDelta <= 65_000, `after sent reset expected ~60s, got ${resetDelta}ms`);
});

test('diagnosticsHealth stays degraded on failing batch and recovers to available on next clean batch preserving writeFailures', async () => {
  const h = await harness();
  await h.start({ intervalMinutes: 10 });

  let failDiagSetOnce = true;
  h.beforeStorageSet = (name, value) => {
    if (name === 'local' && failDiagSetOnce && Object.hasOwn(value, 'deliveryDiagnostics')) {
      failDiagSetOnce = false;
      throw new Error('SYNTHETIC_TRANSIENT_DIAG_WRITE_ERROR');
    }
  };

  // First send triggers transient write failure -> both session & local become degraded
  await h.message({ type: 'SEND_NOW' });
  await until(
    () => h.state.session.diagnosticsHealth?.persistence === 'degraded'
      && h.state.local.diagnosticsHealth?.persistence === 'degraded',
    'degraded diagnosticsHealth in session and local'
  );
  const failuresAfterError = h.state.session.diagnosticsHealth.writeFailures;
  assert.ok(failuresAfterError >= 1);

  // Second send succeeds cleanly -> recovers both session & local to available while keeping writeFailures
  await h.message({ type: 'SEND_NOW' });
  await until(
    () => h.state.session.diagnosticsHealth?.persistence === 'available'
      && h.state.local.diagnosticsHealth?.persistence === 'available',
    'recovered diagnosticsHealth in session and local'
  );
  assert.equal(h.state.session.diagnosticsHealth.writeFailures, failuresAfterError);
  assert.equal(h.state.local.diagnosticsHealth.writeFailures, failuresAfterError);

  // Third clean batch must KEEP local & session at available (BLOCKER #1 regression guard)
  await h.message({ type: 'SEND_NOW' });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(h.state.session.diagnosticsHealth.persistence, 'available');
  assert.equal(h.state.local.diagnosticsHealth.persistence, 'available');
  assert.equal(h.state.session.diagnosticsHealth.writeFailures, failuresAfterError);
  assert.equal(h.state.local.diagnosticsHealth.writeFailures, failuresAfterError);
});
