import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROVIDER, RUNTIME_FILES } from './payload-layout.mjs';

const defaultPackageRoot = path.dirname(fileURLToPath(import.meta.url));
const runtimeArtifacts = new Set(['device-native-binding.json']);
const fail = code => { const error = new Error(code); error.code = code; throw error; };
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).sort().join('\n') === [...keys].sort().join('\n');
const contains = (parent, child) => {
  const relative = path.relative(parent, child);
  return !relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
};
const overlaps = (first, second) => contains(first, second) || contains(second, first);
const sameEvidence = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
  a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && b.isFile() && !b.isSymbolicLink() && b.nlink === 1n;

// Older Windows Node releases omit the volume ID in path-based stats.
export function payloadFileStat(file) {
  const info = fs.lstatSync(file, { bigint: true });
  if (process.platform !== 'win32' || info.dev !== 0n) return info;
  if (!info.isFile() || info.nlink !== 1n || info.ino === 0n) throw new Error('evidence_unavailable');
  const fd = fs.openSync(file, 'r');
  try {
    const actual = fs.fstatSync(fd, { bigint: true });
    if (actual.dev === 0n || actual.birthtimeNs !== info.birthtimeNs ||
        !sameEvidence({...info, dev:actual.dev}, actual)) throw new Error('evidence_unavailable');
    return actual;
  } finally { fs.closeSync(fd); }
}

function regularEvidence(file, limit) {
  const before = payloadFileStat(file);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size <= 0n || before.size > limit) {
    throw new Error('evidence_unavailable');
  }
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fs.fstatSync(descriptor, { bigint: true });
    if (!sameEvidence(before, opened)) throw new Error('evidence_unavailable');
    const maximum = Number(limit), buffer = Buffer.alloc(maximum + 1);
    let offset = 0;
    while (offset <= maximum) {
      const count = fs.readSync(descriptor, buffer, offset, Math.min(65536, maximum + 1 - offset), null);
      if (!count) break;
      offset += count;
      if (offset > maximum) throw new Error('evidence_unavailable');
    }
    const after = fs.fstatSync(descriptor, { bigint: true });
    if (BigInt(offset) !== before.size || !sameEvidence(before, after) ||
        !sameEvidence(before, payloadFileStat(file))) throw new Error('evidence_unavailable');
    return buffer.subarray(0, offset);
  } finally {
    fs.closeSync(descriptor);
  }
}

export function parsePayloadAuditArguments(args) {
  if (args.length === 1 && args[0] === '--help') return { help: true };
  const flags = new Map();
  for (let index = 0; index < args.length; index++) {
    const flag = args[index], value = args[++index];
    if (!['--install-dir', '--package-root'].includes(flag) || flags.has(flag) ||
        typeof value !== 'string' || !value || value.startsWith('--')) fail('invalid_arguments');
    flags.set(flag, value);
  }
  if (!flags.has('--install-dir')) fail('invalid_arguments');
  const installDir = path.resolve(flags.get('--install-dir'));
  const packageRoot = path.resolve(flags.get('--package-root') ?? defaultPackageRoot);
  if (overlaps(installDir, packageRoot)) fail('invalid_arguments');
  return { installDir, packageRoot };
}

function readJson(file, limit, code) {
  let text, value;
  try { text = regularEvidence(file, limit).toString('utf8'); }
  catch { fail(code); }
  try { value = JSON.parse(text); } catch { fail(code); }
  if (text !== JSON.stringify(value) + '\n') fail(code);
  return value;
}

