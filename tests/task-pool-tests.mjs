import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_PARALLEL_TASKS,
  MAX_CONCURRENT_DISPATCH,
  ORIGIN_STAGGER_MS,
  siteKindFromUrlPure,
  originFromUrlPure,
  normalizeTaskMap,
  upsertParallelTask,
  removeTaskFromMap,
  findTaskIdForRun,
  findTaskIdForTab,
  selectDueTaskIds,
  pickNextDispatchBatch,
  computeEarliestNextAt,
  shouldKeepAwake,
  computeAggregateBadge,
  sanitizeTaskSummary,
  sortTaskSummaries,
} from '../task-pool.js';

const mkTask = (overrides = {}) => ({
  id: 'task-1',
  tabId: 10,
  url: 'https://chatgpt.com/c/abc',
  title: 'Chat 1',
  enabled: true,
  phase: 'idle',
  needsAttention: false,
  nextAt: 1000,
  sentCount: 0,
  manualSentCount: 0,
  unknownCount: 0,
  intervalMinutes: 5,
  mode: 'repeat',
  statusText: 'Running',
  lastDiagnosticCode: null,
  agentStatus: null,
  fullAutoApproval: false,
  autoAllow: true,
  keepAwake: false,
  createdAt: 100,
  lastRunAt: 200,
  runId: 'run-1',
  prompt: 'SECRET PROMPT TEXT',
  queue: ['SECRET QUEUE ITEM'],
  takeoverReply: 'SECRET TAKEOVER REPLY',
  ...overrides,
});

test('constants match v6.4.0 spec and module is pure (no chrome global dependency)', () => {
  assert.equal(MAX_PARALLEL_TASKS, 8);
  assert.equal(MAX_CONCURRENT_DISPATCH, 3);
  assert.equal(ORIGIN_STAGGER_MS, 1200);
  assert.equal(globalThis.chrome, undefined);
});

test('siteKindFromUrlPure matches config.js rules', () => {
  assert.equal(siteKindFromUrlPure('https://chatgpt.com/dots/home'), 'dot');
  assert.equal(siteKindFromUrlPure('https://chatgpt.com/dots/abc~def'), 'dot');
  assert.equal(siteKindFromUrlPure('https://chatgpt.com/c/12345'), 'chatgpt');
  assert.equal(siteKindFromUrlPure('https://chatgpt.com/g/g-123/c/456'), 'chatgpt');
  assert.equal(siteKindFromUrlPure('https://chatgpt.com/'), 'unknown');
  assert.equal(siteKindFromUrlPure('https://chatgpt.com/share/123'), 'unknown');
  assert.equal(siteKindFromUrlPure('https://gemini.google.com/app/abcdef'), 'gemini');
  assert.equal(siteKindFromUrlPure('https://gemini.google.com/u/1/app/abcdef'), 'gemini');
  assert.equal(siteKindFromUrlPure('https://gemini.google.com/'), 'unknown');
  assert.equal(siteKindFromUrlPure('https://claude.ai/chat/abc-123'), 'claude');
  assert.equal(siteKindFromUrlPure('https://claude.ai/new'), 'unknown');
  assert.equal(siteKindFromUrlPure('http://chatgpt.com/c/123'), 'unknown');
  assert.equal(siteKindFromUrlPure('https://chatgpt.com:8443/c/123'), 'unknown');
  assert.equal(siteKindFromUrlPure('not-a-url'), 'unknown');
  assert.equal(originFromUrlPure('https://chatgpt.com/c/123'), 'https://chatgpt.com');
  assert.equal(originFromUrlPure('not-a-url'), 'unknown');
});

