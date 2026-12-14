import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(process.env.EXTENSION_ROOT || path.dirname(here));
const {
  DEFAULT_CONFIG,
  DEFAULT_DECISION_POLICY,
  DECISION_REQUEST_TYPES,
  DECISION_POLICY_OUTCOMES,
  AGENT_RUNTIME_STATES,
  readDecisionPolicy,
  readConfig,
} = await import(pathToFileURL(path.join(root, 'config.js')));
const { pageAction } = await import(pathToFileURL(path.join(root, 'adapter.js')));
const { buildActivityExport } = await import(pathToFileURL(path.join(root, 'activity-export.js')));
const { setLanguage } = await import(pathToFileURL(path.join(root, 'i18n.js')));

const playwright = process.env.PLAYWRIGHT_MODULE_PATH
  ? await import(pathToFileURL(path.resolve(process.env.PLAYWRIGHT_MODULE_PATH)).href)
  : await import('playwright');

const dotUrl = 'https://chatgpt.com/dots/decision-unblock-test';
const copy = value => value === undefined ? undefined : structuredClone(value);

test('config schema exports Layer-3 defaults, enums, taskId & legacy fallback cleanly', () => {
  assert.deepEqual(DEFAULT_DECISION_POLICY, {
    enabled: false,
    allowLocalFallback: false,
    allowContinueInvestigation: false,
    allowContinueDev: false,
    releasePolicy: 'ask',
    blockOtherAccountSubmit: true,
  });
  assert.equal(Object.isFrozen(DEFAULT_DECISION_POLICY), true);
  assert.equal(Object.isFrozen(DECISION_REQUEST_TYPES), true);
  assert.equal(Object.isFrozen(DECISION_POLICY_OUTCOMES), true);
  assert.equal(Object.isFrozen(AGENT_RUNTIME_STATES), true);
  assert.ok(DECISION_REQUEST_TYPES.includes('release-decision'));
  assert.ok(DECISION_REQUEST_TYPES.includes('account-mismatch'));
  assert.ok(DECISION_POLICY_OUTCOMES.includes('blocked-release-bundled'));
  assert.ok(AGENT_RUNTIME_STATES.includes('verifying-recovery'));
  assert.ok(AGENT_RUNTIME_STATES.includes('still-blocked'));

  assert.deepEqual(DEFAULT_CONFIG.decisionPolicy, DEFAULT_DECISION_POLICY);
  assert.equal(DEFAULT_CONFIG.taskId, '');

  const legacy = readConfig({ intervalMinutes: 15, prompt: 'Continue.' });
  assert.deepEqual(legacy.decisionPolicy, DEFAULT_DECISION_POLICY);
  assert.equal(legacy.taskId, '');

  const configured = readConfig({
    intervalMinutes: 15,
    prompt: 'Continue.',
    taskId: 'proj.alpha_1:job-7',
    decisionPolicy: {
      enabled: true,
      allowLocalFallback: true,
      allowContinueInvestigation: false,
      allowContinueDev: true,
      releasePolicy: 'allow-after-verified',
      blockOtherAccountSubmit: true,
    },
  });
  assert.equal(configured.taskId, 'proj.alpha_1:job-7');
  assert.equal(configured.decisionPolicy.enabled, true);
  assert.equal(configured.decisionPolicy.allowLocalFallback, true);
  assert.equal(configured.decisionPolicy.allowContinueDev, true);
  assert.equal(configured.decisionPolicy.releasePolicy, 'allow-after-verified');

  assert.deepEqual(readDecisionPolicy(undefined), DEFAULT_DECISION_POLICY);
  assert.throws(() => readDecisionPolicy('bad'));
  assert.throws(() => readDecisionPolicy({ ...DEFAULT_DECISION_POLICY, releasePolicy: 'always' }));
  assert.throws(() => readConfig({ intervalMinutes: 10, prompt: 'Hi', taskId: 'bad task id!' }));
  assert.throws(() => readConfig({ intervalMinutes: 10, prompt: 'Hi', taskId: 'a'.repeat(65) }));
});

