import { officialStartupReady, hasOrphanedStartupRegistration, confirmOrphanedStartup, startupChangeConfirmed } from '../device-control.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
test('orphan recheck is read-only, pinned and rejects stale registration or lost transport', async () => {
  const original = {enabled:'enabled', user:'current', helper:'valid', profile:'drift',
    mechanism:'none', task:'not-observed', entry:'not-observed'};
  const host = 'com.agentcontinue.device_wake';
  for (const change of [{}, {task:'ready'}, {profile:'bound'}, {helper:'missing'}, null]) {
    const calls = [];
    const runtime = {async sendNativeMessage(target, request) {
      calls.push([target,request.action]);
      if (!change) throw new Error('offline');
      return {...request,ok:true,state:{...original,...change}};
    }};
    assert.equal(await confirmOrphanedStartup(runtime,host,original), !!change && !Object.keys(change).length);
    assert.deepEqual(calls, [[host,'official-startup-status']]);
  }
  assert.equal(startupChangeConfirmed('enable', original), false);
  assert.equal(startupChangeConfirmed('disable', original), false);
  const disabled = {...original,enabled:'disabled'};
  assert.equal(startupChangeConfirmed('disable', disabled), true);
  assert.equal(startupChangeConfirmed('disable', {...disabled,entry:'ready'}), false);
});

test('only confirmed missing sign-in entries permit orphan cleanup for the current user', () => {
  const state = {enabled:'enabled', user:'current', helper:'valid', profile:'drift',
    mechanism:'none', task:'not-observed', entry:'not-observed'};
  assert.equal(hasOrphanedStartupRegistration(state), true);
  for (const change of [{user:'mismatch'}, {user:'unknown'}, {task:'unknown'}, {entry:'unknown'},
    {entry:'conflict'}, {task:'disabled'}, {mechanism:'unknown'}, {enabled:'disabled'}]) {
    assert.equal(hasOrphanedStartupRegistration({...state,...change}), false);
  }
});

test('sign-in recovery requires the matching live mechanism and current binding', () => {
  const base = {enabled:'enabled', user:'current', helper:'valid', profile:'bound',
    mechanism:'task-scheduler', task:'ready', entry:'not-observed'};
  assert.equal(officialStartupReady(base), true);
  assert.equal(officialStartupReady({...base,mechanism:'startup-folder',entry:'ready',task:'disabled'}), true);
  for (const change of [{profile:'drift',mechanism:'none',task:'not-observed'}, {profile:'drift'},
    {task:'disabled'}, {entry:'ready'}, {entry:'unknown'}, {task:'not-observed'},
    {mechanism:'startup-folder'}, {helper:'invalid'}, {user:'mismatch'}, {enabled:'disabled'}]) {
    assert.equal(officialStartupReady({...base,...change}), false);
  }
});

import { BROWSER_WAKE_HOST } from '../browser-wake.js';
import { sanitizeNativeBridgeDiagnostic } from '../native-bridge-diagnostics.js';

const clientURL = new URL('../device-control.js', import.meta.url);
test('device client exists in canonical repository', () => assert.ok(fs.existsSync(clientURL)));
const client = fs.existsSync(clientURL) ? await import(clientURL) : {};
const { readOfficialStartupOperation } = client;
const { HOST, PENDING_KEY, REVISION_KEY, controlDevice, readRuntimeStatus, readOfficialTunnelStatus, readOfficialTunnelDoctor, readOfficialMcpTools, readOfficialTunnelFleet, controlOfficialTunnelAlias, provisionOfficialTunnelAlias, recoverOfficialTunnelFleet, controlOfficialRuntime, upgradeOfficialRuntimeMcp, readOfficialStartupStatus, observeOfficialStartupBridge, controlOfficialStartup, canResolveOfficialStartupUnknown, OFFICIAL_STARTUP_OPERATION_KEY, createOfficialStartupJournal, decodeResponse, createDeviceController } = client;
const reply = (request, state = { paused: false, connection: 'ready' }) => ({ ...request, ok: true, state });
const operation = (id, action = 'reconnect', status = 'in-progress') => ({ id, action, status });
const envelope = state => reply({ version: 1, id: 'fixture', action: 'status' }, state);

test('fixed host, fixed protocol, and only action and random ID are transmitted', async () => {
  assert.equal(HOST, 'com.agentcontinue.device_control');
  const requests = [];
  const runtime = { async sendNativeMessage(host, request) {
    assert.equal(host, HOST);
    requests.push(request);
    return reply(request);
  } };
  for (let n = 0; n < 2; n++) {
    assert.deepEqual(await controlDevice(runtime, 'status'), { kind: 'observed', paused: false, connection: 'ready' });
  }
  assert.notEqual(requests[0].id, requests[1].id);
  for (const request of requests) {
    assert.deepEqual(Object.keys(request).sort(), ['action', 'id', 'version']);
    assert.equal(request.version, 1);
    assert.match(request.id, /^[a-f0-9-]{36}$/);
  }
});

test('saved-connection repair uses a fixed action and preserves its exact operation receipt', async () => {
  const requests = [];
  const runtime = { async sendNativeMessage(host, request) {
    requests.push(request);
    return reply(request, { paused: false, connection: 'ready',
      operation: operation(request.id, 'repair-saved-connection', 'settled') });
  } };
  assert.deepEqual(await controlDevice(runtime, 'repair-saved-connection', 'repair-fixture'), {
    kind: 'observed', paused: false, connection: 'ready',
    operation: { id: 'repair-fixture', action: 'repair-saved-connection', status: 'settled' },
  });
  assert.deepEqual(requests, [{ version: 1, id: 'repair-fixture', action: 'repair-saved-connection' }]);
});

test('runtime diagnostics use a fixed read-only action and closed bounded state', async () => {
  const requests = [];
  const state = { installation: 'verified', configuration: 'configured', manager: 'stopped',
    tunnel: 'ready', paused: true, chatAuthorization: 'not-observed' };
  const runtime = { async sendNativeMessage(host, request) {
    assert.equal(host, HOST);
    requests.push(request);
    return { ...request, ok: true, state };
  } };
  assert.deepEqual(await readRuntimeStatus(runtime, 'diagnostic-fixture', 1000),
    { kind: 'observed', state });
  assert.deepEqual(requests, [{ version: 1, id: 'diagnostic-fixture', action: 'runtime-status' }]);
  for (const bad of [
    { ...state, path: 'C:\\private' },
    { ...state, installation: 'ready' },
    { ...state, configuration: 'signed' },
    { ...state, manager: 'connected' },
    { ...state, tunnel: 'healthy' },
    { ...state, paused: 'true' },
    { ...state, chatAuthorization: 'granted' },
  ]) {
    const result = await readRuntimeStatus({ async sendNativeMessage(host, request) {
      return { ...request, ok: true, state: bad };
    } }, 'diagnostic-fixture', 1000);
    assert.deepEqual(result, { kind: 'unavailable', reason: 'invalid-response' });
  }
});

test('runtime diagnostics forward the bundled payload manifest and export bounded drift state', async () => {
  const state = { installation: 'verified', configuration: 'configured', manager: 'stopped',
    tunnel: 'ready', paused: true, chatAuthorization: 'not-observed' };
  const payloadManifest = { format: 'agent-continue-payload', version: 1,
    provider: { name: '@wonderwhy-er/desktop-commander', version: '0.3.1' },
    files: [{ path: 'runtime-diagnostics.mjs', bytes: 10, sha256: 'a'.repeat(64) }] };
  const payload = { status: 'upgrade-required', expectedFiles: 1, installedFiles: 1, manifestMatches: false,
    expectedManifestSha256: 'b'.repeat(64), installedManifestSha256: 'c'.repeat(64),
    drifted: ['runtime-diagnostics.mjs'], missing: [], extra: [] };
  const requests = [], diagnostics = [];
  const runtime = {
    getURL: value => 'chrome-extension://fixture/' + value,
    fetch: async value => {
      assert.equal(value, 'chrome-extension://fixture/native/bootstrap/payload-manifest.json');
      return { ok: true, json: async () => payloadManifest };
    },
    async sendNativeMessage(host, request) {
      requests.push(request);
      return { version: 1, id: request.id, action: request.action, ok: true, state, payload };
    },
    async sendMessage(message) { diagnostics.push(message.diagnostic); return { ok: true }; },
  };
  assert.deepEqual(await readRuntimeStatus(runtime, 'payload-fixture', 1000), { kind: 'observed', state, payload });
  assert.deepEqual(requests, [{ version: 1, id: 'payload-fixture', action: 'runtime-status', payloadManifest }]);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(diagnostics[0].payloadState, payload);
});

test('lightweight runtime diagnostics skip payload manifest reads and transmission', async () => {
  const state = { installation: 'verified', configuration: 'configured', manager: 'stopped',
    tunnel: 'ready', paused: true, chatAuthorization: 'not-observed' };
  const requests = [];
  let manifestReads = 0;
  const runtime = {
    getURL() { manifestReads++; return 'chrome-extension://fixture/native/bootstrap/payload-manifest.json'; },
    async fetch() { manifestReads++; return { ok: true, json: async () => ({ format: 'agent-continue-payload' }) }; },
    async sendNativeMessage(host, request) { requests.push(request); return { ...request, ok: true, state }; },
    async sendMessage() { return { ok: true }; },
  };
  assert.deepEqual(await readRuntimeStatus(runtime, 'lightweight-fixture', 1000, HOST, { auditPayload: false }),
    { kind: 'observed', state });
  assert.equal(manifestReads, 0);
  assert.deepEqual(requests, [{ version: 1, id: 'lightweight-fixture', action: 'runtime-status' }]);
  await assert.rejects(readRuntimeStatus(runtime, 'invalid-options', 1000, HOST, { auditPayload: 'yes' }), /invalid_request/);
});

test('runtime diagnostics reject unbounded or path-bearing payload audit receipts', async () => {
  const state = { installation: 'verified', configuration: 'missing', manager: 'stopped',
    tunnel: 'not-configured', paused: true, chatAuthorization: 'not-observed' };
  for (const payload of [
    { status: 'current', expectedFiles: 1, installedFiles: 1, manifestMatches: true,
      expectedManifestSha256: 'a'.repeat(64), installedManifestSha256: 'a'.repeat(64),
      drifted: [], missing: [], extra: [], path: 'C:\\private' },
    { status: 'upgrade-required', expectedFiles: 1, installedFiles: 1, manifestMatches: false,
      expectedManifestSha256: 'a'.repeat(64), installedManifestSha256: 'b'.repeat(64),
      drifted: ['../private'], missing: [], extra: [] },
  ]) {
    const result = await readRuntimeStatus({ async sendNativeMessage(host, request) {
      return { ...request, ok: true, state, payload };
    } }, 'payload-invalid', 1000);
    assert.deepEqual(result, { kind: 'unavailable', reason: 'invalid-response' });
  }
});

test('runtime diagnostics can target only the fixed browser-wake host', async () => {
  const calls = [];
  const runtime = { async sendNativeMessage(host, request) {
    calls.push([host, request]);
    return { ...request, ok: true, state: { installation: 'verified', configuration: 'missing',
      manager: 'stopped', tunnel: 'not-configured', paused: true, chatAuthorization: 'not-observed' } };
  } };
  await readRuntimeStatus(runtime, 'browser-diagnostic', 1000, 'com.agentcontinue.device_wake');
  assert.equal(calls[0][0], 'com.agentcontinue.device_wake');
  for (const host of ['com.agentcontinue.administrator_owner', 'https://example.invalid', '', null]) {
    await assert.rejects(readRuntimeStatus(runtime, 'fixture', 1000, host), /invalid_request/);
  }
  assert.equal(calls.length, 1);
});

test('official tunnel diagnostics use a separate fixed action and closed bounded state', async () => {
  const requests = [];
  const state = { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured', client: 'running',
    tunnel: 'ready', paused: null, chatAuthorization: 'not-observed' };
  const runtime = { async sendNativeMessage(host, request) {
    assert.equal(host, HOST);
    requests.push(request);
    return { ...request, ok: true, state };
  } };
  assert.equal(typeof readOfficialTunnelStatus, 'function');
  assert.deepEqual(await readOfficialTunnelStatus(runtime, 'official-fixture', 1000),
    { kind: 'observed', state });
  assert.deepEqual(requests, [{ version: 1, id: 'official-fixture', action: 'official-tunnel-status' }]);
  for (const bad of [
    { ...state, path: 'C:\\private' },
    { ...state, mcp: 'verified' },
    { ...state, mcpHealth: 'connected' },
    { ...state, configuration: 'signed' },
    { ...state, client: 'connected' },
    { ...state, tunnel: 'healthy' },
    { ...state, paused: 'false' },
    { ...state, chatAuthorization: 'granted' },
  ]) {
    const result = await readOfficialTunnelStatus({ async sendNativeMessage(host, request) {
      return { ...request, ok: true, state: bad };
    } }, 'official-fixture', 1000);
    assert.deepEqual(result, { kind: 'unavailable', reason: 'invalid-response' });
  }
});

test('official doctor uses a fixed read-only action and strips all unbounded detail', async () => {
  const state = { result: 'fail', failedChecks: ['profile_load'], checks: [
    { id: 'profile_load', status: 'FAIL' }, { id: 'transport', status: 'SKIP' },
  ] };
  const requests = [];
  const runtime = { async sendNativeMessage(host, request) {
    requests.push([host, request]);
    return { ...request, ok: true, state };
  } };
  assert.equal(typeof readOfficialTunnelDoctor, 'function');
  assert.deepEqual(await readOfficialTunnelDoctor(runtime, 'doctor-fixture', 1000), { kind: 'observed', state });
  assert.deepEqual(requests, [[HOST, { version: 1, id: 'doctor-fixture', action: 'official-tunnel-doctor' }]]);
  const unavailable = { result: 'unavailable', failedChecks: [], checks: [] };
  assert.deepEqual(await readOfficialTunnelDoctor({ async sendNativeMessage(host, request) {
    return { ...request, ok: true, state: unavailable };
  } }, 'doctor-unavailable', 1000), { kind: 'observed', state: unavailable });
  for (const bad of [
    { ...state, summary: 'private path' },
    { ...state, failedChecks: ['other'] },
    { ...state, failedChecks: ['profile_load', 'profile_load'], checks: [
      { id: 'profile_load', status: 'FAIL' }, { id: 'transport', status: 'FAIL' },
    ] },
    { ...state, result: 'unknown' },
    { ...state, checks: [{ id: 'profile_load', status: 'FAIL', summary: 'private' }] },
    { ...state, checks: [{ id: '../private', status: 'FAIL' }] },
    { ...state, checks: [{ id: 'profile_load', status: 'FAIL' }, { id: 'profile_load', status: 'FAIL' }] },
  ]) {
    const result = await readOfficialTunnelDoctor({ async sendNativeMessage(host, request) {
      return { ...request, ok: true, state: bad };
    } }, 'doctor-fixture', 1000);
    assert.deepEqual(result, { kind: 'unavailable', reason: 'invalid-response' });
  }
});

