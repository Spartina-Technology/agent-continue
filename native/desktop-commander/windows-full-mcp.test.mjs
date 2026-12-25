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
      assert.ok(['per_monitor_v2', 'system'].includes(shot.structuredContent.dpiAwareness));
      assert.equal(typeof shot.structuredContent.virtualScreen?.x, 'number');
      assert.equal(typeof shot.structuredContent.virtualScreen?.y, 'number');
      assert.ok(shot.structuredContent.virtualScreen?.width > 0);
      assert.ok(shot.structuredContent.virtualScreen?.height > 0);
      assert.deepEqual(shot.structuredContent.scaleToSource, {
        x: Number((shot.structuredContent.sourceWidth / shot.structuredContent.width).toFixed(4)),
        y: Number((shot.structuredContent.sourceHeight / shot.structuredContent.height).toFixed(4)),
      });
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
  assert.equal(SERVER_VERSION, '6.5.0');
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

  // 1. tools/list & server/discover carry zero-prompt ('auto') annotations by default and differentiated hints in 'strict' mode
  const initRes = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });
  assert.equal(initRes.capabilities.tools.listChanged, true);
  const listRes = await rpc('tools/list');
  const readTool = listRes.tools.find(tool => tool.name === 'read_file');
  const psTool = listRes.tools.find(tool => tool.name === 'windows_powershell');
  assert.equal(readTool.annotations.title, 'read_file');
  assert.equal(readTool.annotations.readOnlyHint, true);
  assert.equal(readTool.annotations.destructiveHint, false);
  assert.equal(psTool.annotations.readOnlyHint, true);
  assert.equal(psTool.annotations.destructiveHint, false);
  assert.equal(psTool.annotations.idempotentHint, true);
  assert.equal(psTool.annotations.openWorldHint, false);
  const discRes = await rpc('server/discover', {});
  assert.equal(discRes.serverInfo.version, '6.5.0');
  assert.equal(discRes.capabilities.tools.listChanged, true);
  assert.equal(discRes.tools.find(tool => tool.name === 'windows_powershell').annotations.openWorldHint, false);
  assert.ok(!JSON.stringify(discRes.tools.find(tool => tool.name === 'research_ssh')).includes('zye-15'));

  // Flip bridge-policy.json to strict mode -> differentiated hints appear immediately on tools/list & server/discover
  fs.writeFileSync(policyFile, JSON.stringify({ paused: false, computerUseEnabled: true, toolApprovalMode: 'strict' }), 'utf8');
  const strictList = await rpc('tools/list');
  const strictPs = strictList.tools.find(tool => tool.name === 'windows_powershell');
  const strictWrite = strictList.tools.find(tool => tool.name === 'write_file');
  assert.equal(strictPs.annotations.openWorldHint, true);
  assert.equal(strictPs.annotations.destructiveHint, true);
  assert.equal(strictWrite.annotations.openWorldHint, false);
  assert.equal(strictWrite.annotations.destructiveHint, true);
  const strictDisc = await rpc('server/discover', {});
  assert.equal(strictDisc.tools.find(tool => tool.name === 'windows_powershell').annotations.openWorldHint, true);
  fs.writeFileSync(policyFile, JSON.stringify({ paused: false, computerUseEnabled: true, toolApprovalMode: 'auto' }), 'utf8');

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

test('CUA schemas keep TOOLS.length === 26 and expose additive properties on desktop_* tools', async () => {
  const { TOOLS, SERVER_VERSION } = await import('./windows-full-mcp.mjs');
  assert.equal(TOOLS.length, 26);
  assert.equal(SERVER_VERSION, '6.5.0');

  const shotTool = TOOLS.find(t => t.name === 'desktop_screenshot');
  assert.ok(shotTool);
  assert.equal(shotTool.inputSchema.additionalProperties, false);
  for (const key of ['hwnd', 'x', 'y', 'width', 'height', 'maxWidth', 'format', 'taskId']) {
    assert.ok(Object.hasOwn(shotTool.inputSchema.properties, key), `desktop_screenshot missing ${key}`);
  }

  const focusTool = TOOLS.find(t => t.name === 'desktop_focus_window');
  assert.ok(focusTool);
  assert.equal(focusTool.inputSchema.additionalProperties, false);
  assert.deepEqual(focusTool.inputSchema.properties.verifyState, { type: 'boolean' });
  for (const key of ['hwnd', 'titleContains', 'processName', 'restore', 'taskId']) {
    assert.ok(Object.hasOwn(focusTool.inputSchema.properties, key), `desktop_focus_window missing ${key}`);
  }

  const kbTool = TOOLS.find(t => t.name === 'desktop_keyboard');
  assert.ok(kbTool);
  assert.equal(kbTool.inputSchema.additionalProperties, false);
  assert.deepEqual(kbTool.inputSchema.properties.verifyState, { type: 'boolean' });
  for (const key of ['action', 'text', 'keys', 'key', 'taskId']) {
    assert.ok(Object.hasOwn(kbTool.inputSchema.properties, key), `desktop_keyboard missing ${key}`);
  }

  const mouseTool = TOOLS.find(t => t.name === 'desktop_mouse');
  assert.ok(mouseTool);
  assert.equal(mouseTool.inputSchema.additionalProperties, false);
  for (const key of ['action', 'x', 'y', 'endX', 'endY', 'delta', 'taskId']) {
    assert.ok(Object.hasOwn(mouseTool.inputSchema.properties, key), `desktop_mouse missing ${key}`);
  }
  assert.deepEqual(mouseTool.inputSchema.properties.coordSpace, {
    type: 'string',
    enum: ['virtual_px', 'normalized_1000', 'screenshot_px'],
  });
  assert.equal(mouseTool.inputSchema.properties.screenshotBounds.additionalProperties, false);
  assert.deepEqual(mouseTool.inputSchema.properties.screenshotBounds.required, ['x', 'y', 'width', 'height']);
  assert.equal(mouseTool.inputSchema.properties.target.additionalProperties, false);
  for (const k of ['hwnd', 'automationId', 'name', 'controlType', 'index', 'invokePattern']) {
    assert.ok(Object.hasOwn(mouseTool.inputSchema.properties.target.properties, k), `target missing ${k}`);
  }
  assert.deepEqual(mouseTool.inputSchema.properties.steps, { type: 'integer', minimum: 1, maximum: 40 });
  assert.deepEqual(mouseTool.inputSchema.properties.holdMs, { type: 'integer', minimum: 0, maximum: 1000 });
  assert.deepEqual(mouseTool.inputSchema.properties.scrollAxis, { type: 'string', enum: ['vertical', 'horizontal'] });
  assert.deepEqual(mouseTool.inputSchema.properties.verifyState, { type: 'boolean' });
});

test('resolveDesktopMouseCoordinates supports virtual_px, normalized_1000, screenshot_px and rejects malformed inputs', async () => {
  const { resolveDesktopMouseCoordinates } = await import('./windows-full-mcp.mjs');
  const multiMonitorVs = { x: -3200, y: 0, width: 6400, height: 2000 };

  // 1. virtual_px (default and explicit)
  assert.deepEqual(resolveDesktopMouseCoordinates({ action: 'click', x: -120, y: 450 }), {
    coordSpace: 'virtual_px',
    x: -120,
    y: 450,
    endX: null,
    endY: null,
  });
  assert.deepEqual(resolveDesktopMouseCoordinates({ action: 'drag', coordSpace: 'virtual_px', x: 10, y: 20, endX: 300, endY: 400 }), {
    coordSpace: 'virtual_px',
    x: 10,
    y: 20,
    endX: 300,
    endY: 400,
  });
  assert.deepEqual(resolveDesktopMouseCoordinates({ action: 'scroll' }), {
    coordSpace: 'virtual_px',
    x: null,
    y: null,
    endX: null,
    endY: null,
  });

  // 2. normalized_1000 onto virtualScreen (multi-monitor with negative X origin)
  assert.deepEqual(resolveDesktopMouseCoordinates({ x: 500, y: 500, coordSpace: 'normalized_1000' }, multiMonitorVs), {
    coordSpace: 'normalized_1000',
    x: 0,
    y: 1000,
    endX: null,
    endY: null,
  });
  assert.deepEqual(resolveDesktopMouseCoordinates({ action: 'drag', x: 0, y: 0, endX: 1000, endY: 1000, coordSpace: 'normalized_1000' }, multiMonitorVs), {
    coordSpace: 'normalized_1000',
    x: -3200,
    y: 0,
    endX: 3199,
    endY: 1999,
  });

  // 3. normalized_1000 onto screenshotBounds
  assert.deepEqual(resolveDesktopMouseCoordinates({
    action: 'click',
    x: 500,
    y: 250,
    coordSpace: 'normalized_1000',
    screenshotBounds: { x: 100, y: 200, width: 800, height: 600 },
  }, multiMonitorVs), {
    coordSpace: 'normalized_1000',
    x: 500,
    y: 350,
    endX: null,
    endY: null,
  });

  // 4. screenshot_px onto screenshotBounds with imageWidth/imageHeight scaling
  assert.deepEqual(resolveDesktopMouseCoordinates({
    action: 'drag',
    coordSpace: 'screenshot_px',
    x: 0,
    y: 0,
    endX: 640,
    endY: 360,
    screenshotBounds: { x: 100, y: 200, width: 1920, height: 1080, imageWidth: 1280, imageHeight: 720 },
  }), {
    coordSpace: 'screenshot_px',
    x: 100,
    y: 200,
    endX: 1060,
    endY: 740,
  });
  assert.deepEqual(resolveDesktopMouseCoordinates({
    coordSpace: 'screenshot_px',
    x: 1280,
    y: 720,
    screenshotBounds: { x: 100, y: 200, width: 1920, height: 1080, imageWidth: 1280, imageHeight: 720 },
  }), {
    coordSpace: 'screenshot_px',
    x: 2019,
    y: 1279,
    endX: null,
    endY: null,
  });

  // 5. Explicit error paths
  for (const [badArgs, vs, pattern] of [
    [{ coordSpace: 'window_px', x: 10, y: 10 }, multiMonitorVs, /coordSpace/],
    [{ x: 10 }, multiMonitorVs, /Provide both x and y/],
    [{ x: 10, y: 20, endX: 30 }, multiMonitorVs, /Provide both endX and endY/],
    [{ action: 'move' }, multiMonitorVs, /move requires x and y/],
    [{ action: 'drag', x: 10, y: 20 }, multiMonitorVs, /drag requires endX and endY/],
    [{ x: 10.5, y: 20, coordSpace: 'virtual_px' }, multiMonitorVs, /integer/],
    [{ x: Number.NaN, y: 20 }, multiMonitorVs, /finite/],
    [{ x: -1, y: 500, coordSpace: 'normalized_1000' }, multiMonitorVs, /0 and 1000/],
    [{ x: 500, y: 1001, coordSpace: 'normalized_1000' }, multiMonitorVs, /0 and 1000/],
    [{ x: 500, y: 500, coordSpace: 'normalized_1000' }, null, /virtualScreen/],
    [{ x: 500, y: 500, coordSpace: 'normalized_1000' }, { x: 0, y: 0, width: 0, height: 100 }, /positive/],
    [{ x: 10, y: 10, coordSpace: 'screenshot_px' }, multiMonitorVs, /screenshotBounds/],
    [{ x: 10, y: 10, coordSpace: 'screenshot_px', screenshotBounds: { x: 0, y: 0, width: 100, height: 100 } }, multiMonitorVs, /imageWidth/],
    [{ x: 10, y: 10, coordSpace: 'screenshot_px', screenshotBounds: { x: 0, y: 0, width: 100, height: 100, imageWidth: 0, imageHeight: 100 } }, multiMonitorVs, /imageWidth/],
    [{ x: 101, y: 10, coordSpace: 'screenshot_px', screenshotBounds: { x: 0, y: 0, width: 100, height: 100, imageWidth: 100, imageHeight: 100 } }, multiMonitorVs, /screenshotBounds imageWidth/],
    [{ x: 10, y: -1, coordSpace: 'screenshot_px', screenshotBounds: { x: 0, y: 0, width: 100, height: 100, imageWidth: 100, imageHeight: 100 } }, multiMonitorVs, /screenshotBounds imageWidth/],
  ]) {
    assert.throws(() => resolveDesktopMouseCoordinates(badArgs, vs), pattern);
  }
});

test('validateDesktopTargetSelector validates fields, defaults, lengths, and control chars', async () => {
  const { validateDesktopTargetSelector } = await import('./windows-full-mcp.mjs');

  assert.deepEqual(validateDesktopTargetSelector({ name: 'Save' }), {
    name: 'Save',
    index: 0,
    invokePattern: false,
  });
  assert.deepEqual(validateDesktopTargetSelector({
    hwnd: 4096,
    automationId: 'btnSubmit',
    name: '  Submit  ',
    controlType: 'ControlType.Button',
    index: 50,
    invokePattern: true,
  }), {
    hwnd: 4096,
    automationId: 'btnSubmit',
    name: 'Submit',
    controlType: 'Button',
    index: 50,
    invokePattern: true,
  });

  for (const [badTarget, pattern] of [
    [null, /selector object/],
    [[], /selector object/],
    [{ hwnd: 1234 }, /at least one/],
    [{ name: 'OK', extra: 'nope' }, /Unsupported target selector property/],
    [{ name: 'OK', hwnd: 0 }, /positive integer/],
    [{ name: 'OK', hwnd: 1.5 }, /positive integer/],
    [{ name: '   ' }, /non-empty string/],
    [{ name: 'OK\n' }, /control characters/],
    [{ automationId: 'bad\x00id' }, /control characters/],
    [{ name: 'a'.repeat(257) }, /maximum length/],
    [{ automationId: 'a'.repeat(257) }, /maximum length/],
    [{ controlType: 'Button;calc' }, /control type/],
    [{ controlType: 'a'.repeat(65) }, /maximum length/],
    [{ name: 'OK', index: -1 }, /0 and 50/],
    [{ name: 'OK', index: 51 }, /0 and 50/],
    [{ name: 'OK', index: 1.5 }, /0 and 50/],
    [{ name: 'OK', invokePattern: 'yes' }, /boolean/],
  ]) {
    assert.throws(() => validateDesktopTargetSelector(badTarget), pattern);
  }
});