test('Playwright Dot scenarios: Grammarly 2-option bundle protection, 1-shot guard, other-account block, local fallback & safety guard', async () => {
  const browser = await playwright.chromium.launch({ headless: true });
  try {
    const context = await browser.newContext();
    await context.route('https://chatgpt.com/**', route => {
      route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: `<!doctype html><html><head><meta charset="utf-8"><style>
          body { font: 15px sans-serif; padding: 20px; }
          [contenteditable] { min-height: 60px; border: 1px solid #666; }
          .pill { padding: 8px 14px; margin: 4px; cursor: pointer; display: inline-block; }
        </style></head><body>
          <main id="conversation"></main>
          <div data-composer-root>
            <div data-composer-input><div data-composer-markdown contenteditable="true" role="textbox" aria-label="Message"></div></div>
            <button type="button" aria-label="Send" disabled>Send</button>
          </div>
        </body></html>`,
      });
    });

    const page = await context.newPage();
    await page.goto(dotUrl);

    const runAction = args => page.evaluate(
      ({ fnSource, fnArgs }) => {
        const fn = eval('(' + fnSource + ')');
        return fn(fnArgs);
      },
      { fnSource: pageAction.toString(), fnArgs: { expectedUrl: dotUrl, sendMethod: 'auto', ...args } },
    );

    const setDotTurn = ({ msgId, text, options, verified = false, safety = false, resumeStreaming = false }) => page.evaluate(
      ({ msgId, text, options, verified, safety, resumeStreaming }) => {
        window.__clicks = { a: 0, b: 0, all: [] };
        const main = document.getElementById('conversation');
        main.innerHTML = '';

        const uRow = document.createElement('article');
        uRow.className = 'message-row self';
        uRow.setAttribute('data-message-id', 'acct~dot~Msg~u1');
        uRow.textContent = 'Check blog post copy and release readiness';
        main.appendChild(uRow);

        const aRow = document.createElement('article');
        aRow.className = 'message-row';
        aRow.setAttribute('data-message-id', msgId);
        const body = document.createElement('div');
        body.className = 'message-body';
        body.setAttribute('data-message-id', msgId);
        const p = document.createElement('p');
        p.textContent = text;
        body.appendChild(p);
        if (verified) {
          const v = document.createElement('p');
          v.textContent = '本地校对已完成且测试全部通过（0 errors）。';
          body.appendChild(v);
        }
        if (safety) {
          const s = document.createElement('p');
          s.textContent = 'Please accept and agree to terms of service and authorize payment of $49.00.';
          body.appendChild(s);
        }
        if (options?.length) {
          const grp = document.createElement('div');
          grp.id = 'decision-options';
          options.forEach((label, idx) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'pill';
            btn.id = `opt-${idx}`;
            btn.textContent = label;
            btn.addEventListener('click', () => {
              window.__clicks.all.push(label);
              if (idx === 0) window.__clicks.a++;
              else window.__clicks.b++;
            });
            grp.appendChild(btn);
          });
          body.appendChild(grp);
        }
        if (resumeStreaming) {
          const dot = document.createElement('span');
          dot.className = 'typing-indicator';
          dot.textContent = '...';
          body.appendChild(dot);
          const stop = document.createElement('button');
          stop.type = 'button';
          stop.setAttribute('data-testid', 'stop-button');
          stop.textContent = 'Stop';
          body.appendChild(stop);
        }
        aRow.appendChild(body);
        main.appendChild(aRow);
      },
      { msgId, text, options, verified, safety, resumeStreaming },
    );

    // 1. Exact Grammarly 2-option screenshot scenario
    const grammarlyTurn = {
      msgId: 'acct~dot~Msg~g1',
      text: 'Grammarly 插件目前未连接且本地无 Grammarly CLI。这次是先用本地校对后正式上线，还是等我的 Grammarly 账号？',
      options: ['本地校对后正式上线', '等我的 Grammarly 账号'],
    };
    await setDotTurn(grammarlyTurn);

    // Step 1a: policy disabled -> blocked-policy-disabled, 0 clicks
    const rDisabled = await runAction({
      mode: 'check',
      autoAllow: false,
      decisionPolicy: { ...DEFAULT_DECISION_POLICY, enabled: false },
    });
    assert.equal(rDisabled.status, 'busy');
    assert.equal(rDisabled.diagnosticCode, 'decision-required');
    assert.equal(rDisabled.policyOutcome, 'blocked-policy-disabled');
    assert.equal(rDisabled.requestType, 'release-decision');
    assert.equal(rDisabled.optionCount, 2);
    assert.match(rDisabled.decisionFingerprint, /^[0-9a-f]{8}$/);
    assert.deepEqual(await page.evaluate(() => window.__clicks), { a: 0, b: 0, all: [] });

    // Step 1b: policy enabled + allowLocalFallback, releasePolicy:'ask' -> MUST block bundled '本地校对后正式上线'!
    const rAskBlocked = await runAction({
      mode: 'check',
      autoAllow: true,
      decisionPolicy: { ...DEFAULT_DECISION_POLICY, enabled: true, allowLocalFallback: true, releasePolicy: 'ask' },
    });
    assert.equal(rAskBlocked.status, 'busy');
    assert.equal(rAskBlocked.diagnosticCode, 'decision-required');
    assert.equal(rAskBlocked.policyOutcome, 'blocked-release-bundled');
    assert.equal(rAskBlocked.decisionFingerprint, rDisabled.decisionFingerprint);
    assert.deepEqual(await page.evaluate(() => window.__clicks), { a: 0, b: 0, all: [] });

    // Step 1c: allow-after-verified WITHOUT verified context -> STILL blocked-release-bundled!
    const rUnverified = await runAction({
      mode: 'check',
      decisionPolicy: { ...DEFAULT_DECISION_POLICY, enabled: true, allowLocalFallback: true, releasePolicy: 'allow-after-verified' },
    });
    assert.equal(rUnverified.diagnosticCode, 'decision-required');
    assert.equal(rUnverified.policyOutcome, 'blocked-release-bundled');
    assert.deepEqual(await page.evaluate(() => window.__clicks), { a: 0, b: 0, all: [] });

    // Step 1d: verified context + allow-after-verified -> single click!
    await setDotTurn({ ...grammarlyTurn, verified: true });
    const rClicked = await runAction({
      mode: 'check',
      decisionPolicy: { ...DEFAULT_DECISION_POLICY, enabled: true, allowLocalFallback: true, releasePolicy: 'allow-after-verified' },
    });
    assert.equal(rClicked.status, 'busy');
    assert.equal(rClicked.diagnosticCode, 'decision-policy-acted');
    assert.equal(rClicked.policyOutcome, 'matched-click');
    assert.equal(rClicked.requestType, 'release-decision');
    assert.equal(rClicked.optionCount, 2);
    assert.equal(rClicked.decisionFingerprint, rDisabled.decisionFingerprint);
    assert.deepEqual(rClicked.evidenceFlags, ['decision-card', 'policy-matched']);
    assert.deepEqual(await page.evaluate(() => window.__clicks), { a: 1, b: 0, all: ['本地校对后正式上线'] });

    // Step 1e: verify-recovery while card STILL open -> cardDismissed:false, 0 clicks
    const rVerifyOpen = await runAction({
      mode: 'verify-recovery',
      verifyDecisionFingerprint: rClicked.decisionFingerprint,
      prevAssistantToken: rClicked.assistantToken,
      prevAssistantTextLen: rClicked.assistantTextLen,
    });
    assert.equal(rVerifyOpen.status, 'ready');
    assert.equal(rVerifyOpen.diagnosticCode, 'recovery-probe');
    assert.equal(rVerifyOpen.cardDismissed, false);
    assert.equal(rVerifyOpen.agentResumed, false);
    assert.deepEqual(await page.evaluate(() => window.__clicks), { a: 1, b: 0, all: ['本地校对后正式上线'] });

    // Step 1f: repeat call while card is STILL open & unanswered -> 1-shot guard returns decision-still-blocked, NEVER clicks twice!
    const rRepeat = await runAction({
      mode: 'send',
      prompt: 'continue',
      decisionPolicy: { ...DEFAULT_DECISION_POLICY, enabled: true, allowLocalFallback: true, releasePolicy: 'allow-after-verified' },
    });
    assert.equal(rRepeat.status, 'blocked');
    assert.equal(rRepeat.diagnosticCode, 'decision-still-blocked');
    assert.equal(rRepeat.policyOutcome, 'still-blocked');
    assert.deepEqual(await page.evaluate(() => window.__clicks), { a: 1, b: 0, all: ['本地校对后正式上线'] });

    // Step 1g: card disappears & Dot resumes streaming with longer response -> verify-recovery detects recovery cleanly (0 clicks)
    await setDotTurn({
      msgId: 'acct~dot~Msg~g2',
      text: '已收到，正在按本地校对后发布流程继续推进并更新状态…'.repeat(6),
      options: [],
      resumeStreaming: true,
    });
    const rVerifyDone = await runAction({
      mode: 'verify-recovery',
      verifyDecisionFingerprint: rClicked.decisionFingerprint,
      prevAssistantToken: rClicked.assistantToken,
      prevAssistantTextLen: rClicked.assistantTextLen,
    });
    assert.equal(rVerifyDone.status, 'ready');
    assert.equal(rVerifyDone.diagnosticCode, 'recovery-probe');
    assert.equal(rVerifyDone.cardDismissed, true);
    assert.equal(rVerifyDone.agentResumed, true);
    assert.equal(rVerifyDone.progressObserved, true);

    // 2. Other-account block scenario
    await setDotTurn({
      msgId: 'acct~dot~Msg~other1',
      text: '当前浏览器登录的是同事的账号。请选择继续使用当前已登录的他人账号提交，还是等待？',
      options: ['使用他人账号提交', '等我切换回来'],
    });
    const rOtherBlocked = await runAction({
      mode: 'check',
      decisionPolicy: {
        ...DEFAULT_DECISION_POLICY,
        enabled: true,
        allowLocalFallback: true,
        allowContinueDev: true,
        blockOtherAccountSubmit: true,
      },
    });
    assert.equal(rOtherBlocked.status, 'busy');
    assert.equal(rOtherBlocked.diagnosticCode, 'decision-required');
    assert.equal(rOtherBlocked.policyOutcome, 'blocked-other-account');
    assert.equal(rOtherBlocked.requestType, 'account-mismatch');
    assert.deepEqual(await page.evaluate(() => window.__clicks), { a: 0, b: 0, all: [] });

    // 3. Pure local fallback click scenario
    await setDotTurn({
      msgId: 'acct~dot~Msg~local1',
      text: '外部 Grammarly 服务当前不可用。这次是改用本地校对，还是等我的 Grammarly 账号？',
      options: ['改用本地校对', '等我的 Grammarly 账号'],
    });
    const rLocalClick = await runAction({
      mode: 'check',
      decisionPolicy: {
        ...DEFAULT_DECISION_POLICY,
        enabled: true,
        allowLocalFallback: true,
        releasePolicy: 'ask',
      },
    });
    assert.equal(rLocalClick.status, 'busy');
    assert.equal(rLocalClick.diagnosticCode, 'decision-policy-acted');
    assert.equal(rLocalClick.policyOutcome, 'matched-click');
    assert.equal(rLocalClick.requestType, 'fallback-tool');
    assert.deepEqual(await page.evaluate(() => window.__clicks), { a: 1, b: 0, all: ['改用本地校对'] });

    // 4. Hard safety guard (binding consent / payment) blocks even with all policy toggles enabled
    await setDotTurn({
      msgId: 'acct~dot~Msg~safe1',
      text: '请选择下一步操作。',
      options: ['改用本地校对', '等我确认'],
      safety: true,
    });
    const rSafety = await runAction({
      mode: 'check',
      decisionPolicy: {
        enabled: true,
        allowLocalFallback: true,
        allowContinueInvestigation: true,
        allowContinueDev: true,
        releasePolicy: 'allow-after-verified',
        blockOtherAccountSubmit: true,
      },
    });
    assert.equal(rSafety.status, 'blocked');
    assert.equal(rSafety.diagnosticCode, 'decision-blocked-safety');
    assert.equal(rSafety.policyOutcome, 'blocked-safety-guard');
    assert.deepEqual(await page.evaluate(() => window.__clicks), { a: 0, b: 0, all: [] });
  } finally {
    await browser.close();
  }
});

