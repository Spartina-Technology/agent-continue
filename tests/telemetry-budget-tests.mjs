import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

import {
  DEFAULT_CONFIG,
  DEFAULT_MEMORY_POLICY,
  readConfig,
  readMemoryPolicy,
} from '../config.js';
import {
  DELIVERY_LIMIT as DIAG_DELIVERY_LIMIT,
  createDeliveryTrace,
  updateDeliveryTrace,
  sanitizeDeliveryDiagnostics,
} from '../delivery-diagnostics.js';
import {
  LOG_LIMIT,
  INCIDENT_LOG_LIMIT,
  DELIVERY_LIMIT,
  INCIDENT_DELIVERY_LIMIT,
  PERF_TIMELINE_LIMIT,
  SW_TIMELINE_LIMIT,
  PERF_HOURLY_LIMIT,
  MEMORY_EVENTS_LIMIT,
  LOG_MESSAGE_MAX_CHARS,
  STORAGE_SHED_TOTAL_BYTES,
  STORAGE_SHED_TELEMETRY_BYTES,
  IN_MEMORY_MAP_KEYS,
  STORAGE_BYTE_KEYS,
  ROUTINE_INCIDENT_EVENTS,
  TARGET_CODE_MAP,
  VIS_CODE_MAP,
  MEMORY_EVENT_KIND_MAP,
  MEMORY_ACTION_CODE_MAP,
  HIST_BUCKETS,
  createEmptyTelemetryMeta,
  sanitizeTelemetryMeta,
  bucketPromptLen,
  bucketChunkCount,
  bucketChunkSize,
  bucketExecBytes,
  bucketDurationMs,
  incrementHistogram,
  encodePerfTuple,
  encodeSwTuple,
  encodeMemoryEventTuple,
  sanitizePerfTimeline,
  sanitizeSwTimeline,
  sanitizePerfHourly,
  sanitizeMemoryEvents,
  sanitizePerfLatestSummary,
  updatePerfHourly,
  estimateJsonBytes,
  planQuotaShed,
  formatTimelineForExport,
  formatHourlyForExport,
} from '../telemetry-store.js';
import { buildActivityExport } from '../activity-export.js';
import { latency } from '../scripts/activity-latency.mjs';
import { recovery } from '../scripts/activity-recovery.mjs';

const read = name => fs.readFileSync(new URL('../' + name, import.meta.url), 'utf8');

const EXPECTED_IN_MEMORY_MAP_KEYS = [
  'lastDialogPingAt',
  'pendingPageResults',
  'revokedRuns',
  'runWaiters',
  'verifiedTopDocuments',
  'pendingStopIntentsByTask',
  'pendingRunIds',
  'recoveryVerifyByTask',
  'inFlightTaskIds',
  'lastOriginDispatchAt',
  'activeKeepWarmTabs',
  'desiredKeepWarmTabs',
  'autoDiscardProtectAt',
  'pendingDiscardWakeTabIds',
  'orphanWakeAttempts',
  'spaRebindTimers',
  'unboundTabRetries',
  'chunkFailureStreaks',
  'nativeBridgeDiagnosticTimes',
  'exceptionDedupMap',
  'diagnosticSnapshots',
  'activityEvents',
  'incidentStatsEvents',
  'tabPerfLatest',
  'runPermitCache',
  'unsupportedEditorDocs',
  'tabHeapBreachStreaks',
  'tabDomBreachStreaks',
  'lastIdleReloadAt',
  'intentionallyUnprotectedTabs',
  'pendingStartReservationByTask',
  'intentVersionByTask',
  'failedStopVersionByTask',
];

function makeWorstCaseTrace(sequence, baseAt, historyCount = 64) {
  const trace = createDeliveryTrace(sequence, baseAt);
  const reasons = [
    'starting', 'prepared', 'ready', 'waiting-send', 'composer-slow-write',
    'chunk-unconfirmed', 'transport-pending', 'grant-pending', 'grant-accepted',
    'awaiting-receipt', 'receipt-confirmed',
  ];
  let now = baseAt;
  for (let i = 0; i < historyCount; i++) {
    now += 1500;
    const patched = updateDeliveryTrace(trace, {
      stage: i < 10 ? 'prepare' : i < 20 ? 'readiness' : i < 30 ? 'authorization' : i < 40 ? 'dispatch' : 'receipt',
      reason: reasons[i % reasons.length],
      method: 'button',
      resultChannel: 'execute-script',
      counters: {
        pageAdmissions: 2,
        modelWrites: 3,
        domWrites: 45,
        textChunks: 37,
        slowChunks: 2,
        rejectedChunks: 1,
        chunkRestarts: 1,
        prefixRewriteRestarts: 1,
        chunkSettlementRestarts: 1,
        chunkUnserializableChecks: 4,
        chunkUnserializableRestarts: 1,
        chunkUnserializableRecoveries: 1,
        chunkDifferences: 2,
        insertedBlankSeparators: 1,
        fillCalls: 3,
        readinessChecks: 15,
        authorizationChecks: 120,
        grantRequests: 2,
        grantReadbacks: 2,
        retiredReadbacks: 1,
        dispatchAttempts: 2,
        batchedChunks: 30,
        chunkInputEvents: 30,
        receiptChecks: 40,
        manualIntents: 0,
        attachmentsRemoved: 0,
        transportErrors: 2,
        preSubmitTransportBackoffs: 3,
        leaseRenewals: 10,
        documentChanges: 1,
        emptyComposerRecoveries: 1,
      },
      timings: {
        modelWriteMs: 12345,
        domWriteMs: 98765,
        maxModelWriteMs: 4567,
        maxDomWriteMs: 12345,
        serializationMs: 2345,
        maxSerializationMs: 1234,
        maxPreSubmitTransportBackoffMs: 5000,
      },
      observations: {
        hidden: true,
        sendPresent: true,
        sendEnabled: true,
        composerPresent: true,
        busy: false,
        manualPending: false,
        batchMode: 'pre-html',
        batchSkipReason: 'mismatch-fallback',
        modelCommitKind: 'prosemirror',
      },
    }, now);
    Object.assign(trace, patched);
  }
  return updateDeliveryTrace(trace, { state: 'sent', stage: 'receipt', reason: 'receipt-confirmed' }, now + 1000);
}

function makeRealisticLog(i, baseAt) {
  return {
    at: baseAt + i * 60_000,
    event: 'busy',
    message: 'M'.repeat(LOG_MESSAGE_MAX_CHARS),
    diagnostic: {
      code: 'decision-policy-acted',
      durationMs: 123456,
      stage: 'authorization',
      resultChannel: 'execute-script',
      targetKind: 'dot',
      runKind: 'send',
      trigger: 'alarm',
      sequence: i + 1,
      sentCount: 9999,
      enabled: true,
    },
  };
}

function makeWorstCaseLog(i, baseAt) {
  return {
    at: baseAt + i * 60_000,
    event: 'policy-matched',
    message: 'M'.repeat(LOG_MESSAGE_MAX_CHARS),
    diagnostic: {
      code: 'decision-policy-acted',
      durationMs: 123456,
      stage: 'authorization',
      resultChannel: 'execute-script',
      leaseRenewals: 12,
      targetKind: 'dot',
      runKind: 'send',
      trigger: 'alarm',
      surface: 'inline-card',
      optionKind: 'always-allow',
      requestType: 'tool-approval',
      policyOutcome: 'matched-click',
      taskId: 'task-abcdefghijklmnopqrstuvwxyz-0123456789-ABCDEFGHIJKLMN',
      decisionFingerprint: 'deadbeef',
      optionCount: 4,
      evidence: [
        'role-dialog', 'aria-modal', 'approval-card', 'allow-options',
        'decision-card', 'policy-matched', 'recovery-progress', 'unclickable-routine',
      ],
      sequence: i + 1,
      sentCount: 99999,
      manualSentCount: 12345,
      unknownCount: 5,
      consecutiveTakeoverReplies: 3,
      suppressedCount: 7,
      domWrites: 45,
      textChunks: 37,
      maxDomWriteMs: 56789,
      enabled: true,
      autoAllow: true,
      autoAllowPromptFallback: true,
      autoAuthorizeTakeover: true,
      fullAutoApproval: false,
      tabBound: true,
      composerPresent: true,
      manualReply: false,
    },
  };
}

function makeFullTelemetryMeta(baseAt) {
  const meta = createEmptyTelemetryMeta(baseAt, 42, 'startup');
  meta.storageBytesTotal = 1_234_567;
  for (const key of STORAGE_BYTE_KEYS) meta.storageBytesByKey[key] = 12345;
  for (const key of IN_MEMORY_MAP_KEYS) meta.inMemoryMapSizes[key] = 64;
  meta.executeScript.calls = 54321;
  meta.executeScript.errs = 123;
  for (const b of HIST_BUCKETS.execBytes) {
    meta.executeScript.argBytesHist[b] = 999;
    meta.executeScript.resBytesHist[b] = 888;
  }
  for (const b of HIST_BUCKETS.execMs) meta.executeScript.msHist[b] = 777;
  for (const b of HIST_BUCKETS.promptLen) meta.promptLenHist[b] = 666;
  for (const b of HIST_BUCKETS.chunkCount) meta.chunkCountHist[b] = 555;
  for (const b of HIST_BUCKETS.chunkSize) meta.chunkSizeHist[b] = 444;
  for (const k of Object.keys(meta.tabLifecycle)) meta.tabLifecycle[k] = 321;
  meta.contention.transactCalls = 123456;
  meta.contention.transactPeak = 12;
  meta.contention.transactMaxMs = 9876;
  meta.contention.lockWaitMaxMs = 5432;
  meta.contention.originStaggerWaits = 4321;
  meta.contention.runPermitHits = 98765;
  meta.contention.runPermitMisses = 1234;
  meta.contention.editorCommitSkips = 567;
  for (const b of HIST_BUCKETS.lockWaitMs) meta.contention.lockWaitMsHist[b] = 333;
  for (const b of HIST_BUCKETS.originStaggerWaitMs) meta.contention.originStaggerWaitMsHist[b] = 222;
  meta.shedCount = 3;
  return meta;
}

test('constants, allowlists, and DEFAULT_CONFIG invariants match v6.8.6 contract', () => {
  assert.equal(LOG_LIMIT, 500);
  assert.equal(INCIDENT_LOG_LIMIT, 300);
  assert.equal(DELIVERY_LIMIT, 60);
  assert.equal(DIAG_DELIVERY_LIMIT, 60);
  assert.equal(INCIDENT_DELIVERY_LIMIT, 60);
  assert.equal(PERF_TIMELINE_LIMIT, 360);
  assert.equal(SW_TIMELINE_LIMIT, 180);
  assert.equal(PERF_HOURLY_LIMIT, 72);
  assert.equal(MEMORY_EVENTS_LIMIT, 60);
  assert.equal(LOG_MESSAGE_MAX_CHARS, 240);
  assert.equal(STORAGE_SHED_TOTAL_BYTES, 8_500_000);
  assert.equal(STORAGE_SHED_TELEMETRY_BYTES, 1_500_000);

  assert.equal(IN_MEMORY_MAP_KEYS.length, 33);
  assert.equal(new Set(IN_MEMORY_MAP_KEYS).size, 33);
  assert.deepEqual([...IN_MEMORY_MAP_KEYS], EXPECTED_IN_MEMORY_MAP_KEYS);
  assert.ok(Object.isFrozen(IN_MEMORY_MAP_KEYS));
  assert.ok(Object.isFrozen(STORAGE_BYTE_KEYS));
  assert.ok(STORAGE_BYTE_KEYS.includes('perfTimeline'));
  assert.ok(STORAGE_BYTE_KEYS.includes('memoryPolicy'));
  assert.equal(ROUTINE_INCIDENT_EVENTS.size, 12);
  for (const evt of ['started', 'start', 'resumed', 'resume', 'reply-check-complete', 'auto-allowed',
    'progress-observed', 'agent-resumed', 'decision-dismissed', 'ready', 'quiet', 'skipped']) {
    assert.ok(ROUTINE_INCIDENT_EVENTS.has(evt));
  }
  assert.deepEqual(TARGET_CODE_MAP, { unknown: 0, dot: 1, chatgpt: 2, gemini: 3, claude: 4 });
  assert.deepEqual(VIS_CODE_MAP, { unknown: 0, visible: 1, hidden: 2, prerender: 3 });
  assert.equal(MEMORY_EVENT_KIND_MAP['memory-threshold-warn'], 1);
  assert.equal(MEMORY_EVENT_KIND_MAP['memory-safe-reload'], 9);
  assert.equal(MEMORY_ACTION_CODE_MAP.reload, 2);

  assert.equal(Object.hasOwn(DEFAULT_CONFIG, 'memoryPolicy'), false);
  const cfg = readConfig({ prompt: 'hello' });
  assert.equal(Object.hasOwn(cfg, 'memoryPolicy'), false);
});

