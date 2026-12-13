import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { buildPackage } from '../native/bootstrap/build-package.mjs';
import { auditInstalledPayload } from '../native/desktop-commander/runtime-diagnostics.mjs';
import { parsePayloadAuditResult, renderPayloadAuditResult } from '../setup-payload-audit.js';
import { runPayloadAudit, stageStartupPayloadHandoff, stageNativePairHandoff } from '../native/bootstrap/payload-audit.mjs';
import { PROVIDER, RUNTIME_FILES } from '../native/bootstrap/payload-layout.mjs';
import { maintainStartupPayload, maintainNativePair } from '../scripts/startup-payload-transaction.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(repo, 'scripts', 'audit-installed-payload.mjs');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'ac-payload-audit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const packageRoot = path.join(root, 'package');
  const installDir = path.join(root, 'installed');
  fs.mkdirSync(path.join(packageRoot, 'payload'), { recursive: true });
  fs.mkdirSync(path.join(installDir, 'app'), { recursive: true });
  const current = RUNTIME_FILES.map(name => [name, Buffer.from(`current:${name}`)]);
  for (const [name, bytes] of current) fs.writeFileSync(path.join(packageRoot, 'payload', name), bytes);
  const manifest = {
    format: 'agent-continue-payload',
    version: 1,
    provider: { ...PROVIDER },
    files: current.map(([name, bytes]) => ({ path: name, bytes: bytes.length, sha256: hash(bytes) })),
  };
  fs.writeFileSync(path.join(packageRoot, 'payload-manifest.json'), JSON.stringify(manifest) + '\n');
  return { root, packageRoot, installDir, current, manifest };
}

test('browser status distinguishes installed drift from an invalid installation without modifying it',
  { skip: process.platform !== 'win32' }, t => {
    const f = fixture(t);
    const inspect = () => {
      const result = spawnSync(process.execPath, [path.join(repo, 'cli.mjs'), 'browser-install-status',
        '--install-dir', f.installDir], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
      assert.equal(result.status, 1);
      return JSON.parse(result.stdout);
    };
    const invalid = { ok: false, error: 'browser_wake_invalid_install' };
    assert.deepEqual(inspect(), invalid);
    install(f, f.current);
    const file = path.join(f.installDir, 'app', f.current[0][0]);
    assert.deepEqual(inspect(), { ...invalid, payloadStatus: 'upgrade-required', changed: false });
    assert.deepEqual(fs.readFileSync(file), f.current[0][1]);
    for (const name of ['official-runtime.json', 'official-runtime-startup.json']) {
      const marker = path.join(f.installDir, name);
      fs.writeFileSync(marker, 'opaque');
      assert.deepEqual(inspect(), { ...invalid, payloadStatus: 'upgrade-required',
        replacementBlocked: 'existing_install_connection_state', changed: false });
      assert.equal(fs.readFileSync(marker, 'utf8'), 'opaque');
      fs.unlinkSync(marker);
    }
    fs.writeFileSync(file, 'not the installed bytes');
    assert.deepEqual(inspect(), { ...invalid, payloadStatus: 'installed-baseline-unverified', changed: false });
    assert.equal(fs.readFileSync(file, 'utf8'), 'not the installed bytes');
    fs.unlinkSync(file);
    assert.deepEqual(inspect(), { ...invalid, payloadStatus: 'installed-baseline-unverified', changed: false });
  });

test('Windows payload audit verifies missing path volume IDs with independent handles',
  {skip:process.platform !== 'win32'}, t => {
    const f = fixture(t);
    install(f, f.current);
    const inspect = () => auditInstalledPayload(f.installDir, f.manifest).status;
    assert.equal(inspect(), 'current');
    const lstat = fs.lstatSync;
    t.mock.method(fs, 'lstatSync', (...args) => {
      const info = lstat(...args);
      if (info?.isFile() && args[1]?.bigint) info.dev = 0n;
      return info;
    });
    assert.equal(inspect(), 'current');
    const fstat = fs.fstatSync;
    let calls = 0;
    t.mock.method(fs, 'fstatSync', (...args) => {
      const info = fstat(...args);
      if (++calls === 2) info.dev += 1n;
      return info;
    });
    assert.equal(inspect(), 'invalid');
  });

function install(f, files, { extra = [] } = {}) {
  const manifest = {
    ...f.manifest,
    files: files.map(([name, bytes]) => ({ path: name, bytes: bytes.length, sha256: hash(bytes) })),
  };
  fs.writeFileSync(path.join(f.installDir, 'payload-manifest.json'), JSON.stringify(manifest) + '\n');
  for (const [name, bytes] of files) fs.writeFileSync(path.join(f.installDir, 'app', name), bytes);
  for (const [name, bytes] of extra) fs.writeFileSync(path.join(f.installDir, 'app', name), bytes);
  return manifest;
}

function run(f) {
  return spawnSync(process.execPath, [script, '--install-dir', f.installDir, '--package-root', f.packageRoot], {
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
    shell: false,
  });
}

function snapshot(directory) {
  const rows = [];
  const walk = current => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) walk(file);
      else rows.push([path.relative(directory, file), hash(fs.readFileSync(file))]);
    }
  };
  walk(directory);
  return rows;
}

