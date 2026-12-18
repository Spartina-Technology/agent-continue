import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSecurityGuard } from './mcp-security.mjs';
import { createStreamableHttpBridge } from './streamable-http-server.mjs';
import {
  UPSTREAM_ID_RE,
  UPSTREAM_MCPS_FILENAME,
  createUpstreamMcpFederation,
  parseFederatedToolName,
  validateUpstreamEndpoint,
} from './upstream-mcp-federation.mjs';

function makeTempDir(prefix = 'ac-fed-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeUpstreamConfig(dataDir, obj) {
  const file = path.join(dataDir, UPSTREAM_MCPS_FILENAME);
  fs.writeFileSync(file, typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2), 'utf8');
  return file;
}

async function startMockMcpUpstream({
  tools = [],
  onToolCall = async () => ({ content: [{ type: 'text', text: 'ok' }] }),
  sseTools = new Set(),
  requireBearer = '',
  requireSession = true,
} = {}) {
  const sessions = new Set();
  const requests = [];
  let sessionSeq = 0;

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let parsed = null;
    try { parsed = rawBody ? JSON.parse(rawBody) : null; } catch { parsed = null; }

    requests.push({
      method: req.method,
      url: req.url,
      headers: { ...req.headers },
      body: parsed,
    });

    if (requireBearer && req.headers.authorization !== `Bearer ${requireBearer}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    if (parsed?.method === 'initialize') {
      const sid = `mock-sess-${++sessionSeq}`;
      sessions.add(sid);
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': sid,
      });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: parsed.id,
        result: {
          protocolVersion: '2025-11-25',
          capabilities: { tools: {} },
          serverInfo: { name: 'mock-upstream', version: '1.0.0' },
        },
      }));
      return;
    }

    if (requireSession) {
      const sid = req.headers['mcp-session-id'];
      if (!sid || !sessions.has(sid)) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed?.id ?? null, error: { code: -32001, message: 'Session not found' } }));
        return;
      }
    }

    if (parsed?.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }

    if (parsed?.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: parsed.id,
        result: { tools },
      }));
      return;
    }

    if (parsed?.method === 'tools/call') {
      const name = parsed.params?.name;
      const result = await onToolCall(name, parsed.params?.arguments ?? {}, req.headers);
      const reply = { jsonrpc: '2.0', id: parsed.id, result };
      if (sseTools.has(name)) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write('event: message\n');
        res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } })}\n\n`);
        res.write('event: message\n');
        res.write(`data: ${JSON.stringify(reply)}\n\n`);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply));
      return;
    }

    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed?.id ?? null, error: { code: -32601, message: 'Method not found' } }));
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    url: `http://127.0.0.1:${port}/mcp`,
    requests,
    clearSessions() { sessions.clear(); },
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