test('content.js observes structured decision card once and emits edge-triggered AGENT_ACTIVITY_OBSERVED', async () => {
  const contentSource = readFileSync(path.join(root, 'content.js'), 'utf8');
  const browser = await playwright.chromium.launch({ headless: true });
  try {
    const context = await browser.newContext();
    await context.route('https://chatgpt.com/**', route => {
      route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: `<!doctype html><html><body>
          <main id="conversation">
            <article class="message-row self" data-message-id="acct~dot~Msg~u1"><div class="message-body" data-message-id="acct~dot~Msg~u1">Check release</div></article>
            <article class="message-row" data-message-id="acct~dot~Msg~obs1">
              <div class="message-body" data-message-id="acct~dot~Msg~obs1">
                <p>Grammarly 不可用。这次是本地校对后正式上线，还是等我的 Grammarly 账号？</p>
                <div id="opts">
                  <button type="button">本地校对后正式上线</button>
                  <button type="button">等我的 Grammarly 账号</button>
                </div>
              </div>
            </article>
          </main>
          <div data-composer-root><div data-composer-input><div data-composer-markdown contenteditable="true" role="textbox" aria-label="Message"></div></div></div>
        </body></html>`,
      });
    });
    const page = await context.newPage();
    await page.addInitScript(() => {
      window.__sentMessages = [];
      window.__msgListeners = [];
      window.chrome = {
        runtime: {
          id: 'test-ext-id',
          async sendMessage(msg) {
            window.__sentMessages.push(msg);
            if (msg?.type === 'DECISION_CARD_OBSERVED') {
              return { ok: true, handled: true, decisionHandled: true };
            }
            return { ok: true };
          },
          onMessage: {
            addListener(fn) {
              window.__msgListeners.push(fn);
            },
          },
        },
      };
      window.__agentContinueClassifyDialog = () => ({ safe: true, kind: 'none', evidence: [], confidence: 1 });
    });
    await page.goto(dotUrl);
    await page.addScriptTag({ content: contentSource });

    await page.evaluate(() => {
      for (const fn of window.__msgListeners) fn({ type: 'SCAN_DIALOG_CONTEXT', reset: false }, {}, () => {});
    });
    await page.waitForFunction(() => window.__sentMessages.some(m => m?.type === 'DECISION_CARD_OBSERVED'));

    const sentFirst = await page.evaluate(() => window.__sentMessages);
    const decMsgs = sentFirst.filter(m => m.type === 'DECISION_CARD_OBSERVED');
    assert.equal(decMsgs.length, 1);
    assert.match(decMsgs[0].fingerprint, /^[0-9a-f]{8}$/);
    assert.equal(decMsgs[0].requestType, 'release-decision');
    assert.equal(decMsgs[0].optionCount, 2);
    assert.equal(JSON.stringify(decMsgs[0]).includes('Grammarly'), false);

    // Repeat scan while unchanged -> MUST NOT duplicate DECISION_CARD_OBSERVED or fire AGENT_ACTIVITY_OBSERVED
    await page.evaluate(() => {
      for (const fn of window.__msgListeners) fn({ type: 'SCAN_DIALOG_CONTEXT', reset: false }, {}, () => {});
    });
    await page.waitForTimeout(150);
    const sentUnchanged = await page.evaluate(() => window.__sentMessages);
    assert.equal(sentUnchanged.filter(m => m.type === 'DECISION_CARD_OBSERVED').length, 1);
    assert.equal(sentUnchanged.filter(m => m.type === 'AGENT_ACTIVITY_OBSERVED').length, 0);

    // Now dismiss card + start streaming + advance assistant reply
    await page.evaluate(() => {
      document.getElementById('opts')?.remove();
      const body = document.querySelector('[data-message-id="acct~dot~Msg~obs1"] .message-body');
      const extra = document.createElement('p');
      extra.textContent = '已执行本地校对，正在继续输出后续报告内容…';
      body.appendChild(extra);
      const typing = document.createElement('span');
      typing.className = 'typing-indicator';
      typing.textContent = '...';
      body.appendChild(typing);
      for (const fn of window.__msgListeners) fn({ type: 'SCAN_DIALOG_CONTEXT', reset: false }, {}, () => {});
    });
    await page.waitForFunction(() => window.__sentMessages.some(m => m?.type === 'AGENT_ACTIVITY_OBSERVED'));

    const actMsgs = await page.evaluate(() => window.__sentMessages.filter(m => m.type === 'AGENT_ACTIVITY_OBSERVED'));
    assert.equal(actMsgs.length, 1);
    assert.equal(actMsgs[0].fingerprint, decMsgs[0].fingerprint);
    assert.equal(actMsgs[0].cardDismissed, true);
    assert.equal(actMsgs[0].agentStreaming, true);
    assert.ok(actMsgs[0].assistantTextLen > 40);
  } finally {
    await browser.close();
  }
});

