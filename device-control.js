import { BROWSER_DEVICE_MESSAGE, BROWSER_WAKE_HOST } from './browser-wake.js';
import { sanitizeNativeBridgeDiagnostic } from './native-bridge-diagnostics.js';

export const HOST = 'com.agentcontinue.device_control';
export const PENDING_KEY = 'deviceControlPendingV1';
export const PRIORITY_PAUSE_KEY = 'deviceControlPriorityPauseV1';
export const REVISION_KEY = 'deviceControlRevisionV1';
export const OFFICIAL_STARTUP_OPERATION_KEY = 'officialStartupOperationV1';
const LOCK = 'agent-continue-device-control-v1';
const STARTUP_LOCK = 'agent-continue-official-startup-v1';
const browserScope = ':browser-managed';
const validTarget = value => value === null || typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const actions = new Set(['status', 'disconnect-and-pause', 'reconnect', 'repair-saved-connection']);
const mutations = new Set(['disconnect-and-pause', 'reconnect', 'repair-saved-connection']);
const officialControlActions = Object.freeze({
  adopt: 'official-runtime-adopt',
  repair: 'official-runtime-repair',
  revoke: 'official-runtime-revoke',
});
const officialStartupControlActions = Object.freeze({
  enable: 'official-startup-enable',
  disable: 'official-startup-disable',
});
const validID = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value);
const bridgeHostKind = host => host === 'com.agentcontinue.device_wake' ? 'device-wake' : 'device-control';
const bridgeFailureReason = error => error?.message === 'Specified native messaging host not found.' ? 'host-absent' :
  error?.message === 'timeout' ? 'timeout' : 'transport';
