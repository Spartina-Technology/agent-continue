import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {prepareHostedRead, correlateAudit} from '../scripts/hosted-read-acceptance.mjs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import { observeStdioActivity } from '../bridge/tunnel-supervisor.mjs';
import os from 'node:os';
import net from 'node:net';
import { readReleasePointer, verifyImmutableReleaseDir, inspectReleaseLabels, REQUIRED_RELEASE_FILES } from '../bridge/release-manager.mjs';
import { observeLocalBridge } from '../bridge/windows-bridge-cli.mjs';

const expected = process.env.AC_TEST_INSTALLED_RELEASE;
test('installed Bridge cold starts twice with the selected identity and isolated local state',
  {skip:!expected || process.platform !== 'win32', timeout:30000}, async t => {
  assert.match(expected, /^\d+\.\d+\.\d+-[a-f0-9]{12}$/);
  const root = path.join(process.env.LOCALAPPDATA, 'AgentContinueBridge');
  const {pointer} = readReleasePointer(root);
  assert.equal(pointer.releaseId, expected);
  const release = verifyImmutableReleaseDir(root, expected, {expectedManifestSha256:pointer.manifestSha256});
  assert.equal(release.ok, true);
  assert.equal(inspectReleaseLabels(release, pointer.version).state, 'LabelsMatch');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-cold-'));
  t.after(() => fs.promises.rm(dir, {recursive:true, force:true, maxRetries:5}));
  const copy = rel => {
    const dest = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dest), {recursive:true});
    fs.copyFileSync(path.join(root, rel), dest);
  };
  copy('launcher/bridge-launcher.mjs');
  copy('current-release.json');
  for (const file of ['release-manifest.json', ...REQUIRED_RELEASE_FILES]) {
    copy(path.join('releases', expected, file));
  }
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const {port} = server.address();
  await new Promise(resolve => server.close(resolve));
  for (let attempt = 0; attempt < 2; attempt++) {
    const child = spawn(process.execPath, [path.join(dir,'launcher','bridge-launcher.mjs'),
      'start','--mode','local','--host','127.0.0.1','--port',String(port),'--data-dir',dir,'--no-download'],
      {cwd:dir, windowsHide:true, timeout:12000, stdio:'ignore',
        env:{PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, HOME:dir, USERPROFILE:dir,
          TEMP:dir, TMP:dir, APPDATA:dir, LOCALAPPDATA:dir, AC_BRIDGE_EXPECTED_RELEASE:expected}});
    const closed = once(child, 'close');
    try {
      let identity;
      for (let i = 0; i < 80 && child.exitCode === null; i++) {
        await delay(100);
        if (!fs.existsSync(path.join(dir, 'bridge-config.json'))) continue;
        identity = await observeLocalBridge(dir, port);
        if (identity.pid === child.pid) break;
      }
      assert.equal(identity?.state, 'Authenticated');
      assert.equal(identity.pid, child.pid);
      assert.equal(identity.releaseId, expected);
      t.diagnostic('Local launch ' + (attempt + 1) + ' verified ' + expected);
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill();
      await closed;
    }
  }
});

for (const restricted of [false,true]) test('installed launcher delivery and restart: ' +
  (restricted ? 'managed workspace' : 'legacy isolated policy'),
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
  const {runDir:dir, probes} = prepareHostedRead();
  t.after(() => fs.promises.rm(dir, {recursive:true, force:true, maxRetries:5}));
  let policy = path.join(dir,'policy.json');
  if (restricted) {
    const control = fs.mkdtempSync(path.join(os.tmpdir(),'ac-control-'));
    t.after(() => fs.promises.rm(control,{recursive:true,force:true,maxRetries:5}));
    policy = path.join(control,'bridge-policy.json');
    fs.writeFileSync(path.join(control,'bridge-config.json'), JSON.stringify({
      fullAccess:false, workspaceRoots:[dir],
    }), {flag:'wx'});
  }
  async function startClient() {
    verifyPair();
    const id = randomBytes(16).toString('hex');
    const child = spawn(process.execPath, [launcher('windows-full-mcp')], {
      windowsHide:true, cwd:dir, timeout:8000, stdio:['pipe','pipe','ignore'],
      env:{SystemRoot:process.env.SystemRoot, PATH:process.env.PATH,
        HOME:dir, USERPROFILE:dir, TEMP:dir, TMP:dir, LOCALAPPDATA:dir, APPDATA:dir,
        AC_BRIDGE_INSTALL_DIR:root, AC_STDIO_OBSERVATION_ID:id,
        AC_BRIDGE_POLICY_FILE:policy,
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
    if (restricted) assert.deepEqual(tools.map(tool => tool.name).sort(), ['read_file','write_file']);
    else assert.ok(tools.some(tool => tool.name === 'windows_status'));
    t.diagnostic('MCP version '+init.serverInfo.version+'; tools '+tools.length);
    return {rpc, async close() {
      assert.equal(await observeStdioActivity(id,process.pid),'idle');
      child.stdin.end();
      assert.deepEqual(await closed,[0,null]);
    }};
  }
  const first = await startClient();
  const {rpc} = first;
  // Local stdio exercises the receipt format, not the identity of a hosted client.
  let requestId = 10;
  const bothOpenedAt = Date.now();
  let priorText;
  for (const [surface, probe] of Object.entries(probes)) {
    await delay(20);
    const openedAt = Date.now();
    const result = await rpc('tools/call',{name:'read_file',arguments:{path:probe.file}},requestId++);
    assert.equal(result.isError, false);
    await delay(20);
    const closedAt = Date.now();
    const receipt = correlateAudit(dir, surface, result.structuredContent.content, openedAt, closedAt);
    assert.deepEqual(receipt, {surface, callsInWindow:1, auditMatched:true, markerMatched:true,
      correlated:true, toolInvocationVerified:false});
    if (priorText) {
      const mixed = correlateAudit(dir, surface, priorText, openedAt, closedAt);
      assert.equal(mixed.auditMatched, true);
      assert.equal(mixed.correlated, false);
      const overlapping = correlateAudit(dir, surface, result.structuredContent.content, bothOpenedAt, closedAt);
      assert.equal(overlapping.callsInWindow, 2);
      assert.equal(overlapping.correlated, false);
    }
    priorText = result.structuredContent.content;
    t.diagnostic(surface + ' fixture: installed stdio receipt correlated, hosted identity unverified');
  }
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
  await first.close();
  const auditPath = path.join(dir,'audit.jsonl');
  const beforeRestart = fs.readFileSync(auditPath,'utf8');
  const second = await startClient();
  const recovered = await second.rpc('tools/call',{name:'read_file',arguments:{path:target}},3);
  assert.equal(recovered.isError,false);
  assert.equal(recovered.structuredContent.content,marker+'-delivered');
  await second.close();
  assert.equal(fs.readFileSync(target,'utf8'),marker+'-delivered');
  fs.unlinkSync(target);
  assert.equal(fs.existsSync(target),false);
  assert.equal(fs.readFileSync(source,'utf8'),marker);
  const audit = fs.readFileSync(auditPath,'utf8');
  assert.ok(audit.startsWith(beforeRestart));
  const resumedAudit = audit.slice(beforeRestart.length);
  assert.ok(resumedAudit.includes('read_file') && !resumedAudit.includes('write_file'));
  assert.ok(!audit.includes(marker));
  assert.ok(audit.includes('read_file') && audit.includes('write_file'));
  verifyPair();
});
