import fs from 'node:fs';
import path from 'node:path';
import { sanitizeAuditString } from './mcp-security.mjs';

export const CONTINUITY_STATES = Object.freeze([
  'ready',
  'expected-offline',
  'unobserved',
  'real-fault',
]);

export const DEFAULT_OBSERVATION_MAX_AGE_MS = 35000;

const MAX_RECONCILE_TAIL_BYTES = 65536;
const MAX_JSON_PROBE_BYTES = 2 * 1024 * 1024;
const MAX_STREAM_LINE_BUFFER_BYTES = 256 * 1024;
const MAX_STREAM_PROBE_BYTES = 16 * 1024 * 1024;
const VALID_TASK_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const VALID_SEMVER_RE = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;

const PRIVATE_IPV4_RE = /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}|0\.0\.0\.0)\b/g;
const PRIVATE_IPV6_RE = /\b(?:fe80:[0-9a-f:]+|f[cd][0-9a-f]{2}:[0-9a-f:]+)\b|(?:^|[\s[\("'])::1(?:$|[\s\]\)"':,])/gi;
const WINDOWS_PATH_RE = /\b[A-Za-z]:\\(?:[^\s"',;}{)(]+)?|\\\\[^\s"',;}{)(]+/g;
const POSIX_HOME_PATH_RE = /(?:^|[\s"'=(])(\/(?:Users|home|data|tmp|var|etc|opt|mnt)\/[^\s"',;}{)(]+)/g;

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function safeOwn(obj, key) {
  if (!isPlainObject(obj) || !Object.hasOwn(obj, key)) return undefined;
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  if (!desc || typeof desc.get === 'function') return undefined;
  return desc.value;
}

function sanitizeText(value, maxLen = 180) {
  if (value === null || value === undefined) return '';
  let text = typeof value === 'string'
    ? value
    : (value instanceof Error ? (value.message || 'error') : String(value));
  text = text
    .replace(PRIVATE_IPV4_RE, '[REDACTED_IP]')
    .replace(PRIVATE_IPV6_RE, match => match.replace(/fe80:[0-9a-f:]+|f[cd][0-9a-f]{2}:[0-9a-f:]+|::1/gi, '[REDACTED_IP]'))
    .replace(WINDOWS_PATH_RE, '[REDACTED_PATH]')
    .replace(POSIX_HOME_PATH_RE, (full, p) => full.replace(p, '[REDACTED_PATH]'));
  return sanitizeAuditString(text, maxLen);
}

function sanitizeHostOrIp(value, maxLen = 128) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const cleaned = sanitizeText(value.trim(), maxLen);
  return cleaned || null;
}

function parseTimestampMs(raw) {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function toIsoOrNull(raw) {
  const ms = parseTimestampMs(raw);
  if (ms === null) return null;
  try {
    return new Date(ms).toISOString();
  } catch {
    return null;
  }
}

function hasValidNonEmptyString(val) {
  return typeof val === 'string' && val.trim().length > 0;
}

/**
 * Explain and classify a single subsystem observation into one of the four
 * continuity states: 'ready' | 'expected-offline' | 'unobserved' | 'real-fault'.
 */
export function explainSubsystemState(input) {
  if (!isPlainObject(input) || Object.keys(input).length === 0) {
    return { continuityState: 'unobserved', reason: 'missing_observation' };
  }

  const rawMaxAge = safeOwn(input, 'maxAgeMs');
  const maxAgeMs = typeof rawMaxAge === 'number' && Number.isFinite(rawMaxAge) && rawMaxAge > 0
    ? rawMaxAge
    : DEFAULT_OBSERVATION_MAX_AGE_MS;
  const rawNowMs = safeOwn(input, 'nowMs');
  const nowMs = typeof rawNowMs === 'number' && Number.isFinite(rawNowMs) ? rawNowMs : Date.now();

  const hasAgeMs = Object.hasOwn(input, 'ageMs');
  const hasObservedAt = Object.hasOwn(input, 'observedAt');
  const hasCheckedAt = Object.hasOwn(input, 'checkedAt');
  const hasTimestamp = Object.hasOwn(input, 'timestamp');
  const hasTimeField = hasAgeMs || hasObservedAt || hasCheckedAt || hasTimestamp;

  let ageMs = null;
  if (hasAgeMs) {
    const rawAge = safeOwn(input, 'ageMs');
    ageMs = typeof rawAge === 'number' && Number.isFinite(rawAge) ? rawAge : null;
  } else if (hasTimeField) {
    const rawTime = hasObservedAt
      ? safeOwn(input, 'observedAt')
      : (hasCheckedAt ? safeOwn(input, 'checkedAt') : safeOwn(input, 'timestamp'));
    const tsMs = parseTimestampMs(rawTime);
    if (tsMs !== null) ageMs = nowMs - tsMs;
  }

  const stale = safeOwn(input, 'stale') === true || (hasTimeField && (ageMs === null || ageMs < 0 || ageMs > maxAgeMs));

  // 1. Active faults, corruption, traffic hijack, and lifecycle leaks always dominate.
  if (safeOwn(input, 'portFileLivePid') === true && safeOwn(input, 'daemonReachable') === false) {
    return { continuityState: 'real-fault', reason: 'port_file_live_pid_daemon_unreachable' };
  }
  const portFile = safeOwn(input, 'portFile');
  if (isPlainObject(portFile) && safeOwn(portFile, 'livePid') === true && safeOwn(portFile, 'reachable') === false) {
    return { continuityState: 'real-fault', reason: 'port_file_live_pid_daemon_unreachable' };
  }
  if (safeOwn(input, 'defaultRouteUsesEasyConnect') === true) {
    return { continuityState: 'real-fault', reason: 'easyconnect_default_route_hijack' };
  }
  if (safeOwn(input, 'corruptPolicy') === true || safeOwn(input, 'policyCorrupt') === true) {
    return { continuityState: 'real-fault', reason: 'corrupt_policy' };
  }
  if (safeOwn(input, 'corruptPointer') === true || safeOwn(input, 'pointerCorrupt') === true) {
    return { continuityState: 'real-fault', reason: 'corrupt_pointer' };
  }
  if (safeOwn(input, 'registryInvalid') === true) {
    return { continuityState: 'real-fault', reason: 'corrupt_registry' };
  }
  if (safeOwn(input, 'bindingConflict') === true || safeOwn(input, 'localBindingMatches') === false) {
    return { continuityState: 'real-fault', reason: 'binding_conflict' };
  }
  if (safeOwn(input, 'tunnelError') === true || hasValidNonEmptyString(safeOwn(input, 'tunnelError'))) {
    return { continuityState: 'real-fault', reason: 'tunnel_error' };
  }
  if (safeOwn(input, 'relayError') === true || hasValidNonEmptyString(safeOwn(input, 'relayError'))) {
    return { continuityState: 'real-fault', reason: 'relay_error' };
  }
  if (safeOwn(input, 'fault') === true || hasValidNonEmptyString(safeOwn(input, 'fault')) ||
      safeOwn(input, 'error') === true || hasValidNonEmptyString(safeOwn(input, 'error')) ||
      safeOwn(input, 'error') instanceof Error) {
    return { continuityState: 'real-fault', reason: 'subsystem_error' };
  }
  if (safeOwn(input, 'overrunDetected') === true || safeOwn(input, 'budgetExceeded') === true) {
    return { continuityState: 'real-fault', reason: 'colab_budget_exceeded' };
  }
  if (safeOwn(input, 'unreleasedLeak') === true || safeOwn(input, 'leakDetected') === true) {
    return { continuityState: 'real-fault', reason: 'colab_unreleased_leak' };
  }
  if (safeOwn(input, 'rolledBack') === true) {
    return { continuityState: 'real-fault', reason: 'easyconnect_reconcile_rolled_back' };
  }
  const httpStatus = safeOwn(input, 'httpStatus');
  if (safeOwn(input, 'truncated') === true || (Number.isInteger(httpStatus) && httpStatus >= 400)) {
    return { continuityState: 'real-fault', reason: 'endpoint_stream_fault' };
  }
  if (safeOwn(input, 'ambiguous') === true) {
    return { continuityState: 'real-fault', reason: 'ambiguous_process' };
  }
  if (safeOwn(input, 'pollOverdue') === true || safeOwn(input, 'pollRetrying') === true) {
    return { continuityState: 'real-fault', reason: 'tunnel_poll_degraded' };
  }
  const state = safeOwn(input, 'state');
  const explicitState = safeOwn(input, 'continuityState');
  if (explicitState === 'real-fault' || state === 'real-fault' ||
      state === 'budget-exceeded' || state === 'unreleased-leak') {
    return { continuityState: 'real-fault', reason: typeof state === 'string' ? state : 'explicit_fault' };
  }

  const securityObj = safeOwn(input, 'security');
  const paused = safeOwn(input, 'paused') === true ||
    safeOwn(input, 'killSwitchPaused') === true ||
    (isPlainObject(securityObj) && safeOwn(securityObj, 'paused') === true);
  const profileHold = safeOwn(input, 'profileHold') ?? safeOwn(input, 'autoRecoveryHold') ?? safeOwn(input, 'hold');
  const quietHours = safeOwn(input, 'quietHours') === true || safeOwn(input, 'inQuietHours') === true;
  const vpnIntentional = safeOwn(input, 'vpnIntentionallyDisconnected') === true ||
    safeOwn(input, 'intentionalDisconnect') === true ||
    safeOwn(input, 'vpnExpectedOffline') === true ||
    safeOwn(input, 'expectedOffline') === true ||
    safeOwn(input, 'reconcileState') === 'Offline' ||
    state === 'Offline' ||
    explicitState === 'expected-offline';

  if (safeOwn(input, 'vpnRequired') === true && safeOwn(input, 'vpnConnected') === false && !vpnIntentional) {
    return { continuityState: 'real-fault', reason: 'required_vpn_disconnected' };
  }

  // 2. Expected-offline conditions (never misclassified as real-fault).
  if (paused) return { continuityState: 'expected-offline', reason: 'kill_switch_paused' };
  if (profileHold === 'profile_changed' || profileHold === 'pause_recorded') {
    return { continuityState: 'expected-offline', reason: profileHold };
  }
  if (quietHours) return { continuityState: 'expected-offline', reason: 'quiet_hours' };
  if (vpnIntentional) return { continuityState: 'expected-offline', reason: 'vpn_intentionally_disconnected' };

  // 3. Unobserved / stale / optional-not-configured.
  if (safeOwn(input, 'configured') === false || safeOwn(input, 'notConfigured') === true ||
      safeOwn(input, 'enabled') === false ||
      (safeOwn(input, 'optional') === true && safeOwn(input, 'configured') !== true)) {
    return { continuityState: 'unobserved', reason: 'component_not_configured' };
  }
  if (safeOwn(input, 'observed') === false || safeOwn(input, 'tested') === false ||
      safeOwn(input, 'neverTested') === true || explicitState === 'unobserved' || state === 'unobserved') {
    return { continuityState: 'unobserved', reason: 'never_observed' };
  }
  if (stale) {
    return { continuityState: 'unobserved', reason: 'observation_stale' };
  }

  // 4. Fresh negative health indicators without expected-offline reason -> real-fault.
  const ready = safeOwn(input, 'ready');
  const healthy = safeOwn(input, 'healthy');
  const reachable = safeOwn(input, 'reachable');
  const ok = safeOwn(input, 'ok');
  const verified = safeOwn(input, 'verified');
  if (ready === false || healthy === false || reachable === false || ok === false || verified === false) {
    return { continuityState: 'real-fault', reason: 'unhealthy_status' };
  }
  if (safeOwn(input, 'vpnConnected') === false && safeOwn(input, 'vpnIntentionallyDisconnected') === false) {
    return { continuityState: 'real-fault', reason: 'vpn_unexpectedly_disconnected' };
  }

  // 5. Fresh positive verification -> ready.
  if (ready === true || healthy === true || reachable === true || ok === true || verified === true ||
      explicitState === 'ready' ||
      ['ready', 'VerifiedSplit', 'completed-within-budget', 'running-within-budget', 'connected'].includes(state)) {
    return { continuityState: 'ready', reason: 'verified_healthy' };
  }

  return { continuityState: 'unobserved', reason: 'insufficient_evidence' };
}

export function classifySubsystemState(input) {
  return explainSubsystemState(input).continuityState;
}

/**
 * Validate a budgeted Colab/GPU task lifecycle receipt without trusting
 * malformed numbers or allowing post-completion unreleased runtimes.
 */
export function validateColabTaskReceipt(receipt, options = {}) {
  const emptyResult = (issues = ['receipt_missing']) => ({
    ok: false,
    state: 'unobserved',
    continuityState: 'unobserved',
    issues,
    taskId: null,
    budgetUnitsMax: null,
    budgetUnitsUsed: null,
    budgetRemainingUnits: null,
    idleTimeoutMinutes: null,
    startedAt: null,
    endedAt: null,
    releaseConfirmed: null,
    overrunDetected: null,
  });

  if (!isPlainObject(receipt) || Object.keys(receipt).length === 0) {
    return emptyResult(['receipt_missing']);
  }

  const issues = [];
  const rawTaskId = safeOwn(receipt, 'taskId');
  const taskIdValid = typeof rawTaskId === 'string' && VALID_TASK_ID_RE.test(rawTaskId.trim());
  const taskId = taskIdValid ? rawTaskId.trim() : null;
  if (!taskIdValid) issues.push('invalid_task_id');

  const rawMax = safeOwn(receipt, 'budgetUnitsMax');
  const maxValid = typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax > 0;
  if (!maxValid) issues.push('invalid_budget_units_max');

  const rawUsed = safeOwn(receipt, 'budgetUnitsUsed');
  const usedValid = typeof rawUsed === 'number' && Number.isFinite(rawUsed) && rawUsed >= 0;
  if (!usedValid) issues.push('invalid_budget_units_used');

  const rawIdle = safeOwn(receipt, 'idleTimeoutMinutes');
  const idleValid = typeof rawIdle === 'number' && Number.isFinite(rawIdle) && rawIdle > 0;
  if (!idleValid) issues.push('invalid_idle_timeout_minutes');

  const rawStartedAt = safeOwn(receipt, 'startedAt');
  const startedMs = parseTimestampMs(rawStartedAt);
  const startedAt = toIsoOrNull(rawStartedAt);
  if (startedMs === null) issues.push('invalid_started_at');

  const hasEndedAt = Object.hasOwn(receipt, 'endedAt') &&
    safeOwn(receipt, 'endedAt') !== null &&
    safeOwn(receipt, 'endedAt') !== undefined;
  const rawEndedAt = safeOwn(receipt, 'endedAt');
  const endedMs = hasEndedAt ? parseTimestampMs(rawEndedAt) : null;
  const endedAt = hasEndedAt ? toIsoOrNull(rawEndedAt) : null;
  if (hasEndedAt && (endedMs === null || (startedMs !== null && endedMs < startedMs))) {
    issues.push('invalid_ended_at');
  }

  const rawRelease = safeOwn(receipt, 'releaseConfirmed');
  const releaseValid = typeof rawRelease === 'boolean';
  const releaseConfirmed = releaseValid ? rawRelease : null;
  if (Object.hasOwn(receipt, 'releaseConfirmed') && !releaseValid &&
      rawRelease !== null && rawRelease !== undefined) {
    issues.push('invalid_release_confirmed');
  }

  const hasOverrunProp = Object.hasOwn(receipt, 'overrunDetected') &&
    safeOwn(receipt, 'overrunDetected') !== undefined &&
    safeOwn(receipt, 'overrunDetected') !== null;
  const rawOverrun = safeOwn(receipt, 'overrunDetected');
  const overrunValid = !hasOverrunProp || typeof rawOverrun === 'boolean';
  const overrunDetected = typeof rawOverrun === 'boolean' ? rawOverrun : (hasOverrunProp ? null : false);
  if (!overrunValid) issues.push('invalid_overrun_detected');

  const budgetExceededByUsage = maxValid && usedValid && rawUsed > rawMax;
  const budgetExceeded = rawOverrun === true || budgetExceededByUsage;
  if (rawOverrun === true) issues.push('overrun_detected');
  if (budgetExceededByUsage) issues.push('budget_exceeded');

  const endedValid = hasEndedAt && endedMs !== null && (startedMs === null || endedMs >= startedMs);
  const explicitLeakFlag = safeOwn(receipt, 'unreleasedLeak') === true ||
    safeOwn(receipt, 'leakDetected') === true ||
    safeOwn(receipt, 'idleTimeoutExceeded') === true;
  let idleTimeoutExceeded = safeOwn(receipt, 'idleTimeoutExceeded') === true;
  if (!hasEndedAt && idleValid && typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs)) {
    const activityMs = parseTimestampMs(safeOwn(receipt, 'lastActivityAt'));
    if (activityMs !== null && (options.nowMs - activityMs) > rawIdle * 60000) {
      idleTimeoutExceeded = true;
    }
  }
  const unreleasedAfterEnd = endedValid && rawRelease !== true;
  if (unreleasedAfterEnd) issues.push('release_not_confirmed');
  if (explicitLeakFlag || idleTimeoutExceeded) {
    if (!issues.includes('idle_timeout_exceeded') && idleTimeoutExceeded) issues.push('idle_timeout_exceeded');
    if (!unreleasedAfterEnd && !idleTimeoutExceeded) issues.push('unreleased_leak');
  }
  if (!hasEndedAt && rawRelease === true) {
    issues.push('ended_at_missing_for_released_task');
  }

  const budgetRemainingUnits = maxValid && usedValid
    ? Math.max(0, Number((rawMax - rawUsed).toFixed(6)))
    : null;

  let state;
  let continuityState;
  if (budgetExceeded) {
    state = 'budget-exceeded';
    continuityState = 'real-fault';
  } else if (unreleasedAfterEnd || explicitLeakFlag || idleTimeoutExceeded) {
    state = 'unreleased-leak';
    continuityState = 'real-fault';
  } else if (issues.length > 0 || !taskIdValid || !maxValid || !usedValid || !idleValid || startedMs === null) {
    state = 'unobserved';
    continuityState = 'unobserved';
  } else if (endedValid && rawRelease === true) {
    state = 'completed-within-budget';
    continuityState = 'ready';
  } else {
    state = 'running-within-budget';
    continuityState = 'ready';
  }

  return {
    ok: state === 'completed-within-budget' || state === 'running-within-budget',
    state,
    continuityState,
    issues: [...new Set(issues)],
    taskId,
    budgetUnitsMax: maxValid ? rawMax : null,
    budgetUnitsUsed: usedValid ? rawUsed : null,
    budgetRemainingUnits,
    idleTimeoutMinutes: idleValid ? rawIdle : null,
    startedAt,
    endedAt,
    releaseConfirmed,
    overrunDetected,
  };
}

/**
 * Read-only streaming completion probe consuming SSE or chunked HTTP responses
 * through clean EOF or an explicit [DONE] marker. Zero hardcoded endpoints.
 */
export async function verifyStreamingEndpointCompletion(options = {}) {
  const startedAt = Date.now();
  const rawUrl = options?.url;
  const fetchImpl = typeof options?.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch;
  const timeoutMs = typeof options?.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : 15000;

  const baseResult = {
    ok: false,
    continuityState: 'unobserved',
    reason: 'endpoint_url_not_configured',
    httpStatus: null,
    doneMarkerSeen: false,
    cleanEof: false,
    chunks: 0,
    bytes: 0,
    durationMs: 0,
  };

  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return baseResult;
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl.trim());
  } catch {
    return { ...baseResult, continuityState: 'real-fault', reason: 'invalid_endpoint_url' };
  }
  if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
    return { ...baseResult, continuityState: 'real-fault', reason: 'invalid_endpoint_protocol' };
  }
  if (typeof fetchImpl !== 'function') {
    return { ...baseResult, continuityState: 'real-fault', reason: 'fetch_unavailable' };
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('stream_probe_timeout'));
  }, timeoutMs);
  timer.unref?.();

  let res = null;
  let chunks = 0;
  let bytes = 0;
  let doneMarkerSeen = false;
  let terminalEventSeen = false;
  let cleanEof = false;

  const scanLine = line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (trimmed === 'data: [DONE]' || trimmed === 'data:[DONE]' || trimmed === '[DONE]') {
      doneMarkerSeen = true;
    } else if (/^event:\s*(?:response\.completed|message_stop)\s*$/i.test(trimmed)) {
      terminalEventSeen = true;
    } else if (trimmed.startsWith('data:')) {
      const payload = trimmed.slice(5).trim();
      if (payload === '[DONE]') {
        doneMarkerSeen = true;
      } else if (payload.startsWith('{') && payload.endsWith('}')) {
        try {
          const parsed = JSON.parse(payload);
          if (parsed?.type === 'response.completed' || parsed?.type === 'message_stop') {
            terminalEventSeen = true;
          }
        } catch {
          // Ignore non-JSON or partial event data lines here.
        }
      }
    }
  };

  try {
    const fetchOpts = {
      method: typeof options.method === 'string' && options.method.trim() ? options.method.trim().toUpperCase() : 'GET',
      signal: controller.signal,
    };
    if (options.headers && typeof options.headers === 'object') {
      fetchOpts.headers = options.headers;
    }
    if (options.body !== undefined) {
      fetchOpts.body = options.body;
    }

    res = await fetchImpl(parsedUrl.toString(), fetchOpts);
    if (!res || typeof res.ok !== 'boolean') {
      return {
        ...baseResult,
        continuityState: 'real-fault',
        reason: 'invalid_http_response',
        durationMs: Date.now() - startedAt,
      };
    }

    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      return {
        ...baseResult,
        continuityState: 'real-fault',
        reason: `http_status_${res.status || 'error'}`,
        httpStatus: res.status ?? null,
        durationMs: Date.now() - startedAt,
      };
    }

    const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
    const contentEncoding = String(res.headers?.get?.('content-encoding') || '').toLowerCase();
    const rawContentLen = res.headers?.get?.('content-length');
    const expectedLength = (!contentEncoding && typeof rawContentLen === 'string' && /^\d+$/.test(rawContentLen.trim()))
      ? Number(rawContentLen.trim())
      : null;
    if (expectedLength !== null && expectedLength > MAX_STREAM_PROBE_BYTES) {
      await res.body?.cancel?.().catch(() => {});
      return {
        ...baseResult,
        continuityState: 'real-fault',
        reason: 'stream_probe_limit_exceeded',
        httpStatus: res.status ?? 200,
        durationMs: Date.now() - startedAt,
      };
    }
    const isSse = contentType.includes('text/event-stream');
    const isJson = contentType.includes('application/json');
    const requireDoneMarker = typeof options.requireDoneMarker === 'boolean'
      ? options.requireDoneMarker
      : isSse;

    const decoder = new TextDecoder('utf-8', { stream: true });
    let lineBuffer = '';
    const jsonChunks = [];
    let jsonBytes = 0;
    let streamAbortReason = null;

    const processChunk = rawChunk => {
      const buf = rawChunk instanceof Uint8Array
        ? rawChunk
        : Buffer.from(typeof rawChunk === 'string' ? rawChunk : String(rawChunk ?? ''), 'utf8');
      chunks += 1;
      bytes += buf.byteLength;
      if (bytes > MAX_STREAM_PROBE_BYTES) {
        streamAbortReason = 'stream_probe_limit_exceeded';
        return;
      }
      const text = decoder.decode(buf, { stream: true });
      if (isJson && jsonBytes < MAX_JSON_PROBE_BYTES) {
        jsonChunks.push(text);
        jsonBytes += text.length;
      }
      lineBuffer += text;
      const lines = lineBuffer.split(/\r?\n/);
      lineBuffer = lines.pop() ?? '';
      if (lineBuffer.length > MAX_STREAM_LINE_BUFFER_BYTES ||
          lines.some(line => line.length > MAX_STREAM_LINE_BUFFER_BYTES)) {
        streamAbortReason = 'stream_line_too_long';
        return;
      }
      for (const line of lines) scanLine(line);
    };

    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            cleanEof = true;
            break;
          }
          if (value !== undefined) {
            processChunk(value);
          }
          if (streamAbortReason || doneMarkerSeen) {
            await reader.cancel().catch(() => {});
            break;
          }
        }
      } catch (streamErr) {
        await reader.cancel().catch(() => {});
        throw streamErr;
      } finally {
        try { reader.releaseLock?.(); } catch { /* ignore */ }
      }
    } else if (res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
      for await (const chunk of res.body) {
        processChunk(chunk);
        if (streamAbortReason || doneMarkerSeen) break;
      }
      if (!doneMarkerSeen && !streamAbortReason) cleanEof = true;
    } else if (typeof res.text === 'function') {
      const bodyText = await res.text();
      if (bodyText) {
        if (Buffer.byteLength(bodyText, 'utf8') > MAX_STREAM_PROBE_BYTES) {
          bytes = Buffer.byteLength(bodyText, 'utf8');
          streamAbortReason = 'stream_probe_limit_exceeded';
        } else {
          processChunk(bodyText);
        }
      }
      if (!streamAbortReason) cleanEof = true;
    } else {
      cleanEof = true;
    }

    if (streamAbortReason) {
      return {
        ok: false,
        continuityState: 'real-fault',
        reason: streamAbortReason,
        httpStatus: res.status ?? 200,
        doneMarkerSeen,
        cleanEof: false,
        chunks,
        bytes,
        durationMs: Date.now() - startedAt,
      };
    }

    const tail = decoder.decode();
    if (tail) {
      if (isJson && jsonBytes < MAX_JSON_PROBE_BYTES) jsonChunks.push(tail);
      lineBuffer += tail;
    }
    if (lineBuffer.length > MAX_STREAM_LINE_BUFFER_BYTES) {
      return {
        ok: false,
        continuityState: 'real-fault',
        reason: 'stream_line_too_long',
        httpStatus: res.status ?? 200,
        doneMarkerSeen,
        cleanEof: false,
        chunks,
        bytes,
        durationMs: Date.now() - startedAt,
      };
    }
    if (lineBuffer) {
      for (const line of lineBuffer.split(/\r?\n/)) scanLine(line);
    }

    if (cleanEof && expectedLength !== null && bytes !== expectedLength) {
      return {
        ok: false,
        continuityState: 'real-fault',
        reason: 'content_length_mismatch',
        httpStatus: res.status ?? 200,
        doneMarkerSeen,
        cleanEof: false,
        chunks,
        bytes,
        durationMs: Date.now() - startedAt,
      };
    }

    if (requireDoneMarker && !doneMarkerSeen && !terminalEventSeen) {
      return {
        ok: false,
        continuityState: 'real-fault',
        reason: bytes === 0 ? 'empty_sse_stream' : 'sse_missing_done_marker',
        httpStatus: res.status ?? 200,
        doneMarkerSeen: false,
        cleanEof,
        chunks,
        bytes,
        durationMs: Date.now() - startedAt,
      };
    }

    if (isJson && res.status !== 204) {
      const jsonText = jsonChunks.join('').trim();
      if (!jsonText) {
        return {
          ok: false,
          continuityState: 'real-fault',
          reason: 'empty_json_response',
          httpStatus: res.status ?? 200,
          doneMarkerSeen,
          cleanEof,
          chunks,
          bytes,
          durationMs: Date.now() - startedAt,
        };
      }
      if (jsonBytes < MAX_JSON_PROBE_BYTES) {
        try {
          JSON.parse(jsonText);
        } catch {
          return {
            ok: false,
            continuityState: 'real-fault',
            reason: 'truncated_json_response',
            httpStatus: res.status ?? 200,
            doneMarkerSeen,
            cleanEof,
            chunks,
            bytes,
            durationMs: Date.now() - startedAt,
          };
        }
      }
    }

    return {
      ok: true,
      continuityState: 'ready',
      reason: doneMarkerSeen || terminalEventSeen ? 'stream_completed_done' : 'stream_completed_eof',
      httpStatus: res.status ?? 200,
      doneMarkerSeen,
      cleanEof,
      chunks,
      bytes,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    const reason = timedOut || err?.name === 'TimeoutError' || err?.name === 'AbortError'
      ? 'request_timeout'
      : (res ? 'premature_stream_termination' : 'request_failed');
    return {
      ok: false,
      continuityState: 'real-fault',
      reason,
      httpStatus: res?.status ?? null,
      doneMarkerSeen,
      cleanEof: false,
      chunks,
      bytes,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
  }
}

