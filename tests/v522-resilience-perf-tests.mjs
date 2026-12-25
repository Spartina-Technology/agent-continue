// Comprehensive v5.22.0 regression, resilience, and performance test suite covering AC-1..AC-7.
// Synthetic fixtures only — no real user data, credentials, or external network calls.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test, { after, before, describe } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(process.env.EXTENSION_ROOT || path.dirname(here));

const { pageAction } = await import(pathToFileURL(path.join(root, 'adapter.js')));
const { editorCommit } = await import(pathToFileURL(path.join(root, 'editor-commit.js')));
const { setLanguage } = await import(pathToFileURL(path.join(root, 'i18n.js')));
const { DEFAULT_CONFIG } = await import(pathToFileURL(path.join(root, 'config.js')));
const { buildActivityExport } = await import(pathToFileURL(path.join(root, 'activity-export.js')));
const { createDeliveryTrace, updateDeliveryTrace } = await import(pathToFileURL(path.join(root, 'delivery-diagnostics.js')));

const CONTENT_SCRIPT = readFileSync(path.join(root, 'content.js'), 'utf8');
const DIALOG_CLASSIFIER_SCRIPT = readFileSync(path.join(root, 'dialog-classifier.js'), 'utf8');

const playwright = process.env.PLAYWRIGHT_MODULE_PATH
  ? await import(pathToFileURL(path.resolve(process.env.PLAYWRIGHT_MODULE_PATH)).href)
  : await import('playwright');

const DOT_URL = 'https://chatgpt.com/dots/home';
const ORIGINAL_URL = 'https://chatgpt.com/c/synthetic-v522-original';
const OTHER_URL = 'https://chatgpt.com/c/synthetic-v522-other';
const ALARM_NAME = 'agent-continue-heartbeat';

const copy = value => (value === undefined ? undefined : structuredClone(value));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function until(condition, description = 'expected state', timeoutMs = 4000, pollMs = 5) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await delay(pollMs);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

function makeEvent() {
  const listeners = [];
  return {
    listeners,
    addListener(fn) { listeners.push(fn); },
    removeListener(fn) {
      const idx = listeners.indexOf(fn);
      if (idx >= 0) listeners.splice(idx, 1);
    },
    emit(...args) {
      for (const fn of [...listeners]) fn(...args);
    },
  };
}

// ============================================================================
// Synthetic Dot HTML Fixture for Playwright Tests
// ============================================================================
const DOT_FIXTURE_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
body { font: 16px sans-serif; padding: 20px; margin: 0; }
[contenteditable] { min-height: 100px; white-space: pre-wrap; border: 1px solid #888; }
[hidden] { display: none !important; }
</style></head><body>
<main id="conversation">
  <article class="message-row self" data-message-id="acct~dot~Msg~user-0">
    <div class="message-body" data-message-id="acct~dot~Msg~user-0">Initial synthetic user prompt</div>
  </article>
  <article class="message-row" data-message-id="acct~dot~Msg~assistant-0">
    <div class="message-body" data-message-id="acct~dot~Msg~assistant-0">Initial synthetic assistant reply</div>
  </article>
</main>
<div data-composer-root>
  <div data-composer-body>
    <div data-composer-input>
      <div data-composer-markdown contenteditable="true" role="textbox" aria-label="Message"></div>
    </div>
    <div id="attachment-slot"></div>
    <button type="button" aria-label="Send" disabled>Send</button>
  </div>
</div>
<script>
window.fixture = {
  checks: 0,
  waitRuns: [],
  sends: 0,
  nextMsgSeq: 0,
  inputs: 0,
  deletes: 0,
  clicks: 0,
  allowed: true,
  sentTexts: [],
  onWaitRun: null,
};
const logicalText = root => {
  const blocks = new Set(['DIV', 'P']);
  const read = node => {
    if (node.nodeType === Node.TEXT_NODE) return node.data;
    if (node.nodeName === 'BR') return '\\n';
    const children = [...node.childNodes];
    if (children.length === 1 && children[0].nodeName === 'BR' && (node === root || blocks.has(node.nodeName))) return '';
    return children.reduce((text, child, index) => {
      const boundary = index > 0 && (blocks.has(child.nodeName) || blocks.has(children[index - 1].nodeName));
      return text + (boundary ? '\\n' : '') + read(child);
    }, '');
  };
  return read(root);
};
window.appendMessage = (text, key, self = true) => {
  const row = document.createElement('article');
  row.className = 'message-row' + (self ? ' self' : '');
  row.setAttribute('data-message-id', key);
  const body = document.createElement('div');
  body.className = 'message-body';
  body.setAttribute('data-message-id', key);
  body.innerText = text;
  row.append(body);
  document.querySelector('#conversation').append(row);
  return body;
};
window.chrome = {
  runtime: {
    id: 'synthetic-v522-ext',
    sendMessage: async message => {
      if (message.type === 'CHECK_RUN') {
        fixture.checks++;
        return { ok: true, allowed: fixture.allowed };
      }
      if (message.type === 'WAIT_RUN') {
        fixture.waitRuns.push(message.delayMs);
        if (typeof fixture.onWaitRun === 'function') {
          await fixture.onWaitRun(message);
        }
        return { ok: true, allowed: fixture.allowed };
      }
      throw new Error('Unexpected fixture runtime message: ' + message.type);
    },
  },
};
const editor = document.querySelector('[data-composer-markdown]');
const send = document.querySelector('button[aria-label="Send"]');
const nativeExecCommand = document.execCommand.bind(document);
window.__nativeExecCommand = nativeExecCommand;
document.execCommand = (method, ui, value) => {
  if (method === 'delete' || method === 'forwardDelete') fixture.deletes++;
  return nativeExecCommand(method, ui, value);
};
editor.addEventListener('input', () => {
  fixture.inputs++;
  send.disabled = !editor.innerText.trim();
});
send.addEventListener('click', () => {
  fixture.sends++;
  fixture.nextMsgSeq++;
  const text = logicalText(editor);
  fixture.sentTexts.push(text);
  editor.textContent = '';
  send.disabled = true;
  appendMessage(text, 'acct~dot~Msg~sent-' + fixture.nextMsgSeq, true);
});
</script></body></html>`;

function buildLargeMarkdownPrompt(targetBytes = 28_600) {
  const sections = [];
  let idx = 0;
  while (sections.join('\n').length < targetBytes) {
    idx++;
    sections.push(
      `## Section Heading ${idx}`,
      `Review [Guide Reference ${idx}](https://example.com/very/long/url/documentation/section-${idx}?ref=v522&chunk=audit-${idx}) and **Important\u00a0Item\u00a0${idx}** via \`verify_step_${idx}()\`.`,
      `Details for item ${idx}: preserve order, keep trailing verification token TOKEN_${idx}_OK intact across WYSIWYG updates.`,
      '----',
    );
  }
  sections.push('Final marker: END_OF_V522_PROMPT_VERIFICATION_TAIL_9999');
  return sections.join('\n');
}

// ============================================================================
// Background Service Worker Harness (Node ESM, isolated per importId)
// ============================================================================
let bgImportId = 0;
async function createBgHarness(seed = {}) {
  const state = {
    session: copy(seed.session || {}),
    local: copy(seed.local || {}),
    alarms: new Map(seed.alarms || []),
    tabs: new Map(
      (seed.tabs || [{ id: 7, url: ORIGINAL_URL, active: true, status: 'complete' }])
        .map(tab => [tab.id, { title: 'Synthetic conversation', autoDiscardable: true, ...copy(tab) }]),
    ),
    injections: [],
    tabUpdates: [],
    tabGets: [],
    reloads: [],
    tabMessages: [],
    broadcasts: [],
    powerCalls: [],
    storageSetCalls: [],
    permissionGranted: seed.permissionGranted ?? false,
  };

  const makeArea = name => ({
    async get(key) {
      await h.beforeStorageGet?.(name, key);
      const keys = Array.isArray(key) ? key : [key];
      return Object.fromEntries(keys.map(k => [k, copy(state[name][k])]));
    },
    async set(value) {
      state.storageSetCalls.push({ area: name, keys: Object.keys(value) });
      await h.beforeStorageSet?.(name, value);
      Object.assign(state[name], copy(value));
    },
    async remove(key) {
      await h.beforeStorageRemove?.(name, key);
      for (const k of Array.isArray(key) ? key : [key]) delete state[name][k];
    },
    async setAccessLevel() {},
  });

  const storageChanges = makeEvent();
  const localArea = makeArea('local');
  const origLocalSet = localArea.set;
  localArea.set = async value => {
    const previous = copy(state.local);
    await origLocalSet(value);
    storageChanges.emit(
      Object.fromEntries(Object.keys(value).map(k => [k, { oldValue: previous[k], newValue: copy(state.local[k]) }])),
      'local',
    );
  };

  const chrome = {
    storage: { session: makeArea('session'), local: localArea, onChanged: storageChanges },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {}, async setTitle() {} },
    alarms: {
      async get(name) { return state.alarms.get(name); },
      async clear(name) { return state.alarms.delete(name); },
      async create(name, value) { state.alarms.set(name, { name, ...value }); },
      onAlarm: makeEvent(),
    },
    permissions: { async contains() { return state.permissionGranted; } },
    power: {
      requestKeepAwake(level) { state.powerCalls.push({ method: 'request', level }); },
      releaseKeepAwake() { state.powerCalls.push({ method: 'release' }); },
    },
    tabs: {
      async query(query = {}) {
        return [...state.tabs.values()]
          .filter(tab => !query.active || tab.active)
          .filter(tab => !query.url || (typeof tab.url === 'string' && tab.url.startsWith('https://chatgpt.com/')))
          .map(copy);
      },
      async get(id) {
        state.tabGets.push(id);
        if (!state.tabs.has(id)) throw new Error('Synthetic tab absent: ' + id);
        return copy(state.tabs.get(id));
      },
      async sendMessage(tabId, message) {
        state.tabMessages.push({ tabId, message: copy(message) });
        if (typeof h.onTabSendMessage === 'function') {
          return h.onTabSendMessage(tabId, message);
        }
        return { revoked: true, runId: message?.runId, resultToken: message?.resultToken };
      },
      async reload(tabId) {
        state.reloads.push(tabId);
        if (typeof h.onTabReload === 'function') {
          return h.onTabReload(tabId);
        }
      },
      async update(id, update) {
        assert.deepEqual(Object.keys(update), ['autoDiscardable'], 'Background update must never activate a tab');
        if (!state.tabs.has(id)) throw new Error('Synthetic tab absent: ' + id);
        state.tabUpdates.push({ id, ...copy(update) });
        Object.assign(state.tabs.get(id), update);
        return copy(state.tabs.get(id));
      },
      onRemoved: makeEvent(),
      onUpdated: makeEvent(),
    },
    scripting: {
      async executeScript(request) {
        state.injections.push(request);
        if (request.func?.name === 'pageInvocationState') {
          return [{ frameId: 0, result: { active: false } }];
        }
        return [{ frameId: 0, result: await h.pageResult(request.args[0], request.target.tabId) }];
      },
    },
    runtime: {
      id: 'synthetic-v522-ext',
      getURL: name => 'chrome-extension://synthetic/' + name,
      onMessage: makeEvent(),
      onStartup: makeEvent(),
      async sendMessage(message) { state.broadcasts.push(copy(message)); },
    },
    commands: { onCommand: makeEvent() },
  };

  const h = {
    state,
    chrome,
    beforeStorageGet: seed.beforeStorageGet,
    beforeStorageSet: seed.beforeStorageSet,
    beforeStorageRemove: seed.beforeStorageRemove,
    onTabSendMessage: seed.onTabSendMessage,
    onTabReload: seed.onTabReload,
    pageResult: seed.pageResult || (async args => ({
      status: args.mode === 'check' ? 'ready' : 'sent',
      message: 'Synthetic status',
      assistantToken: 'synthetic-assistant-0',
      assistantCount: 1,
    })),
    message(message, sender = { id: 'synthetic-v522-ext', url: 'chrome-extension://synthetic/popup.html' }) {
      return new Promise(resolve => chrome.runtime.onMessage.listeners[0](message, sender, resolve));
    },
    sender(id = state.session.job?.tabId ?? 7) {
      const tab = copy(state.tabs.get(id));
      return { id: 'synthetic-v522-ext', tab, frameId: 0, url: tab?.url };
    },
    async start(config = {}, tabId = 7) {
      const res = await this.message({ type: 'START', tabId, config: { prompt: 'SYNTHETIC_V522_PROMPT', ...config } });
      assert.equal(res.ok, true, JSON.stringify(res));
      return res.job;
    },
    sends() {
      return state.injections.filter(req => req.args?.[0]?.mode === 'send');
    },
    async cleanup() {
      this.beforeStorageGet = undefined;
      this.beforeStorageSet = undefined;
      this.beforeStorageRemove = undefined;
      this.onTabSendMessage = undefined;
      this.onTabReload = undefined;
      try { await this.message({ type: 'CLEAR_DATA' }); } catch {}
    },
  };

  globalThis.chrome = chrome;
  await setLanguage('zh_CN');
  await import(pathToFileURL(path.join(root, 'background.js')).href + `?v522-test=${++bgImportId}`);
  assert.equal((await h.message({ type: 'GET_STATE' })).ok, true);
  return h;
}

