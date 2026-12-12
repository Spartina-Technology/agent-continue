import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sanitizeAuditString } from './mcp-security.mjs';

export const BRIDGE_EVENT_FILENAME = 'bridge-events.jsonl';
export const DAEMON_LOG_FILENAME = 'daemon.log';
export const INSTALL_LOG_FILENAME = 'install.log';
export const TRAY_LOG_FILENAME = 'tray.log';

// Status may carry a decision, never a workspace, profile or challenge binding.
const READ_STEPS = Object.freeze({
  'bridge-paused': 'Bridge paused. Resume only when you intend to reconnect.',
  'official-not-selected': 'Official tunnel not selected. Local availability does not verify client access.',
  'review-profile': 'Configuration changed. Review the official profile and account before reconnecting. Do not reset trust automatically.',
  'check-pause': 'Check the official profile and pause state in the local panel before connecting.',
  'refresh-observation': 'No recent tunnel observation. Refresh status before testing.',
  'resolve-ambiguity': 'Confirm which tunnel belongs to this account. Do not start a duplicate.',
  'wait-for-poll': 'Control poll delayed. Check network and wait for a fresh poll before retrying.',
  'check-tunnel': 'Tunnel not ready. Check diagnostics in the local panel.',
  'review-workspace': 'Check one restricted directory with status --workspace <directory> before testing client access.',
  'review-upgrade': 'Confirm the running Bridge supports the check and matches the selected release.',
  'context-changed': 'Configuration changed during the check. Refresh the local status.',
  'not-ready': 'No current local verification result. Review the local Bridge.',
  'verify-client-read': 'Verify access with a read-only call from the intended client and match its local receipt.',
});

export function clientReadStep(value) {
  const code = typeof value === 'string' && Object.hasOwn(READ_STEPS,value) ? value : 'not-ready';
  return {code, guidance:READ_STEPS[code]};
}

// The official stdio worker appends to the same disk audit, not to the HTTP
// guard's in-memory counters. Never read history predating this challenge.
function probeStat(file, directory = false) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (stat.ino === 0n || fs.realpathSync.native(file) !== file ||
      !(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n)) throw Error('unverified_path');
  return stat;
}

function sameObject(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}

function readStableRange(file, stat, offset, limit) {
  const length = Number(stat.size - offset);
  if (length <= 0 || length > limit || offset > BigInt(Number.MAX_SAFE_INTEGER)) throw Error('invalid_range');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const buf = Buffer.alloc(length);
    if (!sameObject(stat, fs.fstatSync(fd, {bigint:true})) ||
        fs.readSync(fd, buf, 0, length, Number(offset)) !== length) throw Error('read_interrupted');
    const end = probeStat(file);
    if (!sameObject(stat, end) || stat.size !== end.size || stat.mtimeNs !== end.mtimeNs ||
        stat.ctimeNs !== end.ctimeNs) throw Error('read_changed');
    return new TextDecoder('utf-8', {fatal:true}).decode(buf);
  } finally { fs.closeSync(fd); }
}

function readReceipt(audit, run, at) {
  const stat = probeStat(audit);
  if (run.cursor && !sameObject(stat, run.cursor)) return false;
  const text = readStableRange(audit, stat, run.cursor?.size ?? 0n, 65536);
  if (!text.endsWith('\n')) return false;
  const lines = text.slice(0,-1).split('\n');
  if (lines.length !== 1) return false;
  const row = JSON.parse(lines[0]);
  const stamp = Date.parse(row.at);
  const summary = run.file.length <= 120 ? run.file :
    'probe-sha256:' + crypto.createHash('sha256').update(run.file, 'utf8').digest('hex');
  return Number.isFinite(stamp) && new Date(stamp).toISOString() === row.at &&
    stamp >= run.started && stamp <= at && row.principal === 'openai-tunnel-stdio:openai-official-tunnel' &&
    row.tool === 'read_file' && row.outcome === 'ok' && row.summary === summary &&
    Number.isSafeInteger(row.durationMs) && row.durationMs >= 0 &&
    Object.keys(row).every(k => ['at','tool','outcome','principal','summary','durationMs'].includes(k));
}