test('startup payload handoff preserves connection state and can be replayed and reversed in an isolated installation', t => {
  const f = fixture(t);
  const modules = new Set(['official-startup-maintenance.mjs', 'official-startup-runtime.mjs', 'runtime-diagnostics.mjs']);
  install(f, f.current.map(([name, bytes]) => [name, modules.has(name) ? Buffer.from(`previous:${name}`) : bytes]),
    { extra: [['device-native-binding.json', Buffer.from('fixture-only browser binding')]] });
  for (const name of ['official-runtime.json', 'official-runtime-startup.json', 'official-runtime-operation.json']) {
    fs.writeFileSync(path.join(f.installDir, name), `fixture-only ${name}`);
  }
  const before = snapshot(f.installDir);
  const outputDir = path.join(f.root, 'handoff');
  assert.deepEqual(stageStartupPayloadHandoff({ ...f, outputDir }), {
    ok: true, status: 'staged', files: 3, installed: false, activated: false,
  });
  assert.deepEqual(snapshot(f.installDir), before);
  const receipt = JSON.parse(fs.readFileSync(path.join(outputDir, 'handoff.json'), 'utf8'));
  const expectedNames = ['payload-manifest.json', ...modules].sort();
  assert.deepEqual(receipt.changes.map(row => row.name).sort(), expectedNames);
  for (const side of ['candidate', 'previous']) {
    assert.deepEqual(fs.readdirSync(path.join(outputDir, side)).sort(), expectedNames);
    for (const row of receipt.changes) {
      const file = path.join(outputDir, side, row.name);
      assert.equal(hash(fs.readFileSync(file)), row[`${side}Sha256`]);
      const target = path.join(f.installDir, row.name === 'payload-manifest.json' ? '' : 'app', row.name);
      fs.copyFileSync(file, target);
    }
    if (side === 'candidate') {
      const audit = runPayloadAudit(['--install-dir', f.installDir, '--package-root', f.packageRoot]);
      assert.equal(audit.status, 'current');
      const replaced = new Set(['payload-manifest.json', ...[...modules].map(name => path.join('app', name))]);
      assert.deepEqual(snapshot(f.installDir).filter(([name]) => !replaced.has(name)), before.filter(([name]) => !replaced.has(name)));
    }
  }
  assert.deepEqual(snapshot(f.installDir), before);
});

test('startup payload handoff rejects unrelated deltas, local edits, and nested output before staging', t => {
  const f = fixture(t);
  const outputDir = path.join(f.root, 'handoff');
  install(f, f.current.map(([name, bytes]) => [name, name === 'host.mjs' ? Buffer.from('old host') : bytes]));
  assert.throws(() => stageStartupPayloadHandoff({ ...f, outputDir }), /payload_update_out_of_scope/);
  install(f, f.current);
  assert.throws(() => stageStartupPayloadHandoff({ ...f, outputDir: path.join(f.installDir, 'inside') }), /invalid_arguments/);
  fs.appendFileSync(path.join(f.installDir, 'app', 'official-startup-runtime.mjs'), 'LOCAL EDIT');
  assert.throws(() => stageStartupPayloadHandoff({ ...f, outputDir }), /installed_baseline_unverified/);
  assert.equal(fs.existsSync(outputDir), false);
});

