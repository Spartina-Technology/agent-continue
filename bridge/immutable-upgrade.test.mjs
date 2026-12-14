import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { EventEmitter, once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CURRENT_RELEASE_FILENAME,
  PREVIOUS_RELEASE_FILENAME,
  REQUIRED_BRIDGE_FILES,
  REQUIRED_RELEASE_FILES,
  acquireSingleInstanceFence,
  activateImmutableRelease,
  activateSupervisedLocalRelease,
  inspectInstalledReleases,
  installLauncherShims,
  pruneInactiveReleases,
  readReleasePointer,
  resolveActiveRelease,
  rollbackImmutableRelease,
  stageImmutableRelease,
  verifyImmutableReleaseDir,
} from './release-manager.mjs';
import { resolveLauncherTarget, requestIdleHandoff } from './bridge-launcher.mjs';
import { resolveMcpLauncherTarget } from './mcp-stdio-launcher.mjs';
import { ensureWindowsPersistenceTask } from './one-click-engine.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_BRIDGE_DIR = path.join(REPO_ROOT, 'bridge');
const SOURCE_MCP_PATH = path.join(REPO_ROOT, 'native', 'desktop-commander', 'windows-full-mcp.mjs');

test('Windows Bridge installer attributes readiness to the prepared release, not just the process', { skip: process.platform !== 'win32' }, () => {
  const output = execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File',
    path.join(REPO_ROOT, 'tests', 'windows-bridge-release-readiness-tests.ps1')],
  { encoding: 'utf8', windowsHide: true });
  assert.match(output, /BridgeReleaseReadinessFixturesPassed/);
});

function makeTempDir(prefix = 'ac-immutable-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeBridgeSourceCopy(baseDir, tagComment = '', version = '') {
  const srcBridge = path.join(baseDir, 'bridge');
  const srcMcpDir = path.join(baseDir, 'native', 'desktop-commander');
  fs.mkdirSync(srcBridge, { recursive: true });
  fs.mkdirSync(srcMcpDir, { recursive: true });
  for (const file of REQUIRED_BRIDGE_FILES) {
    let content = fs.readFileSync(path.join(SOURCE_BRIDGE_DIR, file));
    if (tagComment && file === 'bridge-events.mjs') {
      content = Buffer.concat([content, Buffer.from(`\n// release-marker:${tagComment}\n`, 'utf8')]);
    }
    fs.writeFileSync(path.join(srcBridge, file), content);
  }
  const mcpPath = path.join(srcMcpDir, 'windows-full-mcp.mjs');
  fs.copyFileSync(SOURCE_MCP_PATH, mcpPath);
  if (version) {
    for (const [file, label] of [[path.join(srcBridge, 'streamable-http-server.mjs'), 'BRIDGE_VERSION'], [mcpPath, 'SERVER_VERSION']]) {
      const source = fs.readFileSync(file, 'utf8');
      fs.writeFileSync(file, source.replace(new RegExp(label + " = '[^']+'"), label + " = '" + version + "'"));
    }
  }
  return { srcBridge, mcpPath };
}

test('read-only installs refuse incompatible release switches, rollback and standalone launchers', async t => {
  const temp = fs.realpathSync.native(makeTempDir('ac-readonly-release-'));
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
  const installDir = path.join(temp,'control');
  const work = fs.mkdtempSync(path.join(temp,'work-'));
  const old = makeBridgeSourceCopy(path.join(temp,'old'),'old');
  const current = makeBridgeSourceCopy(path.join(temp,'new'),'new');
  fs.writeFileSync(old.mcpPath,fs.readFileSync(old.mcpPath,'utf8')
    .replace('export const WORKSPACE_READ_ONLY_V1 = true;', ''));
  const stage = src => stageImmutableRelease({installDir,sourceBridgeDir:src.srcBridge,sourceMcpPath:src.mcpPath,
    version:'5.11.1'});
  const previous = stage(old);
  const target = stage(current);
  assert.equal(previous.manifest.workspacePolicyVersion,undefined);
  assert.equal(target.manifest.workspacePolicyVersion,1);
  installLauncherShims({installDir,sourceBridgeDir:current.srcBridge});
  const run = (file,args) => spawnSync(process.execPath,[path.join(installDir,'launcher',file),...args], {
    windowsHide:true,timeout:7000,encoding:'utf8',input:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})+'\n',
    env:{HOME:temp,LOCALAPPDATA:temp,USERPROFILE:temp,SystemRoot:process.env.SystemRoot,AC_DISABLE_BOOT_HEAL:'1'},
  });
  const activate = releaseId => activateImmutableRelease({installDir,releaseId});
  await activate(previous.releaseId);
  const config = path.join(installDir,'bridge-config.json');
  const saved = JSON.stringify({fullAccess:false,workspaceRoots:[work],workspaceReadOnly:true});
  fs.writeFileSync(config,saved);
  for (const res of [run('bridge-launcher.mjs',['start','--mode','local','--no-download','--data-dir',installDir]),
    run('windows-full-mcp.mjs',[])]) {
    assert.equal(res.status,1);
    assert.match(res.stderr,/launcher_workspace_upgrade_required/);
  }
  // Simulate a read-only grant saved after an earlier compatible upgrade.
  fs.unlinkSync(config);
  await activate(target.releaseId);
  fs.writeFileSync(config,saved);
  const review = inspectInstalledReleases(installDir,previous.releaseId);
  assert.equal(review.running,'previous');
  assert.equal(review.selected.version,review.previous.version);
  assert.equal(review.selected.state,'files-verified');
  assert.equal(review.selected.declaresReadOnly,true);
  assert.equal(review.previous.declaresReadOnly,false);
  assert.equal(inspectInstalledReleases(installDir,target.releaseId).running,'selected');
  assert.equal(inspectInstalledReleases(installDir,null).running,'unobserved');
  assert.ok(!JSON.stringify(review).includes(previous.releaseId));
  const actual = run('windows-full-mcp.mjs',[]);
  assert.equal(actual.status,0,actual.stderr);
  assert.deepEqual(JSON.parse(actual.stdout).result.tools.map(t=>t.name),['read_file']);
  const handoff = run('bridge-launcher.mjs',['verify-upgrade-pair',previous.releaseId,'--data-dir',installDir]);
  assert.equal(handoff.status,1);
  assert.match(handoff.stderr,/workspace_upgrade_required/);
  await assert.rejects(activate(previous.releaseId),/BRIDGE_WORKSPACE_UPGRADE_REQUIRED/);
  assert.equal((await rollbackImmutableRelease({installDir})).error,'previous_release_workspace_incompatible');
  assert.equal(readReleasePointer(installDir).pointer.releaseId,target.releaseId);
  assert.equal(fs.readFileSync(config,'utf8'),saved);
  fs.appendFileSync(path.join(installDir,'releases',target.releaseId,'bridge','bridge-events.mjs'),'\n');
  assert.deepEqual(inspectInstalledReleases(installDir,target.releaseId).selected,{state:'unverified'});
});

async function isPortFree(port) {
  return await new Promise(resolve => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => {
      srv.close(() => resolve(true));
    });
  });
}

async function findAdjacentFreePorts(count = 4) {
  // Stay below Windows/IANA dynamic ephemeral range (49152-65535) to avoid transient OS port reuse.
  for (let attempt = 0; attempt < 60; attempt++) {
    const base = 40200 + Math.floor(Math.random() * 7000);
    let allFree = true;
    for (let i = 0; i < count; i++) {
      if (!(await isPortFree(base + i))) {
        allFree = false;
        break;
      }
    }
    if (allFree) return base;
  }
  throw new Error('Could not find adjacent free loopback ports for test');
}

async function canConnect(port) {
  return await new Promise(resolve => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    sock.setTimeout(300);
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('timeout', () => { sock.destroy(); resolve(false); });
    sock.once('error', () => { sock.destroy(); resolve(false); });
  });
}