test('readMemoryPolicy validates strict own-data types, bounds, cross-field constraints, and getter traps', () => {
  assert.deepEqual(DEFAULT_MEMORY_POLICY, {
    keepWarmMode: 'active-only',
    autoReleaseKeepWarmOnIdleMs: 120_000,
    maxTabHeapWarnMb: 768,
    maxTabHeapReloadMb: 0,
    maxDomNodesWarn: 15_000,
    maxDomNodesReload: 0,
    idleReloadCooldownMin: 30,
  });
  assert.ok(Object.isFrozen(DEFAULT_MEMORY_POLICY));

  for (const missing of [undefined, null]) {
    const policy = readMemoryPolicy(missing);
    assert.deepEqual(policy, DEFAULT_MEMORY_POLICY);
    assert.notEqual(policy, DEFAULT_MEMORY_POLICY);
  }

  assert.deepEqual(readMemoryPolicy({
    keepWarmMode: 'off',
    autoReleaseKeepWarmOnIdleMs: 0,
    maxTabHeapWarnMb: 128,
    maxTabHeapReloadMb: 256,
    maxDomNodesWarn: 1000,
    maxDomNodesReload: 20_000,
    idleReloadCooldownMin: 5,
    extraIgnored: 'ignored',
  }), {
    keepWarmMode: 'off',
    autoReleaseKeepWarmOnIdleMs: 0,
    maxTabHeapWarnMb: 128,
    maxTabHeapReloadMb: 256,
    maxDomNodesWarn: 1000,
    maxDomNodesReload: 20_000,
    idleReloadCooldownMin: 5,
  });

  assert.deepEqual(readMemoryPolicy({
    keepWarmMode: 'always',
    autoReleaseKeepWarmOnIdleMs: 3_600_000,
    maxTabHeapWarnMb: 8192,
    maxTabHeapReloadMb: 8192,
    maxDomNodesWarn: 200_000,
    maxDomNodesReload: 500_000,
    idleReloadCooldownMin: 1440,
  }), {
    keepWarmMode: 'always',
    autoReleaseKeepWarmOnIdleMs: 3_600_000,
    maxTabHeapWarnMb: 8192,
    maxTabHeapReloadMb: 8192,
    maxDomNodesWarn: 200_000,
    maxDomNodesReload: 500_000,
    idleReloadCooldownMin: 1440,
  });

  assert.equal(readMemoryPolicy({ maxTabHeapWarnMb: 0, maxTabHeapReloadMb: 256 }).maxTabHeapReloadMb, 256);
  assert.equal(readMemoryPolicy({ maxTabHeapWarnMb: 768, maxTabHeapReloadMb: 0 }).maxTabHeapReloadMb, 0);
  assert.equal(readMemoryPolicy({ maxDomNodesWarn: 0, maxDomNodesReload: 20_000 }).maxDomNodesReload, 20_000);
  assert.equal(readMemoryPolicy({ maxDomNodesWarn: 50_000, maxDomNodesReload: 0 }).maxDomNodesReload, 0);

  // Cross-field violation: reload < warn when both > 0
  assert.throws(() => readMemoryPolicy({ maxTabHeapWarnMb: 768, maxTabHeapReloadMb: 512 }), Error);
  assert.throws(() => readMemoryPolicy({ maxDomNodesWarn: 50_000, maxDomNodesReload: 30_000 }), Error);

  const invalids = [
    'invalid',
    42,
    true,
    [],
    { keepWarmMode: 'sometimes' },
    { keepWarmMode: null },
    { autoReleaseKeepWarmOnIdleMs: 5_000 },
    { autoReleaseKeepWarmOnIdleMs: 3_600_001 },
    { autoReleaseKeepWarmOnIdleMs: 120_000.5 },
    { autoReleaseKeepWarmOnIdleMs: -1 },
    { maxTabHeapWarnMb: 64 },
    { maxTabHeapWarnMb: 8193 },
    { maxTabHeapReloadMb: 128 },
    { maxTabHeapReloadMb: 16385 },
    { maxDomNodesWarn: 999 },
    { maxDomNodesWarn: 200_001 },
    { maxDomNodesReload: 19_999 },
    { maxDomNodesReload: 500_001 },
    { maxDomNodesReload: 25_000.5 },
    { idleReloadCooldownMin: 0 },
    { idleReloadCooldownMin: 4 },
    { idleReloadCooldownMin: 1441 },
    { idleReloadCooldownMin: '30' },
  ];
  for (const bad of invalids) {
    assert.throws(() => readMemoryPolicy(bad), Error, `Expected throw for ${JSON.stringify(bad)}`);
  }

  let getterInvoked = false;
  const trapped = {};
  Object.defineProperty(trapped, 'maxTabHeapWarnMb', {
    enumerable: true,
    get() { getterInvoked = true; return 512; },
  });
  assert.throws(() => readMemoryPolicy(trapped), Error);
  assert.equal(getterInvoked, false);

  // Prototype-inherited properties are ignored (own-data only)
  const inherited = Object.create({ keepWarmMode: 'always', maxTabHeapReloadMb: 2048 });
  assert.deepEqual(readMemoryPolicy(inherited), DEFAULT_MEMORY_POLICY);
});

test('histogram helpers and updatePerfHourly maintain bounded buckets', () => {
  assert.equal(bucketPromptLen(0), '0');
  assert.equal(bucketPromptLen(-5), '0');
  assert.equal(bucketPromptLen(500), '1-1k');
  assert.equal(bucketPromptLen(4000), '1k-4k');
  assert.equal(bucketPromptLen(12000), '4k-12k');
  assert.equal(bucketPromptLen(32000), '12k-32k');
  assert.equal(bucketPromptLen(64000), '32k-64k');
  assert.equal(bucketPromptLen(100000), '64k-100k');
  assert.equal(bucketPromptLen(150000), '>100k');

  assert.equal(bucketChunkCount(0), '0');
  assert.equal(bucketChunkCount(1), '1');
  assert.equal(bucketChunkCount(5), '2-5');
  assert.equal(bucketChunkCount(10), '6-10');
  assert.equal(bucketChunkCount(25), '11-25');
  assert.equal(bucketChunkCount(50), '26-50');
  assert.equal(bucketChunkCount(51), '>50');

  assert.equal(bucketChunkSize(0), '0');
  assert.equal(bucketChunkSize(1000), '1-1k');
  assert.equal(bucketChunkSize(12000), '4k-12k');
  assert.equal(bucketChunkSize(24000), '12k-24k');
  assert.equal(bucketChunkSize(32000), '24k-32k');
  assert.equal(bucketChunkSize(40000), '>32k');

  assert.equal(bucketExecBytes(0), '0');
  assert.equal(bucketExecBytes(1024), '1-1k');
  assert.equal(bucketExecBytes(4096), '1k-4k');
  assert.equal(bucketExecBytes(16384), '4k-16k');
  assert.equal(bucketExecBytes(65536), '16k-64k');
  assert.equal(bucketExecBytes(262144), '64k-256k');
  assert.equal(bucketExecBytes(300000), '>256k');

  assert.equal(bucketDurationMs(0), '0-10');
  assert.equal(bucketDurationMs(25), '10-50');
  assert.equal(bucketDurationMs(100), '50-200');
  assert.equal(bucketDurationMs(500), '200-1k');
  assert.equal(bucketDurationMs(2500), '1k-5k');
  assert.equal(bucketDurationMs(15000), '5k-20k');
  assert.equal(bucketDurationMs(25000), '>20k');

  const hist = {};
  incrementHistogram(hist, '1-1k');
  incrementHistogram(hist, '1-1k');
  incrementHistogram(hist, 'SECRET_USER_PROMPT');
  assert.deepEqual(hist, { '1-1k': 2 });

  const baseHour = 1_700_000_400_000;
  let hourly = updatePerfHourly([], baseHour, { heapUsedMb: 500, domNodes: 12000, sends: 2, storageKb: 300 });
  hourly = updatePerfHourly(hourly, baseHour + 60_000, { heapUsedMb: 900, domNodes: 15000, failures: 1, storageKb: 450, ltSum: 3 });
  hourly = updatePerfHourly(hourly, baseHour + 120_000, { heapUsedMb: 600, memWarns: 1, memReloads: 1, swBoots: 2 });
  assert.equal(hourly.length, 1);
  assert.equal(hourly[0][0], Math.floor(baseHour / 3_600_000) * 3_600_000);
  assert.equal(hourly[0][1], 3); // samples
  assert.equal(hourly[0][2], 500); // heapMin
  assert.ok(hourly[0][3] >= 500 && hourly[0][3] <= 900); // heapP50
  assert.equal(hourly[0][4], 900); // heapMax
  assert.equal(hourly[0][5], 15000); // domMax
  assert.equal(hourly[0][6], 3); // ltSum
  assert.equal(hourly[0][7], 2); // sends
  assert.equal(hourly[0][8], 1); // failures
  assert.equal(hourly[0][12], 1); // memWarns
  assert.equal(hourly[0][13], 1); // memReloads
  assert.equal(hourly[0][14], 2); // swBoots
  assert.equal(hourly[0][15], 450); // storageKbMax

  for (let h = 1; h <= 80; h++) {
    hourly = updatePerfHourly(hourly, baseHour + h * 3_600_000, { sends: 1 });
  }
  assert.equal(hourly.length, PERF_HOURLY_LIMIT);
});

test('worst-case storage telemetry and full v8 export stay strictly under 1.5 MB', () => {
  const baseAt = 1_766_667_000_000;
  const logs = Array.from({ length: LOG_LIMIT }, (_, i) => makeWorstCaseLog(i, baseAt));
  const incidentLogs = Array.from({ length: INCIDENT_LOG_LIMIT }, (_, i) => makeWorstCaseLog(i, baseAt));
  const deliveries = Array.from({ length: DELIVERY_LIMIT }, (_, i) => makeWorstCaseTrace(i + 1, baseAt + i * 60_000));
  const incidentDeliveries = Array.from({ length: INCIDENT_DELIVERY_LIMIT }, (_, i) => makeWorstCaseTrace(i + 100, baseAt + i * 60_000));
  const perfTimeline = Array.from({ length: PERF_TIMELINE_LIMIT }, (_, i) => encodePerfTuple({
    at: baseAt + i * 120_000,
    slotIdx: i % 8,
    targetKind: 'dot',
    flags: 0x0f,
    heapUsedMb: 2048,
    heapTotalMb: 3072,
    heapLimitMb: 4096,
    domNodes: 45000,
    turns: 1200,
    iframes: 12,
    svgs: 850,
    longTasksD: 15,
    maxLtMs: 2500,
    scansD: 40,
    scanMaxMs: 320,
    scanP95Ms: 120,
    mutRecD: 15000,
    mutIgnD: 14500,
    visibilityState: 'hidden',
    keepWarmHeld: true,
    extListeners: 12,
  }));
  const swTimeline = Array.from({ length: SW_TIMELINE_LIMIT }, (_, i) => encodeSwTuple({
    at: baseAt + i * 120_000,
    uptimeSec: 86400 + i * 120,
    heapUsedMb: 64,
    heapTotalMb: 128,
    storageKb: 1200,
    activeTabs: 6,
    enabledTabs: 6,
    kwDesired: 4,
    kwActive: 4,
    execScriptD: 120,
    execErrD: 2,
    execMaxMs: 4500,
    transactPeak: 8,
    lockWaitMaxMs: 250,
    mapEntriesTotal: 320,
  }));
  const perfHourly = Array.from({ length: PERF_HOURLY_LIMIT }, (_, i) => [
    Math.floor(baseAt / 3_600_000) * 3_600_000 + i * 3_600_000,
    30, 1200, 2048, 3400, 48000, 120, 45, 3, 1, 2, 1, 4, 1, 2, 1250,
  ]);
  const memoryEvents = Array.from({ length: MEMORY_EVENTS_LIMIT }, (_, i) => encodeMemoryEventTuple({
    at: baseAt + i * 60_000,
    kind: 'memory-threshold-warn',
    slotIdx: i % 8,
    targetKind: 'dot',
    heapUsedMb: 2400,
    heapLimitMb: 4096,
    domNodes: 42000,
    action: 'warn',
  }));
  const telemetryMeta = makeFullTelemetryMeta(baseAt);
  const perfLatestSummary = {
    updatedAt: baseAt + 1000,
    sample: { longTasks: 50, maxLongTaskMs: 1200, scanCount: 500, scanMsMax: 300, scanMsP95: 90, heapUsedMb: 2048, heapPeakMb: 3000 },
  };
  const deliveryEvictions = {
    running: 1, sent: 100, 'manual-sent': 10, cancelled: 2, unknown: 3, blocked: 4, error: 5, interrupted: 1,
    confirmedReceipts: 110, automaticReceipts: 100, manualReceipts: 10,
  };
  const activityStats = {
    totalLogged: 5000,
    firstEventAt: baseAt,
    lastEventAt: baseAt + 3_600_000,
    countsByEvent: { sent: 1000, busy: 500, paused: 10 },
    countsByCode: { 'decision-policy-acted': 200, 'lease-waiting': 50 },
    pauseByCode: { 'manual-pause': 10 },
    exceptionByKind: { 'execution-exception': 2 },
  };
  const diagnosticsHealth = { writeFailures: 0, persistence: 'available' };

  const realisticStorage = {
    logs: Array.from({ length: LOG_LIMIT }, (_, i) => makeRealisticLog(i, baseAt)),
    deliveryDiagnostics: Array.from({ length: DELIVERY_LIMIT }, (_, i) => makeWorstCaseTrace(i + 1, baseAt + i * 60_000, 24)),
    incidentLogs: Array.from({ length: INCIDENT_LOG_LIMIT }, (_, i) => makeRealisticLog(i, baseAt)),
    incidentDeliveries: Array.from({ length: INCIDENT_DELIVERY_LIMIT }, (_, i) => makeWorstCaseTrace(i + 100, baseAt + i * 60_000, 24)),
    perfTimeline, swTimeline, perfHourly, memoryEvents, telemetryMeta,
    perfLatestSummary, activityStats, deliveryEvictions, diagnosticsHealth,
  };
  const realisticStorageBytes = estimateJsonBytes(realisticStorage);
  assert.ok(realisticStorageBytes > 0 && realisticStorageBytes < STORAGE_SHED_TELEMETRY_BYTES,
    `Realistic worst-case storage telemetry ${realisticStorageBytes} bytes exceeded ${STORAGE_SHED_TELEMETRY_BYTES}`);

  // Pathological all-optional-fields + all-64-history-entries case:
  // raw storage triggers planQuotaShed if > 1.5 MB, while the full v8 export
  // (which strips free-form messages) stays strictly under 1.5 MB.
  const pathologicalStorageBytes = estimateJsonBytes({
    logs, deliveryDiagnostics: deliveries, incidentLogs, incidentDeliveries,
    perfTimeline, swTimeline, perfHourly, memoryEvents, telemetryMeta,
    perfLatestSummary, activityStats, deliveryEvictions, diagnosticsHealth,
  });
  if (pathologicalStorageBytes > STORAGE_SHED_TELEMETRY_BYTES) {
    const plan = planQuotaShed({
      totalBytes: pathologicalStorageBytes,
      telemetryBytes: pathologicalStorageBytes,
      logsCount: logs.length,
      deliveriesCount: deliveries.length,
      perfTimelineCount: perfTimeline.length,
    });
    assert.equal(plan.shouldShed, true);
    assert.ok(plan.dropLogs > 0 && plan.dropDeliveries > 0 && plan.dropPerfTimeline > 0);
  }

  for (const includeTimestamps of [false, true]) {
    const exported = buildActivityExport({
      logs, deliveries, incidentLogs, incidentDeliveries,
      perfTimeline, swTimeline, perfHourly, memoryEvents, telemetryMeta,
      pagePerf: perfLatestSummary.sample, activityStats, deliveryEvictions, diagnosticsHealth,
      environment: {
        platform: 'Win32', browser: 'Chromium/136', language: 'en-US',
        browserFlavor: 'chrome', browserMajor: 136, viewportBucket: 'lg', dprBucket: '2',
      },
      extensionVersion: '6.8.6',
      now: baseAt + 80 * 3_600_000,
      includeTimestamps,
    });
    assert.equal(exported.version, 8);
    assert.deepEqual(exported.retention, { logs: 500, deliveries: 60, incidentLogs: 300, incidentDeliveries: 60 });
    assert.equal(exported.coverage.telemetryShed, 3);
    assert.equal(exported.perfTimeline.length, 360);
    assert.equal(exported.swTimeline.length, 180);
    assert.equal(exported.perfHourly.length, 72);
    assert.equal(exported.memoryEvents.length, 60);
    const exportBytes = estimateJsonBytes(exported);
    assert.ok(exportBytes > 0 && exportBytes < STORAGE_SHED_TELEMETRY_BYTES,
      `Worst-case v8 export (includeTimestamps=${includeTimestamps}) ${exportBytes} bytes exceeded ${STORAGE_SHED_TELEMETRY_BYTES}`);
  }
});

