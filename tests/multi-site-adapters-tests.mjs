import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(process.env.EXTENSION_ROOT || path.dirname(here));
const { HOST_SUPPORT_MATRIX, getHostSupportScope, siteKindFromUrl, isSupportedSiteOrigin, validateTarget } = await import(pathToFileURL(path.join(root, 'config.js')).href);
const { buildActivityExport } = await import(pathToFileURL(path.join(root, 'activity-export.js')).href);
const { pageAction } = await import(pathToFileURL(path.join(root, 'adapter.js')).href);
const { editorCommit } = await import(pathToFileURL(path.join(root, 'editor-commit.js')).href);
const { setLanguage } = await import(pathToFileURL(path.join(root, 'i18n.js')).href);

const playwright = process.env.PLAYWRIGHT_MODULE_PATH
  ? await import(pathToFileURL(path.resolve(process.env.PLAYWRIGHT_MODULE_PATH)).href)
  : await import('playwright');

let importSeq = 0;
const copy = value => (value === undefined ? undefined : structuredClone(value));
function makeEvent() {
  const listeners = [];
  return {
    listeners,
    addListener(fn) { listeners.push(fn); },
    emit(...args) { for (const fn of listeners) fn(...args); },
  };
}

test('config.js siteKindFromUrl, isSupportedSiteOrigin, and validateTarget enforce strict multi-site matrix', () => {
  const validCases = [
    ['https://chatgpt.com/c/67e12345-abcd', 'chatgpt'],
    ['https://chatgpt.com/g/g-custom/c/conv_123', 'chatgpt'],
    ['https://chatgpt.com/dots/home', 'dot'],
    ['https://chatgpt.com/dots/acct1~room_2', 'dot'],
    ['https://gemini.google.com/app/7ea8e20710d2c0df', 'gemini'],
    ['https://gemini.google.com/u/1/app/7ea8e20710d2c0df/', 'gemini'],
    ['https://claude.ai/chat/12345678-abcd-ef01', 'claude'],
  ];
  for (const [url, kind] of validCases) {
    assert.equal(siteKindFromUrl(url), kind, `expected ${kind} for ${url}`);
    assert.equal(validateTarget(url), true, `expected validateTarget true for ${url}`);
    assert.equal(isSupportedSiteOrigin(url), true, `expected origin supported for ${url}`);
  }

  const invalidTargets = [
    'https://gemini.google.com/app',
    'https://gemini.google.com/u/1/app',
    'https://gemini.google.com/customize/connectors',
    'https://gemini.google.com/gems/helper',
    'https://gemini.google.com/dots/home',
    'https://claude.ai/new',
    'https://claude.ai/settings/connectors',
    'https://claude.ai/dots/home',
    'http://gemini.google.com/app/7ea8e20710d2c0df',
    'https://gemini.google.com:8443/app/7ea8e20710d2c0df',
    'https://chatgpt.com/share/abc123',
    'https://chatgpt.com/',
    'https://example.com/app/123',
  ];
  for (const url of invalidTargets) {
    assert.equal(siteKindFromUrl(url), null, `expected null kind for ${url}`);
    assert.equal(validateTarget(url), false, `expected validateTarget false for ${url}`);
  }
});

test('activity-export.js preserves dot/chatgpt/gemini/claude targetKind and strips unknown kinds', () => {
  const exported = buildActivityExport({
    logs: [
      { at: 1000, event: 'sent', message: 'ok', diagnostic: { code: 'adapter-result', targetKind: 'gemini' } },
      { at: 2000, event: 'sent', message: 'ok', diagnostic: { code: 'adapter-result', targetKind: 'claude' } },
      { at: 3000, event: 'sent', message: 'ok', diagnostic: { code: 'adapter-result', targetKind: 'evil-site' } },
    ],
  });
  assert.equal(exported.logs[0].diagnostic.targetKind, 'gemini');
  assert.equal(exported.logs[1].diagnostic.targetKind, 'claude');
  assert.equal(exported.logs[2].diagnostic.targetKind, undefined);
});

async function createBackgroundHarness(initialGranted = {}, extraTabs = []) {
  const granted = { gemini: Boolean(initialGranted.gemini), claude: Boolean(initialGranted.claude) };
  const tabsList = [
    { id: 10, url: 'https://chatgpt.com/c/main-chat', title: 'ChatGPT Main', status: 'complete', active: true },
    { id: 20, url: 'https://gemini.google.com/u/1/app/7ea8e20710d2c0df', title: 'Gemini Ultra', status: 'complete', active: false },
    { id: 30, url: 'https://claude.ai/chat/claude-conv-1', title: 'Claude Session', status: 'complete', active: false },
    ...extraTabs.map(t => copy(t)),
  ];
  const state = {
    session: {},
    local: {},
    alarms: new Map(),
    registeredScripts: [],
    executeCalls: [],
    tabUpdates: [],
  };
  const area = name => ({
    async get(key) {
      return Object.fromEntries((Array.isArray(key) ? key : [key]).map(k => [k, copy(state[name][k])]));
    },
    async set(val) { Object.assign(state[name], copy(val)); },
    async remove(key) { for (const k of Array.isArray(key) ? key : [key]) delete state[name][k]; },
  });
  const permissionsOnAdded = makeEvent();
  const permissionsOnRemoved = makeEvent();
  const tabsOnUpdated = makeEvent();
  const runtimeOnInstalled = makeEvent();
  const runtimeOnStartup = makeEvent();
  const runtimeOnMessage = makeEvent();
  const alarmsOnAlarm = makeEvent();

  const matchesUrlPattern = (url, patterns) => {
    const arr = Array.isArray(patterns) ? patterns : [patterns];
    return arr.some(pat => {
      if (pat === 'https://chatgpt.com/*') return String(url).startsWith('https://chatgpt.com/');
      if (pat === 'https://gemini.google.com/*') return String(url).startsWith('https://gemini.google.com/');
      if (pat === 'https://claude.ai/*') return String(url).startsWith('https://claude.ai/');
      return false;
    });
  };

  let pageHandler = async args => ({ status: args.mode === 'check' ? 'ready' : 'sent', message: 'ok' });

  const chrome = {
    storage: { session: area('session'), local: area('local') },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {}, async setTitle() {} },
    alarms: {
      async get(name) { return state.alarms.get(name); },
      async clear(name) { return state.alarms.delete(name); },
      async create(name, value) { state.alarms.set(name, { name, ...value }); },
      onAlarm: alarmsOnAlarm,
    },
    permissions: {
      async contains(query) {
        for (const origin of query?.origins || []) {
          if (origin === 'https://gemini.google.com/*' && !granted.gemini) return false;
          if (origin === 'https://claude.ai/*' && !granted.claude) return false;
        }
        return (query?.origins || []).length > 0;
      },
      onAdded: permissionsOnAdded,
      onRemoved: permissionsOnRemoved,
    },
    tabs: {
      async query(query) {
        if (query?.active && query?.currentWindow) return [copy(tabsList.find(t => t.active) || tabsList[0])];
        if (!query?.url) return copy(tabsList);
        return copy(tabsList.filter(t => matchesUrlPattern(t.url, query.url)));
      },
      async get(id) {
        const found = tabsList.find(t => t.id === id);
        if (!found) throw new Error('Tab missing');
        return copy(found);
      },
      async sendMessage() { return {}; },
      async update(id, upd) {
        const found = tabsList.find(t => t.id === id);
        if (found) Object.assign(found, upd);
        state.tabUpdates.push({ id, ...upd });
        return copy(found);
      },
      onRemoved: makeEvent(),
      onUpdated: tabsOnUpdated,
    },
    scripting: {
      async getRegisteredContentScripts() { return copy(state.registeredScripts); },
      async registerContentScripts(list) { state.registeredScripts = copy(list); },
      async unregisterContentScripts({ ids } = {}) {
        state.registeredScripts = state.registeredScripts.filter(s => !(ids || []).includes(s.id));
      },
      async executeScript(req) {
        state.executeCalls.push({
          target: copy(req.target),
          files: copy(req.files),
          funcName: req.func?.name || null,
          args: copy(req.args),
        });
        if (req.files) return [{ frameId: 0, documentId: `doc-${req.target.tabId}`, result: true }];
        if (req.func?.name === 'editorCommit') return [{ frameId: 0, documentId: `doc-${req.target.tabId}`, result: { supported: false, dispatched: false, code: 'unsupported-view' } }];
        if (req.func?.name === 'pageInvocationState') return [{ frameId: 0, documentId: `doc-${req.target.tabId}`, result: {} }];
        const res = await pageHandler(req.args?.[0] || {});
        return [{ frameId: 0, documentId: `doc-${req.target.tabId}`, result: res }];
      },
    },
    runtime: {
      id: 'ext-multi-site',
      getURL: r => `chrome-extension://ext-multi-site/${r}`,
      onMessage: runtimeOnMessage,
      onInstalled: runtimeOnInstalled,
      onStartup: runtimeOnStartup,
    },
    commands: { onCommand: makeEvent() },
  };

  globalThis.chrome = chrome;
  await setLanguage('en');
  await import(pathToFileURL(path.join(root, 'background.js')).href + `?ms=${++importSeq}`);

  const send = (msg, sender = { id: 'ext-multi-site', url: 'chrome-extension://ext-multi-site/popup.html' }) =>
    new Promise(resolve => runtimeOnMessage.listeners[0](msg, sender, resolve));

  return {
    granted,
    tabsList,
    state,
    send,
    setPageHandler(fn) { pageHandler = fn; },
    emitAdded() { permissionsOnAdded.emit({ origins: [] }); },
    emitRemoved() { permissionsOnRemoved.emit({ origins: [] }); },
    emitTabUpdated(tabId, changeInfo, tab) { tabsOnUpdated.emit(tabId, changeInfo, tab); },
    emitAlarm(name = 'agent-continue-heartbeat') { alarmsOnAlarm.emit({ name }); },
  };
}

