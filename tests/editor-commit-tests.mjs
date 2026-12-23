import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import { editorCommit } from '../editor-commit.js';
import { pageAction } from '../adapter.js';

// Synthetic public EditorView/model facade, not real layout, ProseMirror, or
// trusted keyboard delivery. Selector routing deliberately covers only this
// candidate's DOM contract. All content, URLs, identities, and time are fake.
function fixture(options = {}) {
  let now = 100;
  const expectedUrl = options.dot
    ? 'https://fixture.invalid/dots/conversation'
    : 'https://fixture.invalid/c/conversation';
  const location = { href: expectedUrl };
  const metrics = { transactions: 0, clicks: 0, keys: [], events: [], sent: [], rawWrites: 0, focus: 0 };
  const attachments = [];
  const files = [];
  const stops = [];
  const users = [];
  const documentListeners = new Map();
  let identity = 'account~dot~message';
  let buttons = [];
  let editors = [];

  class Element {
    nodeType = 1;
    nodeName = 'DIV';
    tagName = 'DIV';
    isConnected = true;
    disabled = false;
    readOnly = false;
    isContentEditable = false;
    parentElement = null;
    style = { display: 'block', visibility: 'visible', opacity: '1' };
    attributes = {};
    get childNodes() {
      return typeof this.innerText === 'string' ? [{ nodeType: 3, nodeName: '#text', data: this.innerText }] : [];
    }
    getAttribute(name) { return this.attributes[name] ?? null; }
    getClientRects() { return [{}]; }
    contains(element) { return element === this; }
    closest(selector) {
      if (selector.includes('[inert]') || selector.includes('[hidden]')) return this.inert ? this : null;
      if (selector === '[data-composer-body]') return composer;
      return null;
    }
    dispatchEvent(event) {
      metrics.events.push(event.type);
      if (event.type.startsWith('agent-continue-receipt-')) {
        event.target = this;
        for (const listener of documentListeners.get(event.type) || []) listener(event);
        options.onEvent?.(event.type, state);
        return !event.defaultPrevented;
      }
      if (event.type === 'keydown' || event.type === 'keyup') {
        metrics.keys.push(event);
        if (event.type === 'keydown') metrics.sent.push(logical(view.state.doc));
      }
      options.onEvent?.(event.type, state);
      return false; // Cancellation is not permission to try a second method.
    }
    focus() {
      metrics.focus++;
      document.activeElement = this;
      options.onFocus?.(state);
    }
  }
  let editor = new Element();
  editor.isContentEditable = true;
  editor.attributes.contenteditable = 'true';
  for (const property of ['innerHTML', 'innerText', 'textContent']) {
    Object.defineProperty(editor, property, {
      get: () => typeof options.renderedText === 'function' ? options.renderedText(state)
        : options.renderedText ?? options.draft ?? 'old unsent text',
      set() { metrics.rawWrites++; throw new Error('No direct editor DOM writes'); },
    });
  }
  const composer = new Element();
  editor.parentElement = composer;
  composer.contains = element => element === editor || buttons.includes(element) || stops.includes(element);
  composer.querySelectorAll = selector => {
    if (selector.includes('[data-file-id]')) return attachments;
    if (selector === 'input[type="file"]') return files;
    if (selector.includes('stop-button')) return stops;
    return buttons.filter(button => selector.split(',').some(part => {
      const match = part.trim().match(/^button\[(data-testid|aria-label|type)="([^"]+)"\]$/);
      return match && button.getAttribute(match[1]) === match[2];
    }));
  };
  function button(label = 'Send') {
    const node = new Element();
    node.parentElement = composer;
    node.attributes['aria-label'] = label;
    node.disabled = options.disabled === true;
    node.click = function () {
      assert.ok(buttons.includes(this));
      metrics.clicks++;
      metrics.sent.push(logical(view.state.doc));
      options.onClick?.(state);
    };
    return node;
  }
  buttons = options.noSend ? [] : [button()];
  editors = [editor];

  function model(lines) {
    return {
      lines,
      content: { size: lines.reduce((size, line) => size + line.length + 2, 0) },
      textBetween(from, to, separator, leafText) {
        assert.equal(from, 0);
        assert.equal(to, this.content.size);
        assert.equal(separator, '\n');
        assert.equal(leafText, '\n');
        return this.lines.join(separator);
      },
      check() { if (options.invalidDocument) throw new Error('Synthetic invalid document'); },
    };
  }
  const logical = doc => doc.lines.join('\n');
  const schema = {
    text: text => ({ text }),
    nodes: { paragraph: { create: (_attrs, text) => ({ text: text?.text ?? '' }) } },
  };
  function editorState(doc) {
    return {
      doc, schema,
      get tr() {
        return {
          doc,
          replaceWith(from, to, paragraphs) {
            assert.equal(from, 0);
            assert.equal(to, doc.content.size);
            this.doc = model(Array.from(paragraphs, paragraph => paragraph.text));
            options.onPrepare?.(state);
            return this;
          },
        };
      },
    };
  }
  let view = {
    dom: editor, editable: true, isDestroyed: false,
    state: editorState(model((options.draft ?? 'old unsent text').split('\n'))),
    dispatch(transaction) {
      assert.equal(this, view, 'dispatch must retain the EditorView receiver');
      metrics.transactions++;
      if (!options.ignoreTransaction) this.state = editorState(transaction.doc);
      if (!options.disabled) for (const send of buttons) send.disabled = false;
      options.onCommit?.(state);
    },
  };
  if (options.pmViewDesc) editor.pmViewDesc = { view };
  else editor.editor = { view };
  const row = { getAttribute: name => name === 'data-message-id' ? identity : null, querySelector: () => null };
  const document = {
    body: {}, documentElement: {}, activeElement: null, visibilityState: 'visible',
    addEventListener(type, listener) {
      if (!documentListeners.has(type)) documentListeners.set(type, new Set());
      documentListeners.get(type).add(listener);
    },
    removeEventListener(type, listener) { documentListeners.get(type)?.delete(listener); },
    querySelectorAll(selector) {
      if (selector === 'article.message-row, [data-message-author-role], article[data-testid^="conversation-turn-"]') return identity === null ? [] : [row];
      if (selector.startsWith('#prompt-textarea') || selector.includes('[data-composer-input]')) return editors;
      if (selector.startsWith('[data-message-author-role="user"]')) return users;
      if (selector.startsWith('[data-message-author-role="assistant"]') || selector.startsWith('.typing-indicator') || selector.includes('message-row:not(.self)') || selector.includes('[role="dialog"]') || selector.includes('pause') || selector.includes('resume') || selector.includes('Resume') || selector.includes('Pause')) return [];
      throw new Error('Unexpected document-wide selector: ' + selector);
    },
  };
  const state = {
    editor, composer, view, schema, metrics, buttons, attachments, stops, files, location, document, users,
    setTime(value) { now = value; },
    advanceTime(value) { now += value; },
    addUserMessage(text, key) {
      const node = new Element(); node.innerText = text;
      if (key) node.attributes['data-message-id'] = key;
      users.push(node);
      return node;
    },
    listenerCount() { return [...documentListeners.values()].reduce((count, listeners) => count + listeners.size, 0); },
    emit(type, init = {}) {
      for (const listener of documentListeners.get(type) || []) listener({ type, isTrusted: true, ...init });
    },
    setIdentity(value) { identity = value; },
    replaceButton() {
      for (const send of buttons) send.isConnected = false;
      buttons = [button()];
      state.buttons = buttons;
    },
    addButton(label) { buttons.push(button(label)); },
    addEditor() { editors = [...editors, new Element()]; },
    addAttachment() { attachments.push(new Element()); },
    addStop() { stops.push(new Element()); },
    setText(text) { view.state = editorState(model(text.split('\n'))); },
    removeView() { delete editor.editor; delete editor.pmViewDesc; },
    replaceEditor() { editor.isConnected = false; editors = [new Element()]; },
    remountPreparedEditor(viewOnly = false) {
      view.isDestroyed = true;
      if (!viewOnly) {
        editor.isConnected = false;
        editor = new Element();
        editor.isContentEditable = true;
        editor.parentElement = composer;
        editors = [editor];
        state.editor = editor;
      }
      view = { ...view, dom: editor, isDestroyed: false };
      if (options.pmViewDesc) editor.pmViewDesc = { view };
      else editor.editor = { view };
      state.view = view;
      for (const send of buttons) send.disabled = true;
    },
  };
  class SyntheticEvent {
    constructor(type, init = {}) { this.type = type; Object.assign(this, init); }
    preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
  }
  const globals = {
    Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
    document, location, URL, Date: { now: () => now }, performance: { now: () => now }, Element,
    Event: SyntheticEvent, KeyboardEvent: SyntheticEvent,
    HTMLInputElement: class {}, HTMLTextAreaElement: class {},
    crypto: { randomUUID },
    getComputedStyle: element => element.style,
    window: {},
  };
  if (options.runtime) globals.chrome = { runtime: options.runtime };
  for (const name of ['chrome', 'fetch', 'setTimeout', 'setInterval', 'queueMicrotask'].filter(name => name !== 'chrome' || !options.runtime)) {
    Object.defineProperty(globals, name, { get() { throw new Error('Forbidden API: ' + name); } });
  }
  const context = vm.createContext(globals);
  vm.runInContext('globalThis.commit = (' + editorCommit.toString() + ');', context);
  vm.runInContext('globalThis.action = (' + pageAction.toString() + ');', context);
  const args = {
    expectedUrl, targetIdentity: options.dot ? 'account~dot' : null,
    prompt: 'configured first\n\nconfigured last\n', sendMethod: 'button', deadline: 1000,
  };
  return { state, args, run: overrides => context.commit({ ...args, ...overrides }),
    commitStates: () => vm.runInContext('globalThis[Symbol.for("agent-continue.editor-commit.v1")]', context),
    action: overrides => context.action({ ...args, mode: 'send', runId: 'synthetic-receipt-run',
      runDeadline: 10000, extensionClock: true, modelCommit: true, ...overrides }) };
}

