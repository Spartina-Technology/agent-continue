import { spawn } from 'node:child_process';
import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { TASK_ID_RE, sanitizeAuditString } from './mcp-security.mjs';

export const UPSTREAM_MCPS_FILENAME = 'upstream-mcps.json';
export const UPSTREAM_ID_RE = /^[a-z][a-z0-9_]{1,23}$/;

const ENV_VAR_RE = /^[A-Z][A-Z0-9_]{2,63}$/;
const SECRET_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CUSTOM_AUTH_HEADER_RE = /^X-[A-Za-z0-9-]{1,40}$/i;
const AUTH_SCHEME_RE = /^[A-Za-z][A-Za-z0-9!#$%&'*+.^_`|~-]{0,31}$/;
const TOOL_PATTERN_RE = /^[A-Za-z0-9_.:-]{1,128}\*?$/;
const FORBIDDEN_AUTH_HEADERS = new Set([
  'host',
  'cookie',
  'content-length',
  'transfer-encoding',
  'connection',
  'mcp-session-id',
  'x-agent-continue-taskid',
  'x-bridge-local-token',
]);
const WINDOWS_RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;

function isValidSecretFileName(secretFile) {
  if (typeof secretFile !== 'string') return false;
  if (!SECRET_FILE_RE.test(secretFile) || secretFile.includes('..')) return false;
  if (WINDOWS_RESERVED_DEVICE_RE.test(secretFile)) return false;
  return true;
}
const MAX_SECRET_FILE_BYTES = 4096;
const MAX_TOOL_PATTERNS = 200;
const DEFAULT_MAX_TOOLS = 64;
const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_UPSTREAM_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_CONCURRENCY_WAITERS = 64;
const MAX_TOOL_LIST_PAGES = 10;
const MCP_CLIENT_INFO = Object.freeze({ name: 'agent-continue-bridge', version: '6.8.5' });
const DEFAULT_PROTOCOL_VERSION = '2025-11-25';
const SSH_TUNNEL_ID_RE = /^[a-z][a-z0-9_-]{1,31}$/;
const SSH_HOST_RE = /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,63}@)?[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SSH_REMOTE_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._:\[\]-]{0,127}$/;
const MAX_SSH_TUNNELS = 8;
const MAX_SSH_FORWARDS = 16;
const TUNNEL_EXTERNAL_POLL_MS = 30_000;
const TUNNEL_HEALTHY_RESET_MS = 60_000;
const TUNNEL_FLAP_WINDOW_MS = 5 * 60_000;
const TUNNEL_FLAP_THRESHOLD = 2;
const TUNNEL_FLAP_FLOOR_ATTEMPT = 2;
const MAX_SSH_STDERR_BYTES = 256;
const MAX_SSH_STDERR_TAIL_CHARS = 4096;
const MAX_HTTP_ERROR_BODY_BYTES = 8192;
const SESSION_EXPIRED_400_RE = /\b(?:session\s+not\s+found|no\s+valid\s+session\s+id|invalid\s+session(?:\s+id)?|session\s+(?:has\s+)?expired|unknown\s+session(?:\s+id)?)\b/i;
const SESSION_EXPIRED_400_TEXT_RE = /^(?:bad request:\s*)?(?:session\s+not\s+found|no\s+valid\s+session\s+id(?:\s+provided)?|invalid\s+session(?:\s+id)?|session\s+(?:has\s+)?expired|unknown\s+session(?:\s+id)?)\.?$/i;

function truncateUtf8Bytes(text, maxBytes = MAX_SSH_STDERR_BYTES) {
  const s = String(text ?? '');
  if (maxBytes <= 0 || !s) return '';
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  let bytes = 0;
  let out = '';
  for (const ch of s) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out;
}

function redactCredentialPatterns(text) {
  return String(text ?? '')
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/gi, '[REDACTED]')
    .replace(/\b(?:authorization\s*:\s*)?bearer\s+\S+/gi, '[REDACTED]')
    .replace(/\b(token|password|passphrase|secret|api[_-]?key)(\s*[:=]\s*)\S+/gi, '$1$2[REDACTED]');
}

