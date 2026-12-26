#!/usr/bin/env node
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStreamableHttpBridge } from './streamable-http-server.mjs';
import { resolveWorkspaceScope } from '../native/desktop-commander/windows-full-mcp.mjs';
import { detectAvailableTransports, startTunnelSupervisor } from './tunnel-supervisor.mjs';
import { CWS_EXTENSION_ID, DEV_EXTENSION_ID, writePairCodeFile } from './extension-pairing.mjs';
import {
  DEFAULT_OPENAI_PROFILE,
  PINNED_TUNNEL_CLIENT_VERSION,
  checkSetupControlPlane,
  createStartupRegistrationObserver,
  discoverOfficialProfiles,
  inspectOfficialProfile,
  observeProfileHold,
  observeProfileAgreement,
  observeManagedCommand,
  parseSemverTuple,
  parseTunnelClientVersion,
  probeTunnelLoopbackHealth,
  readBridgePausedFailClosed,
  resolveHealthUrlCandidates,
  runOneClickSetupAndHeal,
} from './one-click-engine.mjs';
import { createPublicEndpointManager } from './public-endpoint.mjs';
import {
  DAEMON_LOG_FILENAME,
  INSTALL_LOG_FILENAME,
  appendSanitizedDaemonLog,
  clientReadStep,
  createBridgeEventLog,
  projectInstallationReview,
  readSanitizedLogTail,
} from './bridge-events.mjs';
import { readAuditReceipts, sanitizeAuditString, TASK_ID_RE } from './mcp-security.mjs';
import {
  acquireSingleInstanceFence,
  CURRENT_RELEASE_FILENAME,
  inspectInstalledReleases,
  PREVIOUS_RELEASE_FILENAME,
  pruneInactiveReleases,
  readReleasePointer,
  RELEASE_ID_RE,
  RELEASES_DIRNAME,
} from './release-manager.mjs';
import { collectContinuitySnapshot, createBrowserResourceGovernor } from './continuity-diagnostics.mjs';
import {
  checkLatestReleaseMetadata,
  compareSemver as compareStrictSemver,
  readAutoUpdateControl,
  readAutoUpdateState,
  readExtensionUpdateTarget,
  validateExtensionInstallDir,
  writeExtensionUpdateTarget,
} from './auto-update.mjs';
import {
  UPSTREAM_MCPS_FILENAME,
  buildSpartinaFederationTemplate,
  createUpstreamMcpFederation,
  validateUpstreamConfigObject,
} from './upstream-mcp-federation.mjs';

function defaultDataDir() {
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, 'AgentContinueBridge');
  }
  return path.join(os.homedir(), '.agent-continue-bridge');
}

export const BRIDGE_PORT_FILENAME = 'bridge-port.json';
export const WORKSPACE_READ_ONLY_V1 = true;

export function createTunnelClientStatusProbe({
  detectTransports = detectAvailableTransports,
  parseVersion = parseTunnelClientVersion,
  pinnedVersion = PINNED_TUNNEL_CLIENT_VERSION,
  now = () => Date.now(),
  ttlMs = 5 * 60 * 1000,
} = {}) {
  let cache = { exePath: '', key: '', checkedAt: 0, value: null };
  return function getTunnelClientStatus() {
    const ts = now();
    if (cache.exePath && cache.value && (ts - cache.checkedAt) < ttlMs) {
      try {
        const st = fs.statSync(cache.exePath);
        if (`${cache.exePath}|${st.mtimeMs}|${st.size}` === cache.key) {
          return cache.value;
        }
      } catch { /* binary removed or replaced; fall through to re-detect */ }
    }
    const detected = typeof detectTransports === 'function' ? detectTransports() : null;
    const exePath = typeof detected?.openai?.path === 'string' && detected.openai.path
      ? detected.openai.path
      : null;
    if (!exePath) {
      cache = { exePath: '', key: '', checkedAt: ts, value: null };
      return { installed: false, version: null, pinnedVersion, outdated: null };
    }
    let key = exePath;
    try {
      const st = fs.statSync(exePath);
      key = `${exePath}|${st.mtimeMs}|${st.size}`;
    } catch {
      cache = { exePath: '', key: '', checkedAt: ts, value: null };
      return { installed: false, version: null, pinnedVersion, outdated: null };
    }
    if (cache.key === key && cache.value && (ts - cache.checkedAt) < ttlMs) {
      return cache.value;
    }
    let rawVer = null;
    try { rawVer = parseVersion(exePath); } catch { rawVer = null; }
    const verTuple = parseSemverTuple(rawVer);
    const version = verTuple ? verTuple.join('.') : null;
    const cmp = version ? compareStrictSemver(version, pinnedVersion) : null;
    const value = {
      installed: true,
      version,
      pinnedVersion,
      outdated: cmp === null ? null : cmp < 0,
    };
    cache = { exePath, key, checkedAt: ts, value };
    return value;
  };
}

export function isProcessAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function readLiveBridgePort(dataDir, fallbackPort = 39140) {
  try {
    const target = path.join(dataDir, BRIDGE_PORT_FILENAME);
    const st = fs.lstatSync(target);
    if (!st.isFile() || st.isSymbolicLink()) return fallbackPort;
    const raw = fs.readFileSync(target, 'utf8');
    const parsed = JSON.parse(raw);
    const p = Number(parsed?.port);
    if (!Number.isInteger(p) || p < 1024 || p > 65535) return fallbackPort;
    if (!isProcessAlive(parsed?.pid)) return fallbackPort;
    return p;
  } catch { /* ignore */ }
  return fallbackPort;
}

function writeLiveBridgePort(dataDir, portNum, releaseId = '', supervisorPid = null) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const target = path.join(dataDir, BRIDGE_PORT_FILENAME);
    try {
      if (fs.lstatSync(target).isSymbolicLink()) return;
    } catch { /* target does not exist yet */ }
    const tmp = `${target}.tmp.${process.pid}`;
    const payload = {
      port: portNum,
      pid: process.pid,
      updatedAt: new Date().toISOString(),
      ...(releaseId ? { releaseId } : {}),
      ...(Number.isInteger(supervisorPid) && supervisorPid > 0 ? { supervisorPid } : {}),
    };
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, target);
  } catch { /* ignore */ }
}

function clearLiveBridgePortIfOwned(dataDir) {
  try {
    const target = path.join(dataDir, BRIDGE_PORT_FILENAME);
    const st = fs.lstatSync(target);
    if (!st.isFile() || st.isSymbolicLink()) return;
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
    if (Number(parsed?.pid) === process.pid) {
      fs.unlinkSync(target);
    }
  } catch { /* ignore */ }
}

const BROWSER_POLICY_SUBCOMMANDS = new Set(['status', 'plan', 'apply', 'rollback', 'help']);
const BROWSER_POLICY_PRESETS_SET = new Set(['balanced', 'strict', 'unattended']);
const BROWSER_POLICY_SNAPSHOT_RE = /^\d{13}-[a-f0-9]{12}$/;
const BROWSER_POLICY_USAGE = [
  'Usage: windows-bridge-cli.mjs browser-policy <status|plan|apply|rollback> [options]',
  '  status                         Show detected browsers, HKCU summary, conflicts, and backups (read-only).',
  '  plan [options]                 Preview policy diff without mutating registry or Firefox user.js.',
  '  apply [options] [--confirm]    Preview diff; mutates only when --confirm is provided.',
  '  rollback [--snapshot <id>] [--confirm]',
  '                                 Preview rollback; restores snapshot only when --confirm is provided.',
  'Options:',
  '  --preset <balanced|strict|unattended>',
  '  --limit-mb <1024..32768>       Override Chromium TotalMemoryLimitMb.',
  '  --disable-hw-accel             Disable browser GPU hardware acceleration.',
  '  --exclude-ai-sites             Exempt chatgpt.com, gemini.google.com, claude.ai from tab discard.',
  '  --confirm                      Apply or roll back changes (creates/uses backup snapshot).',
  '  --snapshot <id>                Select a specific backup snapshot ID for rollback.',
  '  --json                         Output structured JSON (zero raw OS paths).',
  'Note: CLI browser-policy apply runs in-process, ignores --port, and readBridgePausedFailClosed',
  '      inspects bridge-policy.json on disk (cannot observe a running daemon\'s transient in-memory probeHolds > 0).',
].join('\n');

function stripBrowserPolicyPaths(value) {
  if (Array.isArray(value)) return value.map(stripBrowserPolicyPaths);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (key === 'executablePath') continue;
    out[key] = stripBrowserPolicyPaths(val);
  }
  return out;
}

function formatBrowserPolicyStatusText(status) {
  if (!status?.supported) {
    return `Browser Resource Governor: unsupported (${sanitizeAuditString(status?.reason || 'unavailable', 48)})`;
  }
  const lines = [];
  const browsers = Array.isArray(status.browsers) ? status.browsers : [];
  const installed = browsers.filter(b => b?.installed).map(b => `${b.family}/${b.channel}`);
  lines.push(`Browser Resource Governor: supported`);
  lines.push(`Installed browsers (${installed.length}): ${installed.length ? installed.join(', ') : 'none'}`);
  const edgeLimit = status.hkcuSummary?.edge?.TotalMemoryLimitMb;
  const chromeLimit = status.hkcuSummary?.chrome?.TotalMemoryLimitMb;
  lines.push(`HKCU TotalMemoryLimitMb: edge=${edgeLimit ?? 'unset'}, chrome=${chromeLimit ?? 'unset'}`);
  const conflicts = status.conflicts || {};
  const flags = [
    conflicts.smartTrimAggressive ? 'smartTrimAggressive' : '',
    conflicts.foregroundBoostRealtime ? 'foregroundBoostRealtime' : '',
    conflicts.dualOptimizerConflict ? 'dualOptimizerConflict' : '',
  ].filter(Boolean);
  lines.push(`Optimizer conflicts: ${flags.length ? flags.join(', ') : 'none'}`);
  if (status.lastApplied?.snapshotId) {
    lines.push(`Last applied: ${status.lastApplied.snapshotId} (${status.lastApplied.preset || 'custom'})`);
  }
  const snapCount = Array.isArray(status.snapshots) ? status.snapshots.length : 0;
  lines.push(`Backup snapshots: ${snapCount}`);
  if (Array.isArray(status.caveats)) {
    for (const caveat of status.caveats) {
      if (typeof caveat === 'string' && caveat.trim()) lines.push(`Note: ${caveat.trim()}`);
    }
  }
  return lines.join('\n');
}

function formatBrowserPolicyPlanText(plan, { confirmationRequired = false } = {}) {
  const lines = [];
  lines.push(`Preset: ${plan.preset || 'custom'} (limitMb=${plan.overrides?.limitMb ?? plan.limitMb ?? 'default'})`);
  const changes = Array.isArray(plan.changes) ? plan.changes : [];
  lines.push(`Planned changes (${changes.length}):`);
  for (const ch of changes) {
    lines.push(`  - [${ch.target || ch.scope || 'policy'}] ${ch.key || ch.name || 'entry'}: ${JSON.stringify(ch.before ?? null)} -> ${JSON.stringify(ch.after ?? null)}`);
  }
  if (Array.isArray(plan.warnings) && plan.warnings.length) {
    lines.push(`Warnings: ${plan.warnings.join(', ')}`);
  }
  if (Array.isArray(plan.caveats)) {
    for (const caveat of plan.caveats) {
      if (typeof caveat === 'string' && caveat.trim()) lines.push(`Note: ${caveat.trim()}`);
    }
  }
  if (confirmationRequired) {
    lines.push('Confirmation required: no changes were made. Re-run with --confirm to apply.');
  }
  return lines.join('\n');
}

