// Pure, zero-platform-API bounded telemetry schemas, encoders, sanitizers,
// histograms, hourly rollups, and quota-shedding helpers for Agent Continue v6.5.0.

export const LOG_LIMIT = 500;
export const INCIDENT_LOG_LIMIT = 300;
export const DELIVERY_LIMIT = 60;
export const INCIDENT_DELIVERY_LIMIT = 60;
export const PERF_TIMELINE_LIMIT = 360;
export const SW_TIMELINE_LIMIT = 180;
export const PERF_HOURLY_LIMIT = 72;
export const MEMORY_EVENTS_LIMIT = 60;
export const LOG_MESSAGE_MAX_CHARS = 240;
export const STORAGE_SHED_TOTAL_BYTES = 8_500_000;
export const STORAGE_SHED_TELEMETRY_BYTES = 1_500_000;

export const IN_MEMORY_MAP_KEYS = Object.freeze([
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
]);

export const STORAGE_BYTE_KEYS = Object.freeze([
  'logs',
  'deliveryDiagnostics',
  'incidentLogs',
  'incidentDeliveries',
  'perfTimeline',
  'swTimeline',
  'perfHourly',
  'memoryEvents',
  'telemetryMeta',
  'perfLatestSummary',
  'activityStats',
  'deliveryEvictions',
  'diagnosticsHealth',
  'memoryPolicy',
  'tasks',
  'resumeTasks',
  'job',
  'resumeJob',
  'config',
  'templates',
  'uiLanguage',
  'submissionFenceByTask',
  'mostRecentPausedRuns',
  'other',
]);

export const ROUTINE_INCIDENT_EVENTS = new Set([
  'started',
  'start',
  'resumed',
  'resume',
  'reply-check-complete',
  'auto-allowed',
  'progress-observed',
  'agent-resumed',
  'decision-dismissed',
  'ready',
  'quiet',
  'skipped',
]);

export const TARGET_CODE_MAP = Object.freeze({
  unknown: 0,
  dot: 1,
  chatgpt: 2,
  gemini: 3,
  claude: 4,
});

export const VIS_CODE_MAP = Object.freeze({
  unknown: 0,
  visible: 1,
  hidden: 2,
  prerender: 3,
});

export const MEMORY_EVENT_KIND_MAP = Object.freeze({
  unknown: 0,
  'memory-threshold-warn': 1,
  'memory-idle-reload': 2,
  'memory-reload-skipped': 3,
  'keepwarm-acquired': 4,
  'keepwarm-released': 5,
  'tab-discarded': 6,
  'tab-frozen': 7,
  'telemetry-shed': 8,
  'memory-safe-reload': 9,
});

export const MEMORY_ACTION_CODE_MAP = Object.freeze({
  none: 0,
  warn: 1,
  reload: 2,
  skipped: 3,
  acquire: 4,
  release: 5,
  discard: 6,
  freeze: 7,
  shed: 8,
});

const DURATION_BUCKETS = Object.freeze(['0-10', '10-50', '50-200', '200-1k', '1k-5k', '5k-20k', '>20k']);

export const HIST_BUCKETS = Object.freeze({
  promptLen: Object.freeze(['0', '1-1k', '1k-4k', '4k-12k', '12k-32k', '32k-64k', '64k-100k', '>100k']),
  chunkCount: Object.freeze(['0', '1', '2-5', '6-10', '11-25', '26-50', '>50']),
  chunkSize: Object.freeze(['0', '1-1k', '1k-4k', '4k-12k', '12k-24k', '24k-32k', '>32k']),
  execBytes: Object.freeze(['0', '1-1k', '1k-4k', '4k-16k', '16k-64k', '64k-256k', '>256k']),
  execMs: DURATION_BUCKETS,
  lockWaitMs: DURATION_BUCKETS,
  originStaggerWaitMs: DURATION_BUCKETS,
});