test('official tunnel diagnostics preserve ambiguous multi-instance state', async () => {
  const state = { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured', client: 'ambiguous',
    tunnel: 'unknown', paused: null, chatAuthorization: 'not-observed' };
  const runtime = { async sendNativeMessage(host, request) {
    return { ...request, ok: true, state };
  } };
  assert.deepEqual(await readOfficialTunnelStatus(runtime, 'official-ambiguous', 1000),
    { kind: 'observed', state });
});

test('official tunnel diagnostics can target only the fixed browser-wake host', async () => {
  const calls = [];
  const runtime = { async sendNativeMessage(host, request) {
    calls.push([host, request]);
    return { ...request, ok: true, state: { mcp: 'missing', mcpHealth: 'not-configured', configuration: 'missing',
      client: 'stopped', tunnel: 'not-configured', paused: null, chatAuthorization: 'not-observed' } };
  } };
  assert.equal(typeof readOfficialTunnelStatus, 'function');
  await readOfficialTunnelStatus(runtime, 'browser-official', 1000, 'com.agentcontinue.device_wake');
  assert.equal(calls[0][0], 'com.agentcontinue.device_wake');
  for (const host of ['com.agentcontinue.administrator_owner', 'https://example.invalid', '', null]) {
    await assert.rejects(readOfficialTunnelStatus(runtime, 'fixture', 1000, host), /invalid_request/);
  }
  assert.equal(calls.length, 1);
});

test('official runtime control uses fixed actions and preserves bounded operation receipts', async () => {
  assert.equal(typeof controlOfficialRuntime, 'function');
  const state = { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured', client: 'running',
    tunnel: 'ready', paused: false, chatAuthorization: 'not-observed' };
  for (const [action, bridgeAction] of [
    ['adopt', 'official-runtime-adopt'],
    ['repair', 'official-runtime-repair'],
    ['revoke', 'official-runtime-revoke'],
  ]) {
    const requests = [];
    const runtime = { async sendNativeMessage(host, request) {
      assert.equal(host, HOST);
      requests.push(request);
      return { ...request, ok: true, state, operation: { id: request.id, action, status: 'settled' } };
    } };
    assert.deepEqual(await controlOfficialRuntime(runtime, action, 'official-' + action, 1000), {
      kind: 'observed', state, operation: { id: 'official-' + action, action, status: 'settled' },
    });
    assert.deepEqual(requests, [{ version: 1, id: 'official-' + action, action: bridgeAction }]);
  }
});

test('official runtime diagnostics preserve operation status and sanitized state', async () => {
  const state = { mcp: 'configured', mcpHealth: 'idle', configuration: 'configured', client: 'stopped',
    tunnel: 'not-observed', paused: true, chatAuthorization: 'not-observed' };
  const diagnostics = [];
  const runtime = {
    async sendNativeMessage(host, request) {
      return { ...request, ok: true, state, operation: { id: request.id, action: 'adopt', status: 'not-executed' } };
    },
    async sendMessage(message) { diagnostics.push(message.diagnostic); return { ok: true }; },
  };
  const result = await controlOfficialRuntime(runtime, 'adopt', 'adopt-diagnostic', 1000);
  assert.deepEqual(result.operation, { id: 'adopt-diagnostic', action: 'adopt', status: 'not-executed' });
  assert.deepEqual(diagnostics, [{ code: 'native-bridge', action: 'official-runtime-adopt', host: 'device-control',
    outcome: 'observed', reason: 'observed', durationMs: diagnostics[0].durationMs,
    requestId: 'adopt-diagnostic', operationId: 'adopt-diagnostic', operationAction: 'adopt',
    operationStatus: 'not-executed', officialState: state }]);
});

test('official runtime control rejects arbitrary actions, hosts and malformed receipts', async () => {
  let calls = 0;
  const runtime = { sendNativeMessage() { calls++; } };
  for (const action of ['run', 'powershell', '../repair', '', null]) {
    await assert.rejects(controlOfficialRuntime(runtime, action, 'fixture'), /invalid_official_action/);
  }
  await assert.rejects(controlOfficialRuntime(runtime, 'repair', 'fixture', 1000, 'com.agentcontinue.administrator_owner'), /invalid_request/);
  assert.equal(calls, 0);
  const state = { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured', client: 'running',
    tunnel: 'ready', paused: false, chatAuthorization: 'not-observed' };
  for (const bad of [
    { ...state, paused: null, operation: { id: 'fixture', action: 'repair', status: 'settled' }, path: 'C:\\private' },
    { ...state, operation: { id: 'other', action: 'repair', status: 'settled' } },
    { ...state, operation: { id: 'fixture', action: 'revoke', status: 'settled' } },
    { ...state, operation: { id: 'fixture', action: 'repair', status: 'success' } },
  ]) {
    const result = await controlOfficialRuntime({ async sendNativeMessage(host, request) {
      return { ...request, ok: true, ...bad };
    } }, 'repair', 'fixture', 1000);
    assert.deepEqual(result, { kind: 'unavailable', reason: 'invalid-response' });
  }
});

test('startup diagnostics and controls use fixed actions and closed bounded state', async () => {
  const state = { enabled: 'not-configured', task: 'not-observed', entry: 'not-observed', mechanism: 'none',
    helper: 'not-observed', profile: 'not-observed', user: 'not-observed' };
  const requests = [];
  const runtime = { async sendNativeMessage(host, request) {
    requests.push([host, request]);
    return { ...request, ok: true, state };
  } };
  assert.equal(typeof readOfficialStartupStatus, 'function');
  assert.deepEqual(await readOfficialStartupStatus(runtime, 'startup-status', 1000),
    { kind: 'observed', state });
  assert.deepEqual(requests[0], [HOST, { version: 1, id: 'startup-status', action: 'official-startup-status' }]);
  for (const [action, bridgeAction] of [['enable', 'official-startup-enable'], ['disable', 'official-startup-disable']]) {
    const controlled = { async sendNativeMessage(host, request) {
      return { ...request, ok: true, state, operation: { id: request.id, action, status: 'settled' } };
    } };
    assert.deepEqual(await controlOfficialStartup(controlled, action, 'startup-' + action, 1000), {
      kind: 'observed', state, operation: { id: 'startup-' + action, action, status: 'settled' },
    });
  }
  for (const bad of [
    { ...state, path: 'C:\\private' },
    { ...state, enabled: 'true' },
    { ...state, task: 'running' },
    { ...state, entry: 'running' },
    { ...state, mechanism: 'scheduled-task' },
    { ...state, helper: 'changed' },
    { ...state, profile: 'configured' },
    { ...state, user: 'zye12' },
  ]) {
    const result = await readOfficialStartupStatus({ async sendNativeMessage(host, request) {
      return { ...request, ok: true, state: bad };
    } }, 'startup-status', 1000);
    assert.deepEqual(result, { kind: 'unavailable', reason: 'invalid-response' });
  }
});

test('startup controls reject arbitrary actions, hosts and malformed receipts', async () => {
  let calls = 0;
  const runtime = { sendNativeMessage() { calls++; } };
  for (const action of ['run', 'register', '../enable', '', null]) {
    await assert.rejects(controlOfficialStartup(runtime, action, 'fixture'), /invalid_official_startup_action/);
  }
  await assert.rejects(controlOfficialStartup(runtime, 'enable', 'fixture', 1000, 'https://example.invalid'), /invalid_request/);
  assert.equal(calls, 0);
  const state = { enabled: 'disabled', task: 'disabled', entry: 'not-observed', mechanism: 'none',
    helper: 'valid', profile: 'bound', user: 'current' };
  for (const bad of [
    { operation: { id: 'other', action: 'enable', status: 'settled' } },
    { operation: { id: 'fixture', action: 'disable', status: 'settled' } },
    { operation: { id: 'fixture', action: 'enable', status: 'success' } },
    { operation: { id: 'fixture', action: 'enable', status: 'settled', path: 'C:\\private' } },
  ]) {
    const result = await controlOfficialStartup({ async sendNativeMessage(host, request) {
      return { ...request, ok: true, state, ...bad };
    } }, 'enable', 'fixture', 1000);
    assert.deepEqual(result, { kind: 'unavailable', reason: 'invalid-response' });
  }
});

const startupStatusAction = 'official-startup-operation-status';
const startupOperationReply = (pending, operation) => ({
  version: 1, id: pending.id, action: startupStatusAction, ok: true, operation,
});

test('startup operation status queries only the recorded host and preserves each correlated result', async () => {
  for (const [host, action] of [[HOST, 'enable'], [BROWSER_WAKE_HOST, 'disable']]) {
    const pending = { id: 'startup-receipt', host, action, replyObserved: false };
    for (const status of [null, 'in-progress', 'unknown', 'settled', 'not-executed']) {
      const receipt = status === null ? null : { id: pending.id, action, status };
      const calls = [];
      const runtime = { async sendNativeMessage(...args) {
        calls.push(args);
        return startupOperationReply(pending, receipt);
      } };
      assert.deepEqual(await readOfficialStartupOperation(runtime, pending),
        { kind: 'observed', operation: receipt });
      assert.deepEqual(calls, [[host, { version: 1, id: pending.id, action: startupStatusAction, startupAction: action }]]);
    }
  }
});

test('startup operation status rejects invalid pending identities and timeout bounds before transport', async () => {
  const pending = { id: 'startup-receipt', action: 'enable', host: HOST };
  let calls = 0;
  const runtime = { sendNativeMessage() { calls++; } };
  for (const invalid of [
    null, {}, Object.create(pending), { ...pending, id: '' }, { ...pending, id: 'bad/id' },
    { ...pending, action: 'status' }, { ...pending, action: 'constructor' },
    { ...pending, host: undefined }, { ...pending, host: 'com.agentcontinue.other' },
  ]) await assert.rejects(readOfficialStartupOperation(runtime, invalid), /^Error: invalid_request$/);
  for (const timeout of [0, 1.5, Infinity, 120001]) {
    await assert.rejects(readOfficialStartupOperation(runtime, pending, timeout), /^Error: invalid_request$/);
  }
  assert.equal(calls, 0);
});

test('startup operation status rejects malformed or uncorrelated envelopes and receipts without fallback', async () => {
  const pending = { id: 'startup-receipt', action: 'enable', host: HOST };
  const receipt = { id: pending.id, action: pending.action, status: 'settled' };
  const good = startupOperationReply(pending, receipt);
  for (const response of [
    null, { ...good, version: 2 }, { ...good, ok: false }, { ...good, id: 'other' },
    { ...good, action: 'official-startup-status' }, { ...good, startupAction: pending.action },
    { version: 1, id: pending.id, action: startupStatusAction, ok: true },
    { ...good, operation: undefined }, { ...good, operation: [] },
    { ...good, operation: { ...receipt, id: 'other' } },
    { ...good, operation: { ...receipt, action: 'disable' } },
    { ...good, operation: { ...receipt, status: 'unknown-running' } },
    { ...good, operation: { ...receipt, detail: 'synthetic-private-detail' } },
  ]) {
    const hosts = [];
    const result = await readOfficialStartupOperation({ async sendNativeMessage(host) {
      hosts.push(host);
      return response;
    } }, pending, 1000);
    assert.deepEqual(result, { kind: 'unavailable', reason: 'invalid-response' });
    assert.deepEqual(hosts, [HOST]);
  }
});

test('startup operation status sanitizes errors and times out once without reporting a late receipt', async () => {
  const pending = { id: 'startup-receipt', action: 'disable', host: BROWSER_WAKE_HOST };
  const calls = [], messages = [];
  let release;
  const runtime = {
    sendNativeMessage(host) {
      calls.push(host);
      if (calls.length === 1) throw Error('synthetic-private-detail');
      if (calls.length === 2) return Promise.reject(Error('Specified native messaging host not found.'));
      return new Promise(resolve => { release = resolve; });
    },
    sendMessage(message) { messages.push(message); },
  };
  for (const reason of ['transport', 'host-absent', 'timeout']) {
    assert.deepEqual(await readOfficialStartupOperation(runtime, pending, 5), { kind: 'unavailable', reason });
  }
  release(startupOperationReply(pending, null));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [BROWSER_WAKE_HOST, BROWSER_WAKE_HOST, BROWSER_WAKE_HOST]);
  assert.deepEqual(messages.map(({ type, diagnostic: { durationMs, ...diagnostic } }) => {
    assert.ok(Number.isSafeInteger(durationMs) && durationMs >= 0);
    return { type, diagnostic };
  }), ['transport', 'host-absent', 'timeout'].map(reason => ({
    type: 'ACTIVITY_DIAGNOSTIC',
    diagnostic: { code: 'native-bridge', action: startupStatusAction, host: 'device-wake', outcome: 'unavailable', reason },
  })));
});

