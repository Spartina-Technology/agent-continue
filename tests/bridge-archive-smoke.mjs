// Run via stdin from an isolated, extracted Windows Bridge archive.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { activateImmutableRelease, resolveActiveRelease, rollbackImmutableRelease,
  activateSupervisedLocalRelease, installLauncherShims,
  stageImmutableRelease } from './bridge/release-manager.mjs';
import { observeLocalBridge } from './bridge/windows-bridge-cli.mjs';

const installDir = mkdtempSync(path.resolve('smoke-install-'));
const stage = version => stageImmutableRelease({
  installDir, version, sourceBridgeDir: path.resolve('bridge'),
  sourceMcpPath: path.resolve('native/desktop-commander/windows-full-mcp.mjs'),
});
const stagePrior = version => {
  const root = mkdtempSync(path.resolve('smoke-prior-'));
  const sourceBridge = path.join(root, 'bridge');
  cpSync(path.resolve('bridge'), sourceBridge, { recursive: true });
  const serverFile = path.join(sourceBridge, 'streamable-http-server.mjs');
  writeFileSync(serverFile, readFileSync(serverFile, 'utf8').replace(/const BRIDGE_VERSION = '[^']+';/, `const BRIDGE_VERSION = '${version}';`));
  const sourceMcp = path.join(root, 'windows-full-mcp.mjs');
  cpSync(path.resolve('native/desktop-commander/windows-full-mcp.mjs'), sourceMcp);
  writeFileSync(sourceMcp, readFileSync(sourceMcp, 'utf8').replace(/export const SERVER_VERSION = '[^']+';/, `export const SERVER_VERSION = '${version}';`));
  return stageImmutableRelease({ installDir, version, sourceBridgeDir: sourceBridge, sourceMcpPath: sourceMcp });
};
const activate = (releaseId, preflightCheck) =>
  activateImmutableRelease({ installDir, releaseId, preflightCheck });
const resolve = () => resolveActiveRelease({ installDir, allowLegacyFallback: false });

// Synthetic prior pointer only; the candidate itself must pass a real startup.
const prior = stagePrior('5.11.1');
const candidate = stage();
assert.notEqual(candidate.releaseId, prior.releaseId);
assert.equal((await activate(prior.releaseId)).ok, true);
assert.equal((await activate(candidate.releaseId, () => false)).rolledBack, true);
assert.equal(resolve().releaseId, prior.releaseId);
assert.equal((await activate(candidate.releaseId)).ok, true);
const active = resolve();
assert.equal(active.releaseId, candidate.releaseId);
const load = name => import(pathToFileURL(path.join(active.releaseDir, 'bridge', name)));
const { createStreamableHttpBridge } = await load('streamable-http-server.mjs');
const { startTunnelSupervisor } = await load('tunnel-supervisor.mjs');
assert.equal(typeof startTunnelSupervisor, 'function');
const bridge = createStreamableHttpBridge({ dataDir: process.cwd() + '/state', port: 0, tunnelMode: 'local' });
let testPort;
try {
  const { port } = await bridge.start();
  testPort = port;
  assert.ok(port > 0);
  for (const paused of [false, true, false]) {
    bridge.security.setPaused(paused);
    const res = await fetch('http://127.0.0.1:' + port + '/readyz', {
      redirect: 'error', signal: AbortSignal.timeout(3000)
    });
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.bridge, true);
    assert.equal(data.version, active.pointer.version);
    assert.equal(data.paused, paused);
    assert.equal(data.tunnelMode, 'local');
    assert.equal(data.port, port);
    assert.equal(data.tools > 0, !paused);
  }
} finally {
  await bridge.stop();
}
assert.equal((await rollbackImmutableRelease({ installDir })).ok, true);
assert.equal(resolve().releaseId, prior.releaseId);

const { installed } = installLauncherShims({ installDir, sourceBridgeDir:path.resolve('bridge') });
// Read-only grants require canonical roots, even when TEMP contains RUNNER~1.
const workspace = realpathSync.native(mkdtempSync(path.resolve('smoke-workspace-')));
const config = path.join(installDir, 'bridge-config.json');
writeFileSync(config, JSON.stringify({fullAccess:false, workspaceReadOnly:true,
  workspaceRoots:[workspace], computerUseEnabled:false}));
async function checkReadOnly() {
  const res = await fetch('http://127.0.0.1:' + testPort + '/readyz', {
    redirect:'error', signal:AbortSignal.timeout(3000)
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).tools, 1);
  const saved = JSON.parse(readFileSync(config, 'utf8'));
  assert.deepEqual(saved.workspaceRoots, [workspace]);
  const {resolveWorkspaceScope} = await import(pathToFileURL(resolve().mcpEntry));
  assert.deepEqual(resolveWorkspaceScope(saved, installDir)?.active, ['read_file']);
}
const old = spawn(process.execPath, [installed['bridge-launcher.mjs'], 'start', '--mode', 'local',
  '--port', String(testPort), '--data-dir', installDir], {
  windowsHide:true, stdio:['ignore','ignore','ignore','ipc'], timeout:20000,
  env:{...process.env, AC_DISABLE_BOOT_HEAL:'1'},
});
let next;
try {
  const signal = AbortSignal.timeout(6000);
  const [ready] = await Promise.race([
    once(old, 'message', {signal}),
    once(old, 'exit', {signal}).then(([code, reason]) => {
      throw new Error(`Bridge exited before readiness: ${code ?? reason}`);
    }),
  ]);
  assert.equal(ready.releaseId, prior.releaseId);
  assert.equal(ready.port, testPort);
  const observeDaemon = () => observeLocalBridge(installDir, testPort);
  assert.deepEqual(await observeLocalBridge(installDir, 0), {state:'Unknown'});
  assert.deepEqual(await observeLocalBridge(path.join(installDir, 'missing'), testPort), {state:'Unknown'});
  assert.deepEqual(await observeDaemon(), {
    state:'Authenticated', pid:old.pid, port:testPort, releaseId:prior.releaseId,
  });
  await checkReadOnly();
  const result = await activateSupervisedLocalRelease({
    installDir, releaseId:candidate.releaseId, child:old, observeDaemon,
  });
  next = result.child;
  assert.equal(result.state, 'started');
  assert.equal(old.exitCode, 0);
  assert.notEqual(next.pid, old.pid);
  assert.deepEqual(await observeDaemon(), {
    state:'Authenticated', pid:next.pid, port:testPort, releaseId:candidate.releaseId,
  });
  await checkReadOnly();
} finally {
  for (const child of new Set([old, next])) {
    if (!child || child.exitCode !== null || child.signalCode !== null) continue;
    const exited = once(child, 'exit', {signal:AbortSignal.timeout(4000)});
    child.kill('SIGTERM');
    await exited;
  }
}