function classifyReconcileFields({
  state,
  campusDnsVerified,
  rolledBack,
  timestamp,
  tsMs,
  maxAgeMs = null,
  nowMs = Date.now(),
  exists = true,
}) {
  const effectiveNowMs = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  const ageMs = tsMs !== null ? effectiveNowMs - tsMs : null;
  const checkStale = typeof maxAgeMs === 'number' && Number.isFinite(maxAgeMs) && maxAgeMs > 0;
  const stale = checkStale && (ageMs === null || ageMs < 0 || ageMs > maxAgeMs);

  if (stale) {
    return {
      ok: false,
      exists,
      continuityState: 'unobserved',
      state,
      campusDnsVerified,
      rolledBack,
      timestamp,
      ageMs,
      stale: true,
      reason: 'receipt_stale',
    };
  }

  let continuityState;
  let reason;
  if (rolledBack === true) {
    continuityState = 'real-fault';
    reason = 'reconcile_rolled_back';
  } else if (state === 'Offline') {
    continuityState = 'expected-offline';
    reason = 'vpn_offline';
  } else if (state === 'VerifiedSplit' && campusDnsVerified === true && rolledBack === false) {
    continuityState = 'ready';
    reason = 'verified_split';
  } else if (!state) {
    continuityState = 'unobserved';
    reason = 'receipt_missing';
  } else {
    continuityState = 'real-fault';
    reason = state === 'VerifiedSplit'
      ? (campusDnsVerified !== true ? 'campus_dns_unverified' : 'rollback_status_unconfirmed')
      : 'reconcile_unhealthy_state';
  }

  return {
    ok: continuityState === 'ready' || continuityState === 'expected-offline',
    exists,
    continuityState,
    state,
    campusDnsVerified,
    rolledBack,
    timestamp,
    ageMs,
    stale: false,
    reason,
  };
}

