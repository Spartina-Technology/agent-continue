// Offline only. No browser, process, filesystem or network operations.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { endpointParser, ownChromium, runStages, withCleanup } from './mv3-lifecycle.mjs';

const url = 'ws://127.0.0.1:9333/devtools/browser/aaaa-bbbb';
const line = 'DevTools listening on ' + url + '\n';
const never = () => new Promise(() => {});
const flush = () => new Promise(resolve => setImmediate(resolve));
const silent = () => {};
const clock = t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  return async ms => { t.mock.timers.tick(ms); await flush(); };
};

function fixture() {
  const messages = [], signals = [];
  const stderr = Object.assign(new EventEmitter(), {
    resume() { this.draining = true; },
    destroy() { this.destroyed = true; },
  });
  const child = Object.assign(new EventEmitter(), {
    pid: 1, stderr, exitCode: null, signalCode: null,
    finish(code = 0, signal = null) {
      this.exitCode = code;
      this.signalCode = signal;
      this.emit('exit', code, signal);
    },
    kill(signal) { signals.push(signal); this.finish(null, signal); return true; },
    unref() { this.unreferenced = true; },
  });
  const browser = {
    isConnected: () => true,
    newBrowserCDPSession: async () => ({
      send: async method => { assert.equal(method, 'Browser.close'); child.finish(); },
    }),
    async close() { this.disconnects = (this.disconnects || 0) + 1; },
  };
  const log = entry => messages.push(entry);
  const owner = ownChromium(child, 2, log);
  const connect = (attach = async () => browser) => {
    const result = owner.connect(attach, log);
    stderr.emit('data', line);
    return result;
  };
  return { child, stderr, browser, messages, signals, owner, connect, log };
}

test('reads the complete loopback endpoint at every split, including CRLF and byte chunks', () => {
  for (const text of [line, line.replace('\n', '\r\n')]) {
    for (let i = 1; i < text.length; i++) {
      const parse = endpointParser();
      assert.equal(parse(Buffer.from(text.slice(0, i))), undefined);
      assert.equal(parse(Buffer.from(text.slice(i))), url);
    }
  }
  const parse = endpointParser();
  for (const byte of Buffer.from(line.slice(0, -1))) assert.equal(parse(Buffer.from([byte])), undefined);
  assert.equal(parse('\n'), url);
});

test('ignores unrelated output, incomplete or malformed lines and non-loopback addresses', () => {
  const parse = endpointParser();
  for (const bad of ['noise ' + line, line.replace('127.0.0.1', 'outside.invalid'),
    line.replace('9333', '65536'), line.replace('9333', '0'), line.replace('/browser/', '/page/'),
    line.replace('aaaa-bbbb', 'a b'), 'garbage'.repeat(3000)]) assert.equal(parse(bad), undefined);
  assert.equal(parse('\n' + line + 'more\n'), url);
});

test('reports only the launch number and stage, drains stderr and closes once', async () => {
  const { owner, browser, connect, stderr, signals, messages } = fixture();
  let attempts = 0;
  assert.equal(await connect(async (endpoint, options) => {
    attempts++;
    assert.equal(endpoint, url);
    assert.deepEqual(options, { noDefaults: true, timeout: 60000 });
    return browser;
  }), browser);
  assert.equal(attempts, 1);
  assert.equal(stderr.listenerCount('data'), 0);
  assert.equal(stderr.draining, true);
  const closing = owner.close();
  assert.equal(owner.close(), closing);
  await closing;
  assert.deepEqual(signals, []);
  assert.equal(browser.disconnects, 1);
  assert.equal(stderr.destroyed, true);
  assert.deepEqual(messages.slice(0, 2), ['launch=2 endpoint', 'launch=2 connect']);
  assert.doesNotMatch(messages.join(' '), /ws:|127\.0\.0|aaaa-bbbb/);
});

