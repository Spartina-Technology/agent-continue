import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { buildPackage } from '../native/bootstrap/build-package.mjs';
import { pathToFileURL, fileURLToPath } from 'node:url';

// WindowsSetup embeds mcp-security, whereas the standalone ZIP imports it.
function checkedZipEntry(root) {
  assert.ok(path.isAbsolute(root));
  const main = 'native/desktop-commander/windows-full-mcp.mjs';
  for (const rel of [main, 'bridge/mcp-security.mjs']) {
    assert.ok(fs.readFileSync(path.join(root, rel)).equals(fs.readFileSync(new URL('../' + rel, import.meta.url))),
      'Standalone ZIP differs from source: ' + rel);
  }
  return path.join(root, main);
}

for (const {zipRoot, alias} of [{}, {alias:true},
  ...(process.env.AC_BRIDGE_ZIP_ROOT ? [{zipRoot:process.env.AC_BRIDGE_ZIP_ROOT}] : [])])
test((zipRoot ? 'standalone Bridge ZIP' : alias ? 'aliased flat payload' : 'modern flat payload') +
  ' produces one scoped receipt per fresh local marker, not hosted identity', async t => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-packaged-read-')));
  t.after(() => fs.rmSync(home, {recursive:true, force:true}));
  const pkg = path.join(home, 'kit');
  buildPackage(pkg);
  const filename = 'windows-full-mcp.mjs';
  const localEntry = path.join(pkg, 'payload', filename);
  let entry = zipRoot ? checkedZipEntry(zipRoot)
    : path.join(process.env.AC_REHEARSAL_PACKAGE || pkg, 'payload', filename);
  if (!zipRoot) assert.ok(path.isAbsolute(entry) && fs.readFileSync(entry).equals(fs.readFileSync(localEntry)));
  if (alias) {
    const link = path.join(home, 'package alias');
    fs.symlinkSync(path.dirname(localEntry), link, process.platform === 'win32' ? 'junction' : 'dir');
    entry = path.join(link, filename);
  }
  const source = fileURLToPath(new URL('../bridge/bridge-events.mjs', import.meta.url));
  const events = zipRoot ? path.join(zipRoot, 'bridge', 'bridge-events.mjs') : source;
  if (zipRoot) assert.ok(fs.readFileSync(events).equals(fs.readFileSync(source)));
  const {createClientReadCheck} = await import(pathToFileURL(events).href);
  const dataDir = fs.mkdtempSync(path.join(home, 'control-'));
  const root = fs.mkdtempSync(path.join(home, 'work-'));
  const audit = path.join(dataDir,'audit.jsonl');
  const config = path.join(dataDir,'bridge-config.json');
  const scope = {fullAccess:false, workspaceReadOnly:true, workspaceRoots:[root], computerUseEnabled:false};
  fs.writeFileSync(config, JSON.stringify(scope));
  const check = createClientReadCheck({dataDir, context:()=>({root, binding:'isolated-fixture'})});
  const child = spawn(process.execPath,[entry],{
    cwd:home, windowsHide:true, timeout:15000, stdio:['pipe','pipe','ignore'],
    env:{HOME:home, USERPROFILE:home, LOCALAPPDATA:home, APPDATA:home, TEMP:home, TMP:home,
      SystemRoot:process.env.SystemRoot, AC_BRIDGE_POLICY_FILE:path.join(dataDir,'bridge-policy.json'),
      AC_BRIDGE_AUDIT_LOG:audit},
  });
  const closed = once(child,'close');
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  async function request(method, args = {}) {
    const id = randomUUID();
    const params = {...args, _meta:{
      'io.modelcontextprotocol/protocolVersion':'2026-07-28',
      'io.modelcontextprotocol/clientCapabilities':{},
      'io.modelcontextprotocol/clientInfo':{name:'local-package-test',version:'1'},
    }};
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params}) + '\n');
    const line = await lines.next();
    assert.equal(line.done,false);
    const reply = JSON.parse(line.value);
    assert.equal(reply.id,id);
    assert.equal(reply.error,undefined);
    assert.equal(reply.result.resultType,'complete');
    return reply.result;
  }
  try {
    const d = await request('server/discover');
    assert.ok(d.supportedVersions.includes('2026-07-28'));
    assert.equal(d._meta['io.modelcontextprotocol/serverInfo'].name,'agent-continue-windows-full-mcp');
    assert.deepEqual((await request('tools/list')).tools.map(x=>x.name),['read_file']);
    for (const surface of ['chatgpt','dot']) {
      const before = Date.now();
      const probe = check.start(surface);
      assert.equal(probe.ok,true);
      const read = await request('tools/call',{name:'read_file',arguments:{path:probe.file}});
      assert.equal(read.isError,false);
      const answer = read.structuredContent.content;
      assert.ok(answer.startsWith('AC_HOSTED_READ_' + surface + '_'));
      assert.equal(fs.readFileSync(audit,'utf8').includes(answer.trim()),false);
      // Let the parent clock advance past the worker's audit tick on Windows.
      // Never adjust receipt timestamps or retry a rejected challenge.
      if (process.platform === 'win32') await new Promise(resolve => setTimeout(resolve, 32));
      const result = check.finish(probe.id,answer);
      if (!result.ok) {
        const lines = fs.readFileSync(audit,'utf8').trimEnd().split('\n');
        const row = JSON.parse(lines.at(-1));
        const stamp = Date.parse(row.at);
        const digest = 'probe-sha256:' + createHash('sha256').update(probe.file).digest('hex');
        t.diagnostic(JSON.stringify({surface, rows:lines.length, startedDeltaMs:stamp-before,
          finishDeltaMs:Date.now()-stamp, summaryMatches:row.summary === (probe.file.length > 120 ? digest : probe.file),
          principalMatches:row.principal === 'openai-tunnel-stdio:openai-official-tunnel',
          readOk:row.tool === 'read_file' && row.outcome === 'ok'}));
      }
      assert.deepEqual(result,
        {ok:true,code:'read-correlated',cleaned:true,clientIdentityVerified:false});
      assert.equal(check.finish(probe.id,answer).ok,false);
      assert.deepEqual(fs.readdirSync(root),[]);
    }
    assert.equal(fs.readFileSync(audit,'utf8').trim().split('\n').length,2);
    // A client may keep tool descriptors from a previous, broader policy.
    const file = path.join(root,'policy-check.txt');
    fs.writeFileSync(file,'unchanged');
    const write = await request('tools/call',{name:'write_file',
      arguments:{path:file,mode:'overwrite',content:'unexpected'}});
    assert.equal(write.isError,true);
    assert.equal(fs.readFileSync(file,'utf8'),'unchanged');
    fs.writeFileSync(config, JSON.stringify({...scope,paused:true}));
    const paused = await request('tools/call',{name:'read_file',arguments:{path:file}});
    assert.equal(paused.isError,true);
    assert.ok(!JSON.stringify(paused).includes('unchanged'));
    assert.deepEqual((await request('tools/list')).tools,[]);
  } finally {
    check.cancel();
    child.stdin.end();
    assert.deepEqual(await closed,[0,null]);
  }
});

