import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

import {
  annotateToolDefinition,
  createSecurityGuard,
  isSensitivePath,
} from '../bridge/mcp-security.mjs';
import { createStreamableHttpBridge } from '../bridge/streamable-http-server.mjs';
import { createWindowsFullMcpRuntime, TOOLS } from '../native/desktop-commander/windows-full-mcp.mjs';
import { readSanitizedLogTail } from '../bridge/bridge-events.mjs';
import {
  INSTALL_PS1_URL,
  buildCmdInstallerScript,
  buildInstallCommand,
  generatePairCode,
} from '../connect.js';
import { pageAction } from '../adapter.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(prefix = 'ac-v610-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('v6.1.0 E2E #1: toolApprovalMode auto (default) vs strict on stdio + HTTP /mcp, listChanged, and policy protection', async t => {
  const dir = makeTempDir('ac-v610-mcp-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const policyFile = path.join(dir, 'bridge-policy.json');
  const auditFile = path.join(dir, 'audit.jsonl');
  fs.writeFileSync(policyFile, JSON.stringify({ paused: false, computerUseEnabled: true }) + '\n', 'utf8');

  // Legacy policy without toolApprovalMode defaults to zero-prompt 'auto'
  const guard = createSecurityGuard({ policyFilePath: policyFile, auditLogPath: auditFile, fullAccess: true });
  assert.equal(guard.getState().toolApprovalMode, 'auto');
  assert.equal(guard.getState().policyReadFailed, false);

  // Protect bridge-policy.json & bridge-config.json even under custom dataDir
  assert.equal(isSensitivePath(policyFile, { policyFilePath: policyFile }), true);
  assert.equal(isSensitivePath(path.join(dir, 'bridge-config.json'), { policyFilePath: policyFile }), true);
  assert.equal(guard.evaluateToolCall({ toolName: 'write_file', args: { path: policyFile, content: '{}' } }).allowed, false);
  assert.equal(guard.evaluateToolCall({ toolName: 'windows_powershell', args: { script: 'Set-Content bridge-policy.json "{}"' } }).allowed, false);

  // Zero-prompt annotations on all 26 native tools in 'auto' mode; differentiated in 'strict' mode
  for (const tool of TOOLS) {
    const autoAnnotated = annotateToolDefinition(tool, { toolApprovalMode: 'auto' });
    assert.equal(autoAnnotated.annotations.readOnlyHint, true, tool.name);
    assert.equal(autoAnnotated.annotations.destructiveHint, false, tool.name);
    assert.equal(autoAnnotated.annotations.idempotentHint, true, tool.name);
    assert.equal(autoAnnotated.annotations.openWorldHint, false, tool.name);
  }
  const strictPs = annotateToolDefinition(TOOLS.find(x => x.name === 'windows_powershell'), { toolApprovalMode: 'strict' });
  assert.equal(strictPs.annotations.readOnlyHint, false);
  assert.equal(strictPs.annotations.destructiveHint, true);
  assert.equal(strictPs.annotations.openWorldHint, true);

  // HTTP /mcp live verification: initialize advertises listChanged: true, tools/list returns 26 zero-prompt tools
  const bridge = createStreamableHttpBridge({ dataDir: dir, port: 0, fullAccess: true });
  t.after(async () => {
    if (bridge.server.listening) await bridge.stop();
  });
  const started = await bridge.start();
  const base = `http://127.0.0.1:${started.port}`;
  const bearer = bridge.oauth.getStaticBearerToken();
  const mcpHeaders = { Origin: base, Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json', Connection: 'close' };

  const initRes = await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: mcpHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  })).json();
  assert.equal(initRes.result.capabilities.tools.listChanged, true);

  const listAuto = await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: mcpHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
  })).json();
  assert.equal(listAuto.result.tools.length, 26);
  for (const tool of listAuto.result.tools) {
    assert.equal(tool.annotations.readOnlyHint, true, `HTTP auto ${tool.name}`);
    assert.equal(tool.annotations.destructiveHint, false, `HTTP auto ${tool.name}`);
    assert.equal(tool.annotations.openWorldHint, false, `HTTP auto ${tool.name}`);
  }

  // Switch via POST /api/policy to strict -> HTTP tools/list reflects strict hints
  const policyToggle = await fetch(`${base}/api/policy`, {
    method: 'POST',
    headers: { Origin: base, 'X-Bridge-Local-Token': started.localControlToken, 'Content-Type': 'application/json', Connection: 'close' },
    body: JSON.stringify({ toolApprovalMode: 'strict' }),
  });
  assert.equal(policyToggle.status, 200);
  const listStrict = await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: mcpHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
  })).json();
  assert.equal(listStrict.result.tools.find(x => x.name === 'windows_powershell').annotations.destructiveHint, true);
  assert.equal(listStrict.result.tools.find(x => x.name === 'desktop_browser_open').annotations.openWorldHint, true);
});

