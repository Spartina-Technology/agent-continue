import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once, EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTunnelSupervisor } from '../bridge/tunnel-supervisor.mjs';

test('spawn errors back off once per failed launch and preserve a running child', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ac-launch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'pressure.yaml'), 'config_version: 1\ncontrol_plane:\n  tunnel_id: tun_pressure\n');
  const timers = [], events = [];
  let attempts = 0;
  const failed = new EventEmitter();
  const live = Object.assign(new EventEmitter(), { pid: 4200, kill() {} });
  t.mock.method(globalThis, 'setTimeout', (fn, delay) => {
    timers.push({fn, delay});
    return { unref() {} };
  });
  const supervisor = await startTunnelSupervisor({
    mode: 'openai', dataDir: dir, profileDir: dir, port: 39199,
    env: { USERPROFILE: dir, LOCALAPPDATA: dir, HOME: dir },
    openaiProfile: 'pressure', tunnelClientPath: process.execPath, healthIntervalMs: 0,
    initialBackoffMs: 1000, onEvent: event => events.push(event.code),
    inspectProcesses: () => ({ ok: true, entries: [] }),
    fetch: async () => ({ ok: false, status: 503 }),
    spawn() {
      if (++attempts === 1) throw new Error('launch failed');
      return attempts === 2 ? failed : live;
    },
  });
  try {
    assert.equal(timers[0].delay, 1000);
    await timers.shift().fn();
    failed.emit('error', new Error('no PID'));
    failed.emit('exit', 1);
    assert.deepEqual(timers.map(t => t.delay), [1800]);
    await timers.shift().fn();
    live.emit('error', new Error('not an exit'));
    assert.equal(timers.length, 0);
    assert.equal(supervisor.getHealth().managed, true);
    assert.equal(events.filter(code => code === 'tunnel_spawn_failed').length, 2);
  } finally {
    await supervisor.stop();
  }
});

test('managed tunnel can finish a logging burst without a pipe consumer', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ac-pressure-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'pressure.yaml'), 'config_version: 1\ncontrol_plane:\n  tunnel_id: tun_pressure\n');
  let exit;
  const supervisor = await startTunnelSupervisor({
    mode: 'openai', dataDir: dir, profileDir: dir, port: 39199,
    env: { USERPROFILE: dir, LOCALAPPDATA: dir, HOME: dir },
    openaiProfile: 'pressure', tunnelClientPath: process.execPath, healthIntervalMs: 0,
    inspectProcesses: () => ({ ok: true, entries: [] }),
    fetch: async () => ({ ok: false, status: 503 }),
    spawn(_exe, _args, options) {
      assert.equal(exit, undefined);
      const child = spawn(process.execPath, ['-e', `
        const chunk = Buffer.alloc(4096);
        for (let i = 0; i < 2048; i++) {
          process.stdout.write(chunk);
          process.stderr.write(chunk);
        }
      `], { ...options, timeout: 5000 });
      exit = once(child, 'exit');
      return child;
    },
  });
  try {
    assert.ok(exit);
    assert.deepEqual(await exit, [0, null]);
  } finally {
    await supervisor.stop();
  }
});