test('privacy fuzzing blocks prompts, URLs, emails, titles, tabIds, and getter traps', () => {
  const sentinels = [
    'SECRET_PROMPT_TEXT',
    'https://chatgpt.com/c/secret-conversation-id',
    'user.secret@example.com',
    'Private Conversation Title',
    'tab-id-987654',
  ];
  let trapHits = 0;
  const withTraps = obj => {
    Object.defineProperty(obj, 'secretGetter', {
      enumerable: true,
      get() { trapHits++; throw new Error('getter executed'); },
    });
    return obj;
  };
  const baseAt = 1_766_667_000_000;
  const poisonedMeta = withTraps({
    swBootCount: 2,
    swBootReason: 'SECRET_PROMPT_TEXT',
    swStartedAt: baseAt,
    storageBytesTotal: 1000,
    storageBytesByKey: withTraps({ logs: 500, 'https://chatgpt.com/c/secret-conversation-id': 999 }),
    inMemoryMapSizes: withTraps({ tabPerfLatest: 1, 'Private Conversation Title': 9 }),
    executeScript: withTraps({
      calls: 5, errs: 1,
      argBytesHist: withTraps({ '1-1k': 2, 'user.secret@example.com': 4 }),
      resBytesHist: {}, msHist: {},
    }),
    promptLenHist: withTraps({ '1-1k': 1, 'tab-id-987654': 2 }),
    prompt: sentinels[0],
    url: sentinels[1],
    email: sentinels[2],
    title: sentinels[3],
    tabId: sentinels[4],
  });
  Object.defineProperty(poisonedMeta, 'swBootCount', {
    enumerable: true,
    get() { trapHits++; return 999; },
  });

  const poisonedEnv = withTraps({
    platform: 'Win32',
    browserFlavor: 'https://chatgpt.com/c/secret-conversation-id',
    browserMajor: 1500,
    viewportBucket: 'SECRET_PROMPT_TEXT',
    dprBucket: 'user.secret@example.com',
    title: sentinels[3],
  });

  const poisonedPerfRow = withTraps({
    at: baseAt + 5000,
    slotIdx: 1,
    targetKind: sentinels[1],
    heapUsedMb: 512,
    prompt: sentinels[0],
    title: sentinels[3],
    tabId: 987654,
  });
  const poisonedSwRow = withTraps({
    at: baseAt + 10_000,
    uptimeSec: 120,
    url: sentinels[1],
    email: sentinels[2],
  });
  const poisonedMemEvt = withTraps({
    at: baseAt + 15_000,
    kind: sentinels[0],
    targetKind: sentinels[3],
    action: sentinels[2],
  });
  const poisonedSummary = withTraps({
    updatedAt: baseAt + 1000,
    sample: withTraps({
      longTasks: 1, maxLongTaskMs: 100, scanCount: 2, scanMsMax: 10, scanMsP95: 8,
      prompt: sentinels[0],
    }),
  });
  assert.equal(sanitizePerfLatestSummary(poisonedSummary).sample.prompt, undefined);
  assert.equal(sanitizeTelemetryMeta({}), null);
  assert.equal(sanitizeTelemetryMeta({ prompt: sentinels[0] }), null);

  const exportedRel = buildActivityExport({
    logs: [withTraps({ at: baseAt, event: 'memory-threshold-warn', message: sentinels[0], diagnostic: withTraps({ code: 'memory-threshold-warn', prompt: sentinels[0], url: sentinels[1] }) })],
    deliveries: [createDeliveryTrace(1, baseAt)],
    perfTimeline: [poisonedPerfRow],
    swTimeline: [poisonedSwRow],
    perfHourly: [[Math.floor(baseAt / 3_600_000) * 3_600_000, 1, 100, 100, 100, 5000, 0, 1, 0, 0, 0, 0, 0, 0, 0, 10]],
    memoryEvents: [poisonedMemEvt],
    telemetryMeta: poisonedMeta,
    environment: poisonedEnv,
    extensionVersion: '6.8.6',
    now: baseAt + 60_000,
    includeTimestamps: false,
  });

  const relJson = JSON.stringify(exportedRel);
  for (const sentinel of sentinels) {
    assert.equal(relJson.includes(sentinel), false, `Sentinel leaked: ${sentinel}`);
  }
  assert.equal(trapHits, 0, 'Getter trap was executed!');
  assert.equal(exportedRel.timestampMode, 'relative-ms');
  const expectedHourOrigin = Math.floor(baseAt / 3_600_000) * 3_600_000;
  const hourLeadSec = Math.round((baseAt - expectedHourOrigin) / 1000);
  assert.equal(exportedRel.perfTimeline[0][0], hourLeadSec + 5); // dtSec from earliest origin (perfHourly bucket)
  assert.equal(exportedRel.swTimeline[0][0], hourLeadSec + 10);
  assert.equal(exportedRel.memoryEvents[0][0], hourLeadSec + 15);
  assert.equal(exportedRel.perfHourly[0][0], 0);
  assert.equal(Object.hasOwn(exportedRel.telemetryMeta, 'swStartedAt'), false);
  assert.equal(exportedRel.telemetryMeta.swUptimeMs, 60_000);
  assert.equal(exportedRel.telemetryMeta.swBootCount, 0); // getter ignored
  assert.equal(exportedRel.environment.platform, 'Win32');
  assert.equal(exportedRel.environment.browserFlavor, undefined);
  assert.equal(exportedRel.environment.browserMajor, undefined);

  const exportedAbs = buildActivityExport({
    perfTimeline: [poisonedPerfRow],
    telemetryMeta: poisonedMeta,
    includeTimestamps: true,
    now: baseAt + 60_000,
  });
  assert.equal(exportedAbs.perfTimeline[0][0], baseAt + 5000);
  assert.equal(exportedAbs.telemetryMeta.swStartedAt, baseAt);
  assert.equal(trapHits, 0);

  // Confirm helper functions ignore getter traps
  const trappedShed = {};
  Object.defineProperty(trappedShed, 'totalBytes', { get() { trapHits++; return 99_999_999; } });
  assert.deepEqual(planQuotaShed(trappedShed), { shouldShed: false, dropLogs: 0, dropDeliveries: 0, dropPerfTimeline: 0 });
  const trappedHourly = {};
  Object.defineProperty(trappedHourly, 'heapUsedMb', { get() { trapHits++; return 999; } });
  updatePerfHourly([], baseAt, trappedHourly);
  assert.equal(trapHits, 0);
});

test('planQuotaShed follows total and telemetry byte thresholds', () => {
  assert.deepEqual(planQuotaShed({
    totalBytes: 8_500_000, telemetryBytes: 1_500_000,
    logsCount: 500, deliveriesCount: 60, perfTimelineCount: 360,
  }), { shouldShed: false, dropLogs: 0, dropDeliveries: 0, dropPerfTimeline: 0 });

  assert.deepEqual(planQuotaShed({
    totalBytes: 8_500_001, telemetryBytes: 500_000,
    logsCount: 500, deliveriesCount: 60, perfTimelineCount: 360,
  }), { shouldShed: true, dropLogs: 125, dropDeliveries: 15, dropPerfTimeline: 0 });

  assert.deepEqual(planQuotaShed({
    totalBytes: 1_550_000, telemetryBytes: 1_550_000,
    logsCount: 500, deliveriesCount: 60, perfTimelineCount: 360,
  }), { shouldShed: true, dropLogs: 125, dropDeliveries: 15, dropPerfTimeline: 0 });

  assert.deepEqual(planQuotaShed({
    totalBytes: 2_000_000, telemetryBytes: 2_000_000,
    logsCount: 500, deliveriesCount: 60, perfTimelineCount: 360,
  }), { shouldShed: true, dropLogs: 125, dropDeliveries: 15, dropPerfTimeline: 90 });

  assert.deepEqual(planQuotaShed({
    totalBytes: 2_000_000, telemetryBytes: 2_000_000,
    logsCount: 0, deliveriesCount: 0, perfTimelineCount: 0,
  }), { shouldShed: true, dropLogs: 0, dropDeliveries: 0, dropPerfTimeline: 0 });
});

test('activity-export v8 retains 500/60/300/60, accepts new events/diagnostics, and omits absent optional keys', () => {
  const baseAt = 1_766_667_000_000;
  const newEvents = [
    'memory-threshold-warn', 'memory-idle-reload', 'memory-reload-skipped',
    'keepwarm-acquired', 'keepwarm-released', 'tab-discarded', 'tab-frozen', 'telemetry-shed',
  ];
  const newDiagnostics = [
    'lease-waiting', 'wait-deadline-expired', 'wait-page-changed', 'wait-reply-invalid',
    'memory-threshold-warn', 'memory-idle-reload', 'memory-reload-skipped', 'tab-discarded', 'telemetry-shed',
  ];
  const logs = Array.from({ length: 510 }, (_, i) => ({
    at: baseAt + i * 1000,
    event: newEvents[i % newEvents.length],
    diagnostic: { code: newDiagnostics[i % newDiagnostics.length] },
  }));
  const incidentLogs = Array.from({ length: 350 }, (_, i) => ({ at: baseAt + i * 1000, event: 'busy' }));
  const deliveries = Array.from({ length: 70 }, (_, i) => createDeliveryTrace(i + 1, baseAt + i * 1000));
  const incidentDeliveries = Array.from({ length: 70 }, (_, i) => createDeliveryTrace(i + 100, baseAt + i * 1000));

  const report = buildActivityExport({ logs, deliveries, incidentLogs, incidentDeliveries, now: baseAt + 1_000_000 });
  assert.equal(report.version, 8);
  assert.equal(report.logs.length, 500);
  assert.equal(report.excludedEntries, 10);
  assert.equal(report.deliveries.length, 60);
  assert.equal(report.incidents.logs.length, 300);
  assert.equal(report.incidents.excludedLogs, 50);
  assert.equal(report.incidents.deliveries.length, 60);
  assert.equal(report.incidents.excludedDeliveries, 10);
  assert.equal(Object.hasOwn(report, 'perfTimeline'), false);
  assert.equal(Object.hasOwn(report, 'swTimeline'), false);
  assert.equal(Object.hasOwn(report, 'perfHourly'), false);
  assert.equal(Object.hasOwn(report, 'memoryEvents'), false);
  assert.equal(Object.hasOwn(report, 'telemetryMeta'), false);
  assert.equal(Object.hasOwn(report.coverage, 'telemetryShed'), false);

  for (const evt of newEvents) assert.ok(report.logs.some(row => row.event === evt), `Missing event ${evt}`);
  for (const code of newDiagnostics) assert.ok(report.logs.some(row => row.diagnostic?.code === code), `Missing diagnostic ${code}`);

  // Confirm new delivery-diagnostics reasons survive sanitization
  for (const reason of ['lease-waiting', 'wait-deadline-expired', 'wait-page-changed', 'wait-reply-invalid']) {
    const trace = updateDeliveryTrace(createDeliveryTrace(1, baseAt), { state: 'blocked', stage: 'authorization', reason }, baseAt + 50);
    assert.equal(sanitizeDeliveryDiagnostics(trace).reason, reason);
  }
});

test('formatTimelineForExport and formatHourlyForExport handle empty inputs and relative offsets', () => {
  const origin = 1_766_667_000_000;
  assert.deepEqual(formatTimelineForExport([], false, origin), []);
  assert.deepEqual(formatHourlyForExport([], false, origin), []);
  const timeline = [[origin + 2500, 1], [origin + 10_400, 2]];
  assert.deepEqual(formatTimelineForExport(timeline, false, origin), [[3, 1], [10, 2]]);
  assert.deepEqual(formatTimelineForExport(timeline, true, origin), timeline);
  assert.equal(timeline[0][0], origin + 2500); // input not mutated
  const hourly = [[origin, 1], [origin + 7_200_000, 2]];
  assert.deepEqual(formatHourlyForExport(hourly, false, origin), [[0, 1], [2, 2]]);
  assert.deepEqual(formatHourlyForExport(hourly, true, origin), hourly);
});

