#!/usr/bin/env node
/**
 * Frozen single-file MCP stdio launcher shim (zero relative imports).
 * Installed to %LOCALAPPDATA%\AgentContinueBridge\launcher\windows-full-mcp.mjs
 * (preserving exact basename windows-full-mcp.mjs for tunnel-client profiles).
 * Reads current-release.json ONCE at startup, verifies release integrity and
 * containment inside <installDir>\releases\<releaseId>, then starts the pinned
 * immutable windows-full-mcp.mjs stdio server.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CURRENT_RELEASE_FILENAME = 'current-release.json';
const RELEASE_MANIFEST_FILENAME = 'release-manifest.json';
const RELEASES_DIRNAME = 'releases';
const RELEASE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const MAX_POINTER_BYTES = 8192;
const MAX_MANIFEST_BYTES = 65536;

function isRegularFile(filePath, maxBytes = Infinity) {
  try {
    const st = fs.lstatSync(filePath);
    return st.isFile() && !st.isSymbolicLink() && st.size <= maxBytes;
  } catch {
    return false;
  }
}

function isRegularDir(dirPath) {
  try {
    const st = fs.lstatSync(dirPath);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function assertWithinRoot(candidatePath, rootDir) {
  const realRoot = fs.realpathSync.native(path.resolve(rootDir));
  const realCandidate = fs.realpathSync.native(path.resolve(candidatePath));
  const normRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const normCandidate = process.platform === 'win32' ? realCandidate.toLowerCase() : realCandidate;
  const sep = process.platform === 'win32' ? '\\' : '/';
  const prefix = normRoot.endsWith(sep) ? normRoot : normRoot + sep;
  if (normCandidate !== normRoot && !normCandidate.startsWith(prefix)) {
    throw new Error('mcp_launcher_path_escape');
  }
  return realCandidate;
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex').toLowerCase();
}

function defaultInstallDir() {
  if (process.env.AC_BRIDGE_INSTALL_DIR && process.env.AC_BRIDGE_INSTALL_DIR.trim()) {
    return path.resolve(process.env.AC_BRIDGE_INSTALL_DIR.trim());
  }
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  if (path.basename(scriptDir).toLowerCase() === 'launcher') {
    return path.resolve(scriptDir, '..');
  }
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, 'AgentContinueBridge');
  }
  return path.join(os.homedir(), '.agent-continue-bridge');
}

export function resolveMcpLauncherTarget(installDir = defaultInstallDir(), { verifyIntegrity = true } = {}) {
  const pointerPath = path.join(installDir, CURRENT_RELEASE_FILENAME);
  let pointerStat = null;
  try {
    pointerStat = fs.lstatSync(pointerPath);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw new Error('mcp_launcher_pointer_unreadable');
  }

  if (pointerStat) {
    if (!pointerStat.isFile() || pointerStat.isSymbolicLink() || pointerStat.size <= 0 || pointerStat.size > MAX_POINTER_BYTES) {
      throw new Error('mcp_launcher_pointer_invalid_file');
    }
    let pointer;
    try {
      pointer = JSON.parse(fs.readFileSync(pointerPath, 'utf8'));
    } catch {
      throw new Error('mcp_launcher_pointer_corrupt_json');
    }
    if (!pointer || typeof pointer !== 'object' || Array.isArray(pointer)
      || pointer.schemaVersion !== 1
      || typeof pointer.releaseId !== 'string' || !RELEASE_ID_RE.test(pointer.releaseId)
      || pointer.relativeRoot !== `${RELEASES_DIRNAME}/${pointer.releaseId}`
      || typeof pointer.manifestSha256 !== 'string' || !SHA256_HEX_RE.test(pointer.manifestSha256)) {
      throw new Error('mcp_launcher_pointer_invalid_schema');
    }
    const releasesRoot = path.join(installDir, RELEASES_DIRNAME);
    if (!isRegularDir(releasesRoot)) throw new Error('mcp_launcher_releases_root_missing');
    const releaseDir = path.join(releasesRoot, pointer.releaseId);
    if (!isRegularDir(releaseDir)) throw new Error('mcp_launcher_release_dir_missing');
    const realReleaseDir = assertWithinRoot(releaseDir, releasesRoot);

    const manifestPath = path.join(realReleaseDir, RELEASE_MANIFEST_FILENAME);
    if (!isRegularFile(manifestPath, MAX_MANIFEST_BYTES)) throw new Error('mcp_launcher_manifest_missing');
    const manifestBytes = fs.readFileSync(manifestPath);
    const actualManifestSha = crypto.createHash('sha256').update(manifestBytes).digest('hex').toLowerCase();
    if (actualManifestSha !== pointer.manifestSha256) throw new Error('mcp_launcher_manifest_hash_mismatch');
    let manifest;
    try {
      manifest = JSON.parse(manifestBytes.toString('utf8'));
    } catch {
      throw new Error('mcp_launcher_manifest_corrupt');
    }
    const mcpRel = 'native/desktop-commander/windows-full-mcp.mjs';
    const secRel = 'bridge/mcp-security.mjs';
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)
      || manifest.schemaVersion !== 1 || manifest.releaseId !== pointer.releaseId
      || !manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)
      || typeof manifest.files[mcpRel] !== 'string' || !SHA256_HEX_RE.test(manifest.files[mcpRel])
      || typeof manifest.files[secRel] !== 'string' || !SHA256_HEX_RE.test(manifest.files[secRel])) {
      throw new Error('mcp_launcher_manifest_invalid');
    }
    if (verifyIntegrity) {
      for (const [rel, expectedSha] of Object.entries(manifest.files)) {
        if (!rel || rel.startsWith('/') || rel.includes('\\') || rel.includes(':')
          || rel.split('/').some(seg => !seg || seg === '.' || seg === '..')
          || typeof expectedSha !== 'string' || !SHA256_HEX_RE.test(expectedSha)) {
          throw new Error('mcp_launcher_manifest_bad_entry');
        }
        const full = path.join(realReleaseDir, ...rel.split('/'));
        if (!isRegularFile(full)) throw new Error(`mcp_launcher_release_file_missing:${rel}`);
        assertWithinRoot(full, realReleaseDir);
        if (sha256File(full) !== expectedSha) throw new Error(`mcp_launcher_release_file_tampered:${rel}`);
      }
    }
    const mcpEntry = path.join(realReleaseDir, 'native', 'desktop-commander', 'windows-full-mcp.mjs');
    if (!isRegularFile(mcpEntry)) throw new Error('mcp_launcher_entry_missing');
    assertWithinRoot(mcpEntry, realReleaseDir);
    return {
      mode: 'immutable',
      releaseId: pointer.releaseId,
      releaseDir: realReleaseDir,
      workspacePolicyVersion: manifest.workspacePolicyVersion,
      mcpEntry,
    };
  }

  const legacyMcp = path.join(installDir, 'app', 'native', 'desktop-commander', 'windows-full-mcp.mjs');
  if (!isRegularFile(legacyMcp)) {
    throw new Error('mcp_launcher_no_active_or_legacy_release');
  }
  return {
    mode: 'legacy',
    releaseId: '',
    releaseDir: path.join(installDir, 'app'),
    mcpEntry: fs.realpathSync.native(legacyMcp),
  };
}

// The old stdio process ignores saved roots even when the daemon is restricted.
// Also cover identical copies under a different release label or the legacy path.
export function assertMcpScopeCompatibility(releaseId, digest) {
  if (releaseId?.startsWith('5.6.0-') ||
      digest === 'e6bc9a359f2ce6bfd93f212003904f6b287080df170f6d26db7834f6082bd60d') {
    throw new Error('mcp_launcher_workspace_upgrade_required');
  }
}

export async function launchMcpStdio({ installDir = null } = {}) {
  const resolvedInstallDir = installDir ? path.resolve(installDir) : defaultInstallDir();
  const target = resolveMcpLauncherTarget(resolvedInstallDir, { verifyIntegrity: true });
  assertMcpScopeCompatibility(target.releaseId, sha256File(target.mcpEntry));
  let readOnly = false;
  try {
    const config = JSON.parse(fs.readFileSync(path.join(resolvedInstallDir,'bridge-config.json'),'utf8'));
    readOnly = config?.workspaceReadOnly !== undefined && config.workspaceReadOnly !== false;
  } catch (err) {
    if (err.code !== 'ENOENT') throw new Error('mcp_launcher_scope_unreadable');
  }
  if (readOnly && target.workspacePolicyVersion !== 1) throw new Error('mcp_launcher_workspace_upgrade_required');
  if (!process.env.AC_BRIDGE_POLICY_FILE || !process.env.AC_BRIDGE_POLICY_FILE.trim()) {
    process.env.AC_BRIDGE_POLICY_FILE = path.join(resolvedInstallDir, 'bridge-policy.json');
  }
  if (!process.env.AC_BRIDGE_AUDIT_LOG || !process.env.AC_BRIDGE_AUDIT_LOG.trim()) {
    process.env.AC_BRIDGE_AUDIT_LOG = path.join(resolvedInstallDir, 'audit.jsonl');
  }
  if (!process.env.AC_BRIDGE_FEDERATION_DATA_DIR || !process.env.AC_BRIDGE_FEDERATION_DATA_DIR.trim()) {
    process.env.AC_BRIDGE_FEDERATION_DATA_DIR = resolvedInstallDir;
  }
  if (readOnly && path.relative(path.join(resolvedInstallDir,'bridge-policy.json'),process.env.AC_BRIDGE_POLICY_FILE)) {
    throw new Error('mcp_launcher_workspace_policy_mismatch');
  }
  if (readOnly && path.relative(resolvedInstallDir, path.resolve(process.env.AC_BRIDGE_FEDERATION_DATA_DIR))) {
    throw new Error('mcp_launcher_federation_dir_mismatch');
  }
  const mod = await import(pathToFileURL(target.mcpEntry).href);
  if (readOnly && mod.WORKSPACE_READ_ONLY_V1 !== true) throw new Error('mcp_launcher_workspace_upgrade_required');
  if (typeof mod.startStdioServer !== 'function') {
    throw new Error('mcp_launcher_missing_startStdioServer');
  }
  return mod.startStdioServer();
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
  launchMcpStdio().catch(err => {
    process.stderr.write(`mcp_launcher_error: ${String(err?.message || err)}\n`);
    process.exit(1);
  });
}