/**
 * Safely read the last valid EasyConnect reconcile receipt JSONL line without
 * copying private IPs, route arrays, or local filesystem paths.
 */
export function readEasyConnectReconcileReceipt({
  filePath,
  maxAgeMs = null,
  nowMs = Date.now(),
  maxBytes = MAX_RECONCILE_TAIL_BYTES,
} = {}) {
  const empty = (continuityState, reason, exists = false) => ({
    ok: continuityState === 'ready' || continuityState === 'expected-offline',
    exists,
    continuityState,
    state: null,
    campusDnsVerified: null,
    rolledBack: null,
    timestamp: null,
    ageMs: null,
    stale: false,
    reason,
  });

  if (typeof filePath !== 'string' || !filePath.trim()) {
    return empty('unobserved', 'reconcile_path_not_configured', false);
  }

  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return empty('unobserved', 'receipt_file_missing', false);
    }
    return empty('real-fault', 'receipt_file_unreadable', true);
  }

  if (st.isSymbolicLink() || !st.isFile()) {
    return empty('real-fault', 'receipt_file_invalid', true);
  }
  if (st.size === 0) {
    return empty('unobserved', 'receipt_file_empty', true);
  }

  let rawText = '';
  try {
    const readSize = Math.min(st.size, Math.max(1024, Number(maxBytes) || MAX_RECONCILE_TAIL_BYTES));
    const offset = Math.max(0, st.size - readSize);
    const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const buf = Buffer.alloc(readSize);
      const n = fs.readSync(fd, buf, 0, readSize, offset);
      rawText = buf.subarray(0, n).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    if (offset > 0) {
      const nl = rawText.indexOf('\n');
      if (nl >= 0) rawText = rawText.slice(nl + 1);
    }
  } catch {
    return empty('real-fault', 'receipt_file_read_error', true);
  }

  const lines = rawText.split(/\r?\n/);
  let parsedEntry = null;
  let nonBlankCount = 0;
  let trailingCorruptLines = 0;

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    nonBlankCount += 1;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      trailingCorruptLines += 1;
      continue;
    }
    if (!isPlainObject(row)) {
      trailingCorruptLines += 1;
      continue;
    }

    // Support both flat JSONL lines ({ State, CampusDnsVerified, RolledBack, Timestamp })
    // and nested WKU-EasyConnect-Routing lines ({ Apply, At, StartedAt, Result: { State, ... } }).
    const resultNode = safeOwn(row, 'Result');
    const source = isPlainObject(resultNode) ? resultNode : row;
    const rawState = safeOwn(source, 'State') ?? safeOwn(source, 'state') ?? safeOwn(row, 'State') ?? safeOwn(row, 'state');
    if (typeof rawState !== 'string' || !rawState.trim()) {
      trailingCorruptLines += 1;
      continue;
    }

    const rawCampusDns = safeOwn(source, 'CampusDnsVerified') ?? safeOwn(source, 'campusDnsVerified') ??
      safeOwn(row, 'CampusDnsVerified') ?? safeOwn(row, 'campusDnsVerified');
    const rawRolledBack = safeOwn(source, 'RolledBack') ?? safeOwn(source, 'rolledBack') ??
      safeOwn(row, 'RolledBack') ?? safeOwn(row, 'rolledBack');
    const rawTs = safeOwn(source, 'Timestamp') ?? safeOwn(source, 'timestamp') ??
      safeOwn(row, 'Timestamp') ?? safeOwn(row, 'timestamp') ??
      safeOwn(row, 'At') ?? safeOwn(row, 'at') ?? safeOwn(row, 'StartedAt');

    parsedEntry = {
      state: sanitizeText(rawState.trim(), 64),
      campusDnsVerified: typeof rawCampusDns === 'boolean' ? rawCampusDns : null,
      rolledBack: typeof rawRolledBack === 'boolean' ? rawRolledBack : null,
      timestamp: toIsoOrNull(rawTs),
      tsMs: parseTimestampMs(rawTs),
    };
    break;
  }

  if (!parsedEntry) {
    return nonBlankCount === 0
      ? empty('unobserved', 'receipt_file_empty', true)
      : empty('real-fault', 'receipt_corrupt_jsonl', true);
  }

  const classified = classifyReconcileFields({
    ...parsedEntry,
    maxAgeMs,
    nowMs,
    exists: true,
  });
  return trailingCorruptLines > 0
    ? { ...classified, trailingCorruptLines }
    : classified;
}