function noDispatch(h) {
  assert.equal(h.state.metrics.clicks, 0);
  assert.equal(h.state.metrics.keys.length, 0);
  assert.equal(h.state.metrics.rawWrites, 0);
}

test('a matching manual user message during delayed readiness cannot confirm an ignored extension dispatch', async () => {
  let h;
  let commits = 0;
  h = fixture({ dot: true, runtime: { async sendMessage(message) {
    if (message.type === 'CHECK_RUN') return { ok: true, allowed: true };
    if (message.type === 'WAIT_RUN') { h.state.advanceTime(message.delayMs); return { ok: true, allowed: true }; }
    assert.equal(message.type, 'COMMIT_RUN');
    commits++;
    const args = { sendMethod: 'auto', deadline: 10000, receiptBoundaryToken: message.receiptBoundaryToken };
    assert.equal(h.run({ ...args, phase: 'prepare' }).code, 'prepared');
    h.state.buttons[0].disabled = true;
    assert.equal(h.run({ ...args, phase: 'observe' }).code, 'waiting-send');
    h.state.addUserMessage(h.args.prompt, 'account~dot~manual-during-readiness');
    h.state.buttons[0].disabled = false;
    assert.equal(h.run({ ...args, phase: 'observe' }).code, 'ready');
    assert.equal(h.run({ ...args, phase: 'commit' }).dispatched, true);
    return { ok: true, supported: true, dispatched: true };
  } } });
  const outcome = await h.action({ sendMethod: 'auto' });
  assert.equal(outcome.status, 'unknown', 'A manual message from before final dispatch is not its receipt');
  assert.equal(commits, 1);
  assert.equal(h.state.metrics.clicks, 1);
  assert.equal(h.state.metrics.keys.length, 0);
  assert.equal(h.state.users.length, 1);
  assert.equal(h.state.listenerCount(), 0);
});

test('a missing isolated receipt listener prevents the model submission without fallback', () => {
  const h = fixture();
  const outcome = h.run({ receiptBoundaryToken: randomUUID() });
  assert.equal(outcome.code, 'receipt-unavailable');
  assert.equal(outcome.dispatched, false);
  assert.equal(h.state.metrics.clicks, 0);
  assert.equal(h.state.metrics.keys.length, 0);
});

test('receipt listener cleanup also runs when the worker reply throws', async () => {
  const h = fixture({ dot: true, runtime: { async sendMessage(message) {
    if (message.type === 'CHECK_RUN') return { ok: true, allowed: true };
    assert.equal(message.type, 'COMMIT_RUN');
    throw new Error('synthetic worker reply lost');
  } } });
  assert.equal((await h.action()).status, 'unknown');
  assert.equal(h.state.listenerCount(), 0);
  assert.equal(h.state.metrics.clicks, 0);
});

test('long text enters the one-transaction MAIN editor path and transacts successfully', () => {
  const h = fixture();
  const result = h.run({ phase: 'prepare', prompt: 'SYNTHETIC_LONG_' + 'x'.repeat(2000) });
  assert.equal(result.supported, true);
  assert.equal(result.dispatched, false);
  assert.equal(result.code, 'prepared');
  assert.equal(h.state.metrics.transactions, 1);
});

test('serialized helper synchronously transacts the configured logical lines, then clicks once', async () => {
  const h = fixture({ renderedText: 'stale DOM rendering', onCommit(state) {
    queueMicrotask(() => state.setText('later page rewrite'));
  } });
  const result = h.run();
  assert.equal(result.supported, true);
  assert.equal(result.dispatched, true);
  assert.equal(typeof result.then, 'undefined');
  assert.equal(h.state.metrics.transactions, 1);
  assert.equal(h.state.metrics.clicks, 1);
  assert.deepEqual(h.state.metrics.sent, [h.args.prompt]);
  assert.deepEqual(h.state.metrics.events, ['input', 'change']);
  assert.equal(h.state.metrics.rawWrites, 0);
  await Promise.resolve();
  assert.deepEqual(h.state.view.state.doc.lines, ['later page rewrite']);
});

test('logical text preserves whitespace and blank/trailing lines, normalizing only CRLF/CR', () => {
  const h = fixture();
  assert.equal(h.run({ prompt: '  first\r\n\r\nlast \r\n' }).dispatched, true);
  assert.deepEqual(h.state.metrics.sent, ['  first\n\nlast \n']);
});

test('post-event Send lookup clicks the replacement, not the stale control', () => {
  const h = fixture({ onEvent(type, state) { if (type === 'change') state.replaceButton(); } });
  const old = h.state.buttons[0];
  old.click = () => assert.fail('stale Send was clicked');
  assert.equal(h.run().dispatched, true);
  assert.equal(old.isConnected, false);
  assert.equal(h.state.metrics.clicks, 1);
});