function reportBridgeDiagnostic(runtime, action, host, startedAt, outcome, reason, details = {}) {
  if (typeof runtime?.sendMessage !== 'function') return;
  const diagnostic = sanitizeNativeBridgeDiagnostic({ code: 'native-bridge', action, host: bridgeHostKind(host),
    outcome, reason, durationMs: Math.max(0, Date.now() - startedAt), ...details });
  if (!diagnostic) return;
  try { void Promise.resolve(runtime.sendMessage({ type: 'ACTIVITY_DIAGNOSTIC', diagnostic })).catch(() => {}); }
  catch { /* Diagnostics never change device-control behavior. */ }
}
const bridgeUnavailable = (runtime, action, host, startedAt, reason, details = {}) => {
  reportBridgeDiagnostic(runtime, action, host, startedAt, 'unavailable', reason, details);
  return { kind: 'unavailable', reason };
};
const READ_TRANSPORT_RETRY_DELAY_MS = 350;
const validReadOptions = (options, allowed = ['retryTransportOnce']) => {
  if (!options || typeof options !== 'object' || Array.isArray(options)) return false;
  for (const key of Object.keys(options)) {
    if (!allowed.includes(key) || typeof options[key] !== 'boolean') return false;
  }
  return true;
};
async function sendNativeReadOnce(runtime, host, request, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(() => runtime.sendNativeMessage(host, request)),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function sendNativeReadWithRetry(runtime, host, request, timeoutMs, retryTransportOnce = false) {
  try {
    return await sendNativeReadOnce(runtime, host, request, timeoutMs);
  } catch (error) {
    if (retryTransportOnce && bridgeFailureReason(error) === 'transport') {
      await new Promise(resolve => setTimeout(resolve, READ_TRANSPORT_RETRY_DELAY_MS));
      return sendNativeReadOnce(runtime, host, request, timeoutMs);
    }
    throw error;
  }
}
const exactKeys = (value, required, optional = []) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
const validOfficialState = value => exactKeys(value, ['mcp', 'mcpHealth', 'configuration', 'client', 'tunnel', 'paused', 'chatAuthorization']) &&
  ['configured', 'missing', 'invalid'].includes(value.mcp) &&
  ['ready', 'idle', 'failed', 'unknown', 'not-configured'].includes(value.mcpHealth) &&
  ['configured', 'missing', 'invalid'].includes(value.configuration) &&
  ['running', 'stopped', 'ambiguous', 'unknown'].includes(value.client) &&
  ['ready', 'stale', 'unreachable', 'not-observed', 'not-configured', 'unknown'].includes(value.tunnel) &&
  (value.paused === null || typeof value.paused === 'boolean') && value.chatAuthorization === 'not-observed';
const validOfficialMcpTools = value => exactKeys(value, ['available', 'profileInitNotification', 'mcpState', 'initializeOk', 'serverDiscoverOk', 'toolCount', 'toolNames']) &&
  typeof value.available === 'boolean' &&
  (value.profileInitNotification === null || typeof value.profileInitNotification === 'boolean') &&
  ['not_observed', 'initialized', 'server_discovered', 'discovered', 'failed', 'unknown'].includes(value.mcpState) &&
  typeof value.initializeOk === 'boolean' &&
  typeof value.serverDiscoverOk === 'boolean' &&
  Number.isInteger(value.toolCount) && value.toolCount >= 0 && value.toolCount <= 256 &&
  Array.isArray(value.toolNames) && value.toolNames.length <= 32 &&
  value.toolNames.every(name => typeof name === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(name));
const validOfficialFleetAlias = value => exactKeys(value, [
  'alias', 'tunnelIdSuffix', 'configuration', 'paused', 'profileInitNotification',
  'client', 'tunnel', 'mcpState', 'initializeOk', 'serverDiscoverOk', 'toolCount',
]) &&
  typeof value.alias === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(value.alias) &&
  typeof value.tunnelIdSuffix === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(value.tunnelIdSuffix) &&
  ['configured', 'invalid'].includes(value.configuration) &&
  (value.paused === null || typeof value.paused === 'boolean') &&
  (value.profileInitNotification === null || typeof value.profileInitNotification === 'boolean') &&
  ['running', 'stopped', 'ambiguous', 'unknown'].includes(value.client) &&
  ['ready', 'stale', 'unreachable', 'not-observed', 'unknown'].includes(value.tunnel) &&
  ['not_observed', 'initialized', 'server_discovered', 'discovered', 'failed', 'unknown'].includes(value.mcpState) &&
  typeof value.initializeOk === 'boolean' &&
  typeof value.serverDiscoverOk === 'boolean' &&
  Number.isInteger(value.toolCount) && value.toolCount >= 0 && value.toolCount <= 256;
const validOfficialFleetState = value => exactKeys(value, ['fleetAvailable', 'clientCount', 'aliases']) &&
  typeof value.fleetAvailable === 'boolean' &&
  Number.isInteger(value.clientCount) && value.clientCount >= 0 && value.clientCount <= 64 &&
  Array.isArray(value.aliases) && value.aliases.length <= 32 && value.aliases.every(validOfficialFleetAlias);
const validOfficialDoctorState = value => exactKeys(value, ['result', 'failedChecks', 'checks']) &&
  Array.isArray(value.failedChecks) && value.failedChecks.length <= 64 &&
  Array.isArray(value.checks) && value.checks.length <= 64 &&
  (value.result === 'unavailable'
    ? value.failedChecks.length === 0 && value.checks.length === 0
    : ['ok', 'fail'].includes(value.result) && value.checks.length > 0 &&
      value.checks.every(check => exactKeys(check, ['id', 'status']) &&
        typeof check.id === 'string' && /^[a-z0-9_-]{1,64}$/.test(check.id) && ['PASS', 'FAIL', 'SKIP'].includes(check.status)) &&
      new Set(value.checks.map(check => check.id)).size === value.checks.length &&
      value.failedChecks.every(id => typeof id === 'string' && value.checks.some(check => check.id === id && check.status === 'FAIL')) &&
      new Set(value.failedChecks).size === value.failedChecks.length &&
      value.failedChecks.length === value.checks.filter(check => check.status === 'FAIL').length &&
      (value.result === 'fail' || value.failedChecks.length === 0));
const validOfficialStartupState = value => exactKeys(value, ['enabled', 'task', 'entry', 'mechanism', 'helper', 'profile', 'user']) &&
  ['enabled', 'disabled', 'not-configured', 'invalid'].includes(value.enabled) &&
  ['ready', 'disabled', 'not-observed', 'conflict', 'unknown'].includes(value.task) &&
  ['ready', 'not-observed', 'conflict', 'unknown'].includes(value.entry) &&
  ['task-scheduler', 'startup-folder', 'none', 'conflict', 'unknown'].includes(value.mechanism) &&
  ['valid', 'invalid', 'missing', 'not-observed'].includes(value.helper) &&
  ['bound', 'not-adopted', 'revoked', 'drift', 'not-observed', 'unknown'].includes(value.profile) &&
  ['current', 'mismatch', 'unknown', 'not-observed'].includes(value.user);
const payloadFileName = /^[A-Za-z0-9@_.+-]{1,128}$/;
const payloadHash = /^[a-f0-9]{64}$/;
const validPayloadState = value => exactKeys(value, ['status', 'expectedFiles', 'installedFiles', 'manifestMatches',
  'expectedManifestSha256', 'installedManifestSha256', 'drifted', 'missing', 'extra']) &&
  ['current', 'upgrade-required', 'invalid', 'not-observed'].includes(value.status) &&
  Number.isSafeInteger(value.expectedFiles) && value.expectedFiles >= 0 && value.expectedFiles <= 256 &&
  Number.isSafeInteger(value.installedFiles) && value.installedFiles >= 0 && value.installedFiles <= 256 &&
  typeof value.manifestMatches === 'boolean' &&
  (value.expectedManifestSha256 === null || typeof value.expectedManifestSha256 === 'string' && payloadHash.test(value.expectedManifestSha256)) &&
  (value.installedManifestSha256 === null || typeof value.installedManifestSha256 === 'string' && payloadHash.test(value.installedManifestSha256)) &&
  [value.drifted, value.missing, value.extra].every(list => Array.isArray(list) && list.length <= 64 &&
    list.every(name => typeof name === 'string' && payloadFileName.test(name) && name !== '.' && name !== '..') &&
    new Set(list).size === list.length);
const payloadManifestCache = new WeakMap();
async function expectedPayloadManifest(runtime) {
  if (!runtime || typeof runtime.getURL !== 'function') return null;
  if (!payloadManifestCache.has(runtime)) payloadManifestCache.set(runtime, (async () => {
    try {
      const fetchFn = typeof runtime.fetch === 'function' ? runtime.fetch : globalThis.fetch;
      if (typeof fetchFn !== 'function') return null;
      const response = await fetchFn(runtime.getURL('native/bootstrap/payload-manifest.json'));
      if (!response?.ok) return null;
      const value = await response.json();
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    } catch { return null; }
  })());
  return payloadManifestCache.get(runtime);
}
const validPending = (value, browserManaged) => exactKeys(value, ['version', 'id', 'action'], browserManaged ? ['ownerId'] : []) &&
  value.version === 1 && validID(value.id) && mutations.has(value.action) &&
  (!Object.hasOwn(value, 'ownerId') || validID(value.ownerId));

export function decodeResponse(value, id, action, target = null) {
  const invalid = () => { throw new Error('invalid_response'); };
  if (!validTarget(target) || !validID(id) || !actions.has(action) ||
      !exactKeys(value, ['version', 'id', 'action', 'ok', ...(target ? ['target'] : [])], ['state']) ||
      value.version !== (target ? 2 : 1) || target && value.target !== target ||
      value.id !== id || value.action !== action || typeof value.ok !== 'boolean') invalid();
  if (!value.ok) {
    if (Object.hasOwn(value, 'state')) invalid();
    return { kind: 'rejected' };
  }
  const s = value.state;
  if (!exactKeys(s, ['paused', 'connection'], ['operation']) || (s.paused !== null && typeof s.paused !== 'boolean') ||
      !['ready', 'disconnected', 'unknown'].includes(s.connection)) invalid();
  let operation;
  if (Object.hasOwn(s, 'operation')) {
    const op = s.operation;
    if (!exactKeys(op, ['id', 'action', 'status']) || !validID(op.id) || !mutations.has(op.action) ||
        !['in-progress', 'unknown-running', 'settled', 'not-executed', 'unknown'].includes(op.status)) invalid();
    operation = { id: op.id, action: op.action, status: op.status };
  }
  return { kind: 'observed', paused: s.paused, connection: s.connection, ...(operation ? { operation } : {}) };
}

export async function controlDevice(runtime, action, id = crypto.randomUUID(), timeoutMs = 15000, target = null) {
  if (!actions.has(action)) throw new Error('invalid_action');
  if (!validTarget(target) || !validID(id) || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) throw new Error('invalid_request');
  const startedAt = Date.now();
  let timer;
  try {
    const response = await Promise.race([
      Promise.resolve().then(() => runtime.sendNativeMessage(HOST, target ? { version: 2, target, id, action } : { version: 1, id, action })),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeoutMs); }),
    ]);
    let result;
    try { result = decodeResponse(response, id, action, target); }
    catch { return bridgeUnavailable(runtime, action, HOST, startedAt, 'invalid-response', { requestId: id, failureStage: 'validation' }); }
    reportBridgeDiagnostic(runtime, action, HOST, startedAt, result.kind === 'rejected' ? 'rejected' : 'observed',
      result.kind === 'rejected' ? 'rejected' : 'observed', {
        requestId: id, ...(result.kind === 'rejected' ? { failureStage: 'response' } : {}),
        ...(result.kind === 'observed' ? { deviceState: { paused: result.paused, connection: result.connection },
          ...(result.operation ? { operationId: result.operation.id, operationAction: result.operation.action,
            operationStatus: result.operation.status } : {}) } : {}),
      });
    return result;
  } catch (error) {
    return bridgeUnavailable(runtime, action, HOST, startedAt, bridgeFailureReason(error), { requestId: id, failureStage: 'transport' });
  } finally { clearTimeout(timer); }
}

