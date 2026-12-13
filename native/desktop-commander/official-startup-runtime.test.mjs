import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  OFFICIAL_STARTUP_TASK,
  buildOfficialStartupTask,
  buildOfficialStartupEntry,
  readOfficialStartupRecord,
  writeOfficialStartupRecord,
  writeStartupOperation,
} from './official-startup.mjs';
import { readOfficialStartupStatus, controlOfficialStartup, readOfficialStartupOperation, rebindDisabledOfficialStartup } from './official-startup-runtime.mjs';
import { acquireOfficialRuntimeLock } from './runtime-diagnostics.mjs';

const sid = 'S-1-5-21-100-200-300-1001';
const profileSha256 = 'b'.repeat(64);
const startupKeys = ['enabled', 'task', 'entry', 'mechanism', 'helper', 'profile', 'user'];

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-startup-runtime-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const helperPath = path.join(root, 'official-startup-maintenance.mjs');
  fs.writeFileSync(helperPath, 'SYNTHETIC_HELPER');
  const startupFile = path.join(root, 'AgentContinue', 'official-runtime-startup.json');
  const record = {
    format: 'agent-continue-official-startup', version: 1, enabled: true, taskName: OFFICIAL_STARTUP_TASK,
    nodePath: 'C:\\Program Files\\nodejs\\node.exe', helperPath,
    helperSha256: createHash('sha256').update('SYNTHETIC_HELPER').digest('hex'), userSid: sid, profileSha256,
  };
  const task = { ...buildOfficialStartupTask({ nodePath: record.nodePath, helperPath, userSid: sid }), state: 'Ready' };
  const entry = buildOfficialStartupEntry({ nodePath: record.nodePath, helperPath });
  const observedEntry = { targetPath: entry.targetPath, arguments: entry.arguments,
    workingDirectory: entry.workingDirectory, windowStyle: entry.windowStyle };
  const entryFile = path.join(root, 'Startup', entry.entryName);
  return { root, helperPath, startupFile, record, task, entry, observedEntry, entryFile };
}

function options(f, overrides = {}) {
  return {
    platform: 'win32', env: {}, startupFile: f.startupFile, entryFile: f.entryFile, repairState: path.join(f.root, 'official-runtime.json'),
    helperPath: f.helperPath, nodePath: f.record.nodePath, currentSid: sid, id: 'startup-enable',
    readTask: async () => f.task, readEntry: async () => null, readBinding: () => ({ paused: false, profileSha256 }),
    readTunnel: async () => ({ configuration: 'configured', client: 'stopped', tunnel: 'unreachable', paused: false }),
    executeTask: async () => {}, executeEntry: async () => {}, writeRecord: (file, value) => writeOfficialStartupRecord(file, value),
    ...overrides,
  };
}

test('receipt lookup rereads queued phase after writer exits rather than trusting stale preparation', t => {
  const f = fixture(t);
  const outcomes = new Map([
    ['unchanged', 'not-executed'], ['mutating', 'unknown'], ['finished', 'settled'], ['unreadable', 'unknown'],
  ]);
  const advance = status => {
    const id = 'advance-' + status;
    writeStartupOperation(f.startupFile, 'device-control', id, 'enable', 'preparing');
    const probe = t.mock.method(process, 'kill', (pid, signal) => {
      assert.equal(pid, process.pid);
      assert.equal(signal, 0);
      if (status === 'mutating' || status === 'finished') {
        writeStartupOperation(f.startupFile, 'device-control', id, 'enable', 'in-progress');
      }
      if (status === 'finished') writeStartupOperation(f.startupFile, 'device-control', id, 'enable', 'settled');
      if (status === 'unreadable') {
        const key = createHash('sha256').update(id, 'ascii').digest('hex');
        fs.writeFileSync(path.join(path.dirname(f.startupFile), 'official-startup-operations', key + '.json'), '{');
      }
      throw Object.assign(new Error('synthetic exited writer'), { code: 'ESRCH' });
    });
    try {
      assert.equal(readOfficialStartupOperation(id, 'enable', 'device-control', f.startupFile).status, outcomes.get(status));
    } finally { probe.mock.restore(); }
  };
  for (const status of outcomes.keys()) advance(status);
});

test('startup status is bounded and distinguishes not-configured state', async t => {
  const f = fixture(t);
  const value = await readOfficialStartupStatus(options(f, { readTask: async () => null }));
  assert.deepEqual(value, { enabled: 'not-configured', task: 'not-observed', entry: 'not-observed', mechanism: 'none',
    helper: 'not-observed', profile: 'not-observed', user: 'not-observed' });
  assert.deepEqual(Object.keys(value), startupKeys);
  assert.equal(JSON.stringify(value).includes(f.helperPath), false);
});

