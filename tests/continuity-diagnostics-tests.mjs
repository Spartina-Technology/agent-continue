import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  CONTINUITY_STATES,
  classifySubsystemState,
  explainSubsystemState,
  validateColabTaskReceipt,
  verifyStreamingEndpointCompletion,
  readEasyConnectReconcileReceipt,
  collectContinuitySnapshot,
} from '../bridge/continuity-diagnostics.mjs';
import { runSshPreflight } from '../native/bootstrap/ssh-preflight.mjs';
import { runBridgeCli } from '../bridge/windows-bridge-cli.mjs';

const NOW = Date.parse('2026-12-14T08:00:00.000Z');
const SYNTHETIC_PRIVATE_IP_A = '10.99.88.77';
const SYNTHETIC_PRIVATE_IP_B = '192.168.99.88';
const SYNTHETIC_SECRET = 'Bearer sk-synthetic-secret-token-value-12345';

test('CONTINUITY_STATES freezes the canonical four-state contract', () => {
  assert.deepEqual(CONTINUITY_STATES, ['ready', 'expected-offline', 'unobserved', 'real-fault']);
  assert.equal(Object.isFrozen(CONTINUITY_STATES), true);
});

test('classifySubsystemState separates expected-offline, unobserved, real-fault, and ready cleanly', () => {
  // Expected-offline conditions
  assert.equal(classifySubsystemState({ paused: true }), 'expected-offline');
  assert.equal(classifySubsystemState({ killSwitchPaused: true, ready: false }), 'expected-offline');
  assert.equal(classifySubsystemState({ security: { paused: true }, observedAt: new Date(NOW - 60000).toISOString(), nowMs: NOW }), 'expected-offline');
  assert.equal(classifySubsystemState({ profileHold: 'profile_changed', ready: false }), 'expected-offline');
  assert.equal(classifySubsystemState({ autoRecoveryHold: 'profile_changed', ageMs: 40000 }), 'expected-offline');
  assert.equal(classifySubsystemState({ quietHours: true }), 'expected-offline');
  assert.equal(classifySubsystemState({ vpnConnected: false, vpnIntentionallyDisconnected: true }), 'expected-offline');
  assert.equal(classifySubsystemState({ reconcileState: 'Offline' }), 'expected-offline');

  // Unobserved conditions (absent, stale > 35000ms, unconfigured, never tested)
  assert.equal(classifySubsystemState(null), 'unobserved');
  assert.equal(classifySubsystemState(undefined), 'unobserved');
  assert.equal(classifySubsystemState({}), 'unobserved');
  assert.equal(classifySubsystemState({ configured: false }), 'unobserved');
  assert.equal(classifySubsystemState({ neverTested: true }), 'unobserved');
  assert.equal(classifySubsystemState({ observed: false, ready: true }), 'unobserved');
  assert.equal(classifySubsystemState({ ready: true, ageMs: 35001 }), 'unobserved');
  assert.equal(classifySubsystemState({ ready: true, observedAt: new Date(NOW - 35001).toISOString(), nowMs: NOW }), 'unobserved');
  assert.equal(classifySubsystemState({ ready: true, observedAt: new Date(NOW + 1).toISOString(), nowMs: NOW }), 'unobserved');
  assert.equal(classifySubsystemState({ ready: true, observedAt: null }), 'unobserved');
  assert.equal(classifySubsystemState({ ready: false, ageMs: 36000 }), 'unobserved');

  // Real-fault conditions (including overrides over pause/stale)
  assert.equal(classifySubsystemState({ portFileLivePid: true, daemonReachable: false }), 'real-fault');
  assert.equal(classifySubsystemState({ portFile: { livePid: true, reachable: false }, paused: true }), 'real-fault');
  assert.equal(classifySubsystemState({ defaultRouteUsesEasyConnect: true }), 'real-fault');
  assert.equal(classifySubsystemState({ defaultRouteUsesEasyConnect: true, paused: true }), 'real-fault');
  assert.equal(classifySubsystemState({ corruptPolicy: true, paused: true }), 'real-fault');
  assert.equal(classifySubsystemState({ corruptPointer: true }), 'real-fault');
  assert.equal(classifySubsystemState({ tunnelError: 'ECONNRESET' }), 'real-fault');
  assert.equal(classifySubsystemState({ relayError: 'auth_failed' }), 'real-fault');
  assert.equal(classifySubsystemState({ overrunDetected: true }), 'real-fault');
  assert.equal(classifySubsystemState({ unreleasedLeak: true }), 'real-fault');
  assert.equal(classifySubsystemState({ vpnRequired: true, vpnConnected: false }), 'real-fault');
  assert.equal(classifySubsystemState({ ready: false, ageMs: 100 }), 'real-fault');

  // Fresh verified healthy -> ready (exact boundary 35000ms)
  assert.equal(classifySubsystemState({ ready: true, healthy: true, ageMs: 0 }), 'ready');
  assert.equal(classifySubsystemState({ ready: true, healthy: true, ageMs: 35000 }), 'ready');
  assert.equal(classifySubsystemState({ ready: true, observedAt: new Date(NOW - 35000).toISOString(), nowMs: NOW }), 'ready');
  assert.equal(explainSubsystemState({ defaultRouteUsesEasyConnect: true }).reason, 'easyconnect_default_route_hijack');
});