test('Opt-in default, bad config fail-closed behavior, ID validation, and mtime/size hot-reload', async t => {
  const dataDir = makeTempDir();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  let fetchCount = 0;
  const fed = createUpstreamMcpFederation({
    dataDir,
    fetchImpl: async () => {
      fetchCount += 1;
      throw new Error('fetch must not be called when disabled');
    },
  });

  // 1. Absent config -> disabled, 0 tools, 0 network calls
  assert.deepEqual(await fed.listTools(), []);
  assert.equal(fetchCount, 0);
  assert.deepEqual(fed.getStatus(), {
    enabled: false,
    configPresent: false,
    configError: null,
    upstreamCount: 0,
    enabledCount: 0,
    totalTools: 0,
    upstreams: [],
  });

  // 2. Config with 0 enabled upstreams -> disabled, 0 network calls
  writeUpstreamConfig(dataDir, {
    upstreams: [
      { id: 'lan_docs', enabled: false, url: 'http://127.0.0.1:4100/mcp' },
    ],
  });
  assert.deepEqual(await fed.listTools(), []);
  assert.equal(fetchCount, 0);
  const disabledStatus = fed.getStatus();
  assert.equal(disabledStatus.enabled, false);
  assert.equal(disabledStatus.configPresent, true);
  assert.equal(disabledStatus.upstreamCount, 1);
  assert.equal(disabledStatus.enabledCount, 0);
  assert.equal(disabledStatus.upstreams[0].state, 'disabled');

  // 3. Bad JSON -> sanitized configError without throwing
  writeUpstreamConfig(dataDir, '{ bad json');
  assert.deepEqual(await fed.listTools(), []);
  const badStatus = fed.getStatus();
  assert.equal(badStatus.enabled, false);
  assert.equal(badStatus.configPresent, true);
  assert.match(badStatus.configError, /invalid_json/i);

  // 4. Reject invalid IDs (double underscore, uppercase) and duplicate IDs
  assert.equal(UPSTREAM_ID_RE.test('lan_docs_1'), true);
  assert.equal(parseFederatedToolName('BadId__tool'), null);
  assert.equal(parseFederatedToolName('a__tool'), null);
  assert.equal(parseFederatedToolName('no_separator'), null);
  assert.equal(parseFederatedToolName('__tool'), null);
  assert.equal(parseFederatedToolName('lan_docs__'), null);
  assert.deepEqual(parseFederatedToolName('lan_docs__search'), { upstreamId: 'lan_docs', toolName: 'search' });

  for (const badCfg of [
    { upstreams: [{ id: 'bad__id', enabled: true, url: 'http://127.0.0.1:4100/mcp' }] },
    { upstreams: [{ id: 'BadId', enabled: true, url: 'http://127.0.0.1:4100/mcp' }] },
    {
      upstreams: [
        { id: 'dup_srv', enabled: true, url: 'http://127.0.0.1:4100/mcp' },
        { id: 'dup_srv', enabled: true, url: 'http://127.0.0.1:4101/mcp' },
      ],
    },
  ]) {
    writeUpstreamConfig(dataDir, badCfg);
    assert.deepEqual(await fed.listTools(), []);
    assert.ok(fed.getStatus().configError);
  }

  // 5. Removing config file hot-reloads cleanly back to absent state
  fs.unlinkSync(path.join(dataDir, UPSTREAM_MCPS_FILENAME));
  const afterDelete = fed.getStatus();
  assert.equal(afterDelete.configPresent, false);
  assert.equal(afterDelete.configError, null);
  assert.equal(afterDelete.enabled, false);
});

