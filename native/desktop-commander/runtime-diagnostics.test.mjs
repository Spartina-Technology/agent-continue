import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { prepareState } from './runtime.mjs';
import { buildPackage } from '../bootstrap/build-package.mjs';
import { writeStartupOperation } from './official-startup.mjs';
import { RUNTIME_FILES } from '../bootstrap/payload-layout.mjs';
import { verifyOfficialControlSnapshots } from '../bootstrap/acceptance-evidence.mjs';

const target = new URL('./runtime-diagnostics.mjs', import.meta.url);
const api = fs.existsSync(target) ? await import(target) : null;
const stateKeys = ['installation', 'configuration', 'manager', 'tunnel', 'paused', 'chatAuthorization'];
const readyState = {
  installation: 'verified', configuration: 'configured', manager: 'stopped',
  tunnel: 'ready', paused: true, chatAuthorization: 'not-observed',
};

test('read-only runtime diagnostics module exists', () => assert.ok(api));

test('installed payload audit reports the exact drifted runtime file without paths', { skip: !api }, t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agentcontinue-payload-audit-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const app = path.join(base, 'app');
  fs.mkdirSync(app);
  const files = ['runtime-diagnostics.mjs', 'device-native-host.mjs'].map(name => {
    const bytes = Buffer.from(`synthetic ${name}\n`);
    fs.writeFileSync(path.join(app, name), bytes);
    return { path: name, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  });
  const expected = { format: 'agent-continue-payload', version: 1,
    provider: { name: '@wonderwhy-er/desktop-commander', version: '0.3.1' }, files };
  const manifest = JSON.stringify(expected) + '\n';
  const manifestSha256 = createHash('sha256').update(JSON.stringify(expected)).digest('hex');
  fs.writeFileSync(path.join(base, 'payload-manifest.json'), manifest);
  assert.deepEqual(api.auditInstalledPayload(base, expected), {
    status: 'current', expectedFiles: 2, installedFiles: 2, manifestMatches: true,
    expectedManifestSha256: manifestSha256,
    installedManifestSha256: manifestSha256,
    drifted: [], missing: [], extra: [],
  });
  fs.writeFileSync(path.join(base, 'payload-manifest.json'), JSON.stringify({ ...expected,
    provider: { ...expected.provider, version: '0.3.2' } }) + '\n');
  assert.equal(api.auditInstalledPayload(base, expected).status, 'upgrade-required');
  fs.writeFileSync(path.join(base, 'payload-manifest.json'), manifest);
  fs.appendFileSync(path.join(app, 'runtime-diagnostics.mjs'), 'drift\n');
  const drifted = api.auditInstalledPayload(base, expected);
  assert.equal(drifted.status, 'upgrade-required');
  assert.deepEqual(drifted.drifted, ['runtime-diagnostics.mjs']);
  assert.equal(JSON.stringify(drifted).includes(base), false);
  fs.unlinkSync(path.join(app, 'device-native-host.mjs'));
  fs.writeFileSync(path.join(app, 'unexpected.mjs'), 'unexpected\n');
  const incomplete = api.auditInstalledPayload(base, expected);
  assert.equal(incomplete.status, 'upgrade-required');
  assert.deepEqual(incomplete.missing, ['device-native-host.mjs']);
  assert.deepEqual(incomplete.extra, ['unexpected.mjs']);
  assert.equal(api.auditInstalledPayload(base, null).status, 'not-observed');
  assert.equal(api.auditInstalledPayload(base, { ...expected, files: [{ ...files[0], path: '../private' }] }).status, 'invalid');
});

function scratch(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agentcontinue-diagnostics-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'state');
  prepareState(root, { consent: 'full-account' });
  return { base, root };
}

test('unconfigured installation is reported without starting a manager or tunnel', { skip: !api }, async t => {
  const { root } = scratch(t);
  const calls = [];
  const value = await api.readRuntimeDiagnostics(root, {
    inspectTunnelProfile: () => ({ configured: false, activation: 'not-observed', authenticationVerified: false }),
    observeManager: () => { calls.push('manager'); return null; },
    fetch: () => { calls.push('fetch'); throw new Error('must not fetch'); },
  });
  assert.deepEqual(value, { ...readyState, configuration: 'missing', tunnel: 'not-configured', paused: true });
  assert.deepEqual(calls, []);
  assert.deepEqual(Object.keys(value), stateKeys);
  assert.equal(JSON.stringify(value).includes('SYNTHETIC_PRIVATE_KEY'), false);
});

test('current-boot loopback readyz establishes tunnel readiness without disclosing its address', { skip: !api }, async t => {
  const { base, root } = scratch(t), now = Date.now();
  fs.writeFileSync(path.join(root, 'health.url'), 'http://127.0.0.1:32123/\n');
  const calls = [];
  const value = await api.readRuntimeDiagnostics(root, {
    now: () => now, uptimeSeconds: () => 600,
    inspectTunnelProfile: () => ({ configured: true, activation: 'not-observed', authenticationVerified: false }),
    fetch: async (url, options) => {
      calls.push([String(url), options]);
      return { status: 200, body: { cancel: () => {} } };
    },
  });
  assert.deepEqual(value, readyState);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'http://127.0.0.1:32123/readyz');
  assert.equal(calls[0][1].redirect, 'error');
  assert.ok(calls[0][1].signal);
  assert.equal(JSON.stringify(value).includes('32123'), false);
});

test('pre-boot health files are stale even when an old endpoint still answers', { skip: !api }, async t => {
  const { root } = scratch(t), now = Date.now();
  const health = path.join(root, 'health.url');
  fs.writeFileSync(health, 'http://127.0.0.1:32123/\n');
  const old = new Date(now - 700_000);
  fs.utimesSync(health, old, old);
  let fetched = false;
  const value = await api.readRuntimeDiagnostics(root, {
    now: () => now, uptimeSeconds: () => 600,
    inspectTunnelProfile: () => ({ configured: true, activation: 'not-observed', authenticationVerified: false }),
    fetch: async () => { fetched = true; return { status: 200, body: { cancel: () => {} } }; },
  });
  assert.deepEqual(value, { ...readyState, tunnel: 'stale' });
  assert.equal(fetched, true);
});

test('non-loopback, credential-bearing and oversized health endpoints are never fetched', { skip: !api }, async t => {
  const { root } = scratch(t);
  const inspectTunnelProfile = () => ({ configured: true, activation: 'not-observed', authenticationVerified: false });
  for (const text of ['https://example.invalid/\n', 'http://127.0.0.1:32123/private\n',
    'http://user:pass@127.0.0.1:32123/\n', 'x'.repeat(3000)]) {
    fs.writeFileSync(path.join(root, 'health.url'), text);
    let fetched = false;
    const value = await api.readRuntimeDiagnostics(root, { inspectTunnelProfile,
      fetch: async () => { fetched = true; return { status: 200 }; } });
    assert.equal(value.tunnel, 'unknown');
    assert.equal(fetched, false);
  }
});

test('invalid profile or installation state fails closed without leaking local paths', { skip: !api }, async t => {
  const { base, root } = scratch(t);
  const invalidProfile = await api.readRuntimeDiagnostics(root, {
    inspectTunnelProfile: () => { throw new Error('C:\\private\\runtime.key'); },
  });
  assert.deepEqual(invalidProfile, { ...readyState, configuration: 'invalid', tunnel: 'unknown', paused: true });
  fs.appendFileSync(path.join(root, 'consent.json'), 'changed');
  const invalidInstall = await api.readRuntimeDiagnostics(path.join(base, 'missing-state'), {
    inspectTunnelProfile: () => assert.fail('must not inspect a missing installation'),
  });
  assert.deepEqual(invalidInstall, { installation: 'invalid', configuration: 'invalid', manager: 'unknown',
    tunnel: 'unknown', paused: null, chatAuthorization: 'not-observed' });
  assert.equal(JSON.stringify(invalidInstall).includes(base), false);
});

test('manager observations preserve pause and never claim chat authorization', { skip: !api }, async t => {
  const { root } = scratch(t);
  fs.writeFileSync(path.join(root, 'device-channel.json'), '{}\n');
  const inspectTunnelProfile = () => ({ configured: false, activation: 'not-observed', authenticationVerified: false });
  for (const [observation, manager, paused] of [
    [{ paused: false, connection: 'ready' }, 'ready', false],
    [{ paused: true, connection: 'disconnected' }, 'stopped', true],
    [{ paused: null, connection: 'unknown' }, 'unknown', null],
  ]) {
    const value = await api.readRuntimeDiagnostics(root, { inspectTunnelProfile,
      observeManager: () => observation });
    assert.equal(value.manager, manager);
    assert.equal(value.paused, paused);
    assert.equal(value.chatAuthorization, 'not-observed');
  }
  const malformed = await api.readRuntimeDiagnostics(root, { inspectTunnelProfile,
    observeManager: () => ({ paused: false, connection: 'ready', command: 'private' }) });
  assert.equal(malformed.manager, 'unknown');
  assert.equal(malformed.paused, true);
});

function snapshot(root) {
  return Object.fromEntries(fs.readdirSync(root).sort().map(name => {
    const file = path.join(root, name);
    return [name, fs.statSync(file).isDirectory() ? 'directory' : fs.readFileSync(file, 'utf8')];
  }));
}

test('diagnostics never mutate configuration, lifecycle, health or manager records', { skip: !api }, async t => {
  const { root } = scratch(t);
  for (const [name, bytes] of [['tunnel.yaml', '{}\n'], ['binding.json', '{}\n'],
    ['lifecycle.json', '{"format":"agent-continue-lifecycle","version":1,"paused":true}\n'],
    ['health.url', 'http://127.0.0.1:32123/\n'], ['device-channel.json', '{}\n']]) {
    fs.writeFileSync(path.join(root, name), bytes);
  }
  const before = snapshot(root);
  await api.readRuntimeDiagnostics(root, {
    inspectTunnelProfile: () => ({ configured: true, activation: 'not-observed', authenticationVerified: false }),
    fetch: async () => ({ status: 503, body: { cancel: () => {} } }),
  });
  const after = snapshot(root);
  assert.deepEqual(after, before);
});

function frame(value) {
  const body = Buffer.from(JSON.stringify(value)), length = Buffer.alloc(4);
  length.writeUInt32LE(body.length);
  return Buffer.concat([length, body]);
}

async function hostFixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agentcontinue-diagnostic-host-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const app = path.join(base, 'app'), state = path.join(base, 'state');
  fs.mkdirSync(app);
  prepareState(state, { consent: 'full-account' });
  for (const name of ['device-native-host.mjs', 'device-owner.mjs', 'device-operations.mjs', 'runtime.mjs',
    'runtime-diagnostics.mjs', 'profile.mjs', 'prepared-process.mjs', 'operation-receipts.mjs', 'tunnel-pins.json', 'upstream-pin.json',
    'official-startup.mjs', 'official-startup-runtime.mjs', 'official-startup-maintenance.mjs', 'windows-full-mcp.mjs']) {
    fs.copyFileSync(new URL('./' + name, import.meta.url), path.join(app, name));
  }
  const extensionId = 'a'.repeat(32);
  fs.writeFileSync(path.join(app, 'device-native-binding.json'), JSON.stringify({
    format: 'agent-continue-native-binding', version: 1, extensionId, stateRoot: state,
  }) + '\n');
  return { base, app, state, origin: 'chrome-extension://' + extensionId + '/' };
}

function runHost(fixture, request, origin = fixture.origin, extraArgs = [], env = {}, nodeArgs = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...nodeArgs, path.join(fixture.app, 'device-native-host.mjs'), ...extraArgs, origin],
      { cwd: fixture.base, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } });
    const out = [], error = [];
    const timer = setTimeout(() => { child.kill(); reject(new Error('diagnostic_host_timeout')); }, 10000);
    child.stdout.on('data', bytes => out.push(bytes));
    child.stderr.on('data', bytes => error.push(bytes));
    child.once('error', reject);
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, out: Buffer.concat(out), error: Buffer.concat(error).toString('utf8') });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(frame(request));
  });
}

test('native host reports diagnostics without starting an owner or creating runtime state', { skip: !api }, async t => {
  const fixture = await hostFixture(t);
  const request = { version: 1, id: 'diagnostic-one', action: 'runtime-status' };
  const before = snapshot(fixture.state);
  const result = await runHost(fixture, request);
  assert.equal(result.code, 0);
  assert.equal(result.error, '');
  assert.ok(result.out.length > 4);
  assert.equal(result.out.readUInt32LE(), result.out.length - 4);
  const response = JSON.parse(result.out.subarray(4).toString('utf8'));
  assert.deepEqual(response, { ...request, ok: true, state: { ...readyState,
    configuration: 'missing', tunnel: 'not-configured' } });
  assert.deepEqual(snapshot(fixture.state), before);
  assert.equal(fs.existsSync(path.join(fixture.state, 'device-channel.json')), false);
  assert.equal(fs.existsSync(path.join(fixture.state, 'lifecycle.json')), false);
});

