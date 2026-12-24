import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  LEGACY_STARTUP_ENTRY_DESCRIPTION,
  OFFICIAL_STARTUP_TASK,
  buildOfficialStartupTask,
  buildOfficialStartupEntry,
  defaultOfficialStartupEntry,
  defaultOfficialStartupState,
  officialStartupMechanism,
  officialStartupIdentityDecision,
  parseOfficialStartupEntry,
  parseOfficialStartupTask,
  readOfficialStartupRecord,
  readStartupOperation,
  validUserSid,
  writeOfficialStartupRecord,
  writeStartupOperation,
} from './official-startup.mjs';
import { acquireOfficialRuntimeLock, officialProcessAlive, readOfficialRuntimeBinding, readOfficialTunnelStatus } from './runtime-diagnostics.mjs';

const startupStateKeys = ['enabled', 'task', 'entry', 'mechanism', 'helper', 'profile', 'user'];
const optionKeys = ['platform', 'env', 'startupFile', 'entryFile', 'repairState', 'helperPath', 'nodePath', 'currentSid',
  'readRecord', 'readTask', 'readEntry', 'readBinding', 'readTunnel', 'readNodeDigest', 'executeTask', 'executeEntry', 'writeRecord', 'id', 'action', 'bridge'];
const exact = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const quote = value => "'" + value.replaceAll("'", "''") + "'";
const startupTaskTarget = `-TaskName ${quote(OFFICIAL_STARTUP_TASK)} -TaskPath ${quote('\\')}`;
const validID = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value);
const validDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const defaultHelperPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'official-startup-maintenance.mjs');
const notConfigured = Object.freeze({ enabled: 'not-configured', task: 'not-observed', entry: 'not-observed',
  mechanism: 'none', helper: 'not-observed', profile: 'not-observed', user: 'not-observed' });

function runPowerShell(env, script) {
  if (process.platform !== 'win32') throw new Error('unsupported_platform');
  const systemRoot = env.SystemRoot || 'C:\\Windows';
  const powershell = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', shell: false, windowsHide: true, timeout: 3000 });
  if (result.error || result.status !== 0 || typeof result.stdout !== 'string') {
    const denied = typeof result.stderr === 'string' && /Access is denied|0x80070005/i.test(result.stderr);
    throw new Error(denied ? 'task_registration_denied' : 'powershell_failed');
  }
  return result.stdout;
}