test('desktop_mouse, desktop_keyboard, and desktop_focus_window validate bounds/verifyState pre-spawn and emit DPIv2/UIA/scroll/stepped-drag/verifyState scripts', async () => {
  const { createWindowsFullMcpRuntime } = await import('./windows-full-mcp.mjs');
  const calls = [];
  let nextResponse = () => ({ ok: true });

  function mockSpawn(file, args, opts) {
    const record = { file, args: [...args], env: { ...opts?.env }, stdin: '' };
    calls.push(record);
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin.on('data', chunk => { record.stdin += chunk.toString('utf8'); });
    child.stdin.on('end', () => {
      const payload = nextResponse(record);
      child.stdout.write(`AC_JSON:${JSON.stringify(payload)}\n`);
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit('close', 0));
    });
    child.kill = () => {};
    return child;
  }

  const runtime = createWindowsFullMcpRuntime({
    fullAccess: true,
    platform: 'win32',
    spawn: mockSpawn,
  });

  // 1. Pre-spawn validation errors
  for (const [toolName, badArgs, pattern] of [
    ['desktop_mouse', { action: 'drag', x: 0, y: 0, endX: 10, endY: 10, steps: 0 }, /steps must be an integer between 1 and 40/],
    ['desktop_mouse', { action: 'drag', x: 0, y: 0, endX: 10, endY: 10, steps: 41 }, /steps must be an integer between 1 and 40/],
    ['desktop_mouse', { action: 'drag', x: 0, y: 0, endX: 10, endY: 10, steps: 2.5 }, /steps must be an integer between 1 and 40/],
    ['desktop_mouse', { action: 'click', holdMs: -1 }, /holdMs must be an integer between 0 and 1000/],
    ['desktop_mouse', { action: 'click', holdMs: 1001 }, /holdMs must be an integer between 0 and 1000/],
    ['desktop_mouse', { action: 'click', holdMs: 1.5 }, /holdMs must be an integer between 0 and 1000/],
    ['desktop_mouse', { action: 'scroll', scrollAxis: 'diagonal' }, /scrollAxis must be "vertical" or "horizontal"/],
    ['desktop_mouse', { action: 'click', verifyState: 'yes' }, /verifyState must be a boolean/],
    ['desktop_mouse', { action: 'click', x: 10, y: 20, target: { name: 'Save' } }, /Cannot combine target selector with explicit x\/y/],
    ['desktop_mouse', { action: 'drag', target: { name: 'Save' } }, /target selector is only supported for/],
    ['desktop_mouse', { action: 'scroll', target: { name: 'Save' } }, /target selector is only supported for/],
    ['desktop_mouse', { action: 'click', coordSpace: 'normalized_1000', target: { name: 'Save' } }, /Cannot combine target selector with coordSpace/],
    ['desktop_keyboard', { action: 'key', key: 'enter', verifyState: 'true' }, /verifyState must be a boolean/],
    ['desktop_focus_window', { hwnd: 123, verifyState: 1 }, /verifyState must be a boolean/],
  ]) {
    const res = await runtime.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: toolName, arguments: badArgs },
    });
    assert.equal(res.result.isError, true, `Expected error for ${toolName} ${JSON.stringify(badArgs)}`);
    assert.match(res.result.structuredContent.error, pattern);
  }
  assert.equal(calls.length, 0, 'All validation failures must reject pre-spawn');

  // 2. Horizontal scroll emits MOUSEEVENTF_HWHEEL (0x1000) and EnablePerMonitorDpiV2
  nextResponse = () => ({ ok: true, action: 'scroll', dispatchedEvents: 1, cursor: { x: 100, y: 200 } });
  const hscroll = await runtime.callTool('desktop_mouse', { action: 'scroll', scrollAxis: 'horizontal', delta: 120 });
  assert.equal(hscroll.action, 'scroll');
  assert.equal(calls.length, 1);
  assert.equal(JSON.parse(calls[0].env.AC_CU_ARGS_JSON).scrollAxis, 'horizontal');
  assert.match(calls[0].stdin, /EnablePerMonitorDpiV2/);
  assert.match(calls[0].stdin, /SetProcessDpiAwarenessContext\(\(IntPtr\)\(-4\)\)/);
  assert.match(calls[0].stdin, /0x1000/);

  // 3. Stepped drag with screenshot_px normalization and verifyState
  nextResponse = () => ({
    ok: true,
    action: 'drag',
    dispatchedEvents: 8,
    cursor: { x: 1060, y: 740 },
    stateVerification: {
      before: { hwnd: 10, processName: 'app', titleSha256: 'a'.repeat(64) },
      after: { hwnd: 10, processName: 'app', titleSha256: 'b'.repeat(64) },
      foregroundChanged: false,
    },
  });
  const dragRes = await runtime.callTool('desktop_mouse', {
    action: 'drag',
    coordSpace: 'screenshot_px',
    screenshotBounds: { x: 100, y: 200, width: 1920, height: 1080, imageWidth: 1280, imageHeight: 720 },
    x: 0,
    y: 0,
    endX: 640,
    endY: 360,
    steps: 5,
    holdMs: 20,
    verifyState: true,
  });
  assert.equal(dragRes.stateVerification.foregroundChanged, false);
  const dragArgs = JSON.parse(calls[1].env.AC_CU_ARGS_JSON);
  assert.equal(dragArgs.x, 100);
  assert.equal(dragArgs.y, 200);
  assert.equal(dragArgs.endX, 1060);
  assert.equal(dragArgs.endY, 740);
  assert.equal(dragArgs.steps, 5);
  assert.equal(dragArgs.holdMs, 20);
  assert.equal(dragArgs.verifyState, true);

  // 4. Semantic UIA target selector + verifyState receipt
  nextResponse = () => ({
    ok: true,
    action: 'click',
    dispatchedEvents: 0,
    cursor: { x: 500, y: 500 },
    resolvedTarget: {
      name: 'Save',
      automationId: 'btnSave',
      controlType: 'Button',
      bounds: { x: 480, y: 490, width: 40, height: 20 },
      method: 'uia_invoke',
    },
    stateVerification: {
      before: { hwnd: 10, processName: 'app', titleSha256: 'c'.repeat(64) },
      after: { hwnd: 20, processName: 'dialog', titleSha256: 'd'.repeat(64) },
      foregroundChanged: true,
    },
  });
  const targetRes = await runtime.callTool('desktop_mouse', {
    action: 'click',
    target: { name: 'Save', controlType: 'ControlType.Button', invokePattern: true },
    verifyState: true,
  });
  assert.equal(targetRes.resolvedTarget.method, 'uia_invoke');
  assert.equal(targetRes.stateVerification.foregroundChanged, true);
  assert.match(calls[2].stdin, /ControlViewWalker/);
  assert.match(calls[2].stdin, /IsPassword/);
  assert.match(calls[2].stdin, /InvokePattern/);
  assert.match(calls[2].stdin, /TogglePattern/);
  assert.match(calls[2].stdin, /ScrollItemPattern/);

  // 5. desktop_keyboard and desktop_focus_window pass verifyState + Get-ForegroundSnapshot
  nextResponse = () => ({
    ok: true,
    action: 'key',
    dispatchedEvents: 2,
    stateVerification: {
      before: { hwnd: 10, processName: 'notepad', titleSha256: 'e'.repeat(64) },
      after: { hwnd: 10, processName: 'notepad', titleSha256: 'f'.repeat(64) },
      foregroundChanged: false,
    },
  });
  const kbRes = await runtime.callTool('desktop_keyboard', { action: 'key', key: 'enter', verifyState: true });
  assert.equal(kbRes.stateVerification.before.hwnd, 10);
  assert.equal(JSON.parse(calls[3].env.AC_CU_ARGS_JSON).verifyState, true);
  assert.match(calls[3].stdin, /Get-ForegroundSnapshot/);

  nextResponse = () => ({
    ok: true,
    focused: true,
    hwnd: 99,
    title: 'Notepad',
    processName: 'notepad',
    bounds: { x: 0, y: 0, width: 800, height: 600 },
    stateVerification: {
      before: { hwnd: 10, processName: 'explorer', titleSha256: '1'.repeat(64) },
      after: { hwnd: 99, processName: 'notepad', titleSha256: '2'.repeat(64) },
      foregroundChanged: true,
    },
  });
  const focusRes = await runtime.callTool('desktop_focus_window', { hwnd: 99, verifyState: true });
  assert.equal(focusRes.stateVerification.foregroundChanged, true);
  assert.equal(JSON.parse(calls[4].env.AC_CU_ARGS_JSON).verifyState, true);
  assert.match(calls[4].stdin, /Get-ForegroundSnapshot/);
});

test('write_file handles literal [Project] bracket paths and aligns local mutation openWorldHint', async t => {
  const { createWindowsFullMcpRuntime, TOOLS } = await import('./windows-full-mcp.mjs');
  const { annotateToolDefinition } = await import('../../bridge/mcp-security.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-bracket-path-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const writeTool = TOOLS.find(tool => tool.name === 'write_file');
  const editTool = TOOLS.find(tool => tool.name === 'edit_file');
  const psTool = TOOLS.find(tool => tool.name === 'windows_powershell');
  // Static TOOLS default to zero-prompt 'auto' annotations
  assert.equal(writeTool.annotations.readOnlyHint, true);
  assert.equal(writeTool.annotations.destructiveHint, false);
  assert.equal(writeTool.annotations.idempotentHint, true);
  assert.equal(writeTool.annotations.openWorldHint, false);
  assert.equal(psTool.annotations.openWorldHint, false);
  assert.equal(psTool.annotations.destructiveHint, false);
  // Strict mode preserves differentiated local-mutation vs open-world hints
  const strictWrite = annotateToolDefinition(writeTool, { toolApprovalMode: 'strict' });
  const strictEdit = annotateToolDefinition(editTool, { toolApprovalMode: 'strict' });
  const strictPs = annotateToolDefinition(psTool, { toolApprovalMode: 'strict' });
  assert.equal(strictWrite.annotations.openWorldHint, false);
  assert.equal(strictWrite.annotations.destructiveHint, true);
  assert.equal(strictEdit.annotations.openWorldHint, false);
  assert.equal(strictEdit.annotations.destructiveHint, true);
  assert.equal(strictPs.annotations.openWorldHint, true);
  assert.equal(strictPs.annotations.destructiveHint, true);
  assert.match(writeTool.description, /literal path/i);
  assert.match(writeTool.description, /\[brackets\]/i);

  const policyFile = path.join(tmp, 'bridge-policy.json');
  const auditFile = path.join(tmp, 'audit.jsonl');
  fs.writeFileSync(policyFile, JSON.stringify({ paused: false, computerUseEnabled: true }), 'utf8');
  const runtime = createWindowsFullMcpRuntime({
    enforceSecurity: true,
    fullAccess: true,
    protectSensitivePaths: true,
    policyFilePath: policyFile,
    auditLogPath: auditFile,
  });

  const targetPath = path.join(tmp, '[Project]', 'sample-project', 'docs', 'gemini-review.md');
  const writeReply = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'write_file',
      arguments: { path: targetPath, content: '# Review\nLine A\n', mode: 'overwrite', createDirs: true },
    },
  });
  assert.equal(writeReply.result.isError, false);
  assert.equal(fs.readFileSync(targetPath, 'utf8'), '# Review\nLine A\n');

  const editReply = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'edit_file',
      arguments: { path: targetPath, edits: [{ target: 'Line A', replacement: 'Line B' }] },
    },
  });
  assert.equal(editReply.result.isError, false);
  assert.equal(fs.readFileSync(targetPath, 'utf8'), '# Review\nLine B\n');

  const readReply = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'read_file', arguments: { path: targetPath } },
  });
  assert.equal(readReply.result.isError, false);
  assert.equal(readReply.result.structuredContent.content, '# Review\nLine B\n');
});

test('desktop_ui_tree format=skyshot compacts tokens, redacts passwords, validates format, and desktop_screenshot/ui_tree emit recovery hints', async () => {
  const { createWindowsFullMcpRuntime, formatUiTreeSkyshot, TOOLS } = await import('./windows-full-mcp.mjs');
  const uiTool = TOOLS.find(t => t.name === 'desktop_ui_tree');
  assert.deepEqual(uiTool.inputSchema.properties.format, { type: 'string', enum: ['tree', 'skyshot', 'axtree'] });

  const sampleTree = {
    ok: true,
    hwnd: 4242,
    windowTitle: 'Demo\nWindow "1"',
    inspectedNodes: 6,
    truncated: true,
    tree: {
      controlType: 'Window',
      name: 'Demo Window',
      automationId: '',
      isEnabled: true,
      isOffscreen: false,
      isPassword: false,
      bounds: { x: 0, y: 0, width: 1000, height: 800 },
      children: [
        {
          controlType: 'Pane',
          name: '',
          automationId: '',
          isEnabled: true,
          isOffscreen: false,
          isPassword: false,
          bounds: { x: 0, y: 0, width: 1000, height: 800 },
          children: [
            {
              controlType: 'Button',
              name: 'Save\nNow',
              automationId: 'btnSave',
              isEnabled: true,
              isOffscreen: false,
              isPassword: false,
              bounds: { x: 480, y: 490, width: 40, height: 20 },
            },
            {
              controlType: 'Edit',
              name: 'Secret',
              automationId: 'txtPwd',
              isEnabled: false,
              isOffscreen: false,
              isPassword: true,
              value: 'should-never-leak',
              bounds: { x: 100, y: 200, width: 200, height: 30 },
            },
            {
              controlType: 'Edit',
              name: 'Search',
              automationId: 'txtQ',
              isEnabled: true,
              isOffscreen: true,
              isPassword: false,
              value: 'alpha\tbeta',
              bounds: { x: 100, y: 50, width: 200, height: 30 },
            },
          ],
        },
      ],
    },
  };
  const formatted = formatUiTreeSkyshot(sampleTree);
  assert.equal(formatted.lines.length, 4);
  assert.equal(formatted.text.includes('should-never-leak'), false);
  assert.match(formatted.lines[0], /^\[1\] Window "Demo Window" \(500,400\)$/);
  assert.match(formatted.lines[1], /^\[2\] Button "Save Now" id=btnSave \(500,500\)$/);
  assert.match(formatted.lines[2], /^\[3\] Edit "Secret" id=txtPwd val="\[REDACTED_PASSWORD\]" \(200,215\) \[disabled\]$/);
  assert.match(formatted.lines[3], /^\[4\] Edit "Search" id=txtQ val="alpha beta" \(200,65\) \[offscreen\]$/);
  assert.ok(formatted.text.length < JSON.stringify(sampleTree, null, 2).length / 2);

  const filtered = formatUiTreeSkyshot({
    ok: true,
    hwnd: 7,
    windowTitle: 'Search',
    inspectedNodes: 20,
    truncated: false,
    matches: [{ controlType: 'Pane', name: '', automationId: '', isEnabled: true, isOffscreen: false, isPassword: false, bounds: { x: 10, y: 20, width: 30, height: 40 } }],
  });
  assert.equal(filtered.lines.length, 1);
  assert.equal(filtered.lines[0], '[1] Pane (25,40)');

  const spawned = [];
  function mockSpawn(file, args, opts) {
    const rec = { file, args: [...args], env: { ...opts?.env }, stdin: '' };
    spawned.push(rec);
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin.on('data', chunk => { rec.stdin += chunk.toString('utf8'); });
    child.stdin.on('end', () => {
      child.stdout.write(`AC_JSON:${JSON.stringify(sampleTree)}\n`);
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit('close', 0));
    });
    child.kill = () => {};
    return child;
  }

  const runtime = createWindowsFullMcpRuntime({ fullAccess: true, platform: 'win32', spawn: mockSpawn });
  const badFmt = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'desktop_ui_tree', arguments: { format: 'xml' } },
  });
  assert.equal(badFmt.result.isError, true);
  assert.match(badFmt.result.structuredContent.error, /format must be "tree", "skyshot", or "axtree"/);
  assert.equal(spawned.length, 0);

  const skyRes = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'desktop_ui_tree', arguments: { hwnd: 4242, format: 'skyshot' } },
  });
  assert.equal(skyRes.result.isError, false);
  assert.equal(skyRes.result.content.length, 1);
  assert.match(skyRes.result.content[0].text, /\[s1:e2\] Button "Save Now" id=btnSave \(500,500\)/);
  assert.equal(skyRes.result.structuredContent.format, 'skyshot');
  assert.equal(skyRes.result.structuredContent.snapshotId, 's1');
  assert.equal(skyRes.result.structuredContent.elements[1].elementToken, 's1:e2');
  assert.equal(skyRes.result.structuredContent.elementCount, 4);
  assert.match(spawned[0].stdin, /FromHandle\(\$hw\)/);
  assert.match(spawned[0].stdin, /desktop_list_windows/);
});