test('native host audits the install root rather than the state root for payload drift', { skip: !api }, async t => {
  const fixture = await hostFixture(t);
  const files = fs.readdirSync(fixture.app).filter(name => name !== 'device-native-binding.json').sort().map(name => {
    const bytes = fs.readFileSync(path.join(fixture.app, name));
    return { path: name, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  });
  const payloadManifest = { format: 'agent-continue-payload', version: 1,
    provider: { name: '@wonderwhy-er/desktop-commander', version: '0.3.1' }, files };
  fs.writeFileSync(path.join(fixture.base, 'payload-manifest.json'), JSON.stringify(payloadManifest) + '\n');
  const request = { version: 1, id: 'payload-native', action: 'runtime-status', payloadManifest };
  const result = await runHost(fixture, request);
  assert.equal(result.code, 0, result.error);
  const response = JSON.parse(result.out.subarray(4).toString('utf8'));
  assert.equal(response.payload.status, 'current');
  assert.equal(response.payload.expectedFiles, files.length);
  assert.equal(response.payload.installedFiles, files.length);
  assert.deepEqual(response.payload.drifted, []);
});

test('native host rejects extra diagnostic fields and wrong origins with sanitized failure', { skip: !api }, async t => {
  const fixture = await hostFixture(t);
  const malformed = await runHost(fixture, { version: 1, id: 'diagnostic-two', action: 'runtime-status', command: 'private' });
  assert.equal(malformed.code, 1);
  assert.equal(malformed.out.length, 0);
  assert.equal(malformed.error, 'device_bridge_unavailable\n');
  const wrongOrigin = await runHost(fixture, { version: 1, id: 'diagnostic-three', action: 'runtime-status' },
    'chrome-extension://' + 'b'.repeat(32) + '/');
  assert.equal(wrongOrigin.code, 1);
  assert.equal(wrongOrigin.out.length, 0);
  assert.equal(wrongOrigin.error, 'device_bridge_unavailable\n');
});

test('browser-wake host exposes the same diagnostics without waking an owner', { skip: !api || process.platform !== 'win32' }, async t => {
  const fixture = await hostFixture(t);
  const request = { version: 1, id: 'browser-diagnostic', action: 'runtime-status' };
  const before = snapshot(fixture.state);
  const result = await runHost(fixture, request, fixture.origin, ['--browser-wake']);
  assert.equal(result.code, 0, result.error);
  assert.equal(result.error, '');
  const response = JSON.parse(result.out.subarray(4).toString('utf8'));
  assert.deepEqual(response, { ...request, ok: true, state: { ...readyState,
    configuration: 'missing', tunnel: 'not-configured' } });
  assert.deepEqual(snapshot(fixture.state), before);
});

function officialHostFixture(fixture) {
  const appData = path.join(fixture.base, 'official-appdata'), localAppData = path.join(fixture.base, 'official-localappdata');
  const profiles = path.join(appData, 'tunnel-client'), health = path.join(localAppData, 'state', 'tunnel-client', 'health');
  fs.mkdirSync(profiles, { recursive: true }); fs.mkdirSync(health, { recursive: true });
  writeOfficialProfile({ profiles, health });
  return { APPDATA: appData, LOCALAPPDATA: localAppData };
}

test('native host reports official tunnel status without starting an owner or creating runtime state', { skip: process.platform !== 'win32' }, async t => {
  const fixture = await hostFixture(t), env = officialHostFixture(fixture);
  const request = { version: 1, id: 'official-native', action: 'official-tunnel-status' };
  const before = snapshot(fixture.state);
  const result = await runHost(fixture, request, fixture.origin, [], env);
  assert.equal(result.code, 0, result.error);
  assert.equal(result.error, '');
  const response = JSON.parse(result.out.subarray(4).toString('utf8'));
  assert.deepEqual(Object.keys(response).sort(), ['action', 'id', 'ok', 'state', 'version']);
  assert.equal(response.version, 1); assert.equal(response.id, request.id);
  assert.equal(response.action, request.action); assert.equal(response.ok, true);
  assert.deepEqual(Object.keys(response.state), officialStateKeys);
  assert.equal(response.state.mcp, 'configured'); assert.equal(response.state.configuration, 'configured');
  assert.equal(response.state.tunnel, 'not-observed'); assert.equal(response.state.paused, null);
  assert.equal(response.state.chatAuthorization, 'not-observed');
  assert.ok(['running', 'stopped', 'ambiguous', 'unknown'].includes(response.state.client));
  assert.deepEqual(snapshot(fixture.state), before);
  assert.equal(fs.existsSync(path.join(fixture.state, 'device-channel.json')), false);
  assert.equal(fs.existsSync(path.join(fixture.state, 'lifecycle.json')), false);
});

test('browser-wake host exposes official tunnel status without waking an owner', { skip: process.platform !== 'win32' }, async t => {
  const fixture = await hostFixture(t), env = officialHostFixture(fixture);
  const request = { version: 1, id: 'browser-official', action: 'official-tunnel-status' };
  const before = snapshot(fixture.state);
  const result = await runHost(fixture, request, fixture.origin, ['--browser-wake'], env);
  assert.equal(result.code, 0, result.error);
  assert.equal(result.error, '');
  const response = JSON.parse(result.out.subarray(4).toString('utf8'));
  assert.equal(response.ok, true); assert.equal(response.action, request.action);
  assert.equal(response.state.mcp, 'configured'); assert.equal(response.state.tunnel, 'not-observed');
  assert.deepEqual(snapshot(fixture.state), before);
});

test('native hosts reject extra official diagnostic fields with sanitized failure', { skip: process.platform !== 'win32' }, async t => {
  const fixture = await hostFixture(t), env = officialHostFixture(fixture);
  const request = { version: 1, id: 'official-invalid', action: 'official-tunnel-status', command: 'private' };
  for (const args of [[], ['--browser-wake']]) {
    const result = await runHost(fixture, request, fixture.origin, args, env);
    assert.equal(result.code, 1); assert.equal(result.out.length, 0);
    assert.equal(result.error, 'device_bridge_unavailable\n');
  }
});

test('native hosts expose bounded official doctor without waking an owner', { skip: process.platform !== 'win32' }, async t => {
  const fixture = await hostFixture(t), env = officialHostFixture(fixture);
  env.AGENT_CONTINUE_TUNNEL_CLIENT = process.execPath;
  const before = snapshot(fixture.state);
  for (const args of [[], ['--browser-wake']]) {
    const request = { version: 1, id: args.length ? 'browser-doctor' : 'native-doctor', action: 'official-tunnel-doctor' };
    const result = await runHost(fixture, request, fixture.origin, args, env);
    assert.equal(result.code, 0, result.error);
    assert.equal(result.error, '');
    const response = JSON.parse(result.out.subarray(4).toString('utf8'));
    assert.deepEqual(response, { ...request, ok: true, state: { result: 'unavailable', failedChecks: [], checks: [] } });
    assert.deepEqual(snapshot(fixture.state), before);
    assert.equal(fs.existsSync(path.join(fixture.state, 'device-channel.json')), false);
    assert.equal(fs.existsSync(path.join(fixture.state, 'lifecycle.json')), false);
  }
});

test('native hosts reject extra official doctor fields with sanitized failure', { skip: process.platform !== 'win32' }, async t => {
  const fixture = await hostFixture(t), env = officialHostFixture(fixture);
  for (const args of [[], ['--browser-wake']]) {
    const result = await runHost(fixture, { version: 1, id: 'doctor-invalid', action: 'official-tunnel-doctor', command: 'private' },
      fixture.origin, args, env);
    assert.equal(result.code, 1); assert.equal(result.out.length, 0);
    assert.equal(result.error, 'device_bridge_unavailable\n');
  }
});

test('native hosts expose explicit official runtime adoption without starting an owner', { skip: process.platform !== 'win32' }, async t => {
  for (const args of [[], ['--browser-wake']]) {
    const fixture = await hostFixture(t), env = officialHostFixture(fixture);
    env.AGENT_CONTINUE_TUNNEL_CLIENT = process.execPath;
    const before = snapshot(fixture.state);
    const record = path.join(env.LOCALAPPDATA, 'AgentContinue', 'official-runtime.json');
    // Isolate the process census from other live Windows accounts in the test runner.
    const inspect = count => ['--import', 'data:text/javascript,' + encodeURIComponent(`
      import cp from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      const spawnSync = cp.spawnSync;
      cp.spawnSync = (file, args, options) => {
        if (args?.at(-1)?.includes('Get-Process tunnel-client')) {
          return { status: 0, stdout: JSON.stringify({ Count: ${count} }) };
        }
        return spawnSync(file, args, options);
      };
      syncBuiltinESMExports();
    `)];
    const request = { version: 1, id: args.length ? 'browser-adopt' : 'native-adopt', action: 'official-runtime-adopt' };
    const refused = await runHost(fixture, { ...request, id: request.id + '-multiple' }, fixture.origin, args, env, inspect(2));
    assert.equal(refused.code, 0, refused.error);
    const ambiguous = JSON.parse(refused.out.subarray(4).toString('utf8'));
    assert.equal(ambiguous.state.client, 'ambiguous');
    assert.equal(ambiguous.operation.status, 'not-executed');
    assert.equal(fs.existsSync(record), false);
    const result = await runHost(fixture, request, fixture.origin, args, env, inspect(1));
    assert.equal(result.code, 0, result.error);
    assert.equal(result.error, '');
    const response = JSON.parse(result.out.subarray(4).toString('utf8'));
    assert.deepEqual(Object.keys(response).sort(), ['action', 'id', 'ok', 'operation', 'state', 'version']);
    assert.equal(response.ok, true);
    assert.deepEqual(response.operation, { id: request.id, action: 'adopt', status: 'settled' });
    assert.equal(response.state.client, 'running');
    assert.equal(response.state.paused, false);
    assert.deepEqual(snapshot(fixture.state), before);
    assert.equal(fs.existsSync(record), true);
  }
});

test('native hosts expose bounded startup status without creating tasks or runtime state', { skip: process.platform !== 'win32' }, async t => {
  const fixture = await hostFixture(t), env = officialHostFixture(fixture);
  const request = { version: 1, id: 'startup-status', action: 'official-startup-status' };
  const before = snapshot(fixture.state);
  for (const args of [[], ['--browser-wake']]) {
    const result = await runHost(fixture, request, fixture.origin, args, env);
    assert.equal(result.code, 0, result.error);
    const response = JSON.parse(result.out.subarray(4).toString('utf8'));
    assert.deepEqual(response, { ...request, ok: true, state: { enabled: 'not-configured', task: 'not-observed',
      entry: 'not-observed', mechanism: 'none', helper: 'not-observed', profile: 'not-observed', user: 'not-observed' } });
    assert.deepEqual(snapshot(fixture.state), before);
  }
});

test('native startup operation lookup is read-only, correlated and scoped to the invocation bridge', { skip: process.platform !== 'win32' }, async t => {
  const fixture = await hostFixture(t), env = officialHostFixture(fixture);
  const dir = path.join(env.LOCALAPPDATA, 'AgentContinue');
  const startupFile = path.join(dir, 'official-runtime-startup.json');
  writeStartupOperation(startupFile, 'device-wake', 'lookup-exact', 'disable', 'settled');
  const before = snapshot(dir);
  const request = { version: 1, id: 'lookup-exact', action: 'official-startup-operation-status', startupAction: 'disable' };
  const valid = (query, operation) => ({ version: 1, id: query.id, action: query.action, ok: true, operation });
  for (const [query, args, expected] of [
    [request, ['--browser-wake'], { id: request.id, action: 'disable', status: 'settled' }],
    [request, [], null],
    [{ ...request, id: 'wrong-id' }, ['--browser-wake'], null],
    [{ ...request, startupAction: 'enable' }, ['--browser-wake'], null],
  ]) {
    const result = await runHost(fixture, query, fixture.origin, args, env);
    assert.equal(result.code, 0, result.error);
    assert.deepEqual(JSON.parse(result.out.subarray(4).toString('utf8')), valid(query, expected));
    assert.deepEqual(snapshot(dir), before);
  }
  for (const query of [{ ...request, startupAction: 'revoke' }, { ...request, path: 'C:\\other' }]) {
    const result = await runHost(fixture, query, fixture.origin, ['--browser-wake'], env);
    assert.equal(result.code, 1);
    assert.equal(result.out.length, 0);
    assert.deepEqual(snapshot(dir), before);
  }
});

for (const [mode, exitCode, expected] of [['complete', 0, 'settled'], ['interrupt', 78, 'unknown'], ['before-write', 79, 'not-executed']]) {
  test(`native startup receipt survives a lost reply and process replacement (${mode})`,
    { skip: process.platform !== 'win32' }, async t => {
      const fixture = await hostFixture(t), env = officialHostFixture(fixture);
      const producer = path.join(fixture.base, 'produce-receipt.mjs');
      const marker = path.join(fixture.base, 'simulated-startup-mutations');
      fs.writeFileSync(producer, `import fs from 'node:fs';
import path from 'node:path';
import { controlOfficialStartup, readOfficialStartupOperation } from './app/official-startup-runtime.mjs';
const mode = process.argv[2];
const root = path.join(process.env.LOCALAPPDATA, 'AgentContinue');
const startupFile = path.join(root, 'official-runtime-startup.json');
const profileSha256 = 'b'.repeat(64);
let task = null;
const result = await controlOfficialStartup('enable', {
  id: 'host-replacement', bridge: 'device-wake', startupFile,
  repairState: path.join(root, 'official-runtime.json'),
  helperPath: path.resolve('app', 'official-startup-maintenance.mjs'),
  currentSid: 'S-1-5-21-100-200-300-1001',
  readBinding: () => ({ paused: false, profileSha256 }),
  readTunnel: () => ({ configuration: 'configured', client: 'stopped' }),
  readTask: () => {
    if (mode === 'before-write') {
      const pending = readOfficialStartupOperation('host-replacement', 'enable', 'device-wake', startupFile);
      process.exit(pending?.status === 'in-progress' ? 79 : 1);
    }
    return task;
  },
  readEntry: () => null,
  executeEntry: () => { throw new Error('real startup shortcut must not be used'); },
  executeTask: (action, definition) => {
    if (action !== 'register') throw new Error('unexpected simulated task action');
    fs.appendFileSync('simulated-startup-mutations', '1', 'utf8');
    if (mode === 'interrupt') process.exit(78);
    task = { ...definition, state: 'Ready' };
  },
});
if (result.operation.status !== 'settled') process.exit(1);
// Deliberately do not send the result back to the browser.
`);
      const ran = spawnSync(process.execPath, [producer, mode], {
        cwd: fixture.base, env: { ...process.env, ...env }, windowsHide: true, encoding: 'utf8', timeout: 10000,
      });
      assert.equal(ran.status, exitCode, ran.stderr);
      assert.equal(ran.stdout, '');
      if (mode === 'before-write') assert.equal(fs.existsSync(marker), false);
      else assert.equal(fs.readFileSync(marker, 'utf8'), '1');
      const recovery = path.join(env.LOCALAPPDATA, 'AgentContinue');
      const startupFile = path.join(recovery, 'official-runtime-startup.json');
      if (mode === 'before-write') assert.equal(fs.existsSync(startupFile), false);
      else assert.equal(JSON.parse(fs.readFileSync(startupFile, 'utf8')).enabled, mode === 'complete');
      const before = snapshot(recovery);
      const request = { version: 1, id: 'host-replacement', action: 'official-startup-operation-status', startupAction: 'enable' };
      const result = await runHost(fixture, request, fixture.origin, ['--browser-wake'], env);
      assert.equal(result.code, 0, result.error);
      assert.deepEqual(JSON.parse(result.out.subarray(4).toString('utf8')), {
        version: 1, id: request.id, action: request.action, ok: true,
        operation: { id: request.id, action: 'enable', status: expected },
      });
      assert.deepEqual(snapshot(recovery), before);
      if (mode === 'before-write') assert.equal(fs.existsSync(marker), false);
      else assert.equal(fs.readFileSync(marker, 'utf8'), '1');
    });
}

test('native status reports an unknown startup binding after the saved profile changes', { skip: process.platform !== 'win32' }, async t => {
  const fixture = await hostFixture(t), env = officialHostFixture(fixture);
  const systemRoot = path.join(fixture.base, 'isolated-system-root');
  // Node initializes Windows cryptography before the fixture redirects native probes.
  const preload = 'data:text/javascript,' + encodeURIComponent(`process.env.SystemRoot = ${JSON.stringify(systemRoot)};`);
  const profile = path.join(env.APPDATA, 'tunnel-client', 'private-research.yaml');
  const profileSha256 = createHash('sha256').update(fs.readFileSync(profile)).digest('hex');
  const recovery = path.join(env.LOCALAPPDATA, 'AgentContinue');
  const helperPath = path.join(fixture.app, 'official-startup-maintenance.mjs');
  fs.mkdirSync(recovery);
  fs.writeFileSync(path.join(recovery, 'official-runtime.json'), JSON.stringify({
    format: 'agent-continue-official-runtime', version: 1, paused: false,
    alias: 'private-research', profileSha256, clientPath: process.execPath,
  }) + '\n');
  fs.writeFileSync(path.join(recovery, 'official-runtime-startup.json'), JSON.stringify({
    format: 'agent-continue-official-startup', version: 1, enabled: true, taskName: 'AgentContinue Official Runtime',
    nodePath: process.execPath, helperPath, helperSha256: createHash('sha256').update(fs.readFileSync(helperPath)).digest('hex'),
    userSid: 'S-1-5-21-100-200-300-1001', profileSha256,
  }) + '\n');
  const request = { version: 1, id: 'startup-status', action: 'official-startup-status' };
  const before = snapshot(recovery), runtimeBefore = snapshot(fixture.state);
  for (const [expected, args] of [['bound', []], ['unknown', ['--browser-wake']]]) {
    if (expected === 'unknown') fs.appendFileSync(profile, '\n');
    const profileBefore = fs.readFileSync(profile);
    const result = await runHost(fixture, request, fixture.origin, args, env, ['--import', preload]);
    assert.equal(result.code, 0, result.error);
    assert.equal(result.error, '');
    assert.equal(result.out.readUInt32LE(), result.out.length - 4);
    const response = JSON.parse(result.out.subarray(4).toString('utf8'));
    assert.equal(response.state.enabled, 'enabled');
    assert.equal(response.state.profile, expected);
    assert.equal(JSON.stringify(response).includes(fixture.base), false);
    assert.deepEqual(snapshot(recovery), before);
    assert.deepEqual(snapshot(fixture.state), runtimeBefore);
    assert.deepEqual(fs.readFileSync(profile), profileBefore);
  }
});

test('native hosts refuse startup enable without an adopted runtime and reject extra fields', { skip: process.platform !== 'win32' }, async t => {
  const fixture = await hostFixture(t), env = officialHostFixture(fixture);
  const request = { version: 1, id: 'startup-enable', action: 'official-startup-enable' };
  const result = await runHost(fixture, request, fixture.origin, [], env);
  assert.equal(result.code, 0, result.error);
  const response = JSON.parse(result.out.subarray(4).toString('utf8'));
  assert.deepEqual(response.operation, { id: request.id, action: 'enable', status: 'not-executed' });
  assert.equal(fs.existsSync(path.join(env.LOCALAPPDATA, 'AgentContinue', 'official-runtime-startup.json')), false);
  const malformed = await runHost(fixture, { ...request, command: 'private' }, fixture.origin, [], env);
  assert.equal(malformed.code, 1); assert.equal(malformed.out.length, 0);
  assert.equal(malformed.error, 'device_bridge_unavailable\n');
});

test('native hosts reject unenrolled official repair and malformed control requests', { skip: process.platform !== 'win32' }, async t => {
  const fixture = await hostFixture(t), env = officialHostFixture(fixture);
  env.AGENT_CONTINUE_TUNNEL_CLIENT = process.execPath;
  const repair = await runHost(fixture, { version: 1, id: 'unenrolled-repair', action: 'official-runtime-repair' }, fixture.origin, [], env);
  assert.equal(repair.code, 0, repair.error);
  const response = JSON.parse(repair.out.subarray(4).toString('utf8'));
  assert.deepEqual(response.operation, { id: 'unenrolled-repair', action: 'repair', status: 'not-executed' });
  assert.equal(response.state.paused, null);
  const malformed = await runHost(fixture, { version: 1, id: 'bad-adopt', action: 'official-runtime-adopt', command: 'private' }, fixture.origin, [], env);
  assert.equal(malformed.code, 1);
  assert.equal(malformed.out.length, 0);
  assert.equal(malformed.error, 'device_bridge_unavailable\n');
});

const officialStateKeys = ['mcp', 'mcpHealth', 'configuration', 'client', 'tunnel', 'paused', 'chatAuthorization'];
const missingOfficialState = { mcp: 'missing', mcpHealth: 'not-configured', configuration: 'missing', client: 'stopped',
  tunnel: 'not-configured', paused: null, chatAuthorization: 'not-observed' };

function officialFixture(t) {
  const { base } = scratch(t), profiles = path.join(base, 'official-profiles'), health = path.join(base, 'official-health');
  fs.mkdirSync(profiles); fs.mkdirSync(health);
  return { base, profiles, health };
}

function writeOfficialProfile(f, alias = 'private-research', changes = {}) {
  const healthFile = path.join(f.health, alias + '.url');
  const profile = {
    config_version: 1,
    control_plane: { base_url: 'https://api.openai.com', tunnel_id: 'tunnel_' + 'a'.repeat(32),
      api_key: 'file:C:/private/runtime.key' },
    health: { listen_addr: '127.0.0.1:0', url_file: healthFile },
    mcp: { commands: [{ channel: 'main', command: 'node C:/private/server.cjs' }] },
    ...changes,
  };
  fs.writeFileSync(path.join(f.profiles, alias + '.yaml'), JSON.stringify(profile) + '\n');
  return healthFile;
}

test('official client count distinguishes stopped, single and ambiguous instances', { skip: !api }, () => {
  assert.equal(api.officialClientStateFromCount(0), 'stopped');
  assert.equal(api.officialClientStateFromCount(1), 'running');
  assert.equal(api.officialClientStateFromCount(2), 'ambiguous');
  assert.equal(api.officialClientStateFromCount(-1), 'unknown');
});

test('missing official tunnel profiles are distinct from an Agent Continue installation', { skip: !api }, async t => {
  const f = officialFixture(t);
  const value = await api.readOfficialTunnelStatus({ profiles: f.profiles, health: f.health, inspectClient: () => 'stopped',
    fetch: () => assert.fail('missing profiles must not fetch') });
  assert.deepEqual(value, missingOfficialState);
  assert.deepEqual(Object.keys(value), officialStateKeys);
});

test('multiple official clients remain visible as ambiguous without changing the state schema', { skip: !api }, async t => {
  const f = officialFixture(t);
  const value = await api.readOfficialTunnelStatus({ profiles: f.profiles, health: f.health, inspectClient: () => 'ambiguous',
    fetch: () => assert.fail('missing profiles must not fetch') });
  assert.deepEqual(value, { ...missingOfficialState, client: 'ambiguous' });
  assert.deepEqual(Object.keys(value), officialStateKeys);
});

test('official profile readiness uses only bounded configuration and current-boot loopback health', { skip: !api }, async t => {
  const f = officialFixture(t), now = Date.now(), healthFile = writeOfficialProfile(f);
  fs.writeFileSync(healthFile, 'http://127.0.0.1:32123/\n');
  const calls = [];
  const value = await api.readOfficialTunnelStatus({ profiles: f.profiles, health: f.health, now: () => now, uptimeSeconds: () => 600,
    inspectClient: () => 'running', fetch: async (url, options) => {
      calls.push([String(url), options]);
      return String(url).endsWith('/health/mcp') ? mcpHealthResponse('discovered') : { status: 200, body: { cancel: () => {} } };
    } });
  assert.deepEqual(value, { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured', client: 'running',
    tunnel: 'ready', paused: null, chatAuthorization: 'not-observed' });
  assert.deepEqual(calls.map(call => call[0]), ['http://127.0.0.1:32123/readyz', 'http://127.0.0.1:32123/health/mcp']);
  assert.equal(calls[0][1].redirect, 'error');
  assert.equal(JSON.stringify(value).includes('private-research'), false);
  assert.equal(JSON.stringify(value).includes('runtime.key'), false);
  assert.equal(JSON.stringify(value).includes('32123'), false);
});

test('official status separates tunnel readiness from MCP initialization health', { skip: !api }, async t => {
  const f = officialFixture(t), healthFile = writeOfficialProfile(f);
  fs.writeFileSync(healthFile, 'http://127.0.0.1:32123/\n');
  for (const [state, expected] of [['failed', 'failed'], ['not_observed', 'idle'], ['initialized', 'ready'], ['server_discovered', 'ready'], ['discovered', 'ready']]) {
    const value = await api.readOfficialTunnelStatus({ profiles: f.profiles, health: f.health,
      inspectClient: () => 'running', fetch: async url => String(url).endsWith('/health/mcp')
        ? mcpHealthResponse(state) : { status: 200, body: { cancel: () => {} } } });
    assert.equal(value.tunnel, 'ready');
    assert.equal(value.mcpHealth, expected);
  }
});

test('official status fails closed on malformed or oversized MCP health without leaking it', { skip: !api }, async t => {
  const f = officialFixture(t), healthFile = writeOfficialProfile(f);
  fs.writeFileSync(healthFile, 'http://127.0.0.1:32123/\n');
  for (const [body, expected] of [
    ['not-json', 'unknown'],
    [JSON.stringify({ schema_version: 1, component: 'other', state: 'failed' }), 'unknown'],
    [JSON.stringify({ schema_version: 1, component: 'mcp', state: 'failed', private: 'C:\\private\\secret' }), 'failed'],
    ['x'.repeat(65537), 'unknown'],
  ]) {
    const value = await api.readOfficialTunnelStatus({ profiles: f.profiles, health: f.health,
      inspectClient: () => 'running', fetch: async url => String(url).endsWith('/health/mcp')
        ? new Response(body, { status: 200 }) : { status: 200, body: { cancel: () => {} } } });
    assert.equal(value.tunnel, 'ready');
    assert.equal(value.mcpHealth, expected);
    assert.equal(JSON.stringify(value).includes('private'), false);
  }
});

test('official profile readiness accepts the user-level XDG state root', { skip: !api }, async t => {
  const f = officialFixture(t), userRoot = path.join(f.base, 'user-home');
  const health = path.join(userRoot, '.local', 'state', 'tunnel-client', 'health');
  fs.mkdirSync(health, { recursive: true });
  const healthFile = writeOfficialProfile({ profiles: f.profiles, health });
  fs.writeFileSync(healthFile, 'http://127.0.0.1:32123/\n');
  const value = await api.readOfficialTunnelStatus({ profiles: f.profiles,
    health: path.join(f.base, 'unused-health'), env: { USERPROFILE: userRoot }, inspectClient: () => 'running',
    fetch: async url => String(url).endsWith('/health/mcp') ? mcpHealthResponse('discovered') : { status: 200, body: { cancel: () => {} } } });
  assert.deepEqual(value, { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured', client: 'running',
    tunnel: 'ready', paused: null, chatAuthorization: 'not-observed' });
});

test('official profile health is stale after boot and unsafe endpoints are never fetched', { skip: !api }, async t => {
  const f = officialFixture(t), now = Date.now(), healthFile = writeOfficialProfile(f);
  fs.writeFileSync(healthFile, 'http://127.0.0.1:32123/\n');
  const old = new Date(now - 700_000); fs.utimesSync(healthFile, old, old);
  let fetched = 0;
  const stale = await api.readOfficialTunnelStatus({ profiles: f.profiles, health: f.health, now: () => now, uptimeSeconds: () => 600,
    inspectClient: () => 'running', fetch: async () => { fetched++; return { status: 200 }; } });
  assert.equal(stale.tunnel, 'stale'); assert.equal(fetched, 1);
  for (const text of ['https://example.invalid/\n', 'http://127.0.0.1:32123/private\n',
    'http://user:pass@127.0.0.1:32123/\n', 'x'.repeat(3000)]) {
    fs.writeFileSync(healthFile, text);
    const value = await api.readOfficialTunnelStatus({ profiles: f.profiles, health: f.health, inspectClient: () => 'running',
      fetch: async () => { fetched++; return { status: 200 }; } });
    assert.equal(value.tunnel, 'unknown');
  }
  assert.equal(fetched, 1);
});

test('official profile validation fails closed and never follows health paths outside its state root', { skip: !api }, async t => {
  const f = officialFixture(t);
  for (const change of [
    { config_version: 2 },
    { control_plane: { base_url: 'https://example.invalid', tunnel_id: 'tunnel_' + 'a'.repeat(32), api_key: 'file:key' } },
    { mcp: { commands: [] } },
    { health: { listen_addr: '0.0.0.0:0', url_file: path.join(f.health, 'private-research.url') } },
  ]) {
    writeOfficialProfile(f, 'private-research', change);
    const value = await api.readOfficialTunnelStatus({ profiles: f.profiles, health: f.health, inspectClient: () => 'unknown',
      fetch: () => assert.fail('invalid profile must not fetch') });
    assert.equal(value.configuration, 'invalid');
    assert.equal(value.tunnel, 'unknown');
  }
  const outside = path.join(f.base, 'outside.url');
  fs.writeFileSync(outside, 'http://127.0.0.1:32123/\n');
  writeOfficialProfile(f, 'private-research', { health: { listen_addr: '127.0.0.1:0', url_file: outside } });
  const value = await api.readOfficialTunnelStatus({ profiles: f.profiles, health: f.health, inspectClient: () => 'unknown',
    fetch: () => assert.fail('outside health path must not be fetched') });
  assert.equal(value.configuration, 'invalid');
});

test('official diagnostics share one bounded health-probe budget across profiles', { skip: !api }, async t => {
  const f = officialFixture(t);
  for (let index = 0; index < 4; index++) {
    const alias = 'profile-' + index, healthFile = writeOfficialProfile(f, alias);
    fs.writeFileSync(healthFile, 'http://127.0.0.1:' + (32123 + index) + '/\n');
  }
  let calls = 0;
  const started = Date.now();
  const value = await api.readOfficialTunnelStatus({ profiles: f.profiles, health: f.health,
    inspectClient: () => 'stopped', diagnosticTimeoutMs: 100,
    fetch: (url, options) => new Promise((resolve, reject) => {
      calls++;
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
    }),
  });
  assert.ok(Date.now() - started < 1000, 'health probes must finish within the diagnostic budget');
  assert.ok(calls > 0 && calls <= 4);
  assert.equal(value.configuration, 'configured');
  assert.equal(value.client, 'stopped');
});

test('official tunnel diagnostics do not mutate profiles or health files', { skip: !api }, async t => {
  const f = officialFixture(t), healthFile = writeOfficialProfile(f);
  fs.writeFileSync(healthFile, 'http://127.0.0.1:32123/\n');
  const beforeProfiles = snapshot(f.profiles), beforeHealth = snapshot(f.health);
  await api.readOfficialTunnelStatus({ profiles: f.profiles, health: f.health, inspectClient: () => 'running',
    fetch: async () => ({ status: 503, body: { cancel: () => {} } }) });
  assert.deepEqual(snapshot(f.profiles), beforeProfiles);
  assert.deepEqual(snapshot(f.health), beforeHealth);
});

function officialRepairFixture(t) {
  const f = officialFixture(t);
  f.stateRoot = path.join(f.base, 'agent-continue-official');
  f.repairState = path.join(f.stateRoot, 'official-runtime.json');
  f.clientPath = path.join(f.base, 'tunnel-client.exe');
  fs.writeFileSync(f.clientPath, 'SYNTHETIC_CLIENT');
  return f;
}

function officialRepairOptions(f, overrides = {}) {
  return {
    platform: 'win32', env: {}, profiles: f.profiles, health: f.health,
    repairState: f.repairState, clientPath: f.clientPath,
    inspectClient: () => 'running',
    fetch: async url => String(url).endsWith('/health/mcp')
      ? new Response(JSON.stringify({ schema_version: 1, component: 'mcp', state: 'discovered' }), { status: 200 })
      : { status: 200, body: { cancel: () => {} } },
    now: () => Date.now(), uptimeSeconds: () => 600,
    spawn: () => assert.fail('unexpected official runtime spawn'),
    ...overrides,
  };
}

function fakeOfficialChild({ onExit, status = 0 } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => true;
  queueMicrotask(() => {
    onExit?.();
    child.emit('exit', status, null);
  });
  return child;
}

function mcpHealthResponse(state) {
  return new Response(JSON.stringify({ schema_version: 1, component: 'mcp', state }), { status: 200 });
}

test('official runtime control exists and adoption binds one profile without starting it', { skip: !api }, async t => {
  assert.equal(typeof api.controlOfficialRuntime, 'function');
  const f = officialRepairFixture(t);
  writeOfficialProfile(f);
  let spawns = 0;
  const result = await api.controlOfficialRuntime('adopt', officialRepairOptions(f, {
    id: 'adopt-one', spawn: () => { spawns++; },
  }));
  assert.deepEqual(result.operation, { id: 'adopt-one', action: 'adopt', status: 'settled' });
  assert.equal(result.state.paused, false);
  assert.equal(spawns, 0);
  const record = fs.readFileSync(f.repairState, 'utf8');
  assert.equal(record.includes('runtime.key'), false);
  assert.equal(record.includes('server.cjs'), false);
  assert.equal(record.includes('tunnel_' + 'a'.repeat(32)), false);
  const status = await api.readOfficialTunnelStatus({
    platform: 'win32', env: {}, profiles: f.profiles, health: f.health,
    repairState: f.repairState, inspectClient: () => 'running',
    fetch: async () => ({ status: 200, body: { cancel: () => {} } }),
  });
  assert.equal(status.paused, false);
});

test('official status distinguishes a lost profile directory from a fresh device', { skip: !api }, async t => {
  const f = officialRepairFixture(t);
  let inspections = 0;
  const read = () => api.readOfficialTunnelStatus({
    platform: 'win32', env: {}, profiles: path.join(f.profiles, 'absent'), health: f.health,
    repairState: f.repairState, inspectClient: () => { inspections++; return 'running'; }, fetch: assert.fail,
  });
  assert.equal((await read()).configuration, 'missing');
  assert.equal(inspections, 1);
  writeOfficialProfile(f);
  const adopted = await api.controlOfficialRuntime('adopt', officialRepairOptions(f, { id: 'bind-lost' }));
  assert.equal(adopted.operation.status, 'settled');
  const before = fs.readFileSync(f.repairState);
  const status = await read();
  assert.equal(status.configuration, 'invalid');
  assert.equal(status.client, 'unknown');
  assert.equal(inspections, 1);
  assert.equal(status.mcp, 'invalid');
  assert.equal(status.tunnel, 'unknown');
  assert.deepEqual(fs.readFileSync(f.repairState), before);
});

test('official status cannot substitute another ready profile for the saved binding', { skip: !api }, async t => {
  const f = officialRepairFixture(t);
  const boundHealth = writeOfficialProfile(f);
  const adopted = await api.controlOfficialRuntime('adopt', officialRepairOptions(f, { id: 'bind-status' }));
  assert.equal(adopted.operation.status, 'settled');
  fs.writeFileSync(boundHealth, 'http://127.0.0.1:32123/\n');
  fs.writeFileSync(writeOfficialProfile(f, 'another-device'), 'http://127.0.0.1:32124/\n');
  const calls = [];
  const status = await api.readOfficialTunnelStatus({
    platform: 'win32', env: {}, profiles: f.profiles, health: f.health,
    repairState: f.repairState, inspectClient: () => 'running',
    fetch: async url => {
      calls.push(String(url));
      if (url.pathname === '/health/mcp') return mcpHealthResponse('discovered');
      return { status: url.port === '32123' ? 503 : 200 };
    },
  });
  assert.equal(status.tunnel, 'unreachable');
  assert.equal(status.mcpHealth, 'unknown');
  assert.deepEqual(calls, ['http://127.0.0.1:32123/readyz']);
});

test('official status does not probe a saved profile whose bytes have changed', { skip: !api }, async t => {
  const f = officialRepairFixture(t);
  const healthFile = writeOfficialProfile(f);
  const adopted = await api.controlOfficialRuntime('adopt', officialRepairOptions(f, { id: 'bind-before-change' }));
  assert.equal(adopted.operation.status, 'settled');
  fs.appendFileSync(path.join(f.profiles, 'private-research.yaml'), '\n');
  fs.writeFileSync(healthFile, 'http://127.0.0.1:32123/\n');
  let calls = 0;
  const status = await api.readOfficialTunnelStatus({
    platform: 'win32', env: {}, profiles: f.profiles, health: f.health,
    repairState: f.repairState, inspectClient: () => { calls++; return 'running'; },
    fetch: async url => {
      calls++;
      return url.pathname === '/health/mcp' ? mcpHealthResponse('discovered') : { status: 200 };
    },
  });
  assert.equal(status.configuration, 'invalid');
  assert.equal(status.tunnel, 'unknown');
  assert.equal(status.client, 'unknown');
  assert.equal(calls, 0);
});

for (const [label, bytes] of [['absent', undefined], ['empty', ''], ['truncated', '{']]) {
  test(`official status distinguishes saved binding evidence: ${label}`, { skip: !api }, async t => {
    const f = officialRepairFixture(t);
    fs.writeFileSync(writeOfficialProfile(f), 'http://127.0.0.1:32123/\n');
    if (bytes !== undefined) {
      fs.mkdirSync(f.stateRoot);
      fs.writeFileSync(f.repairState, bytes);
    }
    const calls = [];
    const status = await api.readOfficialTunnelStatus({
      platform: 'win32', env: {}, profiles: f.profiles, health: f.health,
      repairState: f.repairState, inspectClient: () => 'running',
      fetch: async url => {
        calls.push(url.pathname);
        return url.pathname === '/health/mcp' ? mcpHealthResponse('discovered') : { status: 200 };
      },
    });
    assert.equal(status.paused, null);
    if (bytes === undefined) {
      assert.equal(status.tunnel, 'ready');
      assert.deepEqual(calls, ['/readyz', '/health/mcp']);
      assert.equal(fs.existsSync(f.repairState), false);
    } else {
      assert.equal(status.configuration, 'invalid');
      assert.equal(status.client, 'unknown');
      assert.equal(status.tunnel, 'unknown');
      assert.deepEqual(calls, []);
      assert.equal(fs.readFileSync(f.repairState, 'utf8'), bytes);
    }
  });
}

test('official runtime revoke and explicit adopt snapshots satisfy acceptance verification', { skip: !api }, async t => {
  const f = officialRepairFixture(t);
  writeOfficialProfile(f);
  await api.controlOfficialRuntime('adopt', officialRepairOptions(f, { id: 'acceptance-initial-adopt' }));
  const revoked = await api.controlOfficialRuntime('revoke', officialRepairOptions(f, {
    id: 'acceptance-revoke', inspectClient: () => 'stopped', spawn: () => fakeOfficialChild(),
  }));
  assert.deepEqual(revoked.operation, { id: 'acceptance-revoke', action: 'revoke', status: 'settled' });
  const operationFile = path.join(f.stateRoot, 'official-runtime-operation.json');
  const capture = (phase, control, operation) => JSON.stringify({
    format: 'agent-continue-official-control-capture', version: 1, phase,
    observedAt: phase === 'revoked' ? '2026-11-29T12:00:00.000Z' : '2026-11-29T12:00:01.000Z',
    operationId: JSON.parse(operation).id,
    controlSha256: createHash('sha256').update(control).digest('hex'),
    operationSha256: createHash('sha256').update(operation).digest('hex'),
  }) + '\n';
  const revokedSnapshot = {
    control: fs.readFileSync(f.repairState, 'utf8'),
    operation: fs.readFileSync(operationFile, 'utf8'),
  };
  revokedSnapshot.capture = capture('revoked', revokedSnapshot.control, revokedSnapshot.operation);
  const recovered = await api.controlOfficialRuntime('adopt', officialRepairOptions(f, {
    id: 'acceptance-recovery-adopt', inspectClient: () => 'stopped', spawn: () => assert.fail('adopt must not spawn'),
  }));
  assert.deepEqual(recovered.operation, { id: 'acceptance-recovery-adopt', action: 'adopt', status: 'settled' });
  const recoveredSnapshot = {
    control: fs.readFileSync(f.repairState, 'utf8'),
    operation: fs.readFileSync(operationFile, 'utf8'),
  };
  recoveredSnapshot.capture = capture('recovered', recoveredSnapshot.control, recoveredSnapshot.operation);
  const acceptance = verifyOfficialControlSnapshots({
    revokeOperationId: 'acceptance-revoke', recoveryOperationId: 'acceptance-recovery-adopt',
    revoked: revokedSnapshot, recovered: recoveredSnapshot,
  });
  assert.equal(acceptance.ok, true, JSON.stringify(acceptance));
  assert.deepEqual(acceptance.checks.map(check => check.name),
    ['revoked', 'recovered', 'binding-stable', 'revoked-capture', 'recovered-capture', 'capture-order']);
});

test('official runtime re-adoption reuses the bound client after revoke stops discovery', { skip: !api }, async t => {
  const f = officialRepairFixture(t);
  writeOfficialProfile(f);
  await api.controlOfficialRuntime('adopt', officialRepairOptions(f, { id: 'adopt-before-client-loss' }));
  const revoked = await api.controlOfficialRuntime('revoke', officialRepairOptions(f, {
    id: 'revoke-before-client-loss', inspectClient: () => 'stopped', spawn: () => fakeOfficialChild(),
  }));
  assert.equal(revoked.operation.status, 'settled');
  const recovered = await api.controlOfficialRuntime('adopt', officialRepairOptions(f, {
    id: 'adopt-after-client-loss', clientPath: null, discoverClient: async () => null,
    inspectClient: () => 'stopped', spawn: () => assert.fail('re-adoption must not spawn'),
  }));
  assert.deepEqual(recovered.operation, { id: 'adopt-after-client-loss', action: 'adopt', status: 'settled' });
  assert.equal(recovered.state.paused, false);
});

test('official runtime adoption rejects missing, multiple or invalid profiles', { skip: !api }, async t => {
  const f = officialRepairFixture(t);
  for (const count of [0, 2]) {
    if (count === 2) {
      writeOfficialProfile(f, 'first');
      writeOfficialProfile(f, 'second');
    }
    const result = await api.controlOfficialRuntime('adopt', officialRepairOptions(f, { id: 'adopt-' + count }));
    assert.equal(result.operation.status, 'not-executed');
    assert.equal(fs.existsSync(f.repairState), false);
  }
  writeOfficialProfile(f, 'private-research', { config_version: 2 });
  const invalid = await api.controlOfficialRuntime('adopt', officialRepairOptions(f, { id: 'adopt-invalid' }));
  assert.equal(invalid.operation.status, 'not-executed');
  assert.equal(fs.existsSync(f.repairState), false);
});

test('official runtime adoption rejects profiles that repair cannot reproduce', { skip: !api }, async t => {
  const f = officialRepairFixture(t);
  writeOfficialProfile(f, 'private-research', { mcp: { commands: [
    { channel: 'main', command: 'node C:/private/first.cjs' },
    { channel: 'secondary', command: 'node C:/private/second.cjs' },
  ] } });
  const result = await api.controlOfficialRuntime('adopt', officialRepairOptions(f, { id: 'adopt-multi-command' }));
  assert.equal(result.operation.status, 'not-executed');
  assert.equal(fs.existsSync(f.repairState), false);
});

test('official runtime adoption refuses ambiguous client instances', { skip: !api }, async t => {
  const f = officialRepairFixture(t);
  writeOfficialProfile(f);
  const result = await api.controlOfficialRuntime('adopt', officialRepairOptions(f, {
    id: 'adopt-ambiguous', inspectClient: () => 'ambiguous', spawn: () => assert.fail('ambiguous adoption must not spawn'),
  }));
  assert.equal(result.operation.status, 'not-executed');
  assert.equal(result.state.client, 'ambiguous');
  assert.equal(fs.existsSync(f.repairState), false);
});

test('official runtime repair requires explicit adoption and never invents credentials', { skip: !api }, async t => {
  const f = officialRepairFixture(t);
  writeOfficialProfile(f);
  let spawns = 0;
  const result = await api.controlOfficialRuntime('repair', officialRepairOptions(f, {
    id: 'repair-unenrolled', spawn: () => { spawns++; },
  }));
  assert.equal(result.operation.status, 'not-executed');
  assert.equal(result.state.paused, null);
  assert.equal(spawns, 0);
  assert.equal(fs.existsSync(f.repairState), false);
});

test('official runtime repair reuses the bound profile, tunnel and device-side key reference', { skip: !api }, async t => {
  const f = officialRepairFixture(t), healthFile = writeOfficialProfile(f);
  await api.controlOfficialRuntime('adopt', officialRepairOptions(f, { id: 'adopt-repair' }));
  const calls = [];
  const result = await api.controlOfficialRuntime('repair', officialRepairOptions(f, {
    id: 'repair-one', inspectClient: () => 'stopped',
    spawn: (command, args, options) => {
      calls.push({ command, args, options });
      fs.writeFileSync(healthFile, 'http://127.0.0.1:32123/\n');
      return fakeOfficialChild();
    },
  }));
  assert.deepEqual(result.operation, { id: 'repair-one', action: 'repair', status: 'settled' });
  assert.equal(result.state.tunnel, 'ready');
  assert.equal(result.state.paused, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, f.clientPath);
  assert.equal(calls[0].options.shell, false);
  assert.equal(calls[0].options.windowsHide, true);
  assert.equal(Object.hasOwn(calls[0].options.env, 'OPENAI_ADMIN_KEY'), false);
  assert.equal(Object.hasOwn(calls[0].options.env, 'CONTROL_PLANE_API_KEY'), false);
  const args = calls[0].args;
  assert.equal(args[0], 'runtimes');
  assert.equal(args[1], 'connect');
  assert.equal(args.at(-1), '--json');
  assert.equal(args[args.indexOf('--alias') + 1], 'private-research');
  assert.equal(args[args.indexOf('--profile') + 1], 'private-research');
  assert.equal(args[args.indexOf('--tunnel-id') + 1], 'tunnel_' + 'a'.repeat(32));
  assert.equal(args[args.indexOf('--runtime-api-key') + 1], 'file:C:/private/runtime.key');
  assert.equal(args[args.indexOf('--mcp-command') + 1], 'node C:/private/server.cjs');
  assert.equal(args.includes('--organization-id'), false);
  assert.equal(JSON.stringify(result).includes('runtime.key'), false);
  assert.equal(JSON.stringify(result).includes('server.cjs'), false);
});

test('official runtime repair does not settle when the tunnel is ready but MCP health failed', { skip: !api }, async t => {
  const f = officialRepairFixture(t), healthFile = writeOfficialProfile(f);
  await api.controlOfficialRuntime('adopt', officialRepairOptions(f, { id: 'adopt-mcp-failed' }));
  const result = await api.controlOfficialRuntime('repair', officialRepairOptions(f, {
    id: 'repair-mcp-failed', inspectClient: () => 'stopped', readyTimeoutMs: 1000, pollIntervalMs: 10,
    fetch: async url => String(url).endsWith('/health/mcp') ? mcpHealthResponse('failed') : { status: 200, body: { cancel: () => {} } },
    spawn: (command, args) => { fs.writeFileSync(healthFile, 'http://127.0.0.1:32123/\n'); return fakeOfficialChild(); },
  }));
  assert.deepEqual(result.operation, { id: 'repair-mcp-failed', action: 'repair', status: 'unknown' });
  const journal = JSON.parse(fs.readFileSync(path.join(f.stateRoot, 'official-runtime-operation.json'), 'utf8'));
  assert.equal(journal.status, 'unknown');
});

test('official runtime repair stops a ready-tunnel client only after MCP health fails twice', { skip: !api }, async t => {
  const f = officialRepairFixture(t), healthFile = writeOfficialProfile(f);
  fs.writeFileSync(healthFile, 'http://127.0.0.1:32123/\n');
  await api.controlOfficialRuntime('adopt', officialRepairOptions(f, { id: 'adopt-mcp-running-failed' }));
  let client = 'running', mcp = 'failed';
  const calls = [];
  const result = await api.controlOfficialRuntime('repair', officialRepairOptions(f, {
    id: 'repair-mcp-running-failed', inspectClient: () => client,
    fetch: async url => String(url).endsWith('/health/mcp') ? mcpHealthResponse(mcp) : { status: 200, body: { cancel: () => {} } },
    spawn: (command, args) => {
      calls.push(args);
      if (args[1] === 'stop') { client = 'stopped'; return fakeOfficialChild(); }
      client = 'running'; mcp = 'discovered'; return fakeOfficialChild();
    },
  }));
  assert.deepEqual(result.operation, { id: 'repair-mcp-running-failed', action: 'repair', status: 'settled' });
  assert.deepEqual(calls.map(args => args.slice(0, 2)), [['runtimes', 'stop'], ['runtimes', 'connect']]);
});

test('official runtime repair leaves an idle MCP session alone', { skip: !api }, async t => {
  const f = officialRepairFixture(t), healthFile = writeOfficialProfile(f);
  fs.writeFileSync(healthFile, 'http://127.0.0.1:32123/\n');
  await api.controlOfficialRuntime('adopt', officialRepairOptions(f, { id: 'adopt-mcp-idle' }));
  const result = await api.controlOfficialRuntime('repair', officialRepairOptions(f, {
    id: 'repair-mcp-idle', inspectClient: () => 'running',
    fetch: async url => String(url).endsWith('/health/mcp') ? mcpHealthResponse('not_observed') : { status: 200, body: { cancel: () => {} } },
    spawn: () => assert.fail('an idle MCP session must not trigger a restart'),
  }));
  assert.equal(result.operation.status, 'not-executed');
});

test('official runtime repair refuses running or ambiguous clients instead of creating another stdio instance', { skip: !api }, async t => {
  const f = officialRepairFixture(t);
  writeOfficialProfile(f);
  await api.controlOfficialRuntime('adopt', officialRepairOptions(f, { id: 'adopt-repair-guard' }));
  for (const client of ['running', 'ambiguous', 'unknown']) {
    const result = await api.controlOfficialRuntime('repair', officialRepairOptions(f, {
      id: 'repair-guard-' + client, inspectClient: () => client,
      spawn: () => assert.fail('non-stopped client must not spawn'),
    }));
    assert.equal(result.operation.status, 'not-executed');
    assert.equal(result.state.client, client);
  }
});

for (const [name, stale] of [['unreachable', false], ['stale', true]]) {
  test(`official runtime repair stops a single ${name} client before reconnecting`, { skip: !api }, async t => {
    const f = officialRepairFixture(t), healthFile = writeOfficialProfile(f);
    fs.writeFileSync(healthFile, 'http://127.0.0.1:32123/\n');
    if (stale) {
      const old = new Date(Date.now() - 700000); fs.utimesSync(healthFile, old, old);
    }
    await api.controlOfficialRuntime('adopt', officialRepairOptions(f, { id: 'adopt-' + name }));
    let client = 'running', healthy = false;
    const calls = [];
    const result = await api.controlOfficialRuntime('repair', officialRepairOptions(f, {
      id: 'repair-' + name, inspectClient: () => client,
      fetch: async url => String(url).endsWith('/health/mcp')
        ? healthy ? mcpHealthResponse('discovered') : new Response('', { status: 503 })
        : { status: healthy ? 200 : 503, body: { cancel: () => {} } },
      spawn: (command, args) => {
        calls.push(args);
        if (args[1] === 'stop') { client = 'stopped'; return fakeOfficialChild(); }
        healthy = true; client = 'running'; fs.utimesSync(healthFile, new Date(), new Date());
        return fakeOfficialChild();
      },
    }));
    assert.deepEqual(result.operation, { id: 'repair-' + name, action: 'repair', status: 'settled' });
    assert.equal(result.state.client, 'running');
    assert.equal(result.state.tunnel, 'ready');
    assert.deepEqual(calls.map(args => args.slice(0, 2)), [['runtimes', 'stop'], ['runtimes', 'connect']]);
    assert.equal(calls[0][2], 'private-research');
    assert.equal(calls[0].at(-1), '--json');
  });
}

test('official runtime repair never stops a ready client or an unknown health state', { skip: !api }, async t => {
  const f = officialRepairFixture(t), healthFile = writeOfficialProfile(f);
  await api.controlOfficialRuntime('adopt', officialRepairOptions(f, { id: 'adopt-repair-health-guard' }));
  fs.writeFileSync(healthFile, 'http://127.0.0.1:32123/\n');
  for (const [name, text, status] of [
    ['ready', 'http://127.0.0.1:32123/\n', 200],
    ['unknown', 'https://example.invalid/\n', 200],
  ]) {
    fs.writeFileSync(healthFile, text);
    const result = await api.controlOfficialRuntime('repair', officialRepairOptions(f, {
      id: 'repair-health-' + name, inspectClient: () => 'running',
      fetch: async () => ({ status, body: { cancel: () => {} } }),
      spawn: () => assert.fail(name + ' client must not be stopped'),
    }));
    assert.equal(result.operation.status, 'not-executed');
    assert.equal(result.state.tunnel, name);
  }
});

test('official runtime repair requires two consecutive unhealthy observations before stopping', { skip: !api }, async t => {
  const f = officialRepairFixture(t), healthFile = writeOfficialProfile(f);
  fs.writeFileSync(healthFile, 'http://127.0.0.1:32123/\n');
  await api.controlOfficialRuntime('adopt', officialRepairOptions(f, { id: 'adopt-repair-transient' }));
  let reads = 0;
  const result = await api.controlOfficialRuntime('repair', officialRepairOptions(f, {
    id: 'repair-transient', inspectClient: () => 'running',
    fetch: async () => ({ status: ++reads === 1 ? 503 : 200, body: { cancel: () => {} } }),
    spawn: () => assert.fail('a recovered client must not be stopped'),
  }));
  assert.equal(result.operation.status, 'not-executed');
  assert.equal(result.state.tunnel, 'ready');
  assert.ok(reads >= 2);
});

test('login recovery never replaces a runtime that started before the repair lock was acquired', { skip: !api }, async t => {
  const f = officialRepairFixture(t), healthFile = writeOfficialProfile(f);
  fs.writeFileSync(healthFile, 'http://127.0.0.1:32123/\n');
  await api.controlOfficialRuntime('adopt', officialRepairOptions(f, { id: 'adopt-login-start-only' }));
  const journal = path.join(f.stateRoot, 'official-runtime-operation.json');
  const before = fs.readFileSync(journal);
  const requests = [];
  for (const client of ['running', 'unknown']) {
    const result = await api.controlOfficialRuntime('repair', officialRepairOptions(f, {
      id: 'startup-race-' + client, startOnly: true, inspectClient: () => client,
      fetch: async () => new Response('', { status: 503 }),
      spawn: (...args) => { requests.push(args); return fakeOfficialChild(); },
    }));
    assert.equal(result.operation.status, 'not-executed');
    assert.deepEqual(fs.readFileSync(journal), before);
  }
  assert.deepEqual(requests, []);
});

test('login recovery can connect a stopped runtime without issuing stop', { skip: !api }, async t => {
  const f = officialRepairFixture(t), healthFile = writeOfficialProfile(f);
  fs.writeFileSync(healthFile, 'http://127.0.0.1:32123/\n');
  await api.controlOfficialRuntime('adopt', officialRepairOptions(f, { id: 'adopt-start-only-stopped' }));
  let client = 'stopped';
  const calls = [];
  const result = await api.controlOfficialRuntime('repair', officialRepairOptions(f, {
    id: 'startup-connect', startOnly: true, inspectClient: () => client,
    spawn: (_command, args) => {
      calls.push(args.slice(0, 2));
      client = 'running';
      fs.utimesSync(healthFile, new Date(), new Date());
      return fakeOfficialChild();
    },
  }));
  assert.equal(result.operation.status, 'settled');
  assert.deepEqual(calls, [['runtimes', 'connect']]);
});

test('official runtime repair rechecks revocation before stopping an unhealthy client', { skip: !api }, async t => {
  const f = officialRepairFixture(t), healthFile = writeOfficialProfile(f);
  fs.writeFileSync(healthFile, 'http://127.0.0.1:32123/\n');
  await api.controlOfficialRuntime('adopt', officialRepairOptions(f, { id: 'adopt-repair-revocation-race' }));
  let reads = 0;
  const result = await api.controlOfficialRuntime('repair', officialRepairOptions(f, {
    id: 'repair-revocation-race', inspectClient: () => 'running',
    fetch: async () => {
      if (++reads === 2) {
        const record = JSON.parse(fs.readFileSync(f.repairState, 'utf8'));
        record.paused = true;
        fs.writeFileSync(f.repairState, JSON.stringify(record) + '\n');
      }
      return { status: 503, body: { cancel: () => {} } };
    },
    spawn: () => assert.fail('revocation observed before stop must prevent mutation'),
  }));
  assert.equal(result.operation.status, 'not-executed');
  assert.equal(result.state.paused, true);
  assert.ok(reads >= 2);
});

test('official runtime repair remains unknown when reconnect cannot start after a verified stop', { skip: !api }, async t => {
  const f = officialRepairFixture(t), healthFile = writeOfficialProfile(f);
  fs.writeFileSync(healthFile, 'http://127.0.0.1:32123/\n');
  await api.controlOfficialRuntime('adopt', officialRepairOptions(f, { id: 'adopt-partial-repair' }));
  let client = 'running';
  const calls = [];
  const result = await api.controlOfficialRuntime('repair', officialRepairOptions(f, {
    id: 'repair-partial', inspectClient: () => client,
    fetch: async () => ({ status: 503, body: { cancel: () => {} } }),
    spawn: (command, args) => {
      calls.push(args);
      if (args[1] === 'stop') { client = 'stopped'; return fakeOfficialChild(); }
      throw new Error('SYNTHETIC_PRIVATE_SPAWN_ERROR');
    },
  }));
  assert.deepEqual(result.operation, { id: 'repair-partial', action: 'repair', status: 'unknown' });
  assert.deepEqual(calls.map(args => args.slice(0, 2)), [['runtimes', 'stop'], ['runtimes', 'connect']]);
  const journal = JSON.parse(fs.readFileSync(path.join(f.stateRoot, 'official-runtime-operation.json'), 'utf8'));
  assert.equal(journal.status, 'unknown');
});

for (const [name, spawn, inspect] of [
  ['failed-stop', () => fakeOfficialChild({ status: 1 }), () => 'running'],
  ['unverified-stop', () => fakeOfficialChild(), () => 'running'],
  ['spawn-error', () => { throw new Error('SYNTHETIC_PRIVATE_SPAWN_ERROR'); }, () => 'running'],
]) {
  test(`official runtime repair remains unknown after ${name} and never reconnects`, { skip: !api }, async t => {
    const f = officialRepairFixture(t), healthFile = writeOfficialProfile(f);
    fs.writeFileSync(healthFile, 'http://127.0.0.1:32123/\n');
    await api.controlOfficialRuntime('adopt', officialRepairOptions(f, { id: 'adopt-' + name }));
    const calls = [];
    const result = await api.controlOfficialRuntime('repair', officialRepairOptions(f, {
      id: 'repair-' + name, inspectClient: inspect,
      fetch: async () => ({ status: 503, body: { cancel: () => {} } }),
      spawn: (command, args) => { calls.push(args); return spawn(); },
    }));
    assert.deepEqual(result.operation, { id: 'repair-' + name, action: 'repair', status: 'unknown' });
    assert.deepEqual(calls.map(args => args.slice(0, 2)), [['runtimes', 'stop']]);
    const journal = JSON.parse(fs.readFileSync(path.join(f.stateRoot, 'official-runtime-operation.json'), 'utf8'));
    assert.equal(journal.status, 'unknown');
  });
}

test('official runtime revocation persists, blocks repair and requires explicit re-adoption', { skip: !api }, async t => {
  const f = officialRepairFixture(t);
  writeOfficialProfile(f);
  await api.controlOfficialRuntime('adopt', officialRepairOptions(f, { id: 'adopt-revoke' }));
  const calls = [];
  let client = 'running';
  const revoked = await api.controlOfficialRuntime('revoke', officialRepairOptions(f, {
    id: 'revoke-one', inspectClient: () => client,
    spawn: (command, args) => {
      calls.push({ command, args });
      client = 'stopped';
      return fakeOfficialChild();
    },
  }));
  assert.deepEqual(revoked.operation, { id: 'revoke-one', action: 'revoke', status: 'settled' });
  assert.equal(revoked.state.paused, true);
  assert.equal(calls[0].args[0], 'runtimes');
  assert.equal(calls[0].args[1], 'stop');
  const before = fs.readFileSync(f.repairState, 'utf8');
  const blocked = await api.controlOfficialRuntime('repair', officialRepairOptions(f, {
    id: 'repair-blocked', spawn: () => assert.fail('revoked runtime must not start'),
  }));
  assert.equal(blocked.operation.status, 'not-executed');
  assert.equal(blocked.state.paused, true);
  assert.equal(fs.readFileSync(f.repairState, 'utf8'), before);
  const resumed = await api.controlOfficialRuntime('adopt', officialRepairOptions(f, { id: 'adopt-again' }));
  assert.equal(resumed.operation.status, 'settled');
  assert.equal(resumed.state.paused, false);
});

test('official runtime revocation is unknown when the client still runs after a zero exit', { skip: !api }, async t => {
  const f = officialRepairFixture(t);
  writeOfficialProfile(f);
  await api.controlOfficialRuntime('adopt', officialRepairOptions(f, { id: 'adopt-revoke-unverified' }));
  const result = await api.controlOfficialRuntime('revoke', officialRepairOptions(f, {
    id: 'revoke-unverified', inspectClient: () => 'running',
    spawn: () => fakeOfficialChild(),
  }));
  assert.deepEqual(result.operation, { id: 'revoke-unverified', action: 'revoke', status: 'unknown' });
  assert.equal(result.state.paused, true);
  assert.equal(result.state.client, 'running');
});

test('official runtime revocation remains unknown when the bound client disappears', { skip: !api }, async t => {
  const f = officialRepairFixture(t);
  writeOfficialProfile(f);
  await api.controlOfficialRuntime('adopt', officialRepairOptions(f, { id: 'adopt-revoke-missing-client' }));
  fs.unlinkSync(f.clientPath);
  const result = await api.controlOfficialRuntime('revoke', officialRepairOptions(f, {
    id: 'revoke-missing-client', inspectClient: () => 'running',
    spawn: () => assert.fail('missing client must not spawn'),
  }));
  assert.deepEqual(result.operation, { id: 'revoke-missing-client', action: 'revoke', status: 'unknown' });
  assert.equal(result.state.paused, true);
  assert.equal(result.state.client, 'running');
  const journal = JSON.parse(fs.readFileSync(path.join(f.stateRoot, 'official-runtime-operation.json'), 'utf8'));
  assert.equal(journal.status, 'unknown');
});

test('official runtime revocation remains unknown when the stop command fails', { skip: !api }, async t => {
  const f = officialRepairFixture(t);
  writeOfficialProfile(f);
  await api.controlOfficialRuntime('adopt', officialRepairOptions(f, { id: 'adopt-revoke-failed-stop' }));
  const result = await api.controlOfficialRuntime('revoke', officialRepairOptions(f, {
    id: 'revoke-failed-stop', inspectClient: () => 'running',
    spawn: () => fakeOfficialChild({ status: 1 }),
  }));
  assert.deepEqual(result.operation, { id: 'revoke-failed-stop', action: 'revoke', status: 'unknown' });
  assert.equal(result.state.paused, true);
  assert.equal(result.state.client, 'running');
  const journal = JSON.parse(fs.readFileSync(path.join(f.stateRoot, 'official-runtime-operation.json'), 'utf8'));
  assert.equal(journal.status, 'unknown');
});

test('official runtime revocation remains unknown when the stop process cannot start', { skip: !api }, async t => {
  const f = officialRepairFixture(t);
  writeOfficialProfile(f);
  await api.controlOfficialRuntime('adopt', officialRepairOptions(f, { id: 'adopt-revoke-spawn-error' }));
  const result = await api.controlOfficialRuntime('revoke', officialRepairOptions(f, {
    id: 'revoke-spawn-error', inspectClient: () => 'running',
    spawn: () => { throw new Error('SYNTHETIC_PRIVATE_SPAWN_ERROR'); },
  }));
  assert.deepEqual(result.operation, { id: 'revoke-spawn-error', action: 'revoke', status: 'unknown' });
  assert.equal(result.state.paused, true);
  assert.equal(result.state.client, 'running');
  const journal = JSON.parse(fs.readFileSync(path.join(f.stateRoot, 'official-runtime-operation.json'), 'utf8'));
  assert.equal(journal.status, 'unknown');
});

test('official runtime profile drift fails closed without spawning', { skip: !api }, async t => {
  const f = officialRepairFixture(t);
  writeOfficialProfile(f);
  await api.controlOfficialRuntime('adopt', officialRepairOptions(f, { id: 'adopt-drift' }));
  writeOfficialProfile(f, 'private-research', {
    mcp: { commands: [{ channel: 'main', command: 'node C:/private/changed.cjs' }] },
  });
  const result = await api.controlOfficialRuntime('repair', officialRepairOptions(f, {
    id: 'repair-drift', spawn: () => assert.fail('changed profile must not start'),
  }));
  assert.equal(result.operation.status, 'not-executed');
  assert.equal(result.state.paused, false);
});

test('official runtime unknown repair is journaled and not automatically replayed', { skip: !api }, async t => {
  const f = officialRepairFixture(t), healthFile = writeOfficialProfile(f);
  await api.controlOfficialRuntime('adopt', officialRepairOptions(f, { id: 'adopt-unknown' }));
  let spawns = 0;
  const options = officialRepairOptions(f, {
    readyTimeoutMs: 1000, inspectClient: () => 'stopped',
    fetch: async () => ({ status: 503, body: { cancel: () => {} } }),
    spawn: () => { spawns++; fs.writeFileSync(healthFile, 'http://127.0.0.1:32123/\n'); return fakeOfficialChild(); },
  });
  const first = await api.controlOfficialRuntime('repair', { ...options, id: 'repair-unknown' });
  assert.equal(first.operation.status, 'unknown');
  const second = await api.controlOfficialRuntime('repair', { ...options, id: 'repair-unknown-again' });
  assert.equal(second.operation.status, 'unknown');
  assert.equal(spawns, 1);
  const journal = fs.readFileSync(path.join(f.stateRoot, 'official-runtime-operation.json'), 'utf8');
  assert.equal(journal.includes('runtime.key'), false);
  assert.equal(journal.includes('server.cjs'), false);
});

test('official runtime interrupted repair is unknown and cannot be replayed', { skip: !api }, async t => {
  const f = officialRepairFixture(t);
  writeOfficialProfile(f);
  await api.controlOfficialRuntime('adopt', officialRepairOptions(f, { id: 'adopt-interrupted' }));
  fs.writeFileSync(path.join(f.stateRoot, 'official-runtime-operation.json'), JSON.stringify({
    format: 'agent-continue-official-operation', version: 1, id: 'repair-interrupted',
    action: 'repair', status: 'in-progress',
  }) + '\n');
  const result = await api.controlOfficialRuntime('repair', officialRepairOptions(f, {
    id: 'repair-after-interruption', inspectClient: () => 'stopped',
    spawn: () => assert.fail('interrupted repair must not be replayed'),
  }));
  assert.deepEqual(result.operation, { id: 'repair-after-interruption', action: 'repair', status: 'unknown' });
});

test('official runtime control rejects invalid IDs, actions and state without leaking details', { skip: !api }, async t => {
  const f = officialRepairFixture(t);
  writeOfficialProfile(f);
  await assert.rejects(api.controlOfficialRuntime('repair', officialRepairOptions(f, { id: '../private' })), /invalid_official_control_request/);
  await assert.rejects(api.controlOfficialRuntime('run', officialRepairOptions(f, { id: 'valid-id' })), /invalid_official_control_request/);
  fs.mkdirSync(f.stateRoot, { recursive: true });
  fs.writeFileSync(f.repairState, '{"private":"SYNTHETIC_PRIVATE_PATH"}\n');
  const result = await api.controlOfficialRuntime('adopt', officialRepairOptions(f, { id: 'invalid-state' }));
  assert.equal(result.operation.status, 'not-executed');
  assert.equal(result.state.paused, null);
  assert.equal(JSON.stringify(result).includes('SYNTHETIC_PRIVATE_PATH'), false);
});

test('official doctor returns bounded check states without private summaries', { skip: !api }, async t => {
  const f = officialRepairFixture(t);
  writeOfficialProfile(f);
  const calls = [];
  const state = await api.readOfficialDoctor({ platform: 'win32', env: {}, profiles: f.profiles,
    health: f.health, repairState: f.repairState, clientPath: f.clientPath,
    run: (command, args, options) => {
      calls.push({ command, args, options });
      return { status: 0, stdout: JSON.stringify({ result: 'ok', next: 'private next step', checks: [
        { id: 'profile_load', status: 'PASS', summary: 'C:\\private\\profile.yaml', next: ['private next'] },
        { id: 'mcp_server_reachable', status: 'SKIP', summary: 'stdio targets are not probed',
          why: 'private why', evidence: ['private evidence'], next: ['private next'] },
        { id: 'transport', status: 'SKIP', summary: 'private transport summary' },
      ] }) };
    },
  });
  assert.deepEqual(state, { result: 'ok', failedChecks: [],
    checks: [{ id: 'profile_load', status: 'PASS' }, { id: 'mcp_server_reachable', status: 'SKIP' }, { id: 'transport', status: 'SKIP' }] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, f.clientPath);
  assert.deepEqual(calls[0].args.slice(0, 3), ['doctor', '--profile-dir', f.profiles]);
  assert.equal(calls[0].args[3], '--profile');
  assert.equal(calls[0].args[4], 'private-research');
  assert.equal(calls[0].options.shell, false);
  assert.equal(JSON.stringify(state).includes('private'), false);
});

test('official doctor preserves bounded failures and rejects unsafe output', { skip: !api }, async t => {
  const f = officialRepairFixture(t);
  writeOfficialProfile(f);
  const failed = await api.readOfficialDoctor({ platform: 'win32', env: {}, profiles: f.profiles,
    health: f.health, repairState: f.repairState, clientPath: f.clientPath,
    run: () => ({ status: 2, stdout: JSON.stringify({ result: 'fail', next: 'private next step', checks: [
      { id: 'profile_load', status: 'FAIL', summary: 'private path', why: 'private why', evidence: ['private'], next: ['private next'] },
    ] }) }),
  });
  assert.deepEqual(failed, { result: 'fail', failedChecks: ['profile_load'],
    checks: [{ id: 'profile_load', status: 'FAIL' }] });
  for (const output of [
    { result: 'ok', next: 'x', checks: [{ id: 'profile_load', status: 'PASS', summary: 'x', private: 'x' }] },
    { result: 'fail', next: 'x', checks: [{ id: 'profile_load', status: 'PASS', summary: 'x' }] },
    { result: 'ok', next: 'x', checks: [{ id: '../private', status: 'PASS', summary: 'x' }] },
    { result: 'ok', next: 'x', checks: [{ id: 'profile_load', status: 'PASS', summary: 'x', next: 'private' }] },
    { result: 'ok', next: 1, checks: [{ id: 'profile_load', status: 'PASS', summary: 'x' }] },
  ]) {
    const state = await api.readOfficialDoctor({ platform: 'win32', env: {}, profiles: f.profiles,
      health: f.health, repairState: f.repairState, clientPath: f.clientPath,
      run: () => ({ status: output.result === 'ok' ? 0 : 2, stdout: JSON.stringify(output) }),
    });
    assert.deepEqual(state, { result: 'unavailable', failedChecks: [], checks: [] });
  }
});

test('official doctor refuses ambiguous profiles and missing clients without running', { skip: !api }, async t => {
  const f = officialRepairFixture(t);
  writeOfficialProfile(f);
  let runs = 0;
  const run = () => { runs++; throw new Error('must not run'); };
  const missing = await api.readOfficialDoctor({ platform: 'win32', env: {}, profiles: f.profiles,
    health: f.health, repairState: f.repairState, clientPath: null, discoverClient: () => null, run });
  assert.deepEqual(missing, { result: 'unavailable', failedChecks: [], checks: [] });
  writeOfficialProfile(f, 'second');
  const ambiguous = await api.readOfficialDoctor({ platform: 'win32', env: {}, profiles: f.profiles,
    health: f.health, repairState: f.repairState, clientPath: f.clientPath, run });
  assert.deepEqual(ambiguous, { result: 'unavailable', failedChecks: [], checks: [] });
  assert.equal(runs, 0);
});

test('freshly packaged native payload includes byte-identical diagnostics, startup and host sources', t => {
  for (const name of ['runtime-diagnostics.mjs', 'official-startup.mjs', 'official-startup-runtime.mjs',
    'official-startup-maintenance.mjs', 'device-native-host.mjs']) assert.ok(RUNTIME_FILES.includes(name), name);
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'ac-diagnostics-package-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(root)), parent);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const staged = path.join(root, 'package');
  buildPackage(staged);
  const manifest = JSON.parse(fs.readFileSync(path.join(staged, 'payload-manifest.json'), 'utf8'));
  for (const name of ['runtime-diagnostics.mjs', 'official-startup.mjs', 'official-startup-runtime.mjs',
    'official-startup-maintenance.mjs', 'device-native-host.mjs']) {
    const source = fs.readFileSync(new URL('./' + name, import.meta.url));
    const packed = fs.readFileSync(path.join(staged, 'payload', name));
    assert.deepEqual(packed, source, name);
    const row = manifest.files.find(value => value.path === name);
    assert.equal(row.bytes, source.length);
    assert.equal(row.sha256, createHash('sha256').update(source).digest('hex'));
  }
});

test('official runtime heals broken/mojibake clientPath on adopt, repair, and revoke and forwards MCP init env', { skip: !api }, async t => {
  const f = officialRepairFixture(t), healthFile = writeOfficialProfile(f, 'private-research', {
    mcp: { stdio_send_initialized_notification: true, commands: [{ channel: 'main', command: 'node C:/private/server.cjs' }] },
  });
  fs.mkdirSync(f.stateRoot, { recursive: true });
  const bytes = fs.readFileSync(path.join(f.profiles, 'private-research.yaml'));
  const sha = createHash('sha256').update(bytes).digest('hex');
  // Simulate mojibake / broken path written earlier on Windows
  fs.writeFileSync(f.repairState, JSON.stringify({
    format: 'agent-continue-official-runtime',
    version: 1,
    paused: false,
    alias: 'private-research',
    profileSha256: sha,
    clientPath: path.join(f.base, 'broken-mojibake-路径不存在', 'tunnel-client.exe'),
  }) + '\n');
  let seenEnv = null;
  const calls = [];
  const repaired = await api.controlOfficialRuntime('repair', {
    id: 'heal-mojibake',
    platform: 'win32', env: {}, profiles: f.profiles, health: f.health,
    repairState: f.repairState, clientPath: null,
    discoverClient: async () => f.clientPath,
    inspectClient: () => calls.length ? 'running' : 'stopped',
    fetch: async url => String(url).endsWith('/health/mcp') ? mcpHealthResponse('discovered') : { status: 200, body: { cancel: () => {} } },
    now: () => Date.now(), uptimeSeconds: () => 120,
    spawn: (_cmd, args, opts) => {
      calls.push(args);
      seenEnv = opts.env;
      fs.writeFileSync(healthFile, 'http://127.0.0.1:32123/\n');
      return fakeOfficialChild();
    },
    commandTimeoutMs: 5000, readyTimeoutMs: 2000, pollIntervalMs: 10,
  });
  assert.equal(repaired.operation.status, 'settled');
  assert.equal(calls.length, 1);
  assert.equal(seenEnv.MCP_STDIO_SEND_INITIALIZED_NOTIFICATION, 'true');
  const healed = JSON.parse(fs.readFileSync(f.repairState, 'utf8'));
  assert.equal(healed.clientPath, path.resolve(f.clientPath));
});

test('MCP tools require an unpaused, ready tunnel and a readable MCP response', { skip: !api }, async t => {
  const f = officialRepairFixture(t);
  const file = writeOfficialProfile(f, 'private-research');
  fs.writeFileSync(file, 'http://127.0.0.1:32123/\n');
  const profileSha256 = createHash('sha256').update(fs.readFileSync(path.join(f.profiles, 'private-research.yaml'))).digest('hex');
  fs.mkdirSync(f.stateRoot, { recursive: true });
  for (const [paused, status, expected] of [[true, 200, []], [false, 503, ['/readyz']], [false, 200, ['/readyz', '/health/mcp']]]) {
    fs.writeFileSync(f.repairState, JSON.stringify({ format: 'agent-continue-official-runtime', version: 1,
      paused, alias: 'private-research', profileSha256, clientPath: f.clientPath }));
    const calls = [];
    const result = await api.readOfficialMcpTools({ platform: 'win32', env: {}, profiles: f.profiles,
      health: f.health, repairState: f.repairState, uptimeSeconds: () => 120,
      fetch: async url => {
        calls.push(url.pathname);
        if (url.pathname === '/health/mcp') throw new Error('offline');
        return new Response(null, { status });
      } });
    assert.deepEqual(calls, expected);
    assert.equal(result.available, false);
    assert.deepEqual(result.toolNames, []);
  }
});

test('readOfficialMcpTools extracts sanitized MCP state, 409 init flag, and bounded tool names', { skip: !api }, async t => {
  const f = officialRepairFixture(t);
  const healthFile = writeOfficialProfile(f, 'private-research', {
    mcp: { stdio_send_initialized_notification: true, commands: [{ channel: 'main', command: 'node C:/private/server.cjs' }] },
  });
  fs.writeFileSync(healthFile, 'http://127.0.0.1:32123/\n');
  const observed = await api.readOfficialMcpTools({
    platform: 'win32', env: {}, profiles: f.profiles, health: f.health,
    repairState: f.repairState, now: () => Date.now(), uptimeSeconds: () => 120,
    fetch: async url => String(url).endsWith('/health/mcp')
      ? new Response(JSON.stringify({
        schema_version: 1, component: 'mcp', status: 'ok', state: 'discovered',
        details: {
          initialize: { ok: false },
          server_discover: { ok: true },
          tools_list: { retained_count: 4, tool_names: ['echo', 'research_ssh', 'bad tool name spaces!', 'windows_status'] },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
      : { status: 200, body: { cancel: () => {} } },
  });
  assert.equal(observed.available, true);
  assert.equal(observed.profileInitNotification, true);
  assert.equal(observed.mcpState, 'discovered');
  assert.equal(observed.serverDiscoverOk, true);
  assert.equal(observed.toolCount, 4);
  assert.deepEqual(observed.toolNames, ['echo', 'research_ssh', 'windows_status']);
});

test('official runtime repair preserves custom stdio_send_initialized_notification bytes when runtimes connect rewrites profile', { skip: !api }, async t => {
  const f = officialRepairFixture(t), healthFile = writeOfficialProfile(f, 'private-research', {
    mcp: { stdio_send_initialized_notification: true, commands: [{ channel: 'main', command: 'node C:/private/server.cjs' }] },
  });
  const yamlFile = path.join(f.profiles, 'private-research.yaml');
  const expectedBytes = fs.readFileSync(yamlFile);
  const sha = createHash('sha256').update(expectedBytes).digest('hex');
  fs.mkdirSync(f.stateRoot, { recursive: true });
  fs.writeFileSync(f.repairState, JSON.stringify({
    format: 'agent-continue-official-runtime', version: 1, paused: false,
    alias: 'private-research', profileSha256: sha, clientPath: f.clientPath,
  }) + '\n');
  const calls = [];
  const repaired = await api.controlOfficialRuntime('repair', {
    id: 'preserve-409-flag',
    platform: 'win32', env: {}, profiles: f.profiles, health: f.health,
    repairState: f.repairState, clientPath: f.clientPath,
    inspectClient: () => calls.length ? 'running' : 'stopped',
    fetch: async url => String(url).endsWith('/health/mcp') ? mcpHealthResponse('discovered') : { status: 200, body: { cancel: () => {} } },
    now: () => Date.now(), uptimeSeconds: () => 120,
    spawn: (_cmd, args) => {
      calls.push(args);
      // Simulate real `tunnel-client runtimes connect` stripping custom `mcp.stdio_send_initialized_notification`.
      fs.writeFileSync(yamlFile, JSON.stringify({
        config_version: 1,
        control_plane: { base_url: 'https://api.openai.com', tunnel_id: 'tunnel_1234567890abcdef1234567890abcdef', api_key: 'env:TUNNEL_KEY' },
        health: { listen_addr: '127.0.0.1:0', url_file: healthFile },
        mcp: { commands: [{ channel: 'main', command: 'node C:/private/server.cjs' }] },
      }, null, 2) + '\n');
      fs.writeFileSync(healthFile, 'http://127.0.0.1:32123/\n');
      return fakeOfficialChild();
    },
    commandTimeoutMs: 5000, readyTimeoutMs: 2000, pollIntervalMs: 10,
  });
  assert.equal(repaired.operation.status, 'settled');
  assert.equal(repaired.state.configuration, 'configured');
  assert.equal(repaired.state.tunnel, 'ready');
  assert.deepEqual(fs.readFileSync(yamlFile), expectedBytes);
});

test('parseTunnelProfileArg extracts validated --profile alias formats and ignores malformed args', { skip: !api }, () => {
  assert.equal(api.parseTunnelProfileArg('tunnel-client.exe run --profile private-research'), 'private-research');
  assert.equal(api.parseTunnelProfileArg('tunnel-client.exe run --profile=dot_acct-2 --json'), 'dot_acct-2');
  assert.equal(api.parseTunnelProfileArg('tunnel-client.exe run --profile "dot-3"'), 'dot-3');
  assert.equal(api.parseTunnelProfileArg('tunnel-client.exe run'), null);
  assert.equal(api.parseTunnelProfileArg('tunnel-client.exe run --profile ../bad'), null);
});

test('readOfficialTunnelFleet inspects multiple isolated account profiles without false ambiguity', { skip: !api }, async t => {
  const f = officialRepairFixture(t);
  const health1 = writeOfficialProfile(f, 'private-research', {
    control_plane: { base_url: 'https://api.openai.com', tunnel_id: 'tunnel_1111111111111111111111111111aaaa', api_key: 'env:TUNNEL_KEY_1' },
    mcp: { stdio_send_initialized_notification: true, commands: [{ channel: 'main', command: 'node C:/private/server.cjs' }] },
  });
  const health2 = writeOfficialProfile(f, 'dot-acct-2', {
    control_plane: { base_url: 'https://api.openai.com', tunnel_id: 'tunnel_2222222222222222222222222222bbbb', api_key: 'env:TUNNEL_KEY_2' },
    mcp: { stdio_send_initialized_notification: false, commands: [{ channel: 'main', command: 'node C:/private/server.cjs' }] },
  });
  fs.writeFileSync(health1, 'http://127.0.0.1:32123/\n');
  fs.writeFileSync(health2, 'http://127.0.0.1:32124/\n');
  fs.mkdirSync(f.stateRoot, { recursive: true });
  const fleetFile = path.join(f.stateRoot, 'official-tunnels.json');
  const sha1 = createHash('sha256').update(fs.readFileSync(path.join(f.profiles, 'private-research.yaml'))).digest('hex');
  const sha2 = createHash('sha256').update(fs.readFileSync(path.join(f.profiles, 'dot-acct-2.yaml'))).digest('hex');
  fs.writeFileSync(fleetFile, JSON.stringify({
    format: 'agent-continue-official-fleet',
    version: 1,
    entries: {
      'private-research': { paused: false, alias: 'private-research', profileSha256: sha1, clientPath: f.clientPath },
      'dot-acct-2': { paused: true, alias: 'dot-acct-2', profileSha256: sha2, clientPath: f.clientPath },
    },
  }) + '\n');
  const fleet = await api.readOfficialTunnelFleet({
    platform: 'win32',
    env: {},
    profiles: f.profiles,
    health: f.health,
    repairState: f.repairState,
    fleetState: fleetFile,
    inspectProcesses: () => ({
      ok: true,
      entries: [
        { pid: 1001, alias: 'private-research', commandLine: 'tunnel-client.exe run --profile private-research' },
        { pid: 1002, alias: 'dot-acct-2', commandLine: 'tunnel-client.exe run --profile dot-acct-2' },
        { pid: 1003, alias: 'dot-acct-2', commandLine: 'tunnel-client.exe run --profile dot-acct-2' },
      ],
    }),
    fetch: async url => {
      if (String(url).startsWith('http://127.0.0.1:32123') && String(url).endsWith('/health/mcp')) {
        return new Response(JSON.stringify({
          schema_version: 1, component: 'mcp', status: 'ok', state: 'discovered',
          details: { tools_list: { retained_count: 3, tool_names: ['echo', 'research_ssh', 'windows_status'] } },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (String(url).startsWith('http://127.0.0.1:32124') && String(url).endsWith('/health/mcp')) {
        return mcpHealthResponse('not_observed');
      }
      return { status: 200, body: { cancel: () => {} } };
    },
    now: () => Date.now(),
    uptimeSeconds: () => 120,
  });
  assert.equal(fleet.fleetAvailable, true);
  assert.equal(fleet.clientCount, 3);
  assert.deepEqual(fleet.aliases.map(a => a.alias), ['dot-acct-2', 'private-research']);
  const [dot2, primary] = fleet.aliases;
  assert.equal(dot2.client, 'ambiguous');
  assert.equal(dot2.paused, true);
  assert.equal(dot2.profileInitNotification, false);
  assert.equal(dot2.tunnelIdSuffix, '2222bbbb');
  assert.equal(primary.client, 'running');
  assert.equal(primary.paused, false);
  assert.equal(primary.profileInitNotification, true);
  assert.equal(primary.toolCount, 3);
  assert.equal(JSON.stringify(fleet).includes('TUNNEL_KEY'), false);
});

test('controlOfficialTunnelAlias provisions isolated profile, preserves 409 flag, revokes single alias, and recovers active fleet', { skip: !api }, async t => {
  const f = officialRepairFixture(t);
  const primaryHealth = writeOfficialProfile(f, 'private-research', {
    mcp: { stdio_send_initialized_notification: true, commands: [{ channel: 'main', command: 'node C:/private/server.cjs' }] },
  });
  fs.writeFileSync(primaryHealth, 'http://127.0.0.1:32123/\n');
  fs.mkdirSync(f.stateRoot, { recursive: true });
  const fleetFile = path.join(f.stateRoot, 'official-tunnels.json');
  await assert.rejects(
    api.controlOfficialTunnelAlias('provision', {
      id: 'bad-key', alias: 'dot-2',
      tunnelId: 'tunnel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      apiKeyRef: 'sk-raw-secret-not-allowed',
      platform: 'win32', env: {}, profiles: f.profiles, health: f.health,
      repairState: f.repairState, fleetState: fleetFile, clientPath: f.clientPath,
    }),
    /invalid_official_fleet_request/,
  );

  const runningPids = new Map([['private-research', 1]]);
  const healthyAliases = new Set(['private-research']);
  const calls = [];
  const commonOpts = {
    platform: 'win32',
    env: {},
    profiles: f.profiles,
    health: f.health,
    repairState: f.repairState,
    fleetState: fleetFile,
    clientPath: f.clientPath,
    inspectAliasClient: alias => (runningPids.get(alias) ?? 0) === 0 ? 'stopped' : runningPids.get(alias) === 1 ? 'running' : 'ambiguous',
    fetch: async url => {
      const s = String(url);
      const isPrimary = s.startsWith('http://127.0.0.1:32123');
      const isSecond = s.startsWith('http://127.0.0.1:32124');
      const ok = isPrimary && healthyAliases.has('private-research') || isSecond && healthyAliases.has('dot-acct-2');
      if (s.endsWith('/health/mcp')) return ok ? mcpHealthResponse('discovered') : new Response('', { status: 503 });
      return ok ? { status: 200, body: { cancel: () => {} } } : { status: 503, body: { cancel: () => {} } };
    },
    now: () => Date.now(),
    uptimeSeconds: () => 120,
    spawn: (_cmd, args) => {
      calls.push(args);
      if (args[1] === 'stop') {
        runningPids.set(args[2], 0);
        healthyAliases.delete(args[2]);
        return fakeOfficialChild();
      }
      if (args[1] === 'connect') {
        const idx = args.indexOf('--alias');
        const targetAlias = args[idx + 1];
        runningPids.set(targetAlias, 1);
        healthyAliases.add(targetAlias);
        const yamlPath = path.join(f.profiles, `${targetAlias}.yaml`);
        // Simulate runtimes connect stripping stdio_send_initialized_notification.
        fs.writeFileSync(yamlPath, JSON.stringify({
          config_version: 1,
          control_plane: { base_url: 'https://api.openai.com', tunnel_id: 'tunnel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', api_key: 'env:TUNNEL_KEY_2' },
          health: { listen_addr: '127.0.0.1:0', url_file: path.join(f.health, `${targetAlias}.url`) },
          mcp: { commands: [{ channel: 'main', command: 'node C:/private/server.cjs' }] },
        }, null, 2) + '\n');
        fs.writeFileSync(path.join(f.health, `${targetAlias}.url`), 'http://127.0.0.1:32124/\n');
        return fakeOfficialChild();
      }
      return fakeOfficialChild();
    },
    commandTimeoutMs: 5000,
    readyTimeoutMs: 2000,
    pollIntervalMs: 10,
  };

  const prov = await api.controlOfficialTunnelAlias('provision', {
    ...commonOpts,
    id: 'prov-dot-2',
    alias: 'dot-acct-2',
    tunnelId: 'tunnel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    apiKeyRef: 'env:TUNNEL_KEY_2',
  });
  assert.equal(prov.operation.status, 'settled');
  const provisionedYaml = JSON.parse(fs.readFileSync(path.join(f.profiles, 'dot-acct-2.yaml'), 'utf8'));
  assert.equal(provisionedYaml.mcp.stdio_send_initialized_notification, true);
  assert.equal(provisionedYaml.control_plane.api_key, 'env:TUNNEL_KEY_2');

  const dup = await api.controlOfficialTunnelAlias('provision', {
    ...commonOpts,
    id: 'prov-dup',
    alias: 'dot-acct-2',
    tunnelId: 'tunnel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    apiKeyRef: 'env:TUNNEL_KEY_2',
  });
  assert.equal(dup.operation.status, 'not-executed');

  const rev = await api.controlOfficialTunnelAlias('revoke', { ...commonOpts, id: 'rev-dot-2', alias: 'dot-acct-2' });
  assert.equal(rev.operation.status, 'settled');
  assert.equal(runningPids.get('dot-acct-2'), 0);
  assert.equal(runningPids.get('private-research'), 1);

  // Paused alias stays stopped during recover-all.
  const recPaused = await api.controlOfficialTunnelAlias('recover-all', { ...commonOpts, id: 'rec-paused' });
  assert.equal(recPaused.operation.status, 'not-executed');
  assert.equal(runningPids.get('dot-acct-2'), 0);

  // Adopt re-enables dot-acct-2 and recover-all launches it without touching healthy private-research.
  const adopt = await api.controlOfficialTunnelAlias('adopt', { ...commonOpts, id: 'adopt-dot-2', alias: 'dot-acct-2' });
  assert.equal(adopt.operation.status, 'settled');
  calls.length = 0;
  const rec = await api.controlOfficialTunnelAlias('recover-all', { ...commonOpts, id: 'rec-active' });
  assert.equal(rec.operation.status, 'settled');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1], 'connect');
  assert.equal(calls[0][calls[0].indexOf('--alias') + 1], 'dot-acct-2');
});

test('upgradeOfficialRuntimeMcp backs up profile, switches to windows-full-mcp.mjs, syncs runtime/fleet/startup SHA-256, and honors unknown fence', { skip: !api }, async t => {
  const f = officialRepairFixture(t);
  const healthFile = writeOfficialProfile(f, 'private-research', {
    mcp: { commands: [{ channel: 'main', command: 'node C:/legacy/server.cjs' }] },
  });
  fs.writeFileSync(healthFile, 'http://127.0.0.1:32123/\n');
  const scriptCopy = path.join(f.base, 'windows-full-mcp.mjs');
  fs.copyFileSync(new URL('./windows-full-mcp.mjs', import.meta.url), scriptCopy);
  const helperCopy = path.join(f.base, 'official-startup-maintenance.mjs');
  fs.copyFileSync(new URL('./official-startup-maintenance.mjs', import.meta.url), helperCopy);
  const helperSha = createHash('sha256').update(fs.readFileSync(helperCopy)).digest('hex');

  const resolvedCmd = api.resolveBuiltInFullWindowsMcpCommand({
    platform: 'win32',
    execPath: process.execPath,
    fullMcpScriptPath: scriptCopy,
  });
  assert.ok(resolvedCmd && resolvedCmd.includes('windows-full-mcp.mjs'), `Expected lowercase .mjs in ${resolvedCmd}`);
  assert.equal(api.isBuiltInFullWindowsMcpCommand(resolvedCmd), true);

  await api.controlOfficialRuntime('adopt', officialRepairOptions(f, { id: 'adopt-before-upgrade' }));
  const oldControl = JSON.parse(fs.readFileSync(f.repairState, 'utf8'));
  const sid = 'S-1-5-21-111111111-222222222-333333333-1001';
  const startupFile = path.join(f.stateRoot, 'official-runtime-startup.json');
  fs.writeFileSync(startupFile, JSON.stringify({
    format: 'agent-continue-official-startup',
    version: 1,
    enabled: true,
    taskName: 'AgentContinue Official Runtime',
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    helperPath: helperCopy,
    helperSha256: helperSha,
    userSid: sid,
    profileSha256: oldControl.profileSha256,
  }) + '\n');

  let clientState = 'running';
  const calls = [];
  const interrupted = await api.upgradeOfficialRuntimeMcp(officialRepairOptions(f, {
    id: 'upgrade-pause-race', execPath: process.execPath, fullMcpScriptPath: scriptCopy,
    inspectClient: () => {
      fs.writeFileSync(f.repairState, JSON.stringify({...oldControl, paused:true}));
      return 'running';
    },
    spawn: () => { calls.push('unexpected'); return fakeOfficialChild(); },
  }));
  assert.equal(interrupted.operation.status, 'not-executed');
  assert.equal(JSON.parse(fs.readFileSync(f.repairState,'utf8')).paused,true);
  assert.deepEqual(calls, []);
  fs.writeFileSync(f.repairState, JSON.stringify(oldControl));
  const upgraded = await api.upgradeOfficialRuntimeMcp(officialRepairOptions(f, {
    id: 'upgrade-mcp-1',
    currentSid: sid,
    helperPath: helperCopy,
    helperSha256: helperSha,
    execPath: process.execPath,
    fullMcpScriptPath: scriptCopy,
    inspectClient: () => clientState,
    spawn: (_cmd, args) => {
      calls.push(args);
      if (args[1] === 'stop') { clientState = 'stopped'; return fakeOfficialChild(); }
      if (args[1] === 'connect') {
        clientState = 'running';
        // Simulate tunnel-client stripping stdio_send_initialized_notification
        fs.writeFileSync(path.join(f.profiles, 'private-research.yaml'), JSON.stringify({
          config_version: 1,
          control_plane: { base_url: 'https://api.openai.com', tunnel_id: 'tunnel_1234567890abcdef1234567890abcdef', api_key: 'env:TUNNEL_KEY' },
          health: { listen_addr: '127.0.0.1:0', url_file: healthFile },
          mcp: { commands: [{ channel: 'main', command: resolvedCmd }] },
        }, null, 2) + '\n');
        fs.utimesSync(healthFile, new Date(), new Date());
        return fakeOfficialChild();
      }
      return fakeOfficialChild();
    },
  }));
  assert.deepEqual(upgraded.operation, { id: 'upgrade-mcp-1', action: 'upgrade-mcp', status: 'settled' });
  assert.deepEqual(calls.map(a => a.slice(0, 2)), [['runtimes', 'stop'], ['runtimes', 'connect']]);
  assert.ok(fs.existsSync(path.join(f.profiles, 'private-research.yaml.bak')));
  const upgradedYamlBytes = fs.readFileSync(path.join(f.profiles, 'private-research.yaml'));
  const upgradedYaml = JSON.parse(upgradedYamlBytes.toString('utf8'));
  assert.equal(upgradedYaml.mcp.stdio_send_initialized_notification, true);
  assert.equal(upgradedYaml.mcp.commands[0].command, resolvedCmd);
  const newSha = createHash('sha256').update(upgradedYamlBytes).digest('hex');
  assert.equal(JSON.parse(fs.readFileSync(f.repairState, 'utf8')).profileSha256, newSha);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.stateRoot, 'official-tunnels.json'), 'utf8')).entries['private-research'].profileSha256, newSha);
  assert.equal(JSON.parse(fs.readFileSync(startupFile, 'utf8')).profileSha256, newSha);

  // Unknown upgrade-mcp operation blocks subsequent repair or upgrade-mcp with a different ID
  fs.writeFileSync(path.join(f.stateRoot, 'official-runtime-operation.json'), JSON.stringify({
    format: 'agent-continue-official-operation', version: 1, id: 'upgrade-unknown-1', action: 'upgrade-mcp', status: 'unknown',
  }) + '\n');
  const blockedUpgrade = await api.upgradeOfficialRuntimeMcp(officialRepairOptions(f, {
    id: 'upgrade-mcp-2',
    execPath: process.execPath,
    fullMcpScriptPath: scriptCopy,
    inspectClient: () => 'running',
    spawn: () => assert.fail('fenced upgrade must not spawn'),
  }));
  assert.equal(blockedUpgrade.operation.status, 'unknown');
  const blockedRepair = await api.controlOfficialRuntime('repair', officialRepairOptions(f, {
    id: 'repair-after-unknown-upgrade',
    inspectClient: () => 'stopped',
    spawn: () => assert.fail('fenced repair must not spawn'),
  }));
  assert.equal(blockedRepair.operation.status, 'unknown');
});

test('brand-new empty profile directory provision defaults to built-in windows-full-mcp.mjs and seeds official-runtime.json', { skip: !api }, async t => {
  const f = officialRepairFixture(t);
  const scriptCopy = path.join(f.base, 'windows-full-mcp.mjs');
  fs.copyFileSync(new URL('./windows-full-mcp.mjs', import.meta.url), scriptCopy);
  const running = new Map();
  const prov = await api.controlOfficialTunnelAlias('provision', {
    id: 'prov-brand-new',
    alias: 'first-win-tunnel',
    tunnelId: 'tunnel_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    apiKeyRef: 'env:FIRST_TUNNEL_KEY',
    mcpCommand: null,
    platform: 'win32',
    env: {},
    profiles: f.profiles,
    health: f.health,
    repairState: f.repairState,
    clientPath: f.clientPath,
    execPath: process.execPath,
    fullMcpScriptPath: scriptCopy,
    inspectAliasClient: alias => running.get(alias) ? 'running' : 'stopped',
    fetch: async url => String(url).endsWith('/health/mcp') ? mcpHealthResponse('discovered') : { status: 200, body: { cancel: () => {} } },
    now: () => Date.now(),
    uptimeSeconds: () => 120,
    spawn: (_cmd, args) => {
      if (args[1] === 'connect') {
        const alias = args[args.indexOf('--alias') + 1];
        running.set(alias, true);
        fs.writeFileSync(path.join(f.health, `${alias}.url`), 'http://127.0.0.1:32199/\n');
      }
      return fakeOfficialChild();
    },
    commandTimeoutMs: 5000,
    readyTimeoutMs: 2000,
    pollIntervalMs: 10,
  });
  assert.equal(prov.operation.status, 'settled');
  const doc = JSON.parse(fs.readFileSync(path.join(f.profiles, 'first-win-tunnel.yaml'), 'utf8'));
  assert.equal(api.isBuiltInFullWindowsMcpCommand(doc.mcp.commands[0].command), true);
  assert.equal(doc.mcp.stdio_send_initialized_notification, true);
  const seeded = JSON.parse(fs.readFileSync(f.repairState, 'utf8'));
  assert.equal(seeded.alias, 'first-win-tunnel');
  assert.equal(seeded.paused, false);
});
