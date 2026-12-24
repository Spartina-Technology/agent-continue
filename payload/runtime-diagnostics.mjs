import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync, spawn as nodeSpawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readState } from './runtime.mjs';
import { inspectTunnelProfile } from './profile.mjs';
import {
  defaultOfficialStartupState,
  readOfficialStartupRecord,
  validUserSid,
  writeOfficialStartupRecord,
} from './official-startup.mjs';

const exact = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const baseState = () => ({ installation: 'verified', configuration: 'missing', manager: 'stopped',
  tunnel: 'not-configured', paused: true, chatAuthorization: 'not-observed' });

function regularBytes(file, limit) {
  let fd;
  try {
    const before = fs.lstatSync(file, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.ino === 0n ||
        before.size < 1n || before.size > BigInt(limit)) return null;
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const opened = fs.fstatSync(fd, { bigint: true });
    const missingVolume = process.platform === 'win32' && before.dev === 0n;
    if (opened.ino !== before.ino || opened.size !== before.size || opened.birthtimeNs !== before.birthtimeNs ||
        (missingVolume ? opened.dev === 0n || !sameFileHandle(file, opened) : opened.dev !== before.dev)) return null;
    const bytes = Buffer.alloc(Number(opened.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) return null;
      offset += count;
    }
    const current = fs.lstatSync(file, { bigint: true });
    if (current.dev !== before.dev || current.ino !== before.ino || current.size !== before.size ||
        current.mtimeNs !== before.mtimeNs || current.ctimeNs !== before.ctimeNs ||
        (missingVolume && !sameFileHandle(file, opened))) return null;
    return { bytes, mtimeMs: Number(before.mtimeNs) / 1_000_000 };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

const payloadPath = /^[A-Za-z0-9@_.+-]{1,128}$/;
const payloadSha256 = /^[a-f0-9]{64}$/;
const payloadProviderVersion = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?$/;

function checkedPayloadManifest(value) {
  if (!exact(value, ['format', 'version', 'provider', 'files']) || value.format !== 'agent-continue-payload' ||
      value.version !== 1 || !exact(value.provider, ['name', 'version']) ||
      typeof value.provider.name !== 'string' || !value.provider.name.length || value.provider.name.length > 128 ||
      typeof value.provider.version !== 'string' || !payloadProviderVersion.test(value.provider.version) ||
      !Array.isArray(value.files) || !value.files.length || value.files.length > 256) return null;
  const seen = new Set();
  let total = 0;
  const files = [];
  for (const file of value.files) {
    if (!exact(file, ['path', 'bytes', 'sha256']) || typeof file.path !== 'string' ||
        !payloadPath.test(file.path) || file.path === '.' || file.path === '..' || seen.has(file.path) ||
        !Number.isInteger(file.bytes) || file.bytes < 0 || file.bytes > 4 * 1024 * 1024 ||
        typeof file.sha256 !== 'string' || !payloadSha256.test(file.sha256)) return null;
    seen.add(file.path);
    total += file.bytes;
    files.push(Object.freeze({ path: file.path, bytes: file.bytes, sha256: file.sha256 }));
  }
  if (total > 8 * 1024 * 1024) return null;
  return Object.freeze({ format: value.format, version: value.version,
    provider: Object.freeze({ name: value.provider.name, version: value.provider.version }),
    files: Object.freeze(files) });
}

function payloadAuditResult(status, expected = null, installed = null, drifted = [], missing = [], extra = []) {
  const hash = value => value ? crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex') : null;
  return Object.freeze({ status, expectedFiles: expected?.files.length ?? 0, installedFiles: installed?.files.length ?? 0,
    manifestMatches: expected !== null && installed !== null && JSON.stringify(expected) === JSON.stringify(installed),
    expectedManifestSha256: hash(expected), installedManifestSha256: hash(installed),
    drifted: Object.freeze([...drifted].sort()), missing: Object.freeze([...missing].sort()), extra: Object.freeze([...extra].sort()) });
}

export function auditInstalledPayload(root, expectedValue) {
  if (expectedValue === null || expectedValue === undefined) return payloadAuditResult('not-observed');
  const expected = checkedPayloadManifest(expectedValue);
  if (!expected || typeof root !== 'string' || !path.isAbsolute(root)) return payloadAuditResult('invalid');
  let installed;
  try {
    const record = regularBytes(path.join(root, 'payload-manifest.json'), 65536);
    if (!record) return payloadAuditResult('invalid', expected);
    installed = checkedPayloadManifest(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(record.bytes)));
    if (!installed) return payloadAuditResult('invalid', expected);
    const app = path.join(root, 'app');
    const info = fs.lstatSync(app, { bigint: true });
    if (!info.isDirectory() || info.isSymbolicLink()) return payloadAuditResult('invalid', expected, installed);
    const actualNames = fs.readdirSync(app).sort();
    const expectedNames = new Set(expected.files.map(file => file.path));
    const installedNames = new Map(installed.files.map(file => [file.path, file]));
    const drifted = [], missing = [], extra = actualNames.filter(name => !expectedNames.has(name) && name !== 'device-native-binding.json');
    for (const file of expected.files) {
      const bytes = regularBytes(path.join(app, file.path), 4 * 1024 * 1024)?.bytes ?? null;
      if (!bytes) { missing.push(file.path); continue; }
      const digest = crypto.createHash('sha256').update(bytes).digest('hex');
      const installedFile = installedNames.get(file.path);
      if (bytes.length !== file.bytes || digest !== file.sha256 || !installedFile ||
          installedFile.bytes !== file.bytes || installedFile.sha256 !== file.sha256) drifted.push(file.path);
    }
    const status = payloadAuditResult('current', expected, installed, drifted, missing, extra);
    return status.status === 'current' && (!status.manifestMatches || drifted.length || missing.length || extra.length) ?
      payloadAuditResult('upgrade-required', expected, installed, drifted, missing, extra) : status;
  } catch { return payloadAuditResult('invalid', expected, installed); }
}

function savedPause(root) {
  try {
    const file = regularBytes(path.join(root, 'lifecycle.json'), 1024);
    if (!file) return true;
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(file.bytes));
    if (exact(value, ['format', 'version', 'paused']) && value.format === 'agent-continue-lifecycle' &&
        value.version === 1 && typeof value.paused === 'boolean') return value.paused;
    if (exact(value, ['format', 'version', 'paused', 'resumeOnLogin', 'loginGeneration']) &&
        value.format === 'agent-continue-lifecycle' && value.version === 2 && value.paused === true &&
        value.resumeOnLogin === true && Number.isSafeInteger(value.loginGeneration) && value.loginGeneration >= 0) return true;
  } catch { }
  return null;
}

async function managerState(root, state, observeManager) {
  let channelPresent = true;
  try { fs.lstatSync(path.join(root, 'device-channel.json')); }
  catch (error) {
    if (error.code !== 'ENOENT') { state.manager = 'unknown'; return; }
    channelPresent = false;
  }
  if (!channelPresent) { state.manager = 'stopped'; return; }
  if (typeof observeManager !== 'function') { state.manager = 'unknown'; return; }
  let observation;
  try { observation = await observeManager(); }
  catch { state.manager = 'unknown'; return; }
  if (observation === null || observation === undefined) { state.manager = 'stopped'; return; }
  if (!exact(observation, ['paused', 'connection']) ||
      observation.paused !== null && typeof observation.paused !== 'boolean' ||
      !['ready', 'disconnected', 'unknown'].includes(observation.connection)) {
    state.manager = 'unknown';
    return;
  }
  state.paused = observation.paused;
  state.manager = observation.connection === 'ready' ? 'ready' :
    observation.connection === 'disconnected' && observation.paused === true ? 'stopped' : 'unknown';
}

function healthAddress(root) {
  const file = path.join(root, 'health.url');
  try { fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return { kind: 'missing' }; throw error; }
  const record = regularBytes(file, 2048);
  if (!record) return { kind: 'invalid' };
  let address;
  try { address = new URL(record.bytes.toString('utf8').trim()); }
  catch { return { kind: 'invalid' }; }
  if (address.protocol !== 'http:' || address.hostname !== '127.0.0.1' || !address.port ||
      address.username || address.password || address.pathname !== '/' || address.search || address.hash) {
    return { kind: 'invalid' };
  }
  return { kind: 'valid', address, mtimeMs: record.mtimeMs };
}

async function tunnelState(root, state, options) {
  if (state.configuration !== 'configured') return;
  let health;
  try { health = healthAddress(root); }
  catch { state.tunnel = 'unknown'; return; }
  if (health.kind === 'missing') { state.tunnel = 'not-observed'; return; }
  if (health.kind === 'invalid') { state.tunnel = 'unknown'; return; }
  const now = options.now(), uptime = options.uptimeSeconds();
  if (!Number.isFinite(now) || !Number.isFinite(uptime) || uptime < 0) { state.tunnel = 'unknown'; return; }
  const bootFloor = now - uptime * 1000 - 2000;
  const currentBoot = health.mtimeMs >= bootFloor && health.mtimeMs <= now + 2000;
  let response;
  try {
    response = await options.fetch(new URL('/readyz', health.address),
      { redirect: 'error', signal: AbortSignal.timeout(750) });
  } catch { state.tunnel = 'unreachable'; return; }
  try { if (response?.body) await response.body.cancel(); } catch { }
  state.tunnel = response?.status === 200 ? currentBoot ? 'ready' : 'stale' : 'unreachable';
}

export async function readRuntimeDiagnostics(root, options = {}) {
  const defaults = { inspectTunnelProfile, observeManager: null, fetch: globalThis.fetch,
    now: () => Date.now(), uptimeSeconds: () => os.uptime() };
  if (!options || typeof options !== 'object' || Array.isArray(options) ||
      Object.keys(options).some(key => !Object.hasOwn(defaults, key))) throw new Error('invalid_diagnostic_options');
  const io = { ...defaults, ...options };
  for (const key of ['inspectTunnelProfile', 'fetch', 'now', 'uptimeSeconds']) {
    if (typeof io[key] !== 'function') throw new Error('invalid_diagnostic_options');
  }
  if (io.observeManager !== null && typeof io.observeManager !== 'function') throw new Error('invalid_diagnostic_options');
  const state = baseState();
  try { root = readState(root).root; }
  catch { return { installation: 'invalid', configuration: 'invalid', manager: 'unknown',
    tunnel: 'unknown', paused: null, chatAuthorization: 'not-observed' }; }
  try {
    const inspected = io.inspectTunnelProfile(root);
    if (inspected?.configured === true) state.configuration = 'configured';
    else if (inspected?.configured === false) state.configuration = 'missing';
    else state.configuration = 'invalid';
  } catch { state.configuration = 'invalid'; }
  if (state.configuration === 'invalid') state.tunnel = 'unknown';
  const paused = savedPause(root);
  if (paused !== null) state.paused = paused;
  await managerState(root, state, io.observeManager);
  await tunnelState(root, state, io);
  return Object.freeze(state);
}

const officialBaseState = () => ({ mcp: 'missing', mcpHealth: 'not-configured', configuration: 'missing', client: 'unknown',
  tunnel: 'not-configured', paused: null, chatAuthorization: 'not-observed' });
const officialProfileName = /^[a-z0-9][a-z0-9_-]{0,63}\.yaml$/;
const officialTunnelId = /^tunnel_(?:[a-z0-9]{4}_)?[a-z0-9]{32}$/;

export function officialClientStateFromCount(count) {
  if (!Number.isSafeInteger(count) || count < 0) return 'unknown';
  if (count === 0) return 'stopped';
  if (count === 1) return 'running';
  return 'ambiguous';
}

function inspectOfficialClient(platform, env) {
  if (platform !== 'win32') return 'unknown';
  const systemRoot = env.SystemRoot || 'C:\\Windows';
  const powershell = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = '$items = @(Get-Process tunnel-client -ErrorAction SilentlyContinue); [pscustomobject]@{ Count = $items.Count } | ConvertTo-Json -Compress';
  try {
    const result = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', shell: false, windowsHide: true, timeout: 3000 });
    if (result.error || result.status !== 0 || typeof result.stdout !== 'string') return 'unknown';
    const value = JSON.parse(result.stdout);
    return exact(value, ['Count']) ? officialClientStateFromCount(value.Count) : 'unknown';
  } catch { return 'unknown'; }
}

function officialHealthRoots(io) {
  const candidates = [io.health];
  for (const [key, suffix] of [['XDG_STATE_HOME', ['tunnel-client', 'health']],
    ['USERPROFILE', ['.local', 'state', 'tunnel-client', 'health']],
    ['HOME', ['.local', 'state', 'tunnel-client', 'health']],
    ['LOCALAPPDATA', ['state', 'tunnel-client', 'health']]]) {
    if (typeof io.env[key] === 'string' && path.isAbsolute(io.env[key])) candidates.push(path.join(io.env[key], ...suffix));
  }
  return [...new Set(candidates.filter(value => typeof value === 'string' && path.isAbsolute(value)).map(value => path.resolve(value)))];
}

