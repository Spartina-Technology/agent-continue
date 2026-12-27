import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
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

// =============================================================================
// v6.6.0 Opt-In Browser Resource Governor (Option A: co-located in existing
// continuity-diagnostics.mjs so v6.5.0 -> v6.6.0 auto-update needs zero new
// files in REQUIRED_BRIDGE_FILES).
// =============================================================================

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) {
      deepFreeze(value[key]);
    }
  }
  return value;
}

const AI_SITE_EXCLUSIONS = Object.freeze(['chatgpt.com', 'gemini.google.com', 'claude.ai']);
const BANNED_POLICY_KEYS = new Set([
  'fission.autostart',
  'accessibility.force_disabled',
  'moz_disable_content_sandbox',
  'siteperprocess',
  'smarttrim',
  'emptyworkingset',
]);

const EDGE_POLICY_SUBKEY = 'SOFTWARE\\Policies\\Microsoft\\Edge';
const CHROME_POLICY_SUBKEY = 'SOFTWARE\\Policies\\Google\\Chrome';
const EDGE_LIST_SUBKEY_NAME = 'SleepingTabsBlockedForUrls';
const CHROME_LIST_SUBKEY_NAME = 'TabDiscardingExceptions';

const ALLOWLISTED_SCALAR_KEYS = Object.freeze({
  edge: Object.freeze([
    'TotalMemoryLimitMb',
    'SleepingTabsEnabled',
    'SleepingTabsTimeout',
    'StartupBoostEnabled',
    'BackgroundModeEnabled',
    'NewTabPageContentEnabled',
    'HubsSidebarEnabled',
    'EdgeShoppingAssistantEnabled',
    'WindowOcclusionEnabled',
    'HardwareAccelerationModeEnabled',
  ]),
  chrome: Object.freeze([
    'TotalMemoryLimitMb',
    'HighEfficiencyModeEnabled',
    'MemorySaverModeSavings',
    'BackgroundModeEnabled',
    'BackForwardCacheEnabled',
    'WindowOcclusionEnabled',
    'HardwareAccelerationModeEnabled',
  ]),
});

const ALLOWLISTED_LIST_SUBKEYS = Object.freeze({
  edge: EDGE_LIST_SUBKEY_NAME,
  chrome: CHROME_LIST_SUBKEY_NAME,
});

const FIREFOX_MARKER_BEGIN = '// BEGIN AgentContinue Lean Browser Policy';
const FIREFOX_MARKER_END = '// END AgentContinue Lean Browser Policy';

const PLAN_TOKEN_TTL_MS = 10 * 60 * 1000;
const PLAN_TOKEN_MAX_ENTRIES = 16;
const SNAPSHOT_MAX_COUNT = 10;
const SNAPSHOT_MAX_BYTES = 512 * 1024;
const STATE_MAX_BYTES = 64 * 1024;
const PROFILES_INI_MAX_BYTES = 256 * 1024;
const USER_JS_MAX_BYTES = 512 * 1024;
const PROLASSO_INI_MAX_BYTES = 1024 * 1024;
const PS_STDIN_MAX_BYTES = 65536;
const PS_OUTPUT_MAX_BYTES = 512 * 1024;
const PS_TIMEOUT_MS = 15000;
const LOCK_STALE_MS = 60 * 1000;
const LOCK_FILE_NAME = 'browser-policy.lock';
const STATE_FILE_NAME = 'browser-policy-state.json';
const BACKUPS_DIR_NAME = 'browser-policy-backups';
const SNAPSHOT_ID_RE = /^\d{13}-[a-f0-9]{12}$/;
const POSITIVE_INT_NAME_RE = /^[1-9]\d*$/;
const PRINTABLE_REG_SZ_RE = /^[^\x00-\x1F\x7F]{1,2048}$/;
const RESERVED_OBJ_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const RETRYABLE_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

const POLICY_CAVEATS = Object.freeze([
  'Chrome and Edge share one HKCU policy key per vendor and will display "Managed by your organization".',
  'Restart browsers or reload policies (edge://policy, chrome://policy) for changes to take effect.',
  'Firefox copies user.js into prefs.js at startup; rollback removes the managed block for future launches but does not auto-reset prefs already copied to prefs.js.',
  'HKLM policies are inspected read-only and may override HKCU settings; Agent Continue never writes HKLM.',
]);

const BALANCED_EDGE = {
  TotalMemoryLimitMb: 4096,
  SleepingTabsEnabled: 1,
  SleepingTabsTimeout: 300,
  StartupBoostEnabled: 0,
  BackgroundModeEnabled: 0,
  NewTabPageContentEnabled: 0,
  HubsSidebarEnabled: 0,
  EdgeShoppingAssistantEnabled: 0,
};

const BALANCED_CHROME = {
  TotalMemoryLimitMb: 4096,
  HighEfficiencyModeEnabled: 1,
  MemorySaverModeSavings: 1,
  BackgroundModeEnabled: 0,
  BackForwardCacheEnabled: 0,
};

const BALANCED_FIREFOX = {
  'dom.ipc.processCount.webIsolated': 1,
  'dom.ipc.processPrelaunch.enabled': false,
  'browser.tabs.unloadOnLowMemory': true,
  'browser.tabs.min_inactive_duration_before_unload': 300000,
  'browser.low_commit_space_threshold_mb': 1024,
  'browser.sessionhistory.max_total_viewers': 1,
  'browser.cache.memory.capacity': 65536,
  'network.prefetch-next': false,
};

export const BROWSER_POLICY_PRESETS = deepFreeze({
  balanced: {
    id: 'balanced',
    totalMemoryLimitMb: 4096,
    edge: { ...BALANCED_EDGE },
    chrome: { ...BALANCED_CHROME },
    firefox: { ...BALANCED_FIREFOX },
  },
  strict: {
    id: 'strict',
    totalMemoryLimitMb: 2048,
    edge: {
      ...BALANCED_EDGE,
      TotalMemoryLimitMb: 2048,
      SleepingTabsTimeout: 30,
    },
    chrome: {
      ...BALANCED_CHROME,
      TotalMemoryLimitMb: 2048,
      MemorySaverModeSavings: 2,
    },
    firefox: {
      ...BALANCED_FIREFOX,
      'browser.tabs.min_inactive_duration_before_unload': 120000,
      'browser.low_commit_space_threshold_mb': 2048,
      'browser.sessionhistory.max_total_viewers': 0,
      'browser.cache.memory.capacity': 32768,
    },
  },
  unattended: {
    id: 'unattended',
    totalMemoryLimitMb: 3072,
    edge: {
      ...BALANCED_EDGE,
      TotalMemoryLimitMb: 3072,
      WindowOcclusionEnabled: 0,
    },
    chrome: {
      ...BALANCED_CHROME,
      TotalMemoryLimitMb: 3072,
      WindowOcclusionEnabled: 0,
    },
    firefox: { ...BALANCED_FIREFOX },
  },
});

const BROWSER_CHANNEL_SPECS = Object.freeze([
  {
    id: 'chrome-stable',
    family: 'chrome',
    channel: 'Stable',
    relPaths: ['Google\\Chrome\\Application\\chrome.exe'],
  },
  {
    id: 'chrome-beta',
    family: 'chrome',
    channel: 'Beta',
    relPaths: ['Google\\Chrome Beta\\Application\\chrome.exe'],
  },
  {
    id: 'chrome-dev',
    family: 'chrome',
    channel: 'Dev',
    relPaths: ['Google\\Chrome Dev\\Application\\chrome.exe'],
  },
  {
    id: 'chrome-sxs',
    family: 'chrome',
    channel: 'SxS',
    relPaths: ['Google\\Chrome SxS\\Application\\chrome.exe'],
  },
  {
    id: 'edge-stable',
    family: 'edge',
    channel: 'Stable',
    relPaths: ['Microsoft\\Edge\\Application\\msedge.exe'],
  },
  {
    id: 'edge-beta',
    family: 'edge',
    channel: 'Beta',
    relPaths: ['Microsoft\\Edge Beta\\Application\\msedge.exe'],
  },
  {
    id: 'edge-dev',
    family: 'edge',
    channel: 'Dev',
    relPaths: ['Microsoft\\Edge Dev\\Application\\msedge.exe'],
  },
  {
    id: 'edge-sxs',
    family: 'edge',
    channel: 'SxS',
    relPaths: ['Microsoft\\Edge SxS\\Application\\msedge.exe'],
  },
  {
    id: 'firefox-release',
    family: 'firefox',
    channel: 'Release',
    relPaths: ['Mozilla Firefox\\firefox.exe'],
  },
  {
    id: 'firefox-beta',
    family: 'firefox',
    channel: 'Beta',
    relPaths: ['Firefox Beta\\firefox.exe', 'Mozilla Firefox Beta\\firefox.exe'],
  },
  {
    id: 'firefox-devedition',
    family: 'firefox',
    channel: 'DevEdition',
    relPaths: ['Firefox Developer Edition\\firefox.exe'],
  },
  {
    id: 'firefox-nightly',
    family: 'firefox',
    channel: 'Nightly',
    relPaths: ['Firefox Nightly\\firefox.exe'],
  },
]);

function createPolicyError(code, status = 500) {
  const err = new Error(code);
  err.policyCode = code;
  err.policyStatus = status;
  return err;
}