const ALL_HIST_BUCKETS = new Set(Object.values(HIST_BUCKETS).flat());
const SW_BOOT_REASONS = new Set([
  'unknown', 'startup', 'install', 'update', 'chrome-update',
  'shared-module-update', 'alarm', 'message', 'event', 'wake',
]);
const TAB_LIFECYCLE_KEYS = Object.freeze([
  'keepWarmAcquired', 'keepWarmReleased', 'discarded', 'frozen',
  'memWarns', 'memReloads', 'memReloadSkipped',
]);
const CONTENTION_INT_KEYS = Object.freeze([
  'transactCalls', 'transactPeak', 'transactMaxMs', 'lockWaitMaxMs',
  'originStaggerWaits', 'runPermitHits', 'runPermitMisses', 'editorCommitSkips',
]);
const PAGE_PERF_KEYS = Object.freeze(['longTasks', 'maxLongTaskMs', 'scanCount', 'scanMsMax', 'scanMsP95']);
const PAGE_PERF_OPTIONAL_KEYS = Object.freeze(['heapUsedMb', 'heapPeakMb']);
const HOUR_MS = 3_600_000;
const MAX_EPOCH_MS = 8_640_000_000_000_000;
const MAX_BYTES = 100_000_000;
const MAX_COUNT = 1_000_000;
const MAX_PERF_COUNT = 100_000_000;
const MAX_DOM_NODES = 10_000_000;
const EST_LOG_BYTES_PER_ROW = 750;
const EST_DELIVERY_BYTES_PER_ROW = 4_800;

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isValidTime = value => Number.isSafeInteger(value) && value >= 0 && value <= MAX_EPOCH_MS;

function own(value, key) {
  if (value === null || typeof value !== 'object') return undefined;
  try {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    return desc && Object.hasOwn(desc, 'value') ? desc.value : undefined;
  } catch {
    return undefined;
  }
}

function clampUint(value, max = MAX_PERF_COUNT) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.min(max, Math.round(value));
}

function strictUint(value, max = MAX_PERF_COUNT) {
  if (!Number.isSafeInteger(value) || value < 0) return null;
  return Math.min(max, value);
}

function nullableUint(value, max = MAX_COUNT) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.min(max, Math.round(value));
}

function resolveEnumCode(value, map, fallback = 0) {
  if (typeof value === 'string' && Object.hasOwn(map, value)) return map[value];
  const values = Object.values(map);
  if (Number.isSafeInteger(value) && values.includes(value)) return value;
  return fallback;
}

function sanitizeHistogram(raw, allowedLabels) {
  const allowed = new Set(allowedLabels);
  const out = {};
  if (!record(raw)) return out;
  for (const label of allowed) {
    const value = own(raw, label);
    if (Number.isSafeInteger(value) && value >= 0) {
      out[label] = Math.min(Number.MAX_SAFE_INTEGER, value);
    }
  }
  return out;
}

function sanitizeCountMap(raw, allowedKeys, max = MAX_BYTES) {
  const out = {};
  if (!record(raw)) return out;
  for (const key of allowedKeys) {
    const value = own(raw, key);
    if (Number.isSafeInteger(value) && value >= 0) {
      out[key] = Math.min(max, value);
    }
  }
  return out;
}

export function bucketPromptLen(n) {
  const v = clampUint(n, MAX_PERF_COUNT);
  if (v <= 0) return '0';
  if (v <= 1000) return '1-1k';
  if (v <= 4000) return '1k-4k';
  if (v <= 12000) return '4k-12k';
  if (v <= 32000) return '12k-32k';
  if (v <= 64000) return '32k-64k';
  if (v <= 100000) return '64k-100k';
  return '>100k';
}

export function bucketChunkCount(n) {
  const v = clampUint(n, MAX_PERF_COUNT);
  if (v <= 0) return '0';
  if (v === 1) return '1';
  if (v <= 5) return '2-5';
  if (v <= 10) return '6-10';
  if (v <= 25) return '11-25';
  if (v <= 50) return '26-50';
  return '>50';
}