for (const [name, alter] of [
  ['missing view', state => state.removeView()],
  ['wrong view DOM', state => { state.view.dom = {}; }],
  ['destroyed view', state => { state.view.isDestroyed = true; }],
  ['missing dispatch', state => { state.view.dispatch = null; }],
  ['missing paragraph schema', state => { delete state.schema.nodes.paragraph; }],
  ['unsupported transaction', state => { Object.defineProperty(state.view.state, 'tr', { value: {} }); }],
  ['invalid schema document', () => {}],
]) {
  test(`unsupported ${name} never mutates or dispatches`, () => {
    const h = fixture({ invalidDocument: name === 'invalid schema document' });
    alter(h.state);
    const result = h.run();
    assert.equal(result.supported, false);
    assert.equal(result.dispatched, false);
    assert.equal(h.state.metrics.transactions, 0);
    assert.equal(h.state.metrics.focus, 0);
    assert.deepEqual(h.state.metrics.events, []);
    noDispatch(h);
  });
}

for (const [name, alter, args] of [
  ['expired permission', () => {}, { deadline: 100 }],
  ['missing permission deadline', () => {}, { deadline: undefined }],
  ['nonfinite permission deadline', () => {}, { deadline: Infinity }],
  ['invalid method', () => {}, { sendMethod: 'enter' }],
  ['nonstring prompt', () => {}, { prompt: 42 }],
  ['empty prompt', () => {}, { prompt: ' \n' }],
  ['different origin', state => { state.location.href = 'https://other.invalid/dots/conversation'; }],
  ['outside Dot surface', state => { state.location.href = 'https://fixture.invalid/c/conversation'; }],
  ['target mismatch', state => state.setIdentity('account~other~message')],
  ['missing Dot identity', state => state.setIdentity(null)],
  ['unmatched raw Dot identity', state => state.setIdentity('different-raw-message-id')],
  ['attachments', state => state.addAttachment()],
  ['hidden selected file', state => state.files.push({ files: [{}] })],
  ['scoped Stop', state => state.addStop()],
  ['hidden editor', state => { state.editor.style.display = 'none'; }],
  ['readonly editor', state => { state.editor.isContentEditable = false; }],
  ['noneditable view', state => { state.view.editable = false; }],
  ['unbound body composer', state => { state.document.body = state.composer; }],
]) {
  test(`initial ${name} blocks before mutation`, () => {
    const h = fixture({ dot: true });
    alter(h.state);
    assert.equal(h.run(args).dispatched, false);
    assert.equal(h.state.metrics.transactions, 0);
    noDispatch(h);
  });
}

test('Dot identity can be stored only on the visible message body', () => {
  const h = fixture({ dot: true });
  const row = h.state.document.querySelectorAll('article.message-row, [data-message-author-role], article[data-testid^="conversation-turn-"]')[0];
  row.getAttribute = () => null;
  row.querySelector = () => ({ getAttribute: name => name === 'data-message-id' ? 'account~dot~message' : null });
  assert.equal(h.run().dispatched, true);
  assert.equal(h.state.metrics.clicks, 1);
});

test('last precommit guard catches changes during detached transaction construction', () => {
  const h = fixture({ onPrepare: state => state.addAttachment() });
  assert.equal(h.run().dispatched, false);
  assert.equal(h.state.metrics.transactions, 0);
  noDispatch(h);
});

for (const stage of ['commit', 'focus', 'input', 'change']) {
  for (const [name, change] of [
    ['page', state => { state.location.href = 'https://other.invalid/dots/conversation'; }],
    ['target', state => state.setIdentity('other~dot~message')],
    ['attachment', state => state.addAttachment()],
    ['Stop', state => state.addStop()],
    ['expiry', state => state.setTime(1000)],
    ['editor', state => state.replaceEditor()],
    ['public view', state => state.removeView()],
    ['editability', state => { state.view.editable = false; }],
  ]) {
    test(`${name} change at ${stage} prevents submission without retry`, () => {
      const h = fixture({ dot: true,
        onCommit: stage === 'commit' ? change : undefined,
        onFocus: stage === 'focus' ? change : undefined,
        onEvent(type, state) { if (type === stage) change(state); },
      });
      assert.equal(h.run().dispatched, false);
      assert.equal(h.state.metrics.transactions, 1);
      noDispatch(h);
    });
  }
}

test('ordinary URL comparison ignores query, hash, and trailing slashes', () => {
  const h = fixture();
  h.state.location.href += '/?composer=1#active';
  assert.equal(h.run().dispatched, true);
  const other = fixture();
  other.state.location.href += '/other';
  assert.equal(other.run().dispatched, false);
  noDispatch(other);
});

test('Dot commits keep the exact conversation path and current identity', () => {
  for (const targetIdentity of ['account~dot', undefined]) {
    const h = fixture({ dot: true, onEvent(type, state) {
      if (type === 'input') state.location.href = 'https://fixture.invalid/dots/conversation/?q=1#active';
    } });
    assert.equal(h.run({ targetIdentity }).dispatched, true);
    assert.deepEqual(h.state.metrics.sent, [h.args.prompt]);
    const mismatch = fixture({ dot: true, onEvent(type, state) {
      if (type === 'input') state.setIdentity('account~other~message');
    } });
    assert.equal(mismatch.run({ targetIdentity }).dispatched, false);
    noDispatch(mismatch);
    const redirected = fixture({ dot: true, onEvent(type, state) {
      if (type === 'input') state.location.href = 'https://fixture.invalid/dots/rewritten';
    } });
    assert.equal(redirected.run({ targetIdentity }).dispatched, false);
    noDispatch(redirected);
  }
});

for (const stage of ['commit', 'focus', 'input', 'change']) {
  test(`content rewrite at ${stage} reasserts configured text instead of vetoing the send`, () => {
    const rewrite = state => state.setText('intervening page-controlled content');
    const h = fixture({
      onCommit(state) { if (stage === 'commit' && state.metrics.transactions === 1) rewrite(state); },
      onFocus: stage === 'focus' ? rewrite : undefined,
      onEvent(type, state) { if (type === stage) rewrite(state); },
    });
    assert.equal(h.run().dispatched, true);
    assert.equal(h.state.metrics.transactions, 2);
    assert.equal(h.state.metrics.clicks, 1);
    assert.deepEqual(h.state.metrics.sent, [h.args.prompt]);
    assert.deepEqual(h.state.metrics.events, ['input', 'change']);
  });
}

test('DOM-only success without synchronous EditorView state update exhausts one correction, never submits', () => {
  const h = fixture({ ignoreTransaction: true });
  assert.equal(h.run().dispatched, false);
  assert.equal(h.state.metrics.transactions, 2);
  noDispatch(h);
});

