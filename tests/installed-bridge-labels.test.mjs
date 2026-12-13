import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { stageImmutableRelease } from '../bridge/release-manager.mjs';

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