test('startup status child processes fit inside the native diagnostic deadline', () => {
  const source = fs.readFileSync(new URL('./official-startup-runtime.mjs', import.meta.url), 'utf8');
  assert.match(source, /windowsHide: true, timeout: 3000/);
  assert.equal((source.match(/timeout: 5000/g) || []).length, 0);
});

test('startup task observation preserves the single-action constraint', () => {
  const source = fs.readFileSync(new URL('./official-startup-runtime.mjs', import.meta.url), 'utf8');
  assert.match(source, /actionCount\s*=\s*\$task\.Actions\.Count/);
  assert.match(source, /Get-ScheduledTask[^\n]+-ErrorAction Stop/);
  assert.match(source, /CmdletizationQuery_NotFound,Get-ScheduledTask/);
  assert.match(source, /\$logon\.Enabled -eq \$true -and \$appliesToPrincipal/);
  assert.match(source, /\$logon\.UserId -eq \$task\.Principal\.UserId/);
});

test('startup mutations do not touch either startup mechanism while the official runtime lock is held', async t => {
  const f = fixture(t);
  writeOfficialStartupRecord(f.startupFile, f.record);
  const io = options(f, {
    executeTask: () => assert.fail('scheduler must not change'),
    executeEntry: () => assert.fail('shortcut must not change'),
    writeRecord: () => assert.fail('saved startup configuration must not change'),
  });
  const release = acquireOfficialRuntimeLock(io.repairState);
  try {
    for (const action of ['enable', 'disable']) {
      const result = await controlOfficialStartup(action, io);
      assert.equal(result.operation.status, 'not-executed');
      assert.deepEqual(readOfficialStartupRecord(f.startupFile), f.record);
    }
  } finally { release(); }
  assert.equal(fs.existsSync(path.join(f.root, 'official-runtime.lock')), false);
});

test('abandoned official runtime lock has one recovery claimant', t => {
  const f = fixture(t), io = options(f), file = path.join(f.root, 'official-runtime.lock');
  fs.writeFileSync(file, JSON.stringify({ format: 'agent-continue-official-lock', version: 1, pid: 12345 }));
  let recoveryChecks = 0;
  const release = acquireOfficialRuntimeLock(io.repairState, pid => {
    assert.equal(pid, 12345);
    recoveryChecks++;
    assert.throws(() => acquireOfficialRuntimeLock(io.repairState, () => {
      assert.fail('contender must not inspect the stale owner with recovery already held');
    }), /official_control_busy/);
    return false;
  });
  try {
    assert.equal(recoveryChecks, 1);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).pid, process.pid);
    assert.equal(fs.existsSync(file + '.recovery'), false);
  } finally { release(); }
  assert.equal(fs.existsSync(file), false);
});

test('startup persists the exact bridge request before mutation and recovers the terminal receipt without replay', async t => {
  const f = fixture(t);
  const id = 'startup-verify-receipt', bridge = 'device-wake';
  let task = null, calls = 0;
  const io = options(f, {
    id, bridge, readTask: async () => task,
    executeTask: async (action, definition) => {
      assert.equal(action, 'register');
      assert.deepEqual(readOfficialStartupOperation(id, 'enable', bridge, f.startupFile),
        { id, action: 'enable', status: 'in-progress' });
      calls++;
      task = { ...definition, state: 'Ready' };
    },
  });
  const result = await controlOfficialStartup('enable', io);
  assert.equal(result.operation.status, 'settled');
  assert.deepEqual(readOfficialStartupOperation(id, 'enable', bridge, f.startupFile), result.operation);
  assert.equal(readOfficialStartupOperation(id, 'disable', bridge, f.startupFile), null);
  assert.equal(readOfficialStartupOperation(id, 'enable', 'device-control', f.startupFile), null);
  assert.equal(readOfficialStartupOperation('unrelated', 'enable', bridge, f.startupFile), null);
  assert.deepEqual((await controlOfficialStartup('enable', io)).operation, result.operation);
  assert.equal((await controlOfficialStartup('disable', io)).operation.status, 'not-executed');
  const disable = await controlOfficialStartup('disable', {
    ...io, bridge: 'device-control', id: 'later-disable',
    executeTask: async action => {
      assert.equal(action, 'disable');
      task = { ...task, state: 'Disabled' };
    },
  });
  assert.equal(disable.operation.status, 'settled');
  await controlOfficialStartup('enable', io);
  assert.equal((await controlOfficialStartup('enable', { ...io, bridge: 'device-control' })).operation.status, 'not-executed');
  assert.equal(task.state, 'Disabled');
  assert.equal(readOfficialStartupOperation(id, 'enable', bridge, f.startupFile)?.status, 'settled');
  assert.equal(calls, 1);
});