test('background.js gates optional sites, serializes script sync, fails closed on revocation, isolates Dot takeover, and tracks off-origin redirects', async () => {
  const h = await createBackgroundHarness({ gemini: false, claude: false });

  // 1. Ungranted: Gemini/Claude hidden in availableTargets, START fails closed, content-tab SYNC rejected
  let gs = await h.send({ type: 'GET_STATE' });
  assert.deepEqual(gs.optionalSites, { gemini: false, claude: false });
  assert.deepEqual(gs.availableTargets.map(t => t.id), [10]);
  const ungrantedStart = await h.send({
    type: 'START',
    tabId: 20,
    targetUrl: h.tabsList[1].url,
    config: { intervalMinutes: 20, prompt: 'SYNTHETIC GEMINI PROMPT' },
  });
  assert.equal(ungrantedStart.ok, false);

  const nonExtSync = await h.send(
    { type: 'SYNC_OPTIONAL_SITE_SCRIPTS' },
    { id: 'ext-multi-site', url: h.tabsList[0].url, tab: { id: 10, url: h.tabsList[0].url }, frameId: 0 }
  );
  assert.equal(nonExtSync.ok, false);

  // 2. Grant Gemini -> SYNC_OPTIONAL_SITE_SCRIPTS registers ac-optional-sites, injects Gemini only (not ChatGPT!)
  h.granted.gemini = true;
  const beforeInjections = h.state.executeCalls.filter(c => c.files).length;
  const synced = await h.send({ type: 'SYNC_OPTIONAL_SITE_SCRIPTS' });
  assert.equal(synced.ok, true);
  assert.deepEqual(synced.optionalSites, { gemini: true, claude: false });
  await new Promise(r => setTimeout(r, 30));
  const registered = h.state.registeredScripts.find(s => s.id === 'ac-optional-sites');
  assert.ok(registered);
  assert.deepEqual(registered.matches, ['https://gemini.google.com/*']);
  const newFileInjections = h.state.executeCalls.filter(c => c.files).slice(beforeInjections);
  assert.equal(newFileInjections.some(c => c.target.tabId === 20), true);
  assert.equal(newFileInjections.some(c => c.target.tabId === 10), false);

  gs = await h.send({ type: 'GET_STATE' });
  assert.deepEqual(gs.availableTargets.map(t => t.id), [10, 20]);

  // 3. Start task on Gemini with autoAuthorizeTakeover: true, oauth-popup STILL pauses (Dot-only takeover isolation!)
  const startGemini = await h.send({
    type: 'START',
    tabId: 20,
    targetUrl: h.tabsList[1].url,
    config: { intervalMinutes: 20, prompt: 'SYNTHETIC GEMINI PROMPT', autoAuthorizeTakeover: true, autoAllow: true },
  });
  assert.equal(startGemini.ok, true, JSON.stringify(startGemini));
  const oauthOutcome = await h.send(
    { type: 'DIALOG_EXCEPTION', kind: 'oauth-popup' },
    { id: 'ext-multi-site', tab: copy(h.tabsList[1]), frameId: 0, documentId: 'doc-20', url: h.tabsList[1].url }
  );
  assert.equal(oauthOutcome.ok, true);
  assert.equal((await h.send({ type: 'GET_STATE' })).job.enabled, false, 'non-Dot oauth-popup must pause even when autoAuthorizeTakeover is true');

  // 4. Revocation fail-closed across permissions.onRemoved (idle job), CHECK_RUN (mid-send), resume(), resolveTarget (SEND_NOW), checkReplyTurn (alarm), and handlePagePromptObserved
  h.granted.gemini = false;
  h.emitRemoved();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(h.state.registeredScripts.length, 0, 'unregisters optional scripts on permission removal');
  const blockedResume = await h.send({ type: 'RESUME' });
  assert.equal(blockedResume.ok, false);

  // Case 4-pre: Enabled idle Gemini job pauses immediately on permissions.onRemoved
  h.granted.gemini = true;
  await h.send({ type: 'SYNC_OPTIONAL_SITE_SCRIPTS' });
  await h.send({
    type: 'START',
    tabId: 20,
    targetUrl: h.tabsList[1].url,
    config: { intervalMinutes: 20, prompt: 'SYNTHETIC GEMINI PROMPT', autoAllow: true },
  });
  h.granted.gemini = false;
  h.emitRemoved();
  await new Promise(r => setTimeout(r, 30));
  assert.equal((await h.send({ type: 'GET_STATE' })).job.enabled, false, 'permissions.onRemoved must immediately pause enabled idle optional-site job');

  // Case 4-mid: CHECK_RUN fails closed during an in-flight sending round when permission is revoked mid-round
  h.granted.gemini = true;
  await h.send({ type: 'SYNC_OPTIONAL_SITE_SCRIPTS' });
  let releaseMidSend;
  h.setPageHandler(args => new Promise(resolve => {
    if (args.mode === 'check') return resolve({ status: 'ready', assistantToken: 'a0', assistantCount: 0 });
    releaseMidSend = () => resolve({ status: 'blocked', diagnosticCode: 'composer-unavailable' });
  }));
  await h.send({
    type: 'START',
    tabId: 20,
    targetUrl: h.tabsList[1].url,
    config: { intervalMinutes: 20, prompt: 'SYNTHETIC GEMINI PROMPT' },
  });
  const sendNowPromise = h.send({ type: 'SEND_NOW' });
  for (let i = 0; i < 20 && !releaseMidSend; i++) await new Promise(r => setTimeout(r, 10));
  assert.ok(releaseMidSend, 'expected in-flight page handler during SEND_NOW');
  const sendingState = await h.send({ type: 'GET_STATE' });
  h.granted.gemini = false;
  const checkAfterRevoke = await h.send(
    { type: 'CHECK_RUN', runId: sendingState.job.runId },
    { id: 'ext-multi-site', tab: copy(h.tabsList[1]), frameId: 0, documentId: 'doc-20', url: h.tabsList[1].url }
  );
  assert.equal(checkAfterRevoke.allowed, false, 'CHECK_RUN must deny renewal once optional permission is revoked mid-round');
  releaseMidSend();
  await sendNowPromise;
  h.setPageHandler(async args => ({ status: args.mode === 'check' ? 'ready' : 'sent' }));

  // Case 4a: Re-grant, start task, then revoke and call SEND_NOW -> pauses immediately (resolveTarget + finishRoundLocked)
  h.granted.gemini = true;
  await h.send({ type: 'SYNC_OPTIONAL_SITE_SCRIPTS' });
  await h.send({
    type: 'START',
    tabId: 20,
    targetUrl: h.tabsList[1].url,
    config: { intervalMinutes: 20, prompt: 'SYNTHETIC GEMINI PROMPT', autoAllow: true },
  });
  h.granted.gemini = false;
  await h.send({ type: 'SEND_NOW' });
  assert.equal((await h.send({ type: 'GET_STATE' })).job.enabled, false, 'resolveTarget revocation must pause immediately');

  // Case 4b: Revoke before handlePagePromptObserved
  h.granted.gemini = true;
  await h.send({
    type: 'START',
    tabId: 20,
    targetUrl: h.tabsList[1].url,
    config: { intervalMinutes: 20, prompt: 'SYNTHETIC GEMINI PROMPT', autoAllow: true },
  });
  h.granted.gemini = false;
  await h.send(
    { type: 'ROUTINE_APPROVAL_OBSERVED' },
    { id: 'ext-multi-site', tab: copy(h.tabsList[1]), frameId: 0, documentId: 'doc-20', url: h.tabsList[1].url }
  );
  assert.equal((await h.send({ type: 'GET_STATE' })).job.enabled, false, 'handlePagePromptObserved revocation must pause immediately');

  // Case 4c: Revoke during awaitingReply === true (checkReplyTurn path) -> simulate after-reply send then revoke & trigger alarm
  h.granted.gemini = true;
  h.setPageHandler(async args => (args.mode === 'check'
    ? { status: 'ready', assistantToken: 'a0', assistantCount: 0 }
    : { status: 'sent', message: 'sent', assistantToken: 'a0', assistantCount: 0 }));
  await h.send({
    type: 'START',
    tabId: 20,
    targetUrl: h.tabsList[1].url,
    config: { intervalMinutes: 20, prompt: 'SYNTHETIC GEMINI PROMPT', scheduleMode: 'after-reply', startImmediately: true },
  });
  let midState = await h.send({ type: 'GET_STATE' });
  assert.equal(midState.job.awaitingReply, true);
  // Case 4c: Revoke right after resolveTarget enters checkReplyTurn (awaitingReply === true)
  let containsCalls = 0;
  const origContains = h.state;
  const revokeOnSecondContains = async () => {
    containsCalls++;
    return containsCalls <= 1;
  };
  const savedContains = globalThis.chrome.permissions.contains;
  globalThis.chrome.permissions.contains = async query => {
    if (query?.origins?.includes('https://gemini.google.com/*')) {
      return revokeOnSecondContains();
    }
    return savedContains(query);
  };
  h.state.session.job.nextAt = Date.now() - 1000;
  if (h.state.local.resumeJob) h.state.local.resumeJob.nextAt = h.state.session.job.nextAt;
  h.emitAlarm();
  await new Promise(r => setTimeout(r, 40));
  globalThis.chrome.permissions.contains = savedContains;
  h.granted.gemini = false;
  assert.equal((await h.send({ type: 'GET_STATE' })).job.enabled, false, 'checkReplyTurn revocation during awaitingReply must pause immediately');

  // 5. Off-origin SSO navigation on bound Gemini tab must trigger target-changed protection (tabs.onUpdated)
  h.granted.gemini = true;
  h.setPageHandler(async args => ({ status: args.mode === 'check' ? 'ready' : 'sent' }));
  await h.send({
    type: 'START',
    tabId: 20,
    targetUrl: h.tabsList[1].url,
    config: { intervalMinutes: 20, prompt: 'SYNTHETIC GEMINI PROMPT' },
  });
  h.tabsList[1].url = 'https://accounts.google.com/ServiceLogin';
  h.emitTabUpdated(20, { url: 'https://accounts.google.com/ServiceLogin' }, copy(h.tabsList[1]));
  await new Promise(r => setTimeout(r, 40));
  const afterNav = await h.send({ type: 'GET_STATE' });
  assert.equal(afterNav.job.tabId, null, 'off-origin redirect on bound Gemini tab must clear tabId and pin original URL');
});

