import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const PIN_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ACCESS_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
const PENDING_FORM_TTL_MS = 10 * 60 * 1000;

const PIN_WINDOW_MS = 10 * 60 * 1000;
const PIN_LOCKOUT_MS = 10 * 60 * 1000;
const MAX_PIN_FAILURES = 10;

const ALLOWED_REDIRECT_HOSTS = new Set([
  'chatgpt.com',
  'chat.openai.com',
  'claude.ai',
  'claude.com',
  'gemini.google.com',
  'vertexaisearch.cloud.google.com',
  'oauth-redirect.googleusercontent.com',
  'oauth-redirect-sandbox.googleusercontent.com',
  'oauth-redirect-test.googleusercontent.com',
  'localhost',
  '127.0.0.1',
  '[::1]',
]);

const ALLOWED_REDIRECT_SUFFIXES = [
  '.openai.com',
  '.chatgpt.com',
  '.anthropic.com',
  '.claude.ai',
  '.claude.com',
  '.grok.com',
  '.x.ai',
];

const REDIRECT_HOSTS_FILENAME = 'allowed-redirect-hosts.json';

function generatePin() {
  const bytes = crypto.randomBytes(12);
  let out = '';
  for (let i = 0; i < 12; i++) {
    if (i > 0 && i % 4 === 0) out += '-';
    out += PIN_ALPHABET[bytes[i] % PIN_ALPHABET.length];
  }
  return out;
}

function generateToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function sha256Base64Url(input) {
  return crypto.createHash('sha256').update(String(input), 'utf8').digest('base64url');
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function normalizePin(value) {
  return String(value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function writeAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function matchesAllowedHost(host, pattern) {
  if (typeof pattern !== 'string' || typeof host !== 'string' || host.endsWith('.')) return false;
  const clean = pattern.trim().toLowerCase();
  if (!clean || clean.includes('/') || clean.includes(':') || clean.includes('..') || clean.includes('@') || /\s/.test(clean)) return false;
  const core = clean.startsWith('*.') ? clean.slice(2) : (clean.startsWith('.') ? clean.slice(1) : clean);
  if (!core || core.startsWith('.') || core.endsWith('.')) return false;
  if (clean.startsWith('*.')) {
    const suffix = `.${core}`;
    return host.endsWith(suffix) && host.length > suffix.length;
  }
  if (clean.startsWith('.')) {
    const suffix = `.${core}`;
    return host === core || host.endsWith(suffix);
  }
  return host === clean;
}

function nullMap(source) {
  const out = Object.create(null);
  if (source && typeof source === 'object') {
    for (const [key, value] of Object.entries(source)) {
      out[key] = value;
    }
  }
  return out;
}

function hasOwnKey(obj, key) {
  return Boolean(obj && typeof key === 'string' && key.length > 0 && Object.hasOwn(obj, key));
}

function parseBasicAuthHeader(authHeader) {
  if (typeof authHeader !== 'string' || !/^Basic\s+/i.test(authHeader)) return null;
  const b64 = authHeader.replace(/^Basic\s+/i, '').trim();
  if (!b64 || b64.length > 4096) return null;
  let decoded;
  try {
    decoded = Buffer.from(b64, 'base64').toString('utf8');
  } catch {
    return null;
  }
  const idx = decoded.indexOf(':');
  if (idx < 0) return null;
  const rawId = decoded.slice(0, idx);
  const rawSecret = decoded.slice(idx + 1);
  const decodeFormComp = s => {
    try { return decodeURIComponent(s.replace(/\+/g, '%20')); } catch { return s; }
  };
  return { clientId: decodeFormComp(rawId), clientSecret: decodeFormComp(rawSecret) };
}

export function isValidRedirectUri(uri, extraAllowedHosts = []) {
  if (typeof uri !== 'string' || uri.length < 8 || uri.length > 2048) return false;
  let parsed;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  if (parsed.hash || parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  if (!host || host.endsWith('.')) return false;
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
  if (parsed.protocol === 'http:') return isLoopback;
  if (parsed.protocol !== 'https:') return false;
  if (ALLOWED_REDIRECT_HOSTS.has(host)) return true;
  if (ALLOWED_REDIRECT_SUFFIXES.some(suffix => host === suffix.slice(1) || host.endsWith(suffix))) return true;
  for (const extra of extraAllowedHosts) {
    if (matchesAllowedHost(host, extra)) return true;
  }
  return false;
}

function loadExtraRedirectHosts(dataDir, staticHosts) {
  const merged = [...staticHosts];
  try {
    const file = path.join(dataDir, REDIRECT_HOSTS_FILENAME);
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'string' && item.trim()) merged.push(item.trim());
        }
      }
    }
  } catch { /* ignore malformed optional override file */ }
  return merged;
}

