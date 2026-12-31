import { sanitizeDeliveryDiagnostics, evictionCounts, DELIVERY_LIMIT } from './delivery-diagnostics.js';
import { DECISION_REQUEST_TYPES, DECISION_POLICY_OUTCOMES } from './config.js';
import {
  LOG_LIMIT,
  INCIDENT_LOG_LIMIT,
  INCIDENT_DELIVERY_LIMIT,
  sanitizePerfTimeline,
  sanitizeSwTimeline,
  sanitizePerfHourly,
  sanitizeMemoryEvents,
  sanitizeTelemetryMeta,
  formatTimelineForExport,
  formatHourlyForExport,
} from './telemetry-store.js';
/* @cws-device-start */
import { sanitizeNativeBridgeDiagnostic } from './native-bridge-diagnostics.js';
/* @cws-device-end */

const EVENTS = new Set([
  'started', 'start', 'resumed', 'resume', 'paused', 'pause', 'sent', 'manual-sent', 'busy',
  'draft', 'unknown', 'blocked', 'error', 'restored', 'recovered', 'unconfirmed',
  'reply-complete', 'limit-reached', 'queue-complete', 'marker-reached',
  'target-closed', 'quiet', 'skipped', 'done', 'stopped', 'browser-restored',
  'interrupted', 'cancelled', 'ready', 'replaced', 'scheduler-error', 'timing-diagnostics', 'auto-allowed', 'takeover-replied', 'exception-detected', 'bridge-heal',
  'decision-detected', 'policy-matched', 'action-executed', 'decision-dismissed', 'agent-resumed', 'progress-observed', 'action-executed-but-still-blocked', 'held-human-only',
  'memory-threshold-warn', 'memory-idle-reload', 'memory-reload-skipped', 'keepwarm-acquired', 'keepwarm-released', 'tab-discarded', 'tab-frozen', 'telemetry-shed',
]);
const DIAGNOSTICS = new Set([
  'adapter-result', 'execution-exception', 'execution-timeout', 'no-valid-result', 'existing-draft',
  'composer-changed', 'composer-unstable', 'composer-slow-write', 'chunk-unconfirmed', 'chunk-attachment',
  'chunk-mismatch', 'timing-probe', 'send-not-ready', 'commit-not-dispatched', 'paste-unconfirmed',
  'paste-attachment-unconfirmed', 'receipt-ambiguous', 'receipt-mismatch', 'receipt-timeout', 'document-replaced',
  'unconfirmed-retry', 'auto-allowed-prompt', 'auto-continued-generation', 'auto-retried-error', 'approval-required', 'oauth-required', 'captcha-required',
  'takeover-needed', 'takeover-replied', 'approval-unclickable', 'approval-prompt-replied', 'pre-dispatch-storage', 'agent-paused', 'agent-busy', 'tab-frozen', 'composer-unavailable',
  'manual-pause', 'command-pause', 'user-clear-data', 'limit-reached', 'queue-complete', 'marker-reached',
  'target-replaced', 'session-expired', 'activation-interrupted', 'pause-restored', 'alarm-unavailable',
  'pause-unconfirmed', 'target-closed', 'target-changed', 'task-started', 'task-resumed',
  'browser-session-restored', 'rebound-tab', 'worker-interrupted', 'reply-check-complete', 'unknown-modal', 'oauth-popup', 'native-bridge',
  'bridge-healthy', 'bridge-degraded', 'bridge-unreachable', 'bridge-repaired', 'bridge-repair-failed', 'bridge-paused',
  'decision-required', 'decision-policy-acted', 'decision-still-blocked', 'decision-blocked-safety',
  'decision-detected', 'policy-matched', 'action-executed', 'decision-dismissed', 'agent-resumed', 'progress-observed', 'action-executed-but-still-blocked', 'hold-human-only',
  'lease-waiting', 'wait-deadline-expired', 'wait-page-changed', 'wait-reply-invalid',
  'memory-threshold-warn', 'memory-idle-reload', 'memory-reload-skipped', 'tab-discarded', 'telemetry-shed',
]);
const TARGET_KINDS = new Set(['dot', 'chatgpt', 'gemini', 'claude']);
const RUN_KINDS = new Set(['send', 'takeover-reply', 'reply-check', 'approval-check', 'check']);
const TRIGGERS = new Set(['user', 'command', 'alarm', 'startup', 'rebind', 'observer', 'round', 'initialize', 'tab-removed', 'tab-updated', 'clear-data', 'manual-send']);
const SURFACES = new Set(['modal', 'inline-card', 'assistant-turn', 'page', 'composer']);
const OPTION_KINDS = new Set(['always-allow', 'allow-conversation', 'allow-once', 'allow', 'authorize', 'confirm', 'sign-in', 'close', 'give-control-back', 'return-control', 'done', 'other']);
const REQUEST_TYPES = new Set(DECISION_REQUEST_TYPES);
const POLICY_OUTCOMES = new Set(DECISION_POLICY_OUTCOMES);
const PREWRITE_EXCEPTION_KINDS = new Set(['prewrite-ReferenceError', 'prewrite-TypeError', 'prewrite-RangeError', 'prewrite-DOMException', 'prewrite-SyntaxError', 'prewrite-Error', 'prewrite-OtherError']);
const EVIDENCE_FLAGS = new Set(['role-dialog', 'role-alertdialog', 'aria-modal', 'html-dialog', 'sign-in-card', 'approval-card', 'oauth-text', 'auth-form', 'external-oauth-link', 'session-expired-title', 'captcha-widget', 'turnstile-iframe', 'recaptcha-iframe', 'hcaptcha-iframe', 'no-composer', 'multiple-composers', 'composer-present', 'assistant-busy', 'agent-paused', 'dot-paused-badge', 'takeover-phrase', '2fa-text', 'allow-options', 'close-button', 'inline-oauth', 'popup-oauth', 'suppressed-modal', 'continue-generating', 'generation-error-retry', 'decision-card', 'policy-matched', 'safety-guard', 'still-blocked', 'recovery-dismissed', 'recovery-streaming', 'recovery-progress', 'tool-question', 'auto-allow-off', 'non-routine', 'approval-settling', 'approval-repeated', 'unclickable-routine', 'approval-unclickable-sent', 'approval-handback', 'approval-wait-unspecified', 'prewrite-exception', 'prewrite-stage:boot', 'prewrite-stage:dot-paused', 'prewrite-stage:find-composer', 'prewrite-stage:no-composer-fallback', 'prewrite-stage:post-composer-guards', 'prewrite-stage:approval-scan', 'prewrite-stage:decision-scan', 'prewrite-stage:pre-send', 'prewrite-err:ReferenceError', 'prewrite-err:TypeError', 'prewrite-err:RangeError', 'prewrite-err:DOMException', 'prewrite-err:SyntaxError', 'prewrite-err:Error', 'prewrite-err:OtherError']);
const BOUNDED_DIAG_COUNTS = ['sentCount', 'manualSentCount', 'unknownCount', 'consecutiveTakeoverReplies', 'suppressedCount', 'domWrites', 'textChunks'];
const BOUNDED_DIAG_FLAGS = ['enabled', 'autoAllow', 'autoAllowPromptFallback', 'autoAuthorizeTakeover', 'fullAutoApproval', 'tabBound', 'composerPresent', 'manualReply'];