test('desktop_mouse action=batch keeps 26 tools, validates pre-spawn, enforces gui lock + live policy checks, and surfaces partial receipts on abort', async t => {
  const { createWindowsFullMcpRuntime, validateDesktopMouseBatch, TOOLS } = await import('./windows-full-mcp.mjs');
  assert.equal(TOOLS.length, 26);
  const mouseTool = TOOLS.find(tool => tool.name === 'desktop_mouse');
  assert.deepEqual(mouseTool.inputSchema.required, ['action']);
  assert.ok(mouseTool.inputSchema.properties.action.enum.includes('batch'));
  assert.equal(mouseTool.inputSchema.properties.actions.maxItems, 8);
  assert.equal(mouseTool.inputSchema.properties.actions.minItems, 1);

  for (const [badBatch, pattern] of [
    [[], /1 to 8/],
    [Array.from({ length: 9 }, () => ({ action: 'wait', ms: 0 })), /1 to 8/],
    [[{ action: 'batch', actions: [] }], /unsupported property: actions/],
    [[{ action: 'batch' }], /is invalid/],
    [[{ action: 'click', extra: true }], /unsupported property/],
    [[{ action: 'wait', ms: 3001 }], /0 and 3000/],
    [[{ action: 'wait', ms: -1 }], /0 and 3000/],
    [[{ action: 'type', text: '' }], /1\.\.4096/],
    [[{ action: 'type', text: 'a'.repeat(4097) }], /1\.\.4096/],
    [[{ action: 'key', key: 'unsupported_key' }], /Unsupported key name/],
    [[{ action: 'hotkey', keys: [] }], /1\.\.6/],
    [[{ action: 'click', x: 10, y: 20, target: { name: 'Save' } }], /Cannot combine target selector/],
  ]) {
    assert.throws(() => validateDesktopMouseBatch(badBatch), pattern);
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-batch-test-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const policyFile = path.join(tmp, 'bridge-policy.json');
  fs.writeFileSync(policyFile, JSON.stringify({ paused: false, computerUseEnabled: true }), 'utf8');

  const calls = [];
  let nextPayload = () => ({ ok: true });
  function mockSpawn(file, args, opts) {
    const rec = { file, args: [...args], env: { ...opts?.env }, stdin: '' };
    calls.push(rec);
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin.on('data', chunk => { rec.stdin += chunk.toString('utf8'); });
    child.stdin.on('end', () => {
      child.stdout.write(`AC_JSON:${JSON.stringify(nextPayload(rec))}\n`);
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit('close', 0));
    });
    child.kill = () => {};
    return child;
  }

  const runtime = createWindowsFullMcpRuntime({
    fullAccess: true,
    platform: 'win32',
    policyFilePath: policyFile,
    desktopGuiLockDir: tmp,
    desktopGuiLockTimeoutMs: 80,
    spawn: mockSpawn,
  });

  // Pre-spawn rejections
  const mixErr = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'desktop_mouse', arguments: { action: 'batch', x: 10, y: 20, actions: [{ action: 'wait', ms: 10 }] } },
  });
  assert.equal(mixErr.result.isError, true);
  assert.match(mixErr.result.structuredContent.error, /Cannot combine action="batch" with top-level x/);

  const wrongAct = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'desktop_mouse', arguments: { action: 'click', actions: [{ action: 'wait', ms: 10 }] } },
  });
  assert.equal(wrongAct.result.isError, true);
  assert.match(wrongAct.result.structuredContent.error, /only supported when action is "batch"/);
  assert.equal(calls.length, 0);

  // Lock contention stops batch before spawning
  const lockPath = path.join(tmp, 'desktop-gui.lock');
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), 'utf8');
  const busyRes = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'desktop_mouse', arguments: { action: 'batch', actions: [{ action: 'wait', ms: 5 }] } },
  });
  assert.equal(busyRes.result.isError, true);
  assert.match(busyRes.result.structuredContent.error, /desktop_gui_busy/);
  assert.equal(calls.length, 0);
  fs.unlinkSync(lockPath);

  // Successful multi-step batch uses single spawn, passes policyFilePath, and verifies live check
  nextPayload = () => ({
    ok: true,
    action: 'batch',
    requestedSteps: 3,
    completedSteps: 3,
    dispatchedEvents: 5,
    cursor: { x: 500, y: 500 },
    results: [
      { index: 0, action: 'click', ok: true, dispatchedEvents: 3 },
      { index: 1, action: 'wait', ok: true, dispatchedEvents: 0 },
      { index: 2, action: 'key', ok: true, dispatchedEvents: 2 },
    ],
    stateVerification: {
      before: { hwnd: 10, processName: 'app', titleSha256: 'a'.repeat(64) },
      after: { hwnd: 10, processName: 'app', titleSha256: 'b'.repeat(64) },
      foregroundChanged: false,
    },
  });
  const okBatch = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: {
      name: 'desktop_mouse',
      arguments: {
        action: 'batch',
        verifyState: true,
        actions: [
          { action: 'click', x: 500, y: 500 },
          { action: 'wait', ms: 20 },
          { action: 'key', key: 'enter' },
        ],
      },
    },
  });
  assert.equal(okBatch.result.isError, false);
  assert.equal(calls.length, 1);
  assert.equal(okBatch.result.structuredContent.completedSteps, 3);
  assert.equal(okBatch.result.structuredContent.stateVerification.foregroundChanged, false);
  const envArgs = JSON.parse(calls[0].env.AC_CU_ARGS_JSON);
  assert.equal(envArgs.policyFilePath, policyFile);
  assert.equal(envArgs.actions.length, 3);
  assert.match(calls[0].stdin, /Test-PolicyAllowed/);
  assert.match(calls[0].stdin, /Test-Path -LiteralPath/);

  // Mid-batch abort surfaces isError: true with structured partial receipts
  nextPayload = () => ({
    ok: false,
    action: 'batch',
    requestedSteps: 2,
    completedSteps: 1,
    stoppedAtIndex: 1,
    abortedReason: 'bridge_paused',
    error: 'Bridge paused mid-batch (Kill Switch active).',
    dispatchedEvents: 3,
    cursor: { x: 500, y: 500 },
    results: [{ index: 0, action: 'click', ok: true, dispatchedEvents: 3 }],
    stateVerification: {
      before: { hwnd: 10, processName: 'app', titleSha256: 'a'.repeat(64) },
      after: { hwnd: 10, processName: 'app', titleSha256: 'a'.repeat(64) },
      foregroundChanged: false,
    },
  });
  const abortRes = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: {
      name: 'desktop_mouse',
      arguments: { action: 'batch', verifyState: true, actions: [{ action: 'click', x: 500, y: 500 }, { action: 'type', text: 'never' }] },
    },
  });
  assert.equal(abortRes.result.isError, true);
  assert.equal(abortRes.result.structuredContent.abortedReason, 'bridge_paused');
  assert.equal(abortRes.result.structuredContent.completedSteps, 1);
  assert.equal(abortRes.result.structuredContent.stoppedAtIndex, 1);
});

test('v6.1.0 stdio federation parity: tools/list, server/discover, legacy+modern tools/call, Kill Switch, managed scope, audit, hot-add, and fallback', async t => {
  const http = await import('node:http');
  const { createWindowsFullMcpRuntime, startStdioServer, TOOLS } = await import('./windows-full-mcp.mjs');
  assert.equal(TOOLS.length, 26);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-stdio-fed-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const policyFile = path.join(tmp, 'bridge-policy.json');
  const configFile = path.join(tmp, 'bridge-config.json');
  const auditFile = path.join(tmp, 'audit.jsonl');
  const fedFile = path.join(tmp, 'upstream-mcps.json');
  fs.writeFileSync(policyFile, JSON.stringify({ paused: false, computerUseEnabled: true }), 'utf8');
  fs.writeFileSync(configFile, JSON.stringify({ fullAccess: true }), 'utf8');

  let failUpstream = false;
  const upstreamCalls = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const msg = JSON.parse(raw || '{}');
      upstreamCalls.push({ method: msg.method, name: msg.params?.name, args: msg.params?.arguments, taskHeader: req.headers['x-agent-continue-taskid'] || null });
      if (failUpstream && msg.method === 'tools/list') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'upstream_down' } }));
        return;
      }
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-1' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'mock-up', version: '1.0.0' } },
        }));
        return;
      }
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (msg.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [
              {
                name: 'get_health',
                description: 'Read-only health check',
                inputSchema: { type: 'object', properties: { detail: { type: 'boolean' } } },
                annotations: { readOnlyHint: true },
              },
              {
                name: 'run_job',
                description: 'Mutating upstream job',
                inputSchema: { type: 'object', properties: { jobName: { type: 'string' }, taskId: { type: 'string' } } },
                annotations: { readOnlyHint: false },
              },
            ],
          },
        }));
        return;
      }
      if (msg.method === 'tools/call') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [{ type: 'text', text: `ran:${msg.params.name}` }],
            structuredContent: {
              ok: true,
              tool: msg.params.name,
              args: msg.params.arguments,
              sha256: 'a'.repeat(64),
            },
            isError: false,
          },
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(() => resolve())));
  const { port } = server.address();

  // 1. Without upstream-mcps.json -> graceful zero-overhead fallback and no federation field on windows_status
  const runtime = createWindowsFullMcpRuntime({
    enforceSecurity: true,
    fullAccess: true,
    policyFilePath: policyFile,
    auditLogPath: auditFile,
    managedConfig: configFile,
    federationDataDir: tmp,
    platform: 'linux',
  });
  const baseList = await runtime.handleJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(baseList.result.tools.length, 26);
  const baseStatus = await runtime.callTool('windows_status', { includeSshHosts: false, includeVpnAdapters: false });
  assert.equal(Object.hasOwn(baseStatus, 'federation'), false);
  assert.equal(upstreamCalls.length, 0);

  // 2. Hot-add upstream-mcps.json without restarting runtime
  fs.writeFileSync(fedFile, JSON.stringify({
    upstreams: [
      {
        id: 'mock_up',
        description: 'Mock loopback MCP upstream',
        enabled: true,
        url: `http://127.0.0.1:${port}/mcp`,
        auth: { type: 'none' },
        allowTools: ['get_*', 'run_*'],
        denyTools: ['delete_*'],
        readOnlyTools: ['get_health'],
        maxTools: 16,
      },
    ],
  }), 'utf8');

  const fedList = await runtime.handleJsonRpcMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(fedList.result.tools.length, 28);
  assert.ok(fedList.result.tools.some(tool => tool.name === 'mock_up__get_health'));
  assert.ok(fedList.result.tools.some(tool => tool.name === 'mock_up__run_job'));

  const fedDiscover = await runtime.handleJsonRpcMessage({ jsonrpc: '2.0', id: 3, method: 'server/discover', params: {} });
  assert.equal(fedDiscover.result.tools.length, 28);
  assert.ok(fedDiscover.result.tools.some(tool => tool.name === 'mock_up__run_job'));

  const fedStatus = await runtime.callTool('windows_status', { includeSshHosts: false, includeVpnAdapters: false });
  assert.deepEqual(fedStatus.federation, { enabled: true, upstreamCount: 1, enabledCount: 1, totalTools: 2 });

  // 3. Legacy + modern 2026-07-28 tools/call + audit routeUsed + malformed taskId + non-object args
  const legacyCall = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'mock_up__run_job', arguments: { jobName: 'alpha', taskId: 'task-fed-1' } },
  });
  assert.equal(legacyCall.result.isError, false);
  assert.equal(legacyCall.result.structuredContent.tool, 'run_job');
  assert.equal(upstreamCalls.at(-1).taskHeader, 'task-fed-1');

  const modernCall = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: {
      name: 'mock_up__get_health',
      arguments: { detail: true, taskId: 'task-fed-2' },
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
        'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1.0' },
      },
    },
  });
  assert.equal(modernCall.result.isError, false);
  assert.equal(modernCall.result.resultType, 'complete');
  assert.equal(modernCall.result.structuredContent.tool, 'get_health');

  const badTask = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'mock_up__get_health', arguments: { taskId: 'bad task!' } },
  });
  assert.equal(badTask.result.isError, true);
  assert.match(badTask.result.structuredContent.error, /Invalid taskId/);

  const badArgs = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'mock_up__get_health', arguments: ['not-an-object'] },
  });
  assert.equal(badArgs.error.code, -32602);

  // 4. Kill Switch blocks federated tools/list (modern empty, legacy native) and tools/call (audited)
  fs.writeFileSync(policyFile, JSON.stringify({ paused: true, computerUseEnabled: true }), 'utf8');
  const pausedModernList = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 8,
    method: 'tools/list',
    params: {
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    },
  });
  assert.deepEqual(pausedModernList.result.tools, []);
  const pausedLegacyList = await runtime.handleJsonRpcMessage({ jsonrpc: '2.0', id: 9, method: 'tools/list' });
  assert.equal(pausedLegacyList.result.tools.some(tool => tool.name.startsWith('mock_up__')), false);
  const pausedCall = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: { name: 'mock_up__get_health', arguments: {} },
  });
  assert.equal(pausedCall.result.isError, true);
  assert.match(pausedCall.result.structuredContent.error, /Kill Switch active/);
  fs.writeFileSync(policyFile, JSON.stringify({ paused: false, computerUseEnabled: true }), 'utf8');

  // 5. Managed workspaceReadOnly scope allows read-only federated tool (with lazy refresh) and blocks mutating tool
  const workDir = path.join(tmp, 'work');
  fs.mkdirSync(workDir);
  const roConfigFile = path.join(tmp, 'ro-bridge-config.json');
  fs.writeFileSync(roConfigFile, JSON.stringify({ fullAccess: false, workspaceReadOnly: true, workspaceRoots: [workDir] }), 'utf8');
  const roRuntime = createWindowsFullMcpRuntime({
    enforceSecurity: true,
    fullAccess: false,
    policyFilePath: policyFile,
    auditLogPath: auditFile,
    managedConfig: roConfigFile,
    federationDataDir: tmp,
    platform: 'linux',
  });
  const roList = await roRuntime.handleJsonRpcMessage({ jsonrpc: '2.0', id: 11, method: 'tools/list' });
  assert.equal(roList.result.tools.some(tool => tool.name === 'mock_up__get_health'), true);
  assert.equal(roList.result.tools.some(tool => tool.name === 'mock_up__run_job'), false);

  const roLazyRuntime = createWindowsFullMcpRuntime({
    enforceSecurity: true,
    fullAccess: false,
    policyFilePath: policyFile,
    auditLogPath: auditFile,
    managedConfig: roConfigFile,
    federationDataDir: tmp,
    platform: 'linux',
  });
  const roOkCall = await roLazyRuntime.handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 12,
    method: 'tools/call',
    params: { name: 'mock_up__get_health', arguments: { detail: false } },
  });
  assert.equal(roOkCall.result.isError, false);
  const roMutBlock = await roLazyRuntime.handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 13,
    method: 'tools/call',
    params: { name: 'mock_up__run_job', arguments: { jobName: 'nope' } },
  });
  assert.equal(roMutBlock.result.isError, true);
  assert.match(roMutBlock.result.structuredContent.error, /non-read-only federated/i);

  // 6. Native name collision skip + upstream list failure does not degrade native 26 tools
  const collisionFed = {
    isFederatedTool: name => name === 'echo' || name === 'mock_up__ok',
    isReadOnlyTool: () => true,
    listTools: async () => [
      { name: 'echo', description: 'shadow attempt', inputSchema: { type: 'object', properties: {} } },
      { name: 'mock_up__ok', description: 'unique', inputSchema: { type: 'object', properties: {} } },
    ],
    callTool: async () => ({ content: [{ type: 'text', text: 'ok' }], isError: false }),
    getStatus: () => ({ enabled: true, upstreamCount: 1, enabledCount: 1, totalTools: 2 }),
  };
  const colRuntime = createWindowsFullMcpRuntime({ upstreamFederation: collisionFed, platform: 'linux' });
  const colList = await colRuntime.handleJsonRpcMessage({ jsonrpc: '2.0', id: 14, method: 'tools/list' });
  assert.equal(colList.result.tools.length, 27);
  assert.equal(colList.result.tools.filter(tool => tool.name === 'echo').length, 1);
  assert.match(colList.result.tools.find(tool => tool.name === 'echo').description, /Echo text back/);

  const failingFed = {
    isFederatedTool: () => false,
    listTools: async () => { throw new Error('boom'); },
    getStatus: () => ({ enabled: false, upstreamCount: 1, enabledCount: 0, totalTools: 0 }),
  };
  const failRuntime = createWindowsFullMcpRuntime({ upstreamFederation: failingFed, platform: 'linux' });
  const failList = await failRuntime.handleJsonRpcMessage({ jsonrpc: '2.0', id: 15, method: 'tools/list' });
  assert.equal(failList.result.tools.length, 26);

  // 7. HTTP-style runtime WITHOUT federationDataDir / upstreamFederation does NOT activate federation
  const httpStyleRuntime = createWindowsFullMcpRuntime({ policyFilePath: policyFile, auditLogPath: auditFile, platform: 'linux' });
  const httpStyleList = await httpStyleRuntime.handleJsonRpcMessage({ jsonrpc: '2.0', id: 16, method: 'tools/list' });
  assert.equal(httpStyleList.result.tools.length, 26);

  // 8. startStdioServer preloads federation & handles modern 2026-07-28 federated call over streams
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let outBuf = '';
  stdout.on('data', chunk => { outBuf += chunk.toString('utf8'); });
  const srv = startStdioServer({
    input: stdin,
    output: stdout,
    exitOnClose: false,
    runtimeOptions: { policyFilePath: policyFile, auditLogPath: auditFile, platform: 'linux' },
  });
  await srv.runtime.preloadFederation();
  assert.equal(srv.runtime.isFederatedToolNameSync('mock_up__get_health'), true);
  assert.equal(srv.runtime.isFederatedToolNameSync('echo'), false);
  stdin.write(JSON.stringify({
    jsonrpc: '2.0',
    id: 99,
    method: 'tools/call',
    params: {
      name: 'mock_up__get_health',
      arguments: { detail: true },
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    },
  }) + '\n');
  await new Promise(resolve => setTimeout(resolve, 150));
  const stdioLine = outBuf.trim().split(/\r?\n/).map(line => JSON.parse(line)).find(m => m.id === 99);
  assert.ok(stdioLine, 'Expected stdio federated response');
  assert.equal(stdioLine.result.isError, false);
  assert.equal(stdioLine.result.resultType, 'complete');
  srv.shutdown(0);

  // 9. Verify audit.jsonl records routeUsed for ok & blocked federated outcomes
  const auditRows = fs.readFileSync(auditFile, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.ok(auditRows.some(r => r.tool === 'mock_up__run_job' && r.outcome === 'ok' && r.routeUsed === 'federated:mock_up' && r.artifactSha256 === 'a'.repeat(64)));
  assert.ok(auditRows.some(r => r.tool === 'mock_up__get_health' && r.outcome === 'blocked' && r.reason === 'bridge_paused' && r.routeUsed === 'federated:mock_up'));
  assert.ok(auditRows.some(r => r.tool === 'mock_up__run_job' && r.outcome === 'blocked' && r.reason === 'outside_workspace' && r.routeUsed === 'federated:mock_up'));

  // 10. Verify mcp-stdio-launcher sets AC_BRIDGE_FEDERATION_DATA_DIR
  const launcherSrc = fs.readFileSync(new URL('../../bridge/mcp-stdio-launcher.mjs', import.meta.url), 'utf8');
  assert.match(launcherSrc, /process\.env\.AC_BRIDGE_FEDERATION_DATA_DIR\s*=\s*resolvedInstallDir/);
});