export async function readRuntimeStatus(runtime, id = crypto.randomUUID(), timeoutMs = 5000, host = HOST, options = { auditPayload: true }) {
  if (!validID(id) || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000 ||
      ![HOST, 'com.agentcontinue.device_wake'].includes(host) ||
      !validReadOptions(options, ['auditPayload', 'retryTransportOnce'])) throw new Error('invalid_request');
  const auditPayload = Object.hasOwn(options, 'auditPayload') ? options.auditPayload : true;
  const retryTransportOnce = Object.hasOwn(options, 'retryTransportOnce') ? options.retryTransportOnce : false;
  const payloadManifest = auditPayload ? await expectedPayloadManifest(runtime) : null;
  const request = Object.freeze({ version: 1, id, action: 'runtime-status',
    ...(payloadManifest ? { payloadManifest } : {}) });
  const startedAt = Date.now();
  try {
    const response = await sendNativeReadWithRetry(runtime, host, request, timeoutMs, retryTransportOnce);
    const s = response?.state;
    if (!exactKeys(response, ['version', 'id', 'action', 'ok', 'state'], ['payload']) ||
        response.version !== 1 || response.id !== id || response.action !== 'runtime-status' || response.ok !== true ||
        !exactKeys(s, ['installation', 'configuration', 'manager', 'tunnel', 'paused', 'chatAuthorization']) ||
        !['verified', 'invalid'].includes(s.installation) ||
        !['configured', 'missing', 'invalid'].includes(s.configuration) ||
        !['ready', 'stopped', 'unknown'].includes(s.manager) ||
        !['ready', 'stale', 'unreachable', 'not-observed', 'not-configured', 'unknown'].includes(s.tunnel) ||
        s.paused !== null && typeof s.paused !== 'boolean' || s.chatAuthorization !== 'not-observed' ||
        Object.hasOwn(response, 'payload') && !validPayloadState(response.payload)) {
      return bridgeUnavailable(runtime, request.action, host, startedAt, 'invalid-response', { requestId: id, failureStage: 'validation' });
    }
    const payload = Object.hasOwn(response, 'payload') ? Object.freeze({
      status: response.payload.status, expectedFiles: response.payload.expectedFiles,
      installedFiles: response.payload.installedFiles, manifestMatches: response.payload.manifestMatches,
      expectedManifestSha256: response.payload.expectedManifestSha256,
      installedManifestSha256: response.payload.installedManifestSha256,
      drifted: Object.freeze([...response.payload.drifted]), missing: Object.freeze([...response.payload.missing]),
      extra: Object.freeze([...response.payload.extra]),
    }) : null;
    reportBridgeDiagnostic(runtime, request.action, host, startedAt, 'observed', 'observed', {
      requestId: id, runtimeState: s, ...(payload ? { payloadState: payload } : {}),
    });
    return { kind: 'observed', state: Object.freeze({ ...s }), ...(payload ? { payload } : {}) };
  } catch (error) {
    return bridgeUnavailable(runtime, request.action, host, startedAt, bridgeFailureReason(error), { requestId: id, failureStage: 'transport' });
  }
}

export async function readOfficialTunnelStatus(runtime, id = crypto.randomUUID(), timeoutMs = 5000, host = HOST, options = {}) {
  if (!validID(id) || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000 ||
      ![HOST, 'com.agentcontinue.device_wake'].includes(host) ||
      !validReadOptions(options)) throw new Error('invalid_request');
  const retryTransportOnce = Boolean(options.retryTransportOnce);
  const request = Object.freeze({ version: 1, id, action: 'official-tunnel-status' });
  const startedAt = Date.now();
  try {
    const response = await sendNativeReadWithRetry(runtime, host, request, timeoutMs, retryTransportOnce);
    const s = response?.state;
    if (!exactKeys(response, ['version', 'id', 'action', 'ok', 'state']) ||
        response.version !== 1 || response.id !== id || response.action !== 'official-tunnel-status' || response.ok !== true ||
        !validOfficialState(s)) {
      return bridgeUnavailable(runtime, request.action, host, startedAt, 'invalid-response', { requestId: id, failureStage: 'validation' });
    }
    reportBridgeDiagnostic(runtime, request.action, host, startedAt, 'observed', 'observed', { requestId: id, officialState: s });
    return { kind: 'observed', state: Object.freeze({ ...s }) };
  } catch (error) {
    return bridgeUnavailable(runtime, request.action, host, startedAt, bridgeFailureReason(error), { requestId: id, failureStage: 'transport' });
  }
}

export async function readOfficialTunnelDoctor(runtime, id = crypto.randomUUID(), timeoutMs = 10000, host = HOST, options = {}) {
  if (!validID(id) || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000 ||
      ![HOST, 'com.agentcontinue.device_wake'].includes(host) ||
      !validReadOptions(options)) throw new Error('invalid_request');
  const retryTransportOnce = Boolean(options.retryTransportOnce);
  const request = Object.freeze({ version: 1, id, action: 'official-tunnel-doctor' });
  const startedAt = Date.now();
  try {
    const response = await sendNativeReadWithRetry(runtime, host, request, timeoutMs, retryTransportOnce);
    const s = response?.state;
    if (!exactKeys(response, ['version', 'id', 'action', 'ok', 'state']) ||
        response.version !== 1 || response.id !== id || response.action !== request.action || response.ok !== true ||
        !validOfficialDoctorState(s)) {
      return bridgeUnavailable(runtime, request.action, host, startedAt, 'invalid-response', { requestId: id, failureStage: 'validation' });
    }
    reportBridgeDiagnostic(runtime, request.action, host, startedAt, 'observed', 'observed', {
      requestId: id, doctorResult: s.result, doctorFailedChecks: s.failedChecks, doctorCheckCount: s.checks.length,
    });
    return { kind: 'observed', state: Object.freeze({ result: s.result, failedChecks: Object.freeze([...s.failedChecks]),
      checks: Object.freeze(s.checks.map(check => Object.freeze({ id: check.id, status: check.status }))) }) };
  } catch (error) {
    return bridgeUnavailable(runtime, request.action, host, startedAt, bridgeFailureReason(error), { requestId: id, failureStage: 'transport' });
  }
}

export async function readOfficialMcpTools(runtime, id = crypto.randomUUID(), timeoutMs = 4000, host = HOST, options = {}) {
  if (!validID(id) || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000 ||
      ![HOST, 'com.agentcontinue.device_wake'].includes(host) ||
      !validReadOptions(options)) throw new Error('invalid_request');
  const retryTransportOnce = Boolean(options.retryTransportOnce);
  const request = Object.freeze({ version: 1, id, action: 'official-mcp-tools' });
  const startedAt = Date.now();
  try {
    const response = await sendNativeReadWithRetry(runtime, host, request, timeoutMs, retryTransportOnce);
    const s = response?.state;
    if (!exactKeys(response, ['version', 'id', 'action', 'ok', 'state']) ||
        response.version !== 1 || response.id !== id || response.action !== request.action || response.ok !== true ||
        !validOfficialMcpTools(s)) {
      return bridgeUnavailable(runtime, request.action, host, startedAt, 'invalid-response', { requestId: id, failureStage: 'validation' });
    }
    return { kind: 'observed', state: Object.freeze({ ...s, toolNames: Object.freeze([...s.toolNames]) }) };
  } catch (error) {
    return bridgeUnavailable(runtime, request.action, host, startedAt, bridgeFailureReason(error), { requestId: id, failureStage: 'transport' });
  }
}

const validAliasInput = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(value);
const validTunnelInput = value => typeof value === 'string' && /^tunnel_(?:[a-z0-9]{4}_)?[a-z0-9]{32}$/.test(value);
const validKeyRefInput = value => typeof value === 'string' && /^(?:file|env):[^\x00-\x1f\x7f]{1,1024}$/.test(value);

function freezeFleetState(fleet) {
  return Object.freeze({
    ...fleet,
    aliases: Object.freeze(fleet.aliases.map(item => Object.freeze({ ...item }))),
  });
}

