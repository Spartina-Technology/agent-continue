import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { installLauncherShims, stageImmutableRelease, activateImmutableRelease } from './release-manager.mjs';
import { replaceSupervisedBridge, resolveNextAutoUpdateGeneration } from './bridge-launcher.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const launcherSource = path.join(repoRoot, 'bridge', 'bridge-launcher.mjs');
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(check, description, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(50);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

function makeSupervisorFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-supervisor-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installDir = path.join(root, 'install');
  const launcherDir = path.join(installDir, 'launcher');
  const releaseId = '1.0.0-aaaaaaaaaaaa';
  const releaseDir = path.join(installDir, 'releases', releaseId);
  fs.mkdirSync(launcherDir, { recursive: true });
  fs.mkdirSync(path.join(releaseDir, 'bridge'), { recursive: true });
  fs.copyFileSync(launcherSource, path.join(launcherDir, 'bridge-launcher.mjs'));
  const cli = `
import fs from 'node:fs';
import path from 'node:path';
export async function runBridgeCli(argv) {
  const dataDir = argv[argv.indexOf('--data-dir') + 1];
  const record = { pid: process.pid, supervisorPid: process.ppid, releaseId: process.env.AC_BRIDGE_ACTIVE_RELEASE_ID, at: Date.now() };
  fs.writeFileSync(path.join(dataDir, 'child-ready.json'), JSON.stringify(record));
  process.send?.({ type: 'ready', protocolVersion: 1, generation: 1, ...record });
  process.on('message', message => {
    if (message?.type === 'shutdown') {
      process.send?.({ type: 'shutdown-ack', protocolVersion: 1, requestId: message.requestId, generation: message.generation, pid: process.pid });
      process.exit(0);
    }
  });
  setInterval(() => {}, 1000);
}
`;
  fs.writeFileSync(path.join(releaseDir, 'bridge', 'windows-bridge-cli.mjs'), cli);
  const manifest = JSON.stringify({
    schemaVersion: 1,
    releaseId,
    version: '1.0.0',
    capability: 'immutable-release-v1',
    bundleSha256: '',
    workspacePolicyVersion: 1,
    stateSchemaVersion: 1,
    autoUpdateAllowMajor: false,
    requiresInstallerUpgrade: false,
    files: { 'bridge/windows-bridge-cli.mjs': sha256(cli) },
  });
  fs.writeFileSync(path.join(releaseDir, 'release-manifest.json'), manifest);
  fs.writeFileSync(path.join(installDir, 'current-release.json'), JSON.stringify({
    schemaVersion: 1,
    releaseId,
    version: '1.0.0',
    capability: 'immutable-release-v1',
    bundleSha256: '',
    relativeRoot: `releases/${releaseId}`,
    manifestSha256: sha256(manifest),
    minNodeMajor: 22,
    activatedAt: new Date().toISOString(),
  }));
  return { root, installDir, launcher: path.join(launcherDir, 'bridge-launcher.mjs'), releaseId };
}

async function readChild(installDir) {
  try { return JSON.parse(fs.readFileSync(path.join(installDir, 'child-ready.json'), 'utf8')); }
  catch { return null; }
}

async function waitForRuntime(installDir, port, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const record = JSON.parse(fs.readFileSync(path.join(installDir, 'bridge-port.json'), 'utf8'));
      const token = fs.readFileSync(path.join(installDir, 'local-control-token.txt'), 'utf8').trim();
      if (record.port === port && token) {
        const response = await fetch(`http://127.0.0.1:${port}/api/runtime-identity`, {
          headers: { 'X-Bridge-Local-Token': token, Connection: 'close' },
          signal: AbortSignal.timeout(1000),
        });
        if (response.status === 200) return await response.json();
      }
    } catch { /* wait for readiness */ }
    await delay(50);
  }
  throw new Error('Timed out waiting for Bridge runtime identity');
}

async function stopProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([once(child, 'exit'), delay(3000)]);
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
}