export function createOAuth21Server(options = {}) {
  const dataDir = options.dataDir;
  if (typeof dataDir !== 'string' || !dataDir) {
    throw new Error('oauth_data_dir_required');
  }
  const now = options.now ?? (() => Date.now());
  const staticAllowedHosts = Array.isArray(options.allowedRedirectHosts) ? options.allowedRedirectHosts : [];
  const onRejectedRedirect = typeof options.onRejectedRedirect === 'function' ? options.onRejectedRedirect : null;
  const maxDcrClients = Number.isInteger(options.maxDcrClients) && options.maxDcrClients > 0 ? options.maxDcrClients : 64;
  const dcrRateLimitPerMinute = Number.isInteger(options.dcrRateLimitPerMinute) && options.dcrRateLimitPerMinute > 0 ? options.dcrRateLimitPerMinute : 30;
  const dcrRegisterTimestamps = [];
  const stateFile = path.join(dataDir, 'oauth-state.json');
  const pinFile = path.join(dataDir, 'operator-pin.txt');
  const bearerFile = path.join(dataDir, 'bearer-token.txt');

  fs.mkdirSync(dataDir, { recursive: true });

  let operatorPin;
  if (fs.existsSync(pinFile)) {
    operatorPin = fs.readFileSync(pinFile, 'utf8').trim();
  }
  if (!operatorPin || normalizePin(operatorPin).length < 8) {
    operatorPin = generatePin();
    writeAtomic(pinFile, operatorPin + '\n');
  }

  let staticBearerToken;
  if (fs.existsSync(bearerFile)) {
    staticBearerToken = fs.readFileSync(bearerFile, 'utf8').trim();
  }
  if (!staticBearerToken || staticBearerToken.length < 32) {
    staticBearerToken = 'acb_' + generateToken(36);
    writeAtomic(bearerFile, staticBearerToken + '\n');
  }

  let state = { version: 1, clients: nullMap(), accessTokens: nullMap(), refreshTokens: nullMap() };
  if (fs.existsSync(stateFile)) {
    try {
      const loaded = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (loaded && typeof loaded === 'object') {
        state = {
          version: 1,
          clients: loaded.clients && typeof loaded.clients === 'object' ? nullMap(loaded.clients) : nullMap(),
          accessTokens: loaded.accessTokens && typeof loaded.accessTokens === 'object' ? nullMap(loaded.accessTokens) : nullMap(),
          refreshTokens: loaded.refreshTokens && typeof loaded.refreshTokens === 'object' ? nullMap(loaded.refreshTokens) : nullMap(),
        };
      }
    } catch { /* Start clean if corrupted */ }
  }

  const authCodes = new Map();
  const pendingForms = new Map();

  function pruneExpired() {
    const ts = now();
    let changed = false;
    for (const [token, rec] of Object.entries(state.accessTokens)) {
      if (!rec || rec.expiresAt <= ts) {
        delete state.accessTokens[token];
        changed = true;
      }
    }
    for (const [token, rec] of Object.entries(state.refreshTokens)) {
      if (!rec || rec.expiresAt <= ts) {
        delete state.refreshTokens[token];
        changed = true;
      }
    }
    for (const [code, rec] of authCodes.entries()) {
      if (!rec || rec.expiresAt <= ts) authCodes.delete(code);
    }
    for (const [nonce, rec] of pendingForms.entries()) {
      if (!rec || rec.expiresAt <= ts) pendingForms.delete(nonce);
    }
    if (changed) persistState();
  }

  function persistState() {
    writeAtomic(stateFile, JSON.stringify(state, null, 2) + '\n');
  }

  function getProtectedResourceMetadata(publicOrigin) {
    const origin = String(publicOrigin || '').replace(/\/+$/, '');
    return {
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ['header'],
      scopes_supported: ['mcp:tools', 'offline_access'],
    };
  }

  function getAuthorizationServerMetadata(publicOrigin) {
    const origin = String(publicOrigin || '').replace(/\/+$/, '');
    return {
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      revocation_endpoint: `${origin}/oauth/revoke`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: ['mcp:tools', 'offline_access'],
      authorization_response_iss_parameter_supported: true,
      service_documentation: 'https://github.com/Spartina-Technology/agent-continue',
    };
  }

  const pinFailures = { windowStart: 0, count: 0, lockedUntil: 0 };

  function handleRegister(body) {
    pruneExpired();
    const ts = now();
    while (dcrRegisterTimestamps.length && ts - dcrRegisterTimestamps[0] >= 60_000) {
      dcrRegisterTimestamps.shift();
    }
    if (dcrRegisterTimestamps.length >= dcrRateLimitPerMinute) {
      return {
        status: 429,
        body: { error: 'too_many_requests', error_description: 'Too many dynamic client registration requests; try again later.' },
      };
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return { status: 400, body: { error: 'invalid_client_metadata', error_description: 'JSON object required.' } };
    }
    if (Object.keys(state.clients).length >= maxDcrClients) {
      return {
        status: 429,
        body: { error: 'client_limit_exceeded', error_description: `Maximum ${maxDcrClients} registered OAuth clients reached. Revoke unused sessions in Bridge UI.` },
      };
    }
    const allowedHosts = loadExtraRedirectHosts(dataDir, staticAllowedHosts);
    const rawRedirects = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
    const invalidRedirects = rawRedirects.filter(u => !isValidRedirectUri(u, allowedHosts));
    if (!rawRedirects.length || rawRedirects.length > 16 || invalidRedirects.length > 0) {
      if (onRejectedRedirect) {
        for (const bad of invalidRedirects) {
          try {
            const h = new URL(String(bad)).hostname.toLowerCase();
            if (h) onRejectedRedirect(h);
          } catch { /* ignore unparseable URI */ }
        }
      }
      return {
        status: 400,
        body: { error: 'invalid_redirect_uri', error_description: 'At least one valid ChatGPT / Gemini / Claude / loopback redirect_uri is required.' },
      };
    }
    const clientName = typeof body.client_name === 'string' && body.client_name.trim()
      ? body.client_name.trim().slice(0, 120)
      : 'MCP Client';
    const requestedAuth = body.token_endpoint_auth_method;
    const tokenEndpointAuthMethod = (requestedAuth === 'client_secret_post' || requestedAuth === 'client_secret_basic')
      ? requestedAuth
      : 'none';
    const clientId = 'ac_client_' + generateToken(16);
    const clientSecret = tokenEndpointAuthMethod !== 'none' ? 'ac_sec_' + generateToken(24) : undefined;
    const issuedAt = Math.floor(now() / 1000);
    const record = {
      client_id: clientId,
      ...(clientSecret ? { client_secret: clientSecret } : {}),
      client_name: clientName,
      redirect_uris: rawRedirects,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: tokenEndpointAuthMethod,
      scope: typeof body.scope === 'string' && body.scope.trim() ? body.scope.trim() : 'mcp:tools',
      client_id_issued_at: issuedAt,
    };
    state.clients[clientId] = record;
    dcrRegisterTimestamps.push(ts);
    persistState();
    return { status: 201, body: record };
  }

  function validateAuthorizeParams(params) {
    pruneExpired();
    const clientId = params.get('client_id') || '';
    const redirectUri = params.get('redirect_uri') || '';
    const responseType = params.get('response_type') || '';
    const codeChallenge = params.get('code_challenge') || '';
    const codeChallengeMethod = params.get('code_challenge_method') || '';
    const stateParam = params.get('state') || '';
    const scope = params.get('scope') || 'mcp:tools';
    const resource = params.get('resource') || '';

    const client = hasOwnKey(state.clients, clientId) ? state.clients[clientId] : null;
    if (!client) {
      return { ok: false, status: 400, message: 'Unknown client_id. Complete Dynamic Client Registration first.' };
    }
    if (!client.redirect_uris.includes(redirectUri)) {
      return { ok: false, status: 400, message: 'redirect_uri does not match the registered client.' };
    }
    if (responseType !== 'code') {
      return { ok: false, status: 400, message: 'Unsupported response_type; only "code" is supported.' };
    }
    if (!codeChallenge || codeChallengeMethod !== 'S256') {
      return { ok: false, status: 400, message: 'OAuth 2.1 requires PKCE with code_challenge_method=S256.' };
    }
    return { ok: true, client, clientId, redirectUri, codeChallenge, stateParam, scope, resource };
  }

  function renderAuthorizeGet(params, errorMessage = '') {
    const checked = validateAuthorizeParams(params);
    if (!checked.ok) {
      return {
        status: checked.status,
        contentType: 'text/html; charset=utf-8',
        body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>Authorization Error — Agent Continue Bridge</title><style>:root{--grey-1:#f4f6fb;--paper:#ffffff;--ink:#0f172a;--body:#1e293b;--line:#c7d2e6;--danger:#c2410c}@media (prefers-color-scheme:dark){:root{--grey-1:#0b1020;--paper:#12192e;--ink:#f1f5f9;--body:#e2e8f0;--line:#33446e;--danger:#fda4af}}*{box-sizing:border-box}body{font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif;background:var(--grey-1);color:var(--ink);display:flex;min-height:100vh;align-items:center;justify-content:center;padding:16px;margin:0}main{width:100%;max-width:460px;background:var(--paper);border:1px solid var(--line);border-top:3px solid var(--danger);border-radius:8px;padding:24px;box-shadow:0 4px 16px rgba(15,23,42,.08)}h1{margin:0 0 10px;font-size:20px;font-weight:600;color:var(--danger)}p{margin:0;color:var(--body);font-size:14px;line-height:1.55}</style></head><body><main><h1>Authorization Error</h1><p>${escapeHtml(checked.message)}</p></main></body></html>`,
      };
    }
    pruneExpired();
    if (pendingForms.size >= 256) {
      pendingForms.delete(pendingForms.keys().next().value);
    }
    const nonce = generateToken(24);
    pendingForms.set(nonce, {
      clientId: checked.clientId,
      redirectUri: checked.redirectUri,
      codeChallenge: checked.codeChallenge,
      stateParam: checked.stateParam,
      scope: checked.scope,
      resource: checked.resource,
      expiresAt: now() + PENDING_FORM_TTL_MS,
    });
    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>Authorize Windows Bridge — Agent Continue</title>
  <style>
    :root {
      --font-sans: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif;
      --font-mono: 'JetBrains Mono', 'Cascadia Mono', Consolas, ui-monospace, Menlo, monospace;
      --grey-1: #f4f6fb;
      --paper: #ffffff;
      --paper-2: #eef2fa;
      --ink: #0f172a;
      --body: #1e293b;
      --secondary: #475569;
      --helper: #64748b;
      --line: #c7d2e6;
      --line-subtle: #dce3f0;
      --accent: #002FA7;
      --accent-hover: #1d4ed8;
      --accent-on: #ffffff;
      --accent-border: #002FA7;
      --accent-soft: #e0e7ff;
      --ok: #059669;
      --warn: #b45309;
      --warn-soft: #fffbeb;
      --warn-line: #fcd34d;
      --danger: #c2410c;
      --danger-soft: #fff1eb;
      --danger-line: #fb923c;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --grey-1: #0b1020;
        --paper: #12192e;
        --paper-2: #18223d;
        --ink: #f1f5f9;
        --body: #e2e8f0;
        --secondary: #94a3b8;
        --helper: #94a3b8;
        --line: #33446e;
        --line-subtle: #233052;
        --accent: #2563eb;
        --accent-hover: #3b82f6;
        --accent-on: #ffffff;
        --accent-border: #60a5fa;
        --accent-soft: rgba(59, 130, 246, 0.20);
        --ok: #34d399;
        --warn: #fcd34d;
        --warn-soft: rgba(245, 158, 11, 0.14);
        --warn-line: rgba(252, 211, 77, 0.45);
        --danger: #fda4af;
        --danger-soft: rgba(249, 115, 22, 0.16);
        --danger-line: rgba(251, 146, 60, 0.50);
      }
    }
    *, *::before, *::after { box-sizing: border-box; }
    body {
      font-family: var(--font-sans);
      background: var(--grey-1);
      color: var(--ink);
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px 16px;
      -webkit-font-smoothing: antialiased;
    }
    main {
      position: relative;
      width: 100%;
      max-width: 496px;
      background: var(--paper);
      border: 1px solid var(--line);
      border-radius: 8px;
      overflow: hidden;
      padding: 26px 24px 24px;
      box-shadow: 0 6px 24px rgba(15, 23, 42, 0.08);
    }
    main::before {
      content: "";
      position: absolute;
      inset: 0 0 auto 0;
      height: 3px;
      background: linear-gradient(90deg, #002FA7 0%, #10B981 55%, #FF6B35 100%);
    }
    .head-row { display: flex; align-items: center; gap: 10px; margin-bottom: 12px; }
    .brand-mark { width: 30px; height: 30px; flex: 0 0 30px; display: inline-flex; }
    .brand-mark svg { width: 100%; height: 100%; display: block; }
    .eyebrow {
      display: inline-block;
      padding: 3px 9px;
      border-radius: 6px;
      background: var(--accent-soft);
      border: 1px solid var(--line);
      font-family: var(--font-mono);
      font-size: 10.5px;
      font-weight: 600;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--ink);
    }
    h1 { margin: 0 0 8px; font-size: 23px; font-weight: 600; letter-spacing: -0.02em; line-height: 1.2; }
    p { margin: 0 0 16px; font-size: 13.5px; line-height: 1.55; color: var(--secondary); }
    .meta {
      background: var(--paper-2);
      border: 1px solid var(--line);
      border-top: 2px solid var(--accent-border);
      border-radius: 6px;
      margin-bottom: 16px;
      font-size: 12.5px;
      overflow: hidden;
    }
    .meta-row {
      display: grid;
      grid-template-columns: 112px minmax(0, 1fr);
      gap: 10px;
      padding: 8px 12px;
      border-bottom: 1px solid var(--line-subtle);
      word-break: break-all;
    }
    .meta-row:last-child { border-bottom: 0; }
    .meta-k { font-family: var(--font-mono); font-size: 10.5px; letter-spacing: 0.06em; text-transform: uppercase; color: var(--helper); padding-top: 2px; }
    .meta-v { color: var(--ink); font-family: var(--font-mono); font-size: 12px; }
    .warn {
      display: flex;
      align-items: flex-start;
      gap: 10px;
      background: var(--warn-soft);
      border: 1px solid var(--warn-line);
      border-left: 3px solid #FF6B35;
      border-radius: 6px;
      color: var(--ink);
      padding: 10px 12px;
      font-size: 12.5px;
      line-height: 1.55;
      margin-bottom: 16px;
    }
    .warn-sq { width: 8px; height: 8px; border-radius: 2px; flex: 0 0 8px; margin-top: 5px; background: #FF6B35; }
    .warn code { font-family: var(--font-mono); font-size: 12px; background: var(--paper); padding: 1px 5px; border: 1px solid var(--line); border-radius: 4px; }
    .err {
      background: var(--danger-soft);
      border: 1px solid var(--danger-line);
      border-left: 3px solid var(--danger);
      border-radius: 6px;
      color: var(--danger);
      padding: 10px 12px;
      font-size: 13px;
      margin-bottom: 14px;
    }
    label { display: block; font-size: 12.5px; font-weight: 600; margin-bottom: 6px; color: var(--ink); }
    input[type="password"] {
      width: 100%;
      padding: 10px 12px;
      border: 1px solid var(--line);
      border-radius: 6px;
      background: var(--paper-2);
      color: var(--ink);
      font-size: 14.5px;
      font-family: var(--font-mono);
      letter-spacing: 0.08em;
      font-variant-numeric: tabular-nums;
      margin-bottom: 16px;
    }
    input[type="password"]:focus { outline: none; border-color: var(--accent-border); background: var(--paper); }
    .actions { display: flex; gap: 10px; }
    button {
      flex: 1;
      padding: 10px 14px;
      border-radius: 6px;
      font-family: var(--font-sans);
      font-size: 13.5px;
      font-weight: 600;
      cursor: pointer;
      border: 1px solid var(--line);
      transition: background-color 0.15s, border-color 0.15s;
    }
    button:focus-visible { outline: 2px solid var(--accent-border); outline-offset: 2px; }
    .approve { background: var(--accent); color: var(--accent-on); border-color: var(--accent); }
    .approve:hover { background: var(--accent-hover); border-color: var(--accent-hover); }
    .deny { background: var(--paper); color: var(--ink); border-color: var(--line); }
    .deny:hover { background: var(--paper-2); border-color: var(--secondary); }
  </style>
</head>
<body>
  <main>
    <div class="head-row">
      <span class="brand-mark" aria-hidden="true"><svg viewBox="0 0 36 36" fill="none" aria-hidden="true"><defs><linearGradient id="ac-mark-g" x1="2" y1="2" x2="34" y2="34" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#002FA7"/><stop offset="100%" stop-color="#4F46E5"/></linearGradient></defs><rect x="2" y="2" width="32" height="32" rx="8" fill="url(#ac-mark-g)"/><path d="M9.5 18a8.5 8.5 0 0 1 13.7-6.7" stroke="#34D399" stroke-width="2.4" stroke-linecap="round"/><path d="M26.5 18a8.5 8.5 0 0 1-13.7 6.7" stroke="#A5B4FC" stroke-width="2.4" stroke-linecap="round"/><path d="M14.5 13l5 5-5 5" stroke="#ffffff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/><circle cx="24.5" cy="11.5" r="2.6" fill="#FF6B35" stroke="#ffffff" stroke-width="1.2"/></svg></span>
      <span class="eyebrow">Agent Continue Bridge · OAuth 2.1</span>
    </div>
    <h1>Authorize Remote Windows Control?</h1>
    <p>An AI client is requesting permission to call your local Windows Bridge (PowerShell, files, SSH, and optional Desktop Computer Use) on this PC.</p>
    <div class="meta">
      <div class="meta-row"><span class="meta-k">Client</span><span class="meta-v">${escapeHtml(checked.client.client_name)}</span></div>
      <div class="meta-row"><span class="meta-k">Redirect Host</span><span class="meta-v">${escapeHtml((() => { try { return new URL(checked.redirectUri).host; } catch { return checked.redirectUri; } })())}</span></div>
      <div class="meta-row"><span class="meta-k">Redirect URI</span><span class="meta-v">${escapeHtml(checked.redirectUri)}</span></div>
      <div class="meta-row"><span class="meta-k">Scope</span><span class="meta-v">${escapeHtml(checked.scope)}</span></div>
    </div>
    <div class="warn"><span class="warn-sq" aria-hidden="true"></span><span>Only approve if you initiated this connection from your own ChatGPT / Gemini / Claude / MCP account. Enter the local Operator PIN from your Windows system tray or <code>operator-pin.txt</code>.</span></div>
    ${errorMessage ? `<div class="err">${escapeHtml(errorMessage)}</div>` : ''}
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="nonce" value="${escapeHtml(nonce)}">
      <label for="pin">Local Operator PIN</label>
      <input id="pin" name="pin" type="password" autocomplete="off" placeholder="XXXX-XXXX-XXXX" required autofocus>
      <div class="actions">
        <button class="deny" type="submit" name="decision" value="deny" formnovalidate>Deny</button>
        <button class="approve" type="submit" name="decision" value="approve">Approve &amp; Connect</button>
      </div>
    </form>
  </main>
</body>
</html>`;
    return { status: 200, contentType: 'text/html; charset=utf-8', body: html };
  }

  function handleAuthorizePost(formParams, publicOrigin = '') {
    pruneExpired();
    const ts = now();
    if (ts < pinFailures.lockedUntil) {
      return {
        status: 429,
        contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><html lang="en"><body><h1>Too many attempts</h1><p>Too many invalid Operator PIN attempts. Try again later.</p></body></html>',
      };
    }
    const nonce = formParams.get('nonce') || '';
    const decision = formParams.get('decision') || 'deny';
    const submittedPin = formParams.get('pin') || '';
    const pending = pendingForms.get(nonce);
    if (!pending) {
      return { status: 400, contentType: 'text/html; charset=utf-8', body: '<h1>Authorization session expired. Please retry from your assistant.</h1>' };
    }
    pendingForms.delete(nonce);

    const redirect = new URL(pending.redirectUri);
    const cleanIssuer = typeof publicOrigin === 'string' && publicOrigin ? publicOrigin.replace(/\/+$/, '') : '';
    if (decision !== 'approve') {
      redirect.searchParams.set('error', 'access_denied');
      if (pending.stateParam) redirect.searchParams.set('state', pending.stateParam);
      if (cleanIssuer) redirect.searchParams.set('iss', cleanIssuer);
      return { status: 302, location: redirect.toString() };
    }
    if (!safeEqual(normalizePin(submittedPin), normalizePin(operatorPin))) {
      if (ts - pinFailures.windowStart >= PIN_WINDOW_MS) {
        pinFailures.windowStart = ts;
        pinFailures.count = 0;
      }
      pinFailures.count += 1;
      if (pinFailures.count >= MAX_PIN_FAILURES) {
        pinFailures.lockedUntil = ts + PIN_LOCKOUT_MS;
        return {
          status: 429,
          contentType: 'text/html; charset=utf-8',
          body: '<!doctype html><html lang="en"><body><h1>Too many attempts</h1><p>Too many invalid Operator PIN attempts. Try again later.</p></body></html>',
        };
      }
      const retryParams = new URLSearchParams({
        client_id: pending.clientId,
        redirect_uri: pending.redirectUri,
        response_type: 'code',
        code_challenge: pending.codeChallenge,
        code_challenge_method: 'S256',
        state: pending.stateParam,
        scope: pending.scope,
        resource: pending.resource,
      });
      return renderAuthorizeGet(retryParams, 'Invalid Operator PIN. Check your Windows tray or %LOCALAPPDATA%\\AgentContinueBridge\\operator-pin.txt.');
    }
    pinFailures.windowStart = 0;
    pinFailures.count = 0;
    pinFailures.lockedUntil = 0;
    const code = 'ac_code_' + generateToken(24);
    authCodes.set(code, {
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      scope: pending.scope,
      resource: pending.resource,
      expiresAt: ts + AUTH_CODE_TTL_MS,
    });
    redirect.searchParams.set('code', code);
    if (pending.stateParam) redirect.searchParams.set('state', pending.stateParam);
    if (cleanIssuer) redirect.searchParams.set('iss', cleanIssuer);
    return { status: 302, location: redirect.toString() };
  }

  function issueTokens(clientId, scope) {
    const ts = now();
    const familyId = generateToken(12);
    const accessToken = 'ac_at_' + generateToken(32);
    const refreshToken = 'ac_rt_' + generateToken(36);
    state.accessTokens[accessToken] = {
      clientId,
      scope,
      familyId,
      issuedAt: ts,
      expiresAt: ts + ACCESS_TOKEN_TTL_MS,
    };
    state.refreshTokens[refreshToken] = {
      clientId,
      scope,
      familyId,
      issuedAt: ts,
      expiresAt: ts + REFRESH_TOKEN_TTL_MS,
    };
    persistState();
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
      refresh_token: refreshToken,
      scope,
    };
  }

  function handleToken(params, authHeader = '') {
    pruneExpired();
    const grantType = params.get('grant_type') || '';
    const basic = parseBasicAuthHeader(authHeader);
    const paramClientId = params.get('client_id') || '';
    if (basic && paramClientId && basic.clientId !== paramClientId) {
      return { status: 401, body: { error: 'invalid_client' } };
    }
    if (basic && params.has('client_secret')) {
      return { status: 400, body: { error: 'invalid_request', error_description: 'Cannot mix HTTP Basic and body client authentication.' } };
    }
    const clientId = paramClientId || basic?.clientId || '';
    const clientSecret = params.get('client_secret') || basic?.clientSecret || '';

    if (grantType === 'authorization_code') {
      const code = params.get('code') || '';
      const redirectUri = params.get('redirect_uri') || '';
      const codeVerifier = params.get('code_verifier') || '';
      const rec = authCodes.get(code);
      if (!rec) return { status: 400, body: { error: 'invalid_grant', error_description: 'Authorization code invalid or expired.' } };
      authCodes.delete(code);
      if (rec.clientId !== clientId || rec.redirectUri !== redirectUri) {
        return { status: 400, body: { error: 'invalid_grant', error_description: 'client_id or redirect_uri mismatch.' } };
      }
      const client = hasOwnKey(state.clients, clientId) ? state.clients[clientId] : null;
      if (!client) return { status: 400, body: { error: 'invalid_client' } };
      if (client.token_endpoint_auth_method === 'client_secret_basic' && !basic) {
        return { status: 401, body: { error: 'invalid_client' } };
      }
      if (client.token_endpoint_auth_method === 'client_secret_post' && basic) {
        return { status: 401, body: { error: 'invalid_client' } };
      }
      const requiresSecret = client.token_endpoint_auth_method === 'client_secret_post'
        || client.token_endpoint_auth_method === 'client_secret_basic';
      if (requiresSecret && !safeEqual(clientSecret, client.client_secret || '')) {
        return { status: 401, body: { error: 'invalid_client' } };
      }
      if (!codeVerifier || !safeEqual(sha256Base64Url(codeVerifier), rec.codeChallenge)) {
        return { status: 400, body: { error: 'invalid_grant', error_description: 'PKCE code_verifier verification failed.' } };
      }
      return { status: 200, body: issueTokens(clientId, rec.scope) };
    }

    if (grantType === 'refresh_token') {
      const refreshToken = params.get('refresh_token') || '';
      const rec = hasOwnKey(state.refreshTokens, refreshToken) ? state.refreshTokens[refreshToken] : null;
      if (!rec || typeof rec !== 'object' || typeof rec.expiresAt !== 'number' || rec.expiresAt <= now() || !hasOwnKey(state.clients, rec.clientId)) {
        return { status: 400, body: { error: 'invalid_grant', error_description: 'Refresh token invalid or expired.' } };
      }
      if (clientId && rec.clientId !== clientId) {
        return { status: 400, body: { error: 'invalid_grant', error_description: 'client_id mismatch.' } };
      }
      const client = state.clients[rec.clientId];
      if (client.token_endpoint_auth_method === 'client_secret_basic' && !basic) {
        return { status: 401, body: { error: 'invalid_client' } };
      }
      if (client.token_endpoint_auth_method === 'client_secret_post' && basic) {
        return { status: 401, body: { error: 'invalid_client' } };
      }
      const requiresSecret = client.token_endpoint_auth_method === 'client_secret_post'
        || client.token_endpoint_auth_method === 'client_secret_basic';
      if (requiresSecret && !safeEqual(clientSecret, client.client_secret || '')) {
        return { status: 401, body: { error: 'invalid_client' } };
      }
      delete state.refreshTokens[refreshToken];
      return { status: 200, body: issueTokens(rec.clientId, rec.scope) };
    }

    return { status: 400, body: { error: 'unsupported_grant_type' } };
  }

  function handleRevoke(params) {
    const token = params.get('token') || '';
    let changed = false;
    let familyId = null;
    if (hasOwnKey(state.accessTokens, token)) {
      familyId = state.accessTokens[token]?.familyId || null;
      delete state.accessTokens[token];
      changed = true;
    }
    if (hasOwnKey(state.refreshTokens, token)) {
      familyId = familyId || state.refreshTokens[token]?.familyId || null;
      delete state.refreshTokens[token];
      changed = true;
    }
    if (familyId) {
      for (const [k, rec] of Object.entries(state.accessTokens)) {
        if (rec?.familyId === familyId) {
          delete state.accessTokens[k];
          changed = true;
        }
      }
      for (const [k, rec] of Object.entries(state.refreshTokens)) {
        if (rec?.familyId === familyId) {
          delete state.refreshTokens[k];
          changed = true;
        }
      }
    }
    if (changed) persistState();
    return { status: 200, body: { revoked: true } };
  }

  function verifyBearerToken(authHeader) {
    pruneExpired();
    if (typeof authHeader !== 'string' || !authHeader.trim()) {
      return { ok: false, reason: 'missing_header' };
    }
    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    if (!match) {
      return { ok: false, reason: 'invalid_scheme' };
    }
    const token = match[1];
    if (safeEqual(token, staticBearerToken)) {
      return { ok: true, principal: 'static-bearer', scope: 'mcp:tools' };
    }
    for (const [storedToken, rec] of Object.entries(state.accessTokens)) {
      if (safeEqual(token, storedToken) && rec && typeof rec.expiresAt === 'number' && rec.expiresAt > now() && hasOwnKey(state.clients, rec.clientId)) {
        const clientName = state.clients[rec.clientId]?.client_name || rec.clientId;
        return { ok: true, principal: `oauth:${clientName}`, clientId: rec.clientId, scope: rec.scope };
      }
    }
    return { ok: false, reason: 'unmatched_token' };
  }

  function revokeAll({ rotateStaticBearer = true } = {}) {
    state.accessTokens = nullMap();
    state.refreshTokens = nullMap();
    authCodes.clear();
    pendingForms.clear();
    if (rotateStaticBearer) {
      staticBearerToken = 'acb_' + generateToken(36);
      writeAtomic(bearerFile, staticBearerToken + '\n');
    }
    persistState();
  }

  function rotatePin() {
    operatorPin = generatePin();
    writeAtomic(pinFile, operatorPin + '\n');
    return operatorPin;
  }

  function listClients() {
    pruneExpired();
    const activeTokenCounts = new Map();
    for (const rec of Object.values(state.accessTokens)) {
      activeTokenCounts.set(rec.clientId, (activeTokenCounts.get(rec.clientId) || 0) + 1);
    }
    return Object.values(state.clients).map(client => ({
      clientId: client.client_id,
      clientName: client.client_name,
      issuedAt: client.client_id_issued_at,
      activeTokens: activeTokenCounts.get(client.client_id) || 0,
    }));
  }

  function getIdentitySnapshot() {
    const clients = listClients();
    const ts = now();
    return {
      oauthClientCount: clients.length,
      oauthClientNames: clients.map(c => c.clientName).filter(Boolean),
      activeOAuthTokenCount: clients.reduce((sum, c) => sum + (c.activeTokens || 0), 0),
      pinLockedUntil: pinFailures.lockedUntil > ts ? pinFailures.lockedUntil : null,
      hasStaticBearer: Boolean(staticBearerToken),
    };
  }

  return {
    getProtectedResourceMetadata,
    getAuthorizationServerMetadata,
    handleRegister,
    renderAuthorizeGet,
    handleAuthorizePost,
    handleToken,
    handleRevoke,
    verifyBearerToken,
    revokeAll,
    rotatePin,
    listClients,
    getIdentitySnapshot,
    getOperatorPin: () => operatorPin,
    getStaticBearerToken: () => staticBearerToken,
    files: { stateFile, pinFile, bearerFile },
  };
}