for (const dot of [false, true]) {
  test(`persistent MAIN adopts changed prepared model once without rewriting it (dot=${dot})`, () => {
    const adopted = 'SYNTHETIC adopted prepared text\nsecond line';
    const h = fixture({ dot, onCommit(state) { state.setText(adopted); } });
    const token = randomUUID(), args = { persistentDelivery: true, receiptBoundaryToken: token };
    let boundary;
    h.state.document.addEventListener('agent-continue-receipt-' + token, event => {
      boundary = h.state.view.state.doc.lines.join('\n');
      event.preventDefault();
    });
    assert.equal(h.run({ ...args, phase: 'prepare' }).code, 'prepared');
    h.state.setText(adopted + '\nchanged while waiting');
    assert.equal(h.run({ ...args, phase: 'prepare' }).code, 'prepared');
    assert.equal(h.run({ ...args, phase: 'observe' }).code, 'ready');
    assert.equal(h.run({ ...args, phase: 'commit' }).dispatched, true);
    assert.equal(h.run({ ...args, phase: 'commit' }).code, 'already-dispatched');
    assert.equal(h.state.metrics.transactions, 1);
    assert.equal(h.state.metrics.clicks, 1);
    assert.equal(boundary, adopted + '\nchanged while waiting');
    assert.deepEqual(h.state.metrics.sent, [boundary]);
  });

  test(`persistent MAIN never adopts an untouched draft after an ignored initial write (dot=${dot})`, () => {
    const h = fixture({ dot, ignoreTransaction: true });
    assert.equal(h.run({ persistentDelivery: true, receiptBoundaryToken: randomUUID(), phase: 'prepare' }).dispatched, false);
    noDispatch(h);
    assert.equal(h.state.view.state.doc.lines.join('\n'), 'old unsent text');
  });

  test(`persistent MAIN replacing state alone cannot prove an ignored write was applied (dot=${dot})`, () => {
    const h = fixture({ dot, ignoreTransaction: true, onCommit(state) { state.setText('old unsent text'); } });
    assert.equal(h.run({ persistentDelivery: true, receiptBoundaryToken: randomUUID(), phase: 'prepare' }).code, 'composer-unstable');
    noDispatch(h);
    assert.equal(h.state.metrics.transactions, 2);
  });

  test(`persistent MAIN empty restoration remains unsubmitted without an unbounded write loop (dot=${dot})`, () => {
    const h = fixture({ dot, onCommit(state) { state.setText(''); } });
    const args = { persistentDelivery: true, receiptBoundaryToken: randomUUID() };
    for (const phase of ['prepare', 'prepare', 'commit']) {
      assert.equal(h.run({ ...args, phase }).dispatched, false);
    }
    assert.equal(h.state.view.state.doc.lines.join('\n'), '');
    assert.equal(h.state.metrics.transactions, 2);
    noDispatch(h);
  });

  for (const guard of [...(dot ? ['identity'] : []), 'pause-deadline', 'attachment', 'manual']) {
    test(`persistent MAIN adopted preparation still respects ${guard} (dot=${dot})`, () => {
      const h = fixture({ dot });
      const args = { persistentDelivery: true, receiptBoundaryToken: randomUUID() };
      assert.equal(h.run({ ...args, phase: 'prepare' }).code, 'prepared');
      h.state.setText('SYNTHETIC adopted prepared content');
      if (guard === 'identity') h.state.setIdentity('another~dot~message');
      if (guard === 'pause-deadline') h.state.setTime(1000);
      if (guard === 'attachment') h.state.addAttachment();
      if (guard === 'manual') {
        const send = h.state.buttons[0];
        send.closest = selector => selector.includes('send-button') ? send : null;
        h.state.emit('click', { target: send });
        h.state.setText('');
      }
      const outcome = h.run({ ...args, phase: 'commit' });
      assert.equal(outcome.dispatched, false);
      if (guard === 'manual') assert.equal(outcome.code, 'manual-submission');
      assert.equal(h.state.metrics.transactions, 1);
      noDispatch(h);
    });
  }

  test(`persistent MAIN refuses model mutation after the receipt boundary without dispatch (dot=${dot})`, () => {
    const h = fixture({ dot });
    const token = randomUUID(), args = { persistentDelivery: true, receiptBoundaryToken: token };
    assert.equal(h.run({ ...args, phase: 'prepare' }).code, 'prepared');
    h.state.setText('SYNTHETIC adopted before boundary');
    h.state.document.addEventListener('agent-continue-receipt-' + token, event => {
      event.preventDefault();
      h.state.setText('SYNTHETIC changed after boundary');
    });
    assert.equal(h.run({ ...args, phase: 'commit' }).dispatched, false);
    noDispatch(h);
    assert.equal(h.state.metrics.transactions, 1);
  });

  test(`persistent MAIN adopted text is confirmed through the original isolated receipt boundary (dot=${dot})`, async () => {
    const adopted = 'SYNTHETIC adopted prepared payload\nwith a second line';
    let h, workerFailure;
    h = fixture({ dot, renderedText: state => state.view.state.doc.lines.join('\n'),
      onCommit(state) { state.setText(adopted); },
      onClick(state) { state.addUserMessage(state.metrics.sent.at(-1), 'account~dot~adopted-new-user'); },
      runtime: { async sendMessage(message) {
        if (message.type === 'CHECK_RUN') return { ok: true, allowed: true };
        if (message.type === 'WAIT_RUN') { h.state.advanceTime(message.delayMs); return { ok: true, allowed: true }; }
        if (['PAGE_RESULT', 'MANUAL_SUBMISSION'].includes(message.type)) return { ok: true };
        assert.equal(message.type, 'COMMIT_RUN');
        const args = { persistentDelivery: true, receiptBoundaryToken: message.receiptBoundaryToken, deadline: 10000 };
        try {
          assert.equal(h.run({ ...args, phase: 'prepare' }).code, 'prepared');
          assert.equal(h.run({ ...args, phase: 'observe' }).code, 'ready');
          const committed = h.run({ ...args, phase: 'commit' });
          assert.equal(committed.dispatched, true, JSON.stringify(committed));
        } catch (error) { workerFailure = error; throw error; }
        return { ok: true, supported: true, dispatched: true };
      } } });
    const outcome = await h.action({ persistentDelivery: true });
    assert.ifError(workerFailure);
    assert.equal(outcome.status, 'sent', JSON.stringify({ outcome, sent: h.state.metrics.sent }));
    assert.equal(h.state.metrics.transactions, 1);
    assert.equal(h.state.metrics.clicks, 1);
    assert.deepEqual(h.state.metrics.sent, [adopted]);
    assert.equal(h.state.listenerCount(), 0);
    assert.equal(JSON.stringify(outcome.diagnosticProgress).includes('SYNTHETIC'), false);
  });
}

for (const [dot, sendMethod, ctrl, clicks] of [
  [false, 'auto', false, 0], [true, 'auto', true, 0],
  [false, 'ctrl-enter', true, 0], [true, 'ctrl-enter', true, 0],
  [true, 'button', null, 0],
]) {
  test(`no scoped Send: ${dot ? 'Dot' : 'ordinary'} ${sendMethod} keeps explicit fallback semantics`, () => {
    const h = fixture({ dot, noSend: true });
    const result = h.run({ sendMethod });
    assert.equal(result.dispatched, ctrl !== null);
    assert.equal(h.state.metrics.clicks, clicks);
    assert.deepEqual(h.state.metrics.keys.map(event => event.type), ctrl === null ? [] : ['keydown', 'keyup']);
    for (const event of h.state.metrics.keys) {
      assert.equal(event.ctrlKey, ctrl);
      assert.equal(event.key, 'Enter');
      assert.equal(event.code, 'Enter');
      assert.equal(event.keyCode, 13);
      assert.equal(event.which, 13);
      assert.equal(event.bubbles, true);
      assert.equal(event.composed, true);
      assert.equal(event.metaKey || event.altKey || event.shiftKey, false);
    }
  });
}