function validateManifest(value, current) {
  const code = current ? 'source_payload_invalid' : 'installed_manifest_invalid';
  if (!exactKeys(value, ['format', 'version', 'provider', 'files']) ||
      value.format !== 'agent-continue-payload' || value.version !== 1 ||
      !exactKeys(value.provider, ['name', 'version']) || value.provider.name !== PROVIDER.name ||
      typeof value.provider.version !== 'string' ||
      !/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?$/.test(value.provider.version) ||
      current && value.provider.version !== PROVIDER.version || !Array.isArray(value.files) ||
      value.files.length < 1 || value.files.length > 256) fail(code);
  const seen = new Set();
  let total = 0;
  for (const record of value.files) {
    if (!exactKeys(record, ['path', 'bytes', 'sha256']) || typeof record.path !== 'string' ||
        record.path.length > 128 || !/^[A-Za-z0-9@_.+-]+$/.test(record.path) ||
        record.path === '.' || record.path === '..' || seen.has(record.path) ||
        !Number.isInteger(record.bytes) || record.bytes < 0 || record.bytes > 4 * 1024 * 1024 ||
        typeof record.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(record.sha256)) fail(code);
    seen.add(record.path);
    total += record.bytes;
  }
  if (total > 8 * 1024 * 1024) fail(code);
  if (current && JSON.stringify(value.files.map(record => record.path)) !== JSON.stringify(RUNTIME_FILES)) {
    fail(code);
  }
  return value;
}

function directory(file, code) {
  let info;
  try { info = fs.lstatSync(file); } catch { fail(code); }
  if (!info.isDirectory() || info.isSymbolicLink()) fail(code);
}

function sourceManifest(packageRoot) {
  directory(packageRoot, 'source_payload_invalid');
  const manifest = validateManifest(readJson(path.join(packageRoot, 'payload-manifest.json'), 65536,
    'source_payload_invalid'), true);
  const payload = path.join(packageRoot, 'payload');
  directory(payload, 'source_payload_invalid');
  for (const record of manifest.files) {
    let bytes;
    try { bytes = regularEvidence(path.join(payload, record.path), 4 * 1024 * 1024); }
    catch { fail('source_payload_invalid'); }
    if (bytes.length !== record.bytes || sha256(bytes) !== record.sha256) fail('source_payload_invalid');
  }
  return manifest;
}

function manifestSignature(manifest) {
  return JSON.stringify({
    format: manifest.format,
    version: manifest.version,
    provider: { name: manifest.provider.name, version: manifest.provider.version },
    files: [...manifest.files].sort((a, b) => a.path.localeCompare(b.path))
      .map(record => ({ path: record.path, bytes: record.bytes, sha256: record.sha256 })),
  });
}

function audit(installDir, current, includeBaseline = false) {
  let info;
  try { info = fs.lstatSync(installDir); }
  catch (error) {
    if (error.code === 'ENOENT') return { ok: false, status: 'absent', error: 'installation_absent' };
    fail('installed_payload_invalid');
  }
  if (!info.isDirectory() || info.isSymbolicLink()) fail('installed_payload_invalid');
  const installed = validateManifest(readJson(path.join(installDir, 'payload-manifest.json'), 65536,
    'installed_manifest_invalid'), false);
  const app = path.join(installDir, 'app');
  directory(app, 'installed_payload_invalid');
  const actualEntries = fs.readdirSync(app).sort();
  if (actualEntries.length > 256) fail('installed_payload_invalid');
  const actual = new Set(actualEntries);
  const installedRecords = new Map(installed.files.map(record => [record.path, record]));
  const currentRecords = new Map(current.files.map(record => [record.path, record]));
  const missing = [], drifted = [], manifestDrift = [];
  let matchesInstalled = true;
  for (const record of current.files) {
    const installedRecord = installedRecords.get(record.path);
    if (!installedRecord) {
      missing.push(record.path);
      continue;
    }
    if (installedRecord.bytes !== record.bytes || installedRecord.sha256 !== record.sha256) {
      manifestDrift.push(record.path);
    }
    let bytes;
    try { bytes = regularEvidence(path.join(app, record.path), 4 * 1024 * 1024); }
    catch {
      missing.push(record.path);
      manifestDrift.push(record.path);
      continue;
    }
    const digest = sha256(bytes);
    if (bytes.length !== record.bytes || digest !== record.sha256) drifted.push(record.path);
    if (bytes.length !== installedRecord.bytes || digest !== installedRecord.sha256) {
      matchesInstalled = false;
      manifestDrift.push(record.path);
    }
  }
  const extra = [...new Set([...actualEntries, ...installedRecords.keys()])]
    .filter(name => !currentRecords.has(name) && !runtimeArtifacts.has(name)).sort();
  const unique = values => [...new Set(values)].sort();
  const result = {
    ok: true,
    status: 'current',
    currentFiles: current.files.length,
    installedFiles: installed.files.length,
    installedProviderVersion: installed.provider.version,
    missing: unique(missing),
    drifted: unique(drifted),
    extra,
    manifestDrift: unique(manifestDrift),
    manifestMatches: manifestSignature(installed) === manifestSignature(current),
  };
  // Consistency with the local manifest is not proof of publisher authenticity.
  if (includeBaseline) result.installedFilesMatchManifest = matchesInstalled &&
    !missing.length && !extra.length && installedRecords.size === currentRecords.size;
  if (!result.manifestMatches || result.missing.length || result.drifted.length ||
      result.extra.length || result.manifestDrift.length) result.status = 'upgrade-required';
  return result;
}