// One local operator action at a time. A matching marker and audit correlate
// one read, not the client's identity, future access, or permission to write.
export function createClientReadCheck({dataDir, context, now = Date.now}) {
  const audit = path.join(dataDir, 'audit.jsonl');
  let active = null;
  function unchanged(run) {
    if (!sameObject(run.rootStat, probeStat(run.root, true)) ||
        !sameObject(run.dirStat, probeStat(run.dir, true))) return false;
    const stat = probeStat(run.file);
    return sameObject(run.fileStat, stat) && stat.mtimeNs === run.fileStat.mtimeNs &&
      stat.ctimeNs === run.fileStat.ctimeNs && readStableRange(run.file, stat, 0n, 128) === run.marker + '\n';
  }
  function cancel() {
    const run = active;
    if (!run) return true;
    active = null;
    clearTimeout(run.timer);
    try {
      if (!unchanged(run)) return false;
      fs.unlinkSync(run.file);
      fs.rmdirSync(run.dir);
      return true;
    } catch { return false; } // Never remove another file or recursively remove the directory.
  }
  function describe({id, surface, file, started}) {
    return {ok:true, id, surface, file, expiresAt:started + 300000};
  }
  function current() {
    if (!active) return {ok:false, code:'no-active-check'};
    const at = now();
    if (at < active.started || at >= active.started + 300000) return {ok:false, code:'expired', cleaned:cancel()};
    let state;
    try { state = context(); }
    catch { return {ok:false, code:'context-changed', cleaned:cancel()}; }
    if (state?.root !== active.root || state.binding !== active.binding) {
      return {ok:false, code:'context-changed', cleaned:cancel()};
    }
    return describe(active);
  }
  function cancelById(id) {
    if (!active || active.id !== id) return {ok:false, code:'no-active-check'};
    return {ok:true, code:'canceled', cleaned:cancel()};
  }
  function start(surface) {
    if (!['chatgpt','dot'].includes(surface)) return {ok:false, code:'invalid-client'};
    if (active) return {ok:false, code:'check-in-progress'};
    const state = context();
    if (!state?.root || !state.binding) return {ok:false, code:state?.code || 'not-ready'};
    const {root, binding} = state;
    if (!path.isAbsolute(root) || root === path.parse(root).root || /[\x00-\x1f\x7f\u2028\u2029]/.test(root) ||
        (process.platform === 'win32' && !/^[A-Za-z]:\\/.test(root))) return {ok:false, code:'review-workspace'};
    const rootStat = probeStat(root, true);
    const rel = path.relative(root, fs.realpathSync.native(dataDir));
    if (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep))
      return {ok:false, code:'review-workspace'};
    let cursor = null;
    try { cursor = probeStat(audit); }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
    const started = now();
    const marker = 'AC_HOSTED_READ_' + surface + '_' + crypto.randomBytes(32).toString('hex');
    const id = crypto.randomUUID();
    const dir = fs.mkdtempSync(path.join(root, 'ac-hosted-read-'));
    const dirStat = probeStat(dir, true);
    const file = path.join(dir, surface + '.txt');
    let fileStat;
    try {
      fs.writeFileSync(file, marker + '\n', {flag:'wx', mode:0o600});
      fileStat = probeStat(file);
    } catch (error) {
      try { if (sameObject(dirStat, probeStat(dir, true))) fs.rmdirSync(dir); } catch { /* Keep unknown contents. */ }
      throw error;
    }
    const timer = setTimeout(cancel, 300000);
    timer.unref();
    active = {root, binding, rootStat, dir, dirStat, file, fileStat, marker, started, cursor, id, surface, timer};
    return describe(active);
  }
  function finish(id, answer) {
    const run = active;
    if (!run || run.id !== id) return {ok:false, code:'no-active-check'};
    let code = 'unconfirmed';
    try {
      const state = context();
      const at = now();
      if (at < run.started || at >= run.started + 300000) code = 'expired';
      else if (state?.root !== run.root || state.binding !== run.binding) code = 'context-changed';
      else if (typeof answer === 'string' && answer.trim() === run.marker &&
          unchanged(run) && readReceipt(audit, run, at)) code = 'read-correlated';
    } catch { /* No readable evidence is not a positive result. */ }
    const cleaned = cancel();
    return {ok:code === 'read-correlated', code, cleaned, clientIdentityVerified:false};
  }
  return {start, finish, current, cancel, cancelById, pending:() => Boolean(active)};
}
export const BRIDGE_EVENT_LEVELS = new Set(['info', 'warn', 'error']);
export const BRIDGE_EVENT_CATEGORIES = new Set([
  'boot', 'tunnel', 'doctor', 'mcp', 'fleet', 'relay', 'heal', 'security', 'pairing', 'daemon', 'install',
]);

function normalizeEventRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const at = typeof raw.at === 'string' && !Number.isNaN(Date.parse(raw.at)) ? raw.at : null;
  const level = BRIDGE_EVENT_LEVELS.has(raw.level) ? raw.level : 'info';
  const category = BRIDGE_EVENT_CATEGORIES.has(raw.category) ? raw.category : null;
  const code = sanitizeAuditString(raw.code, 64);
  const message = sanitizeAuditString(raw.message, 200);
  if (!at || !category || !code || !message) return null;
  const detail = raw.detail !== undefined && raw.detail !== null ? sanitizeAuditString(raw.detail, 200) : '';
  return {
    at,
    level,
    category,
    code,
    message,
    ...(detail ? { detail } : {}),
  };
}