function inspectDataDirSafety(dataDir) {
  const result = {
    corruptPolicy: false,
    corruptPointer: false,
    pausedFromPolicy: false,
    portFileLivePid: false,
  };
  if (typeof dataDir !== 'string' || !dataDir.trim()) return result;

  const policyPath = path.join(dataDir, 'bridge-policy.json');
  try {
    const st = fs.lstatSync(policyPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      result.corruptPolicy = true;
    } else {
      const parsed = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
      if (!isPlainObject(parsed)) result.corruptPolicy = true;
      else if (safeOwn(parsed, 'paused') === true) result.pausedFromPolicy = true;
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') result.corruptPolicy = true;
  }

  const pointerPath = path.join(dataDir, 'current-release.json');
  try {
    const st = fs.lstatSync(pointerPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > 8192) {
      result.corruptPointer = true;
    } else {
      const parsed = JSON.parse(fs.readFileSync(pointerPath, 'utf8'));
      if (!isPlainObject(parsed) || safeOwn(parsed, 'schemaVersion') !== 1 ||
          typeof safeOwn(parsed, 'releaseId') !== 'string' ||
          !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(safeOwn(parsed, 'releaseId')) ||
          safeOwn(parsed, 'relativeRoot') !== `releases/${safeOwn(parsed, 'releaseId')}` ||
          typeof safeOwn(parsed, 'manifestSha256') !== 'string' ||
          !/^[a-f0-9]{64}$/.test(safeOwn(parsed, 'manifestSha256'))) {
        result.corruptPointer = true;
      }
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') result.corruptPointer = true;
  }

  const portPath = path.join(dataDir, 'bridge-port.json');
  try {
    const st = fs.lstatSync(portPath);
    if (!st.isSymbolicLink() && st.isFile()) {
      const parsed = JSON.parse(fs.readFileSync(portPath, 'utf8'));
      const pid = Number(safeOwn(parsed, 'pid'));
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 0);
          result.portFileLivePid = true;
        } catch (err) {
          if (err?.code === 'EPERM') result.portFileLivePid = true;
        }
      }
    }
  } catch { /* ignore unreadable port file when checking PID liveness */ }

  return result;
}

