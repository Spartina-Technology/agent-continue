import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { TASK_ID_RE, sanitizeAuditString } from './mcp-security.mjs';

export const UPSTREAM_MCPS_FILENAME = 'upstream-mcps.json';
export const UPSTREAM_ID_RE = /^[a-z][a-z0-9_]{1,23}$/;

const ENV_VAR_RE = /^[A-Z][A-Z0-9_]{2,63}$/;
const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_UPSTREAM_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_CONCURRENCY_WAITERS = 64;
const MAX_TOOL_LIST_PAGES = 10;
const MCP_CLIENT_INFO = Object.freeze({ name: 'agent-continue-bridge', version: '5.16.0' });
const DEFAULT_PROTOCOL_VERSION = '2025-11-25';

function createFedError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sanitizePlainJson(value, depth = 0) {
  if (depth > 16) return null;
  if (value === null) return null;
  const kind = typeof value;
  if (kind === 'string' || kind === 'boolean') return value;
  if (kind === 'number') return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) {
    return value.map(item => sanitizePlainJson(item, depth + 1));
  }
  if (kind === 'object') {
    const out = {};
    for (const key of Object.keys(value)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      const clean = sanitizePlainJson(value[key], depth + 1);
      if (clean !== undefined) out[key] = clean;
    }
    return out;
  }
  return undefined;
}

function clampInt(raw, min, max, fallback) {
  if (raw === undefined || raw === null) return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(num)));
}

function parseIpv4Octets(ipStr) {
  if (net.isIPv4(ipStr) !== true) return null;
  const parts = ipStr.split('.').map(n => Number(n));
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return parts;
}

function parseIpv6Groups(rawIp) {
  if (typeof rawIp !== 'string' || !rawIp || rawIp.includes('%')) return null;
  let ip = rawIp.toLowerCase();
  if (ip.includes('.')) {
    const lastColon = ip.lastIndexOf(':');
    if (lastColon < 0) return null;
    const v4Part = ip.slice(lastColon + 1);
    const octets = parseIpv4Octets(v4Part);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const doubleColonParts = ip.split('::');
  if (doubleColonParts.length > 2) return null;
  let left = [];
  let right = [];
  if (doubleColonParts.length === 2) {
    left = doubleColonParts[0] ? doubleColonParts[0].split(':') : [];
    right = doubleColonParts[1] ? doubleColonParts[1].split(':') : [];
    if (left.length + right.length >= 8) return null;
  } else {
    left = ip.split(':');
    if (left.length !== 8) return null;
  }
  const zerosNeeded = 8 - (left.length + right.length);
  const all = [...left, ...new Array(zerosNeeded).fill('0'), ...right];
  if (all.length !== 8) return null;
  const groups = new Uint16Array(8);
  for (let i = 0; i < 8; i++) {
    if (!/^[0-9a-f]{1,4}$/.test(all[i])) return null;
    groups[i] = Number.parseInt(all[i], 16);
  }
  return groups;
}

function classifyIpv4Octets(octets) {
  const [b0, b1] = octets;
  // Unspecified 0.0.0.0/8
  if (b0 === 0) return { kind: 'blocked', code: 'ssrf_unspecified_blocked', reason: 'Unspecified IPv4 range 0.0.0.0/8 is blocked.' };
  // Cloud metadata / link-local 169.254.0.0/16
  if (b0 === 169 && b1 === 254) return { kind: 'blocked', code: 'ssrf_metadata_blocked', reason: 'Link-local / cloud metadata range 169.254.0.0/16 is blocked.' };
  // Multicast 224.0.0.0/4 & Reserved/Broadcast 240.0.0.0/4
  if (b0 >= 224 && b0 <= 239) return { kind: 'blocked', code: 'ssrf_multicast_blocked', reason: 'Multicast IPv4 range 224.0.0.0/4 is blocked.' };
  if (b0 >= 240) return { kind: 'blocked', code: 'ssrf_reserved_blocked', reason: 'Reserved/broadcast IPv4 range 240.0.0.0/4 is blocked.' };
  // Loopback 127.0.0.0/8
  if (b0 === 127) return { kind: 'local', category: 'loopback' };
  // RFC 1918 LAN: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16
  if (b0 === 10) return { kind: 'local', category: 'lan' };
  if (b0 === 172 && b1 >= 16 && b1 <= 31) return { kind: 'local', category: 'lan' };
  if (b0 === 192 && b1 === 168) return { kind: 'local', category: 'lan' };
  // CGNAT / Tailscale tailnet: 100.64.0.0/10
  if (b0 === 100 && b1 >= 64 && b1 <= 127) return { kind: 'local', category: 'cgnat' };
  return { kind: 'public', category: 'public' };
}

function classifyIpAddress(rawIp) {
  const ip = typeof rawIp === 'string' ? rawIp.trim() : '';
  const v4 = parseIpv4Octets(ip);
  if (v4) return classifyIpv4Octets(v4);

  const g = parseIpv6Groups(ip);
  if (!g) return { kind: 'blocked', code: 'invalid_ip_address', reason: 'Unrecognized IP address literal.' };

  // :: unspecified
  if (g.every(v => v === 0)) {
    return { kind: 'blocked', code: 'ssrf_unspecified_blocked', reason: 'Unspecified IPv6 address :: is blocked.' };
  }
  // ::1 loopback
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 1) {
    return { kind: 'local', category: 'loopback' };
  }
  // IPv4-mapped ::ffff:0:0/96 or IPv4-compatible ::/96
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && (g[5] === 0xffff || g[5] === 0)) {
    const embedded = [g[6] >>> 8, g[6] & 0xff, g[7] >>> 8, g[7] & 0xff];
    return classifyIpv4Octets(embedded);
  }
  // NAT64 64:ff9b::/96 (also block private/metadata embedded IPv4)
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    const embedded = [g[6] >>> 8, g[6] & 0xff, g[7] >>> 8, g[7] & 0xff];
    const cls = classifyIpv4Octets(embedded);
    return cls.kind === 'public' ? cls : { kind: 'blocked', code: cls.code || 'ssrf_nat64_blocked', reason: 'NAT64 embedded private/blocked IPv4 is blocked.' };
  }
  // Link-local fe80::/10
  if ((g[0] & 0xffc0) === 0xfe80) {
    return { kind: 'blocked', code: 'ssrf_metadata_blocked', reason: 'Link-local IPv6 range fe80::/10 is blocked.' };
  }
  // AWS IPv6 metadata fd00:ec2::254 (and fd00:ec2::/32)
  if (g[0] === 0xfd00 && g[1] === 0x0ec2) {
    return { kind: 'blocked', code: 'ssrf_metadata_blocked', reason: 'AWS IPv6 metadata range fd00:ec2::/32 is blocked.' };
  }
  // Multicast ff00::/8
  if ((g[0] & 0xff00) === 0xff00) {
    return { kind: 'blocked', code: 'ssrf_multicast_blocked', reason: 'Multicast IPv6 range ff00::/8 is blocked.' };
  }
  // Other ULA fc00::/7 not explicitly allowlisted
  if ((g[0] & 0xfe00) === 0xfc00) {
    return { kind: 'blocked', code: 'ssrf_ula_blocked', reason: 'Non-allowlisted IPv6 ULA range fc00::/7 is blocked.' };
  }
  return { kind: 'public', category: 'public' };
}

