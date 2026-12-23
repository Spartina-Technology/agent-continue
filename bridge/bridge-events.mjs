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

// Display policy only. Never pass this translation or a prior result to a tool call.
const REVIEW_ACTIONS = {
  'bridge-paused': ['保留暂停，只有在你决定恢复时再检查。', 'Keep paused until you choose to resume.'],
  'check-pause': ['在本机核对暂停状态，不自动重连。', 'Check the local pause state. Do not reconnect automatically.'],
  'official-not-selected': ['先核对所选通道，本机可用不代表客户端能访问。', 'Check the selected connection before testing a client.'],
  'review-profile': ['先核对目标工作区使用的账号和官方隧道。保留原绑定，不要重置。', 'Check the account and official tunnel for the intended workspace. Preserve the existing binding.'],
  'refresh-observation': ['重新读取本机状态，不能使用上次结果。', 'Read local status again. Do not rely on an earlier result.'],
  'resolve-ambiguity': ['核对目标通道，不要启动第二份。', 'Identify the intended connection before starting another.'],
  'wait-for-poll': ['等待新的连接状态，不重复提交。', 'Wait for fresh connection status. Do not submit again.'],
  'check-tunnel': ['在本机核对通道状态。', 'Check the connection locally.'],
  'check-local-bridge': ['没有观测到 Bridge 状态，先检查本机组件。', 'No Bridge status observed. Check the local component.'],
  'review-workspace': ['核对当前与开机是否都指向同一个只读测试目录。', 'Compare the current and startup workspace against one read-only test directory.'],
  'review-upgrade': ['核对运行和选中安装的文件、版本与只读能力，不自动升级。', 'Compare the running and selected builds and read-only support. Do not upgrade automatically.'],
  'context-changed': ['检查过程中配置发生变化，请重新检查。', 'Configuration changed during review. Check again.'],
  'not-ready': ['本机证据不完整，请重新检查。', 'Incomplete local evidence. Check again.'],
  'verify-client-read': ['可进入本机只读核验，仍缺目标客户端的实际读取回执。', 'Proceed to local read-only verification. A real client receipt is still needed.'],
};
const label = value => typeof value === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(value) ? value : null;
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const agrees = c => c === null || (record(c) &&
  (!Object.hasOwn(c,'fileMatchesRegistry') || c.fileMatchesRegistry === true) &&
  [c.fileMatchesRuntime, c.startupMatchesFile, c.startupMatchesRuntime, c.recordsAgree, c.startupEnabled]
    .every(value => value === true));

function bindingConflict(s) {
  return s.autoRecoveryHold === 'profile_changed' || s.localBindingMatches === false ||
    ['receipt-conflict','profile-conflict'].includes(s.bindingEvidence);
}

function reviewStep(s, recent) {
  if (s.paused === true || s.nextStep === 'bridge-paused') return 'bridge-paused';
  if (!recent) return 'refresh-observation';
  if (s.bridge !== 'observed') return 'check-local-bridge';
  if (s.paused !== false || typeof s.nextStep !== 'string' || !Object.hasOwn(REVIEW_ACTIONS,s.nextStep)) return 'not-ready';
  if (s.nextStep !== 'verify-client-read') return s.nextStep;
  const disk = s.releases?.selected;
  if (bindingConflict(s) || !agrees(s.profileComparison)) return 'review-profile';
  if (!label(s.version) || s.clientReadSupported !== true || s.releases?.running !== 'selected' ||
      disk?.state !== 'files-verified' || disk.labels !== 'LabelsMatch' ||
      ![disk.version,disk.bridge,disk.mcp].every(v => v === s.version) || disk.declaresReadOnly !== true)
    return 'review-upgrade';
  const w = s.workspace;
  if (w?.requested !== 'matched' || w.current !== 'read-only' || w.startup !== 'read-only') return 'review-workspace';
  return 'verify-client-read';
}