test('native pair is separate from startup maintenance and recoverable after interruption', t => {
  const f = fixture(t);
  const handoffDir = path.join(f.root, 'pair');
  const options = {...f, outputDir:handoffDir};
  const older = names => install(f, f.current.map(([name, bytes]) =>
    [name, names.includes(name) ? Buffer.from('old:' + name) : bytes]));
  older(['windows-full-mcp.mjs']);
  assert.throws(() => stageNativePairHandoff(options), /payload_update_out_of_scope/);
  older(['windows-full-mcp.mjs', 'runtime-diagnostics.mjs']);
  const before = snapshot(f.installDir);
  assert.throws(() => stageStartupPayloadHandoff(options), /payload_update_out_of_scope/);
  assert.equal(stageNativePairHandoff(options).files, 2);
  const receiptSha256 = hash(fs.readFileSync(path.join(handoffDir, 'handoff.json')));
  const args = {installDir:f.installDir, handoffDir, receiptSha256, action:'apply'};
  assert.throws(() => maintainStartupPayload(args), /handoff_receipt_invalid/);
  assert.equal(maintainNativePair(args).status, 'launch-exclusion-unverified');
  assert.deepEqual(snapshot(f.installDir), before);
  args.verifyLaunchExclusion = () => true;
  assert.throws(() => maintainNativePair({...args, afterReplace:() => { throw Error('interrupted'); }}), /interrupted/);
  assert.equal(maintainNativePair({...args, action:'inspect'}).status, 'mixed');
  const restored = () => assert.deepEqual(snapshot(f.installDir).filter(([name]) =>
    name !== path.join('.native-pair-' + receiptSha256, 'intent.json')), before);
  assert.equal(maintainNativePair({...args, action:'rollback'}).status, 'previous');
  restored();
  assert.equal(maintainNativePair(args).status, 'candidate');
  assert.equal(auditInstalledPayload(f.installDir, f.manifest).status, 'current');
  assert.equal(maintainNativePair({...args, action:'rollback'}).status, 'previous');
  restored();
});

function startupTransactionFixture(t) {
  const f = fixture(t);
  const modules = new Set(['official-startup-maintenance.mjs', 'official-startup-runtime.mjs', 'runtime-diagnostics.mjs']);
  install(f, f.current.map(([name, bytes]) => [name, modules.has(name) ? Buffer.from('previous:' + name) : bytes]),
    { extra: [['device-native-binding.json', Buffer.from('synthetic binding')]] });
  fs.writeFileSync(path.join(f.installDir, 'official-runtime-startup.json'), 'synthetic startup record');
  fs.writeFileSync(path.join(f.installDir, 'official-runtime.json'), 'synthetic profile record');
  const handoffDir = path.join(f.root, 'transaction-handoff');
  stageStartupPayloadHandoff({ ...f, outputDir: handoffDir });
  const receiptSha256 = hash(fs.readFileSync(path.join(handoffDir, 'handoff.json')));
  const baseline = snapshot(f.installDir);
  return { ...f, handoffDir, receiptSha256, baseline };
}

function assertRestored(f) {
  assert.deepEqual(snapshot(f.installDir).filter(([name]) => !name.startsWith('.startup-payload-transaction' + path.sep)), f.baseline);
}

test('startup transaction requires launch exclusion and does not adopt an unrecognized mixed generation', t => {
  const f = startupTransactionFixture(t);
  assert.equal(maintainStartupPayload(f).status, 'previous');
  assert.equal(maintainStartupPayload({ ...f, action: 'apply' }).status, 'launch-exclusion-unverified');
  assertRestored(f);
  fs.copyFileSync(path.join(f.handoffDir, 'candidate', 'runtime-diagnostics.mjs'), path.join(f.installDir, 'app', 'runtime-diagnostics.mjs'));
  const before = snapshot(f.installDir);
  for (const action of ['apply', 'rollback']) {
    assert.equal(maintainStartupPayload({ ...f, action, verifyLaunchExclusion: () => true }).status, 'transaction-unrecognized');
    assert.deepEqual(snapshot(f.installDir), before);
  }
});