test('activity-latency and activity-recovery dual-read v7 (200/20) and v8 (500/60)', () => {
  const delivery = { state: 'sent', reason: 'receipt-confirmed', observations: { hidden: false }, timings: { elapsedMs: 12 }, counters: { dispatchAttempts: 1 } };
  const log = { event: 'sent' };

  const v7Ok = { format: 'agent-continue-activity', version: 7, logs: Array(200).fill(log), deliveries: Array(20).fill(delivery) };
  assert.equal(latency(v7Ok).confirmed, 20);
  assert.equal(recovery(v7Ok).retainedConfirmed, 20);
  assert.throws(() => latency({ ...v7Ok, deliveries: Array(21).fill(delivery) }), /v7 or v8/);
  assert.throws(() => recovery({ ...v7Ok, logs: Array(201).fill(log) }), /Invalid logs/);

  const v8Ok = { format: 'agent-continue-activity', version: 8, logs: Array(500).fill(log), deliveries: Array(60).fill(delivery) };
  assert.equal(latency(v8Ok).confirmed, 60);
  assert.equal(recovery(v8Ok).retainedConfirmed, 60);
  assert.throws(() => latency({ ...v8Ok, deliveries: Array(61).fill(delivery) }), /v7 or v8/);
  assert.throws(() => recovery({ ...v8Ok, logs: Array(501).fill(log) }), /Invalid logs/);

  for (const badVersion of [0, 6, 9, '8']) {
    assert.throws(() => latency({ ...v8Ok, version: badVersion }), /v7 or v8/);
  }
});

test('telemetry-store.js is pure, in both package.py tuples, and clean of CWS_PURE banned tokens', () => {
  const pkg = read('scripts/package.py');
  const tupleEntries = name => {
    const body = pkg.match(new RegExp(`^${name} = \\(([\\s\\S]*?)^\\)`, 'm'))?.[1];
    assert.ok(body, `Missing tuple ${name}`);
    return [...body.matchAll(/"([^"\n]+)"/g)].map(m => m[1]);
  };
  assert.ok(tupleEntries('CWS_PURE_RUNTIME_FILES').includes('telemetry-store.js'));
  assert.ok(tupleEntries('RUNTIME_FILES').includes('telemetry-store.js'));

  const bannedBody = pkg.match(/^CWS_PURE_BANNED_CODE_TOKENS = \(([\s\S]*?)^\)/m)?.[1];
  assert.ok(bannedBody, 'Missing CWS_PURE_BANNED_CODE_TOKENS');
  const bannedTokens = [...bannedBody.matchAll(/b"([^"]+)"/g)].map(m => m[1]);
  assert.ok(bannedTokens.length > 0);

  const storeSource = read('telemetry-store.js');
  assert.equal(/\bchrome\./.test(storeSource), false, 'telemetry-store.js must have zero chrome.* calls');
  for (const token of bannedTokens) {
    assert.equal(storeSource.includes(token), false, `telemetry-store.js contains banned token: ${token}`);
  }
  const loopbackRe = /https?:\/\/(?:127(?:\.\d{1,3}){3}(?!:391(?:4\d|50)(?:[^\d]|$))|localhost|\[::1\])/i;
  assert.equal(loopbackRe.test(storeSource), false, 'telemetry-store.js contains forbidden loopback URL');
});

const tbRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tbBgUrl = pathToFileURL(path.join(tbRoot, 'background.js')).href;
let tbBgSeq = 0;

const tbCopy = value => (value === undefined ? undefined : structuredClone(value));
const tbDelay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function tbUntil(fn, label = 'condition', timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await tbDelay(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}
function tbDeferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function createBgHarness(seed = {}) {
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
    session: tbCopy(seed.session || {}),
    local: tbCopy(seed.local || { uiLanguage: 'en', config: { prompt: 'BASE_DRAFT', intervalMinutes: 5 } }),
    tabs: tbCopy(seed.tabs || [
      { id: 1, url: 'https://chatgpt.com/c/alpha', title: 'Alpha Chat', windowId: 10, autoDiscardable: true },
      { id: 2, url: 'https://gemini.google.com/app/beta', title: 'Beta Gemini', windowId: 10, autoDiscardable: true },
    ]),
    alarms: new Map(),
    tabMessages: [],
    reloads: [],
    telemetryWrites: [],
    badge: { text: '', color: '', title: '' },
  };
  const grantedOrigins = new Set(seed.grantedOrigins || ['https://gemini.google.com/*', 'https://claude.ai/*']);
  const grantedPermissions = new Set(seed.grantedPermissions || ['power']);
  const h = {
    state,
    listeners,
    beforeStorageSet: seed.beforeStorageSet || null,
    beforeStorageRemove: seed.beforeStorageRemove || null,
    onTabMessage: seed.onTabMessage || (() => ({ ok: true, keepWarm: true })),
    onTabReload: seed.onTabReload || null,
    chrome: null,
    extSender: (page = 'popup.html') => ({ id: 'ext-tb-test', url: `chrome-extension://ext-tb-test/${page}` }),
  };

  const makeArea = name => ({
    async get(key) {
      if (key === null || key === undefined) return tbCopy(state[name]);
      const keys = Array.isArray(key) ? key : (typeof key === 'string' ? [key] : Object.keys(key));
      return Object.fromEntries(keys.map(k => [k, tbCopy(state[name][k])]));
    },
    async set(value) {
      if (name === 'local' && Object.hasOwn(value, 'telemetryMeta')) {
        state.telemetryWrites.push(tbCopy({ telemetryMeta: value.telemetryMeta, memoryEvents: value.memoryEvents }));
      }
      await h.beforeStorageSet?.(name, value, state);
      Object.assign(state[name], tbCopy(value));
      if (name === 'local') {
        const changes = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, { newValue: tbCopy(v) }]));
        for (const fn of listeners.onChanged) fn(changes, 'local');
      }
    },
    async remove(key) {
      await h.beforeStorageRemove?.(name, key, state);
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
      async get(name) { return tbCopy(state.alarms.get(name) || null); },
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
      async query() { return state.tabs.map(tbCopy); },
      async get(id) {
        const found = state.tabs.find(tab => tab.id === id);
        if (!found) throw new Error('No tab with id ' + id);
        return tbCopy(found);
      },
      async create(opts) {
        const tab = { id: state.tabs.length + 100, url: opts.url, title: opts.url, active: opts.active !== false, windowId: 10 };
        state.tabs.push(tab);
        return tbCopy(tab);
      },
      async update(id, upd) {
        const tab = state.tabs.find(t => t.id === id);
        if (tab) Object.assign(tab, upd);
        return tbCopy(tab);
      },
      async reload(tabId, opts) {
        state.reloads.push({ tabId, opts: tbCopy(opts) });
        if (h.onTabReload) return await h.onTabReload(tabId, opts);
      },
      async sendMessage(tabId, msg) {
        state.tabMessages.push({ tabId, msg: tbCopy(msg) });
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
        if (Array.isArray(details.files)) {
          return [{ frameId: 0, documentId: 'doc-' + details.target.tabId }];
        }
        const args = details.args?.[0];
        if (details.func?.name === 'pageInvocationState') {
          return [{ frameId: 0, documentId: 'doc-' + details.target.tabId, result: { state: 'absent' } }];
        }
        return [{ frameId: 0, documentId: 'doc-' + details.target.tabId, result: { status: args?.mode === 'send' ? 'sent' : 'ready', identity: 'id-' + details.target.tabId } }];
      },
    },
    runtime: {
      id: 'ext-tb-test',
      getManifest: () => ({ version: '6.8.6', optional_host_permissions: ['http://127.0.0.1/*', 'https://gemini.google.com/*', 'https://claude.ai/*'] }),
      getPlatformInfo: async () => ({ os: 'win' }),
      getURL: p => 'chrome-extension://ext-tb-test/' + p,
      reload() {},
      onMessage: { addListener: fn => listeners.onMessage.push(fn) },
      onStartup: { addListener: fn => listeners.onStartup.push(fn) },
      onInstalled: { addListener: fn => listeners.onInstalled.push(fn) },
      async sendMessage() {},
    },
    commands: { onCommand: { addListener: fn => listeners.onCommand.push(fn) } },
  };

  globalThis.chrome = h.chrome;
  await import(`${tbBgUrl}?tb-test=${++tbBgSeq}`);
  await tbDelay(20);

  h.message = (message, sender = h.extSender()) => new Promise(resolve => {
    listeners.onMessage[0](message, sender, resolve);
  });
  h.removeTab = tabId => {
    state.tabs = state.tabs.filter(tab => tab.id !== tabId);
    for (const fn of listeners.onRemoved) fn(tabId);
  };
  return h;
}

test('storage accounting avoids history clones on normal summaries and rewrites only dirty telemetry', async () => {
  const h = await createBgHarness();
  const reads = [];
  const area = h.chrome.storage.local;
  const get = area.get;
  area.get = keys => { reads.push(keys); return get(keys); };
  area.getBytesInUse = async key => key === null ? 42000 : 24;
  const query = () => h.message({ type: 'GET_TELEMETRY_SUMMARY' });
  const first = await query();
  assert.equal(first.summary.storageBytesTotal, 42000);
  const writes = h.state.telemetryWrites.length;
  assert.ok(writes >= 1);
  for (let i = 0; i < 5; i++) assert.equal((await query()).ok, true);
  assert.equal(h.state.telemetryWrites.length, writes);
  assert.ok(!reads.some(keys => Array.isArray(keys) && keys.includes('deliveryDiagnostics')));
});

test('partial byte measurements request missing keys only; quota path still trims oldest histories', async () => {
  for (const over of [false, true]) {
    const h = await createBgHarness();
    h.state.local.logs = [1, 2, 3, 4];
    h.state.local.deliveryDiagnostics = [5, 6, 7, 8];
    const area = h.chrome.storage.local;
    const get = area.get;
    const reads = [];
    area.get = keys => { if (Array.isArray(keys)) reads.push(keys); return get(keys); };
    area.getBytesInUse = async key => {
      if (key === 'perfTimeline') throw new Error('unavailable');
      return key === null ? (over ? STORAGE_SHED_TOTAL_BYTES + 100 : 10000) : 8;
    };
    const result = await h.message({ type: 'GET_TELEMETRY_SUMMARY' });
    assert.equal(result.summary.shedCount, over ? 1 : 0);
    assert.ok(reads.some(keys => keys.length === 1 && keys[0] === 'perfTimeline'));
    assert.equal(reads.some(keys => keys.includes('deliveryDiagnostics')), over);
    assert.deepEqual(h.state.local.logs, over ? [2, 3, 4] : [1, 2, 3, 4]);
    assert.deepEqual(h.state.local.deliveryDiagnostics, over ? [6, 7, 8] : [5, 6, 7, 8]);
  }
});

test('alarm uses metrics only and accepts only recent hints from a healthy paired bridge', async () => {
  for (const age of [0, 500_000]) {
    const h = await createBgHarness();
    await h.message({ type: 'START', tabId: 1, targetUrl: 'https://chatgpt.com/c/alpha',
      config: { prompt: 'Synthetic', intervalMinutes: 10, keepAwake: false } });
    const checkedAt = Date.now() - age;
    await h.chrome.storage.local.set({ acBridgeHealth: { state: 'ok', checkedAt, memoryConstrained: true } });
    for (const alarm of h.listeners.onAlarm) alarm({ name: 'ac-telemetry-keepwarm' });
    const findPing = () => h.state.tabMessages.find(x => x.msg?.type === 'AC_PERF_PING');
    await tbUntil(findPing, 'metrics ping');
    const { msg } = findPing();
    assert.equal(msg.metricsOnly, true);
    assert.equal(msg.hostPressureUntil, age ? undefined : checkedAt + 420_000);
    await tbDelay(20);
  }
});

test('background.js contains no bare telemetryDirty = true outside markTelemetryDirty()', () => {
  const bg = read('background.js');
  const matches = bg.match(/.*telemetryDirty\s*=\s*true.*/g) || [];
  assert.equal(matches.length, 1, `Expected only markTelemetryDirty(), found: ${matches.join(' | ')}`);
  assert.ok(matches[0].includes('function markTelemetryDirty()'));
});

