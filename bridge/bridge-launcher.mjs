#!/usr/bin/env node
/**
 * Frozen Bridge launcher shim (zero relative imports).
 * Bare start verifies and imports one pinned immutable release for the process lifetime.
 * Installer-started `start --supervisor` stays alive as a trusted supervisor, spawns pinned
 * Bridge children with IPC, restarts unexpected exits, and owns the auto-update timer.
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
      version: manifest.version,
      stateSchemaVersion: Number.isInteger(manifest.stateSchemaVersion) ? manifest.stateSchemaVersion : 1,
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

export async function requestIdleHandoff(child, from, to, bindingHash = '') {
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
        child.send({type:'bridge-upgrade-if-idle', protocolVersion:1, generation:1, from, to, requestId,
          ...(bindingHash ? {bindingHash} : {})}, err => { if (err) finish('unknown'); });
      } catch { finish('unknown'); }
    });
    if (outcome !== 'busy' || attempt === 4) return outcome;
    await new Promise(resolve => setTimeout(resolve, 400 * 2 ** attempt));
  }
}

export async function recoverSupervisedBridge(child, installDir, releaseId, port) {
  const launcher = path.join(installDir, 'launcher', 'bridge-launcher.mjs');
  const [node, entry, ...args] = child.spawnargs;
  const modeIndex = args.indexOf('--mode');
  const requestedMode = modeIndex >= 0 ? args[modeIndex + 1] : '';
  const mode = ['local', 'openai'].includes(requestedMode) ? requestedMode : null;
  if (node !== process.execPath || entry !== launcher || args[0] !== 'start' || !mode
      || !Number.isInteger(port) || port < 1 || port > 65535
      || path.resolve(resolveInstallDirFromArgs(args)) !== path.resolve(installDir)) return { state: 'refused', child: null };
  return launchPinned(launcher, args, releaseId, port, mode);
}

export async function replaceSupervisedBridge(child, installDir, from, to, port, bindingHash = '') {
  const launcher = path.join(installDir, 'launcher', 'bridge-launcher.mjs');
  const [node, entry, ...args] = child.spawnargs;
  const modeIndex = args.indexOf('--mode');
  const requestedMode = modeIndex >= 0 ? args[modeIndex + 1] : '';
  const mode = ['local', 'openai'].includes(requestedMode) ? requestedMode : null;
  if (node !== process.execPath || entry !== launcher || args[0] !== 'start' || !mode ||
      !Number.isInteger(port) || port < 1 || port > 65535 ||
      ['--mode', '--port', '--data-dir'].some(flag => args.filter(arg => arg === flag).length !== 1) ||
      args.some(arg => arg.startsWith('--data-dir=')) ||
      args[args.indexOf('--port') + 1] !== String(port) ||
      path.resolve(resolveInstallDirFromArgs(args)) !== path.resolve(installDir) ||
      verifyUpgradePair(installDir, from, args.includes('--workspace-read-only')).target.releaseId !== to) return {state:'refused'};
  const state = await requestIdleHandoff(child, from, to, bindingHash);
  if (state !== 'exited') return {state};
  return launchPinned(launcher, args, to, port, mode);
}

function launchPinned(launcher, args, to, port, mode) {
  const requestId = crypto.randomUUID();
  const next = spawn(process.execPath, [launcher, ...args], {
    env: {...process.env, AC_BRIDGE_SUPERVISED_CHILD: '1', AC_BRIDGE_SUPERVISOR_PID: String(process.pid), AC_BRIDGE_HANDOFF: '1', AC_BRIDGE_EXPECTED_RELEASE: to},
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let candidateStderr = '';
  next.stderr.on('data', chunk => { candidateStderr = (candidateStderr + String(chunk)).slice(-2000); });
  return new Promise(resolve => {
    let settled = false;
    const finish = (state, extra = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      next.off('message', onMessage);
      next.off('exit', onExit);
      next.off('error', onError);
      resolve({state, child:next, ...extra});
    };
    const send = message => {
      try { next.send({protocolVersion:1, generation:1, requestId, ...message}, () => {}); }
      catch { finish('failed'); }
    };
    const onMessage = message => {
      if (message?.protocolVersion !== 1) return;
      if ((message.type === 'ready' || message.type === 'bridge-upgrade-capable') && message.releaseId === to && message.port === port) {
        send({type:'bridge-upgrade-prepare-commit', releaseId:to});
        return;
      }
      if (message.requestId !== requestId) return;
      if (message.type === 'bridge-upgrade-tunnel-ready' && message.releaseId === to) {
        send({type:'bridge-upgrade-commit', releaseId:to});
        return;
      }
      if (message.type === 'bridge-upgrade-committed' && message.releaseId === to && message.pid === next.pid) {
        finish('started', {servingReleaseId:to});
        return;
      }
      if (message.type === 'fatal') {
        try { next.kill('SIGKILL'); } catch { /* Process may already be gone. */ }
        finish('failed', {error:message.code || 'handoff-failed'});
      }
    };
    const onExit = code => finish(next.exitCode === 75 ? 'port-unavailable' : 'failed', {exitCode:code});
    const onError = () => finish('failed');
    const timer = setTimeout(() => {
      try { next.kill('SIGKILL'); } catch { /* Process may already be gone. */ }
      finish('unknown', { error: candidateStderr.slice(-500) || 'handoff-timeout' });
    }, mode === 'openai' ? 20_000 : 12_000);
    next.on('message', onMessage);
    next.once('exit', onExit);
    next.once('error', onError);
  });
}