for (const interruptedAfter of [1, 2, 3, 4]) {
  test(`startup transaction rolls back after an abrupt child exit at replacement ${interruptedAfter}`, t => {
    const f = startupTransactionFixture(t);
    const module = new URL('../scripts/startup-payload-transaction.mjs', import.meta.url).href;
    const source = `import { maintainStartupPayload } from ${JSON.stringify(module)};
      const [installDir, handoffDir, receiptSha256, cutoff] = process.argv.slice(2);
      maintainStartupPayload({ installDir, handoffDir, receiptSha256, action: 'apply',
        verifyLaunchExclusion: () => true, afterReplace: (_file, count) => { if (count === Number(cutoff)) process.exit(83); } });`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-', f.installDir, f.handoffDir,
      f.receiptSha256, String(interruptedAfter)], { input: source, encoding: 'utf8', timeout: 15000, windowsHide: true });
    assert.equal(child.status, 83, child.stderr || String(child.error));
    assert.equal(maintainStartupPayload(f).status, interruptedAfter === 4 ? 'candidate' : 'mixed');
    const rollback = maintainStartupPayload({ ...f, action: 'rollback', verifyLaunchExclusion: () => true });
    assert.equal(rollback.status, 'previous');
    assert.equal(rollback.changed, interruptedAfter);
    assertRestored(f);
    assert.equal(maintainStartupPayload({ ...f, action: 'rollback', verifyLaunchExclusion: () => true }).status, 'already-previous');
  });
}

test('startup transaction rejects foreign bytes and mutated backup without writing either generation', t => {
  const f = startupTransactionFixture(t);
  const apply = { ...f, action: 'apply', verifyLaunchExclusion: () => true };
  assert.equal(maintainStartupPayload(apply).status, 'candidate');
  const target = path.join(f.installDir, 'app', 'runtime-diagnostics.mjs');
  const original = fs.readFileSync(target);
  fs.appendFileSync(target, 'unexpected');
  let before = snapshot(f.installDir);
  assert.equal(maintainStartupPayload({ ...apply, action: 'rollback' }).status, 'unexpected');
  assert.deepEqual(snapshot(f.installDir), before);
  fs.writeFileSync(target, original);
  fs.appendFileSync(path.join(f.handoffDir, 'previous', 'runtime-diagnostics.mjs'), 'unexpected');
  before = snapshot(f.installDir);
  assert.throws(() => maintainStartupPayload({ ...apply, action: 'rollback' }), /payload_snapshot_changed/);
  assert.deepEqual(snapshot(f.installDir), before);
});

test('startup transaction can resume the reviewed forward operation and audits the whole payload', t => {
  const f = startupTransactionFixture(t);
  const apply = { ...f, action: 'apply', verifyLaunchExclusion: () => true };
  assert.throws(() => maintainStartupPayload({ ...apply, receiptSha256: '0'.repeat(64) }), /handoff_receipt_mismatch/);
  assertRestored(f);
  assert.throws(() => maintainStartupPayload({ ...apply, afterReplace: () => { throw new Error('interrupted'); } }), /interrupted/);
  assert.equal(maintainStartupPayload(f).status, 'mixed');
  const resumed = maintainStartupPayload(apply);
  assert.equal(resumed.status, 'candidate');
  assert.equal(resumed.changed, 3);
  assert.equal(runPayloadAudit(['--install-dir', f.installDir, '--package-root', f.packageRoot]).status, 'current');
  assert.equal(maintainStartupPayload(apply).status, 'already-candidate');
});

test('startup transaction can roll back with verified previous files after the candidate snapshot is lost', t => {
  const f = startupTransactionFixture(t);
  const apply = { ...f, action: 'apply', verifyLaunchExclusion: () => true };
  assert.equal(maintainStartupPayload(apply).status, 'candidate');
  fs.renameSync(path.join(f.handoffDir, 'candidate'), path.join(f.root, 'lost-candidate'));
  assert.equal(maintainStartupPayload({ ...apply, action: 'rollback' }).status, 'previous');
  assertRestored(f);
});

test('startup transaction ignores an unpublished intent and respects a separate ownership claimant', t => {
  const f = startupTransactionFixture(t);
  const apply = { ...f, action: 'apply', verifyLaunchExclusion: () => true };
  const work = path.join(f.installDir, '.startup-payload-transaction');
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, 'partially-written.intent'), '{');
  const claim = path.join(f.installDir, '.startup-payload-ownership');
  fs.writeFileSync(claim, 'other maintenance owner', { flag: 'wx' });
  const before = snapshot(f.installDir);
  assert.equal(maintainStartupPayload(apply).status, 'runtime-busy');
  assert.deepEqual(snapshot(f.installDir), before);
  fs.unlinkSync(claim);
  assert.equal(maintainStartupPayload(apply).status, 'candidate');
  assert.equal(maintainStartupPayload({ ...apply, action: 'rollback' }).status, 'previous');
  assertRestored(f);
});

