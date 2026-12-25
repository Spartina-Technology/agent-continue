import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

import { createSecurityGuard, isSensitivePath } from '../bridge/mcp-security.mjs';
import { createStreamableHttpBridge } from '../bridge/streamable-http-server.mjs';
import { createTunnelClientStatusProbe } from '../bridge/windows-bridge-cli.mjs';
import { writePairCodeFile } from '../bridge/extension-pairing.mjs';
import {
  AUTO_UPDATE_CONTROL_FILENAME,
  readExtensionUpdateState,
  writeExtensionUpdateState,
} from '../bridge/auto-update.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(t, prefix = 'ac-v620-ws2-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createFakeExtDir(dir, { version = '6.1.0', flavor = 'chromium', key = 'MIIBIjAN-TEST-KEY' } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const manifest = flavor === 'firefox'
    ? {
        manifest_version: 3,
        name: 'Agent Continue',
        version,
        homepage_url: 'https://github.com/Spartina-Technology/agent-continue',
        background: { scripts: ['background.js'], type: 'module' },
        browser_specific_settings: { gecko: { id: 'agent-continue@zhentongye.dev' } },
      }
    : {
        manifest_version: 3,
        name: 'Agent Continue',
        version,
        homepage_url: 'https://github.com/Spartina-Technology/agent-continue',
        background: { service_worker: 'background.js', type: 'module' },
        key,
      };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'background.js'), `// v${version}\n`, 'utf8');
  fs.writeFileSync(path.join(dir, 'popup.html'), '<!doctype html><html><body>popup</body></html>\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'connect.html'), '<!doctype html><html><body>connect</body></html>\n', 'utf8');
  return dir;
}

function makeExtensionReleaseJson(version = '6.6.0') {
  return {
    id: 620,
    tag_name: `v${version}`,
    draft: false,
    prerelease: false,
    published_at: '2026-12-24T00:00:00Z',
    assets: [
      {
        name: 'agent-continue-windows-bridge.zip',
        browser_download_url: `https://github.com/Spartina-Technology/agent-continue/releases/download/v${version}/agent-continue-windows-bridge.zip`,
      },
      {
        name: `agent-continue-${version}.zip`,
        browser_download_url: `https://github.com/Spartina-Technology/agent-continue/releases/download/v${version}/agent-continue-${version}.zip`,
      },
      {
        name: `agent-continue-${version}-firefox.zip`,
        browser_download_url: `https://github.com/Spartina-Technology/agent-continue/releases/download/v${version}/agent-continue-${version}-firefox.zip`,
      },
      {
        name: 'SHA256SUMS',
        browser_download_url: `https://github.com/Spartina-Technology/agent-continue/releases/download/v${version}/SHA256SUMS`,
      },
    ],
  };
}

test('WS2 #1: mcp-security protects auto-update & extension-update state/target/control files + .tmp variants across paths, shell, and custom policyFilePath', t => {
  const customDataDir = makeTempDir(t, 'ac-custom-data-');
  const policyFilePath = path.join(customDataDir, 'bridge-policy.json');
  const guard = createSecurityGuard({ policyFilePath, fullAccess: true, protectSensitivePaths: true });

  const protectedNames = [
    'extension-update-target.json',
    'extension-update-target.json.tmp.1234.abcd',
    'extension-update-target.json.1234.tmp',
    'extension-update-state.json',
    'extension-update-state.json.tmp.99.ff',
    'auto-update-control.json',
    'auto-update-control.json.tmp.42.ab',
    'auto-update-state.json',
    'auto-update-state.json.tmp.88.cd',
  ];

  for (const name of protectedNames) {
    const customPath = path.join(customDataDir, name);
    assert.equal(isSensitivePath(customPath, { policyFilePath }), true, `sibling check must protect ${name}`);
    assert.equal(isSensitivePath(customPath), true, `pattern check must protect ${name}`);

    const readEval = guard.evaluateToolCall({ toolName: 'read_file', args: { path: customPath } });
    assert.equal(readEval.allowed, false);
    assert.equal(readEval.code, 'sensitive_path_blocked');

    const writeEval = guard.evaluateToolCall({ toolName: 'write_file', args: { path: customPath } });
    assert.equal(writeEval.allowed, false);
    assert.equal(writeEval.code, 'sensitive_path_blocked');
  }

  for (const baseName of ['extension-update-target.json', 'extension-update-state.json', 'auto-update-control.json', 'auto-update-state.json']) {
    const shellEval = guard.evaluateToolCall({
      toolName: 'windows_powershell',
      args: { script: `Set-Content -Path "${path.join(customDataDir, baseName)}" -Value '{}'` },
    });
    assert.equal(shellEval.allowed, false, `shell guard must block ${baseName}`);
    assert.equal(shellEval.code, 'sensitive_shell_blocked');
  }
});

