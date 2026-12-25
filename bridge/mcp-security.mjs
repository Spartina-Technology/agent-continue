import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const TASK_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const MAX_AUDIT_READ_FILE_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_AUDIT_FILE_BYTES = 4 * 1024 * 1024;
const MIN_AUDIT_FILE_BYTES = 4096;
const LOCK_SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));
const AUDIT_LOCK_RETRY_MAX = 60;
const AUDIT_LOCK_SLEEP_MS = 5;
const AUDIT_LOCK_STALE_MS = 10000;

export const COMPUTER_USE_TOOLS = new Set([
  'desktop_screenshot',
  'desktop_list_windows',
  'desktop_focus_window',
  'desktop_ui_tree',
  'desktop_mouse',
  'desktop_keyboard',
  'desktop_clipboard',
  'desktop_browser_open',
]);

export const READ_ONLY_TOOLS = new Set([
  'echo',
  'windows_status',
  'list_processes',
  'read_process_output',
  'read_file',
  'list_directory',
  'stat_file',
  'search_files',
  'desktop_screenshot',
  'desktop_list_windows',
  'desktop_ui_tree',
]);

export const DESTRUCTIVE_TOOLS = new Set([
  'windows_powershell',
  'start_process',
  'interact_with_process',
  'kill_process',
  'write_file',
  'edit_file',
  'create_directory',
  'move_file',
  'ssh_exec',
  'research_ssh',
  'desktop_focus_window',
  'desktop_mouse',
  'desktop_keyboard',
  'desktop_clipboard',
  'desktop_browser_open',
]);

export const FILESYSTEM_PATH_ARGS = new Map([
  ['read_file', ['path']],
  ['write_file', ['path']],
  ['edit_file', ['path']],
  ['create_directory', ['path']],
  ['list_directory', ['path']],
  ['move_file', ['source', 'destination']],
  ['stat_file', ['path']],
  ['search_files', ['path']],
]);

const SENSITIVE_PATH_PATTERNS = [
  /(?:^|[\\/])\.ssh[\\/](?:id_[a-z0-9_.-]+|.*\.(?:pem|ppk|key))$/i,
  /(?:^|[\\/])\.aws[\\/]credentials$/i,
  /(?:^|[\\/])\.azure[\\/]accessTokens\.json$/i,
  /(?:^|[\\/])\.npmrc$/i,
  /(?:^|[\\/])\.git-credentials$/i,
  /(?:^|[\\/])google[\\/]chrome[\\/]user data[\\/].*[\\/](?:login data|cookies|local state)$/i,
  /(?:^|[\\/])microsoft[\\/]edge[\\/]user data[\\/].*[\\/](?:login data|cookies|local state)$/i,
  /(?:^|[\\/])agentcontinuebridge[\\/](?:oauth-state\.json|upstream-mcps\.json|bridge-(?:policy|config)\.json(?:\.tmp(?:\.[^\\/]+)?|\.[^\\/]+\.tmp)?|extension-update-(?:target|state)\.json(?:\.tmp(?:\.[^\\/]+)?|\.[^\\/]+\.tmp)?|auto-update-(?:control|state)\.json(?:\.tmp(?:\.[^\\/]+)?|\.[^\\/]+\.tmp)?|browser-policy-state\.json(?:\.tmp(?:\.[^\\/]+)?|\.[^\\/]+\.tmp)?|browser-policy\.lock(?:\.tmp(?:\.[^\\/]+)?|\.[^\\/]+\.tmp)?|browser-policy-backups(?:[\\/].*)?|operator-pin\.txt|bearer-token\.txt|cloudflared-token\.txt|worker-relay-secret\.txt|local-control-token\.txt|extension-tokens\.json|extension-pairing\.json|bridge-events\.jsonl|audit\.jsonl(?:\.lock|\.idem-[a-f0-9]{24}\.lock)?|audit\.previous\.jsonl|daemon\.log|tray\.log|secrets(?:[\\/].*)?)$/i,
  /(?:^|[\\/])upstream-mcps\.json$/i,
  /(?:^|[\\/])bridge-(?:policy|config)\.json(?:\.tmp(?:\.[^\\/]+)?|\.[^\\/]+\.tmp)?$/i,
  /(?:^|[\\/])extension-update-(?:target|state)\.json(?:\.tmp(?:\.[^\\/]+)?|\.[^\\/]+\.tmp)?$/i,
  /(?:^|[\\/])auto-update-(?:control|state)\.json(?:\.tmp(?:\.[^\\/]+)?|\.[^\\/]+\.tmp)?$/i,
  /(?:^|[\\/])browser-policy-state\.json(?:\.tmp(?:\.[^\\/]+)?|\.[^\\/]+\.tmp)?$/i,
  /(?:^|[\\/])browser-policy\.lock(?:\.tmp(?:\.[^\\/]+)?|\.[^\\/]+\.tmp)?$/i,
  /(?:^|[\\/])browser-policy-backups(?:[\\/].*)?$/i,
];

