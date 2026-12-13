import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { observeStdioActivity } from '../bridge/tunnel-supervisor.mjs';
import { once } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { setImmediate as tick } from 'node:timers/promises';
import { startStdioServer } from '../native/desktop-commander/windows-full-mcp.mjs';

function fixture(t) {
  const input = new PassThrough();
  const callbacks = [];
  const output = new Writable({write(chunk, encoding, done) { callbacks.push(done); }});
  const server = startStdioServer({ input, output, exitOnClose:false });
  t.after(() => server.shutdown());
  return { ...server, input, callbacks };
}

test('partial frame, dispatch, pending output and child each prevent idle', async t => {
  const {input, callbacks, runtime, getActivity} = fixture(t);
  assert.equal(getActivity().idle, true);
  input.write('{"jsonrpc":"2.0",');
  assert.equal(getActivity().partial, true);
  assert.equal(getActivity().idle, false);
  input.write('"id":1,"method":"ping"}\n');
  assert.equal(getActivity().dispatches, 1);
  await tick();
  assert.equal(getActivity().dispatches, 0);
  assert.equal(getActivity().writes, 1);
  assert.equal(getActivity().idle, false);
  callbacks.shift()();
  await tick();
  assert.equal(getActivity().idle, true);
  runtime.hasRunningChildren = () => true;
  assert.equal(getActivity().idle, false);
});

test('deadline invalidates idle evidence even before the timer runs', t => {
  const {tryHoldIdle} = fixture(t);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const lease = tryHoldIdle();
  now = 2001;
  assert.equal(lease.valid(), false);
  assert.equal(lease.release(), true);
});

test('expired hold cannot release a later hold or accept a partial frame', async t => {
  const {input, tryHoldIdle} = fixture(t);
  t.mock.timers.enable({apis:['setTimeout']});
  const old = tryHoldIdle();
  assert.ok(old.valid());
  assert.equal(tryHoldIdle(), null);
  t.mock.timers.tick(2000);
  assert.equal(old.valid(), false);
  const current = tryHoldIdle();
  assert.equal(old.release(), false);
  input.write('{"id":');
  assert.equal(current.valid(), false);
  current.release();
  await tick();
  assert.equal(tryHoldIdle(), null);
});

for (const delay of [0, 150]) test(`real stdio child buffers one racing ping after ${delay}ms`, {timeout:8000}, async t => {
  const url = new URL('../native/desktop-commander/windows-full-mcp.mjs', import.meta.url);
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { startStdioServer } from '${url.href}';
    const server = startStdioServer();
    if (${delay}) await new Promise(resolve => setTimeout(resolve, ${delay}));
    const lease = server.tryHoldIdle();
    const started = performance.now();
    function observe() {
      if (!server.getActivity().buffered && performance.now() - started < 1200) {
        return setTimeout(observe, 10);
      }
      process.send({ buffered: server.getActivity().buffered, valid: lease.valid() });
    }
    process.once('message', () => lease.release());
    process.send({held: lease.valid()});
    observe();
  `], {windowsHide:true, stdio:['pipe','pipe','ignore','ipc']});
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  const closed = once(child, 'close');
  assert.deepEqual(await once(child, 'message').then(([msg]) => msg), {held:true});
  const queued = once(child, 'message');
  child.stdin.write('{"jsonrpc":"2.0","method":"ping","id":42}\n');
  assert.deepEqual((await queued)[0], {buffered:true, valid:false});
  assert.equal(output, '');
  child.send('release');
  child.stdin.end();
  assert.deepEqual(await closed, [0,null]);
  assert.deepEqual(JSON.parse(output), {jsonrpc:'2.0', id:42, result:{}});
});

test('expiry dispatches a split request once in wire order', async t => {
  const {input, callbacks, runtime, tryHoldIdle, getActivity} = fixture(t);
  t.mock.timers.enable({apis:['setTimeout']});
  const dispatch = t.mock.method(runtime, 'handleParsedPayload');
  const lease = tryHoldIdle();
  input.write('{"jsonrpc":"2.0","id":');
  input.write('57,"method":"ping"}\n');
  assert.equal(lease.valid(), false);
  assert.equal(dispatch.mock.callCount(), 0);
  t.mock.timers.tick(2000);
  await tick();
  assert.equal(dispatch.mock.callCount(), 1);
  assert.equal(dispatch.mock.calls[0].arguments[0].id, 57);
  assert.equal(lease.release(), false);
  callbacks.shift()();
  await tick();
  assert.equal(getActivity().idle, true);
});

test('Windows pipe observes actual stdio entrypoint without IPC or request content',
  {skip:process.platform !== 'win32', timeout:8000}, async t => {
  const id = randomBytes(16).toString('hex');
  const child = spawn(process.execPath, ['native/desktop-commander/windows-full-mcp.mjs'], {
    windowsHide:true, stdio:['pipe','pipe','ignore'],
    env:{...process.env, AC_STDIO_OBSERVATION_ID:id}
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const closed = once(child, 'close');
  async function expectState(expected) {
    for (let i = 0; i < 50; i++) {
      if (await observeStdioActivity(id, process.pid) === expected) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.fail('missing activity: ' + expected);
  }
  await expectState('idle');
  assert.equal(await observeStdioActivity(id, process.pid + 1), null);
  child.stdin.write('{"jsonrpc":"2.0",');
  await expectState('busy');
  const reply = once(child.stdout, 'data');
  child.stdin.write('"method":"ping","id":12}\n');
  assert.equal(JSON.parse((await reply)[0]).id, 12);
  await expectState('idle');
  child.stdin.end();
  await closed;
  assert.equal(await observeStdioActivity(id, process.pid), null);
});

test('stalled output cannot hold shutdown indefinitely or report idle', async t => {
  const {input, callbacks, getActivity} = fixture(t);
  t.mock.timers.enable({apis:['setTimeout']});
  input.end('{bad}\n');
  await tick();
  t.mock.timers.tick(1999);
  assert.equal(getActivity().closed, false);
  t.mock.timers.tick(1);
  assert.equal(getActivity().closed, true);
  callbacks.shift()();
  await tick();
  assert.equal(getActivity().idle, false);
});

test('EOF drains queued replies including parse errors before shutdown', async t => {
  const {input, callbacks, getActivity} = fixture(t);
  input.end('{bad}\n{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
  await tick();
  assert.equal(getActivity().draining, true);
  assert.equal(getActivity().writes, 2);
  callbacks.shift()();
  await tick();
  assert.equal(getActivity().closed, false);
  callbacks.shift()();
  await tick();
  assert.equal(getActivity().closed, true);
  assert.equal(getActivity().idle, false);
});