export function bucketChunkSize(n) {
  const v = clampUint(n, MAX_PERF_COUNT);
  if (v <= 0) return '0';
  if (v <= 1000) return '1-1k';
  if (v <= 4000) return '1k-4k';
  if (v <= 12000) return '4k-12k';
  if (v <= 24000) return '12k-24k';
  if (v <= 32000) return '24k-32k';
  return '>32k';
}

export function bucketExecBytes(n) {
  const v = clampUint(n, MAX_PERF_COUNT);
  if (v <= 0) return '0';
  if (v <= 1024) return '1-1k';
  if (v <= 4096) return '1k-4k';
  if (v <= 16384) return '4k-16k';
  if (v <= 65536) return '16k-64k';
  if (v <= 262144) return '64k-256k';
  return '>256k';
}

export function bucketDurationMs(n) {
  const v = clampUint(n, MAX_PERF_COUNT);
  if (v < 10) return '0-10';
  if (v < 50) return '10-50';
  if (v < 200) return '50-200';
  if (v < 1000) return '200-1k';
  if (v < 5000) return '1k-5k';
  if (v < 20000) return '5k-20k';
  return '>20k';
}

export function incrementHistogram(hist, bucket) {
  if (!record(hist) || typeof bucket !== 'string' || !ALL_HIST_BUCKETS.has(bucket)) return hist;
  let current = 0;
  try {
    const desc = Object.getOwnPropertyDescriptor(hist, bucket);
    if (desc) {
      if (!Object.hasOwn(desc, 'value')) return hist;
      if (Number.isSafeInteger(desc.value) && desc.value >= 0) current = desc.value;
    }
    hist[bucket] = Math.min(Number.MAX_SAFE_INTEGER, current + 1);
  } catch {
    return hist;
  }
  return hist;
}

export function createEmptyTelemetryMeta(swStartedAt = Date.now(), swBootCount = 1, swBootReason = 'unknown') {
  const startedAt = isValidTime(swStartedAt) ? swStartedAt : 0;
  const bootCount = strictUint(swBootCount, MAX_COUNT) ?? 0;
  const reason = typeof swBootReason === 'string' && SW_BOOT_REASONS.has(swBootReason) ? swBootReason : 'unknown';
  return {
    swBootCount: bootCount,
    swBootReason: reason,
    swStartedAt: startedAt,
    storageBytesTotal: 0,
    storageBytesByKey: {},
    inMemoryMapSizes: Object.fromEntries(IN_MEMORY_MAP_KEYS.map(key => [key, 0])),
    executeScript: {
      calls: 0,
      errs: 0,
      argBytesHist: {},
      resBytesHist: {},
      msHist: {},
    },
    promptLenHist: {},
    chunkCountHist: {},
    chunkSizeHist: {},
    tabLifecycle: Object.fromEntries(TAB_LIFECYCLE_KEYS.map(key => [key, 0])),
    contention: {
      ...Object.fromEntries(CONTENTION_INT_KEYS.map(key => [key, 0])),
      lockWaitMsHist: {},
      originStaggerWaitMsHist: {},
    },
    shedCount: 0,
  };
}

const TELEMETRY_META_KEYS = Object.freeze([
  'swBootCount', 'swBootReason', 'swStartedAt', 'swUptimeMs',
  'storageBytesTotal', 'storageBytesByKey', 'inMemoryMapSizes',
  'executeScript', 'promptLenHist', 'chunkCountHist', 'chunkSizeHist',
  'tabLifecycle', 'contention', 'shedCount',
]);

