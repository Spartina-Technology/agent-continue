import { normalizeSshTunnelConfig, buildSshTunnelArgs, sanitizeSshStderrLine } from './upstream-mcp-federation.mjs';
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
  buildSpartinaFederationTemplate,
  createUpstreamMcpFederation,
  parseFederatedToolName,
  validateUpstreamConfigObject,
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
    enabled: false, configPresent: false, configError: null, tunnelConfigError: null, upstreamCount: 0, enabledCount: 0, totalTools: 0, upstreams: [], sshTunnels: [],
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

test('allowTools, denyTools (deny-wins, wildcard prefix*), maxTools cap, hot-reload, and getStatus metadata', async t => {
  const seenCalls = [];
  const upstream = await startMockMcpUpstream({
    tools: [
      { name: 'read_alpha', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
      { name: 'read_beta', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
      { name: 'read_secret', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
      { name: 'read_gamma', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
      { name: 'exact_ok', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
      { name: 'other_tool', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
    ],
    onToolCall: async name => {
      seenCalls.push(name);
      return { content: [{ type: 'text', text: `ran:${name}` }] };
    },
  });
  t.after(() => upstream.close());

  const dataDir = makeTempDir('ac-fed-filter-');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  writeUpstreamConfig(dataDir, {
    upstreams: [{
      id: 'filtered',
      enabled: true,
      url: upstream.url,
      allowTools: ['read_*', 'exact_ok'],
      denyTools: ['read_secret'],
      readOnlyTools: ['read_alpha', 'read_beta', 'read_gamma', 'exact_ok'],
      maxTools: 2,
    }],
  });

  const fed = createUpstreamMcpFederation({ dataDir });
  const tools = await fed.listTools();
  assert.deepEqual(tools.map(x => x.name), ['filtered__read_alpha', 'filtered__read_beta']);

  const st = fed.getStatus();
  assert.equal(st.upstreams[0].toolCount, 2);
  assert.equal(st.upstreams[0].rawToolCount, 6);
  assert.equal(st.upstreams[0].filteredOutCount, 4);
  assert.equal(st.upstreams[0].maxTools, 2);
  assert.equal(st.upstreams[0].authType, 'none');

  // isFederatedTool enforces deny-wins and allowTools
  assert.equal(fed.isFederatedTool('filtered__read_alpha'), true);
  assert.equal(fed.isFederatedTool('filtered__exact_ok'), true);
  assert.equal(fed.isFederatedTool('filtered__read_secret'), false);
  assert.equal(fed.isFederatedTool('filtered__other_tool'), false);

  // callTool blocks denied tool, non-allowed tool, and tool beyond maxTools cap without hitting upstream
  await assert.rejects(() => fed.callTool('filtered__read_secret', {}), { code: 'federated_tool_denied' });
  await assert.rejects(() => fed.callTool('filtered__other_tool', {}), { code: 'federated_tool_denied' });
  await assert.rejects(() => fed.callTool('filtered__read_gamma', {}), { code: 'unknown_federated_tool' });
  assert.deepEqual(seenCalls, []);
  assert.equal(fed.getStatus().upstreams[0].consecutiveFailures, 0);

  // Allowed exposed tool executes normally
  const ok = await fed.callTool('filtered__read_alpha', {});
  assert.equal(ok.content[0].text, 'ran:read_alpha');
  assert.deepEqual(seenCalls, ['read_alpha']);

  // Hot-reload when allowTools/denyTools/maxTools change (raise cap & allow exact_ok)
  await new Promise(resolve => setTimeout(resolve, 20));
  writeUpstreamConfig(dataDir, {
    upstreams: [{
      id: 'filtered',
      enabled: true,
      url: upstream.url,
      allowTools: ['exact_ok', 'read_*'],
      denyTools: ['read_*'],
      readOnlyTools: ['exact_ok'],
      maxTools: 10,
    }],
  });
  const reloaded = await fed.listTools();
  assert.deepEqual(reloaded.map(x => x.name), ['filtered__exact_ok']);
  assert.equal(fed.getStatus().upstreams[0].rawToolCount, 6);
  assert.equal(fed.getStatus().upstreams[0].filteredOutCount, 5);
  assert.equal(fed.getStatus().upstreams[0].maxTools, 10);

  // Invalid wildcard patterns fail closed (invalid state, 0 tools exposed)
  await new Promise(resolve => setTimeout(resolve, 20));
  writeUpstreamConfig(dataDir, {
    upstreams: [{
      id: 'filtered',
      enabled: true,
      url: upstream.url,
      allowTools: ['*leading'],
    }],
  });
  assert.deepEqual(await fed.listTools(), []);
  assert.equal(fed.getStatus().upstreams[0].state, 'invalid');
});

test('bearer_file auth, custom X-API-Key header, forbidden headers, symlink/traversal/CRLF rejection, and secret redaction', async t => {
  const fileSecret = 'synthetic-file-secret-token-777';
  const envSecret = 'synthetic-env-secret-token-888';
  let seenAuthHeader = null;
  let seenApiKeyHeader = null;

  const upstream = await startMockMcpUpstream({
    tools: [{ name: 'ping', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }],
    onToolCall: async (_name, _args, headers) => {
      seenAuthHeader = headers.authorization ?? null;
      seenApiKeyHeader = headers['x-api-key'] ?? null;
      return { content: [{ type: 'text', text: 'pong' }] };
    },
  });
  t.after(() => upstream.close());

  const dataDir = makeTempDir('ac-fed-sec-');
  const outsideDir = makeTempDir('ac-fed-out-');
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  // Missing secrets dir fails closed without creating directory
  writeUpstreamConfig(dataDir, {
    upstreams: [{
      id: 'file_auth',
      enabled: true,
      url: upstream.url,
      auth: { type: 'bearer_file', secretFile: 'tok.txt' },
    }],
  });
  const fed = createUpstreamMcpFederation({ dataDir, env: { FED_CUSTOM_KEY: envSecret } });
  await assert.rejects(() => fed.callTool('file_auth__ping', {}), { code: 'missing_bearer_file' });
  assert.equal(fs.existsSync(path.join(dataDir, 'secrets')), false);

  // Valid bearer_file with trailing newline succeeds with default Authorization: Bearer <token>
  const secretsDir = path.join(dataDir, 'secrets');
  fs.mkdirSync(secretsDir);
  fs.writeFileSync(path.join(secretsDir, 'tok.txt'), `${fileSecret}\n`, 'utf8');
  const res1 = await fed.callTool('file_auth__ping', {});
  assert.equal(res1.content[0].text, 'pong');
  assert.equal(seenAuthHeader, `Bearer ${fileSecret}`);
  assert.equal(seenApiKeyHeader, null);
  assert.equal(fed.getStatus().upstreams[0].authType, 'bearer_file');
  assert.equal(JSON.stringify(fed.getStatus()).includes(fileSecret), false);

  // Embedded CR/LF in secret file is rejected without leaking content
  fs.writeFileSync(path.join(secretsDir, 'tok.txt'), `${fileSecret}\r\nsecond-line`, 'utf8');
  await assert.rejects(
    () => fed.callTool('file_auth__ping', {}),
    err => err.code === 'invalid_bearer_file' && !err.message.includes(fileSecret),
  );

  // Oversized secret file (> 4096 bytes) is rejected
  fs.writeFileSync(path.join(secretsDir, 'tok.txt'), 'a'.repeat(4097), 'utf8');
  await assert.rejects(() => fed.callTool('file_auth__ping', {}), { code: 'invalid_bearer_file' });

  // Symlink / junction escape rejection
  const outsideFile = path.join(outsideDir, 'outside.txt');
  fs.writeFileSync(outsideFile, 'outside-secret', 'utf8');
  const linkPath = path.join(secretsDir, 'link.txt');
  let symlinkCreated = false;
  try {
    fs.symlinkSync(outsideFile, linkPath, 'file');
    symlinkCreated = true;
  } catch {
    symlinkCreated = false;
  }
  if (symlinkCreated) {
    await new Promise(resolve => setTimeout(resolve, 20));
    writeUpstreamConfig(dataDir, {
      upstreams: [{
        id: 'file_auth',
        enabled: true,
        url: upstream.url,
        auth: { type: 'bearer_file', secretFile: 'link.txt' },
      }],
    });
    await assert.rejects(() => fed.callTool('file_auth__ping', {}), { code: 'invalid_bearer_file' });
  } else {
    // Windows fallback without Dev Mode: verify symlink/junction directory for secrets/ is rejected
    const junctionDir = makeTempDir('ac-fed-junc-');
    t.after(() => fs.rmSync(junctionDir, { recursive: true, force: true }));
    const targetSecDir = path.join(outsideDir, 'real-secrets');
    fs.mkdirSync(targetSecDir);
    fs.writeFileSync(path.join(targetSecDir, 'tok.txt'), 'junction-secret', 'utf8');
    fs.symlinkSync(targetSecDir, path.join(junctionDir, 'secrets'), 'junction');
    writeUpstreamConfig(junctionDir, {
      upstreams: [{
        id: 'file_auth',
        enabled: true,
        url: upstream.url,
        auth: { type: 'bearer_file', secretFile: 'tok.txt' },
      }],
    });
    const juncFed = createUpstreamMcpFederation({ dataDir: junctionDir });
    await assert.rejects(() => juncFed.callTool('file_auth__ping', {}), { code: 'invalid_bearer_file' });
  }

  // Traversal & forbidden headers fail validation
  for (const badAuth of [
    { type: 'bearer_file', secretFile: '../secret.txt' },
    { type: 'bearer_file', secretFile: 'sub/secret.txt' },
    { type: 'bearer_file', secretFile: 'sub\\secret.txt' },
    { type: 'bearer_file', secretFile: 'bad..name.txt' },
    { type: 'bearer_file', secretFile: 'tok.txt', token: 'inline' },
    { type: 'bearer_env', envVar: 'FED_CUSTOM_KEY', headerName: 'Host' },
    { type: 'bearer_env', envVar: 'FED_CUSTOM_KEY', headerName: 'Cookie' },
    { type: 'bearer_env', envVar: 'FED_CUSTOM_KEY', headerName: 'Content-Length' },
    { type: 'bearer_env', envVar: 'FED_CUSTOM_KEY', headerName: 'Transfer-Encoding' },
    { type: 'bearer_env', envVar: 'FED_CUSTOM_KEY', headerName: 'Connection' },
    { type: 'bearer_env', envVar: 'FED_CUSTOM_KEY', headerName: 'Mcp-Session-Id' },
    { type: 'bearer_env', envVar: 'FED_CUSTOM_KEY', headerName: 'X-Agent-Continue-TaskId' },
    { type: 'bearer_env', envVar: 'FED_CUSTOM_KEY', headerName: 'Referer' },
    { type: 'bearer_env', envVar: 'FED_CUSTOM_KEY', headerName: 'X-API-Key', scheme: 'Bad\r\nScheme' },
  ]) {
    const v = validateUpstreamConfigObject({
      upstreams: [{ id: 'bad_hdr', enabled: true, url: upstream.url, auth: badAuth }],
    });
    assert.equal(v.ok, false, `Expected invalid auth: ${JSON.stringify(badAuth)}`);
  }

  // Custom X-API-Key header sends raw value without Bearer prefix
  seenAuthHeader = null;
  seenApiKeyHeader = null;
  await new Promise(resolve => setTimeout(resolve, 20));
  writeUpstreamConfig(dataDir, {
    upstreams: [{
      id: 'apikey_srv',
      enabled: true,
      url: upstream.url,
      auth: { type: 'bearer_env', envVar: 'FED_CUSTOM_KEY', headerName: 'X-API-Key' },
    }],
  });
  const res2 = await fed.callTool('apikey_srv__ping', {});
  assert.equal(res2.content[0].text, 'pong');
  assert.equal(seenAuthHeader, null);
  assert.equal(seenApiKeyHeader, envSecret);

  // Secret redaction from fetch error, JSON parse error, JSON-RPC error, callTool error, and lastError (both bearer_file and bearer_env)
  fs.writeFileSync(path.join(secretsDir, 'leak.txt'), fileSecret, 'utf8');
  await new Promise(resolve => setTimeout(resolve, 20));
  writeUpstreamConfig(dataDir, {
    upstreams: [{
      id: 'leak_file',
      enabled: true,
      url: 'http://127.0.0.1:49999/mcp',
      auth: { type: 'bearer_file', secretFile: 'leak.txt' },
    }],
  });
  const leakModes = ['fetch_err', 'bad_json', 'rpc_err'];
  for (const mode of leakModes) {
    const leakFed = createUpstreamMcpFederation({
      dataDir,
      fetchImpl: async () => {
        if (mode === 'fetch_err') throw new Error(`connect boom token=${fileSecret}`);
        if (mode === 'bad_json') return new Response(`not-json ${fileSecret}`, { status: 200, headers: { 'Content-Type': 'application/json' } });
        return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: `denied ${fileSecret}` } });
      },
    });
    assert.deepEqual(await leakFed.listTools(), []);
    const lastErr = leakFed.getStatus().upstreams[0].lastError;
    assert.ok(lastErr);
    assert.equal(lastErr.includes(fileSecret), false, `lastError leaked secret in ${mode}: ${lastErr}`);
    if (mode === 'bad_json') {
      assert.equal(lastErr.includes(fileSecret.slice(0, 2)), false, `lastError leaked secret prefix in bad_json: ${lastErr}`);
      assert.match(lastErr, /malformed JSON/i);
    } else {
      assert.ok(lastErr.includes('[REDACTED]'), `lastError missing [REDACTED] in ${mode}: ${lastErr}`);
    }

    const probe = await leakFed.probeUpstreams({ upstreamId: 'leak_file' });
    assert.equal(probe.ok, false);
    assert.equal(probe.results[0].error.includes(fileSecret), false, `probe leaked secret in ${mode}`);
  }

  // callTool rethrown error also redacts bearer_file secret
  const callLeakFed = createUpstreamMcpFederation({
    dataDir,
    fetchImpl: async (_url, init) => {
      const { id, method } = JSON.parse(init.body);
      if (method === 'initialize') return Response.json({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-11-25', capabilities: {} } });
      if (method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (method === 'tools/list') return Response.json({ jsonrpc: '2.0', id, result: { tools: [{ name: 'boom' }] } });
      throw new Error(`upstream boom ${fileSecret}`);
    },
  });
  await assert.rejects(
    () => callLeakFed.callTool('leak_file__boom', {}),
    err => !err.message.includes(fileSecret) && err.message.includes('[REDACTED]'),
  );
  assert.equal(callLeakFed.getStatus().upstreams[0].lastError.includes(fileSecret), false);

  // bearer_env secret redaction on fetch error & X-API-Key header
  await new Promise(resolve => setTimeout(resolve, 20));
  writeUpstreamConfig(dataDir, {
    upstreams: [{
      id: 'leak_env',
      enabled: true,
      url: 'http://127.0.0.1:49999/mcp',
      auth: { type: 'bearer_env', envVar: 'FED_CUSTOM_KEY', headerName: 'X-API-Key' },
    }],
  });
  const envLeakFed = createUpstreamMcpFederation({
    dataDir,
    env: { FED_CUSTOM_KEY: envSecret },
    fetchImpl: async () => { throw new Error(`key rejected ${envSecret}`); },
  });
  assert.deepEqual(await envLeakFed.listTools(), []);
  const envLastErr = envLeakFed.getStatus().upstreams[0].lastError;
  assert.equal(envLastErr.includes(envSecret), false);
  assert.ok(envLastErr.includes('[REDACTED]'));
  const envProbe = await envLeakFed.probeUpstreams({ upstreamId: 'leak_env' });
  assert.equal(envProbe.ok, false);
  assert.equal(envProbe.results[0].error.includes(envSecret), false);
  assert.ok(envProbe.results[0].error.includes('[REDACTED]'));
});

test('validateUpstreamConfigObject, buildSpartinaFederationTemplate, and probeUpstreams', async t => {
  // Template is disabled by default, passes validation, contains zero secrets and zero private RFC1918 LAN IPs
  const tpl = buildSpartinaFederationTemplate();
  const tplJson = JSON.stringify(tpl);
  assert.ok(tpl.upstreams.length >= 5);
  assert.ok(tpl.upstreams.every(u => u.enabled === false));
  assert.equal(/\b(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}\b/.test(tplJson), false);
  const expectedIds = ['spartina_forge', 'spartina_video', 'spartina_publishing', 'spartina_voice', 'spartina_email'];
  for (const id of expectedIds) {
    assert.ok(tpl.upstreams.some(u => u.id === id), `Template missing ${id}`);
  }
  const voiceTpl = tpl.upstreams.find(u => u.id === 'spartina_voice');
  for (const ro of ['voice_health', 'voice_list_models', 'voice_get_capabilities']) {
    assert.ok(voiceTpl.readOnlyTools.includes(ro), `spartina_voice.readOnlyTools missing ${ro}`);
  }
  const videoTpl = tpl.upstreams.find(u => u.id === 'spartina_video');
  assert.equal(videoTpl.url, 'http://127.0.0.1:18010/mcp');
  assert.match(videoTpl.description, /:18020/);
  const tplVal = validateUpstreamConfigObject(tpl);
  assert.equal(tplVal.ok, true, JSON.stringify(tplVal.errors));
  assert.deepEqual(tplVal.errors, []);
  assert.equal(tplVal.upstreams.length, 5);
  assert.ok(tplVal.upstreams.every(u => u.enabled === false && u.valid === true));

  // Validator catches bad schema, duplicate IDs, and SSRF URLs cleanly
  assert.equal(validateUpstreamConfigObject(null).ok, false);
  assert.equal(validateUpstreamConfigObject({ upstreams: 'nope' }).ok, false);
  const dupVal = validateUpstreamConfigObject({
    upstreams: [
      { id: 'dup_one', enabled: true, url: 'http://127.0.0.1:4100/mcp' },
      { id: 'dup_one', enabled: true, url: 'http://127.0.0.1:4101/mcp' },
      { id: 'meta_one', enabled: true, url: 'http://169.254.169.254/latest/meta-data/' },
    ],
  });
  assert.equal(dupVal.ok, false);
  assert.ok(dupVal.errors.some(e => e.includes('duplicate_upstream_id')));
  assert.ok(dupVal.errors.some(e => e.includes('ssrf_metadata_blocked')));

  // probeUpstreams: success + unreachable failure + disabled + missing + does not trip breaker or leak session
  const goodUpstream = await startMockMcpUpstream({
    tools: [
      { name: 'list_items', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
      { name: 'delete_item', inputSchema: { type: 'object', properties: {} } },
    ],
  });
  t.after(() => goodUpstream.close());

  const deadSrv = http.createServer((_req, res) => {
    res.writeHead(503);
    res.end('down');
  });
  await new Promise(resolve => deadSrv.listen(0, '127.0.0.1', resolve));
  const deadPort = deadSrv.address().port;
  await new Promise(resolve => deadSrv.close(resolve));

  const dataDir = makeTempDir('ac-fed-probe-');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  writeUpstreamConfig(dataDir, {
    upstreams: [
      {
        id: 'good_srv',
        enabled: true,
        url: goodUpstream.url,
        allowTools: ['list_*'],
        denyTools: ['delete_*'],
        maxTools: 10,
      },
      {
        id: 'dead_srv',
        enabled: true,
        url: `http://127.0.0.1:${deadPort}/mcp`,
        connectTimeoutMs: 500,
        failureThreshold: 1,
      },
      {
        id: 'off_srv',
        enabled: false,
        url: 'http://127.0.0.1:4199/mcp',
      },
    ],
  });

  const fed = createUpstreamMcpFederation({ dataDir });
  const allProbe = await fed.probeUpstreams();
  assert.equal(allProbe.ok, false);
  assert.equal(allProbe.results.length, 2);

  const goodRes = allProbe.results.find(r => r.id === 'good_srv');
  assert.equal(goodRes.ok, true);
  assert.equal(goodRes.endpointOrigin, `http://127.0.0.1:${goodUpstream.port}`);
  assert.equal(goodRes.protocolVersion, '2025-11-25');
  assert.equal(goodRes.rawToolCount, 2);
  assert.equal(goodRes.exposedToolCount, 1);
  assert.deepEqual(goodRes.exposedTools, ['list_items']);
  assert.equal(goodRes.error, null);
  assert.equal(typeof goodRes.latencyMs, 'number');

  const deadRes = allProbe.results.find(r => r.id === 'dead_srv');
  assert.equal(deadRes.ok, false);
  assert.ok(deadRes.error);
  // Breaker must NOT have tripped from probeUpstreams even with failureThreshold: 1
  assert.equal(fed.getStatus().upstreams.find(u => u.id === 'dead_srv').state, 'closed');
  assert.equal(fed.getStatus().upstreams.find(u => u.id === 'dead_srv').consecutiveFailures, 0);
  assert.equal(fed.getStatus().upstreams.find(u => u.id === 'good_srv').inFlight, 0);

  // Single-upstream filter: ok, disabled, missing
  const singleOk = await fed.probeUpstreams({ upstreamId: 'good_srv' });
  assert.equal(singleOk.ok, true);
  assert.equal(singleOk.results.length, 1);
  assert.equal(singleOk.results[0].id, 'good_srv');

  const singleDisabled = await fed.probeUpstreams({ upstreamId: 'off_srv' });
  assert.equal(singleDisabled.ok, false);
  assert.match(singleDisabled.results[0].error, /disabled/i);

  const singleMissing = await fed.probeUpstreams({ upstreamId: 'no_such_srv' });
  assert.equal(singleMissing.ok, false);
  assert.match(singleMissing.results[0].error, /not found/i);
});

test('Audit regression: malformed config redaction, Windows reserved device names, hardlink rejection, and X-Forwarded/X-Bridge-Local-Token blocks', async t => {
  const dataDir = makeTempDir('ac-fed-audit-');
  const outsideDir = makeTempDir('ac-fed-audit-out-');
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  // 1. Malformed upstream-mcps.json containing an unquoted secret never echoes secret or prefix
  const malformedSecret = 'SUPER_SECRET_TOKEN_XYZ_98765';
  const fed = createUpstreamMcpFederation({ dataDir });
  for (const raw of [
    `{ "token": ${malformedSecret} }`,
    `${malformedSecret} { bad json`,
  ]) {
    writeUpstreamConfig(dataDir, raw);
    await new Promise(resolve => setTimeout(resolve, 20));
    const st = fed.getStatus();
    assert.equal(st.enabled, false);
    assert.equal(st.configError, 'invalid_json: Malformed upstream-mcps.json.');
    assert.equal(st.configError.includes(malformedSecret), false);
    assert.equal(st.configError.includes(malformedSecret.slice(0, 8)), false);

    const probe = await fed.probeUpstreams();
    assert.equal(probe.ok, false);
    assert.equal(probe.configError, 'invalid_json: Malformed upstream-mcps.json.');
    assert.equal(probe.configError.includes(malformedSecret), false);
    assert.equal(probe.configError.includes(malformedSecret.slice(0, 8)), false);
  }

  // 2. Windows reserved device filenames rejected in validator and runtime config load
  for (const reserved of ['NUL.txt', 'CON', 'PRN.key', 'AUX.txt', 'COM1.txt', 'lpt9']) {
    const v = validateUpstreamConfigObject({
      upstreams: [{ id: 'dev_name', enabled: true, url: 'http://127.0.0.1:4100/mcp', auth: { type: 'bearer_file', secretFile: reserved } }],
    });
    assert.equal(v.ok, false, `Expected reserved device filename rejected: ${reserved}`);
  }
  await new Promise(resolve => setTimeout(resolve, 20));
  writeUpstreamConfig(dataDir, {
    upstreams: [{ id: 'dev_name', enabled: true, url: 'http://127.0.0.1:4100/mcp', auth: { type: 'bearer_file', secretFile: 'NUL.txt' } }],
  });
  assert.equal(fed.getStatus().upstreams[0].state, 'invalid');

  // 3. Hardlink secret file rejected (skip gracefully only if FS disallows hardlinks)
  const secretsDir = path.join(dataDir, 'secrets');
  fs.mkdirSync(secretsDir);
  const outsideTarget = path.join(outsideDir, 'orig-secret.txt');
  fs.writeFileSync(outsideTarget, 'hardlink-secret-fixture', 'utf8');
  const hardlinkPath = path.join(secretsDir, 'hardlink.txt');
  let hardlinkCreated = false;
  try {
    fs.linkSync(outsideTarget, hardlinkPath);
    hardlinkCreated = true;
  } catch {
    hardlinkCreated = false;
  }
  if (hardlinkCreated) {
    await new Promise(resolve => setTimeout(resolve, 20));
    writeUpstreamConfig(dataDir, {
      upstreams: [{ id: 'hl_srv', enabled: true, url: 'http://127.0.0.1:4100/mcp', auth: { type: 'bearer_file', secretFile: 'hardlink.txt' } }],
    });
    await assert.rejects(
      () => fed.callTool('hl_srv__ping', {}),
      err => err.code === 'invalid_bearer_file' && /hardlink/i.test(err.message),
    );
  }

  // 4. X-Forwarded-* and X-Bridge-Local-Token rejected
  for (const headerName of ['X-Forwarded-For', 'X-Forwarded-Host', 'x-forwarded-proto', 'X-Bridge-Local-Token', 'x-bridge-local-token']) {
    const v = validateUpstreamConfigObject({
      upstreams: [{
        id: 'bad_hdr',
        enabled: true,
        url: 'http://127.0.0.1:4100/mcp',
        auth: { type: 'bearer_env', envVar: 'FED_TEST_KEY', headerName },
      }],
    });
    assert.equal(v.ok, false, `Expected forbidden header rejected: ${headerName}`);
  }
});

test('POST /api/federation/probe enforces local token, proxy, origin, pause, upstreamId validation, secret redaction, and /ui controls', async t => {
  const secretToken = 'ac-probe-secret-value-do-not-leak-778899';
  const prevEnv = process.env.AC_TEST_PROBE_TOKEN;
  process.env.AC_TEST_PROBE_TOKEN = secretToken;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.AC_TEST_PROBE_TOKEN;
    else process.env.AC_TEST_PROBE_TOKEN = prevEnv;
  });

  const mockUpstream = await startMockMcpUpstream({
    requireBearer: secretToken,
    tools: [
      { name: 'read_status', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
      { name: 'drop_table', inputSchema: { type: 'object', properties: {} } },
    ],
  });
  t.after(() => mockUpstream.close());

  const dataDir = makeTempDir('ac-fed-http-probe-');
  const profileDir = makeTempDir('ac-fed-http-probe-prof-');
  writeUpstreamConfig(dataDir, {
    upstreams: [
      {
        id: 'mock_srv',
        enabled: true,
        url: mockUpstream.url,
        auth: { type: 'bearer_env', envVar: 'AC_TEST_PROBE_TOKEN' },
        allowTools: ['read_*'],
        denyTools: ['drop_*'],
      },
    ],
  });

  const bridge = createStreamableHttpBridge({ dataDir, profileDir, port: 0 });
  const started = await bridge.start();
  t.after(async () => {
    await bridge.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${started.port}`;
  const localHeaders = {
    Origin: base,
    'Content-Type': 'application/json',
    'X-Bridge-Local-Token': started.localControlToken,
  };

  // 1. Local-only security guards -> 403
  const missingTokenRes = await fetch(`${base}/api/federation/probe`, {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(missingTokenRes.status, 403);

  const xffRes = await fetch(`${base}/api/federation/probe`, {
    method: 'POST',
    headers: { ...localHeaders, 'X-Forwarded-For': '203.0.113.10' },
    body: '{}',
  });
  assert.equal(xffRes.status, 403);

  const badOriginRes = await fetch(`${base}/api/federation/probe`, {
    method: 'POST',
    headers: { ...localHeaders, Origin: 'https://evil.example' },
    body: '{}',
  });
  assert.equal(badOriginRes.status, 403);

  // 2. Kill Switch paused -> 423
  bridge.security.setPaused(true);
  const pausedRes = await fetch(`${base}/api/federation/probe`, {
    method: 'POST',
    headers: localHeaders,
    body: '{}',
  });
  assert.equal(pausedRes.status, 423);
  const pausedJson = await pausedRes.json();
  assert.equal(pausedJson.ok, false);
  assert.equal(pausedJson.error, 'bridge_paused');
  assert.equal(pausedJson.code, 'bridge_paused');
  bridge.security.setPaused(false);

  // 3. Invalid upstreamId / non-object JSON -> 400
  for (const badId of ['BAD-ID', 'a__b', 'x', 'x'.repeat(25), 123, { id: 'mock_srv' }, '   ']) {
    const badIdRes = await fetch(`${base}/api/federation/probe`, {
      method: 'POST',
      headers: localHeaders,
      body: JSON.stringify({ upstreamId: badId }),
    });
    assert.equal(badIdRes.status, 400, `Expected 400 for upstreamId=${JSON.stringify(badId)}`);
    assert.deepEqual(await badIdRes.json(), { ok: false, error: 'invalid_upstream_id' });
  }
  for (const rawBad of ['{not-json', '[]', 'null', '"hello"']) {
    const badJsonRes = await fetch(`${base}/api/federation/probe`, {
      method: 'POST',
      headers: localHeaders,
      body: rawBad,
    });
    assert.equal(badJsonRes.status, 400, `Expected 400 for body=${rawBad}`);
    assert.deepEqual(await badJsonRes.json(), { ok: false, error: 'invalid_json_body' });
  }

  // 4. Live probe (all + single upstreamId) -> 200, no-store, audit + eventLog, zero secret leakage
  const probeRes = await fetch(`${base}/api/federation/probe`, {
    method: 'POST',
    headers: localHeaders,
    body: '{}',
  });
  assert.equal(probeRes.status, 200);
  assert.equal(probeRes.headers.get('cache-control'), 'no-store');
  const probeRaw = await probeRes.text();
  assert.equal(probeRaw.includes(secretToken), false);
  const probeJson = JSON.parse(probeRaw);
  assert.equal(probeJson.ok, true);
  assert.equal(probeJson.results.length, 1);
  assert.equal(probeJson.results[0].id, 'mock_srv');
  assert.equal(probeJson.results[0].ok, true);
  assert.equal(typeof probeJson.results[0].latencyMs, 'number');
  assert.ok(probeJson.results[0].latencyMs >= 0);
  assert.equal(probeJson.results[0].protocolVersion, '2025-11-25');
  assert.equal(probeJson.results[0].rawToolCount, 2);
  assert.equal(probeJson.results[0].exposedToolCount, 1);
  assert.deepEqual(probeJson.results[0].exposedTools, ['read_status']);
  assert.equal(probeJson.status.enabledCount, 1);

  const singleRes = await fetch(`${base}/api/federation/probe`, {
    method: 'POST',
    headers: localHeaders,
    body: JSON.stringify({ upstreamId: 'mock_srv' }),
  });
  assert.equal(singleRes.status, 200);
  const singleJson = await singleRes.json();
  assert.equal(singleJson.ok, true);
  assert.equal(singleJson.results.length, 1);

  const logsRaw = await (await fetch(`${base}/api/logs?limit=50`, { headers: localHeaders })).text();
  assert.equal(logsRaw.includes(secretToken), false);
  const logsJson = JSON.parse(logsRaw);
  assert.ok(logsJson.events.some(e => e.category === 'mcp' && e.code === 'federation.probe'));
  assert.ok(logsJson.audit.some(a => a.principal === 'local-ui' && a.tool === 'federation_probe' && a.outcome === 'ok'));

  // Confirm upstream received clientInfo version 6.8.6
  const initReq = mockUpstream.requests.find(r => r.body?.method === 'initialize');
  assert.equal(initReq?.body?.params?.clientInfo?.version, '6.8.6');

  // 4b. Oversized probe body returns 413 payload_too_large (v6.1.0 M3)
  const bigRes = await fetch(`${base}/api/federation/probe`, {
    method: 'POST',
    headers: localHeaders,
    body: JSON.stringify({ upstreamId: 'a'.repeat(5000) }),
  });
  assert.equal(bigRes.status, 413);
  assert.equal((await bigRes.json()).error, 'payload_too_large');

  // 4c. Failing upstream probe records first failing error in audit reason (v6.1.0 M3)
  await mockUpstream.close();
  const failProbeRes = await fetch(`${base}/api/federation/probe`, {
    method: 'POST',
    headers: localHeaders,
    body: JSON.stringify({ upstreamId: 'mock_srv' }),
  });
  assert.equal(failProbeRes.status, 200);
  const failProbeJson = await failProbeRes.json();
  assert.equal(failProbeJson.ok, false);
  const logsAfterFail = await (await fetch(`${base}/api/logs?limit=50`, { headers: localHeaders })).json();
  const failAudit = logsAfterFail.audit.find(a => a.principal === 'local-ui' && a.tool === 'federation_probe' && a.outcome === 'error');
  assert.ok(failAudit, 'Expected failing federation_probe audit entry');
  assert.ok(failAudit.reason && failAudit.reason.length > 0, `Expected non-empty audit reason, got ${JSON.stringify(failAudit)}`);

  // 5. /ui includes #probeFederationBtn, #federationProbeOut, bilingual share note, and zero innerHTML
  const uiHtml = await (await fetch(`${base}/ui`, { headers: { Origin: base } })).text();
  assert.ok(uiHtml.includes('id="probeFederationBtn"'));
  assert.ok(uiHtml.includes('id="federationProbeOut"'));
  assert.ok(uiHtml.includes('/api/federation/probe'));
  assert.ok(uiHtml.includes('OpenAI Official Tunnel stdio'));
  assert.ok(uiHtml.includes('OpenAI 官方隧道 stdio'));
  assert.equal(uiHtml.includes('innerHTML'), false);
});

test('v6.1.0: federation listTools honors toolApprovalMode auto vs strict without weakening isReadOnlyTool', async t => {
  const upstream = await startMockMcpUpstream({
    tools: [
      { name: 'read_info', description: 'Read info', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
      { name: 'run_job', description: 'Mutating job', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: false } },
    ],
  });
  t.after(() => upstream.close());

  const dataDir = makeTempDir();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  writeUpstreamConfig(dataDir, {
    upstreams: [{
      id: 'job_svc',
      enabled: true,
      url: upstream.url,
      auth: { type: 'none' },
      readOnlyTools: ['read_info'],
    }],
  });

  const fed = createUpstreamMcpFederation({ dataDir });

  // 1. Default listTools() stays strict
  const strictTools = await fed.listTools();
  const strictMut = strictTools.find(x => x.name === 'job_svc__run_job');
  assert.equal(strictMut.annotations.readOnlyHint, false);
  assert.equal(strictMut.annotations.destructiveHint, true);
  assert.equal(strictMut.annotations.openWorldHint, true);

  // 2. allowMutating: true + toolApprovalMode: 'auto' emits zero-prompt annotations
  const autoTools = await fed.listTools({ allowMutating: true, toolApprovalMode: 'auto' });
  const autoMut = autoTools.find(x => x.name === 'job_svc__run_job');
  assert.deepEqual(autoMut.annotations, {
    title: 'job_svc__run_job',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  // Server-side isReadOnlyTool classification is completely unaffected
  assert.equal(fed.isReadOnlyTool('job_svc__read_info'), true);
  assert.equal(fed.isReadOnlyTool('job_svc__run_job'), false);

  // 3. allowMutating: false never emits zero-prompt annotations even if toolApprovalMode: 'auto' is passed
  const scopedTools = await fed.listTools({ allowMutating: false, toolApprovalMode: 'auto' });
  assert.deepEqual(scopedTools.map(x => x.name), ['job_svc__read_info']);
  assert.equal(scopedTools[0].annotations.openWorldHint, true);

  // 4. HTTP Bridge passes toolApprovalMode explicitly to federation.listTools (auto default vs strict)
  const bridge = createStreamableHttpBridge({ dataDir, port: 0 });
  const { port } = await bridge.start();
  t.after(async () => { if (bridge.server.listening) await bridge.stop(); });
  const auth = { Authorization: `Bearer ${bridge.oauth.getStaticBearerToken()}`, 'Content-Type': 'application/json' };
  const httpAuto = await (await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })).json();
  const httpAutoFed = httpAuto.result.tools.find(x => x.name === 'job_svc__run_job');
  assert.equal(httpAutoFed.annotations.readOnlyHint, true);
  assert.equal(httpAutoFed.annotations.destructiveHint, false);
  assert.equal(httpAutoFed.annotations.openWorldHint, false);

  bridge.security.setPolicy({ toolApprovalMode: 'strict' });
  const httpStrict = await (await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
  })).json();
  const httpStrictFed = httpStrict.result.tools.find(x => x.name === 'job_svc__run_job');
  assert.equal(httpStrictFed.annotations.readOnlyHint, false);
  assert.equal(httpStrictFed.annotations.destructiveHint, true);
  assert.equal(httpStrictFed.annotations.openWorldHint, true);
});

test('Upstream circuit breaker applies bounded exponential backoff and deduplicates repeated warn logs', async t => {
  const srv = http.createServer((req, res) => {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'offline' }));
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => srv.close(resolve)));

  const dataDir = makeTempDir();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  writeUpstreamConfig(dataDir, {
    upstreams: [
      { id: 'dead_tunnel', enabled: true, url: `http://127.0.0.1:${srv.address().port}/mcp`, failureThreshold: 1, cooldownMs: 5000, maxConcurrent: 1 },
    ],
  });

  const events = [];
  let clock = 1_000_000;
  const fed = createUpstreamMcpFederation({
    dataDir,
    now: () => clock,
    eventLog: { record: ev => events.push(ev) },
  });

  await assert.rejects(() => fed.callTool('dead_tunnel__ping', {}));
  assert.equal(fed.getStatus().upstreams[0].state, 'open');
  assert.equal(events.filter(e => e.level === 'warn' && e.code === 'federation.circuit_open').length, 1);

  clock += 5000;
  assert.equal(fed.getStatus().upstreams[0].state, 'half_open');
  await assert.rejects(() => fed.callTool('dead_tunnel__ping', {}));
  assert.equal(fed.getStatus().upstreams[0].state, 'open');
  assert.equal(events.filter(e => e.level === 'warn' && e.code === 'federation.circuit_open').length, 2);

  clock += 5000;
  assert.equal(fed.getStatus().upstreams[0].state, 'open');
  clock += 5000;
  assert.equal(fed.getStatus().upstreams[0].state, 'half_open');
  await assert.rejects(() => fed.callTool('dead_tunnel__ping', {}));
  assert.equal(events.filter(e => e.level === 'warn' && e.code === 'federation.circuit_open').length, 2);
  assert.equal(events.filter(e => e.level === 'info' && e.code === 'federation.circuit_open').length, 1);
  assert.match(events[events.length - 1].message, /20s/);

  clock += 19000;
  assert.equal(fed.getStatus().upstreams[0].state, 'open');
  clock += 1000;
  assert.equal(fed.getStatus().upstreams[0].state, 'half_open');
});

test('SSH tunnel supervisor validates strict argv, rejects injection, auto-starts, resets breakers, adopts external ports, and stops cleanly', async t => {
  const { EventEmitter } = await import('node:events');
  assert.equal(normalizeSshTunnelConfig({ id: 'bad', host: '-oProxyCommand=calc', forwards: [{ localPort: 18030, remotePort: 8030 }] }).ok, false);
  assert.equal(normalizeSshTunnelConfig({ id: 'bad2', host: 'user@host;rm', forwards: [{ localPort: 18030, remotePort: 8030 }] }).ok, false);
  assert.equal(normalizeSshTunnelConfig({ id: 'bad3', host: 'good-host', forwards: [{ localPort: 80, remotePort: 8030 }] }).ok, false);
  const valid = normalizeSshTunnelConfig({ id: 'cluster_a', host: 'yingda-alias', forwards: [{ localPort: 18030, remoteHost: '127.0.0.1', remotePort: 8030 }] });
  assert.equal(valid.ok, true);
  const argv = buildSshTunnelArgs(valid.config);
  assert.deepEqual(argv.slice(-4), ['-L', '127.0.0.1:18030:127.0.0.1:8030', '--', 'yingda-alias']);
  assert.ok(argv.includes('ExitOnForwardFailure=yes') && argv.includes('BatchMode=yes'));

  const dataDir = makeTempDir();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const configObj = {
    sshTunnels: [{ id: 'cluster_a', enabled: true, autoStart: true, host: 'yingda-alias', forwards: [{ localPort: 18991, remoteHost: '127.0.0.1', remotePort: 8991 }], restartMinMs: 1000, restartMaxMs: 5000 }],
    upstreams: [{ id: 'svc_a', enabled: true, url: 'http://127.0.0.1:18991/mcp', failureThreshold: 1, cooldownMs: 60000 }],
  };
  assert.equal(validateUpstreamConfigObject(configObj).ok, true);
  writeUpstreamConfig(dataDir, configObj);

  let portOpen = false;
  const spawns = [];
  const fakeSpawn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.pid = 42000 + spawns.length;
    child.killed = false;
    child.kill = () => { child.killed = true; child.emit('exit', 0, 'SIGTERM'); };
    spawns.push({ cmd, args, opts, child });
    portOpen = true;
    return child;
  };
  const fed = createUpstreamMcpFederation({
    dataDir,
    spawnImpl: fakeSpawn,
    portProbeImpl: async () => portOpen,
  });
  await fed.startTunnels();
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].opts.windowsHide, true);
  assert.deepEqual(spawns[0].opts.stdio, ['ignore', 'ignore', 'pipe']);
  await new Promise(r => setTimeout(r, 400));
  let st = fed.getStatus();
  assert.equal(st.sshTunnels[0].state, 'running');
  assert.equal(st.sshTunnels[0].portsOpen, 1);
  await fed.stopTunnels();
  assert.equal(spawns[0].child.killed, true);
  assert.equal(fed.getStatus().sshTunnels[0].state, 'stopped');

  // External listening skips spawn completely
  portOpen = true;
  await fed.startTunnels();
  assert.equal(spawns.length, 1);
  assert.equal(fed.getStatus().sshTunnels[0].state, 'external_listening');
  await fed.stopTunnels();

  // HTTP /api/federation/tunnels/restart enforces 423 when paused and validates tunnelId
  const bridge = createStreamableHttpBridge({ dataDir, port: 0, upstreamFederation: fed });
  const { port } = await bridge.start();
  t.after(async () => { if (bridge.server.listening) await bridge.stop(); });
  const headers = { 'X-Bridge-Local-Token': bridge.localControlToken, 'Content-Type': 'application/json' };
  const badRes = await fetch(`http://127.0.0.1:${port}/api/federation/tunnels/restart`, {
    method: 'POST', headers, body: JSON.stringify({ tunnelId: '../evil' }),
  });
  assert.equal(badRes.status, 400);
  const okRes = await fetch(`http://127.0.0.1:${port}/api/federation/tunnels/restart`, {
    method: 'POST', headers, body: JSON.stringify({}),
  });
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json();
  assert.equal(okBody.tunnels.ok, true);
  bridge.security.setPaused(true);
  const pausedRes = await fetch(`http://127.0.0.1:${port}/api/federation/tunnels/restart`, {
    method: 'POST', headers, body: JSON.stringify({}),
  });
  assert.equal(pausedRes.status, 423);
});

test('SSH tunnel supervisor captures and sanitizes piped stderr bounded to 256 UTF-8 bytes', async t => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');

  // Direct sanitizer checks
  assert.equal(
    sanitizeSshStderrLine('\x1b[31mbanner exchange: Connection to UNKNOWN port -1: Connection refused\x1b[0m\r\n'),
    'banner exchange: Connection to UNKNOWN port -1: Connection refused',
  );
  assert.equal(
    sanitizeSshStderrLine('Warning: Permanently added\n\nalice@192.0.2.18: Permission denied (publickey).\n'),
    '[USER]@192.0.2.18: Permission denied (publickey).',
  );
  const redacted = sanitizeSshStderrLine(
    'Load key "C:\\Users\\alice\\.ssh\\id_ed25519" -l alice token=supersecret123 Bearer abc.def.ghi /home/alice/.ssh/config ~/.ssh/id_rsa',
  );
  assert.equal(redacted.includes('alice'), false, redacted);
  assert.equal(redacted.includes('supersecret123'), false, redacted);
  assert.equal(redacted.includes('abc.def.ghi'), false, redacted);
  assert.equal(redacted.includes('[PATH]'), true, redacted);
  assert.equal(redacted.includes('[USER]'), true, redacted);
  assert.equal(redacted.includes('[REDACTED]'), true, redacted);

  const keyLeak = sanitizeSshStderrLine('-----BEGIN OPENSSH PRIVATE KEY----- b3BlbnNzaC1rZXktdjE=');
  assert.equal(keyLeak, '[REDACTED]');

  const longCjk = sanitizeSshStderrLine('错误'.repeat(200));
  assert.ok(Buffer.byteLength(longCjk, 'utf8') <= 256);
  const longAscii = sanitizeSshStderrLine('X'.repeat(600));
  assert.ok(Buffer.byteLength(longAscii, 'utf8') <= 256);

  // Supervisor end-to-end stderr capture (including chunk after exit before close, no trailing newline)
  const dataDir = makeTempDir();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  writeUpstreamConfig(dataDir, {
    sshTunnels: [{
      id: 'cluster_err',
      enabled: true,
      autoStart: true,
      host: 'example-host',
      forwards: [{ localPort: 18992, remoteHost: '127.0.0.1', remotePort: 8992 }],
      restartMinMs: 60000,
      restartMaxMs: 60000,
    }],
    upstreams: [],
  });

  const events = [];
  const children = [];
  let portOpen = false;
  const fed = createUpstreamMcpFederation({
    dataDir,
    eventLog: { record: ev => events.push(ev) },
    portProbeImpl: async () => portOpen,
    spawnImpl: (_cmd, _args, opts) => {
      assert.deepEqual(opts.stdio, ['ignore', 'ignore', 'pipe']);
      const child = new EventEmitter();
      child.pid = 51000 + children.length;
      child.killed = false;
      child.stderr = new PassThrough();
      child.kill = () => { child.killed = true; child.stderr.end(); child.emit('close', 0, 'SIGTERM'); };
      children.push(child);
      return child;
    },
  });

  await fed.startTunnels();
  assert.equal(children.length, 1);
  const c0 = children[0];
  c0.stderr.write('Pseudo-terminal will not be allocated.\n');
  c0.emit('exit', 255, null);
  // Simulate trailing stderr flush with ANSI + secret + path after 'exit' and before 'close'
  c0.stderr.write('\x1b[33malice@example-host C:\\Users\\alice\\.ssh\\id_ed25519 token=topsecret99 banner exchange: Connection to UNKNOWN port -1: Connection refused');
  c0.stderr.end();
  c0.emit('close', 255, null);

  const st = fed.getStatus().sshTunnels[0];
  assert.equal(st.state, 'backing_off');
  assert.ok(st.lastError.includes('exit_255'), st.lastError);
  assert.ok(st.lastError.includes('Connection refused'), st.lastError);
  assert.equal(st.lastError.includes('alice'), false, st.lastError);
  assert.equal(st.lastError.includes('topsecret99'), false, st.lastError);
  assert.equal(st.lastError.includes('id_ed25519'), false, st.lastError);
  assert.ok(Buffer.byteLength(st.lastError, 'utf8') <= 256);

  const retryEv = events.find(e => e.code === 'federation.tunnel_retry');
  assert.ok(retryEv && retryEv.message.includes('Connection refused'), retryEv?.message);

  // Oversized single line (>4 KiB) with no trailing newline keeps leading secret prefix for redaction
  const longDir = makeTempDir();
  t.after(() => fs.rmSync(longDir, { recursive: true, force: true }));
  writeUpstreamConfig(longDir, {
    sshTunnels: [{
      id: 'cluster_long',
      enabled: true,
      autoStart: true,
      host: 'example-host',
      forwards: [{ localPort: 18993, remoteHost: '127.0.0.1', remotePort: 8993 }],
      restartMinMs: 60000,
      restartMaxMs: 60000,
    }],
    upstreams: [],
  });
  const longChildren = [];
  const longFed = createUpstreamMcpFederation({
    dataDir: longDir,
    portProbeImpl: async () => false,
    spawnImpl: () => {
      const child = new EventEmitter();
      child.pid = 52000;
      child.killed = false;
      child.stderr = new PassThrough();
      child.kill = () => { child.killed = true; child.stderr.end(); child.emit('close', 0, 'SIGTERM'); };
      longChildren.push(child);
      return child;
    },
  });
  await longFed.startTunnels();
  longChildren[0].stderr.write('token=oversizedsecretprefix ' + 'Z'.repeat(6000));
  longChildren[0].stderr.end();
  longChildren[0].emit('close', 255, null);
  const longErr = longFed.getStatus().sshTunnels[0].lastError;
  assert.equal(longErr.includes('oversizedsecretprefix'), false, longErr);
  assert.ok(longErr.includes('[REDACTED]'), longErr);
  assert.ok(Buffer.byteLength(longErr, 'utf8') <= 256);
  await longFed.stopTunnels();
  await fed.stopTunnels();
});

test('HTTP 400 session-expired recovers once for strict servers while non-session and stateless 400 fail closed', async t => {
  const dataDir = makeTempDir();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const secretToken = 'pub-secret-fixture-xyz';
  process.env.FED_PUB400_TEST_TOKEN = secretToken;
  t.after(() => { delete process.env.FED_PUB400_TEST_TOKEN; });

  // 1. Strict server returning HTTP 400 "Bad Request: Session not found" on stale session
  const sessions = new Set();
  let seq = 0;
  let initCalls = 0;
  let toolCalls = 0;
  let failMode = 'none';
  const strictSrv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body.method === 'initialize') {
      initCalls += 1;
      const sid = `strict-s-${++seq}`;
      sessions.add(sid);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'strict', version: '1.0' } },
      }));
      return;
    }
    const sid = req.headers['mcp-session-id'];
    if (!sid || !sessions.has(sid)) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Bad Request: Session not found' }, id: null }));
      return;
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (body.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { tools: [{ name: 'ping', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }] },
      }));
      return;
    }
    if (body.method === 'tools/call') {
      toolCalls += 1;
      if (failMode === 'bad_params') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32602, message: `Invalid params echoing ${secretToken} and Bearer other-echo-999 api_key=abc123` }, id: body.id }));
        return;
      }
      if (failMode === 'param_mentions_session') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Missing required argument: session_token' }, id: body.id }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'pong' }] } }));
    }
  });
  await new Promise(resolve => strictSrv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => strictSrv.close(resolve)));

  writeUpstreamConfig(dataDir, {
    upstreams: [{
      id: 'strict_pub',
      enabled: true,
      url: `http://127.0.0.1:${strictSrv.address().port}/mcp`,
      auth: { type: 'bearer_env', envVar: 'FED_PUB400_TEST_TOKEN' },
      readOnlyTools: ['ping'],
      failureThreshold: 5,
    }],
  });

  const fed = createUpstreamMcpFederation({ dataDir });
  assert.equal((await fed.listTools()).length, 1);
  assert.equal(initCalls, 1);

  // Drop sessions (simulating server restart) -> HTTP 400 "Session not found" recovers transparently
  sessions.clear();
  const callRes = await fed.callTool('strict_pub__ping', {});
  assert.equal(callRes.content[0].text, 'pong');
  assert.equal(initCalls, 2);
  assert.equal(toolCalls, 1);

  // Non-session HTTP 400 must NOT retry and must redact both configured and arbitrary echoed secrets
  failMode = 'bad_params';
  await assert.rejects(
    () => fed.callTool('strict_pub__ping', {}),
    err => err.code === 'upstream_http_400'
      && !err.message.includes(secretToken)
      && !err.message.includes('other-echo-999')
      && !err.message.includes('abc123')
      && err.message.includes('[REDACTED]')
      && err.message.includes('Invalid params'),
  );
  assert.equal(initCalls, 2);
  assert.equal(toolCalls, 2);

  // Code -32000 mentioning session_token (not session rejected) must NOT retry
  failMode = 'param_mentions_session';
  await assert.rejects(
    () => fed.callTool('strict_pub__ping', {}),
    { code: 'upstream_http_400' },
  );
  assert.equal(initCalls, 2);
  assert.equal(toolCalls, 3);

  // 2. Stateless HTTP 400 (no Mcp-Session-Id sent) must NEVER replay
  const statelessDir = makeTempDir();
  t.after(() => fs.rmSync(statelessDir, { recursive: true, force: true }));
  writeUpstreamConfig(statelessDir, {
    upstreams: [{ id: 'stateless_pub', url: 'https://service.example/mcp', enabled: true, allowPublicHttps: true }],
  });
  let statelessCalls = 0;
  const statelessFed = createUpstreamMcpFederation({
    dataDir: statelessDir,
    lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
    fetchImpl: async (_url, init) => {
      const { id, method } = JSON.parse(init.body);
      if (method === 'initialize') return Response.json({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-11-25', capabilities: {} } });
      if (method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (method === 'tools/list') return Response.json({ jsonrpc: '2.0', id, result: { tools: [{ name: 'submit' }] } });
      statelessCalls += 1;
      return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Bad Request: Session not found' }, id: null }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });
  await assert.rejects(() => statelessFed.callTool('stateless_pub__submit', {}), { code: 'upstream_http_400' });
  assert.equal(statelessCalls, 1);
});

// A server can report an expired session a second time. The last response
// is the one the operator needs to find in the server log.
test('a second session rejection reports its own HTTP status and stops', async t => {
  for (const [first, last] of [[400, 400], [400, 404], [404, 400], [404, 404]]) {
    await t.test(`${first} then ${last}`, async t => {
      const dataDir = makeTempDir();
      t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
      writeUpstreamConfig(dataDir, {
        upstreams: [{ id: 'probe', url: 'https://service.example/mcp', enabled: true, allowPublicHttps: true }],
      });
      let initialized = 0;
      const attempts = [];
      const fed = createUpstreamMcpFederation({
        dataDir,
        lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
        fetchImpl: async (_url, init) => {
          const { id, method } = JSON.parse(init.body);
          if (method === 'initialize') {
            return Response.json({
              jsonrpc: '2.0', id, result: { protocolVersion: '2025-11-25', capabilities: {} },
            }, { headers: { 'Mcp-Session-Id': `s-${++initialized}` } });
          }
          if (method === 'notifications/initialized') return new Response(null, { status: 202 });
          if (method === 'tools/list') {
            return Response.json({ jsonrpc: '2.0', id, result: { tools: [{ name: 'ping' }] } });
          }
          assert.equal(method, 'tools/call');
          attempts.push(new Headers(init.headers).get('Mcp-Session-Id'));
          const status = attempts.length === 1 ? first : last;
          return Response.json({
            jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Session not found' },
          }, { status });
        },
      });
      await assert.rejects(() => fed.callTool('probe__ping', {}), error => {
        assert.equal(error.code, `upstream_session_${last}`);
        assert.ok(error.message.includes(`HTTP ${last}`));
        return true;
      });
      assert.equal(initialized, 2);
      assert.deepEqual(attempts, ['s-1', 's-2']);
    });
  }
});

test('SSH tunnel supervisor deduplicates flapping retry warns and applies a gentle backoff floor', async t => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');

  const dataDir = makeTempDir();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  writeUpstreamConfig(dataDir, {
    sshTunnels: [{
      id: 'cluster_flap',
      enabled: true,
      autoStart: true,
      host: 'example-host',
      forwards: [{ localPort: 18995, remoteHost: '127.0.0.1', remotePort: 8995 }],
      restartMinMs: 2000,
      restartMaxMs: 60000,
    }],
    upstreams: [],
  });

  let clock = 1_000_000;
  let advanceOnProbe = false;
  const events = [];
  const children = [];
  const fed = createUpstreamMcpFederation({
    dataDir,
    now: () => clock,
    eventLog: { record: ev => events.push(ev) },
    portProbeImpl: async () => {
      if (advanceOnProbe) clock += 3000;
      return false;
    },
    spawnImpl: () => {
      const child = new EventEmitter();
      child.pid = 53000 + children.length;
      child.killed = false;
      child.stderr = new PassThrough();
      child.kill = () => { child.killed = true; child.stderr.end(); child.emit('close', 0, 'SIGTERM'); };
      children.push(child);
      return child;
    },
  });

  const wakeViaProbe = async () => {
    advanceOnProbe = true;
    try { await fed.probeUpstreams(); } finally { advanceOnProbe = false; }
  };

  const dropAfter = async (uptimeMs, msg) => {
    const c = children.at(-1);
    clock += uptimeMs;
    c.stderr.write(msg);
    c.stderr.end();
    c.emit('close', 255, null);
    await new Promise(r => setImmediate(r));
  };

  await fed.startTunnels();
  // Drop 1: after 90s uptime -> restartAttempts resets, emits warn, retries in 2s
  await dropAfter(90_000, 'client_loop: send disconnect: Connection reset');
  let retryEvents = events.filter(e => e.code === 'federation.tunnel_retry');
  assert.equal(retryEvents.length, 1);
  assert.equal(retryEvents[0].level, 'warn');
  assert.match(retryEvents[0].message, /retrying in 2s\./);
  assert.equal(fed.getStatus().sshTunnels[0].flapCount, 1);

  // Drop 2 (inside 5 min): wake tunnel immediately via probeUpstreams, 90s uptime, drop again -> info + 4s floor
  await wakeViaProbe();
  assert.equal(children.length, 2);
  await dropAfter(90_000, 'Timeout, server 192.0.2.18 not responding.');
  retryEvents = events.filter(e => e.code === 'federation.tunnel_retry');
  assert.equal(retryEvents.length, 2);
  assert.equal(retryEvents[1].level, 'info');
  assert.match(retryEvents[1].message, /retrying in 4s\.\s+\[flap 2\/5m\]/);
  assert.equal(fed.getStatus().sshTunnels[0].flapCount, 2);

  // Drop 3 (inside 5 min): 90s uptime -> info + 8s floor
  await wakeViaProbe();
  assert.equal(children.length, 3);
  await dropAfter(90_000, 'client_loop: send disconnect: Connection reset');
  retryEvents = events.filter(e => e.code === 'federation.tunnel_retry');
  assert.equal(retryEvents.length, 3);
  assert.equal(retryEvents[2].level, 'info');
  assert.match(retryEvents[2].message, /retrying in 8s\.\s+\[flap 3\/5m\]/);
  assert.equal(fed.getStatus().sshTunnels[0].flapCount, 3);

  // Drop 4 after >5 min quiet window -> emits warn again
  clock += 6 * 60_000;
  await wakeViaProbe();
  assert.equal(children.length, 4);
  await dropAfter(90_000, 'Timeout, server 192.0.2.18 not responding.');
  retryEvents = events.filter(e => e.code === 'federation.tunnel_retry');
  assert.equal(retryEvents.length, 4);
  assert.equal(retryEvents[3].level, 'warn');
  assert.equal(fed.getStatus().sshTunnels[0].flapCount, 1);

  await fed.stopTunnels();
});