test('maxDomNodesReload preserves streak when domNodes is null and reloads with non-metricsOnly preflight', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('offline'); };
  try {
    const samples = [
      { heapUsedMb: 200, heapLimitMb: 4096, domNodes: 80_000, visibilityState: 'hidden', composerHasDraft: null, assistantBusy: null, modalOpen: null },
      { heapUsedMb: 200, heapLimitMb: 4096, domNodes: null, visibilityState: 'hidden', composerHasDraft: null, assistantBusy: null, modalOpen: null },
      { heapUsedMb: 200, heapLimitMb: 4096, domNodes: 85_000, visibilityState: 'hidden', composerHasDraft: null, assistantBusy: null, modalOpen: null },
    ];
    let pingIdx = 0;
    const h = await createBgHarness({
      tabs: [
        { id: 1, url: 'https://chatgpt.com/c/alpha', title: 'Alpha', active: false, discarded: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true },
        { id: 2, url: 'https://gemini.google.com/app/beta', title: 'Beta', active: true, windowId: 10, autoDiscardable: true },
      ],
      onTabMessage: (_tabId, msg) => {
        if (msg?.type === 'AC_KEEP_WARM') return { ok: true, keepWarm: true };
        if (msg?.type === 'AC_PERF_PING') {
          if (msg.metricsOnly === true) {
            const s = samples[Math.min(pingIdx++, samples.length - 1)];
            return { ok: true, sample: { ...s, longTasks: 0, maxLongTaskMs: 0, scanCount: 1, scanMsMax: 5, scanMsP95: 5 } };
          }
          return { ok: true, sample: { heapUsedMb: 200, heapLimitMb: 4096, domNodes: 85_000, visibilityState: 'hidden', composerHasDraft: false, assistantBusy: false, modalOpen: false, longTasks: 0, maxLongTaskMs: 0, scanCount: 1, scanMsMax: 5, scanMsP95: 5 } };
        }
        return null;
      },
    });
    assert.equal((await h.message({ type: 'SET_MEMORY_POLICY', policy: { maxTabHeapReloadMb: 0, maxDomNodesWarn: 15_000, maxDomNodesReload: 50_000, idleReloadCooldownMin: 5 } })).ok, true);
    assert.equal((await h.message({ type: 'START', tabId: 1, targetUrl: 'https://chatgpt.com/c/alpha', config: { prompt: 'DOM reload test', intervalMinutes: 30, keepAwake: false } })).ok, true);
    // Push nextAt safely beyond IDLE_RELOAD_MIN_NEXT_AT_MS.
    const tEntry = Object.values(h.state.session.tasks)[0];
    tEntry.nextAt = Date.now() + 30 * 60_000;
    const fireTick = async () => {
      h.state.local.acTelemetryState = { ...(h.state.local.acTelemetryState || {}), lastPerfPullAt: 0 };
      // Advance internal throttle by using a fresh alarm after waiting or directly invoking with reset.
      for (const alarm of h.listeners.onAlarm) alarm({ name: 'ac-telemetry-keepwarm' });
      await tbDelay(40);
    };
    const origNow = Date.now;
    let fakeNow = origNow();
    Date.now = () => fakeNow;
    try {
      tEntry.nextAt = fakeNow + 30 * 60_000;
      await fireTick();
      assert.equal(h.state.reloads.length, 0);
      fakeNow += 125_000;
      await fireTick(); // domNodes === null -> streak preserved at 1, no reload
      assert.equal(h.state.reloads.length, 0);
      fakeNow += 125_000;
      await fireTick(); // domNodes === 85_000 -> streak hits 2, triggers fresh preflight + reload
      await tbUntil(() => h.state.reloads.length === 1, 'DOM threshold idle reload');
    } finally {
      Date.now = origNow;
    }
    const pings = h.state.tabMessages.filter(m => m.msg?.type === 'AC_PERF_PING');
    assert.equal(pings.at(-1).msg.metricsOnly, undefined, 'preflight ping must be non-metricsOnly');
    assert.deepEqual(h.state.reloads[0], { tabId: 1, opts: { bypassCache: false } });
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('local stagger defers second idle reload within 6s even when unpaired', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('offline'); };
  const origNow = Date.now;
  let fakeNow = origNow();
  Date.now = () => fakeNow;
  try {
    const h = await createBgHarness({
      tabs: [
        { id: 1, url: 'https://chatgpt.com/c/alpha', title: 'Alpha', active: false, discarded: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true },
        { id: 2, url: 'https://gemini.google.com/app/beta', title: 'Beta', active: false, discarded: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true },
      ],
      onTabMessage: (_tabId, msg) => {
        if (msg?.type === 'AC_KEEP_WARM') return { ok: true, keepWarm: true };
        if (msg?.type === 'AC_PERF_PING') {
          return { ok: true, sample: { heapUsedMb: 200, heapLimitMb: 4096, domNodes: 85_000, visibilityState: 'hidden', composerHasDraft: false, assistantBusy: false, modalOpen: false, longTasks: 0, maxLongTaskMs: 0, scanCount: 1, scanMsMax: 5, scanMsP95: 5 } };
        }
        return null;
      },
    });
    assert.equal((await h.message({ type: 'SET_MEMORY_POLICY', policy: { maxTabHeapReloadMb: 0, maxDomNodesWarn: 15_000, maxDomNodesReload: 50_000, idleReloadCooldownMin: 5 } })).ok, true);
    assert.equal((await h.message({ type: 'START', tabId: 1, targetUrl: 'https://chatgpt.com/c/alpha', config: { prompt: 'First', intervalMinutes: 30, keepAwake: false } })).ok, true);
    assert.equal((await h.message({ type: 'START', parallel: true, tabId: 2, targetUrl: 'https://gemini.google.com/app/beta', config: { prompt: 'Second', intervalMinutes: 30, keepAwake: false } })).ok, true);
    for (const task of Object.values(h.state.session.tasks)) task.nextAt = fakeNow + 30 * 60_000;
    for (const alarm of h.listeners.onAlarm) alarm({ name: 'ac-telemetry-keepwarm' });
    await tbDelay(40);
    assert.equal(h.state.reloads.length, 0);
    fakeNow += 125_000;
    for (const alarm of h.listeners.onAlarm) alarm({ name: 'ac-telemetry-keepwarm' });
    await tbUntil(() => h.state.reloads.length === 1, 'first tab reloads');
    await tbDelay(40);
    assert.equal(h.state.reloads.length, 1, 'second tab must be deferred by LOCAL_RECOVERY_STAGGER_MS');
    const summary = await h.message({ type: 'GET_TELEMETRY_SUMMARY' });
    assert.equal(summary.ok, true);
    assert.equal(h.state.local.telemetryMeta.tabLifecycle.memReloadSkipped, 1);
  } finally {
    Date.now = origNow;
    globalThis.fetch = origFetch;
  }
});

test('maxDomNodesReload === 0 clears streak and never reloads on DOM count alone', async () => {
  const origNow = Date.now;
  let fakeNow = origNow();
  Date.now = () => fakeNow;
  try {
    const h = await createBgHarness({
      tabs: [{ id: 1, url: 'https://chatgpt.com/c/alpha', title: 'Alpha', active: false, discarded: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true }],
      onTabMessage: (_tabId, msg) => {
        if (msg?.type === 'AC_KEEP_WARM') return { ok: true, keepWarm: true };
        if (msg?.type === 'AC_PERF_PING') {
          return { ok: true, sample: { heapUsedMb: 200, heapLimitMb: 4096, domNodes: 300_000, visibilityState: 'hidden', composerHasDraft: false, assistantBusy: false, modalOpen: false, longTasks: 0, maxLongTaskMs: 0, scanCount: 1, scanMsMax: 5, scanMsP95: 5 } };
        }
        return null;
      },
    });
    assert.equal((await h.message({ type: 'SET_MEMORY_POLICY', policy: { maxTabHeapReloadMb: 0, maxDomNodesReload: 0, idleReloadCooldownMin: 5 } })).ok, true);
    assert.equal((await h.message({ type: 'START', tabId: 1, targetUrl: 'https://chatgpt.com/c/alpha', config: { prompt: 'No DOM reload', intervalMinutes: 30, keepAwake: false } })).ok, true);
    Object.values(h.state.session.tasks)[0].nextAt = fakeNow + 30 * 60_000;
    for (let i = 0; i < 3; i++) {
      fakeNow += 125_000;
      for (const alarm of h.listeners.onAlarm) alarm({ name: 'ac-telemetry-keepwarm' });
      await tbDelay(30);
    }
    assert.equal(h.state.reloads.length, 0);
  } finally {
    Date.now = origNow;
  }
});

test('clearTelemetryData barrier prevents Flush 2 from racing ahead of remove() without deadlocking', async () => {
  const flush1Entered = tbDeferred();
  const releaseFlush1 = tbDeferred();
  const removeEntered = tbDeferred();
  const releaseRemove = tbDeferred();
  const events = [];
  let flush1Held = false;
  let removeHeld = false;
  const h = await createBgHarness({
    onTabMessage: (_tabId, msg) => (msg?.type === 'AC_KEEP_WARM' ? { ok: true, keepWarm: true } : null),
    beforeStorageSet: async (name, value) => {
      if (name === 'local' && Object.hasOwn(value, 'telemetryMeta')) {
        if (!flush1Held && h.state.telemetryWrites.length >= 2) {
          flush1Held = true;
          events.push('flush1-start');
          flush1Entered.resolve();
          await releaseFlush1.promise;
          events.push('flush1-end');
        } else if (removeHeld) {
          events.push('flush2-set');
        }
      }
    },
    beforeStorageRemove: async (name, key) => {
      if (name === 'local' && Array.isArray(key) && key.includes('telemetryMeta') && !removeHeld) {
        removeHeld = true;
        events.push('remove-start');
        removeEntered.resolve();
        await releaseRemove.promise;
        events.push('remove-end');
      }
    },
  });
  await h.message({ type: 'START', tabId: 1, targetUrl: 'https://chatgpt.com/c/alpha', config: { prompt: 'Barrier 1', intervalMinutes: 10, keepAwake: false } });
  await tbDelay(20);
  await h.message({ type: 'GET_TELEMETRY_SUMMARY' }); // baseline write #1
  h.removeTab(1); // dirty so flush1 runs
  await tbDelay(10);
  const f1 = h.message({ type: 'GET_TELEMETRY_SUMMARY' });
  await flush1Entered.promise;
  const clearP = h.message({ type: 'CLEAR_LOGS' });
  await tbDelay(20);
  // Queue epoch-2 dirty + Flush 2 while remove() is still pending behind Flush 1.
  await h.message({ type: 'START', parallel: true, tabId: 2, targetUrl: 'https://gemini.google.com/app/beta', config: { prompt: 'Barrier 2', intervalMinutes: 10, keepAwake: false } });
  h.removeTab(2);
  await tbDelay(10);
  releaseFlush1.resolve();
  await removeEntered.promise;
  const f2 = h.message({ type: 'GET_TELEMETRY_SUMMARY' });
  await tbDelay(30);
  assert.equal(events.includes('flush2-set'), false, 'Flush 2 must wait for clearBarrier remove() to finish');
  releaseRemove.resolve();
  await Promise.all([f1, clearP, f2]);
  await tbUntil(() => events.includes('flush2-set'), 'Flush 2 persisted after remove()');
  assert.ok(events.indexOf('remove-end') < events.indexOf('flush2-set'));
});