export function parseBridgeCliArgs(argv) {
  const args = [...argv];
  const command = args[0] && !args[0].startsWith('--') ? args.shift() : 'start';
  const subcommand = (command === 'federation' || command === 'browser-policy')
    ? (args[0] && !args[0].startsWith('--') && args[0] !== '-h' ? args.shift() : 'status')
    : '';
  const opts = {
    command,
    subcommand,
    port: 39140,
    portExplicit: false,
    host: '127.0.0.1',
    mode: 'openai',
    modeExplicit: false,
    dataDir: defaultDataDir(),
    publicBaseUrl: '',
    cloudflareToken: '',
    openaiProfile: DEFAULT_OPENAI_PROFILE,
    profileExplicit: false,
    tunnelId: '',
    apiKey: '',
    pairCodeFile: '',
    allowDownload: true,
    skipPersistence: false,
    workspaceRoots: [],
    fullAccess: true,
    protectSensitivePaths: true,
    paused: false,
    limit: 50,
    json: false,
    taskId: '',
    idempotencyKey: '',
    dryRun: false,
    minAgeHours: 24,
    sshConfigPath: '',
    colabReceiptPath: '',
    reconcileLogPath: '',
    endpointUrl: '',
    openBatchPair: false,
    upstream: '',
    preset: '',
    configPath: '',
    toolApprovalMode: '',
    computerUse: '',
    setDir: '',
    clearDir: false,
    limitMb: null,
    disableHwAccel: false,
    excludeAiSites: false,
    confirm: false,
    snapshot: '',
    help: false,
  };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--port' || flag.startsWith('--port=')) {
      opts.port = Number(flag === '--port' ? args[++i] : flag.slice('--port='.length));
      opts.portExplicit = true;
    }
    else if (flag === '--host') opts.host = String(args[++i] || '127.0.0.1');
    else if (flag === '--mode' || flag.startsWith('--mode=')) {
      opts.mode = flag === '--mode' ? String(args[++i] ?? '') : flag.slice('--mode='.length);
      opts.modeExplicit = true;
    }
    else if (flag === '--data-dir') opts.dataDir = path.resolve(String(args[++i] || opts.dataDir));
    else if (flag === '--public-url') opts.publicBaseUrl = String(args[++i] || '');
    else if (flag === '--cloudflare-token') opts.cloudflareToken = String(args[++i] || '');
    else if (flag === '--openai-profile' || flag === '--profile' ||
             flag.startsWith('--openai-profile=') || flag.startsWith('--profile=')) {
      opts.openaiProfile = flag.includes('=') ? flag.slice(flag.indexOf('=') + 1) : String(args[++i] ?? '');
      opts.profileExplicit = true;
    }
    else if (flag === '--tunnel-id') opts.tunnelId = String(args[++i] || '');
    else if (flag === '--api-key') opts.apiKey = String(args[++i] || '');
    else if (flag === '--pair-code-file') opts.pairCodeFile = String(args[++i] || '');
    else if (flag === '--no-download') opts.allowDownload = false;
    else if (flag === '--skip-persistence') opts.skipPersistence = true;
    else if (flag === '--workspace') {
      const root = args[++i];
      if (!root?.trim() || root.startsWith('--')) throw new Error('workspace_path_required');
      opts.workspaceRoots.push(path.resolve(root));
    }
    else if (flag === '--workspace-only' || flag === '--full-access') {
      if (flag === '--full-access') opts.requestedFullAccess = true;
      opts.fullAccess = flag === '--full-access';
      opts.accessExplicit = true;
    }
    else if (flag === '--workspace-read-only') opts.workspaceReadOnly = true;
    else if (flag === '--disable-sensitive-guard') opts.protectSensitivePaths = false;
    else if (flag === '--paused') opts.paused = true;
    else if (flag === '--limit') opts.limit = Math.max(1, Math.min(300, Number(args[++i]) || 50));
    else if (flag === '--json') opts.json = true;
    else if (flag === '--task-id' || flag.startsWith('--task-id=')) {
      opts.taskId = flag === '--task-id' ? String(args[++i] || '') : flag.slice('--task-id='.length);
    }
    else if (flag === '--idempotency-key' || flag.startsWith('--idempotency-key=')) {
      opts.idempotencyKey = flag === '--idempotency-key' ? String(args[++i] || '') : flag.slice('--idempotency-key='.length);
    }
    else if (flag === '--dry-run') opts.dryRun = true;
    else if (flag === '--min-age-hours' || flag.startsWith('--min-age-hours=')) {
      opts.minAgeHours = Number(flag === '--min-age-hours' ? args[++i] : flag.slice('--min-age-hours='.length));
    }
    else if (flag === '--ssh-config' || flag.startsWith('--ssh-config=')) {
      opts.sshConfigPath = flag === '--ssh-config' ? String(args[++i] || '') : flag.slice('--ssh-config='.length);
    }
    else if (flag === '--colab-receipt' || flag.startsWith('--colab-receipt=')) {
      opts.colabReceiptPath = flag === '--colab-receipt' ? String(args[++i] || '') : flag.slice('--colab-receipt='.length);
    }
    else if (flag === '--reconcile-log' || flag.startsWith('--reconcile-log=')) {
      opts.reconcileLogPath = flag === '--reconcile-log' ? String(args[++i] || '') : flag.slice('--reconcile-log='.length);
    }
    else if (flag === '--endpoint-url' || flag.startsWith('--endpoint-url=')) {
      opts.endpointUrl = flag === '--endpoint-url' ? String(args[++i] || '') : flag.slice('--endpoint-url='.length);
    }
    else if (flag === '--open-batch-pair') opts.openBatchPair = true;
    else if (flag === '--upstream' || flag.startsWith('--upstream=')) {
      opts.upstream = flag === '--upstream' ? String(args[++i] ?? '') : flag.slice('--upstream='.length);
    }
    else if (flag === '--preset' || flag.startsWith('--preset=')) {
      const rawPreset = flag === '--preset' ? args[++i] : flag.slice('--preset='.length);
      if (command === 'browser-policy') {
        if (typeof rawPreset !== 'string' || !BROWSER_POLICY_PRESETS_SET.has(rawPreset)) {
          throw new Error('invalid_preset');
        }
        opts.preset = rawPreset;
      } else {
        opts.preset = String(rawPreset ?? '');
      }
    }
    else if (command === 'browser-policy' && (flag === '--limit-mb' || flag.startsWith('--limit-mb='))) {
      const rawLimit = flag === '--limit-mb' ? args[++i] : flag.slice('--limit-mb='.length);
      if (typeof rawLimit !== 'string' || !/^\d+$/.test(rawLimit)) {
        throw new Error('invalid_limit_mb');
      }
      const parsedLimit = Number(rawLimit);
      if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1024 || parsedLimit > 32768) {
        throw new Error('invalid_limit_mb');
      }
      opts.limitMb = parsedLimit;
    }
    else if (command === 'browser-policy' && flag === '--disable-hw-accel') {
      opts.disableHwAccel = true;
    }
    else if (command === 'browser-policy' && flag === '--exclude-ai-sites') {
      opts.excludeAiSites = true;
    }
    else if (command === 'browser-policy' && flag === '--confirm') {
      opts.confirm = true;
    }
    else if (command === 'browser-policy' && (flag === '--snapshot' || flag.startsWith('--snapshot='))) {
      const rawSnapshot = flag === '--snapshot' ? args[++i] : flag.slice('--snapshot='.length);
      if (typeof rawSnapshot !== 'string' || !BROWSER_POLICY_SNAPSHOT_RE.test(rawSnapshot)) {
        throw new Error('invalid_snapshot_id');
      }
      opts.snapshot = rawSnapshot;
    }
    else if (command === 'browser-policy' && (flag === '--help' || flag === '-h')) {
      opts.help = true;
    }
    else if (flag === '--config' || flag.startsWith('--config=')) {
      opts.configPath = flag === '--config' ? String(args[++i] ?? '') : flag.slice('--config='.length);
    }
    else if (flag === '--tool-approval' || flag.startsWith('--tool-approval=')) {
      opts.toolApprovalMode = flag === '--tool-approval' ? String(args[++i] ?? '') : flag.slice('--tool-approval='.length);
    }
    else if (flag === '--computer-use' || flag.startsWith('--computer-use=')) {
      opts.computerUse = flag === '--computer-use' ? String(args[++i] ?? '') : flag.slice('--computer-use='.length);
    }
    else if (flag === '--set' || flag.startsWith('--set=')) {
      opts.setDir = flag === '--set' ? String(args[++i] ?? '') : flag.slice('--set='.length);
    }
    else if (flag === '--clear') {
      opts.clearDir = true;
    }
    else if (command === 'review-install' && flag === '--summary') {
      opts.summary = args[i+1] === 'zh' ? 'zh' : 'en';
      if (['zh','en'].includes(args[i+1])) i++;
    }
  }
  if (command === 'browser-policy' && !opts.help && !BROWSER_POLICY_SUBCOMMANDS.has(subcommand)) {
    throw new Error('invalid_browser_policy_subcommand');
  }
  return opts;
}

export function resolveStartupConnection(opts, saved) {
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('invalid_bridge_config');
  const port = opts.portExplicit || saved.port === undefined ? opts.port : saved.port;
  const openaiProfile = opts.profileExplicit || saved.openaiProfile === undefined
    ? opts.openaiProfile : saved.openaiProfile;
  let mode = opts.mode;
  if (!opts.modeExplicit || mode === 'auto') {
    mode = saved.mode === undefined || saved.mode === 'auto' ? 'openai' : saved.mode;
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid_bridge_port');
  if (typeof openaiProfile !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,48}$/i.test(openaiProfile)) {
    throw new Error('invalid_profile_alias');
  }
  if (!['local', 'openai', 'tailscale', 'cloudflare'].includes(mode)) throw new Error('invalid_bridge_mode');
  // A bare start must not newly enable a public provider. Existing explicit auto still opts in.
  if (!opts.modeExplicit && (mode === 'tailscale' || mode === 'cloudflare')) {
    throw new Error('explicit_bridge_mode_required');
  }
  return { port, mode, openaiProfile };
}

export function resolveStartupScope(opts, saved) {
  if (!saved || typeof saved !== 'object' || Array.isArray(saved) ||
      (saved.fullAccess !== undefined && typeof saved.fullAccess !== 'boolean')) {
    throw new Error('invalid_bridge_config');
  }
  const workspaceRoots = opts.workspaceRoots.length ? opts.workspaceRoots :
    (saved.workspaceRoots === undefined ? [] : saved.workspaceRoots);
  if (!Array.isArray(workspaceRoots)) throw new Error('invalid_workspace_scope');
  if (saved.workspaceReadOnly !== undefined && typeof saved.workspaceReadOnly !== 'boolean') {
    throw new Error('invalid_workspace_scope');
  }
  if (saved.workspaceReadOnly || opts.workspaceReadOnly) {
    // This is a first installation or a restart, never an automatic change to a previous grant.
    const scope = {fullAccess:false, workspaceRoots, workspaceReadOnly:true};
    if (opts.requestedFullAccess || !opts.protectSensitivePaths ||
        resolveWorkspaceScope(scope,opts.dataDir).roots.length !== 1 ||
        (Object.keys(saved).length && (saved.workspaceReadOnly !== true || saved.fullAccess !== false ||
          (saved.protectSensitivePaths !== undefined && saved.protectSensitivePaths !== true) ||
          !Array.isArray(saved.workspaceRoots) ||
          saved.workspaceRoots.length !== 1 || saved.workspaceRoots[0] !== workspaceRoots[0]))) {
      throw new Error('workspace_scope_conflict');
    }
    return scope;
  }
  // A saved directory without an access flag must not become unrestricted on restart.
  const fullAccess = opts.accessExplicit ? opts.fullAccess :
    (opts.workspaceRoots.length ? false : (saved.fullAccess ?? (workspaceRoots.length === 0)));
  if ((!fullAccess && !workspaceRoots.length) ||
      workspaceRoots.some(root => typeof root !== 'string' || !path.isAbsolute(root) || root.includes('\0'))) {
    throw new Error('invalid_workspace_scope');
  }
  return { fullAccess, workspaceRoots };
}

// Compare the reported configuration, not filesystem reachability or tool authorization.
export function workspaceSnapshot(security, expected = []) {
  const roots = security?.workspaceRoots;
  const valid = Array.isArray(roots) && roots.every(root =>
    typeof root === 'string' && path.isAbsolute(root) && !root.includes('\0'));
  const flag = security?.workspaceReadOnly;
  const mode = (flag !== undefined && typeof flag !== 'boolean') ||
    (flag && (security?.fullAccess !== false || !valid || roots.length !== 1 ||
      (security.protectSensitivePaths !== undefined && security.protectSensitivePaths !== true)))
    ? 'unconfirmed' : security?.fullAccess === true ? 'full-access' :
    security?.fullAccess === false && valid && roots.length ? 'restricted' : 'unconfirmed';
  const actual = mode === 'restricted' ? new Set(roots.map(root => path.resolve(root))) : null;
  const wanted = new Set(expected.map(root => path.resolve(root)));
  return { mode, ...(flag === true ? {workspaceReadOnly:true} : {}), rootCount: valid ? roots.length : null,
    matchesRequested: wanted.size === 0 ? null : actual !== null && actual.size === wanted.size &&
      [...wanted].every(root => actual.has(root)) };
}

// Scope evidence only. Even an exact match is not a client receipt.
export function workspaceCheck(current, startup, requireReadOnly = false) {
  if ([current, startup].some(s => s?.mode === 'full-access')) return 'unrestricted';
  if ([current, startup].some(s => s?.mode !== 'restricted')) return 'unconfirmed';
  if (current.workspaceReadOnly !== startup.workspaceReadOnly) return 'mismatch';
  if (requireReadOnly && current.workspaceReadOnly !== true) return 'mismatch';
  if ([current, startup].some(s => s.matchesRequested === false)) return 'mismatch';
  return current.matchesRequested === true && startup.matchesRequested === true
    ? 'matched' : 'request-required';
}

export function persistStartupConfig(file, config, io = fs) {
  const tmp = file + '.' + process.pid + '.' + crypto.randomUUID() + '.tmp';
  let created = false;
  try {
    const fd = io.openSync(tmp, 'wx', 0o600);
    created = true;
    try {
      io.writeFileSync(fd, JSON.stringify(config, null, 2) + '\n', 'utf8');
      io.fsyncSync(fd);
    } finally {
      io.closeSync(fd);
    }
    io.renameSync(tmp, file);
  } catch {
    if (created) {
      try { io.unlinkSync(tmp); } catch { /* preserve the original failure */ }
    }
    throw new Error('bridge_config_save_failed');
  }
}

function readStartupConfig(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error('invalid_bridge_config');
  }
}

// A status probe's --workspace must not override what a plain login launch would load.
export function defaultStartupWorkspace(file, expected) {
  try {
    const options = parseBridgeCliArgs(['--data-dir', path.dirname(file)]);
    return workspaceSnapshot(resolveStartupScope(options, readStartupConfig(file)), expected);
  } catch {
    return workspaceSnapshot(null, expected);
  }
}

async function localControlRequest(dataDir, port, method, apiPath, bodyObj = null, timeoutMs = 0) {
  const tokenFile = path.join(dataDir, 'local-control-token.txt');
  const token = fs.readFileSync(tokenFile, 'utf8').trim();
  const headers = { 'X-Bridge-Local-Token': token, Connection: 'close' };
  let body;
  if (bodyObj !== null) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(bodyObj);
  }
  const identity = apiPath === '/api/runtime-identity';
  const timeout = identity ? 2000 : timeoutMs;
  const res = await fetch(`http://127.0.0.1:${port}${apiPath}`, { method, headers, body,
    redirect: 'error', ...(timeout ? {signal:AbortSignal.timeout(timeout)} : {}) });
  if (apiPath === '/api/one-click' && !res.ok) {
    await res.body?.cancel().catch(() => {});
    throw Object.assign(new Error('one_click_http_error'), {status:res.status});
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data?.error || `HTTP ${res.status}`), { status: res.status, data });
  return data;
}

async function dispatchOneClick(opts, controlPort, configFile) {
  const {dataDir, tunnelId, apiKey, allowDownload, skipPersistence} = opts;
  const settings = {tunnelId, apiKey, allowDownload, skipPersistence};
  const requested = resolveStartupConnection(opts, {});
  try {
    const reply = await localControlRequest(dataDir, controlPort, 'POST', '/api/one-click', {
      ...settings, profile: opts.profileExplicit ? requested.openaiProfile : undefined,
    }, 120000);
    if (typeof reply?.ok !== 'boolean') throw new Error('one_click_result_unknown');
    return reply;
  } catch (error) {
    if (error.status === 409) throw new Error('one_click_already_running');
    if (error.status === 423) throw new Error('bridge_paused');
    if (error.status >= 400 && error.status < 500 && error.status !== 408) throw new Error('one_click_rejected');
    // Never retry an operation that might have reached the daemon.
    const noTokenFile = error.code === 'ENOENT' && error.syscall === 'open' &&
      error.path === path.join(dataDir, 'local-control-token.txt');
    const refused = error.cause?.code === 'ECONNREFUSED' && error.cause.syscall === 'connect' &&
      error.cause.address === '127.0.0.1' && error.cause.port === controlPort;
    if (!noTokenFile && !refused) throw new Error('one_click_result_unknown');
  }

  const fence = await acquireSingleInstanceFence({dataDir, scope:'daemon'});
  if (!fence.acquired) throw new Error('one_click_daemon_unavailable');
  try {
    if (readLiveBridgePort(dataDir, null) !== null) throw new Error('one_click_daemon_unavailable');
    const {port, mode, openaiProfile} = resolveStartupConnection(opts, readStartupConfig(configFile));
    return await runOneClickSetupAndHeal({...settings, dataDir, port, mode, profile:openaiProfile});
  } finally {
    await fence.release();
  }
}

export async function observeLocalBridge(dataDir, port) {
  return observeBridgeIdentity(dataDir, port, 'local');
}

// Only for preserving the live rollback target during next-start selection.
// Never use this observation as an idle or handoff authorization.
export async function observeOpenAIRelease(dataDir, port) {
  const result = await observeBridgeIdentity(dataDir, port, 'openai');
  if (result.state !== 'Authenticated' || !/^\d+\.\d+\.\d+-[a-f0-9]{12}$/.test(result.releaseId)) {
    return {state:'Unknown'};
  }
  return {...result, state:'ReleaseObserved'};
}

// Only supplement legacy status for display; never use this fallback for handoff.
export async function withLegacyRelease(status, dataDir, port, observe = observeOpenAIRelease) {
  if (status.tunnelMode !== 'openai' || status.security?.paused !== false ||
      status.runningReleaseId != null) return status;
  const identity = await observe(dataDir, port);
  if (identity.state !== 'ReleaseObserved' || identity.port !== port ||
      (status.pid != null && status.pid !== identity.pid)) return status;
  return { ...status, runningReleaseId: identity.releaseId };
}

async function observeBridgeIdentity(dataDir, port, mode) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return {state:'Unknown'};
  try {
    const data = await localControlRequest(dataDir, port, 'GET', '/api/runtime-identity');
    if (data.ok === true && data.mode === mode && data.port === port &&
        data.dataDir === path.resolve(dataDir) && Number.isInteger(data.pid) && data.pid > 0 &&
        typeof data.releaseId === 'string' && data.releaseId) {
      return {state:'Authenticated', pid:data.pid, port, releaseId:data.releaseId};
    }
  } catch { /* A paused, missing or unverified listener cannot authorize a handoff. */ }
  return {state:'Unknown'};
}