function defaultSleep(ms) {
  return new Promise(resolve => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function normalizePathForCompare(targetPath, platform) {
  return platform === 'win32' ? targetPath.toLowerCase() : targetPath;
}

function isStrictChildPath(candidate, parentDir, platform) {
  const normCandidate = normalizePathForCompare(candidate, platform);
  const normParent = normalizePathForCompare(parentDir, platform);
  const sep = platform === 'win32' ? '\\' : '/';
  const prefix = normParent.endsWith(sep) ? normParent : `${normParent}${sep}`;
  return normCandidate.length > prefix.length && normCandidate.startsWith(prefix);
}

function readRealPathNative(fsImpl, targetPath) {
  if (typeof fsImpl?.realpathSync?.native === 'function') {
    return fsImpl.realpathSync.native(targetPath);
  }
  return fsImpl.realpathSync(targetPath);
}

function deepEqualJson(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqualJson(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === 'object') {
    const keysA = Object.keys(a).sort();
    const keysB = Object.keys(b).sort();
    if (keysA.length !== keysB.length) return false;
    for (let i = 0; i < keysA.length; i++) {
      if (keysA[i] !== keysB[i]) return false;
      if (!deepEqualJson(a[keysA[i]], b[keysB[i]])) return false;
    }
    return true;
  }
  return false;
}

/**
 * Normalize a Chromium URL policy pattern for duplicate detection across
 * equivalent forms (e.g. `https://ChatGPT.com/chat`, `[*.]chatgpt.com`).
 */
export function normalizePolicyUrlPattern(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim().toLowerCase();
  if (!s) return '';
  s = s.replace(/^https?:\/\//, '');
  if (s.startsWith('[*.]')) s = s.slice(4);
  const slashIdx = s.indexOf('/');
  if (slashIdx >= 0) s = s.slice(0, slashIdx);
  const queryIdx = s.indexOf('?');
  if (queryIdx >= 0) s = s.slice(0, queryIdx);
  const hashIdx = s.indexOf('#');
  if (hashIdx >= 0) s = s.slice(0, hashIdx);
  return s.trim();
}

function hasUtf16LeNulInterleavingLocal(buf, len) {
  const sampleLen = Math.min(len, 4096);
  const pairs = Math.floor(sampleLen / 2);
  if (pairs === 0) return false;
  let oddNuls = 0;
  let evenNuls = 0;
  for (let i = 0; i < pairs * 2; i += 2) {
    if (buf[i] === 0x00) evenNuls += 1;
    if (buf[i + 1] === 0x00) oddNuls += 1;
  }
  if (oddNuls >= 2 && oddNuls > evenNuls * 2) return true;
  return pairs <= 3 && oddNuls >= 1 && evenNuls === 0;
}

function parseIniBool(raw) {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase();
  if (v === 'true' || v === '1') return true;
  if (v === 'false' || v === '0') return false;
  return null;
}

function parseIniInt(raw) {
  if (typeof raw !== 'string') return null;
  const v = raw.trim();
  if (/^0x[0-9a-f]+$/i.test(v)) {
    const n = Number.parseInt(v, 16);
    return Number.isSafeInteger(n) ? n : null;
  }
  if (/^-?\d+$/.test(v)) {
    const n = Number.parseInt(v, 10);
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

/**
 * Pure read-only parser for Process Lasso `prolasso.ini`.
 * Handles UTF-16LE BOM, UTF-16BE BOM (even-truncated copy + swap16),
 * BOM-less UTF-16LE NUL-interleaving heuristic, and UTF-8 fallback.
 */
export function parseProlassoIni(buf) {
  const empty = {
    encoding: 'utf8',
    sections: {},
    smartTrimIsEnabled: false,
    clearStandbyList: false,
    clearFileCache: false,
    smartTrimIntervalMins: null,
    autoMinimumRamLoad: null,
    foregroundBoostPriorityClass: null,
    useEfficiencyMode: false,
    smartTrimAggressive: false,
    foregroundBoostRealtime: false,
  };
  let rawBuf = null;
  if (Buffer.isBuffer(buf)) {
    rawBuf = buf;
  } else if (buf instanceof Uint8Array) {
    rawBuf = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  } else if (typeof buf === 'string') {
    rawBuf = Buffer.from(buf, 'utf8');
  } else {
    return empty;
  }
  if (rawBuf.length === 0) return empty;

  let encoding = 'utf8';
  let text = '';
  if (rawBuf.length >= 2 && rawBuf[0] === 0xff && rawBuf[1] === 0xfe) {
    encoding = 'utf16le';
    text = rawBuf.subarray(0, rawBuf.length - (rawBuf.length % 2)).toString('utf16le');
  } else if (rawBuf.length >= 2 && rawBuf[0] === 0xfe && rawBuf[1] === 0xff) {
    encoding = 'utf16be';
    const copy = Buffer.from(rawBuf.subarray(0, rawBuf.length - (rawBuf.length % 2)));
    copy.swap16();
    text = copy.toString('utf16le');
  } else if (hasUtf16LeNulInterleavingLocal(rawBuf, rawBuf.length)) {
    encoding = 'utf16le';
    text = rawBuf.subarray(0, rawBuf.length - (rawBuf.length % 2)).toString('utf16le');
  } else {
    encoding = 'utf8';
    text = rawBuf.toString('utf8');
  }
  text = text.replace(/\uFEFF/g, '');

  const sections = {};
  let currentSection = '';
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith(';') || trimmed.startsWith('#')) continue;
    const secMatch = /^\[([^\]]+)\]$/.exec(trimmed);
    if (secMatch) {
      const secName = secMatch[1].trim().toLowerCase();
      if (secName && !RESERVED_OBJ_KEYS.has(secName)) {
        currentSection = secName;
        if (!Object.hasOwn(sections, currentSection)) {
          sections[currentSection] = {};
        }
      } else {
        currentSection = '';
      }
      continue;
    }
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim().toLowerCase();
    if (!key || RESERVED_OBJ_KEYS.has(key)) continue;
    const val = trimmed.slice(eqIdx + 1).trim();
    const targetSec = currentSection || '_root';
    if (!Object.hasOwn(sections, targetSec)) {
      sections[targetSec] = {};
    }
    sections[targetSec][key] = val;
  }

  const preferredOrder = [
    'smarttrim',
    'memorymanagement',
    'foregroundboosting',
    'outofcontrolprocessrestraint',
    'processdefaults',
    'options',
    'general',
  ];
  const orderedSectionNames = [
    ...preferredOrder.filter(name => Object.hasOwn(sections, name)),
    ...Object.keys(sections).filter(name => !preferredOrder.includes(name)),
  ];
  const lookup = key => {
    const k = key.toLowerCase();
    for (const secName of orderedSectionNames) {
      const sec = sections[secName];
      if (sec && Object.hasOwn(sec, k)) return sec[k];
    }
    return undefined;
  };
  const lookupAliased = (primaryKey, aliasKey) => {
    const p = primaryKey.toLowerCase();
    const a = aliasKey.toLowerCase();
    for (const secName of orderedSectionNames) {
      const sec = sections[secName];
      if (!sec) continue;
      if (Object.hasOwn(sec, p)) return sec[p];
      if (Object.hasOwn(sec, a)) return sec[a];
    }
    return undefined;
  };

  const smartTrimIsEnabled = parseIniBool(lookup('smarttrimisenabled')) === true;
  const clearStandbyList = parseIniBool(lookupAliased('clearstandbylist', 'smarttrimclearstandbylist')) === true;
  const clearFileCache = parseIniBool(lookupAliased('clearfilecache', 'smarttrimclearfilecache')) === true;
  const smartTrimIntervalMins = parseIniInt(lookupAliased('smarttrimintervalmins', 'intervalmins'));
  const autoMinimumRamLoad = parseIniInt(lookupAliased('autominimumramload', 'smarttrimautominimumramload'));
  const boostForegroundEnabled = parseIniBool(lookup('boostforegroundprocess'));
  const foregroundBoostPriorityClass = parseIniInt(lookup('foregroundboostpriorityclass'));
  const useEfficiencyMode = parseIniBool(lookup('useefficiencymode')) === true;

  const smartTrimAggressive = smartTrimIsEnabled && (
    clearStandbyList ||
    clearFileCache ||
    (smartTrimIntervalMins !== null && smartTrimIntervalMins >= 0 && smartTrimIntervalMins <= 5) ||
    (autoMinimumRamLoad !== null && autoMinimumRamLoad >= 0 && autoMinimumRamLoad <= 85)
  );
  const foregroundBoostRealtime = boostForegroundEnabled !== false && foregroundBoostPriorityClass === 256;

  return {
    encoding,
    sections,
    smartTrimIsEnabled,
    clearStandbyList,
    clearFileCache,
    smartTrimIntervalMins,
    autoMinimumRamLoad,
    foregroundBoostPriorityClass,
    useEfficiencyMode,
    smartTrimAggressive,
    foregroundBoostRealtime,
  };
}

function splitLinesPreservingOffsets(text) {
  const lines = [];
  let pos = 0;
  while (pos < text.length) {
    const nlIdx = text.indexOf('\n', pos);
    if (nlIdx === -1) {
      lines.push({ content: text.slice(pos), eol: '', start: pos, end: text.length });
      break;
    }
    const hasCr = nlIdx > pos && text[nlIdx - 1] === '\r';
    const contentEnd = hasCr ? nlIdx - 1 : nlIdx;
    lines.push({
      content: text.slice(pos, contentEnd),
      eol: hasCr ? '\r\n' : '\n',
      start: pos,
      end: nlIdx + 1,
    });
    pos = nlIdx + 1;
  }
  return lines;
}

function detectDominantEol(text) {
  let crlfCount = 0;
  let lfCount = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') {
      if (i > 0 && text[i - 1] === '\r') crlfCount += 1;
      else lfCount += 1;
    }
  }
  return (crlfCount > 0 && crlfCount >= lfCount) ? '\r\n' : '\n';
}

function decodeUserJsBuffer(existingBuffer) {
  if (existingBuffer === null || existingBuffer === undefined) {
    return { existed: false, hasBom: false, text: '' };
  }
  if (Buffer.isBuffer(existingBuffer) || existingBuffer instanceof Uint8Array) {
    const buf = Buffer.isBuffer(existingBuffer)
      ? existingBuffer
      : Buffer.from(existingBuffer.buffer, existingBuffer.byteOffset, existingBuffer.byteLength);
    const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
    const bodyBuf = hasBom ? buf.subarray(3) : buf;
    return { existed: true, hasBom, text: bodyBuf.toString('utf8') };
  }
  return null;
}

function scanFirefoxMarkers(text) {
  const lines = splitLinesPreservingOffsets(text);
  const beginIndices = [];
  const endIndices = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].content.trim();
    if (trimmed === FIREFOX_MARKER_BEGIN) beginIndices.push(i);
    if (trimmed === FIREFOX_MARKER_END) endIndices.push(i);
  }
  if (beginIndices.length > 1 || endIndices.length > 1 ||
      beginIndices.length !== endIndices.length ||
      (beginIndices.length === 1 && endIndices[0] <= beginIndices[0])) {
    return { ok: false, error: 'user_js_marker_invalid' };
  }
  return {
    ok: true,
    lines,
    hasManagedBlock: beginIndices.length === 1,
    beginIndex: beginIndices.length === 1 ? beginIndices[0] : -1,
    endIndex: endIndices.length === 1 ? endIndices[0] : -1,
  };
}

function formatFirefoxPrefValue(value) {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (typeof value === 'string' && !value.includes('\0') && !value.includes('\r') && !value.includes('\n')) {
    return JSON.stringify(value);
  }
  throw createPolicyError('invalid_override', 400);
}

/**
 * Pure updater for Firefox `user.js` managed policy block.
 * Preserves leading UTF-8 BOM at byte 0, dominant CRLF/LF line endings, and
 * all non-managed lines verbatim. Fails closed with `user_js_marker_invalid`
 * on duplicate, unclosed, stray, or inverted markers.
 */
export function updateFirefoxUserJsText(existingBuffer, prefs) {
  const decoded = decodeUserJsBuffer(existingBuffer);
  if (!decoded) {
    return { ok: false, error: 'user_js_write_failed' };
  }
  const { hasBom, text } = decoded;
  const eol = detectDominantEol(text);
  const scan = scanFirefoxMarkers(text);
  if (!scan.ok) {
    return { ok: false, error: 'user_js_marker_invalid' };
  }

  let body = text;
  let changed = false;
  let isEmptyAfterRemoval = false;

  if (prefs === null) {
    if (scan.hasManagedBlock) {
      const before = text.slice(0, scan.lines[scan.beginIndex].start);
      const after = text.slice(scan.lines[scan.endIndex].end);
      body = before + after;
      changed = true;
    }
    isEmptyAfterRemoval = body.trim().length === 0;
  } else {
    if (!isPlainObject(prefs)) {
      return { ok: false, error: 'invalid_override' };
    }
    const entries = Object.entries(prefs);
    const prefLines = [];
    for (const [key, value] of entries) {
      if (typeof key !== 'string' || !key.trim() || BANNED_POLICY_KEYS.has(key.trim().toLowerCase())) {
        return { ok: false, error: 'invalid_override' };
      }
      let formatted;
      try {
        formatted = formatFirefoxPrefValue(value);
      } catch {
        return { ok: false, error: 'invalid_override' };
      }
      prefLines.push(`user_pref(${JSON.stringify(key)}, ${formatted});`);
    }
    const managedBlock = [FIREFOX_MARKER_BEGIN, ...prefLines, FIREFOX_MARKER_END].join(eol);
    if (scan.hasManagedBlock) {
      const before = text.slice(0, scan.lines[scan.beginIndex].start);
      const after = text.slice(scan.lines[scan.endIndex].end);
      const endEol = scan.lines[scan.endIndex].eol || eol;
      body = before + managedBlock + endEol + after;
    } else if (text.length === 0) {
      body = managedBlock + eol;
    } else if (text.endsWith('\n')) {
      body = text + managedBlock + eol;
    } else {
      body = text + eol + managedBlock + eol;
    }
    changed = body !== text;
  }

  const bodyBuf = Buffer.from(body, 'utf8');
  const bomBuf = Buffer.from([0xef, 0xbb, 0xbf]);
  const buffer = hasBom ? Buffer.concat([bomBuf, bodyBuf]) : bodyBuf;

  return {
    ok: true,
    buffer,
    text: (hasBom ? '\uFEFF' : '') + body,
    hasBom,
    eol,
    changed,
    hadManagedBlock: scan.hasManagedBlock,
    isEmptyAfterRemoval,
  };
}

function extractFirefoxManagedPrefs(existingBuffer) {
  const decoded = decodeUserJsBuffer(existingBuffer);
  if (!decoded) return { ok: false, error: 'user_js_write_failed' };
  const scan = scanFirefoxMarkers(decoded.text);
  if (!scan.ok) return { ok: false, error: 'user_js_marker_invalid' };
  const prefs = {};
  if (scan.hasManagedBlock) {
    for (let i = scan.beginIndex + 1; i < scan.endIndex; i++) {
      const line = scan.lines[i].content.trim();
      if (!line || line.startsWith('//')) continue;
      const m = /^user_pref\(\s*("(?:\\.|[^"\\])*")\s*,\s*(true|false|-?\d+|"(?:\\.|[^"\\])*")\s*\)\s*;$/.exec(line);
      if (!m) continue;
      try {
        const key = JSON.parse(m[1]);
        const value = JSON.parse(m[2]);
        if (typeof key === 'string' && !RESERVED_OBJ_KEYS.has(key)) {
          prefs[key] = value;
        }
      } catch { /* ignore malformed pref line */ }
    }
  }
  return {
    ok: true,
    existed: decoded.existed,
    hasBom: decoded.hasBom,
    eol: detectDominantEol(decoded.text),
    hasManagedBlock: scan.hasManagedBlock,
    prefs,
  };
}

function validateListSubkeyState(subkeyState) {
  const subkeyExisted = subkeyState?.subkeyExisted === true;
  const rawEntries = Array.isArray(subkeyState?.entries) ? subkeyState.entries : [];
  const entries = [];
  const seenNames = new Set();
  for (const item of rawEntries) {
    if (!item || typeof item !== 'object') {
      return { ok: false, error: 'list_subkey_invalid_entry' };
    }
    const name = item.name;
    const type = item.type;
    const value = item.value;
    if (name === '' && (value === '' || value === null || value === undefined)) {
      continue;
    }
    if (typeof name !== 'string' || !POSITIVE_INT_NAME_RE.test(name)) {
      return { ok: false, error: 'list_subkey_invalid_entry' };
    }
    if (type !== 'String' || typeof value !== 'string') {
      return { ok: false, error: 'list_subkey_invalid_entry' };
    }
    if (seenNames.has(name)) {
      return { ok: false, error: 'list_subkey_invalid_entry' };
    }
    seenNames.add(name);
    entries.push({ name, type: 'String', value });
  }
  entries.sort((a, b) => Number(a.name) - Number(b.name));
  return { ok: true, subkeyExisted, entries };
}