test('SAFE_RELOAD_TAB fails closed on unsafe states and TOCTOU, permits active tab, and records memory-safe-reload', async () => {
  const origFetch = globalThis.fetch;
  const leaseCalls = [];
  globalThis.fetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    leaseCalls.push(body);
    if (body.action === 'acquire') {
      return { ok: true, status: 200, async json() { return { ok: true, granted: true, leaseId: 'lease-safe-1' }; } };
    }
    return { ok: true, status: 200, async json() { return { ok: true, released: true }; } };
  };
  try {
    let preflight = { heapUsedMb: 512, heapLimitMb: 4096, domNodes: 90_000, composerHasDraft: false, assistantBusy: false, modalOpen: false };
    let onPreflight = null;
    const h = await createBgHarness({
      grantedOrigins: ['http://127.0.0.1:39140/*', 'https://gemini.google.com/*', 'https://claude.ai/*'],
      tabs: [{ id: 1, url: 'https://chatgpt.com/c/alpha', title: 'Alpha', active: true, discarded: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true }],
      onTabMessage: (_tabId, msg) => {
        if (msg?.type === 'AC_KEEP_WARM') return { ok: true, keepWarm: true };
        if (msg?.type === 'AC_PERF_PING') {
          onPreflight?.();
          return preflight ? { ok: true, sample: { ...preflight, visibilityState: 'visible', longTasks: 0, maxLongTaskMs: 0, scanCount: 1, scanMsMax: 5, scanMsP95: 5 } } : { ok: false };
        }
        return null;
      },
    });
    h.chrome.runtime.getManifest = () => ({ version: '6.8.6', optional_host_permissions: ['http://127.0.0.1:39140/*', 'https://gemini.google.com/*', 'https://claude.ai/*'] });
    await h.chrome.storage.local.set({ acExtToken: 'tok-test' });
    await h.message({ type: 'START', tabId: 1, targetUrl: 'https://chatgpt.com/c/alpha', config: { prompt: 'Safe reload', intervalMinutes: 30, keepAwake: false } });
    const [taskId] = Object.keys(h.state.session.tasks);

    // Non-extension sender rejected.
    const blockedSender = await h.message({ type: 'SAFE_RELOAD_TAB', tabId: 1, taskId }, { id: 'ext-tb-test', tab: { id: 1 }, url: 'https://chatgpt.com/c/alpha' });
    assert.equal(blockedSender.ok, false);
    assert.ok(blockedSender.error);

    assert.equal((await h.message({ type: 'SAFE_RELOAD_TAB', tabId: 999 })).code, 'task_not_found');
    assert.equal((await h.message({ type: 'SAFE_RELOAD_TAB', tabId: 1, taskId: 'wrong-task' })).code, 'task_not_found');

    h.state.session.tasks[taskId].phase = 'sending';
    assert.equal((await h.message({ type: 'SAFE_RELOAD_TAB', tabId: 1, taskId })).code, 'in_flight');
    h.state.session.tasks[taskId].phase = 'idle';

    h.state.tabs[0].audible = true;
    assert.equal((await h.message({ type: 'SAFE_RELOAD_TAB', tabId: 1, taskId })).code, 'tab_unavailable');
    h.state.tabs[0].audible = false;

    h.state.tabs[0].discarded = true;
    assert.equal((await h.message({ type: 'SAFE_RELOAD_TAB', tabId: 1, taskId })).code, 'tab_unavailable');
    h.state.tabs[0].discarded = false;

    h.state.tabs[0].status = 'loading';
    assert.equal((await h.message({ type: 'SAFE_RELOAD_TAB', tabId: 1, taskId })).code, 'tab_unavailable');
    h.state.tabs[0].status = 'complete';

    h.state.tabs[0].url = 'https://chatgpt.com/c/other';
    assert.equal((await h.message({ type: 'SAFE_RELOAD_TAB', tabId: 1, taskId })).code, 'tab_unavailable');
    h.state.tabs[0].url = 'https://chatgpt.com/c/alpha';

    preflight = null;
    assert.equal((await h.message({ type: 'SAFE_RELOAD_TAB', tabId: 1, taskId })).code, 'preflight_failed');
    preflight = { heapUsedMb: 512, heapLimitMb: 4096, domNodes: 90_000, composerHasDraft: true, assistantBusy: false, modalOpen: false };
    assert.equal((await h.message({ type: 'SAFE_RELOAD_TAB', tabId: 1, taskId })).code, 'draft_present');
    preflight = { heapUsedMb: 512, heapLimitMb: 4096, domNodes: 90_000, composerHasDraft: false, assistantBusy: true, modalOpen: false };
    assert.equal((await h.message({ type: 'SAFE_RELOAD_TAB', tabId: 1, taskId })).code, 'assistant_busy');
    preflight = { heapUsedMb: 512, heapLimitMb: 4096, domNodes: 90_000, composerHasDraft: false, assistantBusy: false, modalOpen: true };
    assert.equal((await h.message({ type: 'SAFE_RELOAD_TAB', tabId: 1, taskId })).code, 'modal_open');

    // TOCTOU: tab becomes audible during preflight -> rejected inside transact().
    preflight = { heapUsedMb: 512, heapLimitMb: 4096, domNodes: 90_000, composerHasDraft: false, assistantBusy: false, modalOpen: false };
    onPreflight = () => { h.state.tabs[0].audible = true; };
    assert.equal((await h.message({ type: 'SAFE_RELOAD_TAB', tabId: 1, taskId })).code, 'tab_unavailable');
    assert.equal(h.state.reloads.length, 0);
    onPreflight = null;
    h.state.tabs[0].audible = false;

    // Success on user-active tab.
    const ok = await h.message({ type: 'SAFE_RELOAD_TAB', tabId: 1, taskId });
    assert.deepEqual(ok, { ok: true });
    assert.deepEqual(h.state.reloads, [{ tabId: 1, opts: { bypassCache: false } }]);
    await tbUntil(() => leaseCalls.some(c => c.action === 'release' && c.leaseId === 'lease-safe-1'), 'lease released');
    assert.ok(leaseCalls.some(c => c.action === 'acquire' && c.kind === 'recovery'));
    await tbUntil(
      () => Array.isArray(h.state.local.memoryEvents)
        && h.state.local.memoryEvents.some(t => t[1] === MEMORY_EVENT_KIND_MAP['memory-safe-reload'] && t[7] === MEMORY_ACTION_CODE_MAP.reload),
      'memory-safe-reload event flushed',
    );
    assert.ok(h.state.local.logs.some(e => e.event === 'memory-safe-reload' && e.diagnostic?.code === 'memory-safe-reload'));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('resource-lease defers under pressure, fails open when offline/ungranted, and backs off on error', async () => {
  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  let mode = 'defer';
  globalThis.fetch = async (_url, opts) => {
    fetchCalls += 1;
    const body = JSON.parse(opts.body);
    if (mode === 'offline') throw new Error('ECONNREFUSED');
    if (mode === '404') return { ok: false, status: 404, async json() { return {}; } };
    if (mode === 'defer') return { ok: true, status: 200, async json() { return { ok: true, granted: false, reason: 'host_memory_constrained', retryAfterMs: 30_000 }; } };
    return { ok: true, status: 200, async json() { return body.action === 'acquire' ? { ok: true, granted: true, leaseId: 'lease-crit-1' } : { ok: true, released: true }; } };
  };
  try {
    // Missing host permission -> zero loopback fetch calls, fail-open reload proceeds.
    const hNoPerm = await createBgHarness({
      grantedOrigins: ['https://gemini.google.com/*', 'https://claude.ai/*'],
      tabs: [{ id: 1, url: 'https://chatgpt.com/c/alpha', title: 'Alpha', active: true, discarded: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true }],
      onTabMessage: (_tabId, msg) => msg?.type === 'AC_PERF_PING'
        ? { ok: true, sample: { heapUsedMb: 300, heapLimitMb: 4096, domNodes: 20_000, composerHasDraft: false, assistantBusy: false, modalOpen: false, longTasks: 0, maxLongTaskMs: 0, scanCount: 1, scanMsMax: 5, scanMsP95: 5 } }
        : { ok: true, keepWarm: true },
    });
    hNoPerm.chrome.runtime.getManifest = () => ({ version: '6.8.6', optional_host_permissions: ['http://127.0.0.1:39140/*', 'https://gemini.google.com/*', 'https://claude.ai/*'] });
    await hNoPerm.chrome.storage.local.set({ acExtToken: 'tok-no-perm' });
    await hNoPerm.message({ type: 'START', tabId: 1, targetUrl: 'https://chatgpt.com/c/alpha', config: { prompt: 'No perm', intervalMinutes: 30, keepAwake: false } });
    assert.deepEqual(await hNoPerm.message({ type: 'SAFE_RELOAD_TAB', tabId: 1 }), { ok: true });
    assert.equal(fetchCalls, 0);

    // Granted origin: deferred -> stagger_deferred; offline -> fail-open + 15s negative cache.
    const h = await createBgHarness({
      grantedOrigins: ['http://127.0.0.1:39140/*', 'https://gemini.google.com/*', 'https://claude.ai/*'],
      tabs: [{ id: 1, url: 'https://chatgpt.com/c/alpha', title: 'Alpha', active: true, discarded: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true }],
      onTabMessage: (_tabId, msg) => msg?.type === 'AC_PERF_PING'
        ? { ok: true, sample: { heapUsedMb: 300, heapLimitMb: 4096, domNodes: 20_000, composerHasDraft: false, assistantBusy: false, modalOpen: false, longTasks: 0, maxLongTaskMs: 0, scanCount: 1, scanMsMax: 5, scanMsP95: 5 } }
        : { ok: true, keepWarm: true },
    });
    h.chrome.runtime.getManifest = () => ({ version: '6.8.6', optional_host_permissions: ['http://127.0.0.1:39140/*', 'https://gemini.google.com/*', 'https://claude.ai/*'] });
    await h.chrome.storage.local.set({ acExtToken: 'tok-granted' });
    await h.message({ type: 'START', tabId: 1, targetUrl: 'https://chatgpt.com/c/alpha', config: { prompt: 'Defer', intervalMinutes: 30, keepAwake: false } });

    mode = 'defer';
    const deferred = await h.message({ type: 'SAFE_RELOAD_TAB', tabId: 1 });
    assert.deepEqual(deferred, { ok: false, code: 'stagger_deferred', retryAfterMs: 30_000 });
    assert.equal(h.state.reloads.length, 0);

    mode = 'offline';
    const beforeOffline = fetchCalls;
    assert.deepEqual(await h.message({ type: 'SAFE_RELOAD_TAB', tabId: 1 }), { ok: true });
    assert.equal(fetchCalls, beforeOffline + 1);
    assert.deepEqual(await h.message({ type: 'SAFE_RELOAD_TAB', tabId: 1 }), { ok: true });
    assert.equal(fetchCalls, beforeOffline + 1, '15s negative cache avoids repeated offline probes');

    // Token change invalidates negative cache.
    mode = '404';
    await h.chrome.storage.local.set({ acExtToken: 'tok-rotated' });
    assert.deepEqual(await h.message({ type: 'SAFE_RELOAD_TAB', tabId: 1 }), { ok: true });
    assert.equal(fetchCalls, beforeOffline + 2);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('releaseBridgeResourceLease uses acquired origin even after cache cleared and negative cache armed', async () => {
  const origFetch = globalThis.fetch;
  const calls = [];
  let failAcquire = false;
  globalThis.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push({ url, body });
    if (body.action === 'acquire') {
      if (failAcquire) return { ok: false, status: 404, async json() { return {}; } };
      return { ok: true, status: 200, async json() { return { ok: true, granted: true, leaseId: 'lease-orig-1' }; } };
    }
    return { ok: true, status: 200, async json() { return { ok: true, released: true }; } };
  };
  try {
    const reloadEntered = tbDeferred();
    const releaseReload = tbDeferred();
    const h = await createBgHarness({
      grantedOrigins: ['http://127.0.0.1:39140/*', 'https://gemini.google.com/*', 'https://claude.ai/*'],
      tabs: [{ id: 1, url: 'https://chatgpt.com/c/alpha', title: 'Alpha', active: true, discarded: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true }],
      onTabMessage: (_tabId, msg) => msg?.type === 'AC_PERF_PING'
        ? { ok: true, sample: { heapUsedMb: 300, heapLimitMb: 4096, domNodes: 20_000, composerHasDraft: false, assistantBusy: false, modalOpen: false, longTasks: 0, maxLongTaskMs: 0, scanCount: 1, scanMsMax: 5, scanMsP95: 5 } }
        : { ok: true, keepWarm: true },
      onTabReload: async () => {
        if (!failAcquire) {
          reloadEntered.resolve();
          await releaseReload.promise;
        }
      },
    });
    h.chrome.runtime.getManifest = () => ({ version: '6.8.6', optional_host_permissions: ['http://127.0.0.1:39140/*', 'https://gemini.google.com/*', 'https://claude.ai/*'] });
    await h.chrome.storage.local.set({ acExtToken: 'tok-release-origin' });
    await h.message({ type: 'START', tabId: 1, targetUrl: 'https://chatgpt.com/c/alpha', config: { prompt: 'Release origin', intervalMinutes: 30, keepAwake: false } });

    const firstReload = h.message({ type: 'SAFE_RELOAD_TAB', tabId: 1 });
    await reloadEntered.promise;
    // Trigger a 404 acquire that clears cachedLeaseBridgeOrigin and arms cachedLeaseBridgeFailUntil.
    failAcquire = true;
    assert.deepEqual(await h.message({ type: 'SAFE_RELOAD_TAB', tabId: 1 }), { ok: true });
    releaseReload.resolve();
    assert.deepEqual(await firstReload, { ok: true });
    await tbUntil(
      () => calls.some(c => c.url === 'http://127.0.0.1:39140/ext/resource-lease' && c.body.action === 'release' && c.body.leaseId === 'lease-orig-1'),
      'original lease released despite cleared cache and negative backoff',
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('critical AbortError and HTTP 400 do not poison lease cache; multi-port critical skips discovery', async () => {
  const origFetch = globalThis.fetch;
  const calls = [];
  let mode = 'http400';
  globalThis.fetch = async (url, opts) => {
    const body = opts?.body ? JSON.parse(opts.body) : null;
    calls.push({ url, body });
    if (mode === 'http400') return { ok: false, status: 400, async json() { return { ok: false, error: 'bad_request' }; } };
    if (mode === 'abort') throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    if (mode === 'defer') return { ok: true, status: 200, async json() { return { ok: true, granted: false, reason: 'host_memory_constrained', retryAfterMs: 30_000 }; } };
    return { ok: true, status: 200, async json() { return { ok: true, granted: true, leaseId: 'lease-ok' }; } };
  };
  try {
    const h = await createBgHarness({
      grantedOrigins: ['http://127.0.0.1:39140/*', 'https://gemini.google.com/*', 'https://claude.ai/*'],
      tabs: [{ id: 1, url: 'https://chatgpt.com/c/alpha', title: 'Alpha', active: true, discarded: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true }],
      onTabMessage: (_tabId, msg) => msg?.type === 'AC_PERF_PING'
        ? { ok: true, sample: { heapUsedMb: 300, heapLimitMb: 4096, domNodes: 20_000, composerHasDraft: false, assistantBusy: false, modalOpen: false, longTasks: 0, maxLongTaskMs: 0, scanCount: 1, scanMsMax: 5, scanMsP95: 5 } }
        : { ok: true, keepWarm: true },
    });
    h.chrome.runtime.getManifest = () => ({ version: '6.8.6', optional_host_permissions: ['http://127.0.0.1:39140/*', 'https://gemini.google.com/*', 'https://claude.ai/*'] });
    await h.chrome.storage.local.set({
      acExtToken: 'tok-cache-guard',
      acBridgeHealth: { state: 'ok', checkedAt: Date.now(), memoryConstrained: true, pressureLevel: 'constrained' },
    });
    await h.message({ type: 'START', tabId: 1, targetUrl: 'https://chatgpt.com/c/alpha', config: { prompt: 'Cache guard', intervalMinutes: 30, keepAwake: false } });

    // HTTP 400 fails open without poisoning cache.
    mode = 'http400';
    assert.deepEqual(await h.message({ type: 'SAFE_RELOAD_TAB', tabId: 1 }), { ok: true });
    mode = 'defer';
    assert.deepEqual(await h.message({ type: 'SAFE_RELOAD_TAB', tabId: 1 }), { ok: false, code: 'stagger_deferred', retryAfterMs: 30_000 });

    // Critical AbortError on discarded active send fails open without poisoning cache.
    mode = 'abort';
    h.state.tabs[0].discarded = true;
    await h.message({ type: 'SEND_NOW' });
    await tbUntil(() => calls.some(c => c.body?.kind === 'critical'), 'critical lease attempted');
    await tbDelay(20);
    h.state.tabs[0].discarded = false;
    mode = 'defer';
    assert.deepEqual(await h.message({ type: 'SAFE_RELOAD_TAB', tabId: 1 }), { ok: false, code: 'stagger_deferred', retryAfterMs: 30_000 });

    // Multi-port manifest with empty cached origin skips discovery for critical probes.
    const beforeMulti = calls.length;
    const hMulti = await createBgHarness({
      grantedOrigins: ['http://127.0.0.1/*', 'https://gemini.google.com/*', 'https://claude.ai/*'],
      tabs: [{ id: 1, url: 'https://chatgpt.com/c/alpha', title: 'Alpha', active: true, discarded: true, audible: false, status: 'complete', windowId: 10, autoDiscardable: true }],
    });
    hMulti.chrome.runtime.getManifest = () => ({ version: '6.8.6', optional_host_permissions: ['http://127.0.0.1/*', 'https://gemini.google.com/*', 'https://claude.ai/*'] });
    await hMulti.chrome.storage.local.set({
      acExtToken: 'tok-multi',
      acBridgeHealth: { state: 'ok', checkedAt: Date.now(), memoryConstrained: true, pressureLevel: 'constrained' },
    });
    await hMulti.message({ type: 'START', tabId: 1, targetUrl: 'https://chatgpt.com/c/alpha', config: { prompt: 'Multi port', intervalMinutes: 30, keepAwake: false } });
    await hMulti.message({ type: 'SEND_NOW' });
    await tbDelay(30);
    assert.equal(calls.length, beforeMulti, 'multi-port critical probe must skip discovery when origin uncached');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('recoverAdmission handles sync throw on reload cleanly and reports deferral message when lease denied', async () => {
  const origFetch = globalThis.fetch;
  const unhandled = [];
  const onUnhandled = err => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  try {
    // Case A: synchronous throw from chrome.tabs.reload cleans up wake tracking and releases lease without hanging.
    const callsA = [];
    globalThis.fetch = async (url, opts) => {
      const body = JSON.parse(opts.body);
      callsA.push({ url, body });
      if (body.action === 'acquire') {
        return { ok: true, status: 200, async json() { return { ok: true, granted: true, leaseId: 'lease-rec-sync' }; } };
      }
      return { ok: true, status: 200, async json() { return { ok: true, released: true }; } };
    };
    const hA = await createBgHarness({
      grantedOrigins: ['http://127.0.0.1:39140/*', 'https://gemini.google.com/*', 'https://claude.ai/*'],
      tabs: [{ id: 1, url: 'https://chatgpt.com/c/alpha', title: 'Alpha', active: false, discarded: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true }],
    });
    hA.chrome.runtime.getManifest = () => ({ version: '6.8.6', optional_host_permissions: ['http://127.0.0.1:39140/*', 'https://gemini.google.com/*', 'https://claude.ai/*'] });
    hA.chrome.scripting.executeScript = async details => {
      if (Array.isArray(details.files)) return [{ frameId: 0, documentId: 'doc-1' }];
      if (details.args?.[0]?.mode === 'send') {
        hA.state.tabs[0].discarded = true;
        return new Promise(() => {});
      }
      return [{ frameId: 0, documentId: 'doc-1', result: { status: 'ready', identity: 'id-1' } }];
    };
    hA.chrome.tabs.reload = () => { throw new Error('sync reload boom'); };
    await hA.chrome.storage.local.set({ acExtToken: 'tok-rec-a' });
    await hA.message({ type: 'START', tabId: 1, targetUrl: 'https://chatgpt.com/c/alpha', config: { prompt: 'Sync throw', intervalMinutes: 30, keepAwake: false } });
    const resA = await hA.message({ type: 'SEND_NOW' });
    assert.equal(resA.ok, true);
    await tbUntil(() => callsA.some(c => c.body.action === 'release' && c.body.leaseId === 'lease-rec-sync'), 'recovery lease released after sync throw');
    await tbDelay(30);
    assert.deepEqual(unhandled, []);
    const taskA = Object.values(hA.state.session.tasks)[0];
    assert.equal(taskA.phase, 'idle');

    // Case B: deferred lease reports deferral message instead of claiming reload started.
    let reloadCallsB = 0;
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      async json() { return { ok: true, granted: false, reason: 'host_memory_constrained', retryAfterMs: 30_000 }; },
    });
    const hB = await createBgHarness({
      grantedOrigins: ['http://127.0.0.1:39140/*', 'https://gemini.google.com/*', 'https://claude.ai/*'],
      tabs: [{ id: 1, url: 'https://chatgpt.com/c/alpha', title: 'Alpha', active: false, discarded: false, audible: false, status: 'complete', windowId: 10, autoDiscardable: true }],
      onTabReload: async () => { reloadCallsB += 1; },
    });
    hB.chrome.runtime.getManifest = () => ({ version: '6.8.6', optional_host_permissions: ['http://127.0.0.1:39140/*', 'https://gemini.google.com/*', 'https://claude.ai/*'] });
    hB.chrome.scripting.executeScript = async details => {
      if (Array.isArray(details.files)) return [{ frameId: 0, documentId: 'doc-1' }];
      if (details.args?.[0]?.mode === 'send') {
        hB.state.tabs[0].discarded = true;
        return new Promise(() => {});
      }
      return [{ frameId: 0, documentId: 'doc-1', result: { status: 'ready', identity: 'id-1' } }];
    };
    await hB.chrome.storage.local.set({ acExtToken: 'tok-rec-b' });
    await hB.message({ type: 'START', tabId: 1, targetUrl: 'https://chatgpt.com/c/alpha', config: { prompt: 'Deferred wake', intervalMinutes: 30, keepAwake: false } });
    const resB = await hB.message({ type: 'SEND_NOW' });
    assert.equal(resB.ok, true);
    assert.equal(reloadCallsB, 0);
    const taskB = Object.values(hB.state.session.tasks)[0];
    assert.match(taskB.statusText, /暂缓/);
    assert.doesNotMatch(taskB.statusText, /正在自动唤醒刷新/);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    globalThis.fetch = origFetch;
  }
});

test('recordMemoryEvent uses markTelemetryDirty() so concurrent flush preserves dirty bit', async () => {
  const bgSource = read('background.js');
  const fnMatch = bgSource.match(/function recordMemoryEvent\([\s\S]*?\n\}/);
  assert.ok(fnMatch, 'Missing recordMemoryEvent in background.js');
  assert.ok(fnMatch[0].includes('markTelemetryDirty();'), 'recordMemoryEvent must call markTelemetryDirty()');
  assert.equal(/\btelemetryDirty\s*=\s*true\b/.test(fnMatch[0]), false, 'recordMemoryEvent must not use bare telemetryDirty = true');

  const firstFlushEntered = tbDeferred();
  const releaseFirstFlush = tbDeferred();
  let gateArmed = false;
  let gateTriggered = false;
  const h = await createBgHarness({
    onTabMessage: (_tabId, msg) => (msg?.type === 'AC_KEEP_WARM' ? { ok: true, keepWarm: true } : null),
    beforeStorageSet: async (name, value) => {
      if (gateArmed && !gateTriggered && name === 'local' && Object.hasOwn(value, 'telemetryMeta')) {
        gateTriggered = true;
        firstFlushEntered.resolve();
        await releaseFirstFlush.promise;
      }
    },
  });

  const start = await h.message({
    type: 'START',
    tabId: 1,
    targetUrl: 'https://chatgpt.com/c/alpha',
    config: { prompt: 'Test dirty seq', intervalMinutes: 10, keepAwake: false },
  });
  assert.equal(start.ok, true);
  await tbUntil(
    () => h.state.tabMessages.some(m => m.tabId === 1 && m.msg?.type === 'AC_KEEP_WARM' && m.msg?.active === true),
    'keepWarm acquire message',
  );
  await tbDelay(20);

  const writesBefore = h.state.telemetryWrites.length;
  gateArmed = true;
  const summaryPromise = h.message({ type: 'GET_TELEMETRY_SUMMARY' });
  await firstFlushEntered.promise;

  // Trigger recordMemoryEvent('keepwarm-released', 1, 'release') while Flush 1 is mid-write.
  h.removeTab(1);
  await tbDelay(20);
  releaseFirstFlush.resolve();
  await summaryPromise;

  await tbUntil(() => h.state.telemetryWrites.length >= writesBefore + 2, 'follow-up flush persisted');
  const firstWrite = h.state.telemetryWrites[writesBefore];
  const followUpWrite = h.state.telemetryWrites[h.state.telemetryWrites.length - 1];
  assert.equal(firstWrite.telemetryMeta.tabLifecycle.keepWarmReleased, 0);
  assert.equal(followUpWrite.telemetryMeta.tabLifecycle.keepWarmReleased, 1);
  assert.ok(
    followUpWrite.memoryEvents.some(t => t[1] === MEMORY_EVENT_KIND_MAP['keepwarm-released'] && t[7] === MEMORY_ACTION_CODE_MAP.release),
    'Expected keepwarm-released tuple with actionCode 5',
  );
});

test('onRemoved increments keepWarmReleased with release actionCode 5, flushes last active tab, and bounds retry on write failure', async () => {
  const flushEntered = tbDeferred();
  const releaseFlush = tbDeferred();
  let gateArmed = false;
  let gateTriggered = false;
  const h = await createBgHarness({
    onTabMessage: (_tabId, msg) => (msg?.type === 'AC_KEEP_WARM' ? { ok: true, keepWarm: true } : null),
    beforeStorageSet: async (name, value) => {
      if (gateArmed && !gateTriggered && name === 'local' && Object.hasOwn(value, 'telemetryMeta')) {
        gateTriggered = true;
        flushEntered.resolve();
        await releaseFlush.promise;
      }
    },
  });

  const r1 = await h.message({
    type: 'START',
    tabId: 1,
    targetUrl: 'https://chatgpt.com/c/alpha',
    config: { prompt: 'Tab 1', intervalMinutes: 10, keepAwake: false },
  });
  const r2 = await h.message({
    type: 'START',
    parallel: true,
    tabId: 2,
    targetUrl: 'https://gemini.google.com/app/beta',
    config: { prompt: 'Tab 2', intervalMinutes: 10, keepAwake: false },
  });
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  await tbUntil(
    () => h.state.tabMessages.filter(m => m.msg?.type === 'AC_KEEP_WARM' && m.msg?.active === true).length >= 2,
    'both tabs keepWarm acquired',
  );
  await tbDelay(20);

  // Closing non-last active tab increments keepWarmReleased without forcing an immediate flush.
  const writesBeforeFirstRemove = h.state.telemetryWrites.length;
  h.removeTab(1);
  await tbDelay(40);
  assert.equal(h.state.telemetryWrites.length, writesBeforeFirstRemove);

  // Closing an untracked tab must not increment keepWarmReleased.
  h.removeTab(999);
  await tbDelay(20);

  // Closing last active keep-warm tab while a flush is already in flight must chain a follow-up flush.
  gateArmed = true;
  const summaryPromise = h.message({ type: 'GET_TELEMETRY_SUMMARY' });
  await flushEntered.promise;
  h.removeTab(2);
  await tbDelay(20);
  releaseFlush.resolve();
  await summaryPromise;

  await tbUntil(() => h.state.telemetryWrites.length >= writesBeforeFirstRemove + 2, 'last-tab follow-up flush');
  const latest = h.state.local.telemetryMeta;
  assert.equal(latest.tabLifecycle.keepWarmAcquired, 2);
  assert.equal(latest.tabLifecycle.keepWarmReleased, 2);
  const releasedEvents = h.state.local.memoryEvents.filter(
    t => t[1] === MEMORY_EVENT_KIND_MAP['keepwarm-released'] && t[7] === MEMORY_ACTION_CODE_MAP.release,
  );
  assert.equal(releasedEvents.length, 2);
  assert.equal(MEMORY_ACTION_CODE_MAP.release, 5);

  // Persistent storage write failure must not spin infinitely when a forced follow-up flush is queued.
  const failFirstEntered = tbDeferred();
  const failFirstRelease = tbDeferred();
  let failMode = false;
  let failAttempts = 0;
  const hFail = await createBgHarness({
    onTabMessage: (_tabId, msg) => (msg?.type === 'AC_KEEP_WARM' ? { ok: true, keepWarm: true } : null),
    beforeStorageSet: async (name, value) => {
      if (failMode && name === 'local' && Object.hasOwn(value, 'telemetryMeta')) {
        failAttempts += 1;
        if (failAttempts === 1) {
          failFirstEntered.resolve();
          await failFirstRelease.promise;
        }
        throw new Error('persistent quota failure');
      }
    },
  });
  const rf = await hFail.message({
    type: 'START',
    tabId: 1,
    targetUrl: 'https://chatgpt.com/c/alpha',
    config: { prompt: 'Fail guard', intervalMinutes: 10, keepAwake: false },
  });
  assert.equal(rf.ok, true);
  await tbUntil(
    () => hFail.state.tabMessages.some(m => m.tabId === 1 && m.msg?.type === 'AC_KEEP_WARM' && m.msg?.active === true),
    'fail-guard tab keepWarm acquired',
  );
  await tbDelay(20);

  failMode = true;
  const failingSummary = hFail.message({ type: 'GET_TELEMETRY_SUMMARY' });
  await failFirstEntered.promise;
  hFail.removeTab(1);
  await tbDelay(20);
  failFirstRelease.resolve();
  await failingSummary;
  await tbDelay(80);
  assert.equal(failAttempts, 2, `Expected bounded retry (initial + 1 follow-up), got ${failAttempts}`);
});

test('AC_WAKE_PING acquiring paths increment keepWarmAcquired once per newly acquired tab with actionCode 4', async () => {
  // Path 1: in-time AC_WAKE_PING response (resolved.tab.id).
  let wakeCalls = 0;
  const h1 = await createBgHarness({
    tabs: [{ id: 1, url: 'https://chatgpt.com/c/alpha', title: 'Alpha Frozen', windowId: 10, autoDiscardable: true, frozen: true }],
    onTabMessage: (_tabId, msg) => {
      if (msg?.type === 'AC_WAKE_PING') {
        wakeCalls += 1;
        return { ok: true, keepWarm: true };
      }
      return null;
    },
  });
  const s1 = await h1.message({
    type: 'START',
    tabId: 1,
    targetUrl: 'https://chatgpt.com/c/alpha',
    config: { prompt: 'Wake path 1', intervalMinutes: 10, keepAwake: false },
  });
  assert.equal(s1.ok, true);
  await h1.message({ type: 'SEND_NOW' });
  await tbUntil(() => wakeCalls >= 1, 'first AC_WAKE_PING');
  await tbDelay(30);
  await h1.message({ type: 'GET_TELEMETRY_SUMMARY' });
  assert.equal(h1.state.local.telemetryMeta.tabLifecycle.keepWarmAcquired, 1);
  assert.equal(MEMORY_ACTION_CODE_MAP.acquire, 4);
  assert.equal(
    h1.state.local.memoryEvents.filter(
      t => t[1] === MEMORY_EVENT_KIND_MAP['keepwarm-acquired'] && t[7] === MEMORY_ACTION_CODE_MAP.acquire,
    ).length,
    1,
  );

  // Second AC_WAKE_PING on already-active tab must not double-count.
  await h1.message({ type: 'SEND_NOW' });
  await tbUntil(() => wakeCalls >= 2, 'second AC_WAKE_PING');
  await tbDelay(30);
  await h1.message({ type: 'GET_TELEMETRY_SUMMARY' });
  assert.equal(h1.state.local.telemetryMeta.tabLifecycle.keepWarmAcquired, 1);
  assert.equal(
    h1.state.local.memoryEvents.filter(
      t => t[1] === MEMORY_EVENT_KIND_MAP['keepwarm-acquired'] && t[7] === MEMORY_ACTION_CODE_MAP.acquire,
    ).length,
    1,
  );

  // Path 2: timed-out AC_WAKE_PING late response (wakePingTabId).
  const lateWakeGates = [];
  const h2 = await createBgHarness({
    tabs: [{ id: 2, url: 'https://gemini.google.com/app/beta', title: 'Beta Frozen', windowId: 10, autoDiscardable: true, frozen: true }],
    onTabMessage: (_tabId, msg) => {
      if (msg?.type === 'AC_WAKE_PING') {
        const d = tbDeferred();
        lateWakeGates.push(d);
        return d.promise;
      }
      return null;
    },
  });
  const s2 = await h2.message({
    type: 'START',
    tabId: 2,
    targetUrl: 'https://gemini.google.com/app/beta',
    config: { prompt: 'Wake path 2', intervalMinutes: 10, keepAwake: false },
  });
  assert.equal(s2.ok, true);
  const send2a = h2.message({ type: 'SEND_NOW' });
  await tbUntil(() => lateWakeGates.length >= 1, 'first delayed AC_WAKE_PING');
  // Wait past the 800ms raceWithTimeout so the late-response handler owns acquisition.
  await tbDelay(900);
  lateWakeGates[0].resolve({ ok: true, keepWarm: true });
  await send2a;
  await tbDelay(40);
  await h2.message({ type: 'GET_TELEMETRY_SUMMARY' });
  assert.equal(h2.state.local.telemetryMeta.tabLifecycle.keepWarmAcquired, 1);
  assert.equal(
    h2.state.local.memoryEvents.filter(
      t => t[1] === MEMORY_EVENT_KIND_MAP['keepwarm-acquired'] && t[7] === MEMORY_ACTION_CODE_MAP.acquire,
    ).length,
    1,
  );

  // Repeat delayed wake on already-active tab 2 must not double-count.
  const send2b = h2.message({ type: 'SEND_NOW' });
  await tbUntil(() => lateWakeGates.length >= 2, 'second delayed AC_WAKE_PING');
  await tbDelay(900);
  lateWakeGates[1].resolve({ ok: true, keepWarm: true });
  await send2b;
  await tbDelay(40);
  await h2.message({ type: 'GET_TELEMETRY_SUMMARY' });
  assert.equal(h2.state.local.telemetryMeta.tabLifecycle.keepWarmAcquired, 1);
  assert.equal(
    h2.state.local.memoryEvents.filter(
      t => t[1] === MEMORY_EVENT_KIND_MAP['keepwarm-acquired'] && t[7] === MEMORY_ACTION_CODE_MAP.acquire,
    ).length,
    1,
  );
});

test('clearTelemetryData resets stale follow-up so an epoch-2 forced flush persists after Flush 1 settles', async () => {
  const flush1Entered = tbDeferred();
  const releaseFlush1 = tbDeferred();
  let gateArmed = false;
  let gateTriggered = false;
  const h = await createBgHarness({
    onTabMessage: (_tabId, msg) => (msg?.type === 'AC_KEEP_WARM' ? { ok: true, keepWarm: true } : null),
    beforeStorageSet: async (name, value) => {
      if (gateArmed && !gateTriggered && name === 'local' && Object.hasOwn(value, 'telemetryMeta')) {
        gateTriggered = true;
        flush1Entered.resolve();
        await releaseFlush1.promise;
      }
    },
  });

  const s1 = await h.message({
    type: 'START',
    tabId: 1,
    targetUrl: 'https://chatgpt.com/c/alpha',
    config: { prompt: 'Epoch 1 tab', intervalMinutes: 10, keepAwake: false },
  });
  assert.equal(s1.ok, true);
  await tbUntil(
    () => h.state.tabMessages.some(m => m.tabId === 1 && m.msg?.type === 'AC_KEEP_WARM' && m.msg?.active === true),
    'epoch-1 tab keepWarm acquired',
  );
  await tbDelay(20);

  const writesBefore = h.state.telemetryWrites.length;
  gateArmed = true;
  const summaryPromise = h.message({ type: 'GET_TELEMETRY_SUMMARY' });
  await flush1Entered.promise;

  // Epoch 1: closing tab 1 queues an epoch-1 telemetryFlushFollowUp while Flush 1 is in flight.
  h.removeTab(1);
  await tbDelay(30);

  // Clear telemetry while Flush 1 is still in flight (bumps telemetryEpoch to 2 and clears stale follow-up).
  const clearPromise = h.message({ type: 'CLEAR_LOGS' });
  await tbDelay(30);

  // Epoch 2: start and close tab 2 while Flush 1 is still in flight so a new epoch-2 follow-up is chained.
  const s2 = await h.message({
    type: 'START',
    parallel: true,
    tabId: 2,
    targetUrl: 'https://gemini.google.com/app/beta',
    config: { prompt: 'Epoch 2 tab', intervalMinutes: 10, keepAwake: false },
  });
  assert.equal(s2.ok, true);
  await tbUntil(
    () => h.state.tabMessages.some(m => m.tabId === 2 && m.msg?.type === 'AC_KEEP_WARM' && m.msg?.active === true),
    'epoch-2 tab keepWarm acquired',
  );
  await tbDelay(20);

  h.removeTab(2);
  await tbDelay(30);

  // Release Flush 1: CLEAR_LOGS removes Flush 1's stale write, stale epoch-1 follow-up is a no-op,
  // and the epoch-2 follow-up flushes and persists epoch-2 telemetry.
  releaseFlush1.resolve();
  await Promise.all([summaryPromise, clearPromise]);
  await tbUntil(() => h.state.telemetryWrites.length >= writesBefore + 2, 'epoch-2 follow-up flush persisted');
  await tbDelay(40);

  assert.equal(h.state.telemetryWrites.length, writesBefore + 2);
  const latest = h.state.local.telemetryMeta;
  assert.ok(latest, 'Expected epoch-2 telemetryMeta to persist after CLEAR_LOGS');
  assert.equal(latest.tabLifecycle.keepWarmAcquired, 1);
  assert.equal(latest.tabLifecycle.keepWarmReleased, 1);
  assert.equal(
    h.state.local.memoryEvents.filter(
      t => t[1] === MEMORY_EVENT_KIND_MAP['keepwarm-acquired'] && t[7] === MEMORY_ACTION_CODE_MAP.acquire,
    ).length,
    1,
  );
  assert.equal(
    h.state.local.memoryEvents.filter(
      t => t[1] === MEMORY_EVENT_KIND_MAP['keepwarm-released'] && t[7] === MEMORY_ACTION_CODE_MAP.release,
    ).length,
    1,
  );
});

test('onRemoved forces telemetry flush when pauseLocked disables the last enabled task despite stale activeKeepWarmTabs entry', async () => {
  const h = await createBgHarness({
    onTabMessage: (_tabId, msg) => (msg?.type === 'AC_KEEP_WARM' ? { ok: true, keepWarm: true } : null),
  });

  const s1 = await h.message({
    type: 'START',
    tabId: 1,
    targetUrl: 'https://chatgpt.com/c/alpha',
    config: { prompt: 'Task 1', intervalMinutes: 10, keepAwake: false },
  });
  const s2 = await h.message({
    type: 'START',
    parallel: true,
    tabId: 2,
    targetUrl: 'https://gemini.google.com/app/beta',
    config: { prompt: 'Task 2', intervalMinutes: 10, keepAwake: false },
  });
  assert.equal(s1.ok, true);
  assert.equal(s2.ok, true);
  await tbUntil(
    () => h.state.tabMessages.filter(m => m.msg?.type === 'AC_KEEP_WARM' && m.msg?.active === true).length >= 2,
    'both tabs keepWarm acquired',
  );
  await tbDelay(20);

  // Leave tab 2 as a stale entry in activeKeepWarmTabs while disabling its task,
  // and put tab 1's task in an interrupted sending state so onRemoved triggers pauseLocked().
  const tasks = h.state.session.tasks;
  const task1Entry = Object.entries(tasks).find(([, task]) => task?.tabId === 1);
  const task2Entry = Object.entries(tasks).find(([, task]) => task?.tabId === 2);
  assert.ok(task1Entry && task2Entry, 'Expected both tasks in session storage');
  const [task1Id, task1] = task1Entry;
  const [task2Id, task2] = task2Entry;
  tasks[task1Id] = { ...task1, enabled: true, phase: 'sending', runKind: 'send', preDispatch: false, fullAutoApproval: false };
  tasks[task2Id] = { ...task2, enabled: false };
  if (h.state.session.activeTaskId === task1Id) {
    h.state.session.job = tbCopy(tasks[task1Id]);
  }

  const writesBefore = h.state.telemetryWrites.length;
  h.removeTab(1);

  await tbUntil(() => h.state.telemetryWrites.length >= writesBefore + 1, 'forced flush after pauseLocked disabled last task');
  assert.equal(h.state.session.tasks[task1Id].enabled, false);
  assert.equal(h.state.local.telemetryMeta.tabLifecycle.keepWarmReleased, 1);
  assert.ok(
    h.state.local.memoryEvents.some(
      t => t[1] === MEMORY_EVENT_KIND_MAP['keepwarm-released'] && t[7] === MEMORY_ACTION_CODE_MAP.release,
    ),
    'Expected keepwarm-released event persisted by forced flush',
  );
});

test('lastMemWarnAt and lastReloadSkippedAt persist across SW restarts and activity-export preserves v6.8.6+ evidence flags', async () => {
  const now = Date.now();
  const h1 = await createBgHarness({
    local: {
      memoryPolicy: {
        maxTabHeapWarnMb: 100,
        maxDomNodesWarn: 1000,
        maxTabHeapReloadMb: 0,
        maxDomNodesReload: 0,
        idleReloadCooldownMin: 30,
      },
    },
    onTabMessage: (_tabId, msg) => (msg?.type === 'AC_PERF_PING'
      ? {
          ok: true,
          sample: {
            heapUsedMb: 500,
            heapTotalMb: 600,
            heapLimitMb: 2048,
            heapPeakMb: 500,
            domNodes: 50_000,
            turns: 10,
            iframes: 0,
            svgs: 0,
            longTasks: 0,
            maxLongTaskMs: 0,
            scanCount: 1,
            scanMsMax: 5,
            scanMsP95: 5,
            mutRecTotal: 10,
            mutIgnTotal: 0,
            visibilityState: 'hidden',
            keepWarmHeld: true,
            scanErrors: 0,
            scanSkippedHidden: 0,
            extListeners: 1,
          },
        }
      : { ok: true }),
  });
  const startRes = await h1.message({
    type: 'START',
    tabId: 1,
    targetUrl: 'https://chatgpt.com/c/alpha',
    config: { prompt: 'Mem cooldown', intervalMinutes: 15, startImmediately: false, keepAwake: false },
  });
  assert.equal(startRes.ok, true, JSON.stringify(startRes));
  for (const alarm of h1.listeners.onAlarm) alarm({ name: 'ac-telemetry-keepwarm' });
  await tbUntil(
    () => (h1.state.local.telemetryMeta?.tabLifecycle?.memWarns || 0) === 1,
    'first memory-threshold-warn recorded',
  );
  assert.ok(Array.isArray(h1.state.local.acTelemetryState?.lastMemWarnAt), 'lastMemWarnAt persisted');
  assert.equal(h1.state.local.acTelemetryState.lastMemWarnAt.length, 1);

  // Restart SW with same persisted local/session state; clear lastPerfPullAt so AC_PERF_PING definitely runs,
  // and verify the persisted 30-min lastMemWarnAt cooldown suppresses a duplicate memory-threshold-warn.
  let h2PerfPings = 0;
  const h2Local = tbCopy(h1.state.local);
  h2Local.acTelemetryState = { ...h2Local.acTelemetryState, lastPerfPullAt: 0 };
  const h2 = await createBgHarness({
    local: h2Local,
    session: h1.state.session,
    onTabMessage: (_tabId, msg) => {
      if (msg?.type === 'AC_PERF_PING') {
        h2PerfPings++;
        return {
          ok: true,
          sample: {
            heapUsedMb: 500,
            heapTotalMb: 600,
            heapLimitMb: 2048,
            heapPeakMb: 500,
            domNodes: 55_000,
            turns: 10,
            iframes: 0,
            svgs: 0,
            longTasks: 0,
            maxLongTaskMs: 0,
            scanCount: 2,
            scanMsMax: 5,
            scanMsP95: 5,
            mutRecTotal: 20,
            mutIgnTotal: 0,
            visibilityState: 'hidden',
            keepWarmHeld: true,
            scanErrors: 0,
            scanSkippedHidden: 0,
            extListeners: 1,
          },
        };
      }
      return { ok: true };
    },
  });
  for (const alarm of h2.listeners.onAlarm) alarm({ name: 'ac-telemetry-keepwarm' });
  await tbUntil(() => h2PerfPings >= 1, 'h2 AC_PERF_PING executed');
  await tbDelay(60);
  assert.equal(h2.state.local.telemetryMeta.tabLifecycle.memWarns, 1, 'SW restart must preserve 30m memory warn cooldown');
  assert.equal((h2.state.local.logs || []).filter(e => e.event === 'memory-threshold-warn').length, 1);

  // Verify activity-export.js preserves all 4 v6.8.6+ evidence flags.
  const exported = buildActivityExport({
    version: '6.8.6',
    logs: [
      { at: now, event: 'busy', message: 'Synthetic', diagnostic: { code: 'approval-required', evidence: ['approval-card', 'approval-unclickable-sent', 'approval-handback', 'approval-wait-unspecified', 'prewrite-exception', 'prewrite-stage:no-composer-fallback', 'prewrite-err:ReferenceError'] } },
    ],
    activityStats: {
      totalLogged: 1,
      exceptionByKind: { 'prewrite-ReferenceError': 2, 'bogus-key': 5 },
    },
    includeTimestamps: true,
  });
  assert.deepEqual(
    exported.logs[0].diagnostic.evidence,
    ['approval-card', 'approval-unclickable-sent', 'approval-handback', 'approval-wait-unspecified', 'prewrite-exception', 'prewrite-stage:no-composer-fallback', 'prewrite-err:ReferenceError'],
  );
  assert.equal(exported.summary.exceptionByKind['prewrite-ReferenceError'], 2);
  assert.equal(Object.hasOwn(exported.summary.exceptionByKind, 'bogus-key'), false);
});
