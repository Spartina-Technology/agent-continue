import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(process.env.EXTENSION_ROOT || fileURLToPath(new URL('..', import.meta.url)));
const { pageAction, pageInvocationState } = await import(pathToFileURL(path.join(root, 'adapter.js')));

test('generation errors never fall through to send or reset exhausted budgets under pressure', () => {
  const source = pageAction.toString();
  const start = source.indexOf('if (errorRetryBtn) {');
  const end = source.indexOf('const pausedResult =', start);
  assert.ok(start > 0 && end > start);
  const counts = new Map();
  let clicks = 0;
  const retry = vm.runInNewContext('(turn, nowMs) => { const errorRetryBtn = {}, messageKey = () => turn; ' +
    source.slice(start, end).trim().replace(/;$/, ''), {
    errorTurnCounts: counts, retryMap: new WeakMap(), metrics: { observations: {} },
    scope: {}, lastMessageNode: () => null,
    clickTargetDom: () => clicks++, result: (status, message, code) => ({status, code}),
  });
  for (let i = 1; i <= 5; i++) retry('old', i * 16000);
  assert.equal(clicks, 5);
  assert.equal(retry('old', 96000)?.code, 'agent-busy');
  for (let i = 1; i < 256; i++) retry('turn-' + i, 100000);
  assert.equal(counts.size, 256);
  for (let i = 0; i < 100; i++) assert.equal(retry('extra-' + i, 120000).status, 'busy');
  assert.equal(retry('old', 140000).code, 'agent-busy');
  assert.equal(counts.size, 256);
  assert.equal(clicks, 260);
});

function harness(pending = new Map()) {
  const listeners = new Set();
  const context = vm.createContext({ URL, __agentContinuePageInvocationsV1: pending, chrome: { runtime: { id: 'synthetic-extension',
    onMessage: { addListener: listener => listeners.add(listener), removeListener: listener => listeners.delete(listener) },
  } } });
  const invoke = vm.runInContext(`(${pageAction.toString()})`, context);
  const observe = vm.runInContext(`(${pageInvocationState.toString()})`, context);
  const args = { mode: 'send', runId: 'synthetic-run', resultToken: 'synthetic-token', expectedUrl: 'invalid-url' };
  return { invoke, observe, args, listeners, size: () => vm.runInContext('__agentContinuePageInvocationsV1.size', context) };
}

test('uncaught page setup failure settles the exact invocation without exposing exception data', async () => {
  const h = harness();
  const first = await h.invoke(h.args);
  assert.equal(first.status, 'unknown');
  const observed = h.observe(h.args);
  assert.equal(observed.state, 'settled');
  assert.equal(observed.result, first);
  assert.equal(await h.invoke(h.args), first);
  assert.equal(h.listeners.size, 0);
  assert.deepEqual(Object.keys(observed).sort(), ['result', 'state']);
  assert.deepEqual(Object.keys(first).sort(), ['diagnosticProgress', 'message', 'status']);
  assert.equal(first.diagnosticProgress.counters.pageAdmissions, 1);
  assert.equal(JSON.stringify(first).includes('invalid-url'), false);
});

test('invocation tokens cannot join another run and unknown tokens expose no registry data', async () => {
  const h = harness();
  await h.invoke(h.args);
  const foreign = { ...h.args, runId: 'different-run' };
  assert.equal((await h.invoke(foreign)).status, 'cancelled');
  assert.equal(h.observe(foreign).state, 'absent');
  assert.equal(h.observe({ ...h.args, resultToken: 'missing-token' }).state, 'absent');
  assert.equal(h.size(), 1);
});

test('saturated page refuses new work but joins existing runs and reuses settled capacity', async () => {
  const pending = new Map();
  const h = harness(pending);
  const response = { status: 'sent' };
  for (let i = 0; i < 8; i++) pending.set('pending-' + i, {
    runId: h.args.runId, state: 'running', promise: Promise.resolve(response),
  });
  for (let i = 0; i < 50; i++) {
    const args = { ...h.args, resultToken: 'new-' + i };
    const rejected = await h.invoke(args);
    assert.equal(rejected.status, 'busy');
    assert.equal(rejected.diagnosticCode, 'agent-busy');
    assert.equal(rejected.retryable, true);
    assert.deepEqual({ ...rejected.diagnosticProgress.counters }, { pageAdmissions: 0, dispatchAttempts: 0, manualIntents: 0 });
    assert.equal(h.observe(args).state, 'absent');
  }
  assert.equal(h.size(), 8);
  assert.equal(h.listeners.size, 0);
  const original = { ...h.args, resultToken: 'pending-0' };
  assert.equal(await h.invoke(original), response);
  assert.equal((await h.invoke({ ...original, runId: 'foreign' })).status, 'cancelled');
  pending.get('pending-3').state = 'settled';
  await h.invoke(h.args);
  assert.equal(h.size(), 8);
  assert.equal(h.observe(h.args).state, 'settled');
  assert.equal(h.observe(original).state, 'running');
  assert.equal(pending.has('pending-3'), false);
});

test('settled page entries remain bounded while the newest result stays readable', async () => {
  const h = harness();
  for (let index = 0; index < 20; index++) await h.invoke({ ...h.args, resultToken: `synthetic-${index}` });
  assert.equal(h.size(), 8);
  assert.equal(h.observe({ ...h.args, resultToken: 'synthetic-0' }).state, 'absent');
  assert.equal(h.observe({ ...h.args, resultToken: 'synthetic-19' }).state, 'settled');
  assert.equal(h.listeners.size, 0);
});