const validTime = value => Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validMs = value => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER;
function own(value, key) {
  if (value === null || typeof value !== 'object') return undefined;
  try { return Object.getOwnPropertyDescriptor(value, key)?.value; }
  catch { return undefined; }
}

function sanitizeLogCollection(source, limit = LOG_LIMIT) {
  const cap = Number.isSafeInteger(limit) && limit > 0 ? limit : LOG_LIMIT;
  const list = Array.isArray(source) ? source : [];
  const sourceCount = own(list, 'length') ?? 0;
  const output = [];
  for (let index = Math.max(0, sourceCount - cap); index < sourceCount; index++) {
    const item = own(list, index);
    if (!record(item)) continue;
    const at = own(item, 'at');
    const event = own(item, 'event');
    if (!validTime(at) || !EVENTS.has(event)) continue;
    // Free-form messages and unknown fields are deliberately not copied.
    const entry = { at, event };
    const detail = own(item, 'diagnostic');
    const code = own(detail, 'code');
    if (record(detail) && DIAGNOSTICS.has(code)) {
      entry.diagnostic = { code };
      /* @cws-device-start */
      if (code === 'native-bridge') Object.assign(entry.diagnostic, sanitizeNativeBridgeDiagnostic(detail) ?? {});
      /* @cws-device-end */
      const durationMs = own(detail, 'durationMs');
      if (validMs(durationMs)) entry.diagnostic.durationMs = Math.round(Math.max(0, durationMs));
      const stage = own(detail, 'stage');
      const resultChannel = own(detail, 'resultChannel');
      const leaseRenewals = own(detail, 'leaseRenewals');
      if (['page', 'prepare', 'readiness', 'authorization', 'dispatch', 'receipt'].includes(stage)) entry.diagnostic.stage = stage;
      if (['none', 'execute-script', 'extension-message', 'page-readback'].includes(resultChannel)) entry.diagnostic.resultChannel = resultChannel;
      if (Number.isSafeInteger(leaseRenewals) && leaseRenewals >= 0) entry.diagnostic.leaseRenewals = Math.min(1000000, leaseRenewals);
      const targetKind = own(detail, 'targetKind');
      const runKind = own(detail, 'runKind');
      const trigger = own(detail, 'trigger');
      const surface = own(detail, 'surface');
      const optionKind = own(detail, 'optionKind');
      const requestType = own(detail, 'requestType');
      const policyOutcome = own(detail, 'policyOutcome');
      const taskId = own(detail, 'taskId');
      const decisionFingerprint = own(detail, 'decisionFingerprint');
      const optionCount = own(detail, 'optionCount');
      if (TARGET_KINDS.has(targetKind)) entry.diagnostic.targetKind = targetKind;
      if (RUN_KINDS.has(runKind)) entry.diagnostic.runKind = runKind;
      if (TRIGGERS.has(trigger)) entry.diagnostic.trigger = trigger;
      if (SURFACES.has(surface)) entry.diagnostic.surface = surface;
      if (OPTION_KINDS.has(optionKind)) entry.diagnostic.optionKind = optionKind;
      if (REQUEST_TYPES.has(requestType)) entry.diagnostic.requestType = requestType;
      if (POLICY_OUTCOMES.has(policyOutcome)) entry.diagnostic.policyOutcome = policyOutcome;
      const exceptionKind = own(detail, 'exceptionKind');
      if (PREWRITE_EXCEPTION_KINDS.has(exceptionKind)) entry.diagnostic.exceptionKind = exceptionKind;
      if (typeof taskId === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(taskId)) entry.diagnostic.taskId = taskId;
      if (typeof decisionFingerprint === 'string' && /^[0-9a-f]{8}$/.test(decisionFingerprint)) entry.diagnostic.decisionFingerprint = decisionFingerprint;
      if (Number.isSafeInteger(optionCount) && optionCount >= 2 && optionCount <= 4) entry.diagnostic.optionCount = optionCount;
      const rawEvidence = own(detail, 'evidence');
      if (Array.isArray(rawEvidence)) {
        const len = own(rawEvidence, 'length') ?? 0;
        const cleanEvidence = [];
        for (let i = 0; i < len && cleanEvidence.length < 8; i++) {
          const flag = own(rawEvidence, i);
          if (EVIDENCE_FLAGS.has(flag) && !cleanEvidence.includes(flag)) cleanEvidence.push(flag);
        }
        if (cleanEvidence.length) entry.diagnostic.evidence = cleanEvidence;
      }
      const sequence = own(detail, 'sequence');
      if (Number.isSafeInteger(sequence) && sequence >= 1) entry.diagnostic.sequence = sequence;
      for (const key of BOUNDED_DIAG_COUNTS) {
        const val = own(detail, key);
        if (Number.isSafeInteger(val) && val >= 0) entry.diagnostic[key] = Math.min(1000000, val);
      }
      const maxDomWriteMs = own(detail, 'maxDomWriteMs');
      if (validMs(maxDomWriteMs)) entry.diagnostic.maxDomWriteMs = Math.round(Math.max(0, maxDomWriteMs));
      for (const key of BOUNDED_DIAG_FLAGS) {
        const val = own(detail, key);
        if (typeof val === 'boolean') entry.diagnostic[key] = val;
      }
      if (code === 'timing-probe') {
        const kind = own(detail, 'kind');
        const status = own(detail, 'status');
        const firstMs = own(detail, 'firstMs');
        if (['authorization', 'page-timers'].includes(kind)) entry.diagnostic.kind = kind;
        if (['result', 'invalid-result', 'api-rejected', 'watchdog-expired'].includes(status)) entry.diagnostic.status = status;
        if (validMs(firstMs)) entry.diagnostic.firstMs = Math.round(Math.max(0, firstMs));
        for (const key of ['hidden', 'ok', 'allowed']) {
          const value = own(detail, key);
          if (typeof value === 'boolean') entry.diagnostic[key] = value;
        }
      }
    }
    output.push(entry);
  }
  return { sourceCount, entries: output };
}