test('startup refuses to mutate when its native receipt cannot be read', async t => {
  const f = fixture(t), id = 'unreadable';
  const key = createHash('sha256').update(id, 'ascii').digest('hex');
  const bad = path.join(path.dirname(f.startupFile), 'official-startup-operations', key + '.json');
  fs.mkdirSync(path.dirname(bad), { recursive: true });
  fs.writeFileSync(bad, '{"id":"malformed"}');
  const io = options(f, {
    id,
    readTask: async () => null,
    executeTask: () => assert.fail('unverified receipt must not change tasks'),
    executeEntry: () => assert.fail('unverified receipt must not change shortcuts'),
    writeRecord: () => assert.fail('unverified receipt must not write configuration'),
  });
  const result = await controlOfficialStartup('enable', io);
  assert.equal(result.operation.status, 'not-executed');
  assert.equal(fs.existsSync(f.startupFile), false);
});

test('startup status validates helper, user, profile and exact task definition', async t => {
  const f = fixture(t);
  writeOfficialStartupRecord(f.startupFile, f.record);
  const value = await readOfficialStartupStatus(options(f));
  assert.deepEqual(value, { enabled: 'enabled', task: 'ready', entry: 'not-observed', mechanism: 'task-scheduler',
    helper: 'valid', profile: 'bound', user: 'current' });
  const conflict = await readOfficialStartupStatus(options(f, { readTask: async () => ({ ...f.task, runLevel: 'Highest' }) }));
  assert.equal(conflict.task, 'conflict');
  const wrongTrigger = await readOfficialStartupStatus(options(f, { readTask: async () => ({ ...f.task, trigger: 'Other' }) }));
  assert.equal(wrongTrigger.task, 'conflict');
  const drift = await readOfficialStartupStatus(options(f, { readBinding: () => ({ paused: false, profileSha256: 'c'.repeat(64) }) }));
  assert.equal(drift.profile, 'drift');
  const revoked = await readOfficialStartupStatus(options(f, { readBinding: () => ({ paused: true, profileSha256 }) }));
  assert.equal(revoked.profile, 'revoked');
});

for (const configuration of ['invalid', 'missing']) {
  test(`startup status does not confirm a saved binding when its configuration is ${configuration}`, async t => {
    const f = fixture(t);
    writeOfficialStartupRecord(f.startupFile, f.record);
    const state = await readOfficialStartupStatus(options(f, {
      readTunnel: async () => ({ configuration, client: 'stopped', tunnel: 'unknown', paused: false }),
    }));
    assert.deepEqual(state, { enabled: 'enabled', task: 'ready', entry: 'not-observed', mechanism: 'task-scheduler',
      helper: 'valid', profile: 'unknown', user: 'current' });
  });
}

test('startup status rejects identical helper bytes at a different path', async t => {
  const f = fixture(t);
  writeOfficialStartupRecord(f.startupFile, f.record);
  const otherRoot = fs.mkdtempSync(path.join(f.root, 'other-host-'));
  const otherHelper = path.join(otherRoot, path.basename(f.helperPath));
  fs.copyFileSync(f.helperPath, otherHelper);

  const state = await readOfficialStartupStatus(options(f, { helperPath: otherHelper }));

  assert.equal(state.helper, 'invalid');
  assert.equal(state.task, 'ready');
  assert.equal(JSON.stringify(state).includes(otherHelper), false);
});

for (const configuration of ['invalid', 'missing']) {
  test(`enable does not register login recovery when configuration is ${configuration}`, async t => {
    const f = fixture(t), actions = [];
    let task = null;
    const result = await controlOfficialStartup('enable', options(f, {
      readTask: async () => task,
      readTunnel: async () => ({ configuration, client: 'stopped', tunnel: 'unknown', paused: false }),
      executeTask: async (action, value) => {
        actions.push(action);
        task = { ...value, state: 'Ready' };
      },
      executeEntry: async action => { actions.push(action); },
      writeRecord: (file, value) => {
        actions.push('write-record');
        writeOfficialStartupRecord(file, value);
      },
    }));
    assert.equal(result.operation.status, 'not-executed');
    assert.deepEqual(actions, []);
    assert.equal(fs.existsSync(f.startupFile), false);
  });
}

