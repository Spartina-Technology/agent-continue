const ACTIONS = new Set([
  'status', 'disconnect-and-pause', 'reconnect', 'repair-saved-connection',
  'runtime-status', 'official-tunnel-status', 'official-tunnel-doctor',
  'official-runtime-adopt', 'official-runtime-repair', 'official-runtime-revoke', 'official-runtime-upgrade-mcp',
  'official-startup-status', 'official-startup-enable', 'official-startup-disable', 'official-startup-operation-status',
  'current-account-setup-status', 'current-account-setup-connect', 'attach-control',
]);
const HOSTS = new Set(['device-control', 'device-wake']);
const OUTCOMES = new Set(['observed', 'unavailable', 'rejected']);
const REASONS = new Set(['observed', 'host-absent', 'timeout', 'transport', 'invalid-response', 'rejected']);
const OPERATION_ACTIONS = new Set([
  'adopt', 'repair', 'revoke', 'upgrade-mcp', 'enable', 'disable',
  'reconnect', 'disconnect-and-pause', 'repair-saved-connection',
]);
const OPERATION_STATUSES = new Set(['in-progress', 'unknown-running', 'settled', 'not-executed', 'unknown']);
const FAILURE_STAGES = new Set(['request', 'transport', 'response', 'validation', 'operation']);
const ID = /^[a-zA-Z0-9_-]{1,64}$/;
const own = (value, key) => {
  if (value === null || typeof value !== 'object') return undefined;
  try { return Object.getOwnPropertyDescriptor(value, key)?.value; } catch { return undefined; }
};
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const oneOf = (value, values) => typeof value === 'string' && values.has(value);

function officialState(value) {
  if (!record(value)) return null;
  const state = {
    mcp: own(value, 'mcp'), mcpHealth: own(value, 'mcpHealth'), configuration: own(value, 'configuration'),
    client: own(value, 'client'), tunnel: own(value, 'tunnel'), paused: own(value, 'paused'),
    chatAuthorization: own(value, 'chatAuthorization'),
  };
  if (!oneOf(state.mcp, new Set(['configured', 'missing', 'invalid'])) ||
      !oneOf(state.mcpHealth, new Set(['ready', 'idle', 'failed', 'unknown', 'not-configured'])) ||
      !oneOf(state.configuration, new Set(['configured', 'missing', 'invalid'])) ||
      !oneOf(state.client, new Set(['running', 'stopped', 'ambiguous', 'unknown'])) ||
      !oneOf(state.tunnel, new Set(['ready', 'stale', 'unreachable', 'not-observed', 'not-configured', 'unknown'])) ||
      !(state.paused === null || typeof state.paused === 'boolean') || state.chatAuthorization !== 'not-observed') return null;
  return state;
}

function startupState(value) {
  if (!record(value)) return null;
  const state = {
    enabled: own(value, 'enabled'), task: own(value, 'task'), entry: own(value, 'entry'),
    mechanism: own(value, 'mechanism'), helper: own(value, 'helper'), profile: own(value, 'profile'),
    user: own(value, 'user'),
  };
  if (!oneOf(state.enabled, new Set(['enabled', 'disabled', 'not-configured', 'invalid'])) ||
      !oneOf(state.task, new Set(['ready', 'disabled', 'not-observed', 'conflict', 'unknown'])) ||
      !oneOf(state.entry, new Set(['ready', 'not-observed', 'conflict', 'unknown'])) ||
      !oneOf(state.mechanism, new Set(['task-scheduler', 'startup-folder', 'none', 'conflict', 'unknown'])) ||
      !oneOf(state.helper, new Set(['valid', 'invalid', 'missing', 'not-observed'])) ||
      !oneOf(state.profile, new Set(['bound', 'not-adopted', 'revoked', 'drift', 'not-observed', 'unknown'])) ||
      !oneOf(state.user, new Set(['current', 'mismatch', 'unknown', 'not-observed']))) return null;
  return state;
}

function runtimeState(value) {
  if (!record(value)) return null;
  const state = {
    installation: own(value, 'installation'), configuration: own(value, 'configuration'),
    manager: own(value, 'manager'), tunnel: own(value, 'tunnel'), paused: own(value, 'paused'),
    chatAuthorization: own(value, 'chatAuthorization'),
  };
  if (!oneOf(state.installation, new Set(['verified', 'invalid'])) ||
      !oneOf(state.configuration, new Set(['configured', 'missing', 'invalid'])) ||
      !oneOf(state.manager, new Set(['ready', 'stopped', 'unknown'])) ||
      !oneOf(state.tunnel, new Set(['ready', 'stale', 'unreachable', 'not-observed', 'not-configured', 'unknown'])) ||
      !(state.paused === null || typeof state.paused === 'boolean') || state.chatAuthorization !== 'not-observed') return null;
  return state;
}

function deviceState(value) {
  if (!record(value)) return null;
  const state = { paused: own(value, 'paused'), connection: own(value, 'connection') };
  if (!(state.paused === null || typeof state.paused === 'boolean') ||
      !oneOf(state.connection, new Set(['ready', 'disconnected', 'unknown']))) return null;
  return state;
}