function summarizeInstallationSubsystem(options, nowMs, maxAgeMs) {
  const review = isPlainObject(options.installationReview) ? options.installationReview : null;
  const bridgeStatus = !review && isPlainObject(options.bridgeStatus) ? options.bridgeStatus : null;
  const dirSafety = inspectDataDirSafety(options.dataDir);
  const corruptPolicy = options.corruptPolicy === true || dirSafety.corruptPolicy;
  const corruptPointer = options.corruptPointer === true || dirSafety.corruptPointer;
  const portFileLivePid = options.portFileLivePid === true ||
    safeOwn(options.portFile, 'livePid') === true ||
    dirSafety.portFileLivePid;
  const reviewBridgeState = review ? safeOwn(review, 'bridge') : undefined;
  const daemonReachable = options.daemonReachable !== undefined
    ? options.daemonReachable
    : (safeOwn(options.portFile, 'reachable') !== undefined
      ? safeOwn(options.portFile, 'reachable')
      : (reviewBridgeState === 'observed' ? true : (reviewBridgeState === 'unobserved' ? false : undefined)));
  const quietHours = options.quietHours === true;

  const statusHealth = bridgeStatus && isPlainObject(safeOwn(bridgeStatus, 'tunnelHealth'))
    ? safeOwn(bridgeStatus, 'tunnelHealth')
    : null;
  const rawObservedAt = review
    ? safeOwn(review, 'observedAt')
    : (statusHealth ? safeOwn(statusHealth, 'checkedAt') : undefined);
  const observedAt = toIsoOrNull(rawObservedAt);
  const observedMs = parseTimestampMs(rawObservedAt);
  const ageMs = observedMs !== null ? nowMs - observedMs : null;
  const recent = ageMs !== null && ageMs >= 0 && ageMs <= maxAgeMs;

  const releasesObj = review && isPlainObject(safeOwn(review, 'releases')) ? safeOwn(review, 'releases') : null;
  const selectedRelease = releasesObj && isPlainObject(safeOwn(releasesObj, 'selected')) ? safeOwn(releasesObj, 'selected') : null;
  const previousRelease = releasesObj && isPlainObject(safeOwn(releasesObj, 'previous')) ? safeOwn(releasesObj, 'previous') : null;
  const selectedState = selectedRelease ? safeOwn(selectedRelease, 'state') : null;
  const previousState = previousRelease ? safeOwn(previousRelease, 'state') : null;

  const workspaceObj = review && isPlainObject(safeOwn(review, 'workspace')) ? safeOwn(review, 'workspace') : null;
  const nextStep = review && typeof safeOwn(review, 'nextStep') === 'string' ? sanitizeText(safeOwn(review, 'nextStep'), 64) : null;
  const statusSec = bridgeStatus && isPlainObject(safeOwn(bridgeStatus, 'security')) ? safeOwn(bridgeStatus, 'security') : null;
  const paused = (review ? safeOwn(review, 'paused') === true : false) ||
    (bridgeStatus ? (safeOwn(bridgeStatus, 'paused') === true || (statusSec ? safeOwn(statusSec, 'paused') === true : false)) : false) ||
    (statusHealth ? safeOwn(statusHealth, 'paused') === true : false) ||
    dirSafety.pausedFromPolicy ||
    nextStep === 'bridge-paused';
  const autoRecoveryHold = (review && safeOwn(review, 'autoRecoveryHold') === 'profile_changed') ||
    (bridgeStatus && safeOwn(bridgeStatus, 'profileHold') === 'profile_changed') ||
    (statusHealth && safeOwn(statusHealth, 'profileHold') === 'profile_changed')
    ? 'profile_changed'
    : null;
  const rawVersion = review ? safeOwn(review, 'version') : (bridgeStatus ? safeOwn(bridgeStatus, 'version') : null);
  const version = typeof rawVersion === 'string' && VALID_SEMVER_RE.test(rawVersion) ? rawVersion : null;

  const pointerCorruptedFromReview = selectedState === 'invalid-pointer' ||
    selectedState === 'unverified' ||
    previousState === 'invalid-pointer';
  const bindingConflict = review ? (
    safeOwn(review, 'localBindingMatches') === false ||
    ['receipt-conflict', 'profile-conflict'].includes(safeOwn(review, 'bindingEvidence'))
  ) : (bridgeStatus ? safeOwn(bridgeStatus, 'oneClickConflict') === true : false);

  const classifierInput = {
    nowMs,
    maxAgeMs,
    corruptPolicy,
    corruptPointer: corruptPointer || pointerCorruptedFromReview,
    portFileLivePid,
    daemonReachable,
    tunnelError: options.tunnelError ?? (review ? safeOwn(review, 'tunnelError') : (bridgeStatus ? safeOwn(bridgeStatus, 'tunnelError') : undefined)),
    relayError: options.relayError ?? (review ? safeOwn(review, 'relayError') : (bridgeStatus ? safeOwn(bridgeStatus, 'relayError') : undefined)),
    bindingConflict: bindingConflict && autoRecoveryHold !== 'profile_changed',
    paused,
    autoRecoveryHold,
    quietHours,
  };

  if (review) {
    classifierInput.observedAt = rawObservedAt ?? null;
    const bridgeState = safeOwn(review, 'bridge');
    if (bridgeState === 'unobserved' || nextStep === 'check-local-bridge' || nextStep === 'refresh-observation') {
      classifierInput.observed = false;
    } else if (!recent) {
      classifierInput.stale = true;
    } else if (nextStep === 'official-not-selected') {
      classifierInput.configured = false;
    } else if (['check-tunnel', 'resolve-ambiguity', 'wait-for-poll', 'not-ready', 'review-upgrade', 'context-changed'].includes(nextStep)) {
      classifierInput.ready = false;
    } else if (nextStep === 'review-workspace' && workspaceObj &&
        safeOwn(workspaceObj, 'requested') !== 'request-required') {
      classifierInput.ready = false;
    } else if (nextStep === 'review-profile' && autoRecoveryHold !== 'profile_changed') {
      classifierInput.ready = false;
    } else if (bridgeState === 'observed' && (
      nextStep === 'verify-client-read' ||
      (nextStep === 'review-workspace' && safeOwn(workspaceObj, 'requested') === 'request-required')
    )) {
      classifierInput.ready = true;
    }
  } else if (bridgeStatus) {
    if (statusHealth) {
      classifierInput.checkedAt = rawObservedAt ?? null;
      classifierInput.ambiguous = safeOwn(statusHealth, 'ambiguous') === true;
      classifierInput.pollOverdue = safeOwn(statusHealth, 'pollOverdue') === true;
      classifierInput.pollRetrying = safeOwn(statusHealth, 'pollRetrying') === true;
      classifierInput.ready = safeOwn(statusHealth, 'ready');
      classifierInput.healthy = safeOwn(statusHealth, 'healthy');
    } else if (safeOwn(bridgeStatus, 'tunnelMode') === 'local') {
      classifierInput.configured = false;
    } else {
      classifierInput.observed = false;
    }
  } else {
    classifierInput.observed = false;
  }

  const { continuityState, reason } = explainSubsystemState(classifierInput);

  return {
    continuityState,
    reason,
    bridge: (review && safeOwn(review, 'bridge') === 'observed') || Boolean(bridgeStatus) ? 'observed' : 'unobserved',
    paused: review
      ? (typeof safeOwn(review, 'paused') === 'boolean' ? safeOwn(review, 'paused') : null)
      : (bridgeStatus ? paused : (dirSafety.pausedFromPolicy ? true : null)),
    version,
    nextStep,
    recent,
    observedAt,
    autoRecoveryHold,
    portFileLivePid,
    daemonReachable: typeof daemonReachable === 'boolean' ? daemonReachable : null,
    corruptPolicy,
    corruptPointer: corruptPointer || pointerCorruptedFromReview,
    quietHours,
    releases: releasesObj ? {
      running: typeof safeOwn(releasesObj, 'running') === 'string' ? sanitizeText(safeOwn(releasesObj, 'running'), 32) : 'unobserved',
      selected: selectedRelease ? {
        state: typeof selectedState === 'string' ? sanitizeText(selectedState, 32) : 'unobserved',
        labels: typeof safeOwn(selectedRelease, 'labels') === 'string' ? sanitizeText(safeOwn(selectedRelease, 'labels'), 32) : null,
        declaresReadOnly: typeof safeOwn(selectedRelease, 'declaresReadOnly') === 'boolean' ? safeOwn(selectedRelease, 'declaresReadOnly') : null,
      } : null,
      previous: previousRelease ? {
        state: typeof previousState === 'string' ? sanitizeText(previousState, 32) : 'unobserved',
        labels: typeof safeOwn(previousRelease, 'labels') === 'string' ? sanitizeText(safeOwn(previousRelease, 'labels'), 32) : null,
        declaresReadOnly: typeof safeOwn(previousRelease, 'declaresReadOnly') === 'boolean' ? safeOwn(previousRelease, 'declaresReadOnly') : null,
      } : null,
    } : null,
    workspace: workspaceObj ? {
      current: typeof safeOwn(workspaceObj, 'current') === 'string' ? sanitizeText(safeOwn(workspaceObj, 'current'), 32) : null,
      startup: typeof safeOwn(workspaceObj, 'startup') === 'string' ? sanitizeText(safeOwn(workspaceObj, 'startup'), 32) : null,
      requested: typeof safeOwn(workspaceObj, 'requested') === 'string' ? sanitizeText(safeOwn(workspaceObj, 'requested'), 32) : null,
    } : null,
  };
}