test('enable registers only an exact current-user limited logon task and persists enabled state', async t => {
  const f = fixture(t), calls = [];
  let taskValue = null;
  const result = await controlOfficialStartup('enable', options(f, {
    readTask: async () => taskValue,
    executeTask: async (action, task) => { calls.push([action, task]); taskValue = { ...task, state: 'Ready' }; },
  }));
  assert.deepEqual(result.operation, { id: 'startup-enable', action: 'enable', status: 'settled' });
  assert.equal(result.state.task, 'ready');
  const saved = readOfficialStartupRecord(f.startupFile);
  assert.match(saved.bindingId, /^[a-f0-9]{32}$/);
  assert.deepEqual(calls, [['register', buildOfficialStartupTask(saved)]]);
  assert.equal(saved.enabled, true);
  assert.equal(saved.userSid, sid);
  assert.equal(JSON.stringify(result).includes(f.helperPath), false);
});

test('enable ignores a polluted PATH when discovering the current user and Node', { skip: process.platform !== 'win32' }, async t => {
  const f = fixture(t), calls = [];
  let taskValue = null;
  const result = await controlOfficialStartup('enable', options(f, {
    env: { SystemRoot: process.env.SystemRoot || 'C:\\Windows', PATH: '' },
    nodePath: null, currentSid: null, readTask: async () => taskValue,
    executeTask: async (action, task) => { calls.push([action, task]); taskValue = { ...task, state: 'Ready' }; },
  }));
  assert.equal(result.operation.status, 'settled');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'register');
  assert.equal(calls[0][1].execute, process.execPath);
  assert.match(calls[0][1].userSid, /^S-1-(?:5-21-|12-1-)/);
});

test('enable refuses revoked, drifted, ambiguous and conflicting states without task mutation', async t => {
  const f = fixture(t);
  writeOfficialStartupRecord(f.startupFile, f.record);
  for (const [name, change] of [
    ['revoked', { readBinding: () => ({ paused: true, profileSha256 }) }],
    ['drift', { readBinding: () => ({ paused: false, profileSha256: 'c'.repeat(64) }) }],
    ['ambiguous', { readTunnel: async () => ({ client: 'ambiguous', tunnel: 'unknown', paused: false }) }],
    ['conflict', { readTask: async () => ({ ...f.task, runLevel: 'Highest' }) }],
    ['wrong-user', { currentSid: 'S-1-5-21-100-200-300-1002' }],
  ]) {
    let calls = 0;
    const result = await controlOfficialStartup('enable', options(f, { ...change,
      executeTask: async () => { calls++; },
    }));
    assert.equal(result.operation.status, 'not-executed', name);
    assert.equal(calls, 0, name);
  }
});

test('enable reuses an exact disabled task instead of registering another', async t => {
  const f = fixture(t), calls = [];
  writeOfficialStartupRecord(f.startupFile, { ...f.record, enabled: false });
  let taskValue = { ...f.task, state: 'Disabled' };
  const result = await controlOfficialStartup('enable', options(f, {
    readTask: async () => taskValue,
    executeTask: async (action, task) => { calls.push([action, task]); taskValue = { ...task, state: 'Ready' }; },
  }));
  assert.equal(result.operation.status, 'settled');
  assert.deepEqual(calls, [['enable', buildOfficialStartupTask({ nodePath: f.record.nodePath, helperPath: f.helperPath, userSid: sid })]]);
});

test('enable remains disabled when a successful registration cannot be read back', async t => {
  const f = fixture(t);
  let commands = 0;
  const result = await controlOfficialStartup('enable', options(f, {
    readTask: async () => null,
    executeTask: async () => { commands++; },
  }));
  assert.equal(commands, 1);
  assert.equal(result.state.enabled, 'disabled');
  assert.equal(result.state.mechanism, 'none');
  assert.equal(result.operation.status, 'unknown');
});

test('enable is unknown when neither task nor fallback shortcut is observed', async t => {
  const f = fixture(t);
  let commands = 0;
  const result = await controlOfficialStartup('enable', options(f, {
    readTask: async () => null,
    executeTask: async () => { throw new Error('task_registration_denied'); },
    executeEntry: async () => { commands++; },
  }));
  assert.equal(commands, 1);
  assert.equal(result.state.entry, 'not-observed');
  assert.equal(result.operation.status, 'unknown');
});