test('auto prefers scoped Send; ctrl-enter never clicks an available Send', () => {
  const auto = fixture({ dot: true });
  assert.equal(auto.run({ sendMethod: 'auto' }).dispatched, true);
  assert.equal(auto.state.metrics.clicks, 1);
  assert.deepEqual(auto.state.metrics.keys, []);
  const keyboard = fixture();
  assert.equal(keyboard.run({ sendMethod: 'ctrl-enter' }).dispatched, true);
  assert.equal(keyboard.state.metrics.clicks, 0);
  assert.equal(keyboard.state.metrics.keys.length, 2);
});

test('model preparation and read-only readiness wait for delayed Send before one commit', () => {
  const h = fixture({ dot: true, disabled: true });
  const prepared = h.run({ phase: 'prepare', sendMethod: 'auto' });
  assert.equal(prepared.code, 'prepared');
  assert.equal(prepared.supported, true);
  assert.equal(prepared.dispatched, false);
  noDispatch(h);
  const before = structuredClone(h.state.metrics);
  const waiting = h.run({ phase: 'observe', sendMethod: 'auto' });
  assert.equal(waiting.code, 'waiting-send');
  assert.equal(waiting.dispatched, false);
  assert.deepEqual(h.state.metrics, before, 'readiness cannot modify the model, focus or events');
  h.state.buttons[0].disabled = false;
  assert.equal(h.run({ phase: 'observe', sendMethod: 'auto' }).code, 'ready');
  h.state.setText('PAGE_CHANGED_WHILE_WAITING');
  assert.equal(h.run({ phase: 'commit', sendMethod: 'auto' }).dispatched, true);
  assert.equal(h.state.metrics.clicks, 1);
  assert.deepEqual(h.state.metrics.keys, []);
  assert.deepEqual(h.state.metrics.sent, [h.args.prompt]);
  assert.deepEqual(h.state.metrics.events, before.events, 'Final model correction cannot repeat the input/restore cycle');
});

for (const dot of [false, true]) {
  for (const kind of ['composer-tool', 'prevented-enter', 'ime-enter', 'repeated-shift-enter', 'untrusted-enter']) {
    test(`non-send Enter does not seal a prepared manual reservation (${kind}, dot=${dot})`, () => {
      const h = fixture({ dot });
      const token = randomUUID();
      const args = { receiptBoundaryToken: token };
      assert.equal(h.run({ ...args, phase: 'prepare' }).code, 'prepared');
      let target = h.state.editor;
      if (kind === 'composer-tool') {
        h.state.addButton('Attach files');
        target = h.state.buttons.at(-1);
      }
      h.state.emit('keydown', { target, key: 'Enter', ctrlKey: dot,
        ...(kind === 'prevented-enter' ? { defaultPrevented: true } : {}),
        ...(kind === 'ime-enter' ? { keyCode: 229, isComposing: false } : {}),
        ...(kind === 'repeated-shift-enter' ? { repeat: true, shiftKey: true } : {}),
        ...(kind === 'untrusted-enter' ? { isTrusted: false } : {}),
      });
      assert.equal(h.run({ ...args, phase: 'observe' }).code, 'ready');
      h.state.document.addEventListener('agent-continue-receipt-' + token, event => event.preventDefault());
      assert.equal(h.run({ ...args, phase: 'commit' }).code, 'dispatched');
      assert.equal(h.run({ ...args, phase: 'commit' }).code, 'already-dispatched');
      assert.equal(h.state.metrics.clicks, 1);
      assert.deepEqual(h.state.metrics.sent, [h.args.prompt]);
    });
  }
  test(`trusted editor Send still fences every phase before a remount retry (dot=${dot})`, () => {
    const h = fixture({ dot });
    const args = { receiptBoundaryToken: randomUUID() };
    assert.equal(h.run({ ...args, phase: 'prepare' }).code, 'prepared');
    h.state.emit('keydown', { target: h.state.editor, key: 'Enter', ctrlKey: dot });
    h.state.setText('');
    h.state.remountPreparedEditor();
    for (const phase of ['observe', 'prepare', 'commit']) {
      assert.equal(h.run({ ...args, phase }).code, 'manual-submission');
    }
    assert.equal(h.state.metrics.transactions, 1);
    noDispatch(h);
  });
}

for (const dot of [false, true]) {
  test(`trusted repeated Enter fences prepared model writes after a manual send (dot=${dot})`, () => {
    const h = fixture({ dot });
    const args = { receiptBoundaryToken: randomUUID() };
    assert.equal(h.run({ ...args, phase: 'prepare' }).code, 'prepared');
    h.state.emit('keydown', { target: h.state.editor, key: 'Enter', ctrlKey: dot, repeat: true });
    h.state.setText('');
    h.state.remountPreparedEditor();
    for (const phase of ['observe', 'prepare', 'commit'])
      assert.equal(h.run({ ...args, phase }).code, 'manual-submission');
    assert.equal(h.state.metrics.transactions, 1, '人工按键发送后不得重新填入');
    noDispatch(h);
  });
}

for (const viewOnly of [false, true]) {
  test(`a restored prepared model is activated once for its replacement binding (viewOnly=${viewOnly})`, () => {
    const h = fixture({ disabled: true, onEvent(type, state) {
      if (type === 'input') state.buttons[0].disabled = false;
    } });
    const token = randomUUID();
    const args = { receiptBoundaryToken: token };
    assert.equal(h.run({ ...args, phase: 'prepare' }).code, 'prepared');
    h.state.remountPreparedEditor(viewOnly);
    const before = structuredClone(h.state.metrics);
    const observation = h.run({ ...args, phase: 'observe' });
    assert.equal(observation.code, 'composer-changed');
    assert.equal(observation.supported, true);
    assert.equal(observation.dispatched, false);
    assert.deepEqual(h.state.metrics, before, 'Remount observation must remain read-only.');
    assert.equal(h.run({ ...args, phase: 'prepare' }).code, 'prepared');
    assert.equal(h.state.metrics.transactions, 2);
    assert.equal(h.state.buttons[0].disabled, false);
    const prepared = structuredClone(h.state.metrics);
    assert.equal(h.run({ ...args, phase: 'prepare' }).code, 'prepared');
    assert.equal(h.run({ ...args, phase: 'observe' }).code, 'ready');
    assert.deepEqual(h.state.metrics, prepared, 'Same-binding retries must not restart activation.');
    h.state.document.addEventListener('agent-continue-receipt-' + token, event => event.preventDefault());
    assert.equal(h.run({ ...args, phase: 'commit' }).code, 'dispatched');
    h.state.remountPreparedEditor();
    assert.equal(h.run({ ...args, phase: 'prepare' }).code, 'already-dispatched');
    assert.equal(h.state.metrics.transactions, 2);
    assert.equal(h.state.metrics.clicks, 1);
    assert.deepEqual(h.state.metrics.sent, [h.args.prompt]);
  });
}