async function waitForDaemonReady(dataDir, expectedPort, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  const portFile = path.join(dataDir, 'bridge-port.json');
  const tokenFile = path.join(dataDir, 'local-control-token.txt');
  while (Date.now() < deadline) {
    if (fs.existsSync(portFile) && fs.existsSync(tokenFile)) {
      try {
        const rec = JSON.parse(fs.readFileSync(portFile, 'utf8'));
        const tok = fs.readFileSync(tokenFile, 'utf8').trim();
        if (rec?.port === expectedPort && tok) {
          const res = await fetch(`http://127.0.0.1:${expectedPort}/api/runtime-identity`, {
            headers: { 'X-Bridge-Local-Token': tok },
            signal: AbortSignal.timeout(1000),
          });
          if (res.status === 200) {
            const body = await res.json();
            return { portRec: rec, token: tok, identity: body };
          }
        }
      } catch { /* retry until listening */ }
    }
    await new Promise(r => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for Bridge daemon on 127.0.0.1:${expectedPort}`);
}

async function stopChild(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  try { proc.kill('SIGTERM'); } catch { /* ignore */ }
  await Promise.race([
    new Promise(resolve => proc.once('exit', resolve)),
    new Promise(resolve => setTimeout(resolve, 2500)),
  ]);
  if (proc.exitCode === null && proc.signalCode === null) {
    try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    await Promise.race([
      new Promise(resolve => proc.once('exit', resolve)),
      new Promise(resolve => setTimeout(resolve, 1500)),
    ]);
  }
}

test('immutable releases stage versioned directories, switch atomically, preserve prior release bytes, and reject tampering', async () => {
  const tmpRoot = makeTempDir('ac-imm-stage-');
  const installDir = path.join(tmpRoot, 'install');
  const srcV1 = makeBridgeSourceCopy(path.join(tmpRoot, 'src-v1'), 'v1');
  const srcV2 = makeBridgeSourceCopy(path.join(tmpRoot, 'src-v2'), 'v2');

  try {
    installLauncherShims({ installDir, sourceBridgeDir: srcV1.srcBridge });
    const stagedV1 = stageImmutableRelease({
      installDir,
      sourceBridgeDir: srcV1.srcBridge,
      sourceMcpPath: srcV1.mcpPath,
      version: '5.6.0',
    });
    assert.equal(stagedV1.ok, true);
    assert.equal(stagedV1.reused, false);

    const act1 = await activateImmutableRelease({ installDir, releaseId: stagedV1.releaseId });
    assert.equal(act1.ok, true);
    assert.equal(act1.activeReleaseId, stagedV1.releaseId);
    assert.equal(act1.previousReleaseId, null);

    const resolved1 = resolveLauncherTarget(installDir);
    assert.equal(resolved1.mode, 'immutable');
    assert.equal(resolved1.releaseId, stagedV1.releaseId);
    assert.equal(resolved1.cliEntry, path.join(stagedV1.releaseDir, 'bridge', 'windows-bridge-cli.mjs'));

    const mcp1 = resolveMcpLauncherTarget(installDir);
    assert.equal(mcp1.mode, 'immutable');
    assert.equal(mcp1.releaseId, stagedV1.releaseId);

    // Stage and activate v2; v1 directory must remain untouched and recorded in previous-release.json
    const v1EventsBefore = fs.readFileSync(path.join(stagedV1.releaseDir, 'bridge', 'bridge-events.mjs'), 'utf8');
    const stagedV2 = stageImmutableRelease({
      installDir,
      sourceBridgeDir: srcV2.srcBridge,
      sourceMcpPath: srcV2.mcpPath,
      version: '5.7.0',
    });
    assert.notEqual(stagedV2.releaseId, stagedV1.releaseId);

    const act2 = await activateImmutableRelease({ installDir, releaseId: stagedV2.releaseId });
    assert.equal(act2.ok, true);
    assert.equal(act2.activeReleaseId, stagedV2.releaseId);
    assert.equal(act2.previousReleaseId, stagedV1.releaseId);

    assert.equal(fs.readFileSync(path.join(stagedV1.releaseDir, 'bridge', 'bridge-events.mjs'), 'utf8'), v1EventsBefore);
    assert.equal(verifyImmutableReleaseDir(installDir, stagedV1.releaseId).ok, true);
    assert.equal(resolveLauncherTarget(installDir).releaseId, stagedV2.releaseId);
    assert.equal(readReleasePointer(installDir, PREVIOUS_RELEASE_FILENAME).pointer.releaseId, stagedV1.releaseId);

    // Idempotent re-stage of identical v2 reuses directory without mutation
    const restagedV2 = stageImmutableRelease({
      installDir,
      sourceBridgeDir: srcV2.srcBridge,
      sourceMcpPath: srcV2.mcpPath,
      version: '5.7.0',
    });
    assert.equal(restagedV2.reused, true);
    assert.equal(restagedV2.releaseId, stagedV2.releaseId);

    // Tampering with an existing immutable release causes re-stage and launcher resolution to fail closed
    const tamperedFile = path.join(stagedV2.releaseDir, 'bridge', 'bridge-events.mjs');
    fs.appendFileSync(tamperedFile, '\n// tampered\n', 'utf8');
    assert.throws(
      () => stageImmutableRelease({
        installDir,
        sourceBridgeDir: srcV2.srcBridge,
        sourceMcpPath: srcV2.mcpPath,
        version: '5.7.0',
        releaseId: stagedV2.releaseId,
      }),
      /BRIDGE_RELEASE_INTEGRITY_MISMATCH/,
    );
    assert.throws(() => resolveLauncherTarget(installDir), /launcher_release_file_tampered/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('unrelated clean exit or stale acceptance never authorizes replacement', async () => {
  for (const stale of [false, true]) {
    const child = Object.assign(new EventEmitter(), {connected:true, exitCode:null});
    child.send = request => {
      if (stale) child.emit('message', {...request, type:'bridge-upgrade-accepted', requestId:'old'});
      child.emit('exit', 0, null);
    };
    assert.equal(await requestIdleHandoff(child, 'a', 'b'), 'unknown');
    assert.equal(child.listenerCount('message'), 0);
    assert.equal(child.listenerCount('exit'), 0);
  }
});

test('pinned handoff refuses an occupied port without disturbing ordinary startup fallback', async t => {
  const root = makeTempDir('ac-pin-port-');
  const installDir = path.join(root, 'install');
  const children = [];
  const blocker = net.createServer(socket => socket.destroy());
  t.after(async () => {
    for (const child of children) await stopChild(child);
    blocker.close();
    fs.rmSync(root, {recursive:true, force:true});
  });
  const port = await findAdjacentFreePorts(2);
  blocker.listen(port, '127.0.0.1');
  await once(blocker, 'listening');
  const src = makeBridgeSourceCopy(path.join(root, 'src'));
  const {installed} = installLauncherShims({installDir, sourceBridgeDir:src.srcBridge});
  const {releaseId} = stageImmutableRelease({installDir, version:'5.7.0',
    sourceBridgeDir:src.srcBridge, sourceMcpPath:src.mcpPath});
  await activateImmutableRelease({installDir, releaseId});
  const launch = expected => {
    const child = spawn(process.execPath, [installed['bridge-launcher.mjs'], 'start',
      '--mode','local','--port',String(port),'--data-dir',installDir], {
      env:{...process.env, AC_DISABLE_BOOT_HEAL:'1', AC_BRIDGE_INSTALL_DIR:installDir,
        AC_BRIDGE_EXPECTED_RELEASE:expected},
      windowsHide:true, stdio:'ignore', timeout:12000,
    });
    children.push(child);
    return child;
  };
  assert.deepEqual(await once(launch(releaseId), 'exit'), [75, null]);
  assert.equal(fs.existsSync(path.join(installDir, 'bridge-port.json')), false);
  const ordinary = launch('');
  const {identity} = await waitForDaemonReady(installDir, port + 1);
  assert.equal(identity.pid, ordinary.pid);
  assert.equal(identity.port, port + 1);
});

for (const fail of [false, true]) test('local supervised upgrade preserves port: ' + (fail ? 'rollback' : 'handoff'), async t => {
  const root = makeTempDir('ac-idle-');
  const installDir = path.join(root, 'install');
  const workspace = path.join(root, 'Scoped work');
  fs.mkdirSync(workspace);
  async function verifyScope() {
    const saved = JSON.parse(fs.readFileSync(path.join(installDir, 'bridge-config.json'), 'utf8'));
    const {token} = await waitForDaemonReady(installDir, port);
    const response = await fetch(`http://127.0.0.1:${port}/api/status`, {
      headers: {'X-Bridge-Local-Token':token, Connection:'close'},
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(response.status, 200);
    const {security} = await response.json();
    for (const scope of [saved, security]) {
      assert.equal(scope.fullAccess, false);
      assert.deepEqual(scope.workspaceRoots, [workspace]);
    }
  }
  const children = [];
  t.after(async () => {
    for (const child of children) await stopChild(child);
    fs.rmSync(root, {recursive:true, force:true});
  });
  const port = await findAdjacentFreePorts(2);
  const src = makeBridgeSourceCopy(path.join(root, 'src'));
  const {installed} = installLauncherShims({installDir, sourceBridgeDir:src.srcBridge});
  const stage = version => stageImmutableRelease({installDir, version,
    sourceBridgeDir:src.srcBridge, sourceMcpPath:src.mcpPath}).releaseId;
  const from = stage('5.6.0');
  if (fail) fs.writeFileSync(path.join(src.srcBridge, 'windows-bridge-cli.mjs'),
    'export async function runBridgeCli() { process.exitCode = 42; }');
  const to = stage('5.7.0');
  const wait = (emitter, event) => once(emitter, event, {signal: AbortSignal.timeout(8000)});
  async function launch(id, scopeArgs) {
    const child = spawn(process.execPath, [installed['bridge-launcher.mjs'], 'start',
      ...scopeArgs,
      '--mode', 'local', '--port', String(port), '--data-dir', installDir], {
      env:{...process.env, AC_DISABLE_BOOT_HEAL:'1', AC_BRIDGE_INSTALL_DIR:installDir},
      windowsHide:true, stdio:['ignore','ignore','ignore','ipc'], timeout:25000,
    });
    children.push(child);
    assert.deepEqual((await wait(child, 'message'))[0], {type:'bridge-upgrade-capable',releaseId:id,port});
    const {identity} = await waitForDaemonReady(installDir, port);
    assert.equal(identity.pid, child.pid);
    assert.equal(identity.port, port);
    assert.equal(identity.releaseId, id);
    return child;
  }
  await activateImmutableRelease({installDir,releaseId:from});
  const old = await launch(from, ['--workspace', workspace]);
  await verifyScope();
  const observeDaemon = async () => {
    const {identity} = await waitForDaemonReady(installDir, port);
    return {state:'Authenticated', pid:identity.pid, port:identity.port, releaseId:identity.releaseId};
  };
  const publish = extra => activateSupervisedLocalRelease({installDir,releaseId:to,
    child:old,observeDaemon,...extra});
  const denied = await publish({preflightCheck:() => false});
  assert.equal(denied.state, 'publication-failed');
  let observations = 0;
  await assert.rejects(publish({observeDaemon:async () => {
    const info = await observeDaemon();
    return ++observations === 1 ? info : {...info, pid:info.pid + 1};
  }}), /BRIDGE_HANDOFF_DAEMON_CHANGED/);
  assert.equal(resolveLauncherTarget(installDir).releaseId, from);
  assert.equal(old.exitCode, null);
  const request = {type:'bridge-upgrade-if-idle',from,to,requestId:crypto.randomUUID()};
  const blocked = await rollbackImmutableRelease({installDir,failedRelease:{current:to,previous:from}});
  assert.equal(blocked.error, 'daemon_already_running');
  const socket = net.connect(port, '127.0.0.1');
  t.after(() => socket.destroy());
  await wait(socket,'connect');
  socket.write('GET / HTTP/1.1\r\n');
  const result = await publish({preflightCheck:async () => {
    for (const [message, reason] of [[{...request,to:'wrong'},'identity'],[request,'busy']]) {
      const reply = wait(old,'message');
      old.send(message);
      assert.deepEqual((await reply)[0], {type:'bridge-upgrade-deferred',reason,requestId:request.requestId});
    }
    const closed = wait(socket,'close');
    socket.destroy();
    await closed;
    return true;
  }});
  if (result.child) children.push(result.child);
  assert.equal(result.state, fail ? 'recovered' : 'started');
  assert.equal(result.ok, !fail);
  assert.equal(result.servingReleaseId, fail ? from : to);
  assert.equal(old.exitCode, 0);
  const {identity} = await waitForDaemonReady(installDir, port);
  assert.equal(identity.pid, result.child.pid);
  assert.equal(identity.port, port);
  assert.equal(identity.releaseId, fail ? from : to);
  await verifyScope();
  assert.equal(resolveLauncherTarget(installDir).releaseId, identity.releaseId);
  assert.equal(readReleasePointer(installDir, PREVIOUS_RELEASE_FILENAME).pointer.releaseId, from);
  // Handoff preserves argv. A separate launch must restore scope from disk alone.
  if (!fail) {
    await stopChild(result.child);
    await launch(to, []);
    await verifyScope();
  }
});

