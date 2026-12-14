import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeFileSha256, CORE_RELEASE_ENTRYPOINT_FILES, inspectReleaseLabels, readReleasePointer,
  REQUIRED_RELEASE_FILES, verifyImmutableReleaseDir } from '../bridge/release-manager.mjs';

const args = process.argv.slice(2);
const compare = args.includes('--compare-source');
const dirs = args.filter(arg => arg !== '--compare-source');
if (dirs.length > 1 || dirs[0]?.startsWith('--')) {
  console.error('Usage: check-installed-bridge-labels.mjs [installDir] [--compare-source]');
  process.exit(2);
}

function inspect(root, slot) {
  const record = readReleasePointer(root, slot + '-release.json');
  if (!record.valid) return { state: record.exists ? 'InvalidPointer' : 'Missing' };
  const p = record.pointer;
  const verified = verifyImmutableReleaseDir(root, p.releaseId, {
    expectedManifestSha256: p.manifestSha256,
    requiredFiles: CORE_RELEASE_ENTRYPOINT_FILES,
  });
  if (!verified.ok) return { state: 'Unverified', error: verified.error };
  const labels = inspectReleaseLabels(verified, p.version);
  if (!compare) return labels;
  const result = {...labels, declaresReadOnly:verified.manifest.workspacePolicyVersion === 1};
  if (slot === 'current') {
    const source = fileURLToPath(new URL('../', import.meta.url));
    try {
      result.differentFiles = REQUIRED_RELEASE_FILES.filter(file =>
        computeFileSha256(path.join(source, file)) !== verified.manifest.files[file]);
      result.source = result.differentFiles.length ? 'Different' : 'Match';
    } catch { result.source = 'Unavailable'; }
  }
  return result;
}

const root = dirs[0] || path.join(process.env.LOCALAPPDATA, 'AgentContinueBridge');
const report = {};
for (const slot of ['current', 'previous']) {
  try { report[slot] = inspect(root, slot); }
  catch { report[slot] = { state: 'Unverified' }; }
}
console.log(JSON.stringify(report));
if (report.current.state !== 'LabelsMatch' || !['Missing', 'LabelsMatch'].includes(report.previous.state) ||
    (compare && (report.current.source !== 'Match' || !report.current.declaresReadOnly ||
      (report.previous.state !== 'Missing' && !report.previous.declaresReadOnly)))) {
  process.exitCode = 1;
}