test('WS2 #2: cached tunnelClient probe avoids repeated spawnSync, fails closed on unparseable versions, and dynamic UI version parameterization works', async t => {
  const dir = makeTempDir(t, 'ac-tunnel-probe-');
  const fakeBin = path.join(dir, 'tunnel-client.exe');
  fs.writeFileSync(fakeBin, 'v0.0.20 binary bytes');

  let clock = 1_700_000_000_000;
  let parseCalls = 0;
  let reportedVer = '0.0.20';
  const probe = createTunnelClientStatusProbe({
    detectTransports: () => ({ openai: { available: true, path: fakeBin } }),
    parseVersion: () => { parseCalls += 1; return reportedVer; },
    pinnedVersion: '0.0.22',
    now: () => clock,
    ttlMs: 5 * 60 * 1000,
  });

  const first = probe();
  assert.deepEqual(first, { installed: true, version: '0.0.20', pinnedVersion: '0.0.22', outdated: true });
  assert.equal(parseCalls, 1);

  // Repeated polls within 5 min TTL hit cache (0 extra parseVersion calls)
  clock += 5000;
  assert.deepEqual(probe(), first);
  clock += 60_000;
  assert.deepEqual(probe(), first);
  assert.equal(parseCalls, 1, 'cached probe must not re-invoke spawnSync on 5s polling');

  // File size/mtime change invalidates cache immediately
  reportedVer = '0.0.22';
  fs.writeFileSync(fakeBin, 'v0.0.22 upgraded binary bytes (longer)');
  const upgraded = probe();
  assert.deepEqual(upgraded, { installed: true, version: '0.0.22', pinnedVersion: '0.0.22', outdated: false });
  assert.equal(parseCalls, 2);

  // Unparseable version fails closed (outdated: null, never false)
  clock += 6 * 60 * 1000;
  reportedVer = 'not-a-semver';
  const badVer = probe();
  assert.deepEqual(badVer, { installed: true, version: null, pinnedVersion: '0.0.22', outdated: null });
  assert.equal(parseCalls, 3);

  // Bridge status exposes officialProfile.tunnelClient, keeps detectedTransports.openai boolean, and renders dynamic options.version
  const dataDir = path.join(dir, 'bridge-data');
  const bridge = createStreamableHttpBridge({
    dataDir,
    host: '127.0.0.1',
    port: 0,
    version: '6.6.0',
    tunnelMode: 'local',
    detectTransports: () => ({
      openai: { available: true, path: fakeBin },
      tailscale: { available: false, path: null },
      cloudflared: { available: false, path: null },
    }),
    getTunnelClientStatus: () => ({ installed: true, version: '0.0.21', pinnedVersion: '0.0.22', outdated: true }),
  });
  t.after(async () => { await bridge.stop(); });
  const { port } = await bridge.start();
  const localToken = fs.readFileSync(path.join(dataDir, 'local-control-token.txt'), 'utf8').trim();

  const statusRes = await fetch(`http://127.0.0.1:${port}/api/status`, {
    headers: { 'X-Bridge-Local-Token': localToken },
  });
  assert.equal(statusRes.status, 200);
  const status = await statusRes.json();
  assert.equal(status.version, '6.6.0');
  assert.equal(typeof status.detectedTransports.openai, 'boolean');
  assert.equal(status.detectedTransports.openai, true);
  assert.deepEqual(status.officialProfile.tunnelClient, {
    installed: true,
    version: '0.0.21',
    pinnedVersion: '0.0.22',
    outdated: true,
  });
  assert.match(status.dotPrompt, /deliveryMode:\s*"background"/);
  assert.match(status.dotPrompt, /windows_powershell.*batch/i);
  assert.match(status.dotPromptZh, /deliveryMode:\s*"background"/);
  assert.match(status.dotPromptZh, /batch/);

  const uiHtml = await (await fetch(`http://127.0.0.1:${port}/ui`)).text();
  assert.ok(uiHtml.includes('LOCAL CONSOLE · V6.6.0'));
  assert.ok(uiHtml.includes('WINDOWS · V6.6.0'));
  assert.ok(uiHtml.includes('"6.6.0"'));
  assert.equal(uiHtml.includes('V6.1.0'), false, 'parameterized /ui must not retain hardcoded V6.1.0 when options.version is 6.6.0');
});

