import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { pageAction } from '../adapter.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('content.js enforces Gemini-Bridge paired consent, OUTER_GUARD_WORDS, FORBIDDEN_HIDE_TAGS, and highRisk exclusions', async () => {
  const contentScript = fs.readFileSync(path.join(root, 'content.js'), 'utf8');
  const classifierScript = fs.readFileSync(path.join(root, 'dialog-classifier.js'), 'utf8');

  for (const token of [
    'remy-confirmation-card',
    'remy-confirmation-card-v2',
    'section.gem-banner-container',
    '.gem-banner-container',
    'gem-banner',
    '[data-preview-consent-card]',
    '[data-test-id="gem-banner-title-slot"]',
    '[data-test-id="gem-banner-description-slot"]',
    'OUTER_GUARD_WORDS',
    'FORBIDDEN_HIDE_TAGS',
    'highRiskActionOptionPattern',
  ]) {
    assert.ok(contentScript.includes(token), `content.js must include ${token}`);
  }

  const browser = await chromium.launch({ headless: true, executablePath: process.env.TEST_CHROMIUM_PATH || undefined });
  try {
    const context = await browser.newContext();
    await context.route('**/*', route => route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><html><body><main id="host-root"></main></body></html>',
    }));

    const runCase = async (html, expectApproved, label) => {
      const page = await context.newPage();
      await page.addInitScript(() => {
        window.__ipc = [];
        window.__onMsg = [];
        window.chrome = {
          runtime: {
            id: 'gem-consent-test',
            onMessage: { addListener(fn) { window.__onMsg.push(fn); } },
            sendMessage: async m => { window.__ipc.push(m); return { ok: true }; },
          },
        };
      });
      await page.goto('https://gemini.google.com/app/consent-fixture');
      await page.addScriptTag({ content: classifierScript });
      await page.addScriptTag({ content: contentScript });
      await page.evaluate(markup => {
        window.__ipc = [];
        document.getElementById('host-root').innerHTML = markup;
        for (const fn of window.__onMsg) fn({ type: 'SCAN_DIALOG_CONTEXT', reset: true }, {}, () => {});
      }, html);
      await page.waitForTimeout(250);
      const msgs = await page.evaluate(() => window.__ipc.map(m => m.type));
      await page.close();
      assert.equal(
        msgs.includes('ROUTINE_APPROVAL_OBSERVED'),
        expectApproved,
        `${label} (got ${JSON.stringify(msgs)})`,
      );
    };

    // Positive: paired controls across all Gemini consent card schemas
    await runCase(
      `<remy-confirmation-card><p>Allow tool call?</p><div><button>Don't allow</button><button>Allow once</button></div></remy-confirmation-card>`,
      true,
      'remy-confirmation-card paired Don\'t allow + Allow once',
    );
    await runCase(
      `<remy-confirmation-card-v2><p>Allow MCP command?</p><div><button><span><span>不允许</span></span></button><button><span><span>允许一次</span></span></button></div></remy-confirmation-card-v2>`,
      true,
      'remy-confirmation-card-v2 nested ZH 不允许 + 允许一次',
    );
    await runCase(
      `<section class="gem-banner-container"><gem-banner><div data-test-id="gem-banner-title-slot">Run windows_status?</div><div data-test-id="gem-banner-description-slot">MCP tool request</div><div class="actions"><gem-button><button>Deny</button></gem-button><gem-button><button>Allow</button></gem-button></div></gem-banner></section>`,
      true,
      'section.gem-banner-container + gem-button paired Deny + Allow',
    );
    await runCase(
      `<div data-preview-consent-card="1"><p>Allow preview tool?</p><div><button>Cancel</button><button>Allow once</button></div></div>`,
      true,
      '[data-preview-consent-card] paired Cancel + Allow once',
    );

    // Negative: missing paired Deny control
    await runCase(
      `<section class="gem-banner-container"><gem-banner><div data-test-id="gem-banner-title-slot">Unpaired card</div><div><button>Allow once</button></div></gem-banner></section>`,
      false,
      'must reject lone Allow once without paired Deny button',
    );

    // Negative: outer response/chrome action bar (OUTER_GUARD_WORDS)
    await runCase(
      `<model-response><div class="response-text">Click Allow once if prompted.</div><div class="actions"><button>Good response</button><button>Bad response</button><button>Copy response</button><button>Allow</button></div></model-response>`,
      false,
      'must reject outer response action bar matching OUTER_GUARD_WORDS',
    );

    // Negative: high-risk option pattern & OAuth sign-in exclusions
    await runCase(
      `<remy-confirmation-card><p>Confirm production action?</p><div><button>Cancel</button><button>Merge and deploy</button></div></remy-confirmation-card>`,
      false,
      'must exclude highRiskActionOptionPattern (Merge and deploy)',
    );
    await runCase(
      `<remy-confirmation-card><p>确认操作？</p><div><button>取消</button><button>确认并发布</button></div></remy-confirmation-card>`,
      false,
      'must exclude ZH highRiskActionOptionPattern (确认并发布)',
    );
    await runCase(
      `<remy-confirmation-card><p>Sign in required</p><div><button>Cancel</button><button>Authorize with GitHub</button></div></remy-confirmation-card>`,
      false,
      'must reject OAuth authorization card',
    );

    // Negative: disabled gem-button / aria-hidden card
    await runCase(
      `<section class="gem-banner-container"><gem-banner><div><gem-button class="gem-button-disabled"><button>Reject</button></gem-button><gem-button class="gem-button-disabled"><button>Allow once</button></gem-button></div></gem-banner></section>`,
      false,
      'must ignore disabled .gem-button-disabled controls',
    );
    await runCase(
      `<remy-confirmation-card aria-hidden="true"><div><button>Cancel</button><button>Allow</button></div></remy-confirmation-card>`,
      false,
      'must ignore aria-hidden="true" consent cards',
    );

    await context.close();
  } finally {
    await browser.close();
  }
});