test('disable orphaned registration with profile drift only changes the enabled flag', async t => {
  const f = fixture(t);
  writeOfficialStartupRecord(f.startupFile, f.record);
  const actions = [];
  const result = await controlOfficialStartup('disable', options(f, {
    id:'disable-orphan', readTask:async () => null,
    readBinding:() => ({paused:false, profileSha256:'f'.repeat(64)}),
    executeTask:async action => actions.push(action), executeEntry:async action => actions.push(action)
  }));
  assert.equal(result.operation.status, 'settled');
  assert.equal(result.state.profile, 'drift');
  assert.deepEqual(actions, []);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.startupFile,'utf8')), {...f.record, enabled:false});
});

test('disable persists false before disabling the exact task even with invalid configuration', async t => {
  const f = fixture(t), calls = [];
  writeOfficialStartupRecord(f.startupFile, f.record);
  let taskValue = f.task;
  const result = await controlOfficialStartup('disable', options(f, {
    readTask: async () => taskValue,
    readTunnel: async () => ({ configuration: 'invalid', client: 'stopped', tunnel: 'unknown', paused: false }),
    executeTask: async (action, task) => {
      assert.equal(readOfficialStartupRecord(f.startupFile).enabled, false);
      calls.push([action, task]);
      taskValue = { ...task, state: 'Disabled' };
    },
  }));
  assert.equal(result.operation.status, 'settled');
  assert.deepEqual(calls, [['disable', buildOfficialStartupTask({ nodePath: f.record.nodePath, helperPath: f.helperPath, userSid: sid })]]);
  assert.equal(readOfficialStartupRecord(f.startupFile).enabled, false);
});

test('disable is unknown when the record is disabled but the task still reads as ready', async t => {
  const f = fixture(t);
  writeOfficialStartupRecord(f.startupFile, f.record);
  let commands = 0;
  const result = await controlOfficialStartup('disable', options(f, {
    executeTask: async () => { commands++; },
  }));
  assert.equal(commands, 1);
  assert.equal(result.state.enabled, 'disabled');
  assert.equal(result.state.task, 'ready');
  assert.equal(result.operation.status, 'unknown');
});

test('disable does not treat a failed task query as verified absence', async t => {
  const f = fixture(t);
  writeOfficialStartupRecord(f.startupFile, f.record);
  let attempted = false;
  const result = await controlOfficialStartup('disable', options(f, {
    readTask: async () => {
      if (attempted) throw new Error('SYNTHETIC_READ_FAILURE');
      return f.task;
    },
    executeTask: async () => { attempted = true; },
  }));
  assert.equal(attempted, true);
  assert.equal(result.state.enabled, 'disabled');
  assert.equal(result.state.task, 'unknown');
  assert.equal(result.operation.status, 'unknown');
});

test('disabling recovery with a changed helper does not authorize that helper', async t => {
  const f = fixture(t), actions = [];
  writeOfficialStartupRecord(f.startupFile, f.record);
  fs.appendFileSync(f.helperPath, '\nSYNTHETIC_CHANGED_HELPER');
  const helperBefore = fs.readFileSync(f.helperPath);
  let task = f.task;
  const settings = options(f, {
    readTask: async () => task,
    executeTask: async action => { actions.push(action); task = { ...task, state: 'Disabled' }; },
    executeEntry: async action => { actions.push(action); },
  });
  const disabled = await controlOfficialStartup('disable', settings);
  assert.equal(disabled.operation.status, 'settled');
  assert.equal(disabled.state.helper, 'invalid');
  assert.deepEqual(readOfficialStartupRecord(f.startupFile), { ...f.record, enabled: false });
  const recordAfterDisable = fs.readFileSync(f.startupFile);
  const enabled = await controlOfficialStartup('enable', settings);
  assert.equal(enabled.operation.status, 'not-executed');
  assert.deepEqual(actions, ['disable']);
  assert.deepEqual(fs.readFileSync(f.startupFile), recordAfterDisable);
  assert.deepEqual(fs.readFileSync(f.helperPath), helperBefore);
});

function rebindFixture(t) {
  const f = fixture(t);
  const previous = { ...f.record, enabled: false, helperSha256: '1'.repeat(64) };
  writeOfficialStartupRecord(f.startupFile, previous);
  const settings = options(f, { readTask: async () => null, readNodeDigest: () => '2'.repeat(64),
    executeTask: () => assert.fail('rebind must not change a scheduled task'),
    executeEntry: () => assert.fail('rebind must not change a startup shortcut') });
  const proof = { payloadSha256: '3'.repeat(64) };
  return { f, previous, settings, proof };
}