test('normalizeTaskMap hydration precedence, malformed drop, and MAX_PARALLEL_TASKS cap', () => {
  const legacy = mkTask({ id: 'legacy-1' });
  const fromLegacy = normalizeTaskMap(undefined, legacy, null);
  assert.deepEqual(Object.keys(fromLegacy.tasks), ['legacy-1']);
  assert.equal(fromLegacy.activeTaskId, 'legacy-1');

  // Explicitly persisted empty {} overrides legacyJob (post-migration clear)
  const emptyMigrated = normalizeTaskMap({}, legacy, 'legacy-1');
  assert.deepEqual(emptyMigrated.tasks, {});
  assert.equal(emptyMigrated.activeTaskId, null);

  // Drop malformed entries and enforce cap keeping enabled tasks first then newest lastRunAt/id
  const raw = {
    bad1: null,
    bad2: 'nope',
    mismatch: mkTask({ id: 'other-id' }),
    badTab: mkTask({ id: 'badTab', tabId: '7' }),
    p1: mkTask({ id: 'p1', enabled: false, lastRunAt: 9999 }),
  };
  for (let i = 1; i <= 9; i++) {
    raw[`e${i}`] = mkTask({ id: `e${i}`, enabled: true, lastRunAt: i * 10, tabId: i });
  }
  const capped = normalizeTaskMap(raw, null, 'missing');
  const ids = Object.keys(capped.tasks);
  assert.equal(ids.length, MAX_PARALLEL_TASKS);
  assert.equal(ids.includes('p1'), false, 'enabled tasks prioritized over paused');
  assert.equal(ids.includes('e1'), false, 'oldest enabled task dropped at cap');
  assert.equal(ids.includes('e9'), true);
  assert.equal(capped.activeTaskId, 'e9');
});

test('upsertParallelTask validates, enforces cap, replaces integer tabId only, never collides null orphans', () => {
  assert.deepEqual(upsertParallelTask({}, null), { ok: false, errorCode: 'INVALID_TASK' });
  assert.deepEqual(upsertParallelTask({}, { id: 'x', tabId: 1.5 }), { ok: false, errorCode: 'INVALID_TASK' });

  // Two null orphans NEVER collide
  const orphanA = mkTask({ id: 'orphan-a', tabId: null });
  const orphanB = mkTask({ id: 'orphan-b', tabId: null });
  const r1 = upsertParallelTask({}, orphanA, { replaceAll: false });
  assert.equal(r1.ok, true);
  const r2 = upsertParallelTask(r1.tasks, orphanB, { replaceAll: false });
  assert.equal(r2.ok, true);
  assert.deepEqual(Object.keys(r2.tasks).sort(), ['orphan-a', 'orphan-b']);
  assert.deepEqual(r2.replacedTaskIds, []);

  // Same integer tabId replaces existing entry without exceeding cap
  const tab7a = mkTask({ id: 't7-a', tabId: 7 });
  const tab7b = mkTask({ id: 't7-b', tabId: 7 });
  let map = {};
  for (let i = 1; i <= MAX_PARALLEL_TASKS; i++) {
    const res = upsertParallelTask(map, mkTask({ id: `slot-${i}`, tabId: i === 7 ? 7 : i + 100 }));
    assert.equal(res.ok, true);
    map = res.tasks;
  }
  const overCap = upsertParallelTask(map, mkTask({ id: 'slot-9', tabId: 999 }));
  assert.deepEqual(overCap, { ok: false, errorCode: 'MAX_PARALLEL_TASKS' });

  const replaceSameTab = upsertParallelTask(map, tab7b);
  assert.equal(replaceSameTab.ok, true);
  assert.equal(Object.keys(replaceSameTab.tasks).length, MAX_PARALLEL_TASKS);
  assert.deepEqual(replaceSameTab.replacedTaskIds, ['slot-7']);
  assert.equal(replaceSameTab.activeTaskId, 't7-b');

  // replaceAll replaces everything
  const replaced = upsertParallelTask(map, tab7a, { replaceAll: true });
  assert.equal(replaced.ok, true);
  assert.deepEqual(Object.keys(replaced.tasks), ['t7-a']);
  assert.equal(replaced.replacedTaskIds.length, MAX_PARALLEL_TASKS);
});

