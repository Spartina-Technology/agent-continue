import test from 'node:test';
import assert from 'node:assert/strict';
import { controlDevice, readOfficialTunnelStatus } from '../device-control.js';
import { sanitizeNativeBridgeDiagnostic, nativeBridgeEvent, nativeBridgeDedupKey, isDuplicateBridgeDiagnostic } from '../native-bridge-diagnostics.js';

test('diagnostic bursts stay bounded and clock rollback does not hide new events', () => {
  const times = new Map();
  for (let i = 0; i < 10000; i++) {
    assert.equal(isDuplicateBridgeDiagnostic(times, String(i), i), false);
    assert.ok(times.size <= 128);
  }
  assert.equal(times.size, 128);
  assert.equal(times.has('0'), false);
  assert.equal(isDuplicateBridgeDiagnostic(times, '9999', 309998), true);
  assert.equal(isDuplicateBridgeDiagnostic(times, '9999', 309999), false);
  assert.equal(isDuplicateBridgeDiagnostic(times, '9999', 123), false);
  times.clear();
  assert.equal(isDuplicateBridgeDiagnostic(times, '9999', 124), false);
});

const secret = 'SYNTHETIC_PRIVATE C:\\private\\path sk-test-secret';
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

function runtimeWith({ response, error, host = 'com.agentcontinue.device_control' } = {}) {
  const diagnostics = [];
  return {
    diagnostics,
    sendNativeMessage: async (requestedHost, request) => {
      assert.equal(requestedHost, host);
      if (error) throw error;
      return typeof response === 'function' ? response(request) : response;
    },
    sendMessage: async message => { diagnostics.push(message); return { ok: true }; },
  };
}

test('native host absence is exported as a bounded diagnostic without local paths', async () => {
  const runtime = runtimeWith({ error: new Error('Specified native messaging host not found.') });
  const result = await controlDevice(runtime, 'status', 'accept-host-absent', 1000);
  await settle();
  assert.deepEqual(result, { kind: 'unavailable', reason: 'host-absent' });
  assert.equal(runtime.diagnostics.length, 1);
  const message = runtime.diagnostics[0];
  assert.equal(message.type, 'ACTIVITY_DIAGNOSTIC');
  assert.deepEqual(message.diagnostic, {
    code: 'native-bridge', action: 'status', host: 'device-control',
    outcome: 'unavailable', reason: 'host-absent', durationMs: message.diagnostic.durationMs,
    requestId: 'accept-host-absent', failureStage: 'transport',
  });
  assert.ok(Number.isSafeInteger(message.diagnostic.durationMs) && message.diagnostic.durationMs >= 0);
  assert.equal(JSON.stringify(message).includes(secret), false);
});

test('native transport failures keep only the fixed reason code', async () => {
  const runtime = runtimeWith({ error: new Error(secret) });
  const result = await controlDevice(runtime, 'status', 'accept-transport', 1000);
  await settle();
  assert.deepEqual(result, { kind: 'unavailable', reason: 'transport' });
  assert.equal(runtime.diagnostics[0].diagnostic.reason, 'transport');
  assert.equal(JSON.stringify(runtime.diagnostics).includes(secret), false);
});

test('invalid native responses are distinguishable from transport failures', async () => {
  const runtime = runtimeWith({ response: { version: 1, id: 'wrong', action: 'status', ok: true } });
  const result = await controlDevice(runtime, 'status', 'accept-invalid', 1000);
  await settle();
  assert.deepEqual(result, { kind: 'unavailable', reason: 'invalid-response' });
  assert.equal(runtime.diagnostics[0].diagnostic.reason, 'invalid-response');
});

test('successful official tunnel reads record an observed bounded outcome', async () => {
  const runtime = runtimeWith({ response: request => ({
    version: 1, id: request.id, action: request.action, ok: true,
    state: { mcp: 'configured', mcpHealth: 'idle', configuration: 'configured', client: 'running',
      tunnel: 'ready', paused: false, chatAuthorization: 'not-observed' },
  }) });
  const result = await readOfficialTunnelStatus(runtime, 'accept-official', 1000);
  await settle();
  assert.equal(result.kind, 'observed');
  assert.equal(runtime.diagnostics[0].diagnostic.action, 'official-tunnel-status');
  assert.equal(runtime.diagnostics[0].diagnostic.outcome, 'observed');
  assert.equal(runtime.diagnostics[0].diagnostic.reason, 'observed');
});

test('native bridge diagnostic sanitizer rejects free text and unsafe numbers', () => {
  const valid = { code: 'native-bridge', action: 'status', host: 'device-control',
    outcome: 'unavailable', reason: 'timeout', durationMs: 12 };
  assert.deepEqual(sanitizeNativeBridgeDiagnostic(valid), valid);
  for (const patch of [
    { code: secret }, { action: secret }, { host: secret }, { outcome: secret }, { reason: secret },
    { durationMs: -1 }, { durationMs: 1.5 }, { durationMs: '12' }, { durationMs: Infinity },
    { path: secret }, { message: secret },
  ]) {
    const value = sanitizeNativeBridgeDiagnostic({ ...valid, ...patch });
    if (Object.hasOwn(patch, 'path') || Object.hasOwn(patch, 'message')) assert.deepEqual(value, valid);
    else assert.equal(value, null);
  }
});

test('payload drift is retained in diagnostics, classified as error, and not deduplicated away', () => {
  const base = { code: 'native-bridge', action: 'runtime-status', host: 'device-control',
    outcome: 'observed', reason: 'observed', durationMs: 12 };
  const current = { ...base, payloadState: { status: 'current', expectedFiles: 25, installedFiles: 25,
    manifestMatches: true, expectedManifestSha256: 'a'.repeat(64), installedManifestSha256: 'a'.repeat(64),
    drifted: [], missing: [], extra: [] } };
  const drifted = { ...base, payloadState: { ...current.payloadState, status: 'upgrade-required',
    manifestMatches: false, installedManifestSha256: 'b'.repeat(64), drifted: ['runtime-diagnostics.mjs'] } };
  assert.deepEqual(sanitizeNativeBridgeDiagnostic(drifted), drifted);
  assert.equal(nativeBridgeEvent(current), 'ready');
  assert.equal(nativeBridgeEvent(drifted), 'error');
  assert.notEqual(nativeBridgeDedupKey(current), nativeBridgeDedupKey(drifted));
  const unsafe = { ...drifted, payloadState: { ...drifted.payloadState, path: secret } };
  assert.deepEqual(sanitizeNativeBridgeDiagnostic(unsafe), drifted);
});

test('official-runtime-upgrade-mcp action and upgrade-mcp operationAction sanitize cleanly', () => {
  const diag = {
    code: 'native-bridge',
    action: 'official-runtime-upgrade-mcp',
    host: 'device-wake',
    outcome: 'observed',
    reason: 'observed',
    durationMs: 42,
    requestId: 'req-up-1',
    operationId: 'req-up-1',
    operationAction: 'upgrade-mcp',
    operationStatus: 'settled',
  };
  assert.deepEqual(sanitizeNativeBridgeDiagnostic({ ...diag, secretPath: secret }), diag);
  assert.equal(nativeBridgeEvent(diag), 'ready');
});