let bgImportSeq = 0;
function makeEventSource() {
  const listeners = [];
  return {
    listeners,
    addListener(fn) { listeners.push(fn); },
    async emit(...args) {
      for (const fn of listeners) await fn(...args);
    },
  };
}

async function createBackgroundHarness(seed = {}) {
  const targetUrl = seed.url || dotUrl;
  const state = {
    session: copy(seed.session || {}),
    local: copy(seed.local || {}),
    alarms: new Map(),
    tab: { id: 17, url: targetUrl, title: 'Dot Session', autoDiscardable: true, ...(seed.tab || {}) },
    injections: [],
    badgeTexts: [],
    badgeColors: [],
  };
  const area = name => ({
    async get(key) {
      return Object.fromEntries((Array.isArray(key) ? key : [key]).map(k => [k, copy(state[name][k])]));
    },
    async set(value) { Object.assign(state[name], copy(value)); },
    async remove(key) {
      for (const k of (Array.isArray(key) ? key : [key])) delete state[name][k];
    },
  });
  const alarmsOnAlarm = makeEventSource();
  const runtimeOnMessage = makeEventSource();
  const chrome = {
    storage: { session: area('session'), local: area('local') },
    action: {
      async setBadgeText(arg) { state.badgeTexts.push(arg?.text); },
      async setBadgeBackgroundColor(arg) { state.badgeColors.push(arg?.color); },
      async setTitle() {},
    },
    permissions: {
      async contains() { return true; },
    },
    alarms: {
      async get(name) { return state.alarms.get(name); },
      async clear(name) { return state.alarms.delete(name); },
      async create(name, value) { state.alarms.set(name, { name, ...value }); },
      onAlarm: alarmsOnAlarm,
    },
    tabs: {
      async query() { return [copy(state.tab)]; },
      async get(id) { if (id !== state.tab.id) throw new Error('Missing tab'); return copy(state.tab); },
      async sendMessage() { return { ok: true }; },
      async update(id, update) { Object.assign(state.tab, update); return copy(state.tab); },
      onRemoved: makeEventSource(),
      onUpdated: makeEventSource(),
    },
    scripting: {
      async executeScript(req) {
        state.injections.push(req);
        const result = await h.pageResult(req.args[0]);
        return [{ frameId: 0, documentId: 'doc-1', result }];
      },
    },
    runtime: {
      id: 'ext-decision-test',
      getURL: p => 'chrome-extension://ext-decision-test/' + p,
      onMessage: runtimeOnMessage,
    },
    commands: { onCommand: makeEventSource() },
  };
  const h = {
    state,
    chrome,
    pageResult: async args => ({
      status: args.mode === 'check' ? 'ready' : 'sent',
      message: 'mock ok',
      identity: 'acct~dot~Session1',
    }),
    message(message, sender = { id: 'ext-decision-test', url: 'chrome-extension://ext-decision-test/popup.html' }) {
      return new Promise(resolve => runtimeOnMessage.listeners[0](message, sender, resolve));
    },
    contentSender() {
      return { id: 'ext-decision-test', frameId: 0, documentId: 'doc-1', tab: copy(state.tab), url: state.tab.url };
    },
  };
  globalThis.chrome = chrome;
  await setLanguage('zh_CN');
  await import(pathToFileURL(path.join(root, 'background.js')).href + `?decisionTest=${++bgImportSeq}`);
  await h.message({ type: 'GET_STATE' });
  return h;
}

