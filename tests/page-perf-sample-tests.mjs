import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const CONTENT_SCRIPT = readFileSync(new URL('../content.js', import.meta.url), 'utf8');

function createHarness({
  initialDateMs = 1000,
  perfNow = null,
  supportedEntryTypes = ['longtask'],
  hasPerformanceObserver = true,
  throwOnSupportedEntryTypes = false,
  throwOnObserverObserve = false,
  throwOnSendMessage = null,
  rejectOnSendMessage = null,
  useNativeIdle = true,
  onClassify = null,
} = {}) {
  let nowDate = initialDateMs;
  let nextTimerId = 1;
  let nextIdleId = 1;
  const timers = new Map();
  const clearedTimers = [];
  const idles = new Map();
  const cancelledIdles = [];
  const sentMessages = [];
  const windowListeners = new Map();
  const removedWindowListeners = [];
  const onMessageListeners = [];
  const removedOnMessageListeners = [];
  const mutationObservers = [];
  const perfObservers = [];

  const mockDate = class extends Date {
    constructor(...args) {
      if (args.length === 0) super(nowDate);
      else super(...args);
    }
    static now() { return nowDate; }
  };

  class MockMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.observed = [];
      this.disconnected = false;
      mutationObservers.push(this);
    }
    observe(target, options) {
      this.observed.push({ target, options });
    }
    disconnect() {
      this.disconnected = true;
    }
  }

  let PerformanceObserverImpl;
  if (hasPerformanceObserver) {
    PerformanceObserverImpl = class MockPerformanceObserver {
      constructor(cb) {
        this.cb = cb;
        this.observed = [];
        this.disconnected = false;
        perfObservers.push(this);
      }
      observe(options) {
        if (throwOnObserverObserve) throw new Error('observe failed');
        this.observed.push(options);
      }
      disconnect() {
        this.disconnected = true;
      }
    };
    if (throwOnSupportedEntryTypes) {
      Object.defineProperty(PerformanceObserverImpl, 'supportedEntryTypes', {
        get() { throw new Error('supportedEntryTypes failed'); },
      });
    } else {
      Object.defineProperty(PerformanceObserverImpl, 'supportedEntryTypes', {
        value: supportedEntryTypes,
        configurable: true,
      });
    }
  }

  const windowObj = {
    location: { hostname: 'chatgpt.com', pathname: '/c/perf-fixture' },
    addEventListener(type, fn, opts) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push({ fn, opts });
    },
    removeEventListener(type, fn, opts) {
      removedWindowListeners.push({ type, fn, opts });
      const list = windowListeners.get(type);
      if (list) {
        const idx = list.findIndex(entry => entry.fn === fn);
        if (idx >= 0) list.splice(idx, 1);
      }
    },
  };

  const context = {
    Date: mockDate,
    performance: perfNow ? { now: perfNow } : undefined,
    window: windowObj,
    document: {
      body: {},
      visibilityState: 'visible',
      querySelectorAll: () => [],
      querySelector: () => null,
    },
    chrome: {
      runtime: {
        id: 'perf-fixture-id',
        sendMessage(msg) {
          sentMessages.push(msg);
          if (throwOnSendMessage) throw throwOnSendMessage;
          if (rejectOnSendMessage) return Promise.reject(rejectOnSendMessage);
          return Promise.resolve({ ok: true });
        },
        onMessage: {
          addListener(fn) { onMessageListeners.push(fn); },
          removeListener(fn) {
            removedOnMessageListeners.push(fn);
            const idx = onMessageListeners.indexOf(fn);
            if (idx >= 0) onMessageListeners.splice(idx, 1);
          },
        },
      },
    },
    setTimeout(fn, delay) {
      const id = nextTimerId++;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout(id) {
      clearedTimers.push(id);
      timers.delete(id);
    },
    MutationObserver: MockMutationObserver,
    ...(hasPerformanceObserver ? { PerformanceObserver: PerformanceObserverImpl } : {}),
    __agentContinueClassifyDialog: onClassify || (() => ({ safe: true, kind: 'none', evidence: [], confidence: 1 })),
  };

  if (useNativeIdle) {
    context.requestIdleCallback = fn => {
      const id = nextIdleId++;
      idles.set(id, fn);
      return id;
    };
    context.cancelIdleCallback = id => {
      cancelledIdles.push(id);
      idles.delete(id);
    };
  }

  context.globalThis = context;
  vm.runInNewContext(CONTENT_SCRIPT, context);

  async function runOneScan({ advanceMs = 0, forceReset = false } = {}) {
    nowDate += advanceMs;
    if (forceReset) {
      for (const fn of [...onMessageListeners]) {
        fn({ type: 'SCAN_DIALOG_CONTEXT', reset: true }, {}, () => {});
      }
    } else if (timers.size === 0 && idles.size === 0) {
      for (const fn of [...onMessageListeners]) {
        fn({ type: 'SCAN_DIALOG_CONTEXT' }, {}, () => {});
      }
    }
    if (timers.size > 0) {
      const [id, entry] = timers.entries().next().value;
      timers.delete(id);
      entry.fn();
    }
    if (useNativeIdle && idles.size > 0) {
      const [id, fn] = idles.entries().next().value;
      idles.delete(id);
      await fn();
    } else if (!useNativeIdle && timers.size > 0) {
      const [id, entry] = timers.entries().next().value;
      timers.delete(id);
      await entry.fn();
    }
  }

  return {
    context,
    setNow(ms) { nowDate = ms; },
    advance(ms) { nowDate += ms; },
    timers,
    clearedTimers,
    idles,
    cancelledIdles,
    sentMessages,
    windowListeners,
    removedWindowListeners,
    onMessageListeners,
    removedOnMessageListeners,
    mutationObservers,
    perfObservers,
    emitPerfEntries(entries) {
      for (const obs of perfObservers) {
        obs.cb({ getEntries: () => entries });
      }
    },
    firePageHide() {
      const handlers = [...(windowListeners.get('pagehide') || [])];
      for (const h of handlers) h.fn({ type: 'pagehide' });
    },
    runOneScan,
    perfMessages() {
      return sentMessages
        .filter(m => m?.type === 'PAGE_PERF_SAMPLE')
        .map(m => JSON.parse(JSON.stringify(m)));
    },
  };
}