test('startup transaction refuses replacement if a same-volume app directory is substituted after inspection', t => {
  const f = startupTransactionFixture(t);
  const app = path.join(f.installDir, 'app'), saved = path.join(f.root, 'original-app');
  let verifications = 0;
  const result = maintainStartupPayload({ ...f, action: 'apply', verifyLaunchExclusion: () => {
    if (++verifications === 2) {
      fs.renameSync(app, saved);
      fs.cpSync(saved, app, { recursive: true });
    }
    return true;
  } });
  assert.equal(result.status, 'recovery-required');
  assert.equal(result.changed, 0);
  assertRestored(f);
});

test('installed payload audit reports a current read-only installation', t => {
  const f = fixture(t);
  install(f, f.current);
  const before = snapshot(f.installDir);
  const result = run(f);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const value = JSON.parse(result.stdout);
  assert.equal(value.ok, true);
  assert.equal(value.status, 'current');
  assert.equal(value.currentFiles, RUNTIME_FILES.length);
  assert.equal(value.installedFiles, RUNTIME_FILES.length);
  assert.deepEqual(value.missing, []);
  assert.deepEqual(value.drifted, []);
  assert.deepEqual(value.extra, []);
  assert.deepEqual(value.manifestDrift, []);
  assert.equal(value.manifestMatches, true);
  assert.deepEqual(snapshot(f.installDir), before);
});

test('installed payload audit ignores the runtime-owned native binding artifact', t => {
  const f = fixture(t);
  install(f, f.current, { extra: [['device-native-binding.json', Buffer.from('{"format":"runtime-binding"}\n')]] });
  const before = snapshot(f.installDir);
  const result = run(f);
  assert.equal(result.status, 0, result.stderr);
  const value = JSON.parse(result.stdout);
  assert.equal(value.status, 'current');
  assert.deepEqual(value.extra, []);
  assert.deepEqual(snapshot(f.installDir), before);
});