export function projectInstallationReview(value, nowMs = Date.now(), language = 'zh') {
  const s = record(value) ? value : {};
  const time = typeof s.observedAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s.observedAt)
    ? Date.parse(s.observedAt) : NaN;
  const valid = Number.isSafeInteger(time) && time > 0 && new Date(time).toISOString() === s.observedAt;
  const recent = valid && Number.isSafeInteger(nowMs) && nowMs >= time && nowMs - time <= 35000;
  const index = language === 'en' ? 1 : 0;
  const t = (zh,en) => index ? en : zh;
  const action = reviewStep(s,recent);
  const unknown = t('未观测','not observed');
  const result = {observedAt: valid ? s.observedAt : null, recent, action, next: REVIEW_ACTIONS[action][index], rows:[], warnings:[]};
  const row = (name,...facts) => result.rows.push([name, facts.filter(Boolean).join(' / ') || unknown]);
  const flag = (v,yes,no) => v === true ? yes : v === false ? no : null;
  const scope = v => v === 'read-only' ? t('只读','read-only') :
    v === 'full-access' ? t('全访问','full access') :
    v === 'restricted' ? t('限定目录读写','restricted read/write') : t('范围未确认','scope unknown');
  const running = recent && s.bridge === 'observed';
  const d = recent && record(s.releases?.selected) ? s.releases.selected : null;
  const p = running ? s.profileComparison : null;
  if (action === 'review-profile' && !bindingConflict(s) && p?.recordsAgree === true && p.fileMatchesRuntime === true &&
      (!Object.hasOwn(p,'fileMatchesRegistry') || p.fileMatchesRegistry === true) &&
      p.startupEnabled === true && p.startupMatchesFile === false && p.startupMatchesRuntime === false) {
    result.next = t('当前配置与登记一致。核对开机快照是否属于这条连接，保留原绑定。',
      'Current settings match the registrations. Check whether the startup snapshot belongs to this connection. Preserve the existing binding.');
  }
  const match = s.releases?.running;
  row(t('当前运行','Running'), running && (label(s.version) ?? t('版本未知','unknown version')),
    running && (match === 'selected' ? t('与已选相同','selected build') :
      match === 'previous' ? t('上一份安装','previous build') :
      match === 'other' ? t('其他构建','different build') : t('构建关系未知','build match unknown')),
    running && scope(s.workspace?.current));
  row(t('磁盘已选','Selected'), d && label(d.bridge), d && (d.state === 'files-verified'
    ? t('文件已核对','files checked') : t('文件未核实','files not verified')),
    d && (d.labels === 'LabelsMatch' ? t('标签一致','labels match') :
      d.labels === 'LabelsDiffer' ? t('标签不同','labels differ') : null),
    flag(d?.declaresReadOnly,t('声明只读能力','declares read-only scope'),t('未声明只读能力','no read-only declaration')));
  row(t('下次启动','Startup'), running && (flag(s.startupRegistered,t('已登记','registered'),
    t('登记未验证','registration unverified')) ?? t('登记未知','registration unknown')),running && scope(s.workspace?.startup));
  if (!recent) result.warnings.push(t('结果过期或时间无效，已隐藏旧状态。','Stale or invalid time. Prior state hidden.'));
  if (running) {
    if (s.workspace?.requireReadOnly === true && record(s.migrationDiff)) {
      const diff = s.migrationDiff;
      if (diff.previous === 'label-conflict') result.warnings.push(t(
        '回退版本的组件标签不一致，不能作为只读回退依据。',
        'Previous component labels disagree. Do not rely on this build for read-only rollback.'));
      else if (diff.previous !== 'declared') result.warnings.push(t(
        '尚未核实回退版本的只读能力。','Read-only support in the previous build is unverified.'));
      if ([diff.currentDirectory,diff.startupDirectory].includes('single-root-required')) result.warnings.push(t(
        '请指定一个工作区目录以比较当前和开机配置。','Specify one workspace to compare running and startup settings.'));
      else if (diff.currentDirectory !== 'matched' || diff.startupDirectory !== 'matched') result.warnings.push(t(
        '未确认当前与开机配置都限定在指定目录。','Running and startup scopes are not both confirmed for the requested directory.'));
    }
    if (s.autoRecoveryHold === 'profile_changed') result.warnings.push(t(
      '配置已变化，自动恢复会在隧道自检前停止。请先核对原绑定，重启不会消除配置差异。',
      'Profile changed: automatic recovery stops before tunnel verification. Check the original binding; restarting will not reconcile it.'));
    for (const [key,zh,en] of [
      ['fileMatchesRuntime','保存配置与运行登记不同。','Saved and registered runtime configurations differ.'],
      ['startupMatchesFile','开机与保存配置不同。','Startup and saved settings differ.'],
      ['startupMatchesRuntime','开机配置与运行登记不同。','Startup and runtime settings differ.'],
    ]) if (p?.[key] === false && (key === 'fileMatchesRuntime' || p.startupEnabled !== false))
      result.warnings.push(t(zh,en));
    if (p?.fileMatchesRegistry === false && !(p.recordsAgree === true && p.fileMatchesRuntime === false))
      result.warnings.push(t('保存配置与配置登记表不同。','Saved settings differ from the profile registry.'));
    if (p?.recordsAgree === false) result.warnings.push(t('登记的配置记录不一致。','Registered configuration records disagree.'));
    if (s.workspace?.requested === 'request-required') result.warnings.push(t('尚未指定目标目录。','Target directory not specified.'));
    if (s.workspace?.requireReadOnly === true && ['full-access','restricted'].includes(s.workspace.startup))
      result.warnings.push(t('已请求只读，但保存的权限可写。安装器不会直接覆盖现有权限。','Read-only requested, but the saved scope allows writes. The installer will not overwrite it.'));
    else if (s.workspace?.requested === 'mismatch') result.warnings.push(t('目录或权限不匹配。','Scope or permission mismatch.'));
    result.warnings.push(t('未验证自然重启后的恢复。','Recovery after restart has not been verified.'));
  }
  return result;
}

