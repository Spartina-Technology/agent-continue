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

test('Dot dialog style reads are shared only until the DOM can change', async () => {
  const children = Array.from({ length: 600 }, () => ({
    nodeType: 1,
    getBoundingClientRect: () => ({ width: 20, height: 10 }),
  }));
  const dialog = {
    nodeType: 1, isConnected: true, childNodes: children,
    getAttribute: name => name === 'role' ? 'dialog' : null,
    textContent: 'Sign in with Google',
    getBoundingClientRect: () => ({ width: 0, height: 0 }),
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const reads = new Map();
  const exceptions = [];
  let visible = false, timer, idle, message;
  const context = {
    window: { location: { hostname: 'chatgpt.com', pathname: '/dots/style-fixture' } },
    document: {
      ...emptyPage(),
      querySelectorAll: selector => selector.startsWith('[role="dialog"]') ? [dialog] : [],
    },
    chrome: { runtime: {
      id: 'fixture',
      onMessage: { addListener(fn) { message = fn; } },
      async sendMessage(msg) {
        if (msg.type === 'DIALOG_EXCEPTION') {
          exceptions.push(msg.kind);
          visible = false;
        }
        return { handled: true };
      },
    } },
    getComputedStyle(node) {
      reads.set(node, (reads.get(node) || 0) + 1);
      return { display: node === dialog ? 'contents' : visible && node === children[0] ? 'block' : 'none' };
    },
    setTimeout(fn) { timer = fn; return 1; },
    clearTimeout() {},
    requestIdleCallback(fn) { idle = fn; },
  };
  for (const file of ['dialog-classifier.js', 'content.js']) {
    vm.runInNewContext(readFileSync(new URL('../' + file, import.meta.url), 'utf8'), context);
  }
  timer();
  await idle();
  assert.deepEqual(exceptions, []);
  assert.equal(reads.get(children[511]), 1, 'classifier must still visit its full search budget');
  assert.equal(reads.get(children[0]), 1, 'overlay scan should reuse the synchronous style read');

  reads.clear();
  visible = true;
  message({ type: 'SCAN_DIALOG_CONTEXT', reset: true });
  timer();
  await idle();
  assert.deepEqual(exceptions, ['oauth-popup'], 'newly visible dialog must block');
  assert.equal(reads.get(children[0]), 2, 're-read styles after the background reply');
  assert.equal(reads.get(children[511]), 1, 'the hidden subtree must be scanned again');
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

test('Test F: Dot long thread breaks backward scan at lastUserTurn and skips reply-marker subtree query for plain "reply"', async () => {
  let idle, pending;
  let historicalInspected = 0;
  let historicalOrderChecks = 0;
  let replyMarkerQueries = 0;
  const makeBase = (order, tag = 'DIV') => ({
    order,
    isConnected: true,
    nodeType: 1,
    tagName: tag,
    parentElement: null,
    childElementCount: 0,
    hasAttribute: () => false,
    getAttribute: () => null,
    closest: () => null,
    contains: () => false,
    matches: () => false,
    querySelector: () => null,
    querySelectorAll: () => [],
    compareDocumentPosition(other) {
      if (!other || typeof other.order !== 'number') return 0;
      if (this.order < other.order) return 4; // DOCUMENT_POSITION_FOLLOWING
      if (this.order > other.order) return 2; // DOCUMENT_POSITION_PRECEDING
      return 0;
    },
    getBoundingClientRect: () => ({ width: 100, height: 20 }),
  });

  const historicalButtons = Array.from({ length: 200 }, (_, i) => {
    const btn = makeBase(i, 'BUTTON');
    const inToolCard = () => new Error().stack.includes('hasUnansweredRoutineToolCard');
    btn.compareDocumentPosition = other => {
      if (inToolCard()) historicalOrderChecks++;
      if (!other || typeof other.order !== 'number') return 0;
      if (btn.order < other.order) return 4;
      if (btn.order > other.order) return 2;
      return 0;
    };
    Object.defineProperty(btn, 'textContent', {
      get() { if (inToolCard()) historicalInspected++; return 'Deny'; },
    });
    Object.defineProperty(btn, 'disabled', {
      get() { if (inToolCard()) historicalInspected++; return false; },
    });
    btn.getAttribute = () => { if (inToolCard()) historicalInspected++; return null; };
    return btn;
  });
  const lastUserTurn = { ...makeBase(500, 'ARTICLE'), className: 'message-row self', textContent: 'Continue task' };
  const assistantTurn = {
    ...makeBase(501, 'ARTICLE'),
    className: 'message-row',
    textContent: 'I will reply with the updated summary shortly.',
    querySelectorAll(selector) {
      if (selector === 'button, [role="button"], a, span, div, p') replyMarkerQueries++;
      return [];
    },
  };
  let ancestorHiddenChecks = 0;
  const sharedGrandparent = {
    ...makeBase(-1.5, 'SECTION'),
    isConnected: true,
    hasAttribute(name) { if (name === 'hidden') ancestorHiddenChecks++; return false; },
  };
  const sharedParent = { ...makeBase(-1, 'MAIN'), isConnected: true, parentElement: sharedGrandparent };
  assistantTurn.parentElement = sharedParent;
  const siblingTurn = {
    ...makeBase(502, 'ARTICLE'),
    className: 'message-row',
    parentElement: sharedParent,
    textContent: 'Another visible sibling reply.',
    querySelectorAll(selector) {
      if (selector === 'button, [role="button"], a, span, div, p') replyMarkerQueries++;
      return [];
    },
  };
  const wrapperButton = {
    ...makeBase(499, 'BUTTON'),
    contains: node => node === lastUserTurn,
  };
  const afterButton = makeBase(503, 'BUTTON');
  let afterButtonInspected = false;
  Object.defineProperty(afterButton, 'textContent', {
    get() { afterButtonInspected = true; return 'Deny'; },
  });
  const controlList = [...historicalButtons, wrapperButton, afterButton];
  const styleCalls = new Map();
  const context = {
    Node: { DOCUMENT_POSITION_FOLLOWING: 4, DOCUMENT_POSITION_CONTAINED_BY: 16 },
    window: { location: { hostname: 'chatgpt.com', pathname: '/dots/long-thread-fixture' } },
    document: {
      body: { ...makeBase(-2, 'BODY') },
      documentElement: { ...makeBase(-3, 'HTML') },
      visibilityState: 'visible',
      querySelector: () => null,
      querySelectorAll(selector) {
        if (selector.includes('article.message-row.self')) return [lastUserTurn];
        if (selector.includes('article.message-row:not(.self)')) return [assistantTurn, siblingTurn];
        if (selector.includes('button') && selector.includes('[role="button"]')) return controlList;
        return [];
      },
    },
    chrome: { runtime: { id: 'fixture' } },
    getComputedStyle(node) {
      styleCalls.set(node, (styleCalls.get(node) || 0) + 1);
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
  assert.equal(historicalInspected, 0, `expected 0 historical button inspections before lastUserTurn, got ${historicalInspected}`);
  assert.equal(historicalOrderChecks, 1, `expected backward scan to break on first historical button before lastUserTurn, got ${historicalOrderChecks}`);
  assert.equal(afterButtonInspected, true, 'button after lastUserTurn must still be inspected after wrapperButton continues');
  assert.equal(replyMarkerQueries, 0, `expected 0 reply-marker subtree queries for plain "reply", got ${replyMarkerQueries}`);
  assert.equal(styleCalls.get(sharedParent), 1, 'ancestor hidden/visible memoization should compute shared ancestor style once');
  assert.equal(ancestorHiddenChecks, 1, 'ancestorHiddenCaches must short-circuit repeated ancestor hidden checks across sibling turns');
});

test('Test F2: numeric reply badges and ↪ still trigger reply-marker subtree queries', async () => {
  for (const text of ['1 reply', '2条回复', '↪ Follow-up']) {
    let idle, pending, queries = 0;
    const makeNode = (order, tag = 'ARTICLE') => ({
      order, isConnected: true, nodeType: 1, tagName: tag, parentElement: null, childElementCount: 0,
      hasAttribute: () => false, getAttribute: () => null, closest: () => null, contains: () => false,
      matches: () => false, querySelector: () => null, querySelectorAll: () => [],
      compareDocumentPosition: () => 0, getBoundingClientRect: () => ({ width: 100, height: 20 }),
    });
    const turn = {
      ...makeNode(1, 'ARTICLE'),
      className: 'message-row',
      textContent: text,
      querySelectorAll(selector) {
        if (selector === 'button, [role="button"], a, span, div, p') queries++;
        return [];
      },
    };
    const context = {
      Node: { DOCUMENT_POSITION_FOLLOWING: 4, DOCUMENT_POSITION_CONTAINED_BY: 16 },
      window: { location: { hostname: 'chatgpt.com', pathname: '/dots/badge-fixture' } },
      document: {
        body: makeNode(0, 'BODY'),
        documentElement: makeNode(-1, 'HTML'),
        visibilityState: 'visible',
        querySelector: () => null,
        querySelectorAll(selector) {
          if (selector.includes('article.message-row:not(.self)')) return [turn];
          return [];
        },
      },
      chrome: { runtime: { id: 'fixture' } },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', position: 'static', pointerEvents: 'auto' }),
      setTimeout(fn) { pending = fn; return 1; },
      clearTimeout() {},
      requestIdleCallback(fn) { idle = fn; },
      MutationObserver: class { observe() {} disconnect() {} },
    };
    vm.runInNewContext(readFileSync(new URL('../content.js', import.meta.url), 'utf8'), context);
    pending();
    await idle();
    assert.ok(queries >= 1, `expected reply-marker query for badge "${text}", got ${queries}`);
  }
});