test('Playwright Google Gemini fixture: Quill async Send, receipts, MDC confirmations/Retry, non-tool action-card & Account Linking isolation', async () => {
  const browser = await playwright.chromium.launch({ headless: true, executablePath: process.env.TEST_CHROMIUM_PATH || undefined });
  const geminiUrl = 'https://gemini.google.com/u/1/app/7ea8e20710d2c0df';
  const baseHtml = `<!doctype html><html><head><meta charset="utf-8"><style>
    body { font: 15px sans-serif; padding: 16px; }
    .ql-editor { min-height: 44px; border: 1px solid #555; padding: 6px; }
    .mat-mdc-button-disabled, .gem-button-disabled { opacity: 0.4; pointer-events: none; }
  </style></head><body>
    <main id="chat-main"></main>
    <input-area-v2 class="input-area">
      <rich-textarea><div class="ql-editor ql-blank" contenteditable="true" role="textbox" aria-label="Enter a prompt for Gemini"></div></rich-textarea>
      <div id="composer-actions">
        <button type="button" aria-label="Dictate" id="mic-btn">Mic</button>
      </div>
    </input-area-v2>
    <script>
      window.__sends = [];
      window.__allowClicks = 0;
      window.__denyClicks = 0;
      window.__retryClicks = 0;
      window.__workspaceClicks = 0;
      window.__linkClicks = 0;
      const editor = document.querySelector('.ql-editor');
      const actions = document.getElementById('composer-actions');
      editor.addEventListener('input', () => {
        const text = (editor.innerText || '').trim();
        if (text) editor.classList.remove('ql-blank');
        else editor.classList.add('ql-blank');
        if (text && !document.querySelector('button.send-button')) {
          setTimeout(() => {
            if (!(editor.innerText || '').trim() || document.querySelector('button.send-button')) return;
            const send = document.createElement('button');
            send.type = 'button';
            send.className = 'send-button';
            send.setAttribute('aria-label', 'Send message');
            send.textContent = 'Send';
            send.addEventListener('click', () => {
              const payload = (editor.innerText || '').trim();
              if (!payload) return;
              window.__sends.push(payload);
              editor.textContent = '';
              editor.classList.add('ql-blank');
              send.remove();
              const main = document.getElementById('chat-main');
              const uq = document.createElement('user-query');
              uq.innerHTML = '<user-query-content><div class="query-text"></div></user-query-content>';
              uq.querySelector('.query-text').textContent = payload;
              main.appendChild(uq);
              const mr = document.createElement('model-response');
              mr.innerHTML = '<model-response-content><div class="markdown markdown-main-panel">Reply #' + window.__sends.length + '</div></model-response-content>';
              main.appendChild(mr);
            });
            actions.appendChild(send);
          }, 220);
        }
      });
      window.chrome = { runtime: { sendMessage: async msg => msg.type === 'CHECK_RUN' ? { ok: true, allowed: true, runDeadline: Date.now() + 20000 } : { ok: true } } };
    </script>
  </body></html>`;

  try {
    const ctx = await browser.newContext();
    await ctx.route('**/*', route => route.fulfill({ status: 200, contentType: 'text/html', body: baseHtml }));
    const page = await ctx.newPage();
    await page.goto(geminiUrl);

    const commonArgs = {
      expectedUrl: geminiUrl,
      runId: 'gem-run-1',
      runDeadline: Date.now() + 25000,
      sendMethod: 'auto',
      persistentDelivery: true,
      unlimitedReadiness: true,
    };

    // 1. editorCommit cleanly returns unsupported-view so background falls through to pageAction
    const ec = await page.evaluate(editorCommit, { ...commonArgs, phase: 'prepare', prompt: 'SYNTHETIC GEMINI PROMPT', deadline: Date.now() + 10000 });
    assert.equal(ec.supported, false);
    assert.equal(ec.code, 'unsupported-view');

    // 2. Async send button + repeated prompt Turn 1 & Turn 2 receipt verification
    const t1 = await page.evaluate(pageAction, { ...commonArgs, mode: 'send', prompt: 'REPEATED PROMPT' });
    assert.equal(t1.status, 'sent', JSON.stringify(t1));
    const t2 = await page.evaluate(pageAction, { ...commonArgs, mode: 'send', prompt: 'REPEATED PROMPT' });
    assert.equal(t2.status, 'sent', JSON.stringify(t2));
    assert.equal((await page.evaluate(() => window.__sends)).length, 2);

    // 3. Long > 1000-char chunked insertion
    const longPrompt = 'Gemini chunk paragraph. '.repeat(55).trim();
    assert.ok(longPrompt.length > 1000);
    const t3 = await page.evaluate(pageAction, { ...commonArgs, mode: 'send', prompt: longPrompt });
    assert.equal(t3.status, 'sent', JSON.stringify(t3));

    // 4. Turn structure drift observation when <main> has prose > 200 without user-query/model-response
    const driftCtx = await browser.newContext();
    await driftCtx.route('**/*', route => route.fulfill({ status: 200, contentType: 'text/html', body: baseHtml }));
    const driftPage = await driftCtx.newPage();
    await driftPage.goto(geminiUrl);
    await driftPage.evaluate(() => {
      document.getElementById('chat-main').innerHTML = '<div>' + 'Unexpected unrecognized markup '.repeat(12) + '</div>';
    });
    const driftCheck = await driftPage.evaluate(pageAction, { ...commonArgs, mode: 'check', prompt: '' });
    assert.equal(driftCheck.status, 'ready');
    assert.equal(driftCheck.diagnosticProgress.observations.turnStructureMissing, true);
    await driftCtx.close();

    // 5. <remy-confirmation-card-v2> with 5+ MDC child spans & empty <svg></svg>, without "Always allow" text ("Let Gemini use ...")
    await page.evaluate(() => {
      const lastTurn = document.querySelectorAll('model-response')[2];
      const card = document.createElement('remy-confirmation-card-v2');
      card.innerHTML = '<gem-banner><p>Let Gemini use Google Workspace?</p>'
        + '<button id="mdc-deny" class="mdc-button"><span><span><span><span><span><span>Don\'t allow</span></span></span></span></span></span></button>'
        + '<button id="mdc-allow" class="mdc-button"><span class="mdc-ripple"></span><span class="focus"></span><span class="touch"></span><span class="icon"><svg width="14" height="14"></svg></span><span><span>Allow once</span></span></button>'
        + '</gem-banner>';
      lastTurn.appendChild(card);
      document.getElementById('mdc-deny').addEventListener('click', () => window.__denyClicks++);
      document.getElementById('mdc-allow').addEventListener('click', () => {
        window.__allowClicks++;
        document.getElementById('mdc-allow').classList.add('mat-mdc-button-disabled');
        document.getElementById('mdc-deny').classList.add('mat-mdc-button-disabled');
      });
    });

    const optOut = await page.evaluate(pageAction, { ...commonArgs, mode: 'check', prompt: '', autoAllow: false });
    assert.equal(optOut.diagnosticCode, 'approval-required');
    assert.equal(await page.evaluate(() => window.__allowClicks), 0);

    const optIn = await page.evaluate(pageAction, { ...commonArgs, mode: 'check', prompt: '', autoAllow: true });
    assert.equal(optIn.diagnosticCode, 'auto-allowed-prompt', JSON.stringify(optIn));
    assert.equal(await page.evaluate(() => window.__allowClicks), 1);

    // Once disabled via .mat-mdc-button-disabled, must NOT click again and must return ready
    const afterDisabled = await page.evaluate(pageAction, { ...commonArgs, mode: 'check', prompt: '', autoAllow: true });
    assert.equal(afterDisabled.status, 'ready', JSON.stringify(afterDisabled));
    assert.equal(await page.evaluate(() => window.__allowClicks), 1);

    // 6. MDC Retry button with 5+ spans + transient error prose recovers cleanly
    await page.evaluate(() => {
      const lastTurn = document.querySelectorAll('model-response')[2];
      const errBox = document.createElement('div');
      errBox.innerHTML = '<p>Something went wrong. Please try again later.</p>'
        + '<button id="mdc-retry" class="mdc-button"><span><span><span><span><span><span>Retry</span></span></span></span></span></span></button>';
      lastTurn.appendChild(errBox);
      document.getElementById('mdc-retry').addEventListener('click', () => window.__retryClicks++);
    });
    const retryRes = await page.evaluate(pageAction, { ...commonArgs, mode: 'check', prompt: '', autoContinueGeneration: true });
    assert.equal(retryRes.diagnosticCode, 'auto-retried-error', JSON.stringify(retryRes));
    assert.equal(await page.evaluate(() => window.__retryClicks), 1);

    // 7. Non-tool Workspace <action-card> ("Confirm" / "Cancel") & Takeover handback NEVER click on Gemini
    await page.evaluate(() => {
      const lastTurn = document.querySelectorAll('model-response')[2];
      lastTurn.innerHTML = '<div class="markdown markdown-main-panel">Reply finished</div>'
        + '<action-card><p>Save draft to Calendar?</p><button id="ws-confirm">Confirm</button><button id="ws-cancel">Cancel</button></action-card>'
        + '<button id="fake-handback">Give control back</button>';
      document.getElementById('ws-confirm').addEventListener('click', () => window.__workspaceClicks++);
      document.getElementById('fake-handback').addEventListener('click', () => window.__workspaceClicks++);
    });
    const wsCheck = await page.evaluate(pageAction, { ...commonArgs, mode: 'send', prompt: 'AFTER WORKSPACE CARD', autoAllow: true, autoAuthorizeTakeover: true });
    assert.equal(wsCheck.status, 'sent', JSON.stringify(wsCheck));
    assert.equal(await page.evaluate(() => window.__workspaceClicks), 0);

    // 8. Inline <action-card> Account Linking pauses with 'oauth-required' under BOTH autoAllow: false and autoAllow: true
    await page.evaluate(() => {
      const card = document.createElement('action-card');
      card.innerHTML = '<p>Requires account linking to connect Google Drive.</p><button id="link-btn">Link account</button><button>Cancel</button>';
      document.getElementById('chat-main').appendChild(card);
      document.getElementById('link-btn').addEventListener('click', () => window.__linkClicks++);
    });
    const linkOff = await page.evaluate(pageAction, { ...commonArgs, mode: 'check', prompt: '', autoAllow: false });
    assert.equal(linkOff.status, 'blocked');
    assert.equal(linkOff.diagnosticCode, 'oauth-required');
    const linkOn = await page.evaluate(pageAction, { ...commonArgs, mode: 'check', prompt: '', autoAllow: true });
    assert.equal(linkOn.status, 'blocked');
    assert.equal(linkOn.diagnosticCode, 'oauth-required');
    assert.equal(await page.evaluate(() => window.__linkClicks), 0);

    // 8b. Combined tool + Account Linking card fails closed under BOTH autoAllow: false and true
    await page.evaluate(() => {
      document.querySelectorAll('#chat-main action-card').forEach(el => el.remove());
      const combo = document.createElement('remy-confirmation-card-v2');
      combo.innerHTML = '<p>Let Gemini use Drive — Requires account linking to continue.</p><button id="combo-allow">Allow once</button><button>Link account</button>';
      document.getElementById('chat-main').appendChild(combo);
      document.getElementById('combo-allow').addEventListener('click', () => window.__linkClicks++);
    });
    const comboOff = await page.evaluate(pageAction, { ...commonArgs, mode: 'check', prompt: '', autoAllow: false });
    assert.equal(comboOff.status, 'blocked');
    assert.equal(comboOff.diagnosticCode, 'oauth-required');
    const comboOn = await page.evaluate(pageAction, { ...commonArgs, mode: 'check', prompt: '', autoAllow: true });
    assert.equal(comboOn.status, 'blocked');
    assert.equal(comboOn.diagnosticCode, 'oauth-required');
    assert.equal(await page.evaluate(() => window.__linkClicks), 0);

    // 8c. Buttonless <action-card> and historical <action-card> before latest <user-query> do NOT permanently block
    await page.evaluate(() => {
      document.querySelectorAll('#chat-main remy-confirmation-card-v2, #chat-main action-card').forEach(el => el.remove());
      const buttonless = document.createElement('action-card');
      buttonless.innerHTML = '<p>Requires account linking information note</p>';
      document.getElementById('chat-main').appendChild(buttonless);
    });
    const buttonlessRes = await page.evaluate(pageAction, { ...commonArgs, mode: 'check', prompt: '', autoAllow: false });
    assert.equal(buttonlessRes.status, 'ready', 'buttonless action-card must not permanently wedge in oauth-required');

    await page.evaluate(() => {
      document.querySelectorAll('#chat-main action-card').forEach(el => el.remove());
      const main = document.getElementById('chat-main');
      const oldCard = document.createElement('action-card');
      oldCard.innerHTML = '<p>Requires account linking to connect Calendar.</p><button>Link account</button>';
      main.appendChild(oldCard);
      const newerUser = document.createElement('user-query');
      newerUser.innerHTML = '<user-query-content><div class="query-text">Move on</div></user-query-content>';
      main.appendChild(newerUser);
    });
    const historicalRes = await page.evaluate(pageAction, { ...commonArgs, mode: 'check', prompt: '', autoAllow: false });
    assert.equal(historicalRes.status, 'ready', 'historical action-card before latest user-query must not block');

    await ctx.close();
  } finally {
    await browser.close();
  }
});