export function sanitizeTelemetryMeta(raw) {
  if (!record(raw)) return null;
  if (!TELEMETRY_META_KEYS.some(key => own(raw, key) !== undefined)) return null;
  const rawStartedAt = own(raw, 'swStartedAt');
  const rawBootCount = own(raw, 'swBootCount');
  const rawBootReason = own(raw, 'swBootReason');
  const rawStorageTotal = own(raw, 'storageBytesTotal');
  const rawShedCount = own(raw, 'shedCount');
  const rawUptimeMs = own(raw, 'swUptimeMs');
  const rawExec = own(raw, 'executeScript');
  const rawLifecycle = own(raw, 'tabLifecycle');
  const rawContention = own(raw, 'contention');

  const execCalls = strictUint(own(rawExec, 'calls'), MAX_PERF_COUNT) ?? 0;
  const execErrs = strictUint(own(rawExec, 'errs'), MAX_PERF_COUNT) ?? 0;

  const meta = {
    swBootCount: strictUint(rawBootCount, MAX_COUNT) ?? 0,
    swBootReason: typeof rawBootReason === 'string' && SW_BOOT_REASONS.has(rawBootReason) ? rawBootReason : 'unknown',
    swStartedAt: isValidTime(rawStartedAt) ? rawStartedAt : 0,
    ...(Number.isSafeInteger(rawUptimeMs) && rawUptimeMs >= 0 ? { swUptimeMs: Math.min(MAX_EPOCH_MS, rawUptimeMs) } : {}),
    storageBytesTotal: strictUint(rawStorageTotal, MAX_BYTES) ?? 0,
    storageBytesByKey: sanitizeCountMap(own(raw, 'storageBytesByKey'), STORAGE_BYTE_KEYS, MAX_BYTES),
    inMemoryMapSizes: sanitizeCountMap(own(raw, 'inMemoryMapSizes'), IN_MEMORY_MAP_KEYS, MAX_COUNT),
    executeScript: {
      calls: execCalls,
      errs: execErrs,
      argBytesHist: sanitizeHistogram(own(rawExec, 'argBytesHist'), HIST_BUCKETS.execBytes),
      resBytesHist: sanitizeHistogram(own(rawExec, 'resBytesHist'), HIST_BUCKETS.execBytes),
      msHist: sanitizeHistogram(own(rawExec, 'msHist'), HIST_BUCKETS.execMs),
    },
    promptLenHist: sanitizeHistogram(own(raw, 'promptLenHist'), HIST_BUCKETS.promptLen),
    chunkCountHist: sanitizeHistogram(own(raw, 'chunkCountHist'), HIST_BUCKETS.chunkCount),
    chunkSizeHist: sanitizeHistogram(own(raw, 'chunkSizeHist'), HIST_BUCKETS.chunkSize),
    tabLifecycle: sanitizeCountMap(rawLifecycle, TAB_LIFECYCLE_KEYS, MAX_PERF_COUNT),
    contention: {
      ...sanitizeCountMap(rawContention, CONTENTION_INT_KEYS, MAX_PERF_COUNT),
      lockWaitMsHist: sanitizeHistogram(own(rawContention, 'lockWaitMsHist'), HIST_BUCKETS.lockWaitMs),
      originStaggerWaitMsHist: sanitizeHistogram(own(rawContention, 'originStaggerWaitMsHist'), HIST_BUCKETS.originStaggerWaitMs),
    },
    shedCount: strictUint(rawShedCount, MAX_COUNT) ?? 0,
  };
  return meta;
}