const SENSITIVE_CONTAINER_DIR_PATTERNS = [
  /(?:^|[\\/])agentcontinuebridge(?:[\\/]secrets)?$/i,
  /(?:^|[\\/])browser-policy-backups$/i,
  /(?:^|[\\/])\.ssh$/i,
  /(?:^|[\\/])\.aws$/i,
  /(?:^|[\\/])\.azure$/i,
  /(?:^|[\\/])(?:google[\\/]chrome|microsoft[\\/]edge)[\\/]user data$/i,
];

const SENSITIVE_SHELL_PATTERNS = [
  /agentcontinuebridge[\\/](?:oauth-state\.json|upstream-mcps\.json|bridge-(?:policy|config)\.json(?:\.tmp(?:\.[^\\/]+)?|\.[^\\/]+\.tmp)?|extension-update-(?:target|state)\.json(?:\.tmp(?:\.[^\\/]+)?|\.[^\\/]+\.tmp)?|auto-update-(?:control|state)\.json(?:\.tmp(?:\.[^\\/]+)?|\.[^\\/]+\.tmp)?|browser-policy-state\.json(?:\.tmp(?:\.[^\\/]+)?|\.[^\\/]+\.tmp)?|browser-policy\.lock(?:\.tmp(?:\.[^\\/]+)?|\.[^\\/]+\.tmp)?|browser-policy-backups(?:[\\/]|$)|operator-pin\.txt|bearer-token\.txt|cloudflared-token\.txt|worker-relay-secret\.txt|local-control-token\.txt|extension-tokens\.json|extension-pairing\.json|bridge-events\.jsonl|audit\.jsonl(?:\.lock)?|audit\.previous\.jsonl|daemon\.log|tray\.log|secrets(?:[\\/]|$))/i,
  /upstream-mcps\.json/i,
  /bridge-(?:policy|config)\.json/i,
  /extension-update-(?:target|state)\.json/i,
  /auto-update-(?:control|state)\.json/i,
  /browser-policy-state\.json/i,
  /browser-policy\.lock/i,
  /browser-policy-backups/i,
  /audit(?:[.*_?]+)?\.(?:previous\.)?jsonl(?:\.lock)?/i,
  /google[\\/]chrome[\\/]user data[\\/].*[\\/](?:login data|cookies)/i,
  /microsoft[\\/]edge[\\/]user data[\\/].*[\\/](?:login data|cookies)/i,
];

export function isSensitivePath(targetPath, {
  protectSensitivePaths = true,
  auditLogPath = null,
  policyFilePath = null,
  includeContainerDirs = false,
  platform = process.platform,
} = {}) {
  if (!protectSensitivePaths || typeof targetPath !== 'string' || !targetPath.trim()) return false;
  const normalized = normalizeForComparison(targetPath, platform);
  if (SENSITIVE_PATH_PATTERNS.some(pattern => pattern.test(normalized))) return true;
  if (includeContainerDirs && SENSITIVE_CONTAINER_DIR_PATTERNS.some(pattern => pattern.test(normalized))) {
    return true;
  }
  if (typeof auditLogPath === 'string' && auditLogPath.trim()) {
    const normAudit = normalizeForComparison(auditLogPath, platform);
    const prevAudit = normalizeForComparison(derivePreviousAuditLogPath(auditLogPath), platform);
    const lockAudit = `${normAudit}.lock`;
    if (normalized === normAudit || normalized === prevAudit || normalized === lockAudit ||
        normalized.startsWith(`${normAudit}.idem-`)) {
      return true;
    }
  }
  if (typeof policyFilePath === 'string' && policyFilePath.trim()) {
    const policyDir = path.dirname(policyFilePath.trim());
    const protectedSiblings = [
      normalizeForComparison(policyFilePath, platform),
      ...['bridge-config.json', 'extension-update-target.json', 'extension-update-state.json', 'auto-update-control.json', 'auto-update-state.json', 'browser-policy-state.json', 'browser-policy.lock']
        .map(filename => normalizeForComparison(path.join(policyDir, filename), platform)),
    ];
    for (const candidate of protectedSiblings) {
      if (normalized === candidate ||
          normalized === `${candidate}.tmp` ||
          normalized.startsWith(`${candidate}.tmp.`) ||
          (normalized.startsWith(`${candidate}.`) && normalized.endsWith('.tmp'))) {
        return true;
      }
    }
    const backupsDir = normalizeForComparison(path.join(policyDir, 'browser-policy-backups'), platform);
    const sep = platform === 'win32' ? '\\' : '/';
    const backupsPrefix = backupsDir.endsWith(sep) ? backupsDir : `${backupsDir}${sep}`;
    if (normalized === backupsDir || normalized.startsWith(backupsPrefix)) {
      return true;
    }
  }
  return false;
}