export function runPayloadAudit(args, { includeBaseline = false, checkReplacement = false } = {}) {
  const options = parsePayloadAuditArguments(args);
  if (options.help) return { ok: true, usage: 'payload-audit --install-dir <directory> [--package-root <directory>]',
    exitCodes: { current: 0, 'upgrade-required': 2, invalid: 1 } };
  const result = audit(options.installDir, sourceManifest(options.packageRoot), includeBaseline);
  if (checkReplacement && result.status === 'upgrade-required') {
    // Match the installer's veto without opening either configuration file.
    const guarded = ['official-runtime.json', 'official-runtime-startup.json'].some(name => {
      try { fs.lstatSync(path.join(options.installDir, name)); return true; }
      catch (error) { return error.code !== 'ENOENT'; }
    });
    if (guarded) result.replacementBlocked = 'existing_install_connection_state';
  }
  return result;
}

const startupFiles = new Set(['official-startup-maintenance.mjs', 'official-startup-runtime.mjs', 'runtime-diagnostics.mjs']);
const startupScope = { files: startupFiles, format: 'agent-continue-startup-payload-handoff' };
const nativePair = { files: new Set(['runtime-diagnostics.mjs', 'windows-full-mcp.mjs']),
  format: 'agent-continue-native-pair-handoff' };
const payloadManifestName = 'payload-manifest.json';

function canonicalEvidenceDirectory(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) fail('invalid_arguments');
  const specified = path.resolve(value), observed = fs.realpathSync.native(specified);
  const same = process.platform === 'win32' ? specified.toLowerCase() === observed.toLowerCase() : specified === observed;
  if (!same) fail('invalid_evidence_directory');
  directory(observed, 'invalid_evidence_directory');
  return observed;
}

function payloadDifference(previous, candidate, scope) {
  if (previous.provider.version !== candidate.provider.version ||
      [previous, candidate].some(manifest => JSON.stringify(manifest.files.map(record => record.path)) !== JSON.stringify(RUNTIME_FILES))) {
    fail('payload_update_out_of_scope');
  }
  const names = candidate.files.filter((file, index) => file.sha256 !== previous.files[index].sha256 ||
    file.bytes !== previous.files[index].bytes).map(file => file.path);
  if (names.some(name => !scope.files.has(name)) ||
      (scope === nativePair && names.length && names.length !== scope.files.size)) fail('payload_update_out_of_scope');
  return names;
}

export const readStartupPayloadHandoff = readHandoff.bind(null, startupScope);
export const readNativePairHandoff = readHandoff.bind(null, nativePair);

