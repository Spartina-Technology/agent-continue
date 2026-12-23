import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import * as releaseManager from './release-manager.mjs';

const {
  CURRENT_RELEASE_FILENAME,
  PREVIOUS_RELEASE_FILENAME,
  REQUIRED_BRIDGE_FILES,
  acquireSingleInstanceFence,
  activateImmutableRelease,
  readReleasePointer,
  resolveActiveRelease,
  stageImmutableRelease,
  verifyImmutableReleaseDir,
} = releaseManager;

const POLICY = Object.freeze({
  stateSchemaVersion: 1,
  autoUpdateAllowMajor: false,
  requiresInstallerUpgrade: false,
});
const POLICY_FILE = 'release-policy.json';
const POLICY_PATH = 'bridge/release-policy.json';
const JOURNAL_FILE = 'upgrade-transaction.json';

function tempDir(t, prefix = 'ac-release-transaction-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeSource(root, version, options = {}) {
  const bridgeDir = path.join(root, 'bridge');
  const mcpPath = path.join(root, 'native', 'desktop-commander', 'windows-full-mcp.mjs');
  fs.mkdirSync(bridgeDir, { recursive: true });
  fs.mkdirSync(path.dirname(mcpPath), { recursive: true });
  for (const file of new Set([...REQUIRED_BRIDGE_FILES, POLICY_FILE])) {
    const target = path.join(bridgeDir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `// ${file}\n`);
  }
  fs.writeFileSync(path.join(bridgeDir, 'streamable-http-server.mjs'),
    `const BRIDGE_VERSION = '${options.bridgeVersion ?? version}';\n`
    + (options.duplicateBridgeLabel ? `const BRIDGE_VERSION = '${version}';\n` : ''));
  fs.writeFileSync(path.join(bridgeDir, 'windows-bridge-cli.mjs'),
    'export const WORKSPACE_READ_ONLY_V1 = true;\n');
  fs.writeFileSync(mcpPath,
    `export const SERVER_VERSION = '${options.mcpVersion ?? version}';\n`
    + 'export const WORKSPACE_READ_ONLY_V1 = true;\n');
  fs.writeFileSync(path.join(bridgeDir, POLICY_FILE), JSON.stringify(options.policy ?? POLICY, null, 2) + '\n');
  return { bridgeDir, mcpPath };
}

function stage(installDir, source, version, extra = {}) {
  return stageImmutableRelease({
    installDir,
    sourceBridgeDir: source.bridgeDir,
    sourceMcpPath: source.mcpPath,
    version,
    ...extra,
  });
}

function pointerFor(installDir, filename = CURRENT_RELEASE_FILENAME) {
  return readReleasePointer(installDir, filename).pointer;
}

function journalTransaction({ priorPointer, priorPreviousPointer = null, candidatePointer, phase = 'preparing', generation = 1 }) {
  const now = '2026-12-23T00:00:00.000Z';
  return {
    schemaVersion: 1,
    generation,
    phase,
    priorPointer,
    priorPreviousPointer,
    candidateReleaseId: candidatePointer.releaseId,
    candidatePointer,
    createdAt: now,
    updatedAt: now,
  };
}

function fakeChild(pid, installDir) {
  return {
    pid,
    connected: true,
    exitCode: null,
    spawnargs: [process.execPath, path.join(installDir, 'launcher', 'bridge-launcher.mjs'), 'start'],
  };
}

async function assertInstallFenceHeld(installDir) {
  const fence = await acquireSingleInstanceFence({ dataDir: installDir, scope: 'install' });
  assert.equal(fence.acquired, false);
  assert.equal(fence.reason, 'already_running');
}