// The official stdio worker appends to the same disk audit, not to the HTTP
// guard's in-memory counters. Never read history predating this challenge.
function probeStat(file, directory = false) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (stat.ino === 0n || fs.realpathSync.native(file) !== file ||
      !(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n)) throw Error('unverified_path');
  // Some Windows Node 22 builds omit the volume ID from path-based stats.
  // Recover it from a separately opened handle, never wildcard a missing ID.
  if (!directory && process.platform === 'win32' && stat.dev === 0n) {
    const fd = fs.openSync(file, 'r');
    try {
      const handle = fs.fstatSync(fd, {bigint:true});
      if (!handle.isFile() || handle.dev === 0n || handle.nlink !== 1n ||
          handle.ino !== stat.ino || handle.birthtimeNs !== stat.birthtimeNs ||
          handle.ctimeNs !== stat.ctimeNs || handle.mtimeNs !== stat.mtimeNs ||
          handle.size !== stat.size) throw Error('unverified_path');
      return handle;
    } finally { fs.closeSync(fd); }
  }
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
  const ttl = 300000;
  let active = null;
  let last = null;
  function forgetResult() {
    if (last) clearTimeout(last.timer);
    last = null;
  }
  function fingerprint({root, binding}, stat = probeStat(root, true)) {
    return crypto.createHash('sha256').update(JSON.stringify([root, binding,
      String(stat.dev), String(stat.ino), String(stat.birthtimeNs)])).digest('hex');
  }
  // A dropped finish reply can be queried by the same operator. Never retain
  // the challenge, path, profile or audit text in the completed state.
  function result(id) {
    const missing = {ok:false, code:'result-unavailable'};
    if (!last || last.id !== id) return missing;
    try {
      const state = context();
      const at = now();
      if (state?.root && state.binding && at >= last.value.checkedAt && at < last.value.expiresAt &&
          fingerprint(state) === last.fingerprint) return {id, ...last.value};
    } catch { /* No valid context to attribute this receipt to. */ }
    forgetResult();
    return missing;
  }
  function unchanged(run) {
    if (!sameObject(run.rootStat, probeStat(run.root, true)) ||
        !sameObject(run.dirStat, probeStat(run.dir, true))) return false;
    const stat = probeStat(run.file);
    return sameObject(run.fileStat, stat) && stat.mtimeNs === run.fileStat.mtimeNs &&
      stat.ctimeNs === run.fileStat.ctimeNs && readStableRange(run.file, stat, 0n, 128) === run.marker + '\n';
  }
  function cancel() {
    forgetResult();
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
    return {ok:true, id, surface, file, expiresAt:started + ttl};
  }
  function current() {
    if (!active) return {ok:false, code:'no-active-check'};
    const at = now();
    if (at < active.started || at >= active.started + ttl) return {ok:false, code:'expired', cleaned:cancel()};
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
    forgetResult();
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
    const timer = setTimeout(cancel, ttl);
    timer.unref();
    active = {root, binding, rootStat, dir, dirStat, file, fileStat, marker, started, cursor, id, surface, timer};
    return describe(active);
  }
  function finish(id, answer) {
    const run = active;
    if (!run || run.id !== id) return {ok:false, code:'no-active-check'};
    const expiresAt = run.started + ttl;
    let checkedAt;
    let code = 'unconfirmed';
    try {
      const state = context();
      const at = now();
      if (at < run.started || at >= expiresAt) code = 'expired';
      else if (state?.root !== run.root || state.binding !== run.binding) code = 'context-changed';
      else {
        checkedAt = at;
        if (typeof answer === 'string' && answer.trim() === run.marker &&
            unchanged(run) && readReceipt(audit, run, at)) code = 'read-correlated';
      }
    } catch { /* No readable evidence is not a positive result. */ }
    const cleaned = cancel();
    const outcome = {ok:code === 'read-correlated', code, cleaned, clientIdentityVerified:false};
    if (checkedAt !== undefined) {
      last = {id, fingerprint:fingerprint(run, run.rootStat),
        value:{...outcome, surface:run.surface, checkedAt, expiresAt},
        timer:setTimeout(forgetResult, expiresAt - checkedAt)};
      last.timer.unref();
    }
    return outcome;
  }
  return {start, finish, current, result, cancel, cancelById, pending:() => Boolean(active)};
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

