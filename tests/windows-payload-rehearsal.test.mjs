import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runPayloadAudit } from '../native/bootstrap/payload-audit.mjs';
import { maintainNativePair } from '../scripts/startup-payload-transaction.mjs';

const installed = process.env.AC_REHEARSAL_INSTALL;
const source = process.env.AC_REHEARSAL_PACKAGE;

test('isolated payload replacement and interrupted update rollback', {
  skip: !installed && !source,
}, t => {
  assert.ok(installed && source && path.isAbsolute(installed) && path.isAbsolute(source));
  const audit = root => runPayloadAudit(['--install-dir', root, '--package-root', source],
    { includeBaseline: true, checkReplacement: true });
  const before = audit(installed);
  assert.equal(before.installedFilesMatchManifest, true);
  assert.equal(before.status, 'upgrade-required');
  assert.ok(before.drifted.length);
  const manifest = 'payload-manifest.json';
  // Only the audited release inventory is eligible. Never copy state or execute installed code.
  const names = JSON.parse(fs.readFileSync(path.join(source, manifest))).files.map(f => f.path);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-rehearsal-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const app = path.join(scratch, 'app');
  fs.mkdirSync(app);
  const copy = (root, folder, name) => {
    assert.ok(/^[a-zA-Z0-9_.+-]+$/.test(name) && !['.', '..'].includes(name));
    const file = path.join(root, folder, name);
    const info = fs.lstatSync(file);
    assert.ok(info.isFile() && info.nlink === 1 && info.size <= 4 * 1024 * 1024);
    fs.copyFileSync(file, path.join(folder ? app : scratch, name));
  };
  for (const name of names) copy(installed, 'app', name);
  copy(installed, '', manifest);
  const baseline = audit(scratch);
  assert.equal(baseline.installedFilesMatchManifest, true);
  assert.deepEqual(baseline.drifted, before.drifted);
  const backup = new Map([...before.drifted.map(name => path.join(app, name)),
    path.join(scratch, manifest)].map(file => [file, fs.readFileSync(file)]));
  const restore = () => {
    for (const [file, bytes] of backup) fs.writeFileSync(file, bytes);
    assert.deepEqual(audit(scratch), baseline);
  };
  copy(source, '', manifest);
  const premature = audit(scratch);
  assert.equal(premature.installedFilesMatchManifest, false);
  assert.equal(premature.status, 'upgrade-required');
  restore();
  for (const name of before.drifted) {
    copy(source, 'payload', name);
    assert.equal(audit(scratch).installedFilesMatchManifest, false);
    restore();
  }
  for (const name of before.drifted) copy(source, 'payload', name);
  copy(source, '', manifest);
  assert.equal(audit(scratch).status, 'current');
  restore();
  const handoffDir = process.env.AC_REHEARSAL_HANDOFF;
  const receiptSha256 = process.env.AC_REHEARSAL_RECEIPT_SHA256;
  if (handoffDir || receiptSha256) {
    assert.ok(handoffDir && path.isAbsolute(handoffDir));
    assert.match(receiptSha256 ?? '', /^[a-f0-9]{64}$/);
    // Only the unregistered temporary copy is isolated from real launchers.
    const isolated = fs.realpathSync.native(scratch);
    assert.notEqual(isolated, fs.realpathSync.native(installed));
    const pair = {installDir:isolated, handoffDir, receiptSha256};
    assert.equal(maintainNativePair({...pair, action:'apply'}).status, 'launch-exclusion-unverified');
    const run = (action, afterReplace) => maintainNativePair({...pair, action, afterReplace,
      verifyLaunchExclusion: root => root === isolated}).status;
    for (const stop of [1, 2]) {
      assert.throws(() => run('apply', (_, count) => {
        if (count === stop) throw new Error('simulated interruption');
      }), /simulated interruption/);
      assert.equal(run('inspect'), 'mixed');
      assert.equal(run('rollback'), 'previous');
      assert.deepEqual(audit(scratch), baseline);
    }
    assert.equal(run('apply'), 'candidate');
    assert.equal(run('apply'), 'already-candidate');
    assert.equal(audit(scratch).status, 'current');
    assert.equal(run('rollback'), 'previous');
    assert.equal(run('rollback'), 'already-previous');
    assert.deepEqual(audit(scratch), baseline);
    t.diagnostic('Native pair verified at both interruption points and on repeated apply/rollback');
  }
  assert.deepEqual(audit(installed), before);
  t.diagnostic(JSON.stringify({ files: names.length, changed: before.drifted, liveSwitch: false }));
});