export async function readOfficialTunnelFleet(runtime, id = crypto.randomUUID(), timeoutMs = 6000, host = HOST) {
  if (!validID(id) || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000 ||
      ![HOST, 'com.agentcontinue.device_wake'].includes(host)) throw new Error('invalid_request');
  const request = Object.freeze({ version: 1, id, action: 'official-tunnel-fleet-status' });
  const startedAt = Date.now();
  let timer;
  try {
    const response = await Promise.race([
      Promise.resolve().then(() => runtime.sendNativeMessage(host, request)),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeoutMs); }),
    ]);
    if (!exactKeys(response, ['version', 'id', 'action', 'ok', 'fleet']) ||
        response.version !== 1 || response.id !== id || response.action !== request.action ||
        response.ok !== true || !validOfficialFleetState(response.fleet)) {
      return bridgeUnavailable(runtime, request.action, host, startedAt, 'invalid-response', { requestId: id, failureStage: 'validation' });
    }
    return { kind: 'observed', fleet: freezeFleetState(response.fleet) };
  } catch (error) {
    return bridgeUnavailable(runtime, request.action, host, startedAt, bridgeFailureReason(error), { requestId: id, failureStage: 'transport' });
  } finally { clearTimeout(timer); }
}

export async function controlOfficialTunnelAlias(runtime, action, alias, id = crypto.randomUUID(), timeoutMs = 45000, host = HOST) {
  const bridgeAction = { adopt: 'official-tunnel-alias-adopt', repair: 'official-tunnel-alias-repair', revoke: 'official-tunnel-alias-revoke' }[action];
  if (!bridgeAction || !validAliasInput(alias) || !validID(id) ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000 ||
      ![HOST, 'com.agentcontinue.device_wake'].includes(host)) {
    throw new Error(!bridgeAction ? 'invalid_official_action' : 'invalid_request');
  }
  const request = Object.freeze({ version: 1, id, action: bridgeAction, alias });
  const startedAt = Date.now();
  let timer;
  try {
    const response = await Promise.race([
      Promise.resolve().then(() => runtime.sendNativeMessage(host, request)),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeoutMs); }),
    ]);
    if (!exactKeys(response, ['version', 'id', 'action', 'ok', 'fleet', 'operation']) ||
        response.version !== 1 || response.id !== id || response.action !== bridgeAction || typeof response.ok !== 'boolean') {
      return bridgeUnavailable(runtime, bridgeAction, host, startedAt, 'invalid-response', { requestId: id, failureStage: 'response' });
    }
    if (!response.ok) return { kind: 'rejected' };
    const op = response.operation;
    if (!validOfficialFleetState(response.fleet) || !exactKeys(op, ['id', 'action', 'status']) ||
        op.id !== id || op.action !== action || !['settled', 'not-executed', 'unknown'].includes(op.status)) {
      return bridgeUnavailable(runtime, bridgeAction, host, startedAt, 'invalid-response', { requestId: id, failureStage: 'validation' });
    }
    return { kind: 'observed', fleet: freezeFleetState(response.fleet), operation: Object.freeze({ ...op }) };
  } catch (error) {
    return bridgeUnavailable(runtime, bridgeAction, host, startedAt, bridgeFailureReason(error), { requestId: id, failureStage: 'transport' });
  } finally { clearTimeout(timer); }
}

export async function provisionOfficialTunnelAlias(runtime, { alias, tunnelId, apiKeyRef, mcpCommand = null } = {}, id = crypto.randomUUID(), timeoutMs = 45000, host = HOST) {
  if (!validAliasInput(alias) || !validTunnelInput(tunnelId) || !validKeyRefInput(apiKeyRef) ||
      mcpCommand !== null && (typeof mcpCommand !== 'string' || !mcpCommand.trim() || mcpCommand.length > 4096 || /[\x00-\x1f\x7f]/.test(mcpCommand)) ||
      !validID(id) || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000 ||
      ![HOST, 'com.agentcontinue.device_wake'].includes(host)) {
    throw new Error('invalid_request');
  }
  const request = Object.freeze({
    version: 1, id, action: 'official-tunnel-alias-provision',
    alias, tunnelId, apiKeyRef, mcpCommand: mcpCommand ? mcpCommand.trim() : null,
  });
  const startedAt = Date.now();
  let timer;
  try {
    const response = await Promise.race([
      Promise.resolve().then(() => runtime.sendNativeMessage(host, request)),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeoutMs); }),
    ]);
    if (!exactKeys(response, ['version', 'id', 'action', 'ok', 'fleet', 'operation']) ||
        response.version !== 1 || response.id !== id || response.action !== request.action || typeof response.ok !== 'boolean') {
      return bridgeUnavailable(runtime, request.action, host, startedAt, 'invalid-response', { requestId: id, failureStage: 'response' });
    }
    if (!response.ok) return { kind: 'rejected' };
    const op = response.operation;
    if (!validOfficialFleetState(response.fleet) || !exactKeys(op, ['id', 'action', 'status']) ||
        op.id !== id || op.action !== 'provision' || !['settled', 'not-executed', 'unknown'].includes(op.status)) {
      return bridgeUnavailable(runtime, request.action, host, startedAt, 'invalid-response', { requestId: id, failureStage: 'validation' });
    }
    return { kind: 'observed', fleet: freezeFleetState(response.fleet), operation: Object.freeze({ ...op }) };
  } catch (error) {
    return bridgeUnavailable(runtime, request.action, host, startedAt, bridgeFailureReason(error), { requestId: id, failureStage: 'transport' });
  } finally { clearTimeout(timer); }
}

export async function recoverOfficialTunnelFleet(runtime, id = crypto.randomUUID(), timeoutMs = 60000, host = HOST) {
  if (!validID(id) || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000 ||
      ![HOST, 'com.agentcontinue.device_wake'].includes(host)) throw new Error('invalid_request');
  const request = Object.freeze({ version: 1, id, action: 'official-tunnel-fleet-recover' });
  const startedAt = Date.now();
  let timer;
  try {
    const response = await Promise.race([
      Promise.resolve().then(() => runtime.sendNativeMessage(host, request)),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeoutMs); }),
    ]);
    if (!exactKeys(response, ['version', 'id', 'action', 'ok', 'fleet', 'operation']) ||
        response.version !== 1 || response.id !== id || response.action !== request.action || typeof response.ok !== 'boolean') {
      return bridgeUnavailable(runtime, request.action, host, startedAt, 'invalid-response', { requestId: id, failureStage: 'response' });
    }
    if (!response.ok) return { kind: 'rejected' };
    const op = response.operation;
    if (!validOfficialFleetState(response.fleet) || !exactKeys(op, ['id', 'action', 'status']) ||
        op.id !== id || op.action !== 'recover-all' || !['settled', 'not-executed', 'unknown'].includes(op.status)) {
      return bridgeUnavailable(runtime, request.action, host, startedAt, 'invalid-response', { requestId: id, failureStage: 'validation' });
    }
    return { kind: 'observed', fleet: freezeFleetState(response.fleet), operation: Object.freeze({ ...op }) };
  } catch (error) {
    return bridgeUnavailable(runtime, request.action, host, startedAt, bridgeFailureReason(error), { requestId: id, failureStage: 'transport' });
  } finally { clearTimeout(timer); }
}

