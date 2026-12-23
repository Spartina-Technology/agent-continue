import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { legacyStartArgs, replaceSupervisedBridge, verifyUpgradePair } from '../bridge/bridge-launcher.mjs';
import { assertMcpScopeCompatibility } from '../bridge/mcp-stdio-launcher.mjs';
import { REQUIRED_RELEASE_FILES, stageImmutableRelease, verifyImmutableReleaseDir,
  activateImmutableRelease, rollbackImmutableRelease, resolveActiveRelease } from '../bridge/release-manager.mjs';

test('one saved read-only grant survives refused downgrade, rollback and reactivation', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-grant-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const installDir = path.join(root, 'install');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  const sourceMcpPath = fileURLToPath(new URL('../native/desktop-commander/windows-full-mcp.mjs', import.meta.url));
  const legacy = path.join(root, 'legacy.mjs');
  fs.writeFileSync(legacy, fs.readFileSync(sourceMcpPath, 'utf8').replace('WORKSPACE_READ_ONLY_V1 = true', 'WORKSPACE_READ_ONLY_V1 = false'));
  const stage = (version, source = sourceMcpPath) => {
    const sourceBridge = path.join(root, `bridge-${version}`);
    fs.cpSync(fileURLToPath(new URL('../bridge/', import.meta.url)), sourceBridge, { recursive: true });
    const serverFile = path.join(sourceBridge, 'streamable-http-server.mjs');
    fs.writeFileSync(serverFile, fs.readFileSync(serverFile, 'utf8').replace(/const BRIDGE_VERSION = '[^']+';/, `const BRIDGE_VERSION = '${version}';`));
    const stagedMcp = path.join(root, `mcp-${version}.mjs`);
    fs.copyFileSync(source, stagedMcp);
    fs.writeFileSync(stagedMcp, fs.readFileSync(stagedMcp, 'utf8').replace(/export const SERVER_VERSION = '[^']+';/, `export const SERVER_VERSION = '${version}';`));
    return stageImmutableRelease({
      installDir, version, sourceBridgeDir: sourceBridge, sourceMcpPath: stagedMcp,
    }).releaseId;
  };
  const old = stage('0.0.1', legacy);
  const first = stage('0.0.2');
  const next = stage('0.0.3');
  const activate = releaseId => activateImmutableRelease({installDir, releaseId});
  assert.ok((await activate(old)).ok);
  const config = path.join(installDir, 'bridge-config.json');
  const grant = JSON.stringify({fullAccess:false, workspaceReadOnly:true, workspaceRoots:[workspace]});
  const check = id => {
    assert.equal(resolveActiveRelease({installDir, allowLegacyFallback:false}).releaseId, id);
    assert.equal(fs.readFileSync(config, 'utf8'), grant);
  };
  const failed = await activateImmutableRelease({installDir, releaseId:first, preflightCheck() {
    fs.writeFileSync(config, grant);
    return false;
  }});
  assert.equal(failed.ok, false);
  assert.equal(failed.rolledBack, false);
  assert.equal(failed.rollbackError, 'previous_release_workspace_incompatible');
  assert.equal(failed.error, 'preflight_returned_false');
  check(first);
  assert.equal((await rollbackImmutableRelease({installDir})).error, 'previous_release_workspace_incompatible');
  check(first);
  await assert.rejects(activate(old), /BRIDGE_WORKSPACE_UPGRADE_REQUIRED/);
  check(first);
  const restored = await activateImmutableRelease({installDir, releaseId:next, preflightCheck:() => false});
  assert.equal(restored.rolledBack, true);
  check(first);
  assert.ok((await activate(next)).ok);
  check(next);
  assert.ok((await rollbackImmutableRelease({installDir})).ok);
  check(first);
  assert.ok((await activate(next)).ok);
  check(next);
  const damaged = await activateImmutableRelease({installDir, releaseId:first, preflightCheck({priorPointer}) {
    const previous = verifyImmutableReleaseDir(installDir, priorPointer.releaseId);
    fs.appendFileSync(previous.cliEntry, '\n// changed during preflight\n');
    return false;
  }});
  assert.equal(damaged.rolledBack, false);
  assert.match(damaged.rollbackError, /^previous_release_unverified:/);
  check(first);
});

test('Bridge identity and read-only support survive Windows Git checkout conversion', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'ac-release-checkout-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const git = (...args)=>execFileSync('git',args,{cwd:root,windowsHide:true,stdio:'pipe',timeout:15000});
  git('init','--quiet');
  for (const file of ['.gitattributes',...REQUIRED_RELEASE_FILES]) {
    fs.mkdirSync(path.dirname(path.join(root,file)),{recursive:true});
    const source = fs.readFileSync(new URL('../'+file,import.meta.url),'utf8');
    fs.writeFileSync(path.join(root,file),source.replaceAll('\r\n','\n'));
  }
  git('-c','core.autocrlf=false','add','--','.gitattributes',...REQUIRED_RELEASE_FILES);
  const build = mode => {
    for (const file of REQUIRED_RELEASE_FILES) fs.unlinkSync(path.join(root,file));
    git('-c','core.autocrlf='+mode,'checkout-index','--all','--force');
    const installDir = path.join(root,'install-'+mode);
    const release = stageImmutableRelease({installDir,sourceBridgeDir:path.join(root,'bridge'),
      sourceMcpPath:path.join(root,'native/desktop-commander/windows-full-mcp.mjs')});
    const verified = verifyImmutableReleaseDir(installDir,release.releaseId);
    assert.equal(verified.ok,true);
    assert.equal(verified.manifest.workspacePolicyVersion,1);
    return {id:release.releaseId,files:verified.manifest.files};
  };
  assert.deepEqual(build('true'),build('false'));
});

