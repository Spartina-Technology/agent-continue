import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setImmediate as tick } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createStreamableHttpBridge } from '../bridge/streamable-http-server.mjs';
import { createWindowsFullMcpRuntime, SERVER_NAME, SERVER_VERSION, startStdioServer } from '../native/desktop-commander/windows-full-mcp.mjs';

const modern = '2026-07-28';
const legacy = '2025-11-25';
const versionKey = 'io.modelcontextprotocol/protocolVersion';
const capabilitiesKey = 'io.modelcontextprotocol/clientCapabilities';
const infoKey = 'io.modelcontextprotocol/clientInfo';
const serverKey = 'io.modelcontextprotocol/serverInfo';
const rpc = (method, params = {}) => ({jsonrpc:'2.0', id:randomUUID(), method, params});
const request = (method, params = {}, v = modern) =>
  rpc(method, {...params, _meta:{[versionKey]:v, [capabilitiesKey]:{}}});
const call = file => request('tools/call', {name:'read_file', arguments:{path:file}});

function complete(body, msg) {
  assert.equal(body.id, msg.id);
  assert.equal(body.error, undefined);
  assert.equal(body.result.resultType, 'complete');
  assert.deepEqual(body.result._meta[serverKey], {name:SERVER_NAME, version:SERVER_VERSION});
  return body.result;
}

function fixture(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-protocol-')));
  const dataDir = fs.mkdtempSync(path.join(home, 'control-'));
  const root = fs.mkdtempSync(path.join(home, 'workspace-'));
  const file = path.join(root, 'marker.txt');
  const marker = randomUUID() + ' \u8bfb\u53d6';
  const scope = {fullAccess:false, workspaceReadOnly:true, computerUseEnabled:false, workspaceRoots:[root]};
  fs.writeFileSync(file, marker, {flag:'wx'});
  t.after(() => {
    try {
      assert.deepEqual(fs.readdirSync(root), ['marker.txt']);
      assert.equal(fs.readFileSync(file, 'utf8'), marker);
    } finally { fs.rmSync(home, {recursive:true,force:true}); }
  });
  return {home,dataDir,scope,file,marker};
}

function nativeFixture(t) {
  const f = fixture(t);
  const managedConfig = path.join(f.dataDir, 'bridge-config.json');
  const save = paused => fs.writeFileSync(managedConfig, JSON.stringify({...f.scope, paused}));
  save(false);
  const audit = path.join(f.dataDir, 'audit.jsonl');
  const runtime = createWindowsFullMcpRuntime({
    managedConfig, env:{}, homedir:f.home, auditLogPath:audit,
    policyFilePath:path.join(f.dataDir,'bridge-policy.json'),
  });
  return {...f, send:runtime.handleParsedPayload, pause:() => save(true), audit};
}

async function httpFixture(t, options = {}) {
  const f = fixture(t);
  const bridge = createStreamableHttpBridge({
    ...f.scope, ...options, dataDir:f.dataDir, profileDir:f.dataDir, homedir:f.home,
    host:'127.0.0.1', port:0, tunnelMode:'local',
  });
  const {port} = await bridge.start();
  t.after(() => bridge.stop());
  const origin = 'http://127.0.0.1:' + port;
  const send = async (msg, changes = {}) => {
    const v = msg.params?._meta?.[versionKey];
    const headers = {'Content-Type':'application/json', Accept:'application/json, text/event-stream',
      Authorization:'Bearer ' + bridge.oauth.getStaticBearerToken()};
    if (v) {
      headers['MCP-Protocol-Version'] = v;
      headers['Mcp-Method'] = msg.method;
      if (msg.method === 'tools/call' && typeof msg.params.name === 'string') headers['Mcp-Name'] = msg.params.name;
    }
    for (const [key,value] of Object.entries(changes)) {
      if (value === null) delete headers[key];
      else headers[key] = value;
    }
    const response = await fetch(origin + '/mcp', {method:'POST', headers, body:JSON.stringify(msg),
      redirect:'error', signal:AbortSignal.timeout(5000)});
    const raw = await response.text();
    return {status:response.status, sid:response.headers.get('mcp-session-id'), body:raw ? JSON.parse(raw) : null};
  };
  return {...f,send,origin,guard:bridge.security,pause:() => bridge.security.setPaused(true)};
}

