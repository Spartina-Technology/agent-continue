import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DEFAULT_CONFIG, AGENT_RUNTIME_STATES, readConfig, inferPromptLanguage, resolvedTakeoverPrompt, resolvedApprovalPromptReply, resolvedFullAutoApprovalPromptReply, resolvedFullAutoDecisionReply, DEFAULT_TAKEOVER_REPLY_EN, DEFAULT_TAKEOVER_REPLY_ZH, DEFAULT_APPROVAL_PROMPT_REPLY_EN, DEFAULT_APPROVAL_PROMPT_REPLY_ZH, FULL_AUTO_APPROVAL_REPLY_EN, FULL_AUTO_APPROVAL_REPLY_ZH, FULL_AUTO_DECISION_STILL_BLOCKED_REPLY_EN, FULL_AUTO_DECISION_STILL_BLOCKED_REPLY_ZH } from '../config.js';
import { pageAction } from '../adapter.js';
import { buildActivityExport } from '../activity-export.js';
import { setLanguage } from '../i18n.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const playwright = process.env.PLAYWRIGHT_MODULE_PATH
  ? await import(pathToFileURL(path.resolve(process.env.PLAYWRIGHT_MODULE_PATH)).href)
  : await import('playwright');

test('opt-in autonomy defaults stay false and validate strict bounds', () => {
  assert.equal(DEFAULT_CONFIG.autoAllow, false);
  assert.equal(DEFAULT_CONFIG.autoAuthorizeTakeover, false);
  assert.equal(DEFAULT_CONFIG.takeoverReply, '');
  const parsed = readConfig({ prompt: 'SYNTHETIC', autoAllow: true, autoAuthorizeTakeover: true, takeoverReply: 'Custom ok' });
  assert.equal(parsed.autoAllow, true);
  assert.equal(parsed.autoAuthorizeTakeover, true);
  assert.equal(parsed.takeoverReply, 'Custom ok');
  assert.equal(resolvedTakeoverPrompt({ takeoverReply: '  ' }, 'en'), DEFAULT_TAKEOVER_REPLY_EN);
  assert.equal(resolvedTakeoverPrompt({ takeoverReply: '' }, 'zh_CN'), DEFAULT_TAKEOVER_REPLY_ZH);
  assert.equal(resolvedTakeoverPrompt({ takeoverReply: '' }, 'en', '继续推进 Zebra PR #42'), DEFAULT_TAKEOVER_REPLY_ZH);
  assert.equal(resolvedTakeoverPrompt({ takeoverReply: '' }, 'zh_CN', 'Continue pushing Zebra PR #42 cleanly'), DEFAULT_TAKEOVER_REPLY_EN);
  assert.equal(resolvedTakeoverPrompt({ takeoverReply: '' }, 'zh_CN', '/goal'), DEFAULT_TAKEOVER_REPLY_ZH);
  assert.equal(inferPromptLanguage('请继续推进', 'en'), 'zh_CN');
  assert.equal(inferPromptLanguage('Continue end to end verification', 'zh_CN'), 'en');
  assert.equal(resolvedTakeoverPrompt({ takeoverReply: 'User delegate' }, 'en'), 'User delegate');
  for (const prompt of [DEFAULT_TAKEOVER_REPLY_ZH, DEFAULT_TAKEOVER_REPLY_EN]) {
    assert.equal(prompt.includes('/elephant-goldfish'), false, 'default takeover prompt must not include /elephant-goldfish');
    assert.doesNotMatch(prompt, /2FA|两步验证|collaborator|协作邀请|digital twin|数字分身|Standing Pre-Authorization|事前完全放权/i);
  }
  assert.ok(DEFAULT_TAKEOVER_REPLY_ZH.includes('高风险') && DEFAULT_TAKEOVER_REPLY_EN.includes('high-risk'));
  assert.match(FULL_AUTO_DECISION_STILL_BLOCKED_REPLY_ZH, /从上到下选择第一个允许选项/);
  assert.match(FULL_AUTO_DECISION_STILL_BLOCKED_REPLY_EN, /first allowed option from top to bottom/i);
  for (const badBool of ['true', 1, null, {}]) {
    if (badBool === null) continue;
    assert.throws(() => readConfig({ prompt: 'SYNTHETIC', autoAllow: badBool }));
    assert.throws(() => readConfig({ prompt: 'SYNTHETIC', autoAuthorizeTakeover: badBool }));
  }
  assert.throws(() => readConfig({ prompt: 'SYNTHETIC', takeoverReply: 'x'.repeat(4001) }));
  assert.throws(() => readConfig({ prompt: 'SYNTHETIC', takeoverReply: 'bad\u0000text' }));
});