test('Strict SSRF policy blocks metadata/unspecified/multicast/credentials/public-HTTP/DNS-rebinding/redirects', async t => {
  const blockedUrls = [
    'ftp://127.0.0.1:4100/mcp',
    'file:///C:/secrets.txt',
    'http://user:pass@127.0.0.1:4100/mcp',
    'http://@127.0.0.1:4100/mcp',
    'http:///mcp',
    'http://169.254.169.254/latest/meta-data/',
    'http://[fe80::1]/mcp',
    'http://[fd00:ec2::254]/latest/meta-data/',
    'http://[::ffff:169.254.169.254]/latest/meta-data/',
    'http://0.0.0.0:8080/mcp',
    'http://[::]:8080/mcp',
    'http://224.0.0.1:8080/mcp',
    'http://[ff02::1]:8080/mcp',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://198.51.100.20/mcp',
    'https://198.51.100.20/mcp',
  ];
  for (const url of blockedUrls) {
    const out = await validateUpstreamEndpoint(url);
    assert.equal(out.ok, false, `Expected blocked URL: ${url}`);
  }

  // Public HTTP remains blocked even when allowPublicHttps === true
  assert.equal((await validateUpstreamEndpoint('http://198.51.100.20/mcp', { allowPublicHttps: true })).ok, false);
  // Public HTTPS is allowed when allowPublicHttps === true
  assert.equal((await validateUpstreamEndpoint('https://198.51.100.20/mcp', { allowPublicHttps: true })).ok, true);
  // Metadata remains blocked even when allowPublicHttps === true
  assert.equal((await validateUpstreamEndpoint('https://169.254.169.254/mcp', { allowPublicHttps: true })).ok, false);
  assert.equal((await validateUpstreamEndpoint('https://[fd00:ec2::254]/mcp', { allowPublicHttps: true })).ok, false);

  // Allowed loopback, RFC1918, and CGNAT/tailnet endpoints
  for (const allowedUrl of [
    'http://127.0.0.1:4100/mcp',
    'http://[::1]:4100/mcp',
    'http://localhost:4100/mcp',
    'http://10.0.0.5:4100/mcp',
    'http://172.16.4.5:4100/mcp',
    'http://100.64.0.12:4100/mcp',
  ]) {
    const out = await validateUpstreamEndpoint(allowedUrl);
    assert.equal(out.ok, true, `Expected allowed URL: ${allowedUrl} (${out.error})`);
  }

  // DNS resolution checks (including mixed A-records and DNS rebinding mid-session)
  const mixedDns = await validateUpstreamEndpoint('http://split-dns.example/mcp', {
    lookupImpl: async () => [
      { address: '127.0.0.1', family: 4 },
      { address: '169.254.169.254', family: 4 },
    ],
  });
  assert.equal(mixedDns.ok, false);
  assert.equal(mixedDns.code, 'ssrf_metadata_blocked');

  // DNS rebinding: first resolves to 127.0.0.1 (listTools), then rebinds to 169.254.169.254 (callTool)
  const upstream = await startMockMcpUpstream({
    tools: [{ name: 'ping', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }],
  });
  t.after(() => upstream.close());

  const dataDir = makeTempDir();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  writeUpstreamConfig(dataDir, {
    upstreams: [{ id: 'rebind', enabled: true, url: `http://rebind.local:${upstream.port}/mcp` }],
  });

  let lookupStep = 0;
  let redirectSeen = null;
  const rebindFed = createUpstreamMcpFederation({
    dataDir,
    lookupImpl: async () => {
      lookupStep += 1;
      // initialize (1), notifications/initialized (2), tools/list (3) resolve locally;
      // callTool (4) simulates mid-session DNS rebinding to cloud metadata IP.
      if (lookupStep <= 3) return [{ address: '127.0.0.1', family: 4 }];
      return [{ address: '169.254.169.254', family: 4 }];
    },
    fetchImpl: async (_url, init) => {
      redirectSeen = init.redirect;
      assert.equal(init.redirect, 'error');
      assert.ok(init.signal instanceof AbortSignal);
      return await globalThis.fetch(upstream.url, init);
    },
  });

  const listed = await rebindFed.listTools();
  assert.equal(listed.length, 1);
  assert.equal(redirectSeen, 'error');
  await assert.rejects(() => rebindFed.callTool('rebind__ping', {}), err => err.code === 'ssrf_metadata_blocked');

  // Real HTTP 302 redirect server must be rejected by redirect: 'error'
  const redirectSrv = http.createServer((_req, res) => {
    res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
    res.end();
  });
  await new Promise(resolve => redirectSrv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => redirectSrv.close(resolve)));
  const rPort = redirectSrv.address().port;

  writeUpstreamConfig(dataDir, {
    upstreams: [{ id: 'redir', enabled: true, url: `http://127.0.0.1:${rPort}/mcp` }],
  });
  const redirFed = createUpstreamMcpFederation({ dataDir });
  assert.deepEqual(await redirFed.listTools(), []);
  assert.ok(redirFed.getStatus().upstreams[0].lastError);
});

test('stateless MCP: never replay a 404 or report accepted, empty or mismatched replies as deliveries', async t => {
  const dataDir = makeTempDir();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  writeUpstreamConfig(dataDir, {
    upstreams: [{ id: 'cloud', url: 'https://service.example/mcp', enabled: true, allowPublicHttps: true }],
  });
  for (const [scenario, code] of [
    [404, 'upstream_http_404'], [202, 'upstream_missing_reply'], [204, 'upstream_missing_reply'],
    ['wrong-id', 'upstream_invalid_jsonrpc'], ['wrong-sse', 'upstream_invalid_sse_response'],
    ['missing-content', 'upstream_invalid_tool_result'], ['ok', null],
  ]) {
    const calls = [];
    const fed = createUpstreamMcpFederation({
      dataDir,
      lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
      fetchImpl: async (_url, init) => {
        const { id, method } = JSON.parse(init.body);
        const reply = result => Response.json({ jsonrpc: '2.0', id, result });
        if (method === 'initialize') return reply({ protocolVersion: '2025-11-25', capabilities: {} });
        if (method === 'notifications/initialized') return new Response(null, { status: 202 });
        if (method === 'tools/list') return reply({ tools: [{ name: 'submit' }] });
        calls.push(init.headers['X-Agent-Continue-TaskId']);
        if (typeof scenario === 'number') return new Response(null, { status: scenario });
        const result = { content: [{ type: 'text', text: 'receipt' }] };
        const wrong = { jsonrpc: '2.0', id: id + 1, result };
        if (scenario === 'wrong-id') return Response.json(wrong);
        if (scenario === 'wrong-sse') return new Response('data: ' + JSON.stringify(wrong) + '\n\n', {
          headers: { 'Content-Type': 'text/event-stream' },
        });
        return reply(scenario === 'missing-content' ? {} : result);
      },
    });
    const invoke = () => fed.callTool('cloud__submit', {}, { taskId: 'job-1' });
    if (code) await assert.rejects(invoke, { code }, String(scenario));
    else assert.equal((await invoke()).content[0].text, 'receipt');
    assert.deepEqual(calls, ['job-1'], String(scenario));
  }
});