test('release policy is exact and required for staging', t => {
  const policyPath = fileURLToPath(new URL('./release-policy.json', import.meta.url));
  assert.deepEqual(JSON.parse(fs.readFileSync(policyPath, 'utf8')), POLICY);
  assert.ok(REQUIRED_BRIDGE_FILES.includes(POLICY_FILE));
  const root = tempDir(t);
  const source = makeSource(path.join(root, 'src'), '5.22.0');
  const installDir = path.join(root, 'install');
  const staged = stage(installDir, source, '5.22.0');
  assert.equal(staged.manifest.stateSchemaVersion, 1);
  assert.equal(staged.manifest.autoUpdateAllowMajor, false);
  assert.equal(staged.manifest.requiresInstallerUpgrade, false);
  assert.equal(staged.manifest.releasePolicySha256,
    crypto.createHash('sha256').update(fs.readFileSync(path.join(source.bridgeDir, POLICY_FILE))).digest('hex'));
  assert.equal(staged.manifest.files[POLICY_PATH], staged.manifest.releasePolicySha256);
  assert.equal(Object.hasOwn(staged.manifest, 'createdAt'), false);
});

test('staging rejects missing, unknown, and incorrectly typed release policy fields', t => {
  const root = tempDir(t);
  const installDir = path.join(root, 'install');
  const invalidPolicies = [
    null,
    { ...POLICY, extra: true },
    { stateSchemaVersion: 1, autoUpdateAllowMajor: false },
    { ...POLICY, stateSchemaVersion: '1' },
    { ...POLICY, autoUpdateAllowMajor: 0 },
  ];
  for (const [index, policy] of invalidPolicies.entries()) {
    const source = makeSource(path.join(root, `src-${index}`), '5.22.0');
    if (policy === null) fs.unlinkSync(path.join(source.bridgeDir, POLICY_FILE));
    else fs.writeFileSync(path.join(source.bridgeDir, POLICY_FILE), JSON.stringify(policy));
    assert.throws(() => stage(installDir, source, '5.22.0'), /BRIDGE_STAGE_POLICY_INVALID|BRIDGE_STAGE_SOURCE_MISSING/);
  }
});

test('new manifests are strict while legacy 5.x manifests receive safe defaults', t => {
  const root = tempDir(t);
  const installDir = path.join(root, 'install');
  const source = makeSource(path.join(root, 'src'), '5.22.0');
  const staged = stage(installDir, source, '5.22.0');
  const manifestPath = path.join(staged.releaseDir, 'release-manifest.json');
  const original = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  const unknown = { ...original, unexpected: true };
  fs.writeFileSync(manifestPath, JSON.stringify(unknown));
  assert.equal(verifyImmutableReleaseDir(installDir, staged.releaseId).error, 'manifest_invalid');

  const incomplete = { ...original };
  delete incomplete.autoUpdateAllowMajor;
  fs.writeFileSync(manifestPath, JSON.stringify(incomplete));
  assert.equal(verifyImmutableReleaseDir(installDir, staged.releaseId).error, 'manifest_invalid');

  const wrongHash = { ...original, releasePolicySha256: 'a'.repeat(64) };
  fs.writeFileSync(manifestPath, JSON.stringify(wrongHash));
  assert.equal(verifyImmutableReleaseDir(installDir, staged.releaseId).error, 'manifest_policy_hash_mismatch');

  const legacy = { ...original, createdAt: '2026-12-01T00:00:00.000Z' };
  for (const key of ['stateSchemaVersion', 'autoUpdateAllowMajor', 'requiresInstallerUpgrade', 'releasePolicySha256']) {
    delete legacy[key];
  }
  fs.writeFileSync(manifestPath, JSON.stringify(legacy));
  const verifiedLegacy = verifyImmutableReleaseDir(installDir, staged.releaseId);
  assert.equal(verifiedLegacy.ok, true);
  assert.equal(verifiedLegacy.manifest.stateSchemaVersion, 1);
  assert.equal(verifiedLegacy.manifest.autoUpdateAllowMajor, false);
  assert.equal(verifiedLegacy.manifest.requiresInstallerUpgrade, false);
  assert.equal(verifiedLegacy.manifest.releasePolicySha256, '');
});