test('validateColabTaskReceipt covers all 5 lifecycle states and edge cases', () => {
  const base = {
    taskId: 'colab-run:01.a_b',
    budgetUnitsMax: 20,
    budgetUnitsUsed: 12.5,
    idleTimeoutMinutes: 30,
    startedAt: '2026-12-14T06:00:00.000Z',
    endedAt: '2026-12-14T06:45:00.000Z',
    releaseConfirmed: true,
    overrunDetected: false,
  };

  const completed = validateColabTaskReceipt(base);
  assert.equal(completed.ok, true);
  assert.equal(completed.state, 'completed-within-budget');
  assert.equal(completed.continuityState, 'ready');
  assert.deepEqual(completed.issues, []);
  assert.equal(completed.budgetRemainingUnits, 7.5);

  const running = validateColabTaskReceipt({
    ...base,
    endedAt: null,
    releaseConfirmed: false,
  });
  assert.equal(running.ok, true);
  assert.equal(running.state, 'running-within-budget');
  assert.equal(running.continuityState, 'ready');
  assert.deepEqual(running.issues, []);

  const exceededByUsage = validateColabTaskReceipt({
    ...base,
    budgetUnitsUsed: 20.1,
  });
  assert.equal(exceededByUsage.ok, false);
  assert.equal(exceededByUsage.state, 'budget-exceeded');
  assert.equal(exceededByUsage.continuityState, 'real-fault');
  assert.ok(exceededByUsage.issues.includes('budget_exceeded'));

  const exceededByFlag = validateColabTaskReceipt({
    ...base,
    endedAt: null,
    releaseConfirmed: false,
    overrunDetected: true,
  });
  assert.equal(exceededByFlag.ok, false);
  assert.equal(exceededByFlag.state, 'budget-exceeded');
  assert.equal(exceededByFlag.continuityState, 'real-fault');
  assert.ok(exceededByFlag.issues.includes('overrun_detected'));

  const unreleasedLeak = validateColabTaskReceipt({
    ...base,
    releaseConfirmed: false,
  });
  assert.equal(unreleasedLeak.ok, false);
  assert.equal(unreleasedLeak.state, 'unreleased-leak');
  assert.equal(unreleasedLeak.continuityState, 'real-fault');
  assert.ok(unreleasedLeak.issues.includes('release_not_confirmed'));

  const idleLeak = validateColabTaskReceipt({
    ...base,
    endedAt: null,
    releaseConfirmed: false,
    lastActivityAt: '2026-12-14T07:00:00.000Z',
  }, { nowMs: Date.parse('2026-12-14T07:31:00.000Z') });
  assert.equal(idleLeak.ok, false);
  assert.equal(idleLeak.state, 'unreleased-leak');
  assert.equal(idleLeak.continuityState, 'real-fault');
  assert.ok(idleLeak.issues.includes('idle_timeout_exceeded'));

  for (const invalid of [
    null,
    undefined,
    {},
    { ...base, taskId: 'bad task id with spaces' },
    { ...base, budgetUnitsMax: 0 },
    { ...base, budgetUnitsMax: -5 },
    { ...base, budgetUnitsUsed: -0.1 },
    { ...base, idleTimeoutMinutes: 0 },
    { ...base, startedAt: 'not-a-date' },
    { ...base, endedAt: '2026-12-14T05:00:00.000Z' },
    { ...base, endedAt: null, releaseConfirmed: true },
  ]) {
    const out = validateColabTaskReceipt(invalid);
    assert.equal(out.ok, false);
    assert.equal(out.state, 'unobserved');
    assert.equal(out.continuityState, 'unobserved');
    assert.ok(out.issues.length > 0);
  }
});