// Legacy supervisors report HTTP readiness even while the control poll is stuck.
// Supplement negative evidence only; never promote a setup receipt to live health.
export async function withLegacyPollCheck(status, probe = probeTunnelLoopbackHealth, check = checkSetupControlPlane) {
  const h = status.tunnelHealth;
  if (status.tunnelMode !== 'openai' || status.security?.paused !== false ||
      !h?.ready || h.paused || h.ambiguous || !Number.isSafeInteger(h.checkedAt) ||
      h.checkedAt <= 0 || h.checkedAt > Date.now() || h.pollOverdue != null || h.pollRetrying != null ||
      typeof h.profile !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(h.profile)) return status;
  try {
    const profile = inspectOfficialProfile({ profile: h.profile });
    const live = await probe(resolveHealthUrlCandidates(h.profile, profile.healthUrlFile));
    if (!live.ready) return status;
    const result = await check(live);
    if (!result.pollOverdue && !result.pollRetrying) return status;
    return { ...status, tunnelHealth: { ...h, ready: false, healthy: false,
      pollOverdue: result.pollOverdue, pollRetrying: result.pollRetrying, mcpState: 'not_observed' } };
  } catch { return status; }
}

export function observeOfficialHold(status, readHold = observeProfileHold) {
  if (status.tunnelMode !== 'openai') return null;
  const alias = status.tunnelHealth?.profile;
  return alias ? readHold(alias) : 'unknown';
}

export function bridgeRuntimeSnapshot(status, now = Date.now(), selectedId = null, hold = null) {
  const health = status.tunnelHealth;
  const at = health?.checkedAt;
  const observed = Number.isSafeInteger(at) && at > 0 && at <= now;
  // Match the supervisor's 30s heartbeat plus 5s grace after sleep.
  const stale = observed && now - at > 35000;
  const paused = status.security?.paused === true || health?.paused === true;
  const ambiguous = health?.ambiguous === true;
  const unavailable = hold || health?.profileHold || paused || ambiguous || health?.pollOverdue || health?.pollRetrying;
  const validId = id => typeof id === 'string' && /^\d+\.\d+\.\d+-[a-f0-9]{12}$/.test(id) ? id : null;
  const runningReleaseId = validId(status.runningReleaseId);
  const selectedReleaseId = validId(selectedId);
  return {
    runningReleaseId,
    upgradeBlockers: Array.isArray(status.upgradeBlockers) ? status.upgradeBlockers : null,
    selectedReleaseId,
    releaseMatches: runningReleaseId && selectedReleaseId ? runningReleaseId === selectedReleaseId : null,
    runningVersion: status.version ?? null,
    startupRegistrationVerified: status.startupRegistrationVerified ?? null,
    tunnelObservation: observed ? {
      checkedAt: at,
      ageMs: now - at,
      ...(stale ? { stale: true } : {}),
      paused,
      ambiguous,
      ...(ambiguous && !stale && ['same_profile_multiple', 'unidentified', 'distinct_from_target', 'target_not_seen']
        .includes(health.processScope) ? { processScope: health.processScope } : {}),
      ...(ambiguous ? { sameProfileMultiple: Number.isSafeInteger(health.sameAliasProcessCount)
        && health.sameAliasProcessCount >= 0 ? health.sameAliasProcessCount > 1 : null } : {}),
      pollOverdue: health.pollOverdue ?? null,
      pollRetrying: health.pollRetrying ?? null,
      stdioActivity: health.stdioActivity ?? null,
      stdioObservedAt: health.stdioObservedAt ?? null,
      ready: unavailable ? false : stale ? null : health.ready ?? null,
      reachable: stale ? null : health.reachable ?? null,
      healthy: unavailable ? false : stale ? null : health.healthy ?? null,
      mcpState: unavailable || stale ? 'not_observed' : health.mcpState ?? 'not_observed',
    } : null,
  };
}

export function setupDecision(status, hold, now = Date.now()) {
  if (status.security?.paused || status.paused || status.layers?.L6_revocation?.paused ||
      status.capabilities?.paused) return clientReadStep('bridge-paused');
  if (status.tunnelMode !== 'openai') return clientReadStep('official-not-selected');
  const t = bridgeRuntimeSnapshot(status, now, null, hold).tunnelObservation;
  if ([hold, status.profileHold, status.tunnelHealth?.profileHold].includes('profile_changed')) {
    return clientReadStep('review-profile');
  }
  if (hold === 'unknown' && !status.tunnelHealth?.profile && !status.officialProfile?.valid &&
      !status.profileHold && !status.tunnelHealth?.profileHold && !status.tunnelHealth?.paused) {
    return clientReadStep('check-tunnel');
  }
  if (hold || status.profileHold || status.tunnelHealth?.profileHold || status.tunnelHealth?.paused) return clientReadStep('check-pause');
  if (!t || t.stale) return clientReadStep('refresh-observation');
  if (t.ambiguous) return clientReadStep('resolve-ambiguity');
  if (t.pollOverdue || t.pollRetrying) return clientReadStep('wait-for-poll');
  if (t.ready !== true || t.healthy !== true || t.reachable === false) return clientReadStep('check-tunnel');
  return clientReadStep('verify-client-read');
}

export function setupGuidance(status, hold, now = Date.now()) {
  return setupDecision(status, hold, now).guidance;
}

function allowsClientRead(status) {
  const restricted = status.security?.fullAccess === false && status.security?.workspaceRoots?.length === 1;
  if (!restricted) return false;
  const readOnly = status.security.workspaceReadOnly === true;
  const access = status.workspaceAccess;
  if (access === undefined) return !readOnly; // Legacy scoped Bridge, never evidence of read-only.
  return access?.version === 1 && access.rootCount === 1 && access.canRead === true &&
    access.mode === (readOnly ? 'read-only' : 'read-write') &&
    access.canCreate === !readOnly && access.canOverwrite === !readOnly;
}

function clientProfileMatches(status) {
  const profile = status.officialProfile;
  return profile?.valid === true && Boolean(profile.tunnelId && profile.alias) &&
    profile.alias === status.tunnelHealth?.profile && status.oneClickConflict !== true &&
    (!status.oneClick?.tunnelId || status.oneClick.tunnelId === profile.tunnelId);
}

export function clientReadNextStep(status, hold, scopeCheck, selectedId) {
  const next = setupDecision(status, hold);
  const preflight = status.clientReadPreflight;
  if (preflight?.v === 1 && preflight.code === 'bridge-paused') return clientReadStep('bridge-paused');
  if (next.code !== 'verify-client-read') return next;
  if (status.clientReadCheckSupported !== true || preflight === undefined) return clientReadStep('review-upgrade');
  if (preflight?.v !== 1) return clientReadStep('not-ready');
  if (!Number.isSafeInteger(preflight.observedAt) || preflight.observedAt <= 0 ||
      preflight.observedAt > Date.now() || Date.now() - preflight.observedAt > 35000) return clientReadStep('refresh-observation');
  if (preflight.code !== 'verify-client-read') return clientReadStep(preflight.code);
  if (!clientProfileMatches(status)) return clientReadStep('review-profile');
  if (scopeCheck === 'mismatch' || !allowsClientRead(status)) return clientReadStep('review-workspace');
  if (bridgeRuntimeSnapshot(status, Date.now(), selectedId).releaseMatches !== true) return clientReadStep('review-upgrade');
  if (scopeCheck === 'request-required') return {code:'review-workspace',guidance:
    'No target directory was supplied for comparison. Use status --workspace <directory> to check your intended workspace.'};
  if (scopeCheck !== 'matched') return clientReadStep('review-workspace');
  return next;
}

// Detect a rollback/reselect even if the final version and directory look identical.
function clientReadGeneration(dataDir) {
  return JSON.stringify(['bridge-config.json', CURRENT_RELEASE_FILENAME, 'bridge-policy.json'].map(name => {
    const st = fs.lstatSync(path.join(dataDir, name), { bigint:true, throwIfNoEntry:false });
    if (!st) return null;
    if (!st.isFile() || st.nlink !== 1n || st.ino === 0n) throw Error('unverified_config');
    return [st.dev, st.ino, st.birthtimeNs, st.ctimeNs, st.mtimeNs, st.size].map(String);
  }));
}

// Consult the same live and saved scope for both navigation and actual reads.
// The inexpensive projection is never accepted in place of an execution check.
function inspectReadEnvironment(status, dataDir, hold) {
  if (status.security?.paused !== false || readBridgePausedFailClosed(dataDir)) return {code:'bridge-paused'};
  const decision = setupDecision(status, hold);
  if (decision.code !== 'verify-client-read') return {code:decision.code};
  const profile = status.officialProfile;
  if (!clientProfileMatches(status)) return {code:'review-profile'};
  const roots = status.security.workspaceRoots;
  const runtime = workspaceSnapshot(status.security);
  if (runtime.mode !== 'restricted' || !allowsClientRead(status)) return {code:'review-workspace'};
  try {
    const generation = clientReadGeneration(dataDir);
    if (readBridgePausedFailClosed(dataDir)) return {code:'bridge-paused'};
    // Managed stdio requires an explicit fullAccess flag, not a legacy inferred scope.
    const saved = workspaceSnapshot(readStartupConfig(path.join(dataDir, 'bridge-config.json')), roots);
    if (saved.rootCount !== 1 || saved.matchesRequested !== true ||
        saved.workspaceReadOnly !== runtime.workspaceReadOnly) return {code:'review-workspace'};
    const release = readReleasePointer(dataDir);
    if (!release.valid || release.pointer.releaseId !== status.runningReleaseId ||
        (status.version && release.pointer.version !== status.version)) return {code:'review-upgrade'};
    if (generation !== clientReadGeneration(dataDir)) return {code:'context-changed'};
    return {root:path.resolve(roots[0]), binding:JSON.stringify([profile.alias, profile.tunnelId,
      release.pointer.releaseId, release.pointer.manifestSha256, generation])};
  } catch { return {code:'not-ready'}; }
}

export function clientReadPreflightCode(status, dataDir, hold) {
  return inspectReadEnvironment(status, dataDir, hold).code ?? 'verify-client-read';
}

function hasProfileConflict(profile) {
  const snapshot = profile?.startup;
  // Missing on legacy installs; explicit null means present but unverifiable.
  if (snapshot === null) return true;
  return profile?.recordsAgree === false || profile?.matchesRegistry === false || profile?.matchesRuntime === false ||
    (snapshot?.enabled === true && (snapshot.matchesFile === false || snapshot.matchesRuntime === false));
}

export function clientReadContext(status, dataDir, hold, managed = observeManagedCommand, compare = observeProfileAgreement) {
  const before = inspectReadEnvironment(status, dataDir, hold);
  if (before.code) return before;
  // Recheck on start, resume and finish, never on a status poll.
  const alias = status.officialProfile.alias;
  if (managed(alias, dataDir) !== true || hasProfileConflict(compare(alias))) return {code:'review-profile'};
  const after = inspectReadEnvironment(status, dataDir, hold);
  if (after.code) return after;
  return after.binding === before.binding ? after : {code:'context-changed'};
}

export async function inspectSetupStatus(raw, readHold = observeProfileHold, checkPoll = withLegacyPollCheck) {
  const profileHold = observeOfficialHold(raw, readHold);
  const status = profileHold || raw.tunnelHealth?.profileHold ? raw : await checkPoll(raw);
  return { status, profileHold };
}

// Allowlist the comparison fields. Never include paths, profile IDs, raw logs
// or the installation's internal pointers in a shareable review.
export async function reviewInstallation(opts, port) {
  const observedAt = new Date().toISOString();
  const dataDir = opts.dataDir;
  let status, profileHold;
  try {
    const raw = await localControlRequest(dataDir,port,'GET','/api/status',null,4000);
    if (raw?.ok !== true || typeof raw?.security?.paused !== 'boolean') throw Error();
    ({status,profileHold} = await inspectSetupStatus(raw));
    status = await withLegacyRelease(status,dataDir,port);
  } catch {
    return {observedAt, bridge:'unobserved', releases:inspectInstalledReleases(dataDir,null),
      nextStep:'check-local-bridge'};
  }
  return reviewFromStatus(status,dataDir,opts.workspaceRoots,profileHold,observedAt,observeProfileAgreement,opts.workspaceReadOnly);
}

// Report independent migration obstacles without authorizing a pointer change.
export function readOnlyMigrationDiff(releases,current,startup,roots) {
  const build = item => {
    if (item?.state !== 'files-verified') return 'unverified';
    if (item.labels === 'LabelsDiffer') return 'label-conflict';
    if (item.labels !== 'LabelsMatch') return 'unverified';
    return item.declaresReadOnly === true ? 'declared' : 'not-declared';
  };
  const directory = scope => {
    if (roots.length !== 1) return 'single-root-required';
    if (scope.mode !== 'restricted') return 'not-scoped';
    return scope.rootCount === 1 && scope.matchesRequested === true ? 'matched' : 'different';
  };
  return {selected:build(releases.selected),previous:build(releases.previous),
    currentDirectory:directory(current), startupDirectory:directory(startup)};
}

// Accept the controller's own status without recursively requesting /api/status.
export function reviewFromStatus(status,dataDir,roots,profileHold,observedAt,compare = observeProfileAgreement,requireReadOnly = false) {
  const releases = inspectInstalledReleases(dataDir,status.runningReleaseId);
  const current = workspaceSnapshot(status.security,roots);
  const startup = defaultStartupWorkspace(path.join(dataDir,'bridge-config.json'),roots);
  const requested = workspaceCheck(current,startup,requireReadOnly);
  const selected = releases.running === 'selected' && releases.selected.labels === 'LabelsMatch' &&
    releases.selected.bridge === status.version &&
    (!current.workspaceReadOnly || releases.selected.declaresReadOnly);
  const next = clientReadNextStep(status,profileHold,requested,selected ? status.runningReleaseId : null);
  const flag = value => typeof value === 'boolean' ? value : null;
  const scope = entry => entry.workspaceReadOnly && entry.mode === 'restricted' ? 'read-only' : entry.mode;
  // The file can match the registry while the runtime or sign-in snapshot differs.
  // Never infer ownership from the alias-free snapshot.
  const alias = status.tunnelHealth?.profile;
  const inspect = next.code === 'review-profile' ||
    ['review-upgrade','review-workspace','verify-client-read','check-tunnel'].includes(next.code);
  const profile = inspect && alias ? compare(alias) : null;
  const snapshot = profile?.startup;
  // Compare local identifiers only. Agreement does not prove hosted identity.
  const official = status.officialProfile;
  const bindingEvidence = !inspect ? 'not-checked'
    : status.oneClickConflict === true ? 'receipt-conflict'
    : !alias || !official?.alias ? 'profile-unavailable'
    : alias !== official.alias ? 'profile-conflict'
    : !official.tunnelId ? 'profile-id-missing'
    : !status.oneClick ? (status.oneClickConflict === false ? 'no-receipt' : 'legacy-receipt-unknown')
    : !status.oneClick.tunnelId ? 'receipt-id-missing'
    : official.tunnelId === status.oneClick.tunnelId ? 'matched' : 'receipt-conflict';
  const binding = bindingEvidence === 'matched' ? true : bindingEvidence.endsWith('-conflict') ? false : null;
  const reviewProfile = next.code === 'review-profile' || hasProfileConflict(profile) || binding === false;
  return {
    observedAt, bridge:'observed', paused:status.security.paused,
    version: typeof status.version === 'string' && /^\d+\.\d+\.\d+$/.test(status.version) ? status.version : null,
    releases, startupRegistered:flag(status.startupRegistrationVerified),
    ...(requireReadOnly ? {migrationDiff:readOnlyMigrationDiff(releases,current,startup,roots)} : {}),
    localBindingMatches:binding,
    bindingEvidence,
    ...(status.tunnelMode === 'openai' && profileHold === 'profile_changed'
      ? {autoRecoveryHold:'profile_changed'} : {}),
    profileComparison:profile && (reviewProfile || snapshot?.enabled === true) ? {
      recordsAgree:flag(profile.recordsAgree), fileMatchesRegistry:flag(profile.matchesRegistry),
      fileMatchesRuntime:flag(profile.matchesRuntime),
      startupEnabled:flag(snapshot?.enabled), startupMatchesFile:flag(snapshot?.matchesFile),
      startupMatchesRuntime:flag(snapshot?.matchesRuntime),
    } : null,
    workspace:{current:scope(current),startup:scope(startup),requested,
      ...(requireReadOnly === true ? {requireReadOnly:true} : {})},
    clientReadSupported:flag(status.clientReadCheckSupported),
    nextStep:reviewProfile ? 'review-profile' : next.code,
  };
}