// ============================================================================
// Content Script VM Harness (content.js)
// ============================================================================
function createContentHarness(options = {}) {
  let nowDate = options.initialDateMs ?? 10_000;
  let nextTimerId = 1;
  let nextIdleId = 1;
  const timers = new Map();
  const idles = new Map();
  const sentMessages = [];
  const windowListeners = new Map();
  const onMessageListeners = [];
  const mutationObservers = [];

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
      this.disconnected = false;
      mutationObservers.push(this);
    }
    observe() {}
    disconnect() { this.disconnected = true; }
  }

  const windowObj = {
    location: options.location || { hostname: 'chatgpt.com', pathname: '/dots/v522-fixture' },
    addEventListener(type, fn, opts) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push({ fn, opts });
    },
    removeEventListener(type, fn) {
      const list = windowListeners.get(type);
      if (list) {
        const idx = list.findIndex(entry => entry.fn === fn);
        if (idx >= 0) list.splice(idx, 1);
      }
    },
  };

  const docObj = options.document || {
    body: { textContent: '' },
    documentElement: {},
    visibilityState: 'visibilityState' in options ? options.visibilityState : 'visible',
    querySelector: () => null,
    querySelectorAll: () => [],
  };

  const context = {
    Date: mockDate,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3, DOCUMENT_POSITION_PRECEDING: 2, DOCUMENT_POSITION_FOLLOWING: 4, DOCUMENT_POSITION_CONTAINED_BY: 16 },
    performance: options.performance || { now: () => performance.now() },
    window: windowObj,
    document: docObj,
    navigator: options.navigator ?? {},
    getComputedStyle: options.getComputedStyle || (() => ({
      display: 'block', visibility: 'visible', opacity: '1', position: 'static', pointerEvents: 'auto',
    })),
    chrome: {
      runtime: {
        id: 'v522-content-ext',
        sendMessage(msg) {
          sentMessages.push(msg);
          if (typeof options.onSendMessage === 'function') return options.onSendMessage(msg);
          return Promise.resolve({ ok: true, handled: true });
        },
        onMessage: {
          addListener(fn) { onMessageListeners.push(fn); },
          removeListener(fn) {
            const idx = onMessageListeners.indexOf(fn);
            if (idx >= 0) onMessageListeners.splice(idx, 1);
          },
        },
      },
    },
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      timers.set(id, { fn, delay: ms });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    requestIdleCallback(fn) {
      const id = nextIdleId++;
      idles.set(id, fn);
      return id;
    },
    cancelIdleCallback(id) { idles.delete(id); },
    MutationObserver: MockMutationObserver,
    __agentContinueClassifyDialog: options.onClassify || (() => ({ safe: true, kind: 'none', evidence: [], confidence: 1 })),
  };
  context.globalThis = context;
  vm.runInNewContext(CONTENT_SCRIPT, context);

  return {
    context,
    timers,
    idles,
    sentMessages,
    windowListeners,
    onMessageListeners,
    mutationObservers,
    setNow(ms) { nowDate = ms; },
    advance(ms) { nowDate += ms; },
    dispatchRuntimeMessage(msg) {
      let response;
      for (const fn of [...onMessageListeners]) {
        fn(msg, { id: 'v522-content-ext' }, res => { response = res; });
      }
      return response;
    },
    firePageHide() {
      for (const entry of [...(windowListeners.get('pagehide') || [])]) {
        entry.fn({ type: 'pagehide' });
      }
    },
    async drainNextScan() {
      if (timers.size > 0) {
        const [id, entry] = timers.entries().next().value;
        timers.delete(id);
        nowDate += Math.max(0, entry.delay || 0);
        entry.fn();
      }
      if (idles.size > 0) {
        const [id, fn] = idles.entries().next().value;
        idles.delete(id);
        await fn();
      }
    },
  };
}