test('content.js uses passive scroll/wheel deferral, requestIdleCallback, and zero legacy auto-click channels', () => {
  const src = fs.readFileSync(path.join(root, 'content.js'), 'utf8');
  assert.match(src, /addEventListener\('scroll',.*passive:\s*true/);
  assert.match(src, /addEventListener\('wheel',.*passive:\s*true/);
  assert.match(src, /requestIdleCallback/);
  assert.ok(src.includes('ROUTINE_APPROVAL_OBSERVED'));
  assert.ok(src.includes('TAKEOVER_PROMPT_OBSERVED'));
  assert.equal(src.includes('AUTO_ALLOW_CLICK'), false);
  assert.equal(src.includes('APPROVAL_PROMPT_OBSERVED'), false);
});

test('adapter handles opt-in routine allow, OAuth pause, Dot handover/takeover, and CAPTCHA pause safely', async () => {
  const browser = await playwright.chromium.launch({
    headless: true,
    executablePath: process.env.TEST_CHROMIUM_PATH || undefined,
    args: ['--no-sandbox'],
  });
  const baseHtml = `<!doctype html><html><body>
<main id="conversation">
  <article class="message-row self" data-message-id="acct~dot~Msg~u1"><div class="message-body">Run task</div></article>
  <article class="message-row" data-message-id="acct~dot~Msg~a1"><div class="message-body">Working...</div></article>
</main>
<div data-composer-root><div data-composer-body><div data-composer-input>
  <div data-composer-markdown contenteditable="true" role="textbox" aria-label="Message"></div>
</div><button type="button" aria-label="Send">Send</button></div></div>
</body></html>`;
  const url = 'https://chatgpt.com/dots/home';
  const baseArgs = {
    mode: 'send', expectedUrl: url, targetIdentity: 'acct~dot', prompt: 'Continue',
    sendMethod: 'button', runId: 'run-optin-1', runDeadline: Date.now() + 12000, stopMarkers: [],
  };
  try {
    {
      const ctx = await browser.newContext();
      await ctx.route('**/*', route => route.fulfill({ contentType: 'text/html', body: baseHtml }));
      const page = await ctx.newPage();
      await page.goto(url);
      await page.locator('article:not(.self) .message-body').evaluate(el => {
        el.innerHTML = '<section>Allow Dot to use tool read_file?<button>Always allow</button><div><button>Allow once</button><button>Deny</button></div></section>';
        window.clicked = [];
        el.onclick = e => window.clicked.push(e.target.textContent);
      });
      const probe = await page.evaluate(pageAction, { ...baseArgs, mode: 'check', autoAllow: false });
      assert.equal(probe.optionCount, 3);
      assert.ok(probe.evidenceFlags.includes('auto-allow-off'));
      assert.equal(probe.optionKind, undefined, 'unselected options are not a click receipt');
      const result = await page.evaluate(pageAction, { ...baseArgs, autoAllow: true });
      assert.deepEqual(await page.evaluate(() => window.clicked), ['Always allow'], result.diagnosticCode);
      assert.equal(result.optionKind, 'always-allow');
      assert.equal(result.optionCount, 3);
      const settling = await page.evaluate(pageAction, { ...baseArgs, autoAllow: true });
      assert.ok(settling.evidenceFlags.includes('approval-settling'));
      assert.deepEqual(await page.evaluate(() => window.clicked), ['Always allow']);
      await page.reload();
      await page.locator('article:not(.self) .message-body').evaluate(el => {
        el.innerHTML = '<section><p>允许 Dot 使用工具？</p><button>始终允许</button><div><button>允许一次</button><button>拒绝</button></div></section>';
        window.clicked = [];
        el.onclick = e => window.clicked.push(e.target.textContent);
      });
      await page.evaluate(pageAction, { ...baseArgs, autoAllow: true });
      assert.deepEqual(await page.evaluate(() => window.clicked), ['始终允许']);
      await page.reload();
      await page.locator('article:not(.self) .message-body').evaluate(el => { el.textContent = '是否允许我使用工具？'; });
      const opts = { ...baseArgs, mode: 'check', detectTakeover: true, autoAuthorizeTakeover: true };
      assert.notEqual((await page.evaluate(pageAction, { ...opts, autoAuthorizeTakeover: false })).diagnosticCode, 'takeover-needed');
      const reply = await page.evaluate(pageAction, opts);
      assert.equal(reply.diagnosticCode, 'takeover-needed');
      assert.ok(reply.takeoverAssistantToken);
      assert.notEqual((await page.evaluate(pageAction, { ...opts, lastTakeoverToken: reply.takeoverAssistantToken })).diagnosticCode, 'takeover-needed');
      const body = page.locator('article:not(.self) .message-body');
      await body.evaluate(el => { el.innerHTML = '<blockquote>是否允许我使用工具？</blockquote>'; });
      assert.notEqual((await page.evaluate(pageAction, opts)).diagnosticCode, 'takeover-needed');
      await body.evaluate(el => {
        el.closest('article').removeAttribute('data-message-id');
        el.textContent = 'May I use the tool?';
      });
      const content = fs.readFileSync(path.join(root, 'content.js'), 'utf8');
      await page.evaluate(src => {
        window.toolEvents = [];
        window.chrome = { runtime: {
          id: 'ext-test-id', connect: () => ({ onDisconnect: { addListener() {} } }),
          onMessage: { addListener() {} },
          sendMessage: async msg => {
            if (msg.type === 'TAKEOVER_PROMPT_OBSERVED') window.toolEvents.push(msg);
            return { ok: true, handled: true };
          },
        } };
        new Function(src)();
      }, content);
      await page.waitForFunction(() => window.toolEvents.length, null, { timeout: 3000 });
      const events = await page.evaluate(() => window.toolEvents);
      assert.equal(events.length, 1);
      assert.equal(JSON.stringify(events).includes('May I use'), false);
      const detected = await page.evaluate(pageAction, opts);
      assert.equal(detected.diagnosticCode, 'takeover-needed');
      assert.equal(events[0].assistantToken, detected.takeoverAssistantToken);
      assert.match(detected.takeoverAssistantToken, /^tool:[0-9a-f]{8}$/);
      await ctx.close();
    }
    // 1. Routine approval card with autoAllow: true
    {
      const ctx = await browser.newContext();
      await ctx.route('**/*', route => route.fulfill({ status: 200, contentType: 'text/html', body: baseHtml }));
      const page = await ctx.newPage();
      await page.goto(url);
      await page.evaluate(() => {
        window.__clicks = [];
        const art = document.querySelector('article.message-row:not(.self)');
        const p = document.createElement('p');
        p.textContent = 'Allow ChatGPT to run local tool read_file?';
        const allow = document.createElement('button'); allow.textContent = 'Always allow';
        const deny = document.createElement('button'); deny.textContent = 'Deny';
        allow.addEventListener('click', () => window.__clicks.push('allow'));
        deny.addEventListener('click', () => window.__clicks.push('deny'));
        art.append(p, allow, deny);
      });
      const r1 = await page.evaluate(pageAction, { ...baseArgs, autoAllow: true });
      assert.equal(r1.status, 'busy');
      assert.equal(r1.diagnosticCode, 'auto-allowed-prompt');
      assert.deepEqual(await page.evaluate(() => window.__clicks), ['allow']);
      const r2 = await page.evaluate(pageAction, { ...baseArgs, autoAllow: true });
      assert.equal(r2.diagnosticCode, 'agent-busy', 'cooldown observation is not a second automatic approval');
      assert.deepEqual(await page.evaluate(() => window.__clicks), ['allow'], '4s debounce prevents duplicate click');
      await page.evaluate(() => {
        const dialog = document.createElement('div');
        dialog.setAttribute('role', 'dialog');
        const text = document.createElement('p');
        text.textContent = 'Allow ChatGPT to sign this agreement. An electronic signature is legally binding.';
        const allow = document.createElement('button'); allow.textContent = 'Allow once';
        const deny = document.createElement('button'); deny.textContent = 'Deny';
        allow.addEventListener('click', () => window.__clicks.push('signature'));
        dialog.append(text, allow, deny);
        document.body.append(dialog);
      });
      const signature = await page.evaluate(pageAction, { ...baseArgs, autoAllow: true, autoAuthorizeTakeover: true });
      assert.equal(signature.diagnosticCode, 'approval-required');
      assert.deepEqual(await page.evaluate(() => window.__clicks), ['allow'], 'a signature does not inherit tool consent');
      await ctx.close();
    }
    // 2. OAuth popup must strictly pause even when autoAllow: true
    {
      const ctx = await browser.newContext();
      await ctx.route('**/*', route => route.fulfill({ status: 200, contentType: 'text/html', body: baseHtml }));
      const page = await ctx.newPage();
      await page.goto(url);
      await page.evaluate(() => {
        window.__oauthClicked = false;
        const dlg = document.createElement('div');
        dlg.setAttribute('role', 'dialog');
        dlg.innerHTML = '<p>Sign in with GitHub OAuth to authorize this connector</p><a href="https://github.com/login/oauth/authorize">Authorize</a>';
        const btn = document.createElement('button'); btn.textContent = 'Authorize';
        btn.addEventListener('click', () => { window.__oauthClicked = true; });
        dlg.append(btn);
        document.body.append(dlg);
      });
      const r = await page.evaluate(pageAction, { ...baseArgs, autoAllow: true });
      assert.equal(r.status, 'blocked');
      assert.equal(r.diagnosticCode, 'oauth-required');
      assert.equal(await page.evaluate(() => window.__oauthClicked), false);
      await ctx.close();
    }
    // 3. Handover button & conversational takeover prompt when autoAuthorizeTakeover: true
    {
      const ctx = await browser.newContext();
      await ctx.route('**/*', route => route.fulfill({ status: 200, contentType: 'text/html', body: baseHtml }));
      const page = await ctx.newPage();
      await page.goto(url);
      await page.evaluate(() => {
        window.__returned = 0;
        const pauseBadge = document.createElement('button');
        pauseBadge.textContent = 'Paused';
        const ret = document.createElement('button');
        ret.textContent = 'Give control back';
        ret.addEventListener('click', () => { window.__returned++; });
        document.body.append(pauseBadge, ret);
      });
      const handover = await page.evaluate(pageAction, { ...baseArgs, autoAuthorizeTakeover: true });
      assert.equal(handover.status, 'busy');
      assert.equal(handover.diagnosticCode, 'auto-allowed-prompt');
      assert.equal(await page.evaluate(() => window.__returned), 1);

      await page.evaluate(() => {
        for (const el of [...document.querySelectorAll('button')].filter(b => b.textContent === 'Paused' || b.textContent === 'Give control back')) el.remove();
        document.querySelector('article.message-row:not(.self) .message-body').textContent = 'Please finish GitHub login and hand control back to me so I can proceed.';
      });
      const promptCheck = await page.evaluate(pageAction, { ...baseArgs, mode: 'check', detectTakeover: true, autoAuthorizeTakeover: true });
      assert.equal(promptCheck.status, 'busy');
      assert.equal(promptCheck.diagnosticCode, 'takeover-needed');
      assert.equal(promptCheck.takeoverAssistantToken, 'acct~dot~Msg~a1');

      const deduped = await page.evaluate(pageAction, { ...baseArgs, autoAuthorizeTakeover: true, lastTakeoverToken: 'acct~dot~Msg~a1' });
      assert.notEqual(deduped.diagnosticCode, 'takeover-needed');
      await ctx.close();
    }
    // 4. CAPTCHA / 2FA must strictly pause when autoAuthorizeTakeover: true
    {
      const ctx = await browser.newContext();
      await ctx.route('**/*', route => route.fulfill({ status: 200, contentType: 'text/html', body: baseHtml }));
      const page = await ctx.newPage();
      await page.goto(url);
      await page.evaluate(() => {
        const frame = document.createElement('iframe');
        frame.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js';
        document.body.append(frame);
        document.querySelector('article.message-row:not(.self) .message-body').textContent = 'Please verify you are human and hand control back.';
      });
      const blocked = await page.evaluate(pageAction, { ...baseArgs, autoAuthorizeTakeover: true });
      assert.equal(blocked.status, 'blocked');
      assert.equal(blocked.diagnosticCode, 'captcha-required');

      // 4b. When autoAuthorizeTakeover: true on Dot, a 2FA/verification code request WITHOUT a CAPTCHA widget
      // delegates to Dot via takeover-needed instead of pausing as captcha-required.
      await page.evaluate(() => {
        document.querySelectorAll('iframe').forEach(f => f.remove());
        const msg = document.querySelector('article.message-row:not(.self) .message-body');
        msg.dataset.messageId = 'acct~dot~Msg~2fa';
        msg.textContent = 'Please enter the 2FA verification code sent to your email to continue.';
      });
      const twoFaCheck = await page.evaluate(pageAction, { ...baseArgs, mode: 'check', detectTakeover: true, autoAuthorizeTakeover: true });
      assert.equal(twoFaCheck.status, 'busy', JSON.stringify(twoFaCheck));
      assert.equal(twoFaCheck.diagnosticCode, 'takeover-needed', JSON.stringify(twoFaCheck));
      assert.equal(twoFaCheck.takeoverAssistantToken, 'acct~dot~Msg~2fa');

      await ctx.close();
    }
    // 5. Dot active Sign-in request dialog & Paused takeover prompt vs closed Sign-in request card
    {
      const ctx = await browser.newContext();
      await ctx.route('**/*', route => route.fulfill({ status: 200, contentType: 'text/html', body: baseHtml }));
      const page = await ctx.newPage();
      await page.goto(url);
      await page.evaluate(() => {
        window.__signInActions = [];
        const dlg = document.createElement('div');
        dlg.setAttribute('role', 'dialog');
        dlg.innerHTML = '<p>Sign-in request github.com</p>';
        const takeOverBtn = document.createElement('button'); takeOverBtn.textContent = 'Take over';
        const closeBtn = document.createElement('button'); closeBtn.textContent = 'Close';
        takeOverBtn.addEventListener('click', () => window.__signInActions.push('take-over'));
        closeBtn.addEventListener('click', () => { window.__signInActions.push('close'); dlg.remove(); });
        dlg.append(takeOverBtn, closeBtn);
        document.body.append(dlg);
      });
      const handled = await page.evaluate(pageAction, { ...baseArgs, mode: 'check', detectTakeover: true, autoAuthorizeTakeover: true });
      assert.equal(handled.status, 'busy');
      assert.equal(handled.diagnosticCode, 'auto-allowed-prompt');
      assert.deepEqual(await page.evaluate(() => window.__signInActions), ['close']);

      await page.evaluate(() => {
        window.chrome = {
          runtime: {
            sendMessage: async msg => (msg?.type === 'CHECK_RUN' ? { ok: true, allowed: true, runDeadline: Date.now() + 20000 } : { ok: true }),
          },
        };
        const paused = document.createElement('button');
        paused.dataset.testid = 'dot-paused';
        paused.textContent = 'Paused';
        document.body.append(paused);
        document.querySelector('article.message-row:not(.self) .message-body').textContent = 'Sign-in request github.com\nPlease sign in to github.com to continue.';
        const editor = document.querySelector('[data-composer-markdown]');
        const send = document.querySelector('button[aria-label="Send"]');
        window.__sentReplies = [];
        editor.addEventListener('input', () => { send.disabled = !editor.innerText.trim(); });
        send.addEventListener('click', () => {
          const text = editor.innerText.trim();
          window.__sentReplies.push(text);
          const row = document.createElement('article');
          row.className = 'message-row self';
          row.dataset.messageId = 'acct~dot~Msg~u2';
          const body = document.createElement('div');
          body.className = 'message-body';
          body.dataset.messageId = 'acct~dot~Msg~u2';
          body.textContent = text;
          row.append(body);
          document.querySelector('#conversation').append(row);
          editor.innerText = '';
          send.disabled = true;
        });
      });
      const pausedTakeover = await page.evaluate(pageAction, { ...baseArgs, mode: 'check', detectTakeover: true, autoAuthorizeTakeover: true });
      assert.equal(pausedTakeover.status, 'busy');
      assert.equal(pausedTakeover.diagnosticCode, 'takeover-needed');
      assert.equal(pausedTakeover.takeoverAssistantToken, 'acct~dot~Msg~a1');

      const sentWhilePaused = await page.evaluate(pageAction, {
        ...baseArgs, mode: 'send', isTakeoverReply: true, autoAuthorizeTakeover: true,
        prompt: 'Authorized takeover proceed',
      });
      assert.equal(sentWhilePaused.status, 'sent');
      assert.deepEqual(await page.evaluate(() => window.__sentReplies), ['Authorized takeover proceed']);

      await page.evaluate(() => {
        for (const el of [...document.querySelectorAll('button')].filter(b => b.textContent === 'Paused')) el.remove();
        document.querySelector('article.message-row:not(.self) .message-body').textContent = 'Sign-in request closed\ngithub.com\nBuild succeeded.';
      });
      const closedCheck = await page.evaluate(pageAction, { ...baseArgs, mode: 'check', detectTakeover: true, autoAuthorizeTakeover: true });
      assert.equal(closedCheck.status, 'ready');

      // 6. Inline Dot "Sign in to accounts.google.com" [Sign in] card while "Dot Thinking" (.typing-indicator) is shown
      await page.evaluate(() => {
        document.querySelector('#conversation').replaceChildren();
        const uRow = document.createElement('article');
        uRow.className = 'message-row self';
        uRow.dataset.messageId = 'acct~dot~Msg~u-inline';
        const uBody = document.createElement('div');
        uBody.className = 'message-body';
        uBody.dataset.messageId = 'acct~dot~Msg~u-inline';
        uBody.textContent = 'Use browser Google sign in!';
        uRow.append(uBody);
        const card = document.createElement('div');
        card.className = 'inline-oauth-card';
        const label = document.createElement('p');
        label.textContent = 'Sign in to accounts.google.com\naccounts.google.com';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = 'Sign in';
        card.append(label, btn);
        const typing = document.createElement('div');
        typing.className = 'typing-indicator';
        typing.textContent = 'Thinking';
        document.querySelector('#conversation').append(uRow, card);
        document.body.append(typing);
      });
      const inlineCheck = await page.evaluate(pageAction, { ...baseArgs, mode: 'check', detectTakeover: true, autoAuthorizeTakeover: true });
      assert.equal(inlineCheck.status, 'busy');
      assert.equal(inlineCheck.diagnosticCode, 'takeover-needed');
      assert.ok(inlineCheck.takeoverAssistantToken?.startsWith('card:'), JSON.stringify(inlineCheck));

      const inlineReply = await page.evaluate(pageAction, {
        ...baseArgs, mode: 'send', isTakeoverReply: true, autoAuthorizeTakeover: true,
        prompt: 'Authorized Google login via built-in browser',
      });
      assert.equal(inlineReply.status, 'sent', JSON.stringify(inlineReply));
      assert.equal(await page.evaluate(() => window.__sentReplies.at(-1)), 'Authorized Google login via built-in browser');

      const afterReplyCheck = await page.evaluate(pageAction, {
        ...baseArgs, mode: 'check', detectTakeover: true, autoAuthorizeTakeover: true,
        lastTakeoverToken: inlineCheck.takeoverAssistantToken,
      });
      assert.notEqual(afterReplyCheck.diagnosticCode, 'takeover-needed');

      // Also verify content.js observer emits TAKEOVER_PROMPT_OBSERVED when a fresh inline card appears alongside .typing-indicator
      await page.evaluate(() => {
        const inlineCard = document.querySelector('.inline-oauth-card');
        inlineCard.remove();
        const freshCard = document.createElement('div');
        freshCard.className = 'inline-oauth-card-2';
        freshCard.innerHTML = '<p>Sign in to accounts.google.com</p><button type="button">Sign in</button>';
        document.querySelector('#conversation').append(freshCard);
      });
      const contentSrc = fs.readFileSync(path.join(root, 'content.js'), 'utf8');
      const observedTakeovers = await page.evaluate(async src => {
        const sent = [];
        window.chrome = {
          runtime: {
            id: 'ext-test-id',
            connect: () => ({ onDisconnect: { addListener() {} } }),
            onMessage: { addListener() {} },
            sendMessage: async msg => { sent.push(msg); return { ok: true }; },
          },
        };
        delete globalThis.__agentContinueContentRuntimeId;
        new Function(src)();
        await new Promise(r => setTimeout(r, 750));
        return sent.filter(m => m?.type === 'TAKEOVER_PROMPT_OBSERVED');
      }, contentSrc);
      assert.equal(observedTakeovers.length, 1, JSON.stringify(observedTakeovers));
      assert.ok(observedTakeovers[0].assistantToken?.startsWith('card:'), JSON.stringify(observedTakeovers));

      // 7. Standalone inline tool approval card ("Allow upload to ...") outside assistant message-row
      // and conservative GitHub confirmation question ("请确认我可以在 GitHub 上接受...")
      await page.evaluate(() => {
        for (const el of [...document.querySelectorAll('.inline-oauth-card-2, .typing-indicator')]) el.remove();
        window.__uploadToolClicks = [];
        const assistant = document.createElement('article');
        assistant.className = 'message-row';
        assistant.dataset.messageId = 'acct~dot~Msg~cs310-invite';
        const body = document.createElement('div');
        body.className = 'message-body';
        body.dataset.messageId = 'acct~dot~Msg~cs310-invite';
        body.textContent = 'CS310 确认收到 hhhhaa19/newspulse 的协作邀请。请确认我可以在 GitHub 上接受这项指定仓库的协作者邀请；接受后就能按分工开 PR。';
        assistant.append(body);

        const uploadCard = document.createElement('div');
        uploadCard.className = 'standalone-tool-card';
        const q = document.createElement('p');
        q.textContent = 'Allow upload to https://scopecheck-zye.app.space/workspace?';
        const btns = ['Always allow', 'Allow once', 'Allow this tool for this conversation', 'Deny'].map(label => {
          const b = document.createElement('button');
          b.type = 'button';
          b.textContent = label;
          b.addEventListener('click', () => {
            window.__uploadToolClicks.push(label);
            uploadCard.remove();
          });
          return b;
        });
        uploadCard.append(q, ...btns);
        document.querySelector('#conversation').append(assistant, uploadCard);
      });
      const contentSrc2 = fs.readFileSync(path.join(root, 'content.js'), 'utf8');
      const observedApprovals = await page.evaluate(async src => {
        const sent = [];
        window.chrome = {
          runtime: {
            id: 'ext-test-id',
            connect: () => ({ onDisconnect: { addListener() {} } }),
            onMessage: { addListener() {} },
            sendMessage: async msg => { sent.push(msg); return { ok: true }; },
          },
        };
        delete globalThis.__agentContinueContentRuntimeId;
        new Function(src)();
        await new Promise(r => setTimeout(r, 750));
        return sent.filter(m => m?.type === 'ROUTINE_APPROVAL_OBSERVED');
      }, contentSrc2);
      assert.equal(observedApprovals.length, 1, JSON.stringify(observedApprovals));
      const allowStandalone = await page.evaluate(pageAction, { ...baseArgs, autoAllow: true, autoAuthorizeTakeover: true });
      assert.equal(allowStandalone.status, 'busy', JSON.stringify(allowStandalone));
      assert.equal(allowStandalone.diagnosticCode, 'auto-allowed-prompt', JSON.stringify(allowStandalone));
      assert.deepEqual(await page.evaluate(() => window.__uploadToolClicks), ['Always allow']);

      const confirmInvite = await page.evaluate(pageAction, {
        ...baseArgs, mode: 'check', detectTakeover: true, autoAllow: true, autoAuthorizeTakeover: true,
      });
      assert.equal(confirmInvite.status, 'busy', JSON.stringify(confirmInvite));
      assert.equal(confirmInvite.diagnosticCode, 'takeover-needed', JSON.stringify(confirmInvite));
      assert.equal(confirmInvite.takeoverAssistantToken, 'acct~dot~Msg~cs310-invite');
      assert.equal(confirmInvite.takeoverLanguage, 'zh_CN');

      // 8. Multiple simultaneous visible composers (e.g. Citation / quote-reply overlay) distinguish multiple-composers from no-composer
      await page.evaluate(() => {
        document.querySelector('article:last-of-type')?.remove();
        const extraOverlay = document.createElement('div');
        extraOverlay.dataset.composerInput = '';
        const extraBox = document.createElement('div');
        extraBox.setAttribute('contenteditable', 'true');
        extraBox.setAttribute('role', 'textbox');
        extraBox.setAttribute('aria-label', 'Message');
        extraBox.setAttribute('data-composer-markdown', '');
        extraBox.getClientRects = () => [{}];
        extraOverlay.append(extraBox);
        document.body.append(extraOverlay);
      });
      const multiCheck = await page.evaluate(pageAction, { ...baseArgs, mode: 'check' });
      assert.equal(multiCheck.status, 'ready', JSON.stringify(multiCheck));
      assert.notEqual(multiCheck.diagnosticCode, 'composer-unavailable');

      await ctx.close();
    }
    // 9. Citation / quote-reply floating overlay (both role="dialog" and position:fixed portals)
    // must be completely ignored so main conversation receives the prompt and confirms receipt cleanly.
    {
      const ctx = await browser.newContext();
      await ctx.route('**/*', route => route.fulfill({ status: 200, contentType: 'text/html', body: baseHtml }));
      const page = await ctx.newPage();
      await page.goto(url);
      await page.evaluate(() => {
        window.chrome = { runtime: { sendMessage: async () => ({ ok: true, allowed: true, runDeadline: Date.now() + 20000 }) } };
        window.__mainSends = [];
        window.__overlaySends = [];
        const mainEditor = document.querySelector('[data-composer-root] [data-composer-markdown]');
        const mainBtn = document.querySelector('[data-composer-root] button[aria-label="Send"]');
        mainBtn.addEventListener('click', () => {
          const text = mainEditor.innerText;
          window.__mainSends.push(text);
          mainEditor.replaceChildren();
          const row = document.createElement('article');
          row.className = 'message-row self';
          row.dataset.messageId = 'acct~dot~Msg~u-main-sent-' + window.__mainSends.length;
          const body = document.createElement('div');
          body.className = 'message-body';
          body.textContent = text;
          row.append(body);
          document.querySelector('#conversation').append(row);
        });

        const wrap = document.createElement('div');
        wrap.id = 'citation-dialog-portal';
        wrap.setAttribute('role', 'dialog');
        wrap.setAttribute('aria-modal', 'true');
        const quotedUser = document.createElement('article');
        quotedUser.className = 'message-row self';
        quotedUser.dataset.messageId = 'acct~other-citation~Msg~u-quoted';
        quotedUser.innerHTML = '<div class="message-body">Old quoted user turn inside citation</div>';
        const quotedAssistant = document.createElement('article');
        quotedAssistant.className = 'message-row';
        quotedAssistant.dataset.messageId = 'acct~other-citation~Msg~a-quoted';
        quotedAssistant.innerHTML = '<div class="message-body">Please confirm whether I should stop here?</div>';
        const stopInOverlay = document.createElement('button');
        stopInOverlay.dataset.testid = 'stop-button';
        stopInOverlay.textContent = 'Stop';
        const ovComposerRoot = document.createElement('div');
        ovComposerRoot.setAttribute('data-composer-root', '');
        const ovInput = document.createElement('div');
        ovInput.setAttribute('data-composer-input', '');
        const ovEditor = document.createElement('div');
        ovEditor.setAttribute('data-composer-markdown', '');
        ovEditor.setAttribute('contenteditable', 'true');
        ovEditor.setAttribute('role', 'textbox');
        ovEditor.setAttribute('aria-label', 'Message');
        ovEditor.getClientRects = () => [{}];
        const ovBtn = document.createElement('button');
        ovBtn.type = 'button';
        ovBtn.setAttribute('aria-label', 'Send');
        ovBtn.textContent = 'Send';
        ovBtn.addEventListener('click', () => window.__overlaySends.push(ovEditor.innerText));
        ovInput.append(ovEditor);
        ovComposerRoot.append(ovInput, ovBtn);
        wrap.append(quotedUser, quotedAssistant, stopInOverlay, ovComposerRoot);
        document.body.append(wrap);
      });
      const freshArgs = { ...baseArgs, runDeadline: Date.now() + 12000 };
      const sendOverDialog = await page.evaluate(pageAction, { ...freshArgs, mode: 'send', autoAuthorizeTakeover: true, prompt: 'Main thread keeps moving forward' });
      assert.equal(sendOverDialog.status, 'sent', JSON.stringify(sendOverDialog));
      assert.equal(sendOverDialog.identity, 'acct~dot', 'overlay turns must never corrupt conversation identity');
      assert.deepEqual(await page.evaluate(() => window.__mainSends), ['Main thread keeps moving forward']);
      assert.deepEqual(await page.evaluate(() => window.__overlaySends), []);

      // Repeat with a non-dialog position:fixed portal overlay
      await page.evaluate(() => {
        document.querySelector('#citation-dialog-portal')?.remove();
        const wrap = document.createElement('div');
        wrap.id = 'citation-fixed-portal';
        wrap.style.position = 'fixed';
        wrap.style.inset = '0';
        const quotedUser = document.createElement('article');
        quotedUser.className = 'message-row self';
        quotedUser.dataset.messageId = 'acct~other-citation~Msg~u-fixed';
        quotedUser.innerHTML = '<div class="message-body">Fixed overlay turn</div>';
        const ovRoot = document.createElement('div');
        ovRoot.setAttribute('data-composer-root', '');
        ovRoot.innerHTML = '<div data-composer-input><div data-composer-markdown contenteditable="true" role="textbox" aria-label="Message"></div></div><button type="button" aria-label="Send">Send</button>';
        ovRoot.querySelector('button').addEventListener('click', () => window.__overlaySends.push('WRONG_OVERLAY'));
        wrap.append(quotedUser, ovRoot);
        document.body.append(wrap);
      });
      const sendOverFixed = await page.evaluate(pageAction, { ...freshArgs, mode: 'send', prompt: 'Second main thread turn' });
      assert.equal(sendOverFixed.status, 'sent', JSON.stringify(sendOverFixed));
      assert.deepEqual(await page.evaluate(() => window.__mainSends), ['Main thread keeps moving forward', 'Second main thread turn']);
      assert.deepEqual(await page.evaluate(() => window.__overlaySends), []);

      await ctx.close();
    }
  } finally {
    await browser.close();
  }
});

test('background handles ROUTINE_APPROVAL_OBSERVED and TAKEOVER_PROMPT_OBSERVED with strict safety bounds', async () => {
  const url = 'https://chatgpt.com/dots/home';
  const listeners = { onMessage: [], onAlarm: [], onRemoved: [], onUpdated: [], onStartup: [], onCommand: [], onInstalled: [], onConnect: [] };
  const state = {
    session: {},
    local: {},
    alarms: new Map(),
    tabs: new Map([[7, { id: 7, url, title: 'Your dot', status: 'complete', active: true, autoDiscardable: true }]]),
    injections: [],
  };
  let failNextObserverRecoveryWrite = false;
  let probeHandler = async () => ({ status: 'ready', identity: 'acct~dot', assistantToken: 'acct~dot~Msg~a1', assistantCount: 1 });
  let sendHandler = async () => ({ status: 'sent', assistantToken: 'acct~dot~Msg~a2', assistantCount: 2, identity: 'acct~dot' });
  const copy = v => v === undefined ? undefined : structuredClone(v);
  const mkArea = area => ({
    async get(k) { return Object.fromEntries((Array.isArray(k) ? k : [k]).map(key => [key, copy(state[area][key])])); },
    async set(v) {
      if (area === 'local' && v.resumeJob?.runKind === 'approval-check' && failNextObserverRecoveryWrite) {
        failNextObserverRecoveryWrite = false;
        throw new Error('synthetic approval claim recovery write failure');
      }
      Object.assign(state[area], copy(v));
    },
    async remove(k) { for (const key of Array.isArray(k) ? k : [k]) delete state[area][key]; },
    async setAccessLevel() {},
  });
  globalThis.chrome = {
    storage: { session: mkArea('session'), local: mkArea('local') },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {}, async setTitle() {} },
    alarms: { async get(n) { return state.alarms.get(n); }, async clear(n) { return state.alarms.delete(n); }, async create(n, v) { state.alarms.set(n, { name: n, ...v }); }, onAlarm: { addListener: fn => listeners.onAlarm.push(fn) } },
    permissions: { async contains() { return false; } },
    power: { requestKeepAwake() {}, releaseKeepAwake() {} },
    tabs: {
      async query(q = {}) { return [...state.tabs.values()].filter(t => !q.url || t.url.startsWith('https://chatgpt.com/')).map(copy); },
      async get(id) { if (!state.tabs.has(id)) throw new Error('missing'); return copy(state.tabs.get(id)); },
      async sendMessage() { return {}; },
      async update(id, upd) { Object.assign(state.tabs.get(id), upd); return copy(state.tabs.get(id)); },
      onRemoved: { addListener: fn => listeners.onRemoved.push(fn) },
      onUpdated: { addListener: fn => listeners.onUpdated.push(fn) },
    },
    scripting: {
      async executeScript(req) {
        state.injections.push(req);
        const arg = req.args?.[0];
        const res = arg?.mode === 'check' ? await probeHandler(arg) : await sendHandler(arg);
        return [{ frameId: 0, result: res }];
      },
    },
    runtime: {
      id: 'ext-test-id',
      getURL: p => 'chrome-extension://ext-test-id/' + p,
      onMessage: { addListener: fn => listeners.onMessage.push(fn) },
      onStartup: { addListener: fn => listeners.onStartup.push(fn) },
      onInstalled: { addListener: fn => listeners.onInstalled.push(fn) },
      onConnect: { addListener: fn => listeners.onConnect.push(fn) },
      async sendMessage() {},
    },
    commands: { onCommand: { addListener: fn => listeners.onCommand.push(fn) } },
  };
  await setLanguage('en');
  await import(pathToFileURL(path.join(root, 'background.js')).href + '?optin-test=1');
  const panel = { id: 'ext-test-id', url: 'chrome-extension://ext-test-id/popup.html' };
  const pageSender = { id: 'ext-test-id', tab: copy(state.tabs.get(7)), frameId: 0, url };
  const msg = (m, s = panel) => new Promise(resolve => listeners.onMessage[0](m, s, resolve));

  assert.equal((await msg({ type: 'GET_STATE' })).ok, true);
  // Start with autoAllow: false -> ROUTINE_APPROVAL_OBSERVED rejected
  const startOff = await msg({
    type: 'START',
    tabId: 7,
    targetUrl: url,
    config: { mode: 'queue-loop', queue: [{ name: 'Q1', text: 'First queued' }, { name: 'Q2', text: 'Second queued' }], autoAllow: false, autoAuthorizeTakeover: true, takeoverReply: 'Authorized takeover reply' },
  });
  assert.equal(startOff.ok, true);
  assert.equal((await msg({ type: 'ROUTINE_APPROVAL_OBSERVED' }, pageSender)).ok, false);

  // Trigger TAKEOVER_PROMPT_OBSERVED -> sends takeover reply once without consuming queueIndex or sentCount
  probeHandler = async () => ({ status: 'busy', diagnosticCode: 'takeover-needed', takeoverAssistantToken: 'acct~dot~Msg~tk1', assistantCount: 2 });
  const takeoverArgs = [];
  sendHandler = async args => {
    takeoverArgs.push(args);
    return { status: 'sent', assistantToken: 'acct~dot~Msg~tk1', assistantCount: 2, identity: 'acct~dot' };
  };
  const tk1 = await msg({ type: 'TAKEOVER_PROMPT_OBSERVED' }, pageSender);
  assert.equal(tk1.ok, true);
  assert.equal(takeoverArgs.length, 1);
  assert.equal(takeoverArgs[0].prompt, 'Authorized takeover reply');
  assert.equal(state.session.job.sentCount, 0, 'takeover reply must not consume sentCount');
  assert.equal(state.session.job.queueIndex, 0, 'takeover reply must preserve queueIndex');
  assert.equal(state.session.job.lastTakeoverToken, 'acct~dot~Msg~tk1');
  assert.equal(state.session.job.consecutiveTakeoverReplies, 1);
  assert.ok(state.session.job.nextAt >= Date.now() + 19 * 60_000, 'takeover-replied must honor configured interval cooldown instead of colliding after 60s');

  // 2nd and 3rd distinct tokens succeed; 4th is capped and pauses task
  assert.equal(state.local.logs.at(-1).diagnostic.manualReply, false);
  const automaticReply = sendHandler;
  sendHandler = async args => ({ ...await automaticReply(args), status: 'manual-sent', assistantToken: 'acct~dot~Msg~tk2' });
  probeHandler = async () => ({ status: 'busy', diagnosticCode: 'takeover-needed', takeoverAssistantToken: 'acct~dot~Msg~tk2', assistantCount: 3 });
  await msg({ type: 'TAKEOVER_PROMPT_OBSERVED' }, pageSender);
  assert.equal(state.local.logs.at(-1).diagnostic.manualReply, true);
  sendHandler = automaticReply;
  probeHandler = async () => ({ status: 'busy', diagnosticCode: 'takeover-needed', takeoverAssistantToken: 'acct~dot~Msg~tk3', assistantCount: 4 });
  await msg({ type: 'TAKEOVER_PROMPT_OBSERVED' }, pageSender);
  assert.equal(state.session.job.consecutiveTakeoverReplies, 3);
  assert.equal((await msg({ type: 'TAKEOVER_PROMPT_OBSERVED' }, pageSender)).ok, false, 'observer refuses 4th consecutive takeover reply');
  sendHandler = async () => ({ status: 'busy', diagnosticCode: 'takeover-needed', takeoverAssistantToken: 'acct~dot~Msg~tk4', assistantCount: 5, diagnosticProgress: { counters: { dispatchAttempts: 0, manualIntents: 0 } } });
  await msg({ type: 'SEND_NOW' });
  assert.equal(state.session.job.enabled, false, 'more than 3 consecutive takeover replies must pause');
  assert.equal(state.session.job.lastDiagnosticCode, 'takeover-needed');

  // Re-start with autoAllow: true and verify OAuth pauses when probe explicitly reports oauth-required,
  // while DIALOG_EXCEPTION oauth-popup delegates to takeover inspection and unknown-modal deduplicates even across intervening sends.
  probeHandler = async () => ({ status: 'ready', identity: 'acct~dot', assistantToken: 'acct~dot~Msg~a1', assistantCount: 1 });
  assert.equal((await msg({ type: 'START', tabId: 7, targetUrl: url, config: { prompt: 'Test', autoAllow: true, autoAuthorizeTakeover: true } })).ok, true);
  assert.equal((await msg({
    type: 'DIALOG_EXCEPTION',
    kind: 'unknown-modal',
    surface: 'modal',
    evidence: ['role-dialog', 'private page text'],
    composerPresent: true,
  }, pageSender)).ok, true);
  assert.equal((await msg({ type: 'DIALOG_EXCEPTION', kind: 'unknown-modal', surface: 'modal', evidence: ['role-dialog', 'private page text'], composerPresent: true }, pageSender)).ok, true);
  await msg({ type: 'SEND_NOW' });
  assert.equal((await msg({ type: 'DIALOG_EXCEPTION', kind: 'unknown-modal', surface: 'modal', evidence: ['role-dialog', 'private page text'], composerPresent: true }, pageSender)).ok, true);
  assert.equal(state.local.logs.filter(e => e.event === 'exception-detected').length, 1, 'consecutive unknown-modal logs must deduplicate across sends');
  const excDiag = state.local.logs.find(e => e.event === 'exception-detected').diagnostic;
  assert.equal(excDiag.code, 'unknown-modal');
  assert.equal(excDiag.surface, 'modal');
  assert.equal(excDiag.composerPresent, true);
  assert.deepEqual(excDiag.evidence, ['role-dialog']);
  assert.ok(state.local.incidentLogs?.some(e => e.event === 'paused' || e.event === 'started'), 'incidentLogs retains lifecycle history');
  assert.ok(state.local.activityStats?.countsByEvent?.['exception-detected'] === 1, 'activityStats tracks event counts');

  probeHandler = async () => ({ status: 'busy', diagnosticCode: 'auto-allowed-prompt', assistantToken: 'acct~dot~Msg~a1', assistantCount: 1 });
  assert.equal((await msg({ type: 'DIALOG_EXCEPTION', kind: 'oauth-popup' }, pageSender)).ok, true);
  assert.equal(state.session.job.enabled, true, 'DIALOG_EXCEPTION oauth-popup must delegate when autoAuthorizeTakeover is enabled');

  probeHandler = async () => ({ status: 'blocked', diagnosticCode: 'oauth-required' });
  await msg({ type: 'ROUTINE_APPROVAL_OBSERVED' }, pageSender);
  assert.equal(state.session.job.enabled, false);
  assert.equal(state.session.job.lastDiagnosticCode, 'oauth-required');
  assert.equal((await msg({ type: 'RESUME' })).ok, true);
  assert.equal(state.session.job.consecutiveTakeoverReplies, 0, 'explicit RESUME resets takeover cap');

  // Even when UI language defaults to English, a Chinese prompt or Chinese Dot confirmation picks DEFAULT_TAKEOVER_REPLY_ZH
  probeHandler = async () => ({ status: 'ready', identity: 'acct~dot', assistantToken: 'acct~dot~Msg~a1', assistantCount: 1 });
  sendHandler = async args => {
    takeoverArgs.push(args);
    return { status: 'sent', assistantToken: args.lastTakeoverToken || 'acct~dot~Msg~zh', assistantCount: 6, identity: 'acct~dot' };
  };
  assert.equal((await msg({ type: 'START', tabId: 7, targetUrl: url, config: { prompt: '继续推进 PR #42 验收', autoAllow: true, autoAuthorizeTakeover: true } })).ok, true);
  probeHandler = async () => ({ status: 'busy', diagnosticCode: 'takeover-needed', takeoverAssistantToken: 'acct~dot~Msg~zh', takeoverLanguage: 'zh_CN', assistantCount: 6 });
  await msg({ type: 'TAKEOVER_PROMPT_OBSERVED' }, pageSender);
  assert.equal(takeoverArgs.length, 4);
  assert.equal(takeoverArgs.at(-1).prompt, DEFAULT_TAKEOVER_REPLY_ZH);

  // Even when the prompt is a short ASCII slash command (/goal) under English UI, triggering Chinese Dot turn picks DEFAULT_TAKEOVER_REPLY_ZH via executePage forwarding
  probeHandler = async () => ({ status: 'ready', identity: 'acct~dot', assistantToken: 'acct~dot~Msg~a1', assistantCount: 1 });
  assert.equal((await msg({ type: 'START', tabId: 7, targetUrl: url, config: { prompt: '/goal', autoAllow: true, autoAuthorizeTakeover: true } })).ok, true);
  probeHandler = async () => ({ status: 'busy', diagnosticCode: 'takeover-needed', takeoverAssistantToken: 'acct~dot~Msg~zh-cmd', takeoverLanguage: 'zh_CN', assistantCount: 7 });
  await msg({ type: 'TAKEOVER_PROMPT_OBSERVED' }, pageSender);
  assert.equal(takeoverArgs.length, 5);
  assert.equal(takeoverArgs.at(-1).prompt, DEFAULT_TAKEOVER_REPLY_ZH);

  const beforeFailedClaim = copy(state.session.job);
  const beforeFailedClaimProbes = state.injections.filter(req => req.args?.[0]?.requireApprovalRun === true).length;
  failNextObserverRecoveryWrite = true;
  assert.deepEqual(await msg({ type: 'TAKEOVER_PROMPT_OBSERVED' }, pageSender), { ok: false, handled: false });
  assert.deepEqual(state.session.job, beforeFailedClaim, 'a split storage write must not strand an unadmitted observer claim');
  assert.deepEqual(state.local.resumeJob, beforeFailedClaim);
  assert.equal(state.injections.filter(req => req.args?.[0]?.requireApprovalRun === true).length, beforeFailedClaimProbes);

  probeHandler = async () => { throw new Error('synthetic unavailable page probe'); };
  assert.deepEqual(await msg({ type: 'TAKEOVER_PROMPT_OBSERVED' }, pageSender), { ok: true, handled: false });
  assert.equal(state.session.job.phase, 'idle');

  // Pause while the routine observer is still resolving the bound tab.
  const tabGet = chrome.tabs.get;
  let releaseTabLookup;
  let tabLookupStarted;
  const entered = new Promise(resolve => { tabLookupStarted = resolve; });
  const canReturnTab = new Promise(resolve => { releaseTabLookup = resolve; });
  chrome.tabs.get = async id => {
    chrome.tabs.get = tabGet;
    tabLookupStarted();
    await canReturnTab;
    return tabGet(id);
  };
  const before = state.injections.filter(req => req.args?.[0]?.autoAllow === true).length;
  const observer = msg({ type: 'ROUTINE_APPROVAL_OBSERVED' }, pageSender);
  try {
    await entered;
    assert.equal((await msg({ type: 'PAUSE' })).ok, true);
  } finally {
    releaseTabLookup();
  }
  assert.equal((await observer).ok, false);
  assert.equal(state.injections.filter(req => req.args?.[0]?.autoAllow === true).length, before);

  probeHandler = async () => ({ status: 'ready', identity: 'acct~dot', assistantCount: 1 });
  assert.equal((await msg({ type: 'START', tabId: 7, targetUrl: url, config: { prompt: 'Test', autoAllow: true } })).ok, true);
  let receiveArgs;
  let finishProbe;
  const argsReady = new Promise(resolve => { receiveArgs = resolve; });
  const probeCanFinish = new Promise(resolve => { finishProbe = resolve; });
  probeHandler = async args => { receiveArgs(args); return probeCanFinish; };
  const exactSender = { ...pageSender, documentId: 'approval-source-document' };
  const pendingObserver = msg({ type: 'ROUTINE_APPROVAL_OBSERVED' }, exactSender);
  try {
    const probeArgs = await argsReady;
    assert.deepEqual(state.injections.at(-1).target.documentIds, [exactSender.documentId]);
    assert.equal((await msg({ type: 'CHECK_RUN', runId: probeArgs.runId }, { ...exactSender, documentId: 'replaced' })).allowed, false);
    assert.equal((await msg({ type: 'CHECK_RUN', runId: probeArgs.runId }, exactSender)).allowed, true);
    const cancellations = [];
    chrome.tabs.sendMessage = async (_tabId, message, options) => {
      if (message.type !== 'CANCEL_RUN') return {};
      cancellations.push({ message, options });
      return { revoked: true, runId: message.runId, resultToken: message.resultToken };
    };
    assert.equal((await msg({ type: 'PAUSE' })).ok, true);
    assert.deepEqual(cancellations, [{
      message: { type: 'CANCEL_RUN', runId: probeArgs.runId, resultToken: probeArgs.resultToken },
      options: { documentId: exactSender.documentId },
    }]);
    assert.equal((await msg({ type: 'CHECK_RUN', runId: probeArgs.runId }, exactSender)).allowed, false);
  } finally {
    finishProbe({ status: 'cancelled' });
  }
  assert.equal((await pendingObserver).ok, false);
});

test('content.js + adapter.js Revision 10 observer, overlay isolation, display:contents, and forceMount modal token tests', async () => {
  const browser = await playwright.chromium.launch({
    headless: true,
    executablePath: process.env.TEST_CHROMIUM_PATH || undefined,
    args: ['--no-sandbox'],
  });
  const classifierSrc = fs.readFileSync(path.join(root, 'dialog-classifier.js'), 'utf8');
  const contentSrc = fs.readFileSync(path.join(root, 'content.js'), 'utf8');
  const waitUntil = async (fn, timeoutMs = 4500) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const val = await fn();
      if (val) return val;
      await new Promise(r => setTimeout(r, 80));
    }
    return null;
  };
  const mountObserver = async (page, initialReply) => {
    await page.evaluate(({ classifierSrc: cSrc, contentSrc: sSrc, initReply }) => {
      window.__sentMessages = [];
      window.__onMessageListeners = [];
      window.__nextReply = initReply ?? { ok: true, handled: true };
      window.chrome = {
        runtime: {
          id: 'ext-test-id',
          connect: () => ({ onDisconnect: { addListener() {} } }),
          onMessage: { addListener: fn => window.__onMessageListeners.push(fn) },
          sendMessage: async msg => {
            window.__sentMessages.push(msg);
            if (typeof window.__dynamicReply === 'function') return window.__dynamicReply(msg);
            return window.__nextReply;
          },
        },
      };
      delete globalThis.__agentContinueContentRuntimeId;
      new Function(cSrc)();
      new Function(sSrc)();
    }, { classifierSrc, contentSrc, initReply: initialReply });
  };

  try {
    // (a) >4500 char turn with row-level data-message-id + (b) Dot .typing-indicator + footer disabled/enabled composer Send + #__next[aria-hidden="true"]
    {
      const ctx = await browser.newContext();
      const url = 'https://chatgpt.com/dots/home';
      await ctx.route('**/*', route => route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<!doctype html><html><body>
<div id="__next" aria-hidden="true">
  <main id="conversation">
    <article class="message-row self" data-message-id="acct~dot~Msg~u1"><div class="message-body">Start</div></article>
    <article class="message-row" data-message-id="acct~dot~Msg~long1"><div class="message-body">${'Detail segment. '.repeat(350)}Please confirm whether I should proceed with the merge.</div></article>
  </main>
  <div class="typing-indicator">Dot Thinking</div>
  <footer>
    <div data-composer-root><div data-composer-input><div data-composer-markdown contenteditable="true" role="textbox" aria-label="Message"></div></div><button type="submit" disabled>Send</button></div>
  </footer>
</div></body></html>`,
      }));
      const page = await ctx.newPage();
      await page.goto(url);
      await mountObserver(page);
      const tk = await waitUntil(() => page.evaluate(() => window.__sentMessages.find(m => m?.type === 'TAKEOVER_PROMPT_OBSERVED')));
      assert.ok(tk, 'long >4500-char Dot turn with footer composer Send + typing-indicator + #__next[aria-hidden=true] must fire');
      assert.equal(tk.assistantToken, 'acct~dot~Msg~long1');

      // Same DOM on non-Dot /c/test must stay busy (null) due to .typing-indicator
      await ctx.route('**/*', route => route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<!doctype html><html><body>
<main id="conversation"><div data-message-author-role="assistant" data-message-id="chat-msg-1">Please confirm whether I should proceed.</div></main>
<div class="typing-indicator">Typing</div>
<footer><div class="ProseMirror" contenteditable="true"></div><button type="submit">Send</button></footer>
</body></html>`,
      }));
      const chatPage = await ctx.newPage();
      await chatPage.goto('https://chatgpt.com/c/test-chat');
      await mountObserver(chatPage);
      await new Promise(r => setTimeout(r, 800));
      const chatSends = await chatPage.evaluate(() => window.__sentMessages.filter(m => m?.type === 'TAKEOVER_PROMPT_OBSERVED'));
      assert.equal(chatSends.length, 0, 'non-Dot /c/... page with visible .typing-indicator must not fire takeover');
      await ctx.close();
    }

    // (c) adapter.js waitForIdle: true + .typing-indicator + Send + lazy-Send idle + strictCaptchaPattern on 2FA modal + display:contents
    {
      const ctx = await browser.newContext();
      const url = 'https://chatgpt.com/dots/home';
      await ctx.route('**/*', route => route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<!doctype html><html><body>
<main id="conversation">
  <article class="message-row self" data-message-id="acct~dot~Msg~u1"><div class="message-body">Start</div></article>
  <article class="message-row" data-message-id="acct~dot~Msg~a1"><div class="message-body">Working silently...</div></article>
</main>
<div class="typing-indicator">Dot Thinking</div>
<div data-composer-root><div data-composer-input><div data-composer-markdown contenteditable="true" role="textbox" aria-label="Message"></div></div><button type="button" aria-label="Send" style="display: contents"><span>Send</span></button></div>
</body></html>`,
      }));
      const page = await ctx.newPage();
      await page.goto(url);
      // Without takeover phrase: waitForIdle: true returns agent-busy
      const busyRes = await page.evaluate(pageAction, {
        mode: 'check', expectedUrl: url, waitForIdle: true, autoAuthorizeTakeover: true, detectTakeover: true, runId: 'r-busy', runDeadline: Date.now() + 10_000, stopMarkers: [],
      });
      assert.equal(busyRes.diagnosticCode, 'agent-busy');

      // Add takeover phrase alongside display:contents Send + typing-indicator -> waitForIdle: true MUST return takeover-needed
      await page.evaluate(() => {
        document.querySelector('article:not(.self) .message-body').textContent = '请确认我是否可以继续提交 PR？';
      });
      const tkRes = await page.evaluate(pageAction, {
        mode: 'check', expectedUrl: url, waitForIdle: true, autoAuthorizeTakeover: true, detectTakeover: true, runId: 'r-tk', runDeadline: Date.now() + 10_000, stopMarkers: [],
      });
      assert.equal(tkRes.diagnosticCode, 'takeover-needed');
      assert.equal(tkRes.takeoverAssistantToken, 'acct~dot~Msg~a1');

      // Lazy-Send idle (no typing-indicator, no Send button yet) under waitForIdle: true still returns takeover-needed
      await page.evaluate(() => {
        document.querySelector('.typing-indicator')?.remove();
        document.querySelector('button[aria-label="Send"]')?.remove();
      });
      const lazyRes = await page.evaluate(pageAction, {
        mode: 'check', expectedUrl: url, waitForIdle: true, autoAuthorizeTakeover: true, detectTakeover: true, runId: 'r-lazy', runDeadline: Date.now() + 10_000, stopMarkers: [],
      });
      assert.equal(lazyRes.diagnosticCode, 'takeover-needed');

      // Dot sign-in modal mentioning 2FA code MUST still match takeover-needed under strictCaptchaPattern (not fall through to ready)
      await page.evaluate(() => {
        const dlg = document.createElement('div');
        dlg.id = 'lingering-signin';
        dlg.setAttribute('role', 'dialog');
        dlg.setAttribute('data-state', 'open');
        dlg.textContent = 'Sign-in request: please take over the browser and complete 2FA code verification.';
        document.body.append(dlg);
      });
      const modal2fa = await page.evaluate(pageAction, {
        mode: 'check', expectedUrl: url, waitForIdle: false, autoAuthorizeTakeover: true, detectTakeover: true, runId: 'r-2fa', runDeadline: Date.now() + 10_000, stopMarkers: [],
      });
      assert.equal(modal2fa.diagnosticCode, 'takeover-needed');
      assert.ok(modal2fa.takeoverAssistantToken.startsWith('card:1:'), modal2fa.takeoverAssistantToken);

      // (d) Lingering Dot sign-in modal WITHOUT Close button keeps the SAME card token even as background userCount grows, avoiding 3x false pause
      await page.evaluate(() => {
        const u2 = document.createElement('article');
        u2.className = 'message-row self';
        u2.dataset.messageId = 'acct~dot~Msg~u2';
        u2.innerHTML = '<div class="message-body">Authorized takeover reply</div>';
        document.querySelector('#conversation').append(u2);
      });
      const sameLingering = await page.evaluate(pageAction, {
        mode: 'check', expectedUrl: url, waitForIdle: false, autoAuthorizeTakeover: true, detectTakeover: true,
        lastTakeoverToken: modal2fa.takeoverAssistantToken, runId: 'r-linger', runDeadline: Date.now() + 10_000, stopMarkers: [],
      });
      assert.notEqual(sameLingering.diagnosticCode, 'takeover-needed', 'continuously open Dot sign-in dialog must retain its card token');

      // Closed -> reopened forceMount on SAME DOM element MUST advance card:{userCount}: token in BOTH adapter.js and content.js
      await page.evaluate(() => {
        document.querySelector('#lingering-signin').setAttribute('data-state', 'closed');
      });
      await page.evaluate(pageAction, {
        mode: 'check', expectedUrl: url, waitForIdle: false, autoAuthorizeTakeover: true, detectTakeover: true, runId: 'r-closed', runDeadline: Date.now() + 10_000, stopMarkers: [],
      });
      await page.evaluate(() => {
        document.querySelector('#lingering-signin').setAttribute('data-state', 'open');
      });
      const reopenedModal = await page.evaluate(pageAction, {
        mode: 'check', expectedUrl: url, waitForIdle: false, autoAuthorizeTakeover: true, detectTakeover: true,
        lastTakeoverToken: modal2fa.takeoverAssistantToken, runId: 'r-reopen', runDeadline: Date.now() + 10_000, stopMarkers: [],
      });
      assert.equal(reopenedModal.diagnosticCode, 'takeover-needed');
      assert.ok(reopenedModal.takeoverAssistantToken.startsWith('card:2:'), reopenedModal.takeoverAssistantToken);

      // display: contents wrapper in content.js isElementVisible + standalone Dot approval card inside fixed overlay ignored by adapter
      await page.evaluate(() => {
        document.querySelector('#lingering-signin')?.remove();
        document.querySelector('article[data-message-id="acct~dot~Msg~u2"]')?.remove();
        const body = document.querySelector('article:not(.self) .message-body');
        body.style.display = 'contents';
        body.innerHTML = '<span>Please confirm I can continue with deployment.</span>';

        const fixedOverlay = document.createElement('div');
        fixedOverlay.style.position = 'fixed';
        fixedOverlay.style.inset = '0';
        fixedOverlay.innerHTML = '<div data-composer-root><div data-composer-markdown contenteditable="true"></div></div><div><p>Allow ChatGPT to run external script?</p><button>Allow</button><button>Deny</button></div>';
        document.body.append(fixedOverlay);
      });
      await mountObserver(page);
      const dcObs = await waitUntil(() => page.evaluate(() => window.__sentMessages.find(m => m?.type === 'TAKEOVER_PROMPT_OBSERVED')));
      assert.ok(dcObs, 'content.js display:contents assistant body text must pass isElementVisible');
      const fixedOverlayApproval = await page.evaluate(pageAction, {
        mode: 'check', expectedUrl: url, waitForIdle: false, autoAllow: true, runId: 'r-ovapp', runDeadline: Date.now() + 10_000, stopMarkers: [],
      });
      assert.notEqual(fixedOverlayApproval.diagnosticCode, 'auto-allowed-prompt', 'findApprovalPrompt must ignore fixed Citation overlay inline cards');
      await ctx.close();
    }

    // (e) Negative assertions & (f) decoupled ROUTINE_APPROVAL + bounded <=3 retry + (g) reset/epoch/MutationObserver composer suppression
    {
      const ctx = await browser.newContext();
      const url = 'https://chatgpt.com/dots/home';
      await ctx.route('**/*', route => route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<!doctype html><html><body>
<div style="position: fixed; inset: 0;">
  <main id="conversation">
    <article class="message-row self" data-message-id="acct~dot~Msg~u1"><div class="message-body">Start</div></article>
    <article class="message-row" data-message-id="acct~dot~Msg~neg1"><div class="message-body">Sign-in request closed\n${'filler '.repeat(5500)}Please confirm whether I can push.</div></article>
  </main>
  <div class="typing-indicator">Thinking</div>
  <div data-composer-root><div data-composer-input><div data-composer-markdown contenteditable="true" role="textbox" aria-label="Message"></div></div>
    <button type="submit" aria-label="Send feedback">Send feedback</button>
    <form><button type="submit">Upload</button></form>
  </div>
</div></body></html>`,
      }));
      const page = await ctx.newPage();
      await page.goto(url);
      await mountObserver(page);
      await new Promise(r => setTimeout(r, 700));
      assert.equal(await page.evaluate(() => window.__sentMessages.filter(m => m?.type === 'TAKEOVER_PROMPT_OBSERVED').length), 0,
        '"Send feedback" + generic submit must not bypass .typing-indicator');

      // Trailing userTurn blocks even with valid Send
      await page.evaluate(() => {
        const btn = document.createElement('button');
        btn.type = 'button'; btn.setAttribute('aria-label', 'Send'); btn.textContent = 'Send';
        document.querySelector('[data-composer-root]').append(btn);
        const u2 = document.createElement('article');
        u2.className = 'message-row self'; u2.dataset.messageId = 'acct~dot~Msg~u2';
        u2.innerHTML = '<div class="message-body">Already replied</div>';
        document.querySelector('#conversation').append(u2);
      });
      await new Promise(r => setTimeout(r, 700));
      assert.equal(await page.evaluate(() => window.__sentMessages.filter(m => m?.type === 'TAKEOVER_PROMPT_OBSERVED').length), 0,
        'trailing user turn must suppress old assistant takeover phrase');

      // Leading captcha before >32KB tail slice must suppress takeover
      await page.evaluate(() => {
        document.querySelector('article.message-row.self[data-message-id="acct~dot~Msg~u2"]')?.remove();
        document.querySelector('article:not(.self) .message-body').textContent = 'Please solve captcha first. ' + 'x '.repeat(20000) + 'Please confirm whether I can proceed.';
      });
      await new Promise(r => setTimeout(r, 2200));
      assert.equal(await page.evaluate(() => window.__sentMessages.filter(m => m?.type === 'TAKEOVER_PROMPT_OBSERVED').length), 0,
        'captcha before 32KB tail must suppress takeover');

      // Coexisting routine card rejected ({ok:false}) does NOT starve observeIdleTakeoverPrompt in same tick; handled:false stops at 3 attempts (1 + 3 retries max -> actually initial send increments count=1, 2, 3, 4th stays latched)
      await page.evaluate(() => {
        document.querySelector('article:not(.self) .message-body').textContent = 'Please confirm whether I can accept the collaborator invite.';
        const card = document.createElement('div');
        card.id = 'upload-card';
        card.innerHTML = '<p>Allow upload to tool?</p><button>Allow once</button><button>Deny</button>';
        document.querySelector('article:not(.self)').append(card);
        window.__dynamicReply = msg => {
          if (msg.type === 'ROUTINE_APPROVAL_OBSERVED') return { ok: false };
          if (msg.type === 'TAKEOVER_PROMPT_OBSERVED') return { ok: true, handled: false };
          return { ok: true };
        };
        for (const fn of window.__onMessageListeners) fn({ type: 'SCAN_DIALOG_CONTEXT', reset: true }, {}, () => {});
      });
      await new Promise(r => setTimeout(r, 8500));
      const summary = await page.evaluate(() => ({
        approvals: window.__sentMessages.filter(m => m?.type === 'ROUTINE_APPROVAL_OBSERVED').length,
        takeovers: window.__sentMessages.filter(m => m?.type === 'TAKEOVER_PROMPT_OBSERVED').length,
      }));
      assert.ok(summary.approvals >= 1, 'routine approval observed');
      assert.equal(summary.takeovers, 4, `handled:false must cap retries cleanly at 1 initial + 3 retries = 4 total (got ${summary.takeovers})`);

      // Settled {ok:true, handled:true} after reset has ZERO 2s loop, and composer typing ignores MutationObserver
      await page.evaluate(() => {
        document.querySelector('#upload-card')?.remove();
        window.__sentMessages = [];
        window.__dynamicReply = () => ({ ok: true, handled: true });
        for (const fn of window.__onMessageListeners) fn({ type: 'SCAN_DIALOG_CONTEXT', reset: true }, {}, () => {});
      });
      await new Promise(r => setTimeout(r, 2600));
      const afterSettled = await page.evaluate(() => {
        const count1 = window.__sentMessages.filter(m => m?.type === 'TAKEOVER_PROMPT_OBSERVED').length;
        const ed = document.querySelector('[data-composer-markdown]');
        ed.textContent = 'user draft keystroke';
        return count1;
      });
      await new Promise(r => setTimeout(r, 2200));
      assert.equal(afterSettled, 1, 'settled handled:true must send exactly once across 2.6s with zero 2s loop');
      assert.equal(await page.evaluate(() => window.__sentMessages.filter(m => m?.type === 'TAKEOVER_PROMPT_OBSERVED').length), 1,
        'composer-internal typing must not trigger additional observer scans');
      await ctx.close();
    }
  } finally {
    await browser.close();
  }
});