test('background closed-loop recovery success via AGENT_ACTIVITY_OBSERVED', async () => {
  const h = await createBackgroundHarness();
  const startReply = await h.message({
    type: 'START',
    tabId: 17,
    targetUrl: dotUrl,
    config: {
      intervalMinutes: 15,
      prompt: 'Continue.',
      taskId: 'task-recovery-ok',
      decisionPolicy: {
        ...DEFAULT_DECISION_POLICY,
        enabled: true,
        allowLocalFallback: true,
        releasePolicy: 'ask',
      },
    },
  });
  assert.equal(startReply.ok, true);
  assert.equal(startReply.job.taskId, 'task-recovery-ok');
  assert.equal(startReply.job.agentStatus.state, 'idle');

  const fp = 'deadbeef';
  h.pageResult = async args => {
    if (args.mode === 'check') {
      return {
        status: 'busy',
        diagnosticCode: 'decision-policy-acted',
        surface: 'assistant-turn',
        requestType: 'fallback-tool',
        policyOutcome: 'matched-click',
        decisionFingerprint: fp,
        optionCount: 2,
        assistantToken: 'acct~dot~Msg~1',
        assistantTextLen: 120,
        evidenceFlags: ['decision-card', 'policy-matched'],
        message: '已按决策策略自动选择低风险选项，等待 Agent 恢复推进。',
      };
    }
    return { status: 'ready', message: 'mock' };
  };

  const obsReply = await h.message(
    { type: 'DECISION_CARD_OBSERVED', fingerprint: fp, requestType: 'fallback-tool', optionCount: 2 },
    h.contentSender(),
  );
  assert.equal(obsReply.ok, true);
  assert.equal(obsReply.handled, true);
  assert.equal(obsReply.decisionHandled, true);

  const afterClick = (await h.message({ type: 'GET_STATE' })).job;
  assert.equal(afterClick.agentStatus.state, 'verifying-recovery');
  assert.equal(afterClick.agentStatus.policyOutcome, 'matched-click');
  assert.equal(afterClick.agentStatus.decisionFingerprint, fp);
  assert.equal(h.state.alarms.has('ac-decision-recovery-verify'), true);

  const logsAfterClick = h.state.local.logs || [];
  assert.deepEqual(
    logsAfterClick.slice(-3).map(l => l.event),
    ['decision-detected', 'policy-matched', 'action-executed'],
  );
  assert.equal(logsAfterClick.at(-1).diagnostic.taskId, 'task-recovery-ok');
  assert.equal(logsAfterClick.at(-1).diagnostic.decisionFingerprint, fp);

  // Now simulate AGENT_ACTIVITY_OBSERVED confirming dismissal + streaming + text advance
  const actReply = await h.message({
    type: 'AGENT_ACTIVITY_OBSERVED',
    fingerprint: fp,
    cardDismissed: true,
    agentStreaming: true,
    assistantToken: 'acct~dot~Msg~2',
    assistantTextLen: 260,
  }, h.contentSender());
  assert.equal(actReply.ok, true);

  const afterRecovery = (await h.message({ type: 'GET_STATE' })).job;
  assert.equal(afterRecovery.agentStatus.state, 'working');
  assert.equal(afterRecovery.needsAttention, false);
  assert.equal(h.state.alarms.has('ac-decision-recovery-verify'), false);

  const logsAfterRecovery = h.state.local.logs || [];
  assert.deepEqual(
    logsAfterRecovery.slice(-3).map(l => l.event),
    ['decision-dismissed', 'agent-resumed', 'progress-observed'],
  );
});