for (const transport of ['stdio','http']) {
  test(transport + ': discovery, scoped list and read keep per-request policy and independent legacy use', async t => {
    const http = transport === 'http';
    const f = http ? await httpFixture(t) : nativeFixture(t);
    const send = async msg => {
      const response = await f.send(msg);
      if (!http) return response;
      assert.equal(response.status,200);
      if (msg.params?._meta?.[versionKey]) assert.equal(response.sid,null);
      return response.body;
    };
    const discover = request('server/discover');
    const d = complete(await send(discover), discover);
    assert.ok(d.supportedVersions.includes(modern) && d.supportedVersions.includes(legacy));
    assert.ok(d.capabilities.tools);
    const init = await send(rpc('initialize', {protocolVersion:legacy, capabilities:{}}));
    assert.equal(init.result.protocolVersion, legacy);
    const list = request('tools/list');
    const expected = http ? ['echo','read_file'] : ['read_file'];
    const tools = complete(await send(list), list).tools;
    assert.deepEqual(tools.map(x => x.name).sort(), expected);
    assert.equal(tools.find(x => x.name === 'read_file').annotations.readOnlyHint, true);
    const old = await send(rpc('tools/list', {_meta:{progressToken:'legacy'}}));
    assert.deepEqual(old.result.tools, tools);
    assert.equal(old.result.resultType, undefined);
    const read = call(f.file);
    read.params._meta[infoKey] = {name:'test client',version:'1'};
    const result = complete(await send(read), read);
    assert.equal(result.isError,false);
    assert.equal(result.structuredContent.content,f.marker);
    assert.equal(JSON.parse(result.content[0].text).content,f.marker);
    const write = request('tools/call', {name:'write_file',arguments:{path:f.file,content:'not allowed'}});
    assert.equal(complete(await send(write),write).isError,true);
    f.pause();
    const paused = request('tools/list');
    assert.deepEqual(complete(await send(paused),paused).tools,[]);
    const denied = call(f.file);
    assert.equal(complete(await send(denied),denied).isError,true);
  });

  test(transport + ': malformed metadata and unknown versions do not invoke the tool', async t => {
    const http = transport === 'http';
    const f = http ? await httpFixture(t) : nativeFixture(t);
    for (const [meta, code] of [
      [{[versionKey]:modern},-32602],
      [{[capabilitiesKey]:{}},-32602],
      [{[versionKey]:modern,[capabilitiesKey]:[]},-32602],
      [{[versionKey]:modern,[capabilitiesKey]:{},[infoKey]:'not an object'},-32602],
      [{[versionKey]:'2199-01-01',[capabilitiesKey]:{}},-32022],
    ]) {
      const msg = call(f.file);
      msg.params._meta = meta;
      const response = await f.send(msg);
      if (http) assert.equal(response.status,400);
      const body = http ? response.body : response;
      assert.equal(body.id,msg.id);
      assert.equal(body.error.code,code);
      if (code === -32022) {
        assert.equal(body.error.data.requested,meta[versionKey]);
        assert.ok(body.error.data.supported.includes(modern));
      }
    }
    if (http) assert.equal(f.guard.getState().totalCalls,0);
    else assert.equal(fs.existsSync(f.audit),false);
    const inline = call(f.file);
    const res = await f.send(inline);
    assert.equal(complete(http ? res.body : res, inline).structuredContent.content,f.marker);
  });

  test(transport + ': malformed tool messages and mixed batches never dispatch any member', async t => {
    const http = transport === 'http';
    const f = http ? await httpFixture(t) : nativeFixture(t);
    const msg = call(f.file);
    for (const [bad, code] of [
      [[rpc('tools/call',{name:'read_file',arguments:{path:f.file}}),msg], -32600],
      [{...msg,id:null}, -32600],
      [{...msg,id:0.1}, -32600],
      [request('tools/call',{name:'no_such_tool'}), -32602],
      [request('tools/call',{name:'read_file',arguments:[]}), -32602],
      [request('tools/call',{name:'read_file',arguments:null}), -32602],
      [request('tools/call'), -32602],
    ]) {
      const response = await f.send(bad);
      if (http) assert.equal(response.status,400);
      const body = http ? response.body : response;
      assert.equal(body.error?.code,code);
      if (code === -32600) assert.equal(Object.hasOwn(body,'id'),false);
    }
    if (http) assert.equal(f.guard.getState().totalCalls,0);
    else assert.equal(fs.existsSync(f.audit),false);
  });
}

test('a paused runtime returns an empty modern catalog even without a workspace restriction', async t => {
  const options = {fullAccess:true, workspaceReadOnly:false, workspaceRoots:[], paused:true};
  const f = await httpFixture(t, options);
  f.pause();
  const runtime = createWindowsFullMcpRuntime({
    ...options, enforceSecurity:true, env:{}, homedir:f.home,
    policyFilePath:path.join(f.dataDir, 'isolated-stdio-policy.json'),
  });
  const list = request('tools/list');
  assert.deepEqual(complete((await f.send(list)).body,list).tools,[]);
  assert.deepEqual(complete(await runtime.handleParsedPayload(list),list).tools,[]);
  assert.equal(f.guard.getState().totalCalls,0);
});

