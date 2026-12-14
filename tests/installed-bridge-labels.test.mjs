import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REQUIRED_RELEASE_FILES, stageImmutableRelease } from '../bridge/release-manager.mjs';

test('installed label check distinguishes a mixed rollback from a damaged payload', t => {
  const installDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-labels-'));
  t.after(() => fs.rmSync(installDir, { recursive:true, force:true }));
  function stage(slot, version) {
    const r = stageImmutableRelease({ installDir, sourceBridgeDir:path.resolve('bridge'),
      sourceMcpPath:path.resolve('native/desktop-commander/windows-full-mcp.mjs'), version });
    fs.writeFileSync(path.join(installDir, slot + '-release.json'), JSON.stringify({
      schemaVersion:1, version, releaseId:r.releaseId, manifestSha256:r.manifestSha256,
      relativeRoot:'releases/' + r.releaseId,
    }));
    return r.releaseDir;
  }
  function read(expected, ...flags) {
    const p = spawnSync(process.execPath, ['scripts/check-installed-bridge-labels.mjs', installDir, ...flags],
      { encoding:'utf8', windowsHide:true });
    assert.equal(p.status, expected, p.stderr || p.stdout);
    return JSON.parse(p.stdout);
  }
  const current = stage('current', JSON.parse(fs.readFileSync('package.json', 'utf8')).version);
  assert.equal(read(0).previous.state, 'Missing');
  const exact = read(0, '--compare-source');
  assert.equal(exact.current.source, 'Match');
  assert.equal(exact.current.declaresReadOnly, true);
  assert.deepEqual(exact.current.differentFiles, []);
  const altered = path.join(installDir, 'alternate.mjs');
  fs.writeFileSync(altered, fs.readFileSync('native/desktop-commander/windows-full-mcp.mjs', 'utf8')
    .replace('WORKSPACE_READ_ONLY_V1 = true', 'WORKSPACE_READ_ONLY_V1 = false'));
  const alternate = stageImmutableRelease({installDir, sourceBridgeDir:path.resolve('bridge'),
    sourceMcpPath:altered, version:exact.current.version});
  const pointer = path.join(installDir, 'current-release.json');
  const saved = fs.readFileSync(pointer);
  const changed = JSON.stringify({...JSON.parse(saved), releaseId:alternate.releaseId,
    manifestSha256:alternate.manifestSha256, relativeRoot:'releases/' + alternate.releaseId});
  fs.writeFileSync(pointer, changed);
  assert.equal(read(0).current.state, 'LabelsMatch');
  const drift = read(1, '--compare-source');
  assert.equal(drift.current.source, 'Different');
  assert.deepEqual(drift.current.differentFiles, ['native/desktop-commander/windows-full-mcp.mjs']);
  fs.writeFileSync(pointer, saved);
  fs.writeFileSync(path.join(installDir, 'previous-release.json'), changed);
  assert.equal(read(1, '--compare-source').previous.declaresReadOnly, false);
  stage('previous', '0.0.1');
  assert.equal(read(1).previous.state, 'LabelsDiffer');
  fs.appendFileSync(path.join(current, 'bridge', 'streamable-http-server.mjs'), '\n');
  assert.equal(read(1).current.state, 'Unverified');
});

test('installed label check accepts intact 18-file pre-5.11 previous release alongside 5.11 current release', t => {
  const installDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-labels-pre511-'));
  t.after(() => fs.rmSync(installDir, { recursive: true, force: true }));
  const src592 = path.join(installDir, 'src-592');
  fs.mkdirSync(path.join(src592, 'bridge'), { recursive: true });
  fs.mkdirSync(path.join(src592, 'native', 'desktop-commander'), { recursive: true });
  for (const rel of REQUIRED_RELEASE_FILES) {
    if (rel === 'bridge/continuity-diagnostics.mjs') continue;
    let body = fs.readFileSync(path.resolve(rel), 'utf8');
    if (rel === 'bridge/streamable-http-server.mjs') {
      body = body.replace(/const BRIDGE_VERSION = '[^']+'/, "const BRIDGE_VERSION = '5.9.2'");
    } else if (rel === 'native/desktop-commander/windows-full-mcp.mjs') {
      body = body.replace(/export const SERVER_VERSION = '[^']+'/, "export const SERVER_VERSION = '5.9.2'");
    }
    fs.writeFileSync(path.join(src592, rel), body, 'utf8');
  }
  const pre511Files = REQUIRED_RELEASE_FILES.filter(rel => rel !== 'bridge/continuity-diagnostics.mjs');
  const prevRelease = stageImmutableRelease({
    installDir,
    sourceBridgeDir: path.join(src592, 'bridge'),
    sourceMcpPath: path.join(src592, 'native/desktop-commander/windows-full-mcp.mjs'),
    version: '5.9.2',
    requiredFiles: pre511Files,
  });
  const currentVersion = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
  const curRelease = stageImmutableRelease({
    installDir,
    sourceBridgeDir: path.resolve('bridge'),
    sourceMcpPath: path.resolve('native/desktop-commander/windows-full-mcp.mjs'),
    version: currentVersion,
  });
  fs.writeFileSync(path.join(installDir, 'previous-release.json'), JSON.stringify({
    schemaVersion: 1, version: '5.9.2', releaseId: prevRelease.releaseId,
    manifestSha256: prevRelease.manifestSha256, relativeRoot: 'releases/' + prevRelease.releaseId,
  }));
  fs.writeFileSync(path.join(installDir, 'current-release.json'), JSON.stringify({
    schemaVersion: 1, version: currentVersion, releaseId: curRelease.releaseId,
    manifestSha256: curRelease.manifestSha256, relativeRoot: 'releases/' + curRelease.releaseId,
  }));
  const passProc = spawnSync(process.execPath, ['scripts/check-installed-bridge-labels.mjs', installDir],
    { encoding: 'utf8', windowsHide: true });
  assert.equal(passProc.status, 0, passProc.stderr || passProc.stdout);
  const report = JSON.parse(passProc.stdout);
  assert.equal(report.current.state, 'LabelsMatch');
  assert.equal(report.previous.state, 'LabelsMatch');

  fs.appendFileSync(path.join(prevRelease.releaseDir, 'bridge', 'bridge-events.mjs'), '\n', 'utf8');
  const failProc = spawnSync(process.execPath, ['scripts/check-installed-bridge-labels.mjs', installDir],
    { encoding: 'utf8', windowsHide: true });
  assert.equal(failProc.status, 1);
  assert.equal(JSON.parse(failProc.stdout).previous.state, 'Unverified');
});