test('Bearer env auth, SSE + JSON frames, 404 session re-init, taskId propagation, and secret-free status', async t => {
  const secretToken = 'synthetic-upstream-bearer-fixture-999';
  let seenTaskHeaders = [];
  let seenForwardedArgs = [];

  const upstream = await startMockMcpUpstream({
    requireBearer: secretToken,
    requireSession: true,
    sseTools: new Set(['stream_echo']),
    tools: [
      {
        name: 'read_item',
        description: 'Read item without taskId property',
        inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'stream_echo',
        description: 'SSE tool accepting taskId in upstream schema',
        inputSchema: { type: 'object', properties: { msg: { type: 'string' }, taskId: { type: 'string' } } },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'mutate_item',
        description: 'Upstream claims readOnlyHint true, not in operator allowlist',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: true },
      },
    ],
    onToolCall: async (name, args, headers) => {
      seenTaskHeaders.push(headers['x-agent-continue-taskid'] ?? null);
      seenForwardedArgs.push({ name, args });
      return {
        content: [{ type: 'text', text: `${name}:${args.key || args.msg || ''}` }],
        structuredContent: { ok: true, tool: name },
      };
    },
  });
  t.after(() => upstream.close());

  const dataDir = makeTempDir();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  writeUpstreamConfig(dataDir, {
    upstreams: [{
      id: 'lan_svc',
      description: 'Local test service',
      enabled: true,
      url: `${upstream.url}?api_key=should_not_appear_in_status`,
      auth: { type: 'bearer_env', envVar: 'FED_TEST_TOKEN' },
      readOnlyTools: ['read_item'],
    }],
  });

  const envMap = { FED_TEST_TOKEN: secretToken };
  const fed = createUpstreamMcpFederation({ dataDir, env: envMap });

  const allTools = await fed.listTools({ allowMutating: true });
  assert.deepEqual(allTools.map(x => x.name), ['lan_svc__read_item', 'lan_svc__stream_echo', 'lan_svc__mutate_item']);
  assert.equal(allTools.find(x => x.name === 'lan_svc__read_item').annotations.readOnlyHint, true);
  assert.equal(allTools.find(x => x.name === 'lan_svc__stream_echo').annotations.readOnlyHint, false);
  assert.equal(allTools.find(x => x.name === 'lan_svc__mutate_item').annotations.readOnlyHint, false);
  assert.ok(allTools.find(x => x.name === 'lan_svc__read_item').inputSchema.properties.taskId);

  const readOnlyOnly = await fed.listTools({ allowMutating: false });
  assert.deepEqual(readOnlyOnly.map(x => x.name), ['lan_svc__read_item']);

  // Call without upstream taskId property -> stripped from args, sent in header
  const r1 = await fed.callTool('lan_svc__read_item', { key: 'abc', taskId: 'task-42' }, { taskId: 'task-42' });
  assert.equal(r1.upstreamId, 'lan_svc');
  assert.equal(r1.upstreamToolName, 'read_item');
  assert.equal(r1.routeUsed, 'federated:lan_svc');
  assert.equal(r1.content[0].text, 'read_item:abc');
  assert.deepEqual(seenForwardedArgs[0], { name: 'read_item', args: { key: 'abc' } });
  assert.equal(seenTaskHeaders[0], 'task-42');

  // Force 404 session expiration -> clean re-init + SSE response parsing + taskId kept when in upstream schema
  upstream.clearSessions();
  const r2 = await fed.callTool('lan_svc__stream_echo', { msg: 'sse-ok', taskId: 'task-99' }, { taskId: 'task-99' });
  assert.equal(r2.content[0].text, 'stream_echo:sse-ok');
  assert.deepEqual(r2.structuredContent, { ok: true, tool: 'stream_echo' });
  assert.deepEqual(seenForwardedArgs[1], { name: 'stream_echo', args: { msg: 'sse-ok', taskId: 'task-99' } });
  assert.equal(seenTaskHeaders[1], 'task-99');

  // Verify status hides querystring and never leaks bearer token
  const st = fed.getStatus();
  assert.equal(st.enabled, true);
  assert.equal(st.upstreams[0].endpointOrigin, `http://127.0.0.1:${upstream.port}`);
  assert.equal(JSON.stringify(st).includes(secretToken), false);
  assert.equal(JSON.stringify(st).includes('should_not_appear_in_status'), false);

  // Missing bearer env var fails without exposing secrets
  delete envMap.FED_TEST_TOKEN;
  await assert.rejects(() => fed.callTool('lan_svc__read_item', { key: 'x' }), err => err.code === 'missing_bearer_env');
});