test('startup operation status diagnostics carry only generic attempt metadata', async () => {
  const pending = { id: 'startup-receipt', action: 'enable', host: HOST };
  const receipt = { id: pending.id, action: pending.action, status: 'in-progress' };
  const messages = [];
  await readOfficialStartupOperation({
    async sendNativeMessage() { return startupOperationReply(pending, receipt); },
    sendMessage(message) { messages.push(message); },
  }, pending, 1000);
  assert.equal(messages.length, 1);
  const { type, diagnostic: { durationMs, ...diagnostic } } = messages[0];
  assert.equal(type, 'ACTIVITY_DIAGNOSTIC');
  assert.ok(Number.isSafeInteger(durationMs) && durationMs >= 0);
  assert.deepEqual(diagnostic,
    { code: 'native-bridge', action: startupStatusAction, host: 'device-control', outcome: 'observed', reason: 'observed' });
  assert.deepEqual(sanitizeNativeBridgeDiagnostic({
    ...diagnostic, durationMs, operationId: receipt.id, operationAction: receipt.action,
    operationStatus: receipt.status, requestId: pending.id, detail: 'synthetic-private-detail',
  }), { ...diagnostic, durationMs });
});

test('startup bridge selection prefers the fixed Windows host and probes wake only on verified absence', async () => {
  const wake = 'com.agentcontinue.device_wake';
  const state = { enabled: 'not-configured', task: 'not-observed', entry: 'not-observed', mechanism: 'none',
    helper: 'not-observed', profile: 'not-observed', user: 'not-observed' };
  const trace = [];
  for (const [primaryResult, browserManaged, expectedHosts, expected] of [
    ['valid', true, [HOST], { kind: 'observed', host: HOST }],
    ['absent', true, [HOST, wake], { kind: 'observed', host: wake }],
    ['absent', false, [HOST], { kind: 'unavailable', reason: 'host-absent', host: HOST }],
    ['forbidden', true, [HOST], { kind: 'unavailable', reason: 'transport', host: HOST }],
    ['transport', true, [HOST], { kind: 'unavailable', reason: 'transport', host: HOST }],
    ['invalid', true, [HOST], { kind: 'unavailable', reason: 'invalid-response', host: HOST }],
    ['timeout', true, [HOST], { kind: 'unavailable', reason: 'timeout', host: HOST }],
  ]) {
    trace.length = 0;
    const runtime = { async sendNativeMessage(host, request) {
      assert.equal(request.action, 'official-startup-status');
      trace.push(host);
      if (host === HOST) {
        if (primaryResult === 'absent') throw Error('Specified native messaging host not found.');
        if (primaryResult === 'forbidden') throw Error('Access to the specified native messaging host is forbidden.');
        if (primaryResult === 'transport') throw Error('Native host has exited.');
        if (primaryResult === 'invalid') return { ...request, ok: true, state: {} };
        if (primaryResult === 'timeout') return new Promise(() => {});
      }
      return { ...request, ok: true, state };
    } };
    const result = await observeOfficialStartupBridge(runtime, { allowWake: () => browserManaged, timeoutMs: 25 });
    assert.deepEqual(trace, expectedHosts);
    assert.deepEqual(result, expected.kind === 'observed' ? { ...expected, state } : expected);
  }
});

test('a fresh startup readback reconciles a replied unknown only with verified active or safely inactive state', () => {
  const enabled = { enabled: 'enabled', task: 'ready', entry: 'not-observed', mechanism: 'task-scheduler',
    helper: 'valid', profile: 'bound', user: 'current' };
  const pending = { id: 'startup', action: 'enable', status: 'unknown', replyObserved: true };
  assert.equal(canResolveOfficialStartupUnknown(pending, enabled), true);
  assert.equal(canResolveOfficialStartupUnknown(pending,
    { ...enabled, task: 'disabled', entry: 'ready', mechanism: 'startup-folder' }), true);
  for (const state of [
    { ...enabled, user: 'mismatch' }, { ...enabled, profile: 'revoked' }, { ...enabled, helper: 'missing' },
    { ...enabled, enabled: 'not-configured' }, { ...enabled, task: 'unknown' }, { ...enabled, entry: 'ready' },
    { ...enabled, entry: 'ready', mechanism: 'conflict' }, { ...enabled, mechanism: 'none' },
  ]) assert.equal(canResolveOfficialStartupUnknown(pending, state), false);
  assert.equal(canResolveOfficialStartupUnknown({ ...pending, replyObserved: false }, enabled), false);
  assert.equal(canResolveOfficialStartupUnknown({ ...pending, status: 'settled' }, enabled), false);
  const disabled = { ...enabled, enabled: 'disabled', task: 'disabled', mechanism: 'none', helper: 'invalid' };
  const disable = { ...pending, action: 'disable' };
  assert.equal(canResolveOfficialStartupUnknown(pending, disabled), true);
  assert.equal(canResolveOfficialStartupUnknown(pending, { ...enabled, enabled: 'disabled' }), true);
  assert.equal(canResolveOfficialStartupUnknown(disable, { ...enabled, enabled: 'disabled' }), true);
  assert.equal(canResolveOfficialStartupUnknown(pending, { ...enabled, enabled: 'disabled', task: 'conflict' }), false);
  assert.equal(canResolveOfficialStartupUnknown(pending, {
    ...enabled, enabled: 'disabled', entry: 'ready', mechanism: 'conflict',
  }), true);
  assert.equal(canResolveOfficialStartupUnknown(pending, {
    ...enabled, enabled: 'disabled', entry: 'conflict', mechanism: 'conflict',
  }), false);
  assert.equal(canResolveOfficialStartupUnknown(disable, disabled), true);
  assert.equal(canResolveOfficialStartupUnknown(disable, { ...disabled, task: 'not-observed' }), true);
  assert.equal(canResolveOfficialStartupUnknown(disable, { ...disabled, task: 'ready' }), false);
  assert.equal(canResolveOfficialStartupUnknown(disable, { ...disabled, entry: 'ready' }), false);
  assert.equal(canResolveOfficialStartupUnknown(disable, enabled), false);
});

test('startup journal serializes tabs, rejects a stale baseline and retains the exact received outcome', async () => {
  let saved, queue = Promise.resolve();
  const storage = {
    async get() { return { [OFFICIAL_STARTUP_OPERATION_KEY]: structuredClone(saved) }; },
    async set(values) { saved = structuredClone(values[OFFICIAL_STARTUP_OPERATION_KEY]); },
  };
  const locks = { request(name, callback) {
    assert.equal(name, 'agent-continue-official-startup-v1');
    const work = queue.then(callback);
    queue = work.catch(() => {});
    return work;
  } };
  const first = createOfficialStartupJournal({ storage, locks });
  const second = createOfficialStartupJournal({ storage, locks });
  const a = { id: 'one', action: 'enable', host: HOST };
  const b = { id: 'two', action: 'disable', host: 'com.agentcontinue.device_wake' };
  const [sent, rejected] = await Promise.all([first.begin(null, a), second.begin(null, b)]);
  assert.deepEqual(sent, { ...a, status: 'unknown', replyObserved: false, readbackConfirmed: false });
  assert.equal(rejected, null);
  assert.deepEqual(await second.read(), { ok: true, record: sent });
  assert.equal(await second.recordReply(sent, operation('other', 'enable', 'settled')), null);
  const enabled = { enabled: 'enabled', task: 'ready', entry: 'not-observed', mechanism: 'task-scheduler',
    helper: 'valid', profile: 'bound', user: 'current' };
  assert.equal(await second.confirmReadback(sent, HOST, enabled), null);
  const received = await first.recordReply(sent, operation('one', 'enable', 'unknown'));
  assert.equal(received.replyObserved, true);
  assert.equal(await second.confirmReadback(received, b.host, enabled), null);
  const confirmed = await second.confirmReadback(received, HOST, enabled);
  assert.deepEqual(confirmed, { ...received, readbackConfirmed: true });
  assert.equal(await second.begin(null, b), null);
  assert.equal(await first.begin(received, b), null);
  assert.equal(await second.begin(confirmed, b, () => false), null);
  assert.deepEqual(await second.begin(confirmed, b), { ...b, status: 'unknown', replyObserved: false, readbackConfirmed: false });
  assert.equal(await first.recordReply(sent, operation('one', 'enable', 'settled')), null);
  assert.equal((await first.read()).record.id, 'two');
});

test('startup journal never grants dispatch without an observed write or a usable shared lock', async () => {
  let saved, mode = 'drops';
  const storage = {
    async get() {
      if (mode === 'readback-down') throw new Error('unreadable journal');
      return { [OFFICIAL_STARTUP_OPERATION_KEY]: structuredClone(saved) };
    },
    async set(values) {
      if (mode === 'drops') return;
      saved = structuredClone(values[OFFICIAL_STARTUP_OPERATION_KEY]);
      if (mode === 'throws-after-write') { mode = 'normal'; throw new Error('lost acknowledgment'); }
      if (mode === 'fails-readback') mode = 'readback-down';
    },
  };
  const locks = { request: (_, callback) => callback() };
  const journal = createOfficialStartupJournal({ storage, locks });
  const request = { id: 'persist', action: 'enable', host: HOST };
  assert.equal(await createOfficialStartupJournal({ storage }).begin(null, request), null);
  assert.equal(await journal.begin(null, request), null);
  mode = 'throws-after-write';
  assert.equal(await journal.begin(null, request), null);
  const unsent = (await journal.read()).record;
  assert.equal(unsent.status, 'not-executed');
  mode = 'fails-readback';
  assert.equal(await journal.begin(unsent, { ...request, id: 'unreadable' }), null);
  mode = 'normal';
  assert.equal((await journal.read()).record.status, 'unknown');
  assert.equal(await journal.begin(null, { ...request, id: 'retry' }), null);
  saved = { ...saved, token: 'malformed' };
  assert.deepEqual(await journal.read(), { ok: false });
  assert.equal(await journal.begin(null, request), null);
});

test('runtime diagnostics reject bad requests and sanitize transport failures', async () => {
  let calls = 0;
  const runtime = { sendNativeMessage() { calls++; } };
  for (const id of ['', '../bad', 'x'.repeat(65), null]) {
    await assert.rejects(readRuntimeStatus(runtime, id), /invalid_request/);
  }
  for (const timeout of [0, -1, 120001, NaN, '10']) {
    await assert.rejects(readRuntimeStatus(runtime, 'fixture', timeout), /invalid_request/);
  }
  assert.equal(calls, 0);
  assert.deepEqual(await readRuntimeStatus({ sendNativeMessage() { throw Error('Specified native messaging host not found.'); } }, 'fixture'),
    { kind: 'unavailable', reason: 'host-absent' });
  const leaked = await readRuntimeStatus({ sendNativeMessage() { throw Error('C:\\private\\runtime.key'); } }, 'fixture');
  assert.deepEqual(leaked, { kind: 'unavailable', reason: 'transport' });
  assert.equal(JSON.stringify(leaked).includes('runtime.key'), false);
});

test('arbitrary commands, IDs, and timeouts are rejected before transport', async () => {
  let calls = 0;
  const runtime = { sendNativeMessage() { calls++; } };
  for (const action of ['powershell', '../status', 'constructor', '', {}, null]) {
    await assert.rejects(controlDevice(runtime, action, 'fixture'), /invalid_action/);
  }
  for (const id of ['../invalid', '', 'x'.repeat(65), {}, null]) {
    await assert.rejects(controlDevice(runtime, 'status', id), /invalid_request/);
  }
  for (const timeout of [0, -1, 120001, NaN, '15']) {
    await assert.rejects(controlDevice(runtime, 'status', 'fixture', timeout), /invalid_request/);
  }
  assert.equal(calls, 0);
});

test('strict response correlation, required fields, and closed schemas', () => {
  const good = envelope({ paused: null, connection: 'unknown' });
  assert.deepEqual(decodeResponse(good, 'fixture', 'status'), { kind: 'observed', paused: null, connection: 'unknown' });
  const bad = [null, [], {}, { ...good, version: 2 }, { ...good, id: 'other' }, { ...good, action: 'reconnect' },
    { ...good, ok: 1 }, { ...good, output: 'private' }, { ...good, state: {} },
    { ...good, state: { paused: 0, connection: 'ready' } },
    { ...good, state: { paused: false, connection: 'healthy' } },
    { ...good, state: { paused: true, connection: 'ready', command: 'private' } },
    { ...good, ok: false }, { version: 1, id: 'fixture', action: 'status', ok: false, error: 'private' },
    { id: 'fixture', ok: true, state: { ready: true } }];
  for (const value of bad) assert.throws(() => decodeResponse(value, 'fixture', 'status'), /invalid_response/);
  assert.deepEqual(decodeResponse({ version: 1, id: 'fixture', action: 'status', ok: false }, 'fixture', 'status'), { kind: 'rejected' });
});

test('bounded operation evidence preserves unknown without inventing success', () => {
  for (const status of ['in-progress', 'unknown-running', 'settled', 'not-executed', 'unknown']) {
    const state = { paused: null, connection: 'unknown', operation: operation('one', 'reconnect', status) };
    assert.deepEqual(decodeResponse(envelope(state), 'fixture', 'status'), { kind: 'observed', ...state });
  }
  for (const op of [null, {}, operation('x'.repeat(65)), operation('../one'), operation('one', 'shell'),
    operation('one', 'reconnect', 'success'), { ...operation('one'), output: 'private' }]) {
    assert.throws(() => decodeResponse(envelope({ paused: false, connection: 'ready', operation: op }), 'fixture', 'status'), /invalid_response/);
  }
});

test('a matching not-executed receipt clears a retained intent without replaying a mutation', async () => {
  const pending = { version: 1, id: 'not-executed-query', action: 'reconnect' };
  const f = fixture({ data: { [PENDING_KEY]: pending }, respond: request =>
    reply(request, { paused: true, connection: 'disconnected', operation: operation(pending.id, pending.action, 'not-executed') }) });
  await f.controller.initialize();
  await f.controller.run('status');
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].request.id, pending.id);
  assert.equal(f.calls[0].request.action, 'status');
  assert.equal(f.controller.getState().pending, null);
  assert.equal(f.controller.getState().observation.operation.status, 'not-executed');
  assert.equal(f.controller.getState().canMutate, true);
});

test('only the exact native-host-not-found error establishes absent registration', async () => {
  assert.deepEqual(await controlDevice({ sendNativeMessage() { throw Error('Specified native messaging host not found.'); } }, 'status'),
    { kind: 'unavailable', reason: 'host-absent' });
  for (const message of ['Access denied: C:\\private\\secret', 'Native host has exited.', 'not found']) {
    const result = await controlDevice({ sendNativeMessage() { throw Error(message); } }, 'status');
    assert.deepEqual(result, { kind: 'unavailable', reason: 'transport' });
    assert.ok(!JSON.stringify(result).includes(message));
  }
});