function planListSubkeyAdditions(currentSubkey, desiredPatterns) {
  const validated = validateListSubkeyState(currentSubkey);
  if (!validated.ok) return validated;
  const seenNormalized = new Set(validated.entries.map(e => normalizePolicyUrlPattern(e.value)));
  let maxInt = validated.entries.reduce((m, e) => Math.max(m, Number(e.name)), 0);
  const additions = [];
  const addedPatterns = [];
  for (const pattern of desiredPatterns) {
    if (!AI_SITE_EXCLUSIONS.includes(pattern)) continue;
    const norm = normalizePolicyUrlPattern(pattern);
    if (!norm || seenNormalized.has(norm)) continue;
    maxInt += 1;
    additions.push({ name: String(maxInt), type: 'String', value: pattern });
    addedPatterns.push(pattern);
    seenNormalized.add(norm);
  }
  return {
    ok: true,
    subkeyExisted: validated.subkeyExisted,
    beforeEntries: validated.entries,
    additions,
    addedPatterns,
    snapshot: {
      kind: 'numbered_list_subkey',
      subkeyExisted: validated.subkeyExisted,
      entries: validated.entries.map(e => ({ name: e.name, type: 'String', value: e.value })),
      addedPatterns,
    },
  };
}

function computeListSubkeyRollback(currentSubkey, snapshot) {
  const validated = validateListSubkeyState(currentSubkey);
  if (!validated.ok) return validated;
  const snapEntries = Array.isArray(snapshot?.entries)
    ? snapshot.entries.map(e => ({ name: String(e.name), type: 'String', value: String(e.value) }))
    : [];
  const addedPatterns = Array.isArray(snapshot?.addedPatterns)
    ? snapshot.addedPatterns.map(p => String(p))
    : [];
  const subkeyExisted = snapshot?.subkeyExisted === true;

  let expectedAfter = snapEntries.map(e => ({ ...e }));
  let nextInt = expectedAfter.reduce((m, e) => Math.max(m, Number(e.name)), 0);
  for (const pat of addedPatterns) {
    nextInt += 1;
    expectedAfter.push({ name: String(nextInt), type: 'String', value: pat });
  }
  expectedAfter.sort((a, b) => Number(a.name) - Number(b.name));

  if (deepEqualJson(validated.entries, expectedAfter)) {
    return {
      ok: true,
      entries: snapEntries.map(e => ({ name: e.name, value: e.value })),
      deleteIfEmpty: !subkeyExisted && snapEntries.length === 0,
    };
  }

  const remainingRemoveCounts = new Map();
  for (const pat of addedPatterns) {
    remainingRemoveCounts.set(pat, (remainingRemoveCounts.get(pat) || 0) + 1);
  }
  const keptReversed = [];
  for (let i = validated.entries.length - 1; i >= 0; i--) {
    const entry = validated.entries[i];
    const count = remainingRemoveCounts.get(entry.value) || 0;
    if (count > 0) {
      remainingRemoveCounts.set(entry.value, count - 1);
    } else {
      keptReversed.push(entry);
    }
  }
  const kept = keptReversed.reverse();
  const compacted = kept.map((entry, idx) => ({
    name: String(idx + 1),
    value: entry.value,
  }));
  for (const entry of compacted) {
    if (!PRINTABLE_REG_SZ_RE.test(entry.value)) {
      return { ok: false, error: 'list_subkey_invalid_entry' };
    }
  }
  return {
    ok: true,
    entries: compacted,
    deleteIfEmpty: !subkeyExisted && compacted.length === 0,
  };
}

