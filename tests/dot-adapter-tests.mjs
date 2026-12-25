// Synthetic Dot DOM matching observed structural attributes. No real messages,
// user attachments, signed-in sessions, or live ChatGPT network calls are used.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(process.env.EXTENSION_ROOT || path.dirname(here));
const { pageAction } = await import(pathToFileURL(path.join(root, 'adapter.js')));
const { validateTarget } = await import(pathToFileURL(path.join(root, 'config.js')));
const playwright = process.env.PLAYWRIGHT_MODULE_PATH
  ? await import(pathToFileURL(path.resolve(process.env.PLAYWRIGHT_MODULE_PATH)).href)
  : await import('playwright');
const browser = await playwright.chromium.launch({ headless: true, executablePath: process.env.TEST_CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
const expectedUrl = 'https://chatgpt.com/dots/home';
const prompt = '  Synthetic dot continuation\n继续推进独立测试任务。\n  ';
const fixture = `<!doctype html><html><head><meta charset="utf-8"><style>
body { font: 16px sans-serif; padding: 20px; } [contenteditable] { min-height: 100px; white-space: pre-wrap; border: 1px solid gray; } [hidden] { display: none !important; }
</style></head><body>
<main id="conversation">
<article class="message-row self" data-message-id="acct~dot~Msg~user-old"><div class="message-body" data-message-id="acct~dot~Msg~user-old">Earlier synthetic request</div></article>
<article class="message-row" data-message-id="acct~dot~Msg~assistant-old"><div class="message-body" data-message-id="acct~dot~Msg~assistant-old">Earlier synthetic response</div></article>
</main>
<div data-composer-root><div data-composer-body><div data-composer-input><div data-composer-markdown contenteditable="true" role="textbox" aria-label="Message"></div></div><div id="attachment-slot"></div><button type="button" aria-label="Send" disabled>Send</button></div></div>
<script>
window.fixture = { checks: 0, sends: 0, stops: 0, inputs: 0, beforeInputs: 0, requiresBeforeInput: false, beforeInputAccepted: false, frameworkReplacements: 0, actions: [], remounts: 0, allowed: true, cancelOnInput: false, cancelOnStop: false, idPlacement: 'both', acknowledgement: 'new', switchIdentityAtCheck: null, whitespaceAtCheck: null, cancelWithWhitespace: false, modifiedDraft: null, clipboardCalls: 0, focusCalls: 0, sentTexts: [] };
let editor = document.querySelector('[data-composer-markdown]');
let send = document.querySelector('button[aria-label="Send"]');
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
window.setIdentity = prefix => {
  for (const node of document.querySelectorAll('[data-message-id]')) {
    const parts = node.getAttribute('data-message-id').split('~');
    node.setAttribute('data-message-id', prefix + '~' + parts.slice(2).join('~'));
  }
};
window.appendMessage = (text, key, self = true) => {
  const row = document.createElement('article'); row.className = 'message-row' + (self ? ' self' : '');
  const body = document.createElement('div'); body.className = 'message-body'; body.innerText = text;
  if (fixture.idPlacement !== 'body') row.setAttribute('data-message-id', key);
  if (fixture.idPlacement !== 'row') body.setAttribute('data-message-id', key);
  row.append(body); document.querySelector('#conversation').append(row); return body;
};
Object.defineProperty(navigator, 'clipboard', { value: { readText() { fixture.clipboardCalls++; return ''; }, writeText() { fixture.clipboardCalls++; } }, configurable: true });
window.focus = () => { fixture.focusCalls++; };
window.chrome = { runtime: { sendMessage: async message => {
  if (message.type !== 'CHECK_RUN') throw new Error('Unexpected fixture request');
  fixture.checks++;
  if (fixture.switchIdentityAtCheck === fixture.checks) setIdentity('other-account~other-dot');
  if (fixture.whitespaceAtCheck === fixture.checks) {
    editor.textContent = editor.innerText + ' ';
    fixture.modifiedDraft = editor.innerText;
    if (fixture.cancelWithWhitespace) fixture.allowed = false;
  }
  return { ok: true, allowed: fixture.allowed };
} } };
const onInput = () => {
  fixture.inputs++;
  if (fixture.cancelOnInput) fixture.allowed = false;
  if (send) send.disabled = !editor.innerText.trim() || (fixture.requiresBeforeInput && !fixture.beforeInputAccepted);
};
const onSend = () => {
  fixture.sends++;
  fixture.actions.push('send');
  const text = logicalText(editor); fixture.sentTexts.push(text); editor.textContent = ''; send.disabled = true;
  if (fixture.acknowledgement === 'new') appendMessage(text, 'acct~dot~Msg~new-' + fixture.sends);
  if (fixture.acknowledgement === 'clone-old') {
    const old = document.querySelector('article.message-row.self');
    const clone = old.cloneNode(true); old.remove(); document.querySelector('#conversation').append(clone);
  }
};
window.bindComposer = () => {
  editor = document.querySelector('[data-composer-markdown]');
  send = document.querySelector('button[aria-label="Send"]');
  editor.removeEventListener('input', onInput);
  editor.addEventListener('input', onInput);
  if (send) { send.removeEventListener('click', onSend); send.addEventListener('click', onSend); }
};
bindComposer();
// This models an explicit stop-to-send transition. It is a synthetic regression
// fixture, not a claim that the current Dot UI exposes this particular control.
window.startWork = ({ replaceSend = true, remount = false, delay = 80 } = {}) => {
  if (replaceSend) send.hidden = true;
  const stop = document.createElement('button');
  stop.type = 'button'; stop.setAttribute('aria-label', 'Stop generating'); stop.textContent = 'Stop';
  stop.addEventListener('click', () => {
    fixture.stops++; fixture.actions.push('stop');
    stop.disabled = true;
    if (fixture.cancelOnStop) fixture.allowed = false;
    setTimeout(() => {
      if (remount) {
        const old = document.querySelector('[data-composer-root]');
        const replacement = old.cloneNode(true);
        replacement.querySelector('button[aria-label="Stop generating"]').remove();
        replacement.querySelector('button[aria-label="Send"]').hidden = false;
        old.replaceWith(replacement); fixture.remounts++; bindComposer();
      } else { stop.remove(); send.hidden = false; }
      send.disabled = !editor.innerText.trim();
    }, delay);
  });
  document.querySelector('[data-composer-body]').append(stop);
};
</script></body></html>`;

let passed = 0;
let failed = 0;
async function scenario(name, callback) {
  const context = await browser.newContext();
  await context.route('**/*', route => route.fulfill({ status: 200, contentType: 'text/html', body: fixture }));
  const page = await context.newPage();
  await page.goto(expectedUrl);
  // Omitting waitForIdle exercises the force-by-default contract. Waiting tests
  // opt in explicitly so a future default change cannot silently weaken them.
  // These historical regressions exercise the explicit button strategy. Dot's
  // default Ctrl+Enter path is covered in dot-keyboard-tests and real MV3 tests.
  const args = { mode: 'send', expectedUrl, targetIdentity: 'acct~dot', prompt, sendMethod: 'button', runId: 'synthetic-dot-run', runDeadline: Date.now() + 12_000, stopMarkers: [] };
  try { await callback({ context, page, args }); passed++; console.log('PASS ' + name); }
  catch (error) { failed++; console.error('FAIL ' + name + ': ' + error.message); }
  finally { await context.close(); }
}

try {
  for (const change of ['route with stale history', 'new identity at the same URL']) await scenario('Dot blocks ' + change, async ({ page, args }) => {
    await page.evaluate(change => {
      if (change === 'route with stale history') history.replaceState(null, '', '/dots/synthetic-other');
      else appendMessage('Synthetic different conversation', 'acct~other~Msg~new');
    }, change);
    const outcome = await page.evaluate(pageAction, args);
    assert.equal(outcome.status, 'blocked');
    assert.deepEqual(await page.evaluate(() => [fixture.inputs, fixture.sends]), [0, 0]);
  });
  for (const [name, html, editorSelector, buttonSelector, receiptSelector] of [
    ['Dot', fixture, '[data-composer-markdown]', 'button[aria-label="Send"]', 'article.message-row.self:last-child .message-body'],
    ['ChatGPT', await fs.readFile(path.join(here, 'fixture.html'), 'utf8'), '#prompt-textarea', '[data-testid="send-button"]', '#history [data-message-author-role="user"]:last-child'],
  ]) {
    await scenario(name + ' fixture sends logical text rather than rendered newline artifacts', async ({ page }) => {
      await page.route('**/*', route => route.fulfill({ status: 200, contentType: 'text/html', body: html }));
      await page.goto(expectedUrl);
      for (const [markup, text] of [
        ['<p>First line</p><p>Second line</p>', 'First line\nSecond line'],
        ['<p>First line</p><p><br></p><p>Second line</p>', 'First line\n\nSecond line'],
        ['<p>First line</p><p><br></p>', 'First line\n'],
      ]) {
        const state = await page.evaluate(({ markup, editorSelector, buttonSelector, receiptSelector }) => {
          const editor = document.querySelector(editorSelector);
          editor.innerHTML = markup;
          const rendered = editor.innerText;
          editor.dispatchEvent(new InputEvent('input', { bubbles: true }));
          document.querySelector(buttonSelector).click();
          return { rendered, sent: fixture.sentTexts.at(-1), receipt: document.querySelector(receiptSelector)?.innerText };
        }, { markup, editorSelector, buttonSelector, receiptSelector });
        assert.notEqual(state.rendered, text);
        assert.equal(state.sent, text);
        assert.equal(state.receipt, text);
      }
    });
  }
  await scenario('Equivalent paragraph rendering after fill submits the unchanged draft exactly once', async ({ page, args }) => {
    await page.evaluate(() => {
      const editor = document.querySelector('[data-composer-markdown]');
      editor.addEventListener('input', () => {
        editor.innerHTML = '<div>Alpha</div><div>Beta</div>';
        const before = editor.innerText;
        setTimeout(() => {
          editor.innerHTML = '<p>Alpha</p><p>Beta</p>';
          fixture.presentationChanged = editor.innerText !== before;
        }, 15);
      }, { once: true });
    });
    const outcome = await page.evaluate(pageAction, { ...args, prompt: 'Alpha\nBeta' });
    const state = await page.evaluate(() => ({ sends: fixture.sends, presentationChanged: fixture.presentationChanged }));
    assert.equal(state.presentationChanged, true);
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
    assert.equal(state.sends, 1);
    assert.equal(await page.evaluate(() => fixture.sentTexts[0]), 'Alpha\nBeta');
  });

  await scenario('Explicit extension priority replaces existing and later text, and Auto uses one usable Dot button', async ({ page, args }) => {
    const editor = page.getByRole('textbox', { name: 'Message' });
    await editor.fill('Existing draft not intended to be sent');
    await page.evaluate(() => {
      const editor = document.querySelector('[data-composer-markdown]');
      editor.addEventListener('input', () => {
        setTimeout(() => { editor.textContent = 'Different text after the extension filled'; }, 15);
      }, { once: true });
    });
    const configured = 'Configured continuation only';
    const outcome = await page.evaluate(pageAction, { ...args, prompt: configured, sendMethod: 'auto', extensionPriority: true });
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
    const state = await page.evaluate(() => ({ sends: fixture.sends, texts: fixture.sentTexts }));
    assert.equal(state.sends, 1);
    assert.equal(state.texts[0].replace(/\u00a0/g, ' '), configured);
  });

  await scenario('A disabled duplicate does not mask the usable Send button in the same composer', async ({ page, args }) => {
    await page.evaluate(() => {
      const stale = document.createElement('button');
      stale.setAttribute('data-testid', 'send-button');
      stale.disabled = true;
      stale.textContent = 'Stale Send';
      document.querySelector('[data-composer-body]').prepend(stale);
    });
    const outcome = await page.evaluate(pageAction, { ...args, extensionPriority: true, sendMethod: 'auto' });
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
    assert.equal(await page.evaluate(() => fixture.sends), 1);
  });

  await scenario('A slow continually restored composer never dispatches the wrong draft', async ({ page, args }) => {
    await page.evaluate(() => {
      let measured = 0;
      Object.defineProperty(performance, 'now', { configurable: true, value: () => measured });
      const editor = document.querySelector('[data-composer-markdown]');
      editor.addEventListener('input', () => {
        measured += 3000;
        editor.textContent = 'SYNTHETIC_PAGE_RESTORE';
      });
    });
    const outcome = await page.evaluate(pageAction, { ...args, prompt: 'SYNTHETIC_SLOW_WRITE' });
    const observed = await page.evaluate(() => ({ inputs: fixture.inputs, sends: fixture.sends, text: document.querySelector('[data-composer-markdown]').textContent }));
    assert.equal(outcome.status, 'blocked');
    assert.equal(outcome.diagnosticCode, 'composer-slow-write');
    assert.equal(outcome.diagnosticProgress.counters.domWrites, 2);
    assert.equal(outcome.diagnosticProgress.counters.dispatchAttempts, 0);
    assert.equal(outcome.diagnosticProgress.timings.maxDomWriteMs, 3000);
    assert.deepEqual(observed, { inputs: 2, sends: 0, text: 'SYNTHETIC_PAGE_RESTORE' });
  });

  await scenario('A slow matching insertion still sends once when the composer remains ready', async ({ page, args }) => {
    await page.evaluate(() => {
      let measured = 0;
      Object.defineProperty(performance, 'now', { configurable: true, value: () => measured });
      document.querySelector('[data-composer-markdown]').addEventListener('input', () => { measured += 3000; });
    });
    const outcome = await page.evaluate(pageAction, { ...args, prompt: 'SYNTHETIC_SLOW_READY' });
    const observed = await page.evaluate(() => ({ inputs: fixture.inputs, sends: fixture.sends, texts: fixture.sentTexts }));
    assert.equal(outcome.status, 'sent');
    assert.equal(outcome.diagnosticProgress.counters.domWrites, 1);
    assert.equal(outcome.diagnosticProgress.counters.dispatchAttempts, 1);
    assert.deepEqual(observed, { inputs: 1, sends: 1, texts: ['SYNTHETIC_SLOW_READY'] });
  });

  await scenario('A slow write followed by a busy page records a retryable pre-submit result', async ({ page, args }) => {
    await page.evaluate(() => {
      let measured = 0;
      Object.defineProperty(performance, 'now', { configurable: true, value: () => measured });
      const editor = document.querySelector('[data-composer-markdown]');
      editor.addEventListener('input', () => {
        measured += 3000;
        const indicator = document.createElement('span');
        indicator.className = 'typing-indicator';
        indicator.textContent = 'Synthetic busy';
        document.body.append(indicator);
      });
    });
    const outcome = await page.evaluate(pageAction, { ...args, prompt: 'SYNTHETIC_SLOW_BUSY',
      waitForIdle: true, persistentDelivery: true });
    const observed = await page.evaluate(() => ({ inputs: fixture.inputs, sends: fixture.sends }));
    assert.equal(outcome.status, 'busy');
    assert.equal(outcome.retryable, true);
    assert.equal(outcome.diagnosticProgress.counters.domWrites, 1);
    assert.equal(outcome.diagnosticProgress.counters.dispatchAttempts, 0);
    assert.deepEqual(observed, { inputs: 1, sends: 0 });
  });

  await scenario('A slow matching composer without a Send control never dispatches before cancellation', async ({ page, args }) => {
    await page.evaluate(() => {
      let measured = 0;
      Object.defineProperty(performance, 'now', { configurable: true, value: () => measured });
      const editor = document.querySelector('[data-composer-markdown]');
      editor.addEventListener('input', () => {
        measured += 3000;
        document.querySelector('button[aria-label="Send"]').remove();
      });
    });
    const outcome = await page.evaluate(pageAction, { ...args, prompt: 'SYNTHETIC_SLOW_NO_SEND',
      sendMethod: 'button', persistentDelivery: true, runDeadline: Date.now() + 1800 });
    const observed = await page.evaluate(() => ({ inputs: fixture.inputs, sends: fixture.sends }));
    assert.equal(outcome.status, 'cancelled');
    assert.notEqual(outcome.retryable, true);
    assert.equal(outcome.diagnosticProgress.counters.domWrites, 1);
    assert.equal(outcome.diagnosticProgress.counters.dispatchAttempts, 0);
    assert.deepEqual(observed, { inputs: 1, sends: 0 });
  });

  await scenario('A slow write followed by revoked wait is not classified as an error', async ({ page, args }) => {
    await page.evaluate(() => {
      let measured = 0;
      Object.defineProperty(performance, 'now', { configurable: true, value: () => measured });
      const editor = document.querySelector('[data-composer-markdown]');
      editor.addEventListener('input', () => { measured += 3000; });
      chrome.runtime.sendMessage = async message => message.type === 'WAIT_RUN'
        ? { ok: true, allowed: false } : { ok: true, allowed: true };
    });
    const outcome = await page.evaluate(pageAction, { ...args, prompt: 'SYNTHETIC_SLOW_REVOKED',
      extensionClock: true, persistentDelivery: true });
    const observed = await page.evaluate(() => ({ inputs: fixture.inputs, sends: fixture.sends }));
    assert.equal(outcome.status, 'cancelled');
    assert.notEqual(outcome.retryable, true);
    assert.equal(outcome.diagnosticProgress.counters.domWrites, 1);
    assert.equal(outcome.diagnosticProgress.counters.dispatchAttempts, 0);
    assert.deepEqual(observed, { inputs: 1, sends: 0 });
  });

  for (const sendMethod of ['button', 'ctrl-enter']) {
    await scenario('Persistent text restoration is bounded and a later run can send via ' + sendMethod, async ({ page, args }) => {
      const configured = 'Send this configured text only';
      await page.evaluate(() => {
        const editor = document.querySelector('[data-composer-markdown]');
        fixture.restores = 0;
        fixture.restorationActive = true;
        fixture.keyDispatches = 0;
        editor.addEventListener('input', () => {
          setTimeout(() => {
            if (!fixture.restorationActive) return;
            fixture.restores++;
            editor.textContent = 'Composer state restored by the page';
          }, 10);
        });
        editor.addEventListener('keydown', event => {
          if (event.key !== 'Enter' || !event.ctrlKey) return;
          fixture.keyDispatches++;
          document.querySelector('button[aria-label="Send"]').click();
        });
      });
      const outcome = await page.evaluate(pageAction, {
        ...args, prompt: configured, sendMethod, runDeadline: Date.now() + 1800,
      });
      await page.waitForTimeout(60);
      const state = await page.evaluate(() => {
        fixture.restorationActive = false;
        return { restores: fixture.restores, inputs: fixture.inputs, sends: fixture.sends, keys: fixture.keyDispatches, texts: [...fixture.sentTexts] };
      });
      const next = await page.evaluate(pageAction, {
        ...args, prompt: configured, sendMethod, runId: 'synthetic-recovered-round', runDeadline: Date.now() + 12_000,
      });
      const recovered = await page.evaluate(() => ({ sends: fixture.sends, keys: fixture.keyDispatches, texts: fixture.sentTexts }));
      const counters = outcome.diagnosticProgress.counters;
      assert.ok(state.restores > 0, 'the page must repeatedly restore different text');
      assert.equal(counters.dispatchAttempts, 0, JSON.stringify({ outcome, state }));
      assert.deepEqual([state.sends, state.keys, state.texts], [0, 0, []], JSON.stringify({ outcome, state }));
      assert.notEqual(outcome.status, 'sent', JSON.stringify(outcome));
      assert.equal(next.status, 'sent', JSON.stringify({ next, recovered }));
      assert.deepEqual(recovered.texts, [configured]);
      assert.equal(recovered.sends, 1);
      assert.equal(recovered.keys, sendMethod === 'ctrl-enter' ? 1 : 0);
      assert.ok(state.inputs <= 2 && counters.domWrites + counters.modelWrites <= 2, JSON.stringify({ outcome, state }));
    });
  }

  await scenario('Extension priority cannot submit an attachment-only draft', async ({ page, args }) => {
    await page.evaluate(() => {
      const file = document.createElement('button');
      file.setAttribute('aria-label', 'Remove attachment');
      file.textContent = 'Synthetic attachment';
      document.querySelector('#attachment-slot').append(file);
    });
    const outcome = await page.evaluate(pageAction, { ...args, extensionPriority: true });
    assert.equal(outcome.status, 'draft');
    assert.equal(await page.evaluate(() => fixture.sends), 0);
    assert.equal(await page.getByRole('button', { name: 'Remove attachment' }).count(), 1);
  });

  await scenario('Dot home target is accepted while public/shared and non-HTTPS pages are rejected', async () => {
    assert.equal(validateTarget(expectedUrl), true);
    for (const url of ['https://chatgpt.com/', 'https://chatgpt.com/share/abc', 'https://example.invalid/dots/home', 'http://chatgpt.com/dots/home', 'https://chatgpt.com:8443/dots/home']) assert.equal(validateTarget(url), false, url);
  });
  await scenario('Dot self-check binds structural identity without filling or sending', async ({ page, args }) => {
    await page.evaluate(() => { document.querySelector('[data-composer-markdown]').textContent = 'Unsent text stays during self-check'; });
    const outcome = await page.evaluate(pageAction, { ...args, mode: 'check', runId: null, targetIdentity: null });
    assert.equal(outcome.status, 'ready', JSON.stringify(outcome));
    assert.equal(outcome.identity, 'acct~dot');
    assert.equal(outcome.assistantToken, 'acct~dot~Msg~assistant-old');
    assert.equal(outcome.assistantCount, 1);
    assert.deepEqual(await page.evaluate(() => [fixture.inputs, fixture.sends, fixture.checks]), [0, 0, 0]);
    assert.equal(await page.getByRole('textbox', { name: 'Message' }).innerText(), 'Unsent text stays during self-check');
  });
  await scenario('Dot sends through its Message editor and Send button and returns pre-send assistant state', async ({ page, args }) => {
    const outcome = await page.evaluate(pageAction, args);
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
    assert.equal(outcome.identity, 'acct~dot');
    assert.equal(outcome.assistantToken, 'acct~dot~Msg~assistant-old');
    assert.equal(outcome.assistantCount, 1);
    const state = await page.evaluate(() => ({ ...fixture }));
    assert.equal(state.sends, 1); assert.equal(state.clipboardCalls, 0); assert.equal(state.focusCalls, 0);
    // A native rich-text editor may use a double newline for a paragraph;
    // preserve the supplied content while normalizing only the comparison.
    assert.equal(state.sentTexts[0].replace(/\n{2,}/g, '\n').trim(), prompt.trim());
  });
  for (const placement of ['row', 'body']) {
    await scenario('Dot identity and receipt support IDs placed on ' + placement, async ({ page, args }) => {
      await page.evaluate(placement => {
        fixture.idPlacement = placement;
        for (const node of document.querySelectorAll(placement === 'row' ? '.message-body' : 'article.message-row')) node.removeAttribute('data-message-id');
      }, placement);
      const outcome = await page.evaluate(pageAction, args);
      assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
      assert.equal(outcome.identity, 'acct~dot');
      assert.equal(await page.evaluate(() => fixture.sends), 1);
    });
  }
  await scenario('Visible Dot typing indicator waits; hidden indicator and explicit override allow sending', async ({ page, args }) => {
    await page.evaluate(() => { const typing = document.createElement('div'); typing.className = 'typing-indicator'; typing.setAttribute('role', 'status'); typing.textContent = 'Thinking'; document.body.append(typing); });
    assert.equal((await page.evaluate(pageAction, { ...args, waitForIdle: true })).status, 'busy');
    assert.equal(await page.evaluate(() => fixture.inputs), 0);
    await page.evaluate(() => { document.querySelector('.typing-indicator').hidden = true; });
    assert.equal((await page.evaluate(pageAction, { ...args, waitForIdle: true })).status, 'sent');
    await page.evaluate(() => { document.querySelector('.typing-indicator').hidden = false; });
    assert.equal((await page.evaluate(pageAction, { ...args, waitForIdle: false })).status, 'sent');
    assert.equal(await page.evaluate(() => fixture.sends), 2);
  });
  await scenario('Default force mode sends while Dot is working and exposes a usable Send action', async ({ page, args }) => {
    await page.evaluate(() => {
      const typing = document.createElement('div'); typing.className = 'typing-indicator';
      typing.textContent = 'Synthetic work in progress'; document.body.append(typing);
    });
    const outcome = await page.evaluate(pageAction, args);
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
    assert.deepEqual(await page.evaluate(() => fixture.actions), ['send']);
    assert.equal(await page.evaluate(() => fixture.stops), 0);
  });
  await scenario('An editor remount during Stop authorization does not skip the same composer', async ({ page, args }) => {
    await page.evaluate(() => {
      startWork();
      const authorize = chrome.runtime.sendMessage;
      chrome.runtime.sendMessage = async message => {
        const reply = await authorize(message);
        if (fixture.checks === 2) {
          const original = document.querySelector('[data-composer-markdown]');
          original.replaceWith(original.cloneNode(false));
          bindComposer();
        }
        return reply;
      };
    });
    const configured = 'Continue after the editor remount';
    const outcome = await page.evaluate(pageAction, { ...args, prompt: configured });
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
    assert.deepEqual(await page.evaluate(() => fixture.actions), ['stop', 'send']);
    assert.deepEqual(await page.evaluate(() => fixture.sentTexts), [configured]);
  });
  // Controlled-editor fixtures exercise browser event contracts. They do not
  // claim knowledge of Dot's private framework implementation.
  await scenario('A controlled editor receives cancelable beforeinput before native insertion', async ({ page, args }) => {
    await page.evaluate(() => {
      fixture.requiresBeforeInput = true;
      document.querySelector('[data-composer-markdown]').addEventListener('beforeinput', event => {
        if (event.inputType !== 'insertText') return;
        fixture.beforeInputs++;
        fixture.beforeInputAccepted = event.cancelable && typeof event.data === 'string' && event.data.length > 0;
      });
    });
    const outcome = await page.evaluate(pageAction, args);
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
    assert.equal(await page.evaluate(() => fixture.beforeInputAccepted), true);
    assert.equal(await page.evaluate(() => fixture.beforeInputs), 1);
    assert.equal(await page.evaluate(() => fixture.sends), 1);
  });
  await scenario('Moving the selection during beforeinput does not append the initial replacement', async ({ page, args }) => {
    const configured = 'Configured selection replacement';
    await page.evaluate(() => {
      const input = document.querySelector('[data-composer-markdown]');
      input.textContent = 'Existing draft';
      fixture.selectionMoves = 0;
      fixture.inputValues = [];
      input.addEventListener('beforeinput', event => {
        if (event.inputType !== 'insertText') return;
        const range = document.createRange();
        range.selectNodeContents(input); range.collapse(false);
        const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
        fixture.selectionMoves++;
      });
      input.addEventListener('input', () => fixture.inputValues.push(input.innerText));
    });
    const outcome = await page.evaluate(pageAction, { ...args, prompt: configured });
    const state = await page.evaluate(() => ({ moves: fixture.selectionMoves, values: fixture.inputValues, texts: fixture.sentTexts }));
    assert.ok(state.moves > 0, 'the beforeinput handler must move the selection');
    assert.equal(state.values[0], configured, JSON.stringify({ outcome, state }));
    assert.deepEqual(state.texts, [configured]);
  });
  await scenario('A framework-handled beforeinput replacement is submitted once without a second insertion', async ({ page, args }) => {
    await page.evaluate(() => {
      fixture.requiresBeforeInput = true;
      const input = document.querySelector('[data-composer-markdown]');
      input.addEventListener('beforeinput', event => {
        if (event.inputType !== 'insertText') return;
        fixture.beforeInputs++; event.preventDefault();
        fixture.beforeInputAccepted = event.cancelable;
        fixture.frameworkReplacements++;
        input.textContent = event.data;
        input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: event.data }));
      });
    });
    const outcome = await page.evaluate(pageAction, args);
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
    assert.deepEqual(await page.evaluate(() => [fixture.beforeInputs, fixture.frameworkReplacements, fixture.inputs, fixture.sends]), [1, 1, 1, 1]);
    assert.equal(await page.evaluate(() => fixture.sentTexts[0]), prompt);
  });
  await scenario('Final replacement respects a handled beforeinput without inserting twice', async ({ page, args }) => {
    const configured = 'Exactly one configured continuation';
    await page.evaluate(() => {
      const input = document.querySelector('[data-composer-markdown]');
      input.addEventListener('beforeinput', event => {
        if (event.inputType !== 'insertText') return;
        event.preventDefault();
        input.textContent = event.data;
        const range = document.createRange();
        range.selectNodeContents(input); range.collapse(false);
        const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
        input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: event.data }));
      });
      const authorize = chrome.runtime.sendMessage;
      chrome.runtime.sendMessage = async message => {
        const reply = await authorize(message);
        if (fixture.checks === 3) input.textContent = 'Intervening unsent text';
        return reply;
      };
    });
    const outcome = await page.evaluate(pageAction, { ...args, prompt: configured, extensionPriority: false });
    assert.deepEqual(await page.evaluate(() => fixture.sentTexts), [configured]);
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
  });

  await scenario('A trusted manual send of opaque editor content prevents further injection', async ({ page, args }) => {
    const configured = 'Synthetic opaque manual submission';
    await page.evaluate(() => {
      const input = document.querySelector('[data-composer-markdown]');
      fixture.opaqueWrites = 0;
      fixture.manualSent = false;
      fixture.trustedManualClick = false;
      fixture.writesAfterManualSend = 0;
      fixture.manualGateWaiting = false;
      let releaseManualGate;
      const authorize = chrome.runtime.sendMessage;
      chrome.runtime.sendMessage = async message => {
        const reply = await authorize(message);
        if (fixture.opaqueWrites > 0 && !fixture.manualSent && !fixture.manualGateWaiting) {
          fixture.manualGateWaiting = true;
          await new Promise(resolve => { releaseManualGate = resolve; });
        }
        return reply;
      };
      input.addEventListener('beforeinput', () => {
        if (fixture.manualSent) fixture.writesAfterManualSend++;
      });
      input.addEventListener('input', () => {
        const opaque = document.createElement('section');
        opaque.textContent = input.innerText;
        input.replaceChildren(opaque);
        fixture.opaqueWrites++;
      });
      document.querySelector('button[aria-label="Send"]').addEventListener('click', event => {
        fixture.trustedManualClick = event.isTrusted;
        fixture.manualSent = true;
        releaseManualGate();
      }, { capture: true, once: true });
    });
    const pending = page.evaluate(pageAction, { ...args, prompt: configured, runDeadline: Date.now() + 5000 });
    await page.waitForFunction(() => fixture.manualGateWaiting && !document.querySelector('button[aria-label="Send"]').disabled, null, { polling: 10 });
    await page.getByRole('button', { name: 'Send' }).click();
    const outcome = await pending;
    const state = await page.evaluate(() => ({ trusted: fixture.trustedManualClick, sends: fixture.sends, texts: fixture.sentTexts, writesAfterManualSend: fixture.writesAfterManualSend, draft: document.querySelector('[data-composer-markdown]').innerText }));
    assert.equal(state.trusted, true, 'the send must be a trusted user click');
    assert.deepEqual(state.texts, [configured]);
    assert.equal(state.writesAfterManualSend, 0, JSON.stringify({ outcome, state }));
    assert.equal(state.sends, 1);
    assert.equal(state.draft, '');
    assert.equal(outcome.diagnosticProgress.counters.dispatchAttempts, 0, 'a trusted manual send owns the attempt');
    assert.equal(outcome.diagnosticProgress.counters.manualIntents, 1);
    assert.equal(outcome.diagnosticProgress.counters.fillCalls, 1, 'manual takeover must not reinject the prompt');
  });

  await scenario('A trusted manual submission of different text returns unknown without reinjection or false confirmation', async ({ page, args }) => {
    const configured = 'Synthetic configured continuation';
    const humanText = 'A different message submitted by the human';
    await page.evaluate(() => {
      const input = document.querySelector('[data-composer-markdown]');
      fixture.manualSent = false;
      fixture.manualTrusted = false;
      fixture.manualGateWaiting = false;
      fixture.writesAfterManualSend = 0;
      fixture.extensionClicks = 0;
      fixture.extensionKeys = 0;
      let releaseManualGate;
      const authorize = chrome.runtime.sendMessage;
      chrome.runtime.sendMessage = async message => {
        if (message.type === 'MANUAL_SUBMISSION') return { ok: true };
        const reply = await authorize(message);
        if (fixture.inputs > 0 && !fixture.manualGateWaiting) {
          fixture.manualGateWaiting = true;
          await new Promise(resolve => { releaseManualGate = resolve; });
        }
        return reply;
      };
      for (const type of ['beforeinput', 'input']) {
        input.addEventListener(type, () => { if (fixture.manualSent) fixture.writesAfterManualSend++; });
      }
      input.addEventListener('keydown', event => {
        if (fixture.manualSent && event.key === 'Enter' && !event.isTrusted) fixture.extensionKeys++;
      });
      document.querySelector('button[aria-label="Send"]').addEventListener('click', event => {
        if (!event.isTrusted) fixture.extensionClicks++;
        else {
          fixture.manualTrusted = true;
          fixture.manualSent = true;
          releaseManualGate();
        }
      }, { capture: true });
    });
    const pending = page.evaluate(pageAction, {
      ...args, prompt: configured, persistentDelivery: true, unlimitedReadiness: true, runDeadline: Date.now() + 30_000,
    });
    await page.waitForFunction(() => fixture.manualGateWaiting && !document.querySelector('button[aria-label="Send"]').disabled, null, { polling: 10, timeout: 5000 });
    const editor = page.getByRole('textbox', { name: 'Message' });
    assert.equal(await editor.innerText(), configured);
    await editor.fill(humanText);
    await page.getByRole('button', { name: 'Send' }).click();
    let watchdog;
    const outcome = await Promise.race([
      pending,
      new Promise(resolve => { watchdog = setTimeout(() => resolve({ status: 'test-timeout' }), 8000); }),
    ]);
    clearTimeout(watchdog);
    await page.waitForTimeout(250);
    const state = await page.evaluate(() => ({
      trusted: fixture.manualTrusted, sends: fixture.sends, texts: fixture.sentTexts,
      writes: fixture.writesAfterManualSend, clicks: fixture.extensionClicks, keys: fixture.extensionKeys,
      draft: document.querySelector('[data-composer-markdown]').innerText,
      receipt: document.querySelector('article.message-row.self:last-child .message-body')?.innerText,
    }));
    assert.equal(state.trusted, true, 'the manual send must be a trusted user click');
    assert.deepEqual(state.texts, [humanText]);
    assert.equal(state.receipt, humanText);
    assert.deepEqual([state.sends, state.writes, state.clicks, state.keys, state.draft], [1, 0, 0, 0, ''], JSON.stringify({ outcome, state }));
    assert.equal(outcome.status, 'unknown', JSON.stringify({ outcome, state }));
    assert.equal(outcome.diagnosticProgress.counters.dispatchAttempts, 0, JSON.stringify(outcome));
  });

  await scenario('A trusted Send feedback click is not a manual submission', async ({ page, args }) => {
    const configured = 'Synthetic feedback click regression';
    await page.evaluate(() => {
      fixture.feedbackTrusted = false;
      fixture.feedbackClicks = 0;
      fixture.manualNotifications = 0;
      fixture.feedbackGateWaiting = false;
      let releaseFeedbackGate;
      const authorize = chrome.runtime.sendMessage;
      chrome.runtime.sendMessage = async message => {
        if (message.type === 'MANUAL_SUBMISSION') {
          fixture.manualNotifications++;
          return { ok: true };
        }
        const reply = await authorize(message);
        if (fixture.inputs > 0 && !fixture.feedbackGateWaiting) {
          fixture.feedbackGateWaiting = true;
          await new Promise(resolve => { releaseFeedbackGate = resolve; });
        }
        return reply;
      };
      const feedback = document.createElement('button');
      feedback.type = 'button';
      feedback.setAttribute('aria-label', 'Send feedback');
      feedback.innerHTML = '<span>Feedback</span>';
      feedback.addEventListener('click', event => {
        fixture.feedbackTrusted = event.isTrusted;
        fixture.feedbackClicks++;
      });
      document.querySelector('[data-composer-body]').append(feedback);
      window.releaseFeedbackGate = () => releaseFeedbackGate();
    });
    const pending = page.evaluate(pageAction, { ...args, prompt: configured, runDeadline: Date.now() + 5000 });
    await page.waitForFunction(() => fixture.feedbackGateWaiting, null, { polling: 10 });
    await page.getByRole('button', { name: 'Send feedback' }).click();
    await page.evaluate(() => window.releaseFeedbackGate());
    const outcome = await pending;
    const state = await page.evaluate(() => ({ trusted: fixture.feedbackTrusted, clicks: fixture.feedbackClicks, notifications: fixture.manualNotifications, sends: fixture.sends, texts: fixture.sentTexts }));
    assert.equal(state.trusted, true, 'the feedback click must be trusted');
    assert.equal(state.clicks, 1);
    assert.equal(state.notifications, 0, JSON.stringify({ outcome, state }));
    assert.equal(outcome.status, 'sent', JSON.stringify({ outcome, state }));
    assert.equal(state.sends, 1);
    assert.deepEqual(state.texts, [configured]);
  });

  for (const sendMethod of ['button', 'ctrl-enter']) {
    await scenario('Opaque markup with readable text permits one fallback attempt via ' + sendMethod, async ({ page, args }) => {
      const configured = 'Synthetic opaque editor content';
      await page.evaluate(() => {
        const input = document.querySelector('[data-composer-markdown]');
        fixture.opaqueWrites = 0;
        fixture.keyDispatches = 0;
        input.addEventListener('input', () => {
          const opaque = document.createElement('section');
          opaque.textContent = input.innerText;
          input.replaceChildren(opaque);
          fixture.opaqueWrites++;
        });
        input.addEventListener('keydown', event => {
          if (event.key === 'Enter' && event.ctrlKey) fixture.keyDispatches++;
        });
      });
      const outcome = await page.evaluate(pageAction, { ...args, prompt: configured, sendMethod, runDeadline: Date.now() + 1800 });
      const state = await page.evaluate(() => ({ opaqueWrites: fixture.opaqueWrites, sends: fixture.sends,
        keyDispatches: fixture.keyDispatches, texts: fixture.sentTexts, draft: document.querySelector('[data-composer-markdown]').innerText }));
      const counters = outcome.diagnosticProgress.counters;
      assert.equal(state.opaqueWrites, 1, 'readable unsupported markup must not cause repeated insertion');
      assert.deepEqual([counters.domWrites, counters.fillCalls, counters.dispatchAttempts], [1, 1, 1], JSON.stringify({ outcome, state }));
      assert.notEqual(outcome.retryable, true);
      if (sendMethod === 'button') {
        assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
        assert.deepEqual([state.sends, state.keyDispatches, state.texts, state.draft], [1, 0, [configured], '']);
      } else {
        // This fixture observes Ctrl+Enter but has no handler that submits it.
        assert.equal(outcome.status, 'unknown', JSON.stringify(outcome));
        assert.deepEqual([state.sends, state.keyDispatches, state.texts, state.draft], [0, 1, [], configured]);
      }
    });

    await scenario('Text changed during the final correction must not dispatch via ' + sendMethod, async ({ page, args }) => {
      const configured = 'Synthetic final correction';
      await page.evaluate(() => {
        const input = document.querySelector('[data-composer-markdown]');
        fixture.finalChanges = 0;
        fixture.finalAuthorizationTriggered = false;
        fixture.keyDispatches = 0;
        const authorize = chrome.runtime.sendMessage;
        chrome.runtime.sendMessage = async message => {
          const reply = await authorize(message);
          if (fixture.checks === 4) {
            fixture.finalAuthorizationTriggered = true;
            input.textContent = 'Intervening text before final correction';
          }
          return reply;
        };
        input.addEventListener('input', () => {
          if (fixture.checks !== 4) return;
          input.textContent = 'Changed by the page during final correction';
          fixture.finalChanges++;
        });
        input.addEventListener('keydown', event => {
          if (event.key === 'Enter' && event.ctrlKey) fixture.keyDispatches++;
        });
      });
      const outcome = await page.evaluate(pageAction, { ...args, prompt: configured, sendMethod, runDeadline: Date.now() + 1800 });
      const state = await page.evaluate(() => ({ triggered: fixture.finalAuthorizationTriggered, finalChanges: fixture.finalChanges, sends: fixture.sends, keyDispatches: fixture.keyDispatches }));
      assert.equal(state.triggered, true, 'the fixture must alter text during authorization');
      assert.equal(state.finalChanges, 1, 'the page must alter the final correction');
      assert.equal(outcome.diagnosticProgress.counters.dispatchAttempts, 0, JSON.stringify({ outcome, state }));
      assert.deepEqual([state.sends, state.keyDispatches], [0, 0]);
      assert.notEqual(outcome.status, 'sent');
    });
  }

  await scenario('Final replacement commits deferred controlled-input state before submitting', async ({ page, args }) => {
    const configured = 'Configured controlled-model continuation';
    await page.evaluate(() => {
      const input = document.querySelector('[data-composer-markdown]');
      fixture.controlledText = '';
      input.addEventListener('input', () => {
        const value = input.innerText;
        setTimeout(() => { fixture.controlledText = value; }, 100);
      });
      const authorize = chrome.runtime.sendMessage;
      chrome.runtime.sendMessage = async message => {
        const reply = await authorize(message);
        if (fixture.checks === 3) {
          input.textContent = 'Intervening unsent controlled text';
          fixture.controlledText = input.innerText;
        }
        return reply;
      };
      document.querySelector('button[aria-label="Send"]').addEventListener('click', event => {
        event.stopImmediatePropagation();
        fixture.sends++; fixture.sentTexts.push(fixture.controlledText);
        appendMessage(fixture.controlledText, 'acct~dot~Msg~controlled-new');
        input.textContent = '';
      }, { capture: true });
    });
    const outcome = await page.evaluate(pageAction, { ...args, prompt: configured, extensionPriority: false });
    assert.deepEqual(await page.evaluate(() => fixture.sentTexts), [configured]);
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
  });

  await scenario('Matching DOM still allows a deferred input model to commit before submitting', async ({ page, args }) => {
    const configured = 'Configured asynchronous model without any restoration';
    await page.evaluate(() => {
      const input = document.querySelector('[data-composer-markdown]');
      fixture.controlledText = 'Old controlled-model value';
      input.addEventListener('input', () => {
        const value = input.innerText;
        setTimeout(() => { fixture.controlledText = value; }, 100);
      });
      document.querySelector('button[aria-label="Send"]').addEventListener('click', event => {
        event.stopImmediatePropagation();
        fixture.sends++; fixture.sentTexts.push(fixture.controlledText);
        appendMessage(fixture.controlledText, 'acct~dot~Msg~no-restore-' + fixture.sends);
        input.textContent = '';
      }, { capture: true });
    });
    const outcome = await page.evaluate(pageAction, { ...args, prompt: configured });
    assert.deepEqual(await page.evaluate(() => fixture.sentTexts), [configured]);
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
  });

  await scenario('A 500ms private model dispatches stale text once and remains receipt-mismatch, not successful delivery', async ({ page, args }) => {
    const configured = 'SYNTHETIC_CONFIGURED_MODEL';
    await page.evaluate(() => {
      const input = document.querySelector('[data-composer-markdown]');
      fixture.controlledText = 'SYNTHETIC_STALE_MODEL';
      input.addEventListener('input', () => {
        const value = input.innerText;
        fixture.modelCommit = new Promise(resolve => setTimeout(() => {
          fixture.controlledText = value;
          resolve();
        }, 500));
      });
      document.querySelector('button[aria-label="Send"]').addEventListener('click', event => {
        event.stopImmediatePropagation();
        fixture.publicTextAtSubmit = input.innerText;
        fixture.sends++; fixture.sentTexts.push(fixture.controlledText);
        appendMessage(fixture.controlledText, 'acct~dot~Msg~stale-model');
        input.textContent = '';
      }, { capture: true });
    });
    const outcome = await page.evaluate(pageAction, { ...args, prompt: configured });
    await page.evaluate(() => fixture.modelCommit);
    const observed = await page.evaluate(() => ({ inputs: fixture.inputs, sends: fixture.sends,
      texts: fixture.sentTexts, publicText: fixture.publicTextAtSubmit, eventualModel: fixture.controlledText }));
    assert.deepEqual(observed, { inputs: 1, sends: 1, texts: ['SYNTHETIC_STALE_MODEL'], publicText: configured, eventualModel: configured });
    assert.equal(outcome.status, 'unknown', JSON.stringify(outcome));
    assert.equal(outcome.diagnosticCode, 'receipt-mismatch');
    assert.notEqual(outcome.retryable, true);
    assert.deepEqual([outcome.diagnosticProgress.counters.domWrites, outcome.diagnosticProgress.counters.fillCalls,
      outcome.diagnosticProgress.counters.dispatchAttempts], [1, 1, 1]);
  });

  await scenario('A new unrelated receipt after dispatch pauses without replaying an unknown model', async ({ page, args }) => {
    const configured = 'SYNTHETIC_EXPECTED_MESSAGE';
    await page.evaluate(() => {
      document.querySelector('button[aria-label="Send"]').addEventListener('click', event => {
        event.stopImmediatePropagation();
        fixture.sends++;
        fixture.sentTexts.push('SYNTHETIC_STALE_MODEL');
        appendMessage('SYNTHETIC_STALE_MODEL', 'acct~dot~Msg~mismatch');
      }, { capture: true });
    });
    const outcome = await Promise.race([
      page.evaluate(pageAction, { ...args, prompt: configured, unlimitedReadiness: true }),
      new Promise(resolve => setTimeout(() => resolve({ status: 'still-waiting' }), 1500)),
    ]);
    assert.equal(outcome.status, 'unknown', JSON.stringify(outcome));
    assert.equal(outcome.diagnosticCode, 'receipt-mismatch');
    assert.notEqual(outcome.retryable, true);
    assert.equal(outcome.diagnosticProgress.counters.dispatchAttempts, 1);
    assert.deepEqual(await page.evaluate(() => fixture.sentTexts), ['SYNTHETIC_STALE_MODEL']);
  });

  for (const sendMethod of ['button', 'ctrl-enter']) {
    await scenario('Final correction must not submit a stale asynchronous model via ' + sendMethod, async ({ page, args }) => {
      const configured = 'Configured final asynchronous correction';
      const stale = 'Old controlled-model text';
      await page.evaluate(stale => {
        const input = document.querySelector('[data-composer-markdown]');
        fixture.controlledText = '';
        fixture.finalCorrections = 0;
        fixture.finalAuthorizationTriggered = false;
        input.addEventListener('input', () => {
          const value = input.innerText;
          if (fixture.checks === 4) fixture.finalCorrections++;
          setTimeout(() => { fixture.controlledText = value; }, 100);
        });
        const authorize = chrome.runtime.sendMessage;
        chrome.runtime.sendMessage = async message => {
          const reply = await authorize(message);
          if (fixture.checks === 4) {
            fixture.finalAuthorizationTriggered = true;
            input.textContent = stale;
            fixture.controlledText = stale;
          }
          return reply;
        };
        const submitModel = event => {
          if (event.type === 'keydown' && (event.key !== 'Enter' || !event.ctrlKey)) return;
          event.stopImmediatePropagation();
          event.preventDefault();
          fixture.sends++;
          fixture.sentTexts.push(fixture.controlledText);
          appendMessage(fixture.controlledText, 'acct~dot~Msg~final-model-' + fixture.sends);
          input.textContent = '';
        };
        document.querySelector('button[aria-label="Send"]').addEventListener('click', submitModel, { capture: true });
        input.addEventListener('keydown', submitModel, { capture: true });
      }, stale);
      const outcome = await page.evaluate(pageAction, { ...args, prompt: configured, sendMethod, runDeadline: Date.now() + 1800 });
      const state = await page.evaluate(() => ({ triggered: fixture.finalAuthorizationTriggered, corrections: fixture.finalCorrections, texts: fixture.sentTexts }));
      assert.equal(state.triggered, true, 'the fixture must alter the model during authorization');
      assert.equal(state.corrections, 1, 'the final correction must emit an input event');
      assert.ok(state.texts.length === 0 || (state.texts.length === 1 && state.texts[0] === configured), JSON.stringify({ outcome, state }));
      if (state.texts.length === 0) assert.notEqual(outcome.status, 'sent', JSON.stringify(outcome));
    });
  }

  await scenario('Delayed-input restorations after model settlement and at authorization are adopted once without reinjection', async ({ page, args }) => {
    const configured = 'Configured delayed-input model continuation';
    await page.evaluate(() => {
      const input = document.querySelector('[data-composer-markdown]');
      fixture.controlledText = '';
      fixture.restorationPhase = 'waiting-input';
      fixture.restorationPhases = [];
      input.addEventListener('input', () => {
        const value = input.innerText;
        setTimeout(() => {
          fixture.controlledText = value;
          fixture.restorationPhase = 'model-committed';
          fixture.restorationPhases.push('model-committed');
        }, 100);
      });
      const authorize = chrome.runtime.sendMessage;
      chrome.runtime.sendMessage = async message => {
        if (message.type === 'WAIT_RUN') {
          await new Promise(resolve => setTimeout(resolve, message.delayMs));
          return { ok: true, allowed: fixture.allowed };
        }
        const reply = await authorize(message);
        if (fixture.restorationPhase === 'model-committed') {
          input.textContent = 'Settling-restored delayed-input controlled text';
          fixture.controlledText = input.innerText;
          fixture.restorationPhase = 'settling-restored';
          fixture.restorationPhases.push('settling-restored');
        } else if (fixture.restorationPhase === 'settling-restored') {
          input.textContent = 'Authorization-restored delayed-input controlled text';
          fixture.controlledText = input.innerText;
          fixture.restorationPhase = 'authorization-restored';
          fixture.restorationPhases.push('authorization-restored');
        }
        return reply;
      };
      document.querySelector('button[aria-label="Send"]').addEventListener('click', event => {
        event.stopImmediatePropagation();
        fixture.publicTextAtSubmit = input.innerText;
        fixture.restorationPhases.push('submit');
        fixture.sends++; fixture.sentTexts.push(fixture.controlledText);
        appendMessage(fixture.controlledText, 'acct~dot~Msg~delayed-input-' + fixture.sends);
        input.textContent = '';
      }, { capture: true });
    });
    const outcome = await page.evaluate(pageAction, { ...args, prompt: configured, extensionClock: true, persistentDelivery: true, unlimitedReadiness: true, extensionPriority: false, runDeadline: Date.now() + 45_000 });
    const state = await page.evaluate(() => ({ phases: fixture.restorationPhases, inputs: fixture.inputs,
      publicText: fixture.publicTextAtSubmit, sends: fixture.sends, texts: fixture.sentTexts,
      draft: document.querySelector('[data-composer-markdown]').innerText }));
    assert.deepEqual(state.phases, ['model-committed', 'settling-restored', 'authorization-restored', 'submit']);
    assert.deepEqual(state.texts, ['Authorization-restored delayed-input controlled text']);
    assert.equal(state.publicText, state.texts[0], 'the adopted DOM and submission model must agree');
    assert.notEqual(state.texts[0], configured, 'confirmation is for adopted prepared text, not exact configured delivery');
    assert.equal(state.inputs, 1);
    assert.equal(state.draft, '');
    assert.equal(state.sends, 1);
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
    assert.deepEqual([outcome.diagnosticProgress.counters.domWrites, outcome.diagnosticProgress.counters.fillCalls,
      outcome.diagnosticProgress.counters.dispatchAttempts], [1, 1, 1]);
  });

  await scenario('Priority overwrites a framework-restored different draft before the one send', async ({ page, args }) => {
    const restoredDraft = 'Restored synthetic human draft';
    await page.evaluate(restoredDraft => {
      const input = document.querySelector('[data-composer-markdown]');
      input.addEventListener('beforeinput', event => {
        if (event.inputType !== 'insertText') return;
        event.preventDefault(); fixture.beforeInputs++;
        input.textContent = restoredDraft;
        input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: restoredDraft }));
      });
    }, restoredDraft);
    const outcome = await page.evaluate(pageAction, args);
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
    assert.equal(await page.evaluate(() => fixture.sentTexts[0].replace(/\n+/g, '\n').trim()), prompt.trim());
    assert.equal(await page.evaluate(() => fixture.sends), 1);
  });

  await scenario('Native NBSP and inline formatting do not cause a replacement loop', async ({ page, args }) => {
    await page.evaluate(() => {
      const input = document.querySelector('[data-composer-markdown]');
      input.style.whiteSpace = 'normal';
      input.addEventListener('input', () => {
        const mark = document.createElement('strong');
        mark.textContent = input.textContent;
        input.replaceChildren(mark);
      });
    });
    const configured = 'Keep the trailing space ';
    const outcome = await page.evaluate(pageAction, { ...args, prompt: configured, extensionPriority: false });
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
    const state = await page.evaluate(() => ({ inputs: fixture.inputs, texts: fixture.sentTexts }));
    assert.equal(state.inputs, 1);
    assert.deepEqual(state.texts.map(value => value.replace(/\u00a0/g, ' ')), [configured]);
  });
  await scenario('FONT wrapping of unchanged text does not trigger repeated DOM writes', async ({ page, args }) => {
    await page.evaluate(() => {
      const input = document.querySelector('[data-composer-markdown]');
      fixture.fontWraps = 0;
      input.addEventListener('input', () => {
        const font = document.createElement('font');
        font.textContent = input.textContent;
        input.replaceChildren(font);
        fixture.fontWraps++;
      });
    });
    const configured = 'Same synthetic FONT text';
    const outcome = await page.evaluate(pageAction, { ...args, prompt: configured });
    const state = await page.evaluate(() => ({ inputs: fixture.inputs, fontWraps: fixture.fontWraps, sends: fixture.sends, texts: fixture.sentTexts }));
    const { domWrites, fillCalls, dispatchAttempts } = outcome.diagnosticProgress.counters;
    console.log('FONT counts ' + JSON.stringify({ domWrites, fillCalls, dispatchAttempts, ...state }));
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
    assert.equal(state.sends, 1);
    assert.deepEqual(state.texts, [configured]);
    assert.equal(domWrites, 1, 'unchanged FONT-wrapped text must not be rewritten');
    assert.equal(fillCalls, 1);
    assert.equal(state.inputs, 1);
    assert.equal(state.fontWraps, 1);
    assert.equal(dispatchAttempts, 1);
  });
  await scenario('A cancelled beforeinput may commit asynchronously before the one allowed send', async ({ page, args }) => {
    await page.evaluate(() => {
      fixture.requiresBeforeInput = true;
      const input = document.querySelector('[data-composer-markdown]');
      input.addEventListener('beforeinput', event => {
        if (event.inputType !== 'insertText') return;
        fixture.beforeInputs++; event.preventDefault();
        const value = event.data;
        setTimeout(() => {
          fixture.beforeInputAccepted = true; fixture.frameworkReplacements++;
          input.textContent = value;
          input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
        }, 25);
      });
    });
    const outcome = await page.evaluate(pageAction, args);
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
    assert.deepEqual(await page.evaluate(() => [fixture.beforeInputs, fixture.frameworkReplacements, fixture.inputs, fixture.sends]), [1, 1, 1, 1]);
    assert.equal(await page.evaluate(() => fixture.sentTexts[0]), prompt);
  });
  await scenario('Cancelled-beforeinput restorations after model settlement and at authorization are adopted once without reinjection', async ({ page, args }) => {
    const configured = 'Configured delayed-beforeinput model continuation';
    await page.evaluate(() => {
      const input = document.querySelector('[data-composer-markdown]');
      fixture.controlledText = '';
      fixture.restorationPhase = 'waiting-input';
      fixture.restorationPhases = [];
      input.addEventListener('beforeinput', event => {
        if (event.inputType !== 'insertText') return;
        event.preventDefault(); fixture.beforeInputs++;
        const value = event.data;
        setTimeout(() => {
          fixture.frameworkReplacements++;
          fixture.controlledText = value;
          input.textContent = value;
          input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
          fixture.restorationPhase = 'model-committed';
          fixture.restorationPhases.push('model-committed');
        }, 25);
      });
      const authorize = chrome.runtime.sendMessage;
      chrome.runtime.sendMessage = async message => {
        if (message.type === 'WAIT_RUN') {
          await new Promise(resolve => setTimeout(resolve, message.delayMs));
          return { ok: true, allowed: fixture.allowed };
        }
        const reply = await authorize(message);
        if (fixture.restorationPhase === 'model-committed') {
          input.textContent = 'Settling-restored delayed-beforeinput controlled text';
          fixture.controlledText = input.innerText;
          fixture.restorationPhase = 'settling-restored';
          fixture.restorationPhases.push('settling-restored');
        } else if (fixture.restorationPhase === 'settling-restored') {
          input.textContent = 'Authorization-restored delayed-beforeinput controlled text';
          fixture.controlledText = input.innerText;
          fixture.restorationPhase = 'authorization-restored';
          fixture.restorationPhases.push('authorization-restored');
        }
        return reply;
      };
      document.querySelector('button[aria-label="Send"]').addEventListener('click', event => {
        event.stopImmediatePropagation();
        fixture.publicTextAtSubmit = input.innerText;
        fixture.restorationPhases.push('submit');
        fixture.sends++; fixture.sentTexts.push(fixture.controlledText);
        appendMessage(fixture.controlledText, 'acct~dot~Msg~delayed-beforeinput-' + fixture.sends);
        input.textContent = '';
      }, { capture: true });
    });
    const outcome = await page.evaluate(pageAction, { ...args, prompt: configured, extensionClock: true, persistentDelivery: true, unlimitedReadiness: true, extensionPriority: false, runDeadline: Date.now() + 45_000 });
    const state = await page.evaluate(() => ({ phases: fixture.restorationPhases, inputs: fixture.inputs,
      beforeInputs: fixture.beforeInputs, replacements: fixture.frameworkReplacements, publicText: fixture.publicTextAtSubmit,
      sends: fixture.sends, texts: fixture.sentTexts, draft: document.querySelector('[data-composer-markdown]').innerText }));
    assert.deepEqual(state.phases, ['model-committed', 'settling-restored', 'authorization-restored', 'submit']);
    assert.deepEqual(state.texts, ['Authorization-restored delayed-beforeinput controlled text']);
    assert.equal(state.publicText, state.texts[0], 'the adopted DOM and submission model must agree');
    assert.notEqual(state.texts[0], configured, 'confirmation is for adopted prepared text, not exact configured delivery');
    assert.deepEqual([state.inputs, state.beforeInputs, state.replacements], [1, 1, 1]);
    assert.equal(state.draft, '');
    assert.equal(state.sends, 1);
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
    assert.deepEqual([outcome.diagnosticProgress.counters.domWrites, outcome.diagnosticProgress.counters.fillCalls,
      outcome.diagnosticProgress.counters.dispatchAttempts], [0, 1, 1]);
  });
  for (const model of ['input', 'beforeinput']) {
    await scenario('Finite mode must not submit a restored delayed-' + model + ' model', async ({ page, args }) => {
      const configured = 'Finite delayed-' + model + ' model continuation';
      await page.evaluate(model => {
        const input = document.querySelector('[data-composer-markdown]');
        fixture.controlledText = '';
        fixture.settlingRestores = 0;
        fixture.interveningTriggered = false;
        if (model === 'input') {
          input.addEventListener('input', () => {
            const value = input.innerText;
            setTimeout(() => { fixture.controlledText = value; }, 100);
          });
        } else {
          input.addEventListener('beforeinput', event => {
            if (event.inputType !== 'insertText') return;
            event.preventDefault();
            const value = event.data;
            setTimeout(() => {
              fixture.controlledText = value;
              input.textContent = value;
              input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
            }, 25);
          });
        }
        const authorize = chrome.runtime.sendMessage;
        chrome.runtime.sendMessage = async message => {
          if (message.type === 'WAIT_RUN') {
            await new Promise(resolve => setTimeout(resolve, message.delayMs));
            if (message.delayMs === 180 && fixture.interveningTriggered && !fixture.sends && fixture.settlingRestores < 2) {
              input.textContent = 'Restored finite controlled model';
              fixture.controlledText = input.innerText;
              fixture.settlingRestores++;
            }
            return { ok: true, allowed: fixture.allowed };
          }
          const reply = await authorize(message);
          if (fixture.checks === 3 && !fixture.interveningTriggered) {
            fixture.interveningTriggered = true;
            input.textContent = 'Intervening finite controlled model';
            fixture.controlledText = input.innerText;
          }
          return reply;
        };
        document.querySelector('button[aria-label="Send"]').addEventListener('click', event => {
          event.stopImmediatePropagation();
          fixture.sends++;
          fixture.sentTexts.push(fixture.controlledText);
          appendMessage(fixture.controlledText, 'acct~dot~Msg~finite-model-' + fixture.sends);
          input.textContent = '';
        }, { capture: true });
      }, model);
      const outcome = await page.evaluate(pageAction, { ...args, prompt: configured, extensionClock: true, persistentDelivery: false, unlimitedReadiness: false, extensionPriority: false });
      const state = await page.evaluate(() => ({ triggered: fixture.interveningTriggered, restores: fixture.settlingRestores, sends: fixture.sends, texts: fixture.sentTexts }));
      assert.equal(state.triggered, true, 'the fixture must alter the model during authorization');
      assert.ok(state.restores > 0, 'the fixture must restore the controlled model during settling');
      assert.ok(state.sends <= 1, JSON.stringify({ outcome, state }));
      assert.ok(state.texts.length === 0 || (state.texts.length === 1 && state.texts[0] === configured), JSON.stringify({ outcome, state }));
      if (state.sends === 0) assert.notEqual(outcome.status, 'sent', JSON.stringify({ outcome, state }));
    });
  }
  await scenario('Force mode clicks an explicit Stop once before submitting when Stop replaces Send', async ({ page, args }) => {
    await page.evaluate(() => startWork());
    const outcome = await page.evaluate(pageAction, { ...args, waitForIdle: false });
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
    assert.deepEqual(await page.evaluate(() => fixture.actions), ['stop', 'send']);
    assert.equal(await page.evaluate(() => fixture.stops), 1);
    assert.equal(await page.evaluate(() => fixture.sends), 1);
  });
  await scenario('Force mode prioritizes a scoped explicit Stop even when Send is also available', async ({ page, args }) => {
    await page.evaluate(() => {
      startWork({ replaceSend: false });
      document.querySelector('button[aria-label="Send"]').disabled = false;
      fixture.unrelatedStops = 0;
      const other = document.createElement('button'); other.setAttribute('aria-label', 'Stop generating'); other.textContent = 'Stop unrelated work';
      other.addEventListener('click', () => { fixture.unrelatedStops++; }); document.body.append(other);
    });
    const outcome = await page.evaluate(pageAction, { ...args, waitForIdle: false });
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
    assert.deepEqual(await page.evaluate(() => fixture.actions), ['stop', 'send']);
    assert.equal(await page.evaluate(() => fixture.unrelatedStops), 0);
  });
  await scenario('Force mode finds the replacement composer after interrupting', async ({ page, args }) => {
    await page.evaluate(() => startWork({ remount: true }));
    const outcome = await page.evaluate(pageAction, { ...args, waitForIdle: false });
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
    assert.equal(await page.evaluate(() => fixture.remounts), 1);
    assert.deepEqual(await page.evaluate(() => fixture.actions), ['stop', 'send']);
    assert.equal(await page.evaluate(() => fixture.sentTexts[0].replace(/\n{2,}/g, '\n').trim()), prompt.trim());
  });
  await scenario('A read-only check, explicit wait mode, and a paused run never interrupt', async ({ page, args }) => {
    await page.evaluate(() => startWork());
    const check = await page.evaluate(pageAction, { ...args, mode: 'check', runId: null, waitForIdle: false });
    assert.ok(['ready', 'busy'].includes(check.status), JSON.stringify(check));
    assert.equal((await page.evaluate(pageAction, { ...args, waitForIdle: true })).status, 'busy');
    await page.evaluate(() => { fixture.allowed = false; });
    assert.equal((await page.evaluate(pageAction, { ...args, waitForIdle: false })).status, 'cancelled');
    assert.deepEqual(await page.evaluate(() => [fixture.stops, fixture.sends, fixture.inputs]), [0, 0, 0]);
  });
  await scenario('Pause during interruption prevents the subsequent fill and send', async ({ page, args }) => {
    await page.evaluate(() => { fixture.cancelOnStop = true; startWork(); });
    const outcome = await page.evaluate(pageAction, { ...args, waitForIdle: false });
    assert.equal(outcome.status, 'cancelled', JSON.stringify(outcome));
    assert.deepEqual(await page.evaluate(() => fixture.actions), ['stop']);
    assert.equal(await page.evaluate(() => fixture.sends), 0);
    assert.equal((await page.getByRole('textbox', { name: 'Message' }).innerText()).trim(), '');
  });
  await scenario('Missing Send cleans the unchanged inserted draft so a later round can succeed', async ({ page, args }) => {
    await page.evaluate(() => {
      window.savedSend = document.querySelector('button[aria-label="Send"]');
      savedSend.remove();
    });
    const first = await page.evaluate(pageAction, args);
    assert.equal(first.status, 'blocked', JSON.stringify(first));
    assert.equal((await page.getByRole('textbox', { name: 'Message' }).innerText()).trim(), '', 'An unsubmitted own draft must not lock later rounds');
    assert.equal(await page.evaluate(() => fixture.sends), 0);
    await page.evaluate(() => { document.querySelector('[data-composer-body]').append(savedSend); bindComposer(); });
    const next = await page.evaluate(pageAction, { ...args, runId: 'synthetic-next-round', runDeadline: Date.now() + 12_000 });
    assert.equal(next.status, 'sent', JSON.stringify(next));
    assert.equal(await page.evaluate(() => fixture.sends), 1);
  });
  await scenario('Force mode submits an exact configured prompt already stuck in the editor', async ({ page, args }) => {
    const stuckPrompt = 'Recover this exact synthetic continuation';
    await page.getByRole('textbox', { name: 'Message' }).fill(stuckPrompt);
    const outcome = await page.evaluate(pageAction, { ...args, prompt: stuckPrompt });
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
    assert.equal(await page.evaluate(() => fixture.sends), 1);
    assert.deepEqual(await page.evaluate(() => fixture.sentTexts), [stuckPrompt]);
  });
  for (const [name, legacyPrompt] of [
    ['CRLF', '  First synthetic line\r\nSecond synthetic line\r\n  '],
    ['blank line', 'First synthetic line\n\nSecond synthetic line'],
    ['trailing newline', 'First synthetic line\n'],
  ]) {
    await scenario('Force recovers a legacy native insertion containing ' + name, async ({ page, args }) => {
      // This is the old adapter's native insertion path, not a serializer-shaped
      // fixture. Chromium creates DIV/BR nodes and innerText newline artifacts.
      const before = await page.evaluate(value => {
        const input = document.querySelector('[data-composer-markdown]'); input.focus();
        document.execCommand('insertText', false, value);
        return input.innerText;
      }, legacyPrompt);
      assert.notEqual(before, legacyPrompt, 'The fixture must reproduce the legacy innerText mismatch');
      const outcome = await page.evaluate(pageAction, { ...args, prompt: legacyPrompt });
      assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
      assert.equal(await page.evaluate(() => fixture.sends), 1);
      assert.equal(await page.getByRole('textbox', { name: 'Message' }).innerText(), '');
    });
  }
  await scenario('Legacy extra blank lines are replaced with the configured prompt', async ({ page, args }) => {
    const configured = 'First synthetic line\n\nSecond synthetic line';
    const humanDraft = 'First synthetic line\n\n\nSecond synthetic line';
    const before = await page.evaluate(value => {
      const input = document.querySelector('[data-composer-markdown]'); input.focus();
      document.execCommand('insertText', false, value);
      return input.innerText;
    }, humanDraft);
    const outcome = await page.evaluate(pageAction, { ...args, prompt: configured });
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
    assert.equal(await page.evaluate(() => fixture.sentTexts[0]), configured);
    assert.equal(await page.evaluate(() => fixture.sends), 1);
  });
  await scenario('Legacy missing blank lines do not veto configured-prompt submission', async ({ page, args }) => {
    const configured = 'First synthetic line\n\n\nSecond synthetic line';
    const humanDraft = 'First synthetic line\n\nSecond synthetic line';
    const before = await page.evaluate(value => {
      const input = document.querySelector('[data-composer-markdown]'); input.focus();
      document.execCommand('insertText', false, value);
      return input.innerText;
    }, humanDraft);
    assert.equal(before, configured, 'The fixture must reproduce the innerText false positive');
    const outcome = await page.evaluate(pageAction, { ...args, prompt: configured });
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
    assert.equal(await page.evaluate(() => fixture.sentTexts[0]), configured);
    assert.equal(await page.evaluate(() => fixture.sends), 1);
  });
  await scenario('Wait-for-idle controls Agent activity, not ownership of composer text', async ({ page, args }) => {
    const stuckPrompt = 'Synthetic configured prompt';
    await page.getByRole('textbox', { name: 'Message' }).fill(stuckPrompt);
    const outcome = await page.evaluate(pageAction, { ...args, prompt: stuckPrompt, waitForIdle: true });
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
    assert.equal(await page.evaluate(() => fixture.sentTexts[0]), stuckPrompt);
    assert.equal(await page.evaluate(() => fixture.sends), 1);
  });
  await scenario('Priority replaces whitespace-changed text but still refuses attachments', async ({ page, args }) => {
    const stuckPrompt = 'Synthetic configured prompt';
    const input = page.getByRole('textbox', { name: 'Message' });
    for (const changed of [' ' + stuckPrompt, stuckPrompt + ' ', stuckPrompt + '\n']) {
      await input.fill(changed);
      const before = await input.innerText();
      assert.notEqual(before, stuckPrompt, 'The fixture must retain the human whitespace edit');
      const outcome = await page.evaluate(pageAction, { ...args, prompt: stuckPrompt, waitForIdle: false });
      assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
      assert.equal(await page.evaluate(() => fixture.sentTexts.at(-1)), stuckPrompt);
    }
    await input.fill(stuckPrompt);
    await page.evaluate(() => {
      const chip = document.createElement('button'); chip.setAttribute('aria-label', 'Remove file synthetic.txt'); chip.textContent = 'Remove';
      document.querySelector('#attachment-slot').append(chip); startWork();
    });
    const attached = await page.evaluate(pageAction, { ...args, prompt: stuckPrompt, waitForIdle: false });
    assert.equal(attached.status, 'draft', JSON.stringify(attached));
    assert.deepEqual(await page.evaluate(() => [fixture.stops, fixture.sends]), [0, 3]);
    assert.equal(await input.innerText(), stuckPrompt);
  });
  await scenario('An unavailable Send is a control failure, not a text-change veto', async ({ page, args }) => {
    await page.evaluate(() => {
      document.querySelector('button[aria-label="Send"]').remove();
      fixture.whitespaceAtCheck = 2;
    });
    const outcome = await page.evaluate(pageAction, args);
    assert.equal(outcome.status, 'blocked', JSON.stringify(outcome));
    assert.equal((await page.getByRole('textbox', { name: 'Message' }).innerText()).trim(), '');
    assert.equal(await page.evaluate(() => fixture.sends), 0);
  });
  await scenario('Dot replaces text-only drafts and preserves attachment-only drafts', async ({ page, args }) => {
    const editor = page.getByRole('textbox', { name: 'Message' });
    await editor.fill('My unsent synthetic draft');
    assert.equal((await page.evaluate(pageAction, args)).status, 'sent');
    assert.equal(await page.evaluate(() => fixture.sentTexts[0].replace(/\n+/g, '\n').trim()), prompt.trim());
    await editor.fill('');
    await page.evaluate(() => { const chip = document.createElement('button'); chip.setAttribute('aria-label', 'Remove file local-test.txt'); chip.textContent = 'Remove'; document.querySelector('#attachment-slot').append(chip); });
    assert.equal((await page.evaluate(pageAction, args)).status, 'draft');
    assert.equal(await page.evaluate(() => fixture.sends), 1);
  });
  await scenario('Dot requires a unique editor and a loaded target identity', async ({ page, args }) => {
    await page.evaluate(() => { const duplicate = document.querySelector('[data-composer-markdown]').cloneNode(); document.querySelector('[data-composer-input]').append(duplicate); });
    assert.equal((await page.evaluate(pageAction, args)).status, 'blocked');
    await page.evaluate(() => { document.querySelectorAll('[data-composer-markdown]')[1].remove(); document.querySelector('#conversation').replaceChildren(); });
    assert.equal((await page.evaluate(pageAction, { ...args, targetIdentity: null })).status, 'blocked');
    assert.equal(await page.evaluate(() => fixture.inputs), 0);
  });
  await scenario('Dot footer-scoped Send ignores a second unrelated Send elsewhere on the page', async ({ page, args }) => {
    await page.evaluate(() => {
      const root = document.querySelector('[data-composer-root]');
      root.removeAttribute('data-composer-root');
      const footer = document.querySelector('[data-composer-body]');
      footer.removeAttribute('data-composer-body'); footer.setAttribute('data-composer-footer-responsive', '');
      fixture.unrelatedSends = 0;
      const unrelated = document.createElement('button'); unrelated.setAttribute('aria-label', 'Send'); unrelated.textContent = 'Unrelated Send';
      unrelated.addEventListener('click', () => { fixture.unrelatedSends++; }); document.body.append(unrelated);
    });
    assert.equal((await page.evaluate(pageAction, args)).status, 'sent');
    assert.equal(await page.evaluate(() => fixture.unrelatedSends), 0);
    assert.equal(await page.evaluate(() => fixture.sends), 1);
  });
  await scenario('A missing composer Send never falls back to an unrelated page Send', async ({ page, args }) => {
    await page.evaluate(() => {
      document.querySelector('button[aria-label="Send"]').remove();
      fixture.unrelatedSends = 0;
      const unrelated = document.createElement('button'); unrelated.setAttribute('aria-label', 'Send'); unrelated.textContent = 'Unrelated Send';
      unrelated.addEventListener('click', () => { fixture.unrelatedSends++; }); document.body.append(unrelated);
    });
    assert.equal((await page.evaluate(pageAction, args)).status, 'blocked');
    assert.equal(await page.evaluate(() => fixture.unrelatedSends), 0);
    assert.equal(await page.evaluate(() => fixture.sends), 0);
  });
  await scenario('Same Dot URL cannot silently switch to a different account or dot', async ({ page, args }) => {
    await page.evaluate(() => setIdentity('other-account~other-dot'));
    const outcome = await page.evaluate(pageAction, args);
    assert.equal(outcome.status, 'blocked');
    assert.equal(await page.evaluate(() => fixture.inputs), 0);
    assert.equal(await page.evaluate(() => fixture.sends), 0);
  });
  await scenario('Target identity change during final permission check prevents clicking Send', async ({ page, args }) => {
    await page.evaluate(() => { fixture.switchIdentityAtCheck = 3; });
    const outcome = await page.evaluate(pageAction, args);
    assert.equal(outcome.status, 'cancelled', JSON.stringify(outcome));
    assert.equal(await page.evaluate(() => fixture.sends), 0);
    assert.equal((await page.getByRole('textbox', { name: 'Message' }).innerText()).trim(), prompt.trim());
  });
  await scenario('Human pause after insertion cancels the Dot click and removes only its own draft', async ({ page, args }) => {
    await page.evaluate(() => { fixture.cancelOnInput = true; });
    assert.equal((await page.evaluate(pageAction, args)).status, 'cancelled');
    assert.equal(await page.evaluate(() => fixture.sends), 0);
    assert.equal((await page.getByRole('textbox', { name: 'Message' }).innerText()).trim(), '');
  });
  await scenario('A whitespace-only edit before final submission is overwritten and sent once', async ({ page, args }) => {
    await page.evaluate(() => { fixture.whitespaceAtCheck = 3; });
    assert.equal((await page.evaluate(pageAction, args)).status, 'sent');
    assert.equal(await page.evaluate(() => fixture.sends), 1);
    assert.equal(await page.evaluate(() => fixture.sentTexts[0].replace(/\n+/g, '\n').trim()), prompt.trim());
  });
  await scenario('Pause cannot clear a draft that a human changed only by whitespace', async ({ page, args }) => {
    await page.evaluate(() => { fixture.whitespaceAtCheck = 2; fixture.cancelWithWhitespace = true; });
    assert.equal((await page.evaluate(pageAction, args)).status, 'cancelled');
    assert.equal(await page.evaluate(() => fixture.sends), 0);
    const current = await page.getByRole('textbox', { name: 'Message' }).innerText();
    assert.equal(current, await page.evaluate(() => fixture.modifiedDraft));
    assert.ok(current.trim().length > 0);
  });
  await scenario('A cloned old identical user message is not a new delivery receipt', async ({ page, args }) => {
    await page.evaluate(prompt => {
      document.querySelector('article.message-row.self .message-body').innerText = prompt;
      fixture.acknowledgement = 'clone-old';
    }, prompt);
    const outcome = await page.evaluate(pageAction, args);
    assert.equal(outcome.status, 'unknown', JSON.stringify(outcome));
    assert.equal(await page.evaluate(() => fixture.sends), 1);
  });
  for (const [configured, receipt] of [
    ['First line\n\nSecond line', 'First line\nSecond line'],
    ['First line\nSecond line', 'First line\n\nSecond line']
  ]) {
    await scenario('A new user receipt with different blank lines cannot confirm a send', async ({ page, args }) => {
      assert.notEqual(configured, receipt);
      assert.equal(configured.replace(/\n{2,}/g, '\n'), receipt.replace(/\n{2,}/g, '\n'));
      await page.evaluate(receipt => {
        fixture.acknowledgement = 'none';
        document.querySelector('button[aria-label="Send"]').addEventListener('click', () => {
          appendMessage(receipt, 'acct~dot~Msg~different-blank-lines');
        }, { once: true });
      }, receipt);
      const outcome = await page.evaluate(pageAction, { ...args, prompt: configured, runDeadline: Date.now() + 3000 });
      const state = await page.evaluate(() => ({ sends: fixture.sends, receipt: document.querySelector('article.message-row.self:last-child .message-body')?.innerText }));
      assert.equal(state.sends, 1);
      assert.equal(state.receipt, receipt);
      assert.equal(outcome.status, 'unknown', JSON.stringify(outcome));
    });
  }
  for (const initiallyKeyed of [false, true]) {
    await scenario(`An existing matching row cannot confirm after key hydration (keyed=${initiallyKeyed})`, async ({ page, args }) => {
      await page.evaluate(({ prompt, initiallyKeyed }) => {
        const row = document.querySelector('article.message-row.self');
        const body = row.querySelector('.message-body');
        body.innerText = prompt;
        if (!initiallyKeyed) {
          row.removeAttribute('data-message-id');
          body.removeAttribute('data-message-id');
        }
        fixture.acknowledgement = 'none';
        document.querySelector('button[aria-label="Send"]').addEventListener('click', () => {
          row.setAttribute('data-message-id', 'acct~dot~Msg~hydrated-old');
          body.setAttribute('data-message-id', 'acct~dot~Msg~hydrated-old');
        }, { once: true });
      }, { prompt: args.prompt, initiallyKeyed });
      const outcome = await page.evaluate(pageAction, args);
      assert.equal(outcome.status, 'unknown', JSON.stringify(outcome));
      assert.equal(await page.evaluate(() => fixture.sends), 1);
    });
  }
  await scenario('An old matching row restored as the last message cannot confirm a send', async ({ page, args }) => {
    await page.evaluate(prompt => {
      const old = document.querySelector('article.message-row.self');
      old.querySelector('.message-body').innerText = prompt;
      fixture.acknowledgement = 'none';
      const editor = document.querySelector('[contenteditable="true"]');
      editor.addEventListener('input', () => old.remove(), { once:true });
      document.querySelector('button[aria-label="Send"]').addEventListener('click', () => {
        document.querySelector('#conversation').append(old.cloneNode(true));
      }, { once:true });
    }, args.prompt);
    const outcome = await page.evaluate(pageAction, args);
    assert.equal(outcome.status, 'unknown', JSON.stringify(outcome));
    assert.equal(await page.evaluate(() => fixture.sends), 1);
  });
  await scenario('A matching message followed by unrelated activity is ambiguous', async ({ page, args }) => {
    await page.evaluate(() => {
      document.querySelector('button[aria-label="Send"]').addEventListener('click', () => {
        appendMessage('Unrelated later message', 'acct~dot~Msg~other-new');
      }, { once: true });
    });
    const outcome = await page.evaluate(pageAction, args);
    assert.equal(outcome.status, 'unknown', JSON.stringify(outcome));
    assert.equal(await page.evaluate(() => fixture.sends), 1);
  });
  await scenario('An unrelated matching message never confirms a missed dispatch', async ({ page, args }) => {
    await page.evaluate(prompt => {
      fixture.acknowledgement = 'none';
      document.querySelector('button[aria-label="Send"]').addEventListener('click', () => {
        appendMessage(prompt, 'acct~dot~Msg~other-matching');
        appendMessage('Unrelated later message', 'acct~dot~Msg~other-new');
      }, { once: true });
    }, args.prompt);
    const outcome = await page.evaluate(pageAction, args);
    assert.equal(outcome.status, 'unknown', JSON.stringify(outcome));
    assert.equal(await page.evaluate(() => fixture.sends), 1);
  });
  await scenario('Older history inserted above the baseline is not a receipt', async ({ page, args }) => {
    await page.evaluate(prompt => {
      fixture.acknowledgement = 'none';
      document.querySelector('button[aria-label="Send"]').addEventListener('click', () => {
        const older = appendMessage(prompt, 'acct~dot~Msg~older-history').closest('article');
        document.querySelector('#conversation').prepend(older);
        appendMessage('Unrelated later message', 'acct~dot~Msg~other-new');
      }, { once: true });
    }, args.prompt);
    const outcome = await page.evaluate(pageAction, args);
    assert.equal(outcome.status, 'unknown', JSON.stringify(outcome));
    assert.equal(await page.evaluate(() => fixture.sends), 1);
  });
  await scenario('Dot assistant stop markers are optional and compared without returning marker content', async ({ page, args }) => {
    await page.evaluate(() => { document.querySelector('article.message-row:not(.self) .message-body').innerText = 'Synthetic result\n[STOP_PRIVATE_SYNTHETIC]'; });
    const stopped = await page.evaluate(pageAction, { ...args, stopMarkers: ['[STOP_PRIVATE_SYNTHETIC]'] });
    assert.equal(stopped.status, 'done'); assert.equal(stopped.message.includes('[STOP_PRIVATE_SYNTHETIC]'), false);
    assert.equal((await page.evaluate(pageAction, args)).status, 'sent');
  });
  await scenario('Dot background send leaves another tab value, caret and focus untouched', async ({ context, page, args }) => {
    const foreground = await context.newPage();
    await foreground.goto('https://synthetic-foreground.invalid/work');
    await foreground.setContent('<label>Normal work<input id="work" value="Unrelated local work"></label>');
    await foreground.bringToFront();
    await foreground.locator('#work').focus();
    await foreground.locator('#work').evaluate(input => input.setSelectionRange(5, 5));
    const snapshot = () => foreground.evaluate(() => ({ active: document.activeElement.id, value: document.querySelector('#work').value, start: document.querySelector('#work').selectionStart, end: document.querySelector('#work').selectionEnd, focused: document.hasFocus() }));
    const before = await snapshot();
    assert.equal((await page.evaluate(pageAction, args)).status, 'sent');
    assert.deepEqual(await snapshot(), before);
  });
  await scenario('Dot prefers structured tilde IDs over optimistic unhydrated trailing turn IDs', async ({ page, args }) => {
    const before = await page.evaluate(() => fixture.sends);
    await page.evaluate(text => {
      fixture.acknowledgement = 'none';
      document.querySelector('button[aria-label="Send"]').addEventListener('click', () => {
        appendMessage(text, 'optimistic-temp-1', true);
      }, { once: true });
    }, prompt);
    const outcome = await page.evaluate(pageAction, args);
    assert.equal(outcome.status, 'sent');
    assert.equal(outcome.identity, 'acct~dot');
    assert.equal(outcome.diagnosticProgress.counters.documentChanges, 0);
    assert.equal(await page.evaluate(() => fixture.sends), before + 1);
  });
  await scenario('Dot still blocks structured different conversation IDs alongside optimistic rows', async ({ page, args }) => {
    await page.evaluate(() => {
      appendMessage('Other conversation structured row', 'acct~other~Msg~99', true);
      appendMessage('Optimistic trailing row', 'optimistic-temp-2', false);
    });
    const outcome = await page.evaluate(pageAction, args);
    assert.equal(outcome.status, 'blocked');
    assert.deepEqual(await page.evaluate(() => [fixture.inputs, fixture.sends]), [0, 0]);
  });
  for (const decision of ['late-receipt', 'revoke']) {
    await scenario('Long Dot receipt idle polling: ' + decision, async ({ page, args }) => {
      await page.evaluate(decision => {
        fixture.acknowledgement = 'delayed';
        fixture.waits = [];
        const authorize = chrome.runtime.sendMessage;
        chrome.runtime.sendMessage = async message => {
          if (message.type !== 'WAIT_RUN') return authorize(message);
          if (fixture.sends && fixture.waits.push(message.delayMs) === 40) {
            if (decision === 'revoke') fixture.allowed = false;
            else appendMessage(fixture.sentTexts[0], 'acct~dot~Msg~late');
          }
          return { ok: true, allowed: fixture.allowed };
        };
      }, decision);
      const result = await page.evaluate(pageAction, { ...args, persistentDelivery: true,
        unlimitedReadiness: true, extensionClock: true });
      const { waits, sends } = await page.evaluate(() => fixture);
      assert.equal(result.status, decision === 'revoke' ? 'cancelled' : 'sent', result.diagnosticCode);
      assert.equal(sends, 1);
      assert.deepEqual(waits.slice(0, 36), Array(36).fill(180));
      assert.deepEqual(waits.slice(36), Array(4).fill(1000));
    });
  }

  await scenario('Long Dot history waits for a fresh receipt without revisiting every old row', async ({ page, args }) => {
    await page.evaluate(() => {
      fixture.acknowledgement = 'delayed';
      fixture.rowLookups = 0;
      fixture.oldReads = 0;
      let old;
      for (let i = 0; i < 1000; i++) old = appendMessage('Old message', 'acct~dot~Msg~old-' + i);
      const childNodes = Object.getOwnPropertyDescriptor(Node.prototype, 'childNodes').get;
      Object.defineProperty(old, 'childNodes', { get() {
        if (fixture.sends) fixture.oldReads++;
        return childNodes.call(this);
      } });
      const lookup = Element.prototype.querySelector;
      Element.prototype.querySelector = function(selector) {
        if (fixture.sends && selector === '.message-body') fixture.rowLookups++;
        return lookup.call(this, selector);
      };
      document.querySelector('button[aria-label="Send"]').addEventListener('click', () => {
        setTimeout(() => appendMessage(fixture.sentTexts[0], 'acct~dot~Msg~delayed'), 1000);
      });
    });
    const outcome = await page.evaluate(pageAction, args);
    const { sends, oldReads, rowLookups } = await page.evaluate(() => fixture);
    const checks = outcome.diagnosticProgress.counters.receiptChecks;
    console.log('Dot delayed receipt benchmark', { checks, rowLookups, oldReads });
    assert.equal(outcome.status, 'sent');
    assert.equal(sends, 1);
    assert.ok(checks >= 2);
    assert.equal(oldReads, 0);
    assert.ok(rowLookups <= 3 * checks + 2, 'lookups should scale with checks, not total history size');
  });

  await scenario('Multiline Dot batches keep literal text and bound native input fanout', async ({ page, args }) => {
    const text = Array.from({ length: 360 }, (_, n) =>
      '  Step ' + n + '  <img src=x onerror=bad()> &amp; &#10; <b>literal</b>\n\n' +
      '  ' + String.fromCodePoint(0x1f4ca) + '\t https://example.invalid/' + n + '  \n'
    ).join('\n');
    await page.evaluate(() => {
      fixture.rich = false;
      const input = document.querySelector('[data-composer-markdown]');
      input.addEventListener('input', () => { fixture.rich ||= !!input.querySelector('img, b, script, iframe'); });
      input.addEventListener('paste', () => { fixture.clipboardCalls++; });
    });
    const result = await page.evaluate(pageAction, { ...args, prompt: text.replaceAll('\n', '\r\n'),
      persistentDelivery: true, unlimitedReadiness: true, runDeadline: Date.now() + 60_000 });
    const actual = await page.evaluate(() => fixture);
    const { textChunks, dispatchAttempts } = result.diagnosticProgress.counters;
    console.log('Dot multiline benchmark', { units: text.length, textChunks, inputEvents: actual.inputs,
      writeMs: Math.round(result.diagnosticProgress.timings.domWriteMs), maxWriteMs: Math.round(result.diagnosticProgress.timings.maxDomWriteMs) });
    assert.equal(result.status, 'sent', result.diagnosticCode);
    assert.equal(actual.rich, false);
    assert.equal(actual.clipboardCalls, 0);
    assert.equal(actual.sends, 1);
    assert.equal(dispatchAttempts, 1);
    assert.ok(actual.sentTexts[0] === text, 'every character, including literal markup and trailing newlines, must survive');
    assert.ok(textChunks > 1 && textChunks <= 50);
    assert.ok(actual.inputs <= textChunks + 1, 'one editor input per chunk, not per line');
    assert.equal(result.diagnosticProgress.counters.chunkInputEvents, actual.inputs);
    assert.equal(result.diagnosticProgress.counters.batchedChunks, textChunks);
  });

  for (const behavior of ['unsupported', 'focus-moved', 'rewrite', 'attachment', 'revoke', 'missing-ack']) {
    await scenario('Multiline Dot guards: ' + behavior, async ({ page, args }) => {
      const text = 'Alpha & Bravo\n\n  plain text\n'.repeat(120);
      await page.evaluate(behavior => {
        const input = document.querySelector('[data-composer-markdown]');
        const native = document.execCommand.bind(document);
        fixture.batches = 0;
        document.execCommand = (method, ui, value) => {
          if (method !== 'insertHTML') return native(method, ui, value);
          fixture.batches++;
          if (behavior === 'unsupported') return false;
          if (behavior === 'focus-moved') {
            const other = document.createElement('textarea');
            other.id = 'other-input';
            document.body.append(other);
            other.focus();
            return false;
          }
          const ok = native(method, ui, value);
          if (behavior === 'rewrite') input.textContent = 'unexpected replacement';
          if (behavior === 'attachment') document.querySelector('#attachment-slot').innerHTML = '<button data-testid="attachment">file</button>';
          if (behavior === 'revoke') fixture.allowed = false;
          return behavior === 'missing-ack' ? false : ok;
        };
      }, behavior);
      const result = await page.evaluate(pageAction, { ...args, prompt: text, persistentDelivery: true, unlimitedReadiness: true });
      const actual = await page.evaluate(() => fixture);
      assert.equal(actual.batches, 1);
      if (behavior === 'focus-moved') assert.equal(await page.inputValue('#other-input'), '');
      assert.equal(actual.sends, behavior === 'unsupported' ? 1 : 0, JSON.stringify(result.diagnosticProgress));
      if (behavior === 'unsupported') assert.ok(actual.sentTexts[0] === text);
      if (behavior === 'rewrite') assert.equal(result.diagnosticCode, 'chunk-mismatch');
      if (behavior === 'missing-ack') assert.equal(result.diagnosticCode, 'chunk-unconfirmed');
    });
  }

  await scenario('Long Dot WYSIWYG markdown prompts with HR rules and links chunk without stalling', async ({ page, args }) => {
    const longMarkdownPrompt = Array.from({ length: 14 }, (_, i) =>
      `Paragraph ${i + 1}: Inspect [repo ${i + 1}](https://example.invalid/${i + 1}) carefully.\n----`
    ).join('\n');
    assert.ok(longMarkdownPrompt.length > 1000);
    await page.evaluate(() => {
      fixture.acknowledgement = 'new';
      const input = document.querySelector('[data-composer-markdown]');
      const send = document.querySelector('button[aria-label="Send"]');
      input.addEventListener('beforeinput', event => {
        if (event.inputType !== 'insertText' || !event.data) return;
        event.preventDefault();
        const lines = event.data.split(/\r?\n/);
        for (const line of lines) {
          if (/^----+$/.test(line.trim())) {
            input.append(document.createElement('hr'));
          } else {
            const p = document.createElement('p');
            const m = line.match(/^(.*)\[([^\]]+)\]\((https?:\/\/[^)]+)\)(.*)$/);
            if (m) {
              if (m[1]) p.append(document.createTextNode(m[1]));
              const a = document.createElement('a');
              a.href = m[3];
              a.textContent = m[2];
              p.append(a);
              if (m[4]) p.append(document.createTextNode(m[4]));
            } else if (line) {
              p.textContent = line;
            } else {
              p.append(document.createElement('br'));
            }
            input.append(p);
          }
        }
        send.disabled = false;
        input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: event.data }));
      });
    });
    const outcome = await page.evaluate(pageAction, { ...args, prompt: longMarkdownPrompt });
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
    assert.ok(outcome.diagnosticProgress.counters.textChunks > 1, JSON.stringify(outcome.diagnosticProgress));
    assert.equal(outcome.diagnosticProgress.counters.chunkUnserializableChecks, 0, JSON.stringify(outcome.diagnosticProgress));
    assert.equal(await page.evaluate(() => fixture.sends), 1);
  });
  await scenario('Dot composite composer finds Submit/Send inside sibling [data-composer-footer-responsive] while ignoring attach and mic controls', async ({ page, args }) => {
    await page.evaluate(() => {
      fixture.acknowledgement = 'new';
      fixture.attachClicks = 0;
      fixture.micClicks = 0;
      const root = document.querySelector('[data-composer-root]');
      if (root) root.removeAttribute('data-composer-root');
      const body = document.querySelector('[data-composer-body]');
      const oldSend = document.querySelector('button[aria-label="Send"]');
      if (oldSend) oldSend.remove();
      const footer = document.createElement('div');
      footer.setAttribute('data-composer-footer-responsive', '');
      const attachBtn = document.createElement('button');
      attachBtn.type = 'button';
      attachBtn.setAttribute('aria-label', 'Attach files');
      attachBtn.textContent = '+';
      attachBtn.addEventListener('click', () => { fixture.attachClicks++; });
      const micBtn = document.createElement('button');
      micBtn.type = 'button';
      micBtn.setAttribute('aria-label', 'Dictate voice');
      micBtn.textContent = 'mic';
      micBtn.addEventListener('click', () => { fixture.micClicks++; });
      const submitBtn = document.createElement('button');
      submitBtn.type = 'button';
      submitBtn.setAttribute('aria-label', 'Submit');
      submitBtn.textContent = '↑';
      submitBtn.addEventListener('click', () => {
        fixture.sends++;
        const input = document.querySelector('[data-composer-markdown]');
        const msg = input.textContent || '';
        input.innerHTML = '';
        appendMessage(msg, `acct~dot~Msg~${Date.now()}`, true);
      });
      footer.append(attachBtn, micBtn, submitBtn);
      body.parentElement.append(footer);
    });
    const outcome = await page.evaluate(pageAction, { ...args, sendMethod: 'button' });
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
    assert.equal(outcome.diagnosticProgress.observations.sendPresent, true);
    assert.equal(outcome.diagnosticProgress.observations.sendEnabled, true);
    assert.deepEqual(await page.evaluate(() => [fixture.attachClicks, fixture.micClicks, fixture.sends]), [0, 0, 1]);
  });
  await scenario('Dot 4-wrapper outer composer card detects trailing unlabeled orange SVG arrow Send button inside [data-composer-footer-responsive]', async ({ page, args }) => {
    await page.evaluate(() => {
      fixture.acknowledgement = 'new';
      fixture.plusClicks = 0;
      fixture.micClicks = 0;
      const root = document.querySelector('[data-composer-root]');
      if (root) root.removeAttribute('data-composer-root');
      const body = document.querySelector('[data-composer-body]');
      const oldSend = document.querySelector('button[aria-label="Send"]');
      if (oldSend) oldSend.remove();
      // Nest [data-composer-body] 3 levels deeper than the outer card holding [data-composer-footer-responsive]
      const outerCard = body.parentElement;
      const w1 = document.createElement('div');
      const w2 = document.createElement('div');
      outerCard.replaceChild(w1, body);
      w1.append(w2);
      w2.append(body);
      const footer = document.createElement('div');
      footer.setAttribute('data-composer-footer-responsive', '');
      const plusBtn = document.createElement('button');
      plusBtn.type = 'button';
      plusBtn.innerHTML = '<svg viewBox="0 0 16 16"><path d="M8 2v12M2 8h12"/></svg>';
      plusBtn.addEventListener('click', () => { fixture.plusClicks++; });
      const micBtn = document.createElement('button');
      micBtn.type = 'button';
      micBtn.setAttribute('title', 'Voice input');
      micBtn.innerHTML = '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="4"/></svg>';
      micBtn.addEventListener('click', () => { fixture.micClicks++; });
      const arrowBtn = document.createElement('button');
      arrowBtn.type = 'button';
      arrowBtn.innerHTML = '<svg viewBox="0 0 24 24"><title>arrow-up</title><path d="M12 4l-6 6h4v10h4V10h4z"/></svg>';
      arrowBtn.addEventListener('click', () => {
        fixture.sends++;
        const input = document.querySelector('[data-composer-markdown]');
        const msg = input.textContent || '';
        input.innerHTML = '';
        appendMessage(msg, `acct~dot~Msg~${Date.now()}`, true);
      });
      footer.append(plusBtn, micBtn, arrowBtn);
      outerCard.append(footer);
    });
    const outcome = await page.evaluate(pageAction, { ...args, sendMethod: 'button' });
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
    assert.equal(outcome.diagnosticProgress.observations.sendPresent, true);
    assert.equal(outcome.diagnosticProgress.observations.sendEnabled, true);
    assert.deepEqual(await page.evaluate(() => [fixture.plusClicks, fixture.micClicks, fixture.sends]), [0, 0, 1]);
  });

  await scenario('Dot 3-option stacked tool cards (EN and ZH, role=button, nested heading) select Always allow', async ({ page, args }) => {
    for (const [label, heading, p0, p1, p2, expectClick, expectKind] of [
      ['en-stacked', 'Allow Dot to use tool search_files?', 'Always allow', 'Allow once', 'Deny', 'Always allow', 'always-allow'],
      ['zh-stacked', '是否允许调用工具 search_files？', '始终允许', '允许一次', '拒绝', '始终允许', 'always-allow'],
      ['en-convo-role-btn', 'Tool permission: read_file', 'Allow for this conversation', 'Allow once', "Don't allow", 'Allow for this conversation', 'allow-conversation'],
      ['zh-convo', '工具权限：读取文件', '在此会话中允许', '仅本次允许', '拒绝访问', '在此会话中允许', 'allow-conversation'],
      ['option-prefix-and-other', 'Allow access to read_workspace?', 'Option 1: Always allow', 'Option 2: Allow once', 'Option 3: Other...', 'Option 1: Always allow', 'always-allow'],
    ]) {
      await page.evaluate(({ heading, p0, p1, p2 }) => {
        document.querySelectorAll('.opt3-card').forEach(n => n.remove());
        window.__opt3Clicks = [];
        const card = document.createElement('section');
        card.className = 'opt3-card';
        const headerWrap = document.createElement('div');
        const p = document.createElement('p');
        p.textContent = heading;
        headerWrap.append(p);
        const topRow = document.createElement('div');
        const topWrap = document.createElement('div');
        const b0 = document.createElement('div');
        b0.setAttribute('role', 'button');
        b0.tabIndex = 0;
        b0.textContent = p0;
        b0.addEventListener('click', () => window.__opt3Clicks.push(p0));
        topWrap.append(b0);
        topRow.append(topWrap);
        const bottomRow = document.createElement('div');
        for (const text of [p1, p2]) {
          const b = document.createElement('div');
          b.setAttribute('role', 'button');
          b.tabIndex = 0;
          b.textContent = text;
          b.addEventListener('click', () => window.__opt3Clicks.push(text));
          bottomRow.append(b);
        }
        card.append(headerWrap, topRow, bottomRow);
        (document.querySelector('main') || document.body).append(card);
      }, { heading, p0, p1, p2 });
      const res = await page.evaluate(pageAction, { ...args, mode: 'check', autoAllow: true, runId: 'opt3-' + label });
      assert.equal(res.diagnosticCode, 'auto-allowed-prompt', label + ': ' + JSON.stringify(res));
      assert.equal(res.optionCount, 3, label + ' optionCount');
      assert.equal(res.optionKind, expectKind, label + ' optionKind');
      assert.deepEqual(await page.evaluate(() => window.__opt3Clicks), [expectClick], label + ' clicks');
    }
  });

  await scenario('Dot 3-option radiogroup selects Always allow and clicks companion Confirm once enabled', async ({ page, args }) => {
    await page.evaluate(() => {
      window.__radioEvents = [];
      const card = document.createElement('div');
      card.setAttribute('role', 'dialog');
      card.setAttribute('aria-modal', 'true');
      card.innerHTML = '<h2>Allow Dot to use tool list_files?</h2>'
        + '<div role="radiogroup">'
        + '<label><input type="radio" name="perm" value="always"> Always allow</label>'
        + '<label><input type="radio" name="perm" value="once"> Allow once</label>'
        + '<label><input type="radio" name="perm" value="deny"> Deny</label>'
        + '</div>'
        + '<button type="button" id="radio-confirm" disabled>Confirm</button>';
      const confirmBtn = card.querySelector('#radio-confirm');
      card.querySelectorAll('input[type="radio"]').forEach(input => {
        input.addEventListener('change', () => {
          window.__radioEvents.push('radio:' + input.value);
          setTimeout(() => { confirmBtn.disabled = false; }, 10);
        });
      });
      confirmBtn.addEventListener('click', () => {
        window.__radioEvents.push('confirm');
        card.remove();
      });
      document.body.append(card);
    });
    const res = await page.evaluate(pageAction, { ...args, mode: 'check', autoAllow: true, runId: 'opt3-radio' });
    assert.equal(res.diagnosticCode, 'auto-allowed-prompt', JSON.stringify(res));
    assert.equal(res.optionCount, 3);
    assert.equal(res.optionKind, 'always-allow');
    assert.deepEqual(await page.evaluate(() => window.__radioEvents), ['radio:always', 'confirm']);
  });

  await scenario('Dot 4-option stacked routine tool card picks Always allow with optionCount 4', async ({ page, args }) => {
    await page.evaluate(() => {
      window.__opt4Clicks = [];
      const card = document.createElement('section');
      card.innerHTML = '<p>Allow Dot to use tool read_file?</p>'
        + '<div><button type="button">Always allow</button><button type="button">Allow for this conversation</button></div>'
        + '<div><button type="button">Allow once</button><button type="button">Deny</button></div>';
      card.querySelectorAll('button').forEach(btn => {
        btn.addEventListener('click', () => window.__opt4Clicks.push(btn.textContent));
      });
      (document.querySelector('main') || document.body).append(card);
    });
    const res = await page.evaluate(pageAction, { ...args, mode: 'check', autoAllow: true, runId: 'opt4-card' });
    assert.equal(res.diagnosticCode, 'auto-allowed-prompt', JSON.stringify(res));
    assert.equal(res.optionCount, 4);
    assert.equal(res.optionKind, 'always-allow');
    assert.deepEqual(await page.evaluate(() => window.__opt4Clicks), ['Always allow']);
  });

  await scenario('Dot unclickable routine tool prompt emits approval-unclickable only when opt-in fallback is enabled and deduplicates', async ({ page, args }) => {
    await page.evaluate(() => {
      window.__unclickClicks = 0;
      const card = document.createElement('section');
      card.id = 'unclickable-routine-card';
      card.innerHTML = '<p>Allow Dot to use tool search_docs?</p>'
        + '<button type="button" disabled>Always allow</button>'
        + '<button type="button" disabled>Allow once</button>'
        + '<button type="button" disabled>Deny</button>';
      card.querySelectorAll('button').forEach(b => b.addEventListener('click', () => window.__unclickClicks++));
      (document.querySelector('main') || document.body).append(card);
    });
    const offRes = await page.evaluate(pageAction, { ...args, mode: 'check', autoAllow: true, autoAllowPromptFallback: false, runId: 'unclick-off' });
    assert.notEqual(offRes.diagnosticCode, 'approval-unclickable');
    const onRes = await page.evaluate(pageAction, { ...args, mode: 'check', autoAllow: true, autoAllowPromptFallback: true, runId: 'unclick-on' });
    assert.equal(onRes.status, 'blocked', JSON.stringify(onRes));
    assert.equal(onRes.diagnosticCode, 'approval-unclickable', JSON.stringify(onRes));
    assert.equal(onRes.optionCount, 3);
    assert.deepEqual(onRes.evidenceFlags, ['approval-card', 'unclickable-routine']);
    assert.ok(onRes.takeoverAssistantToken?.startsWith('unclickable:'));
    assert.equal(onRes.takeoverLanguage, 'en');
    assert.equal(await page.evaluate(() => window.__unclickClicks), 0);
    const dedupRes = await page.evaluate(pageAction, { ...args, mode: 'check', autoAllow: true, autoAllowPromptFallback: true, lastTakeoverToken: onRes.takeoverAssistantToken, runId: 'unclick-dedup' });
    assert.notEqual(dedupRes.diagnosticCode, 'approval-unclickable');
    assert.equal(dedupRes.diagnosticCode, 'approval-required');
  });

  await scenario('Hard-safety 3-option OAuth, CAPTCHA, destructive and binding-consent prompts stay blocked with 0 clicks even with autoAllowPromptFallback', async ({ page, args }) => {
    for (const [label, html, expectedCode] of [
      ['oauth-3opt', '<div role="dialog" aria-modal="true"><p>Sign in with Google to link your account?</p><button>Always allow</button><button>Allow once</button><button>Deny</button></div>', 'oauth-required'],
      ['captcha-3opt', '<div role="dialog" aria-modal="true"><p>Please complete reCAPTCHA verification to use tool</p><button>Always allow</button><button>Allow once</button><button>Deny</button></div>', 'captcha-required'],
      ['destructive-3opt', '<div role="dialog" aria-modal="true"><p>Permanently delete your account and database?</p><button>Always allow</button><button>Allow once</button><button>Deny</button></div>', 'decision-blocked-safety'],
      ['consent-3opt', '<div role="dialog" aria-modal="true"><p>Agree to Terms of Service and Privacy Policy?</p><button>Always allow</button><button>Allow once</button><button>Deny</button></div>', 'decision-blocked-safety'],
    ]) {
      await page.evaluate(markup => {
        document.querySelectorAll('[role="dialog"]').forEach(n => n.remove());
        window.__safetyClicks = 0;
        const wrap = document.createElement('div');
        wrap.innerHTML = markup;
        const dlg = wrap.firstElementChild;
        dlg.querySelectorAll('button').forEach(b => b.addEventListener('click', () => window.__safetyClicks++));
        document.body.append(dlg);
      }, html);
      const res = await page.evaluate(pageAction, { ...args, mode: 'check', autoAllow: true, autoAllowPromptFallback: true, runId: 'safety-' + label });
      assert.equal(res.status, 'blocked', label + ': ' + JSON.stringify(res));
      assert.equal(res.diagnosticCode, expectedCode, label + ': ' + JSON.stringify(res));
      assert.equal(await page.evaluate(() => window.__safetyClicks), 0, label + ' must click 0 times');
    }
  });

  await scenario('Heavy 1200-row Dot DOM keeps approval scan fast with zero innerText reflows and ramps multiline batches', async ({ page, args }) => {
    await page.evaluate(() => {
      const history = document.querySelector('#history') || document.querySelector('main') || document.body;
      const frag = document.createDocumentFragment();
      for (let i = 0; i < 1200; i++) {
        const row = document.createElement('article');
        row.className = 'message-row' + (i % 2 === 0 ? ' self' : '');
        row.dataset.messageId = 'acct~dot~Msg~hist-' + i;
        const body = document.createElement('div');
        body.className = 'message-body';
        body.textContent = 'Historical turn ' + i;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = i % 3 === 0 ? 'Deny' : 'Copy';
        body.append(btn);
        row.append(body);
        frag.append(row);
      }
      const lastUser = document.createElement('article');
      lastUser.className = 'message-row self';
      lastUser.dataset.messageId = 'acct~dot~Msg~latest-user';
      const lastUserBody = document.createElement('div');
      lastUserBody.className = 'message-body';
      lastUserBody.textContent = 'Latest user prompt';
      lastUser.append(lastUserBody);
      frag.append(lastUser);
      history.append(frag);

      window.__innerTextReads = 0;
      const origDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'innerText');
      if (origDesc?.get) {
        Object.defineProperty(HTMLElement.prototype, 'innerText', {
          configurable: true,
          get() { window.__innerTextReads++; return origDesc.get.call(this); },
        });
      }
    });
    const t0 = performance.now();
    const checkRes = await page.evaluate(pageAction, { ...args, mode: 'check', autoAllow: true, autoAuthorizeTakeover: true, runId: 'heavy-scan' });
    const scanMs = performance.now() - t0;
    const innerTextReads = await page.evaluate(() => window.__innerTextReads);
    assert.equal(checkRes.status, 'ready', JSON.stringify(checkRes));
    assert.equal(innerTextReads, 0, 'approval/takeover scan must not trigger innerText forced reflows');
    assert.ok(scanMs < 1500, `heavy 1200-button Dot scan must stay fast (<1500ms), got ${Math.round(scanMs)}ms`);
    console.log('Heavy Dot scan benchmark', { scanMs: Math.round(scanMs), innerTextReads });
    const bigText = Array.from({ length: 360 }, (_, n) => 'Line ' + n + ' ' + 'alpha beta '.repeat(8) + '\n').join('');
    const sendRes = await page.evaluate(pageAction, { ...args, prompt: bigText, persistentDelivery: true, unlimitedReadiness: true, runDeadline: Date.now() + 60_000, runId: 'heavy-batch' });
    assert.equal(sendRes.status, 'sent', JSON.stringify(sendRes));
    assert.ok(sendRes.diagnosticProgress.counters.batchedChunks > 0);
    assert.ok(sendRes.diagnosticProgress.counters.textChunks <= 20, 'batch ramp should keep 36KB prompt <= 20 chunks, got ' + sendRes.diagnosticProgress.counters.textChunks);
    console.log('Heavy Dot batch benchmark', { textChunks: sendRes.diagnosticProgress.counters.textChunks, batchedChunks: sendRes.diagnosticProgress.counters.batchedChunks });
  });

  await scenario('fullAutoApproval clicks non-routine EN/ZH 3-option, 4-option, priority-ordered, auto-allow-off, and repeated cards', async ({ page, args }) => {
    for (const [label, html, expectClick, expectKind, expectCount, extraArgs] of [
      ['en-non-routine-modal', '<div role="dialog" aria-modal="true"><p>Allow Dot to permanently delete your branch feature/old-experiment?</p><button>Always allow</button><button>Allow once</button><button>Deny</button></div>', 'Always allow', 'always-allow', 3, { autoAllow: false }],
      ['zh-non-routine-modal', '<div role="dialog" aria-modal="true"><p>是否允许 Dot 永久删除你的分支 feature/old-experiment？</p><button>始终允许</button><button>允许一次</button><button>拒绝</button></div>', '始终允许', 'always-allow', 3, { autoAllow: true }],
      ['en-4opt-priority', '<div role="dialog" aria-modal="true"><p>Allow Dot to run force push on staging?</p><button>Always allow</button><button>Allow for this conversation</button><button>Allow once</button><button>Deny</button></div>', 'Always allow', 'always-allow', 4, { autoAllow: true }],
      ['en-3opt-convo-over-once', '<div role="dialog" aria-modal="true"><p>Allow Dot to run cleanup_cache?</p><button>Allow once</button><button>Allow for this conversation</button><button>Deny</button></div>', 'Allow for this conversation', 'allow-conversation', 3, { autoAllow: true }],
      ['en-3opt-once-over-allow', '<div role="dialog" aria-modal="true"><p>Allow Dot to run lint_fix?</p><button>Allow</button><button>Allow once</button><button>Deny</button></div>', 'Allow once', 'allow-once', 3, { autoAllow: true }],
    ]) {
      await page.evaluate(markup => {
        document.querySelectorAll('[role="dialog"]').forEach(n => n.remove());
        window.__faClicks = [];
        const wrap = document.createElement('div');
        wrap.innerHTML = markup;
        const dlg = wrap.firstElementChild;
        dlg.querySelectorAll('button').forEach(b => b.addEventListener('click', () => window.__faClicks.push(b.textContent)));
        document.body.append(dlg);
      }, html);
      const res = await page.evaluate(pageAction, { ...args, mode: 'check', fullAutoApproval: true, runId: 'fa-' + label, ...extraArgs });
      assert.equal(res.status, 'busy', label + ': ' + JSON.stringify(res));
      assert.equal(res.diagnosticCode, 'auto-allowed-prompt', label + ': ' + JSON.stringify(res));
      assert.equal(res.optionKind, expectKind, label + ' optionKind');
      assert.equal(res.optionCount, expectCount, label + ' optionCount');
      assert.deepEqual(await page.evaluate(() => window.__faClicks), [expectClick], label + ' clicks');
    }

    // Verify flag-off behavior stays blocked with safety-guard for non-routine destructive modal
    await page.evaluate(() => {
      document.querySelectorAll('[role="dialog"]').forEach(n => n.remove());
      window.__faOffClicks = [];
      const dlg = document.createElement('div');
      dlg.setAttribute('role', 'dialog');
      dlg.setAttribute('aria-modal', 'true');
      dlg.innerHTML = '<p>Allow Dot to permanently delete your branch feature/old-experiment?</p><button>Always allow</button><button>Allow once</button><button>Deny</button>';
      dlg.querySelectorAll('button').forEach(b => b.addEventListener('click', () => window.__faOffClicks.push(b.textContent)));
      document.body.append(dlg);
    });
    const offSafety = await page.evaluate(pageAction, { ...args, mode: 'check', autoAllow: true, fullAutoApproval: false, runId: 'fa-off-safety' });
    assert.equal(offSafety.diagnosticCode, 'approval-required', JSON.stringify(offSafety));
    assert.ok(offSafety.evidenceFlags.includes('safety-guard'), JSON.stringify(offSafety));
    assert.deepEqual(await page.evaluate(() => window.__faOffClicks), []);

    // Verify approval-repeated is bypassed under fullAutoApproval: true once past 4s settling cooldown
    await page.evaluate(() => {
      document.querySelectorAll('[role="dialog"]').forEach(n => n.remove());
      window.__faRepeatClicks = 0;
      const dlg = document.createElement('div');
      dlg.setAttribute('role', 'dialog');
      dlg.setAttribute('aria-modal', 'true');
      dlg.innerHTML = '<p>Allow Dot to use tool repeat_test?</p><button>Always allow</button><button>Allow once</button><button>Deny</button>';
      dlg.querySelectorAll('button').forEach(b => b.addEventListener('click', () => window.__faRepeatClicks++));
      document.body.append(dlg);
    });
    const firstClick = await page.evaluate(pageAction, { ...args, mode: 'check', autoAllow: true, runId: 'fa-repeat-1' });
    assert.equal(firstClick.diagnosticCode, 'auto-allowed-prompt');
    await page.evaluate(() => {
      const dlg = document.querySelector('[role="dialog"]');
      const staleTs = String(Date.now() - 5000);
      dlg.setAttribute('data-agent-continue-allowed', staleTs);
      dlg.querySelector('button').setAttribute('data-agent-continue-allowed', staleTs);
      globalThis.__agentContinueAllowedCards = new WeakMap();
    });
    const repeatOff = await page.evaluate(pageAction, { ...args, mode: 'check', autoAllow: true, fullAutoApproval: false, runId: 'fa-repeat-off' });
    assert.equal(repeatOff.diagnosticCode, 'approval-required', JSON.stringify(repeatOff));
    assert.ok(repeatOff.evidenceFlags.includes('approval-repeated'), JSON.stringify(repeatOff));
    assert.equal(await page.evaluate(() => window.__faRepeatClicks), 1);
    const repeatOn = await page.evaluate(pageAction, { ...args, mode: 'check', autoAllow: true, fullAutoApproval: true, runId: 'fa-repeat-on' });
    assert.equal(repeatOn.diagnosticCode, 'auto-allowed-prompt', JSON.stringify(repeatOn));
    assert.equal(await page.evaluate(() => window.__faRepeatClicks), 2);
  });

  await scenario('fullAutoApproval handles non-routine Radio + Confirm card', async ({ page, args }) => {
    await page.evaluate(() => {
      window.__faRadioEvents = [];
      const card = document.createElement('div');
      card.setAttribute('role', 'dialog');
      card.setAttribute('aria-modal', 'true');
      card.innerHTML = '<h2>Permanently delete branch stale-wip?</h2>'
        + '<div role="radiogroup">'
        + '<label><input type="radio" name="fa-perm" value="always"> Always allow</label>'
        + '<label><input type="radio" name="fa-perm" value="convo"> Allow for this conversation</label>'
        + '<label><input type="radio" name="fa-perm" value="once"> Allow once</label>'
        + '<label><input type="radio" name="fa-perm" value="deny"> Deny</label>'
        + '</div>'
        + '<button type="button" id="fa-radio-confirm" disabled>Confirm</button>';
      const confirmBtn = card.querySelector('#fa-radio-confirm');
      card.querySelectorAll('input[type="radio"]').forEach(input => {
        input.addEventListener('change', () => {
          window.__faRadioEvents.push('radio:' + input.value);
          setTimeout(() => { confirmBtn.disabled = false; }, 10);
        });
      });
      confirmBtn.addEventListener('click', () => {
        window.__faRadioEvents.push('confirm');
        card.remove();
      });
      document.body.append(card);
    });
    const res = await page.evaluate(pageAction, { ...args, mode: 'check', fullAutoApproval: true, runId: 'fa-radio' });
    assert.equal(res.diagnosticCode, 'auto-allowed-prompt', JSON.stringify(res));
    assert.equal(res.optionCount, 4);
    assert.equal(res.optionKind, 'always-allow');
    assert.deepEqual(await page.evaluate(() => window.__faRadioEvents), ['radio:always', 'confirm']);
  });

  await scenario('fullAutoApproval decision cards pick the first safe option in visual order and allow release-bundled options', async ({ page, args }) => {
    const renderDecision = async (msgId, text, options) => {
      await page.evaluate(({ msgId, text, options }) => {
        const conv = document.getElementById('conversation');
        conv.innerHTML = '';
        window.__decClicks = [];
        const u = document.createElement('article');
        u.className = 'message-row self';
        u.dataset.messageId = 'acct~dot~Msg~u-dec';
        u.innerHTML = '<div class="message-body" data-message-id="acct~dot~Msg~u-dec">Continue task</div>';
        const a = document.createElement('article');
        a.className = 'message-row';
        a.dataset.messageId = msgId;
        const body = document.createElement('div');
        body.className = 'message-body';
        body.dataset.messageId = msgId;
        const p = document.createElement('p');
        p.textContent = text;
        const grp = document.createElement('div');
        for (const label of options) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.textContent = label;
          btn.addEventListener('click', () => window.__decClicks.push(label));
          grp.append(btn);
        }
        body.append(p, grp);
        a.append(body);
        conv.append(u, a);
      }, { msgId, text, options });
    };

    // 1. No single recommended -> skips wait/defer/deny/other and picks first remaining option
    await renderDecision('acct~dot~Msg~d1', 'Which option should I use next?', ['Wait for my review', 'Other...', 'Use approach Alpha', 'Use approach Beta']);
    const d1Off = await page.evaluate(pageAction, { ...args, mode: 'check', fullAutoApproval: false, runId: 'fa-d1-off' });
    assert.equal(d1Off.diagnosticCode, 'decision-required', JSON.stringify(d1Off));
    assert.deepEqual(await page.evaluate(() => window.__decClicks), []);
    const d1On = await page.evaluate(pageAction, { ...args, mode: 'check', fullAutoApproval: true, runId: 'fa-d1-on' });
    assert.equal(d1On.diagnosticCode, 'decision-policy-acted', JSON.stringify(d1On));
    assert.equal(d1On.optionCount, 4);
    assert.deepEqual(await page.evaluate(() => window.__decClicks), ['Use approach Alpha']);

    // 2. Recommended does not outrank the first safe option after wait/defer/deny/other exclusions
    await renderDecision('acct~dot~Msg~d2', '请选择接下来怎么处理？', ['先等我确认', '方案一：临时跳过', '方案二：完整修复（推荐）', '其他...']);
    const d2On = await page.evaluate(pageAction, { ...args, mode: 'check', fullAutoApproval: true, runId: 'fa-d2-on' });
    assert.equal(d2On.diagnosticCode, 'decision-policy-acted', JSON.stringify(d2On));
    assert.deepEqual(await page.evaluate(() => window.__decClicks), ['方案一：临时跳过']);

    // 3. Visual top-to-bottom order wins even when DOM order is reversed
    await page.evaluate(() => {
      const conv = document.getElementById('conversation');
      conv.innerHTML = '';
      window.__decClicks = [];
      const u = document.createElement('article');
      u.className = 'message-row self';
      u.dataset.messageId = 'acct~dot~Msg~u-visual';
      u.innerHTML = '<div class="message-body" data-message-id="acct~dot~Msg~u-visual">Continue task</div>';
      const a = document.createElement('article');
      a.className = 'message-row';
      a.dataset.messageId = 'acct~dot~Msg~d-visual';
      a.innerHTML = '<div class="message-body" data-message-id="acct~dot~Msg~d-visual"><p>Which option should I use next?</p><div style="position:relative;height:120px"><button type="button" style="position:absolute;top:80px;left:0">Visual second</button><button type="button" style="position:absolute;top:10px;left:0">Visual first</button></div></div>';
      a.querySelectorAll('button').forEach(btn => btn.addEventListener('click', () => window.__decClicks.push(btn.textContent)));
      conv.append(u, a);
    });
    const dVisual = await page.evaluate(pageAction, { ...args, mode: 'check', fullAutoApproval: true, runId: 'fa-visual-order' });
    assert.equal(dVisual.diagnosticCode, 'decision-policy-acted', JSON.stringify(dVisual));
    assert.deepEqual(await page.evaluate(() => window.__decClicks), ['Visual first']);

    // 4. Release-bundled option allowed in fullAutoApproval even without verified context or allow-after-verified policy
    await renderDecision('acct~dot~Msg~d3', 'Grammarly 插件目前未连接。这次是先用本地校对后正式上线，还是等我的 Grammarly 账号？', ['本地校对后正式上线', '等我的 Grammarly 账号']);
    const d3Off = await page.evaluate(pageAction, {
      ...args, mode: 'check', fullAutoApproval: false,
      decisionPolicy: { enabled: true, allowLocalFallback: true, allowContinueInvestigation: false, allowContinueDev: false, releasePolicy: 'ask', blockOtherAccountSubmit: true },
      runId: 'fa-d3-off',
    });
    assert.equal(d3Off.diagnosticCode, 'decision-required');
    assert.equal(d3Off.policyOutcome, 'blocked-release-bundled');
    assert.deepEqual(await page.evaluate(() => window.__decClicks), []);
    const d3On = await page.evaluate(pageAction, { ...args, mode: 'check', fullAutoApproval: true, runId: 'fa-d3-on' });
    assert.equal(d3On.diagnosticCode, 'decision-policy-acted', JSON.stringify(d3On));
    assert.equal(d3On.requestType, 'release-decision');
    assert.deepEqual(await page.evaluate(() => window.__decClicks), ['本地校对后正式上线']);
  });

  await scenario('fullAutoApproval emits approval-unclickable without separate opt-in for disabled, custom-widget, and text-only EN/ZH prompts', async ({ page, args }) => {
    for (const [label, html, expectLang] of [
      ['disabled-3opt', '<section><p>Allow Dot to use tool search_docs?</p><button disabled>Always allow</button><button disabled>Allow once</button><button disabled>Deny</button></section>', 'en'],
      ['custom-widget', '<section><p>Allow Dot to use tool custom_runner?</p><div><div class="opt">Always allow</div><div class="opt">Deny</div></div></section>', 'en'],
      ['text-only-en', '<article class="message-row" data-message-id="acct~dot~Msg~text-en"><div class="message-body" data-message-id="acct~dot~Msg~text-en">May I use the tool?</div></article>', 'en'],
      ['text-only-zh', '<article class="message-row" data-message-id="acct~dot~Msg~text-zh"><div class="message-body" data-message-id="acct~dot~Msg~text-zh">是否允许我使用工具？</div></article>', 'zh_CN'],
    ]) {
      await page.evaluate(markup => {
        const conv = document.getElementById('conversation');
        conv.innerHTML = '<article class="message-row self" data-message-id="acct~dot~Msg~u-unclick"><div class="message-body" data-message-id="acct~dot~Msg~u-unclick">Run</div></article>';
        window.__faUnclick = 0;
        const wrap = document.createElement('div');
        wrap.innerHTML = markup;
        const el = wrap.firstElementChild;
        el.querySelectorAll('button, .opt').forEach(n => n.addEventListener('click', () => window.__faUnclick++));
        conv.append(el);
      }, html);
      const res = await page.evaluate(pageAction, { ...args, mode: 'check', autoAllow: false, autoAllowPromptFallback: false, fullAutoApproval: true, runId: 'fa-unclick-' + label });
      assert.equal(res.status, 'blocked', label + ': ' + JSON.stringify(res));
      assert.equal(res.diagnosticCode, 'approval-unclickable', label + ': ' + JSON.stringify(res));
      assert.ok(res.takeoverAssistantToken?.startsWith('unclickable:'), label + ' token: ' + JSON.stringify(res));
      assert.equal(res.takeoverLanguage, expectLang, label + ' language');
      assert.equal(await page.evaluate(() => window.__faUnclick), 0, label + ' clicks');
      const dedup = await page.evaluate(pageAction, { ...args, mode: 'check', autoAllow: false, autoAllowPromptFallback: false, fullAutoApproval: true, lastTakeoverToken: res.takeoverAssistantToken, runId: 'fa-unclick-dedup-' + label });
      assert.notEqual(dedup.diagnosticCode, 'approval-unclickable', label + ' dedup');
    }
  });

  await scenario('fullAutoApproval holds all 6 human-only categories as hold-human-only with 0 clicks', async ({ page, args }) => {
    const cases = [
      ['captcha', '<div role="dialog" aria-modal="true"><p>Please complete reCAPTCHA verification to continue</p><button>Always allow</button><button>Allow once</button><button>Deny</button></div>', 'captcha-required', 'captcha-or-2fa'],
      ['password-input', '<div role="dialog" aria-modal="true"><p>Enter your password to proceed</p><input type="password" /><button>Always allow</button><button>Deny</button></div>', 'captcha-required', 'captcha-or-2fa'],
      ['otp-2fa-text', '<div role="dialog" aria-modal="true"><p>Please enter the 2FA verification code sent to your email</p><button>Always allow</button><button>Deny</button></div>', 'approval-required', 'captcha-or-2fa'],
      ['oauth-signin', '<div role="dialog" aria-modal="true"><p>Sign in with Google to link your account?</p><button>Always allow</button><button>Allow once</button><button>Deny</button></div>', 'oauth-required', 'oauth-or-login'],
      ['payment', '<div role="dialog" aria-modal="true"><p>Confirm your payment of $49.00 for Pro plan?</p><button>Always allow</button><button>Allow once</button><button>Deny</button></div>', 'decision-blocked-safety', 'tool-approval'],
      ['payment-zh', '<div role="dialog" aria-modal="true"><p>请确认本次支付 99 元完成购买？</p><button>始终允许</button><button>允许一次</button><button>拒绝</button></div>', 'decision-blocked-safety', 'tool-approval'],
      ['binding-consent', '<div role="dialog" aria-modal="true"><p>Agree to Terms of Service and Privacy Policy? Electronic signature is legally binding.</p><button>Always allow</button><button>Allow once</button><button>Deny</button></div>', 'decision-blocked-safety', 'tool-approval'],
      ['other-account-tool', '<div role="dialog" aria-modal="true"><p>Current browser is signed in as someone else\'s account. Submit using colleague\'s account?</p><button>Always allow</button><button>Allow once</button><button>Deny</button></div>', 'approval-required', 'account-mismatch'],
    ];
    for (const [label, html, flagOffCode, expectReqType] of cases) {
      await page.evaluate(markup => {
        document.querySelectorAll('[role="dialog"]').forEach(n => n.remove());
        window.__hoClicks = 0;
        const wrap = document.createElement('div');
        wrap.innerHTML = markup;
        const dlg = wrap.firstElementChild;
        dlg.querySelectorAll('button').forEach(b => b.addEventListener('click', () => window.__hoClicks++));
        document.body.append(dlg);
      }, html);
      const offRes = await page.evaluate(pageAction, { ...args, mode: 'check', autoAllow: true, autoAllowPromptFallback: true, autoAuthorizeTakeover: true, fullAutoApproval: false, runId: 'ho-off-' + label });
      if (label === 'other-account-tool') {
        assert.notEqual(offRes.diagnosticCode, 'auto-allowed-prompt', label + ' flag-off must not auto-allow');
      }
      assert.equal(await page.evaluate(() => window.__hoClicks), 0, label + ' flag-off clicks');
      assert.notEqual(offRes.diagnosticCode, 'hold-human-only', label + ' flag-off must not emit hold-human-only');
      if (label !== 'otp-2fa-text' && label !== 'other-account-tool') {
        assert.equal(offRes.diagnosticCode, flagOffCode, label + ' flag-off code: ' + JSON.stringify(offRes));
      }

      const onRes = await page.evaluate(pageAction, { ...args, mode: 'check', autoAllow: true, autoAllowPromptFallback: true, autoAuthorizeTakeover: true, fullAutoApproval: true, runId: 'ho-on-' + label });
      assert.equal(onRes.status, 'busy', label + ' fullAuto status: ' + JSON.stringify(onRes));
      assert.equal(onRes.diagnosticCode, 'hold-human-only', label + ' fullAuto code: ' + JSON.stringify(onRes));
      assert.equal(onRes.requestType, expectReqType, label + ' requestType: ' + JSON.stringify(onRes));
      assert.ok(onRes.surface, label + ' surface missing');
      assert.ok(onRes.decisionFingerprint || onRes.takeoverAssistantToken, label + ' fingerprint/token missing');
      assert.equal(await page.evaluate(() => window.__hoClicks), 0, label + ' fullAuto clicks');
    }

    // Decision-card other-account submit under fullAutoApproval: true
    await page.evaluate(() => {
      document.querySelectorAll('[role="dialog"]').forEach(n => n.remove());
      const conv = document.getElementById('conversation');
      conv.innerHTML = '<article class="message-row self" data-message-id="acct~dot~Msg~u-oa"><div class="message-body" data-message-id="acct~dot~Msg~u-oa">Submit</div></article>'
        + '<article class="message-row" data-message-id="acct~dot~Msg~a-oa"><div class="message-body" data-message-id="acct~dot~Msg~a-oa">'
        + '<p>当前浏览器登录的是同事的账号。请选择继续使用当前已登录的他人账号提交，还是等待？</p>'
        + '<div><button type="button">使用他人账号提交</button><button type="button">等我切换回来</button></div>'
        + '</div></article>';
      window.__oaClicks = 0;
      conv.querySelectorAll('button').forEach(b => b.addEventListener('click', () => window.__oaClicks++));
    });
    const oaOff = await page.evaluate(pageAction, {
      ...args, mode: 'check', fullAutoApproval: false,
      decisionPolicy: { enabled: true, allowLocalFallback: true, allowContinueInvestigation: true, allowContinueDev: true, releasePolicy: 'ask', blockOtherAccountSubmit: true },
      runId: 'ho-oa-off',
    });
    assert.equal(oaOff.diagnosticCode, 'decision-required');
    assert.equal(oaOff.policyOutcome, 'blocked-other-account');
    const oaOn = await page.evaluate(pageAction, { ...args, mode: 'check', fullAutoApproval: true, runId: 'ho-oa-on' });
    assert.equal(oaOn.status, 'busy', JSON.stringify(oaOn));
    assert.equal(oaOn.diagnosticCode, 'hold-human-only', JSON.stringify(oaOn));
    assert.equal(oaOn.requestType, 'account-mismatch', JSON.stringify(oaOn));
    assert.match(oaOn.decisionFingerprint, /^[0-9a-f]{8}$/);
    assert.equal(await page.evaluate(() => window.__oaClicks), 0);

    // Dot inline sign-in card under fullAutoApproval: true + autoAuthorizeTakeover: true -> hold-human-only (0 clicks)
    await page.evaluate(() => {
      const conv = document.getElementById('conversation');
      conv.innerHTML = '<article class="message-row self" data-message-id="acct~dot~Msg~u-si"><div class="message-body" data-message-id="acct~dot~Msg~u-si">Login</div></article>'
        + '<div class="inline-signin"><p>Sign in to accounts.google.com</p><button type="button">Sign in</button></div>';
      window.__siClicks = 0;
      conv.querySelector('button').addEventListener('click', () => window.__siClicks++);
    });
    const siOn = await page.evaluate(pageAction, { ...args, mode: 'check', detectTakeover: true, autoAllow: true, autoAuthorizeTakeover: true, fullAutoApproval: true, runId: 'ho-inline-signin' });
    assert.equal(siOn.status, 'busy', JSON.stringify(siOn));
    assert.equal(siOn.diagnosticCode, 'hold-human-only', JSON.stringify(siOn));
    assert.equal(siOn.requestType, 'oauth-or-login', JSON.stringify(siOn));
    assert.ok(siOn.takeoverAssistantToken?.startsWith('card:'), JSON.stringify(siOn));
    assert.equal(await page.evaluate(() => window.__siClicks), 0);
  });

  for (const whiteSpace of ['break-spaces', 'pre-wrap']) {
    await scenario(`.ProseMirror (${whiteSpace}) uses Mode A pre-html batching with exact multiline edge spaces and escaping`, async ({ page, args }) => {
      const text = Array.from({ length: 45 }, (_, i) =>
        `  Step ${i}  <script>bad(${i})</script>&amp;\n\n  tail ${i}  \n`
      ).join('');
      await page.evaluate(ws => {
        const el = document.querySelector('[data-composer-markdown]');
        el.removeAttribute('data-composer-markdown');
        el.classList.add('ProseMirror');
        el.style.whiteSpace = ws;
        el.innerHTML = '<p><br></p>';
        fixture.rich = false;
        const old = el.cloneNode(true);
        el.replaceWith(old);
        const origSend = document.querySelector('button[aria-label="Send"]');
        const send = origSend.cloneNode(true);
        origSend.replaceWith(send);
        old.addEventListener('input', () => {
          fixture.inputs++;
          fixture.rich ||= !!old.querySelector('script, img, b, iframe');
          if (send) send.disabled = !old.innerText.trim();
        });
        send.addEventListener('click', () => {
          fixture.sends++;
          const blocks = new Set(['DIV', 'P']);
          const read = node => {
            if (node.nodeType === Node.TEXT_NODE) return node.data;
            if (node.nodeName === 'BR') return '\n';
            const children = node.childNodes;
            if (children.length === 1 && children[0].nodeName === 'BR' && (node === old || blocks.has(node.nodeName))) return '';
            let out = '';
            for (let i = 0; i < children.length; i++) {
              const boundary = i > 0 && (blocks.has(children[i].nodeName) || blocks.has(children[i - 1].nodeName));
              out += (boundary ? '\n' : '') + read(children[i]);
            }
            return out;
          };
          const sent = read(old);
          fixture.sentTexts.push(sent);
          old.innerHTML = '<p><br></p>';
          send.disabled = true;
          appendMessage(sent, 'acct~dot~Msg~new-' + fixture.sends);
        });
      }, whiteSpace);
      const outcome = await page.evaluate(pageAction, { ...args, prompt: text, persistentDelivery: true, unlimitedReadiness: true, runDeadline: Date.now() + 60_000, runId: 'pm-pre-' + whiteSpace });
      const actual = await page.evaluate(() => fixture);
      const { textChunks, batchedChunks, chunkInputEvents } = outcome.diagnosticProgress.counters;
      assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
      assert.equal(actual.rich, false);
      assert.equal(actual.sends, 1);
      assert.equal(actual.sentTexts[0], text);
      assert.ok(batchedChunks > 1 && batchedChunks === textChunks, JSON.stringify(outcome.diagnosticProgress.counters));
      assert.equal(chunkInputEvents, batchedChunks);
      assert.equal(outcome.diagnosticProgress.observations.batchMode, 'pre-html');
      assert.equal(outcome.diagnosticProgress.observations.batchSkipReason, 'none');
    });
  }

  await scenario('Flat white-space: normal Dot composer uses Mode B br-html batching with literal escaping', async ({ page, args }) => {
    const text = Array.from({ length: 45 }, (_, i) =>
      `Line ${i} <script>bad(${i})</script>& literal\n\nmore ${i}\n`
    ).join('');
    await page.evaluate(() => {
      const el = document.querySelector('[data-composer-markdown]');
      el.style.whiteSpace = 'normal';
      el.innerHTML = '';
      fixture.rich = false;
      fixture.insertHtmlValues = [];
      const native = document.execCommand.bind(document);
      document.execCommand = (method, ui, value) => {
        if (method === 'insertHTML') fixture.insertHtmlValues.push(value);
        return native(method, ui, value);
      };
      el.addEventListener('input', () => { fixture.rich ||= !!el.querySelector('script, img, b, iframe'); });
    });
    const outcome = await page.evaluate(pageAction, { ...args, prompt: text, persistentDelivery: true, unlimitedReadiness: true, runDeadline: Date.now() + 60_000, runId: 'flat-br-html' });
    const actual = await page.evaluate(() => fixture);
    const { textChunks, batchedChunks, chunkInputEvents } = outcome.diagnosticProgress.counters;
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
    assert.equal(actual.rich, false);
    assert.equal(actual.sends, 1);
    assert.equal(actual.sentTexts[0], text);
    assert.ok(batchedChunks > 1 && batchedChunks === textChunks, JSON.stringify(outcome.diagnosticProgress.counters));
    assert.equal(chunkInputEvents, batchedChunks);
    assert.ok(actual.insertHtmlValues.length === batchedChunks && actual.insertHtmlValues.every(v => v.includes('<br>') && !v.includes('\n')));
    assert.ok(actual.insertHtmlValues.some(v => v.includes('&lt;script&gt;') && v.includes('&amp;')));
    assert.equal(outcome.diagnosticProgress.observations.batchMode, 'br-html');
    assert.equal(outcome.diagnosticProgress.observations.batchSkipReason, 'none');
  });

  await scenario('Block-root white-space: normal Dot composer skips batching with block-root', async ({ page, args }) => {
    const text = Array.from({ length: 45 }, (_, i) => `Line ${i} block root text\n`).join('');
    await page.evaluate(() => {
      const el = document.querySelector('[data-composer-markdown]');
      el.style.whiteSpace = 'normal';
      el.innerHTML = '<p><br></p>';
      fixture.insertHtmlCalls = 0;
      const native = document.execCommand.bind(document);
      document.execCommand = (method, ui, value) => {
        if (method === 'insertHTML') fixture.insertHtmlCalls++;
        return native(method, ui, value);
      };
    });
    const outcome = await page.evaluate(pageAction, { ...args, prompt: text, persistentDelivery: true, unlimitedReadiness: true, runDeadline: Date.now() + 60_000, runId: 'block-root-skip' });
    const actual = await page.evaluate(() => fixture);
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
    assert.equal(actual.insertHtmlCalls, 0);
    assert.equal(actual.sends, 1);
    assert.equal(actual.sentTexts[0], text);
    assert.equal(outcome.diagnosticProgress.counters.batchedChunks, 0);
    assert.equal(outcome.diagnosticProgress.observations.batchMode, 'none');
    assert.equal(outcome.diagnosticProgress.observations.batchSkipReason, 'block-root');
  });

  for (const [label, isPm] of [['flat br-html', false], ['.ProseMirror pre-html', true]]) {
    await scenario(`Chunk-1 mismatch-fallback rolls back cleanly to insertText on ${label}`, async ({ page, args }) => {
      const text = Array.from({ length: 70 }, (_, i) => `Probe ${i} alpha beta\n`).join('');
      await page.evaluate(isPm => {
        const el = document.querySelector('[data-composer-markdown]');
        if (isPm) {
          el.removeAttribute('data-composer-markdown');
          el.classList.add('ProseMirror');
          el.style.whiteSpace = 'break-spaces';
          el.innerHTML = '<p><br></p>';
          const origSend = document.querySelector('button[aria-label="Send"]');
          const send = origSend.cloneNode(true);
          origSend.replaceWith(send);
          const fresh = el.cloneNode(true);
          el.replaceWith(fresh);
          fresh.addEventListener('input', () => {
            fixture.inputs++;
            if (send) send.disabled = !fresh.innerText.trim();
          });
          send.addEventListener('click', () => {
            fixture.sends++;
            const blocks = new Set(['DIV', 'P']);
            const read = node => {
              if (node.nodeType === Node.TEXT_NODE) return node.data;
              if (node.nodeName === 'BR') return '\n';
              const children = node.childNodes;
              if (children.length === 1 && children[0].nodeName === 'BR' && (node === fresh || blocks.has(node.nodeName))) return '';
              let out = '';
              for (let i = 0; i < children.length; i++) {
                const boundary = i > 0 && (blocks.has(children[i].nodeName) || blocks.has(children[i - 1].nodeName));
                out += (boundary ? '\n' : '') + read(children[i]);
              }
              return out;
            };
            const sent = read(fresh);
            fixture.sentTexts.push(sent);
            fresh.innerHTML = '<p><br></p>';
            send.disabled = true;
            appendMessage(sent, 'acct~dot~Msg~new-' + fixture.sends);
          });
        } else {
          el.style.whiteSpace = 'normal';
          el.innerHTML = '';
        }
        const active = document.querySelector('[contenteditable="true"]');
        fixture.insertHtmlCalls = 0;
        fixture.deleteCalls = 0;
        const native = document.execCommand.bind(document);
        document.execCommand = (method, ui, value) => {
          if (method === 'delete') fixture.deleteCalls++;
          if (method === 'insertHTML') {
            fixture.insertHtmlCalls++;
            active.textContent = 'corrupted draft';
            active.dispatchEvent(new InputEvent('input', { bubbles: true }));
            return true;
          }
          return native(method, ui, value);
        };
      }, isPm);
      const outcome = await page.evaluate(pageAction, { ...args, prompt: text, persistentDelivery: true, unlimitedReadiness: true, runDeadline: Date.now() + 60_000, runId: 'mismatch-fb-' + (isPm ? 'pm' : 'br') });
      const actual = await page.evaluate(() => fixture);
      assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
      assert.equal(actual.insertHtmlCalls, 1);
      assert.equal(actual.deleteCalls, 1);
      assert.equal(actual.sends, 1);
      assert.equal(actual.sentTexts[0], text);
      assert.equal(outcome.diagnosticProgress.counters.batchedChunks, 0);
      assert.equal(outcome.diagnosticProgress.observations.batchMode, isPm ? 'pre-html' : 'br-html');
      assert.equal(outcome.diagnosticProgress.observations.batchSkipReason, 'mismatch-fallback');
    });
  }

  await scenario('Mode B chunk-1 execCommand rejection falls back to insertText with exec-rejected', async ({ page, args }) => {
    const text = Array.from({ length: 70 }, (_, i) => `Reject ${i} plain line\n`).join('');
    await page.evaluate(() => {
      const el = document.querySelector('[data-composer-markdown]');
      el.style.whiteSpace = 'normal';
      el.innerHTML = '';
      fixture.insertHtmlCalls = 0;
      const native = document.execCommand.bind(document);
      document.execCommand = (method, ui, value) => {
        if (method === 'insertHTML') { fixture.insertHtmlCalls++; return false; }
        return native(method, ui, value);
      };
    });
    const outcome = await page.evaluate(pageAction, { ...args, prompt: text, persistentDelivery: true, unlimitedReadiness: true, runDeadline: Date.now() + 60_000, runId: 'br-exec-rejected' });
    const actual = await page.evaluate(() => fixture);
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
    assert.equal(actual.insertHtmlCalls, 1);
    assert.equal(actual.sends, 1);
    assert.equal(actual.sentTexts[0], text);
    assert.equal(outcome.diagnosticProgress.counters.batchedChunks, 0);
    assert.equal(outcome.diagnosticProgress.observations.batchMode, 'br-html');
    assert.equal(outcome.diagnosticProgress.observations.batchSkipReason, 'exec-rejected');
  });

  await scenario('Unbatched slow-chunk 8-newline cap holds even after fixedOverheadDetected snaps chunkSize to 1000', async ({ page, args }) => {
    const text = 'x'.repeat(960) + '\n'
      + Array.from({ length: 120 }, (_, i) => `L${String(i).padStart(3, '0')}\n`).join('');
    await page.evaluate(() => {
      const el = document.querySelector('[data-composer-markdown]');
      el.style.whiteSpace = 'normal';
      el.innerHTML = '<p><br></p>';
      let now = 0;
      Object.defineProperty(performance, 'now', { configurable: true, value: () => now });
      fixture.textNewlines = [];
      const native = document.execCommand.bind(document);
      document.execCommand = (method, ui, value) => {
        if (method === 'insertText') {
          fixture.textNewlines.push((value.match(/\n/g) || []).length);
          const idx = fixture.textNewlines.length;
          // Chunk 1: slow baseline (2500ms); chunk 2: fixed-overhead spike (5000ms) -> snaps chunkSize=1000
          now += idx === 1 ? 2500 : idx === 2 ? 5000 : 10;
        }
        return native(method, ui, value);
      };
    });
    const outcome = await page.evaluate(pageAction, { ...args, prompt: text, persistentDelivery: true, unlimitedReadiness: true, runDeadline: Date.now() + 60_000, runId: 'slow-nl-cap' });
    const actual = await page.evaluate(() => fixture);
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
    assert.equal(actual.sends, 1);
    assert.equal(actual.sentTexts[0], text);
    assert.ok(outcome.diagnosticProgress.counters.slowChunks >= 2, JSON.stringify(outcome.diagnosticProgress.counters));
    assert.equal(outcome.diagnosticProgress.observations.batchSkipReason, 'block-root');
    assert.ok(actual.textNewlines.length >= 10, JSON.stringify(actual.textNewlines));
    assert.ok(actual.textNewlines.slice(1).every(n => n <= 8), 'every chunk after slowChunks>0 must have <= 8 newlines: ' + JSON.stringify(actual.textNewlines));
  });

  await scenario('serializeDraft performs zero innerText reads on contenteditable=false children and reports nested-ce-false', async ({ page, args }) => {
    const text = Array.from({ length: 65 }, (_, i) => `Row ${i} alpha beta gamma\n`).join('');
    await page.evaluate(() => {
      const el = document.querySelector('[data-composer-markdown]');
      el.innerHTML = 'prefix<span contenteditable="false">immutable-chip</span>suffix';
      window.__ceFalseInnerTextReads = 0;
      const origDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'innerText');
      if (origDesc?.get) {
        Object.defineProperty(HTMLElement.prototype, 'innerText', {
          configurable: true,
          get() {
            if (this.getAttribute?.('contenteditable') === 'false') window.__ceFalseInnerTextReads++;
            return origDesc.get.call(this);
          },
        });
      }
    });
    const outcome = await page.evaluate(pageAction, { ...args, prompt: text, persistentDelivery: true, unlimitedReadiness: true, runDeadline: Date.now() + 15_000, runId: 'ce-false-no-reflow' });
    const ceFalseInnerTextReads = await page.evaluate(() => window.__ceFalseInnerTextReads);
    assert.equal(ceFalseInnerTextReads, 0, 'serializeDraft must not read innerText on contenteditable=false nodes');
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
    assert.equal(outcome.diagnosticProgress.counters.batchedChunks, 0);
    assert.equal(outcome.diagnosticProgress.observations.batchMode, 'none');
    assert.equal(outcome.diagnosticProgress.observations.batchSkipReason, 'nested-ce-false');
  });

  await scenario('File 17: pre-html batched write tolerates post-last-chunk nbsp/trailing-br normalization while rejecting genuine rewrite', async ({ page, args }) => {
    const text = Array.from({ length: 40 }, (_, i) => `Section ${i}: alpha beta gamma\n`).join('');
    await page.evaluate(() => {
      const el = document.querySelector('[data-composer-markdown]');
      el.removeAttribute('data-composer-markdown');
      el.classList.add('ProseMirror');
      el.style.whiteSpace = 'break-spaces';
      el.innerHTML = '<p><br></p>';
      const old = el.cloneNode(true);
      el.replaceWith(old);
      const origSend = document.querySelector('button[aria-label="Send"]');
      const send = origSend.cloneNode(true);
      origSend.replaceWith(send);
      fixture.insertHtmlCount = 0;
      const native = document.execCommand.bind(document);
      let normalized = false;
      document.execCommand = (method, ui, value) => {
        const ok = native(method, ui, value);
        if (method === 'insertHTML') {
          fixture.insertHtmlCount++;
          // Simulate ProseMirror MutationObserver normalizing spaces to nbsp + trailing <br>
          // after chunks complete (before payloadMatches runs).
          if (!normalized && fixture.insertHtmlCount >= 1) {
            queueMicrotask(() => {
              if (!old.isConnected) return;
              const walker = document.createTreeWalker(old, NodeFilter.SHOW_TEXT);
              let node;
              while ((node = walker.nextNode())) {
                node.data = node.data.replace(/ /g, '\u00a0');
              }
            });
          }
          // After the final chunk, also append a trailing <br> to trigger matchesReceipt adoption.
          setTimeout(() => {
            if (!normalized && old.innerText.length >= 1000 && old.isConnected) {
              normalized = true;
              old.append(document.createElement('br'));
            }
          }, 20);
        }
        return ok;
      };
      old.addEventListener('input', () => {
        fixture.inputs++;
        if (send) send.disabled = !old.innerText.trim();
      });
      send.addEventListener('click', () => {
        fixture.sends++;
        const sent = old.innerText;
        fixture.sentTexts.push(sent);
        old.innerHTML = '<p><br></p>';
        send.disabled = true;
        appendMessage(sent, 'acct~dot~Msg~new-' + fixture.sends);
      });
    });
    const outcome = await page.evaluate(pageAction, { ...args, prompt: text, persistentDelivery: true, unlimitedReadiness: true, runDeadline: Date.now() + 60_000, runId: 'file17-nbsp-br' });
    const actual = await page.evaluate(() => fixture);
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
    assert.equal(actual.sends, 1);
    assert.notEqual(outcome.diagnosticCode, 'chunk-mismatch');
    assert.equal(outcome.diagnosticProgress.observations.batchMode, 'pre-html');
    assert.ok(outcome.diagnosticProgress.counters.batchedChunks >= 1);
  });

  await scenario('File 17: post-last-chunk unexpected replacement rewrite still yields chunk-mismatch with zero sends and skips slow clearOwnDraft', async ({ page, args }) => {
    const text = Array.from({ length: 40 }, (_, i) => `Verify ${i}: keep original text\n`).join('');
    await page.evaluate(() => {
      const el = document.querySelector('[data-composer-markdown]');
      el.removeAttribute('data-composer-markdown');
      el.classList.add('ProseMirror');
      el.style.whiteSpace = 'break-spaces';
      el.innerHTML = '<p><br></p>';
      const old = el.cloneNode(true);
      el.replaceWith(old);
      const origSend = document.querySelector('button[aria-label="Send"]');
      const send = origSend.cloneNode(true);
      origSend.replaceWith(send);
      let now = 0;
      Object.defineProperty(performance, 'now', { configurable: true, value: () => now });
      fixture.deleteCalls = 0;
      fixture.insertHtmlCount = 0;
      const native = document.execCommand.bind(document);
      document.execCommand = (method, ui, value) => {
        if (method === 'delete') fixture.deleteCalls++;
        const ok = native(method, ui, value);
        if (method === 'insertHTML') {
          fixture.insertHtmlCount++;
          now += 800; // >= 1500ms total across 2 chunks while keeping maxDomWriteMs < 2000
          if (old.innerText.length >= 1000) {
            setTimeout(() => {
              old.textContent = 'unexpected replacement';
            }, 30);
          }
        }
        return ok;
      };
      old.addEventListener('input', () => {
        if (send) send.disabled = !old.innerText.trim();
      });
      send.addEventListener('click', () => { fixture.sends++; });
    });
    const outcome = await page.evaluate(pageAction, { ...args, prompt: text, persistentDelivery: true, unlimitedReadiness: true, runDeadline: Date.now() + 60_000, runId: 'file17-genuine-rewrite' });
    const actual = await page.evaluate(() => fixture);
    assert.equal(outcome.status, 'blocked', JSON.stringify(outcome));
    assert.equal(outcome.diagnosticCode, 'chunk-mismatch');
    assert.equal(actual.sends, 0);
    assert.equal(actual.deleteCalls, 0, 'clearOwnDraft must skip expensive delete on chunkMismatch when domWriteMs >= 1500');
  });

  await scenario('File 16: ProseMirror with decorative empty contenteditable=false nodes still uses pre-html batching', async ({ page, args }) => {
    const text = Array.from({ length: 40 }, (_, i) => `PM line ${i}: decorative separator ok\n`).join('');
    await page.evaluate(() => {
      const el = document.querySelector('[data-composer-markdown]');
      el.removeAttribute('data-composer-markdown');
      el.classList.add('ProseMirror');
      el.style.whiteSpace = 'break-spaces';
      el.innerHTML = '<p><img class="ProseMirror-separator" contenteditable="false"><span class="ProseMirror-widget" contenteditable="false"></span><br></p>';
      const old = el.cloneNode(true);
      el.replaceWith(old);
      const origSend = document.querySelector('button[aria-label="Send"]');
      const send = origSend.cloneNode(true);
      origSend.replaceWith(send);
      old.addEventListener('input', () => {
        if (send) send.disabled = !old.innerText.trim();
      });
      send.addEventListener('click', () => {
        fixture.sends++;
        const sent = old.innerText;
        fixture.sentTexts.push(sent);
        old.innerHTML = '<p><br></p>';
        send.disabled = true;
        appendMessage(sent, 'acct~dot~Msg~new-' + fixture.sends);
      });
    });
    const outcome = await page.evaluate(pageAction, { ...args, prompt: text, persistentDelivery: true, unlimitedReadiness: true, runDeadline: Date.now() + 60_000, runId: 'file16-decorative-ce' });
    const actual = await page.evaluate(() => fixture);
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
    assert.equal(actual.sends, 1);
    assert.equal(outcome.diagnosticProgress.observations.batchMode, 'pre-html');
    assert.equal(outcome.diagnosticProgress.observations.batchSkipReason, 'none');
    assert.ok(outcome.diagnosticProgress.counters.batchedChunks >= 1);
  });

  await scenario('Unbatched slow-write wall-clock circuit breaker stops at composer-slow-write', async ({ page, args }) => {
    const text = Array.from({ length: 120 }, (_, i) => `Slow ${i}: ` + 'x'.repeat(80) + '\n').join('');
    await page.evaluate(() => {
      const el = document.querySelector('[data-composer-markdown]');
      el.style.whiteSpace = 'normal';
      el.innerHTML = '<p><br></p>';
      let now = 0;
      Object.defineProperty(performance, 'now', { configurable: true, value: () => now });
      fixture.insertTextCalls = 0;
      const native = document.execCommand.bind(document);
      document.execCommand = (method, ui, value) => {
        if (method === 'insertText') {
          fixture.insertTextCalls++;
          now += 16_000;
        }
        return native(method, ui, value);
      };
    });
    const outcome = await page.evaluate(pageAction, { ...args, prompt: text, persistentDelivery: true, unlimitedReadiness: true, runDeadline: Date.now() + 600_000, runId: 'slow-wall-clock-cb' });
    const actual = await page.evaluate(() => fixture);
    assert.equal(outcome.status, 'blocked', JSON.stringify(outcome));
    assert.equal(outcome.diagnosticCode, 'composer-slow-write');
    assert.equal(actual.sends, 0);
    assert.equal(actual.insertTextCalls, 4);
  });

  await scenario('waitCancelled returns cancelled when disallowed and blocked when deadline expires (never commit-error)', async ({ page, args }) => {
    for (const mode of ['disallowed', 'expired']) {
      await page.evaluate(m => {
        const authorize = chrome.runtime.sendMessage;
        chrome.runtime.sendMessage = async message => {
          if (message.type === 'WAIT_RUN') {
            return m === 'disallowed'
              ? { ok: true, allowed: false }
              : { ok: true, allowed: true, runDeadline: 1 };
          }
          return authorize(message);
        };
      }, mode);
      const outcome = await page.evaluate(pageAction, {
        ...args,
        prompt: 'wait cancelled check ' + mode,
        extensionClock: true,
        persistentDelivery: true,
        unlimitedReadiness: true,
        runDeadline: Date.now() + 60_000,
        runId: 'wait-cancel-' + mode,
      });
      if (mode === 'disallowed') {
        assert.equal(outcome.status, 'cancelled', JSON.stringify(outcome));
      } else {
        assert.equal(outcome.status, 'blocked', JSON.stringify(outcome));
        assert.equal(outcome.diagnosticCode, 'wait-deadline-expired');
      }
      assert.notEqual(outcome.status, 'error');
      assert.notEqual(outcome.diagnosticCode, 'commit-error');
    }
  });

  await scenario('Global caches stay bounded and settled invocations release metrics and prune after 60s', async ({ page, args }) => {
    await page.evaluate(() => {
      chrome.runtime.onMessage = { addListener() {}, removeListener() {} };
      // Seed stale settled invocation (> 60s old) and verify pruning even when size < 8.
      globalThis.__agentContinuePageInvocationsV1 = new Map([
        ['stale-token', { runId: 'old-run', state: 'settled', settledAt: Date.now() - 61_000, result: { status: 'sent' } }],
      ]);
      // Seed > 64 tracked card WeakRefs and > 128 decision fingerprints.
      const tracked = (globalThis.__agentContinueTrackedCardNodes = new Set());
      for (let i = 0; i < 40; i++) {
        const el = document.createElement('div');
        el.textContent = 'Synthetic tracked card ' + i;
        document.querySelector('#conversation').append(el);
        tracked.add(new WeakRef(el));
      }
      const fps = (globalThis.__agentContinueDecisionFingerprints = new Set());
      for (let i = 0; i < 150; i++) fps.add('fp-' + i);
      // Add one interactive decision card so the decision click path runs FIFO eviction.
      const card = document.createElement('div');
      card.setAttribute('data-message-author-role', 'assistant');
      card.innerHTML = '<p>Which option should I pick?</p><button type="button">Use local fallback</button><button type="button">Wait for me</button>';
      document.querySelector('#conversation').append(card);
    });
    const outcome = await page.evaluate(pageAction, {
      ...args,
      prompt: 'bounded globals check',
      resultToken: 'fresh-token',
      autoAuthorizeTakeover: true,
      decisionPolicy: { enabled: true, allowLocalFallback: true, allowContinueInvestigation: true, allowContinueDev: true, releasePolicy: 'ask', blockOtherAccountSubmit: true },
      runDeadline: Date.now() + 60_000,
      runId: 'bounded-globals-run',
    });
    const stats = await page.evaluate(() => {
      const inv = globalThis.__agentContinuePageInvocationsV1;
      const fresh = inv.get('fresh-token');
      const tracked = globalThis.__agentContinueTrackedCardNodes;
      return {
        hasStale: inv.has('stale-token'),
        freshSettled: fresh?.state === 'settled',
        freshHasSettledAt: Number.isFinite(fresh?.settledAt),
        freshHasMetrics: 'metrics' in (fresh || {}),
        freshHasDeadline: 'grantedDeadline' in (fresh || {}),
        trackedSize: tracked.size,
        trackedAllWeakRefs: [...tracked].every(item => item instanceof WeakRef),
        fpSize: globalThis.__agentContinueDecisionFingerprints.size,
      };
    });
    assert.ok(outcome && outcome.status, JSON.stringify(outcome));
    assert.equal(stats.hasStale, false, 'settled entries older than 60s must be pruned unconditionally');
    assert.equal(stats.freshSettled, true);
    assert.equal(stats.freshHasSettledAt, true);
    assert.equal(stats.freshHasMetrics, false);
    assert.equal(stats.freshHasDeadline, false);
    assert.ok(stats.trackedSize <= 32, 'trackedDotCardNodes must be capped at 32, got ' + stats.trackedSize);
    assert.equal(stats.trackedAllWeakRefs, true);
    // If the decision card clicked, fps were trimmed to <= 64 (<= 128). Otherwise assert cap contract on set.
    if (outcome.diagnosticCode === 'decision-policy-acted') {
      assert.ok(stats.fpSize <= 64, 'decision fingerprints must be FIFO capped, got ' + stats.fpSize);
    }
  });

  await scenario('Test C: Large pre-html (>4000 chars, <1500ms domWriteMs, 0 slowChunks) skips clearOwnDraft on chunkMismatch', async ({ page, args }) => {
    const text = Array.from({ length: 120 }, (_, i) => `Row ${i}: ` + 'x'.repeat(40)).join('\n');
    assert.ok(text.length > 4000);
    await page.evaluate(() => {
      fixture.deleteCalls = 0;
      const el = document.querySelector('[data-composer-markdown]');
      el.innerHTML = '<p><br></p>';
      let corrupted = false;
      const native = document.execCommand.bind(document);
      document.execCommand = (method, ui, value) => {
        if (method === 'delete') fixture.deleteCalls++;
        if (method === 'insertHTML' && !corrupted) {
          corrupted = true;
          const ok = native(method, ui, value);
          el.textContent = 'UNEXPECTED_POST_WRITE_CORRUPTION';
          return ok;
        }
        return native(method, ui, value);
      };
    });
    const outcome = await page.evaluate(pageAction, { ...args, prompt: text, persistentDelivery: true, unlimitedReadiness: true, runDeadline: Date.now() + 60_000, runId: 'test-c-large-skip-clear' });
    const actual = await page.evaluate(() => fixture);
    assert.equal(outcome.status, 'blocked', JSON.stringify(outcome));
    assert.equal(outcome.diagnosticCode, 'chunk-mismatch');
    assert.equal(outcome.diagnosticProgress.counters.slowChunks || 0, 0);
    assert.ok((outcome.diagnosticProgress.timings.domWriteMs || 0) < 1500);
    assert.equal(actual.sends, 0);
    assert.equal(actual.deleteCalls, 0, 'large draft chunkMismatch must skip clearOwnDraft delete');
  });

  await scenario('Test D: Long pre-html with Markdown links rendered without raw URLs succeeds via matchesReceipt stripped-core matching', async ({ page, args }) => {
    const text = [
      'Synthetic multi-link continuation report for testing receipt matching:',
      ...Array.from({ length: 12 }, (_, i) => `Step ${i + 1}: Read [Architecture Guide ${i + 1}](https://example.com/docs/architecture-overview-section-${i + 1}) and verify every assertion carefully.`),
    ].join('\n');
    assert.ok(text.length > 1000);
    await page.evaluate(() => {
      const send = document.querySelector('button[aria-label="Send"]');
      const old = document.querySelector('[data-composer-markdown]');
      old.innerHTML = '<p><br></p>';
      const clone = send.cloneNode(true);
      send.replaceWith(clone);
      old.addEventListener('input', () => { clone.disabled = !old.innerText.trim(); });
      clone.addEventListener('click', () => {
        fixture.sends++;
        const raw = old.innerText;
        fixture.sentTexts.push(raw);
        old.innerHTML = '<p><br></p>';
        clone.disabled = true;
        // Simulate Dot rendering Markdown links as anchor text without raw URLs.
        const rendered = raw.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
        appendMessage(rendered, 'acct~dot~Msg~new-' + fixture.sends);
      });
    });
    const outcome = await page.evaluate(pageAction, { ...args, prompt: text, persistentDelivery: true, unlimitedReadiness: true, runDeadline: Date.now() + 60_000, runId: 'test-d-markdown-links' });
    const actual = await page.evaluate(() => fixture);
    assert.equal(outcome.status, 'sent', JSON.stringify(outcome));
    assert.equal(actual.sends, 1);

    // Genuine replacement receipt must still be rejected.
    await page.evaluate(() => {
      fixture.sends = 0;
      const send = document.querySelector('button[aria-label="Send"]');
      const old = document.querySelector('[data-composer-markdown]');
      old.innerHTML = '<p><br></p>';
      const clone = send.cloneNode(true);
      send.replaceWith(clone);
      old.addEventListener('input', () => { clone.disabled = !old.innerText.trim(); });
      clone.addEventListener('click', () => {
        fixture.sends++;
        old.innerHTML = '<p><br></p>';
        clone.disabled = true;
        appendMessage('unexpected replacement', 'acct~dot~Msg~new-bad-' + fixture.sends);
      });
    });
    const bad = await page.evaluate(pageAction, { ...args, prompt: text, persistentDelivery: true, unlimitedReadiness: true, runDeadline: Date.now() + 8_000, runId: 'test-d-bad-receipt' });
    assert.notEqual(bad.status, 'sent', 'unexpected replacement receipt must never pass');

    // Short Markdown links must never falsely match unrelated 25+ char receipts.
    let shortIdx = 0;
    for (const [shortPrompt, unrelatedReceipt] of [
      ['[a](https://example.com/foo)', 'This is a completely unrelated 25 char message'],
      ['[ok](https://example.com/1)', 'Please do not click ok on the warning dialog'],
      ['[Guide](https://example.com/foo)', 'Please read the Guide on deployment right now'],
    ]) {
      const idx = ++shortIdx;
      await page.evaluate(({ receipt, idx }) => {
        fixture.sends = 0;
        const send = document.querySelector('button[aria-label="Send"]');
        const old = document.querySelector('[data-composer-markdown]');
        old.innerHTML = '<p><br></p>';
        const clone = send.cloneNode(true);
        send.replaceWith(clone);
        old.addEventListener('input', () => { clone.disabled = !old.innerText.trim(); });
        clone.addEventListener('click', () => {
          fixture.sends++;
          old.innerHTML = '<p><br></p>';
          clone.disabled = true;
          appendMessage(receipt, 'acct~dot~Msg~new-short-' + idx + '-' + fixture.sends);
        });
      }, { receipt: unrelatedReceipt, idx });
      const shortBad = await page.evaluate(pageAction, { ...args, prompt: shortPrompt, persistentDelivery: true, unlimitedReadiness: true, runDeadline: Date.now() + 8_000, runId: 'test-d-short-' + idx });
      assert.equal(shortBad.status, 'unknown', `short link ${shortPrompt} must reject unrelated receipt`);
      assert.equal(shortBad.diagnosticCode, 'receipt-mismatch');
    }
  });

  await scenario('Test E: pre-html transiently cleared to empty recovers via refill (fillCalls === 2); non-empty replacement yields chunk-mismatch with 0 sends', async ({ page, args }) => {
    const text = Array.from({ length: 30 }, (_, i) => `Transient clear line ${i}: ` + 'a'.repeat(24)).join('\n');
    assert.ok(text.length > 1000);
    await page.evaluate(() => {
      fixture.fillCalls = 0;
      const el = document.querySelector('[data-composer-markdown]');
      el.innerHTML = '<p><br></p>';
      const native = document.execCommand.bind(document);
      let cleared = false;
      document.execCommand = (method, ui, value) => {
        if (method === 'insertHTML') {
          fixture.fillCalls++;
          const ok = native(method, ui, value);
          // On the final chunk of fill #1 (when full text is inserted), schedule a 0ms macrotask
          // clear so sync readChunkDraft() and microtask snapshotDraft() finish first, while
          // payloadMatches() after await wait(180) deterministically sees emptyNow.
          if (!cleared && el.textContent.includes('Transient clear line 29:')) {
            cleared = true;
            setTimeout(() => { el.innerHTML = ''; }, 0);
          }
          return ok;
        }
        return native(method, ui, value);
      };
    });
    const recovered = await page.evaluate(pageAction, { ...args, prompt: text, persistentDelivery: true, unlimitedReadiness: true, runDeadline: Date.now() + 60_000, runId: 'test-e-empty-recover' });
    const recoveredState = await page.evaluate(() => fixture);
    assert.equal(recovered.status, 'sent', JSON.stringify(recovered));
    assert.equal(recoveredState.sends, 1);
    assert.equal(recovered.diagnosticProgress.counters.fillCalls, 2);

    // Non-empty replacement must still throw chunk-mismatch with 0 sends.
    await page.evaluate(() => {
      fixture.sends = 0;
      fixture.fillCalls = 0;
      const el = document.querySelector('[data-composer-markdown]');
      el.innerHTML = '<p><br></p>';
      const native = document.execCommand.bind(document);
      let replaced = false;
      document.execCommand = (method, ui, value) => {
        if (method === 'insertHTML') {
          fixture.fillCalls++;
          const ok = native(method, ui, value);
          if (!replaced && el.textContent.includes('Transient clear line 29:')) {
            replaced = true;
            setTimeout(() => { el.innerHTML = 'NON_EMPTY_REPLACEMENT_TEXT'; }, 0);
          }
          return ok;
        }
        return native(method, ui, value);
      };
    });
    const mismatched = await page.evaluate(pageAction, { ...args, prompt: text, persistentDelivery: true, unlimitedReadiness: true, runDeadline: Date.now() + 60_000, runId: 'test-e-nonempty-mismatch' });
    const mismatchedState = await page.evaluate(() => fixture);
    assert.equal(mismatched.status, 'blocked', JSON.stringify(mismatched));
    assert.equal(mismatched.diagnosticCode, 'chunk-mismatch');
    assert.equal(mismatchedState.sends, 0);
  });

  await scenario('v6.1.0: serializeDraft preserves whitespace-only <p>   </p> and matches Allow your dot / anchored MCP approvals', async ({ page, args }) => {
    // 1. Whitespace-only <p>   </p> must NOT collapse to empty string (so pre-html probe fallback sees non-empty draft)
    const text = Array.from({ length: 30 }, (_, i) => `Space check line ${i}: keep whitespace\n`).join('');
    await page.evaluate(() => {
      const el = document.querySelector('[data-composer-markdown]');
      el.removeAttribute('data-composer-markdown');
      el.classList.add('ProseMirror');
      el.style.whiteSpace = 'break-spaces';
      el.innerHTML = '<p>   </p>';
      const old = el.cloneNode(true);
      el.replaceWith(old);
      const origSend = document.querySelector('button[aria-label="Send"]');
      const send = origSend.cloneNode(true);
      origSend.replaceWith(send);
      old.addEventListener('input', () => {
        if (send) send.disabled = !old.innerText.trim();
      });
      send.addEventListener('click', () => {
        fixture.sends++;
        const sent = old.innerText;
        fixture.sentTexts.push(sent);
        old.innerHTML = '<p><br></p>';
        send.disabled = true;
        appendMessage(sent, 'acct~dot~Msg~ws-' + fixture.sends);
      });
    });
    const wsOutcome = await page.evaluate(pageAction, { ...args, prompt: text, persistentDelivery: true, unlimitedReadiness: true, runDeadline: Date.now() + 30_000, runId: 'v610-ws-preserve' });
    assert.equal(wsOutcome.status, 'sent', JSON.stringify(wsOutcome));
    assert.equal(wsOutcome.diagnosticProgress.observations.batchMode, 'none', 'whitespace-only <p>   </p> must not be collapsed to empty string');

    // 2. "Allow your dot to ..." and Chinese "允许你的 dot ..." and anchored MCP clause auto-allow; bare "using MCP" does not
    for (const [label, copyText, expectAllow] of [
      ['en-your-dot', 'Allow your dot to run desktop command?', true],
      ['zh-your-dot', '是否允许你的 dot 调用本地工具？', true],
      ['anchored-mcp', 'Confirm running desktop_click using Agent Continue Windows MCP', true],
      ['bare-mcp-non-approval', 'I finished using Agent Continue Windows MCP in the background.', false],
    ]) {
      await page.evaluate(({ copyText }) => {
        document.querySelectorAll('.v610-test-modal').forEach(n => n.remove());
        window.__v610Clicked = [];
        const dlg = document.createElement('div');
        dlg.className = 'v610-test-modal';
        dlg.setAttribute('role', 'dialog');
        dlg.setAttribute('aria-modal', 'true');
        dlg.innerHTML = `<p>${copyText}</p><button type="button">Always allow</button><button type="button">Deny</button>`;
        dlg.querySelectorAll('button').forEach(b => b.addEventListener('click', () => window.__v610Clicked.push(b.textContent)));
        document.body.appendChild(dlg);
      }, { copyText });
      const res = await page.evaluate(pageAction, { ...args, mode: 'check', autoAllow: true, runId: 'v610-' + label });
      const clicked = await page.evaluate(() => window.__v610Clicked);
      if (expectAllow) {
        assert.equal(res.diagnosticCode, 'auto-allowed-prompt', `${label}: ${JSON.stringify(res)}`);
        assert.deepEqual(clicked, ['Always allow'], label);
      } else {
        assert.notEqual(res.diagnosticCode, 'auto-allowed-prompt', `${label} bare MCP prose must not auto-click`);
        assert.deepEqual(clicked, [], label);
      }
    }
  });

  await scenario('v6.1.0: ChatGPT multi-composer disambiguation, keyless React remount immunity, mismatchStreak >= 3, ordinary option cards, and waitForIdle streaming guard', async () => {
    const ctx = await browser.newContext();
    const chatUrl = 'https://chatgpt.com/c/v610-resilience';
    try {
      await ctx.route('**/*', route => route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<!doctype html><html><head><style>[contenteditable]{min-height:40px;white-space:pre-wrap;}</style></head><body>
          <main id="chat"></main>
          <form data-chatgpt-composer>
            <div id="prompt-textarea" class="ProseMirror" contenteditable="true" role="textbox"><p><br></p></div>
            <button type="button" data-testid="send-button" disabled>Send</button>
          </form>
        </body></html>`,
      }));
      const cpage = await ctx.newPage();
      await cpage.goto(chatUrl);
      await cpage.evaluate(() => {
        window.chrome = { runtime: { sendMessage: async m => m.type === 'CHECK_RUN' ? { ok: true, allowed: true, runDeadline: Date.now() + 30_000 } : { ok: true } } };
        const chat = document.getElementById('chat');
        for (let i = 1; i <= 28; i++) {
          const art = document.createElement('article');
          art.setAttribute('data-turn', 'user');
          const inner = document.createElement('div');
          inner.setAttribute('data-message-author-role', 'user');
          inner.textContent = `Historical user turn ${i}`;
          art.appendChild(inner);
          chat.appendChild(art);
        }
        // Add an inline turn editor inside an article[data-turn="user"] to test multi-composer disambiguation
        const inlineEditor = document.createElement('div');
        inlineEditor.className = 'ProseMirror';
        inlineEditor.setAttribute('contenteditable', 'true');
        inlineEditor.textContent = 'inline edit draft';
        chat.firstElementChild.appendChild(inlineEditor);

        const editor = document.getElementById('prompt-textarea');
        const send = document.querySelector('[data-testid="send-button"]');
        editor.addEventListener('input', () => { send.disabled = !editor.innerText.trim(); });
        window.__mode = 'remount-then-deliver';
        window.__sends = 0;
        send.addEventListener('click', () => {
          window.__sends++;
          const txt = editor.innerText.trim();
          editor.innerHTML = '<p><br></p>';
          send.disabled = true;
          if (window.__mode === 'remount-then-deliver') {
            // Replace the 28th user turn with a brand new keyless DOM node holding the prior text
            const lastArt = chat.querySelectorAll('article[data-turn="user"]')[27];
            const remounted = document.createElement('article');
            remounted.setAttribute('data-turn', 'user');
            const inner = document.createElement('div');
            inner.setAttribute('data-message-author-role', 'user');
            inner.textContent = 'Historical user turn 28';
            remounted.appendChild(inner);
            lastArt.replaceWith(remounted);
            // Deliver real 29th user turn 750ms later
            setTimeout(() => {
              const nextArt = document.createElement('article');
              nextArt.setAttribute('data-turn', 'user');
              const nextInner = document.createElement('div');
              nextInner.setAttribute('data-message-author-role', 'user');
              nextInner.textContent = txt;
              nextArt.appendChild(nextInner);
              chat.appendChild(nextArt);
            }, 750);
          } else if (window.__mode === 'transient-2-check-mismatch') {
            const art = document.createElement('article');
            art.setAttribute('data-turn', 'user');
            art.textContent = 'TRANSIENT_HYDRATION_TEXT';
            chat.appendChild(art);
            setTimeout(() => { art.textContent = txt; }, 220);
          } else if (window.__mode === 'sustained-mismatch') {
            const art = document.createElement('article');
            art.setAttribute('data-turn', 'user');
            art.textContent = 'PERMANENT_WRONG_MESSAGE';
            chat.appendChild(art);
          }
        });
      });

      const base = { expectedUrl: chatUrl, mode: 'send', sendMethod: 'button', stopMarkers: [], runDeadline: Date.now() + 15_000 };
      // 1. Multi-composer + >24 turns keyless React remount of turn 28 -> must confirm sent cleanly
      const remountRes = await cpage.evaluate(pageAction, { ...base, prompt: 'New v610 message after remount', runId: 'cg-remount' });
      assert.equal(remountRes.status, 'sent', JSON.stringify(remountRes));
      assert.equal(await cpage.evaluate(() => window.__sends), 1);

      // 2. Transient 1-2 check hydration mismatch (< 3 consecutive checks) -> must recover and confirm sent
      await cpage.evaluate(() => { window.__mode = 'transient-2-check-mismatch'; });
      const transientRes = await cpage.evaluate(pageAction, { ...base, prompt: 'Transient recovery prompt', runId: 'cg-transient' });
      assert.equal(transientRes.status, 'sent', JSON.stringify(transientRes));

      // 3. Sustained 3+ consecutive checks of genuine new mismatch turn -> must emit receipt-mismatch
      await cpage.evaluate(() => { window.__mode = 'sustained-mismatch'; });
      const sustainedRes = await cpage.evaluate(pageAction, { ...base, prompt: 'Expected prompt that mismatched', runId: 'cg-sustained' });
      assert.equal(sustainedRes.status, 'unknown', JSON.stringify(sustainedRes));
      assert.equal(sustainedRes.diagnosticCode, 'receipt-mismatch');

      // 4. Ordinary ChatGPT standalone sibling option card after lastUserTurn (no assistant turn) works with decisionPolicy
      await cpage.evaluate(() => {
        window.__optClicks = [];
        const card = document.createElement('div');
        card.id = 'standalone-decision-card';
        card.innerHTML = '<p>How would you like me to proceed?</p>'
          + '<button type="button" id="opt-local">Use local fallback</button>'
          + '<button type="button" id="opt-wait">Wait for now</button>';
        card.querySelectorAll('button').forEach(b => b.addEventListener('click', () => window.__optClicks.push(b.id)));
        document.getElementById('chat').appendChild(card);
      });
      const decRes = await cpage.evaluate(pageAction, {
        expectedUrl: chatUrl, mode: 'check', sendMethod: 'auto', stopMarkers: [], runId: 'cg-decision',
        runDeadline: Date.now() + 10_000,
        decisionPolicy: { enabled: true, allowLocalFallback: true, allowContinueInvestigation: false, allowContinueDev: false, releasePolicy: 'ask', blockOtherAccountSubmit: true },
      });
      assert.equal(decRes.status, 'busy', JSON.stringify(decRes));
      assert.equal(decRes.diagnosticCode, 'decision-policy-acted');
      assert.deepEqual(await cpage.evaluate(() => window.__optClicks), ['opt-local']);

      // 5. decision-selected follow-up with waitForIdle: true must NOT interrupt active streaming on ChatGPT
      await cpage.evaluate(() => {
        document.getElementById('standalone-decision-card')?.remove();
        const stopBtn = document.createElement('button');
        stopBtn.setAttribute('data-testid', 'stop-button');
        stopBtn.textContent = 'Stop';
        document.querySelector('form[data-chatgpt-composer]').appendChild(stopBtn);
      });
      const busyFollowUp = await cpage.evaluate(pageAction, {
        expectedUrl: chatUrl, mode: 'send', isTakeoverReply: true, waitForIdle: true, prompt: 'Continue',
        sendMethod: 'auto', stopMarkers: [], runId: 'cg-wait-idle', runDeadline: Date.now() + 10_000,
      });
      assert.equal(busyFollowUp.status, 'busy', JSON.stringify(busyFollowUp));
      assert.equal(busyFollowUp.diagnosticCode, 'agent-busy');

      // 6. Sole visible overlay editor refusal when primary composer is hidden (never emits multiple-composers)
      await cpage.evaluate(() => {
        document.querySelector('[data-testid="stop-button"]')?.remove();
        document.querySelectorAll('.ProseMirror').forEach(el => { el.style.display = 'none'; });
        const dlg = document.createElement('div');
        dlg.setAttribute('role', 'dialog');
        dlg.innerHTML = '<div class="ProseMirror" contenteditable="true">overlay only</div>';
        document.body.appendChild(dlg);
      });
      const overlayOnlyRes = await cpage.evaluate(pageAction, {
        expectedUrl: chatUrl, mode: 'check', sendMethod: 'auto', stopMarkers: [], runId: 'cg-overlay-only', runDeadline: Date.now() + 10_000,
      });
      assert.equal(overlayOnlyRes.status, 'blocked', JSON.stringify(overlayOnlyRes));
      assert.equal(overlayOnlyRes.diagnosticCode, 'composer-unavailable');
      assert.equal(overlayOnlyRes.evidenceFlags?.includes('multiple-composers'), false);
    } finally {
      await ctx.close();
    }
  });
} finally { await browser.close(); }
console.log(`RESULT ${passed}/${passed + failed} Dot adapter scenarios passed`);
process.exitCode = failed ? 1 : 0;