test('local startup rebind plans read-only, then replaces the disabled record without enabling it', async t => {
  const { f, previous, settings, proof } = rebindFixture(t);
  const plan = await rebindDisabledOfficialStartup(proof, settings);
  assert.deepEqual(plan, { ok: true, status: 'ready', changed: false, token: plan.token });
  assert.match(plan.token, /^[a-f0-9]{64}$/);
  assert.deepEqual(readOfficialStartupRecord(f.startupFile), previous);
  assert.equal(fs.existsSync(path.join(f.root, 'official-runtime.lock')), false);
  const applied = await rebindDisabledOfficialStartup({ ...proof, applyToken: plan.token }, settings);
  assert.deepEqual(applied, { ok: true, status: 'rebound-disabled', changed: true });
  assert.deepEqual(readOfficialStartupRecord(f.startupFile), { ...f.record, enabled: false });
  const replay = await rebindDisabledOfficialStartup({ ...proof, applyToken: plan.token }, settings);
  assert.deepEqual(replay, { ok: true, status: 'already-bound', changed: false });
});

test('local startup rebind requires a disabled current-user binding and verified absence', async t => {
  const { f, previous, settings, proof } = rebindFixture(t);
  const failure = async (overrides, status) => {
    assert.deepEqual(await rebindDisabledOfficialStartup(proof, { ...settings, ...overrides }), { ok: false, status, changed: false });
  };
  await failure({ readRecord: () => f.record }, 'disable-recovery-first');
  await failure({ currentSid: sid + '1' }, 'binding-unverified');
  await failure({ readBinding: () => ({ paused: true, profileSha256 }) }, 'binding-unverified');
  await failure({ readTask: () => ({ ...f.task, state: 'Disabled' }) }, 'startup-registration-present-or-unknown');
  await failure({ readTask: () => { throw new Error('denied'); } }, 'startup-registration-present-or-unknown');
  await failure({ readEntry: () => f.observedEntry }, 'startup-registration-present-or-unknown');
  await failure({ readEntry: () => { throw new Error('denied'); } }, 'startup-registration-present-or-unknown');
  await failure({ entryFile: null }, 'not-observed');
  await failure({ readNodeDigest: () => null }, 'launch-node-unverified');
  assert.deepEqual(readOfficialStartupRecord(f.startupFile), previous);
});

test('local startup rebind rejects changed payload and launch binary and shares the runtime lock', async t => {
  const { f, previous, settings, proof } = rebindFixture(t);
  const { token } = await rebindDisabledOfficialStartup(proof, settings);
  const apply = { ...proof, applyToken: token };
  assert.equal((await rebindDisabledOfficialStartup({ ...apply, payloadSha256: '4'.repeat(64) }, settings)).status, 'review-expired');
  assert.equal((await rebindDisabledOfficialStartup(apply, { ...settings, readNodeDigest: () => '5'.repeat(64) })).status, 'review-expired');
  const release = acquireOfficialRuntimeLock(settings.repairState);
  try {
    assert.equal((await rebindDisabledOfficialStartup(apply, settings)).status, 'busy');
    assert.equal((await controlOfficialStartup('enable', settings)).operation.status, 'not-executed');
  } finally { release(); }
  assert.deepEqual(readOfficialStartupRecord(f.startupFile), previous);
});

test('local startup rebind never reports success without exact record readback', async t => {
  const { f, previous, settings, proof } = rebindFixture(t);
  const { token } = await rebindDisabledOfficialStartup(proof, settings);
  const result = await rebindDisabledOfficialStartup({ ...proof, applyToken: token }, { ...settings, writeRecord: () => {} });
  assert.deepEqual(result, { ok: false, status: 'write-unconfirmed', changed: null });
  assert.deepEqual(readOfficialStartupRecord(f.startupFile), previous);
});

test('enable falls back to an exact startup shortcut only after task registration is denied', async t => {
  const f = fixture(t), calls = [];
  let entryValue = null;
  const result = await controlOfficialStartup('enable', options(f, {
    readTask: async () => null,
    readEntry: async () => entryValue,
    executeTask: async () => { throw new Error('task_registration_denied'); },
    executeEntry: async (action, entry) => { calls.push([action, entry]); entryValue = { ...f.observedEntry, description: entry.description }; },
  }));
  assert.equal(result.operation.status, 'settled');
  assert.equal(result.state.mechanism, 'startup-folder');
  assert.equal(result.state.entry, 'ready');
  const saved = readOfficialStartupRecord(f.startupFile);
  assert.match(saved.bindingId, /^[a-f0-9]{32}$/);
  assert.deepEqual(calls, [['register', buildOfficialStartupEntry(saved)]]);
  assert.equal(saved.enabled, true);
});