function sanitizeDeliveryCollection(source, limit = DELIVERY_LIMIT) {
  const cap = Number.isSafeInteger(limit) && limit > 0 ? limit : DELIVERY_LIMIT;
  const list = Array.isArray(source) ? source : [];
  const count = own(list, 'length') ?? 0;
  const retained = [];
  for (let index = count - 1; index >= 0 && retained.length < cap; index--) {
    const value = sanitizeDeliveryDiagnostics(own(list, index));
    if (value) retained.push(value);
  }
  retained.reverse();
  return { count, retained };
}

function sanitizeSummary(raw, includeTimestamps, origin) {
  if (!record(raw)) return null;
  const copyMap = (obj, validator) => {
    const out = {};
    if (!record(obj)) return out;
    for (const key of Object.keys(obj)) {
      if (!validator.has(key)) continue;
      const val = own(obj, key);
      if (Number.isSafeInteger(val) && val >= 0) out[key] = val;
    }
    return out;
  };
  const totalRaw = own(raw, 'totalLogged');
  const firstAt = own(raw, 'firstEventAt');
  const lastAt = own(raw, 'lastEventAt');
  const summary = {
    totalLogged: Number.isSafeInteger(totalRaw) && totalRaw >= 0 ? totalRaw : 0,
    countsByEvent: copyMap(own(raw, 'countsByEvent'), EVENTS),
    countsByCode: copyMap(own(raw, 'countsByCode'), DIAGNOSTICS),
    pauseByCode: copyMap(own(raw, 'pauseByCode'), DIAGNOSTICS),
    exceptionByKind: copyMap(own(raw, 'exceptionByKind'), new Set([...DIAGNOSTICS, ...PREWRITE_EXCEPTION_KINDS])),
  };
  if (validTime(firstAt) && validTime(lastAt) && lastAt >= firstAt) {
    summary.spanMs = lastAt - firstAt;
    if (includeTimestamps) {
      summary.firstEventAt = firstAt;
      summary.lastEventAt = lastAt;
    } else if (origin !== undefined) {
      summary.firstEventElapsedMs = Math.max(0, firstAt - origin);
      summary.lastEventElapsedMs = Math.max(0, lastAt - origin);
    }
  }
  return summary;
}

