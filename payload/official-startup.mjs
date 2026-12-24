import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const OFFICIAL_STARTUP_TASK = 'AgentContinue Official Runtime';
export const OFFICIAL_STARTUP_ENTRY = 'AgentContinue Official Runtime.lnk';
const format = 'agent-continue-official-startup';
const keys = ['format', 'version', 'enabled', 'taskName', 'nodePath', 'helperPath', 'helperSha256', 'userSid', 'profileSha256'];
export const LEGACY_STARTUP_ENTRY_DESCRIPTION = 'Agent Continue official runtime sign-in recovery';
const operationFormat = 'agent-continue-official-startup-operation';
const operationKeys = ['format', 'version', 'bridge', 'id', 'action', 'status', 'writerPid'];
const bridges = ['device-control', 'device-wake'];
const maxStartupOperations = 2048;
const exact = (value, required) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  required.every(key => Object.hasOwn(value, key)) && Object.keys(value).length === required.length;
const fail = code => { throw new Error(code); };
const hash = value => /^[a-f0-9]{64}$/.test(value);
const u32 = value => /^(?:0|[1-9]\d{0,9})$/.test(value) && Number(value) <= 0xFFFFFFFF;
export function validUserSid(value) {
  if (typeof value !== 'string') return false;
  const parts = value.split('-');
  return parts.length === 8 && parts[0] === 'S' && parts[1] === '1' && (
    parts[2] === '5' && parts[3] === '21' ||
    parts[2] === '12' && parts[3] === '1'
  ) && parts.slice(4).every(u32);
}
const sid = validUserSid;
const localPath = value => typeof value === 'string' && value.isWellFormed() && path.win32.isAbsolute(value) &&
  !/[\x00-\x1f\x7f"]/.test(value) && path.win32.normalize(value) === value;
const validBindingId = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
const bindingDescription = id => 'AgentContinue sign-in recovery: ' + id;
const validRecord = value => (exact(value, keys) ||
  exact(value, [...keys, 'bindingId']) && validBindingId(value.bindingId)) &&
  value.format === format && value.version === 1 && typeof value.enabled === 'boolean' &&
  value.taskName === OFFICIAL_STARTUP_TASK && localPath(value.nodePath) &&
  path.win32.basename(value.nodePath).toLowerCase() === 'node.exe' && localPath(value.helperPath) &&
  path.win32.basename(value.helperPath) === 'official-startup-maintenance.mjs' &&
  hash(value.helperSha256) && sid(value.userSid) && hash(value.profileSha256);

export function defaultOfficialStartupState(env = process.env) {
  return typeof env.LOCALAPPDATA === 'string' && path.isAbsolute(env.LOCALAPPDATA)
    ? path.join(env.LOCALAPPDATA, 'AgentContinue', 'official-runtime-startup.json') : null;
}

export function defaultOfficialStartupEntry(env = process.env) {
  return typeof env.APPDATA === 'string' && path.isAbsolute(env.APPDATA)
    ? path.join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', OFFICIAL_STARTUP_ENTRY) : null;
}

function ensureRoot(file) {
  const root = path.dirname(file);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  let current = path.parse(root).root;
  for (const part of root.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const info = fs.lstatSync(current, { bigint: true });
    if (!info.isDirectory() || info.isSymbolicLink()) fail('invalid_official_startup_state');
  }
}

function regular(file, limit) {
  try {
    const info = fs.lstatSync(file, { bigint: true });
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n || info.ino === 0n || info.size > BigInt(limit)) return null;
    return fs.readFileSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function readOfficialStartupRecord(file) {
  try {
    const bytes = regular(file, 4096);
    if (!bytes) return null;
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!validRecord(value)) fail('invalid_official_startup_state');
    return Object.freeze({ ...value });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    fail('invalid_official_startup_state');
  }
}

export function writeOfficialStartupRecord(file, value) {
  if (!validRecord(value)) fail('invalid_official_startup_state');
  writeStartupJson(file, value);
}

function writeStartupJson(file, value) {
  ensureRoot(file);
  const temporary = path.join(path.dirname(file), '.' + path.basename(file) + '.' + crypto.randomUUID() + '.tmp');
  let created = false;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600, flush: true });
    created = true;
    fs.renameSync(temporary, file);
  } catch {
    if (created) { try { fs.unlinkSync(temporary); } catch { } }
    fail('official_startup_write_failed');
  }
}

const validOperation = value => exact(value, operationKeys) && value.format === operationFormat &&
  value.version === 1 && bridges.includes(value.bridge) && typeof value.id === 'string' &&
  /^[a-zA-Z0-9_-]{1,64}$/.test(value.id) && ['enable', 'disable'].includes(value.action) &&
  ['preparing', 'in-progress', 'unknown', 'settled', 'not-executed'].includes(value.status) &&
  Number.isSafeInteger(value.writerPid) && value.writerPid > 0;

function startupOperationFile(startupFile, id) {
  if (typeof startupFile !== 'string' || !path.isAbsolute(startupFile) ||
      typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) {
    fail('invalid_official_startup_operation');
  }
  const key = crypto.createHash('sha256').update(id, 'ascii').digest('hex');
  return path.join(path.dirname(startupFile), 'official-startup-operations', key + '.json');
}

export function readStartupOperation(startupFile, id) {
  const file = startupOperationFile(startupFile, id);
  try {
    const dir = fs.lstatSync(path.dirname(file));
    if (!dir.isDirectory() || dir.isSymbolicLink()) fail('invalid_official_startup_operation');
    fs.lstatSync(file);
  }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const bytes = regular(file, 1024);
  if (!bytes) fail('invalid_official_startup_operation');
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!validOperation(value) || value.id !== id) fail('invalid_official_startup_operation');
  return Object.freeze({ bridge: value.bridge, id: value.id, action: value.action, status: value.status, writerPid: value.writerPid });
}