test('enable does not fall back for unrelated task failures', async t => {
  const f = fixture(t);
  let calls = 0;
  const result = await controlOfficialStartup('enable', options(f, {
    readTask: async () => null,
    executeTask: async () => { throw new Error('SYNTHETIC_PRIVATE_TASK_ERROR'); },
    executeEntry: async () => { calls++; },
  }));
  assert.equal(result.operation.status, 'unknown');
  assert.equal(calls, 0);
  const { bindingId, ...saved } = readOfficialStartupRecord(f.startupFile);
  assert.match(bindingId, /^[a-f0-9]{32}$/);
  assert.deepEqual(saved, { ...f.record, enabled: false });
});

test('startup shortcut conflicts block enable and disable removes only an exact entry', async t => {
  const f = fixture(t);
  writeOfficialStartupRecord(f.startupFile, f.record);
  let calls = 0;
  const conflict = await controlOfficialStartup('enable', options(f, {
    readTask: async () => null,
    readEntry: async () => ({ ...f.observedEntry, targetPath: 'C:\\other.exe' }),
    executeEntry: async () => { calls++; },
  }));
  assert.equal(conflict.operation.status, 'not-executed');
  assert.equal(calls, 0);
  const removed = [];
  let entryValue = f.observedEntry;
  const result = await controlOfficialStartup('disable', options(f, {
    id: 'disable-exact-entry',
    readTask: async () => null,
    readEntry: async () => entryValue,
    executeEntry: async (action, entry) => { removed.push([action, entry]); entryValue = null; },
  }));
  assert.equal(result.operation.status, 'settled');
  assert.deepEqual(removed, [['remove', f.entry]]);
  assert.equal(readOfficialStartupRecord(f.startupFile).enabled, false);
});

test('task command failure is unknown and does not enable the saved record', async t => {
  const f = fixture(t);
  const result = await controlOfficialStartup('enable', options(f, {
    readTask: async () => null,
    executeTask: async () => { throw new Error('SYNTHETIC_PRIVATE_TASK_ERROR'); },
  }));
  assert.equal(result.operation.status, 'unknown');
  assert.equal(readOfficialStartupRecord(f.startupFile).enabled, false);
  assert.equal(JSON.stringify(result).includes('SYNTHETIC_PRIVATE_TASK_ERROR'), false);
});

test('a record write failure after task registration remains unknown', async t => {
  const f = fixture(t);
  let task = null;
  const result = await controlOfficialStartup('enable', options(f, {
    readTask: async () => task,
    executeTask: async (_, definition) => {
      assert.equal(readOfficialStartupRecord(f.startupFile).enabled, false);
      task = { ...definition, state: 'Ready' };
    },
    writeRecord: (file, value) => {
      if (value.enabled) throw new Error('SYNTHETIC_PRIVATE_WRITE_ERROR');
      writeOfficialStartupRecord(file, value);
    },
  }));
  assert.equal(result.operation.status, 'unknown');
  assert.equal(result.state.enabled, 'disabled');
  assert.equal(result.state.mechanism, 'task-scheduler');
  assert.equal(JSON.stringify(result).includes('SYNTHETIC_PRIVATE_WRITE_ERROR'), false);
});

test('first enable neither adopts preexisting Windows mechanisms nor registers before verified inactive state', async t => {
  for (const mode of ['unowned-task', 'unowned-entry', 'invalid-readback']) {
    const f = fixture(t);
    let mutations = 0;
    const result = await controlOfficialStartup('enable', options(f, {
      readTask: async () => mode === 'unowned-task' ? f.task : null,
      readEntry: async () => mode === 'unowned-entry' ? f.observedEntry : null,
      writeRecord: () => { assert.equal(mode, 'invalid-readback'); },
      executeTask: () => { mutations++; },
      executeEntry: () => { mutations++; },
    }));
    assert.equal(result.operation.status, mode === 'invalid-readback' ? 'unknown' : 'not-executed');
    assert.equal(fs.existsSync(f.startupFile), false);
    assert.equal(mutations, 0);
  }
});

