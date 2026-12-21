import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createStreamableHttpBridge } from '../bridge/streamable-http-server.mjs';
import {
  UPSTREAM_MCPS_FILENAME,
  validateUpstreamConfigObject,
} from '../bridge/upstream-mcp-federation.mjs';
import { parseBridgeCliArgs } from '../bridge/windows-bridge-cli.mjs';

const CLI_PATH = fileURLToPath(new URL('../bridge/windows-bridge-cli.mjs', import.meta.url));

function makeTmpDir(t, prefix = 'ac-fed-cli-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runCliAsync(args, { timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env },
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`CLI timed out after ${timeoutMs}ms: ${args.join(' ')}`));
    }, timeoutMs);
    timer.unref?.();
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', err => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

async function startMockMcpServer(t, { expectedToken, tools, failWithSecret = '' }) {
  const observedAuth = [];
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/mcp') {
      res.writeHead(404).end();
      return;
    }
    observedAuth.push(req.headers.authorization || '');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));

    if (failWithSecret && body.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        error: { code: -32000, message: `Upstream blew up with token ${failWithSecret}` },
      }));
      return;
    }
    if (expectedToken && req.headers.authorization !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (body.method === 'initialize') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': 'mock-fed-session-1',
      });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          protocolVersion: '2025-11-25',
          capabilities: { tools: {} },
          serverInfo: { name: 'mock-upstream', version: '1.0.0' },
        },
      }));
      return;
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(202).end();
      return;
    }
    if (body.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { tools },
      }));
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const addr = server.address();
  return {
    port: addr.port,
    url: `http://127.0.0.1:${addr.port}/mcp`,
    origin: `http://127.0.0.1:${addr.port}`,
    observedAuth,
  };
}

test('parseBridgeCliArgs handles federation subcommands and flags', () => {
  const def = parseBridgeCliArgs(['federation']);
  assert.equal(def.command, 'federation');
  assert.equal(def.subcommand, 'status');

  const parsed = parseBridgeCliArgs([
    'federation', 'probe',
    '--upstream', 'spartina_forge',
    '--preset=spartina',
    '--config', 'C:/tmp/custom-mcps.json',
  ]);
  assert.equal(parsed.command, 'federation');
  assert.equal(parsed.subcommand, 'probe');
  assert.equal(parsed.upstream, 'spartina_forge');
  assert.equal(parsed.preset, 'spartina');
  assert.equal(parsed.configPath, 'C:/tmp/custom-mcps.json');

  const eq = parseBridgeCliArgs([
    'federation', 'validate',
    '--upstream=mock_up',
    '--config=/tmp/override.json',
  ]);
  assert.equal(eq.subcommand, 'validate');
  assert.equal(eq.upstream, 'mock_up');
  assert.equal(eq.configPath, '/tmp/override.json');
});

test('federation template outputs pure valid disabled-by-default JSON and rejects unknown presets', async () => {
  const def = await runCliAsync(['federation', 'template']);
  assert.equal(def.code, 0, def.stderr);
  assert.equal(def.stderr, '');
  const parsedDef = JSON.parse(def.stdout);
  assert.ok(Array.isArray(parsedDef.upstreams) && parsedDef.upstreams.length > 0);
  assert.ok(parsedDef.upstreams.every(u => u.enabled === false));
  assert.equal(validateUpstreamConfigObject(parsedDef).ok, true);

  const spartina = await runCliAsync(['federation', 'template', '--preset', 'spartina']);
  assert.equal(spartina.code, 0, spartina.stderr);
  assert.deepEqual(JSON.parse(spartina.stdout), parsedDef);

  const bad = await runCliAsync(['federation', 'template', '--preset=unknown']);
  assert.equal(bad.code, 1);
  const parsedBad = JSON.parse(bad.stdout);
  assert.equal(parsedBad.ok, false);
  assert.equal(parsedBad.command, 'federation');
  assert.equal(parsedBad.action, 'template');
});