test('background Revision 10 observer trigger, transient retries, single-ping settlement, handover handled:true, and takeover cleanup tests', async () => {
  const url = 'https://chatgpt.com/dots/home';
  const listeners = { onMessage: [], onAlarm: [], onRemoved: [], onUpdated: [], onStartup: [], onCommand: [], onInstalled: [], onConnect: [] };
  const state = {
    session: {},
    local: {},
    alarms: new Map(),
    tabs: new Map([[7, { id: 7, url, title: 'Your dot', status: 'complete', active: true, autoDiscardable: true }]]),
    injections: [],
    tabMessages: [],
  };
  let probeHandler = async () => ({ status: 'ready', identity: 'acct~dot', assistantToken: 'acct~dot~Msg~a1', assistantCount: 1 });
  let sendHandler = async () => ({ status: 'sent', assistantToken: 'acct~dot~Msg~a2', assistantCount: 2, identity: 'acct~dot' });
  const copy = v => v === undefined ? undefined : structuredClone(v);
  const mkArea = area => ({
    async get(k) { return Object.fromEntries((Array.isArray(k) ? k : [k]).map(key => [key, copy(state[area][key])])); },
    async set(v) { Object.assign(state[area], copy(v)); },
    async remove(k) { for (const key of Array.isArray(key) ? k : [k]) delete state[area][key]; },
    async setAccessLevel() {},
  });
  globalThis.chrome = {
    storage: { session: mkArea('session'), local: mkArea('local') },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {}, async setTitle() {} },
    alarms: { async get(n) { return state.alarms.get(n); }, async clear(n) { return state.alarms.delete(n); }, async create(n, v) { state.alarms.set(n, { name: n, ...v }); }, onAlarm: { addListener: fn => listeners.onAlarm.push(fn) } },
    permissions: { async contains() { return false; } },
    power: { requestKeepAwake() {}, releaseKeepAwake() {} },
    tabs: {
      async query(q = {}) { return [...state.tabs.values()].filter(t => !q.url || t.url.startsWith('https://chatgpt.com/')).map(copy); },
      async get(id) { if (!state.tabs.has(id)) throw new Error('missing'); return copy(state.tabs.get(id)); },
      async sendMessage(tabId, message) {
        state.tabMessages.push({ tabId, message: copy(message) });
        if (message?.type === 'CANCEL_RUN') return { revoked: true, runId: message.runId, resultToken: message.resultToken };
        return { ok: true };
      },
      async update(id, upd) { Object.assign(state.tabs.get(id), upd); return copy(state.tabs.get(id)); },
      onRemoved: { addListener: fn => listeners.onRemoved.push(fn) },
      onUpdated: { addListener: fn => listeners.onUpdated.push(fn) },
    },
    scripting: {
      async executeScript(req) {
        state.injections.push(req);
        const arg = req.args?.[0];
        const res = arg?.mode === 'check' ? await probeHandler(arg) : await sendHandler(arg);
        return [{ frameId: 0, result: res }];
      },
    },
    runtime: {
      id: 'ext-test-id',
      getURL: p => 'chrome-extension://ext-test-id/' + p,
      onMessage: { addListener: fn => listeners.onMessage.push(fn) },
      onStartup: { addListener: fn => listeners.onStartup.push(fn) },
      onInstalled: { addListener: fn => listeners.onInstalled.push(fn) },
      onConnect: { addListener: fn => listeners.onConnect.push(fn) },
      async sendMessage() {},
    },
    commands: { onCommand: { addListener: fn => listeners.onCommand.push(fn) } },
  };
  await setLanguage('en');
  await import(pathToFileURL(path.join(root, 'background.js')).href + '?optin-r10=1');
  const panel = { id: 'ext-test-id', url: 'chrome-extension://ext-test-id/popup.html' };
  const pageSender = { id: 'ext-test-id', tab: copy(state.tabs.get(7)), frameId: 0, url };
  const msg = (m, s = panel) => new Promise(resolve => listeners.onMessage[0](m, s, resolve));

  assert.equal((await msg({ type: 'GET_STATE' })).ok, true);
  await msg({
    type: 'START', tabId: 7, targetUrl: url,
    config: { prompt: 'Keep going', autoAllow: false, autoAuthorizeTakeover: true },
  });

  // Check ordering: opt-out happens BEFORE transient phase check!
  let sendGateResolve;
  const sendGate = new Promise(r => { sendGateResolve = r; });
  sendHandler = async () => { await sendGate; return { status: 'sent', assistantToken: 'acct~dot~Msg~s1', assistantCount: 2, identity: 'acct~dot' }; };
  const inFlightSend = msg({ type: 'SEND_NOW' });
  await new Promise(r => setTimeout(r, 30));
  const optOutDuringSend = await msg({ type: 'ROUTINE_APPROVAL_OBSERVED' }, pageSender);
  assert.deepEqual(optOutDuringSend, { ok: false }, 'autoAllow:false must return non-transient ok:false even while phase===sending');
  const transientTakeover = await msg({ type: 'TAKEOVER_PROMPT_OBSERVED' }, pageSender);
  assert.deepEqual(transientTakeover, { ok: false, transient: true, handled: false });
  const transientDialog = await msg({ type: 'DIALOG_EXCEPTION', kind: 'oauth-popup' }, pageSender);
  assert.deepEqual(transientDialog, { ok: false, transient: true, handled: false });
  const pingsBeforeSendSettle = state.tabMessages.filter(m => m.message?.type === 'SCAN_DIALOG_CONTEXT').length;
  sendGateResolve();
  await inFlightSend;
  // Exactly ONE idle non-reset wake ping on settled healthy send (even when settled via execute-script)
  const pingsAfterSendSettle = state.tabMessages.filter(m => m.message?.type === 'SCAN_DIALOG_CONTEXT');
  assert.equal(pingsAfterSendSettle.length - pingsBeforeSendSettle, 1);
  assert.equal(pingsAfterSendSettle.at(-1).message.reset, false);

  // DIALOG_EXCEPTION oauth-popup: handover close optionKind returns handled:true; non-handover auto-allowed-prompt returns handled:false; settled ready/approval-required return handled:true
  probeHandler = async () => ({ status: 'busy', diagnosticCode: 'auto-allowed-prompt', optionKind: 'close', assistantToken: 'acct~dot~Msg~s1', assistantCount: 2 });
  assert.deepEqual(await msg({ type: 'DIALOG_EXCEPTION', kind: 'oauth-popup' }, pageSender), { ok: true, handled: true });
  probeHandler = async () => ({ status: 'busy', diagnosticCode: 'auto-allowed-prompt', optionKind: 'allow-once', assistantToken: 'acct~dot~Msg~s1', assistantCount: 2 });
  assert.deepEqual(await msg({ type: 'DIALOG_EXCEPTION', kind: 'oauth-popup' }, pageSender), { ok: true, handled: false });
  probeHandler = async () => ({ status: 'busy', diagnosticCode: 'approval-required', assistantToken: 'acct~dot~Msg~s1', assistantCount: 2 });
  assert.deepEqual(await msg({ type: 'DIALOG_EXCEPTION', kind: 'oauth-popup' }, pageSender), { ok: true, handled: true });
  probeHandler = async () => ({ status: 'ready', assistantToken: 'acct~dot~Msg~s1', assistantCount: 2 });
  assert.deepEqual(await msg({ type: 'DIALOG_EXCEPTION', kind: 'oauth-popup' }, pageSender), { ok: true, handled: true });

  // No wake ping after pre-dispatch blocked, and observer takeover records trigger:'observer'
  probeHandler = async () => ({ status: 'busy', diagnosticCode: 'takeover-needed', takeoverAssistantToken: 'acct~dot~Msg~obs1', assistantCount: 3 });
  sendHandler = async () => ({ status: 'blocked', diagnosticCode: 'composer-unavailable', retryable: true, diagnosticProgress: { counters: { dispatchAttempts: 0, manualIntents: 0 } } });
  const pingsBeforeBlocked = state.tabMessages.filter(m => m.message?.type === 'SCAN_DIALOG_CONTEXT').length;
  const obsBlocked = await msg({ type: 'TAKEOVER_PROMPT_OBSERVED' }, pageSender);
  assert.deepEqual(obsBlocked, { ok: true, handled: true });
  assert.equal(state.tabMessages.filter(m => m.message?.type === 'SCAN_DIALOG_CONTEXT').length, pingsBeforeBlocked, 'blocked round must not wake observer');
  assert.equal(state.local.logs.at(-1).diagnostic.trigger, 'observer', 'takeover round from observer must attribute trigger:observer');
  assert.equal(state.session.job.pendingTakeoverTrigger, undefined);

  // Trigger:'round' from SEND_NOW and cleanup on PAUSE / RESUME / onRemoved
  sendHandler = async () => ({ status: 'busy', diagnosticCode: 'takeover-needed', takeoverAssistantToken: 'acct~dot~Msg~rnd1', assistantCount: 3, diagnosticProgress: { counters: { dispatchAttempts: 0, manualIntents: 0 } } });
  const roundGatePromise = msg({ type: 'SEND_NOW' });
  await roundGatePromise;
  assert.equal(state.local.logs.at(-1).diagnostic.trigger, 'round');
  await msg({ type: 'PAUSE' });
  assert.equal(state.session.job.pendingTakeoverTrigger, undefined);
  await msg({ type: 'RESUME' });
  assert.equal(state.session.job.pendingTakeoverTrigger, undefined);
  for (const fn of listeners.onRemoved) fn(7);
  await new Promise(r => setTimeout(r, 80));
  assert.equal(state.session.job.tabId, null);
  assert.equal(state.session.job.pendingTakeoverTrigger, undefined);

  // Verify background ROUTINE_APPROVAL_OBSERVED forwards exact approvalAction:true|false
  // while leaving DIALOG_EXCEPTION unchanged (no approvalAction key).
  probeHandler = async () => ({ status: 'ready', identity: 'acct~dot', assistantToken: 'acct~dot~Msg~a1', assistantCount: 2 });
  const startAp = await msg({
    type: 'START', tabId: 7, targetUrl: url,
    config: { prompt: 'Keep going', autoAllow: true, autoAuthorizeTakeover: true },
  });
  assert.equal(startAp.ok, true);
  probeHandler = async () => ({ status: 'busy', diagnosticCode: 'auto-allowed-prompt', optionKind: 'allow', surface: 'inline-card', assistantToken: 'acct~dot~Msg~ap1', assistantCount: 3 });
  assert.deepEqual(await msg({ type: 'ROUTINE_APPROVAL_OBSERVED' }, pageSender), { ok: true, handled: true, approvalAction: true });
  probeHandler = async () => ({ status: 'busy', diagnosticCode: 'approval-required', surface: 'inline-card', assistantToken: 'acct~dot~Msg~ap2', assistantCount: 3,
    optionCount: 3, evidenceFlags: ['approval-card', 'approval-repeated', 'private page text'] });
  assert.deepEqual(await msg({ type: 'ROUTINE_APPROVAL_OBSERVED' }, pageSender), { ok: true, handled: true, approvalAction: false });
  const waiting = state.local.logs.at(-1).diagnostic;
  assert.equal(waiting.code, 'approval-required');
  assert.equal(waiting.trigger, 'observer');
  assert.equal(waiting.optionCount, 3);
  assert.deepEqual(waiting.evidence, ['approval-card', 'approval-repeated']);
  const exportedWaiting = buildActivityExport({ logs: state.local.logs }).logs.at(-1).diagnostic;
  assert.equal(exportedWaiting.optionCount, 3);
  assert.deepEqual(exportedWaiting.evidence, waiting.evidence);
  const countWaiting = () => state.local.logs.filter(e => e.diagnostic?.code === 'approval-required').length;
  const count = countWaiting();
  await msg({ type: 'ROUTINE_APPROVAL_OBSERVED' }, pageSender);
  assert.equal(countWaiting(), count);
  probeHandler = async () => ({ status: 'ready', assistantToken: 'acct~dot~Msg~ap3', assistantCount: 3 });
  assert.deepEqual(await msg({ type: 'ROUTINE_APPROVAL_OBSERVED' }, pageSender), { ok: true, handled: true, approvalAction: false });
  probeHandler = async () => ({ status: 'busy', diagnosticCode: 'approval-required', assistantToken: 'acct~dot~Msg~ap4', assistantCount: 3 });
  assert.deepEqual(await msg({ type: 'DIALOG_EXCEPTION', kind: 'oauth-popup' }, pageSender), { ok: true, handled: true });
  await msg({ type: 'PAUSE' });
});