const PAGE_PERF_KEYS = ['longTasks', 'maxLongTaskMs', 'scanCount', 'scanMsMax', 'scanMsP95'];
const PAGE_PERF_OPTIONAL_KEYS = ['heapUsedMb', 'heapPeakMb'];
function sanitizePagePerf(raw) {
  if (!record(raw)) return null;
  const output = {};
  for (const key of PAGE_PERF_KEYS) {
    const val = own(raw, key);
    if (!Number.isSafeInteger(val) || val < 0) return null;
    output[key] = Math.min(100_000_000, val);
  }
  for (const key of PAGE_PERF_OPTIONAL_KEYS) {
    const val = own(raw, key);
    if (Number.isSafeInteger(val) && val >= 0) {
      output[key] = Math.min(1_000_000, val);
    }
  }
  return output;
}

const BROWSER_FLAVORS = new Set(['chromium', 'chrome', 'edge', 'brave', 'firefox', 'other']);
const VIEWPORT_BUCKETS = new Set(['xs', 'sm', 'md', 'lg', 'xl']);
const DPR_BUCKETS = new Set(['1', '1.5', '2', '3']);

function sanitizeEnvironment(raw) {
  if (!record(raw)) return null;
  const output = {};
  for (const key of ['platform', 'browser', 'language']) {
    const value = own(raw, key);
    if (typeof value === 'string' && value.length > 0 && value.length <= 128 &&
        !/[\x00-\x1f\x7f]/.test(value) && /^[\x20-\x7e]+$/.test(value)) output[key] = value;
  }
  const browserFlavor = own(raw, 'browserFlavor');
  if (typeof browserFlavor === 'string' && BROWSER_FLAVORS.has(browserFlavor)) output.browserFlavor = browserFlavor;
  const browserMajor = own(raw, 'browserMajor');
  if (Number.isSafeInteger(browserMajor) && browserMajor >= 1 && browserMajor <= 999) output.browserMajor = browserMajor;
  const viewportBucket = own(raw, 'viewportBucket');
  if (typeof viewportBucket === 'string' && VIEWPORT_BUCKETS.has(viewportBucket)) output.viewportBucket = viewportBucket;
  const dprBucket = own(raw, 'dprBucket');
  if (typeof dprBucket === 'string' && DPR_BUCKETS.has(dprBucket)) output.dprBucket = dprBucket;
  return Object.keys(output).length ? output : null;
}