function payloadState(value) {
  if (!record(value)) return null;
  const state = {
    status: own(value, 'status'), expectedFiles: own(value, 'expectedFiles'),
    installedFiles: own(value, 'installedFiles'), manifestMatches: own(value, 'manifestMatches'),
    expectedManifestSha256: own(value, 'expectedManifestSha256'),
    installedManifestSha256: own(value, 'installedManifestSha256'),
    drifted: own(value, 'drifted'), missing: own(value, 'missing'), extra: own(value, 'extra'),
  };
  const hash = value => value === null || typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  const names = value => Array.isArray(value) && value.length <= 64 &&
    value.every(name => typeof name === 'string' && /^[A-Za-z0-9@_.+-]{1,128}$/.test(name) && name !== '.' && name !== '..') &&
    new Set(value).size === value.length;
  if (!oneOf(state.status, new Set(['current', 'upgrade-required', 'invalid', 'not-observed'])) ||
      !Number.isSafeInteger(state.expectedFiles) || state.expectedFiles < 0 || state.expectedFiles > 256 ||
      !Number.isSafeInteger(state.installedFiles) || state.installedFiles < 0 || state.installedFiles > 256 ||
      typeof state.manifestMatches !== 'boolean' || !hash(state.expectedManifestSha256) ||
      !hash(state.installedManifestSha256) || !names(state.drifted) || !names(state.missing) || !names(state.extra)) return null;
  return { ...state, drifted: [...state.drifted], missing: [...state.missing], extra: [...state.extra] };
}

export function sanitizeNativeBridgeDiagnostic(value) {
  if (!record(value)) return null;
  const code = own(value, 'code');
  const action = own(value, 'action');
  const host = own(value, 'host');
  const outcome = own(value, 'outcome');
  const reason = own(value, 'reason');
  const durationMs = own(value, 'durationMs');
  if (code !== 'native-bridge' || !ACTIONS.has(action) || !HOSTS.has(host) ||
      !OUTCOMES.has(outcome) || !REASONS.has(reason) ||
      !Number.isSafeInteger(durationMs) || durationMs < 0) return null;
  const diagnostic = { code, action, host, outcome, reason, durationMs };
  // Receipt queries report the bridge attempt, not the pending operation.
  if (action === 'official-startup-operation-status') return diagnostic;
  const requestId = own(value, 'requestId');
  if (typeof requestId === 'string' && ID.test(requestId)) diagnostic.requestId = requestId;
  const operationId = own(value, 'operationId');
  if (typeof operationId === 'string' && ID.test(operationId)) diagnostic.operationId = operationId;
  const operationAction = own(value, 'operationAction');
  if (oneOf(operationAction, OPERATION_ACTIONS)) diagnostic.operationAction = operationAction;
  const operationStatus = own(value, 'operationStatus');
  if (oneOf(operationStatus, OPERATION_STATUSES)) diagnostic.operationStatus = operationStatus;
  const failureStage = own(value, 'failureStage');
  if (oneOf(failureStage, FAILURE_STAGES)) diagnostic.failureStage = failureStage;
  for (const [key, sanitize] of [['officialState', officialState], ['startupState', startupState],
    ['runtimeState', runtimeState], ['deviceState', deviceState], ['payloadState', payloadState]]) {
    const state = sanitize(own(value, key));
    if (state) diagnostic[key] = state;
  }
  const doctorResult = own(value, 'doctorResult');
  if (oneOf(doctorResult, new Set(['ok', 'fail', 'unavailable']))) diagnostic.doctorResult = doctorResult;
  const doctorFailedChecks = own(value, 'doctorFailedChecks');
  if (Array.isArray(doctorFailedChecks) && doctorFailedChecks.length <= 64 &&
      doctorFailedChecks.every(id => typeof id === 'string' && /^[a-z0-9_-]{1,64}$/.test(id)) &&
      new Set(doctorFailedChecks).size === doctorFailedChecks.length) diagnostic.doctorFailedChecks = [...doctorFailedChecks];
  const doctorCheckCount = own(value, 'doctorCheckCount');
  if (Number.isSafeInteger(doctorCheckCount) && doctorCheckCount >= 1 && doctorCheckCount <= 64) diagnostic.doctorCheckCount = doctorCheckCount;
  return diagnostic;
}

export function nativeBridgeEvent(diagnostic) {
  const operationFailed = diagnostic?.operationStatus !== undefined && diagnostic.operationStatus !== 'settled';
  const payloadFailed = diagnostic?.payloadState !== undefined && diagnostic.payloadState.status !== 'current';
  return diagnostic?.outcome === 'observed' && !operationFailed && !payloadFailed ? 'ready' : 'error';
}

// Retain the newest 128 distinct observations, not every operation in a burst.
export function isDuplicateBridgeDiagnostic(times, key, now) {
  const previous = times.get(key);
  if (previous !== undefined && now >= previous && now - previous < 300000) return true;
  times.delete(key);
  times.set(key, now);
  while (times.size > 128) times.delete(times.keys().next().value);
  return false;
}

export function nativeBridgeDedupKey(diagnostic) {
  const state = diagnostic?.officialState ?? diagnostic?.startupState ?? diagnostic?.runtimeState ?? diagnostic?.deviceState ?? null;
  return JSON.stringify([diagnostic?.action, diagnostic?.host, diagnostic?.outcome, diagnostic?.reason,
    diagnostic?.operationId ?? '', diagnostic?.operationStatus ?? '', state,
    diagnostic?.doctorResult ?? '', diagnostic?.doctorFailedChecks ?? [], diagnostic?.doctorCheckCount ?? 0,
    diagnostic?.payloadState ?? null]);
}