export function resolveNextAutoUpdateGeneration(inMemoryGeneration, persistedState) {
  const mem = Number.isSafeInteger(inMemoryGeneration) && inMemoryGeneration >= 1 && inMemoryGeneration < Number.MAX_SAFE_INTEGER
    ? inMemoryGeneration
    : 1;
  const rawPersisted = persistedState?.generation;
  const persisted = Number.isSafeInteger(rawPersisted) && rawPersisted >= 0 && rawPersisted < Number.MAX_SAFE_INTEGER
    ? rawPersisted
    : 0;
  return Math.max(mem, persisted) + 1;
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

async function recoverSupervisorTransaction(installDir) {
  const managerPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'release-manager.mjs');
  if (!isRegularFile(managerPath)) return;
  const manager = await import(pathToFileURL(managerPath).href);
  if (typeof manager.recoverInterruptedUpgrade === 'function') {
    await manager.recoverInterruptedUpgrade({ installDir });
  }
}

async function runSupervisor(argv, installDir) {
  await recoverSupervisorTransaction(installDir);
  const launcher = fileURLToPath(import.meta.url);
  const shimDir = path.dirname(launcher);
  const childArgv = argv.filter(arg => arg !== '--supervisor');
  // A losing timeout must not keep the supervisor alive after a clean exit.
  const waitUntilDeadline = async (operation, timeoutMs) => {
    let timer;
    const deadline = new Promise(resolve => { timer = setTimeout(resolve, timeoutMs, null); });
    try {
      return await Promise.race([operation, deadline]);
    } finally {
      clearTimeout(timer);
    }
  };
  let child = null;
  let activeTarget = null;
  let ready = false;
  let shuttingDown = false;
  let handoffInProgress = false;
  let restartAttempts = 0;
  let stableTimer = null;
  let shutdownTimer = null;
  let updateTimer = null;
  let updateInFlight = null;
  let currentGeneration = 1;
  let resolveExit;
  const exitPromise = new Promise(resolve => { resolveExit = resolve; });
  const backoff = () => Math.min(30_000, 1000 * 2 ** Math.max(0, restartAttempts - 1));

  const readLocalJson = filename => {
    try {
      const file = path.join(installDir, filename);
      if (!isRegularFile(file, 1024 * 1024)) return null;
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch { return null; }
  };
  const observeDaemon = async () => {
    const record = readLocalJson('bridge-port.json');
    let token = '';
    try { token = fs.readFileSync(path.join(installDir, 'local-control-token.txt'), 'utf8').trim(); } catch { /* unavailable */ }
    if (!record || !Number.isInteger(record.port) || !token) return { state: 'Unknown' };
    try {
      const response = await fetch(`http://127.0.0.1:${record.port}/api/runtime-identity`, {
        headers: { 'X-Bridge-Local-Token': token, Connection: 'close' },
        signal: AbortSignal.timeout(2000),
      });
      if (response.status !== 200) return { state: 'Unknown' };
      const identity = await response.json();
      if (identity.ok !== true || identity.pid !== record.pid || identity.port !== record.port
          || typeof identity.releaseId !== 'string' || path.resolve(identity.dataDir) !== path.resolve(installDir)) return { state: 'Unknown' };
      return { state: 'Authenticated', pid: identity.pid, port: identity.port, releaseId: identity.releaseId };
    } catch { return { state: 'Unknown' }; }
  };
  const readUpgradeReadiness = async () => {
    const record = readLocalJson('bridge-port.json');
    let token = '';
    try { token = fs.readFileSync(path.join(installDir, 'local-control-token.txt'), 'utf8').trim(); } catch { /* unavailable */ }
    if (!record || !Number.isInteger(record.port) || !token) return null;
    try {
      const response = await fetch(`http://127.0.0.1:${record.port}/api/upgrade-readiness`, {
        headers: { 'X-Bridge-Local-Token': token, Connection: 'close' },
        signal: AbortSignal.timeout(2000),
      });
      if (response.status !== 200) return null;
      const value = await response.json();
      return value.ok === true ? value : null;
    } catch { return null; }
  };
  const readinessAllowsUpgrade = value => {
    if (!value || !Array.isArray(value.upgradeBlockers) || value.upgradeBlockers.length !== 0
        || value.paused !== false || value.tunnelReady !== true || typeof value.bindingHash !== 'string'
        || !/^[a-f0-9]{64}$/.test(value.bindingHash)) return false;
    if (value.mode === 'local') return true;
    return value.mode === 'openai' && !value.profileHold && value.managedCommandMatch === true
      && value.startupRegistrationVerified === true && value.officialProfileValid === true;
  };

  const scheduleUpdate = (delayMs = 5 * 60_000) => {
    if (updateTimer) clearTimeout(updateTimer);
    updateTimer = setTimeout(() => { void runUpdateCycle(); }, delayMs);
    updateTimer.unref?.();
  };
  const runUpdateCycle = async () => {
    if (updateInFlight || shuttingDown || !ready || !activeTarget) return;
    const updaterPath = path.join(shimDir, 'auto-update.mjs');
    const managerPath = path.join(shimDir, 'release-manager.mjs');
    if (!isRegularFile(updaterPath) || !isRegularFile(managerPath)) return;
    updateInFlight = (async () => {
      const updater = await import(pathToFileURL(updaterPath).href);
      const manager = await import(pathToFileURL(managerPath).href);
      const priorTarget = activeTarget;
      let persistedState = null;
      try { persistedState = updater.readAutoUpdateState(installDir); } catch { persistedState = null; }
      const generation = resolveNextAutoUpdateGeneration(currentGeneration, persistedState);
      currentGeneration = generation;
      const control = updater.readAutoUpdateControl(installDir);
      if (control.disabled) return;
      const result = await updater.runAutoUpdateCycle({
        installDir,
        dataDir: installDir,
        currentReleaseId: priorTarget.releaseId,
        currentVersion: priorTarget.version,
        stateSchemaVersion: priorTarget.stateSchemaVersion,
        generation,
        isIdle: async () => readinessAllowsUpgrade(await readUpgradeReadiness()),
        activate: async ({ releaseId }) => {
          if (updater.readAutoUpdateControl(installDir).disabled) return { outcome: 'failed', lastError: 'disabled' };
          const readiness = await readUpgradeReadiness();
          if (!readinessAllowsUpgrade(readiness)) return { outcome: 'deferred-busy', lastError: 'busy' };
          handoffInProgress = true;
          let transaction;
          try {
            transaction = await manager.activateSupervisedRelease({
              installDir,
              releaseId,
              child,
              observeDaemon,
              requireMatchingLabels: true,
              port: readiness.port ?? readLocalJson('bridge-port.json')?.port ?? null,
              binding: readiness,
              generation,
              preflightCheck: async () => !updater.readAutoUpdateControl(installDir).disabled && readinessAllowsUpgrade(await readUpgradeReadiness()),
              replaceChild: async args => {
                if (updater.readAutoUpdateControl(installDir).disabled) return { state: 'refused' };
                const replaced = await replaceSupervisedBridge(args.child, installDir, args.from, args.to, args.port, readiness.bindingHash);
                if (updater.readAutoUpdateControl(installDir).disabled && replaced.child) {
                  try { replaced.child.kill('SIGKILL'); } catch { /* Process may already be gone. */ }
                  return { state: 'failed', child: replaced.child, error: 'disabled' };
                }
                return replaced;
              },
            });
          } finally {
            handoffInProgress = false;
          }
          if (transaction?.ok && transaction.child) {
            activeTarget = resolveLauncherTarget(installDir, { verifyIntegrity: true });
            adoptChild(transaction.child, activeTarget);
            return { outcome: 'updated', activeReleaseId: transaction.activeReleaseId };
          }
          if (transaction?.state === 'busy' || transaction?.state === 'refused') {
            if (child && child.exitCode === null) activeTarget = priorTarget;
            return { outcome: 'deferred-busy', activeReleaseId: priorTarget.releaseId, lastError: 'busy' };
          }
          if (transaction?.child && transaction.child !== child && transaction.child.exitCode === null) {
            try { transaction.child.kill('SIGKILL'); } catch { /* Candidate may already be gone. */ }
          }
          if (!child || child.exitCode !== null) spawnChild(priorTarget);
          return { outcome: 'failed', activeReleaseId: priorTarget.releaseId, lastError: transaction?.error || 'handoff-failed' };
        },
      });
      if (result?.lastError === 'generation-stale') {
        const observedGen = result?.state?.generation;
        if (Number.isSafeInteger(observedGen) && observedGen >= currentGeneration && observedGen < Number.MAX_SAFE_INTEGER) {
          currentGeneration = observedGen;
        }
      }
      const nextAt = result?.state?.nextCheckAt ? new Date(result.state.nextCheckAt).getTime() - Date.now() : 60 * 60_000;
      scheduleUpdate(Math.max(60_000, nextAt));
    })().catch(() => {
      scheduleUpdate(60 * 60_000);
    }).finally(() => { updateInFlight = null; });
    return updateInFlight;
  };

  const attachChild = (next, target) => {
    child = next;
    activeTarget = target;
    ready = false;
    let stderrTail = '';
    next.stderr.on('data', chunk => { stderrTail = (stderrTail + String(chunk)).slice(-2000); });
    next.on('message', message => {
      if (message?.protocolVersion !== 1) return;
      if ((message.type === 'ready' || message.type === 'bridge-upgrade-capable') && message.releaseId === target.releaseId) {
        ready = true;
        restartAttempts = 0;
        if (stableTimer) clearTimeout(stableTimer);
        stableTimer = setTimeout(() => { restartAttempts = 0; }, 5 * 60_000);
        stableTimer.unref?.();
        scheduleUpdate();
      }
    });
    next.once('error', error => {
      if (!shuttingDown) console.error(JSON.stringify({ ok: false, error: 'supervisor_child_spawn_failed', detail: String(error?.message || error).slice(0, 180) }));
    });
    next.once('exit', (code, signal) => {
      if (child === next) child = null;
      if (stableTimer) { clearTimeout(stableTimer); stableTimer = null; }
      if (shuttingDown) { resolveExit({ code: code ?? 0, signal }); return; }
      if (handoffInProgress) return;
      if (!ready) {
        console.error(JSON.stringify({ ok: false, error: 'supervisor_child_start_failed', code, detail: stderrTail.slice(-500) }));
        process.exitCode = 1;
        resolveExit({ code: code ?? 1, signal });
        return;
      }
      restartAttempts += 1;
      const waitMs = backoff();
      setTimeout(() => { if (!shuttingDown) spawnChild(activeTarget); }, waitMs);
    });
  };
  const adoptChild = (next, target) => attachChild(next, target);
  const spawnChild = (target = null) => {
    const resolvedTarget = target || resolveLauncherTarget(installDir, { verifyIntegrity: true });
    if (!resolvedTarget.releaseId) throw new Error('launcher_supervisor_immutable_release_required');
    const env = {
      ...process.env,
      AC_BRIDGE_SUPERVISED_CHILD: '1',
      AC_BRIDGE_SUPERVISOR_PID: String(process.pid),
      AC_BRIDGE_EXPECTED_RELEASE: resolvedTarget.releaseId,
    };
    const next = spawn(process.execPath, [launcher, ...childArgv], {
      env,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    attachChild(next, resolvedTarget);
  };

  const shutdown = async signal => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (stableTimer) clearTimeout(stableTimer);
    if (updateTimer) clearTimeout(updateTimer);
    if (updateInFlight) await waitUntilDeadline(updateInFlight, 15_000);
    const active = child;
    if (active && active.exitCode === null && active.signalCode === null) {
      const requestId = crypto.randomUUID();
      const exited = new Promise(resolve => active.once('exit', (code, sig) => resolve({ code, signal: sig })));
      try { active.send({ type: 'shutdown', protocolVersion: 1, requestId, generation: currentGeneration }, () => {}); } catch { /* Force cleanup below. */ }
      shutdownTimer = setTimeout(async () => {
        if (active.exitCode === null && active.signalCode === null) {
          if (process.platform === 'win32') {
            const { execFileSync } = await import('node:child_process');
            try { execFileSync('taskkill.exe', ['/PID', String(active.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* Process may already be gone. */ }
          } else {
            try { active.kill('SIGKILL'); } catch { /* Process may already be gone. */ }
          }
        }
      }, 10_000);
      shutdownTimer.unref?.();
      const result = await waitUntilDeadline(exited, 12_000);
      if (!result && active.exitCode === null && active.signalCode === null) {
        try { active.kill('SIGKILL'); } catch { /* Process may already be gone. */ }
      }
      if (shutdownTimer) clearTimeout(shutdownTimer);
    }
    resolveExit({ code: 0, signal });
  };
  const onSigint = () => { void shutdown('SIGINT'); };
  const onSigterm = () => { void shutdown('SIGTERM'); };
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);

  try {
    spawnChild();
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: String(error?.message || error).slice(0, 180) }));
    process.exitCode = 1;
    resolveExit({ code: 1, signal: null });
  }
  const result = await exitPromise;
  process.removeListener('SIGINT', onSigint);
  process.removeListener('SIGTERM', onSigterm);
  if (result.code !== 0) process.exitCode = result.code;
  return result;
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
  if (argv.includes('--supervisor') && process.env.AC_BRIDGE_SUPERVISED_CHILD !== '1') {
    return runSupervisor(argv, resolvedInstallDir);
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
      supervisorPid: Number.isInteger(Number(process.env.AC_BRIDGE_SUPERVISOR_PID)) ? Number(process.env.AC_BRIDGE_SUPERVISOR_PID) : null,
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