export function createBridgeEventLog(options = {}) {
  const dataDir = options.dataDir;
  if (typeof dataDir !== 'string' || !dataDir) {
    throw new Error('bridge_event_log_data_dir_required');
  }
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const maxEntries = Number.isInteger(options.maxEntries) && options.maxEntries > 0
    ? Math.min(options.maxEntries, 500)
    : 300;
  const logPath = path.join(dataDir, BRIDGE_EVENT_FILENAME);
  const entries = [];

  try {
    if (fs.existsSync(logPath)) {
      const lines = fs.readFileSync(logPath, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const parsed = normalizeEventRecord(JSON.parse(line));
          if (parsed) entries.push(parsed);
        } catch {
          // Ignore corrupted lines quietly
        }
      }
      if (entries.length > maxEntries) {
        entries.splice(0, entries.length - maxEntries);
      }
    }
  } catch { /* non-fatal on initial load */ }

  function persistTrimmedSync() {
    const tmp = `${logPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      const body = entries.map(e => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : '');
      fs.writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, logPath);
      if (process.platform !== 'win32') {
        try { fs.chmodSync(logPath, 0o600); } catch { /* ignore */ }
      }
    } catch {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  }

  function record({ level = 'info', category = 'heal', code = 'event', message = '', detail } = {}) {
    const normalized = normalizeEventRecord({
      at: new Date(now()).toISOString(),
      level,
      category,
      code,
      message,
      detail,
    });
    if (!normalized) return null;
    entries.push(normalized);
    while (entries.length > maxEntries) entries.shift();
    persistTrimmedSync();
    return normalized;
  }

  function getRecent(limit = 100) {
    const count = Math.max(1, Math.min(maxEntries, Number(limit) || 100));
    return entries.slice(-count);
  }

  return {
    logPath,
    record,
    getRecent,
  };
}

export function appendSanitizedDaemonLog(dataDir, level = 'INFO', message = '') {
  if (typeof dataDir !== 'string' || !dataDir) return null;
  const cleanMsg = sanitizeAuditString(message, 240);
  if (!cleanMsg) return null;
  const cleanLevel = (sanitizeAuditString(level, 16) || 'INFO').toUpperCase();
  const logPath = path.join(dataDir, DAEMON_LOG_FILENAME);
  const line = `${new Date().toISOString()} [${cleanLevel}] ${cleanMsg}`;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    if (fs.existsSync(logPath)) {
      const st = fs.statSync(logPath);
      if (st.size > 262144) {
        const keepBytes = 131072;
        const fd = fs.openSync(logPath, 'r');
        try {
          const buf = Buffer.alloc(keepBytes);
          const offset = Math.max(0, st.size - keepBytes);
          const n = fs.readSync(fd, buf, 0, keepBytes, offset);
          let text = buf.slice(0, n).toString('utf8');
          const nl = text.indexOf('\n');
          if (offset > 0 && nl >= 0) text = text.slice(nl + 1);
          const tmp = `${logPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
          fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
          fs.renameSync(tmp, logPath);
        } finally {
          fs.closeSync(fd);
        }
      }
    }
    fs.appendFileSync(logPath, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      try { fs.chmodSync(logPath, 0o600); } catch { /* ignore */ }
    }
    return line;
  } catch {
    return null;
  }
}

export function readSanitizedLogTail(filePath, { maxLines = 60, maxLineLen = 240 } = {}) {
  if (typeof filePath !== 'string' || !filePath) return [];
  const capLines = Math.max(1, Math.min(200, Number(maxLines) || 60));
  const capLen = Math.max(40, Math.min(400, Number(maxLineLen) || 240));
  try {
    if (!fs.existsSync(filePath)) return [];
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size === 0) return [];
    const readBytes = Math.min(st.size, 65536);
    const offset = Math.max(0, st.size - readBytes);
    const fd = fs.openSync(filePath, 'r');
    let rawText = '';
    try {
      const buf = Buffer.alloc(readBytes);
      const n = fs.readSync(fd, buf, 0, readBytes, offset);
      rawText = buf.slice(0, n).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    if (offset > 0) {
      const firstNl = rawText.indexOf('\n');
      if (firstNl >= 0) rawText = rawText.slice(firstNl + 1);
    }
    const out = [];
    for (const line of rawText.split(/\r?\n/)) {
      const clean = sanitizeAuditString(line, capLen);
      if (clean) out.push(clean);
    }
    return out.slice(-capLines);
  } catch {
    return [];
  }
}

export function getLogFileMeta(filePath) {
  if (typeof filePath !== 'string' || !filePath) {
    return { exists: false, bytes: 0, updatedAt: null };
  }
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return { exists: false, bytes: 0, updatedAt: null };
    return {
      exists: true,
      bytes: st.size,
      updatedAt: st.mtime.toISOString(),
    };
  } catch {
    return { exists: false, bytes: 0, updatedAt: null };
  }
}
