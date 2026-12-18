import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const RELEASES_DIRNAME = 'releases';
export const STAGING_DIRNAME = '.staging';
export const LAUNCHER_DIRNAME = 'launcher';
export const CURRENT_RELEASE_FILENAME = 'current-release.json';
export const PREVIOUS_RELEASE_FILENAME = 'previous-release.json';
export const RELEASE_MANIFEST_FILENAME = 'release-manifest.json';
export const RELEASE_SCHEMA_VERSION = 1;
export const RELEASE_CAPABILITY = 'immutable-release-v1';
export const RELEASE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
export const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
export const MAX_POINTER_BYTES = 8192;
export const MAX_MANIFEST_BYTES = 65536;

export const REQUIRED_BRIDGE_FILES = Object.freeze([
  'bridge-events.mjs',
  'bridge-launcher.mjs',
  'continuity-diagnostics.mjs',
  'extension-pairing.mjs',
  'mcp-security.mjs',
  'mcp-stdio-launcher.mjs',
  'oauth-server.mjs',
  'one-click-engine.mjs',
  'public-endpoint.mjs',
  'release-manager.mjs',
  'streamable-http-server.mjs',
  'tunnel-supervisor.mjs',
  'upstream-mcp-federation.mjs',
  'worker-relay-client.mjs',
  'windows-bridge-cli.mjs',
  'AgentContinueBridgeTray.ps1',
  'Install-WindowsBridge.ps1',
  'Launch-BridgeTray.ps1',
  'Run-HiddenBridge.vbs',
]);

export const REQUIRED_RELEASE_FILES = Object.freeze([
  ...REQUIRED_BRIDGE_FILES.map(file => `bridge/${file}`),
  'native/desktop-commander/windows-full-mcp.mjs',
]);

export const CORE_RELEASE_ENTRYPOINT_FILES = Object.freeze([
  'bridge/bridge-launcher.mjs',
  'bridge/mcp-security.mjs',
  'bridge/streamable-http-server.mjs',
  'bridge/windows-bridge-cli.mjs',
  'native/desktop-commander/windows-full-mcp.mjs',
]);

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

export function isRegularNonSymlinkFile(filePath, maxBytes = Infinity) {
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    return st.size <= maxBytes;
  } catch {
    return false;
  }
}

export function isRegularNonSymlinkDir(dirPath) {
  try {
    const st = fs.lstatSync(dirPath);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

export function canonicalizeDataDir(dataDir, platform = process.platform) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new Error('bridge_data_dir_required');
  }
  let resolved = path.resolve(dataDir);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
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
      } catch { /* walk up */ }
    }
  }
  const sep = path.sep;
  const root = path.parse(resolved).root;
  if (resolved !== root && resolved.endsWith(sep)) {
    resolved = resolved.slice(0, -1);
  }
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function computeInstanceFencePath(dataDir, { scope = 'daemon', platform = process.platform, tmpDir = os.tmpdir() } = {}) {
  if (!/^[a-z0-9_-]{1,24}$/i.test(String(scope || ''))) {
    throw new Error('invalid_fence_scope');
  }
  const canonical = canonicalizeDataDir(dataDir, platform);
  const digest = crypto.createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 24);
  if (platform === 'win32') {
    return `\\\\.\\pipe\\AgentContinueBridge.${scope}.${digest}`;
  }
  return path.join(tmpDir, `ac-bridge-${scope}-${digest}.sock`);
}

function probeUnixSocketAlive(socketPath) {
  return new Promise(resolve => {
    let settled = false;
    const finish = alive => {
      if (settled) return;
      settled = true;
      resolve(alive);
    };
    const client = net.createConnection({ path: socketPath });
    client.setTimeout(500);
    client.once('connect', () => {
      client.destroy();
      finish(true);
    });
    client.once('timeout', () => {
      client.destroy();
      finish(true);
    });
    client.once('error', err => {
      client.destroy();
      if (err && (err.code === 'ECONNREFUSED' || err.code === 'ENOENT')) {
        finish(false);
      } else {
        finish(true);
      }
    });
  });
}

function listenFenceServer(fencePath) {
  return new Promise((resolve, reject) => {
    const server = net.createServer(socket => {
      // Pure mutual-exclusion kernel fence; reject any unauthenticated IPC stream immediately.
      socket.destroy();
    });
    const onError = err => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve(server);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen({ path: fencePath, exclusive: true });
  });
}

export async function acquireSingleInstanceFence({
  dataDir,
  scope = 'daemon',
  platform = process.platform,
  tmpDir = os.tmpdir(),
} = {}) {
  const fencePath = computeInstanceFencePath(dataDir, { scope, platform, tmpDir });
  let server = null;
  try {
    server = await listenFenceServer(fencePath);
  } catch (err) {
    const busy = err?.code === 'EADDRINUSE' || err?.code === 'EACCES' || (platform === 'win32' && err?.code === 'EBUSY');
    if (busy) {
      if (platform !== 'win32' && err?.code === 'EADDRINUSE') {
        const alive = await probeUnixSocketAlive(fencePath);
        if (!alive) {
          try { fs.unlinkSync(fencePath); } catch { /* raced with another cleaner */ }
          try {
            server = await listenFenceServer(fencePath);
          } catch (retryErr) {
            if (retryErr?.code === 'EADDRINUSE' || retryErr?.code === 'EACCES') {
              return { acquired: false, reason: 'already_running', fencePath };
            }
            throw retryErr;
          }
        } else {
          return { acquired: false, reason: 'already_running', fencePath };
        }
      } else {
        return { acquired: false, reason: 'already_running', fencePath };
      }
    } else {
      throw err;
    }
  }

  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    await new Promise(resolve => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
    if (platform !== 'win32') {
      try { fs.unlinkSync(fencePath); } catch { /* ignore */ }
    }
  };
  return { acquired: true, fencePath, server, release };
}