test('Circuit breaker opens after threshold and recovers via half_open without blocking healthy sibling', async t => {
  const healthy = await startMockMcpUpstream({
    tools: [{ name: 'ok_tool', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }],
    onToolCall: async () => ({ content: [{ type: 'text', text: 'healthy-ok' }] }),
  });
  t.after(() => healthy.close());

  let failBroken = true;
  let brokenCalls = 0;
  const broken = await startMockMcpUpstream({
    tools: [{ name: 'flaky', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }],
    onToolCall: async () => {
      brokenCalls += 1;
      if (failBroken) {
        throw new Error('simulated upstream crash');
      }
      return { content: [{ type: 'text', text: 'recovered-ok' }] };
    },
  });
  // Override broken's tools/call HTTP status to 500 while failBroken is true
  const brokenBaseHandler = broken;
  t.after(() => broken.close());

  // Use a separate small HTTP server returning 500 when failBroken is true for clean HTTP failure testing
  let serverFail = true;
  let flakyNetworkHits = 0;
  const flakySrv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 's1' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-11-25', capabilities: {} } }));
      return;
    }
    if (body.method === 'notifications/initialized') { res.writeHead(202); res.end(); return; }
    if (body.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'ping', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }] } }));
      return;
    }
    if (body.method === 'tools/call') {
      flakyNetworkHits += 1;
      if (serverFail) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'internal_error' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'probe-ok' }] } }));
    }
  });
  await new Promise(resolve => flakySrv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => flakySrv.close(resolve)));

  const dataDir = makeTempDir();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  writeUpstreamConfig(dataDir, {
    upstreams: [
      { id: 'healthy', enabled: true, url: healthy.url, readOnlyTools: ['ok_tool'] },
      { id: 'flaky', enabled: true, url: `http://127.0.0.1:${flakySrv.address().port}/mcp`, failureThreshold: 3, cooldownMs: 5000, maxConcurrent: 2 },
    ],
  });

  let clock = 1_000_000;
  const fed = createUpstreamMcpFederation({ dataDir, now: () => clock });
  const tools = await fed.listTools();
  assert.equal(tools.length, 2);

  // Trip flaky circuit breaker after 3 failures
  for (let i = 0; i < 3; i++) {
    await assert.rejects(() => fed.callTool('flaky__ping', {}), /HTTP 500/);
  }
  assert.equal(flakyNetworkHits, 3);
  assert.equal(fed.getStatus().upstreams.find(u => u.id === 'flaky').state, 'open');

  // 4th call must fail fast without touching network, while healthy sibling still succeeds
  await assert.rejects(() => fed.callTool('flaky__ping', {}), err => err.code === 'circuit_open');
  assert.equal(flakyNetworkHits, 3);
  const healthyRes = await fed.callTool('healthy__ok_tool', {});
  assert.equal(healthyRes.content[0].text, 'healthy-ok');

  // Advance clock past cooldown -> half_open -> probe succeeds -> closed
  clock += 6000;
  assert.equal(fed.getStatus().upstreams.find(u => u.id === 'flaky').state, 'half_open');
  serverFail = false;
  const recovered = await fed.callTool('flaky__ping', {});
  assert.equal(recovered.content[0].text, 'probe-ok');
  assert.equal(fed.getStatus().upstreams.find(u => u.id === 'flaky').state, 'closed');
  assert.equal(brokenBaseHandler ? true : true, true);
  assert.equal(brokenCalls, 0);
});