export function encodePerfTuple(row) {
  if (Array.isArray(row)) {
    if (own(row, 'length') !== 21) return null;
    const at = own(row, 0);
    if (!isValidTime(at)) return null;
    return [
      at,
      clampUint(own(row, 1), 1023),
      resolveEnumCode(own(row, 2), TARGET_CODE_MAP, 0),
      clampUint(own(row, 3), 0xffff),
      nullableUint(own(row, 4), MAX_COUNT),
      nullableUint(own(row, 5), MAX_COUNT),
      nullableUint(own(row, 6), MAX_COUNT),
      nullableUint(own(row, 7), MAX_DOM_NODES),
      nullableUint(own(row, 8), MAX_COUNT),
      nullableUint(own(row, 9), MAX_COUNT),
      nullableUint(own(row, 10), MAX_COUNT),
      clampUint(own(row, 11), MAX_PERF_COUNT),
      clampUint(own(row, 12), MAX_PERF_COUNT),
      clampUint(own(row, 13), MAX_PERF_COUNT),
      clampUint(own(row, 14), MAX_PERF_COUNT),
      clampUint(own(row, 15), MAX_PERF_COUNT),
      clampUint(own(row, 16), MAX_PERF_COUNT),
      clampUint(own(row, 17), MAX_PERF_COUNT),
      resolveEnumCode(own(row, 18), VIS_CODE_MAP, 0),
      own(row, 19) ? 1 : 0,
      nullableUint(own(row, 20), MAX_COUNT),
    ];
  }
  if (!record(row)) return null;
  const at = own(row, 'at');
  if (!isValidTime(at)) return null;
  const rawTarget = own(row, 'targetCode') ?? own(row, 'targetKind');
  const rawVis = own(row, 'visCode') ?? own(row, 'visibilityState');
  const rawKeepWarm = own(row, 'keepWarm') ?? own(row, 'keepWarmHeld');
  return [
    at,
    clampUint(own(row, 'slotIdx'), 1023),
    resolveEnumCode(rawTarget, TARGET_CODE_MAP, 0),
    clampUint(own(row, 'flags'), 0xffff),
    nullableUint(own(row, 'heapUsedMb'), MAX_COUNT),
    nullableUint(own(row, 'heapTotalMb'), MAX_COUNT),
    nullableUint(own(row, 'heapLimitMb'), MAX_COUNT),
    nullableUint(own(row, 'domNodes'), MAX_DOM_NODES),
    nullableUint(own(row, 'turns'), MAX_COUNT),
    nullableUint(own(row, 'iframes'), MAX_COUNT),
    nullableUint(own(row, 'svgs'), MAX_COUNT),
    clampUint(own(row, 'longTasksD'), MAX_PERF_COUNT),
    clampUint(own(row, 'maxLtMs'), MAX_PERF_COUNT),
    clampUint(own(row, 'scansD'), MAX_PERF_COUNT),
    clampUint(own(row, 'scanMaxMs'), MAX_PERF_COUNT),
    clampUint(own(row, 'scanP95Ms'), MAX_PERF_COUNT),
    clampUint(own(row, 'mutRecD'), MAX_PERF_COUNT),
    clampUint(own(row, 'mutIgnD'), MAX_PERF_COUNT),
    resolveEnumCode(rawVis, VIS_CODE_MAP, 0),
    rawKeepWarm ? 1 : 0,
    nullableUint(own(row, 'extListeners'), MAX_COUNT),
  ];
}

export function encodeSwTuple(row) {
  if (Array.isArray(row)) {
    if (own(row, 'length') !== 15) return null;
    const at = own(row, 0);
    if (!isValidTime(at)) return null;
    return [
      at,
      clampUint(own(row, 1), MAX_PERF_COUNT),
      nullableUint(own(row, 2), MAX_COUNT),
      nullableUint(own(row, 3), MAX_COUNT),
      clampUint(own(row, 4), MAX_BYTES),
      clampUint(own(row, 5), 10_000),
      clampUint(own(row, 6), 10_000),
      clampUint(own(row, 7), 10_000),
      clampUint(own(row, 8), 10_000),
      clampUint(own(row, 9), MAX_PERF_COUNT),
      clampUint(own(row, 10), MAX_PERF_COUNT),
      clampUint(own(row, 11), MAX_PERF_COUNT),
      clampUint(own(row, 12), MAX_COUNT),
      clampUint(own(row, 13), MAX_PERF_COUNT),
      clampUint(own(row, 14), MAX_COUNT),
    ];
  }
  if (!record(row)) return null;
  const at = own(row, 'at');
  if (!isValidTime(at)) return null;
  return [
    at,
    clampUint(own(row, 'uptimeSec'), MAX_PERF_COUNT),
    nullableUint(own(row, 'heapUsedMb'), MAX_COUNT),
    nullableUint(own(row, 'heapTotalMb'), MAX_COUNT),
    clampUint(own(row, 'storageKb'), MAX_BYTES),
    clampUint(own(row, 'activeTabs'), 10_000),
    clampUint(own(row, 'enabledTabs'), 10_000),
    clampUint(own(row, 'kwDesired'), 10_000),
    clampUint(own(row, 'kwActive'), 10_000),
    clampUint(own(row, 'execScriptD'), MAX_PERF_COUNT),
    clampUint(own(row, 'execErrD'), MAX_PERF_COUNT),
    clampUint(own(row, 'execMaxMs'), MAX_PERF_COUNT),
    clampUint(own(row, 'transactPeak'), MAX_COUNT),
    clampUint(own(row, 'lockWaitMaxMs'), MAX_PERF_COUNT),
    clampUint(own(row, 'mapEntriesTotal'), MAX_COUNT),
  ];
}