export function writeStartupOperation(startupFile, bridge, id, action, status) {
  const value = { format: operationFormat, version: 1, bridge, id, action, status, writerPid: process.pid };
  if (!validOperation(value)) fail('invalid_official_startup_operation');
  const file = startupOperationFile(startupFile, id);
  const previous = readStartupOperation(startupFile, id);
  if (previous && (previous.bridge !== bridge || previous.action !== action || status === 'preparing' ||
      !['preparing', 'in-progress'].includes(previous.status) ||
      previous.status === 'in-progress' && status === 'in-progress' || previous.writerPid !== process.pid)) {
    fail('official_startup_operation_already_consumed');
  }
  if (!previous) {
    ensureRoot(file);
    if (fs.readdirSync(path.dirname(file)).length >= maxStartupOperations) fail('official_startup_operation_limit');
  }
  writeStartupJson(file, value);
  const observed = readStartupOperation(startupFile, id);
  if (observed?.bridge !== bridge || observed.action !== action ||
      observed.status !== status || observed.writerPid !== process.pid) fail('official_startup_write_failed');
}

export function buildOfficialStartupTask({ nodePath, helperPath, userSid, bindingId } = {}) {
  if (!localPath(nodePath) || path.win32.basename(nodePath).toLowerCase() !== 'node.exe' ||
      !localPath(helperPath) || path.win32.basename(helperPath) !== 'official-startup-maintenance.mjs' || !sid(userSid) ||
      bindingId !== undefined && !validBindingId(bindingId)) {
    fail('invalid_official_startup_task');
  }
  return Object.freeze({
    taskName: OFFICIAL_STARTUP_TASK,
    execute: nodePath,
    arguments: '"' + helperPath + '"',
    userSid,
    logonType: 'Interactive',
    runLevel: 'Limited',
    trigger: 'AtLogon',
    multipleInstances: 'IgnoreNew',
    actionCount: 1,
    ...(bindingId === undefined ? {} : { description: bindingDescription(bindingId) }),
  });
}

export function buildOfficialStartupEntry({ nodePath, helperPath, bindingId } = {}) {
  if (!localPath(nodePath) || path.win32.basename(nodePath).toLowerCase() !== 'node.exe' ||
      !localPath(helperPath) || path.win32.basename(helperPath) !== 'official-startup-maintenance.mjs' ||
      bindingId !== undefined && !validBindingId(bindingId)) {
    fail('invalid_official_startup_entry');
  }
  return Object.freeze({
    entryName: OFFICIAL_STARTUP_ENTRY,
    targetPath: nodePath,
    arguments: '"' + helperPath + '"',
    workingDirectory: path.win32.dirname(helperPath),
    windowStyle: 7,
    ...(bindingId === undefined ? {} : { description: bindingDescription(bindingId) }),
  });
}

export function parseOfficialStartupEntry(value, expected) {
  const keys = ['targetPath', 'arguments', 'workingDirectory', 'windowStyle'];
  if (expected.description !== undefined) keys.push('description');
  else if (value?.description === LEGACY_STARTUP_ENTRY_DESCRIPTION) value = withoutDescription(value);
  if (!exact(value, keys) || keys.some(key => value[key] !== expected[key])) return { state: 'conflict' };
  return { state: 'ready' };
}

export function officialStartupMechanism({ task, entry } = {}) {
  if (task === 'conflict' || entry === 'conflict' || task === 'ready' && entry === 'ready') return 'conflict';
  if (task === 'unknown' || entry === 'unknown') return 'unknown';
  if (task === 'ready') return 'task-scheduler';
  if (entry === 'ready') return 'startup-folder';
  return 'none';
}

export function officialStartupIdentityDecision({ record, helperPath, helperSha256, userSid } = {}) {
  if (!record) return { allowed: false, reason: 'not-configured' };
  if (record.helperPath !== helperPath || record.helperSha256 !== helperSha256) {
    return { allowed: false, reason: 'helper-mismatch' };
  }
  if (record.userSid !== userSid) return { allowed: false, reason: 'user-mismatch' };
  return { allowed: true };
}

export function officialStartupRepairDecision({ record, control, operation } = {}) {
  if (!record || record.enabled !== true) return { allowed: false, reason: 'not-enabled' };
  if (!control) return { allowed: false, reason: 'not-adopted' };
  if (control.paused !== false) return { allowed: false, reason: 'paused-or-revoked' };
  if (record.profileSha256 !== control.profileSha256) return { allowed: false, reason: 'profile-drift' };
  if (control.client !== 'stopped') return { allowed: false, reason: 'client-not-stopped' };
  if (['repair', 'upgrade-mcp'].includes(operation?.action) && ['unknown', 'in-progress'].includes(operation.status)) return { allowed: false, reason: 'unknown-repair' };
  if (control.configuration !== 'configured') return { allowed: false, reason: 'configuration-unverified' };
  return { allowed: true };
}

export function parseOfficialStartupTask(value, expected) {
  const required = [...Object.keys(expected), 'state'];
  if (expected.description === undefined && value?.description === '') value = withoutDescription(value);
  if (!exact(value, required) || Object.entries(expected).some(([key, item]) => value[key] !== item) ||
      !['Ready', 'Running', 'Queued', 'Disabled'].includes(value.state)) return { state: 'conflict' };
  return { state: value.state === 'Disabled' ? 'disabled' : 'ready' };
}

function withoutDescription({ description: _description, ...value }) {
  return value;
}