test('installed payload audit reports provider version drift as upgrade-required', t => {
  const f = fixture(t);
  install(f, f.current);
  const manifestFile = path.join(f.installDir, 'payload-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  manifest.provider.version = '0.2.0';
  fs.writeFileSync(manifestFile, JSON.stringify(manifest) + '\n');
  const before = snapshot(f.installDir);
  const result = run(f);
  assert.equal(result.status, 2, result.stderr);
  const value = JSON.parse(result.stdout);
  assert.equal(value.status, 'upgrade-required');
  assert.equal(value.installedProviderVersion, '0.2.0');
  assert.equal(value.manifestMatches, false);
  assert.deepEqual(value.missing, []);
  assert.deepEqual(value.drifted, []);
  assert.deepEqual(value.manifestDrift, []);
  assert.deepEqual(snapshot(f.installDir), before);
});

test('installed payload audit ignores semantically irrelevant manifest key order', t => {
  const f = fixture(t);
  install(f, f.current);
  const manifestFile = path.join(f.installDir, 'payload-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  const reordered = {
    files: manifest.files.map(record => ({ sha256: record.sha256, path: record.path, bytes: record.bytes })),
    provider: { version: manifest.provider.version, name: manifest.provider.name },
    version: manifest.version,
    format: manifest.format,
  };
  fs.writeFileSync(manifestFile, JSON.stringify(reordered) + '\n');
  const before = snapshot(f.installDir);
  const result = run(f);
  assert.equal(result.status, 0, result.stderr);
  const value = JSON.parse(result.stdout);
  assert.equal(value.status, 'current');
  assert.equal(value.manifestMatches, true);
  assert.deepEqual(snapshot(f.installDir), before);
});

test('installed payload audit separates missing, drifted, extra and manifest drift', t => {
  const f = fixture(t);
  const removed = f.current.slice(0, -2);
  const drifted = removed.map(([name, bytes], index) => index === 3 ? [name, Buffer.from('changed')] : [name, bytes]);
  install(f, drifted, { extra: [['unexpected.mjs', Buffer.from('extra')]] });
  fs.writeFileSync(path.join(f.installDir, 'app', drifted[5][0]), Buffer.from('manifest-only-drift'));
  const before = snapshot(f.installDir);
  const result = run(f);
  assert.equal(result.status, 2, result.stderr);
  const value = JSON.parse(result.stdout);
  assert.equal(value.ok, true);
  assert.equal(value.status, 'upgrade-required');
  assert.deepEqual(value.missing, f.current.slice(-2).map(([name]) => name));
  assert.deepEqual(value.drifted, [drifted[3][0], drifted[5][0]]);
  assert.deepEqual(value.extra, ['unexpected.mjs']);
  assert.deepEqual(value.manifestDrift, [drifted[3][0], drifted[5][0]]);
  assert.equal(value.manifestMatches, false);
  assert.deepEqual(snapshot(f.installDir), before);
});

test('installed payload audit defaults to its own built bootstrap package', t => {
  const f = fixture(t);
  const bootstrap = path.join(f.root, 'default-bootstrap');
  buildPackage(bootstrap);
  const files = RUNTIME_FILES.map(name => [name, fs.readFileSync(path.join(bootstrap, 'payload', name))]);
  install(f, files);
  const before = snapshot(f.installDir);
  const result = spawnSync(process.execPath, [path.join(bootstrap, 'bin.mjs'), 'payload-audit', '--install-dir', f.installDir], {
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
    shell: false,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).status, 'current');
  assert.deepEqual(snapshot(f.installDir), before);
});

test('packaged bin payload-audit command preserves read-only exit codes', t => {
  const f = fixture(t);
  install(f, f.current);
  const bin = path.join(repo, 'native', 'bootstrap', 'bin.mjs');
  const args = [bin, 'payload-audit', '--install-dir', f.installDir, '--package-root', f.packageRoot];
  const before = snapshot(f.installDir);
  const current = spawnSync(process.execPath, args, {encoding:'utf8',timeout:10000,windowsHide:true,shell:false});
  assert.equal(current.status, 0, current.stderr);
  assert.equal(JSON.parse(current.stdout).status, 'current');
  fs.unlinkSync(path.join(f.installDir, 'app', RUNTIME_FILES[0]));
  const beforeDrift = snapshot(f.installDir);
  const drifted = spawnSync(process.execPath, args, {encoding:'utf8',timeout:10000,windowsHide:true,shell:false});
  assert.equal(drifted.status, 2, drifted.stderr);
  assert.equal(JSON.parse(drifted.stdout).status, 'upgrade-required');
  assert.deepEqual(snapshot(f.installDir), beforeDrift);
  for (const name of ['official-runtime.json', 'official-runtime-startup.json']) {
    const marker = path.join(f.installDir, name);
    fs.writeFileSync(marker, 'opaque');
    const beforeProtected = snapshot(f.installDir);
    const check = spawnSync(process.execPath, args, {encoding:'utf8',timeout:10000,windowsHide:true});
    assert.equal(check.status, 2);
    const parsed = parsePayloadAuditResult(check.stdout);
    assert.equal(parsed.status, 'replacement-blocked');
    assert.doesNotMatch(renderPayloadAuditResult(parsed), /guided-browser-replace/);
    assert.deepEqual(snapshot(f.installDir), beforeProtected);
    fs.unlinkSync(marker);
  }
});

test('installed payload audit rejects overlapping roots in either direction', t => {
  const f = fixture(t);
  install(f, f.current);
  const nestedInstall = path.join(f.packageRoot, 'installed');
  fs.mkdirSync(nestedInstall);
  const before = snapshot(f.root);
  const result = spawnSync(process.execPath, [script, '--install-dir', nestedInstall, '--package-root', f.packageRoot], {
    encoding: 'utf8', timeout: 10000, windowsHide: true, shell: false,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { ok: false, status: 'invalid', error: 'invalid_arguments' });
  assert.deepEqual(snapshot(f.root), before);
});

test('installed payload audit fails closed on malformed installed metadata', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.installDir, 'payload-manifest.json'), '{not-json}\n');
  const before = snapshot(f.installDir);
  const result = run(f);
  assert.equal(result.status, 1);
  const value = JSON.parse(result.stdout);
  assert.equal(value.ok, false);
  assert.equal(value.status, 'invalid');
  assert.equal(value.error, 'installed_manifest_invalid');
  assert.equal(JSON.stringify(value).includes(f.installDir), false);
  assert.deepEqual(snapshot(f.installDir), before);
});

test('installed payload audit rejects an incomplete source package without reading installed code', t => {
  const f = fixture(t);
  install(f, f.current);
  fs.unlinkSync(path.join(f.packageRoot, 'payload', RUNTIME_FILES[0]));
  const before = snapshot(f.installDir);
  const result = run(f);
  assert.equal(result.status, 1);
  const value = JSON.parse(result.stdout);
  assert.equal(value.ok, false);
  assert.equal(value.status, 'invalid');
  assert.equal(value.error, 'source_payload_invalid');
  assert.deepEqual(snapshot(f.installDir), before);
});