function officialProfile(bytes, alias, healthRoots) {
  try {
    if (!bytes) return null;
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.config_version !== 1 ||
        !value.control_plane || typeof value.control_plane !== 'object' || Array.isArray(value.control_plane) ||
        value.control_plane.base_url !== 'https://api.openai.com' || !officialTunnelId.test(value.control_plane.tunnel_id) ||
        typeof value.control_plane.api_key !== 'string' || value.control_plane.api_key.length > 4096 ||
        /[\x00-\x1f\x7f]/.test(value.control_plane.api_key) || !/^(?:file|env):.+/.test(value.control_plane.api_key) ||
        !value.health || typeof value.health !== 'object' || Array.isArray(value.health) ||
        typeof value.health.listen_addr !== 'string' || !/^127\.0\.0\.1:(?:0|[1-9]\d{0,4})$/.test(value.health.listen_addr) ||
        typeof value.health.url_file !== 'string' || !value.health.url_file.length || value.health.url_file.length > 4096 ||
        /[\x00-\x1f]/.test(value.health.url_file) ||
        !value.mcp || typeof value.mcp !== 'object' || Array.isArray(value.mcp) ||
        !Array.isArray(value.mcp.commands) || !value.mcp.commands.length || value.mcp.commands.length > 16) return null;
    for (const command of value.mcp.commands) {
      if (!command || typeof command !== 'object' || Array.isArray(command) ||
          typeof command.channel !== 'string' || !command.channel.length || command.channel.length > 64 ||
          typeof command.command !== 'string' || !command.command.length || command.command.length > 8192) return null;
    }
    const file = path.resolve(value.health.url_file);
    if (path.basename(file) !== alias + '.url') return null;
    for (const root of healthRoots) {
      if (path.dirname(file) !== root) continue;
      const rootInfo = fs.lstatSync(root);
      if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return null;
      return { file, value, bytes };
    }
    return null;
  } catch { return null; }
}

async function officialTunnelState(profile, io, timeoutMs = 750) {
  try { fs.lstatSync(profile.file); }
  catch (error) { return error.code === 'ENOENT' ? 'not-observed' : 'unknown'; }
  const record = regularBytes(profile.file, 2048);
  if (!record) return 'unknown';
  let address;
  try { address = new URL(new TextDecoder('utf-8', { fatal: true }).decode(record.bytes).trim()); }
  catch { return 'unknown'; }
  if (address.protocol !== 'http:' || address.hostname !== '127.0.0.1' || !address.port ||
      address.username || address.password || address.pathname !== '/' || address.search || address.hash) return 'unknown';
  const now = io.now(), uptime = io.uptimeSeconds();
  if (!Number.isFinite(now) || !Number.isFinite(uptime) || uptime < 0) return 'unknown';
  const currentBoot = record.mtimeMs >= now - uptime * 1000 - 2000 && record.mtimeMs <= now + 2000;
  try {
    const response = await io.fetch(new URL('/readyz', address), { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    try { if (response?.body) await response.body.cancel(); } catch { }
    return response?.status === 200 ? currentBoot ? 'ready' : 'stale' : 'unreachable';
  } catch { return 'unreachable'; }
}

function parseOfficialMcpDetails(responseText) {
  let value;
  try { value = JSON.parse(responseText); }
  catch { return null; }
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.schema_version !== 1 ||
      value.component !== 'mcp' || typeof value.state !== 'string') return null;
  const mcpState = ['not_observed', 'initialized', 'server_discovered', 'discovered', 'failed'].includes(value.state)
    ? value.state : 'unknown';
  const health = mcpState === 'initialized' || mcpState === 'server_discovered' || mcpState === 'discovered'
    ? 'ready' : mcpState === 'not_observed' ? 'idle' : mcpState === 'failed' ? 'failed' : 'unknown';
  const details = value.details && typeof value.details === 'object' && !Array.isArray(value.details) ? value.details : {};
  const initializeOk = details.initialize?.ok === true;
  const serverDiscoverOk = details.server_discover?.ok === true;
  const rawTools = Array.isArray(details.tools_list?.tool_names) ? details.tools_list.tool_names : [];
  const toolNames = [];
  for (const name of rawTools) {
    if (typeof name === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(name) && !toolNames.includes(name)) {
      toolNames.push(name);
      if (toolNames.length >= 32) break;
    }
  }
  const retained = details.tools_list?.retained_count;
  const toolCount = Number.isInteger(retained) && retained >= 0 && retained <= 256 ? retained : toolNames.length;
  return { health, mcpState, initializeOk, serverDiscoverOk, toolNames, toolCount };
}

async function readOfficialMcpEndpoint(profile, io, timeoutMs = 750) {
  try { fs.lstatSync(profile.file); }
  catch (error) { return { health: error.code === 'ENOENT' ? 'not-observed' : 'unknown', details: null }; }
  const record = regularBytes(profile.file, 2048);
  if (!record) return { health: 'unknown', details: null };
  let address;
  try { address = new URL(new TextDecoder('utf-8', { fatal: true }).decode(record.bytes).trim()); }
  catch { return { health: 'unknown', details: null }; }
  if (address.protocol !== 'http:' || address.hostname !== '127.0.0.1' || !address.port ||
      address.username || address.password || address.pathname !== '/' || address.search || address.hash) {
    return { health: 'unknown', details: null };
  }
  const now = io.now(), uptime = io.uptimeSeconds();
  if (!Number.isFinite(now) || !Number.isFinite(uptime) || uptime < 0 ||
      record.mtimeMs < now - uptime * 1000 - 2000 || record.mtimeMs > now + 2000) {
    return { health: 'unknown', details: null };
  }
  let response;
  try {
    response = await io.fetch(new URL('/health/mcp', address), { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  } catch { return { health: 'unknown', details: null }; }
  if (response?.status !== 200 || typeof response.body?.getReader !== 'function') return { health: 'unknown', details: null };
  const reader = response.body.getReader(), chunks = [];
  let length = 0;
  try {
    while (length <= 65536) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > 65536) return { health: 'unknown', details: null };
      chunks.push(Buffer.from(value));
    }
  } catch { return { health: 'unknown', details: null }; }
  finally { try { await reader.cancel(); } catch { } }
  if (length > 65536) return { health: 'unknown', details: null };
  const parsed = parseOfficialMcpDetails(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  if (!parsed) return { health: 'unknown', details: null };
  return { health: parsed.health, details: parsed };
}

async function officialMcpState(profile, io, timeoutMs = 750) {
  return (await readOfficialMcpEndpoint(profile, io, timeoutMs)).health;
}

const officialControlFormat = 'agent-continue-official-runtime';
const officialOperationFormat = 'agent-continue-official-operation';
const officialLockFormat = 'agent-continue-official-lock';
const officialActions = new Set(['adopt', 'repair', 'revoke']);
const officialOperationActions = new Set(['adopt', 'repair', 'revoke', 'upgrade-mcp']);
const officialOperationStatuses = new Set(['in-progress', 'settled', 'not-executed', 'unknown']);
const officialControlKeys = ['format', 'version', 'paused', 'alias', 'profileSha256', 'clientPath'];
const officialOperationKeys = ['format', 'version', 'id', 'action', 'status'];

function defaultOfficialRepairState(env = process.env) {
  return typeof env.LOCALAPPDATA === 'string' && path.isAbsolute(env.LOCALAPPDATA)
    ? path.join(env.LOCALAPPDATA, 'AgentContinue', 'official-runtime.json') : null;
}

function ensureOfficialControlRoot(file) {
  const root = path.dirname(file);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  let current = path.parse(root).root;
  for (const part of root.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const info = fs.lstatSync(current, { bigint: true });
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('invalid_official_control_state');
  }
  return root;
}

function readOfficialControl(file) {
  try {
    const record = regularBytes(file, 2048);
    if (!record) return null;
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(record.bytes));
    if (!exact(value, officialControlKeys) || value.format !== officialControlFormat || value.version !== 1 ||
        typeof value.paused !== 'boolean' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(value.alias) ||
        !/^[a-f0-9]{64}$/.test(value.profileSha256) || typeof value.clientPath !== 'string' ||
        !path.isAbsolute(value.clientPath) || value.clientPath.length > 4096 || /[\x00-\x1f]/.test(value.clientPath)) {
      throw new Error('invalid_official_control_state');
    }
    return Object.freeze({ paused: value.paused, alias: value.alias,
      profileSha256: value.profileSha256, clientPath: value.clientPath });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error('invalid_official_control_state');
  }
}

function writeOfficialRecord(file, value) {
  ensureOfficialControlRoot(file);
  const temporary = path.join(path.dirname(file), '.' + path.basename(file) + '.' + crypto.randomUUID() + '.tmp');
  let created = false;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
    created = true;
    fs.renameSync(temporary, file);
  } catch {
    if (created) { try { fs.unlinkSync(temporary); } catch { } }
    throw new Error('official_control_write_failed');
  }
}

function readOfficialOperation(file) {
  try {
    const record = regularBytes(file, 1024);
    if (!record) return null;
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(record.bytes));
    if (!exact(value, officialOperationKeys) || value.format !== officialOperationFormat || value.version !== 1 ||
        typeof value.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(value.id) ||
        !officialOperationActions.has(value.action) || !officialOperationStatuses.has(value.status)) {
      throw new Error('invalid_official_operation');
    }
    return Object.freeze({ id: value.id, action: value.action, status: value.status });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error('invalid_official_operation');
  }
}

function writeOfficialOperation(file, id, action, status) {
  writeOfficialRecord(file, { format: officialOperationFormat, version: 1, id, action, status });
}

function clearAbandonedOfficialLock(file, isAlive) {
  const recovery = file + '.recovery';
  let fd;
  try { fd = fs.openSync(recovery, 'wx', 0o600); }
  catch { throw new Error('official_control_busy'); }
  try {
    // Recheck only after winning exclusive recovery; a stale observation cannot remove a replacement.
    const record = regularBytes(file, 256);
    const value = record ? JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(record.bytes)) : null;
    if (!exact(value, ['format', 'version', 'pid']) || value.format !== officialLockFormat || value.version !== 1 ||
        !Number.isInteger(value.pid) || value.pid <= 0 || isAlive(value.pid) !== false) {
      throw new Error('official_control_busy');
    }
    fs.unlinkSync(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('official_control_busy');
  } finally {
    fs.closeSync(fd);
    try { fs.unlinkSync(recovery); } catch {}
  }
}

// Compare two handles: older Windows Node builds may report dev=0 for lstat.
function sameFileHandle(file, original) {
  const current = fs.lstatSync(file, {bigint:true, throwIfNoEntry:false});
  if (!current?.isFile() || current.nlink !== 1n || current.ino !== original.ino ||
      current.birthtimeNs !== original.birthtimeNs || original.ino === 0n) return false;
  const fd = fs.openSync(file, 'r');
  try {
    const opened = fs.fstatSync(fd, {bigint:true});
    return opened.dev === original.dev && opened.ino === original.ino &&
      opened.birthtimeNs === original.birthtimeNs && opened.nlink === 1n;
  } finally { fs.closeSync(fd); }
}

function acquireOfficialLock(file, isAlive) {
  const bytes = JSON.stringify({ format: officialLockFormat, version: 1, pid: process.pid }) + '\n';
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd;
    try { fd = fs.openSync(file, 'wx', 0o600); }
    catch (error) {
      if (error.code !== 'EEXIST') throw new Error('official_control_lock_failed');
      clearAbandonedOfficialLock(file, isAlive);
      continue;
    }
    try { fs.writeFileSync(fd, bytes); }
    catch { fs.closeSync(fd); throw new Error('official_control_lock_failed'); }
    const identity = fs.fstatSync(fd, { bigint: true });
    fs.closeSync(fd);
    return () => {
      try {
        if (sameFileHandle(file, identity)) fs.unlinkSync(file);
      } catch { }
    };
  }
  throw new Error('official_control_busy');
}

export const officialProcessAlive = pid => {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'ESRCH' ? false : null; }
};

export function acquireOfficialRuntimeLock(repairState, isAlive = officialProcessAlive) {
  ensureOfficialControlRoot(repairState);
  return acquireOfficialLock(path.join(path.dirname(repairState), 'official-runtime.lock'), isAlive);
}

function officialCandidates(io) {
  const info = fs.lstatSync(io.profiles, { bigint: true });
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('invalid_official_profile');
  const names = fs.readdirSync(io.profiles).sort().filter(name => officialProfileName.test(name));
  if (!names.length || names.length > 32) throw new Error('invalid_official_profile');
  const healthRoots = officialHealthRoots(io), candidates = [];
  for (const name of names) {
    const alias = name.slice(0, -5);
    let bytes = null;
    try { bytes = regularBytes(path.join(io.profiles, name), 65536)?.bytes ?? null; } catch { }
    const profile = officialProfile(bytes, alias, healthRoots);
    if (profile) candidates.push({ alias, ...profile });
  }
  if (!candidates.length) throw new Error('invalid_official_profile');
  return candidates;
}