async function readCurrentSid(env) {
  const systemRoot = env.SystemRoot || 'C:\\Windows';
  const whoami = path.win32.join(systemRoot, 'System32', 'whoami.exe');
  const result = spawnSync(whoami, ['/user', '/fo', 'csv', '/nh'],
    { encoding: 'utf8', env, windowsHide: true, timeout: 3000 });
  if (result.error || result.status !== 0 || typeof result.stdout !== 'string') return null;
  const match = result.stdout.match(/^"[^"]+","([^"\r\n]+)"\r?\n?$/);
  return match && validUserSid(match[1]) ? match[1] : null;
}

async function readTask(env) {
  const script = `
    $ErrorActionPreference = 'Stop'
    try { $task = Get-ScheduledTask ${startupTaskTarget} -ErrorAction Stop }
    catch {
      if ($_.FullyQualifiedErrorId -eq 'CmdletizationQuery_NotFound,Get-ScheduledTask' -and
          $_.CategoryInfo.Category -eq 'ObjectNotFound') { 'null'; return }
      throw
    }
    if (-not $task -or @($task).Count -ne 1) { throw 'invalid_task_observation' }
    $trigger = 'Other'
    if ($task.Triggers.Count -eq 1) {
      $logon = $task.Triggers[0]
      $appliesToPrincipal = [string]::IsNullOrEmpty($logon.UserId) -or $logon.UserId -eq $task.Principal.UserId
      if ($logon.CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger' -and $logon.Enabled -eq $true -and $appliesToPrincipal) {
        $trigger = 'AtLogon'
      }
    }
    [pscustomobject]@{ taskName = $task.TaskName; execute = $task.Actions[0].Execute; arguments = $task.Actions[0].Arguments; actionCount = $task.Actions.Count; userSid = $task.Principal.UserId; logonType = [string]$task.Principal.LogonType; runLevel = [string]$task.Principal.RunLevel; trigger = $trigger; multipleInstances = [string]$task.Settings.MultipleInstances; state = [string]$task.State; description = [string]$task.Description } | ConvertTo-Json -Compress
  `;
  const output = runPowerShell(env, script).trim();
  if (!output) throw new Error('invalid_task_observation');
  const value = JSON.parse(output);
  return value === null ? null : value;
}

async function readStartupEntry(env) {
  const file = defaultOfficialStartupEntry(env);
  if (!file) throw new Error('invalid_startup_entry');
  const script = `$ErrorActionPreference = 'Stop'; $path = ${quote(file)}; $folder = [Environment]::GetFolderPath([Environment+SpecialFolder]::Startup); if (-not $folder -or $folder -ine (Split-Path -Parent $path)) { throw 'startup_folder_not_verified' }; try { $attributes = [IO.File]::GetAttributes($path) } catch [IO.FileNotFoundException] { 'null'; return }; if ($attributes -band ([IO.FileAttributes]::Directory -bor [IO.FileAttributes]::ReparsePoint)) { throw 'invalid_startup_entry' }; $shell = New-Object -ComObject WScript.Shell; $entry = $shell.CreateShortcut($path); [pscustomobject]@{ targetPath = $entry.TargetPath; arguments = $entry.Arguments; workingDirectory = $entry.WorkingDirectory; windowStyle = [int]$entry.WindowStyle; description = [string]$entry.Description } | ConvertTo-Json -Compress`;
  const output = runPowerShell(env, script).trim();
  if (!output) throw new Error('invalid_startup_entry');
  const value = JSON.parse(output);
  return value === null ? null : value;
}

async function executeStartupEntry(env, action, entry) {
  const file = defaultOfficialStartupEntry(env);
  if (!file) throw new Error('invalid_startup_entry');
  let script;
  if (action === 'register') {
    script = `$ErrorActionPreference = 'Stop'; $final = ${quote(file)}; if (Test-Path -LiteralPath $final) { throw 'startup_entry_exists' }; $temp = Join-Path (Split-Path -Parent $final) ('.AgentContinue-' + [guid]::NewGuid().ToString('N') + '.lnk'); try { $shell = New-Object -ComObject WScript.Shell; $entry = $shell.CreateShortcut($temp); $entry.TargetPath = ${quote(entry.targetPath)}; $entry.Arguments = ${quote(entry.arguments)}; $entry.WorkingDirectory = ${quote(entry.workingDirectory)}; $entry.WindowStyle = ${entry.windowStyle}; $entry.Description = ${quote(entry.description ?? LEGACY_STARTUP_ENTRY_DESCRIPTION)}; $entry.Save(); [IO.File]::Move($temp, $final) } catch { if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Force -ErrorAction SilentlyContinue }; throw }`;
  } else if (action === 'remove') {
    script = `$ErrorActionPreference = 'Stop'; $final = ${quote(file)}; if (-not (Test-Path -LiteralPath $final)) { return }; $shell = New-Object -ComObject WScript.Shell; $entry = $shell.CreateShortcut($final); if ($entry.Description -cne ${quote(entry.description ?? LEGACY_STARTUP_ENTRY_DESCRIPTION)} -or $entry.TargetPath -cne ${quote(entry.targetPath)} -or $entry.Arguments -cne ${quote(entry.arguments)} -or $entry.WorkingDirectory -cne ${quote(entry.workingDirectory)} -or [int]$entry.WindowStyle -ne ${entry.windowStyle}) { throw 'startup_entry_conflict' }; [IO.File]::Delete($final)`;
  } else throw new Error('invalid_startup_entry_action');
  runPowerShell(env, script);
}

async function executeTask(env, action, task) {
  let script;
  if (action === 'register') {
    script = `$ErrorActionPreference = 'Stop'; $action = New-ScheduledTaskAction -Execute ${quote(task.execute)} -Argument ${quote(task.arguments)}; $trigger = New-ScheduledTaskTrigger -AtLogOn; $principal = New-ScheduledTaskPrincipal -UserId ${quote(task.userSid)} -LogonType Interactive -RunLevel Limited; $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1); Register-ScheduledTask ${startupTaskTarget} -Action $action -Trigger $trigger -Principal $principal -Settings $settings${task.description === undefined ? '' : ' -Description ' + quote(task.description)} | Out-Null`;
  } else if (action === 'enable' || action === 'disable') {
    const command = action === 'enable' ? 'Enable-ScheduledTask' : 'Disable-ScheduledTask';
    script = `
      $ErrorActionPreference = 'Stop'
      $current = Get-ScheduledTask ${startupTaskTarget}
      if (@($current).Count -ne 1 -or [string]$current.Description -cne ${quote(task.description ?? '')} -or
          $current.Actions.Count -ne 1 -or $current.Actions[0].Execute -cne ${quote(task.execute)} -or
          $current.Actions[0].Arguments -cne ${quote(task.arguments)} -or
          $current.Principal.UserId -cne ${quote(task.userSid)} -or
          [string]$current.Principal.LogonType -cne 'Interactive' -or [string]$current.Principal.RunLevel -cne 'Limited') {
        throw 'startup_task_conflict'
      }
      ${command} -InputObject $current | Out-Null
    `;
  } else throw new Error('invalid_task_action');
  runPowerShell(env, script);
}

function hashFile(file, limit = 1024n * 1024n) {
  try {
    const info = fs.lstatSync(file, { bigint: true });
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n || info.size === 0n || info.size > limit) return null;
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch { return null; }
}

function readCurrentNodeDigest(savedPath) {
  try {
    const actual = fs.realpathSync.native(process.execPath).toLowerCase();
    if (!/^[a-z]:\\/i.test(savedPath) || savedPath.toLowerCase() !== actual ||
        fs.realpathSync.native(savedPath).toLowerCase() !== actual) return null;
    return hashFile(savedPath, 128n * 1024n * 1024n);
  } catch { return null; }
}

function resolveOptions(options = {}, control = false) {
  const env = process.env;
  const startupFile = defaultOfficialStartupState(env);
  const defaults = {
    platform: process.platform, env, startupFile, entryFile: defaultOfficialStartupEntry(env),
    repairState: startupFile ? path.join(path.dirname(startupFile), 'official-runtime.json') : null,
    helperPath: defaultHelperPath, nodePath: process.execPath, currentSid: null,
    bridge: 'device-control',
    readRecord: file => readOfficialStartupRecord(file),
    readTask: (env) => readTask(env), readEntry: (env) => readStartupEntry(env),
    readBinding: file => readOfficialRuntimeBinding(file),
    readTunnel: file => readOfficialTunnelStatus({ repairState: file }),
    readNodeDigest: readCurrentNodeDigest,
    executeTask: (action, task) => executeTask(process.env, action, task),
    executeEntry: (action, entry) => executeStartupEntry(process.env, action, entry),
    writeRecord: (file, value) => writeOfficialStartupRecord(file, value),
  };
  if (!options || typeof options !== 'object' || Array.isArray(options) ||
      Object.keys(options).some(key => !optionKeys.includes(key))) throw new Error('invalid_startup_options');
  const io = { ...defaults, ...options };
  if (!['win32', 'linux', 'darwin'].includes(io.platform) || !io.env || typeof io.env !== 'object' ||
      io.startupFile !== null && (typeof io.startupFile !== 'string' || !path.isAbsolute(io.startupFile)) ||
      io.entryFile !== null && (typeof io.entryFile !== 'string' || !path.isAbsolute(io.entryFile)) ||
      io.repairState !== null && (typeof io.repairState !== 'string' || !path.isAbsolute(io.repairState)) ||
      typeof io.helperPath !== 'string' || !path.isAbsolute(io.helperPath) || !['device-control', 'device-wake'].includes(io.bridge) ||
      io.nodePath !== null && typeof io.nodePath !== 'string' || io.currentSid !== null && typeof io.currentSid !== 'string' ||
      typeof io.readRecord !== 'function' || typeof io.readTask !== 'function' || typeof io.readEntry !== 'function' ||
      typeof io.readBinding !== 'function' || typeof io.readTunnel !== 'function' || typeof io.readNodeDigest !== 'function' ||
      typeof io.executeTask !== 'function' || typeof io.executeEntry !== 'function' || typeof io.writeRecord !== 'function') {
    throw new Error('invalid_startup_options');
  }
  if (control && (!validID(io.id) || !['enable', 'disable'].includes(io.action))) throw new Error('invalid_startup_control');
  return io;
}

export async function readOfficialStartupStatus(options = {}) {
  const io = resolveOptions(options);
  if (io.platform !== 'win32' || !io.startupFile) return notConfigured;
  let record;
  try { record = await io.readRecord(io.startupFile); }
  catch { return Object.freeze({ enabled: 'invalid', task: 'unknown', entry: 'unknown', mechanism: 'unknown',
    helper: 'invalid', profile: 'unknown', user: 'unknown' }); }
  if (!record) return notConfigured;
  const [task, entry, sid, binding, tunnel] = await Promise.all([
    Promise.resolve().then(() => io.readTask(io.env)).catch(() => 'unknown'),
    Promise.resolve().then(() => io.entryFile ? io.readEntry(io.env) : null).catch(() => 'unknown'),
    Promise.resolve().then(() => io.currentSid ?? readCurrentSid(io.env)).catch(() => null),
    Promise.resolve().then(() => io.readBinding(io.repairState)).catch(() => 'unknown'),
    Promise.resolve().then(() => io.readTunnel(io.repairState)).catch(() => 'unknown'),
  ]);
  let helper = 'invalid';
  if (io.helperPath === record.helperPath) {
    const helperHash = hashFile(io.helperPath);
    helper = helperHash === null ? 'missing' : helperHash === record.helperSha256 ? 'valid' : 'invalid';
  }
  const user = sid === null ? 'unknown' : sid === record.userSid ? 'current' : 'mismatch';
  const profile = binding === 'unknown' || tunnel === 'unknown' ? 'unknown' : !binding ? 'not-adopted' :
    binding.paused === true || tunnel?.paused === true ? 'revoked' :
      binding.profileSha256 !== record.profileSha256 ? 'drift' :
        tunnel?.configuration === 'configured' ? 'bound' : 'unknown';
  let taskState;
  if (task === 'unknown') taskState = 'unknown';
  else if (task === null) taskState = 'not-observed';
  else {
    const expected = buildOfficialStartupTask(record);
    taskState = parseOfficialStartupTask(task, expected).state;
  }
  let entryState;
  if (entry === 'unknown') entryState = 'unknown';
  else if (entry === null) entryState = 'not-observed';
  else {
    const expected = buildOfficialStartupEntry(record);
    entryState = parseOfficialStartupEntry(entry, expected).state;
  }
  return Object.freeze({ enabled: record.enabled ? 'enabled' : 'disabled', task: taskState, entry: entryState,
    mechanism: officialStartupMechanism({ task: taskState, entry: entryState }), helper, profile, user });
}

export async function controlOfficialStartup(action, options = {}) {
  let io;
  try { io = resolveOptions({ ...options, action, id: options?.id }, true); }
  catch { throw new Error('invalid_startup_control'); }
  const operation = status => Object.freeze({ id: io.id, action, status });
  const result = async status => {
    const state = await readOfficialStartupStatus(io);
    const observed = state.user === 'current' && (action === 'enable'
      ? state.enabled === 'enabled' && state.helper === 'valid' && state.profile === 'bound' &&
        ['task-scheduler', 'startup-folder'].includes(state.mechanism)
      : state.enabled === 'disabled' && state.mechanism === 'none');
    return Object.freeze({ operation: operation(status === 'settled' && !observed ? 'unknown' : status), state });
  };
  if (io.platform !== 'win32' || !io.startupFile || !io.repairState) return result('not-executed');
  let release;
  try { release = acquireOfficialRuntimeLock(io.repairState); }
  catch { return result('not-executed'); }
  try {
    let previous;
    try {
      previous = readStartupOperation(io.startupFile, io.id);
      if (previous) {
        const status = previous.action !== action || previous.bridge !== io.bridge ? 'not-executed' :
          previous.status === 'preparing' ? 'not-executed' :
            previous.status === 'in-progress' ? 'unknown' : previous.status;
        return await result(status);
      }
      writeStartupOperation(io.startupFile, io.bridge, io.id, action, 'preparing');
    } catch { return await result('not-executed'); }
    const markMutation = () => writeStartupOperation(io.startupFile, io.bridge, io.id, action, 'in-progress');
    const outcome = await changeOfficialStartup(action, io, result, markMutation);
    try { writeStartupOperation(io.startupFile, io.bridge, io.id, action, outcome.operation.status); }
    catch { return Object.freeze({ ...outcome, operation: operation('unknown') }); }
    return outcome;
  }
  finally { release(); }
}

export function readOfficialStartupOperation(id, action, bridge, startupFile = defaultOfficialStartupState()) {
  if (!validID(id) || !['enable', 'disable'].includes(action)) throw new Error('invalid_startup_control');
  if (!startupFile) return null;
  const value = readStartupOperation(startupFile, id);
  if (!value || value.bridge !== bridge || value.action !== action) return null;
  let status = value.status;
  if (status === 'preparing' || status === 'in-progress') {
    if (officialProcessAlive(value.writerPid) === false) {
      // The writer may have advanced the journal between the first read and its exit.
      let latest;
      try { latest = readStartupOperation(startupFile, id); } catch { }
      status = latest?.bridge === bridge && latest.action === action && latest.writerPid === value.writerPid
        ? latest.status === 'preparing' ? 'not-executed' : latest.status === 'in-progress' ? 'unknown' : latest.status
        : 'unknown';
    } else status = 'in-progress';
  }
  return Object.freeze({ id, action, status });
}

async function saveStartupRecordAndVerify(io, expected) {
  await io.writeRecord(io.startupFile, expected);
  const current = await io.readRecord(io.startupFile);
  const keys = Object.keys(expected);
  if (!exact(current, keys) || keys.some(key => current[key] !== expected[key])) {
    throw new Error('startup_record_readback_failed');
  }
}

async function changeOfficialStartup(action, io, result, markMutation) {
  let record;
  try { record = await io.readRecord(io.startupFile); }
  catch { return result('not-executed'); }
  const state = await readOfficialStartupStatus(io);
  if (action === 'disable') {
    if (!record || state.user !== 'current') return result('not-executed');
    try { markMutation(); }
    catch { return result('not-executed'); }
    try { await saveStartupRecordAndVerify(io, { ...record, enabled: false }); }
    catch { return result('unknown'); }
    let uncertain = state.task === 'unknown' || state.entry === 'unknown' || state.entry === 'conflict';
    if (state.task === 'ready') {
      try {
        await io.executeTask('disable', buildOfficialStartupTask(record));
      } catch { uncertain = true; }
    }
    if (state.entry === 'ready') {
      try {
        await io.executeEntry('remove', buildOfficialStartupEntry(record));
      } catch { uncertain = true; }
    }
    return result(uncertain ? 'unknown' : 'settled');
  }
  let binding, tunnel, sid, nodePath;
  try {
    [binding, tunnel, sid, nodePath] = await Promise.all([
      io.readBinding(io.repairState), io.readTunnel(io.repairState),
      io.currentSid ?? readCurrentSid(io.env), Promise.resolve(io.nodePath ?? process.execPath),
    ]);
  } catch { return result('not-executed'); }
  if (!binding || binding.paused !== false || tunnel?.configuration !== 'configured' ||
      !['running', 'stopped'].includes(tunnel.client) || sid === null ||
      record && state.user !== 'current' || state.mechanism === 'conflict' ||
      state.task === 'unknown' || state.entry === 'unknown') {
    return result('not-executed');
  }
  const helperHash = hashFile(io.helperPath);
  if (!helperHash || !nodePath || !/^[a-f0-9]{64}$/.test(binding.profileSha256)) return result('not-executed');
  if (record) {
    const identity = officialStartupIdentityDecision({ record, helperPath: io.helperPath, helperSha256: helperHash, userSid: sid });
    if (!identity.allowed || record.profileSha256 !== binding.profileSha256) return result('not-executed');
    if (record.enabled) {
      return result(['task-scheduler', 'startup-folder'].includes(state.mechanism) ? 'settled' : 'not-executed');
    }
  }
  let next, mechanismMayHaveChanged = false;
  try {
    next = record ?? { format: 'agent-continue-official-startup', version: 1, enabled: false,
      taskName: OFFICIAL_STARTUP_TASK, nodePath, helperPath: io.helperPath, helperSha256: helperHash,
      userSid: sid, profileSha256: binding.profileSha256, bindingId: crypto.randomBytes(16).toString('hex') };
    const task = buildOfficialStartupTask(next);
    const entry = buildOfficialStartupEntry(next);
    if (!record && (!io.entryFile || await io.readTask(io.env) !== null || await io.readEntry(io.env) !== null)) {
      return result('not-executed');
    }
    markMutation();
    if (!record) {
      // Establish an inactive, verifiable owner before either Windows mechanism can be created.
      try { await saveStartupRecordAndVerify(io, next); }
      catch { return result('unknown'); }
    }
    let taskReady = state.task === 'ready';
    if (state.task === 'not-observed' || state.task === 'disabled') {
      mechanismMayHaveChanged = true;
      try {
        await io.executeTask(state.task === 'not-observed' ? 'register' : 'enable', task);
        taskReady = true;
      } catch (error) {
        if (error?.message !== 'task_registration_denied') throw error;
        if (state.entry === 'not-observed') {
          await io.executeEntry('register', entry);
        }
      }
    }
    if (taskReady && state.entry === 'ready') {
      if (mechanismMayHaveChanged &&
          parseOfficialStartupTask(await io.readTask(io.env), task).state !== 'ready') return result('unknown');
      mechanismMayHaveChanged = true;
      await io.executeEntry('remove', entry);
    }
  } catch { return result(mechanismMayHaveChanged ? 'unknown' : 'not-executed'); }
  try {
    const prepared = await readOfficialStartupStatus(io);
    if (prepared.user !== 'current' || prepared.helper !== 'valid' || prepared.profile !== 'bound' ||
        !['task-scheduler', 'startup-folder'].includes(prepared.mechanism)) return result('unknown');
    await saveStartupRecordAndVerify(io, { ...next, enabled: true });
  } catch { return result('unknown'); }
  return result('settled');
}

export async function rebindDisabledOfficialStartup({ payloadSha256, applyToken = null } = {}, options = {}) {
  if (!validDigest(payloadSha256) || applyToken !== null && !validDigest(applyToken)) throw new Error('invalid_startup_rebind');
  const io = resolveOptions(options);
  const refusal = status => ({ ok: false, status, changed: false });
  if (io.platform !== 'win32' || !io.startupFile || !io.entryFile || !io.repairState) return refusal('not-observed');
  let release;
  if (applyToken !== null) {
    try { release = acquireOfficialRuntimeLock(io.repairState); }
    catch { return refusal('busy'); }
  }
  try {
    const record = await io.readRecord(io.startupFile);
    const state = await readOfficialStartupStatus(io);
    if (!record || record.enabled !== false || state.enabled !== 'disabled') return refusal('disable-recovery-first');
    if (state.user !== 'current' || state.profile !== 'bound') return refusal('binding-unverified');
    if (state.task !== 'not-observed' || state.entry !== 'not-observed') return refusal('startup-registration-present-or-unknown');
    const helperSha256 = hashFile(io.helperPath);
    if (!helperSha256) return refusal('installed-helper-unverified');
    const next = { ...record, helperPath: io.helperPath, helperSha256 };
    if (record.helperPath === next.helperPath && record.helperSha256 === next.helperSha256) {
      return { ok: true, status: 'already-bound', changed: false };
    }
    const nodeDigest = await io.readNodeDigest(record.nodePath);
    if (!validDigest(nodeDigest)) return refusal('launch-node-unverified');
    const token = crypto.createHash('sha256').update(JSON.stringify(['startup-rebind-v1', payloadSha256, nodeDigest, record, next])).digest('hex');
    if (applyToken === null) return { ok: true, status: 'ready', changed: false, token };
    if (applyToken !== token) return refusal('review-expired');
    const binding = await io.readBinding(io.repairState);
    if (binding?.paused !== false || binding.profileSha256 !== record.profileSha256) return refusal('binding-unverified');
    try {
      await io.writeRecord(io.startupFile, next);
      const observed = await io.readRecord(io.startupFile);
      if (JSON.stringify(observed) !== JSON.stringify(next)) throw new Error('readback_mismatch');
    } catch { return { ok: false, status: 'write-unconfirmed', changed: null }; }
    return { ok: true, status: 'rebound-disabled', changed: true };
  } catch { return refusal('observation-failed'); }
  finally { if (release) release(); }
}
