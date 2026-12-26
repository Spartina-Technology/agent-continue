import { evictionCounts } from '../delivery-diagnostics.js';
import { markSend, readSentTrace } from './sent-trace.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeDeliveryDiagnostics, createDeliveryTrace, updateDeliveryTrace } from '../delivery-diagnostics.js';
import { buildActivityExport, readExportHealth } from '../activity-export.js';

test('session read failure preserves local diagnostics without claiming current health', async () => {
  const stored = { writeFailures: 2, persistence: 'available' };
  const live = { writeFailures: 4, persistence: 'degraded' };
  assert.equal(await readExportHealth({ get: async () => ({ diagnosticsHealth: live }) }, stored), live);
  assert.equal(await readExportHealth({ get: async () => ({}) }, stored), stored);
  for (const session of [undefined, { get: async () => { throw new Error(secret); } }]) {
    const report = exportActivity({ diagnosticsHealth: await readExportHealth(session, stored) });
    assert.deepEqual(report.diagnosticsHealth, { writeFailures: 2, persistence: 'unknown' });
    assert.ok(!JSON.stringify(report).includes(secret));
  }
});

test('rolling eviction totals retain only bounded state and receipt counts', () => {
  const totals = evictionCounts({sent: 110, error: -1, secret: 'private'}, [
    {state:'sent',stage:'receipt',reason:'receipt-confirmed'},
    {state:'unknown'}, {state:'running'}, {state:'error'}, {state:'sent',stage:'dispatch'}
  ]);
  const exported = exportActivity({deliveryEvictions:{...totals, extra:'private'}});
  assert.deepEqual(exported.coverage.evictedSnapshots, {
    sent:112, 'manual-sent':0, unknown:1, running:1, error:1, blocked:0,
    interrupted:0, cancelled:0, confirmedReceipts:1, automaticReceipts:1, manualReceipts:0, unclassifiedReceipts:0
  });
});

test('130 sends across rolling windows preserve receipt source without attributing legacy totals', () => {
  let totals = { confirmedReceipts: 7, sent: 7 };
  for (let i = 0; i < 130; i++) {
    totals = evictionCounts(totals, [i % 10 === 0
      ? { state: 'manual-sent', stage: 'receipt', reason: 'manual-receipt-confirmed' }
      : { state: 'sent', stage: 'receipt', reason: 'receipt-confirmed' }]);
  }
  const counts = exportActivity({ deliveryEvictions: totals }).coverage.evictedSnapshots;
  assert.equal(counts.confirmedReceipts, 137);
  assert.equal(counts.automaticReceipts, 117);
  assert.equal(counts.manualReceipts, 13);
  assert.equal(counts.unclassifiedReceipts, 7);
  assert.equal(evictionCounts({ ...counts, manualReceipts: 900 }).unclassifiedReceipts, 137);
});

const now = Date.UTC(2026, 10, 10, 12);
const secret = 'SYNTHETIC_PRIVATE https://example.invalid/private C:\\private\\prompt.txt';
const counterNames = ['pageAdmissions', 'modelWrites', 'domWrites', 'textChunks', 'slowChunks', 'rejectedChunks', 'chunkRestarts', 'prefixRewriteRestarts', 'chunkSettlementRestarts', 'chunkUnserializableChecks', 'chunkUnserializableRestarts', 'chunkUnserializableRecoveries', 'chunkDifferences', 'insertedBlankSeparators', 'fillCalls', 'readinessChecks',
  'authorizationChecks', 'grantRequests', 'grantReadbacks', 'retiredReadbacks', 'dispatchAttempts', 'batchedChunks', 'chunkInputEvents',
  'receiptChecks', 'manualIntents', 'attachmentsRemoved', 'transportErrors', 'preSubmitTransportBackoffs', 'leaseRenewals', 'documentChanges', 'emptyComposerRecoveries'];
const timingNames = ['modelWriteMs', 'domWriteMs', 'maxModelWriteMs', 'maxDomWriteMs', 'serializationMs', 'maxSerializationMs',
  'maxPreSubmitTransportBackoffMs', 'elapsedMs', 'stageElapsedMs'];
const observationNames = ['hidden', 'sendPresent', 'sendEnabled', 'composerPresent', 'busy', 'manualPending'];
const reasons = ['starting', 'prepared', 'ready', 'waiting-send', 'send-unavailable', 'send-ambiguous',
  'unsupported-view', 'composer-unavailable', 'composer-changed', 'view-changed', 'not-editable',
  'attachments', 'busy', 'expired', 'page-mismatch', 'target-mismatch', 'invalid-arguments', 'invalid-method',
  'invalid-phase', 'invalid-url', 'empty-payload', 'commit-state-unavailable', 'model-not-synchronous',
  'receipt-unavailable', 'dispatched', 'already-dispatched', 'dispatch-error', 'commit-error',
  'manual-submission', 'cancelled', 'transport-pending', 'transport-rejected', 'result-missing',
  'grant-pending', 'grant-accepted', 'awaiting-receipt', 'receipt-confirmed', 'manual-receipt-confirmed',
  'document-replaced', 'worker-interrupted', 'diagnostics-write-failed', 'unknown'];
const exportActivity = extra => buildActivityExport({ extensionVersion: '3.0.12', now, ...extra });