test('federation validate handles valid, missing, invalid JSON, inline secrets, oversize, and --config override', async t => {
  const dataDir = makeTmpDir(t);
  const configPath = path.join(dataDir, UPSTREAM_MCPS_FILENAME);

  // Missing file -> exit 1
  const missing = await runCliAsync(['federation', 'validate', '--data-dir', dataDir]);
  assert.equal(missing.code, 1);
  const missingJson = JSON.parse(missing.stdout);
  assert.equal(missingJson.ok, false);
  assert.equal(missingJson.command, 'federation');
  assert.equal(missingJson.action, 'validate');
  assert.ok(missingJson.errors.some(e => e.includes('config_not_found')));

  // Invalid JSON containing a synthetic secret -> exit 1, secret redacted
  const leakedMarker = `FAKE_SECRET_${crypto.randomBytes(8).toString('hex')}`;
  fs.writeFileSync(configPath, `{ "token": "${leakedMarker}"`, 'utf8');
  const invalidJson = await runCliAsync(['federation', 'validate', '--data-dir', dataDir]);
  assert.equal(invalidJson.code, 1);
  assert.equal(invalidJson.stdout.includes(leakedMarker), false);
  assert.equal(invalidJson.stderr.includes(leakedMarker), false);
  assert.ok(JSON.parse(invalidJson.stdout).errors.some(e => e.includes('invalid_json')));

  // Inline secret field -> exit 1, secret not echoed
  const inlinePath = path.join(dataDir, 'inline-secret.json');
  fs.writeFileSync(inlinePath, JSON.stringify({
    upstreams: [{
      id: 'bad_up',
      enabled: true,
      url: 'http://127.0.0.1:18999/mcp',
      auth: { type: 'bearer_env', envVar: 'MY_TOKEN', token: leakedMarker },
    }],
  }), 'utf8');
  const inlineRes = await runCliAsync(['federation', 'validate', '--data-dir', dataDir, '--config', inlinePath]);
  assert.equal(inlineRes.code, 1);
  assert.equal(inlineRes.stdout.includes(leakedMarker), false);
  assert.equal(inlineRes.stderr.includes(leakedMarker), false);
  const inlineBody = JSON.parse(inlineRes.stdout);
  assert.equal(inlineBody.ok, false);
  assert.ok(inlineBody.errors.some(e => /inline credential/i.test(e)));

  // Oversize file (> 1 MB) -> exit 1
  const bigPath = path.join(dataDir, 'big.json');
  fs.writeFileSync(bigPath, ' '.repeat(1024 * 1024 + 32), 'utf8');
  const bigRes = await runCliAsync(['federation', 'validate', '--config', bigPath]);
  assert.equal(bigRes.code, 1);
  assert.ok(JSON.parse(bigRes.stdout).errors.some(e => e.includes('upstream_config_too_large')));

  // Valid template written to override path -> exit 0
  const tpl = await runCliAsync(['federation', 'template']);
  const validOverride = path.join(dataDir, 'valid-override.json');
  fs.writeFileSync(validOverride, tpl.stdout, 'utf8');
  const validRes = await runCliAsync(['federation', 'validate', '--data-dir', dataDir, `--config=${validOverride}`]);
  assert.equal(validRes.code, 0, validRes.stderr);
  const validBody = JSON.parse(validRes.stdout);
  assert.equal(validBody.ok, true);
  assert.equal(validBody.configPath, validOverride);
  assert.deepEqual(validBody.errors, []);
  assert.ok(validBody.upstreams.length >= 5);

  // Unknown subcommand -> exit 1
  const badSub = await runCliAsync(['federation', 'nonexistent', '--data-dir', dataDir]);
  assert.equal(badSub.code, 1);
  assert.equal(JSON.parse(badSub.stdout).ok, false);
});

test('federation validate rejects symlink config when symlinks are supported', async t => {
  const dataDir = makeTmpDir(t);
  const target = path.join(dataDir, 'real.json');
  const link = path.join(dataDir, 'link.json');
  const tpl = await runCliAsync(['federation', 'template']);
  fs.writeFileSync(target, tpl.stdout, 'utf8');
  try {
    fs.symlinkSync(target, link, 'file');
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'EACCES') {
      t.skip('OS denied symlink creation without elevated privileges.');
      return;
    }
    throw err;
  }
  const res = await runCliAsync(['federation', 'validate', '--config', link]);
  assert.equal(res.code, 1);
  assert.ok(JSON.parse(res.stdout).errors.some(e => e.includes('symlink')));
});

