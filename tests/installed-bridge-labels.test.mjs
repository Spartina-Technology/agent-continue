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
  function read(expected) {
    const p = spawnSync(process.execPath, ['scripts/check-installed-bridge-labels.mjs', installDir],
      { encoding:'utf8', windowsHide:true });
    assert.equal(p.status, expected, p.stderr || p.stdout);
    return JSON.parse(p.stdout);
  }
  const current = stage('current', JSON.parse(fs.readFileSync('package.json', 'utf8')).version);
  assert.equal(read(0).previous.state, 'Missing');
  stage('previous', '0.0.1');
  assert.equal(read(1).previous.state, 'LabelsDiffer');
  fs.appendFileSync(path.join(current, 'bridge', 'streamable-http-server.mjs'), '\n');
  assert.equal(read(1).current.state, 'Unverified');
});