test('pre-send waits survive export without raw transport errors, and remain absent on legacy traces', () => {
  const initial = createDeliveryTrace(1, now);
  const first = updateDeliveryTrace(initial, {
    stage: 'prepare', reason: 'transport-rejected', counters: { preSubmitTransportBackoffs: 1 },
    timings: { maxPreSubmitTransportBackoffMs: 150 }, rawError: secret,
  }, now + 1);
  const final = updateDeliveryTrace(first, {
    state: 'cancelled', reason: 'cancelled', counters: { preSubmitTransportBackoffs: 3, rawError: secret },
    timings: { maxPreSubmitTransportBackoffMs: 600, rawError: secret },
  }, now + 2);
  const legacy = createDeliveryTrace(2, now);
  delete legacy.counters.preSubmitTransportBackoffs;
  delete legacy.timings.maxPreSubmitTransportBackoffMs;
  const exported = exportActivity({ deliveries: [final, legacy] });
  assert.deepEqual(exported.deliveries.map(value =>
    [value.counters.preSubmitTransportBackoffs, value.timings.maxPreSubmitTransportBackoffMs]), [[3, 600], [undefined, undefined]]);
  assert.equal(JSON.stringify(exported).includes(secret), false);
});

test('empty composer recovery is exported as fixed counters without draft content', () => {
  const trace = updateDeliveryTrace(createDeliveryTrace(1, now), {
    stage: 'prepare', reason: 'empty-composer', counters: { emptyComposerRecoveries: 3 },
    prompt: secret, draft: secret,
  }, now + 100);
  const exported = exportActivity({ deliveries: [trace] });
  assert.equal(trace.reason, 'empty-composer');
  assert.equal(trace.counters.emptyComposerRecoveries, 3);
  assert.ok(JSON.stringify(exported).includes('emptyComposerRecoveries'));
  assert.equal(JSON.stringify(exported).includes(secret), false);
});

test('new traces have a complete bounded typed shape and use a supplied clock', () => {
  const trace = createDeliveryTrace(1, now);
  assert.deepEqual(trace, {
    sequence: 1, startedAt: now, updatedAt: now, state: 'running', stage: 'page', reason: 'starting', method: 'none', resultChannel: 'none',
    counters: Object.fromEntries(counterNames.map(key => [key, 0])),
    timings: Object.fromEntries(timingNames.map(key => [key, 0])), observations: {},
    history: [{ elapsedMs: 0, stage: 'page', reason: 'starting' }], droppedHistory: 0,
  });
  assert.deepEqual(sanitizeDeliveryDiagnostics(JSON.parse(JSON.stringify(trace))), trace);
});

test('invalid required fields and unsafe epoch clocks are rejected without coercion', () => {
  for (const value of [null, [], true, 1, secret, {}, new Error(secret)]) {
    assert.equal(sanitizeDeliveryDiagnostics(value), null);
  }
  for (const sequence of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '1', true, NaN, Infinity]) {
    assert.throws(() => createDeliveryTrace(sequence, now), TypeError);
    assert.equal(sanitizeDeliveryDiagnostics({ ...createDeliveryTrace(1, now), sequence }), null);
  }
  for (const clock of [-1, 1.5, 8_640_000_000_000_001, '100', null, NaN, Infinity]) {
    assert.throws(() => createDeliveryTrace(1, clock), TypeError);
    assert.throws(() => updateDeliveryTrace(createDeliveryTrace(1, now), {}, clock), TypeError);
  }
  for (const patch of [{ startedAt: secret }, { updatedAt: now - 1 }, { state: secret }, { stage: secret }]) {
    assert.equal(sanitizeDeliveryDiagnostics({ ...createDeliveryTrace(1, now), ...patch }), null);
  }
});

test('all required fixed reason, state and stage enums round trip without free text', () => {
  const base = createDeliveryTrace(1, now);
  for (const reason of reasons) assert.equal(sanitizeDeliveryDiagnostics({ ...base, reason }).reason, reason);
  for (const state of ['running', 'sent', 'manual-sent', 'cancelled', 'unknown', 'blocked', 'error', 'interrupted']) {
    assert.equal(sanitizeDeliveryDiagnostics({ ...base, state }).state, state);
  }
  for (const stage of ['page', 'prepare', 'readiness', 'authorization', 'dispatch', 'receipt']) {
    assert.equal(sanitizeDeliveryDiagnostics({ ...base, stage }).stage, stage);
  }
  for (const method of ['none', 'button', 'enter', 'ctrl-enter']) {
    assert.equal(sanitizeDeliveryDiagnostics({ ...base, method }).method, method);
    assert.equal(updateDeliveryTrace(base, { method }, now).method, method);
  }
  for (const resultChannel of ['none', 'execute-script', 'extension-message', 'page-readback']) {
    assert.equal(sanitizeDeliveryDiagnostics({ ...base, resultChannel }).resultChannel, resultChannel);
    assert.equal(updateDeliveryTrace(base, { resultChannel }, now).resultChannel, resultChannel);
  }
  const invalid = sanitizeDeliveryDiagnostics({ ...base, method: secret, resultChannel: secret });
  assert.equal(invalid.method, 'none');
  assert.equal(invalid.resultChannel, 'none');
});

for (const reason of ['paste-unconfirmed', 'paste-attachment-unconfirmed', 'chunk-unconfirmed', 'chunk-attachment', 'chunk-mismatch']) {
  test(`${reason} survives trace updates, sanitization and export without content`, () => {
    const trace = updateDeliveryTrace(createDeliveryTrace(1, now), {
      state: 'unknown', stage: 'prepare', reason, prompt: secret,
      observations: { hidden: true, content: secret },
    }, now + 5);
    assert.equal(trace.reason, reason);
    assert.equal(trace.history.at(-1).reason, reason);
    assert.equal(sanitizeDeliveryDiagnostics(trace).reason, reason);
    const exported = exportActivity({ deliveries: [trace], logs: [{ at: now, event: 'unconfirmed', message: secret,
      diagnostic: { code: reason, durationMs: 5, prompt: secret } }] });
    assert.equal(exported.deliveries[0].reason, reason);
    assert.equal(exported.logs[0].diagnostic.code, reason);
    assert.equal(JSON.stringify(exported).includes(secret), false);
  });
}