function summarizeSshSubsystem(sshPreflight, { reconcileResult, vpnExpectedOffline } = {}) {
  if (!isPlainObject(sshPreflight)) {
    return {
      continuityState: 'unobserved',
      reason: 'ssh_preflight_not_provided',
      mode: null,
      readyForDirectSsh: null,
      easyConnectVnicConnected: null,
      defaultRouteUsesEasyConnect: null,
      matchingAliases: [],
      reachableDirectCount: 0,
      reachableJumpCount: 0,
      jumpFallbackAvailable: false,
      probeCount: 0,
      jumpRouteCount: 0,
      jumpRoutes: [],
      blockers: [],
      warnings: [],
      recommendations: [],
    };
  }

  const summary = isPlainObject(safeOwn(sshPreflight, 'summary')) ? safeOwn(sshPreflight, 'summary') : {};
  const splitRouting = isPlainObject(safeOwn(sshPreflight, 'splitRouting')) ? safeOwn(sshPreflight, 'splitRouting') : null;
  const easyConnectVnic = isPlainObject(safeOwn(sshPreflight, 'easyConnectVnic')) ? safeOwn(sshPreflight, 'easyConnectVnic') : null;
  const rawProbes = Array.isArray(safeOwn(sshPreflight, 'probes')) ? safeOwn(sshPreflight, 'probes') : [];
  const rawJumpRoutes = Array.isArray(safeOwn(sshPreflight, 'jumpRoutes')) ? safeOwn(sshPreflight, 'jumpRoutes') : [];

  const blockers = (Array.isArray(safeOwn(summary, 'blockers')) ? safeOwn(summary, 'blockers') : [])
    .filter(b => typeof b === 'string' && b.trim())
    .map(b => sanitizeText(b, 64));
  const warnings = (Array.isArray(safeOwn(summary, 'warnings')) ? safeOwn(summary, 'warnings') : [])
    .filter(w => typeof w === 'string' && w.trim())
    .map(w => sanitizeText(w, 64));
  const recommendations = (Array.isArray(safeOwn(summary, 'recommendations')) ? safeOwn(summary, 'recommendations') : [])
    .filter(r => typeof r === 'string' && r.trim())
    .map(r => sanitizeText(r, 240));

  const matchingAliases = (splitRouting && Array.isArray(safeOwn(splitRouting, 'matchingAliases'))
    ? safeOwn(splitRouting, 'matchingAliases')
    : [])
    .filter(a => typeof a === 'string' && a.trim())
    .map(a => sanitizeText(a, 64));

  const defaultRouteUsesEasyConnect = splitRouting && typeof safeOwn(splitRouting, 'defaultRouteUsesEasyConnect') === 'boolean'
    ? safeOwn(splitRouting, 'defaultRouteUsesEasyConnect')
    : null;

  const vnicConnected = typeof safeOwn(sshPreflight, 'easyConnectVnicConnected') === 'boolean'
    ? safeOwn(sshPreflight, 'easyConnectVnicConnected')
    : (easyConnectVnic && typeof safeOwn(easyConnectVnic, 'anyConnected') === 'boolean'
      ? safeOwn(easyConnectVnic, 'anyConnected')
      : null);

  const jumpRoutes = rawJumpRoutes
    .filter(r => isPlainObject(r))
    .map(r => ({
      alias: sanitizeHostOrIp(safeOwn(r, 'alias'), 64),
      host: sanitizeHostOrIp(safeOwn(r, 'host'), 128),
      port: Number.isInteger(safeOwn(r, 'port')) ? safeOwn(r, 'port') : null,
      bastionAlias: sanitizeHostOrIp(safeOwn(r, 'bastionAlias'), 64),
      bastionHost: sanitizeHostOrIp(safeOwn(r, 'bastionHost'), 128),
      bastionPort: Number.isInteger(safeOwn(r, 'bastionPort')) ? safeOwn(r, 'bastionPort') : null,
      status: typeof safeOwn(r, 'status') === 'string' ? sanitizeText(safeOwn(r, 'status'), 32) : 'jump-hop-unconfigured',
      reason: typeof safeOwn(r, 'reason') === 'string' ? sanitizeText(safeOwn(r, 'reason'), 64) : null,
    }));

  const reachableDirectCount = typeof safeOwn(summary, 'reachableDirectCount') === 'number'
    ? safeOwn(summary, 'reachableDirectCount')
    : rawProbes.filter(p => isPlainObject(p) && safeOwn(p, 'reachable') === true).length;
  const reachableJumpCount = typeof safeOwn(summary, 'reachableJumpCount') === 'number'
    ? safeOwn(summary, 'reachableJumpCount')
    : jumpRoutes.filter(r => r.status === 'jump-hop-reachable').length;
  const hasReachableJumpForProbe = probe => {
    const pHost = typeof safeOwn(probe, 'host') === 'string' ? safeOwn(probe, 'host').toLowerCase() : '';
    const pPort = safeOwn(probe, 'port');
    return rawJumpRoutes.some(r => isPlainObject(r) &&
      safeOwn(r, 'status') === 'jump-hop-reachable' &&
      typeof safeOwn(r, 'host') === 'string' &&
      safeOwn(r, 'host').toLowerCase() === pHost &&
      safeOwn(r, 'port') === pPort);
  };
  const unreachableDirectTargets = rawProbes.filter(p => isPlainObject(p) && safeOwn(p, 'reachable') === false);
  const jumpFallbackAvailable = typeof safeOwn(summary, 'jumpFallbackAvailable') === 'boolean'
    ? safeOwn(summary, 'jumpFallbackAvailable')
    : unreachableDirectTargets.some(hasReachableJumpForProbe);
  const allUnreachableHaveJumpFallback = unreachableDirectTargets.length > 0 &&
    unreachableDirectTargets.every(hasReachableJumpForProbe);

  const vpnOfflineIntentional = vpnExpectedOffline === true || reconcileResult?.continuityState === 'expected-offline';
  const mode = typeof safeOwn(sshPreflight, 'mode') === 'string' ? sanitizeText(safeOwn(sshPreflight, 'mode'), 32) : 'standard';
  const readyForDirectSsh = typeof safeOwn(summary, 'readyForDirectSsh') === 'boolean'
    ? safeOwn(summary, 'readyForDirectSsh')
    : null;

  let continuityState;
  let reason;
  if (defaultRouteUsesEasyConnect === true) {
    continuityState = 'real-fault';
    reason = 'easyconnect_default_route_hijack';
  } else if (blockers.includes('ssh_executable_missing') ||
      blockers.includes('easyconnect_route_mismatch') ||
      blockers.includes('easyconnect_route_unverified') ||
      blockers.some(b => b.startsWith('windows_ssh_agent_service_'))) {
    continuityState = 'real-fault';
    reason = blockers[0];
  } else if (blockers.includes('easyconnect_vnic_disconnected')) {
    continuityState = vpnOfflineIntentional ? 'expected-offline' : 'real-fault';
    reason = vpnOfflineIntentional ? 'vpn_intentionally_disconnected' : 'easyconnect_vnic_disconnected';
  } else if (mode === 'local-only') {
    if (blockers.length > 0) {
      continuityState = 'real-fault';
      reason = blockers[0];
    } else {
      continuityState = 'ready';
      reason = 'local_ssh_checks_ready';
    }
  } else if (blockers.includes('no_ssh_targets_configured')) {
    continuityState = 'unobserved';
    reason = 'no_ssh_targets_configured';
  } else if (blockers.includes('no_direct_ssh_targets')) {
    if (jumpRoutes.some(r => r.status === 'jump-hop-unreachable')) {
      continuityState = 'real-fault';
      reason = 'jump_bastion_unreachable';
    } else if (reachableJumpCount > 0) {
      continuityState = 'ready';
      reason = 'jump_route_reachable';
    } else {
      continuityState = 'unobserved';
      reason = 'no_direct_ssh_targets';
    }
  } else if (blockers.includes('target_tcp_unreachable')) {
    if (allUnreachableHaveJumpFallback) {
      continuityState = 'ready';
      reason = 'jump_fallback_ready';
    } else {
      continuityState = 'real-fault';
      reason = 'target_tcp_unreachable';
    }
  } else if (readyForDirectSsh === true) {
    continuityState = 'ready';
    reason = 'direct_ssh_reachable';
  } else if (blockers.length > 0) {
    continuityState = 'real-fault';
    reason = blockers[0];
  } else {
    continuityState = 'unobserved';
    reason = 'ssh_unobserved';
  }

  return {
    continuityState,
    reason,
    mode,
    readyForDirectSsh,
    easyConnectVnicConnected: vnicConnected,
    defaultRouteUsesEasyConnect,
    matchingAliases,
    reachableDirectCount,
    reachableJumpCount,
    jumpFallbackAvailable,
    probeCount: rawProbes.length,
    jumpRouteCount: jumpRoutes.length,
    jumpRoutes,
    blockers,
    warnings,
    recommendations,
  };
}