test('WS2 #3: /ext/update-status (GET read-only vs POST mutex/cooldown/423/control), /ext/extension-update/apply, /api/extension-dir, /api/update-check, and upgradeBlockers', async t => {
  const rootDir = makeTempDir(t, 'ac-http-update-');
  const dataDir = path.join(rootDir, 'bridge-data');
  const validExtDir = createFakeExtDir(path.join(rootDir, 'unpacked-ext'), { version: '6.1.0' });
  const invalidExtDir = path.join(rootDir, 'not-an-ext');
  fs.mkdirSync(invalidExtDir, { recursive: true });

  let clock = Date.parse('2026-12-24T01:00:00.000Z');
  let fetchCount = 0;
  let releaseApplyGate;
  let applyStartedResolve;
  let applyStarted = new Promise(resolve => { applyStartedResolve = resolve; });
  let applyCallArgs = null;

  const extOrigin = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const bridge = createStreamableHttpBridge({
    dataDir,
    host: '127.0.0.1',
    port: 0,
    tunnelMode: 'local',
    now: () => clock,
    allowedExtensionOrigins: [extOrigin],
    getTunnelClientStatus: () => ({ installed: true, version: '0.0.22', pinnedVersion: '0.0.22', outdated: false }),
    updateFetchImpl: async () => {
      fetchCount += 1;
      return new Response(JSON.stringify(makeExtensionReleaseJson('6.6.0')), { status: 200 });
    },
    applyExtensionUpdateToDir: async opts => {
      applyCallArgs = opts;
      applyStartedResolve();
      if (releaseApplyGate) await releaseApplyGate;
      return {
        ok: true,
        appliedVersion: '6.6.0',
        previousVersion: '6.1.0',
        reloadRequired: true,
        releaseUrl: 'https://github.com/Spartina-Technology/agent-continue/releases/tag/v6.6.0',
      };
    },
  });
  t.after(async () => { await bridge.stop(); });
  const { port } = await bridge.start();
  const base = `http://127.0.0.1:${port}`;
  const localToken = fs.readFileSync(path.join(dataDir, 'local-control-token.txt'), 'utf8').trim();

  // Pair extension
  const pairCode = 'testpaircode_0123456789abcdef_01';
  writePairCodeFile(dataDir, pairCode, { nowMs: clock, ttlMs: 180_000, maxUses: 2 });
  const pairRes = await fetch(`${base}/ext/pair`, {
    method: 'POST',
    headers: { Origin: extOrigin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairCode }),
  });
  assert.equal(pairRes.status, 200);
  const { token: extToken } = await pairRes.json();

  // 1. /api/extension-dir and /api/update-check strictly reject missing local token
  assert.equal((await fetch(`${base}/api/extension-dir`)).status, 403);
  assert.equal((await fetch(`${base}/api/extension-dir`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
  assert.equal((await fetch(`${base}/api/update-check`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 403);

  // 2. GET /ext/update-status is strictly read-only (works via privileged extension GET too, 0 network calls, no raw OS path)
  const getPrivRes = await fetch(`${base}/ext/update-status?force=true`, {
    method: 'GET',
    headers: {
      'X-Agent-Continue-Ext-Token': extToken,
      'Sec-Fetch-Site': 'none',
      'Sec-Fetch-Mode': 'cors',
    },
  });
  assert.equal(getPrivRes.status, 200);
  const getPrivBody = await getPrivRes.json();
  assert.equal(getPrivBody.ok, true);
  assert.equal(getPrivBody.extensionDirRegistered, false);
  assert.equal(getPrivBody.canAutoApply, false);
  assert.equal('targetDir' in getPrivBody, false);
  assert.equal(fetchCount, 0, 'GET /ext/update-status must never trigger network fetch');

  // 3. Control disabled respected by non-forced POST /ext/update-status, bypassed only on force: true
  fs.writeFileSync(path.join(dataDir, AUTO_UPDATE_CONTROL_FILENAME), JSON.stringify({ schemaVersion: 1, disabled: true, generation: 1 }));
  const disabledNonForce = await fetch(`${base}/ext/update-status`, {
    method: 'POST',
    headers: { Origin: extOrigin, 'X-Agent-Continue-Ext-Token': extToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ force: false }),
  });
  assert.equal(disabledNonForce.status, 200);
  assert.equal((await disabledNonForce.json()).skipped, 'disabled');
  assert.equal(fetchCount, 0);

  // Forced POST /ext/update-status fetches once and enforces 60s cooldown on immediate repeat
  const forced1 = await fetch(`${base}/ext/update-status`, {
    method: 'POST',
    headers: { Origin: extOrigin, 'X-Agent-Continue-Ext-Token': extToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ force: true }),
  });
  assert.equal(forced1.status, 200);
  const forced1Body = await forced1.json();
  assert.equal(forced1Body.extension.latestVersion, '6.6.0');
  assert.equal(fetchCount, 1);

  const forced2 = await fetch(`${base}/ext/update-status`, {
    method: 'POST',
    headers: { Origin: extOrigin, 'X-Agent-Continue-Ext-Token': extToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ force: true }),
  });
  assert.equal(forced2.status, 200);
  const forced2Body = await forced2.json();
  assert.equal(forced2Body.throttled, true);
  assert.equal(fetchCount, 1, '60s cooldown must prevent rapid forced GitHub queries');

  // 4. POST /ext/extension-update/apply returns 409 when unregistered & 400 on invalid browser
  const badBrowser = await fetch(`${base}/ext/extension-update/apply`, {
    method: 'POST',
    headers: { Origin: extOrigin, 'X-Agent-Continue-Ext-Token': extToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ browser: 'edge-invalid' }),
  });
  assert.equal(badBrowser.status, 400);

  const unregApply = await fetch(`${base}/ext/extension-update/apply`, {
    method: 'POST',
    headers: { Origin: extOrigin, 'X-Agent-Continue-Ext-Token': extToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ browser: 'chromium', version: '9.9.9', targetDir: 'C:\\evil' }),
  });
  assert.equal(unregApply.status, 409);
  assert.equal((await unregApply.json()).error, 'extension_dir_not_registered');

  // 5. Register extension dir via /api/extension-dir (reject invalid, accept valid)
  const badReg = await fetch(`${base}/api/extension-dir`, {
    method: 'POST',
    headers: { 'X-Bridge-Local-Token': localToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ targetDir: invalidExtDir }),
  });
  assert.equal(badReg.status, 400);

  const goodReg = await fetch(`${base}/api/extension-dir`, {
    method: 'POST',
    headers: { 'X-Bridge-Local-Token': localToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ targetDir: validExtDir }),
  });
  assert.equal(goodReg.status, 200);
  const goodRegBody = await goodReg.json();
  assert.equal(goodRegBody.registered, true);
  assert.equal(goodRegBody.installedVersion, '6.1.0');

  const getApiDir = await (await fetch(`${base}/api/extension-dir`, {
    headers: { 'X-Bridge-Local-Token': localToken },
  })).json();
  assert.equal(getApiDir.registered, true);
  assert.equal(getApiDir.valid, true);
  assert.ok(getApiDir.targetDir);

  // /ext/update-status shows extensionDirRegistered=true & canAutoApply=true WITHOUT leaking raw targetDir
  const extStatusAfterReg = await (await fetch(`${base}/ext/update-status`, {
    headers: { Origin: extOrigin, 'X-Agent-Continue-Ext-Token': extToken },
  })).json();
  assert.equal(extStatusAfterReg.extensionDirRegistered, true);
  assert.equal(extStatusAfterReg.canAutoApply, true);
  assert.equal(JSON.stringify(extStatusAfterReg).includes(rootDir), false);

  // 6. Single-flight lock (409 update_in_progress) + upgradeBlockers includes 'extension-update' + ignores caller version/targetDir
  let unblockApply;
  releaseApplyGate = new Promise(resolve => { unblockApply = resolve; });
  const firstApplyPromise = fetch(`${base}/ext/extension-update/apply`, {
    method: 'POST',
    headers: { Origin: extOrigin, 'X-Agent-Continue-Ext-Token': extToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ browser: 'chromium', version: '1.0.0', targetDir: 'C:\\hijack' }),
  });
  await applyStarted;

  // Verify upgradeBlockers reports 'extension-update'
  const readiness = await (await fetch(`${base}/api/upgrade-readiness`, {
    headers: { 'X-Bridge-Local-Token': localToken },
  })).json();
  assert.ok(readiness.upgradeBlockers.includes('extension-update'), JSON.stringify(readiness.upgradeBlockers));

  // Second concurrent apply must return 409 update_in_progress
  const secondApply = await fetch(`${base}/ext/extension-update/apply`, {
    method: 'POST',
    headers: { Origin: extOrigin, 'X-Agent-Continue-Ext-Token': extToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ browser: 'chromium' }),
  });
  assert.equal(secondApply.status, 409);
  assert.equal((await secondApply.json()).error, 'update_in_progress');

  unblockApply();
  const firstApplyRes = await firstApplyPromise;
  assert.equal(firstApplyRes.status, 200);
  const firstApplyBody = await firstApplyRes.json();
  assert.equal(firstApplyBody.ok, true);
  assert.equal(firstApplyBody.appliedVersion, '6.6.0');
  assert.equal(JSON.stringify(firstApplyBody).includes(rootDir), false);
  assert.equal(applyCallArgs.version, undefined, 'caller version must never be forwarded');
  assert.equal(applyCallArgs.targetDir, goodRegBody.targetDir, 'must use registered targetDir, ignoring caller targetDir');

  // 7. Pause (Kill Switch) blocks POST /ext/update-status, POST /ext/extension-update/apply, and POST /api/update-check with 423
  await fetch(`${base}/api/pause`, { method: 'POST', headers: { 'X-Bridge-Local-Token': localToken } });
  assert.equal((await fetch(`${base}/ext/update-status`, {
    method: 'POST',
    headers: { Origin: extOrigin, 'X-Agent-Continue-Ext-Token': extToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ force: true }),
  })).status, 423);
  assert.equal((await fetch(`${base}/ext/extension-update/apply`, {
    method: 'POST',
    headers: { Origin: extOrigin, 'X-Agent-Continue-Ext-Token': extToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ browser: 'chromium' }),
  })).status, 423);
  assert.equal((await fetch(`${base}/api/update-check`, {
    method: 'POST',
    headers: { 'X-Bridge-Local-Token': localToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ force: true }),
  })).status, 423);

  // Resume + /api/update-check after cooldown passes
  await fetch(`${base}/api/resume`, { method: 'POST', headers: { 'X-Bridge-Local-Token': localToken } });
  clock += 65_000;
  const apiCheck = await fetch(`${base}/api/update-check`, {
    method: 'POST',
    headers: { 'X-Bridge-Local-Token': localToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ force: true }),
  });
  assert.equal(apiCheck.status, 200);
  assert.equal(fetchCount, 2);

  // Clear extension dir via /api/extension-dir
  const clearRes = await fetch(`${base}/api/extension-dir`, {
    method: 'POST',
    headers: { 'X-Bridge-Local-Token': localToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ clear: true }),
  });
  assert.equal(clearRes.status, 200);
  assert.equal((await clearRes.json()).registered, false);
});