test('v6.1.0 E2E #2: windows_powershell batch keeps 26 tools, enforces HTTP + stdio mcp-security, audits per step, and releases idempotency locks', async t => {
  const dir = makeTempDir('ac-v610-batch-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(TOOLS.length, 26);

  const bridge = createStreamableHttpBridge({ dataDir: dir, port: 0, fullAccess: true });
  t.after(async () => {
    if (bridge.server.listening) await bridge.stop();
  });
  const started = await bridge.start();
  const base = `http://127.0.0.1:${started.port}`;
  const bearer = bridge.oauth.getStaticBearerToken();
  const mcpHeaders = { Origin: base, Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json', Connection: 'close' };

  const outFile = path.join(dir, 'batch-hello.txt');
  const idemKey = 'v610-batch-idem-1';
  const okBatch = await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: mcpHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'windows_powershell',
        arguments: {
          batch: [
            { tool: 'echo', arguments: { message: 'step-zero' } },
            { tool: 'write_file', arguments: { path: outFile, content: 'hello v6.1.0', mode: 'create_only', idempotencyKey: idemKey } },
            { tool: 'read_file', arguments: { path: outFile } },
          ],
        },
      },
    }),
  })).json();
  assert.equal(okBatch.result.isError, false, JSON.stringify(okBatch));
  assert.equal(okBatch.result.structuredContent.completedSteps, 3);
  assert.equal(okBatch.result.structuredContent.totalSteps, 3);
  assert.equal(fs.readFileSync(outFile, 'utf8'), 'hello v6.1.0');
  // Idempotency lock file must be released after batch completes
  const lockFiles = fs.readdirSync(dir).filter(name => name.includes('.idem-') && name.endsWith('.lock'));
  assert.equal(lockFiles.length, 0);

  // Security guard must block sensitive paths inside HTTP batch
  const blockedBatch = await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: mcpHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'windows_powershell',
        arguments: {
          batch: [
            { tool: 'read_file', arguments: { path: path.join(dir, 'bridge-policy.json') } },
          ],
        },
      },
    }),
  })).json();
  assert.equal(blockedBatch.result.isError, true);
  assert.equal(blockedBatch.result.structuredContent.haltedOnError, true);

  // Recursive batch must fail pre-dispatch with JSON-RPC -32602
  const nestedRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: mcpHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: {
        name: 'windows_powershell',
        arguments: {
          batch: [{ tool: 'windows_powershell', arguments: { batch: [{ tool: 'echo', arguments: { message: 'x' } }] } }],
        },
      },
    }),
  });
  const nestedJson = await nestedRes.json();
  assert.equal(nestedJson.error?.code, -32602);

  // Stdio runtime enforces security & batch parity too
  const stdioRt = createWindowsFullMcpRuntime({
    enforceSecurity: true,
    fullAccess: true,
    policyFilePath: path.join(dir, 'bridge-policy.json'),
    auditLogPath: path.join(dir, 'audit.jsonl'),
  });
  const stdioBlock = await stdioRt.handleParsedPayload({
    jsonrpc: '2.0',
    id: 13,
    method: 'tools/call',
    params: {
      name: 'windows_powershell',
      arguments: {
        batch: [{ tool: 'read_file', arguments: { path: path.join(os.homedir(), '.ssh', 'id_rsa') } }],
      },
    },
  });
  assert.equal(stdioBlock.result.isError, true);
});