test('sanitization recursively drops malicious fields, values, prototypes and accessors', () => {
  const input = { ...createDeliveryTrace(1, now), prompt: secret, path: secret, url: secret, rawError: new Error(secret),
    reason: secret, counters: { pageAdmissions: 4, modelWrites: secret, prompt: secret, nested: { prompt: secret } },
    timings: { modelWriteMs: 250_001.5, domWriteMs: secret, rawError: secret },
    observations: { hidden: true, busy: 'true', manualPending: false, url: secret },
    history: [{ elapsedMs: 0, stage: 'page', reason: 'starting', prompt: secret },
      { elapsedMs: 1, stage: 'receipt', reason: secret }], droppedHistory: secret,
  };
  Object.defineProperty(input.counters, 'fillCalls', { get() { throw new Error('Accessor must not execute'); } });
  Object.setPrototypeOf(input.observations, { sendPresent: true });
  const value = sanitizeDeliveryDiagnostics(input);
  assert.equal(value.counters.pageAdmissions, 4);
  assert.equal(Object.hasOwn(value.counters, 'modelWrites'), false);
  assert.equal(Object.hasOwn(value.counters, 'fillCalls'), false);
  assert.deepEqual(value.timings, { modelWriteMs: 250_001.5 });
  assert.deepEqual(value.observations, { hidden: true, manualPending: false });
  assert.equal(Object.hasOwn(value, 'reason'), false);
  assert.equal(value.history.length, 1);
  assert.equal(value.droppedHistory, 0);
  assert.equal(JSON.stringify(value).includes(secret), false);
  const inherited = Object.create(createDeliveryTrace(1, now));
  assert.equal(sanitizeDeliveryDiagnostics(inherited), null);
});

test('bounded write-path enum observations round trip and drop invalid values fail-closed', () => {
  const base = createDeliveryTrace(1, now);
  const batchModes = ['none', 'pre-html', 'br-html'];
  const batchSkipReasons = ['none', 'not-dot', 'no-newlines', 'nested-ce-false', 'block-root', 'exec-rejected', 'mismatch-fallback'];
  const modelCommitKinds = ['tiptap', 'prosemirror', 'unsupported'];
  for (const batchMode of batchModes) {
    assert.equal(sanitizeDeliveryDiagnostics({ ...base, observations: { batchMode } }).observations.batchMode, batchMode);
    assert.equal(updateDeliveryTrace(base, { observations: { batchMode } }, now + 1).observations.batchMode, batchMode);
  }
  for (const batchSkipReason of batchSkipReasons) {
    assert.equal(sanitizeDeliveryDiagnostics({ ...base, observations: { batchSkipReason } }).observations.batchSkipReason, batchSkipReason);
    assert.equal(updateDeliveryTrace(base, { observations: { batchSkipReason } }, now + 1).observations.batchSkipReason, batchSkipReason);
  }
  for (const modelCommitKind of modelCommitKinds) {
    assert.equal(sanitizeDeliveryDiagnostics({ ...base, observations: { modelCommitKind } }).observations.modelCommitKind, modelCommitKind);
    assert.equal(updateDeliveryTrace(base, { observations: { modelCommitKind } }, now + 1).observations.modelCommitKind, modelCommitKind);
  }
  const combined = updateDeliveryTrace(base, {
    observations: { hidden: true, batchMode: 'br-html', batchSkipReason: 'mismatch-fallback', modelCommitKind: 'unsupported' },
  }, now + 2);
  const preserved = updateDeliveryTrace(combined, {
    observations: { hidden: false, batchMode: 'x'.repeat(256), batchSkipReason: secret, modelCommitKind: 'arbitrary' },
  }, now + 3);
  assert.deepEqual(preserved.observations, {
    hidden: false, batchMode: 'br-html', batchSkipReason: 'mismatch-fallback', modelCommitKind: 'unsupported',
  });
  const exported = exportActivity({ deliveries: [preserved] });
  assert.deepEqual(exported.deliveries[0].observations, preserved.observations);
  assert.equal(JSON.stringify(exported).includes(secret), false);

  const longBad = 'z'.repeat(1024);
  for (const bad of ['', 'arbitrary', longBad, secret, true, 42, null, undefined, { toString: () => 'pre-html' }]) {
    const obs = { batchMode: bad, batchSkipReason: bad, modelCommitKind: bad };
    assert.deepEqual(sanitizeDeliveryDiagnostics({ ...base, observations: obs }).observations, {});
    assert.deepEqual(updateDeliveryTrace(base, { observations: obs }, now + 4).observations, {});
    assert.deepEqual(exportActivity({ deliveries: [{ ...base, observations: obs }] }).deliveries[0].observations, {});
  }
  const hostile = {};
  Object.defineProperty(hostile, 'batchMode', { get() { throw new Error(secret); } });
  Object.setPrototypeOf(hostile, { batchSkipReason: 'not-dot', modelCommitKind: 'tiptap' });
  assert.deepEqual(sanitizeDeliveryDiagnostics({ ...base, observations: hostile }).observations, {});
  assert.deepEqual(updateDeliveryTrace(base, { observations: hostile }, now + 5).observations, {});
});

