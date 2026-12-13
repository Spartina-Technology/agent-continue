#!/usr/bin/env node
/**
 * Frozen single-file Bridge CLI launcher shim (zero relative imports).
 * Installed to %LOCALAPPDATA%\AgentContinueBridge\launcher\bridge-launcher.mjs.
 * Reads current-release.json ONCE at process start, verifies integrity and
 * containment strictly inside <installDir>\releases\<releaseId>, then imports
 * the pinned immutable windows-bridge-cli.mjs for the lifetime of the process.
 */
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CURRENT_RELEASE_FILENAME = 'current-release.json';
const PORT_UNAVAILABLE_EXIT = 75;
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
    throw new Error('launcher_path_escape');
  }
  return realCandidate;
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex').toLowerCase();
}

function resolveInstallDirFromArgs(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--data-dir' && argv[i + 1]) return path.resolve(argv[i + 1]);
    if (argv[i].startsWith('--data-dir=')) {
      const val = argv[i].slice('--data-dir='.length).trim();
      if (val) return path.resolve(val);
    }
  }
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

export function resolveLauncherTarget(installDir, { verifyIntegrity = true } = {}) {
  return resolvePointer(installDir, CURRENT_RELEASE_FILENAME, verifyIntegrity);
}

// The launcher is a standalone shim and must protect a grant even when selecting older code.
function hasReadOnlyGrant(installDir) {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(installDir,'bridge-config.json'),'utf8'));
    return config?.workspaceReadOnly !== undefined && config.workspaceReadOnly !== false;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw new Error('launcher_scope_unreadable');
  }
}

// Read-only preflight. The installer must still serialize pointer changes and
// the running daemon must independently close admission while idle.
export function verifyUpgradePair(installDir, runningReleaseId, requireReadOnly = false) {
  if (!runningReleaseId) throw new Error('launcher_running_release_unknown');
  const target = resolveLauncherTarget(installDir);
  if (!target.releaseId || target.releaseId === runningReleaseId) {
    throw new Error('launcher_no_staged_upgrade');
  }
  const rollback = resolvePointer(installDir, 'previous-release.json', true);
  if (rollback.releaseId !== runningReleaseId) throw new Error('launcher_rollback_identity_mismatch');
  if ((hasReadOnlyGrant(installDir) || requireReadOnly) && [target,rollback].some(t => t.workspacePolicyVersion !== 1)) {
    throw new Error('launcher_workspace_upgrade_required');
  }
  return { target, rollback };
}

function resolvePointer(installDir, filename, verifyIntegrity) {
  const pointerPath = path.join(installDir, filename);
  let pointerStat = null;
  try {
    pointerStat = fs.lstatSync(pointerPath);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw new Error('launcher_pointer_unreadable');
  }

  if (pointerStat) {
    if (!pointerStat.isFile() || pointerStat.isSymbolicLink() || pointerStat.size <= 0 || pointerStat.size > MAX_POINTER_BYTES) {
      throw new Error('launcher_pointer_invalid_file');
    }
    let pointer;
    try {
      pointer = JSON.parse(fs.readFileSync(pointerPath, 'utf8'));
    } catch {
      throw new Error('launcher_pointer_corrupt_json');
    }
    if (!pointer || typeof pointer !== 'object' || Array.isArray(pointer)
      || pointer.schemaVersion !== 1
      || typeof pointer.releaseId !== 'string' || !RELEASE_ID_RE.test(pointer.releaseId)
      || pointer.relativeRoot !== `${RELEASES_DIRNAME}/${pointer.releaseId}`
      || typeof pointer.manifestSha256 !== 'string' || !SHA256_HEX_RE.test(pointer.manifestSha256)) {
      throw new Error('launcher_pointer_invalid_schema');
    }

    const releasesRoot = path.join(installDir, RELEASES_DIRNAME);
    if (!isRegularDir(releasesRoot)) throw new Error('launcher_releases_root_missing');
    const releaseDir = path.join(releasesRoot, pointer.releaseId);
    if (!isRegularDir(releaseDir)) throw new Error('launcher_release_dir_missing');
    const realReleaseDir = assertWithinRoot(releaseDir, releasesRoot);

    const manifestPath = path.join(realReleaseDir, RELEASE_MANIFEST_FILENAME);
    if (!isRegularFile(manifestPath, MAX_MANIFEST_BYTES)) throw new Error('launcher_manifest_missing');
    const manifestBytes = fs.readFileSync(manifestPath);
    const actualManifestSha = crypto.createHash('sha256').update(manifestBytes).digest('hex').toLowerCase();
    if (actualManifestSha !== pointer.manifestSha256) throw new Error('launcher_manifest_hash_mismatch');

    let manifest;
    try {
      manifest = JSON.parse(manifestBytes.toString('utf8'));
    } catch {
      throw new Error('launcher_manifest_corrupt');
    }
    if (!manifest || manifest.schemaVersion !== 1 || manifest.releaseId !== pointer.releaseId
      || !manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) {
      throw new Error('launcher_manifest_invalid');
    }

    const cliRel = 'bridge/windows-bridge-cli.mjs';
    if (typeof manifest.files[cliRel] !== 'string' || !SHA256_HEX_RE.test(manifest.files[cliRel])) {
      throw new Error('launcher_cli_hash_missing');
    }
    if (verifyIntegrity) {
      for (const [rel, expectedSha] of Object.entries(manifest.files)) {
        if (!rel || rel.startsWith('/') || rel.includes('\\') || rel.includes(':')
          || rel.split('/').some(seg => !seg || seg === '.' || seg === '..')
          || typeof expectedSha !== 'string' || !SHA256_HEX_RE.test(expectedSha)) {
          throw new Error('launcher_manifest_bad_entry');
        }
        const full = path.join(realReleaseDir, ...rel.split('/'));
        if (!isRegularFile(full)) throw new Error(`launcher_release_file_missing:${rel}`);
        assertWithinRoot(full, realReleaseDir);
        if (sha256File(full) !== expectedSha) throw new Error(`launcher_release_file_tampered:${rel}`);
      }
    }

    const cliEntry = path.join(realReleaseDir, 'bridge', 'windows-bridge-cli.mjs');
    if (!isRegularFile(cliEntry)) throw new Error('launcher_cli_missing');
    assertWithinRoot(cliEntry, realReleaseDir);
    return {
      mode: 'immutable',
      releaseId: pointer.releaseId,
      releaseDir: realReleaseDir,
      workspacePolicyVersion: manifest.workspacePolicyVersion,
      cliEntry,
    };
  }

  if (filename !== CURRENT_RELEASE_FILENAME) throw new Error('launcher_rollback_missing');
  const legacyCli = path.join(installDir, 'app', 'bridge', 'windows-bridge-cli.mjs');
  if (!isRegularFile(legacyCli)) {
    throw new Error('launcher_no_active_or_legacy_release');
  }
  return {
    mode: 'legacy',
    releaseId: '',
    releaseDir: path.join(installDir, 'app'),
    cliEntry: fs.realpathSync.native(legacyCli),
  };
}