export function inspectBrowserFleet(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const dataDir = options.dataDir || defaultDataDir();
  const programFiles = env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const localAppData = env.LOCALAPPDATA || '';
  const appData = env.APPDATA || '';

  const channels = platform === 'win32'
    ? [
        {
          id: 'chrome-stable', family: 'chrome', channel: 'Stable',
          exeCandidates: [path.win32.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'), path.win32.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'), ...(localAppData ? [path.win32.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe')] : [])],
          userDataDir: localAppData ? path.win32.join(localAppData, 'Google', 'Chrome', 'User Data') : '',
          installGuide: 'chrome://extensions -> Developer mode -> Load unpacked',
        },
        {
          id: 'chrome-beta', family: 'chrome', channel: 'Beta',
          exeCandidates: [path.win32.join(programFiles, 'Google', 'Chrome Beta', 'Application', 'chrome.exe'), path.win32.join(programFilesX86, 'Google', 'Chrome Beta', 'Application', 'chrome.exe'), ...(localAppData ? [path.win32.join(localAppData, 'Google', 'Chrome Beta', 'Application', 'chrome.exe')] : [])],
          userDataDir: localAppData ? path.win32.join(localAppData, 'Google', 'Chrome Beta', 'User Data') : '',
          installGuide: 'chrome://extensions -> Developer mode -> Load unpacked',
        },
        {
          id: 'chrome-dev', family: 'chrome', channel: 'Dev',
          exeCandidates: [path.win32.join(programFiles, 'Google', 'Chrome Dev', 'Application', 'chrome.exe'), path.win32.join(programFilesX86, 'Google', 'Chrome Dev', 'Application', 'chrome.exe'), ...(localAppData ? [path.win32.join(localAppData, 'Google', 'Chrome Dev', 'Application', 'chrome.exe')] : [])],
          userDataDir: localAppData ? path.win32.join(localAppData, 'Google', 'Chrome Dev', 'User Data') : '',
          installGuide: 'chrome://extensions -> Developer mode -> Load unpacked',
        },
        {
          id: 'chrome-canary', family: 'chrome', channel: 'Canary',
          exeCandidates: localAppData ? [path.win32.join(localAppData, 'Google', 'Chrome SxS', 'Application', 'chrome.exe')] : [],
          userDataDir: localAppData ? path.win32.join(localAppData, 'Google', 'Chrome SxS', 'User Data') : '',
          installGuide: 'chrome://extensions -> Developer mode -> Load unpacked',
        },
        {
          id: 'edge-stable', family: 'edge', channel: 'Stable',
          exeCandidates: [path.win32.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), path.win32.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe')],
          userDataDir: localAppData ? path.win32.join(localAppData, 'Microsoft', 'Edge', 'User Data') : '',
          installGuide: 'edge://extensions -> Developer mode -> Load unpacked',
        },
        {
          id: 'edge-beta', family: 'edge', channel: 'Beta',
          exeCandidates: [path.win32.join(programFilesX86, 'Microsoft', 'Edge Beta', 'Application', 'msedge.exe'), path.win32.join(programFiles, 'Microsoft', 'Edge Beta', 'Application', 'msedge.exe')],
          userDataDir: localAppData ? path.win32.join(localAppData, 'Microsoft', 'Edge Beta', 'User Data') : '',
          installGuide: 'edge://extensions -> Developer mode -> Load unpacked',
        },
        {
          id: 'edge-dev', family: 'edge', channel: 'Dev',
          exeCandidates: [path.win32.join(programFilesX86, 'Microsoft', 'Edge Dev', 'Application', 'msedge.exe'), path.win32.join(programFiles, 'Microsoft', 'Edge Dev', 'Application', 'msedge.exe')],
          userDataDir: localAppData ? path.win32.join(localAppData, 'Microsoft', 'Edge Dev', 'User Data') : '',
          installGuide: 'edge://extensions -> Developer mode -> Load unpacked',
        },
        {
          id: 'edge-canary', family: 'edge', channel: 'Canary',
          exeCandidates: localAppData ? [path.win32.join(localAppData, 'Microsoft', 'Edge SxS', 'Application', 'msedge.exe')] : [],
          userDataDir: localAppData ? path.win32.join(localAppData, 'Microsoft', 'Edge SxS', 'User Data') : '',
          installGuide: 'edge://extensions -> Developer mode -> Load unpacked',
        },
        {
          id: 'firefox-release', family: 'firefox', channel: 'Release',
          exeCandidates: [path.win32.join(programFiles, 'Mozilla Firefox', 'firefox.exe'), path.win32.join(programFilesX86, 'Mozilla Firefox', 'firefox.exe')],
          userDataDir: appData ? path.win32.join(appData, 'Mozilla', 'Firefox', 'Profiles') : '',
          installGuide: 'about:debugging#/runtime/this-firefox -> Load Temporary Add-on (agent-continue-6.6.1-firefox.zip -> manifest.json) or signed .xpi',
        },
        {
          id: 'firefox-beta', family: 'firefox', channel: 'Beta',
          exeCandidates: [path.win32.join(programFiles, 'Mozilla Firefox Beta', 'firefox.exe'), path.win32.join(programFilesX86, 'Mozilla Firefox Beta', 'firefox.exe')],
          userDataDir: appData ? path.win32.join(appData, 'Mozilla', 'Firefox', 'Profiles') : '',
          installGuide: 'about:debugging#/runtime/this-firefox -> Load Temporary Add-on (agent-continue-6.6.1-firefox.zip -> manifest.json)',
        },
        {
          id: 'firefox-devedition', family: 'firefox', channel: 'DevEdition',
          exeCandidates: [path.win32.join(programFiles, 'Firefox Developer Edition', 'firefox.exe'), path.win32.join(programFilesX86, 'Firefox Developer Edition', 'firefox.exe')],
          userDataDir: appData ? path.win32.join(appData, 'Mozilla', 'Firefox', 'Profiles') : '',
          installGuide: 'about:debugging#/runtime/this-firefox -> Load Temporary Add-on (agent-continue-6.6.1-firefox.zip -> manifest.json)',
        },
        {
          id: 'firefox-nightly', family: 'firefox', channel: 'Nightly',
          exeCandidates: [path.win32.join(programFiles, 'Firefox Nightly', 'firefox.exe'), path.win32.join(programFilesX86, 'Firefox Nightly', 'firefox.exe')],
          userDataDir: appData ? path.win32.join(appData, 'Mozilla', 'Firefox', 'Profiles') : '',
          installGuide: 'about:debugging#/runtime/this-firefox -> Load Temporary Add-on (agent-continue-6.6.1-firefox.zip -> manifest.json)',
        },
      ]
    : [];

  const browsers = channels.map(ch => {
    const executablePath = ch.exeCandidates.find(p => fs.existsSync(p)) || null;
    const userDataExists = Boolean(ch.userDataDir && fs.existsSync(ch.userDataDir));
    let installedExtensionIds = [];
    if (userDataExists && ch.family !== 'firefox') {
      try {
        const subDirs = fs.readdirSync(ch.userDataDir, { withFileTypes: true })
          .filter(d => d.isDirectory() && (d.name === 'Default' || /^Profile \d+$/i.test(d.name)))
          .map(d => d.name);
        const foundIds = new Set();
        for (const sub of subDirs) {
          for (const prefName of ['Secure Preferences', 'Preferences']) {
            const prefPath = path.join(ch.userDataDir, sub, prefName);
            if (!fs.existsSync(prefPath)) continue;
            try {
              const raw = fs.readFileSync(prefPath, 'utf8');
              if (raw.includes(DEV_EXTENSION_ID)) foundIds.add(`${sub}:${DEV_EXTENSION_ID}`);
              if (raw.includes(CWS_EXTENSION_ID)) foundIds.add(`${sub}:${CWS_EXTENSION_ID}`);
            } catch { /* ignore unreadable pref */ }
          }
        }
        installedExtensionIds = [...foundIds];
      } catch { /* ignore */ }
    } else if (userDataExists && ch.family === 'firefox') {
      try {
        const profDirs = fs.readdirSync(ch.userDataDir, { withFileTypes: true })
          .filter(d => d.isDirectory())
          .map(d => d.name);
        const foundFx = new Set();
        for (const pd of profDirs) {
          const extJson = path.join(ch.userDataDir, pd, 'extensions.json');
          if (fs.existsSync(extJson)) {
            try {
              const raw = fs.readFileSync(extJson, 'utf8');
              if (raw.includes('agent-continue@zhentongye.dev')) foundFx.add(pd);
            } catch { /* ignore */ }
          }
        }
        installedExtensionIds = [...foundFx];
      } catch { /* ignore */ }
    }
    return {
      id: ch.id,
      family: ch.family,
      channel: ch.channel,
      installed: Boolean(executablePath),
      executablePath,
      userDataExists,
      extensionDetected: installedExtensionIds.length > 0,
      extensionProfiles: installedExtensionIds,
      installGuide: ch.installGuide,
    };
  });

  let pairedRecords = [];
  const tokensPath = path.join(dataDir, 'extension-tokens.json');
  try {
    if (fs.existsSync(tokensPath)) {
      const parsed = JSON.parse(fs.readFileSync(tokensPath, 'utf8'));
      if (Array.isArray(parsed)) {
        pairedRecords = parsed.filter(item => item && typeof item.origin === 'string');
      }
    }
  } catch { /* ignore */ }

  const uniqueOrigins = [...new Set(pairedRecords.map(r => r.origin))];
  const tunnelProfiles = discoverOfficialProfiles({ env, platform }).map(p => ({
    alias: p.alias,
    tunnelId: p.tunnelId || null,
    valid: Boolean(p.valid),
    hasFullMcp: Boolean(p.hasFullMcp),
    paused: Boolean(p.paused),
  }));

  return {
    ok: true,
    command: 'browser-fleet',
    dataDir,
    installedBrowsersCount: browsers.filter(b => b.installed).length,
    extensionDetectedCount: browsers.filter(b => b.extensionDetected).length,
    pairedTokenCount: pairedRecords.length,
    pairedOrigins: uniqueOrigins,
    tunnelProfilesCount: tunnelProfiles.length,
    tunnelProfiles,
    browsers,
  };
}

export async function runBridgeCli(argv = process.argv.slice(2), runtimeOpts = {}) {
  const opts = parseBridgeCliArgs(argv);
  const configFile = path.join(opts.dataDir, 'bridge-config.json');
  const controlPort = opts.portExplicit ? opts.port : readLiveBridgePort(opts.dataDir, opts.port);

  if (opts.command === 'review-install') {
    const review = await reviewInstallation(opts,controlPort);
    if (opts.summary && !opts.json) {
      const view = projectInstallationReview(review, Date.now(), opts.summary);
      const lines = view.rows.map(([label,value]) => label + ': ' + value);
      console.log([view.observedAt, ...lines, ...view.warnings,
        (opts.summary === 'zh' ? '下一步：' : 'Next: ') + view.next].join('\n'));
    } else {
      console.log(JSON.stringify(review,null,2));
    }
    return;
  }

  if (opts.command === 'detect-tunnels') {
    const detected = detectAvailableTransports();
    console.log(JSON.stringify({ ok: true, transports: detected }, null, 2));
    return;
  }

  if (opts.command === 'one-click') {
    fs.mkdirSync(opts.dataDir, { recursive: true });
    const result = await dispatchOneClick(opts, controlPort, configFile);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok && !result.needsInput) process.exitCode = 1;
    return;
  }

  if (opts.command === 'status') {
    const { status, profileHold } = await inspectSetupStatus(await localControlRequest(opts.dataDir, controlPort, 'GET', '/api/status'));
    let autoUpdate = null;
    try {
      const state = readAutoUpdateState(opts.dataDir);
      const control = readAutoUpdateControl(opts.dataDir);
      autoUpdate = {
        enabled: !control.disabled,
        lastCheckAt: state?.lastCheckAt ?? null,
        lastResult: state?.lastResult ?? null,
        latestVersion: state?.latestVersion ?? null,
        stagedReleaseId: state?.stagedReleaseId ?? null,
        activeReleaseId: state?.activeReleaseId ?? readReleasePointer(opts.dataDir).pointer?.releaseId ?? null,
        lastError: state?.lastError ?? null,
        nextCheckAt: state?.nextCheckAt ?? null,
      };
    } catch { autoUpdate = null; }
    const workspace = workspaceSnapshot(status.security, opts.workspaceRoots);
    const startupWorkspace = defaultStartupWorkspace(configFile, opts.workspaceRoots);
    const scopeCheck = workspaceCheck(workspace, startupWorkspace, opts.workspaceReadOnly);
    const mismatch = scopeCheck === 'mismatch' || [workspace, startupWorkspace].some(scope =>
      scope.matchesRequested === false || (!opts.fullAccess && scope.mode !== 'restricted') ||
      (opts.workspaceReadOnly && scope.workspaceReadOnly !== true));
    const selectedId = readReleasePointer(opts.dataDir).pointer?.releaseId ?? null;
    const next = clientReadNextStep(status, profileHold, scopeCheck, selectedId);
    if (mismatch) process.exitCode = 1;
    console.log(JSON.stringify({
      ok: !mismatch,
      autoUpdate,
      workspace,
      startupWorkspace,
      workspaceAccess: status.workspaceAccess,
      profileHold,
      scopeCheck,
      nextStep: next,
      clientReadCheckSupported: status.clientReadCheckSupported === true,
      callCounterScope: 'current-http-process',
      profileAgreement: profileHold === 'profile_changed' ? observeProfileAgreement(status.tunnelHealth.profile) : null,
      managedCommandMatches: profileHold === 'profile_changed'
        ? observeManagedCommand(status.tunnelHealth.profile, opts.dataDir) : null,
      mcpUrl: status.mcpUrl,
      tunnelMode: status.tunnelMode,
      tunnelDetail: status.tunnelDetail,
      paused: status.security.paused,
      toolApprovalMode: status.security.toolApprovalMode,
      clients: status.clients.length,
      totalCalls: status.security.totalCalls,
      blockedCalls: status.security.blockedCalls,
      ...bridgeRuntimeSnapshot(await withLegacyRelease(status, opts.dataDir, controlPort),
        Date.now(), selectedId, profileHold),
      oneClick: status.oneClick || null,
      federation: status.federation || null,
    }, null, 2));
    return;
  }

  if (opts.command === 'pause' || opts.command === 'resume' || opts.command === 'rotate-pin') {
    const out = await localControlRequest(opts.dataDir, controlPort, 'POST', `/api/${opts.command}`);
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (opts.command === 'extension-dir') {
    if (opts.clearDir) {
      writeExtensionUpdateTarget(opts.dataDir, null);
      console.log(JSON.stringify({ ok: true, command: 'extension-dir', registered: false, targetDir: null }, null, 2));
      return;
    }
    if (opts.setDir) {
      const check = validateExtensionInstallDir(opts.setDir, { dataDir: opts.dataDir });
      if (!check.ok) {
        console.log(JSON.stringify({ ok: false, command: 'extension-dir', error: check.error }, null, 2));
        process.exitCode = 1;
        return;
      }
      const saved = writeExtensionUpdateTarget(opts.dataDir, { targetDir: check.realDir });
      console.log(JSON.stringify({
        ok: true,
        command: 'extension-dir',
        registered: true,
        targetDir: saved.targetDir,
        updatedAt: saved.updatedAt,
        installedVersion: check.version,
        flavor: check.flavor,
      }, null, 2));
      return;
    }
    const target = readExtensionUpdateTarget(opts.dataDir);
    if (!target?.targetDir) {
      console.log(JSON.stringify({ ok: true, command: 'extension-dir', registered: false, targetDir: null }, null, 2));
      return;
    }
    const check = validateExtensionInstallDir(target.targetDir, { dataDir: opts.dataDir });
    console.log(JSON.stringify({
      ok: true,
      command: 'extension-dir',
      registered: true,
      targetDir: target.targetDir,
      updatedAt: target.updatedAt,
      valid: check.ok,
      installedVersion: check.ok ? check.version : null,
      flavor: check.ok ? check.flavor : null,
      ...(check.ok ? {} : { error: check.error }),
    }, null, 2));
    return;
  }

  if (opts.command === 'update-check') {
    try {
      const liveRes = await localControlRequest(opts.dataDir, controlPort, 'POST', '/api/update-check', { force: true }, 15000);
      console.log(JSON.stringify({ ...liveRes, command: 'update-check', offline: false }, null, 2));
      return;
    } catch (error) {
      if (error?.status === 423) {
        console.log(JSON.stringify({ ok: false, command: 'update-check', error: 'bridge_paused' }, null, 2));
        process.exitCode = 1;
        return;
      }
    }
    const res = await checkLatestReleaseMetadata({ dataDir: opts.dataDir, timeoutMs: 10_000, maxRetries: 0 });
    console.log(JSON.stringify({ ...res, command: 'update-check', offline: true }, null, 2));
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (opts.command === 'policy') {
    const hasToolApproval = opts.toolApprovalMode !== '';
    const hasComputerUse = opts.computerUse !== '';
    if (hasToolApproval && opts.toolApprovalMode !== 'auto' && opts.toolApprovalMode !== 'strict') {
      console.log(JSON.stringify({
        ok: false,
        command: 'policy',
        error: 'invalid_tool_approval_mode',
        message: 'Use --tool-approval auto or --tool-approval strict.',
      }, null, 2));
      process.exitCode = 1;
      return;
    }
    if (hasComputerUse && opts.computerUse !== 'on' && opts.computerUse !== 'off') {
      console.log(JSON.stringify({
        ok: false,
        command: 'policy',
        error: 'invalid_computer_use_flag',
        message: 'Use --computer-use on or --computer-use off.',
      }, null, 2));
      process.exitCode = 1;
      return;
    }
    const isUpdate = hasToolApproval || hasComputerUse;
    const body = isUpdate
      ? {
          ...(hasToolApproval ? { toolApprovalMode: opts.toolApprovalMode } : {}),
          ...(hasComputerUse ? { computerUseEnabled: opts.computerUse === 'on' } : {}),
        }
      : null;

    try {
      const liveRes = isUpdate
        ? await localControlRequest(opts.dataDir, controlPort, 'POST', '/api/policy', body, 5000)
        : await localControlRequest(opts.dataDir, controlPort, 'GET', '/api/policy', null, 5000);
      console.log(JSON.stringify({ ...liveRes, command: 'policy', offline: false }, null, 2));
      return;
    } catch (error) {
      const noTokenFile = error?.code === 'ENOENT' && error?.syscall === 'open' &&
        error?.path === path.join(opts.dataDir, 'local-control-token.txt');
      const refused = error?.cause?.code === 'ECONNREFUSED' && error?.cause?.syscall === 'connect' &&
        error?.cause?.address === '127.0.0.1' && error?.cause?.port === controlPort;
      if (Number.isInteger(error?.status) || (!noTokenFile && !refused)) {
        console.log(JSON.stringify({
          ok: false,
          command: 'policy',
          offline: false,
          ...(Number.isInteger(error?.status) ? { status: error.status } : {}),
          error: sanitizeAuditString(error?.message || 'policy_request_failed', 120),
        }, null, 2));
        process.exitCode = 1;
        return;
      }
    }

    let savedCfg = {};
    let configCorrupt = false;
    try {
      savedCfg = readStartupConfig(configFile);
      if (!savedCfg || typeof savedCfg !== 'object' || Array.isArray(savedCfg)) {
        configCorrupt = true;
      }
    } catch {
      configCorrupt = true;
    }
    const hasSavedRoots = Array.isArray(savedCfg.workspaceRoots) && savedCfg.workspaceRoots.length > 0;
    const isRestrictedConfig = configCorrupt
      || savedCfg.fullAccess === false
      || savedCfg.workspaceReadOnly === true
      || (hasSavedRoots && savedCfg.fullAccess !== true);
    if (isUpdate && isRestrictedConfig &&
        ((hasToolApproval && opts.toolApprovalMode === 'auto') || (hasComputerUse && opts.computerUse === 'on'))) {
      console.log(JSON.stringify({
        ok: false,
        command: 'policy',
        offline: true,
        error: configCorrupt ? 'invalid_bridge_config' : 'workspace_scope_only',
        message: configCorrupt
          ? 'Refusing offline permissive policy update because bridge-config.json is corrupt or unreadable.'
          : 'Workspace-scoped bridge does not allow --tool-approval auto or --computer-use on.',
      }, null, 2));
      process.exitCode = 1;
      return;
    }

    const policyFile = path.join(opts.dataDir, 'bridge-policy.json');
    let existing = null;
    let policyReadFailed = false;
    let policySymlink = false;
    try {
      if (fs.existsSync(policyFile)) {
        const st = fs.lstatSync(policyFile);
        if (st.isSymbolicLink() || !st.isFile()) {
          policySymlink = st.isSymbolicLink();
          policyReadFailed = true;
        } else {
          const parsed = JSON.parse(fs.readFileSync(policyFile, 'utf8'));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
              (parsed.toolApprovalMode === undefined || parsed.toolApprovalMode === 'auto' || parsed.toolApprovalMode === 'strict')) {
            existing = parsed;
          } else {
            policyReadFailed = true;
          }
        }
      }
    } catch {
      policyReadFailed = true;
    }

    if (isUpdate && policySymlink) {
      console.log(JSON.stringify({
        ok: false,
        command: 'policy',
        offline: true,
        error: 'policy_symlink_rejected',
      }, null, 2));
      process.exitCode = 1;
      return;
    }

    const paused = policyReadFailed ? true : (existing?.paused === true);
    let computerUseEnabled = policyReadFailed ? false : (existing?.computerUseEnabled !== false);
    let configuredToolApprovalMode = policyReadFailed
      ? 'strict'
      : (existing?.toolApprovalMode === 'strict' ? 'strict' : 'auto');

    if (isUpdate) {
      if (hasToolApproval) configuredToolApprovalMode = opts.toolApprovalMode;
      if (hasComputerUse) computerUseEnabled = opts.computerUse === 'on';
      fs.mkdirSync(opts.dataDir, { recursive: true });
      const tmp = `${policyFile}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
      const nextBody = JSON.stringify({
        paused,
        computerUseEnabled,
        toolApprovalMode: configuredToolApprovalMode,
        updatedAt: Date.now(),
      }, null, 2) + '\n';
      try {
        fs.writeFileSync(tmp, nextBody, { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(tmp, policyFile);
        if (process.platform !== 'win32') {
          try { fs.chmodSync(policyFile, 0o600); } catch { /* ignore */ }
        }
        policyReadFailed = false;
      } catch (writeErr) {
        try { fs.unlinkSync(tmp); } catch { /* ignore */ }
        console.log(JSON.stringify({
          ok: false,
          command: 'policy',
          offline: true,
          error: sanitizeAuditString(writeErr?.message || 'policy_write_failed', 120),
        }, null, 2));
        process.exitCode = 1;
        return;
      }
    }

    const effectiveMode = (policyReadFailed || paused || isRestrictedConfig) ? 'strict' : configuredToolApprovalMode;
    console.log(JSON.stringify({
      ok: !policyReadFailed,
      command: 'policy',
      offline: true,
      paused,
      computerUseEnabled,
      toolApprovalMode: effectiveMode,
      configuredToolApprovalMode,
      policyReadFailed,
    }, null, 2));
    if (policyReadFailed) process.exitCode = 1;
    return;
  }

  if (opts.command === 'print-setup') {
    const { status, profileHold } = await inspectSetupStatus(await localControlRequest(opts.dataDir, controlPort, 'GET', '/api/status'));
    const scopeCheck = workspaceCheck(workspaceSnapshot(status.security, opts.workspaceRoots),
      defaultStartupWorkspace(configFile, opts.workspaceRoots), opts.workspaceReadOnly);
    const selectedId = readReleasePointer(opts.dataDir).pointer?.releaseId ?? null;
    console.log('=== Agent Continue Windows Bridge Setup ===');
    console.log('Default Mode:        OpenAI Official Managed Tunnel (OS Watchdog Supervised)');
    console.log('Local Control Panel: http://127.0.0.1:' + status.port + '/ui');
    console.log('Tunnel Mode:         ' + status.tunnelMode);
    console.log('Next step:           ' + clientReadNextStep(status, profileHold, scopeCheck, selectedId).guidance);
    console.log('MCP Endpoint URL:    ' + status.mcpUrl);
    console.log('Operator PIN file:   ' + path.join(opts.dataDir, 'operator-pin.txt'));
    return;
  }

  if (opts.command === 'logs') {
    const limit = Math.max(1, Math.min(300, Number(opts.limit) || 50));
    try {
      const data = await localControlRequest(opts.dataDir, controlPort, 'GET', `/api/logs?limit=${limit}`);
      console.log(JSON.stringify(data, null, 2));
      return;
    } catch {
      const eventLog = createBridgeEventLog({ dataDir: opts.dataDir, maxEntries: 300 });
      console.log(JSON.stringify({
        ok: false,
        offline: true,
        dataDir: opts.dataDir,
        events: eventLog.getRecent(limit),
        daemonLog: readSanitizedLogTail(path.join(opts.dataDir, DAEMON_LOG_FILENAME), { maxLines: limit }),
        installLog: readSanitizedLogTail(path.join(opts.dataDir, INSTALL_LOG_FILENAME), { maxLines: limit }),
        hint: `Daemon unreachable on http://127.0.0.1:${controlPort}; showing local sanitized log tails.`,
      }, null, 2));
      return;
    }
  }

  if (opts.command === 'task-status') {
    if (!opts.taskId || !TASK_ID_RE.test(opts.taskId)) {
      console.log(JSON.stringify({
        ok: false,
        command: 'task-status',
        error: 'invalid_task_id',
        message: 'Provide a valid --task-id matching ^[A-Za-z0-9._:-]{1,128}$.',
      }, null, 2));
      process.exitCode = 1;
      return;
    }
    if (opts.idempotencyKey && !TASK_ID_RE.test(opts.idempotencyKey)) {
      console.log(JSON.stringify({
        ok: false,
        command: 'task-status',
        error: 'invalid_idempotency_key',
        message: 'Provide a valid --idempotency-key matching ^[A-Za-z0-9._:-]{1,128}$.',
      }, null, 2));
      process.exitCode = 1;
      return;
    }
    const idempotencyKey = opts.idempotencyKey || '';
    const limit = Math.max(1, Math.min(200, Number(opts.limit) || 50));
    const receipts = readAuditReceipts({
      auditLogPath: path.join(opts.dataDir, 'audit.jsonl'),
      taskId: opts.taskId,
      idempotencyKey,
      limit,
    });
    console.log(JSON.stringify({
      ok: true,
      command: 'task-status',
      taskId: opts.taskId,
      found: receipts.length > 0,
      count: receipts.length,
      latestOutcome: receipts[0]?.outcome ?? null,
      latestArtifactSha256: receipts.find(r => r.artifactSha256)?.artifactSha256 ?? null,
      latestRouteUsed: receipts.find(r => r.routeUsed)?.routeUsed ?? null,
      receipts,
    }, null, 2));
    return;
  }

  if (opts.command === 'continuity-status') {
    const installationReview = await reviewInstallation(opts, controlPort);
    let sshPreflight = null;
    try {
      const preflightFn = typeof runtimeOpts.runSshPreflight === 'function'
        ? runtimeOpts.runSshPreflight
        : (await import('../native/bootstrap/ssh-preflight.mjs')).runSshPreflight;
      sshPreflight = await preflightFn({
        checkSplitRouting: true,
        ...(opts.sshConfigPath ? { sshConfigPath: path.resolve(opts.sshConfigPath) } : {}),
      });
    } catch {
      // Optional when invoked from an extracted standalone Bridge release archive.
      sshPreflight = null;
    }
    const rawReconcilePath = opts.reconcileLogPath || process.env.AC_EASYCONNECT_RECONCILE_LOG || '';
    const reconcileFilePath = rawReconcilePath ? path.resolve(rawReconcilePath) : null;
    let colabReceipt;
    let colabReceiptError = null;
    if (opts.colabReceiptPath) {
      const resolvedColab = path.resolve(opts.colabReceiptPath);
      try {
        const st = fs.lstatSync(resolvedColab);
        if (st.isSymbolicLink() || !st.isFile() || st.size > 65536) {
          colabReceiptError = 'colab_receipt_invalid_file';
        } else {
          const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
          const fd = fs.openSync(resolvedColab, flags);
          try {
            const buf = Buffer.alloc(st.size);
            let readBytes = 0;
            while (readBytes < st.size) {
              const n = fs.readSync(fd, buf, readBytes, st.size - readBytes, readBytes);
              if (n <= 0) break;
              readBytes += n;
            }
            colabReceipt = JSON.parse(buf.subarray(0, readBytes).toString('utf8'));
          } finally {
            fs.closeSync(fd);
          }
        }
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          colabReceiptError = err instanceof SyntaxError ? 'colab_receipt_corrupt_json' : 'colab_receipt_unreadable';
        }
      }
    }
    const snapshot = await collectContinuitySnapshot({
      installationReview,
      daemonReachable: installationReview.bridge === 'observed',
      dataDir: opts.dataDir,
      sshPreflight,
      ...(reconcileFilePath ? { reconcileFilePath } : {}),
      ...(colabReceipt !== undefined ? { colabReceipt } : {}),
      ...(colabReceiptError ? { colabReceiptError } : {}),
      ...(opts.endpointUrl ? { endpointUrl: opts.endpointUrl } : {}),
      ...(typeof runtimeOpts.fetchImpl === 'function' ? { fetchImpl: runtimeOpts.fetchImpl } : {}),
    });
    if (snapshot.overallState === 'real-fault') {
      process.exitCode = 1;
    }
    console.log(JSON.stringify({
      ok: snapshot.overallState !== 'real-fault',
      command: 'continuity-status',
      ...snapshot,
    }, null, 2));
    return;
  }

  if (opts.command === 'prune-releases') {
    const minAgeHours = Number.isFinite(opts.minAgeHours) && opts.minAgeHours >= 0 ? opts.minAgeHours : 24;
    const minAgeMs = minAgeHours * 60 * 60 * 1000;
    const result = await pruneInactiveReleases({
      installDir: opts.dataDir,
      minAgeMs,
      dryRun: Boolean(opts.dryRun),
    });
    if (!result.ok && (!result.skipped || result.reason === 'invalid_pointer')) process.exitCode = 1;
    console.log(JSON.stringify({
      ...result,
      command: 'prune-releases',
      dryRun: Boolean(opts.dryRun),
      minAgeHours,
    }, null, 2));
    return;
  }

  if (opts.command === 'browser-fleet') {
    const fleetReport = inspectBrowserFleet({ dataDir: opts.dataDir });
    if (opts.openBatchPair) {
      const pairCode = crypto.randomBytes(24).toString('base64url');
      writePairCodeFile(opts.dataDir, pairCode, { nowMs: Date.now(), ttlMs: 300_000, maxUses: 12 });
      fleetReport.batchPairing = { pairCode, expiresInSec: 300, maxUses: 12 };
    }
    console.log(JSON.stringify(fleetReport, null, 2));
    return;
  }

  if (opts.command === 'browser-policy') {
    const action = opts.help ? 'help' : (opts.subcommand || 'status');
    if (action === 'help') {
      console.log(BROWSER_POLICY_USAGE);
      return;
    }
    const governor = runtimeOpts.browserPolicyGovernor ?? createBrowserResourceGovernor({
      dataDir: opts.dataDir,
      eventLog: createBridgeEventLog({ dataDir: opts.dataDir }),
    });
    const emitResult = (payload, textLine) => {
      const safe = stripBrowserPolicyPaths(payload);
      if (opts.json) {
        console.log(JSON.stringify(safe, null, 2));
      } else {
        console.log(textLine(safe));
      }
    };
    const planInput = {};
    if (opts.preset) planInput.preset = opts.preset;
    if (opts.limitMb !== null) planInput.limitMb = opts.limitMb;
    if (opts.disableHwAccel) planInput.disableHardwareAcceleration = true;
    if (opts.excludeAiSites) planInput.excludeAiSites = true;

    if (action === 'status') {
      const status = await governor.getStatus();
      if (status?.ok === false) process.exitCode = 1;
      emitResult(status, formatBrowserPolicyStatusText);
      return;
    }

    if (action === 'plan') {
      const plan = await governor.plan({ ...planInput, callerScope: 'cli' }, { callerScope: 'cli' });
      if (!plan?.ok) process.exitCode = 1;
      emitResult(plan, p => p.ok ? formatBrowserPolicyPlanText(p) : `Browser policy plan failed: ${sanitizeAuditString(p.error || 'plan_failed', 64)}`);
      return;
    }

    if (action === 'apply') {
      const emitPaused = () => {
        process.exitCode = 1;
        emitResult(
          { ok: false, error: 'bridge_paused', status: 423 },
          () => 'Browser policy apply failed: bridge_paused (note: CLI browser-policy apply runs in-process, ignores --port, and readBridgePausedFailClosed inspects bridge-policy.json on disk; it cannot observe a running daemon\'s transient in-memory probeHolds > 0)',
        );
      };
      if (opts.confirm && readBridgePausedFailClosed(opts.dataDir)) {
        emitPaused();
        return;
      }
      const plan = await governor.plan({ ...planInput, callerScope: 'cli' }, { callerScope: 'cli' });
      if (!plan?.ok) {
        process.exitCode = 1;
        emitResult(plan, p => `Browser policy plan failed: ${sanitizeAuditString(p.error || 'plan_failed', 64)}`);
        return;
      }
      if (!opts.confirm) {
        emitResult(
          { ...plan, confirmationRequired: true, applied: false },
          p => formatBrowserPolicyPlanText(p, { confirmationRequired: true }),
        );
        return;
      }
      if (readBridgePausedFailClosed(opts.dataDir)) {
        emitPaused();
        return;
      }
      const applied = await governor.apply({
        confirm: true,
        planToken: plan.planToken,
        callerScope: 'cli',
      });
      if (!applied?.ok) process.exitCode = 1;
      emitResult(applied, a => a.ok
        ? `Browser policy applied (${a.preset || plan.preset || 'custom'})${a.snapshotId ? ` — backup snapshot: ${a.snapshotId}` : ''}.`
        : `Browser policy apply failed: ${sanitizeAuditString(a.error || 'apply_failed', 64)}${a.snapshotId ? ` (backup snapshot: ${a.snapshotId}${a.partialFailure ? ', partial failure' : ''})` : ''}`);
      return;
    }

    if (action === 'rollback') {
      const rollbackArgs = { confirm: Boolean(opts.confirm) };
      if (opts.snapshot) rollbackArgs.snapshotId = opts.snapshot;
      const rolled = await governor.rollback(rollbackArgs);
      if (!rolled?.ok) process.exitCode = 1;
      emitResult(rolled, r => {
        if (!r.ok) return `Browser policy rollback failed: ${sanitizeAuditString(r.error || 'rollback_failed', 64)}`;
        if (r.requiresConfirm || !opts.confirm) {
          return `Rollback preview: snapshot=${r.snapshotId || 'latest'}, restoreCount=${r.restoreCount ?? 0}. Re-run with --confirm to restore.`;
        }
        return `Browser policy rolled back from snapshot ${r.snapshotId || 'latest'}.`;
      });
      return;
    }

    emitResult({ ok: false, error: 'invalid_browser_policy_subcommand' }, () => BROWSER_POLICY_USAGE);
    process.exitCode = 1;
    return;
  }

  if (opts.command === 'federation') {
    const action = opts.subcommand || 'status';
    const defaultConfigPath = path.join(opts.dataDir, UPSTREAM_MCPS_FILENAME);

    if (action === 'template') {
      const preset = (opts.preset || 'spartina').trim().toLowerCase();
      if (preset !== 'spartina') {
        console.log(JSON.stringify({
          ok: false,
          command: 'federation',
          action: 'template',
          preset: sanitizeAuditString(preset, 40),
          error: `unknown_preset: Unknown federation template preset '${sanitizeAuditString(preset, 40)}'. Supported: spartina.`,
        }, null, 2));
        process.exitCode = 1;
        return;
      }
      console.log(JSON.stringify(buildSpartinaFederationTemplate(), null, 2));
      return;
    }

    if (action === 'validate') {
      const targetConfigPath = opts.configPath ? path.resolve(opts.configPath) : defaultConfigPath;
      const failValidate = errorMsg => {
        console.log(JSON.stringify({
          ok: false,
          command: 'federation',
          action: 'validate',
          configPath: targetConfigPath,
          errors: [errorMsg],
          upstreams: [],
        }, null, 2));
        process.exitCode = 1;
      };
      let st;
      try {
        st = fs.lstatSync(targetConfigPath);
      } catch (err) {
        if (err?.code === 'ENOENT') {
          failValidate('config_not_found: Configuration file does not exist.');
        } else {
          failValidate(`config_stat_failed: Failed to stat configuration file (${sanitizeAuditString(err?.code || 'error', 32)}).`);
        }
        return;
      }
      if (st.isSymbolicLink() || !st.isFile()) {
        failValidate('upstream_config_symlink_rejected: Configuration file must be a regular non-symlink file.');
        return;
      }
      const MAX_FED_CONFIG_BYTES = 1024 * 1024;
      if (st.size > MAX_FED_CONFIG_BYTES) {
        failValidate('upstream_config_too_large: Configuration file exceeds 1 MB limit.');
        return;
      }
      let rawText;
      let fd = null;
      try {
        const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
        fd = fs.openSync(targetConfigPath, flags);
        const fst = fs.fstatSync(fd);
        if (!fst.isFile() || fst.size > MAX_FED_CONFIG_BYTES) {
          failValidate('upstream_config_invalid_file: Configuration file must be a regular file <= 1 MB.');
          return;
        }
        rawText = fs.readFileSync(fd, 'utf8');
      } catch (err) {
        failValidate(`config_read_failed: Failed to read configuration file (${sanitizeAuditString(err?.code || 'error', 32)}).`);
        return;
      } finally {
        if (fd !== null) {
          try { fs.closeSync(fd); } catch { /* ignore */ }
        }
      }
      let parsed;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        failValidate('invalid_json: Configuration file is not valid JSON.');
        return;
      }
      const verdict = validateUpstreamConfigObject(parsed);
      if (!verdict.ok) process.exitCode = 1;
      console.log(JSON.stringify({
        ok: verdict.ok,
        command: 'federation',
        action: 'validate',
        configPath: targetConfigPath,
        errors: verdict.errors,
        upstreams: verdict.upstreams,
      }, null, 2));
      return;
    }

    if (action === 'probe') {
      if (opts.configPath) {
        console.log(JSON.stringify({
          ok: false,
          command: 'federation',
          action: 'probe',
          error: 'config_override_not_supported_for_probe',
          message: '--config is only supported with federation validate; use --data-dir to probe another Bridge directory.',
        }, null, 2));
        process.exitCode = 1;
        return;
      }
      const federation = createUpstreamMcpFederation({ dataDir: opts.dataDir });
      const probe = await federation.probeUpstreams({ upstreamId: opts.upstream });
      const results = Array.isArray(probe.results) ? probe.results : [];
      const ok = Boolean(probe.ok && !probe.configError && results.length > 0);
      if (!ok) process.exitCode = 1;
      console.log(JSON.stringify({
        ok,
        command: 'federation',
        action: 'probe',
        configError: probe.configError ?? null,
        results,
      }, null, 2));
      return;
    }

    if (action === 'status') {
      let live = false;
      let fedStatus = null;
      try {
        const raw = await localControlRequest(opts.dataDir, controlPort, 'GET', '/api/status', null, 2500);
        if (raw?.ok === true && raw.federation && typeof raw.federation === 'object') {
          live = true;
          fedStatus = raw.federation;
        }
      } catch { /* fall back to offline config inspection */ }
      if (!fedStatus) {
        fedStatus = createUpstreamMcpFederation({ dataDir: opts.dataDir }).getStatus();
      }
      const ok = !fedStatus.configError;
      if (!ok) process.exitCode = 1;
      console.log(JSON.stringify({
        ok,
        command: 'federation',
        action: 'status',
        live,
        configPath: defaultConfigPath,
        ...fedStatus,
      }, null, 2));
      return;
    }

    console.log(JSON.stringify({
      ok: false,
      command: 'federation',
      action: sanitizeAuditString(action, 32),
      error: `unknown_federation_subcommand: Unknown federation subcommand '${sanitizeAuditString(action, 32)}'. Supported: status, validate, probe, template.`,
    }, null, 2));
    process.exitCode = 1;
    return;
  }

  if (opts.command !== 'start') {
    console.error(`Unknown command: ${opts.command}. Try 'browser-policy --help' for browser resource policy options.`);
    process.exit(1);
  }

  fs.mkdirSync(opts.dataDir, { recursive: true });
  // Acquire OS-kernel single-instance fence BEFORE mutating local-control-token.txt,
  // bridge-port.json, bridge-config.json, or probing fallback ports (prevents split-brain).
  const instanceFence = await acquireSingleInstanceFence({
    dataDir: opts.dataDir,
    scope: 'daemon',
  });
  if (!instanceFence.acquired) {
    const fencedDetail = `Daemon startup fenced: another Bridge instance already owns ${opts.dataDir}; refusing to clobber local token or bind another port.`;
    appendSanitizedDaemonLog(opts.dataDir, 'WARN', fencedDetail);
    const fencedPayload = {
      ok: false,
      fenced: true,
      error: 'bridge_instance_already_running',
      dataDir: opts.dataDir,
    };
    console.error(JSON.stringify(fencedPayload));
    if (runtimeOpts.exitOnFence === false) {
      return fencedPayload;
    }
    process.exit(1);
  }
  let savedConfig, connection;
  try {
    savedConfig = readStartupConfig(configFile);
    Object.assign(opts, resolveStartupScope(opts, savedConfig));
    connection = resolveStartupConnection(opts, savedConfig);
  } catch (error) {
    await instanceFence.release();
    throw error;
  }
  const activeReleaseId = typeof process.env.AC_BRIDGE_ACTIVE_RELEASE_ID === 'string'
    ? process.env.AC_BRIDGE_ACTIVE_RELEASE_ID.trim()
    : '';
  try {
  const pairFile = opts.pairCodeFile || process.env.AC_PAIR_CODE_FILE || '';
  if (pairFile && fs.existsSync(pairFile)) {
    try {
      const code = fs.readFileSync(pairFile, 'utf8').trim();
      if (code) writePairCodeFile(opts.dataDir, code);
    } finally {
      try { fs.unlinkSync(pairFile); } catch { /* ignore */ }
    }
  } else if (process.env.AC_PAIR && process.env.AC_PAIR.trim().length >= 16) {
    writePairCodeFile(opts.dataDir, process.env.AC_PAIR.trim());
  }

  const { port: effectivePort, openaiProfile: effectiveProfile, mode: effectiveMode } = connection;
  const handoffMode = process.env.AC_BRIDGE_HANDOFF === '1';
  const detected = detectAvailableTransports();

  const eventLog = createBridgeEventLog({ dataDir: opts.dataDir });
  appendSanitizedDaemonLog(
    opts.dataDir,
    'INFO',
    `Daemon booting pid=${process.pid} node=${process.version} platform=${process.platform}/${process.arch} mode=${effectiveMode} port=${effectivePort} profile=${effectiveProfile}`,
  );
  process.on('uncaughtException', err => {
    const clean = sanitizeAuditString(err?.stack || err?.message || err, 220) || 'uncaughtException';
    appendSanitizedDaemonLog(opts.dataDir, 'ERROR', `uncaughtException: ${clean}`);
    try {
      eventLog.record({ level: 'error', category: 'daemon', code: 'daemon.uncaught_exception', message: clean });
    } catch { /* ignore */ }
  });
  process.on('unhandledRejection', reason => {
    const clean = sanitizeAuditString(reason?.stack || reason?.message || reason, 220) || 'unhandledRejection';
    appendSanitizedDaemonLog(opts.dataDir, 'ERROR', `unhandledRejection: ${clean}`);
    try {
      eventLog.record({ level: 'error', category: 'daemon', code: 'daemon.unhandled_rejection', message: clean });
    } catch { /* ignore */ }
  });
  const initialPaused = Boolean(opts.paused) || readBridgePausedFailClosed(opts.dataDir);
  let supervisor = null;
  let lastOneClick = null;
  const startupRegistration = createStartupRegistrationObserver();
  let bootDoctor = null;
  let publicEndpointManager = null;
  let publicEndpointInitialized = false;
  let bootRestoreToken = 0;
  let bootRetryTimer = null;
  let bootHealTimer = null;
  let watchdogTimer = null;
  let bootHealInFlight = false;
  let boundPort = effectivePort;

  function buildNonSecretConfig(portNum = boundPort) {
    const pe = publicEndpointInitialized
      ? (publicEndpointManager?.getState?.() || {})
      : (savedConfig.publicEndpoint || {});
    const provider = String(pe.provider || 'cloudflare-quick');
    const relayUrl = provider === 'cloudflare-worker'
      ? String(pe.url || pe.relayUrl || (!publicEndpointInitialized ? savedConfig.publicEndpoint?.relayUrl : '') || '')
      : '';
    const backupProvider = publicEndpointInitialized
      ? String(pe.backup?.provider || '')
      : String(savedConfig.publicEndpoint?.backupProvider || '');
    const backupHostname = publicEndpointInitialized
      ? String(pe.backup?.hostname || '')
      : String(savedConfig.publicEndpoint?.backupHostname || '');
    return {
      version: 2,
      port: portNum,
      mode: effectiveMode,
      openaiProfile: effectiveProfile,
      publicBaseUrl: opts.publicBaseUrl || savedConfig.publicBaseUrl || '',
      fullAccess: opts.fullAccess,
      ...(opts.workspaceReadOnly ? {workspaceReadOnly:true} : {}),
      protectSensitivePaths: opts.protectSensitivePaths,
      workspaceRoots: opts.workspaceRoots,
      publicEndpoint: {
        enabled: Boolean(pe.enabled),
        provider,
        hostname: String(pe.hostname || ''),
        relayUrl,
        backupProvider,
        backupHostname,
      },
    };
  }

  function writeNonSecretConfig(portNum = boundPort) {
    persistStartupConfig(configFile, buildNonSecretConfig(portNum));
  }

  function ensurePublicEndpointManager() {
    if (!publicEndpointManager) {
      publicEndpointManager = createPublicEndpointManager({
        dataDir: opts.dataDir,
        port: boundPort,
        onUpdate(info) {
          bridge.setPublicEndpoint(info);
        },
      });
    }
    return publicEndpointManager;
  }

  async function startOrAttachSupervisor() {
    if (bridge.security.isPaused()) {
      eventLog.record({
        level: 'info',
        category: 'tunnel',
        code: 'boot.tunnel_paused',
        message: 'Tunnel supervisor held in paused standby by Kill Switch',
      });
      bridge.setTunnelInfo({
        mode: effectiveMode,
        baseUrl: `http://127.0.0.1:${boundPort}`,
        detail: 'Tunnel paused by Kill Switch; click Resume to start.',
      });
      return;
    }
    try {
      if (supervisor && typeof supervisor.stop === 'function' && typeof supervisor.restart !== 'function') {
        await supervisor.stop().catch(() => {});
        supervisor = null;
      }
      supervisor = await startTunnelSupervisor({
        mode: effectiveMode,
        dataDir: opts.dataDir,
        port: boundPort,
        publicBaseUrl: opts.publicBaseUrl || savedConfig.publicBaseUrl || '',
        cloudflareToken: opts.cloudflareToken || process.env.CLOUDFLARED_TOKEN || '',
        openaiProfile: effectiveProfile,
        detected,
        paused: bridge.security.isPaused(),
        isPaused: () => bridge.security.isPaused(),
        onEvent: ev => eventLog.record(ev),
        onUpdate(info) {
          bridge.setTunnelInfo(info);
        },
      });
    } catch (err) {
      const cleanErr = sanitizeAuditString(err?.message || err, 180);
      eventLog.record({
        level: 'warn',
        category: 'tunnel',
        code: 'boot.tunnel_standby',
        message: cleanErr || 'Tunnel standby',
      });
      bridge.setTunnelInfo({
        mode: effectiveMode,
        baseUrl: `http://127.0.0.1:${boundPort}`,
        detail: `Tunnel standby (${cleanErr}); open /ui and click One-Click Auto-Setup & Heal.`,
      });
    }
  }

  function currentAutoUpdateStatus() {
    const state = readAutoUpdateState(opts.dataDir);
    const control = readAutoUpdateControl(opts.dataDir);
    return {
      enabled: !control.disabled,
      lastCheckAt: state?.lastCheckAt ?? null,
      lastResult: state?.lastResult ?? null,
      latestVersion: state?.latestVersion ?? null,
      stagedReleaseId: state?.stagedReleaseId ?? null,
      activeReleaseId: state?.activeReleaseId ?? activeReleaseId ?? null,
      lastError: state?.lastError ?? null,
      nextCheckAt: state?.nextCheckAt ?? null,
    };
  }

  function currentUpgradeReadiness() {
    const profile = inspectOfficialProfile({ profile: effectiveProfile });
    const profileHold = observeProfileHold(effectiveProfile);
    const managedCommandMatch = observeManagedCommand(effectiveProfile, opts.dataDir) === true;
    const startupRegistrationVerified = startupRegistration.read() === true;
    const health = supervisor?.getHealth?.() || null;
    const tunnelReady = effectiveMode === 'local' || Boolean(health?.ready);
    const identity = {
      mode: effectiveMode,
      profile: effectiveProfile,
      tunnelId: profile.tunnelId || null,
      profileHold: profileHold || null,
      managedCommandMatch,
      startupRegistrationVerified,
      officialProfileValid: profile.valid === true,
      tunnelReady,
    };
    const bindingHash = crypto.createHash('sha256').update(JSON.stringify(identity), 'utf8').digest('hex');
    return { ...identity, bindingHash };
  }

  const tunnelClientProbe = createTunnelClientStatusProbe();

  const bridge = createStreamableHttpBridge({
    dataDir: opts.dataDir,
    host: opts.host,
    port: effectivePort,
    deferLocalTokenWrite: true,
    requireExactPort: runtimeOpts.requireExactPort === true,
    admissionOpen: !handoffMode,
    supervisorPid: Number.isInteger(runtimeOpts.supervisorPid) ? runtimeOpts.supervisorPid : null,
    releaseId: activeReleaseId,
    getAutoUpdate: currentAutoUpdateStatus,
    getTunnelClientStatus: tunnelClientProbe,
    getUpgradeReadiness: currentUpgradeReadiness,
    getClientReadPreflight: status => clientReadPreflightCode(status, opts.dataDir, observeOfficialHold(status)),
    getInstallationReview: (status, observedAt) =>
      reviewFromStatus(status, opts.dataDir, [], observeOfficialHold(status), observedAt),
    getClientReadContext: status => clientReadContext(status, opts.dataDir, observeOfficialHold(status)),
    publicBaseUrl: opts.publicBaseUrl || savedConfig.publicBaseUrl || '',
    tunnelMode: effectiveMode,
    openaiProfile: effectiveProfile,
    eventLog,
    getTunnelHealth: () => supervisor?.getHealth?.() || null,
    getFleetStatus: () => supervisor?.getFleetStatus?.() || null,
    getBootDoctor: () => bootDoctor,
    initialPublicEndpoint: savedConfig.publicEndpoint && typeof savedConfig.publicEndpoint === 'object'
      ? {
          enabled: Boolean(savedConfig.publicEndpoint.enabled) && !initialPaused,
          provider: String(savedConfig.publicEndpoint.provider || 'cloudflare-quick'),
          hostname: String(savedConfig.publicEndpoint.hostname || ''),
          url: String(savedConfig.publicEndpoint.relayUrl || ''),
          state: (savedConfig.publicEndpoint.enabled && !initialPaused) ? 'starting' : 'stopped',
          backup: savedConfig.publicEndpoint.backupProvider
            ? {
                enabled: Boolean(savedConfig.publicEndpoint.enabled) && !initialPaused,
                provider: String(savedConfig.publicEndpoint.backupProvider || ''),
                hostname: String(savedConfig.publicEndpoint.backupHostname || ''),
                state: (savedConfig.publicEndpoint.enabled && !initialPaused) ? 'standby' : 'stopped',
              }
            : undefined,
        }
      : undefined,
    fullAccess: opts.fullAccess,
    workspaceReadOnly: opts.workspaceReadOnly,
    protectSensitivePaths: opts.protectSensitivePaths,
    workspaceRoots: opts.workspaceRoots,
    paused: initialPaused,
    onPauseChanged: async paused => {
      if (paused) {
        bootRestoreToken += 1;
        if (bootRetryTimer) {
          clearTimeout(bootRetryTimer);
          bootRetryTimer = null;
        }
        supervisor?.stopManagedOnlyForPause?.();
      } else if (supervisor && typeof supervisor.restart === 'function') {
        await supervisor.restart({ targetProfile: effectiveProfile });
      } else {
        await startOrAttachSupervisor();
      }
    },
    onRunOneClick: async (reqOpts = {}) => {
      const targetProfile = String(reqOpts.profile || effectiveProfile).trim() || DEFAULT_OPENAI_PROFILE;
      const result = await startupRegistration.observe(() => runOneClickSetupAndHeal({
        dataDir: opts.dataDir,
        port: boundPort,
        mode: effectiveMode,
        profile: targetProfile,
        backgroundRepair: reqOpts.backgroundRepair === true,
        tunnelId: reqOpts.tunnelId || '',
        apiKey: reqOpts.apiKey || '',
        allowDownload: reqOpts.allowDownload !== false,
        skipPersistence: Boolean(reqOpts.skipPersistence),
        isPaused: () => bridge.security.isPaused(),
        onEvent: ev => eventLog.record(ev),
        onHealTunnel: async ({ tunnelClientPath, profile: healProfile }) => {
          const healAlias = String(healProfile || targetProfile).trim() || DEFAULT_OPENAI_PROFILE;
          if (supervisor && typeof supervisor.restart === 'function') {
            await supervisor.restart({ tunnelClientPath, targetProfile: healAlias });
          } else if (effectiveMode === 'openai') {
            supervisor = await startTunnelSupervisor({
              mode: 'openai',
              dataDir: opts.dataDir,
              port: boundPort,
              openaiProfile: healAlias,
              tunnelClientPath,
              paused: bridge.security.isPaused(),
              isPaused: () => bridge.security.isPaused(),
              onEvent: ev => eventLog.record(ev),
              onUpdate(info) { bridge.setTunnelInfo(info); },
            });
          }
        },
      }), { changesProfile: targetProfile !== effectiveProfile });
      if (result?.doctor) bootDoctor = result.doctor;
      if (result?.ok) await supervisor?.syncProfiles?.();
      lastOneClick = result;
      return result;
    },
    onProfilesChanged: async () => {
      await supervisor?.syncProfiles?.();
    },
    getLastOneClick: () => lastOneClick,
    getStartupRegistrationVerified: startupRegistration.read,
    getBrowserFleet: () => inspectBrowserFleet({ dataDir: opts.dataDir }),
    getPublicEndpointState: () => publicEndpointManager?.getState?.() || null,
    onPublicEndpoint: async reqOpts => {
      bootRestoreToken += 1;
      if (bootRetryTimer) {
        clearTimeout(bootRetryTimer);
        bootRetryTimer = null;
      }
      const mgr = ensurePublicEndpointManager();
      const next = reqOpts?.enabled === false
        ? await mgr.disable({ clearSecrets: Boolean(reqOpts.clearSecrets) })
        : await mgr.enable(reqOpts);
      publicEndpointInitialized = true;
      bridge.setPublicEndpoint(next);
      writeNonSecretConfig(boundPort);
      return next;
    },
    onDisablePublicEndpoint: async reqOpts => {
      bootRestoreToken += 1;
      if (bootRetryTimer) {
        clearTimeout(bootRetryTimer);
        bootRetryTimer = null;
      }
      const mgr = ensurePublicEndpointManager();
      const next = await mgr.disable({ clearSecrets: Boolean(reqOpts?.clearSecrets) });
      publicEndpointInitialized = true;
      bridge.setPublicEndpoint(next);
      writeNonSecretConfig(boundPort);
      return next;
    },
  });

  const started = await bridge.start();
  boundPort = started.port;
  try {
    writeNonSecretConfig(started.port);
  } catch (error) {
    try { await bridge.stop(); } finally { await instanceFence.release(); }
    throw error;
  }
  writeLiveBridgePort(opts.dataDir, started.port, activeReleaseId, runtimeOpts.supervisorPid);
  ensurePublicEndpointManager();
  if (!handoffMode) await startOrAttachSupervisor();

  eventLog.record({
    level: 'info',
    category: 'boot',
    code: 'bridge.started',
    message: `Bridge listening on 127.0.0.1:${started.port} (${effectiveMode})`,
    detail: initialPaused ? 'paused=true' : `profile=${effectiveProfile}`,
  });
  appendSanitizedDaemonLog(
    opts.dataDir,
    'INFO',
    `Bridge listening on 127.0.0.1:${started.port} mode=${effectiveMode} profile=${effectiveProfile} paused=${initialPaused}`,
  );

  const runBootSelfCheckAndHeal = async (source = 'boot') => {
    if (bootHealInFlight || bridge.security.isPaused() || process.env.AC_DISABLE_BOOT_HEAL === '1') {
      return;
    }
    bootHealInFlight = true;
    try {
      // Check non-OpenAI public endpoints (cloudflare-worker, cloudflare-named, tailscale-funnel, cloudflare-quick) during boot & 15m watchdog.
      const currentPe = publicEndpointManager ? publicEndpointManager.getState() : null;
      // A live manager's disabled state supersedes the startup snapshot.
      const savedPe = publicEndpointManager || publicEndpointInitialized ? currentPe : savedConfig.publicEndpoint;
      if (savedPe?.enabled && currentPe?.state !== 'running' && currentPe?.state !== 'starting') {
        const token = bootRestoreToken;
        try {
          const restored = await ensurePublicEndpointManager().enable({
            provider: savedPe.provider || 'cloudflare-worker',
            hostname: savedPe.hostname || '',
            relayUrl: savedPe.relayUrl || savedPe.url || '',
            backupProvider: savedPe.backupProvider || '',
            backupHostname: savedPe.backupHostname || '',
            allowDownload: true,
          });
          if (token !== bootRestoreToken || bridge.security.isPaused()) return;
          bridge.setPublicEndpoint(restored);
          writeNonSecretConfig(boundPort);
          eventLog.record({
            level: 'info',
            category: 'relay',
            code: `${source}.public_endpoint_restored`,
            message: `Restored ${savedPe.provider || 'public'} endpoint (${restored.mcpUrl || restored.state}).`,
          });
        } catch (peErr) {
          if (token !== bootRestoreToken || bridge.security.isPaused()) return;
          eventLog.record({
            level: 'warn',
            category: 'relay',
            code: `${source}.public_endpoint_heal_failed`,
            message: sanitizeAuditString(peErr?.message || peErr, 180) || 'Public endpoint watchdog heal failed',
          });
        }
      }
      if (effectiveMode !== 'openai' || bridge.security.isPaused() || observeProfileHold(effectiveProfile)) {
        return;
      }
      const prof = inspectOfficialProfile({ profile: effectiveProfile });
      const loopback = await probeTunnelLoopbackHealth(
        resolveHealthUrlCandidates(effectiveProfile, prof.healthUrlFile)
      );
      const verifyRes = await startupRegistration.observe(() => runOneClickSetupAndHeal({
        dataDir: opts.dataDir,
        port: boundPort,
        mode: effectiveMode,
        profile: effectiveProfile,
        bootVerifyOnly: true,
        skipPersistence: true,
        allowDownload: false,
        isPaused: () => bridge.security.isPaused(),
      }));
      if (verifyRes?.doctor) bootDoctor = verifyRes.doctor;
      if (bridge.security.isPaused() || verifyRes?.paused || verifyRes?.profileHold) return;

      if (verifyRes?.ok && loopback?.ready) {
        if (!lastOneClick) lastOneClick = verifyRes;
        eventLog.record({
          level: 'info',
          category: source === 'boot' ? 'boot' : 'heal',
          code: `${source}.verified`,
          message: verifyRes.summary || 'Official profile & tunnel verified.',
          detail: verifyRes.doctor?.detail || '',
        });
        return;
      }

      if (prof.valid && prof.hasApiKeyRef && !verifyRes?.needsInput) {
        const repairRes = await startupRegistration.observe(() => runOneClickSetupAndHeal({
          backgroundRepair: true,
          dataDir: opts.dataDir,
          port: boundPort,
          mode: effectiveMode,
          profile: effectiveProfile,
          allowDownload: opts.allowDownload !== false,
          skipPersistence: Boolean(opts.skipPersistence),
          isPaused: () => bridge.security.isPaused(),
          onEvent: ev => eventLog.record(ev),
          onHealTunnel: async ({ tunnelClientPath, profile: healProfile }) => {
            const healAlias = String(healProfile || effectiveProfile).trim() || DEFAULT_OPENAI_PROFILE;
            if (supervisor && typeof supervisor.restart === 'function') {
              await supervisor.restart({ tunnelClientPath, targetProfile: healAlias });
            }
          },
        }));
        if (repairRes?.doctor) bootDoctor = repairRes.doctor;
        lastOneClick = repairRes;
        eventLog.record({
          level: repairRes?.ok ? 'info' : 'warn',
          category: 'heal',
          code: repairRes?.ok ? `${source}.healed` : `${source}.heal_incomplete`,
          message: repairRes?.summary || 'Background self-heal completed.',
          detail: formatHealDiagnosticDetail(repairRes),
        });
      } else if (source === 'boot') {
        eventLog.record({
          level: 'info',
          category: 'boot',
          code: 'boot.needs_config',
          message: 'Official OpenAI tunnel profile not yet configured; waiting for setup.',
        });
      }
    } catch (err) {
      eventLog.record({
        level: 'warn',
        category: 'heal',
        code: `${source}.error`,
        message: sanitizeAuditString(err?.message || err, 180) || 'Background check error',
      });
    } finally {
      bootHealInFlight = false;
    }
  };

  if (!handoffMode && process.env.AC_DISABLE_BOOT_HEAL !== '1') {
    bootHealTimer = setTimeout(() => {
      bootHealTimer = null;
      runBootSelfCheckAndHeal('boot').catch(() => {});
    }, 3000);
    bootHealTimer.unref?.();

    watchdogTimer = setInterval(() => {
      runBootSelfCheckAndHeal('watchdog').catch(() => {});
    }, 15 * 60 * 1000);
    watchdogTimer.unref?.();
  }

  if (!handoffMode && savedConfig.publicEndpoint?.enabled && !initialPaused && !bridge.security.isPaused()) {
    const savedPe = savedConfig.publicEndpoint;
    const restorePublicEndpoint = (backoffMs = 10000) => {
      if (bridge.security.isPaused()) return;
      const token = bootRestoreToken;
      ensurePublicEndpointManager()
        .enable({
          provider: savedPe.provider || 'cloudflare-quick',
          hostname: savedPe.hostname || '',
          relayUrl: savedPe.relayUrl || '',
          backupProvider: savedPe.backupProvider || '',
          backupHostname: savedPe.backupHostname || '',
          allowDownload: true,
        })
        .then(next => {
          if (token !== bootRestoreToken) return;
          publicEndpointInitialized = true;
          bridge.setPublicEndpoint(next);
          writeNonSecretConfig(boundPort);
        })
        .catch(err => {
          if (token !== bootRestoreToken) return;
          const msg = sanitizeAuditString(err?.message || err, 180);
          const code = msg.split(':')[0] || 'public_endpoint_error';
          eventLog.record({
            level: 'warn',
            category: 'relay',
            code: `boot.public_endpoint_${code}`,
            message: msg,
          });
          bridge.setPublicEndpoint({
            enabled: true,
            provider: savedPe.provider || 'cloudflare-quick',
            hostname: savedPe.hostname || '',
            url: savedPe.relayUrl || '',
            state: 'error',
            error: code,
            detail: msg,
          });
          if (
            !bridge.security.isPaused()
            && !['worker_relay_auth_failed', 'worker_relay_secret_required', 'invalid_worker_relay_url', 'cloudflare_token_required', 'invalid_public_hostname', 'tailscale_not_installed', 'tailscale_not_signed_in', 'public_endpoint_superseded', 'cloudflared_not_installed'].includes(code)
          ) {
            bootRetryTimer = setTimeout(() => {
              bootRetryTimer = null;
              if (token !== bootRestoreToken || bridge.security.isPaused()) return;
              if (ensurePublicEndpointManager().getState().enabled) return;
              restorePublicEndpoint(Math.min(30000, Math.round(backoffMs * 1.5)));
            }, backoffMs);
            bootRetryTimer.unref?.();
          }
        });
    };
    restorePublicEndpoint();
  }

  const readyInfo = {
    ok: true,
    uiUrl: `http://127.0.0.1:${started.port}/ui`,
    mcpUrl: `${supervisor?.info?.baseUrl || `http://127.0.0.1:${started.port}`}/mcp`,
    tunnelMode: supervisor?.info?.mode || effectiveMode,
    pinFile: bridge.oauth.files.pinFile,
  };
  if (!handoffMode) console.log(JSON.stringify(readyInfo));

  let shutdownPromise = null;
  const sendIpc = message => {
    if (!process.connected) return;
    process.send({ protocolVersion: 1, ...message }, () => {});
  };
  const shutdown = (signalName = 'SIGTERM', requestId = null) => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      appendSanitizedDaemonLog(opts.dataDir, 'INFO', `Daemon shutting down (${signalName})`);
      try {
        eventLog.record({ level: 'info', category: 'daemon', code: 'daemon.shutdown', message: `Bridge stopping (${signalName})` });
      } catch { /* ignore */ }
      bootRestoreToken += 1;
      if (bootRetryTimer) { clearTimeout(bootRetryTimer); bootRetryTimer = null; }
      if (bootHealTimer) { clearTimeout(bootHealTimer); bootHealTimer = null; }
      if (watchdogTimer) { clearInterval(watchdogTimer); watchdogTimer = null; }
      const failures = [];
      try { await publicEndpointManager?.stop({ clearSecrets: false }); } catch (error) { failures.push('public-endpoint'); }
      try { await supervisor?.stop(); } catch (error) { failures.push('tunnel'); }
      if (signalName !== 'idle-upgrade') {
        try { await bridge.stop(); } catch (error) { failures.push('bridge'); }
      }
      clearLiveBridgePortIfOwned(opts.dataDir);
      try { await instanceFence.release(); } catch { /* ignore */ }
      if (requestId) sendIpc({ type: 'shutdown-ack', requestId, generation: 1, pid: process.pid });
      if (failures.length) {
        sendIpc({ type: 'fatal', code: 'shutdown-failed', detail: failures.join(','), pid: process.pid });
        process.exit(1);
      }
      process.exit(0);
    })();
    return shutdownPromise;
  };
  process.once('SIGINT', () => { void shutdown('SIGINT'); });
  process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
  if (process.connected && Number.isInteger(runtimeOpts.supervisorPid)) {
    process.once('disconnect', () => { void shutdown('ipc-disconnect'); });
  }

  if (process.connected && activeReleaseId && runtimeOpts.verifyHandoff) {
    let transferring = false;
    process.on('message', async message => {
      if (!message || typeof message !== 'object') return;
      if (message.protocolVersion !== undefined && message.protocolVersion !== 1) {
        sendIpc({ type: 'fatal', code: 'protocol-unsupported', requestId: message.requestId, pid: process.pid });
        return;
      }
      if (message.type === 'shutdown') {
        await shutdown('ipc-shutdown', message.requestId);
        return;
      }
      if (message.type === 'bridge-upgrade-prepare-commit') {
        if (!handoffMode || transferring) return;
        transferring = true;
        if (effectiveMode === 'openai') {
          await startOrAttachSupervisor();
          const deadline = Date.now() + 10_000;
          while (Date.now() < deadline) {
            const readiness = currentUpgradeReadiness();
            if (readiness.tunnelReady && readiness.officialProfileValid && readiness.managedCommandMatch && readiness.startupRegistrationVerified && !readiness.profileHold) {
              sendIpc({ type: 'bridge-upgrade-tunnel-ready', requestId: message.requestId, generation: message.generation, releaseId: activeReleaseId, bindingHash: readiness.bindingHash });
              return;
            }
            await new Promise(resolve => setTimeout(resolve, 100));
          }
          sendIpc({ type: 'fatal', code: 'handoff-tunnel-timeout', requestId: message.requestId, generation: message.generation, releaseId: activeReleaseId });
          process.exitCode = 1;
          await shutdown('handoff-failed');
          return;
        }
        sendIpc({ type: 'bridge-upgrade-tunnel-ready', requestId: message.requestId, generation: message.generation, releaseId: activeReleaseId, bindingHash: currentUpgradeReadiness().bindingHash });
        return;
      }
      if (message.type === 'bridge-upgrade-commit') {
        if (!handoffMode || !transferring) return;
        bridge.openAdmission();
        sendIpc({ type: 'bridge-upgrade-committed', requestId: message.requestId, generation: message.generation, releaseId: activeReleaseId, pid: process.pid });
        transferring = false;
        return;
      }
      if (message.type !== 'bridge-upgrade-if-idle' || transferring) return;
      const defer = reason => {
        if (!process.connected) return;
        const reply = { type: 'bridge-upgrade-deferred', reason, requestId: message.requestId };
        if (message.protocolVersion === 1) Object.assign(reply, { protocolVersion: 1, generation: message.generation, from: activeReleaseId });
        process.send(reply, () => {});
      };
      try {
        if (message.from !== activeReleaseId || runtimeOpts.verifyHandoff(message.to) !== true) return defer('identity');
        if (message.bindingHash && message.bindingHash !== currentUpgradeReadiness().bindingHash) return defer('identity');
      } catch { return defer('integrity'); }
      transferring = true;
      const bindingOk = () => !message.bindingHash || currentUpgradeReadiness().bindingHash === message.bindingHash;
      if (bootHealInFlight || !await bridge.stopForUpgradeIfIdle(bindingOk)) {
        transferring = false;
        return defer('busy');
      }
      if (message.protocolVersion === 1) {
        sendIpc({ type: 'bridge-upgrade-accepted', from: activeReleaseId, to: message.to, requestId: message.requestId, generation: message.generation });
      } else if (process.connected) {
        process.send({ type: 'bridge-upgrade-accepted', from: activeReleaseId, to: message.to, requestId: message.requestId }, () => {});
      }
      await shutdown('idle-upgrade');
    });
    if (Number.isInteger(runtimeOpts.supervisorPid)) {
      sendIpc({ type: 'ready', releaseId: activeReleaseId, port: started.port, pid: process.pid,
        supervisorPid: runtimeOpts.supervisorPid, binding: currentUpgradeReadiness() });
      sendIpc({ type: 'bridge-upgrade-capable', releaseId: activeReleaseId, port: started.port, pid: process.pid,
        supervisorPid: runtimeOpts.supervisorPid, binding: currentUpgradeReadiness() });
    } else {
      process.send({ type: 'bridge-upgrade-capable', releaseId: activeReleaseId, port: started.port }, () => {});
    }
  }
  } catch (startupErr) {
    if (process.connected) {
      process.send({ type: 'fatal', protocolVersion: 1, code: 'startup-failed', detail: sanitizeAuditString(startupErr?.message || startupErr, 180), pid: process.pid }, () => {});
    }
    try { await instanceFence.release(); } catch { /* ignore */ }
    throw startupErr;
  }
}