export async function controlOfficialRuntime(runtime, action, id = crypto.randomUUID(), timeoutMs = 45000, host = HOST) {
  const bridgeAction = officialControlActions[action];
  if (!bridgeAction || !validID(id) || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000 ||
      ![HOST, 'com.agentcontinue.device_wake'].includes(host)) {
    throw new Error(!bridgeAction ? 'invalid_official_action' : 'invalid_request');
  }
  const request = Object.freeze({ version: 1, id, action: bridgeAction });
  const startedAt = Date.now();
  let timer;
  try {
    const response = await Promise.race([
      Promise.resolve().then(() => runtime.sendNativeMessage(host, request)),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeoutMs); }),
    ]);
    if (!exactKeys(response, ['version', 'id', 'action', 'ok', 'state', 'operation']) ||
        response.version !== 1 || response.id !== id || response.action !== bridgeAction ||
        typeof response.ok !== 'boolean') return bridgeUnavailable(runtime, bridgeAction, host, startedAt, 'invalid-response', { requestId: id, failureStage: 'response' });
    if (!response.ok) {
      reportBridgeDiagnostic(runtime, bridgeAction, host, startedAt, 'rejected', 'rejected', { requestId: id, failureStage: 'response' });
      return { kind: 'rejected' };
    }
    const s = response.state, op = response.operation;
    if (!validOfficialState(s) || !exactKeys(op, ['id', 'action', 'status']) ||
        op.id !== id || op.action !== action ||
        !['in-progress', 'settled', 'not-executed', 'unknown'].includes(op.status)) {
      return bridgeUnavailable(runtime, bridgeAction, host, startedAt, 'invalid-response', { requestId: id, failureStage: 'validation' });
    }
    reportBridgeDiagnostic(runtime, bridgeAction, host, startedAt, 'observed', 'observed', {
      requestId: id, operationId: op.id, operationAction: op.action, operationStatus: op.status,
      officialState: s,
    });
    return { kind: 'observed', state: Object.freeze({ ...s }), operation: Object.freeze({ ...op }) };
  } catch (error) {
    return bridgeUnavailable(runtime, bridgeAction, host, startedAt, bridgeFailureReason(error), { requestId: id, failureStage: 'transport' });
  } finally { clearTimeout(timer); }
}

export async function upgradeOfficialRuntimeMcp(runtime, id = crypto.randomUUID(), timeoutMs = 45000, host = HOST) {
  const bridgeAction = 'official-runtime-upgrade-mcp';
  if (!validID(id) || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000 ||
      ![HOST, 'com.agentcontinue.device_wake'].includes(host)) {
    throw new Error('invalid_request');
  }
  const request = Object.freeze({ version: 1, id, action: bridgeAction });
  const startedAt = Date.now();
  let timer;
  try {
    const response = await Promise.race([
      Promise.resolve().then(() => runtime.sendNativeMessage(host, request)),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeoutMs); }),
    ]);
    if (!exactKeys(response, ['version', 'id', 'action', 'ok', 'state', 'operation']) ||
        response.version !== 1 || response.id !== id || response.action !== bridgeAction ||
        typeof response.ok !== 'boolean') {
      return bridgeUnavailable(runtime, bridgeAction, host, startedAt, 'invalid-response', { requestId: id, failureStage: 'response' });
    }
    if (!response.ok) {
      reportBridgeDiagnostic(runtime, bridgeAction, host, startedAt, 'rejected', 'rejected', { requestId: id, failureStage: 'response' });
      return { kind: 'rejected' };
    }
    const s = response.state, op = response.operation;
    if (!validOfficialState(s) || !exactKeys(op, ['id', 'action', 'status']) ||
        op.id !== id || op.action !== 'upgrade-mcp' ||
        !['in-progress', 'settled', 'not-executed', 'unknown'].includes(op.status)) {
      return bridgeUnavailable(runtime, bridgeAction, host, startedAt, 'invalid-response', { requestId: id, failureStage: 'validation' });
    }
    reportBridgeDiagnostic(runtime, bridgeAction, host, startedAt, 'observed', 'observed', {
      requestId: id, operationId: op.id, operationAction: op.action, operationStatus: op.status,
      officialState: s,
    });
    return { kind: 'observed', state: Object.freeze({ ...s }), operation: Object.freeze({ ...op }) };
  } catch (error) {
    return bridgeUnavailable(runtime, bridgeAction, host, startedAt, bridgeFailureReason(error), { requestId: id, failureStage: 'transport' });
  } finally { clearTimeout(timer); }
}

export async function readOfficialStartupStatus(runtime, id = crypto.randomUUID(), timeoutMs = 5000, host = HOST, options = {}) {
  if (!validID(id) || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000 ||
      ![HOST, 'com.agentcontinue.device_wake'].includes(host) ||
      !validReadOptions(options)) throw new Error('invalid_request');
  const retryTransportOnce = Boolean(options.retryTransportOnce);
  const request = Object.freeze({ version: 1, id, action: 'official-startup-status' });
  const startedAt = Date.now();
  try {
    const response = await sendNativeReadWithRetry(runtime, host, request, timeoutMs, retryTransportOnce);
    const s = response?.state;
    if (!exactKeys(response, ['version', 'id', 'action', 'ok', 'state']) ||
        response.version !== 1 || response.id !== id || response.action !== request.action || response.ok !== true ||
        !validOfficialStartupState(s)) return bridgeUnavailable(runtime, request.action, host, startedAt, 'invalid-response', { requestId: id, failureStage: 'validation' });
    reportBridgeDiagnostic(runtime, request.action, host, startedAt, 'observed', 'observed', { requestId: id, startupState: s });
    return { kind: 'observed', state: Object.freeze({ ...s }) };
  } catch (error) {
    return bridgeUnavailable(runtime, request.action, host, startedAt, bridgeFailureReason(error), { requestId: id, failureStage: 'transport' });
  }
}

export async function readOfficialStartupOperation(runtime, pending, timeoutMs = 5000) {
  if (!pending || typeof pending !== 'object' || Array.isArray(pending) ||
      !['id', 'action', 'host'].every(key => Object.hasOwn(pending, key))) throw new Error('invalid_request');
  const { id, action: startupAction, host } = pending;
  if (!validID(id) || !['enable', 'disable'].includes(startupAction) || ![HOST, BROWSER_WAKE_HOST].includes(host) ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) throw new Error('invalid_request');
  const action = 'official-startup-operation-status';
  const request = Object.freeze({ version: 1, id, action, startupAction });
  const startedAt = Date.now();
  let response, timer;
  try {
    response = await Promise.race([
      Promise.resolve().then(() => runtime.sendNativeMessage(host, request)),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeoutMs); }),
    ]);
  } catch (error) {
    return bridgeUnavailable(runtime, action, host, startedAt, bridgeFailureReason(error));
  } finally { clearTimeout(timer); }

  const op = response?.operation;
  if (!exactKeys(response, ['version', 'id', 'action', 'ok', 'operation']) ||
      response.version !== 1 || response.id !== id || response.action !== action || response.ok !== true ||
      (op !== null && (!exactKeys(op, ['id', 'action', 'status']) || op.id !== id || op.action !== startupAction ||
       !['in-progress', 'unknown', 'settled', 'not-executed'].includes(op.status)))) {
    return bridgeUnavailable(runtime, action, host, startedAt, 'invalid-response');
  }
  reportBridgeDiagnostic(runtime, action, host, startedAt, 'observed', 'observed');
  return { kind: 'observed', operation: op === null ? null : Object.freeze({ id, action: startupAction, status: op.status }) };
}

export async function observeOfficialStartupBridge(runtime, { allowWake = () => false, timeoutMs = 5000, retryTransportOnce = false } = {}) {
  const opts = retryTransportOnce ? { retryTransportOnce: true } : {};
  const current = await readOfficialStartupStatus(runtime, undefined, timeoutMs, HOST, opts);
  if (current.kind === 'unavailable' && current.reason === 'host-absent' && allowWake() === true) {
    return { ...await readOfficialStartupStatus(runtime, undefined, timeoutMs, BROWSER_WAKE_HOST, opts), host: BROWSER_WAKE_HOST };
  }
  return { ...current, host: HOST };
}

