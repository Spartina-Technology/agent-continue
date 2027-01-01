import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  createWindowsFullMcpRuntime, resolveWorkspaceScope, workspaceCallAllowed, inspectMcpRequest, completeMcpResult, formatSshAuditArgs, validatePowerShellCallArgs,
} from '../native/desktop-commander/windows-full-mcp.mjs';
import {
  COMPUTER_USE_TOOLS,
  TASK_ID_RE,
  annotateToolDefinition,
  createSecurityGuard,
  readAuditReceipts,
  sanitizeAuditString,
} from './mcp-security.mjs';
import {
  DAEMON_LOG_FILENAME,
  INSTALL_LOG_FILENAME,
  TRAY_LOG_FILENAME,
  appendSanitizedDaemonLog,
  createBridgeEventLog,
  createClientReadCheck,
  clientReadStep,
  projectInstallationReview,
  getLogFileMeta,
  readSanitizedLogTail,
} from './bridge-events.mjs';
import { createOAuth21Server } from './oauth-server.mjs';
import { createExtensionPairing, writePairCodeFile } from './extension-pairing.mjs';
import {
  DEFAULT_OPENAI_PROFILE,
  PINNED_TUNNEL_CLIENT_VERSION,
  discoverOfficialProfiles,
  inspectOfficialProfile,
  parseSemverTuple,
  parseTunnelClientVersion,
  runOneClickSetupAndHeal,
} from './one-click-engine.mjs';
import {
  applyExtensionUpdateToDir,
  checkLatestReleaseMetadata,
  compareSemver as compareStrictSemver,
  readAutoUpdateControl,
  readAutoUpdateState,
  readExtensionUpdateState,
  readExtensionUpdateTarget,
  validateExtensionInstallDir,
  writeExtensionUpdateTarget,
} from './auto-update.mjs';
import { detectAvailableTransports } from './tunnel-supervisor.mjs';
import { parseTailscaleFunnelEnableUrl } from './public-endpoint.mjs';
import { UPSTREAM_ID_RE, createUpstreamMcpFederation, parseFederatedToolName } from './upstream-mcp-federation.mjs';
import { createBrowserResourceGovernor, createResourceCoordinator } from './continuity-diagnostics.mjs';

const BRIDGE_VERSION = '6.8.7';
const SESSION_IDLE_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_MCP_SESSIONS = 256;

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const PROXY_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'cf-connecting-ip', 'cf-ray', 'forwarded', 'x-real-ip', 'true-client-ip', 'x-tailscale-user', 'tailscale-user-login', 'x-agent-continue-relay'];

function isLoopbackAddress(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function isLoopbackHostHeader(host) {
  if (typeof host !== 'string') return false;
  return /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(host.trim());
}

function isStrictlyLocalRequest(req) {
  if (!isLoopbackAddress(req.socket?.remoteAddress || '')) return false;
  if (!isLoopbackHostHeader(req.headers.host || '')) return false;
  for (const h of PROXY_HEADERS) {
    if (req.headers[h] !== undefined) return false;
  }
  return true;
}

function isPrivilegedExtensionGet(req, reqOrigin) {
  return req.method === 'GET'
    && !reqOrigin
    && req.headers['sec-fetch-site'] === 'none'
    && req.headers['sec-fetch-mode'] === 'cors';
}

function readBody(req, maxBytes = MAX_BODY_BYTES, { destroyOnLimit = true } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        if (!settled) {
          settled = true;
          reject(new Error('payload_too_large'));
          if (destroyOnLimit) req.destroy();
          else req.resume();
        }
        return;
      }
      if (!settled) chunks.push(chunk);
    });
    req.on('end', () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks).toString('utf8'));
      }
    });
    req.on('error', err => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

function peekJsonRpcMethod(req, maxBytes = 4096) {
  if (!req || req.readableEnded) return Promise.resolve('');
  return new Promise(resolve => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = out => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onFail);
      req.off('close', onFail);
      resolve(out);
    };
    const onData = chunk => {
      total += chunk.length;
      if (total <= maxBytes) chunks.push(chunk);
    };
    const onEnd = () => {
      if (total === 0 || total > maxBytes) return finish('');
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const target = Array.isArray(parsed) ? parsed[0] : parsed;
        const m = target && typeof target === 'object' ? target.method : '';
        finish(typeof m === 'string' && /^[a-zA-Z0-9_./-]{1,40}$/.test(m) ? m : '');
      } catch {
        finish('');
      }
    };
    const onFail = () => finish('');
    const timer = setTimeout(() => finish(''), 400);
    timer.unref?.();
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onFail);
    req.on('close', onFail);
  });
}

function sendJson(res, status, data, extraHeaders = {}) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(payload);
}

function sendCorsHeaders(req) {
  const origin = req.headers.origin;
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Mcp-Method, Mcp-Name',
    'Access-Control-Expose-Headers': 'Mcp-Session-Id, WWW-Authenticate',
  };
  if (typeof origin === 'string' && origin) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Vary'] = 'Origin';
  }
  return headers;
}

function matchesMcpName(header, value) {
  if (value === undefined) return header === undefined;
  if (typeof header !== 'string' || typeof value !== 'string') return false;
  // Compare the canonical UTF-8 representation; Buffer's permissive decoder
  // alone would also accept damaged encodings.
  if (header.startsWith('=?base64?') && header.endsWith('?=')) {
    return header === '=?base64?' + Buffer.from(value, 'utf8').toString('base64') + '?=';
  }
  return header === value;
}

function isAllowedLocalUiOrigin(originHeader, boundPort) {
  if (originHeader === undefined || originHeader === null || originHeader === '') return true;
  if (typeof originHeader !== 'string') return false;
  const trimmed = originHeader.trim();
  if (!trimmed) return true;
  return trimmed === `http://127.0.0.1:${boundPort}`
    || trimmed === `http://localhost:${boundPort}`
    || trimmed === `http://[::1]:${boundPort}`;
}

function buildDotMaintenancePrompt(mcpUrl, locale = 'en') {
  if (locale === 'zh_CN' || locale === 'zh') {
    return [
      '请立即检查并维持这台 Windows 电脑上的 Agent Continue Windows Bridge 26 工具连接（18 核心工具 + 8 可开关桌面 Computer Use，含 PowerShell + OpenSSH）：',
      '1. 先调用 `windows_status` 确认主机名、当前登录 Windows 用户名及 PowerShell 可用状态。',
      '2. 调用 `windows_powershell`（多步命令优先使用 `windows_powershell` 的 `batch` 数组以减少往返）执行 `$PSVersionTable.PSVersion; Get-Location` 与 `Get-Command ssh`，验证 PowerShell 全权限执行与 OpenSSH 跳板能力（后续可使用 `ssh_exec` / `research_ssh` 连接远程 Linux 服务器）。',
      '3. 若操作员已开启桌面 Computer Use，可在当前登录桌面中按需验证 `desktop_list_windows`、`desktop_screenshot`、`desktop_ui_tree`、`desktop_browser_open`；日常交互优先使用 `deliveryMode: "background"` 与 `elementToken`，避免无谓抢占前台焦点（`desktop_focus_window`）。',
      '4. 若使用 Gemini / Claude 或自定义 HTTP MCP，请确认公网 HTTPS `/readyz` 与 `/.well-known/oauth-protected-resource` 的 OAuth 2.1 DCR + Operator PIN 鉴权正常；若使用 OpenAI 官方隧道，请用 `tunnel-client doctor --json` 检查现有 profile，确认 `mcp.stdio_send_initialized_notification: true` 与唯一客户端进程。',
      '5. 安全边界：严禁覆盖现有 profile、修改企业/校园网 VPN 路由或 SSH 跳板配置、绕过急停开关，或未经用户明确确认自行创建系统计划任务/后台定时任务；工具更新后请提示用户在客户端刷新连接。',
      '6. 在报告结果前，逐项简明汇报实际观测到的 26 工具（18 核心 + 8 可开关 Computer Use）与通道健康回执。',
      mcpUrl ? `（当前接入地址：${mcpUrl}）` : '',
    ].filter(Boolean).join('\n');
  }
  return [
    'Please verify and maintain our Agent Continue Windows Bridge MCP connection right now (26 tools: 18 core + 8 toggleable Computer Use, with PowerShell + OpenSSH):',
    '1. Call `windows_status` to confirm hostname, current Windows username, and PowerShell availability.',
    '2. Call `windows_powershell` (prefer `windows_powershell` `batch` for multi-step commands to reduce round-trips) with `$PSVersionTable.PSVersion; Get-Location` and `Get-Command ssh` so you can use `ssh_exec` / `research_ssh` for remote Linux SSH hosts.',
    '3. When Computer Use is enabled by the operator, verify desktop automation (`desktop_list_windows`, `desktop_screenshot`, `desktop_ui_tree`, `desktop_browser_open`) inside the interactive Windows session; prefer `deliveryMode: "background"` with `elementToken` to avoid unnecessary `desktop_focus_window` focus steals.',
    '4. For Gemini / Claude / custom HTTPS MCP clients, verify public HTTPS `/readyz` and `/.well-known/oauth-protected-resource` OAuth 2.1 DCR + Operator PIN readiness; for OpenAI official tunnel checks, inspect the existing profile with `tunnel-client doctor --json` and confirm `mcp.stdio_send_initialized_notification: true` with a single client process.',
    '5. Safety boundaries: never overwrite profiles, alter corporate/campus VPN routes or SSH jump hosts, override Kill Switch pauses, or create OS Scheduled Tasks or background automation unless explicitly approved by the user; remind users to refresh plugins after upgrades.',
    '6. Report back the verified 26-tool (18 core + 8 toggleable Computer Use) and transport readiness concisely.',
    mcpUrl ? `(Connected via ${mcpUrl})` : '',
  ].filter(Boolean).join('\n');
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeInlineJson(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

function normalizeBackupPayload(raw) {
  const b = raw && typeof raw === 'object' ? raw : {};
  const cleanUrl = typeof b.url === 'string' ? b.url.trim().replace(/\/+$/, '') : '';
  const cleanMcpUrl = typeof b.mcpUrl === 'string' && b.mcpUrl.trim()
    ? b.mcpUrl.trim().replace(/\/+$/, '')
    : (cleanUrl ? `${cleanUrl}/mcp` : '');
  return {
    enabled: Boolean(b.enabled),
    provider: String(b.provider || ''),
    mode: String(b.mode || ''),
    hostname: String(b.hostname || ''),
    state: String(b.state || 'stopped'),
    activeFailover: Boolean(b.activeFailover),
    url: cleanUrl,
    mcpUrl: cleanMcpUrl,
    stable: Boolean(b.stable),
    urlChangedAt: b.urlChangedAt ?? null,
    detail: sanitizeAuditString(b.detail || '', 180),
    error: sanitizeAuditString(b.error || '', 120),
    enableUrl: parseTailscaleFunnelEnableUrl(b.enableUrl || ''),
  };
}

// A shared signal for paired extensions. Never expose the machine's memory sizes.
export function nextMemoryPressure(previous, free, total) {
  if (!Number.isFinite(total) || !Number.isFinite(free) || total <= 0 || free < 0 || free > total) return false;
  const threshold = Math.min(total * 0.08, 3 * 1024 ** 3);
  return free < (previous ? 1.5 * threshold : threshold);
}

export function createStreamableHttpBridge(options = {}) {
  const dataDir = options.dataDir;
  if (typeof dataDir !== 'string' || !dataDir) {
    throw new Error('bridge_data_dir_required');
  }
  const host = options.host ?? '127.0.0.1';
  const port = Number.isInteger(options.port) ? options.port : 39140;
  const now = options.now ?? (() => Date.now());
  const resourceCoordinator = createResourceCoordinator({
    now,
    ...(typeof options.getMemoryInfo === 'function' ? { getMemoryInfo: options.getMemoryInfo } : {}),
  });
  let publicBaseUrl = typeof options.publicBaseUrl === 'string' && options.publicBaseUrl ? options.publicBaseUrl.replace(/\/+$/, '') : '';
  const startupMode = typeof options.tunnelMode === 'string' ? options.tunnelMode : 'openai';
  let tunnelMode = startupMode;
  let tunnelDetail = typeof options.tunnelDetail === 'string' ? options.tunnelDetail : '';
  let publicEndpointState = options.initialPublicEndpoint && typeof options.initialPublicEndpoint === 'object'
    ? {
        ...options.initialPublicEndpoint,
        backup: normalizeBackupPayload(options.initialPublicEndpoint.backup),
      }
    : {
        enabled: false,
        provider: 'cloudflare-quick',
        hostname: '',
        state: 'stopped',
        url: '',
        mcpUrl: '',
        stable: false,
        urlChangedAt: null,
        detail: 'Public HTTPS endpoint disabled (loopback & OpenAI tunnel unaffected).',
        error: '',
        enableUrl: '',
        backup: normalizeBackupPayload(null),
      };
  let publicEndpointUrl = typeof (publicEndpointState.url ?? publicEndpointState.publicUrl) === 'string'
    ? String(publicEndpointState.url ?? publicEndpointState.publicUrl).replace(/\/+$/, '')
    : '';
  let backupEndpointUrl = (
    publicEndpointState.enabled
    && publicEndpointState.backup?.enabled
    && publicEndpointState.backup?.state === 'running'
    && publicEndpointState.backup?.url
  )
    ? publicEndpointState.backup.url
    : '';
  const openaiProfile = typeof options.openaiProfile === 'string' && options.openaiProfile.trim()
    ? options.openaiProfile.trim()
    : DEFAULT_OPENAI_PROFILE;
  let lastOneClick = null;
  let oneClickInFlight = false;

  const releaseId = typeof options.releaseId === 'string' && options.releaseId.trim()
    ? options.releaseId.trim()
    : '';
  const deferLocalTokenWrite = options.deferLocalTokenWrite === true;

  fs.mkdirSync(dataDir, { recursive: true });
  const localControlToken = crypto.randomBytes(24).toString('hex');
  const localTokenFile = path.join(dataDir, 'local-control-token.txt');
  function writeLocalControlTokenAtomic() {
    try {
      if (fs.lstatSync(localTokenFile).isSymbolicLink()) return;
    } catch { /* target does not exist yet */ }
    const tmp = `${localTokenFile}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.writeFileSync(tmp, localControlToken + '\n', { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, localTokenFile);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw err;
    }
  }
  if (!deferLocalTokenWrite) {
    writeLocalControlTokenAtomic();
  }

  const oauth = createOAuth21Server({
    dataDir,
    now,
    allowedRedirectHosts: options.allowedRedirectHosts,
    onRejectedRedirect(info) {
      const host = typeof info === 'string' ? info : String(info?.host || '');
      security.recordAudit({
        principal: 'oauth',
        toolName: 'oauth_redirect',
        args: { host },
        outcome: 'blocked',
        reason: 'redirect_uri_host_not_allowed',
        durationMs: 0,
      });
    },
  });

  const extPairing = createExtensionPairing({
    dataDir,
    now,
    allowedExtensionOrigins: options.allowedExtensionOrigins,
  });

  const policyFilePath = path.join(dataDir, 'bridge-policy.json');
  const security = createSecurityGuard({
    platform: options.platform ?? process.platform,
    homedir: options.homedir,
    fullAccess: options.fullAccess !== false,
    workspaceReadOnly: options.workspaceReadOnly,
    protectSensitivePaths: options.protectSensitivePaths === undefined ? true : options.protectSensitivePaths,
    workspaceRoots: options.workspaceRoots,
    paused: options.paused === true,
    computerUseEnabled: typeof options.computerUseEnabled === 'boolean' ? options.computerUseEnabled : undefined,
    ...(typeof options.toolApprovalMode === 'string' ? { toolApprovalMode: options.toolApprovalMode } : {}),
    policyFilePath,
    auditLogPath: path.join(dataDir, 'audit.jsonl'),
    ...(Number.isFinite(options.maxAuditFileBytes) ? { maxAuditFileBytes: options.maxAuditFileBytes } : {}),
    now,
  });

  const eventLog = options.eventLog || createBridgeEventLog({ dataDir, now });
  const browserPolicyGovernor = options.browserPolicyGovernor ?? createBrowserResourceGovernor({
    dataDir,
    eventLog,
    now,
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
  });
  let browserPolicyInFlight = false;
  const auditDiskCache = { key: '', rows: [] };

  function readCachedDiskAuditRows(auditLogPath) {
    const rotatedPath = `${auditLogPath.replace(/\.jsonl$/i, '')}.previous.jsonl`;
    const statPart = filePath => {
      try {
        const st = fs.lstatSync(filePath);
        if (!st.isFile() || st.isSymbolicLink()) return 'nonfile';
        return `${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
      } catch (err) {
        if (err?.code === 'ENOENT') return 'missing';
        return null;
      }
    };
    const curPart = statPart(auditLogPath);
    const rotPart = statPart(rotatedPath);
    if (curPart === null || rotPart === null) {
      return readAuditReceipts({ auditLogPath, limit: 200 });
    }
    const cacheKey = `${auditLogPath}|${curPart}|${rotPart}`;
    if (auditDiskCache.key === cacheKey) {
      return auditDiskCache.rows;
    }
    const rows = readAuditReceipts({ auditLogPath, limit: 200 });
    auditDiskCache.key = cacheKey;
    auditDiskCache.rows = rows;
    return rows;
  }
  const upstreamFederation = options.upstreamFederation ?? createUpstreamMcpFederation({
    dataDir,
    eventLog,
    env: options.env,
    fetchImpl: options.federationFetchImpl ?? options.fetchImpl,
    lookupImpl: options.federationLookupImpl ?? options.lookupImpl,
    now,
  });
  const clientRead = createClientReadCheck({dataDir, now, context:() => {
    if (security.isPaused()) return {code:'bridge-paused'};
    if (oneClickInFlight || selfTestInFlight) return {code:'busy'};
    return options.getClientReadContext?.(buildStatusPayload({includeSecrets:false}));
  }});

  const mcpRuntime = createWindowsFullMcpRuntime({
    auditLogPath: path.join(dataDir, 'audit.jsonl'),
    protectSensitivePaths: options.protectSensitivePaths === undefined ? true : options.protectSensitivePaths,
    deferIdempotencyLockRelease: true,
    ...(options.mcpRuntimeOptions || {}),
    browserPolicyProvider: () => browserPolicyGovernor.getMcpSummary(),
    policyFilePath,
    enforceSecurity: false,
  });
  const sessions = new Map();
  const activeSseStreams = new Set();
  const selfTestTokens = new Map();
  const EVENT_LOOP_LAG_INTERVAL_MS = 10_000;
  let lastEventLoopLagMs = 0;
  let lagTimer = null;
  let lagExpectedAt = 0;
  function startEventLoopLagTracker() {
    if (lagTimer) return;
    lagExpectedAt = performance.now() + EVENT_LOOP_LAG_INTERVAL_MS;
    lagTimer = setInterval(() => {
      const actual = performance.now();
      const drift = Math.max(0, actual - lagExpectedAt);
      lastEventLoopLagMs = Math.round(drift * 10) / 10;
      lagExpectedAt = actual + EVENT_LOOP_LAG_INTERVAL_MS;
    }, EVENT_LOOP_LAG_INTERVAL_MS);
    lagTimer.unref?.();
  }
  function stopEventLoopLagTracker() {
    if (lagTimer) {
      clearInterval(lagTimer);
      lagTimer = null;
    }
  }
  let selfTestInFlight = false;
  let extensionUpdateInFlight = false;
  let updateCheckInFlight = null;
  let lastForcedUpdateCheckAt = 0;
  const UPDATE_CHECK_COOLDOWN_MS = 60 * 1000;
  const UPDATE_CACHE_FRESH_MS = 24 * 60 * 60 * 1000;
  const TUNNEL_CLIENT_CACHE_TTL_MS = 5 * 60 * 1000;
  let tunnelClientCache = { key: '', checkedAt: 0, value: null };
  let lastSelfTest = null;

  function resolveTunnelClientStatus(rawTransports = null) {
    if (typeof options.getTunnelClientStatus === 'function') {
      try {
        const injected = options.getTunnelClientStatus();
        if (injected && typeof injected === 'object') {
          const pinned = typeof injected.pinnedVersion === 'string' && injected.pinnedVersion
            ? injected.pinnedVersion
            : PINNED_TUNNEL_CLIENT_VERSION;
          const verTuple = parseSemverTuple(injected.version);
          const version = verTuple ? verTuple.join('.') : null;
          const cmp = version ? compareStrictSemver(version, pinned) : null;
          const outdated = typeof injected.outdated === 'boolean'
            ? injected.outdated
            : (cmp === null ? null : cmp < 0);
          return {
            installed: Boolean(injected.installed),
            version,
            pinnedVersion: pinned,
            outdated: Boolean(injected.installed) ? outdated : null,
          };
        }
      } catch { /* fall through to default fail-closed result */ }
    }
    const transports = rawTransports || (typeof options.detectTransports === 'function'
      ? options.detectTransports()
      : detectAvailableTransports());
    const exePath = typeof transports?.openai?.path === 'string' && transports.openai.path
      ? transports.openai.path
      : null;
    if (!exePath) {
      return {
        installed: false,
        version: null,
        pinnedVersion: PINNED_TUNNEL_CLIENT_VERSION,
        outdated: null,
      };
    }
    let cacheKey = exePath;
    try {
      const st = fs.statSync(exePath);
      cacheKey = `${exePath}|${st.mtimeMs}|${st.size}`;
    } catch {
      return {
        installed: false,
        version: null,
        pinnedVersion: PINNED_TUNNEL_CLIENT_VERSION,
        outdated: null,
      };
    }
    const ts = now();
    if (tunnelClientCache.key === cacheKey && tunnelClientCache.value && (ts - tunnelClientCache.checkedAt) < TUNNEL_CLIENT_CACHE_TTL_MS) {
      return tunnelClientCache.value;
    }
    let rawVersion = null;
    try {
      const parseVer = typeof options.parseTunnelClientVersion === 'function'
        ? options.parseTunnelClientVersion
        : parseTunnelClientVersion;
      rawVersion = parseVer(exePath);
    } catch {
      rawVersion = null;
    }
    const verTuple = parseSemverTuple(rawVersion);
    const version = verTuple ? verTuple.join('.') : null;
    const cmp = version ? compareStrictSemver(version, PINNED_TUNNEL_CLIENT_VERSION) : null;
    const result = {
      installed: true,
      version,
      pinnedVersion: PINNED_TUNNEL_CLIENT_VERSION,
      outdated: cmp === null ? null : cmp < 0,
    };
    tunnelClientCache = { key: cacheKey, checkedAt: ts, value: result };
    return result;
  }

  function buildUpdateStatusPayload({ rawTransports = null } = {}) {
    const bridgeVersion = options.version ?? BRIDGE_VERSION;
    let bridgeAutoUpdate = null;
    if (typeof options.getAutoUpdate === 'function') {
      bridgeAutoUpdate = options.getAutoUpdate();
    } else {
      const st = readAutoUpdateState(dataDir);
      const ctrl = readAutoUpdateControl(dataDir, options.env ?? process.env);
      bridgeAutoUpdate = {
        enabled: !ctrl.disabled,
        lastCheckAt: st?.lastCheckAt ?? null,
        lastResult: st?.lastResult ?? null,
        latestVersion: st?.latestVersion ?? null,
        stagedReleaseId: st?.stagedReleaseId ?? null,
        activeReleaseId: st?.activeReleaseId ?? (releaseId || null),
        lastError: st?.lastError ?? null,
        nextCheckAt: st?.nextCheckAt ?? null,
      };
    }
    const extState = readExtensionUpdateState(dataDir);
    const extTarget = readExtensionUpdateTarget(dataDir);
    const extensionDirRegistered = Boolean(extTarget?.targetDir);
    const canAutoApply = Boolean(
      extensionDirRegistered
      && !security.isPaused()
      && extState?.latestVersion
      && (extState?.assets?.chromium || extState?.assets?.firefox)
    );
    return {
      ok: true,
      bridge: {
        currentVersion: bridgeVersion,
        ...(bridgeAutoUpdate && typeof bridgeAutoUpdate === 'object' ? bridgeAutoUpdate : {}),
      },
      extension: extState ? {
        latestVersion: extState.latestVersion,
        tagName: extState.tagName,
        releaseUrl: extState.releaseUrl,
        checkedAt: extState.checkedAt,
        publishedAt: extState.publishedAt,
        lastAppliedVersion: extState.lastAppliedVersion,
        lastAppliedAt: extState.lastAppliedAt,
        reloadRequired: Boolean(extState.reloadRequired),
        lastError: extState.lastError,
        hasChromiumAsset: Boolean(extState.assets?.chromium),
        hasFirefoxAsset: Boolean(extState.assets?.firefox),
      } : null,
      extensionDirRegistered,
      canAutoApply,
      tunnelClient: resolveTunnelClientStatus(rawTransports),
    };
  }

  async function runBoundedUpdateCheck({ force = false } = {}) {
    if (security.isPaused()) {
      return { status: 423, body: { ok: false, error: 'bridge_paused' } };
    }
    const control = readAutoUpdateControl(dataDir, options.env ?? process.env);
    if (!force && control.disabled) {
      return { status: 200, body: { ...buildUpdateStatusPayload(), skipped: 'disabled' } };
    }
    const existing = readExtensionUpdateState(dataDir);
    const ts = now();
    if (!force && existing?.checkedAt) {
      const checkedMs = Date.parse(existing.checkedAt);
      if (Number.isFinite(checkedMs) && (ts - checkedMs) < UPDATE_CACHE_FRESH_MS) {
        return { status: 200, body: buildUpdateStatusPayload() };
      }
    }
    if (updateCheckInFlight) {
      await updateCheckInFlight.catch(() => null);
      return { status: 200, body: buildUpdateStatusPayload() };
    }
    if (lastForcedUpdateCheckAt > 0 && (ts - lastForcedUpdateCheckAt) < UPDATE_CHECK_COOLDOWN_MS) {
      return {
        status: 200,
        body: {
          ...buildUpdateStatusPayload(),
          throttled: true,
          cooldownRemainingMs: Math.max(0, UPDATE_CHECK_COOLDOWN_MS - (ts - lastForcedUpdateCheckAt)),
        },
      };
    }
    lastForcedUpdateCheckAt = ts;
    const checkFn = typeof options.checkLatestReleaseMetadata === 'function'
      ? options.checkLatestReleaseMetadata
      : checkLatestReleaseMetadata;
    const flight = Promise.resolve().then(() => checkFn({
      dataDir,
      fetchImpl: options.updateFetchImpl ?? options.fetchImpl,
      now,
      timeoutMs: 10_000,
      maxRetries: 0,
    }));
    updateCheckInFlight = flight;
    try {
      await flight;
    } catch { /* non-fatal; return current persisted state */ }
    finally {
      if (updateCheckInFlight === flight) updateCheckInFlight = null;
    }
    return { status: 200, body: buildUpdateStatusPayload() };
  }
  let lastRevocationCheck = null;
  let lastRevokeAt = null;
  let boundPort = port;

  function broadcastToolsListChanged() {
    const payload = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}\n\n`;
    for (const entry of [...activeSseStreams]) {
      if (entry.res.writableEnded || entry.res.destroyed) {
        if (entry.timer) clearInterval(entry.timer);
        activeSseStreams.delete(entry);
        continue;
      }
      try {
        entry.res.write(payload);
      } catch {
        if (entry.timer) clearInterval(entry.timer);
        activeSseStreams.delete(entry);
      }
    }
  }

  function closeAllSseStreams() {
    for (const entry of [...activeSseStreams]) {
      if (entry.timer) {
        clearInterval(entry.timer);
        entry.timer = null;
      }
      activeSseStreams.delete(entry);
      try {
        if (!entry.res.writableEnded) entry.res.end();
      } catch { /* ignore */ }
    }
  }

  function expireIdleSessions(ts = now()) {
    for (const [sid, rec] of sessions.entries()) {
      const lastActive = rec?.lastAccessedAt ?? rec?.createdAt ?? 0;
      if (ts - lastActive > SESSION_IDLE_TTL_MS) {
        sessions.delete(sid);
      }
    }
  }

  function reserveSessionSlot() {
    while (sessions.size >= MAX_MCP_SESSIONS) {
      let oldestKey = null;
      let oldestTime = Infinity;
      for (const [sid, rec] of sessions.entries()) {
        const lastActive = rec?.lastAccessedAt ?? rec?.createdAt ?? 0;
        if (lastActive < oldestTime) {
          oldestTime = lastActive;
          oldestKey = sid;
        }
      }
      if (!oldestKey) break;
      sessions.delete(oldestKey);
    }
  }

  function verifyMcpBearer(authHeader) {
    const oauthCheck = oauth.verifyBearerToken(authHeader);
    if (oauthCheck?.ok) return oauthCheck;
    if (typeof authHeader !== 'string' || !authHeader.trim()) {
      return { ok: false, reason: 'missing_header' };
    }
    const m = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    if (!m) {
      return { ok: false, reason: 'invalid_scheme' };
    }
    const rec = selfTestTokens.get(m[1]);
    if (!rec || rec.expiresAt <= now()) {
      if (rec) selfTestTokens.delete(m[1]);
      return { ok: false, reason: oauthCheck?.reason || 'unmatched_token' };
    }
    return { ok: true, principal: 'self-test', selfTest: true };
  }

  function isPublicEndpointActive(endpoint) {
    if (!endpoint || !endpoint.enabled) return false;
    const primaryReady = endpoint.state === 'running' && Boolean(endpoint.url || endpoint.mcpUrl);
    const backupReady = Boolean(endpoint.backup?.enabled && endpoint.backup?.state === 'running' && (endpoint.backup?.url || endpoint.backup?.mcpUrl));
    return primaryReady || backupReady;
  }

  function readPairedExtensionCount() {
    try {
      const tokensPath = extPairing?.files?.tokensPath;
      if (tokensPath && fs.existsSync(tokensPath)) {
        const parsed = JSON.parse(fs.readFileSync(tokensPath, 'utf8'));
        if (Array.isArray(parsed)) {
          return parsed.filter(
            item => item && typeof item.tokenSha256 === 'string' && typeof item.origin === 'string',
          ).length;
        }
      }
    } catch { /* fallback below */ }
    return extPairing.getHelloState()?.paired ? 1 : 0;
  }

  function checkPolicyIntegrity() {
    const secState = security.getState();
    if (secState?.policyReadFailed) {
      return { ok: false, reason: 'policy_read_failed' };
    }
    try {
      if (fs.existsSync(policyFilePath)) {
        if (fs.lstatSync(policyFilePath).isSymbolicLink()) {
          return { ok: false, reason: 'policy_symlink_rejected' };
        }
        const raw = JSON.parse(fs.readFileSync(policyFilePath, 'utf8'));
        if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
            (raw.toolApprovalMode !== undefined && raw.toolApprovalMode !== 'auto' && raw.toolApprovalMode !== 'strict')) {
          return { ok: false, reason: 'policy_corrupted' };
        }
      }
      return { ok: true, reason: null };
    } catch {
      return { ok: false, reason: 'policy_unreadable' };
    }
  }

  function resolvePublicOrigin(req) {
    const nonLoopbackBase = (publicBaseUrl && !/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(publicBaseUrl))
      ? publicBaseUrl
      : '';
    const knownOrigins = [publicEndpointUrl, backupEndpointUrl, nonLoopbackBase].filter(Boolean);
    const rawForwardedHost = typeof req.headers['x-forwarded-host'] === 'string'
      ? req.headers['x-forwarded-host'].split(',')[0].trim()
      : '';
    const rawHost = typeof req.headers.host === 'string' ? req.headers.host.trim() : '';
    const candidateHost = (rawForwardedHost || rawHost).toLowerCase();
    if (candidateHost) {
      for (const origin of knownOrigins) {
        try {
          if (new URL(origin).host.toLowerCase() === candidateHost) {
            return origin;
          }
        } catch { /* ignore */ }
      }
    }
    if (publicEndpointState.enabled) {
      if (publicEndpointState.state !== 'running' && backupEndpointUrl) {
        return backupEndpointUrl;
      }
      if (publicEndpointUrl) return publicEndpointUrl;
      if (backupEndpointUrl) return backupEndpointUrl;
    } else if (publicEndpointUrl) {
      return publicEndpointUrl;
    }
    if (nonLoopbackBase) return nonLoopbackBase;
    if (rawHost && !isLoopbackHostHeader(rawHost)) {
      const forwardedProto = typeof req.headers['x-forwarded-proto'] === 'string'
        ? req.headers['x-forwarded-proto'].split(',')[0].trim().toLowerCase()
        : '';
      const proto = forwardedProto === 'https' || forwardedProto === 'http' ? forwardedProto : 'https';
      return `${proto}://${rawHost}`;
    }
    return `http://127.0.0.1:${boundPort}`;
  }

  function hasValidLocalToken(req) {
    const provided = req.headers['x-bridge-local-token'];
    if (typeof provided !== 'string' || provided.length !== localControlToken.length || !/^[a-f0-9]+$/.test(provided)) return false;
    return crypto.timingSafeEqual(Buffer.from(provided, 'utf8'), Buffer.from(localControlToken, 'utf8'));
  }

  function buildExtCorsHeaders(origin) {
    if (!origin) {
      return {
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-Agent-Continue-Ext-Token',
        'Vary': 'Origin',
      };
    }
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Agent-Continue-Ext-Token',
      'Access-Control-Allow-Private-Network': 'true',
      'Access-Control-Max-Age': '600',
      'Vary': 'Origin',
    };
  }

  function buildCapabilitiesPayload(sec = security.getState(), scope = resolveWorkspaceScope(sec, dataDir)) {
    if (scope) {
      return {
        shellAndFiles:false, sshJumpHost:false, computerUse:false, computerUseEnabled:false,
        toolApprovalMode: sec.toolApprovalMode || 'strict',
        paused:Boolean(sec.paused), activeTools:scope.active.length, totalTools:scope.tools.length,
        workspaceTools:scope.active,
        // Legacy HTTP echo is not a managed stdio workspace tool.
        httpDiagnosticTools:sec.paused ? [] : ['echo'],
      };
    }
    return {
      shellAndFiles: !sec.paused,
      sshJumpHost: !sec.paused,
      computerUse: !sec.paused && Boolean(sec.computerUseEnabled),
      computerUseEnabled: Boolean(sec.computerUseEnabled),
      toolApprovalMode: sec.toolApprovalMode || 'strict',
      paused: Boolean(sec.paused),
      activeTools: sec.paused ? 0 : (sec.computerUseEnabled ? 26 : 18),
      totalTools: 26,
    };
  }

  function applyPublicEndpointState(nextState) {
    if (!nextState || typeof nextState !== 'object') return;
    const rawUrl = typeof nextState.url === 'string'
      ? nextState.url
      : (typeof nextState.publicUrl === 'string' ? nextState.publicUrl : '');
    const cleanUrl = rawUrl.trim().replace(/\/+$/, '');
    const stateVal = String(nextState.state || nextState.status || (nextState.enabled ? 'starting' : 'stopped'));
    const nextBackup = nextState.backup !== undefined
      ? normalizeBackupPayload(nextState.backup)
      : normalizeBackupPayload(publicEndpointState.backup);
    publicEndpointState = {
      ...publicEndpointState,
      ...nextState,
      state: stateVal,
      url: cleanUrl,
      mcpUrl: cleanUrl ? `${cleanUrl}/mcp` : '',
      detail: sanitizeAuditString(nextState.detail ?? publicEndpointState.detail ?? '', 180),
      error: sanitizeAuditString(nextState.error ?? nextState.lastError ?? publicEndpointState.error ?? '', 120),
      enableUrl: Object.hasOwn(nextState, 'enableUrl')
        ? parseTailscaleFunnelEnableUrl(nextState.enableUrl || '')
        : (stateVal === 'running' || stateVal === 'stopped' ? '' : parseTailscaleFunnelEnableUrl(publicEndpointState.enableUrl || '')),
      backup: nextBackup,
    };
    publicEndpointUrl = publicEndpointState.enabled && cleanUrl ? cleanUrl : '';
    backupEndpointUrl = (publicEndpointState.enabled && nextBackup.enabled && nextBackup.state === 'running' && nextBackup.url)
      ? nextBackup.url
      : '';
  }

  function getPublicEndpointPayload() {
    const rawUrl = typeof publicEndpointState.url === 'string'
      ? publicEndpointState.url
      : (typeof publicEndpointState.publicUrl === 'string' ? publicEndpointState.publicUrl : '');
    const cleanUrl = rawUrl.trim().replace(/\/+$/, '');
    const provider = String(publicEndpointState.provider || 'cloudflare-quick');
    const stateVal = String(publicEndpointState.state || publicEndpointState.status || (publicEndpointState.enabled ? 'starting' : 'stopped'));
    return {
      enabled: Boolean(publicEndpointState.enabled),
      provider,
      hostname: String(publicEndpointState.hostname || ''),
      state: stateVal,
      url: cleanUrl,
      mcpUrl: cleanUrl ? `${cleanUrl}/mcp` : '',
      stable: typeof publicEndpointState.stable === 'boolean'
        ? publicEndpointState.stable
        : (provider === 'cloudflare-named' || provider === 'cloudflare-worker' || provider === 'tailscale-funnel'),
      urlChangedAt: publicEndpointState.urlChangedAt ?? null,
      detail: sanitizeAuditString(publicEndpointState.detail || '', 180),
      error: sanitizeAuditString(publicEndpointState.error || publicEndpointState.lastError || '', 120),
      enableUrl: parseTailscaleFunnelEnableUrl(publicEndpointState.enableUrl || ''),
      backup: normalizeBackupPayload(publicEndpointState.backup),
    };
  }

  function buildAssistantGuides(effectiveOrigin, localOrigin, endpointPayload) {
    const publicMcpUrl = endpointPayload.enabled && endpointPayload.mcpUrl ? endpointPayload.mcpUrl : '';
    const snippetUrl = publicMcpUrl || `${localOrigin}/mcp`;
    return {
      chatgpt: {
        id: 'chatgpt',
        mode: 'openai-official-tunnel',
        supported: true,
        requiresPublicHttps: false,
      },
      gemini: {
        id: 'gemini',
        mode: 'custom-mcp-oauth',
        supported: true,
        requiresPublicHttps: true,
        connectorUrl: publicMcpUrl,
        authMode: 'oauth21-dcr-or-pin',
        docsPath: 'docs/ASSISTANTS.md',
      },
      claude: {
        id: 'claude',
        mode: 'custom-mcp-oauth',
        supported: true,
        requiresPublicHttps: true,
        connectorUrl: publicMcpUrl,
        callbackUrl: 'https://claude.ai/api/mcp/auth_callback',
        authMode: 'oauth21-dcr-or-pin',
        docsPath: 'docs/ASSISTANTS.md',
      },
      customMcp: {
        id: 'custom-mcp',
        mode: 'cli-api-mcp',
        supported: true,
        requiresPublicHttps: false,
        consumerWebUiCustomMcp: false,
        localUrl: `${localOrigin}/mcp`,
        publicUrl: publicMcpUrl,
        effectiveUrl: `${effectiveOrigin}/mcp`,
        headerName: 'Authorization',
        headerPrefix: 'Bearer ',
        docsPath: 'docs/ASSISTANTS.md',
        configTemplate: {
          mcpServers: {
            'windows-bridge': {
              type: 'http',
              url: snippetUrl,
              headers: {
                Authorization: 'Bearer <REVEAL_IN_LOCAL_CONTROL_CENTER>',
              },
            },
          },
        },
      },
    };
  }

  function sanitizeOneClickForPayload(oc) {
    if (!oc || typeof oc !== 'object') return null;
    return {
      ...oc,
      summary: sanitizeAuditString(oc.summary || '', 220),
      summaryZh: sanitizeAuditString(oc.summaryZh || '', 220),
      steps: Array.isArray(oc.steps)
        ? oc.steps.map(s => ({ ...s, detail: sanitizeAuditString(s?.detail || '', 180) }))
        : [],
      doctor: oc.doctor && typeof oc.doctor === 'object'
        ? {
            ...oc.doctor,
            detail: sanitizeAuditString(oc.doctor.detail || '', 180),
            checks: Array.isArray(oc.doctor.checks)
              ? oc.doctor.checks.slice(0, 32).map(c => ({
                  id: sanitizeAuditString(String(c?.id || 'unknown'), 64) || 'unknown',
                  status: String(c?.status || 'UNKNOWN').toUpperCase(),
                  ...(c?.detail ? { detail: sanitizeAuditString(c.detail, 120) } : {}),
                }))
              : [],
          }
        : null,
    };
  }

  function buildStatusPayload({ includeSecrets = false, includePreflight = false } = {}) {
    const endpoint = getPublicEndpointPayload();
    const localOrigin = `http://127.0.0.1:${boundPort}`;
    const baseOrigin = publicBaseUrl || localOrigin;
    const origin = endpoint.enabled && endpoint.url ? endpoint.url : baseOrigin;
    const prof = inspectOfficialProfile({ profile: openaiProfile, profileDir: options.profileDir });
    const safeProfile = {
      exists: prof.exists,
      alias: prof.alias,
      valid: prof.valid,
      tunnelId: prof.tunnelId || null,
      hasApiKeyRef: Boolean(prof.hasApiKeyRef),
      hasFullMcp: Boolean(prof.hasFullMcp),
      initGateEnabled: Boolean(prof.initGateEnabled),
    };
    const rawLatestOc = typeof options.getLastOneClick === 'function' ? (options.getLastOneClick() || lastOneClick) : lastOneClick;
    const mismatchedCheck = tunnelMode === 'openai' && rawLatestOc && (
      (rawLatestOc.profile && rawLatestOc.profile !== safeProfile.alias) ||
      (rawLatestOc.tunnelId && rawLatestOc.tunnelId !== safeProfile.tunnelId)
    );
    const latestOc = mismatchedCheck ? null : sanitizeOneClickForPayload(rawLatestOc);
    const startupRegistration = options.getStartupRegistrationVerified?.();
    const endpointActive = isPublicEndpointActive(endpoint);
    const liveHealth = typeof options.getTunnelHealth === 'function' ? options.getTunnelHealth() : null;
    // A setup receipt can outlive its tunnel and is never a live sample.
    const tunnelHealth = liveHealth || {
          ready: tunnelMode === 'local' || (tunnelMode !== 'openai' && endpointActive),
          reachable: tunnelMode === 'local' || (tunnelMode !== 'openai' && endpointActive),
          mcpState: tunnelMode === 'openai'
            ? 'not_observed'
            : (tunnelMode === 'local' || endpointActive ? 'not_applicable' : 'disconnected'),
          healthy: tunnelMode === 'local' || (tunnelMode !== 'openai' && endpointActive),
          managed: false,
          restarts: 0,
          profile: tunnelMode === 'openai' ? safeProfile.alias : null,
          checkedAt: null,
        };
    let fleet = typeof options.getFleetStatus === 'function' ? options.getFleetStatus() : null;
    if (!fleet) {
      const discovered = discoverOfficialProfiles({ profileDir: options.profileDir });
      const profiles = discovered.map(p => ({
        alias: p.alias,
        tunnelId: p.tunnelId || null,
        valid: Boolean(p.valid),
        paused: Boolean(p.paused),
        hasFullMcp: Boolean(p.hasFullMcp),
        initGateEnabled: Boolean(p.initGateEnabled),
        ready: p.alias === openaiProfile ? Boolean(tunnelHealth.ready) : false,
        reachable: p.alias === openaiProfile ? Boolean(tunnelHealth.reachable) : false,
        mcpState: p.alias === openaiProfile ? tunnelHealth.mcpState : 'not_observed',
        healthy: p.alias === openaiProfile ? Boolean(tunnelHealth.healthy) : false,
        managed: false,
        restarts: 0,
        isPrimary: p.alias === openaiProfile,
      }));
      fleet = {
        totalProfiles: profiles.length,
        healthyProfiles: profiles.filter(p => p.healthy).length,
        managedChildren: 0,
        profiles,
      };
    }
    const assistantGuides = buildAssistantGuides(origin, localOrigin, endpoint);
    const secState = security.getState();
    const workspace = resolveWorkspaceScope(secState, dataDir);
    const capabilities = buildCapabilitiesPayload(secState, workspace);
    const cuEnabled = capabilities.computerUseEnabled;
    const activeToolCount = capabilities.activeTools;
    const policyCheck = checkPolicyIntegrity();
    const openaiReady = (tunnelMode === 'openai' || Boolean(liveHealth?.ready)) ? Boolean(tunnelHealth?.ready) : false;
    const anyChannelReady = openaiReady || endpointActive || tunnelMode === 'local';
    const identitySnap = typeof oauth.getIdentitySnapshot === 'function'
      ? oauth.getIdentitySnapshot()
      : {
          oauthClientCount: 0,
          oauthClientNames: [],
          activeOAuthTokenCount: 0,
          pinLockedUntil: null,
          hasStaticBearer: Boolean(oauth.getStaticBearerToken()),
        };
    const pairedExtensionCount = readPairedExtensionCount();
    const openaiKeyStored = Boolean(safeProfile.hasApiKeyRef);
    const l2FailingReason = !policyCheck.ok
      ? policyCheck.reason
      : (startupRegistration === false ? 'startup_registration_unverified' : null);
    const l3Mode = endpointActive && tunnelMode !== 'openai'
      ? (endpoint.provider || tunnelMode)
      : tunnelMode;
    const l3State = anyChannelReady
      ? 'ok'
      : (endpoint.state === 'error' || tunnelHealth?.mcpState === 'error' ? 'error' : 'warn');
    const l4Locked = Boolean(identitySnap.pinLockedUntil && identitySnap.pinLockedUntil > now());
    const l4State = l4Locked
      ? 'warn'
      : ((pairedExtensionCount > 0 || identitySnap.oauthClientCount > 0 || openaiKeyStored || identitySnap.hasStaticBearer) ? 'ok' : 'warn');
    const l5State = secState.paused || !activeToolCount
      ? 'warn'
      : (lastSelfTest ? (lastSelfTest.checks?.loopbackToolRoundTrip?.ok ? 'ok' : 'error') : 'untested');
    const l6State = secState.paused ? (lastRevokeAt ? 'revoked' : 'paused') : 'ok';
    const layers = {
      L2_device: {
        state: policyCheck.ok ? (startupRegistration === false ? 'warn' : 'ok') : 'error',
        version: options.version ?? BRIDGE_VERSION,
        port: boundPort,
        pid: process.pid,
        startupRegistrationVerified: typeof startupRegistration === 'boolean' ? startupRegistration : null,
        policyIntegrityOk: policyCheck.ok,
        failingReason: l2FailingReason,
      },
      L3_transport: {
        state: l3State,
        anyChannelReady,
        mode: l3Mode,
        openaiTunnel: {
          configured: Boolean(safeProfile.valid || safeProfile.tunnelId),
          ready: openaiReady,
          mcpState: String(tunnelHealth?.mcpState || 'not_observed'),
          reason: openaiReady ? null : (safeProfile.valid ? (tunnelDetail || 'tunnel_not_ready') : 'openai_profile_incomplete'),
        },
        publicEndpoint: {
          active: endpointActive,
          provider: String(endpoint.provider || ''),
          url: String(endpoint.url || ''),
          state: String(endpoint.state || 'stopped'),
          reason: endpoint.error ? String(endpoint.error) : null,
        },
        localLoopback: {
          ready: boundPort > 0,
          url: `${localOrigin}/mcp`,
        },
      },
      L4_identity: {
        state: l4State,
        pairedExtensionCount,
        openaiKeyStored,
        oauthClientCount: identitySnap.oauthClientCount,
        oauthClientNames: identitySnap.oauthClientNames,
        activeOAuthTokenCount: identitySnap.activeOAuthTokenCount,
        pinLockedUntil: identitySnap.pinLockedUntil,
        hasStaticBearer: identitySnap.hasStaticBearer,
      },
      L5_tools: {
        state: l5State,
        activeToolCount,
        coreTools: secState.fullAccess ? 18 : capabilities.totalTools,
        computerUseTools: secState.fullAccess ? 8 : 0,
        computerUseEnabled: cuEnabled,
        toolApprovalMode: secState.toolApprovalMode,
        lastSelfTest,
      },
      L6_revocation: {
        state: l6State,
        paused: Boolean(secState.paused),
        lastRevokeAt,
        lastRevocationCheck,
      },
    };
    const rawTransports = typeof options.detectTransports === 'function'
      ? options.detectTransports()
      : detectAvailableTransports();
    const detectedTransports = {
      openai: Boolean(rawTransports?.openai?.available),
      tailscale: Boolean(rawTransports?.tailscale?.available),
      cloudflared: Boolean(rawTransports?.cloudflared?.available),
    };
    safeProfile.tunnelClient = resolveTunnelClientStatus(rawTransports);
    const payload = {
      ok: true,
      version: options.version ?? BRIDGE_VERSION,
      autoUpdate: typeof options.getAutoUpdate === 'function' ? options.getAutoUpdate() : null,
      runningReleaseId: /^\d+\.\d+\.\d+-[a-f0-9]{12}$/.test(releaseId) ? releaseId : null,
      port: boundPort,
      publicBaseUrl: origin,
      mcpUrl: `${origin}/mcp`,
      localMcpUrl: `${localOrigin}/mcp`,
      tunnelMode,
      tunnelDetail: sanitizeAuditString(tunnelDetail, 240),
      tunnelHealth,
      detectedTransports,
      startupRegistrationVerified: typeof startupRegistration === 'boolean' ? startupRegistration : null,
      fleet,
      publicEndpoint: endpoint,
      assistants: {
        chatgpt: { ...assistantGuides.chatgpt, tunnelId: safeProfile.tunnelId },
        gemini: assistantGuides.gemini,
        claude: assistantGuides.claude,
        customMcp: assistantGuides.customMcp,
      },
      assistantGuides,
      officialProfile: safeProfile,
      oneClickConflict: Boolean(mismatchedCheck),
      oneClick: latestOc,
      security: secState,
      ...(workspace ? {workspaceAccess:workspace.access} : {}),
      capabilities,
      federation: upstreamFederation.getStatus(),
      clientReadCheckSupported: typeof options.getClientReadContext === 'function',
      layers,
      dotPrompt: secState.fullAccess ? buildDotMaintenancePrompt(`${origin}/mcp`, 'en') :
        'Use read_file only for the specified workspace test file. Stop if unavailable.',
      dotPromptZh: secState.fullAccess ? buildDotMaintenancePrompt(`${origin}/mcp`, 'zh_CN') :
        '仅使用 read_file 读取指定的工作区测试文件，不可用时停止。',
    };
    // Only the two authenticated status views need this extra read. Neither
    // audit polling nor the check itself should recursively inspect the setup.
    if (includePreflight && typeof options.getClientReadPreflight === 'function') {
      const observedAt = now();
      let code = 'not-ready';
      try {
        if (secState.paused) code = 'bridge-paused';
        else if (payload.clientReadCheckSupported) code = clientReadStep(options.getClientReadPreflight(payload)).code;
      } catch { /* An unobserved preflight must not be reported as eligible. */ }
      payload.clientReadPreflight = {v:1, observedAt, code};
    }
    if (includeSecrets) {
      payload.operatorPin = oauth.getOperatorPin();
      payload.staticBearerToken = oauth.getStaticBearerToken();
      payload.clients = oauth.listClients();
    }
    return payload;
  }

  function buildLogsPayload(rawLimit, filter = {}) {
    const limit = Math.max(1, Math.min(300, Number(rawLimit) || 50));
    const levelFilter = typeof filter?.level === 'string' ? filter.level.trim().toLowerCase() : '';
    const categoryFilter = typeof filter?.category === 'string' ? filter.category.trim().toLowerCase() : '';
    const rawTaskId = typeof filter?.taskId === 'string' ? filter.taskId : '';
    const hasTaskId = rawTaskId.length > 0;
    const validTaskId = hasTaskId && TASK_ID_RE.test(rawTaskId) ? rawTaskId : '';
    const taskIdFilter = validTaskId || null;
    const statusPayload = buildStatusPayload({ includeSecrets: false });
    const bootDoc = typeof options.getBootDoctor === 'function' ? options.getBootDoctor() : null;
    const rawDoc = statusPayload.oneClick?.doctor ?? bootDoc ?? null;

    const allEvents = eventLog.getRecent(300);
    const errorCount = allEvents.filter(e => e.level === 'error').length;
    const warnCount = allEvents.filter(e => e.level === 'warn').length;
    let filteredEvents = allEvents;
    if (levelFilter === 'error') {
      filteredEvents = filteredEvents.filter(e => e.level === 'error');
    } else if (levelFilter === 'warn') {
      filteredEvents = filteredEvents.filter(e => e.level === 'warn' || e.level === 'error');
    } else if (levelFilter === 'info') {
      filteredEvents = filteredEvents.filter(e => e.level === 'info');
    }
    if (categoryFilter) {
      filteredEvents = filteredEvents.filter(e => String(e.category || '').toLowerCase() === categoryFilter);
    }
    const events = filteredEvents.slice(-limit);

    let allAudit;
    if (hasTaskId) {
      allAudit = validTaskId
        ? readAuditReceipts({
            auditLogPath: path.join(dataDir, 'audit.jsonl'),
            taskId: validTaskId,
            limit: levelFilter ? 200 : limit,
          })
        : [];
    } else {
      const diskAudit = readCachedDiskAuditRows(path.join(dataDir, 'audit.jsonl'));
      const memAudit = security.getRecentAudit(300);
      const auditDedupKey = a => JSON.stringify([
        a.at || '',
        a.principal || '',
        a.tool || '',
        a.outcome || '',
        a.durationMs ?? '',
        a.reason || '',
        a.summary || '',
        a.taskId || '',
        a.idempotencyKey || '',
        a.routeUsed || '',
        a.artifactSha256 || '',
      ]);
      const mergedAudit = new Map();
      for (const row of diskAudit) {
        if (!row || typeof row !== 'object') continue;
        mergedAudit.set(auditDedupKey(row), row);
      }
      for (const row of memAudit) {
        if (!row || typeof row !== 'object') continue;
        const key = auditDedupKey(row);
        if (!mergedAudit.has(key)) mergedAudit.set(key, row);
      }
      allAudit = [...mergedAudit.values()]
        .sort((a, b) => {
          const ta = Date.parse(String(a?.at || ''));
          const tb = Date.parse(String(b?.at || ''));
          const aFinite = Number.isFinite(ta);
          const bFinite = Number.isFinite(tb);
          if (aFinite && bFinite) return tb - ta;
          if (aFinite !== bFinite) return aFinite ? -1 : 1;
          const sa = String(a?.at || '');
          const sb = String(b?.at || '');
          if (sa === sb) return 0;
          return sb > sa ? 1 : -1;
        })
        .slice(0, 300);
    }
    const auditOkCount = allAudit.filter(a => a && a.outcome === 'ok').length;
    const auditBlockedCount = allAudit.filter(a => a && (a.outcome === 'blocked' || a.allowed === false)).length;
    const auditErrorCount = allAudit.filter(a => a && a.outcome === 'error').length;
    const auditDurations = [];
    const principalCounts = new Map();
    const toolStats = new Map();
    for (const a of allAudit) {
      if (!a || typeof a !== 'object') continue;
      const dur = a.durationMs;
      if (typeof dur === 'number' && Number.isFinite(dur) && dur >= 0) {
        auditDurations.push(dur);
      }
      const rawPrincipal = typeof a.principal === 'string' && a.principal.trim() ? a.principal.trim() : 'unknown';
      let cleanPrincipal = sanitizeAuditString(rawPrincipal, 48).slice(0, 48) || 'unknown';
      if (cleanPrincipal === '__proto__' || cleanPrincipal === 'constructor' || cleanPrincipal === 'prototype') {
        cleanPrincipal = 'invalid_principal';
      }
      principalCounts.set(cleanPrincipal, (principalCounts.get(cleanPrincipal) || 0) + 1);
      const rawTool = typeof a.tool === 'string' && a.tool.trim() ? a.tool.trim() : 'unknown';
      const cleanTool = sanitizeAuditString(rawTool, 64).slice(0, 64) || 'unknown';
      let stat = toolStats.get(cleanTool);
      if (!stat) {
        stat = { tool: cleanTool, count: 0, errors: 0, durationSum: 0, durationCount: 0 };
        toolStats.set(cleanTool, stat);
      }
      stat.count += 1;
      if (a.outcome === 'error') stat.errors += 1;
      if (typeof dur === 'number' && Number.isFinite(dur) && dur >= 0) {
        stat.durationSum += dur;
        stat.durationCount += 1;
      }
    }
    auditDurations.sort((x, y) => x - y);
    const nearestRank = pct => {
      if (!auditDurations.length) return null;
      const idx = Math.max(0, Math.min(auditDurations.length - 1, Math.ceil((pct / 100) * auditDurations.length) - 1));
      return auditDurations[idx];
    };
    const auditP50Ms = nearestRank(50);
    const auditP95Ms = nearestRank(95);
    const byPrincipal = {};
    for (const [k, v] of [...principalCounts.entries()]
      .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
      .slice(0, 16)) {
      byPrincipal[k] = v;
    }
    const topTools = [...toolStats.values()]
      .sort((a, b) => (b.count - a.count) || (b.errors - a.errors) || a.tool.localeCompare(b.tool))
      .slice(0, 8)
      .map(s => ({
        tool: s.tool,
        count: s.count,
        errors: s.errors,
        avgMs: s.durationCount > 0 ? Math.round(s.durationSum / s.durationCount) : null,
      }));
    const audit = (levelFilter === 'error'
      ? allAudit.filter(a => a && a.outcome === 'error')
      : levelFilter === 'warn'
        ? allAudit.filter(a => a && (a.outcome === 'error' || a.outcome === 'blocked' || a.allowed === false))
        : allAudit).slice(0, limit);

    const installLogPath = path.join(dataDir, INSTALL_LOG_FILENAME);
    const daemonLogPath = path.join(dataDir, DAEMON_LOG_FILENAME);
    const trayLogPath = path.join(dataDir, TRAY_LOG_FILENAME);
    const homeBase = typeof options.homedir === 'string' ? options.homedir : os.homedir();
    const homeAcLogPath = homeBase ? path.join(homeBase, 'ac.log') : '';
    const acTail = homeAcLogPath ? readSanitizedLogTail(homeAcLogPath, { maxLines: 15 }).map(l => `[ac.log] ${l}`) : [];
    const installTail = readSanitizedLogTail(installLogPath, { maxLines: 60 });
    const installLog = [...acTail, ...installTail].slice(-60);
    const daemonLog = readSanitizedLogTail(daemonLogPath, { maxLines: 60 });
    const mem = process.memoryUsage();
    const toMb1 = bytes => {
      const val = Number(bytes);
      if (!Number.isFinite(val) || val < 0) return 0;
      return Math.round((val / (1024 * 1024)) * 10) / 10;
    };
    const osTotalBytes = Number(os.totalmem());
    const osFreeBytes = Number(os.freemem());
    const osTotalMb = Number.isFinite(osTotalBytes) && osTotalBytes >= 0 ? Math.round(osTotalBytes / (1024 * 1024)) : 0;
    const osFreeMb = Number.isFinite(osFreeBytes) && osFreeBytes >= 0 ? Math.round(osFreeBytes / (1024 * 1024)) : 0;

    return {
      ok: true,
      version: statusPayload.version,
      generatedAt: new Date(now()).toISOString(),
      tunnelMode: statusPayload.tunnelMode,
      tunnelDetail: statusPayload.tunnelDetail,
      tunnelHealth: statusPayload.tunnelHealth,
      doctor: rawDoc
        ? {
            ...rawDoc,
            detail: sanitizeAuditString(rawDoc.detail || '', 180),
            checks: Array.isArray(rawDoc.checks) ? rawDoc.checks.slice(0, 32) : [],
          }
        : null,
      fleet: statusPayload.fleet,
      publicEndpoint: statusPayload.publicEndpoint,
      officialProfile: statusPayload.officialProfile,
      oneClick: statusPayload.oneClick,
      capabilities: statusPayload.capabilities,
      security: statusPayload.security,
      layers: statusPayload.layers,
      runtime: {
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch,
        pid: process.pid,
        uptimeSec: Math.max(0, Math.floor(process.uptime())),
        port: boundPort,
        memory: {
          rssMb: toMb1(mem.rss),
          heapUsedMb: toMb1(mem.heapUsed),
          heapTotalMb: toMb1(mem.heapTotal),
          externalMb: toMb1(mem.external),
          arrayBuffersMb: toMb1(mem.arrayBuffers),
          osTotalMb,
          osFreeMb,
        },
        sessions: {
          mcpSessions: sessions.size,
          sseStreams: activeSseStreams.size,
          selfTestTokens: selfTestTokens.size,
        },
        eventLoopLagMs: Number.isFinite(lastEventLoopLagMs) && lastEventLoopLagMs >= 0 ? lastEventLoopLagMs : 0,
        logFiles: {
          events: getLogFileMeta(eventLog.logPath),
          audit: getLogFileMeta(path.join(dataDir, 'audit.jsonl')),
          install: getLogFileMeta(installLogPath),
          daemon: getLogFileMeta(daemonLogPath),
          tray: getLogFileMeta(trayLogPath),
        },
      },
      summary: {
        eventTotal: allEvents.length,
        errorCount,
        warnCount,
        auditTotal: allAudit.length,
        auditOkCount,
        auditBlockedCount,
        auditErrorCount,
        auditP50Ms,
        auditP95Ms,
        byPrincipal,
        topTools,
        installLogLines: installLog.length,
        daemonLogLines: daemonLog.length,
      },
      installLog,
      daemonLog,
      events,
      audit,
      taskIdFilter,
    };
  }

  async function handlePublicEndpointMutation(res, body, principal, extraHeaders = {}) {
    const action = typeof body?.action === 'string' ? body.action.trim().toLowerCase() : '';
    const wantsEnable = action === 'enable'
      ? true
      : (action === 'disable' ? false : body?.enabled);
    if (typeof wantsEnable !== 'boolean') {
      return sendJson(res, 400, { ok: false, error: 'invalid_public_endpoint_payload' }, extraHeaders);
    }

    if (!wantsEnable) {
      const clearSecrets = Boolean(body?.clearSecrets);
      let next = null;
      try {
        if (typeof options.onDisablePublicEndpoint === 'function') {
          next = await options.onDisablePublicEndpoint({ clearSecrets });
        } else if (typeof options.onPublicEndpoint === 'function') {
          next = await options.onPublicEndpoint({ enabled: false, clearSecrets });
        } else {
          next = {
            enabled: false,
            state: 'stopped',
            url: '',
            mcpUrl: '',
            lastError: '',
          };
        }
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: sanitizeAuditString(err?.message || err || 'public_endpoint_disable_failed', 180) }, extraHeaders);
      }
      if (next && typeof next === 'object') applyPublicEndpointState(next);
      security.recordAudit({
        principal,
        toolName: 'public_endpoint_disable',
        args: { clearSecrets },
        outcome: 'ok',
        reason: '',
        durationMs: 0,
      });
      eventLog.record({
        level: 'info',
        category: 'relay',
        code: 'relay_disabled',
        message: 'Public HTTPS MCP endpoint disabled.',
      });
      return sendJson(res, 200, {
        ...buildStatusPayload({ includeSecrets: false }),
        ok: true,
      }, extraHeaders);
    }

    if (security.isPaused()) {
      return sendJson(res, 423, {
        ok: false,
        error: 'bridge_paused',
        code: 'bridge_paused',
      }, extraHeaders);
    }

    const provider = typeof body?.provider === 'string' && body.provider.trim()
      ? body.provider.trim()
      : 'cloudflare-quick';
    if (!['cloudflare-quick', 'cloudflare-named', 'cloudflare-worker', 'tailscale-funnel'].includes(provider)) {
      return sendJson(res, 400, { ok: false, error: 'invalid_public_endpoint_provider' }, extraHeaders);
    }
    const backupProvider = typeof body?.backupProvider === 'string' ? body.backupProvider.trim() : '';
    if (backupProvider && !['cloudflare-quick', 'cloudflare-named', 'tailscale-funnel'].includes(backupProvider)) {
      return sendJson(res, 400, { ok: false, error: 'unsupported_backup_endpoint_provider', code: 'unsupported_backup_endpoint_provider' }, extraHeaders);
    }
    if (backupProvider && backupProvider === provider) {
      return sendJson(res, 400, { ok: false, error: 'backup_provider_matches_primary', code: 'backup_provider_matches_primary' }, extraHeaders);
    }
    if (typeof options.onPublicEndpoint !== 'function') {
      return sendJson(res, 501, { ok: false, error: 'public_endpoint_not_supported' }, extraHeaders);
    }
    const hostname = typeof body?.hostname === 'string' ? body.hostname.trim() : '';
    const cloudflareToken = typeof body?.cloudflareToken === 'string' ? body.cloudflareToken.trim() : '';
    const relayUrl = typeof body?.relayUrl === 'string' ? body.relayUrl.trim() : '';
    const relaySecret = typeof body?.relaySecret === 'string' ? body.relaySecret.trim() : '';
    const backupHostname = typeof body?.backupHostname === 'string' ? body.backupHostname.trim() : '';
    const backupCloudflareToken = typeof body?.backupCloudflareToken === 'string' ? body.backupCloudflareToken.trim() : '';
    const failoverThreshold = body?.failoverThreshold;
    const allowDownload = body?.allowDownload !== false;
    let next = null;
    try {
      next = await options.onPublicEndpoint({
        enabled: true,
        provider,
        cloudflareToken,
        hostname,
        relayUrl,
        relaySecret,
        backupProvider,
        backupHostname,
        backupCloudflareToken,
        failoverThreshold,
        allowDownload,
      });
    } catch (err) {
      const msg = String(err?.message || err || 'public_endpoint_failed');
      const code = msg.split(':')[0].trim() || 'public_endpoint_failed';
      const live = typeof options.getPublicEndpointState === 'function' ? options.getPublicEndpointState() : null;
      if (live && live.enabled && live.state === 'running' && live.mcpUrl) {
        applyPublicEndpointState(live);
      } else {
        applyPublicEndpointState({
          enabled: false,
          provider,
          hostname: hostname || (relayUrl ? (() => { try { return new URL(relayUrl).hostname; } catch { return ''; } })() : ''),
          state: 'error',
          url: '',
          mcpUrl: '',
          error: code,
          enableUrl: parseTailscaleFunnelEnableUrl(live?.enableUrl || msg),
          detail: msg,
        });
      }
      security.recordAudit({
        principal,
        toolName: 'public_endpoint_enable',
        args: { provider, hostname, relayUrl, backupProvider, hasToken: Boolean(cloudflareToken || relaySecret || backupCloudflareToken) },
        outcome: 'error',
        reason: code,
        durationMs: 0,
      });
      const clientErr = [
        'invalid_public_hostname',
        'cloudflare_token_required',
        'invalid_cloudflare_token',
        'invalid_worker_relay_url',
        'invalid_worker_relay_secret',
        'worker_relay_secret_required',
        'unsupported_public_endpoint_provider',
        'unsupported_backup_endpoint_provider',
        'backup_provider_matches_primary',
      ].includes(code);
      const authErr = code === 'worker_relay_auth_failed';
      const quotaErr = code === 'worker_relay_quota_exceeded';
      return sendJson(res, clientErr ? 400 : (authErr ? 401 : (quotaErr ? 429 : 502)), {
        ok: false,
        error: sanitizeAuditString(msg, 180),
        code,
        publicEndpoint: getPublicEndpointPayload(),
      }, extraHeaders);
    }
    if (next && typeof next === 'object') applyPublicEndpointState(next);
    const failed = next?.ok === false || next?.state === 'error' || next?.status === 'error';
    security.recordAudit({
      principal,
      toolName: 'public_endpoint_enable',
      args: { provider, hostname, relayUrl, backupProvider, hasToken: Boolean(cloudflareToken || relaySecret || backupCloudflareToken) },
      outcome: failed ? 'error' : 'ok',
      reason: failed ? String(next?.error || next?.lastError || 'public_endpoint_failed') : '',
      durationMs: 0,
    });
    if (failed) {
      const errCode = String(next?.error || next?.lastError || 'public_endpoint_failed');
      eventLog.record({
        level: 'error',
        category: 'relay',
        code: 'relay_error',
        message: `Public endpoint failed (${provider}): ${sanitizeAuditString(errCode, 80)}`,
      });
      const statusCode = [
        'invalid_public_hostname',
        'cloudflare_token_required',
        'invalid_worker_relay_url',
        'worker_relay_secret_required',
        'unsupported_backup_endpoint_provider',
        'backup_provider_matches_primary',
      ].includes(errCode)
        ? 400
        : (errCode === 'worker_relay_auth_failed' ? 401 : (errCode === 'worker_relay_quota_exceeded' ? 429 : 502));
      return sendJson(res, statusCode, {
        ok: false,
        error: errCode,
        code: errCode,
        publicEndpoint: getPublicEndpointPayload(),
      }, extraHeaders);
    }
    eventLog.record({
      level: 'info',
      category: 'relay',
      code: 'relay_enabled',
      message: `Public endpoint active via ${provider} (${sanitizeAuditString(next?.state || 'running', 32)}).`,
    });
    return sendJson(res, 200, {
      ...buildStatusPayload({ includeSecrets: false }),
      ok: true,
    }, extraHeaders);
  }

  async function executeOneClick(res, reqPayload = {}, extraHeaders = {}) {
    if (security.isPaused()) {
      return sendJson(res, 423, {
        ok: false,
        paused: true,
        error: 'bridge_paused',
        summary: 'Bridge is paused by Kill Switch. Resume before repairing or starting tunnels.',
        summaryZh: '本机连接器处于急停暂停状态，请先恢复访问后再执行修复或启动隧道。',
      }, extraHeaders);
    }
    if (oneClickInFlight) {
      return sendJson(res, 409, { ok: false, error: 'one_click_already_running' }, extraHeaders);
    }
    clientRead.cancel();
    oneClickInFlight = true;
    try {
      const runner = typeof options.onRunOneClick === 'function'
        ? options.onRunOneClick
        : (opts => runOneClickSetupAndHeal({
            dataDir,
            profileDir: options.profileDir,
            port: boundPort,
            mode: tunnelMode,
            profile: opts.profile || openaiProfile,
            backgroundRepair: opts.backgroundRepair === true,
            tunnelId: opts.tunnelId || '',
            apiKey: opts.apiKey || '',
            allowDownload: opts.allowDownload !== false,
            skipPersistence: Boolean(opts.skipPersistence),
            isPaused: () => security.isPaused(),
          }));
      const result = await runner(reqPayload || {});
      if (result?.paused || result?.error === 'bridge_paused') {
        return sendJson(res, 423, sanitizeOneClickForPayload(result) || { ok: false, paused: true, error: 'bridge_paused' }, extraHeaders);
      }
      lastOneClick = result;
      if (result?.ok && typeof options.onProfilesChanged === 'function') {
        try { await options.onProfilesChanged(result); } catch { /* ignore */ }
      }
      eventLog.record({
        level: result?.ok ? 'info' : 'warn',
        category: 'heal',
        code: result?.ok ? 'one_click_ok' : (result?.needsInput ? 'one_click_needs_input' : 'one_click_warn'),
        message: sanitizeAuditString(result?.summary || 'One-click setup & self-check completed.', 180),
      });
      return sendJson(res, 200, sanitizeOneClickForPayload(result), extraHeaders);
    } finally {
      oneClickInFlight = false;
    }
  }

  async function runBoundedSelfTest(reqPayload = {}) {
    const startedAtMs = now();
    const testedAt = new Date(startedAtMs).toISOString();
    const probeHost = host === '::1' ? '[::1]' : '127.0.0.1';
    const localBase = `http://${probeHost}:${boundPort}`;
    const mcpEndpoint = `${localBase}/mcp`;
    const nonce = `ac_selftest_${crypto.randomBytes(6).toString('hex')}`;
    const tempBearer = `acst_${crypto.randomBytes(24).toString('hex')}`;
    selfTestTokens.set(tempBearer, { expiresAt: startedAtMs + 10_000 });
    let tempSessionId = '';

    const checks = {
      unauthRejected: { ok: false, httpStatus: 0, latencyMs: 0 },
      loopbackToolRoundTrip: { ok: false, latencyMs: 0, echoMatched: false, windowsStatusOk: false, unknownSessionStatus: 0 },
      publicDiscovery: { ok: true, skipped: true, reason: 'public_endpoint_inactive', latencyMs: 0 },
      revokedTokenRejected: { ok: false, httpStatus: 0, latencyMs: 0 },
      pauseGateVerified: { ok: false, skipped: false, httpStatus: 0, mcpBlocked: false, pauseActiveBlocked: null, skippedIfAlreadyPaused: false, latencyMs: 0 },
    };

    try {
      // 1. unauthRejected
      const t1 = now();
      try {
        const res = await fetch(mcpEndpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
          signal: AbortSignal.timeout(2000),
        });
        checks.unauthRejected = {
          ok: res.status === 401,
          httpStatus: res.status,
          latencyMs: Math.max(0, now() - t1),
        };
      } catch (err) {
        checks.unauthRejected = {
          ok: false,
          httpStatus: 0,
          latencyMs: Math.max(0, now() - t1),
          error: sanitizeAuditString(err?.message || err || 'probe_failed', 120),
        };
      }

      // 2. loopbackToolRoundTrip (+ unknown Mcp-Session-Id 404 check)
      const t2 = now();
      if (security.isPaused()) {
        checks.loopbackToolRoundTrip = {
          ok: false,
          latencyMs: Math.max(0, now() - t2),
          echoMatched: false,
          windowsStatusOk: false,
          unknownSessionStatus: 0,
          error: 'bridge_paused',
        };
      } else {
        try {
          const authHeaders = {
            Authorization: `Bearer ${tempBearer}`,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          };
          const initRes = await fetch(mcpEndpoint, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 2,
              method: 'initialize',
              params: {
                protocolVersion: '2025-06-18',
                capabilities: {},
                clientInfo: { name: 'bridge-self-test', version: options.version ?? BRIDGE_VERSION },
              },
            }),
            signal: AbortSignal.timeout(2500),
          });
          tempSessionId = String(initRes.headers.get('mcp-session-id') || '').trim();
          const unknownSessionRes = await fetch(mcpEndpoint, {
            method: 'POST',
            headers: { ...authHeaders, 'Mcp-Session-Id': `missing_${nonce}` },
            body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
            signal: AbortSignal.timeout(2000),
          });
          await fetch(mcpEndpoint, {
            method: 'POST',
            headers: { ...authHeaders, ...(tempSessionId ? { 'Mcp-Session-Id': tempSessionId } : {}) },
            body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
            signal: AbortSignal.timeout(2000),
          });
          const echoRes = await fetch(mcpEndpoint, {
            method: 'POST',
            headers: { ...authHeaders, ...(tempSessionId ? { 'Mcp-Session-Id': tempSessionId } : {}) },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 4,
              method: 'tools/call',
              params: { name: 'echo', arguments: { message: nonce } },
            }),
            signal: AbortSignal.timeout(2500),
          });
          const echoBody = await echoRes.json().catch(() => ({}));
          const echoText = (echoBody?.result?.content || []).map(c => c?.text || '').join('\n');
          const echoMatched = !echoBody?.result?.isError && echoText.includes(nonce);

          const wsRes = await fetch(mcpEndpoint, {
            method: 'POST',
            headers: { ...authHeaders, ...(tempSessionId ? { 'Mcp-Session-Id': tempSessionId } : {}) },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 5,
              method: 'tools/call',
              params: { name: 'windows_status', arguments: { includeSshHosts:false, includeVpnAdapters:false } },
            }),
            signal: AbortSignal.timeout(2500),
          });
          const wsBody = await wsRes.json().catch(() => ({}));
          const status = wsBody?.result?.structuredContent;
          const windowsStatusOk = wsRes.ok && wsBody?.id === 5 && wsBody?.result?.isError === false &&
            typeof status?.platform === 'string' && status.platform.length > 0 &&
            Number.isInteger(status.toolCount) && status.toolCount > 0;

          checks.loopbackToolRoundTrip = {
            ok: Boolean(tempSessionId) && unknownSessionRes.status === 404 && echoMatched && windowsStatusOk,
            latencyMs: Math.max(0, now() - t2),
            echoMatched,
            windowsStatusOk,
            unknownSessionStatus: unknownSessionRes.status,
          };
        } catch (err) {
          checks.loopbackToolRoundTrip = {
            ok: false,
            latencyMs: Math.max(0, now() - t2),
            echoMatched: false,
            windowsStatusOk: false,
            unknownSessionStatus: 0,
            error: sanitizeAuditString(err?.message || err || 'loopback_roundtrip_failed', 120),
          };
        }
      }

      // 3. publicDiscovery (bounded <=3s when publicEndpoint active)
      const endpointNow = getPublicEndpointPayload();
      const endpointActiveNow = isPublicEndpointActive(endpointNow);
      const wantPublicProbe = reqPayload?.probePublicDiscovery !== false;
      const targetPublicUrl = endpointNow.state === 'running' && endpointNow.url
        ? endpointNow.url
        : (endpointNow.backup?.state === 'running' && endpointNow.backup?.url ? endpointNow.backup.url : '');
      if (wantPublicProbe && endpointActiveNow && /^https?:\/\//i.test(targetPublicUrl)) {
        const t3 = now();
        const paths = [
          ['readyz', '/readyz'],
          ['oauthProtectedResource', '/.well-known/oauth-protected-resource'],
          ['oauthAuthorizationServer', '/.well-known/oauth-authorization-server'],
        ];
        const endpoints = {};
        let allPublicOk = true;
        for (const [key, suffix] of paths) {
          const tp = now();
          try {
            const pRes = await fetch(`${targetPublicUrl.replace(/\/+$/, '')}${suffix}`, {
              method: 'GET',
              signal: AbortSignal.timeout(3000),
            });
            endpoints[key] = {
              ok: pRes.ok,
              httpStatus: pRes.status,
              latencyMs: Math.max(0, now() - tp),
            };
            if (!pRes.ok) allPublicOk = false;
          } catch (err) {
            allPublicOk = false;
            endpoints[key] = {
              ok: false,
              httpStatus: 0,
              latencyMs: Math.max(0, now() - tp),
              error: sanitizeAuditString(err?.message || err || 'public_probe_failed', 120),
            };
          }
        }
        checks.publicDiscovery = {
          ok: allPublicOk,
          skipped: false,
          targetDigest: crypto.createHash('sha256').update(targetPublicUrl).digest('hex'),
          latencyMs: Math.max(0, now() - t3),
          endpoints,
        };
      } else {
        checks.publicDiscovery = {
          ok: true,
          skipped: true,
          reason: !wantPublicProbe ? 'disabled_by_request' : 'public_endpoint_inactive',
          latencyMs: 0,
        };
      }

      // 4. revokedTokenRejected
      const t4 = now();
      try {
        const revRes = await fetch(mcpEndpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer acb_revoked_${nonce}`,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/list' }),
          signal: AbortSignal.timeout(2000),
        });
        checks.revokedTokenRejected = {
          ok: revRes.status === 401,
          httpStatus: revRes.status,
          latencyMs: Math.max(0, now() - t4),
        };
      } catch (err) {
        checks.revokedTokenRejected = {
          ok: false,
          httpStatus: 0,
          latencyMs: Math.max(0, now() - t4),
          error: sanitizeAuditString(err?.message || err || 'revoked_probe_failed', 120),
        };
      }

      // 5. pauseGateVerified
      const t5 = now();
      if (reqPayload?.verifyPauseGate === false) {
        checks.pauseGateVerified = {
          ok: true,
          skipped: true,
          httpStatus: null,
          mcpBlocked: null,
          pauseActiveBlocked: null,
          skippedIfAlreadyPaused: security.isPaused(),
          latencyMs: 0,
        };
      } else {
        const wasPaused = security.isPaused();
        const releaseProbe = security.holdProbePause();
        try {
          const idRes = await fetch(`${localBase}/api/runtime-identity`, {
            method: 'GET',
            headers: { 'X-Bridge-Local-Token': localControlToken },
            signal: AbortSignal.timeout(2000),
          });
          const mcpPauseRes = await fetch(mcpEndpoint, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${tempBearer}`,
              'Content-Type': 'application/json',
              Accept: 'application/json, text/event-stream',
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 7,
              method: 'tools/call',
              params: { name: 'windows_status', arguments: { includeSshHosts:false, includeVpnAdapters:false } },
            }),
            signal: AbortSignal.timeout(2000),
          });
          const mcpPauseBody = await mcpPauseRes.json().catch(() => ({}));
          const pauseText = (mcpPauseBody?.result?.content || []).map(c => c?.text || '').join('\n');
          const mcpBlocked = Boolean(mcpPauseBody?.result?.isError) && /kill switch/i.test(pauseText);
          checks.pauseGateVerified = {
            ok: idRes.status === 423 && mcpBlocked,
            skipped: false,
            httpStatus: idRes.status,
            mcpBlocked,
            pauseActiveBlocked: idRes.status === 423 ? 423 : idRes.status,
            skippedIfAlreadyPaused: wasPaused,
            latencyMs: Math.max(0, now() - t5),
          };
        } catch (err) {
          checks.pauseGateVerified = {
            ok: false,
            skipped: false,
            httpStatus: 0,
            mcpBlocked: false,
            pauseActiveBlocked: null,
            skippedIfAlreadyPaused: wasPaused,
            latencyMs: Math.max(0, now() - t5),
            error: sanitizeAuditString(err?.message || err || 'pause_probe_failed', 120),
          };
        } finally {
          releaseProbe();
        }
      }
    } finally {
      selfTestTokens.delete(tempBearer);
      if (tempSessionId) sessions.delete(tempSessionId);
    }

    let failingLayer = null;
    if (!checks.unauthRejected.ok || !checks.revokedTokenRejected.ok) {
      failingLayer = 'L4_identity';
    } else if (!checks.loopbackToolRoundTrip.ok) {
      failingLayer = checks.loopbackToolRoundTrip.error === 'bridge_paused' ? 'L6_revocation' : 'L5_tools';
    } else if (!checks.publicDiscovery.skipped && !checks.publicDiscovery.ok) {
      failingLayer = 'L3_transport';
    } else if (!checks.pauseGateVerified.skipped && !checks.pauseGateVerified.ok) {
      failingLayer = 'L6_revocation';
    }

    const totalLatencyMs = Math.max(0, now() - startedAtMs);
    const ok = failingLayer === null;
    lastSelfTest = {
      ok,
      testedAt,
      totalLatencyMs,
      failingLayer,
      checks,
    };
    lastRevocationCheck = {
      checkedAt: testedAt,
      ok: checks.revokedTokenRejected.ok && (checks.pauseGateVerified.skipped || checks.pauseGateVerified.ok),
      revokedTokenStatus: checks.revokedTokenRejected.httpStatus,
      pauseGateStatus: checks.pauseGateVerified.pauseActiveBlocked,
      mcpBlocked: checks.pauseGateVerified.mcpBlocked,
    };
    eventLog.record({
      level: ok ? 'info' : 'warn',
      category: 'heal',
      code: ok ? 'self_test_ok' : 'self_test_failed',
      message: ok
        ? `Bridge self-test passed in ${totalLatencyMs}ms. Hosted client calls not tested.`
        : `Bounded self-test failed at ${failingLayer || 'unknown'} (${totalLatencyMs}ms).`,
    });
    const refreshedStatus = buildStatusPayload({ includeSecrets: false });
    return {
      ok,
      testedAt,
      totalLatencyMs,
      failingLayer,
      checks,
      layers: refreshedStatus.layers,
    };
  }

  async function processSingleJsonRpc(msg, principal, selfTest = false) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const method = msg.method;
    if (method === 'tools/call') {
      const toolName = msg.params?.name;
      const hasArgs = msg.params?.arguments !== undefined;
      const toolArgs = hasArgs ? msg.params.arguments : {};
      if (toolName === 'windows_powershell') {
        const psCheck = validatePowerShellCallArgs(toolArgs);
        if (!psCheck.ok) {
          return {
            jsonrpc: '2.0',
            id: msg.id ?? null,
            error: { code: -32602, message: psCheck.error },
          };
        }
      }
      const taskId = typeof toolArgs?.taskId === 'string' && TASK_ID_RE.test(toolArgs.taskId) ? toolArgs.taskId : undefined;
      const idempotencyKey = toolName === 'write_file' &&
          typeof toolArgs?.idempotencyKey === 'string' &&
          TASK_ID_RE.test(toolArgs.idempotencyKey)
        ? toolArgs.idempotencyKey
        : undefined;
      const isFederated = upstreamFederation.isFederatedTool(toolName);
      const decision = security.evaluateToolCall({ toolName, args: toolArgs, principal });
      const sec = security.getState();
      if (isFederated) {
        if (decision.allowed && !sec.fullAccess && !upstreamFederation.isReadOnlyTool(toolName)) {
          if (upstreamFederation.mayBeReadOnlyTool?.(toolName)) {
            try {
              await upstreamFederation.listTools({ allowMutating: false, toolApprovalMode: 'strict' });
            } catch { /* fail closed below */ }
          }
          if (!upstreamFederation.isReadOnlyTool(toolName)) {
            Object.assign(decision, {
              allowed: false,
              code: 'outside_workspace',
              message: 'Workspace scope does not permit non-read-only federated tool calls.',
            });
          }
        }
        const parsedFed = parseFederatedToolName(toolName);
        const routeHint = parsedFed ? `federated:${parsedFed.upstreamId}` : undefined;
        if (!decision.allowed) {
          security.recordAudit({
            principal,
            toolName,
            args: formatSshAuditArgs(toolName, toolArgs),
            outcome: 'blocked',
            reason: decision.code,
            durationMs: 0,
            ...(taskId ? { taskId } : {}),
            ...(routeHint ? { routeUsed: routeHint } : {}),
          });
          return {
            jsonrpc: '2.0',
            id: msg.id ?? null,
            result: {
              isError: true,
              content: [{ type: 'text', text: decision.message }],
            },
          };
        }
        const started = now();
        try {
          const fedResult = await upstreamFederation.callTool(toolName, toolArgs, { taskId });
          const durationMs = Math.max(0, now() - started);
          const failed = Boolean(fedResult?.isError);
          const structured = fedResult?.structuredContent;
          security.recordAudit({
            principal,
            toolName,
            args: formatSshAuditArgs(toolName, toolArgs),
            outcome: failed ? 'error' : 'ok',
            reason: failed && typeof structured?.error === 'string' ? structured.error : '',
            durationMs,
            ...(taskId ? { taskId } : {}),
            ...(typeof structured?.sha256 === 'string' ? { artifactSha256: structured.sha256 } : {}),
            ...(typeof (fedResult?.routeUsed || routeHint) === 'string' ? { routeUsed: fedResult?.routeUsed || routeHint } : {}),
          });
          return {
            jsonrpc: '2.0',
            id: msg.id ?? null,
            result: {
              content: fedResult.content,
              ...(fedResult.isError !== undefined ? { isError: fedResult.isError } : {}),
              ...(fedResult.structuredContent !== undefined ? { structuredContent: fedResult.structuredContent } : {}),
            },
          };
        } catch (err) {
          const durationMs = Math.max(0, now() - started);
          const safeErr = sanitizeAuditString(err?.message || err || 'Upstream federated tool failed.', 240) || 'Upstream federated tool failed.';
          security.recordAudit({
            principal,
            toolName,
            args: formatSshAuditArgs(toolName, toolArgs),
            outcome: 'error',
            reason: sanitizeAuditString(err?.code || safeErr, 80),
            durationMs,
            ...(taskId ? { taskId } : {}),
            ...(routeHint ? { routeUsed: routeHint } : {}),
          });
          return {
            jsonrpc: '2.0',
            id: msg.id ?? null,
            result: {
              isError: true,
              content: [{ type: 'text', text: safeErr }],
            },
          };
        }
      }
      const diagnostic = toolName === 'echo' || (selfTest && toolName === 'windows_status');
      if (decision.allowed && toolName === 'windows_powershell' && !sec.fullAccess) {
        Object.assign(decision, { allowed: false, code: 'outside_workspace', message: 'Workspace scope does not permit windows_powershell execution.' });
      }
      if (decision.allowed && !sec.fullAccess && !diagnostic &&
          !workspaceCallAllowed(resolveWorkspaceScope(sec, dataDir), toolName, toolArgs?.path)) {
        Object.assign(decision, {allowed:false, code:'outside_workspace', message:'Workspace scope does not permit this request.'});
      }
      if (!decision.allowed) {
        security.recordAudit({
          principal,
          toolName,
          args: formatSshAuditArgs(toolName, toolArgs),
          outcome: 'blocked',
          reason: decision.code,
          durationMs: 0,
          ...(taskId ? { taskId } : {}),
          ...(idempotencyKey ? { idempotencyKey } : {}),
        });
        return {
          jsonrpc: '2.0',
          id: msg.id ?? null,
          result: {
            isError: true,
            content: [{ type: 'text', text: decision.message }],
          },
        };
      }
      const stepGuard = toolName === 'windows_powershell'
        ? {
            evaluateStep(stepToolName, stepArgs) {
              const stepDecision = security.evaluateToolCall({
                toolName: stepToolName,
                args: stepArgs,
                principal,
              });
              const stepSec = security.getState();
              const stepDiagnostic = stepToolName === 'echo' || (selfTest && stepToolName === 'windows_status');
              if (stepDecision.allowed && stepToolName === 'windows_powershell' && !stepSec.fullAccess) {
                Object.assign(stepDecision, {
                  allowed: false,
                  code: 'outside_workspace',
                  message: 'Workspace scope does not permit windows_powershell execution.',
                });
              }
              if (stepDecision.allowed && !stepSec.fullAccess && !stepDiagnostic &&
                  !workspaceCallAllowed(resolveWorkspaceScope(stepSec, dataDir), stepToolName, stepArgs?.path)) {
                Object.assign(stepDecision, {
                  allowed: false,
                  code: 'outside_workspace',
                  message: 'Workspace scope does not permit this request.',
                });
              }
              return stepDecision;
            },
            recordStepAudit(entry) {
              security.recordAudit({
                principal,
                toolName: entry.toolName,
                args: formatSshAuditArgs(entry.toolName, entry.args),
                outcome: entry.outcome,
                reason: entry.reason || '',
                durationMs: entry.durationMs ?? 0,
                ...(entry.taskId ? { taskId: entry.taskId } : {}),
                ...(entry.idempotencyKey ? { idempotencyKey: entry.idempotencyKey } : {}),
                ...(entry.artifactSha256 ? { artifactSha256: entry.artifactSha256 } : {}),
                ...(entry.routeUsed ? { routeUsed: entry.routeUsed } : {}),
              });
            },
          }
        : null;
      const started = now();
      let reply = null;
      try {
        reply = await mcpRuntime.handleParsedPayload(msg, stepGuard ? { stepGuard } : null);
        const durationMs = Math.max(0, now() - started);
        const failed = Boolean(reply?.error || reply?.result?.isError);
        const structured = reply?.result?.structuredContent;
        security.recordAudit({
          principal,
          toolName,
          args: formatSshAuditArgs(toolName, toolArgs),
          outcome: failed ? 'error' : 'ok',
          reason: reply?.error?.message || (failed && typeof structured?.error === 'string' ? structured.error : '') || '',
          durationMs,
          ...(taskId ? { taskId } : {}),
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(typeof structured?.sha256 === 'string' ? { artifactSha256: structured.sha256 } : {}),
          ...(typeof structured?.routeUsed === 'string' ? { routeUsed: structured.routeUsed } : {}),
        });
        return reply;
      } finally {
        const replyErr = String(reply?.result?.structuredContent?.error || reply?.error?.message || '');
        if (toolName === 'write_file' && idempotencyKey && !replyErr.includes('EEXIST_IDEMPOTENT')) {
          mcpRuntime.releasePendingIdempotencyLock?.(idempotencyKey);
        }
      }
    }

    const reply = await mcpRuntime.handleParsedPayload(msg);
    if (!selfTest && method === 'initialize') {
      if (reply?.error) {
        eventLog.record({
          level: 'warn',
          category: 'mcp',
          code: 'mcp.initialize_error',
          message: `MCP initialize failed (${sanitizeAuditString(principal, 48)}): ${sanitizeAuditString(reply.error.message || '', 64)}`,
        });
      } else {
        eventLog.record({
          level: 'info',
          category: 'mcp',
          code: 'mcp.initialize',
          message: `MCP initialize completed (${sanitizeAuditString(principal, 48)}).`,
        });
      }
    }
    if ((method === 'tools/list' || method === 'server/discover') && Array.isArray(reply?.result?.tools)) {
      const sec = security.getState();
      if (sec.paused && reply.result.resultType === 'complete') return {...reply, result:{...reply.result, tools:[]}};
      const caps = buildCapabilitiesPayload(sec);
      const filteredTools = reply.result.tools.filter(tool => sec.fullAccess
        ? sec.computerUseEnabled || !COMPUTER_USE_TOOLS.has(tool.name)
        : caps.httpDiagnosticTools.includes(tool.name) || caps.workspaceTools.includes(tool.name));
      const toolApprovalMode = sec.toolApprovalMode === 'auto' ? 'auto' : 'strict';
      const annotatedTools = filteredTools.map(tool => annotateToolDefinition(tool, { toolApprovalMode }));
      if (!sec.paused) {
        const nativeNames = new Set(annotatedTools.map(tool => tool.name));
        try {
          const federatedTools = await upstreamFederation.listTools({
            allowMutating: sec.fullAccess,
            toolApprovalMode,
          });
          if (Array.isArray(federatedTools)) {
            for (const fedTool of federatedTools) {
              if (!fedTool || typeof fedTool.name !== 'string' || nativeNames.has(fedTool.name)) continue;
              nativeNames.add(fedTool.name);
              annotatedTools.push(fedTool);
            }
          }
        } catch { /* federation failure must never degrade native tools/list */ }
      }
      if (!selfTest) {
        eventLog.record({
          level: 'info',
          category: 'mcp',
          code: 'mcp.tools_list',
          message: `MCP ${method} served ${annotatedTools.length} tools (${sanitizeAuditString(principal, 48)}).`,
        });
      }
      return {
        ...reply,
        result: {
          ...reply.result,
          tools: annotatedTools,
        },
      };
    }
    if (!selfTest && method !== 'initialize' && method !== 'tools/list' && method !== 'server/discover' && method !== 'tools/call') {
      eventLog.record({
        level: 'info',
        category: 'mcp',
        code: 'mcp.rpc',
        message: `MCP ${sanitizeAuditString(String(method || ''), 40)} (${sanitizeAuditString(principal, 48)})`,
      });
    }
    return reply;
  }

  async function handleMcpPost(req, res) {
    const cors = sendCorsHeaders(req);
    const origin = resolvePublicOrigin(req);
    const auth = verifyMcpBearer(req.headers.authorization);
    if (!auth.ok) {
      const rpcMethod = await peekJsonRpcMethod(req);
      const cl = sanitizeAuditString(String(req.headers['content-length'] ?? ''), 12);
      const hdrNames = Object.keys(req.headers || {}).map(h => h.toLowerCase()).sort().join(',');
      const ua = sanitizeAuditString(String(req.headers['user-agent'] || '').slice(0, 32), 32);
      eventLog.record({
        level: 'warn',
        category: 'security',
        code: 'mcp.unauthorized',
        message: 'Rejected /mcp request without valid Bearer/OAuth token.',
        detail: `method=POST reason=${auth.reason || 'unauthorized'}${cl ? ` cl=${cl}` : ''}${rpcMethod ? ` rpc=${rpcMethod}` : ''} hdrs=${hdrNames}${ua ? ` ua=${ua}` : ''}`,
      });
      return sendJson(res, 401, {
        error: 'unauthorized',
        error_description: 'Valid OAuth 2.1 or static Bearer token required.',
      }, {
        ...cors,
        'WWW-Authenticate': `Bearer realm="agent-continue-bridge", resource_metadata="${origin}/.well-known/oauth-protected-resource", scope="mcp:tools"`,
      });
    }

    let raw;
    try {
      raw = await readBody(req);
    } catch {
      eventLog.record({ level: 'warn', category: 'mcp', code: 'mcp.payload_too_large', message: 'Rejected oversized /mcp payload.' });
      return sendJson(res, 413, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Payload too large' } }, cors);
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      eventLog.record({ level: 'warn', category: 'mcp', code: 'mcp.parse_error', message: 'Rejected malformed JSON body on /mcp.' });
      return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, cors);
    }

    // Reject an entire mixed batch before any legacy member can create a
    // session or reach a tool. Modern requests are independently authorized.
    const version = req.headers['mcp-protocol-version'];
    const method = req.headers['mcp-method'];
    const name = req.headers['mcp-name'];
    const recordBadMcpRequest = errLabel => eventLog.record({
      level: 'warn',
      category: 'mcp',
      code: 'mcp.bad_request',
      message: 'Rejected /mcp POST with 400.',
      detail: `ver=${sanitizeAuditString(String(version || ''), 24)} rpc=${sanitizeAuditString(String(Array.isArray(parsed) ? 'batch' : (parsed?.method || '')), 32)} err=${sanitizeAuditString(String(errLabel), 48)}`,
    });
    if (Array.isArray(parsed) && (method !== undefined || name !== undefined ||
        parsed.some(item => inspectMcpRequest(item, version)))) {
      recordBadMcpRequest('batch_mixed');
      return sendJson(res, 400, {jsonrpc:'2.0', error:{code:-32600, message:'A single MCP message is required.'}}, cors);
    }
    const isFederatedModernCall = !Array.isArray(parsed)
      && parsed?.method === 'tools/call'
      && typeof parsed?.params?.name === 'string'
      && upstreamFederation.isFederatedTool(parsed.params.name);
    const protocol = inspectMcpRequest(
      isFederatedModernCall ? { ...parsed, params: { ...parsed.params, name: 'echo' } } : parsed,
      version,
    );
    if (protocol || method !== undefined || name !== undefined) {
      const id = parsed?.id;
      const requestId = typeof id === 'string' || Number.isSafeInteger(id) ? {id} : {};
      if (protocol?.error) {
        recordBadMcpRequest(protocol.error.message || 'protocol_error');
        return sendJson(res, 400, {jsonrpc:'2.0', ...requestId, error:protocol.error}, cors);
      }
      let expected;
      if (parsed?.method === 'tools/call' || parsed?.method === 'prompts/get') expected = parsed.params?.name;
      if (parsed?.method === 'resources/read') expected = parsed.params?.uri;
      if (!version || (protocol && version !== protocol.version) || !method || method !== parsed?.method ||
          !matchesMcpName(name, expected)) {
        recordBadMcpRequest('header_mismatch');
        return sendJson(res, 400, {jsonrpc:'2.0', ...requestId, error:{code:-32020, message:'MCP header mismatch'}}, cors);
      }
    }
    if (protocol) {
      if (!Object.hasOwn(parsed, 'id')) {
        res.writeHead(202, {...cors, 'Cache-Control':'no-store'});
        return res.end();
      }
      const reply = await processSingleJsonRpc(parsed, auth.principal, auth.selfTest === true);
      // An HTTP policy denial is a tool result returned before native dispatch.
      if (reply.result && !reply.result.resultType) reply.result = completeMcpResult(reply.result);
      const status = reply.error?.code === -32601 ? 404 : reply.error ? 400 : 200;
      return sendJson(res, status, reply, cors);
    }

    expireIdleSessions();
    let sessionId = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'].trim() : '';
    const isBatch = Array.isArray(parsed);
    const items = isBatch ? parsed : [parsed];
    const hasInitialize = items.some(item => item && item.method === 'initialize');
    if (!hasInitialize && sessionId) {
      const existingSession = sessions.get(sessionId);
      if (!existingSession) {
        eventLog.record({
          level: 'warn',
          category: 'mcp',
          code: 'mcp.session_404',
          message: 'Rejected /mcp POST with unknown Mcp-Session-Id.',
        });
        return sendJson(res, 404, {
          jsonrpc: '2.0',
          id: isBatch ? null : (parsed?.id ?? null),
          error: { code: -32001, message: 'Session not found or expired' },
        }, cors);
      }
      existingSession.lastAccessedAt = now();
    }
    if (hasInitialize) {
      reserveSessionSlot();
      sessionId = crypto.randomUUID();
      const ts = now();
      sessions.set(sessionId, { createdAt: ts, lastAccessedAt: ts, principal: auth.principal });
    }

    const replies = [];
    for (const item of items) {
      const reply = await processSingleJsonRpc(item, auth.principal, auth.selfTest === true);
      if (reply !== null && reply !== undefined) replies.push(reply);
    }

    const extraHeaders = {
      ...cors,
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    };

    if (replies.length === 0) {
      res.writeHead(202, { ...extraHeaders, 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    const bodyPayload = isBatch ? replies : replies[0];
    const accept = String(req.headers.accept || '');
    const prefersSse = accept.includes('text/event-stream') && !accept.includes('application/json');
    if (prefersSse) {
      res.writeHead(200, {
        ...extraHeaders,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
      });
      res.write(`event: message\ndata: ${JSON.stringify(bodyPayload)}\n\n`);
      res.end();
      return;
    }

    return sendJson(res, 200, bodyPayload, extraHeaders);
  }

  function renderLocalUi(nonce = '') {
    const origin = publicBaseUrl || `http://127.0.0.1:${boundPort}`;
    const mcpUrl = `${origin}/mcp`;
    const promptText = buildDotMaintenancePrompt(mcpUrl, 'en');
    const fedStatus = upstreamFederation?.getStatus?.() || null;
    const fedUpstreams = Array.isArray(fedStatus?.upstreams) ? fedStatus.upstreams : [];
    const fedUpstreamSuffix = fedUpstreams.length
      ? ' (' + fedUpstreams.map(u => `${String(u.id || '')}: ${String(u.state || 'disabled')}`).join(', ') + ')'
      : '';
    const fedInlineText = (!fedStatus || !fedStatus.configPresent || !fedStatus.enabledCount)
      ? `Disabled (opt-in)${fedUpstreamSuffix}`
      : `Federated Upstreams: ${Number(fedStatus.enabledCount) || 0} enabled · ${Number(fedStatus.totalTools) || 0} tools${fedUpstreamSuffix}`;
    return `<!doctype html>
<html lang="en" data-accent="ikb">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>Agent Continue · Local Bridge Console</title>
  <style>
    :root {
      color-scheme: light;
      --font-sans: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Noto Sans SC', system-ui, sans-serif;
      --font-mono: 'JetBrains Mono', 'Cascadia Mono', 'SF Mono', Consolas, ui-monospace, Menlo, monospace;
      --grey-1: #f7f8fa;
      --paper: #ffffff;
      --paper-2: #f4f5f8;
      --ink: #0a0a0a;
      --body: #171717;
      --secondary: #525252;
      --helper: #525252;
      --line-strong: #94a3b8;
      --line: #e2e5ea;
      --line-subtle: #edf0f5;
      --accent: #002fa7;
      --accent-hover: #001d6b;
      --accent-on: #ffffff;
      --accent-ink: #002fa7;
      --accent-bright: #2563eb;
      --accent-border: #002fa7;
      --accent-soft: #e6edfa;
      --ok: #15803d;
      --ok-soft: #ecfdf5;
      --ok-line: #6ee7b7;
      --warn: #b45309;
      --warn-solid: #f59e0b;
      --warn-soft: #fffbeb;
      --warn-line: #fcd34d;
      --danger: #c2410c;
      --danger-solid: #c2410c;
      --danger-on: #ffffff;
      --danger-soft: #fff7ed;
      --danger-line: #fdba74;
      --sw-ikb: #002fa7;
      --sw-orange: #c2410c;
      --sw-green: #C5E803;
      --sw-yellow: #FFD500;
    }
    html[data-accent="safety-orange"] {
      --accent: #c2410c;
      --accent-hover: #9a3412;
      --accent-on: #ffffff;
      --accent-ink: #c2410c;
      --accent-bright: #fb923c;
      --accent-border: #c2410c;
      --accent-soft: #fff7ed;
    }
    html[data-accent="lemon-green"] {
      --accent: #C5E803;
      --accent-hover: #b2d400;
      --accent-on: #0a0a0a;
      --accent-ink: #4a6400;
      --accent-bright: #D4F040;
      --accent-border: #4a6400;
      --accent-soft: #f2f8e1;
    }
    html[data-accent="lemon"] {
      --accent: #FFD500;
      --accent-hover: #eac200;
      --accent-on: #0a0a0a;
      --accent-ink: #7a5f00;
      --accent-bright: #FFE34D;
      --accent-border: #b39200;
      --accent-soft: #fbf6e1;
    }
    html[data-theme="dark"] {
      color-scheme: dark;
      --grey-1: #0b1020;
      --paper: #131a2e;
      --paper-2: #19223c;
      --ink: #f8fafc;
      --body: #e2e8f0;
      --secondary: #94a3b8;
      --helper: #94a3b8;
      --line-strong: #4b6094;
      --line: #2d3c63;
      --line-subtle: #1f2b49;
      --accent: #2563eb;
      --accent-hover: #1d4ed8;
      --accent-on: #ffffff;
      --accent-ink: #93c5fd;
      --accent-bright: #60a5fa;
      --accent-border: #60a5fa;
      --accent-soft: rgba(37, 99, 235, 0.22);
      --ok: #34d399;
      --ok-soft: rgba(16, 185, 129, 0.16);
      --ok-line: rgba(52, 211, 153, 0.45);
      --warn: #fcd34d;
      --warn-solid: #f59e0b;
      --warn-soft: rgba(245, 158, 11, 0.14);
      --warn-line: rgba(252, 211, 77, 0.45);
      --danger: #fdba74;
      --danger-solid: #c2410c;
      --danger-on: #ffffff;
      --danger-soft: rgba(194, 65, 12, 0.18);
      --danger-line: rgba(251, 146, 60, 0.50);
    }
    html[data-theme="dark"][data-accent="safety-orange"] {
      --accent: #c2410c;
      --accent-hover: #ea580c;
      --accent-on: #ffffff;
      --accent-ink: #fdba74;
      --accent-bright: #fb923c;
      --accent-border: #ea580c;
      --accent-soft: rgba(194, 65, 12, 0.20);
    }
    html[data-theme="dark"][data-accent="lemon-green"] {
      --accent: #C5E803;
      --accent-hover: #d4f040;
      --accent-on: #0a0a0a;
      --accent-ink: #D4F040;
      --accent-bright: #D4F040;
      --accent-border: #C5E803;
      --accent-soft: rgba(197, 232, 3, 0.16);
    }
    html[data-theme="dark"][data-accent="lemon"] {
      --accent: #FFD500;
      --accent-hover: #ffe34d;
      --accent-on: #0a0a0a;
      --accent-ink: #FFE34D;
      --accent-bright: #FFE34D;
      --accent-soft: rgba(255, 213, 0, 0.16);
    }
    *, *::before, *::after { box-sizing: border-box; }
    [hidden] { display: none !important; }
    #installReview { max-width: 756px; padding: 24px 24px 52px; margin: auto; overflow-wrap: anywhere; }
    #installReview .review-header, #installReview .review-actions {
      display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
    }
    #installReview a { color: var(--accent-ink); display: inline-flex; align-items: center; gap: 7px; font-weight: 600; }
    #installReview h1 { margin: 36px 0 12px; font-size: 26px; line-height: 1.25; letter-spacing: 0; }
    #reviewAdvice { font-size: 16px; margin: 0 0 24px; max-width: 62ch; }
    #reviewFacts { display: grid; grid-template-columns: minmax(134px,25%) minmax(0,1fr); margin: 0; }
    #reviewFacts dt, #reviewFacts dd { padding: 17px 0; margin: 0; border-top: 1px solid var(--line); }
    #reviewFacts dt { display: flex; gap: 9px; font-weight: 600; align-items: flex-start; }
    #reviewFacts svg { margin-top: 2px; color: var(--accent-ink); flex-shrink: 0; }
    #reviewFacts dt:nth-of-type(2) svg { color: var(--warn); }
    #reviewFacts dt:nth-of-type(3) svg { color: #04766b; }
    #reviewFacts dd { font-variant-numeric: tabular-nums; color: var(--body); }
    #reviewMore { border-top: 1px solid var(--line); padding: 16px 0; }
    #reviewMore summary { cursor: pointer; width: fit-content; font-weight: 600; }
    #reviewMore ul { margin: 9px 0 0; padding-inline-start: 19px; color: var(--secondary); }
    #reviewMore li + li { margin-top: 4px; }
    #installReview .review-actions { margin-top: 18px; }
    #reviewTime { font-size: 13px; color: var(--secondary); font-variant-numeric: tabular-nums; }
    @media(max-width: 540px) {
      #installReview { padding: 18px 16px 36px; }
      #installReview h1 { margin-top: 24px; font-size: 22px; }
      #reviewFacts { grid-template-columns: minmax(0,1fr); }
      #reviewFacts dt { padding: 13px 0 3px; }
      #reviewFacts dd { border: none; padding: 0 0 13px 27px; }
    }
    :lang(zh) { line-break: strict; text-spacing-trim: normal; overflow-wrap: break-word; }
    :lang(zh) h1, :lang(zh) h2, :lang(zh) h3 { letter-spacing: 0; line-break: strict; }
    body {
      margin: 0;
      font-family: var(--font-sans);
      font-size: 14px;
      background: var(--grey-1);
      color: var(--ink);
      line-height: 1.55;
      overflow-x: hidden;
      -webkit-font-smoothing: antialiased;
    }
    body::before {
      content: "";
      display: block;
      width: 100%;
      height: 3px;
      background: linear-gradient(90deg, #002fa7 0% 25%, #ff6b35 25% 50%, #c5e803 50% 75%, #ffd500 75% 100%);
    }
    .studio-shell {
      max-width: 1120px;
      margin: 0 auto;
      padding: 22px 20px 56px;
      display: grid;
      grid-template-columns: 244px minmax(0, 1fr);
      gap: 22px;
      align-items: start;
    }
    .rail {
      position: sticky;
      top: 18px;
      background: var(--paper);
      border: 1px solid var(--line);
      border-top: 3px solid var(--accent-border);
      border-radius: 6px;
      box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04), 0 6px 18px rgba(15, 23, 42, 0.025);
      display: flex;
      flex-direction: column;
      min-width: 0;
    }
    .rail-brand {
      padding: 16px 14px 14px;
      border-bottom: 1px solid var(--line-subtle);
    }
    .brand { display: flex; align-items: flex-start; gap: 10px; min-width: 0; }
    .brand-mark {
      width: 34px;
      height: 34px;
      flex: 0 0 34px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      margin-top: 2px;
    }
    .brand-mark svg { width: 100%; height: 100%; display: block; }
    .eyebrow {
      display: inline-block;
      padding: 2px 7px;
      margin-bottom: 6px;
      border-radius: 3px;
      background: var(--accent-soft);
      border: 1px solid var(--line);
      font-family: var(--font-mono);
      font-size: 9.5px;
      font-weight: 600;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      white-space: nowrap;
      color: var(--accent-ink);
    }
    h1 { margin: 0; font-size: 18px; font-weight: 400; letter-spacing: -0.02em; line-height: 1.2; text-wrap: balance; }
    .sub { margin: 8px 0 0; font-size: 11.5px; color: var(--secondary); line-height: 1.45; }

    .rail-nav-list {
      display: grid;
      gap: 0;
      padding: 8px 0;
      border-bottom: 1px solid var(--line-subtle);
    }
    .rail-nav {
      width: 100%;
      border: 0;
      border-left: 3px solid transparent;
      background: transparent;
      color: var(--secondary);
      padding: 8px 12px;
      display: flex;
      align-items: center;
      justify-content: flex-start;
      gap: 8px;
      text-align: left;
      font-family: var(--font-sans);
      font-size: 12.5px;
      font-weight: 500;
      border-radius: 0;
      transition: background-color 150ms cubic-bezier(0.23, 1, 0.32, 1), border-color 150ms cubic-bezier(0.23, 1, 0.32, 1), color 150ms cubic-bezier(0.23, 1, 0.32, 1);
    }
    .rail-nav.active { background: var(--accent-soft); color: var(--accent-ink); font-weight: 600; border-left-color: var(--accent-border); }
    .rail-idx { font-family: var(--font-mono); font-size: 10px; color: var(--helper); flex: 0 0 auto; }
    .rail-nav.active .rail-idx { color: var(--accent-ink); }

    .rail-foot { padding: 12px 14px 14px; display: grid; gap: 10px; }
    .pill {
      width: 100%;
      padding: 5px 9px;
      border-radius: 3px;
      font-family: var(--font-mono);
      font-size: 10.5px;
      font-weight: 600;
      letter-spacing: 0.03em;
      text-transform: uppercase;
      border: 1px solid var(--line);
      background: var(--paper-2);
      color: var(--ink);
      display: inline-flex;
      align-items: center;
      gap: 7px;
      min-width: 0;
    }
    .pill.ok { color: var(--ok); border-color: var(--ok-line); background: var(--ok-soft); }
    .pill.paused { color: #ffffff; border-color: #c2410c; background: #c2410c; }
    .pill.warn { color: var(--warn); border-color: var(--warn-line); background: var(--warn-soft); }
    .pill span#statusPillText { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .dot { width: 8px; height: 8px; border-radius: 99px; flex: 0 0 8px; background: currentColor; }

    .accent-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .accent-label { font-family: var(--font-mono); font-size: 10px; letter-spacing: 0.08em; text-transform: uppercase; color: var(--helper); }
    .accent-swatches { display: flex; align-items: center; gap: 6px; }
    .swatch {
      width: 16px;
      height: 16px;
      padding: 0;
      border-radius: 3px;
      border: 1px solid var(--line-strong);
      background: var(--sw, #002fa7);
      flex: 0 0 16px;
      transition: transform 150ms cubic-bezier(0.23, 1, 0.32, 1), border-color 150ms cubic-bezier(0.23, 1, 0.32, 1);
    }
    .swatch[data-bridge-accent="ikb"] { --sw: var(--sw-ikb); }
    .swatch[data-bridge-accent="safety-orange"] { --sw: var(--sw-orange); }
    .swatch[data-bridge-accent="lemon-green"] { --sw: var(--sw-green); }
    .swatch[data-bridge-accent="lemon"] { --sw: var(--sw-yellow); }
    .swatch.is-active { outline: 2px solid var(--ink); outline-offset: 2px; border-color: var(--ink); }
    .swatch:active:not(:disabled) { transform: scale(0.97); }

    .rail-toggles { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
    .lang-btn { padding: 5px 8px; font-family: var(--font-mono); font-size: 11px; min-height: 29px; width: 100%; }

    .stage { min-width: 0; display: grid; gap: 16px; }

    .hero {
      background: var(--paper);
      border: 1px solid var(--line);
      border-top: 3px solid var(--accent-border);
      border-radius: 6px;
      box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04), 0 6px 18px rgba(15, 23, 42, 0.025);
      padding: 18px 20px;
    }
    .hero-head { display: flex; flex-wrap: nowrap; align-items: flex-start; justify-content: space-between; gap: 12px; margin-bottom: 12px; }
    .hero-head > div:first-child { min-width: 0; flex: 1 1 auto; }
    .hero h2 { margin: 0; font-size: 18px; font-weight: 600; letter-spacing: -0.015em; color: var(--ink); text-wrap: balance; }
    .hero-desc { margin: 4px 0 0; font-size: 13px; color: var(--secondary); line-height: 1.55; }
    .hero-tag {
      font-family: var(--font-mono);
      font-size: 10.5px;
      font-weight: 600;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      white-space: nowrap;
      padding: 3px 9px;
      border: 1px solid var(--line);
      border-radius: 3px;
      background: var(--accent-soft);
      color: var(--accent-ink);
      flex: 0 0 auto;
    }

    /* Shared-hairline 4-cell telemetry grid */
    .meta-strip {
      display: grid;
      grid-template-columns: minmax(0, 1.05fr) minmax(0, 1.35fr) minmax(0, 0.65fr) minmax(0, 0.95fr);
      border: 1px solid var(--line);
      border-radius: 6px;
      overflow: hidden;
      background: var(--paper-2);
      margin: 14px 0 16px;
    }
    .chip {
      font-size: 12px;
      color: var(--ink);
      padding: 10px 12px;
      border-left: 1px solid var(--line-subtle);
      border-top: 3px solid var(--accent-border);
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .chip:first-child { border-left: 0; }
    .chip:nth-child(2) { border-top-color: #ff6b35; }
    .chip:nth-child(3) { border-top-color: var(--ok); }
    .chip:nth-child(4) { border-top-color: #c59b00; }
    .chip strong {
      font-family: var(--font-mono);
      font-size: 10px;
      font-weight: 500;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--helper);
      white-space: nowrap;
    }
    .chip span {
      font-family: var(--font-mono);
      font-size: 12.5px;
      font-weight: 500;
      color: var(--ink);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-variant-numeric: tabular-nums;
    }

    /* 2x2 ASCII-metaball capability showcase */
    .cap-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10px;
    }
    .cap-banner {
      --cap-bg: #002fa7;
      --cap-fg: #ffffff;
      --cap-sub: rgba(255, 255, 255, 0.86);
      position: relative;
      display: flex;
      align-items: stretch;
      justify-content: space-between;
      padding: 0;
      min-height: 98px;
      border: 1px solid var(--line);
      border-radius: 6px;
      background: var(--cap-bg);
      color: var(--cap-fg);
      text-align: left;
      overflow: hidden;
      transition: transform 150ms cubic-bezier(0.23, 1, 0.32, 1), border-color 150ms cubic-bezier(0.23, 1, 0.32, 1);
    }
    .cap-banner[data-cap-theme="ikb"] { --cap-bg: #002fa7; --cap-fg: #ffffff; --cap-sub: rgba(255, 255, 255, 0.88); }
    .cap-banner[data-cap-theme="safety-orange"] { --cap-bg: #c2410c; --cap-fg: #ffffff; --cap-sub: rgba(255, 255, 255, 0.92); }
    .cap-banner[data-cap-theme="lemon-green"] { --cap-bg: #C5E803; --cap-fg: #0a0a0a; --cap-sub: rgba(10, 10, 10, 0.80); }
    .cap-banner[data-cap-theme="lemon"] { --cap-bg: #FFD500; --cap-fg: #0a0a0a; --cap-sub: rgba(10, 10, 10, 0.80); }
    .cap-banner:active:not(:disabled) { transform: scale(0.97); }
    .cap-body {
      flex: 1 1 auto;
      min-width: 0;
      padding: 12px 10px 12px 14px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: 6px;
    }
    .cap-tag {
      font-family: var(--font-mono);
      font-size: 9.5px;
      font-weight: 500;
      letter-spacing: 0.1em;
      text-transform: uppercase;
      color: var(--cap-sub);
    }
    .cap-title { font-size: 14px; font-weight: 600; line-height: 1.25; color: var(--cap-fg); }
    .cap-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .cap-sub { font-family: var(--font-mono); font-size: 11px; color: var(--cap-sub); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .cap-go {
      flex: 0 0 auto;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 22px;
      height: 22px;
      border-radius: 3px;
      background: #ffffff;
      color: #0f172a;
      font-family: var(--font-mono);
      font-size: 12px;
      font-weight: 700;
    }
    .cap-canvas {
      flex: 0 0 92px;
      width: 92px;
      height: 98px;
      display: block;
      align-self: stretch;
      pointer-events: none;
    }

    .cta-row { display: flex; flex-wrap: wrap; gap: 9px; align-items: center; }
    .cta-row-4 { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 9px; align-items: stretch; }
    .cta-row-4 > button { width: 100%; text-align: center; justify-content: center; }
    button {
      padding: 9px 14px;
      border: 1px solid var(--line);
      border-radius: 4px;
      background: var(--paper);
      color: var(--ink);
      font-family: var(--font-sans);
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      transition: transform 150ms cubic-bezier(0.23, 1, 0.32, 1), background-color 150ms cubic-bezier(0.23, 1, 0.32, 1), border-color 150ms cubic-bezier(0.23, 1, 0.32, 1), color 150ms cubic-bezier(0.23, 1, 0.32, 1);
    }
    button:active:not(:disabled) { transform: scale(0.97); }
    button:disabled { opacity: 0.45; cursor: not-allowed; }
    button:focus-visible, input:focus-visible, select:focus-visible, summary:focus-visible { outline: 2px solid var(--accent-border); outline-offset: 2px; }
    button.primary {
      background: var(--accent);
      color: var(--accent-on);
      border-color: var(--accent);
      padding: 10px 16px;
      font-size: 13px;
    }
    button.danger {
      background: var(--danger-soft);
      color: var(--danger);
      border-color: var(--danger-line);
    }
    button.ghost { background: transparent; color: var(--secondary); font-size: 12.5px; padding: 8px 12px; }
    .inline-btn { padding: 3px 9px; font-size: 11.5px; border-radius: 3px; margin-left: 6px; }
    @media (hover: hover) and (pointer: fine) {
      .rail-nav:hover:not(:disabled) { background: var(--paper-2); color: var(--ink); border-left-color: var(--line-strong); }
      .swatch:hover:not(:disabled) { border-color: var(--ink); background: var(--sw, #002fa7); }
      .cap-banner:hover:not(:disabled) { border-color: var(--ink); background: var(--cap-bg); transform: translateY(-1px); }
      button:hover:not(:disabled) { border-color: var(--accent-border); background: var(--paper-2); }
      button.primary:hover:not(:disabled) { background: var(--accent-hover); border-color: var(--accent-hover); color: var(--accent-on); }
      button.danger:hover:not(:disabled) { background: var(--danger-solid); color: var(--danger-on); border-color: var(--danger-solid); }
      button.ghost:hover:not(:disabled) { color: var(--ink); border-color: var(--ink); }
    }

    .status-note { font-size: 12.5px; color: var(--accent-ink); margin-top: 12px; min-height: 20px; font-weight: 500; }

    .cred-box { margin-top: 16px; padding: 16px; background: var(--paper-2); border: 1px solid var(--line); border-left: 3px solid var(--accent-border); border-radius: 6px; }
    .cred-box h3 { margin: 0 0 6px; font-size: 14px; font-weight: 600; }
    #clientReadPanel code { display:block; overflow-wrap:anywhere; white-space:pre-wrap; margin:8px 0; }
    #clientReadPanel .field { margin:10px 0; }
    #clientReadPanel select { width:auto; min-height:34px; border:1px solid var(--line); border-radius:4px; padding:3px 8px; color:inherit; background:var(--paper); font:inherit; }
    #readOutcome { margin:8px 0 0; font-size:13px; overflow-wrap:anywhere; }
    .cred-hint { margin: 0 0 10px; font-size: 12.5px; color: var(--secondary); line-height: 1.5; }
    .cred-links { font-size: 12.5px; color: var(--secondary); margin: 0 0 12px; }
    .cred-links a { color: var(--accent-ink); text-decoration: none; font-weight: 500; }
    .cred-links a:hover { text-decoration: underline; }
    .field-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; }
    .field label { display: block; font-size: 12px; color: var(--secondary); margin-bottom: 4px; font-weight: 600; }
    .field input, .field select {
      width: 100%;
      padding: 8px 10px;
      border: 1px solid var(--line);
      border-radius: 4px;
      background: var(--paper);
      color: var(--ink);
      font-family: var(--font-mono);
      font-size: 12.5px;
    }
    .field input:focus, .field select:focus { outline: none; border-color: var(--accent-border); }

    .pipeline { list-style: none; padding: 0; margin: 16px 0 0; display: grid; gap: 0; border: 1px solid var(--line); border-radius: 4px; overflow: hidden; }
    .step-item {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 10px;
      padding: 10px 12px;
      background: var(--paper-2);
      border-bottom: 1px solid var(--line-subtle);
      font-size: 13px;
    }
    .step-item:last-child { border-bottom: 0; }
    .step-title { font-weight: 600; color: var(--ink); }
    .step-detail { font-size: 12px; color: var(--secondary); margin-top: 2px; word-break: break-word; }
    #bpPlanOut { max-height: 280px; overflow-y: auto; }
    #bpPlanOut .step-item > div { min-width: 0; flex: 1 1 auto; }
    #bpPlanOut .step-title, #bpPlanOut .step-detail { overflow-wrap: anywhere; word-break: break-word; }
    #bpPlanOut .badge { flex-shrink: 0; }
    #browserPolicyCard .doc-pill { max-width: 100%; overflow-wrap: anywhere; }
    .badge {
      flex: 0 0 auto;
      font-family: var(--font-mono);
      font-size: 10.5px;
      font-weight: 600;
      padding: 2px 8px;
      border-radius: 3px;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      border: 1px solid var(--line);
    }
    .b-pass, .b-fixed { background: var(--ok-soft); color: var(--ok); border-color: var(--ok-line); }
    .b-warn, .b-action_needed { background: var(--warn-soft); color: var(--warn); border-color: var(--warn-line); }
    .b-fail { background: var(--danger-soft); color: var(--danger); border-color: var(--danger-line); }

    .oauth-top {
      background: var(--paper);
      border: 1px solid var(--line);
      border-top: 3px solid var(--accent-border);
      border-radius: 6px;
      box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04), 0 6px 18px rgba(15, 23, 42, 0.025);
      padding: 18px 20px;
    }
    .oauth-top h3 { margin: 0 0 10px; font-size: 15px; font-weight: 600; color: var(--ink); text-wrap: balance; }
    details.drawer { background: var(--paper); border: 1px solid var(--line); border-radius: 6px; padding: 14px 18px; box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04), 0 6px 18px rgba(15, 23, 42, 0.025); }
    details.drawer > summary {
      cursor: pointer;
      font-weight: 600;
      font-size: 13.5px;
      color: var(--ink);
      list-style: none;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    details.drawer > summary::-webkit-details-marker { display: none; }
    details.drawer > summary::after { content: '+'; font-family: var(--font-mono); font-size: 16px; color: var(--helper); }
    details.drawer[open] > summary::after { content: '-'; }
    .drawer-body { margin-top: 16px; display: grid; gap: 14px; }

    .subcard { background: var(--paper-2); border: 1px solid var(--line); border-radius: 6px; padding: 14px 16px; min-width: 0; }
    .subcard h3 { margin: 0 0 8px; font-size: 13.5px; font-weight: 600; }
    .kv { font-size: 12.5px; margin: 0 0 6px; word-break: break-word; color: var(--secondary); }
    .kv strong { color: var(--ink); font-weight: 600; }
    code {
      font-family: var(--font-mono);
      font-size: 12px;
      background: var(--paper-2);
      padding: 2px 6px;
      border: 1px solid var(--line);
      border-radius: 3px;
      color: var(--ink);
      word-break: break-all;
    }
    .doctor-grid { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
    .doc-pill {
      font-size: 11px;
      font-family: var(--font-mono);
      padding: 3px 8px;
      border: 1px solid var(--line);
      border-radius: 3px;
      background: var(--paper);
      color: var(--secondary);
    }
    .doc-pass { color: var(--ok); border-color: var(--ok-line); background: var(--ok-soft); }
    .doc-fail { color: var(--danger); border-color: var(--danger-line); background: var(--danger-soft); }

    .table-wrap { width: 100%; overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; border-top: 1px solid var(--line); }
    th, td { text-align: left; padding: 8px 6px; border-bottom: 1px solid var(--line-subtle); vertical-align: top; word-break: break-word; font-variant-numeric: tabular-nums; }
    th { font-family: var(--font-mono); font-size: 10.5px; letter-spacing: 0.06em; text-transform: uppercase; color: var(--helper); font-weight: 500; }
    .tag-ok { color: var(--ok); font-weight: 600; font-family: var(--font-mono); }
    .tag-blocked { color: var(--warn); font-weight: 600; font-family: var(--font-mono); }
    .tag-error { color: var(--danger); font-weight: 600; font-family: var(--font-mono); }

    .log-toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 10px; }
    .filter-pills { display: flex; flex-wrap: wrap; gap: 6px; }
    .filter-pill { padding: 5px 10px; font-family: var(--font-mono); font-size: 11px; letter-spacing: 0.04em; text-transform: uppercase; background: var(--paper); color: var(--secondary); border: 1px solid var(--line); border-radius: 3px; }
    .filter-pill.active { background: var(--accent); color: var(--accent-on); border-color: var(--accent); }
    .event-list { list-style: none; padding: 0; margin: 0; display: grid; gap: 6px; max-height: 240px; overflow-y: auto; scrollbar-width: thin; scrollbar-color: rgba(15, 23, 42, 0.22) transparent; }
    .event-item { background: var(--paper); border: 1px solid var(--line-subtle); border-left: 3px solid var(--line-strong); border-radius: 4px; padding: 8px 10px; font-size: 12px; }
    .event-item.warn { border-left-color: var(--warn-solid); background: var(--warn-soft); }
    .event-item.error { border-left-color: var(--danger-line); background: var(--danger-soft); }
    .event-head { display: flex; justify-content: space-between; gap: 8px; font-family: var(--font-mono); font-size: 11px; color: var(--secondary); margin-bottom: 2px; font-variant-numeric: tabular-nums; }
    .event-msg { color: var(--ink); word-break: break-word; }
    .sys-log { margin: 0; padding: 10px 12px; background: var(--paper); border: 1px solid var(--line); border-radius: 6px; font-family: var(--font-mono); font-size: 11.5px; line-height: 1.5; color: var(--body); max-height: 220px; overflow: auto; white-space: pre-wrap; word-break: break-all; scrollbar-width: thin; scrollbar-color: rgba(15, 23, 42, 0.22) transparent; }
    html, body, .table-wrap { scrollbar-width: thin; scrollbar-color: rgba(15, 23, 42, 0.22) transparent; }
    h1, h2, h3 { text-wrap: balance; }

    @media (max-width: 960px) {
      .meta-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .chip:nth-child(3) { border-left: 0; }
      .chip:nth-child(n+3) { border-top: 1px solid var(--line-subtle); }
      .cta-row-4 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
    @media (max-width: 880px) {
      .studio-shell { grid-template-columns: 1fr; padding: 14px 12px 44px; gap: 14px; }
      .rail { position: static; }
      .rail-nav-list { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .rail-nav { border-left: 0; border-bottom: 2px solid transparent; padding: 8px 10px; }
      .rail-nav.active { border-left: 0; border-bottom-color: var(--accent-border); }
    }
    @media (max-width: 720px) {
      .cap-grid { grid-template-columns: 1fr; }
    }
    @media (max-width: 480px) {
      .meta-strip { grid-template-columns: 1fr; }
      .chip { border-left: 0; border-top: 1px solid var(--line-subtle); }
      .chip:first-child { border-top: 0; }
      .rail-nav-list { grid-template-columns: 1fr; }
      .cta-row-4 { grid-template-columns: 1fr; }
      .hero-head { flex-wrap: wrap; }
      .cap-canvas { flex-basis: 72px; width: 72px; }
    }
    @media (prefers-reduced-motion: reduce) {
      .cap-banner, .rail-nav, .swatch, button { transition: none !important; }
      .cap-banner:hover:not(:disabled), .cap-banner:active:not(:disabled), button:active:not(:disabled), .swatch:active:not(:disabled) { transform: none !important; }
    }
  </style>
</head>
<body>
  <!-- Lucide icons (lucide-static 0.468.0)
  ISC License

  Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2022 as part of Feather (MIT). All other copyright (c) for Lucide are held by Lucide Contributors 2022.

  Permission to use, copy, modify, and/or distribute this software for any
  purpose with or without fee is hereby granted, provided that the above
  copyright notice and this permission notice appear in all copies.

  THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
  WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
  MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
  ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
  WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
  ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
  OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
  -->
  <main id="installReview" hidden>
    <div class="review-header">
      <a href="/ui?view=console"><svg class="lucide lucide-arrow-left" xmlns="http://www.w3.org/2000/svg" width="18" height="18" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" > <path d="m12 19-7-7 7-7" /> <path d="M19 12H5" /> </svg><span id="reviewBack">Agent Continue</span></a>
      <button type="button" id="reviewLanguage">中文</button>
    </div>
    <h1 id="reviewHeading"></h1>
    <p id="reviewAdvice" role="status"></p>
    <dl id="reviewFacts" hidden>
      <dt><svg class="lucide lucide-monitor" xmlns="http://www.w3.org/2000/svg" width="18" height="18" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" > <rect width="20" height="14" x="2" y="3" rx="2" /> <line x1="8" x2="16" y1="21" y2="21" /> <line x1="12" x2="12" y1="17" y2="21" /> </svg><span></span></dt><dd></dd>
      <dt><svg class="lucide lucide-hard-drive" xmlns="http://www.w3.org/2000/svg" width="18" height="18" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" > <line x1="22" x2="2" y1="12" y2="12" /> <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" /> <line x1="6" x2="6.01" y1="16" y2="16" /> <line x1="10" x2="10.01" y1="16" y2="16" /> </svg><span></span></dt><dd></dd>
      <dt><svg class="lucide lucide-power" xmlns="http://www.w3.org/2000/svg" width="18" height="18" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" > <path d="M12 2v10" /> <path d="M18.4 6.6a9 9 0 1 1-12.77.04" /> </svg><span></span></dt><dd></dd>
    </dl>
    <details id="reviewMore" hidden>
      <summary></summary>
      <ul></ul>
    </details>
    <div class="review-actions">
      <time id="reviewTime"></time>
      <button type="button" id="reviewRefresh" class="primary"><svg class="lucide lucide-refresh-cw" xmlns="http://www.w3.org/2000/svg" width="18" height="18" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" > <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" /> <path d="M21 3v5h-5" /> <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" /> <path d="M8 16H3v5" /> </svg><span></span></button>
    </div>
  </main>
  <div class="studio-shell">
    <aside class="rail">
      <div class="rail-brand">
        <div class="brand">
          <div class="brand-mark" aria-hidden="true"><svg viewBox="0 0 36 36" fill="none" aria-hidden="true"><rect x="1.5" y="1.5" width="33" height="33" rx="4" fill="#ffffff" stroke="#e2e5ea" stroke-width="1.5"/><rect x="6" y="6" width="10.5" height="10.5" rx="1" fill="#002fa7"/><rect x="19.5" y="6" width="10.5" height="10.5" rx="1" fill="#ff6b35"/><rect x="6" y="19.5" width="10.5" height="10.5" rx="1" fill="#c5e803"/><rect x="19.5" y="19.5" width="10.5" height="10.5" rx="1" fill="#ffd500"/></svg></div>
          <div>
            <span class="eyebrow" data-i18n="eyebrow">LOCAL CONSOLE · V${escapeHtml(options.version ?? BRIDGE_VERSION)}</span>
            <h1 data-i18n="title">Agent Continue</h1>
          </div>
        </div>
        <p class="sub" data-i18n="subtitle">Local Bridge Console · OAuth 2.1 PIN · Kill Switch · Telemetry &amp; Audit</p>
      </div>
      <nav class="rail-nav-list" aria-label="Control Center Sections">
        <button type="button" class="rail-nav active" data-jump="heroSection"><span class="rail-idx">01</span><span data-i18n="navOverview">Kill Switch &amp; Tunnel</span></button>
        <button type="button" class="rail-nav" data-jump="oauthCard"><span class="rail-idx">02</span><span data-i18n="navOAuth">OAuth 2.1 &amp; PIN</span></button>
        <button type="button" class="rail-nav" data-jump="logsCard"><span class="rail-idx">03</span><span data-i18n="navLogs">Telemetry &amp; Doctor</span></button>
        <button type="button" class="rail-nav" data-jump="publicCard"><span class="rail-idx">04</span><span data-i18n="navPublic">Multi-Assistant Relay</span></button>
      </nav>
      <div class="rail-foot">
        <span id="statusPill" class="pill warn"><span class="dot"></span><span id="statusPillText" data-i18n="onlinePill">Checking connection</span></span>
        <div class="accent-row">
          <span class="accent-label" data-i18n="accentLabel">Accent</span>
          <div class="accent-swatches" role="group" aria-label="Accent Palette">
            <button type="button" class="swatch is-active" data-bridge-accent="ikb" title="Klein Blue" aria-label="Klein Blue" aria-pressed="true"></button>
            <button type="button" class="swatch" data-bridge-accent="safety-orange" title="Safety Orange" aria-label="Safety Orange" aria-pressed="false"></button>
            <button type="button" class="swatch" data-bridge-accent="lemon-green" title="Citron Lime" aria-label="Citron Lime" aria-pressed="false"></button>
            <button type="button" class="swatch" data-bridge-accent="lemon" title="Bauhaus Yellow" aria-label="Bauhaus Yellow" aria-pressed="false"></button>
          </div>
        </div>
        <div class="rail-toggles">
          <button id="themeToggle" class="lang-btn" type="button" aria-pressed="false">Dark</button>
          <button id="langToggle" class="lang-btn" type="button">中文</button>
        </div>
      </div>
    </aside>

    <main class="stage">
      <section id="heroSection" class="hero">
        <div class="hero-head">
          <div>
            <h2 data-i18n="heroTitle">Local Bridge Console &amp; Kill Switch</h2>
            <p class="hero-desc" data-i18n="heroDesc">Local operator panel on 127.0.0.1: pause all remote MCP calls immediately, manage OAuth 2.1 Operator PIN &amp; sessions, generate browser pairing codes, or run bridge doctor checks.</p>
          </div>
          <span class="hero-tag">WINDOWS · V${escapeHtml(options.version ?? BRIDGE_VERSION)}</span>
        </div>

        <div class="meta-strip">
          <div class="chip"><strong data-i18n="chipMode">Mode</strong><span id="tunnelMode">${escapeHtml(tunnelMode)}</span></div>
          <div class="chip"><strong data-i18n="chipProfile">Profile</strong><span id="profileChip" title="${escapeHtml(openaiProfile)}">${escapeHtml(openaiProfile)}</span></div>
          <div class="chip"><strong data-i18n="chipTools">Local tools</strong><span id="toolsChip">--</span></div>
          <div class="chip"><strong data-i18n="chipPersist">OS Service</strong><span id="persistChip">--</span></div>
        </div>

        <div class="cta-row cta-row-4">
          <button id="togglePauseBtn" class="danger" type="button" data-i18n="pauseBtn">Pause (Kill Switch)</button>
          <button id="oneClickBtn" class="primary" type="button" data-i18n="oneClickBtn">Health Check &amp; Heal</button>
          <button id="genPairBtn" type="button" data-i18n="genPairBtn">Pair Browser (3 min)</button>
          <button id="toggleCredBtn" class="ghost" type="button" data-i18n="editCredBtn">OpenAI Key / Tunnel</button>
        </div>
        <div class="cta-row" style="margin-top:8px">
          <button id="selfTestBtn" type="button" data-i18n="selfTestBtn">Test Bridge</button>
          <button id="genBatchPairBtn" type="button" data-i18n="genBatchPairBtn">Batch Pair 9 Browsers (5 min)</button>
          <button id="readToggle" type="button" aria-controls="clientReadPanel" aria-expanded="false" data-i18n="readToggle">Verify client</button>
          ${typeof options.getInstallationReview === 'function' ? '<a href="/ui?view=review#connection-review" data-i18n="reviewLink">Review installation</a>' : ''}
          <a id="checkChatPlugin" href="https://chatgpt.com/settings/plugins-settings" target="_blank" rel="noopener noreferrer" hidden></a>
        </div>
        <section id="clientReadPanel" class="cred-box" aria-labelledby="readTitle" hidden>
          <h3 id="readTitle" data-i18n="readTitle">Workspace read check</h3>
          <p class="cred-hint" data-i18n="readNote">One temporary file. Expires after five minutes.</p>
          <code id="readRoot"></code>
          <div class="cta-row">
            <label for="readClient" data-i18n="readClient">Client</label>
            <select id="readClient"><option value="chatgpt">ChatGPT</option><option value="dot">Dot</option></select>
            <button id="readStart" type="button" data-i18n="readStart" disabled>Create test file</button>
          </div>
          <div id="readStep" hidden>
            <code id="readPrompt"></code>
            <button id="readCopy" type="button" data-i18n="readCopy">Copy request</button>
            <div class="field">
              <label for="readAnswer" data-i18n="readAnswer">Marker returned by the client</label>
              <input id="readAnswer" maxlength="96" autocomplete="off" spellcheck="false" />
            </div>
            <div class="cta-row">
              <button id="readFinish" type="button" class="primary" data-i18n="readFinish">Check receipt</button>
              <button id="readCancel" type="button" data-i18n="readCancel">Cancel</button>
            </div>
          </div>
          <p id="readOutcome" role="status"></p>
        </section>
        <div id="pairCodeBox" class="cred-box" hidden>
          <strong id="pairCodeTitle" data-i18n="pairCodeTitle">One-time browser pair code (expires in 3 min):</strong>
          <code id="pairCodeVal"></code>
          <button id="copyPairCodeBtn" type="button" class="inline-btn" data-i18n="copyPairCodeBtn">Copy Pair Code</button>
        </div>

        <div id="credBox" class="cred-box" hidden>
          <h3 data-i18n="credTitle">OpenAI API Key &amp; Optional Tunnel ID</h3>
          <p class="cred-hint" data-i18n="credHint">Paste an OpenAI Admin Key (sk-admin-...) to create or repair your tunnel automatically. Tunnel ID is optional for existing or project-scoped keys.</p>
          <p class="cred-links">
            <a href="https://platform.openai.com/settings/organization/api-keys" target="_blank" rel="noopener noreferrer" data-i18n="linkKeys">1. OpenAI API Keys →</a> ·
            <a href="https://platform.openai.com/settings/organization/tunnels" target="_blank" rel="noopener noreferrer" data-i18n="linkTunnels">2. OpenAI Tunnels (optional) →</a> ·
            <a href="https://chatgpt.com/plugins" target="_blank" rel="noopener noreferrer" data-i18n="linkPlugins">3. ChatGPT Plugins →</a>
          </p>
          <div class="field-grid">
            <div class="field">
              <label for="apiKeyInput" data-i18n="lblApiKey">OpenAI API Key (Admin Key auto-creates tunnel; file:/env: ref supported)</label>
              <input id="apiKeyInput" type="password" placeholder="sk-admin-... / file:C:/path/key.txt" autocomplete="off" spellcheck="false">
            </div>
            <div class="field">
              <label for="tunnelIdInput" data-i18n="lblTunnelId">OpenAI Tunnel ID (optional · auto-created with Admin Key)</label>
              <input id="tunnelIdInput" type="text" placeholder="Optional: tunnel_xxxxxxxxxxxxxxxx" autocomplete="off" spellcheck="false">
            </div>
            <div class="field">
              <label for="profileAliasInput" data-i18n="lblProfileAlias">Tunnel Profile Alias (optional · default private-research)</label>
              <input id="profileAliasInput" type="text" maxlength="49" placeholder="private-research / dot-2 ... dot-9" autocomplete="off" spellcheck="false">
            </div>
          </div>
          <div class="cta-row" style="margin-top:10px">
            <button id="saveCredBtn" class="primary" type="button" data-i18n="saveCredBtn">Save Key &amp; Configure Tunnel</button>
          </div>
        </div>

        <div id="feedback" class="status-note" role="status" aria-live="polite"></div>
        <ul id="pipelineList" class="pipeline" hidden></ul>
      </section>

      <section id="oauthCard" class="oauth-top">
        <h3 data-i18n="oauthTitle">OAuth 2.1 Operator PIN &amp; Session Guardrails</h3>
        <p class="kv"><strong data-i18n="lblMcpUrl">MCP Endpoint:</strong> <code id="mcpUrl">${escapeHtml(mcpUrl)}</code></p>
        <p class="kv"><strong data-i18n="lblPin">OAuth 2.1 Operator PIN:</strong> <code id="pinValue">••••-••••-••••</code><button id="togglePinBtn" type="button" class="ghost inline-btn" data-i18n="revealPinBtn">Reveal PIN</button></p>
        <p class="kv"><strong data-i18n="lblScope">Scope / Sensitive Guard / Calls:</strong> <span id="accessScope">Full current-user access</span> · <span id="sensitiveGuard">Enabled</span> · <span id="callStats">0 / 0</span><button id="toggleCuBtn" type="button" class="ghost inline-btn">Computer Use: On</button></p>
        <p class="kv" id="federationStatusRow"><strong data-i18n="lblFederation">Federation:</strong> <span id="federationStatusInline">${escapeHtml(fedInlineText)}</span></p>
        <div id="clientsList" class="kv">No external OAuth clients authorized yet.</div>
        <div class="cta-row cta-row-4" style="margin-top:12px">
          <button id="copyPinBtn" class="primary" type="button" data-i18n="copyPinBtn">Copy PIN</button>
          <button id="rotatePinBtn" type="button" data-i18n="rotatePinBtn">Rotate PIN</button>
          <button id="copyUrlBtn" type="button" data-i18n="copyUrlBtn">Copy MCP URL</button>
          <button id="revokeAllBtn" class="danger" type="button" data-i18n="revokeBtn">Revoke All Sessions</button>
        </div>
      </section>

      <section class="cap-grid" aria-label="Bridge Capabilities">
        <button type="button" class="cap-banner" data-cap-theme="ikb" data-jump="heroSection">
          <div class="cap-body">
            <span class="cap-tag" data-i18n="cap1Tag">01 · KILL SWITCH &amp; GUARD</span>
            <div class="cap-title" data-i18n="cap1Title">Pause, Resume &amp; ACL Guard</div>
            <div class="cap-foot"><span class="cap-sub" data-i18n="cap1Sub">Instant Remote Cutoff</span><span class="cap-go" aria-hidden="true">&rarr;</span></div>
          </div>
          <canvas class="cap-canvas" data-cap-art="0" aria-hidden="true"></canvas>
        </button>
        <button type="button" class="cap-banner" data-cap-theme="safety-orange" data-jump="oauthCard">
          <div class="cap-body">
            <span class="cap-tag" data-i18n="cap2Tag">02 · OAUTH 2.1 + PIN</span>
            <div class="cap-title" data-i18n="cap2Title">Operator PIN &amp; Session Guard</div>
            <div class="cap-foot"><span class="cap-sub" data-i18n="cap2Sub">PKCE · Rotate PIN · Revoke All</span><span class="cap-go" aria-hidden="true">&rarr;</span></div>
          </div>
          <canvas class="cap-canvas" data-cap-art="1" aria-hidden="true"></canvas>
        </button>
        <button type="button" class="cap-banner" data-cap-theme="lemon-green" data-jump="logsCard">
          <div class="cap-body">
            <span class="cap-tag" data-i18n="cap3Tag">03 · TELEMETRY &amp; DOCTOR</span>
            <div class="cap-title" data-i18n="cap3Title">Doctor Checks, Audit &amp; Logs</div>
            <div class="cap-foot"><span class="cap-sub" data-i18n="cap3Sub">install.log · daemon · JSON</span><span class="cap-go" aria-hidden="true">&rarr;</span></div>
          </div>
          <canvas class="cap-canvas" data-cap-art="2" aria-hidden="true"></canvas>
        </button>
        <button type="button" class="cap-banner" data-cap-theme="lemon" data-jump="publicCard">
          <div class="cap-body">
            <span class="cap-tag" data-i18n="cap4Tag">04 · MULTI-ASSISTANT RELAY</span>
            <div class="cap-title" data-i18n="cap4Title">Gemini / Claude HTTPS Relay</div>
            <div class="cap-foot"><span class="cap-sub" data-i18n="cap4Sub">Workers · Tailscale · Quick</span><span class="cap-go" aria-hidden="true">&rarr;</span></div>
          </div>
          <canvas class="cap-canvas" data-cap-art="3" aria-hidden="true"></canvas>
        </button>
      </section>

      <details id="advancedDrawer" class="drawer">
        <summary data-i18n="advancedTitle">Doctor Diagnostics, Multi-Assistant Relay, Logs &amp; Audit</summary>
        <div class="drawer-body">
          <div id="browserFleetCard" class="subcard">
            <div class="log-toolbar">
              <h3 style="margin:0" data-i18n="fleetTitle">9-Browser Multi-Account Extension Fleet (Chrome / Edge / Firefox)</h3>
              <button id="refreshFleetBtn" class="ghost" type="button" data-i18n="fleetRefreshBtn">Refresh Fleet</button>
            </div>
            <p class="cred-hint" data-i18n="fleetHint">Local Bridge is already running: other browsers do not need the Win+R installer again — load the extension and paste one batch pair code from above.</p>
            <p class="kv" id="fleetSummary">--</p>
            <div id="fleetList" class="doctor-grid"></div>
          </div>
          <div id="browserPolicyCard" class="subcard">
            <div class="log-toolbar">
              <h3 style="margin:0" data-i18n="bpTitle">Browser Resource Governor (Opt-In)</h3>
              <button id="bpRefreshBtn" class="ghost" type="button" data-i18n="bpRefreshBtn">Refresh Policy</button>
            </div>
            <p class="cred-hint" data-i18n="bpHint">Read-only by default. Never modifies HKLM, prolasso.ini, or scheduled tasks; applying HKCU / Firefox user.js requires preview + explicit confirmation and saves a rollback snapshot.</p>
            <div id="bpStatusPills" class="doctor-grid"></div>
            <div class="field-grid" style="margin-top:10px">
              <div class="field">
                <label for="bpPresetSelect" data-i18n="bpPresetLbl">Preset</label>
                <select id="bpPresetSelect">
                  <option value="balanced">balanced (4096 MB)</option>
                  <option value="unattended">unattended (3072 MB)</option>
                  <option value="strict">strict (2048 MB)</option>
                </select>
              </div>
              <div class="field">
                <label for="bpLimitMbInput" data-i18n="bpLimitLbl">Memory limit MB (optional)</label>
                <input id="bpLimitMbInput" type="number" min="1024" max="16384" step="256" placeholder="Preset default">
              </div>
            </div>
            <div style="display:flex;flex-wrap:wrap;gap:12px;align-items:center;margin-top:8px;font-size:12px;color:var(--secondary)">
              <label style="display:inline-flex;gap:6px;align-items:center;cursor:pointer"><input id="bpExcludeAiChk" type="checkbox"> <span data-i18n="bpExcludeAi">Exclude AI sites</span></label>
              <label style="display:inline-flex;gap:6px;align-items:center;cursor:pointer"><input id="bpDisableHwAccelChk" type="checkbox"> <span data-i18n="bpDisableHw">Disable hardware accel</span></label>
            </div>
            <label style="display:flex;gap:8px;align-items:flex-start;margin-top:10px;font-size:12px;color:var(--ink);cursor:pointer">
              <input id="bpConfirmChk" type="checkbox" style="margin-top:2px">
              <span data-i18n="bpConfirmLbl">I reviewed the preview diff and explicitly confirm writing HKCU / Firefox user.js (or rolling back the latest snapshot).</span>
            </label>
            <div class="cta-row" style="margin-top:10px">
              <button id="bpPreviewBtn" type="button" data-i18n="bpPreviewBtn">Preview Diff</button>
              <button id="bpApplyBtn" class="primary" type="button" disabled data-i18n="bpApplyBtn">Confirm &amp; Apply</button>
              <button id="bpRollbackBtn" class="ghost" type="button" disabled data-i18n="bpRollbackBtn">Rollback Latest</button>
            </div>
            <p id="bpFeedback" class="kv" style="margin-top:8px"></p>
            <div id="bpPlanOut" class="step-list" hidden></div>
          </div>
          <div id="publicCard" class="subcard">
            <h3 id="publicTitleHeading" data-i18n="publicTitle">Multi-Assistant Public HTTPS Endpoint (Gemini / Claude / DeepSeek · Kimi · GLM · MiniMax)</h3>
            <p class="kv"><strong>Status:</strong> <span id="publicEndpointStatus">stopped</span> · <code><span id="publicMcpUrl">-</span></code></p>
            <p class="kv"><strong>Backup Failover:</strong> <span id="publicBackupStatus">stopped</span> · <code><span id="publicBackupUrl">-</span></code></p>
            <div class="field-grid">
              <div class="field">
                <label for="publicProviderSelect">Provider</label>
                <select id="publicProviderSelect">
                  <option value="tailscale-funnel">Tailscale Funnel (Zero Cloudflare · Fixed *.ts.net · Recommended)</option>
                  <option value="cloudflare-worker">Cloudflare Workers Relay (1-Click Deploy · Permanent workers.dev)</option>
                  <option value="cloudflare-quick">Cloudflare Quick Tunnel (Zero-Account 1-Min Trial · Ephemeral)</option>
                  <option value="cloudflare-named">Cloudflare Named Tunnel (Token + custom hostname)</option>
                </select>
              </div>
              <div class="field">
                <label for="publicHostnameInput">Custom Hostname / Worker URL</label>
                <input id="publicHostnameInput" type="text" placeholder="https://agent-continue-relay.subdomain.workers.dev or mcp.example.com" autocomplete="off" spellcheck="false">
              </div>
              <div class="field">
                <label for="publicTokenInput">Tunnel Token / Worker RELAY_SECRET</label>
                <input id="publicTokenInput" type="password" placeholder="Secret / Token (saved locally with ACL)" autocomplete="off" spellcheck="false">
              </div>
              <div class="field">
                <label for="backupProviderSelect">Standby / Auto-Failover Backup</label>
                <select id="backupProviderSelect">
                  <option value="">None (Primary only)</option>
                  <option value="cloudflare-quick">Auto-Failover Cloudflare Quick Tunnel (zero-quota standby)</option>
                  <option value="tailscale-funnel">Dual-Active Tailscale Funnel (zero Cloudflare quota)</option>
                  <option value="cloudflare-named">Dual-Active Cloudflare Named Tunnel (zero Workers quota)</option>
                </select>
              </div>
              <div class="field">
                <label for="backupHostnameInput">Backup Named Hostname (optional)</label>
                <input id="backupHostnameInput" type="text" placeholder="backup-mcp.example.com" autocomplete="off" spellcheck="false">
              </div>
              <div class="field">
                <label for="backupTokenInput">Backup Named Token (optional)</label>
                <input id="backupTokenInput" type="password" placeholder="Backup Tunnel Token (ACL protected)" autocomplete="off" spellcheck="false">
              </div>
            </div>
            <div class="cta-row" style="margin-top:10px">
              <button id="enablePublicBtn" type="button" data-i18n="enablePublicBtn">Enable Public HTTPS MCP</button>
              <button id="disablePublicBtn" type="button" data-i18n="disablePublicBtn">Disable Public Endpoint</button>
            </div>
            <div id="publicQuickLinks" class="cta-row" style="margin-top:8px;align-items:center">
              <span id="uiTailscaleBadge" class="doc-pill">Tailscale: checking...</span>
              <a class="inline-btn" href="https://tailscale.com/download/windows" target="_blank" rel="noopener noreferrer" data-i18n="uiTailscaleInstallLink">Install Tailscale (Zero CF)</a>
              <a class="inline-btn" href="https://deploy.workers.cloudflare.com/?url=https://github.com/Spartina-Technology/agent-continue-relay" target="_blank" rel="noopener noreferrer" data-i18n="uiWorkerOneClickLink">1-Click Deploy Workers Relay</a>
              <a id="uiTailscaleEnableLink" class="inline-btn" href="https://login.tailscale.com/" target="_blank" rel="noopener noreferrer" hidden data-i18n="uiTailscaleEnableLink">Enable Tailscale Funnel</a>
            </div>
          </div>
          <div id="federationCard" class="subcard">
            <h3 id="federationTitleHeading" data-i18n="federationTitle">Local / LAN Upstream MCP Federation (Read-Only View)</h3>
            <p class="kv"><strong data-i18n="federationStateLabel">Status:</strong> <span id="federationSummary" data-i18n="federationDisabled">Disabled (opt-in)</span></p>
            <p class="kv" id="federationShareNote" data-i18n="federationShareNote">Enabled upstreams are shared across both HTTP /mcp and OpenAI Official Tunnel stdio.</p>
            <p class="kv" id="federationConfigNote" hidden></p>
            <div class="cta-row" style="margin-top:8px">
              <button id="probeFederationBtn" type="button" data-i18n="probeFederationBtn">Probe Upstreams</button>
              <button id="restartTunnelsBtn" type="button" data-i18n="restartTunnelsBtn" hidden>Reconnect Tunnels &amp; Probe</button>
            </div>
            <div id="federationTunnelList" class="doctor-grid"></div>
            <div id="federationList" class="doctor-grid"></div>
            <div id="federationProbeOut" class="doctor-grid" hidden></div>
          </div>
          <div id="doctorCard" class="subcard">
            <h3 data-i18n="docTitle">Official tunnel-client doctor checks</h3>
            <p class="kv" id="tunnelDetail">${escapeHtml(tunnelDetail)}</p>
            <div id="doctorChecks" class="doctor-grid"><span class="kv" data-i18n="docEmpty">Run Health Check &amp; Heal above to inspect every official doctor check.</span></div>
          </div>

          <div id="logsCard" class="subcard">
            <div class="log-toolbar">
              <h3 style="margin:0" data-i18n="runtimeLogTitle">Runtime Telemetry &amp; Diagnostic Logs (Sanitized)</h3>
              <div class="cta-row">
                <button id="refreshLogsBtn" class="ghost" type="button" data-i18n="refreshLogsBtn">Refresh Logs</button>
                <button id="copyDiagMdBtn" class="ghost" type="button" data-i18n="copyDiagMdBtn">Copy Diagnostics (MD)</button>
                <button id="exportDiagJsonBtn" class="ghost" type="button" data-i18n="exportDiagJsonBtn">Export Diagnostics JSON</button>
              </div>
            </div>
            <div id="runtimeStrip" class="meta-strip" style="margin:8px 0 12px">
              <div class="chip"><strong>Node</strong><span id="rtNode">--</span></div>
              <div class="chip"><strong>PID</strong><span id="rtPid">--</span></div>
              <div class="chip"><strong data-i18n="chipUptime">Uptime</strong><span id="rtUptime">--</span></div>
              <div class="chip"><strong data-i18n="chipAlerts">Warn / Error</strong><span id="rtAlerts">0 / 0</span></div>
            </div>
            <div class="log-toolbar">
              <div class="filter-pills">
                <button id="logFilterAll" class="filter-pill active" type="button" data-i18n="filterAll">All Events</button>
                <button id="logFilterWarn" class="filter-pill" type="button" data-i18n="filterWarn">Warn &amp; Error</button>
              </div>
              <span id="logFileMetaNote" class="kv" style="margin:0"></span>
            </div>
            <h3 style="margin-top:8px" data-i18n="eventsTitle">Bridge &amp; Auto-Heal Events</h3>
            <ol id="eventsList" class="event-list">
              <li class="event-item" data-i18n="eventsEmpty">No events matching the current filter.</li>
            </ol>
            <h3 style="margin-top:12px" data-i18n="sysLogTitle">Install &amp; Daemon Log Tail (install.log · daemon.log)</h3>
            <pre id="sysLogPre" class="sys-log">--</pre>
          </div>

          <div id="auditCard" class="subcard">
            <h3 data-i18n="auditTitle">Recent Tool Audit Log (Sanitized)</h3>
            <div id="auditTelemetryStrip" class="meta-strip" style="margin:8px 0 12px">
              <div class="chip"><strong data-i18n="auditChipCalls">Calls</strong><span id="auditCallsStat">0</span></div>
              <div class="chip"><strong data-i18n="auditChipOutcomes">OK / Err / Blk</strong><span id="auditOutcomesStat">0 / 0 / 0</span></div>
              <div class="chip"><strong data-i18n="auditChipLatency">P50 / P95</strong><span id="auditLatencyStat">-- / --</span></div>
              <div class="chip"><strong data-i18n="auditChipTopTools">Top Tools</strong><span id="auditTopToolsStat">--</span></div>
            </div>
            <div class="table-wrap">
              <table>
                <thead>
                  <tr><th>Time</th><th>Principal</th><th>Tool</th><th>Outcome</th><th>Summary</th></tr>
                </thead>
                <tbody id="auditBody">
                  <tr><td colspan="5">No tool calls recorded yet.</td></tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </details>
    </main>
  </div>

  <script nonce="${escapeHtml(nonce)}">
    const LOCAL_TOKEN = ${safeInlineJson(localControlToken)};
    let currentStatus = null;
    let currentLogs = null;
    let logLevelFilter = 'all';
    let pinVisible = false;
    let pairCodeMode = 'single';
    let currentFleet = null;
    let currentBrowserPolicy = null;
    let bpPlanToken = '';
    let bpLastWarnings = [];
    let bpBusy = false;
    let lastBpPlan = null;
    let lastBpFeedback = null;
    let userSelectedProvider = false;
    let userSelectedBackup = false;
    let uiTheme = 'light';
    let uiAccent = 'ikb';
    try {
      const savedAccent = localStorage.getItem('acBridgeAccent');
      if (['ikb', 'safety-orange', 'lemon-green', 'lemon'].includes(savedAccent)) uiAccent = savedAccent;
    } catch { /* ignore */ }
    let lang = (navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';

    const I18N = {
      zh: {
        eyebrow: '本地控制台 · V' + ${safeInlineJson(String(options.version ?? BRIDGE_VERSION))},
        title: 'Agent Continue',
        subtitle: '本机控制台 · OAuth 2.1 PIN · 急停开关 · 遥测与审计',
        navOverview: '急停与隧道',
        navOAuth: 'OAuth 2.1 与 PIN',
        navLogs: '遥测与 Doctor',
        navPublic: '多助手公网通道',
        accentLabel: '强调色',
        heroTitle: '本机控制台与急停开关',
        heroDesc: '127.0.0.1 本机运维面板：立即急停所有远程 MCP 调用、管理 OAuth 2.1 Operator PIN 与会话、生成浏览器配对码或运行自检修复。',
        cap1Tag: '01 · 急停与护栏',
        cap1Title: '紧急暂停与权限护栏',
        cap1Sub: '即时切断远程调用',
        cap2Tag: '02 · OAUTH 2.1 + PIN',
        cap2Title: 'Operator PIN 与会话吊销',
        cap2Sub: 'PKCE · 轮换 PIN · 撤销会话',
        cap3Tag: '03 · 全链路遥测',
        cap3Title: 'Doctor 检查、审计与日志',
        cap3Sub: 'install.log · daemon · JSON',
        cap4Tag: '04 · 多助手公网中继',
        cap4Title: 'Gemini / Claude HTTPS 中继',
        cap4Sub: 'Tailscale 免 CF · Workers · Quick',
        publicTitle: '多账号公网 HTTPS 通道（ChatGPT OAuth · Gemini · Claude · CLI）',
        enablePublicBtn: '启用公网 HTTPS MCP',
        disablePublicBtn: '停止公网通道',
        uiTailscaleInstallLink: '下载 Tailscale（零 CF 固定域名）',
        uiWorkerOneClickLink: 'Cloudflare Workers 30 秒一键部署',
        uiTailscaleEnableLink: '去 Tailscale 后台开启 Funnel →',
        chipMode: '托管模式', chipProfile: '官方配置', chipTools: '本地工具', chipPersist: '系统常驻',
        oneClickBtn: '健康自检与自愈',
        oneClickBusy: '正在检测环境、运行官方 doctor 并修复隧道…',
        genPairBtn: '浏览器配对码 (3 分钟)',
        genBatchPairBtn: '批量配对 9 浏览器 (5 分钟)',
        pairCodeTitle: '一次性浏览器配对码（3 分钟内有效）：',
        batchPairCodeTitle: '多浏览器批量配对码（5 分钟有效 · 最多 12 次使用 · 无需重复执行 Win+R 安装）：',
        copyPairCodeBtn: '复制配对码',
        pauseBtn: '急停暂停', resumeBtn: '恢复远程访问',
        editCredBtn: 'OpenAI 密钥 / 隧道',
        credTitle: '填入 OpenAI API Key（Tunnel ID 可选）',
        credHint: '使用 OpenAI Admin Key（sk-admin-...）即可自动创建或修复隧道；已有或项目级密钥可按需选填 Tunnel ID。',
        linkKeys: '1. 创建 OpenAI API Key →',
        linkTunnels: '2. 查看或创建 Tunnel ID（可选）→',
        linkPlugins: '3. 在 ChatGPT Plugins 刷新绑定 →',
        lblApiKey: 'OpenAI API Key（Admin Key 自动建隧道；支持 file:/env: 引用）',
        lblTunnelId: 'OpenAI Tunnel ID（可选 · Admin Key 将自动创建）',
        lblProfileAlias: '多账号隧道别名（可选 · 默认 private-research）',
        invalidProfileAliasErr: '隧道别名无效：需以字母或数字开头，长度 1–49，仅允许字母、数字、- 或 _。',
        fleetTitle: '9 浏览器多账号扩展矩阵（Chrome / Edge / Firefox）',
        fleetRefreshBtn: '刷新矩阵',
        fleetHint: '本机 Bridge 已运行：其余浏览器无需再跑 Win+R 单行安装命令，加载扩展后点击上方“批量配对 9 浏览器 (5 分钟)”输入同一个 6 位码即可。',
        bpTitle: '浏览器资源治理（显式确认 · Opt-In）',
        bpRefreshBtn: '刷新策略',
        bpHint: '默认只读。绝不静默修改 HKLM、prolasso.ini 或计划任务；写入 HKCU / Firefox user.js 必须先预览再勾选确认，并自动保存回滚快照。',
        bpPresetLbl: '预设方案',
        bpLimitLbl: '内存上限 MB（可选）',
        bpLimitPlaceholder: '预设默认值',
        bpExcludeAi: '排除 AI 站点',
        bpDisableHw: '禁用硬件加速',
        bpConfirmLbl: '我已核对预览差异，明确确认应用 HKCU / Firefox user.js 变更（或回滚最近快照）。',
        bpPreviewBtn: '预览变更',
        bpApplyBtn: '确认并应用',
        bpRollbackBtn: '回滚最近快照',
        bpLoading: '正在处理…',
        saveCredBtn: '保存密钥并配置隧道',
        advancedTitle: 'Doctor 诊断、多助手公网中继、日志与审计',
        docTitle: '官方 tunnel-client doctor 检查项',
        docEmpty: '点击上方的“健康自检与自愈”即可查看完整 doctor 检查项。',
        oauthTitle: 'OAuth 2.1 Operator PIN 与会话护栏',
        lblMcpUrl: 'MCP 地址:', lblPin: 'OAuth 2.1 Operator PIN:',
        lblScope: '权限范围 / 敏感保护 / 本次 HTTP 进程调用与拦截:',
        lblFederation: '外部联邦:',
        copyUrlBtn: '复制 MCP URL', revealPinBtn: '显示 PIN', hidePinBtn: '隐藏 PIN',
        copyPinBtn: '复制 PIN', rotatePinBtn: '轮换 PIN', revokeBtn: '撤销全部会话',
        auditTitle: '最近工具调用审计（已脱敏）',
        auditChipCalls: '调用总数',
        auditChipOutcomes: '成功 / 错误 / 拦截',
        auditChipLatency: 'P50 / P95',
        auditChipTopTools: '高频工具',
        runtimeLogTitle: '运行遥测与全链路诊断日志（已脱敏）',
        refreshLogsBtn: '刷新日志',
        copyDiagMdBtn: '复制诊断摘要 (MD)',
        exportDiagJsonBtn: '导出诊断 JSON',
        chipUptime: '运行时长',
        chipAlerts: '告警 / 错误',
        filterAll: '全部事件',
        filterWarn: '仅告警与错误',
        eventsTitle: '后台自愈与桥接事件',
        eventsEmpty: '当前筛选下暂无事件记录。',
        sysLogTitle: '安装与守护进程日志（install.log · daemon.log）',
        sysLogEmpty: '暂无 install.log 或 daemon.log 日志。',
        onlinePill: '正在检查连接', pausedPill: '已暂停 · 急停', needInputPill: '待填 OpenAI Key', degradedPill: '降级 · 隧道未就绪',
        selfTestBtn: '运行 Bridge 自检', selfTestBusy: '正在检查 Bridge…',
        readToggle:'验证客户端', readTitle:'工作区读回核验', readClient:'客户端', readStart:'创建测试文件',
        reviewLink:'核对本机安装',
        readNote:'只创建一个临时文件，五分钟后过期。核验的是本次读取，不是账号身份。',
        readCopy:'复制请求', readAnswer:'客户端返回的标记', readFinish:'核对回执', readCancel:'取消',
        selfTestPass: 'Bridge 自检通过，未测试外部客户端调用',
        cuEnableBtn: '桌面控制：开启 (26 工具)', cuDisableBtn: '桌面控制：关闭 (18 工具)',
        federationTitle: '本机 / 局域网外部 MCP 联邦（只读视图）',
        federationStateLabel: '状态:',
        federationDisabled: '已关闭（需本机显式启用 upstream-mcps.json）',
        federationShareNote: '已启用的上游 MCP 会同时共享给 HTTP /mcp 与 OpenAI 官方隧道 stdio 两种入口；已配置的 sshTunnels 会随 Bridge 自动启动并自愈重连。',
        probeFederationBtn: '探测上游',
        probeFederationBusy: '正在探测上游 MCP…',
        probeFederationEmpty: '当前没有已启用的上游 MCP 可探测。',
        restartTunnelsBtn: '重连 SSH 隧道并探测',
        restartTunnelsBusy: '正在重连 SSH 隧道…',
        langNext: 'EN',
        themeToDark: '深色',
        themeToLight: '浅色',
      },
      en: {
        eyebrow: 'LOCAL CONSOLE · V' + ${safeInlineJson(String(options.version ?? BRIDGE_VERSION))},
        title: 'Agent Continue',
        subtitle: 'Local Bridge Console · OAuth 2.1 PIN · Kill Switch · Telemetry & Audit',
        navOverview: 'Kill Switch & Tunnel',
        navOAuth: 'OAuth 2.1 & PIN',
        navLogs: 'Telemetry & Doctor',
        navPublic: 'Multi-Assistant Relay',
        accentLabel: 'Accent',
        heroTitle: 'Local Bridge Console & Kill Switch',
        heroDesc: 'Local operator panel on 127.0.0.1: pause all remote MCP calls immediately, manage OAuth 2.1 Operator PIN & sessions, generate browser pairing codes, or run bridge doctor checks.',
        cap1Tag: '01 · KILL SWITCH & GUARD',
        cap1Title: 'Pause, Resume & ACL Guard',
        cap1Sub: 'Instant Remote Cutoff',
        cap2Tag: '02 · OAUTH 2.1 + PIN',
        cap2Title: 'Operator PIN & Session Guard',
        cap2Sub: 'PKCE · Rotate PIN · Revoke All',
        cap3Tag: '03 · TELEMETRY & DOCTOR',
        cap3Title: 'Doctor Checks, Audit & Logs',
        cap3Sub: 'install.log · daemon · JSON',
        cap4Tag: '04 · MULTI-ASSISTANT RELAY',
        cap4Title: 'Gemini / Claude HTTPS Relay',
        cap4Sub: 'Tailscale Zero-CF · Workers · Quick',
        publicTitle: 'Multi-Account Public HTTPS Endpoint (ChatGPT OAuth · Gemini · Claude · CLI)',
        enablePublicBtn: 'Enable Public HTTPS MCP',
        disablePublicBtn: 'Disable Public Endpoint',
        uiTailscaleInstallLink: 'Install Tailscale (Zero CF)',
        uiWorkerOneClickLink: '1-Click Deploy Workers Relay',
        uiTailscaleEnableLink: 'Open Tailscale to Enable Funnel →',
        chipMode: 'Mode', chipProfile: 'Profile', chipTools: 'Local tools', chipPersist: 'OS Service',
        oneClickBtn: 'Health Check & Heal',
        oneClickBusy: 'Checking environment, running official doctor and auto-heal...',
        genPairBtn: 'Pair Browser (3 min)',
        genBatchPairBtn: 'Batch Pair 9 Browsers (5 min)',
        pairCodeTitle: 'One-time browser pair code (expires in 3 min):',
        batchPairCodeTitle: 'Multi-browser batch pair code (valid 5 min · up to 12 uses · no Win+R reinstall needed):',
        copyPairCodeBtn: 'Copy Pair Code',
        pauseBtn: 'Pause (Kill Switch)', resumeBtn: 'Resume Access',
        editCredBtn: 'OpenAI Key / Tunnel',
        credTitle: 'OpenAI API Key & Optional Tunnel ID',
        credHint: 'Paste an OpenAI Admin Key (sk-admin-...) to create or repair your tunnel automatically. Tunnel ID is optional for existing or project-scoped keys.',
        linkKeys: '1. OpenAI API Keys →',
        linkTunnels: '2. OpenAI Tunnels (optional) →',
        linkPlugins: '3. ChatGPT Plugins →',
        lblApiKey: 'OpenAI API Key (Admin Key auto-creates tunnel; file:/env: ref supported)',
        lblTunnelId: 'OpenAI Tunnel ID (optional · auto-created with Admin Key)',
        lblProfileAlias: 'Tunnel Profile Alias (optional · default private-research)',
        invalidProfileAliasErr: 'Invalid profile alias: start with a letter or digit, max 49 chars (letters, digits, - or _).',
        fleetTitle: '9-Browser Multi-Account Extension Fleet (Chrome / Edge / Firefox)',
        fleetRefreshBtn: 'Refresh Fleet',
        fleetHint: 'Local Bridge is already running: other browsers do not need the Win+R installer again — load the extension and paste one batch pair code from above.',
        bpTitle: 'Browser Resource Governor (Opt-In)',
        bpRefreshBtn: 'Refresh Policy',
        bpHint: 'Read-only by default. Never modifies HKLM, prolasso.ini, or scheduled tasks; applying HKCU / Firefox user.js requires preview + explicit confirmation and saves a rollback snapshot.',
        bpPresetLbl: 'Preset',
        bpLimitLbl: 'Memory limit MB (optional)',
        bpLimitPlaceholder: 'Preset default',
        bpExcludeAi: 'Exclude AI sites',
        bpDisableHw: 'Disable hardware accel',
        bpConfirmLbl: 'I reviewed the preview diff and explicitly confirm writing HKCU / Firefox user.js (or rolling back the latest snapshot).',
        bpPreviewBtn: 'Preview Diff',
        bpApplyBtn: 'Confirm & Apply',
        bpRollbackBtn: 'Rollback Latest',
        bpLoading: 'Working…',
        saveCredBtn: 'Save Key & Configure Tunnel',
        advancedTitle: 'Doctor Diagnostics, Multi-Assistant Relay, Logs & Audit',
        docTitle: 'Official tunnel-client doctor checks',
        docEmpty: 'Run Health Check & Heal above to inspect every official doctor check.',
        oauthTitle: 'OAuth 2.1 Operator PIN & Session Guardrails',
        lblMcpUrl: 'MCP Endpoint:', lblPin: 'OAuth 2.1 Operator PIN:',
        lblScope: 'Scope / Sensitive Guard / HTTP calls and blocks this run:',
        lblFederation: 'Federation:',
        copyUrlBtn: 'Copy MCP URL', revealPinBtn: 'Reveal PIN', hidePinBtn: 'Hide PIN',
        copyPinBtn: 'Copy PIN', rotatePinBtn: 'Rotate PIN', revokeBtn: 'Revoke All Sessions',
        auditTitle: 'Recent Tool Audit Log (Sanitized)',
        auditChipCalls: 'Calls',
        auditChipOutcomes: 'OK / Err / Blk',
        auditChipLatency: 'P50 / P95',
        auditChipTopTools: 'Top Tools',
        runtimeLogTitle: 'Runtime Telemetry & Diagnostic Logs (Sanitized)',
        refreshLogsBtn: 'Refresh Logs',
        copyDiagMdBtn: 'Copy Diagnostics (MD)',
        exportDiagJsonBtn: 'Export Diagnostics JSON',
        chipUptime: 'Uptime',
        chipAlerts: 'Warn / Error',
        filterAll: 'All Events',
        filterWarn: 'Warn & Error',
        eventsTitle: 'Bridge & Auto-Heal Events',
        eventsEmpty: 'No events matching the current filter.',
        sysLogTitle: 'Install & Daemon Log Tail (install.log · daemon.log)',
        sysLogEmpty: 'No install.log or daemon.log lines recorded yet.',
        onlinePill: 'Checking connection', pausedPill: 'Paused · Kill Switch', needInputPill: 'Needs OpenAI Key', degradedPill: 'Degraded · Tunnel Down',
        selfTestBtn: 'Test Bridge', selfTestBusy: 'Testing Bridge…',
        readToggle:'Verify client', readTitle:'Workspace read check', readClient:'Client', readStart:'Create test file',
        reviewLink:'Review installation',
        readNote:'One temporary file. Expires in five minutes. Checks this read, not account identity.',
        readCopy:'Copy request', readAnswer:'Marker returned by the client', readFinish:'Check receipt', readCancel:'Cancel',
        selfTestPass: 'Bridge passed. Hosted client calls not tested',
        cuEnableBtn: 'Computer Use: On (26)', cuDisableBtn: 'Computer Use: Off (18)',
        federationTitle: 'Local / LAN Upstream MCP Federation (Read-Only View)',
        federationStateLabel: 'Status:',
        federationDisabled: 'Disabled (opt-in)',
        federationShareNote: 'Enabled upstreams are shared across both HTTP /mcp and OpenAI Official Tunnel stdio. Configured sshTunnels auto-start and self-heal inside the Bridge daemon.',
        probeFederationBtn: 'Probe Upstreams',
        probeFederationBusy: 'Probing upstream MCPs…',
        probeFederationEmpty: 'No enabled upstream MCPs to probe.',
        restartTunnelsBtn: 'Reconnect Tunnels & Probe',
        restartTunnelsBusy: 'Reconnecting SSH tunnels…',
        langNext: '中文',
        themeToDark: 'Dark',
        themeToLight: 'Light',
      },
    };

    function t(key) { return (I18N[lang] && I18N[lang][key]) || I18N.en[key] || key; }

    function resolveEffectiveDark() {
      return uiTheme === 'dark';
    }

    function applyAccent() {
      const next = ['ikb', 'safety-orange', 'lemon-green', 'lemon'].includes(uiAccent) ? uiAccent : 'ikb';
      uiAccent = next;
      document.documentElement.dataset.accent = next;
      for (const btn of document.querySelectorAll('[data-bridge-accent]')) {
        const active = btn.dataset.bridgeAccent === next;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      }
      try { localStorage.setItem('acBridgeAccent', next); } catch { /* ignore */ }
    }

    function applyTheme() {
      const root = document.documentElement;
      const dark = resolveEffectiveDark();
      root.dataset.theme = dark ? 'dark' : 'light';
      root.style.colorScheme = dark ? 'dark' : 'light';
      const btn = document.getElementById('themeToggle');
      if (btn) {
        btn.textContent = dark ? t('themeToLight') : t('themeToDark');
        btn.setAttribute('aria-pressed', dark ? 'true' : 'false');
      }
    }

    function applyLocale() {
      document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
      for (const el of document.querySelectorAll('[data-i18n]')) {
        const key = el.getAttribute('data-i18n');
        if (key && I18N[lang][key]) el.textContent = I18N[lang][key];
      }
      document.getElementById('langToggle').textContent = t('langNext');
      document.getElementById('togglePinBtn').textContent = pinVisible ? t('hidePinBtn') : t('revealPinBtn');
      const pct = document.getElementById('pairCodeTitle');
      if (pct) pct.textContent = pairCodeMode === 'batch' ? t('batchPairCodeTitle') : t('pairCodeTitle');
      applyTheme();
      if (currentStatus) renderStatus(currentStatus);
      if (currentLogs) renderLogsSection(currentLogs);
      if (currentFleet) renderBrowserFleet(currentFleet);
      const bpLimitEl = document.getElementById('bpLimitMbInput');
      if (bpLimitEl) bpLimitEl.placeholder = t('bpLimitPlaceholder');
      if (currentBrowserPolicy) renderBrowserPolicy(currentBrowserPolicy);
      if (lastBpPlan) renderCachedBpPlan();
      if (lastBpFeedback) renderBpFeedback();
    }

    function renderBrowserFleet(fleet) {
      const sumEl = document.getElementById('fleetSummary');
      const listEl = document.getElementById('fleetList');
      if (!sumEl || !listEl || !fleet) return;
      const zh = lang === 'zh';
      const installed = (Array.isArray(fleet.browsers) ? fleet.browsers : []).filter(b => b && b.installed);
      const extCount = Number(fleet.extensionDetectedCount || 0);
      const tokCount = Number(fleet.pairedTokenCount || 0);
      const maxTok = Number(fleet.maxPairedTokens || 32);
      const tunCount = Number(fleet.tunnelProfilesCount || 0);
      sumEl.textContent = zh
        ? ('已检测本机浏览器 ' + String(installed.length) + ' 个 · 已加载扩展 ' + String(extCount) + ' 个 · 已配对扩展令牌 ' + String(tokCount) + ' / ' + String(maxTok) + ' · 独立隧道 Profile ' + String(tunCount) + ' 条')
        : ('Detected browsers: ' + String(installed.length) + ' · Extension loaded: ' + String(extCount) + ' · Paired extension tokens: ' + String(tokCount) + ' / ' + String(maxTok) + ' · Tunnel profiles: ' + String(tunCount));
      listEl.replaceChildren();
      for (const b of installed) {
        const pill = document.createElement('span');
        pill.className = b.extensionDetected ? 'doc-pill doc-pass' : 'doc-pill';
        const profs = Array.isArray(b.extensionProfiles) && b.extensionProfiles.length ? (' (' + b.extensionProfiles.length + ')') : '';
        const stLabel = b.extensionDetected
          ? (zh ? '已安装扩展' + profs : 'Extension ready' + profs)
          : (zh ? '待加载扩展' : 'Not loaded');
        pill.textContent = String(b.id || b.channel || '') + ': ' + stLabel;
        pill.title = String(b.installGuide || '');
        listEl.append(pill);
      }
      if (!installed.length) {
        const empty = document.createElement('span');
        empty.className = 'kv';
        empty.textContent = zh ? '未检测到本机浏览器通道。' : 'No local browser channels detected.';
        listEl.append(empty);
      }
    }

    function renderFederation(fed) {
      const summaryEl = document.getElementById('federationSummary');
      const noteEl = document.getElementById('federationConfigNote');
      const listEl = document.getElementById('federationList');
      const tunnelListEl = document.getElementById('federationTunnelList');
      const restartTunnelsBtn = document.getElementById('restartTunnelsBtn');
      if (!summaryEl || !listEl) return;
      const zh = lang === 'zh';
      listEl.replaceChildren();
      if (tunnelListEl) tunnelListEl.replaceChildren();
      const sshTunnels = Array.isArray(fed?.sshTunnels) ? fed.sshTunnels : [];
      if (restartTunnelsBtn) restartTunnelsBtn.hidden = sshTunnels.length === 0;
      if (tunnelListEl && sshTunnels.length > 0) {
        for (const tun of sshTunnels) {
          const pill = document.createElement('span');
          const okState = tun.state === 'running' || tun.state === 'external_listening';
          const badState = tun.state === 'backing_off' || tun.state === 'error' || tun.state === 'stopped';
          pill.className = okState ? 'doc-pill doc-pass' : (badState ? 'doc-pill doc-fail' : 'doc-pill');
          const retrySuffix = tun.nextRetryInSec ? (' · ' + (zh ? (tun.nextRetryInSec + 's后重试') : ('retry ' + tun.nextRetryInSec + 's'))) : '';
          const pidSuffix = tun.pid ? (' · pid ' + String(tun.pid)) : '';
          const errSuffix = tun.lastError ? (' · ' + String(tun.lastError)) : '';
          pill.textContent = 'SSH ' + String(tun.id || '') + ': ' + String(tun.state || '') + ' (' + String(tun.portsOpen || 0) + '/' + String(tun.portsTotal || 0) + ' ports)' + pidSuffix + retrySuffix + errSuffix;
          pill.title = String(tun.host || '');
          tunnelListEl.append(pill);
        }
      }
      if (noteEl) {
        if (fed?.configError) {
          noteEl.hidden = false;
          noteEl.textContent = (zh ? '配置错误: ' : 'Config error: ') + String(fed.configError);
        } else {
          noteEl.hidden = true;
          noteEl.textContent = '';
        }
      }
      if (!fed || !fed.configPresent || !fed.enabledCount) {
        summaryEl.textContent = t('federationDisabled');
      } else {
        summaryEl.textContent = zh
          ? ('已启用 ' + String(fed.enabledCount) + ' / ' + String(fed.upstreamCount || 0) + ' 个上游 · 共 ' + String(fed.totalTools || 0) + ' 个联邦工具')
          : ('Enabled ' + String(fed.enabledCount) + ' / ' + String(fed.upstreamCount || 0) + ' upstream(s) · ' + String(fed.totalTools || 0) + ' tool(s)');
      }
      const ups = Array.isArray(fed?.upstreams) ? fed.upstreams : [];
      const inlineEl = document.getElementById('federationStatusInline');
      if (inlineEl) {
        const upSuffix = ups.length
          ? ' (' + ups.map(u => String(u.id || '') + ': ' + String(u.state || 'disabled')).join(', ') + ')'
          : '';
        if (!fed || !fed.configPresent || !fed.enabledCount) {
          inlineEl.textContent = (zh ? '已关闭（需显式启用）' : 'Disabled (opt-in)') + upSuffix;
        } else {
          inlineEl.textContent = (zh
            ? ('已启用联邦上游: ' + String(fed.enabledCount) + ' 个 · ' + String(fed.totalTools || 0) + ' 个工具')
            : ('Federated Upstreams: ' + String(fed.enabledCount) + ' enabled · ' + String(fed.totalTools || 0) + ' tools')) + upSuffix;
        }
      }
      for (const u of ups) {
        const pill = document.createElement('span');
        const cls = u.state === 'closed' ? 'doc-pass' : ((u.state === 'open' || u.state === 'invalid') ? 'doc-fail' : '');
        pill.className = cls ? ('doc-pill ' + cls) : 'doc-pill';
        const errSuffix = u.lastError ? (' · ' + String(u.lastError)) : '';
        pill.textContent = String(u.id || '') + ': ' + String(u.state || 'disabled') + ' (' + String(u.toolCount || 0) + ')' + errSuffix;
        pill.title = String(u.endpointOrigin || '');
        listEl.append(pill);
      }
    }

    function renderFederationProbe(probe) {
      const outEl = document.getElementById('federationProbeOut');
      if (!outEl) return;
      const zh = lang === 'zh';
      outEl.hidden = false;
      outEl.replaceChildren();
      if (!probe || typeof probe !== 'object') {
        const errPill = document.createElement('span');
        errPill.className = 'doc-pill doc-fail';
        errPill.textContent = zh ? '探测失败' : 'Probe failed';
        outEl.append(errPill);
        return;
      }
      if (probe.configError) {
        const errPill = document.createElement('span');
        errPill.className = 'doc-pill doc-fail';
        errPill.textContent = (zh ? '配置错误: ' : 'Config error: ') + String(probe.configError);
        outEl.append(errPill);
        return;
      }
      const results = Array.isArray(probe.results) ? probe.results : [];
      if (!results.length) {
        const empty = document.createElement('span');
        empty.className = 'kv';
        empty.textContent = t('probeFederationEmpty');
        outEl.append(empty);
        return;
      }
      for (const r of results) {
        const pill = document.createElement('span');
        pill.className = r && r.ok ? 'doc-pill doc-pass' : 'doc-pill doc-fail';
        const id = String(r?.id || 'unknown');
        const lat = typeof r?.latencyMs === 'number' && Number.isFinite(r.latencyMs) ? (Math.round(r.latencyMs) + 'ms') : '--';
        if (r && r.ok) {
          const proto = String(r.protocolVersion || 'unknown');
          const rawN = Number.isFinite(r.rawToolCount) ? r.rawToolCount : 0;
          const expN = Number.isFinite(r.exposedToolCount) ? r.exposedToolCount : 0;
          pill.textContent = id + ': OK · ' + lat + ' · ' + proto + ' · ' + rawN + ' → ' + expN;
        } else {
          const errMsg = String(r?.error || 'probe_failed');
          pill.textContent = id + ': FAIL · ' + lat + ' · ' + errMsg;
        }
        if (r?.endpointOrigin) pill.title = String(r.endpointOrigin);
        outEl.append(pill);
      }
    }

    function syncBpButtons() {
      const confirmEl = document.getElementById('bpConfirmChk');
      const applyBtn = document.getElementById('bpApplyBtn');
      const rollbackBtn = document.getElementById('bpRollbackBtn');
      const previewBtn = document.getElementById('bpPreviewBtn');
      const paused = Boolean(currentStatus?.security?.paused);
      const readOnly = currentStatus?.security?.fullAccess === false && currentStatus?.workspaceAccess?.mode === 'read-only';
      const supported = currentBrowserPolicy?.supported === true;
      const hasSnap = Array.isArray(currentBrowserPolicy?.snapshots) && currentBrowserPolicy.snapshots.length > 0;
      const confirmed = Boolean(confirmEl && confirmEl.checked);
      if (previewBtn) previewBtn.disabled = bpBusy || !supported || readOnly;
      if (applyBtn) applyBtn.disabled = bpBusy || !supported || !bpPlanToken || !confirmed || paused || readOnly;
      // Rollback stays available while paused as a safety escape hatch.
      if (rollbackBtn) rollbackBtn.disabled = bpBusy || !supported || !hasSnap || !confirmed;
    }

    function renderBrowserPolicy(bp) {
      const pillsEl = document.getElementById('bpStatusPills');
      const fbEl = document.getElementById('bpFeedback');
      if (!pillsEl || !bp) return;
      const zh = lang === 'zh';
      pillsEl.replaceChildren();
      const addPill = (text, cls) => {
        const s = document.createElement('span');
        s.className = 'doc-pill' + (cls ? (' ' + cls) : '');
        s.textContent = text;
        pillsEl.append(s);
      };
      if (!bp.supported) {
        addPill(zh ? '仅支持 Windows' : 'Windows only', '');
        syncBpButtons();
        return;
      }
      const edge = bp.hkcuSummary?.edge || {};
      const chrome = bp.hkcuSummary?.chrome || {};
      const edgeParts = [];
      if (edge.SleepingTabsEnabled !== undefined) edgeParts.push('Sleep=' + edge.SleepingTabsEnabled + (edge.SleepingTabsTimeout !== undefined ? ('/' + edge.SleepingTabsTimeout + 's') : ''));
      if (edge.StartupBoostEnabled !== undefined) edgeParts.push('Boost=' + edge.StartupBoostEnabled);
      if (edge.BackgroundModeEnabled !== undefined) edgeParts.push('Bg=' + edge.BackgroundModeEnabled);
      addPill('Edge: ' + (edgeParts.length ? edgeParts.join(' · ') : (zh ? '未设置 HKCU' : 'HKCU unset')), edgeParts.length ? 'doc-pass' : '');

      const chParts = [];
      if (chrome.HighEfficiencyModeEnabled !== undefined) chParts.push('MemSaver=' + chrome.HighEfficiencyModeEnabled);
      if (chrome.BackgroundModeEnabled !== undefined) chParts.push('Bg=' + chrome.BackgroundModeEnabled);
      addPill('Chrome: ' + (chParts.length ? chParts.join(' · ') : (zh ? '未设置 HKCU' : 'HKCU unset')), chParts.length ? 'doc-pass' : '');

      const ff = Array.isArray(bp.firefoxProfiles) ? bp.firefoxProfiles : [];
      const ffManaged = ff.filter(p => p && p.hasManagedBlock).length;
      addPill('Firefox: ' + ffManaged + '/' + ff.length + (zh ? ' 已托管' : ' managed'), ffManaged > 0 ? 'doc-pass' : '');

      const cf = bp.conflicts || {};
      const hasConflict = Boolean(cf.smartTrimAggressive || cf.foregroundBoostRealtime || cf.dualOptimizerConflict || (Array.isArray(cf.items) && cf.items.length > 0));
      if (!cf.prolassoIniFound) {
        addPill('Process Lasso: ' + (zh ? '未检测到' : 'not found'), '');
      } else if (hasConflict) {
        const detail = Array.isArray(cf.items) && cf.items.length ? cf.items.map(i => String(i.code || i.key || 'conflict')).join(', ') : (zh ? '检测到冲突项' : 'conflict');
        addPill('Process Lasso: ' + detail, 'doc-fail');
      } else {
        addPill('Process Lasso: ' + (zh ? '正常（无冲突）' : 'OK (no conflicts)'), 'doc-pass');
      }

      const wkuPreserved = bpLastWarnings.includes('wku_pressure_guard_preserved');
      addPill('WkuPressureGuard: ' + (wkuPreserved ? (zh ? '已保留 (900s)' : 'Preserved (900s)') : (zh ? '预览时检测' : 'checked on preview')), wkuPreserved ? 'doc-pass' : '');

      const snapCount = Array.isArray(bp.snapshots) ? bp.snapshots.length : 0;
      const last = bp.lastApplied?.preset ? (' · ' + String(bp.lastApplied.preset)) : '';
      addPill((zh ? '快照: ' : 'Snapshots: ') + snapCount + last, '');

      const hklmCount = Array.isArray(bp.hklmShadows) ? bp.hklmShadows.length : 0;
      if (hklmCount > 0) addPill('HKLM (RO): ' + hklmCount, '');
      if (bp.regError) {
        setBpFeedbackState('reg_error', { detail: String(bp.regError) });
      } else if (lastBpFeedback && lastBpFeedback.key === 'reg_error') {
        setBpFeedbackState(null);
      }
      syncBpButtons();
    }

    function renderBpFeedback() {
      const fbEl = document.getElementById('bpFeedback');
      if (!fbEl) return;
      if (!lastBpFeedback) {
        fbEl.textContent = '';
        return;
      }
      const zh = lang === 'zh';
      const a = lastBpFeedback.args || {};
      switch (lastBpFeedback.key) {
        case 'loading': fbEl.textContent = t('bpLoading'); break;
        case 'preview_empty': fbEl.textContent = zh ? '当前已符合所选预设，无需写入。' : 'Already matches selected preset; no changes needed.'; break;
        case 'preview_ready': fbEl.textContent = zh ? '已生成单次预览令牌，请勾选确认框后再点击“确认并应用”。' : 'Preview ready. Check the confirmation box before clicking Confirm & Apply.'; break;
        case 'preview_error': fbEl.textContent = (zh ? '预览失败：' : 'Preview error: ') + String(a.detail || 'error'); break;
        case 'applied': fbEl.textContent = (zh ? '已应用策略：' : 'Policy applied: ') + String(a.preset || '') + (a.snapshotId ? (' · snapshot ' + String(a.snapshotId)) : ''); break;
        case 'apply_error': fbEl.textContent = (zh ? '应用失败：' : 'Apply error: ') + String(a.detail || 'error'); break;
        case 'rolled_back': fbEl.textContent = (zh ? '已回滚快照：' : 'Rolled back snapshot: ') + String(a.snapshotId || ''); break;
        case 'rollback_error': fbEl.textContent = (zh ? '回滚失败：' : 'Rollback error: ') + String(a.detail || 'error'); break;
        case 'policy_error': fbEl.textContent = (zh ? '策略读取失败：' : 'Policy unavailable: ') + String(a.detail || 'error'); break;
        case 'reg_error': fbEl.textContent = (zh ? '注册表读取提示：' : 'Registry note: ') + String(a.detail || ''); break;
        default: fbEl.textContent = ''; break;
      }
    }

    function setBpFeedbackState(key, args = {}) {
      lastBpFeedback = key ? { key, args } : null;
      renderBpFeedback();
    }

    function renderCachedBpPlan() {
      if (!lastBpPlan) {
        renderBpPlanOut('', [], '', '');
        return;
      }
      const zh = lang === 'zh';
      const changes = Array.isArray(lastBpPlan.changes) ? lastBpPlan.changes : [];
      const warnings = Array.isArray(lastBpPlan.warnings) ? lastBpPlan.warnings.map(String) : [];
      const rows = changes.map(c => ({
        title: String((c.family || c.target || 'policy') + ' · ' + (c.key || c.profileId || '')),
        detail: (c.before !== undefined ? String(JSON.stringify(c.before)) : 'unset') + ' -> ' + (c.after !== undefined ? String(JSON.stringify(c.after)) : ''),
        tag: String(c.action || 'set'),
        cls: 'b-warn',
      }));
      for (const w of warnings) rows.push({ title: zh ? '警告' : 'Warning', detail: w, tag: 'warn', cls: 'b-warn' });
      renderBpPlanOut(
        (zh ? '预览变更 (' : 'Preview Diff (') + String(lastBpPlan.preset || '') + ')',
        rows,
        changes.length + (zh ? ' 项' : ' changes'),
        changes.length > 0 ? 'b-warn' : 'b-pass',
      );
    }

    function renderBpPlanOut(title, rows, badgeText, badgeCls) {
      const outEl = document.getElementById('bpPlanOut');
      if (!outEl) return;
      outEl.replaceChildren();
      if (!rows || rows.length === 0) {
        outEl.hidden = true;
        return;
      }
      outEl.hidden = false;
      const head = document.createElement('div');
      head.className = 'step-item';
      const headLeft = document.createElement('div');
      const ht = document.createElement('div');
      ht.className = 'step-title';
      ht.textContent = title;
      headLeft.append(ht);
      const hb = document.createElement('span');
      hb.className = 'badge ' + (badgeCls || 'b-warn');
      hb.textContent = badgeText;
      head.append(headLeft, hb);
      outEl.append(head);
      for (const r of rows.slice(0, 40)) {
        const item = document.createElement('div');
        item.className = 'step-item';
        const left = document.createElement('div');
        const tt = document.createElement('div');
        tt.className = 'step-title';
        tt.textContent = r.title;
        const dd = document.createElement('div');
        dd.className = 'step-detail';
        dd.textContent = r.detail;
        left.append(tt, dd);
        const bg = document.createElement('span');
        bg.className = 'badge ' + (r.cls || 'b-pass');
        bg.textContent = r.tag;
        item.append(left, bg);
        outEl.append(item);
      }
    }

    async function refreshBrowserPolicy() {
      try {
        const bp = await api('GET', '/api/browser-policy');
        currentBrowserPolicy = bp;
        renderBrowserPolicy(bp);
      } catch (err) {
        setBpFeedbackState('policy_error', { detail: String(err?.message || 'error') });
        syncBpButtons();
      }
    }

    async function refreshBrowserFleet() {
      try {
        const fleet = await api('GET', '/api/browser-fleet');
        currentFleet = fleet;
        renderBrowserFleet(fleet);
      } catch (err) {
        const sumEl = document.getElementById('fleetSummary');
        if (sumEl) sumEl.textContent = (lang === 'zh' ? '暂无法读取浏览器矩阵：' : 'Fleet unavailable: ') + String(err?.message || 'error');
      }
    }

    async function api(method, path, payload) {
      const opts = { method, headers: { 'X-Bridge-Local-Token': LOCAL_TOKEN } };
      if (path === '/api/installation-review') opts.signal = AbortSignal.timeout(8000);
      if (path === '/api/client-read') opts.signal = AbortSignal.timeout(15000);
      if (payload !== undefined) {
        opts.headers['Content-Type'] = 'application/json';
        opts.body = JSON.stringify(payload);
      }
      const res = await fetch(path, opts);
      const data = await res.json().catch(() => ({}));
      if (res.status === 423 && path === '/api/one-click') {
        const zh = lang === 'zh';
        const held = message => Object.assign(new Error(message), { held: true });
        if (data?.error === 'bridge_paused') {
          throw held(zh ? '本机连接器已暂停。需要重新连接时，请先恢复访问。'
            : 'Bridge paused. Resume access when you intend to reconnect.');
        }
        if (data?.error === 'profile_held') {
          if (data.profileHold === 'profile_changed') {
            throw held(zh ? '隧道配置已变化。请核对目标账户与官方隧道配置，确认无误后再重新连接。'
              : 'Tunnel configuration changed. Check the target account and official tunnel profile before reconnecting.');
          }
          throw held(profileHoldLabel({ tunnelMode: 'openai', tunnelHealth: {
            paused: true, profileHold: data.profileHold } }, zh));
        }
        throw held(zh ? '连接受限，请检查当前状态。' : 'Connection held. Check current status.');
      }
      if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      return data;
    }

    function setFeedback(msg) { document.getElementById('feedback').textContent = msg; }

    async function copyText(text, label) {
      try {
        await navigator.clipboard.writeText(text);
        setFeedback((lang === 'zh' ? '已复制到剪贴板：' : 'Copied to clipboard: ') + label);
      } catch {
        setFeedback(lang === 'zh' ? '无法访问剪贴板，请手动复制。' : 'Clipboard unavailable; copy manually.');
      }
    }

    function renderOneClick(oc) {
      if (!oc) return;
      const list = document.getElementById('pipelineList');
      list.hidden = false;
      list.replaceChildren();
      for (const step of (oc.steps || [])) {
        const li = document.createElement('li');
        li.className = 'step-item';
        const left = document.createElement('div');
        const titleEl = document.createElement('div');
        titleEl.className = 'step-title';
        titleEl.textContent = lang === 'zh' ? (step.titleZh || step.title) : step.title;
        const detailEl = document.createElement('div');
        detailEl.className = 'step-detail';
        detailEl.textContent = String(step.detail || '');
        left.append(titleEl, detailEl);
        const badge = document.createElement('span');
        const allowedStatus = ['pass', 'fixed', 'warn', 'action_needed', 'fail'].includes(step.status) ? step.status : 'pass';
        badge.className = 'badge b-' + allowedStatus;
        badge.textContent = String(step.status || '');
        li.append(left, badge);
        list.append(li);
      }

      if (oc.doctor && Array.isArray(oc.doctor.checks) && oc.doctor.checks.length) {
        const docEl = document.getElementById('doctorChecks');
        docEl.replaceChildren();
        for (const c of oc.doctor.checks) {
          const span = document.createElement('span');
          const cls = (c.status === 'PASS' || c.status === 'OK') ? 'doc-pass' : (c.status === 'FAIL' ? 'doc-fail' : '');
          span.className = cls ? ('doc-pill ' + cls) : 'doc-pill';
          span.textContent = String(c.id || 'unknown') + ': ' + String(c.status || 'UNKNOWN');
          docEl.append(span);
        }
      }
      if (oc.needsInput) {
        document.getElementById('credBox').hidden = false;
      }
    }

    function discoveryPill(health, zh) {
      const obs = health?.mcpObservation;
      if (!health?.ready || health.paused || ['failed','error','degraded','limited'].includes(health.mcpState)) {
        return [false, zh ? '隧道或工具未就绪' : 'Tunnel or tools unavailable'];
      }
      if (!obs || ['unknown','not_observed'].includes(health.mcpState)) {
        return [false, zh ? '隧道就绪 · 等待客户端' : 'Tunnel ready · Awaiting client'];
      }
      const count = obs.retainedToolCount;
      if (obs.toolsListComplete && Number.isSafeInteger(count) && count > 0) {
        return [true, zh ? '已发现 ' + count + ' 个工具' : 'Tools discovered: ' + count];
      }
      if (obs.initializeOk || obs.serverDiscoverOk) {
        return [false, zh ? '等待工具列表' : 'Awaiting tool list'];
      }
      return [false, zh ? '等待客户端初始化' : 'Awaiting initialization'];
    }

    function tunnelConflict(status) {
      const profile = status.officialProfile;
      const health = status.tunnelHealth;
      if (health?.ambiguous || (health?.profile && health.profile !== profile?.alias)) return true;
      const profiles = status.fleet?.profiles;
      if (!Array.isArray(profiles)) return false;
      const primary = profiles.filter(p => p && (p.isPrimary || p.alias === profile?.alias));
      return primary.length !== 1 || primary[0].alias !== profile?.alias ||
        primary[0].tunnelId !== profile?.tunnelId;
    }

    function pluginCheckLabel(status, zh) {
      const profile = status.officialProfile;
      const health = status.tunnelHealth;
      if (status.tunnelMode !== 'openai' || status.security?.paused !== false ||
          !profile?.valid || !health?.ready || health.paused ||
          tunnelConflict(status) ||
          !['not_observed', 'unknown'].includes(health.mcpState)) return '';
      const id = profile.tunnelId;
      if (typeof id !== 'string' || !/^tunnel_(?:[a-z0-9]{4}_)?[a-z0-9]{32}$/.test(id)) return '';
      return (zh ? '核对 ChatGPT 插件 · 隧道尾号 ' : 'Check ChatGPT plugins · Tunnel ending ') + id.slice(-8);
    }

    function profileHoldLabel(status, zh) {
      if (status.tunnelMode !== 'openai' || status.security?.paused || !status.tunnelHealth?.paused) return '';
      switch (status.tunnelHealth.profileHold) {
        case 'profile_changed': return zh ? '隧道配置已变化，请核对后再连接' : 'Tunnel configuration changed. Review before reconnecting.';
        case 'registry_invalid': return zh ? '隧道登记异常，请检查本机记录' : 'Check local tunnel registration';
        case 'profile_unreadable': return zh ? '无法读取隧道配置' : 'Cannot read tunnel configuration';
        case 'pause_recorded': return zh ? '隧道已手动暂停' : 'Tunnel manually paused';
        default: return zh ? '隧道已暂停' : 'Tunnel paused';
      }
    }

    function renderSetupNotice(status, zh, el) {
      // Only replace our own notice, never a newer action result.
      if (el.textContent && el.textContent !== el.dataset.setupNotice) return;
      const oc = status.oneClick;
      const summary = zh ? oc?.summaryZh || oc?.summary : oc?.summary || oc?.summaryZh;
      const hold = status.security?.paused ? (zh ? '本机连接器已暂停' : 'Bridge paused')
        : profileHoldLabel(status, zh);
      const notice = hold || (summary ? (zh ? '上次自检：' : 'Last check: ') + summary : '');
      if (el.textContent === notice) return;
      el.dataset.setupNotice = notice;
      el.textContent = notice;
    }

    function renderStatus(status) {
      renderClientRead(status);
      const pluginCheck = document.getElementById('checkChatPlugin');
      pluginCheck.textContent = pluginCheckLabel(status, lang === 'zh');
      pluginCheck.hidden = !pluginCheck.textContent;
      const pill = document.getElementById('statusPill');
      const pillText = document.getElementById('statusPillText');
      const pauseBtn = document.getElementById('togglePauseBtn');
      const prof = status.officialProfile || {};
      const l3 = status.layers?.L3_transport || {};
      const pe = status.publicEndpoint || {};
      const peRunning = Boolean(pe.enabled && (pe.state === 'running' || (pe.backup?.enabled && pe.backup?.state === 'running')));
      const anyReady = Boolean(l3.anyChannelReady || status.tunnelHealth?.ready || peRunning || status.tunnelMode === 'local');
      const activeCount = status.layers?.L5_tools?.activeToolCount ?? status.capabilities?.activeTools ?? '--';

      if (status.security.paused) {
        pill.className = 'pill paused';
        pillText.textContent = t('pausedPill');
        pauseBtn.textContent = t('resumeBtn');
      } else if (status.tunnelMode === 'openai' && status.tunnelHealth?.paused) {
        pill.className = 'pill warn';
        pillText.textContent = profileHoldLabel(status, lang === 'zh');
        pauseBtn.textContent = t('pauseBtn');
      } else if (status.tunnelMode === 'openai' && !prof.valid && !peRunning) {
        pill.className = 'pill warn';
        pillText.textContent = t('needInputPill');
        pauseBtn.textContent = t('pauseBtn');
        document.getElementById('credBox').hidden = false;
      } else if (!anyReady) {
        pill.className = 'pill warn';
        pillText.textContent = t('degradedPill');
        pauseBtn.textContent = t('pauseBtn');
      } else if (status.tunnelMode === 'openai' && tunnelConflict(status)) {
        pill.className = 'pill warn';
        pillText.textContent = lang === 'zh' ? '请核对隧道配置' : 'Check tunnel configuration';
        pauseBtn.textContent = t('pauseBtn');
      } else if (status.tunnelMode === 'openai') {
        const [discovered, label] = discoveryPill(status.tunnelHealth, lang === 'zh');
        pill.className = discovered ? 'pill ok' : 'pill warn';
        pillText.textContent = label;
        pauseBtn.textContent = t('pauseBtn');
      } else {
        pill.className = 'pill ok';
        pillText.textContent = lang === 'zh'
          ? ('本机在线 · ' + activeCount + ' 工具')
          : ('Local Bridge · ' + activeCount + ' Tools');
        pauseBtn.textContent = t('pauseBtn');
      }

      document.getElementById('tunnelMode').textContent = status.tunnelMode === 'openai'
        ? (lang === 'zh' ? 'OpenAI 官方托管' : 'OpenAI Official')
        : status.tunnelMode;
      const fullProfile = prof.tunnelId ? (prof.alias + ' (' + prof.tunnelId + ')') : (prof.alias || 'default');
      const profileChip = document.getElementById('profileChip');
      profileChip.textContent = prof.alias || 'default';
      profileChip.title = fullProfile;
      document.getElementById('toolsChip').textContent = String(activeCount);
      const persistEl = document.getElementById('persistChip');
      if (persistEl) {
        if (status.startupRegistrationVerified === true) {
          persistEl.textContent = lang === 'zh' ? '计划任务 · 已验证' : 'Task · Verified';
        } else if (status.startupRegistrationVerified === false) {
          persistEl.textContent = lang === 'zh' ? '降级自启（待验证）' : 'Task · Fallback';
        } else {
          persistEl.textContent = lang === 'zh' ? '未确认' : 'Unconfirmed';
        }
      }
      const cuBtn = document.getElementById('toggleCuBtn');
      if (cuBtn) {
        cuBtn.hidden = status.security?.fullAccess !== true;
        const cuOn = status.security?.computerUseEnabled !== false;
        cuBtn.textContent = cuOn ? t('cuEnableBtn') : t('cuDisableBtn');
        cuBtn.setAttribute('aria-pressed', cuOn ? 'true' : 'false');
      }
      document.getElementById('mcpUrl').textContent = status.mcpUrl;
      document.getElementById('tunnelDetail').textContent = status.tunnelDetail || '';
      document.getElementById('pinValue').textContent = pinVisible ? status.operatorPin : '••••-••••-••••';
      document.getElementById('accessScope').textContent = status.security.fullAccess
        ? (lang === 'zh' ? '当前用户完整访问' : 'Full current-user access')
        : status.workspaceAccess?.mode === 'read-only'
          ? (lang === 'zh' ? '工作区文件只读' : 'Read-only workspace')
        : status.workspaceAccess?.mode === 'read-write'
          ? (lang === 'zh' ? '工作区文件可读写' : 'Read/write workspace')
          : (lang === 'zh' ? '未确认' : 'Unconfirmed');
      const guard = status.security.protectSensitivePaths;
      document.getElementById('sensitiveGuard').textContent = typeof guard !== 'boolean'
        ? (lang === 'zh' ? '未确认' : 'Unconfirmed')
        : (lang === 'zh' ? (guard ? '已启用' : '已关闭') : (guard ? 'Enabled' : 'Disabled'));
      document.getElementById('callStats').textContent = [status.security.totalCalls, status.security.blockedCalls]
        .map(n => Number.isSafeInteger(n) && n >= 0 ? n : '--').join(' / ');

      const clientsEl = document.getElementById('clientsList');
      clientsEl.replaceChildren();
      if (!Array.isArray(status.clients)) {
        clientsEl.textContent = lang === 'zh' ? '未确认' : 'Unconfirmed';
      } else if (!status.clients.length) {
        clientsEl.textContent = lang === 'zh' ? '暂无已授权的外部 OAuth 客户端。' : 'No external OAuth clients authorized yet.';
      } else {
        for (const c of status.clients) {
          const row = document.createElement('div');
          const strong = document.createElement('strong');
          strong.textContent = String(c.clientName || 'Client');
          row.append(strong, document.createTextNode(' (' + String(c.activeTokens || 0) + ' active token(s))'));
          clientsEl.append(row);
        }
      }
      if (status.oneClick) renderOneClick(status.oneClick);
      else {
        const list = document.getElementById('pipelineList');
        list.replaceChildren();
        list.hidden = true;
      }
      syncBpButtons();
      renderSetupNotice(status, lang === 'zh', document.getElementById('feedback'));
      const peTitleEl = document.getElementById('publicTitleHeading');
      if (peTitleEl) peTitleEl.textContent = t('publicTitle');
      const peStatusEl = document.getElementById('publicEndpointStatus');
      const peUrlEl = document.getElementById('publicMcpUrl');
      const peSelect = document.getElementById('publicProviderSelect');
      const uiTsBadge = document.getElementById('uiTailscaleBadge');
      const uiTsEnable = document.getElementById('uiTailscaleEnableLink');
      const bkStatusEl = document.getElementById('publicBackupStatus');
      const bkUrlEl = document.getElementById('publicBackupUrl');
      const bkSelect = document.getElementById('backupProviderSelect');
      const bk = pe.backup || {};
      if (peStatusEl) peStatusEl.textContent = (pe.enabled ? (pe.state || 'starting') : (pe.state === 'error' ? 'error' : 'stopped')) + (pe.error ? (' · ' + pe.error) : '');
      if (peUrlEl) peUrlEl.textContent = pe.mcpUrl || (lang === 'zh' ? '未启用（需为 Gemini / Claude 或免 Key 多账号开启）' : 'Disabled (enable for Gemini / Claude or multi-account OAuth)');
      if (peSelect && pe.provider && pe.enabled && !userSelectedProvider && peSelect !== document.activeElement) peSelect.value = pe.provider;
      if (uiTsBadge) {
        const tsAvail = Boolean(status.detectedTransports?.tailscale);
        uiTsBadge.className = 'doc-pill ' + (tsAvail ? 'doc-pass' : '');
        uiTsBadge.textContent = tsAvail
          ? (lang === 'zh' ? 'Tailscale: 已检测到' : 'Tailscale: Detected')
          : (lang === 'zh' ? 'Tailscale: 未安装' : 'Tailscale: Not installed');
      }
      if (uiTsEnable) {
        const tsUrl = typeof pe.enableUrl === 'string' && pe.enableUrl.startsWith('https://login.tailscale.com/') ? pe.enableUrl : '';
        uiTsEnable.hidden = !tsUrl;
        if (tsUrl) uiTsEnable.href = tsUrl;
      }
      if (bkStatusEl) bkStatusEl.textContent = (bk.enabled ? (bk.state || 'standby') : 'stopped') + (bk.activeFailover ? ' [FAILOVER ACTIVE]' : '') + (bk.error ? (' · ' + bk.error) : '');
      if (bkUrlEl) bkUrlEl.textContent = bk.mcpUrl || (bk.enabled && bk.provider ? (bk.provider + ' (' + (bk.state || 'standby') + ')') : '-');
      if (bkSelect && !userSelectedBackup && bkSelect !== document.activeElement) bkSelect.value = bk.enabled ? (bk.provider || '') : '';
      renderFederation(status.federation);
    }

    function renderLogsSection(logsData) {
      if (!logsData || !logsData.ok) return;
      const rt = logsData.runtime || {};
      const sum = logsData.summary || {};
      document.getElementById('rtNode').textContent = String(rt.nodeVersion || '--');
      document.getElementById('rtPid').textContent = rt.pid ? String(rt.pid) : '--';
      document.getElementById('rtUptime').textContent = typeof rt.uptimeSec === 'number' ? (rt.uptimeSec + 's') : '--';
      document.getElementById('rtAlerts').textContent = String(sum.warnCount || 0) + ' / ' + String(sum.errorCount || 0);

      const lf = rt.logFiles || {};
      const metaParts = [];
      for (const label of ['events', 'install', 'daemon', 'tray', 'audit']) {
        if (lf[label] && lf[label].exists) metaParts.push(label + ':' + lf[label].bytes + 'B');
      }
      document.getElementById('logFileMetaNote').textContent = metaParts.join(' · ');

      document.getElementById('logFilterAll').classList.toggle('active', logLevelFilter === 'all');
      document.getElementById('logFilterWarn').classList.toggle('active', logLevelFilter === 'warn');

      const eventsEl = document.getElementById('eventsList');
      eventsEl.replaceChildren();
      const rawEvents = Array.isArray(logsData.events) ? logsData.events : [];
      const shownEvents = (logLevelFilter === 'warn'
        ? rawEvents.filter(ev => ev.level === 'warn' || ev.level === 'error')
        : rawEvents).slice(-100).reverse();
      if (!shownEvents.length) {
        const li = document.createElement('li');
        li.className = 'event-item';
        li.textContent = t('eventsEmpty');
        eventsEl.append(li);
      } else {
        for (const ev of shownEvents) {
          const li = document.createElement('li');
          li.className = 'event-item' + (ev.level === 'error' ? ' error' : (ev.level === 'warn' ? ' warn' : ''));
          const head = document.createElement('div');
          head.className = 'event-head';
          const left = document.createElement('span');
          left.textContent = '[' + String(ev.category || 'heal') + '] ' + String(ev.code || 'event');
          const right = document.createElement('span');
          right.textContent = String(ev.at || '').slice(11, 19);
          head.append(left, right);
          const msg = document.createElement('div');
          msg.className = 'event-msg';
          msg.textContent = String(ev.message || '') + (ev.detail ? (' — ' + String(ev.detail)) : '');
          li.append(head, msg);
          eventsEl.append(li);
        }
      }

      const installLines = Array.isArray(logsData.installLog) ? logsData.installLog : [];
      const daemonLines = Array.isArray(logsData.daemonLog) ? logsData.daemonLog : [];
      const mergedSys = [];
      for (const l of installLines.slice(-30)) mergedSys.push('[install] ' + l);
      for (const l of daemonLines.slice(-30)) mergedSys.push('[daemon] ' + l);
      document.getElementById('sysLogPre').textContent = mergedSys.length ? mergedSys.join('\\n') : t('sysLogEmpty');

      if (logsData.doctor && Array.isArray(logsData.doctor.checks) && logsData.doctor.checks.length) {
        const docEl = document.getElementById('doctorChecks');
        docEl.replaceChildren();
        for (const c of logsData.doctor.checks) {
          const span = document.createElement('span');
          const cls = (c.status === 'PASS' || c.status === 'OK') ? 'doc-pass' : (c.status === 'FAIL' ? 'doc-fail' : '');
          span.className = cls ? ('doc-pill ' + cls) : 'doc-pill';
          span.textContent = String(c.id || 'unknown') + ': ' + String(c.status || 'UNKNOWN');
          docEl.append(span);
        }
      }

      const auditCallsEl = document.getElementById('auditCallsStat');
      const auditOutcomesEl = document.getElementById('auditOutcomesStat');
      const auditLatencyEl = document.getElementById('auditLatencyStat');
      const auditTopToolsEl = document.getElementById('auditTopToolsStat');
      if (auditCallsEl) auditCallsEl.textContent = String(Number.isFinite(sum.auditTotal) ? sum.auditTotal : 0);
      if (auditOutcomesEl) {
        const okN = Number.isFinite(sum.auditOkCount) ? sum.auditOkCount : 0;
        const errN = Number.isFinite(sum.auditErrorCount) ? sum.auditErrorCount : 0;
        const blkN = Number.isFinite(sum.auditBlockedCount) ? sum.auditBlockedCount : 0;
        auditOutcomesEl.textContent = okN + ' / ' + errN + ' / ' + blkN;
      }
      if (auditLatencyEl) {
        const p50Txt = typeof sum.auditP50Ms === 'number' && Number.isFinite(sum.auditP50Ms) ? (sum.auditP50Ms + 'ms') : '--';
        const p95Txt = typeof sum.auditP95Ms === 'number' && Number.isFinite(sum.auditP95Ms) ? (sum.auditP95Ms + 'ms') : '--';
        auditLatencyEl.textContent = p50Txt + ' / ' + p95Txt;
      }
      if (auditTopToolsEl) {
        const topList = Array.isArray(sum.topTools) ? sum.topTools : [];
        const validTop = topList.filter(item => item && typeof item.tool === 'string' && item.tool);
        auditTopToolsEl.textContent = validTop
          .slice(0, 3)
          .map(item => item.tool + ' (' + String(Number.isFinite(item.count) ? item.count : 0) + ')')
          .join(', ') || '--';
        auditTopToolsEl.title = validTop
          .map(item => item.tool + ': ' + String(Number.isFinite(item.count) ? item.count : 0) + ' calls, ' + String(Number.isFinite(item.errors) ? item.errors : 0) + ' err' + (typeof item.avgMs === 'number' && Number.isFinite(item.avgMs) ? (', avg ' + item.avgMs + 'ms') : ''))
          .join(' | ');
      }

      const tbody = document.getElementById('auditBody');
      tbody.replaceChildren();
      const rawAudit = Array.isArray(logsData.audit) ? logsData.audit : [];
      const shownAudit = logLevelFilter === 'warn'
        ? rawAudit.filter(a => a.outcome === 'error' || a.outcome === 'blocked' || a.allowed === false)
        : rawAudit;
      if (!shownAudit.length) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = 5;
        td.textContent = 'No tool calls recorded yet.';
        tr.append(td);
        tbody.append(tr);
      } else {
        for (const e of shownAudit) {
          const tr = document.createElement('tr');
          const tdTime = document.createElement('td');
          tdTime.textContent = String(e.at || '').slice(11, 19);
          const tdPrincipal = document.createElement('td');
          tdPrincipal.textContent = String(e.principal || '');
          const tdTool = document.createElement('td');
          const codeEl = document.createElement('code');
          codeEl.textContent = String(e.tool || '');
          tdTool.append(codeEl);
          const tdOutcome = document.createElement('td');
          tdOutcome.className = e.outcome === 'ok' ? 'tag-ok' : (e.outcome === 'blocked' ? 'tag-blocked' : 'tag-error');
          tdOutcome.textContent = String(e.outcome || '');
          const tdSummary = document.createElement('td');
          tdSummary.textContent = String(e.summary || e.reason || '');
          tr.append(tdTime, tdPrincipal, tdTool, tdOutcome, tdSummary);
          tbody.append(tr);
        }
      }
    }

    function buildDiagSummaryText(logsData) {
      const d = logsData || currentLogs || {};
      const s = currentStatus || {};
      const lines = [
        'Agent Continue Bridge Diagnostics v' + String(d.version || s.version || ${safeInlineJson(String(options.version ?? BRIDGE_VERSION))}),
        'Generated: ' + String(d.generatedAt || new Date().toISOString()),
        'Mode: ' + String(d.tunnelMode || s.tunnelMode || '--') + ' | Ready: ' + String(Boolean(d.tunnelHealth?.ready ?? s.tunnelHealth?.ready)),
        'Runtime: Node ' + String(d.runtime?.nodeVersion || '--') + ' · PID ' + String(d.runtime?.pid || '--') + ' · Uptime ' + String(d.runtime?.uptimeSec ?? '--') + 's',
        'Summary: events=' + String(d.summary?.eventTotal ?? 0) + ', warn=' + String(d.summary?.warnCount ?? 0) + ', error=' + String(d.summary?.errorCount ?? 0) + ', audit=' + String(d.summary?.auditTotal ?? 0),
        '',
        'Recent Warn/Error or Latest Events:',
      ];
      const evs = (Array.isArray(d.events) ? d.events : []).slice(-12);
      for (const ev of evs) {
        lines.push('- [' + String(ev.level || 'info') + '][' + String(ev.category || '') + '] ' + String(ev.code || '') + ': ' + String(ev.message || ''));
      }
      const sysLines = [
        ...(Array.isArray(d.installLog) ? d.installLog.slice(-6).map(x => '[install] ' + x) : []),
        ...(Array.isArray(d.daemonLog) ? d.daemonLog.slice(-6).map(x => '[daemon] ' + x) : []),
      ];
      if (sysLines.length) {
        lines.push('', 'Install & Daemon Log Tail:');
        for (const l of sysLines) lines.push(l);
      }
      return lines.join('\\n');
    }

    let refreshRevision = 0;
    async function refresh() {
      const revision = ++refreshRevision;
      try {
        const [status, logsData] = await Promise.all([api('GET', '/api/status'), api('GET', '/api/logs?limit=150')]);
        if (revision !== refreshRevision) return;
        currentStatus = status;
        currentLogs = logsData;
        renderStatus(status);
        renderLogsSection(logsData);
      } catch (err) {
        if (revision !== refreshRevision) return;
        currentStatus = null;
        renderClientRead(null);
        setFeedback('Refresh error: ' + err.message);
      }
    }

    document.getElementById('logFilterAll').addEventListener('click', () => {
      logLevelFilter = 'all';
      if (currentLogs) renderLogsSection(currentLogs);
    });
    document.getElementById('logFilterWarn').addEventListener('click', () => {
      logLevelFilter = 'warn';
      if (currentLogs) renderLogsSection(currentLogs);
    });
    document.getElementById('refreshLogsBtn').addEventListener('click', () => {
      void refresh();
    });
    const probeFederationBtn = document.getElementById('probeFederationBtn');
    if (probeFederationBtn) {
      probeFederationBtn.addEventListener('click', async () => {
        const outEl = document.getElementById('federationProbeOut');
        probeFederationBtn.disabled = true;
        probeFederationBtn.textContent = t('probeFederationBusy');
        if (outEl) {
          outEl.hidden = false;
          outEl.replaceChildren();
          const busy = document.createElement('span');
          busy.className = 'kv';
          busy.textContent = t('probeFederationBusy');
          outEl.append(busy);
        }
        try {
          const probe = await api('POST', '/api/federation/probe', {});
          renderFederationProbe(probe);
          if (probe && probe.status) {
            if (currentStatus) currentStatus.federation = probe.status;
            renderFederation(probe.status);
          }
        } catch (err) {
          if (outEl) {
            outEl.hidden = false;
            outEl.replaceChildren();
            const failPill = document.createElement('span');
            failPill.className = 'doc-pill doc-fail';
            failPill.textContent = String(err?.message || 'probe_failed');
            outEl.append(failPill);
          }
        } finally {
          probeFederationBtn.disabled = false;
          probeFederationBtn.textContent = t('probeFederationBtn');
        }
      });
    }
    const restartTunnelsBtn = document.getElementById('restartTunnelsBtn');
    if (restartTunnelsBtn) {
      restartTunnelsBtn.addEventListener('click', async () => {
        const outEl = document.getElementById('federationProbeOut');
        restartTunnelsBtn.disabled = true;
        restartTunnelsBtn.textContent = t('restartTunnelsBusy');
        try {
          const res = await api('POST', '/api/federation/tunnels/restart', {});
          if (res && res.probe) renderFederationProbe(res.probe);
          if (res && res.status) {
            if (currentStatus) currentStatus.federation = res.status;
            renderFederation(res.status);
          }
        } catch (err) {
          if (outEl) {
            outEl.hidden = false;
            outEl.replaceChildren();
            const failPill = document.createElement('span');
            failPill.className = 'doc-pill doc-fail';
            failPill.textContent = String(err?.message || 'tunnel_restart_failed');
            outEl.append(failPill);
          }
        } finally {
          restartTunnelsBtn.disabled = false;
          restartTunnelsBtn.textContent = t('restartTunnelsBtn');
        }
      });
    }
    const bpRefreshBtn = document.getElementById('bpRefreshBtn');
    const bpConfirmChk = document.getElementById('bpConfirmChk');
    const bpPreviewBtn = document.getElementById('bpPreviewBtn');
    const bpApplyBtn = document.getElementById('bpApplyBtn');
    const bpRollbackBtn = document.getElementById('bpRollbackBtn');
    const bpFeedback = document.getElementById('bpFeedback');
    if (bpRefreshBtn) bpRefreshBtn.addEventListener('click', () => { void refreshBrowserPolicy(); });
    if (bpConfirmChk) bpConfirmChk.addEventListener('change', () => { syncBpButtons(); });
    for (const id of ['bpPresetSelect', 'bpLimitMbInput', 'bpExcludeAiChk', 'bpDisableHwAccelChk']) {
      const el = document.getElementById(id);
      if (el) el.addEventListener('change', () => {
        bpPlanToken = '';
        if (bpConfirmChk) bpConfirmChk.checked = false;
        syncBpButtons();
      });
    }
    if (bpPreviewBtn) {
      bpPreviewBtn.addEventListener('click', async () => {
        bpBusy = true;
        bpPlanToken = '';
        if (bpConfirmChk) bpConfirmChk.checked = false;
        syncBpButtons();
        setBpFeedbackState('loading');
        try {
          const body = {
            preset: document.getElementById('bpPresetSelect')?.value || 'balanced',
            excludeAiSites: Boolean(document.getElementById('bpExcludeAiChk')?.checked),
            disableHardwareAcceleration: Boolean(document.getElementById('bpDisableHwAccelChk')?.checked),
          };
          const limitRaw = (document.getElementById('bpLimitMbInput')?.value || '').trim();
          if (limitRaw) body.limitMb = Number(limitRaw);
          const plan = await api('POST', '/api/browser-policy/plan', body);
          const changes = Array.isArray(plan.changes) ? plan.changes : [];
          bpLastWarnings = Array.isArray(plan.warnings) ? plan.warnings.map(String) : [];
          bpPlanToken = typeof plan.planToken === 'string' ? plan.planToken : '';
          lastBpPlan = { preset: plan.preset || '', changes, warnings: bpLastWarnings };
          renderCachedBpPlan();
          setBpFeedbackState(changes.length === 0 ? 'preview_empty' : 'preview_ready');
          if (currentBrowserPolicy) renderBrowserPolicy(currentBrowserPolicy);
        } catch (err) {
          lastBpPlan = null;
          renderCachedBpPlan();
          setBpFeedbackState('preview_error', { detail: String(err?.message || 'error') });
        } finally {
          bpBusy = false;
          syncBpButtons();
        }
      });
    }
    if (bpApplyBtn) {
      bpApplyBtn.addEventListener('click', async () => {
        if (!bpPlanToken || !bpConfirmChk?.checked) return;
        bpBusy = true;
        const tok = bpPlanToken;
        bpPlanToken = '';
        bpConfirmChk.checked = false;
        syncBpButtons();
        setBpFeedbackState('loading');
        try {
          const res = await api('POST', '/api/browser-policy/apply', { confirm: true, planToken: tok });
          lastBpPlan = null;
          renderCachedBpPlan();
          setBpFeedbackState('applied', { preset: res.preset || '', snapshotId: res.snapshotId || '' });
          await refreshBrowserPolicy();
        } catch (err) {
          setBpFeedbackState('apply_error', { detail: String(err?.message || 'error') });
        } finally {
          bpBusy = false;
          syncBpButtons();
        }
      });
    }
    if (bpRollbackBtn) {
      bpRollbackBtn.addEventListener('click', async () => {
        if (!bpConfirmChk?.checked) return;
        bpBusy = true;
        bpConfirmChk.checked = false;
        bpPlanToken = '';
        syncBpButtons();
        setBpFeedbackState('loading');
        try {
          const res = await api('POST', '/api/browser-policy/rollback', { confirm: true });
          lastBpPlan = null;
          renderCachedBpPlan();
          setBpFeedbackState('rolled_back', { snapshotId: res.snapshotId || '' });
          await refreshBrowserPolicy();
        } catch (err) {
          setBpFeedbackState('rollback_error', { detail: String(err?.message || 'error') });
        } finally {
          bpBusy = false;
          syncBpButtons();
        }
      });
    }
    document.getElementById('copyDiagMdBtn').addEventListener('click', () => {
      void copyText(buildDiagSummaryText(currentLogs), 'Diagnostics');
    });
    document.getElementById('exportDiagJsonBtn').addEventListener('click', async () => {
      try {
        const logsData = await api('GET', '/api/logs?limit=250');
        const blob = new Blob([JSON.stringify(logsData, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'agent-continue-bridge-diagnostics.json';
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        setFeedback(lang === 'zh' ? '已导出脱敏诊断 JSON。' : 'Exported sanitized diagnostics JSON.');
      } catch (err) {
        setFeedback('Export error: ' + err.message);
      }
    });

    async function runBridgeCheck(saveDraft) {
      const btn = document.getElementById('oneClickBtn');
      const save = document.getElementById('saveCredBtn');
      if (btn.disabled || save.disabled) return;
      save.disabled = true;
      btn.disabled = true;
      btn.textContent = t('oneClickBusy');
      setFeedback(t('oneClickBusy'));
      try {
        const payload = {};
        if (saveDraft) {
          const key = document.getElementById('apiKeyInput');
          payload.tunnelId = document.getElementById('tunnelIdInput').value.trim();
          payload.apiKey = key.value.trim();
          const aliasEl = document.getElementById('profileAliasInput');
          const alias = aliasEl && typeof aliasEl.value === 'string' ? aliasEl.value.trim() : '';
          if (alias) {
            if (!/^[a-z0-9][a-z0-9_-]{0,48}$/i.test(alias)) {
              setFeedback(t('invalidProfileAliasErr'));
              key.value = '';
              return;
            }
            payload.profile = alias;
          }
          key.value = '';
        }
        const result = await api('POST', '/api/one-click', payload);
        renderOneClick(result);
        const zh = lang === 'zh';
        const summary = zh ? result.summaryZh || result.summary : result.summary || result.summaryZh;
        setFeedback(summary || (result.ok
          ? (zh ? 'Bridge 自检通过。仍需在目标客户端验证实际调用。' : 'Bridge check passed. Verify a real call in the target client.')
          : (zh ? 'Bridge 自检未通过，请查看检查结果。' : 'Bridge check failed. Review the check results.')));
        if (saveDraft && result.ok) {
          const input = document.getElementById('tunnelIdInput');
          if (input.value.trim() === payload.tunnelId && !document.getElementById('apiKeyInput').value) {
            input.value = '';
            const aliasEl = document.getElementById('profileAliasInput');
            if (aliasEl && typeof aliasEl.value === 'string' && aliasEl.value.trim() === (payload.profile || '')) {
              aliasEl.value = '';
            }
            document.getElementById('credBox').hidden = true;
          }
        }
        await refresh();
      } catch (err) {
        setFeedback(err.held ? err.message : (lang === 'zh' ? '一键自愈出错：' : 'One-click error: ') + err.message);
      } finally {
        save.disabled = false;
        btn.disabled = false;
        btn.textContent = t('oneClickBtn');
      }
    }
    document.getElementById('oneClickBtn').addEventListener('click', () => runBridgeCheck(false));
    document.getElementById('saveCredBtn').addEventListener('click', () => runBridgeCheck(true));
    document.getElementById('toggleCredBtn').addEventListener('click', () => {
      const box = document.getElementById('credBox');
      box.hidden = !box.hidden;
    });
    document.getElementById('themeToggle').addEventListener('click', () => {
      uiTheme = resolveEffectiveDark() ? 'light' : 'dark';
      applyTheme();
    });
    document.getElementById('langToggle').addEventListener('click', () => {
      lang = lang === 'zh' ? 'en' : 'zh';
      applyLocale();
    });
    document.getElementById('publicProviderSelect').addEventListener('change', () => {
      userSelectedProvider = true;
    });
    document.getElementById('backupProviderSelect').addEventListener('change', () => {
      userSelectedBackup = true;
    });
    document.getElementById('enablePublicBtn').addEventListener('click', async () => {
      try {
        const provider = document.getElementById('publicProviderSelect').value;
        const hostOrUrl = document.getElementById('publicHostnameInput').value.trim();
        const secretOrToken = document.getElementById('publicTokenInput').value.trim();
        const backupProvider = document.getElementById('backupProviderSelect').value;
        const backupHostname = document.getElementById('backupHostnameInput').value.trim();
        const backupCloudflareToken = document.getElementById('backupTokenInput').value.trim();
        const payload = provider === 'cloudflare-worker'
          ? { enabled: true, provider, relayUrl: hostOrUrl, relaySecret: secretOrToken, backupProvider, backupHostname, backupCloudflareToken }
          : { enabled: true, provider, hostname: hostOrUrl, cloudflareToken: secretOrToken, backupProvider, backupHostname, backupCloudflareToken };
        const res = await api('POST', '/api/public-endpoint', payload);
        userSelectedProvider = false;
        userSelectedBackup = false;
        setFeedback('Public HTTPS MCP: ' + (res.publicEndpoint?.mcpUrl || res.publicEndpoint?.state || 'enabled'));
        await refresh();
      } catch (err) {
        setFeedback('Public endpoint error: ' + err.message);
      } finally {
        document.getElementById('publicTokenInput').value = '';
        document.getElementById('backupTokenInput').value = '';
      }
    });
    document.getElementById('disablePublicBtn').addEventListener('click', async () => {
      try {
        await api('POST', '/api/public-endpoint', { enabled: false });
        userSelectedProvider = false;
        userSelectedBackup = false;
        setFeedback('Public HTTPS MCP stopped.');
        await refresh();
      } catch (err) {
        setFeedback('Disable error: ' + err.message);
      } finally {
        document.getElementById('publicTokenInput').value = '';
        document.getElementById('backupTokenInput').value = '';
      }
    });
    document.getElementById('togglePauseBtn').addEventListener('click', async () => {
      const nextPath = currentStatus?.security?.paused ? '/api/resume' : '/api/pause';
      await api('POST', nextPath);
      setFeedback(nextPath === '/api/pause'
        ? (lang === 'zh' ? '已急停暂停，所有远程工具调用均被拦截。' : 'Bridge paused. All remote tool calls blocked.')
        : (lang === 'zh' ? '已恢复远程访问。' : 'Bridge resumed.'));
      await refresh();
    });
    document.getElementById('copyUrlBtn').addEventListener('click', () => copyText(currentStatus?.mcpUrl || '', 'MCP URL'));
    document.getElementById('togglePinBtn').addEventListener('click', () => {
      pinVisible = !pinVisible;
      document.getElementById('togglePinBtn').textContent = pinVisible ? t('hidePinBtn') : t('revealPinBtn');
      if (currentStatus) document.getElementById('pinValue').textContent = pinVisible ? currentStatus.operatorPin : '••••-••••-••••';
    });
    document.getElementById('copyPinBtn').addEventListener('click', () => copyText(currentStatus?.operatorPin || '', 'Operator PIN'));
    document.getElementById('genPairBtn').addEventListener('click', async () => {
      try {
        const out = await api('POST', '/api/open-pairing');
        pairCodeMode = 'single';
        const pct = document.getElementById('pairCodeTitle');
        if (pct) pct.textContent = t('pairCodeTitle');
        document.getElementById('pairCodeVal').textContent = String(out.pairCode || '');
        document.getElementById('pairCodeBox').hidden = false;
        setFeedback(lang === 'zh' ? '已生成 3 分钟有效的一次性浏览器配对码。' : 'Generated one-time browser pairing code (valid 3 min).');
      } catch (err) {
        setFeedback('Pairing error: ' + err.message);
      }
    });
    document.getElementById('genBatchPairBtn').addEventListener('click', async () => {
      try {
        const out = await api('POST', '/api/open-pairing', { maxUses: 12, ttlSec: 300 });
        pairCodeMode = 'batch';
        const pct = document.getElementById('pairCodeTitle');
        if (pct) pct.textContent = t('batchPairCodeTitle');
        document.getElementById('pairCodeVal').textContent = String(out.pairCode || '');
        document.getElementById('pairCodeBox').hidden = false;
        setFeedback(lang === 'zh'
          ? '已生成 5 分钟内最多 12 次使用的批量配对码（可用于 Edge / Chrome / Firefox 多浏览器依次配对）。'
          : 'Generated multi-browser batch pairing code (up to 12 uses, valid 5 min).');
        void refreshBrowserFleet();
      } catch (err) {
        setFeedback('Pairing error: ' + err.message);
      }
    });
    document.getElementById('refreshFleetBtn').addEventListener('click', () => {
      void refreshBrowserFleet();
    });
    document.getElementById('copyPairCodeBtn').addEventListener('click', () => copyText(document.getElementById('pairCodeVal').textContent || '', 'Pair Code'));
    document.getElementById('rotatePinBtn').addEventListener('click', async () => {
      await api('POST', '/api/rotate-pin');
      setFeedback(lang === 'zh' ? 'Operator PIN 已轮换。' : 'Operator PIN rotated.');
      await refresh();
    });
    document.getElementById('revokeAllBtn').addEventListener('click', async () => {
      document.getElementById('publicTokenInput').value = '';
      document.getElementById('backupTokenInput').value = '';
      await api('POST', '/api/revoke-all');
      setFeedback(lang === 'zh'
        ? '已撤销全部 OAuth 会话、浏览器配对、公网通道并开启急停开关。'
        : 'Revoked all OAuth sessions, extension pairings, public relay, and engaged Kill Switch.');
      await refresh();
    });
    document.getElementById('toggleCuBtn').addEventListener('click', async () => {
      try {
        const nextEnabled = !(currentStatus?.security?.computerUseEnabled !== false);
        await api('POST', '/api/scope', { computerUseEnabled: nextEnabled });
        setFeedback(lang === 'zh'
          ? ('已' + (nextEnabled ? '开启桌面 Computer Use（26 工具）' : '关闭桌面 Computer Use（18 工具）'))
          : ('Desktop Computer Use ' + (nextEnabled ? 'enabled (26 tools).' : 'disabled (18 tools).')));
        await refresh();
      } catch (err) {
        setFeedback('Scope error: ' + err.message);
      }
    });
    const readEl = name => document.getElementById('read' + name);
    const readPanel = document.getElementById('clientReadPanel');
    let readRun = null, readBusy = false, readResult = null, readRestored = false;
    // Only an interrupted finish needs a tab-local lookup hint, never its answer or path.
    const lookupKey = 'ac.client-read.pending.v1';
    let lookupId = '', readGeneration = 0;
    function rememberLookup(id) {
      lookupId = id || '';
      try {
        if (lookupId) sessionStorage.setItem(lookupKey,lookupId);
        else sessionStorage.removeItem(lookupKey);
      } catch { /* Recovery in this page still works without browser storage. */ }
    }
    function pendingLookup() {
      let id = lookupId;
      try { id ||= sessionStorage.getItem(lookupKey); } catch {}
      return typeof id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id) ? id : '';
    }
    function readOutcome(data) {
      return (data?.code === 'read-correlated' || data?.code === 'unconfirmed') &&
        data.ok === (data.code === 'read-correlated') && typeof data.cleaned === 'boolean' &&
        data.clientIdentityVerified === false;
    }
    const readRequest = payload => api('POST','/api/client-read',payload);
    async function findReadResult(id, run) {
      const data = await readRequest({action:'result',id});
      if (!readOutcome(data) || data.id !== id || !['chatgpt','dot'].includes(data.surface) ||
          !Number.isSafeInteger(data.checkedAt) || !Number.isSafeInteger(data.expiresAt) ||
          data.checkedAt >= data.expiresAt || data.expiresAt-data.checkedAt > 300000 ||
          (run && (data.surface !== run.surface || data.expiresAt !== run.expiresAt))) {
        return {code:'result-unavailable'};
      }
      return data;
    }
    async function finishRead(run, answer) {
      rememberLookup(run.id);
      let data;
      try { data = await readRequest({action:'finish',id:run.id,answer}); }
      catch { /* Only retry the lookup, never the submission. */ }
      if (readOutcome(data)) return {...data,checkedAt:Date.now(),expiresAt:run.expiresAt};
      if (['expired','context-changed','no-active-check'].includes(data?.code)) return data;
      if (lookupId !== run.id) return {code:'result-unavailable'};
      return findReadResult(run.id,run);
    }
    function readBlocker(status) {
      if (!status?.ok) return 'not-ready';
      const p = status.clientReadPreflight;
      if (status.security?.paused || p?.code === 'bridge-paused') return 'bridge-paused';
      // Invalidate the old prompt even when the preflight snapshot predates the conflict.
      const profile = status.officialProfile;
      if (status.oneClickConflict === true || status.profileHold === 'profile_changed' ||
          status.tunnelHealth?.profileHold === 'profile_changed' ||
          (status.oneClick?.tunnelId && status.oneClick.tunnelId !== profile?.tunnelId) ||
          (profile?.alias && profile.alias !== status.tunnelHealth?.profile)) return 'review-profile';
      if (status.clientReadCheckSupported !== true || !p) return 'review-upgrade';
      if (p.v !== 1 || typeof p.code !== 'string' || !p.code) return 'not-ready';
      const now = Date.now();
      const expired = at => !Number.isSafeInteger(at) || at <= 0 || now < at || now - at > 35000;
      if (expired(p.observedAt)) return 'refresh-observation';
      if (p.code !== 'verify-client-read') return p.code;
      if (expired(status.tunnelHealth?.checkedAt)) return 'refresh-observation';
      return '';
    }
    function renderClientRead(status) {
      const blocker = readBlocker(status);
      const paused = blocker === 'bridge-paused';
      if (paused || ['review-profile','review-workspace','official-not-selected','review-upgrade','context-changed'].includes(blocker)) {
        // A previous reply may still be in flight when access is restored.
        readGeneration++;
        if (lookupId || pendingLookup()) rememberLookup('');
        readRun = null;
        readResult = readResult?.cleaned === false ? {cleaned:false} : null;
        readEl('Answer').value = '';
        readEl('Prompt').textContent = '';
      }
      if (readPanel.hidden) return;
      const zh = lang === 'zh';
      const security = status?.security;
      const roots = security?.workspaceRoots;
      const scoped = security?.fullAccess === false && Array.isArray(roots) && roots.length === 1 &&
        status.workspaceAccess?.canRead === true && status.capabilities?.workspaceTools?.includes('read_file');
      if (readRun && Date.now() >= readRun.expiresAt) {
        readRun = null;
        readResult = {code:'expired'};
      }
      if (readOutcome(readResult) && (Date.now() >= readResult.expiresAt || Date.now() < readResult.checkedAt))
        readResult = {code:'expired',cleaned:readResult.cleaned};
      const messages = {
        'review-workspace': zh ? '需要单一受限工作区，且启动目录与当前目录一致。' : 'Use one restricted workspace matching the startup directory.',
        'review-profile': zh ? '请先核对官方隧道配置和账号。' : 'Review the official tunnel profile and account first.',
        'review-upgrade': zh ? '请核对运行版本与选中的安装是否都支持读回核验。' : 'Check the running build and selected installation for read verification support.',
        'official-not-selected': zh ? '当前未选择官方隧道。' : 'The official tunnel is not selected.',
        'check-tunnel': zh ? '官方隧道尚未就绪。' : 'The official tunnel is not ready.',
        'not-ready': zh ? '本机检查结果暂不可用。' : 'Local check unavailable.',
        'bridge-paused': zh ? '已暂停。' : 'Bridge paused.',
        'canceled': zh ? '本次核验已取消。' : 'Check canceled.',
        'busy': zh ? '正在运行自检或配置，请稍后再试。' : 'Setup or self-test is running.',
        'refresh-observation': zh ? '尚无近期隧道状态。' : 'No recent tunnel observation.',
        'resolve-ambiguity': zh ? '需要核对隧道归属。' : 'Confirm which tunnel is yours.',
        'wait-for-poll': zh ? '等待隧道恢复轮询。' : 'Waiting for a fresh tunnel poll.',
        'check-pause': zh ? '请核对隧道暂停状态。' : 'Check the tunnel pause state.',
        'check-in-progress': zh ? '已有核验进行中，请返回原页面或等待过期。' : 'Return to the active check or wait for expiry.',
        'read-correlated': zh ? '本次读取与本机回执匹配，客户端身份仍需单独确认。' : 'Read matched. Client identity is not verified.',
        'result-unavailable': zh ? '无法确认上次核对结果。未重新提交。' : 'Previous result unavailable. Nothing was resubmitted.',
        'context-changed': zh ? '配置或连接变化，核验失效。' : 'Connection or configuration changed. Check invalidated.',
        'unconfirmed': zh ? '未匹配到唯一回执。并发调用或日志轮转也会影响核对。' : 'No unique receipt matched. Other calls or log rotation can also affect this check.',
        'no-active-check': zh ? '核验已结束或过期。' : 'Check ended or expired.',
        'expired': zh ? '核验已过期。' : 'Check expired.',
        'failed': zh ? '未收到本机回复，请先核对状态。' : 'No local response. Check the Bridge status.',
      };
      const mode = security?.workspaceReadOnly ? (zh ? '只读' : 'Read only') : (zh ? '可读写' : 'Read and write');
      readEl('Root').textContent = blocker ? (Object.hasOwn(messages,blocker) ? messages[blocker] : messages['not-ready']) :
        scoped ? mode + ' · ' + roots[0] : messages['review-workspace'];
      readEl('Start').hidden = Boolean(readRun);
      readEl('Start').disabled = readBusy || !scoped || Boolean(blocker) || security?.paused !== false;
      readEl('Client').disabled = readBusy || Boolean(readRun);
      readEl('Step').hidden = !readRun;
      readEl('Finish').disabled = readBusy || Boolean(blocker) || !readEl('Answer').value.trim();
      readEl('Copy').disabled = readBusy || Boolean(blocker);
      readEl('Cancel').disabled = readBusy;
      if (!readRun) readEl('Answer').value = '';
      readEl('Prompt').textContent = readRun && !blocker ? (zh
        ? '仅用已选插件的 read_file 读取一次下列文件，只返回文件里的测试标记。工具不可用就停止。'
        : 'Use only read_file on the selected plugin once. Return only the marker. Stop if unavailable.') +
        '\\n' + JSON.stringify(readRun.file) : '';
      const code = blocker ? null : readResult?.code;
      const label = readRun ? (zh ? '有效至 ' : 'Expires at ') + new Date(readRun.expiresAt).toLocaleTimeString() :
        code === 'read-correlated' ? (zh ? '目标 ' : 'Target ') + readResult.client + ' · ' +
          new Date(readResult.checkedAt).toLocaleTimeString() + ' · ' : '';
      readEl('Outcome').textContent = label + (code ? messages[code] ||
        (zh ? '官方连接尚未就绪，请核对状态。' : 'Check official tunnel readiness.') : '') +
        (readResult?.cleaned === false ? (zh ? ' 临时目录有变动，请手动核对。' : ' Check the changed temporary folder.') : '');
    }
    async function submitRead(action) {
      if (readBusy) return;
      if ((action === 'cancel' || action === 'finish') && !readRun) return;
      if ((action === 'start' || action === 'finish') && readBlocker(currentStatus)) {
        renderClientRead(currentStatus);
        return;
      }
      readBusy = true;
      const pending = action === 'current' && pendingLookup();
      if (action === 'start') rememberLookup('');
      const run = readRun;
      const answer = action === 'finish' ? readEl('Answer').value.trim() : '';
      if (action === 'finish') readEl('Answer').value = '';
      renderClientRead(currentStatus);
      const generation = readGeneration;
      try {
        let data;
        if (pending) data = await findReadResult(pending);
        else if (action === 'finish') data = await finishRead(run,answer);
        else if (action === 'start') data = await readRequest({action,surface:readEl('Client').value});
        else if (action === 'cancel') data = await readRequest({action,id:run.id});
        else data = await readRequest({action:'current'});
        if (generation !== readGeneration) return;
        if (pending || action === 'finish') rememberLookup('');
        readRun = !pending && (action === 'start' || action === 'current') && data.ok ? data : null;
        if (readRun) readEl('Client').value = readRun.surface;
        if (pending && readOutcome(data)) readEl('Client').value = data.surface;
        readResult = action === 'current' && data.code === 'no-active-check' ? null : data;
        if (data.code === 'read-correlated') {
          readResult.client = readEl('Client').selectedOptions[0].textContent;
        }
      } catch {
        if (generation !== readGeneration) return;
        readRun = null;
        readRestored = false;
        readResult = {code:pending || action === 'finish' ? 'result-unavailable' : 'failed'};
      } finally {
        readBusy = false;
        readEl('Answer').value = '';
        renderClientRead(currentStatus);
      }
    }
    function toggleRead(open, restore = true) {
      readPanel.hidden = !open;
      readEl('Toggle').setAttribute('aria-expanded', String(open));
      if (open) {
        renderClientRead(currentStatus);
        if (restore && !readRestored) {
          readRestored = true;
          return submitRead('current');
        }
      }
    }
    readEl('Toggle').onclick = () => toggleRead(readPanel.hidden);
    readEl('Client').onchange = () => { readResult = null; renderClientRead(currentStatus); };
    readEl('Start').onclick = () => submitRead('start');
    readEl('Finish').onclick = () => submitRead('finish');
    readEl('Cancel').onclick = () => submitRead('cancel');
    readEl('Answer').oninput = () => renderClientRead(currentStatus);
    readEl('Copy').onclick = () => {
      renderClientRead(currentStatus);
      if (readEl('Prompt').textContent && !readEl('Copy').disabled) copyText(readEl('Prompt').textContent, t('readTitle'));
    };
    const readHash = location.hash;
    const openCheck = location.hash === '#client-read';
    const reviewOnly = readHash === '#connection-review';
    if (openCheck || reviewOnly) history.scrollRestoration = 'manual';
    document.getElementById('selfTestBtn').addEventListener('click', async () => {
      const btn = document.getElementById('selfTestBtn');
      btn.disabled = true;
      btn.textContent = t('selfTestBusy');
      setFeedback(t('selfTestBusy'));
      try {
        const st = await api('POST', '/api/self-test', {});
        const c = st.checks || {};
        const pubText = c.publicDiscovery?.skipped ? 'skip' : (c.publicDiscovery?.ok ? 'OK' : 'FAIL');
        const msg = (st.ok ? t('selfTestPass') : ('Self-Test FAIL (' + String(st.failingLayer || 'check') + ')'))
          + ' · ' + String(st.totalLatencyMs ?? 0) + 'ms'
          + ' · unauth:' + String(c.unauthRejected?.httpStatus || 0)
          + ' · tool:' + (c.loopbackToolRoundTrip?.ok ? 'OK' : 'FAIL')
          + ' · public:' + pubText
          + ' · revoked:' + String(c.revokedTokenRejected?.httpStatus || 0)
          + ' · pause:' + (c.pauseGateVerified?.skipped ? 'skip' : String(c.pauseGateVerified?.pauseActiveBlocked ?? '--'));
        setFeedback(msg);
        await refresh();
      } catch (err) {
        setFeedback((lang === 'zh' ? '自检失败：' : 'Self-test error: ') + err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = t('selfTestBtn');
      }
    });

    function drawCapabilityCanvases() {
      const CHARS = ' .·:-=+*#';
      const SETS = [
        [{ bx: 0.25, by: 0.35, r: 0.22 }, { bx: 0.72, by: 0.28, r: 0.19 }, { bx: 0.52, by: 0.58, r: 0.25 }, { bx: 0.74, by: 0.74, r: 0.17 }],
        [{ bx: 0.35, by: 0.28, r: 0.23 }, { bx: 0.72, by: 0.48, r: 0.21 }, { bx: 0.32, by: 0.72, r: 0.20 }, { bx: 0.68, by: 0.78, r: 0.16 }],
        [{ bx: 0.50, by: 0.28, r: 0.22 }, { bx: 0.28, by: 0.55, r: 0.21 }, { bx: 0.74, by: 0.55, r: 0.20 }, { bx: 0.50, by: 0.78, r: 0.18 }],
        [{ bx: 0.26, by: 0.32, r: 0.19 }, { bx: 0.66, by: 0.32, r: 0.22 }, { bx: 0.36, by: 0.68, r: 0.24 }, { bx: 0.74, by: 0.70, r: 0.18 }],
      ];
      for (const canvas of document.querySelectorAll('.cap-canvas')) {
        if (!canvas || typeof canvas.getContext !== 'function') continue;
        const ctx = canvas.getContext('2d');
        if (!ctx) continue;
        const banner = canvas.closest('.cap-banner');
        const rect = canvas.getBoundingClientRect ? canvas.getBoundingClientRect() : null;
        const cssW = Math.max(68, Math.round((rect && rect.width) || canvas.clientWidth || 92));
        const cssH = Math.max(82, Math.round((rect && rect.height) || canvas.clientHeight || 98));
        const dpr = Math.min(2, Math.max(1, Number(window.devicePixelRatio) || 1));
        canvas.width = Math.round(cssW * dpr);
        canvas.height = Math.round(cssH * dpr);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, cssW, cssH);
        const idx = Number(canvas.getAttribute('data-cap-art') || 0) % SETS.length;
        const blobs = SETS[idx];
        const fg = banner ? (getComputedStyle(banner).color || '#ffffff') : '#ffffff';
        const cw = 6.8;
        const chH = 10.6;
        const cols = Math.max(8, Math.floor(cssW / cw));
        const rows = Math.max(6, Math.floor(cssH / chH));
        const ox = (cssW - cols * cw) * 0.5 + cw * 0.5;
        const oy = (cssH - rows * chH) * 0.5 + chH * 0.55;
        ctx.font = '500 9.5px ui-monospace, "Cascadia Mono", Consolas, monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = fg;
        for (let r = 0; r < rows; r++) {
          const ny = (r + 0.5) / rows;
          for (let c = 0; c < cols; c++) {
            const nx = (c + 0.5) / cols;
            let energy = 0;
            for (let i = 0; i < blobs.length; i++) {
              const dx = nx - blobs[i].bx;
              const dy = ny - blobs[i].by;
              energy += (blobs[i].r * blobs[i].r) / (dx * dx + dy * dy + 0.01);
            }
            if (energy < 0.8) continue;
            const ci = Math.min(CHARS.length - 1, Math.max(1, Math.floor((energy - 0.8) * 2.9)));
            const glyph = CHARS[ci];
            if (!glyph || glyph === ' ') continue;
            ctx.globalAlpha = ci >= 7 ? 0.94 : ci >= 5 ? 0.72 : 0.44;
            ctx.fillText(glyph, ox + c * cw, oy + r * chH);
          }
        }
        ctx.globalAlpha = 1;
      }
    }

    function jumpToSection(targetId) {
      if (!targetId) return;
      for (const navBtn of document.querySelectorAll('.rail-nav')) {
        navBtn.classList.toggle('active', navBtn.getAttribute('data-jump') === targetId);
      }
      if (['browserFleetCard', 'publicCard', 'doctorCard', 'logsCard', 'auditCard'].includes(targetId)) {
        const drawer = document.getElementById('advancedDrawer');
        if (drawer) drawer.open = true;
      }
      const target = document.getElementById(targetId);
      if (target && typeof target.scrollIntoView === 'function') {
        const reduceMotion = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        target.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
      }
    }

    for (const jumpBtn of document.querySelectorAll('[data-jump]')) {
      jumpBtn.addEventListener('click', () => jumpToSection(jumpBtn.getAttribute('data-jump')));
    }
    for (const swBtn of document.querySelectorAll('[data-bridge-accent]')) {
      swBtn.addEventListener('click', () => {
        uiAccent = swBtn.getAttribute('data-bridge-accent') || 'ikb';
        applyAccent();
      });
    }
    window.addEventListener('resize', drawCapabilityCanvases, { passive: true });

    function showInstallationReview() {
      document.querySelector('.studio-shell').hidden = true;
      const get = name => document.getElementById('review' + name);
      const facts = get('Facts'), more = get('More'), time = get('Time');
      const refreshButton = get('Refresh'), language = get('Language');
      document.getElementById('installReview').hidden = false;
      let report = null, pending = false, expiry, invalidated = false;
      function paint() {
        const zh = lang === 'zh';
        document.documentElement.lang = zh ? 'zh-CN' : 'en';
        document.title = 'Agent Continue · ' + t('reviewLink');
        language.textContent = zh ? 'English' : '中文';
        get('Heading').textContent = t('reviewLink');
        get('Back').textContent = zh ? '本机控制台' : 'Local console';
        refreshButton.disabled = pending;
        refreshButton.querySelector('span').textContent = zh ? '重新核对' : 'Check again';
        const view = report?.[lang];
        const age = Date.now() - Date.parse(view?.observedAt);
        // A clock correction or a language change must not resurrect an expired check.
        if (view && (!view.recent || !(age >= 0 && age <= 35000))) invalidated = true;
        const fresh = Boolean(view) && !invalidated;
        const expired = zh ? '上次结果已过期，请重新核对。' : 'The previous check expired. Check again.';
        const failed = zh ? '未能读取本机状态。' : 'Local status unavailable.';
        get('Advice').textContent = pending ? (zh ? '正在核对…' : 'Checking…') :
          !view ? failed : fresh || view.action === 'bridge-paused' ? view.next : expired;
        time.textContent = view?.observedAt ? new Date(view.observedAt).toLocaleString(zh ? 'zh-CN' : 'en-US') : '';
        time.dateTime = view?.observedAt || '';
        facts.hidden = !fresh;
        const cells = facts.querySelectorAll('dt span, dd');
        const values = fresh ? view.rows.flat() : [];
        cells.forEach((cell,index) => {cell.textContent = values[index] || '';});
        const warnings = fresh ? view.warnings : [];
        more.hidden = !warnings.length;
        more.querySelector('summary').textContent = (zh ? '核对详情' : 'Details') + ' (' + warnings.length + ')';
        more.querySelector('ul').replaceChildren(...warnings.map(text => {
          const item = document.createElement('li');
          item.textContent = text;
          return item;
        }));
        clearTimeout(expiry);
        if (fresh) expiry = setTimeout(paint, 35001 - age);
      }
      async function check() {
        if (pending) return;
        pending = true;
        report = null;
        invalidated = false;
        paint();
        try {
          report = await api('GET','/api/installation-review');
        } catch { /* Never reuse an earlier comparison after a failed refresh. */ }
        finally { pending = false; paint(); }
      }
      language.onclick = () => { lang = lang === 'zh' ? 'en' : 'zh'; paint(); };
      refreshButton.onclick = check;
      document.addEventListener('visibilitychange', paint);
      window.addEventListener('pageshow', paint);
      void check();
    }

    function startConsole() {
      applyAccent();
      applyLocale();
      drawCapabilityCanvases();
      const initialStatus = refresh();
      void refreshBrowserFleet();
      void refreshBrowserPolicy();
      setInterval(refresh, 5000);
      if (!openCheck && !reviewOnly) return;
      const alignRead = () => requestAnimationFrame(() => {
        if (readPanel.hidden || location.hash !== readHash) return;
        if (document.activeElement !== document.body && !readPanel.contains(document.activeElement)) return;
        readPanel.scrollIntoView({block:'center'});
      });
      // Following a review link must not restore or clean up another tab's check.
      Promise.all([initialStatus, toggleRead(true, openCheck)]).then(alignRead);
      // The navigation rail moves above the form on narrow windows. Only
      // follow a visible check; never pull the operator back from another section.
      let visibleRead = false;
      new IntersectionObserver(([entry]) => { visibleRead = entry.isIntersecting; }).observe(readPanel);
      matchMedia('(max-width: 880px)').addEventListener('change', () => {
        if (visibleRead) alignRead();
      });
    }
    if (reviewOnly && ${typeof options.getInstallationReview === 'function'}) showInstallationReview();
    else startConsole();
  </script>
</body>
</html>`;
  }

  let activeHandlers = 0;
  let connectedSockets = 0;
  let admissionOpen = options.admissionOpen !== false;
  // The local status observer owns one socket and handler. Only the stop path
  // may expire sessions or decide whether to close admission.
  function upgradeBlockers(observer = 0) {
    const reasons = [];
    if (!server.listening) reasons.push('not-listening');
    if (connectedSockets > observer) reasons.push('connections');
    if (activeHandlers > observer) reasons.push('requests');
    if (selfTestInFlight) reasons.push('self-test');
    if (extensionUpdateInFlight) reasons.push('extension-update');
    if (browserPolicyInFlight) reasons.push('browser-policy');
    if (clientRead.pending()) reasons.push('client-read');
    if (oneClickInFlight) reasons.push('setup');
    if (security.isPaused() !== false) reasons.push('paused-or-unknown');
    if (mcpRuntime.hasRunningChildren?.() !== false) reasons.push('children-or-unknown');
    if (sessions.size) reasons.push('sessions');
    return reasons;
  }
  async function readBrowserPolicyJsonBody(req, res, maxBytes, extraHeaders = {}) {
    let body = {};
    try {
      const raw = await readBody(req, maxBytes, { destroyOnLimit: false });
      if (raw && raw.trim()) body = JSON.parse(raw);
    } catch (err) {
      if (err?.message === 'payload_too_large') {
        sendJson(res, 413, { ok: false, error: 'payload_too_large' }, { ...extraHeaders, Connection: 'close' });
        return { ok: false };
      }
      sendJson(res, 400, { ok: false, error: 'invalid_json_body' }, extraHeaders);
      return { ok: false };
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendJson(res, 400, { ok: false, error: 'invalid_json_body' }, extraHeaders);
      return { ok: false };
    }
    return { ok: true, body };
  }

  async function handleBrowserPolicyRoute(req, res, pathname, prefix, { principal, callerScope, extraHeaders = {} }) {
    const headers = { ...extraHeaders, 'Cache-Control': 'no-store' };
    if (req.method === 'GET' && pathname === prefix) {
      try {
        const status = await browserPolicyGovernor.getStatus();
        sendJson(res, 200, status, headers);
      } catch {
        sendJson(res, 503, { ok: false, error: 'browser_policy_unavailable' }, headers);
      }
      return true;
    }
    if (req.method === 'POST' && pathname === `${prefix}/plan`) {
      if (security.getState().workspaceReadOnly === true) {
        sendJson(res, 403, { ok: false, error: 'workspace_read_only' }, headers);
        return true;
      }
      const parsed = await readBrowserPolicyJsonBody(req, res, 8192, headers);
      if (!parsed.ok) return true;
      if (security.getState().workspaceReadOnly === true) {
        sendJson(res, 403, { ok: false, error: 'workspace_read_only' }, headers);
        return true;
      }
      let result;
      try {
        const b = parsed.body && typeof parsed.body === 'object' ? parsed.body : {};
        result = await browserPolicyGovernor.plan({
          ...(Object.hasOwn(b, 'preset') ? { preset: b.preset } : {}),
          ...(Object.hasOwn(b, 'limitMb') ? { limitMb: b.limitMb } : {}),
          ...(Object.hasOwn(b, 'disableHardwareAcceleration') ? { disableHardwareAcceleration: b.disableHardwareAcceleration } : {}),
          ...(Object.hasOwn(b, 'excludeAiSites') ? { excludeAiSites: b.excludeAiSites } : {}),
          callerScope,
        }, { callerScope });
      } catch {
        sendJson(res, 503, { ok: false, error: 'browser_policy_unavailable' }, headers);
        return true;
      }
      if (!result || typeof result !== 'object') {
        sendJson(res, 503, { ok: false, error: 'browser_policy_unavailable' }, headers);
        return true;
      }
      sendJson(res, result.ok ? 200 : (result.status || 400), result, headers);
      return true;
    }
    if (req.method === 'POST' && pathname === `${prefix}/apply`) {
      if (security.getState().workspaceReadOnly === true) {
        sendJson(res, 403, { ok: false, error: 'workspace_read_only' }, headers);
        return true;
      }
      if (security.isPaused()) {
        sendJson(res, 423, { ok: false, error: 'bridge_paused' }, headers);
        return true;
      }
      if (browserPolicyInFlight) {
        sendJson(res, 409, { ok: false, error: 'browser_policy_in_progress' }, headers);
        return true;
      }
      const parsed = await readBrowserPolicyJsonBody(req, res, 8192, headers);
      if (!parsed.ok) return true;
      if (security.getState().workspaceReadOnly === true) {
        sendJson(res, 403, { ok: false, error: 'workspace_read_only' }, headers);
        return true;
      }
      if (security.isPaused()) {
        sendJson(res, 423, { ok: false, error: 'bridge_paused' }, headers);
        return true;
      }
      if (browserPolicyInFlight) {
        sendJson(res, 409, { ok: false, error: 'browser_policy_in_progress' }, headers);
        return true;
      }
      const { body } = parsed;
      if (body.confirm !== true || typeof body.planToken !== 'string' || !body.planToken.trim()) {
        sendJson(res, 400, { ok: false, error: body.confirm !== true ? 'confirmation_required' : 'invalid_plan_token' }, headers);
        return true;
      }
      browserPolicyInFlight = true;
      const startedAt = now();
      try {
        let result;
        try {
          result = await browserPolicyGovernor.apply({
            confirm: true,
            planToken: body.planToken,
            callerScope,
          });
        } catch {
          result = { ok: false, error: 'browser_policy_unavailable', status: 500 };
        }
        const safeResult = result && typeof result === 'object'
          ? result
          : { ok: false, error: 'browser_policy_unavailable', status: 500 };
        security.recordAudit({
          principal,
          toolName: 'browser_policy_apply',
          args: { preset: typeof safeResult.preset === 'string' ? safeResult.preset : '' },
          outcome: safeResult.ok ? 'ok' : 'error',
          reason: safeResult.ok ? 'applied' : sanitizeAuditString(String(safeResult.error || 'failed'), 64),
          durationMs: Math.max(0, now() - startedAt),
        });
        sendJson(res, safeResult.ok ? 200 : (safeResult.status || 500), safeResult, headers);
      } finally {
        browserPolicyInFlight = false;
      }
      return true;
    }
    if (req.method === 'POST' && pathname === `${prefix}/rollback`) {
      // Explicitly allowed when security.isPaused() is true (safety escape hatch).
      if (browserPolicyInFlight) {
        sendJson(res, 409, { ok: false, error: 'browser_policy_in_progress' }, headers);
        return true;
      }
      const parsed = await readBrowserPolicyJsonBody(req, res, 4096, headers);
      if (!parsed.ok) return true;
      if (browserPolicyInFlight) {
        sendJson(res, 409, { ok: false, error: 'browser_policy_in_progress' }, headers);
        return true;
      }
      const { body } = parsed;
      const confirm = body.confirm === true;
      const rollbackArgs = { confirm };
      if (Object.hasOwn(body, 'snapshotId') && body.snapshotId !== undefined && body.snapshotId !== null) {
        rollbackArgs.snapshotId = body.snapshotId;
      }
      browserPolicyInFlight = true;
      const startedAt = now();
      try {
        let result;
        try {
          result = await browserPolicyGovernor.rollback(rollbackArgs);
        } catch {
          result = { ok: false, error: 'browser_policy_unavailable', status: 500 };
        }
        const safeResult = result && typeof result === 'object'
          ? result
          : { ok: false, error: 'browser_policy_unavailable', status: 500 };
        if (confirm) {
          const auditSnapshotId = typeof safeResult.snapshotId === 'string' && /^\d{13}-[a-f0-9]{12}$/.test(safeResult.snapshotId)
            ? safeResult.snapshotId
            : (typeof rollbackArgs.snapshotId === 'string' && /^\d{13}-[a-f0-9]{12}$/.test(rollbackArgs.snapshotId)
              ? rollbackArgs.snapshotId
              : '');
          security.recordAudit({
            principal,
            toolName: 'browser_policy_rollback',
            args: { snapshotId: auditSnapshotId },
            outcome: safeResult.ok ? 'ok' : 'error',
            reason: safeResult.ok ? 'rolled_back' : sanitizeAuditString(String(safeResult.error || 'failed'), 64),
            durationMs: Math.max(0, now() - startedAt),
          });
        }
        sendJson(res, safeResult.ok ? 200 : (safeResult.status || 400), safeResult, headers);
      } finally {
        browserPolicyInFlight = false;
      }
      return true;
    }
    return false;
  }

  const server = http.createServer(async (req, res) => {
    activeHandlers++;
    try {
      const url = new URL(req.url || '/', `http://127.0.0.1:${boundPort}`);
      const pathname = url.pathname;
      const controlEndpoint = pathname === '/api/runtime-identity' || pathname === '/api/status' || pathname === '/api/upgrade-readiness';
      if (!admissionOpen && !controlEndpoint) {
        return sendJson(res, 503, { ok:false, error:'bridge_handoff_pending', code:'handoff-pending' });
      }

      // Extension Pairing & Control Endpoints (strict loopback + allowlisted chrome-extension:// Origin only)
      if (pathname === '/ext' || pathname.startsWith('/ext/')) {
        if (!isStrictlyLocalRequest(req)) {
          return sendJson(res, 403, { ok: false, error: 'local_operator_only' });
        }
        const reqOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
        const isPairingBootstrap = pathname === '/ext/hello' || pathname === '/ext/pair';
        const isPrivilegedReadGet = isPrivilegedExtensionGet(req, reqOrigin)
          && (pathname === '/ext/hello' || pathname === '/ext/status' || pathname === '/ext/logs' || pathname === '/ext/update-status' || pathname === '/ext/browser-policy');
        const originAllowed = isPairingBootstrap
          ? extPairing.isAllowedPairingOrigin(reqOrigin)
          : extPairing.isAllowedOrigin(reqOrigin);
        if (!originAllowed && !isPrivilegedReadGet) {
          return sendJson(res, 403, { ok: false, error: 'extension_origin_not_allowed' });
        }
        const extCors = buildExtCorsHeaders(reqOrigin);
        if (req.method === 'OPTIONS') {
          res.writeHead(204, extCors);
          res.end();
          return;
        }
        if ((req.method === 'GET' || req.method === 'POST') && pathname === '/ext/hello') {
          const hello = extPairing.getHelloState();
          return sendJson(res, 200, {
            bridge: true,
            version: options.version ?? BRIDGE_VERSION,
            paired: hello.paired,
            pairingOpen: hello.pairingOpen,
            port: boundPort,
          }, extCors);
        }
        if (req.method === 'POST' && pathname === '/ext/pair') {
          let body = {};
          try {
            const raw = await readBody(req, 16384);
            if (raw && raw.trim()) body = JSON.parse(raw);
          } catch {
            return sendJson(res, 400, { ok: false, error: 'invalid_json_body' }, extCors);
          }
          const result = extPairing.pair(body?.pairCode, reqOrigin);
          if (!result.ok) {
            eventLog.record({ level: 'warn', category: 'pairing', code: 'pairing_failed', message: 'Extension pairing attempt rejected.' });
            return sendJson(res, 403, { ok: false, error: result.error || 'invalid_or_expired_pair_code' }, extCors);
          }
          eventLog.record({ level: 'info', category: 'pairing', code: 'pairing_completed', message: 'Browser extension paired cleanly.' });
          return sendJson(res, 200, { ok: true, token: result.token }, extCors);
        }
        const extToken = req.headers['x-agent-continue-ext-token'];
        const tokenOk = isPrivilegedReadGet
          ? extPairing.verifyTokenPrivilegedGet(extToken)
          : extPairing.verifyToken(extToken, reqOrigin);
        if (!tokenOk) {
          return sendJson(res, 403, { ok: false, error: 'invalid_extension_token' }, extCors);
        }
        if ((req.method === 'GET' || req.method === 'POST') && pathname === '/ext/status') {
          const schedulerSummary = resourceCoordinator.getSummary();
          return sendJson(res, 200, {
            ...buildStatusPayload({ includePreflight: true }),
            memoryConstrained: schedulerSummary.memoryConstrained,
            pressureLevel: schedulerSummary.pressureLevel,
            schedulerSummary,
          }, extCors);
        }
        if (req.method === 'POST' && pathname === '/ext/resource-lease') {
          const headers = { ...extCors, 'Cache-Control': 'no-store' };
          let body = {};
          try {
            const raw = await readBody(req, 2048, { destroyOnLimit: false });
            if (raw && raw.trim()) body = JSON.parse(raw);
          } catch (err) {
            if (err?.message === 'payload_too_large') {
              return sendJson(res, 413, { ok: false, error: 'payload_too_large' }, { ...headers, Connection: 'close' });
            }
            return sendJson(res, 400, { ok: false, error: 'invalid_json_body' }, headers);
          }
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return sendJson(res, 400, { ok: false, error: 'invalid_json_body' }, headers);
          }
          const callerScope = `ext:${reqOrigin}`;
          const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : '';
          if (action === 'status') {
            const summary = resourceCoordinator.getSummary();
            return sendJson(res, 200, { ok: true, ...summary, summary }, headers);
          }
          if (action === 'acquire') {
            if (typeof body.kind !== 'string' || !['critical', 'recovery', 'heavy'].includes(body.kind)) {
              return sendJson(res, 400, { ok: false, error: 'invalid_lease_kind' }, headers);
            }
            const result = resourceCoordinator.acquire({
              kind: body.kind,
              reason: typeof body.reason === 'string' ? body.reason : '',
              ttlMs: body.ttlMs,
              callerScope,
            });
            return sendJson(res, result.ok ? 200 : 400, result, headers);
          }
          if (action === 'release') {
            const leaseId = typeof body.leaseId === 'string' ? body.leaseId : '';
            if (!leaseId) {
              return sendJson(res, 400, { ok: false, error: 'invalid_lease_id' }, headers);
            }
            const result = resourceCoordinator.release({ leaseId, callerScope });
            return sendJson(res, 200, result, headers);
          }
          return sendJson(res, 400, { ok: false, error: 'invalid_action' }, headers);
        }
        if (pathname === '/ext/browser-policy' || pathname.startsWith('/ext/browser-policy/')) {
          if (await handleBrowserPolicyRoute(req, res, pathname, '/ext/browser-policy', {
            principal: 'extension',
            callerScope: `ext:${reqOrigin}`,
            extraHeaders: extCors,
          })) {
            return;
          }
        }
        if (req.method === 'GET' && pathname === '/ext/update-status') {
          return sendJson(res, 200, buildUpdateStatusPayload(), extCors);
        }
        if (req.method === 'POST' && pathname === '/ext/update-status') {
          let body = {};
          try {
            const raw = await readBody(req, 4096);
            if (raw && raw.trim()) body = JSON.parse(raw);
          } catch {
            return sendJson(res, 400, { ok: false, error: 'invalid_json_body' }, extCors);
          }
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return sendJson(res, 400, { ok: false, error: 'invalid_json_body' }, extCors);
          }
          const out = await runBoundedUpdateCheck({ force: body.force === true });
          return sendJson(res, out.status, out.body, extCors);
        }
        if (req.method === 'POST' && pathname === '/ext/extension-update/apply') {
          if (security.isPaused()) {
            return sendJson(res, 423, { ok: false, error: 'bridge_paused' }, extCors);
          }
          if (extensionUpdateInFlight) {
            return sendJson(res, 409, { ok: false, error: 'update_in_progress' }, extCors);
          }
          let body = {};
          try {
            const raw = await readBody(req, 8192);
            if (raw && raw.trim()) body = JSON.parse(raw);
          } catch {
            return sendJson(res, 400, { ok: false, error: 'invalid_json_body' }, extCors);
          }
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return sendJson(res, 400, { ok: false, error: 'invalid_json_body' }, extCors);
          }
          const browser = body.browser === undefined ? 'chromium' : body.browser;
          if (browser !== 'chromium' && browser !== 'firefox') {
            return sendJson(res, 400, { ok: false, error: 'invalid_browser_flavor' }, extCors);
          }
          const target = readExtensionUpdateTarget(dataDir);
          if (!target?.targetDir) {
            const extState = readExtensionUpdateState(dataDir);
            return sendJson(res, 409, {
              ok: false,
              error: 'extension_dir_not_registered',
              releaseUrl: extState?.releaseUrl || 'https://github.com/Spartina-Technology/agent-continue/releases/latest',
            }, extCors);
          }
          extensionUpdateInFlight = true;
          const startedAt = now();
          try {
            const applyFn = typeof options.applyExtensionUpdateToDir === 'function'
              ? options.applyExtensionUpdateToDir
              : applyExtensionUpdateToDir;
            // Strictly ignore any caller-supplied version or targetDir.
            const result = await applyFn({
              dataDir,
              targetDir: target.targetDir,
              browser,
              fetchImpl: options.updateFetchImpl ?? options.fetchImpl,
              downloadImpl: options.updateDownloadImpl,
              extractImpl: options.updateExtractImpl,
              preflightImpl: options.updatePreflightImpl,
              now,
            });
            const durationMs = Math.max(0, now() - startedAt);
            security.recordAudit({
              principal: 'extension',
              toolName: 'extension_update_apply',
              args: { browser },
              outcome: result?.ok ? 'ok' : 'error',
              reason: result?.ok ? `applied:${result.appliedVersion}` : String(result?.error || 'failed'),
              durationMs,
            });
            eventLog.record({
              level: result?.ok ? 'info' : 'warn',
              category: 'update',
              code: result?.ok ? 'extension_update.applied' : 'extension_update.failed',
              message: result?.ok
                ? `Applied unpacked extension update (${browser}) v${result.previousVersion} -> v${result.appliedVersion}.`
                : `Unpacked extension update (${browser}) did not complete (${sanitizeAuditString(result?.error || 'failed', 64)}).`,
            });
            if (result?.ok) {
              return sendJson(res, 200, {
                ok: true,
                appliedVersion: result.appliedVersion,
                previousVersion: result.previousVersion,
                reloadRequired: true,
                releaseUrl: result.releaseUrl || null,
              }, extCors);
            }
            const errCode = String(result?.error || 'update_failed');
            const statusCode = errCode === 'not_newer' ? 409
              : (errCode.startsWith('manifest_') || errCode === 'invalid_browser_flavor' || errCode === 'target_parent_unwritable' ? 409 : 502);
            return sendJson(res, statusCode, {
              ok: false,
              error: errCode,
              ...(result?.latestVersion ? { latestVersion: result.latestVersion } : {}),
              ...(result?.installedVersion ? { installedVersion: result.installedVersion } : {}),
              ...(result?.releaseUrl ? { releaseUrl: result.releaseUrl } : {}),
            }, extCors);
          } finally {
            extensionUpdateInFlight = false;
          }
        }
        if ((req.method === 'GET' || req.method === 'POST') && pathname === '/ext/logs') {
          return sendJson(res, 200, buildLogsPayload(url.searchParams.get('limit'), {
            level: url.searchParams.get('level') || '',
            category: url.searchParams.get('category') || '',
            taskId: url.searchParams.get('taskId') || '',
          }), extCors);
        }
        if (req.method === 'POST' && pathname === '/ext/one-click') {
          let reqPayload = {};
          try {
            const raw = await readBody(req, 65536);
            if (raw && raw.trim()) reqPayload = JSON.parse(raw);
          } catch {
            return sendJson(res, 400, { ok: false, error: 'invalid_json_body' }, extCors);
          }
          return await executeOneClick(res, reqPayload, extCors);
        }
        if (req.method === 'POST' && pathname === '/ext/repair') {
          return await executeOneClick(res, { backgroundRepair: true }, extCors);
        }
        if (req.method === 'POST' && pathname === '/ext/pause') {
          clientRead.cancel();
          security.setPaused(true);
          broadcastToolsListChanged();
          if (typeof options.onPauseChanged === 'function') {
            try { await options.onPauseChanged(true); } catch { /* ignore */ }
          }
          eventLog.record({ level: 'warn', category: 'security', code: 'security_paused', message: 'Kill Switch engaged via extension.' });
          return sendJson(res, 200, { ok: true, paused: true, security: security.getState(), capabilities: buildCapabilitiesPayload() }, extCors);
        }
        if (req.method === 'POST' && pathname === '/ext/resume') {
          security.setPaused(false);
          broadcastToolsListChanged();
          if (typeof options.onPauseChanged === 'function') {
            try { await options.onPauseChanged(false); } catch { /* ignore */ }
          }
          eventLog.record({ level: 'info', category: 'security', code: 'security_resumed', message: 'Kill Switch disengaged via extension.' });
          return sendJson(res, 200, { ok: true, paused: false, security: security.getState(), capabilities: buildCapabilitiesPayload() }, extCors);
        }
        if (req.method === 'POST' && pathname === '/ext/scope') {
          let body = {};
          try {
            const raw = await readBody(req, 16384);
            if (raw && raw.trim()) body = JSON.parse(raw);
          } catch {
            return sendJson(res, 400, { ok: false, error: 'invalid_json_body' }, extCors);
          }
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return sendJson(res, 400, { ok: false, error: 'invalid_scope_payload' }, extCors);
          }
          const hasCu = Object.hasOwn(body, 'computerUseEnabled') && body.computerUseEnabled !== undefined;
          const hasMode = Object.hasOwn(body, 'toolApprovalMode') && body.toolApprovalMode !== undefined;
          if ((!hasCu && !hasMode) ||
              (hasCu && typeof body.computerUseEnabled !== 'boolean') ||
              (hasMode && body.toolApprovalMode !== 'auto' && body.toolApprovalMode !== 'strict')) {
            return sendJson(res, 400, { ok: false, error: 'invalid_scope_payload' }, extCors);
          }
          if (!security.getState().fullAccess &&
              ((hasCu && body.computerUseEnabled === true) || (hasMode && body.toolApprovalMode === 'auto'))) {
            return sendJson(res, 409, { ok: false, error: 'workspace_scope_only' }, extCors);
          }
          const patch = {};
          if (hasCu) patch.computerUseEnabled = body.computerUseEnabled;
          if (hasMode) patch.toolApprovalMode = body.toolApprovalMode;
          const nextSecurity = security.setPolicy(patch);
          broadcastToolsListChanged();
          eventLog.record({
            level: 'info',
            category: 'security',
            code: hasCu ? 'computer_use_toggled' : 'tool_approval_mode_changed',
            message: `Bridge scope updated via extension (computerUse=${nextSecurity.computerUseEnabled}, toolApprovalMode=${nextSecurity.toolApprovalMode}).`,
          });
          return sendJson(res, 200, {
            ok: true,
            toolApprovalMode: nextSecurity.toolApprovalMode,
            security: nextSecurity,
            capabilities: buildCapabilitiesPayload(nextSecurity),
          }, extCors);
        }
        if (req.method === 'POST' && pathname === '/ext/public-endpoint') {
          let body = {};
          try {
            const raw = await readBody(req, 16384);
            if (raw && raw.trim()) body = JSON.parse(raw);
          } catch {
            return sendJson(res, 400, { ok: false, error: 'invalid_json_body' }, extCors);
          }
          return await handlePublicEndpointMutation(res, body, 'extension', extCors);
        }
        if (req.method === 'POST' && pathname === '/ext/reveal-secrets') {
          security.recordAudit({
            principal: 'extension',
            toolName: 'reveal_secrets',
            args: {},
            outcome: 'ok',
            reason: 'operator_reveal_in_tab',
            durationMs: 0,
          });
          const statusNow = buildStatusPayload({ includeSecrets: false });
          return sendJson(res, 200, {
            ok: true,
            operatorPin: oauth.getOperatorPin(),
            staticBearerToken: oauth.getStaticBearerToken(),
            mcpUrl: statusNow.mcpUrl,
            localMcpUrl: statusNow.localMcpUrl,
          }, {
            ...extCors,
            'Cache-Control': 'no-store',
            'Pragma': 'no-cache',
          });
        }
        if (req.method === 'POST' && pathname === '/ext/revoke') {
          clientRead.cancel();
          if (typeof options.onDisablePublicEndpoint === 'function') {
            try { await options.onDisablePublicEndpoint({ clearSecrets: true }); } catch { /* ignore */ }
          }
          applyPublicEndpointState({
            enabled: false,
            status: 'stopped',
            publicUrl: '',
            mcpUrl: '',
            pid: null,
            lastError: '',
            backup: normalizeBackupPayload(null),
          });
          extPairing.revokeAll();
          oauth.revokeAll({ rotateStaticBearer: true });
          sessions.clear();
          closeAllSseStreams();
          security.setPaused(true);
          lastRevokeAt = new Date(now()).toISOString();
          if (typeof options.onPauseChanged === 'function') {
            try { await options.onPauseChanged(true); } catch { /* ignore */ }
          }
          eventLog.record({ level: 'warn', category: 'security', code: 'security_revoked', message: 'Revoked all extension and OAuth sessions via extension.' });
          const revokedStatus = buildStatusPayload({ includeSecrets: false });
          return sendJson(res, 200, {
            ok: true,
            revoked: true,
            paused: true,
            revokedAll: true,
            lastRevokeAt,
            revokedSummary: { oauth: true, extensionPairing: true, publicEndpoint: true, killSwitchPaused: true },
            publicEndpoint: revokedStatus.publicEndpoint,
            security: revokedStatus.security,
            capabilities: revokedStatus.capabilities,
            layers: revokedStatus.layers,
          }, extCors);
        }
        if (req.method === 'POST' && pathname === '/ext/self-test') {
          let body = {};
          try {
            const raw = await readBody(req, 16384);
            if (raw && raw.trim()) body = JSON.parse(raw);
          } catch {
            return sendJson(res, 400, { ok: false, error: 'invalid_json_body' }, extCors);
          }
          if (clientRead.pending()) return sendJson(res, 409, {ok:false, error:'client_read_pending'}, extCors);
          if (selfTestInFlight) {
            return sendJson(res, 409, { ok: false, error: 'self_test_already_running' }, extCors);
          }
          selfTestInFlight = true;
          try {
            const result = await runBoundedSelfTest(body);
            return sendJson(res, 200, result, extCors);
          } finally {
            selfTestInFlight = false;
          }
        }
        return sendJson(res, 404, { ok: false, error: 'not_found' }, extCors);
      }

      // Strictly Localhost-Only Operator UI & Control API (evaluated BEFORE generic CORS reflection!)
      if (pathname === '/' || pathname === '/ui' || pathname.startsWith('/api/')) {
        if (!isStrictlyLocalRequest(req)) {
          return sendJson(res, 403, { error: 'local_operator_only' });
        }
        if (!isAllowedLocalUiOrigin(req.headers.origin, boundPort)) {
          return sendJson(res, 403, { error: 'local_origin_not_allowed' });
        }
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
          res.end();
          return;
        }
        if (req.method === 'GET' && (pathname === '/' || pathname === '/ui')) {
          const nonce = crypto.randomBytes(16).toString('base64');
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'none'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
            'X-Frame-Options': 'DENY',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end(renderLocalUi(nonce));
          return;
        }
        if (!hasValidLocalToken(req)) {
          return sendJson(res, 403, { error: 'missing_local_control_token' });
        }
        if (req.method === 'GET' && pathname === '/api/installation-review' &&
            typeof options.getInstallationReview === 'function') {
          const headers = {'Cache-Control':'no-store'};
          try {
            const observedAt = new Date(now()).toISOString();
            const status = buildStatusPayload({includePreflight:true});
            const snapshot = options.getInstallationReview(status, observedAt);
            const at = now();
            return sendJson(res, 200, {
              en:projectInstallationReview(snapshot, at, 'en'),
              zh:projectInstallationReview(snapshot, at, 'zh'),
            }, headers);
          } catch { return sendJson(res, 503, {error:'review_unavailable'}, headers); }
        }
        if (req.method === 'POST' && pathname === '/api/client-read') {
          let body;
          try { body = JSON.parse(await readBody(req, 1024)); }
          catch { return sendJson(res, 400, {error:'invalid_json_body'}); }
          const headers = {'Cache-Control':'no-store'};
          try {
            if (body?.action === 'current' && Object.keys(body).length === 1)
              return sendJson(res, 200, clientRead.current(), headers);
            if (body?.action === 'result' && Object.keys(body).length === 2 && typeof body.id === 'string')
              return sendJson(res, 200, clientRead.result(body.id), headers);
            if (body?.action === 'start' && Object.keys(body).length === 2)
              return sendJson(res, 200, clientRead.start(body.surface), headers);
            if (body?.action === 'finish' && Object.keys(body).length === 3 && typeof body.id === 'string' && typeof body.answer === 'string')
              return sendJson(res, 200, clientRead.finish(body.id, body.answer), headers);
            if (body?.action === 'cancel' && Object.keys(body).length === 2 && typeof body.id === 'string')
              return sendJson(res, 200, clientRead.cancelById(body.id), headers);
          } catch { return sendJson(res, 200, {ok:false, code:'not-ready'}, headers); }
          return sendJson(res, 400, {error:'invalid_read_check'});
        }
        if (req.method === 'GET' && pathname === '/api/runtime-identity') {
          if (security.isPaused()) return sendJson(res, 423, { error: 'bridge_paused' });
          return sendJson(res, 200, {
            ok: true,
            dataDir: path.resolve(dataDir),
            mode: startupMode,
            profile: openaiProfile,
            pid: process.pid,
            ...(Number.isInteger(options.supervisorPid) && options.supervisorPid > 0 ? { supervisorPid: options.supervisorPid } : {}),
            port: boundPort,
            ...(releaseId ? { releaseId } : {}),
          });
        }
        if (req.method === 'GET' && pathname === '/api/upgrade-readiness') {
          const readiness = typeof options.getUpgradeReadiness === 'function' ? options.getUpgradeReadiness() : null;
          return sendJson(res, 200, {
            ok: true,
            mode: startupMode,
            upgradeBlockers: upgradeBlockers(1),
            paused: security.isPaused(),
            profileHold: readiness?.profileHold ?? null,
            managedCommandMatch: readiness?.managedCommandMatch === true,
            startupRegistrationVerified: readiness?.startupRegistrationVerified === true,
            officialProfileValid: readiness?.officialProfileValid === true,
            tunnelReady: readiness?.tunnelReady === true,
            profile: readiness?.profile ?? openaiProfile,
            tunnelId: readiness?.tunnelId ?? null,
            bindingHash: readiness?.bindingHash ?? null,
          });
        }
        if (req.method === 'GET' && pathname === '/api/status') {
          return sendJson(res, 200, {
            ...buildStatusPayload({ includeSecrets: true, includePreflight: true }),
            upgradeBlockers: upgradeBlockers(1),
            scheduler: resourceCoordinator.getSummary(),
          });
        }
        if (req.method === 'GET' && pathname === '/api/federation') {
          return sendJson(res, 200, {
            ok: true,
            ...upstreamFederation.getStatus(),
          });
        }
        if (pathname === '/api/browser-policy' || pathname.startsWith('/api/browser-policy/')) {
          if (await handleBrowserPolicyRoute(req, res, pathname, '/api/browser-policy', {
            principal: 'local-ui',
            callerScope: 'local-ui',
          })) {
            return;
          }
        }
        if (req.method === 'POST' && pathname === '/api/federation/probe') {
          const headers = { 'Cache-Control': 'no-store' };
          if (security.isPaused()) {
            return sendJson(res, 423, { ok: false, error: 'bridge_paused', code: 'bridge_paused' }, headers);
          }
          let body = {};
          try {
            const raw = await readBody(req, 4096, { destroyOnLimit: false });
            if (raw && raw.trim()) body = JSON.parse(raw);
          } catch (err) {
            if (err?.message === 'payload_too_large') {
              return sendJson(res, 413, { ok: false, error: 'payload_too_large' }, { ...headers, Connection: 'close' });
            }
            return sendJson(res, 400, { ok: false, error: 'invalid_json_body' }, headers);
          }
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return sendJson(res, 400, { ok: false, error: 'invalid_json_body' }, headers);
          }
          const rawUpstreamId = body.upstreamId;
          let upstreamId = '';
          if (rawUpstreamId !== undefined && rawUpstreamId !== null && rawUpstreamId !== '') {
            if (typeof rawUpstreamId !== 'string' || !UPSTREAM_ID_RE.test(rawUpstreamId) || rawUpstreamId.includes('__')) {
              return sendJson(res, 400, { ok: false, error: 'invalid_upstream_id' }, headers);
            }
            upstreamId = rawUpstreamId;
          }
          const started = now();
          const probe = await upstreamFederation.probeUpstreams({ upstreamId });
          const durationMs = Math.max(0, now() - started);
          eventLog.record({
            level: probe.ok ? 'info' : 'warn',
            category: 'mcp',
            code: 'federation.probe',
            message: probe.ok
              ? `Probed ${probe.results.length} upstream MCP(s) (${upstreamId || 'all'}).`
              : `Upstream MCP probe reported error (${upstreamId || 'all'}).`,
            ...(probe.configError ? { detail: sanitizeAuditString(probe.configError, 160) } : {}),
          });
          const probeFailureReason = probe.configError || (!probe.ok ? (probe.results?.find(r => !r?.ok)?.error || '') : '');
          security.recordAudit({
            principal: 'local-ui',
            toolName: 'federation_probe',
            args: { upstreamId: upstreamId || 'all' },
            outcome: probe.ok ? 'ok' : 'error',
            reason: probeFailureReason,
            durationMs,
          });
          return sendJson(res, 200, { ...probe, status: upstreamFederation.getStatus() }, headers);
        }
        if (req.method === 'POST' && pathname === '/api/federation/tunnels/restart') {
          const headers = { 'Cache-Control': 'no-store' };
          if (security.isPaused()) {
            return sendJson(res, 423, { ok: false, error: 'bridge_paused', code: 'bridge_paused' }, headers);
          }
          let body = {};
          try {
            const raw = await readBody(req, 4096, { destroyOnLimit: false });
            if (raw && raw.trim()) body = JSON.parse(raw);
          } catch (err) {
            if (err?.message === 'payload_too_large') {
              return sendJson(res, 413, { ok: false, error: 'payload_too_large' }, { ...headers, Connection: 'close' });
            }
            return sendJson(res, 400, { ok: false, error: 'invalid_json_body' }, headers);
          }
          const rawTunnelId = body?.tunnelId;
          let tunnelId = '';
          if (rawTunnelId !== undefined && rawTunnelId !== null && rawTunnelId !== '') {
            if (typeof rawTunnelId !== 'string' || !/^[a-z][a-z0-9_-]{1,31}$/.test(rawTunnelId)) {
              return sendJson(res, 400, { ok: false, error: 'invalid_tunnel_id' }, headers);
            }
            tunnelId = rawTunnelId;
          }
          const started = now();
          const tunnels = typeof upstreamFederation.restartTunnels === 'function'
            ? await upstreamFederation.restartTunnels({ tunnelId })
            : { ok: false, results: [] };
          const probe = await upstreamFederation.probeUpstreams({});
          const durationMs = Math.max(0, now() - started);
          eventLog.record({
            level: (tunnels.ok && probe.ok) ? 'info' : 'warn',
            category: 'mcp',
            code: 'federation.tunnels_restart',
            message: `SSH tunnel restart ${tunnels.ok ? 'ready' : 'incomplete'} (${tunnelId || 'all'}); probe ${probe.ok ? 'ok' : 'partial'}.`,
          });
          security.recordAudit({
            principal: 'local-ui',
            toolName: 'federation_tunnels_restart',
            args: { tunnelId: tunnelId || 'all' },
            outcome: tunnels.ok ? 'ok' : 'error',
            reason: tunnels.ok ? '' : (tunnels.results?.find(r => !r?.ok)?.error || 'tunnel_restart_failed'),
            durationMs,
          });
          return sendJson(res, 200, { ok: Boolean(tunnels.ok && probe.ok), tunnels, probe, status: upstreamFederation.getStatus() }, headers);
        }
        if (req.method === 'GET' && pathname === '/api/logs') {
          return sendJson(res, 200, {
            ...buildLogsPayload(url.searchParams.get('limit'), {
              level: url.searchParams.get('level') || '',
              category: url.searchParams.get('category') || '',
              taskId: url.searchParams.get('taskId') || '',
            }),
            scheduler: resourceCoordinator.getSummary(),
          });
        }
        if (req.method === 'GET' && pathname === '/api/browser-fleet') {
          const headers = { 'Cache-Control': 'no-store' };
          if (typeof options.getBrowserFleet !== 'function') {
            return sendJson(res, 503, { ok: false, error: 'browser_fleet_unavailable' }, headers);
          }
          try {
            const rawFleet = await options.getBrowserFleet();
            const browsers = Array.isArray(rawFleet?.browsers)
              ? rawFleet.browsers.map(b => ({
                  id: String(b?.id || ''),
                  family: String(b?.family || ''),
                  channel: String(b?.channel || ''),
                  installed: Boolean(b?.installed),
                  extensionDetected: Boolean(b?.extensionDetected),
                  extensionProfiles: Array.isArray(b?.extensionProfiles)
                    ? b.extensionProfiles.slice(0, 8).map(p => String(p))
                    : [],
                  installGuide: String(b?.installGuide || ''),
                }))
              : [];
            const tunnelProfiles = Array.isArray(rawFleet?.tunnelProfiles)
              ? rawFleet.tunnelProfiles.map(tp => ({
                  alias: String(tp?.alias || ''),
                  tunnelId: typeof tp?.tunnelId === 'string' ? tp.tunnelId : null,
                  valid: Boolean(tp?.valid),
                  hasFullMcp: Boolean(tp?.hasFullMcp),
                  paused: Boolean(tp?.paused),
                }))
              : [];
            return sendJson(res, 200, {
              ok: true,
              installedBrowsersCount: Number(rawFleet?.installedBrowsersCount || browsers.filter(b => b.installed).length),
              extensionDetectedCount: Number(rawFleet?.extensionDetectedCount || browsers.filter(b => b.extensionDetected).length),
              pairedTokenCount: Number(rawFleet?.pairedTokenCount || 0),
              maxPairedTokens: 32,
              tunnelProfilesCount: Number(rawFleet?.tunnelProfilesCount || tunnelProfiles.length),
              tunnelProfiles,
              browsers,
            }, headers);
          } catch {
            return sendJson(res, 503, { ok: false, error: 'browser_fleet_unavailable' }, headers);
          }
        }
        if (req.method === 'POST' && pathname === '/api/open-pairing') {
          let reqPayload = {};
          try {
            const raw = await readBody(req, 4096);
            if (raw && raw.trim()) reqPayload = JSON.parse(raw);
          } catch {
            return sendJson(res, 400, { ok: false, error: 'invalid_json_body' });
          }
          const maxUses = Number.isFinite(Number(reqPayload?.maxUses))
            ? Math.max(1, Math.min(16, Math.round(Number(reqPayload.maxUses))))
            : 1;
          const ttlSec = Number.isFinite(Number(reqPayload?.ttlSec))
            ? Math.max(30, Math.min(600, Math.round(Number(reqPayload.ttlSec))))
            : 180;
          const pairCode = crypto.randomBytes(24).toString('base64url');
          writePairCodeFile(dataDir, pairCode, { nowMs: now(), ttlMs: ttlSec * 1000, maxUses });
          eventLog.record({
            level: 'info',
            category: 'pairing',
            code: 'pairing_opened',
            message: `Generated temporary ${ttlSec}s browser pairing code (${maxUses} uses) via local operator console.`,
          });
          return sendJson(res, 200, { ok: true, pairCode, expiresInSec: ttlSec, maxUses });
        }
        if (req.method === 'POST' && pathname === '/api/one-click') {
          let reqPayload = {};
          try {
            const raw = await readBody(req, 65536);
            if (raw && raw.trim()) reqPayload = JSON.parse(raw);
          } catch {
            return sendJson(res, 400, { ok: false, error: 'invalid_json_body' });
          }
          return await executeOneClick(res, reqPayload);
        }
        if (req.method === 'GET' && pathname === '/api/audit') {
          const limit = Number(url.searchParams.get('limit') || 50);
          return sendJson(res, 200, { ok: true, entries: security.getRecentAudit(limit) });
        }
        if (req.method === 'POST' && pathname === '/api/pause') {
          clientRead.cancel();
          security.setPaused(true);
          broadcastToolsListChanged();
          if (typeof options.onPauseChanged === 'function') {
            try { await options.onPauseChanged(true); } catch { /* ignore */ }
          }
          eventLog.record({ level: 'warn', category: 'security', code: 'security_paused', message: 'Kill Switch engaged via local API.' });
          return sendJson(res, 200, { ok: true, paused: true });
        }
        if (req.method === 'POST' && pathname === '/api/resume') {
          security.setPaused(false);
          broadcastToolsListChanged();
          if (typeof options.onPauseChanged === 'function') {
            try { await options.onPauseChanged(false); } catch { /* ignore */ }
          }
          eventLog.record({ level: 'info', category: 'security', code: 'security_resumed', message: 'Kill Switch disengaged via local API.' });
          return sendJson(res, 200, { ok: true, paused: false });
        }
        if (req.method === 'GET' && pathname === '/api/policy') {
          const sec = security.getState();
          return sendJson(res, 200, {
            ok: true,
            paused: sec.paused,
            computerUseEnabled: sec.computerUseEnabled,
            toolApprovalMode: sec.toolApprovalMode,
            configuredToolApprovalMode: sec.configuredToolApprovalMode,
            policyReadFailed: sec.policyReadFailed,
            security: sec,
            capabilities: buildCapabilitiesPayload(sec),
          });
        }
        if (req.method === 'POST' && pathname === '/api/policy') {
          let body = {};
          try {
            const raw = await readBody(req, 16384);
            if (raw && raw.trim()) body = JSON.parse(raw);
          } catch {
            return sendJson(res, 400, { ok: false, error: 'invalid_json_body' });
          }
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return sendJson(res, 400, { ok: false, error: 'invalid_policy_payload' });
          }
          const hasPaused = Object.hasOwn(body, 'paused') && body.paused !== undefined;
          const hasCu = Object.hasOwn(body, 'computerUseEnabled') && body.computerUseEnabled !== undefined;
          const hasMode = Object.hasOwn(body, 'toolApprovalMode') && body.toolApprovalMode !== undefined;
          if ((!hasPaused && !hasCu && !hasMode) ||
              (hasPaused && typeof body.paused !== 'boolean') ||
              (hasCu && typeof body.computerUseEnabled !== 'boolean') ||
              (hasMode && body.toolApprovalMode !== 'auto' && body.toolApprovalMode !== 'strict')) {
            return sendJson(res, 400, { ok: false, error: 'invalid_policy_payload' });
          }
          const prevSec = security.getState();
          if (!prevSec.fullAccess &&
              ((hasCu && body.computerUseEnabled === true) || (hasMode && body.toolApprovalMode === 'auto'))) {
            return sendJson(res, 409, { ok: false, error: 'workspace_scope_only' });
          }
          const prevPaused = prevSec.paused;
          if (hasPaused && body.paused === true) {
            clientRead.cancel();
          }
          const patch = {};
          if (hasPaused) patch.paused = body.paused;
          if (hasCu) patch.computerUseEnabled = body.computerUseEnabled;
          if (hasMode) patch.toolApprovalMode = body.toolApprovalMode;
          const nextSecurity = security.setPolicy(patch);
          if (hasPaused && nextSecurity.paused !== prevPaused && typeof options.onPauseChanged === 'function') {
            try { await options.onPauseChanged(nextSecurity.paused); } catch { /* ignore */ }
          }
          broadcastToolsListChanged();
          eventLog.record({
            level: hasPaused && nextSecurity.paused ? 'warn' : 'info',
            category: 'security',
            code: 'policy_updated',
            message: `Bridge policy updated via local API (paused=${nextSecurity.paused}, computerUse=${nextSecurity.computerUseEnabled}, toolApprovalMode=${nextSecurity.toolApprovalMode}).`,
          });
          return sendJson(res, 200, {
            ok: true,
            paused: nextSecurity.paused,
            computerUseEnabled: nextSecurity.computerUseEnabled,
            toolApprovalMode: nextSecurity.toolApprovalMode,
            configuredToolApprovalMode: nextSecurity.configuredToolApprovalMode,
            policyReadFailed: nextSecurity.policyReadFailed,
            security: nextSecurity,
            capabilities: buildCapabilitiesPayload(nextSecurity),
            layers: buildStatusPayload({ includeSecrets: false }).layers,
          });
        }
        if (req.method === 'POST' && pathname === '/api/public-endpoint') {
          let body = {};
          try {
            const raw = await readBody(req, 16384);
            if (raw && raw.trim()) body = JSON.parse(raw);
          } catch {
            return sendJson(res, 400, { ok: false, error: 'invalid_json_body' });
          }
          return await handlePublicEndpointMutation(res, body, 'local-ui');
        }
        if (req.method === 'POST' && pathname === '/api/revoke-all') {
          clientRead.cancel();
          if (typeof options.onDisablePublicEndpoint === 'function') {
            try { await options.onDisablePublicEndpoint({ clearSecrets: true }); } catch { /* ignore */ }
          }
          applyPublicEndpointState({
            enabled: false,
            status: 'stopped',
            publicUrl: '',
            mcpUrl: '',
            pid: null,
            lastError: '',
            backup: normalizeBackupPayload(null),
          });
          extPairing.revokeAll();
          oauth.revokeAll({ rotateStaticBearer: true });
          sessions.clear();
          closeAllSseStreams();
          security.setPaused(true);
          lastRevokeAt = new Date(now()).toISOString();
          if (typeof options.onPauseChanged === 'function') {
            try { await options.onPauseChanged(true); } catch { /* ignore */ }
          }
          eventLog.record({ level: 'warn', category: 'security', code: 'security_revoked', message: 'Revoked all sessions and engaged Kill Switch via local API.' });
          const revokedStatus = buildStatusPayload({ includeSecrets: false });
          return sendJson(res, 200, {
            ok: true,
            revoked: true,
            paused: true,
            lastRevokeAt,
            revokedSummary: { oauth: true, extensionPairing: true, publicEndpoint: true, killSwitchPaused: true },
            publicEndpoint: revokedStatus.publicEndpoint,
            security: revokedStatus.security,
            capabilities: revokedStatus.capabilities,
            layers: revokedStatus.layers,
          });
        }
        if (req.method === 'POST' && pathname === '/api/scope') {
          let body = {};
          try {
            const raw = await readBody(req, 16384);
            if (raw && raw.trim()) body = JSON.parse(raw);
          } catch {
            return sendJson(res, 400, { ok: false, error: 'invalid_json_body' });
          }
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return sendJson(res, 400, { ok: false, error: 'invalid_scope_payload' });
          }
          const hasCu = Object.hasOwn(body, 'computerUseEnabled') && body.computerUseEnabled !== undefined;
          const hasMode = Object.hasOwn(body, 'toolApprovalMode') && body.toolApprovalMode !== undefined;
          if ((!hasCu && !hasMode) ||
              (hasCu && typeof body.computerUseEnabled !== 'boolean') ||
              (hasMode && body.toolApprovalMode !== 'auto' && body.toolApprovalMode !== 'strict')) {
            return sendJson(res, 400, { ok: false, error: 'invalid_scope_payload' });
          }
          if (!security.getState().fullAccess &&
              ((hasCu && body.computerUseEnabled === true) || (hasMode && body.toolApprovalMode === 'auto'))) {
            return sendJson(res, 409, { ok: false, error: 'workspace_scope_only' });
          }
          const patch = {};
          if (hasCu) patch.computerUseEnabled = body.computerUseEnabled;
          if (hasMode) patch.toolApprovalMode = body.toolApprovalMode;
          const nextSecurity = security.setPolicy(patch);
          broadcastToolsListChanged();
          eventLog.record({
            level: 'info',
            category: 'security',
            code: hasCu ? 'computer_use_toggled' : 'tool_approval_mode_changed',
            message: `Bridge scope updated via local API (computerUse=${nextSecurity.computerUseEnabled}, toolApprovalMode=${nextSecurity.toolApprovalMode}).`,
          });
          return sendJson(res, 200, {
            ok: true,
            toolApprovalMode: nextSecurity.toolApprovalMode,
            security: nextSecurity,
            capabilities: buildCapabilitiesPayload(nextSecurity),
            layers: buildStatusPayload({ includeSecrets: false }).layers,
          });
        }
        if (req.method === 'POST' && pathname === '/api/self-test') {
          let body = {};
          try {
            const raw = await readBody(req, 16384);
            if (raw && raw.trim()) body = JSON.parse(raw);
          } catch {
            return sendJson(res, 400, { ok: false, error: 'invalid_json_body' });
          }
          if (clientRead.pending()) return sendJson(res, 409, {ok:false, error:'client_read_pending'});
          if (selfTestInFlight) {
            return sendJson(res, 409, { ok: false, error: 'self_test_already_running' });
          }
          selfTestInFlight = true;
          try {
            const result = await runBoundedSelfTest(body);
            return sendJson(res, 200, result);
          } finally {
            selfTestInFlight = false;
          }
        }
        if (req.method === 'GET' && pathname === '/api/extension-dir') {
          const target = readExtensionUpdateTarget(dataDir);
          if (!target?.targetDir) {
            return sendJson(res, 200, {
              ok: true,
              registered: false,
              targetDir: null,
              updatedAt: null,
              valid: false,
              installedVersion: null,
              flavor: null,
            });
          }
          const check = validateExtensionInstallDir(target.targetDir, { dataDir });
          return sendJson(res, 200, {
            ok: true,
            registered: true,
            targetDir: target.targetDir,
            updatedAt: target.updatedAt,
            valid: check.ok,
            installedVersion: check.ok ? check.version : null,
            flavor: check.ok ? check.flavor : null,
            ...(check.ok ? {} : { error: check.error }),
          });
        }
        if (req.method === 'POST' && pathname === '/api/extension-dir') {
          let body = {};
          try {
            const raw = await readBody(req, 8192);
            if (raw && raw.trim()) body = JSON.parse(raw);
          } catch {
            return sendJson(res, 400, { ok: false, error: 'invalid_json_body' });
          }
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return sendJson(res, 400, { ok: false, error: 'invalid_extension_dir_payload' });
          }
          if (body.clear === true) {
            writeExtensionUpdateTarget(dataDir, null);
            security.recordAudit({
              principal: 'local-ui',
              toolName: 'extension_dir_clear',
              args: {},
              outcome: 'ok',
              reason: 'cleared',
              durationMs: 0,
            });
            eventLog.record({
              level: 'info',
              category: 'update',
              code: 'extension_dir.cleared',
              message: 'Cleared registered unpacked extension directory.',
            });
            return sendJson(res, 200, { ok: true, registered: false, targetDir: null });
          }
          if (typeof body.targetDir !== 'string' || !body.targetDir.trim()) {
            return sendJson(res, 400, { ok: false, error: 'invalid_target_dir' });
          }
          const check = validateExtensionInstallDir(body.targetDir, { dataDir });
          if (!check.ok) {
            return sendJson(res, 400, { ok: false, error: check.error });
          }
          const saved = writeExtensionUpdateTarget(dataDir, {
            targetDir: check.realDir,
            updatedAt: new Date(now()).toISOString(),
          });
          security.recordAudit({
            principal: 'local-ui',
            toolName: 'extension_dir_set',
            args: { flavor: check.flavor, version: check.version },
            outcome: 'ok',
            reason: 'registered',
            durationMs: 0,
          });
          eventLog.record({
            level: 'info',
            category: 'update',
            code: 'extension_dir.registered',
            message: `Registered unpacked extension directory (${check.flavor} v${check.version}).`,
          });
          return sendJson(res, 200, {
            ok: true,
            registered: true,
            targetDir: saved.targetDir,
            updatedAt: saved.updatedAt,
            installedVersion: check.version,
            flavor: check.flavor,
          });
        }
        if (req.method === 'POST' && pathname === '/api/update-check') {
          if (security.isPaused()) {
            return sendJson(res, 423, { ok: false, error: 'bridge_paused' });
          }
          let body = {};
          try {
            const raw = await readBody(req, 4096);
            if (raw && raw.trim()) body = JSON.parse(raw);
          } catch {
            return sendJson(res, 400, { ok: false, error: 'invalid_json_body' });
          }
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return sendJson(res, 400, { ok: false, error: 'invalid_json_body' });
          }
          const out = await runBoundedUpdateCheck({ force: body.force !== false });
          security.recordAudit({
            principal: 'local-ui',
            toolName: 'update_check',
            args: { force: body.force !== false },
            outcome: out.status === 200 ? 'ok' : 'error',
            reason: out.body?.throttled ? 'throttled' : (out.body?.skipped || 'checked'),
            durationMs: 0,
          });
          eventLog.record({
            level: 'info',
            category: 'update',
            code: 'update_check.completed',
            message: `Update check completed (extensionLatest=${out.body?.extension?.latestVersion || 'unknown'}).`,
          });
          return sendJson(res, out.status, out.body);
        }
        if (req.method === 'POST' && pathname === '/api/rotate-pin') {
          const nextPin = oauth.rotatePin();
          eventLog.record({ level: 'info', category: 'security', code: 'pin_rotated', message: 'Rotated local Operator PIN.' });
          return sendJson(res, 200, { ok: true, operatorPin: nextPin });
        }
        return sendJson(res, 404, { error: 'not_found' });
      }

      if (pathname === '/mcp' && req.headers.origin !== undefined) {
        const origin = req.headers.origin;
        const allowed = origin && (isAllowedLocalUiOrigin(origin, boundPort) ||
          [publicBaseUrl, publicEndpointUrl, backupEndpointUrl].some(base => {
            if (!base) return false;
            try { return origin === new URL(base).origin && origin.startsWith('https://'); }
            catch { return false; }
          }) || extPairing.isAllowedOrigin(origin));
        if (!allowed) {
          eventLog.record({
            level: 'warn',
            category: 'security',
            code: 'mcp.origin_blocked',
            message: 'Rejected /mcp request due to disallowed Origin header.',
            detail: sanitizeAuditString(origin, 100),
          });
          return sendJson(res, 403, {error:'origin_not_allowed'});
        }
      }
      const cors = sendCorsHeaders(req);

      if (req.method === 'OPTIONS') {
        res.writeHead(204, cors);
        res.end();
        return;
      }

      if (pathname === '/healthz') {
        return sendJson(res, 200, { ok: true, status: 'alive', paused: security.isPaused() }, cors);
      }
      if (pathname === '/readyz') {
        return sendJson(res, 200, {
          ok: true,
          bridge: true,
          version: options.version ?? BRIDGE_VERSION,
          ready: true,
          port: boundPort,
          paused: security.isPaused(),
          tools: buildCapabilitiesPayload().activeTools,
          tunnelMode,
          mcpUrl: `${resolvePublicOrigin(req)}/mcp`,
          backupMcpUrl: backupEndpointUrl ? `${backupEndpointUrl}/mcp` : '',
          backupState: publicEndpointState.backup?.state || 'stopped',
        }, cors);
      }

      // OAuth 2.1 Discovery & Authorization Endpoints
      if (req.method === 'GET' && (pathname === '/.well-known/oauth-protected-resource' || pathname === '/.well-known/oauth-protected-resource/mcp')) {
        eventLog.record({ level: 'info', category: 'security', code: 'oauth.http', message: `GET ${pathname} -> 200` });
        return sendJson(res, 200, oauth.getProtectedResourceMetadata(resolvePublicOrigin(req)), cors);
      }
      if (req.method === 'GET' && (
        pathname === '/.well-known/oauth-authorization-server'
        || pathname === '/.well-known/oauth-authorization-server/mcp'
        || pathname === '/.well-known/openid-configuration'
        || pathname === '/.well-known/openid-configuration/mcp'
      )) {
        eventLog.record({ level: 'info', category: 'security', code: 'oauth.http', message: `GET ${pathname} -> 200` });
        return sendJson(res, 200, oauth.getAuthorizationServerMetadata(resolvePublicOrigin(req)), cors);
      }
      if (req.method === 'POST' && pathname === '/oauth/register') {
        let body;
        try { body = JSON.parse(await readBody(req, 65536)); }
        catch {
          eventLog.record({ level: 'info', category: 'security', code: 'oauth.http', message: `POST ${pathname} -> 400` });
          return sendJson(res, 400, { error: 'invalid_client_metadata' }, cors);
        }
        const out = oauth.handleRegister(body);
        eventLog.record({ level: 'info', category: 'security', code: 'oauth.http', message: `POST ${pathname} -> ${out.status}` });
        return sendJson(res, out.status, out.body, cors);
      }
      if (req.method === 'GET' && pathname === '/oauth/authorize') {
        const out = oauth.renderAuthorizeGet(url.searchParams);
        eventLog.record({ level: 'info', category: 'security', code: 'oauth.http', message: `GET ${pathname} -> ${out.status}` });
        res.writeHead(out.status, {
          'Content-Type': out.contentType,
          'Cache-Control': 'no-store',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
          'X-Frame-Options': 'DENY',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(out.body);
        return;
      }
      if (req.method === 'POST' && pathname === '/oauth/authorize') {
        const raw = await readBody(req, 65536);
        const out = oauth.handleAuthorizePost(new URLSearchParams(raw), resolvePublicOrigin(req));
        eventLog.record({ level: 'info', category: 'security', code: 'oauth.http', message: `POST ${pathname} -> ${out.status}` });
        if (out.status === 302) {
          res.writeHead(302, {
            Location: out.location,
            'Cache-Control': 'no-store',
            'X-Frame-Options': 'DENY',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end();
          return;
        }
        eventLog.record({ level: 'warn', category: 'security', code: 'oauth.authorize_rejected', message: `OAuth authorization submission rejected (HTTP ${out.status}).` });
        res.writeHead(out.status, {
          'Content-Type': out.contentType || 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
          'X-Frame-Options': 'DENY',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(out.body);
        return;
      }
      if (req.method === 'POST' && pathname === '/oauth/token') {
        const raw = await readBody(req, 65536);
        const contentType = String(req.headers['content-type'] || '').toLowerCase();
        let params;
        if (contentType.includes('application/json')) {
          try {
            const obj = JSON.parse(raw);
            params = new URLSearchParams(Object.entries(obj || {}).map(([k, v]) => [k, String(v ?? '')]));
          } catch {
            eventLog.record({ level: 'info', category: 'security', code: 'oauth.http', message: `POST ${pathname} -> 400` });
            return sendJson(res, 400, { error: 'invalid_request' }, cors);
          }
        } else {
          params = new URLSearchParams(raw);
        }
        const out = oauth.handleToken(params, req.headers.authorization || '');
        eventLog.record({
          level: 'info',
          category: 'security',
          code: 'oauth.http',
          message: `POST ${pathname} -> ${out.status}`,
          detail: `grant=${sanitizeAuditString(params.get('grant_type') || '', 32)} scope=${sanitizeAuditString(out.body?.scope || '', 48)}`,
        });
        if (out.status >= 400) {
          eventLog.record({ level: 'warn', category: 'security', code: 'oauth.token_error', message: `OAuth token request failed (${out.status}): ${sanitizeAuditString(out.body?.error || 'invalid_grant', 48)}` });
        }
        return sendJson(res, out.status, out.body, cors);
      }
      if (req.method === 'POST' && pathname === '/oauth/revoke') {
        const raw = await readBody(req, 65536);
        const out = oauth.handleRevoke(new URLSearchParams(raw));
        eventLog.record({ level: 'info', category: 'security', code: 'oauth.http', message: `POST ${pathname} -> ${out.status}` });
        return sendJson(res, out.status, out.body, cors);
      }

      // Streamable HTTP for both handshake-based and per-request clients.
      if (pathname === '/mcp') {
        if (req.method === 'POST') return await handleMcpPost(req, res);
        if (req.method === 'DELETE') {
          const auth = verifyMcpBearer(req.headers.authorization);
          if (!auth.ok) return sendJson(res, 401, { error: 'unauthorized' }, cors);
          const sid = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'].trim() : '';
          if (sid) sessions.delete(sid);
          res.writeHead(204, cors);
          res.end();
          return;
        }
        if (req.method === 'GET') {
          const auth = verifyMcpBearer(req.headers.authorization);
          if (!auth.ok) {
            const origin = resolvePublicOrigin(req);
            const hdrNames = Object.keys(req.headers || {}).map(h => h.toLowerCase()).sort().join(',');
            const ua = sanitizeAuditString(String(req.headers['user-agent'] || '').slice(0, 32), 32);
            eventLog.record({
              level: 'warn',
              category: 'security',
              code: 'mcp.unauthorized',
              message: 'Rejected /mcp request without valid Bearer/OAuth token.',
              detail: `method=GET reason=${auth.reason || 'unauthorized'} hdrs=${hdrNames}${ua ? ` ua=${ua}` : ''}`,
            });
            return sendJson(res, 401, { error: 'unauthorized' }, {
              ...cors,
              'WWW-Authenticate': `Bearer realm="agent-continue-bridge", resource_metadata="${origin}/.well-known/oauth-protected-resource", scope="mcp:tools"`,
            });
          }
          const accept = String(req.headers.accept || '');
          if (!accept.includes('text/event-stream')) {
            eventLog.record({
              level: 'warn',
              category: 'mcp',
              code: 'mcp.method_405',
              message: `${req.method} /mcp -> 405`,
              detail: `accept=${sanitizeAuditString(accept, 64)}`,
            });
            return sendJson(res, 405, { error: 'method_not_allowed' }, { ...cors, Allow: 'POST, DELETE, OPTIONS' });
          }
          eventLog.record({
            level: 'info',
            category: 'mcp',
            code: 'mcp.sse_open',
            message: `Opened GET /mcp SSE stream (${sanitizeAuditString(auth.principal, 48)}).`,
          });
          res.writeHead(200, {
            ...cors,
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            'Connection': 'keep-alive',
          });
          res.write(': connected\n\n');
          const streamEntry = { res, timer: null };
          const cleanupStream = () => {
            if (streamEntry.timer) {
              clearInterval(streamEntry.timer);
              streamEntry.timer = null;
            }
            activeSseStreams.delete(streamEntry);
          };
          streamEntry.timer = setInterval(() => {
            if (res.writableEnded || res.destroyed) {
              cleanupStream();
              return;
            }
            try {
              res.write(': keepalive\n\n');
            } catch {
              cleanupStream();
            }
          }, 15000);
          streamEntry.timer.unref?.();
          activeSseStreams.add(streamEntry);
          req.once('close', cleanupStream);
          req.once('error', cleanupStream);
          res.once('close', cleanupStream);
          res.once('error', cleanupStream);
          return;
        }
        eventLog.record({
          level: 'warn',
          category: 'mcp',
          code: 'mcp.method_405',
          message: `${req.method} /mcp -> 405`,
          detail: `accept=${sanitizeAuditString(String(req.headers.accept || ''), 64)}`,
        });
        return sendJson(res, 405, { error: 'method_not_allowed' }, { ...cors, Allow: 'GET, POST, DELETE, OPTIONS' });
      }

      // Non-API fallback
      eventLog.record({
        level: 'info',
        category: 'mcp',
        code: 'http.not_found',
        message: `${req.method} ${sanitizeAuditString(pathname, 80)} -> 404`,
      });
      return sendJson(res, 404, { error: 'not_found' }, cors);
    } catch (err) {
      const cleanErr = sanitizeAuditString(err?.stack || err?.message || err, 200) || 'internal_error';
      appendSanitizedDaemonLog(dataDir, 'ERROR', `HTTP server error: ${cleanErr}`);
      try {
        eventLog.record({ level: 'error', category: 'daemon', code: 'http.internal_error', message: cleanErr });
      } catch { /* ignore */ }
      if (!res.headersSent) sendJson(res, 500, { error: 'internal_error' });
    } finally {
      activeHandlers--;
    }
  });
  // A disconnected client can leave work running; a partial request has no handler yet.
  server.on('connection', socket => {
    connectedSockets++;
    socket.once('close', () => { connectedSockets--; });
  });

  return {
    server,
    oauth,
    security,
    eventLog,
    mcpRuntime,
    upstreamFederation,
    pairing: extPairing,
    localControlToken,
    localTokenFile,
    setTunnelInfo({ mode, baseUrl, detail } = {}) {
      if (typeof mode === 'string') tunnelMode = mode;
      if (typeof baseUrl === 'string') publicBaseUrl = baseUrl.replace(/\/+$/, '');
      if (typeof detail === 'string') tunnelDetail = sanitizeAuditString(detail, 240);
    },
    setPublicEndpoint(nextState) {
      applyPublicEndpointState(nextState);
    },
    async start() {
      const requestedPort = Number(port);
      const fixed = Number.isInteger(requestedPort) && requestedPort > 0;
      const pinned = fixed && options.requireExactPort === true;
      // Keep the daemon fence while waiting, well inside the launcher's 10s readiness deadline.
      const retryDelays = [250, 500, 1000, 2000];
      const maxAttempts = pinned ? retryDelays.length + 1 : fixed ? 11 : 1;
      let attempt = 0;
      while (attempt < maxAttempts) {
        const candidatePort = fixed && !pinned ? requestedPort + attempt : port;
        const bound = await new Promise((resolve, reject) => {
          const onError = (err) => {
            server.off('listening', onListening);
            if (err && (err.code === 'EADDRINUSE' || (!pinned && err.code === 'EACCES')) && attempt < maxAttempts - 1) {
              resolve(false);
            } else {
              reject(err);
            }
          };
          const onListening = () => {
            server.off('error', onError);
            const addr = server.address();
            if (addr && typeof addr === 'object') boundPort = addr.port;
            resolve(true);
          };
          server.once('error', onError);
          server.once('listening', onListening);
          server.listen(candidatePort, host);
        });
        if (bound) {
          startEventLoopLagTracker();
          void upstreamFederation.startTunnels?.();
          if (deferLocalTokenWrite) {
            writeLocalControlTokenAtomic();
          }
          return { host, port: boundPort, localControlToken };
        }
        if (pinned) await new Promise(resolve => setTimeout(resolve, retryDelays[attempt]));
        attempt += 1;
      }
      throw new Error('bridge_port_exhausted');
    },
    async stopForUpgradeIfIdle(verifyBinding = null) {
      if (typeof verifyBinding === 'function' && verifyBinding() !== true) return false;
      // No await between the last activity check and closing admission.
      if (upgradeBlockers().some(reason => reason !== 'sessions')) return false;
      expireIdleSessions();
      if (sessions.size) return false;
      await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
      await upstreamFederation.stopTunnels?.();
      stopEventLoopLagTracker();
      return true;
    },
    async stop() {
      stopEventLoopLagTracker();
      clientRead.cancel();
      closeAllSseStreams();
      await upstreamFederation.stopTunnels?.();
      mcpRuntime.cleanupAllChildren();
      await new Promise(resolve => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
      });
    },
    openAdmission() { admissionOpen = true; },
    closeAdmission() { admissionOpen = false; },
    isAdmissionOpen() { return admissionOpen; },
    getPort: () => boundPort,
  };
}
