import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import * as releaseManager from './release-manager.mjs';

export const AUTO_UPDATE_STATE_FILENAME = 'auto-update-state.json';
export const AUTO_UPDATE_EVENTS_FILENAME = 'auto-update-events.jsonl';
export const AUTO_UPDATE_CONTROL_FILENAME = 'auto-update-control.json';

const REPOSITORY = 'Spartina-Technology/agent-continue';
const LATEST_RELEASE_URL = `https://api.github.com/repos/${REPOSITORY}/releases/latest`;
const ZIP_ASSET_NAME = 'agent-continue-windows-bridge.zip';
const SUMS_ASSET_NAME = 'SHA256SUMS';
const USER_AGENT = 'Agent-Continue-Bridge-Auto-Update';
const ALLOWED_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);
const METADATA_MAX_BYTES = 1024 * 1024;
const SUMS_MAX_BYTES = 64 * 1024;
const ZIP_MAX_BYTES = 128 * 1024 * 1024;
const ZIP_UNCOMPRESSED_MAX_BYTES = 256 * 1024 * 1024;
const METADATA_TIMEOUT_MS = 30_000;
const ZIP_TIMEOUT_MS = 120_000;
const STATE_MAX_BYTES = 64 * 1024;
const SEMVER_RE = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const RELEASE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/;
const STATE_KEYS = Object.freeze([
  'schemaVersion',
  'generation',
  'lastCheckAt',
  'lastResult',
  'latestVersion',
  'stagedReleaseId',
  'activeReleaseId',
  'lastError',
  'nextCheckAt',
]);
const OUTCOMES = new Set([
  'disabled',
  'unsupported-install',
  'skipped-not-due',
  'up-to-date',
  'staged',
  'updated',
  'deferred-busy',
  'failed',
]);
const ERROR_CODES = new Set([
  'disabled',
  'unsupported-install',
  'skipped-not-due',
  'up-to-date',
  'staged',
  'updated',
  'deferred-busy',
  'failed',
  'state-corrupt',
  'invalid-release',
  'not-newer',
  'asset-missing',
  'checksum-invalid',
  'download-failed',
  'zip-invalid',
  'stage-failed',
  'label-mismatch',
  'state-schema-unsupported',
  'installer-upgrade-required',
  'busy',
  'handoff-failed',
  'rollback-failed',
  'generation-stale',
]);
const activeCycles = new Map();

class AutoUpdateError extends Error {
  constructor(code, { version = null, retryable = false } = {}) {
    super(code);
    this.name = 'AutoUpdateError';
    this.code = ERROR_CODES.has(code) ? code : 'failed';
    this.version = version;
    this.retryable = retryable;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isAllowedHttpsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && ALLOWED_HOSTS.has(url.hostname.toLowerCase())
      && !url.username && !url.password && (!url.port || url.port === '443');
  } catch {
    return false;
  }
}

function isFixedReleaseAssetUrl(value, version, name) {
  if (!isAllowedHttpsUrl(value)) return false;
  try {
    const url = new URL(value);
    return url.pathname === `/${REPOSITORY}/releases/download/v${version}/${name}`;
  } catch {
    return false;
  }
}

export function parseSemver(value) {
  if (typeof value !== 'string') return null;
  const match = SEMVER_RE.exec(value);
  if (!match) return null;
  const parsed = {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
  return Object.values(parsed).every(Number.isSafeInteger) ? parsed : null;
}

export function compareSemver(a, b) {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) return null;
  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
  }
  return 0;
}

export function selectLatestFormalRelease(release, currentVersion) {
  if (!isPlainObject(release) || release.draft !== false || release.prerelease !== false
    || typeof release.tag_name !== 'string') {
    throw new AutoUpdateError('invalid-release');
  }
  const match = /^v([0-9]+\.[0-9]+\.[0-9]+)$/.exec(release.tag_name);
  const version = match ? match[1] : null;
  if (!parseSemver(version) || !parseSemver(currentVersion)) {
    throw new AutoUpdateError('invalid-release');
  }
  if (!Array.isArray(release.assets)) throw new AutoUpdateError('asset-missing');
  const zipAssets = release.assets.filter(asset => isPlainObject(asset) && asset.name === ZIP_ASSET_NAME);
  const sumsAssets = release.assets.filter(asset => isPlainObject(asset) && asset.name === SUMS_ASSET_NAME);
  if (zipAssets.length !== 1 || sumsAssets.length !== 1) throw new AutoUpdateError('asset-missing');
  const zip = zipAssets[0];
  const sums = sumsAssets[0];
  if (!isFixedReleaseAssetUrl(zip.browser_download_url, version, ZIP_ASSET_NAME)
    || !isFixedReleaseAssetUrl(sums.browser_download_url, version, SUMS_ASSET_NAME)) {
    throw new AutoUpdateError('invalid-release');
  }
  if (compareSemver(version, currentVersion) <= 0) throw new AutoUpdateError('not-newer', { version });
  return {
    version,
    tagName: release.tag_name,
    assets: {
      zip: { name: ZIP_ASSET_NAME, url: zip.browser_download_url },
      sums: { name: SUMS_ASSET_NAME, url: sums.browser_download_url },
    },
  };
}

