// Opt-in byte-only rehearsal. Never execute either generation or copy user state.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RUNTIME_FILES } from '../native/bootstrap/payload-layout.mjs';
import { runPayloadAudit } from '../native/bootstrap/payload-audit.mjs';

assert.equal(process.platform, 'win32');
const source = path.join(process.env.LOCALAPPDATA, 'AgentContinue');
const args = process.argv.slice(2);
assert.ok(!args.length || (args.length === 2 && args[0] === '--package-root' && path.isAbsolute(args[1])),
  'Expected --package-root <absolute candidate directory>');
const bundle = args.length ? fs.realpathSync.native(args[1]) : fileURLToPath(new URL('../native/bootstrap/', import.meta.url));
const manifest = 'payload-manifest.json';
const audit = (dir, pkg) => runPayloadAudit(['--install-dir', dir, '--package-root', pkg],
  { includeBaseline: true, checkReplacement: true });
const initial = audit(source, bundle);
assert.equal(initial.installedFilesMatchManifest, true);
assert.equal(initial.status, 'upgrade-required');
assert.ok(initial.drifted.length);
const fingerprints = root => [...RUNTIME_FILES, manifest].map(name => {
  const file = path.join(root, name === manifest ? '' : 'app', name);
  const stat = fs.lstatSync(file);
  assert.ok(stat.isFile() && stat.nlink === 1 && stat.size <= 4 * 1024 * 1024);
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
});
const original = fingerprints(source);
const temp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'ac-rehearsal-'));
const join = (...parts) => path.join(temp, ...parts);
try {
  const previous = join('previous'), copy = join('copy');
  for (const dir of [join('previous', 'payload'), join('copy', 'app')]) {
    fs.mkdirSync(dir, { recursive: true });
    for (const name of RUNTIME_FILES) fs.copyFileSync(path.join(source, 'app', name), path.join(dir, name));
    fs.copyFileSync(path.join(source, manifest), path.join(dir, '..', manifest));
  }
  const markers = ['official-runtime.json', 'official-runtime-startup.json', 'state/example.txt'];
  fs.mkdirSync(join('copy', 'state'));
  for (const name of markers) fs.writeFileSync(join('copy', name), 'fixture:' + name);
  const verifyState = () => {
    for (const name of markers) assert.equal(fs.readFileSync(join('copy', name), 'utf8'), 'fixture:' + name);
  };
  assert.equal(audit(copy, previous).status, 'current');
  assert.deepEqual(fingerprints(copy), original);
  const files = [...initial.drifted, manifest];
  const stage = (pkg, name) => {
    const target = name === manifest ? join('copy', name) : join('copy', 'app', name);
    fs.copyFileSync(path.join(pkg, name === manifest ? '' : 'payload', name), join('pending'));
    fs.renameSync(join('pending'), target);
  };
  for (let stop = 1; stop <= files.length; stop++) {
    for (const name of files.slice(0, stop)) stage(bundle, name);
    const result = audit(copy, bundle);
    if (stop === files.length) assert.equal(result.status, 'current');
    else assert.equal(result.installedFilesMatchManifest, false);
    verifyState();
    // Recover from disk, without assuming the last completed write is known.
    for (const name of files) stage(previous, name);
    assert.equal(audit(copy, previous).status, 'current');
    assert.deepEqual(fingerprints(copy), original);
    verifyState();
  }
  assert.deepEqual(audit(source, bundle), initial);
  assert.deepEqual(fingerprints(source), original);
  console.log(JSON.stringify({ files: RUNTIME_FILES.length, rollbacks: files.length,
    candidateVerified: true, syntheticStatePreserved: true, installedPayloadUnchanged: true }));
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