export const hasOwnedStartupDuplicate = state => Boolean(state && state.mechanism === 'conflict' &&
  state.task === 'ready' && state.entry === 'ready');

function hasReadyStartupEntry(state) {
  return state.mechanism === 'task-scheduler' && state.task === 'ready' && state.entry === 'not-observed' ||
    state.mechanism === 'startup-folder' && ['disabled', 'not-observed'].includes(state.task) && state.entry === 'ready';
}

export function hasOrphanedStartupRegistration(state) {
  return validOfficialStartupState(state) && state.enabled === 'enabled' && state.user === 'current' &&
    state.mechanism === 'none' && state.task === 'not-observed' && state.entry === 'not-observed';
}

export async function confirmOrphanedStartup(runtime, host, original) {
  if (!hasOrphanedStartupRegistration(original) || ![HOST, 'com.agentcontinue.device_wake'].includes(host)) return false;
  try {
    const latest = await readOfficialStartupStatus(runtime, undefined, 5000, host);
    return latest.kind === 'observed' && hasOrphanedStartupRegistration(latest.state) &&
      latest.state.profile === original.profile && latest.state.helper === original.helper;
  } catch { return false; }
}

export function startupChangeConfirmed(action, state) {
  if (action === 'enable') return officialStartupReady(state);
  return action === 'disable' && validOfficialStartupState(state) && state.user === 'current' &&
    state.enabled === 'disabled' && state.mechanism === 'none' &&
    ['disabled', 'not-observed'].includes(state.task) && state.entry === 'not-observed';
}

export function officialStartupReady(state) {
  return Boolean(state && state.enabled === 'enabled' && state.user === 'current' &&
    state.helper === 'valid' && state.profile === 'bound' && hasReadyStartupEntry(state));
}

export function canResolveOfficialStartupUnknown(operation, state) {
  if (operation?.status !== 'unknown' || operation.replyObserved !== true ||
      !validOfficialStartupState(state) || state.user !== 'current') return false;
  const taskInactive = ['disabled', 'not-observed'].includes(state.task);
  const ownedMechanism = hasReadyStartupEntry(state);
  if (!['enable', 'disable'].includes(operation.action)) return false;
  if (state.enabled === 'disabled') {
    return ownedMechanism || hasOwnedStartupDuplicate(state) ||
      state.mechanism === 'none' && taskInactive && state.entry === 'not-observed';
  }
  return operation.action === 'enable' && officialStartupReady(state);
}

const startupReceiptKeys = ['id', 'action', 'host', 'status', 'replyObserved', 'readbackConfirmed'];
export const sameStartupReceipt = (left, right) => left === right || Boolean(left && right &&
  startupReceiptKeys.every(key => left[key] === right[key]));
const validStartupReceipt = value => exactKeys(value, startupReceiptKeys) && validID(value.id) &&
  ['enable', 'disable'].includes(value.action) && [HOST, BROWSER_WAKE_HOST].includes(value.host) &&
  ['unknown', 'settled', 'not-executed'].includes(value.status) && typeof value.replyObserved === 'boolean' &&
  typeof value.readbackConfirmed === 'boolean' && (!value.readbackConfirmed || value.replyObserved && value.status === 'unknown') &&
  (value.status !== 'settled' || value.replyObserved);
export const unresolvedOfficialStartup = receipt => receipt?.status === 'unknown' && !receipt.readbackConfirmed;

export function createOfficialStartupJournal({ storage, locks }) {
  const supported = typeof locks?.request === 'function' && typeof storage?.get === 'function' &&
    typeof storage?.set === 'function';
  async function read() {
    try {
      const value = (await storage.get([OFFICIAL_STARTUP_OPERATION_KEY]))[OFFICIAL_STARTUP_OPERATION_KEY] ?? null;
      return value === null || validStartupReceipt(value) ? { ok: true, record: value } : { ok: false };
    } catch { return { ok: false }; }
  }
  async function change(expected, next, permit = () => true) {
    if (!supported || !validStartupReceipt(next)) return null;
    try {
      return await locks.request(STARTUP_LOCK, async () => {
        const before = await read();
        if (!before.ok || !sameStartupReceipt(before.record, expected) || !await permit()) return null;
        await storage.set({ [OFFICIAL_STARTUP_OPERATION_KEY]: next });
        const after = await read();
        return after.ok && sameStartupReceipt(after.record, next) ? after.record : null;
      });
    } catch { return null; }
  }
  const cancelUnsent = pending => pending && unresolvedOfficialStartup(pending) && !pending.replyObserved
    ? change(pending, { ...pending, status: 'not-executed' }) : null;
  return Object.freeze({
    supported,
    read,
    async begin(expected, { id, action, host }, permit) {
      if (unresolvedOfficialStartup(expected)) return null;
      const pending = { id, action, host, status: 'unknown', replyObserved: false, readbackConfirmed: false };
      const admitted = await change(expected, pending, permit);
      // Only this live admission knows it did not dispatch if persistence was not verified.
      if (!admitted) await cancelUnsent(pending);
      return admitted;
    },
    recordReply(pending, operation) {
      if (!pending || !unresolvedOfficialStartup(pending) || pending.replyObserved ||
          operation?.id !== pending.id || operation?.action !== pending.action) return null;
      return change(pending, { ...pending, status: operation.status, replyObserved: true });
    },
    cancelUnsent,
    confirmReadback(pending, host, state) {
      if (!unresolvedOfficialStartup(pending) || pending.host !== host ||
          !canResolveOfficialStartupUnknown(pending, state)) return null;
      return change(pending, { ...pending, readbackConfirmed: true });
    },
  });
}

export async function controlOfficialStartup(runtime, action, id = crypto.randomUUID(), timeoutMs = 45000, host = HOST) {
  const bridgeAction = officialStartupControlActions[action];
  if (!bridgeAction || !validID(id) || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000 ||
      ![HOST, 'com.agentcontinue.device_wake'].includes(host)) {
    throw new Error(!bridgeAction ? 'invalid_official_startup_action' : 'invalid_request');
  }
  const request = Object.freeze({ version: 1, id, action: bridgeAction });
  const startedAt = Date.now();
  let timer;
  try {
    const response = await Promise.race([
      Promise.resolve().then(() => runtime.sendNativeMessage(host, request)),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeoutMs); }),
    ]);
    if (!exactKeys(response, ['version', 'id', 'action', 'ok', 'state', 'operation']) ||
        response.version !== 1 || response.id !== id || response.action !== bridgeAction ||
        typeof response.ok !== 'boolean') return bridgeUnavailable(runtime, bridgeAction, host, startedAt, 'invalid-response', { requestId: id, failureStage: 'response' });
    if (!response.ok) {
      reportBridgeDiagnostic(runtime, bridgeAction, host, startedAt, 'rejected', 'rejected', { requestId: id, failureStage: 'response' });
      return { kind: 'rejected' };
    }
    const s = response.state, op = response.operation;
    if (!validOfficialStartupState(s) || !exactKeys(op, ['id', 'action', 'status']) ||
        op.id !== id || op.action !== action || !['settled', 'not-executed', 'unknown'].includes(op.status)) {
      return bridgeUnavailable(runtime, bridgeAction, host, startedAt, 'invalid-response', { requestId: id, failureStage: 'validation' });
    }
    reportBridgeDiagnostic(runtime, bridgeAction, host, startedAt, 'observed', 'observed', {
      requestId: id, operationId: op.id, operationAction: op.action, operationStatus: op.status,
      startupState: s,
    });
    return { kind: 'observed', state: Object.freeze({ ...s }), operation: Object.freeze({ ...op }) };
  } catch (error) {
    return bridgeUnavailable(runtime, bridgeAction, host, startedAt, bridgeFailureReason(error), { requestId: id, failureStage: 'transport' });
  } finally { clearTimeout(timer); }
}