export function computeFileSha256(filePath) {
  if (!isRegularNonSymlinkFile(filePath)) {
    throw new Error(`release_file_invalid:${path.basename(String(filePath || ''))}`);
  }
  const bytes = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(bytes).digest('hex').toLowerCase();
}

export function assertPathWithinRoot(candidatePath, rootDir, platform = process.platform) {
  if (!isRegularNonSymlinkDir(rootDir)) {
    throw new Error('release_root_invalid');
  }
  const realRoot = fs.realpathSync.native(path.resolve(rootDir));
  const realCandidate = fs.realpathSync.native(path.resolve(candidatePath));
  const normRoot = platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const normCandidate = platform === 'win32' ? realCandidate.toLowerCase() : realCandidate;
  const sep = path.sep;
  const prefix = normRoot.endsWith(sep) ? normRoot : normRoot + sep;
  if (normCandidate !== normRoot && !normCandidate.startsWith(prefix)) {
    throw new Error('release_path_escape');
  }
  return realCandidate;
}

export function writeFileAtomic(filePath, contentBufferOrString, { mode = 0o600, maxRetries = 10 } = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  try {
    if (fs.lstatSync(filePath).isSymbolicLink()) {
      throw new Error('atomic_target_is_symlink');
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  const buf = Buffer.isBuffer(contentBufferOrString)
    ? contentBufferOrString
    : Buffer.from(String(contentBufferOrString), 'utf8');
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'wx', mode);
    fs.writeSync(fd, buf, 0, buf.length, 0);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        fs.renameSync(tmp, filePath);
        return;
      } catch (err) {
        const retryable = err && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY');
        if (!retryable || attempt === maxRetries) throw err;
        sleepSync(20 + attempt * 20);
      }
    }
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

export function writeJsonAtomic(filePath, value, options = {}) {
  const body = JSON.stringify(value, null, 2) + '\n';
  writeFileAtomic(filePath, body, options);
  return body;
}

export function computeReleaseId({ version = '5.14.0', filesSha256 = {}, bundleSha256 = '' } = {}) {
  const cleanVer = String(version || '5.14.0').trim().replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 32) || '0.0.0';
  let digest = '';
  if (typeof bundleSha256 === 'string' && SHA256_HEX_RE.test(bundleSha256.trim().toLowerCase())) {
    digest = bundleSha256.trim().toLowerCase();
  } else {
    const canonical = Object.keys(filesSha256)
      .sort()
      .map(key => `${key}:${filesSha256[key]}`)
      .join('\n');
    digest = crypto.createHash('sha256').update(canonical, 'utf8').digest('hex').toLowerCase();
  }
  const id = `${cleanVer}-${digest.slice(0, 12)}`;
  if (!RELEASE_ID_RE.test(id)) {
    throw new Error('invalid_computed_release_id');
  }
  return id;
}

function validateRelativeReleaseFile(rel) {
  if (typeof rel !== 'string' || !rel || rel.startsWith('/') || rel.includes('\\') || rel.includes(':')) {
    return false;
  }
  const parts = rel.split('/');
  return parts.every(part => part && part !== '.' && part !== '..');
}

export function verifyImmutableReleaseDir(installDir, releaseId, {
  requiredFiles = REQUIRED_RELEASE_FILES,
  expectedManifestSha256 = '',
  platform = process.platform,
} = {}) {
  if (typeof releaseId !== 'string' || !RELEASE_ID_RE.test(releaseId)) {
    return { ok: false, error: 'invalid_release_id', detail: 'Release ID format is invalid.' };
  }
  const releasesRoot = path.join(installDir, RELEASES_DIRNAME);
  if (!isRegularNonSymlinkDir(releasesRoot)) {
    return { ok: false, error: 'releases_root_missing', detail: 'Releases root directory is missing or invalid.' };
  }
  const releaseDir = path.join(releasesRoot, releaseId);
  if (!isRegularNonSymlinkDir(releaseDir)) {
    return { ok: false, error: 'release_dir_missing', detail: `Immutable release directory '${releaseId}' is missing or a symlink.` };
  }
  let realReleaseDir;
  try {
    realReleaseDir = assertPathWithinRoot(releaseDir, releasesRoot, platform);
  } catch {
    return { ok: false, error: 'release_dir_escape', detail: 'Immutable release directory escapes releases root.' };
  }

  const manifestPath = path.join(realReleaseDir, RELEASE_MANIFEST_FILENAME);
  if (!isRegularNonSymlinkFile(manifestPath, MAX_MANIFEST_BYTES)) {
    return { ok: false, error: 'manifest_missing', detail: 'release-manifest.json is missing, oversized, or a symlink.' };
  }
  let manifestBytes;
  let manifest;
  try {
    manifestBytes = fs.readFileSync(manifestPath);
    manifest = JSON.parse(manifestBytes.toString('utf8'));
  } catch {
    return { ok: false, error: 'manifest_corrupt', detail: 'release-manifest.json could not be parsed.' };
  }
  const actualManifestSha = crypto.createHash('sha256').update(manifestBytes).digest('hex').toLowerCase();
  if (expectedManifestSha256 && actualManifestSha !== String(expectedManifestSha256).toLowerCase()) {
    return { ok: false, error: 'manifest_hash_mismatch', detail: 'release-manifest.json digest does not match pointer.' };
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)
    || manifest.schemaVersion !== RELEASE_SCHEMA_VERSION
    || manifest.releaseId !== releaseId
    || !manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) {
    return { ok: false, error: 'manifest_invalid', detail: 'release-manifest.json failed schema validation.' };
  }

  const fileList = Array.isArray(requiredFiles) && requiredFiles.length > 0
    ? requiredFiles
    : Object.keys(manifest.files);
  if (fileList.length === 0) {
    return { ok: false, error: 'manifest_empty', detail: 'release-manifest.json declares no files.' };
  }
  const checkedPaths = new Set([...fileList, ...Object.keys(manifest.files)]);
  for (const rel of checkedPaths) {
    if (!validateRelativeReleaseFile(rel)) {
      return { ok: false, error: 'manifest_bad_path', detail: `Unsafe file path in manifest: ${rel}` };
    }
    const expectedHash = manifest.files[rel];
    if (typeof expectedHash !== 'string' || !SHA256_HEX_RE.test(expectedHash)) {
      return { ok: false, error: 'manifest_missing_hash', detail: `Missing or invalid SHA-256 entry for ${rel}` };
    }
    const fullPath = path.join(realReleaseDir, ...rel.split('/'));
    if (!isRegularNonSymlinkFile(fullPath)) {
      return { ok: false, error: 'release_file_missing', detail: `Missing or non-regular release file: ${rel}` };
    }
    try {
      assertPathWithinRoot(fullPath, realReleaseDir, platform);
    } catch {
      return { ok: false, error: 'release_file_escape', detail: `Release file escapes release directory: ${rel}` };
    }
    const actualHash = computeFileSha256(fullPath);
    if (actualHash !== expectedHash) {
      return { ok: false, error: 'release_file_hash_mismatch', detail: `SHA-256 mismatch for ${rel}` };
    }
  }

  return {
    ok: true,
    releaseId,
    releaseDir: realReleaseDir,
    manifest,
    manifestSha256: actualManifestSha,
    cliEntry: path.join(realReleaseDir, 'bridge', 'windows-bridge-cli.mjs'),
    mcpEntry: path.join(realReleaseDir, 'native', 'desktop-commander', 'windows-full-mcp.mjs'),
    trayEntry: path.join(realReleaseDir, 'bridge', 'AgentContinueBridgeTray.ps1'),
    vbsEntry: path.join(realReleaseDir, 'bridge', 'Run-HiddenBridge.vbs'),
  };
}