test('Playwright Gemini Agent (/u/6/agent) & Claude parity: DOM selectors, 3-factor structural receipt, MCP verbs, fullAuto/decisionPolicy, and single-promotion pin', async () => {
  const contentScript = fs.readFileSync(path.join(root, 'content.js'), 'utf8');
  const classifierScript = fs.readFileSync(path.join(root, 'dialog-classifier.js'), 'utf8');
  const browser = await chromium.launch({ headless: true, executablePath: process.env.TEST_CHROMIUM_PATH || undefined });
  const agentUrl = 'https://gemini.google.com/u/6/agent';
  const claudeUrl = 'https://claude.ai/chat/55556666-7777';

  try {
    const context = await browser.newContext();
    await context.route('**/*', route => route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><html><body><main id="agent-feed"></main><input-area-v2 id="composer"><div contenteditable="true" role="textbox" id="editor"></div><button type="submit" id="safety-btn" data-test-id="double-check-response" mattooltip="Safety shield">Shield</button><button type="button" id="send-btn" data-test-id="agent-send-btn" mattooltip="Send message">Send</button></input-area-v2></body></html>',
    }));

    // 1. Broader Gemini Agent selectors, safety button exclusion, busySelector strict aria-busy="true", and 3-factor structural receipt (Markdown + repeated prompt + exclusion of aria-live/sr-only/hidden)
    const page = await context.newPage();
    await page.addInitScript(() => {
      window.__ipc = [];
      window.__onMsg = [];
      window.chrome = {
        runtime: {
          id: 'gem-agent-parity-test',
          onMessage: { addListener(fn) { window.__onMsg.push(fn); } },
          sendMessage: async m => { window.__ipc.push(m); return { ok: true, allowed: true, runDeadline: Date.now() + 20_000 }; },
        },
      };
    });
    await page.goto(agentUrl);
    await page.addScriptTag({ content: classifierScript });
    await page.addScriptTag({ content: contentScript });

    // dialog-classifier recognizes input-area-v2 [contenteditable="true"] as composerPresent
    const dcCheck = await page.evaluate(() => {
      const dlg = document.createElement('div');
      dlg.setAttribute('role', 'dialog');
      dlg.setAttribute('data-side', 'bottom');
      dlg.textContent = 'Model selector';
      document.body.appendChild(dlg);
      const res = window.__agentContinueClassifyDialog({ reset: true });
      dlg.remove();
      return res;
    });
    assert.equal(dcCheck.safe, true, 'anchored popover with input-area-v2 composer must stay safe');

    // busySelector checks strictly aria-busy="true" (not aria-busy="false")
    await page.evaluate(() => {
      const feed = document.getElementById('agent-feed');
      feed.innerHTML = '<agent-response><div id="busy-node" aria-busy="false">Idle</div></agent-response>';
    });
    const idleCheck = await page.evaluate(pageAction, {
      mode: 'check', expectedUrl: agentUrl, prompt: '', waitForIdle: true, runId: 'r-idle', runDeadline: Date.now() + 10_000,
    });
    assert.equal(idleCheck.status, 'ready', 'aria-busy="false" must NOT trigger busy');

    await page.evaluate(() => { document.getElementById('busy-node').setAttribute('aria-busy', 'true'); });
    const busyCheck = await page.evaluate(pageAction, {
      mode: 'check', expectedUrl: agentUrl, prompt: '', waitForIdle: true, runId: 'r-busy', runDeadline: Date.now() + 10_000,
    });
    assert.equal(busyCheck.status, 'busy', 'agent-response [aria-busy="true"] must trigger busy');

    // 3-factor structural receipt fallback with ZERO turn tags, Markdown prompt, AND repeated prompt!
    await page.evaluate(() => {
      const feed = document.getElementById('agent-feed');
      feed.innerHTML = ''
        + '<div class="prior-bubble"><strong>Check</strong> <code>status</code> now</div>'
        + '<div aria-live="polite" id="live-echo"></div>'
        + '<div role="status" id="status-echo"></div>'
        + '<div class="sr-only" id="sr-echo"></div>'
        + '<div class="cdk-visually-hidden" id="cdk-echo"></div>'
        + '<div style="display:none" id="hidden-echo"></div>';
      window.__sendClicks = 0;
      window.__safetyClicks = 0;
      document.getElementById('safety-btn').addEventListener('click', () => { window.__safetyClicks++; });
      document.getElementById('send-btn').addEventListener('click', () => {
        window.__sendClicks++;
        const ed = document.getElementById('editor');
        ed.textContent = '';
        // Append plain rendered bubble WITHOUT any user-query / data-turn-role tag!
        const bubble = document.createElement('div');
        bubble.className = 'plain-agent-bubble';
        bubble.innerHTML = '<strong>Check</strong> <code>status</code> now';
        document.getElementById('agent-feed').appendChild(bubble);
      });
    });

    const structSend = await page.evaluate(pageAction, {
      mode: 'send',
      expectedUrl: agentUrl,
      prompt: '**Check** `status` now',
      sendMethod: 'button',
      runId: 'r-struct-1',
      runDeadline: Date.now() + 10_000,
      receiptHardTimeoutMs: 4000,
      receiptIdleTimeoutMs: 4000,
    });
    assert.equal(structSend.status, 'sent', JSON.stringify(structSend));
    assert.equal(structSend.diagnosticProgress?.observations?.structuralFeedReceipt, true);
    assert.equal(await page.evaluate(() => window.__sendClicks), 1);
    assert.equal(await page.evaluate(() => window.__safetyClicks), 0, 'must never click safety shield button');

    // Negative structural receipt: echo ONLY inside aria-live / role="status" / .sr-only / .cdk-visually-hidden / hidden must NOT confirm!
    await page.evaluate(() => {
      document.getElementById('agent-feed').innerHTML = ''
        + '<div aria-live="polite" id="live-echo"></div>'
        + '<div role="status" id="status-echo"></div>'
        + '<div class="sr-only" id="sr-echo"></div>'
        + '<div class="cdk-visually-hidden" id="cdk-echo"></div>'
        + '<div style="display:none" id="hidden-echo"></div>';
      const oldBtn = document.getElementById('send-btn');
      const freshBtn = oldBtn.cloneNode(true);
      oldBtn.replaceWith(freshBtn);
      freshBtn.addEventListener('click', () => {
        document.getElementById('editor').textContent = '';
        for (const id of ['live-echo', 'status-echo', 'sr-echo', 'cdk-echo', 'hidden-echo']) {
          document.getElementById(id).textContent = 'Phantom echo text';
        }
      });
    });
    const phantomRes = await page.evaluate(pageAction, {
      mode: 'send',
      expectedUrl: agentUrl,
      prompt: 'Phantom echo text',
      sendMethod: 'button',
      runId: 'r-phantom',
      runDeadline: Date.now() + 1800,
      receiptHardTimeoutMs: 1000,
      receiptIdleTimeoutMs: 1000,
    });
    assert.equal(phantomRes.status, 'unknown', 'hidden/aria-live/sr-only/cdk-visually-hidden echoes must NOT trigger structural receipt');
    assert.notEqual(phantomRes.diagnosticProgress?.observations?.structuralFeedReceipt, true);

    // 2. MCP tool verbs + standalone Gemini tool card + non-tool Workspace action-card isolation
    await page.evaluate(() => {
      window.__mcpClicks = 0;
      window.__wsClicks = 0;
      const feed = document.getElementById('agent-feed');
      feed.innerHTML = '<div data-test-id="tool-approval-card"><p>Allow Gemini to run tool windows_status using MCP?</p><button id="mcp-cancel">Cancel</button><button id="mcp-run">Run tool</button></div>';
      document.getElementById('mcp-run').addEventListener('click', () => { window.__mcpClicks++; });
    });
    const mcpAuto = await page.evaluate(pageAction, {
      mode: 'check', expectedUrl: agentUrl, prompt: '', autoAllow: true, runId: 'r-mcp-1', runDeadline: Date.now() + 10_000,
    });
    assert.equal(mcpAuto.diagnosticCode, 'auto-allowed-prompt', JSON.stringify(mcpAuto));
    assert.equal(await page.evaluate(() => window.__mcpClicks), 1);

    // Chinese MCP verb ("确认执行") in class*="remy-confirmation-card" card
    await page.evaluate(() => {
      window.__zhMcpClicks = 0;
      const feed = document.getElementById('agent-feed');
      feed.innerHTML = '<div class="my-remy-confirmation-card-wrap"><p>允许 Gemini 调用 MCP 工具 windows_status？</p><button>取消</button><button id="zh-mcp-run">确认执行</button></div>';
      document.getElementById('zh-mcp-run').addEventListener('click', () => { window.__zhMcpClicks++; });
    });
    const zhMcp = await page.evaluate(pageAction, {
      mode: 'check', expectedUrl: agentUrl, prompt: '', autoAllow: true, runId: 'r-mcp-zh', runDeadline: Date.now() + 10_000,
    });
    assert.equal(zhMcp.diagnosticCode, 'auto-allowed-prompt', JSON.stringify(zhMcp));
    assert.equal(await page.evaluate(() => window.__zhMcpClicks), 1);

    // Non-tool Workspace <action-card> ("Confirm" / "Cancel") MUST NOT emit DECISION_CARD_OBSERVED or click Confirm!
    await page.evaluate(() => {
      window.__ipc = [];
      window.__wsClicks = 0;
      document.getElementById('agent-feed').innerHTML = '<action-card><p>Save draft to Calendar?</p><button id="ws-confirm">Confirm</button><button id="ws-cancel">Cancel</button></action-card>';
      document.getElementById('ws-confirm').addEventListener('click', () => { window.__wsClicks++; });
      for (const fn of window.__onMsg) fn({ type: 'SCAN_DIALOG_CONTEXT', reset: true }, {}, () => {});
    });
    await page.waitForTimeout(250);
    const wsIpcTypes = await page.evaluate(() => window.__ipc.map(m => m.type));
    assert.equal(wsIpcTypes.includes('DECISION_CARD_OBSERVED'), false, `non-tool Workspace action-card must not emit DECISION_CARD_OBSERVED (got ${JSON.stringify(wsIpcTypes)})`);
    const wsReady = await page.evaluate(pageAction, {
      mode: 'check', expectedUrl: agentUrl, prompt: '', autoAllow: true, decisionPolicy: { enabled: true, allowLocalFallback: true }, runId: 'r-ws', runDeadline: Date.now() + 10_000,
    });
    assert.equal(wsReady.status, 'ready', JSON.stringify(wsReady));
    assert.equal(await page.evaluate(() => window.__wsClicks), 0);

    // 3. Structured decision card on Gemini Agent: off -> ready; decisionPolicy -> clicks local fallback; content.js emits DECISION_CARD_OBSERVED
    await page.evaluate(() => {
      window.__ipc = [];
      window.__decClicks = [];
      document.getElementById('agent-feed').innerHTML = '<agent-response><p>Grammarly tool is unavailable. How would you like me to proceed?</p><div class="opts"><button id="dec-local">Use local fallback</button><button id="dec-wait">Wait for my account</button></div></agent-response>';
      document.getElementById('dec-local').addEventListener('click', () => window.__decClicks.push('local'));
      document.getElementById('dec-wait').addEventListener('click', () => window.__decClicks.push('wait'));
      for (const fn of window.__onMsg) fn({ type: 'SCAN_DIALOG_CONTEXT', reset: true }, {}, () => {});
    });
    await page.waitForTimeout(250);
    const decIpc = await page.evaluate(() => window.__ipc.map(m => m.type));
    assert.equal(decIpc.includes('DECISION_CARD_OBSERVED'), true, `Gemini Agent must emit DECISION_CARD_OBSERVED (got ${JSON.stringify(decIpc)})`);

    // When both decisionPolicy.enabled and fullAutoApproval are false on Gemini, return ready (do NOT block with decision-required)
    const decOff = await page.evaluate(pageAction, {
      mode: 'check', expectedUrl: agentUrl, prompt: '', decisionPolicy: { enabled: false }, fullAutoApproval: false, runId: 'r-dec-off', runDeadline: Date.now() + 10_000,
    });
    assert.equal(decOff.status, 'ready', JSON.stringify(decOff));
    assert.deepEqual(await page.evaluate(() => window.__decClicks), []);

    // When decisionPolicy.enabled && allowLocalFallback: clicks local fallback!
    const decOn = await page.evaluate(pageAction, {
      mode: 'check', expectedUrl: agentUrl, prompt: '', decisionPolicy: { enabled: true, allowLocalFallback: true }, runId: 'r-dec-on', runDeadline: Date.now() + 10_000,
    });
    assert.equal(decOn.diagnosticCode, 'decision-policy-acted', JSON.stringify(decOn));
    assert.deepEqual(await page.evaluate(() => window.__decClicks), ['local']);

    // 4. fullAutoApproval on Gemini Agent: inline OAuth card returns hold-human-only (NOT blocked/oauth-required)
    await page.evaluate(() => {
      document.getElementById('agent-feed').innerHTML = '<action-card><p>Requires account linking to connect Google Drive.</p><button>Link account</button><button>Cancel</button></action-card>';
    });
    const oauthFullAuto = await page.evaluate(pageAction, {
      mode: 'check', expectedUrl: agentUrl, prompt: '', fullAutoApproval: true, runId: 'r-oauth-fa', runDeadline: Date.now() + 10_000,
    });
    assert.equal(oauthFullAuto.status, 'busy', JSON.stringify(oauthFullAuto));
    assert.equal(oauthFullAuto.diagnosticCode, 'hold-human-only', JSON.stringify(oauthFullAuto));

    // 5. Same-tab SPA promotion with single-promotion pin inside pageAction
    await page.evaluate(() => {
      document.getElementById('agent-feed').innerHTML = '';
      const oldBtn = document.getElementById('send-btn');
      const freshBtn = oldBtn.cloneNode(true);
      oldBtn.replaceWith(freshBtn);
      freshBtn.addEventListener('click', () => {
        const txt = document.getElementById('editor').textContent;
        document.getElementById('editor').textContent = '';
        history.pushState({}, '', '/u/6/agent/conv_promoted_1');
        const q = document.createElement('agent-user-query');
        q.textContent = txt;
        document.getElementById('agent-feed').appendChild(q);
      });
    });
    const promoSend = await page.evaluate(pageAction, {
      mode: 'send',
      expectedUrl: agentUrl,
      prompt: 'Promote me to conv_promoted_1',
      sendMethod: 'button',
      runId: 'r-promo-1',
      runDeadline: Date.now() + 10_000,
    });
    assert.equal(promoSend.status, 'sent', JSON.stringify(promoSend));

    // Single-promotion pin: jumping to a SECOND thread ID after first promotion fails samePage()!
    await page.goto(agentUrl);
    await page.evaluate(() => {
      const oldBtn = document.getElementById('send-btn');
      const freshBtn = oldBtn.cloneNode(true);
      oldBtn.replaceWith(freshBtn);
      freshBtn.addEventListener('click', () => {
        document.getElementById('editor').textContent = '';
        history.pushState({}, '', '/u/6/agent/conv_first');
        setTimeout(() => { history.pushState({}, '', '/u/6/agent/conv_second'); }, 80);
      });
    });
    const doubleJump = await page.evaluate(pageAction, {
      mode: 'send',
      expectedUrl: agentUrl,
      prompt: 'Double jump must fail pin',
      sendMethod: 'button',
      runId: 'r-promo-2',
      runDeadline: Date.now() + 4000,
    });
    assert.equal(doubleJump.status, 'unknown', 'second thread ID after single-promotion pin must fail closed');

    // 6. Nested confirmation card inside <model-response> must NOT be dropped by FORBIDDEN_HIDE_TAGS,
    //    and decision option buttons with trailing chevron <svg> must NOT be skipped as answered
    await page.goto(agentUrl);
    await page.addScriptTag({ content: classifierScript });
    await page.addScriptTag({ content: contentScript });
    await page.evaluate(() => {
      window.__ipc = [];
      document.getElementById('agent-feed').innerHTML = ''
        + '<model-response>'
        + '  <div class="markdown">Checking local host...</div>'
        + '  <div data-test-id="tool-approval-card"><p>Allow Gemini to run tool windows_status using MCP?</p><button>Cancel</button><button>Run tool</button></div>'
        + '</model-response>';
      for (const fn of window.__onMsg) fn({ type: 'SCAN_DIALOG_CONTEXT', reset: true }, {}, () => {});
    });
    await page.waitForTimeout(250);
    const nestedCardIpc = await page.evaluate(() => window.__ipc.map(m => m.type));
    assert.equal(nestedCardIpc.includes('ROUTINE_APPROVAL_OBSERVED'), true, `nested tool-approval card inside <model-response> must emit ROUTINE_APPROVAL_OBSERVED (got ${JSON.stringify(nestedCardIpc)})`);

    // Trailing chevron <svg> on Gemini decision option buttons must NOT trigger hasCheckSvg false skip
    await page.evaluate(() => {
      window.__ipc = [];
      window.__svgDecClicks = 0;
      document.getElementById('agent-feed').innerHTML = ''
        + '<agent-response>'
        + '  <p>Tool unavailable. How would you like me to proceed?</p>'
        + '  <div class="opts">'
        + '    <button id="svg-local"><span>Use local fallback</span><svg width="12" height="12"><path d="M2 2 L10 6 L2 10"/></svg></button>'
        + '    <button id="svg-wait">Wait for my account</button>'
        + '  </div>'
        + '</agent-response>';
      document.getElementById('svg-local').addEventListener('click', () => { window.__svgDecClicks++; });
      for (const fn of window.__onMsg) fn({ type: 'SCAN_DIALOG_CONTEXT', reset: true }, {}, () => {});
    });
    await page.waitForTimeout(250);
    const svgDecIpc = await page.evaluate(() => window.__ipc.map(m => m.type));
    assert.equal(svgDecIpc.includes('DECISION_CARD_OBSERVED'), true, `Gemini decision option with trailing chevron svg must emit DECISION_CARD_OBSERVED (got ${JSON.stringify(svgDecIpc)})`);
    const svgDecRes = await page.evaluate(pageAction, {
      mode: 'check', expectedUrl: agentUrl, prompt: '', decisionPolicy: { enabled: true, allowLocalFallback: true }, runId: 'r-svg-dec', runDeadline: Date.now() + 10_000,
    });
    assert.equal(svgDecRes.diagnosticCode, 'decision-policy-acted', JSON.stringify(svgDecRes));
    assert.equal(await page.evaluate(() => window.__svgDecClicks), 1);

    // 7. Cross-bubble snake_case underscore preservation & short-needle false-positive guard in real Chromium
    await page.evaluate(() => {
      document.getElementById('agent-feed').innerHTML = '<div class="prior">Ran windows_status cleanly</div>';
      const oldBtn = document.getElementById('send-btn');
      const freshBtn = oldBtn.cloneNode(true);
      oldBtn.replaceWith(freshBtn);
      freshBtn.addEventListener('click', () => {
        const txt = document.getElementById('editor').textContent;
        document.getElementById('editor').textContent = '';
        const b = document.createElement('div');
        b.textContent = txt;
        document.getElementById('agent-feed').appendChild(b);
      });
    });
    const snakeRes = await page.evaluate(pageAction, {
      mode: 'send', expectedUrl: agentUrl, prompt: 'Check my_task now', sendMethod: 'button', runId: 'r-snake', runDeadline: Date.now() + 8000, receiptHardTimeoutMs: 4000, receiptIdleTimeoutMs: 4000,
    });
    assert.equal(snakeRes.status, 'sent', `windows_status + my_task must confirm sent: ${JSON.stringify(snakeRes)}`);
    assert.equal(snakeRes.diagnosticProgress?.observations?.structuralFeedReceipt, true);

    for (const [shortPrompt, unrelatedText] of [['1', '1 error detected'], ['ok', 'token ok here'], ['continue', 'we will continue later']]) {
      await page.evaluate(unrelated => {
        document.getElementById('agent-feed').innerHTML = '';
        const oldBtn = document.getElementById('send-btn');
        const freshBtn = oldBtn.cloneNode(true);
        oldBtn.replaceWith(freshBtn);
        freshBtn.addEventListener('click', () => {
          document.getElementById('editor').textContent = '';
          const b = document.createElement('div');
          b.textContent = unrelated;
          document.getElementById('agent-feed').appendChild(b);
        });
      }, unrelatedText);
      const shortRes = await page.evaluate(pageAction, {
        mode: 'send', expectedUrl: agentUrl, prompt: shortPrompt, sendMethod: 'button', runId: 'r-short-' + shortPrompt, runDeadline: Date.now() + 1800, receiptHardTimeoutMs: 900, receiptIdleTimeoutMs: 900,
      });
      assert.equal(shortRes.status, 'unknown', `short prompt ${JSON.stringify(shortPrompt)} must NOT false-confirm against ${JSON.stringify(unrelatedText)}`);
      assert.notEqual(shortRes.diagnosticProgress?.observations?.structuralFeedReceipt, true);
    }

    // 8. Claude fullAutoApproval structured decision parity (with trailing chevron <svg>)
    const claudePage = await context.newPage();
    await claudePage.addInitScript(() => {
      window.__ipc = [];
      window.__onMsg = [];
      window.chrome = {
        runtime: {
          id: 'claude-parity-test',
          onMessage: { addListener(fn) { window.__onMsg.push(fn); } },
          sendMessage: async m => { window.__ipc.push(m); return { ok: true }; },
        },
      };
    });
    await claudePage.route('**/*', route => route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><html><body><main><div class="font-claude-response"><p>How would you like me to proceed?</p><div class="opts"><button id="cl-dev"><span>Continue development</span><svg width="12" height="12"><path d="M2 2 L10 6 L2 10"/></svg></button><button id="cl-wait">Wait</button></div></div></main><fieldset><div class="ProseMirror" contenteditable="true" role="textbox"></div><button aria-label="Send message">Send</button></fieldset></body></html>',
    }));
    await claudePage.goto(claudeUrl);
    await claudePage.addScriptTag({ content: classifierScript });
    await claudePage.addScriptTag({ content: contentScript });
    await claudePage.evaluate(() => {
      window.__clClicks = 0;
      document.getElementById('cl-dev').addEventListener('click', () => { window.__clClicks++; });
      for (const fn of window.__onMsg) fn({ type: 'SCAN_DIALOG_CONTEXT', reset: true }, {}, () => {});
    });
    await claudePage.waitForTimeout(250);
    const clIpc = await claudePage.evaluate(() => window.__ipc.map(m => m.type));
    assert.equal(clIpc.includes('DECISION_CARD_OBSERVED'), true, `Claude must emit DECISION_CARD_OBSERVED (got ${JSON.stringify(clIpc)})`);
    const clFullAuto = await claudePage.evaluate(pageAction, {
      mode: 'check', expectedUrl: claudeUrl, prompt: '', fullAutoApproval: true, runId: 'r-cl-fa', runDeadline: Date.now() + 10_000,
    });
    assert.equal(clFullAuto.diagnosticCode, 'decision-policy-acted', JSON.stringify(clFullAuto));
    assert.equal(await claudePage.evaluate(() => window.__clClicks), 1);

    await claudePage.close();
    await page.close();
    await context.close();
  } finally {
    await browser.close();
  }
});