function summarizeNativeBridge(entries) {
  const countsByAction = {}, countsByReason = {}, countsByOutcome = {};
  const countsByOperationStatus = {}, countsByFailureStage = {}, countsByPayloadStatus = {};
  let total = 0;
  for (const entry of entries) {
    const diagnostic = entry.diagnostic;
    if (diagnostic?.code !== 'native-bridge') continue;
    total++;
    countsByAction[diagnostic.action] = (countsByAction[diagnostic.action] || 0) + 1;
    countsByReason[diagnostic.reason] = (countsByReason[diagnostic.reason] || 0) + 1;
    countsByOutcome[diagnostic.outcome] = (countsByOutcome[diagnostic.outcome] || 0) + 1;
    if (diagnostic.operationStatus) countsByOperationStatus[diagnostic.operationStatus] = (countsByOperationStatus[diagnostic.operationStatus] || 0) + 1;
    if (diagnostic.failureStage) countsByFailureStage[diagnostic.failureStage] = (countsByFailureStage[diagnostic.failureStage] || 0) + 1;
    if (diagnostic.payloadState?.status) countsByPayloadStatus[diagnostic.payloadState.status] = (countsByPayloadStatus[diagnostic.payloadState.status] || 0) + 1;
  }
  return total ? { total, countsByAction, countsByReason, countsByOutcome,
    ...(Object.keys(countsByOperationStatus).length ? { countsByOperationStatus } : {}),
    ...(Object.keys(countsByFailureStage).length ? { countsByFailureStage } : {}),
    ...(Object.keys(countsByPayloadStatus).length ? { countsByPayloadStatus } : {}) } : null;
}

export async function readExportHealth(session, stored) {
  try {
    return (await session.get('diagnosticsHealth')).diagnosticsHealth || stored;
  } catch {
    // A persisted snapshot cannot establish current health after a session read failure.
    return { writeFailures: stored?.writeFailures, persistence: 'unknown' };
  }
}

