import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  defaultOfficialStartupState,
  officialStartupIdentityDecision,
  officialStartupRepairDecision,
  readOfficialStartupRecord,
  validUserSid,
} from './official-startup.mjs';

const exact = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const validID = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value);
const statuses = new Set(['settled', 'not-executed', 'unknown']);
const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const attemptId = (id, index) => index === 0 ? id :
  id.slice(0, 64 - String(index + 1).length - 1) + '-' + (index + 1);

export async function runOfficialStartupMaintenance({
  record, helperPath, helperSha256, userSid, control, operation, repair, id,
  inspect = null, readRecord = () => record, maxAttempts = 1, retryDelayMs = 0, sleep = defaultSleep,
} = {}) {
  if (!validID(id) || typeof repair !== 'function' || inspect !== null && typeof inspect !== 'function' ||
      !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 4 ||
      !Number.isInteger(retryDelayMs) || retryDelayMs < 0 || retryDelayMs > 60000 ||
      typeof sleep !== 'function' || typeof readRecord !== 'function') {
    return { status: 'not-executed', reason: 'invalid-request', operation: null };
  }
  const identity = officialStartupIdentityDecision({ record, helperPath, helperSha256, userSid });
  if (!identity.allowed) return { status: 'not-executed', reason: identity.reason, operation: null };
  if (record.enabled !== true) return { status: 'not-executed', reason: 'not-enabled', operation: null };
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let currentControl = control, currentOperation = operation;
    if (inspect) {
      let observed;
      try { observed = await inspect(); }
      catch { return { status: 'not-executed', reason: 'inspection-unavailable', operation: null }; }
      if (!exact(observed, ['control', 'operation'])) {
        return { status: 'not-executed', reason: 'inspection-invalid', operation: null };
      }
      currentControl = observed.control;
      currentOperation = observed.operation;
    }
    let currentRecord;
    try { currentRecord = readRecord(); }
    catch { return { status: 'not-executed', reason: 'invalid-startup-record', operation: null }; }
    const currentIdentity = officialStartupIdentityDecision({ record: currentRecord, helperPath, helperSha256, userSid });
    if (!currentIdentity.allowed) return { status: 'not-executed', reason: currentIdentity.reason, operation: null };
    if (currentRecord.profileSha256 !== record.profileSha256) {
      return { status: 'not-executed', reason: 'profile-drift', operation: null };
    }
    const decision = officialStartupRepairDecision({ record: currentRecord, control: currentControl, operation: currentOperation });
    if (!decision.allowed) return { status: 'not-executed', reason: decision.reason, operation: null };
    const operationId = attemptId(id, attempt);
    let receipt;
    try { receipt = await repair(operationId); }
    catch { return { status: 'unknown', reason: 'repair-unknown', operation: null }; }
    const op = receipt?.operation;
    if (!exact(op, ['id', 'action', 'status']) || op.id !== operationId || op.action !== 'repair' || !statuses.has(op.status)) {
      return { status: 'unknown', reason: 'invalid-repair-receipt', operation: null };
    }
    if (op.status !== 'not-executed' || attempt === maxAttempts - 1) {
      return { status: op.status, reason: op.status === 'settled' ? null : 'repair-' + op.status,
        operation: Object.freeze({ id: op.id, action: op.action, status: op.status }) };
    }
    await sleep(retryDelayMs);
  }
  return { status: 'not-executed', reason: 'repair-not-executed', operation: null };
}

function run(command, args, env = process.env) {
  return new Promise(resolve => {
    execFile(command, args, { encoding: 'utf8', shell: false, windowsHide: true, timeout: 3000, env },
      (error, stdout) => resolve(error ? null : stdout));
  });
}

export async function currentUserSid(env = process.env) {
  const systemRoot = env.SystemRoot || 'C:\\Windows';
  const whoami = path.win32.join(systemRoot, 'System32', 'whoami.exe');
  const output = await run(whoami, ['/user', '/fo', 'csv', '/nh'], env);
  if (typeof output !== 'string') return null;
  const match = output.match(/^"[^"]+","([^"\r\n]+)"\r?\n?$/);
  return match && validUserSid(match[1]) ? match[1] : null;
}

async function main() {
  const startupFile = defaultOfficialStartupState();
  if (!startupFile) {
    process.stdout.write(JSON.stringify({ status: 'not-executed', reason: 'not-configured', operation: null }) + '\n');
    return;
  }
  const repairState = path.join(path.dirname(startupFile), 'official-runtime.json');
  const operationFile = path.join(path.dirname(startupFile), 'official-runtime-operation.json');
  const helperPath = path.resolve(fileURLToPath(import.meta.url));
  const readRecord = () => readOfficialStartupRecord(startupFile);
  let record;
  try { record = readRecord(); }
  catch {
    process.stdout.write(JSON.stringify({ status: 'not-executed', reason: 'invalid-startup-record', operation: null }) + '\n');
    return;
  }
  let helperSha256 = null, userSid = null;
  try {
    const info = fs.lstatSync(helperPath, { bigint: true });
    if (info.isFile() && !info.isSymbolicLink() && info.nlink === 1n) {
      helperSha256 = createHash('sha256').update(fs.readFileSync(helperPath)).digest('hex');
    }
  } catch { }
  try { userSid = await currentUserSid(); } catch { }
  const diagnostics = await import('./runtime-diagnostics.mjs');
  const inspect = async () => {
    const state = await diagnostics.readOfficialTunnelStatus({ repairState });
    const saved = diagnostics.readOfficialRuntimeBinding(repairState);
    return {
      control: saved ? { paused: state.paused, profileSha256: saved.profileSha256,
        client: state.client, configuration: state.configuration } : null,
      operation: diagnostics.readOfficialRuntimeOperation(operationFile),
    };
  };
  const result = await runOfficialStartupMaintenance({ record, readRecord, helperPath, helperSha256, userSid,
    control: null, operation: null, id: 'startup-' + randomUUID().replaceAll('-', ''),
    maxAttempts: 4, retryDelayMs: 10000, inspect,
    repair: id => diagnostics.controlOfficialRuntime('repair', { id, repairState, startOnly: true }) });
  if (result.status !== 'unknown' && typeof diagnostics.controlOfficialTunnelAlias === 'function') {
    try {
      await diagnostics.controlOfficialTunnelAlias('recover-all', {
        id: 'startup-fleet-' + randomUUID().replaceAll('-', ''),
        repairState,
        startOnly: true,
      });
    } catch { }
  }
  process.stdout.write(JSON.stringify(result) + '\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    process.stdout.write(JSON.stringify({ status: 'not-executed', reason: 'internal-error', operation: null }) + '\n');
    process.exitCode = 1;
  });
}