for (const mode of ['flat', 'scoped', ...(process.env.AC_BRIDGE_ZIP_ROOT ? ['zip'] : [])])
for (const loseReceipt of [false, true]) test(
  mode + ' packaged MCP reads fresh fixtures and reverses one delivery across a restart' +
    (loseReceipt ? ' after an unobserved edit receipt' : ''), async t => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-local-read-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = fs.mkdtempSync(path.join(home, 'work-'));
  const control = fs.mkdtempSync(path.join(home, 'control-'));
  const scoped = mode !== 'flat';
  const outside = path.join(home, 'outside.txt');
  fs.writeFileSync(outside, 'unchanged');
  if (scoped) fs.writeFileSync(path.join(control, 'bridge-config.json'), JSON.stringify({
    fullAccess:false, workspaceRoots:[root], computerUseEnabled:false,
  }));
  const pkg = path.join(home, 'bootstrap');
  buildPackage(pkg);
  const name = 'windows-full-mcp.mjs';
  const entry = mode === 'zip'
    ? checkedZipEntry(process.env.AC_BRIDGE_ZIP_ROOT)
    : path.join(home, name);
  const manifest = JSON.parse(fs.readFileSync(path.join(pkg, 'payload-manifest.json'), 'utf8'));
  const kit = process.env.AC_REHEARSAL_PACKAGE;
  const bytes = fs.readFileSync(path.join(kit || pkg, 'payload', name));
  if (kit) {
    assert.ok(path.isAbsolute(kit));
    assert.ok(bytes.equals(fs.readFileSync(path.join(pkg, 'payload', name))), 'kit entry differs from build');
    assert.ok(fs.readFileSync(path.join(kit, 'payload-manifest.json')).equals(
      fs.readFileSync(path.join(pkg, 'payload-manifest.json'))), 'kit manifest differs from build');
    t.diagnostic('Verified extracted WindowsSetup manifest and MCP entry against fresh build');
  }
  assert.equal(createHash('sha256').update(bytes).digest('hex'), manifest.files.find(f => f.path === name).sha256);
  if (mode !== 'zip') fs.writeFileSync(entry, bytes, { flag: 'wx' });
  const file = path.join(root, 'probe.txt');
  const task = randomUUID();
  const artifact = path.join(root, task + '.txt');
  const original = 'before\r\n' + task + ':pending\r\nafter';
  const delivered = original.replace(':pending', ':delivered');
  fs.writeFileSync(artifact, original, { flag: 'wx' });
  for (let attempt = 0; attempt < 2; attempt++) {
    const marker = randomUUID() + ' \u4e2d\u6587';
    fs.writeFileSync(file, marker);
    const child = spawn(process.execPath, [entry], {
      cwd: root, windowsHide: true, timeout: 12000, stdio: ['pipe', 'pipe', 'ignore'],
      env: { HOME: root, TEMP: root, TMP: root, USERPROFILE: root, LOCALAPPDATA: root, APPDATA: root,
        ...(scoped ? {AC_BRIDGE_POLICY_FILE:path.join(control,'bridge-policy.json'),
          AC_BRIDGE_AUDIT_LOG:path.join(control,'audit.jsonl')} : {}),
        ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}) },
    });
    const closed = once(child, 'close');
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const send = request => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...request }) + '\n');
    async function call(id, method, params) {
      send({ id, method, params });
      const line = await lines.next();
      assert.equal(line.done, false);
      const reply = JSON.parse(line.value);
      assert.equal(reply.id, id);
      assert.equal(reply.error, undefined);
      return reply.result;
    }
    try {
      const hello = await call(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {},
        clientInfo: { name: 'local-read-test', version: '1' } });
      assert.equal(hello.serverInfo.name, 'agent-continue-windows-full-mcp');
      send({ method: 'notifications/initialized' });
      const catalog = await call(2, 'tools/list', {});
      assert.ok(catalog.tools.some(tool => tool.name === 'read_file'));
      const read = await call(3, 'tools/call', { name: 'read_file', arguments: { path: file } });
      assert.equal(read.isError, false);
      assert.equal(read.structuredContent.content, marker);
      assert.equal(fs.readFileSync(file, 'utf8'), marker);
      if (scoped) {
        assert.deepEqual(catalog.tools.map(tool => tool.name).sort(), ['read_file','write_file']);
        const denied = await call(6, 'tools/call', {name:'write_file', arguments:{path:outside,content:'changed'}});
        assert.equal(denied.isError, true);
        assert.equal(fs.readFileSync(outside,'utf8'), 'unchanged');
      } else assert.ok(catalog.tools.some(tool => tool.name === 'edit_file'));
      const before = attempt ? delivered : original;
      const after = attempt ? original : delivered;
      const observed = await call(4, 'tools/call', { name: 'read_file', arguments: { path: artifact } });
      assert.equal(observed.isError, false);
      assert.equal(observed.structuredContent.content.replace(/\r\n/g, '\n'), before.replace(/\r\n/g, '\n'));
      assert.deepEqual(fs.readFileSync(artifact), Buffer.from(before));
      const edit = scoped ? {name:'write_file', arguments:{path:artifact,content:after,mode:'overwrite'}} : { name: 'edit_file', arguments: {
        path: artifact, edits: [{ target: before.split('\r\n')[1], replacement: after.split('\r\n')[1] }],
      } };
      if (!attempt && loseReceipt) {
        // Drop the application receipt. The next process must reconcile by reading the same task.
        send({ id: 5, method: 'tools/call', params: edit });
        continue;
      }
      const edited = await call(5, 'tools/call', edit);
      assert.equal(edited.isError, false);
      assert.deepEqual(fs.readFileSync(artifact), Buffer.from(after));
    } finally {
      child.stdin.end();
      assert.deepEqual(await closed, [0, null]);
    }
  }
  assert.deepEqual(fs.readFileSync(artifact), Buffer.from(original));
});