test('timeout makes one attempt and ignores late replies', async () => {
  let calls = 0, finish;
  const result = await controlDevice({ sendNativeMessage(host, request) {
    calls++;
    return new Promise(resolve => { finish = () => resolve(reply(request)); });
  } }, 'disconnect-and-pause', 'fixture', 5);
  assert.deepEqual(result, { kind: 'unavailable', reason: 'timeout' });
  finish();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(calls, 1);
  assert.deepEqual(result, { kind: 'unavailable', reason: 'timeout' });
});

test('remote lifecycle envelopes bind immutable target identity without browser SSH metadata', async () => {
  const target = 'a'.repeat(64), calls = [];
  const runtime = { async sendNativeMessage(host, value) { calls.push(value); return reply(value); } };
  assert.deepEqual(await controlDevice(runtime, 'status', 'remote-one', 100, target),
    { kind: 'observed', paused: false, connection: 'ready' });
  assert.deepEqual(calls, [{ version: 2, target, id: 'remote-one', action: 'status' }]);
  assert.deepEqual(decodeResponse(reply(calls[0]), 'remote-one', 'status', target),
    { kind: 'observed', paused: false, connection: 'ready' });
  for (const response of [reply({ version: 1, id: 'remote-one', action: 'status' }),
    reply({ ...calls[0], target: 'b'.repeat(64) }), { ...reply(calls[0]), host: 'private' }]) {
    assert.throws(() => decodeResponse(response, 'remote-one', 'status', target), /invalid_response/);
  }
  for (const invalid of ['', 'local', '../remote', 'x'.repeat(64), {}, 1]) {
    await assert.rejects(controlDevice(runtime, 'status', 'x', 100, invalid), /invalid_request/);
  }
  assert.equal(calls.length, 1);
});

test('target controllers isolate local and other-server pending receipts across reload and storage changes', async () => {
  const target = 'a'.repeat(64), other = 'b'.repeat(64);
  const local = { version: 1, id: 'local-unconfirmed', action: 'reconnect' };
  const data = { [PENDING_KEY]: local }, locks = [], calls = [];
  const storage = { async get() { return structuredClone(data); },
    async set(value) { Object.assign(data, structuredClone(value)); } };
  const options = { storage, permissions: { async contains() { return true; } },
    locks: { async request(name, run) { locks.push(name); return run(); } },
    runtime: { async sendNativeMessage(host, value) { calls.push(value); return reply(value); } } };
  const first = createDeviceController({ ...options, target }); await first.initialize();
  assert.equal(first.getState().pending, null); assert.equal(first.getState().target, target);
  await first.run('status'); await first.run('reconnect');
  const pending = first.getState().pending;
  assert.equal(pending.action, 'reconnect'); assert.deepEqual(data[PENDING_KEY], local);
  assert.deepEqual(data[PENDING_KEY + ':' + target], pending);
  assert.ok(locks.every(name => name.endsWith(':' + target)));
  const second = createDeviceController({ ...options, target: other }); await second.initialize();
  assert.equal(second.getState().pending, null); assert.equal(second.getState().canMutate, false);
  const reload = createDeviceController({ ...options, target }); await reload.initialize();
  assert.deepEqual(reload.getState().pending, pending);
  options.runtime.sendNativeMessage = async (host, value) => {
    calls.push(value); return reply(value, { paused: true, connection: 'disconnected', operation: operation(pending.id, pending.action, 'settled') });
  };
  await reload.run('status');
  assert.deepEqual(calls.at(-1), { version: 2, target, id: pending.id, action: 'status' });
  assert.equal(reload.getState().pending, null); assert.deepEqual(data[PENDING_KEY], local);
  assert.equal(data[PENDING_KEY + ':' + target], null);
  assert.equal(Object.hasOwn(data, PENDING_KEY + ':' + other), false);
});

test('browser-managed mutations use the observed owner and never fall back to the legacy bridge', async () => {
  const local = { version: 1, id: 'legacy-pending', action: 'reconnect' };
  const f = fixture({ data: { [PENDING_KEY]: local } });
  const messages = [];
  let ownerId = 'owner-before', active = true;
  const runtime = {
    async sendNativeMessage() { assert.fail('must not fallback'); },
    async sendMessage(value) {
      messages.push(value);
      if (!active || value.request.action !== 'status' && value.ownerId !== ownerId) return null;
      return { ownerId, response: reply(value.request) };
    },
  };
  const c = createDeviceController({ ...f.dependencies, runtime, browserManaged: true });
  await c.initialize();
  await c.run('status');
  assert.equal(c.getState().canMutate, true);
  ownerId = 'owner-after';
  await c.run('disconnect-and-pause');
  assert.equal(messages.at(-1).ownerId, 'owner-before');
  const pending = c.getState().pending;
  assert.equal(pending.action, 'disconnect-and-pause');
  assert.deepEqual(f.data[PENDING_KEY], local);
  assert.deepEqual(f.data[PENDING_KEY + ':browser-managed'], pending);
  active = false;
  await c.run('status');
  assert.equal(messages.at(-1).request.id, pending.id);
  assert.equal(c.getState().canMutate, false);
  assert.equal(f.calls.length, 0);
});

test('browser-managed status accepts only a correlated, bounded missing-bridge result', async () => {
  for (const [makeReply, registration] of [
    [id => ({ id, error: 'host-absent' }), 'absent'],
    [() => ({ id: 'stale', error: 'host-absent' }), 'unknown'],
    [id => ({ id, error: 'host-absent', details: 'private' }), 'unknown'],
    [id => ({ id, error: 'transport' }), 'unknown'],
  ]) {
    const f = fixture();
    const runtime = { sendMessage: async ({ request }) => makeReply(request.id) };
    const controller = createDeviceController({ ...f.dependencies, runtime, browserManaged: true });
    await controller.initialize();
    await controller.run('status');
    const state = controller.getState();
    assert.equal(state.registration, registration);
    assert.equal(state.observation, null);
    assert.equal(state.canMutate, false);
    assert.deepEqual(f.writes, []);
  }
});

function fixture(options = {}) {
  const data = structuredClone(options.data || {});
  const calls = [], permissionRequests = [], writes = [];
  let granted = options.granted ?? true;
  let respond = options.respond || (request => reply(request));
  let tail = Promise.resolve();
  const storage = {
    async get() { if (options.readFailure) throw Error('private'); return structuredClone(data); },
    async set(value) { if (options.writeFailure) throw Error('private'); writes.push(structuredClone(value)); Object.assign(data, structuredClone(value)); },
  };
  const locks = { request(name, config, callback) {
    if (typeof config === 'function') callback = config;
    const task = tail.then(() => callback({ name }));
    tail = task.catch(() => {});
    return task;
  } };
  const dependencies = {
    runtime: { async sendNativeMessage(host, request) { calls.push({ host, request }); return respond(request); } },
    permissions: {
      async contains(value) { assert.deepEqual(value, { permissions: ['nativeMessaging'] }); if (options.permissionFailure) throw Error('private'); return granted; },
      request(value) { permissionRequests.push(value); granted = options.acceptPermission ?? true; return Promise.resolve(granted); },
    },
    storage, locks: options.noLocks ? null : locks, timeoutMs: options.timeoutMs ?? 10,
  };
  return { controller: createDeviceController(dependencies), dependencies, data, calls, writes, permissionRequests,
    respond(value) { respond = value; }, revoke() { granted = false; } };
}

test('load and check never request permission; absent permission never reaches transport', async () => {
  const f = fixture({ granted: false });
  await f.controller.initialize();
  assert.equal(f.calls.length, 0);
  assert.equal(f.controller.getState().permission, 'absent');
  await f.controller.run('status');
  await f.controller.run('reconnect');
  assert.deepEqual(f.permissionRequests, []);
  assert.deepEqual(f.calls, []);
  assert.equal(f.controller.getState().registration, 'unchecked');
});

test('explicit risk consent is required and permission request occurs synchronously in the gesture', async () => {
  const f = fixture({ granted: false });
  await f.controller.initialize();
  await f.controller.requestPermission(false);
  assert.equal(f.permissionRequests.length, 0);
  const pending = f.controller.requestPermission(true);
  assert.deepEqual(f.permissionRequests, [{ permissions: ['nativeMessaging'] }]);
  await pending;
  assert.equal(f.controller.getState().permission, 'granted');
  assert.equal(f.calls.length, 0);
  assert.equal(f.controller.getState().canMutate, false);
});

test('a stale permission read cannot overwrite a later revocation', async () => {
  const f = fixture();
  await f.controller.initialize();
  let release;
  f.dependencies.permissions.contains = () => new Promise(resolve => { release = resolve; });
  const old = f.controller.initialize();
  while (!release) await new Promise(resolve => setImmediate(resolve));
  f.dependencies.permissions.contains = async () => false;
  await f.controller.initialize();
  release(true);
  await old;
  assert.equal(f.controller.getState().permission, 'absent');
  assert.equal(f.controller.getState().canMutate, false);
  assert.deepEqual(f.calls, []);
});

test('a late permission request result cannot overwrite a newer permission read', async () => {
  const f = fixture({ granted: false });
  await f.controller.initialize();
  let release;
  f.dependencies.permissions.request = () => new Promise(resolve => { release = resolve; });
  const old = f.controller.requestPermission(true);
  await f.controller.initialize();
  release(true);
  await old;
  assert.equal(f.controller.getState().permission, 'absent');
  assert.deepEqual(f.calls, []);
});

test('late device status cannot restore readiness across permission revocation and regrant', async () => {
  const f = fixture();
  await f.controller.initialize();
  let release;
  f.respond(request => new Promise(resolve => { release = () => resolve(reply(request)); }));
  const old = f.controller.run('status');
  while (!release) await new Promise(resolve => setImmediate(resolve));
  f.revoke();
  await f.controller.initialize();
  release();
  await old;
  f.dependencies.permissions.contains = async () => true;
  await f.controller.initialize();
  assert.equal(f.controller.getState().observation, null);
  assert.equal(f.controller.getState().canMutate, false);
  assert.equal(f.calls.length, 1);
  f.respond(request => reply(request));
  await f.controller.run('status');
  assert.equal(f.controller.getState().canMutate, true);
});

test('an old-epoch mutation receipt preserves its durable ID until a fresh status reconciles it', async () => {
  const f = fixture();
  await f.controller.initialize();
  await f.controller.run('status');
  let release;
  f.respond(request => new Promise(resolve => { release = () => resolve(reply(request, {
    paused: true, connection: 'disconnected', operation: operation(request.id, request.action, 'settled'),
  })); }));
  const old = f.controller.run('disconnect-and-pause');
  while (!release) await new Promise(resolve => setImmediate(resolve));
  const pending = f.controller.getState().pending;
  f.revoke();
  await f.controller.initialize();
  release();
  await old;
  assert.deepEqual(f.controller.getState().pending, pending);
  f.dependencies.permissions.contains = async () => true;
  await f.controller.initialize();
  assert.equal(f.controller.getState().canMutate, false);
  f.respond(request => reply(request, { paused: true, connection: 'disconnected',
    operation: operation(pending.id, pending.action, 'settled') }));
  await f.controller.run('status');
  assert.equal(f.controller.getState().pending, null);
  assert.equal(f.calls.filter(({ request }) => request.action !== 'status').length, 1);
});

test('permission denied, unavailable, and host absent are distinct from unknown state', async () => {
  const denied = fixture({ granted: false, acceptPermission: false });
  await denied.controller.initialize();
  await denied.controller.requestPermission(true);
  assert.equal(denied.controller.getState().permission, 'absent');
  const unknown = fixture({ permissionFailure: true });
  await unknown.controller.initialize();
  await unknown.controller.run('status');
  assert.equal(unknown.controller.getState().permission, 'unknown');
  assert.equal(unknown.calls.length, 0);
  const absent = fixture({ respond() { throw Error('Specified native messaging host not found.'); } });
  await absent.controller.initialize();
  await absent.controller.run('status');
  assert.equal(absent.controller.getState().permission, 'granted');
  assert.equal(absent.controller.getState().registration, 'absent');
  assert.equal(absent.controller.getState().observation, null);
});

test('mutation needs a known check and records intent before sending once', async () => {
  const f = fixture();
  await f.controller.initialize();
  await f.controller.run('reconnect');
  assert.equal(f.calls.length, 0);
  await f.controller.run('status');
  assert.equal(f.controller.getState().canMutate, true);
  f.respond(request => {
    assert.deepEqual(f.data[PENDING_KEY], { version: 1, id: request.id, action: request.action });
    return reply(request, { paused: null, connection: 'unknown', operation: operation(request.id, request.action) });
  });
  await f.controller.run('disconnect-and-pause');
  assert.equal(f.calls.length, 2);
  assert.equal(f.controller.getState().canMutate, false);
  await f.controller.run('reconnect');
  assert.equal(f.calls.length, 2);
});

test('observed pause permits both manual actions without claiming tunnel readiness or successful access', async () => {
  for (const paused of [true, false]) {
    for (const action of ['disconnect-and-pause', 'reconnect']) {
      const f = fixture({ respond: request => reply(request, { paused, connection: 'unknown' }) });
      await f.controller.initialize();
      assert.equal(f.controller.getState().canMutate, false);
      await f.controller.run('status');
      assert.equal(f.controller.getState().registration, 'reachable');
      assert.deepEqual(f.controller.getState().observation, { kind: 'observed', paused, connection: 'unknown' });
      assert.equal(f.controller.getState().canMutate, true);
      assert.equal(f.controller.getState().feedback, 'observed');
      f.respond(request => {
        assert.deepEqual(f.data[PENDING_KEY], { version: 1, id: request.id, action });
        return reply(request, { paused, connection: 'unknown', operation: operation(request.id, action, 'settled') });
      });
      await f.controller.run(action);
      assert.deepEqual(f.calls.map(call => call.request.action), ['status', action]);
      assert.equal(f.data[PENDING_KEY], null);
      assert.equal(f.controller.getState().observation.connection, 'unknown');
      assert.equal(f.controller.getState().observation.operation.status, 'settled');
      assert.equal(f.controller.getState().canMutate, true);
    }
  }
});

