import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MIN_SUPPORTED_NODE_VERSION,
  compareSemver,
  detectEnvironment,
  isSupportedNodeVersion,
  parseSemverTuple,
} from '../bridge/one-click-engine.mjs';

function makeStubSpawnSync() {
  return (exe, args = []) => {
    const cmd = String(exe || '').toLowerCase();
    if (cmd.includes('where') || cmd === 'which') {
      return { status: 0, stdout: 'C:\\Windows\\System32\\OpenSSH\\ssh.exe\n', stderr: '' };
    }
    if (cmd.includes('powershell')) {
      const joined = args.join(' ');
      if (joined.includes('PSVersionTable')) {
        return { status: 0, stdout: '5\n', stderr: '' };
      }
      if (joined.includes('Get-ScheduledTask')) {
        return { status: 0, stdout: 'Ready\n', stderr: '' };
      }
    }
    return { status: 1, stdout: '', stderr: '' };
  };
}

test('MIN_SUPPORTED_NODE_VERSION is locked to 22.13.0', () => {
  assert.equal(MIN_SUPPORTED_NODE_VERSION, '22.13.0');
});

test('parseSemverTuple parses valid semver strings and fails closed on invalid inputs', () => {
  assert.deepEqual(parseSemverTuple('20.19.0'), [20, 19, 0]);
  assert.deepEqual(parseSemverTuple('22.12.9'), [22, 12, 9]);
  assert.deepEqual(parseSemverTuple('22.13.0'), [22, 13, 0]);
  assert.deepEqual(parseSemverTuple('22.13.1'), [22, 13, 1]);
  assert.deepEqual(parseSemverTuple('24.0.0'), [24, 0, 0]);
  assert.deepEqual(parseSemverTuple('v22.13.0'), [22, 13, 0]);
  assert.deepEqual(parseSemverTuple('tunnel-client v0.0.22\n'), [0, 0, 22]);

  assert.equal(parseSemverTuple('invalid'), null);
  assert.equal(parseSemverTuple(''), null);
  assert.equal(parseSemverTuple(null), null);
  assert.equal(parseSemverTuple(undefined), null);
  assert.equal(parseSemverTuple('22'), null);
  assert.equal(parseSemverTuple('22.13'), null);
  assert.equal(parseSemverTuple(22130), null);
  assert.equal(parseSemverTuple({}), null);
});

test('isSupportedNodeVersion enforces >= 22.13.0 and fails closed on unparseable versions', () => {
  // Below minimum (including Node 20 and Node 22.12.x)
  assert.equal(isSupportedNodeVersion('20.19.0'), false);
  assert.equal(isSupportedNodeVersion('22.12.9'), false);
  assert.equal(isSupportedNodeVersion('v22.12.9'), false);
  assert.equal(isSupportedNodeVersion('22.0.0'), false);
  assert.equal(isSupportedNodeVersion('22.13.0-rc.1'), false);

  // At and above minimum
  assert.equal(isSupportedNodeVersion('22.13.0'), true);
  assert.equal(isSupportedNodeVersion('v22.13.0'), true);
  assert.equal(isSupportedNodeVersion(' 22.13.0 '), true);
  assert.equal(isSupportedNodeVersion('22.13.0+build.1'), true);
  assert.equal(isSupportedNodeVersion('22.13.1'), true);
  assert.equal(isSupportedNodeVersion('22.13.1-rc.1'), true);
  assert.equal(isSupportedNodeVersion('24.0.0'), true);
  assert.equal(isSupportedNodeVersion('v24.16.0'), true);

  // Fail-closed on unparseable / malformed / non-string inputs (compareSemver returns 0 on unparseable)
  assert.equal(compareSemver('invalid', '22.13.0'), 0);
  assert.equal(isSupportedNodeVersion('invalid'), false);
  assert.equal(isSupportedNodeVersion(''), false);
  assert.equal(isSupportedNodeVersion(null), false);
  assert.equal(isSupportedNodeVersion(undefined), false);
  assert.equal(isSupportedNodeVersion('22.13'), false);
  assert.equal(isSupportedNodeVersion('error: requires 22.13.0'), false);
  assert.equal(isSupportedNodeVersion(22.13), false);
  assert.equal(isSupportedNodeVersion([22, 13, 0]), false);

  // Custom minimum and fail-closed invalid minimum
  assert.equal(isSupportedNodeVersion('22.13.0', '22.13.1'), false);
  assert.equal(isSupportedNodeVersion('22.13.1', '22.13.1'), true);
  assert.equal(isSupportedNodeVersion('24.0.0', 'invalid'), false);
  assert.equal(isSupportedNodeVersion('24.0.0', ''), false);
  assert.equal(isSupportedNodeVersion('24.0.0', null), false);
});

test('detectEnvironment respects options.nodeVersion and applies fail-closed >= 22.13.0 check', () => {
  const cases = [
    ['20.19.0', false],
    ['22.12.9', false],
    ['22.13.0', true],
    ['22.13.1', true],
    ['24.0.0', true],
    ['v22.13.0', true],
    ['invalid', false],
    ['', false],
    [null, false],
  ];

  for (const [nodeVersion, expectedOk] of cases) {
    const res = detectEnvironment({
      platform: 'linux',
      nodeVersion,
      spawnSync: makeStubSpawnSync(),
      env: {},
    });
    assert.equal(res.nodeVersion, nodeVersion, `nodeVersion should echo ${JSON.stringify(nodeVersion)}`);
    assert.equal(res.nodeOk, expectedOk, `nodeOk for ${JSON.stringify(nodeVersion)} should be ${expectedOk}`);
  }

  // Omitting options.nodeVersion falls back to process.versions.node
  const current = detectEnvironment({
    platform: 'linux',
    spawnSync: makeStubSpawnSync(),
    env: {},
  });
  assert.equal(current.nodeVersion, process.versions.node);
  assert.equal(current.nodeOk, isSupportedNodeVersion(process.versions.node, '22.13.0'));
});

test('detectEnvironment on win32 combines fail-closed nodeOk with stubbed PowerShell/SSH/Task checks', () => {
  const okEnv = detectEnvironment({
    platform: 'win32',
    nodeVersion: 'v22.13.0',
    spawnSync: makeStubSpawnSync(),
    env: {},
  });
  assert.equal(okEnv.nodeOk, true);
  assert.equal(okEnv.powershellOk, true);
  assert.equal(okEnv.sshAvailable, true);
  assert.equal(okEnv.scheduledTaskState, 'Ready');

  const badEnv = detectEnvironment({
    platform: 'win32',
    nodeVersion: '22.12.9',
    spawnSync: makeStubSpawnSync(),
    env: {},
  });
  assert.equal(badEnv.nodeOk, false);
  assert.equal(badEnv.powershellOk, true);
  assert.equal(badEnv.sshAvailable, true);
  assert.equal(badEnv.scheduledTaskState, 'Ready');
});