test('federation status works offline for absent, disabled, and enabled configs', async t => {
  const dataDir = makeTmpDir(t);

  // Absent (default subcommand)
  const absent = await runCliAsync(['federation', '--data-dir', dataDir, '--port', '39999']);
  assert.equal(absent.code, 0, absent.stderr);
  const absentBody = JSON.parse(absent.stdout);
  assert.equal(absentBody.ok, true);
  assert.equal(absentBody.command, 'federation');
  assert.equal(absentBody.action, 'status');
  assert.equal(absentBody.live, false);
  assert.equal(absentBody.configPresent, false);
  assert.equal(absentBody.enabled, false);
  assert.equal(absentBody.enabledCount, 0);
  assert.equal(absentBody.totalTools, 0);

  // Configured but all disabled (template)
  const tpl = JSON.parse((await runCliAsync(['federation', 'template'])).stdout);
  const configPath = path.join(dataDir, UPSTREAM_MCPS_FILENAME);
  fs.writeFileSync(configPath, JSON.stringify(tpl, null, 2), 'utf8');
  const disabledRes = await runCliAsync(['federation', 'status', '--data-dir', dataDir, '--port', '39999']);
  assert.equal(disabledRes.code, 0, disabledRes.stderr);
  const disabledBody = JSON.parse(disabledRes.stdout);
  assert.equal(disabledBody.ok, true);
  assert.equal(disabledBody.live, false);
  assert.equal(disabledBody.configPresent, true);
  assert.equal(disabledBody.enabledCount, 0);
  assert.equal(disabledBody.upstreamCount, tpl.upstreams.length);

  // One enabled upstream
  tpl.upstreams[0].enabled = true;
  fs.writeFileSync(configPath, JSON.stringify(tpl, null, 2), 'utf8');
  const enabledRes = await runCliAsync(['federation', 'status', '--data-dir', dataDir, '--port', '39999']);
  assert.equal(enabledRes.code, 0, enabledRes.stderr);
  const enabledBody = JSON.parse(enabledRes.stdout);
  assert.equal(enabledBody.ok, true);
  assert.equal(enabledBody.live, false);
  assert.equal(enabledBody.configPresent, true);
  assert.equal(enabledBody.enabledCount, 1);

  // Malformed config -> ok: false, exit 1
  const badDir = makeTmpDir(t);
  fs.writeFileSync(path.join(badDir, UPSTREAM_MCPS_FILENAME), '{ broken json', 'utf8');
  const badStatusRes = await runCliAsync(['federation', 'status', '--data-dir', badDir, '--port', '39999']);
  assert.equal(badStatusRes.code, 1);
  const badStatusBody = JSON.parse(badStatusRes.stdout);
  assert.equal(badStatusBody.ok, false);
  assert.ok(badStatusBody.configError);
});