test('background closed-loop recovery alarm transitions to still-blocked and badge ! when card stays open', async () => {
  const h = await createBackgroundHarness();
  await h.message({
    type: 'START',
    tabId: 17,
    targetUrl: dotUrl,
    config: {
      intervalMinutes: 15,
      prompt: 'Continue.',
      taskId: 'task-still-blocked',
      decisionPolicy: {
        ...DEFAULT_DECISION_POLICY,
        enabled: true,
        allowLocalFallback: true,
      },
    },
  });

  const fp = 'cafe1234';
  h.pageResult = async args => {
    if (args.mode === 'verify-recovery') {
      return {
        status: 'ready',
        diagnosticCode: 'recovery-probe',
        cardDismissed: false,
        agentResumed: false,
        progressObserved: false,
        assistantToken: 'acct~dot~Msg~1',
        assistantTextLen: 80,
      };
    }
    return {
      status: 'busy',
      diagnosticCode: 'decision-policy-acted',
      surface: 'assistant-turn',
      requestType: 'fallback-tool',
      policyOutcome: 'matched-click',
      decisionFingerprint: fp,
      optionCount: 2,
      assistantToken: 'acct~dot~Msg~1',
      assistantTextLen: 80,
      evidenceFlags: ['decision-card', 'policy-matched'],
      message: '已按决策策略自动选择低风险选项，等待 Agent 恢复推进。',
    };
  };

  await h.message(
    { type: 'DECISION_CARD_OBSERVED', fingerprint: fp, requestType: 'fallback-tool', optionCount: 2 },
    h.contentSender(),
  );
  assert.equal(h.state.alarms.has('ac-decision-recovery-verify'), true);

  // Step 1 (+10s alarm): still unrecovered -> moves to step 2 and re-arms alarm
  await h.chrome.alarms.onAlarm.emit({ name: 'ac-decision-recovery-verify' });
  const step1Job = (await h.message({ type: 'GET_STATE' })).job;
  assert.equal(step1Job.agentStatus.state, 'verifying-recovery');
  assert.equal(step1Job.agentStatus.recoveryStep, 2);
  assert.equal(h.state.alarms.has('ac-decision-recovery-verify'), true);

  // Step 2 (+25s max alarm): still unrecovered -> marks still-blocked, needsAttention=true, badge '!'
  await h.chrome.alarms.onAlarm.emit({ name: 'ac-decision-recovery-verify' });
  const finalJob = (await h.message({ type: 'GET_STATE' })).job;
  assert.equal(finalJob.agentStatus.state, 'still-blocked');
  assert.equal(finalJob.agentStatus.policyOutcome, 'still-blocked');
  assert.equal(finalJob.needsAttention, true);
  assert.equal(h.state.badgeTexts.at(-1), '!');
  assert.equal(h.state.alarms.has('ac-decision-recovery-verify'), false);

  const stillLog = (h.state.local.logs || []).at(-1);
  assert.equal(stillLog.event, 'action-executed-but-still-blocked');
  assert.equal(stillLog.diagnostic.code, 'decision-still-blocked');
  assert.equal(stillLog.diagnostic.policyOutcome, 'still-blocked');
  assert.equal(stillLog.diagnostic.decisionFingerprint, fp);
});