export function encodeMemoryEventTuple(row) {
  if (Array.isArray(row)) {
    if (own(row, 'length') !== 8) return null;
    const at = own(row, 0);
    if (!isValidTime(at)) return null;
    return [
      at,
      resolveEnumCode(own(row, 1), MEMORY_EVENT_KIND_MAP, 0),
      clampUint(own(row, 2), 1023),
      resolveEnumCode(own(row, 3), TARGET_CODE_MAP, 0),
      nullableUint(own(row, 4), MAX_COUNT),
      nullableUint(own(row, 5), MAX_COUNT),
      nullableUint(own(row, 6), MAX_DOM_NODES),
      resolveEnumCode(own(row, 7), MEMORY_ACTION_CODE_MAP, 0),
    ];
  }
  if (!record(row)) return null;
  const at = own(row, 'at');
  if (!isValidTime(at)) return null;
  const rawKind = own(row, 'kindCode') ?? own(row, 'kind');
  const rawTarget = own(row, 'targetCode') ?? own(row, 'targetKind');
  const rawAction = own(row, 'actionCode') ?? own(row, 'action');
  return [
    at,
    resolveEnumCode(rawKind, MEMORY_EVENT_KIND_MAP, 0),
    clampUint(own(row, 'slotIdx'), 1023),
    resolveEnumCode(rawTarget, TARGET_CODE_MAP, 0),
    nullableUint(own(row, 'heapUsedMb'), MAX_COUNT),
    nullableUint(own(row, 'heapLimitMb'), MAX_COUNT),
    nullableUint(own(row, 'domNodes'), MAX_DOM_NODES),
    resolveEnumCode(rawAction, MEMORY_ACTION_CODE_MAP, 0),
  ];
}

function encodeHourlyTuple(row) {
  if (!Array.isArray(row) || own(row, 'length') !== 16) return null;
  const hourMs = own(row, 0);
  if (!isValidTime(hourMs)) return null;
  return [
    hourMs,
    clampUint(own(row, 1), MAX_COUNT),
    nullableUint(own(row, 2), MAX_COUNT),
    nullableUint(own(row, 3), MAX_COUNT),
    nullableUint(own(row, 4), MAX_COUNT),
    nullableUint(own(row, 5), MAX_DOM_NODES),
    clampUint(own(row, 6), MAX_PERF_COUNT),
    clampUint(own(row, 7), MAX_PERF_COUNT),
    clampUint(own(row, 8), MAX_PERF_COUNT),
    clampUint(own(row, 9), MAX_PERF_COUNT),
    clampUint(own(row, 10), MAX_PERF_COUNT),
    clampUint(own(row, 11), MAX_PERF_COUNT),
    clampUint(own(row, 12), MAX_PERF_COUNT),
    clampUint(own(row, 13), MAX_PERF_COUNT),
    clampUint(own(row, 14), MAX_PERF_COUNT),
    clampUint(own(row, 15), MAX_BYTES),
  ];
}

function sanitizeTupleList(raw, encode, limit) {
  if (!Array.isArray(raw)) return [];
  const length = own(raw, 'length') ?? 0;
  const out = [];
  for (let index = 0; index < length; index++) {
    const tuple = encode(own(raw, index));
    if (tuple) out.push(tuple);
  }
  return out.length > limit ? out.slice(-limit) : out;
}