function parseRawUrlSync(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim() || rawUrl.length > 2048 || /[\x00-\x1f\x7f]/.test(rawUrl)) {
    return { ok: false, code: 'invalid_url', error: 'Upstream URL must be a non-empty string without control characters.' };
  }
  const trimmed = rawUrl.trim();
  const schemeEnd = trimmed.indexOf('://');
  if (schemeEnd > 0) {
    const afterScheme = trimmed.slice(schemeEnd + 3);
    const authority = afterScheme.split(/[/?#]/, 1)[0];
    if (authority.includes('@')) {
      return { ok: false, code: 'credentials_in_url', error: 'Embedded username/password credentials in upstream URL are rejected.' };
    }
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, code: 'invalid_url', error: 'Invalid upstream endpoint URL.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, code: 'unsupported_protocol', error: 'Only http: and https: upstream URLs are supported.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, code: 'credentials_in_url', error: 'Embedded username/password credentials in upstream URL are rejected.' };
  }
  let host = parsed.hostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (!host || host.includes('%') || /\s/.test(host)) {
    return { ok: false, code: 'empty_host', error: 'Upstream URL has an empty or invalid hostname.' };
  }
  parsed.hash = '';
  const endpointOrigin = `${parsed.protocol}//${parsed.host}`;
  return {
    ok: true,
    url: parsed.toString(),
    origin: endpointOrigin,
    endpointOrigin,
    protocol: parsed.protocol,
    hostname: host,
    port: parsed.port || '',
  };
}

function isBlockedMetadataHostname(hostname) {
  return hostname === 'metadata.google.internal'
    || hostname === 'metadata.goog'
    || hostname === 'instance-data'
    || (hostname.startsWith('metadata.') && hostname.endsWith('.internal'));
}

function validateIpClassForProtocol(cls, protocol, allowPublicHttps) {
  if (cls.kind === 'blocked') {
    return { ok: false, code: cls.code, error: cls.reason };
  }
  if (cls.kind === 'public') {
    if (allowPublicHttps === true && protocol === 'https:') {
      return { ok: true };
    }
    return {
      ok: false,
      code: 'ssrf_public_host_blocked',
      error: 'Public upstream hosts are blocked unless allowPublicHttps is true and protocol is https:.',
    };
  }
  return { ok: true };
}

export async function validateUpstreamEndpoint(rawUrl, options = {}) {
  const parsed = parseRawUrlSync(rawUrl);
  if (!parsed.ok) return parsed;

  const allowPublicHttps = options.allowPublicHttps === true;
  const lookupImpl = typeof options.lookupImpl === 'function'
    ? options.lookupImpl
    : ((hostname, opts) => dns.promises.lookup(hostname, opts));

  const { hostname, protocol } = parsed;
  if (isBlockedMetadataHostname(hostname)) {
    return { ok: false, code: 'ssrf_metadata_blocked', error: 'Cloud metadata hostname is blocked.' };
  }

  if (net.isIP(hostname) !== 0) {
    const cls = classifyIpAddress(hostname);
    const verdict = validateIpClassForProtocol(cls, protocol, allowPublicHttps);
    if (!verdict.ok) return verdict;
    return { ...parsed, addresses: [hostname], isLocalOrLan: cls.kind === 'local' };
  }

  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    return { ...parsed, addresses: ['127.0.0.1'], isLocalOrLan: true };
  }

  let resolved;
  try {
    resolved = await lookupImpl(hostname, { all: true });
  } catch (err) {
    return {
      ok: false,
      code: 'dns_lookup_failed',
      error: sanitizeAuditString(`DNS lookup failed: ${err?.code || err?.message || 'error'}`, 160),
    };
  }

  const entries = Array.isArray(resolved) ? resolved : (resolved ? [resolved] : []);
  const addresses = [];
  for (const item of entries) {
    const addr = typeof item === 'string' ? item.trim() : (typeof item?.address === 'string' ? item.address.trim() : '');
    if (addr) addresses.push(addr);
  }
  if (addresses.length === 0) {
    return { ok: false, code: 'dns_lookup_empty', error: 'DNS lookup returned no IP addresses.' };
  }

  let allLocal = true;
  for (const addr of addresses) {
    const cls = classifyIpAddress(addr);
    const verdict = validateIpClassForProtocol(cls, protocol, allowPublicHttps);
    if (!verdict.ok) return verdict;
    if (cls.kind !== 'local') allLocal = false;
  }

  return { ...parsed, addresses, isLocalOrLan: allLocal };
}