async function browserControl(runtime, action, id, ownerId, timeoutMs) {
  const unavailable = { kind: 'unavailable', reason: 'transport' };
  let timer;
  try {
    const reply = await Promise.race([
      Promise.resolve().then(() => runtime.sendMessage({ type: BROWSER_DEVICE_MESSAGE, ownerId,
        request: { version: 1, id, action } })),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); }),
    ]);
    if (action === 'status' && ownerId === null && exactKeys(reply, ['id', 'error']) &&
        reply.id === id && reply.error === 'host-absent') return { kind: 'unavailable', reason: 'host-absent' };
    if (!exactKeys(reply, ['ownerId', 'response']) || !validID(reply.ownerId) ||
        (ownerId !== null && reply.ownerId !== ownerId)) return unavailable;
    try { return { ...decodeResponse(reply.response, id, action), ownerId: reply.ownerId }; }
    catch { return { kind: 'unavailable', reason: 'invalid-response' }; }
  } catch { return unavailable; }
  finally { clearTimeout(timer); }
}

export function deviceScope(target, browserManaged) {
  if (!validTarget(target) || typeof browserManaged !== 'boolean' || browserManaged && target !== null) throw new Error('invalid_request');
  return browserManaged ? browserScope : target ? ':' + target : '';
}

export function createDeviceController({ runtime, permissions, storage, locks, target = null, browserManaged = false,
  timeoutMs = 15000, onChange = () => {} }) {
  const scope = deviceScope(target, browserManaged);
  const pendingKey = PENDING_KEY + scope;
  const priorityKey = PRIORITY_PAUSE_KEY + scope;
  const revisionKey = REVISION_KEY + scope;
  const lock = LOCK + scope;
  const state = {
    target, initialized: false, permission: 'unknown', registration: 'unchecked', observation: null, observedAt: null,
    pending: null, priorityPause: null, ownerId: null, journalHealthy: false, statusBusy: false,
    mutationBusy: false, pauseBusy: false, requestingPermission: false,
    feedback: 'not-checked',
  };
  let sequence = 0, applied = 0, revision = null, observedRevision;
  let permissionRevision = 0, permissionEpoch = 0;
  const quarantines = { pending: null, priorityPause: null };
  const slots = browserManaged ? ['pending', 'priorityPause'] : ['pending'];
  const keyFor = slot => slot === 'priorityPause' ? priorityKey : pendingKey;
  const known = () => state.permission === 'granted' && state.registration === 'reachable' &&
    typeof state.observation?.paused === 'boolean' && (!browserManaged || validID(state.observation.ownerId));
  const eligible = () => state.initialized && known() && observedRevision === revision &&
    state.journalHealthy && !state.pending && !state.priorityPause && Boolean(locks?.request);
  const pauseEligible = () => browserManaged && state.initialized && state.permission === 'granted' &&
    state.journalHealthy && validID(state.ownerId) && Boolean(locks?.request) &&
    !state.priorityPause && state.pending?.action !== 'disconnect-and-pause';
  const repairEligible = () => eligible() && state.observation?.paused === false;
  const getState = () => structuredClone({ ...state,
    canMutate: eligible() && !state.statusBusy && !state.mutationBusy && !state.pauseBusy && !state.requestingPermission,
    canRepair: repairEligible() && !state.statusBusy && !state.mutationBusy && !state.pauseBusy && !state.requestingPermission,
    canPause: browserManaged ? pauseEligible() && !state.pauseBusy && !state.requestingPermission :
      eligible() && !state.statusBusy && !state.mutationBusy && !state.requestingPermission,
  });
  const notify = () => onChange(getState());
  const exclusive = callback => locks?.request ? locks.request(lock, callback) : callback();

  async function readPending() {
    try {
      const values = await storage.get([pendingKey, revisionKey, ...(browserManaged ? [priorityKey] : [])]);
      const storedRevision = values[revisionKey] ?? null;
      for (const slot of slots) {
        const value = values[keyFor(slot)];
        if (value != null && (!validPending(value, browserManaged) ||
            slot === 'priorityPause' && (value.action !== 'disconnect-and-pause' || !validID(value.ownerId)))) throw new Error('invalid_journal');
      }
      if (storedRevision !== null && (typeof storedRevision !== 'string' || storedRevision.length !== 36 ||
          !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(storedRevision))) throw new Error('invalid_journal');
      revision = storedRevision;
      for (const slot of slots) {
        const value = values[keyFor(slot)];
        let quarantinedPending = quarantines[slot];
        // A transition of the other browser slot does not settle this intent.
        const replacement = value && quarantinedPending &&
          (value.id !== quarantinedPending.pending.id || value.action !== quarantinedPending.pending.action ||
            value.ownerId !== quarantinedPending.pending.ownerId);
        if (quarantinedPending && ![quarantinedPending.before, quarantinedPending.attempt].includes(revision) &&
            (!browserManaged || replacement)) {
          quarantines[slot] = quarantinedPending = null;
        }
        if (browserManaged && quarantinedPending?.terminalProof) {
          // The exact terminal host receipt was validated before the failed
          // metadata clear. Preserve a replacement, never restore settled work.
          const pending = quarantinedPending.pending;
          state[slot] = value ? structuredClone(value) : null;
          observedRevision = undefined;
          if (value && value.id === pending.id && value.action === pending.action && value.ownerId === pending.ownerId) {
            await writePending(null, false, slot, true);
          }
          quarantines[slot] = null;
        } else if (quarantinedPending?.knownUnsent) {
          // Only source-known unsent metadata can retire without a host receipt.
          const pending = quarantinedPending.pending;
          state[slot] = value ? structuredClone(value) : null;
          observedRevision = undefined;
          if (value && value.id === pending.id && value.action === pending.action && value.ownerId === pending.ownerId) await writePending(null, true, slot);
          quarantines[slot] = null;
        } else if (quarantinedPending) {
          const pending = quarantinedPending.pending;
          state[slot] = pending;
          if (value && (value.id !== pending.id || value.action !== pending.action || value.ownerId !== pending.ownerId)) throw new Error('journal_conflict');
          if (!value) await writePending(pending, false, slot);
          quarantines[slot] = null;
        } else state[slot] = value ? structuredClone(value) : null;
      }
      const owners = new Set(slots.map(slot => state[slot]?.ownerId).filter(Boolean));
      if (owners.size > 1) throw new Error('journal_conflict');
      if (browserManaged && owners.size) state.ownerId = owners.values().next().value;
      state.journalHealthy = true;
    } catch { state.journalHealthy = false; }
  }
  async function writePending(value, knownUnsent = false, slot = 'pending', terminalProof = false) {
    // Failed writes may have committed. Unsent evidence is local to failed
    // admission; it is never persisted or inferred from a transport failure.
    const nextRevision = crypto.randomUUID();
    const pending = value || state[slot];
    quarantines[slot] = { pending, before: revision, attempt: nextRevision, knownUnsent,
      terminalProof: browserManaged && value === null && terminalProof === true };
    state[slot] = pending;
    try {
      // Fence old replies before changing the pending key. These are separate
      // awaited writes: no multi-key transaction or storage-event ordering assumed.
      await storage.set({ [revisionKey]: nextRevision });
      revision = nextRevision;
      await storage.set({ [keyFor(slot)]: value });
      state[slot] = value;
      quarantines[slot] = null;
    } catch { state.journalHealthy = false; throw new Error('journal_unavailable'); }
  }
  function applyPermission(permission) {
    if (state.permission !== permission) permissionEpoch++;
    state.permission = permission;
    if (permission !== 'granted') {
      state.observation = null;
      state.observedAt = null;
      state.registration = 'unchecked';
      state.ownerId = null;
      observedRevision = undefined;
    }
  }
  async function readPermission() {
    const current = ++permissionRevision;
    let permission;
    try { permission = await permissions.contains({ permissions: ['nativeMessaging'] }) ? 'granted' : 'absent'; }
    catch { permission = 'unknown'; }
    if (current !== permissionRevision) return false;
    applyPermission(permission);
    return state.permission === 'granted';
  }
  async function initialize() {
    try { await exclusive(readPending); }
    catch { state.journalHealthy = false; }
    await readPermission();
    state.initialized = true;
    notify();
  }
  async function refreshPending() {
    try { await exclusive(readPending); }
    catch { state.journalHealthy = false; }
    notify();
  }
  async function requestPermission(consented) {
    if (consented !== true || !state.initialized || state.pending || state.priorityPause || !state.journalHealthy ||
        state.requestingPermission || state.statusBusy || state.mutationBusy || state.pauseBusy) return;
    state.requestingPermission = true;
    const current = ++permissionRevision;
    try {
      // No await before request: preserve the explicit button's user gesture.
      const request = permissions.request({ permissions: ['nativeMessaging'] });
      notify();
      const granted = await request;
      if (current === permissionRevision) {
        applyPermission(granted ? 'granted' : 'absent');
        state.feedback = state.permission === 'granted' ? 'permission-granted' : 'permission-denied';
      }
    } catch {
      if (current === permissionRevision) { applyPermission('unknown'); state.feedback = 'permission-unavailable'; }
    }
    finally { state.requestingPermission = false; notify(); }
  }
  async function observe(result, id, action, order, requestRevision, requestPermissionEpoch) {
    await exclusive(async () => {
      if (order < applied) return;
      applied = order;
      await readPending();
      if (requestPermissionEpoch !== permissionEpoch || state.permission !== 'granted') {
        state.registration = 'unchecked';
        state.observation = null;
        state.observedAt = null;
        observedRevision = undefined;
        state.feedback = state.permission === 'granted' ? 'not-checked' : 'permission-required';
        return;
      }
      if (!state.journalHealthy || requestRevision !== revision) {
        state.registration = 'unchecked';
        state.observation = null;
        state.observedAt = null;
        observedRevision = undefined;
        state.feedback = !state.journalHealthy ? 'local-unavailable' : state.pending ? 'unconfirmed' : 'not-checked';
        return;
      }
      state.registration = result.kind === 'observed' || result.kind === 'rejected' ? 'reachable' :
        result.reason === 'host-absent' ? 'absent' : 'unknown';
      state.observation = result.kind === 'observed' ? result : null;
      if (browserManaged && result.kind === 'observed') state.ownerId = result.ownerId;
      state.observedAt = result.kind === 'observed' ? Date.now() : null;
      observedRevision = requestRevision;
      state.feedback = result.kind === 'observed' ? 'observed' : result.kind === 'rejected' ? 'rejected' : result.reason;
      if (!state.journalHealthy || result.kind !== 'observed') return;
      const op = result.operation;
      const matchingSlot = op && slots.find(slot => state[slot] && op.id === state[slot].id && op.action === state[slot].action &&
        (!state[slot].ownerId || state[slot].ownerId === result.ownerId));
      // A generic healthy status or an unrelated receipt never releases an unknown mutation.
      if (matchingSlot && ['settled', 'not-executed'].includes(op.status)) await writePending(null, false, matchingSlot, true);
      else if (!matchingSlot && op && !['settled', 'not-executed'].includes(op.status)) {
        const slot = browserManaged && op.action === 'disconnect-and-pause' && state.pending ? 'priorityPause' : 'pending';
        if (!state[slot]) await writePending({ version: 1, id: op.id, action: op.action,
          ...(browserManaged ? { ownerId: result.ownerId } : {}) }, false, slot);
      }
      observedRevision = revision;
      if (action !== 'status' && (!op || op.id !== id || op.action !== action)) state.feedback = 'unconfirmed';
    });
  }
  async function run(action) {
    if (!actions.has(action)) throw new Error('invalid_action');
    const mutation = action !== 'status';
    const priorityAction = browserManaged && action === 'disconnect-and-pause';
    if (!state.initialized || state.requestingPermission || (mutation ?
      !(priorityAction ? getState().canPause : action === 'repair-saved-connection' ? getState().canRepair : getState().canMutate) : state.statusBusy)) return;
    const busyKey = priorityAction ? 'pauseBusy' : mutation ? 'mutationBusy' : 'statusBusy';
    state[busyKey] = true;
    state.feedback = mutation ? 'requesting-mutation' : 'checking';
    notify();
    try {
      const queried = new Set();
      const deadline = Date.now() + Math.min(timeoutMs, 14500);
      const maxReads = browserManaged && !mutation ? 2 : 1;
      for (let read = 0; read < maxReads; read++) {
        const order = ++sequence;
        let id = crypto.randomUUID();
        let send = false, requestRevision, requestPermissionEpoch, ownerId = null;
        await exclusive(async () => {
          await readPending();
          if (!await readPermission()) { state.feedback = 'permission-required'; return; }
          requestPermissionEpoch = permissionEpoch;
          if (mutation) {
            if (!(priorityAction ? pauseEligible() : action === 'repair-saved-connection' ? repairEligible() : eligible())) { state.feedback = state.pending ? 'unconfirmed' : 'not-checked'; return; }
            if (browserManaged) ownerId = state.ownerId;
            // Transport is reached only after both admission writes succeed.
            await writePending({ version: 1, id, action, ...(browserManaged ? { ownerId } : {}) }, true,
              priorityAction && state.pending ? 'priorityPause' : 'pending');
          } else {
            const pending = [state.priorityPause, state.pending].find(value => value && !queried.has(value.id));
            if (read && !pending) return;
            if (pending) id = pending.id;
            if (browserManaged) ownerId = pending?.ownerId || state.ownerId;
            if (Date.now() >= deadline) return;
          }
          requestRevision = revision;
          send = true;
        });
        notify();
        if (send) {
          queried.add(id);
          const result = browserManaged ? await browserControl(runtime, action, id, ownerId,
            mutation ? timeoutMs : Math.max(1, Math.min(5000, deadline - Date.now()))) :
            await controlDevice(runtime, action, id, timeoutMs, target);
          await observe(result, id, action, order, requestRevision, requestPermissionEpoch);
        } else break;
      }
    } catch { state.journalHealthy = false; state.feedback = 'local-unavailable'; }
    finally { state[busyKey] = false; notify(); }
  }
  return { initialize, refreshPending, requestPermission, run, getState };
}