for (const dot of [false, true]) {
  test(`persistent model restoration stays within two writes for one token without dispatch (dot=${dot})`, () => {
    const h = fixture({ dot, onCommit(state) {
      state.setText('page restored draft');
    } });
    const args = { receiptBoundaryToken: randomUUID() };
    const outcomes = ['prepare', 'prepare', 'commit'].map(phase => h.run({ ...args, phase }));
    for (const outcome of outcomes) assert.equal(outcome.dispatched, false);
    noDispatch(h);
    assert.equal(h.state.view.state.doc.lines.join('\n'), 'page restored draft');
    assert.ok(h.state.metrics.transactions <= 2, `Expected at most two model writes, got ${h.state.metrics.transactions}`);
  });
}

for (const dot of [false, true]) {
  for (const input of ['click', 'enter']) {
    for (const phase of ['prepare', 'commit']) {
      test(`unstable preparation fences ${phase} after trusted ${input} with lost notification (dot=${dot})`, () => {
        const h = fixture({ dot, onCommit(state) {
          state.setText('page restored draft');
        } });
        const args = { receiptBoundaryToken: randomUUID() };
        const unstable = h.run({ ...args, phase: 'prepare' });
        assert.equal(unstable.code, 'composer-unstable');
        assert.equal(unstable.dispatched, false);
        assert.equal(h.state.metrics.transactions, 2);

        h.state.setText(h.args.prompt);
        if (input === 'click') {
          const send = h.state.buttons[0];
          send.closest = selector => selector.includes('send-button') ? send : null;
          h.state.emit('click', { target: send });
        } else {
          h.state.emit('keydown', { target: h.state.editor, key: 'Enter', ctrlKey: dot });
        }
        h.state.setText('');
        h.state.advanceTime(301);
        const before = h.state.metrics.transactions;
        const retry = h.run({ ...args, phase });
        assert.equal(h.state.metrics.transactions, before, 'A lost notification must not permit another model write');
        assert.equal(h.state.view.state.doc.lines.join('\n'), '');
        assert.equal(retry.code, 'manual-submission');
        assert.equal(retry.dispatched, false);
        noDispatch(h);
      });
    }
  }
}

test('observation preserves explicit keyboard choice without changing a disabled model', () => {
  const h = fixture({ disabled: true });
  const before = structuredClone(h.state.metrics);
  assert.equal(h.run({ phase: 'observe', sendMethod: 'ctrl-enter' }).code, 'ready');
  assert.deepEqual(h.state.metrics, before);
  assert.equal(h.run({ phase: 'invalid' }).code, 'invalid-phase');
  noDispatch(h);
});
test('a previously observed Send can disappear temporarily without triggering keyboard fallback', () => {
  const h = fixture({ dot: true, disabled: true });
  assert.equal(h.run({ phase: 'prepare', sendMethod: 'auto' }).hasSend, true);
  for (const send of h.state.buttons) send.isConnected = false;
  assert.equal(h.run({ phase: 'observe', sendMethod: 'auto', requireButton: true }).code, 'waiting-send');
  assert.equal(h.run({ phase: 'commit', sendMethod: 'auto', requireButton: true }).dispatched, false);
  noDispatch(h);
  h.state.replaceButton();
  h.state.buttons[0].disabled = false;
  assert.equal(h.run({ phase: 'commit', sendMethod: 'auto', requireButton: true }).method, 'button');
  assert.equal(h.state.metrics.clicks, 1);
  assert.deepEqual(h.state.metrics.keys, []);
});
test('Send present at final commit entry remains required if the corrective transaction unmounts it', () => {
  const h = fixture({ dot: true, disabled: true, onCommit(state) {
    for (const send of state.buttons) send.isConnected = false;
  } });
  assert.equal(h.run({ phase: 'commit', sendMethod: 'auto', requireButton: false }).code, 'waiting-send');
  assert.equal(h.state.metrics.transactions, 1);
  assert.deepEqual(h.state.view.state.doc.lines.join('\n'), h.args.prompt);
  noDispatch(h);
});

test('disabled Send blocks button-only but does not block keyboard-only', () => {
  const h = fixture({ disabled: true });
  assert.equal(h.run().dispatched, false);
  noDispatch(h);
  const keyboard = fixture({ disabled: true });
  assert.equal(keyboard.run({ sendMethod: 'ctrl-enter' }).dispatched, true);
  assert.equal(keyboard.state.metrics.keys.length, 2);
});

test('missing user-scoped Send never borrows a document-wide or unrelated control', () => {
  const h = fixture({ noSend: true });
  h.state.addButton('Send feedback');
  assert.equal(h.run().dispatched, false);
  noDispatch(h);
});

test('ambiguous enabled scoped Send controls fail closed instead of picking one', () => {
  const h = fixture();
  h.state.addButton('Send message');
  assert.equal(h.run({ sendMethod: 'auto' }).dispatched, false);
  noDispatch(h);
});

test('throwing submission is marked attempted and never followed by keyboard fallback', () => {
  const h = fixture({ onClick() { throw new Error('secret prompt/body in exception'); } });
  const result = h.run({ sendMethod: 'auto' });
  assert.equal(result.dispatched, true);
  assert.equal(h.state.metrics.clicks, 1);
  assert.deepEqual(h.state.metrics.keys, []);
  assert.doesNotMatch(JSON.stringify(result), /secret|prompt|body|configured|fixture\.invalid/);
});

test('outcome is content-free attempt evidence, not a send receipt', () => {
  const h = fixture();
  const result = h.run();
  assert.deepEqual(Object.keys(result).sort(), ['code', 'dispatched', 'method', 'supported']);
  assert.equal(result.code, 'dispatched');
  assert.equal(result.method, 'button');
  assert.doesNotMatch(JSON.stringify(result), /configured|old unsent|fixture\.invalid|sent|confirmed/);
});

test('floating overlay editor inside role="dialog" is ignored so main composer dispatches cleanly', () => {
  const h = fixture({ dot: true });
  h.state.addEditor();
  const overlayEditor = h.state.document.querySelectorAll('[data-composer-input]')[1];
  overlayEditor.closest = selector => selector.includes('[role="dialog"]') ? {} : null;
  const result = h.run();
  assert.equal(result.dispatched, true);
  assert.equal(result.code, 'dispatched');
  assert.equal(h.state.metrics.clicks, 1);
});

test('sole visible overlay editor refuses to hijack when a non-overlay main editor exists behind it', () => {
  const h = fixture({ dot: true });
  h.state.editor.style.display = 'none';
  h.state.addEditor();
  const overlayEditor = h.state.document.querySelectorAll('[data-composer-input]')[1];
  overlayEditor.closest = selector => selector.includes('[role="dialog"]') ? {} : null;
  const result = h.run();
  assert.equal(result.dispatched, false);
  assert.equal(result.code, 'composer-unavailable');
  noDispatch(h);
});