test('failed cold launch rolls back to a serving Bridge on the original port', async () => {
  const root = makeTempDir('ac-cold-fallback-');
  const installDir = path.join(root, 'install');
  const children = [];
  try {
    const port = await findAdjacentFreePorts(2);
    const good = makeBridgeSourceCopy(path.join(root, 'good'));
    const bad = makeBridgeSourceCopy(path.join(root, 'bad'));
    fs.writeFileSync(path.join(bad.srcBridge, 'windows-bridge-cli.mjs'),
      'export async function runBridgeCli() { process.exitCode = 42; }');
    const {installed} = installLauncherShims({installDir, sourceBridgeDir:good.srcBridge});
    const stage = (src, version) => stageImmutableRelease({
      installDir, version, sourceBridgeDir:src.srcBridge, sourceMcpPath:src.mcpPath,
    }).releaseId;
    const stable = stage(good, '5.6.0');
    const candidate = stage(bad, '5.7.0');
    const launch = () => {
      const child = spawn(process.execPath, [installed['bridge-launcher.mjs'], 'start',
        '--mode', 'local', '--port', String(port), '--data-dir', installDir], {
        env:{...process.env, AC_DISABLE_BOOT_HEAL:'1', AC_BRIDGE_INSTALL_DIR:installDir},
        windowsHide:true, stdio:'ignore', timeout:20000,
      });
      children.push(child);
      return child;
    };
    const verifyStable = async () => {
      const child = launch();
      const {identity} = await waitForDaemonReady(installDir, port);
      assert.equal(identity.pid, child.pid);
      assert.equal(identity.port, port);
      assert.equal(identity.releaseId, stable);
      return child;
    };
    await activateImmutableRelease({installDir, releaseId:stable, preflightCheck:() => ({ok:true})});
    await stopChild(await verifyStable());
    let exitCode;
    const result = await activateImmutableRelease({installDir, releaseId:candidate, preflightCheck:async () => {
      const child = launch();
      exitCode = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', resolve);
      });
      // No readiness receipt: even a missing return must not approve the candidate.
    }});
    assert.equal(exitCode, 42);
    assert.equal(result.rolledBack, true);
    assert.equal(result.activeReleaseId, stable);
    await verifyStable();
  } finally {
    for (const child of children) await stopChild(child);
    fs.rmSync(root, {recursive:true, force:true});
  }
});