test('removeTaskFromMap deletes entry and picks next activeTaskId', () => {
  const tasks = {
    a: mkTask({ id: 'a', enabled: false }),
    b: mkTask({ id: 'b', enabled: true }),
    c: mkTask({ id: 'c', enabled: false }),
  };
  const removed = removeTaskFromMap(tasks, 'a', 'a');
  assert.equal(removed.removed, true);
  assert.equal(removed.activeTaskId, 'b');
  assert.equal(Object.hasOwn(removed.tasks, 'a'), false);

  const removedLast = removeTaskFromMap({ a: mkTask({ id: 'a' }) }, 'a', 'a');
  assert.equal(removedLast.removed, true);
  assert.equal(removedLast.activeTaskId, null);
  assert.deepEqual(removedLast.tasks, {});

  const missing = removeTaskFromMap(tasks, 'nope', 'c');
  assert.equal(missing.removed, false);
  assert.equal(missing.activeTaskId, 'c');
});

test('findTaskIdForRun is strict (no tabId fallback) and supports pendingRunIds', () => {
  const tasks = {
    t1: mkTask({ id: 't1', tabId: 7, runId: 'active-run-1' }),
    t2: mkTask({ id: 't2', tabId: 8, runId: 'active-run-2' }),
  };
  const pendingRunIds = new Map([['retired-run-1', 't1'], ['ghost-run', 'missing-task']]);

  assert.equal(findTaskIdForRun(tasks, 'active-run-1', pendingRunIds), 't1');
  assert.equal(findTaskIdForRun(tasks, 'retired-run-1', pendingRunIds), 't1');
  assert.equal(findTaskIdForRun(tasks, 'retired-run-1'), null);
  assert.equal(findTaskIdForRun(tasks, 'stale-unknown-run', pendingRunIds), null);
  assert.equal(findTaskIdForRun(tasks, 'ghost-run', pendingRunIds), null);
  assert.equal(findTaskIdForRun(tasks, '', pendingRunIds), null);
  assert.equal(findTaskIdForRun(tasks, null, pendingRunIds), null);
});

test('findTaskIdForTab requires integer tabId and ignores null orphans', () => {
  const tasks = {
    orphan: mkTask({ id: 'orphan', tabId: null, enabled: true }),
    paused7: mkTask({ id: 'paused7', tabId: 7, enabled: false }),
    enabled7: mkTask({ id: 'enabled7', tabId: 7, enabled: true }),
    chat8: mkTask({ id: 'chat8', tabId: 8, enabled: false }),
  };
  assert.equal(findTaskIdForTab(tasks, null), null);
  assert.equal(findTaskIdForTab(tasks, undefined), null);
  assert.equal(findTaskIdForTab(tasks, '7'), null);
  assert.equal(findTaskIdForTab(tasks, 7.5), null);
  assert.equal(findTaskIdForTab(tasks, 7), 'enabled7');
  assert.equal(findTaskIdForTab(tasks, 8), 'chat8');
  assert.equal(findTaskIdForTab(tasks, 99), null);
});