test('saved-connection repair requires a fresh unpaused observation and records its own intent', async () => {
  for (const paused of [true, false]) {
    const f = fixture({ respond: request => reply(request, { paused, connection: 'unknown' }) });
    await f.controller.initialize();
    await f.controller.run('status');
    assert.equal(f.controller.getState().canRepair, !paused);
    f.respond(request => reply(request, { paused, connection: 'unknown',
      operation: operation(request.id, 'repair-saved-connection', 'settled') }));
    await f.controller.run('repair-saved-connection');
    assert.deepEqual(f.calls.map(call => call.request.action), paused ? ['status'] : ['status', 'repair-saved-connection']);
    if (!paused) {
      assert.equal(f.data[PENDING_KEY], null);
      assert.equal(f.controller.getState().observation.operation.action, 'repair-saved-connection');
    }
  }
});

test('null pause remains locked regardless of tunnel label and invalidates an earlier boolean observation', async () => {
  for (const connection of ['unknown', 'ready', 'disconnected']) {
    const f = fixture({ respond: request => reply(request, { paused: true, connection: 'unknown' }) });
    await f.controller.initialize();
    await f.controller.run('status');
    assert.equal(f.controller.getState().canMutate, true);
    f.respond(request => reply(request, { paused: null, connection }));
    await f.controller.run('status');
    assert.equal(f.controller.getState().registration, 'reachable');
    assert.equal(f.controller.getState().observation.paused, null);
    assert.equal(f.controller.getState().canMutate, false);
    await f.controller.run('reconnect');
    await f.controller.run('disconnect-and-pause');
    assert.deepEqual(f.calls.map(call => call.request.action), ['status', 'status']);
  }
});

test('boolean pause with unknown tunnel still requires permission, healthy journaling, and cross-page locks', async () => {
  for (const options of [{ granted: false }, { readFailure: true }, { writeFailure: true }, { noLocks: true }]) {
    const f = fixture({ ...options, respond: request => reply(request, { paused: false, connection: 'unknown' }) });
    await f.controller.initialize();
    await f.controller.run('status');
    await f.controller.run('reconnect');
    assert.equal(f.controller.getState().canMutate, false);
    assert.equal(f.calls.filter(call => call.request.action !== 'status').length, 0);
  }
});

test('unknown mutation survives reload and clears only with matching settled evidence', async () => {
  const f = fixture();
  await f.controller.initialize();
  await f.controller.run('status');
  f.respond(() => new Promise(() => {}));
  await f.controller.run('reconnect');
  const pending = structuredClone(f.data[PENDING_KEY]);
  const resumed = createDeviceController(f.dependencies);
  await resumed.initialize();
  assert.equal(resumed.getState().canMutate, false);
  for (const [paused, connection] of [[false, 'ready'], [true, 'unknown'], [false, 'unknown']]) {
    for (const op of [undefined, operation('unrelated', 'reconnect', 'settled'),
      operation(pending.id, 'disconnect-and-pause', 'settled'), operation(pending.id, pending.action, 'unknown-running'),
      operation(pending.id, pending.action, 'unknown')]) {
      f.respond(request => reply(request, { paused, connection, ...(op ? { operation: op } : {}) }));
      await resumed.run('status');
      assert.equal(resumed.getState().canMutate, false);
      assert.deepEqual(f.data[PENDING_KEY], pending);
      await resumed.run('disconnect-and-pause');
      assert.equal(f.calls.filter(call => call.request.action !== 'status').length, 1);
    }
  }
  f.respond(request => reply(request, { paused: false, connection: 'unknown', operation: operation(pending.id, pending.action, 'settled') }));
  await resumed.run('status');
  assert.equal(resumed.getState().canMutate, true);
  assert.equal(resumed.getState().observation.connection, 'unknown');
  assert.equal(f.data[PENDING_KEY], null);
});

test('a resumed status polls the retained mutation ID rather than a new random request ID', async () => {
  const pending = { version: 1, id: 'retained-operation', action: 'reconnect' };
  const f = fixture({ data: { [PENDING_KEY]: pending }, respond: request =>
    reply(request, { paused: false, connection: 'ready', ...(request.id === pending.id ?
      { operation: operation(pending.id, pending.action, 'settled') } : {}) }) });
  await f.controller.initialize();
  await f.controller.run('status');
  assert.equal(f.calls[0].request.id, pending.id);
  assert.equal(f.data[PENDING_KEY], null);
  assert.equal(f.controller.getState().canMutate, true);
  assert.equal(f.calls.filter(call => call.request.action !== 'status').length, 0);
});

test('status remains available while mutation pending; stale mutation reply cannot overwrite newer status', async () => {
  const f = fixture();
  await f.controller.initialize();
  await f.controller.run('status');
  let finish;
  f.respond(request => new Promise(resolve => { finish = () => resolve(reply(request, { paused: null, connection: 'unknown', operation: operation(request.id, request.action) })); }));
  const mutation = f.controller.run('reconnect');
  while (!finish) await new Promise(resolve => setTimeout(resolve, 0));
  const pending = f.data[PENDING_KEY];
  f.respond(request => reply(request, { paused: true, connection: 'disconnected', operation: operation(pending.id, pending.action, 'settled') }));
  await f.controller.run('status');
  finish();
  await mutation;
  assert.equal(f.controller.getState().observation.connection, 'disconnected');
  assert.equal(f.data[PENDING_KEY], null);
});

test('a pending host operation blocks mutations even without a prior local intent', async () => {
  const f = fixture({ respond: request => reply(request, { paused: false, connection: 'ready', operation: operation('existing') }) });
  await f.controller.initialize();
  await f.controller.run('status');
  assert.equal(f.controller.getState().canMutate, false);
  assert.equal(f.data[PENDING_KEY].id, 'existing');
  const other = createDeviceController(f.dependencies);
  await other.initialize();
  f.respond(request => reply(request));
  await other.run('status');
  await other.run('disconnect-and-pause');
  await f.controller.run('reconnect');
  assert.equal(f.data[PENDING_KEY].id, 'existing');
  assert.equal(other.getState().canMutate, false);
  assert.equal(f.calls.filter(call => call.request.action !== 'status').length, 0);
});

test('failed host-intent persistence survives missing storage and generic status until durable recovery and matching settlement', async () => {
  const options = { writeFailure: true };
  const f = fixture(options);
  const pending = { version: 1, id: 'adopted-host', action: 'reconnect' };
  await f.controller.initialize();
  f.respond(request => reply(request, { paused: true, connection: 'unknown', operation: operation(pending.id, pending.action, 'unknown') }));
  await f.controller.run('status');
  assert.deepEqual(f.controller.getState().pending, pending);
  assert.equal(f.controller.getState().journalHealthy, false);
  assert.equal(f.data[PENDING_KEY], undefined);
  f.respond(request => reply(request, { paused: true, connection: 'unknown' }));
  for (let attempt = 0; attempt < 2; attempt++) {
    await f.controller.refreshPending();
    await f.controller.run('status');
    assert.deepEqual(f.controller.getState().pending, pending);
    assert.equal(f.controller.getState().journalHealthy, false);
    assert.equal(f.controller.getState().canMutate, false);
    await f.controller.run('disconnect-and-pause');
  }
  options.writeFailure = false;
  await f.controller.refreshPending();
  assert.deepEqual(f.data[PENDING_KEY], pending);
  assert.equal(f.controller.getState().journalHealthy, true);
  await f.controller.run('status');
  assert.equal(f.controller.getState().canMutate, false);
  const other = createDeviceController(f.dependencies);
  await other.initialize();
  await other.run('status');
  assert.equal(other.getState().canMutate, false);
  for (const op of [operation('unrelated', pending.action, 'settled'), operation(pending.id, 'disconnect-and-pause', 'settled')]) {
    f.respond(request => reply(request, { paused: false, connection: 'ready', operation: op }));
    await f.controller.run('status');
    assert.deepEqual(f.controller.getState().pending, pending);
    assert.equal(f.controller.getState().canMutate, false);
  }
  f.respond(request => reply(request, { paused: false, connection: 'unknown', operation: operation(pending.id, pending.action, 'settled') }));
  await f.controller.run('status');
  assert.equal(f.controller.getState().canMutate, true);
  assert.equal(f.data[PENDING_KEY], null);
  assert.equal(f.calls.filter(call => call.request.action !== 'status').length, 0);
});

test('quarantined intent never overwrites a conflicting durable page intent', async () => {
  const options = { writeFailure: true };
  const f = fixture(options);
  const adopted = { version: 1, id: 'host-pending', action: 'reconnect' };
  const other = { version: 1, id: 'other-page', action: 'disconnect-and-pause' };
  await f.controller.initialize();
  f.respond(request => reply(request, { paused: true, connection: 'unknown', operation: operation(adopted.id) }));
  await f.controller.run('status');
  options.writeFailure = false;
  f.data[PENDING_KEY] = structuredClone(other);
  f.respond(request => reply(request));
  await f.controller.refreshPending();
  await f.controller.run('status');
  assert.deepEqual(f.controller.getState().pending, adopted);
  assert.deepEqual(f.data[PENDING_KEY], other);
  assert.equal(f.controller.getState().journalHealthy, false);
  assert.equal(f.controller.getState().canMutate, false);
  assert.deepEqual(f.writes, []);
});

test('a failed clear that may already have committed still quarantines the prior intent until matching settlement', async () => {
  const f = fixture();
  const pending = { version: 1, id: 'host-pending', action: 'reconnect' };
  await f.controller.initialize();
  f.respond(request => reply(request, { paused: true, connection: 'unknown', operation: operation(pending.id) }));
  await f.controller.run('status');
  const set = f.dependencies.storage.set;
  let failClear = true;
  f.dependencies.storage.set = async values => {
    await set(values);
    if (failClear && values[PENDING_KEY] === null) throw Error('private ambiguous write');
  };
  f.respond(request => reply(request, { paused: false, connection: 'unknown', operation: operation(pending.id, pending.action, 'settled') }));
  await f.controller.run('status');
  assert.equal(f.data[PENDING_KEY], null);
  assert.deepEqual(f.controller.getState().pending, pending);
  assert.equal(f.controller.getState().journalHealthy, false);
  f.respond(request => reply(request));
  await f.controller.run('status');
  assert.deepEqual(f.data[PENDING_KEY], pending);
  assert.deepEqual(f.controller.getState().pending, pending);
  assert.equal(f.controller.getState().canMutate, false);
  failClear = false;
  f.respond(request => reply(request, { paused: false, connection: 'unknown', operation: operation(pending.id, pending.action, 'settled') }));
  await f.controller.run('status');
  assert.equal(f.data[PENDING_KEY], null);
  assert.equal(f.controller.getState().pending, null);
  assert.equal(f.controller.getState().canMutate, true);
  assert.equal(f.calls.filter(call => call.request.action !== 'status').length, 0);
});

test('bad journal, failed persistence, unavailable locks, and revoked permission fail closed', async () => {
  for (const options of [{ data: { [PENDING_KEY]: { id: '../invalid' } } }, { readFailure: true }, { writeFailure: true }, { noLocks: true }]) {
    const f = fixture(options);
    await f.controller.initialize();
    await f.controller.run('status');
    await f.controller.run('reconnect');
    assert.equal(f.calls.filter(call => call.request.action !== 'status').length, 0);
    assert.equal(f.controller.getState().canMutate, false);
  }
  const f = fixture();
  await f.controller.initialize();
  await f.controller.run('status');
  f.revoke();
  await f.controller.run('reconnect');
  assert.equal(f.calls.length, 1);
  assert.equal(f.controller.getState().canMutate, false);
});

test('two pages cannot start overlapping mutations using the shared journal', async () => {
  const f = fixture({ respond: request => reply(request, { paused: true, connection: 'unknown' }) });
  const other = createDeviceController(f.dependencies);
  await f.controller.initialize();
  await other.initialize();
  await f.controller.run('status');
  await other.run('status');
  f.respond(request => reply(request, { paused: true, connection: 'unknown', operation: operation(request.id, request.action) }));
  await Promise.all([f.controller.run('reconnect'), other.run('disconnect-and-pause')]);
  assert.equal(f.calls.filter(call => call.request.action !== 'status').length, 1);
});

test('delayed cross-page status cannot resurrect a settled operation after a newer completed action', async () => {
  const old = { version: 1, id: 'older-operation', action: 'reconnect' };
  const f = fixture({ data: { [PENDING_KEY]: old }, timeoutMs: 1000 });
  const other = createDeviceController(f.dependencies);
  await f.controller.initialize();
  await other.initialize();
  let release, started;
  const sent = new Promise(resolve => { started = resolve; });
  f.respond(request => new Promise(resolve => {
    release = () => resolve(reply(request, { paused: false, connection: 'ready',
      operation: operation(old.id, old.action) }));
    started();
  }));
  const delayed = f.controller.run('status');
  await sent;
  try {
    f.respond(request => reply(request, { paused: false, connection: 'ready',
      operation: operation(old.id, old.action, 'settled') }));
    await other.run('status');
    assert.equal(f.data[PENDING_KEY], null);
    let latest;
    f.respond(request => {
      latest = operation(request.id, request.action, 'settled');
      return reply(request, { paused: true, connection: 'disconnected', operation: latest });
    });
    await other.run('disconnect-and-pause');
    assert.equal(f.data[PENDING_KEY], null);
    release();
    await delayed;
    assert.equal(f.data[PENDING_KEY], null, 'an old reply must not restore a completed intent');
    f.respond(request => reply(request, { paused: true, connection: 'disconnected', operation: latest }));
    await f.controller.run('status');
    await other.run('status');
    assert.equal(f.controller.getState().canMutate, true);
    assert.equal(other.getState().canMutate, true);
    assert.equal(f.calls.filter(call => call.request.action !== 'status').length, 1);
  } finally { release(); await delayed; }
});

