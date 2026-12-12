import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import { observeStdioActivity } from '../bridge/tunnel-supervisor.mjs';

const expected = process.env.AC_TEST_INSTALLED_RELEASE;
test('installed launchers agree and selected MCP answers an isolated handshake',
  {skip:!expected || process.platform !== 'win32', timeout:12000}, async t => {
  assert.match(expected, /^\d+\.\d+\.\d+-[a-f0-9]{12}$/);
  const root = path.join(process.env.LOCALAPPDATA, 'AgentContinueBridge');
  const launcher = name => path.join(root, 'launcher', name + '.mjs');
  const {resolveLauncherTarget} = await import(pathToFileURL(launcher('bridge-launcher')));
  const {resolveMcpLauncherTarget} = await import(pathToFileURL(launcher('windows-full-mcp')));
  function verifyPair() {
    assert.equal(resolveLauncherTarget(root).releaseId, expected);
    assert.equal(resolveMcpLauncherTarget(root).releaseId, expected);
  }
  verifyPair();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-installed-'));
  t.after(() => fs.promises.rm(dir, {recursive:true, force:true, maxRetries:5}));
  const id = randomBytes(16).toString('hex');
  const child = spawn(process.execPath, [launcher('windows-full-mcp')], {
    windowsHide:true, cwd:dir, timeout:8000, stdio:['pipe','pipe','ignore'],
    env:{SystemRoot:process.env.SystemRoot, PATH:process.env.PATH,
      HOME:dir, USERPROFILE:dir, TEMP:dir, TMP:dir, LOCALAPPDATA:dir, APPDATA:dir,
      AC_BRIDGE_INSTALL_DIR:root, AC_STDIO_OBSERVATION_ID:id,
      AC_BRIDGE_POLICY_FILE:path.join(dir,'policy.json'),
      AC_BRIDGE_AUDIT_LOG:path.join(dir,'audit.jsonl')}
  });
  const closed = once(child,'close');
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill();
    await closed;
  });
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  async function rpc(method, params, requestId) {
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',method,params,id:requestId})+'\n');
    if (requestId === undefined) return;
    const line = await lines.next();
    assert.equal(line.done,false);
    const reply = JSON.parse(line.value);
    assert.equal(reply.id,requestId);
    assert.equal(reply.error,undefined);
    return reply.result;
  }
  const init = await rpc('initialize', {protocolVersion:'2025-03-26',capabilities:{},
    clientInfo:{name:'installed-smoke',version:'1'}},1);
  assert.equal(init.serverInfo.version,expected.split('-')[0]);
  await rpc('notifications/initialized',{});
  const {tools} = await rpc('tools/list',{},2);
  assert.ok(tools.some(tool => tool.name === 'windows_status'));
  const source = path.join(dir,'input.txt');
  const target = path.join(dir,'result.txt');
  const marker = randomBytes(16).toString('hex');
  fs.writeFileSync(source, marker, {flag:'wx'});
  const read = await rpc('tools/call',{name:'read_file',arguments:{path:source}},3);
  assert.equal(read.isError,false);
  assert.equal(read.structuredContent.content,marker);
  const write = await rpc('tools/call',{name:'write_file',arguments:{
    path:target,content:read.structuredContent.content+'-delivered'}},4);
  assert.equal(write.isError,false);
  assert.equal(fs.readFileSync(target,'utf8'),marker+'-delivered');
  fs.unlinkSync(target);
  assert.equal(fs.existsSync(target),false);
  assert.equal(fs.readFileSync(source,'utf8'),marker);
  const audit = fs.readFileSync(path.join(dir,'audit.jsonl'),'utf8');
  assert.ok(!audit.includes(marker));
  assert.ok(audit.includes('read_file') && audit.includes('write_file'));
  assert.equal(await observeStdioActivity(id,process.pid),'idle');
  t.diagnostic('MCP version '+init.serverInfo.version+'; tools '+tools.length);
  child.stdin.end();
  assert.deepEqual(await closed,[0,null]);
  verifyPair();
});