function validOfficialClient(file) {
  try {
    if (typeof file !== 'string' || !path.isAbsolute(file) || file.length > 4096 || /[\x00-\x1f]/.test(file)) return null;
    const info = fs.lstatSync(file, { bigint: true });
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n || info.ino === 0n) return null;
    return path.resolve(file);
  } catch { return null; }
}

function discoverOfficialClient(io) {
  if (io.clientPath !== null) return validOfficialClient(io.clientPath);
  if (io.platform !== 'win32') return null;
  const systemRoot = io.env.SystemRoot || 'C:\\Windows';
  const powershell = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = '[Console]::OutputEncoding = [Text.Encoding]::UTF8; $p = Get-Process tunnel-client -ErrorAction SilentlyContinue | Select-Object -First 1; if ($p) { $p.Path }';
  try {
    const result = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', shell: false, windowsHide: true, timeout: 3000 });
    if (!result.error && result.status === 0 && typeof result.stdout === 'string') {
      const first = result.stdout.split(/\r?\n/).map(line => line.trim()).find(Boolean);
      const found = validOfficialClient(first);
      if (found) return found;
    }
  } catch { }
  try {
    const result = spawnSync('where.exe', ['tunnel-client'], { encoding: 'utf8', shell: false, windowsHide: true, timeout: 3000 });
    if (!result.error && result.status === 0 && typeof result.stdout === 'string') {
      const first = result.stdout.split(/\r?\n/).map(line => line.trim()).find(Boolean);
      return validOfficialClient(first);
    }
  } catch { }
  return null;
}

function officialChildEnvironment(env, candidate = null) {
  const value = { ...env };
  delete value.OPENAI_ADMIN_KEY;
  delete value.CONTROL_PLANE_API_KEY;
  delete value.CONTROL_PLANE_TUNNEL_ID;
  if (candidate?.value?.mcp?.stdio_send_initialized_notification === true &&
      !Object.hasOwn(value, 'MCP_STDIO_SEND_INITIALIZED_NOTIFICATION')) {
    value.MCP_STDIO_SEND_INITIALIZED_NOTIFICATION = 'true';
  }
  return value;
}

async function resolveOfficialClientCandidate(io, control = null) {
  const saved = control ? validOfficialClient(control.clientPath) : null;
  if (saved) return saved;
  if (io.clientPath !== null) return validOfficialClient(io.clientPath);
  return io.discoverClient ? await io.discoverClient(io) : discoverOfficialClient(io);
}

function runOfficialCommand(io, command, args, timeoutMs, candidate = null) {
  return new Promise(resolve => {
    let child, settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { child?.kill(); } catch { }
      finish({ started: true, exited: false });
    }, timeoutMs);
    try {
      child = io.spawn(command, args, { shell: false, windowsHide: true,
        env: officialChildEnvironment(io.env, candidate), stdio: ['ignore', 'pipe', 'pipe'] });
    } catch { finish({ started: false, exited: false }); return; }
    child.stdout?.on('data', () => {});
    child.stderr?.on('data', () => {});
    child.once('error', () => finish({ started: false, exited: false }));
    child.once('exit', code => finish({ started: true, exited: code === 0 }));
  });
}

async function waitOfficialReady(profile, io, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  do {
    if (await officialTunnelState(profile, io) === 'ready' &&
        ['ready', 'idle'].includes(await officialMcpState(profile, io))) return true;
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, io.pollIntervalMs));
  } while (true);
}

export async function readOfficialDoctor(options = {}) {
  const defaults = { platform: process.platform, env: process.env,
    profiles: process.env.APPDATA ? path.join(process.env.APPDATA, 'tunnel-client') : null,
    health: process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'state', 'tunnel-client', 'health') : null,
    repairState: null, clientPath: null, discoverClient: null, run: spawnSync };
  if (!options || typeof options !== 'object' || Array.isArray(options) ||
      Object.keys(options).some(key => !Object.hasOwn(defaults, key))) throw new Error('invalid_diagnostic_options');
  const io = { ...defaults, ...options };
  const unavailable = Object.freeze({ result: 'unavailable', failedChecks: Object.freeze([]), checks: Object.freeze([]) });
  if (!['win32', 'linux', 'darwin'].includes(io.platform) || !io.env || typeof io.env !== 'object' ||
      typeof io.profiles !== 'string' || !path.isAbsolute(io.profiles) ||
      io.health !== null && (typeof io.health !== 'string' || !path.isAbsolute(io.health)) ||
      io.repairState !== null && (typeof io.repairState !== 'string' || !path.isAbsolute(io.repairState)) ||
      io.clientPath !== null && (typeof io.clientPath !== 'string' || !path.isAbsolute(io.clientPath)) ||
      io.discoverClient !== null && typeof io.discoverClient !== 'function' || typeof io.run !== 'function') return unavailable;
  let candidates, client;
  try {
    candidates = officialCandidates(io);
    client = io.clientPath === null ? io.discoverClient ? await io.discoverClient(io) : discoverOfficialClient(io) :
      validOfficialClient(io.clientPath);
  } catch { return unavailable; }
  if (candidates.length !== 1 || !client) return unavailable;
  let observed;
  try {
    observed = io.run(client, ['doctor', '--profile-dir', io.profiles, '--profile', candidates[0].alias, '--json'],
      { encoding: 'utf8', shell: false, windowsHide: true, timeout: 5000, maxBuffer: 65536 });
  } catch { return unavailable; }
  if (!observed || observed.error || ![0, 2].includes(observed.status) || typeof observed.stdout !== 'string' ||
      !observed.stdout.length || observed.stdout.length > 65536) return unavailable;
  let value;
  try { value = JSON.parse(observed.stdout); } catch { return unavailable; }
  if (!exact(value, ['result', 'checks', 'next']) || !['ok', 'fail'].includes(value.result) ||
      typeof value.next !== 'string' || observed.status !== (value.result === 'ok' ? 0 : 2) ||
      !Array.isArray(value.checks) || !value.checks.length || value.checks.length > 64) return unavailable;
  const checks = [], seen = new Set();
  for (const check of value.checks) {
    if (!check || typeof check !== 'object' || Array.isArray(check)) return unavailable;
    const simple = exact(check, ['id', 'status', 'summary']);
    const pass = simple || exact(check, ['id', 'status', 'summary', 'next']);
    const detailed = exact(check, ['id', 'status', 'summary', 'why', 'evidence', 'next']);
    if (!(check.status === 'PASS' ? pass : check.status === 'FAIL' || check.status === 'SKIP' ? simple || detailed : false) ||
        typeof check.id !== 'string' || !/^[a-z0-9_-]{1,64}$/.test(check.id) || seen.has(check.id) ||
        typeof check.summary !== 'string' || Object.hasOwn(check, 'next') && !Array.isArray(check.next) ||
        Object.hasOwn(check, 'why') && typeof check.why !== 'string' ||
        Object.hasOwn(check, 'evidence') && !Array.isArray(check.evidence)) return unavailable;
    seen.add(check.id);
    checks.push(Object.freeze({ id: check.id, status: check.status }));
  }
  const failedChecks = checks.filter(check => check.status === 'FAIL').map(check => check.id);
  if (value.result === 'ok' && failedChecks.length || value.result === 'fail' && !failedChecks.length) return unavailable;
  return Object.freeze({ result: value.result, failedChecks: Object.freeze(failedChecks), checks: Object.freeze(checks) });
}