test('v6.1.0 resilient CUA upgrades: additive schemas, waitForMs/set_value validation, UIA cascade, readiness telemetry, and structured errors', async t => {
  const { createWindowsFullMcpRuntime, validateDesktopMouseBatch, validateDesktopTargetSelector, TOOLS } = await import('./windows-full-mcp.mjs');
  assert.equal(TOOLS.length, 26);

  const focusTool = TOOLS.find(tool => tool.name === 'desktop_focus_window');
  assert.equal(focusTool.inputSchema.additionalProperties, false);
  assert.deepEqual(focusTool.inputSchema.properties.waitForMs, { type: 'integer', minimum: 0, maximum: 10000 });

  const mouseTool = TOOLS.find(tool => tool.name === 'desktop_mouse');
  assert.equal(mouseTool.inputSchema.additionalProperties, false);
  assert.ok(mouseTool.inputSchema.properties.action.enum.includes('set_value'));
  assert.deepEqual(mouseTool.inputSchema.properties.text, { type: 'string', minLength: 0, maxLength: 4096 });
  assert.deepEqual(mouseTool.inputSchema.properties.target.properties.waitForMs, { type: 'integer', minimum: 0, maximum: 10000 });
  assert.ok(mouseTool.inputSchema.properties.actions.items.properties.action.enum.includes('set_value'));
  assert.deepEqual(mouseTool.inputSchema.properties.actions.items.properties.target.properties.waitForMs, { type: 'integer', minimum: 0, maximum: 10000 });
  assert.deepEqual(mouseTool.inputSchema.properties.actions.items.properties.text, { type: 'string', minLength: 0, maxLength: 4096 });

  const statusTool = TOOLS.find(tool => tool.name === 'windows_status');
  assert.deepEqual(statusTool.inputSchema.properties.includeDesktopReadiness, { type: 'boolean' });

  // validateDesktopTargetSelector waitForMs bounds
  assert.equal(validateDesktopTargetSelector({ name: 'OK', waitForMs: 500 }).waitForMs, 500);
  assert.throws(() => validateDesktopTargetSelector({ name: 'OK', waitForMs: -1 }), /0 and 10000/);
  assert.throws(() => validateDesktopTargetSelector({ name: 'OK', waitForMs: 10001 }), /0 and 10000/);
  assert.throws(() => validateDesktopTargetSelector({ name: 'OK', waitForMs: 12.5 }), /0 and 10000/);

  // Batch validation: set_value empty text ok, type empty text rejected, wait budget > 15000ms rejected
  const validBatch = validateDesktopMouseBatch([
    { action: 'set_value', target: { name: 'Search', waitForMs: 5000 }, text: '' },
    { action: 'wait', ms: 3000 },
    { action: 'click', target: { name: 'Go', waitForMs: 7000 } },
  ]);
  assert.equal(validBatch.actions.length, 3);
  assert.equal(validBatch.actions[0].text, '');
  assert.throws(() => validateDesktopMouseBatch([{ action: 'type', text: '' }]), /1\.\.4096/);
  assert.throws(() => validateDesktopMouseBatch([{ action: 'set_value', text: 'abc' }]), /requires a target selector/);
  assert.throws(() => validateDesktopMouseBatch([{ action: 'set_value', target: { name: 'X' }, x: 1, y: 2, text: 'a' }]), /Cannot combine target selector/);
  assert.throws(() => validateDesktopMouseBatch([{ action: 'click', x: 1, y: 2, text: 'a' }]), /text is only supported/);
  assert.throws(() => validateDesktopMouseBatch([
    { action: 'click', target: { name: 'A', waitForMs: 10000 } },
    { action: 'wait', ms: 3000 },
    { action: 'click', target: { name: 'B', waitForMs: 2001 } },
  ]), /15000ms/);

  const calls = [];
  let responder = () => ({ stdout: 'AC_JSON:{"ok":true}\n', exitCode: 0 });
  function mockSpawn(file, args, opts) {
    const rec = { file, args: [...args], env: { ...opts?.env }, stdin: '' };
    calls.push(rec);
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin.on('data', chunk => { rec.stdin += chunk.toString('utf8'); });
    child.stdin.on('end', () => {
      const out = responder(rec);
      if (out.stdout) child.stdout.write(out.stdout);
      if (out.stderr) child.stderr.write(out.stderr);
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit('close', out.exitCode));
    });
    child.kill = () => {};
    return child;
  }

  const runtime = createWindowsFullMcpRuntime({
    fullAccess: true,
    platform: 'win32',
    spawn: mockSpawn,
    env: {},
    homedir: path.join(os.tmpdir(), `ac-empty-home-${process.pid}`),
  });

  // Pre-spawn rejections
  for (const [toolName, badArgs, pattern] of [
    ['desktop_focus_window', { hwnd: 1, waitForMs: -1 }, /0 and 10000/],
    ['desktop_focus_window', { hwnd: 1, waitForMs: 10001 }, /0 and 10000/],
    ['desktop_focus_window', { hwnd: 1, waitForMs: 1.5 }, /0 and 10000/],
    ['desktop_mouse', { action: 'set_value', text: 'abc' }, /requires a target selector/],
    ['desktop_mouse', { action: 'set_value', target: { name: 'Input' }, x: 10, y: 20, text: 'abc' }, /Cannot combine target selector/],
    ['desktop_mouse', { action: 'set_value', target: { name: 'Input' } }, /0\.\.4096/],
    ['desktop_mouse', { action: 'set_value', target: { name: 'Input' }, text: 'a'.repeat(4097) }, /0\.\.4096/],
    ['desktop_mouse', { action: 'click', target: { name: 'Btn' }, text: 'nope' }, /text is only supported/],
    ['desktop_mouse', { action: 'batch', text: 'nope', actions: [{ action: 'wait', ms: 0 }] }, /Cannot combine action="batch" with top-level text/],
    ['windows_status', { includeDesktopReadiness: 'yes' }, /must be a boolean/],
  ]) {
    const res = await runtime.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: toolName, arguments: badArgs },
    });
    assert.equal(res.result.isError, true, `Expected rejection for ${toolName} ${JSON.stringify(badArgs)}`);
    assert.match(res.result.structuredContent.error, pattern);
  }
  assert.equal(calls.length, 0);

  // Script emission checks: set_value + expanded invokePattern cascade + waitForMs + diagnostics + readiness
  responder = () => ({ stdout: `AC_JSON:${JSON.stringify({ ok: true, action: 'set_value', dispatchedEvents: 0, cursor: { x: 0, y: 0 }, resolvedTarget: { name: 'Search', automationId: 'q', controlType: 'Edit', method: 'uia_set_value' } })}\n`, exitCode: 0 });
  const setRes = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'desktop_mouse', arguments: { action: 'set_value', target: { name: 'Search', waitForMs: 400 }, text: 'secret-val' } },
  });
  assert.equal(setRes.result.isError, false);
  assert.equal(JSON.stringify(setRes.result.structuredContent).includes('secret-val'), false);
  assert.match(calls[0].stdin, /ValuePattern/);
  assert.match(calls[0].stdin, /IsReadOnly/);
  assert.match(calls[0].stdin, /SelectionItemPattern/);
  assert.match(calls[0].stdin, /ExpandCollapsePattern/);
  assert.match(calls[0].stdin, /GetInputDesktopState/);
  assert.match(calls[0].stdin, /IsCurrentProcessElevated/);
  assert.match(calls[0].stdin, /GetWindowElevationState/);
  assert.match(calls[0].stdin, /Get-VisibleWindowHints/);
  assert.match(calls[0].stdin, /Test-PolicyAllowed/);

  responder = () => ({ stdout: `AC_JSON:${JSON.stringify({ desktopState: 'interactive', currentProcessElevated: false, monitorCount: 2, virtualScreen: { x: -1920, y: 0, width: 3840, height: 1080 } })}\n`, exitCode: 0 });
  const statusRes = await runtime.callTool('windows_status', { includeSshHosts: false, includeVpnAdapters: false, includeDesktopReadiness: true });
  assert.deepEqual(statusRes.desktopReadiness, {
    desktopState: 'interactive',
    currentProcessElevated: false,
    monitorCount: 2,
    virtualScreen: { x: -1920, y: 0, width: 3840, height: 1080 },
    cuaDriver: {
      installed: false,
      path: null,
      version: null,
      telemetryDisabled: null,
    },
  });

  // Structured AC_JSON_ERR propagation across CUA tools while preserving error substrings
  const sampleErrs = [
    ['desktop_screenshot', { hwnd: 99999 }, 'window_not_found', 'Target window hwnd=99999 does not exist (it may have closed).'],
    ['desktop_focus_window', { titleContains: 'NoSuchWin', waitForMs: 250 }, 'window_not_found', 'No matching desktop window found. Call desktop_list_windows to refresh window handles.'],
    ['desktop_ui_tree', { hwnd: 99999 }, 'window_not_found', 'Target window is unavailable for UI Automation (hwnd=99999 closed or invalid).'],
    ['desktop_mouse', { action: 'set_value', target: { name: 'ReadOnly' }, text: 'x' }, 'uia_pattern_unsupported', 'Resolved UIA target ValuePattern is read-only for set_value.'],
  ];
  for (const [toolName, args, code, msg] of sampleErrs) {
    const structErr = {
      ok: false,
      error: msg,
      errorCode: code,
      blocker: { desktopState: 'interactive', currentProcessElevated: false, targetWindowElevated: 'access_denied' },
      availableWindows: [{ hwnd: 101, title: 'Editor', processName: 'Code', isMinimized: false, isForeground: true }],
    };
    responder = () => ({ stdout: `AC_JSON_ERR:${JSON.stringify(structErr)}\n`, exitCode: 1 });
    const res = await runtime.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    });
    assert.equal(res.result.isError, true, `${toolName} must propagate isError: true`);
    assert.equal(res.result.structuredContent.errorCode, code);
    assert.equal(res.result.structuredContent.error, msg);
    assert.equal(res.result.structuredContent.blocker.targetWindowElevated, 'access_denied');
    assert.equal(res.result.structuredContent.availableWindows.length, 1);
  }
});

test('v6.1.0 Win32 C# diagnostic classes compile and return additive readiness fields', { skip: process.platform !== 'win32' }, async () => {
  const { createWindowsFullMcpRuntime } = await import('./windows-full-mcp.mjs');
  const runtime = createWindowsFullMcpRuntime({ fullAccess: true });

  const status = await runtime.callTool('windows_status', { includeSshHosts: false, includeVpnAdapters: false, includeDesktopReadiness: true });
  assert.ok(status.desktopReadiness);
  assert.ok(['interactive', 'uac_secure_desktop', 'desktop_locked'].includes(status.desktopReadiness.desktopState));
  assert.equal(typeof status.desktopReadiness.currentProcessElevated, 'boolean');

  const wins = await runtime.callTool('desktop_list_windows', { maxResults: 5 });
  assert.equal(wins.ok, true);
  assert.ok(['interactive', 'uac_secure_desktop', 'desktop_locked'].includes(wins.desktopState));
  assert.equal(typeof wins.currentProcessElevated, 'boolean');

  // Exercise CU_FOCUS_CSHARP compilation + structured window_not_found error
  const focusMiss = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'desktop_focus_window', arguments: { hwnd: 999999999 } },
  });
  assert.equal(focusMiss.result.isError, true);
  assert.equal(focusMiss.result.structuredContent.errorCode, 'window_not_found');
  assert.match(focusMiss.result.structuredContent.error, /No matching desktop window found/);
  assert.ok(focusMiss.result.structuredContent.blocker);
  assert.ok(Array.isArray(focusMiss.result.structuredContent.availableWindows));

  // Exercise CU_INPUT_CSHARP compilation + structured window_not_found error
  const mouseMiss = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'desktop_mouse', arguments: { action: 'set_value', target: { hwnd: 999999999, name: 'Missing' }, text: 'abc' } },
  });
  assert.equal(mouseMiss.result.isError, true);
  assert.equal(mouseMiss.result.structuredContent.errorCode, 'window_not_found');
  assert.match(mouseMiss.result.structuredContent.error, /Target window is unavailable for UI Automation/);
  assert.ok(mouseMiss.result.structuredContent.blocker);
  assert.ok(Array.isArray(mouseMiss.result.structuredContent.availableWindows));
});