function hasUtf16LeNulInterleaving(buf, len) {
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

export function readSanitizedLogTail(filePath, { maxLines = 60, maxLineLen = 240 } = {}) {
  if (typeof filePath !== 'string' || !filePath) return [];
  const capLines = Math.max(1, Math.min(200, Number(maxLines) || 60));
  const capLen = Math.max(40, Math.min(400, Number(maxLineLen) || 240));
  try {
    if (!fs.existsSync(filePath)) return [];
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size === 0) return [];
    const readBytes = Math.min(st.size, 65536);
    const rawOffset = Math.max(0, st.size - readBytes);
    const offset = rawOffset - (rawOffset % 2);
    const toRead = st.size - offset;
    const fd = fs.openSync(filePath, 'r');
    let rawText = '';
    try {
      let hasUtf16LeBom = false;
      if (st.size >= 2) {
        const bomBuf = Buffer.alloc(2);
        const bomRead = fs.readSync(fd, bomBuf, 0, 2, 0);
        hasUtf16LeBom = bomRead === 2 && bomBuf[0] === 0xff && bomBuf[1] === 0xfe;
      }
      const buf = Buffer.alloc(toRead);
      const n = fs.readSync(fd, buf, 0, toRead, offset);
      if (hasUtf16LeBom || hasUtf16LeNulInterleaving(buf, n)) {
        const evenLen = n - (n % 2);
        rawText = buf.subarray(0, evenLen).toString('utf16le');
      } else {
        rawText = buf.subarray(0, n).toString('utf8');
      }
    } finally {
      fs.closeSync(fd);
    }
    rawText = rawText.replace(/\uFEFF/g, '');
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