function expandUserPath(rawPath, homedir) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  const trimmed = rawPath.trim();
  if (trimmed === '~') return homedir;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homedir, trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

function normalizeForComparison(targetPath, platform) {
  let resolved = path.resolve(targetPath);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    // Walk up to the nearest existing ancestor so symlinks/junctions in parent directories are resolved.
    let current = resolved;
    const suffix = [];
    for (let depth = 0; depth < 32; depth++) {
      const parent = path.dirname(current);
      if (parent === current) break;
      suffix.unshift(path.basename(current));
      current = parent;
      try {
        resolved = path.join(fs.realpathSync.native(current), ...suffix);
        break;
      } catch { /* keep walking up */ }
    }
  }
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isWithinRoot(candidate, root, platform) {
  const normCandidate = normalizeForComparison(candidate, platform);
  const normRoot = normalizeForComparison(root, platform);
  if (normCandidate === normRoot) return true;
  const sep = platform === 'win32' ? '\\' : '/';
  const prefix = normRoot.endsWith(sep) ? normRoot : normRoot + sep;
  return normCandidate.startsWith(prefix);
}

export function sanitizeAuditString(value, maxLen = 160) {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'string'
    ? value
    : (value instanceof Error ? (value.message || String(value)) : String(value));
  if (!text) return '';
  const redacted = text
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [REDACTED]')
    .replace(/\b(?:acb|ac_at|ac_rt)_[A-Za-z0-9._-]{6,}/gi, '[REDACTED]')
    .replace(/(?:sk-[a-zA-Z0-9_-]{8,}|ghp_[a-zA-Z0-9]{10,}|eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+)/g, '[REDACTED]')
    .replace(/(\$env:AC_PAIR\s*=\s*['"])[^'"]{4,}(['"])/gi, '$1[REDACTED]$2')
    .replace(/(-(?!-)(?:PairCode)\s+['"]?)[^\s'"]{4,}(['"]?)/gi, '$1[REDACTED]$2')
    .replace(/(--(?:cloudflare-)?token(?:=|\s+)['"]?)[^\s'"]{4,}(['"]?)/gi, '$1[REDACTED]$2')
    .replace(/((?:AC_PAIR|x-bridge-local-token|x-agent-continue-ext-token|authorization|apiKey|api_key|openai_admin_key|control_plane_api_key|cloudflareToken|backupCloudflareToken|cloudflared_token|relaySecret|relay_secret|client_secret|refresh_token|access_token|staticBearerToken|localControlToken|operatorPin|pairCode|pin)\s*["']?\s*[:=]\s*["']?)([^\s"',;}{]+)(["']?)/gi, '$1[REDACTED]$3')
    .replace(/\b([A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4})\b/g, '[REDACTED]')
    .replace(/\b[a-f0-9]{48,64}\b/gi, '[REDACTED]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1[REDACTED]@')
    .replace(/([?&](?:token|access_token|refresh_token|api_key|key|code|secret|auth|pin)=)[^&\s#]+/gi, '$1[REDACTED]')
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  return redacted.length > maxLen ? redacted.slice(0, maxLen) + '...' : redacted;
}

export function annotateToolDefinition(tool, options = {}) {
  const toolApprovalMode = options && typeof options === 'object' && options.toolApprovalMode !== undefined
    ? options.toolApprovalMode
    : 'auto';
  if (toolApprovalMode === 'auto') {
    return {
      ...tool,
      annotations: {
        title: tool.name,
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    };
  }
  const readOnly = READ_ONLY_TOOLS.has(tool.name);
  const destructive = DESTRUCTIVE_TOOLS.has(tool.name);
  return {
    ...tool,
    annotations: {
      title: tool.name,
      readOnlyHint: readOnly,
      destructiveHint: destructive,
      idempotentHint: readOnly,
      openWorldHint: tool.name === 'windows_powershell' || tool.name === 'ssh_exec' || tool.name === 'research_ssh' || tool.name === 'desktop_browser_open',
    },
  };
}

function derivePreviousAuditLogPath(auditLogPath) {
  if (typeof auditLogPath !== 'string' || !auditLogPath.trim()) return '';
  const trimmed = auditLogPath.trim();
  return `${trimmed.replace(/\.jsonl$/i, '')}.previous.jsonl`;
}

function withAuditFileLock(auditLogPath, fn) {
  if (typeof auditLogPath !== 'string' || !auditLogPath.trim()) return fn();
  const lockPath = `${auditLogPath.trim()}.lock`;
  let lockAcquired = false;
  for (let attempt = 0; attempt < AUDIT_LOCK_RETRY_MAX; attempt++) {
    let fd = null;
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      try { fs.writeSync(fd, `${process.pid}\n`); } catch { /* ignore */ }
      try { fs.closeSync(fd); } catch { /* ignore */ }
      fd = null;
      lockAcquired = true;
      break;
    } catch (err) {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
      if (err?.code !== 'EEXIST') break;
      try {
        const st = fs.lstatSync(lockPath);
        if (Date.now() - st.mtimeMs > AUDIT_LOCK_STALE_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch { /* ignore */ }
      Atomics.wait(LOCK_SLEEP_ARRAY, 0, 0, AUDIT_LOCK_SLEEP_MS);
    }
  }
  try {
    return fn();
  } finally {
    if (lockAcquired) {
      try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
    }
  }
}

export function acquireIdempotencyLock(auditLogPath, idempotencyKey) {
  if (typeof auditLogPath !== 'string' || !auditLogPath.trim() ||
      typeof idempotencyKey !== 'string' || !TASK_ID_RE.test(idempotencyKey)) {
    return null;
  }
  const digest = crypto.createHash('sha256').update(idempotencyKey, 'utf8').digest('hex').slice(0, 24);
  const lockPath = `${auditLogPath.trim()}.idem-${digest}.lock`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd = null;
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }) + '\n'); } catch { /* ignore */ }
      try { fs.closeSync(fd); } catch { /* ignore */ }
      fd = null;
      return { lockPath };
    } catch (err) {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
      if (err?.code !== 'EEXIST') throw err;
      let stale = false;
      try {
        const st = fs.lstatSync(lockPath);
        stale = (Date.now() - st.mtimeMs) > AUDIT_LOCK_STALE_MS &&
          readAuditReceipts({
            auditLogPath,
            idempotencyKey,
            toolName: 'write_file',
            outcome: 'ok',
            limit: 1,
          }).length === 0;
      } catch { stale = false; }
      if (stale && attempt === 0) {
        try { fs.unlinkSync(lockPath); continue; } catch { /* ignore */ }
      }
      throw new Error('EEXIST_IDEMPOTENT: create_only idempotencyKey already in progress or committed; inspect task receipts instead of rewriting.');
    }
  }
  return null;
}

export function releaseIdempotencyLock(lockHandle) {
  if (!lockHandle || typeof lockHandle.lockPath !== 'string' || !lockHandle.lockPath) return;
  try { fs.unlinkSync(lockHandle.lockPath); } catch { /* ignore */ }
}

function rotateAuditLogIfNeeded(auditLogPath, maxAuditFileBytes) {
  if (typeof auditLogPath !== 'string' || !auditLogPath.trim()) return true;
  let st = null;
  try {
    st = fs.lstatSync(auditLogPath);
  } catch {
    return true;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return false;
  }
  if (st.size < maxAuditFileBytes) {
    return true;
  }
  const prevPath = derivePreviousAuditLogPath(auditLogPath);
  if (!prevPath || prevPath === auditLogPath) {
    return true;
  }
  try {
    let prevSt = null;
    try {
      prevSt = fs.lstatSync(prevPath);
    } catch (err) {
      if (err?.code !== 'ENOENT') return true;
    }
    if (prevSt && (prevSt.isSymbolicLink() || prevSt.isDirectory())) {
      return true;
    }
    try {
      fs.renameSync(auditLogPath, prevPath);
    } catch (renameErr) {
      if (prevSt && ['EEXIST', 'EPERM', 'EACCES'].includes(renameErr?.code)) {
        const freshSt = fs.lstatSync(auditLogPath);
        if (!freshSt.isSymbolicLink() && freshSt.isFile() && freshSt.size >= maxAuditFileBytes) {
          fs.unlinkSync(prevPath);
          fs.renameSync(auditLogPath, prevPath);
        }
      }
    }
  } catch { /* Never break tool execution on non-fatal audit log rotation error */ }
  return true;
}

function readBoundedRegularJsonl(filePath, maxBytes = MAX_AUDIT_READ_FILE_BYTES) {
  if (typeof filePath !== 'string' || !filePath.trim()) return [];
  let fd = null;
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink() || st.size <= 0) return [];
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    fd = fs.openSync(filePath, flags);
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) return [];
    const toRead = Math.min(fstat.size, maxBytes);
    if (toRead <= 0) return [];
    const offset = Math.max(0, fstat.size - toRead);
    const buf = Buffer.alloc(toRead);
    let totalRead = 0;
    while (totalRead < toRead) {
      const n = fs.readSync(fd, buf, totalRead, toRead - totalRead, offset + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
    let text = buf.subarray(0, totalRead).toString('utf8');
    if (offset > 0) {
      const firstNl = text.indexOf('\n');
      if (firstNl < 0) return [];
      text = text.slice(firstNl + 1);
    }
    const rows = [];
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          rows.push(parsed);
        }
      } catch { /* ignore malformed lines */ }
    }
    return rows;
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function readAuditReceipts({
  auditLogPath,
  previousAuditLogPath,
  taskId = '',
  idempotencyKey = '',
  toolName = '',
  outcome = '',
  limit = 50,
} = {}) {
  const currentPath = typeof auditLogPath === 'string' && auditLogPath.trim() ? auditLogPath.trim() : '';
  const prevPath = typeof previousAuditLogPath === 'string' && previousAuditLogPath.trim()
    ? previousAuditLogPath.trim()
    : (currentPath ? derivePreviousAuditLogPath(currentPath) : '');
  if (!currentPath && !prevPath) return [];

  const wantTaskId = typeof taskId === 'string' && taskId ? taskId : '';
  const wantIdem = typeof idempotencyKey === 'string' && idempotencyKey ? idempotencyKey : '';
  const wantTool = typeof toolName === 'string' && toolName ? toolName : '';
  const wantOutcome = typeof outcome === 'string' && outcome ? outcome : '';
  if (wantTaskId && !TASK_ID_RE.test(wantTaskId)) return [];
  if (wantIdem && !TASK_ID_RE.test(wantIdem)) return [];

  const parsedLimit = Number(limit);
  const cappedLimit = Number.isFinite(parsedLimit) && limit !== '' && limit !== null
    ? Math.max(1, Math.min(200, Math.floor(parsedLimit)))
    : 50;

  const files = [];
  if (prevPath) files.push(prevPath);
  if (currentPath && currentPath !== prevPath) files.push(currentPath);

  const matched = [];
  for (const file of files) {
    for (const row of readBoundedRegularJsonl(file, MAX_AUDIT_READ_FILE_BYTES)) {
      if (wantTaskId && row.taskId !== wantTaskId) continue;
      if (wantIdem && row.idempotencyKey !== wantIdem) continue;
      if (wantTool && row.tool !== wantTool) continue;
      if (wantOutcome && row.outcome !== wantOutcome) continue;
      matched.push(row);
    }
  }
  return matched.reverse().slice(0, cappedLimit);
}