test('a matching unmarked task appearing during registration is never armed or disabled', async t => {
  const f = fixture(t);
  let taskValue = null;
  const calls = [];
  const overrides = {
    readTask: async () => taskValue,
    executeTask: async action => {
      calls.push(action);
      if (action === 'register') {
        taskValue = { ...f.task, description: '' };
        throw new Error('task_already_exists');
      }
    },
  };
  const first = await controlOfficialStartup('enable', options(f, overrides));
  assert.equal(first.operation.status, 'unknown');
  assert.equal(first.state.task, 'conflict');
  assert.equal(first.state.enabled, 'disabled');
  const retry = await controlOfficialStartup('enable', options(f, { ...overrides, id: 'startup-enable-retry' }));
  assert.equal(retry.operation.status, 'not-executed');
  const disable = await controlOfficialStartup('disable', options(f, { ...overrides, id: 'startup-disable' }));
  assert.equal(disable.state.task, 'conflict');
  assert.deepEqual(calls, ['register']);
  assert.equal(readOfficialStartupRecord(f.startupFile).enabled, false);
});

test('write success followed by unreadable readback keeps the marked shortcut', async t => {
  const f = fixture(t), calls = [];
  let entry = null, failRead = false;
  const result = await controlOfficialStartup('enable', options(f, {
    readTask: async () => null,
    readEntry: async () => entry,
    executeTask: async () => { throw new Error('task_registration_denied'); },
    executeEntry: async (action, expected) => {
      calls.push(action);
      entry = { ...f.observedEntry, description: expected.description };
    },
    readRecord: file => {
      if (failRead) { failRead = false; throw new Error('readback_failed'); }
      return readOfficialStartupRecord(file);
    },
    writeRecord: (file, value) => {
      writeOfficialStartupRecord(file, value);
      if (value.enabled) failRead = true;
    },
  }));
  assert.equal(result.operation.status, 'unknown');
  assert.equal(result.state.enabled, 'enabled');
  assert.equal(result.state.mechanism, 'startup-folder');
  assert.deepEqual(calls, ['register']);
  assert.equal(readOfficialStartupRecord(f.startupFile).enabled, true);
});

test('task enable followed by shortcut cleanup failure remains unknown', async t => {
  const f = fixture(t);
  writeOfficialStartupRecord(f.startupFile, { ...f.record, enabled: false });
  let taskValue = null;
  const result = await controlOfficialStartup('enable', options(f, {
    readTask: async () => taskValue,
    readEntry: async () => f.observedEntry,
    executeTask: async () => { taskValue = { ...f.task, state: 'Ready' }; },
    executeEntry: async () => { throw new Error('SYNTHETIC_PRIVATE_ENTRY_ERROR'); },
  }));
  assert.equal(result.operation.status, 'unknown');
  assert.equal(taskValue?.state, 'Ready');
  assert.equal(readOfficialStartupRecord(f.startupFile).enabled, false);
  assert.equal(JSON.stringify(result).includes('SYNTHETIC_PRIVATE_ENTRY_ERROR'), false);
});

test('enable preserves the fallback shortcut until the exact task is read back ready', async t => {
  const f = fixture(t), calls = [];
  const disabled = { ...f.record, enabled: false };
  writeOfficialStartupRecord(f.startupFile, disabled);
  const result = await controlOfficialStartup('enable', options(f, {
    readTask: async () => null,
    readEntry: async () => f.observedEntry,
    executeTask: async action => { calls.push(action); },
    executeEntry: async action => { calls.push(action); },
  }));
  assert.deepEqual(calls, ['register']);
  assert.equal(result.operation.status, 'unknown');
  assert.equal(result.state.mechanism, 'startup-folder');
  assert.deepEqual(readOfficialStartupRecord(f.startupFile), disabled);
});

test('an already enabled record with a missing mechanism does not create another startup owner', async t => {
  const f = fixture(t), calls = [];
  writeOfficialStartupRecord(f.startupFile, f.record);
  const result = await controlOfficialStartup('enable', options(f, {
    readTask: async () => null,
    executeTask: async action => { calls.push(action); },
    executeEntry: async action => { calls.push(action); },
  }));
  assert.equal(result.operation.status, 'not-executed');
  assert.equal(result.state.enabled, 'enabled');
  assert.equal(result.state.mechanism, 'none');
  assert.deepEqual(calls, []);
});

test('scheduled task registration configures bounded crash restart settings', () => {
  const source = fs.readFileSync(new URL('./official-startup-runtime.mjs', import.meta.url), 'utf8');
  assert.match(source, /-RestartCount 3 -RestartInterval \(New-TimeSpan -Minutes 1\)/);
});