test('Windows installer recovers a failed cold launch with real processes', {skip:process.platform !== 'win32'}, async t => {
  const root = makeTempDir('ac-real-rollback-');
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const installDir = path.join(root, 'install');
  const port = await findAdjacentFreePorts(11);
  const good = makeBridgeSourceCopy(path.join(root, 'good'));
  const bad = makeBridgeSourceCopy(path.join(root, 'bad'));
  fs.writeFileSync(path.join(bad.srcBridge, 'windows-bridge-cli.mjs'),
    'export async function runBridgeCli() { process.exitCode = 42; }');
  const {installed} = installLauncherShims({installDir, sourceBridgeDir:good.srcBridge});
  const activate = async (src, version) => {
    const {releaseId} = stageImmutableRelease({
      installDir, version, sourceBridgeDir:src.srcBridge, sourceMcpPath:src.mcpPath,
    });
    await activateImmutableRelease({installDir, releaseId});
    return releaseId;
  };
  const stable = await activate(good, '5.6.0');
  const candidate = await activate(bad, '5.7.0');
  const {psExe, psLoader, q} = powerShellReleaseFixture();
  const script = [
    psLoader,
    "foreach ($name in 'Read-BridgeRuntimeFile','Get-BridgeDaemonObservation','Test-BridgeSameDaemonObservation','Start-BridgeDaemonWithVerifiedIdentity') {",
    "  $fn=$ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name},$true)",
    "  . ([scriptblock]::Create($fn.Extent.Text))",
    "}",
    "function Assert-BridgeStartupPreflight { @{Task=$null; Shortcut=$null} }",
    "$script:children = [Collections.ArrayList]::new()",
    "function Start-Process {",
    "  $p = Microsoft.PowerShell.Management\\Start-Process @args",
    "  [void]$script:children.Add($p); return $p",
    "}",
    "$env:AC_DISABLE_BOOT_HEAL='1'; $effectiveMode='local'; $OpenAIProfile='fixture'",
    "$InstallDir=$env:AC_BRIDGE_INSTALL_DIR=" + q(installDir),
    "$Port=" + port + "; $nodeExe=" + q(process.execPath),
    "$launcherCliEntry=" + q(installed['bridge-launcher.mjs']),
    "$launcherArgLine=" + q(`"${installed['bridge-launcher.mjs']}" start --mode local --profile fixture --port ${port} --data-dir "${installDir}"`),
    'try {',
    '  $result = Start-BridgeDaemonWithVerifiedIdentity ' + q(candidate) + ' ' + q(stable),
    '  if ($children.Count -ne 2 -or $children[0].ExitCode -ne 42 -or $children[1].HasExited) { throw "wrong launch sequence" }',
    '  if ($result.Origin -ne "recovered" -or $result.Port -ne $Port -or $result.ReleaseId -cne ' + q(stable) + ') { throw "wrong recovery" }',
    '  "RecoveredVerified"',
    '} finally { foreach ($p in $children) { if (!$p.HasExited) { $p.Kill(); $p.WaitForExit() } } }',
  ].join('\n');
  const output = execFileSync(psExe, ['-NoProfile','-NonInteractive','-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], {encoding:'utf8', windowsHide:true});
  assert.match(output, /RecoveredVerified/);
  assert.equal(resolveLauncherTarget(installDir).releaseId, stable);
  assert.equal(readReleasePointer(installDir, PREVIOUS_RELEASE_FILENAME).pointer.releaseId, stable,
    'automatic recovery must not promote the failed build to fallback');
  assert.equal(await isPortFree(port), true);
});

test('atomic pointer swap rolls back cleanly when new release fails preflight and supports explicit rollback', async () => {
  const tmpRoot = makeTempDir('ac-imm-rollback-');
  const installDir = path.join(tmpRoot, 'install');
  const srcV1 = makeBridgeSourceCopy(path.join(tmpRoot, 'src-v1'), 'v1-good');
  const srcV2 = makeBridgeSourceCopy(path.join(tmpRoot, 'src-v2'), 'v2-bad-preflight');
  const srcV3 = makeBridgeSourceCopy(path.join(tmpRoot, 'src-v3'), 'v3-good');

  try {
    // 1. Fresh-install preflight failure removes current-release.json instead of leaving a broken active pointer
    const stagedV1 = stageImmutableRelease({
      installDir,
      sourceBridgeDir: srcV1.srcBridge,
      sourceMcpPath: srcV1.mcpPath,
      version: '5.6.0',
    });
    const failedFresh = await activateImmutableRelease({
      installDir,
      releaseId: stagedV1.releaseId,
      preflightCheck: async () => ({ ok: false, error: 'synthetic_cold_preflight_failed' }),
    });
    assert.equal(failedFresh.ok, false);
    assert.equal(failedFresh.rolledBack, true);
    assert.equal(failedFresh.activeReleaseId, null);
    assert.equal(readReleasePointer(installDir, CURRENT_RELEASE_FILENAME).exists, false);

    // 2. Activate v1 cleanly
    const act1 = await activateImmutableRelease({ installDir, releaseId: stagedV1.releaseId });
    assert.equal(act1.ok, true);
    assert.equal(resolveLauncherTarget(installDir).releaseId, stagedV1.releaseId);

    // 3. Stage v2 and fail preflight -> current-release.json rolls back atomically to v1
    const stagedV2 = stageImmutableRelease({
      installDir,
      sourceBridgeDir: srcV2.srcBridge,
      sourceMcpPath: srcV2.mcpPath,
      version: '5.7.0',
    });
    let observedPointerDuringPreflight = null;
    const failedSwitch = await activateImmutableRelease({
      installDir,
      releaseId: stagedV2.releaseId,
      preflightCheck: async () => {
        observedPointerDuringPreflight = readReleasePointer(installDir, CURRENT_RELEASE_FILENAME).pointer.releaseId;
        throw new Error('simulated_new_release_smoke_failure');
      },
    });
    assert.equal(observedPointerDuringPreflight, stagedV2.releaseId);
    assert.equal(failedSwitch.ok, false);
    assert.equal(failedSwitch.rolledBack, true);
    assert.equal(failedSwitch.activeReleaseId, stagedV1.releaseId);
    assert.equal(failedSwitch.previousReleaseId, null, 'Failed upgrade must also restore previous-release.json');
    assert.equal(readReleasePointer(installDir, PREVIOUS_RELEASE_FILENAME).exists, false);
    assert.equal(failedSwitch.failedReleaseId, stagedV2.releaseId);
    assert.equal(readReleasePointer(installDir, CURRENT_RELEASE_FILENAME).pointer.releaseId, stagedV1.releaseId);
    assert.equal(resolveLauncherTarget(installDir).releaseId, stagedV1.releaseId);
    assert.equal(verifyImmutableReleaseDir(installDir, stagedV1.releaseId).ok, true);

    // 4. Activate v3 cleanly (current=v3, previous=v1), then fail a v2 preflight -> current stays v3 AND previous stays v1!
    const stagedV3 = stageImmutableRelease({
      installDir,
      sourceBridgeDir: srcV3.srcBridge,
      sourceMcpPath: srcV3.mcpPath,
      version: '5.8.0',
    });
    const act3 = await activateImmutableRelease({ installDir, releaseId: stagedV3.releaseId });
    assert.equal(act3.ok, true);
    assert.equal(resolveLauncherTarget(installDir).releaseId, stagedV3.releaseId);
    assert.equal(readReleasePointer(installDir, PREVIOUS_RELEASE_FILENAME).pointer.releaseId, stagedV1.releaseId);

    const failedFromV3 = await activateImmutableRelease({
      installDir,
      releaseId: stagedV2.releaseId,
      preflightCheck: async () => ({ ok: false, error: 'v2_rejected_from_v3' }),
    });
    assert.equal(failedFromV3.ok, false);
    assert.equal(failedFromV3.rolledBack, true);
    assert.equal(failedFromV3.activeReleaseId, stagedV3.releaseId);
    assert.equal(failedFromV3.previousReleaseId, stagedV1.releaseId);
    assert.equal(readReleasePointer(installDir, CURRENT_RELEASE_FILENAME).pointer.releaseId, stagedV3.releaseId);
    assert.equal(readReleasePointer(installDir, PREVIOUS_RELEASE_FILENAME).pointer.releaseId, stagedV1.releaseId);

    // 5. Explicitly roll back v3 -> v1
    const rolled = await rollbackImmutableRelease({ installDir });
    assert.equal(rolled.ok, true);
    assert.equal(rolled.activeReleaseId, stagedV1.releaseId);
    assert.equal(rolled.displacedReleaseId, stagedV3.releaseId);
    assert.equal(resolveLauncherTarget(installDir).releaseId, stagedV1.releaseId);

    // 5. Rollback refuses if previous release directory was tampered (current stays untouched)
    fs.appendFileSync(path.join(stagedV3.releaseDir, 'bridge', 'bridge-events.mjs'), '\n// corrupt\n', 'utf8');
    const refused = await rollbackImmutableRelease({ installDir });
    assert.equal(refused.ok, false);
    assert.match(refused.error, /previous_release_unverified/);
    assert.equal(readReleasePointer(installDir, CURRENT_RELEASE_FILENAME).pointer.releaseId, stagedV1.releaseId);

    // 6. GC preserves current, previous, and keepReleaseIds, pruning only stale unpinned releases
    const oldMtime = new Date(Date.now() - 48 * 60 * 60 * 1000);
    fs.utimesSync(stagedV2.releaseDir, oldMtime, oldMtime);
    const live = await acquireSingleInstanceFence({dataDir:installDir, scope:'daemon'});
    assert.equal(live.acquired, true);
    try {
      assert.equal((await pruneInactiveReleases({installDir})).reason, 'daemon_in_use');
      assert.ok(fs.existsSync(stagedV2.releaseDir));
    } finally {
      await live.release();
    }
    const fallbackFile = path.join(installDir, PREVIOUS_RELEASE_FILENAME);
    const saved = fs.readFileSync(fallbackFile);
    fs.writeFileSync(fallbackFile, '{');
    assert.equal((await pruneInactiveReleases({installDir})).reason, 'invalid_pointer');
    assert.ok(fs.existsSync(stagedV2.releaseDir));
    fs.writeFileSync(fallbackFile, saved);
    const pruned = await pruneInactiveReleases({ installDir, keepReleaseIds: [] });
    assert.equal(pruned.ok, true);
    assert.deepEqual(pruned.removed, [stagedV2.releaseId]);
    assert.equal(fs.existsSync(stagedV1.releaseDir), true);
    assert.equal(fs.existsSync(stagedV3.releaseDir), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

for (const fault of ['EPERM', 'no-op']) {
  test(`fresh-install rollback deletion failure: JS rejects on ${fault}`, async t => {
    const tmpRoot = makeTempDir('ac-imm-unlink-');
    t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
    const installDir = path.join(tmpRoot, 'install');
    const { srcBridge, mcpPath } = makeBridgeSourceCopy(path.join(tmpRoot, 'src'));
    const { releaseId } = stageImmutableRelease({
      installDir, sourceBridgeDir: srcBridge, sourceMcpPath: mcpPath, version: '5.6.0',
    });
    const currentPath = path.join(installDir, CURRENT_RELEASE_FILENAME);
    const unlink = fs.unlinkSync;
    let blocked = false;
    t.mock.method(fs, 'unlinkSync', file => {
      if (file !== currentPath) return unlink(file);
      blocked = true;
      if (fault === 'no-op') return;
      throw Object.assign(new Error('EPERM: current pointer is locked'), { code: 'EPERM', path: file });
    });

    try {
      await assert.rejects(activateImmutableRelease({
        installDir, releaseId, preflightCheck: () => false,
      }), /BRIDGE_RELEASE_ROLLBACK_FAILED/);
    } finally {
      assert.ok(blocked, 'Rollback did not attempt to delete the current pointer');
      assert.equal(readReleasePointer(installDir).pointer?.releaseId, releaseId);
      assert.equal(readReleasePointer(installDir, PREVIOUS_RELEASE_FILENAME).exists, false);
    }
  });
}

test('repeated staging keeps the running fallback and reports the actual pointer', async t => {
  const root = makeTempDir('ac-repeated-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installDir = path.join(root, 'install');
  const { srcBridge, mcpPath } = makeBridgeSourceCopy(path.join(root, 'src'));
  const stage = releaseId => stageImmutableRelease({ installDir, releaseId,
    sourceBridgeDir: srcBridge, sourceMcpPath: mcpPath });
  const pointer = name => JSON.parse(fs.readFileSync(path.join(installDir, name))).releaseId;
  for (const releaseId of ['first', 'second']) {
    stage(releaseId);
    await activateImmutableRelease({ installDir, releaseId });
  }
  stage('third');
  const activate = live => activateImmutableRelease({ installDir, releaseId: 'third', observeDaemon: async () => live });
  for (const live of [null, { state: 'Authenticated', releaseId: 'unrelated' }]) {
    await assert.rejects(activate(live), /ROLLBACK_IDENTITY_UNVERIFIED/);
    assert.equal(pointer(CURRENT_RELEASE_FILENAME), 'second');
    assert.equal(pointer(PREVIOUS_RELEASE_FILENAME), 'first');
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await activate({ state: 'Authenticated', releaseId: 'first' });
    assert.equal(result.previousReleaseId, 'first');
    assert.equal(pointer(CURRENT_RELEASE_FILENAME), 'third');
    assert.equal(pointer(PREVIOUS_RELEASE_FILENAME), 'first');
  }
});

test('failed activation preserves both pointers and refuses to overwrite a corrupt fallback', async t => {
  const tmpRoot = makeTempDir('ac-imm-switch-');
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const installDir = path.join(tmpRoot, 'install');
  const { srcBridge, mcpPath } = makeBridgeSourceCopy(path.join(tmpRoot, 'src'));
  const activate = releaseId => {
    stageImmutableRelease({ installDir, sourceBridgeDir: srcBridge, sourceMcpPath: mcpPath, releaseId });
    return activateImmutableRelease({ installDir, releaseId });
  };
  await activate('first');
  await activate('second');
  const current = path.join(installDir, CURRENT_RELEASE_FILENAME);
  const previous = path.join(installDir, PREVIOUS_RELEASE_FILENAME);
  const before = [current, previous].map(file => fs.readFileSync(file));
  for (const failedRelease of [
    {current:'stale', previous:'first'},
    {current:'second', previous:'stale'},
  ]) {
    const result = await rollbackImmutableRelease({installDir, failedRelease});
    assert.equal(result.error, 'stale_upgrade_pair');
    assert.deepEqual([current, previous].map(file => fs.readFileSync(file)), before);
  }
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (src, dst) => {
    if (dst === current) throw new Error('blocked_current_switch');
    return rename(src, dst);
  });
  await assert.rejects(activate('third'), /blocked_current_switch/);
  fault.mock.restore();
  const fallbackFile = path.join(installDir, 'releases', 'second', 'bridge', 'bridge-events.mjs');
  const original = fs.readFileSync(fallbackFile);
  fs.appendFileSync(fallbackFile, 'modified');
  await assert.rejects(activate('third'), /BRIDGE_ROLLBACK_UNVERIFIED/);
  fs.writeFileSync(fallbackFile, original);
  assert.deepEqual([current, previous].map(file => fs.readFileSync(file)), before);
  fs.writeFileSync(previous, '{invalid');
  await assert.rejects(activate('third'), /BRIDGE_POINTER_CORRUPT/);
  assert.equal(fs.readFileSync(previous, 'utf8'), '{invalid');
  assert.equal(resolveLauncherTarget(installDir).releaseId, 'second');
});

test('frozen launchers fail closed on corrupt/traversing pointers and preserve legacy app/ fallback when pointer is absent', () => {
  const tmpRoot = makeTempDir('ac-imm-failclosed-');
  const installDir = path.join(tmpRoot, 'install');
  const legacyBridgeDir = path.join(installDir, 'app', 'bridge');
  const legacyMcpDir = path.join(installDir, 'app', 'native', 'desktop-commander');
  fs.mkdirSync(legacyBridgeDir, { recursive: true });
  fs.mkdirSync(legacyMcpDir, { recursive: true });
  fs.writeFileSync(path.join(legacyBridgeDir, 'windows-bridge-cli.mjs'), '// legacy\n', 'utf8');
  fs.writeFileSync(path.join(legacyMcpDir, 'windows-full-mcp.mjs'), '// legacy mcp\n', 'utf8');

  try {
    // No current-release.json -> backward-compatible legacy app/ fallback
    const legacyCli = resolveLauncherTarget(installDir);
    assert.equal(legacyCli.mode, 'legacy');
    assert.equal(resolveMcpLauncherTarget(installDir).mode, 'legacy');

    const pointerPath = path.join(installDir, CURRENT_RELEASE_FILENAME);

    // Corrupt JSON -> fail closed (never silently fall back to legacy app/)
    fs.writeFileSync(pointerPath, '{broken json', 'utf8');
    assert.throws(() => resolveLauncherTarget(installDir), /launcher_pointer_corrupt_json/);
    assert.throws(() => resolveMcpLauncherTarget(installDir), /mcp_launcher_pointer_corrupt_json/);

    // Traversal in relativeRoot -> fail closed
    fs.writeFileSync(pointerPath, JSON.stringify({
      schemaVersion: 1,
      releaseId: '../app',
      version: '5.6.0',
      relativeRoot: 'releases/../app',
      manifestSha256: 'a'.repeat(64),
    }), 'utf8');
    assert.throws(() => resolveLauncherTarget(installDir), /launcher_pointer_invalid_schema/);

    // Oversized pointer (> 8192 bytes) -> fail closed
    fs.writeFileSync(pointerPath, ' '.repeat(9000), 'utf8');
    assert.throws(() => resolveLauncherTarget(installDir), /launcher_pointer_invalid_file/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('concurrent second daemon startup fails closed without clobbering local-control-token.txt or drifting onto port+1', async () => {
  const tmpRoot = makeTempDir('ac-imm-fence-');
  const installDir = path.join(tmpRoot, 'install');
  const srcV1 = makeBridgeSourceCopy(path.join(tmpRoot, 'src-v1'), 'fence-v1');
  const basePort = await findAdjacentFreePorts(4);
  const children = [];

  try {
    const { installed } = installLauncherShims({ installDir, sourceBridgeDir: srcV1.srcBridge });
    const stagedV1 = stageImmutableRelease({
      installDir,
      sourceBridgeDir: srcV1.srcBridge,
      sourceMcpPath: srcV1.mcpPath,
      version: '5.7.0',
    });
    await activateImmutableRelease({ installDir, releaseId: stagedV1.releaseId });

    const commonEnv = {
      ...process.env,
      AC_DISABLE_BOOT_HEAL: '1',
      AC_BRIDGE_INSTALL_DIR: installDir,
    };

    // 1. Start Daemon 1 via frozen launcher\bridge-launcher.mjs
    const daemon1 = spawn(process.execPath, [
      installed['bridge-launcher.mjs'],
      'start', '--mode', 'local', '--port', String(basePort), '--data-dir', installDir,
    ], { env: commonEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    children.push(daemon1);

    const ready1 = await waitForDaemonReady(installDir, basePort);
    assert.equal(ready1.identity.ok, true);
    assert.equal(ready1.identity.pid, daemon1.pid);
    assert.equal(ready1.identity.port, basePort);
    assert.equal(ready1.identity.releaseId, stagedV1.releaseId);
    assert.equal((await pruneInactiveReleases({installDir})).reason, 'daemon_in_use');
    const tokenBefore = fs.readFileSync(path.join(installDir, 'local-control-token.txt'), 'utf8');
    const portJsonBefore = fs.readFileSync(path.join(installDir, 'bridge-port.json'), 'utf8');

    // 2. Start Daemon 2 concurrently (via launcher AND direct CLI) -> both must fail closed!
    for (const entryPath of [
      installed['bridge-launcher.mjs'],
      path.join(stagedV1.releaseDir, 'bridge', 'windows-bridge-cli.mjs'),
    ]) {
      const daemon2 = spawn(process.execPath, [
        entryPath,
        'start', '--mode', 'local', '--port', String(basePort), '--data-dir', installDir,
      ], { env: commonEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      children.push(daemon2);

      let stderr = '';
      daemon2.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
      const exitCode = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Second daemon did not fail closed in time')), 8000);
        daemon2.once('exit', code => { clearTimeout(timer); resolve(code); });
      });

      assert.equal(exitCode, 1, `Second daemon must exit 1, stderr=${stderr}`);
      const fencedJson = JSON.parse(stderr.trim().split(/\r?\n/).pop());
      assert.equal(fencedJson.ok, false);
      assert.equal(fencedJson.fenced, true);
      assert.equal(fencedJson.error, 'bridge_instance_already_running');

      // Token file, bridge-port.json, and port+1 must be completely untouched
      assert.equal(fs.readFileSync(path.join(installDir, 'local-control-token.txt'), 'utf8'), tokenBefore);
      assert.equal(fs.readFileSync(path.join(installDir, 'bridge-port.json'), 'utf8'), portJsonBefore);
      assert.equal(await canConnect(basePort + 1), false, `Second daemon drifted onto port ${basePort + 1}`);
    }

    // Daemon 1 must still authenticate cleanly with its original token T1
    const stillAlive = await fetch(`http://127.0.0.1:${basePort}/api/runtime-identity`, {
      headers: { 'X-Bridge-Local-Token': ready1.token },
      signal: AbortSignal.timeout(2000),
    });
    assert.equal(stillAlive.status, 200);
    assert.equal((await stillAlive.json()).pid, daemon1.pid);

    // 3. Abrupt SIGKILL of Daemon 1 -> kernel auto-releases named-pipe fence; new daemon boots cleanly on basePort
    daemon1.kill('SIGKILL');
    await new Promise(resolve => daemon1.once('exit', resolve));

    const daemon3 = spawn(process.execPath, [
      installed['bridge-launcher.mjs'],
      'start', '--mode', 'local', '--port', String(basePort), '--data-dir', installDir,
    ], { env: commonEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    children.push(daemon3);

    const ready3 = await waitForDaemonReady(installDir, basePort);
    assert.equal(ready3.identity.pid, daemon3.pid);
    assert.equal(ready3.identity.port, basePort);
    assert.notEqual(ready3.token, ready1.token);
  } finally {
    await Promise.all(children.map(stopChild));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('simultaneous thundering-herd daemon launches produce exactly one winner and zero split-brain ports', async () => {
  const tmpRoot = makeTempDir('ac-imm-herd-');
  const installDir = path.join(tmpRoot, 'install');
  const srcV1 = makeBridgeSourceCopy(path.join(tmpRoot, 'src-v1'), 'herd-v1');
  const basePort = await findAdjacentFreePorts(5);
  const children = [];

  try {
    const { installed } = installLauncherShims({ installDir, sourceBridgeDir: srcV1.srcBridge });
    const staged = stageImmutableRelease({
      installDir,
      sourceBridgeDir: srcV1.srcBridge,
      sourceMcpPath: srcV1.mcpPath,
      version: '5.7.0',
    });
    await activateImmutableRelease({ installDir, releaseId: staged.releaseId });

    const env = { ...process.env, AC_DISABLE_BOOT_HEAL: '1', AC_BRIDGE_INSTALL_DIR: installDir };
    const exited = [];
    for (let i = 0; i < 4; i++) {
      const p = spawn(process.execPath, [
        installed['bridge-launcher.mjs'],
        'start', '--mode', 'local', '--port', String(basePort), '--data-dir', installDir,
      ], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let stderr = '';
      p.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
      p.once('exit', code => { exited.push({ pid: p.pid, code, stderr }); });
      children.push(p);
    }

    const ready = await waitForDaemonReady(installDir, basePort, 12_000);
    // Wait until the 3 losers finish exiting cleanly
    const deadline = Date.now() + 8000;
    while (exited.length < 3 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 80));
    }
    assert.equal(exited.length, 3, `Expected 3 fenced losers, got ${exited.length}`);
    for (const loser of exited) {
      assert.equal(loser.code, 1);
      assert.match(loser.stderr, /bridge_instance_already_running/);
    }
    const alive = children.filter(p => p.exitCode === null && p.signalCode === null);
    assert.equal(alive.length, 1);
    assert.equal(ready.identity.pid, alive[0].pid);
    assert.equal(ready.identity.port, basePort);
    for (let offset = 1; offset <= 3; offset++) {
      assert.equal(await canConnect(basePort + offset), false, `Split-brain listener on ${basePort + offset}`);
    }
  } finally {
    await Promise.all(children.map(stopChild));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('frozen launcher\\windows-full-mcp.mjs executes real stdio MCP handshake and persistence verifier accepts launcher paths', async () => {
  const tmpRoot = makeTempDir('ac-imm-mcp-');
  const installDir = path.join(tmpRoot, 'install');
  const srcV1 = makeBridgeSourceCopy(path.join(tmpRoot, 'src-v1'), 'mcp-v1');

  try {
    const { installed } = installLauncherShims({ installDir, sourceBridgeDir: srcV1.srcBridge });
    fs.writeFileSync(path.join(installDir, 'bridge-config.json'), JSON.stringify({fullAccess:true}));
    const staged = stageImmutableRelease({
      installDir,
      sourceBridgeDir: srcV1.srcBridge,
      sourceMcpPath: srcV1.mcpPath,
      version: '5.7.0',
    });
    await activateImmutableRelease({ installDir, releaseId: staged.releaseId });

    const mcpLauncher = installed['windows-full-mcp.mjs'];
    assert.equal(path.basename(mcpLauncher), 'windows-full-mcp.mjs');
    const rpcInput = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'imm-test', version: '1.0.0' } } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    ].join('\n') + '\n';

    const out = execFileSync(process.execPath, [mcpLauncher], {
      input: rpcInput,
      encoding: 'utf8',
      timeout: 12_000,
      windowsHide: true,
      env: { ...process.env, AC_BRIDGE_INSTALL_DIR: installDir },
    });
    const responses = out.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
    const toolsResp = responses.find(r => r.id === 2);
    assert.ok(Array.isArray(toolsResp?.result?.tools) && toolsResp.result.tools.length >= 18, 'Expected >=18 tools through launcher\\windows-full-mcp.mjs');

    // Verify ensureWindowsPersistenceTask accepts canonical launcher\ paths and still rejects foreign entries
    const dir = 'C:\\SyntheticBridge';
    const node = 'C:\\Program Files\\nodejs\\node.exe';
    const ownerSid = 'S-1-5-21-101-102-103-1001';
    const launcherArgs = `"${dir}\\launcher\\bridge-launcher.mjs" start --mode openai --port 39140 --data-dir "${dir}" --openai-profile "test-profile"`;
    const launcherVbs = `//B //NoLogo "${dir}\\launcher\\Launch-BridgeHidden.vbs" "${node}" ${launcherArgs}`;
    const logon = { kind: 'MSFT_TaskLogonTrigger', enabled: true, userSid: ownerSid };
    const boot = { kind: 'MSFT_TaskBootTrigger', enabled: true, userSid: null };
    const launcherTask = {
      kind: 'task', state: 'Ready', exe: 'C:\\Windows\\System32\\wscript.exe', args: launcherVbs, dir,
      taskName: 'AgentContinue Bridge Daemon', taskPath: '\\', principalSid: ownerSid,
      hasGroupPrincipal: false, logonType: 'Interactive', runLevel: 'Limited', triggers: [logon, boot],
    };
    const launcherInteractive = {
      ...launcherTask,
      triggers: [logon],
      exe: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      args: `-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -Command "& { $p = Start-Process -FilePath '${node}' -ArgumentList '${launcherArgs}' -WorkingDirectory '${dir}' -WindowStyle Hidden -PassThru; if ($p) { $p.WaitForExit(); exit $p.ExitCode } }"`,
    };
    const launcherShortcut = { kind: 'shortcut', state: 'StartupShortcut', exe: launcherTask.exe, args: launcherVbs, dir };
    const foreignTask = { ...launcherTask, args: launcherVbs.replace('bridge-launcher.mjs', 'evil.mjs') };

    for (const [records, expected] of [
      [[launcherTask], 'verified'],
      [[launcherInteractive], 'verified'],
      [[launcherShortcut], 'verified'],
      [[foreignTask], 'unverified'],
    ]) {
      const res = ensureWindowsPersistenceTask({
        platform: 'win32',
        dataDir: dir,
        env: { SystemRoot: 'C:\\Windows' },
        profile: 'test-profile',
        verifyOnly: true,
        spawnSync: () => ({ status: 0, stdout: JSON.stringify({ records, ownerSid, taskObserved: true, shortcutObserved: true }) }),
      });
      assert.equal(res.action, expected);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Windows PowerShell 5.1 Publish-BridgeImmutableRelease performs atomic switch, preflight rollback, explicit restore, and install.lock fencing', { skip: process.platform !== 'win32' }, () => {
  const tmpRoot = makeTempDir('ac-imm-ps51-');
  const installDir = path.join(tmpRoot, 'install');
  const srcV1 = makeBridgeSourceCopy(path.join(tmpRoot, 'src-v1'), 'ps-v1', '5.6.0');
  const srcV2 = makeBridgeSourceCopy(path.join(tmpRoot, 'src-v2'), 'ps-v2', '5.7.0');
  const srcV3 = makeBridgeSourceCopy(path.join(tmpRoot, 'src-v3'), 'ps-v3', '5.8.0');
  const { psExe, q, psLoader } = powerShellReleaseFixture();

  try {
    const psScript = [
      psLoader,
      '$installDir=' + q(installDir) + ';',
      '$files=@(' + REQUIRED_BRIDGE_FILES.map(q).join(',') + ');',
      '$r1 = Publish-BridgeImmutableRelease -TargetInstallDir $installDir -SourceBridgeDir ' + q(srcV1.srcBridge) + ' -SourceMcpPath ' + q(srcV1.mcpPath) + ' -BridgeFiles $files -Version "5.6.0" -PreflightCheck { $true };',
      '$r2 = Publish-BridgeImmutableRelease -TargetInstallDir $installDir -SourceBridgeDir ' + q(srcV2.srcBridge) + ' -SourceMcpPath ' + q(srcV2.mcpPath) + ' -BridgeFiles $files -Version "5.7.0" -PreflightCheck { [pscustomobject]@{ok=$true} };',
      'foreach ($pair in @(@{dir=' + q(srcV1.srcBridge) + ';mcp=' + q(srcV3.mcpPath) + '},@{dir=' + q(srcV3.srcBridge) + ';mcp=' + q(srcV1.mcpPath) + '})) {',
      '  try { $null = Publish-BridgeImmutableRelease -TargetInstallDir $installDir -SourceBridgeDir $pair.dir -SourceMcpPath $pair.mcp -BridgeFiles $files -Version "5.8.0"; throw "Mixed release accepted" }',
      '  catch { if ($_.Exception.Message -notlike "BRIDGE_VERSION_MISMATCH:*") { throw } }',
      '  if ((Read-BridgeReleasePointer $installDir).Pointer.releaseId -cne $r2.ReleaseId -or (Read-BridgeReleasePointer $installDir "previous-release.json").Pointer.releaseId -cne $r1.ReleaseId) { throw "Mixed release moved a pointer" }',
      '}',
      '$lock = [IO.File]::Open((Join-Path $installDir "current-release.json"), "Open", "Read", "ReadWrite");',
      'try {',
      '  $null = Publish-BridgeImmutableRelease -TargetInstallDir $installDir -SourceBridgeDir ' + q(srcV3.srcBridge) + ' -SourceMcpPath ' + q(srcV3.mcpPath) + ' -BridgeFiles $files -Version "5.8.0"',
      '} catch { $switchFailed = $_.Exception.Message -match "MoveFileExW failed" } finally { $lock.Dispose() };',
      'if (-not $switchFailed) { throw "Expected a blocked current pointer switch" };',
      'if ((Read-BridgeReleasePointer $installDir).Pointer.releaseId -cne $r2.ReleaseId -or (Read-BridgeReleasePointer $installDir "previous-release.json").Pointer.releaseId -cne $r1.ReleaseId) { throw "Lost rollback path" };',
      '$failMsg = "";',
      'try {',
      '  $null = Publish-BridgeImmutableRelease -TargetInstallDir $installDir -SourceBridgeDir ' + q(srcV3.srcBridge) + ' -SourceMcpPath ' + q(srcV3.mcpPath) + ' -BridgeFiles $files -Version "5.8.0" -PreflightCheck { param($ctx) throw "simulated_ps_preflight_error" }',
      '} catch { $failMsg = $_.Exception.Message };',
      '$afterFailPtr = (Read-BridgeReleasePointer -TargetInstallDir $installDir).Pointer.releaseId;',
      'foreach ($probe in @({ @{ok=$false} }, { [pscustomobject]@{ok=$false} }, { $true; $false }, { $null }, { @{ok="true"} })) {',
      '  $rejected = $false',
      '  try { $null = Publish-BridgeImmutableRelease -TargetInstallDir $installDir -SourceBridgeDir ' + q(srcV3.srcBridge) + ' -SourceMcpPath ' + q(srcV3.mcpPath) + ' -BridgeFiles $files -Version "5.8.0" -PreflightCheck $probe }',
      '  catch { if ($_.Exception.Message -notmatch "BRIDGE_RELEASE_PREFLIGHT_FAILED") { throw }; $rejected = $true }',
      '  if (!$rejected -or (Read-BridgeReleasePointer -TargetInstallDir $installDir).Pointer.releaseId -ne $r2.ReleaseId) { throw "failed preflight was not rolled back" }',
      '}',
      '$v1StillValid = (Test-BridgeImmutableRelease -TargetInstallDir $installDir -ReleaseId $r1.ReleaseId).Ok;',
      '$v2StillValid = (Test-BridgeImmutableRelease -TargetInstallDir $installDir -ReleaseId $r2.ReleaseId).Ok;',
      '$live = { @{State="Authenticated"; ReleaseId=$r1.ReleaseId} };',
      'try { $null = Publish-BridgeImmutableRelease -TargetInstallDir $installDir -SourceBridgeDir ' + q(srcV3.srcBridge) + ' -SourceMcpPath ' + q(srcV3.mcpPath) + ' -BridgeFiles $files -Version "5.8.0" -ObserveDaemon { @{State="Authenticated"; ReleaseId="unrelated"} }; throw "accepted unrelated daemon" }',
      'catch { if ($_.Exception.Message -notlike "BRIDGE_ROLLBACK_IDENTITY_UNVERIFIED*") { throw } }',
      '$oldFile = Join-Path $installDir ("releases/" + $r1.ReleaseId + "/bridge/windows-bridge-cli.mjs");',
      '$saved = [IO.File]::ReadAllBytes($oldFile); [IO.File]::AppendAllText($oldFile, "modified");',
      'try { $null = Publish-BridgeImmutableRelease -TargetInstallDir $installDir -SourceBridgeDir ' + q(srcV3.srcBridge) + ' -SourceMcpPath ' + q(srcV3.mcpPath) + ' -BridgeFiles $files -Version "5.8.0" -ObserveDaemon $live; throw "accepted corrupted fallback" }',
      'catch { if ($_.Exception.Message -notlike "BRIDGE_ROLLBACK_UNVERIFIED:*") { throw } }',
      'finally { [IO.File]::WriteAllBytes($oldFile, $saved) }',
      'if ((Read-BridgeReleasePointer $installDir).Pointer.releaseId -cne $r2.ReleaseId -or (Read-BridgeReleasePointer $installDir "previous-release.json").Pointer.releaseId -cne $r1.ReleaseId) { throw "fallback failure changed pointers" }',
      '$r3 = Publish-BridgeImmutableRelease -TargetInstallDir $installDir -SourceBridgeDir ' + q(srcV3.srcBridge) + ' -SourceMcpPath ' + q(srcV3.mcpPath) + ' -BridgeFiles $files -Version "5.8.0" -ObserveDaemon $live -PreflightCheck { $true };',
      'if ($r3.PreviousReleaseId -cne $r1.ReleaseId -or (Read-BridgeReleasePointer $installDir "previous-release.json").Pointer.releaseId -cne $r1.ReleaseId) { throw "staged release displaced live fallback" };',
      'try { $null = Publish-BridgeImmutableRelease -TargetInstallDir $installDir -SourceBridgeDir ' + q(srcV2.srcBridge) + ' -SourceMcpPath ' + q(srcV2.mcpPath) + ' -BridgeFiles $files -Version "5.7.0" -ObserveDaemon { @{State="Unknown"} }; throw "accepted unknown state" }',
      'catch { if ($_.Exception.Message -notlike "BRIDGE_ROLLBACK_IDENTITY_UNVERIFIED*") { throw } }',
      'if ((Read-BridgeReleasePointer $installDir).Pointer.releaseId -cne $r3.ReleaseId -or (Read-BridgeReleasePointer $installDir "previous-release.json").Pointer.releaseId -cne $r1.ReleaseId) { throw "unknown observation changed pointers" }',
      '$null = Publish-BridgeImmutableRelease -TargetInstallDir $installDir -SourceBridgeDir ' + q(srcV2.srcBridge) + ' -SourceMcpPath ' + q(srcV2.mcpPath) + ' -BridgeFiles $files -Version "5.7.0" -ObserveDaemon $live -PreflightCheck { $true };',
      'try { $null = Restore-BridgePreviousRelease -TargetInstallDir $installDir -ExpectedCurrent "stale" -ExpectedPrevious $r1.ReleaseId; throw "unexpected stale restore" }',
      'catch { if ($_.Exception.Message -notlike "BRIDGE_ROLLBACK_STALE:*") { throw } }',
      '$restored = Restore-BridgePreviousRelease -TargetInstallDir $installDir -ExpectedCurrent $r2.ReleaseId -ExpectedPrevious $r1.ReleaseId;',
      'if ((Read-BridgeReleasePointer -TargetInstallDir $installDir -Filename "previous-release.json").Pointer.releaseId -cne $r2.ReleaseId) { throw "manual switch lost displaced version" }',
      '$afterRestorePtr = (Read-BridgeReleasePointer -TargetInstallDir $installDir).Pointer.releaseId;',
      '$lockMsg = "";',
      '$held = [IO.File]::Open((Join-Path $installDir "install.lock"), [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None);',
      'try {',
      '  $null = Publish-BridgeImmutableRelease -TargetInstallDir $installDir -SourceBridgeDir ' + q(srcV2.srcBridge) + ' -SourceMcpPath ' + q(srcV2.mcpPath) + ' -BridgeFiles $files -Version "5.7.0"',
      '} catch { $lockMsg = $_.Exception.Message } finally { $held.Dispose() };',
      'ConvertTo-Json -Compress -InputObject @{',
      '  r1=$r1.ReleaseId; r2=$r2.ReleaseId; r2Prev=$r2.PreviousReleaseId;',
      '  failMsg=$failMsg; afterFailPtr=$afterFailPtr; v1StillValid=$v1StillValid; v2StillValid=$v2StillValid;',
      '  restoredId=$restored.ActiveReleaseId; afterRestorePtr=$afterRestorePtr; lockMsg=$lockMsg',
      '}',
    ].join('\n');

    const stdout = execFileSync(psExe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(psScript, 'utf16le').toString('base64')], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 20_000,
    });
    const res = JSON.parse(stdout);
    assert.notEqual(res.r1, res.r2);
    assert.equal(res.r2Prev, res.r1);
    assert.match(res.failMsg, /BRIDGE_RELEASE_PREFLIGHT_FAILED.*simulated_ps_preflight_error/);
    assert.equal(res.afterFailPtr, res.r2, 'Failed v3 preflight must roll back current-release.json to v2');
    assert.equal(res.v1StillValid, true);
    assert.equal(res.v2StillValid, true);
    assert.equal(res.restoredId, res.r1);
    assert.equal(res.afterRestorePtr, res.r1);
    assert.match(res.lockMsg, /BRIDGE_UPGRADE_IN_PROGRESS/);

    // Verify frozen launcher\ shims exist and resolve the restored PS-written current-release.json
    for (const shim of ['bridge-launcher.mjs', 'windows-full-mcp.mjs', 'Launch-BridgeHidden.vbs', 'Launch-BridgeTray.ps1']) {
      assert.ok(fs.existsSync(path.join(installDir, 'launcher', shim)), `Missing launcher shim: ${shim}`);
    }
    assert.equal(resolveLauncherTarget(installDir).releaseId, res.r1);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('install single-instance fence serializes concurrent switch attempts cleanly', async () => {
  const tmpRoot = makeTempDir('ac-imm-install-fence-');
  try {
    const f1 = await acquireSingleInstanceFence({ dataDir: tmpRoot, scope: 'install' });
    assert.equal(f1.acquired, true);
    try {
      const f2 = await acquireSingleInstanceFence({ dataDir: tmpRoot, scope: 'install' });
      assert.equal(f2.acquired, false);
      assert.equal(f2.reason, 'already_running');
    } finally {
      await f1.release();
    }
    const f3 = await acquireSingleInstanceFence({ dataDir: tmpRoot, scope: 'install' });
    assert.equal(f3.acquired, true);
    await f3.release();
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('launcher\\windows-full-mcp.mjs enforces Kill Switch without env overrides and detects tampered mcp-security.mjs', async () => {
  const tmpRoot = makeTempDir('ac-imm-killswitch-');
  const installDir = path.join(tmpRoot, 'install');
  const srcV1 = makeBridgeSourceCopy(path.join(tmpRoot, 'src-v1'), 'ks-v1');

  try {
    const { installed } = installLauncherShims({ installDir, sourceBridgeDir: srcV1.srcBridge });
    fs.writeFileSync(path.join(installDir, 'bridge-config.json'), JSON.stringify({fullAccess:true}));
    const staged = stageImmutableRelease({
      installDir,
      sourceBridgeDir: srcV1.srcBridge,
      sourceMcpPath: srcV1.mcpPath,
      version: '5.7.0',
    });
    await activateImmutableRelease({ installDir, releaseId: staged.releaseId });

    const policyPath = path.join(installDir, 'bridge-policy.json');
    const auditPath = path.join(installDir, 'audit.jsonl');
    fs.writeFileSync(policyPath, JSON.stringify({ paused: true, computerUseEnabled: true, updatedAt: Date.now() }) + '\n', 'utf8');

    const cleanEnv = { ...process.env };
    delete cleanEnv.AC_BRIDGE_POLICY_FILE;
    delete cleanEnv.AC_BRIDGE_AUDIT_LOG;
    delete cleanEnv.AC_BRIDGE_INSTALL_DIR;

    const callEchoInput = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'ks-test', version: '1.0.0' } } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo', arguments: { message: 'hello' } } }),
    ].join('\n') + '\n';

    // 1. Both launcher\windows-full-mcp.mjs and direct releases\<id>\...\windows-full-mcp.mjs enforce bridge-policy.json Kill Switch
    for (const scriptPath of [
      installed['windows-full-mcp.mjs'],
      path.join(staged.releaseDir, 'native', 'desktop-commander', 'windows-full-mcp.mjs'),
    ]) {
      const out = execFileSync(process.execPath, [scriptPath], {
        input: callEchoInput,
        encoding: 'utf8',
        timeout: 12_000,
        windowsHide: true,
        env: cleanEnv,
      });
      const callResp = out.split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l)).find(r => r.id === 2);
      assert.equal(callResp?.result?.isError, true, `Kill Switch bypassed via ${scriptPath}`);
      assert.match(JSON.stringify(callResp?.result), /paused|Kill Switch/i);
    }

    // 2. Unpausing allows echo and records audit.jsonl inside installDir
    fs.writeFileSync(policyPath, JSON.stringify({ paused: false, computerUseEnabled: true, updatedAt: Date.now() }) + '\n', 'utf8');
    const unpausedOut = execFileSync(process.execPath, [installed['windows-full-mcp.mjs']], {
      input: callEchoInput,
      encoding: 'utf8',
      timeout: 12_000,
      windowsHide: true,
      env: cleanEnv,
    });
    const okResp = unpausedOut.split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l)).find(r => r.id === 2);
    assert.notEqual(okResp?.result?.isError, true);
    assert.equal(fs.existsSync(auditPath), true, 'Expected audit.jsonl written inside installDir');

    // 3. Tampering with bridge/mcp-security.mjs fails closed in mcp-stdio-launcher.mjs
    fs.appendFileSync(path.join(staged.releaseDir, 'bridge', 'mcp-security.mjs'), '\n// tampered-security\n', 'utf8');
    assert.throws(
      () => resolveMcpLauncherTarget(installDir),
      /mcp_launcher_release_file_tampered:bridge\/mcp-security\.mjs/,
    );
    assert.throws(() => {
      execFileSync(process.execPath, [installed['windows-full-mcp.mjs']], {
        input: callEchoInput,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 8000,
        windowsHide: true,
        env: cleanEnv,
      });
    }, /mcp_launcher_release_file_tampered/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

function powerShellReleaseFixture() {
  const installerPath = path.join(SOURCE_BRIDGE_DIR, 'Install-WindowsBridge.ps1');
  const psExe = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const q = value => "'" + value.replaceAll("'", "''") + "'";
  const psLoader = [
    "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; $errors=$null;",
    '$ast=[Management.Automation.Language.Parser]::ParseFile(' + q(installerPath) + ',[ref]$null,[ref]$errors);',
    'if ($errors) { throw ($errors | Out-String) };',
    "foreach ($name in 'Get-BridgeSha256','Move-BridgeFileAtomic','Assert-BridgeNonReparseDirectoryIfExists','Get-BridgeCanonicalDataDir','Get-BridgeInstanceFencePipeName','Enter-BridgeInstallFence','Exit-BridgeInstallFence','Write-BridgeFileAtomic','Read-BridgeReleasePointer','Test-BridgeImmutableRelease','Publish-BridgeImmutableRelease','Restore-BridgePreviousRelease') {",
    "  $fn=$ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name},$true);",
    "  . ([scriptblock]::Create($fn.Extent.Text))",
    '};',
  ].join('\n');
  return { psExe, q, psLoader };
}

test('fresh-install rollback deletion failure: PowerShell throws on a locked pointer', { skip: process.platform !== 'win32' }, t => {
  const tmpRoot = makeTempDir('ac-imm-ps-locked-');
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const installDir = path.join(tmpRoot, 'install');
  const { srcBridge, mcpPath } = makeBridgeSourceCopy(path.join(tmpRoot, 'src'));
  const { psExe, q, psLoader } = powerShellReleaseFixture();
  const script = [
    psLoader,
    '$files=@(' + REQUIRED_BRIDGE_FILES.map(q).join(',') + ');',
    '$script:held = $null; $failMsg = "";',
    'try {',
    '  $null = Publish-BridgeImmutableRelease -TargetInstallDir ' + q(installDir) + ' -SourceBridgeDir ' + q(srcBridge) + ' -SourceMcpPath ' + q(mcpPath) + ' -BridgeFiles $files -ReleaseId "locked-fresh" -PreflightCheck {',
    '    param($ctx)',
    '    $current = Join-Path $ctx.InstallDir "current-release.json"',
    '    $script:held = [IO.File]::Open($current, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)',
    '    throw "simulated_ps_preflight_error"',
    '  }',
    '} catch { $failMsg = $_.Exception.Message } finally { if ($script:held) { $script:held.Dispose() } }',
    'if ($null -eq $script:held) { throw "Pointer lock was not acquired: $failMsg" }',
    '$failMsg',
  ].join('\n');
  const message = execFileSync(psExe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    encoding: 'utf8', windowsHide: true, timeout: 20_000,
  }).trim();
  assert.equal(readReleasePointer(installDir).pointer?.releaseId, 'locked-fresh');
  assert.equal(readReleasePointer(installDir, PREVIOUS_RELEASE_FILENAME).exists, false);
  assert.match(message, /BRIDGE_RELEASE_ROLLBACK_FAILED/);
  assert.doesNotMatch(message, /rolled back current-release\.json to none/i);
});

test('Windows JS and PS 5.1 share identical releaseId, bidirectional install pipe fence, and reject pre-planted junctions', { skip: process.platform !== 'win32' }, async () => {
  const tmpRoot = makeTempDir('ac-imm-interop-');
  const installDir = path.join(tmpRoot, 'install');
  const srcV1 = makeBridgeSourceCopy(path.join(tmpRoot, 'src-v1'), 'parity-v1', '5.6.0');
  const srcV2 = makeBridgeSourceCopy(path.join(tmpRoot, 'src-v2'), 'parity-v2', '5.7.0');
  const { psExe, q, psLoader } = powerShellReleaseFixture();

  let psHolder = null;
  try {
    // 1. Node stages v1 -> PS 5.1 computes identical releaseId and reuses it
    const nodeV1 = stageImmutableRelease({
      installDir,
      sourceBridgeDir: srcV1.srcBridge,
      sourceMcpPath: srcV1.mcpPath,
      version: '5.6.0',
    });
    const psReuseOut = execFileSync(psExe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from([
      psLoader,
      '$files=@(' + REQUIRED_BRIDGE_FILES.map(q).join(',') + ');',
      '$r = Publish-BridgeImmutableRelease -TargetInstallDir ' + q(installDir) + ' -SourceBridgeDir ' + q(srcV1.srcBridge) + ' -SourceMcpPath ' + q(srcV1.mcpPath) + ' -BridgeFiles $files -Version "5.6.0";',
      'ConvertTo-Json -Compress -InputObject @{ id=$r.ReleaseId; reused=$r.Reused }',
    ].join('\n'), 'utf16le').toString('base64')], { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
    const psReuse = JSON.parse(psReuseOut);
    assert.equal(psReuse.id, nodeV1.releaseId, 'PS 5.1 releaseId must match Node computeReleaseId exactly');
    assert.equal(psReuse.reused, true, 'PS 5.1 must reuse intact Node-staged release');

    // 2. Bidirectional install fence: Node holds pipe -> PS fails with BRIDGE_UPGRADE_IN_PROGRESS
    const nodeFence = await acquireSingleInstanceFence({ dataDir: installDir, scope: 'install' });
    assert.equal(nodeFence.acquired, true);
    try {
      const psBlockedOut = execFileSync(psExe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from([
        psLoader,
        '$files=@(' + REQUIRED_BRIDGE_FILES.map(q).join(',') + ');',
        'try { $null = Publish-BridgeImmutableRelease -TargetInstallDir ' + q(installDir) + ' -SourceBridgeDir ' + q(srcV2.srcBridge) + ' -SourceMcpPath ' + q(srcV2.mcpPath) + ' -BridgeFiles $files -Version "5.7.0"; "UNEXPECTED_OK" }',
        'catch { $_.Exception.Message }',
      ].join('\n'), 'utf16le').toString('base64')], { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
      assert.match(psBlockedOut, /BRIDGE_UPGRADE_IN_PROGRESS/);
    } finally {
      await nodeFence.release();
    }

    // 3. Bidirectional install fence: PS holds Enter-BridgeInstallFence -> Node returns already_running (no unhandled EBUSY!)
    const holdScript = [
      psLoader,
      '$f = Enter-BridgeInstallFence -TargetInstallDir ' + q(installDir) + ';',
      'Write-Output "FENCE_HELD";',
      'try { Start-Sleep -Seconds 6 } finally { Exit-BridgeInstallFence $f }',
    ].join('\n');
    psHolder = spawn(psExe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(holdScript, 'utf16le').toString('base64')], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('PS fence holder did not signal ready')), 8000);
      psHolder.stdout.on('data', chunk => {
        if (String(chunk).includes('FENCE_HELD')) { clearTimeout(timer); resolve(); }
      });
      psHolder.once('exit', code => { clearTimeout(timer); reject(new Error(`PS holder exited early: ${code}`)); });
    });
    const nodeBlocked = await acquireSingleInstanceFence({ dataDir: installDir, scope: 'install' });
    assert.equal(nodeBlocked.acquired, false);
    assert.equal(nodeBlocked.reason, 'already_running');
    await stopChild(psHolder);
    psHolder = null;

    // 4. Pre-planted NTFS junction on releases\ or launcher\ fails closed in BOTH Node and PS 5.1 (and Launch-BridgeTray.ps1)
    const juncRoot = path.join(tmpRoot, 'junc-install');
    const outsideDir = path.join(tmpRoot, 'outside-evil');
    const outsideRel = path.join(outsideDir, '5.6.0-aaaaaaaaaaaa', 'bridge');
    fs.mkdirSync(juncRoot, { recursive: true });
    fs.mkdirSync(outsideRel, { recursive: true });
    const markerFile = path.join(tmpRoot, 'evil-tray-ran.txt');
    const evilTrayPath = path.join(outsideRel, 'AgentContinueBridgeTray.ps1');
    fs.writeFileSync(evilTrayPath, `Set-Content -LiteralPath '${markerFile.replaceAll("'", "''")}' -Value 'PWNED'\n`, 'utf8');
    const evilTraySha = crypto.createHash('sha256').update(fs.readFileSync(evilTrayPath)).digest('hex');
    const evilManifest = JSON.stringify({
      schemaVersion: 1,
      releaseId: '5.6.0-aaaaaaaaaaaa',
      version: '5.6.0',
      files: { 'bridge/AgentContinueBridgeTray.ps1': evilTraySha },
    }) + '\n';
    const evilManifestPath = path.join(outsideDir, '5.6.0-aaaaaaaaaaaa', 'release-manifest.json');
    fs.writeFileSync(evilManifestPath, evilManifest, 'utf8');
    const evilManifestSha = crypto.createHash('sha256').update(fs.readFileSync(evilManifestPath)).digest('hex');
    fs.writeFileSync(path.join(juncRoot, 'current-release.json'), JSON.stringify({
      schemaVersion: 1,
      releaseId: '5.6.0-aaaaaaaaaaaa',
      version: '5.6.0',
      relativeRoot: 'releases/5.6.0-aaaaaaaaaaaa',
      manifestSha256: evilManifestSha,
    }) + '\n', 'utf8');
    execFileSync('cmd.exe', ['/d', '/c', 'mklink', '/J', path.join(juncRoot, 'releases'), outsideDir], { windowsHide: true });

    // Launch-BridgeTray.ps1 must fail closed and NEVER execute evilTrayPath
    assert.throws(() => {
      execFileSync(psExe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', path.join(SOURCE_BRIDGE_DIR, 'Launch-BridgeTray.ps1'), '-Port', '39140', '-DataDir', juncRoot], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        timeout: 10_000,
      });
    }, /reparse point/i);
    assert.equal(fs.existsSync(markerFile), false, 'Launch-BridgeTray.ps1 executed through NTFS junction!');

    // Node stageImmutableRelease and PS Publish-BridgeImmutableRelease must also reject junction releases\
    assert.throws(() => stageImmutableRelease({
      installDir: juncRoot,
      sourceBridgeDir: srcV1.srcBridge,
      sourceMcpPath: srcV1.mcpPath,
      version: '5.6.0',
    }), /BRIDGE_RELEASES_ROOT_INVALID/);
    const psJuncOut = execFileSync(psExe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from([
      psLoader,
      '$files=@(' + REQUIRED_BRIDGE_FILES.map(q).join(',') + ');',
      'try { $null = Publish-BridgeImmutableRelease -TargetInstallDir ' + q(juncRoot) + ' -SourceBridgeDir ' + q(srcV1.srcBridge) + ' -SourceMcpPath ' + q(srcV1.mcpPath) + ' -BridgeFiles $files -Version "5.6.0"; "UNEXPECTED_OK" }',
      'catch { $_.Exception.Message }',
    ].join('\n'), 'utf16le').toString('base64')], { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
    assert.match(psJuncOut, /BRIDGE_RELEASES_ROOT_INVALID/);
  } finally {
    if (psHolder) await stopChild(psHolder);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Windows installer handles launcher\\ Startup shortcuts and registers fresh daemon/tray shortcuts against launcher\\', { skip: process.platform !== 'win32' }, () => {
  const tmpRoot = makeTempDir('ac-imm-shortcuts-');
  const installDir = path.join(tmpRoot, 'install');
  const startupDir = path.join(tmpRoot, 'startup');
  fs.mkdirSync(path.join(installDir, 'launcher'), { recursive: true });
  fs.mkdirSync(startupDir, { recursive: true });
  for (const name of ['bridge-launcher.mjs', 'Launch-BridgeHidden.vbs', 'Launch-BridgeTray.ps1']) {
    fs.writeFileSync(path.join(installDir, 'launcher', name), '// fixture\n', 'utf8');
  }
  const installerPath = path.join(SOURCE_BRIDGE_DIR, 'Install-WindowsBridge.ps1');
  const psExe = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const q = value => "'" + value.replaceAll("'", "''") + "'";

  try {
    const script = [
      "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; $errors=$null;",
      '$ast=[Management.Automation.Language.Parser]::ParseFile(' + q(installerPath) + ',[ref]$null,[ref]$errors);',
      'if ($errors) { throw ($errors | Out-String) };',
      "foreach ($name in 'Resolve-BridgeStartupSid','Assert-BridgeOwnedTask','Read-BridgeStartupShortcut','Get-BridgeOwnedStartupShortcut','Assert-BridgeStartupPreflight','Assert-BridgeStartupShortcutPresent','New-BridgeStartupShortcut','Register-BridgeTrayShortcut') {",
      "  $fn=$ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name},$true);",
      "  . ([scriptblock]::Create($fn.Extent.Text))",
      '};',
      '$InstallDir=' + q(installDir) + ';',
      '$bridgeDst=Join-Path $InstallDir "app\\bridge";',
      '$launcherDir=Join-Path $InstallDir "launcher";',
      '$launcherCliEntry=Join-Path $launcherDir "bridge-launcher.mjs";',
      '$launcherVbs=Join-Path $launcherDir "Launch-BridgeHidden.vbs";',
      '$hiddenLauncher=Join-Path $bridgeDst "Run-HiddenBridge.vbs";',
      '$wscriptExe=Join-Path $env:SystemRoot "System32\\wscript.exe";',
      '$daemonShortcut=' + q(path.join(startupDir, 'AgentContinue Bridge Daemon.lnk')) + ';',
      '$trayShortcut=' + q(path.join(startupDir, 'AgentContinue Bridge Tray.lnk')) + ';',
      '$node="C:\\Program Files\\nodejs\\node.exe";',
      '$daemonArgs=\'//B //NoLogo "\' + $hiddenLauncher + \'" "\' + $node + \'" "\' + $bridgeDst + \'\\windows-bridge-cli.mjs" start --mode openai --port 39140 --data-dir "\' + $InstallDir + \'"\';',
      '$launcherDaemonArgs=\'//B //NoLogo "\' + $launcherVbs + \'" "\' + $node + \'" "\' + $launcherCliEntry + \'" start --mode openai --port 39140 --data-dir "\' + $InstallDir + \'"\';',
      '$NoTray=$false; $NoPersist=$false;',
      'function Get-BridgeRootStartupTask { return $null };',
      'function Write-Host {};',
      'New-BridgeStartupShortcut;',
      'Assert-BridgeStartupShortcutPresent;',
      'New-BridgeStartupShortcut;',
      '$savedDaemon = (Read-BridgeStartupShortcut $daemonShortcut).Arguments;',
      '$trayRet = Register-BridgeTrayShortcut -LivePort 39140;',
      '$savedTray = (Read-BridgeStartupShortcut $trayShortcut).Arguments;',
      '$trayRet2 = Register-BridgeTrayShortcut -LivePort 39140;',
      'ConvertTo-Json -Compress -InputObject @{ savedDaemon=$savedDaemon; savedTray=$savedTray; trayRet=$trayRet; trayRet2=$trayRet2 }',
    ].join('\n');

    const stdout = execFileSync(psExe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15_000,
    });
    const res = JSON.parse(stdout);
    assert.ok(res.savedDaemon.includes('launcher\\bridge-launcher.mjs'), res.savedDaemon);
    assert.ok(res.savedDaemon.includes('launcher\\Launch-BridgeHidden.vbs'), res.savedDaemon);
    assert.ok(res.savedTray.includes('launcher\\Launch-BridgeTray.ps1'), res.savedTray);
    assert.ok(res.savedTray.includes('launcher\\Launch-BridgeHidden.vbs'), res.savedTray);
    assert.equal(res.trayRet, res.trayRet2);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('cross-version upgrade, inspection, preflight-rollback, and explicit rollback preserve pre-5.11 18-file releases', async t => {
  const tmpRoot = makeTempDir('ac-cross-ver-18-');
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const installDir = path.join(tmpRoot, 'install');
  const pre511Files = REQUIRED_RELEASE_FILES.filter(rel => rel !== 'bridge/continuity-diagnostics.mjs');
  const src560 = makeBridgeSourceCopy(path.join(tmpRoot, 'src-560'), 'v560', '5.6.0');
  const src592 = makeBridgeSourceCopy(path.join(tmpRoot, 'src-592'), 'v592', '5.9.2');
  const src5111 = makeBridgeSourceCopy(path.join(tmpRoot, 'src-5111'), 'v5111', '5.11.1');

  const r560 = stageImmutableRelease({
    installDir,
    sourceBridgeDir: src560.srcBridge,
    sourceMcpPath: src560.mcpPath,
    version: '5.6.0',
    requiredFiles: pre511Files,
  });
  const r592 = stageImmutableRelease({
    installDir,
    sourceBridgeDir: src592.srcBridge,
    sourceMcpPath: src592.mcpPath,
    version: '5.9.2',
    requiredFiles: pre511Files,
  });
  assert.equal(Object.hasOwn(r592.manifest.files, 'bridge/continuity-diagnostics.mjs'), false);
  fs.writeFileSync(path.join(installDir, PREVIOUS_RELEASE_FILENAME), JSON.stringify({
    schemaVersion: 1,
    releaseId: r560.releaseId,
    version: '5.6.0',
    capability: 'immutable-release-v1',
    bundleSha256: '',
    relativeRoot: `releases/${r560.releaseId}`,
    manifestSha256: r560.manifestSha256,
    minNodeMajor: 22,
    activatedAt: '2026-12-10T10:24:51.000Z',
  }, null, 2));
  fs.writeFileSync(path.join(installDir, CURRENT_RELEASE_FILENAME), JSON.stringify({
    schemaVersion: 1,
    releaseId: r592.releaseId,
    version: '5.9.2',
    capability: 'immutable-release-v1',
    bundleSha256: '',
    relativeRoot: `releases/${r592.releaseId}`,
    manifestSha256: r592.manifestSha256,
    minNodeMajor: 22,
    activatedAt: '2026-12-12T18:47:20.000Z',
  }, null, 2));

  const initial = inspectInstalledReleases(installDir, r592.releaseId);
  assert.equal(initial.running, 'selected');
  assert.equal(initial.selected.state, 'files-verified');
  assert.equal(initial.selected.labels, 'LabelsMatch');
  assert.equal(initial.previous.state, 'files-verified');
  assert.equal(initial.previous.labels, 'LabelsMatch');

  const r5111 = stageImmutableRelease({
    installDir,
    sourceBridgeDir: src5111.srcBridge,
    sourceMcpPath: src5111.mcpPath,
    version: '5.11.1',
  });
  const failedPreflight = await activateImmutableRelease({
    installDir,
    releaseId: r5111.releaseId,
    preflightCheck: async () => false,
  });
  assert.equal(failedPreflight.ok, false);
  assert.equal(failedPreflight.rolledBack, true);
  assert.equal(failedPreflight.activeReleaseId, r592.releaseId);

  const upgraded = await activateImmutableRelease({
    installDir,
    releaseId: r5111.releaseId,
  });
  assert.equal(upgraded.ok, true);
  assert.equal(upgraded.activeReleaseId, r5111.releaseId);
  assert.equal(upgraded.previousReleaseId, r592.releaseId);

  const rolledBack = await rollbackImmutableRelease({ installDir });
  assert.equal(rolledBack.ok, true);
  assert.equal(rolledBack.activeReleaseId, r592.releaseId);
  const active592 = resolveActiveRelease({ installDir, allowLegacyFallback: false });
  assert.equal(active592.ok, true);
  assert.equal(active592.releaseId, r592.releaseId);

  assert.equal((await activateImmutableRelease({ installDir, releaseId: r5111.releaseId })).ok, true);
  fs.appendFileSync(path.join(r592.releaseDir, 'bridge', 'bridge-events.mjs'), '\n// tampered-592\n', 'utf8');
  const afterTamper = inspectInstalledReleases(installDir, r5111.releaseId);
  assert.equal(afterTamper.previous.state, 'unverified');
  const refusedRollback = await rollbackImmutableRelease({ installDir });
  assert.equal(refusedRollback.ok, false);
  assert.equal(refusedRollback.error, 'previous_release_unverified:release_file_hash_mismatch');
});