test('stdio refuses incompatible rollback before loading the old server', () => {
  const old = 'e6bc9a359f2ce6bfd93f212003904f6b287080df170f6d26db7834f6082bd60d';
  for (const [id, digest] of [['5.6.0-aaaaaaaaaaaa', 'b'.repeat(64)], ['', old], ['5.11.1-aaaaaaaaaaaa', old]]) {
    assert.throws(() => assertMcpScopeCompatibility(id, digest), /workspace_upgrade_required/);
  }
  assert.doesNotThrow(() => assertMcpScopeCompatibility('5.11.1-aaaaaaaaaaaa', 'b'.repeat(64)));
});

test('legacy rollback keeps explicit and persisted workspace restrictions', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-legacy-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const args = (...flags) => legacyStartArgs(['start', ...flags], '5.6.0-aaaaaaaaaaaa', root);
  assert.deepEqual(args('--workspace', root), ['start', '--workspace', root, '--workspace-only']);
  const file = path.join(root, 'bridge-config.json');
  fs.writeFileSync(file, JSON.stringify({fullAccess:false, workspaceRoots:[root]}));
  assert.deepEqual(args(), ['start', '--workspace-only']);
  assert.deepEqual(args('--workspace-only'), ['start', '--workspace-only']);
  assert.throws(() => args('--full-access'), /scope_conflict/);
  fs.writeFileSync(file, '{');
  assert.throws(() => args(), /scope_unreadable/);
  assert.deepEqual(legacyStartArgs(['start'], '5.11.1-aaaaaaaaaaaa', root), ['start']);
});

const hash = text => createHash('sha256').update(text).digest('hex');

test('handoff requires two intact releases and the actual running fallback', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-pair-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const check = id => verifyUpgradePair(root, id);
  const cli = 'bridge/windows-bridge-cli.mjs';
  function stage(slot, releaseId, supportsReadOnly = false) {
    const relativeRoot = 'releases/' + releaseId;
    const dir = path.join(root, relativeRoot);
    fs.mkdirSync(path.join(dir, 'bridge'), { recursive: true });
    fs.writeFileSync(path.join(dir, cli), releaseId);
    const manifest = JSON.stringify({ schemaVersion: 1, releaseId, files: { [cli]: hash(releaseId) },
      ...(supportsReadOnly ? {workspacePolicyVersion:1} : {}) });
    fs.writeFileSync(path.join(dir, 'release-manifest.json'), manifest);
    fs.writeFileSync(path.join(root, slot + '-release.json'), JSON.stringify({
      schemaVersion: 1, releaseId, relativeRoot, manifestSha256: hash(manifest),
    }));
    return path.join(dir, cli);
  }
  const next = stage('current', 'next');
  assert.throws(() => check(null), /running_release_unknown/);
  assert.throws(() => check('next'), /no_staged_upgrade/);
  assert.throws(() => check('old'), /rollback_missing/);
  const old = stage('previous', 'old');
  assert.throws(() => check('other'), /rollback_identity_mismatch/);
  const pair = check('old');
  assert.equal(pair.target.releaseId, 'next');
  assert.equal(pair.rollback.releaseId, 'old');
  const launcher = fileURLToPath(new URL('../bridge/bridge-launcher.mjs', import.meta.url));
  const output = execFileSync(process.execPath, [launcher, 'verify-upgrade-pair', 'old', '--data-dir', root],
    { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  assert.deepEqual(JSON.parse(output), { integrityVerified: true, targetId: 'next', rollbackId: 'old' });
  const scoped = () => execFileSync(process.execPath,
    [launcher, 'verify-upgrade-pair', 'old', '--data-dir', root, '--workspace-read-only'],
    { encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: 'pipe' });
  for (const [target, rollback] of [[false,false], [true,false], [false,true]]) {
    stage('current','next',target);
    stage('previous','old',rollback);
    assert.throws(scoped, error => /launcher_workspace_upgrade_required/.test(error.stderr));
    const child = {spawnargs:[process.execPath, path.join(root,'launcher','bridge-launcher.mjs'),
      'start','--mode','local','--port','39140','--data-dir',root,'--workspace-read-only']};
    await assert.rejects(replaceSupervisedBridge(child,root,'old','next',39140), /launcher_workspace_upgrade_required/);
    assert.equal(fs.existsSync(path.join(root,'bridge-config.json')), false);
  }
  stage('current','next',true);
  stage('previous','old',true);
  assert.deepEqual(JSON.parse(scoped()), JSON.parse(output));
  fs.writeFileSync(old, 'modified');
  assert.throws(() => check('old'), /file_tampered/);
  fs.writeFileSync(old, 'old');
  fs.writeFileSync(next, 'modified');
  assert.throws(() => check('old'), /file_tampered/);
});