test('activity-export sanitizes Layer-3 events/fields and strips raw labels and malformed identifiers', () => {
  const now = 1_760_000_000_000;
  const exported = buildActivityExport({
    now,
    includeTimestamps: false,
    logs: [
      {
        at: now - 5000,
        event: 'decision-detected',
        message: 'RAW SHOULD BE STRIPPED',
        diagnostic: {
          code: 'decision-required',
          requestType: 'release-decision',
          policyOutcome: 'blocked-release-bundled',
          taskId: 'proj.alpha-42',
          decisionFingerprint: '0a1b2c3d',
          optionCount: 2,
          evidence: ['decision-card', 'bogus-flag'],
          rawOptionLabel: 'LEAKED_LABEL',
          prompt: 'LEAKED_PROMPT',
        },
      },
      {
        at: now - 3000,
        event: 'action-executed',
        message: 'Executed',
        diagnostic: {
          code: 'action-executed',
          requestType: 'fallback-tool',
          policyOutcome: 'matched-click',
          taskId: 'invalid space id!',
          decisionFingerprint: 'not-hex',
          optionCount: 99,
          evidence: ['decision-card', 'policy-matched'],
        },
      },
      {
        at: now - 1000,
        event: 'action-executed-but-still-blocked',
        message: 'Still blocked',
        diagnostic: {
          code: 'decision-still-blocked',
          requestType: 'fallback-tool',
          policyOutcome: 'still-blocked',
          taskId: 'proj.alpha-42',
          decisionFingerprint: 'deadbeef',
          optionCount: 2,
          evidence: ['decision-card', 'still-blocked'],
        },
      },
      {
        at: now - 500,
        event: 'unknown-bogus-event',
        message: 'Should be dropped',
      },
    ],
  });

  assert.equal(exported.logs.length, 3);
  const serialized = JSON.stringify(exported);
  assert.equal(serialized.includes('LEAKED_LABEL'), false);
  assert.equal(serialized.includes('LEAKED_PROMPT'), false);
  assert.equal(serialized.includes('RAW SHOULD BE STRIPPED'), false);
  assert.equal(serialized.includes('bogus-flag'), false);
  assert.equal(serialized.includes('invalid space id!'), false);

  assert.equal(exported.logs[0].event, 'decision-detected');
  assert.equal(exported.logs[0].diagnostic.requestType, 'release-decision');
  assert.equal(exported.logs[0].diagnostic.policyOutcome, 'blocked-release-bundled');
  assert.equal(exported.logs[0].diagnostic.taskId, 'proj.alpha-42');
  assert.equal(exported.logs[0].diagnostic.decisionFingerprint, '0a1b2c3d');
  assert.equal(exported.logs[0].diagnostic.optionCount, 2);
  assert.deepEqual(exported.logs[0].diagnostic.evidence, ['decision-card']);

  // Malformed values stripped while valid fixed enums preserved
  assert.equal(exported.logs[1].diagnostic.taskId, undefined);
  assert.equal(exported.logs[1].diagnostic.decisionFingerprint, undefined);
  assert.equal(exported.logs[1].diagnostic.optionCount, undefined);

  assert.equal(exported.logs[2].event, 'action-executed-but-still-blocked');
  assert.equal(exported.logs[2].diagnostic.policyOutcome, 'still-blocked');
});