function normalizeReconcileInput(options, nowMs) {
  if (isPlainObject(options.reconcileReceipt)) {
    const rec = options.reconcileReceipt;
    if (Object.hasOwn(rec, 'continuityState') && CONTINUITY_STATES.includes(safeOwn(rec, 'continuityState'))) {
      return {
        ok: typeof safeOwn(rec, 'ok') === 'boolean'
          ? safeOwn(rec, 'ok')
          : ['ready', 'expected-offline'].includes(safeOwn(rec, 'continuityState')),
        exists: safeOwn(rec, 'exists') !== false,
        continuityState: safeOwn(rec, 'continuityState'),
        state: typeof safeOwn(rec, 'state') === 'string' ? sanitizeText(safeOwn(rec, 'state'), 64) : null,
        campusDnsVerified: typeof safeOwn(rec, 'campusDnsVerified') === 'boolean' ? safeOwn(rec, 'campusDnsVerified') : null,
        rolledBack: typeof safeOwn(rec, 'rolledBack') === 'boolean' ? safeOwn(rec, 'rolledBack') : null,
        timestamp: toIsoOrNull(safeOwn(rec, 'timestamp')),
        ageMs: typeof safeOwn(rec, 'ageMs') === 'number' && Number.isFinite(safeOwn(rec, 'ageMs')) ? safeOwn(rec, 'ageMs') : null,
        stale: safeOwn(rec, 'stale') === true,
        reason: typeof safeOwn(rec, 'reason') === 'string' ? sanitizeText(safeOwn(rec, 'reason'), 64) : 'reconcile_observed',
      };
    }
    const rawState = safeOwn(rec, 'State') ?? safeOwn(rec, 'state');
    const campusDns = safeOwn(rec, 'CampusDnsVerified') ?? safeOwn(rec, 'campusDnsVerified');
    const rolledBack = safeOwn(rec, 'RolledBack') ?? safeOwn(rec, 'rolledBack');
    const rawTs = safeOwn(rec, 'Timestamp') ?? safeOwn(rec, 'timestamp');
    const maxAge = typeof options.reconcileMaxAgeMs === 'number' && options.reconcileMaxAgeMs > 0
      ? options.reconcileMaxAgeMs
      : null;
    return classifyReconcileFields({
      state: typeof rawState === 'string' ? sanitizeText(rawState, 64) : null,
      campusDnsVerified: typeof campusDns === 'boolean' ? campusDns : null,
      rolledBack: typeof rolledBack === 'boolean' ? rolledBack : null,
      timestamp: toIsoOrNull(rawTs),
      tsMs: parseTimestampMs(rawTs),
      maxAgeMs: maxAge,
      nowMs,
      exists: Boolean(rawState),
    });
  }
  if (typeof options.reconcileFilePath === 'string' && options.reconcileFilePath.trim()) {
    return readEasyConnectReconcileReceipt({
      filePath: options.reconcileFilePath,
      maxAgeMs: options.reconcileMaxAgeMs ?? null,
      nowMs,
    });
  }
  return {
    ok: false,
    exists: false,
    continuityState: 'unobserved',
    state: null,
    campusDnsVerified: null,
    rolledBack: null,
    timestamp: null,
    ageMs: null,
    stale: false,
    reason: 'reconcile_not_provided',
  };
}

/**
 * Aggregate installation, SSH/EasyConnect preflight, EasyConnect reconcile,
 * optional Colab lifecycle receipt, and optional streaming endpoint probe into
 * a sanitized three-state + unobserved continuity snapshot.
 */