export async function requestIdleHandoff(child, from, to) {
  for (let attempt = 0; attempt < 5; attempt++) {
    if (!child.connected || child.exitCode !== null) return 'unknown';
    const requestId = crypto.randomUUID();
    let accepted = false;
    const outcome = await new Promise(resolve => {
      const finish = value => {
        clearTimeout(timer);
        child.off('message', reply);
        child.off('exit', exit);
        resolve(value);
      };
      const reply = msg => {
        if (msg?.type === 'bridge-upgrade-accepted' && msg.requestId === requestId &&
            msg.from === from && msg.to === to) accepted = true;
        if (msg?.type === 'bridge-upgrade-deferred' && msg.requestId === requestId) {
          finish(msg.reason === 'busy' ? 'busy' : 'refused');
        }
      };
      const exit = (code, signal) => finish(accepted && code === 0 && !signal ? 'exited' : 'unknown');
      const timer = setTimeout(() => finish('unknown'), 8000);
      child.on('message', reply);
      child.once('exit', exit);
      try {
        child.send({type:'bridge-upgrade-if-idle', from, to, requestId}, err => { if (err) finish('unknown'); });
      } catch { finish('unknown'); }
    });
    if (outcome !== 'busy' || attempt === 4) return outcome;
    await new Promise(resolve => setTimeout(resolve, 400 * 2 ** attempt));
  }
}

export async function replaceLocalBridge(child, installDir, from, to, port, restore = null) {
  const launcher = path.join(installDir, 'launcher', 'bridge-launcher.mjs');
  const [node, entry, ...args] = child.spawnargs;
  if (node !== process.execPath || entry !== launcher || args[0] !== 'start' ||
      !Number.isInteger(port) || port < 1 || port > 65535 ||
      ['--mode', '--port', '--data-dir'].some(flag => args.filter(arg => arg === flag).length !== 1) ||
      args.some(arg => arg.startsWith('--data-dir=')) ||
      args[args.indexOf('--mode') + 1] !== 'local' ||
      args[args.indexOf('--port') + 1] !== String(port) ||
      path.resolve(resolveInstallDirFromArgs(args)) !== path.resolve(installDir) ||
      verifyUpgradePair(installDir, from, args.includes('--workspace-read-only')).target.releaseId !== to) return {state:'refused'};
  const state = await requestIdleHandoff(child, from, to);
  if (state !== 'exited') return {state};
  const result = await launchPinned(launcher, args, to, port);
  if (result.state !== 'failed' || !Number.isInteger(result.child.exitCode) ||
      result.child.exitCode === 0 || typeof restore !== 'function') return result;
  const rollback = await restore({installDir, failedRelease: { current:to, previous:from }});
  if (!rollback?.ok || rollback.activeReleaseId !== from) return {state:'rollback-refused'};
  const retry = await launchPinned(launcher, args, from, port);
  return { ...retry, state: retry.state === 'started' ? 'recovered' : retry.state };
}