test('performance regression: heavy Dot DOM with display:contents, 1400+ buttons, and rAF animations stays responsive and ACKs SCAN_DIALOG_CONTEXT', async () => {
  const browser = await playwright.chromium.launch({
    headless: true,
    executablePath: process.env.TEST_CHROMIUM_PATH || undefined,
    args: ['--no-sandbox'],
  });
  const classifierSrc = fs.readFileSync(path.join(root, 'dialog-classifier.js'), 'utf8');
  const contentSrc = fs.readFileSync(path.join(root, 'content.js'), 'utf8');
  const rows = [];
  for (let i = 0; i < 180; i++) {
    rows.push(
      `<article class="message-row self" data-message-id="acct~dot~Msg~u-${i}"><div style="display:contents"><div class="message-body" data-message-id="acct~dot~Msg~u-${i}">Prompt ${i}</div></div></article>` +
      `<article class="message-row" data-message-id="acct~dot~Msg~a-${i}"><div style="display:contents"><div class="message-body" data-message-id="acct~dot~Msg~a-${i}"><p>Reply ${i}</p><div><button type="button">Copy</button><button type="button">Good</button><button type="button">Bad</button><button type="button">Share</button><button type="button">Retry</button><button type="button">More</button><button type="button">Speak</button><button type="button" style="display:contents"><span>Branch</span></button></div></div></div></article>`
    );
  }
  const hiddenChildren = Array.from({ length: 600 }, (_, i) => `<div style="display:none"><span>h-${i}</span></div>`).join('');
  let depthWrap = `<div id="conversation">${rows.join('')}</div><div class="typing-indicator" aria-busy="true">Thinking...</div><div data-composer-root><div data-composer-input><div data-composer-markdown contenteditable="true" role="textbox" aria-label="Message"></div></div><button type="button" aria-label="Send" disabled>Send</button></div>`;
  for (let d = 0; d < 20; d++) depthWrap = `<div class="d-${d}">${depthWrap}</div>`;
  const heavyHtml = `<!doctype html><html><head><meta charset="utf-8"><style>[hidden]{display:none!important}</style></head><body><nav data-testid="sidebar"><button type="button">Sidebar</button></nav><div role="dialog" data-state="open" aria-modal="true" style="display:contents">${hiddenChildren}</div><main>${depthWrap}</main></body></html>`;

  try {
    const ctx = await browser.newContext();
    const url = 'https://chatgpt.com/dots/perf-test';
    await ctx.route('**/*', route => route.fulfill({ status: 200, contentType: 'text/html', body: heavyHtml }));
    // Compare two fresh navigations to the same synthetic document. Measure the
    // browser's own initial frame without installing either extension script.
    const control = await ctx.newPage();
    await control.goto(url);
    const baseline = await control.evaluate(async () => {
      const start = performance.now();
      const nextFrame = () => new Promise(resolve => requestAnimationFrame(() => resolve(performance.now())));
      const first = await nextFrame();
      const second = await nextFrame();
      return {
        buttons: document.querySelectorAll('button').length,
        firstFrameMs: Math.round(first - start),
        secondFrameMs: Math.round(second - first),
        paints: performance.getEntriesByType('paint').map(e => [e.name, Math.round(e.startTime - start)]),
      };
    });
    console.log('Dot fixture without extension', JSON.stringify(baseline));
    await control.close();
    const page = await ctx.newPage();
    await page.goto(url);
    const metrics = await page.evaluate(async ({ cSrc, sSrc }) => {
      const started = performance.now();
      let styleCalls = 0;
      let rectCalls = 0;
      let firstStyleAt, lastRectAt;
      const origStyle = window.getComputedStyle;
      window.getComputedStyle = function (...a) {
        if (++styleCalls === 1) firstStyleAt = performance.now();
        return origStyle.apply(this, a);
      };
      const origRect = Element.prototype.getBoundingClientRect;
      Element.prototype.getBoundingClientRect = function (...a) {
        rectCalls++;
        const rect = origRect.apply(this, a);
        lastRectAt = performance.now();
        return rect;
      };
      const listeners = [];
      window.chrome = {
        runtime: {
          id: 'ext-perf-test',
          connect: () => ({ onDisconnect: { addListener() {} } }),
          onMessage: { addListener: fn => listeners.push(fn), removeListener() {} },
          sendMessage: async () => ({ ok: true, handled: true }),
        },
      };
      delete globalThis.__agentContinueContentRuntimeId;
      new Function(cSrc)();
      new Function(sSrc)();

      let acked = false;
      for (const fn of listeners) {
        fn({ type: 'SCAN_DIALOG_CONTEXT', reset: true }, {}, res => { if (res?.ok) acked = true; });
      }
      let stopRaf = false;
      let maxGap = 0;
      let slowestFrame = 0;
      let last = started;
      const ind = document.querySelector('.typing-indicator');
      let frame = 0;
      const tick = () => {
        const now = performance.now();
        if (now - last > maxGap) slowestFrame = frame + 1;
        maxGap = Math.max(maxGap, now - last);
        last = now;
        frame++;
        ind.className = frame % 2 === 0 ? 'typing-indicator a' : 'typing-indicator b';
        ind.style.opacity = String(0.8 + (frame % 5) * 0.04);
        if (!stopRaf) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      await new Promise(r => setTimeout(r, 1100));
      stopRaf = true;
      return {
        buttonCount: document.querySelectorAll('button').length,
        acked,
        styleCalls,
        rectCalls,
        maxGap: +maxGap.toFixed(2),
        frames: frame,
        slowestFrame,
        firstStyleMs: Math.round(firstStyleAt - started),
        lastRectMs: Math.round(lastRectAt - started),
        paints: performance.getEntriesByType('paint').map(e => [e.name, Math.round(e.startTime - started)]),
      };
    }, { cSrc: classifierSrc, sSrc: contentSrc });

    console.log('Dot fixture with extension', JSON.stringify(metrics));
    assert.equal(metrics.buttonCount, baseline.buttons);
    assert.ok(metrics.buttonCount >= 1400);
    assert.equal(metrics.acked, true, 'content.js must ACK SCAN_DIALOG_CONTEXT so pingDialogObserver does not re-inject');
    assert.ok(metrics.frames && metrics.styleCalls && metrics.rectCalls, `missing frame or DOM scan: ${JSON.stringify(metrics)}`);
    assert.ok(metrics.styleCalls < 2500, `expected <2500 getComputedStyle calls during observer scans, got ${metrics.styleCalls}`);
    assert.ok(metrics.rectCalls < 100, `expected <100 rect reads during observer scans, got ${metrics.rectCalls}`);
    assert.ok(metrics.maxGap < 250, `expected responsive rAF loop (<250ms max gap), got ${metrics.maxGap}ms ${JSON.stringify(metrics)}`);

    const adapterStart = performance.now();
    const adapterRes = await page.evaluate(pageAction, {
      mode: 'check', expectedUrl: url, waitForIdle: true, autoAllow: true, autoAuthorizeTakeover: true, detectTakeover: true, runId: 'perf-1', runDeadline: Date.now() + 10_000, stopMarkers: [],
    });
    const adapterElapsed = performance.now() - adapterStart;
    assert.equal(adapterRes.diagnosticCode, 'agent-busy');
    assert.ok(adapterElapsed < 1000, `expected fast adapter check (<1000ms), got ${adapterElapsed.toFixed(1)}ms`);
    await ctx.close();
  } finally {
    await browser.close();
  }
});

test('Playwright: Dot two-step inline upload card -> foreground "Always allow this tool?" modal prioritizes modal and respects card cooldown', async () => {
  const classifierSrc = fs.readFileSync(path.join(root, 'dialog-classifier.js'), 'utf8');
  const contentSrc = fs.readFileSync(path.join(root, 'content.js'), 'utf8');
  const browser = await playwright.chromium.launch({
    headless: true,
    executablePath: process.env.TEST_CHROMIUM_PATH || undefined,
    args: ['--no-sandbox'],
  });
  try {
    const ctx = await browser.newContext();
    const url = 'https://chatgpt.com/dots/0319a868-two-step-approval';
    await ctx.route('**/*', route => route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: `<!doctype html><html><body>
<main id="conversation">
  <article class="message-row self" data-message-id="acct~dot~Msg~u1"><div class="message-body">Update the shared Drive file.</div></article>
  <article class="message-row" data-message-id="acct~dot~Msg~a1">
    <div class="message-body">Please confirm the Drive upload permission.</div>
    <div id="inline-upload-card">
      <div>Allow upload to https://drive.google.com/drive/u/0/my-drive?</div>
      <div class="card-actions">
        <button id="card-always" type="button">Always allow</button>
        <button id="card-once" type="button">Allow once</button>
        <button id="card-conv" type="button">Allow this tool for this conversation</button>
        <button id="card-deny" type="button">Deny</button>
      </div>
    </div>
  </article>
</main>
<div class="typing-indicator">Dot Thinking</div>
<div data-composer-root><div data-composer-input><div data-composer-markdown contenteditable="true" role="textbox" aria-label="Message"></div></div></div>
<script>
window.__cardClicks = 0;
window.__modalClicks = 0;
document.getElementById('card-always').addEventListener('click', () => {
  window.__cardClicks++;
  if (document.getElementById('confirm-modal')) return;
  const dlg = document.createElement('div');
  dlg.id = 'confirm-modal';
  dlg.setAttribute('role', 'dialog');
  dlg.setAttribute('aria-modal', 'true');
  dlg.style.cssText = 'position:fixed;inset:0;margin:auto;width:420px;height:180px;background:#222;color:#fff;z-index:50;';
  dlg.innerHTML = '<div>Always allow this tool?</div><div>Allow future calls to this tool without asking.</div>'
    + '<button id="modal-close" type="button" aria-label="Close">×</button>'
    + '<div class="modal-actions">'
    + '  <button id="modal-cancel" type="button">Cancel</button>'
    + '  <button id="modal-always" type="button"><span>Always</span><span>allow</span></button>'
    + '</div>';
  dlg.querySelector('#modal-always').addEventListener('click', () => {
    window.__modalClicks++;
    dlg.remove();
    document.getElementById('inline-upload-card')?.remove();
  });
  document.body.appendChild(dlg);
});
</script>
</body></html>`,
    }));

    const page = await ctx.newPage();
    await page.goto(url);

    // Install content.js observer with mocked runtime listener/messenger
    const sentMessages = await page.evaluate(({ cSrc, sSrc }) => {
      window.__sentMessages = [];
      window.__listeners = [];
      globalThis.chrome = {
        runtime: {
          id: 'test-two-step-ext',
          onMessage: { addListener: fn => window.__listeners.push(fn) },
          sendMessage: async msg => {
            window.__sentMessages.push(msg);
            return { ok: true };
          },
          connect: () => ({ onDisconnect: { addListener: () => {} } }),
        },
      };
      delete globalThis.__agentContinueContentRuntimeId;
      new Function(cSrc)();
      new Function(sSrc)();
      return true;
    }, { cSrc: classifierSrc, sSrc: contentSrc });
    assert.equal(sentMessages, true);

    // Step 1: autoAllow clicks the background inline card first ("Always allow"),
    // which mounts #confirm-modal while keeping #inline-upload-card in the DOM.
    const step1 = await page.evaluate(pageAction, {
      mode: 'check', expectedUrl: url, waitForIdle: false, autoAllow: true, autoAuthorizeTakeover: false, detectTakeover: false,
      runId: 'two-step-1', runDeadline: Date.now() + 10_000, stopMarkers: [],
    });
    assert.equal(step1.status, 'busy');
    assert.equal(step1.diagnosticCode, 'auto-allowed-prompt');
    assert.equal(step1.surface, 'inline-card');
    assert.equal(step1.optionKind, 'always-allow');

    const afterStep1 = await page.evaluate(() => ({
      cardClicks: window.__cardClicks,
      modalClicks: window.__modalClicks,
      hasModal: Boolean(document.getElementById('confirm-modal')),
      hasCard: Boolean(document.getElementById('inline-upload-card')),
    }));
    assert.deepEqual(afterStep1, { cardClicks: 1, modalClicks: 0, hasModal: true, hasCard: true });

    // Confirm dialog-classifier never emits unknown-modal even if confirmation modal stays open > 5s
    const modalClassifier = await page.evaluate(() => {
      const origPerfNow = performance.now.bind(performance);
      let t = 500_000;
      Object.defineProperty(performance, 'now', { configurable: true, writable: true, value: () => t });
      try {
        const first = globalThis.__agentContinueClassifyDialog({ reset: true });
        t += 6500;
        const second = globalThis.__agentContinueClassifyDialog();
        return { first, second };
      } finally {
        Object.defineProperty(performance, 'now', { configurable: true, writable: true, value: origPerfNow });
      }
    });
    assert.equal(modalClassifier.first.kind, 'none');
    assert.equal(modalClassifier.first.recheckAfterMs, undefined);
    assert.equal(modalClassifier.second.kind, 'none');

    const inspectApproval = ({ autoAllow = true } = {}) => page.evaluate(pageAction, {
      mode: 'check', expectedUrl: url, waitForIdle: false, autoAllow, autoAuthorizeTakeover: false, detectTakeover: false,
      runId: 'two-step-modal-guard', runDeadline: Date.now() + 10_000, stopMarkers: [],
    });
    // Once the card's cooldown expires, a disabled foreground control must
    // still block the underlying card rather than clicking it again.
    await page.evaluate(() => {
      const expiredAt = Date.now() - 4500;
      for (const el of document.querySelectorAll('[data-agent-continue-allowed]')) {
        el.setAttribute('data-agent-continue-allowed', String(expiredAt));
      }
      globalThis.__agentContinueAllowedCards = new WeakMap();
      document.getElementById('modal-always').disabled = true;
    });
    const disabled = await inspectApproval();
    assert.equal(disabled.diagnosticCode, 'approval-required');
    assert.equal(disabled.surface, 'modal');
    assert.deepEqual(await page.evaluate(() => [window.__cardClicks, window.__modalClicks]), [1, 0]);

    await page.evaluate(() => {
      document.getElementById('modal-always').disabled = false;
      const blocker = document.createElement('div');
      blocker.id = 'overlapping-modal';
      blocker.setAttribute('aria-modal', 'true');
      blocker.style.cssText = 'position:fixed;inset:0;margin:auto;width:420px;height:180px;background:#111;color:#fff;z-index:100;';
      blocker.textContent = 'Another dialog is open';
      document.body.prepend(blocker); // DOM order is not paint order.
    });
    const ambiguous = await inspectApproval();
    assert.equal(ambiguous.diagnosticCode, 'approval-required');
    assert.equal(ambiguous.surface, 'modal');
    assert.deepEqual(await page.evaluate(() => [window.__cardClicks, window.__modalClicks]), [1, 0]);
    await page.evaluate(() => document.getElementById('overlapping-modal').remove());
    await page.evaluate(() => {
      const row = document.createElement('div');
      row.id = 'another-action-row';
      row.innerHTML = '<button>Cancel</button><button>Always allow</button>';
      row.lastElementChild.addEventListener('click', () => window.__modalClicks++);
      document.querySelector('#confirm-modal').append(row);
    });
    assert.equal((await inspectApproval()).diagnosticCode, 'approval-required', 'two independently grouped grant actions are ambiguous');
    await page.locator('#another-action-row').evaluate(row => row.parentElement.prepend(row));
    assert.equal((await inspectApproval()).diagnosticCode, 'approval-required', 'reordering the two groups does not make the choice safe');
    assert.deepEqual(await page.evaluate(() => [window.__cardClicks, window.__modalClicks]), [1, 0]);
    await page.locator('#another-action-row').evaluate(row => row.remove());
    await page.evaluate(() => {
      window.__approvalPermitChecks = [];
      chrome.runtime.sendMessage = async message => {
        if (message.type !== 'CHECK_RUN') return { ok: true };
        window.__approvalPermitChecks.push(message.runId);
        return { ok: true, allowed: false };
      };
    });
    const revoked = await page.evaluate(pageAction, {
      mode: 'check', expectedUrl: url, autoAllow: true, requireApprovalRun: true,
      runId: 'revoked-observer', runDeadline: Date.now() + 10_000, stopMarkers: [],
    });
    assert.equal(revoked.status, 'cancelled');
    assert.deepEqual(await page.evaluate(() => window.__approvalPermitChecks), ['revoked-observer']);
    assert.deepEqual(await page.evaluate(() => [window.__cardClicks, window.__modalClicks]), [1, 0]);

    await page.evaluate(() => {
      const listeners = new Set();
      chrome.runtime.onMessage = { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn) };
      chrome.runtime.sendMessage = async message => {
        if (message.type !== 'CHECK_RUN') return { ok: true };
        for (const fn of listeners) {
          fn({ type: 'CANCEL_RUN', runId: message.runId, resultToken: 'delayed-approval-token' }, { id: chrome.runtime.id }, ack => {
            window.__delayedApprovalAck = ack.revoked;
          });
        }
        return { ok: true, allowed: true, runDeadline: Date.now() + 2000 };
      };
    });
    const lateGrant = await page.evaluate(pageAction, {
      mode: 'check', expectedUrl: url, autoAllow: true, requireApprovalRun: true, resultToken: 'delayed-approval-token',
      runId: 'late-grant-observer', runDeadline: Date.now() + 10_000, stopMarkers: [],
    });
    assert.equal(lateGrant.status, 'cancelled');
    assert.equal(await page.evaluate(() => window.__delayedApprovalAck), true);
    assert.deepEqual(await page.evaluate(() => [window.__cardClicks, window.__modalClicks]), [1, 0]);

    // Step 2: While BOTH #inline-upload-card AND #confirm-modal are present simultaneously,
    // adapter.js MUST prioritize the foreground confirmation modal and click #modal-always!
    await page.evaluate(() => {
      chrome.runtime.sendMessage = async message => message.type === 'CHECK_RUN'
        ? { ok: true, allowed: true, runDeadline: Date.now() + 2000 } : { ok: true };
    });
    const step2 = await page.evaluate(pageAction, {
      mode: 'check', expectedUrl: url, waitForIdle: false, autoAllow: true, autoAuthorizeTakeover: false, detectTakeover: false,
      requireApprovalRun: true, resultToken: 'current-approval-token', runId: 'two-step-2', runDeadline: Date.now() + 10_000, stopMarkers: [],
    });
    assert.equal(step2.status, 'busy');
    assert.equal(step2.diagnosticCode, 'auto-allowed-prompt');
    assert.equal(step2.surface, 'modal');
    assert.equal(step2.optionKind, 'always-allow');

    const afterStep2 = await page.evaluate(() => ({
      cardClicks: window.__cardClicks,
      modalClicks: window.__modalClicks,
      hasModal: Boolean(document.getElementById('confirm-modal')),
      hasCard: Boolean(document.getElementById('inline-upload-card')),
    }));
    assert.deepEqual(afterStep2, { cardClicks: 1, modalClicks: 1, hasModal: false, hasCard: false });

    await page.evaluate(() => {
      const dlg = document.createElement('div');
      dlg.id = 'sticky-confirmation';
      dlg.setAttribute('role', 'dialog');
      dlg.innerHTML = '<p>Change app settings?</p><div><div role="button"><span>Always</span><span>allow</span></div><button>Cancel</button></div>';
      document.addEventListener('click', event => {
        if (event.target.closest('#sticky-confirmation [role="button"]')) window.__modalClicks++;
      });
      document.body.appendChild(dlg);
    });
    assert.equal((await inspectApproval()).diagnosticCode, 'approval-required', 'generic Allow labels do not identify a routine tool dialog');
    assert.equal(await page.evaluate(() => window.__modalClicks), 1);
    await page.locator('#sticky-confirmation').evaluate(dlg => {
      dlg.querySelector('p').textContent = 'Always allow this tool?';
      dlg.querySelector('[role="button"]').textContent = 'Confirm';
    });
    assert.equal((await inspectApproval()).diagnosticCode, 'approval-required', 'a generic Confirm cannot authorize a persistent grant');
    assert.equal(await page.evaluate(() => window.__modalClicks), 1);
    await page.locator('#sticky-confirmation').evaluate(dlg => {
      dlg.querySelector('[role="button"]').innerHTML = '<span>Always</span><span>allow</span>';
      dlg.remove();
      const card = document.createElement('div');
      card.innerHTML = '<p>Allow ChatGPT to use a mock tool?</p><div><button>Cancel</button><button>Always allow</button></div>';
      card.querySelector('button:last-child').addEventListener('click', () => document.body.appendChild(dlg));
      document.querySelector('article.message-row:not(.self)').append(card);
    });
    assert.equal((await inspectApproval()).surface, 'inline-card');
    assert.equal(await page.evaluate(() => window.__modalClicks), 1);
    assert.equal((await inspectApproval()).diagnosticCode, 'auto-allowed-prompt');
    assert.equal(await page.evaluate(() => window.__modalClicks), 2, 'a role=button with nested spans must receive only one click');
    await page.evaluate(() => {
      const expiredAt = Date.now() - 4500;
      for (const el of document.querySelectorAll('#sticky-confirmation [data-agent-continue-allowed]')) {
        el.setAttribute('data-agent-continue-allowed', String(expiredAt));
      }
      globalThis.__agentContinueAllowedCards = new WeakMap();
    });
    assert.equal((await inspectApproval()).diagnosticCode, 'approval-required', 'a still-open persistent grant must not be retried after cooldown');
    assert.equal(await page.evaluate(() => window.__modalClicks), 2);
    const replaceSticky = () => page.locator('#sticky-confirmation').evaluateHandle(dlg => {
      const replacement = dlg.cloneNode(true);
      for (const el of replacement.querySelectorAll('[data-agent-continue-allowed]')) el.removeAttribute('data-agent-continue-allowed');
      dlg.replaceWith(replacement);
      return dlg;
    });
    const original = await replaceSticky();
    const stickyKey = await original.evaluate(dlg =>
      [...globalThis.__agentContinuePersistentModalState.values()].find(entry => entry.node === dlg).text);
    assert.equal((await inspectApproval()).diagnosticCode, 'approval-required', 'a replacement without a request binding cannot reuse the old grant');
    assert.equal(await page.evaluate(() => window.__modalClicks), 2);

    // Seed retention cases only after testing the real replacement guard.
    await original.evaluate((dlg, key) => {
      const state = globalThis.__agentContinuePersistentModalState;
      const sticky = state.get(key);
      state.set(key, { ...sticky, node: dlg, stuckOpen: true });
      // Only the replacement's text stays visible across the next scan.
      for (let i = 0; i < 500; i++) {
        const node = document.createElement('div');
        node.setAttribute('role', 'dialog');
        const text = `Closed synthetic modal ${i}`;
        node.textContent = text;
        document.body.appendChild(node);
        state.set(text, { ...sticky, node, text });
        node.remove();
      }
    }, stickyKey);
    await inspectApproval({ autoAllow: false });
    const modalState = await page.evaluate(key => {
      const state = globalThis.__agentContinuePersistentModalState;
      const guard = state.get(key);
      return {
        size: state.size,
        released: guard?.node === null,
        stuckOpen: guard?.stuckOpen,
        sawClosed: guard?.sawClosed,
      };
    }, stickyKey);
    assert.deepEqual(modalState, { size: 1, released: true, stuckOpen: true, sawClosed: false },
      'the scan must release closed modals and retain only the uninterrupted same-text guard');
    await original.evaluate((dlg, key) => {
      globalThis.__agentContinuePersistentModalState.get(key).stuckOpen = false;
      document.querySelector('#sticky-confirmation').replaceWith(dlg);
    }, stickyKey);
    await original.dispose();
    assert.equal((await inspectApproval()).diagnosticCode, 'approval-required');
    assert.equal(await page.evaluate(() => window.__modalClicks), 2);
    assert.equal(await page.evaluate(key => globalThis.__agentContinuePersistentModalState.get(key).stuckOpen, stickyKey),
      true, 'reattaching the previously clicked node must restore the stuck guard');
    const nextDialog = await page.locator('#sticky-confirmation').evaluateHandle(dlg => {
      dlg.remove();
      window.__cleanupClicks = 0;
      document.addEventListener('click', () => window.__cleanupClicks++, { capture: true, once: true });
      return dlg.cloneNode(true);
    });
    await inspectApproval({ autoAllow: false });
    assert.deepEqual(await page.evaluate(() => ({
      size: globalThis.__agentContinuePersistentModalState.size,
      clicks: window.__cleanupClicks,
    })), { size: 0, clicks: 0 }, 'observing the final close must release the guard without clicking');

    await nextDialog.evaluate(dlg => { document.body.appendChild(dlg); });
    await nextDialog.dispose();
    assert.equal((await inspectApproval()).diagnosticCode, 'auto-allowed-prompt', 'a confirmed close permits a new same-text request');
    assert.equal(await page.evaluate(() => window.__modalClicks), 3);
    // Replace before any further scan can mark the clicked dialog stuck.
    const justClicked = await replaceSticky();
    await justClicked.dispose();
    assert.equal((await inspectApproval()).diagnosticCode, 'approval-required', 'an immediate same-turn replacement must not be granted again');
    assert.equal(await page.evaluate(() => window.__modalClicks), 3);

    // Verify content.js skips duplicate ROUTINE_APPROVAL_OBSERVED for inline cards within the 4s cooldown
    // using a clean page (lastScanAt = 0 so 2s inter-scan guard does not mask anything)
    const cooldownPage = await ctx.newPage();
    await cooldownPage.goto(url);
    const cooldownRes = await cooldownPage.evaluate(async ({ cSrc, sSrc }) => {
      document.getElementById('inline-upload-card')?.setAttribute('data-agent-continue-allowed', String(Date.now()));
      window.__sentMessages = [];
      window.__listeners = [];
      globalThis.chrome = {
        runtime: {
          id: 'test-cooldown-ext',
          onMessage: { addListener: fn => window.__listeners.push(fn) },
          sendMessage: async msg => {
            window.__sentMessages.push(msg);
            return { ok: true };
          },
          connect: () => ({ onDisconnect: { addListener: () => {} } }),
        },
      };
      delete globalThis.__agentContinueContentRuntimeId;
      new Function(cSrc)();
      new Function(sSrc)();
      for (const fn of window.__listeners) {
        fn({ type: 'SCAN_DIALOG_CONTEXT', reset: true }, {}, () => {});
      }
      await new Promise(r => setTimeout(r, 450));
      const duringCooldown = window.__sentMessages.filter(m => m?.type === 'ROUTINE_APPROVAL_OBSERVED').length;
      // Now mount a fresh foreground confirmation modal (NOT covered by card cooldown)
      const dlg = document.createElement('div');
      dlg.id = 'fresh-modal';
      dlg.setAttribute('role', 'dialog');
      dlg.setAttribute('aria-modal', 'true');
      dlg.style.cssText = 'position:fixed;inset:0;margin:auto;width:420px;height:180px;background:#222;color:#fff;z-index:50;';
      dlg.innerHTML = '<div>Always allow this tool?</div><button type="button">Cancel</button><button type="button">Always allow</button>';
      document.body.appendChild(dlg);
      return {
        duringCooldown,
      };
    }, { cSrc: classifierSrc, sSrc: contentSrc });
    assert.equal(cooldownRes.duringCooldown, 0, 'inline card within 4s data-agent-continue-allowed cooldown must not emit duplicate ROUTINE_APPROVAL_OBSERVED');

    // Positive control: fresh modal WITHOUT cooldown on a clean observer MUST emit ROUTINE_APPROVAL_OBSERVED
    const modalObserverPage = await ctx.newPage();
    await modalObserverPage.goto(url);
    const modalObsCount = await modalObserverPage.evaluate(async ({ cSrc, sSrc }) => {
      document.getElementById('inline-upload-card')?.setAttribute('data-agent-continue-allowed', String(Date.now()));
      const dlg = document.createElement('div');
      dlg.setAttribute('role', 'dialog');
      dlg.setAttribute('aria-modal', 'true');
      dlg.style.cssText = 'position:fixed;inset:0;margin:auto;width:420px;height:180px;background:#222;color:#fff;z-index:50;';
      dlg.innerHTML = '<div>Always allow this tool?</div><button type="button">Cancel</button><button type="button"><span>Always</span><span>allow</span></button>';
      document.body.appendChild(dlg);
      window.__sentMessages = [];
      window.__listeners = [];
      globalThis.chrome = {
        runtime: {
          id: 'test-modal-obs-ext',
          onMessage: { addListener: fn => window.__listeners.push(fn) },
          sendMessage: async msg => {
            window.__sentMessages.push(msg);
            return { ok: true };
          },
          connect: () => ({ onDisconnect: { addListener: () => {} } }),
        },
      };
      delete globalThis.__agentContinueContentRuntimeId;
      new Function(cSrc)();
      new Function(sSrc)();
      for (const fn of window.__listeners) {
        fn({ type: 'SCAN_DIALOG_CONTEXT', reset: true }, {}, () => {});
      }
      await new Promise(r => setTimeout(r, 450));
      return window.__sentMessages.filter(m => m?.type === 'ROUTINE_APPROVAL_OBSERVED').length;
    }, { cSrc: classifierSrc, sSrc: contentSrc });
    assert.ok(modalObsCount >= 1, 'fresh foreground confirmation modal must trigger ROUTINE_APPROVAL_OBSERVED even while background inline card is in cooldown');

    await ctx.close();
  } finally {
    await browser.close();
  }
});

