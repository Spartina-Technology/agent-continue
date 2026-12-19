import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const emptyPage = () => ({body:{}, querySelectorAll:()=>[], querySelector:()=>null});

test('ordinary mutation bursts skip subtree queries and keep a single scan pending', async () => {
  let idle;
  let notify, timers = 0, queries = 0, pending;
  const context = {
    document: emptyPage(), chrome:{runtime:{id:'fixture'}},
    setTimeout(fn) { pending = fn; return ++timers; }, clearTimeout() {},
    requestIdleCallback(fn) { idle = fn; },
    MutationObserver: class {
      constructor(cb) { notify = cb; }
      observe() {}
    },
  };
  vm.runInNewContext(readFileSync(new URL('../content.js', import.meta.url), 'utf8'), context);
  const target = { nodeType:1, closest:()=>null, querySelector() { queries++; } };
  for (let i = 0; i < 10000; i++) notify([{target}]);
  assert.equal(queries, 0);
  assert.equal(timers, 1);
  pending();
  await idle();
  const editor = {...target, closest:selector => selector.includes('textarea') ? target : null};
  notify([{target:editor}]);
  assert.equal(queries, 1);
  assert.equal(timers, 1);
  let checked = false;
  const dialog = {nodeType:1, matches(selector) { checked = selector.includes('role="dialog"'); return checked; }};
  const batch = Array.from({length:10000}, () => ({target:{nodeType:3,parentElement:editor}}));
  notify(batch);
  assert.equal(queries, 2);
  assert.equal(timers, 1);
  notify([...batch, {target:editor, addedNodes:[dialog]}]);
  assert.equal(queries, 3);
  assert.equal(checked, true);
  assert.equal(timers, 2);
});

test('delayed idle scan coalesces mutations and observes the latest reset', async () => {
  let timer, notify, message, revision = 0;
  const queue = [], seen = [];
  const context = {
    document: emptyPage(), chrome:{runtime:{id:'fixture', onMessage:{addListener(fn){ message = fn; }}}},
    setTimeout(fn) { timer = fn; return 1; }, clearTimeout() { timer = null; },
    requestIdleCallback(fn) { queue.push(fn); },
    __agentContinueClassifyDialog() { seen.push(revision); return {safe:true}; },
    MutationObserver: class { constructor(fn) { notify = fn; } observe() {} },
  };
  vm.runInNewContext(readFileSync(new URL('../content.js', import.meta.url), 'utf8'), context);
  for (; revision < 100; revision++) {
    if (timer) { const fire = timer; timer = null; fire(); }
    notify([{target:{nodeType:1, closest() { assert.fail('pending idle scan must skip DOM traversal'); }}}]);
    if (revision === 50) message({type:'SCAN_DIALOG_CONTEXT', reset:true});
  }
  assert.equal(queue.length, 1);
  assert.equal(timer, null);
  await queue.shift()();
  assert.deepEqual(seen, [100]);
  notify([{target:{nodeType:1}}]);
  assert.equal(typeof timer, 'function');
});

test('Gemini/Claude turn scan avoids getComputedStyle across old assistant turns', async () => {
  let idle, pending;
  const styledNodes = [];
  const makeTurn = (id) => ({
    id,
    isConnected: true,
    nodeType: 1,
    tagName: 'MODEL-RESPONSE',
    parentElement: null,
    textContent: 'turn ' + id,
    hasAttribute: () => false,
    getAttribute: () => null,
    closest: () => null,
    contains: () => false,
    matches: () => false,
    querySelector: () => null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ width: 100, height: 20 }),
  });
  const turns = Array.from({ length: 50 }, (_, i) => makeTurn(`t-${i}`));
  const context = {
    window: { location: { hostname: 'gemini.google.com', pathname: '/app/cost-fixture' } },
    document: {
      body: {},
      visibilityState: 'visible',
      querySelector: () => null,
      querySelectorAll(selector) {
        if (selector.includes('model-response')) return turns;
        return [];
      },
    },
    chrome: { runtime: { id: 'fixture' } },
    getComputedStyle(node) {
      styledNodes.push(node.id);
      return { display: 'block', visibility: 'visible', opacity: '1', position: 'static', pointerEvents: 'auto' };
    },
    setTimeout(fn) { pending = fn; return 1; },
    clearTimeout() {},
    requestIdleCallback(fn) { idle = fn; },
    MutationObserver: class { observe() {} disconnect() {} },
  };
  vm.runInNewContext(readFileSync(new URL('../content.js', import.meta.url), 'utf8'), context);
  pending();
  await idle();
  const uniqueStyled = new Set(styledNodes);
  assert.equal(uniqueStyled.has('t-49'), true);
  assert.equal(uniqueStyled.has('t-48'), true);
  assert.equal(uniqueStyled.size, 2, `expected only latest 2 turns styled, got ${[...uniqueStyled].join(',')}`);
});