export function parseSha256Sums(text, zipName) {
  if (typeof text !== 'string' || typeof zipName !== 'string' || !zipName || /[\\/\r\n]/.test(zipName)) {
    throw new AutoUpdateError('checksum-invalid');
  }
  const matches = [];
  for (const line of text.split(/\r\n|\n|\r/)) {
    if (!line.trim()) continue;
    const match = /^([a-f0-9]{64})[ \t]+\*?(\S+)$/.exec(line);
    if (!match) throw new AutoUpdateError('checksum-invalid');
    if (match[2] === zipName) matches.push(match[1]);
  }
  if (matches.length !== 1) throw new AutoUpdateError('checksum-invalid');
  return matches[0];
}

function hashBuffer(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function hashFile(filePath) {
  return hashBuffer(fs.readFileSync(filePath));
}

function removePartial(filePath) {
  try { fs.unlinkSync(filePath); } catch { /* best-effort partial cleanup */ }
}

function responseHeader(response, name) {
  const headers = response?.headers;
  if (typeof headers?.get === 'function') return headers.get(name);
  return headers?.[name] ?? headers?.[name.toLowerCase()] ?? null;
}

function responseLength(response) {
  const raw = responseHeader(response, 'content-length');
  if (raw === null || raw === undefined || raw === '') return null;
  if (!/^[0-9]+$/.test(raw)) throw new AutoUpdateError('download-failed');
  const length = Number(raw);
  if (!Number.isSafeInteger(length)) throw new AutoUpdateError('download-failed');
  return length;
}

function awaitWithSignal(promise, signal) {
  if (signal.aborted) {
    Promise.resolve(promise).catch(() => {});
    return Promise.reject(new AutoUpdateError('download-failed', { retryable: true }));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort);
      reject(new AutoUpdateError('download-failed', { retryable: true }));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

async function readResponseBounded(response, filePath, fd, maxBytes, signal) {
  let total = 0;
  const write = bytes => {
    total += bytes.length;
    if (total > maxBytes) throw new AutoUpdateError('download-failed', { retryable: false });
    if (signal.aborted) throw new AutoUpdateError('download-failed', { retryable: true });
    fs.writeSync(fd, bytes, 0, bytes.length, null);
  };
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await awaitWithSignal(reader.read(), signal);
        if (done) break;
        write(Buffer.from(value));
      }
      if (signal.aborted) throw new AutoUpdateError('download-failed', { retryable: true });
    } catch (error) {
      if (error instanceof AutoUpdateError) throw error;
      throw new AutoUpdateError('download-failed', { retryable: true });
    } finally {
      try { reader.releaseLock(); } catch { /* already released */ }
    }
  } else {
    try {
      write(Buffer.from(await awaitWithSignal(response.arrayBuffer(), signal)));
      if (signal.aborted) throw new AutoUpdateError('download-failed', { retryable: true });
    } catch (error) {
      if (error instanceof AutoUpdateError) throw error;
      throw new AutoUpdateError('download-failed', { retryable: true });
    }
  }
  return total;
}

export async function downloadBounded(url, dest, options = {}) {
  const maxBytes = Number.isSafeInteger(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : ZIP_MAX_BYTES;
  const timeoutMs = Number.isSafeInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : ZIP_TIMEOUT_MS;
  const maxRetries = Number.isInteger(options.maxRetries) ? Math.max(0, Math.min(2, options.maxRetries)) : 2;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const sleepImpl = options.sleepImpl ?? (ms => delay(ms));
  const requestHeaders = { ...(isPlainObject(options.headers) ? options.headers : {}) };
  for (const name of Object.keys(requestHeaders)) {
    if (['authorization', 'proxy-authorization'].includes(name.toLowerCase())) delete requestHeaders[name];
  }
  requestHeaders['User-Agent'] = USER_AGENT;
  if (typeof fetchImpl !== 'function' || typeof dest !== 'string' || !dest) throw new AutoUpdateError('download-failed');

  try {
    fs.mkdirSync(path.dirname(path.resolve(dest)), { recursive: true });
  } catch {
    throw new AutoUpdateError('download-failed');
  }
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    let currentUrl = url;
    let fd = null;
    let response = null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let redirects = 0;
      while (true) {
        if (!isAllowedHttpsUrl(currentUrl)) throw new AutoUpdateError('download-failed');
        response = await awaitWithSignal(fetchImpl(currentUrl, {
          method: 'GET',
          headers: {
            Accept: '*/*',
            ...requestHeaders,
          },
          redirect: 'manual',
          signal: controller.signal,
        }), controller.signal);
        if (!response || typeof response.status !== 'number') throw new AutoUpdateError('download-failed', { retryable: true });
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          const location = responseHeader(response, 'location');
          let nextUrl;
          try { nextUrl = new URL(location, currentUrl).href; } catch { throw new AutoUpdateError('download-failed'); }
          if (!location || redirects >= 5 || !isAllowedHttpsUrl(nextUrl)) {
            throw new AutoUpdateError('download-failed');
          }
          currentUrl = nextUrl;
          redirects += 1;
          try { await response.body?.cancel?.(); } catch { /* ignore */ }
          continue;
        }
        break;
      }

      if (response.status < 200 || response.status >= 300) {
        const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
        throw new AutoUpdateError('download-failed', { retryable });
      }
      const declaredLength = responseLength(response);
      if (declaredLength !== null && declaredLength > maxBytes) throw new AutoUpdateError('download-failed');

      fd = fs.openSync(dest, 'w', 0o600);
      const bytes = await readResponseBounded(response, dest, fd, maxBytes, controller.signal);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      clearTimeout(timer);
      return { bytes, sha256: hashFile(dest) };
    } catch (error) {
      const retryable = error instanceof AutoUpdateError ? error.retryable : true;
      if (attempt < maxRetries && retryable) {
        try { await response?.body?.cancel?.(); } catch { /* ignore */ }
        if (fd !== null) {
          try { fs.closeSync(fd); } catch { /* ignore */ }
        }
        removePartial(dest);
        await sleepImpl(1000 * (2 ** attempt));
        continue;
      }
      removePartial(dest);
      throw new AutoUpdateError('download-failed');
    } finally {
      clearTimeout(timer);
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
      if (fs.existsSync(dest) && !String(response?.status || '').match(/^2/)) removePartial(dest);
    }
  }
  throw new AutoUpdateError('download-failed');
}