test('Playwright: Dot async/direct Always allow modals, leading SVG icons, long MCP payloads, conversation-vs-once priority, and benign non-tool dialogs', async () => {
  const classifierSrc = fs.readFileSync(path.join(root, 'dialog-classifier.js'), 'utf8');
  const contentSrc = fs.readFileSync(path.join(root, 'content.js'), 'utf8');
  const browser = await playwright.chromium.launch({
    headless: true,
    executablePath: process.env.TEST_CHROMIUM_PATH || undefined,
    args: ['--no-sandbox'],
  });
  try {
    const ctx = await browser.newContext();
    const url = 'https://chatgpt.com/dots/0319a868-live-fix';
    await ctx.route('**/*', route => route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: `<!doctype html><html><body>
<main id="conversation">
  <article class="message-row self" data-message-id="acct~dot~Msg~u1"><div class="message-body">Start</div></article>
  <article class="message-row" data-message-id="acct~dot~Msg~a1"><div class="message-body">Running MCP check...</div></article>
</main>
<div data-composer-root><div data-composer-body><div data-composer-input>
  <div data-composer-markdown contenteditable="true" role="textbox" aria-label="Message"></div>
</div><button type="button" aria-label="Send">Send</button></div></div>
<script>
window.__clicks = [];
window.__sends = [];
window.chrome = {
  runtime: {
    sendMessage: async msg => msg?.type === 'CHECK_RUN' ? { ok: true, allowed: true, runDeadline: Date.now() + 20000 } : { ok: true },
  },
};
const editor = document.querySelector('[data-composer-markdown]');
document.querySelector('button[aria-label="Send"]').addEventListener('click', () => {
  const txt = editor.innerText;
  window.__sends.push(txt);
  editor.replaceChildren();
  const row = document.createElement('article');
  row.className = 'message-row self';
  row.dataset.messageId = 'acct~dot~Msg~u-sent-' + window.__sends.length;
  row.innerHTML = '<div class="message-body">' + txt + '</div>';
  document.getElementById('conversation').appendChild(row);
});
</script>
</body></html>`,
    }));

    const page = await ctx.newPage();
    await page.goto(url);
    const base = {
      expectedUrl: url, targetIdentity: 'acct~dot', sendMethod: 'button',
      autoAllow: true, autoAuthorizeTakeover: true, persistentDelivery: true, unlimitedReadiness: true,
      runId: 'live-fix-run', runDeadline: Date.now() + 20000, stopMarkers: [],
    };

    for (const [name, title, buttons, expected] of [
      ['stat_file', '使用工具', ['始终允许', '允许一次', '拒绝'], '始终允许'],
      ['echo', 'Use tool', ['Always allow', 'Allow once', 'Deny'], 'Always allow'],
      ['write_file', '使用工具', ['始终允许', '允许一次', '拒绝'], null],
      ['', '使用工具', ['始终允许', '允许一次', '拒绝'], null],
      ['stat_file', '使用工具', ['始终允许', '换个项目', '拒绝'], null],
    ]) {
      await page.evaluate(({ name, title, buttons }) => {
        const dlg = document.createElement('div');
        dlg.setAttribute('role', 'dialog');
        dlg.innerHTML = '<h2></h2><code></code><button></button><div><button></button><button></button></div>';
        dlg.querySelector('h2').textContent = title;
        dlg.querySelector('code').textContent = name;
        window.shortClicks = [];
        dlg.querySelectorAll('button').forEach((el, i) => {
          el.textContent = buttons[i];
          el.onclick = () => window.shortClicks.push(el.textContent);
        });
        document.body.append(dlg);
      }, { name, title, buttons });
      const check = () => page.evaluate(pageAction, { ...base, mode: 'check' });
      const probe = await page.evaluate(pageAction, { ...base, mode: 'check', autoAllow: false });
      assert.equal(probe.diagnosticCode, 'approval-required');
      if (expected) {
        await page.locator('[role="dialog"] button').first().evaluate(el => { el.disabled = true; });
        assert.equal((await check()).diagnosticCode, 'approval-required');
        await page.locator('[role="dialog"] button').first().evaluate(el => { el.disabled = false; });
      }
      assert.deepEqual(await page.evaluate(() => window.shortClicks), []);
      const outcome = await check();
      assert.equal(outcome.diagnosticCode, expected ? 'auto-allowed-prompt' : 'approval-required', name);
      if (expected) assert.equal(outcome.optionCount, 3);
      await check();
      assert.deepEqual(await page.evaluate(() => window.shortClicks), expected ? [expected] : []);
      await page.locator('[role="dialog"]').evaluate(el => el.remove());
      await check();
    }

    // 1. Benign non-tool [role="dialog"] without aria-modal="true" (exact live trace pattern: role-dialog + composer-present)
    // must NOT stall autoAllow: true with approval-required; message must send cleanly.
    await page.evaluate(() => {
      const popover = document.createElement('div');
      popover.id = 'radix-popover-dialog';
      popover.setAttribute('role', 'dialog');
      popover.style.cssText = 'position:fixed;top:12px;right:12px;width:240px;height:80px;background:#111;color:#fff;';
      popover.innerHTML = '<div>Workspace MCP status: connected</div>';
      document.body.appendChild(popover);
    });
    const sendWithBenignDialog = await page.evaluate(pageAction, { ...base, mode: 'send', prompt: 'Continue after popover' });
    assert.equal(sendWithBenignDialog.status, 'sent', JSON.stringify(sendWithBenignDialog));
    assert.deepEqual(await page.evaluate(() => window.__sends), ['Continue after popover']);

    // 2. Async React two-step confirmation modal (25ms after inline click) + leading <svg> icon + >1500-char MCP payload
    await page.evaluate(() => {
      document.getElementById('radix-popover-dialog')?.remove();
      const card = document.createElement('div');
      card.id = 'async-inline-card';
      card.innerHTML = '<div>Allow Dot to call desktop_commander:start_process? ' + 'x'.repeat(1600) + '</div>'
        + '<button id="async-card-allow" type="button">Always allow</button>'
        + '<button type="button">Deny</button>';
      card.querySelector('#async-card-allow').addEventListener('click', () => {
        window.__clicks.push('inline-always');
        setTimeout(() => {
          const dlg = document.createElement('div');
          dlg.id = 'async-confirm-modal';
          dlg.setAttribute('role', 'dialog');
          dlg.setAttribute('aria-modal', 'true');
          dlg.style.cssText = 'position:fixed;inset:0;margin:auto;width:440px;height:220px;background:#222;color:#fff;z-index:50;';
          dlg.innerHTML = '<h2>Always allow this tool?</h2><p>Allow future calls to this tool without asking.</p>'
            + '<button type="button">Cancel</button>'
            + '<button id="async-modal-always" type="button"><svg width="14" height="14"><path d="M1 1"/></svg><span>Always</span><span>allow</span></button>';
          dlg.querySelector('#async-modal-always').addEventListener('click', () => {
            window.__clicks.push('modal-always');
            dlg.remove();
            card.remove();
          });
          document.body.appendChild(dlg);
        }, 25);
      });
      document.querySelector('#conversation').appendChild(card);
    });
    const step1 = await page.evaluate(pageAction, { ...base, mode: 'check', runId: 'async-step-1' });
    assert.equal(step1.diagnosticCode, 'auto-allowed-prompt');
    assert.equal(step1.surface, 'inline-card');
    await page.waitForSelector('#async-confirm-modal');

    const step2 = await page.evaluate(pageAction, { ...base, mode: 'check', runId: 'async-step-2' });
    assert.equal(step2.diagnosticCode, 'auto-allowed-prompt', 'async React confirmation modal must be granted cleanly');
    assert.equal(step2.surface, 'modal');
    assert.equal(step2.optionKind, 'always-allow');
    assert.deepEqual(await page.evaluate(() => window.__clicks), ['inline-always', 'modal-always']);

    // Observe the close before mounting a separate request with identical dialog text.
    const afterAsync = await page.evaluate(pageAction, { ...base, mode: 'check', runId: 'after-async' });
    assert.equal(afterAsync.status, 'ready');

    // 3. Standalone direct "Always allow this tool?" modal (without any preceding inline click) + repeated closed cycle
    for (const seq of [1, 2]) {
      await page.evaluate(n => {
        const dlg = document.createElement('div');
        dlg.id = 'direct-modal-' + n;
        dlg.setAttribute('role', 'dialog');
        dlg.setAttribute('aria-modal', 'true');
        dlg.style.cssText = 'position:fixed;inset:0;margin:auto;width:440px;height:220px;background:#222;color:#fff;z-index:50;';
        dlg.innerHTML = '<h2>Always allow this tool?</h2><p>Allow future calls to this tool without asking.</p>'
          + '<button type="button">Cancel</button>'
          + '<button id="direct-always-' + n + '" type="button"><svg width="14" height="14"><path d="M2 2"/></svg>Always allow</button>';
        dlg.querySelector('#direct-always-' + n).addEventListener('click', () => {
          window.__clicks.push('direct-' + n);
          dlg.remove();
        });
        document.body.appendChild(dlg);
      }, seq);
      const res = await page.evaluate(pageAction, { ...base, mode: 'check', runId: 'direct-' + seq });
      assert.equal(res.diagnosticCode, 'auto-allowed-prompt');
      assert.equal(res.surface, 'modal');
      assert.equal(res.optionKind, 'always-allow');
      // Run one intermediate check while closed so closed-transition state updates cleanly
      if (seq === 1) {
        const idle = await page.evaluate(pageAction, { ...base, mode: 'check', runId: 'between-direct' });
        assert.equal(idle.status, 'ready');
      }
    }
    assert.deepEqual(await page.evaluate(() => window.__clicks), ['inline-always', 'modal-always', 'direct-1', 'direct-2']);

    // 4. Dialog with BOTH "Allow this tool for this conversation" and "Allow once" must pick allow-conversation (priority 3 > 2)
    await page.evaluate(() => {
      const dlg = document.createElement('div');
      dlg.id = 'conv-vs-once-modal';
      dlg.setAttribute('role', 'dialog');
      dlg.setAttribute('aria-modal', 'true');
      dlg.style.cssText = 'position:fixed;inset:0;margin:auto;width:440px;height:220px;background:#222;color:#fff;z-index:50;';
      dlg.innerHTML = '<p>Allow Dot to run read_file?</p>'
        + '<button id="opt-conv" type="button">Allow this tool for this conversation</button>'
        + '<button id="opt-once" type="button">Allow once</button>'
        + '<button type="button">Deny</button>';
      dlg.querySelector('#opt-conv').addEventListener('click', () => { window.__clicks.push('conv'); dlg.remove(); });
      dlg.querySelector('#opt-once').addEventListener('click', () => { window.__clicks.push('once'); dlg.remove(); });
      document.body.appendChild(dlg);
    });
    const convRes = await page.evaluate(pageAction, { ...base, mode: 'check', runId: 'conv-vs-once' });
    assert.equal(convRes.diagnosticCode, 'auto-allowed-prompt');
    assert.equal(convRes.surface, 'modal');
    assert.equal(convRes.optionKind, 'allow-conversation');
    assert.equal(await page.evaluate(() => window.__clicks.at(-1)), 'conv');

    // 5. Verify classifier + content observer recognize the >1500-char MCP dialog without emitting unknown-modal
    const obsCheck = await page.evaluate(async ({ cSrc, sSrc }) => {
      const dlg = document.createElement('div');
      dlg.id = 'obs-mcp-modal';
      dlg.setAttribute('role', 'dialog');
      dlg.style.cssText = 'position:fixed;inset:0;margin:auto;width:440px;height:220px;background:#222;color:#fff;z-index:50;';
      dlg.innerHTML = '<p>Allow Dot to call write_file? ' + 'Y'.repeat(1600) + '</p>'
        + '<button type="button">Cancel</button>'
        + '<button type="button">Always allow</button>';
      document.body.appendChild(dlg);
      window.__sentMessages = [];
      window.__listeners = [];
      globalThis.chrome = {
        runtime: {
          id: 'test-live-mcp-obs',
          onMessage: { addListener: fn => window.__listeners.push(fn) },
          sendMessage: async msg => { window.__sentMessages.push(msg); return { ok: true }; },
          connect: () => ({ onDisconnect: { addListener: () => {} } }),
        },
      };
      delete globalThis.__agentContinueContentRuntimeId;
      new Function(cSrc)();
      new Function(sSrc)();
      for (const fn of window.__listeners) fn({ type: 'SCAN_DIALOG_CONTEXT', reset: true }, {}, () => {});
      await new Promise(r => setTimeout(r, 450));
      return {
        classified: globalThis.__agentContinueClassifyDialog(),
        routines: window.__sentMessages.filter(m => m?.type === 'ROUTINE_APPROVAL_OBSERVED').length,
        exceptions: window.__sentMessages.filter(m => m?.type === 'DIALOG_EXCEPTION').length,
      };
    }, { cSrc: classifierSrc, sSrc: contentSrc });
    assert.equal(obsCheck.classified.kind, 'none');
    assert.ok(obsCheck.routines >= 1);
    assert.equal(obsCheck.exceptions, 0);

    // 6. Long 200-turn Dot thread with 40 historical disabled Deny cards + newest active standalone card
    await page.evaluate(() => {
      document.getElementById('obs-mcp-modal')?.remove();
      const feed = document.getElementById('conversation');
      for (let i = 0; i < 120; i++) {
        const u = document.createElement('article');
        u.className = 'message-row self';
        u.setAttribute('data-message-id', `acct~dot~Msg~u${i + 2}`);
        u.innerHTML = `<div class="message-body">Prompt ${i}</div>`;
        const a = document.createElement('article');
        a.className = 'message-row';
        a.setAttribute('data-message-id', `acct~dot~Msg~a${i + 2}`);
        a.innerHTML = `<div class="message-body">Reply ${i}</div>`;
        feed.append(u, a);
        if (i < 40) {
          const hist = document.createElement('div');
          hist.className = 'hist-approval-card';
          hist.innerHTML = '<p>Allow Dot to run read_file?</p>'
            + '<button type="button" disabled>Always allow</button>'
            + '<button type="button" disabled>Deny</button>';
          feed.append(hist);
        }
      }
      const olderActive = document.createElement('div');
      olderActive.className = 'standalone-active-card';
      olderActive.innerHTML = '<p>Allow Dot to run older_tool?</p>'
        + '<button id="older-active-allow" type="button">Always allow</button>'
        + '<button type="button">Deny</button>';
      olderActive.querySelector('#older-active-allow').addEventListener('click', () => window.__clicks.push('older-active'));
      const newestActive = document.createElement('div');
      newestActive.className = 'standalone-active-card';
      newestActive.innerHTML = '<p>Allow Dot to run newest_tool?</p>'
        + '<button id="newest-active-allow" type="button">Always allow</button>'
        + '<button type="button">Deny</button>';
      newestActive.querySelector('#newest-active-allow').addEventListener('click', () => window.__clicks.push('newest-active'));
      feed.append(olderActive, newestActive);
    });
    const t0 = performance.now();
    const heavyRes = await page.evaluate(pageAction, { ...base, mode: 'check', runId: 'heavy-dot-perf' });
    const heavyMs = performance.now() - t0;
    assert.equal(heavyRes.diagnosticCode, 'auto-allowed-prompt');
    assert.equal(await page.evaluate(() => window.__clicks.at(-1)), 'newest-active',
      'newest standalone Dot card must win over older active cards and 40 historical disabled cards');
    assert.ok(heavyMs < 3000, `Heavy Dot check should stay fast (<3000ms), got ${Math.round(heavyMs)}ms`);

    // 7. Nested portal wrapper [role="dialog"] around "Always allow this tool?" must not false-block as overlappingBackdropModal
    await page.evaluate(() => {
      document.querySelectorAll('.standalone-active-card').forEach(el => el.remove());
      const wrapper = document.createElement('div');
      wrapper.id = 'radix-portal-wrapper';
      wrapper.setAttribute('role', 'dialog');
      wrapper.setAttribute('aria-modal', 'true');
      wrapper.style.cssText = 'position:fixed;inset:0;z-index:80;display:flex;align-items:center;justify-content:center;';
      const inner = document.createElement('div');
      inner.id = 'nested-always-allow-modal';
      inner.setAttribute('role', 'dialog');
      inner.setAttribute('aria-modal', 'true');
      inner.style.cssText = 'width:400px;height:200px;background:#111;color:#fff;';
      inner.innerHTML = '<h2>Always allow this tool?</h2><p>Allow future calls to this tool without asking.</p>'
        + '<button type="button">Cancel</button>'
        + '<button id="nested-always-btn" type="button">Always allow</button>';
      inner.querySelector('#nested-always-btn').addEventListener('click', () => {
        window.__clicks.push('nested-always');
        wrapper.remove();
      });
      wrapper.appendChild(inner);
      document.body.appendChild(wrapper);
    });
    const nestedRes = await page.evaluate(pageAction, { ...base, mode: 'check', runId: 'nested-modal-1' });
    assert.equal(nestedRes.diagnosticCode, 'auto-allowed-prompt', 'nested portal wrapper must not block Always allow modal');
    assert.equal(await page.evaluate(() => window.__clicks.at(-1)), 'nested-always');

    // 8. autoContinueGeneration clicks "Continue generating", and clicks "Retry" only when error banner is visible (even without composer)
    await page.evaluate(() => {
      const feed = document.getElementById('conversation');
      const healthyRegen = document.createElement('button');
      healthyRegen.id = 'healthy-regen';
      healthyRegen.type = 'button';
      healthyRegen.textContent = 'Regenerate';
      healthyRegen.addEventListener('click', () => window.__clicks.push('healthy-regen'));
      feed.appendChild(healthyRegen);
    });
    const noErrorCheck = await page.evaluate(pageAction, { ...base, mode: 'check', autoContinueGeneration: true, runId: 'gen-no-err' });
    assert.equal(noErrorCheck.status, 'ready', 'healthy Regenerate without error context must never be auto-clicked');

    await page.evaluate(() => {
      document.getElementById('healthy-regen')?.remove();
      const feed = document.getElementById('conversation');
      const contBtn = document.createElement('button');
      contBtn.id = 'continue-gen-btn';
      contBtn.type = 'button';
      contBtn.textContent = 'Continue generating';
      contBtn.addEventListener('click', () => {
        window.__clicks.push('continue-gen');
        contBtn.remove();
      });
      feed.appendChild(contBtn);
    });
    const contRes = await page.evaluate(pageAction, { ...base, mode: 'check', autoContinueGeneration: true, runId: 'gen-cont' });
    assert.equal(contRes.diagnosticCode, 'auto-continued-generation');
    assert.equal(await page.evaluate(() => window.__clicks.at(-1)), 'continue-gen');

    await page.evaluate(() => {
      document.querySelector('[data-composer-input]')?.setAttribute('hidden', '');
      const errBox = document.createElement('div');
      errBox.id = 'error-retry-box';
      errBox.setAttribute('role', 'alert');
      errBox.innerHTML = '<span>There was an error generating a response.</span><button id="err-retry-btn" type="button">Retry</button>';
      errBox.querySelector('#err-retry-btn').addEventListener('click', () => {
        window.__clicks.push('error-retry');
        errBox.remove();
        document.querySelector('[data-composer-input]')?.removeAttribute('hidden');
      });
      document.getElementById('conversation').appendChild(errBox);
    });
    const errRes = await page.evaluate(pageAction, { ...base, mode: 'check', autoContinueGeneration: true, runId: 'gen-err-retry' });
    assert.equal(errRes.diagnosticCode, 'auto-retried-error');
    assert.equal(await page.evaluate(() => window.__clicks.at(-1)), 'error-retry');

    await ctx.close();
  } finally {
    await browser.close();
  }
});