export function sanitizePerfTimeline(raw) {
  return sanitizeTupleList(raw, encodePerfTuple, PERF_TIMELINE_LIMIT);
}

export function sanitizeSwTimeline(raw) {
  return sanitizeTupleList(raw, encodeSwTuple, SW_TIMELINE_LIMIT);
}

export function sanitizePerfHourly(raw) {
  return sanitizeTupleList(raw, encodeHourlyTuple, PERF_HOURLY_LIMIT);
}

export function sanitizeMemoryEvents(raw) {
  return sanitizeTupleList(raw, encodeMemoryEventTuple, MEMORY_EVENTS_LIMIT);
}

export function sanitizePerfLatestSummary(raw) {
  if (!record(raw)) return null;
  const updatedAt = own(raw, 'updatedAt');
  const rawSample = own(raw, 'sample');
  if (!isValidTime(updatedAt) || !record(rawSample)) return null;
  const sample = {};
  for (const key of PAGE_PERF_KEYS) {
    const value = own(rawSample, key);
    if (!Number.isSafeInteger(value) || value < 0) return null;
    sample[key] = Math.min(MAX_PERF_COUNT, value);
  }
  for (const key of PAGE_PERF_OPTIONAL_KEYS) {
    const value = own(rawSample, key);
    if (Number.isSafeInteger(value) && value >= 0) {
      sample[key] = Math.min(MAX_COUNT, value);
    }
  }
  return { updatedAt, sample };
}