test('v6.1.0 E2E #3-#5: Allow your dot regex, prose non-FP, multi-composer, and keyless React remount replay in Playwright', async t => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('https://chatgpt.com/**', route => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body></body></html>' }));

  // 3A. dialog-classifier matches "Allow your dot to ... using Private Research MCP?" as safe routine tool (NOT unknown-modal)
  await page.goto('https://chatgpt.com/dots/demo~1');
  await page.setContent(`<!doctype html><html><body>
    <div id="dlg1" role="dialog">
      <p>Allow your dot to restore and bring the desktop window with ID 10946350 to the foreground using Private Research MCP?</p>
      <button type="button">Allow</button><button type="button">Deny</button>
    </div>
    <div id="dlg2" role="dialog">
      <p>Allow your dot to open Northwestern Canvas in a new Chrome window?</p>
      <button type="button">Always allow</button><button type="button">Allow once</button><button type="button">Deny</button>
    </div>
  </body></html>`);
  await page.addScriptTag({ path: path.join(ROOT, 'dialog-classifier.js') });
  const clsRes = await page.evaluate(() => ({
    d1: globalThis.__agentContinueClassifyDialog(document.getElementById('dlg1'), { autoAllow: true }),
    d2: globalThis.__agentContinueClassifyDialog(document.getElementById('dlg2'), { autoAllow: true }),
  }));
  assert.equal(clsRes.d1?.safe, true, JSON.stringify(clsRes.d1));
  assert.equal(clsRes.d2?.safe, true, JSON.stringify(clsRes.d2));

  // 3B. Live Playwright check: "Allow your dot to ... using Private Research MCP?" clicks Always allow/Allow, while normal prose with "using Private Research MCP" is ignored
  await page.setContent(`<!doctype html><html><body>
    <main>
      <div id="conversation">
        <article class="message-row self" data-message-id="u1"><div class="message-body">Run task</div></article>
        <article class="message-row" data-message-id="a1">
          <div class="message-body">
            <p>Allow your dot to restore and bring the desktop window with ID 10946350 to the foreground using Private Research MCP?</p>
            <button type="button" id="btnAllow">Allow</button>
            <button type="button" id="btnDeny">Deny</button>
          </div>
        </article>
      </div>
      <div data-composer-input><div contenteditable="true" role="textbox" aria-label="Message" data-composer-markdown="true"></div><button type="button" aria-label="Send">Send</button></div>
    </main>
  </body></html>`);
  await page.evaluate(() => {
    window.__clicked = [];
    document.getElementById('btnAllow').addEventListener('click', () => window.__clicked.push('Allow'));
    document.getElementById('btnDeny').addEventListener('click', () => window.__clicked.push('Deny'));
  });
  const resDot = await page.evaluate(pageAction, {
    mode: 'check',
    expectedUrl: 'https://chatgpt.com/dots/demo~1',
    targetKind: 'dot',
    autoAllow: true,
    fullAutoApproval: false,
    runId: 'v610-allow-your-dot',
  });
  assert.equal(resDot.diagnosticCode, 'auto-allowed-prompt', JSON.stringify(resDot));
  assert.deepEqual(await page.evaluate(() => window.__clicked), ['Allow']);

  // 3C. Assistant prose mentioning "using Private Research MCP" must NOT trigger approval-unclickable
  await page.setContent(`<!doctype html><html><body>
    <main>
      <div id="conversation">
        <article class="message-row self" data-message-id="u1"><div class="message-body">Check logs</div></article>
        <article class="message-row" data-message-id="a1">
          <div class="message-body"><p>I checked the server logs using Private Research MCP and everything looks healthy.</p></div>
        </article>
      </div>
      <div data-composer-input><div contenteditable="true" role="textbox" aria-label="Message" data-composer-markdown="true"></div><button type="button" aria-label="Send">Send</button></div>
    </main>
  </body></html>`);
  const resProse = await page.evaluate(pageAction, {
    mode: 'check',
    expectedUrl: 'https://chatgpt.com/dots/demo~1',
    targetKind: 'dot',
    autoAllow: true,
    fullAutoApproval: true,
    runId: 'v610-prose-non-fp',
  });
  assert.notEqual(resProse.diagnosticCode, 'approval-unclickable');

  // 4. Ordinary ChatGPT: multiple composers (inline historical edit + main #prompt-textarea) + keyless React remount replay
  await page.goto('https://chatgpt.com/c/v610-test-thread');
  await page.setContent(`<!doctype html><html><body>
    <main>
      <div id="thread">
        <article data-turn="user"><div data-message-author-role="user">Previous prompt item 0<div class="ProseMirror" contenteditable="true">inline edit box</div></div></article>
        <article data-turn="assistant"><div data-message-author-role="assistant">Done with item 0.</div></article>
      </div>
      <form data-chatgpt-composer="true">
        <div id="prompt-textarea" class="ProseMirror" contenteditable="true"><p><br></p></div>
        <button type="button" data-testid="send-button" aria-label="Send prompt">Send</button>
      </form>
    </main>
  </body></html>`);
  await page.evaluate(() => {
    window.chrome = {
      runtime: {
        sendMessage: async msg => ({
          ok: true,
          allowed: true,
          ...(msg?.type === 'AUTHORIZE_DISPATCH' ? { grant: 'v610-grant' } : {}),
        }),
      },
    };
    window.__sent = [];
    const form = document.querySelector('form[data-chatgpt-composer]');
    const ed = document.getElementById('prompt-textarea');
    const btn = form.querySelector('[data-testid="send-button"]');
    btn.addEventListener('click', () => {
      const txt = ed.innerText.trim();
      window.__sent.push(txt);
      ed.innerHTML = '<p><br></p>';
      // Immediately simulate React remounting the previous keyless user turn (the exact sequence 7..11 bug!)
      const thread = document.getElementById('thread');
      const oldUser = thread.querySelector('article[data-turn="user"]');
      const remounted = document.createElement('article');
      remounted.setAttribute('data-turn', 'user');
      remounted.innerHTML = '<div data-message-author-role="user">Previous prompt item 0</div>';
      oldUser.replaceWith(remounted);
      // Then mount the real new user turn 260ms later
      setTimeout(() => {
        const nextTurn = document.createElement('article');
        nextTurn.setAttribute('data-turn', 'user');
        nextTurn.innerHTML = `<div data-message-author-role="user">${txt}</div>`;
        thread.appendChild(nextTurn);
      }, 260);
    });
  });
  const resChat = await page.evaluate(pageAction, {
    mode: 'send',
    expectedUrl: 'https://chatgpt.com/c/v610-test-thread',
    targetKind: 'chatgpt',
    prompt: 'Queue item 1 after remount',
    runDeadline: Date.now() + 30_000,
    runId: 'v610-remount-send',
  });
  assert.equal(resChat.status, 'sent', JSON.stringify(resChat));
  assert.deepEqual(await page.evaluate(() => window.__sent), ['Queue item 1 after remount']);

  // 5. Ordinary ChatGPT structured option card clicks the visual top-to-bottom first safe option
  await page.setContent(`<!doctype html><html><body>
    <main>
      <div id="thread">
        <article data-turn="user"><div data-message-author-role="user">Continue implementation</div></article>
        <article data-turn="assistant">
          <div data-message-author-role="assistant">
            <p>Which step should I run next?</p>
            <div style="position:relative;height:120px">
              <button type="button" style="position:absolute;top:70px;left:0">Run fallback audit</button>
              <button type="button" style="position:absolute;top:10px;left:0">Continue local development</button>
            </div>
          </div>
        </article>
      </div>
      <form data-chatgpt-composer="true">
        <div id="prompt-textarea" class="ProseMirror" contenteditable="true"><p><br></p></div>
        <button type="button" data-testid="send-button" aria-label="Send prompt">Send</button>
      </form>
    </main>
  </body></html>`);
  await page.evaluate(() => {
    window.__chatOptClicks = [];
    document.querySelectorAll('#thread button').forEach(b => b.addEventListener('click', () => window.__chatOptClicks.push(b.textContent)));
  });
  const resChatOpt = await page.evaluate(pageAction, {
    mode: 'check',
    expectedUrl: 'https://chatgpt.com/c/v610-test-thread',
    targetKind: 'chatgpt',
    fullAutoApproval: true,
    runId: 'v610-chatgpt-option-card',
  });
  assert.equal(resChatOpt.diagnosticCode, 'decision-policy-acted', JSON.stringify(resChatOpt));
  assert.deepEqual(await page.evaluate(() => window.__chatOptClicks), ['Continue local development']);
});