export function sanitizeSshStderrLine(raw, { maxBytes = MAX_SSH_STDERR_BYTES } = {}) {
  if (raw === null || raw === undefined) return '';
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
  if (!text) return '';
  const noAnsi = text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ');
  const lines = noAnsi.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (lines.length === 0) return '';
  let line = redactCredentialPatterns(lines[lines.length - 1])
    .replace(/(^|\s)-l\s+\S+/g, '$1-l [USER]')
    .replace(/\b[A-Za-z0-9._-]+@([A-Za-z0-9._-]+)/g, '[USER]@$1')
    .replace(/\\\\[^\s"'<>|,;)]+/g, '[PATH]')
    .replace(/\b[A-Za-z]:[\\/][^\s"'<>|,;)]*/g, '[PATH]')
    .replace(/(^|[\s"'=(:,])\/(?:Users|home|root|etc|var|tmp|opt|mnt|private|proc|sys)\/[^\s"'<>|,;)]+/gi, '$1[PATH]')
    .replace(/(^|[\s"'=(:,])~\/[^\s"'<>|,;)]+/g, '$1[PATH]')
    .replace(/\s+/g, ' ')
    .trim();
  const sanitized = sanitizeAuditString(line, maxBytes);
  return truncateUtf8Bytes(sanitized, maxBytes);
}

function isSessionExpiredHttp400(rawText) {
  if (typeof rawText !== 'string') return false;
  const trimmed = rawText.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (isPlainObject(parsed) && isPlainObject(parsed.error)) {
        const code = parsed.error.code;
        const msg = parsed.error.message;
        const codeOk = code === undefined || code === -32000 || code === -32001;
        return codeOk && typeof msg === 'string' && SESSION_EXPIRED_400_RE.test(msg);
      }
      return false;
    } catch {
      return false;
    }
  }
  return trimmed.length <= 256 && SESSION_EXPIRED_400_TEXT_RE.test(trimmed);
}

async function readBoundedErrorText(res, maxBytes = MAX_HTTP_ERROR_BODY_BYTES) {
  try {
    if (res?.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        while (total < maxBytes) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
          const remaining = maxBytes - total;
          if (buf.byteLength > remaining) {
            chunks.push(buf.subarray(0, remaining));
            total += remaining;
            await reader.cancel().catch(() => {});
            break;
          }
          chunks.push(buf);
          total += buf.byteLength;
        }
      } finally {
        try { reader.releaseLock?.(); } catch { /* ignore */ }
      }
      return Buffer.concat(chunks).toString('utf8');
    }
    if (typeof res?.text === 'function') {
      return (await res.text()).slice(0, maxBytes);
    }
  } catch { /* ignore */ }
  return '';
}

function extractSanitizedHttpErrorDetail(rawText, secretToken) {
  if (typeof rawText !== 'string' || !rawText.trim()) return '';
  const trimmed = rawText.trim();
  let message = '';
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (isPlainObject(parsed) && isPlainObject(parsed.error) && typeof parsed.error.message === 'string') {
        message = parsed.error.message;
      }
    } catch { /* fallback below */ }
  }
  if (!message && trimmed.length <= 256 && !trimmed.startsWith('<')) {
    message = trimmed;
  }
  return message ? sanitizeAuditString(redactCredentialPatterns(redactSecret(message, secretToken)), 120) : '';
}

function resolveDefaultSshExe() {
  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    const candidate = path.join(sysRoot, 'System32', 'OpenSSH', 'ssh.exe');
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch { /* fallback to PATH */ }
  }
  return 'ssh';
}

function defaultProbeLocalTcpPort(port, timeoutMs = 250) {
  return new Promise(resolve => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let settled = false;
    const finish = ok => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

export function normalizeSshTunnelConfig(rawEntry) {
  if (!isPlainObject(rawEntry)) {
    return { ok: false, configError: 'Each sshTunnels entry must be a JSON object.' };
  }
  const id = typeof rawEntry.id === 'string' ? rawEntry.id.trim() : '';
  if (!SSH_TUNNEL_ID_RE.test(id)) {
    return { ok: false, configError: `Invalid sshTunnel id '${sanitizeAuditString(id, 32)}'.` };
  }
  const enabled = rawEntry.enabled !== false;
  const autoStart = rawEntry.autoStart !== false;
  const host = typeof rawEntry.host === 'string' ? rawEntry.host.trim() : '';
  if (!SSH_HOST_RE.test(host) || host.includes('..')) {
    return { ok: false, configError: `sshTunnel '${id}' has invalid host.` };
  }
  if (!Array.isArray(rawEntry.forwards) || rawEntry.forwards.length === 0 || rawEntry.forwards.length > MAX_SSH_FORWARDS) {
    return { ok: false, configError: `sshTunnel '${id}' must define 1..${MAX_SSH_FORWARDS} forwards.` };
  }
  const seenLocalPorts = new Set();
  const forwards = [];
  for (let i = 0; i < rawEntry.forwards.length; i++) {
    const f = rawEntry.forwards[i];
    if (!isPlainObject(f)) {
      return { ok: false, configError: `sshTunnel '${id}' forwards[${i}] must be an object.` };
    }
    const localPort = Number(f.localPort);
    const remotePort = Number(f.remotePort);
    const remoteHost = typeof f.remoteHost === 'string' ? f.remoteHost.trim() : '127.0.0.1';
    if (!Number.isInteger(localPort) || localPort < 1024 || localPort > 65535) {
      return { ok: false, configError: `sshTunnel '${id}' forwards[${i}].localPort must be 1024..65535.` };
    }
    if (seenLocalPorts.has(localPort)) {
      return { ok: false, configError: `sshTunnel '${id}' duplicates localPort ${localPort}.` };
    }
    if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
      return { ok: false, configError: `sshTunnel '${id}' forwards[${i}].remotePort must be 1..65535.` };
    }
    if (!SSH_REMOTE_HOST_RE.test(remoteHost) || remoteHost.includes('..')) {
      return { ok: false, configError: `sshTunnel '${id}' forwards[${i}].remoteHost is invalid.` };
    }
    seenLocalPorts.add(localPort);
    forwards.push({ localPort, remoteHost, remotePort });
  }
  const serverAliveInterval = clampInt(rawEntry.serverAliveInterval, 5, 120, 15);
  const serverAliveCountMax = clampInt(rawEntry.serverAliveCountMax, 1, 10, 3);
  const strictRaw = typeof rawEntry.strictHostKeyChecking === 'string' ? rawEntry.strictHostKeyChecking.trim().toLowerCase() : 'yes';
  const strictHostKeyChecking = strictRaw === 'accept-new' ? 'accept-new' : 'yes';
  const restartMinMs = clampInt(rawEntry.restartMinMs, 1000, 60000, 2000);
  const restartMaxMs = Math.max(restartMinMs, clampInt(rawEntry.restartMaxMs, 5000, 300000, 60000));
  const signature = JSON.stringify({
    enabled,
    autoStart,
    host,
    forwards,
    serverAliveInterval,
    serverAliveCountMax,
    strictHostKeyChecking,
    restartMinMs,
    restartMaxMs,
  });
  return {
    ok: true,
    config: {
      id,
      enabled,
      autoStart,
      host,
      forwards,
      serverAliveInterval,
      serverAliveCountMax,
      strictHostKeyChecking,
      restartMinMs,
      restartMaxMs,
      signature,
    },
  };
}

export function buildSshTunnelArgs(cfg) {
  const args = [
    '-N', '-T',
    '-o', 'BatchMode=yes',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', `ServerAliveInterval=${cfg.serverAliveInterval}`,
    '-o', `ServerAliveCountMax=${cfg.serverAliveCountMax}`,
    '-o', `StrictHostKeyChecking=${cfg.strictHostKeyChecking}`,
  ];
  for (const f of cfg.forwards) {
    args.push('-L', `127.0.0.1:${f.localPort}:${f.remoteHost}:${f.remotePort}`);
  }
  args.push('--', cfg.host);
  return args;
}

function redactSecret(raw, secretToken) {
  const text = raw === null || raw === undefined ? '' : String(raw);
  if (!secretToken || !text) return text;
  return text.split(secretToken).join('[REDACTED]');
}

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

function parseAuthHeaderOptions(rawAuth) {
  let headerName = 'Authorization';
  if (rawAuth.headerName !== undefined && rawAuth.headerName !== null) {
    if (typeof rawAuth.headerName !== 'string') {
      return { ok: false, error: 'headerName must be a string.' };
    }
    if (!rawAuth.headerName || /[\s\x00-\x1f\x7f]/.test(rawAuth.headerName)) {
      return { ok: false, error: 'headerName must be a non-empty header token without whitespace or control characters.' };
    }
    const lower = rawAuth.headerName.toLowerCase();
    if (FORBIDDEN_AUTH_HEADERS.has(lower) || lower.startsWith('x-forwarded-')) {
      return { ok: false, error: `Auth header '${sanitizeAuditString(rawAuth.headerName, 40)}' is forbidden.` };
    }
    if (lower === 'authorization') {
      headerName = 'Authorization';
    } else if (CUSTOM_AUTH_HEADER_RE.test(rawAuth.headerName)) {
      headerName = rawAuth.headerName;
    } else {
      return { ok: false, error: 'headerName must be Authorization or match ^X-[A-Za-z0-9-]{1,40}$.' };
    }
  }

  let scheme = headerName.toLowerCase() === 'authorization' ? 'Bearer' : '';
  if (rawAuth.scheme !== undefined && rawAuth.scheme !== null) {
    if (typeof rawAuth.scheme !== 'string') {
      return { ok: false, error: 'scheme must be a string.' };
    }
    if (/[\r\n\x00-\x1f\x7f]/.test(rawAuth.scheme)) {
      return { ok: false, error: 'scheme contains invalid control characters.' };
    }
    const trimmedScheme = rawAuth.scheme.trim();
    if (!trimmedScheme) {
      scheme = '';
    } else if (!AUTH_SCHEME_RE.test(trimmedScheme)) {
      return { ok: false, error: 'scheme must be a valid HTTP auth scheme token.' };
    } else {
      scheme = trimmedScheme;
    }
  }

  return { ok: true, headerName, scheme };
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
      return { ok: false, error: `Inline credential field '${forbidden}' is not allowed; use bearer_env or bearer_file.` };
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
    const hdr = parseAuthHeaderOptions(rawAuth);
    if (!hdr.ok) return hdr;
    return {
      ok: true,
      auth: { type: 'bearer_env', envVar, headerName: hdr.headerName, scheme: hdr.scheme },
    };
  }
  if (type === 'bearer_file') {
    const secretFile = rawAuth.secretFile;
    if (!isValidSecretFileName(secretFile)) {
      return { ok: false, error: 'bearer_file requires a safe non-reserved secretFile matching ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ without traversal.' };
    }
    const hdr = parseAuthHeaderOptions(rawAuth);
    if (!hdr.ok) return hdr;
    return {
      ok: true,
      auth: { type: 'bearer_file', secretFile, headerName: hdr.headerName, scheme: hdr.scheme },
    };
  }
  return { ok: false, error: `Unsupported auth type '${sanitizeAuditString(type, 32)}'.` };
}

function parseToolPatterns(raw, fieldName) {
  if (raw === undefined || raw === null) {
    return { ok: true, patterns: [] };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, error: `${fieldName} must be an array of tool name patterns.` };
  }
  if (raw.length > MAX_TOOL_PATTERNS) {
    return { ok: false, error: `${fieldName} exceeds maximum of ${MAX_TOOL_PATTERNS} patterns.` };
  }
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') {
      return { ok: false, error: `${fieldName} must contain only strings.` };
    }
    const trimmed = item.trim();
    if (!TOOL_PATTERN_RE.test(trimmed)) {
      return { ok: false, error: `${fieldName} contains invalid pattern '${sanitizeAuditString(item, 40)}'.` };
    }
    seen.add(trimmed);
  }
  return { ok: true, patterns: [...seen] };
}