test('installed version comes from the verified manifest and matching unique labels', async t => {
  const root = tempDir(t);
  const installDir = path.join(root, 'install');
  const source = makeSource(path.join(root, 'src'), '5.22.1');
  const staged = stage(installDir, source, '5.22.1');
  assert.equal((await activateImmutableRelease({ installDir, releaseId: staged.releaseId })).ok, true);
  const active = resolveActiveRelease({ installDir, allowLegacyFallback: false });
  assert.equal(active.ok, true);
  assert.equal(active.version, '5.22.1');
  assert.equal(active.manifest.version, '5.22.1');

  const pointerPath = path.join(installDir, CURRENT_RELEASE_FILENAME);
  const pointer = JSON.parse(fs.readFileSync(pointerPath, 'utf8'));
  pointer.version = '5.22.0';
  fs.writeFileSync(pointerPath, JSON.stringify(pointer));
  const mismatched = resolveActiveRelease({ installDir, allowLegacyFallback: false });
  assert.equal(mismatched.ok, false);
  assert.match(mismatched.error, /pointer_version_mismatch|release_invalid/);
});

test('installed version resolution fails closed on duplicate or mismatched Bridge labels', async t => {
  for (const options of [{ duplicateBridgeLabel: true }, { mcpVersion: '5.22.2' }]) {
    const root = tempDir(t);
    const installDir = path.join(root, 'install');
    const source = makeSource(path.join(root, 'src'), '5.22.1', options);
    const staged = stage(installDir, source, '5.22.1');
    assert.equal((await activateImmutableRelease({ installDir, releaseId: staged.releaseId })).ok, true);
    const active = resolveActiveRelease({ installDir, allowLegacyFallback: false });
    assert.equal(active.ok, false);
    assert.match(active.error, /label|release_invalid/);
  }
});

test('upgrade journal writes are atomic, validated, CAS-protected, and clearable', async t => {
  const root = tempDir(t);
  const installDir = path.join(root, 'install');
  const source = makeSource(path.join(root, 'src'), '5.22.0');
  const staged = stage(installDir, source, '5.22.0');
  await activateImmutableRelease({ installDir, releaseId: staged.releaseId });
  const priorPointer = pointerFor(installDir);
  const candidatePointer = {
    ...priorPointer,
    releaseId: '5.23.0-aaaaaaaaaaaa',
    version: '5.23.0',
    relativeRoot: 'releases/5.23.0-aaaaaaaaaaaa',
  };
  const transaction = journalTransaction({ priorPointer, candidatePointer });

  assert.equal((await releaseManager.readUpgradeTransaction({ installDir })).exists, false);
  await releaseManager.writeUpgradeTransaction({ installDir, transaction, expectedTransaction: null });
  const read = await releaseManager.readUpgradeTransaction({ installDir });
  assert.equal(read.valid, true);
  assert.equal(read.transaction.phase, 'preparing');
  const published = { ...transaction, phase: 'published' };
  await releaseManager.writeUpgradeTransaction({ installDir, transaction: published, expectedTransaction: read.transaction });
  await assert.rejects(
    releaseManager.writeUpgradeTransaction({
      installDir,
      transaction: { ...published, phase: 'authenticated' },
      expectedTransaction: transaction,
    }),
    /BRIDGE_UPGRADE_TRANSACTION_STALE/,
  );
  const cleared = await releaseManager.clearUpgradeTransaction({ installDir, expectedTransaction: published });
  assert.equal(cleared.ok, true);
  assert.equal((await releaseManager.readUpgradeTransaction({ installDir })).exists, false);
});

test('startup recovery clears a committed journal without changing pointers', async t => {
  const root = tempDir(t);
  const installDir = path.join(root, 'install');
  const source = makeSource(path.join(root, 'src'), '5.22.0');
  const staged = stage(installDir, source, '5.22.0');
  await activateImmutableRelease({ installDir, releaseId: staged.releaseId });
  const pointer = pointerFor(installDir);
  await releaseManager.writeUpgradeTransaction({
    installDir,
    transaction: journalTransaction({ priorPointer: pointer, candidatePointer: pointer, phase: 'committed' }),
    expectedTransaction: null,
  });
  const recovered = await releaseManager.recoverInterruptedUpgrade({ installDir });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.state, 'committed');
  assert.equal(pointerFor(installDir).releaseId, staged.releaseId);
  assert.equal((await releaseManager.readUpgradeTransaction({ installDir })).exists, false);
});

