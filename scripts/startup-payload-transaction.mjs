import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { acquireOfficialRuntimeLock } from '../native/desktop-commander/runtime-diagnostics.mjs';
import { inspectStartupPayloadGeneration, readStartupPayloadHandoff, readNativePairHandoff, payloadFileStat } from '../native/bootstrap/payload-audit.mjs';

const summary = states => {
  const values = new Set(Object.values(states));
  return values.has('unexpected') ? 'unexpected' : values.size === 1 ? [...values][0] : 'mixed';
};
const report = (status, states, changed = 0) => ({ status, files: { ...states }, changed });
const identity = (location, directory) => {
  const info = fs.lstatSync(location, { bigint: true });
  if (info.isSymbolicLink() || info.ino === 0n || (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1n)) {
    throw new Error('transaction_path_unverified');
  }
  return `${info.dev}:${info.ino}`;
};

function writeFlushed(file, bytes) {
  const descriptor = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(descriptor, bytes); fs.fsyncSync(descriptor); }
  finally { fs.closeSync(descriptor); }
}

function localJournal(root, expected, mayCreate, directory) {
  const work = path.join(root, directory);
  let info;
  try { info = fs.lstatSync(work, { bigint: true }); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (!mayCreate) return null;
    fs.mkdirSync(work, { mode: 0o700 });
    info = fs.lstatSync(work, { bigint: true });
  }
  const actual = fs.realpathSync.native(work), samePath = process.platform === 'win32'
    ? actual.toLowerCase() === work.toLowerCase() : actual === work;
  if (!samePath || !info.isDirectory() || info.isSymbolicLink()) throw new Error('invalid_transaction_directory');
  const file = path.join(work, 'intent.json');
  let record;
  try { record = fs.lstatSync(file, { bigint: true }); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (!mayCreate) return null;
    const pending = path.join(work, randomUUID() + '.intent');
    writeFlushed(pending, expected);
    fs.renameSync(pending, file);
    record = fs.lstatSync(file, { bigint: true });
  }
  if (!record.isFile() || record.isSymbolicLink() || record.nlink !== 1n || record.size !== BigInt(expected.length) ||
      fs.readFileSync(file, 'utf8') !== expected) throw new Error('transaction_intent_mismatch');
  return { work, device: info.dev };
}

function acquireMaintenanceOwnership(root) {
  // Serialize stale-owner inspection across maintenance callers. Old runtime
  // versions are still excluded by the caller's external maintenance guard.
  const claim = path.join(root, '.startup-payload-ownership');
  const fd = fs.openSync(claim, 'wx', 0o600);
  const owner = fs.fstatSync(fd, { bigint: true });
  try { return acquireOfficialRuntimeLock(path.join(root, 'official-runtime.json')); }
  finally {
    fs.closeSync(fd);
    try {
      const found = payloadFileStat(claim);
      if (found.isFile() && found.nlink === 1n && found.dev === owner.dev && found.ino === owner.ino &&
          found.birthtimeNs === owner.birthtimeNs) fs.unlinkSync(claim);
    } catch { /* An uncertain claim blocks the next caller. */ }
  }
}

// The caller must hold launch exclusion for the whole operation. The runtime
// lock serializes cooperating writers; it does not stop old browser launchers.
export const maintainStartupPayload = maintainPayload.bind(null, readStartupPayloadHandoff);
export const maintainNativePair = maintainPayload.bind(null, readNativePairHandoff);

function maintainPayload(readHandoff, { installDir, handoffDir, receiptSha256, action = 'inspect',
  verifyLaunchExclusion = () => false, afterReplace = () => {} } = {}) {
  if (!['inspect', 'apply', 'rollback'].includes(action) || typeof verifyLaunchExclusion !== 'function' ||
      typeof afterReplace !== 'function') throw new Error('invalid_transaction_request');
  const material = readHandoff(handoffDir, receiptSha256, { rollbackOnly: action === 'rollback' });
  const inspect = () => inspectStartupPayloadGeneration(installDir, material);
  let observation = inspect();
  if (action === 'inspect') return report(summary(observation.states), observation.states);
  const installation = identity(observation.root, true), appDirectory = identity(observation.app, true);
  const directoriesMatch = snapshot => identity(snapshot.root, true) === installation && identity(snapshot.app, true) === appDirectory;
  if (verifyLaunchExclusion(observation.root) !== true || !directoriesMatch(observation)) {
    return report('launch-exclusion-unverified', observation.states);
  }
  let release;
  try { release = acquireMaintenanceOwnership(observation.root); }
  catch { return report('runtime-busy', observation.states); }
  try {
    observation = inspect();
    const baseline = summary(observation.states);
    if (baseline === 'unexpected' || !directoriesMatch(observation)) return report('unexpected', observation.states);
    const target = action === 'apply' ? 'candidate' : 'previous';
    if (baseline === target) return report('already-' + target, observation.states);
    const expected = JSON.stringify({ format: 'agent-continue-startup-payload-transaction', version: 1,
      receiptSha256, installation }) + '\n';
    const directory = readHandoff === readNativePairHandoff
      ? '.native-pair-' + receiptSha256 : '.startup-payload-transaction';
    const journal = localJournal(observation.root, expected, action === 'apply' && baseline === 'previous', directory);
    if (!journal) return report('transaction-unrecognized', observation.states);
    const journalDirectory = identity(journal.work, true);
    let changed = 0;
    for (const name of material.names) {
      observation = inspect();
      if (summary(observation.states) === 'unexpected' || verifyLaunchExclusion(observation.root) !== true ||
          !directoriesMatch(observation) || identity(journal.work, true) !== journalDirectory) {
        return report('recovery-required', observation.states, changed);
      }
      if (observation.states[name] === target) continue;
      const destination = observation.targets.get(name);
      const originalFile = identity(destination, false);
      if (fs.lstatSync(destination, { bigint: true }).dev !== journal.device) throw new Error('cross_volume_transaction');
      const temporary = path.join(journal.work, randomUUID() + '.stage');
      writeFlushed(temporary, material[target].files.get(name));
      const fresh = inspect();
      if (!directoriesMatch(fresh) || identity(journal.work, true) !== journalDirectory ||
          identity(destination, false) !== originalFile || fresh.states[name] !== observation.states[name] ||
          summary(fresh.states) === 'unexpected') return report('recovery-required', fresh.states, changed);
      try {
        fs.renameSync(temporary, destination);
      } catch (error) {
        // A sharing violation is a stop, not permission to force an overwrite.
        return report('recovery-required', inspect().states, changed);
      }
      changed++;
      afterReplace(name, changed);
    }
    observation = inspect();
    return report(summary(observation.states) === target ? target : 'recovery-required', observation.states, changed);
  } finally { release(); }
}