test('verifyStreamingEndpointCompletion detects clean [DONE]/EOF, missing URL, HTTP errors, timeouts, and stream truncation', async t => {
  // 1. Missing URL -> unobserved (never hits fetchImpl)
  const noUrl = await verifyStreamingEndpointCompletion({
    fetchImpl: () => assert.fail('must not fetch without URL'),
  });
  assert.equal(noUrl.ok, false);
  assert.equal(noUrl.continuityState, 'unobserved');
  assert.equal(noUrl.reason, 'endpoint_url_not_configured');

  // 2. Invalid protocol -> real-fault
  const badProto = await verifyStreamingEndpointCompletion({ url: 'file:///etc/passwd' });
  assert.equal(badProto.ok, false);
  assert.equal(badProto.continuityState, 'real-fault');

  // 3. Mocked SSE with split [DONE] across chunks
  const enc = new TextEncoder();
  const splitSseRes = {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'text/event-stream' }),
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(enc.encode('data: {"delta":"hi"}\n\ndata: [DO'));
        controller.enqueue(enc.encode('NE]\n\n'));
        controller.close();
      },
    }),
  };
  const sseOk = await verifyStreamingEndpointCompletion({
    url: 'https://endpoint.example.invalid/v1/chat/completions',
    fetchImpl: async () => splitSseRes,
  });
  assert.equal(sseOk.ok, true);
  assert.equal(sseOk.continuityState, 'ready');
  assert.equal(sseOk.doneMarkerSeen, true);

  // 4. Mocked SSE missing [DONE] at EOF -> real-fault (truncated SSE)
  const missingDoneRes = {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'text/event-stream' }),
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(enc.encode('data: {"delta":"partial"}\n\n'));
        controller.close();
      },
    }),
  };
  const sseMissingDone = await verifyStreamingEndpointCompletion({
    url: 'https://endpoint.example.invalid/v1/chat/completions',
    fetchImpl: async () => missingDoneRes,
  });
  assert.equal(sseMissingDone.ok, false);
  assert.equal(sseMissingDone.continuityState, 'real-fault');
  assert.equal(sseMissingDone.reason, 'sse_missing_done_marker');

  // 5. Mocked chunked HTTP stream aborting mid-read -> premature_stream_termination
  const errorStreamRes = {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'text/plain' }),
    body: new ReadableStream({
      pull(controller) {
        controller.enqueue(enc.encode('chunk-1'));
        controller.error(new Error('socket reset'));
      },
    }),
  };
  const aborted = await verifyStreamingEndpointCompletion({
    url: 'https://endpoint.example.invalid/stream',
    fetchImpl: async () => errorStreamRes,
  });
  assert.equal(aborted.ok, false);
  assert.equal(aborted.continuityState, 'real-fault');
  assert.equal(aborted.reason, 'premature_stream_termination');

  // 6. Real local loopback HTTP server testing clean SSE, truncated chunked socket destroy, HTTP 503, JSON truncation, and timeout
  let mode = 'sse-done';
  const server = http.createServer((req, res) => {
    if (mode === 'http-503') {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      res.end('unavailable');
      return;
    }
    if (mode === 'sse-done') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"ok":true}\n\n');
      setTimeout(() => {
        res.write('data: [DONE]\n\n');
        res.end();
      }, 10);
      return;
    }
    if (mode === 'chunked-eof') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"models":[');
      setTimeout(() => {
        res.end('"model-a"]}');
      }, 10);
      return;
    }
    if (mode === 'json-truncated') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"models":[');
      return;
    }
    if (mode === 'premature-destroy') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Transfer-Encoding': 'chunked' });
      res.write('partial-chunk');
      setTimeout(() => res.socket?.destroy(), 15);
      return;
    }
    if (mode === 'hang-timeout') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"waiting":true}\n\n');
      // Intentionally never end before timeoutMs
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/probe`;

  const liveSse = await verifyStreamingEndpointCompletion({ url: baseUrl, timeoutMs: 2000 });
  assert.equal(liveSse.ok, true);
  assert.equal(liveSse.continuityState, 'ready');
  assert.equal(liveSse.doneMarkerSeen, true);

  mode = 'chunked-eof';
  const liveChunked = await verifyStreamingEndpointCompletion({ url: baseUrl, timeoutMs: 2000 });
  assert.equal(liveChunked.ok, true);
  assert.equal(liveChunked.continuityState, 'ready');
  assert.equal(liveChunked.cleanEof, true);

  mode = 'json-truncated';
  const liveTruncJson = await verifyStreamingEndpointCompletion({ url: baseUrl, timeoutMs: 2000 });
  assert.equal(liveTruncJson.ok, false);
  assert.equal(liveTruncJson.continuityState, 'real-fault');
  assert.equal(liveTruncJson.reason, 'truncated_json_response');

  mode = 'http-503';
  const live503 = await verifyStreamingEndpointCompletion({ url: baseUrl, timeoutMs: 2000 });
  assert.equal(live503.ok, false);
  assert.equal(live503.continuityState, 'real-fault');
  assert.equal(live503.httpStatus, 503);

  mode = 'premature-destroy';
  const liveDestroy = await verifyStreamingEndpointCompletion({ url: baseUrl, timeoutMs: 2000 });
  assert.equal(liveDestroy.ok, false);
  assert.equal(liveDestroy.continuityState, 'real-fault');

  mode = 'hang-timeout';
  const liveTimeout = await verifyStreamingEndpointCompletion({ url: baseUrl, timeoutMs: 80 });
  assert.equal(liveTimeout.ok, false);
  assert.equal(liveTimeout.continuityState, 'real-fault');
  assert.equal(liveTimeout.reason, 'request_timeout');
});

test('readEasyConnectReconcileReceipt handles missing, VerifiedSplit, Offline, fault, corrupt tail, staleness, and strips private IPs', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-reconcile-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const missingPath = path.join(dir, 'missing.jsonl');
  const missing = readEasyConnectReconcileReceipt({ filePath: missingPath });
  assert.equal(missing.continuityState, 'unobserved');
  assert.equal(missing.exists, false);

  // VerifiedSplit with private IPs in raw JSONL line -> ready and zero leaked IPs
  const splitFile = path.join(dir, 'reconcile-split.jsonl');
  fs.writeFileSync(splitFile, [
    JSON.stringify({ State: 'Offline', CampusDnsVerified: false, RolledBack: false, Timestamp: '2026-12-14T07:00:00.000Z' }),
    JSON.stringify({
      State: 'VerifiedSplit',
      CampusDnsVerified: true,
      RolledBack: false,
      Timestamp: '2026-12-14T07:59:50.000Z',
      Added: [`${SYNTHETIC_PRIVATE_IP_A}/24`],
      Gateway: SYNTHETIC_PRIVATE_IP_B,
    }),
    '{"State":"VerifiedSplit","truncated',
  ].join('\n') + '\n', 'utf8');

  const splitRes = readEasyConnectReconcileReceipt({ filePath: splitFile, maxAgeMs: 35000, nowMs: NOW });
  assert.equal(splitRes.continuityState, 'ready');
  assert.equal(splitRes.state, 'VerifiedSplit');
  assert.equal(splitRes.campusDnsVerified, true);
  assert.equal(splitRes.rolledBack, false);
  assert.equal(splitRes.stale, false);
  assert.doesNotMatch(JSON.stringify(splitRes), /10\.99\.88\.77|192\.168\.99\.88|ac-reconcile-/);

  // Stale receipt -> unobserved
  const staleRes = readEasyConnectReconcileReceipt({ filePath: splitFile, maxAgeMs: 5000, nowMs: NOW });
  assert.equal(staleRes.continuityState, 'unobserved');
  assert.equal(staleRes.stale, true);

  // Nested WKU-EasyConnect-Routing format Offline -> expected-offline
  const offlineFile = path.join(dir, 'reconcile-offline.jsonl');
  fs.writeFileSync(offlineFile, JSON.stringify({
    Apply: true,
    At: '2026-12-14T07:59:55.000Z',
    Result: { State: 'Offline', CampusDnsVerified: false, RolledBack: false, Removed: [SYNTHETIC_PRIVATE_IP_A] },
  }) + '\n', 'utf8');
  const offlineRes = readEasyConnectReconcileReceipt({ filePath: offlineFile, maxAgeMs: 35000, nowMs: NOW });
  assert.equal(offlineRes.continuityState, 'expected-offline');
  assert.equal(offlineRes.state, 'Offline');
  assert.doesNotMatch(JSON.stringify(offlineRes), /10\.99\.88\.77/);

  // Real faults: CampusDnsVerified false, RolledBack true, or corrupt JSONL
  const dnsFailFile = path.join(dir, 'reconcile-dns-fail.jsonl');
  fs.writeFileSync(dnsFailFile, JSON.stringify({
    State: 'VerifiedSplit', CampusDnsVerified: false, RolledBack: false, Timestamp: '2026-12-14T07:59:55.000Z',
  }) + '\n', 'utf8');
  assert.equal(readEasyConnectReconcileReceipt({ filePath: dnsFailFile }).continuityState, 'real-fault');

  const rolledBackFile = path.join(dir, 'reconcile-rollback.jsonl');
  fs.writeFileSync(rolledBackFile, JSON.stringify({
    State: `Failed at ${SYNTHETIC_PRIVATE_IP_A}`, CampusDnsVerified: true, RolledBack: true, Timestamp: '2026-12-14T07:59:55.000Z',
  }) + '\n', 'utf8');
  const rbRes = readEasyConnectReconcileReceipt({ filePath: rolledBackFile });
  assert.equal(rbRes.continuityState, 'real-fault');
  assert.doesNotMatch(JSON.stringify(rbRes), /10\.99\.88\.77/);

  const corruptFile = path.join(dir, 'reconcile-corrupt.jsonl');
  fs.writeFileSync(corruptFile, '{not-json\n', 'utf8');
  assert.equal(readEasyConnectReconcileReceipt({ filePath: corruptFile }).continuityState, 'real-fault');
});

test('collectContinuitySnapshot integrates review, sshPreflight, reconcile, colab, and endpoint while preserving state precedence and redaction', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-continuity-snap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const healthyReview = {
    observedAt: new Date(NOW - 1000).toISOString(),
    bridge: 'observed',
    paused: false,
    version: '5.10.0',
    releases: {
      running: 'selected',
      selected: { state: 'files-verified', labels: 'LabelsMatch', declaresReadOnly: true },
    },
    workspace: { current: 'read-only', startup: 'read-only', requested: 'matched' },
    nextStep: 'verify-client-read',
  };

  const sshConfig = `