test('missing endpoint expires and releases the parser without attaching', async t => {
  const advance = clock(t);
  const { owner, stderr, signals } = fixture();
  const outcome = assert.rejects(owner.connect(() => assert.fail('unexpected attachment'), silent), /endpoint exceeded/);
  stderr.emit('data', line.slice(0, -1));
  await advance(20000);
  await outcome;
  await owner.close();
  assert.deepEqual(signals, ['SIGTERM']);
  assert.equal(stderr.listenerCount('data'), 0);
});

test('failed spawn preserves its error and never signals a child without a PID', async () => {
  const { owner, child, signals } = fixture();
  const original = new Error('spawn error');
  const result = withCleanup(() => owner.connect(never, silent), owner.close, silent);
  child.pid = undefined;
  child.emit('error', original);
  await assert.rejects(result, error => error === original);
  assert.deepEqual(signals, []);
});

for (const when of ['endpoint', 'connect']) {
  test('detects Chromium exit during ' + when + ' without waiting for its timeout', async () => {
    const { owner, child, connect, signals } = fixture();
    const result = when === 'endpoint' ? owner.connect(never, silent) : connect(never);
    await flush();
    child.finish(7);
    await assert.rejects(result, /exited during startup/);
    await owner.close();
    assert.deepEqual(signals, []);
  });
}

test('a rejected attachment retains the first error, signals only its child and makes no retry', async () => {
  const { connect, owner, signals } = fixture();
  const original = new Error('connect error');
  let attempts = 0;
  const result = withCleanup(() => connect(async () => { attempts++; throw original; }), owner.close);
  await assert.rejects(result, error => error === original);
  assert.equal(attempts, 1);
  assert.deepEqual(signals, ['SIGTERM']);
});

test('attachment has a separate deadline and releases a connection that resolves late', async t => {
  const advance = clock(t);
  const { owner, connect, browser } = fixture();
  const delayed = Promise.withResolvers();
  const result = assert.rejects(connect(() => delayed.promise), /connect exceeded/);
  await flush();
  await advance(65000);
  await result;
  await owner.close();
  delayed.resolve(browser);
  await flush();
  assert.equal(browser.disconnects, 1);
});

for (const stalled of ['session', 'send', 'exit', 'disconnect']) {
  test('bounded shutdown rejects a stalled ' + stalled + ' without reusing its profile', async t => {
    const advance = clock(t);
    const { browser, owner, connect, signals } = fixture();
    await connect();
    if (stalled === 'session') browser.newBrowserCDPSession = never;
    if (stalled === 'send') browser.newBrowserCDPSession = async () => ({ send: never });
    if (stalled === 'exit') browser.newBrowserCDPSession = async () => ({ send: async () => {} });
    if (stalled === 'disconnect') browser.close = never;
    const result = assert.rejects(owner.close(), stalled === 'disconnect' ? /disconnect exceeded/ : /graceful exit exceeded/);
    await flush();
    await advance(stalled === 'disconnect' ? 4000 : 10000);
    await result;
    assert.deepEqual(signals, stalled === 'disconnect' ? [] : ['SIGTERM']);
    assert.equal(owner.running(), false);
  });
}

test('a forced exit cannot pass a clean restart', async t => {
  const advance = clock(t);
  const { owner, connect, child, browser, signals } = fixture();
  await connect();
  browser.newBrowserCDPSession = never;
  child.kill = signal => { signals.push(signal); if (signal === 'SIGKILL') child.finish(null, signal); };
  const result = assert.rejects(owner.close(), /graceful exit exceeded/);
  await advance(10000);
  await advance(3000);
  await result;
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(owner.running(), false);
});

test('unconfirmed exit terminates the wait but retains the profile', async t => {
  const advance = clock(t);
  const { child, owner, signals, stderr } = fixture();
  child.kill = signal => { signals.push(signal); return false; };
  const result = assert.rejects(owner.close(), /SIGTERM exit exceeded/);
  await advance(3000);
  await advance(3000);
  await result;
  assert.equal(owner.running(), true);
  assert.equal(child.unreferenced, true);
  assert.equal(stderr.destroyed, true);
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
});