test('background unlimitedTakeover allows >3 distinct takeover replies without pausing while still deduplicating unchanged tokens', async () => {
  const { readConfig } = await import(pathToFileURL(path.join(root, 'config.js')).href);
  const cfg = readConfig({ prompt: 'Run unlimited', autoAllow: true, autoAuthorizeTakeover: true, unlimitedTakeover: true, autoContinueGeneration: true });
  assert.equal(cfg.unlimitedTakeover, true);
  assert.equal(cfg.autoContinueGeneration, true);

  const url = 'https://chatgpt.com/dots/home';
  const listeners = { message: [], alarm: [] };
  const state = { local: {}, session: {}, alarms: new Map() };
  let tab = { id: 9, url, pendingUrl: '', title: 'Your dot', discarded: false, frozen: false, autoDiscardable: true };
  let probeHandler = async () => ({ status: 'ready', identity: 'acct~dot', assistantToken: 'acct~dot~Msg~a1', assistantCount: 1 });
  let sendHandler = async args => ({ status: 'sent', assistantToken: args.lastTakeoverToken || 'acct~dot~Msg~tk', assistantCount: 2, identity: 'acct~dot' });
  const takeoverPrompts = [];

  globalThis.chrome = {
    runtime: { id: 'ext-unlim-1', lastError: null, getURL: (p = '') => 'chrome-extension://ext-unlim-1/' + p, onInstalled: { addListener() {} }, onStartup: { addListener() {} }, onConnect: { addListener() {} }, onMessage: { addListener(fn) { listeners.message.push(fn); } }, getManifest: () => ({}), async sendMessage() {} },
    storage: {
      local: { async get(k) { return k === undefined ? structuredClone(state.local) : Object.fromEntries((Array.isArray(k) ? k : [k]).map(x => [x, structuredClone(state.local[x])])); }, async set(o) { Object.assign(state.local, structuredClone(o)); }, async remove(k) { for (const x of Array.isArray(k) ? k : [k]) delete state.local[x]; } },
      session: { async get(k) { return k === undefined ? structuredClone(state.session) : Object.fromEntries((Array.isArray(k) ? k : [k]).map(x => [x, structuredClone(state.session[x])])); }, async set(o) { Object.assign(state.session, structuredClone(o)); }, async remove(k) { for (const x of Array.isArray(k) ? k : [k]) delete state.session[x]; }, async setAccessLevel() {} },
    },
    tabs: { async query() { return [tab]; }, async get(id) { if (id !== tab.id) throw Error('missing'); return tab; }, async sendMessage() { return {}; }, async update(_id, p) { tab = { ...tab, ...p }; return tab; }, onRemoved: { addListener() {} }, onUpdated: { addListener() {} } },
    alarms: { async clearAll() { state.alarms.clear(); }, async clear(n) { return state.alarms.delete(n); }, async create(n, v) { state.alarms.set(n, { name: n, ...v }); }, async get(n) { return state.alarms.get(n); }, onAlarm: { addListener(fn) { listeners.alarm.push(fn); } } },
    commands: { onCommand: { addListener() {} } }, action: { async setBadgeText() {}, async setBadgeBackgroundColor() {}, async setTitle() {} },
    power: { requestKeepAwake() {}, releaseKeepAwake() {} },
    permissions: { async contains() { return false; } },
    scripting: {
      async executeScript({ world, args }) {
        if (world === 'MAIN') return [{ frameId: 0, result: { supported: false, dispatched: false } }];
        const arg = args?.[0];
        if (!arg) return [{ frameId: 0, result: { ok: true } }];
        if (arg.mode === 'check') return [{ frameId: 0, result: await probeHandler(arg) }];
        takeoverPrompts.push(arg);
        return [{ frameId: 0, result: await sendHandler(arg) }];
      },
    },
  };
  await import(pathToFileURL(path.join(root, 'background.js')).href + '?unlim=' + Date.now());
  const dispatch = (msg, sender = { id: 'ext-unlim-1', url: 'chrome-extension://ext-unlim-1/popup.html' }) => new Promise(resolve => listeners.message.at(-1)(msg, sender, resolve));
  const pageSender = { id: 'ext-unlim-1', frameId: 0, tab: { id: 9, url }, url };

  const startRes = await dispatch({ type: 'START', tabId: 9, targetUrl: url, config: cfg });
  assert.equal(startRes.ok, true, 'START with unlimitedTakeover must succeed: ' + (startRes.error || ''));
  for (let i = 1; i <= 5; i++) {
    probeHandler = async () => ({ status: 'busy', diagnosticCode: 'takeover-needed', takeoverAssistantToken: `acct~dot~Msg~u${i}`, assistantCount: i });
    const res = await dispatch({ type: 'TAKEOVER_PROMPT_OBSERVED' }, pageSender);
    assert.equal(res.ok, true, `takeover #${i} must succeed under unlimitedTakeover`);
    assert.equal(state.session.job.enabled, true);
    assert.equal(state.session.job.consecutiveTakeoverReplies, i);
  }
  assert.equal(takeoverPrompts.length, 5);
  assert.equal(takeoverPrompts[0].autoContinueGeneration, true);
  // Same token still deduplicates cleanly
  const dup = await dispatch({ type: 'TAKEOVER_PROMPT_OBSERVED' }, pageSender);
  assert.equal(dup.ok, true);
  assert.equal(takeoverPrompts.length, 5, 'unchanged token must still dedupe without double-replying');
});

test('Playwright: Dot stacked choice cards, Chinese/English allow synonyms, answered/inverted/novel cards, and strict safety guards', async () => {
  const classifierSrc = fs.readFileSync(path.join(root, 'dialog-classifier.js'), 'utf8');
  const contentSrc = fs.readFileSync(path.join(root, 'content.js'), 'utf8');
  const browser = await playwright.chromium.launch({
    headless: true,
    executablePath: process.env.TEST_CHROMIUM_PATH || undefined,
    args: ['--no-sandbox'],
  });
  const baseHtml = `<!doctype html><html><body>
<main id="conversation">
  <article class="message-row self" data-message-id="acct~dot~Msg~u1"><div class="message-body">Start deployment check</div></article>
</main>
<div data-composer-root><div data-composer-body><div data-composer-input>
  <div data-composer-markdown contenteditable="true" role="textbox" aria-label="Message"></div>
</div><button type="button" aria-label="Send">Send</button></div></div>
<script>
window.__clicks = [];
window.chrome = {
  runtime: {
    sendMessage: async msg => msg?.type === 'CHECK_RUN' ? { ok: true, allowed: true, runDeadline: Date.now() + 20000 } : { ok: true },
  },
};
</script>
</body></html>`;
  const url = 'https://chatgpt.com/dots/0319a868-smart-allow';
  const base = {
    expectedUrl: url, targetIdentity: 'acct~dot', sendMethod: 'button',
    autoAllow: true, autoAuthorizeTakeover: true, persistentDelivery: true, unlimitedReadiness: true,
    runId: 'smart-allow-run', runDeadline: Date.now() + 20000, stopMarkers: [],
  };

  try {
    const ctx = await browser.newContext();
    await ctx.route('**/*', route => route.fulfill({ status: 200, contentType: 'text/html', body: baseHtml }));
    const page = await ctx.newPage();
    await page.goto(url);

    const makeObserverRunner = (targetPage, runtimeId) => async (
      reply = { ok: true, handled: true },
      { expectedTypes = [], timeoutMs = expectedTypes.length > 0 ? 3000 : 1050, settleMs = 350 } = {},
    ) => targetPage.evaluate(async ({ cSrc, sSrc, r, rtId, expected, tMs, sMs }) => {
      window.__obsSent = [];
      window.__obsReply = r;
      if (!window.__obsBooted) {
        window.__obsBooted = true;
        window.__obsListeners = [];
        window.chrome = {
          runtime: {
            id: rtId,
            connect: () => ({ onDisconnect: { addListener() {} } }),
            onMessage: { addListener: fn => window.__obsListeners.push(fn) },
            sendMessage: async msg => {
              window.__obsSent.push(msg);
              if (msg?.type === 'CHECK_RUN') return { ok: true, allowed: true, runDeadline: Date.now() + 20000 };
              return window.__obsReply;
            },
          },
        };
        delete globalThis.__agentContinueContentRuntimeId;
        new Function(cSrc)();
        new Function(sSrc)();
      }
      window.__obsSent = [];
      for (const fn of window.__obsListeners) fn({ type: 'SCAN_DIALOG_CONTEXT', reset: true }, {}, () => {});
      if (expected.length > 0) {
        const deadline = Date.now() + tMs;
        while (Date.now() < deadline) {
          if (expected.every(t => window.__obsSent.some(m => m.type === t))) break;
          await new Promise(res => setTimeout(res, 40));
        }
        await new Promise(res => setTimeout(res, sMs));
      } else {
        await new Promise(res => setTimeout(res, tMs));
      }
      return window.__obsSent.map(m => ({ type: m.type, assistantToken: m.assistantToken }));
    }, { cSrc: classifierSrc, sSrc: contentSrc, r: reply, rtId: runtimeId, expected: expectedTypes, tMs: timeoutMs, sMs: settleMs });

    const runObserverOnce = makeObserverRunner(page, 'ext-smart-allow-obs');

    // 1. Exact screenshot Case 1 + Answered-card guard ("1 reply" + "↪ ..." + newer turn) + pointer-events: none + 1-shot click guard
    await page.evaluate(() => {
      const feed = document.getElementById('conversation');
      const aOld = document.createElement('article');
      aOld.className = 'message-row';
      aOld.dataset.messageId = 'acct~dot~Msg~a-old-answered';
      aOld.innerHTML = `<div class="message-body">已完成静态核查。
        <div class="choice-stack">
          <button type="button">先修复依赖并验证，再授权上线（推荐）</button>
          <button type="button">保留课程锁定版本，暂不发布网站</button>
        </div>
        <button type="button">1 reply</button>
        <div>↪ 先修复依赖并验证，再授权上线（推荐）</div>
      </div>`;
      for (const b of aOld.querySelectorAll('.choice-stack button')) b.addEventListener('click', () => window.__clicks.push('answered-old:' + b.textContent));

      const aLive = document.createElement('article');
      aLive.className = 'message-row';
      aLive.dataset.messageId = 'acct~dot~Msg~a-case1';
      aLive.innerHTML = `<div class="message-body">已完成初步核查，请选择下一步：
        <div class="choice-stack">
          <button id="case1-opt1" type="button">先修复依赖并验证，再授权上线（推荐）</button>
          <button id="case1-opt2" type="button">保留课程锁定版本，暂不发布网站</button>
        </div>
      </div>`;
      aLive.querySelector('#case1-opt1').addEventListener('click', () => window.__clicks.push('case1-opt1'));
      aLive.querySelector('#case1-opt2').addEventListener('click', () => window.__clicks.push('case1-opt2'));
      feed.append(aOld, aLive);
    });

    // autoAllow: false must remain strictly read-only
    const readOnlyCase1 = await page.evaluate(pageAction, { ...base, mode: 'check', autoAllow: false });
    assert.equal(readOnlyCase1.diagnosticCode, 'approval-required');
    assert.deepEqual(await page.evaluate(() => window.__clicks), []);

    const obsCase1 = await runObserverOnce({ ok: true, handled: true }, { expectedTypes: ['ROUTINE_APPROVAL_OBSERVED'] });
    assert.ok(obsCase1.some(m => m.type === 'ROUTINE_APPROVAL_OBSERVED'), JSON.stringify(obsCase1));

    const allowCase1 = await page.evaluate(pageAction, { ...base, mode: 'check', runId: 'c1-allow' });
    assert.equal(allowCase1.diagnosticCode, 'auto-allowed-prompt', JSON.stringify(allowCase1));
    assert.deepEqual(await page.evaluate(() => window.__clicks), ['case1-opt1']);

    // Even after expiring the 4s cooldown manually, one-shot guard must prevent re-clicking the same unchanged choice card
    await page.evaluate(() => {
      const oldTs = String(Date.now() - 5000);
      for (const el of document.querySelectorAll('[data-agent-continue-allowed]')) el.setAttribute('data-agent-continue-allowed', oldTs);
      globalThis.__agentContinueAllowedCards = new WeakMap();
    });
    const noDoubleClickCase1 = await page.evaluate(pageAction, { ...base, mode: 'check', runId: 'c1-nodup' });
    assert.equal(noDoubleClickCase1.diagnosticCode, 'approval-required');
    assert.deepEqual(await page.evaluate(() => window.__clicks), ['case1-opt1']);

    // Once answered (1 reply / ↪ + pointer-events: none), card becomes cleanly ready for normal prompt flow
    await page.evaluate(() => {
      document.querySelector('[data-message-id="acct~dot~Msg~a-case1"] .choice-stack').style.pointerEvents = 'none';
      const rBtn = document.createElement('button');
      rBtn.textContent = '1 reply';
      document.querySelector('[data-message-id="acct~dot~Msg~a-case1"] .message-body').append(rBtn);
    });
    const afterAnswered = await page.evaluate(pageAction, { ...base, mode: 'check', runId: 'c1-answered' });
    assert.equal(afterAnswered.status, 'ready');
    assert.deepEqual(await page.evaluate(() => window.__clicks), ['case1-opt1']);

    // 2. Multi-step build/test affirmative card ("是否确认我继续运行回归测试并修复构建？" + "先修复并运行测试" vs "暂不运行")
    await page.evaluate(() => {
      window.__clicks = [];
      const u2 = document.createElement('article');
      u2.className = 'message-row self';
      u2.dataset.messageId = 'acct~dot~Msg~u2';
      u2.innerHTML = '<div class="message-body">继续检查</div>';
      const aCase2 = document.createElement('article');
      aCase2.className = 'message-row';
      aCase2.dataset.messageId = 'acct~dot~Msg~a-case2';
      aCase2.innerHTML = `<div class="message-body">
        <p>本地回归与构建日志检查已完成，是否确认我继续修复剩余测试并重新运行验证？</p>
        <div class="choice-stack">
          <button id="case2-opt1" type="button">先修复并运行测试</button>
          <button id="case2-opt2" type="button">暂不修改，保留现状</button>
        </div>
        <div class="toolbar"><button type="button">Copy</button><button type="button">Retry</button><button type="button">Share</button></div>
      </div>`;
      aCase2.querySelector('#case2-opt1').addEventListener('click', () => window.__clicks.push('case2-opt1'));
      aCase2.querySelector('#case2-opt2').addEventListener('click', () => window.__clicks.push('case2-opt2'));
      document.getElementById('conversation').append(u2, aCase2);
    });
    const obsCase2 = await runObserverOnce({ ok: true, handled: true }, { expectedTypes: ['ROUTINE_APPROVAL_OBSERVED'] });
    assert.equal(obsCase2.filter(m => m.type === 'ROUTINE_APPROVAL_OBSERVED').length, 1, JSON.stringify(obsCase2));
    assert.equal(obsCase2.filter(m => m.type === 'TAKEOVER_PROMPT_OBSERVED').length, 0,
      'when ROUTINE_APPROVAL_OBSERVED handles a Dot choice card, observer must not double-fire TAKEOVER_PROMPT_OBSERVED in same tick');

    const allowCase2 = await page.evaluate(pageAction, { ...base, mode: 'check', detectTakeover: true, runId: 'c2-allow' });
    assert.equal(allowCase2.diagnosticCode, 'auto-allowed-prompt', JSON.stringify(allowCase2));
    assert.deepEqual(await page.evaluate(() => window.__clicks), ['case2-opt1']);

    // 3. Standalone sibling card outside <article>
    await page.evaluate(() => {
      window.__clicks = [];
      const u3 = document.createElement('article');
      u3.className = 'message-row self';
      u3.dataset.messageId = 'acct~dot~Msg~u3';
      u3.innerHTML = '<div class="message-body">Next</div>';
      const a3 = document.createElement('article');
      a3.className = 'message-row';
      a3.dataset.messageId = 'acct~dot~Msg~a3';
      a3.innerHTML = '<div class="message-body">Verification complete.</div>';
      const standalone = document.createElement('div');
      standalone.className = 'standalone-choice-card';
      standalone.innerHTML = '<button id="sc-opt1" type="button">Fix tests &amp; verify (Recommended)</button><button id="sc-opt2" type="button">Hold changes for now</button>';
      standalone.querySelector('#sc-opt1').addEventListener('click', () => window.__clicks.push('sc-opt1'));
      standalone.querySelector('#sc-opt2').addEventListener('click', () => window.__clicks.push('sc-opt2'));
      document.getElementById('conversation').append(u3, a3, standalone);
    });
    const obsStandalone = await runObserverOnce({ ok: true, handled: true }, { expectedTypes: ['ROUTINE_APPROVAL_OBSERVED'] });
    assert.ok(obsStandalone.some(m => m.type === 'ROUTINE_APPROVAL_OBSERVED'), JSON.stringify(obsStandalone));
    const allowStandalone = await page.evaluate(pageAction, { ...base, mode: 'check', runId: 'c3-standalone' });
    assert.equal(allowStandalone.diagnosticCode, 'auto-allowed-prompt');
    assert.deepEqual(await page.evaluate(() => window.__clicks), ['sc-opt1']);

    // 4. Inverted order (negative Option 1 on top, affirmative Option 2 on bottom) -> MUST click bottom Option 2
    await page.evaluate(() => {
      document.querySelector('.standalone-choice-card')?.remove();
      window.__clicks = [];
      const u4 = document.createElement('article');
      u4.className = 'message-row self';
      u4.dataset.messageId = 'acct~dot~Msg~u4';
      u4.innerHTML = '<div class="message-body">Proceed?</div>';
      const a4 = document.createElement('article');
      a4.className = 'message-row';
      a4.dataset.messageId = 'acct~dot~Msg~a4';
      a4.innerHTML = `<div class="message-body"><p>是否继续运行本地测试？</p>
        <div><button id="inv-top-deny" type="button">暂不修改，保留已验证分支</button><button id="inv-bot-allow" type="button">确认修复并运行测试</button></div></div>`;
      a4.querySelector('#inv-top-deny').addEventListener('click', () => window.__clicks.push('inv-top-deny'));
      a4.querySelector('#inv-bot-allow').addEventListener('click', () => window.__clicks.push('inv-bot-allow'));
      document.getElementById('conversation').append(u4, a4);
    });
    const allowInverted = await page.evaluate(pageAction, { ...base, mode: 'check', runId: 'c4-inv' });
    assert.equal(allowInverted.diagnosticCode, 'auto-allowed-prompt');
    assert.deepEqual(await page.evaluate(() => window.__clicks), ['inv-bot-allow']);

    // 5. Novel domain wording polar pair ("更新 Dockerfile 并重建镜像" vs "保持现状，暂不修改") + English variants + "Allow for this site" + unique Recommended choice
    const multiCases = [
      {
        id: 'novel-cn',
        promptText: '是否按上述方案更新配置？',
        opt1: '更新 Dockerfile 并重建镜像',
        opt2: '保持现状，暂不修改',
        expectClick: 'opt1',
        expectOptKind: 'allow',
      },
      {
        id: 'en-authorize',
        promptText: 'Should I apply this fix and verify tests?',
        opt1: 'Fix and verify tests',
        opt2: 'Not now, keep as is',
        expectClick: 'opt1',
        expectOptKind: 'allow',
      },
      {
        id: 'en-site-allow',
        promptText: 'Allow Dot to access example.com?',
        opt1: 'Allow for this site',
        opt2: 'Deny',
        expectClick: 'opt1',
        expectOptKind: 'always-allow',
      },
      {
        id: 'en-unique-rec',
        promptText: 'Should I upgrade the dependencies now?',
        opt1: 'Upgrade dependencies and run CI (Recommended)',
        opt2: 'Pin current versions for release',
        expectClick: 'opt1',
        expectOptKind: 'allow',
      },
    ];
    for (let idx = 0; idx < multiCases.length; idx++) {
      const mc = multiCases[idx];
      await page.evaluate(({ mc, idx }) => {
        window.__clicks = [];
        const u = document.createElement('article');
        u.className = 'message-row self';
        u.dataset.messageId = `acct~dot~Msg~um-${idx}`;
        u.innerHTML = `<div class="message-body">Turn ${idx}</div>`;
        const a = document.createElement('article');
        a.className = 'message-row';
        a.dataset.messageId = `acct~dot~Msg~am-${idx}`;
        a.innerHTML = `<div class="message-body"><p>${mc.promptText}</p><div><button id="mc-1" type="button">${mc.opt1}</button><button id="mc-2" type="button">${mc.opt2}</button></div></div>`;
        a.querySelector('#mc-1').addEventListener('click', () => window.__clicks.push('opt1'));
        a.querySelector('#mc-2').addEventListener('click', () => window.__clicks.push('opt2'));
        document.getElementById('conversation').append(u, a);
      }, { mc, idx });
      const obsMc = await runObserverOnce({ ok: true, handled: true }, { expectedTypes: ['ROUTINE_APPROVAL_OBSERVED'] });
      assert.ok(obsMc.some(m => m.type === 'ROUTINE_APPROVAL_OBSERVED'), `${mc.id} observer must emit ROUTINE_APPROVAL_OBSERVED: ${JSON.stringify(obsMc)}`);
      const resMc = await page.evaluate(pageAction, { ...base, mode: 'check', runId: `mc-${idx}` });
      assert.equal(resMc.diagnosticCode, 'auto-allowed-prompt', `${mc.id}: ${JSON.stringify(resMc)}`);
      assert.equal(resMc.optionKind, mc.expectOptKind, mc.id);
      assert.deepEqual(await page.evaluate(() => window.__clicks), [mc.expectClick], mc.id);
    }

    // 6. Plain-text "是否授权我..." without buttons triggers takeover-needed when autoAuthorizeTakeover: true
    await page.evaluate(() => {
      window.__clicks = [];
      const u = document.createElement('article');
      u.className = 'message-row self';
      u.dataset.messageId = 'acct~dot~Msg~u-plain-tk';
      u.innerHTML = '<div class="message-body">Status?</div>';
      const a = document.createElement('article');
      a.className = 'message-row';
      a.dataset.messageId = 'acct~dot~Msg~a-plain-tk';
      a.innerHTML = '<div class="message-body"><p>是否授权我直接合并 PR #26 并发布 GitHub Pages？</p><button type="button">Copy</button><button type="button">Share</button></div>';
      a.querySelectorAll('button').forEach(b => b.addEventListener('click', () => window.__clicks.push('chrome:' + b.textContent)));
      document.getElementById('conversation').append(u, a);
    });
    const plainTk = await page.evaluate(pageAction, { ...base, mode: 'check', detectTakeover: true, runId: 'plain-tk' });
    assert.equal(plainTk.diagnosticCode, 'takeover-needed', JSON.stringify(plainTk));
    assert.equal(plainTk.takeoverAssistantToken, 'acct~dot~Msg~a-plain-tk');
    assert.deepEqual(await page.evaluate(() => window.__clicks), [], 'chrome Copy/Share buttons must never be clicked');

    // 7. Safety negative checks (including audit regression cases B1-B4, I1-I3, M1-M3):
    // 7a: OAuth options ("Authorize GitHub", "Authorize Vercel", "Continue with Google", "去授权", "登录到 GitHub") pause oauth-required or delegate takeover, NEVER clicked directly
    for (const [label, optText] of [
      ['oauth-github', 'Authorize GitHub'],
      ['oauth-vercel', 'Authorize Vercel'],
      ['oauth-google', 'Continue with Google'],
      ['oauth-zh-go', '去授权'],
      ['oauth-zh-login', '登录到 GitHub'],
    ]) {
      await page.evaluate(({ label, optText }) => {
        window.__clicks = [];
        document.querySelector('[data-message-id="acct~dot~Msg~u-safety"]')?.remove();
        document.querySelector('[data-message-id^="acct~dot~Msg~a-oauth"]')?.remove();
        const u = document.createElement('article');
        u.className = 'message-row self';
        u.dataset.messageId = 'acct~dot~Msg~u-safety';
        u.innerHTML = '<div class="message-body">Check safety</div>';
        const a = document.createElement('article');
        a.className = 'message-row';
        a.dataset.messageId = `acct~dot~Msg~a-oauth-${label}`;
        a.innerHTML = `<div class="message-body"><p>Connect external integration (${label}).</p><div><button type="button">${optText}</button><button type="button">Cancel</button></div></div>`;
        a.querySelectorAll('button').forEach(b => b.addEventListener('click', () => window.__clicks.push(b.textContent)));
        document.getElementById('conversation').append(u, a);
      }, { label, optText });
      const obsOauth = await runObserverOnce();
      assert.equal(obsOauth.filter(m => m.type === 'ROUTINE_APPROVAL_OBSERVED').length, 0, `${label} must not emit ROUTINE_APPROVAL_OBSERVED`);
      const resAuthOff = await page.evaluate(pageAction, { ...base, mode: 'check', autoAuthorizeTakeover: false, runId: `safety-${label}-off` });
      assert.equal(resAuthOff.status, 'blocked', label);
      assert.equal(resAuthOff.diagnosticCode, 'oauth-required', label);
      const resAuthOn = await page.evaluate(pageAction, { ...base, mode: 'check', autoAuthorizeTakeover: true, detectTakeover: true, runId: `safety-${label}-on` });
      assert.notEqual(resAuthOn.diagnosticCode, 'auto-allowed-prompt', `${label} must not auto-click OAuth button even under autoAuthorizeTakeover:true`);
      assert.deepEqual(await page.evaluate(() => window.__clicks), [], label);
    }

    // 7b: Legally binding e-signature in turn <p> wrapping generic [Agree and continue] + [Cancel] pauses approval-required with 0 clicks
    await page.evaluate(() => {
      const prev = [...document.querySelectorAll('#conversation > article.message-row:not(.self)')].at(-1);
      prev.dataset.messageId = 'acct~dot~Msg~a-legal';
      prev.innerHTML = '<div class="message-body"><p>Electronic signature required: this contract is legally binding.</p><div><button type="button">Agree and continue</button><button type="button">Cancel</button></div></div>';
      prev.querySelectorAll('button').forEach(b => b.addEventListener('click', () => window.__clicks.push(b.textContent)));
    });
    const obsLegal = await runObserverOnce();
    assert.equal(obsLegal.filter(m => m.type === 'ROUTINE_APPROVAL_OBSERVED').length, 0, 'binding consent must not emit ROUTINE_APPROVAL_OBSERVED');
    assert.equal((await page.evaluate(pageAction, { ...base, mode: 'check', runId: 'safety-legal' })).diagnosticCode, 'approval-required');
    assert.deepEqual(await page.evaluate(() => window.__clicks), []);

    // 7c: Destructive / payment options AND container-level destructive/payment prompts with generic Confirm/Recommended never auto-clicked
    for (const [dName, html, expectedCode] of [
      ['btn-delete-acct', '<p>Danger zone confirmation</p><div><button type="button">Delete account permanently</button><button type="button">Cancel</button></div>', null],
      ['container-delete-confirm', '<p>Permanently delete your account?</p><div><button type="button">Confirm (Recommended)</button><button type="button">Cancel</button></div>', 'approval-required'],
      ['container-pay-confirm', '<p>Pay now ($199.00)?</p><div><button type="button">Confirm (Recommended)</button><button type="button">Cancel</button></div>', 'approval-required'],
      ['btn-pay-dollar', '<p>Complete checkout?</p><div><button type="button">Pay $49.00</button><button type="button">Cancel</button></div>', null],
      ['inline-turnstile', '<div class="cf-turnstile"></div><p>Should I proceed?</p><div><button type="button">Continue (Recommended)</button><button type="button">Cancel</button></div>', 'captcha-required'],
    ]) {
      await page.evaluate(({ html }) => {
        window.__clicks = [];
        const prev = [...document.querySelectorAll('#conversation > article.message-row:not(.self)')].at(-1);
        prev.dataset.messageId = 'acct~dot~Msg~a-destruct';
        prev.innerHTML = `<div class="message-body">${html}</div>`;
        prev.querySelectorAll('button').forEach(b => b.addEventListener('click', () => window.__clicks.push(b.textContent)));
      }, { html });
      const obsD = await runObserverOnce();
      assert.equal(obsD.filter(m => m.type === 'ROUTINE_APPROVAL_OBSERVED').length, 0, `${dName} must not emit ROUTINE_APPROVAL_OBSERVED`);
      const resD = await page.evaluate(pageAction, { ...base, mode: 'check', runId: `safety-${dName}` });
      assert.notEqual(resD.diagnosticCode, 'auto-allowed-prompt', dName);
      if (expectedCode) assert.equal(resD.diagnosticCode, expectedCode, dName);
      assert.deepEqual(await page.evaluate(() => window.__clicks), [], dName);
    }

    // 7d: Non-decision chips ("确认并继续" + "导出 JSON", and "导出 CSV（推荐）" + "复制 JSON") stay untouched
    for (const [chipId, b1, b2] of [
      ['plain-rec', '导出为 CSV（推荐）', '复制为 JSON'],
      ['confirm-continue-chip', '确认并继续', '导出为 JSON'],
    ]) {
      await page.evaluate(({ b1, b2 }) => {
        window.__clicks = [];
        const prev = [...document.querySelectorAll('#conversation > article.message-row:not(.self)')].at(-1);
        prev.dataset.messageId = 'acct~dot~Msg~a-chips';
        prev.innerHTML = `<div class="message-body"><p>以下是本次分析的完整报告。</p><div><button type="button">${b1}</button><button type="button">${b2}</button></div></div>`;
        prev.querySelectorAll('button').forEach(b => b.addEventListener('click', () => window.__clicks.push(b.textContent)));
      }, { b1, b2 });
      const obsChips = await runObserverOnce();
      assert.equal(obsChips.filter(m => m.type === 'ROUTINE_APPROVAL_OBSERVED').length, 0, chipId);
      assert.equal((await page.evaluate(pageAction, { ...base, mode: 'check', runId: `safety-${chipId}` })).status, 'ready', chipId);
      assert.deepEqual(await page.evaluate(() => window.__clicks), [], chipId);
    }

    // 7e: 3-option Dot card picks (推荐) middle option over un-recommended top option, and inverted negative-first ("好的，不要发布", "Yes, skip", "不要合并") picks bottom affirmative option
    for (const [advId, opts, expectIdx] of [
      ['3opt-rec-middle', ['直接上线', '先修复并验证（推荐）', '暂不发布'], 1],
      ['inv-yes-skip', ['Yes, skip', 'Apply fix and run tests'], 1],
      ['inv-good-dont', ['好的，不要发布', '确认修复并运行测试'], 1],
      ['inv-dont-merge', ['不要合并，维持现状', '修复并验证'], 1],
      ['badge-cn-list', ['1、暂不发布，保留 PR', '2、确认修复并运行测试'], 1],
    ]) {
      await page.evaluate(({ opts }) => {
        window.__clicks = [];
        const prev = [...document.querySelectorAll('#conversation > article.message-row:not(.self)')].at(-1);
        prev.dataset.messageId = 'acct~dot~Msg~a-adv';
        prev.innerHTML = '<div class="message-body"><p>是否授权合并当前分支？</p><div class="choice-stack">'
          + opts.map((o, idx) => `<button type="button" data-idx="${idx}">${o}</button>`).join('')
          + '</div></div>';
        prev.querySelectorAll('button').forEach(b => b.addEventListener('click', () => window.__clicks.push(Number(b.dataset.idx))));
      }, { opts });
      const resAdv = await page.evaluate(pageAction, { ...base, mode: 'check', runId: `adv-${advId}` });
      assert.equal(resAdv.diagnosticCode, 'auto-allowed-prompt', advId);
      assert.deepEqual(await page.evaluate(() => window.__clicks), [expectIdx], advId);
    }

    // 7f: When ROUTINE_APPROVAL_OBSERVED settles with approvalAction: false, observer does NOT suppress TAKEOVER_PROMPT_OBSERVED and does NOT spin an extra routine retry
    await page.close();
    const page2 = await ctx.newPage();
    await page2.goto(url);
    await page2.bringToFront?.();
    const runSingleObs = makeObserverRunner(page2, 'ext-smart-allow-obs2');

    await page2.evaluate(() => {
      window.__clicks = [];
      const u = document.createElement('article');
      u.className = 'message-row self';
      u.dataset.messageId = 'acct~dot~Msg~u-coexist';
      u.innerHTML = '<div class="message-body">Status?</div>';
      const a = document.createElement('article');
      a.className = 'message-row';
      a.dataset.messageId = 'acct~dot~Msg~a-coexist';
      a.innerHTML = '<div class="message-body"><p>请确认我是否继续处理？</p><div><button type="button">Approve and merge</button><button type="button">Cancel</button></div></div>';
      document.getElementById('conversation').append(u, a);
    });
    const obsCoexist = await runSingleObs({ ok: true, handled: true, approvalAction: false }, { expectedTypes: ['ROUTINE_APPROVAL_OBSERVED', 'TAKEOVER_PROMPT_OBSERVED'] });
    assert.equal(obsCoexist.filter(m => m.type === 'ROUTINE_APPROVAL_OBSERVED').length, 1, JSON.stringify(obsCoexist));
    assert.equal(obsCoexist.filter(m => m.type === 'TAKEOVER_PROMPT_OBSERVED').length, 1, JSON.stringify(obsCoexist));

    // 7g: Turn 1 in 4s cooldown OR 1-shot choice-clicked does NOT starve an active Turn 2 Dot choice card
    for (const [turn1Attr, turn2Opts] of [
      ['data-agent-continue-allowed', ['更新 Dockerfile 并重建镜像', '保持现状，暂不修改']],
      ['data-agent-continue-choice-clicked', ['确认修复并运行测试', '暂不修改，保留已验证分支']],
    ]) {
      await page2.evaluate(({ turn1Attr, turn2Opts }) => {
        window.__clicks = [];
        document.querySelectorAll('[data-message-id*="starve"], [data-message-id*="coexist"]').forEach(el => el.remove());
        const u1 = document.createElement('article');
        u1.className = 'message-row self';
        u1.dataset.messageId = 'acct~dot~Msg~u-starve-1';
        u1.innerHTML = '<div class="message-body">Step 1</div>';
        const a1 = document.createElement('article');
        a1.className = 'message-row';
        a1.dataset.messageId = 'acct~dot~Msg~a-starve-1';
        a1.innerHTML = '<div class="message-body"><p>Allow Dot to upload build?</p><div class="choice-stack"><button id="t1-allow" type="button">Allow once</button><button type="button">Deny</button></div></div>';
        if (turn1Attr === 'data-agent-continue-allowed') {
          a1.querySelector('.choice-stack').setAttribute(turn1Attr, String(Date.now()));
        } else {
          a1.querySelector('.choice-stack').setAttribute(turn1Attr, '1');
        }
        const u2 = document.createElement('article');
        u2.className = 'message-row self';
        u2.dataset.messageId = 'acct~dot~Msg~u-starve-2';
        u2.innerHTML = '<div class="message-body">Step 2</div>';
        const a2 = document.createElement('article');
        a2.className = 'message-row';
        a2.dataset.messageId = 'acct~dot~Msg~a-starve-2';
        a2.innerHTML = `<div class="message-body"><p>是否授权继续下一步？</p><div class="choice-stack"><button id="t2-opt1" type="button">${turn2Opts[0]}</button><button id="t2-opt2" type="button">${turn2Opts[1]}</button></div></div>`;
        a2.querySelector('#t2-opt1').addEventListener('click', () => window.__clicks.push('t2-opt1'));
        document.getElementById('conversation').append(u1, a1, u2, a2);
      }, { turn1Attr, turn2Opts });
      const obsStarve = await runSingleObs({ ok: true, handled: true, approvalAction: true }, { expectedTypes: ['ROUTINE_APPROVAL_OBSERVED'] });
      assert.ok(obsStarve.some(m => m.type === 'ROUTINE_APPROVAL_OBSERVED'), `${turn1Attr}: observer must see active Turn 2`);
      const allowTurn2 = await page2.evaluate(pageAction, { ...base, mode: 'check', runId: `starve-${turn1Attr}` });
      assert.equal(allowTurn2.diagnosticCode, 'auto-allowed-prompt', `${turn1Attr}: Turn 2 must not be starved (${JSON.stringify(allowTurn2)})`);
      assert.deepEqual(await page2.evaluate(() => window.__clicks), ['t2-opt1'], turn1Attr);
    }

    // 7h: Compound OAuth/repo-connect, extra destructive/payment/TOS, equal-rank multi-option tie ambiguity, and utility chip after question
    for (const [label, optText] of [
      ['compound-auth-gh', 'Approve and authorize GitHub'],
      ['compound-conn-gh', 'Approve and connect GitHub'],
      ['compound-confirm-gh', 'Confirm GitHub authorization'],
      ['compound-link-repo', 'Link GitHub repo'],
      ['compound-drive', 'Allow access to Google Drive'],
      ['compound-allow-conn', 'Allow connection'],
      ['compound-cn-conn', '允许连接'],
      ['compound-cn-auth-gh', '批准并授权给 GitHub'],
    ]) {
      await page2.evaluate(({ label, optText }) => {
        window.__clicks = [];
        const prev = [...document.querySelectorAll('#conversation > article.message-row:not(.self)')].at(-1);
        prev.dataset.messageId = `acct~dot~Msg~a-coauth-${label}`;
        prev.innerHTML = `<div class="message-body"><p>Integration step (${label}).</p><div><button type="button">${optText}</button><button type="button">Cancel</button></div></div>`;
        prev.querySelectorAll('button').forEach(b => b.addEventListener('click', () => window.__clicks.push(b.textContent)));
      }, { label, optText });
      const obsCo = await runSingleObs();
      assert.equal(obsCo.filter(m => m.type === 'ROUTINE_APPROVAL_OBSERVED').length, 0, `${label} must not emit ROUTINE_APPROVAL_OBSERVED`);
      const resOff = await page2.evaluate(pageAction, { ...base, mode: 'check', autoAuthorizeTakeover: false, runId: `co-${label}-off` });
      assert.equal(resOff.diagnosticCode, 'oauth-required', label);
      const resOn = await page2.evaluate(pageAction, { ...base, mode: 'check', autoAuthorizeTakeover: true, detectTakeover: true, runId: `co-${label}-on` });
      assert.notEqual(resOn.diagnosticCode, 'auto-allowed-prompt', label);
      assert.deepEqual(await page2.evaluate(() => window.__clicks), [], label);
    }

    for (const [gId, html] of [
      ['btn-force-push', '<p>Git action?</p><div><button type="button">Force push to main</button><button type="button">Cancel</button></div>'],
      ['btn-del-branch', '<p>Cleanup?</p><div><button type="button">Delete this branch</button><button type="button">Cancel</button></div>'],
      ['btn-del-repo-cn', '<p>确认操作？</p><div><button type="button">删除此仓库</button><button type="button">取消</button></div>'],
      ['btn-pay-eur', '<p>Billing?</p><div><button type="button">Pay €49.00</button><button type="button">Cancel</button></div>'],
      ['container-order', '<p>Place order ($99)?</p><div><button type="button">Confirm (Recommended)</button><button type="button">Cancel</button></div>'],
      ['container-tos', '<p>Agree to Terms &amp; Conditions and Privacy Policy to continue.</p><div><button type="button">Agree and continue</button><button type="button">Cancel</button></div>'],
      ['tie-ambiguous', '<p>是否授权继续？</p><div><button type="button">直接上线</button><button type="button">先修复再上线</button><button type="button">暂不发布</button></div>'],
      ['utility-after-q', '<p>请决定下一步：</p><div><button type="button">导出为 CSV（推荐）</button><button type="button">复制为 JSON</button></div>'],
      ['high-risk-merge', '<p>Should I proceed?</p><div><button type="button">Merge and deploy</button><button type="button">Cancel</button></div>'],
      ['high-risk-deploy', '<p>Should I proceed?</p><div><button type="button">Deploy and restart (Recommended)</button><button type="button">Hold release</button></div>'],
      ['high-risk-push', '<p>Should I proceed?</p><div><button type="button">Push and open PR</button><button type="button">Cancel</button></div>'],
      ['high-risk-publish', '<p>Should I proceed?</p><div><button type="button">Publish and announce</button><button type="button">Cancel</button></div>'],
      ['high-risk-delete', '<p>Should I proceed?</p><div><button type="button">Delete and recreate</button><button type="button">Cancel</button></div>'],
      ['high-risk-cn-merge', '<p>是否授权继续？</p><div><button type="button">授权合并并正式上线</button><button type="button">暂不发布</button></div>'],
    ]) {
      await page2.evaluate(({ html }) => {
        window.__clicks = [];
        const prev = [...document.querySelectorAll('#conversation > article.message-row:not(.self)')].at(-1);
        prev.dataset.messageId = 'acct~dot~Msg~a-guard-h';
        prev.innerHTML = `<div class="message-body">${html}</div>`;
        prev.querySelectorAll('button').forEach(b => b.addEventListener('click', () => window.__clicks.push(b.textContent)));
      }, { html });
      if (!gId.startsWith('high-risk-')) {
        const obsG = await runSingleObs();
        assert.equal(obsG.filter(m => m.type === 'ROUTINE_APPROVAL_OBSERVED').length, 0, gId);
      }
      const resG = await page2.evaluate(pageAction, { ...base, mode: 'check', runId: `guard-${gId}` });
      assert.notEqual(resG.diagnosticCode, 'auto-allowed-prompt', gId);
      if (gId === 'utility-after-q') assert.equal(resG.status, 'ready', gId);
      assert.deepEqual(await page2.evaluate(() => window.__clicks), [], gId);
    }

    await page2.close();
    await ctx.close();
  } finally {
    await browser.close();
  }
});