test('federation probe filters tools with allowTools/denyTools/maxTools, authenticates via bearer_file, and never leaks secret', async t => {
  const dataDir = makeTmpDir(t);
  const secretsDir = path.join(dataDir, 'secrets');
  fs.mkdirSync(secretsDir, { recursive: true });
  const secretToken = `tok_fed_${crypto.randomBytes(12).toString('hex')}`;
  fs.writeFileSync(path.join(secretsDir, 'mock-token.txt'), `${secretToken}\n`, 'utf8');

  const mockTools = [
    { name: 'safe_alpha', description: 'Safe alpha', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
    { name: 'safe_beta', description: 'Safe beta', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
    { name: 'safe_delete', description: 'Denied', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: false } },
    { name: 'status', description: 'Status', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
    { name: 'admin_nuke', description: 'Unlisted', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: false } },
  ];
  const mock = await startMockMcpServer(t, { expectedToken: secretToken, tools: mockTools });

  const configPath = path.join(dataDir, UPSTREAM_MCPS_FILENAME);
  fs.writeFileSync(configPath, JSON.stringify({
    upstreams: [{
      id: 'mock_up',
      description: 'Mock loopback MCP',
      enabled: true,
      url: mock.url,
      auth: { type: 'bearer_file', secretFile: 'mock-token.txt' },
      allowTools: ['safe_*', 'status'],
      denyTools: ['safe_delete'],
      readOnlyTools: ['status'],
      maxTools: 2,
    }],
  }, null, 2), 'utf8');

  // Probe success via CLI subprocess
  const res = await runCliAsync(['federation', 'probe', '--data-dir', dataDir, '--upstream', 'mock_up']);
  assert.equal(res.code, 0, res.stderr || res.stdout);
  assert.equal(res.stdout.includes(secretToken), false);
  assert.equal(res.stderr.includes(secretToken), false);
  const body = JSON.parse(res.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.command, 'federation');
  assert.equal(body.action, 'probe');
  assert.equal(body.configError, null);
  assert.equal(body.results.length, 1);
  assert.equal(body.results[0].ok, true);
  assert.equal(body.results[0].id, 'mock_up');
  assert.equal(body.results[0].endpointOrigin, mock.origin);
  assert.equal(body.results[0].protocolVersion, '2025-11-25');
  assert.equal(body.results[0].rawToolCount, 5);
  assert.equal(body.results[0].exposedToolCount, 2);
  assert.deepEqual(body.results[0].exposedTools, ['safe_alpha', 'safe_beta']);
  assert.ok(mock.observedAuth.length >= 2);
  assert.ok(mock.observedAuth.every(h => h === `Bearer ${secretToken}`));

  // Probe rejects --config override -> exit 1
  const badCfg = await runCliAsync(['federation', 'probe', '--data-dir', dataDir, '--config', configPath]);
  assert.equal(badCfg.code, 1);
  const badCfgBody = JSON.parse(badCfg.stdout);
  assert.equal(badCfgBody.ok, false);
  assert.equal(badCfgBody.error, 'config_override_not_supported_for_probe');

  // Probe unknown upstream -> exit 1
  const unknown = await runCliAsync(['federation', 'probe', '--data-dir', dataDir, '--upstream=missing_up']);
  assert.equal(unknown.code, 1);
  const unknownBody = JSON.parse(unknown.stdout);
  assert.equal(unknownBody.ok, false);
  assert.equal(unknownBody.results[0].ok, false);

  // Probe with no enabled upstreams -> exit 1
  const disabledDir = makeTmpDir(t);
  fs.writeFileSync(path.join(disabledDir, UPSTREAM_MCPS_FILENAME), JSON.stringify({ upstreams: [] }), 'utf8');
  const emptyRes = await runCliAsync(['federation', 'probe', '--data-dir', disabledDir]);
  assert.equal(emptyRes.code, 1);
  assert.equal(JSON.parse(emptyRes.stdout).ok, false);

  // Probe error path echoing secret -> exit 1, secret redacted
  const leakMock = await startMockMcpServer(t, { expectedToken: secretToken, tools: mockTools, failWithSecret: secretToken });
  fs.writeFileSync(configPath, JSON.stringify({
    upstreams: [{
      id: 'mock_leak',
      enabled: true,
      url: leakMock.url,
      auth: { type: 'bearer_file', secretFile: 'mock-token.txt' },
    }],
  }, null, 2), 'utf8');
  const failRes = await runCliAsync(['federation', 'probe', '--data-dir', dataDir]);
  assert.equal(failRes.code, 1);
  assert.equal(failRes.stdout.includes(secretToken), false);
  assert.equal(failRes.stderr.includes(secretToken), false);
  assert.ok(failRes.stdout.includes('[REDACTED]'));
});

test('live status CLI includes federation field and /ui escapes federation summary HTML', async t => {
  const dataDir = makeTmpDir(t);
  const profileDir = makeTmpDir(t, 'ac-fed-prof-');
  const xssId = '<script>alert(1)</script>';
  const mockFederation = {
    getStatus: () => ({
      enabled: true,
      configPresent: true,
      configError: null,
      upstreamCount: 1,
      enabledCount: 1,
      totalTools: 3,
      upstreams: [{
        id: xssId,
        enabled: true,
        state: 'closed',
        toolCount: 3,
        rawToolCount: 5,
        filteredOutCount: 2,
        maxTools: 64,
        authType: 'bearer_file',
        endpointOrigin: 'http://127.0.0.1:18030',
      }],
    }),
    isFederatedTool: () => false,
    listTools: async () => [],
  };

  const bridge = createStreamableHttpBridge({
    dataDir,
    profileDir,
    host: '127.0.0.1',
    port: 0,
    tunnelMode: 'local',
    upstreamFederation: mockFederation,
  });
  const started = await bridge.start();
  t.after(() => bridge.stop());

  // /ui renders escaped compact federation summary inside operator console status block
  const uiHtml = await (await fetch(`http://127.0.0.1:${started.port}/ui`, {
    headers: { Origin: `http://127.0.0.1:${started.port}` },
  })).text();
  assert.ok(uiHtml.includes('id="federationStatusInline"'));
  assert.ok(uiHtml.includes('Federated Upstreams: 1 enabled · 3 tools'));
  assert.equal(uiHtml.includes(xssId), false);
  assert.ok(uiHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;: closed'));

  // CLI `status` includes federation field
  const statusRes = await runCliAsync(['status', '--data-dir', dataDir, '--port', String(started.port)]);
  assert.equal(statusRes.code, 0, statusRes.stderr);
  const statusJson = JSON.parse(statusRes.stdout);
  assert.equal(statusJson.federation?.enabledCount, 1);
  assert.equal(statusJson.federation?.totalTools, 3);

  // CLI `federation status` reports live: true
  const fedStatusRes = await runCliAsync(['federation', 'status', '--data-dir', dataDir, '--port', String(started.port)]);
  assert.equal(fedStatusRes.code, 0, fedStatusRes.stderr);
  const fedStatusJson = JSON.parse(fedStatusRes.stdout);
  assert.equal(fedStatusJson.ok, true);
  assert.equal(fedStatusJson.live, true);
  assert.equal(fedStatusJson.enabledCount, 1);
  assert.equal(fedStatusJson.totalTools, 3);
});