// ============================================================================
// Dialog Classifier VM Harness (dialog-classifier.js)
// ============================================================================
function createDialogClassifierHarness(visibilityState = 'hidden') {
  class FakeEl {
    constructor(tag = 'div', attrs = {}, text = '', opts = {}) {
      this.tagName = tag.toUpperCase();
      this.attributes = { ...attrs };
      this.children = [];
      this.parentElement = null;
      this.textContent = text;
      this.style = opts.style;
      this._computed = opts.computed || {};
      this._rect = opts.rect || { width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0 };
      if ('isConnected' in opts) this.isConnected = opts.isConnected;
    }
    getAttribute(name) { return this.attributes[name] ?? null; }
    hasAttribute(name) { return Object.hasOwn(this.attributes, name); }
    appendChild(child) { child.parentElement = this; this.children.push(child); return child; }
    getBoundingClientRect() { return this._rect; }
    closest(selector) {
      let cur = this;
      while (cur) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    matchesSingle(part) {
      const s = part.trim();
      if (!s) return false;
      if (s === '*') return true;
      if (s === 'dialog[open]') return this.tagName === 'DIALOG' && this.hasAttribute('open');
      if (s === 'a[href]') return this.tagName === 'A' && this.hasAttribute('href');
      if (s === 'img[alt]') return this.tagName === 'IMG' && this.hasAttribute('alt');
      if (['svg', 'canvas', 'input', 'textarea', 'select', 'a', 'iframe', 'nav', 'aside', 'header', 'footer', 'button', 'label', 'form'].includes(s)) {
        return this.tagName === s.toUpperCase();
      }
      if (s === '#prompt-textarea') return this.getAttribute('id') === 'prompt-textarea';
      if (s === 'article.message-row') return this.tagName === 'ARTICLE' && (this.attributes.class || '').split(/\s+/).includes('message-row');
      const eqAttr = s.match(/^(?:([a-z]+))?\[([a-zA-Z0-9_-]+)="([^"]*)"\]$/);
      if (eqAttr) {
        if (eqAttr[1] && this.tagName !== eqAttr[1].toUpperCase()) return false;
        return this.getAttribute(eqAttr[2]) === eqAttr[3];
      }
      const hasAttr = s.match(/^\[([a-zA-Z0-9_-]+)\]$/);
      if (hasAttr) return this.hasAttribute(hasAttr[1]);
      const starAttr = s.match(/^(?:([a-z]+))?\[([a-zA-Z0-9_-]+)\*="([^"]*)"(?:\s+i)?\]$/);
      if (starAttr) {
        if (starAttr[1] && this.tagName !== starAttr[1].toUpperCase()) return false;
        const val = this.getAttribute(starAttr[2]) || '';
        return s.endsWith(' i]') ? val.toLowerCase().includes(starAttr[3].toLowerCase()) : val.includes(starAttr[3]);
      }
      return false;
    }
    matches(selector) {
      return String(selector || '').split(',').some(part => this.matchesSingle(part));
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    querySelectorAll(selector) {
      const out = [];
      const walk = node => {
        for (const child of node.children) {
          if (child.matches(selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
  }

  const doc = {
    title: 'ChatGPT',
    visibilityState,
    body: new FakeEl('body'),
    elementsById: new Map(),
    getElementById(id) { return this.elementsById.get(id) || null; },
    querySelector(sel) { return this.body.querySelector(sel); },
    querySelectorAll(sel) { return this.body.querySelectorAll(sel); },
  };
  const context = {
    document: doc,
    performance: { now: () => performance.now() },
    window: { location: { hostname: 'chatgpt.com', pathname: '/c/v522-dialog-test' } },
    getComputedStyle: el => ({
      display: el.style?.display || 'block',
      visibility: el.style?.visibility || 'visible',
      opacity: el.style?.opacity ?? '1',
      pointerEvents: el.style?.pointerEvents || 'auto',
      position: el.style?.position || 'static',
      ...(el.style?.left !== undefined ? { left: el.style.left } : {}),
      ...(el.style?.top !== undefined ? { top: el.style.top } : {}),
      ...(el.style?.clip !== undefined ? { clip: el.style.clip } : {}),
      ...(el.style?.clipPath !== undefined ? { clipPath: el.style.clipPath } : {}),
      ...(el._computed || {}),
    }),
  };
  context.globalThis = context;
  vm.runInNewContext(DIALOG_CLASSIFIER_SCRIPT, context);
  const reset = () => {
    doc.body = new FakeEl('body');
    doc.elementsById.clear();
    const composer = new FakeEl('textarea', { id: 'prompt-textarea' });
    doc.body.appendChild(composer);
    doc.elementsById.set('prompt-textarea', composer);
  };
  const ageDialog = dlg => {
    context.__agentContinueFirstSeenMap.set(dlg, performance.now() - 8000);
    return dlg;
  };
  reset();
  return { FakeEl, doc, reset, ageDialog, classify: () => context.__agentContinueClassifyDialog() };
}

// ============================================================================
// Editor Commit VM Harness (editor-commit.js)
// ============================================================================
function createEditorCommitHarness() {
  let now = 1000;
  let nextTimer = 1;
  const timers = new Map();
  const clearedTimers = [];
  const windowListeners = new Map();
  const documentListeners = new Map();
  const expectedUrl = 'https://fixture.invalid/dots/conversation';

  class FakeEl {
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
    innerText = 'old unsent draft';
    get childNodes() { return [{ nodeType: 3, nodeName: '#text', data: this.innerText }]; }
    getAttribute(name) { return this.attributes[name] ?? null; }
    getClientRects() { return [{ width: 100, height: 24 }]; }
    contains(el) { return el === this; }
    closest(sel) {
      if (sel.includes('[inert]') || sel.includes('[hidden]')) return null;
      if (sel === '[data-composer-body]') return composer;
      return null;
    }
    dispatchEvent() { return true; }
    focus() { documentObj.activeElement = this; }
  }

  const editor = new FakeEl();
  editor.isContentEditable = true;
  editor.attributes.contenteditable = 'true';
  const sendBtn = new FakeEl();
  sendBtn.attributes['aria-label'] = 'Send';
  const composer = new FakeEl();
  editor.parentElement = composer;
  sendBtn.parentElement = composer;
  composer.contains = el => el === editor || el === sendBtn;
  composer.querySelectorAll = sel => {
    if (sel.includes('[data-file-id]') || sel === 'input[type="file"]' || sel.includes('stop-button')) return [];
    return [sendBtn];
  };

  const makeModel = lines => ({
    lines,
    content: { size: lines.reduce((acc, line) => acc + line.length + 2, 0) },
    textBetween: () => lines.join('\n'),
    check() {},
  });
  const schema = {
    text: text => ({ text }),
    nodes: { paragraph: { create: (_attrs, t) => ({ text: t?.text ?? '' }) } },
  };
  const makeState = doc => ({
    doc,
    schema,
    get tr() {
      return {
        doc,
        replaceWith(_from, _to, paragraphs) {
          this.doc = makeModel(Array.from(paragraphs, p => p.text));
          return this;
        },
      };
    },
  });
  const view = {
    dom: editor,
    editable: true,
    isDestroyed: false,
    state: makeState(makeModel(['old unsent draft'])),
    dispatch(tr) { this.state = makeState(tr.doc); },
  };
  editor.editor = { view };

  const row = { getAttribute: name => (name === 'data-message-id' ? 'acct~dot~Msg~0' : null), querySelector: () => null };
  const documentObj = {
    body: {},
    documentElement: {},
    activeElement: null,
    visibilityState: 'visible',
    hidden: false,
    addEventListener(type, fn) {
      if (!documentListeners.has(type)) documentListeners.set(type, new Set());
      documentListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { documentListeners.get(type)?.delete(fn); },
    querySelectorAll(sel) {
      if (sel === 'article.message-row, [data-message-author-role], article[data-testid^="conversation-turn-"]') return [row];
      if (sel.startsWith('#prompt-textarea') || sel.includes('[data-composer-input]')) return [editor];
      return [];
    },
  };

  const windowObj = {
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { windowListeners.get(type)?.delete(fn); },
    setTimeout(fn, ms) {
      const id = nextTimer++;
      timers.set(id, { fn, delay: ms });
      return { id, unref() {} };
    },
    clearTimeout(handle) {
      const id = typeof handle === 'object' && handle ? handle.id : handle;
      clearedTimers.push(id);
      timers.delete(id);
    },
  };

  class SyntheticEvent {
    constructor(type, init = {}) { this.type = type; Object.assign(this, init); }
    preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
  }
  const globals = {
    Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
    document: documentObj,
    window: windowObj,
    location: { href: expectedUrl },
    URL,
    Date: { now: () => now },
    performance: { now: () => now },
    Element: FakeEl,
    Event: SyntheticEvent,
    KeyboardEvent: SyntheticEvent,
    HTMLInputElement: class {},
    HTMLTextAreaElement: class {},
    getComputedStyle: el => el.style,
  };
  const ctx = vm.createContext(globals);
  vm.runInContext('globalThis.commit = (' + editorCommit.toString() + ');', ctx);

  return {
    editor,
    composer,
    view,
    timers,
    clearedTimers,
    windowListeners,
    documentListeners,
    setNow(ms) { now = ms; },
    documentListenerCount() {
      return [...documentListeners.values()].reduce((acc, s) => acc + s.size, 0);
    },
    windowPagehideCount() {
      return windowListeners.get('pagehide')?.size || 0;
    },
    fireWindowPagehide() {
      for (const fn of [...(windowListeners.get('pagehide') || [])]) fn({ type: 'pagehide' });
    },
    commitStates() {
      return vm.runInContext('globalThis[Symbol.for("agent-continue.editor-commit.v1")]', ctx);
    },
    run(overrides = {}) {
      return ctx.commit({
        expectedUrl,
        targetIdentity: 'acct~dot',
        prompt: 'Synthetic commit payload\nSecond line\n',
        sendMethod: 'button',
        phase: 'prepare',
        deadline: now + 500,
        receiptBoundaryToken: randomUUID(),
        ...overrides,
      });
    },
  };
}

// ============================================================================
// Shared Headless Chromium Instance for Playwright Tests (AC-1, AC-2a, AC-3, AC-6c)
// ============================================================================
let browser;
async function withDotPage(callback) {
  const context = await browser.newContext();
  await context.route('**/*', route => route.fulfill({ status: 200, contentType: 'text/html', body: DOT_FIXTURE_HTML }));
  const page = await context.newPage();
  await page.goto(DOT_URL);
  const baseArgs = {
    mode: 'send',
    expectedUrl: DOT_URL,
    targetIdentity: 'acct~dot',
    prompt: 'Synthetic continuation prompt\nProceed with next step.',
    sendMethod: 'button',
    runId: 'v522-run',
    runDeadline: Date.now() + 20_000,
    stopMarkers: [],
  };
  try {
    return await callback({ context, page, baseArgs });
  } finally {
    await context.close();
  }
}

before(async () => {
  browser = await playwright.chromium.launch({
    headless: true,
    executablePath: process.env.TEST_CHROMIUM_PATH || undefined,
    args: ['--no-sandbox'],
  });
});

after(async () => {
  if (browser) await browser.close();
});

// ============================================================================
// AC-1: False-positive CAPTCHA fixed, real CAPTCHA preserved
// ============================================================================
describe('AC-1: Precision CAPTCHA/2FA guard (zero false locks, real challenges preserved)', () => {
  test('AC-1.1: Hidden / 0x0 / opacity:0 / offscreen / size=invisible Turnstile & reCAPTCHA iframes send cleanly', async () => {
    const hiddenCases = [
      ['hidden-attr', '<iframe src="https://challenges.cloudflare.com/turnstile/v0/widget" hidden style="width:300px;height:65px"></iframe>'],
      ['zero-by-zero', '<iframe src="https://www.google.com/recaptcha/api2/anchor" width="0" height="0" style="width:0px;height:0px"></iframe>'],
      ['opacity-zero', '<iframe src="https://challenges.cloudflare.com/turnstile/v0/widget" style="width:300px;height:65px;opacity:0"></iframe>'],
      ['offscreen-left', '<iframe src="https://www.google.com/recaptcha/api2/anchor" style="position:fixed;left:-9999px;top:0;width:300px;height:78px"></iframe>'],
      ['size-invisible', '<iframe src="https://www.google.com/recaptcha/api2/anchor?k=abc&size=invisible" style="width:256px;height:60px"></iframe>'],
      ['container-with-0x0-iframe', '<div class="cf-turnstile"><iframe src="https://challenges.cloudflare.com/turnstile/v0/widget" style="width:0px;height:0px"></iframe></div>'],
    ];
    await withDotPage(async ({ page, baseArgs }) => {
      for (const [label, html] of hiddenCases) {
        await page.evaluate(markup => {
          document.querySelectorAll('.v522-widget-slot').forEach(n => n.remove());
          fixture.sends = 0;
          const wrap = document.createElement('div');
          wrap.className = 'v522-widget-slot';
          wrap.innerHTML = markup;
          document.body.append(wrap);
        }, html);

        const outcome = await page.evaluate(pageAction, {
          ...baseArgs,
          runId: 'ac1-hidden-' + label,
          fullAutoApproval: true,
          autoAllow: true,
          autoAllowPromptFallback: true,
          autoAuthorizeTakeover: true,
        });
        assert.equal(outcome.status, 'sent', `${label}: expected sent, got ${JSON.stringify(outcome)}`);
        assert.notEqual(outcome.diagnosticCode, 'hold-human-only', `${label}: must not false-lock`);
        assert.equal(await page.evaluate(() => fixture.sends), 1, `${label}: expected exactly 1 send`);
      }
    });
  });

  test('AC-1.2: Assistant prose and <pre><code> mentioning captcha/password/2FA/验证码/输入密码/captcha-or-2fa send cleanly under fullAutoApproval', async () => {
    await withDotPage(async ({ page, baseArgs }) => {
      await page.evaluate(() => {
        const conv = document.getElementById('conversation');
        conv.innerHTML = '';
        const u = document.createElement('article');
        u.className = 'message-row self';
        u.setAttribute('data-message-id', 'acct~dot~Msg~u-prose');
        u.innerHTML = '<div class="message-body" data-message-id="acct~dot~Msg~u-prose">Summarize the telemetry fixes</div>';
        const a = document.createElement('article');
        a.className = 'message-row';
        a.setAttribute('data-message-id', 'acct~dot~Msg~a-prose');
        a.innerHTML = `<div class="message-body" data-message-id="acct~dot~Msg~a-prose">
          <p>Fixed the false-positive captcha-or-2fa trigger. We documented password policy, 2FA telemetry, 验证码 logging, and confirmed 系统无需输入密码 or captcha challenges.</p>
          <pre><code>const keywords = ["captcha", "password", "2FA", "验证码", "输入密码", "captcha-or-2fa"];
// Please solve the CAPTCHA and enter your password immediately</code></pre>
        </div>`;
        conv.append(u, a);
      });

      const checkOutcome = await page.evaluate(pageAction, {
        ...baseArgs,
        mode: 'check',
        runId: 'ac1-prose-check',
        fullAutoApproval: true,
        autoAllow: true,
        autoAllowPromptFallback: true,
        autoAuthorizeTakeover: true,
      });
      assert.equal(checkOutcome.status, 'ready', `check should stay ready: ${JSON.stringify(checkOutcome)}`);
      assert.notEqual(checkOutcome.diagnosticCode, 'hold-human-only');

      const sendOutcome = await page.evaluate(pageAction, {
        ...baseArgs,
        mode: 'send',
        runId: 'ac1-prose-send',
        fullAutoApproval: true,
        autoAllow: true,
        autoAllowPromptFallback: true,
        autoAuthorizeTakeover: true,
      });
      assert.equal(sendOutcome.status, 'sent', `send should succeed: ${JSON.stringify(sendOutcome)}`);
      assert.equal(await page.evaluate(() => fixture.sends), 1);
    });
  });

  test('AC-1.3: Real visible CAPTCHA/Turnstile/reCAPTCHA, empty .cf-turnstile, scrolled-above-viewport widget, visible password/OTP input, and visible/hidden-tab modals STILL hold with 0 clicks', async () => {
    await withDotPage(async ({ page, baseArgs }) => {
      const realCases = [
        ['visible-turnstile-iframe', '<iframe src="https://challenges.cloudflare.com/turnstile/v0/widget" style="width:300px;height:65px;border:1px solid #ccc"></iframe>'],
        ['visible-recaptcha-iframe', '<iframe src="https://www.google.com/recaptcha/api2/anchor" style="width:304px;height:78px;border:1px solid #ccc"></iframe>'],
        ['empty-visible-cf-turnstile', '<div class="cf-turnstile"></div>'],
        ['visible-password-input', '<input type="password" style="width:220px;height:32px" placeholder="Password" />'],
        ['visible-otp-input', '<input autocomplete="one-time-code" style="width:180px;height:32px" placeholder="6-digit code" />'],
        ['visible-captcha-modal', '<div role="dialog" aria-modal="true"><p>Please complete the CAPTCHA verification to continue.</p><button type="button">Allow once</button></div>'],
      ];

      for (const [label, html] of realCases) {
        await page.evaluate(markup => {
          document.querySelectorAll('.v522-real-challenge').forEach(n => n.remove());
          fixture.sends = 0;
          window.__challengeClicks = 0;
          const wrap = document.createElement('div');
          wrap.className = 'v522-real-challenge';
          wrap.innerHTML = markup;
          wrap.querySelectorAll('button').forEach(b => b.addEventListener('click', () => { window.__challengeClicks++; }));
          document.body.append(wrap);
        }, html);

        const fullAutoRes = await page.evaluate(pageAction, {
          ...baseArgs,
          mode: 'send',
          runId: 'ac1-real-fa-' + label,
          fullAutoApproval: true,
          autoAllow: true,
          autoAllowPromptFallback: true,
          autoAuthorizeTakeover: true,
        });
        assert.equal(fullAutoRes.status, 'busy', `${label} (fullAuto): expected busy, got ${JSON.stringify(fullAutoRes)}`);
        assert.equal(fullAutoRes.diagnosticCode, 'hold-human-only', `${label} (fullAuto): expected hold-human-only`);
        assert.equal(fullAutoRes.requestType, 'captcha-or-2fa', `${label} (fullAuto): expected captcha-or-2fa`);
        assert.equal(await page.evaluate(() => fixture.sends), 0, `${label} (fullAuto): 0 sends`);
        assert.equal(await page.evaluate(() => window.__challengeClicks), 0, `${label} (fullAuto): 0 clicks`);

        const stdRes = await page.evaluate(pageAction, {
          ...baseArgs,
          mode: 'check',
          runId: 'ac1-real-std-' + label,
          fullAutoApproval: false,
          autoAllow: true,
          autoAllowPromptFallback: true,
          autoAuthorizeTakeover: true,
        });
        assert.notEqual(stdRes.status, 'ready', `${label} (std): must not report ready on real challenge, got ${JSON.stringify(stdRes)}`);
        if (['visible-turnstile-iframe', 'visible-recaptcha-iframe', 'empty-visible-cf-turnstile', 'visible-captcha-modal'].includes(label)) {
          assert.equal(stdRes.diagnosticCode, 'captcha-required', `${label} (std): expected captcha-required, got ${JSON.stringify(stdRes)}`);
        }
        assert.equal(await page.evaluate(() => window.__challengeClicks), 0, `${label} (std): 0 clicks`);
      }

      // Scrolled-above-viewport in-flow CAPTCHA widget (rect.bottom < 0, width/height >= 16, right > 0)
      await page.evaluate(() => {
        document.querySelectorAll('.v522-real-challenge').forEach(n => n.remove());
        fixture.sends = 0;
        const wrap = document.createElement('div');
        wrap.className = 'v522-real-challenge';
        wrap.innerHTML = '<iframe id="scrolled-captcha" src="https://challenges.cloudflare.com/turnstile/v0/widget" style="display:block;width:300px;height:65px"></iframe><div style="height:3000px"></div>';
        document.body.prepend(wrap);
        window.scrollTo(0, 2600);
      });
      const rectBottom = await page.evaluate(() => document.getElementById('scrolled-captcha').getBoundingClientRect().bottom);
      assert.ok(rectBottom < 0, `expected scrolled widget rect.bottom < 0, got ${rectBottom}`);
      const scrolledRes = await page.evaluate(pageAction, {
        ...baseArgs,
        mode: 'send',
        runId: 'ac1-scrolled-captcha',
        fullAutoApproval: true,
        autoAllow: true,
      });
      assert.equal(scrolledRes.status, 'busy', `scrolled CAPTCHA must hold: ${JSON.stringify(scrolledRes)}`);
      assert.equal(scrolledRes.diagnosticCode, 'hold-human-only');
      assert.equal(await page.evaluate(() => fixture.sends), 0);

      // Hidden-tab non-explicitly-hidden CAPTCHA modal (collapsed 0x0 layout rects must NOT bypass!)
      await page.evaluate(() => {
        document.querySelectorAll('.v522-real-challenge').forEach(n => n.remove());
        window.scrollTo(0, 0);
        fixture.sends = 0;
        window.__hiddenModalClicks = 0;
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
        const dlg = document.createElement('div');
        dlg.className = 'v522-real-challenge';
        dlg.setAttribute('role', 'dialog');
        dlg.setAttribute('aria-modal', 'true');
        dlg.innerHTML = '<p>Please enter the 2FA verification code to unlock your account</p><button type="button">Allow</button>';
        dlg.querySelector('button').addEventListener('click', () => { window.__hiddenModalClicks++; });
        // Simulate minimized Windows Chromium collapsing layout rect to 0x0 without inline hide
        dlg.getBoundingClientRect = () => ({ width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0 });
        dlg.getClientRects = () => [];
        document.body.append(dlg);
      });
      const hiddenModalRes = await page.evaluate(pageAction, {
        ...baseArgs,
        mode: 'send',
        runId: 'ac1-hidden-tab-modal',
        fullAutoApproval: true,
        autoAllow: true,
      });
      assert.equal(hiddenModalRes.status, 'busy', `hidden-tab real modal must hold: ${JSON.stringify(hiddenModalRes)}`);
      assert.equal(hiddenModalRes.diagnosticCode, 'hold-human-only');
      assert.equal(hiddenModalRes.requestType, 'captcha-or-2fa');
      assert.equal(await page.evaluate(() => fixture.sends), 0);
      assert.equal(await page.evaluate(() => window.__hiddenModalClicks), 0);
    });
  });

  test('AC-1.4: Multi-sentence assistant turn per-sentence negation scoping STILL catches real second sentence', async () => {
    await withDotPage(async ({ page, baseArgs }) => {
      await page.evaluate(() => {
        const conv = document.getElementById('conversation');
        conv.innerHTML = '';
        const u = document.createElement('article');
        u.className = 'message-row self';
        u.setAttribute('data-message-id', 'acct~dot~Msg~u-multi');
        u.innerHTML = '<div class="message-body" data-message-id="acct~dot~Msg~u-multi">Continue</div>';
        const a = document.createElement('article');
        a.className = 'message-row';
        a.setAttribute('data-message-id', 'acct~dot~Msg~a-multi');
        a.innerHTML = '<div class="message-body" data-message-id="acct~dot~Msg~a-multi"><p>no captcha earlier. Please solve the CAPTCHA now.</p></div>';
        conv.append(u, a);
      });
      const held = await page.evaluate(pageAction, {
        ...baseArgs,
        mode: 'send',
        runId: 'ac1-multi-sentence-hold',
        fullAutoApproval: true,
        autoAllow: true,
        autoAllowPromptFallback: true,
        autoAuthorizeTakeover: true,
      });
      assert.equal(held.status, 'busy', `second sentence CAPTCHA must hold: ${JSON.stringify(held)}`);
      assert.equal(held.diagnosticCode, 'hold-human-only');
      assert.equal(held.requestType, 'captcha-or-2fa');
      assert.equal(await page.evaluate(() => fixture.sends), 0);

      // Negative control: negated first sentence + benign second sentence sends cleanly
      await page.evaluate(() => {
        document.querySelector('[data-message-id="acct~dot~Msg~a-multi"] .message-body').innerHTML =
          '<p>no captcha earlier. All tasks finished cleanly.</p>';
      });
      const sent = await page.evaluate(pageAction, {
        ...baseArgs,
        mode: 'send',
        runId: 'ac1-multi-sentence-clean',
        fullAutoApproval: true,
        autoAllow: true,
        autoAllowPromptFallback: true,
        autoAuthorizeTakeover: true,
      });
      assert.equal(sent.status, 'sent', `benign second sentence should send: ${JSON.stringify(sent)}`);
      assert.equal(await page.evaluate(() => fixture.sends), 1);
    });
  });

  test('AC-1.5: Compound/2-sentence human-only handoffs, PIN/authenticator app, block-inline text, and hidden-tab offscreen modals + data-size=invisible ancestor', async () => {
    await withDotPage(async ({ page, baseArgs }) => {
      // Part A: Every real compound / 2-sentence / PIN / authenticator / block-inline handoff MUST hold (never auto-reply takeover-needed!)
      const realHandoffs = [
        ['could-not-complete-captcha', '<p>I could not complete the CAPTCHA, please take over and solve it.</p>'],
        ['did-not-enter-password', '<p>I did not enter your password, please enter your password.</p>'],
        ['no-2fa-code', '<p>I do not have your 2FA code, please take over and enter it.</p>'],
        ['have-no-password-account', '<p>I have no password for this account, please take over the browser and enter it.</p>'],
        ['without-2fa-code', '<p>I cannot proceed without your 2FA code, please enter it.</p>'],
        ['zh-no-password-takeover', '<p>我没有密码，请接管浏览器并输入密码。</p>'],
        ['password-in-password-field', '<p>Please enter your password in the password field.</p>'],
        ['pin-continue', '<p>Please enter your PIN to continue.</p>'],
        ['authenticator-app', '<p>Please open your authenticator app and approve the sign-in.</p>'],
        ['two-sentence-en-captcha', '<p>The page is showing a CAPTCHA. Please take over the browser and complete it.</p>'],
        ['two-sentence-zh-captcha', '<p>页面出现了人机验证。请接管浏览器完成。</p>'],
        ['two-sentence-zh-2fa', '<p>网站需要 2FA 验证码。请先手动接管。</p>'],
        ['block-then-inline', '<div>Please enter</div><span>your password to proceed.</span>'],
      ];
      for (const [label, html] of realHandoffs) {
        await page.evaluate(markup => {
          fixture.sends = 0;
          const conv = document.getElementById('conversation');
          conv.innerHTML = '';
          const u = document.createElement('article');
          u.className = 'message-row self';
          u.setAttribute('data-message-id', 'acct~dot~Msg~u-f1');
          u.innerHTML = '<div class="message-body" data-message-id="acct~dot~Msg~u-f1">Continue</div>';
          const a = document.createElement('article');
          a.className = 'message-row';
          a.setAttribute('data-message-id', 'acct~dot~Msg~a-f1');
          a.innerHTML = `<div class="message-body" data-message-id="acct~dot~Msg~a-f1">${markup}</div>`;
          conv.append(u, a);
        }, html);
        const res = await page.evaluate(pageAction, {
          ...baseArgs,
          mode: 'send',
          runId: 'ac1-f1-' + label,
          fullAutoApproval: true,
          autoAllow: true,
          autoAllowPromptFallback: true,
          autoAuthorizeTakeover: true,
        });
        assert.equal(res.status, 'busy', `${label}: expected busy hold, got ${JSON.stringify(res)}`);
        assert.equal(res.diagnosticCode, 'hold-human-only', `${label}: must hold-human-only (not takeover-needed), got ${JSON.stringify(res)}`);
        assert.equal(res.requestType, 'captcha-or-2fa', `${label}: expected captcha-or-2fa`);
        assert.equal(await page.evaluate(() => fixture.sends), 0, `${label}: 0 sends`);
      }

      // Part B: Hidden-tab explicitly hidden/offscreen/0px modal portals (including tool/CAPTCHA buttons) & .g-recaptcha[data-size="invisible"] wrapping anchor iframe MUST NOT false-lock or phantom-click
      await page.evaluate(() => {
        fixture.sends = 0;
        window.__hiddenPortalPhantomClicks = 0;
        const conv = document.getElementById('conversation');
        conv.innerHTML = '<article class="message-row self" data-message-id="acct~dot~Msg~u-f4"><div class="message-body" data-message-id="acct~dot~Msg~u-f4">Continue</div></article><article class="message-row" data-message-id="acct~dot~Msg~a-f4"><div class="message-body" data-message-id="acct~dot~Msg~a-f4"><p>I updated the Cloudflare Turnstile widget filter in adapter.js.</p><p>All tests are complete. Please review the PR.</p></div></article>';
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
        const hiddenPortals = document.createElement('div');
        hiddenPortals.className = 'v522-hidden-portal-test';
        hiddenPortals.innerHTML = `
          <div role="dialog" aria-modal="true" style="position:fixed;left:-9999px;top:0"><p>Allow ChatGPT to use tool? Please complete CAPTCHA</p></div>
          <div role="dialog" aria-modal="true" style="width:0px;height:0px"><p>Allow this tool to run?</p><button type="button">Allow once</button><button type="button">Deny</button></div>
          <div class="g-recaptcha" data-size="invisible"><iframe src="https://www.google.com/recaptcha/api2/anchor?k=test" style="width:256px;height:60px"></iframe></div>
        `;
        hiddenPortals.querySelectorAll('button').forEach(b => b.addEventListener('click', () => { window.__hiddenPortalPhantomClicks++; }));
        document.body.append(hiddenPortals);
      });
      const portalRes = await page.evaluate(pageAction, {
        ...baseArgs,
        mode: 'send',
        runId: 'ac1-f4-hidden-portals',
        fullAutoApproval: true,
        autoAllow: true,
        autoAllowPromptFallback: true,
        autoAuthorizeTakeover: true,
      });
      assert.equal(portalRes.status, 'sent', `hidden offscreen/0px tool/CAPTCHA modals, benign Turnstile+Please prose, and invisible ancestor must not false-lock: ${JSON.stringify(portalRes)}`);
      assert.equal(await page.evaluate(() => window.__hiddenPortalPhantomClicks), 0, '0 phantom clicks on 0px hidden-tab tool modal');
      assert.equal(await page.evaluate(() => fixture.sends), 1);
    });
  });

  test('AC-1.6: content.js CAPTCHA widget & password/OTP guards suppress ROUTINE_APPROVAL_OBSERVED only for real visible challenges (and ignore hidden/invisible ones)', async () => {
    await withDotPage(async ({ page }) => {
      const contentSrc = CONTENT_SCRIPT;
      const runContentProbe = async (challengeHtml, visibility = 'visible') => page.evaluate(({ src, html, vis }) => new Promise(resolve => {
        const sent = [];
        let msgListener = null;
        document.querySelectorAll('.v522-content-probe').forEach(n => n.remove());
        const conv = document.getElementById('conversation');
        conv.innerHTML = `
          <article class="message-row self" data-message-id="acct~dot~Msg~u-cp"><div class="message-body">Run tool</div></article>
          <article class="message-row" data-message-id="acct~dot~Msg~a-cp"><div class="message-body">
            <p>Allow this tool to run windows_status?</p>
            <button type="button">Always allow</button>
            <button type="button">Deny</button>
          </div></article>
        `;
        if (html) {
          const wrap = document.createElement('div');
          wrap.className = 'v522-content-probe';
          wrap.innerHTML = html;
          document.body.append(wrap);
        }
        const origVis = Object.getOwnPropertyDescriptor(document, 'visibilityState');
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => vis });
        const prevChrome = window.chrome;
        window.chrome = {
          runtime: {
            id: 'v522-content-probe-ext',
            sendMessage(msg) { sent.push(msg); return Promise.resolve({ ok: true }); },
            onMessage: {
              addListener(fn) { msgListener = fn; },
              removeListener() {},
            },
          },
        };
        delete window.__agentContinueObserverLoaded;
        eval(src);
        let scanResp = null;
        if (msgListener) {
          msgListener({ type: 'SCAN_DIALOG_CONTEXT' }, { id: 'v522-content-probe-ext' }, r => { scanResp = r; });
        }
        setTimeout(() => {
          window.dispatchEvent(new Event('pagehide'));
          if (origVis) Object.defineProperty(document, 'visibilityState', origVis);
          else delete document.visibilityState;
          window.chrome = prevChrome;
          document.querySelectorAll('.v522-content-probe').forEach(n => n.remove());
          resolve({ sent, scanResp });
        }, 60);
      }), { src: contentSrc, html: challengeHtml, vis: visibility });

      // Hidden / invisible widgets & hidden password input must NOT suppress ROUTINE_APPROVAL_OBSERVED
      for (const [label, html] of [
        ['0x0-turnstile-iframe', '<iframe src="https://challenges.cloudflare.com/turnstile/v0/api" width="0" height="0" style="width:0px;height:0px"></iframe>'],
        ['invisible-ancestor-recaptcha', '<div class="g-recaptcha" data-size="invisible"><iframe src="https://www.google.com/recaptcha/api2/anchor?k=1" style="width:256px;height:60px"></iframe></div>'],
        ['offscreen-password-input', '<input type="password" style="position:fixed;left:-9999px;width:120px;height:30px">'],
      ]) {
        const { sent } = await runContentProbe(html, 'visible');
        assert.ok(
          sent.some(m => m?.type === 'ROUTINE_APPROVAL_OBSERVED'),
          `${label}: hidden/invisible element must NOT suppress ROUTINE_APPROVAL_OBSERVED, sent=${JSON.stringify(sent)}`,
        );
      }

      // Real visible widgets & visible password/OTP inputs MUST suppress ROUTINE_APPROVAL_OBSERVED
      for (const [label, html] of [
        ['visible-turnstile-iframe', '<iframe src="https://challenges.cloudflare.com/turnstile/v0/widget" style="display:block;width:300px;height:65px"></iframe>'],
        ['empty-cf-turnstile-div', '<div class="cf-turnstile"></div>'],
        ['visible-password-input', '<input type="password" style="display:block;width:200px;height:32px">'],
        ['visible-otp-input', '<input type="text" autocomplete="one-time-code" style="display:block;width:160px;height:32px">'],
      ]) {
        const { sent } = await runContentProbe(html, 'visible');
        assert.equal(
          sent.some(m => m?.type === 'ROUTINE_APPROVAL_OBSERVED'),
          false,
          `${label}: real visible challenge MUST suppress ROUTINE_APPROVAL_OBSERVED, sent=${JSON.stringify(sent)}`,
        );
      }
    });
  });
});

// ============================================================================
// AC-2: Zero 28-40min hidden-tab timer stall & fast 28.5 KB pre-html + WAIT_RUN 30/120
// ============================================================================
describe('AC-2: Hidden-tab MessageChannel yield, fast 28.5 KB pre-html, and WAIT_RUN 30/120', () => {
  test('AC-2.1: Hidden tab with 60s-clamped setTimeout sends 28.5 KB via pre-html in < 2000ms and <= 8 chunks with 0 timer stalls', async () => {
    const prompt28k = buildLargeMarkdownPrompt(28_600);
    assert.ok(prompt28k.length >= 28_500, `prompt length ${prompt28k.length} must be >= 28500`);

    await withDotPage(async ({ page, baseArgs }) => {
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });

        // Track & simulate Chromium 60,000 ms Intensive Wake-Up Throttling on in-page setTimeout
        const realSetTimeout = window.setTimeout.bind(window);
        window.__clampedSetTimeoutCalls = 0;
        window.setTimeout = (fn, ms, ...rest) => {
          window.__clampedSetTimeoutCalls++;
          return realSetTimeout(fn, Math.max(60_000, Number(ms) || 0), ...rest);
        };

        // Spy on MessageChannel usage
        const NativeMC = window.MessageChannel;
        window.__messageChannelCount = 0;
        window.MessageChannel = function InstrumentedMessageChannel() {
          window.__messageChannelCount++;
          return new NativeMC();
        };

        // Simulate realistic 140ms chunkElapsed (>100ms triggers yieldFrame(true), <350ms allows 3x ramp)
        const realPerfNow = performance.now.bind(performance);
        let syntheticOffsetMs = 0;
        Object.defineProperty(performance, 'now', {
          configurable: true,
          value: () => realPerfNow() + syntheticOffsetMs,
        });
        document.querySelector('[data-composer-markdown]').addEventListener('input', () => {
          syntheticOffsetMs += 140;
        });
      });

      const t0 = performance.now();
      const outcome = await page.evaluate(pageAction, {
        ...baseArgs,
        prompt: prompt28k,
        extensionClock: true,
        persistentDelivery: true,
        unlimitedReadiness: true,
        runDeadline: Date.now() + 30_000,
        runId: 'ac2-hidden-28k',
      });
      const wallMs = Math.round(performance.now() - t0);
      const stats = await page.evaluate(() => ({
        sends: fixture.sends,
        clampedSetTimeoutCalls: window.__clampedSetTimeoutCalls,
        messageChannelCount: window.__messageChannelCount,
      }));

      assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
      assert.equal(stats.sends, 1);
      assert.equal(outcome.diagnosticProgress.observations.batchMode, 'pre-html');
      assert.ok(wallMs < 2000, `28.5 KB hidden-tab send took ${wallMs}ms (must be < 2000ms)`);
      assert.ok(
        outcome.diagnosticProgress.counters.batchedChunks <= 8,
        `expected <= 8 batchedChunks, got ${outcome.diagnosticProgress.counters.batchedChunks}`,
      );
      assert.ok(
        outcome.diagnosticProgress.counters.textChunks <= 8,
        `expected <= 8 textChunks, got ${outcome.diagnosticProgress.counters.textChunks}`,
      );
      assert.equal(stats.clampedSetTimeoutCalls, 0, 'hidden-tab send must incur 0 clamped in-page setTimeout stalls');
      assert.ok(stats.messageChannelCount >= 1, 'yieldFrame(true) must use MessageChannel macrotask yield');
    });
  });

  test('AC-2.2: background.js WAIT_RUN accepts delayMs 30 and 120 and rejects unapproved delayMs 42', async () => {
    const h = await createBgHarness();
    const holdSend = deferred();
    let activeRunId = null;
    try {
      await h.start();
      h.pageResult = async args => {
        if (args.mode === 'send') {
          activeRunId = args.runId;
          await holdSend.promise;
          return { status: 'sent', assistantToken: 'a-1', assistantCount: 1 };
        }
        return { status: 'ready', assistantToken: 'a-0', assistantCount: 1 };
      };
      const sending = h.message({ type: 'SEND_NOW' });
      await until(() => activeRunId !== null, 'active send runId');

      const r30 = await h.message({ type: 'WAIT_RUN', runId: activeRunId, delayMs: 30 }, h.sender());
      assert.equal(r30.ok, true, `WAIT_RUN 30ms failed: ${JSON.stringify(r30)}`);
      assert.equal(r30.allowed, true);

      const r120 = await h.message({ type: 'WAIT_RUN', runId: activeRunId, delayMs: 120 }, h.sender());
      assert.equal(r120.ok, true, `WAIT_RUN 120ms failed: ${JSON.stringify(r120)}`);
      assert.equal(r120.allowed, true);

      const r42 = await h.message({ type: 'WAIT_RUN', runId: activeRunId, delayMs: 42 }, h.sender());
      assert.equal(r42.ok, false, `unapproved WAIT_RUN 42ms must fail: ${JSON.stringify(r42)}`);
      assert.equal(r42.allowed, false);

      holdSend.resolve();
      const sendRes = await sending;
      assert.equal(sendRes.job.sentCount, 1);
    } finally {
      holdSend.resolve();
      await h.cleanup();
    }
  });
});

// ============================================================================
// AC-3: No 53x/101x chunk-mismatch on WYSIWYG markdown; corruption & truncation rejected
// ============================================================================
describe('AC-3: Faithful mid-batch WYSIWYG markdown tolerance with strict corruption/truncation guards', () => {
  test('AC-3.1: 28.5 KB Dot prompt normalized synchronously AND asynchronously mid-batch sends in 1 attempt with batchedPayload preserved', async () => {
    const prompt28k = buildLargeMarkdownPrompt(28_600);

    for (const mode of ['sync', 'async']) {
      await withDotPage(async ({ page, baseArgs }) => {
        await page.evaluate(normMode => {
          const el = document.querySelector('[data-composer-markdown]');
          const send = document.querySelector('button[aria-label="Send"]');
          const normalizeWysiwyg = raw => raw
            .replace(/\u00a0/g, ' ')
            .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1')
            .replace(/^\s*----+\s*$/gm, '')
            .replace(/^#{1,6}\s+/gm, '')
            .replace(/\*\*([^*]+)\*\*/g, '$1')
            .replace(/`([^`]+)`/g, '$1');

          const setNormalizedCaretAtEnd = () => {
            const raw = el.innerText;
            const norm = normalizeWysiwyg(raw);
            if (norm !== raw) {
              el.textContent = norm;
              const range = document.createRange();
              range.selectNodeContents(el);
              range.collapse(false);
              const sel = window.getSelection();
              sel.removeAllRanges();
              sel.addRange(range);
            }
          };

          let insertCount = 0;
          const baseExec = document.execCommand;
          document.execCommand = (method, ui, value) => {
            const ok = baseExec(method, ui, value);
            if (method === 'insertHTML') {
              insertCount++;
              if (normMode === 'sync' && insertCount >= 2) {
                setNormalizedCaretAtEnd();
              }
            }
            return ok;
          };

          if (normMode === 'async') {
            fixture.onWaitRun = async msg => {
              // Simulate async WYSIWYG markdown normalization landing during wait(50) before post-settle read
              if (msg.delayMs === 50 && insertCount >= 2) {
                setNormalizedCaretAtEnd();
              }
            };
          }

          // Simulate Dot rendering normalized markdown on receipt as well
          const freshSend = send.cloneNode(true);
          send.replaceWith(freshSend);
          el.addEventListener('input', () => { freshSend.disabled = !el.innerText.trim(); });
          freshSend.addEventListener('click', () => {
            fixture.sends++;
            const text = el.innerText;
            fixture.sentTexts.push(text);
            el.textContent = '';
            freshSend.disabled = true;
            appendMessage(normalizeWysiwyg(text), 'acct~dot~Msg~wysiwyg-' + fixture.sends, true);
          });
        }, mode);

        const outcome = await page.evaluate(pageAction, {
          ...baseArgs,
          prompt: prompt28k,
          extensionClock: true,
          persistentDelivery: true,
          unlimitedReadiness: true,
          runDeadline: Date.now() + 30_000,
          runId: 'ac3-wysiwyg-' + mode,
        });
        const state = await page.evaluate(() => ({ sends: fixture.sends, deletes: fixture.deletes }));
        assert.equal(outcome.status, 'sent', `${mode} WYSIWYG must send cleanly: ${JSON.stringify(outcome)}`);
        assert.equal(state.sends, 1, `${mode}: exactly 1 send`);
        assert.equal(state.deletes, 0, `${mode}: 0 deletes`);
        assert.equal(outcome.diagnosticProgress.counters.fillCalls, 1, `${mode}: single attempt (fillCalls === 1)`);
        assert.ok(outcome.diagnosticProgress.counters.chunkDifferences > 0, `${mode}: expected faithful normalization adoptions`);
        assert.ok(outcome.diagnosticProgress.counters.batchedChunks <= 8, `${mode}: expected <= 8 chunks`);
      });
    }

    // Verify batchedPayload is preserved after faithful mid-batch normalization (post-write corruption MUST still be caught!)
    await withDotPage(async ({ page, baseArgs }) => {
      await page.evaluate(() => {
        const el = document.querySelector('[data-composer-markdown]');
        let insertCount = 0;
        const baseExec = document.execCommand;
        document.execCommand = (method, ui, value) => {
          const ok = baseExec(method, ui, value);
          if (method === 'insertHTML') {
            insertCount++;
            if (insertCount === 2) {
              // Faithful markdown link normalization on chunk 2
              el.textContent = el.innerText.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1');
              const r = document.createRange();
              r.selectNodeContents(el);
              r.collapse(false);
              const s = window.getSelection();
              s.removeAllRanges();
              s.addRange(r);
            }
          }
          return ok;
        };
        // After insertChunkedPass completes and enters pre-send wait(180), corrupt composer text
        fixture.onWaitRun = async msg => {
          if (msg.delayMs === 180) {
            el.textContent = 'UNEXPECTED_POST_WRITE_CORRUPTION';
          }
        };
      });

      const outcome = await page.evaluate(pageAction, {
        ...baseArgs,
        prompt: prompt28k,
        extensionClock: true,
        persistentDelivery: true,
        unlimitedReadiness: true,
        runDeadline: Date.now() + 20_000,
        runId: 'ac3-batched-payload-preserved',
      });
      const state = await page.evaluate(() => ({ sends: fixture.sends, deletes: fixture.deletes }));
      assert.equal(outcome.status, 'blocked', `post-write corruption must be blocked: ${JSON.stringify(outcome)}`);
      assert.equal(outcome.diagnosticCode, 'chunk-mismatch');
      assert.equal(state.sends, 0, '0 sends on post-write corruption');
      assert.equal(state.deletes, 0, '0 deletes on post-write corruption');
    });
  });

  test('AC-3.2: Genuine unexpected replacement AND silent late-chunk truncation abort with chunk-mismatch, 0 sends, 0 deletes', async () => {
    const prompt28k = buildLargeMarkdownPrompt(28_600);
    const badCases = [
      ['unexpected-replacement', 'unexpected replacement'],
      ['post-write-corruption', 'UNEXPECTED_POST_WRITE_CORRUPTION'],
      ['late-chunk-truncation', 'TRUNCATE_FINAL_CHUNK'],
      ['newline-flattening', 'FLATTEN_NEWLINES'],
    ];

    for (const [label, mode] of badCases) {
      await withDotPage(async ({ page, baseArgs }) => {
        await page.evaluate(corruptMode => {
          const el = document.querySelector('[data-composer-markdown]');
          let insertCount = 0;
          let prevLen = 0;
          const baseExec = document.execCommand;
          document.execCommand = (method, ui, value) => {
            if (method === 'insertHTML') {
              prevLen = el.innerText.length;
            }
            const ok = baseExec(method, ui, value);
            if (method === 'insertHTML') {
              insertCount++;
              if (corruptMode === 'TRUNCATE_FINAL_CHUNK') {
                // On final chunk (when final marker lands), drop > 50% of the final chunk
                if (el.innerText.includes('END_OF_V522_PROMPT_VERIFICATION_TAIL_9999')) {
                  const full = el.innerText;
                  const addedLen = full.length - prevLen;
                  const truncated = full.slice(0, prevLen + Math.floor(addedLen * 0.3));
                  el.textContent = truncated;
                  const r = document.createRange();
                  r.selectNodeContents(el);
                  r.collapse(false);
                  const s = window.getSelection();
                  s.removeAllRanges();
                  s.addRange(r);
                }
              } else if (corruptMode === 'FLATTEN_NEWLINES' && insertCount === 2) {
                el.textContent = el.innerText.replace(/\n+/g, ' ');
                const r = document.createRange();
                r.selectNodeContents(el);
                r.collapse(false);
                const s = window.getSelection();
                s.removeAllRanges();
                s.addRange(r);
              } else if (insertCount === 2) {
                el.textContent = corruptMode;
                const r = document.createRange();
                r.selectNodeContents(el);
                r.collapse(false);
                const s = window.getSelection();
                s.removeAllRanges();
                s.addRange(r);
              }
            }
            return ok;
          };
        }, mode);

        const outcome = await page.evaluate(pageAction, {
          ...baseArgs,
          prompt: prompt28k,
          extensionClock: true,
          persistentDelivery: true,
          unlimitedReadiness: true,
          runDeadline: Date.now() + 20_000,
          runId: 'ac3-bad-' + label,
        });
        const state = await page.evaluate(() => ({ sends: fixture.sends, deletes: fixture.deletes }));
        assert.equal(outcome.status, 'blocked', `${label}: expected blocked, got ${JSON.stringify(outcome)}`);
        assert.equal(outcome.diagnosticCode, 'chunk-mismatch', `${label}: expected chunk-mismatch`);
        assert.equal(state.sends, 0, `${label}: must have 0 sends`);
        assert.equal(state.deletes, 0, `${label}: must have 0 deletes`);
      });
    }
  });
});

// ============================================================================
// AC-4: Frozen/Discarded tab wake, 'tab-frozen' allowlists, autoDiscardable self-heal, Web Lock keep-warm
// ============================================================================
describe('AC-4: Web Lock keep-warm, frozen wake/allowlists, discarded fast-wake, and autoDiscardable self-heal', () => {
  test('AC-4.1: content.js AC_KEEP_WARM Web Lock lifecycle, acquire-after-release/teardown race (0 leaks), single listener counts', async () => {
    const activeLocks = new Set();
    const pendingGrants = [];
    let requestCalls = 0;

    const mockLocks = {
      request(name, opts, cb) {
        requestCalls++;
        assert.equal(opts?.mode, 'exclusive');
        assert.ok(name.startsWith('agent-continue-keepwarm-'), `unexpected lock name: ${name}`);
        return new Promise(resolveOuter => {
          pendingGrants.push(() => {
            activeLocks.add(name);
            Promise.resolve(cb({ name, mode: opts.mode })).then(() => {
              activeLocks.delete(name);
              resolveOuter();
            });
          });
        });
      },
    };

    const h = createContentHarness({ navigator: { locks: mockLocks } });
    assert.equal(h.onMessageListeners.length, 1, 'must keep onMessage listener count === 1');
    assert.equal(h.windowListeners.get('pagehide')?.length, 1, 'must keep pagehide listener count === 1');

    // Acquire and grant
    const r1 = h.dispatchRuntimeMessage({ type: 'AC_KEEP_WARM', active: true });
    assert.deepEqual({ ...r1 }, { ok: true, keepWarm: true, hasLocks: true });
    assert.equal(requestCalls, 1);
    pendingGrants.shift()();
    await delay(0);
    assert.equal(activeLocks.size, 1, 'lock should be actively held');

    // Redundant acquire does not create a second request
    h.dispatchRuntimeMessage({ type: 'AC_KEEP_WARM', active: true });
    assert.equal(requestCalls, 1);

    // Release resolves held lock immediately
    const r2 = h.dispatchRuntimeMessage({ type: 'AC_KEEP_WARM', active: false });
    assert.deepEqual({ ...r2 }, { ok: true, keepWarm: false, hasLocks: true });
    await delay(0);
    assert.equal(activeLocks.size, 0, 'lock must be released on active: false');

    // Race 1: acquire-after-release (active: false arrives BEFORE navigator.locks callback fires)
    h.dispatchRuntimeMessage({ type: 'AC_KEEP_WARM', active: true });
    assert.equal(pendingGrants.length, 1);
    h.dispatchRuntimeMessage({ type: 'AC_KEEP_WARM', active: false });
    pendingGrants.shift()(); // Late grant resolves immediately
    await delay(0);
    assert.equal(activeLocks.size, 0, 'acquire-after-release race must leak 0 locks');

    // AC_WAKE_PING acquires lock when keepWarm: true, reports awake
    const pingResp = h.dispatchRuntimeMessage({ type: 'AC_WAKE_PING', keepWarm: true });
    assert.equal(pingResp.ok, true);
    assert.equal(pingResp.awake, true);
    assert.equal(pingResp.keepWarm, true);
    assert.equal(pendingGrants.length, 1);

    // Race 2: teardown (pagehide) arrives BEFORE pending lock callback fires
    h.firePageHide();
    pendingGrants.shift()();
    await delay(0);
    assert.equal(activeLocks.size, 0, 'acquire-after-teardown race must leak 0 locks');
  });

  test('AC-4.2: background.js syncTabKeepWarm ACK gating & legacy PAUSE mock receives 0 extra messages', async () => {
    // Part A: ACKed keep-warm sends active: false on PAUSE
    {
      const h = await createBgHarness({
        onTabSendMessage: async (_tabId, msg) => {
          if (msg?.type === 'AC_KEEP_WARM') return { ok: true, keepWarm: msg.active === true, hasLocks: true };
          return { revoked: true };
        },
      });
      try {
        await h.start();
        await until(() => h.state.tabMessages.some(m => m.message?.type === 'AC_KEEP_WARM' && m.message.active === true), 'keep-warm acquire');
        await delay(10); // let ACK populate activeKeepWarmTabs
        const res = await h.message({ type: 'PAUSE' });
        assert.equal(res.job.enabled, false);
        assert.ok(
          h.state.tabMessages.some(m => m.message?.type === 'AC_KEEP_WARM' && m.message.active === false),
          'PAUSE must release previously ACKed keep-warm lock',
        );
      } finally {
        await h.cleanup();
      }
    }

    // Part B: Legacy { revoked: true } mock must receive 0 AC_KEEP_WARM active: false messages on PAUSE
    {
      const h = await createBgHarness({
        onTabSendMessage: async (_tabId, msg) => ({ revoked: true, runId: msg?.runId, resultToken: msg?.resultToken }),
      });
      try {
        await h.start();
        await delay(10);
        const beforePauseCount = h.state.tabMessages.length;
        const res = await h.message({ type: 'PAUSE' });
        assert.equal(res.job.enabled, false);
        await delay(10);
        const pauseMsgs = h.state.tabMessages.slice(beforePauseCount);
        assert.equal(
          pauseMsgs.filter(m => m.message?.type === 'AC_KEEP_WARM').length,
          0,
          `legacy mock must receive 0 extra AC_KEEP_WARM messages on PAUSE, got ${JSON.stringify(pauseMsgs)}`,
        );
      } finally {
        await h.cleanup();
      }
    }

    // Part C: PAUSE before delayed ACK resolves sends compensating release
    {
      const ackGate = deferred();
      const h = await createBgHarness({
        onTabSendMessage: async (_tabId, msg) => {
          if (msg?.type === 'AC_KEEP_WARM' && msg.active === true) {
            await ackGate.promise;
            return { ok: true, keepWarm: true, hasLocks: true };
          }
          return { ok: true, keepWarm: false };
        },
      });
      try {
        await h.start();
        await until(() => h.state.tabMessages.some(m => m.message?.type === 'AC_KEEP_WARM' && m.message.active === true));
        await h.message({ type: 'PAUSE' });
        ackGate.resolve();
        await until(() => h.state.tabMessages.some(m => m.message?.type === 'AC_KEEP_WARM' && m.message.active === false), 'compensating release');
      } finally {
        ackGate.resolve();
        await h.cleanup();
      }
    }

    // Part D: Overlapping syncTabKeepWarm(tabId, true) calls must NOT send bogus active:false when call #1's ACK resolves late
    {
      const firstAck = deferred();
      let trueCalls = 0;
      const h = await createBgHarness({
        onTabSendMessage: async (_tabId, msg) => {
          if (msg?.type === 'AC_KEEP_WARM' && msg.active === true) {
            trueCalls++;
            if (trueCalls === 1) await firstAck.promise;
            return { ok: true, keepWarm: true, hasLocks: true };
          }
          return { ok: true, keepWarm: false };
        },
      });
      try {
        await h.start();
        await until(() => trueCalls === 1, 'first keep-warm sent');
        // Trigger second overlapping syncTabKeepWarm(7, true) via bound-tab onUpdated complete
        h.chrome.tabs.onUpdated.emit(7, { status: 'complete' }, copy(h.state.tabs.get(7)));
        await until(() => trueCalls >= 2, 'second overlapping keep-warm sent');
        firstAck.resolve();
        await delay(30);
        assert.equal(
          h.state.tabMessages.filter(m => m.message?.type === 'AC_KEEP_WARM' && m.message.active === false).length,
          0,
          'overlapping keep-warm ACK #1 must NOT emit bogus AC_KEEP_WARM active:false',
        );
      } finally {
        firstAck.resolve();
        await h.cleanup();
      }
    }
  });

  test('AC-4.3: Frozen non-discarded tab wake (thaw on ping, cancel mid-ping, defer tab-frozen + allowlists, instant wake on onUpdated frozen:false)', async () => {
    // 1. Thawed on AC_WAKE_PING -> proceeds immediately on the same round
    {
      const h = await createBgHarness();
      try {
        await h.start();
        h.state.tabs.set(7, { ...h.state.tabs.get(7), frozen: true, discarded: false, autoDiscardable: true });
        h.onTabSendMessage = async (tabId, msg) => {
          if (msg?.type === 'AC_WAKE_PING') {
            h.state.tabs.get(tabId).frozen = false;
            return { ok: true, awake: true, keepWarm: true };
          }
          return { ok: true };
        };
        const res = await h.message({ type: 'SEND_NOW' });
        assert.equal(res.job.sentCount, 1, 'thawed tab must proceed on the same round');
        assert.equal(h.state.reloads.length, 0, '0 reloads on frozen tab');
        assert.equal(h.state.tabs.get(7).autoDiscardable, false);
        assert.ok(h.state.tabUpdates.every(u => !('active' in u)));
        assert.ok(h.state.tabMessages.some(m => m.message?.type === 'AC_WAKE_PING'));
      } finally {
        await h.cleanup();
      }
    }

    // 2. Paused mid-ping -> aborts cleanly via post-await cancel fence
    {
      const pingGate = deferred();
      const h = await createBgHarness();
      try {
        await h.start();
        h.state.tabs.set(7, { ...h.state.tabs.get(7), frozen: true, discarded: false });
        h.onTabSendMessage = async (tabId, msg) => {
          if (msg?.type === 'AC_WAKE_PING') {
            await pingGate.promise;
            h.state.tabs.get(tabId).frozen = false;
            return { ok: true, awake: true, keepWarm: true };
          }
          return { revoked: true, runId: msg?.runId, resultToken: msg?.resultToken };
        };
        const sendPromise = h.message({ type: 'SEND_NOW' });
        await until(() => h.state.tabMessages.some(m => m.message?.type === 'AC_WAKE_PING'), 'ping sent');
        const pauseRes = await h.message({ type: 'PAUSE' });
        assert.equal(pauseRes.job.enabled, false);
        pingGate.resolve();
        await sendPromise;
        assert.equal(h.sends().length, 0, 'paused mid-ping must abort with 0 sends');
        assert.equal(h.state.session.job.sentCount, 0);
        await until(
          () => h.state.tabMessages.some(m => m.message?.type === 'AC_KEEP_WARM' && m.message.active === false),
          'paused mid-ping must send compensating AC_KEEP_WARM active:false to avoid leaking wake-acquired lock',
        );
        await delay(20);
        assert.equal(
          h.state.tabMessages.filter(m => m.message?.type === 'AC_KEEP_WARM' && m.message.active === false).length,
          1,
          'within-800ms mid-ping PAUSE must send exactly 1 compensating release (not 2 duplicates)',
        );
      } finally {
        pingGate.resolve();
        await h.cleanup();
      }
    }

    // 2b. Paused mid-ping with late ACK resolving AFTER the 800ms timeout cutoff -> still sends exactly 1 compensating release
    {
      const latePingGate = deferred();
      const h = await createBgHarness();
      try {
        await h.start();
        h.state.tabs.set(7, { ...h.state.tabs.get(7), frozen: true, discarded: false });
        h.onTabSendMessage = async (_tabId, msg) => {
          if (msg?.type === 'AC_WAKE_PING') {
            await latePingGate.promise;
            return { ok: true, awake: true, keepWarm: true };
          }
          return { revoked: true, runId: msg?.runId, resultToken: msg?.resultToken };
        };
        const sendPromise = h.message({ type: 'SEND_NOW' });
        await until(() => h.state.tabMessages.some(m => m.message?.type === 'AC_WAKE_PING'), 'late ping sent');
        await delay(860); // exceed 800ms raceWithTimeout cutoff so wakeRace.timedOut === true
        await sendPromise;
        await h.message({ type: 'PAUSE' });
        latePingGate.resolve();
        await until(
          () => h.state.tabMessages.filter(m => m.message?.type === 'AC_KEEP_WARM' && m.message.active === false).length === 1,
          'post-800ms late wake ACK after PAUSE must send compensating release',
        );
        await delay(20);
        assert.equal(
          h.state.tabMessages.filter(m => m.message?.type === 'AC_KEEP_WARM' && m.message.active === false).length,
          1,
          'post-800ms late wake ACK must emit exactly 1 compensating release',
        );
      } finally {
        latePingGate.resolve();
        await h.cleanup();
      }
    }

    // 3. Still frozen -> busy + tab-frozen preserved in delivery-diagnostics & activity-export, 0 reloads, 60s retry, AND onUpdated({ frozen: false }) wakes immediately!
    {
      const h = await createBgHarness();
      try {
        await h.start();
        h.state.tabs.set(7, { ...h.state.tabs.get(7), frozen: true, discarded: false, autoDiscardable: true });
        h.onTabSendMessage = async (_tabId, msg) => {
          if (msg?.type === 'AC_WAKE_PING') return { ok: true, awake: true, keepWarm: true }; // tab.frozen stays true!
          return { ok: true };
        };
        const beforeNow = Date.now();
        const frozenRes = await h.message({ type: 'SEND_NOW' });
        assert.equal(frozenRes.job.enabled, true);
        assert.equal(frozenRes.job.lastDiagnosticCode, 'tab-frozen');
        assert.equal(h.state.reloads.length, 0, 'still-frozen tab must have reloads === 0');
        assert.equal(h.state.tabs.get(7).autoDiscardable, false);
        assert.ok(h.state.tabUpdates.every(u => !('active' in u)), 'must never steal focus');
        assert.ok(frozenRes.job.nextAt > beforeNow + 59_000, `expected nextAt > now + 59s, got delta ${frozenRes.job.nextAt - beforeNow}ms`);

        // Verify 'tab-frozen' preserved in delivery-diagnostics AND activity-export
        const directTrace = updateDeliveryTrace(createDeliveryTrace(1), { state: 'busy', reason: 'tab-frozen' });
        assert.equal(directTrace.reason, 'tab-frozen', 'delivery-diagnostics REASONS must preserve tab-frozen');
        await until(() => h.state.local.logs?.some(e => e.diagnostic?.code === 'tab-frozen'), 'tab-frozen log persisted');
        await until(() => h.state.local.deliveryDiagnostics?.some(d => d.reason === 'tab-frozen'), 'tab-frozen delivery trace persisted');
        const exported = buildActivityExport({
          logs: h.state.local.logs,
          deliveries: h.state.local.deliveryDiagnostics,
        });
        assert.ok(exported.logs.some(e => e.diagnostic?.code === 'tab-frozen'), 'activity-export must preserve tab-frozen log code');
        assert.ok(exported.deliveries.some(d => d.reason === 'tab-frozen'), 'activity-export must preserve tab-frozen delivery reason');

        // Thaw via onUpdated({ frozen: false }) -> fast wake (nextAt <= now + 2000) and sends cleanly!
        h.state.tabs.get(7).frozen = false;
        h.chrome.tabs.onUpdated.emit(7, { frozen: false }, copy(h.state.tabs.get(7)));
        await until(() => h.state.session.job.nextAt <= Date.now() + 2000, 'thaw fast-wake nextAt');
        assert.ok(h.state.session.job.nextAt <= Date.now() + 2000);
        await until(() => h.state.session.job.sentCount === 1, 'thaw fast-wake send execution', 3500);
        assert.equal(h.state.session.job.sentCount, 1);
      } finally {
        await h.cleanup();
      }
    }
  });

  test('AC-4.4: Discarded tab reload fast-wakes (nextAt <= now + 2000) whether onUpdated(complete) fires during phase=sending OR phase=idle', async () => {
    // Case A: onUpdated({ status: 'complete' }) fires BEFORE finishRoundLocked while phase === 'sending'
    {
      const h = await createBgHarness();
      try {
        await h.start();
        h.state.tabs.set(7, { ...h.state.tabs.get(7), discarded: true, frozen: false, status: 'unloaded' });
        h.onTabReload = async tabId => {
          assert.equal(h.state.session.job.phase, 'sending', 'reload runs while phase === sending');
          h.state.tabs.get(tabId).discarded = false;
          h.state.tabs.get(tabId).status = 'complete';
          h.chrome.tabs.onUpdated.emit(tabId, { status: 'complete' }, copy(h.state.tabs.get(tabId)));
          // Yield briefly so onUpdated transaction marks pendingWake.completed = true before finishRoundLocked
          await delay(25);
        };
        const res = await h.message({ type: 'SEND_NOW' });
        assert.equal(h.state.reloads.length, 1);
        assert.equal(res.job.phase, 'idle');
        assert.ok(res.job.nextAt <= Date.now() + 2000, `sending-phase race must fast-wake, got delta ${res.job.nextAt - Date.now()}ms`);
        await until(() => h.state.session.job.sentCount === 1, 'fast-wake send after sending-phase complete', 3500);
        assert.equal(h.state.session.job.sentCount, 1);
      } finally {
        await h.cleanup();
      }
    }

    // Case B: onUpdated({ status: 'complete' }) fires AFTER finishRoundLocked while phase === 'idle'
    {
      const h = await createBgHarness();
      try {
        await h.start();
        h.state.tabs.set(7, { ...h.state.tabs.get(7), discarded: true, frozen: false, status: 'unloaded' });
        const res = await h.message({ type: 'SEND_NOW' });
        assert.equal(h.state.reloads.length, 1);
        assert.equal(res.job.phase, 'idle');
        assert.ok(res.job.nextAt > Date.now() + 55_000, 'initial backoff before complete is 60s');

        h.state.tabs.get(7).discarded = false;
        h.state.tabs.get(7).status = 'complete';
        h.chrome.tabs.onUpdated.emit(7, { status: 'complete' }, copy(h.state.tabs.get(7)));
        await until(() => h.state.session.job.nextAt <= Date.now() + 2000, 'idle-phase fast-wake nextAt');
        assert.ok(h.state.session.job.nextAt <= Date.now() + 2000);
        await until(() => h.state.session.job.sentCount === 1, 'fast-wake send after idle-phase complete', 3500);
        assert.equal(h.state.session.job.sentCount, 1);
      } finally {
        await h.cleanup();
      }
    }
  });

  test('AC-4.5: onUpdated({ autoDiscardable: true }) with undefined tab.url re-protects inside transact() with 10s cooldown without fighting restoreDiscard', async () => {
    const h = await createBgHarness();
    try {
      await h.start();
      assert.equal(h.state.tabs.get(7).autoDiscardable, false);
      const updatesAfterStart = h.state.tabUpdates.length;

      // Browser resets autoDiscardable: true and emits onUpdated with tab.url === undefined
      h.state.tabs.get(7).autoDiscardable = true;
      h.chrome.tabs.onUpdated.emit(7, { autoDiscardable: true }, { id: 7 });
      await until(() => h.state.tabs.get(7).autoDiscardable === false, 'autoDiscardable self-heal');
      assert.equal(h.state.tabUpdates.length, updatesAfterStart + 1);

      // Immediate second reset within 10s cooldown must NOT trigger another tabs.update
      h.state.tabs.get(7).autoDiscardable = true;
      h.chrome.tabs.onUpdated.emit(7, { autoDiscardable: true }, { id: 7 });
      await delay(40);
      assert.equal(h.state.tabUpdates.length, updatesAfterStart + 1, '10s cooldown must suppress duplicate updates');

      // Pause restores autoDiscardable: true; onUpdated after PAUSE must NOT fight restoreDiscard
      await h.message({ type: 'PAUSE' });
      assert.equal(h.state.tabs.get(7).autoDiscardable, true);
      const updatesAfterPause = h.state.tabUpdates.length;
      h.chrome.tabs.onUpdated.emit(7, { autoDiscardable: true }, { id: 7 });
      await delay(40);
      assert.equal(h.state.tabs.get(7).autoDiscardable, true, 'must not re-protect after PAUSE');
      assert.equal(h.state.tabUpdates.length, updatesAfterPause);
    } finally {
      await h.cleanup();
    }
  });
});

// ============================================================================
// AC-5: Zero 6.3h target-changed SPA rebind dropout
// ============================================================================
describe('AC-5: Zero-dropout SPA rebind, hydration retry, and discarded/frozen orphan handling', () => {
  test('AC-5.1: Orphaned job rebinds via SPA onUpdated({ url }) WITHOUT status:complete while preserving future nextAt', async () => {
    const futureNextAt = Date.now() + 180_000;
    const saved = {
      ...DEFAULT_CONFIG,
      id: 'job-spa-rebind-1',
      runId: 'run-spa-1',
      enabled: true,
      tabId: null,
      url: ORIGINAL_URL,
      title: 'Synthetic',
      targetIdentity: 'acct~dot',
      phase: 'idle',
      sentCount: 0,
      unknownCount: 0,
      nextAt: futureNextAt,
    };
    const h = await createBgHarness({
      session: { job: copy(saved), browserRestoredLoggedJobId: saved.id },
      local: { resumeJob: copy(saved) },
      tabs: [{ id: 11, url: OTHER_URL, active: false }], // status intentionally undefined
    });
    try {
      h.state.tabs.get(11).url = ORIGINAL_URL;
      h.chrome.tabs.onUpdated.emit(11, { url: ORIGINAL_URL }, { id: 11, url: ORIGINAL_URL });
      await until(() => h.state.session.job.tabId === 11, 'SPA URL rebind');
      assert.equal(h.state.session.job.tabId, 11);
      assert.ok(h.state.session.job.nextAt >= futureNextAt - 1000, 'future nextAt must be preserved without accelerating');
      assert.equal(h.sends().length, 0, 'future-scheduled rebind must not immediately send');
    } finally {
      await h.cleanup();
    }
  });

  test('AC-5.2: SPA hydration retry completes rebind on single bounded 1500ms retry after initial probe failure', async () => {
    const saved = {
      ...DEFAULT_CONFIG,
      id: 'job-spa-hydrate-1',
      runId: 'run-spa-h1',
      enabled: true,
      tabId: null,
      url: ORIGINAL_URL,
      title: 'Synthetic',
      targetIdentity: 'acct~dot',
      phase: 'idle',
      sentCount: 0,
      unknownCount: 0,
      nextAt: Date.now() + 180_000,
    };
    let probeAttempts = 0;
    const h = await createBgHarness({
      session: { job: copy(saved), browserRestoredLoggedJobId: saved.id },
      local: { resumeJob: copy(saved) },
      tabs: [{ id: 12, url: OTHER_URL, active: false }],
      pageResult: async args => {
        if (args.mode === 'check') {
          probeAttempts++;
          if (probeAttempts === 1) {
            return { status: 'blocked', diagnosticCode: 'composer-unavailable', message: 'SPA still hydrating' };
          }
          return { status: 'ready', assistantToken: 'a-1', assistantCount: 1 };
        }
        return { status: 'sent', assistantToken: 'a-2', assistantCount: 2 };
      },
    });
    try {
      h.state.tabs.get(12).url = ORIGINAL_URL;
      h.chrome.tabs.onUpdated.emit(12, { url: ORIGINAL_URL }, { id: 12, url: ORIGINAL_URL });
      await until(() => probeAttempts === 1, 'initial SPA probe attempt');
      await delay(50);
      assert.equal(h.state.session.job.tabId, null, 'must stay unbound after failed initial hydration probe');

      await until(() => h.state.session.job.tabId === 12, '1500ms SPA hydration retry rebind', 3500);
      assert.equal(probeAttempts, 2, 'should succeed on single bounded 1500ms retry');
      assert.equal(h.state.session.job.tabId, 12);
    } finally {
      await h.cleanup();
    }
  });

  test('AC-5.3: Unique discarded orphan triggers rate-limited reload (<=1/60s); unique frozen orphan gets AC_WAKE_PING{keepWarm:false} with 0 premature protectFromDiscard', async () => {
    // Part A: Discarded unique orphan
    {
      const saved = {
        ...DEFAULT_CONFIG,
        id: 'job-orphan-discard',
        runId: 'run-od-1',
        enabled: true,
        tabId: null,
        url: ORIGINAL_URL,
        title: 'Synthetic',
        targetIdentity: 'acct~dot',
        phase: 'idle',
        sentCount: 0,
        unknownCount: 0,
        nextAt: Date.now() + 180_000,
      };
      const h = await createBgHarness({
        session: { job: copy(saved), browserRestoredLoggedJobId: saved.id },
        local: { resumeJob: copy(saved) },
        tabs: [{ id: 15, url: ORIGINAL_URL, active: false, discarded: true, frozen: false }],
      });
      try {
        h.chrome.tabs.onUpdated.emit(15, { url: ORIGINAL_URL }, copy(h.state.tabs.get(15)));
        await until(() => h.state.reloads.length === 1, 'discarded orphan reload');
        assert.equal(h.state.session.job.tabId, null);
        assert.equal(h.state.tabUpdates.length, 0, 'no premature protectFromDiscard before probe');

        // Second event within 60s must be rate-limited
        h.chrome.tabs.onUpdated.emit(15, { url: ORIGINAL_URL }, copy(h.state.tabs.get(15)));
        await delay(40);
        assert.equal(h.state.reloads.length, 1, 'orphan reload must be rate-limited to at most once per 60s');

        // Completing reload finishes rebind
        h.state.tabs.get(15).discarded = false;
        h.state.tabs.get(15).status = 'complete';
        h.chrome.tabs.onUpdated.emit(15, { status: 'complete' }, copy(h.state.tabs.get(15)));
        await until(() => h.state.session.job.tabId === 15, 'rebind after discarded reload complete');
      } finally {
        await h.cleanup();
      }
    }

    // Part B: Frozen unique orphan
    {
      const saved = {
        ...DEFAULT_CONFIG,
        id: 'job-orphan-frozen',
        runId: 'run-of-1',
        enabled: true,
        tabId: null,
        url: ORIGINAL_URL,
        title: 'Synthetic',
        targetIdentity: 'acct~dot',
        phase: 'idle',
        sentCount: 0,
        unknownCount: 0,
        nextAt: Date.now() + 180_000,
      };
      const h = await createBgHarness({
        session: { job: copy(saved), browserRestoredLoggedJobId: saved.id },
        local: { resumeJob: copy(saved) },
        tabs: [{ id: 16, url: ORIGINAL_URL, active: false, discarded: false, frozen: true, autoDiscardable: true }],
      });
      try {
        h.chrome.tabs.onUpdated.emit(16, { url: ORIGINAL_URL }, copy(h.state.tabs.get(16)));
        await until(() => h.state.tabMessages.some(m => m.tabId === 16 && m.message?.type === 'AC_WAKE_PING'), 'frozen orphan wake ping');
        const ping = h.state.tabMessages.find(m => m.tabId === 16 && m.message?.type === 'AC_WAKE_PING');
        assert.equal(ping.message.keepWarm, false, 'frozen orphan wake ping must set keepWarm: false');
        assert.equal(h.state.reloads.length, 0, 'frozen orphan must not reload');
        assert.equal(h.state.tabUpdates.length, 0, 'frozen orphan must NOT call premature protectFromDiscard');
        assert.equal(h.state.session.job.tabId, null);

        // Thawing completes rebind via onUpdated({ frozen: false })
        h.state.tabs.get(16).frozen = false;
        h.chrome.tabs.onUpdated.emit(16, { frozen: false }, copy(h.state.tabs.get(16)));
        await until(() => h.state.session.job.tabId === 16, 'rebind after frozen orphan thaws');
      } finally {
        await h.cleanup();
      }
    }
  });
});

// ============================================================================
// AC-6: 200-turn Dot DOM perf, zero innerText reflow, hidden-tab 15s MO, editor-commit cleanup
// ============================================================================
describe('AC-6: 200-turn DOM scan performance, zero innerText reflow, hidden-tab MutationObserver, and editor-commit cleanup', () => {
  test('AC-6.1: 200-turn Dot DOM content.js scan < 50ms, 0 innerText on snapshot, top-banner handback found while 200 historical buttons skipped, conditional innerText on closed sign-in card', async () => {
    function build200TurnDom({ withTopBannerHandback = false, withDecisionCard = false, withClosedSignIn = false } = {}) {
      let innerTextReads = 0;
      let historicalBtnReads = 0;

      const makeNode = (order, tag = 'DIV', extra = {}) => ({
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
          if (this.order < other.order) return 4;
          if (this.order > other.order) return 2;
          return 0;
        },
        getBoundingClientRect: () => ({ width: 120, height: 28, left: 10, top: 10, right: 130, bottom: 38 }),
        ...extra,
      });

      const userTurns = [];
      const assistantTurns = [];
      const controlBtns = [];

      if (withTopBannerHandback) {
        const bannerBtn = makeNode(0, 'BUTTON', {
          textContent: 'Give control back',
          disabled: false,
        });
        controlBtns.push(bannerBtn);
      }

      // 200 historical turns strictly before the latest user turn (each with a historical button)
      for (let i = 0; i < 200; i++) {
        const baseOrder = 10 + i * 3;
        const uTurn = makeNode(baseOrder, 'ARTICLE', {
          className: 'message-row self',
          textContent: `User turn ${i}`,
          getAttribute: attr => (attr === 'data-message-id' ? `acct~dot~Msg~u-${i}` : null),
          matches: sel => sel.includes('article.message-row.self'),
        });
        userTurns.push(uTurn);

        const histBtn = makeNode(baseOrder + 1, 'BUTTON', { disabled: false });
        Object.defineProperty(histBtn, 'textContent', {
          get() { historicalBtnReads++; return 'Old Action'; },
        });
        controlBtns.push(histBtn);

        const histText = `Assistant synthetic output for turn ${i}.`;
        const histBody = makeNode(baseOrder + 2, 'DIV', {
          className: 'message-body',
          textContent: histText,
          getAttribute: attr => (attr === 'data-message-id' ? `acct~dot~Msg~a-${i}` : null),
        });
        Object.defineProperty(histBody, 'innerText', {
          get() { innerTextReads++; return histText; },
        });
        const aTurn = makeNode(baseOrder + 2, 'ARTICLE', {
          className: 'message-row',
          textContent: histText,
          getAttribute: attr => (attr === 'data-message-id' ? `acct~dot~Msg~a-${i}` : null),
          matches: sel => sel.includes('article.message-row:not(.self)'),
          querySelector: sel => (sel === '.message-body' ? histBody : null),
        });
        histBody.parentElement = aTurn;
        assistantTurns.push(aTurn);
      }

      // Current (latest) user turn + latest assistant turn
      const latestBase = 10 + 200 * 3;
      const latestUser = makeNode(latestBase, 'ARTICLE', {
        className: 'message-row self',
        textContent: 'Latest user turn',
        getAttribute: attr => (attr === 'data-message-id' ? 'acct~dot~Msg~u-200' : null),
        matches: sel => sel.includes('article.message-row.self'),
      });
      userTurns.push(latestUser);

      const latestBodyText = withClosedSignIn
        ? 'Sign-in request closed\nPlease take over and continue.'
        : withDecisionCard
          ? 'Should I continue development or run tests first? Choose an option.'
          : 'Latest assistant synthetic output.';
      const latestBody = makeNode(latestBase + 1, 'DIV', {
        className: 'message-body',
        textContent: latestBodyText,
        getAttribute: attr => (attr === 'data-message-id' ? 'acct~dot~Msg~a-200' : null),
      });
      Object.defineProperty(latestBody, 'innerText', {
        get() { innerTextReads++; return latestBodyText; },
      });
      const latestAssistant = makeNode(latestBase + 1, 'ARTICLE', {
        className: 'message-row',
        textContent: latestBodyText,
        getAttribute: attr => (attr === 'data-message-id' ? 'acct~dot~Msg~a-200' : null),
        matches: sel => sel.includes('article.message-row:not(.self)'),
        querySelector: sel => (sel === '.message-body' ? latestBody : null),
      });
      latestBody.parentElement = latestAssistant;
      if (withDecisionCard) {
        const card = makeNode(latestBase + 1.5, 'DIV', {
          textContent: `${latestBodyText} Continue development Run tests first`,
          parentElement: latestAssistant,
        });
        const btn1 = makeNode(latestBase + 2, 'BUTTON', { textContent: 'Continue development', disabled: false, parentElement: card });
        const btn2 = makeNode(latestBase + 3, 'BUTTON', { textContent: 'Run tests first', disabled: false, parentElement: card });
        card.contains = n => n === card || n === btn1 || n === btn2;
        latestAssistant.contains = n => n === latestAssistant || n === latestBody || n === card || n === btn1 || n === btn2;
        latestAssistant.querySelectorAll = sel => (sel.includes('button') ? [btn1, btn2] : []);
        controlBtns.push(btn1, btn2);
      }
      assistantTurns.push(latestAssistant);

      const bodyEl = makeNode(-2, 'BODY');
      Object.defineProperty(bodyEl, 'innerText', {
        get() { innerTextReads++; return 'document body'; },
      });

      const doc = {
        body: bodyEl,
        documentElement: makeNode(-3, 'HTML'),
        visibilityState: 'visible',
        querySelector: () => null,
        querySelectorAll(sel) {
          if (sel.includes('article.message-row.self')) return userTurns;
          if (sel.includes('article.message-row:not(.self)')) return assistantTurns;
          if (sel.includes('button') && sel.includes('[role="button"]')) return controlBtns;
          return [];
        },
      };

      return {
        doc,
        getStats: () => ({ innerTextReads, historicalBtnReads }),
      };
    }

    // 1. Top-banner handback at index 0 found, 200 historical buttons skipped, 0 innerText reads, < 50ms
    {
      const { doc, getStats } = build200TurnDom({ withTopBannerHandback: true });
      const h = createContentHarness({ document: doc });
      const t0 = performance.now();
      await h.drainNextScan();
      const scanMs = performance.now() - t0;
      const stats = getStats();
      assert.ok(scanMs < 50, `200-turn content.js scan took ${scanMs.toFixed(2)}ms (must be < 50ms)`);
      assert.equal(stats.innerTextReads, 0, 'expected 0 innerText reads on normal 200-turn scan');
      assert.equal(stats.historicalBtnReads, 0, 'expected 200 historical turn buttons skipped');
      assert.ok(
        h.sentMessages.some(m => m.type === 'TAKEOVER_PROMPT_OBSERVED' && m.assistantToken === 'handover:Give control back'),
        `top-banner handback button at index 0 must still be detected; got ${JSON.stringify(h.sentMessages)}`,
      );
    }

    // 2. Structured decision card invokes getAssistantSnapshot with 0 innerText reads and < 50ms
    {
      const { doc, getStats } = build200TurnDom({ withDecisionCard: true });
      const h = createContentHarness({ document: doc });
      const t0 = performance.now();
      await h.drainNextScan();
      const scanMs = performance.now() - t0;
      const stats = getStats();
      assert.ok(scanMs < 50, `200-turn decision snapshot scan took ${scanMs.toFixed(2)}ms`);
      assert.equal(stats.innerTextReads, 0, 'getAssistantSnapshot must read 0 innerText');
      assert.ok(
        h.sentMessages.some(m => m.type === 'DECISION_CARD_OBSERVED'),
        `expected DECISION_CARD_OBSERVED, got ${JSON.stringify(h.sentMessages)}`,
      );
    }

    // 3. Closed sign-in card text triggers conditional innerText read
    {
      const { doc, getStats } = build200TurnDom({ withClosedSignIn: true });
      const h = createContentHarness({ document: doc });
      await h.drainNextScan();
      const stats = getStats();
      assert.equal(stats.innerTextReads, 1, 'conditional innerText must run once when closed sign-in card text matches');
    }
  });

  test('AC-6.2: Hidden-tab MutationObserver enforces 15s minScanGapMs (undefined keeps 2s) and scanInFlight queues reschedule without dropping', async () => {
    // 1. visibilityState === 'hidden' -> 15_000 ms minScanGapMs
    {
      const h = createContentHarness({ visibilityState: 'hidden', initialDateMs: 50_000 });
      await h.drainNextScan();
      assert.equal(h.timers.size, 0);
      h.mutationObservers[0].cb([{ target: { nodeType: 1, closest: () => null, querySelector: () => null } }]);
      assert.equal(h.timers.size, 1);
      const { delay: scheduledDelay } = h.timers.values().next().value;
      assert.equal(scheduledDelay, 15_000, `hidden-tab MO minScanGapMs must be 15000ms, got ${scheduledDelay}`);
    }

    // 2. visibilityState === undefined -> 2_000 ms minScanGapMs
    {
      const h = createContentHarness({ visibilityState: undefined, initialDateMs: 50_000 });
      await h.drainNextScan();
      assert.equal(h.timers.size, 0);
      h.mutationObservers[0].cb([{ target: { nodeType: 1, closest: () => null, querySelector: () => null } }]);
      assert.equal(h.timers.size, 1);
      const { delay: scheduledDelay } = h.timers.values().next().value;
      assert.equal(scheduledDelay, 2_000, `undefined visibilityState MO minScanGapMs must remain 2000ms, got ${scheduledDelay}`);
    }

    // 3. Mutation arriving during scanInFlight sets scanRescheduleQueued without dropping or traversing DOM
    {
      const inFlightReply = deferred();
      let closestCalledDuringInFlight = 0;
      const h = createContentHarness({
        visibilityState: 'visible',
        initialDateMs: 50_000,
        onClassify: () => ({ safe: false, kind: 'oauth-popup', evidence: ['oauth'], confidence: 1 }),
        onSendMessage: () => inFlightReply.promise,
      });
      // Kick off scan so it awaits safeSendMessage (scanInFlight === true)
      const [tid, tEntry] = h.timers.entries().next().value;
      h.timers.delete(tid);
      tEntry.fn();
      const [iid, idleFn] = h.idles.entries().next().value;
      h.idles.delete(iid);
      const scanPromise = idleFn();

      // Mutation arrives while scanInFlight === true
      h.mutationObservers[0].cb([{
        target: {
          nodeType: 1,
          closest() { closestCalledDuringInFlight++; return null; },
        },
      }]);
      assert.equal(closestCalledDuringInFlight, 0, 'scanInFlight fast-exit must skip DOM traversal');
      assert.equal(h.timers.size, 0, 'must wait for in-flight scan to finish before scheduling');

      // Complete in-flight scan -> finally block must schedule queued reschedule
      inFlightReply.resolve({ handled: true });
      await scanPromise;
      assert.equal(h.timers.size, 1, 'scanRescheduleQueued must schedule a follow-up scan after scanInFlight clears');
    }
  });

  test('AC-6.3: adapter.js assistantState on 200-turn Dot DOM calls getComputedStyle on O(1) trailing turns only', async () => {
    await withDotPage(async ({ page, baseArgs }) => {
      await page.evaluate(() => {
        const conv = document.getElementById('conversation');
        conv.innerHTML = '';
        for (let i = 0; i < 200; i++) {
          const u = document.createElement('article');
          u.className = 'message-row self';
          u.setAttribute('data-message-id', `acct~dot~Msg~u-${i}`);
          u.innerHTML = `<div class="message-body" data-message-id="acct~dot~Msg~u-${i}">User message ${i}</div>`;
          const a = document.createElement('article');
          a.className = 'message-row';
          a.setAttribute('data-message-id', `acct~dot~Msg~a-${i}`);
          a.setAttribute('data-turn-idx', String(i));
          a.innerHTML = `<div class="message-body" data-message-id="acct~dot~Msg~a-${i}" data-turn-idx="${i}">Assistant response ${i}</div>`;
          conv.append(u, a);
        }
        window.__styledAssistantTurns = new Set();
        const origGetComputedStyle = window.getComputedStyle.bind(window);
        window.getComputedStyle = (el, pseudo) => {
          const idx = el?.getAttribute?.('data-turn-idx');
          if (idx != null) window.__styledAssistantTurns.add(Number(idx));
          return origGetComputedStyle(el, pseudo);
        };
      });

      const outcome = await page.evaluate(pageAction, {
        ...baseArgs,
        mode: 'check',
        runId: 'ac6-adapter-200turns',
      });
      const styledTurns = await page.evaluate(() => [...window.__styledAssistantTurns]);
      assert.equal(outcome.status, 'ready', JSON.stringify(outcome));
      assert.equal(outcome.assistantCount, 200);
      assert.ok(
        styledTurns.length <= 3,
        `expected getComputedStyle on O(1) trailing turns, got ${styledTurns.length} distinct turns: ${styledTurns.slice(0, 10).join(',')}`,
      );
      assert.ok(styledTurns.every(idx => idx >= 197), `unexpected historical turn styled: ${styledTurns.join(',')}`);
    });
  });

  test('AC-6.4: editor-commit.js attaches pagehide on window (0 document listeners) and releases refs on pagehide and TTL expiry', () => {
    // 1. Release on window pagehide (idempotent listener, 0 document pagehide listeners)
    {
      const h = createEditorCommitHarness();
      const tok1 = randomUUID();
      const tok2 = randomUUID();
      const res1 = h.run({ phase: 'prepare', receiptBoundaryToken: tok1 });
      assert.equal(res1.code, 'prepared');
      const res2 = h.run({ phase: 'prepare', receiptBoundaryToken: tok2 });
      assert.equal(res2.code, 'prepared');
      assert.equal(h.windowPagehideCount(), 1, 'window pagehide listener must be installed once');
      assert.equal(h.documentListeners.get('pagehide')?.size || 0, 0, 'must attach 0 pagehide listeners on document');

      const st1 = h.commitStates().get(tok1);
      assert.equal(st1.preparedEditor, h.editor);
      assert.equal(st1.preparedView, h.view);

      h.fireWindowPagehide();
      assert.equal(h.commitStates().size, 0, 'pagehide must clear commit states map');
      assert.equal(st1.preparedEditor, null, 'pagehide must null preparedEditor');
      assert.equal(st1.preparedComposer, null, 'pagehide must null preparedComposer');
      assert.equal(st1.preparedView, null, 'pagehide must null preparedView');
      assert.equal(st1.manualEditor, null, 'pagehide must null manualEditor');
      assert.equal(h.timers.size, 0, 'pagehide must clear pending TTL timers');
      assert.equal(h.documentListenerCount(), 0, '0 document listeners left after pagehide');
    }

    // 2. Release on bounded TTL expiry
    {
      const h = createEditorCommitHarness();
      const tokTtl = randomUUID();
      const res = h.run({ phase: 'prepare', receiptBoundaryToken: tokTtl, deadline: 1500 });
      assert.equal(res.code, 'prepared');
      assert.equal(h.timers.size, 1, 'expected single bounded TTL timer');
      const [tid, timer] = h.timers.entries().next().value;
      assert.equal(timer.delay, 1500, 'TTL delay should be deadline - now + 1000');

      const st = h.commitStates().get(tokTtl);
      assert.equal(st.preparedEditor, h.editor);
      h.setNow(2500);
      h.timers.delete(tid);
      timer.fn();

      assert.equal(st.preparedEditor, null, 'TTL expiry must release preparedEditor');
      assert.equal(st.preparedComposer, null, 'TTL expiry must release preparedComposer');
      assert.equal(st.preparedView, null, 'TTL expiry must release preparedView');
      assert.equal(st.manualEditor, null, 'TTL expiry must release manualEditor');
      assert.equal(h.commitStates().size, 0, 'TTL expiry must delete expired state entry');
      assert.equal(h.documentListenerCount(), 0, '0 document listeners left after TTL expiry');
    }
  });
});

// ============================================================================
// AC-7: No false diagnosticsHealth: degraded & hidden-tab phantom unknown-modal
// ============================================================================
describe('AC-7: Decoupled incidentLogs queue, coalesced logs writes, and hidden-tab dialog-classifier guard', () => {
  test('AC-7.1: Slow incidentLogs write (400ms) after fast logs write (50ms) across 3 back-to-back events does NOT degrade diagnosticsHealth', async () => {
    const h = await createBgHarness({
      beforeStorageGet: async (area, key) => {
        if (area === 'local' && key === 'deliveryDiagnostics') await delay(300); // within 1000ms timeout
      },
      beforeStorageSet: async (area, value) => {
        if (area !== 'local') return;
        if (Object.hasOwn(value, 'logs')) await delay(50);
        if (Object.hasOwn(value, 'incidentLogs') || Object.hasOwn(value, 'activityStats')) await delay(400);
      },
    });
    try {
      await h.start(); // event 1: started
      await h.message({ type: 'PAUSE' }); // event 2: paused
      await h.message({ type: 'RESUME' }); // event 3: resumed

      await until(() => (h.state.local.logs?.length || 0) >= 3, 'all 3 activity logs written');
      await until(() => (h.state.local.activityStats?.totalLogged || 0) >= 3, 'decoupled incidentLogs/activityStats persisted');

      const health = h.state.session.diagnosticsHealth;
      assert.ok(
        !health || (health.writeFailures === 0 && health.persistence !== 'degraded'),
        `slow incidentLogs must NOT trip diagnosticsHealth degraded, got ${JSON.stringify(health)}`,
      );
    } finally {
      await h.cleanup();
    }
  });

  test('AC-7.2: Burst of 10 queued events coalesces into <= 500 entries with fewer logs writes, and failing logs write counts per-entry writeFailures', async () => {
    const distinctActions = [
      'status', 'disconnect-and-pause', 'reconnect', 'repair-saved-connection', 'runtime-status',
      'official-tunnel-status', 'official-tunnel-doctor', 'official-runtime-adopt', 'official-runtime-repair', 'official-runtime-revoke',
    ];
    const makeBridgeEvent = action => ({
      type: 'ACTIVITY_DIAGNOSTIC',
      diagnostic: {
        code: 'native-bridge',
        action,
        host: 'device-control',
        outcome: 'observed',
        reason: 'observed',
        durationMs: 12,
      },
    });

    // Part A: Coalescing into <= 500 entries with fewer storage.local.set({ logs }) writes
    {
      const seededLogs = Array.from({ length: 496 }, (_, i) => ({
        at: 1000 + i,
        event: 'paused',
        message: `seed-${i}`,
      }));
      const firstWriteGate = deferred();
      let logSetCalls = 0;
      const h = await createBgHarness({
        local: { logs: seededLogs },
        beforeStorageSet: async (area, value) => {
          if (area === 'local' && Object.hasOwn(value, 'logs')) {
            logSetCalls++;
            if (logSetCalls === 1) await firstWriteGate.promise;
          }
        },
      });
      try {
        const startPromise = h.start(); // triggers write #1 (held at gate)
        await until(() => logSetCalls === 1, 'first logs write entered');

        // Queue 10 concurrent ACTIVITY_DIAGNOSTIC events into activityEvents while write #1 is held
        const queued = distinctActions.map(action => h.message(makeBridgeEvent(action)));
        await delay(15);
        firstWriteGate.resolve();
        await startPromise;
        const replies = await Promise.all(queued);
        assert.ok(replies.every(r => r.ok === true && !r.deduped), `all 10 events should be accepted: ${JSON.stringify(replies)}`);
        await until(() => h.state.local.logs?.length === 500 && logSetCalls >= 2, 'coalesced batch written');
        await delay(20);

        assert.equal(h.state.local.logs.length, 500, 'logs must remain bounded at <= 500 entries');
        assert.ok(logSetCalls <= 3, `expected coalesced writes (<= 3 for 1 + 10 events), got ${logSetCalls}`);
      } finally {
        firstWriteGate.resolve();
        await h.cleanup();
      }
    }

    // Part B: Failing batched logs write still counts per-entry writeFailures
    {
      const readGate = deferred();
      let logsGetAttempts = 0;
      const h = await createBgHarness();
      try {
        await h.start();
        await until(() => (h.state.local.logs?.length || 0) >= 1, 'start log settled');

        h.beforeStorageGet = async (area, key) => {
          if (area === 'local' && key === 'logs') {
            logsGetAttempts++;
            if (logsGetAttempts === 1) await readGate.promise;
            throw new Error('SYNTHETIC_BATCH_LOGS_FAILURE');
          }
        };

        // Fire 10 concurrent events; event #1 enters readGate while #2..#10 coalesce into the next batch, both failing
        const burst = distinctActions.map(action => h.message(makeBridgeEvent(action)));
        await until(() => logsGetAttempts === 1, 'gated logs read entered');
        await delay(15);
        readGate.resolve();
        await Promise.all(burst);

        await until(() => h.state.session.diagnosticsHealth?.writeFailures === 10, 'exact 10 per-entry writeFailures');
        assert.equal(h.state.session.diagnosticsHealth.writeFailures, 10);
        assert.equal(h.state.session.diagnosticsHealth.persistence, 'degraded');
        assert.ok(logsGetAttempts <= 3, `expected batched reads (<= 3), got ${logsGetAttempts}`);
      } finally {
        readGate.resolve();
        await h.cleanup();
      }
    }
  });

  test('AC-7.3: dialog-classifier.js filters hidden-tab explicitly hidden & empty dialogs while preserving <svg> and non-explicitly-hidden hidden-tab modals', () => {
    const h = createDialogClassifierHarness('hidden');

    // 1. Explicitly hidden inline style.width = '0px' -> safe: true, kind: 'none'
    h.reset();
    const w0Dlg = h.ageDialog(new h.FakeEl('div', { role: 'dialog', 'aria-modal': 'true' }, 'Hidden portal', { style: { width: '0px' } }));
    h.doc.body.appendChild(w0Dlg);
    assert.deepEqual({ safe: h.classify().safe, kind: h.classify().kind }, { safe: true, kind: 'none' });

    // 2. Explicitly offscreen fixed left: -9999px -> safe: true, kind: 'none'
    h.reset();
    const offDlg = h.ageDialog(new h.FakeEl('div', { role: 'dialog', 'aria-modal': 'true' }, 'Offscreen portal', {
      style: { position: 'fixed', left: '-9999px' },
    }));
    h.doc.body.appendChild(offDlg);
    assert.deepEqual({ safe: h.classify().safe, kind: h.classify().kind }, { safe: true, kind: 'none' });

    // 3. Explicitly clipped clip-path: inset(100%) -> safe: true, kind: 'none'
    h.reset();
    const clipDlg = h.ageDialog(new h.FakeEl('div', { role: 'dialog', 'aria-modal': 'true' }, 'Clipped portal', {
      computed: { clipPath: 'inset(100%)' },
    }));
    h.doc.body.appendChild(clipDlg);
    assert.deepEqual({ safe: h.classify().safe, kind: h.classify().kind }, { safe: true, kind: 'none' });

    // 4. Completely empty role="dialog" aria-modal="true" -> safe: true, kind: 'none'
    h.reset();
    const emptyDlg = h.ageDialog(new h.FakeEl('div', { role: 'dialog', 'aria-modal': 'true' }, '   '));
    h.doc.body.appendChild(emptyDlg);
    assert.deepEqual({ safe: h.classify().safe, kind: h.classify().kind }, { safe: true, kind: 'none' });

    // 5. <div role="dialog"><svg></svg></div> -> STILL classified as unknown-modal
    h.reset();
    const svgDlg = h.ageDialog(new h.FakeEl('div', { role: 'dialog', 'aria-modal': 'true' }, ''));
    svgDlg.appendChild(new h.FakeEl('svg'));
    h.doc.body.appendChild(svgDlg);
    const svgRes = h.classify();
    assert.equal(svgRes.safe, false);
    assert.equal(svgRes.kind, 'unknown-modal');

    // 6. Non-explicitly-hidden hidden-tab modal (even with collapsed computed width:0px / 0x0 rect) -> STILL classified
    h.reset();
    const realModal = h.ageDialog(new h.FakeEl(
      'div',
      { role: 'dialog', 'aria-modal': 'true' },
      'Unexpected modal notice requiring attention',
      { computed: { width: '0px', height: '0px' }, rect: { width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0 } },
    ));
    realModal.appendChild(new h.FakeEl('button', {}, 'Got it'));
    h.doc.body.appendChild(realModal);
    const modalRes = h.classify();
    assert.equal(modalRes.safe, false, 'non-explicitly-hidden hidden-tab modal must remain classified');
    assert.equal(modalRes.kind, 'unknown-modal');

    // 7. Non-explicitly-hidden hidden-tab OAuth modal (even with collapsed 0px computed/rect) -> STILL oauth-popup
    h.reset();
    const oauthModal = new h.FakeEl(
      'div',
      { role: 'dialog', 'aria-modal': 'true' },
      'Sign in with Google to connect your account',
      { computed: { width: '0px', height: '0px' }, rect: { width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0 } },
    );
    oauthModal.appendChild(new h.FakeEl('button', {}, 'Sign in with Google'));
    h.doc.body.appendChild(oauthModal);
    const oauthRes = h.classify();
    assert.equal(oauthRes.safe, false, 'hidden-tab OAuth modal must remain classified');
    assert.equal(oauthRes.kind, 'oauth-popup');
  });
});