function readHandoff(scope, handoffDir, expectedReceiptSha256, { rollbackOnly = false } = {}) {
  const root = canonicalEvidenceDirectory(handoffDir);
  const receiptBytes = regularEvidence(path.join(root, 'handoff.json'), 8192);
  if (!/^[a-f0-9]{64}$/.test(expectedReceiptSha256 ?? '') || sha256(receiptBytes) !== expectedReceiptSha256) fail('handoff_receipt_mismatch');
  const receipt = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(receiptBytes));
  if (!exactKeys(receipt, ['format', 'version', 'providerVersion', 'changes', 'installed', 'activated']) ||
      receipt.format !== scope.format || receipt.version !== 1 ||
      (scope === nativePair && receipt.changes?.length !== scope.files.size + 1) ||
      receipt.installed !== false || receipt.activated !== false || !Array.isArray(receipt.changes) ||
      receipt.changes.length < 2 || receipt.changes.length > 4) fail('handoff_receipt_invalid');
  const rows = new Map();
  for (const row of receipt.changes) {
    if (!exactKeys(row, ['name', 'previousSha256', 'candidateSha256']) ||
        (!scope.files.has(row.name) && row.name !== payloadManifestName) || rows.has(row.name) ||
        row.previousSha256 === row.candidateSha256 ||
        [row.previousSha256, row.candidateSha256].some(value => typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value))) {
      fail('handoff_receipt_invalid');
    }
    rows.set(row.name, row);
  }
  if (!rows.has(payloadManifestName)) fail('handoff_receipt_invalid');
  const snapshot = side => {
    const directory = canonicalEvidenceDirectory(path.join(root, side));
    if (JSON.stringify(fs.readdirSync(directory).sort()) !== JSON.stringify([...rows.keys()].sort())) fail('handoff_inventory_invalid');
    const files = new Map();
    for (const [name, row] of rows) {
      const bytes = regularEvidence(path.join(directory, name), name === payloadManifestName ? 65536 : 4 * 1024 * 1024);
      if (sha256(bytes) !== row[side + 'Sha256']) fail('payload_snapshot_changed');
      files.set(name, bytes);
    }
    const manifest = validateManifest(JSON.parse(files.get(payloadManifestName)), side === 'candidate');
    for (const record of manifest.files) {
      if (!files.has(record.path)) continue;
      const bytes = files.get(record.path);
      if (bytes.length !== record.bytes || sha256(bytes) !== record.sha256) fail('payload_snapshot_changed');
    }
    return { manifest, files };
  };
  const previous = snapshot('previous');
  const candidateDigests = new Map([...rows].map(([name, row]) => [name, row.candidateSha256]));
  if (rollbackOnly) {
    if (receipt.providerVersion !== previous.manifest.provider.version ||
        JSON.stringify(previous.manifest.files.map(row => row.path)) !== JSON.stringify(RUNTIME_FILES)) fail('payload_update_out_of_scope');
    return { root, previous, candidateDigests, names: [...rows.keys()].filter(name => name !== payloadManifestName).concat(payloadManifestName) };
  }
  const candidate = snapshot('candidate');
  const changes = payloadDifference(previous.manifest, candidate.manifest, scope);
  if (!changes.length || receipt.providerVersion !== candidate.manifest.provider.version ||
      changes.length + 1 !== rows.size || changes.some(name => !rows.has(name))) fail('payload_update_out_of_scope');
  return { root, previous, candidate, candidateDigests, names: [...changes, payloadManifestName] };
}

export function inspectStartupPayloadGeneration(installDir, material) {
  const root = canonicalEvidenceDirectory(installDir);
  const app = canonicalEvidenceDirectory(path.join(root, 'app'));
  if (overlaps(root, material.root)) fail('invalid_arguments');
  const targets = new Map(), states = Object.create(null);
  const entries = fs.readdirSync(app);
  if (entries.length > 256 || entries.some(name => !RUNTIME_FILES.includes(name) && !runtimeArtifacts.has(name))) {
    fail('installed_baseline_unverified');
  }
  const affected = new Set(material.names);
  for (const file of material.previous.manifest.files) {
    if (affected.has(file.path)) continue;
    const bytes = regularEvidence(path.join(app, file.path), 4 * 1024 * 1024);
    if (bytes.length !== file.bytes || sha256(bytes) !== file.sha256) fail('installed_baseline_unverified');
  }
  for (const name of material.names) {
    const file = path.join(name === payloadManifestName ? root : app, name);
    targets.set(name, file);
    const bytes = regularEvidence(file, name === payloadManifestName ? 65536 : 4 * 1024 * 1024);
    states[name] = bytes.equals(material.previous.files.get(name)) ? 'previous' :
      sha256(bytes) === material.candidateDigests.get(name) ? 'candidate' : 'unexpected';
  }
  return { root, app, targets, states };
}

