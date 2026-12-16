import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SERVER_SCRIPT = fileURLToPath(new URL('./windows-full-mcp.mjs', import.meta.url));

function spawnMcpServer(extraEnv = {}, scriptPath = SERVER_SCRIPT) {
  const child = spawn(process.execPath, [scriptPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: {
      ...process.env,
      OPENAI_ADMIN_KEY: 'sk-admin-secret-must-strip',
      tunnel_secret_token: 'tunnel-secret-must-strip',
      Control_Plane_Api_Key: 'cp-secret-must-strip',
      MCP_STDIO_SEND_INITIALIZED_NOTIFICATION: 'true',
      AC_TEST_VISIBLE_VAR: 'visible-user-var',
      ...extraEnv,
    },
  });
  let buf = Buffer.alloc(0);
  const messages = [];
  const waiters = [];

  const notify = msg => {
    const idx = waiters.findIndex(w => w.predicate(msg));
    if (idx !== -1) {
      const [w] = waiters.splice(idx, 1);
      clearTimeout(w.timer);
      w.resolve(msg);
    } else {
      messages.push(msg);
    }
  };

  child.stdout.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length > 0) {
      while (buf.length > 0 && (buf[0] === 0x20 || buf[0] === 0x09 || buf[0] === 0x0d || buf[0] === 0x0a)) {
        buf = buf.subarray(1);
      }
      if (!buf.length) break;
      if (buf[0] === 0x7b || buf[0] === 0x5b) {
        const nl = buf.indexOf(0x0a);
        if (nl === -1) break;
        let line = buf.subarray(0, nl);
        buf = buf.subarray(nl + 1);
        if (line.length && line[line.length - 1] === 0x0d) line = line.subarray(0, line.length - 1);
        notify({ framing: 'ndjson', body: JSON.parse(line.toString('utf8')) });
        continue;
      }
      const crlf = buf.indexOf('\r\n\r\n');
      const lf = buf.indexOf('\n\n');
      let headerEnd = -1, sepLen = 0;
      if (crlf !== -1 && (lf === -1 || crlf <= lf)) { headerEnd = crlf; sepLen = 4; }
      else if (lf !== -1) { headerEnd = lf; sepLen = 2; }
      if (headerEnd === -1) break;
      const header = buf.subarray(0, headerEnd).toString('ascii');
      const m = /^content-length:\s*(\d+)\s*$/im.exec(header);
      assert.ok(m, `Expected Content-Length header, got ${header}`);
      const len = Number(m[1]);
      const bodyStart = headerEnd + sepLen;
      if (buf.length < bodyStart + len) break;
      const raw = buf.subarray(bodyStart, bodyStart + len).toString('utf8');
      buf = buf.subarray(bodyStart + len);
      notify({ framing: 'content-length', body: JSON.parse(raw) });
    }
  });

  function waitFor(predicate, timeoutMs = 15000) {
    const existingIdx = messages.findIndex(predicate);
    if (existingIdx !== -1) return Promise.resolve(messages.splice(existingIdx, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for MCP message')), timeoutMs);
      waiters.push({ predicate, resolve, timer });
    });
  }

  function sendContentLength(obj, terminator = '\r\n\r\n') {
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    child.stdin.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}${terminator}`, 'ascii'), body]));
  }

  function sendNdjson(obj) {
    child.stdin.write(Buffer.from(JSON.stringify(obj) + '\n', 'utf8'));
  }

  async function close() {
    try { child.stdin.end(); } catch {}
    await new Promise(resolve => {
      const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 3000);
      child.once('close', () => { clearTimeout(t); resolve(); });
    });
  }

  return { child, waitFor, sendContentLength, sendNdjson, close };
}

test('dual framing: Content-Length (\\n\\n ahead of \\r\\n\\r\\n), NDJSON, multibyte UTF-8, initialize, server/discover, and 26 tools', async t => {
  const mcp = spawnMcpServer();
  t.after(() => mcp.close());

  // Pipelined \n\n frame followed immediately by \r\n\r\n frame with multibyte CJK characters
  const req1 = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } };
  const req2 = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo', arguments: { message: '你好 Windows 完整控制 🚀' } } };
  const b1 = Buffer.from(JSON.stringify(req1), 'utf8');
  const b2 = Buffer.from(JSON.stringify(req2), 'utf8');
  mcp.child.stdin.write(Buffer.concat([
    Buffer.from(`Content-Length: ${b1.length}\n\n`, 'ascii'), b1,
    Buffer.from(`Content-Length: ${b2.length}\r\n\r\n`, 'ascii'), b2,
  ]));

  const r1 = await mcp.waitFor(m => m.body?.id === 1);
  assert.equal(r1.framing, 'content-length');
  assert.equal(r1.body.result.protocolVersion, '2025-03-26');
  assert.equal(r1.body.result.serverInfo.name, 'agent-continue-windows-full-mcp');

  const r2 = await mcp.waitFor(m => m.body?.id === 2);
  assert.equal(r2.framing, 'content-length');
  assert.equal(r2.body.result.isError, false);
  assert.equal(r2.body.result.structuredContent.echoed, '你好 Windows 完整控制 🚀');

  // NDJSON server/discover + tools/list + empty batch
  mcp.sendNdjson({ jsonrpc: '2.0', method: 'notifications/initialized' });
  mcp.sendNdjson({ jsonrpc: '2.0', id: 3, method: 'server/discover', params: {} });
  const r3 = await mcp.waitFor(m => m.body?.id === 3);
  assert.equal(r3.framing, 'ndjson');
  assert.equal(r3.body.result.protocolVersion, '2026-07-28');
  assert.equal(r3.body.result.tools.length, 26);

  mcp.sendNdjson({ jsonrpc: '2.0', id: 4, method: 'tools/list' });
  const r4 = await mcp.waitFor(m => m.body?.id === 4);
  const names = r4.body.result.tools.map(tool => tool.name);
  assert.equal(names.length, 26);
  for (const expected of [
    'echo', 'windows_status', 'windows_powershell',
    'start_process', 'interact_with_process', 'read_process_output', 'list_processes', 'kill_process',
    'read_file', 'write_file', 'edit_file', 'create_directory', 'list_directory', 'move_file', 'stat_file', 'search_files',
    'ssh_exec', 'research_ssh',
    'desktop_screenshot', 'desktop_list_windows', 'desktop_focus_window', 'desktop_ui_tree',
    'desktop_mouse', 'desktop_keyboard', 'desktop_clipboard', 'desktop_browser_open',
  ]) {
    assert.ok(names.includes(expected), `Missing tool ${expected}`);
  }

  mcp.sendNdjson([]);
  const rEmpty = await mcp.waitFor(m => m.body?.error?.code === -32600);
  assert.equal(rEmpty.framing, 'ndjson');
});

test('filesystem tools: create_directory, write_file, read_file, edit_file fail-closed ambiguity, stat_file, move_file, list_directory, search_files', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-full-mcp-fs-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const mcp = spawnMcpServer();
  t.after(() => mcp.close());

  let nextId = 10;
  async function callTool(name, args) {
    const id = nextId++;
    mcp.sendNdjson({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
    const res = await mcp.waitFor(m => m.body?.id === id);
    return res.body.result;
  }

  const subDir = path.join(tmp, 'nested', 'dir');
  const created = await callTool('create_directory', { path: subDir });
  assert.equal(created.isError, false);
  assert.ok(fs.statSync(subDir).isDirectory());

  const fileA = path.join(subDir, 'notes.txt');
  const written = await callTool('write_file', { path: fileA, content: 'alpha\nbeta\nalpha\n中文行\n' });
  assert.equal(written.isError, false);

  const ranged = await callTool('read_file', { path: fileA, startLine: 2, endLine: 4 });
  assert.equal(ranged.isError, false);
  assert.equal(ranged.structuredContent.content, 'beta\nalpha\n中文行');

  // Ambiguous target with replaceAll=false must fail closed without mutating disk
  const beforeBytes = fs.readFileSync(fileA, 'utf8');
  const ambig = await callTool('edit_file', {
    path: fileA,
    edits: [{ target: 'alpha', replacement: 'GAMMA' }],
    replaceAll: false,
  });
  assert.equal(ambig.isError, true);
  assert.equal(fs.readFileSync(fileA, 'utf8'), beforeBytes);

  const edited = await callTool('edit_file', {
    path: fileA,
    edits: [{ target: 'beta', replacement: 'BETA_UPDATED' }],
  });
  assert.equal(edited.isError, false);
  assert.match(fs.readFileSync(fileA, 'utf8'), /BETA_UPDATED/);

  const st = await callTool('stat_file', { path: fileA, computeSha256: true });
  assert.equal(st.isError, false);
  assert.match(st.structuredContent.sha256, /^[a-f0-9]{64}$/);

  const fileB = path.join(subDir, 'notes-copy.txt');
  const copied = await callTool('move_file', { source: fileA, destination: fileB, copy: true });
  assert.equal(copied.isError, false);
  assert.ok(fs.existsSync(fileA) && fs.existsSync(fileB));

  const listed = await callTool('list_directory', { path: subDir });
  assert.equal(listed.isError, false);
  assert.equal(listed.structuredContent.entries.length, 2);

  const searched = await callTool('search_files', { path: tmp, pattern: 'BETA_UPDATED' });
  assert.equal(searched.isError, false);
  assert.equal(searched.structuredContent.matches.length, 2);
});

test('interactive process sessions & case-insensitive secret env sanitization', async t => {
  const mcp = spawnMcpServer();
  t.after(() => mcp.close());

  let nextId = 100;
  async function callTool(name, args) {
    const id = nextId++;
    mcp.sendNdjson({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
    const res = await mcp.waitFor(m => m.body?.id === id);
    return res.body.result;
  }

  const replScript = [
    'const rl = require("node:readline").createInterface({ input: process.stdin });',
    'console.log("ENV_CHECK:" + JSON.stringify({',
    '  admin: process.env.OPENAI_ADMIN_KEY || null,',
    '  tun: process.env.tunnel_secret_token || null,',
    '  cp: process.env.Control_Plane_Api_Key || null,',
    '  initFlag: process.env.MCP_STDIO_SEND_INITIALIZED_NOTIFICATION || null,',
    '  vis: process.env.AC_TEST_VISIBLE_VAR || null',
    '}));',
    'rl.on("line", line => { console.log("REPLY:" + line.toUpperCase()); });',
  ].join(' ');

  const started = await callTool('start_process', {
    command: process.execPath,
    args: ['-e', replScript],
    initialWaitMs: 600,
  });
  assert.equal(started.isError, false);
  const { sessionId } = started.structuredContent;
  assert.ok(sessionId);

  let combinedOut = started.structuredContent.stdout;
  if (!combinedOut.includes('ENV_CHECK:')) {
    const more = await callTool('read_process_output', { sessionId, waitMs: 600, fromStart: true });
    combinedOut = more.structuredContent.stdout;
  }
  const envLine = combinedOut.split(/\r?\n/).find(l => l.startsWith('ENV_CHECK:'));
  assert.ok(envLine, `Expected ENV_CHECK in ${combinedOut}`);
  const parsedEnv = JSON.parse(envLine.slice('ENV_CHECK:'.length));
  assert.deepEqual(parsedEnv, {
    admin: null,
    tun: null,
    cp: null,
    initFlag: null,
    vis: 'visible-user-var',
  });

  const interacted = await callTool('interact_with_process', {
    sessionId,
    input: 'hello interactive world',
    waitMs: 500,
  });
  assert.equal(interacted.isError, false);
  assert.match(interacted.structuredContent.stdout, /REPLY:HELLO INTERACTIVE WORLD/);

  const listed = await callTool('list_processes', {});
  assert.equal(listed.isError, false);
  assert.ok(listed.structuredContent.managedSessions.some(s => s.sessionId === sessionId && s.running));

  const killed = await callTool('kill_process', { sessionId });
  assert.equal(killed.isError, false);
});

test('ssh_exec and research_ssh reject option injection and UNC identityFile paths before spawning ssh', async t => {
  const mcp = spawnMcpServer();
  t.after(() => mcp.close());

  let nextId = 200;
  async function callTool(name, args) {
    const id = nextId++;
    mcp.sendNdjson({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
    const res = await mcp.waitFor(m => m.body?.id === id);
    return res.body.result;
  }

  for (const badArgs of [
    { host: '-oProxyCommand=calc.exe', script: 'whoami' },
    { host: 'example.com', user: '-oProxyCommand=calc.exe', script: 'whoami' },
    { host: 'example.com', jumpHost: '-oProxyCommand=calc.exe', script: 'whoami' },
    { host: 'example.com', identityFile: '\\\\attacker\\share\\id_ed25519', script: 'whoami' },
    { host: 'example.com', identityFile: '//attacker/share/id_ed25519', script: 'whoami' },
    { host: 'example.com', identityFile: '-oProxyCommand=calc.exe', script: 'whoami' },
    { host: 'example.com', fallbackJumpHosts: ['-oProxyCommand=calc.exe'], script: 'whoami' },
    { host: 'example.com', fallbackJumpHosts: ['b1', 'b2', 'b3', 'b4', 'b5'], script: 'whoami' },
    { host: 'example.com', taskId: 'invalid task id', script: 'whoami' },
  ]) {
    const res = await callTool('ssh_exec', badArgs);
    assert.equal(res.isError, true, `Expected rejection for ${JSON.stringify(badArgs)}`);
  }
});

test('Win32 windows_powershell preserves UTF-8 Chinese, multiline try/catch blocks, and nonzero exit codes', { skip: process.platform !== 'win32' }, async t => {
  const mcp = spawnMcpServer();
  t.after(() => mcp.close());

  mcp.sendContentLength({
    jsonrpc: '2.0',
    id: 301,
    method: 'tools/call',
    params: {
      name: 'windows_powershell',
      arguments: {
        script: [
          '$msg = "中文多行测试成功"',
          'if ($true) {',
          '  Write-Output "LINE1:$msg"',
          '}',
          'try {',
          '  Write-Output "LINE2:$env:USERPROFILE"',
          '} catch {',
          '  Write-Error "UNEXPECTED"',
          '}',
        ].join('\n'),
        timeoutSeconds: 30,
      },
    },
  });
  const okRes = (await mcp.waitFor(m => m.body?.id === 301)).body.result;
  assert.equal(okRes.isError, false);
  assert.equal(okRes.structuredContent.exitCode, 0);
  assert.equal(okRes.structuredContent.outcome, 'completed');
  assert.match(okRes.structuredContent.stdout, /LINE1:中文多行测试成功/);
  assert.match(okRes.structuredContent.stdout, /LINE2:/);

  mcp.sendContentLength({
    jsonrpc: '2.0',
    id: 302,
    method: 'tools/call',
    params: {
      name: 'windows_powershell',
      arguments: {
        script: 'Write-Output "BEFORE_EXIT"\nexit 7',
        timeoutSeconds: 30,
      },
    },
  });
  const exitRes = (await mcp.waitFor(m => m.body?.id === 302)).body.result;
  assert.equal(exitRes.structuredContent.exitCode, 7);
  assert.equal(exitRes.structuredContent.outcome, 'failed');
  assert.match(exitRes.structuredContent.stdout, /BEFORE_EXIT/);
});

test('managed stdio without a workspace configuration exposes no tools', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-missing-scope-'));
  const mcp = spawnMcpServer({ AC_BRIDGE_POLICY_FILE: path.join(tmp, 'bridge-policy.json') });
  try {
    mcp.sendNdjson({jsonrpc:'2.0', id:1, method:'tools/list', params:{}});
    const list = await mcp.waitFor(m => m.body?.id === 1, 5000);
    assert.deepEqual(list.body.result.tools, []);
    mcp.sendNdjson({jsonrpc:'2.0', id:2, method:'tools/call',
      params:{name:'echo', arguments:{message:'fixture'}}});
    const call = await mcp.waitFor(m => m.body?.id === 2, 5000);
    assert.equal(call.body.result.isError, true);
    assert.match(call.body.result.content[0].text, /Managed workspace scope/);
  } finally {
    await mcp.close();
    fs.rmSync(tmp, {recursive:true, force:true});
  }
});

test('Computer Use validation, live bridge-policy.json gating, and Win32 GUI/screenshot checks', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-cu-policy-'));
  const policyFile = path.join(tmp, 'bridge-policy.json');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Exercise tool-specific validation past the independent workspace gate.
  fs.writeFileSync(path.join(tmp, 'bridge-config.json'), JSON.stringify({fullAccess:true}));
  const mcp = spawnMcpServer({ AC_BRIDGE_POLICY_FILE: policyFile });
  t.after(() => mcp.close());

  let nextId = 400;
  async function rpc(method, params = {}) {
    const id = nextId++;
    mcp.sendNdjson({ jsonrpc: '2.0', id, method, params });
    return (await mcp.waitFor(m => m.body?.id === id, 25000)).body.result;
  }

  // 1. desktop_browser_open strictly allows only http/https and enforces max length
  for (const badUrl of ['file:///C:/Windows/win.ini', 'javascript:alert(1)', 'ms-edge:https://example.com', 'https://example.com/' + 'a'.repeat(4100)]) {
    const blocked = await rpc('tools/call', { name: 'desktop_browser_open', arguments: { url: badUrl } });
    assert.equal(blocked.isError, true, `Must block invalid/oversized URL: ${badUrl.slice(0, 64)}`);
    assert.match(blocked.structuredContent.error, /only permits http:\/\/ and https:\/\/|exceeds maximum length/);
  }

  // 2. Live bridge-policy.json gating: computerUseEnabled=false -> 18 tools and desktop_* blocked
  fs.writeFileSync(policyFile, JSON.stringify({ paused: false, computerUseEnabled: false }), 'utf8');
  const list18 = await rpc('tools/list');
  assert.equal(list18.tools.length, 18);
  assert.equal(list18.tools.some(x => x.name === 'desktop_screenshot'), false);
  const cuDisabled = await rpc('tools/call', { name: 'desktop_list_windows', arguments: {} });
  assert.equal(cuDisabled.isError, true);
  assert.match(cuDisabled.structuredContent.error, /disabled by the local Windows operator/);

  // 3. Kill Switch paused=true blocks all tools including echo
  fs.writeFileSync(policyFile, JSON.stringify({ paused: true, computerUseEnabled: true }), 'utf8');
  const pausedEcho = await rpc('tools/call', { name: 'echo', arguments: { message: 'blocked' } });
  assert.equal(pausedEcho.isError, true);
  assert.match(pausedEcho.structuredContent.error, /Kill Switch active/);

  // 3b. Malformed bridge-policy.json on disk fails closed (paused=true, computerUseEnabled=false)
  fs.writeFileSync(policyFile, '{not valid json', 'utf8');
  const corruptList = await rpc('tools/list');
  assert.equal(corruptList.tools.length, 18);
  const corruptEcho = await rpc('tools/call', { name: 'echo', arguments: { message: 'fail-closed' } });
  assert.equal(corruptEcho.isError, true);
  assert.match(corruptEcho.structuredContent.error, /Kill Switch active/);

  // 4. Restored policy returns all 26 tools
  fs.writeFileSync(policyFile, JSON.stringify({ paused: false, computerUseEnabled: true }), 'utf8');
  const list26 = await rpc('tools/list');
  assert.equal(list26.tools.length, 26);

  if (process.platform === 'win32') {
    const wins = await rpc('tools/call', { name: 'desktop_list_windows', arguments: { maxResults: 10 } });
    assert.equal(wins.isError, false);
    assert.ok(Array.isArray(wins.structuredContent.windows));

    const clip = await rpc('tools/call', { name: 'desktop_clipboard', arguments: { action: 'get' } });
    assert.equal(clip.isError, false);

    const shot = await rpc('tools/call', { name: 'desktop_screenshot', arguments: { maxWidth: 640 } });
    if (shot.isError) {
      const errMsg = String(shot.structuredContent?.error || '');
      assert.equal(errMsg.includes('ScriptContainedMaliciousContent'), false, `AMSI blocked screenshot: ${errMsg}`);
      assert.match(errMsg, /The handle is invalid|zero area/i);
    } else {
      assert.equal(shot.content[0].type, 'image');
      assert.equal(shot.content[0].mimeType, 'image/png');
      const pngBytes = Buffer.from(shot.content[0].data, 'base64');
      assert.deepEqual([...pngBytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    }
  }

  // 5. Auto-discovery from installed app/native/desktop-commander path (including Windows 8.3 short dir paths)
  const installRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-install-space test-'));
  t.after(() => fs.rmSync(installRoot, { recursive: true, force: true }));
  const installedMcpDir = path.join(installRoot, 'app', 'native', 'desktop-commander');
  const installedBridgeDir = path.join(installRoot, 'app', 'bridge');
  fs.mkdirSync(installedMcpDir, { recursive: true });
  fs.mkdirSync(installedBridgeDir, { recursive: true });
  const installedMcpScript = path.join(installedMcpDir, 'windows-full-mcp.mjs');
  fs.copyFileSync(SERVER_SCRIPT, installedMcpScript);
  fs.copyFileSync(
    path.resolve(path.dirname(SERVER_SCRIPT), '..', '..', 'bridge', 'mcp-security.mjs'),
    path.join(installedBridgeDir, 'mcp-security.mjs'),
  );
  fs.writeFileSync(path.join(installRoot, 'bridge-policy.json'), JSON.stringify({ paused: true, computerUseEnabled: false }), 'utf8');
  fs.writeFileSync(path.join(installRoot, 'bridge-config.json'), JSON.stringify({fullAccess:true}));

  let launchScript = installedMcpScript;
  if (process.platform === 'win32') {
    const shortRes = spawnSync('cmd.exe', ['/d', '/c', `for %I in ("${installedMcpDir}") do @echo %~sI`], { encoding: 'utf8', windowsHide: true });
    const shortDir = String(shortRes.stdout || '').trim().split(/\r?\n/)[0]?.trim();
    if (shortDir && fs.existsSync(path.join(shortDir, 'windows-full-mcp.mjs'))) {
      launchScript = path.join(shortDir, 'windows-full-mcp.mjs');
    }
  }
  const autoMcp = spawnMcpServer({}, launchScript);
  t.after(() => autoMcp.close());
  autoMcp.sendNdjson({ jsonrpc: '2.0', id: 501, method: 'tools/call', params: { name: 'echo', arguments: { message: 'auto-policy' } } });
  const autoRes = (await autoMcp.waitFor(m => m.body?.id === 501, 15000)).body.result;
  assert.equal(autoRes.isError, true, 'Installed layout (including 8.3 short path) must auto-discover bridge-policy.json');
  assert.match(autoRes.structuredContent.error, /Kill Switch active/);
  const autoAuditPath = path.join(installRoot, 'audit.jsonl');
  assert.equal(fs.existsSync(autoAuditPath), true, 'Installed stdio layout must auto-write sibling audit.jsonl');
  const autoAudit = fs.readFileSync(autoAuditPath, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.ok(autoAudit.some(entry => entry.outcome === 'blocked' && entry.reason === 'bridge_paused' && entry.principal === 'openai-tunnel-stdio:openai-official-tunnel'));
});

test('OpenAI Tunnel stdio enforces security guardrails, annotates tools, blocks sensitive paths/commands, and logs sanitized audit.jsonl', async t => {
  const { createWindowsFullMcpRuntime, SERVER_VERSION } = await import('./windows-full-mcp.mjs');
  assert.equal(SERVER_VERSION, '5.12.1');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-stdio-sec-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const policyFile = path.join(tmp, 'bridge-policy.json');
  const auditFile = path.join(tmp, 'custom-audit.jsonl');
  fs.writeFileSync(path.join(tmp, 'bridge-config.json'), JSON.stringify({fullAccess:true}));

  // Direct createWindowsFullMcpRuntime defaults enforceSecurity=false (streamable-http-server avoids double audit)
  const runtimeNoSec = createWindowsFullMcpRuntime({ policyFilePath: policyFile, auditLogPath: auditFile });
  const noSecEcho = await runtimeNoSec.handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'echo', arguments: { message: 'direct-runtime' } },
  });
  assert.equal(noSecEcho.result.isError, false);
  assert.equal(fs.existsSync(auditFile), false, 'enforceSecurity defaults to false on direct runtime');

  const mcp = spawnMcpServer({
    AC_BRIDGE_POLICY_FILE: policyFile,
    AC_BRIDGE_AUDIT_LOG: auditFile,
  });
  t.after(() => mcp.close());

  let nextId = 600;
  async function rpc(method, params = {}) {
    const id = nextId++;
    mcp.sendNdjson({ jsonrpc: '2.0', id, method, params });
    return (await mcp.waitFor(m => m.body?.id === id, 15000)).body.result;
  }

  // 1. tools/list & server/discover carry mcp-security annotations (readOnlyHint/destructiveHint/openWorldHint)
  const listRes = await rpc('tools/list');
  const readTool = listRes.tools.find(tool => tool.name === 'read_file');
  const psTool = listRes.tools.find(tool => tool.name === 'windows_powershell');
  assert.equal(readTool.annotations.title, 'read_file');
  assert.equal(readTool.annotations.readOnlyHint, true);
  assert.equal(readTool.annotations.destructiveHint, false);
  assert.equal(psTool.annotations.openWorldHint, true);
  assert.equal(psTool.annotations.destructiveHint, true);
  const discRes = await rpc('server/discover', {});
  assert.equal(discRes.serverInfo.version, '5.12.1');
  assert.equal(discRes.tools.find(tool => tool.name === 'windows_powershell').annotations.openWorldHint, true);
  assert.ok(!JSON.stringify(discRes.tools.find(tool => tool.name === 'research_ssh')).includes('zye-15'));

  // 2. Sensitive paths & shell patterns are blocked + audited even when not paused
  const sshBlock = await rpc('tools/call', { name: 'read_file', arguments: { path: path.join(os.homedir(), '.ssh', 'id_rsa') } });
  assert.equal(sshBlock.isError, true);
  assert.match(sshBlock.structuredContent.error, /sensitive credential\/key path/i);

  const shellBlock = await rpc('tools/call', {
    name: 'windows_powershell',
    arguments: { script: 'Get-Content $env:LOCALAPPDATA\\AgentContinueBridge\\local-control-token.txt' },
  });
  assert.equal(shellBlock.isError, true);
  assert.match(shellBlock.structuredContent.error, /protected bridge\/browser credential/i);

  // 3. Allowed call & error call record sanitized audit entries
  const okCall = await rpc('tools/call', { name: 'echo', arguments: { message: 'hello-audit' } });
  assert.equal(okCall.isError, false);

  const errCall = await rpc('tools/call', {
    name: 'desktop_browser_open',
    arguments: { url: 'file:///C:/secret?token=supersecrettoken123' },
  });
  assert.equal(errCall.isError, true);

  const auditEntries = fs.readFileSync(auditFile, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.equal(auditEntries.length, 4);
  for (const entry of auditEntries) {
    assert.equal(entry.principal, 'openai-tunnel-stdio:openai-official-tunnel');
    assert.equal(typeof entry.durationMs, 'number');
  }
  assert.equal(auditEntries[0].outcome, 'blocked');
  assert.equal(auditEntries[0].reason, 'sensitive_path_blocked');
  assert.equal(auditEntries[1].outcome, 'blocked');
  assert.equal(auditEntries[1].reason, 'sensitive_shell_blocked');
  assert.equal(auditEntries[2].outcome, 'ok');
  assert.equal(auditEntries[3].outcome, 'error');
  assert.equal(JSON.stringify(auditEntries[3]).includes('supersecrettoken123'), false);
});

test('ssh_exec and research_ssh validate fallbackJumpHosts & taskId pre-spawn and only fallback on transport failure (255 or timeout)', async t => {
  const { createWindowsFullMcpRuntime } = await import('./windows-full-mcp.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-ssh-multihop-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const policyFile = path.join(tmp, 'bridge-policy.json');
  const auditFile = path.join(tmp, 'ssh-audit.jsonl');
  fs.writeFileSync(policyFile, JSON.stringify({ paused: false, computerUseEnabled: true }));
  fs.writeFileSync(path.join(tmp, 'bridge-config.json'), JSON.stringify({ fullAccess: true }));

  const invocations = [];
  let behavior = () => ({ exitCode: 0, stdout: 'ok\n', stderr: '' });

  function mockSpawn(file, args) {
    invocations.push({ file, args: [...args] });
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {
      setImmediate(() => child.emit('close', null));
    };
    const outcome = behavior(args, invocations.length);
    if (!outcome.hang) {
      setImmediate(() => {
        if (outcome.stdout) child.stdout.write(outcome.stdout);
        if (outcome.stderr) child.stderr.write(outcome.stderr);
        child.stdout.end();
        child.stderr.end();
        child.emit('close', outcome.exitCode);
      });
    }
    return child;
  }

  const runtime = createWindowsFullMcpRuntime({
    enforceSecurity: true,
    policyFilePath: policyFile,
    auditLogPath: auditFile,
    fullAccess: true,
    spawn: mockSpawn,
    sshPath: 'mock-ssh',
  });

  let rpcId = 800;
  async function callRpc(name, args) {
    const reply = await runtime.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: rpcId++,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    return reply.result;
  }

  // 1. Schema exposes fallbackJumpHosts and taskId on both ssh_exec and research_ssh without private aliases
  const listRes = (await runtime.handleJsonRpcMessage({ jsonrpc: '2.0', id: rpcId++, method: 'tools/list' })).result;
  for (const name of ['ssh_exec', 'research_ssh']) {
    const tool = listRes.tools.find(item => item.name === name);
    assert.deepEqual(tool.inputSchema.properties.fallbackJumpHosts, {
      type: 'array',
      maxItems: 4,
      items: { type: 'string', minLength: 1, maxLength: 253 },
    });
    assert.deepEqual(tool.inputSchema.properties.taskId, {
      type: 'string',
      minLength: 1,
      maxLength: 128,
    });
    assert.equal(JSON.stringify(tool).includes('zye-15'), false);
  }

  // 2. Reject invalid fallbackJumpHosts and invalid taskId BEFORE spawning ssh
  for (const badArgs of [
    { host: 'gpu-node-1', script: 'uptime', fallbackJumpHosts: ['-oProxyCommand=calc.exe'] },
    { host: 'gpu-node-1', script: 'uptime', fallbackJumpHosts: ['bastion-node', '-oProxyCommand=calc.exe'] },
    { host: 'gpu-node-1', script: 'uptime', fallbackJumpHosts: ['b1', 'b2', 'b3', 'b4', 'b5'] },
    { host: 'gpu-node-1', script: 'uptime', fallbackJumpHosts: 'bastion-node' },
    { host: 'gpu-node-1', script: 'uptime', taskId: 'bad task with spaces' },
    { host: 'gpu-node-1', script: 'uptime', taskId: '' },
    { host: 'gpu-node-1', script: 'uptime', taskId: 'a'.repeat(129) },
  ]) {
    const res = await callRpc('ssh_exec', badArgs);
    assert.equal(res.isError, true, `Expected rejection for ${JSON.stringify(badArgs)}`);
  }
  assert.equal(invocations.length, 0, 'Invalid fallbackJumpHosts or taskId must reject before spawning ssh');

  // 3. exitCode === 255 on primary automatically falls back to -J bastion-node + logs sanitized taskId
  behavior = args => {
    if (args.includes('-J') && args[args.indexOf('-J') + 1] === 'bastion-node') {
      return { exitCode: 0, stdout: 'recovered-via-bastion\n', stderr: '' };
    }
    return { exitCode: 255, stdout: '', stderr: 'ssh: connect to host gpu-node-1 port 22: Connection timed out\n' };
  };
  const fallbackRes = await callRpc('ssh_exec', {
    host: 'gpu-node-1',
    script: 'hostname',
    fallbackJumpHosts: ['bastion-node'],
    taskId: 'task-ssh-255',
  });
  assert.equal(fallbackRes.isError, false);
  assert.equal(fallbackRes.structuredContent.exitCode, 0);
  assert.equal(fallbackRes.structuredContent.fallbackUsed, true);
  assert.equal(fallbackRes.structuredContent.routeUsed, 'jump:bastion-node');
  assert.deepEqual(fallbackRes.structuredContent.attemptedRoutes, ['direct', 'jump:bastion-node']);
  assert.equal(fallbackRes.structuredContent.taskId, 'task-ssh-255');
  assert.equal(invocations.length, 2);

  // 4. exitCode === 1 (remote command failure) NEVER retries fallback
  invocations.length = 0;
  behavior = () => ({ exitCode: 1, stdout: '', stderr: 'remote script failed\n' });
  const non255Res = await callRpc('research_ssh', {
    host: 'gpu-node-1',
    script: 'exit 1',
    fallbackJumpHosts: ['bastion-node'],
    taskId: 'task-no-retry',
  });
  assert.equal(non255Res.isError, false);
  assert.equal(non255Res.structuredContent.exitCode, 1);
  assert.equal(non255Res.structuredContent.fallbackUsed, false);
  assert.equal(non255Res.structuredContent.routeUsed, 'direct');
  assert.deepEqual(non255Res.structuredContent.attemptedRoutes, ['direct']);
  assert.equal(non255Res.structuredContent.taskId, 'task-no-retry');
  assert.equal(invocations.length, 1);

  // 5. Deduplication & skipping primary jumpHost
  invocations.length = 0;
  behavior = args => {
    const jIdx = args.indexOf('-J');
    const hop = jIdx >= 0 ? args[jIdx + 1] : null;
    if (hop === 'bastion-backup') return { exitCode: 0, stdout: 'backup-ok\n', stderr: '' };
    return { exitCode: 255, stdout: '', stderr: 'hop failed\n' };
  };
  const dedupRes = await callRpc('ssh_exec', {
    host: 'gpu-node-1',
    jumpHost: 'bastion-primary',
    fallbackJumpHosts: ['bastion-primary', 'bastion-backup', 'bastion-backup'],
    script: 'uptime',
  });
  assert.equal(dedupRes.structuredContent.fallbackUsed, true);
  assert.equal(dedupRes.structuredContent.routeUsed, 'jump:bastion-backup');
  assert.deepEqual(dedupRes.structuredContent.attemptedRoutes, ['jump:bastion-primary', 'jump:bastion-backup']);
  assert.equal(Object.hasOwn(dedupRes.structuredContent, 'taskId'), false);
  assert.equal(invocations.length, 2);

  // 6. timedOut === true on primary falls back within remaining timeout budget
  invocations.length = 0;
  behavior = args => {
    if (args.includes('-J')) return { exitCode: 0, stdout: 'after-timeout\n', stderr: '' };
    return { hang: true };
  };
  const timeoutFallback = await callRpc('ssh_exec', {
    host: 'gpu-node-1',
    script: 'echo ok',
    fallbackJumpHosts: ['bastion-node'],
    timeoutSeconds: 2,
    taskId: 'task-timeout-1',
  });
  assert.equal(timeoutFallback.structuredContent.exitCode, 0);
  assert.equal(timeoutFallback.structuredContent.timedOut, false);
  assert.equal(timeoutFallback.structuredContent.fallbackUsed, true);
  assert.equal(timeoutFallback.structuredContent.routeUsed, 'jump:bastion-node');
  assert.deepEqual(timeoutFallback.structuredContent.attemptedRoutes, ['direct', 'jump:bastion-node']);

  // 7. Audit summary includes sanitized taskId
  const auditRows = fs.readFileSync(auditFile, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
  const okRow = auditRows.find(row => row.outcome === 'ok' && row.summary.includes('taskId=task-ssh-255'));
  assert.ok(okRow, 'Expected audit summary to contain taskId=task-ssh-255');
  assert.equal(okRow.summary, 'gpu-node-1: taskId=task-ssh-255');
});

test('createDesktopGuiLock serializes concurrent callers, reclaims dead PIDs, and times out when busy', async t => {
  const { createDesktopGuiLock } = await import('./windows-full-mcp.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-gui-lock-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const lockPath = path.join(tmp, 'desktop-gui.lock');

  // 1. Overlapping async work never runs concurrently
  const lock = createDesktopGuiLock({ lockPath, timeoutMs: 2000, staleMs: 5000 });
  let inFlight = 0;
  let maxConcurrent = 0;
  const order = [];
  await Promise.all([
    lock(async () => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      order.push('a-start');
      await new Promise(r => setTimeout(r, 60));
      order.push('a-end');
      inFlight -= 1;
    }),
    lock(async () => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      order.push('b-start');
      await new Promise(r => setTimeout(r, 20));
      order.push('b-end');
      inFlight -= 1;
    }),
  ]);
  assert.equal(maxConcurrent, 1);
  assert.equal(order[1], 'a-end');
  assert.equal(fs.existsSync(lockPath), false);

  // 2. Reclaims dead PID lock automatically
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 9999999, createdAt: Date.now() }), 'utf8');
  const deadLock = createDesktopGuiLock({ lockPath, timeoutMs: 500, staleMs: 5000, isPidAlive: pid => pid === process.pid });
  const reclaimed = await deadLock(async () => 'reclaimed-ok');
  assert.equal(reclaimed, 'reclaimed-ok');
  assert.equal(fs.existsSync(lockPath), false);

  // 3. Throws desktop_gui_busy when held by a live PID past timeoutMs
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), 'utf8');
  const busyLock = createDesktopGuiLock({ lockPath, timeoutMs: 80, staleMs: 60000, isPidAlive: () => true });
  await assert.rejects(() => busyLock(async () => 'should-not-run'), /desktop_gui_busy/);
});

test('v5.12.1: desktop_browser_open exposes 13 Chrome/Edge/Firefox channels, keeps 26 total tools, and rejects unknown channels pre-spawn', async () => {
  const { createWindowsFullMcpRuntime, DESKTOP_BROWSER_CHANNELS, TOOLS } = await import('./windows-full-mcp.mjs');
  assert.equal(TOOLS.length, 26);
  const openDef = TOOLS.find(t => t.name === 'desktop_browser_open');
  assert.ok(openDef);
  assert.deepEqual(openDef.inputSchema.properties.browser.enum, [...DESKTOP_BROWSER_CHANNELS]);
  for (const ch of ['chrome-dev', 'chrome-canary', 'edge-beta', 'edge-dev', 'edge-canary', 'firefox', 'firefox-nightly']) {
    assert.ok(DESKTOP_BROWSER_CHANNELS.includes(ch), `Missing browser channel: ${ch}`);
  }

  let spawnCalled = false;
  const runtime = createWindowsFullMcpRuntime({
    fullAccess: true,
    spawnImpl: () => {
      spawnCalled = true;
      throw new Error('spawnImpl must not run for invalid channel');
    },
  });
  const badRes = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 901,
    method: 'tools/call',
    params: { name: 'desktop_browser_open', arguments: { url: 'https://example.com', browser: 'safari' } },
  });
  assert.equal(spawnCalled, false);
  assert.equal(badRes.result.isError, true);
  assert.match(badRes.result.structuredContent.error, /Unsupported browser channel/);
});
