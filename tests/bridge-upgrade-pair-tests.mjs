import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { verifyUpgradePair } from '../bridge/bridge-launcher.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');

test('handoff requires two intact releases and the actual running fallback', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-pair-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const check = id => verifyUpgradePair(root, id);
  const cli = 'bridge/windows-bridge-cli.mjs';
  function stage(slot, releaseId) {
    const relativeRoot = 'releases/' + releaseId;
    const dir = path.join(root, relativeRoot);
    fs.mkdirSync(path.join(dir, 'bridge'), { recursive: true });
    fs.writeFileSync(path.join(dir, cli), releaseId);
    const manifest = JSON.stringify({ schemaVersion: 1, releaseId, files: { [cli]: hash(releaseId) } });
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
  fs.writeFileSync(old, 'modified');
  assert.throws(() => check('old'), /file_tampered/);
  fs.writeFileSync(old, 'old');
  fs.writeFileSync(next, 'modified');
  assert.throws(() => check('old'), /file_tampered/);
});