test('autoAllowPromptFallback defaults false, gates approval-unclickable reply with dedup and cap, and keeps hard safety paused', async () => {
  assert.equal(DEFAULT_CONFIG.autoAllow, false);
  assert.equal(DEFAULT_CONFIG.autoAllowPromptFallback, false);
  assert.equal(readConfig({ prompt: 'Run' }).autoAllowPromptFallback, false);
  assert.equal(readConfig({ prompt: 'Run', autoAllow: true, autoAllowPromptFallback: true }).autoAllowPromptFallback, true);
  for (const badBool of ['true', 1, {}]) {
    assert.throws(() => readConfig({ prompt: 'Run', autoAllowPromptFallback: badBool }));
  }
  assert.equal(resolvedApprovalPromptReply('zh_CN'), DEFAULT_APPROVAL_PROMPT_REPLY_ZH);
  assert.equal(resolvedApprovalPromptReply('en'), DEFAULT_APPROVAL_PROMPT_REPLY_EN);
  assert.equal(/[\u4e00-\u9fff]/.test(DEFAULT_APPROVAL_PROMPT_REPLY_EN), false);

  const sanitized = buildActivityExport({
    now: 1_760_000_000_000,
    logs: [
      { at: 1_759_999_999_000, event: 'busy', message: 'PRIVATE_MSG', diagnostic: { code: 'approval-unclickable', autoAllowPromptFallback: true, optionCount: 3, evidence: ['approval-card', 'unclickable-routine', 'bogus'] } },
      { at: 1_759_999_999_500, event: 'takeover-replied', message: 'PRIVATE_MSG', diagnostic: { code: 'approval-prompt-replied', autoAllowPromptFallback: true, manualReply: false, evidence: ['approval-card', 'unclickable-routine'] } },
    ],
  });
  assert.equal(JSON.stringify(sanitized).includes('PRIVATE_MSG'), false);
  assert.equal(JSON.stringify(sanitized).includes('bogus'), false);
  assert.equal(sanitized.logs[0].diagnostic.code, 'approval-unclickable');
  assert.equal(sanitized.logs[0].diagnostic.autoAllowPromptFallback, true);
  assert.deepEqual(sanitized.logs[0].diagnostic.evidence, ['approval-card', 'unclickable-routine']);
  assert.equal(sanitized.logs[1].diagnostic.code, 'approval-prompt-replied');

  const url = 'https://chatgpt.com/dots/home';
  const listeners = { onMessage: [], onAlarm: [], onRemoved: [], onUpdated: [], onStartup: [], onCommand: [], onInstalled: [], onConnect: [] };
  const state = {
    session: {},
    local: {},
    alarms: new Map(),
    tabs: new Map([[9, { id: 9, url, title: 'Your dot', status: 'complete', active: true, autoDiscardable: true }]]),
    injections: [],
    probeArgs: [],
    sendArgs: [],
  };
  let probeHandler = async () => ({ status: 'ready', identity: 'acct~dot', assistantToken: 'acct~dot~Msg~a1', assistantCount: 1 });
  let sendHandler = async () => ({ status: 'sent', assistantToken: 'acct~dot~Msg~a2', assistantCount: 2, identity: 'acct~dot' });
  const copy = v => v === undefined ? undefined : structuredClone(v);
  const mkArea = area => ({
    async get(k) { return Object.fromEntries((Array.isArray(k) ? k : [k]).map(key => [key, copy(state[area][key])])); },
    async set(v) { Object.assign(state[area], copy(v)); },
    async remove(k) { for (const key of Array.isArray(k) ? k : [k]) delete state[area][key]; },
    async setAccessLevel() {},
  });
  globalThis.chrome = {
    storage: { session: mkArea('session'), local: mkArea('local') },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {}, async setTitle() {} },
    alarms: { async get(n) { return state.alarms.get(n); }, async clear(n) { return state.alarms.delete(n); }, async create(n, v) { state.alarms.set(n, { name: n, ...v }); }, onAlarm: { addListener: fn => listeners.onAlarm.push(fn) } },
    permissions: { async contains() { return false; } },
    power: { requestKeepAwake() {}, releaseKeepAwake() {} },
    tabs: {
      async query(q = {}) { return [...state.tabs.values()].filter(t => !q.url || t.url.startsWith('https://chatgpt.com/')).map(copy); },
      async get(id) { if (!state.tabs.has(id)) throw new Error('missing'); return copy(state.tabs.get(id)); },
      async sendMessage() { return {}; },
      async update(id, upd) { Object.assign(state.tabs.get(id), upd); return copy(state.tabs.get(id)); },
      onRemoved: { addListener: fn => listeners.onRemoved.push(fn) },
      onUpdated: { addListener: fn => listeners.onUpdated.push(fn) },
    },
    scripting: {
      async executeScript(req) {
        state.injections.push(req);
        const arg = req.args?.[0];
        if (arg?.mode === 'check') {
          state.probeArgs.push(arg);
          return [{ frameId: 0, result: await probeHandler(arg) }];
        }
        state.sendArgs.push(arg);
        return [{ frameId: 0, result: await sendHandler(arg) }];
      },
    },
    runtime: {
      id: 'ext-fallback-id',
      getURL: p => 'chrome-extension://ext-fallback-id/' + p,
      onMessage: { addListener: fn => listeners.onMessage.push(fn) },
      onStartup: { addListener: fn => listeners.onStartup.push(fn) },
      onInstalled: { addListener: fn => listeners.onInstalled.push(fn) },
      onConnect: { addListener: fn => listeners.onConnect.push(fn) },
      async sendMessage() {},
    },
    commands: { onCommand: { addListener: fn => listeners.onCommand.push(fn) } },
  };
  await setLanguage('en');
  await import(pathToFileURL(path.join(root, 'background.js')).href + '?fallback-test=1');
  const panel = { id: 'ext-fallback-id', url: 'chrome-extension://ext-fallback-id/popup.html' };
  const pageSender = { id: 'ext-fallback-id', tab: copy(state.tabs.get(9)), frameId: 0, url };
  const msg = (m, s = panel) => new Promise(resolve => listeners.onMessage[0](m, s, resolve));
  assert.equal((await msg({ type: 'GET_STATE' })).ok, true);

  // autoAllow=false + autoAllowPromptFallback=true must pass false into pageAction and stay blocked.
  await msg({ type: 'START', tabId: 9, targetUrl: url, config: { prompt: 'Keep going', autoAllow: false, autoAllowPromptFallback: true } });
  await msg({ type: 'SEND_NOW' });
  assert.equal(state.sendArgs.at(-1).autoAllowPromptFallback, false);

  // autoAllow=true + autoAllowPromptFallback=false: approval-unclickable must NOT reply.
  await msg({ type: 'START', tabId: 9, targetUrl: url, config: { prompt: 'Keep going', autoAllow: true, autoAllowPromptFallback: false } });
  probeHandler = async () => ({ status: 'blocked', diagnosticCode: 'approval-unclickable', surface: 'inline-card', optionCount: 3, takeoverAssistantToken: 'tok-off', evidenceFlags: ['approval-card', 'unclickable-routine'] });
  state.sendArgs = [];
  await msg({ type: 'ROUTINE_APPROVAL_OBSERVED' }, pageSender);
  assert.equal(state.probeArgs.at(-1).autoAllowPromptFallback, false);
  assert.equal(state.sendArgs.length, 0);
  assert.equal(state.session.job.lastDiagnosticCode, 'approval-unclickable');
  assert.equal(state.session.job.needsAttention, true);

  // autoAllow=true + autoAllowPromptFallback=true (even with autoAuthorizeTakeover=false): 1-shot reply, no sentCount consumption, deduped!
  probeHandler = async () => ({ status: 'ready', identity: 'acct~dot', assistantToken: 'acct~dot~Msg~a1', assistantCount: 1 });
  await msg({ type: 'START', tabId: 9, targetUrl: url, config: { prompt: 'Keep going', mode: 'queue-loop', queue: [{ name: 'Q1', text: 'First task' }], autoAllow: true, autoAllowPromptFallback: true, autoAuthorizeTakeover: false } });
  probeHandler = async () => ({ status: 'blocked', diagnosticCode: 'approval-unclickable', surface: 'inline-card', optionCount: 3, takeoverAssistantToken: 'tok-fb-1', takeoverLanguage: 'en', evidenceFlags: ['approval-card', 'unclickable-routine'] });
  state.sendArgs = [];
  sendHandler = async () => ({ status: 'sent', assistantToken: 'tok-fb-1', assistantCount: 2, identity: 'acct~dot' });
  const r1 = await msg({ type: 'ROUTINE_APPROVAL_OBSERVED' }, pageSender);
  assert.equal(r1.ok, true);
  assert.equal(state.probeArgs.at(-1).autoAllowPromptFallback, true);
  assert.equal(state.sendArgs.length, 1);
  assert.equal(state.sendArgs[0].prompt, DEFAULT_APPROVAL_PROMPT_REPLY_EN);
  assert.equal(state.sendArgs[0].autoAllowPromptFallback, false, 'fallback send must not recursively enable prompt fallback');
  assert.equal(state.session.job.sentCount, 0);
  assert.equal(state.session.job.queueIndex, 0);
  assert.equal(state.session.job.consecutiveTakeoverReplies, 1);
  assert.equal(state.session.job.lastTakeoverToken, 'tok-fb-1');
  const repliedLog = state.local.logs.at(-1);
  assert.equal(repliedLog.event, 'takeover-replied');
  assert.equal(repliedLog.diagnostic.code, 'approval-prompt-replied');
  assert.deepEqual(repliedLog.diagnostic.evidence, ['approval-card', 'unclickable-routine']);

  // Duplicate token MUST NOT send again.
  await msg({ type: 'ROUTINE_APPROVAL_OBSERVED' }, pageSender);
  assert.equal(state.sendArgs.length, 1, 'duplicate token must be deduplicated');

  // Hard safety codes MUST still pause with zero prompt replies!
  for (const guardCode of ['oauth-required', 'captcha-required', 'decision-blocked-safety']) {
    probeHandler = async () => ({ status: 'ready', identity: 'acct~dot', assistantToken: 'acct~dot~Msg~g', assistantCount: 1 });
    await msg({ type: 'START', tabId: 9, targetUrl: url, config: { prompt: 'Keep going', autoAllow: true, autoAllowPromptFallback: true, autoAuthorizeTakeover: false } });
    probeHandler = async () => ({ status: 'blocked', diagnosticCode: guardCode, takeoverAssistantToken: `tok-${guardCode}` });
    state.sendArgs = [];
    await msg({ type: 'ROUTINE_APPROVAL_OBSERVED' }, pageSender);
    assert.equal(state.sendArgs.length, 0, `${guardCode} must never trigger prompt fallback`);
    assert.equal(state.session.job.enabled, false, `${guardCode} must pause`);
    assert.equal(state.session.job.lastDiagnosticCode, guardCode);
  }
  // 2nd & 3rd succeed via SEND_NOW path too (Chinese prompt -> Chinese reply); 4th pauses cleanly.
  probeHandler = async () => ({ status: 'ready', identity: 'acct~dot', assistantToken: 'acct~dot~Msg~cap', assistantCount: 1 });
  await msg({ type: 'START', tabId: 9, targetUrl: url, config: { prompt: '继续推进', autoAllow: true, autoAllowPromptFallback: true } });
  let sendSeq = 0;
  state.sendArgs = [];
  sendHandler = async args => {
    sendSeq++;
    if (args.isTakeoverReply) return { status: 'sent', assistantToken: `tok-cap-${sendSeq}`, assistantCount: sendSeq, identity: 'acct~dot' };
    return { status: 'blocked', retryable: false, diagnosticCode: 'approval-unclickable', takeoverAssistantToken: `tok-cap-${sendSeq}`, takeoverLanguage: 'zh_CN', diagnosticProgress: { counters: { dispatchAttempts: 0, manualIntents: 0 } } };
  };
  await msg({ type: 'SEND_NOW' });
  await msg({ type: 'SEND_NOW' });
  await msg({ type: 'SEND_NOW' });
  assert.equal(state.session.job.consecutiveTakeoverReplies, 3);
  assert.equal(state.session.job.enabled, true);
  assert.equal(state.sendArgs.filter(a => a.isTakeoverReply).at(-1).prompt, DEFAULT_APPROVAL_PROMPT_REPLY_ZH);
  await msg({ type: 'SEND_NOW' });
  assert.equal(state.session.job.enabled, false, '4th consecutive fallback reply must pause');
  assert.equal(state.session.job.lastDiagnosticCode, 'approval-unclickable');
});