test('a stalled diagnostic does not mask the scenario failure or delay cleanup indefinitely', async t => {
  const advance = clock(t);
  const messages = [], primary = new Error('primary');
  const gate = Promise.withResolvers();
  const log = label => messages.push(label);
  const result = withCleanup(() => runStages(async (stage, diagnose) => {
    stage('restore', 90000);
    await gate.promise;
    try { throw primary; }
    catch (error) {
      await diagnose('restart', never);
      throw error;
    }
  }, silent, log), async () => { throw new Error('private cleanup text'); }, log);
  const check = assert.rejects(result, error => error === primary);
  await advance(89999);
  gate.resolve();
  await flush();
  await advance(4000);
  await check;
  assert.equal(messages.length, 2);
  assert.doesNotMatch(messages.join(' '), /private/);
  await assert.rejects(withCleanup(async () => {}, async () => { throw primary; }), error => error === primary);
});

test('a stalled stage closes the owner and a late result cannot start another stage', async t => {
  const advance = clock(t);
  const gate = Promise.withResolvers();
  const { owner, connect, browser } = fixture();
  await connect();
  let continued = false;
  const result = withCleanup(() => runStages(async stage => {
    stage('stalled');
    await gate.promise;
    stage('next');
    continued = true;
  }, silent), owner.close);
  const check = assert.rejects(result, /stalled exceeded/);
  await advance(90000);
  await check;
  gate.resolve();
  await flush();
  assert.equal(browser.disconnects, 1);
  assert.equal(continued, false);
});

test('stage reset cancels earlier deadlines and leaves room for the 145 s real alarm check', async t => {
  const advance = clock(t);
  const logs = [];
  const gate = Promise.withResolvers();
  const run = runStages(async stage => {
    stage('before');
    stage('real-due-alarm', 210000);
    await gate.promise;
  }, label => logs.push(label));
  await advance(145000);
  gate.resolve();
  await run;
  await advance(210000);
  assert.equal(logs.length, 4);
  assert.match(logs.at(-1), /real-due-alarm done/);
});

test('nonzero exit after Browser.close is never a successful restart', async () => {
  const { owner, connect, browser, child, signals } = fixture();
  await connect();
  browser.newBrowserCDPSession = async () => ({ send: async () => child.finish(42) });
  await assert.rejects(owner.close(), /did not exit normally/);
  assert.deepEqual(signals, []);
  assert.equal(browser.disconnects, 1);
});

test('a lost Browser.close acknowledgment is safe only after confirmed exit', async () => {
  const { owner, connect, browser, child, signals } = fixture();
  await connect();
  browser.newBrowserCDPSession = async () => ({ send: async () => { child.finish(); throw Error('gone'); } });
  await owner.close();
  assert.deepEqual(signals, []);
  assert.equal(browser.disconnects, 1);
});

for (const method of ['isConnected', 'newBrowserCDPSession']) {
  test(method + ' throwing does not suppress a primary failure or skip child cleanup', async () => {
    const { owner, connect, browser, signals } = fixture();
    await connect();
    browser[method] = () => { throw new Error('transient shutdown error'); };
    const primary = new Error('first failure');
    await assert.rejects(withCleanup(async () => { throw primary; }, owner.close, silent), error => error === primary);
    assert.deepEqual(signals, ['SIGTERM']);
    assert.equal(browser.disconnects, 1);
  });
}

test('a stream error aborts startup and triggers bounded cleanup', async () => {
  const { owner, stderr, signals } = fixture();
  const error = new Error('stream failed');
  const result = withCleanup(() => owner.connect(never, silent), owner.close, silent);
  stderr.emit('error', error);
  await assert.rejects(result, observed => observed === error);
  assert.deepEqual(signals, ['SIGTERM']);
  assert.equal(stderr.destroyed, true);
});

test('an exit immediately after the endpoint prevents an attachment', async () => {
  const { owner, child, signals, connect } = fixture();
  let attached = false;
  const result = connect(async () => { attached = true; });
  child.finish(7);
  await assert.rejects(result, /stopped before attachment|exited during startup/);
  await owner.close();
  assert.equal(attached, false);
  assert.deepEqual(signals, []);
});