export function formatHealDiagnosticDetail(repairRes) {
  const doctorDetail = sanitizeAuditString(repairRes?.doctor?.detail || '', 120);
  if (repairRes?.ok) return sanitizeAuditString(repairRes?.doctor?.detail || '', 200);
  const steps = Array.isArray(repairRes?.steps) ? repairRes.steps : [];
  const counts = { pass: 0, fail: 0, warn: 0, action: 0 };
  const failing = [];
  const warnings = [];
  for (const step of steps) {
    const id = String(step?.id || '').trim();
    const status = String(step?.status || '').toLowerCase();
    if (status === 'pass' || status === 'fixed') counts.pass += 1;
    else if (status === 'fail') { counts.fail += 1; if (id) failing.push(id); }
    else if (status === 'action_needed') { counts.action += 1; if (id) failing.push(`${id}:action`); }
    else if (status === 'warn') { counts.warn += 1; if (id) warnings.push(id); }
  }
  const parts = [];
  if (failing.length) parts.push(`failed=${failing.join(',')}`);
  if (warnings.length) parts.push(`warn=${warnings.join(',')}`);
  const failedIds = Array.isArray(repairRes?.doctor?.failedIds)
    ? repairRes.doctor.failedIds.map(id => String(id || '').trim()).filter(Boolean)
    : [];
  if (failedIds.length) parts.push(`doctorFail=${failedIds.join(',')}`);
  if (repairRes?.pollOverdue) parts.push('poll=overdue');
  else if (repairRes?.pollRetrying) parts.push('poll=retrying');
  else if (repairRes?.tunnelReady === false) parts.push(`tunnel=not_ready(${repairRes?.mcpHealth || 'unknown'})`);
  if (repairRes?.paused) parts.push('paused=true');
  if (repairRes?.profileHold) parts.push(`hold=${repairRes.profileHold}`);
  if (Array.isArray(repairRes?.needs) && repairRes.needs.length) parts.push(`needs=${repairRes.needs.join(',')}`);
  if (steps.length) {
    parts.push(`steps=${counts.pass}ok/${counts.fail}fail/${counts.warn}warn${counts.action ? `/${counts.action}act` : ''}`);
  }
  if (doctorDetail) parts.push(doctorDetail);
  return sanitizeAuditString(parts.join(' | '), 200);
}