test('startup recovery restores both prior pointers and deletes an originally-absent previous pointer', async t => {
  const root = tempDir(t);
  const installDir = path.join(root, 'install');
  const sourceV1 = makeSource(path.join(root, 'src-v1'), '5.22.0');
  const v1 = stage(installDir, sourceV1, '5.22.0');
  await activateImmutableRelease({ installDir, releaseId: v1.releaseId });
  const priorPointer = pointerFor(installDir);
  const sourceV2 = makeSource(path.join(root, 'src-v2'), '5.23.0');
  const v2 = stage(installDir, sourceV2, '5.23.0');
  await activateImmutableRelease({ installDir, releaseId: v2.releaseId });
  const candidatePointer = pointerFor(installDir);
  fs.unlinkSync(path.join(installDir, PREVIOUS_RELEASE_FILENAME));
  await releaseManager.writeUpgradeTransaction({
    installDir,
    transaction: journalTransaction({ priorPointer, candidatePointer, phase: 'published' }),
    expectedTransaction: null,
  });

  const recovered = await releaseManager.recoverInterruptedUpgrade({ installDir });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.state, 'rolled-back');
  assert.equal(pointerFor(installDir).releaseId, v1.releaseId);
  assert.equal(readReleasePointer(installDir, PREVIOUS_RELEASE_FILENAME).exists, false);
  assert.equal((await releaseManager.readUpgradeTransaction({ installDir })).exists, false);
});

test('startup recovery fails closed without rewriting pointers when prior state is unverifiable', async t => {
  const root = tempDir(t);
  const installDir = path.join(root, 'install');
  const sourceV1 = makeSource(path.join(root, 'src-v1'), '5.22.0');
  const v1 = stage(installDir, sourceV1, '5.22.0');
  await activateImmutableRelease({ installDir, releaseId: v1.releaseId });
  const priorPointer = pointerFor(installDir);
  const sourceV2 = makeSource(path.join(root, 'src-v2'), '5.23.0');
  const v2 = stage(installDir, sourceV2, '5.23.0');
  await activateImmutableRelease({ installDir, releaseId: v2.releaseId });
  const candidatePointer = pointerFor(installDir);
  fs.appendFileSync(path.join(v1.releaseDir, 'bridge', 'bridge-events.mjs'), '\n// tampered\n');
  await releaseManager.writeUpgradeTransaction({
    installDir,
    transaction: journalTransaction({ priorPointer, candidatePointer, phase: 'candidate-starting' }),
    expectedTransaction: null,
  });

  await assert.rejects(
    releaseManager.recoverInterruptedUpgrade({ installDir }),
    /BRIDGE_UPGRADE_RECOVERY_FAILED/,
  );
  assert.equal(pointerFor(installDir).releaseId, v2.releaseId);
  assert.equal((await releaseManager.readUpgradeTransaction({ installDir })).valid, true);
});