test('selectDueTaskIds, pickNextDispatchBatch, concurrency cap, and same-origin stagger', () => {
  const now = 10_000;
  const tasks = {
    cg1: mkTask({ id: 'cg1', url: 'https://chatgpt.com/c/1', nextAt: 5000 }),
    cg2: mkTask({ id: 'cg2', url: 'https://chatgpt.com/c/2', nextAt: 5000 }),
    gem: mkTask({ id: 'gem', url: 'https://gemini.google.com/app/1', nextAt: 6000 }),
    cla: mkTask({ id: 'cla', url: 'https://claude.ai/chat/1', nextAt: 7000 }),
    dot: mkTask({ id: 'dot', url: 'https://chatgpt.com/dots/home', nextAt: 8000 }),
    later: mkTask({ id: 'later', url: 'https://claude.ai/chat/2', nextAt: 15_000 }),
    paused: mkTask({ id: 'paused', enabled: false, nextAt: 1000 }),
    sending: mkTask({ id: 'sending', phase: 'sending', nextAt: 1000 }),
  };
  const dueIds = selectDueTaskIds(tasks, now);
  assert.deepEqual(dueIds, ['cg1', 'cg2', 'gem', 'cla', 'dot']);

  const batch = pickNextDispatchBatch(tasks, dueIds, new Set(), new Map(), now, 3, 1200);
  // cg1 (chatgpt), gem (gemini), cla (claude) run immediately; cg2 & dot staggered by 1200ms
  assert.deepEqual(batch.readyIds, ['cg1', 'gem', 'cla']);
  assert.equal(batch.nextStaggerWaitMs, 1200);

  // Full concurrency returns empty batch and no stagger timer
  const full = pickNextDispatchBatch(tasks, dueIds, new Set(['a', 'b', 'c']), new Map(), now, 3, 1200);
  assert.deepEqual(full.readyIds, []);
  assert.equal(full.nextStaggerWaitMs, null);

  // Origin dispatched 500ms ago waits 700ms
  const staggered = pickNextDispatchBatch(
    tasks,
    ['cg1'],
    new Set(),
    new Map([['https://chatgpt.com', now - 500]]),
    now,
    3,
    1200
  );
  assert.deepEqual(staggered.readyIds, []);
  assert.equal(staggered.nextStaggerWaitMs, 700);
});

test('computeEarliestNextAt, shouldKeepAwake, computeAggregateBadge', () => {
  const tasks = {
    a: mkTask({ id: 'a', enabled: true, phase: 'idle', nextAt: 5000, keepAwake: false }),
    b: mkTask({ id: 'b', enabled: true, phase: 'idle', nextAt: 2000, keepAwake: true }),
    c: mkTask({ id: 'c', enabled: false, phase: 'idle', nextAt: 100, keepAwake: true }),
  };
  assert.equal(computeEarliestNextAt(tasks), 2000);
  assert.equal(shouldKeepAwake(tasks), true);
  assert.equal(shouldKeepAwake({ c: tasks.c }), false);

  assert.equal(computeAggregateBadge({}).text, '');
  assert.equal(computeAggregateBadge({ c: tasks.c }).text, 'Ⅱ');
  assert.equal(computeAggregateBadge({ a: tasks.a }).text, 'ON');
  assert.equal(computeAggregateBadge({ a: { ...tasks.a, phase: 'sending' } }).text, '…');
  assert.equal(computeAggregateBadge({ a: tasks.a, b: tasks.b }).text, '2');
  assert.equal(computeAggregateBadge({ a: tasks.a, b: { ...tasks.b, needsAttention: true } }).text, '!');
});

test('sanitizeTaskSummary strips prompt/queue bodies and sortTaskSummaries is deterministic', () => {
  const now = 10_000;
  const s1 = sanitizeTaskSummary(mkTask({ id: 't-paused', enabled: false, nextAt: 1000 }), now);
  const s2 = sanitizeTaskSummary(mkTask({ id: 't-later', enabled: true, nextAt: 20_000, url: 'https://gemini.google.com/app/x' }), now);
  const s3 = sanitizeTaskSummary(mkTask({ id: 't-attn', enabled: true, needsAttention: true, nextAt: 30_000 }), now);
  const s4 = sanitizeTaskSummary(mkTask({ id: 't-soon', enabled: true, nextAt: 12_000 }), now);

  assert.equal(s2.siteKind, 'gemini');
  assert.equal(s2.remainingMs, 10_000);
  assert.equal(s1.remainingMs, null);
  assert.equal(Object.hasOwn(s1, 'prompt'), false);
  assert.equal(Object.hasOwn(s1, 'queue'), false);
  assert.equal(Object.hasOwn(s1, 'takeoverReply'), false);

  const sorted = sortTaskSummaries([s1, s2, s3, s4]);
  assert.deepEqual(sorted.map(item => item.id), ['t-attn', 't-soon', 't-later', 't-paused']);
});