Host bastion-node
  HostName 192.0.2.10
  Port 2222

Host gpu-worker
  HostName 198.51.100.20
  Port 22

Host gpu-worker-via-jump
  HostName 198.51.100.20
  Port 22
  ProxyJump ops@bastion-node:2222
`;

  const sshPreflightJumpFallback = await runSshPreflight({
    platform: 'win32',
    existsSync: () => true,
    readFileSync: () => sshConfig,
    checkSsh: () => ({ available: true, path: 'C:\\Windows\\System32\\OpenSSH\\ssh.exe' }),
    checkVnic: () => ({
      platform: 'win32',
      inspectionAvailable: true,
      anyConnected: true,
      adapters: [{ name: 'Sangfor SSL VNIC', netConnectionId: 'Ethernet 6', netConnectionStatus: 2, connected: true }],
    }),
    checkSplitRouting: true,
    runDefaultRouteCommand: () => ({
      status: 0,
      stdout: JSON.stringify([
        { DestinationPrefix: '0.0.0.0/0', InterfaceAlias: 'Wi-Fi', EffectiveMetric: 25 },
        { DestinationPrefix: '0.0.0.0/0', InterfaceAlias: 'Ethernet 6', EffectiveMetric: 300 },
      ]),
    }),
    probeTcp: async (host, port) => {
      if (host === '192.0.2.10' && port === 2222) {
        return { host, port, reachable: true, latencyMs: 10, reason: 'connected' };
      }
      return { host, port, reachable: false, latencyMs: 1500, reason: 'timeout' };
    },
  });

  const reconcileFile = path.join(dir, 'reconcile.jsonl');
  fs.writeFileSync(reconcileFile, JSON.stringify({
    State: 'VerifiedSplit',
    CampusDnsVerified: true,
    RolledBack: false,
    Timestamp: new Date(NOW - 2000).toISOString(),
    Added: [`${SYNTHETIC_PRIVATE_IP_A}/24`],
  }) + '\n', 'utf8');

  // 1. All core healthy (via jump fallback) and optional components omitted -> overall ready (optional unobserved never degrades ready)
  const readySnap = await collectContinuitySnapshot({
    nowMs: NOW,
    installationReview: healthyReview,
    sshPreflight: sshPreflightJumpFallback,
    reconcileFilePath: reconcileFile,
    reconcileMaxAgeMs: 35000,
  });
  assert.equal(readySnap.overallState, 'ready');
  assert.equal(readySnap.ready, true);
  assert.equal(readySnap.subsystems.installation.continuityState, 'ready');
  assert.equal(readySnap.subsystems.ssh.continuityState, 'ready');
  assert.equal(readySnap.subsystems.ssh.jumpFallbackAvailable, true);
  assert.equal(readySnap.subsystems.reconcile.continuityState, 'ready');
  assert.equal(readySnap.subsystems.colab.continuityState, 'unobserved');
  assert.equal(readySnap.subsystems.endpoint.continuityState, 'unobserved');
  assert.doesNotMatch(JSON.stringify(readySnap), /10\.99\.88\.77|ac-continuity-snap-/);

  // 2. Kill Switch paused + VPN Offline + optional unobserved -> expected-offline (never real-fault!)
  const offlineFile = path.join(dir, 'reconcile-offline.jsonl');
  fs.writeFileSync(offlineFile, JSON.stringify({
    State: 'Offline',
    CampusDnsVerified: false,
    RolledBack: false,
    Timestamp: new Date(NOW - 1000).toISOString(),
  }) + '\n', 'utf8');
  const pausedSsh = await runSshPreflight({
    platform: 'win32',
    existsSync: () => true,
    readFileSync: () => sshConfig,
    checkSsh: () => ({ available: true, path: 'ssh.exe' }),
    checkVnic: () => ({
      platform: 'win32',
      inspectionAvailable: true,
      anyConnected: false,
      adapters: [{ name: 'Sangfor SSL VNIC', netConnectionId: 'Ethernet 6', netConnectionStatus: 7, connected: false }],
    }),
    probeTcp: async (host, port) => ({ host, port, reachable: false, latencyMs: 1500, reason: 'timeout' }),
  });
  const expectedOfflineSnap = await collectContinuitySnapshot({
    nowMs: NOW,
    installationReview: { ...healthyReview, paused: true, nextStep: 'bridge-paused' },
    sshPreflight: pausedSsh,
    reconcileFilePath: offlineFile,
    reconcileMaxAgeMs: 35000,
  });
  assert.equal(expectedOfflineSnap.overallState, 'expected-offline');
  assert.equal(expectedOfflineSnap.subsystems.installation.continuityState, 'expected-offline');
  assert.equal(expectedOfflineSnap.subsystems.ssh.continuityState, 'expected-offline');
  assert.equal(expectedOfflineSnap.subsystems.reconcile.continuityState, 'expected-offline');
  assert.equal(expectedOfflineSnap.counts.realFault, 0);

  // 3. Stale core observation without pause/fault -> unobserved (never real-fault!)
  const unobservedSnap = await collectContinuitySnapshot({
    nowMs: NOW,
    installationReview: { ...healthyReview, observedAt: new Date(NOW - 40000).toISOString() },
    sshPreflight: sshPreflightJumpFallback,
    reconcileFilePath: reconcileFile,
    reconcileMaxAgeMs: 35000,
  });
  assert.equal(unobservedSnap.overallState, 'unobserved');
  assert.equal(unobservedSnap.subsystems.installation.continuityState, 'unobserved');
  assert.equal(unobservedSnap.counts.realFault, 0);

  // 4. real-fault > expected-offline: EasyConnect 0.0.0.0/0 hijack while Bridge is paused -> overall real-fault
  const hijackedSnap = await collectContinuitySnapshot({
    nowMs: NOW,
    installationReview: { ...healthyReview, paused: true, nextStep: 'bridge-paused' },
    sshPreflight: {
      ...sshPreflightJumpFallback,
      splitRouting: { inspected: true, defaultRouteUsesEasyConnect: true, matchingAliases: ['ethernet 6'] },
      recommendations: [`Hijack on ${SYNTHETIC_PRIVATE_IP_B} token=${SYNTHETIC_SECRET}`],
    },
    reconcileFilePath: reconcileFile,
  });
  assert.equal(hijackedSnap.overallState, 'real-fault');
  assert.equal(hijackedSnap.subsystems.installation.continuityState, 'expected-offline');
  assert.equal(hijackedSnap.subsystems.ssh.continuityState, 'real-fault');
  assert.doesNotMatch(JSON.stringify(hijackedSnap), /192\.168\.99\.88|sk-synthetic-secret/);

  // 5. Colab unreleased leak OR truncated endpoint probe drives overallState to real-fault even when core is ready
  const colabFaultSnap = await collectContinuitySnapshot({
    nowMs: NOW,
    installationReview: healthyReview,
    sshPreflight: sshPreflightJumpFallback,
    reconcileFilePath: reconcileFile,
    colabReceipt: {
      taskId: 'colab-gpu-02',
      budgetUnitsMax: 10,
      budgetUnitsUsed: 5,
      idleTimeoutMinutes: 20,
      startedAt: '2026-12-14T07:00:00.000Z',
      endedAt: '2026-12-14T07:30:00.000Z',
      releaseConfirmed: false,
      overrunDetected: false,
    },
  });
  assert.equal(colabFaultSnap.overallState, 'real-fault');
  assert.equal(colabFaultSnap.subsystems.colab.state, 'unreleased-leak');

  const endpointFaultSnap = await collectContinuitySnapshot({
    nowMs: NOW,
    installationReview: healthyReview,
    sshPreflight: sshPreflightJumpFallback,
    reconcileFilePath: reconcileFile,
    endpointProbe: {
      url: 'https://endpoint.example.invalid/v1/chat/completions',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'text/event-stream' }),
        body: new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('data: {"delta":"cut"}\n\n'));
            c.close();
          },
        }),
      }),
    },
  });
  assert.equal(endpointFaultSnap.overallState, 'real-fault');
  assert.equal(endpointFaultSnap.subsystems.endpoint.continuityState, 'real-fault');

  // 6. Corrupt policy / live PID unreachable daemon in dataDir -> real-fault
  const faultDataDir = path.join(dir, 'fault-data');
  fs.mkdirSync(faultDataDir, { recursive: true });
  fs.writeFileSync(path.join(faultDataDir, 'bridge-policy.json'), '{broken-json', 'utf8');
  fs.writeFileSync(path.join(faultDataDir, 'bridge-port.json'), JSON.stringify({ pid: process.pid, port: 39140 }), 'utf8');
  const dataDirFaultSnap = await collectContinuitySnapshot({
    nowMs: NOW,
    dataDir: faultDataDir,
    daemonReachable: false,
    sshPreflight: sshPreflightJumpFallback,
    reconcileFilePath: reconcileFile,
  });
  assert.equal(dataDirFaultSnap.overallState, 'real-fault');
  assert.equal(dataDirFaultSnap.subsystems.installation.corruptPolicy, true);
  assert.equal(dataDirFaultSnap.subsystems.installation.portFileLivePid, true);

  // 7. bridgeStatus fallback + hostile getter safety + SSH jump-only / unreachable-without-fallback transitions
  const hostile = Object.create({ paused: true });
  assert.equal(classifySubsystemState(hostile), 'unobserved');
  const getterObj = {};
  Object.defineProperty(getterObj, 'ready', { get() { throw new Error('getter must not run'); } });
  assert.equal(classifySubsystemState(getterObj), 'unobserved');

  const statusReadySnap = await collectContinuitySnapshot({
    nowMs: NOW,
    bridgeStatus: {
      version: '5.11.1',
      tunnelMode: 'openai',
      security: { paused: false },
      tunnelHealth: { checkedAt: NOW - 1000, ready: true, healthy: true },
    },
    sshPreflight: {
      mode: 'standard',
      easyConnectVnic: { inspectionAvailable: true, anyConnected: true, adapters: [] },
      splitRouting: { inspected: true, defaultRouteUsesEasyConnect: false, matchingAliases: [] },
      probes: [],
      jumpRoutes: [{
        alias: 'gpu-worker-via-jump', host: '198.51.100.20', port: 22,
        bastionAlias: 'bastion-node', bastionHost: '192.0.2.10', bastionPort: 2222,
        status: 'jump-hop-reachable', reason: 'bastion_reachable',
      }],
      summary: {
        readyForDirectSsh: false,
        reachableDirectCount: 0,
        reachableJumpCount: 1,
        jumpFallbackAvailable: false,
        blockers: ['no_direct_ssh_targets'],
        warnings: [],
        recommendations: [],
      },
    },
    reconcileFilePath: reconcileFile,
    colabReceipt: {
      taskId: 'colab-gpu-03',
      budgetUnitsMax: 10,
      budgetUnitsUsed: 4,
      idleTimeoutMinutes: 30,
      startedAt: '2026-12-14T07:45:00.000Z',
      endedAt: '2026-12-14T07:55:00.000Z',
      releaseConfirmed: true,
      overrunDetected: false,
    },
    endpointProbe: {
      url: 'https://endpoint.example.invalid/v1/models',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('{"data":[{"id":"model-1"}]}'));
            c.close();
          },
        }),
      }),
    },
  });
  assert.equal(statusReadySnap.overallState, 'ready');
  assert.equal(statusReadySnap.subsystems.installation.continuityState, 'ready');
  assert.equal(statusReadySnap.subsystems.ssh.continuityState, 'ready');
  assert.equal(statusReadySnap.subsystems.colab.state, 'completed-within-budget');
  assert.equal(statusReadySnap.subsystems.endpoint.continuityState, 'ready');

  const noFallbackSshSnap = await collectContinuitySnapshot({
    nowMs: NOW,
    installationReview: healthyReview,
    sshPreflight: {
      mode: 'standard',
      probes: [{ host: '198.51.100.20', port: 22, reachable: false, reason: 'timeout' }],
      jumpRoutes: [],
      summary: {
        readyForDirectSsh: false,
        reachableDirectCount: 0,
        reachableJumpCount: 0,
        jumpFallbackAvailable: false,
        blockers: ['target_tcp_unreachable'],
        recommendations: [],
      },
    },
    reconcileFilePath: reconcileFile,
  });
  assert.equal(noFallbackSshSnap.overallState, 'real-fault');
  assert.equal(noFallbackSshSnap.subsystems.ssh.continuityState, 'real-fault');
});

async function captureCliJson(argv, runtimeOpts = {}) {
  const originalLog = console.log;
  const prevExitCode = process.exitCode;
  const lines = [];
  process.exitCode = 0;
  console.log = (...args) => lines.push(args.map(a => String(a)).join(' '));
  let exitCode = 0;
  try {
    await runBridgeCli(argv, runtimeOpts);
    exitCode = process.exitCode ?? 0;
  } finally {
    console.log = originalLog;
    process.exitCode = prevExitCode;
  }
  return { exitCode, json: JSON.parse(lines.join('\n')) };
}

test('windows-bridge-cli task-status queries audit.jsonl and audit.previous.jsonl cleanly', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-cli-task-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const auditFile = path.join(dir, 'audit.jsonl');
  const prevFile = path.join(dir, 'audit.previous.jsonl');
  fs.writeFileSync(prevFile, JSON.stringify({
    at: '2026-12-14T07:50:00.000Z',
    principal: 'openai-tunnel-stdio:openai-official-tunnel',
    tool: 'write_file',
    outcome: 'ok',
    durationMs: 12,
    summary: 'work/out.txt',
    taskId: 'forge.task-99',
    artifactSha256: 'a'.repeat(64),
  }) + '\n', 'utf8');
  fs.writeFileSync(auditFile, JSON.stringify({
    at: '2026-12-14T07:55:00.000Z',
    principal: 'oauth:client-1',
    tool: 'ssh_exec',
    outcome: 'ok',
    durationMs: 42,
    summary: 'bastion-node: hostname',
    taskId: 'forge.task-99',
    routeUsed: 'jump:bastion-node',
  }) + '\n', 'utf8');

  const res = await captureCliJson(['task-status', '--data-dir', dir, '--task-id', 'forge.task-99']);
  assert.equal(res.exitCode, 0);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.found, true);
  assert.equal(res.json.count, 2);
  assert.equal(res.json.latestOutcome, 'ok');
  assert.equal(res.json.latestArtifactSha256, 'a'.repeat(64));
  assert.equal(res.json.latestRouteUsed, 'jump:bastion-node');

  const bad = await captureCliJson(['task-status', '--data-dir', dir, '--task-id', 'bad task id!']);
  assert.equal(bad.exitCode, 1);
  assert.equal(bad.json.ok, false);
  assert.equal(bad.json.error, 'invalid_task_id');
});

test('windows-bridge-cli continuity-status distinguishes unobserved/expected-offline (exit 0) from real-fault (exit 1)', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-cli-cont-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const reconcileFile = path.join(dir, 'reconcile.jsonl');
  fs.writeFileSync(reconcileFile, JSON.stringify({
    Apply: true,
    At: new Date().toISOString(),
    Result: { State: 'Offline', CampusDnsVerified: false, RolledBack: false },
  }) + '\n', 'utf8');
  const mockPreflight = async () => ({
    mode: 'standard',
    probes: [],
    jumpRoutes: [],
    summary: { readyForDirectSsh: false, reachableDirectCount: 0, reachableJumpCount: 0, jumpFallbackAvailable: false, blockers: ['no_ssh_targets_configured'], warnings: [], recommendations: [] },
  });

  const expectedOffline = await captureCliJson(
    ['continuity-status', '--data-dir', dir, '--reconcile-log', reconcileFile],
    { runSshPreflight: mockPreflight },
  );
  assert.equal(expectedOffline.exitCode, 0);
  assert.equal(expectedOffline.json.overallState, 'expected-offline');

  const badColab = path.join(dir, 'colab.json');
  fs.writeFileSync(badColab, JSON.stringify({
    taskId: 'colab-fault-1',
    budgetUnitsMax: 10,
    budgetUnitsUsed: 15,
    idleTimeoutMinutes: 10,
    startedAt: '2026-12-14T07:00:00.000Z',
    overrunDetected: true,
  }), 'utf8');
  const fault = await captureCliJson(
    ['continuity-status', '--data-dir', dir, '--reconcile-log', reconcileFile, '--colab-receipt', badColab],
    { runSshPreflight: mockPreflight },
  );
  assert.equal(fault.exitCode, 1);
  assert.equal(fault.json.overallState, 'real-fault');
  assert.equal(fault.json.subsystems.colab.state, 'budget-exceeded');
});

test('windows-bridge-cli prune-releases --dry-run identifies old unpinned releases without deleting files', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-cli-prune-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const releasesRoot = path.join(dir, 'releases');
  const curId = '5.11.1-aaaaaaaaaaaa';
  const prevId = '5.10.0-bbbbbbbbbbbb';
  const oldId = '5.6.0-cccccccccccc';
  const freshId = '5.9.2-dddddddddddd';
  for (const id of [curId, prevId, oldId, freshId]) {
    fs.mkdirSync(path.join(releasesRoot, id), { recursive: true });
  }
  const staleTime = new Date(Date.now() - 48 * 60 * 60 * 1000);
  fs.utimesSync(path.join(releasesRoot, oldId), staleTime, staleTime);
  fs.writeFileSync(path.join(dir, 'current-release.json'), JSON.stringify({
    schemaVersion: 1, releaseId: curId, relativeRoot: `releases/${curId}`,
    manifestSha256: 'a'.repeat(64), version: '5.11.1',
  }), 'utf8');
  fs.writeFileSync(path.join(dir, 'previous-release.json'), JSON.stringify({
    schemaVersion: 1, releaseId: prevId, relativeRoot: `releases/${prevId}`,
    manifestSha256: 'b'.repeat(64), version: '5.10.0',
  }), 'utf8');

  const res = await captureCliJson(['prune-releases', '--dry-run', '--data-dir', dir, '--min-age-hours', '24']);
  assert.equal(res.exitCode, 0);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.dryRun, true);
  assert.deepEqual(res.json.pinned, [prevId, curId].sort());
  assert.deepEqual(res.json.candidates, [oldId]);
  assert.deepEqual(res.json.tooYoung, [freshId]);
  assert.equal(fs.existsSync(path.join(releasesRoot, oldId)), true);
});

test('cold-review fixes: /data/ redaction, stream line cap, CLI invalid idempotency/colab/live-pid/invalid-pointer exit codes', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-cont-coldfix-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. POSIX /data/ path redaction in sanitize/reconcile/colab outputs
  const colabWithData = validateColabTaskReceipt({
    taskId: 'data-redact-1',
    budgetUnitsMax: 10,
    budgetUnitsUsed: 1,
    idleTimeoutMinutes: 5,
    startedAt: '2026-12-14T07:00:00.000Z',
    note: 'see /data/private-lab/private/file.txt',
  });
  assert.equal(colabWithData.continuityState, 'ready');
  const diagSnap = await collectContinuitySnapshot({
    nowMs: NOW,
    installationReview: {
      observedAt: new Date(NOW - 1000).toISOString(),
      bridge: 'observed',
      tunnelError: 'failed reading /data/private-lab/run/log.txt at 10.22.33.44',
    },
  });
  assert.equal(diagSnap.subsystems.installation.continuityState, 'real-fault');
  assert.doesNotMatch(JSON.stringify(diagSnap), /\/data\/private-lab|10\.22\.33\.44/);

  // 2. Unbounded single-line stream protection (stream_line_too_long)
  const hugeLineRes = await verifyStreamingEndpointCompletion({
    url: 'https://example.invalid/stream',
    timeoutMs: 2000,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: ' + 'x'.repeat(300 * 1024)));
          controller.close();
        },
      }),
    }),
  });
  assert.equal(hugeLineRes.ok, false);
  assert.equal(hugeLineRes.continuityState, 'real-fault');
  assert.equal(hugeLineRes.reason, 'stream_line_too_long');

  // 3. task-status rejects malformed --idempotency-key with exitCode 1
  const badIdem = await captureCliJson(['task-status', '--data-dir', dir, '--task-id', 'valid-task', '--idempotency-key', 'bad key!']);
  assert.equal(badIdem.exitCode, 1);
  assert.equal(badIdem.json.ok, false);
  assert.equal(badIdem.json.error, 'invalid_idempotency_key');

  // 4. continuity-status triggers real-fault exitCode 1 when bridge-port.json has live PID and daemon is unreachable
  fs.writeFileSync(path.join(dir, 'bridge-port.json'), JSON.stringify({ port: 39199, pid: process.pid }), 'utf8');
  const mockPreflight = async () => ({
    mode: 'standard',
    probes: [],
    jumpRoutes: [],
    summary: { readyForDirectSsh: false, reachableDirectCount: 0, reachableJumpCount: 0, jumpFallbackAvailable: false, blockers: [], warnings: [], recommendations: [] },
  });
  const livePidDead = await captureCliJson(
    ['continuity-status', '--data-dir', dir, '--port', '39199'],
    { runSshPreflight: mockPreflight },
  );
  assert.equal(livePidDead.exitCode, 1);
  assert.equal(livePidDead.json.overallState, 'real-fault');
  assert.equal(livePidDead.json.subsystems.installation.reason, 'port_file_live_pid_daemon_unreachable');
  fs.unlinkSync(path.join(dir, 'bridge-port.json'));

  // 5. continuity-status rejects corrupt --colab-receipt with real-fault exitCode 1
  const corruptColab = path.join(dir, 'bad-colab.json');
  fs.writeFileSync(corruptColab, '{broken-json', 'utf8');
  const colabFault = await captureCliJson(
    ['continuity-status', '--data-dir', dir, '--colab-receipt', corruptColab],
    { runSshPreflight: mockPreflight },
  );
  assert.equal(colabFault.exitCode, 1);
  assert.equal(colabFault.json.overallState, 'real-fault');
  assert.equal(colabFault.json.subsystems.colab.continuityState, 'real-fault');

  // 6. prune-releases --dry-run rejects invalid_pointer with exitCode 1
  fs.writeFileSync(path.join(dir, 'current-release.json'), '{bad', 'utf8');
  const badPrune = await captureCliJson(['prune-releases', '--dry-run', '--data-dir', dir]);
  assert.equal(badPrune.exitCode, 1);
  assert.equal(badPrune.json.ok, false);
  assert.equal(badPrune.json.reason, 'invalid_pointer');
});