test('an empty-to-pending-to-empty cycle also invalidates an older cross-page status', async () => {
  const f = fixture({ timeoutMs: 1000 });
  const other = createDeviceController(f.dependencies);
  await f.controller.initialize();
  await other.initialize();
  let release, started;
  const sent = new Promise(resolve => { started = resolve; });
  const old = operation('host-existing');
  f.respond(request => new Promise(resolve => {
    release = () => resolve(reply(request, { paused: false, connection: 'ready', operation: old }));
    started();
  }));
  const delayed = f.controller.run('status');
  await sent;
  try {
    f.respond(request => reply(request, { paused: false, connection: 'ready', operation: old }));
    await other.run('status');
    assert.equal(f.data[PENDING_KEY].id, old.id, 'genuinely outstanding host work is still adopted');
    f.respond(request => reply(request, { paused: false, connection: 'ready',
      operation: operation(old.id, old.action, 'settled') }));
    await other.run('status');
    release();
    await delayed;
    assert.equal(f.data[PENDING_KEY], null, 'equal empty snapshots are not proof that the journal never changed');
    await f.controller.run('status');
    assert.equal(f.controller.getState().canMutate, true);
    assert.equal(f.calls.filter(call => call.request.action !== 'status').length, 0);
  } finally { release(); await delayed; }
});

test('delayed old status cannot erase or replace a newer pending operation', async () => {
  for (const status of ['in-progress', 'settled']) {
    const old = { version: 1, id: 'older-operation', action: 'reconnect' };
    const f = fixture({ data: { [PENDING_KEY]: old }, timeoutMs: 1000 });
    const other = createDeviceController(f.dependencies);
    await f.controller.initialize();
    await other.initialize();
    let release, started;
    const sent = new Promise(resolve => { started = resolve; });
    f.respond(request => new Promise(resolve => {
      release = () => resolve(reply(request, { paused: false, connection: 'ready',
        operation: operation(old.id, old.action, status) }));
      started();
    }));
    const delayed = f.controller.run('status');
    await sent;
    try {
      f.respond(request => reply(request, { paused: false, connection: 'ready',
        operation: operation(old.id, old.action, 'settled') }));
      await other.run('status');
      f.respond(request => reply(request, { paused: true, connection: 'unknown',
        operation: operation(request.id, request.action, 'unknown-running') }));
      await other.run('disconnect-and-pause');
      const newer = structuredClone(f.data[PENDING_KEY]);
      const writes = f.writes.length;
      release();
      await delayed;
      assert.deepEqual(f.data[PENDING_KEY], newer);
      assert.equal(f.writes.length, writes, 'stale status must not write the shared journal');
      await f.controller.run('reconnect');
      await other.run('reconnect');
      assert.equal(f.calls.filter(call => call.request.action !== 'status').length, 1);
      assert.equal(f.controller.getState().canMutate, false);
      f.respond(request => reply(request, { paused: true, connection: 'unknown',
        operation: operation(newer.id, newer.action, 'settled') }));
      await f.controller.run('status');
      await other.run('status');
      assert.equal(f.data[PENDING_KEY], null);
      assert.equal(f.controller.getState().canMutate, true);
      assert.equal(other.getState().canMutate, true);
    } finally { release(); await delayed; }
  }
});

test('a changed shared revision requires a fresh manual observation before another mutation', async () => {
  const f = fixture();
  const other = createDeviceController(f.dependencies);
  await f.controller.initialize();
  await other.initialize();
  await f.controller.run('status');
  await other.run('status');
  f.respond(request => reply(request, { paused: true, connection: 'disconnected',
    operation: operation(request.id, request.action, 'settled') }));
  await other.run('disconnect-and-pause');
  await f.controller.run('reconnect');
  assert.equal(f.calls.filter(call => call.request.action !== 'status').length, 1);
  assert.equal(f.controller.getState().canMutate, false);
  f.respond(request => reply(request, { paused: true, connection: 'disconnected' }));
  await f.controller.run('status');
  assert.equal(f.controller.getState().canMutate, true);
});

test('an unread journal cannot relabel a delayed status with the newer cached revision', async () => {
  const options = { timeoutMs: 1000 };
  const f = fixture(options);
  const other = createDeviceController(f.dependencies);
  await f.controller.initialize();
  await other.initialize();
  await other.run('status');
  let release, started;
  const sent = new Promise(resolve => { started = resolve; });
  f.respond(request => new Promise(resolve => {
    release = () => resolve(reply(request, { paused: false, connection: 'ready' }));
    started();
  }));
  const delayed = f.controller.run('status');
  await sent;
  try {
    f.respond(request => reply(request, { paused: true, connection: 'disconnected',
      operation: operation(request.id, request.action, 'settled') }));
    await other.run('disconnect-and-pause');
    await f.controller.refreshPending();
    options.readFailure = true;
    release();
    await delayed;
    assert.equal(f.controller.getState().journalHealthy, false);
    options.readFailure = false;
    await f.controller.refreshPending();
    assert.equal(f.controller.getState().canMutate, false, 'recovered storage is not a fresh status at the cached revision');
    assert.equal(f.controller.getState().observation, null);
    await f.controller.run('reconnect');
    assert.equal(f.calls.filter(call => call.request.action !== 'status').length, 1);
    f.respond(request => reply(request, { paused: true, connection: 'disconnected' }));
    await f.controller.run('status');
    assert.equal(f.controller.getState().canMutate, true);
    assert.equal(f.calls.filter(call => call.request.action !== 'status').length, 1);
  } finally { options.readFailure = false; release(); await delayed; }
});

test('an unread journal cannot certify a reply even when the cached revision did not change', async () => {
  const options = {};
  const f = fixture(options);
  await f.controller.initialize();
  await f.controller.run('status');
  f.respond(request => {
    options.readFailure = true;
    return reply(request);
  });
  await f.controller.run('status');
  options.readFailure = false;
  await f.controller.refreshPending();
  assert.equal(f.controller.getState().observation, null);
  assert.equal(f.controller.getState().canMutate, false);
  await f.controller.run('reconnect');
  assert.equal(f.calls.filter(call => call.request.action !== 'status').length, 0);
  f.respond(request => reply(request));
  await f.controller.run('status');
  assert.equal(f.controller.getState().canMutate, true);
});

test('a failed clear cannot re-quarantine an operation another page has durably settled and superseded', async () => {
  const f = fixture();
  const other = createDeviceController(f.dependencies);
  await f.controller.initialize();
  f.respond(request => reply(request, { paused: false, connection: 'ready', operation: operation('existing') }));
  await f.controller.run('status');
  const set = f.dependencies.storage.set;
  let failClear = true;
  f.dependencies.storage.set = async values => {
    await set(values);
    if (failClear && values[PENDING_KEY] === null) {
      failClear = false;
      throw Error('ambiguous synthetic clear');
    }
  };
  f.respond(request => reply(request, { paused: true, connection: 'disconnected',
    operation: operation('existing', 'reconnect', 'settled') }));
  await f.controller.run('status');
  assert.equal(f.controller.getState().journalHealthy, false);
  assert.equal(f.data[PENDING_KEY], null);
  await other.initialize();
  await other.run('status');
  let latest;
  f.respond(request => {
    latest = operation(request.id, request.action, 'settled');
    return reply(request, { paused: true, connection: 'disconnected', operation: latest });
  });
  await other.run('disconnect-and-pause');
  await f.controller.refreshPending();
  assert.equal(f.data[PENDING_KEY], null, 'local quarantine must not overwrite later durable progress');
  f.respond(request => reply(request, { paused: true, connection: 'disconnected', operation: latest }));
  await f.controller.run('status');
  assert.equal(f.controller.getState().canMutate, true);
  assert.equal(f.calls.filter(call => call.request.action !== 'status').length, 1);
});

test('malformed shared revisions fail closed without native mutation or repair writes', async () => {
  assert.equal(REVISION_KEY, 'deviceControlRevisionV1');
  for (const revision of [false, 1, {}, [], '../path', 'a'.repeat(65)]) {
    const f = fixture({ data: { [REVISION_KEY]: revision } });
    await f.controller.initialize();
    await f.controller.run('status');
    await f.controller.run('reconnect');
    assert.equal(f.controller.getState().journalHealthy, false);
    assert.equal(f.controller.getState().canMutate, false);
    assert.equal(f.calls.filter(call => call.request.action !== 'status').length, 0);
    assert.deepEqual(f.writes, []);
  }
});

test('revision and pending writes finish under the shared lock before a mutation is sent', async () => {
  const f = fixture({ timeoutMs: 1000 });
  const other = createDeviceController(f.dependencies);
  await f.controller.initialize();
  await other.initialize();
  await f.controller.run('status');
  await other.run('status');
  const set = f.dependencies.storage.set;
  let release, started;
  const sent = new Promise(resolve => { started = resolve; });
  const committed = new Promise(resolve => { release = resolve; });
  let delayedOnce = false;
  f.dependencies.storage.set = async values => {
    if (values[PENDING_KEY] && !delayedOnce) {
      delayedOnce = true;
      started();
      await committed;
    }
    await set(values);
  };
  f.respond(request => reply(request, { paused: true, connection: 'unknown',
    operation: operation(request.id, request.action) }));
  const first = f.controller.run('reconnect');
  let second;
  await sent;
  try {
    assert.equal(typeof f.data[REVISION_KEY], 'string');
    assert.equal(f.data[PENDING_KEY], undefined);
    second = other.run('disconnect-and-pause');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.calls.filter(call => call.request.action !== 'status').length, 0);
    release();
    await Promise.all([first, second]);
    assert.equal(f.calls.filter(call => call.request.action !== 'status').length, 1);
    assert.equal(f.data[PENDING_KEY].action, 'reconnect');
    assert.deepEqual(Object.keys(f.writes[0]), [REVISION_KEY]);
    assert.deepEqual(Object.keys(f.writes[1]), [PENDING_KEY]);
  } finally { release(); await Promise.all([first, second]); }
});

test('revision-write rejection before or after commit recovers a known-unsent intent with generic status', async () => {
  for (const commitFirst of [false, true]) {
    const f = fixture();
    await f.controller.initialize();
    await f.controller.run('status');
    const set = f.dependencies.storage.set;
    let failOnce = true;
    f.dependencies.storage.set = async values => {
      if (failOnce && Object.hasOwn(values, REVISION_KEY)) {
        failOnce = false;
        if (commitFirst) await set(values);
        throw Error('ambiguous synthetic revision write');
      }
      await set(values);
    };
    await f.controller.run('reconnect');
    const pending = f.controller.getState().pending;
    assert.ok(pending);
    assert.equal(f.controller.getState().journalHealthy, false);
    assert.equal(f.data[PENDING_KEY], undefined);
    assert.equal(f.calls.filter(call => call.request.action !== 'status').length, 0);
    await f.controller.refreshPending();
    assert.equal(f.data[PENDING_KEY] ?? null, null, 'a never-dispatched intent must not be queued for a fictitious host receipt');
    assert.equal(f.controller.getState().pending, null);
    assert.equal(f.controller.getState().canMutate, false);
    await f.controller.run('status');
    assert.equal(f.controller.getState().canMutate, true);
    const other = createDeviceController(f.dependencies);
    await other.initialize();
    await other.run('status');
    assert.equal(other.getState().canMutate, true);
    assert.equal(f.calls.filter(call => call.request.action !== 'status').length, 0);
  }
});

test('pending-write rejection before or after commit recovers a known-unsent intent without a host settlement', async () => {
  for (const commitFirst of [false, true]) {
    const f = fixture();
    await f.controller.initialize();
    await f.controller.run('status');
    const set = f.dependencies.storage.set;
    let failOnce = true;
    f.dependencies.storage.set = async values => {
      if (failOnce && values[PENDING_KEY]) {
        failOnce = false;
        if (commitFirst) await set(values);
        throw Error('ambiguous synthetic pending write');
      }
      await set(values);
    };
    await f.controller.run('disconnect-and-pause');
    const pending = f.controller.getState().pending;
    assert.ok(pending);
    const advanced = f.data[REVISION_KEY];
    assert.equal(typeof advanced, 'string');
    assert.equal(f.controller.getState().journalHealthy, false);
    assert.equal(f.calls.filter(call => call.request.action !== 'status').length, 0);
    await f.controller.refreshPending();
    assert.equal(f.data[PENDING_KEY] ?? null, null, 'only source-known unsent metadata may be retired without a receipt');
    assert.equal(f.controller.getState().pending, null);
    assert.equal(f.controller.getState().canMutate, false);
    assert.equal(f.calls.filter(call => call.request.action !== 'status').length, 0);
    f.respond(request => reply(request, { paused: true, connection: 'unknown' }));
    await f.controller.run('status');
    assert.equal(f.controller.getState().canMutate, true);
    assert.equal(f.calls.filter(call => call.request.action !== 'status').length, 0);
  }
});

test('one explicit generic status recovers a failed unsent admission without an automatic mutation or retry', async () => {
  for (const key of [REVISION_KEY, PENDING_KEY]) {
    for (const commitFirst of [false, true]) {
      const f = fixture();
      await f.controller.initialize();
      await f.controller.run('status');
      const set = f.dependencies.storage.set;
      let failOnce = true;
      f.dependencies.storage.set = async values => {
        if (failOnce && Object.hasOwn(values, key)) {
          failOnce = false;
          if (commitFirst) await set(values);
          throw Error('synthetic pre-transport admission failure');
        }
        await set(values);
      };
      await f.controller.run('reconnect');
      assert.equal(f.controller.getState().canMutate, false);
      assert.deepEqual(f.calls.map(call => call.request.action), ['status']);
      await f.controller.run('status');
      assert.equal(f.data[PENDING_KEY] ?? null, null);
      assert.equal(f.controller.getState().canMutate, true);
      assert.deepEqual(f.calls.map(call => call.request.action), ['status', 'status']);
    }
  }
});