test('only nonnegative safe counters, finite safe timings and real booleans survive', () => {
  const base = createDeliveryTrace(1, now);
  for (const bad of [-1, '2', null, true, [], {}, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    const value = sanitizeDeliveryDiagnostics({ ...base, counters: { pageAdmissions: bad }, timings: { modelWriteMs: bad } });
    assert.deepEqual(value.counters, {});
    assert.deepEqual(value.timings, {});
  }
  assert.deepEqual(sanitizeDeliveryDiagnostics({ ...base, counters: { fillCalls: 1.5 } }).counters, {});
  const boundary = sanitizeDeliveryDiagnostics({ ...base,
    counters: Object.fromEntries(counterNames.map(key => [key, Number.MAX_SAFE_INTEGER])),
    timings: Object.fromEntries(timingNames.map(key => [key, Number.MAX_SAFE_INTEGER])),
    observations: Object.fromEntries(observationNames.map(key => [key, false])),
  });
  assert.deepEqual(JSON.parse(JSON.stringify(boundary)), boundary);
  assert.equal(Object.keys(boundary.counters).length, counterNames.length);
  assert.equal(Object.keys(boundary.timings).length, timingNames.length);
});

test('chunkUnserializableChecks retains valid safe counts through sanitization', () => {
  const base = createDeliveryTrace(1, now);
  for (const count of [0, 7, Number.MAX_SAFE_INTEGER]) {
    const value = sanitizeDeliveryDiagnostics({ ...base, counters: { chunkUnserializableChecks: count } });
    assert.deepEqual(value.counters, { chunkUnserializableChecks: count });
  }
});

test('chunkUnserializableChecks exports valid counts without private fields', () => {
  const trace = { ...createDeliveryTrace(1, now), prompt: secret,
    counters: { chunkUnserializableChecks: 7, prompt: secret } };
  for (const includeTimestamps of [false, true]) {
    const output = exportActivity({ deliveries: [trace], includeTimestamps });
    assert.deepEqual(output.deliveries[0].counters, { chunkUnserializableChecks: 7 });
    assert.equal(JSON.stringify(output).includes(secret), false);
  }
});

test('chunkUnserializableChecks rejects invalid or accessor values in sanitization and export', () => {
  const base = createDeliveryTrace(1, now);
  for (const bad of [-1, 1.5, '2', null, true, [], {}, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, secret]) {
    const trace = { ...base, counters: { chunkUnserializableChecks: bad } };
    assert.deepEqual(sanitizeDeliveryDiagnostics(trace).counters, {});
    assert.deepEqual(exportActivity({ deliveries: [trace] }).deliveries[0].counters, {});
  }
  const counters = {};
  Object.defineProperty(counters, 'chunkUnserializableChecks', { get() { throw new Error(secret); } });
  const trace = { ...base, counters };
  assert.deepEqual(sanitizeDeliveryDiagnostics(trace).counters, {});
  assert.deepEqual(exportActivity({ deliveries: [trace] }).deliveries[0].counters, {});
});

test('chunkUnserializableChecks updates merge absolute counts without decreasing', () => {
  const base = createDeliveryTrace(1, now);
  const first = updateDeliveryTrace(base, { counters: { chunkUnserializableChecks: 7 } }, now + 1);
  const lower = updateDeliveryTrace(first, { counters: { chunkUnserializableChecks: 2 } }, now + 2);
  const higher = updateDeliveryTrace(lower, { counters: { chunkUnserializableChecks: 9 } }, now + 3);
  assert.equal(first.counters.chunkUnserializableChecks, 7);
  assert.equal(lower.counters.chunkUnserializableChecks, 7);
  assert.equal(higher.counters.chunkUnserializableChecks, 9);
  assert.equal(base.counters.chunkUnserializableChecks, 0);
});

test('updates max-merge absolute totals without mutation or identity replacement', () => {
  const original = createDeliveryTrace(7, now);
  const first = updateDeliveryTrace(original, { sequence: 99, startedAt: 0, updatedAt: 0,
    counters: Object.fromEntries(counterNames.map((key, n) => [key, n + 1])),
    timings: { modelWriteMs: 250_000.5, maxModelWriteMs: 200_000.25, stageElapsedMs: 10 },
    observations: { hidden: true }, prompt: secret,
  }, now + 300_000);
  const next = updateDeliveryTrace(first, { counters: { pageAdmissions: 0, modelWrites: 20, domWrites: secret },
    timings: { modelWriteMs: 1, stageElapsedMs: 5 }, observations: { hidden: false, busy: true },
  }, now + 300_010);
  assert.equal(next.sequence, 7);
  assert.equal(next.startedAt, now);
  assert.equal(next.updatedAt, now + 300_010);
  assert.equal(next.counters.pageAdmissions, 1);
  assert.equal(next.counters.modelWrites, 20);
  assert.equal(next.counters.domWrites, 3);
  assert.equal(next.timings.modelWriteMs, 250_000.5);
  assert.equal(next.timings.maxModelWriteMs, 200_000.25);
  assert.equal(next.timings.stageElapsedMs, 300_010);
  assert.equal(next.timings.elapsedMs, 300_010);
  assert.deepEqual(next.observations, { hidden: false, busy: true });
  assert.deepEqual(original, createDeliveryTrace(7, now));
  assert.equal(JSON.stringify(next).includes(secret), false);
});

test('out-of-order clock updates do not move timestamps, totals or history backward', () => {
  let trace = updateDeliveryTrace(createDeliveryTrace(1, now), { stage: 'prepare', reason: 'prepared' }, now + 1000);
  trace = updateDeliveryTrace(trace, { stage: 'readiness', reason: 'ready' }, now + 500);
  assert.equal(trace.updatedAt, now + 1000);
  assert.equal(trace.timings.elapsedMs, 1000);
  assert.equal(trace.history.at(-1).elapsedMs, 1000);
});

test('stage elapsed exceeds 120 seconds and resets on stage changes, not reason changes', () => {
  let trace = updateDeliveryTrace(createDeliveryTrace(1, now), { stage: 'prepare', reason: 'prepared' }, now + 10);
  trace = updateDeliveryTrace(trace, { counters: { modelWrites: 2 }, timings: { modelWriteMs: 130_000 } }, now + 130_010);
  assert.equal(trace.timings.stageElapsedMs, 130_000);
  assert.equal(trace.timings.elapsedMs, 130_010);
  trace = updateDeliveryTrace(trace, { reason: 'waiting-send', counters: { modelWrites: 1 } }, now + 140_010);
  assert.equal(trace.timings.stageElapsedMs, 140_000);
  assert.equal(trace.counters.modelWrites, 2);
  assert.equal(trace.timings.modelWriteMs, 130_000);
  trace = updateDeliveryTrace(trace, { stage: 'readiness', reason: 'ready', timings: { stageElapsedMs: 999_999 } }, now + 150_010);
  assert.equal(trace.timings.stageElapsedMs, 0);
  assert.equal(trace.timings.elapsedMs, 150_010);
  trace = updateDeliveryTrace(trace, { reason: 'busy' }, now + 151_010);
  assert.equal(trace.timings.stageElapsedMs, 1000);
  trace = updateDeliveryTrace(trace, {}, now + 150_500);
  assert.equal(trace.timings.stageElapsedMs, 1000);
});

test('stage elapsed survives history truncation of reason-only transitions', () => {
  let trace = createDeliveryTrace(1, now);
  for (let n = 1; n <= 100; n++) {
    trace = updateDeliveryTrace(trace, { reason: n % 2 ? 'ready' : 'busy' }, now + n * 2000);
  }
  assert.equal(trace.history.length, 64);
  assert.equal(trace.droppedHistory, 37);
  assert.equal(trace.timings.stageElapsedMs, 200_000);
  trace = updateDeliveryTrace(trace, { stage: 'receipt' }, now + 201_000);
  assert.equal(trace.timings.stageElapsedMs, 0);
});

test('restored stage duration derives from its last stage transition, not a stale cached total', () => {
  for (const cached of [undefined, 0, 99]) {
    const trace = { ...createDeliveryTrace(1, 0), updatedAt: 100, stage: 'prepare', reason: 'ready',
      timings: cached === undefined ? {} : { stageElapsedMs: cached },
      history: [{ elapsedMs: 0, stage: 'page', reason: 'starting' },
        { elapsedMs: 40, stage: 'prepare', reason: 'prepared' },
        { elapsedMs: 90, stage: 'prepare', reason: 'ready' }],
    };
    assert.equal(updateDeliveryTrace(trace, {}, 110).timings.stageElapsedMs, 70);
  }
});

test('only stage/reason transitions append history, using current elapsed time', () => {
  let trace = createDeliveryTrace(1, now);
  trace = updateDeliveryTrace(trace, { stage: 'prepare', reason: 'prepared' }, now + 5);
  trace = updateDeliveryTrace(trace, { counters: { modelWrites: 1 } }, now + 10);
  trace = updateDeliveryTrace(trace, { stage: 'prepare', reason: 'prepared', state: 'blocked' }, now + 15);
  trace = updateDeliveryTrace(trace, { reason: 'waiting-send' }, now + 20);
  trace = updateDeliveryTrace(trace, { stage: 'readiness' }, now + 25);
  assert.deepEqual(trace.history, [
    { elapsedMs: 0, stage: 'page', reason: 'starting' },
    { elapsedMs: 5, stage: 'prepare', reason: 'prepared' },
    { elapsedMs: 20, stage: 'prepare', reason: 'waiting-send' },
    { elapsedMs: 25, stage: 'readiness', reason: 'waiting-send' },
  ]);
});

test('history keeps the latest 64 transitions and counts dropped entries without wrapping', () => {
  let trace = createDeliveryTrace(1, now);
  for (let n = 1; n <= 100; n++) {
    trace = updateDeliveryTrace(trace, { stage: n % 2 ? 'prepare' : 'readiness', reason: 'ready' }, now + n);
  }
  assert.equal(trace.history.length, 64);
  assert.equal(trace.droppedHistory, 37);
  assert.equal(trace.history[0].elapsedMs, 37);
  assert.equal(trace.history.at(-1).elapsedMs, 100);
  assert.deepEqual(sanitizeDeliveryDiagnostics(trace), trace);
  trace.droppedHistory = Number.MAX_SAFE_INTEGER;
  assert.equal(updateDeliveryTrace(trace, { reason: 'busy' }, now + 101).droppedHistory, Number.MAX_SAFE_INTEGER);
});

test('persisted history is sanitized, coalesced and bounded independently of updates', () => {
  const base = updateDeliveryTrace(createDeliveryTrace(1, now), {}, now + 100);
  const duplicate = { elapsedMs: 1, stage: 'page', reason: 'starting' };
  const value = sanitizeDeliveryDiagnostics({ ...base, history: [duplicate, { ...duplicate, elapsedMs: 2 },
    { elapsedMs: 3, stage: secret, reason: 'ready' }, { elapsedMs: 4, stage: 'prepare', reason: 'prepared' }] });
  assert.deepEqual(value.history, [duplicate, { elapsedMs: 4, stage: 'prepare', reason: 'prepared' }]);
  const capped = sanitizeDeliveryDiagnostics({ ...base, droppedHistory: 5,
    history: Array.from({ length: 80 }, (_, elapsedMs) => ({ elapsedMs, stage: elapsedMs % 2 ? 'page' : 'prepare', reason: 'ready' })),
  });
  assert.equal(capped.history.length, 64);
  assert.equal(capped.history[0].elapsedMs, 16);
  assert.equal(capped.droppedHistory, 21);
});

test('history drops future and backward times before recording a new transition', () => {
  const trace = { ...createDeliveryTrace(1, 0), updatedAt: 100,
    history: [{ elapsedMs: 0, stage: 'page', reason: 'starting' },
      { elapsedMs: 50, stage: 'page', reason: 'ready' },
      { elapsedMs: 40, stage: 'page', reason: 'busy' },
      { elapsedMs: 500, stage: 'page', reason: 'unknown' }],
  };
  const updated = updateDeliveryTrace(trace, { reason: 'busy' }, 110);
  assert.deepEqual(updated.history.map(entry => entry.elapsedMs), [0, 50, 110]);
});

test('history and export collections never execute input array getters or iterators', () => {
  const hostile = () => {
    const array = [null];
    Object.defineProperty(array, '0', { get() { throw new Error(secret); } });
    Object.defineProperty(array, Symbol.iterator, { get() { throw new Error(secret); } });
    array.slice = () => { throw new Error(secret); };
    return array;
  };
  assert.deepEqual(sanitizeDeliveryDiagnostics({ ...createDeliveryTrace(1, now), history: hostile() }).history, []);
  const exported = exportActivity({ logs: hostile(), deliveries: hostile() });
  assert.deepEqual(exported.logs, []);
  assert.deepEqual(exported.deliveries, []);
  assert.equal(exported.coverage.logs.omitted, 1);
  assert.equal(exported.coverage.deliveries.omitted, 1);
  const inherited = new Array(1);
  Object.setPrototypeOf(inherited, { 0: createDeliveryTrace(1, now) });
  assert.deepEqual(exportActivity({ deliveries: inherited }).deliveries, []);
});

test('export options also use only own data fields without executing accessors', () => {
  const options = { extensionVersion: '3.0.12', now };
  Object.defineProperty(options, 'logs', { get() { throw new Error(secret); } });
  assert.deepEqual(buildActivityExport(options).logs, []);
  const inherited = Object.create({ logs: [{ at: now, event: 'sent' }], deliveries: [createDeliveryTrace(1, now)] });
  inherited.now = now;
  assert.deepEqual(buildActivityExport(inherited).logs, []);
  assert.deepEqual(buildActivityExport(inherited).deliveries, []);
});

test('invalid update patches cannot inject identity, history, enums or nested text', () => {
  const trace = createDeliveryTrace(1, now);
  const patch = { state: secret, stage: secret, reason: secret, history: [{ prompt: secret }],
    droppedHistory: 500, counters: { pageAdmissions: secret }, timings: { elapsedMs: secret }, observations: { hidden: secret } };
  const updated = updateDeliveryTrace(trace, patch, now);
  assert.deepEqual(updated, trace);
  for (const patch of [null, [], secret, true]) assert.deepEqual(updateDeliveryTrace(trace, patch, now), trace);
  assert.equal(updateDeliveryTrace(null, patch, now), null);
});

test('v8 export retains the latest 60 valid snapshots with coverage and default health', () => {
  const deliveries = Array.from({ length: 65 }, (_, n) => createDeliveryTrace(n + 1, now + n));
  deliveries.push({ sequence: secret }, null);
  const before = structuredClone(deliveries);
  const output = exportActivity({ deliveries });
  assert.equal(output.version, 8);
  assert.equal(output.deliveries.length, 60);
  assert.equal(output.deliveries[0].sequence, 6);
  assert.equal(output.deliveries.at(-1).sequence, 65);
  assert.deepEqual(output.coverage, { logs: { retained: 0, omitted: 0 }, deliveries: { retained: 60, omitted: 7, activeSnapshots: 60 },
    deliveryWindow: { omittedScope: 'export-input-only', atRetentionLimit: true, summarySentEvents: null,
      retainedSentSnapshots: 0, retainedConfirmedSnapshots: 0, historyCoverage: 'unverified' } });
  assert.deepEqual(output.diagnosticsHealth, { writeFailures: 0, persistence: 'unknown' });
  assert.deepEqual(deliveries, before);
});

test('snapshot rotation preserves manual and automatic receipt semantics', () => {
  const deliveries = [
    ['sent', 'receipt-confirmed'], ['manual-sent', 'manual-receipt-confirmed'],
    ['sent', 'manual-receipt-confirmed'], ['manual-sent', 'receipt-confirmed'],
  ].map(([state, reason], n) => updateDeliveryTrace(createDeliveryTrace(n + 1, now - 1),
    {state, stage:'receipt', reason}, now));
  const {coverage} = exportActivity({deliveries, deliveryEvictions:evictionCounts(null, deliveries)});
  assert.equal(coverage.deliveryWindow.retainedConfirmedSnapshots, 1);
  assert.equal(coverage.retainedSnapshots.confirmedReceipts, 2);
  assert.equal(coverage.retainedSnapshots['manual-sent'], 2);
  assert.deepEqual(coverage.retainedSnapshots, coverage.evictedSnapshots);
});

test('zero export omissions cannot imply complete history after trace rotation', () => {
  const deliveries = Array.from({ length: 60 }, (_, n) => updateDeliveryTrace(
    createDeliveryTrace(n + 1, now - 1), {state:'sent', stage:'receipt', reason:'receipt-confirmed'}, now));
  const activityStats = { totalLogged: 148, countsByEvent: { sent: 130 }, firstEventAt: now - 1, lastEventAt: now };
  const {coverage} = exportActivity({deliveries, activityStats});
  assert.equal(coverage.deliveries.omitted, 0);
  assert.deepEqual(coverage.deliveryWindow, { omittedScope:'export-input-only', atRetentionLimit:true,
    summarySentEvents:130, retainedSentSnapshots:60, retainedConfirmedSnapshots:60, historyCoverage:'insufficient-snapshots' });
  activityStats.countsByEvent.sent = 60;
  assert.equal(exportActivity({deliveries, activityStats}).coverage.deliveryWindow.historyCoverage, 'unverified');
});

test('relative exports use one origin for log and delivery epochs without leaking wall clocks', () => {
  const trace = updateDeliveryTrace(createDeliveryTrace(1, now - 5000), { stage: 'receipt', reason: 'awaiting-receipt' }, now - 1000);
  const output = exportActivity({ logs: [{ at: now - 3000, event: 'sent', message: secret }], deliveries: [trace] });
  assert.equal(output.logs[0].elapsedMs, 2000);
  assert.equal(output.deliveries[0].startedElapsedMs, 0);
  assert.equal(output.deliveries[0].updatedElapsedMs, 4000);
  assert.equal(output.deliveries[0].history.at(-1).elapsedMs, 4000);
  assert.equal(Object.hasOwn(output.deliveries[0], 'startedAt'), false);
  assert.equal(Object.hasOwn(output.deliveries[0], 'updatedAt'), false);
  assert.equal(Object.hasOwn(output, 'exportedAt'), false);
  for (const epoch of [now, now - 5000, now - 1000]) assert.equal(JSON.stringify(output).includes(String(epoch)), false);
  const absolute = exportActivity({ deliveries: [trace], includeTimestamps: true });
  assert.deepEqual(absolute.deliveries[0], trace);
  assert.equal(absolute.exportedAt, new Date(now).toISOString());
});

test('export sanitizes active and completed snapshots and never copies free-form data', () => {
  const deliveries = ['running', 'sent', 'manual-sent', 'cancelled', 'unknown', 'blocked', 'error', 'interrupted'].map((state, n) => ({
    ...createDeliveryTrace(n + 1, now), state, prompt: secret, reason: 'unknown',
    counters: { transportErrors: n, secret }, observations: { manualPending: state === 'running', url: secret },
  }));
  const output = exportActivity({ deliveries, prompt: secret, diagnosticsHealth: { writeFailures: 2, persistence: 'degraded', error: secret } });
  assert.equal(output.coverage.deliveries.activeSnapshots, 1);
  assert.deepEqual(output.diagnosticsHealth, { writeFailures: 2, persistence: 'degraded' });
  assert.equal(JSON.stringify(output).includes(secret), false);
  assert.equal(output.deliveries[7].counters.transportErrors, 7);
});

test('v7 exports retain long durations and reject invalid millisecond values rather than coerce', () => {
  const trace = updateDeliveryTrace(createDeliveryTrace(1, now), { timings: { domWriteMs: 500_000.5 } }, now + 600_000);
  const output = exportActivity({ deliveries: [trace], logs: [{ at: now, event: 'timing-diagnostics',
    diagnostic: { code: 'timing-probe', durationMs: 500_001, firstMs: 300_000 } }] });
  assert.equal(output.deliveries[0].timings.domWriteMs, 500_000.5);
  assert.equal(output.deliveries[0].timings.elapsedMs, 600_000);
  assert.equal(output.logs[0].diagnostic.durationMs, 500_001);
  assert.equal(output.logs[0].diagnostic.firstMs, 300_000);
  for (const bad of ['100', true, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    const result = exportActivity({ logs: [{ at: now, event: 'sent', diagnostic: { code: 'adapter-result', durationMs: bad } }] });
    assert.equal(Object.hasOwn(result.logs[0].diagnostic, 'durationMs'), false);
  }
  assert.equal(exportActivity({ logs: [{ at: now, event: 'sent',
    diagnostic: { code: 'adapter-result', durationMs: -1 } }] }).logs[0].diagnostic.durationMs, 0);
});

test('health is strictly typed and legacy logs remain usable without delivery input', () => {
  for (const bad of [null, [], secret, { writeFailures: secret, persistence: secret }, { writeFailures: -1, persistence: true }]) {
    assert.deepEqual(exportActivity({ diagnosticsHealth: bad }).diagnosticsHealth, { writeFailures: 0, persistence: 'unknown' });
  }
  const legacy = exportActivity({ logs: [{ at: now, event: 'busy' }] });
  assert.deepEqual(legacy.logs, [{ elapsedMs: 0, event: 'busy' }]);
  assert.deepEqual(legacy.deliveries, []);
  assert.equal(legacy.excludedEntries, 0);
  assert.deepEqual(legacy.coverage.logs, { retained: 1, omitted: 0 });
  assert.equal(exportActivity({ logs: [{ at: now, event: 'manual-sent' }] }).logs[0].event, 'manual-sent');
});

test('structured lifecycle diagnostics and incident/summary collections export safely without private strings', async () => {
  const trace = updateDeliveryTrace(createDeliveryTrace(9, now - 4000), { state: 'blocked', reason: 'oauth-required', counters: { domWrites: 3 } }, now - 2000);
  const report = exportActivity({
    logs: [{
      at: now - 1000,
      event: 'paused',
      message: secret,
      diagnostic: {
        code: 'oauth-required',
        targetKind: 'dot',
        runKind: 'approval-check',
        trigger: 'observer',
        surface: 'modal',
        optionKind: 'close',
        evidence: ['role-dialog', secret, 'oauth-text', 'composer-present', 'multiple-composers'],
        sequence: 9,
        sentCount: 20,
        domWrites: 3,
        textChunks: 2,
        maxDomWriteMs: 540.6,
        suppressedCount: 4,
        enabled: false,
        autoAllow: true,
        autoAuthorizeTakeover: true,
        tabBound: true,
        composerPresent: true,
        extra: secret,
      },
    }],
    deliveries: [createDeliveryTrace(10, now)],
    incidentLogs: [{ at: now - 5000, event: 'exception-detected', message: secret, diagnostic: { code: 'unknown-modal', surface: 'modal', suppressedCount: 2, evidence: ['role-dialog', secret] } }],
    incidentDeliveries: [{ ...trace, prompt: secret }],
    activityStats: { totalLogged: 42, firstEventAt: now - 5000, lastEventAt: now, countsByEvent: { paused: 1, [secret]: 9 }, countsByCode: { 'oauth-required': 1 }, pauseByCode: { 'oauth-required': 1 }, exceptionByKind: { 'unknown-modal': 1 } },
  });
  assert.equal(JSON.stringify(report).includes(secret), false);
  assert.deepEqual(report.logs[0].diagnostic, {
    code: 'oauth-required',
    targetKind: 'dot',
    runKind: 'approval-check',
    trigger: 'observer',
    surface: 'modal',
    optionKind: 'close',
    evidence: ['role-dialog', 'oauth-text', 'composer-present', 'multiple-composers'],
    sequence: 9,
    sentCount: 20,
    domWrites: 3,
    textChunks: 2,
    maxDomWriteMs: 541,
    suppressedCount: 4,
    enabled: false,
    autoAllow: true,
    autoAuthorizeTakeover: true,
    tabBound: true,
    composerPresent: true,
  });
  assert.equal(report.incidents.logs.length, 1);
  assert.equal(report.incidents.logs[0].elapsedMs, 0);
  assert.deepEqual(report.incidents.logs[0].diagnostic, { code: 'unknown-modal', surface: 'modal', evidence: ['role-dialog'], suppressedCount: 2 });
  assert.equal(report.incidents.deliveries.length, 1);
  assert.equal(report.incidents.deliveries[0].sequence, 9);
  assert.equal(report.incidents.deliveries[0].startedElapsedMs, 1000);
  assert.deepEqual(report.summary, {
    totalLogged: 42,
    countsByEvent: { paused: 1 },
    countsByCode: { 'oauth-required': 1 },
    pauseByCode: { 'oauth-required': 1 },
    exceptionByKind: { 'unknown-modal': 1 },
    spanMs: 5000,
    firstEventElapsedMs: 0,
    lastEventElapsedMs: 5000,
  });
});

test('pagePerf export keeps valid optional heapUsedMb and heapPeakMb and omits absent or invalid values', () => {
  const base = { longTasks: 3, maxLongTaskMs: 120, scanCount: 25, scanMsMax: 44, scanMsP95: 30 };
  const withoutHeap = buildActivityExport({ now, pagePerf: { ...base, extra: secret } });
  assert.deepEqual(withoutHeap.pagePerf, base);
  assert.equal(Object.hasOwn(withoutHeap.pagePerf, 'heapUsedMb'), false);
  assert.equal(Object.hasOwn(withoutHeap.pagePerf, 'heapPeakMb'), false);
  assert.equal(JSON.stringify(withoutHeap).includes(secret), false);

  const withHeap = buildActivityExport({ now, pagePerf: { ...base, heapUsedMb: 215, heapPeakMb: 480, extra: secret } });
  assert.deepEqual(withHeap.pagePerf, { ...base, heapUsedMb: 215, heapPeakMb: 480 });
  assert.equal(JSON.stringify(withHeap).includes(secret), false);

  const withInvalidHeap = buildActivityExport({ now, pagePerf: { ...base, heapUsedMb: -1, heapPeakMb: 12.5 } });
  assert.deepEqual(withInvalidHeap.pagePerf, base);
  assert.equal(Object.hasOwn(withInvalidHeap.pagePerf, 'heapUsedMb'), false);
  assert.equal(Object.hasOwn(withInvalidHeap.pagePerf, 'heapPeakMb'), false);

  const withCappedHeap = buildActivityExport({ now, pagePerf: { ...base, heapUsedMb: 9_999_999, heapPeakMb: 0 } });
  assert.deepEqual(withCappedHeap.pagePerf, { ...base, heapUsedMb: 1_000_000, heapPeakMb: 0 });
});

const frame = (sequence, state, slowChunks) => ({
  sequence, state, startedAt: Date.now(), counters: { slowChunks },
});

test('ignore older deliveries and running snapshots even when the counter looks right', async () => {
  const mark = await markSend(async () => frame(2, 'sent', 4));
  const pending = [frame(2, 'sent', 4), { ...frame(3, 'sent', 4), startedAt: mark.earliest - 1 },
    frame(4, 'running', 3), frame(4, 'running', 4), frame(4, 'sent', 4)];
  const end = pending.at(-1);
  assert.equal(await readSentTrace(async () => pending.shift(), mark), end);
  assert.equal(pending.length, 0);
});

test('a wrong final count stays visible, even if a later send would match', async () => {
  const mark = await markSend(async () => null);
  const pending = [frame(1, 'running', 3), frame(1, 'sent', 3), frame(2, 'sent', 4)];
  assert.equal((await readSentTrace(async () => pending.shift(), mark)).counters.slowChunks, 3);
  assert.equal(pending.length, 1);
});

test('a second send cannot replace the pending one', async () => {
  const pending = [frame(3, 'running', 3), frame(4, 'sent', 4)];
  await assert.rejects(readSentTrace(async () => pending.shift(), { previous: 2, earliest: 0 }), /overtook/);
});

test('interruption, a lost update, and a read that never returns all fail', async () => {
  const mark = {previous: 0, earliest: 0};
  for (const state of ['cancelled', 'unknown', 'manual-sent', 'error', 'blocked', 'interrupted']) {
    await assert.rejects(readSentTrace(async () => frame(1, state, 4), mark), /Unexpected terminal/);
  }
  await assert.rejects(readSentTrace(async () => frame(1, 'running', 4), mark, 20), /Missing terminal/);
  await assert.rejects(readSentTrace(() => new Promise(() => {}), mark, 20), /Missing terminal/);
});