export async function collectContinuitySnapshot(options = {}) {
  const nowMs = typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs)
    ? options.nowMs
    : Date.now();
  const maxAgeMs = typeof options?.maxAgeMs === 'number' && Number.isFinite(options.maxAgeMs) && options.maxAgeMs > 0
    ? options.maxAgeMs
    : DEFAULT_OBSERVATION_MAX_AGE_MS;

  const installation = summarizeInstallationSubsystem(options, nowMs, maxAgeMs);
  const reconcile = normalizeReconcileInput(options, nowMs);

  let sshPreflightReport = isPlainObject(options.sshPreflight) ? options.sshPreflight : null;
  if (!sshPreflightReport && isPlainObject(options.sshPreflightOptions)) {
    if (typeof options.runSshPreflight === 'function') {
      sshPreflightReport = await options.runSshPreflight(options.sshPreflightOptions);
    } else {
      try {
        const mod = await import('../native/bootstrap/ssh-preflight.mjs');
        sshPreflightReport = await mod.runSshPreflight(options.sshPreflightOptions);
      } catch {
        sshPreflightReport = null;
      }
    }
  }
  const ssh = summarizeSshSubsystem(sshPreflightReport, {
    reconcileResult: reconcile,
    vpnExpectedOffline: options.vpnExpectedOffline === true || options.vpnIntentionallyDisconnected === true,
  });

  const colabErrorReason = typeof options.colabReceiptError === 'string' && options.colabReceiptError.trim()
    ? sanitizeText(options.colabReceiptError.trim(), 64)
    : '';
  const colabConfigured = Boolean(colabErrorReason) || isPlainObject(options.colabReceipt);
  const colabValidation = colabConfigured && !colabErrorReason
    ? validateColabTaskReceipt(options.colabReceipt, { nowMs })
    : validateColabTaskReceipt(null);
  const colab = colabErrorReason
    ? {
        configured: true,
        continuityState: 'real-fault',
        state: 'unobserved',
        ok: false,
        issues: [colabErrorReason],
        taskId: null,
        budgetUnitsUsed: null,
        budgetUnitsMax: null,
        budgetRemainingUnits: null,
        idleTimeoutMinutes: null,
        releaseConfirmed: null,
        overrunDetected: null,
      }
    : {
        configured: colabConfigured,
        continuityState: colabValidation.continuityState,
        state: colabValidation.state,
        ok: colabValidation.ok,
        issues: colabValidation.issues,
        taskId: colabValidation.taskId,
        budgetUnitsUsed: colabValidation.budgetUnitsUsed,
        budgetUnitsMax: colabValidation.budgetUnitsMax,
        budgetRemainingUnits: colabValidation.budgetRemainingUnits,
        idleTimeoutMinutes: colabValidation.idleTimeoutMinutes,
        releaseConfirmed: colabValidation.releaseConfirmed,
        overrunDetected: colabValidation.overrunDetected,
      };

  let endpointRaw;
  let endpointConfigured = false;
  if (typeof options.endpointUrl === 'string' && options.endpointUrl.trim()) {
    endpointConfigured = true;
    endpointRaw = await verifyStreamingEndpointCompletion({
      url: options.endpointUrl,
      timeoutMs: options.endpointTimeoutMs ?? 15000,
      fetchImpl: options.fetchImpl,
    });
  } else if (isPlainObject(options.endpointProbe)) {
    const probeObj = options.endpointProbe;
    if (typeof safeOwn(probeObj, 'url') === 'string' && safeOwn(probeObj, 'url').trim()) {
      endpointConfigured = true;
      endpointRaw = await verifyStreamingEndpointCompletion({
        ...probeObj,
        fetchImpl: safeOwn(probeObj, 'fetchImpl') ?? options.fetchImpl,
      });
    } else if (Object.hasOwn(probeObj, 'continuityState') &&
        CONTINUITY_STATES.includes(safeOwn(probeObj, 'continuityState'))) {
      endpointConfigured = safeOwn(probeObj, 'continuityState') !== 'unobserved' || safeOwn(probeObj, 'configured') === true;
      endpointRaw = {
        ok: safeOwn(probeObj, 'continuityState') === 'ready',
        continuityState: safeOwn(probeObj, 'continuityState'),
        reason: typeof safeOwn(probeObj, 'reason') === 'string'
          ? sanitizeText(safeOwn(probeObj, 'reason'), 64)
          : 'precomputed_endpoint_probe',
        httpStatus: Number.isInteger(safeOwn(probeObj, 'httpStatus')) ? safeOwn(probeObj, 'httpStatus') : null,
        doneMarkerSeen: safeOwn(probeObj, 'doneMarkerSeen') === true,
        cleanEof: safeOwn(probeObj, 'cleanEof') === true,
        chunks: Number.isInteger(safeOwn(probeObj, 'chunks')) ? safeOwn(probeObj, 'chunks') : 0,
        bytes: Number.isInteger(safeOwn(probeObj, 'bytes')) ? safeOwn(probeObj, 'bytes') : 0,
      };
    } else {
      endpointRaw = await verifyStreamingEndpointCompletion({});
    }
  } else {
    endpointRaw = await verifyStreamingEndpointCompletion({});
  }

  const endpoint = {
    configured: endpointConfigured,
    continuityState: endpointRaw.continuityState,
    ok: endpointRaw.ok,
    reason: sanitizeText(endpointRaw.reason || 'endpoint_url_not_configured', 64),
    httpStatus: endpointRaw.httpStatus ?? null,
    doneMarkerSeen: Boolean(endpointRaw.doneMarkerSeen),
    cleanEof: Boolean(endpointRaw.cleanEof),
    chunks: Number.isInteger(endpointRaw.chunks) ? endpointRaw.chunks : 0,
    bytes: Number.isInteger(endpointRaw.bytes) ? endpointRaw.bytes : 0,
  };

  const subsystems = { installation, ssh, reconcile, colab, endpoint };
  const allEntries = Object.entries(subsystems);
  const coreEntries = [
    ['installation', installation],
    ['ssh', ssh],
    ['reconcile', reconcile],
  ];

  const counts = { ready: 0, expectedOffline: 0, unobserved: 0, realFault: 0 };
  const faults = [];
  const expectedOfflineReasons = [];
  const unobservedReasons = [];

  for (const [name, sub] of allEntries) {
    if (sub.continuityState === 'ready') counts.ready += 1;
    else if (sub.continuityState === 'expected-offline') {
      counts.expectedOffline += 1;
      expectedOfflineReasons.push(`${name}:${sub.reason}`);
    } else if (sub.continuityState === 'real-fault') {
      counts.realFault += 1;
      faults.push(`${name}:${sub.reason || sub.state || 'fault'}`);
    } else {
      counts.unobserved += 1;
      unobservedReasons.push(`${name}:${sub.reason || sub.state || 'unobserved'}`);
    }
  }

  // Strictly preserve: real-fault > expected-offline vs unobserved vs ready.
  // Never lump expected-offline or unobserved into real-fault.
  let overallState;
  if (counts.realFault > 0) {
    overallState = 'real-fault';
  } else if (counts.expectedOffline > 0) {
    overallState = 'expected-offline';
  } else if (coreEntries.every(([, sub]) => sub.continuityState === 'ready') &&
      (!colab.configured || colab.continuityState === 'ready') &&
      (!endpoint.configured || endpoint.continuityState === 'ready')) {
    overallState = 'ready';
  } else {
    overallState = 'unobserved';
  }

  const recommendations = [...ssh.recommendations];
  if (installation.continuityState === 'real-fault') {
    recommendations.push(`Inspect local Bridge installation/runtime fault (${installation.reason}).`);
  }
  if (reconcile.continuityState === 'real-fault') {
    recommendations.push(`Reconcile EasyConnect split routing (${reconcile.reason}).`);
  }
  if (colab.continuityState === 'real-fault') {
    recommendations.push(`Resolve Colab/GPU lifecycle fault (${colab.state}: ${colab.issues.join(', ')}).`);
  }
  if (endpoint.continuityState === 'real-fault') {
    recommendations.push(`Inspect streaming endpoint completion failure (${endpoint.reason}).`);
  }

  return {
    observedAt: new Date(nowMs).toISOString(),
    overallState,
    ready: overallState === 'ready',
    subsystems,
    counts,
    faults,
    expectedOfflineReasons,
    unobservedReasons,
    recommendations,
  };
}