test('known-unsent recovery never clears a newer operation dispatched by another controller', async () => {
  const f = fixture();
  const other = createDeviceController(f.dependencies);
  await f.controller.initialize();
  await other.initialize();
  await f.controller.run('status');
  await other.run('status');
  const set = f.dependencies.storage.set;
  let failOnce = true;
  f.dependencies.storage.set = async values => {
    if (failOnce && Object.hasOwn(values, REVISION_KEY)) {
      failOnce = false;
      throw Error('synthetic uncommitted revision');
    }
    await set(values);
  };
  await f.controller.run('reconnect');
  assert.equal(f.calls.filter(call => call.request.action !== 'status').length, 0);
  f.respond(request => reply(request, { paused: true, connection: 'unknown',
    operation: operation(request.id, request.action, 'unknown-running') }));
  await other.run('disconnect-and-pause');
  const foreign = structuredClone(f.data[PENDING_KEY]);
  const writes = f.writes.length;
  await f.controller.refreshPending();
  assert.deepEqual(f.data[PENDING_KEY], foreign);
  assert.equal(f.writes.length, writes);
  f.respond(request => reply(request, { paused: true, connection: 'unknown' }));
  await f.controller.run('status');
  assert.deepEqual(f.data[PENDING_KEY], foreign);
  assert.equal(f.controller.getState().canMutate, false);
  assert.equal(f.calls.filter(call => call.request.action !== 'status').length, 1);
});

test('generic status and recovered storage never retire an actually dispatched unknown operation', async () => {
  const options = { timeoutMs: 5 };
  const f = fixture(options);
  await f.controller.initialize();
  await f.controller.run('status');
  f.respond(() => new Promise(() => {}));
  await f.controller.run('reconnect');
  const pending = structuredClone(f.data[PENDING_KEY]);
  assert.equal(f.controller.getState().feedback, 'timeout');
  options.readFailure = true;
  await f.controller.refreshPending();
  options.readFailure = false;
  await f.controller.refreshPending();
  f.respond(request => reply(request));
  await f.controller.run('status');
  await f.controller.run('disconnect-and-pause');
  assert.deepEqual(f.data[PENDING_KEY], pending);
  assert.equal(f.controller.getState().canMutate, false);
  assert.equal(f.calls.filter(call => call.request.action !== 'status').length, 1);
});

test('known-unsent cleanup retries metadata only after a rejected clear, before or after commit', async () => {
  for (const commitFirst of [false, true]) {
    const f = fixture();
    await f.controller.initialize();
    await f.controller.run('status');
    const set = f.dependencies.storage.set;
    let rejectAdmission = true, rejectCleanup = true;
    f.dependencies.storage.set = async values => {
      if (rejectAdmission && values[PENDING_KEY]) {
        rejectAdmission = false;
        await set(values);
        throw Error('synthetic committed unsent admission');
      }
      if (rejectCleanup && values[PENDING_KEY] === null) {
        rejectCleanup = false;
        if (commitFirst) await set(values);
        throw Error('synthetic ambiguous unsent cleanup');
      }
      await set(values);
    };
    await f.controller.run('reconnect');
    await f.controller.refreshPending();
    assert.equal(f.controller.getState().journalHealthy, false);
    assert.equal(f.calls.filter(call => call.request.action !== 'status').length, 0);
    await f.controller.refreshPending();
    assert.equal(f.data[PENDING_KEY] ?? null, null);
    await f.controller.run('status');
    assert.equal(f.controller.getState().canMutate, true);
    assert.equal(f.calls.filter(call => call.request.action !== 'status').length, 0);
  }
});

test('a reloaded controller cannot infer that persisted intent was never dispatched by its owner', async () => {
  const f = fixture();
  await f.controller.initialize();
  await f.controller.run('status');
  const set = f.dependencies.storage.set;
  let failOnce = true;
  f.dependencies.storage.set = async values => {
    await set(values);
    if (failOnce && values[PENDING_KEY]) {
      failOnce = false;
      throw Error('synthetic committed unsent admission');
    }
  };
  await f.controller.run('reconnect');
  const pending = structuredClone(f.data[PENDING_KEY]);
  const reloaded = createDeviceController(f.dependencies);
  await reloaded.initialize();
  await reloaded.run('status');
  assert.deepEqual(f.data[PENDING_KEY], pending);
  assert.equal(reloaded.getState().canMutate, false);
  await f.controller.refreshPending();
  assert.equal(f.data[PENDING_KEY], null);
  await reloaded.run('status');
  assert.equal(reloaded.getState().canMutate, true);
  assert.equal(f.calls.filter(call => call.request.action !== 'status').length, 0);
});

test('mutations with missing, rejected, or unrelated operation evidence remain locked', async () => {
  for (const respond of [request => reply(request), request => ({ ...request, ok: false }),
    request => reply(request, { paused: false, connection: 'ready', operation: operation('other', request.action, 'settled') }),
    request => ({ ...reply(request), id: 'other' })]) {
    const f = fixture();
    await f.controller.initialize();
    await f.controller.run('status');
    f.respond(respond);
    await f.controller.run('reconnect');
    assert.equal(f.controller.getState().canMutate, false);
    assert.equal(f.data[PENDING_KEY].action, 'reconnect');
    await f.controller.run('disconnect-and-pause');
    await f.controller.requestPermission(true);
    assert.equal(f.calls.length, 2);
    assert.equal(f.permissionRequests.length, 0);
  }
});

test('matching settled mutation receipt is not conflated with known connection or success', async () => {
  for (const action of ['disconnect-and-pause', 'reconnect']) {
    const f = fixture();
    await f.controller.initialize();
    await f.controller.run('status');
    f.respond(request => reply(request, { paused: null, connection: 'unknown', operation: operation(request.id, action, 'settled') }));
    await f.controller.run(action);
    assert.equal(f.data[PENDING_KEY], null);
    assert.equal(f.controller.getState().observation.connection, 'unknown');
    assert.equal(f.controller.getState().canMutate, false);
  }
});

test('permission request exception and non-consent never imply a granted permission', async () => {
  const f = fixture({ granted: false });
  await f.controller.initialize();
  for (const consent of [undefined, 'true', 1, {}, null]) await f.controller.requestPermission(consent);
  assert.equal(f.permissionRequests.length, 0);
  f.dependencies.permissions.request = () => { throw Error('private path'); };
  await f.controller.requestPermission(true);
  assert.equal(f.controller.getState().permission, 'unknown');
  assert.equal(f.controller.getState().feedback, 'permission-unavailable');
  assert.equal(f.calls.length, 0);
});

function browserFixture(options = {}) {
  const f = fixture({ timeoutMs: 200, ...options });
  const messages = [];
  let handler = request => reply(request);
  const runtime = {
    sendNativeMessage() { assert.fail('browser-managed control must never use the legacy host'); },
    async sendMessage(value) {
      messages.push(structuredClone(value));
      return { ownerId: value.ownerId || 'browser-owner', response: await handler(value.request) };
    },
  };
  const dependencies = { ...f.dependencies, runtime, browserManaged: true };
  return { ...f, dependencies, messages, controller: createDeviceController(dependencies),
    handle(next) { handler = next; } };
}

test('browser Pause remains available during a pending Reconnect and a busy status read', async () => {
  const f = browserFixture();
  await f.controller.initialize(); await f.controller.run('status');
  const releases = [];
  f.handle(request => new Promise(resolve => releases.push(() => resolve(reply(request)))));
  const reconnect = f.controller.run('reconnect');
  while (!f.messages.some(value => value.request.action === 'reconnect')) await new Promise(setImmediate);
  const primary = structuredClone(f.controller.getState().pending);
  const status = f.controller.run('status');
  while (f.messages.filter(value => value.request.action === 'status').length < 2) await new Promise(setImmediate);
  assert.equal(f.controller.getState().canPause, true);
  const pause = f.controller.run('disconnect-and-pause');
  while (!f.messages.some(value => value.request.action === 'disconnect-and-pause')) await new Promise(setImmediate);
  assert.deepEqual(f.controller.getState().pending, primary);
  const secondary = f.controller.getState().priorityPause;
  assert.equal(secondary.action, 'disconnect-and-pause');
  assert.equal(secondary.ownerId, 'browser-owner');
  assert.notEqual(secondary.id, primary.id);
  assert.deepEqual(f.data[client.PRIORITY_PAUSE_KEY + ':browser-managed'], secondary);
  assert.equal(f.controller.getState().canPause, false);
  await f.controller.run('disconnect-and-pause');
  assert.equal(f.messages.filter(value => value.request.action === 'disconnect-and-pause').length, 1);
  for (const release of releases) release();
  await Promise.all([reconnect, status, pause]);
});

test('two browser receipts settle only their own slots using original IDs without a mutation retry', async () => {
  const f = browserFixture();
  await f.controller.initialize(); await f.controller.run('status');
  f.handle(request => reply(request, { paused: null, connection: 'unknown', operation: operation(request.id, request.action) }));
  await f.controller.run('reconnect');
  const primary = structuredClone(f.controller.getState().pending);
  assert.equal(f.controller.getState().canPause, true, 'unknown paused-state does not disable emergency Pause');
  await f.controller.run('disconnect-and-pause');
  const secondary = structuredClone(f.controller.getState().priorityPause);
  assert.ok(secondary);
  const before = f.messages.length;
  f.handle(request => reply(request, { paused: true, connection: 'disconnected',
    operation: operation(request.id, request.id === secondary.id ? secondary.action : primary.action, 'settled') }));
  await f.controller.run('status');
  assert.deepEqual(f.messages.slice(before).map(value => [value.request.action, value.request.id]),
    [['status', secondary.id], ['status', primary.id]]);
  assert.equal(f.controller.getState().priorityPause, null);
  assert.equal(f.controller.getState().pending, null);
  assert.equal(f.controller.getState().canMutate, true);
  assert.equal(f.messages.filter(value => value.request.action !== 'status').length, 2);
});

test('browser generic negative and unrelated receipts cannot clear either mutation slot', async () => {
  const f = browserFixture();
  await f.controller.initialize(); await f.controller.run('status');
  f.handle(request => reply(request));
  await f.controller.run('reconnect'); await f.controller.run('disconnect-and-pause');
  const { pending, priorityPause } = f.controller.getState();
  assert.ok(pending); assert.ok(priorityPause);
  for (const handler of [request => ({ ...request, ok: false }), request => reply(request, {
    paused: true, connection: 'disconnected', operation: operation('unrelated', 'disconnect-and-pause', 'settled') })]) {
    f.handle(handler); await f.controller.run('status');
    assert.deepEqual(f.controller.getState().pending, pending);
    assert.deepEqual(f.controller.getState().priorityPause, priorityPause);
    assert.equal(f.controller.getState().canPause, false);
  }
});

test('browser pending owner identity survives reload and a transport timeout, but not permission loss', async () => {
  const f = browserFixture({ timeoutMs: 5 });
  await f.controller.initialize(); await f.controller.run('status');
  f.handle(() => new Promise(() => {})); await f.controller.run('reconnect');
  assert.equal(f.controller.getState().canPause, true);
  assert.equal(f.controller.getState().pending.ownerId, 'browser-owner');
  const reload = browserFixture({ data: f.data, timeoutMs: 5 });
  await reload.controller.initialize();
  assert.equal(reload.controller.getState().canPause, true);
  reload.handle(() => new Promise(() => {})); await reload.controller.run('status');
  assert.equal(reload.controller.getState().canPause, true);
  reload.revoke(); await reload.controller.initialize();
  assert.equal(reload.controller.getState().canPause, false);
  const count = reload.messages.length;
  await reload.controller.run('disconnect-and-pause');
  assert.equal(reload.messages.length, count);
});

test('an ambiguous priority Pause write never dispatches or erases the primary intent', async () => {
  for (const commitFirst of [false, true]) {
    const f = browserFixture();
    await f.controller.initialize(); await f.controller.run('status');
    await f.controller.run('reconnect');
    const primary = structuredClone(f.controller.getState().pending);
    const key = client.PRIORITY_PAUSE_KEY + ':browser-managed';
    const set = f.dependencies.storage.set;
    let fail = true;
    f.dependencies.storage.set = async values => {
      if (fail && Object.hasOwn(values, key)) {
        fail = false; if (commitFirst) await set(values); throw Error('ambiguous synthetic pause write');
      }
      return set(values);
    };
    await f.controller.run('disconnect-and-pause');
    assert.equal(f.messages.filter(value => value.request.action === 'disconnect-and-pause').length, 0);
    assert.deepEqual(f.controller.getState().pending, primary);
    assert.equal(f.controller.getState().journalHealthy, false);
    await f.controller.refreshPending();
    assert.equal(f.data[key] ?? null, null);
    assert.deepEqual(f.controller.getState().pending, primary);
  }
});

test('two browser pages share a single priority Pause reservation without holding a lock over IPC', async () => {
  const f = browserFixture();
  await f.controller.initialize(); await f.controller.run('status'); await f.controller.run('reconnect');
  const other = createDeviceController(f.dependencies); await other.initialize();
  f.handle(() => new Promise(() => {}));
  const first = f.controller.run('disconnect-and-pause');
  while (!f.messages.some(value => value.request.action === 'disconnect-and-pause')) await new Promise(setImmediate);
  assert.equal(other.getState().canPause, true, 'the second page initially has a stale empty priority slot');
  await other.run('disconnect-and-pause');
  assert.equal(other.getState().canPause, false);
  assert.equal(f.messages.filter(value => value.request.action === 'disconnect-and-pause').length, 1);
  await first;
});

test('a reply from a replacement browser owner cannot retire the old owner operation', async () => {
  const f = browserFixture();
  await f.controller.initialize(); await f.controller.run('status'); await f.controller.run('reconnect');
  const retained = structuredClone(f.controller.getState().pending);
  f.dependencies.runtime.sendMessage = async value => ({ ownerId: 'replacement-owner', response: reply(value.request, {
    paused: true, connection: 'disconnected', operation: operation(retained.id, retained.action, 'not-executed') }) });
  await f.controller.run('status');
  assert.deepEqual(f.controller.getState().pending, retained);
  assert.equal(f.controller.getState().ownerId, 'browser-owner');
  assert.equal(f.controller.getState().canMutate, false);
});