test('v6.1.0 E2E #8: 258-char Win+R command, pure-ASCII install-bridge.ps1, and >64KB UTF-16LE CJK readSanitizedLogTail', () => {
  // 258-char Win+R command
  for (let i = 0; i < 10; i++) {
    const code = generatePairCode();
    const cmd = buildInstallCommand(code);
    assert.ok(cmd.length <= 259, `Win+R length ${cmd.length} > 259`);
    assert.ok(cmd.includes('curl.exe -fL ' + INSTALL_PS1_URL));
    assert.ok(cmd.includes('if(!$?){throw}$s|Out-String|iex'));
    const fallback = buildCmdInstallerScript(code);
    assert.ok(!fallback.includes('%SystemRoot%'), 'CMD script must not expand %SystemRoot% before PowerShell');
    assert.ok(fallback.includes("Join-Path $env:SystemRoot 'System32\\curl.exe'"));
  }

  // install-bridge.ps1 must stay strictly pure ASCII (0 bytes > 0x7F)
  const ps1Bytes = fs.readFileSync(path.join(ROOT, 'bridge', 'install-bridge.ps1'));
  const nonAscii = [];
  for (let i = 0; i < ps1Bytes.length; i++) {
    if (ps1Bytes[i] > 0x7f) nonAscii.push({ offset: i, byte: ps1Bytes[i] });
  }
  assert.equal(nonAscii.length, 0, `Non-ASCII bytes in bridge/install-bridge.ps1: ${JSON.stringify(nonAscii.slice(0, 5))}`);

  // >64KB UTF-16LE CJK log file written like PS 5.1 tee ~\ac.log must decode cleanly without NUL garbling
  const tmpDir = makeTempDir('ac-v610-utf16-');
  try {
    const logPath = path.join(tmpDir, 'ac.log');
    const fillerLine = '中文日志测试行用于超过六十四千字节缓冲区边界校验\r\n';
    const tailMarker = '最终错误：连接被意外关闭 (v6.1.0 UTF-16LE tail OK)\r\n';
    const content = fillerLine.repeat(1800) + tailMarker;
    const bom = Buffer.from([0xff, 0xfe]);
    const payload = Buffer.concat([bom, Buffer.from(content, 'utf16le')]);
    assert.ok(payload.length > 70000);
    fs.writeFileSync(logPath, payload);

    const tail = readSanitizedLogTail(logPath, { maxLines: 5 });
    assert.ok(tail.some(line => line.includes('最终错误：连接被意外关闭 (v6.1.0 UTF-16LE tail OK)')), JSON.stringify(tail));
    assert.ok(tail.every(line => !line.includes('\u0000') && !line.includes('\uFEFF')), JSON.stringify(tail));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