export const stageStartupPayloadHandoff = stageHandoff.bind(null, startupScope);
export const stageNativePairHandoff = stageHandoff.bind(null, nativePair);

function stageHandoff(scope, { installDir, packageRoot, outputDir } = {}) {
  const installed = canonicalEvidenceDirectory(installDir), source = canonicalEvidenceDirectory(packageRoot);
  if (typeof outputDir !== 'string' || !path.isAbsolute(outputDir)) fail('invalid_arguments');
  const output = path.resolve(outputDir);
  const parent = canonicalEvidenceDirectory(path.dirname(output));
  const destination = path.join(parent, path.basename(output));
  if (overlaps(installed, source) || overlaps(destination, installed) || overlaps(destination, source)) fail('invalid_arguments');
  const manifestName = payloadManifestName;
  const oldFile = path.join(installed, manifestName), newFile = path.join(source, manifestName);
  const previous = validateManifest(readJson(oldFile, 65536, 'installed_manifest_invalid'), false);
  const candidate = sourceManifest(source);
  const changed = payloadDifference(previous, candidate, scope);
  if (audit(installed, previous).status !== 'current') fail('installed_baseline_unverified');
  if (!changed.length) return { ok: true, status: 'already-current', files: 0, installed: false };

  const observed = (file, expected, limit) => {
    const bytes = regularEvidence(file, limit);
    if (bytes.length !== expected.bytes || sha256(bytes) !== expected.sha256) fail('payload_snapshot_changed');
    return bytes;
  };
  const oldManifestBytes = Buffer.from(JSON.stringify(previous) + '\n'), newManifestBytes = Buffer.from(JSON.stringify(candidate) + '\n');
  const [oldFiles, newFiles] = [[previous, installed, 'app', oldFile, oldManifestBytes],
    [candidate, source, 'payload', newFile, newManifestBytes]].map(([manifest, root, folder, file, manifestBytes]) => {
    const snapshots = new Map([[manifestName, observed(file, { bytes: manifestBytes.length, sha256: sha256(manifestBytes) }, 65536)]]);
    const records = new Map(manifest.files.map(row => [row.path, row]));
    for (const name of changed) snapshots.set(name, observed(path.join(root, folder, name), records.get(name), 4 * 1024 * 1024));
    return snapshots;
  });
  if (audit(installed, previous).status !== 'current') fail('payload_snapshot_changed');
  fs.mkdirSync(destination, { mode: 0o700 });
  for (const [side, files] of [['previous', oldFiles], ['candidate', newFiles]]) {
    const folder = path.join(destination, side);
    fs.mkdirSync(folder, { mode: 0o700 });
    for (const [name, bytes] of files) {
      const target = path.join(folder, name);
      fs.writeFileSync(target, bytes, { flag: 'wx', mode: 0o600 });
      observed(target, { bytes: bytes.length, sha256: sha256(bytes) }, 4 * 1024 * 1024);
    }
  }
  const changes = [...newFiles].map(([name, bytes]) => ({ name, previousSha256: sha256(oldFiles.get(name)), candidateSha256: sha256(bytes) }));
  const receipt = { format: scope.format, version: 1, providerVersion: candidate.provider.version,
    changes, installed: false, activated: false };
  fs.writeFileSync(path.join(destination, 'handoff.json'), JSON.stringify(receipt) + '\n', { flag: 'wx', mode: 0o600 });
  return { ok: true, status: 'staged', files: changed.length, installed: false, activated: false };
}

export function main(args = process.argv.slice(2)) {
  let code = 0;
  try {
    const result = runPayloadAudit(args);
    console.log(JSON.stringify(result));
    if (result.status === 'upgrade-required') code = 2;
    if (!result.ok) code = 1;
  } catch (error) {
    const errorCode = typeof error.code === 'string' && /^[a-z_]{1,80}$/.test(error.code)
      ? error.code : 'installed_payload_invalid';
    console.log(JSON.stringify({ ok: false, status: 'invalid', error: errorCode }));
    code = 1;
  }
  process.exitCode = code;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