const WINDOWS_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|CLOCK\$|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])$/i;

function zipInvalid() {
  return new AutoUpdateError('zip-invalid');
}

function entrySize(entry) {
  const size = Number(entry.Length ?? entry.size ?? entry.uncompressedSize ?? 0);
  if (!Number.isSafeInteger(size) || size < 0) throw zipInvalid();
  return size;
}

function entryAttributes(entry) {
  const raw = Number(entry.ExternalAttributes ?? entry.externalAttributes ?? entry.Attributes ?? entry.attributes ?? 0);
  if (!Number.isSafeInteger(raw)) throw zipInvalid();
  return raw >>> 0;
}

export function validateZipEntriesForExtraction(entries, options = {}) {
  if (!Array.isArray(entries)) throw zipInvalid();
  const allowedFiles = options.allowedFiles ?? releaseManager.REQUIRED_RELEASE_FILES;
  if (!Array.isArray(allowedFiles) || allowedFiles.length === 0) throw zipInvalid();
  const maxEntryBytes = options.maxEntryBytes ?? ZIP_MAX_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? ZIP_UNCOMPRESSED_MAX_BYTES;
  if (!Number.isSafeInteger(maxEntryBytes) || maxEntryBytes < 0
    || !Number.isSafeInteger(maxTotalBytes) || maxTotalBytes < 0) throw zipInvalid();

  const allowed = new Map();
  for (const file of allowedFiles) {
    if (typeof file !== 'string' || !file || file.includes('\\') || file.includes(':') || file.startsWith('/')) throw zipInvalid();
    const key = file.toLowerCase();
    if (allowed.has(key)) throw zipInvalid();
    allowed.set(key, file);
  }

  const seen = new Map();
  const selected = new Map();
  let total = 0;
  for (const entry of entries) {
    if (!isPlainObject(entry) || typeof entry.FullName !== 'string' || !entry.FullName || entry.FullName.includes('\0')) {
      throw zipInvalid();
    }
    const name = entry.FullName;
    if (name.length > 4096 || name.startsWith('/') || name.includes('\\') || name.includes(':')
      || /[<>"|?*\u0000-\u001f]/.test(name)) throw zipInvalid();
    const directory = name.endsWith('/');
    const pathName = directory ? name.slice(0, -1) : name;
    const segments = pathName.split('/');
    if (!segments.length || segments.some(segment => !segment || segment === '.' || segment === '..'
      || segment.endsWith('.') || segment.endsWith(' ')
      || WINDOWS_DEVICE_RE.test(segment.split('.')[0].replace(/[ .]+$/, '')))) throw zipInvalid();

    const attributes = entryAttributes(entry);
    const unixMode = (attributes >>> 16) & 0xffff;
    const fileType = unixMode & 0o170000;
    const dosAttributes = attributes & 0xffff;
    if (entry.IsSymbolicLink === true || entry.isSymbolicLink === true || (dosAttributes & 0x400)
      || fileType === 0o120000 || (fileType !== 0 && fileType !== 0o100000 && fileType !== 0o040000)) throw zipInvalid();

    const key = (directory ? pathName : name).toLowerCase();
    if (seen.has(key)) throw zipInvalid();
    seen.set(key, name);
    const size = entrySize(entry);
    if (size > maxEntryBytes) throw zipInvalid();
    total += size;
    if (total > maxTotalBytes) throw zipInvalid();

    if (allowedFiles.includes(name)) {
      if (directory) throw zipInvalid();
      selected.set(name, entry);
    }
  }
  if (selected.size !== allowed.size) throw zipInvalid();
  return allowedFiles.map(file => selected.get(file));
}

function runPowerShell(script, timeoutMs = ZIP_TIMEOUT_MS) {
  try {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    return execFileSync('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded,
    ], { encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 });
  } catch {
    throw zipInvalid();
  }
}

function powerShellPayload(payload) {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

function preflightZipWithPowerShell(zipPath) {
  const script = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.IO.Compression.FileSystem
$payload = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${powerShellPayload({ zipPath })}')) | ConvertFrom-Json
$archive = [System.IO.Compression.ZipFile]::OpenRead($payload.zipPath)
try {
  $rows = @()
  foreach ($entry in $archive.Entries) {
    $rows += [ordered]@{
      FullName = [string]$entry.FullName
      Length = [long]$entry.Length
      ExternalAttributes = [long][uint32]$entry.ExternalAttributes
    }
  }
  [Console]::Out.Write((ConvertTo-Json -InputObject @($rows) -Compress))
} finally {
  $archive.Dispose()
}
`;
  const output = runPowerShell(script).trim();
  try {
    const entries = JSON.parse(output || '[]');
    return Array.isArray(entries) ? entries : null;
  } catch {
    throw zipInvalid();
  }
}

function extractAllowlistWithPowerShell(zipPath, dest, files) {
  const filteredPath = `${zipPath}.allowlist.zip`;
  const payload = powerShellPayload({ zipPath, dest, files, filteredPath });
  const script = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$payload = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payload}')) | ConvertFrom-Json
$source = [System.IO.Compression.ZipFile]::OpenRead($payload.zipPath)
$output = [System.IO.File]::Create($payload.filteredPath)
$filtered = $null
try {
  $filtered = [System.IO.Compression.ZipArchive]::new($output, [System.IO.Compression.ZipArchiveMode]::Create, $true)
  foreach ($name in $payload.files) {
    $entry = $source.GetEntry($name)
    if ($null -eq $entry) { throw 'Required ZIP entry is missing.' }
    $target = $filtered.CreateEntry($name)
    $inputStream = $entry.Open()
    $targetStream = $target.Open()
    try { $inputStream.CopyTo($targetStream) } finally { $targetStream.Dispose(); $inputStream.Dispose() }
  }
  $filtered.Dispose()
  $filtered = $null
  $output.Dispose()
  [System.IO.Compression.ZipFile]::ExtractToDirectory($payload.filteredPath, $payload.dest)
} finally {
  if ($null -ne $filtered) { $filtered.Dispose() }
  $output.Dispose()
  $source.Dispose()
  if (Test-Path -LiteralPath $payload.filteredPath) { Remove-Item -LiteralPath $payload.filteredPath -Force }
}
`;
  try {
    runPowerShell(script);
  } finally {
    removePartial(filteredPath);
  }
}

function verifyExtractedAllowlist(dest, files) {
  let realRoot;
  try { realRoot = fs.realpathSync.native(dest); } catch { throw zipInvalid(); }
  for (const rel of files) {
    const fullPath = path.join(dest, ...rel.split('/'));
    let stat;
    try { stat = fs.lstatSync(fullPath); } catch { throw zipInvalid(); }
    if (!stat.isFile() || stat.isSymbolicLink()) throw zipInvalid();
    let realPath;
    try { realPath = fs.realpathSync.native(fullPath); } catch { throw zipInvalid(); }
    const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
    if (!realPath.toLowerCase().startsWith(rootPrefix.toLowerCase())) throw zipInvalid();
  }
}

export async function extractZipAllowlist(zipPath, dest, options = {}) {
  try {
    const stat = fs.lstatSync(zipPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > ZIP_MAX_BYTES) throw zipInvalid();
    const allowedFiles = options.allowedFiles ?? releaseManager.REQUIRED_RELEASE_FILES;
    const entries = options.entries ?? (typeof options.preflightImpl === 'function'
      ? await options.preflightImpl(zipPath, { allowedFiles })
      : process.platform === 'win32' ? preflightZipWithPowerShell(zipPath) : null);
    const selected = validateZipEntriesForExtraction(entries, { allowedFiles });
    if (typeof options.extractImpl === 'function') {
      await options.extractImpl(zipPath, dest, { entries: selected, allowedFiles });
    } else {
      if (process.platform !== 'win32') throw zipInvalid();
      extractAllowlistWithPowerShell(zipPath, dest, allowedFiles);
      verifyExtractedAllowlist(dest, allowedFiles);
    }
    return { entries: selected };
  } catch (error) {
    if (error instanceof AutoUpdateError) throw error;
    throw zipInvalid();
  }
}

function parseTimestamp(value) {
  if (value === null) return null;
  if (typeof value !== 'string') throw new AutoUpdateError('state-schema-unsupported');
  const match = TIMESTAMP_RE.exec(value);
  if (!match) throw new AutoUpdateError('state-schema-unsupported');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() !== year || date.getUTCMonth() + 1 !== month
    || date.getUTCDate() !== day || date.getUTCHours() !== hour || date.getUTCMinutes() !== minute
    || date.getUTCSeconds() !== second) throw new AutoUpdateError('state-schema-unsupported');
  return value;
}

function validReleaseId(value) {
  return value === null || (typeof value === 'string' && RELEASE_ID_RE.test(value));
}

function validateState(state) {
  if (!isPlainObject(state) || state.schemaVersion !== 1 || !Number.isInteger(state.generation) || state.generation < 0) return false;
  const keys = Object.keys(state);
  if (keys.length !== STATE_KEYS.length || keys.some(key => !STATE_KEYS.includes(key))) return false;
  if (state.lastResult !== null && !OUTCOMES.has(state.lastResult)) return false;
  if (state.latestVersion !== null && !parseSemver(state.latestVersion)) return false;
  if (!validReleaseId(state.stagedReleaseId) || !validReleaseId(state.activeReleaseId)) return false;
  if (state.lastError !== null && !ERROR_CODES.has(state.lastError)) return false;
  try {
    parseTimestamp(state.lastCheckAt);
    parseTimestamp(state.nextCheckAt);
  } catch {
    return false;
  }
  return true;
}

function readAutoUpdateStateDetailed(dataDir) {
  const statePath = path.join(dataDir, AUTO_UPDATE_STATE_FILENAME);
  let stat;
  try { stat = fs.lstatSync(statePath); } catch (error) {
    if (error?.code === 'ENOENT') return { state: null, diagnostic: null };
    return { state: null, diagnostic: 'state-corrupt' };
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > STATE_MAX_BYTES) {
    return { state: null, diagnostic: 'state-corrupt' };
  }
  try {
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return validateState(state) ? { state, diagnostic: null } : { state: null, diagnostic: 'state-corrupt' };
  } catch {
    return { state: null, diagnostic: 'state-corrupt' };
  }
}

export function readAutoUpdateState(dataDir) {
  return readAutoUpdateStateDetailed(dataDir).state;
}

function assertSafeDataDir(dataDir) {
  if (typeof dataDir !== 'string' || !dataDir) throw new AutoUpdateError('state-schema-unsupported');
  try {
    const stat = fs.lstatSync(dataDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new AutoUpdateError('state-schema-unsupported');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    fs.mkdirSync(dataDir, { recursive: true });
    const stat = fs.lstatSync(dataDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new AutoUpdateError('state-schema-unsupported');
  }
}

export function writeAutoUpdateState(dataDir, state) {
  const sanitized = Object.fromEntries(STATE_KEYS.map(key => [key, state?.[key] ?? null]));
  if (!Number.isInteger(sanitized.generation) || sanitized.generation < 0) sanitized.generation = 0;
  if (!validateState(sanitized)) throw new AutoUpdateError('state-schema-unsupported');
  try {
    assertSafeDataDir(dataDir);
    releaseManager.writeJsonAtomic(path.join(dataDir, AUTO_UPDATE_STATE_FILENAME), sanitized, { mode: 0o600 });
  } catch {
    throw new AutoUpdateError('state-schema-unsupported');
  }
  return sanitized;
}

export function readAutoUpdateControl(dataDir, env = process.env) {
  const fallback = { schemaVersion: 1, disabled: env?.AC_BRIDGE_AUTO_UPDATE === '0', generation: 0 };
  const controlPath = path.join(dataDir, AUTO_UPDATE_CONTROL_FILENAME);
  let stat;
  try { stat = fs.lstatSync(controlPath); } catch (error) {
    return error?.code === 'ENOENT' ? fallback : { schemaVersion: 1, disabled: true, generation: 0 };
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > STATE_MAX_BYTES) {
    return { schemaVersion: 1, disabled: true, generation: 0 };
  }
  try {
    const control = JSON.parse(fs.readFileSync(controlPath, 'utf8'));
    if (!isPlainObject(control) || Object.keys(control).length !== 3
      || control.schemaVersion !== 1 || typeof control.disabled !== 'boolean'
      || !Number.isInteger(control.generation) || control.generation < 0) {
      return { schemaVersion: 1, disabled: true, generation: 0 };
    }
    return { schemaVersion: 1, disabled: control.disabled, generation: control.generation };
  } catch {
    return { schemaVersion: 1, disabled: true, generation: 0 };
  }
}

function appendAutoUpdateEvent(dataDir, timestamp, generation, event, error = null) {
  if (!OUTCOMES.has(event) && !ERROR_CODES.has(event)) return;
  try {
    assertSafeDataDir(dataDir);
    const eventPath = path.join(dataDir, AUTO_UPDATE_EVENTS_FILENAME);
    try {
      const stat = fs.lstatSync(eventPath);
      if (!stat.isFile() || stat.isSymbolicLink()) return;
    } catch (error) {
      if (error?.code !== 'ENOENT') return;
    }
    const record = { timestamp, generation, event, ...(error && ERROR_CODES.has(error) ? { error } : {}) };
    fs.appendFileSync(eventPath, JSON.stringify(record) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'a' });
  } catch { /* event logging must not compromise the update transaction */ }
}

function normalizeNow(now) {
  const value = typeof now === 'function' ? now() : now ?? new Date();
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new AutoUpdateError('failed');
  return date.toISOString();
}

function emptyState(generation, activeReleaseId = null) {
  return {
    schemaVersion: 1,
    generation,
    lastCheckAt: null,
    lastResult: null,
    latestVersion: null,
    stagedReleaseId: null,
    activeReleaseId,
    lastError: null,
    nextCheckAt: null,
  };
}

function addHours(iso, hours) {
  return new Date(new Date(iso).getTime() + hours * 60 * 60 * 1000).toISOString();
}

function errorCode(error, fallback = 'failed') {
  if (error instanceof AutoUpdateError && ERROR_CODES.has(error.code)) return error.code;
  return fallback;
}

function sanitizedActivationError(value, fallback = 'handoff-failed') {
  return typeof value === 'string' && ERROR_CODES.has(value) ? value : fallback;
}

function validateCandidatePolicy(verified, version, currentVersion, supportedStateSchemaVersion) {
  const manifest = verified?.manifest;
  if (!isPlainObject(manifest) || manifest.schemaVersion !== 1 || manifest.releaseId !== verified.releaseId
    || manifest.version !== version || !verified.releaseId.startsWith(`${version}-`)
    || !Number.isInteger(manifest.stateSchemaVersion) || manifest.stateSchemaVersion < 1
    || typeof manifest.autoUpdateAllowMajor !== 'boolean' || typeof manifest.requiresInstallerUpgrade !== 'boolean') {
    throw new AutoUpdateError('invalid-release');
  }
  if (manifest.stateSchemaVersion > supportedStateSchemaVersion) throw new AutoUpdateError('state-schema-unsupported');
  const current = parseSemver(currentVersion);
  const candidate = parseSemver(version);
  if (!current || !candidate || compareSemver(version, currentVersion) <= 0) throw new AutoUpdateError('not-newer', { version });
  if (candidate.major > current.major && !manifest.autoUpdateAllowMajor) throw new AutoUpdateError('invalid-release');
  if (manifest.requiresInstallerUpgrade) throw new AutoUpdateError('installer-upgrade-required');
}

async function validateStagedCandidate(verified, version, currentVersion, stateSchemaVersion, inspectLabels) {
  if (!verified?.ok || verified.releaseId !== verified.manifest?.releaseId) throw new AutoUpdateError('stage-failed');
  let labels;
  try { labels = await inspectLabels(verified, version); } catch { throw new AutoUpdateError('label-mismatch'); }
  if (labels?.state !== 'LabelsMatch') throw new AutoUpdateError('label-mismatch');
  validateCandidatePolicy(verified, version, currentVersion, stateSchemaVersion);
  return verified;
}

async function verifyCurrentInstall({ installDir, currentReleaseId, currentVersion, stateSchemaVersion, verifyStagedRelease, inspectLabels }) {
  if (typeof installDir !== 'string' || !installDir || typeof currentReleaseId !== 'string'
    || !RELEASE_ID_RE.test(currentReleaseId) || !parseSemver(currentVersion)
    || !Number.isInteger(stateSchemaVersion) || stateSchemaVersion < 1
    || !currentReleaseId.startsWith(`${currentVersion}-`)) return false;
  let verified;
  try { verified = await verifyStagedRelease({ installDir, releaseId: currentReleaseId }); } catch { return false; }
  if (!verified?.ok || verified.releaseId !== currentReleaseId || verified.manifest?.version !== currentVersion) return false;
  try { return (await inspectLabels(verified, currentVersion))?.state === 'LabelsMatch'; } catch { return false; }
}

function assertDownloadedFile(filePath, maxBytes) {
  let stat;
  try { stat = fs.lstatSync(filePath); } catch { throw new AutoUpdateError('download-failed'); }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes) throw new AutoUpdateError('download-failed');
}

function nextCheckFor(outcome, completedAt, priorNextCheckAt = null) {
  if (outcome === 'disabled' || outcome === 'unsupported-install') return null;
  if (outcome === 'skipped-not-due') return priorNextCheckAt;
  if (outcome === 'up-to-date' || outcome === 'updated') return addHours(completedAt, 24);
  return addHours(completedAt, 1);
}

async function runCycle(options) {
  const installDir = options.installDir;
  const dataDir = options.dataDir ?? installDir;
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const readState = options.readState ?? readAutoUpdateState;
  const writeState = options.writeState ?? writeAutoUpdateState;
  const readControl = options.readControl ?? readAutoUpdateControl;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const downloadImpl = options.downloadImpl ?? downloadBounded;
  const extractImpl = options.extractImpl ?? extractZipAllowlist;
  const stageRelease = options.stageRelease ?? (stageOptions => releaseManager.stageImmutableRelease(stageOptions));
  const verifyStagedRelease = options.verifyStagedRelease
    ?? (verifyOptions => releaseManager.verifyImmutableReleaseDir(verifyOptions.installDir, verifyOptions.releaseId));
  const inspectLabels = options.inspectLabels
    ?? ((verified, version) => releaseManager.inspectReleaseLabels(verified, version));
  const isIdle = options.isIdle ?? (async () => true);
  const activate = options.activate;
  const tempRoot = options.tempRoot ?? os.tmpdir();

  let prior = null;
  let diagnostic = null;
  let generation = options.generation;
  let tempDir = null;
  let stagedReleaseId = null;
  let latestVersion = null;
  let activeReleaseId = typeof options.currentReleaseId === 'string' && RELEASE_ID_RE.test(options.currentReleaseId)
    ? options.currentReleaseId : null;
  let startAt;
  try {
    startAt = normalizeNow(now);
  } catch {
    return { outcome: 'failed', state: emptyState(0), lastError: 'failed' };
  }

  const finish = async (outcome, lastError = null, overrides = {}) => {
    const completedAt = normalizeNow(now);
    const priorNextCheckAt = overrides.priorNextCheckAt ?? prior?.nextCheckAt ?? null;
    const state = {
      ...(prior ?? emptyState(generation, activeReleaseId)),
      schemaVersion: 1,
      generation,
      lastCheckAt: completedAt,
      lastResult: outcome,
      latestVersion: overrides.latestVersion !== undefined ? overrides.latestVersion : latestVersion,
      stagedReleaseId: overrides.stagedReleaseId !== undefined ? overrides.stagedReleaseId : stagedReleaseId,
      activeReleaseId: overrides.activeReleaseId !== undefined ? overrides.activeReleaseId : activeReleaseId,
      lastError,
      nextCheckAt: overrides.nextCheckAt !== undefined ? overrides.nextCheckAt : nextCheckFor(outcome, completedAt, priorNextCheckAt),
    };
    try {
      await writeState(dataDir, state);
    } catch {
      outcome = 'failed';
      lastError = 'failed';
      state.lastResult = outcome;
      state.lastError = lastError;
      state.nextCheckAt = addHours(completedAt, 1);
    }
    appendAutoUpdateEvent(dataDir, completedAt, generation, outcome, lastError);
    return { outcome, state };
  };

  try {
    try {
      if (options.readState) {
        prior = await readState(dataDir);
      } else {
        const detailed = readAutoUpdateStateDetailed(dataDir);
        prior = detailed.state;
        diagnostic = detailed.diagnostic;
      }
      if (prior !== null && !validateState(prior)) {
        prior = null;
        diagnostic = 'state-corrupt';
      }
    } catch {
      prior = null;
      diagnostic = 'state-corrupt';
    }
    if (diagnostic) appendAutoUpdateEvent(dataDir, startAt, Number.isInteger(generation) ? generation : 0, diagnostic);

    if (generation === undefined) generation = prior ? prior.generation + 1 : 0;
    if (!Number.isInteger(generation) || generation < 0) {
      appendAutoUpdateEvent(dataDir, startAt, 0, 'generation-stale');
      return { outcome: 'failed', state: prior ?? emptyState(0), lastError: 'generation-stale' };
    }
    if (prior && generation <= prior.generation) {
      appendAutoUpdateEvent(dataDir, startAt, generation, 'generation-stale');
      return { outcome: 'failed', state: prior, lastError: 'generation-stale' };
    }

    activeReleaseId = typeof options.currentReleaseId === 'string' && RELEASE_ID_RE.test(options.currentReleaseId)
      ? options.currentReleaseId : prior?.activeReleaseId ?? null;
    stagedReleaseId = prior?.stagedReleaseId ?? null;
    latestVersion = prior?.latestVersion ?? null;

    const control = await readControl(dataDir, env);
    if (control?.disabled === true) {
      return await finish('disabled', null, { nextCheckAt: null });
    }

    const currentValid = await verifyCurrentInstall({
      installDir,
      currentReleaseId: options.currentReleaseId,
      currentVersion: options.currentVersion,
      stateSchemaVersion: options.stateSchemaVersion,
      verifyStagedRelease,
      inspectLabels,
    });
    if (!currentValid) {
      activeReleaseId = null;
      stagedReleaseId = null;
      latestVersion = null;
      return await finish('unsupported-install', 'unsupported-install', { nextCheckAt: null });
    }

    if (!options.force && prior?.nextCheckAt && new Date(startAt) < new Date(prior.nextCheckAt)) {
      return await finish('skipped-not-due');
    }

    fs.mkdirSync(tempRoot, { recursive: true });
    tempDir = fs.mkdtempSync(path.join(tempRoot, 'ac-bridge-auto-update-'));

    const reusePending = prior?.stagedReleaseId && ['staged', 'deferred-busy'].includes(prior.lastResult);
    if (reusePending) {
      stagedReleaseId = prior.stagedReleaseId;
      try {
        const verified = await verifyStagedRelease({ installDir, releaseId: stagedReleaseId });
        const version = verified?.manifest?.version;
        await validateStagedCandidate(verified, version, options.currentVersion, options.stateSchemaVersion, inspectLabels);
        latestVersion = version;
        let idle = false;
        try { idle = await isIdle({ installDir, currentReleaseId: options.currentReleaseId, generation }); } catch { throw new AutoUpdateError('handoff-failed'); }
        if (!idle) return await finish('deferred-busy', 'busy');
        if (typeof activate !== 'function') throw new AutoUpdateError('handoff-failed');
        let activation;
        try {
          activation = await activate({
            installDir,
            releaseId: stagedReleaseId,
            version,
            stagedReleaseId,
          });
        } catch {
          throw new AutoUpdateError('handoff-failed');
        }
        if (activation?.outcome === 'updated') {
          activeReleaseId = typeof activation.activeReleaseId === 'string' && RELEASE_ID_RE.test(activation.activeReleaseId)
            ? activation.activeReleaseId : stagedReleaseId;
          return await finish('updated', null, { activeReleaseId, stagedReleaseId: null });
        }
        if (activation?.outcome === 'deferred-busy') return await finish('deferred-busy', 'busy');
        return await finish('failed', sanitizedActivationError(activation?.lastError));
      } catch (error) {
        return await finish('failed', errorCode(error, 'stage-failed'));
      }
    }

    const releasePath = path.join(tempDir, 'latest-release.json');
    try {
      await downloadBounded(LATEST_RELEASE_URL, releasePath, {
        maxBytes: METADATA_MAX_BYTES,
        timeoutMs: METADATA_TIMEOUT_MS,
        fetchImpl,
        ...(options.sleepImpl ? { sleepImpl: options.sleepImpl } : {}),
      });
      assertDownloadedFile(releasePath, METADATA_MAX_BYTES);
    } catch {
      throw new AutoUpdateError('download-failed');
    }

    let release;
    try { release = JSON.parse(fs.readFileSync(releasePath, 'utf8')); } catch { throw new AutoUpdateError('invalid-release'); }
    let selected;
    try { selected = selectLatestFormalRelease(release, options.currentVersion); } catch (error) {
      if (error?.code === 'not-newer') {
        return await finish('up-to-date', null, { latestVersion: error.version, stagedReleaseId: null });
      }
      throw error;
    }
    latestVersion = selected.version;
    stagedReleaseId = null;

    const sumsPath = path.join(tempDir, SUMS_ASSET_NAME);
    const zipPath = path.join(tempDir, ZIP_ASSET_NAME);
    let zipDownload;
    try {
      await downloadImpl(selected.assets.sums.url, sumsPath, {
        maxBytes: SUMS_MAX_BYTES,
        timeoutMs: METADATA_TIMEOUT_MS,
        fetchImpl,
        ...(options.sleepImpl ? { sleepImpl: options.sleepImpl } : {}),
      });
      assertDownloadedFile(sumsPath, SUMS_MAX_BYTES);
      zipDownload = await downloadImpl(selected.assets.zip.url, zipPath, {
        maxBytes: ZIP_MAX_BYTES,
        timeoutMs: ZIP_TIMEOUT_MS,
        fetchImpl,
        ...(options.sleepImpl ? { sleepImpl: options.sleepImpl } : {}),
      });
      assertDownloadedFile(zipPath, ZIP_MAX_BYTES);
    } catch (error) {
      throw new AutoUpdateError(errorCode(error, 'download-failed'));
    }

    let expectedSha;
    try { expectedSha = parseSha256Sums(fs.readFileSync(sumsPath, 'utf8'), ZIP_ASSET_NAME); } catch (error) {
      throw new AutoUpdateError(errorCode(error, 'checksum-invalid'));
    }
    let actualSha;
    try { actualSha = zipDownload?.sha256 ?? hashFile(zipPath); } catch { throw new AutoUpdateError('checksum-invalid'); }
    if (actualSha !== expectedSha) throw new AutoUpdateError('checksum-invalid');

    const extractDir = path.join(tempDir, 'extracted');
    try {
      await extractImpl(zipPath, extractDir, { allowedFiles: releaseManager.REQUIRED_RELEASE_FILES });
    } catch (error) {
      throw new AutoUpdateError(errorCode(error, 'zip-invalid'));
    }

    let staged;
    try {
      staged = await stageRelease({
        installDir,
        sourceBridgeDir: path.join(extractDir, 'bridge'),
        sourceMcpPath: path.join(extractDir, 'native', 'desktop-commander', 'windows-full-mcp.mjs'),
        version: selected.version,
        bundleSha256: expectedSha,
      });
    } catch {
      throw new AutoUpdateError('stage-failed');
    }
    if (!staged?.ok || typeof staged.releaseId !== 'string' || !RELEASE_ID_RE.test(staged.releaseId)) {
      throw new AutoUpdateError('stage-failed');
    }
    stagedReleaseId = staged.releaseId;

    let verified;
    try { verified = await verifyStagedRelease({ installDir, releaseId: stagedReleaseId }); } catch { throw new AutoUpdateError('stage-failed'); }
    await validateStagedCandidate(verified, selected.version, options.currentVersion, options.stateSchemaVersion, inspectLabels);

    let idle = false;
    try { idle = await isIdle({ installDir, currentReleaseId: options.currentReleaseId, generation }); } catch { throw new AutoUpdateError('handoff-failed'); }
    if (!idle) return await finish('staged');

    if (typeof activate !== 'function') throw new AutoUpdateError('handoff-failed');
    let activation;
    try {
      activation = await activate({
        installDir,
        releaseId: stagedReleaseId,
        version: selected.version,
        stagedReleaseId,
      });
    } catch {
      throw new AutoUpdateError('handoff-failed');
    }
    if (activation?.outcome === 'updated') {
      activeReleaseId = typeof activation.activeReleaseId === 'string' && RELEASE_ID_RE.test(activation.activeReleaseId)
        ? activation.activeReleaseId : stagedReleaseId;
      return await finish('updated', null, { activeReleaseId, stagedReleaseId: null });
    }
    if (activation?.outcome === 'deferred-busy') return await finish('deferred-busy', 'busy');
    return await finish('failed', sanitizedActivationError(activation?.lastError));
  } catch (error) {
    return await finish('failed', errorCode(error));
  } finally {
    if (tempDir) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* best-effort temp cleanup */ }
    }
  }
}

export function runAutoUpdateCycle(options = {}) {
  const dataDir = options.dataDir ?? options.installDir;
  const key = typeof dataDir === 'string' ? path.resolve(dataDir).toLowerCase() : '';
  if (key && activeCycles.has(key)) {
    return Promise.resolve({ outcome: 'failed', state: null, lastError: 'generation-stale' });
  }
  const promise = runCycle(options).finally(() => {
    if (key) activeCycles.delete(key);
  });
  if (key) activeCycles.set(key, promise);
  return promise;
}