export async function controlOfficialRuntime(action, options = {}) {
  const defaults = { id: null, platform: process.platform, env: process.env,
    profiles: process.env.APPDATA ? path.join(process.env.APPDATA, 'tunnel-client') : null,
    health: process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'state', 'tunnel-client', 'health') : null,
    repairState: defaultOfficialRepairState(), clientPath: null, discoverClient: null, startOnly: false,
    inspectClient: null, inspectProcesses: null,
    fetch: globalThis.fetch, now: () => Date.now(), uptimeSeconds: () => os.uptime(),
    spawn: nodeSpawn, isAlive: officialProcessAlive,
    commandTimeoutMs: 30000, readyTimeoutMs: 15000, pollIntervalMs: 100 };
  if (!officialActions.has(action) || !options || typeof options !== 'object' || Array.isArray(options) ||
      Object.keys(options).some(key => !Object.hasOwn(defaults, key))) throw new Error('invalid_official_control_request');
  const io = { ...defaults, ...options };
  if (io.inspectClient !== null && typeof io.inspectClient !== 'function') throw new Error('invalid_official_control_request');
  if (io.inspectProcesses !== null && typeof io.inspectProcesses !== 'function') throw new Error('invalid_official_control_request');
  if (typeof io.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(io.id) ||
      !['win32', 'linux', 'darwin'].includes(io.platform) || !io.env || typeof io.env !== 'object' ||
      typeof io.profiles !== 'string' || !path.isAbsolute(io.profiles) ||
      io.health !== null && (typeof io.health !== 'string' || !path.isAbsolute(io.health)) ||
      io.repairState !== null && (typeof io.repairState !== 'string' || !path.isAbsolute(io.repairState)) ||
      io.clientPath !== null && (typeof io.clientPath !== 'string' || !path.isAbsolute(io.clientPath)) ||
      io.discoverClient !== null && typeof io.discoverClient !== 'function' ||
      typeof io.startOnly !== 'boolean' || io.startOnly && action !== 'repair' ||
      typeof io.fetch !== 'function' ||
      typeof io.now !== 'function' || typeof io.uptimeSeconds !== 'function' ||
      typeof io.spawn !== 'function' || typeof io.isAlive !== 'function' ||
      !Number.isInteger(io.commandTimeoutMs) || io.commandTimeoutMs < 1000 || io.commandTimeoutMs > 60000 ||
      !Number.isInteger(io.readyTimeoutMs) || io.readyTimeoutMs < 1000 || io.readyTimeoutMs > 60000 ||
      !Number.isInteger(io.pollIntervalMs) || io.pollIntervalMs < 10 || io.pollIntervalMs > 1000) {
    throw new Error('invalid_official_control_request');
  }
  const statusOptions = { platform: io.platform, env: io.env, profiles: io.profiles, health: io.health,
    repairState: io.repairState, inspectClient: io.inspectClient, inspectProcesses: io.inspectProcesses,
    fetch: io.fetch, now: io.now, uptimeSeconds: io.uptimeSeconds };
  const operation = status => Object.freeze({ id: io.id, action, status });
  const result = async status => Object.freeze({ operation: operation(status), state: await readOfficialTunnelStatus(statusOptions) });
  if (io.platform !== 'win32' || io.repairState === null) return result('not-executed');
  let release;
  try {
    release = acquireOfficialRuntimeLock(io.repairState, io.isAlive);
  } catch { return result('not-executed'); }
  const operationFile = path.join(path.dirname(io.repairState), 'official-runtime-operation.json');
  try {
    let previous;
    try { previous = readOfficialOperation(operationFile); }
    catch { return await result('not-executed'); }
    if (action === 'repair' && ['repair', 'upgrade-mcp'].includes(previous?.action) &&
        ['unknown', 'in-progress'].includes(previous.status)) return await result('unknown');
    let control;
    try { control = readOfficialControl(io.repairState); }
    catch {
      try { writeOfficialOperation(operationFile, io.id, action, 'not-executed'); } catch { }
      return await result('not-executed');
    }
    if (action === 'adopt') {
      let observedClient;
      try { observedClient = io.inspectClient ? io.inspectClient() : inspectScopedOfficialClient(io, control); } catch { observedClient = 'unknown'; }
      if (!['running', 'stopped'].includes(observedClient)) {
        try { writeOfficialOperation(operationFile, io.id, action, 'not-executed'); } catch { }
        return await result('not-executed');
      }
      let candidates, client;
      try {
        candidates = officialCandidates(io);
        client = await resolveOfficialClientCandidate(io, control);
      } catch { candidates = []; client = null; }
      const candidate = candidates.length === 1 ? candidates[0]
        : (control ? candidates.find(item => item.alias === control.alias &&
          crypto.createHash('sha256').update(item.bytes).digest('hex') === control.profileSha256) ?? null : null);
      if (!candidate || !client) {
        try { writeOfficialOperation(operationFile, io.id, action, 'not-executed'); } catch { }
        return await result('not-executed');
      }
      const savedValidClient = control ? validOfficialClient(control.clientPath) : null;
      if (candidate.value.mcp.commands.length !== 1 ||
          control && (candidate.alias !== control.alias ||
            crypto.createHash('sha256').update(candidate.bytes).digest('hex') !== control.profileSha256 ||
            savedValidClient && path.resolve(client) !== path.resolve(savedValidClient))) {
        try { writeOfficialOperation(operationFile, io.id, action, 'not-executed'); } catch { }
        return await result('not-executed');
      }
      try {
        const candidateSha = crypto.createHash('sha256').update(candidate.bytes).digest('hex');
        writeOfficialRecord(io.repairState, { format: officialControlFormat, version: 1, paused: false,
          alias: candidate.alias, profileSha256: candidateSha, clientPath: client });
        syncExistingFleetPauseFlag(io.repairState, candidate.alias, candidateSha, false, client);
        writeOfficialOperation(operationFile, io.id, action, 'settled');
      } catch { return await result('not-executed'); }
      return await result('settled');
    }
    if (!control) {
      try { writeOfficialOperation(operationFile, io.id, action, 'not-executed'); } catch { }
      return await result('not-executed');
    }
    if (action === 'revoke') {
      try {
        writeOfficialRecord(io.repairState, { format: officialControlFormat, version: 1, paused: true,
          alias: control.alias, profileSha256: control.profileSha256, clientPath: control.clientPath });
        syncExistingFleetPauseFlag(io.repairState, control.alias, control.profileSha256, true, control.clientPath);
        writeOfficialOperation(operationFile, io.id, action, 'in-progress');
      } catch { return await result('not-executed'); }
      const client = await resolveOfficialClientCandidate(io, control);
      if (!client) {
        try { writeOfficialOperation(operationFile, io.id, action, 'unknown'); } catch { }
        return await result('unknown');
      }
      const command = await runOfficialCommand(io, client, ['runtimes', 'stop', control.alias, '--json'], io.commandTimeoutMs);
      let status = command.started && command.exited ? 'settled' : 'unknown';
      if (status === 'settled') {
        try { if ((io.inspectClient ? io.inspectClient() : inspectScopedOfficialClient(io, control)) !== 'stopped') status = 'unknown'; }
        catch { status = 'unknown'; }
      }
      try { writeOfficialOperation(operationFile, io.id, action, status); } catch { }
      return await result(status);
    }
    if (control.paused !== false) {
      try { writeOfficialOperation(operationFile, io.id, action, 'not-executed'); } catch { }
      return await result('not-executed');
    }
    let candidate;
    try {
      candidate = officialCandidates(io).find(item => item.alias === control.alias &&
        crypto.createHash('sha256').update(item.bytes).digest('hex') === control.profileSha256);
    } catch { candidate = null; }
    const client = await resolveOfficialClientCandidate(io, control);
    if (!candidate || !client || candidate.value.mcp.commands.length !== 1) {
      try { writeOfficialOperation(operationFile, io.id, action, 'not-executed'); } catch { }
      return await result('not-executed');
    }
    const savedValidClient = validOfficialClient(control.clientPath);
    const activeClientPath = savedValidClient ? control.clientPath : client;
    if (!savedValidClient && activeClientPath !== control.clientPath) {
      try {
        writeOfficialRecord(io.repairState, { format: officialControlFormat, version: 1, paused: false,
          alias: control.alias, profileSha256: control.profileSha256, clientPath: activeClientPath });
      } catch {
        try { writeOfficialOperation(operationFile, io.id, action, 'not-executed'); } catch { }
        return await result('not-executed');
      }
    }
    const stillAdopted = () => {
      try {
        const current = readOfficialControl(io.repairState);
        return current?.paused === false && current.alias === control.alias &&
          current.profileSha256 === control.profileSha256 && current.clientPath === activeClientPath;
      } catch { return false; }
    };
    let observedClient;
    try { observedClient = io.inspectClient ? io.inspectClient() : inspectScopedOfficialClient(io, control); } catch { observedClient = 'unknown'; }
    // Startup and other owners can race before this lock is acquired. Do not
    // recycle another owner's client or replace its last operation receipt.
    if (io.startOnly && observedClient !== 'stopped') return await result('not-executed');
    let stoppedExisting = false;
    if (observedClient === 'running') {
      const health = await officialTunnelState(candidate, io);
      const mcp = await officialMcpState(candidate, io);
      const unhealthy = ['unreachable', 'stale'].includes(health) || mcp === 'failed';
      if (!unhealthy) {
        try { writeOfficialOperation(operationFile, io.id, action, 'not-executed'); } catch { }
        return await result('not-executed');
      }
      await new Promise(resolve => setTimeout(resolve, 200));
      const confirmedHealth = await officialTunnelState(candidate, io);
      const confirmedMcp = await officialMcpState(candidate, io);
      if (!['unreachable', 'stale'].includes(confirmedHealth) && confirmedMcp !== 'failed') {
        try { writeOfficialOperation(operationFile, io.id, action, 'not-executed'); } catch { }
        return await result('not-executed');
      }
      if (!stillAdopted()) {
        try { writeOfficialOperation(operationFile, io.id, action, 'not-executed'); } catch { }
        return await result('not-executed');
      }
      try { writeOfficialOperation(operationFile, io.id, action, 'in-progress'); }
      catch { return await result('not-executed'); }
      const stopped = await runOfficialCommand(io, client, ['runtimes', 'stop', control.alias, '--json'], io.commandTimeoutMs);
      if (!stopped.started || !stopped.exited) {
        try { writeOfficialOperation(operationFile, io.id, action, 'unknown'); } catch { }
        return await result('unknown');
      }
      try { observedClient = io.inspectClient ? io.inspectClient() : inspectScopedOfficialClient(io, control); } catch { observedClient = 'unknown'; }
      if (observedClient !== 'stopped') {
        try { writeOfficialOperation(operationFile, io.id, action, 'unknown'); } catch { }
        return await result('unknown');
      }
      if (!stillAdopted()) {
        try { writeOfficialOperation(operationFile, io.id, action, 'unknown'); } catch { }
        return await result('unknown');
      }
      stoppedExisting = true;
    } else if (observedClient !== 'stopped') {
      try { writeOfficialOperation(operationFile, io.id, action, 'not-executed'); } catch { }
      return await result('not-executed');
    }
    try { writeOfficialOperation(operationFile, io.id, action, 'in-progress'); }
    catch { return await result('not-executed'); }
    const profileFile = path.join(io.profiles, candidate.alias + '.yaml');
    const command = candidate.value.mcp.commands[0].command;
    const args = ['runtimes', 'connect', '--alias', candidate.alias, '--profile', candidate.alias,
      '--profile-dir', io.profiles, '--tunnel-id', candidate.value.control_plane.tunnel_id,
      '--runtime-api-key', candidate.value.control_plane.api_key, '--mcp-command', command,
      '--control-plane-base-url', 'https://api.openai.com', '--json'];
    const launched = await runOfficialCommand(io, client, args, io.commandTimeoutMs, candidate);
    // `tunnel-client runtimes connect` regenerates `<profile>.yaml` without custom flags such as
    // `mcp.stdio_send_initialized_notification`. Restore the adopted bytes atomically if stripped
    // so `profileSha256` verification and 409 gate detection remain consistent after repair.
    if (launched.started) {
      const tempProfile = path.join(io.profiles, '.' + candidate.alias + '.yaml.' + crypto.randomUUID() + '.tmp');
      let tempCreated = false;
      try {
        const afterBytes = regularBytes(profileFile, 65536)?.bytes ?? null;
        if (!afterBytes || Buffer.compare(afterBytes, candidate.bytes) !== 0) {
          fs.writeFileSync(tempProfile, candidate.bytes, { flag: 'wx', mode: 0o600 });
          tempCreated = true;
          fs.renameSync(tempProfile, profileFile);
          tempCreated = false;
        }
      } catch {
        if (tempCreated) { try { fs.unlinkSync(tempProfile); } catch { } }
      }
    }
    if (!launched.started) {
      const status = stoppedExisting ? 'unknown' : 'not-executed';
      try { writeOfficialOperation(operationFile, io.id, action, status); } catch { }
      return await result(status);
    }
    const ready = launched.exited && await waitOfficialReady(candidate, io, io.readyTimeoutMs);
    const status = ready ? 'settled' : 'unknown';
    try { writeOfficialOperation(operationFile, io.id, action, status); } catch { }
    return await result(status);
  } finally { release?.(); }
}

export function readOfficialRuntimeBinding(file = defaultOfficialRepairState()) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return null;
  const value = readOfficialControl(file);
  return value ? Object.freeze({ paused: value.paused, profileSha256: value.profileSha256 }) : null;
}

export function readOfficialRuntimeOperation(file = path.join(path.dirname(defaultOfficialRepairState() ?? ''), 'official-runtime-operation.json')) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return null;
  return readOfficialOperation(file);
}

export async function readOfficialTunnelStatus(options = {}) {
  const defaults = { platform: process.platform, env: process.env,
    profiles: process.env.APPDATA ? path.join(process.env.APPDATA, 'tunnel-client') : null,
    health: process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'state', 'tunnel-client', 'health') : null,
    repairState: null,
    inspectClient: null, inspectProcesses: null,
    fetch: globalThis.fetch, now: () => Date.now(), uptimeSeconds: () => os.uptime(),
    diagnosticTimeoutMs: 4000 };
  if (!options || typeof options !== 'object' || Array.isArray(options) ||
      Object.keys(options).some(key => !Object.hasOwn(defaults, key))) throw new Error('invalid_diagnostic_options');
  const io = { ...defaults, ...options };
  if (io.inspectClient !== null && typeof io.inspectClient !== 'function') throw new Error('invalid_diagnostic_options');
  if (io.inspectProcesses !== null && typeof io.inspectProcesses !== 'function') throw new Error('invalid_diagnostic_options');
  for (const key of ['fetch', 'now', 'uptimeSeconds']) {
    if (typeof io[key] !== 'function') throw new Error('invalid_diagnostic_options');
  }
  if (!['win32', 'linux', 'darwin'].includes(io.platform) || !io.env || typeof io.env !== 'object' ||
      typeof io.profiles !== 'string' || io.health !== null && typeof io.health !== 'string' ||
      !path.isAbsolute(io.profiles) || io.health !== null && !path.isAbsolute(io.health) ||
      io.repairState !== null && (typeof io.repairState !== 'string' || !path.isAbsolute(io.repairState)) ||
      !Number.isInteger(io.diagnosticTimeoutMs) || io.diagnosticTimeoutMs < 100 || io.diagnosticTimeoutMs > 4500) {
    return Object.freeze(officialBaseState());
  }
  const diagnosticStarted = Date.now();
  let control = null;
  if (typeof io.repairState === 'string') {
    try {
      if (fs.lstatSync(io.repairState, { throwIfNoEntry: false })) {
        control = readOfficialControl(io.repairState);
        if (!control) throw new Error('invalid_official_control_state');
      }
    } catch {
      return Object.freeze({ ...officialBaseState(), client: 'unknown', mcp: 'invalid', configuration: 'invalid', tunnel: 'unknown' });
    }
  }
  function observeClient() {
    try {
      const value = io.inspectClient ? io.inspectClient() : inspectScopedOfficialClient(io, control);
      return ['running', 'stopped', 'ambiguous'].includes(value) ? value : 'unknown';
    } catch { return 'unknown'; }
  }
  // On bound Windows devices validate the profile before querying processes.
  const deferClient = io.platform === 'win32' && !!control;
  const state = { ...officialBaseState(), client: deferClient ? 'unknown' : observeClient() };
  if (control) state.paused = control.paused;
  if (io.platform !== 'win32') return Object.freeze(state);
  let names;
  try {
    const info = fs.lstatSync(io.profiles);
    if (!info.isDirectory() || info.isSymbolicLink()) return Object.freeze({ ...state, mcp: 'invalid', configuration: 'invalid', tunnel: 'unknown' });
    names = fs.readdirSync(io.profiles).sort();
  } catch (error) {
    // A saved binding survives removal of its profile directory.
    return Object.freeze(error.code === 'ENOENT' && !control ? state :
      { ...state, mcp: 'invalid', configuration: 'invalid', tunnel: 'unknown' });
  }
  const aliases = names.filter(name => officialProfileName.test(name) &&
    (!control || name === `${control.alias}.yaml`));
  if (!aliases.length && !control) return Object.freeze(state);
  if (aliases.length > 32) return Object.freeze({ ...state, mcp: 'invalid', configuration: 'invalid', tunnel: 'unknown' });
  const candidates = [], healthRoots = officialHealthRoots(io);
  for (const name of aliases) {
    const alias = name.slice(0, -5);
    let bytes = null;
    try { bytes = regularBytes(path.join(io.profiles, name), 65536)?.bytes ?? null; } catch { }
    const profile = officialProfile(bytes, alias, healthRoots);
    if (profile && (!control || crypto.createHash('sha256').update(profile.bytes).digest('hex') === control.profileSha256)) {
      candidates.push(profile);
    }
  }
  // A machine-wide process match cannot prove ownership of a changed binding.
  if (!candidates.length) return Object.freeze({ ...state, client: 'unknown', mcp: 'invalid', configuration: 'invalid', tunnel: 'unknown' });
  const client = deferClient ? observeClient() : state.client;
  const rank = { unknown: 0, 'not-observed': 1, unreachable: 2, stale: 3, ready: 4 };
  let tunnel = 'unknown', readyProfile = null;
  for (const profile of candidates) {
    const remaining = io.diagnosticTimeoutMs - (Date.now() - diagnosticStarted);
    if (remaining <= 0) { tunnel = 'unknown'; break; }
    const observed = await officialTunnelState(profile, io, Math.min(750, remaining));
    if (rank[observed] > rank[tunnel]) { tunnel = observed; readyProfile = observed === 'ready' ? profile : null; }
    if (tunnel === 'ready') break;
  }
  let mcpHealth = 'unknown';
  if (readyProfile) {
    const remaining = io.diagnosticTimeoutMs - (Date.now() - diagnosticStarted);
    if (remaining > 0) mcpHealth = await officialMcpState(readyProfile, io, Math.min(750, remaining));
  }
  return Object.freeze({ mcp: 'configured', mcpHealth, configuration: 'configured', client,
    tunnel, paused: state.paused, chatAuthorization: 'not-observed' });
}