test('browser priority Pause journals reject missing or conflicting owner identity', async () => {
  for (const secondary of [
    { version: 1, id: 'pause', action: 'disconnect-and-pause' },
    { version: 1, id: 'pause', action: 'disconnect-and-pause', ownerId: 'other-owner' },
    { version: 1, id: 'pause', action: 'reconnect', ownerId: 'browser-owner' },
  ]) {
    const f = browserFixture({ data: {
      [PENDING_KEY + ':browser-managed']: { version: 1, id: 'primary', action: 'reconnect', ownerId: 'browser-owner' },
      [client.PRIORITY_PAUSE_KEY + ':browser-managed']: secondary,
    } });
    await f.controller.initialize(); await f.controller.run('disconnect-and-pause');
    assert.equal(f.controller.getState().journalHealthy, false);
    assert.equal(f.controller.getState().canPause, false);
    assert.deepEqual(f.messages, []);
  }
});

test('a newer Pause observation cannot be overwritten by a late ready Reconnect snapshot', async () => {
  const f = browserFixture();
  await f.controller.initialize(); await f.controller.run('status');
  let release;
  f.handle(request => request.action === 'reconnect' ? new Promise(resolve => {
    release = () => resolve(reply(request, { paused: false, connection: 'ready',
      operation: operation(request.id, request.action, 'settled') }));
  }) : reply(request, { paused: true, connection: 'disconnected', operation: operation(request.id, request.action, 'settled') }));
  const reconnect = f.controller.run('reconnect');
  while (!release) await new Promise(setImmediate);
  const primary = structuredClone(f.controller.getState().pending);
  await f.controller.run('disconnect-and-pause');
  assert.equal(f.controller.getState().observation.paused, true);
  release(); await reconnect;
  assert.equal(f.controller.getState().observation.paused, true);
  assert.deepEqual(f.controller.getState().pending, primary, 'only a fresh exact read may reconcile the superseded reconnect');
});

test('a browser terminal-clear quarantine cannot resurrect an old Pause after another page completed a newer Pause', async () => {
  for (const commitFirst of [false, true]) {
    const primaryKey = PENDING_KEY + ':browser-managed', pauseKey = client.PRIORITY_PAUSE_KEY + ':browser-managed';
    const primary = { version: 1, id: 'unresolved-primary', action: 'reconnect', ownerId: 'browser-owner' };
    const oldPause = { version: 1, id: 'settled-old-pause', action: 'disconnect-and-pause', ownerId: 'browser-owner' };
    const f = browserFixture({ data: { [primaryKey]: primary, [pauseKey]: oldPause } });
    f.handle(request => reply(request, { paused: true, connection: 'disconnected', operation: operation(request.id,
      request.id === primary.id ? 'reconnect' : 'disconnect-and-pause', request.id === primary.id ? 'unknown-running' : 'settled') }));
    const set = f.dependencies.storage.set;
    let fail = true;
    f.dependencies.storage.set = async values => {
      if (fail && values[pauseKey] === null) {
        fail = false; if (commitFirst) await set(values); throw Error('ambiguous terminal clear');
      }
      return set(values);
    };
    await f.controller.initialize(); await f.controller.run('status');
    assert.equal(f.controller.getState().journalHealthy, false);
    const other = createDeviceController(f.dependencies);
    await other.initialize(); await other.run('status');
    await other.run('disconnect-and-pause');
    assert.equal(f.data[pauseKey], null);
    await f.controller.refreshPending(); await other.refreshPending();
    assert.equal(f.data[pauseKey], null, 'an already-proved terminal record cannot be restored over completed later progress');
    assert.deepEqual(f.data[primaryKey], primary);
    assert.equal(f.controller.getState().canPause, true);
    assert.equal(other.getState().canPause, true);
    assert.equal(f.messages.filter(value => value.request.action === 'disconnect-and-pause').length, 1);
  }
});

test('official MCP tool inspection validates closed bounded schema and sanitizes failures', async () => {
  assert.equal(typeof readOfficialMcpTools, 'function');
  const valid = {
    available: true,
    profileInitNotification: true,
    mcpState: 'discovered',
    initializeOk: false,
    serverDiscoverOk: true,
    toolCount: 4,
    toolNames: ['echo', 'research_ssh', 'windows_powershell', 'windows_status'],
  };
  const requests = [];
  const res = await readOfficialMcpTools({
    async sendNativeMessage(host, req) {
      requests.push([host, req]);
      return { ...req, ok: true, state: valid };
    },
  }, 'mcp-tools-fixture', 1000, 'com.agentcontinue.device_wake');
  assert.deepEqual(requests, [['com.agentcontinue.device_wake', { version: 1, id: 'mcp-tools-fixture', action: 'official-mcp-tools' }]]);
  assert.deepEqual(res, { kind: 'observed', state: valid });
  const bad = await readOfficialMcpTools({
    async sendNativeMessage(_h, req) {
      return { ...req, ok: true, state: { ...valid, toolNames: ['bad name with spaces'] } };
    },
  }, 'mcp-tools-bad', 1000);
  assert.equal(bad.kind, 'unavailable');
  assert.equal(bad.reason, 'invalid-response');
  await assert.rejects(readOfficialMcpTools({ sendNativeMessage() {} }, 'fixture', 1000, 'bad.host'), /invalid_request/);
});

test('official tunnel fleet APIs validate closed bounded schema, key reference constraints, and host allowlist', async () => {
  const sampleFleet = {
    fleetAvailable: true,
    clientCount: 2,
    aliases: [{
      alias: 'dot-2',
      tunnelIdSuffix: '1234abcd',
      configuration: 'configured',
      paused: false,
      profileInitNotification: true,
      client: 'running',
      tunnel: 'ready',
      mcpState: 'discovered',
      initializeOk: true,
      serverDiscoverOk: true,
      toolCount: 4,
    }],
  };
  const fleetRes = await readOfficialTunnelFleet({
    async sendNativeMessage(_h, req) { return { ...req, ok: true, fleet: sampleFleet }; },
  }, 'fleet-status-1', 1000, BROWSER_WAKE_HOST);
  assert.equal(fleetRes.kind, 'observed');
  assert.equal(fleetRes.fleet.aliases[0].alias, 'dot-2');

  const badFleet = await readOfficialTunnelFleet({
    async sendNativeMessage(_h, req) { return { ...req, ok: true, fleet: { ...sampleFleet, extraSecret: 'C:\\secret' } }; },
  }, 'fleet-status-bad', 1000);
  assert.equal(badFleet.kind, 'unavailable');
  assert.equal(badFleet.reason, 'invalid-response');

  const aliasOp = await controlOfficialTunnelAlias({
    async sendNativeMessage(_h, req) {
      return { version: 1, id: req.id, action: req.action, ok: true, operation: { id: req.id, action: 'repair', status: 'settled' }, fleet: sampleFleet };
    },
  }, 'repair', 'dot-2', 'fleet-op-1', 1000);
  assert.equal(aliasOp.kind, 'observed');
  assert.equal(aliasOp.operation.status, 'settled');

  await assert.rejects(
    provisionOfficialTunnelAlias({ sendNativeMessage() {} }, {
      alias: 'dot-2',
      tunnelId: 'tunnel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      apiKeyRef: 'sk-raw-api-key',
    }, 'prov-bad-key'),
    /invalid_request/,
  );

  const provOk = await provisionOfficialTunnelAlias({
    async sendNativeMessage(_h, req) {
      return { version: 1, id: req.id, action: req.action, ok: true, operation: { id: req.id, action: 'provision', status: 'settled' }, fleet: sampleFleet };
    },
  }, {
    alias: 'dot-2',
    tunnelId: 'tunnel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    apiKeyRef: 'env:TUNNEL_KEY_2',
    mcpCommand: 'node C:/server.cjs',
  }, 'prov-ok');
  assert.equal(provOk.kind, 'observed');

  const recoverOk = await recoverOfficialTunnelFleet({
    async sendNativeMessage(_h, req) {
      return { ...req, ok: true, operation: { id: req.id, action: 'recover-all', status: 'settled' }, fleet: sampleFleet };
    },
  }, 'rec-ok');
  assert.equal(recoverOk.kind, 'observed');
  assert.equal(recoverOk.operation.action, 'recover-all');

  const validState = { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured', client: 'running', tunnel: 'ready', paused: false, chatAuthorization: 'not-observed' };
  const upgradeOk = await upgradeOfficialRuntimeMcp({
    async sendNativeMessage(host, req) {
      assert.equal(host, BROWSER_WAKE_HOST);
      assert.deepEqual(req, { version: 1, id: 'up-mcp-1', action: 'official-runtime-upgrade-mcp' });
      return { version: 1, id: req.id, action: req.action, ok: true, state: validState, operation: { id: req.id, action: 'upgrade-mcp', status: 'settled' } };
    },
  }, 'up-mcp-1', 5000, BROWSER_WAKE_HOST);
  assert.equal(upgradeOk.kind, 'observed');
  assert.deepEqual(upgradeOk.operation, { id: 'up-mcp-1', action: 'upgrade-mcp', status: 'settled' });
  await assert.rejects(upgradeOfficialRuntimeMcp({ sendNativeMessage() {} }, 'bad id', 1000), /invalid_request/);
});

test('Phase 6 D3: opt-in retryTransportOnce retries transient transport once without spurious unavailable diagnostic while keeping default 1-call contract', async () => {
  const runtimeState = {
    installation: 'verified', configuration: 'configured', manager: 'ready',
    tunnel: 'ready', paused: false, chatAuthorization: 'not-observed',
  };
  const officialState = {
    mcp: 'configured', mcpHealth: 'ready', configuration: 'configured',
    client: 'running', tunnel: 'ready', paused: false, chatAuthorization: 'not-observed',
  };
  const doctorState = { result: 'ok', failedChecks: [], checks: [{ id: 'profile_load', status: 'PASS' }] };
  const mcpToolsState = {
    available: true, profileInitNotification: true, mcpState: 'discovered',
    initializeOk: true, serverDiscoverOk: true, toolCount: 26, toolNames: ['windows_status'],
  };
  const startupState = {
    enabled: 'enabled', task: 'ready', entry: 'not-observed',
    mechanism: 'task-scheduler', helper: 'valid', profile: 'bound', user: 'current',
  };

  // 1. Default omitted option keeps exact 1-call contract on transient transport failure
  let defaultCalls = 0;
  const defaultDiagnostics = [];
  const defaultResult = await readOfficialTunnelStatus({
    async sendNativeMessage() {
      defaultCalls += 1;
      throw new Error('transient pipe reset');
    },
    async sendMessage(msg) { defaultDiagnostics.push(msg.diagnostic); },
  }, 'd3-default-once', 1000, HOST);
  assert.deepEqual(defaultResult, { kind: 'unavailable', reason: 'transport' });
  assert.equal(defaultCalls, 1);
  assert.equal(defaultDiagnostics.length, 1);
  assert.equal(defaultDiagnostics[0].outcome, 'unavailable');

  // 2. Opt-in retryTransportOnce recovers silently across all 5 read-only probes with zero unavailable diagnostics
  const probeCases = [
    ['runtime-status', (rt) => readRuntimeStatus(rt, 'd3-rt-1', 1000, HOST, { auditPayload: false, retryTransportOnce: true }), { state: runtimeState }],
    ['official-tunnel-status', (rt) => readOfficialTunnelStatus(rt, 'd3-ot-1', 1000, HOST, { retryTransportOnce: true }), { state: officialState }],
    ['official-tunnel-doctor', (rt) => readOfficialTunnelDoctor(rt, 'd3-doc-1', 1000, HOST, { retryTransportOnce: true }), { state: doctorState }],
    ['official-mcp-tools', (rt) => readOfficialMcpTools(rt, 'd3-mcp-1', 1000, HOST, { retryTransportOnce: true }), { state: mcpToolsState }],
    ['official-startup-status', (rt) => readOfficialStartupStatus(rt, 'd3-st-1', 1000, HOST, { retryTransportOnce: true }), { state: startupState }],
  ];
  for (const [label, runProbe, payload] of probeCases) {
    let calls = 0;
    const diags = [];
    const res = await runProbe({
      async sendNativeMessage(_h, req) {
        calls += 1;
        if (calls === 1) throw new Error('Native host socket reset');
        return { version: 1, id: req.id, action: req.action, ok: true, ...payload };
      },
      async sendMessage(msg) { diags.push(msg.diagnostic); },
    });
    assert.equal(calls, 2, `${label} retries once on transport`);
    assert.equal(res.kind, 'observed', `${label} succeeds on retry`);
    assert.equal(diags.some(d => d.outcome === 'unavailable'), false, `${label} must defer unavailable diagnostic on retry success`);
  }

  // 3. If retry also fails, emits unavailable ONCE after final attempt; host-absent does NOT retry
  let doubleFailCalls = 0;
  const doubleFailDiags = [];
  const doubleFailRes = await readOfficialTunnelStatus({
    async sendNativeMessage() {
      doubleFailCalls += 1;
      throw new Error('persistent transport fail');
    },
    async sendMessage(msg) { doubleFailDiags.push(msg.diagnostic); },
  }, 'd3-double-fail', 1000, HOST, { retryTransportOnce: true });
  assert.deepEqual(doubleFailRes, { kind: 'unavailable', reason: 'transport' });
  assert.equal(doubleFailCalls, 2);
  assert.equal(doubleFailDiags.length, 1);
  assert.equal(doubleFailDiags[0].outcome, 'unavailable');

  let hostAbsentCalls = 0;
  const absentRes = await readOfficialStartupStatus({
    async sendNativeMessage() {
      hostAbsentCalls += 1;
      throw new Error('Specified native messaging host not found.');
    },
  }, 'd3-absent', 1000, HOST, { retryTransportOnce: true });
  assert.deepEqual(absentRes, { kind: 'unavailable', reason: 'host-absent' });
  assert.equal(hostAbsentCalls, 1, 'host-absent must never wait/retry');

  // 4. Reject invalid option types or unknown option keys
  const noopRuntime = { async sendNativeMessage() { return {}; } };
  await assert.rejects(readRuntimeStatus(noopRuntime, 'd3-bad-opt-1', 1000, HOST, { retryTransportOnce: 'yes' }), /invalid_request/);
  await assert.rejects(readOfficialTunnelStatus(noopRuntime, 'd3-bad-opt-2', 1000, HOST, { retryTransportOnce: 1 }), /invalid_request/);
  await assert.rejects(readOfficialMcpTools(noopRuntime, 'd3-bad-opt-3', 1000, HOST, { extra: true }), /invalid_request/);
});