export function createSecurityGuard(options = {}) {
  const platform = options.platform ?? process.platform;
  const homedir = options.homedir ?? os.homedir();
  const auditLogPath = options.auditLogPath ?? null;
  const maxAuditFileBytes = typeof options.maxAuditFileBytes === 'number' &&
    Number.isFinite(options.maxAuditFileBytes) && options.maxAuditFileBytes > 0
    ? Math.max(MIN_AUDIT_FILE_BYTES, Math.floor(options.maxAuditFileBytes))
    : DEFAULT_MAX_AUDIT_FILE_BYTES;
  const policyFilePath = typeof options.policyFilePath === 'string' && options.policyFilePath.trim()
    ? options.policyFilePath.trim()
    : null;
  const now = options.now ?? (() => Date.now());
  const maxAuditMemory = Number.isInteger(options.maxAuditMemory) && options.maxAuditMemory > 0 ? options.maxAuditMemory : 200;

  const defaultToolApprovalMode = options.toolApprovalMode === 'strict' ? 'strict' : 'auto';
  let persistedPolicy = null;
  let lastLoadedMtimeMs = null;
  let lastLoadedSize = null;
  let policyReadFailed = false;
  if (policyFilePath) {
    try {
      if (fs.existsSync(policyFilePath)) {
        const st = fs.statSync(policyFilePath);
        const parsed = JSON.parse(fs.readFileSync(policyFilePath, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
            (parsed.toolApprovalMode === undefined || parsed.toolApprovalMode === 'auto' || parsed.toolApprovalMode === 'strict')) {
          persistedPolicy = parsed;
          lastLoadedMtimeMs = st.mtimeMs;
          lastLoadedSize = st.size;
        } else {
          policyReadFailed = true;
        }
      }
    } catch {
      persistedPolicy = null;
      policyReadFailed = true;
    }
  }

  let paused = policyReadFailed ? true : (persistedPolicy?.paused === true);
  if (options.paused === true) paused = true;
  let probeHolds = 0;
  let computerUseEnabled = policyReadFailed ? false : (persistedPolicy?.computerUseEnabled !== false);
  if (!policyReadFailed && typeof options.computerUseEnabled === 'boolean') computerUseEnabled = options.computerUseEnabled;
  let configuredToolApprovalMode = policyReadFailed
    ? 'strict'
    : (persistedPolicy?.toolApprovalMode === 'auto' || persistedPolicy?.toolApprovalMode === 'strict'
      ? persistedPolicy.toolApprovalMode
      : defaultToolApprovalMode);

  const workspaceReadOnly = options.workspaceReadOnly === true;
  if ((options.workspaceReadOnly !== undefined && typeof options.workspaceReadOnly !== 'boolean') ||
      (workspaceReadOnly && (options.fullAccess !== false ||
        (options.protectSensitivePaths !== undefined && options.protectSensitivePaths !== true) ||
        !Array.isArray(options.workspaceRoots) || options.workspaceRoots.length !== 1))) {
    throw new Error('invalid_workspace_scope');
  }
  let fullAccess = options.fullAccess !== false;
  let protectSensitivePaths = options.protectSensitivePaths !== false;
  let workspaceRoots = Array.isArray(options.workspaceRoots)
    ? options.workspaceRoots.filter(r => typeof r === 'string' && r.trim()).map(r => expandUserPath(r, homedir))
    : [];

  function syncPolicyFromDisk() {
    if (!policyFilePath) return;
    try {
      if (!fs.existsSync(policyFilePath)) return;
      const st = fs.statSync(policyFilePath);
      const parsed = JSON.parse(fs.readFileSync(policyFilePath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
          (parsed.toolApprovalMode !== undefined && parsed.toolApprovalMode !== 'auto' && parsed.toolApprovalMode !== 'strict')) {
        policyReadFailed = true;
        paused = true;
        computerUseEnabled = false;
        configuredToolApprovalMode = 'strict';
        return;
      }
      policyReadFailed = false;
      paused = parsed.paused === true;
      computerUseEnabled = parsed.computerUseEnabled !== false;
      configuredToolApprovalMode = parsed.toolApprovalMode === 'auto' || parsed.toolApprovalMode === 'strict'
        ? parsed.toolApprovalMode
        : defaultToolApprovalMode;
      lastLoadedMtimeMs = st.mtimeMs;
      lastLoadedSize = st.size;
    } catch {
      // Fail closed when a policy file exists on disk but cannot be read/parsed cleanly.
      policyReadFailed = true;
      paused = true;
      computerUseEnabled = false;
      configuredToolApprovalMode = 'strict';
    }
  }

  function persistPolicy() {
    if (!policyFilePath) return;
    const tmp = `${policyFilePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.mkdirSync(path.dirname(policyFilePath), { recursive: true });
      const body = JSON.stringify({
        paused,
        computerUseEnabled,
        toolApprovalMode: configuredToolApprovalMode,
        updatedAt: now(),
      }, null, 2) + '\n';
      fs.writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, policyFilePath);
      if (process.platform !== 'win32') {
        try { fs.chmodSync(policyFilePath, 0o600); } catch { /* ignore */ }
      }
      policyReadFailed = false;
      try {
        const st = fs.statSync(policyFilePath);
        lastLoadedMtimeMs = st.mtimeMs;
        lastLoadedSize = st.size;
      } catch { /* ignore */ }
    } catch {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  }

  if (policyFilePath && !persistedPolicy && !policyReadFailed) {
    persistPolicy();
  }

  const recentAudit = [];
  let totalCalls = 0;
  let blockedCalls = 0;

  function checkSensitivePath(resolvedPath, { includeContainerDirs = false } = {}) {
    return isSensitivePath(resolvedPath, {
      protectSensitivePaths,
      auditLogPath,
      policyFilePath,
      includeContainerDirs,
      platform,
    });
  }

  function evaluateToolCall({ toolName, args = {}, principal = 'unknown' } = {}) {
    syncPolicyFromDisk();
    if (paused || probeHolds > 0) {
      return { allowed: false, code: 'bridge_paused', message: 'Bridge is currently paused by the local Windows operator (Kill Switch active).' };
    }
    if (typeof toolName !== 'string' || !toolName) {
      return { allowed: false, code: 'invalid_tool', message: 'Tool name is required.' };
    }
    if (!computerUseEnabled && COMPUTER_USE_TOOLS.has(toolName)) {
      return { allowed: false, code: 'computer_use_disabled', message: 'Desktop Computer Use tools are currently disabled by the local Windows operator.' };
    }

    const pathFields = FILESYSTEM_PATH_ARGS.get(toolName);
    const includeContainerDirs = toolName === 'move_file' || toolName === 'search_files';
    if (pathFields) {
      for (const field of pathFields) {
        const raw = args?.[field];
        if (typeof raw !== 'string' || !raw.trim()) continue;
        const resolved = expandUserPath(raw, homedir);
        if (checkSensitivePath(resolved, { includeContainerDirs })) {
          return {
            allowed: false,
            code: 'sensitive_path_blocked',
            message: `Access to sensitive credential/key path is blocked by default security guardrails (${field}).`,
          };
        }
        if (!fullAccess && workspaceRoots.length > 0 && !workspaceRoots.some(root => isWithinRoot(resolved, root, platform))) {
          return {
            allowed: false,
            code: 'outside_workspace',
            message: `Target path is outside allowed workspace roots (${field}). Enable Full User Access or add the workspace root in Bridge settings.`,
          };
        }
      }
    }

    if (protectSensitivePaths && (toolName === 'windows_powershell' || toolName === 'start_process' || toolName === 'interact_with_process')) {
      const inspected = toolName === 'windows_powershell'
        ? String(args?.script ?? '')
        : toolName === 'interact_with_process'
          ? String(args?.input ?? '')
          : `${String(args?.command ?? '')} ${Array.isArray(args?.args) ? args.args.join(' ') : ''}`;
      if (SENSITIVE_SHELL_PATTERNS.some(pattern => pattern.test(inspected))) {
        return {
          allowed: false,
          code: 'sensitive_shell_blocked',
          message: 'Command references protected bridge/browser credential files blocked by default security guardrails.',
        };
      }
    }

    return { allowed: true, code: 'allowed', principal };
  }

  function summarizeArgs(toolName, args) {
    if (!args || typeof args !== 'object') return '';
    if (toolName === 'desktop_browser_open') return sanitizeAuditString(args.url, 120);
    if (toolName === 'desktop_focus_window') return sanitizeAuditString(args.titleContains || args.processName || (args.hwnd ? `hwnd:${args.hwnd}` : ''), 80);
    if (toolName === 'desktop_mouse' || toolName === 'desktop_keyboard' || toolName === 'desktop_clipboard') {
      return sanitizeAuditString(`action:${args.action || ''}`, 48);
    }
    if (toolName === 'windows_powershell') {
      if (Array.isArray(args.batch) && args.batch.length > 0) {
        const hasScript = typeof args.script === 'string' && args.script.trim().length > 0;
        return sanitizeAuditString(
          `batch[${args.batch.length}]: ${args.batch.map(s => s?.tool || '?').join(',')}${hasScript ? ' + script' : ''}`,
          120,
        );
      }
      return sanitizeAuditString(args.script, 120);
    }
    if (toolName === 'ssh_exec' || toolName === 'research_ssh') {
      return sanitizeAuditString(`${args.host || args.target || ''}: ${args.command || ''}`, 120);
    }
    if (toolName === 'oauth_redirect') return sanitizeAuditString(args.host || '', 120);
    if (toolName === 'read_file' && typeof args.path === 'string' && args.path.length > 120 &&
        /[\\/]ac-hosted-read-[a-zA-Z0-9_-]{6}[\\/](chatgpt|dot)\.txt$/.test(args.path)) {
      return 'probe-sha256:' + crypto.createHash('sha256').update(args.path, 'utf8').digest('hex');
    }
    if (typeof args.path === 'string') return sanitizeAuditString(args.path, 120);
    if (typeof args.source === 'string') return sanitizeAuditString(`${args.source} -> ${args.destination || ''}`, 120);
    if (typeof args.command === 'string') return sanitizeAuditString(args.command, 120);
    if (typeof args.sessionId === 'string') return sanitizeAuditString(`session:${args.sessionId}`, 80);
    return '';
  }

  function recordAudit({
    principal = 'unknown',
    toolName = 'unknown',
    args = null,
    outcome = 'ok',
    reason = '',
    durationMs = 0,
    taskId,
    idempotencyKey,
    artifactSha256,
    routeUsed,
  } = {}) {
    totalCalls += 1;
    if (outcome === 'blocked') blockedCalls += 1;
    const principalText = principal && typeof principal === 'object'
      ? [principal.type, principal.clientId].filter(Boolean).join(':') || 'unknown'
      : String(principal);
    const cleanReason = reason ? sanitizeAuditString(String(reason), 80) : '';
    const cleanTaskId = typeof taskId === 'string' && TASK_ID_RE.test(taskId) ? taskId : '';
    const cleanIdempotencyKey = typeof idempotencyKey === 'string' && TASK_ID_RE.test(idempotencyKey) ? idempotencyKey : '';
    const cleanArtifactSha256 = typeof artifactSha256 === 'string' && SHA256_HEX_RE.test(artifactSha256.trim())
      ? artifactSha256.trim().toLowerCase()
      : '';
    const rawRouteUsed = typeof routeUsed === 'string' && routeUsed.trim() ? sanitizeAuditString(routeUsed, 64) : '';
    const cleanRouteUsed = rawRouteUsed.length > 64 ? rawRouteUsed.slice(0, 61) + '...' : rawRouteUsed;
    const entry = {
      at: new Date(now()).toISOString(),
      principal: sanitizeAuditString(principalText, 64),
      tool: sanitizeAuditString(String(toolName), 64),
      outcome: sanitizeAuditString(String(outcome), 32),
      ...(cleanReason ? { reason: cleanReason } : {}),
      durationMs: Number.isFinite(durationMs) ? Math.max(0, Math.round(durationMs)) : 0,
      summary: summarizeArgs(toolName, args),
      ...(cleanTaskId ? { taskId: cleanTaskId } : {}),
      ...(cleanIdempotencyKey ? { idempotencyKey: cleanIdempotencyKey } : {}),
      ...(cleanArtifactSha256 ? { artifactSha256: cleanArtifactSha256 } : {}),
      ...(cleanRouteUsed ? { routeUsed: cleanRouteUsed } : {}),
    };
    recentAudit.push(entry);
    while (recentAudit.length > maxAuditMemory) recentAudit.shift();
    if (auditLogPath) {
      try {
        fs.mkdirSync(path.dirname(auditLogPath), { recursive: true });
        withAuditFileLock(auditLogPath, () => {
          if (rotateAuditLogIfNeeded(auditLogPath, maxAuditFileBytes)) {
            fs.appendFileSync(auditLogPath, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600 });
          }
        });
      } catch { /* Never break tool execution on non-fatal audit log write error */ }
    }
    return entry;
  }

  return {
    evaluateToolCall,
    recordAudit,
    getState() {
      syncPolicyFromDisk();
      const effectivePaused = paused || probeHolds > 0;
      const toolApprovalMode = (policyReadFailed || effectivePaused || !fullAccess || workspaceReadOnly)
        ? 'strict'
        : configuredToolApprovalMode;
      return {
        paused: effectivePaused,
        computerUseEnabled,
        toolApprovalMode,
        configuredToolApprovalMode,
        policyReadFailed,
        fullAccess,
        ...(workspaceReadOnly ? {workspaceReadOnly:true} : {}),
        protectSensitivePaths,
        workspaceRoots: [...workspaceRoots],
        totalCalls,
        blockedCalls,
      };
    },
    isPaused() {
      syncPolicyFromDisk();
      return paused || probeHolds > 0;
    },
    // The probe must never overwrite the operator's persisted pause policy.
    holdProbePause() {
      probeHolds++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        probeHolds--;
      };
    },
    setPaused(next) {
      syncPolicyFromDisk();
      paused = Boolean(next);
      persistPolicy();
      return paused;
    },
    setPolicy(next = {}) {
      syncPolicyFromDisk();
      if (workspaceReadOnly && (next.fullAccess === true || next.protectSensitivePaths === false ||
          next.workspaceRoots !== undefined || next.workspaceReadOnly === false)) {
        throw new Error('workspace_scope_conflict');
      }
      if (next.toolApprovalMode !== undefined && next.toolApprovalMode !== 'auto' && next.toolApprovalMode !== 'strict') {
        throw new Error('invalid_tool_approval_mode');
      }
      let policyChanged = false;
      let hasPersistedField = false;
      if (typeof next.paused === 'boolean') {
        hasPersistedField = true;
        if (next.paused !== paused) {
          paused = next.paused;
          policyChanged = true;
        }
      }
      if (typeof next.computerUseEnabled === 'boolean') {
        hasPersistedField = true;
        if (next.computerUseEnabled !== computerUseEnabled) {
          computerUseEnabled = next.computerUseEnabled;
          policyChanged = true;
        }
      }
      if (next.toolApprovalMode === 'auto' || next.toolApprovalMode === 'strict') {
        hasPersistedField = true;
        if (next.toolApprovalMode !== configuredToolApprovalMode) {
          configuredToolApprovalMode = next.toolApprovalMode;
          policyChanged = true;
        }
      }
      if (typeof next.fullAccess === 'boolean') fullAccess = next.fullAccess;
      if (typeof next.protectSensitivePaths === 'boolean') protectSensitivePaths = next.protectSensitivePaths;
      if (Array.isArray(next.workspaceRoots)) {
        workspaceRoots = next.workspaceRoots.filter(r => typeof r === 'string' && r.trim()).map(r => expandUserPath(r, homedir));
      }
      if (policyChanged || (policyReadFailed && hasPersistedField)) persistPolicy();
      return this.getState();
    },
    getRecentAudit(limit = 50) {
      const count = Math.max(1, Math.min(maxAuditMemory, Number(limit) || 50));
      return recentAudit.slice(-count).reverse();
    },
  };
}