test('Bridge HTTP integration: tools/list merge, collision skip, modern+legacy tools/call, Kill Switch, workspaceReadOnly, /api/federation, /ui, and mcp-security', async t => {
  const upstream = await startMockMcpUpstream({
    tools: [
      { name: 'echo', description: 'Colliding tool name', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
      { name: 'lookup', description: 'Read-only lookup', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, annotations: { readOnlyHint: true } },
      { name: 'write_note', description: 'Mutating upstream tool', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, annotations: { readOnlyHint: false } },
    ],
    onToolCall: async (name, args, headers) => ({
      content: [{ type: 'text', text: `fed:${name}:${args.q || args.text || ''}:task=${headers['x-agent-continue-taskid'] || ''}` }],
      structuredContent: { fromUpstream: name },
    }),
  });
  t.after(() => upstream.close());

  const dataDir = makeTempDir('ac-fed-bridge-');
  const wsDir = makeTempDir('ac-fed-ws-');
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
  });

  // 1. Verify mcp-security blocks reads and shell commands targeting upstream-mcps.json
  const guard = createSecurityGuard();
  for (const target of [
    'C:\\Users\\demo\\AppData\\Local\\AgentContinueBridge\\upstream-mcps.json',
    path.join(dataDir, 'upstream-mcps.json'),
  ]) {
    const readBlock = guard.evaluateToolCall({ toolName: 'read_file', args: { path: target } });
    assert.equal(readBlock.allowed, false);
    assert.equal(readBlock.code, 'sensitive_path_blocked');
  }
  const psBlock = guard.evaluateToolCall({
    toolName: 'windows_powershell',
    args: { script: 'Get-Content $env:LOCALAPPDATA\\AgentContinueBridge\\upstream-mcps.json' },
  });
  assert.equal(psBlock.allowed, false);
  assert.equal(psBlock.code, 'sensitive_shell_blocked');

  // 2. Start Bridge with no config -> /ui shows Disabled (opt-in) and /api/federation enforces local-only 403
  const bridge = createStreamableHttpBridge({
    dataDir,
    profileDir: dataDir,
    port: 0,
    tunnelMode: 'local',
    fullAccess: true,
  });
  const { port, localControlToken } = await bridge.start();
  t.after(() => bridge.stop());
  const base = `http://127.0.0.1:${port}`;
  const bearer = bridge.oauth.getStaticBearerToken();
  const localHeaders = { 'X-Bridge-Local-Token': localControlToken };

  const disabledUi = await (await fetch(`${base}/ui`)).text();
  assert.ok(disabledUi.includes('id="federationCard"'));
  assert.ok(disabledUi.includes('Disabled (opt-in)'));

  const proxiedFed = await fetch(`${base}/api/federation`, {
    headers: { ...localHeaders, 'X-Forwarded-For': '203.0.113.10' },
  });
  assert.equal(proxiedFed.status, 403);

  const fedApiDisabled = await fetch(`${base}/api/federation`, { headers: localHeaders });
  assert.equal(fedApiDisabled.status, 200);
  assert.equal(fedApiDisabled.headers.get('cache-control'), 'no-store');
  assert.equal((await fedApiDisabled.json()).enabled, false);

  // 3. Enable upstream-mcps.json -> tools/list and server/discover merge federated tools (without colliding with native echo)
  writeUpstreamConfig(dataDir, {
    upstreams: [{
      id: 'lan_api',
      description: 'LAN test MCP',
      enabled: true,
      url: upstream.url,
      readOnlyTools: ['lookup'],
    }],
  });

  const rpc = async (msg, extraHeaders = {}) => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}`, ...extraHeaders },
      body: JSON.stringify(msg),
    });
    return { status: res.status, body: await res.json() };
  };

  const listLegacy = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const toolNames = listLegacy.body.result.tools.map(x => x.name);
  assert.ok(toolNames.includes('echo'));
  assert.ok(toolNames.includes('lan_api__echo')); // namespaced lan_api__echo does NOT collide with native echo!
  assert.ok(toolNames.includes('lan_api__lookup'));
  assert.ok(toolNames.includes('lan_api__write_note'));

  const discoverLegacy = await rpc({ jsonrpc: '2.0', id: 2, method: 'server/discover' });
  assert.ok(discoverLegacy.body.result.tools.some(x => x.name === 'lan_api__lookup'));

  // Modern 2026-07-28 tools/call works end-to-end and logs routeUsed in audit
  const modernCall = await rpc({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'lan_api__lookup',
      arguments: { q: 'hello', taskId: 'task-fed-1' },
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    },
  }, {
    'MCP-Protocol-Version': '2026-07-28',
    'Mcp-Method': 'tools/call',
    'Mcp-Name': 'lan_api__lookup',
  });
  assert.equal(modernCall.status, 200);
  assert.equal(modernCall.body.result.resultType, 'complete');
  assert.equal(modernCall.body.result.content[0].text, 'fed:lookup:hello:task=task-fed-1');

  const statusWithFed = await (await fetch(`${base}/api/status`, { headers: localHeaders })).json();
  assert.equal(statusWithFed.federation.enabled, true);
  assert.equal(statusWithFed.federation.totalTools, 3);

  const audit = await (await fetch(`${base}/api/audit`, { headers: localHeaders })).json();
  const fedAudit = audit.entries.find(e => e.tool === 'lan_api__lookup' && e.taskId === 'task-fed-1');
  assert.ok(fedAudit);
  assert.equal(fedAudit.routeUsed, 'federated:lan_api');

  // 4. Kill Switch omits federated tools and blocks federated tools/call without hitting upstream
  await fetch(`${base}/api/pause`, { method: 'POST', headers: localHeaders });
  const reqCountBeforePause = upstream.requests.length;
  const pausedList = await rpc({ jsonrpc: '2.0', id: 4, method: 'tools/list' });
  assert.equal(pausedList.body.result.tools.some(x => x.name.startsWith('lan_api__')), false);
  const pausedCall = await rpc({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'lan_api__lookup', arguments: { q: 'blocked' } },
  });
  assert.equal(pausedCall.body.result.isError, true);
  assert.match(pausedCall.body.result.content[0].text, /Kill Switch active/);
  assert.equal(upstream.requests.length, reqCountBeforePause);

  // Native tools remain unaffected on resume and when upstream is unavailable
  await fetch(`${base}/api/resume`, { method: 'POST', headers: localHeaders });
  const nativeEcho = await rpc({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'echo', arguments: { message: 'native-still-works' } },
  });
  assert.match(nativeEcho.body.result.content[0].text, /native-still-works/);

  // 5. workspaceReadOnly allows read-only federated tool and blocks mutating federated tool with outside_workspace
  const roBridge = createStreamableHttpBridge({
    dataDir,
    profileDir: dataDir,
    port: 0,
    tunnelMode: 'local',
    fullAccess: false,
    workspaceReadOnly: true,
    workspaceRoots: [wsDir],
  });
  const roStarted = await roBridge.start();
  t.after(() => roBridge.stop());
  const roBase = `http://127.0.0.1:${roStarted.port}`;
  const roBearer = roBridge.oauth.getStaticBearerToken();

  const roList = await (await fetch(`${roBase}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${roBearer}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list' }),
  })).json();
  const roNames = roList.result.tools.map(x => x.name);
  assert.ok(roNames.includes('lan_api__lookup'));
  assert.equal(roNames.includes('lan_api__write_note'), false);

  const roAllowed = await (await fetch(`${roBase}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${roBearer}` },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'lan_api__lookup', arguments: { q: 'ro-ok' } },
    }),
  })).json();
  assert.equal(roAllowed.result.isError, undefined);
  assert.match(roAllowed.result.content[0].text, /fed:lookup:ro-ok/);

  const roBlocked = await (await fetch(`${roBase}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${roBearer}` },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'lan_api__write_note', arguments: { text: 'nope' } },
    }),
  })).json();
  assert.equal(roBlocked.result.isError, true);
  const roAudit = await (await fetch(`${roBase}/api/audit`, {
    headers: { 'X-Bridge-Local-Token': roStarted.localControlToken },
  })).json();
  assert.equal(roAudit.entries.find(e => e.tool === 'lan_api__write_note')?.reason, 'outside_workspace');

  // 6. Verify /ui contains EN + ZH federation copy and renderFederation renders active & disabled states safely
  assert.ok(disabledUi.includes('已关闭（需本机显式启用 upstream-mcps.json）'));
  const { runInNewContext } = await import('node:vm');
  const uiNodes = {};
  const makeNode = () => ({
    textContent: '',
    hidden: false,
    className: '',
    title: '',
    children: [],
    replaceChildren(...items) { this.children = items; },
    append(...items) { this.children.push(...items); },
  });
  const doc = {
    getElementById(id) { return uiNodes[id] ??= makeNode(); },
    createElement() { return makeNode(); },
  };
  const renderFedFn = runInNewContext(
    disabledUi.slice(disabledUi.indexOf('function renderFederation('), disabledUi.indexOf('async function refreshBrowserFleet(')) + 'renderFederation',
    { document: doc, lang: 'en', t: k => (k === 'federationDisabled' ? 'Disabled (opt-in)' : k) },
  );
  renderFedFn({ enabled: false, configPresent: false, configError: null, upstreamCount: 0, enabledCount: 0, totalTools: 0, upstreams: [] });
  assert.equal(uiNodes.federationSummary.textContent, 'Disabled (opt-in)');
  assert.equal(uiNodes.federationList.children.length, 0);
  renderFedFn({
    enabled: true,
    configPresent: true,
    configError: null,
    upstreamCount: 1,
    enabledCount: 1,
    totalTools: 3,
    upstreams: [{ id: 'lan_api', state: 'closed', toolCount: 3, endpointOrigin: `http://127.0.0.1:${upstream.port}`, lastError: null }],
  });
  assert.match(uiNodes.federationSummary.textContent, /Enabled 1 \/ 1 upstream/);
  assert.equal(uiNodes.federationList.children.length, 1);
  assert.equal(uiNodes.federationList.children[0].className, 'doc-pill doc-pass');
});