export function parseFederatedToolName(name) {
  if (typeof name !== 'string' || !name) return null;
  const idx = name.indexOf('__');
  if (idx <= 0) return null;
  const upstreamId = name.slice(0, idx);
  const toolName = name.slice(idx + 2);
  if (!UPSTREAM_ID_RE.test(upstreamId) || upstreamId.includes('__')) return null;
  if (!toolName || toolName.length > 128 || /[\s\x00-\x1f\x7f]/.test(toolName)) return null;
  return { upstreamId, toolName };
}

function parseSseFrames(rawText) {
  const normalized = String(rawText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = normalized.split(/\n\n+/);
  const messages = [];
  for (const block of blocks) {
    if (!block.trim()) continue;
    const dataLines = [];
    for (const line of block.split('\n')) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('data:')) {
        dataLines.push(line.startsWith('data: ') ? line.slice(6) : line.slice(5));
      }
    }
    if (dataLines.length === 0) continue;
    const payload = dataLines.join('\n').trim();
    if (!payload || payload === '[DONE]') continue;
    const parsed = JSON.parse(payload);
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (isPlainObject(item)) messages.push(item);
      }
    } else if (isPlainObject(parsed)) {
      messages.push(parsed);
    }
  }
  return messages;
}

function pickJsonRpcReply(messages, expectedId) {
  for (const msg of messages) {
    if (!isPlainObject(msg)) continue;
    if (msg.id === expectedId && (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error'))) {
      return msg;
    }
  }
  return null;
}

function parseAuthConfig(rawAuth) {
  if (rawAuth === undefined || rawAuth === null) {
    return { ok: true, auth: { type: 'none' } };
  }
  if (!isPlainObject(rawAuth)) {
    return { ok: false, error: 'auth must be an object.' };
  }
  for (const forbidden of ['token', 'secret', 'value', 'apiKey', 'api_key', 'password', 'bearer']) {
    if (Object.hasOwn(rawAuth, forbidden)) {
      return { ok: false, error: `Inline credential field '${forbidden}' is not allowed; use bearer_env.` };
    }
  }
  const type = rawAuth.type;
  if (type === 'none') {
    return { ok: true, auth: { type: 'none' } };
  }
  if (type === 'bearer_env') {
    const envVar = typeof rawAuth.envVar === 'string' ? rawAuth.envVar.trim() : '';
    if (!ENV_VAR_RE.test(envVar)) {
      return { ok: false, error: 'bearer_env requires envVar matching ^[A-Z][A-Z0-9_]{2,63}$.' };
    }
    return { ok: true, auth: { type: 'bearer_env', envVar } };
  }
  return { ok: false, error: `Unsupported auth type '${sanitizeAuditString(type, 32)}'.` };
}

function normalizeUpstreamConfig(entry) {
  if (!isPlainObject(entry)) {
    return { ok: false, configError: 'Each upstream entry must be a JSON object.' };
  }
  const id = typeof entry.id === 'string' ? entry.id.trim() : '';
  if (!UPSTREAM_ID_RE.test(id) || id.includes('__')) {
    return { ok: false, configError: `Invalid upstream id '${sanitizeAuditString(id, 32)}'.` };
  }
  const description = sanitizeAuditString(entry.description || '', 160);
  const enabled = entry.enabled === true;
  const rawUrl = typeof entry.url === 'string' ? entry.url : (typeof entry.endpoint === 'string' ? entry.endpoint : '');
  const allowPublicHttps = entry.allowPublicHttps === true;
  const parsedUrl = parseRawUrlSync(rawUrl);

  let endpointOrigin = parsedUrl.ok ? parsedUrl.endpointOrigin : '';
  let configInvalidReason = null;

  if (!parsedUrl.ok) {
    configInvalidReason = `${parsedUrl.code}: ${parsedUrl.error}`;
  } else if (isBlockedMetadataHostname(parsedUrl.hostname)) {
    configInvalidReason = 'ssrf_metadata_blocked: Cloud metadata hostname is blocked.';
  } else if (net.isIP(parsedUrl.hostname) !== 0) {
    const cls = classifyIpAddress(parsedUrl.hostname);
    const verdict = validateIpClassForProtocol(cls, parsedUrl.protocol, allowPublicHttps);
    if (!verdict.ok) configInvalidReason = `${verdict.code}: ${verdict.error}`;
  }

  const authCheck = parseAuthConfig(entry.auth);
  if (!authCheck.ok && !configInvalidReason) {
    configInvalidReason = `invalid_auth: ${authCheck.error}`;
  }

  const readOnlyTools = new Set(
    Array.isArray(entry.readOnlyTools)
      ? entry.readOnlyTools.filter(t => typeof t === 'string' && t.trim() && t.length <= 128).map(t => t.trim())
      : [],
  );

  const maxConcurrent = clampInt(entry.maxConcurrent, 1, 16, 2);
  const connectTimeoutMs = clampInt(entry.connectTimeoutMs, 200, 15000, 3000);
  const requestTimeoutMs = clampInt(entry.requestTimeoutMs, 1000, 300000, 60000);
  const cb = isPlainObject(entry.circuitBreaker) ? entry.circuitBreaker : {};
  const failureThreshold = clampInt(entry.failureThreshold ?? cb.failureThreshold, 1, 50, 3);
  const cooldownMs = clampInt(entry.cooldownMs ?? cb.cooldownMs, 1000, 600000, 30000);

  const signature = JSON.stringify({
    url: parsedUrl.ok ? parsedUrl.url : '',
    allowPublicHttps,
    auth: authCheck.ok ? authCheck.auth : null,
    readOnlyTools: [...readOnlyTools].sort(),
    maxConcurrent,
    connectTimeoutMs,
    requestTimeoutMs,
    failureThreshold,
    cooldownMs,
    enabled,
    configInvalidReason,
  });

  return {
    ok: true,
    config: {
      id,
      description,
      enabled,
      url: parsedUrl.ok ? parsedUrl.url : '',
      endpointOrigin,
      allowPublicHttps,
      auth: authCheck.ok ? authCheck.auth : { type: 'none' },
      readOnlyTools,
      maxConcurrent,
      connectTimeoutMs,
      requestTimeoutMs,
      failureThreshold,
      cooldownMs,
      configInvalidReason,
      signature,
    },
  };
}

function copyToolDefinition(upstreamId, upstreamConfig, rawTool) {
  if (!isPlainObject(rawTool) || typeof rawTool.name !== 'string') return null;
  const toolName = rawTool.name.trim();
  if (!toolName || toolName.length > 128 || /[\s\x00-\x1f\x7f]/.test(toolName)) return null;
  if (toolName === '__proto__' || toolName === 'constructor' || toolName === 'prototype') return null;
  const namespacedName = `${upstreamId}__${toolName}`;

  const rawSchema = isPlainObject(rawTool.inputSchema) ? rawTool.inputSchema : { type: 'object', properties: {} };
  const upstreamHasTaskIdProp = Boolean(
    isPlainObject(rawSchema.properties) && Object.hasOwn(rawSchema.properties, 'taskId'),
  );
  const schema = sanitizePlainJson(rawSchema) || { type: 'object', properties: {} };
  if (typeof schema.type !== 'string') schema.type = 'object';
  if (!isPlainObject(schema.properties)) schema.properties = {};
  if (!Object.hasOwn(schema.properties, 'taskId')) {
    schema.properties.taskId = {
      type: 'string',
      description: 'Optional Bridge task correlation identifier.',
    };
  }

  const upstreamReadOnlyHint = rawTool?.annotations?.readOnlyHint === true;
  const operatorReadOnly = upstreamConfig.readOnlyTools.has(toolName);
  const isReadOnly = upstreamReadOnlyHint && operatorReadOnly;

  return {
    namespacedName,
    upstreamToolName: toolName,
    upstreamHasTaskIdProp,
    upstreamReadOnlyHint,
    isReadOnly,
    definition: {
      name: namespacedName,
      description: sanitizeAuditString(rawTool.description || '', 500),
      inputSchema: schema,
      annotations: {
        title: namespacedName,
        readOnlyHint: isReadOnly,
        destructiveHint: !isReadOnly,
        idempotentHint: isReadOnly,
        openWorldHint: true,
      },
    },
  };
}

export function createUpstreamMcpFederation({
  dataDir,
  env = process.env,
  eventLog = null,
  fetchImpl = globalThis.fetch,
  lookupImpl,
  now = () => Date.now(),
} = {}) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new Error('federation_data_dir_required');
  }
  const configPath = path.join(dataDir, UPSTREAM_MCPS_FILENAME);

  let configPresent = false;
  let configError = null;
  let cachedStatKey = '';
  let upstreamOrder = [];
  const stateById = new Map();
  let nextRpcId = 1;

  function createRuntimeState(cfg) {
    return {
      id: cfg.id,
      config: cfg,
      sessionId: null,
      negotiatedProtocolVersion: null,
      initialized: false,
      initPromise: null,
      toolsLoaded: false,
      tools: [],
      toolMap: new Map(),
      inFlight: 0,
      waiters: [],
      circuitState: 'closed',
      consecutiveFailures: 0,
      openedAt: 0,
      halfOpenProbeInFlight: false,
      lastError: cfg.configInvalidReason ? sanitizeAuditString(cfg.configInvalidReason, 160) : null,
    };
  }

  function clearConfig(present, errorMsg = null) {
    configPresent = present;
    configError = errorMsg ? sanitizeAuditString(errorMsg, 180) : null;
    upstreamOrder = [];
    stateById.clear();
  }

  function reloadConfig() {
    let st;
    try {
      st = fs.lstatSync(configPath);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        cachedStatKey = 'ENOENT';
        if (configPresent || configError || stateById.size > 0) {
          clearConfig(false, null);
        }
        return;
      }
      cachedStatKey = '';
      clearConfig(true, `Failed to stat ${UPSTREAM_MCPS_FILENAME}: ${err?.code || 'error'}`);
      return;
    }

    if (st.isSymbolicLink() || !st.isFile()) {
      cachedStatKey = '';
      clearConfig(true, 'upstream_config_symlink_rejected: upstream-mcps.json must be a regular non-symlink file.');
      return;
    }
    if (st.size > MAX_CONFIG_BYTES) {
      cachedStatKey = '';
      clearConfig(true, 'upstream_config_too_large: upstream-mcps.json exceeds 1 MB limit.');
      return;
    }

    const statKey = `${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
    if (statKey === cachedStatKey) return;

    let rawText;
    let parsed;
    try {
      rawText = fs.readFileSync(configPath, 'utf8');
      parsed = JSON.parse(rawText);
    } catch (err) {
      cachedStatKey = statKey;
      clearConfig(true, `invalid_json: ${err?.message || 'Malformed upstream-mcps.json'}`);
      return;
    }

    if (!isPlainObject(parsed) || !Array.isArray(parsed.upstreams)) {
      cachedStatKey = statKey;
      clearConfig(true, 'invalid_schema: Expected JSON object with an upstreams array.');
      return;
    }

    const seenIds = new Set();
    const nextConfigs = [];
    let nextConfigError = null;

    for (const rawEntry of parsed.upstreams) {
      const normalized = normalizeUpstreamConfig(rawEntry);
      if (!normalized.ok) {
        nextConfigError = normalized.configError;
        continue;
      }
      const cfg = normalized.config;
      if (seenIds.has(cfg.id)) {
        nextConfigError = `duplicate_upstream_id: Duplicate upstream id '${cfg.id}'.`;
        continue;
      }
      seenIds.add(cfg.id);
      nextConfigs.push(cfg);
    }

    if (nextConfigError) {
      cachedStatKey = statKey;
      clearConfig(true, nextConfigError);
      return;
    }

    cachedStatKey = statKey;
    configPresent = true;
    configError = null;

    const nextIds = new Set(nextConfigs.map(c => c.id));
    for (const existingId of [...stateById.keys()]) {
      if (!nextIds.has(existingId)) {
        stateById.delete(existingId);
      }
    }

    upstreamOrder = nextConfigs.map(c => c.id);
    for (const cfg of nextConfigs) {
      const existing = stateById.get(cfg.id);
      if (!existing || existing.config.signature !== cfg.signature) {
        stateById.set(cfg.id, createRuntimeState(cfg));
      } else {
        existing.config = cfg;
      }
    }
  }

  function effectiveCircuitState(upState) {
    if (!upState.config.enabled) return 'disabled';
    if (upState.config.configInvalidReason) return 'invalid';
    if (upState.circuitState === 'open') {
      if (now() - upState.openedAt >= upState.config.cooldownMs) {
        return 'half_open';
      }
      return 'open';
    }
    return upState.circuitState;
  }

  function enterBreakerCall(upState) {
    const state = effectiveCircuitState(upState);
    if (state === 'disabled' || state === 'invalid') {
      throw createFedError('upstream_unavailable', `Upstream '${upState.id}' is ${state}.`);
    }
    if (state === 'open') {
      throw createFedError('circuit_open', `Upstream '${upState.id}' circuit breaker is open.`);
    }
    if (state === 'half_open') {
      upState.circuitState = 'half_open';
      if (upState.halfOpenProbeInFlight) {
        throw createFedError('circuit_open', `Upstream '${upState.id}' half-open probe already in flight.`);
      }
      upState.halfOpenProbeInFlight = true;
      return true;
    }
    return false;
  }

  function recordBreakerSuccess(upState) {
    upState.consecutiveFailures = 0;
    upState.circuitState = 'closed';
    upState.halfOpenProbeInFlight = false;
    upState.lastError = null;
  }

  function recordBreakerFailure(upState, err, { secretToken = '' } = {}) {
    let rawMsg = err?.message || String(err || 'upstream_error');
    if (secretToken) {
      rawMsg = rawMsg.split(secretToken).join('[REDACTED]');
    }
    upState.lastError = sanitizeAuditString(rawMsg, 160) || 'upstream_error';
    upState.consecutiveFailures += 1;

    if (upState.circuitState === 'half_open') {
      upState.circuitState = 'open';
      upState.openedAt = now();
      upState.halfOpenProbeInFlight = false;
      eventLog?.record?.({
        level: 'warn',
        category: 'mcp',
        code: 'federation.circuit_open',
        message: `Upstream '${upState.id}' circuit breaker reopened after half-open probe failure.`,
      });
      return;
    }
    upState.halfOpenProbeInFlight = false;
    if (upState.consecutiveFailures >= upState.config.failureThreshold && upState.circuitState !== 'open') {
      upState.circuitState = 'open';
      upState.openedAt = now();
      eventLog?.record?.({
        level: 'warn',
        category: 'mcp',
        code: 'federation.circuit_open',
        message: `Upstream '${upState.id}' circuit breaker opened after ${upState.consecutiveFailures} failures.`,
      });
    }
  }

  async function acquireSemaphore(upState, timeoutMs) {
    if (upState.inFlight < upState.config.maxConcurrent) {
      upState.inFlight += 1;
      return createRelease(upState);
    }
    if (upState.waiters.length >= MAX_CONCURRENCY_WAITERS) {
      throw createFedError('upstream_busy', `Upstream '${upState.id}' concurrency queue is full.`);
    }
    return await new Promise((resolve, reject) => {
      const waiter = {
        resolve: null,
        reject: null,
        timer: null,
        settled: false,
      };
      waiter.timer = setTimeout(() => {
        if (waiter.settled) return;
        waiter.settled = true;
        const idx = upState.waiters.indexOf(waiter);
        if (idx >= 0) upState.waiters.splice(idx, 1);
        reject(createFedError('upstream_concurrency_timeout', `Timed out waiting for upstream '${upState.id}' concurrency slot.`));
      }, timeoutMs);
      waiter.timer.unref?.();
      waiter.resolve = () => {
        if (waiter.settled) return;
        waiter.settled = true;
        clearTimeout(waiter.timer);
        resolve(createRelease(upState));
      };
      waiter.reject = err => {
        if (waiter.settled) return;
        waiter.settled = true;
        clearTimeout(waiter.timer);
        reject(err);
      };
      upState.waiters.push(waiter);
    });
  }

  function createRelease(upState) {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = upState.waiters.shift();
      if (next && !next.settled) {
        next.resolve();
        return;
      }
      upState.inFlight = Math.max(0, upState.inFlight - 1);
    };
  }

  function resolveAuthToken(upState) {
    const auth = upState.config.auth;
    if (auth.type === 'none') return '';
    if (auth.type === 'bearer_env') {
      const val = env?.[auth.envVar];
      if (typeof val !== 'string' || !val.trim() || /[\r\n]/.test(val)) {
        throw createFedError('missing_bearer_env', `Bearer environment variable '${auth.envVar}' is missing or invalid.`);
      }
      return val.trim();
    }
    throw createFedError('unsupported_auth', 'Unsupported upstream auth mode.');
  }

  async function upstreamFetchJsonRpc(upState, bodyObj, { timeoutMs, includeSession = true, taskId = '', expectResponse = true } = {}) {
    if (typeof fetchImpl !== 'function') {
      throw createFedError('fetch_unavailable', 'No fetch implementation available.');
    }
    const validation = await validateUpstreamEndpoint(upState.config.url, {
      allowPublicHttps: upState.config.allowPublicHttps,
      lookupImpl,
    });
    if (!validation.ok) {
      throw createFedError(validation.code || 'ssrf_blocked', validation.error || 'Upstream endpoint rejected by SSRF policy.');
    }

    const token = resolveAuthToken(upState);
    const headers = {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
    };
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
    if (includeSession && upState.sessionId) {
      headers['Mcp-Session-Id'] = upState.sessionId;
    }
    if (upState.negotiatedProtocolVersion) {
      headers['MCP-Protocol-Version'] = upState.negotiatedProtocolVersion;
    }
    if (typeof taskId === 'string' && TASK_ID_RE.test(taskId)) {
      headers['X-Agent-Continue-TaskId'] = taskId;
    }

    let res;
    try {
      res = await fetchImpl(validation.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(bodyObj),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const raw = err?.name === 'TimeoutError'
        ? `Upstream request timed out after ${timeoutMs}ms.`
        : (err?.message || 'Upstream fetch failed.');
      throw createFedError(err?.name === 'TimeoutError' ? 'upstream_timeout' : 'upstream_fetch_failed', token ? raw.split(token).join('[REDACTED]') : raw);
    }

    // Stateless services have no expired session. Replaying their 404 may duplicate work.
    if (res.status === 404 && headers['Mcp-Session-Id'] && expectResponse) {
      return { status: 404, sessionExpired: true, reply: null };
    }
    if (!res.ok) {
      throw createFedError(`upstream_http_${res.status}`, `Upstream returned HTTP ${res.status}.`);
    }

    const nextSessionId = res.headers?.get?.('mcp-session-id');
    if (bodyObj.method === 'initialize' && typeof nextSessionId === 'string' && nextSessionId.trim()) {
      upState.sessionId = nextSessionId.trim();
    }
    if (!expectResponse) {
      return { status: res.status, sessionExpired: false, reply: null };
    }
    if (res.status === 202 || res.status === 204) {
      throw createFedError('upstream_missing_reply', 'No JSON-RPC receipt. Check task status before resubmitting.');
    }

    const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
    let parsedReply = null;

    if (typeof res.text === 'function') {
      const rawText = await res.text();
      if (Buffer.byteLength(rawText, 'utf8') > MAX_UPSTREAM_RESPONSE_BYTES) {
        throw createFedError('upstream_response_too_large', 'Upstream response exceeded 8 MB limit.');
      }
      if (!rawText.trim()) {
        throw createFedError('upstream_empty_response', 'Upstream returned an empty response body.');
      }
      if (contentType.includes('text/event-stream')) {
        const frames = parseSseFrames(rawText);
        parsedReply = pickJsonRpcReply(frames, bodyObj.id);
        if (!parsedReply) {
          throw createFedError('upstream_invalid_sse_response', 'No matching JSON-RPC frame in SSE stream.');
        }
      } else {
        const decoded = JSON.parse(rawText);
        const list = Array.isArray(decoded) ? decoded : [decoded];
        parsedReply = pickJsonRpcReply(list, bodyObj.id);
      }
    } else if (typeof res.json === 'function') {
      const decoded = await res.json();
      const list = Array.isArray(decoded) ? decoded : [decoded];
      parsedReply = pickJsonRpcReply(list, bodyObj.id);
    } else {
      throw createFedError('upstream_unreadable_response', 'Upstream response could not be read.');
    }

    if (!parsedReply) {
      throw createFedError('upstream_invalid_jsonrpc', 'Upstream did not return a valid JSON-RPC response.');
    }
    if (parsedReply.error) {
      const errMsg = sanitizeAuditString(parsedReply.error?.message || 'Upstream JSON-RPC error', 160);
      throw createFedError('upstream_jsonrpc_error', errMsg);
    }

    return { status: res.status, sessionExpired: false, reply: parsedReply };
  }

  async function ensureInitialized(upState) {
    if (upState.initialized) return;
    if (upState.initPromise) {
      await upState.initPromise;
      return;
    }

    const runInit = async () => {
      upState.sessionId = null;
      upState.negotiatedProtocolVersion = null;
      const initId = nextRpcId++;
      const initOut = await upstreamFetchJsonRpc(upState, {
        jsonrpc: '2.0',
        id: initId,
        method: 'initialize',
        params: {
          protocolVersion: DEFAULT_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: MCP_CLIENT_INFO,
        },
      }, {
        timeoutMs: upState.config.connectTimeoutMs,
        includeSession: false,
        expectResponse: true,
      });

      if (initOut.sessionExpired || !initOut.reply?.result) {
        throw createFedError('upstream_initialize_failed', `Upstream '${upState.id}' initialize handshake failed.`);
      }
      const proto = initOut.reply.result?.protocolVersion;
      if (typeof proto === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(proto)) {
        upState.negotiatedProtocolVersion = proto;
      }

      await upstreamFetchJsonRpc(upState, {
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      }, {
        timeoutMs: upState.config.connectTimeoutMs,
        includeSession: true,
        expectResponse: false,
      });

      upState.initialized = true;
    };

    const promise = runInit().finally(() => {
      if (upState.initPromise === promise) {
        upState.initPromise = null;
      }
    });
    upState.initPromise = promise;
    await promise;
  }

  async function sendJsonRpcWithRetry(upState, method, params = {}, { timeoutMs, taskId = '' } = {}) {
    for (let attempt = 0; attempt < 2; attempt++) {
      await ensureInitialized(upState);
      const id = nextRpcId++;
      const out = await upstreamFetchJsonRpc(upState, {
        jsonrpc: '2.0',
        id,
        method,
        params,
      }, {
        timeoutMs,
        includeSession: true,
        taskId,
        expectResponse: true,
      });
      if (out.sessionExpired && attempt === 0) {
        upState.sessionId = null;
        upState.initialized = false;
        upState.negotiatedProtocolVersion = null;
        continue;
      }
      if (out.sessionExpired) {
        throw createFedError('upstream_session_404', `Upstream '${upState.id}' returned HTTP 404 after session re-initialization.`);
      }
      return out.reply;
    }
    throw createFedError('upstream_session_404', `Upstream '${upState.id}' session failed.`);
  }

  async function refreshUpstreamToolsInternal(upState) {
    const collected = [];
    const seenToolNames = new Set();
    let cursor;

    for (let page = 0; page < MAX_TOOL_LIST_PAGES; page++) {
      const params = cursor ? { cursor } : {};
      const reply = await sendJsonRpcWithRetry(upState, 'tools/list', params, {
        timeoutMs: upState.config.requestTimeoutMs,
      });
      const rawTools = Array.isArray(reply?.result?.tools) ? reply.result.tools : [];
      for (const rawTool of rawTools) {
        const copied = copyToolDefinition(upState.id, upState.config, rawTool);
        if (!copied || seenToolNames.has(copied.namespacedName)) continue;
        seenToolNames.add(copied.namespacedName);
        collected.push(copied);
      }
      const nextCursor = typeof reply?.result?.nextCursor === 'string' ? reply.result.nextCursor : '';
      if (!nextCursor || nextCursor === cursor) break;
      cursor = nextCursor;
    }

    upState.tools = collected;
    upState.toolMap = new Map(collected.map(item => [item.namespacedName, item]));
    upState.toolsLoaded = true;
    return collected;
  }

  async function listTools({ allowMutating = true } = {}) {
    reloadConfig();
    if (configError || upstreamOrder.length === 0) return [];

    const enabledStates = upstreamOrder
      .map(id => stateById.get(id))
      .filter(up => up && up.config.enabled && !up.config.configInvalidReason);
    if (enabledStates.length === 0) return [];

    await Promise.allSettled(enabledStates.map(async upState => {
      const state = effectiveCircuitState(upState);
      if (state === 'open') return;
      let release = null;
      let secretToken = '';
      try {
        enterBreakerCall(upState);
        if (upState.config.auth.type === 'bearer_env' && typeof env?.[upState.config.auth.envVar] === 'string') {
          secretToken = env[upState.config.auth.envVar].trim();
        }
        release = await acquireSemaphore(upState, upState.config.requestTimeoutMs);
        await refreshUpstreamToolsInternal(upState);
        recordBreakerSuccess(upState);
      } catch (err) {
        if (err?.code !== 'circuit_open') {
          recordBreakerFailure(upState, err, { secretToken });
        }
      } finally {
        release?.();
      }
    }));

    const out = [];
    for (const upState of enabledStates) {
      if (effectiveCircuitState(upState) === 'open') continue;
      for (const item of upState.tools) {
        if (!allowMutating && !item.isReadOnly) continue;
        out.push(sanitizePlainJson(item.definition));
      }
    }
    return out;
  }

  function isFederatedTool(toolName) {
    reloadConfig();
    const parsed = parseFederatedToolName(toolName);
    if (!parsed) return false;
    const upState = stateById.get(parsed.upstreamId);
    return Boolean(upState && upState.config.enabled && !upState.config.configInvalidReason);
  }

  function isReadOnlyTool(toolName) {
    reloadConfig();
    const parsed = parseFederatedToolName(toolName);
    if (!parsed) return false;
    const upState = stateById.get(parsed.upstreamId);
    if (!upState || !upState.config.enabled || upState.config.configInvalidReason) return false;
    if (!upState.config.readOnlyTools.has(parsed.toolName)) return false;
    const meta = upState.toolMap.get(toolName);
    return Boolean(meta && meta.upstreamReadOnlyHint === true && meta.isReadOnly === true);
  }

  function mayBeReadOnlyTool(toolName) {
    reloadConfig();
    const parsed = parseFederatedToolName(toolName);
    if (!parsed) return false;
    const upState = stateById.get(parsed.upstreamId);
    if (!upState || !upState.config.enabled || upState.config.configInvalidReason) return false;
    return upState.config.readOnlyTools.has(parsed.toolName) && !upState.toolsLoaded;
  }

  async function callTool(namespacedName, args = {}, options = {}) {
    reloadConfig();
    const parsed = parseFederatedToolName(namespacedName);
    if (!parsed) {
      throw createFedError('invalid_federated_tool', `Invalid federated tool name '${sanitizeAuditString(namespacedName, 64)}'.`);
    }
    const upState = stateById.get(parsed.upstreamId);
    if (!upState || !upState.config.enabled || upState.config.configInvalidReason) {
      throw createFedError('unknown_federated_upstream', `Federated upstream '${parsed.upstreamId}' is unavailable.`);
    }

    enterBreakerCall(upState);

    let secretToken = '';
    if (upState.config.auth.type === 'bearer_env' && typeof env?.[upState.config.auth.envVar] === 'string') {
      secretToken = env[upState.config.auth.envVar].trim();
    }

    let release = null;
    try {
      release = await acquireSemaphore(upState, upState.config.requestTimeoutMs);
      if (!upState.toolsLoaded) {
        await refreshUpstreamToolsInternal(upState);
      }
      const meta = upState.toolMap.get(namespacedName);
      if (!meta) {
        upState.halfOpenProbeInFlight = false;
        throw createFedError('unknown_federated_tool', `Upstream '${parsed.upstreamId}' does not expose tool '${parsed.toolName}'.`);
      }

      const cleanArgs = isPlainObject(args) ? (sanitizePlainJson(args) || {}) : {};
      const candidateTaskId = typeof options?.taskId === 'string' && options.taskId
        ? options.taskId
        : (typeof cleanArgs.taskId === 'string' ? cleanArgs.taskId : '');
      const validTaskId = TASK_ID_RE.test(candidateTaskId) ? candidateTaskId : '';
      if (!meta.upstreamHasTaskIdProp) {
        delete cleanArgs.taskId;
      }

      const reply = await sendJsonRpcWithRetry(upState, 'tools/call', {
        name: parsed.toolName,
        arguments: cleanArgs,
      }, {
        timeoutMs: upState.config.requestTimeoutMs,
        taskId: validTaskId,
      });

      const rawResult = reply?.result;
      if (!isPlainObject(rawResult) || !Array.isArray(rawResult.content)
          || (Object.hasOwn(rawResult, 'isError') && typeof rawResult.isError !== 'boolean')) {
        throw createFedError('upstream_invalid_tool_result', 'Invalid tool receipt. Check task status before resubmitting.');
      }
      recordBreakerSuccess(upState);
      const content = sanitizePlainJson(rawResult.content);
      const out = {
        content,
        ...(typeof rawResult.isError === 'boolean' ? { isError: rawResult.isError } : {}),
        ...(isPlainObject(rawResult.structuredContent) ? { structuredContent: sanitizePlainJson(rawResult.structuredContent) } : {}),
        upstreamId: parsed.upstreamId,
        upstreamToolName: parsed.toolName,
        routeUsed: `federated:${parsed.upstreamId}`,
      };
      return out;
    } catch (err) {
      if (err?.code !== 'unknown_federated_tool') {
        recordBreakerFailure(upState, err, { secretToken });
      }
      throw err;
    } finally {
      release?.();
    }
  }

  function getStatus() {
    reloadConfig();
    const upstreams = [];
    let enabledCount = 0;
    let totalTools = 0;

    for (const id of upstreamOrder) {
      const upState = stateById.get(id);
      if (!upState) continue;
      const cfg = upState.config;
      const state = effectiveCircuitState(upState);
      const isEnabledValid = cfg.enabled && !cfg.configInvalidReason;
      if (isEnabledValid) enabledCount += 1;
      const toolCount = isEnabledValid && state !== 'open' ? upState.tools.length : 0;
      totalTools += toolCount;

      upstreams.push({
        id: cfg.id,
        description: cfg.description,
        enabled: cfg.enabled,
        state,
        toolCount,
        inFlight: upState.inFlight,
        consecutiveFailures: upState.consecutiveFailures,
        lastError: upState.lastError,
        endpointOrigin: cfg.endpointOrigin,
      });
    }

    return {
      enabled: enabledCount > 0 && !configError,
      configPresent,
      configError,
      upstreamCount: upstreams.length,
      enabledCount,
      totalTools,
      upstreams,
    };
  }

  return {
    configPath,
    reloadConfig,
    listTools,
    callTool,
    isFederatedTool,
    isReadOnlyTool,
    mayBeReadOnlyTool,
    getStatus,
  };
}