export function buildActivityExport(options = {}) {
  const input = record(options) ? options : null;
  const logs = own(input, 'logs');
  const deliveries = own(input, 'deliveries');
  const incidentLogs = own(input, 'incidentLogs');
  const incidentDeliveries = own(input, 'incidentDeliveries');
  const activityStats = own(input, 'activityStats');
  const diagnosticsHealth = own(input, 'diagnosticsHealth');
  const extensionVersion = own(input, 'extensionVersion');
  const environment = sanitizeEnvironment(own(input, 'environment'));
  const pagePerf = sanitizePagePerf(own(input, 'pagePerf'));
  const clock = own(input, 'now');
  const timestamps = own(input, 'includeTimestamps');
  const now = clock === undefined ? Date.now() : clock;
  const includeTimestamps = timestamps === undefined ? false : timestamps;
  if (!validTime(now)) throw new TypeError('Invalid export clock.');
  if (typeof includeTimestamps !== 'boolean') throw new TypeError('Invalid timestamp option.');
  const versionMatch = typeof extensionVersion === 'string'
    ? extensionVersion.match(/^\d{1,5}(?:\.\d{1,5}){2,3}$/u) : null;
  const { sourceCount, entries: output } = sanitizeLogCollection(logs, LOG_LIMIT);
  const { count: deliveryCount, retained } = sanitizeDeliveryCollection(deliveries, DELIVERY_LIMIT);
  const hasIncidentInputs = incidentLogs !== undefined || incidentDeliveries !== undefined;
  const incLogResult = hasIncidentInputs ? sanitizeLogCollection(incidentLogs, INCIDENT_LOG_LIMIT) : null;
  const incDelResult = hasIncidentInputs ? sanitizeDeliveryCollection(incidentDeliveries, INCIDENT_DELIVERY_LIMIT) : null;
  const rawPerfTimeline = own(input, 'perfTimeline');
  const rawSwTimeline = own(input, 'swTimeline');
  const rawPerfHourly = own(input, 'perfHourly');
  const rawMemoryEvents = own(input, 'memoryEvents');
  const rawTelemetryMeta = own(input, 'telemetryMeta');
  const perfTimeline = sanitizePerfTimeline(rawPerfTimeline);
  const swTimeline = sanitizeSwTimeline(rawSwTimeline);
  const perfHourly = sanitizePerfHourly(rawPerfHourly);
  const memoryEvents = sanitizeMemoryEvents(rawMemoryEvents);
  const telemetryMetaBase = sanitizeTelemetryMeta(rawTelemetryMeta);
  const telemetryMeta = telemetryMetaBase && !includeTimestamps
    ? (() => {
        const { swStartedAt, ...rest } = telemetryMetaBase;
        if (swStartedAt > 0 && now >= swStartedAt && rest.swUptimeMs === undefined) {
          rest.swUptimeMs = Math.max(0, now - swStartedAt);
        }
        return rest;
      })()
    : telemetryMetaBase;
  let origin;
  const allTimes = [
    ...output.map(entry => entry.at),
    ...retained.map(entry => entry.startedAt),
    ...(incLogResult ? incLogResult.entries.map(entry => entry.at) : []),
    ...(incDelResult ? incDelResult.retained.map(entry => entry.startedAt) : []),
    ...perfTimeline.map(row => row[0]),
    ...swTimeline.map(row => row[0]),
    ...perfHourly.map(row => row[0]),
    ...memoryEvents.map(row => row[0]),
  ];
  for (const at of allTimes) {
    origin = origin === undefined ? at : Math.min(origin, at);
  }
  const formatLogs = list => includeTimestamps ? list : list.map(({ at, ...entry }) => ({ elapsedMs: at - origin, ...entry }));
  const formatDeliveries = list => includeTimestamps ? list : list.map(({ startedAt, updatedAt, ...entry }) => ({
    ...entry, startedElapsedMs: startedAt - origin, updatedElapsedMs: updatedAt - origin,
  }));
  const health = record(diagnosticsHealth) ? diagnosticsHealth : null;
  const writeFailures = own(health, 'writeFailures');
  const persistence = own(health, 'persistence');
  const coverage = {
    logs: { retained: output.length, omitted: sourceCount - output.length },
    deliveries: { retained: retained.length, omitted: deliveryCount - retained.length,
      activeSnapshots: retained.filter(entry => entry.state === 'running').length },
  };
  const rawTelemetryShed = own(input, 'telemetryShed');
  const shedCount = Math.max(
    Number.isSafeInteger(rawTelemetryShed) && rawTelemetryShed >= 0 ? rawTelemetryShed : 0,
    telemetryMeta?.shedCount ?? 0,
  );
  if (shedCount > 0) coverage.telemetryShed = shedCount;
  const summary = activityStats !== undefined ? sanitizeSummary(activityStats, includeTimestamps, origin) : null;
  // Event counters and the rolling trace buffer have no shared per-send key.
  const sentEvents = summary?.countsByEvent?.sent;
  const sentSnapshots = retained.filter(entry => entry.state === 'sent');
  coverage.deliveryWindow = {
    omittedScope: 'export-input-only',
    atRetentionLimit: retained.length === DELIVERY_LIMIT,
    summarySentEvents: sentEvents ?? null,
    retainedSentSnapshots: sentSnapshots.length,
    retainedConfirmedSnapshots: evictionCounts(null, sentSnapshots).confirmedReceipts,
    historyCoverage: sentEvents > sentSnapshots.length ? 'insufficient-snapshots' : 'unverified',
  };
  const nativeBridge = summarizeNativeBridge(output);
  const evicted = own(input, 'deliveryEvictions');
  if (record(evicted)) {
    coverage.evictedSnapshots = evictionCounts(evicted);
    coverage.retainedSnapshots = evictionCounts(null, retained);
  }
  const exportedPerfTimeline = formatTimelineForExport(perfTimeline, includeTimestamps, origin);
  const exportedSwTimeline = formatTimelineForExport(swTimeline, includeTimestamps, origin);
  const exportedPerfHourly = formatHourlyForExport(perfHourly, includeTimestamps, origin);
  const exportedMemoryEvents = formatTimelineForExport(memoryEvents, includeTimestamps, origin);
  return {
    format: 'agent-continue-activity', version: 8,
    extensionVersion: versionMatch?.[0] === extensionVersion ? extensionVersion : 'unknown',
    timestampMode: includeTimestamps ? 'unix-ms' : 'relative-ms',
    ...(includeTimestamps ? { exportedAt: new Date(now).toISOString() } : {}),
    ...(environment ? { environment } : {}),
    excludedEntries: sourceCount - output.length,
    retention: { logs: LOG_LIMIT, deliveries: DELIVERY_LIMIT, incidentLogs: INCIDENT_LOG_LIMIT, incidentDeliveries: INCIDENT_DELIVERY_LIMIT },
    logs: formatLogs(output),
    deliveries: formatDeliveries(retained),
    ...(hasIncidentInputs ? {
      incidents: {
        logs: formatLogs(incLogResult.entries),
        deliveries: formatDeliveries(incDelResult.retained),
        excludedLogs: incLogResult.sourceCount - incLogResult.entries.length,
        excludedDeliveries: incDelResult.count - incDelResult.retained.length,
      },
    } : {}),
    ...(summary ? { summary } : {}),
    ...(nativeBridge ? { nativeBridge } : {}),
    ...(pagePerf ? { pagePerf } : {}),
    ...(exportedPerfTimeline.length ? { perfTimeline: exportedPerfTimeline } : {}),
    ...(exportedSwTimeline.length ? { swTimeline: exportedSwTimeline } : {}),
    ...(exportedPerfHourly.length ? { perfHourly: exportedPerfHourly } : {}),
    ...(exportedMemoryEvents.length ? { memoryEvents: exportedMemoryEvents } : {}),
    ...(telemetryMeta ? { telemetryMeta } : {}),
    coverage,
    diagnosticsHealth: {
      writeFailures: Number.isSafeInteger(writeFailures) && writeFailures >= 0 ? writeFailures : 0,
      persistence: ['available', 'degraded', 'unknown'].includes(persistence) ? persistence : 'unknown',
    },
  };
}