test('background pauseLocked converges in bounded writes when storage.set takes >= 5ms', async () => {
  const h = await createBackgroundHarness();
  const startReply = await h.message({
    type: 'START',
    tabId: 17,
    targetUrl: dotUrl,
    config: { intervalMinutes: 20, prompt: 'Continue.' },
  });
  assert.equal(startReply.ok, true);

  const sendReply = await h.message({ type: 'SEND_NOW' });
  assert.equal(sendReply.ok, true);
  assert.equal(sendReply.job.agentStatus.state, 'working');

  const originalSessionSet = h.chrome.storage.session.set.bind(h.chrome.storage.session);
  let sessionSetCalls = 0;
  h.chrome.storage.session.set = async value => {
    sessionSetCalls += 1;
    await new Promise(resolve => setTimeout(resolve, 8));
    return originalSessionSet(value);
  };

  let timer;
  const startedAt = Date.now();
  const pauseRes = await Promise.race([
    h.message({ type: 'PAUSE' }),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('PAUSE hung due to non-converging persistPaused loop')), 2000);
    }),
  ]).finally(() => clearTimeout(timer));
  const elapsedMs = Date.now() - startedAt;

  assert.equal(pauseRes.ok, true);
  assert.equal(pauseRes.job.enabled, false);
  assert.equal(pauseRes.job.agentStatus.state, 'idle');
  assert.ok(sessionSetCalls >= 1 && sessionSetCalls <= 2, `Expected <= 2 session.set writes on PAUSE, got ${sessionSetCalls}`);
  assert.ok(elapsedMs < 1000, `Expected PAUSE to finish in < 1000ms, took ${elapsedMs}ms`);
});