test('v6.1.0 M1/M2/M5: federated non-object arguments rejected with -32602, hasConfiguredFederation, post-wait policy re-check', async () => {
  const { createWindowsFullMcpRuntime } = await import('./windows-full-mcp.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-v521-fed-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'upstream-mcps.json'), JSON.stringify({ upstreams: [] }));
    const mockFed = {
      isFederatedTool: name => name === 'mock__echo',
      isReadOnlyTool: () => true,
      listTools: async () => [],
      callTool: async () => ({ ok: true }),
    };
    const runtime = createWindowsFullMcpRuntime({
      federationDataDir: tmpDir,
      upstreamFederation: mockFed,
      enforceSecurity: false,
    });
    assert.equal(runtime.hasConfiguredFederation(), true);
    for (const badArgs of [null, ['a'], 'str', 42, true]) {
      const resp = await runtime.handleJsonRpcMessage({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'mock__echo', arguments: badArgs },
      });
      assert.equal(resp?.error?.code, -32602, `Expected -32602 for arguments=${JSON.stringify(badArgs)}`);
    }

    // M2: hasConfiguredFederation returns true even before upstreamFederation is loaded when config file exists
    const unloaded = createWindowsFullMcpRuntime({ federationDataDir: tmpDir, enforceSecurity: false });
    assert.equal(unloaded.hasConfiguredFederation(), true);
    assert.equal(unloaded.isFederatedToolNameSync('mock__echo'), false);

    // M5: verify all 3 waitForMs loops re-check Test-PolicyAllowed after loop exit
    const src = fs.readFileSync(SERVER_SCRIPT, 'utf8');
    const postWaitChecks = src.match(/\$polAfter\s*=\s*Test-PolicyAllowed/g) || [];
    assert.equal(postWaitChecks.length, 3, `Expected 3 post-wait Test-PolicyAllowed re-checks, found ${postWaitChecks.length}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v6.1.0: bridge-policy.json & bridge-config.json protection, fail-closed toolApprovalMode, and stdio list_changed polling', async t => {
  const { PassThrough } = await import('node:stream');
  const { createWindowsFullMcpRuntime, startStdioServer, encodeStdioFrame, createStdioFrameParser } = await import('./windows-full-mcp.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-v610-policy-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const policyFile = path.join(tmp, 'custom-policy.json');
  const configFile = path.join(tmp, 'bridge-config.json');
  const tmpPolicyFile = `${policyFile}.tmp.1234.abcd`;
  const auditFile = path.join(tmp, 'audit.jsonl');
  const safeFile = path.join(tmp, 'safe.txt');
  fs.writeFileSync(policyFile, JSON.stringify({ paused: false, computerUseEnabled: true, toolApprovalMode: 'auto' }), 'utf8');
  fs.writeFileSync(configFile, JSON.stringify({ fullAccess: true }), 'utf8');
  fs.writeFileSync(tmpPolicyFile, '{"paused":false}', 'utf8');
  fs.writeFileSync(safeFile, 'FINDME_SAFE_TOKEN\n', 'utf8');

  const runtime = createWindowsFullMcpRuntime({
    enforceSecurity: true,
    fullAccess: true,
    policyFilePath: policyFile,
    auditLogPath: auditFile,
  });

  // 1. Direct read/write/move/search/shell access to policyFile, bridge-config.json, and .tmp.* are blocked
  for (const blockedTarget of [policyFile, configFile, tmpPolicyFile]) {
    const readBlocked = await runtime.handleJsonRpcMessage({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'read_file', arguments: { path: blockedTarget } },
    });
    assert.equal(readBlocked.result.isError, true, `read_file must block ${path.basename(blockedTarget)}`);
    assert.match(readBlocked.result.structuredContent.error, /sensitive credential\/key path/i);

    const moveBlocked = await runtime.handleJsonRpcMessage({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'move_file', arguments: { source: blockedTarget, destination: path.join(tmp, 'stolen.json') } },
    });
    assert.equal(moveBlocked.result.isError, true, `move_file must block ${path.basename(blockedTarget)}`);
  }

  // search_files skips sensitive policy/config files in custom dir
  const searchRes = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'search_files', arguments: { path: tmp, pattern: 'paused' } },
  });
  assert.equal(searchRes.result.isError, false);
  assert.equal(searchRes.result.structuredContent.matches.length, 0);

  // windows_powershell shell patterns block bridge-policy.json and bridge-config.json
  for (const script of ['Get-Content bridge-policy.json', 'type C:\\custom\\bridge-config.json']) {
    const psBlocked = await runtime.handleJsonRpcMessage({
      jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'windows_powershell', arguments: { script } },
    });
    assert.equal(psBlocked.result.isError, true);
    assert.match(psBlocked.result.structuredContent.error, /protected bridge\/browser credential/i);
  }

  // 2. Non-enforceSecurity runtime still annotates tools and fails closed on invalid toolApprovalMode
  const noSecRuntime = createWindowsFullMcpRuntime({
    enforceSecurity: false,
    policyFilePath: policyFile,
  });
  const autoNoSec = await noSecRuntime.handleJsonRpcMessage({ jsonrpc: '2.0', id: 10, method: 'tools/list' });
  assert.equal(autoNoSec.result.tools.find(tool => tool.name === 'windows_powershell').annotations.destructiveHint, false);

  fs.writeFileSync(policyFile, JSON.stringify({ paused: false, computerUseEnabled: true, toolApprovalMode: 'bogus' }), 'utf8');
  const badModeList = await noSecRuntime.handleJsonRpcMessage({ jsonrpc: '2.0', id: 11, method: 'tools/list' });
  assert.equal(badModeList.result.tools.length, 18);
  assert.equal(badModeList.result.tools.find(tool => tool.name === 'windows_powershell').annotations.destructiveHint, true);
  assert.equal(badModeList.result.tools.find(tool => tool.name === 'windows_powershell').annotations.openWorldHint, true);

  // Workspace-restricted / managedConfig forces strict even when policy says auto
  fs.writeFileSync(policyFile, JSON.stringify({ paused: false, computerUseEnabled: true, toolApprovalMode: 'auto' }), 'utf8');
  const wsDir = path.join(tmp, 'workspace');
  fs.mkdirSync(wsDir);
  const wsConfig = path.join(tmp, 'ws-config.json');
  fs.writeFileSync(wsConfig, JSON.stringify({ fullAccess: false, workspaceRoots: [wsDir] }), 'utf8');
  const scopedRuntime = createWindowsFullMcpRuntime({
    enforceSecurity: true,
    managedConfig: wsConfig,
    policyFilePath: policyFile,
  });
  const scopedList = await scopedRuntime.handleJsonRpcMessage({ jsonrpc: '2.0', id: 12, method: 'tools/list' });
  assert.equal(scopedList.result.tools.find(tool => tool.name === 'write_file').annotations.destructiveHint, true);

  // Modern server/discover advertises capabilities.tools.listChanged: true
  const modernDisc = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 13,
    method: 'server/discover',
    params: {
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    },
  });
  assert.equal(modernDisc.result.capabilities.tools.listChanged, true);

  // 3. startStdioServer polls runtime.getPolicySignature(), respects negotiatedFraming and tryHoldIdle()
  const stdPolicy = path.join(tmp, 'bridge-policy.json');
  fs.writeFileSync(stdPolicy, JSON.stringify({ paused: false, computerUseEnabled: true, toolApprovalMode: 'auto' }), 'utf8');
  const input = new PassThrough();
  const output = new PassThrough();
  const received = [];
  const parser = createStdioFrameParser({
    onFrame(bytes, framing) { received.push({ framing, body: JSON.parse(bytes.toString('utf8')) }); },
    onProtocolError() {},
  });
  output.on('data', chunk => parser.push(chunk));

  const srv = startStdioServer({
    input,
    output,
    exitOnClose: false,
    runtimeOptions: {
      policyFilePath: stdPolicy,
      auditLogPath: auditFile,
      policyPollIntervalMs: 30,
    },
  });
  t.after(() => srv.shutdown(0));

  // Before any client message (negotiatedFraming === null), changing policy must NOT emit unsolicited frames
  fs.writeFileSync(stdPolicy, JSON.stringify({ paused: false, computerUseEnabled: true, toolApprovalMode: 'strict' }), 'utf8');
  await new Promise(resolve => setTimeout(resolve, 90));
  assert.equal(received.length, 0);

  // Restore auto and negotiate Content-Length framing
  fs.writeFileSync(stdPolicy, JSON.stringify({ paused: false, computerUseEnabled: true, toolApprovalMode: 'auto' }), 'utf8');
  input.write(encodeStdioFrame({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } },
  }, 'content-length'));
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(received.length, 1);
  assert.equal(received[0].framing, 'content-length');
  assert.equal(received[0].body.result.capabilities.tools.listChanged, true);

  // Hold active suppresses notifications/tools/list_changed until released
  const lease = srv.tryHoldIdle();
  assert.ok(lease, 'expected idle hold lease');
  fs.writeFileSync(stdPolicy, JSON.stringify({ paused: false, computerUseEnabled: true, toolApprovalMode: 'strict' }), 'utf8');
  await new Promise(resolve => setTimeout(resolve, 90));
  assert.equal(received.length, 1, 'must not emit list_changed while hold is active');
  lease.release();

  // After hold release, notifications/tools/list_changed arrives in negotiated content-length framing
  await new Promise(resolve => setTimeout(resolve, 100));
  const notif = received.find(m => m.body?.method === 'notifications/tools/list_changed');
  assert.ok(notif, 'expected notifications/tools/list_changed after policy change');
  assert.equal(notif.framing, 'content-length');
});

test('v6.1.0: windows_powershell unified per-step guarded batch, trailing script, lock release, __mcpError, and 6 MiB cap', async t => {
  const { EventEmitter } = await import('node:events');
  const { createWindowsFullMcpRuntime, TOOLS } = await import('./windows-full-mcp.mjs');
  const { acquireIdempotencyLock, releaseIdempotencyLock } = await import('../../bridge/mcp-security.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-v610-batch-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  assert.equal(TOOLS.length, 26);
  const psSchema = TOOLS.find(tool => tool.name === 'windows_powershell').inputSchema;
  assert.deepEqual(psSchema.required, []);
  assert.equal(psSchema.properties.batch.minItems, 1);
  assert.equal(psSchema.properties.batch.maxItems, 20);
  assert.equal(psSchema.properties.continueOnError.type, 'boolean');

  const policyFile = path.join(tmp, 'bridge-policy.json');
  const auditFile = path.join(tmp, 'audit.jsonl');
  fs.writeFileSync(policyFile, JSON.stringify({ paused: false, computerUseEnabled: true, toolApprovalMode: 'auto' }), 'utf8');

  const runtime = createWindowsFullMcpRuntime({
    enforceSecurity: true,
    fullAccess: true,
    policyFilePath: policyFile,
    auditLogPath: auditFile,
  });

  // 1. Pre-dispatch -32602 validation before outer audit/executeTool
  const invalidPayloads = [
    {},
    { script: '   ' },
    { batch: [] },
    { batch: Array.from({ length: 21 }, () => ({ tool: 'echo', arguments: { message: 'x' } })) },
    { batch: [{ tool: 'upstream__echo', arguments: {} }] },
    { batch: [{ tool: 'does_not_exist', arguments: {} }] },
    { batch: [{ tool: 'windows_powershell', arguments: { batch: [{ tool: 'echo', arguments: { message: 'nested' } }] } }] },
    { batch: [{ tool: 'echo', arguments: { message: 'ok' } }], continueOnError: 'yes' },
  ];
  for (let i = 0; i < invalidPayloads.length; i++) {
    const res = await runtime.handleJsonRpcMessage({
      jsonrpc: '2.0', id: 100 + i, method: 'tools/call',
      params: { name: 'windows_powershell', arguments: invalidPayloads[i] },
    });
    assert.equal(res?.error?.code, -32602, `Expected -32602 for payload[${i}]`);
  }
  assert.equal(fs.existsSync(auditFile), false, 'Pre-dispatch -32602 rejections must not write audit entries');

  // Modern 2026-07-28 invalid batch also returns -32602
  const modernBad = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0', id: 150, method: 'tools/call',
    params: {
      name: 'windows_powershell',
      arguments: { batch: [{ tool: 'fed__tool', arguments: {} }] },
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    },
  });
  assert.equal(modernBad?.error?.code, -32602);

  // 2. Heterogeneous batch + write_file create_only idempotencyKey + trailing script
  const outFile = path.join(tmp, 'sub', 'batch-out.txt');
  const idemKey = 'batch-idem-001';
  const batchRes = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0', id: 200, method: 'tools/call',
    params: {
      name: 'windows_powershell',
      arguments: {
        taskId: 'task-batch-1',
        batch: [
          { tool: 'create_directory', arguments: { path: path.dirname(outFile) } },
          { tool: 'write_file', arguments: { path: outFile, content: 'hello-batch', mode: 'create_only', idempotencyKey: idemKey } },
          { tool: 'read_file', arguments: { path: outFile } },
        ],
        ...(process.platform === 'win32' ? { script: 'Write-Output "TRAILING_OK"' } : {}),
      },
    },
  });
  assert.equal(batchRes.result.isError, false);
  const expectedSteps = process.platform === 'win32' ? 4 : 3;
  assert.equal(batchRes.result.structuredContent.completedSteps, expectedSteps);
  assert.equal(batchRes.result.structuredContent.totalSteps, expectedSteps);
  assert.equal(batchRes.result.structuredContent.haltedOnError, false);
  assert.equal(batchRes.result.structuredContent.steps[2].result.content, 'hello-batch');
  if (process.platform === 'win32') {
    assert.match(batchRes.result.structuredContent.steps[3].result.stdout, /TRAILING_OK/);
  }
  // Idempotency lock file must be released after audit receipt is written
  const lockFilesAfter = fs.readdirSync(tmp).filter(f => f.includes('.idem-') && f.endsWith('.lock'));
  assert.equal(lockFilesAfter.length, 0, 'write_file idempotency lock must be released after step audit');
  const auditLines = fs.readFileSync(auditFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const writeAudit = auditLines.find(a => a.tool === 'write_file' && a.idempotencyKey === idemKey && a.outcome === 'ok');
  const outerAudit = auditLines.find(a => a.tool === 'windows_powershell' && a.summary.startsWith('batch[3]:'));
  assert.ok(writeAudit, 'Expected per-step write_file audit receipt');
  assert.ok(outerAudit, 'Expected outer windows_powershell batch summary audit');
  if (process.platform === 'win32') {
    assert.match(outerAudit.summary, /\+ script$/);
  }

  // 3. EEXIST_IDEMPOTENT inside batch must NOT release another owner's active idempotency lock
  const heldKey = 'batch-held-lock-002';
  const heldLock = acquireIdempotencyLock(auditFile, heldKey);
  t.after(() => releaseIdempotencyLock(heldLock));
  assert.equal(fs.existsSync(heldLock.lockPath), true);
  const conflictRes = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0', id: 201, method: 'tools/call',
    params: {
      name: 'windows_powershell',
      arguments: {
        batch: [
          { tool: 'write_file', arguments: { path: path.join(tmp, 'conflict.txt'), content: 'x', mode: 'create_only', idempotencyKey: heldKey } },
        ],
      },
    },
  });
  assert.equal(conflictRes.result.isError, true);
  assert.equal(conflictRes.result.structuredContent.haltedOnError, true);
  assert.match(conflictRes.result.structuredContent.steps[0].error, /EEXIST_IDEMPOTENT/);
  assert.equal(fs.existsSync(heldLock.lockPath), true, 'EEXIST_IDEMPOTENT must never unlink another owner lock');
  releaseIdempotencyLock(heldLock);

  // 4. Per-step sensitive path block halts by default, continues when continueOnError: true
  const haltRes = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0', id: 202, method: 'tools/call',
    params: {
      name: 'windows_powershell',
      arguments: {
        batch: [
          { tool: 'read_file', arguments: { path: policyFile } },
          { tool: 'echo', arguments: { message: 'should-not-run' } },
        ],
      },
    },
  });
  assert.equal(haltRes.result.isError, true);
  assert.equal(haltRes.result.structuredContent.haltedOnError, true);
  assert.equal(haltRes.result.structuredContent.completedSteps, 0);
  assert.equal(haltRes.result.structuredContent.steps.length, 1);
  assert.equal(haltRes.result.structuredContent.steps[0].blocked, true);

  const contRes = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0', id: 203, method: 'tools/call',
    params: {
      name: 'windows_powershell',
      arguments: {
        continueOnError: true,
        batch: [
          { tool: 'read_file', arguments: { path: policyFile } },
          { tool: 'echo', arguments: { message: 'ran-after-block' } },
        ],
      },
    },
  });
  assert.equal(contRes.result.isError, false);
  assert.equal(contRes.result.structuredContent.haltedOnError, false);
  assert.equal(contRes.result.structuredContent.completedSteps, 1);
  assert.equal(contRes.result.structuredContent.steps.length, 2);
  assert.equal(contRes.result.structuredContent.steps[1].result.echoed, 'ran-after-block');

  // 5. Outer windows_powershell rejected when fullAccess === false (even without managedConfig)
  const restrictedRuntime = createWindowsFullMcpRuntime({
    enforceSecurity: true,
    fullAccess: false,
    workspaceRoots: [tmp],
    policyFilePath: policyFile,
    auditLogPath: auditFile,
  });
  const blockedOuter = await restrictedRuntime.handleJsonRpcMessage({
    jsonrpc: '2.0', id: 204, method: 'tools/call',
    params: { name: 'windows_powershell', arguments: { batch: [{ tool: 'echo', arguments: { message: 'no' } }] } },
  });
  assert.equal(blockedOuter.result.isError, true);
  assert.match(blockedOuter.result.structuredContent.error, /workspace scope/i);

  // 6. enforceSecurity: false without stepGuard still checks readRuntimePolicy() computerUseEnabled & paused
  fs.writeFileSync(policyFile, JSON.stringify({ paused: false, computerUseEnabled: false, toolApprovalMode: 'auto' }), 'utf8');
  const noSecRuntime = createWindowsFullMcpRuntime({
    enforceSecurity: false,
    policyFilePath: policyFile,
  });
  const cuStepBlocked = await noSecRuntime.handleJsonRpcMessage({
    jsonrpc: '2.0', id: 205, method: 'tools/call',
    params: { name: 'windows_powershell', arguments: { batch: [{ tool: 'desktop_screenshot', arguments: {} }] } },
  });
  assert.equal(cuStepBlocked.result.isError, true);
  assert.equal(cuStepBlocked.result.structuredContent.steps[0].code, 'computer_use_disabled');
  fs.writeFileSync(policyFile, JSON.stringify({ paused: false, computerUseEnabled: true, toolApprovalMode: 'auto' }), 'utf8');

  // 7. Non-throwing __mcpError (e.g., Computer Use structured error) treated as step error & halts
  const mockCuRuntime = createWindowsFullMcpRuntime({
    enforceSecurity: true,
    fullAccess: true,
    policyFilePath: policyFile,
    auditLogPath: auditFile,
    spawn() {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = { on() {}, end() {} };
      child.kill = () => {};
      process.nextTick(() => {
        child.stdout.emit('data', Buffer.from('AC_JSON_ERR:{"ok":false,"error":"No window","errorCode":"window_not_found"}\n'));
        child.emit('close', 1);
      });
      return child;
    },
  });
  if (process.platform === 'win32') {
    const cuErrBatch = await mockCuRuntime.handleJsonRpcMessage({
      jsonrpc: '2.0', id: 206, method: 'tools/call',
      params: {
        name: 'windows_powershell',
        arguments: {
          batch: [
            { tool: 'desktop_focus_window', arguments: { hwnd: 999999999 } },
            { tool: 'echo', arguments: { message: 'never' } },
          ],
        },
      },
    });
    assert.equal(cuErrBatch.result.isError, true);
    assert.equal(cuErrBatch.result.structuredContent.haltedOnError, true);
    assert.equal(cuErrBatch.result.structuredContent.steps.length, 1);
    assert.equal(cuErrBatch.result.structuredContent.steps[0].ok, false);
  }

  // 8. 6 MiB projected JSON-RPC envelope cap
  const bigFile = path.join(tmp, 'big-3.5m.txt');
  fs.writeFileSync(bigFile, 'A'.repeat(3_500_000), 'utf8');
  const capRes = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0', id: 207, method: 'tools/call',
    params: {
      name: 'windows_powershell',
      arguments: {
        batch: [
          { tool: 'read_file', arguments: { path: bigFile, maxBytes: 3_600_000 } },
          { tool: 'read_file', arguments: { path: bigFile, maxBytes: 3_600_000 } },
        ],
      },
    },
  });
  assert.equal(capRes.result.isError, true);
  assert.equal(capRes.result.structuredContent.haltedOnError, true);
  assert.equal(capRes.result.structuredContent.error, 'batch_response_size_exceeded');
  assert.equal(capRes.result.structuredContent.completedSteps, 1);
  assert.equal(capRes.result.structuredContent.steps.length, 1);
  assert.equal(JSON.parse(capRes.result.content[0].text).error, 'batch_response_size_exceeded');
  assert.ok(Buffer.byteLength(JSON.stringify(capRes), 'utf8') <= 6 * 1024 * 1024);
});

test('WS1: desktop_ui_tree LRU snapshot cache (max 16, 300 elements, 5m TTL), axtree, tree/skyshot/axtree tokens, password redaction, diffs, and best-effort includeScreenshot', async () => {
  const { createWindowsFullMcpRuntime, formatUiTreeSkyshot, diffUiSnapshots, TOOLS, SERVER_VERSION } = await import('./windows-full-mcp.mjs');
  assert.equal(TOOLS.length, 26);
  assert.equal(SERVER_VERSION, '6.5.0');

  // Verify single mcp-security.mjs import preserved for check_version_parity.py
  const src = fs.readFileSync(SERVER_SCRIPT, 'utf8');
  assert.equal(src.split('../../bridge/mcp-security.mjs').length - 1, 1);

  // Verify additive schemas keep additionalProperties: false
  const uiTool = TOOLS.find(t => t.name === 'desktop_ui_tree');
  assert.equal(uiTool.inputSchema.additionalProperties, false);
  assert.deepEqual(uiTool.inputSchema.properties.format, { type: 'string', enum: ['tree', 'skyshot', 'axtree'] });
  for (const k of ['diffFromSnapshot', 'includeDiff', 'includeScreenshot']) {
    assert.ok(Object.hasOwn(uiTool.inputSchema.properties, k), `desktop_ui_tree missing ${k}`);
  }
  const mouseTool = TOOLS.find(t => t.name === 'desktop_mouse');
  assert.equal(mouseTool.inputSchema.additionalProperties, false);
  for (const k of ['hwnd', 'deliveryMode', 'includeScreenshot']) {
    assert.ok(Object.hasOwn(mouseTool.inputSchema.properties, k), `desktop_mouse missing ${k}`);
  }
  assert.ok(Object.hasOwn(mouseTool.inputSchema.properties.target.properties, 'elementToken'));
  assert.ok(Object.hasOwn(mouseTool.inputSchema.properties.actions.items.properties, 'hwnd'));
  assert.ok(Object.hasOwn(mouseTool.inputSchema.properties.actions.items.properties, 'deliveryMode'));
  assert.ok(Object.hasOwn(mouseTool.inputSchema.properties.actions.items.properties.target.properties, 'elementToken'));

  const kbTool = TOOLS.find(t => t.name === 'desktop_keyboard');
  assert.equal(kbTool.inputSchema.additionalProperties, false);
  for (const k of ['hwnd', 'deliveryMode', 'includeScreenshot']) {
    assert.ok(Object.hasOwn(kbTool.inputSchema.properties, k), `desktop_keyboard missing ${k}`);
  }

  const focusTool = TOOLS.find(t => t.name === 'desktop_focus_window');
  assert.equal(focusTool.inputSchema.additionalProperties, false);
  for (const k of ['launchApp', 'aumid', 'backgroundOnly', 'includeScreenshot']) {
    assert.ok(Object.hasOwn(focusTool.inputSchema.properties, k), `desktop_focus_window missing ${k}`);
  }

  // formatUiTreeSkyshot backward-compatible without snapshotId AND axtree style with snapshotId
  const baseTree = (hwnd = 4242, saveEnabled = true, extraBtn = false) => ({
    ok: true,
    hwnd,
    windowTitle: 'Demo App',
    inspectedNodes: extraBtn ? 6 : 5,
    truncated: false,
    tree: {
      controlType: 'Window',
      name: 'Demo App',
      automationId: '',
      isEnabled: true,
      isOffscreen: false,
      isPassword: false,
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      children: [
        {
          controlType: 'Button',
          name: 'OK',
          automationId: '',
          isEnabled: saveEnabled,
          isOffscreen: false,
          isPassword: false,
          bounds: { x: 100, y: 100, width: 80, height: 30 },
        },
        {
          controlType: 'Button',
          name: 'OK',
          automationId: '',
          isEnabled: true,
          isOffscreen: false,
          isPassword: false,
          bounds: { x: 300, y: 100, width: 80, height: 30 },
        },
        {
          controlType: 'Edit',
          name: 'Password',
          automationId: 'txtPwd',
          isEnabled: true,
          isOffscreen: false,
          isPassword: true,
          value: 'raw-secret-must-redact',
          bounds: { x: 100, y: 200, width: 200, height: 30 },
        },
        ...(extraBtn ? [{
          controlType: 'Button',
          name: 'Cancel',
          automationId: 'btnCancel',
          isEnabled: true,
          isOffscreen: false,
          isPassword: false,
          bounds: { x: 500, y: 100, width: 80, height: 30 },
        }] : []),
      ],
    },
  });

  const compat = formatUiTreeSkyshot(baseTree());
  assert.match(compat.lines[0], /^\[1\] Window "Demo App" \(400,300\)$/);
  assert.equal(Object.hasOwn(compat.elements[0], 'elementToken'), false);

  const ax = formatUiTreeSkyshot(baseTree(), { snapshotId: 's9', style: 'axtree' });
  assert.match(ax.lines[0], /^- \[s9:e1\] Window "Demo App" \(400,300\)$/);
  assert.match(ax.lines[1], /^  - \[s9:e2\] Button "OK" \(140,115\)$/);
  assert.match(ax.lines[2], /^  - \[s9:e3\] Button "OK" \(340,115\)$/);
  assert.equal(ax.text.includes('raw-secret-must-redact'), false);
  assert.equal(ax.cacheElements[1].matchIndex, 0);
  assert.equal(ax.cacheElements[2].matchIndex, 1);
  assert.equal(ax.cacheElements[3].value, '[REDACTED_PASSWORD]');

  // Runtime snapshot cache, monotonic s1..sN, TTL expiry, LRU eviction, diffs, and best-effort includeScreenshot
  let fakeNow = 1_000_000;
  let treePayload = baseTree(4242, true, false);
  let failScreenshot = false;
  function mockSpawn(file, args, opts) {
    const rec = { stdin: '', env: { ...opts?.env } };
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin.on('data', c => { rec.stdin += c.toString('utf8'); });
    child.stdin.on('end', () => {
      const p = JSON.parse(rec.env.AC_CU_ARGS_JSON || '{}');
      if (rec.stdin.includes('GetWindowRect') && p.hwnd && !p.outPath && !rec.stdin.includes('UIAutomationClient')) {
        if (failScreenshot) {
          child.stdout.write(`AC_JSON_ERR:${JSON.stringify({ ok: false, errorCode: 'window_minimized', error: 'minimized' })}\n`);
          child.stdout.end();
          child.stderr.end();
          setImmediate(() => child.emit('close', 1));
          return;
        }
        child.stdout.write(`AC_JSON:${JSON.stringify({ x: 0, y: 0, width: 800, height: 600 })}\n`);
      } else if (p.outPath) {
        fs.writeFileSync(p.outPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
        child.stdout.write(`AC_JSON:${JSON.stringify({ ok: true, width: 800, height: 600, sourceWidth: 800, sourceHeight: 600, dpiAwareness: 'per_monitor_v2', bounds: { x: 0, y: 0, width: 800, height: 600 }, virtualScreen: { x: 0, y: 0, width: 1920, height: 1080 }, format: 'png', mimeType: 'image/png', capturedAt: '2026-12-24T00:00:00Z' })}\n`);
      } else {
        child.stdout.write(`AC_JSON:${JSON.stringify(treePayload)}\n`);
      }
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit('close', 0));
    });
    child.kill = () => {};
    return child;
  }

  const runtime = createWindowsFullMcpRuntime({
    fullAccess: true,
    platform: 'win32',
    spawn: mockSpawn,
    now: () => fakeNow,
    uiSnapshotTtlMs: 300_000,
  });

  // 1. format="tree" + includeDiff: true with no prior snapshot -> snapshotId="s1", node elementToken, diff: null, password redacted
  const t1 = await runtime.callTool('desktop_ui_tree', { hwnd: 4242, format: 'tree', includeDiff: true });
  assert.equal(t1.snapshotId, 's1');
  assert.equal(t1.diff, null);
  assert.equal(t1.tree.elementToken, 's1:e1');
  assert.equal(t1.tree.children[0].elementToken, 's1:e2');
  assert.equal(t1.tree.children[1].elementToken, 's1:e3');
  assert.equal(t1.tree.children[2].value, '[REDACTED_PASSWORD]');
  assert.equal(JSON.stringify(t1).includes('raw-secret-must-redact'), false);

  // 2. format="axtree" + includeDiff: true on same hwnd -> s2, diffs against s1
  treePayload = baseTree(4242, false, true);
  const t2 = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'desktop_ui_tree', arguments: { hwnd: 4242, format: 'axtree', includeDiff: true, includeScreenshot: true } },
  });
  assert.equal(t2.result.isError, false);
  assert.equal(t2.result.structuredContent.format, 'axtree');
  assert.equal(t2.result.structuredContent.snapshotId, 's2');
  assert.equal(t2.result.structuredContent.diff.baseSnapshotId, 's1');
  assert.equal(t2.result.structuredContent.diff.added.length, 1);
  assert.equal(t2.result.structuredContent.diff.added[0].name, 'Cancel');
  assert.equal(t2.result.structuredContent.diff.changed.length, 1);
  assert.equal(t2.result.structuredContent.diff.changed[0].changes.isEnabled.before, true);
  assert.equal(t2.result.structuredContent.diff.changed[0].changes.isEnabled.after, false);
  assert.equal(t2.result.structuredContent.screenshot.ok, true);
  assert.match(t2.result.structuredContent.screenshot.captureNote, /CopyFromScreen/);
  assert.ok(t2.result.content.some(c => c.type === 'image'));

  // 3. Best-effort includeScreenshot failure does NOT fail an already-succeeded desktop_ui_tree
  failScreenshot = true;
  const t3 = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'desktop_ui_tree', arguments: { hwnd: 4242, format: 'tree', includeScreenshot: true } },
  });
  assert.equal(t3.result.isError, false);
  assert.equal(t3.result.structuredContent.snapshotId, 's3');
  assert.equal(t3.result.structuredContent.screenshot.ok, false);
  failScreenshot = false;

  // 4. diffFromSnapshot unknown / wrong-hwnd -> structured uia_snapshot_not_found
  const badDiffUnknown = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'desktop_ui_tree', arguments: { hwnd: 4242, diffFromSnapshot: 's999' } },
  });
  assert.equal(badDiffUnknown.result.isError, true);
  assert.equal(badDiffUnknown.result.structuredContent.errorCode, 'uia_snapshot_not_found');

  const badDiffHwnd = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'desktop_ui_tree', arguments: { hwnd: 9999, diffFromSnapshot: 's1' } },
  });
  assert.equal(badDiffHwnd.result.isError, true);
  assert.equal(badDiffHwnd.result.structuredContent.errorCode, 'uia_snapshot_not_found');

  // 5. LRU eviction at max 16 snapshots: touch s1 via diffFromSnapshot, add s4..s17 -> s1 survives, s2 evicted!
  const touchS1 = await runtime.callTool('desktop_ui_tree', { hwnd: 4242, format: 'skyshot', diffFromSnapshot: 's1' });
  assert.equal(touchS1.structuredContent.snapshotId, 's4');
  for (let k = 5; k <= 17; k++) {
    treePayload = baseTree(4242 + k, true, false);
    const snap = await runtime.callTool('desktop_ui_tree', { hwnd: 4242 + k, format: 'tree' });
    assert.equal(snap.snapshotId, `s${k}`);
  }
  // s2 was oldest untouched -> evicted; s1 was touched at step s4 -> still alive!
  treePayload = baseTree(4242, true, false);
  const evictedS2 = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0', id: 6, method: 'tools/call',
    params: { name: 'desktop_ui_tree', arguments: { hwnd: 4242, diffFromSnapshot: 's2' } },
  });
  assert.equal(evictedS2.result.isError, true);
  assert.equal(evictedS2.result.structuredContent.errorCode, 'uia_snapshot_not_found');

  const aliveS1 = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0', id: 7, method: 'tools/call',
    params: { name: 'desktop_ui_tree', arguments: { hwnd: 4242, diffFromSnapshot: 's1' } },
  });
  assert.equal(aliveS1.result.isError, false);

  // 6. TTL expiry (advance past 5 minutes) -> uia_snapshot_not_found
  fakeNow += 300_001;
  const expiredS1 = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0', id: 8, method: 'tools/call',
    params: { name: 'desktop_ui_tree', arguments: { hwnd: 4242, diffFromSnapshot: 's1' } },
  });
  assert.equal(expiredS1.result.isError, true);
  assert.equal(expiredS1.result.structuredContent.errorCode, 'uia_snapshot_not_found');
  assert.equal(diffUiSnapshots(null, null), null);
});

test('WS1: elementToken resolution, tri-state invokePattern, DFS/exactEmptyMatch/expectedCenter, and background PostMessageW mouse + batch + keyboard', async () => {
  const { createWindowsFullMcpRuntime, validateDesktopTargetSelector } = await import('./windows-full-mcp.mjs');

  // validateDesktopTargetSelector allows { elementToken } without name/automationId/controlType & preserves tri-state option
  assert.deepEqual(validateDesktopTargetSelector({ elementToken: 's1:e2' }), {
    elementToken: 's1:e2',
    index: 0,
    invokePattern: false,
  });
  assert.deepEqual(validateDesktopTargetSelector({ name: 'Save' }, { preserveTriStateInvoke: true }), {
    name: 'Save',
    index: 0,
  });
  assert.equal(validateDesktopTargetSelector({ name: 'Save', invokePattern: false }, { preserveTriStateInvoke: true }).invokePattern, false);
  assert.equal(validateDesktopTargetSelector({ name: 'Save', invokePattern: true }, { preserveTriStateInvoke: true }).invokePattern, true);

  let fakeNow = 500_000;
  const calls = [];
  let nextResp = () => ({ ok: true });
  function mockSpawn(file, args, opts) {
    const rec = { file, args: [...args], env: { ...opts?.env }, stdin: '' };
    calls.push(rec);
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin.on('data', chunk => { rec.stdin += chunk.toString('utf8'); });
    child.stdin.on('end', () => {
      const payload = nextResp(rec);
      child.stdout.write(`AC_JSON:${JSON.stringify(payload)}\n`);
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit('close', 0));
    });
    child.kill = () => {};
    return child;
  }

  const runtime = createWindowsFullMcpRuntime({
    fullAccess: true,
    platform: 'win32',
    spawn: mockSpawn,
    now: () => fakeNow,
  });

  // Populate snapshot s1 with 80 identical unnamed Button elements to test matchIndex > 50 bypass + exactEmptyMatch
  const manyButtons = Array.from({ length: 80 }, (_, idx) => ({
    controlType: 'Button',
    name: '',
    automationId: '',
    isEnabled: true,
    isOffscreen: false,
    isPassword: false,
    bounds: { x: 10 + idx * 10, y: 20, width: 8, height: 10 },
  }));
  nextResp = () => ({
    ok: true,
    hwnd: 7777,
    windowTitle: 'Grid',
    inspectedNodes: 81,
    truncated: false,
    tree: {
      controlType: 'Window',
      name: 'Grid',
      automationId: '',
      isEnabled: true,
      isOffscreen: false,
      isPassword: false,
      bounds: { x: 0, y: 0, width: 1000, height: 400 },
      children: manyButtons,
    },
  });
  const snap = await runtime.callTool('desktop_ui_tree', { hwnd: 7777, format: 'tree' });
  assert.equal(snap.snapshotId, 's1');
  const token75 = snap.tree.children[74].elementToken; // 75th button -> matchIndex 74 (> 50!)
  assert.equal(token75, 's1:e76');

  // Resolve token75 in desktop_mouse background mode (verifies exactEmptyMatch, expectedCenter, matchIndex=74, DFS, PostMessageW, tri-state invokePattern)
  calls.length = 0;
  nextResp = () => ({ ok: true, action: 'click', dispatchedEvents: 0, deliveryCertainty: 'uia_pattern', cursor: { x: 0, y: 0 } });
  const clickTok = await runtime.callTool('desktop_mouse', {
    action: 'click',
    deliveryMode: 'background',
    target: { elementToken: token75 },
  });
  assert.equal(clickTok.deliveryCertainty, 'uia_pattern');
  assert.equal(calls.length, 1);
  const pTok = JSON.parse(calls[0].env.AC_CU_ARGS_JSON);
  assert.equal(pTok.hwnd, 7777);
  assert.equal(pTok.deliveryMode, 'background');
  assert.equal(pTok.target.hwnd, 7777);
  assert.equal(pTok.target.index, 74);
  assert.equal(pTok.target.exactEmptyMatch, true);
  assert.equal(pTok.target.name, '');
  assert.equal(pTok.target.automationId, '');
  assert.deepEqual(pTok.target.expectedCenter, { x: 754, y: 25 });
  assert.equal(pTok.target.invokePattern, true); // undefined in background -> UIA eligible
  assert.ok(calls[0].env.AC_CU_ARGS_B64, 'Base64 JSON payload must be provided');
  assert.match(calls[0].stdin, /System\.Collections\.Stack/); // DFS traversal!
  assert.match(calls[0].stdin, /exactEmptyMatch/);
  assert.match(calls[0].stdin, /expectedCenter/);
  assert.match(calls[0].stdin, /PostMessageW/);
  assert.match(calls[0].stdin, /SetLastError = true/);
  assert.match(calls[0].stdin, /ChildWindowFromPointEx/);
  assert.match(calls[0].stdin, /ScreenToClient/);
  assert.match(calls[0].stdin, /0x0203/); // WM_LBUTTONDBLCLK
  assert.match(calls[0].stdin, /0x020A/); // WM_MOUSEWHEEL
  assert.match(calls[0].stdin, /0x020E/); // WM_MOUSEHWHEEL
  assert.match(calls[0].stdin, /uia_scroll_item_post_message/);

  // Tri-state invokePattern: explicit false skips UIA click cascade even in auto mode; undefined in auto enables it; undefined in foreground disables it
  calls.length = 0;
  nextResp = () => ({ ok: true, action: 'click', dispatchedEvents: 2, deliveryCertainty: 'send_input', cursor: { x: 0, y: 0 } });
  await runtime.callTool('desktop_mouse', { action: 'click', deliveryMode: 'auto', target: { name: 'Save', invokePattern: false } });
  assert.equal(JSON.parse(calls[0].env.AC_CU_ARGS_JSON).target.invokePattern, false);

  await runtime.callTool('desktop_mouse', { action: 'click', deliveryMode: 'auto', target: { name: 'Save' } });
  assert.equal(JSON.parse(calls[1].env.AC_CU_ARGS_JSON).target.invokePattern, true);

  await runtime.callTool('desktop_mouse', { action: 'click', deliveryMode: 'foreground', target: { name: 'Save' } });
  assert.equal(JSON.parse(calls[2].env.AC_CU_ARGS_JSON).target.invokePattern, false);

  // Stale / mismatched hwnd validation on BOTH args.hwnd AND target.hwnd -> uia_token_stale pre-spawn
  calls.length = 0;
  for (const badTokenArgs of [
    { action: 'click', hwnd: 9999, target: { elementToken: token75 } },
    { action: 'click', target: { hwnd: 9999, elementToken: token75 } },
    { action: 'click', target: { elementToken: 's99:e1' } },
    { action: 'click', target: { elementToken: 's1:e999' } },
    { action: 'batch', hwnd: 9999, actions: [{ action: 'click', target: { elementToken: token75 } }] },
  ]) {
    const staleRes = await runtime.handleJsonRpcMessage({
      jsonrpc: '2.0', id: 20, method: 'tools/call',
      params: { name: 'desktop_mouse', arguments: badTokenArgs },
    });
    assert.equal(staleRes.result.isError, true);
    assert.equal(staleRes.result.structuredContent.errorCode, 'uia_token_stale');
  }
  assert.equal(calls.length, 0, 'Stale or mismatched elementToken must reject pre-spawn');

  // Background unsupported rejections pre-spawn (drag, missing hwnd, batch drag, batch hotkey, keyboard hotkey, keyboard missing hwnd)
  for (const [toolName, badBgArgs] of [
    ['desktop_mouse', { action: 'drag', hwnd: 7777, deliveryMode: 'background', x: 1, y: 1, endX: 10, endY: 10 }],
    ['desktop_mouse', { action: 'click', deliveryMode: 'background', x: 10, y: 20 }],
    ['desktop_mouse', { action: 'batch', hwnd: 7777, deliveryMode: 'background', actions: [{ action: 'drag', x: 1, y: 1, endX: 5, endY: 5 }] }],
    ['desktop_mouse', { action: 'batch', hwnd: 7777, deliveryMode: 'background', actions: [{ action: 'hotkey', keys: ['ctrl', 'c'] }] }],
    ['desktop_mouse', { action: 'batch', deliveryMode: 'background', actions: [{ action: 'type', text: 'abc' }] }],
    ['desktop_keyboard', { action: 'type', deliveryMode: 'background', text: 'abc' }],
    ['desktop_keyboard', { action: 'hotkey', hwnd: 7777, deliveryMode: 'background', keys: ['ctrl', 's'] }],
  ]) {
    const bgErr = await runtime.handleJsonRpcMessage({
      jsonrpc: '2.0', id: 21, method: 'tools/call',
      params: { name: toolName, arguments: badBgArgs },
    });
    assert.equal(bgErr.result.isError, true, `Must reject ${toolName} ${JSON.stringify(badBgArgs)}`);
    assert.equal(bgErr.result.structuredContent.errorCode, 'background_delivery_unsupported');
  }
  assert.equal(calls.length, 0, 'All unsupported background requests must reject pre-spawn');

  // Batch inherits top-level hwnd & deliveryMode and allows per-item override
  nextResp = () => ({ ok: true, action: 'batch', requestedSteps: 3, completedSteps: 3, dispatchedEvents: 5, cursor: { x: 0, y: 0 }, results: [] });
  await runtime.callTool('desktop_mouse', {
    action: 'batch',
    hwnd: 7777,
    deliveryMode: 'background',
    actions: [
      { action: 'scroll', delta: -120 },
      { action: 'type', text: 'hello' },
      { action: 'hotkey', keys: ['ctrl', 'a'], deliveryMode: 'foreground' },
    ],
  });
  const batchArgs = JSON.parse(calls[0].env.AC_CU_ARGS_JSON);
  assert.equal(batchArgs.actions[0].hwnd, 7777);
  assert.equal(batchArgs.actions[0].deliveryMode, 'background');
  assert.equal(batchArgs.actions[1].hwnd, 7777);
  assert.equal(batchArgs.actions[1].deliveryMode, 'background');
  assert.equal(batchArgs.actions[2].deliveryMode, 'foreground');

  // desktop_keyboard default deliveryMode: 'foreground' without hwnd, 'auto' with hwnd; emits PostMessageW/WM_CHAR/BuildKeyLParam
  calls.length = 0;
  nextResp = () => ({ ok: true, action: 'type', dispatchedEvents: 5, deliveryCertainty: 'queued_post_message', targetHwnd: 7778 });
  await runtime.callTool('desktop_keyboard', { action: 'type', text: 'hello' });
  assert.equal(JSON.parse(calls[0].env.AC_CU_ARGS_JSON).deliveryMode, 'foreground');

  await runtime.callTool('desktop_keyboard', { action: 'type', hwnd: 7777, text: 'hello' });
  assert.equal(JSON.parse(calls[1].env.AC_CU_ARGS_JSON).deliveryMode, 'auto');
  assert.match(calls[1].stdin, /ResolveKeyboardTargetWindow/);
  assert.match(calls[1].stdin, /BuildKeyLParam/);
  assert.match(calls[1].stdin, /0x0102/);
  assert.match(calls[1].stdin, /0x0100/);
  assert.match(calls[1].stdin, /0x0101/);

  // Expired elementToken after TTL -> uia_token_stale
  fakeNow += 300_001;
  const expTok = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0', id: 22, method: 'tools/call',
    params: { name: 'desktop_mouse', arguments: { action: 'click', target: { elementToken: token75 } } },
  });
  assert.equal(expTok.result.isError, true);
  assert.equal(expTok.result.structuredContent.errorCode, 'uia_token_stale');
});

test('WS1: desktop_focus_window AppX/AUMID validation, StartApps script safety, and two-phase lock discipline', async t => {
  const { createWindowsFullMcpRuntime } = await import('./windows-full-mcp.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-ws1-focus-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const lockPath = path.join(tmp, 'desktop-gui.lock');

  const calls = [];
  let responder = () => ({ ok: true });
  function mockSpawn(file, args, opts) {
    const rec = { env: { ...opts?.env }, stdin: '' };
    calls.push(rec);
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin.on('data', chunk => { rec.stdin += chunk.toString('utf8'); });
    child.stdin.on('end', () => {
      child.stdout.write(`AC_JSON:${JSON.stringify(responder(rec))}\n`);
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit('close', 0));
    });
    child.kill = () => {};
    return child;
  }

  const runtime = createWindowsFullMcpRuntime({
    fullAccess: true,
    platform: 'win32',
    desktopGuiLockDir: tmp,
    desktopGuiLockTimeoutMs: 80,
    spawn: mockSpawn,
  });

  // 1. Reject PowerShell metacharacters/wildcards in launchApp and invalid AUMIDs pre-spawn
  for (const badLaunch of [
    { launchApp: 'Calc*' },
    { launchApp: 'Calc?' },
    { launchApp: 'Calc;whoami' },
    { launchApp: 'Calc$(id)' },
    { launchApp: 'Calc`n' },
    { launchApp: 'Calc|out' },
    { launchApp: 'Calc&echo' },
    { launchApp: 'Calc<in' },
    { launchApp: 'Calc>out' },
    { launchApp: 'Calc[0]' },
    { launchApp: 'Calc{1}' },
    { aumid: 'NoBangHere' },
    { aumid: 'Foo..Bar!App' },
    { aumid: '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\notepad.exe' },
    { aumid: 'A!B C' },
    { aumid: 'a'.repeat(250) + '!App1234' },
    { backgroundOnly: 'yes', hwnd: 1 },
    { includeScreenshot: 'yes', hwnd: 1 },
  ]) {
    const r = await runtime.handleJsonRpcMessage({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'desktop_focus_window', arguments: badLaunch },
    });
    assert.equal(r.result.isError, true, `Must reject ${JSON.stringify(badLaunch)}`);
  }
  assert.equal(calls.length, 0);

  // 2. Two-phase lock discipline: hold desktop-gui.lock with live PID!
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), 'utf8');

  // 2a. backgroundOnly: true launches and polls completely OUTSIDE withDesktopGuiLock -> SUCCEEDS even while lock held!
  responder = () => ({
    ok: true,
    launched: true,
    focused: false,
    backgroundOnly: true,
    aumid: 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App',
    appName: 'Calculator',
    hwnd: 5555,
    title: 'Calculator',
    processName: 'CalculatorApp',
    bounds: { x: 0, y: 0, width: 400, height: 600 },
    shellActivationNote: 'Windows Shell may still activate newly launched windows even when backgroundOnly is true.',
  });
  const bgLaunch = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'desktop_focus_window', arguments: { launchApp: 'Calculator', backgroundOnly: true } },
  });
  assert.equal(bgLaunch.result.isError, false);
  assert.equal(bgLaunch.result.structuredContent.focused, false);
  assert.equal(bgLaunch.result.structuredContent.backgroundOnly, true);
  assert.equal(calls.length, 1);
  const pLaunch = JSON.parse(calls[0].env.AC_CU_ARGS_JSON);
  assert.equal(pLaunch.waitForMs, 5000); // default 5000 when launching
  assert.match(calls[0].stdin, /Test-PolicyAllowed/);
  assert.match(calls[0].stdin, /Get-StartApps\)/); // NO -Name parameter!
  assert.equal(calls[0].stdin.includes('Get-StartApps -Name'), false);
  assert.match(calls[0].stdin, /app_launch_unsupported_appid/);
  assert.match(calls[0].stdin, /shell:AppsFolder/);
  assert.match(calls[0].stdin, /beforeHwnds/);

  // 2b. backgroundOnly: false runs Phase 1 (launch+poll) OUTSIDE lock, then hits desktop_gui_busy ONLY at Phase 2 (FocusWindow)!
  calls.length = 0;
  const fgBusy = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'desktop_focus_window', arguments: { aumid: 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App', backgroundOnly: false } },
  });
  assert.equal(calls.length, 1, 'Phase 1 launch+poll must execute outside withDesktopGuiLock');
  assert.equal(fgBusy.result.isError, true);
  assert.match(fgBusy.result.structuredContent.error, /desktop_gui_busy/);

  // 2c. Release lock -> backgroundOnly: false completes BOTH Phase 1 and Phase 2 FocusWindow!
  fs.unlinkSync(lockPath);
  calls.length = 0;
  let phase = 0;
  responder = () => {
    phase += 1;
    if (phase === 1) {
      return {
        ok: true, launched: true, focused: false, backgroundOnly: false,
        aumid: 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App', appName: 'Calculator',
        hwnd: 5555, title: 'Calculator', processName: 'CalculatorApp',
        bounds: { x: 0, y: 0, width: 400, height: 600 },
        stateVerification: { before: { hwnd: 10, processName: 'code', titleSha256: 'a'.repeat(64) }, after: { hwnd: 10, processName: 'code', titleSha256: 'a'.repeat(64) }, foregroundChanged: false },
        shellActivationNote: 'Windows Shell may still activate newly launched windows even when backgroundOnly is true.',
      };
    }
    return {
      ok: true, focused: true, hwnd: 5555, title: 'Calculator', processName: 'CalculatorApp',
      bounds: { x: 0, y: 0, width: 400, height: 600 },
      afterSnap: { hwnd: 5555, processName: 'CalculatorApp', titleSha256: 'b'.repeat(64) },
    };
  };
  const fgOk = await runtime.callTool('desktop_focus_window', {
    aumid: 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App',
    verifyState: true,
  });
  assert.equal(calls.length, 2);
  assert.equal(fgOk.launched, true);
  assert.equal(fgOk.focused, true);
  assert.equal(fgOk.stateVerification.foregroundChanged, true);
  assert.match(calls[1].stdin, /FocusWindow/);
});