test('stdio: duplicate ID never dispatches; cancellation does not declare the handler idle early', async t => {
  const f = fixture(t);
  const input = new PassThrough();
  const output = new PassThrough();
  const server = startStdioServer({input, output, exitOnClose:false, runtimeOptions:{
    env:{}, homedir:f.home, policyFilePath:path.join(f.dataDir, 'bridge-policy.json'),
  }});
  t.after(() => server.shutdown());
  const replies = [];
  output.on('data', chunk => replies.push(JSON.parse(chunk.toString())));
  const send = msg => input.write(JSON.stringify(msg) + '\n');
  const ping = request('ping');
  const gate = Promise.withResolvers();
  const dispatch = server.runtime.handleParsedPayload;
  let calls = 0;
  server.runtime.handleParsedPayload = async msg => {
    calls++;
    await gate.promise;
    return dispatch(msg);
  };
  send(ping);
  await tick();
  send(ping);
  send({jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:ping.id}});
  await tick();
  assert.equal(calls,1);
  assert.equal(replies.length,1);
  assert.equal(replies[0].error.code,-32600);
  assert.equal(server.getActivity().idle,false);
  gate.resolve();
  await tick();
  assert.equal(server.getActivity().idle,true);
  assert.equal(replies.length,1);
  send(ping);
  await tick();
  assert.equal(calls,2);
  complete(replies[1],ping);
});

test('stdio: cancellation suppresses the pending read only; another request still returns', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.dataDir,'bridge-config.json'),JSON.stringify(f.scope));
  const entry = fileURLToPath(new URL('../native/desktop-commander/windows-full-mcp.mjs', import.meta.url));
  const read = call(f.file);
  const cancel = {jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:read.id}};
  const ping = request('ping');
  const frames = [read,cancel,ping].map(frame => JSON.stringify(frame) + '\n').join('');
  const child = spawnSync(process.execPath,[entry],{
    cwd:f.home, input:frames, windowsHide:true, encoding:'utf8', timeout:10000,
    env:{SystemRoot:process.env.SystemRoot, HOME:f.home, USERPROFILE:f.home, LOCALAPPDATA:f.home,
      AC_BRIDGE_POLICY_FILE:path.join(f.dataDir,'bridge-policy.json'),
      AC_BRIDGE_AUDIT_LOG:path.join(f.dataDir,'audit.jsonl')},
  });
  assert.equal(child.status,0);
  const replies = child.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(replies.map(x => x.id), [ping.id]);
  complete(replies[0],ping);
});

test('HTTP: check mirrored headers before dispatch; reject mismatches, bad versions and mixed batches', async t => {
  const f = await httpFixture(t);
  const msg = call(f.file);
  for (const headers of [
    {'Mcp-Method':null}, {'Mcp-Method':'Tools/call'}, {'Mcp-Name':'echo'},
    {'Mcp-Name':null}, {'MCP-Protocol-Version':null}, {'MCP-Protocol-Version':legacy},
    {'Mcp-Name':'=?base64?!!!?='},
  ]) {
    const {status,body} = await f.send(msg,headers);
    assert.equal(status,400);
    assert.equal(body.id,msg.id);
    assert.equal(body.error.code,-32020);
  }
  assert.equal((await f.send(msg,{Authorization:null})).status,401);
  assert.equal((await f.send(msg,{Origin:'https://unrelated.example'})).status,403);
  const missingMeta = rpc('tools/call',{name:'read_file',arguments:{path:f.file}});
  const incomplete = await f.send(missingMeta,{'Mcp-Method':'tools/call','Mcp-Name':'read_file'});
  assert.equal(incomplete.status,400);
  assert.equal(incomplete.body.error.code,-32020);
  const unknown = request('example/unknown');
  const bad = await f.send(unknown);
  assert.equal(bad.status,404);
  assert.equal(bad.body.error.code,-32601);
  const mixed = await f.send([rpc('initialize',{protocolVersion:legacy}),msg]);
  assert.equal(mixed.status,400);
  assert.equal(mixed.sid,null);
  assert.equal(f.guard.getState().totalCalls,0);
  const encoded = '=?base64?' + Buffer.from('read_file').toString('base64') + '?=';
  const good = await f.send(msg,{'Mcp-Name':encoded, Origin:f.origin});
  assert.equal(good.status,200);
  assert.equal(complete(good.body,msg).structuredContent.content,f.marker);
  assert.equal(f.guard.getState().totalCalls,1);
});

test('HTTP: a modern request never depends on or issues a legacy session', async t => {
  const f = await httpFixture(t);
  const init = await f.send(rpc('initialize',{protocolVersion:legacy}));
  assert.ok(init.sid);
  const ping = request('ping');
  const res = await f.send(ping,{'Mcp-Session-Id':'unrelated'});
  assert.equal(res.status,200);
  assert.equal(res.sid,null);
  complete(res.body,ping);
  const old = await f.send(rpc('ping'),{'Mcp-Session-Id':init.sid,'MCP-Protocol-Version':legacy});
  assert.equal(old.status,200);
  assert.deepEqual(old.body.result,{});
  const notify = request('notifications/cancelled',{requestId:'unused'});
  delete notify.id;
  const handled = await f.send(notify);
  assert.equal(handled.status,202);
  assert.equal(handled.body,null);
});