export function updatePerfHourly(buckets, now = Date.now(), patch = {}) {
  const list = sanitizePerfHourly(buckets);
  if (!isValidTime(now)) return list;
  const hourMs = Math.floor(now / HOUR_MS) * HOUR_MS;
  let bucket = list.find(item => item[0] === hourMs);
  if (!bucket) {
    bucket = [hourMs, 0, null, null, null, null, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    list.push(bucket);
    list.sort((a, b) => a[0] - b[0]);
  }
  if (record(patch)) {
    const heapUsedMb = nullableUint(own(patch, 'heapUsedMb'), MAX_COUNT);
    const domNodes = nullableUint(own(patch, 'domNodes'), MAX_DOM_NODES);
    const rawSamples = own(patch, 'samples');
    const samplesDelta = rawSamples !== undefined
      ? clampUint(rawSamples, MAX_COUNT)
      : (heapUsedMb !== null || domNodes !== null ? 1 : 0);
    bucket[1] = Math.min(MAX_COUNT, bucket[1] + samplesDelta);
    if (heapUsedMb !== null) {
      bucket[2] = bucket[2] === null ? heapUsedMb : Math.min(bucket[2], heapUsedMb);
      bucket[4] = bucket[4] === null ? heapUsedMb : Math.max(bucket[4], heapUsedMb);
      if (bucket[3] === null) {
        bucket[3] = heapUsedMb;
      } else {
        // Bounded incremental running mean (not exact median) to keep hourly buckets O(1) memory.
        const denom = Math.max(2, bucket[1]);
        const nextMean = Math.round(bucket[3] + (heapUsedMb - bucket[3]) / denom);
        bucket[3] = Math.min(bucket[4], Math.max(bucket[2], nextMean));
      }
    }
    if (domNodes !== null) {
      bucket[5] = bucket[5] === null ? domNodes : Math.max(bucket[5], domNodes);
    }
    const counterFields = [
      [6, 'ltSum'],
      [7, 'sends'],
      [8, 'failures'],
      [9, 'timeouts'],
      [10, 'discards'],
      [11, 'freezes'],
      [12, 'memWarns'],
      [13, 'memReloads'],
      [14, 'swBoots'],
    ];
    for (const [index, key] of counterFields) {
      const delta = clampUint(own(patch, key), MAX_PERF_COUNT);
      if (delta > 0) bucket[index] = Math.min(MAX_PERF_COUNT, bucket[index] + delta);
    }
    const storageKb = clampUint(own(patch, 'storageKbMax') ?? own(patch, 'storageKb'), MAX_BYTES);
    if (storageKb > bucket[15]) bucket[15] = storageKb;
  }
  return list.length > PERF_HOURLY_LIMIT ? list.slice(-PERF_HOURLY_LIMIT) : list;
}

const utf8Encoder = typeof TextEncoder === 'function' ? new TextEncoder() : null;

function fallbackUtf8Bytes(text) {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { bytes += 4; i++; }
      else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

export function estimateJsonBytes(value) {
  let json;
  try { json = JSON.stringify(value); }
  catch { return 0; }
  if (typeof json !== 'string') return 0;
  if (utf8Encoder) return utf8Encoder.encode(json).byteLength;
  return fallbackUtf8Bytes(json);
}

export function planQuotaShed(input = {}) {
  const src = record(input) ? input : null;
  const totalBytes = clampUint(own(src, 'totalBytes'), Number.MAX_SAFE_INTEGER);
  const telemetryBytes = clampUint(own(src, 'telemetryBytes'), Number.MAX_SAFE_INTEGER);
  const logsCount = clampUint(own(src, 'logsCount'), MAX_PERF_COUNT);
  const deliveriesCount = clampUint(own(src, 'deliveriesCount'), MAX_PERF_COUNT);
  const perfTimelineCount = clampUint(own(src, 'perfTimelineCount'), MAX_PERF_COUNT);
  const totalOver = totalBytes > STORAGE_SHED_TOTAL_BYTES;
  const telemetryOver = telemetryBytes > STORAGE_SHED_TELEMETRY_BYTES;
  if (!totalOver && !telemetryOver) {
    return { shouldShed: false, dropLogs: 0, dropDeliveries: 0, dropPerfTimeline: 0 };
  }
  const dropLogs = logsCount > 0 ? Math.max(1, Math.ceil(logsCount * 0.25)) : 0;
  const dropDeliveries = deliveriesCount > 0 ? Math.max(1, Math.ceil(deliveriesCount * 0.25)) : 0;
  const estimatedDropBytes = dropLogs * EST_LOG_BYTES_PER_ROW + dropDeliveries * EST_DELIVERY_BYTES_PER_ROW;
  const stillOverTelemetry = telemetryOver && (telemetryBytes - estimatedDropBytes > STORAGE_SHED_TELEMETRY_BYTES);
  const dropPerfTimeline = stillOverTelemetry && perfTimelineCount > 0
    ? Math.max(1, Math.ceil(perfTimelineCount * 0.25))
    : 0;
  return { shouldShed: true, dropLogs, dropDeliveries, dropPerfTimeline };
}

function minOriginFromTuples(list) {
  let min;
  for (const row of list) {
    if (!Array.isArray(row)) continue;
    const at = own(row, 0);
    if (isValidTime(at)) min = min === undefined ? at : Math.min(min, at);
  }
  return min ?? 0;
}

export function formatTimelineForExport(list, includeTimestamps = false, originMs) {
  if (!Array.isArray(list)) return [];
  const validRows = list.filter(row => Array.isArray(row) && isValidTime(own(row, 0)));
  if (!validRows.length) return [];
  if (includeTimestamps) return validRows.map(row => row.slice());
  const origin = isValidTime(originMs) ? originMs : minOriginFromTuples(validRows);
  return validRows.map(row => {
    const copy = row.slice();
    copy[0] = Math.max(0, Math.round((copy[0] - origin) / 1000));
    return copy;
  });
}

export function formatHourlyForExport(list, includeTimestamps = false, originMs) {
  if (!Array.isArray(list)) return [];
  const validRows = list.filter(row => Array.isArray(row) && isValidTime(own(row, 0)));
  if (!validRows.length) return [];
  if (includeTimestamps) return validRows.map(row => row.slice());
  const origin = isValidTime(originMs) ? originMs : minOriginFromTuples(validRows);
  return validRows.map(row => {
    const copy = row.slice();
    copy[0] = Math.max(0, Math.round((copy[0] - origin) / HOUR_MS));
    return copy;
  });
}