test('multiple visible editors disambiguate primary composer over stray, inline turn, and higher editors', () => {
  // 1. Stray secondary editor without composer controls does not block main composer
  {
    const h = fixture({ dot: true });
    h.state.addEditor();
    const result = h.run();
    assert.equal(result.dispatched, true);
    assert.equal(result.code, 'dispatched');
    assert.equal(h.state.metrics.clicks, 1);
  }
  // 2. Inline turn editor inside article[data-turn] is excluded in favor of primary composer
  {
    const h = fixture({ dot: false });
    h.state.addEditor();
    const inlineTurnEditor = h.state.document.querySelectorAll('#prompt-textarea')[1];
    inlineTurnEditor.closest = selector => selector.includes('article[data-turn]') ? {} : null;
    inlineTurnEditor.getBoundingClientRect = () => ({ top: 900, width: 300, height: 40 });
    h.state.editor.getBoundingClientRect = () => ({ top: 500, width: 300, height: 40 });
    const result = h.run();
    assert.equal(result.dispatched, true);
    assert.equal(result.code, 'dispatched');
    assert.equal(h.state.metrics.clicks, 1);
  }
  // 3. Bottom-most / antisymmetric tie-break picks primary editor when both have composer signals
  {
    const h = fixture({ dot: false });
    h.state.addEditor();
    const otherEditor = h.state.document.querySelectorAll('#prompt-textarea')[1];
    otherEditor.closest = selector => selector.includes('form[data-chatgpt-composer]') ? {} : null;
    otherEditor.getBoundingClientRect = () => ({ top: 100, width: 300, height: 40 });
    h.state.editor.getBoundingClientRect = () => ({ top: 600, width: 300, height: 40 });
    const result = h.run();
    assert.equal(result.dispatched, true);
    assert.equal(h.state.metrics.clicks, 1);
  }
  // 4. Mock elements without getBoundingClientRect or compareDocumentPosition tie-break antisymmetrically via reverse pool index
  {
    const h = fixture({ dot: false, noSend: true });
    h.state.addEditor();
    const later = h.state.document.querySelectorAll('#prompt-textarea')[1];
    h.state.editor.closest = () => null;
    later.closest = () => null;
    // With equal top=0 and no compareDocumentPosition, later DOM index wins (not h.state.editor -> unsupported-view/composer-unavailable, never crashes)
    const result = h.run({ sendMethod: 'ctrl-enter' });
    assert.equal(result.dispatched, false);
    assert.ok(['composer-unavailable', 'unsupported-view'].includes(result.code), JSON.stringify(result));
  }
});

test('Dot trailing icon-only SVG button inside [data-composer-footer-responsive] is clicked without promoting left +/attach buttons', () => {
  const h = fixture({ dot: true, noSend: true });
  let plusClicks = 0;
  let arrowClicks = 0;
  const plusBtn = {
    nodeType: 1, tagName: 'BUTTON', isConnected: true, disabled: false, parentElement: h.state.composer,
    style: { display: 'block', visibility: 'visible', opacity: '1' },
    childNodes: [{ nodeType: 3, data: '+' }],
    getAttribute: () => null,
    getClientRects: () => [{}],
    closest: () => null,
    querySelector: () => null,
    click() { plusClicks++; },
  };
  const arrowBtn = {
    nodeType: 1, tagName: 'BUTTON', isConnected: true, disabled: false, parentElement: h.state.composer,
    style: { display: 'block', visibility: 'visible', opacity: '1' },
    childNodes: [{ nodeType: 1, tagName: 'svg', childNodes: [{ nodeType: 1, tagName: 'title', childNodes: [{ nodeType: 3, data: 'arrow-up' }] }] }],
    getAttribute: () => null,
    getClientRects: () => [{}],
    closest: () => null,
    querySelector: sel => sel === 'svg' ? {} : null,
    click() { arrowClicks++; h.state.metrics.clicks++; h.state.metrics.sent.push(h.state.view.state.doc.lines.join('\n')); },
  };
  const origContains = h.state.composer.contains;
  h.state.composer.contains = el => origContains(el) || el === plusBtn || el === arrowBtn;
  h.state.composer.querySelector = sel => sel === '[data-composer-footer-responsive]' ? {
    querySelectorAll: q => q === 'button' ? [plusBtn, arrowBtn] : [],
  } : null;

  const obs = h.run({ phase: 'observe', sendMethod: 'button' });
  assert.equal(obs.code, 'ready');
  assert.equal(obs.hasSend, true);

  const committed = h.run({ phase: 'commit', sendMethod: 'button' });
  assert.equal(committed.code, 'dispatched');
  assert.equal(committed.method, 'button');
  assert.equal(plusClicks, 0);
  assert.equal(arrowClicks, 1);

  // If trailing button is a voice/mic icon (excluded by title), left '+' button is NEVER promoted
  const hNoArrow = fixture({ dot: true, noSend: true });
  const micTrailing = {
    ...arrowBtn,
    parentElement: hNoArrow.state.composer,
    getAttribute: name => name === 'title' ? 'Dictate voice' : null,
  };
  const origContains2 = hNoArrow.state.composer.contains;
  hNoArrow.state.composer.contains = el => origContains2(el) || el === plusBtn || el === micTrailing;
  hNoArrow.state.composer.querySelector = sel => sel === '[data-composer-footer-responsive]' ? {
    querySelectorAll: q => q === 'button' ? [plusBtn, micTrailing] : [],
  } : null;
  const rejected = hNoArrow.run({ phase: 'commit', sendMethod: 'button' });
  assert.equal(rejected.dispatched, false);
  assert.equal(plusClicks, 0);
});

test('vanilla pmViewDesc view runs prepare, observe, and commit with modelCommitKind=prosemirror', () => {
  const h = fixture({ dot: true, pmViewDesc: true, disabled: true });
  const token = randomUUID();
  const args = { sendMethod: 'auto', receiptBoundaryToken: token };
  const prepared = h.run({ ...args, phase: 'prepare' });
  assert.equal(prepared.code, 'prepared');
  assert.equal(prepared.supported, true);
  assert.equal(prepared.dispatched, false);
  assert.equal(prepared.diagnosticProgress.observations.modelCommitKind, 'prosemirror');
  assert.equal(h.state.metrics.transactions, 1);

  const waiting = h.run({ ...args, phase: 'observe' });
  assert.equal(waiting.code, 'waiting-send');
  assert.equal(waiting.diagnosticProgress.observations.modelCommitKind, 'prosemirror');
  h.state.buttons[0].disabled = false;
  const ready = h.run({ ...args, phase: 'observe' });
  assert.equal(ready.code, 'ready');
  assert.equal(ready.diagnosticProgress.observations.modelCommitKind, 'prosemirror');

  h.state.document.addEventListener('agent-continue-receipt-' + token, event => event.preventDefault());
  const committed = h.run({ ...args, phase: 'commit' });
  assert.equal(committed.code, 'dispatched');
  assert.equal(committed.supported, true);
  assert.equal(committed.dispatched, true);
  assert.equal(committed.method, 'button');
  assert.equal(committed.diagnosticProgress.observations.modelCommitKind, 'prosemirror');
  assert.equal(h.state.metrics.transactions, 1);
  assert.equal(h.state.metrics.clicks, 1);
  assert.deepEqual(h.state.metrics.sent, [h.args.prompt]);
});

test('Tiptap editor.view takes precedence over pmViewDesc.view and reports modelCommitKind=tiptap', () => {
  const h = fixture({ dot: true });
  let pmDispatches = 0;
  h.state.editor.pmViewDesc = {
    view: {
      dom: h.state.editor,
      editable: true,
      isDestroyed: false,
      state: h.state.view.state,
      dispatch() { pmDispatches++; },
    },
  };
  const token = randomUUID();
  h.state.document.addEventListener('agent-continue-receipt-' + token, event => event.preventDefault());
  const committed = h.run({ receiptBoundaryToken: token });
  assert.equal(committed.code, 'dispatched');
  assert.equal(committed.diagnosticProgress.observations.modelCommitKind, 'tiptap');
  assert.equal(pmDispatches, 0);
  assert.equal(h.state.metrics.transactions, 1);
  assert.equal(h.state.metrics.clicks, 1);
});