test('missing or unsupported PerformanceObserver degrades gracefully with scan metrics still emitted', async () => {
  let tick = 0;
  const cases = [
    { name: 'missing', opts: { hasPerformanceObserver: false } },
    { name: 'empty supportedEntryTypes', opts: { supportedEntryTypes: [] } },
    { name: 'non-array supportedEntryTypes', opts: { supportedEntryTypes: null } },
    { name: 'throwing supportedEntryTypes getter', opts: { throwOnSupportedEntryTypes: true } },
    { name: 'throwing observe()', opts: { throwOnObserverObserve: true } },
  ];

  for (const { name, opts } of cases) {
    tick = 0;
    const h = createHarness({
      ...opts,
      perfNow: () => (tick++ % 2 === 0 ? 100 : 112.6),
    });
    if (opts.throwOnObserverObserve) {
      assert.equal(h.perfObservers.length, 1, `${name}: observer attempted`);
      assert.equal(h.perfObservers[0].disconnected, true, `${name}: failed observer disconnected`);
    } else {
      assert.equal(h.perfObservers.length, 0, `${name}: observer must not be created`);
    }
    await h.runOneScan({ advanceMs: 60000 });
    assert.deepEqual(h.perfMessages(), [{
      type: 'PAGE_PERF_SAMPLE',
      longTasks: 0,
      maxLongTaskMs: 0,
      scanCount: 1,
      scanMsMax: 13,
      scanMsP95: 13,
    }], `${name}: scan metrics still emitted`);
  }
});

test('longtask entries aggregate into integer longTasks and maxLongTaskMs', async () => {
  let perfMs = 0;
  const h = createHarness({
    perfNow: () => {
      const current = perfMs;
      perfMs += 5;
      return current;
    },
  });
  assert.equal(h.perfObservers.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(h.perfObservers[0].observed)), [{ entryTypes: ['longtask'] }]);

  h.emitPerfEntries([
    { duration: 64.2 },
    { duration: 148.7 },
    { duration: -10 },
    { duration: Number.NaN },
  ]);
  h.emitPerfEntries([{ duration: 92.4 }]);

  await h.runOneScan({ advanceMs: 60000 });
  assert.deepEqual(h.perfMessages(), [{
    type: 'PAGE_PERF_SAMPLE',
    longTasks: 5,
    maxLongTaskMs: 149,
    scanCount: 1,
    scanMsMax: 5,
    scanMsP95: 5,
  }]);
});