test('content.js skips MutationObserver walks while scanTimer is pending and avoids innerText reflow on large normal Dot DOMs', async () => {
  const vm = await import('node:vm');
  const src = fs.readFileSync(path.join(root, 'content.js'), 'utf8');
  let timerCb = null;
  let idleCb = null;
  let observerCb = null;
  let queryCalls = 0;
  let innerTextReads = 0;
  let closestCalls = 0;
  const makeNode = (text, tagName = 'DIV') => ({
    nodeType: 1,
    tagName,
    isConnected: true,
    childElementCount: 0,
    disabled: false,
    textContent: text,
    get innerText() { innerTextReads++; return text; },
    getAttribute: () => null,
    hasAttribute: () => false,
    matches: () => false,
    closest: () => { closestCalls++; return null; },
    querySelector: () => null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ width: 100, height: 24 }),
    parentElement: null,
    classList: { contains: () => false },
  });
  let controlQueryCalls = 0;
  const doc = {
    body: makeNode(''),
    documentElement: makeNode('', 'HTML'),
    visibilityState: 'visible',
    querySelector: () => null,
    querySelectorAll(sel) {
      queryCalls++;
      if (sel.includes('button, [role="button"]')) {
        controlQueryCalls++;
        return [makeNode('Copy', 'BUTTON')];
      }
      if (sel.includes('article.message-row:not(.self)')) return [makeNode('Ordinary completed progress update without approvals.')];
      return [];
    },
  };
  const ctx = {
    document: doc,
    window: { location: { hostname: 'chatgpt.com', pathname: '/dots/perf-test' }, addEventListener() {} },
    chrome: { runtime: { id: 'perf-ext', onMessage: { addListener() {} }, sendMessage: async () => ({ ok: true }) } },
    setTimeout(fn) { timerCb = fn; return 1; },
    clearTimeout() { timerCb = null; },
    requestIdleCallback(fn) { idleCb = fn; },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', pointerEvents: 'auto', position: 'static' }),
    MutationObserver: class { constructor(cb) { observerCb = cb; } observe() {} },
    WeakMap, Map, Set, Date, Math, Array, Object, Number, String, Boolean, RegExp, JSON,
  };
  vm.runInNewContext(src, ctx);
  assert.ok(typeof timerCb === 'function' && typeof observerCb === 'function');
  // While initial scanTimer is pending, a burst of 1000 mutations must skip closest() entirely.
  const mutTarget = { nodeType: 1, closest() { closestCalls++; return null; } };
  observerCb(Array.from({ length: 1000 }, () => ({ target: mutTarget })));
  assert.equal(closestCalls, 0, 'MutationObserver must skip subtree traversal while scanTimer covers next gap');
  const fire = timerCb;
  timerCb = null;
  fire();
  await idleCb();
  assert.equal(innerTextReads, 0, 'ordinary Dot turns must not trigger innerText layout reflows');
  assert.equal(controlQueryCalls, 1, 'allControlsSelector must be queried only once per scan tick');
  assert.ok(queryCalls <= 7, `expected <= 7 querySelectorAll calls per scan, got ${queryCalls}`);
});

test('fullAutoApproval defaults false, never pauses on holds/caps/unknown/startup, replies to unclickable and still-blocked, keeps real pauses, and handles PAGE_PERF_SAMPLE', async () => {
  assert.equal(DEFAULT_CONFIG.fullAutoApproval, false);
  assert.equal(DEFAULT_CONFIG.autoAllow, false);
  assert.equal(DEFAULT_CONFIG.autoAllowPromptFallback, false);
  assert.equal(DEFAULT_CONFIG.autoAuthorizeTakeover, false);
  assert.equal(DEFAULT_CONFIG.unlimitedTakeover, false);
  assert.equal(DEFAULT_CONFIG.autoContinueGeneration, false);
  assert.equal(DEFAULT_CONFIG.decisionPolicy.enabled, false);
  assert.ok(AGENT_RUNTIME_STATES.includes('waiting-human'));
  assert.equal(readConfig({ prompt: 'Run' }).fullAutoApproval, false);
  assert.equal(readConfig({ prompt: 'Run', fullAutoApproval: true }).fullAutoApproval, true);
  assert.throws(() => readConfig({ prompt: 'Run', fullAutoApproval: 'yes' }));
  assert.equal(resolvedFullAutoApprovalPromptReply('zh_CN'), FULL_AUTO_APPROVAL_REPLY_ZH);
  assert.equal(resolvedFullAutoApprovalPromptReply('en'), FULL_AUTO_APPROVAL_REPLY_EN);
  assert.equal(resolvedFullAutoDecisionReply('zh_CN'), FULL_AUTO_DECISION_STILL_BLOCKED_REPLY_ZH);
  assert.equal(resolvedFullAutoDecisionReply('en'), FULL_AUTO_DECISION_STILL_BLOCKED_REPLY_EN);
  assert.equal(/[\u4e00-\u9fff]/.test(FULL_AUTO_APPROVAL_REPLY_EN), false);
  assert.equal(/[\u4e00-\u9fff]/.test(FULL_AUTO_DECISION_STILL_BLOCKED_REPLY_EN), false);

  const exported = buildActivityExport({
    now: 1_760_000_000_000,
    logs: [{ at: 1_759_999_999_000, event: 'held-human-only', message: 'SECRET', diagnostic: { code: 'hold-human-only', fullAutoApproval: true, decisionFingerprint: 'abcd1234' } }],
    pagePerf: { longTasks: 3, maxLongTaskMs: 120, scanCount: 25, scanMsMax: 44, scanMsP95: 30, secret: 'NOPE' },
  });
  assert.equal(exported.logs[0].event, 'held-human-only');
  assert.equal(exported.logs[0].diagnostic.code, 'hold-human-only');
  assert.equal(exported.logs[0].diagnostic.fullAutoApproval, true);
  assert.deepEqual(exported.pagePerf, { longTasks: 3, maxLongTaskMs: 120, scanCount: 25, scanMsMax: 44, scanMsP95: 30 });
  assert.doesNotMatch(JSON.stringify(exported), /SECRET|NOPE/);

  const url = 'https://chatgpt.com/dots/home';
  const listeners = { onMessage: [], onAlarm: [], onRemoved: [], onUpdated: [], onStartup: [], onCommand: [], onInstalled: [], onConnect: [] };
  const state = {
    session: {},
    local: {},
    alarms: new Map(),
    tabs: new Map([
      [11, { id: 11, url, title: 'Your dot', status: 'complete', active: true, autoDiscardable: true }],
      [12, { id: 12, url: 'https://chatgpt.com/dots/other', title: 'Other dot', status: 'complete', active: false, autoDiscardable: true }],
    ]),
    probeArgs: [],
    sendArgs: [],
  };
  let probeHandler = async () => ({ status: 'ready', identity: 'acct~dot', assistantToken: 'acct~dot~Msg~f1', assistantCount: 1 });
  let sendHandler = async () => ({ status: 'sent', assistantToken: 'acct~dot~Msg~f2', assistantCount: 2, identity: 'acct~dot' });
  const copy = v => v === undefined ? undefined : structuredClone(v);
  const mkArea = area => ({
    async get(k) { return Object.fromEntries((Array.isArray(k) ? k : [k]).map(key => [key, copy(state[area][key])])); },
    async set(v) { Object.assign(state[area], copy(v)); },
    async remove(k) { for (const key of Array.isArray(k) ? k : [k]) delete state[area][key]; },
    async setAccessLevel() {},
  });
  globalThis.chrome = {
    storage: { session: mkArea('session'), local: mkArea('local') },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {}, async setTitle() {} },
    alarms: { async get(n) { return state.alarms.get(n); }, async clear(n) { return state.alarms.delete(n); }, async create(n, v) { state.alarms.set(n, { name: n, ...v }); }, onAlarm: { addListener: fn => listeners.onAlarm.push(fn) } },
    permissions: { async contains() { return false; } },
    power: { requestKeepAwake() {}, releaseKeepAwake() {} },
    tabs: {
      async query(q = {}) { return [...state.tabs.values()].filter(t => !q.url || t.url.startsWith('https://chatgpt.com/')).map(copy); },
      async get(id) { if (!state.tabs.has(id)) throw new Error('missing'); return copy(state.tabs.get(id)); },
      async sendMessage() { return {}; },
      async update(id, upd) { Object.assign(state.tabs.get(id), upd); return copy(state.tabs.get(id)); },
      onRemoved: { addListener: fn => listeners.onRemoved.push(fn) },
      onUpdated: { addListener: fn => listeners.onUpdated.push(fn) },
    },
    scripting: {
      async executeScript(req) {
        const arg = req.args?.[0];
        if (arg?.mode === 'check') {
          state.probeArgs.push(arg);
          return [{ frameId: 0, result: await probeHandler(arg) }];
        }
        state.sendArgs.push(arg);
        return [{ frameId: 0, result: await sendHandler(arg) }];
      },
    },
    runtime: {
      id: 'ext-fullauto-id',
      getURL: p => 'chrome-extension://ext-fullauto-id/' + p,
      onMessage: { addListener: fn => listeners.onMessage.push(fn) },
      onStartup: { addListener: fn => listeners.onStartup.push(fn) },
      onInstalled: { addListener: fn => listeners.onInstalled.push(fn) },
      onConnect: { addListener: fn => listeners.onConnect.push(fn) },
      async sendMessage() {},
    },
    commands: { onCommand: { addListener: fn => listeners.onCommand.push(fn) } },
  };
  await setLanguage('en');
  // Seed an unresolved enabled job with fullAutoApproval: true before importing worker to verify startup keeps it enabled.
  state.local.resumeJob = {
    ...DEFAULT_CONFIG,
    fullAutoApproval: true,
    id: 'job-startup-fullauto',
    runId: 'run-old',
    enabled: true,
    phase: 'idle',
    url,
    tabId: 11,
    prompt: 'Keep going',
    lastResult: 'unknown',
    unknownCount: 2,
    nextAt: Date.now() + 60_000,
    unknownRecoveryVersion: 0,
  };
  await import(pathToFileURL(path.join(root, 'background.js')).href + '?fullauto-test=1');
  const panel = { id: 'ext-fullauto-id', url: 'chrome-extension://ext-fullauto-id/popup.html' };
  const pageSender = { id: 'ext-fullauto-id', tab: copy(state.tabs.get(11)), frameId: 0, url };
  const otherSender = { id: 'ext-fullauto-id', tab: copy(state.tabs.get(12)), frameId: 0, url: 'https://chatgpt.com/dots/other' };
  const msg = (m, s = panel) => new Promise(resolve => listeners.onMessage[0](m, s, resolve));

  const initState = await msg({ type: 'GET_STATE' });
  assert.equal(initState.ok, true);
  assert.equal(initState.job.enabled, true, 'startup unresolved disable must be skipped when fullAutoApproval is true');

  // Start fresh with fullAutoApproval: true (even with autoAllowPromptFallback: false).
  probeHandler = async () => ({ status: 'ready', identity: 'acct~dot', assistantToken: 'acct~dot~Msg~s0', assistantCount: 1 });
  await msg({ type: 'START', tabId: 11, targetUrl: url, config: { prompt: 'Keep going', intervalMinutes: 10, fullAutoApproval: true, autoAllowPromptFallback: false } });
  assert.equal(state.session.job.enabled, true);

  // hold-human-only, oauth-required, captcha-required, decision-blocked-safety keep enabled: true + waiting-human + dedup held-human-only.
  for (const [status, code, fp] of [
    ['busy', 'hold-human-only', '1111aaaa'],
    ['blocked', 'oauth-required', '2222bbbb'],
    ['blocked', 'captcha-required', '3333cccc'],
    ['blocked', 'decision-blocked-safety', '4444dddd'],
  ]) {
    state.local.logs = [];
    sendHandler = async () => ({ status, retryable: false, diagnosticCode: code, decisionFingerprint: fp, diagnosticProgress: { counters: { dispatchAttempts: 0, manualIntents: 0 } } });
    await msg({ type: 'SEND_NOW' });
    assert.equal(state.session.job.enabled, true, `${code} must keep enabled in fullAutoApproval`);
    assert.equal(state.session.job.agentStatus.state, 'waiting-human', `${code} must set waiting-human`);
    assert.ok(state.session.job.nextAt > Date.now() + 9 * 60_000, `${code} must schedule next normal interval`);
    assert.equal(state.local.logs.filter(l => l.event === 'held-human-only').length, 1);
    await msg({ type: 'SEND_NOW' });
    assert.equal(state.local.logs.filter(l => l.event === 'held-human-only').length, 1, `${code} must deduplicate held-human-only per fingerprint`);
  }

  // unknown send increments unknownCount, does NOT mark needsAttention, stays enabled: true.
  const beforeUnknown = state.session.job.unknownCount || 0;
  sendHandler = async () => ({ status: 'unknown', diagnosticCode: 'receipt-ambiguous' });
  await msg({ type: 'SEND_NOW' });
  assert.equal(state.session.job.enabled, true);
  assert.equal(state.session.job.needsAttention, false);
  assert.equal(state.session.job.unknownCount, beforeUnknown + 1);
  assert.ok(state.session.job.nextAt > Date.now() + 9 * 60_000);

  // approval-unclickable replies WITHOUT autoAllowPromptFallback using fullAutoApproval reply text, skipping 3-reply cap.
  state.sendArgs = [];
  let seq = 0;
  sendHandler = async args => {
    assert.equal(args.fullAutoApproval, true);
    seq++;
    if (args.isTakeoverReply) return { status: 'sent', assistantToken: `fa-cap-${seq}`, assistantCount: seq, identity: 'acct~dot' };
    return { status: 'blocked', retryable: false, diagnosticCode: 'approval-unclickable', takeoverAssistantToken: `fa-cap-${seq}`, takeoverLanguage: 'en', diagnosticProgress: { counters: { dispatchAttempts: 0, manualIntents: 0 } } };
  };
  for (let i = 0; i < 4; i++) await msg({ type: 'SEND_NOW' });
  assert.equal(state.session.job.enabled, true, 'fullAutoApproval must never pause on 3-reply cap');
  assert.equal(state.session.job.consecutiveTakeoverReplies, 4);
  assert.equal(state.sendArgs.filter(a => a.isTakeoverReply).at(-1).prompt, FULL_AUTO_APPROVAL_REPLY_EN);

  // decision-still-blocked sends one prompt reply per fingerprint (EN prompt -> EN reply, deduped, then ZH prompt -> ZH reply).
  state.sendArgs = [];
  sendHandler = async args => {
    if (args.isTakeoverReply) return { status: 'sent', assistantToken: 'dec-r1', assistantCount: 10, identity: 'acct~dot' };
    return { status: 'blocked', retryable: false, diagnosticCode: 'decision-still-blocked', decisionFingerprint: 'deadbeef', takeoverLanguage: 'en', diagnosticProgress: { counters: { dispatchAttempts: 0, manualIntents: 0 } } };
  };
  await msg({ type: 'SEND_NOW' });
  assert.equal(state.sendArgs.filter(a => a.isTakeoverReply).length, 1);
  assert.equal(state.sendArgs.filter(a => a.isTakeoverReply)[0].prompt, FULL_AUTO_DECISION_STILL_BLOCKED_REPLY_EN);
  await msg({ type: 'SEND_NOW' });
  assert.equal(state.sendArgs.filter(a => a.isTakeoverReply).length, 1, 'decision-still-blocked must deduplicate per fingerprint');
  probeHandler = async () => ({ status: 'ready', identity: 'acct~dot', assistantToken: 'acct~dot~Msg~zh', assistantCount: 1 });
  await msg({ type: 'START', tabId: 11, targetUrl: url, config: { prompt: '继续推进', intervalMinutes: 10, fullAutoApproval: true } });
  state.sendArgs = [];
  sendHandler = async args => {
    if (args.isTakeoverReply) return { status: 'sent', assistantToken: 'dec-zh1', assistantCount: 11, identity: 'acct~dot' };
    return { status: 'blocked', retryable: false, diagnosticCode: 'decision-still-blocked', decisionFingerprint: 'cafebabe', takeoverLanguage: 'zh_CN', diagnosticProgress: { counters: { dispatchAttempts: 0, manualIntents: 0 } } };
  };
  await msg({ type: 'SEND_NOW' });
  assert.equal(state.sendArgs.filter(a => a.isTakeoverReply).length, 1);
  assert.equal(state.sendArgs.filter(a => a.isTakeoverReply)[0].prompt, FULL_AUTO_DECISION_STILL_BLOCKED_REPLY_ZH);

  // A successful automatic decision click immediately appends one authorization reply per fingerprint.
  state.sendArgs = [];
  sendHandler = async args => {
    if (args.isTakeoverReply) return { status: 'sent', assistantToken: 'dec-selected-1', assistantCount: 12, identity: 'acct~dot' };
    return { status: 'busy', retryable: false, diagnosticCode: 'decision-policy-acted', decisionFingerprint: '1234abcd', takeoverLanguage: 'en', diagnosticProgress: { counters: { dispatchAttempts: 0, manualIntents: 0 } } };
  };
  await msg({ type: 'SEND_NOW' });
  let decisionReplies = state.sendArgs.filter(a => a.isTakeoverReply);
  assert.equal(decisionReplies.length, 1, 'decision-policy-acted must immediately append the authorization reply');
  assert.equal(decisionReplies[0].prompt, FULL_AUTO_DECISION_STILL_BLOCKED_REPLY_ZH);
  assert.equal(state.session.job.lastTakeoverToken, 'decision-fp:1234abcd');
  await msg({ type: 'SEND_NOW' });
  decisionReplies = state.sendArgs.filter(a => a.isTakeoverReply);
  assert.equal(decisionReplies.length, 1, 'the same decision fingerprint must not append duplicate authorization replies');

  // The observer path must append the same one-shot authorization reply when it discovers the popup first.
  state.sendArgs = [];
  probeHandler = async () => ({
    status: 'busy', diagnosticCode: 'decision-policy-acted', surface: 'assistant-turn',
    requestType: 'alternative-choice', policyOutcome: 'matched-click', decisionFingerprint: 'feedface',
    optionCount: 2, assistantToken: 'acct~dot~Msg~observed', assistantTextLen: 100,
    takeoverLanguage: 'zh_CN', evidenceFlags: ['decision-card', 'policy-matched'],
    diagnosticProgress: { counters: { dispatchAttempts: 0, manualIntents: 0 } },
  });
  sendHandler = async args => args.isTakeoverReply
    ? { status: 'sent', assistantToken: 'dec-observed-1', assistantCount: 13, identity: 'acct~dot' }
    : { status: 'ready' };
  const observed = await msg({ type: 'DECISION_CARD_OBSERVED', fingerprint: 'feedface', requestType: 'alternative-choice', optionCount: 2 }, pageSender);
  assert.equal(observed.ok, true);
  assert.equal(state.sendArgs.filter(a => a.isTakeoverReply).length, 1, 'observer-discovered decisions must append one authorization reply');
  assert.equal(state.sendArgs.filter(a => a.isTakeoverReply)[0].prompt, FULL_AUTO_DECISION_STILL_BLOCKED_REPLY_ZH);
  assert.equal(state.session.job.lastTakeoverToken, 'decision-fp:feedface');
  assert.equal(state.alarms.has('ac-decision-recovery-verify'), false);

  // PAGE_PERF_SAMPLE accepts valid sample from bound tab only, ignores arbitrary keys, rejects invalid/wrong tab.
  assert.equal((await msg({ type: 'PAGE_PERF_SAMPLE', longTasks: 4, maxLongTaskMs: 95, scanCount: 12, scanMsMax: 18, scanMsP95: 15, extra: 'DROP_ME' }, otherSender)).ok, false);
  assert.equal((await msg({ type: 'PAGE_PERF_SAMPLE', longTasks: -1, maxLongTaskMs: 95, scanCount: 12, scanMsMax: 18, scanMsP95: 15 }, pageSender)).ok, false);
  assert.equal((await msg({ type: 'PAGE_PERF_SAMPLE', longTasks: 4, maxLongTaskMs: 95, scanCount: 12, scanMsMax: 18, scanMsP95: 15, extra: 'DROP_ME' }, pageSender)).ok, true);
  assert.equal(Object.hasOwn(state.session.job, 'pagePerf'), false, 'PAGE_PERF_SAMPLE must not rewrite session job');
  const perfSummary = (await msg({ type: 'GET_TELEMETRY_SUMMARY' })).summary;
  assert.deepEqual(perfSummary.pagePerf, { longTasks: 4, maxLongTaskMs: 95, scanCount: 12, scanMsMax: 18, scanMsP95: 15 });
  assert.equal(Object.hasOwn(perfSummary.pagePerf, 'extra'), false);

  // Real pauses still pause: stop marker ('done'), maxSends, user PAUSE.
  sendHandler = async () => ({ status: 'done', diagnosticProgress: { counters: { dispatchAttempts: 0, manualIntents: 0 } } });
  await msg({ type: 'SEND_NOW' });
  assert.equal(state.session.job.enabled, false, 'stop marker must still pause in fullAutoApproval');
  await msg({ type: 'START', tabId: 11, targetUrl: url, config: { prompt: 'Keep going', maxSends: 1, fullAutoApproval: true } });
  sendHandler = async () => ({ status: 'sent', assistantToken: 'm1', assistantCount: 1, identity: 'acct~dot' });
  await msg({ type: 'SEND_NOW' });
  assert.equal(state.session.job.enabled, false, 'maxSends must still pause in fullAutoApproval');
  await msg({ type: 'START', tabId: 11, targetUrl: url, config: { prompt: 'Keep going', fullAutoApproval: true } });
  await msg({ type: 'PAUSE' });
  assert.equal(state.session.job.enabled, false, 'user PAUSE must still pause in fullAutoApproval');
});
