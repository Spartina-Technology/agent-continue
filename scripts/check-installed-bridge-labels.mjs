import path from 'node:path';
import { inspectReleaseLabels, readReleasePointer, verifyImmutableReleaseDir } from '../bridge/release-manager.mjs';

function inspect(root, slot) {
  const record = readReleasePointer(root, slot + '-release.json');
  if (!record.valid) return { state: record.exists ? 'InvalidPointer' : 'Missing' };
  const p = record.pointer;
  const verified = verifyImmutableReleaseDir(root, p.releaseId, { expectedManifestSha256: p.manifestSha256 });
  if (!verified.ok) return { state: 'Unverified', error: verified.error };
  return inspectReleaseLabels(verified, p.version);
}

const root = process.argv[2] || path.join(process.env.LOCALAPPDATA, 'AgentContinueBridge');
const report = {};
for (const slot of ['current', 'previous']) {
  try { report[slot] = inspect(root, slot); }
  catch { report[slot] = { state: 'Unverified' }; }
}
console.log(JSON.stringify(report));
if (report.current.state !== 'LabelsMatch' || !['Missing', 'LabelsMatch'].includes(report.previous.state)) {
  process.exitCode = 1;
}