test('scanCount, scanMsMax, scanMsP95 compute exact integers over a 64-sample rolling buffer', async () => {
  const durations = [500, ...Array.from({ length: 64 }, (_, i) => (i + 1) * 2)];
  let idx = 0;
  let clock = 0;
  const h = createHarness({
    perfNow: () => clock,
    onClassify: () => {
      const d = durations[idx++] ?? 0;
      clock += d + 0.4;
      return { safe: true, kind: 'none', evidence: [], confidence: 1 };
    },
  });

  // Scan 1: outlier 500ms (emits after initial 60s window)
  await h.runOneScan({ advanceMs: 60000 });
  assert.deepEqual(h.perfMessages()[0], {
    type: 'PAGE_PERF_SAMPLE',
    longTasks: 0,
    maxLongTaskMs: 0,
    scanCount: 1,
    scanMsMax: 500,
    scanMsP95: 500,
  });

  // Scans 2..65: 64 samples [2, 4, ..., 128] overwrite the 500ms outlier in the rolling buffer
  for (let i = 1; i < 65; i++) {
    await h.runOneScan({ advanceMs: i === 64 ? 60000 : 100 });
  }
  const samples = h.perfMessages();
  assert.equal(samples.length, 2);
  // Sorted buffer is [2, 4, ..., 128] (length 64).
  // ceil(64 * 0.95) - 1 = 61 - 1 = 60 -> element 60 is (60 + 1) * 2 = 122.
  assert.deepEqual(samples[1], {
    type: 'PAGE_PERF_SAMPLE',
    longTasks: 0,
    maxLongTaskMs: 0,
    scanCount: 65,
    scanMsMax: 128,
    scanMsP95: 122,
  });
});

test('PAGE_PERF_SAMPLE is rate-limited to at most once per 60s window including resets', async () => {
  let perfMs = 0;
  const h = createHarness({
    initialDateMs: 5000,
    perfNow: () => {
      const v = perfMs;
      perfMs += 4;
      return v;
    },
  });

  await h.runOneScan();
  assert.equal(h.perfMessages().length, 0, 'must not emit on initial load before 60s window');

  await h.runOneScan({ advanceMs: 59999 });
  assert.equal(h.perfMessages().length, 0, 'must stay quiet at 59,999ms elapsed');

  await h.runOneScan({ advanceMs: 1 });
  assert.equal(h.perfMessages().length, 1, 'must emit first sample once 60,000ms elapsed');
  assert.equal(h.perfMessages()[0].scanCount, 3);

  await h.runOneScan({ advanceMs: 1000 });
  await h.runOneScan({ advanceMs: 10000, forceReset: true });
  await h.runOneScan({ advanceMs: 48999 });
  assert.equal(h.perfMessages().length, 1, 'must stay rate-limited at 59,999ms after emit even with reset');

  await h.runOneScan({ advanceMs: 1 });
  assert.equal(h.perfMessages().length, 2, 'must emit second sample once next 60,000ms elapsed');
  assert.equal(h.perfMessages()[1].scanCount, 7);
});

test('pagehide disconnects observers, clears timers and idle callbacks, and removes listeners', async () => {
  let perfMs = 0;
  const h = createHarness({
    perfNow: () => (perfMs += 2),
  });
  assert.equal(h.mutationObservers.length, 1);
  assert.equal(h.perfObservers.length, 1);
  assert.equal(h.timers.size, 1);
  assert.equal(h.onMessageListeners.length, 1);
  assert.equal(h.windowListeners.get('scroll')?.length, 1);
  assert.equal(h.windowListeners.get('wheel')?.length, 1);
  assert.equal(h.windowListeners.get('pagehide')?.length, 1);

  // Move pending timer into idle callback so teardown cancels idle handle too.
  const [timerId, timerEntry] = h.timers.entries().next().value;
  h.timers.delete(timerId);
  timerEntry.fn();
  assert.equal(h.idles.size, 1);

  // Also queue nothing else, then fire pagehide while idle callback is pending.
  const pendingIdle = h.idles.values().next().value;
  h.firePageHide();

  assert.equal(h.mutationObservers[0].disconnected, true);
  assert.equal(h.perfObservers[0].disconnected, true);
  assert.equal(h.cancelledIdles.length, 1);
  assert.equal(h.onMessageListeners.length, 0);
  assert.equal(h.removedOnMessageListeners.length, 1);
  assert.equal(h.windowListeners.get('scroll')?.length || 0, 0);
  assert.equal(h.windowListeners.get('wheel')?.length || 0, 0);
  assert.equal(h.windowListeners.get('pagehide')?.length || 0, 0);
  assert.equal(h.context.__agentContinueContentRuntimeId, undefined);

  // Late idle / mutation / longtask callbacks after teardown must be no-ops.
  await pendingIdle();
  h.emitPerfEntries([{ duration: 300 }]);
  h.mutationObservers[0].cb([{ target: { nodeType: 1 } }]);
  assert.equal(h.timers.size, 0);
  assert.equal(h.perfMessages().length, 0);

  // Also verify pending scanTimer clearing when pagehide fires before timer executes.
  const h2 = createHarness({ perfNow: () => (perfMs += 2) });
  assert.equal(h2.timers.size, 1);
  h2.firePageHide();
  assert.equal(h2.timers.size, 0);
  assert.equal(h2.clearedTimers.length, 1);
});

