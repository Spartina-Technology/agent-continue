import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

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

test('constants, allowlists, and DEFAULT_CONFIG invariants match v6.6.0 contract', () => {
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

  assert.equal(IN_MEMORY_MAP_KEYS.length, 32);
  assert.equal(new Set(IN_MEMORY_MAP_KEYS).size, 32);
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
    idleReloadCooldownMin: 5,
    extraIgnored: 'ignored',
  }), {
    keepWarmMode: 'off',
    autoReleaseKeepWarmOnIdleMs: 0,
    maxTabHeapWarnMb: 128,
    maxTabHeapReloadMb: 256,
    maxDomNodesWarn: 1000,
    idleReloadCooldownMin: 5,
  });

  assert.deepEqual(readMemoryPolicy({
    keepWarmMode: 'always',
    autoReleaseKeepWarmOnIdleMs: 3_600_000,
    maxTabHeapWarnMb: 8192,
    maxTabHeapReloadMb: 8192,
    maxDomNodesWarn: 200_000,
    idleReloadCooldownMin: 1440,
  }), {
    keepWarmMode: 'always',
    autoReleaseKeepWarmOnIdleMs: 3_600_000,
    maxTabHeapWarnMb: 8192,
    maxTabHeapReloadMb: 8192,
    maxDomNodesWarn: 200_000,
    idleReloadCooldownMin: 1440,
  });

  assert.equal(readMemoryPolicy({ maxTabHeapWarnMb: 0, maxTabHeapReloadMb: 256 }).maxTabHeapReloadMb, 256);
  assert.equal(readMemoryPolicy({ maxTabHeapWarnMb: 768, maxTabHeapReloadMb: 0 }).maxTabHeapReloadMb, 0);

  // Cross-field violation: reload < warn when both > 0
  assert.throws(() => readMemoryPolicy({ maxTabHeapWarnMb: 768, maxTabHeapReloadMb: 512 }), Error);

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
      extensionVersion: '6.6.0',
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
    extensionVersion: '6.6.0',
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