test('supervisor owns a pinned child, restarts it after unexpected exit, and forwards shutdown', async t => {
  const fixture = makeSupervisorFixture(t);
  const supervisor = spawn(process.execPath, [fixture.launcher, 'start', '--supervisor', '--mode', 'local',
    '--port', '39140', '--data-dir', fixture.installDir], {
    env: { ...process.env, AC_DISABLE_BOOT_HEAL: '1' },
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  t.after(() => stopProcess(supervisor));
  let supervisorStderr = '';
  supervisor.stderr.on('data', chunk => { supervisorStderr += String(chunk); });
  const first = await waitFor(async () => {
    const child = await readChild(fixture.installDir);
    return child?.releaseId === fixture.releaseId ? child : null;
  }, 'first supervised child');
  assert.notEqual(first.pid, supervisor.pid);
  assert.equal(first.supervisorPid, supervisor.pid);

  process.kill(first.pid, 'SIGKILL');
  const second = await waitFor(async () => {
    const child = await readChild(fixture.installDir);
    return child && child.pid !== first.pid && child.releaseId === fixture.releaseId ? child : null;
  }, 'restarted supervised child').catch(error => {
    error.message += ` supervisorExit=${supervisor.exitCode} stderr=${supervisorStderr}`;
    throw error;
  });
  assert.equal(second.supervisorPid, supervisor.pid);

  supervisor.kill('SIGTERM');
  await waitFor(() => supervisor.exitCode !== null || supervisor.signalCode !== null, 'supervisor shutdown');
  await waitFor(async () => {
    try { process.kill(second.pid, 0); return false; }
    catch { return true; }
  }, 'child shutdown after supervisor termination');
});

test('real Bridge runs under a persistent supervisor and restarts the same immutable release', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-real-supervisor-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installDir = path.join(root, 'install');
  const sourceBridgeDir = path.join(repoRoot, 'bridge');
  const sourceMcpPath = path.join(repoRoot, 'native', 'desktop-commander', 'windows-full-mcp.mjs');
  const { installed } = installLauncherShims({
    installDir,
    sourceBridgeDir,
    launcherFiles: [
      ['bridge-launcher.mjs', 'bridge-launcher.mjs'],
      ['auto-update.mjs', 'auto-update.mjs'],
      ['release-manager.mjs', 'release-manager.mjs'],
      ['bridge-events.mjs', 'bridge-events.mjs'],
      ['mcp-security.mjs', 'mcp-security.mjs'],
      ['mcp-stdio-launcher.mjs', 'windows-full-mcp.mjs'],
      ['Run-HiddenBridge.vbs', 'Launch-BridgeHidden.vbs'],
      ['Launch-BridgeTray.ps1', 'Launch-BridgeTray.ps1'],
    ],
  });
  const releaseId = stageImmutableRelease({ installDir, version: '6.0.0', sourceBridgeDir, sourceMcpPath }).releaseId;
  await activateImmutableRelease({ installDir, releaseId });
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const supervisor = spawn(process.execPath, [installed['bridge-launcher.mjs'], 'start', '--supervisor', '--mode', 'local',
    '--port', String(port), '--data-dir', installDir], {
    env: { ...process.env, AC_DISABLE_BOOT_HEAL: '1', AC_BRIDGE_AUTO_UPDATE: '0' },
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  t.after(() => stopProcess(supervisor));
  const first = await waitForRuntime(installDir, port);
  assert.equal(first.releaseId, releaseId);
  assert.equal(first.supervisorPid, supervisor.pid);
  assert.notEqual(first.pid, supervisor.pid);
  process.kill(first.pid, 'SIGKILL');
  const second = await waitFor(async () => {
    const identity = await waitForRuntime(installDir, port, 1000).catch(() => null);
    return identity && identity.pid !== first.pid ? identity : null;
  }, 'restarted real Bridge child');
  assert.equal(second.releaseId, releaseId);
  assert.equal(second.supervisorPid, supervisor.pid);
  supervisor.kill('SIGTERM');
  await waitFor(() => supervisor.exitCode !== null || supervisor.signalCode !== null, 'real supervisor shutdown');
});

function writeProtocolRelease(installDir, releaseId, version) {
  const releaseDir = path.join(installDir, 'releases', releaseId);
  fs.mkdirSync(path.join(releaseDir, 'bridge'), { recursive: true });
  const cli = `
import fs from 'node:fs';
export async function runBridgeCli(argv) {
  const releaseId = process.env.AC_BRIDGE_ACTIVE_RELEASE_ID;
  const port = Number(argv[argv.indexOf('--port') + 1]);
  const handoff = process.env.AC_BRIDGE_HANDOFF === '1';
  const send = message => process.send?.(message, () => {});
  if (handoff) {
    send({ type: 'ready', protocolVersion: 1, releaseId, port, pid: process.pid });
    process.on('message', message => {
      if (message?.type === 'bridge-upgrade-prepare-commit') send({ type: 'bridge-upgrade-tunnel-ready', protocolVersion: 1, requestId: message.requestId, generation: message.generation, releaseId });
      if (message?.type === 'bridge-upgrade-commit') send({ type: 'bridge-upgrade-committed', protocolVersion: 1, requestId: message.requestId, generation: message.generation, releaseId, pid: process.pid });
      if (message?.type === 'shutdown') process.exit(0);
    });
  } else {
    send({ type: 'bridge-upgrade-capable', releaseId, port });
    process.on('message', message => {
      if (message?.type === 'bridge-upgrade-if-idle') {
        send({ type: 'bridge-upgrade-accepted', from: releaseId, to: message.to, requestId: message.requestId });
        process.exit(0);
      }
      if (message?.type === 'shutdown') process.exit(0);
    });
  }
  setInterval(() => {}, 1000);
}
`;
  fs.writeFileSync(path.join(releaseDir, 'bridge', 'windows-bridge-cli.mjs'), cli);
  const manifest = JSON.stringify({
    schemaVersion: 1, releaseId, version, capability: 'immutable-release-v1',
    workspacePolicyVersion: 1, files: { 'bridge/windows-bridge-cli.mjs': sha256(cli) },
  });
  fs.writeFileSync(path.join(releaseDir, 'release-manifest.json'), manifest);
  return { releaseDir, manifestSha256: sha256(manifest) };
}

function writeProtocolPointer(installDir, filename, releaseId, version, manifestSha256) {
  fs.writeFileSync(path.join(installDir, filename), JSON.stringify({
    schemaVersion: 1, releaseId, version, capability: 'immutable-release-v1', bundleSha256: '',
    relativeRoot: `releases/${releaseId}`, manifestSha256, minNodeMajor: 22, activatedAt: new Date().toISOString(),
  }));
}

test('OpenAI-mode handoff keeps candidate isolated until tunnel-ready and commit', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-openai-handoff-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installDir = path.join(root, 'install');
  const launcherDir = path.join(installDir, 'launcher');
  fs.mkdirSync(launcherDir, { recursive: true });
  const launcher = path.join(launcherDir, 'bridge-launcher.mjs');
  fs.copyFileSync(launcherSource, launcher);
  const fromId = '1.0.0-aaaaaaaaaaaa', toId = '1.1.0-bbbbbbbbbbbb';
  const from = writeProtocolRelease(installDir, fromId, '1.0.0');
  const to = writeProtocolRelease(installDir, toId, '1.1.0');
  writeProtocolPointer(installDir, 'current-release.json', fromId, '1.0.0', from.manifestSha256);
  const old = spawn(process.execPath, [launcher, 'start', '--mode', 'openai', '--port', '39140', '--data-dir', installDir], {
    env: { ...process.env, AC_BRIDGE_EXPECTED_RELEASE: fromId }, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  t.after(() => stopProcess(old));
  const ready = await once(old, 'message', { signal: AbortSignal.timeout(5000) });
  assert.equal(ready[0].type, 'bridge-upgrade-capable');
  writeProtocolPointer(installDir, 'current-release.json', toId, '1.1.0', to.manifestSha256);
  writeProtocolPointer(installDir, 'previous-release.json', fromId, '1.0.0', from.manifestSha256);
  const result = await replaceSupervisedBridge(old, installDir, fromId, toId, 39140, 'a'.repeat(64));
  t.after(() => stopProcess(result.child));
  assert.equal(result.state, 'started');
  assert.equal(result.servingReleaseId, toId);
  assert.notEqual(result.child.pid, old.pid);
});

test('resolveNextAutoUpdateGeneration seeds from persisted state after restart and guards corrupt values', async t => {
  const { runAutoUpdateCycle, writeAutoUpdateState } = await import('./auto-update.mjs');

  assert.equal(resolveNextAutoUpdateGeneration(1, { generation: 7 }), 8);
  assert.equal(resolveNextAutoUpdateGeneration(10, { generation: 7 }), 11);
  assert.equal(resolveNextAutoUpdateGeneration(1, null), 2);
  assert.equal(resolveNextAutoUpdateGeneration(1, { generation: -5 }), 2);
  assert.equal(resolveNextAutoUpdateGeneration(1, { generation: 3.5 }), 2);
  assert.equal(resolveNextAutoUpdateGeneration(1, { generation: '9' }), 2);
  assert.equal(resolveNextAutoUpdateGeneration(1, { generation: Number.MAX_SAFE_INTEGER }), 2);
  assert.equal(resolveNextAutoUpdateGeneration(-1, { generation: 4 }), 5);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-gen-seed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeAutoUpdateState(dir, {
    schemaVersion: 1,
    generation: 7,
    lastCheckAt: '2026-12-29T00:00:00.000Z',
    lastResult: 'up-to-date',
    latestVersion: '6.8.4',
    stagedReleaseId: null,
    activeReleaseId: '6.8.4-aaaaaaaaaaaa',
    lastError: null,
    nextCheckAt: '2026-12-29T00:01:00.000Z',
  });
  const nextGen = resolveNextAutoUpdateGeneration(1, { generation: 7 });
  const res = await runAutoUpdateCycle({
    installDir: dir,
    dataDir: dir,
    currentReleaseId: '6.8.4-aaaaaaaaaaaa',
    currentVersion: '6.8.4',
    stateSchemaVersion: 1,
    generation: nextGen,
    now: () => new Date('2026-12-30T00:00:00.000Z'),
    verifyStagedRelease: async () => ({ ok: false }),
    readControl: () => ({ schemaVersion: 1, disabled: false, generation: 0 }),
  });
  assert.notEqual(res.lastError, 'generation-stale');
  assert.equal(res.state.generation, 8);
});