function launchPinned(launcher, args, to, port) {
  const next = spawn(process.execPath, [launcher, ...args], {
    env: {...process.env, AC_BRIDGE_EXPECTED_RELEASE: to},
    windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  return new Promise(resolve => {
    const finish = state => {
      clearTimeout(timer);
      next.off('message', ready);
      next.off('exit', failed);
      next.off('error', failed);
      resolve({state, child:next});
    };
    const ready = msg => {
      if (msg?.type === 'bridge-upgrade-capable') {
        finish(msg.releaseId === to && msg.port === port ? 'started' : 'unknown');
      }
    };
    const failed = () => finish(next.exitCode === PORT_UNAVAILABLE_EXIT ? 'port-unavailable' : 'failed');
    const timer = setTimeout(() => finish('unknown'), 10000);
    next.on('message', ready);
    next.once('error', failed);
    next.once('exit', failed);
  });
}

// 5.6.0 defaults fullAccess to true even when it loads saved workspace roots.
export function legacyStartArgs(argv, releaseId, installDir) {
  if (argv[0] !== 'start' || !releaseId?.startsWith('5.6.0-')) return argv;
  const file = path.join(installDir, 'bridge-config.json');
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    if (err.code !== 'ENOENT') throw new Error('launcher_scope_unreadable');
  }
  const restricted = argv.includes('--workspace') || argv.includes('--workspace-only') ||
    saved?.fullAccess === false || saved?.workspaceRoots?.length > 0;
  if (!restricted) return argv;
  if (argv.includes('--full-access')) throw new Error('launcher_legacy_scope_conflict');
  return argv.includes('--workspace-only') ? argv : [...argv, '--workspace-only'];
}

export async function launchBridgeCli(argv = process.argv.slice(2), { installDir = null } = {}) {
  const resolvedInstallDir = installDir ? path.resolve(installDir) : resolveInstallDirFromArgs(argv);
  if (argv[0] === 'verify-upgrade-pair') {
    // The caller supplies the expected identity; this does not authenticate a daemon.
    const { target, rollback } = verifyUpgradePair(resolvedInstallDir, argv[1], argv.includes('--workspace-read-only'));
    console.log(JSON.stringify({
      integrityVerified: true, targetId: target.releaseId, rollbackId: rollback.releaseId,
    }));
    return;
  }
  const target = resolveLauncherTarget(resolvedInstallDir, { verifyIntegrity: true });
  const launching = !argv[0] || argv[0].startsWith('--') || ['start','one-click'].includes(argv[0]);
  const readOnly = launching && (argv.includes('--workspace-read-only') || hasReadOnlyGrant(resolvedInstallDir));
  if (readOnly && target.workspacePolicyVersion !== 1) throw new Error('launcher_workspace_upgrade_required');
  const expectedRelease = process.env.AC_BRIDGE_EXPECTED_RELEASE;
  if (expectedRelease && expectedRelease !== target.releaseId) {
    throw new Error('launcher_handoff_target_changed');
  }
  delete process.env.AC_BRIDGE_EXPECTED_RELEASE;
  if (target.releaseId) {
    process.env.AC_BRIDGE_ACTIVE_RELEASE_ID = target.releaseId;
    process.env.AC_BRIDGE_ACTIVE_RELEASE_DIR = target.releaseDir;
  } else {
    delete process.env.AC_BRIDGE_ACTIVE_RELEASE_ID;
    delete process.env.AC_BRIDGE_ACTIVE_RELEASE_DIR;
  }
  const mod = await import(pathToFileURL(target.cliEntry).href);
  if (readOnly && mod.WORKSPACE_READ_ONLY_V1 !== true) throw new Error('launcher_workspace_upgrade_required');
  if (typeof mod.runBridgeCli !== 'function') {
    throw new Error('launcher_target_missing_runBridgeCli');
  }
  try {
    return await mod.runBridgeCli(legacyStartArgs(argv, target.releaseId, resolvedInstallDir), {
      requireExactPort: Boolean(expectedRelease),
      verifyHandoff: nextId => verifyUpgradePair(resolvedInstallDir, target.releaseId, readOnly).target.releaseId === nextId,
    });
  } catch (err) {
    if (expectedRelease && err?.syscall === 'listen' && ['EADDRINUSE', 'EACCES'].includes(err.code)) {
      throw new Error('launcher_handoff_port_unavailable', { cause: err });
    }
    throw err;
  }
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
  launchBridgeCli(process.argv.slice(2)).catch(err => {
    console.error(JSON.stringify({ ok: false, error: String(err?.message || err).slice(0, 180) }));
    process.exit(err?.message === 'launcher_handoff_port_unavailable' ? PORT_UNAVAILABLE_EXIT : 1);
  });
}