function matchesToolPattern(toolName, pattern) {
  if (pattern.endsWith('*')) {
    return toolName.startsWith(pattern.slice(0, -1));
  }
  return toolName === pattern;
}

function isToolAllowedByPolicy(toolName, cfg) {
  if (cfg.denyTools.length > 0 && cfg.denyTools.some(p => matchesToolPattern(toolName, p))) {
    return false;
  }
  if (cfg.allowTools.length > 0 && !cfg.allowTools.some(p => matchesToolPattern(toolName, p))) {
    return false;
  }
  return true;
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

  const allowToolsCheck = parseToolPatterns(entry.allowTools, 'allowTools');
  if (!allowToolsCheck.ok && !configInvalidReason) {
    configInvalidReason = `invalid_tool_filter: ${allowToolsCheck.error}`;
  }

  const denyToolsCheck = parseToolPatterns(entry.denyTools, 'denyTools');
  if (!denyToolsCheck.ok && !configInvalidReason) {
    configInvalidReason = `invalid_tool_filter: ${denyToolsCheck.error}`;
  }

  const allowTools = allowToolsCheck.ok ? allowToolsCheck.patterns : [];
  const denyTools = denyToolsCheck.ok ? denyToolsCheck.patterns : [];
  const maxTools = clampInt(entry.maxTools, 1, 200, DEFAULT_MAX_TOOLS);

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
    allowTools: [...allowTools].sort(),
    denyTools: [...denyTools].sort(),
    maxTools,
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
      allowTools,
      denyTools,
      maxTools,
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

export function validateUpstreamConfigObject(parsed) {
  if (!isPlainObject(parsed) || !Array.isArray(parsed.upstreams)) {
    return {
      ok: false,
      errors: ['invalid_schema: Expected JSON object with an upstreams array.'],
      upstreams: [],
    };
  }

  const errors = [];
  const upstreams = [];
  const seenIds = new Set();

  for (let i = 0; i < parsed.upstreams.length; i++) {
    const rawEntry = parsed.upstreams[i];
    const normalized = normalizeUpstreamConfig(rawEntry);
    if (!normalized.ok) {
      errors.push(`upstreams[${i}]: ${normalized.configError}`);
      continue;
    }
    const cfg = normalized.config;
    if (seenIds.has(cfg.id)) {
      errors.push(`upstreams[${i}]: duplicate_upstream_id: Duplicate upstream id '${cfg.id}'.`);
      continue;
    }
    seenIds.add(cfg.id);
    if (cfg.configInvalidReason) {
      errors.push(`upstreams[${i}] (${cfg.id}): ${cfg.configInvalidReason}`);
    }
    upstreams.push({
      id: cfg.id,
      enabled: cfg.enabled,
      endpointOrigin: cfg.endpointOrigin,
      authType: cfg.auth.type,
      headerName: cfg.auth.headerName || null,
      allowPublicHttps: cfg.allowPublicHttps,
      allowToolsCount: cfg.allowTools.length,
      denyToolsCount: cfg.denyTools.length,
      readOnlyToolsCount: cfg.readOnlyTools.size,
      maxTools: cfg.maxTools,
      valid: !cfg.configInvalidReason,
      error: cfg.configInvalidReason || null,
    });
  }

  const upstreamErrors = [];
  if (parsed.sshTunnels !== undefined) {
    if (!Array.isArray(parsed.sshTunnels) || parsed.sshTunnels.length > MAX_SSH_TUNNELS) {
      errors.push(`sshTunnels: Expected array of at most ${MAX_SSH_TUNNELS} entries.`);
    } else {
      const seenTunnelIds = new Set();
      for (let i = 0; i < parsed.sshTunnels.length; i++) {
        const res = normalizeSshTunnelConfig(parsed.sshTunnels[i]);
        if (!res.ok) {
          errors.push(`sshTunnels[${i}]: ${res.configError}`);
          continue;
        }
        if (seenTunnelIds.has(res.config.id)) {
          errors.push(`sshTunnels[${i}]: Duplicate sshTunnel id '${res.config.id}'.`);
          continue;
        }
        seenTunnelIds.add(res.config.id);
      }
    }
  }
  void upstreamErrors;
  return {
    ok: errors.length === 0,
    errors,
    upstreams,
  };
}

export function buildSpartinaFederationTemplate() {
  return {
    upstreams: [
      {
        id: 'spartina_forge',
        description: 'Spartina Forge MCP (local SSH tunnel to 127.0.0.1:18030)',
        enabled: false,
        url: 'http://127.0.0.1:18030/mcp',
        auth: {
          type: 'bearer_file',
          secretFile: 'spartina-forge-token.txt',
        },
        allowTools: ['forge_*', 'list_*', 'get_*', 'search_*', 'status', 'health'],
        denyTools: ['delete_*', 'destroy_*', 'drop_*', 'reset_*', 'rotate_*', 'admin_*'],
        readOnlyTools: ['health', 'status'],
        maxTools: 48,
      },
      {
        id: 'spartina_video',
        description: 'Spartina Video MCP (local SSH tunnel to 127.0.0.1:18010; active Video Engine tunnel option uses :18020)',
        enabled: false,
        url: 'http://127.0.0.1:18010/mcp',
        auth: {
          type: 'bearer_file',
          secretFile: 'spartina-video-token.txt',
        },
        allowTools: ['video_*', 'list_*', 'get_*', 'status', 'health'],
        denyTools: ['delete_*', 'destroy_*', 'admin_*'],
        readOnlyTools: ['health', 'status'],
        maxTools: 48,
      },
      {
        id: 'spartina_publishing',
        description: 'Spartina Publishing MCP (local SSH tunnel to 127.0.0.1:18420)',
        enabled: false,
        url: 'http://127.0.0.1:18420/mcp',
        auth: {
          type: 'bearer_file',
          secretFile: 'spartina-publishing-token.txt',
        },
        allowTools: ['publish_*', 'draft_*', 'list_*', 'get_*', 'status', 'health'],
        denyTools: ['delete_*', 'destroy_*', 'admin_*', 'revoke_*'],
        readOnlyTools: ['health', 'status'],
        maxTools: 48,
      },
      {
        id: 'spartina_voice',
        description: 'Spartina Voice MCP (SSH tunnel e.g. ssh -L 127.0.0.1:18892:<lan-host>:8892)',
        enabled: false,
        url: 'http://127.0.0.1:18892/mcp',
        auth: {
          type: 'none',
        },
        allowTools: ['voice_*', 'tts_*', 'list_*', 'get_*', 'status', 'health'],
        denyTools: ['delete_*', 'destroy_*', 'admin_*'],
        readOnlyTools: ['health', 'status', 'voice_health', 'voice_list_models', 'voice_get_capabilities'],
        maxTools: 32,
      },
      {
        id: 'spartina_email',
        description: 'Spartina Email MCP (optional public HTTPS endpoint)',
        enabled: false,
        url: 'https://email.spartina.tech/mcp',
        allowPublicHttps: true,
        auth: {
          type: 'bearer_file',
          secretFile: 'spartina-email-token.txt',
        },
        allowTools: ['email_*', 'mail_*', 'list_*', 'get_*', 'search_*', 'status', 'health'],
        denyTools: ['delete_*', 'purge_*', 'admin_*', 'send_*'],
        readOnlyTools: ['health', 'status'],
        maxTools: 32,
      },
    ],
  };
}

function copyToolDefinition(upstreamId, upstreamConfig, rawTool) {
  if (!isPlainObject(rawTool) || typeof rawTool.name !== 'string') return null;
  const toolName = rawTool.name.trim();
  if (!toolName || toolName.length > 128 || /[\s\x00-\x1f\x7f]/.test(toolName)) return null;
  if (toolName === '__proto__' || toolName === 'constructor' || toolName === 'prototype') return null;
  if (!isToolAllowedByPolicy(toolName, upstreamConfig)) return null;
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
  spawnImpl = spawn,
  sshExe = null,
  portProbeImpl = defaultProbeLocalTcpPort,
  now = () => Date.now(),
} = {}) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new Error('federation_data_dir_required');
  }
  const configPath = path.join(dataDir, UPSTREAM_MCPS_FILENAME);
  const resolvedSshExe = sshExe || resolveDefaultSshExe();

  let configPresent = false;
  let configError = null;
  let tunnelConfigError = null;
  let cachedStatKey = '';
  let upstreamOrder = [];
  const stateById = new Map();
  let tunnelOrder = [];
  const tunnelStateById = new Map();
  let tunnelsStarted = false;
  let nextRpcId = 1;

  function createTunnelRuntimeState(cfg) {
    return {
      id: cfg.id,
      config: cfg,
      state: cfg.enabled ? 'stopped' : 'disabled',
      child: null,
      pid: null,
      startedAt: 0,
      restartAttempts: 0,
      nextRetryAt: 0,
      retryTimer: null,
      readyTimer: null,
      externalPollTimer: null,
      portsOpen: 0,
      lastError: null,
      recentExitTimes: [],
      flapCount: 0,
      lastWarnAt: 0,
      stopping: false,
      inFlightStart: false,
    };
  }

  function clearTunnelTimers(tState) {
    if (tState.retryTimer) { clearTimeout(tState.retryTimer); tState.retryTimer = null; }
    if (tState.readyTimer) { clearTimeout(tState.readyTimer); tState.readyTimer = null; }
    if (tState.externalPollTimer) { clearTimeout(tState.externalPollTimer); tState.externalPollTimer = null; }
  }

  function stopTunnelRuntime(tState) {
    tState.stopping = true;
    clearTunnelTimers(tState);
    const child = tState.child;
    tState.child = null;
    tState.pid = null;
    if (child && !child.killed) {
      try { child.kill(); } catch { /* ignore */ }
    }
    tState.state = tState.config.enabled ? 'stopped' : 'disabled';
    tState.nextRetryAt = 0;
  }

  function localPortOfUpstream(upState) {
    try {
      const u = new URL(upState.config.url);
      if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') return null;
      const p = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
      return Number.isInteger(p) ? p : null;
    } catch {
      return null;
    }
  }

  function resetBreakersForPorts(ports) {
    const portSet = new Set(ports);
    for (const upState of stateById.values()) {
      const lp = localPortOfUpstream(upState);
      if (lp && portSet.has(lp)) {
        upState.consecutiveFailures = 0;
        upState.reopenCount = 0;
        upState.circuitState = 'closed';
        upState.halfOpenProbeInFlight = false;
        upState.lastError = null;
      }
    }
  }

  async function countOpenTunnelPorts(tState) {
    const checks = await Promise.all(tState.config.forwards.map(f => portProbeImpl(f.localPort)));
    const open = checks.filter(Boolean).length;
    tState.portsOpen = open;
    return open;
  }

  function scheduleTunnelRetry(tState, reason) {
    if (!tunnelsStarted || !tState.config.enabled || tState.stopping) return;
    clearTunnelTimers(tState);
    const ts = now();
    const recent = (Array.isArray(tState.recentExitTimes) ? tState.recentExitTimes : [])
      .filter(t => ts - t >= 0 && ts - t <= TUNNEL_FLAP_WINDOW_MS);
    recent.push(ts);
    tState.recentExitTimes = recent;
    tState.flapCount = recent.length;
    const isFlapping = tState.flapCount >= TUNNEL_FLAP_THRESHOLD;
    const baseAttempt = Math.min(tState.restartAttempts, 8);
    // Apply a gentle backoff floor when a tunnel repeatedly drops after staying up >=60s.
    const flapFloor = isFlapping ? Math.min(TUNNEL_FLAP_FLOOR_ATTEMPT, tState.flapCount - 1) : 0;
    const effectiveAttempt = Math.max(baseAttempt, flapFloor);
    const delayMs = Math.min(tState.config.restartMaxMs, tState.config.restartMinMs * (2 ** effectiveAttempt));
    tState.restartAttempts = Math.min(tState.restartAttempts + 1, 8);
    tState.state = 'backing_off';
    tState.nextRetryAt = ts + delayMs;
    tState.lastError = truncateUtf8Bytes(sanitizeAuditString(reason || 'tunnel_exited', MAX_SSH_STDERR_BYTES), MAX_SSH_STDERR_BYTES);
    const shouldWarn = tState.restartAttempts === 1 && (tState.lastWarnAt === 0 || ts - tState.lastWarnAt >= TUNNEL_FLAP_WINDOW_MS);
    if (shouldWarn) tState.lastWarnAt = ts;
    const flapTag = isFlapping ? ` [flap ${tState.flapCount}/5m]` : '';
    eventLog?.record?.({
      level: shouldWarn ? 'warn' : 'info',
      category: 'mcp',
      code: 'federation.tunnel_retry',
      message: `SSH tunnel '${tState.id}' exited (${tState.lastError}); retrying in ${Math.round(delayMs / 1000)}s.${flapTag}`,
    });
    tState.retryTimer = setTimeout(() => {
      tState.retryTimer = null;
      if (tunnelsStarted && tState.config.enabled && !tState.stopping) {
        void startTunnelSupervisor(tState);
      }
    }, delayMs);
    tState.retryTimer.unref?.();
  }

  function scheduleExternalTunnelPoll(tState) {
    if (!tunnelsStarted || !tState.config.enabled || tState.stopping) return;
    if (tState.externalPollTimer) { clearTimeout(tState.externalPollTimer); tState.externalPollTimer = null; }
    tState.externalPollTimer = setTimeout(async () => {
      tState.externalPollTimer = null;
      if (!tunnelsStarted || !tState.config.enabled || tState.stopping || tState.child) return;
      const open = await countOpenTunnelPorts(tState);
      if (open === tState.config.forwards.length) {
        scheduleExternalTunnelPoll(tState);
      } else {
        tState.state = 'stopped';
        void startTunnelSupervisor(tState);
      }
    }, TUNNEL_EXTERNAL_POLL_MS);
    tState.externalPollTimer.unref?.();
  }

  async function startTunnelSupervisor(tState, { force = false } = {}) {
    if (!tState.config.enabled) return false;
    if (tState.child || tState.inFlightStart) return true;
    tState.inFlightStart = true;
    tState.stopping = false;
    clearTunnelTimers(tState);
    try {
      const total = tState.config.forwards.length;
      const open = await countOpenTunnelPorts(tState);
      if (tState.stopping || (!force && !tunnelsStarted)) return false;
      if (open === total) {
        tState.state = 'external_listening';
        tState.restartAttempts = 0;
        tState.nextRetryAt = 0;
        tState.lastError = null;
        resetBreakersForPorts(tState.config.forwards.map(f => f.localPort));
        scheduleExternalTunnelPoll(tState);
        return true;
      }

      const args = buildSshTunnelArgs(tState.config);
      let child;
      try {
        child = spawnImpl(resolvedSshExe, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
      } catch (err) {
        tState.inFlightStart = false;
        scheduleTunnelRetry(tState, err?.code || err?.message || 'spawn_failed');
        return false;
      }
      tState.child = child;
      tState.pid = Number.isInteger(child?.pid) ? child.pid : null;
      tState.startedAt = now();
      tState.state = 'starting';
      tState.nextRetryAt = 0;

      let stderrTail = '';
      let stderrTailOverflow = false;
      let lastStderrLine = '';
      let stderrEnded = !child?.stderr || typeof child.stderr.on !== 'function';
      let finalized = false;
      let finishTimer = null;
      let pendingReason = '';

      const appendStderr = chunk => {
        if (tState.child !== child || finalized) return;
        const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? '');
        if (!text) return;
        const lines = text.split(/\r?\n/);
        if (lines.length === 1) {
          // Keep the leading prefix of oversized single lines so secret headers (e.g. token=, BEGIN KEY) are never dropped.
          if (!stderrTailOverflow) {
            const remaining = MAX_SSH_STDERR_TAIL_CHARS - stderrTail.length;
            if (remaining > 0) {
              stderrTail += lines[0].slice(0, remaining);
              if (lines[0].length > remaining) stderrTailOverflow = true;
            } else {
              stderrTailOverflow = true;
            }
          }
          return;
        }
        const firstLine = stderrTailOverflow
          ? stderrTail
          : `${stderrTail}${lines[0]}`.slice(0, MAX_SSH_STDERR_TAIL_CHARS);
        const firstTrimmed = firstLine.trim();
        if (firstTrimmed) lastStderrLine = firstTrimmed;
        for (let i = 1; i < lines.length - 1; i++) {
          const midTrimmed = lines[i].slice(0, MAX_SSH_STDERR_TAIL_CHARS).trim();
          if (midTrimmed) lastStderrLine = midTrimmed;
        }
        const lastRaw = lines[lines.length - 1];
        stderrTail = lastRaw.slice(0, MAX_SSH_STDERR_TAIL_CHARS);
        stderrTailOverflow = lastRaw.length > MAX_SSH_STDERR_TAIL_CHARS;
      };

      const finalize = reason => {
        if (finalized) return;
        finalized = true;
        if (finishTimer) { clearTimeout(finishTimer); finishTimer = null; }
        if (tState.child !== child) return;
        const trailing = stderrTail.trim();
        if (trailing) lastStderrLine = trailing;
        const sanitizedStderr = sanitizeSshStderrLine(lastStderrLine, { maxBytes: MAX_SSH_STDERR_BYTES });
        const baseReason = sanitizeAuditString(reason || 'tunnel_exited', 64) || 'tunnel_exited';
        const combinedReason = sanitizedStderr
          ? truncateUtf8Bytes(`${baseReason}: ${sanitizedStderr}`, MAX_SSH_STDERR_BYTES)
          : truncateUtf8Bytes(baseReason, MAX_SSH_STDERR_BYTES);
        const livedMs = Math.max(0, now() - tState.startedAt);
        tState.child = null;
        tState.pid = null;
        tState.portsOpen = 0;
        if (tState.stopping || !tunnelsStarted) {
          tState.state = tState.config.enabled ? 'stopped' : 'disabled';
          return;
        }
        if (livedMs >= TUNNEL_HEALTHY_RESET_MS) {
          tState.restartAttempts = 0;
        }
        scheduleTunnelRetry(tState, combinedReason);
      };

      const onFinished = (reason, { fromClose = false } = {}) => {
        if (finalized || tState.child !== child) return;
        if (!pendingReason) pendingReason = reason;
        if (tState.stopping || !tunnelsStarted || fromClose || stderrEnded) {
          finalize(pendingReason);
          return;
        }
        if (!finishTimer) {
          finishTimer = setTimeout(() => {
            finishTimer = null;
            finalize(pendingReason);
          }, 100);
          finishTimer.unref?.();
        }
      };

      if (!stderrEnded) {
        child.stderr.on('data', appendStderr);
        child.stderr.once?.('end', () => {
          stderrEnded = true;
          if (pendingReason) finalize(pendingReason);
        });
        child.stderr.once?.('error', () => {
          stderrEnded = true;
          if (pendingReason) finalize(pendingReason);
        });
      }

      child?.once?.('error', err => onFinished(err?.code || err?.message || 'ssh_error', { fromClose: true }));
      child?.once?.('exit', (code, signal) => onFinished(signal ? `signal_${signal}` : `exit_${code ?? 'unknown'}`));
      child?.once?.('close', (code, signal) => onFinished(signal ? `signal_${signal}` : `exit_${code ?? 'unknown'}`, { fromClose: true }));

      eventLog?.record?.({
        level: 'info',
        category: 'mcp',
        code: 'federation.tunnel_start',
        message: `Starting SSH tunnel '${tState.id}' (${total} forward(s)).`,
      });

      const pollReadiness = async (remaining) => {
        if (tState.child !== child || tState.stopping) return;
        const curOpen = await countOpenTunnelPorts(tState);
        if (tState.child !== child || tState.stopping) return;
        if (curOpen === total) {
          tState.state = 'running';
          tState.lastError = null;
          resetBreakersForPorts(tState.config.forwards.map(f => f.localPort));
          eventLog?.record?.({
            level: 'info',
            category: 'mcp',
            code: 'federation.tunnel_ready',
            message: `SSH tunnel '${tState.id}' ready (${curOpen}/${total} port(s) open).`,
          });
          return;
        }
        if (remaining > 0) {
          tState.readyTimer = setTimeout(() => { tState.readyTimer = null; void pollReadiness(remaining - 1); }, 350);
          tState.readyTimer.unref?.();
        }
      };
      tState.readyTimer = setTimeout(() => { tState.readyTimer = null; void pollReadiness(20); }, 250);
      tState.readyTimer.unref?.();
      return true;
    } finally {
      tState.inFlightStart = false;
    }
  }

  function kickTunnelForUpstream(upState) {
    if (!tunnelsStarted) return;
    const lp = localPortOfUpstream(upState);
    if (!lp) return;
    for (const tState of tunnelStateById.values()) {
      if (!tState.config.enabled || !tState.config.autoStart) continue;
      if (tState.child || tState.inFlightStart) continue;
      if (tState.state === 'backing_off' && tState.nextRetryAt > now()) continue;
      if (tState.config.forwards.some(f => f.localPort === lp)) {
        void startTunnelSupervisor(tState);
      }
    }
  }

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
      rawToolCount: 0,
      filteredOutCount: 0,
      inFlight: 0,
      waiters: [],
      circuitState: 'closed',
      consecutiveFailures: 0,
      openedAt: 0,
      reopenCount: 0,
      halfOpenProbeInFlight: false,
      lastError: cfg.configInvalidReason ? sanitizeAuditString(cfg.configInvalidReason, 160) : null,
    };
  }

  function clearConfig(present, errorMsg = null) {
    configPresent = present;
    configError = errorMsg ? sanitizeAuditString(errorMsg, 180) : null;
    tunnelConfigError = null;
    upstreamOrder = [];
    stateById.clear();
    for (const tState of tunnelStateById.values()) stopTunnelRuntime(tState);
    tunnelOrder = [];
    tunnelStateById.clear();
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
    } catch {
      cachedStatKey = statKey;
      clearConfig(true, 'invalid_json: Malformed upstream-mcps.json.');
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

    const nextTunnelConfigs = [];
    let nextTunnelErr = null;
    if (parsed.sshTunnels !== undefined) {
      if (!Array.isArray(parsed.sshTunnels) || parsed.sshTunnels.length > MAX_SSH_TUNNELS) {
        nextTunnelErr = `sshTunnels: Expected array of at most ${MAX_SSH_TUNNELS} entries.`;
      } else {
        const seenTunnelIds = new Set();
        for (let i = 0; i < parsed.sshTunnels.length; i++) {
          const norm = normalizeSshTunnelConfig(parsed.sshTunnels[i]);
          if (!norm.ok) { nextTunnelErr = norm.configError; continue; }
          if (seenTunnelIds.has(norm.config.id)) {
            nextTunnelErr = `Duplicate sshTunnel id '${norm.config.id}'.`;
            continue;
          }
          seenTunnelIds.add(norm.config.id);
          nextTunnelConfigs.push(norm.config);
        }
      }
    }
    tunnelConfigError = nextTunnelErr ? sanitizeAuditString(nextTunnelErr, 180) : null;

    const nextTunnelIds = new Set(nextTunnelConfigs.map(c => c.id));
    for (const existingId of [...tunnelStateById.keys()]) {
      if (!nextTunnelIds.has(existingId)) {
        stopTunnelRuntime(tunnelStateById.get(existingId));
        tunnelStateById.delete(existingId);
      }
    }
    tunnelOrder = nextTunnelConfigs.map(c => c.id);
    for (const cfg of nextTunnelConfigs) {
      const existing = tunnelStateById.get(cfg.id);
      if (!existing || existing.config.signature !== cfg.signature) {
        if (existing) stopTunnelRuntime(existing);
        const fresh = createTunnelRuntimeState(cfg);
        tunnelStateById.set(cfg.id, fresh);
        if (tunnelsStarted && cfg.enabled && cfg.autoStart) {
          void startTunnelSupervisor(fresh);
        }
      } else {
        existing.config = cfg;
      }
    }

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
      const effectiveCooldownMs = Math.min(
        30 * 60_000,
        upState.config.cooldownMs * (2 ** Math.min(upState.reopenCount || 0, 6)),
      );
      if (now() - upState.openedAt >= effectiveCooldownMs) {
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
    upState.reopenCount = 0;
    upState.circuitState = 'closed';
    upState.halfOpenProbeInFlight = false;
    upState.lastError = null;
  }

  function recordBreakerFailure(upState, err, { secretToken = '' } = {}) {
    const rawMsg = redactSecret(err?.message || String(err || 'upstream_error'), secretToken);
    upState.lastError = sanitizeAuditString(rawMsg, 160) || 'upstream_error';
    upState.consecutiveFailures += 1;

    if (upState.circuitState === 'half_open') {
      upState.circuitState = 'open';
      upState.openedAt = now();
      upState.reopenCount = Math.min((upState.reopenCount || 0) + 1, 6);
      upState.halfOpenProbeInFlight = false;
      const nextRetryMs = Math.min(
        30 * 60_000,
        upState.config.cooldownMs * (2 ** upState.reopenCount),
      );
      eventLog?.record?.({
        level: upState.reopenCount === 1 ? 'warn' : 'info',
        category: 'mcp',
        code: 'federation.circuit_open',
        message: `Upstream '${upState.id}' circuit breaker reopened after half-open probe failure (next retry in ${Math.round(nextRetryMs / 1000)}s).`,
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

  function resolveAuthToken(upState, targetDataDir = dataDir) {
    const auth = upState.config.auth;
    if (auth.type === 'none') return '';
    if (auth.type === 'bearer_env') {
      const val = env?.[auth.envVar];
      if (typeof val !== 'string' || !val.trim() || /[\r\n]/.test(val) || /[\x00-\x1f\x7f]/.test(val.trim())) {
        throw createFedError('missing_bearer_env', `Bearer environment variable '${auth.envVar}' is missing or invalid.`);
      }
      return val.trim();
    }
    if (auth.type === 'bearer_file') {
      const secretFile = auth.secretFile;
      if (!isValidSecretFileName(secretFile)) {
        throw createFedError('invalid_bearer_file', 'Secret file name is invalid.');
      }
      const secretsDir = path.join(targetDataDir, 'secrets');
      let dirStat;
      try {
        dirStat = fs.lstatSync(secretsDir);
      } catch {
        throw createFedError('missing_bearer_file', `Secrets directory for '${secretFile}' is missing or unreadable.`);
      }
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        throw createFedError('invalid_bearer_file', 'Secrets directory must be a regular non-symlink directory.');
      }
      const secretPath = path.join(secretsDir, secretFile);
      let fileStat;
      try {
        fileStat = fs.lstatSync(secretPath);
      } catch {
        throw createFedError('missing_bearer_file', `Secret file '${secretFile}' is missing or unreadable.`);
      }
      if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
        throw createFedError('invalid_bearer_file', `Secret file '${secretFile}' must be a regular non-symlink file.`);
      }
      if (fileStat.nlink > 1) {
        throw createFedError('invalid_bearer_file', `Secret file '${secretFile}' must not be a hardlink.`);
      }
      if (fileStat.size > MAX_SECRET_FILE_BYTES) {
        throw createFedError('invalid_bearer_file', `Secret file '${secretFile}' exceeds ${MAX_SECRET_FILE_BYTES} byte limit.`);
      }
      let realSecretsDir;
      let realSecretPath;
      try {
        realSecretsDir = fs.realpathSync.native(secretsDir);
        realSecretPath = fs.realpathSync.native(secretPath);
      } catch {
        throw createFedError('missing_bearer_file', `Secret file '${secretFile}' could not be resolved.`);
      }
      const cmpDir = process.platform === 'win32' ? realSecretsDir.toLowerCase() : realSecretsDir;
      const cmpFile = process.platform === 'win32' ? realSecretPath.toLowerCase() : realSecretPath;
      const rel = path.relative(cmpDir, cmpFile);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep)) {
        throw createFedError('invalid_bearer_file', `Secret file '${secretFile}' escapes the secrets directory.`);
      }
      let fd = null;
      let buf;
      try {
        const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
        fd = fs.openSync(realSecretPath, flags);
        const openedStat = fs.fstatSync(fd);
        if (!openedStat.isFile()) {
          throw createFedError('invalid_bearer_file', `Secret file '${secretFile}' must be a regular file.`);
        }
        if (openedStat.nlink > 1) {
          throw createFedError('invalid_bearer_file', `Secret file '${secretFile}' must not be a hardlink.`);
        }
        if (openedStat.size > MAX_SECRET_FILE_BYTES) {
          throw createFedError('invalid_bearer_file', `Secret file '${secretFile}' exceeds ${MAX_SECRET_FILE_BYTES} byte limit.`);
        }
        const chunk = Buffer.allocUnsafe(MAX_SECRET_FILE_BYTES + 1);
        let totalRead = 0;
        while (totalRead < chunk.length) {
          const bytesRead = fs.readSync(fd, chunk, totalRead, chunk.length - totalRead, null);
          if (bytesRead <= 0) break;
          totalRead += bytesRead;
        }
        buf = chunk.subarray(0, totalRead);
      } catch (err) {
        if (err?.code === 'invalid_bearer_file') throw err;
        throw createFedError('missing_bearer_file', `Secret file '${secretFile}' could not be read.`);
      } finally {
        if (fd !== null) {
          try { fs.closeSync(fd); } catch { /* ignore */ }
        }
      }
      if (buf.byteLength > MAX_SECRET_FILE_BYTES) {
        throw createFedError('invalid_bearer_file', `Secret file '${secretFile}' exceeds ${MAX_SECRET_FILE_BYTES} byte limit.`);
      }
      const trimmed = buf.toString('utf8').trim();
      if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) {
        throw createFedError('invalid_bearer_file', `Secret file '${secretFile}' is empty or contains invalid control/newline characters.`);
      }
      return trimmed;
    }
    throw createFedError('unsupported_auth', 'Unsupported upstream auth mode.');
  }

  function tryReadSecretForRedaction(upState) {
    try {
      return resolveAuthToken(upState, dataDir);
    } catch {
      return '';
    }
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

    const token = resolveAuthToken(upState, dataDir);
    const headers = {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
    };
    if (token) {
      const auth = upState.config.auth;
      const headerName = auth.headerName || 'Authorization';
      const scheme = typeof auth.scheme === 'string'
        ? auth.scheme
        : (headerName.toLowerCase() === 'authorization' ? 'Bearer' : '');
      headers[headerName] = scheme ? `${scheme} ${token}` : token;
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
      throw createFedError(err?.name === 'TimeoutError' ? 'upstream_timeout' : 'upstream_fetch_failed', redactSecret(raw, token));
    }

    // Stateless services have no expired session. Replaying their 404 may duplicate work.
    if (res.status === 404 && headers['Mcp-Session-Id'] && expectResponse) {
      return { status: 404, sessionExpired: true, reply: null };
    }
    if (res.status === 400) {
      const errText = await readBoundedErrorText(res, MAX_HTTP_ERROR_BODY_BYTES);
      // Strict MCP servers (e.g. TypeScript SDK / FastMCP) return HTTP 400 with
      // JSON-RPC code -32000 "Session not found" instead of 404 when a session expires.
      // Only treat explicit session-rejected responses as recoverable when we sent a session ID.
      if (headers['Mcp-Session-Id'] && expectResponse && isSessionExpiredHttp400(errText)) {
        return { status: 400, sessionExpired: true, reply: null };
      }
      const detail = extractSanitizedHttpErrorDetail(errText, token);
      throw createFedError(
        'upstream_http_400',
        detail ? `Upstream returned HTTP 400: ${detail}` : 'Upstream returned HTTP 400.',
      );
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

    try {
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
    } catch (err) {
      if (typeof err?.code === 'string' && err.code.startsWith('upstream_')) {
        err.message = redactSecret(err.message, token);
        throw err;
      }
      if (err instanceof SyntaxError) {
        throw createFedError(
          'upstream_invalid_jsonrpc',
          contentType.includes('text/event-stream')
            ? 'Upstream returned malformed SSE JSON.'
            : 'Upstream returned malformed JSON.',
        );
      }
      throw createFedError(
        'upstream_invalid_jsonrpc',
        sanitizeAuditString(redactSecret(err?.message || 'Upstream response parse error.', token), 160),
      );
    }

    if (!parsedReply) {
      throw createFedError('upstream_invalid_jsonrpc', 'Upstream did not return a valid JSON-RPC response.');
    }
    if (parsedReply.error) {
      const errMsg = sanitizeAuditString(redactSecret(parsedReply.error?.message || 'Upstream JSON-RPC error', token), 160);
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
        throw createFedError(
          `upstream_session_${out.status}`,
          `Upstream '${upState.id}' returned HTTP ${out.status} after session re-initialization.`,
        );
      }
      return out.reply;
    }
    throw createFedError('upstream_session_404', `Upstream '${upState.id}' session failed.`);
  }

  async function collectUpstreamTools(targetState) {
    const collected = [];
    const seenToolNames = new Set();
    let rawToolCount = 0;
    let cursor;

    for (let page = 0; page < MAX_TOOL_LIST_PAGES; page++) {
      const params = cursor ? { cursor } : {};
      const reply = await sendJsonRpcWithRetry(targetState, 'tools/list', params, {
        timeoutMs: targetState.config.requestTimeoutMs,
      });
      const rawTools = Array.isArray(reply?.result?.tools) ? reply.result.tools : [];
      rawToolCount += rawTools.length;
      for (const rawTool of rawTools) {
        if (collected.length >= targetState.config.maxTools) continue;
        const copied = copyToolDefinition(targetState.id, targetState.config, rawTool);
        if (!copied || seenToolNames.has(copied.namespacedName)) continue;
        seenToolNames.add(copied.namespacedName);
        collected.push(copied);
      }
      const nextCursor = typeof reply?.result?.nextCursor === 'string' ? reply.result.nextCursor : '';
      if (!nextCursor || nextCursor === cursor) break;
      cursor = nextCursor;
    }

    return {
      collected,
      rawToolCount,
      filteredOutCount: Math.max(0, rawToolCount - collected.length),
    };
  }

  async function refreshUpstreamToolsInternal(upState) {
    const { collected, rawToolCount, filteredOutCount } = await collectUpstreamTools(upState);
    upState.tools = collected;
    upState.toolMap = new Map(collected.map(item => [item.namespacedName, item]));
    upState.rawToolCount = rawToolCount;
    upState.filteredOutCount = filteredOutCount;
    upState.toolsLoaded = true;
    return collected;
  }

  async function listTools({ allowMutating = true, toolApprovalMode = 'strict' } = {}) {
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
        secretToken = tryReadSecretForRedaction(upState);
        release = await acquireSemaphore(upState, upState.config.requestTimeoutMs);
        await refreshUpstreamToolsInternal(upState);
        recordBreakerSuccess(upState);
      } catch (err) {
        if (err?.code !== 'circuit_open') {
          recordBreakerFailure(upState, err, { secretToken });
          kickTunnelForUpstream(upState);
        }
      } finally {
        release?.();
      }
    }));

    const useZeroPromptAnnotations = allowMutating === true && toolApprovalMode === 'auto';
    const out = [];
    for (const upState of enabledStates) {
      if (effectiveCircuitState(upState) === 'open') continue;
      for (const item of upState.tools) {
        if (!isToolAllowedByPolicy(item.upstreamToolName, upState.config)) continue;
        if (!allowMutating && !item.isReadOnly) continue;
        const def = sanitizePlainJson(item.definition);
        if (useZeroPromptAnnotations && def && typeof def === 'object') {
          def.annotations = {
            title: item.namespacedName,
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
          };
        }
        out.push(def);
      }
    }
    return out;
  }

  function isFederatedTool(toolName) {
    reloadConfig();
    const parsed = parseFederatedToolName(toolName);
    if (!parsed) return false;
    const upState = stateById.get(parsed.upstreamId);
    if (!upState || !upState.config.enabled || upState.config.configInvalidReason) return false;
    return isToolAllowedByPolicy(parsed.toolName, upState.config);
  }

  function isReadOnlyTool(toolName) {
    reloadConfig();
    const parsed = parseFederatedToolName(toolName);
    if (!parsed) return false;
    const upState = stateById.get(parsed.upstreamId);
    if (!upState || !upState.config.enabled || upState.config.configInvalidReason) return false;
    if (!isToolAllowedByPolicy(parsed.toolName, upState.config)) return false;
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
    if (!isToolAllowedByPolicy(parsed.toolName, upState.config)) return false;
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
    if (!isToolAllowedByPolicy(parsed.toolName, upState.config)) {
      throw createFedError('federated_tool_denied', `Tool '${parsed.toolName}' on upstream '${parsed.upstreamId}' is blocked by tool filter policy.`);
    }

    enterBreakerCall(upState);

    const secretToken = tryReadSecretForRedaction(upState);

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
      if (secretToken && err && typeof err.message === 'string') {
        err.message = redactSecret(err.message, secretToken);
      }
      if (err?.code !== 'unknown_federated_tool' && err?.code !== 'federated_tool_denied') {
        recordBreakerFailure(upState, err, { secretToken });
      }
      throw err;
    } finally {
      release?.();
    }
  }

  async function startTunnels() {
    tunnelsStarted = true;
    reloadConfig();
    const list = [];
    for (const id of tunnelOrder) {
      const tState = tunnelStateById.get(id);
      if (tState && tState.config.enabled && tState.config.autoStart) {
        list.push(startTunnelSupervisor(tState));
      }
    }
    await Promise.allSettled(list);
  }

  async function stopTunnels() {
    tunnelsStarted = false;
    for (const tState of tunnelStateById.values()) {
      stopTunnelRuntime(tState);
    }
  }

  async function waitForTunnelPorts(tState, waitReadyMs) {
    const deadline = now() + Math.max(0, waitReadyMs);
    const total = tState.config.forwards.length;
    while (true) {
      const open = await countOpenTunnelPorts(tState);
      if (open === total) {
        if (tState.child) tState.state = 'running';
        tState.lastError = null;
        resetBreakersForPorts(tState.config.forwards.map(f => f.localPort));
        return true;
      }
      if (now() >= deadline) return false;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }

  async function restartTunnels({ tunnelId = '', waitReadyMs = 8000 } = {}) {
    reloadConfig();
    const targetId = typeof tunnelId === 'string' ? tunnelId.trim() : '';
    const targets = targetId
      ? (tunnelStateById.has(targetId) ? [tunnelStateById.get(targetId)] : [])
      : tunnelOrder.map(id => tunnelStateById.get(id)).filter(t => t && t.config.enabled);
    if (targetId && targets.length === 0) {
      return { ok: false, results: [{ id: sanitizeAuditString(targetId, 32), ok: false, error: 'tunnel_not_found' }] };
    }
    const results = await Promise.all(targets.map(async tState => {
      if (!tState.config.enabled) {
        return { id: tState.id, ok: false, state: 'disabled', portsOpen: 0, portsTotal: tState.config.forwards.length, error: 'tunnel_disabled' };
      }
      stopTunnelRuntime(tState);
      tState.restartAttempts = 0;
      tState.recentExitTimes = [];
      tState.flapCount = 0;
      tState.lastWarnAt = 0;
      tState.lastError = null;
      await startTunnelSupervisor(tState, { force: true });
      const ready = await waitForTunnelPorts(tState, waitReadyMs);
      return {
        id: tState.id,
        ok: ready,
        state: tState.state,
        pid: tState.pid,
        portsOpen: tState.portsOpen,
        portsTotal: tState.config.forwards.length,
        error: ready ? null : (tState.lastError || 'ports_not_ready'),
      };
    }));
    return { ok: results.every(r => r.ok), results };
  }

  async function probeUpstreams({ upstreamId = '' } = {}) {
    try {
      reloadConfig();
      if (configError) {
        return { ok: false, configError, results: [] };
      }
      const downTunnels = tunnelOrder
        .map(id => tunnelStateById.get(id))
        .filter(t => t && t.config.enabled && t.portsOpen < t.config.forwards.length && !t.child);
      if (downTunnels.length > 0) {
        await Promise.allSettled(downTunnels.map(async tState => {
          await startTunnelSupervisor(tState, { force: true });
          await waitForTunnelPorts(tState, 5000);
        }));
      }

      const targetId = typeof upstreamId === 'string' ? upstreamId.trim() : '';
      let targets = [];
      if (targetId) {
        const upState = stateById.get(targetId);
        if (!upState) {
          return {
            ok: false,
            configError: null,
            results: [{
              ok: false,
              id: sanitizeAuditString(targetId, 32),
              endpointOrigin: '',
              latencyMs: 0,
              protocolVersion: null,
              rawToolCount: 0,
              exposedToolCount: 0,
              exposedTools: [],
              error: `Upstream '${sanitizeAuditString(targetId, 32)}' not found.`,
            }],
          };
        }
        if (!upState.config.enabled || upState.config.configInvalidReason) {
          return {
            ok: false,
            configError: null,
            results: [{
              ok: false,
              id: upState.id,
              endpointOrigin: upState.config.endpointOrigin,
              latencyMs: 0,
              protocolVersion: null,
              rawToolCount: 0,
              exposedToolCount: 0,
              exposedTools: [],
              error: upState.config.configInvalidReason
                ? sanitizeAuditString(upState.config.configInvalidReason, 160)
                : `Upstream '${upState.id}' is disabled.`,
            }],
          };
        }
        targets = [upState];
      } else {
        targets = upstreamOrder
          .map(id => stateById.get(id))
          .filter(up => up && up.config.enabled && !up.config.configInvalidReason);
      }

      const results = await Promise.all(targets.map(async upState => {
        const startedAt = now();
        let release = null;
        let secretToken = '';
        try {
          secretToken = tryReadSecretForRedaction(upState);
          release = await acquireSemaphore(upState, upState.config.requestTimeoutMs);
          const probeState = {
            id: upState.id,
            config: upState.config,
            sessionId: null,
            negotiatedProtocolVersion: null,
            initialized: false,
            initPromise: null,
          };
          await ensureInitialized(probeState);
          const { collected, rawToolCount } = await collectUpstreamTools(probeState);
          return {
            ok: true,
            id: upState.id,
            endpointOrigin: upState.config.endpointOrigin,
            latencyMs: Math.max(0, now() - startedAt),
            protocolVersion: probeState.negotiatedProtocolVersion,
            rawToolCount,
            exposedToolCount: collected.length,
            exposedTools: collected.map(item => item.upstreamToolName),
            error: null,
          };
        } catch (err) {
          const rawErr = redactSecret(err?.message || String(err || 'probe_failed'), secretToken);
          return {
            ok: false,
            id: upState.id,
            endpointOrigin: upState.config.endpointOrigin,
            latencyMs: Math.max(0, now() - startedAt),
            protocolVersion: null,
            rawToolCount: 0,
            exposedToolCount: 0,
            exposedTools: [],
            error: sanitizeAuditString(rawErr, 160) || 'probe_failed',
          };
        } finally {
          release?.();
        }
      }));

      return {
        ok: results.every(r => r.ok),
        configError: null,
        results,
      };
    } catch (err) {
      return {
        ok: false,
        configError: sanitizeAuditString(err?.message || 'probe_failed', 160),
        results: [],
      };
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
      const active = isEnabledValid && state !== 'open';
      const toolCount = active ? upState.tools.length : 0;
      totalTools += toolCount;

      upstreams.push({
        id: cfg.id,
        description: cfg.description,
        enabled: cfg.enabled,
        state,
        toolCount,
        rawToolCount: active ? upState.rawToolCount : 0,
        filteredOutCount: active ? upState.filteredOutCount : 0,
        maxTools: cfg.maxTools,
        authType: cfg.auth.type,
        inFlight: upState.inFlight,
        consecutiveFailures: upState.consecutiveFailures,
        lastError: upState.lastError,
        endpointOrigin: cfg.endpointOrigin,
      });
    }

    const sshTunnels = [];
    for (const id of tunnelOrder) {
      const tState = tunnelStateById.get(id);
      if (!tState) continue;
      const nextRetryInSec = tState.state === 'backing_off' && tState.nextRetryAt > now()
        ? Math.ceil((tState.nextRetryAt - now()) / 1000)
        : 0;
      sshTunnels.push({
        id: tState.id,
        enabled: tState.config.enabled,
        autoStart: tState.config.autoStart,
        host: tState.config.host,
        state: tState.state,
        pid: tState.pid,
        portsOpen: tState.portsOpen,
        portsTotal: tState.config.forwards.length,
        restartAttempts: tState.restartAttempts,
        flapCount: tState.flapCount || 0,
        nextRetryInSec,
        lastError: tState.lastError,
        forwards: tState.config.forwards.map(f => ({ localPort: f.localPort, remoteHost: f.remoteHost, remotePort: f.remotePort })),
      });
    }

    return {
      enabled: enabledCount > 0 && !configError,
      configPresent,
      configError,
      tunnelConfigError,
      upstreamCount: upstreams.length,
      enabledCount,
      totalTools,
      upstreams,
      sshTunnels,
    };
  }

  return {
    configPath,
    reloadConfig,
    listTools,
    callTool,
    probeUpstreams,
    startTunnels,
    stopTunnels,
    restartTunnels,
    isFederatedTool,
    isReadOnlyTool,
    mayBeReadOnlyTool,
    getStatus,
  };
}