export function readReleasePointer(installDir, filename = CURRENT_RELEASE_FILENAME) {
  const pointerPath = path.join(installDir, filename);
  let st;
  try {
    st = fs.lstatSync(pointerPath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { exists: false, valid: false, pointer: null, error: 'not_found' };
    }
    return { exists: true, valid: false, pointer: null, error: 'pointer_unreadable' };
  }
  if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > MAX_POINTER_BYTES) {
    return { exists: true, valid: false, pointer: null, error: 'pointer_invalid_file' };
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(pointerPath, 'utf8'));
  } catch {
    return { exists: true, valid: false, pointer: null, error: 'pointer_corrupt_json' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { exists: true, valid: false, pointer: null, error: 'pointer_invalid_shape' };
  }
  const { schemaVersion, releaseId, relativeRoot, manifestSha256, version } = parsed;
  if (schemaVersion !== RELEASE_SCHEMA_VERSION
    || typeof releaseId !== 'string' || !RELEASE_ID_RE.test(releaseId)
    || relativeRoot !== `${RELEASES_DIRNAME}/${releaseId}`
    || typeof manifestSha256 !== 'string' || !SHA256_HEX_RE.test(manifestSha256)
    || typeof version !== 'string' || !version.trim()) {
    return { exists: true, valid: false, pointer: null, error: 'pointer_invalid_fields' };
  }
  return { exists: true, valid: true, pointer: parsed, error: null };
}