// Windows can pass an 8.3 alias in argv while ESM resolves the long path.
function isCliEntry() {
  if (import.meta.main !== undefined) return import.meta.main;
  const entry = process.argv[1];
  if (!entry || entry === '-') return false;
  try {
    return fs.realpathSync.native(entry) === fs.realpathSync.native(fileURLToPath(import.meta.url));
  } catch { return false; }
}

if (isCliEntry()) {
  runBridgeCli(process.argv.slice(2)).catch(err => {
    const knownArgErrors = new Set([
      'workspace_path_required',
      'invalid_browser_policy_subcommand',
      'invalid_preset',
      'invalid_limit_mb',
      'invalid_snapshot_id',
    ]);
    if (knownArgErrors.has(err?.message)) {
      console.error(JSON.stringify({ ok: false, error: err.message }));
      process.exit(1);
    }
    let dataDir = defaultDataDir();
    try {
      dataDir = parseBridgeCliArgs(process.argv.slice(2)).dataDir;
    } catch { /* ignore invalid CLI flags during fatal error logging */ }
    const clean = sanitizeAuditString(err?.stack || err?.message || err, 220) || 'fatal_startup_error';
    appendSanitizedDaemonLog(dataDir, 'ERROR', `Fatal CLI error: ${clean}`);
    try {
      const eventLog = createBridgeEventLog({ dataDir });
      eventLog.record({ level: 'error', category: 'daemon', code: 'daemon.fatal', message: clean });
    } catch { /* ignore */ }
    console.error(JSON.stringify({ ok: false, error: sanitizeAuditString(err?.message || err, 180) }));
    process.exit(1);
  });
}