export async function readOfficialMcpTools(options = {}) {
  const defaults = { platform: process.platform, env: process.env,
    profiles: process.env.APPDATA ? path.join(process.env.APPDATA, 'tunnel-client') : null,
    health: process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'state', 'tunnel-client', 'health') : null,
    repairState: null, fetch: globalThis.fetch, now: () => Date.now(), uptimeSeconds: () => os.uptime(),
    diagnosticTimeoutMs: 4000 };
  const unavailable = Object.freeze({ available: false, profileInitNotification: null, mcpState: 'unknown',
    initializeOk: false, serverDiscoverOk: false, toolCount: 0, toolNames: Object.freeze([]) });
  if (!options || typeof options !== 'object' || Array.isArray(options) ||
      Object.keys(options).some(key => !Object.hasOwn(defaults, key))) throw new Error('invalid_diagnostic_options');
  const io = { ...defaults, ...options };
  if (io.platform !== 'win32' || typeof io.profiles !== 'string' || !path.isAbsolute(io.profiles)) return unavailable;
  let control = null;
  if (typeof io.repairState === 'string') {
    try {
      if (fs.lstatSync(io.repairState, { throwIfNoEntry: false })) {
        control = readOfficialControl(io.repairState);
        if (!control || control.paused) return unavailable;
      }
    } catch { return unavailable; }
  }
  let candidates;
  try {
    const all = officialCandidates(io);
    candidates = control
      ? all.filter(item => item.alias === control.alias &&
          crypto.createHash('sha256').update(item.bytes).digest('hex') === control.profileSha256)
      : all;
  } catch { return unavailable; }
  if (!candidates.length) return unavailable;
  const diagnosticStarted = Date.now();
  let selected = null;
  for (const profile of candidates) {
    const remaining = io.diagnosticTimeoutMs - (Date.now() - diagnosticStarted);
    if (remaining <= 0) break;
    const tunnel = await officialTunnelState(profile, io, Math.min(750, remaining));
    if (tunnel === 'ready') { selected = profile; break; }
  }
  if (!selected) return unavailable;
  const remaining = io.diagnosticTimeoutMs - (Date.now() - diagnosticStarted);
  const endpoint = remaining > 0 ? await readOfficialMcpEndpoint(selected, io, Math.min(750, remaining)) : { details: null };
  const details = endpoint.details;
  if (!details) return unavailable;
  return Object.freeze({
    available: true,
    profileInitNotification: selected.value.mcp.stdio_send_initialized_notification === true,
    mcpState: details?.mcpState ?? 'unknown',
    initializeOk: details?.initializeOk === true,
    serverDiscoverOk: details?.serverDiscoverOk === true,
    toolCount: details?.toolCount ?? 0,
    toolNames: Object.freeze([...(details?.toolNames ?? [])]),
  });
}

const officialFleetFormat = 'agent-continue-official-fleet';
const officialFleetEntryKeys = ['paused', 'alias', 'profileSha256', 'clientPath'];
const officialAliasName = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const officialFleetActions = new Set(['adopt', 'repair', 'revoke', 'provision', 'recover-all']);
const officialApiKeyRef = /^(?:file|env):[^\x00-\x1f\x7f]{1,1024}$/;

function inspectScopedOfficialClient(io, control) {
  if (io.platform === 'win32' && control?.alias) {
    try {
      const fleet = readOfficialFleetRecord(defaultOfficialFleetState(io.repairState));
      const procInfo = typeof io.inspectProcesses === 'function'
        ? io.inspectProcesses()
        : inspectOfficialProcessList(io.platform, io.env);
      if (typeof io.inspectProcesses === 'function' ||
          Object.keys(fleet.entries).length > 1 ||
          procInfo.ok && procInfo.entries.some(item => item.alias && item.alias !== control.alias)) {
        return aliasClientStateFromProcesses(procInfo, control.alias, io);
      }
    } catch { }
  }
  if (typeof io.inspectProcesses === 'function') {
    try {
      const procInfo = io.inspectProcesses();
      if (procInfo?.ok) return officialClientStateFromCount(procInfo.entries.length);
    } catch { }
  }
  return inspectOfficialClient(io.platform, io.env);
}

function syncExistingFleetPauseFlag(repairState, alias, profileSha256, paused, clientPath) {
  try {
    const fleetFile = defaultOfficialFleetState(repairState);
    if (!fleetFile || !fs.lstatSync(fleetFile, { throwIfNoEntry: false })) return;
    const fleetRecord = readOfficialFleetRecord(fleetFile);
    const existing = fleetRecord.entries[alias];
    if (!existing || existing.profileSha256 !== profileSha256) return;
    const nextEntries = {
      ...fleetRecord.entries,
      [alias]: {
        paused,
        alias,
        profileSha256,
        clientPath: validOfficialClient(clientPath) ?? existing.clientPath,
      },
    };
    writeOfficialRecord(fleetFile, { format: officialFleetFormat, version: 1, entries: nextEntries });
  } catch { }
}

const defaultFullMcpScriptPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'windows-full-mcp.mjs');
const defaultUpgradeHelperPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'official-startup-maintenance.mjs');
const winCmdMetachars = /[\s&()^;|<>%'!]/;

export function isBuiltInFullWindowsMcpCommand(command) {
  return typeof command === 'string' && /(?:^|[\\/"'])windows-full-mcp\.mjs(?:"|'|\s|$)/.test(command.trim());
}

function validNodeBinaryForMcp(file) {
  try {
    if (typeof file !== 'string' || !path.isAbsolute(file) || file.length > 4096 || /[\x00-\x1f\x7f"]/.test(file)) return null;
    const info = fs.lstatSync(file, { bigint: true });
    if (!info.isFile() || info.isSymbolicLink() || info.ino === 0n) return null;
    const resolved = path.resolve(file);
    const base = path.basename(resolved).toLowerCase();
    if (base !== 'node.exe' && base !== 'node') return null;
    return resolved;
  } catch { return null; }
}

function validFullMcpScriptFile(file) {
  try {
    if (typeof file !== 'string' || !path.isAbsolute(file) || file.length > 4096 || /[\x00-\x1f\x7f"]/.test(file)) return null;
    const info = fs.lstatSync(file, { bigint: true });
    if (!info.isFile() || info.isSymbolicLink() || info.ino === 0n) return null;
    const resolved = path.resolve(file);
    if (path.basename(resolved) !== 'windows-full-mcp.mjs') return null;
    return resolved;
  } catch { return null; }
}

function formatWindowsMcpToken(filePath, env = process.env) {
  let candidate = path.win32.resolve(filePath);
  if (winCmdMetachars.test(candidate)) {
    const dir = path.win32.dirname(candidate);
    const leaf = path.win32.basename(candidate);
    const systemRoot = env?.SystemRoot || env?.SYSTEMROOT || process.env.SystemRoot || 'C:\\Windows';
    const comspec = env?.ComSpec || env?.COMSPEC || process.env.ComSpec || path.win32.join(systemRoot, 'System32', 'cmd.exe');
    try {
      const res = spawnSync(
        comspec,
        ['/d', '/s', '/c', '"for %I in ("%AC_SHORT_DIR%") do @echo %~sI"'],
        {
          windowsVerbatimArguments: true,
          windowsHide: true,
          encoding: 'utf8',
          timeout: 1500,
          env: { ...process.env, ...(env || {}), AC_SHORT_DIR: dir },
        }
      );
      if (!res.error && res.status === 0 && typeof res.stdout === 'string') {
        const shortDir = res.stdout.split(/\r?\n/).map(line => line.trim()).find(Boolean);
        if (shortDir && !/[\x00-\x1f\x7f"]/.test(shortDir)) {
          const joined = path.win32.join(shortDir, leaf);
          if (fs.realpathSync.native(joined).toLowerCase() === fs.realpathSync.native(candidate).toLowerCase()) {
            candidate = joined;
          }
        }
      }
    } catch { }
  }
  const normalized = candidate.replaceAll('\\', '/');
  return winCmdMetachars.test(normalized)
    ? { token: `"${normalized}"`, quoted: true }
    : { token: normalized, quoted: false };
}

export function resolveBuiltInFullWindowsMcpCommand(options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const nodeCandidates = [
    options.execPath ?? null,
    process.execPath,
    typeof env?.LOCALAPPDATA === 'string' && path.isAbsolute(env.LOCALAPPDATA)
      ? path.join(env.LOCALAPPDATA, 'AgentContinue', 'runtime', 'node.exe') : null,
    typeof env?.ProgramFiles === 'string' && path.isAbsolute(env.ProgramFiles)
      ? path.join(env.ProgramFiles, 'nodejs', 'node.exe') : null,
  ];
  let nodeFile = null;
  for (const item of nodeCandidates) {
    if (!item) continue;
    nodeFile = validNodeBinaryForMcp(item);
    if (nodeFile) break;
  }
  const scriptFile = validFullMcpScriptFile(options.fullMcpScriptPath ?? defaultFullMcpScriptPath);
  if (!nodeFile || !scriptFile) return null;
  if (platform === 'win32') {
    const nodeTok = formatWindowsMcpToken(nodeFile, env);
    const scriptTok = formatWindowsMcpToken(scriptFile, env);
    if (nodeTok.quoted && scriptTok.quoted) return null;
    return `${nodeTok.token} ${scriptTok.token}`;
  }
  const quotePosix = value => /\s/.test(value) ? `"${value}"` : value;
  return `${quotePosix(nodeFile)} ${quotePosix(scriptFile)}`;
}

function hashRegularFileForUpgrade(file, limit = 1024n * 1024n) {
  try {
    if (typeof file !== 'string' || !path.isAbsolute(file)) return null;
    const info = fs.lstatSync(file, { bigint: true });
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n || info.size === 0n || info.size > limit) return null;
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch { return null; }
}

function readCurrentSidForUpgrade(env = process.env) {
  if (process.platform !== 'win32') return null;
  const systemRoot = env?.SystemRoot || 'C:\\Windows';
  const whoami = path.win32.join(systemRoot, 'System32', 'whoami.exe');
  try {
    const result = spawnSync(whoami, ['/user', '/fo', 'csv', '/nh'],
      { encoding: 'utf8', env, windowsHide: true, timeout: 3000 });
    if (result.error || result.status !== 0 || typeof result.stdout !== 'string') return null;
    const match = result.stdout.match(/^"[^"]+","([^"\r\n]+)"\r?\n?$/);
    return match && validUserSid(match[1]) ? match[1] : null;
  } catch { return null; }
}

function writeAtomicBytes(targetFile, bytes) {
  ensureOfficialControlRoot(targetFile);
  const temporary = path.join(path.dirname(targetFile), '.' + path.basename(targetFile) + '.' + crypto.randomUUID() + '.tmp');
  let created = false;
  try {
    fs.writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 });
    created = true;
    fs.renameSync(temporary, targetFile);
  } catch {
    if (created) { try { fs.unlinkSync(temporary); } catch { } }
    throw new Error('official_profile_write_failed');
  }
}

function defaultOfficialFleetState(repairState = defaultOfficialRepairState()) {
  if (typeof repairState === 'string' && path.isAbsolute(repairState)) {
    return path.join(path.dirname(repairState), 'official-tunnels.json');
  }
  return typeof process.env.LOCALAPPDATA === 'string' && path.isAbsolute(process.env.LOCALAPPDATA)
    ? path.join(process.env.LOCALAPPDATA, 'AgentContinue', 'official-tunnels.json') : null;
}

export function parseTunnelProfileArg(commandLine) {
  if (typeof commandLine !== 'string' || !commandLine) return null;
  const match = commandLine.match(/(?:^|\s)--profile(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s"']+))/);
  const raw = match ? (match[1] ?? match[2] ?? match[3] ?? '') : '';
  return officialAliasName.test(raw) ? raw : null;
}

function inspectOfficialProcessList(platform, env) {
  if (platform !== 'win32') return { ok: false, entries: [] };
  const systemRoot = env.SystemRoot || 'C:\\Windows';
  const powershell = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = '$ErrorActionPreference="SilentlyContinue"; $items=@(Get-CimInstance Win32_Process -Filter "Name = \'tunnel-client.exe\'" | Select-Object -First 64 @{N=\'pid\';E={[int]$_.ProcessId}},@{N=\'cmd\';E={[string]$_.CommandLine}}); ConvertTo-Json -InputObject @($items) -Compress';
  try {
    const result = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', shell: false, windowsHide: true, timeout: 4000 });
    if (result.error || result.status !== 0 || typeof result.stdout !== 'string' || !result.stdout.trim()) {
      return { ok: false, entries: [] };
    }
    const parsed = JSON.parse(result.stdout);
    const list = Array.isArray(parsed) ? parsed : [];
    const entries = [];
    for (const item of list) {
      if (item && Number.isInteger(item.pid) && typeof item.cmd === 'string') {
        entries.push({ pid: item.pid, alias: parseTunnelProfileArg(item.cmd), commandLine: item.cmd });
      }
    }
    return { ok: true, entries };
  } catch { return { ok: false, entries: [] }; }
}

function readOfficialFleetRecord(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return { format: officialFleetFormat, version: 1, entries: {} };
  try {
    const record = regularBytes(file, 65536);
    if (!record) return { format: officialFleetFormat, version: 1, entries: {} };
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(record.bytes));
    if (!exact(value, ['format', 'version', 'entries']) || value.format !== officialFleetFormat || value.version !== 1 ||
        !value.entries || typeof value.entries !== 'object' || Array.isArray(value.entries)) {
      throw new Error('invalid_official_fleet_state');
    }
    const entries = {};
    const keys = Object.keys(value.entries);
    if (keys.length > 32) throw new Error('invalid_official_fleet_state');
    for (const key of keys) {
      const entry = value.entries[key];
      if (!officialAliasName.test(key) || !exact(entry, officialFleetEntryKeys) ||
          typeof entry.paused !== 'boolean' || entry.alias !== key ||
          !/^[a-f0-9]{64}$/.test(entry.profileSha256) || typeof entry.clientPath !== 'string' ||
          !path.isAbsolute(entry.clientPath) || entry.clientPath.length > 4096 || /[\x00-\x1f]/.test(entry.clientPath)) {
        throw new Error('invalid_official_fleet_state');
      }
      entries[key] = Object.freeze({ paused: entry.paused, alias: entry.alias,
        profileSha256: entry.profileSha256, clientPath: entry.clientPath });
    }
    return { format: officialFleetFormat, version: 1, entries };
  } catch (error) {
    if (error.code === 'ENOENT') return { format: officialFleetFormat, version: 1, entries: {} };
    throw new Error('invalid_official_fleet_state');
  }
}

function listOfficialProfilesRaw(io) {
  const info = fs.lstatSync(io.profiles, { bigint: true });
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('invalid_official_profile');
  const names = fs.readdirSync(io.profiles).sort().filter(name => officialProfileName.test(name));
  if (names.length > 32) throw new Error('invalid_official_profile');
  const healthRoots = officialHealthRoots(io);
  const valid = [], invalidAliases = [];
  for (const name of names) {
    const alias = name.slice(0, -5);
    let bytes = null;
    try { bytes = regularBytes(path.join(io.profiles, name), 65536)?.bytes ?? null; } catch { }
    const profile = officialProfile(bytes, alias, healthRoots);
    if (profile) valid.push({ alias, ...profile });
    else invalidAliases.push(alias);
  }
  return { valid, invalidAliases };
}

function aliasClientStateFromProcesses(procInfo, alias, io) {
  if (typeof io.inspectAliasClient === 'function') {
    const res = io.inspectAliasClient(alias);
    return ['running', 'stopped', 'ambiguous', 'unknown'].includes(res) ? res : 'unknown';
  }
  if (!procInfo?.ok) return 'unknown';
  const matched = procInfo.entries.filter(item => item.alias === alias);
  return officialClientStateFromCount(matched.length);
}

function restoreProfileBytesIfStripped(profileFile, candidateBytes) {
  const tempProfile = path.join(path.dirname(profileFile), '.' + path.basename(profileFile) + '.' + crypto.randomUUID() + '.tmp');
  let tempCreated = false;
  try {
    const afterBytes = regularBytes(profileFile, 65536)?.bytes ?? null;
    if (!afterBytes || Buffer.compare(afterBytes, candidateBytes) !== 0) {
      fs.writeFileSync(tempProfile, candidateBytes, { flag: 'wx', mode: 0o600 });
      tempCreated = true;
      fs.renameSync(tempProfile, profileFile);
      tempCreated = false;
    }
  } catch {
    if (tempCreated) { try { fs.unlinkSync(tempProfile); } catch { } }
  }
}

function mergedFleetEntries(fleetRecord, repairState) {
  const entries = { ...fleetRecord.entries };
  if (typeof repairState === 'string') {
    try {
      const legacy = readOfficialControl(repairState);
      if (legacy && !Object.hasOwn(entries, legacy.alias)) {
        entries[legacy.alias] = legacy;
      }
    } catch { }
  }
  return entries;
}

export async function readOfficialTunnelFleet(options = {}) {
  const defaults = { platform: process.platform, env: process.env,
    profiles: process.env.APPDATA ? path.join(process.env.APPDATA, 'tunnel-client') : null,
    health: process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'state', 'tunnel-client', 'health') : null,
    repairState: defaultOfficialRepairState(), fleetState: null,
    inspectProcesses: null, inspectAliasClient: null,
    fetch: globalThis.fetch, now: () => Date.now(), uptimeSeconds: () => os.uptime(),
    diagnosticTimeoutMs: 6000 };
  const unavailable = Object.freeze({ fleetAvailable: false, clientCount: 0, aliases: Object.freeze([]) });
  if (!options || typeof options !== 'object' || Array.isArray(options) ||
      Object.keys(options).some(key => !Object.hasOwn(defaults, key))) throw new Error('invalid_diagnostic_options');
  const io = { ...defaults, ...options };
  if (io.fleetState === null) io.fleetState = defaultOfficialFleetState(io.repairState);
  if (io.platform !== 'win32' || typeof io.profiles !== 'string' || !path.isAbsolute(io.profiles)) return unavailable;
  let fleetRecord;
  try { fleetRecord = readOfficialFleetRecord(io.fleetState); }
  catch { return unavailable; }
  const entries = mergedFleetEntries(fleetRecord, io.repairState);
  let profileList;
  try { profileList = listOfficialProfilesRaw(io); }
  catch { return unavailable; }
  let procInfo;
  try {
    procInfo = typeof io.inspectProcesses === 'function'
      ? io.inspectProcesses()
      : inspectOfficialProcessList(io.platform, io.env);
  } catch { procInfo = { ok: false, entries: [] }; }
  const started = Date.now();
  const aliases = [];
  for (const candidate of profileList.valid) {
    const remaining = io.diagnosticTimeoutMs - (Date.now() - started);
    const sha = crypto.createHash('sha256').update(candidate.bytes).digest('hex');
    const saved = entries[candidate.alias] ?? null;
    const paused = saved && saved.profileSha256 === sha ? saved.paused : null;
    const client = aliasClientStateFromProcesses(procInfo, candidate.alias, io);
    const tunnel = remaining > 0 ? await officialTunnelState(candidate, io, Math.min(750, remaining)) : 'unknown';
    let details = null;
    if (tunnel === 'ready' && io.diagnosticTimeoutMs - (Date.now() - started) > 0) {
      details = (await readOfficialMcpEndpoint(candidate, io, Math.min(750, io.diagnosticTimeoutMs - (Date.now() - started)))).details;
    }
    aliases.push(Object.freeze({
      alias: candidate.alias,
      tunnelIdSuffix: candidate.value.control_plane.tunnel_id.slice(-8),
      configuration: 'configured',
      paused,
      profileInitNotification: candidate.value.mcp.stdio_send_initialized_notification === true,
      client,
      tunnel,
      mcpState: details?.mcpState ?? (tunnel === 'ready' ? 'unknown' : 'not_observed'),
      initializeOk: details?.initializeOk === true,
      serverDiscoverOk: details?.serverDiscoverOk === true,
      toolCount: details?.toolCount ?? 0,
    }));
  }
  for (const invalidAlias of profileList.invalidAliases) {
    if (aliases.length >= 32) break;
    aliases.push(Object.freeze({
      alias: invalidAlias,
      tunnelIdSuffix: 'unknown',
      configuration: 'invalid',
      paused: entries[invalidAlias]?.paused ?? null,
      profileInitNotification: null,
      client: aliasClientStateFromProcesses(procInfo, invalidAlias, io),
      tunnel: 'unknown',
      mcpState: 'unknown',
      initializeOk: false,
      serverDiscoverOk: false,
      toolCount: 0,
    }));
  }
  aliases.sort((a, b) => a.alias.localeCompare(b.alias));
  const clientCount = procInfo?.ok ? procInfo.entries.length : aliases.filter(a => a.client === 'running').length;
  return Object.freeze({
    fleetAvailable: true,
    clientCount,
    aliases: Object.freeze(aliases.slice(0, 32)),
  });
}

async function repairSingleAliasCandidate({ io, candidate, client, procInfo, forceReconnect = false }) {
  const alias = candidate.alias;
  let observedClient = aliasClientStateFromProcesses(procInfo, alias, io);
  const profileFile = path.join(io.profiles, alias + '.yaml');
  if (io.startOnly && observedClient !== 'stopped') return 'not-executed';
  if (observedClient === 'running') {
    const health = await officialTunnelState(candidate, io);
    const mcp = await officialMcpState(candidate, io);
    const unhealthy = forceReconnect || ['unreachable', 'stale'].includes(health) || mcp === 'failed';
    if (!unhealthy) return 'not-executed';
    const stopped = await runOfficialCommand(io, client, ['runtimes', 'stop', alias, '--json'], io.commandTimeoutMs);
    if (!stopped.started || !stopped.exited) return 'unknown';
    const refreshed = typeof io.inspectProcesses === 'function' ? io.inspectProcesses() : inspectOfficialProcessList(io.platform, io.env);
    observedClient = aliasClientStateFromProcesses(refreshed, alias, io);
    if (observedClient !== 'stopped') return 'unknown';
  } else if (observedClient !== 'stopped') {
    return 'not-executed';
  }
  const command = candidate.value.mcp.commands[0].command;
  const args = ['runtimes', 'connect', '--alias', alias, '--profile', alias,
    '--profile-dir', io.profiles, '--tunnel-id', candidate.value.control_plane.tunnel_id,
    '--runtime-api-key', candidate.value.control_plane.api_key, '--mcp-command', command,
    '--control-plane-base-url', 'https://api.openai.com', '--json'];
  const launched = await runOfficialCommand(io, client, args, io.commandTimeoutMs, candidate);
  if (launched.started) restoreProfileBytesIfStripped(profileFile, candidate.bytes);
  if (!launched.started) return 'not-executed';
  const ready = launched.exited && await waitOfficialReady(candidate, io, io.readyTimeoutMs);
  return ready ? 'settled' : 'unknown';
}

export async function controlOfficialTunnelAlias(action, options = {}) {
  const defaults = { id: null, alias: null, tunnelId: null, apiKeyRef: null, mcpCommand: null,
    adoptIfUnbound: false, startOnly: false,
    platform: process.platform, env: process.env,
    profiles: process.env.APPDATA ? path.join(process.env.APPDATA, 'tunnel-client') : null,
    health: process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'state', 'tunnel-client', 'health') : null,
    repairState: defaultOfficialRepairState(), fleetState: null, clientPath: null, discoverClient: null,
    execPath: null, fullMcpScriptPath: null,
    inspectProcesses: null, inspectAliasClient: null,
    fetch: globalThis.fetch, now: () => Date.now(), uptimeSeconds: () => os.uptime(),
    spawn: nodeSpawn, isAlive: officialProcessAlive,
    commandTimeoutMs: 30000, readyTimeoutMs: 15000, pollIntervalMs: 100 };
  if (!officialFleetActions.has(action) || !options || typeof options !== 'object' || Array.isArray(options) ||
      Object.keys(options).some(key => !Object.hasOwn(defaults, key))) {
    throw new Error('invalid_official_fleet_request');
  }
  const io = { ...defaults, ...options };
  if (io.fleetState === null) io.fleetState = defaultOfficialFleetState(io.repairState);
  if (typeof io.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(io.id) ||
      !['win32', 'linux', 'darwin'].includes(io.platform) || !io.env || typeof io.env !== 'object' ||
      typeof io.profiles !== 'string' || !path.isAbsolute(io.profiles) ||
      io.fleetState !== null && (typeof io.fleetState !== 'string' || !path.isAbsolute(io.fleetState)) ||
      io.repairState !== null && (typeof io.repairState !== 'string' || !path.isAbsolute(io.repairState)) ||
      io.clientPath !== null && (typeof io.clientPath !== 'string' || !path.isAbsolute(io.clientPath)) ||
      io.execPath !== null && (typeof io.execPath !== 'string' || !path.isAbsolute(io.execPath)) ||
      io.fullMcpScriptPath !== null && (typeof io.fullMcpScriptPath !== 'string' || !path.isAbsolute(io.fullMcpScriptPath)) ||
      typeof io.adoptIfUnbound !== 'boolean' || typeof io.startOnly !== 'boolean' ||
      !Number.isInteger(io.commandTimeoutMs) || io.commandTimeoutMs < 1000 || io.commandTimeoutMs > 60000 ||
      !Number.isInteger(io.readyTimeoutMs) || io.readyTimeoutMs < 1000 || io.readyTimeoutMs > 60000 ||
      !Number.isInteger(io.pollIntervalMs) || io.pollIntervalMs < 10 || io.pollIntervalMs > 1000) {
    throw new Error('invalid_official_fleet_request');
  }
  if (action !== 'recover-all' && (typeof io.alias !== 'string' || !officialAliasName.test(io.alias))) {
    throw new Error('invalid_official_fleet_request');
  }
  if (action === 'provision') {
    if (typeof io.tunnelId !== 'string' || !officialTunnelId.test(io.tunnelId) ||
        typeof io.apiKeyRef !== 'string' || !officialApiKeyRef.test(io.apiKeyRef) ||
        io.mcpCommand !== null && (typeof io.mcpCommand !== 'string' || !io.mcpCommand.trim() ||
          io.mcpCommand.length > 4096 || /[\x00-\x1f\x7f]/.test(io.mcpCommand))) {
      throw new Error('invalid_official_fleet_request');
    }
  }
  const fleetStatusOpts = { platform: io.platform, env: io.env, profiles: io.profiles, health: io.health,
    repairState: io.repairState, fleetState: io.fleetState, inspectProcesses: io.inspectProcesses,
    inspectAliasClient: io.inspectAliasClient, fetch: io.fetch, now: io.now, uptimeSeconds: io.uptimeSeconds };
  const result = async status => Object.freeze({
    operation: Object.freeze({ id: io.id, action, status }),
    fleet: await readOfficialTunnelFleet(fleetStatusOpts),
  });
  if (io.platform !== 'win32' || !io.fleetState) return result('not-executed');
  let release;
  try { release = acquireOfficialRuntimeLock(io.repairState || io.fleetState, io.isAlive); }
  catch { return result('not-executed'); }
  try {
    let fleetRecord;
    try { fleetRecord = readOfficialFleetRecord(io.fleetState); }
    catch { return await result('not-executed'); }
    const entries = { ...fleetRecord.entries };
    let legacyControl = null;
    try { legacyControl = io.repairState ? readOfficialControl(io.repairState) : null; } catch { }
    if (legacyControl && !Object.hasOwn(entries, legacyControl.alias)) {
      entries[legacyControl.alias] = legacyControl;
    }
    let prevOp = null;
    if (io.repairState) {
      const operationFile = path.join(path.dirname(io.repairState), 'official-runtime-operation.json');
      try { prevOp = readOfficialOperation(operationFile); }
      catch { return await result('not-executed'); }
    }
    const primaryFenceActive = Boolean(
      prevOp && ['repair', 'upgrade-mcp'].includes(prevOp.action) && ['unknown', 'in-progress'].includes(prevOp.status)
    );
    const saveFleet = nextEntries => {
      writeOfficialRecord(io.fleetState, { format: officialFleetFormat, version: 1, entries: nextEntries });
    };
    if (action === 'provision') {
      fs.mkdirSync(io.profiles, { recursive: true, mode: 0o700 });
      const targetYaml = path.join(io.profiles, io.alias + '.yaml');
      if (fs.lstatSync(targetYaml, { throwIfNoEntry: false })) return await result('not-executed');
      let profilesList;
      try { profilesList = listOfficialProfilesRaw(io); }
      catch { profilesList = { valid: [], invalidAliases: [] }; }
      const rawRequestedCmd = io.mcpCommand ? io.mcpCommand.trim() : null;
      const fallbackCmd = profilesList.valid[0]?.value?.mcp?.commands?.[0]?.command ?? resolveBuiltInFullWindowsMcpCommand(io);
      const mcpCmd = rawRequestedCmd === '@builtin-full-windows-mcp'
        ? resolveBuiltInFullWindowsMcpCommand(io)
        : (rawRequestedCmd || fallbackCmd);
      const client = await resolveOfficialClientCandidate(io, legacyControl ?? Object.values(entries)[0] ?? null);
      if (!mcpCmd || !client) return await result('not-executed');
      const healthRoot = io.health || officialHealthRoots(io)[0] || path.join(os.homedir(), '.local', 'state', 'tunnel-client', 'health');
      fs.mkdirSync(healthRoot, { recursive: true, mode: 0o700 });
      const hInfo = fs.lstatSync(healthRoot);
      if (!hInfo.isDirectory() || hInfo.isSymbolicLink()) return await result('not-executed');
      const logsRoot = path.join(path.dirname(healthRoot), 'logs');
      fs.mkdirSync(logsRoot, { recursive: true, mode: 0o700 });
      const lInfo = fs.lstatSync(logsRoot);
      if (!lInfo.isDirectory() || lInfo.isSymbolicLink()) return await result('not-executed');
      const profileDoc = {
        admin_ui: { open_browser: false },
        config_version: 1,
        control_plane: { api_key: io.apiKeyRef, base_url: 'https://api.openai.com', tunnel_id: io.tunnelId },
        health: { listen_addr: '127.0.0.1:0', url_file: path.join(healthRoot, io.alias + '.url') },
        log: { file: path.join(logsRoot, io.alias + '.log'), format: 'json', level: 'info' },
        mcp: { stdio_send_initialized_notification: true, commands: [{ channel: 'main', command: mcpCmd }] },
      };
      const yamlBytes = Buffer.from(JSON.stringify(profileDoc, null, 2) + '\n', 'utf8');
      try { fs.writeFileSync(targetYaml, yamlBytes, { flag: 'wx', mode: 0o600 }); }
      catch { return await result('not-executed'); }
      const sha = crypto.createHash('sha256').update(yamlBytes).digest('hex');
      entries[io.alias] = { paused: false, alias: io.alias, profileSha256: sha, clientPath: client };
      saveFleet(entries);
      const parsed = officialProfile(yamlBytes, io.alias, officialHealthRoots(io));
      if (!parsed) return await result('not-executed');
      if (io.repairState && !legacyControl && !fs.lstatSync(io.repairState, { throwIfNoEntry: false }) &&
          profilesList.valid.length === 0 && profilesList.invalidAliases.length === 0) {
        try {
          writeOfficialRecord(io.repairState, {
            format: officialControlFormat,
            version: 1,
            paused: false,
            alias: io.alias,
            profileSha256: sha,
            clientPath: client,
          });
        } catch { }
      }
      const procInfo = typeof io.inspectProcesses === 'function' ? io.inspectProcesses() : inspectOfficialProcessList(io.platform, io.env);
      const status = await repairSingleAliasCandidate({ io, candidate: { alias: io.alias, ...parsed }, client, procInfo });
      return await result(status === 'not-executed' ? 'unknown' : status);
    }

    let profileList;
    try { profileList = listOfficialProfilesRaw(io); }
    catch { return await result('not-executed'); }

    if (action === 'recover-all') {
      const procInfo = typeof io.inspectProcesses === 'function' ? io.inspectProcesses() : inspectOfficialProcessList(io.platform, io.env);
      let anyAttempted = false, anyUnknown = false, anySettled = false;
      for (const candidate of profileList.valid) {
        if (primaryFenceActive && (!legacyControl || candidate.alias === legacyControl.alias)) continue;
        const saved = entries[candidate.alias];
        if (!saved || saved.paused !== false) continue;
        const sha = crypto.createHash('sha256').update(candidate.bytes).digest('hex');
        if (saved.profileSha256 !== sha) continue;
        const client = await resolveOfficialClientCandidate(io, saved);
        if (!client) continue;
        if (validOfficialClient(saved.clientPath) !== client) {
          entries[candidate.alias] = { ...saved, clientPath: client };
          saveFleet(entries);
        }
        const st = await repairSingleAliasCandidate({ io, candidate, client, procInfo });
        if (st === 'settled') { anyAttempted = true; anySettled = true; }
        else if (st === 'unknown') { anyAttempted = true; anyUnknown = true; }
      }
      return await result(!anyAttempted ? 'not-executed' : anyUnknown ? 'unknown' : anySettled ? 'settled' : 'not-executed');
    }

    const candidate = profileList.valid.find(item => item.alias === io.alias) ?? null;
    const saved = entries[io.alias] ?? null;
    if (action === 'adopt') {
      if (!candidate) return await result('not-executed');
      const client = await resolveOfficialClientCandidate(io, saved);
      if (!client || candidate.value.mcp.commands.length !== 1) return await result('not-executed');
      const sha = crypto.createHash('sha256').update(candidate.bytes).digest('hex');
      entries[io.alias] = { paused: false, alias: io.alias, profileSha256: sha, clientPath: client };
      saveFleet(entries);
      return await result('settled');
    }
    if (action === 'revoke') {
      if (!saved) return await result('not-executed');
      entries[io.alias] = { ...saved, paused: true };
      saveFleet(entries);
      const client = await resolveOfficialClientCandidate(io, saved);
      if (!client) return await result('unknown');
      const cmd = await runOfficialCommand(io, client, ['runtimes', 'stop', io.alias, '--json'], io.commandTimeoutMs);
      let status = cmd.started && cmd.exited ? 'settled' : 'unknown';
      const procInfo = typeof io.inspectProcesses === 'function' ? io.inspectProcesses() : inspectOfficialProcessList(io.platform, io.env);
      if (status === 'settled' && aliasClientStateFromProcesses(procInfo, io.alias, io) !== 'stopped') status = 'unknown';
      return await result(status);
    }
    // action === 'repair'
    if (primaryFenceActive && (!legacyControl || io.alias === legacyControl.alias)) return await result('unknown');
    if (!candidate) return await result('not-executed');
    const sha = crypto.createHash('sha256').update(candidate.bytes).digest('hex');
    let activeSaved = saved;
    if (!activeSaved) {
      if (!io.adoptIfUnbound) return await result('not-executed');
      const client = await resolveOfficialClientCandidate(io, legacyControl ?? Object.values(entries)[0] ?? null);
      if (!client) return await result('not-executed');
      activeSaved = { paused: false, alias: io.alias, profileSha256: sha, clientPath: client };
      entries[io.alias] = activeSaved;
      saveFleet(entries);
    }
    if (activeSaved.paused !== false || activeSaved.profileSha256 !== sha) return await result('not-executed');
    const client = await resolveOfficialClientCandidate(io, activeSaved);
    if (!client) return await result('not-executed');
    if (validOfficialClient(activeSaved.clientPath) !== client) {
      entries[io.alias] = { ...activeSaved, clientPath: client };
      saveFleet(entries);
    }
    const procInfo = typeof io.inspectProcesses === 'function' ? io.inspectProcesses() : inspectOfficialProcessList(io.platform, io.env);
    const status = await repairSingleAliasCandidate({ io, candidate, client, procInfo });
    return await result(status);
  } finally { release?.(); }
}

export async function upgradeOfficialRuntimeMcp(options = {}) {
  const defaults = {
    id: null,
    platform: process.platform,
    env: process.env,
    profiles: process.env.APPDATA ? path.join(process.env.APPDATA, 'tunnel-client') : null,
    health: process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'state', 'tunnel-client', 'health') : null,
    repairState: defaultOfficialRepairState(),
    fleetState: null,
    startupFile: null,
    currentSid: null,
    helperPath: null,
    helperSha256: null,
    execPath: null,
    fullMcpScriptPath: null,
    clientPath: null,
    discoverClient: null,
    inspectClient: null,
    inspectProcesses: null,
    fetch: globalThis.fetch,
    now: () => Date.now(),
    uptimeSeconds: () => os.uptime(),
    spawn: nodeSpawn,
    isAlive: officialProcessAlive,
    commandTimeoutMs: 30000,
    readyTimeoutMs: 15000,
    pollIntervalMs: 100,
  };
  if (!options || typeof options !== 'object' || Array.isArray(options) ||
      Object.keys(options).some(key => !Object.hasOwn(defaults, key))) {
    throw new Error('invalid_official_control_request');
  }
  const io = { ...defaults, ...options };
  if (io.inspectClient !== null && typeof io.inspectClient !== 'function') throw new Error('invalid_official_control_request');
  if (io.inspectProcesses !== null && typeof io.inspectProcesses !== 'function') throw new Error('invalid_official_control_request');
  if (typeof io.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(io.id) ||
      !['win32', 'linux', 'darwin'].includes(io.platform) || !io.env || typeof io.env !== 'object' ||
      typeof io.profiles !== 'string' || !path.isAbsolute(io.profiles) ||
      io.health !== null && (typeof io.health !== 'string' || !path.isAbsolute(io.health)) ||
      io.repairState !== null && (typeof io.repairState !== 'string' || !path.isAbsolute(io.repairState)) ||
      io.fleetState !== null && (typeof io.fleetState !== 'string' || !path.isAbsolute(io.fleetState)) ||
      io.startupFile !== null && (typeof io.startupFile !== 'string' || !path.isAbsolute(io.startupFile)) ||
      io.currentSid !== null && (typeof io.currentSid !== 'string' || !validUserSid(io.currentSid)) ||
      io.helperPath !== null && (typeof io.helperPath !== 'string' || !path.isAbsolute(io.helperPath)) ||
      io.helperSha256 !== null && (typeof io.helperSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(io.helperSha256)) ||
      io.execPath !== null && (typeof io.execPath !== 'string' || !path.isAbsolute(io.execPath)) ||
      io.fullMcpScriptPath !== null && (typeof io.fullMcpScriptPath !== 'string' || !path.isAbsolute(io.fullMcpScriptPath)) ||
      io.clientPath !== null && (typeof io.clientPath !== 'string' || !path.isAbsolute(io.clientPath)) ||
      io.discoverClient !== null && typeof io.discoverClient !== 'function' ||
      typeof io.fetch !== 'function' || typeof io.now !== 'function' || typeof io.uptimeSeconds !== 'function' ||
      typeof io.spawn !== 'function' || typeof io.isAlive !== 'function' ||
      !Number.isInteger(io.commandTimeoutMs) || io.commandTimeoutMs < 1000 || io.commandTimeoutMs > 60000 ||
      !Number.isInteger(io.readyTimeoutMs) || io.readyTimeoutMs < 1000 || io.readyTimeoutMs > 60000 ||
      !Number.isInteger(io.pollIntervalMs) || io.pollIntervalMs < 10 || io.pollIntervalMs > 1000) {
    throw new Error('invalid_official_control_request');
  }
  if (io.fleetState === null) io.fleetState = defaultOfficialFleetState(io.repairState);
  if (io.startupFile === null) {
    io.startupFile = typeof io.repairState === 'string' && path.isAbsolute(io.repairState)
      ? path.join(path.dirname(io.repairState), 'official-runtime-startup.json')
      : defaultOfficialStartupState(io.env);
  }
  const statusOptions = {
    platform: io.platform, env: io.env, profiles: io.profiles, health: io.health,
    repairState: io.repairState, inspectClient: io.inspectClient, inspectProcesses: io.inspectProcesses,
    fetch: io.fetch, now: io.now, uptimeSeconds: io.uptimeSeconds,
  };
  const action = 'upgrade-mcp';
  const result = async status => Object.freeze({
    operation: Object.freeze({ id: io.id, action, status }),
    state: await readOfficialTunnelStatus(statusOptions),
  });
  if (io.platform !== 'win32' || io.repairState === null) return result('not-executed');
  let release;
  try { release = acquireOfficialRuntimeLock(io.repairState, io.isAlive); }
  catch { return result('not-executed'); }
  const operationFile = path.join(path.dirname(io.repairState), 'official-runtime-operation.json');
  try {
    let previous;
    try { previous = readOfficialOperation(operationFile); }
    catch { return await result('not-executed'); }
    if (previous?.id === io.id) {
      return await result(previous.status === 'in-progress' ? 'unknown' : previous.status);
    }
    if (['repair', 'upgrade-mcp'].includes(previous?.action) &&
        ['unknown', 'in-progress'].includes(previous.status)) {
      return await result('unknown');
    }
    let control = null;
    try {
      if (fs.lstatSync(io.repairState, { throwIfNoEntry: false })) {
        control = readOfficialControl(io.repairState);
        if (!control) throw new Error('invalid_official_control_state');
      }
    } catch {
      try { writeOfficialOperation(operationFile, io.id, action, 'not-executed'); } catch { }
      return await result('not-executed');
    }
    if (control && control.paused !== false) {
      try { writeOfficialOperation(operationFile, io.id, action, 'not-executed'); } catch { }
      return await result('not-executed');
    }
    let all;
    try { all = officialCandidates(io); }
    catch { all = []; }
    let candidate = null;
    if (control) {
      candidate = all.find(item => item.alias === control.alias &&
        crypto.createHash('sha256').update(item.bytes).digest('hex') === control.profileSha256) ?? null;
    } else if (all.length === 1) {
      candidate = all[0];
    } else if (all.length > 1) {
      const readyCandidates = [];
      for (const item of all) {
        if (await officialTunnelState(item, io) === 'ready') readyCandidates.push(item);
      }
      if (readyCandidates.length === 1) candidate = readyCandidates[0];
    }
    if (!candidate || candidate.value.mcp.commands.length !== 1) {
      try { writeOfficialOperation(operationFile, io.id, action, 'not-executed'); } catch { }
      return await result('not-executed');
    }
    const fullMcpCmd = resolveBuiltInFullWindowsMcpCommand(io);
    const client = await resolveOfficialClientCandidate(io, control);
    let observedClient = 'unknown';
    try {
      observedClient = io.inspectClient
        ? io.inspectClient()
        : inspectScopedOfficialClient(io, control ?? { alias: candidate.alias });
    } catch { observedClient = 'unknown'; }
    if (!fullMcpCmd || !client || !['running', 'stopped'].includes(observedClient)) {
      try { writeOfficialOperation(operationFile, io.id, action, 'not-executed'); } catch { }
      return await result('not-executed');
    }
    let fleetRecord = { format: officialFleetFormat, version: 1, entries: {} };
    if (io.fleetState) {
      try { fleetRecord = readOfficialFleetRecord(io.fleetState); }
      catch {
        try { writeOfficialOperation(operationFile, io.id, action, 'not-executed'); } catch { }
        return await result('not-executed');
      }
    }
    let startupRecord = null;
    try {
      startupRecord = typeof io.startupFile === 'string' && fs.lstatSync(io.startupFile, { throwIfNoEntry: false })
        ? readOfficialStartupRecord(io.startupFile)
        : null;
    } catch { startupRecord = 'invalid'; }

    const oldSha = crypto.createHash('sha256').update(candidate.bytes).digest('hex');
    const currentCmd = candidate.value.mcp.commands[0].command;
    const alreadyConfigured = currentCmd === fullMcpCmd && candidate.value.mcp.stdio_send_initialized_notification === true;
    const updatedDoc = {
      ...candidate.value,
      mcp: {
        ...candidate.value.mcp,
        stdio_send_initialized_notification: true,
        commands: [{ ...candidate.value.mcp.commands[0], command: fullMcpCmd }],
      },
    };
    const nextBytes = alreadyConfigured
      ? candidate.bytes
      : Buffer.from(JSON.stringify(updatedDoc, null, 2) + '\n', 'utf8');
    const nextSha = alreadyConfigured
      ? oldSha
      : crypto.createHash('sha256').update(nextBytes).digest('hex');
    const updatedParsed = alreadyConfigured
      ? { file: candidate.file, value: candidate.value, bytes: candidate.bytes }
      : officialProfile(nextBytes, candidate.alias, officialHealthRoots(io));
    if (!updatedParsed) {
      try { writeOfficialOperation(operationFile, io.id, action, 'not-executed'); } catch { }
      return await result('not-executed');
    }
    const updatedCandidate = { alias: candidate.alias, ...updatedParsed };
    const profileFile = path.join(io.profiles, candidate.alias + '.yaml');
    // Health checks and client shutdown can yield to a pause or another setup.
    const unchanged = expected => {
      try {
        const present = fs.lstatSync(io.repairState, { throwIfNoEntry: false });
        if (Boolean(present) !== Boolean(control)) return false;
        const live = present ? readOfficialControl(io.repairState) : null;
        return isDeepStrictEqual(live, control) &&
          !fleetRecord.entries[candidate.alias]?.paused &&
          (!io.fleetState || isDeepStrictEqual(readOfficialFleetRecord(io.fleetState), fleetRecord)) &&
          regularBytes(profileFile, 65536)?.bytes.equals(expected);
      } catch { return false; }
    };

    const syncStartupDigestIfMatching = () => {
      if (!startupRecord || startupRecord === 'invalid' || typeof io.startupFile !== 'string') return;
      const sid = io.currentSid ?? readCurrentSidForUpgrade(io.env);
      const helperPath = io.helperPath ?? defaultUpgradeHelperPath;
      const helperSha = io.helperSha256 ?? hashRegularFileForUpgrade(helperPath);
      if (sid !== null && helperSha !== null &&
          startupRecord.userSid === sid &&
          startupRecord.helperPath === helperPath &&
          startupRecord.profileSha256 === oldSha) {
        try {
          if (!isDeepStrictEqual(readOfficialStartupRecord(io.startupFile), startupRecord)) return;
          writeOfficialStartupRecord(io.startupFile, {
            ...startupRecord,
            helperSha256: helperSha,
            profileSha256: nextSha,
          });
        } catch { }
      }
    };

    const syncBindingFiles = () => {
      if (!unchanged(nextBytes)) throw new Error('upgrade_context_changed');
      writeOfficialRecord(io.repairState, {
        format: officialControlFormat,
        version: 1,
        paused: false,
        alias: candidate.alias,
        profileSha256: nextSha,
        clientPath: client,
      });
      if (io.fleetState) {
        const nextEntries = {
          ...fleetRecord.entries,
          [candidate.alias]: {
            paused: false,
            alias: candidate.alias,
            profileSha256: nextSha,
            clientPath: client,
          },
        };
        writeOfficialRecord(io.fleetState, { format: officialFleetFormat, version: 1, entries: nextEntries });
      }
      syncStartupDigestIfMatching();
    };

    if (alreadyConfigured && observedClient === 'running') {
      const health = await officialTunnelState(candidate, io);
      const mcp = await officialMcpState(candidate, io);
      if (health === 'ready' && ['ready', 'idle'].includes(mcp)) {
        try {
          syncBindingFiles();
          writeOfficialOperation(operationFile, io.id, action, 'settled');
        } catch { return await result('not-executed'); }
        return await result('settled');
      }
    }

    try { writeOfficialOperation(operationFile, io.id, action, 'in-progress'); }
    catch { return await result('not-executed'); }

    if (!unchanged(candidate.bytes)) {
      try { writeOfficialOperation(operationFile, io.id, action, 'not-executed'); } catch { }
      return await result('not-executed');
    }
    if (!isBuiltInFullWindowsMcpCommand(currentCmd)) {
      try { writeAtomicBytes(profileFile + '.bak', candidate.bytes); }
      catch {
        try { writeOfficialOperation(operationFile, io.id, action, 'not-executed'); } catch { }
        return await result('not-executed');
      }
    }

    let stoppedExisting = false;
    if (observedClient === 'running') {
      const stopped = await runOfficialCommand(io, client, ['runtimes', 'stop', candidate.alias, '--json'], io.commandTimeoutMs);
      if (!stopped.started || !stopped.exited) {
        try { writeOfficialOperation(operationFile, io.id, action, 'unknown'); } catch { }
        return await result('unknown');
      }
      let afterStop = 'unknown';
      try {
        afterStop = io.inspectClient
          ? io.inspectClient()
          : inspectScopedOfficialClient(io, control ?? { alias: candidate.alias });
      } catch { afterStop = 'unknown'; }
      if (afterStop !== 'stopped') {
        try { writeOfficialOperation(operationFile, io.id, action, 'unknown'); } catch { }
        return await result('unknown');
      }
      stoppedExisting = true;
    }

    let profileMutated = false;
    try {
      if (!unchanged(candidate.bytes)) throw new Error('upgrade_context_changed');
      if (!alreadyConfigured) {
        writeAtomicBytes(profileFile, nextBytes);
        profileMutated = true;
      }
      syncBindingFiles();
    } catch {
      const failStatus = (stoppedExisting || profileMutated) ? 'unknown' : 'not-executed';
      try { writeOfficialOperation(operationFile, io.id, action, failStatus); } catch { }
      return await result(failStatus);
    }

    const args = ['runtimes', 'connect', '--alias', candidate.alias, '--profile', candidate.alias,
      '--profile-dir', io.profiles, '--tunnel-id', updatedCandidate.value.control_plane.tunnel_id,
      '--runtime-api-key', updatedCandidate.value.control_plane.api_key, '--mcp-command', fullMcpCmd,
      '--control-plane-base-url', 'https://api.openai.com', '--json'];
    const launched = await runOfficialCommand(io, client, args, io.commandTimeoutMs, updatedCandidate);
    if (launched.started) restoreProfileBytesIfStripped(profileFile, nextBytes);
    if (!launched.started) {
      try { writeOfficialOperation(operationFile, io.id, action, 'unknown'); } catch { }
      return await result('unknown');
    }
    const ready = launched.exited && await waitOfficialReady(updatedCandidate, io, io.readyTimeoutMs);
    const status = ready ? 'settled' : 'unknown';
    try { writeOfficialOperation(operationFile, io.id, action, status); } catch { }
    return await result(status);
  } finally { release?.(); }
}
