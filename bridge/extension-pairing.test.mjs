import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_EXTENSION_ORIGINS,
  CWS_EXTENSION_ID,
  DEV_EXTENSION_ID,
  computeExtensionIdFromManifestKey,
  writePairCodeFile,
} from './extension-pairing.mjs';
import { createBridgeEventLog } from './bridge-events.mjs';
import {
  classifyOpenAIKey,
  discoverOrganizationId,
  ensureTunnelForKey,
  resolveShortPathIfSpaced,
  runOneClickSetupAndHeal,
} from './one-click-engine.mjs';
import { createStreamableHttpBridge } from './streamable-http-server.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(prefix = 'ac-ext-pair-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('DEV_EXTENSION_ID matches manifest.json key derivation and CWS ID is allowlisted', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'manifest.json'), 'utf8'));
  const derived = computeExtensionIdFromManifestKey(manifest.key);
  assert.equal(derived, DEV_EXTENSION_ID);
  assert.ok(ALLOWED_EXTENSION_ORIGINS.includes(`chrome-extension://${CWS_EXTENSION_ID}`));
  assert.ok(ALLOWED_EXTENSION_ORIGINS.includes(`chrome-extension://${DEV_EXTENSION_ID}`));
});

test('Bridge /ext/* enforces strict Origin allowlist, single-use TTL pairing, origin-bound tokens, and secret-free status', async () => {
  const dataDir = makeTempDir();
  const profileDir = makeTempDir('ac-ext-prof-');
  let clock = 1_700_000_000_000;
  let runnerCalls = [];
  let holdRunner = null;
  let startupRegistration = null;
  let checks = 0, actions = 0;
  let choice = 'review-workspace';
  const observed = [];

  const bridge = createStreamableHttpBridge({
    dataDir,
    profileDir,
    openaiProfile: 'pairing-test',
    port: 0,
    now: () => clock,
    getStartupRegistrationVerified: () => startupRegistration,
    getClientReadContext() { actions++; return {code:'review-workspace'}; },
    getClientReadPreflight(status) {
      checks++;
      observed.push(['operatorPin','staticBearerToken','clients'].some(key => key in status));
      if (choice === 'throw') throw Error('private fixture detail');
      return choice;
    },
    onRunOneClick: async opts => {
      runnerCalls.push(opts);
      if (holdRunner) await holdRunner;
      fs.writeFileSync(path.join(profileDir, 'pairing-test.yaml'), JSON.stringify({
        config_version: 1,
        control_plane: { tunnel_id: opts.tunnelId || 'tunnel_mocked_12345', api_key: 'env:PAIRING_TEST' },
      }));
      return {
        ok: true,
        needsInput: false,
        tunnelId: opts.tunnelId || 'tunnel_mocked_12345',
        mcpTools: 26,
        tunnelReady: true,
        persistenceState: 'Running',
        persistenceRegistrationVerified: true,
        doctor: { ok: true, passed: 12, failed: 0, skipped: 3 },
        steps: [{ id: 'env', title: 'Environment Check', titleZh: '本机环境检查', status: 'pass', detail: 'OK' }],
        summary: 'Mocked all green',
        summaryZh: '模拟全绿通过',
      };
    },
  });

  const { port, localControlToken } = await bridge.start();
  const base = `http://127.0.0.1:${port}`;
  const devOrigin = `chrome-extension://${DEV_EXTENSION_ID}`;
  const cwsOrigin = `chrome-extension://${CWS_EXTENSION_ID}`;

  try {
    // 1. Missing or non-allowlisted Origin must return 403 without CORS reflection
    for (const badHeaders of [{}, { Origin: 'https://evil.example' }, { Origin: 'http://127.0.0.1:39140' }]) {
      const res = await fetch(`${base}/ext/hello`, { headers: badHeaders });
      assert.equal(res.status, 403);
      assert.equal(res.headers.get('access-control-allow-origin'), null);
      const body = await res.json();
      assert.equal(body.error, 'extension_origin_not_allowed');
    }

    const badPreflight = await fetch(`${base}/ext/pair`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' },
    });
    assert.equal(badPreflight.status, 403);
    assert.equal(badPreflight.headers.get('access-control-allow-origin'), null);

    // 2. Allowlisted preflight succeeds
    const goodPreflight = await fetch(`${base}/ext/pair`, {
      method: 'OPTIONS',
      headers: { Origin: devOrigin, 'Access-Control-Request-Method': 'POST' },
    });
    assert.equal(goodPreflight.status, 204);
    assert.equal(goodPreflight.headers.get('access-control-allow-origin'), devOrigin);

    // 3. Initial /ext/hello shows unpaired and pairing closed
    const helloClosed = await fetch(`${base}/ext/hello`, { headers: { Origin: devOrigin } });
    assert.equal(helloClosed.status, 200);
    assert.equal(helloClosed.headers.get('access-control-allow-origin'), devOrigin);
    assert.deepEqual(await helloClosed.json(), {
      bridge: true,
      version: '6.4.0',
      paired: false,
      pairingOpen: false,
      port,
    });

    // 4. Write pairing code -> hello reports pairingOpen: true; wrong code fails; expired code fails
    const pairCode = 'abcdefghijklmnopqrstuvwxyz123456';
    writePairCodeFile(dataDir, pairCode, clock);

    const helloOpen = await (await fetch(`${base}/ext/hello`, { headers: { Origin: devOrigin } })).json();
    assert.equal(helloOpen.pairingOpen, true);

    const badCodeRes = await fetch(`${base}/ext/pair`, {
      method: 'POST',
      headers: { Origin: devOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairCode: 'wrong-code-value-1234567890' }),
    });
    assert.equal(badCodeRes.status, 403);

    // Expired after 31 minutes
    clock += 31 * 60 * 1000;
    const helloExpired = await (await fetch(`${base}/ext/hello`, { headers: { Origin: devOrigin } })).json();
    assert.equal(helloExpired.pairingOpen, false);
    const expiredPair = await fetch(`${base}/ext/pair`, {
      method: 'POST',
      headers: { Origin: devOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairCode }),
    });
    assert.equal(expiredPair.status, 403);

    // Reset clock within TTL -> pair succeeds once, replay fails
    clock -= 30 * 60 * 1000;
    const pairRes = await fetch(`${base}/ext/pair`, {
      method: 'POST',
      headers: { Origin: devOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairCode }),
    });
    assert.equal(pairRes.status, 200);
    const { ok, token } = await pairRes.json();
    assert.equal(ok, true);
    assert.equal(typeof token, 'string');
    assert.ok(token.length >= 32);

    const replayPair = await fetch(`${base}/ext/pair`, {
      method: 'POST',
      headers: { Origin: devOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairCode }),
    });
    assert.equal(replayPair.status, 403);

    // 5. /ext/status enforces valid token + matching Origin and omits operatorPin & clients
    const noTokenStatus = await fetch(`${base}/ext/status`, { headers: { Origin: devOrigin } });
    assert.equal(noTokenStatus.status, 403);
    const wrongOriginTokenStatus = await fetch(`${base}/ext/status`, {
      headers: { Origin: cwsOrigin, 'X-Agent-Continue-Ext-Token': token },
    });
    assert.equal(wrongOriginTokenStatus.status, 403);
    assert.equal((await fetch(base+'/api/status')).status,403);
    assert.equal(checks,0);

    const statusRes = await fetch(`${base}/ext/status`, {
      headers: { Origin: devOrigin, 'X-Agent-Continue-Ext-Token': token },
    });
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.ok, true);
    assert.equal('operatorPin' in statusJson, false);
    assert.equal('clients' in statusJson, false);
    assert.equal(statusJson.capabilities.totalTools, 26);
    assert.equal(statusJson.capabilities.activeTools, 26);
    assert.equal(statusJson.capabilities.computerUseEnabled, true);
    assert.ok(statusJson.dotPrompt.includes('windows_powershell'));
    assert.deepEqual(statusJson.clientReadPreflight,{v:1,observedAt:clock,code:'review-workspace'});
    assert.equal(checks,1);
    const localHeaders = {'X-Bridge-Local-Token':localControlToken};
    const extHeaders = {Origin:devOrigin,'X-Agent-Continue-Ext-Token':token};
    for (const [endpoint,headers] of [['api',localHeaders],['ext',extHeaders]]) {
      assert.equal((await fetch(base+'/'+endpoint+'/logs',{headers})).status,200);
      assert.equal(checks,1);
    }
    for (const result of ['verify-client-read','__proto__','throw',{code:'verify-client-read',root:'private fixture detail'}]) {
      choice = result;
      clock++;
      const expected = {v:1,observedAt:clock,code:result === 'verify-client-read' ? result : 'not-ready'};
      for (const [endpoint,headers] of [['api',localHeaders],['ext',extHeaders]]) {
        const res = await fetch(base+'/'+endpoint+'/status',{headers});
        const state = await res.json();
        assert.deepEqual(state.clientReadPreflight,expected);
        assert.equal(JSON.stringify(state).includes('private fixture detail'),false);
      }
    }
    assert.equal(checks,9);
    assert.ok(observed.every(hasSecrets => !hasSecrets));
    assert.equal(actions,0, 'status never validates, starts or resumes a read challenge');
    choice = 'review-workspace';

    // 6. /ext/repair ignores client input and always selects background policy.
    const ocRes = await fetch(`${base}/ext/one-click`, {
      method: 'POST',
      headers: { Origin: devOrigin, 'X-Agent-Continue-Ext-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: 'sk-admin-unit', tunnelId: 'tunnel_mocked_12345' }),
    });
    assert.equal(ocRes.status, 200);
    assert.equal((await ocRes.json()).ok, true);
    assert.equal(runnerCalls.at(-1).apiKey, 'sk-admin-unit');

    startupRegistration = false;
    const afterStartupDrift = await (await fetch(`${base}/ext/status`, {
      headers: { Origin: devOrigin, 'X-Agent-Continue-Ext-Token': token },
    })).json();
    assert.equal(afterStartupDrift.oneClick?.persistenceRegistrationVerified, true);
    assert.equal(afterStartupDrift.startupRegistrationVerified, false);

    const repairRes = await fetch(`${base}/ext/repair`, {
      method: 'POST',
      headers: { Origin: devOrigin, 'X-Agent-Continue-Ext-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: 'should-be-ignored', backgroundRepair:false }),
    });
    assert.equal(repairRes.status, 200);
    assert.deepEqual(runnerCalls.at(-1), {backgroundRepair:true});

    // 409 in-flight lock
    let release;
    holdRunner = new Promise(r => { release = r; });
    const inflightReq = fetch(`${base}/ext/repair`, {
      method: 'POST',
      headers: { Origin: devOrigin, 'X-Agent-Continue-Ext-Token': token },
    });
    await new Promise(r => setTimeout(r, 25));
    const conflictReq = await fetch(`${base}/ext/one-click`, {
      method: 'POST',
      headers: { Origin: devOrigin, 'X-Agent-Continue-Ext-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(conflictReq.status, 409);
    release();
    holdRunner = null;
    assert.equal((await inflightReq).status, 200);

    const pauseRes = await fetch(`${base}/ext/pause`, {
      method: 'POST',
      headers: { Origin: devOrigin, 'X-Agent-Continue-Ext-Token': token },
    });
    assert.equal((await pauseRes.json()).paused, true);
    const resumeRes = await fetch(`${base}/ext/resume`, {
      method: 'POST',
      headers: { Origin: devOrigin, 'X-Agent-Continue-Ext-Token': token },
    });
    assert.equal((await resumeRes.json()).paused, false);

    // 7. /ext/scope toggles Computer Use category cleanly, invalid payload rejected
    const badScope = await fetch(`${base}/ext/scope`, {
      method: 'POST',
      headers: { Origin: devOrigin, 'X-Agent-Continue-Ext-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ computerUseEnabled: 'yes' }),
    });
    assert.equal(badScope.status, 400);

    const disableCuRes = await fetch(`${base}/ext/scope`, {
      method: 'POST',
      headers: { Origin: devOrigin, 'X-Agent-Continue-Ext-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ computerUseEnabled: false }),
    });
    assert.equal(disableCuRes.status, 200);
    const disableCuJson = await disableCuRes.json();
    assert.equal(disableCuJson.capabilities.computerUseEnabled, false);
    assert.equal(disableCuJson.capabilities.activeTools, 18);

    const enableCuRes = await fetch(`${base}/ext/scope`, {
      method: 'POST',
      headers: { Origin: devOrigin, 'X-Agent-Continue-Ext-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ computerUseEnabled: true }),
    });
    assert.equal((await enableCuRes.json()).capabilities.activeTools, 26);

    // 8. /ext/revoke revokes ALL paired extension origins, rotates static bearer token, and engages Kill Switch
    const secondOrigin = `chrome-extension://${CWS_EXTENSION_ID}`;
    writePairCodeFile(dataDir, 'pair-second-origin-987654', clock);
    const secondPair = await (await fetch(`${base}/ext/pair`, {
      method: 'POST',
      headers: { Origin: secondOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairCode: 'pair-second-origin-987654' }),
    })).json();
    assert.equal(secondPair.ok, true);
    const oldStaticBearer = bridge.oauth.getStaticBearerToken();

    const revokeRes = await fetch(`${base}/ext/revoke`, {
      method: 'POST',
      headers: { Origin: devOrigin, 'X-Agent-Continue-Ext-Token': token },
    });
    assert.equal(revokeRes.status, 200);
    const revokeJson = await revokeRes.json();
    assert.equal(revokeJson.revoked, true);
    assert.equal(revokeJson.paused, true);
    assert.equal(revokeJson.revokedAll, true);
    assert.notEqual(bridge.oauth.getStaticBearerToken(), oldStaticBearer, 'Static bearer token must rotate on revoke');

    const afterRevokeStatus = await fetch(`${base}/ext/status`, {
      headers: { Origin: devOrigin, 'X-Agent-Continue-Ext-Token': token },
    });
    assert.equal(afterRevokeStatus.status, 403);
    const afterRevokeSecond = await fetch(`${base}/ext/status`, {
      headers: { Origin: secondOrigin, 'X-Agent-Continue-Ext-Token': secondPair.token },
    });
    assert.equal(afterRevokeSecond.status, 403, 'Secondary paired origin must also be revoked');

    // Old static bearer remains 401 even after resuming
    await bridge.security.setPaused(false);
    const oldBearerMcp = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${oldStaticBearer}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list' }),
    });
    assert.equal(oldBearerMcp.status, 401);
  } finally {
    await bridge.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('Auto tunnel creation classifies keys, discovers org IDs, auto-creates for Admin keys, and handles fallback cleanly', async () => {
  assert.equal(classifyOpenAIKey('sk-admin-123'), 'admin');
  assert.equal(classifyOpenAIKey('sk-proj-456'), 'project');
  assert.equal(classifyOpenAIKey('sk-legacy'), 'other');

  // resolveShortPathIfSpaced shortens spaced directory prefix while preserving windows-full-mcp.mjs literal leaf name
  let capturedCmd = '';
  const shortened = resolveShortPathIfSpaced(
    'C:\\Users\\First Last\\AppData\\Local\\AgentContinueBridge\\app\\native\\desktop-commander\\windows-full-mcp.mjs',
    'win32',
    (_exe, args) => {
      capturedCmd = String(args?.[2] || '');
      return { status: 0, stdout: 'C:\\Users\\FIRSTL~1\\AppData\\Local\\AgentContinueBridge\\app\\native\\DESKTO~1\r\n', stderr: '' };
    },
  );
  assert.ok(!capturedCmd.includes('windows-full-mcp.mjs'), '8.3 lookup must target directory only');
  assert.ok(shortened.endsWith('/windows-full-mcp.mjs'), `Must preserve literal filename: ${shortened}`);

  // discoverOrganizationId prefers owner org in /v1/me, then falls back to /v1/organization/projects
  const ownerOrg = await discoverOrganizationId({
    apiKey: 'sk-admin-fake',
    fetch: async url => {
      if (url.endsWith('/v1/me')) {
        return new Response(JSON.stringify({
          orgs: { data: [{ id: 'org-reader', role: 'reader' }, { id: 'org-owner99', role: 'owner' }] },
        }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    },
  });
  assert.equal(ownerOrg, 'org-owner99');

  const fallbackOrg = await discoverOrganizationId({
    apiKey: 'sk-admin-fake',
    fetch: async url => {
      if (url.endsWith('/v1/me')) return new Response('{}', { status: 403 });
      if (url.includes('/v1/organization/projects')) {
        return new Response(JSON.stringify({ data: [{ id: 'proj_1', organization_id: 'org_projfallback' }] }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    },
  });
  assert.equal(fallbackOrg, 'org_projfallback');

  const dataDir = makeTempDir('ac-auto-tun-data-');
  fs.writeFileSync(path.join(dataDir, 'bridge-config.json'), JSON.stringify({fullAccess:true}));
  const profileDir = makeTempDir('ac-auto-tun-prof-');
  const fakeBin = path.join(dataDir, 'bin', process.platform === 'win32' ? 'tunnel-client.exe' : 'tunnel-client');
  fs.mkdirSync(path.dirname(fakeBin), { recursive: true });
  fs.writeFileSync(fakeBin, 'stub', 'utf8');
  const { spawnSync: realSpawnSync } = await import('node:child_process');

  const spawnedCalls = [];
  let doctorAuthFail = false;
  const mockSpawnSync = (exe, args, opts) => {
    if (exe === fakeBin) {
      spawnedCalls.push({ args, envHasKey: Boolean(opts?.env?.CONTROL_PLANE_API_KEY) });
      if (args[0] === '--version') return { status: 0, stdout: 'tunnel-client v0.0.22\n', stderr: '' };
      if (args[0] === 'admin' && args[1] === 'tunnels' && args[2] === 'create') {
        assert.ok(args.includes('--organization-id'));
        assert.ok(args.includes('org-autocreated'));
        assert.equal(args.some(a => a.includes('sk-admin-fake-secret')), false, 'Plaintext admin key must never appear in CLI args');
        return { status: 0, stdout: JSON.stringify({ id: 'tunnel_auto_987654' }), stderr: '' };
      }
      if (args[0] === 'admin' && args[1] === 'tunnels' && args[2] === 'get') {
        if (args[3] === 'tunnel_gone_404') {
          return { status: 1, stdout: JSON.stringify({ error: { status_code: 404, code: 'tunnel_not_found' } }), stderr: '' };
        }
        return { status: 0, stdout: JSON.stringify({ id: args[3], name: 'Agent Continue' }), stderr: '' };
      }
      if (args[0] === 'doctor') {
        if (doctorAuthFail) {
          return {
            status: 1,
            stdout: JSON.stringify({ checks: [{ id: 'control_plane_auth', status: 'FAIL' }] }),
            stderr: '403 permission denied',
          };
        }
        return {
          status: 0,
          stdout: JSON.stringify({ checks: [{ id: 'config_source', status: 'PASS' }, { id: 'tunnel_id', status: 'PASS' }] }),
          stderr: '',
        };
      }
    }
    return realSpawnSync(exe, args, opts);
  };

  try {
    // 1. Project key without existing tunnel requests tunnelId
    const needTid = await runOneClickSetupAndHeal({
      dataDir,
      profileDir,
      profile: 'auto-test',
      apiKey: 'sk-proj-synthetic-key',
      allowDownload: false,
      skipPersistence: true,
      spawnSync: mockSpawnSync,
    });
    assert.equal(needTid.ok, false);
    assert.equal(needTid.needsInput, true);
    assert.deepEqual(needTid.needs, ['tunnelId']);

    // 2. Admin key auto-creates tunnel & configures everything without tunnelId!
    const stateDir = path.join(dataDir, 'synthetic-state');
    fs.mkdirSync(path.join(stateDir, 'health'), {recursive:true});
    fs.writeFileSync(path.join(stateDir, 'health', 'auto-test.url'), 'http://127.0.0.1:18888');
    const adminRes = await runOneClickSetupAndHeal({
      stateDir,
      inspectProcesses: () => ({ok:true, entries:[]}),
      dataDir,
      profileDir,
      profile: 'auto-test',
      apiKey: 'sk-admin-fake-secret',
      allowDownload: false,
      skipPersistence: true,
      createPollTimeoutMs: 50,
      createPollIntervalMs: 1,
      spawnSync: mockSpawnSync,
      fetch: async url => {
        if (url === 'http://127.0.0.1:18888/readyz') return new Response('{}', {status:200});
        if (String(url).endsWith('/v1/me')) {
          return new Response(JSON.stringify({ orgs: { data: [{ id: 'org-autocreated', role: 'owner' }] } }), { status: 200 });
        }
        return new Response('{}', { status: 404 });
      },
    });
    assert.equal(adminRes.ok, true, JSON.stringify(adminRes));
    assert.equal(adminRes.tunnelReady, true);
    assert.equal(adminRes.tunnelId, 'tunnel_auto_987654');
    assert.equal(adminRes.steps.find(s => s.id === 'tunnel')?.status, 'fixed');
    assert.ok(!JSON.stringify(adminRes).includes('sk-admin-fake-secret'));
    assert.equal(fs.existsSync(path.join(dataDir, 'secrets', 'openai-admin-key.txt')), false, 'Plaintext openai-admin-key.txt must not persist after tunnel creation');

    // 3. Profile tunnel returning 404 is treated as missing (re-triggers auto/input)
    const gone = await ensureTunnelForKey({
      dataDir,
      tunnelClientPath: fakeBin,
      existingTunnelId: 'tunnel_gone_404',
      apiKey: 'sk-proj-synthetic-key',
      spawnSync: mockSpawnSync,
    });
    assert.equal(gone.ok, false);
    assert.equal(gone.needsTunnelId, true);

    // 4. Doctor auth failure after admin-key creation returns clear action_needed asking for runtime project key
    doctorAuthFail = true;
    const authNeeded = await runOneClickSetupAndHeal({
      dataDir,
      profileDir,
      profile: 'auto-auth-fallback',
      apiKey: 'sk-admin-fake-secret',
      allowDownload: false,
      skipPersistence: true,
      createPollTimeoutMs: 50,
      createPollIntervalMs: 1,
      spawnSync: mockSpawnSync,
      fetch: async url => {
        if (String(url).endsWith('/v1/me')) {
          return new Response(JSON.stringify({ orgs: { data: [{ id: 'org-autocreated', role: 'owner' }] } }), { status: 200 });
        }
        return new Response('{}', { status: 404 });
      },
    });
    assert.equal(authNeeded.ok, false);
    assert.equal(authNeeded.needsInput, true);
    assert.deepEqual(authNeeded.needs, ['apiKey']);
    assert.equal(authNeeded.tunnelId, 'tunnel_auto_987654');
    assert.equal(authNeeded.steps.find(s => s.id === 'doctor')?.status, 'action_needed');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('Bridge /ext/public-endpoint and /ext/reveal-secrets enforce Origin/Token allowlist, audit logging, and fail-closed revoke', async () => {
  const dataDir = makeTempDir('ac-ext-pe-data-');
  const profileDir = makeTempDir('ac-ext-pe-prof-');
  let disableCalls = 0;
  let clock = 1_700_000_000_000;
  const bridge = createStreamableHttpBridge({
    dataDir,
    profileDir,
    port: 0,
    now: () => clock,
    onPublicEndpoint: async req => ({
      enabled: true,
      provider: req.provider,
      hostname: req.hostname || '',
      state: 'running',
      url: req.provider === 'cloudflare-worker' ? (req.relayUrl || 'https://worker.example.dev') : 'https://gemini-bridge.trycloudflare.com',
      mcpUrl: `${req.provider === 'cloudflare-worker' ? (req.relayUrl || 'https://worker.example.dev') : 'https://gemini-bridge.trycloudflare.com'}/mcp`,
      stable: req.provider !== 'cloudflare-quick',
      error: '',
      backup: req.backupProvider
        ? {
            enabled: true,
            provider: req.backupProvider,
            mode: req.backupProvider === 'cloudflare-quick' ? 'auto-failover' : 'dual-active',
            state: req.backupProvider === 'cloudflare-quick' ? 'running' : 'running',
            activeFailover: req.backupProvider === 'cloudflare-quick',
            url: 'https://standby-backup.trycloudflare.com',
            mcpUrl: 'https://standby-backup.trycloudflare.com/mcp',
            stable: req.backupProvider !== 'cloudflare-quick',
            error: '',
          }
        : undefined,
    }),
    onDisablePublicEndpoint: async ({ clearSecrets }) => {
      disableCalls += 1;
      assert.equal(clearSecrets, true);
      return {
        enabled: false,
        provider: 'cloudflare-quick',
        hostname: '',
        state: 'stopped',
        url: '',
        mcpUrl: '',
        stable: false,
        error: '',
      };
    },
  });
  const { port } = await bridge.start();
  const base = `http://127.0.0.1:${port}`;
  const devOrigin = `chrome-extension://${DEV_EXTENSION_ID}`;
  try {
    writePairCodeFile(dataDir, 'pair-public-endpoint-test-1234', clock);
    const pairJson = await (await fetch(`${base}/ext/pair`, {
      method: 'POST',
      headers: { Origin: devOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairCode: 'pair-public-endpoint-test-1234' }),
    })).json();
    const token = pairJson.token;
    assert.ok(token);

    // /ext/status hides secrets while exposing publicEndpoint + localMcpUrl + assistants
    const initStatus = await (await fetch(`${base}/ext/status`, {
      headers: { Origin: devOrigin, 'X-Agent-Continue-Ext-Token': token },
    })).json();
    assert.equal(initStatus.publicEndpoint.enabled, false);
    assert.equal(initStatus.operatorPin, undefined);
    assert.equal(initStatus.staticBearerToken, undefined);
    assert.equal(initStatus.localMcpUrl, `${base}/mcp`);
    assert.ok(initStatus.assistants?.gemini && initStatus.assistants?.claude && initStatus.assistants?.customMcp);

    // Non-allowlisted origin or missing token rejected 403
    const badOrigin = await fetch(`${base}/ext/public-endpoint`, {
      method: 'POST',
      headers: { Origin: 'https://gemini.google.com', 'X-Agent-Continue-Ext-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true, provider: 'cloudflare-quick' }),
    });
    assert.equal(badOrigin.status, 403);

    const badProvider = await fetch(`${base}/ext/public-endpoint`, {
      method: 'POST',
      headers: { Origin: devOrigin, 'X-Agent-Continue-Ext-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true, provider: 'bogus-provider' }),
    });
    assert.equal(badProvider.status, 400);

    const sameBackup = await fetch(`${base}/ext/public-endpoint`, {
      method: 'POST',
      headers: { Origin: devOrigin, 'X-Agent-Continue-Ext-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true, provider: 'cloudflare-quick', backupProvider: 'cloudflare-quick' }),
    });
    assert.equal(sameBackup.status, 400);
    assert.equal((await sameBackup.json()).code, 'backup_provider_matches_primary');

    // Enable public endpoint with backup & confirm setTunnelInfo does not overwrite publicEndpoint url and /readyz surfaces backupMcpUrl
    const enableRes = await fetch(`${base}/ext/public-endpoint`, {
      method: 'POST',
      headers: { Origin: devOrigin, 'X-Agent-Continue-Ext-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        provider: 'cloudflare-worker',
        relayUrl: 'https://worker.example.dev',
        relaySecret: 'secret_value_minimum_32_characters_long',
        backupProvider: 'cloudflare-quick',
      }),
    });
    assert.equal(enableRes.status, 200);
    const enableJson = await enableRes.json();
    assert.equal(enableJson.publicEndpoint.mcpUrl, 'https://worker.example.dev/mcp');
    assert.equal(enableJson.publicEndpoint.backup.provider, 'cloudflare-quick');
    assert.equal(enableJson.publicEndpoint.backup.mcpUrl, 'https://standby-backup.trycloudflare.com/mcp');
    bridge.setTunnelInfo({ mode: 'openai', baseUrl: 'https://openai-must-not-override.example' });
    const readyJson = await (await fetch(`${base}/readyz`)).json();
    assert.equal(readyJson.mcpUrl, 'https://worker.example.dev/mcp');
    assert.equal(readyJson.backupMcpUrl, 'https://standby-backup.trycloudflare.com/mcp');

    // /ext/reveal-secrets returns secrets with Cache-Control: no-store and logs audit event
    const revealRes = await fetch(`${base}/ext/reveal-secrets`, {
      method: 'POST',
      headers: { Origin: devOrigin, 'X-Agent-Continue-Ext-Token': token },
    });
    assert.equal(revealRes.status, 200);
    assert.equal(revealRes.headers.get('cache-control'), 'no-store');
    const revealJson = await revealRes.json();
    assert.equal(revealJson.operatorPin, bridge.oauth.getOperatorPin());
    assert.equal(revealJson.staticBearerToken, bridge.oauth.getStaticBearerToken());
    assert.ok(bridge.security.getRecentAudit(20).some(e => e.tool === 'reveal_secrets' && e.outcome === 'ok'));

    // /ext/revoke disables public endpoint cleanly with clearSecrets: true
    const revokeRes = await fetch(`${base}/ext/revoke`, {
      method: 'POST',
      headers: { Origin: devOrigin, 'X-Agent-Continue-Ext-Token': token },
    });
    assert.equal(revokeRes.status, 200);
    const revokeJson = await revokeRes.json();
    assert.equal(revokeJson.publicEndpoint.enabled, false);
    assert.equal(disableCalls, 1);
  } finally {
    await bridge.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('v5.0.0 Bridge hardening: bridge-events ring buffer & redaction, /ui Origin+CSP+DOM, /api/open-pairing, /ext/logs, and Kill Switch 423 + onPauseChanged', async () => {
  const dataDir = makeTempDir('ac-v5-bridge-');
  const profileDir = makeTempDir('ac-v5-prof-');
  const devOrigin = `chrome-extension://${DEV_EXTENSION_ID}`;
  let clock = 1_750_000_000_000;
  const pauseTransitions = [];
  const eventLog = createBridgeEventLog({ dataDir, maxEntries: 5, now: () => clock });

  // 1. bridge-events ring buffer & secret redaction
  for (let i = 0; i < 7; i++) {
    clock += 1000;
    eventLog.record({
      level: 'info',
      category: 'heal',
      code: `evt.${i}`,
      message: `Checking bearer abc_token_secret_value_${i} and sk-proj-secretValue123456789 AC_PAIR=pairSecretAcPair9988`,
      detail: `pairCode=pairSecretValue1234567890abcd pin=8421-9930-5512 bare=ABCD-EF23-4567`,
    });
  }
  const recent5 = eventLog.getRecent(10);
  assert.equal(recent5.length, 5, 'ring buffer caps at maxEntries=5');
  assert.equal(recent5[0].code, 'evt.2');
  assert.equal(recent5[4].code, 'evt.6');
  const rawJsonl = fs.readFileSync(eventLog.logPath, 'utf8');
  assert.ok(!rawJsonl.includes('sk-proj-secretValue'));
  assert.ok(!rawJsonl.includes('pairSecretAcPair9988'));
  assert.ok(!rawJsonl.includes('pairSecretValue1234567890abcd'));
  assert.ok(!rawJsonl.includes('8421-9930-5512'));
  assert.ok(!rawJsonl.includes('ABCD-EF23-4567'));
  assert.ok(!rawJsonl.includes('abc_token_secret_value'));

  // 2. writePairCodeFile backward compatibility & clamped ttlMs
  const shortPairFile = writePairCodeFile(dataDir, 'custom-ttl-pair-code-12345678', { nowMs: clock, ttlMs: 180_000 });
  const parsedPair = JSON.parse(fs.readFileSync(shortPairFile, 'utf8'));
  assert.equal(parsedPair.ttlMs, 180_000);
  assert.equal(parsedPair.createdAt, clock);

  const bridge = createStreamableHttpBridge({
    dataDir,
    port: 0,
    tunnelMode: 'openai',
    openaiProfile: 'private-research',
    profileDir,
    now: () => clock,
    eventLog,
    getTunnelHealth: () => ({ ready: true, healthy: true, mode: 'openai', status: 200 }),
    getFleetStatus: () => ({ totalProfiles: 2, healthyProfiles: 1, managedChildren: 1, profiles: [{ alias: 'private-research', healthy: true }] }),
    onRunOneClick: async () => ({ ok: true, tunnelReady: true, mcpTools: 26, steps: [] }),
    onPublicEndpoint: async () => ({ enabled: true, provider: 'cloudflare-quick', state: 'running', mcpUrl: 'https://demo.trycloudflare.com/mcp' }),
    onDisablePublicEndpoint: async () => ({ enabled: false, provider: 'cloudflare-quick', state: 'stopped' }),
    onPauseChanged: async paused => { pauseTransitions.push(paused); },
  });

  try {
    const { port } = await bridge.start();
    const base = `http://127.0.0.1:${port}`;

    // 3. Same-port Origin enforcement & CSPRNG nonce CSP on /, /ui, /api/*
    const crossPortRes = await fetch(`${base}/ui`, { headers: { Origin: 'http://127.0.0.1:9999' } });
    assert.equal(crossPortRes.status, 403);
    assert.equal(crossPortRes.headers.get('access-control-allow-origin'), null);

    const badOriginOpt = await fetch(`${base}/api/status`, { method: 'OPTIONS', headers: { Origin: 'http://localhost:8080' } });
    assert.equal(badOriginOpt.status, 403);
    assert.equal(badOriginOpt.headers.get('access-control-allow-origin'), null);

    const uiRes = await fetch(`${base}/ui`, { headers: { Origin: base } });
    assert.equal(uiRes.status, 200);
    assert.equal(uiRes.headers.get('access-control-allow-origin'), null, '/ui must never emit ACAO CORS headers');
    const csp = uiRes.headers.get('content-security-policy') || '';
    const nonceMatch = /script-src 'nonce-([A-Za-z0-9+/=]+)'/.exec(csp);
    assert.ok(nonceMatch, `Missing CSPRNG script-src nonce in CSP: ${csp}`);
    const uiHtml = await uiRes.text();
    assert.ok(uiHtml.includes(`<script nonce="${nonceMatch[1]}">`), 'inline script must match response CSP nonce');
    assert.ok(uiHtml.includes('id="sysLogPre"'), '/ui must render sysLogPre container');
    assert.ok(uiHtml.includes('studio-shell') && uiHtml.includes('cap-canvas') && uiHtml.includes('data-bridge-accent'), '/ui must render Studio rail, capability ASCII canvas banners, and accent swatches');
    assert.equal(/\.innerHTML\s*=/.test(uiHtml), false, '/ui script must not assign .innerHTML');
    const uiScriptMatch = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(uiHtml);
    assert.ok(uiScriptMatch, 'missing inline <script> in /ui');
    new vm.Script(uiScriptMatch[1]);
    const authHeadersRes = await fetch(`${base}/oauth/authorize`);
    assert.ok((authHeadersRes.headers.get('content-security-policy') || '').includes("frame-ancestors 'none'"), '/oauth/authorize must enforce CSP frame-ancestors none');
    assert.equal(authHeadersRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(authHeadersRes.headers.get('x-content-type-options'), 'nosniff');

    // Seed install.log & daemon.log containing sensitive tokens to test sanitization & filtering
    fs.writeFileSync(path.join(dataDir, 'install.log'), '2026-12-09T01:00:00Z [ERROR] Failed Authorization: Bearer secret_leak_token_999\n', 'utf8');
    fs.writeFileSync(path.join(dataDir, 'daemon.log'), '2026-12-09T01:00:05Z [WARN] Retry with sk-admin-secret1234567890 key blocked\n', 'utf8');
    eventLog.record({ level: 'warn', category: 'heal', code: 'heal.retry', message: 'Synthetic warn event' });
    eventLog.record({ level: 'error', category: 'security', code: 'sec.alert', message: 'Synthetic error event' });

    // 4. POST /api/open-pairing generates 3-min pair code cleanly & pairs extension
    const localToken = fs.readFileSync(path.join(dataDir, 'local-control-token.txt'), 'utf8').trim();
    const openPairRes = await fetch(`${base}/api/open-pairing`, {
      method: 'POST',
      headers: { Origin: base, 'X-Bridge-Local-Token': localToken },
    });
    assert.equal(openPairRes.status, 200);
    const openPairJson = await openPairRes.json();
    assert.equal(openPairJson.ok, true);
    assert.equal(openPairJson.expiresInSec, 180);
    assert.ok(typeof openPairJson.pairCode === 'string' && openPairJson.pairCode.length >= 24);
    assert.ok(!JSON.stringify(eventLog.getRecent(10)).includes(openPairJson.pairCode), 'pairCode must never appear in event log');

    const pairRes = await fetch(`${base}/ext/pair`, {
      method: 'POST',
      headers: { Origin: devOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairCode: openPairJson.pairCode }),
    });
    assert.equal(pairRes.status, 200);
    const extToken = (await pairRes.json()).token;

    // 5. GET /ext/logs & GET /api/logs (including runtime, summary, installLog, daemonLog, level & category filtering)
    const extLogs = await (await fetch(`${base}/ext/logs?limit=10`, {
      headers: { Origin: devOrigin, 'X-Agent-Continue-Ext-Token': extToken },
    })).json();
    assert.equal(extLogs.ok, true);
    assert.equal(extLogs.version, '6.4.0');
    assert.equal(extLogs.tunnelHealth.ready, true);
    assert.equal(extLogs.fleet.totalProfiles, 2);
    assert.ok(Array.isArray(extLogs.events) && extLogs.events.length <= 10);
    assert.ok(extLogs.runtime && typeof extLogs.runtime.pid === 'number' && extLogs.runtime.logFiles?.install?.exists === true);
    assert.ok(extLogs.summary && extLogs.summary.errorCount >= 1 && extLogs.summary.warnCount >= 1);
    assert.ok(extLogs.installLog.some(l => l.includes('[REDACTED]') && !l.includes('secret_leak_token_999')));
    assert.ok(extLogs.daemonLog.some(l => l.includes('[REDACTED]') && !l.includes('sk-admin-secret1234567890')));

    const filteredLogs = await (await fetch(`${base}/ext/logs?level=error&category=security`, {
      headers: { Origin: devOrigin, 'X-Agent-Continue-Ext-Token': extToken },
    })).json();
    assert.ok(filteredLogs.events.length >= 1 && filteredLogs.events.every(ev => ev.level === 'error' && ev.category === 'security'));

    const apiLogs = await (await fetch(`${base}/api/logs?limit=10`, {
      headers: { Origin: base, 'X-Bridge-Local-Token': localToken },
    })).json();
    assert.equal(apiLogs.ok, true);
    assert.equal(apiLogs.version, '6.4.0');
    assert.ok(Array.isArray(apiLogs.daemonLog) && apiLogs.daemonLog.length >= 1);

    // 6. Pause triggers onPauseChanged(true) & Kill Switch enforces HTTP 423 on one-click, repair, and public-endpoint
    const pauseRes = await fetch(`${base}/ext/pause`, {
      method: 'POST',
      headers: { Origin: devOrigin, 'X-Agent-Continue-Ext-Token': extToken },
    });
    assert.equal(pauseRes.status, 200);
    assert.deepEqual(pauseTransitions, [true]);

    const ocPaused = await fetch(`${base}/ext/one-click`, {
      method: 'POST',
      headers: { Origin: devOrigin, 'X-Agent-Continue-Ext-Token': extToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(ocPaused.status, 423);
    assert.equal((await ocPaused.json()).error, 'bridge_paused');

    const repairPaused = await fetch(`${base}/ext/repair`, {
      method: 'POST',
      headers: { Origin: devOrigin, 'X-Agent-Continue-Ext-Token': extToken },
    });
    assert.equal(repairPaused.status, 423);

    const pePaused = await fetch(`${base}/ext/public-endpoint`, {
      method: 'POST',
      headers: { Origin: devOrigin, 'X-Agent-Continue-Ext-Token': extToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true, provider: 'cloudflare-quick' }),
    });
    assert.equal(pePaused.status, 423);

    // 7. Resume triggers onPauseChanged(false); /api/revoke-all triggers onPauseChanged(true)
    const resumeRes = await fetch(`${base}/api/resume`, {
      method: 'POST',
      headers: { Origin: base, 'X-Bridge-Local-Token': localToken },
    });
    assert.equal(resumeRes.status, 200);
    assert.deepEqual(pauseTransitions, [true, false]);

    const revokeAllRes = await fetch(`${base}/api/revoke-all`, {
      method: 'POST',
      headers: { Origin: base, 'X-Bridge-Local-Token': localToken },
    });
    assert.equal(revokeAllRes.status, 200);
    assert.deepEqual(pauseTransitions, [true, false, true]);

    // 8. Firefox moz-extension://<uuid> pairing lifecycle (fail-closed when unpaired -> pair -> authenticated -> revoked)
    const mozOrigin = 'moz-extension://12345678-1234-4234-8234-1234567890ab';
    const mozStatusBefore = await fetch(`${base}/ext/status`, { headers: { Origin: mozOrigin } });
    assert.equal(mozStatusBefore.status, 403, 'unpaired moz-extension must be rejected from /ext/status');

    const mozHello = await fetch(`${base}/ext/hello`, { headers: { Origin: mozOrigin } });
    assert.equal(mozHello.status, 200);
    assert.equal(mozHello.headers.get('access-control-allow-origin'), mozOrigin);

    const mozOpenPairRes = await fetch(`${base}/api/open-pairing`, {
      method: 'POST',
      headers: { Origin: base, 'X-Bridge-Local-Token': localToken },
    });
    const { pairCode: mozCode } = await mozOpenPairRes.json();

    const mozWrongPair = await fetch(`${base}/ext/pair`, {
      method: 'POST',
      headers: { Origin: mozOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairCode: 'wrong-code-value-0000' }),
    });
    assert.equal(mozWrongPair.status, 403);

    const mozPairOk = await fetch(`${base}/ext/pair`, {
      method: 'POST',
      headers: { Origin: mozOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairCode: mozCode }),
    });
    assert.equal(mozPairOk.status, 200);
    const { token: mozToken } = await mozPairOk.json();
    assert.ok(mozToken);

    const mozStatusAfter = await fetch(`${base}/ext/status`, {
      headers: { Origin: mozOrigin, 'X-Agent-Continue-Ext-Token': mozToken },
    });
    assert.equal(mozStatusAfter.status, 200);

    const mozLogsAfter = await fetch(`${base}/ext/logs?limit=5`, {
      headers: { Origin: mozOrigin, 'X-Agent-Continue-Ext-Token': mozToken },
    });
    assert.equal(mozLogsAfter.status, 200);

    const mozRevoke = await fetch(`${base}/ext/revoke`, {
      method: 'POST',
      headers: { Origin: mozOrigin, 'X-Agent-Continue-Ext-Token': mozToken },
    });
    assert.equal(mozRevoke.status, 200);

    const mozAfterRevoke = await fetch(`${base}/ext/status`, {
      headers: { Origin: mozOrigin, 'X-Agent-Continue-Ext-Token': mozToken },
    });
    assert.equal(mozAfterRevoke.status, 403, 'revoked moz-extension origin & token must be rejected immediately');
  } finally {
    await bridge.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('v5.4.0 bridge falls back past occupied port, discovers live port via bridge-origin.mjs, and isolates unpacked Chrome origins', async () => {
  const http = await import('node:http');
  const { discoverBridgeOrigin, getDeclaredBridgeHostPattern, getSupportedBridgePorts, originForPort } = await import('../bridge-origin.mjs');
  const dummyServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ app: 'other-local-service' }));
  });
  await new Promise(resolve => dummyServer.listen(0, '127.0.0.1', resolve));
  const occupiedPort = dummyServer.address().port;

  const dataDir = makeTempDir('ac-port-fallback-');
  const profileDir = makeTempDir('ac-port-prof-');
  const bridge = createStreamableHttpBridge({
    dataDir,
    profileDir,
    port: occupiedPort,
    onRunOneClick: async () => ({ ok: true, mcpTools: 26, tunnelReady: true, steps: [] }),
  });

  try {
    const started = await bridge.start();
    assert.ok(started.port > occupiedPort && started.port <= occupiedPort + 10, `Expected fallback port > ${occupiedPort}, got ${started.port}`);
    const fallbackBase = `http://127.0.0.1:${started.port}`;

    const readyz = await (await fetch(`${fallbackBase}/readyz`)).json();
    assert.equal(readyz.ok, true);
    assert.equal(readyz.port, started.port);

    // 1. Keyless unpacked chrome-extension origin A pairs; unrelated unpacked origin B cannot reuse token
    const unpackedA = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
    const unpackedB = 'chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba';
    const localToken = fs.readFileSync(path.join(dataDir, 'local-control-token.txt'), 'utf8').trim();

    assert.equal((await fetch(`${fallbackBase}/ext/status`, { headers: { Origin: unpackedA } })).status, 403);
    const helloA = await fetch(`${fallbackBase}/ext/hello`, { headers: { Origin: unpackedA } });
    assert.equal(helloA.status, 200);
    const helloBody = await helloA.json();
    assert.equal(helloBody.version, '6.4.0');
    assert.equal(helloBody.port, started.port);

    const { pairCode } = await (await fetch(`${fallbackBase}/api/open-pairing`, {
      method: 'POST',
      headers: { Origin: fallbackBase, 'X-Bridge-Local-Token': localToken },
    })).json();
    const pairA = await (await fetch(`${fallbackBase}/ext/pair`, {
      method: 'POST',
      headers: { Origin: unpackedA, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairCode }),
    })).json();
    assert.equal(pairA.ok, true);

    assert.equal((await fetch(`${fallbackBase}/ext/status`, {
      headers: { Origin: unpackedA, 'X-Agent-Continue-Ext-Token': pairA.token },
    })).status, 200);
    assert.equal((await fetch(`${fallbackBase}/ext/status`, {
      headers: { Origin: unpackedB, 'X-Agent-Continue-Ext-Token': pairA.token },
    })).status, 403, 'origin-bound unpacked token must not work from a different unpacked extension origin');

    // 2. bridge-origin.mjs respects pinned, enumerated 39140..39150 (CWS Pure), and portless manifests, discovering 39141 over non-bridge 39140
    const { getDeclaredBridgeHostPatterns } = await import('../bridge-origin.mjs');
    assert.equal(getDeclaredBridgeHostPattern({ optional_host_permissions: ['http://127.0.0.1:39140/*'] }), 'http://127.0.0.1:39140/*');
    assert.deepEqual(getSupportedBridgePorts({ optional_host_permissions: ['http://127.0.0.1:39140/*'] }), [39140]);
    const cwsPureRangeManifest = {
      optional_host_permissions: Array.from({ length: 11 }, (_, idx) => `http://127.0.0.1:${39140 + idx}/*`),
    };
    assert.equal(getDeclaredBridgeHostPatterns(cwsPureRangeManifest).length, 11);
    assert.equal(getSupportedBridgePorts(cwsPureRangeManifest).length, 11);
    assert.equal(getSupportedBridgePorts(cwsPureRangeManifest).includes(39150), true);
    const portlessManifest = { optional_host_permissions: [['http:', '', '127.0.0.1', '*'].join('/')] };
    assert.equal(getSupportedBridgePorts(portlessManifest).length, 11);

    const memStore = {};
    const probedUrls = [];
    const disc = await discoverBridgeOrigin({
      manifest: portlessManifest,
      storage: { get: async () => ({ ...memStore }), set: async patch => Object.assign(memStore, patch) },
      fetchImpl: async url => {
        probedUrls.push(url);
        if (url.includes(':39140/')) {
          return new Response(JSON.stringify({ app: 'workbuddy-occupied', ok: true }), { status: 200 });
        }
        if (url.includes(':39141/')) {
          return new Response(JSON.stringify({ bridge: true, version: '5.4.0', paired: true, port: 39141 }), { status: 200 });
        }
        throw new Error('ECONNREFUSED');
      },
    });
    assert.equal(disc.ok, true);
    assert.equal(disc.port, 39141);
    assert.equal(disc.origin, originForPort(39141));
    assert.equal(memStore.acBridgePort, 39141);
    assert.ok(probedUrls[0].includes(':39140/'));

    // Reject spoofed mismatched port claim even when bridge:true is returned
    const { probeBridgePort } = await import('../bridge-origin.mjs');
    const spoofed = await probeBridgePort({
      port: 39142,
      fetchImpl: async () => new Response(JSON.stringify({ bridge: true, version: '5.4.0', paired: false, port: 39149 }), { status: 200 }),
    });
    assert.equal(spoofed.ok, false);

    // 3. Pair-code lockout after 10 failed guesses destroys challenge
    const lockCode = 'valid_lockout_pair_code_0123456789';
    writePairCodeFile(dataDir, lockCode);
    for (let attempt = 0; attempt < 10; attempt++) {
      const bad = await fetch(`${fallbackBase}/ext/pair`, {
        method: 'POST',
        headers: { Origin: unpackedA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pairCode: `wrong-attempt-code-${attempt}-xxxxxxxx` }),
      });
      assert.equal(bad.status, 403);
    }
    const lockedAfter = await fetch(`${fallbackBase}/ext/pair`, {
      method: 'POST',
      headers: { Origin: unpackedA, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairCode: lockCode }),
    });
    assert.equal(lockedAfter.status, 403, 'challenge must be invalidated after 10 failed pair attempts');

    // 4. readLiveBridgePort validates PID liveness and ignores dead PIDs
    const { readLiveBridgePort } = await import('./windows-bridge-cli.mjs');
    const portJsonFile = path.join(dataDir, 'bridge-port.json');
    fs.writeFileSync(portJsonFile, JSON.stringify({ port: 39147, pid: 999999999 }), 'utf8');
    assert.equal(readLiveBridgePort(dataDir, 39140), 39140);
    fs.writeFileSync(portJsonFile, JSON.stringify({ port: started.port, pid: process.pid }), 'utf8');
    assert.equal(readLiveBridgePort(dataDir, 39140), started.port);

    // 5. Phase 6 D3: discoverBridgeOrigin({ retryOnce: true }) recovers after transient startup ECONNREFUSED
    let retryPassAttempts = 0;
    const retriedDisc = await discoverBridgeOrigin({
      manifest: { optional_host_permissions: ['http://127.0.0.1:39140/*'] },
      retryOnce: true,
      fetchImpl: async () => {
        retryPassAttempts += 1;
        if (retryPassAttempts === 1) throw new Error('ECONNREFUSED');
        return new Response(JSON.stringify({ bridge: true, version: '5.8.1', paired: true, port: 39140 }), { status: 200 });
      },
    });
    assert.equal(retriedDisc.ok, true);
    assert.equal(retriedDisc.port, 39140);
    assert.equal(retryPassAttempts, 2);

    let defaultDiscAttempts = 0;
    const defaultDisc = await discoverBridgeOrigin({
      manifest: { optional_host_permissions: ['http://127.0.0.1:39140/*'] },
      fetchImpl: async () => {
        defaultDiscAttempts += 1;
        throw new Error('ECONNREFUSED');
      },
    });
    assert.equal(defaultDisc.ok, false);
    assert.equal(defaultDiscAttempts, 1);
  } finally {
    await bridge.stop();
    await new Promise(resolve => dummyServer.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('v5.12.0: POST /ext/* reads, privileged-GET legacy CWS compat, multi-use batch pairing, and 32-origin retention', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-ext-v5120-data-'));
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-ext-v5120-prof-'));
  const bridge = createStreamableHttpBridge({
    dataDir,
    profileDir,
    port: 0,
    tunnelMode: 'local',
    fullAccess: true,
  });

  try {
    const { port, localControlToken } = await bridge.start();
    const base = `http://127.0.0.1:${port}`;
    const localHeaders = { Origin: base, 'X-Bridge-Local-Token': localControlToken };

    // 1. Multi-use batch pairing (maxUses: 3) succeeds 3 times across distinct origins, then rejects 4th and removes file
    const batchRes = await fetch(`${base}/api/open-pairing`, {
      method: 'POST',
      headers: { ...localHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxUses: 3, ttlSec: 300 }),
    });
    assert.equal(batchRes.status, 200);
    const batchJson = await batchRes.json();
    assert.equal(batchJson.maxUses, 3);
    assert.equal(batchJson.expiresInSec, 300);

    const mkOrigin = idx => {
      const a = String.fromCharCode(97 + idx);
      return `chrome-extension://${a.repeat(32)}`;
    };
    const tokens = [];
    for (let i = 0; i < 3; i++) {
      const origin = mkOrigin(i);
      const pr = await fetch(`${base}/ext/pair`, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pairCode: batchJson.pairCode }),
      });
      assert.equal(pr.status, 200);
      tokens.push({ origin, token: (await pr.json()).token });
    }
    const fourthPair = await fetch(`${base}/ext/pair`, {
      method: 'POST',
      headers: { Origin: mkOrigin(3), 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairCode: batchJson.pairCode }),
    });
    assert.equal(fourthPair.status, 403);
    assert.equal(fs.existsSync(path.join(dataDir, 'extension-pairing.json')), false);

    // 2. Pair 9 more origins (total 12) and ensure first origin token is still retained & valid
    for (let batchStart = 3; batchStart < 12; batchStart += 3) {
      const b2 = await (await fetch(`${base}/api/open-pairing`, {
        method: 'POST',
        headers: { ...localHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ maxUses: 3, ttlSec: 300 }),
      })).json();
      for (let j = 0; j < 3; j++) {
        const origin = mkOrigin(batchStart + j);
        const pr = await (await fetch(`${base}/ext/pair`, {
          method: 'POST',
          headers: { Origin: origin, 'Content-Type': 'application/json' },
          body: JSON.stringify({ pairCode: b2.pairCode }),
        })).json();
        assert.equal(pr.ok, true);
        tokens.push({ origin, token: pr.token });
      }
    }
    assert.equal(tokens.length, 12);

    // 3. POST /ext/hello, POST /ext/status, POST /ext/logs work with authentic Origin (even on oldest token #0)
    for (const ep of ['/ext/hello', '/ext/status', '/ext/logs']) {
      const postRes = await fetch(`${base}${ep}`, {
        method: 'POST',
        headers: { Origin: tokens[0].origin, 'X-Agent-Continue-Ext-Token': tokens[0].token },
      });
      assert.equal(postRes.status, 200, `POST ${ep} must succeed`);
      assert.equal(postRes.headers.get('access-control-allow-origin'), tokens[0].origin);
    }

    // 4. Legacy v5.11.1 CWS compat: Chromium host_permissions GET omits Origin (Sec-Fetch-Site: none, Sec-Fetch-Mode: cors)
    for (const ep of ['/ext/hello', '/ext/status', '/ext/logs']) {
      const privGet = await fetch(`${base}${ep}`, {
        method: 'GET',
        headers: {
          'Sec-Fetch-Site': 'none',
          'Sec-Fetch-Mode': 'cors',
          'X-Agent-Continue-Ext-Token': tokens[0].token,
        },
      });
      assert.equal(privGet.status, 200, `Privileged GET ${ep} must succeed without Origin`);
      assert.equal(privGet.headers.get('access-control-allow-origin'), null, 'Privileged GET must never reflect ACAO');
    }

    // Invalid token on privileged GET still 403; navigation/cross-site/no-sec-fetch GET still 403; /ext/pair without Origin still 403
    // Use node:http directly so Fetch's forbidden-header sanitization doesn't overwrite test Sec-Fetch-* headers.
    const rawHttpGet = (pathAndQuery, headers = {}, method = 'GET', bodyStr = null) => new Promise((resolve, reject) => {
      const req = http.request(`${base}${pathAndQuery}`, { method, headers }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', reject);
      if (bodyStr !== null) req.write(bodyStr);
      req.end();
    });
    assert.equal((await rawHttpGet('/ext/status', {
      'Sec-Fetch-Site': 'none',
      'Sec-Fetch-Mode': 'cors',
      'X-Agent-Continue-Ext-Token': 'bad-token-1234567890',
    })).status, 403);
    assert.equal((await rawHttpGet('/ext/hello', {
      'Sec-Fetch-Site': 'none',
      'Sec-Fetch-Mode': 'navigate',
    })).status, 403);
    assert.equal((await rawHttpGet('/ext/hello', {
      'Sec-Fetch-Site': 'cross-site',
      'Sec-Fetch-Mode': 'cors',
    })).status, 403);
    assert.equal((await rawHttpGet('/ext/pair', {
      'Sec-Fetch-Site': 'none',
      'Sec-Fetch-Mode': 'cors',
      'Content-Type': 'application/json',
    }, 'POST', JSON.stringify({ pairCode: 'some-pair-code-value' }))).status, 403);
  } finally {
    await bridge.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('v5.12.1: GET /api/browser-fleet enforces local auth/proxy guardrails, sanitizes paths, and /ui renders fleet + profile alias safely', async () => {
  const dataDir = makeTempDir('ac-fleet-data-');
  const profileDir = makeTempDir('ac-fleet-prof-');
  const unconfigured = createStreamableHttpBridge({
    dataDir,
    profileDir,
    port: 0,
    tunnelMode: 'local',
    fullAccess: true,
  });

  try {
    const started = await unconfigured.start();
    const base = `http://127.0.0.1:${started.port}`;
    assert.equal((await fetch(`${base}/api/browser-fleet`, { headers: { Origin: base } })).status, 403);
    const unavailable = await fetch(`${base}/api/browser-fleet`, {
      headers: { Origin: base, 'X-Bridge-Local-Token': started.localControlToken },
    });
    assert.equal(unavailable.status, 503);
    assert.equal((await unavailable.json()).error, 'browser_fleet_unavailable');
  } finally {
    await unconfigured.stop();
  }

  const configured = createStreamableHttpBridge({
    dataDir,
    profileDir,
    port: 0,
    tunnelMode: 'openai',
    fullAccess: true,
    getBrowserFleet: () => ({
      ok: true,
      dataDir: 'C:\\Users\\secret-user\\AppData\\Local\\AgentContinueBridge',
      installedBrowsersCount: 2,
      extensionDetectedCount: 1,
      pairedTokenCount: 3,
      tunnelProfilesCount: 2,
      tunnelProfiles: [
        { alias: 'private-research', tunnelId: 'tunnel_1', valid: true, hasFullMcp: true, paused: false },
        { alias: 'dot-2', tunnelId: 'tunnel_2', valid: true, hasFullMcp: true, paused: false },
      ],
      browsers: [
        {
          id: 'chrome-stable',
          family: 'chrome',
          channel: 'Stable',
          installed: true,
          executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          userDataExists: true,
          extensionDetected: true,
          extensionProfiles: ['Default:kpjgmkakklpdhjmbfahlkffgkcphebkc'],
          installGuide: 'chrome://extensions -> Developer mode -> Load unpacked',
        },
        {
          id: 'firefox-nightly',
          family: 'firefox',
          channel: 'Nightly',
          installed: true,
          executablePath: 'C:\\Program Files\\Firefox Nightly\\firefox.exe',
          userDataExists: true,
          extensionDetected: false,
          extensionProfiles: [],
          installGuide: 'about:debugging -> Load Temporary Add-on',
        },
      ],
    }),
  });

  try {
    const started = await configured.start();
    const base = `http://127.0.0.1:${started.port}`;
    const localHeaders = { Origin: base, 'X-Bridge-Local-Token': started.localControlToken };

    const proxied = await fetch(`${base}/api/browser-fleet`, {
      headers: { ...localHeaders, 'X-Forwarded-For': '203.0.113.10' },
    });
    assert.equal(proxied.status, 403);

    const fleetRes = await fetch(`${base}/api/browser-fleet`, { headers: localHeaders });
    assert.equal(fleetRes.status, 200);
    assert.equal(fleetRes.headers.get('cache-control'), 'no-store');
    const fleetJson = await fleetRes.json();
    assert.equal(fleetJson.ok, true);
    assert.equal(fleetJson.installedBrowsersCount, 2);
    assert.equal(fleetJson.extensionDetectedCount, 1);
    assert.equal(fleetJson.pairedTokenCount, 3);
    assert.equal(fleetJson.maxPairedTokens, 32);
    assert.equal(fleetJson.tunnelProfilesCount, 2);
    assert.equal(fleetJson.dataDir, undefined);
    assert.equal(fleetJson.browsers[0].executablePath, undefined);
    assert.equal(fleetJson.browsers[1].extensionDetected, false);

    const uiHtml = await (await fetch(`${base}/ui`, { headers: { Origin: base } })).text();
    for (const marker of ['V6.4.0', 'id="browserFleetCard"', 'id="pairCodeTitle"', 'id="profileAliasInput"', 'batchPairCodeTitle']) {
      assert.ok(uiHtml.includes(marker), `Missing /ui marker: ${marker}`);
    }

    const controls = {};
    const posted = [];
    const checkMessages = [];
    const doc = {
      getElementById(id) {
        return controls[id] ??= { value: '', hidden: false, disabled: false, textContent: '', addEventListener(_, fn) { this.click = fn; } };
      },
    };
    vm.runInNewContext(
      uiHtml.slice(uiHtml.indexOf('async function runBridgeCheck('), uiHtml.indexOf("document.getElementById('toggleCredBtn').addEventListener")),
      {
        document: doc,
        lang: 'en',
        t: x => x,
        renderOneClick() {},
        setFeedback(msg) { checkMessages.push(msg); },
        refresh() {},
        api: async (_, url, data) => { posted.push([url, { ...data }]); return { ok: true }; },
      },
    );
    doc.getElementById('credBox').hidden = false;
    doc.getElementById('apiKeyInput').value = 'k-empty';
    doc.getElementById('tunnelIdInput').value = 'tun-empty';
    doc.getElementById('profileAliasInput').value = '';
    await controls.saveCredBtn.click();
    assert.deepEqual(posted[0], ['/api/one-click', { tunnelId: 'tun-empty', apiKey: 'k-empty' }]);

    doc.getElementById('credBox').hidden = false;
    doc.getElementById('apiKeyInput').value = 'k-dot2';
    doc.getElementById('tunnelIdInput').value = 'tun-dot2';
    doc.getElementById('profileAliasInput').value = 'dot-2';
    await controls.saveCredBtn.click();
    assert.deepEqual(posted[1], ['/api/one-click', { tunnelId: 'tun-dot2', apiKey: 'k-dot2', profile: 'dot-2' }]);
    assert.equal(doc.getElementById('profileAliasInput').value, '');

    doc.getElementById('profileAliasInput').value = 'invalid alias with space';
    await controls.saveCredBtn.click();
    assert.equal(posted.length, 2);
    assert.equal(checkMessages.at(-1), 'invalidProfileAliasErr');
  } finally {
    await configured.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});