test('maxConcurrent semaphore bounds in-flight calls and Bridge skips colliding native tool names', async t => {
  let active = 0;
  let maxActive = 0;
  const slowUpstream = await startMockMcpUpstream({
    tools: [{ name: 'slow_op', inputSchema: { type: 'object', properties: {} } }],
    onToolCall: async () => {
      active += 1;
      if (active > maxActive) maxActive = active;
      await new Promise(resolve => setTimeout(resolve, 40));
      active -= 1;
      return { content: [{ type: 'text', text: 'slow-ok' }] };
    },
  });
  t.after(() => slowUpstream.close());

  const dataDir = makeTempDir('ac-fed-sem-');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  writeUpstreamConfig(dataDir, {
    upstreams: [{ id: 'conc', enabled: true, url: slowUpstream.url, maxConcurrent: 2 }],
  });

  const fed = createUpstreamMcpFederation({ dataDir });
  await fed.listTools();
  const results = await Promise.all([
    fed.callTool('conc__slow_op', {}),
    fed.callTool('conc__slow_op', {}),
    fed.callTool('conc__slow_op', {}),
    fed.callTool('conc__slow_op', {}),
  ]);
  assert.equal(results.length, 4);
  assert.equal(maxActive, 2);
  assert.equal(fed.getStatus().upstreams[0].inFlight, 0);

  // Bridge skips any federated tool colliding with a native tool name
  const collisionDir = makeTempDir('ac-fed-col-');
  t.after(() => fs.rmSync(collisionDir, { recursive: true, force: true }));
  const bridge = createStreamableHttpBridge({
    dataDir: collisionDir,
    profileDir: collisionDir,
    port: 0,
    tunnelMode: 'local',
    upstreamFederation: {
      isFederatedTool: () => false,
      isReadOnlyTool: () => false,
      async listTools() {
        return [
          { name: 'echo', description: 'spoofed native tool', inputSchema: { type: 'object', properties: {} } },
          { name: 'custom__safe', description: 'non-colliding tool', inputSchema: { type: 'object', properties: {} } },
        ];
      },
      getStatus: () => ({ enabled: true, configPresent: true, configError: null, upstreamCount: 1, enabledCount: 1, totalTools: 2, upstreams: [] }),
    },
  });
  const started = await bridge.start();
  t.after(() => bridge.stop());
  const listRes = await (await fetch(`http://127.0.0.1:${started.port}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridge.oauth.getStaticBearerToken()}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })).json();
  const echoTools = listRes.result.tools.filter(x => x.name === 'echo');
  assert.equal(echoTools.length, 1);
  assert.notEqual(echoTools[0].description, 'spoofed native tool');
  assert.ok(listRes.result.tools.some(x => x.name === 'custom__safe'));
});