test('supervised activation holds one fence through publication, handoff, readiness, and commit', async t => {
  const root = tempDir(t);
  const installDir = path.join(root, 'install');
  const sourceV1 = makeSource(path.join(root, 'src-v1'), '5.22.0');
  const v1 = stage(installDir, sourceV1, '5.22.0');
  await activateImmutableRelease({ installDir, releaseId: v1.releaseId });
  const sourceV2 = makeSource(path.join(root, 'src-v2'), '5.23.0');
  const v2 = stage(installDir, sourceV2, '5.23.0');
  const child = fakeChild(4242, installDir);
  const candidate = fakeChild(4243, installDir);
  let live = { state: 'Authenticated', pid: child.pid, port: 39140, releaseId: v1.releaseId };
  const binding = { mode: 'local', dataDir: installDir, port: 39140 };
  let callbackArgs;
  let callbackJournal;

  const result = await releaseManager.activateSupervisedRelease({
    installDir,
    releaseId: v2.releaseId,
    child,
    binding,
    observeDaemon: async () => live,
    replaceChild: async args => {
      callbackArgs = args;
      await assertInstallFenceHeld(installDir);
      callbackJournal = await releaseManager.readUpgradeTransaction({ installDir });
      live = { state: 'Authenticated', pid: candidate.pid, port: 39140, releaseId: v2.releaseId };
      return { state: 'started', child: candidate, servingReleaseId: v2.releaseId };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.state, 'started');
  assert.equal(result.servingReleaseId, v2.releaseId);
  assert.equal(callbackArgs.child, child);
  assert.equal(callbackArgs.installDir, installDir);
  assert.equal(callbackArgs.from, v1.releaseId);
  assert.equal(callbackArgs.to, v2.releaseId);
  assert.equal(callbackArgs.port, 39140);
  assert.equal(callbackArgs.binding, binding);
  assert.equal(typeof callbackArgs.restorePointers, 'function');
  assert.equal(callbackJournal.valid, true);
  assert.equal(callbackJournal.transaction.phase, 'candidate-starting');
  assert.equal(pointerFor(installDir).releaseId, v2.releaseId);
  assert.equal(pointerFor(installDir, PREVIOUS_RELEASE_FILENAME).releaseId, v1.releaseId);
  const journal = await releaseManager.readUpgradeTransaction({ installDir });
  assert.equal(journal.transaction.phase, 'committed');
  const fence = await acquireSingleInstanceFence({ dataDir: installDir, scope: 'install' });
  assert.equal(fence.acquired, true);
  await fence.release();
});

for (const state of ['busy', 'refused']) {
  test(`supervised ${state} restores the verified prior pair under the same fence`, async t => {
    const root = tempDir(t);
    const installDir = path.join(root, 'install');
    const sourceV1 = makeSource(path.join(root, 'src-v1'), '5.22.0');
    const v1 = stage(installDir, sourceV1, '5.22.0');
    await activateImmutableRelease({ installDir, releaseId: v1.releaseId });
    const sourceV2 = makeSource(path.join(root, 'src-v2'), '5.23.0');
    const v2 = stage(installDir, sourceV2, '5.23.0');
    const child = fakeChild(4242, installDir);
    const live = { state: 'Authenticated', pid: child.pid, port: 39140, releaseId: v1.releaseId };

    const result = await releaseManager.activateSupervisedRelease({
      installDir,
      releaseId: v2.releaseId,
      child,
      observeDaemon: async () => live,
      replaceChild: async ({ restorePointers }) => {
        await assertInstallFenceHeld(installDir);
        await restorePointers();
        return { state };
      },
    });

    assert.equal(result.ok, false);
    assert.equal(result.state, state);
    assert.equal(result.servingReleaseId, v1.releaseId);
    assert.equal(pointerFor(installDir).releaseId, v1.releaseId);
    assert.equal(readReleasePointer(installDir, PREVIOUS_RELEASE_FILENAME).exists, false);
    assert.equal((await releaseManager.readUpgradeTransaction({ installDir })).transaction.phase, 'rolled-back');
  });
}

test('supervised recovered handoff authenticates the prior release before journaling rollback', async t => {
  const root = tempDir(t);
  const installDir = path.join(root, 'install');
  const sourceV1 = makeSource(path.join(root, 'src-v1'), '5.22.0');
  const v1 = stage(installDir, sourceV1, '5.22.0');
  await activateImmutableRelease({ installDir, releaseId: v1.releaseId });
  const sourceV2 = makeSource(path.join(root, 'src-v2'), '5.23.0');
  const v2 = stage(installDir, sourceV2, '5.23.0');
  const child = fakeChild(4242, installDir);
  const recoveredChild = fakeChild(4244, installDir);
  let live = { state: 'Authenticated', pid: child.pid, port: 39140, releaseId: v1.releaseId };

  const result = await releaseManager.activateSupervisedRelease({
    installDir,
    releaseId: v2.releaseId,
    child,
    observeDaemon: async () => live,
    replaceChild: async ({ restorePointers }) => {
      await restorePointers();
      live = { state: 'Authenticated', pid: recoveredChild.pid, port: 39140, releaseId: v1.releaseId };
      return { state: 'recovered', child: recoveredChild, servingReleaseId: v1.releaseId };
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.state, 'recovered');
  assert.equal(result.servingReleaseId, v1.releaseId);
  assert.equal(pointerFor(installDir).releaseId, v1.releaseId);
  assert.equal((await releaseManager.readUpgradeTransaction({ installDir })).transaction.phase, 'rolled-back');
});

test('supervised activation never commits a started child with mismatched final identity', async t => {
  const root = tempDir(t);
  const installDir = path.join(root, 'install');
  const sourceV1 = makeSource(path.join(root, 'src-v1'), '5.22.0');
  const v1 = stage(installDir, sourceV1, '5.22.0');
  await activateImmutableRelease({ installDir, releaseId: v1.releaseId });
  const sourceV2 = makeSource(path.join(root, 'src-v2'), '5.23.0');
  const v2 = stage(installDir, sourceV2, '5.23.0');
  const child = fakeChild(4242, installDir);
  const candidate = fakeChild(4243, installDir);
  let live = { state: 'Authenticated', pid: child.pid, port: 39140, releaseId: v1.releaseId };

  const result = await releaseManager.activateSupervisedRelease({
    installDir,
    releaseId: v2.releaseId,
    child,
    observeDaemon: async () => live,
    replaceChild: async () => {
      live = { state: 'Authenticated', pid: candidate.pid, port: 39140, releaseId: v1.releaseId };
      return { state: 'started', child: candidate, servingReleaseId: v2.releaseId };
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.state, 'failed');
  assert.equal(result.recoveryRequired, true);
  assert.notEqual((await releaseManager.readUpgradeTransaction({ installDir })).transaction.phase, 'committed');
});

test('supervised unknown keeps a live authenticated old child and otherwise requires recovery', async t => {
  for (const oldAlive of [true, false]) {
    const root = tempDir(t);
    const installDir = path.join(root, 'install');
    const sourceV1 = makeSource(path.join(root, 'src-v1'), '5.22.0');
    const v1 = stage(installDir, sourceV1, '5.22.0');
    await activateImmutableRelease({ installDir, releaseId: v1.releaseId });
    const sourceV2 = makeSource(path.join(root, 'src-v2'), '5.23.0');
    const v2 = stage(installDir, sourceV2, '5.23.0');
    const child = fakeChild(4242, installDir);
    let live = { state: 'Authenticated', pid: child.pid, port: 39140, releaseId: v1.releaseId };

    const result = await releaseManager.activateSupervisedRelease({
      installDir,
      releaseId: v2.releaseId,
      child,
      observeDaemon: async () => live,
      replaceChild: async () => {
        if (!oldAlive) {
          child.connected = false;
          child.exitCode = 0;
          live = { state: 'Absent' };
        }
        return { state: 'unknown' };
      },
    });

    assert.equal(result.ok, false);
    assert.equal(result.state, 'unknown');
    if (oldAlive) {
      assert.equal(result.servingReleaseId, v1.releaseId);
      assert.equal(pointerFor(installDir).releaseId, v1.releaseId);
      assert.equal((await releaseManager.readUpgradeTransaction({ installDir })).transaction.phase, 'rolled-back');
    } else {
      assert.equal(result.recoveryRequired, true);
      assert.notEqual((await releaseManager.readUpgradeTransaction({ installDir })).transaction.phase, 'committed');
    }
  }
});

test('supervised preflight refusal and failed candidate restore pointers without replacing the child', async t => {
  for (const mode of ['preflight', 'failed', 'port-unavailable']) {
    const root = tempDir(t);
    const installDir = path.join(root, 'install');
    const sourceV1 = makeSource(path.join(root, 'src-v1'), '5.22.0');
    const v1 = stage(installDir, sourceV1, '5.22.0');
    await activateImmutableRelease({ installDir, releaseId: v1.releaseId });
    const sourceV2 = makeSource(path.join(root, 'src-v2'), '5.23.0');
    const v2 = stage(installDir, sourceV2, '5.23.0');
    const child = fakeChild(4242, installDir);
    const live = { state: 'Absent' };
    let observations = 0;
    let replacements = 0;

    const result = await releaseManager.activateSupervisedRelease({
      installDir,
      releaseId: v2.releaseId,
      child,
      observeDaemon: async () => ++observations <= 2
        ? { state: 'Authenticated', pid: child.pid, port: 39140, releaseId: v1.releaseId }
        : live,
      preflightCheck: mode === 'preflight' ? () => false : null,
      replaceChild: async () => {
        replacements += 1;
        child.connected = false;
        child.exitCode = 0;
        return { state: mode, child: { ...fakeChild(4243, installDir), connected: false, exitCode: 42 } };
      },
    });

    assert.equal(result.ok, false);
    assert.equal(result.state, mode === 'preflight' ? 'failed' : mode);
    assert.equal(result.recoveryRequired, mode === 'preflight' ? undefined : true);
    assert.equal(pointerFor(installDir).releaseId, v1.releaseId);
    assert.equal(readReleasePointer(installDir, PREVIOUS_RELEASE_FILENAME).exists, false);
    assert.equal(replacements, mode === 'preflight' ? 0 : 1);
    assert.notEqual((await releaseManager.readUpgradeTransaction({ installDir })).transaction.phase, 'committed');
  }
});

test('immutable verification rejects policy bytes that do not match the manifest policy schema', t => {
  const root = tempDir(t);
  const installDir = path.join(root, 'install');
  const source = makeSource(path.join(root, 'src'), '5.22.0');
  const staged = stage(installDir, source, '5.22.0');
  const policyPath = path.join(staged.releaseDir, ...POLICY_PATH.split('/'));
  fs.writeFileSync(policyPath, JSON.stringify({ ...POLICY, unexpected: true }));
  const manifestPath = path.join(staged.releaseDir, 'release-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const policyHash = crypto.createHash('sha256').update(fs.readFileSync(policyPath)).digest('hex');
  manifest.files[POLICY_PATH] = policyHash;
  manifest.releasePolicySha256 = policyHash;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  assert.equal(verifyImmutableReleaseDir(installDir, staged.releaseId).error, 'release_policy_invalid');
});

test('installed resolution rejects a release ID that encodes a different version', t => {
  const root = tempDir(t);
  const installDir = path.join(root, 'install');
  const source = makeSource(path.join(root, 'src'), '5.22.1');
  const staged = stage(installDir, source, '5.22.1');
  const mismatchedId = '5.22.2-aaaaaaaaaaaa';
  const mismatchedDir = path.join(installDir, 'releases', mismatchedId);
  fs.cpSync(staged.releaseDir, mismatchedDir, { recursive: true });
  const manifestPath = path.join(mismatchedDir, 'release-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.releaseId = mismatchedId;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const manifestSha256 = crypto.createHash('sha256').update(fs.readFileSync(manifestPath)).digest('hex');
  fs.writeFileSync(path.join(installDir, CURRENT_RELEASE_FILENAME), JSON.stringify({
    schemaVersion: 1,
    releaseId: mismatchedId,
    version: '5.22.1',
    relativeRoot: `releases/${mismatchedId}`,
    manifestSha256,
  }));
  const active = resolveActiveRelease({ installDir, allowLegacyFallback: false });
  assert.equal(active.ok, false);
  assert.match(active.error, /release_id_version_mismatch/);
});

test('startup recovery rejects a corrupt journal without starting or rewriting state', async t => {
  const root = tempDir(t);
  const installDir = path.join(root, 'install');
  fs.mkdirSync(installDir, { recursive: true });
  fs.writeFileSync(path.join(installDir, JOURNAL_FILE), '{invalid');
  await assert.rejects(
    releaseManager.recoverInterruptedUpgrade({ installDir }),
    /BRIDGE_UPGRADE_RECOVERY_FAILED/,
  );
  assert.equal(fs.readFileSync(path.join(installDir, JOURNAL_FILE), 'utf8'), '{invalid');
});