for (const [name, alter] of [
  ['missing both views', state => state.removeView()],
  ['wrong pmViewDesc view DOM', state => { state.view.dom = {}; }],
  ['destroyed pmViewDesc view', state => { state.view.isDestroyed = true; }],
  ['missing pmViewDesc dispatch', state => { state.view.dispatch = null; }],
  ['missing pmViewDesc paragraph create', state => { delete state.schema.nodes.paragraph.create; }],
  ['missing pmViewDesc schema text', state => { delete state.schema.text; }],
  ['missing editor focus', state => { state.editor.focus = null; }],
]) {
  test(`unsupported-view (${name}) reports modelCommitKind=unsupported without mutation`, () => {
    const h = fixture({ dot: true, pmViewDesc: true });
    alter(h.state);
    const result = h.run({ receiptBoundaryToken: randomUUID() });
    assert.equal(result.supported, false);
    assert.equal(result.dispatched, false);
    assert.equal(result.code, 'unsupported-view');
    assert.equal(result.modelCommitKind, 'unsupported');
    assert.equal(result.diagnosticProgress.observations.modelCommitKind, 'unsupported');
    assert.equal(h.state.metrics.transactions, 0);
    assert.equal(h.state.metrics.focus, 0);
    assert.deepEqual(h.state.metrics.events, []);
    noDispatch(h);
  });
}

for (const stage of ['commit', 'focus', 'input', 'change']) {
  for (const [name, change] of [
    ['cleared pmViewDesc', state => { delete state.editor.pmViewDesc; }],
    ['replaced pmViewDesc view', state => { state.editor.pmViewDesc = { view: { ...state.view } }; }],
  ]) {
    test(`${name} at ${stage} returns view-changed without dispatch`, () => {
      const h = fixture({
        dot: true,
        pmViewDesc: true,
        onCommit: stage === 'commit' ? change : undefined,
        onFocus: stage === 'focus' ? change : undefined,
        onEvent(type, state) { if (type === stage) change(state); },
      });
      const result = h.run({ receiptBoundaryToken: randomUUID() });
      assert.equal(result.dispatched, false);
      assert.equal(result.code, 'view-changed');
      assert.equal(result.diagnosticProgress.observations.modelCommitKind, 'prosemirror');
      assert.equal(h.state.metrics.transactions, 1);
      noDispatch(h);
    });
  }
}

test('Tiptap view does not silently switch to pmViewDesc when editor.editor changes mid-commit', () => {
  const h = fixture({
    dot: true,
    onCommit(state) {
      state.editor.pmViewDesc = { view: state.view };
      delete state.editor.editor;
    },
  });
  const result = h.run({ receiptBoundaryToken: randomUUID() });
  assert.equal(result.dispatched, false);
  assert.equal(result.code, 'view-changed');
  assert.equal(result.diagnosticProgress.observations.modelCommitKind, 'tiptap');
  noDispatch(h);
});

for (const input of ['click', 'enter']) {
  test(`manualIntent fences prepared vanilla pmViewDesc delivery on trusted ${input}`, () => {
    const h = fixture({ dot: true, pmViewDesc: true });
    const args = { receiptBoundaryToken: randomUUID() };
    const prepared = h.run({ ...args, phase: 'prepare' });
    assert.equal(prepared.code, 'prepared');
    assert.equal(prepared.diagnosticProgress.observations.modelCommitKind, 'prosemirror');
    if (input === 'click') {
      const send = h.state.buttons[0];
      send.closest = selector => selector.includes('send-button') ? send : null;
      h.state.emit('click', { target: send });
    } else {
      h.state.emit('keydown', { target: h.state.editor, key: 'Enter', ctrlKey: true });
    }
    h.state.setText('');
    h.state.remountPreparedEditor();
    for (const phase of ['observe', 'prepare', 'commit']) {
      const outcome = h.run({ ...args, phase });
      assert.equal(outcome.code, 'manual-submission');
      assert.equal(outcome.diagnosticProgress.counters.manualIntents, 1);
      assert.equal(outcome.diagnosticProgress.observations.manualPending, true);
    }
    assert.equal(h.state.metrics.transactions, 1);
    noDispatch(h);
  });
}

test('manualIntent ignores trusted click when vanilla pmViewDesc is missing or destroyed', () => {
  const h = fixture({ dot: true, pmViewDesc: true });
  const token = randomUUID();
  const args = { receiptBoundaryToken: token };
  assert.equal(h.run({ ...args, phase: 'prepare' }).code, 'prepared');
  const savedDesc = h.state.editor.pmViewDesc;
  const send = h.state.buttons[0];
  send.closest = selector => selector.includes('send-button') ? send : null;
  delete h.state.editor.pmViewDesc;
  h.state.emit('click', { target: send });
  h.state.editor.pmViewDesc = { view: { ...h.state.view, isDestroyed: true } };
  h.state.emit('click', { target: send });
  h.state.editor.pmViewDesc = savedDesc;
  h.state.document.addEventListener('agent-continue-receipt-' + token, event => event.preventDefault());
  const committed = h.run({ ...args, phase: 'commit' });
  assert.equal(committed.code, 'dispatched');
  assert.equal(committed.diagnosticProgress.counters.manualIntents, 0);
  assert.equal(committed.diagnosticProgress.observations.modelCommitKind, 'prosemirror');
  assert.equal(h.state.metrics.clicks, 1);
});

test('unsupported-view leaves no stale entry in editor-commit state map', () => {
  const h = fixture({ dot: true });
  h.state.removeView();
  const token = randomUUID();
  const outcome = h.run({ receiptBoundaryToken: token });
  assert.equal(outcome.code, 'unsupported-view');
  assert.equal(outcome.supported, false);
  const states = h.commitStates();
  assert.equal(states.has(token), false, 'unsupported-view must delete freshly created receiptState entry');
  assert.equal(h.state.listenerCount(), 0);
});

test('successful commit clears preparedEditor, preparedComposer, preparedView, and manualEditor refs', () => {
  const h = fixture({ dot: true });
  const token = randomUUID();
  const prepared = h.run({ receiptBoundaryToken: token, phase: 'prepare' });
  assert.equal(prepared.code, 'prepared');
  const beforeCommit = h.commitStates().get(token);
  assert.equal(beforeCommit.preparedEditor, h.state.editor);
  assert.equal(beforeCommit.preparedComposer, h.state.composer);
  assert.equal(beforeCommit.preparedView, h.state.view);
  assert.equal(beforeCommit.manualEditor, h.state.editor);
  const receiptListener = event => event.preventDefault();
  h.state.document.addEventListener('agent-continue-receipt-' + token, receiptListener);
  const committed = h.run({ receiptBoundaryToken: token, phase: 'commit' });
  assert.equal(committed.code, 'dispatched');
  const afterCommit = h.commitStates().get(token);
  assert.equal(afterCommit.dispatched, true);
  assert.equal(afterCommit.preparedEditor, null);
  assert.equal(afterCommit.preparedComposer, null);
  assert.equal(afterCommit.preparedView, null);
  assert.equal(afterCommit.manualEditor, null);
  assert.equal(afterCommit.releaseManualObserver, null);
  h.state.document.removeEventListener('agent-continue-receipt-' + token, receiptListener);
  assert.equal(h.state.listenerCount(), 0);
});