test('WS2 #4: background.js 24h update alarm, host-permission/token gating, numeric semver, ownExtensionPage guard, send_in_progress reload guard, CWS update_url suppression, onInstalled reconciliation, and CLEAR_DATA cleanup', async () => {
  const origChrome = globalThis.chrome;
  const origFetch = globalThis.fetch;
  const listeners = { onMessage: [], onAlarm: [], onRemoved: [], onUpdated: [], onStartup: [], onCommand: [], onInstalled: [], onChanged: [] };
  const state = { session: {}, local: {}, alarms: new Map() };
  let hostPermGranted = false;
  let manifestObj = {
    version: '6.6.0',
    background: { service_worker: 'background.js', type: 'module' },
    optional_host_permissions: ['http://127.0.0.1:39140/*'],
  };
  let fetchCalls = [];
  let reloadCalled = 0;
  let mockUpdatePayload = {
    ok: true,
    bridge: { currentVersion: '6.6.0', latestVersion: '6.10.0', lastResult: 'up-to-date' },
    extension: {
      latestVersion: '6.10.0',
      tagName: 'v6.10.0',
      releaseUrl: 'https://github.com/Spartina-Technology/agent-continue/releases/tag/v6.10.0',
      lastAppliedVersion: null,
      reloadRequired: false,
      hasChromiumAsset: true,
      hasFirefoxAsset: true,
    },
    extensionDirRegistered: true,
    canAutoApply: true,
    tunnelClient: { installed: true, version: '0.0.22', pinnedVersion: '0.0.22', outdated: false },
  };
  const copy = v => (v === undefined ? undefined : structuredClone(v));
  const notifyChange = (changes, area) => {
    for (const fn of listeners.onChanged) fn(changes, area);
  };
  const mkArea = area => ({
    async get(k) {
      if (k === null) return copy(state[area]);
      const keys = Array.isArray(k) ? k : (typeof k === 'string' ? [k] : Object.keys(k || {}));
      return Object.fromEntries(keys.map(key => [key, copy(state[area][key])]));
    },
    async set(v) {
      const changes = {};
      for (const [k, val] of Object.entries(v)) {
        changes[k] = { oldValue: copy(state[area][k]), newValue: copy(val) };
        state[area][k] = copy(val);
      }
      notifyChange(changes, area);
    },
    async remove(k) {
      const changes = {};
      for (const key of (Array.isArray(k) ? k : [k])) {
        if (Object.hasOwn(state[area], key)) {
          changes[key] = { oldValue: copy(state[area][key]), newValue: undefined };
          delete state[area][key];
        }
      }
      if (Object.keys(changes).length) notifyChange(changes, area);
    },
    async setAccessLevel() {},
  });

  try {
    globalThis.fetch = async (url, init) => {
      fetchCalls.push({ url: String(url), method: init?.method || 'GET', body: init?.body || null });
      if (String(url).includes('/ext/update-status')) {
        return new Response(JSON.stringify(mockUpdatePayload), { status: 200 });
      }
      if (String(url).includes('/ext/extension-update/apply')) {
        return new Response(JSON.stringify({
          ok: true,
          appliedVersion: '6.10.0',
          previousVersion: '6.6.0',
          reloadRequired: true,
          releaseUrl: 'https://github.com/Spartina-Technology/agent-continue/releases/tag/v6.10.0',
        }), { status: 200 });
      }
      if (String(url).includes('/ext/status')) {
        return new Response(JSON.stringify({ ok: true, tunnelMode: 'local', security: { paused: false } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    globalThis.chrome = {
      storage: {
        session: mkArea('session'),
        local: mkArea('local'),
        onChanged: { addListener: fn => listeners.onChanged.push(fn) },
      },
      action: { async setBadgeText() {}, async setBadgeBackgroundColor() {}, async setTitle() {} },
      alarms: {
        async get(name) { return copy(state.alarms.get(name) || null); },
        async clear(name) { return state.alarms.delete(name); },
        async create(name, info) { state.alarms.set(name, { name, ...copy(info) }); },
        onAlarm: { addListener: fn => listeners.onAlarm.push(fn) },
      },
      permissions: { async contains() { return hostPermGranted; } },
      power: { requestKeepAwake() {}, releaseKeepAwake() {} },
      tabs: {
        async query() { return []; },
        async create() { return { id: 1 }; },
        async update() { return { id: 1 }; },
        async sendMessage() { return {}; },
        onRemoved: { addListener: fn => listeners.onRemoved.push(fn) },
        onUpdated: { addListener: fn => listeners.onUpdated.push(fn) },
      },
      scripting: { async executeScript() { return []; } },
      runtime: {
        id: 'ext-v620-test',
        getManifest: () => copy(manifestObj),
        getPlatformInfo: async () => ({ os: 'win' }),
        getURL: p => 'chrome-extension://ext-v620-test/' + p,
        reload: () => { reloadCalled += 1; },
        onMessage: { addListener: fn => listeners.onMessage.push(fn) },
        onStartup: { addListener: fn => listeners.onStartup.push(fn) },
        onInstalled: { addListener: fn => listeners.onInstalled.push(fn) },
        async sendMessage() {},
      },
      commands: { onCommand: { addListener: fn => listeners.onCommand.push(fn) } },
    };

    await import(pathToFileURL(path.join(root, 'background.js')).href + '?v620-update-test=1');
    const sendMsg = (message, sender) => new Promise(resolve => {
      listeners.onMessage[0](message, sender, resolve);
    });
    const extSender = { id: 'ext-v620-test', url: 'chrome-extension://ext-v620-test/popup.html' };
    const webSender = { id: 'ext-v620-test', url: 'https://chatgpt.com/', tab: { id: 5 } };

    // 1. All 4 update message types reject non-ownExtensionPage senders
    for (const type of ['GET_EXTENSION_UPDATE_STATE', 'CHECK_EXTENSION_UPDATE', 'APPLY_EXTENSION_UPDATE', 'RELOAD_EXTENSION_FOR_UPDATE']) {
      const rejected = await sendMsg({ type }, webSender);
      assert.equal(rejected.ok, false, `${type} must reject web content-script sender`);
    }

    // 2. Unpaired / no host perm makes ZERO loopback fetches on startup or check
    listeners.onStartup[0]();
    await new Promise(r => setTimeout(r, 40));
    assert.equal(fetchCalls.length, 0, 'unpaired install must make zero fetches');
    assert.equal(state.alarms.has('ac-ext-update-check'), false);

    // 3. Paired + permitted creates 1440-min alarm and checks via POST /ext/update-status with numeric semver (6.10.0 > 6.6.0!)
    hostPermGranted = true;
    await chrome.storage.local.set({ acExtToken: 'tok_paired_1' });
    await new Promise(r => setTimeout(r, 30));
    assert.equal(state.alarms.get('ac-ext-update-check')?.periodInMinutes, 1440);

    const checkRes = await sendMsg({ type: 'CHECK_EXTENSION_UPDATE', force: true }, extSender);
    assert.equal(checkRes.ok, true);
    assert.equal(checkRes.state.updateAvailable, true, 'numeric semver must recognize 6.10.0 > 6.6.0');
    assert.equal(checkRes.state.canAutoApply, true);
    assert.equal(fetchCalls.some(c => c.url.endsWith('/ext/update-status') && c.method === 'POST'), true);

    // 4. Reload refuses when job.phase === 'sending'
    state.session.job = { id: 'j1', enabled: true, phase: 'sending', runId: 'r1' };
    const blockedReload = await sendMsg({ type: 'RELOAD_EXTENSION_FOR_UPDATE' }, extSender);
    assert.equal(blockedReload.ok, false);
    assert.equal(blockedReload.error, 'send_in_progress');
    assert.equal(reloadCalled, 0);

    // Idle job permits reload
    state.session.job = { id: 'j1', enabled: true, phase: 'idle', runId: 'r1' };
    const okReload = await sendMsg({ type: 'RELOAD_EXTENSION_FOR_UPDATE' }, extSender);
    assert.equal(okReload.ok, true);
    assert.equal(okReload.reloading, true);
    await new Promise(r => setTimeout(r, 180));
    assert.equal(reloadCalled, 1);

    // 5. Apply works on unpacked install and sets reloadRequired=true
    const applyRes = await sendMsg({ type: 'APPLY_EXTENSION_UPDATE' }, extSender);
    assert.equal(applyRes.ok, true);
    assert.equal(applyRes.appliedVersion, '6.10.0');
    assert.equal(state.local.acExtUpdateState.reloadRequired, true);

    // 6. onInstalled(reason='update') reconciles stale reloadRequired/updateAvailable using numeric semver
    manifestObj = { ...manifestObj, version: '6.10.0' };
    listeners.onInstalled[0]({ reason: 'update' });
    await new Promise(r => setTimeout(r, 60));
    assert.equal(state.local.acExtUpdateState.reloadRequired, false);
    assert.equal(state.local.acExtUpdateState.updateAvailable, false);

    // 7. CWS Store build (manifest.update_url present) suppresses unpacked apply & reload
    manifestObj = { ...manifestObj, version: '6.6.0', update_url: 'https://clients2.google.com/service/update2/crx' };
    const storeCheck = await sendMsg({ type: 'CHECK_EXTENSION_UPDATE', force: true }, extSender);
    assert.equal(storeCheck.ok, true);
    assert.equal(storeCheck.state.storeManaged, true);
    assert.equal(storeCheck.state.canAutoApply, false);
    assert.equal((await sendMsg({ type: 'APPLY_EXTENSION_UPDATE' }, extSender)).error, 'store_managed_extension');
    assert.equal((await sendMsg({ type: 'RELOAD_EXTENSION_FOR_UPDATE' }, extSender)).error, 'store_managed_extension');

    // 8. Removing acExtToken clears alarm; CLEAR_DATA clears alarm + acExtUpdateState
    await chrome.storage.local.remove('acExtToken');
    await new Promise(r => setTimeout(r, 30));
    assert.equal(state.alarms.has('ac-ext-update-check'), false);

    await chrome.storage.local.set({ acExtToken: 'tok_2', acExtUpdateState: { latestVersion: '6.10.0', updateAvailable: true } });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(state.alarms.has('ac-ext-update-check'), true);
    const cleared = await sendMsg({ type: 'CLEAR_DATA' }, extSender);
    assert.equal(cleared.ok, true);
    assert.equal(state.alarms.has('ac-ext-update-check'), false);
    assert.equal(state.local.acExtUpdateState, undefined);
  } finally {
    globalThis.chrome = origChrome;
    globalThis.fetch = origFetch;
  }
});

test('WS2 #5: Playwright UI E2E verifies popup #extUpdateBanner, connect pre-install consent, Allow all actions checklist, EN 0 CJK, and 0px overflow at 1280x820 & 380x700', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-v620-ui-e2e-'));
  let context = null;
  try {
    context = await chromium.launchPersistentContext(userDataDir, {
      channel: 'chromium',
      headless: process.env.TEST_HEADED !== '1',
      locale: 'en-US',
      args: [
        `--disable-extensions-except=${root}`,
        `--load-extension=${root}`,
        '--no-sandbox',
      ],
    });

    let sw = context.serviceWorkers()[0];
    if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
    const extId = new URL(sw.url()).host;

    // 1. Popup full view + narrow view: hidden-by-default banner, V6.6.0 tag, reactive acExtUpdateState, 0 CJK in EN, 0px overflow
    const popupPage = await context.newPage();
    const popupErrors = [];
    popupPage.on('pageerror', e => popupErrors.push(e.message));

    await popupPage.setViewportSize({ width: 1280, height: 820 });
    await popupPage.goto(`chrome-extension://${extId}/popup.html?view=full`, { waitUntil: 'networkidle' });
    await popupPage.waitForSelector('#start', { timeout: 10000 });

    assert.equal(await popupPage.locator('.hero-art-tag').textContent(), 'V6.6.0');
    assert.equal(await popupPage.locator('#extUpdateBanner').isHidden(), true, '#extUpdateBanner must be hidden by default');

    // Inject update state into chrome.storage.local -> banner appears with Apply & reload
    await popupPage.evaluate(async () => {
      await chrome.storage.local.set({
        acExtUpdateState: {
          checkedAt: Date.now(),
          currentVersion: '6.1.0',
          latestVersion: '6.6.0',
          updateAvailable: true,
          canAutoApply: true,
          storeManaged: false,
          reloadRequired: false,
          releaseUrl: 'https://github.com/Spartina-Technology/agent-continue/releases/tag/v6.6.0',
        },
      });
    });
    await popupPage.waitForSelector('#extUpdateBanner:not([hidden])', { timeout: 5000 });
    assert.equal(await popupPage.locator('#extUpdateApplyBtn').isVisible(), true);
    assert.equal(await popupPage.locator('#extUpdateVersion').textContent(), 'v6.6.0');

    for (const vp of [{ width: 1280, height: 820 }, { width: 380, height: 700 }]) {
      await popupPage.setViewportSize(vp);
      await popupPage.waitForTimeout(80);
      const audit = await popupPage.evaluate(() => {
        const cleaned = (document.body.innerText || '').replace(/简体中文/g, '');
        return {
          hasCjk: /[\u4e00-\u9fff]/.test(cleaned),
          overflowX: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
        };
      });
      assert.equal(audit.hasCjk, false, `popup EN has CJK at ${vp.width}x${vp.height}`);
      assert.equal(audit.overflowX, 0, `popup overflow ${audit.overflowX}px at ${vp.width}x${vp.height}`);
    }

    // Clear update state so connect.html starts hidden-by-default
    await popupPage.evaluate(async () => { await chrome.storage.local.remove('acExtUpdateState'); });

    // 2. Connect page: pre-install consent summary, Allow all actions in #chatgptChecklist (EN & zh_CN), hidden-by-default #connectUpdateBanner, 0px overflow
    const connectPage = await context.newPage();
    const connectErrors = [];
    connectPage.on('pageerror', e => connectErrors.push(e.message));

    await connectPage.setViewportSize({ width: 1280, height: 820 });
    await connectPage.goto(`chrome-extension://${extId}/connect.html`, { waitUntil: 'networkidle' });
    await connectPage.waitForSelector('#preInstallConsentSummary', { timeout: 10000 });

    assert.equal(await connectPage.locator('#connectUpdateBanner').isHidden(), true);
    assert.equal(await connectPage.locator('#preInstallConsentSummary').isVisible(), true);
    const consentTextEn = await connectPage.locator('#preInstallConsentSummary').innerText();
    assert.match(consentTextEn, /AC_BRIDGE_AUTO_UPDATE=0/);
    assert.match(consentTextEn, /Kill Switch/i);

    const chk5En = await connectPage.locator('#chk5').textContent();
    assert.match(chk5En, /Allow all actions/i);
    assert.match(chk5En, /Plus\/Pro/i);
    assert.match(chk5En, /Business\/Enterprise\/Edu/i);

    // Trigger update banner in connect.html (reloadRequired state)
    await connectPage.evaluate(async () => {
      await chrome.storage.local.set({
        acExtUpdateState: {
          checkedAt: Date.now(),
          currentVersion: '6.1.0',
          latestVersion: '6.6.0',
          appliedVersion: '6.6.0',
          updateAvailable: true,
          canAutoApply: false,
          storeManaged: false,
          reloadRequired: true,
          releaseUrl: 'https://github.com/Spartina-Technology/agent-continue/releases/tag/v6.6.0',
        },
      });
    });
    await connectPage.waitForSelector('#connectUpdateBanner:not([hidden])', { timeout: 5000 });
    assert.equal(await connectPage.locator('#connectUpdateReloadBtn').isVisible(), true);

    for (const vp of [{ width: 1280, height: 820 }, { width: 380, height: 700 }]) {
      await connectPage.setViewportSize(vp);
      await connectPage.waitForTimeout(80);
      const audit = await connectPage.evaluate(() => {
        const cleaned = (document.body.innerText || '').replace(/简体中文/g, '');
        return {
          hasCjk: /[\u4e00-\u9fff]/.test(cleaned),
          overflowX: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
        };
      });
      assert.equal(audit.hasCjk, false, `connect EN has CJK at ${vp.width}x${vp.height}`);
      assert.equal(audit.overflowX, 0, `connect overflow ${audit.overflowX}px at ${vp.width}x${vp.height}`);
    }

    // Switch connect.html to zh_CN and verify localized consent + Allow all actions + banner
    await connectPage.setViewportSize({ width: 1280, height: 820 });
    await connectPage.click('#langToggle');
    await connectPage.waitForFunction(() => document.documentElement.lang === 'zh-CN');
    assert.match(await connectPage.locator('#preInstallConsentTitle').innerText(), /配对或安装前须知/);
    assert.match(await connectPage.locator('#chk5').textContent(), /Allow all actions/);
    assert.match(await connectPage.locator('#chk5').textContent(), /管理员策略/);
    assert.match(await connectPage.locator('#connectUpdateReloadBtn').innerText(), /重新加载扩展/);

    assert.deepEqual(popupErrors, []);
    assert.deepEqual(connectErrors, []);
  } finally {
    if (context) await context.close().catch(() => {});
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});