const PS_GOVERNOR_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$roots = @{
  edge = 'SOFTWARE\\Policies\\Microsoft\\Edge'
  chrome = 'SOFTWARE\\Policies\\Google\\Chrome'
}
$scalars = @{
  edge = @('TotalMemoryLimitMb','SleepingTabsEnabled','SleepingTabsTimeout','StartupBoostEnabled','BackgroundModeEnabled','NewTabPageContentEnabled','HubsSidebarEnabled','EdgeShoppingAssistantEnabled','WindowOcclusionEnabled','HardwareAccelerationModeEnabled')
  chrome = @('TotalMemoryLimitMb','HighEfficiencyModeEnabled','MemorySaverModeSavings','BackgroundModeEnabled','BackForwardCacheEnabled','WindowOcclusionEnabled','HardwareAccelerationModeEnabled')
}
$lists = @{
  edge = 'SleepingTabsBlockedForUrls'
  chrome = 'TabDiscardingExceptions'
}
$aiSet = @('chatgpt.com','gemini.google.com','claude.ai')
function Emit($o) { [Console]::Out.Write(($o | ConvertTo-Json -Depth 8 -Compress)) }
function Read-Vendor($hive, $vendor) {
  $out = @{ scalars = @{}; lists = @{} }
  $k = $hive.OpenSubKey($roots[$vendor], $false)
  if ($null -eq $k) {
    foreach ($ln in @($lists[$vendor])) {
      $out.lists[$ln] = @{ subkeyExisted = $false; entries = @() }
    }
    return $out
  }
  try {
    foreach ($name in $scalars[$vendor]) {
      $val = $k.GetValue($name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
      if ($null -ne $val) {
        $kind = $k.GetValueKind($name).ToString()
        $out.scalars[$name] = @{ present = $true; type = $kind; value = $val }
      }
    }
    $ln = $lists[$vendor]
    $lk = $k.OpenSubKey($ln, $false)
    if ($null -eq $lk) {
      $out.lists[$ln] = @{ subkeyExisted = $false; entries = @() }
    } else {
      try {
        $entries = @()
        foreach ($vn in $lk.GetValueNames()) {
          $vv = $lk.GetValue($vn, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
          $vk = $lk.GetValueKind($vn).ToString()
          if ($vn -eq '' -and ($null -eq $vv -or [string]$vv -eq '')) { continue }
          $entries += @{ name = [string]$vn; type = $vk; value = $vv }
        }
        $out.lists[$ln] = @{ subkeyExisted = $true; entries = @($entries) }
      } finally {
        $lk.Dispose()
      }
    }
  } finally {
    $k.Dispose()
  }
  return $out
}
try {
  $raw = [Console]::In.ReadToEnd()
  if ([string]::IsNullOrEmpty($raw) -or $raw.Length -gt 65536 -or [System.Text.Encoding]::UTF8.GetByteCount($raw) -gt 65536) {
    Emit @{ ok = $false; error = 'ps_payload_too_large' }; exit 1
  }
  $req = $raw | ConvertFrom-Json
  if ($req.op -eq 'read_all') {
    $hkcu = @{
      edge = Read-Vendor ([Microsoft.Win32.Registry]::CurrentUser) 'edge'
      chrome = Read-Vendor ([Microsoft.Win32.Registry]::CurrentUser) 'chrome'
    }
    $hklm = @{
      edge = Read-Vendor ([Microsoft.Win32.Registry]::LocalMachine) 'edge'
      chrome = Read-Vendor ([Microsoft.Win32.Registry]::LocalMachine) 'chrome'
    }
    Emit @{ ok = $true; hkcu = $hkcu; hklm = $hklm }
    exit 0
  }
  if ($req.op -ne 'apply_batch') {
    Emit @{ ok = $false; error = 'reg_write_failed' }; exit 1
  }
  $ops = @($req.ops)
  foreach ($op in $ops) {
    $v = [string]$op.vendor
    if (-not $roots.ContainsKey($v)) { Emit @{ ok = $false; error = 'reg_write_failed' }; exit 1 }
    if ($op.kind -eq 'set_scalar') {
      if ($scalars[$v] -notcontains [string]$op.name -or [string]$op.valueType -ne 'DWord') { Emit @{ ok = $false; error = 'reg_write_failed' }; exit 1 }
      $iv = [int64]$op.value
      if ($iv -lt 0 -or $iv -gt 2147483647) { Emit @{ ok = $false; error = 'reg_write_failed' }; exit 1 }
      if ([string]$op.name -eq 'TotalMemoryLimitMb' -and ($iv -lt 1024 -or $iv -gt 32768)) { Emit @{ ok = $false; error = 'reg_write_failed' }; exit 1 }
    } elseif ($op.kind -eq 'delete_scalar' -or $op.kind -eq 'restore_scalar') {
      if ($scalars[$v] -notcontains [string]$op.name) { Emit @{ ok = $false; error = 'reg_write_failed' }; exit 1 }
      if ($op.kind -eq 'restore_scalar') {
        $vt = [string]$op.valueType
        if (@('DWord','String','ExpandString','QWord') -notcontains $vt) { Emit @{ ok = $false; error = 'reg_write_failed' }; exit 1 }
        if (($vt -eq 'String' -or $vt -eq 'ExpandString') -and ([string]$op.value -notmatch '^[^\\x00-\\x1F\\x7F]{0,2048}$')) { Emit @{ ok = $false; error = 'reg_write_failed' }; exit 1 }
      }
    } elseif ($op.kind -eq 'add_list_entries') {
      if ([string]$op.name -ne $lists[$v]) { Emit @{ ok = $false; error = 'reg_write_failed' }; exit 1 }
      foreach ($e in @($op.entries)) {
        if ([string]$e.name -notmatch '^[1-9]\\d*$' -or ($aiSet -notcontains [string]$e.value)) { Emit @{ ok = $false; error = 'reg_write_failed' }; exit 1 }
      }
      $pk = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($roots[$v], $false)
      if ($null -ne $pk) {
        try {
          $plk = $pk.OpenSubKey([string]$op.name, $false)
          if ($null -ne $plk) {
            try {
              foreach ($vn in $plk.GetValueNames()) {
                $vv = $plk.GetValue($vn, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
                $vk = $plk.GetValueKind($vn).ToString()
                if ($vn -eq '' -and ($null -eq $vv -or [string]$vv -eq '')) { continue }
                if ($vn -notmatch '^[1-9]\\d*$' -or $vk -ne 'String') { Emit @{ ok = $false; error = 'list_subkey_invalid_entry' }; exit 1 }
              }
            } finally {
              $plk.Dispose()
            }
          }
        } finally {
          $pk.Dispose()
        }
      }
    } elseif ($op.kind -eq 'replace_list_subkey') {
      if ([string]$op.name -ne $lists[$v]) { Emit @{ ok = $false; error = 'reg_write_failed' }; exit 1 }
      foreach ($e in @($op.entries)) {
        if ([string]$e.name -notmatch '^[1-9]\\d*$' -or ([string]$e.value -notmatch '^[^\\x00-\\x1F\\x7F]{1,2048}$')) { Emit @{ ok = $false; error = 'list_subkey_invalid_entry' }; exit 1 }
      }
    } else {
      Emit @{ ok = $false; error = 'reg_write_failed' }; exit 1
    }
  }
  foreach ($op in $ops) {
    $v = [string]$op.vendor
    $rootKey = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($roots[$v], $true)
    try {
      if ($op.kind -eq 'set_scalar') {
        $rootKey.SetValue([string]$op.name, [int]$op.value, [Microsoft.Win32.RegistryValueKind]::DWord)
      } elseif ($op.kind -eq 'delete_scalar') {
        if ($null -ne $rootKey.GetValue([string]$op.name, $null)) { $rootKey.DeleteValue([string]$op.name, $false) }
      } elseif ($op.kind -eq 'restore_scalar') {
        $vt = [string]$op.valueType
        if ($vt -eq 'DWord') { $rootKey.SetValue([string]$op.name, [int]$op.value, [Microsoft.Win32.RegistryValueKind]::DWord) }
        elseif ($vt -eq 'QWord') { $rootKey.SetValue([string]$op.name, [int64]$op.value, [Microsoft.Win32.RegistryValueKind]::QWord) }
        elseif ($vt -eq 'ExpandString') { $rootKey.SetValue([string]$op.name, [string]$op.value, [Microsoft.Win32.RegistryValueKind]::ExpandString) }
        else { $rootKey.SetValue([string]$op.name, [string]$op.value, [Microsoft.Win32.RegistryValueKind]::String) }
      } elseif ($op.kind -eq 'add_list_entries') {
        $lk = $rootKey.CreateSubKey([string]$op.name, $true)
        try {
          foreach ($vn in $lk.GetValueNames()) {
            $vv = $lk.GetValue($vn, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
            $vk = $lk.GetValueKind($vn).ToString()
            if ($vn -eq '' -and ($null -eq $vv -or [string]$vv -eq '')) { continue }
            if ($vn -notmatch '^[1-9]\\d*$' -or $vk -ne 'String') { throw 'list_subkey_invalid_entry' }
          }
          foreach ($e in @($op.entries)) {
            $lk.SetValue([string]$e.name, [string]$e.value, [Microsoft.Win32.RegistryValueKind]::String)
          }
        } finally {
          $lk.Dispose()
        }
      } elseif ($op.kind -eq 'replace_list_subkey') {
        $entries = @($op.entries)
        if ($entries.Count -eq 0 -and [bool]$op.deleteIfEmpty) {
          $subCheck = $rootKey.OpenSubKey([string]$op.name, $false)
          if ($null -ne $subCheck) {
            try {
              $hasChildren = $subCheck.SubKeyCount -gt 0
            } finally {
              $subCheck.Dispose()
            }
            if (-not $hasChildren) {
              $rootKey.DeleteSubKey([string]$op.name, $false)
            }
          }
        } else {
          $lk = $rootKey.CreateSubKey([string]$op.name, $true)
          try {
            foreach ($vn in @($lk.GetValueNames())) { $lk.DeleteValue($vn, $false) }
            foreach ($e in $entries) {
              $lk.SetValue([string]$e.name, [string]$e.value, [Microsoft.Win32.RegistryValueKind]::String)
            }
          } finally {
            $lk.Dispose()
          }
        }
      }
    } finally {
      $rootKey.Dispose()
    }
  }
  Emit @{ ok = $true }
  exit 0
} catch {
  $errMsg = [string]$_.Exception.Message
  $errOut = if ($errMsg -eq 'list_subkey_invalid_entry') { 'list_subkey_invalid_entry' } elseif ($null -ne $req -and $req.op -eq 'read_all') { 'reg_read_failed' } else { 'reg_write_failed' }
  Emit @{ ok = $false; error = $errOut }
  exit 1
}
`.trim();

const PS_GOVERNOR_ENCODED = Buffer.from(PS_GOVERNOR_SCRIPT, 'utf16le').toString('base64');
const PS_LIST_PROCESSES_SCRIPT = `[Console]::OutputEncoding=[Text.Encoding]::UTF8; @(Get-Process -ErrorAction SilentlyContinue | ForEach-Object { $_.ProcessName }) | ConvertTo-Json -Compress`;
const PS_LIST_PROCESSES_ENCODED = Buffer.from(PS_LIST_PROCESSES_SCRIPT, 'utf16le').toString('base64');

function spawnEncodedPowerShell(encodedCommand, stdinJson = null, timeoutMs = PS_TIMEOUT_MS) {
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let settled = false;
    let child = null;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { child?.kill(); } catch { /* ignore */ }
      finish({ ok: false, error: 'ps_timeout' });
    }, timeoutMs);
    timer.unref?.();

    try {
      child = spawn(
        'powershell.exe',
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodedCommand],
        { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
      );
    } catch {
      finish({ ok: false, error: 'ps_spawn_failed' });
      return;
    }

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdoutBytes += Buffer.byteLength(chunk, 'utf8');
      if (stdoutBytes > PS_OUTPUT_MAX_BYTES) {
        try { child.kill(); } catch { /* ignore */ }
        finish({ ok: false, error: 'ps_output_too_large' });
        return;
      }
      stdout += chunk;
    });
    child.stderr.on('data', chunk => {
      if (stderr.length < 4096) stderr += chunk.slice(0, 4096 - stderr.length);
    });
    child.on('error', () => {
      finish({ ok: false, error: 'ps_spawn_failed' });
    });
    child.on('close', code => {
      if (settled) return;
      if (!stdout.trim()) {
        finish({ ok: false, error: code === 0 ? 'ps_empty_output' : 'ps_exit_failed' });
        return;
      }
      try {
        const parsed = JSON.parse(stdout.trim());
        finish({ ok: code === 0, data: parsed });
      } catch {
        finish({ ok: false, error: 'ps_invalid_json' });
      }
    });

    try {
      if (stdinJson !== null) child.stdin.write(stdinJson, 'utf8');
      child.stdin.end();
    } catch {
      finish({ ok: false, error: 'ps_stdin_failed' });
    }
  });
}

async function defaultRunPowerShell(payload) {
  let json;
  try {
    json = JSON.stringify(payload);
  } catch {
    return { ok: false, error: payload?.op === 'read_all' ? 'reg_read_failed' : 'reg_write_failed' };
  }
  if (!json || Buffer.byteLength(json, 'utf8') > PS_STDIN_MAX_BYTES) {
    return { ok: false, error: 'ps_payload_too_large' };
  }
  const res = await spawnEncodedPowerShell(PS_GOVERNOR_ENCODED, json);
  if (!res.data || typeof res.data !== 'object') {
    return { ok: false, error: payload?.op === 'read_all' ? 'reg_read_failed' : 'reg_write_failed' };
  }
  if (res.data.ok !== true) {
    const known = new Set(['list_subkey_invalid_entry', 'reg_read_failed', 'reg_write_failed', 'ps_payload_too_large']);
    const errCode = typeof res.data.error === 'string' && known.has(res.data.error)
      ? res.data.error
      : (payload?.op === 'read_all' ? 'reg_read_failed' : 'reg_write_failed');
    return { ok: false, error: errCode };
  }
  return res.data;
}

async function defaultListRunningProcesses() {
  const res = await spawnEncodedPowerShell(PS_LIST_PROCESSES_ENCODED, null, 8000);
  if (!res.ok) return [];
  if (Array.isArray(res.data)) return res.data.filter(x => typeof x === 'string');
  if (typeof res.data === 'string') return [res.data];
  return [];
}

function emptyVendorRegistryState(vendor) {
  return {
    scalars: {},
    lists: {
      [ALLOWLISTED_LIST_SUBKEYS[vendor]]: { subkeyExisted: false, entries: [] },
    },
  };
}

function normalizeRegistryReadResult(raw) {
  if (!raw || raw.ok !== true || !isPlainObject(raw.hkcu)) {
    return { ok: false, error: 'reg_read_failed' };
  }
  const normalizeVendor = (src, vendor) => {
    if (!isPlainObject(src)) return emptyVendorRegistryState(vendor);
    const scalars = {};
    if (isPlainObject(src.scalars)) {
      for (const key of ALLOWLISTED_SCALAR_KEYS[vendor]) {
        const entry = safeOwn(src.scalars, key);
        if (isPlainObject(entry) && entry.present === true) {
          scalars[key] = {
            present: true,
            type: typeof entry.type === 'string' ? entry.type : 'DWord',
            value: entry.value,
          };
        }
      }
    }
    const listName = ALLOWLISTED_LIST_SUBKEYS[vendor];
    const rawList = isPlainObject(src.lists) ? safeOwn(src.lists, listName) : null;
    const listState = isPlainObject(rawList)
      ? {
          subkeyExisted: rawList.subkeyExisted === true,
          entries: Array.isArray(rawList.entries)
            ? rawList.entries.map(e => ({
                name: e?.name === undefined || e?.name === null ? '' : String(e.name),
                type: typeof e?.type === 'string' ? e.type : '',
                value: e?.value === undefined || e?.value === null ? '' : String(e.value),
              }))
            : [],
        }
      : { subkeyExisted: false, entries: [] };
    return { scalars, lists: { [listName]: listState } };
  };
  return {
    ok: true,
    hkcu: {
      edge: normalizeVendor(raw.hkcu.edge, 'edge'),
      chrome: normalizeVendor(raw.hkcu.chrome, 'chrome'),
    },
    hklm: {
      edge: normalizeVendor(raw.hklm?.edge, 'edge'),
      chrome: normalizeVendor(raw.hklm?.chrome, 'chrome'),
    },
  };
}

function resolveDesiredPresetConfig(input = {}) {
  if (input !== null && typeof input !== 'object') {
    return { ok: false, error: 'invalid_preset', status: 400 };
  }
  const presetName = input?.preset === undefined ? 'balanced' : input.preset;
  if (typeof presetName !== 'string' || !Object.hasOwn(BROWSER_POLICY_PRESETS, presetName)) {
    return { ok: false, error: 'invalid_preset', status: 400 };
  }
  const base = BROWSER_POLICY_PRESETS[presetName];
  let limitMb = base.totalMemoryLimitMb;
  if (input?.limitMb !== undefined) {
    if (typeof input.limitMb !== 'number' || !Number.isInteger(input.limitMb) ||
        input.limitMb < 1024 || input.limitMb > 32768) {
      return { ok: false, error: 'invalid_limit_mb', status: 400 };
    }
    limitMb = input.limitMb;
  }
  if (input?.disableHardwareAcceleration !== undefined && typeof input.disableHardwareAcceleration !== 'boolean') {
    return { ok: false, error: 'invalid_override', status: 400 };
  }
  if (input?.excludeAiSites !== undefined && typeof input.excludeAiSites !== 'boolean') {
    return { ok: false, error: 'invalid_override', status: 400 };
  }
  const disableHardwareAcceleration = input?.disableHardwareAcceleration === true;
  const excludeAiSites = input?.excludeAiSites === true;

  const edge = { ...base.edge, TotalMemoryLimitMb: limitMb };
  const chrome = { ...base.chrome, TotalMemoryLimitMb: limitMb };
  const firefox = { ...base.firefox };
  if (disableHardwareAcceleration) {
    edge.HardwareAccelerationModeEnabled = 0;
    chrome.HardwareAccelerationModeEnabled = 0;
    firefox['gfx.webrender.software'] = true;
  }
  for (const key of Object.keys(firefox)) {
    if (BANNED_POLICY_KEYS.has(key.toLowerCase())) {
      return { ok: false, error: 'invalid_override', status: 400 };
    }
  }
  return {
    ok: true,
    preset: presetName,
    overrides: { limitMb, disableHardwareAcceleration, excludeAiSites },
    edge,
    chrome,
    firefox,
    aiExclusions: excludeAiSites ? [...AI_SITE_EXCLUSIONS] : [],
  };
}

function emptyConflicts() {
  return {
    prolassoIniFound: false,
    smartTrimAggressive: false,
    foregroundBoostRealtime: false,
    dualOptimizerConflict: false,
    efficiencyModeEnabled: false,
    items: [],
  };
}

/**
 * Create an injectable, opt-in Browser Resource Governor.
 * Zero real host mutations occur unless `apply` (with confirmed scoped planToken)
 * or `rollback` (with `confirm: true`) is explicitly invoked.
 */
export function createBrowserResourceGovernor({
  platform = process.platform,
  env = process.env,
  fsImpl = fs,
  runPowerShell = defaultRunPowerShell,
  listRunningProcesses = defaultListRunningProcesses,
  now = () => Date.now(),
  sleep = defaultSleep,
  pidAlive = isPidAlive,
  dataDir = null,
  eventLog = null,
  wkuGuardReceiptPath = undefined,
} = {}) {
  const isWindows = platform === 'win32';
  const defaultWkuProgramFiles =
    typeof env?.PROGRAMFILES === 'string' && env.PROGRAMFILES.trim()
      ? env.PROGRAMFILES
      : (typeof env?.ProgramFiles === 'string' && env.ProgramFiles.trim()
        ? env.ProgramFiles
        : (env === process.env ? 'C:\\Program Files' : null));
  const resolvedWkuGuardReceiptPath = wkuGuardReceiptPath !== undefined
    ? (typeof wkuGuardReceiptPath === 'string' && wkuGuardReceiptPath.trim() ? wkuGuardReceiptPath : null)
    : (isWindows && defaultWkuProgramFiles ? path.join(defaultWkuProgramFiles, 'WkuPressureGuard', 'install.json') : null);
  const pendingPlans = new Map();
  const profileMap = new Map();

  function hasWkuPressureGuardInstalled() {
    if (!resolvedWkuGuardReceiptPath) return false;
    try {
      const st = fsImpl.lstatSync(resolvedWkuGuardReceiptPath);
      return Boolean(st && !st.isSymbolicLink() && st.isFile());
    } catch {
      return false;
    }
  }

  function getBackupsDir() {
    return typeof dataDir === 'string' && dataDir.trim() ? path.join(dataDir, BACKUPS_DIR_NAME) : null;
  }

  function getStatePath() {
    return typeof dataDir === 'string' && dataDir.trim() ? path.join(dataDir, STATE_FILE_NAME) : null;
  }

  function getLockPath() {
    return typeof dataDir === 'string' && dataDir.trim() ? path.join(dataDir, LOCK_FILE_NAME) : null;
  }

  function ensureSafeDirectory(dirPath, { create = false } = {}) {
    try {
      const st = fsImpl.lstatSync(dirPath);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
      return true;
    } catch (err) {
      if (err?.code === 'ENOENT' && create) {
        try {
          fsImpl.mkdirSync(dirPath, { recursive: true });
          const st = fsImpl.lstatSync(dirPath);
          return !st.isSymbolicLink() && st.isDirectory();
        } catch {
          return false;
        }
      }
      return false;
    }
  }

  function verifyRegularNoSymlinkFile(filePath, maxBytes) {
    let st;
    try {
      st = fsImpl.lstatSync(filePath);
    } catch (err) {
      if (err?.code === 'ENOENT') return { ok: false, missing: true };
      return { ok: false, missing: false, error: 'unsafe_file' };
    }
    if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1 || st.size > maxBytes) {
      return { ok: false, missing: false, error: 'unsafe_file' };
    }
    return { ok: true, stat: st };
  }

  async function writeBufferAtomicWithRetry(targetPath, buffer, errorCode = 'user_js_write_failed') {
    const dir = path.dirname(targetPath);
    if (!ensureSafeDirectory(dir, { create: false })) {
      throw createPolicyError(errorCode === 'user_js_write_failed' ? 'user_js_symlink_blocked' : errorCode, 400);
    }
    try {
      const cur = fsImpl.lstatSync(targetPath);
      if (cur.isSymbolicLink() || !cur.isFile() || cur.nlink !== 1) {
        throw createPolicyError(errorCode === 'user_js_write_failed' ? 'user_js_symlink_blocked' : errorCode, 400);
      }
    } catch (err) {
      if (err?.policyCode) throw err;
      if (err?.code !== 'ENOENT') throw createPolicyError(errorCode, 500);
    }
    const base = path.basename(targetPath);
    const tmpPath = errorCode === 'user_js_write_failed'
      ? path.join(dir, `.${base}.ac-${crypto.randomBytes(6).toString('hex')}.tmp`)
      : path.join(dir, `${base}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`);
    try {
      fsImpl.writeFileSync(tmpPath, buffer, { mode: 0o600 });
      let lastErr = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        try {
          fsImpl.renameSync(tmpPath, targetPath);
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          if (RETRYABLE_FS_CODES.has(err?.code) && attempt < 5) {
            await sleep(20 + attempt * 20);
            continue;
          }
          break;
        }
      }
      if (lastErr) throw createPolicyError(errorCode, 500);
      if (platform !== 'win32') {
        try { fsImpl.chmodSync?.(targetPath, 0o600); } catch { /* ignore */ }
      }
    } catch (err) {
      try { fsImpl.unlinkSync(tmpPath); } catch { /* ignore */ }
      if (err?.policyCode) throw err;
      throw createPolicyError(errorCode, 500);
    }
  }

  async function unlinkWithRetry(targetPath) {
    let lastErr = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        fsImpl.unlinkSync(targetPath);
        return;
      } catch (err) {
        if (err?.code === 'ENOENT') return;
        lastErr = err;
        if (RETRYABLE_FS_CODES.has(err?.code) && attempt < 5) {
          await sleep(20 + attempt * 20);
          continue;
        }
        break;
      }
    }
    if (lastErr) throw createPolicyError('user_js_write_failed', 500);
  }

  function acquirePolicyLock() {
    const lockPath = getLockPath();
    if (!lockPath) {
      return { ok: false, error: 'state_write_failed', status: 500 };
    }
    if (!ensureSafeDirectory(dataDir, { create: true })) {
      return { ok: false, error: 'browser_policy_in_progress', status: 409 };
    }
    const token = crypto.randomBytes(8).toString('hex');
    for (let attempt = 0; attempt < 2; attempt++) {
      let fd = null;
      try {
        fd = fsImpl.openSync(lockPath, 'wx', 0o600);
        const payload = JSON.stringify({ pid: process.pid, at: now(), token }) + '\n';
        fsImpl.writeSync(fd, payload);
        fsImpl.closeSync(fd);
        fd = null;
        return {
          ok: true,
          release() {
            try {
              const check = verifyRegularNoSymlinkFile(lockPath, 4096);
              if (!check.ok) return;
              const raw = fsImpl.readFileSync(lockPath, 'utf8');
              const parsed = JSON.parse(raw);
              if (parsed?.token === token) {
                fsImpl.unlinkSync(lockPath);
              }
            } catch { /* ignore */ }
          },
        };
      } catch (err) {
        if (fd !== null) {
          try { fsImpl.closeSync(fd); } catch { /* ignore */ }
        }
        if (err?.code !== 'EEXIST') {
          return { ok: false, error: 'browser_policy_in_progress', status: 409 };
        }
        let stale = false;
        let staleRaw = null;
        try {
          const st = fsImpl.lstatSync(lockPath);
          if (!st.isSymbolicLink() && st.isFile() && st.nlink === 1 && st.size <= 4096) {
            const curNow = now();
            staleRaw = fsImpl.readFileSync(lockPath, 'utf8');
            try {
              const parsed = JSON.parse(staleRaw);
              const pid = Number(parsed?.pid);
              const at = Number(parsed?.at);
              const deadPid = Number.isInteger(pid) && pid > 0 && !pidAlive(pid);
              const expired = Number.isFinite(at) ? (curNow - at) > LOCK_STALE_MS : (curNow - st.mtimeMs) > LOCK_STALE_MS;
              stale = deadPid || expired;
            } catch {
              stale = (curNow - st.mtimeMs) > LOCK_STALE_MS;
            }
          }
        } catch {
          stale = false;
        }
        if (stale && attempt === 0) {
          const tombPath = `${lockPath}.stale.${crypto.randomBytes(6).toString('hex')}.tmp`;
          try {
            // Re-verify bytes match before atomic tombstone rename so concurrent new lockfiles cannot be deleted.
            const checkBefore = verifyRegularNoSymlinkFile(lockPath, 4096);
            if (!checkBefore.ok || fsImpl.readFileSync(lockPath, 'utf8') !== staleRaw) continue;
            fsImpl.renameSync(lockPath, tombPath);
            try {
              if (fsImpl.readFileSync(tombPath, 'utf8') !== staleRaw) {
                // Lost a narrow race against a fresh lockfile; ignore deletion rather than corrupting state.
              }
            } catch { /* ignore */ }
            try { fsImpl.unlinkSync(tombPath); } catch { /* ignore */ }
            continue;
          } catch {
            try { fsImpl.unlinkSync(tombPath); } catch { /* ignore */ }
          }
        }
        return { ok: false, error: 'browser_policy_in_progress', status: 409 };
      }
    }
    return { ok: false, error: 'browser_policy_in_progress', status: 409 };
  }

  function detectInstalledBrowsers() {
    const roots = [
      env?.PROGRAMFILES || env?.ProgramFiles,
      env?.['PROGRAMFILES(X86)'] || env?.['ProgramFiles(x86)'],
      env?.LOCALAPPDATA,
    ].filter(v => typeof v === 'string' && v.trim());
    return BROWSER_CHANNEL_SPECS.map(spec => {
      let installed = false;
      for (const root of roots) {
        for (const rel of spec.relPaths) {
          const candidate = path.join(root, rel);
          try {
            const st = fsImpl.lstatSync(candidate);
            if (!st.isSymbolicLink() && st.isFile()) {
              installed = true;
              break;
            }
          } catch { /* ignore */ }
        }
        if (installed) break;
      }
      return {
        id: spec.id,
        family: spec.family,
        channel: spec.channel,
        installed,
      };
    });
  }

  function discoverFirefoxProfiles() {
    profileMap.clear();
    const appData = env?.APPDATA;
    if (typeof appData !== 'string' || !appData.trim()) return [];
    const ffRoot = path.join(appData, 'Mozilla', 'Firefox');
    const profilesRoot = path.join(ffRoot, 'Profiles');
    if (!ensureSafeDirectory(ffRoot) || !ensureSafeDirectory(profilesRoot)) return [];
    let realProfilesRoot;
    try {
      realProfilesRoot = readRealPathNative(fsImpl, profilesRoot);
    } catch {
      return [];
    }
    const iniPath = path.join(ffRoot, 'profiles.ini');
    const iniCheck = verifyRegularNoSymlinkFile(iniPath, PROFILES_INI_MAX_BYTES);
    if (!iniCheck.ok) return [];
    let iniText;
    try {
      iniText = fsImpl.readFileSync(iniPath).toString('utf8').replace(/\uFEFF/g, '');
    } catch {
      return [];
    }

    const sections = [];
    let current = null;
    for (const line of iniText.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith(';') || trimmed.startsWith('#')) continue;
      const m = /^\[([^\]]+)\]$/.exec(trimmed);
      if (m) {
        const name = m[1].trim();
        current = /^Profile\d+$/i.test(name) ? { path: '', isRelative: '1', isDefault: false } : null;
        if (current) sections.push(current);
        continue;
      }
      if (!current) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const k = trimmed.slice(0, eq).trim().toLowerCase();
      const v = trimmed.slice(eq + 1).trim();
      if (k === 'path') current.path = v;
      else if (k === 'isrelative') current.isRelative = v;
      else if (k === 'default') current.isDefault = v === '1';
    }

    const profiles = [];
    const seenIds = new Set();
    for (const sec of sections) {
      if (!sec.path) continue;
      const candidateDir = sec.isRelative === '0'
        ? path.resolve(sec.path)
        : path.resolve(ffRoot, sec.path);
      if (!ensureSafeDirectory(candidateDir)) continue;
      let realCandidate;
      try {
        realCandidate = readRealPathNative(fsImpl, candidateDir);
      } catch {
        continue;
      }
      if (!isStrictChildPath(realCandidate, realProfilesRoot, platform)) continue;
      const relFolder = path.relative(realProfilesRoot, realCandidate);
      const hashInput = platform === 'win32' ? relFolder.toLowerCase() : relFolder;
      const id = `ff-${crypto.createHash('sha256').update(hashInput, 'utf8').digest('hex').slice(0, 12)}`;
      if (seenIds.has(id)) continue;
      seenIds.add(id);

      const userJsPath = path.join(realCandidate, 'user.js');
      let exists = false;
      let hasManagedBlock = false;
      let hasBom = false;
      let markerInvalid = false;
      let symlinkBlocked = false;
      let unreadable = false;
      let managedPrefs = {};

      const fileCheck = verifyRegularNoSymlinkFile(userJsPath, USER_JS_MAX_BYTES);
      if (fileCheck.ok) {
        exists = true;
        try {
          const buf = fsImpl.readFileSync(userJsPath);
          const extracted = extractFirefoxManagedPrefs(buf);
          if (!extracted.ok) {
            markerInvalid = extracted.error === 'user_js_marker_invalid';
          } else {
            hasBom = extracted.hasBom;
            hasManagedBlock = extracted.hasManagedBlock;
            managedPrefs = extracted.prefs;
          }
        } catch {
          unreadable = true;
        }
      } else if (!fileCheck.missing) {
        symlinkBlocked = true;
      }

      profileMap.set(id, { id, dir: realCandidate, userJsPath });
      profiles.push({
        id,
        isDefault: sec.isDefault,
        exists,
        hasBom,
        hasManagedBlock,
        markerInvalid,
        symlinkBlocked,
        unreadable,
        managedPrefs,
      });
    }
    return profiles;
  }

  async function inspectConflicts() {
    const conflicts = emptyConflicts();
    const programData = typeof env?.ProgramData === 'string' && env.ProgramData.trim()
      ? env.ProgramData
      : (typeof env?.PROGRAMDATA === 'string' && env.PROGRAMDATA.trim() ? env.PROGRAMDATA : 'C:\\ProgramData');
    const iniPath = path.join(programData, 'ProcessLasso', 'config', 'prolasso.ini');

    let parsedIni = null;
    const iniCheck = verifyRegularNoSymlinkFile(iniPath, PROLASSO_INI_MAX_BYTES);
    if (iniCheck.ok) {
      try {
        const buf = fsImpl.readFileSync(iniPath);
        parsedIni = parseProlassoIni(buf);
        conflicts.prolassoIniFound = true;
      } catch {
        parsedIni = null;
      }
    } else if (!iniCheck.missing) {
      conflicts.items.push({
        code: 'prolasso_ini_skipped',
        severity: 'warn',
        message: sanitizeText('Process Lasso config was skipped because it failed file safety checks.', 180),
      });
    }

    let rawProcs = [];
    try {
      rawProcs = await listRunningProcesses();
    } catch {
      rawProcs = [];
    }
    const procNames = new Set();
    if (Array.isArray(rawProcs)) {
      for (const item of rawProcs) {
        const name = typeof item === 'string'
          ? item
          : (typeof item?.ProcessName === 'string' ? item.ProcessName : (typeof item?.name === 'string' ? item.name : ''));
        if (name) {
          procNames.add(name.trim().toLowerCase().replace(/\.exe$/, ''));
        }
      }
    }
    const hasEnergyStarX = procNames.has('energystarx');
    const hasProcessLasso = procNames.has('processlasso') || procNames.has('processgovernor');

    if (parsedIni) {
      conflicts.smartTrimAggressive = parsedIni.smartTrimAggressive;
      conflicts.foregroundBoostRealtime = parsedIni.foregroundBoostRealtime;
      conflicts.efficiencyModeEnabled = parsedIni.useEfficiencyMode && hasEnergyStarX;
    }
    conflicts.dualOptimizerConflict = hasEnergyStarX && hasProcessLasso;

    if (conflicts.smartTrimAggressive) {
      conflicts.items.push({
        code: 'smart_trim_aggressive',
        severity: 'warn',
        message: sanitizeText('Process Lasso SmartTrim settings are aggressive and can trigger pagefile thrashing.', 180),
      });
    }
    if (conflicts.foregroundBoostRealtime) {
      conflicts.items.push({
        code: 'foreground_boost_realtime',
        severity: 'warn',
        message: sanitizeText('Process Lasso ForegroundBoostPriorityClass is set to RealTime (0x100), which can stall input and audio.', 180),
      });
    }
    if (conflicts.dualOptimizerConflict) {
      conflicts.items.push({
        code: 'dual_optimizer_conflict',
        severity: 'warn',
        message: sanitizeText('Energy Star X and Process Lasso are running concurrently; overlapping memory governors can thrash.', 180),
      });
    }
    if (conflicts.efficiencyModeEnabled) {
      conflicts.items.push({
        code: 'efficiency_mode_enabled',
        severity: 'info',
        message: sanitizeText('Efficiency Mode is enabled alongside Energy Star X.', 180),
      });
    }
    return conflicts;
  }

  function readRawStateFile() {
    const statePath = getStatePath();
    if (!statePath) return null;
    const check = verifyRegularNoSymlinkFile(statePath, STATE_MAX_BYTES);
    if (!check.ok) return null;
    try {
      const parsed = JSON.parse(fsImpl.readFileSync(statePath, 'utf8'));
      return isPlainObject(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  function readStateFile() {
    const parsed = readRawStateFile();
    if (!parsed) return null;
    if (typeof parsed.lastAppliedSnapshotId === 'string' && SNAPSHOT_ID_RE.test(parsed.lastAppliedSnapshotId)) {
      return {
        snapshotId: parsed.lastAppliedSnapshotId,
        preset: typeof parsed.lastAppliedPreset === 'string' && Object.hasOwn(BROWSER_POLICY_PRESETS, parsed.lastAppliedPreset)
          ? parsed.lastAppliedPreset
          : null,
        at: toIsoOrNull(parsed.lastAppliedAt),
      };
    }
    return null;
  }

  async function writeStateFile(stateObj) {
    const statePath = getStatePath();
    if (!statePath || !ensureSafeDirectory(dataDir, { create: true })) return;
    await writeBufferAtomicWithRetry(
      statePath,
      Buffer.from(JSON.stringify(stateObj, null, 2) + '\n', 'utf8'),
      'state_write_failed',
    );
  }

  function loadSnapshotById(snapshotId) {
    if (typeof snapshotId !== 'string' || !SNAPSHOT_ID_RE.test(snapshotId)) {
      return { ok: false, error: 'snapshot_invalid', status: 400 };
    }
    const backupsDir = getBackupsDir();
    if (!backupsDir || !ensureSafeDirectory(backupsDir)) {
      return { ok: false, error: 'snapshot_not_found', status: 404 };
    }
    let realBackupsDir;
    try {
      realBackupsDir = readRealPathNative(fsImpl, backupsDir);
    } catch {
      return { ok: false, error: 'snapshot_invalid', status: 400 };
    }
    const snapPath = path.join(backupsDir, `${snapshotId}.json`);
    const check = verifyRegularNoSymlinkFile(snapPath, SNAPSHOT_MAX_BYTES);
    if (!check.ok) {
      return check.missing
        ? { ok: false, error: 'snapshot_not_found', status: 404 }
        : { ok: false, error: 'snapshot_invalid', status: 400 };
    }
    let realSnapPath;
    try {
      realSnapPath = readRealPathNative(fsImpl, snapPath);
    } catch {
      return { ok: false, error: 'snapshot_invalid', status: 400 };
    }
    if (!isStrictChildPath(realSnapPath, realBackupsDir, platform)) {
      return { ok: false, error: 'snapshot_invalid', status: 400 };
    }
    try {
      const parsed = JSON.parse(fsImpl.readFileSync(snapPath, 'utf8'));
      if (!isPlainObject(parsed) || parsed.snapshotId !== snapshotId) {
        return { ok: false, error: 'snapshot_invalid', status: 400 };
      }
      return { ok: true, snapshot: parsed };
    } catch {
      return { ok: false, error: 'snapshot_invalid', status: 400 };
    }
  }

  function listSnapshotsSync() {
    const backupsDir = getBackupsDir();
    if (!backupsDir || !ensureSafeDirectory(backupsDir)) return [];
    let entries;
    try {
      entries = fsImpl.readdirSync(backupsDir);
    } catch {
      return [];
    }
    const ids = [];
    for (const file of entries) {
      const m = /^(\d{13}-[a-f0-9]{12})\.json$/.exec(file);
      if (m) ids.push(m[1]);
    }
    ids.sort((a, b) => (a < b ? 1 : (a > b ? -1 : 0)));
    const out = [];
    for (const id of ids) {
      const loaded = loadSnapshotById(id);
      if (!loaded.ok) continue;
      const s = loaded.snapshot;
      out.push({
        snapshotId: id,
        createdAt: toIsoOrNull(s.createdAt),
        preset: typeof s.preset === 'string' && Object.hasOwn(BROWSER_POLICY_PRESETS, s.preset) ? s.preset : null,
        changeCount: Number.isInteger(s.changeCount) ? s.changeCount : 0,
      });
    }
    return out;
  }

  function pruneOldSnapshots() {
    const backupsDir = getBackupsDir();
    if (!backupsDir || !ensureSafeDirectory(backupsDir)) return;
    let entries;
    try {
      entries = fsImpl.readdirSync(backupsDir);
    } catch {
      return;
    }
    const ids = entries
      .map(file => /^(\d{13}-[a-f0-9]{12})\.json$/.exec(file)?.[1] || null)
      .filter(Boolean)
      .sort((a, b) => (a < b ? 1 : (a > b ? -1 : 0)));
    for (let i = SNAPSHOT_MAX_COUNT; i < ids.length; i++) {
      const oldPath = path.join(backupsDir, `${ids[i]}.json`);
      try {
        const st = fsImpl.lstatSync(oldPath);
        if (!st.isSymbolicLink() && st.isFile() && st.nlink === 1) {
          fsImpl.unlinkSync(oldPath);
        }
      } catch { /* ignore */ }
    }
  }

  async function saveSnapshot(snapshot) {
    const backupsDir = getBackupsDir();
    if (!backupsDir || !ensureSafeDirectory(backupsDir, { create: true })) {
      throw createPolicyError('snapshot_write_failed', 500);
    }
    const snapPath = path.join(backupsDir, `${snapshot.snapshotId}.json`);
    const body = Buffer.from(JSON.stringify(snapshot, null, 2) + '\n', 'utf8');
    if (body.length > SNAPSHOT_MAX_BYTES) {
      throw createPolicyError('snapshot_write_failed', 500);
    }
    await writeBufferAtomicWithRetry(snapPath, body, 'snapshot_write_failed');
    pruneOldSnapshots();
  }

  function summarizeHkcu(hkcu) {
    const summarizeVendor = vendor => {
      const src = hkcu?.[vendor] || emptyVendorRegistryState(vendor);
      const summary = {};
      for (const [k, v] of Object.entries(src.scalars || {})) {
        summary[k] = v.value;
      }
      const listName = ALLOWLISTED_LIST_SUBKEYS[vendor];
      const listObj = src.lists?.[listName];
      if (listObj?.subkeyExisted) {
        summary[listName] = Array.isArray(listObj.entries) ? listObj.entries.length : 0;
      }
      return summary;
    };
    return {
      edge: summarizeVendor('edge'),
      chrome: summarizeVendor('chrome'),
    };
  }

  function collectHklmShadows(hklm) {
    const shadows = [];
    for (const vendor of ['edge', 'chrome']) {
      const src = hklm?.[vendor];
      if (!src) continue;
      for (const [k, v] of Object.entries(src.scalars || {})) {
        if (v?.present) shadows.push({ family: vendor, key: k, value: v.value });
      }
      const listName = ALLOWLISTED_LIST_SUBKEYS[vendor];
      if (src.lists?.[listName]?.subkeyExisted) {
        shadows.push({
          family: vendor,
          key: listName,
          value: Array.isArray(src.lists[listName].entries) ? src.lists[listName].entries.length : 0,
        });
      }
    }
    return shadows;
  }

  async function readRegistryState() {
    try {
      const raw = await runPowerShell({ op: 'read_all' });
      return normalizeRegistryReadResult(raw);
    } catch {
      return { ok: false, error: 'reg_read_failed' };
    }
  }

  function buildChangesFromState(desired, regState, firefoxProfiles) {
    const changes = [];
    const warnings = [];
    const hklmSet = new Set(
      collectHklmShadows(regState.hklm).map(item => `${item.family}:${item.key}`),
    );
    const registrySnapshots = { scalars: [], lists: [] };
    const registryOps = [];
    const firefoxTargets = new Map();

    for (const vendor of ['edge', 'chrome']) {
      const vendorDesired = desired[vendor];
      const curScalars = regState.hkcu[vendor].scalars;
      for (const [key, desiredVal] of Object.entries(vendorDesired)) {
        const curEntry = Object.hasOwn(curScalars, key) ? curScalars[key] : null;
        const before = curEntry
          ? { present: true, type: curEntry.type, value: curEntry.value }
          : { present: false, type: null, value: null };
        const after = { present: true, type: 'DWord', value: desiredVal };
        if (before.present && before.type === 'DWord' && before.value === desiredVal) {
          continue;
        }
        if (hklmSet.has(`${vendor}:${key}`)) {
          warnings.push(`hklm_policy_shadow:${vendor}:${key}`);
        }
        changes.push({
          target: 'hkcu',
          family: vendor,
          key,
          kind: 'scalar',
          action: before.present ? 'update' : 'add',
          before,
          after,
        });
        registrySnapshots.scalars.push({
          kind: 'scalar',
          vendor,
          key,
          present: before.present,
          type: before.type,
          value: before.value,
        });
        registryOps.push({
          kind: 'set_scalar',
          vendor,
          name: key,
          valueType: 'DWord',
          value: desiredVal,
        });
      }

      if (desired.aiExclusions.length > 0) {
        const listName = ALLOWLISTED_LIST_SUBKEYS[vendor];
        const curList = regState.hkcu[vendor].lists[listName];
        const listPlan = planListSubkeyAdditions(curList, desired.aiExclusions);
        if (!listPlan.ok) {
          return { ok: false, error: listPlan.error, status: 409 };
        }
        if (listPlan.additions.length > 0) {
          if (hklmSet.has(`${vendor}:${listName}`)) {
            warnings.push(`hklm_policy_shadow:${vendor}:${listName}`);
          }
          changes.push({
            target: 'hkcu',
            family: vendor,
            key: listName,
            kind: 'numbered_list_subkey',
            action: 'append',
            before: {
              subkeyExisted: listPlan.subkeyExisted,
              entries: listPlan.beforeEntries,
            },
            after: {
              subkeyExisted: true,
              addedPatterns: listPlan.addedPatterns,
              additions: listPlan.additions,
            },
          });
          registrySnapshots.lists.push({
            vendor,
            key: listName,
            ...listPlan.snapshot,
          });
          registryOps.push({
            kind: 'add_list_entries',
            vendor,
            name: listName,
            entries: listPlan.additions,
          });
        }
      }
    }

    for (const profile of firefoxProfiles) {
      if (profile.symlinkBlocked) {
        return { ok: false, error: 'user_js_symlink_blocked', status: 409 };
      }
      if (profile.unreadable) {
        return { ok: false, error: 'user_js_read_failed', status: 500 };
      }
      if (profile.markerInvalid) {
        return { ok: false, error: 'user_js_marker_invalid', status: 409 };
      }
      let profileChanged = false;
      for (const [prefKey, prefVal] of Object.entries(desired.firefox)) {
        const hasPrev = Object.hasOwn(profile.managedPrefs, prefKey);
        const prevVal = hasPrev ? profile.managedPrefs[prefKey] : null;
        if (hasPrev && deepEqualJson(prevVal, prefVal)) continue;
        profileChanged = true;
        changes.push({
          target: 'firefox',
          family: 'firefox',
          profileId: profile.id,
          key: prefKey,
          kind: 'firefox_pref',
          action: hasPrev ? 'update' : 'add',
          before: {
            profileId: profile.id,
            existed: profile.exists,
            hasBom: profile.hasBom,
            hasManagedBlock: profile.hasManagedBlock,
            present: hasPrev,
            value: prevVal,
          },
          after: {
            profileId: profile.id,
            present: true,
            value: prefVal,
          },
        });
      }
      if (profileChanged) {
        firefoxTargets.set(profile.id, {
          profileId: profile.id,
          existed: profile.exists,
          hasBom: profile.hasBom,
          hadManagedBlock: profile.hasManagedBlock,
          previousManagedPrefs: { ...profile.managedPrefs },
          desiredPrefs: { ...desired.firefox },
        });
      }
    }

    return {
      ok: true,
      changes,
      warnings,
      registrySnapshots,
      registryOps,
      firefoxSnapshots: [...firefoxTargets.values()],
    };
  }

  function pruneExpiredPlans() {
    const t = now();
    for (const [tok, entry] of pendingPlans.entries()) {
      if (t >= entry.expiresAt) pendingPlans.delete(tok);
    }
  }

  async function getStatus() {
    if (!isWindows) {
      return {
        ok: true,
        supported: false,
        reason: 'windows_only',
        browsers: [],
        hkcuSummary: { edge: {}, chrome: {} },
        hklmShadows: [],
        firefoxProfiles: [],
        conflicts: emptyConflicts(),
        lastApplied: null,
        snapshots: [],
        caveats: [...POLICY_CAVEATS],
      };
    }
    const browsers = detectInstalledBrowsers();
    const firefoxProfiles = discoverFirefoxProfiles();
    const regRead = await readRegistryState();
    const conflicts = await inspectConflicts();
    const lastApplied = readStateFile();
    const snapshots = listSnapshotsSync();
    return {
      ok: true,
      supported: true,
      ...(regRead.ok ? {} : { regError: regRead.error }),
      browsers,
      hkcuSummary: regRead.ok ? summarizeHkcu(regRead.hkcu) : { edge: {}, chrome: {} },
      hklmShadows: regRead.ok ? collectHklmShadows(regRead.hklm) : [],
      firefoxProfiles,
      conflicts,
      lastApplied,
      snapshots,
      caveats: [...POLICY_CAVEATS],
    };
  }

  async function getMcpSummary() {
    if (!isWindows) {
      return {
        supported: false,
        reason: 'windows_only',
        browsers: [],
        hkcuSummary: { edge: {}, chrome: {} },
        conflicts: emptyConflicts(),
        snapshotCount: 0,
      };
    }
    const browsers = detectInstalledBrowsers();
    const regRead = await readRegistryState();
    const conflicts = await inspectConflicts();
    const snapshots = listSnapshotsSync();
    return {
      supported: true,
      browsers,
      hkcuSummary: regRead.ok ? summarizeHkcu(regRead.hkcu) : { edge: {}, chrome: {} },
      conflicts,
      snapshotCount: snapshots.length,
    };
  }

  async function plan(options = {}, ctx = undefined) {
    if (!isWindows) {
      return { ok: false, error: 'windows_only', status: 501 };
    }
    const callerScope = typeof ctx?.callerScope === 'string' && ctx.callerScope.trim()
      ? ctx.callerScope.trim()
      : (typeof options?.callerScope === 'string' && options.callerScope.trim()
        ? options.callerScope.trim()
        : 'local-ui');
    const desired = resolveDesiredPresetConfig(options);
    if (!desired.ok) return desired;

    const regRead = await readRegistryState();
    if (!regRead.ok) return { ok: false, error: regRead.error, status: 500 };

    const effectiveDesired = {
      ...desired,
      overrides: { ...desired.overrides },
      edge: { ...desired.edge },
      chrome: { ...desired.chrome },
      firefox: { ...desired.firefox },
      aiExclusions: [...desired.aiExclusions],
    };
    const extraWarnings = [];
    if (
      (effectiveDesired.preset === 'balanced' || effectiveDesired.preset === 'unattended') &&
      hasWkuPressureGuardInstalled() &&
      regRead.hkcu.edge.scalars.SleepingTabsEnabled?.value === 1 &&
      regRead.hkcu.edge.scalars.SleepingTabsTimeout?.value === 900
    ) {
      effectiveDesired.edge.SleepingTabsTimeout = 900;
      extraWarnings.push('wku_pressure_guard_preserved');
    }

    const firefoxProfiles = discoverFirefoxProfiles();
    const conflicts = await inspectConflicts();
    const built = buildChangesFromState(effectiveDesired, regRead, firefoxProfiles);
    if (!built.ok) return built;
    const warnings = [...built.warnings, ...extraWarnings];

    pruneExpiredPlans();
    while (pendingPlans.size >= PLAN_TOKEN_MAX_ENTRIES) {
      const oldestKey = pendingPlans.keys().next().value;
      if (oldestKey === undefined) break;
      pendingPlans.delete(oldestKey);
    }
    const createdAt = now();
    const expiresAt = createdAt + PLAN_TOKEN_TTL_MS;
    const planToken = crypto.randomBytes(32).toString('base64url');
    const planRecord = {
      preset: effectiveDesired.preset,
      overrides: effectiveDesired.overrides,
      desired: effectiveDesired,
      changes: built.changes,
      warnings,
    };
    pendingPlans.set(planToken, {
      plan: planRecord,
      createdAt,
      expiresAt,
      callerScope,
    });

    return {
      ok: true,
      supported: true,
      preset: effectiveDesired.preset,
      overrides: effectiveDesired.overrides,
      planToken,
      expiresAt: new Date(expiresAt).toISOString(),
      changes: built.changes,
      warnings,
      conflicts,
      caveats: [...POLICY_CAVEATS],
      changeCount: built.changes.length,
    };
  }

  async function apply({ confirm = false, planToken, callerScope = 'local-ui' } = {}) {
    if (!isWindows) {
      return { ok: false, error: 'windows_only', status: 501 };
    }
    if (confirm !== true) {
      return { ok: false, error: 'confirmation_required', status: 400 };
    }
    if (typeof planToken !== 'string' || !planToken.trim()) {
      return { ok: false, error: 'invalid_plan_token', status: 400 };
    }
    const entry = pendingPlans.get(planToken);
    if (!entry) {
      return { ok: false, error: 'invalid_plan_token', status: 400 };
    }
    if (now() >= entry.expiresAt) {
      pendingPlans.delete(planToken);
      return { ok: false, error: 'plan_expired', status: 400 };
    }
    if (entry.callerScope !== callerScope) {
      return { ok: false, error: 'plan_scope_mismatch', status: 403 };
    }
    // Single-use token deletion before any async lock/read/mutation.
    pendingPlans.delete(planToken);

    const lock = acquirePolicyLock();
    if (!lock.ok) return lock;

    let snapshotId = null;
    try {
      const regRead = await readRegistryState();
      if (!regRead.ok) return { ok: false, error: regRead.error, status: 500 };

      const firefoxProfiles = discoverFirefoxProfiles();
      const profileById = new Map(firefoxProfiles.map(p => [p.id, p]));

      // TOCTOU verification: every planned change's `before` must match live state.
      for (const ch of entry.plan.changes) {
        if (ch.target === 'hkcu' && ch.kind === 'scalar') {
          const cur = Object.hasOwn(regRead.hkcu[ch.family].scalars, ch.key)
            ? regRead.hkcu[ch.family].scalars[ch.key]
            : null;
          const liveBefore = cur
            ? { present: true, type: cur.type, value: cur.value }
            : { present: false, type: null, value: null };
          if (!deepEqualJson(liveBefore, ch.before)) {
            return { ok: false, error: 'plan_stale', status: 409 };
          }
        } else if (ch.target === 'hkcu' && ch.kind === 'numbered_list_subkey') {
          const validated = validateListSubkeyState(regRead.hkcu[ch.family].lists[ch.key]);
          if (!validated.ok) return { ok: false, error: validated.error, status: 409 };
          const liveBefore = { subkeyExisted: validated.subkeyExisted, entries: validated.entries };
          if (!deepEqualJson(liveBefore, ch.before)) {
            return { ok: false, error: 'plan_stale', status: 409 };
          }
        } else if (ch.target === 'firefox' && ch.kind === 'firefox_pref') {
          const liveProf = profileById.get(ch.profileId);
          if (!liveProf) return { ok: false, error: 'plan_stale', status: 409 };
          if (liveProf.symlinkBlocked) return { ok: false, error: 'user_js_symlink_blocked', status: 409 };
          if (liveProf.markerInvalid) return { ok: false, error: 'user_js_marker_invalid', status: 409 };
          const hasPrev = Object.hasOwn(liveProf.managedPrefs, ch.key);
          const liveBefore = {
            profileId: liveProf.id,
            existed: liveProf.exists,
            hasBom: liveProf.hasBom,
            hasManagedBlock: liveProf.hasManagedBlock,
            present: hasPrev,
            value: hasPrev ? liveProf.managedPrefs[ch.key] : null,
          };
          if (!deepEqualJson(liveBefore, ch.before)) {
            return { ok: false, error: 'plan_stale', status: 409 };
          }
        }
      }

      if (entry.plan.changes.length === 0) {
        return {
          ok: true,
          noop: true,
          snapshotId: null,
          preset: entry.plan.preset,
          appliedAt: new Date(now()).toISOString(),
          changeCount: 0,
          caveats: [...POLICY_CAVEATS],
        };
      }

      const built = buildChangesFromState(entry.plan.desired, regRead, firefoxProfiles);
      if (!built.ok) return built;
      if (!deepEqualJson(built.changes, entry.plan.changes)) {
        return { ok: false, error: 'plan_stale', status: 409 };
      }

      // Save atomic backup snapshot FIRST before any mutation.
      const ts = now();
      snapshotId = `${String(ts).padStart(13, '0').slice(-13)}-${crypto.randomBytes(6).toString('hex')}`;
      const createdAt = new Date(ts).toISOString();
      const snapshot = {
        snapshotId,
        createdAt,
        preset: entry.plan.preset,
        overrides: entry.plan.overrides,
        changeCount: entry.plan.changes.length,
        registry: built.registrySnapshots,
        firefox: built.firefoxSnapshots.map(item => ({
          kind: 'firefox_user_js',
          profileId: item.profileId,
          existed: item.existed,
          hasBom: item.hasBom,
          hadManagedBlock: item.hadManagedBlock,
          previousManagedPrefs: item.previousManagedPrefs,
        })),
      };
      try {
        await saveSnapshot(snapshot);
      } catch (err) {
        return { ok: false, error: err?.policyCode || 'snapshot_write_failed', status: 500 };
      }

      // Step 2: Apply HKCU registry batch.
      if (built.registryOps.length > 0) {
        let regWriteRes;
        try {
          regWriteRes = await runPowerShell({ op: 'apply_batch', ops: built.registryOps });
        } catch {
          regWriteRes = { ok: false, error: 'reg_write_failed' };
        }
        if (!regWriteRes || regWriteRes.ok !== true) {
          const errCode = typeof regWriteRes?.error === 'string' &&
            ['reg_write_failed', 'list_subkey_invalid_entry', 'ps_payload_too_large'].includes(regWriteRes.error)
            ? regWriteRes.error
            : 'reg_write_failed';
          return { ok: false, error: errCode, status: 500, snapshotId, partialFailure: true };
        }
      }

      // Step 3: Apply Firefox user.js updates atomically with bounded retry.
      for (const target of built.firefoxSnapshots) {
        const mapped = profileMap.get(target.profileId);
        if (!mapped) {
          return { ok: false, error: 'user_js_write_failed', status: 500, snapshotId, partialFailure: true };
        }
        let existingBuf = null;
        const fileCheck = verifyRegularNoSymlinkFile(mapped.userJsPath, USER_JS_MAX_BYTES);
        if (fileCheck.ok) {
          try {
            existingBuf = fsImpl.readFileSync(mapped.userJsPath);
          } catch {
            return { ok: false, error: 'user_js_write_failed', status: 500, snapshotId, partialFailure: true };
          }
        } else if (!fileCheck.missing) {
          return { ok: false, error: 'user_js_symlink_blocked', status: 500, snapshotId, partialFailure: true };
        }
        const updated = updateFirefoxUserJsText(existingBuf, target.desiredPrefs);
        if (!updated.ok) {
          return { ok: false, error: updated.error || 'user_js_marker_invalid', status: 500, snapshotId, partialFailure: true };
        }
        if (updated.changed) {
          try {
            await writeBufferAtomicWithRetry(mapped.userJsPath, updated.buffer, 'user_js_write_failed');
          } catch (err) {
            return {
              ok: false,
              error: err?.policyCode || 'user_js_write_failed',
              status: 500,
              snapshotId,
              partialFailure: true,
            };
          }
        }
      }

      await writeStateFile({
        lastAppliedSnapshotId: snapshotId,
        lastAppliedPreset: entry.plan.preset,
        lastAppliedAt: createdAt,
      }).catch(() => {});

      eventLog?.record?.({
        level: 'info',
        category: 'security',
        code: 'browser_policy.applied',
        message: sanitizeText(`Applied browser resource policy preset ${entry.plan.preset} (${snapshotId})`, 180),
      });

      return {
        ok: true,
        snapshotId,
        preset: entry.plan.preset,
        appliedAt: createdAt,
        changeCount: entry.plan.changes.length,
        caveats: [...POLICY_CAVEATS],
      };
    } finally {
      lock.release();
    }
  }

  async function rollback({ snapshotId = null, confirm = false } = {}) {
    if (!isWindows) {
      return { ok: false, error: 'windows_only', status: 501 };
    }
    const state = readStateFile();
    const rawState = readRawStateFile();
    const newestSnapId = listSnapshotsSync()[0]?.snapshotId || null;
    const defaultSnapId = state?.snapshotId ||
      (newestSnapId && rawState?.lastRolledBackSnapshotId !== newestSnapId ? newestSnapId : null);
    const targetId = snapshotId || defaultSnapId || null;
    if (!targetId) {
      return { ok: false, error: 'snapshot_not_found', status: 404 };
    }
    const loaded = loadSnapshotById(targetId);
    if (!loaded.ok) return loaded;
    const snap = loaded.snapshot;
    const regScalars = Array.isArray(snap.registry?.scalars) ? snap.registry.scalars : [];
    const regLists = Array.isArray(snap.registry?.lists) ? snap.registry.lists : [];
    const ffEntries = Array.isArray(snap.firefox) ? snap.firefox : [];
    const restoreCount = Number.isInteger(snap.changeCount)
      ? snap.changeCount
      : regScalars.length + regLists.length + ffEntries.length;

    if (confirm !== true) {
      return {
        ok: true,
        requiresConfirm: true,
        snapshotId: targetId,
        createdAt: toIsoOrNull(snap.createdAt),
        preset: typeof snap.preset === 'string' ? snap.preset : null,
        restoreCount,
        caveats: [...POLICY_CAVEATS],
      };
    }

    const lock = acquirePolicyLock();
    if (!lock.ok) return lock;

    try {
      const regOps = [];
      if (regScalars.length > 0 || regLists.length > 0) {
        const regRead = await readRegistryState();
        if (!regRead.ok) {
          return { ok: false, error: regRead.error, status: 500, snapshotId: targetId, partialFailure: true };
        }
        for (const sc of regScalars) {
          if (sc.vendor !== 'edge' && sc.vendor !== 'chrome') continue;
          if (!ALLOWLISTED_SCALAR_KEYS[sc.vendor].includes(sc.key)) continue;
          if (sc.present) {
            regOps.push({
              kind: 'restore_scalar',
              vendor: sc.vendor,
              name: sc.key,
              valueType: typeof sc.type === 'string' ? sc.type : 'DWord',
              value: sc.value,
            });
          } else {
            regOps.push({
              kind: 'delete_scalar',
              vendor: sc.vendor,
              name: sc.key,
            });
          }
        }
        for (const ls of regLists) {
          if (ls.vendor !== 'edge' && ls.vendor !== 'chrome') continue;
          if (ls.key !== ALLOWLISTED_LIST_SUBKEYS[ls.vendor]) continue;
          const liveList = regRead.hkcu[ls.vendor].lists[ls.key];
          const compacted = computeListSubkeyRollback(liveList, ls);
          if (!compacted.ok) {
            return { ok: false, error: compacted.error, status: 409, snapshotId: targetId, partialFailure: true };
          }
          regOps.push({
            kind: 'replace_list_subkey',
            vendor: ls.vendor,
            name: ls.key,
            deleteIfEmpty: compacted.deleteIfEmpty,
            entries: compacted.entries,
          });
        }
      }

      if (regOps.length > 0) {
        let regWriteRes;
        try {
          regWriteRes = await runPowerShell({ op: 'apply_batch', ops: regOps });
        } catch {
          regWriteRes = { ok: false, error: 'reg_write_failed' };
        }
        if (!regWriteRes || regWriteRes.ok !== true) {
          const errCode = typeof regWriteRes?.error === 'string' &&
            ['reg_write_failed', 'list_subkey_invalid_entry', 'ps_payload_too_large'].includes(regWriteRes.error)
            ? regWriteRes.error
            : 'reg_write_failed';
          return { ok: false, error: errCode, status: 500, snapshotId: targetId, partialFailure: true };
        }
      }

      if (ffEntries.length > 0) {
        discoverFirefoxProfiles();
        for (const ff of ffEntries) {
          if (typeof ff?.profileId !== 'string') continue;
          const mapped = profileMap.get(ff.profileId);
          if (!mapped) continue;
          const fileCheck = verifyRegularNoSymlinkFile(mapped.userJsPath, USER_JS_MAX_BYTES);
          if (fileCheck.missing) continue;
          if (!fileCheck.ok) {
            return { ok: false, error: 'user_js_symlink_blocked', status: 500, snapshotId: targetId, partialFailure: true };
          }
          let curBuf;
          try {
            curBuf = fsImpl.readFileSync(mapped.userJsPath);
          } catch {
            return { ok: false, error: 'user_js_write_failed', status: 500, snapshotId: targetId, partialFailure: true };
          }
          const restorePrefs = (ff.hadManagedBlock === true && isPlainObject(ff.previousManagedPrefs))
            ? ff.previousManagedPrefs
            : null;
          const updated = updateFirefoxUserJsText(curBuf, restorePrefs);
          if (!updated.ok) {
            return { ok: false, error: updated.error || 'user_js_marker_invalid', status: 500, snapshotId: targetId, partialFailure: true };
          }
          try {
            if (restorePrefs === null && ff.existed === false && updated.isEmptyAfterRemoval) {
              await unlinkWithRetry(mapped.userJsPath);
            } else if (updated.changed) {
              await writeBufferAtomicWithRetry(mapped.userJsPath, updated.buffer, 'user_js_write_failed');
            }
          } catch (err) {
            return {
              ok: false,
              error: err?.policyCode || 'user_js_write_failed',
              status: 500,
              snapshotId: targetId,
              partialFailure: true,
            };
          }
        }
      }

      const rolledBackAt = new Date(now()).toISOString();
      if (!state || state.snapshotId === targetId) {
        await writeStateFile({
          lastAppliedSnapshotId: null,
          lastAppliedPreset: null,
          lastAppliedAt: null,
          lastRolledBackSnapshotId: targetId,
          lastRolledBackAt: rolledBackAt,
        }).catch(() => {});
      }

      eventLog?.record?.({
        level: 'info',
        category: 'security',
        code: 'browser_policy.rolled_back',
        message: sanitizeText(`Rolled back browser resource policy snapshot ${targetId}`, 180),
      });

      return {
        ok: true,
        snapshotId: targetId,
        preset: typeof snap.preset === 'string' ? snap.preset : null,
        rolledBackAt,
        restoreCount,
        caveats: [...POLICY_CAVEATS],
      };
    } finally {
      lock.release();
    }
  }

  async function listSnapshots() {
    if (!isWindows) return [];
    return listSnapshotsSync();
  }

  return {
    getStatus,
    getMcpSummary,
    plan,
    apply,
    rollback,
    listSnapshots,
  };
}

const RESOURCE_LEASE_KINDS = new Set(['critical', 'recovery', 'heavy']);
const RESOURCE_LEASE_DEFAULT_TTL_MS = 25_000;
const RESOURCE_LEASE_MIN_TTL_MS = 5_000;
const RESOURCE_LEASE_MAX_TTL_MS = 60_000;
const RESOURCE_REASON_MAX_LEN = 48;
const RESOURCE_SCOPE_MAX_LEN = 256;

const RESOURCE_CONSTRAINED_RECOVERY_GAP_MS = 8_000;
const RESOURCE_NORMAL_RECOVERY_GAP_MS = 2_000;
const RESOURCE_NORMAL_HEAVY_GAP_MS = 10_000;

/**
 * Three-level host memory pressure state machine with hysteresis and high-RAM ceilings.
 * Returns 'normal' | 'constrained' | 'severe'. Never exposes raw memory sizes.
 */
export function nextHostPressureLevel(previousLevel, free, total) {
  const prev = previousLevel === 'severe' || previousLevel === 'constrained'
    ? previousLevel
    : 'normal';
  if (!Number.isFinite(total) || !Number.isFinite(free) || total <= 0 || free < 0 || free > total) {
    return 'normal';
  }
  const constrainedThreshold = Math.min(total * 0.08, 3 * 1024 ** 3);
  const severeThreshold = Math.min(total * 0.04, 1.5 * 1024 ** 3);
  if (free < (prev === 'severe' ? 1.5 * severeThreshold : severeThreshold)) {
    return 'severe';
  }
  if (free < (prev !== 'normal' ? 1.5 * constrainedThreshold : constrainedThreshold)) {
    return 'constrained';
  }
  return 'normal';
}

function sanitizeLeaseReason(rawReason) {
  if (typeof rawReason !== 'string' || !rawReason) return '';
  return sanitizeText(rawReason, RESOURCE_REASON_MAX_LEN)
    .replace(/[^A-Za-z0-9_.: -]/g, '')
    .trim()
    .slice(0, RESOURCE_REASON_MAX_LEN);
}

function normalizeCallerScope(rawScope) {
  if (typeof rawScope !== 'string') return '';
  return rawScope.slice(0, RESOURCE_SCOPE_MAX_LEN);
}

/**
 * In-memory, bounded, origin-scoped resource-lease coordinator shared across paired
 * extensions and Bridge status surfaces. Emits only aggregate counts and pressure level.
 */
export function createResourceCoordinator({
  now = () => Date.now(),
  getMemoryInfo = () => ({ free: os.freemem(), total: os.totalmem() }),
  maxLeases = 64,
  maxPerScope = 8,
} = {}) {
  const effectiveMaxLeases = Number.isFinite(maxLeases) ? Math.max(1, Math.floor(maxLeases)) : 64;
  const effectiveMaxPerScope = Number.isFinite(maxPerScope) ? Math.max(1, Math.floor(maxPerScope)) : 8;
  const leases = new Map();
  const lastGrantedAt = { critical: -Infinity, recovery: -Infinity, heavy: -Infinity };
  let pressureLevel = 'normal';
  let grantedCount = 0;
  let deferredCount = 0;

  function currentTs() {
    const raw = now();
    return Number.isFinite(raw) ? raw : Date.now();
  }

  function pruneExpired(ts) {
    for (const [id, entry] of leases) {
      if (entry.expiresAt <= ts) {
        leases.delete(id);
      }
    }
  }

  function updatePressure() {
    try {
      const info = typeof getMemoryInfo === 'function' ? getMemoryInfo() : null;
      if (!info || typeof info !== 'object') {
        pressureLevel = 'normal';
      } else {
        pressureLevel = nextHostPressureLevel(pressureLevel, info.free, info.total);
      }
    } catch {
      pressureLevel = 'normal';
    }
    return {
      pressureLevel,
      memoryConstrained: pressureLevel !== 'normal',
    };
  }

  function countActive() {
    const active = { critical: 0, recovery: 0, heavy: 0 };
    for (const entry of leases.values()) {
      active[entry.kind] += 1;
    }
    return active;
  }

  function evictOldestMatching(predicate) {
    for (const [id, entry] of leases) {
      if (predicate(entry)) {
        leases.delete(id);
        return true;
      }
    }
    return false;
  }

  function buildSummary() {
    return {
      pressureLevel,
      memoryConstrained: pressureLevel !== 'normal',
      active: countActive(),
      grantedCount,
      deferredCount,
    };
  }

  function refreshPressure() {
    const ts = currentTs();
    pruneExpired(ts);
    return updatePressure();
  }

  function getSummary() {
    refreshPressure();
    return buildSummary();
  }

  function acquire({ kind, reason = '', ttlMs, callerScope } = {}) {
    if (typeof kind !== 'string' || !RESOURCE_LEASE_KINDS.has(kind)) {
      return { ok: false, error: 'invalid_lease_kind' };
    }
    const ts = currentTs();
    pruneExpired(ts);
    updatePressure();
    const memoryConstrained = pressureLevel !== 'normal';
    const scope = normalizeCallerScope(callerScope);
    const cleanReason = sanitizeLeaseReason(reason);
    const rawTtl = Number.isFinite(ttlMs) ? ttlMs : RESOURCE_LEASE_DEFAULT_TTL_MS;
    const clampedTtl = Math.min(RESOURCE_LEASE_MAX_TTL_MS, Math.max(RESOURCE_LEASE_MIN_TTL_MS, Math.floor(rawTtl)));
    const isCritical = kind === 'critical';

    let active = countActive();
    let scopeClassCount = 0;
    for (const entry of leases.values()) {
      if (entry.callerScope === scope && (entry.kind === 'critical') === isCritical) {
        scopeClassCount += 1;
      }
    }

    const deny = (denyReason, retryAfterMs) => {
      deferredCount += 1;
      return {
        ok: true,
        granted: false,
        reason: denyReason,
        retryAfterMs,
        pressureLevel,
        memoryConstrained,
      };
    };

    if (kind === 'recovery' && pressureLevel === 'severe') {
      return deny('host_memory_severe', 15_000);
    }
    if (kind === 'heavy') {
      if (pressureLevel === 'severe') return deny('host_memory_severe', 30_000);
      if (pressureLevel === 'constrained') return deny('host_memory_constrained', 30_000);
    }

    if (scopeClassCount >= effectiveMaxPerScope) {
      if (isCritical) {
        evictOldestMatching(entry => entry.callerScope === scope && entry.kind === 'critical');
        active = countActive();
      } else {
        return deny('scope_limit', 10_000);
      }
    }

    if (kind === 'critical') {
      if (leases.size >= effectiveMaxLeases) {
        if (!evictOldestMatching(entry => entry.kind === 'heavy')) {
          if (!evictOldestMatching(entry => entry.kind === 'recovery')) {
            evictOldestMatching(entry => entry.kind === 'critical');
          }
        }
      }
    } else if (kind === 'recovery') {
      if (pressureLevel === 'constrained') {
        if (active.critical > 0) return deny('critical_active', 6_000);
        if (active.recovery >= 1) return deny('recovery_busy', 8_000);
        const elapsed = ts - lastGrantedAt.recovery;
        if (elapsed >= 0 && elapsed < RESOURCE_CONSTRAINED_RECOVERY_GAP_MS) {
          return deny('stagger_cooldown', RESOURCE_CONSTRAINED_RECOVERY_GAP_MS - elapsed);
        }
      } else {
        if (active.recovery >= 2) return deny('recovery_busy', 2_000);
        const elapsed = ts - lastGrantedAt.recovery;
        if (elapsed >= 0 && elapsed < RESOURCE_NORMAL_RECOVERY_GAP_MS) {
          return deny('stagger_cooldown', RESOURCE_NORMAL_RECOVERY_GAP_MS - elapsed);
        }
      }
      if (leases.size >= effectiveMaxLeases) {
        return deny('capacity_limit', 10_000);
      }
    } else {
      if (active.critical > 0) return deny('critical_active', 30_000);
      if (active.recovery > 0) return deny('recovery_busy', 30_000);
      if (active.heavy > 0) return deny('heavy_busy', 30_000);
      const elapsed = ts - lastGrantedAt.heavy;
      if (elapsed >= 0 && elapsed < RESOURCE_NORMAL_HEAVY_GAP_MS) {
        return deny('stagger_cooldown', RESOURCE_NORMAL_HEAVY_GAP_MS - elapsed);
      }
      if (leases.size >= effectiveMaxLeases) {
        return deny('capacity_limit', 10_000);
      }
    }

    const leaseId = crypto.randomBytes(12).toString('hex');
    const expiresAt = ts + clampedTtl;
    leases.set(leaseId, {
      leaseId,
      kind,
      reason: cleanReason,
      callerScope: scope,
      acquiredAt: ts,
      expiresAt,
    });
    lastGrantedAt[kind] = ts;
    grantedCount += 1;
    return {
      ok: true,
      granted: true,
      leaseId,
      kind,
      expiresAt,
      ttlMs: clampedTtl,
      pressureLevel,
      memoryConstrained,
    };
  }

  function release({ leaseId, callerScope } = {}) {
    const ts = currentTs();
    pruneExpired(ts);
    updatePressure();
    const id = typeof leaseId === 'string' ? leaseId : '';
    const scope = normalizeCallerScope(callerScope);
    const entry = id ? leases.get(id) : undefined;
    let released = false;
    if (entry && entry.callerScope === scope) {
      leases.delete(id);
      released = true;
    }
    return {
      ok: true,
      released,
      summary: buildSummary(),
    };
  }

  return {
    acquire,
    release,
    refreshPressure,
    getSummary,
  };
}