test('Playwright Anthropic Claude fixture: ProseMirror fieldset, ordinal turn keys, nested streaming dedup, Allow for this chat & OAuth fail-closed', async () => {
  const browser = await playwright.chromium.launch({ headless: true, executablePath: process.env.TEST_CHROMIUM_PATH || undefined });
  const claudeUrl = 'https://claude.ai/chat/11112222-3333-4444';
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    body { font: 15px sans-serif; padding: 16px; }
    .ProseMirror { min-height: 44px; border: 1px solid #555; padding: 6px; }
  </style></head><body>
    <main id="claude-main"></main>
    <fieldset>
      <div class="ProseMirror" contenteditable="true" data-testid="chat-input" role="textbox"></div>
      <button type="button" aria-label="Send message">Send</button>
    </fieldset>
    <script>
      window.__sends = [];
      window.__chatAllowClicks = 0;
      const ed = document.querySelector('.ProseMirror');
      document.querySelector('button[aria-label="Send message"]').addEventListener('click', () => {
        const text = (ed.innerText || '').trim();
        if (!text) return;
        window.__sends.push(text);
        ed.textContent = '';
        const main = document.getElementById('claude-main');
        const um = document.createElement('div');
        um.setAttribute('data-testid', 'user-message');
        um.textContent = text;
        main.appendChild(um);
        const outer = document.createElement('div');
        outer.setAttribute('data-is-streaming', 'false');
        outer.innerHTML = '<div class="font-claude-response"><div class="font-claude-message">Claude reply #' + window.__sends.length + '</div></div>';
        main.appendChild(outer);
      });
      window.chrome = { runtime: { sendMessage: async msg => msg.type === 'CHECK_RUN' ? { ok: true, allowed: true, runDeadline: Date.now() + 20000 } : { ok: true } } };
    </script>
  </body></html>`;

  try {
    const ctx = await browser.newContext();
    await ctx.route('**/*', route => route.fulfill({ status: 200, contentType: 'text/html', body: html }));
    const page = await ctx.newPage();
    await page.goto(claudeUrl);
    const args = { expectedUrl: claudeUrl, runId: 'claude-run-1', runDeadline: Date.now() + 20000, sendMethod: 'auto' };

    const s1 = await page.evaluate(pageAction, { ...args, mode: 'send', prompt: 'SAME CLAUDE PROMPT' });
    assert.equal(s1.status, 'sent', JSON.stringify(s1));
    assert.equal(s1.assistantCount, 0, 'sent result preserves pre-send assistant count');
    const c1 = await page.evaluate(pageAction, { ...args, mode: 'check', prompt: '' });
    assert.equal(c1.assistantCount, 1, 'nested [data-is-streaming] + .font-claude-response must count as 1 assistant turn');
    const s2 = await page.evaluate(pageAction, { ...args, mode: 'send', prompt: 'SAME CLAUDE PROMPT' });
    assert.equal(s2.status, 'sent', 'identical Turn 2 prompt with shared data-testid="user-message" must confirm via ordinal turn key');
    const c2 = await page.evaluate(pageAction, { ...args, mode: 'check', prompt: '' });
    assert.equal(c2.assistantCount, 2);

    // Mid-stream [data-is-streaming="true"] blocks sending when mode=check&waitForIdle=true
    await page.evaluate(() => {
      document.querySelector('[data-is-streaming]').setAttribute('data-is-streaming', 'true');
    });
    const streamingBusy = await page.evaluate(pageAction, { ...args, mode: 'check', prompt: '', waitForIdle: true });
    assert.equal(streamingBusy.status, 'busy');
    await page.evaluate(() => {
      document.querySelector('[data-is-streaming]').setAttribute('data-is-streaming', 'false');
    });

    // Tool approval priority: "Allow for this chat" beats "Allow once"
    await page.evaluate(() => {
      const card = document.createElement('div');
      card.setAttribute('data-testid', 'tool-use-approval');
      card.innerHTML = '<p>Claude wants to use bash tool</p><button>Deny</button><button>Allow once</button><button id="chat-allow">Allow for this chat</button>';
      document.getElementById('claude-main').appendChild(card);
      document.getElementById('chat-allow').addEventListener('click', () => {
        window.__chatAllowClicks++;
        card.remove();
      });
    });
    const claudeAuto = await page.evaluate(pageAction, { ...args, mode: 'check', prompt: '', autoAllow: true });
    assert.equal(claudeAuto.diagnosticCode, 'auto-allowed-prompt');
    assert.equal(claudeAuto.optionKind, 'allow-conversation');
    assert.equal(await page.evaluate(() => window.__chatAllowClicks), 1);

    // OAuth modal ("Sign in with Anthropic") blocks with oauth-required even with autoAllow: true
    await page.evaluate(() => {
      const dlg = document.createElement('div');
      dlg.setAttribute('role', 'dialog');
      dlg.innerHTML = '<p>Sign in with Anthropic to connect integration</p><button>Continue</button>';
      document.body.appendChild(dlg);
    });
    const oauthPause = await page.evaluate(pageAction, { ...args, mode: 'check', prompt: '', autoAllow: true, autoAuthorizeTakeover: true });
    assert.equal(oauthPause.status, 'blocked');
    assert.equal(oauthPause.diagnosticCode, 'oauth-required');

    // Combined tool + Account Linking inline [data-testid="tool-use-approval"] card fails closed under autoAllow: false too
    await page.evaluate(() => {
      document.querySelectorAll('[role="dialog"]').forEach(el => el.remove());
      const combo = document.createElement('div');
      combo.setAttribute('data-testid', 'tool-use-approval');
      combo.innerHTML = '<p>Allow Claude to use Workspace — Requires account linking</p><button>Allow once</button><button>Cancel</button>';
      document.getElementById('claude-main').appendChild(combo);
    });
    const claudeComboOff = await page.evaluate(pageAction, { ...args, mode: 'check', prompt: '', autoAllow: false });
    assert.equal(claudeComboOff.status, 'blocked');
    assert.equal(claudeComboOff.diagnosticCode, 'oauth-required');
    await ctx.close();
  } finally {
    await browser.close();
  }
});

// The observer debounces mutations for 500 ms, then runs in an idle callback.
// Functional assertions need the event, not a guess about Chromium's first paint.
async function waitForObservation(page, type) {
  await page.waitForFunction(expected => window.__ipcMessages.includes(expected), type, { timeout: 5000 });
}

async function startObservedPage(page, contentScript) {
  await page.evaluate(() => {
    const classify = window.__agentContinueClassifyDialog;
    window.__scanCount = 0;
    window.__agentContinueClassifyDialog = (...args) => {
      const result = classify(...args);
      window.__scanCount++;
      return result;
    };
  });
  await page.addScriptTag({ content: contentScript });
  await page.waitForFunction(() => window.__scanCount > 0, null, { timeout: 5000 });
}

test('Playwright content.js observer: wakes on Gemini MDC card & mid-stream Claude tool-use-approval, suppresses disabled MDC & ql-editor noise, blocks non-Dot takeover', async () => {
  const browser = await playwright.chromium.launch({ headless: true, executablePath: process.env.TEST_CHROMIUM_PATH || undefined });
  const contentScript = fs.readFileSync(path.join(root, 'content.js'), 'utf8');
  const classifierScript = fs.readFileSync(path.join(root, 'dialog-classifier.js'), 'utf8');

  try {
    // Gemini observer test
    const gemCtx = await browser.newContext();
    await gemCtx.route('**/*', route => route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><html><body><main id="m"><p>Take over the browser now</p><button>Give control back</button></main><input-area-v2><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea></input-area-v2></body></html>',
    }));
    const gemPage = await gemCtx.newPage();
    await gemPage.addInitScript(() => {
      window.__ipcMessages = [];
      window.chrome = { runtime: { id: 'obs-test', onMessage: { addListener() {} }, sendMessage: async m => { window.__ipcMessages.push(m.type); return { ok: true }; } } };
    });
    await gemPage.goto('https://gemini.google.com/app/obs1');
    await gemPage.addScriptTag({ content: classifierScript });
    await startObservedPage(gemPage, contentScript);
    assert.equal((await gemPage.evaluate(() => window.__ipcMessages)).includes('TAKEOVER_PROMPT_OBSERVED'), false, 'Gemini must never emit TAKEOVER_PROMPT_OBSERVED');

    await gemPage.evaluate(() => {
      const card = document.createElement('remy-confirmation-card-v2');
      card.innerHTML = '<p>Let Gemini use filesystem?</p><button><span><span><span><span><span>Don\'t allow</span></span></span></span></span></button><button id="gem-allow"><span><span><span><span><span>Allow once</span></span></span></span></span></button>';
      document.getElementById('m').appendChild(card);
    });
    await waitForObservation(gemPage, 'ROUTINE_APPROVAL_OBSERVED');
    assert.equal((await gemPage.evaluate(() => window.__ipcMessages)).includes('ROUTINE_APPROVAL_OBSERVED'), true);
    assert.equal((await gemPage.evaluate(() => window.__ipcMessages)).includes('TAKEOVER_PROMPT_OBSERVED'), false);

    const beforeDisabled = await gemPage.evaluate(() => {
      window.__ipcMessages = [];
      document.querySelectorAll('remy-confirmation-card-v2 button').forEach(b => b.classList.add('mat-mdc-button-disabled'));
      document.querySelector('.ql-editor').textContent = 'typing noise';
      return window.__scanCount;
    });
    // Don't let a negative assertion pass before the changed DOM has been read.
    await gemPage.waitForFunction(n => window.__scanCount > n, beforeDisabled, { timeout: 12000 });
    assert.equal((await gemPage.evaluate(() => window.__ipcMessages)).includes('ROUTINE_APPROVAL_OBSERVED'), false, 'disabled MDC card & ql-editor typing must not wake');
    await gemCtx.close();

    // Claude mid-stream approval test inside [data-is-streaming="true"]
    const cldCtx = await browser.newContext();
    await cldCtx.route('**/*', route => route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><html><body><main id="cm"><div data-is-streaming="true"><div class="font-claude-response">Working...</div></div></main><fieldset><div class="ProseMirror" contenteditable="true"></div></fieldset></body></html>',
    }));
    const cldPage = await cldCtx.newPage();
    await cldPage.addInitScript(() => {
      window.__ipcMessages = [];
      window.chrome = { runtime: { id: 'obs-test', onMessage: { addListener() {} }, sendMessage: async m => { window.__ipcMessages.push(m.type); return { ok: true }; } } };
    });
    await cldPage.goto('https://claude.ai/chat/obs2');
    await cldPage.addScriptTag({ content: classifierScript });
    await startObservedPage(cldPage, contentScript);
    await cldPage.evaluate(() => {
      const approval = document.createElement('div');
      approval.setAttribute('data-testid', 'tool-use-approval');
      approval.innerHTML = '<p>Allow Claude to use windows_powershell?</p><button>Deny</button><button>Allow once</button>';
      document.querySelector('[data-is-streaming="true"]').appendChild(approval);
    });
    await waitForObservation(cldPage, 'ROUTINE_APPROVAL_OBSERVED');
    assert.equal((await cldPage.evaluate(() => window.__ipcMessages)).includes('ROUTINE_APPROVAL_OBSERVED'), true, 'mid-stream tool-use-approval inside [data-is-streaming="true"] must wake observer');
    await cldCtx.close();
  } finally {
    await browser.close();
  }
});

test('config.js exports deep-frozen HOST_SUPPORT_MATRIX and getHostSupportScope with honest per-host scope', () => {
  assert.equal(Object.isFrozen(HOST_SUPPORT_MATRIX), true);
  assert.deepEqual(Object.keys(HOST_SUPPORT_MATRIX).sort(), ['chatgpt', 'claude', 'cli-mcp', 'dot', 'gemini']);

  for (const kind of ['chatgpt', 'dot', 'gemini', 'claude', 'cli-mcp']) {
    const scope = getHostSupportScope(kind);
    assert.ok(scope, `expected host scope for ${kind}`);
    assert.equal(Object.isFrozen(scope), true, `${kind} scope entry must be frozen`);
    assert.strictEqual(scope, HOST_SUPPORT_MATRIX[kind]);
    assert.equal(scope.kind, kind);
    assert.equal(scope.taskIdCorrelation, true);
    assert.equal(typeof scope.mcpTransport, 'string');
    assert.ok(scope.mcpTransport.length > 0);
  }

  assert.throws(() => { HOST_SUPPORT_MATRIX.dot.takeoverDelegation = false; }, TypeError);
  assert.throws(() => { HOST_SUPPORT_MATRIX.gemini.decisionPolicy = 'supported'; }, TypeError);

  assert.equal(HOST_SUPPORT_MATRIX.dot.takeoverDelegation, true);
  assert.equal(HOST_SUPPORT_MATRIX.chatgpt.takeoverDelegation, false);
  assert.equal(HOST_SUPPORT_MATRIX.gemini.takeoverDelegation, false);
  assert.equal(HOST_SUPPORT_MATRIX.claude.takeoverDelegation, false);
  assert.equal(HOST_SUPPORT_MATRIX['cli-mcp'].takeoverDelegation, false);

  assert.equal(HOST_SUPPORT_MATRIX.chatgpt.decisionPolicy, 'supported');
  assert.equal(HOST_SUPPORT_MATRIX.dot.decisionPolicy, 'supported');
  assert.equal(HOST_SUPPORT_MATRIX.chatgpt.decisionPolicyDomUnblock, true);
  assert.equal(HOST_SUPPORT_MATRIX.dot.decisionPolicyDomUnblock, true);
  assert.equal(HOST_SUPPORT_MATRIX.gemini.decisionPolicy, 'unverified-manual-only');
  assert.equal(HOST_SUPPORT_MATRIX.gemini.decisionPolicyDomUnblock, false);
  assert.equal(HOST_SUPPORT_MATRIX.claude.decisionPolicy, 'unverified-manual-only');
  assert.equal(HOST_SUPPORT_MATRIX.claude.decisionPolicyDomUnblock, false);
  assert.equal(HOST_SUPPORT_MATRIX['cli-mcp'].decisionPolicy, 'not-applicable');
  assert.equal(HOST_SUPPORT_MATRIX['cli-mcp'].decisionPolicyDomUnblock, false);

  assert.equal(HOST_SUPPORT_MATRIX.gemini.optionalHostPermission, true);
  assert.equal(HOST_SUPPORT_MATRIX.claude.optionalHostPermission, true);
  assert.equal(HOST_SUPPORT_MATRIX.chatgpt.optionalHostPermission, false);
  assert.equal(HOST_SUPPORT_MATRIX.dot.optionalHostPermission, false);
  assert.equal(HOST_SUPPORT_MATRIX['cli-mcp'].optionalHostPermission, false);

  for (const browserHost of ['chatgpt', 'dot', 'gemini', 'claude']) {
    assert.equal(HOST_SUPPORT_MATRIX[browserHost].scheduledSend, true);
    assert.equal(HOST_SUPPORT_MATRIX[browserHost].autoAllow, true);
  }
  assert.equal(HOST_SUPPORT_MATRIX['cli-mcp'].scheduledSend, false);
  assert.equal(HOST_SUPPORT_MATRIX['cli-mcp'].autoAllow, false);

  for (const invalid of ['', 'unknown', 'Dot', '__proto__', 'constructor', null, undefined]) {
    assert.equal(getHostSupportScope(invalid), null, `expected null scope for ${String(invalid)}`);
  }
});

test('background.js enforces Claude optional permission, Dot-only takeover isolation vs ChatGPT/Claude, and taskId export propagation', async () => {
  const h = await createBackgroundHarness(
    { gemini: false, claude: false },
    [{ id: 40, url: 'https://chatgpt.com/dots/home', title: 'Your dot', status: 'complete', active: false }]
  );

  // 1. Optional permission gate on Claude: hidden and fails closed before grant
  let gs = await h.send({ type: 'GET_STATE' });
  assert.deepEqual(gs.optionalSites, { gemini: false, claude: false });
  assert.deepEqual(gs.availableTargets.map(t => t.id), [10, 40]);
  const blockedClaudeStart = await h.send({
    type: 'START',
    tabId: 30,
    targetUrl: h.tabsList[2].url,
    config: { intervalMinutes: 20, prompt: 'SYNTHETIC CLAUDE SECRET PROMPT', taskId: 'forge.claude_1:job' },
  });
  assert.equal(blockedClaudeStart.ok, false);

  // Grant Claude only -> registers only https://claude.ai/*
  h.granted.claude = true;
  const synced = await h.send({ type: 'SYNC_OPTIONAL_SITE_SCRIPTS' });
  assert.equal(synced.ok, true);
  assert.deepEqual(synced.optionalSites, { gemini: false, claude: true });
  await new Promise(r => setTimeout(r, 30));
  const reg = h.state.registeredScripts.find(s => s.id === 'ac-optional-sites');
  assert.ok(reg);
  assert.deepEqual(reg.matches, ['https://claude.ai/*']);

  // 2. Claude takeover isolation + taskId correlation
  const pageCalls = [];
  h.setPageHandler(async args => {
    pageCalls.push(copy(args));
    if (args.isTakeoverReply) return { status: 'sent', message: 'takeover ok', identity: 'acct~dot' };
    if (args.detectTakeover) {
      return {
        status: 'busy',
        diagnosticCode: 'takeover-needed',
        takeoverAssistantToken: 'dot-takeover-tok-1',
        identity: 'acct~dot',
      };
    }
    return { status: args.mode === 'check' ? 'ready' : 'sent', identity: 'acct~dot', message: 'ok' };
  });

  const startClaude = await h.send({
    type: 'START',
    tabId: 30,
    targetUrl: h.tabsList[2].url,
    config: { intervalMinutes: 20, prompt: 'SYNTHETIC CLAUDE SECRET PROMPT', autoAuthorizeTakeover: true, autoAllow: true, taskId: 'forge.claude_1:job' },
  });
  assert.equal(startClaude.ok, true, JSON.stringify(startClaude));
  assert.equal(startClaude.job.taskId, 'forge.claude_1:job');

  const claudeTakeoverObs = await h.send(
    { type: 'TAKEOVER_PROMPT_OBSERVED' },
    { id: 'ext-multi-site', tab: copy(h.tabsList[2]), frameId: 0, documentId: 'doc-30', url: h.tabsList[2].url }
  );
  assert.equal(claudeTakeoverObs.ok, false, 'non-Dot TAKEOVER_PROMPT_OBSERVED must be rejected');

  await h.send(
    { type: 'DIALOG_EXCEPTION', kind: 'oauth-popup' },
    { id: 'ext-multi-site', tab: copy(h.tabsList[2]), frameId: 0, documentId: 'doc-30', url: h.tabsList[2].url }
  );
  assert.equal((await h.send({ type: 'GET_STATE' })).job.enabled, false, 'Claude oauth-popup must pause even when autoAuthorizeTakeover is true');
  assert.equal(pageCalls.some(c => c.isTakeoverReply === true), false);

  // 3. Ordinary ChatGPT (/c/...) takeover isolation + taskId correlation
  const startChatgpt = await h.send({
    type: 'START',
    tabId: 10,
    targetUrl: h.tabsList[0].url,
    config: { intervalMinutes: 20, prompt: 'SYNTHETIC CHATGPT SECRET PROMPT', autoAuthorizeTakeover: true, taskId: 'forge.chatgpt_2:job' },
  });
  assert.equal(startChatgpt.ok, true, JSON.stringify(startChatgpt));
  const chatgptTakeoverObs = await h.send(
    { type: 'TAKEOVER_PROMPT_OBSERVED' },
    { id: 'ext-multi-site', tab: copy(h.tabsList[0]), frameId: 0, documentId: 'doc-10', url: h.tabsList[0].url }
  );
  assert.equal(chatgptTakeoverObs.ok, false, 'ordinary ChatGPT TAKEOVER_PROMPT_OBSERVED must be rejected');
  await h.send(
    { type: 'DIALOG_EXCEPTION', kind: 'oauth-popup' },
    { id: 'ext-multi-site', tab: copy(h.tabsList[0]), frameId: 0, documentId: 'doc-10', url: h.tabsList[0].url }
  );
  assert.equal((await h.send({ type: 'GET_STATE' })).job.enabled, false, 'ordinary ChatGPT oauth-popup must pause even when autoAuthorizeTakeover is true');
  assert.equal(pageCalls.some(c => c.isTakeoverReply === true), false);

  // 4. Dot (/dots/home) DOES delegate takeover and propagates taskId
  const startDot = await h.send({
    type: 'START',
    tabId: 40,
    targetUrl: h.tabsList[3].url,
    config: { intervalMinutes: 20, prompt: 'SYNTHETIC DOT SECRET PROMPT', autoAuthorizeTakeover: true, taskId: 'forge.dot_3:job' },
  });
  assert.equal(startDot.ok, true, JSON.stringify(startDot));
  await h.send(
    { type: 'DIALOG_EXCEPTION', kind: 'oauth-popup' },
    { id: 'ext-multi-site', tab: copy(h.tabsList[3]), frameId: 0, documentId: 'doc-40', url: h.tabsList[3].url }
  );
  assert.equal(pageCalls.some(c => c.isTakeoverReply === true), true, 'Dot oauth-popup must delegate takeover when autoAuthorizeTakeover is true');

  // 5. Verify taskId propagation into buildActivityExport (and stripping of invalid taskIds & raw prompts)
  const exported = buildActivityExport({
    logs: [
      ...(h.state.local.logs || []),
      { at: Date.now(), event: 'sent', message: 'SYNTHETIC RAW PROMPT', diagnostic: { code: 'adapter-result', targetKind: 'dot', taskId: 'bad task id!' } },
    ],
    now: Date.now() + 1000,
    includeTimestamps: true,
  });
  const exportedJson = JSON.stringify(exported);
  assert.equal(exportedJson.includes('SYNTHETIC CLAUDE SECRET PROMPT'), false);
  assert.equal(exportedJson.includes('SYNTHETIC CHATGPT SECRET PROMPT'), false);
  assert.equal(exportedJson.includes('SYNTHETIC DOT SECRET PROMPT'), false);
  assert.equal(exportedJson.includes('SYNTHETIC RAW PROMPT'), false);
  assert.equal(exportedJson.includes('bad task id!'), false);

  assert.ok(exported.logs.some(l => l.diagnostic?.targetKind === 'claude' && l.diagnostic?.taskId === 'forge.claude_1:job'));
  assert.ok(exported.logs.some(l => l.diagnostic?.targetKind === 'chatgpt' && l.diagnostic?.taskId === 'forge.chatgpt_2:job'));
  assert.ok(exported.logs.some(l => l.diagnostic?.targetKind === 'dot' && l.diagnostic?.taskId === 'forge.dot_3:job'));

  // 6. Ordinary ChatGPT with fullAutoApproval: true accepts DECISION_CARD_OBSERVED while keeping TAKEOVER_PROMPT_OBSERVED & oauth-popup Dot-only
  const chatFullAuto = await h.send({
    type: 'START',
    tabId: 10,
    targetUrl: h.tabsList[0].url,
    config: { intervalMinutes: 20, prompt: 'SYNTHETIC CHATGPT FULL AUTO', fullAutoApproval: true },
  });
  assert.equal(chatFullAuto.ok, true, JSON.stringify(chatFullAuto));
  pageCalls.length = 0;
  const chatTakeoverDenied = await h.send(
    { type: 'TAKEOVER_PROMPT_OBSERVED' },
    { id: 'ext-multi-site', tab: copy(h.tabsList[0]), frameId: 0, documentId: 'doc-10', url: h.tabsList[0].url }
  );
  assert.equal(chatTakeoverDenied.ok, false, 'ordinary ChatGPT TAKEOVER_PROMPT_OBSERVED must stay rejected even under fullAutoApproval');
  const chatOauthHold = await h.send(
    { type: 'DIALOG_EXCEPTION', kind: 'oauth-popup' },
    { id: 'ext-multi-site', tab: copy(h.tabsList[0]), frameId: 0, documentId: 'doc-10', url: h.tabsList[0].url }
  );
  assert.equal(chatOauthHold.ok, true);
  assert.equal((await h.send({ type: 'GET_STATE' })).job.agentStatus.state, 'waiting-human', 'ordinary ChatGPT oauth-popup under fullAutoApproval must hold human-only, not delegate Dot takeover');
  assert.equal(pageCalls.some(c => c.isTakeoverReply === true), false);

  const chatDecisionObs = await h.send(
    { type: 'DECISION_CARD_OBSERVED', fingerprint: '11223344', requestType: 'alternative-choice', optionCount: 2 },
    { id: 'ext-multi-site', tab: copy(h.tabsList[0]), frameId: 0, documentId: 'doc-10', url: h.tabsList[0].url }
  );
  assert.equal(chatDecisionObs.ok, true, 'ordinary ChatGPT DECISION_CARD_OBSERVED must be accepted');
});

test('Playwright content.js observer: ordinary ChatGPT emits DECISION_CARD_OBSERVED for standalone sibling card after lastUserTurn without emitting TAKEOVER_PROMPT_OBSERVED, and matches Allow your dot / anchored MCP', async () => {
  const browser = await playwright.chromium.launch({ headless: true, executablePath: process.env.TEST_CHROMIUM_PATH || undefined });
  const contentScript = fs.readFileSync(path.join(root, 'content.js'), 'utf8');
  const classifierScript = fs.readFileSync(path.join(root, 'dialog-classifier.js'), 'utf8');

  try {
    const ctx = await browser.newContext();
    await ctx.route('**/*', route => route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: `<!doctype html><html><body>
        <main id="m">
          <article data-turn="user"><div data-message-author-role="user">Please proceed</div></article>
          <div id="sibling-card">
            <p>How would you like me to proceed?</p>
            <button type="button">Use local fallback</button>
            <button type="button">Wait for now</button>
          </div>
        </main>
        <form data-chatgpt-composer>
          <div id="prompt-textarea" class="ProseMirror" contenteditable="true" role="textbox"></div>
          <button type="button" data-testid="send-button">Send</button>
        </form>
      </body></html>`,
    }));
    const page = await ctx.newPage();
    await page.addInitScript(() => {
      window.__ipcMessages = [];
      window.__onMsg = [];
      window.chrome = { runtime: { id: 'obs-chatgpt', onMessage: { addListener(fn) { window.__onMsg.push(fn); } }, sendMessage: async m => { window.__ipcMessages.push(m.type); return { ok: true, handled: true }; } } };
    });
    await page.goto('https://chatgpt.com/c/v610-observer-card');
    await page.addScriptTag({ content: classifierScript });
    await page.addScriptTag({ content: contentScript });
    await waitForObservation(page, 'DECISION_CARD_OBSERVED');
    const msgs1 = await page.evaluate(() => [...window.__ipcMessages]);
    assert.equal(msgs1.includes('DECISION_CARD_OBSERVED'), true, 'standalone sibling card after lastUserTurn with no assistant turn must emit DECISION_CARD_OBSERVED: ' + JSON.stringify(msgs1));
    assert.equal(msgs1.includes('TAKEOVER_PROMPT_OBSERVED'), false, 'ordinary ChatGPT must never emit TAKEOVER_PROMPT_OBSERVED');

    // Routine "Allow your dot ... using ... MCP" wakes ROUTINE_APPROVAL_OBSERVED and is NOT flagged as unknown-modal
    await page.evaluate(() => {
      window.__ipcMessages = [];
      document.getElementById('sibling-card')?.remove();
      const dlg = document.createElement('div');
      dlg.setAttribute('role', 'dialog');
      dlg.setAttribute('aria-modal', 'true');
      dlg.innerHTML = '<p>Allow your dot to run powershell using Agent Continue Windows MCP?</p><button type="button">Always allow</button><button type="button">Deny</button>';
      document.body.appendChild(dlg);
      for (const fn of window.__onMsg) fn({ type: 'SCAN_DIALOG_CONTEXT', reset: true }, { id: 'obs-chatgpt' }, () => {});
    });
    await waitForObservation(page, 'ROUTINE_APPROVAL_OBSERVED');
    const msgs2 = await page.evaluate(() => [...window.__ipcMessages]);
    assert.equal(msgs2.includes('ROUTINE_APPROVAL_OBSERVED'), true, 'Allow your dot + MCP dialog must wake ROUTINE_APPROVAL_OBSERVED: ' + JSON.stringify(msgs2));
    assert.equal(msgs2.includes('DIALOG_EXCEPTION'), false, 'Allow your dot + MCP dialog must never emit DIALOG_EXCEPTION');
    await ctx.close();
  } finally {
    await browser.close();
  }
});