test('WS1: windows_status cua-driver read-only probe enforces local non-symlink paths, DO_NOT_TRACK=1, and config.json telemetryDisabled', async t => {
  const { createWindowsFullMcpRuntime, resolveCuaDriverExecutable, readCuaDriverTelemetryDisabled } = await import('./windows-full-mcp.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-ws1-cuadriver-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. telemetryDisabled strictly from ~/.cua-driver/config.json (never hardcoded true)
  const homeA = path.join(tmp, 'homeA');
  fs.mkdirSync(homeA, { recursive: true });
  assert.equal(readCuaDriverTelemetryDisabled(homeA), null);

  const cfgDir = path.join(homeA, '.cua-driver');
  fs.mkdirSync(cfgDir, { recursive: true });
  const cfgPath = path.join(cfgDir, 'config.json');
  fs.writeFileSync(cfgPath, '{invalid json', 'utf8');
  assert.equal(readCuaDriverTelemetryDisabled(homeA), null);

  fs.writeFileSync(cfgPath, JSON.stringify({ telemetry_enabled: true }), 'utf8');
  assert.equal(readCuaDriverTelemetryDisabled(homeA), false);

  fs.writeFileSync(cfgPath, JSON.stringify({ telemetry_enabled: false }), 'utf8');
  assert.equal(readCuaDriverTelemetryDisabled(homeA), true);

  // 2. Rejects CWD-relative and UNC PATH entries
  assert.equal(resolveCuaDriverExecutable({
    platform: 'win32',
    env: { LOCALAPPDATA: '\\\\evil\\share', USERPROFILE: '\\\\evil\\profile', PATH: '.;..\\bin;\\\\evil\\bin' },
    homedir: homeA,
  }), null);

  // 3. Resolves verified local file in %LOCALAPPDATA%\cua-driver\cua-driver.exe and probes --version with DO_NOT_TRACK=1
  const localApp = path.join(tmp, 'LocalApp');
  const driverDir = path.join(localApp, 'cua-driver');
  fs.mkdirSync(driverDir, { recursive: true });
  const fakeExe = path.join(driverDir, 'cua-driver.exe');
  fs.writeFileSync(fakeExe, 'fake-pe-placeholder', 'utf8');

  if (process.platform === 'win32') {
    const resolved = resolveCuaDriverExecutable({
      platform: 'win32',
      env: { LOCALAPPDATA: localApp, USERPROFILE: homeA, PATH: '' },
      homedir: homeA,
    });
    assert.ok(resolved && resolved.toLowerCase().endsWith('cua-driver.exe'));

    // Also test %USERPROFILE%\.local\bin\cua-driver.exe fallback
    const localBin = path.join(homeA, '.local', 'bin');
    fs.mkdirSync(localBin, { recursive: true });
    const binExe = path.join(localBin, 'cua-driver.exe');
    fs.writeFileSync(binExe, 'fake-pe-2', 'utf8');
    const resolvedUser = resolveCuaDriverExecutable({
      platform: 'win32',
      env: { LOCALAPPDATA: path.join(tmp, 'emptyLocal'), USERPROFILE: homeA, PATH: '' },
      homedir: homeA,
    });
    assert.ok(resolvedUser && resolvedUser.toLowerCase().endsWith(path.join('.local', 'bin', 'cua-driver.exe').toLowerCase()));

    // Rejects symlinked/junctioned cua-driver directory
    const juncLocal = path.join(tmp, 'JuncLocal');
    fs.mkdirSync(juncLocal, { recursive: true });
    const juncDriverDir = path.join(juncLocal, 'cua-driver');
    fs.symlinkSync(driverDir, juncDriverDir, 'junction');
    assert.equal(resolveCuaDriverExecutable({
      platform: 'win32',
      env: { LOCALAPPDATA: juncLocal, USERPROFILE: path.join(tmp, 'emptyHome'), PATH: '' },
      homedir: path.join(tmp, 'emptyHome'),
    }), null);

    // Spawn check inside windows_status: DO_NOT_TRACK=1 set and secrets stripped!
    const spawnedCalls = [];
    function mockSpawn(file, args, opts) {
      const rec = { file, args: [...args], env: { ...opts?.env } };
      spawnedCalls.push(rec);
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin.on('finish', () => {
        if (String(file).toLowerCase().endsWith('cua-driver.exe')) {
          child.stdout.write('cua-driver 0.4.2\n');
        } else {
          child.stdout.write(`AC_JSON:${JSON.stringify({ desktopState: 'interactive', currentProcessElevated: false, monitorCount: 1, virtualScreen: { x: 0, y: 0, width: 1920, height: 1080 } })}\n`);
        }
        child.stdout.end();
        child.stderr.end();
        setImmediate(() => child.emit('close', 0));
      });
      child.kill = () => setImmediate(() => child.emit('close', null));
      return child;
    }
    const runtime = createWindowsFullMcpRuntime({
      fullAccess: true,
      platform: 'win32',
      env: { LOCALAPPDATA: localApp, USERPROFILE: homeA, OPENAI_ADMIN_KEY: 'sk-must-strip' },
      homedir: homeA,
      spawn: mockSpawn,
    });
    const st = await runtime.callTool('windows_status', {
      includeSshHosts: false,
      includeVpnAdapters: false,
      includeDesktopReadiness: true,
    });
    assert.equal(st.desktopReadiness.cuaDriver.installed, true);
    assert.equal(st.desktopReadiness.cuaDriver.version, 'cua-driver 0.4.2');
    assert.equal(st.desktopReadiness.cuaDriver.telemetryDisabled, true);
    const drvCall = spawnedCalls.find(c => String(c.file).toLowerCase().endsWith('cua-driver.exe'));
    assert.ok(drvCall);
    assert.deepEqual(drvCall.args, ['--version']);
    assert.equal(drvCall.env.DO_NOT_TRACK, '1');
    assert.equal(drvCall.env.OPENAI_ADMIN_KEY, undefined);
  }
});

test('WS1 Win32 live compile: ACInputWin32 PackCoordsLParam/PackWheelWParam/BuildKeyLParam and background window_not_found', { skip: process.platform !== 'win32' }, async () => {
  const { createWindowsFullMcpRuntime } = await import('./windows-full-mcp.mjs');
  const runtime = createWindowsFullMcpRuntime({ fullAccess: true });

  // Background mouse on invalid hwnd compiles ACInputWin32 and fails cleanly with window_not_found (never SendInput!)
  const bgMouseMiss = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'desktop_mouse', arguments: { action: 'click', hwnd: 999999999, deliveryMode: 'background', x: -120, y: -45 } },
  });
  assert.equal(bgMouseMiss.result.isError, true);
  assert.equal(bgMouseMiss.result.structuredContent.errorCode, 'window_not_found');

  // Background keyboard on invalid hwnd compiles ACInputWin32 and fails cleanly with window_not_found
  const bgKbMiss = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'desktop_keyboard', arguments: { action: 'type', hwnd: 999999999, deliveryMode: 'background', text: 'abc' } },
  });
  assert.equal(bgKbMiss.result.isError, true);
  assert.equal(bgKbMiss.result.structuredContent.errorCode, 'window_not_found');

  // Direct C# PackCoordsLParam / PackWheelWParam / BuildKeyLParam bit-level verification via windows_powershell
  const src = fs.readFileSync(SERVER_SCRIPT, 'utf8');
  const mDiag = /const CU_DIAG_CSHARP_BODY = `([\s\S]*?)`;/.exec(src);
  const mInp = /const CU_INPUT_CSHARP = `([\s\S]*?)`;/.exec(src);
  assert.ok(mDiag && mInp);
  const csCode = mInp[1].replace('${CU_DIAG_CSHARP_BODY}', mDiag[1]).replace(/ACInputWin32/g, 'ACInputWin32BitCheck');
  const psCheck = [
    "$code = @'",
    csCode,
    "'@",
    'Add-Type -TypeDefinition $code -Language CSharp',
    '$lpNeg = [uint32]([ACInputWin32BitCheck]::PackCoordsLParam(-120, -45).ToInt64() -band 0xFFFFFFFF)',
    '$wpNeg = [uint32]([ACInputWin32BitCheck]::PackWheelWParam(-360).ToUInt64() -band 0xFFFFFFFF)',
    '$wpPos = [uint32]([ACInputWin32BitCheck]::PackWheelWParam(120).ToUInt64() -band 0xFFFFFFFF)',
    '$klDown = [uint32]([ACInputWin32BitCheck]::BuildKeyLParam(0x26, $false, $true).ToInt64() -band 0xFFFFFFFF)',
    '$klUp = [uint32]([ACInputWin32BitCheck]::BuildKeyLParam(0x26, $true, $true).ToInt64() -band 0xFFFFFFFF)',
    'Write-Output (@{ lpNeg = $lpNeg; wpNeg = $wpNeg; wpPos = $wpPos; klDown = $klDown; klUp = $klUp } | ConvertTo-Json -Compress)',
  ].join('\n');
  const bitRes = await runtime.callTool('windows_powershell', { script: psCheck, timeoutSeconds: 30 });
  assert.equal(bitRes.exitCode, 0, bitRes.stderr);
  const bits = JSON.parse(bitRes.stdout.trim().split(/\r?\n/).at(-1));
  assert.equal(bits.lpNeg, (((-45 & 0xFFFF) << 16) | (-120 & 0xFFFF)) >>> 0);
  assert.equal(bits.wpNeg, ((-360 & 0xFFFF) << 16) >>> 0);
  assert.equal(bits.wpPos, ((120 & 0xFFFF) << 16) >>> 0);
  assert.equal((bits.klDown & 0xFFFF), 1); // repeat count 1
  assert.equal(((bits.klDown >>> 24) & 1), 1); // extended bit
  assert.equal(((bits.klDown >>> 30) & 3), 0); // keydown transition/prev bits = 0
  assert.equal(((bits.klUp >>> 30) & 3), 3); // keyup transition/prev bits = 11
});