function assertNonSymlinkIfExists(dirPath, errorCode) {
  try {
    const st = fs.lstatSync(dirPath);
    if (!st.isDirectory() || st.isSymbolicLink()) {
      throw new Error(errorCode);
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
}

export function installLauncherShims({
  installDir,
  sourceBridgeDir,
  launcherFiles = [
    ['bridge-launcher.mjs', 'bridge-launcher.mjs'],
    ['mcp-stdio-launcher.mjs', 'windows-full-mcp.mjs'],
    ['Run-HiddenBridge.vbs', 'Launch-BridgeHidden.vbs'],
    ['Launch-BridgeTray.ps1', 'Launch-BridgeTray.ps1'],
  ],
} = {}) {
  assertNonSymlinkIfExists(installDir, 'BRIDGE_INSTALL_DIR_INVALID');
  fs.mkdirSync(installDir, { recursive: true });
  const launcherDir = path.join(installDir, LAUNCHER_DIRNAME);
  assertNonSymlinkIfExists(launcherDir, 'BRIDGE_LAUNCHER_DIR_INVALID');
  fs.mkdirSync(launcherDir, { recursive: true });
  const installed = {};
  for (const [srcName, dstName] of launcherFiles) {
    const srcPath = path.join(sourceBridgeDir, srcName);
    if (!isRegularNonSymlinkFile(srcPath)) {
      throw new Error(`BRIDGE_LAUNCHER_SOURCE_MISSING: Missing launcher shim source ${srcName}`);
    }
    const bytes = fs.readFileSync(srcPath);
    const dstPath = path.join(launcherDir, dstName);
    let unchanged = false;
    if (isRegularNonSymlinkFile(dstPath)) {
      try {
        unchanged = Buffer.compare(fs.readFileSync(dstPath), bytes) === 0;
      } catch { unchanged = false; }
    }
    if (!unchanged) {
      writeFileAtomic(dstPath, bytes, { mode: 0o644 });
    }
    installed[dstName] = dstPath;
  }
  return { launcherDir, installed };
}

export function stageImmutableRelease({
  installDir,
  sourceBridgeDir,
  sourceMcpPath,
  version = '5.14.0',
  bundleSha256 = '',
  releaseId = '',
  requiredFiles = REQUIRED_RELEASE_FILES,
  platform = process.platform,
} = {}) {
  assertNonSymlinkIfExists(installDir, 'BRIDGE_INSTALL_DIR_INVALID');
  fs.mkdirSync(installDir, { recursive: true });
  const releasesRoot = path.join(installDir, RELEASES_DIRNAME);
  assertNonSymlinkIfExists(releasesRoot, 'BRIDGE_RELEASES_ROOT_INVALID');
  fs.mkdirSync(releasesRoot, { recursive: true });
  const stagingParent = path.join(releasesRoot, STAGING_DIRNAME);
  assertNonSymlinkIfExists(stagingParent, 'BRIDGE_STAGING_ROOT_INVALID');
  fs.mkdirSync(stagingParent, { recursive: true });
  const stagingDir = path.join(stagingParent, `stage-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  fs.mkdirSync(stagingDir, { recursive: true });

  try {
    const filesSha256 = {};
    for (const rel of requiredFiles) {
      if (!validateRelativeReleaseFile(rel)) {
        throw new Error(`BRIDGE_STAGE_INVALID_PATH: ${rel}`);
      }
      let srcPath;
      if (rel.startsWith('bridge/')) {
        srcPath = path.join(sourceBridgeDir, rel.slice('bridge/'.length));
      } else if (rel === 'native/desktop-commander/windows-full-mcp.mjs') {
        srcPath = sourceMcpPath;
      } else {
        throw new Error(`BRIDGE_STAGE_UNSUPPORTED_PATH: ${rel}`);
      }
      if (!isRegularNonSymlinkFile(srcPath)) {
        throw new Error(`BRIDGE_STAGE_SOURCE_MISSING: Missing required release source ${rel}`);
      }
      const dstPath = path.join(stagingDir, ...rel.split('/'));
      fs.mkdirSync(path.dirname(dstPath), { recursive: true });
      fs.copyFileSync(srcPath, dstPath);
      filesSha256[rel] = computeFileSha256(dstPath);
    }

    const effectiveReleaseId = releaseId
      ? String(releaseId).trim()
      : computeReleaseId({ version, filesSha256, bundleSha256 });
    if (!RELEASE_ID_RE.test(effectiveReleaseId)) {
      throw new Error(`BRIDGE_STAGE_INVALID_RELEASE_ID: ${effectiveReleaseId}`);
    }

    const readOnlySupport = ['bridge/windows-bridge-cli.mjs', 'native/desktop-commander/windows-full-mcp.mjs']
      .every(rel => filesSha256[rel] && /^export const WORKSPACE_READ_ONLY_V1 = true;$/m.test(
        fs.readFileSync(path.join(stagingDir, rel), 'utf8')));
    const manifestObj = {
      schemaVersion: RELEASE_SCHEMA_VERSION,
      releaseId: effectiveReleaseId,
      version: String(version || '5.14.0'),
      capability: RELEASE_CAPABILITY,
      ...(readOnlySupport ? {workspacePolicyVersion:1} : {}),
      bundleSha256: SHA256_HEX_RE.test(String(bundleSha256 || '').toLowerCase())
        ? String(bundleSha256).toLowerCase()
        : '',
      createdAt: new Date().toISOString(),
      files: filesSha256,
    };
    const manifestBody = JSON.stringify(manifestObj, null, 2) + '\n';
    const manifestPath = path.join(stagingDir, RELEASE_MANIFEST_FILENAME);
    fs.writeFileSync(manifestPath, manifestBody, 'utf8');
    const manifestSha256 = crypto.createHash('sha256').update(Buffer.from(manifestBody, 'utf8')).digest('hex').toLowerCase();

    const finalDir = path.join(releasesRoot, effectiveReleaseId);
    if (fs.existsSync(finalDir)) {
      const existing = verifyImmutableReleaseDir(installDir, effectiveReleaseId, { requiredFiles, platform });
      if (!existing.ok) {
        throw new Error(`BRIDGE_RELEASE_INTEGRITY_MISMATCH: Existing release '${effectiveReleaseId}' failed verification (${existing.error}).`);
      }
      // Compare exact per-file hashes so an already-published immutable release is never mutated.
      for (const rel of requiredFiles) {
        if (existing.manifest.files[rel] !== filesSha256[rel]) {
          throw new Error(`BRIDGE_RELEASE_INTEGRITY_MISMATCH: Existing release '${effectiveReleaseId}' differs on ${rel}.`);
        }
      }
      return {
        ok: true,
        reused: true,
        releaseId: effectiveReleaseId,
        releaseDir: existing.releaseDir,
        manifest: existing.manifest,
        manifestSha256: existing.manifestSha256,
      };
    }

    fs.renameSync(stagingDir, finalDir);
    const verified = verifyImmutableReleaseDir(installDir, effectiveReleaseId, {
      requiredFiles,
      expectedManifestSha256: manifestSha256,
      platform,
    });
    if (!verified.ok) {
      throw new Error(`BRIDGE_RELEASE_VERIFY_FAILED: ${verified.detail}`);
    }
    return {
      ok: true,
      reused: false,
      releaseId: effectiveReleaseId,
      releaseDir: verified.releaseDir,
      manifest: verified.manifest,
      manifestSha256: verified.manifestSha256,
    };
  } finally {
    try {
      if (fs.existsSync(stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true });
    } catch { /* ignore cleanup failure */ }
  }
}

function restoreReleasePointer(installDir, filename, expected) {
  const target = path.join(installDir, filename);
  try {
    if (expected) {
      writeJsonAtomic(target, expected, { mode: 0o644 });
    } else {
      try { fs.unlinkSync(target); } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    const observed = readReleasePointer(installDir, filename);
    if (expected ? observed.valid && observed.pointer.releaseId === expected.releaseId &&
        observed.pointer.manifestSha256 === expected.manifestSha256 : !observed.exists) return;
  } catch {
    // Keep filesystem paths out of the reported failure.
  }
  throw new Error(`BRIDGE_RELEASE_ROLLBACK_FAILED: Could not confirm restoration of ${filename}.`);
}

// Publication owns the install fence. Release it before the child can request rollback.
export async function activateSupervisedLocalRelease({ child, observeDaemon, ...options }) {
  const { replaceLocalBridge } = await import('./bridge-launcher.mjs');
  const live = await observeDaemon();
  if (!child?.connected || child.exitCode !== null || live?.state !== 'Authenticated' ||
      !Number.isInteger(child.pid) || live.pid !== child.pid || !live.releaseId ||
      !Number.isInteger(live.port) || live.port < 1 || live.port > 65535) {
    return { ok:false, state:'unverified', child };
  }
  const publication = await activateImmutableRelease({
    ...options, rollbackOnFailure:true,
    observeDaemon: async () => {
      const current = await observeDaemon();
      if (!child.connected || current?.state !== 'Authenticated' || current.pid !== live.pid ||
          current.port !== live.port || current.releaseId !== live.releaseId) {
        throw new Error('BRIDGE_HANDOFF_DAEMON_CHANGED');
      }
      return current;
    },
  });
  if (!publication.ok) return { ok:false, state:'publication-failed', child, publication };
  if (live.releaseId === publication.activeReleaseId) return { ok:true, state:'unchanged', child };
  const result = await replaceLocalBridge(child, options.installDir, live.releaseId,
    publication.activeReleaseId, live.port, rollbackImmutableRelease);
  if (!['started','recovered'].includes(result.state)) {
    return { ok:false, state:result.state, child:result.child ?? child };
  }
  const expected = result.state === 'started' ? publication.activeReleaseId : live.releaseId;
  let observed;
  try { observed = await observeDaemon(); } catch { /* Preserve the live child on observation failure. */ }
  if (observed?.state !== 'Authenticated' || observed.pid !== result.child.pid ||
      observed.port !== live.port || observed.releaseId !== expected || !result.child.connected) {
    return { ok:false, state:'unverified', child:result.child };
  }
  return { ...result, ok:result.state === 'started', servingReleaseId:expected };
}

function label(file, pattern) {
  const hits = [...fs.readFileSync(file, 'utf8').matchAll(pattern)];
  return hits.length === 1 ? hits[0][2] : null;
}

export function inspectReleaseLabels(verified, version = verified.manifest.version) {
  const bridge = label(path.join(verified.releaseDir, 'bridge', 'streamable-http-server.mjs'),
    /^const BRIDGE_VERSION\s*=\s*(['"])(\d+\.\d+\.\d+)\1[ \t]*;?[ \t]*\r?$/gm);
  const mcp = label(verified.mcpEntry, /^export const SERVER_VERSION\s*=\s*(['"])(\d+\.\d+\.\d+)\1[ \t]*;?[ \t]*\r?$/gm);
  const manifest = verified.manifest.version;
  if (![version, manifest, bridge, mcp].every(v => typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v))) {
    return { state: 'LabelsUnavailable' };
  }
  const match = [bridge, mcp, manifest].every(v => v === version) && verified.releaseId.startsWith(version + '-');
  return { state: match ? 'LabelsMatch' : 'LabelsDiffer', version, manifest, bridge, mcp };
}

// Explicit, local diagnostics only. A valid digest does not establish that
// the daemon runs this build, or that its declared versions agree.
export function inspectInstalledReleases(installDir, runningId) {
  const files = [CURRENT_RELEASE_FILENAME, PREVIOUS_RELEASE_FILENAME];
  const read = file => readReleasePointer(installDir,file);
  const before = files.map(read);
  const inspect = entry => {
    if (!entry.valid) return {state: entry.exists ? 'invalid-pointer' : 'absent'};
    try {
      const {releaseId, manifestSha256, version} = entry.pointer;
      const verified = verifyImmutableReleaseDir(installDir, releaseId, {
        expectedManifestSha256: manifestSha256,
        requiredFiles: CORE_RELEASE_ENTRYPOINT_FILES,
      });
      if (!verified.ok) return {state:'unverified'};
      const labels = inspectReleaseLabels(verified,version);
      return {
        state:'files-verified',
        labels:labels.state,
        ...(labels.bridge ? {version:labels.version,bridge:labels.bridge,mcp:labels.mcp} : {}),
        declaresReadOnly:verified.manifest.workspacePolicyVersion === 1,
      };
    } catch { return {state:'unverified'}; }
  };
  const [selected,previous] = before.map(inspect);
  if (JSON.stringify(before) !== JSON.stringify(files.map(read))) {
    return {running:'unobserved',selected:{state:'changed'},previous:{state:'changed'}};
  }
  const known = typeof runningId === 'string' && /^\d+\.\d+\.\d+-[a-f0-9]{12}$/.test(runningId);
  const matched = before.map(item => known && item.valid && item.pointer.releaseId === runningId);
  const running = !known ? 'unobserved' : matched[0] ? 'selected' : matched[1] ? 'previous' : 'other';
  return {running,selected,previous};
}

function supportsSavedWorkspace(installDir, manifest) {
  if (manifest.workspacePolicyVersion === 1) return true;
  try {
    const config = JSON.parse(fs.readFileSync(path.join(installDir,'bridge-config.json'),'utf8'));
    return config?.workspaceReadOnly === undefined || config.workspaceReadOnly === false;
  } catch (err) { return err.code === 'ENOENT'; }
}

export async function activateImmutableRelease({
  installDir,
  releaseId,
  requireMatchingLabels = false,
  observeDaemon = null,
  preflightCheck = null,
  rollbackOnFailure = true,
  requiredFiles = REQUIRED_RELEASE_FILES,
  platform = process.platform,
  tmpDir = os.tmpdir(),
} = {}) {
  const fence = await acquireSingleInstanceFence({ dataDir: installDir, scope: 'install', platform, tmpDir });
  if (!fence.acquired) {
    throw new Error('BRIDGE_UPGRADE_IN_PROGRESS: Another Bridge installer or release switch is already running.');
  }
  try {
    const verified = verifyImmutableReleaseDir(installDir, releaseId, { requiredFiles, platform });
    if (!verified.ok) {
      throw new Error(`BRIDGE_RELEASE_INVALID: Cannot activate '${releaseId}' (${verified.error}: ${verified.detail})`);
    }
    if (!supportsSavedWorkspace(installDir, verified.manifest)) throw new Error('BRIDGE_WORKSPACE_UPGRADE_REQUIRED');
    if (requireMatchingLabels && inspectReleaseLabels(verified).state !== 'LabelsMatch') {
      throw new Error('BRIDGE_VERSION_MISMATCH: staged Bridge and MCP must match the release version');
    }
    const priorRead = readReleasePointer(installDir, CURRENT_RELEASE_FILENAME);
    if (priorRead.exists && !priorRead.valid) {
      throw new Error(`BRIDGE_POINTER_CORRUPT: Existing ${CURRENT_RELEASE_FILENAME} is invalid (${priorRead.error}); refusing to overwrite.`);
    }
    const priorPointer = priorRead.valid ? priorRead.pointer : null;
    const priorPrevRead = readReleasePointer(installDir, PREVIOUS_RELEASE_FILENAME);
    const priorPreviousPointer = priorPrevRead.valid ? priorPrevRead.pointer : null;

    const currentPath = path.join(installDir, CURRENT_RELEASE_FILENAME);
    const previousPath = path.join(installDir, PREVIOUS_RELEASE_FILENAME);
    let previousUpdated = Boolean(priorPointer && priorPointer.releaseId !== releaseId);
    if (previousUpdated && observeDaemon !== null) {
      const live = await observeDaemon();
      if (live?.state !== 'Absent') {
        if (live?.state !== 'Authenticated' || !live.releaseId ||
            (live.releaseId !== priorPointer.releaseId && live.releaseId !== priorPreviousPointer?.releaseId)) {
          throw new Error('BRIDGE_ROLLBACK_IDENTITY_UNVERIFIED');
        }
        previousUpdated = live.releaseId === priorPointer.releaseId;
      }
    }
    const fallback = previousUpdated ? priorPointer : priorPreviousPointer;
    if (fallback && fallback.releaseId !== releaseId) {
      const check = verifyImmutableReleaseDir(installDir, fallback.releaseId, {
        expectedManifestSha256: fallback.manifestSha256,
        requiredFiles: CORE_RELEASE_ENTRYPOINT_FILES,
        platform,
      });
      if (!check.ok) throw new Error(`BRIDGE_ROLLBACK_UNVERIFIED: ${check.error}`);
    }
    if (previousUpdated) {
      if (priorPrevRead.exists && !priorPrevRead.valid) {
        throw new Error(`BRIDGE_POINTER_CORRUPT: Existing ${PREVIOUS_RELEASE_FILENAME} is invalid; refusing to overwrite.`);
      }
      writeJsonAtomic(previousPath, priorPointer, { mode: 0o644 });
    }

    const nextPointer = {
      schemaVersion: RELEASE_SCHEMA_VERSION,
      releaseId,
      version: verified.manifest.version,
      capability: verified.manifest.capability || RELEASE_CAPABILITY,
      bundleSha256: verified.manifest.bundleSha256 || '',
      relativeRoot: `${RELEASES_DIRNAME}/${releaseId}`,
      manifestSha256: verified.manifestSha256,
      minNodeMajor: 22,
      activatedAt: new Date().toISOString(),
    };
    try {
      writeJsonAtomic(currentPath, nextPointer, { mode: 0o644 });
    } catch (error) {
      if (previousUpdated) restoreReleasePointer(installDir, PREVIOUS_RELEASE_FILENAME, priorPreviousPointer);
      throw error;
    }

    if (typeof preflightCheck === 'function') {
      let checkError = null;
      try {
        const res = await preflightCheck({
          installDir,
          releaseId,
          releaseDir: verified.releaseDir,
          pointer: nextPointer,
          priorPointer,
          verified,
        });
        const confirmed = res === true || (res !== null && typeof res === 'object' &&
          !Array.isArray(res) && Object.hasOwn(res, 'ok') && res.ok === true);
        if (!confirmed) {
          checkError = new Error(String(res?.error || res?.detail ||
            (res === false || res?.ok === false ? 'preflight_returned_false' : 'preflight_not_confirmed')));
        }
      } catch (err) {
        checkError = err instanceof Error ? err : new Error(String(err));
      }

      if (checkError) {
        let rolledBack = false;
        let rollbackError;
        // The grant and the prior release can change while preflight awaits startup.
        if (rollbackOnFailure && priorPointer) {
          const prior = verifyImmutableReleaseDir(installDir, priorPointer.releaseId, {
            expectedManifestSha256: priorPointer.manifestSha256,
            requiredFiles: CORE_RELEASE_ENTRYPOINT_FILES,
            platform,
          });
          if (!prior.ok) rollbackError = `previous_release_unverified:${prior.error}`;
          else if (!supportsSavedWorkspace(installDir, prior.manifest)) {
            rollbackError = 'previous_release_workspace_incompatible';
          }
        }
        if (rollbackOnFailure && !rollbackError) {
          // Preserve the last usable fallback until current is confirmed restored.
          restoreReleasePointer(installDir, CURRENT_RELEASE_FILENAME, priorPointer);
          if (previousUpdated) {
            restoreReleasePointer(installDir, PREVIOUS_RELEASE_FILENAME, priorPreviousPointer);
          }
          rolledBack = true;
        }
        return {
          ok: false,
          rolledBack,
          ...(rollbackError ? {rollbackError} : {}),
          failedReleaseId: releaseId,
          activeReleaseId: rolledBack ? (priorPointer?.releaseId ?? null) : releaseId,
          previousReleaseId: (rolledBack ? priorPreviousPointer : fallback)?.releaseId ?? null,
          error: checkError.message,
        };
      }
    }

    return {
      ok: true,
      rolledBack: false,
      activeReleaseId: releaseId,
      previousReleaseId: fallback?.releaseId ?? null,
      pointer: nextPointer,
      releaseDir: verified.releaseDir,
    };
  } finally {
    await fence.release();
  }
}

export async function rollbackImmutableRelease({
  installDir,
  failedRelease = null,
  requiredFiles = CORE_RELEASE_ENTRYPOINT_FILES,
  platform = process.platform,
  tmpDir = os.tmpdir(),
} = {}) {
  const fence = await acquireSingleInstanceFence({ dataDir: installDir, scope: 'install', platform, tmpDir });
  if (!fence.acquired) {
    throw new Error('BRIDGE_UPGRADE_IN_PROGRESS: Another Bridge installer or release switch is already running.');
  }
  let daemonFence;
  try {
    if (failedRelease) {
      daemonFence = await acquireSingleInstanceFence({ dataDir: installDir, scope: 'daemon', platform, tmpDir });
      if (!daemonFence.acquired) return { ok:false, error:'daemon_already_running' };
    }
    const prevRead = readReleasePointer(installDir, PREVIOUS_RELEASE_FILENAME);
    if (!prevRead.exists || !prevRead.valid) {
      return {
        ok: false,
        error: prevRead.exists ? `previous_pointer_invalid:${prevRead.error}` : 'previous_pointer_missing',
      };
    }
    const targetId = prevRead.pointer.releaseId;
    const verified = verifyImmutableReleaseDir(installDir, targetId, {
      requiredFiles,
      expectedManifestSha256: prevRead.pointer.manifestSha256,
      platform,
    });
    if (!verified.ok) {
      return {
        ok: false,
        error: `previous_release_unverified:${verified.error}`,
        detail: verified.detail,
      };
    }
    if (!supportsSavedWorkspace(installDir,verified.manifest)) {
      return {ok:false,error:'previous_release_workspace_incompatible'};
    }
    const curRead = readReleasePointer(installDir, CURRENT_RELEASE_FILENAME);
    if (failedRelease && (!curRead.valid || curRead.pointer.releaseId !== failedRelease.current ||
        targetId !== failedRelease.previous || targetId === failedRelease.current)) {
      return { ok:false, error:'stale_upgrade_pair' };
    }
    const displaced = curRead.valid && curRead.pointer.releaseId !== targetId ? curRead.pointer : null;
    const currentPath = path.join(installDir, CURRENT_RELEASE_FILENAME);
    const previousPath = path.join(installDir, PREVIOUS_RELEASE_FILENAME);
    const restoredPointer = {
      ...prevRead.pointer,
      activatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(currentPath, restoredPointer, { mode: 0o644 });
    if (displaced && !failedRelease) {
      writeJsonAtomic(previousPath, displaced, { mode: 0o644 });
    }
    return {
      ok: true,
      activeReleaseId: targetId,
      displacedReleaseId: displaced?.releaseId ?? null,
      pointer: restoredPointer,
      releaseDir: verified.releaseDir,
    };
  } finally {
    try {
      if (daemonFence?.acquired) await daemonFence.release();
    } finally {
      await fence.release();
    }
  }
}

export function resolveActiveRelease({
  installDir,
  verifyIntegrity = true,
  allowLegacyFallback = true,
  requiredFiles = CORE_RELEASE_ENTRYPOINT_FILES,
  platform = process.platform,
} = {}) {
  const pointerRead = readReleasePointer(installDir, CURRENT_RELEASE_FILENAME);
  if (pointerRead.exists) {
    if (!pointerRead.valid) {
      return { ok: false, mode: 'immutable', error: `pointer_invalid:${pointerRead.error}` };
    }
    const { releaseId, manifestSha256 } = pointerRead.pointer;
    if (verifyIntegrity) {
      const verified = verifyImmutableReleaseDir(installDir, releaseId, {
        requiredFiles,
        expectedManifestSha256: manifestSha256,
        platform,
      });
      if (!verified.ok) {
        return { ok: false, mode: 'immutable', error: `release_invalid:${verified.error}`, detail: verified.detail };
      }
      return {
        ok: true,
        mode: 'immutable',
        releaseId,
        releaseDir: verified.releaseDir,
        pointer: pointerRead.pointer,
        cliEntry: verified.cliEntry,
        mcpEntry: verified.mcpEntry,
        trayEntry: verified.trayEntry,
        vbsEntry: verified.vbsEntry,
      };
    }
    const releasesRoot = path.join(installDir, RELEASES_DIRNAME);
    const candidateDir = path.join(releasesRoot, releaseId);
    if (!isRegularNonSymlinkDir(candidateDir)) {
      return { ok: false, mode: 'immutable', error: 'release_invalid:release_dir_missing' };
    }
    let realReleaseDir;
    try {
      realReleaseDir = assertPathWithinRoot(candidateDir, releasesRoot, platform);
    } catch {
      return { ok: false, mode: 'immutable', error: 'release_invalid:release_dir_escape' };
    }
    return {
      ok: true,
      mode: 'immutable',
      releaseId,
      releaseDir: realReleaseDir,
      pointer: pointerRead.pointer,
      cliEntry: path.join(realReleaseDir, 'bridge', 'windows-bridge-cli.mjs'),
      mcpEntry: path.join(realReleaseDir, 'native', 'desktop-commander', 'windows-full-mcp.mjs'),
      trayEntry: path.join(realReleaseDir, 'bridge', 'AgentContinueBridgeTray.ps1'),
      vbsEntry: path.join(realReleaseDir, 'bridge', 'Run-HiddenBridge.vbs'),
    };
  }

  if (!allowLegacyFallback) {
    return { ok: false, mode: 'none', error: 'current_release_missing' };
  }
  const legacyAppDir = path.join(installDir, 'app');
  const legacyCli = path.join(legacyAppDir, 'bridge', 'windows-bridge-cli.mjs');
  const legacyMcp = path.join(legacyAppDir, 'native', 'desktop-commander', 'windows-full-mcp.mjs');
  const legacyTray = path.join(legacyAppDir, 'bridge', 'AgentContinueBridgeTray.ps1');
  const legacyVbs = path.join(legacyAppDir, 'bridge', 'Run-HiddenBridge.vbs');
  if (!isRegularNonSymlinkFile(legacyCli)) {
    return { ok: false, mode: 'legacy', error: 'legacy_cli_missing' };
  }
  return {
    ok: true,
    mode: 'legacy',
    releaseId: '',
    releaseDir: legacyAppDir,
    pointer: null,
    cliEntry: legacyCli,
    mcpEntry: legacyMcp,
    trayEntry: legacyTray,
    vbsEntry: legacyVbs,
  };
}

function isLivePid(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export async function pruneInactiveReleases({
  installDir,
  keepReleaseIds = [],
  minAgeMs = 24 * 60 * 60 * 1000,
  nowMs = Date.now(),
  platform = process.platform,
  tmpDir = os.tmpdir(),
  dryRun = false,
} = {}) {
  let fence = null;
  let daemonFence = null;
  if (!dryRun) {
    fence = await acquireSingleInstanceFence({ dataDir: installDir, scope: 'install', platform, tmpDir });
    if (!fence.acquired) {
      return { ok: false, skipped: true, reason: 'upgrade_in_progress', removed: [] };
    }
  }
  try {
    if (!dryRun) {
      // A live daemon may predate both pointers. Hold its fence throughout collection.
      daemonFence = await acquireSingleInstanceFence({ dataDir: installDir, scope: 'daemon', platform, tmpDir });
      if (!daemonFence.acquired) {
        return { ok: false, skipped: true, reason: 'daemon_in_use', removed: [] };
      }
    }
    const pinned = new Set((keepReleaseIds || []).filter(id => typeof id === 'string' && RELEASE_ID_RE.test(id)));
    for (const file of [CURRENT_RELEASE_FILENAME, PREVIOUS_RELEASE_FILENAME]) {
      const read = readReleasePointer(installDir, file);
      if (read.exists && !read.valid) {
        return {
          ok: false,
          skipped: true,
          reason: 'invalid_pointer',
          removed: [],
          ...(dryRun ? { dryRun: true, totalReleases: 0, pinned: [], candidateCount: 0, candidates: [], tooYoung: [] } : {}),
        };
      }
      if (read.valid && read.pointer?.releaseId) pinned.add(read.pointer.releaseId);
    }
    try {
      const portFile = path.join(installDir, 'bridge-port.json');
      if (isRegularNonSymlinkFile(portFile, MAX_POINTER_BYTES)) {
        const rawPort = JSON.parse(fs.readFileSync(portFile, 'utf8'));
        if (isLivePid(rawPort?.pid) && typeof rawPort?.releaseId === 'string' && RELEASE_ID_RE.test(rawPort.releaseId)) {
          pinned.add(rawPort.releaseId);
        }
      }
    } catch { /* ignore */ }
    const releasesRoot = path.join(installDir, RELEASES_DIRNAME);
    if (!isRegularNonSymlinkDir(releasesRoot)) {
      return dryRun
        ? { ok: true, dryRun: true, totalReleases: 0, pinned: [], candidateCount: 0, candidates: [], tooYoung: [], removed: [] }
        : { ok: true, removed: [] };
    }
    const removed = [];
    const pinnedFound = [];
    const candidates = [];
    const tooYoung = [];
    let totalReleases = 0;
    for (const entry of fs.readdirSync(releasesRoot, { withFileTypes: true })) {
      if (entry.name === STAGING_DIRNAME || entry.isSymbolicLink() || !entry.isDirectory()) continue;
      if (!RELEASE_ID_RE.test(entry.name)) continue;
      totalReleases += 1;
      if (pinned.has(entry.name)) {
        pinnedFound.push(entry.name);
        continue;
      }
      const fullPath = path.join(releasesRoot, entry.name);
      try {
        const st = fs.lstatSync(fullPath);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        if (nowMs - st.mtimeMs < minAgeMs) {
          tooYoung.push(entry.name);
          continue;
        }
        if (dryRun) {
          candidates.push(entry.name);
        } else {
          fs.rmSync(fullPath, { recursive: true, force: true });
          removed.push(entry.name);
        }
      } catch { /* ignore locked/in-use directory */ }
    }
    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        totalReleases,
        pinned: pinnedFound.sort(),
        candidateCount: candidates.length,
        candidates: candidates.sort(),
        tooYoung: tooYoung.sort(),
        removed: [],
      };
    }
    return { ok: true, removed };
  } finally {
    try {
      if (daemonFence?.acquired) await daemonFence.release();
    } finally {
      if (fence?.acquired) await fence.release();
    }
  }
}