test('disconnected sendMessage sync throw and rejected promise are swallowed cleanly', async () => {
  const unhandled = [];
  const onUnhandled = err => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  try {
    const syncThrow = createHarness({
      throwOnSendMessage: new Error('Extension context invalidated.'),
    });
    await syncThrow.runOneScan({ advanceMs: 60000 });
    assert.equal(syncThrow.perfMessages().length, 1);

    const asyncReject = createHarness({
      rejectOnSendMessage: new Error('Receiving end does not exist.'),
    });
    await asyncReject.runOneScan({ advanceMs: 60000 });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(asyncReject.perfMessages().length, 1);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

function pingFixture(size) {
  const h = createHarness();
  const reads = { tags: [], selectors: [] };
  const doc = h.context.document;
  doc.visibilityState = 'hidden';
  doc.getElementsByTagName = tag => {
    reads.tags.push(tag);
    return { length: tag === '*' ? size : 2 };
  };
  doc.querySelectorAll = sel => { reads.selectors.push(sel); return []; };
  function ping(message = { metricsOnly: true }) {
    let sample;
    h.onMessageListeners[0]({ type: 'AC_PERF_PING', ...message }, {}, response => { sample = response.sample; });
    return sample;
  }
  return { h, reads, ping };
}

test('six long hidden conversations keep primary counts but avoid editor and repeated turn scans', () => {
  for (let i = 0; i < 6; i++) {
    const { h, reads, ping } = pingFixture(85_000);
    assert.equal(ping().turns, 0);
    for (let tick = 1; tick < 5; tick++) {
      h.advance(120_000);
      const sample = ping();
      assert.equal(sample.domNodes, 85_000);
      for (const k of ['turns', 'svgs', 'canvases', 'iframes', 'assistantBusy', 'composerHasDraft', 'modalOpen']) {
        assert.equal(sample[k], null, k);
      }
    }
    assert.equal(reads.selectors.length, 1);
    assert.equal(reads.tags.length, 8);
    h.advance(120_000);
    assert.equal(ping().turns, 0);
    assert.equal(reads.selectors.length, 2);
    assert.equal(ping({}).composerHasDraft, true, 'missing editor forbids reload even immediately after a metric ping');
    assert.ok(reads.selectors.length > 3, 'fresh preflight does real DOM queries');
    h.firePageHide();
  }
});

test('shared memory hint expires, does not slow foreground scans and never bypasses reload checks', async () => {
  const { h, reads, ping } = pingFixture(200);
  const hint = { metricsOnly: true, hostPressureUntil: 200_000 };
  assert.equal(ping(hint).turns, null);
  assert.equal(reads.selectors.length, 0);
  await h.runOneScan();
  const mutation = () => h.mutationObservers[0].cb([{ target: {} }]);
  mutation();
  assert.equal([...h.timers.values()][0].delay, 30_000);
  h.context.document.visibilityState = 'visible';
  mutation();
  assert.equal([...h.timers.values()][0].delay, 2_000);
  assert.equal(ping(hint).turns, 0);
  h.context.document.visibilityState = 'hidden';
  assert.equal(ping({}).composerHasDraft, true);
  h.advance(201_000);
  assert.equal(ping(hint).turns, 0);
  assert.equal(ping({ ...hint, hostPressureUntil: 99_999_999 }).turns, 0);
  h.firePageHide();
});

test('pressure avoids repeat whole-document counts but preserves fresh preflight and the ten minute sample', () => {
  const { h, reads, ping } = pingFixture(85_000);
  const poll = () => ping({ metricsOnly: true, hostPressureUntil: h.context.Date.now() + 300_000 });
  assert.equal(poll().domNodes, 85_000);
  for (let i = 0; i < 4; i++) {
    h.advance(120_000);
    const sampled = poll();
    assert.equal(sampled.domNodes, null);
    assert.equal(sampled.styleSheets, null);
    assert.equal(sampled.composerHasDraft, null);
  }
  assert.deepEqual(reads.tags, ['*']);
  h.advance(120_000);
  assert.equal(poll().domNodes, 85_000);
  assert.equal(ping({}).domNodes, 85_000);
  assert.ok(reads.selectors.length > 0);
  assert.equal(poll().domNodes, null);
  assert.equal(ping().domNodes, 85_000);
  h.firePageHide();
});

test('content.js contains zero setInterval calls', () => {
  assert.equal(/\bsetInterval\s*\(/.test(CONTENT_SCRIPT), false);
});
