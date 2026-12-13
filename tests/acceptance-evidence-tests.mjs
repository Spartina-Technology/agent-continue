import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { parseToolAudit, parseCallBindings, verifyCallPair, verifySetupReceipt, verifyAcceptanceEvidence,
  parseLifecycle, parseOperationJournal, verifyControlSnapshots, verifyOfficialControlSnapshots, verifyBootReadiness } from '../native/bootstrap/acceptance-evidence.mjs';
import { regularEvidence } from '../scripts/verify-acceptance.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ids = {
  dotWindows: '11111111-1111-4111-8111-111111111111',
  chatgptWindows: '22222222-2222-4222-8222-222222222222',
  dot15: '33333333-3333-4333-8333-333333333333',
  dot18: '44444444-4444-4444-8444-444444444444',
  chatgpt15: '55555555-5555-4555-8555-555555555555',
  chatgpt18: '66666666-6666-4666-8666-666666666666',
};
const row = (callId, outcome, tool, pid, time) => ({ callId, outcome, tool, pid, time });
const validRows = [
  row(ids.dotWindows, 'started', 'windows_status', 100, '2026-11-29T00:00:00.000Z'),
  row(ids.dotWindows, 'succeeded', 'windows_status', 100, '2026-11-29T00:00:01.000Z'),
  row(ids.chatgptWindows, 'started', 'windows_status', 100, '2026-11-29T00:00:02.000Z'),
  row(ids.chatgptWindows, 'succeeded', 'windows_status', 100, '2026-11-29T00:00:03.000Z'),
  row(ids.dot15, 'started', 'research_ssh', 100, '2026-11-29T00:00:04.000Z'),
  row(ids.dot15, 'succeeded', 'research_ssh', 100, '2026-11-29T00:00:05.000Z'),
  row(ids.dot18, 'started', 'research_ssh', 100, '2026-11-29T00:00:06.000Z'),
  row(ids.dot18, 'succeeded', 'research_ssh', 100, '2026-11-29T00:00:07.000Z'),
  row(ids.chatgpt15, 'started', 'research_ssh', 100, '2026-11-29T00:00:08.000Z'),
  row(ids.chatgpt15, 'succeeded', 'research_ssh', 100, '2026-11-29T00:00:09.000Z'),
  row(ids.chatgpt18, 'started', 'research_ssh', 100, '2026-11-29T00:00:10.000Z'),
  row(ids.chatgpt18, 'succeeded', 'research_ssh', 100, '2026-11-29T00:00:11.000Z'),
];
const postBootRows = validRows.map((record, index) => ({ ...record,
  time: new Date(Date.UTC(2026, 10, 29, 6, 58, index)).toISOString() }));
const auditBytes = rows => Buffer.from(rows.map(value => JSON.stringify(value)).join('\n') + '\n');
const extensionId = 'a'.repeat(32);
const setupReceipt = { format: 'agent-continue-device-setup-result', version: 1, status: 'configured',
  providerVersion: '0.3.1', tunnelRelease: 'v0.0.19', target: 'windows', extensionId,
  nativeHost: 'com.agentcontinue.device_control', requestSha256: 'b'.repeat(64), configured: true,
  activated: false, authenticationVerified: false, nativeRegistrationVerified: false,
  chatAuthorizationVerified: false, protectedInstallationVerified: false, nativeDependenciesVerified: false };
const operationHeader = '{"format":"agent-continue-device-operations","version":1}\n';
const operationBytes = rows => operationHeader + rows.map(value => JSON.stringify(value)).join('\n') +
  (rows.length ? '\n' : '');
const pauseOperationId = 'pause-operation', recoveryOperationId = 'recovery-operation';
const pauseRows = [
  { id: pauseOperationId, action: 'disconnect-and-pause', status: 'in-progress' },
  { id: pauseOperationId, action: 'disconnect-and-pause', status: 'settled' },
];
const recoveryRows = [...pauseRows,
  { id: recoveryOperationId, action: 'reconnect', status: 'in-progress' },
  { id: recoveryOperationId, action: 'reconnect', status: 'settled' },
];
const pausedLifecycle = '{"format":"agent-continue-lifecycle","version":1,"paused":true}\n';
const runningLifecycle = '{"format":"agent-continue-lifecycle","version":1,"paused":false}\n';
const controlSnapshots = () => ({
  pauseOperationId, recoveryOperationId,
  paused: { lifecycle: pausedLifecycle, operations: operationBytes(pauseRows) },
  revoked: { lifecycle: pausedLifecycle, operations: operationBytes(pauseRows), revoked: true },
  recovered: { lifecycle: runningLifecycle, operations: operationBytes(recoveryRows), revoked: false },
});
const officialControlBytes = (paused, alias = 'private-research', profileSha256 = 'c'.repeat(64), clientPath = 'C:\\Tools\\tunnel-client.exe') =>
  JSON.stringify({ format: 'agent-continue-official-runtime', version: 1, paused, alias, profileSha256, clientPath }) + '\n';
const officialOperationBytes = (id, action, status) =>
  JSON.stringify({ format: 'agent-continue-official-operation', version: 1, id, action, status }) + '\n';
const officialCaptureBytes = (phase, control, operation, overrides = {}) => JSON.stringify({
  format: 'agent-continue-official-control-capture', version: 1, phase,
  observedAt: phase === 'revoked' ? '2026-11-29T06:57:45.000Z' : '2026-11-29T06:57:50.000Z',
  operationId: JSON.parse(operation).id,
  controlSha256: createHash('sha256').update(control).digest('hex'),
  operationSha256: createHash('sha256').update(operation).digest('hex'),
  ...overrides,
}) + '\n';
const officialSnapshot = (phase, control, operation) => ({
  control, operation, capture: officialCaptureBytes(phase, control, operation),
});
const officialControlSnapshots = () => ({
  revokeOperationId: 'official-revoke', recoveryOperationId: 'official-adopt',
  revoked: officialSnapshot('revoked', officialControlBytes(true),
    officialOperationBytes('official-revoke', 'revoke', 'settled')),
  recovered: officialSnapshot('recovered', officialControlBytes(false),
    officialOperationBytes('official-adopt', 'adopt', 'settled')),
});
const bootReadiness = () => ({
  Format: 'agent-continue-wku-boot-readiness', Version: 5,
  ObservedAt: '2026-11-29T07:00:00.000Z', LastBootUpTime: '2026-11-28T22:05:02.5000000-06:00',
  PhysicalAdaptersUp: [{ Status: 'Up' }], PhysicalIPv4: [{}], PhysicalDefaultGateways: [{}],
  EasyConnectAdapters: [{ Status: 'Up' }], EasyConnectIPv4: [{}], EasyConnectProcesses: [{}],
  EasyConnectLoginState: 'Online', EasyConnectLoginObservedAt: '2026-11-29T06:59:00.000Z',
  EasyConnectAutoLoginObservedAt: '2026-11-29T06:58:00.000Z',
  TunnelClientProcesses: [{ CreationDate: '2026-11-29T06:57:00.000Z' }],
  TunnelHealthFile: { LastWriteTime: '2026-11-29T06:59:00.000Z' },
  McpAuditFile: { LastWriteTime: '2026-11-29T06:59:30.000Z' },
  StartupRepairReceipt: {
    Id: 'startup-0123456789abcdef0123456789abcdef', Action: 'repair', Status: 'settled',
    LastWriteTime: '2026-11-29T06:57:30.000Z',
  },
  ScheduledTasks: [
    { TaskName: 'Private Research MCP Admin', State: 'Running' },
    { TaskName: 'Private Research MCP Login Resume', State: 'Ready' },
  ],
  NetworkProfileEvents: [],
  LatestReconcileReceipt: { State: 'VerifiedSplit', RolledBack: false, CampusDnsVerified: true, At: '2026-11-29T00:59:15.0000000-06:00' },
  ActionsTaken: [],
});
const requirements = [
  { name: 'dot-windows', callId: ids.dotWindows, tool: 'windows_status', surface: 'dot', destination: 'windows' },
  { name: 'chatgpt-windows', callId: ids.chatgptWindows, tool: 'windows_status', surface: 'chatgpt', destination: 'windows' },
  { name: 'dot-ssh-15', callId: ids.dot15, tool: 'research_ssh', surface: 'dot', destination: 'zye-15' },
  { name: 'dot-ssh-18', callId: ids.dot18, tool: 'research_ssh', surface: 'dot', destination: 'zye-18' },
  { name: 'chatgpt-ssh-15', callId: ids.chatgpt15, tool: 'research_ssh', surface: 'chatgpt', destination: 'zye-15' },
  { name: 'chatgpt-ssh-18', callId: ids.chatgpt18, tool: 'research_ssh', surface: 'chatgpt', destination: 'zye-18' },
];
const bindingBytes = rows => Buffer.from(JSON.stringify({ format: 'agent-continue-acceptance-call-bindings',
  version: 1, calls: rows.map(({ callId, tool, surface, destination }) => ({ callId, tool, surface, destination })) }) + '\n');
const bindings = rows => parseCallBindings(bindingBytes(rows));

test('acceptance evidence verifies setup and every requested started/succeeded call pair', () => {
  const audit = parseToolAudit(auditBytes(validRows));
  assert.deepEqual(verifySetupReceipt(setupReceipt, extensionId), { ok: true, status: 'configured', extensionIdPrefix: 'aaaaaaaa' });
  for (const requirement of requirements) assert.equal(verifyCallPair(audit, requirement.callId, requirement.tool).ok, true);
  const result = verifyAcceptanceEvidence({ setupReceipt, extensionId, audit, requirements,
    bindings: bindings(requirements) });
  assert.equal(result.ok, true);
  assert.equal(result.checks.length, requirements.length + 1);
  assert.equal(result.checks[1].surface, 'dot');
  assert.equal(result.checks[1].destination, 'windows');
  assert.ok(result.limitations.some(value => /caller-supplied|conversation origin/.test(value)));
  assert.equal(JSON.stringify(result).includes(ids.dotWindows), false);
});

test('acceptance requires a matching caller-supplied surface and authorized destination binding', () => {
  const audit = parseToolAudit(auditBytes(validRows));
  for (const [name, rows] of [
    ['missing', []],
    ['surface mismatch', [{ ...requirements[0], surface: 'chatgpt' }]],
    ['destination mismatch', [{ ...requirements[0], tool: 'research_ssh', destination: 'zye-15' }]],
    ['tool mismatch', [{ ...requirements[0], tool: 'research_ssh', destination: 'zye-15' }]],
  ]) {
    const result = verifyAcceptanceEvidence({ setupReceipt, extensionId, audit,
      requirements: [requirements[0]], bindings: rows.length ? bindings(rows) : new Map() });
    assert.equal(result.ok, false, name);
    assert.equal(result.checks[1].reason, name === 'missing' ? 'acceptance_binding_missing' : 'acceptance_binding_mismatch');
  }
});

test('call bindings reject noncanonical, duplicate, incompatible and unauthorized records', () => {
  const call = { callId: ids.dot15, tool: 'research_ssh', surface: 'dot', destination: 'zye-15' };
  const encode = value => Buffer.from(JSON.stringify(value) + '\n');
  for (const [name, bytes] of [
    ['missing newline', Buffer.from(JSON.stringify({ format: 'agent-continue-acceptance-call-bindings', version: 1, calls: [call] }))],
    ['extra top-level field', encode({ format: 'agent-continue-acceptance-call-bindings', version: 1, calls: [call], extra: true })],
    ['duplicate call', encode({ format: 'agent-continue-acceptance-call-bindings', version: 1, calls: [call, call] })],
    ['extra call field', encode({ format: 'agent-continue-acceptance-call-bindings', version: 1, calls: [{ ...call, command: 'secret' }] })],
    ['unknown surface', encode({ format: 'agent-continue-acceptance-call-bindings', version: 1, calls: [{ ...call, surface: 'other' }] })],
    ['unauthorized destination', encode({ format: 'agent-continue-acceptance-call-bindings', version: 1, calls: [{ ...call, destination: 'other-host' }] })],
    ['incompatible destination', encode({ format: 'agent-continue-acceptance-call-bindings', version: 1, calls: [{ ...call, tool: 'windows_status' }] })],
  ]) {
    assert.throws(() => parseCallBindings(bytes), error => error.code === 'acceptance_binding_invalid', name);
  }
});

test('acceptance rejects binding rows that are not part of the requested evidence set', () => {
  const result = verifyAcceptanceEvidence({ setupReceipt, extensionId,
    audit: parseToolAudit(auditBytes(validRows)), requirements: [requirements[0]],
    bindings: bindings([requirements[0], requirements[2]]) });
  assert.equal(result.ok, false);
  assert.equal(result.checks.some(check => check.reason === 'acceptance_binding_extra'), true);
});

test('Dot and ordinary ChatGPT cannot reuse one call id as separate evidence', () => {
  const result = verifyAcceptanceEvidence({ setupReceipt, extensionId,
    audit: parseToolAudit(auditBytes(validRows)), requirements: [
      { name: 'dot-windows', callId: ids.dotWindows, tool: 'windows_status', surface: 'dot', destination: 'windows' },
      { name: 'chatgpt-windows', callId: ids.dotWindows, tool: 'windows_status', surface: 'chatgpt', destination: 'windows' },
    ], bindings: bindings(requirements) });
  assert.equal(result.ok, false);
  assert.equal(result.checks.some(check => check.reason === 'acceptance_call_duplicate'), true);
});

test('control snapshots prove pause, revocation and explicit recovery remain separate', () => {
  const snapshots = controlSnapshots();
  assert.equal(parseLifecycle(snapshots.paused.lifecycle).paused, true);
  assert.equal(parseOperationJournal(snapshots.paused.operations).operations.get(pauseOperationId).status, 'settled');
  const result = verifyControlSnapshots(snapshots);
  assert.equal(result.ok, true);
  assert.deepEqual(result.checks.map(check => check.name), ['paused', 'revoked', 'recovered']);
});

test('control snapshots reject a revoked marker that survives recovery', () => {
  const snapshots = controlSnapshots();
  snapshots.recovered.revoked = true;
  assert.equal(verifyControlSnapshots(snapshots).ok, false);
});

test('control snapshots reject recovery without an explicit later reconnect', () => {
  const snapshots = controlSnapshots();
  snapshots.recovered.operations = operationBytes(pauseRows);
  assert.equal(verifyControlSnapshots(snapshots).ok, false);
});

test('control snapshots reject a recovery that precedes the pause', () => {
  const snapshots = controlSnapshots();
  snapshots.recovered.operations = operationBytes([
    { id: recoveryOperationId, action: 'reconnect', status: 'in-progress' },
    { id: recoveryOperationId, action: 'reconnect', status: 'settled' },
    ...pauseRows,
  ]);
  assert.equal(verifyControlSnapshots(snapshots).ok, false);
});

test('control snapshots reject an unsettled pause or a paused recovered lifecycle', () => {
  const unsettled = controlSnapshots();
  unsettled.paused.operations = operationBytes([pauseRows[0]]);
  assert.equal(verifyControlSnapshots(unsettled).ok, false);
  const paused = controlSnapshots();
  paused.recovered.lifecycle = pausedLifecycle;
  assert.equal(verifyControlSnapshots(paused).ok, false);
});

test('control snapshots reject not-executed pause and recovery records', () => {
  const pauseNotExecuted = controlSnapshots();
  pauseNotExecuted.paused.operations = operationBytes([
    { id: pauseOperationId, action: 'disconnect-and-pause', status: 'in-progress' },
    { id: pauseOperationId, action: 'disconnect-and-pause', status: 'not-executed' },
  ]);
  assert.equal(verifyControlSnapshots(pauseNotExecuted).ok, false);
  const recoveryNotExecuted = controlSnapshots();
  recoveryNotExecuted.recovered.operations = operationBytes([
    ...pauseRows,
    { id: recoveryOperationId, action: 'reconnect', status: 'in-progress' },
    { id: recoveryOperationId, action: 'reconnect', status: 'not-executed' },
  ]);
  assert.equal(verifyControlSnapshots(recoveryNotExecuted).ok, false);
});

test('official control snapshots require settled revoke, explicit adopt and a stable binding', () => {
  const snapshots = officialControlSnapshots();
  const result = verifyOfficialControlSnapshots(snapshots);
  assert.equal(result.ok, true);
  assert.deepEqual(result.checks.map(check => check.name),
    ['revoked', 'recovered', 'binding-stable', 'revoked-capture', 'recovered-capture', 'capture-order']);
  assert.equal(JSON.stringify(result).includes('C:\\Tools\\tunnel-client.exe'), false);
  assert.equal(JSON.stringify(result).includes('c'.repeat(64)), false);
});

test('official control snapshots reject implicit recovery and unsettled outcomes', () => {
  for (const [name, change] of [
    ['revoke not settled', value => { value.revoked.operation = officialOperationBytes('official-revoke', 'revoke', 'unknown'); }],
    ['revoke did not pause', value => { value.revoked.control = officialControlBytes(false); }],
    ['repair cannot clear revocation', value => { value.recovered.operation = officialOperationBytes('official-adopt', 'repair', 'settled'); }],
    ['adopt not settled', value => { value.recovered.operation = officialOperationBytes('official-adopt', 'adopt', 'in-progress'); }],
    ['adopt did not resume', value => { value.recovered.control = officialControlBytes(true); }],
    ['alias drift', value => { value.recovered.control = officialControlBytes(false, 'other-profile'); }],
    ['profile drift', value => { value.recovered.control = officialControlBytes(false, 'private-research', 'd'.repeat(64)); }],
    ['client drift', value => { value.recovered.control = officialControlBytes(false, 'private-research', 'c'.repeat(64), 'C:\\Other\\tunnel-client.exe'); }],
  ]) {
    const value = officialControlSnapshots();
    change(value);
    assert.equal(verifyOfficialControlSnapshots(value).ok, false, name);
  }
});

test('official control snapshots reject malformed or noncanonical records', () => {
  for (const [name, change] of [
    ['extra control field', value => { value.revoked.control = JSON.stringify({ ...JSON.parse(value.revoked.control), extra: true }) + '\n'; }],
    ['missing newline', value => { value.revoked.control = value.revoked.control.trimEnd(); }],
    ['bad operation action', value => { value.recovered.operation = officialOperationBytes('official-adopt', 'other', 'settled'); }],
    ['same operation id', value => { value.recoveryOperationId = value.revokeOperationId; }],
  ]) {
    const value = officialControlSnapshots();
    change(value);
    assert.equal(verifyOfficialControlSnapshots(value).ok, false, name);
  }
});

test('official control snapshots require capture phase and hashes to match copied records', () => {
  for (const [name, change] of [
    ['missing capture', value => { delete value.revoked.capture; }],
    ['wrong phase', value => { value.revoked.capture = officialCaptureBytes('recovered', value.revoked.control, value.revoked.operation); }],
    ['wrong operation id', value => { value.recovered.capture = officialCaptureBytes('recovered', value.recovered.control, value.recovered.operation, { operationId: 'other-operation' }); }],
    ['wrong control hash', value => { value.revoked.capture = officialCaptureBytes('revoked', value.revoked.control, value.revoked.operation, { controlSha256: '0'.repeat(64) }); }],
    ['wrong operation hash', value => { value.recovered.capture = officialCaptureBytes('recovered', value.recovered.control, value.recovered.operation, { operationSha256: '0'.repeat(64) }); }],
    ['noncanonical capture', value => { value.recovered.capture = value.recovered.capture.trimEnd(); }],
  ]) {
    const value = officialControlSnapshots();
    change(value);
    assert.equal(verifyOfficialControlSnapshots(value).ok, false, name);
  }
});

test('official control snapshots reject equal or reversed capture times even when both digests match', () => {
  for (const observedAt of ['2026-11-29T06:57:45.000Z', '2026-11-29T06:56:00.000Z']) {
    const value = officialControlSnapshots();
    value.recovered.capture = officialCaptureBytes('recovered', value.recovered.control, value.recovered.operation, { observedAt });
    const result = verifyOfficialControlSnapshots(value);
    assert.equal(result.ok, false);
    assert.equal(result.captureWindow, undefined);
    assert.equal(result.checks.find(check => check.name === 'capture-order').reason, 'acceptance_official_capture_order');
  }
});

test('boot readiness requires a post-boot tunnel, enabled MCP tasks and verified split', () => {
  const result = verifyBootReadiness(bootReadiness());
  assert.equal(result.ok, true);
  assert.deepEqual(result.checks.map(check => check.name), [
    'boot-schema', 'observed-after-boot', 'physical-network', 'vpn-adapter', 'vpn-authenticated',
    'vpn-auto-login', 'tunnel-process', 'mcp-autostart', 'split-verified', 'health-fresh', 'audit-fresh',
    'startup-repair', 'read-only',
  ]);
  assert.equal(JSON.stringify(result).includes('Private Research MCP Admin'), false);
});

for (const [name, processes] of [
  ['two clients', [{ CreationDate: '2026-11-29T06:56:00Z' }, { CreationDate: '2026-11-29T06:57:00Z' }]],
  ['missing start time', [{}]],
  ['inaccessible path', [{ CreationDate: '2026-11-29T06:57:00Z', ExecutablePath: null }]],
  ['unrelated executable', [{ CreationDate: '2026-11-29T06:57:00Z', ExecutablePath: 'C:\\tunnel-client\\other.exe' }]],
  ['start time without an offset', [{ CreationDate: '2026-11-29T06:57:00' }]],
  ['start time before this boot', [{ CreationDate: '2026-11-29T04:05:02.499Z' }]],
  ['start time after observation', [{ CreationDate: '2026-11-29T07:00:00.001Z' }]],
]) test(`boot readiness rejects tunnel-process evidence with ${name}`, () => {
  const result = verifyBootReadiness({ ...bootReadiness(), TunnelClientProcesses: processes });
  assert.equal(result.ok, false);
  assert.deepEqual(result.checks.filter(check => !check.ok), [
    { name: 'tunnel-process', ok: false, reason: 'acceptance_boot_tunnel' },
  ]);
});

test('boot readiness rejects disabled autostart, missing tunnel, stale evidence and actions', () => {
  for (const [name, change, reason] of [
    ['disabled task', value => { value.ScheduledTasks[0].State = 'Disabled'; }, 'acceptance_boot_autostart'],
    ['missing tunnel', value => { value.TunnelClientProcesses = []; }, 'acceptance_boot_tunnel'],
    ['login required', value => { value.EasyConnectLoginState = 'LoginRequired'; }, 'acceptance_boot_login'],
    ['authentication starting', value => { value.EasyConnectLoginState = 'Starting'; }, 'acceptance_boot_login'],
    ['login unknown', value => { value.EasyConnectLoginState = 'Unknown'; value.EasyConnectLoginObservedAt = null; }, 'acceptance_boot_login'],
    ['stale login marker', value => { value.EasyConnectLoginObservedAt = '2026-11-28T22:00:00.000Z'; }, 'acceptance_boot_login'],
    ['future login marker', value => { value.EasyConnectLoginObservedAt = '2026-11-29T07:00:01.000Z'; }, 'acceptance_boot_login'],
    ['missing auto login marker', value => { value.EasyConnectAutoLoginObservedAt = null; }, 'acceptance_boot_auto_login'],
    ['stale auto login marker', value => { value.EasyConnectAutoLoginObservedAt = '2026-11-28T22:00:00.000Z'; }, 'acceptance_boot_auto_login'],
    ['future auto login marker', value => { value.EasyConnectAutoLoginObservedAt = '2026-11-29T07:00:01.000Z'; }, 'acceptance_boot_auto_login'],
    ['auto login after online', value => { value.EasyConnectAutoLoginObservedAt = '2026-11-29T06:59:01.000Z'; }, 'acceptance_boot_auto_login'],
    ['split drift', value => { value.LatestReconcileReceipt.State = 'AwaitingApprovedNetwork'; }, 'acceptance_boot_split'],
    ['campus DNS failed', value => { value.LatestReconcileReceipt.CampusDnsVerified = false; }, 'acceptance_boot_split'],
    ['campus DNS missing', value => { delete value.LatestReconcileReceipt.CampusDnsVerified; }, 'acceptance_boot_split'],
    ['campus DNS string', value => { value.LatestReconcileReceipt.CampusDnsVerified = 'false'; }, 'acceptance_boot_split'],
    ['stale audit', value => { value.McpAuditFile.LastWriteTime = '2026-11-28T22:00:00.000Z'; }, 'acceptance_boot_audit'],
    ['actions taken', value => { value.ActionsTaken = ['reconnect']; }, 'acceptance_boot_actions'],
  ]) {
    const value = bootReadiness();
    change(value);
    const result = verifyBootReadiness(value);
    assert.equal(result.ok, false, name);
    assert.equal(result.checks.some(check => check.reason === reason), true, name);
  }
});

for (const [field, name, reason] of [
  ['LatestReconcileReceipt', 'split-verified', 'acceptance_boot_split'],
  ['TunnelHealthFile', 'health-fresh', 'acceptance_boot_health'],
  ['McpAuditFile', 'audit-fresh', 'acceptance_boot_audit'],
]) test(`boot readiness diagnoses absent ${field} without discarding observed evidence`, () => {
  const result = verifyBootReadiness({ ...bootReadiness(), [field]: null });
  assert.equal(result.ok, false);
  assert.deepEqual(result.checks.filter(check => !check.ok), [{ name, ok: false, reason }]);
  assert.deepEqual(result.checks.find(check => check.name === 'tunnel-process'), { name: 'tunnel-process', ok: true });
});

test('current health files require a live matching listener from before the file write', () => {
  const snapshot = bootReadiness();
  snapshot.TunnelClientProcesses[0].ProcessId = 42;
  const check = () => verifyBootReadiness(snapshot).checks.find(c => c.name === 'health-fresh').ok;
  for (const id of [null, 0, 43, '42', 42]) {
    snapshot.TunnelHealthFile.ListenerProcessId = id;
    assert.equal(check(), id === 42);
  }
  snapshot.TunnelHealthFile.LastWriteTime = '2026-11-29T06:56:59.000Z';
  assert.equal(check(), false);
});

test('boot readiness distinguishes absent observations from malformed snapshot fields', () => {
  const omitted = bootReadiness();
  delete omitted.McpAuditFile;
  for (const snapshot of [omitted, { ...bootReadiness(), TunnelHealthFile: [] },
    { ...bootReadiness(), McpAuditFile: { LastWriteTime: 'not-a-date' } },
    { ...bootReadiness(), LatestReconcileReceipt: 'missing' }]) {
    const result = verifyBootReadiness(snapshot);
    assert.equal(result.ok, false);
    assert.deepEqual(result.checks, [{ name: 'boot-schema', ok: false, reason: 'acceptance_boot_schema' }]);
  }
});

for (const [label, at] of [
  ['previous boot', '2026-11-28T22:05:02.4990000-06:00'],
  ['receipt before automatic login', '2026-11-29T06:57:59.999Z'],
  ['after observation', '2026-11-29T07:00:00.001Z'],
  ['missing clock offset', '2026-11-29T06:59:15.000'],
  ['missing timestamp', undefined],
]) {
  test(`boot readiness rejects a VerifiedSplit receipt with ${label}`, () => {
    const snapshot = bootReadiness();
    if (at === undefined) delete snapshot.LatestReconcileReceipt.At;
    else snapshot.LatestReconcileReceipt.At = at;
    const result = verifyBootReadiness(snapshot);
    assert.deepEqual(result.checks.find(check => check.name === 'split-verified'), {
      name: 'split-verified', ok: false, reason: 'acceptance_boot_split',
    });
    assert.equal(result.ok, false);
  });
}

for (const [label, change, reason] of [
  ['null receipt', value => { value.StartupRepairReceipt = null; }, 'acceptance_boot_startup_repair'],
  ['stale receipt', value => { value.StartupRepairReceipt.LastWriteTime = '2026-11-28T22:00:00.000Z'; }, 'acceptance_boot_startup_repair'],
  ['future receipt', value => { value.StartupRepairReceipt.LastWriteTime = '2026-11-29T07:00:01.000Z'; }, 'acceptance_boot_startup_repair'],
  ['extension repair, not login helper', value => { value.StartupRepairReceipt.Id = 'f9d2e52c-17b3-40b0-8bc2-2c5bdb040e7d'; }, 'acceptance_boot_startup_repair'],
  ['wrong action', value => { value.StartupRepairReceipt.Action = 'adopt'; }, 'acceptance_boot_startup_repair'],
  ['unsettled status', value => { value.StartupRepairReceipt.Status = 'unknown'; }, 'acceptance_boot_startup_repair'],
]) {
  test(`boot readiness rejects a login helper repair receipt that is ${label}`, () => {
    const snapshot = bootReadiness();
    change(snapshot);
    const result = verifyBootReadiness(snapshot);
    assert.deepEqual(result.checks.find(check => check.name === 'startup-repair'), {
      name: 'startup-repair', ok: false, reason,
    });
    assert.equal(result.ok, false);
  });
}

test('boot readiness accepts a login helper repair receipt written during this boot', () => {
  const result = verifyBootReadiness(bootReadiness());
  assert.deepEqual(result.checks.find(check => check.name === 'startup-repair'), {
    name: 'startup-repair', ok: true,
  });
  assert.equal(result.ok, true);
});

for (const settledAttempt of [2, 3, 4]) {
  test(`boot readiness accepts the login helper receipt from attempt ${settledAttempt}`, async () => {
    const { runOfficialStartupMaintenance } = await import('../native/desktop-commander/official-startup-maintenance.mjs');
    const snapshot = bootReadiness(), id = snapshot.StartupRepairReceipt.Id;
    const record = {
      format: 'agent-continue-official-startup', version: 1, enabled: true,
      taskName: 'AgentContinue Official Runtime', nodePath: 'C:\\Tools\\node.exe',
      helperPath: 'C:\\Tools\\official-startup-maintenance.mjs', helperSha256: 'a'.repeat(64),
      userSid: 'S-1-5-21-100-200-300-1001', profileSha256: 'b'.repeat(64),
    };
    let attempts = 0;
    const { operation } = await runOfficialStartupMaintenance({
      record, helperPath: record.helperPath, helperSha256: record.helperSha256, userSid: record.userSid,
      control: { paused: false, profileSha256: record.profileSha256, client: 'stopped', configuration: 'configured' },
      operation: null, id, maxAttempts: 4, sleep: async () => {},
      repair: async attemptId => ({ operation: { id: attemptId, action: 'repair',
        status: ++attempts === settledAttempt ? 'settled' : 'not-executed' } }),
    });
    assert.deepEqual(operation, { id: `${id}-${settledAttempt}`, action: 'repair', status: 'settled' });
    Object.assign(snapshot.StartupRepairReceipt, { Id: operation.id, Action: operation.action, Status: operation.status });
    const result = verifyBootReadiness(snapshot);
    assert.deepEqual(result.checks.find(check => check.name === 'startup-repair'), { name: 'startup-repair', ok: true });
    assert.equal(result.ok, true);
  });
}

test('boot readiness rejects login helper IDs outside the bounded attempt format', () => {
  const id = bootReadiness().StartupRepairReceipt.Id;
  for (const invalidId of [`${id}-1`, `${id}-5`, `${id}-02`, [id]]) {
    const snapshot = bootReadiness();
    snapshot.StartupRepairReceipt.Id = invalidId;
    const result = verifyBootReadiness(snapshot);
    assert.deepEqual(result.checks.find(check => check.name === 'startup-repair'), {
      name: 'startup-repair', ok: false, reason: 'acceptance_boot_startup_repair',
    });
    assert.equal(result.ok, false);
  }
});

test('boot readiness rejects extra schema fields, old schema and malformed timestamps', () => {
  const extra = bootReadiness();
  extra.secret = 'must-not-be-accepted';
  assert.equal(verifyBootReadiness(extra).ok, false);
  const oldSchema = bootReadiness();
  oldSchema.Version = 2;
  assert.equal(verifyBootReadiness(oldSchema).ok, false);
  const previousSchema = bootReadiness();
  previousSchema.Version = 4;
  assert.equal(verifyBootReadiness(previousSchema).ok, false);
  const missingLogin = bootReadiness();
  delete missingLogin.EasyConnectLoginState;
  assert.equal(verifyBootReadiness(missingLogin).ok, false);
  const missingLoginTime = bootReadiness();
  delete missingLoginTime.EasyConnectLoginObservedAt;
  assert.equal(verifyBootReadiness(missingLoginTime).ok, false);
  const missingAutoLoginTime = bootReadiness();
  delete missingAutoLoginTime.EasyConnectAutoLoginObservedAt;
  assert.equal(verifyBootReadiness(missingAutoLoginTime).ok, false);
  const malformed = bootReadiness();
  malformed.ObservedAt = 'not-a-time';
  assert.equal(verifyBootReadiness(malformed).ok, false);
});

test('lifecycle and operation parsers reject noncanonical or unsafe state', () => {
  for (const value of ['{}\n', '{"format":"agent-continue-lifecycle","version":1,"paused":1}\n',
    '{"format":"agent-continue-lifecycle","version":2,"paused":true,"resumeOnLogin":true,"loginGeneration":-1}\n']) {
    assert.throws(() => parseLifecycle(value));
  }
  assert.throws(() => parseOperationJournal(operationHeader + '{"id":"pause","action":"reconnect","status":"settled"}\n'));
  const pending = parseOperationJournal(operationHeader + '{"id":"pause","action":"disconnect-and-pause","status":"in-progress"}\n');
  assert.equal(pending.operations.get('pause').status, 'in-progress');
});

for (const [name, rows] of [
  ['missing terminal', validRows.slice(0, 1)],
  ['duplicate terminal', [...validRows, validRows[1]]],
  ['tool drift', [validRows[0], { ...validRows[1], tool: 'windows_powershell' }]],
  ['pid drift', [validRows[0], { ...validRows[1], pid: 101 }]],
  ['reverse time', [validRows[0], { ...validRows[1], time: '2026-11-28T23:59:59.000Z' }]],
  ['extra field', [{ ...validRows[0], command: 'must-not-be-recorded' }, validRows[1]]],
]) {
  test(`acceptance evidence rejects ${name}`, () => {
    assert.throws(() => parseToolAudit(auditBytes(rows)));
  });
}

test('unknown and failed terminal outcomes never count as successful calls', () => {
  for (const outcome of ['unknown_outcome', 'failed']) {
    const audit = parseToolAudit(auditBytes([validRows[0], { ...validRows[1], outcome }]));
    assert.equal(verifyCallPair(audit, ids.dotWindows, 'windows_status').ok, false);
  }
});

test('shared audit verifies only exact selected calls and tolerates unrelated tools and in-flight calls', () => {
  const other = ids.dotWindows.slice(0, -1) + '9';
  const extra = [
    row(other, 'started', 'windows_status', 101, validRows[0].time),
    row('echo-probe', 'started', 'echo', 101, validRows[0].time),
    row('echo-probe', 'succeeded', 'echo', 101, validRows[1].time),
  ];
  const input = auditBytes([...extra, ...validRows]);
  assert.throws(() => parseToolAudit(input));
  const audit = parseToolAudit(input, { callIds: [ids.dotWindows, 'missing'] });
  assert.deepEqual([...audit.keys()], [ids.dotWindows]);
  assert.equal(verifyCallPair(audit, ids.dotWindows, 'windows_status').ok, true);
  assert.equal(verifyCallPair(audit, 'missing', 'windows_status').reason, 'acceptance_call_missing');
});

test('shared audit rejects missing or conflicting rows for a selected call and ambiguous input', () => {
  const scope = { callIds: [ids.dotWindows] };
  for (const rows of [
    validRows.slice(0, 1),
    [...validRows, validRows[1]],
    [validRows[0], { ...validRows[1], pid: 101 }],
    [{ ...validRows[0], tool: 'echo' }, { ...validRows[1], tool: 'echo' }],
    [...validRows, { ...validRows[2], extra: 'not a permitted audit field' }],
  ]) assert.throws(() => parseToolAudit(auditBytes(rows), scope));
  const ambiguous = JSON.stringify(validRows[3]).replace('{', `{"callId":"${ids.dotWindows}",`);
  const mixed = Buffer.concat([auditBytes(validRows), Buffer.from(ambiguous + '\n')]);
  assert.throws(() => parseToolAudit(mixed, scope), /acceptance_audit_record/);
  for (const callIds of [[], [''], [ids.dotWindows, ids.dotWindows]]) {
    assert.throws(() => parseToolAudit(auditBytes(validRows), { callIds }), /acceptance_audit_scope/);
  }
});

test('setup receipt cannot claim activation or chat authorization', () => {
  for (const change of [{ extensionId: 'b'.repeat(32) }, { configured: false }, { activated: true },
    { chatAuthorizationVerified: true }, { status: 'prepared' }, { extra: true }]) {
    assert.equal(verifySetupReceipt({ ...setupReceipt, ...change }, extensionId).ok, false);
  }
});

test('regular evidence reads pin the opened file and reject replacement, links and oversize input', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-evidence-read-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'evidence.json');
  fs.writeFileSync(file, '{"ok":true}\n');
  assert.equal(regularEvidence(file, 1024n).toString('utf8'), '{"ok":true}\n');
  const hardlink = path.join(root, 'hardlink.json');
  fs.linkSync(file, hardlink);
  assert.throws(() => regularEvidence(hardlink, 1024n), error => error.message === 'acceptance_input_unavailable');
  const oversized = path.join(root, 'oversized.json');
  fs.writeFileSync(oversized, Buffer.alloc(1025));
  assert.throws(() => regularEvidence(oversized, 1024n), error => error.message === 'acceptance_input_unavailable');
  const replacement = path.join(root, 'replacement.json'), originalRead = fs.readSync;
  let swapped = false;
  fs.readSync = function(...args) {
    const count = originalRead.apply(this, args);
    if (!swapped) {
      swapped = true;
      fs.renameSync(file, replacement);
      fs.writeFileSync(file, '{"ok":false}\n');
    }
    return count;
  };
  try {
    assert.throws(() => regularEvidence(file, 1024n), error => error.message === 'acceptance_input_unavailable');
  } finally {
    fs.readSync = originalRead;
  }
});

test('acceptance CLI requires SSH evidence for both surfaces and both authorized hosts', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-required-ssh-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const receiptFile = path.join(root, 'setup-receipt.json'), auditFile = path.join(root, 'tool-audit.jsonl');
  const bindingsFile = path.join(root, 'call-bindings.json');
  fs.writeFileSync(receiptFile, JSON.stringify(setupReceipt) + '\n');
  fs.writeFileSync(auditFile, auditBytes(validRows));
  fs.writeFileSync(bindingsFile, bindingBytes(requirements.slice(0, 2)));
  const result = spawnSync(process.execPath, [path.join(repo, 'scripts/verify-acceptance.mjs'),
    '--setup-receipt', receiptFile, '--extension-id', extensionId, '--audit-log', auditFile,
    '--call-bindings', bindingsFile, '--dot-windows-call-id', ids.dotWindows,
    '--chatgpt-windows-call-id', ids.chatgptWindows], { encoding: 'utf8', timeout: 10000,
    windowsHide: true, shell: false });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'invalid_arguments\n');
});

test('acceptance CLI requires pause revocation and explicit recovery snapshots', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-required-control-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const receiptFile = path.join(root, 'setup-receipt.json'), auditFile = path.join(root, 'tool-audit.jsonl');
  const bindingsFile = path.join(root, 'call-bindings.json');
  fs.writeFileSync(receiptFile, JSON.stringify(setupReceipt) + '\n');
  fs.writeFileSync(auditFile, auditBytes(validRows));
  fs.writeFileSync(bindingsFile, bindingBytes(requirements));
  const result = spawnSync(process.execPath, [path.join(repo, 'scripts/verify-acceptance.mjs'),
    '--setup-receipt', receiptFile, '--extension-id', extensionId, '--audit-log', auditFile,
    '--call-bindings', bindingsFile, '--dot-windows-call-id', ids.dotWindows,
    '--chatgpt-windows-call-id', ids.chatgptWindows, '--dot-ssh-15-call-id', ids.dot15,
    '--dot-ssh-18-call-id', ids.dot18, '--chatgpt-ssh-15-call-id', ids.chatgpt15,
    '--chatgpt-ssh-18-call-id', ids.chatgpt18], { encoding: 'utf8', timeout: 10000,
    windowsHide: true, shell: false });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'invalid_arguments\n');
});

test('acceptance CLI requires post-boot readiness evidence', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-required-boot-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const receiptFile = path.join(root, 'setup-receipt.json'), auditFile = path.join(root, 'tool-audit.jsonl');
  const bindingsFile = path.join(root, 'call-bindings.json');
  fs.writeFileSync(receiptFile, JSON.stringify(setupReceipt) + '\n');
  fs.writeFileSync(auditFile, auditBytes(validRows));
  fs.writeFileSync(bindingsFile, bindingBytes(requirements));
  const result = spawnSync(process.execPath, [path.join(repo, 'scripts/verify-acceptance.mjs'),
    '--setup-receipt', receiptFile, '--extension-id', extensionId, '--audit-log', auditFile,
    '--call-bindings', bindingsFile, '--dot-windows-call-id', ids.dotWindows,
    '--chatgpt-windows-call-id', ids.chatgptWindows, '--dot-ssh-15-call-id', ids.dot15,
    '--dot-ssh-18-call-id', ids.dot18, '--chatgpt-ssh-15-call-id', ids.chatgpt15,
    '--chatgpt-ssh-18-call-id', ids.chatgpt18,
    '--paused-state-dir', root, '--revoked-state-dir', root, '--recovered-state-dir', root,
    '--revoked-marker', path.join(root, 'revoked'), '--recovered-marker', path.join(root, 'recovered'),
    '--pause-operation-id', pauseOperationId, '--recovery-operation-id', recoveryOperationId],
  { encoding: 'utf8', timeout: 10000, windowsHide: true, shell: false });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'invalid_arguments\n');
});

test('acceptance CLI reads pause revoke and recovery snapshots without writing them', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-control-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const receiptFile = path.join(root, 'setup-receipt.json'), auditFile = path.join(root, 'tool-audit.jsonl');
  const bindingsFile = path.join(root, 'call-bindings.json');
  fs.writeFileSync(receiptFile, JSON.stringify(setupReceipt) + '\n');
  fs.writeFileSync(auditFile, auditBytes(postBootRows));
  fs.writeFileSync(bindingsFile, bindingBytes(requirements));
  const bootFile = path.join(root, 'boot-readiness.json');
  fs.writeFileSync(bootFile, JSON.stringify(bootReadiness()) + '\n');
  const state = (name, lifecycle, operations) => {
    const directory = path.join(root, name);
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, 'lifecycle.json'), lifecycle);
    fs.writeFileSync(path.join(directory, 'device-operations.jsonl'), operations);
    return directory;
  };
  const paused = state('paused', pausedLifecycle, operationBytes(pauseRows));
  const revoked = state('revoked', pausedLifecycle, operationBytes(pauseRows));
  const recovered = state('recovered', runningLifecycle, operationBytes(recoveryRows));
  const revokedMarker = path.join(revoked, 'owner-revoked'), recoveredMarker = path.join(recovered, 'owner-revoked');
  fs.writeFileSync(revokedMarker, 'revoked\n');
  const args = ['--setup-receipt', receiptFile, '--extension-id', extensionId, '--audit-log', auditFile,
    '--call-bindings', bindingsFile, '--boot-readiness', bootFile,
    '--dot-windows-call-id', ids.dotWindows, '--chatgpt-windows-call-id', ids.chatgptWindows,
    '--dot-ssh-15-call-id', ids.dot15, '--dot-ssh-18-call-id', ids.dot18,
    '--chatgpt-ssh-15-call-id', ids.chatgpt15, '--chatgpt-ssh-18-call-id', ids.chatgpt18,
    '--paused-state-dir', paused, '--revoked-state-dir', revoked, '--recovered-state-dir', recovered,
    '--revoked-marker', revokedMarker, '--recovered-marker', recoveredMarker,
    '--pause-operation-id', pauseOperationId, '--recovery-operation-id', recoveryOperationId];
  const before = fs.readdirSync(root).sort();
  const result = spawnSync(process.execPath, [path.join(repo, 'scripts/verify-acceptance.mjs'), ...args],
    { encoding: 'utf8', timeout: 10000, windowsHide: true, shell: false });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const value = JSON.parse(result.stdout);
  assert.equal(value.ok, true);
  assert.equal(value.control.ok, true);
  assert.deepEqual(fs.readdirSync(root).sort(), before);
  for (const [label, startedAt, succeededAt] of [
    ['completed before boot', '2026-11-29T00:00:00.000Z', '2026-11-29T00:00:01.000Z'],
    ['started at the boot boundary', '2026-11-29T04:05:02.500Z', '2026-11-29T04:05:03.000Z'],
    ['completed after the snapshot', '2026-11-29T06:58:00.000Z', '2026-11-29T07:00:00.001Z'],
  ]) await t.test(`rejects a call ${label}`, () => {
    fs.writeFileSync(auditFile, auditBytes(postBootRows.map(record => record.callId === ids.dotWindows ? {
      ...record, time: record.outcome === 'started' ? startedAt : succeededAt,
    } : record)));
    const run = spawnSync(process.execPath, [path.join(repo, 'scripts/verify-acceptance.mjs'), ...args],
      { encoding: 'utf8', timeout: 10000, windowsHide: true, shell: false });
    assert.equal(run.status, 1, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.ok, false);
    assert.equal(report.boot.ok, true);
    assert.equal(report.control.ok, true);
    assert.deepEqual(report.checks.filter(check => !check.ok), [
      { name: 'dot-windows', ok: false, reason: 'acceptance_call_outside_boot_window' },
    ]);
  });
  fs.writeFileSync(auditFile, auditBytes(postBootRows));
  fs.writeFileSync(recoveredMarker, 'must-not-survive\n');
  const failed = spawnSync(process.execPath, [path.join(repo, 'scripts/verify-acceptance.mjs'), ...args],
    { encoding: 'utf8', timeout: 10000, windowsHide: true, shell: false });
  assert.equal(failed.status, 1);
  assert.equal(JSON.parse(failed.stdout).control.ok, false);
});

test('acceptance CLI verifies official revoke and explicit adopt snapshots in official mode', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-official-control-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const receiptFile = path.join(root, 'setup-receipt.json'), auditFile = path.join(root, 'tool-audit.jsonl');
  const bindingsFile = path.join(root, 'call-bindings.json'), bootFile = path.join(root, 'boot-readiness.json');
  const startupFile = path.join(root, 'startup-boot-readiness.json');
  const startup = { ...bootReadiness(), ObservedAt: '2026-11-29T06:57:40.000Z', McpAuditFile: null };
  fs.writeFileSync(receiptFile, JSON.stringify(setupReceipt) + '\n');
  fs.writeFileSync(auditFile, auditBytes(postBootRows));
  fs.writeFileSync(bindingsFile, bindingBytes(requirements));
  fs.writeFileSync(bootFile, JSON.stringify({ ...bootReadiness(), StartupRepairReceipt: {
    Id: 'official-adopt', Action: 'adopt', Status: 'settled', LastWriteTime: '2026-11-29T06:57:49.000Z',
  } }) + '\n');
  fs.writeFileSync(startupFile, JSON.stringify(startup) + '\n');
  const snapshots = officialControlSnapshots();
  const state = (name, control, operation, capture) => {
    const directory = path.join(root, name);
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, 'official-runtime.json'), control);
    fs.writeFileSync(path.join(directory, 'official-runtime-operation.json'), operation);
    fs.writeFileSync(path.join(directory, 'capture.json'), capture);
    return directory;
  };
  const revoked = state('revoked', snapshots.revoked.control, snapshots.revoked.operation, snapshots.revoked.capture);
  const recovered = state('recovered', snapshots.recovered.control, snapshots.recovered.operation, snapshots.recovered.capture);
  const args = ['--setup-receipt', receiptFile, '--extension-id', extensionId, '--audit-log', auditFile,
    '--call-bindings', bindingsFile, '--boot-readiness', bootFile,
    '--dot-windows-call-id', ids.dotWindows, '--chatgpt-windows-call-id', ids.chatgptWindows,
    '--dot-ssh-15-call-id', ids.dot15, '--dot-ssh-18-call-id', ids.dot18,
    '--chatgpt-ssh-15-call-id', ids.chatgpt15, '--chatgpt-ssh-18-call-id', ids.chatgpt18,
    '--control-mode', 'official', '--startup-boot-readiness', startupFile,
    '--revoked-state-dir', revoked, '--recovered-state-dir', recovered,
    '--revoke-operation-id', snapshots.revokeOperationId, '--adopt-operation-id', snapshots.recoveryOperationId];
  const before = fs.readdirSync(root).sort();
  const result = spawnSync(process.execPath, [path.join(repo, 'scripts/verify-acceptance.mjs'), ...args],
    { encoding: 'utf8', timeout: 10000, windowsHide: true, shell: false });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const value = JSON.parse(result.stdout);
  assert.equal(value.ok, true);
  assert.deepEqual(value.control.checks.map(check => check.name),
    ['revoked', 'recovered', 'binding-stable', 'revoked-capture', 'recovered-capture', 'capture-order', 'captures-in-boot']);
  assert.equal(value.boot.checks.find(check => check.name === 'startup-observation').ok, true);
  assert.deepEqual(fs.readdirSync(root).sort(), before);
  const shared = [row('unrelated-echo', 'started', 'echo', 100, postBootRows[0].time),
    row('unrelated-echo', 'succeeded', 'echo', 100, postBootRows[1].time),
    row('other-session', 'started', 'research_ssh', 100, postBootRows[0].time), ...postBootRows];
  fs.writeFileSync(auditFile, auditBytes(shared));
  const verify = extra => spawnSync(process.execPath, [path.join(repo, 'scripts/verify-acceptance.mjs'), ...args, ...extra],
    { encoding: 'utf8', timeout: 10000, windowsHide: true, shell: false });
  const strict = verify([]);
  assert.equal(strict.status, 1, strict.stderr);
  assert.equal(JSON.parse(strict.stdout).error, 'acceptance_audit_record');
  const scoped = verify(['--audit-source', 'shared']);
  assert.equal(scoped.status, 0, scoped.stderr || scoped.stdout);
  assert.deepEqual(JSON.parse(scoped.stdout), value);
  assert.doesNotMatch(scoped.stdout, /unrelated|other-session/);
  fs.writeFileSync(auditFile, auditBytes(shared.filter(record => record.callId !== ids.chatgpt18)));
  const missing = verify(['--audit-source', 'shared']);
  assert.equal(missing.status, 1, missing.stderr);
  assert.equal(JSON.parse(missing.stdout).checks.find(check => check.name === 'chatgpt-ssh-18').reason, 'acceptance_call_missing');
  fs.writeFileSync(auditFile, auditBytes(postBootRows));
  for (const override of [{ LastBootUpTime: '2026-11-29T04:00:00.000Z' },
    { ObservedAt: '2026-11-29T06:57:45.000Z' }]) {
    fs.writeFileSync(startupFile, JSON.stringify({ ...startup, ...override }) + '\n');
    const wrongStartup = verify([]);
    assert.equal(wrongStartup.status, 1, wrongStartup.stderr);
    assert.equal(JSON.parse(wrongStartup.stdout).boot.checks.find(check => check.name === 'startup-observation').reason,
      'acceptance_boot_startup_observation');
  }
  fs.writeFileSync(startupFile, JSON.stringify(startup) + '\n');
  for (const [phase, observedAt] of [['revoked', new Date(bootReadiness().LastBootUpTime).toISOString()],
    ['recovered', '2026-11-29T07:00:00.001Z']]) {
    const file = path.join(phase === 'revoked' ? revoked : recovered, 'capture.json');
    const { control, operation, capture } = snapshots[phase];
    fs.writeFileSync(file, officialCaptureBytes(phase, control, operation, { observedAt }));
    const outsideBoot = verify([]);
    assert.equal(outsideBoot.status, 1, outsideBoot.stderr);
    assert.equal(JSON.parse(outsideBoot.stdout).control.checks.find(check => check.name === 'captures-in-boot').reason,
      'acceptance_official_capture_outside_boot_window');
    fs.writeFileSync(file, capture);
  }
  for (const observedAt of ['2026-11-29T06:58:00.000Z', '2026-11-29T06:58:00.001Z']) {
    fs.writeFileSync(path.join(recovered, 'capture.json'), officialCaptureBytes('recovered',
      snapshots.recovered.control, snapshots.recovered.operation, { observedAt }));
    const staleCall = verify([]);
    assert.equal(staleCall.status, 1, staleCall.stderr);
    const report = JSON.parse(staleCall.stdout);
    assert.equal(report.control.ok, true);
    assert.equal(report.checks.find(check => check.name === 'dot-windows').reason, 'acceptance_call_not_after_official_recovery');
  }
  fs.writeFileSync(path.join(recovered, 'capture.json'), officialCaptureBytes('recovered',
    snapshots.recovered.control, snapshots.recovered.operation, { controlSha256: '0'.repeat(64) }));
  const captureFailed = spawnSync(process.execPath, [path.join(repo, 'scripts/verify-acceptance.mjs'), ...args],
    { encoding: 'utf8', timeout: 10000, windowsHide: true, shell: false });
  assert.equal(captureFailed.status, 1);
  assert.equal(JSON.parse(captureFailed.stdout).control.ok, false);
  fs.writeFileSync(path.join(recovered, 'capture.json'), snapshots.recovered.capture);
  fs.writeFileSync(path.join(recovered, 'official-runtime.json'), snapshots.revoked.control);
  const failed = spawnSync(process.execPath, [path.join(repo, 'scripts/verify-acceptance.mjs'), ...args],
    { encoding: 'utf8', timeout: 10000, windowsHide: true, shell: false });
  assert.equal(failed.status, 1);
  assert.equal(JSON.parse(failed.stdout).control.ok, false);
});

test('official control snapshot collector copies phase evidence without mutating runtime', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-official-capture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const state = path.join(root, 'state'), output = path.join(root, 'revoked');
  fs.mkdirSync(state);
  const snapshots = officialControlSnapshots();
  fs.writeFileSync(path.join(state, 'official-runtime.json'), snapshots.revoked.control);
  fs.writeFileSync(path.join(state, 'official-runtime-operation.json'), snapshots.revoked.operation);
  const before = fs.readdirSync(state).sort();
  const result = spawnSync(process.execPath, [path.join(repo, 'scripts/capture-official-control-snapshot.mjs'),
    '--state-dir', state, '--output-dir', output, '--phase', 'revoked'],
  { encoding: 'utf8', timeout: 10000, windowsHide: true, shell: false });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).ok, true);
  assert.equal(fs.readFileSync(path.join(output, 'official-runtime.json'), 'utf8'), snapshots.revoked.control);
  assert.equal(fs.readFileSync(path.join(output, 'official-runtime-operation.json'), 'utf8'), snapshots.revoked.operation);
  const capture = JSON.parse(fs.readFileSync(path.join(output, 'capture.json'), 'utf8'));
  assert.equal(capture.phase, 'revoked');
  assert.equal(capture.operationId, snapshots.revokeOperationId);
  assert.match(capture.controlSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(fs.readdirSync(state).sort(), before);
});

test('official control snapshot collector rejects phase drift and existing output', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-official-capture-reject-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const state = path.join(root, 'state'), output = path.join(root, 'recovered');
  fs.mkdirSync(state);
  const snapshots = officialControlSnapshots();
  fs.writeFileSync(path.join(state, 'official-runtime.json'), snapshots.revoked.control);
  fs.writeFileSync(path.join(state, 'official-runtime-operation.json'), snapshots.revoked.operation);
  const script = path.join(repo, 'scripts/capture-official-control-snapshot.mjs');
  const mismatch = spawnSync(process.execPath, [script, '--state-dir', state, '--output-dir', output, '--phase', 'recovered'],
    { encoding: 'utf8', timeout: 10000, windowsHide: true, shell: false });
  assert.equal(mismatch.status, 1);
  assert.equal(JSON.parse(mismatch.stdout).ok, false);
  assert.equal(fs.existsSync(output), false);
  fs.mkdirSync(output);
  const existing = spawnSync(process.execPath, [script, '--state-dir', state, '--output-dir', output, '--phase', 'revoked'],
    { encoding: 'utf8', timeout: 10000, windowsHide: true, shell: false });
  assert.equal(existing.status, 1);
  assert.equal(JSON.parse(existing.stdout).ok, false);
});

test('acceptance CLI is read-only and reports missing evidence without leaking full call ids', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-acceptance-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const receiptFile = path.join(root, 'setup-receipt.json'), auditFile = path.join(root, 'tool-audit.jsonl');
  const bindingsFile = path.join(root, 'call-bindings.json');
  fs.writeFileSync(receiptFile, JSON.stringify(setupReceipt) + '\n');
  fs.writeFileSync(auditFile, auditBytes(postBootRows));
  fs.writeFileSync(bindingsFile, bindingBytes(requirements));
  const bootFile = path.join(root, 'boot-readiness.json');
  fs.writeFileSync(bootFile, JSON.stringify(bootReadiness()) + '\n');
  const state = (name, lifecycle, operations) => {
    const directory = path.join(root, name);
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, 'lifecycle.json'), lifecycle);
    fs.writeFileSync(path.join(directory, 'device-operations.jsonl'), operations);
    return directory;
  };
  const paused = state('paused', pausedLifecycle, operationBytes(pauseRows));
  const revoked = state('revoked', pausedLifecycle, operationBytes(pauseRows));
  const recovered = state('recovered', runningLifecycle, operationBytes(recoveryRows));
  const revokedMarker = path.join(revoked, 'owner-revoked'), recoveredMarker = path.join(recovered, 'owner-revoked');
  fs.writeFileSync(revokedMarker, 'revoked\n');
  const controlArgs = ['--paused-state-dir', paused, '--revoked-state-dir', revoked,
    '--recovered-state-dir', recovered, '--revoked-marker', revokedMarker,
    '--recovered-marker', recoveredMarker, '--pause-operation-id', pauseOperationId,
    '--recovery-operation-id', recoveryOperationId];
  const args = ['--setup-receipt', receiptFile, '--extension-id', extensionId, '--audit-log', auditFile,
    '--call-bindings', bindingsFile, '--boot-readiness', bootFile,
    '--dot-windows-call-id', ids.dotWindows, '--chatgpt-windows-call-id', ids.chatgptWindows,
    '--dot-ssh-15-call-id', ids.dot15, '--dot-ssh-18-call-id', ids.dot18,
    '--chatgpt-ssh-15-call-id', ids.chatgpt15, '--chatgpt-ssh-18-call-id', ids.chatgpt18,
    ...controlArgs];
  const before = fs.readdirSync(root).sort();
  const result = spawnSync(process.execPath, [path.join(repo, 'scripts/verify-acceptance.mjs'), ...args],
    { encoding: 'utf8', timeout: 10000, windowsHide: true, shell: false });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const value = JSON.parse(result.stdout);
  assert.equal(value.ok, true);
  assert.equal(JSON.stringify(value).includes(ids.dotWindows), false);
  assert.equal(JSON.stringify(value).includes(extensionId), false);
  assert.deepEqual(fs.readdirSync(root).sort(), before);
  const missing = spawnSync(process.execPath, [path.join(repo, 'scripts/verify-acceptance.mjs'),
    '--setup-receipt', receiptFile, '--extension-id', extensionId, '--audit-log', auditFile,
    '--call-bindings', bindingsFile, '--boot-readiness', bootFile,
    '--dot-windows-call-id', ids.dotWindows, '--chatgpt-windows-call-id', '77777777-7777-4777-8777-777777777777',
    '--dot-ssh-15-call-id', ids.dot15, '--dot-ssh-18-call-id', ids.dot18,
    '--chatgpt-ssh-15-call-id', ids.chatgpt15, '--chatgpt-ssh-18-call-id', ids.chatgpt18,
    ...controlArgs],
  { encoding: 'utf8', timeout: 10000, windowsHide: true, shell: false });
  assert.equal(missing.status, 1);
  assert.equal(missing.stderr, '');
  assert.equal(JSON.parse(missing.stdout).ok, false);
  assert.deepEqual(fs.readdirSync(root).sort(), before);
});

test('boot readiness observer reads run information separately from task registration', { skip: process.platform !== 'win32' }, () => {
  const env = { ...process.env, AC_TEST_BOOT_OBSERVER: path.join(repo, 'scripts/observe-wku-boot-readiness.ps1') };
  delete env.AGENT_CONTINUE_MCP_AUDIT_PATH;
  const powershell = path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = `
    function Get-ScheduledTask {
      [CmdletBinding()] param()
      [pscustomobject]@{ TaskName = 'Private Research MCP Admin'; State = 'Ready' }
      [pscustomobject]@{ TaskName = 'Private Research MCP Login Resume'; State = 'Ready' }
      [pscustomobject]@{ TaskName = 'AgentContinue Official Runtime'; State = 'Running' }
      [pscustomobject]@{ TaskName = 'AgentContinue Bridge Daemon'; State = 'Running' }
      [pscustomobject]@{ TaskName = 'WKU-EasyConnect-Private-LLM-Relay'; State = 'Disabled' }
      [pscustomobject]@{ TaskName = 'Unrelated Startup Task'; State = 'Ready' }
    }
    function Get-ScheduledTaskInfo {
      [CmdletBinding()] param([Parameter(Mandatory)] $InputObject)
      switch ($InputObject.TaskName) {
        'Private Research MCP Admin' {
          [pscustomobject]@{ LastRunTime = [datetime]::new(2026, 11, 29, 8, 16, 6, [DateTimeKind]::Utc); LastTaskResult = 0 }
        }
        'Private Research MCP Login Resume' { throw 'runtime information unavailable' }
        'AgentContinue Bridge Daemon' {
          [pscustomobject]@{ LastRunTime = [datetime]::new(2026, 11, 29, 8, 16, 8, [DateTimeKind]::Utc); LastTaskResult = 267009 }
        }
        'WKU-EasyConnect-Private-LLM-Relay' { throw 'no run information' }
        'AgentContinue Official Runtime' {
          [pscustomobject]@{ LastRunTime = [datetime]::new(2026, 11, 29, 8, 16, 7, [DateTimeKind]::Utc); LastTaskResult = 1 }
        }
        default { throw 'unexpected task' }
      }
    }
    & $env:AC_TEST_BOOT_OBSERVER`;
  const result = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
    { env, encoding: 'utf8', timeout: 20000, windowsHide: true, shell: false });
  assert.equal(result.status, 0, result.stderr);
  const value = JSON.parse(result.stdout);
  assert.deepEqual(value.ScheduledTasks, [
    { TaskName: 'Private Research MCP Admin', State: 'Ready', LastRunTime: '2026-11-29T08:16:06.0000000Z', LastTaskResult: 0 },
    { TaskName: 'Private Research MCP Login Resume', State: 'Ready', LastRunTime: null, LastTaskResult: null },
    { TaskName: 'AgentContinue Official Runtime', State: 'Running', LastRunTime: '2026-11-29T08:16:07.0000000Z', LastTaskResult: 1 },
    { TaskName: 'AgentContinue Bridge Daemon', State: 'Running', LastRunTime: '2026-11-29T08:16:08.0000000Z', LastTaskResult: 267009 },
    { TaskName: 'WKU-EasyConnect-Private-LLM-Relay', State: 'Disabled', LastRunTime: null, LastTaskResult: null },
  ]);
  assert.deepEqual(value.ActionsTaken, []);
});

test('boot readiness observer projects a parseable UTC tunnel process creation time', { skip: process.platform !== 'win32' }, () => {
  const env = { ...process.env, AC_TEST_BOOT_OBSERVER: path.join(repo, 'scripts/observe-wku-boot-readiness.ps1') };
  delete env.AGENT_CONTINUE_MCP_AUDIT_PATH;
  const powershell = path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = `
    function Get-CimInstance {
      [CmdletBinding()] param([string]$ClassName, [string[]]$Property, [string]$Filter)
      if ($ClassName -eq 'Win32_OperatingSystem') {
        [pscustomobject]@{ LastBootUpTime = [datetime]::new(2026, 11, 29, 4, 5, 0, [DateTimeKind]::Utc) }
      } elseif ($ClassName -eq 'Win32_Process' -and $Filter -eq "Name='tunnel-client.exe'") {
        if ($Property -contains 'CommandLine') { throw 'unnecessary process data' }
        [pscustomobject]@{ Name = 'tunnel-client.exe'; ProcessId = 1233; ParentProcessId = 41;
          ExecutablePath = $null; CreationDate = [datetime]::new(2026, 11, 29, 4, 5, 30, [DateTimeKind]::Utc) }
        [pscustomobject]@{ Name = 'tunnel-client.exe'; ProcessId = 1234; ParentProcessId = 42;
          ExecutablePath = 'C:\\fixture\\tunnel-client.exe'; CreationDate = [datetime]::new(2026, 11, 29, 4, 6, 0, [DateTimeKind]::Utc) }
      }
    }
    & $env:AC_TEST_BOOT_OBSERVER`;
  const result = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
    { env, encoding: 'utf8', timeout: 20000, windowsHide: true, shell: false });
  assert.equal(result.status, 0, result.stderr);
  const value = JSON.parse(result.stdout);
  assert.equal(value.TunnelClientProcesses[0].ExecutablePath, null);
  assert.deepEqual(value.TunnelClientProcesses.map(process => process.CreationDate),
    ['2026-11-29T04:05:30.0000000Z', '2026-11-29T04:06:00.0000000Z']);
});

test('boot readiness observer allows an omitted MCP audit path', { skip: process.platform !== 'win32' }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-boot-observer-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, LOCALAPPDATA: root };
  delete env.AGENT_CONTINUE_MCP_AUDIT_PATH;
  const powershell = path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File',
    path.join(repo, 'scripts/observe-wku-boot-readiness.ps1')],
  { env, encoding: 'utf8', timeout: 20000, windowsHide: true, shell: false });
  assert.equal(result.status, 0, result.stderr);
  const value = JSON.parse(result.stdout);
  assert.equal(value.Format, 'agent-continue-wku-boot-readiness');
  assert.equal(value.Version, 5);
  assert.equal(value.StartupRepairReceipt, null);
  assert.equal(['Online', 'LoginRequired', 'Starting', 'Unknown'].includes(value.EasyConnectLoginState), true);
  assert.equal(value.EasyConnectLoginState === 'Unknown'
    ? value.EasyConnectLoginObservedAt === null
    : Number.isFinite(Date.parse(value.EasyConnectLoginObservedAt)), true);
  assert.equal(value.EasyConnectAutoLoginObservedAt === null || Number.isFinite(Date.parse(value.EasyConnectAutoLoginObservedAt)), true);
  assert.equal(value.McpAuditFile, null);
  assert.deepEqual(value.ActionsTaken, []);
});

const runBootObserver = (t, envExtra, prepare = null) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-boot-observer-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  if (prepare) prepare(root);
  const env = { ...process.env, LOCALAPPDATA: root, ...envExtra };
  delete env.AGENT_CONTINUE_MCP_AUDIT_PATH;
  const powershell = path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File',
    path.join(repo, 'scripts/observe-wku-boot-readiness.ps1')],
  { env, encoding: 'utf8', timeout: 20000, windowsHide: true, shell: false });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};

test('boot readiness observer projects the login helper repair receipt and drops malformed ones',
  { skip: process.platform !== 'win32' }, t => {
    const receipt = {
      format: 'agent-continue-official-operation', version: 1,
      id: 'startup-0123456789abcdef0123456789abcdef', action: 'repair', status: 'settled',
    };
    const before = runBootObserver(t);
    assert.equal(before.StartupRepairReceipt, null);

    const withRoot = runBootObserver(t, {}, directory => {
      const sub = path.join(directory, 'AgentContinue');
      fs.mkdirSync(sub, { recursive: true });
      fs.writeFileSync(path.join(sub, 'official-runtime-operation.json'), JSON.stringify(receipt) + '\n');
    });
    assert.deepEqual(Object.keys(withRoot.StartupRepairReceipt).sort(),
      ['Action', 'Id', 'LastWriteTime', 'Status']);
    assert.equal(withRoot.StartupRepairReceipt.Id, receipt.id);
    assert.equal(withRoot.StartupRepairReceipt.Action, 'repair');
    assert.equal(withRoot.StartupRepairReceipt.Status, 'settled');
    assert.equal(Number.isFinite(Date.parse(withRoot.StartupRepairReceipt.LastWriteTime)), true);
    assert.deepEqual(withRoot.ActionsTaken, []);

    for (const [name, bytes] of [
      ['wrong format', JSON.stringify({ ...receipt, format: 'other' })],
      ['extra field', JSON.stringify({ ...receipt, extra: 1 })],
      ['not json', 'not json at all'],
      ['too large', JSON.stringify({ ...receipt, padding: 'x'.repeat(2048) })],
    ]) {
      const broken = runBootObserver(t, {}, directory => {
        const sub = path.join(directory, 'AgentContinue');
        fs.mkdirSync(sub, { recursive: true });
        fs.writeFileSync(path.join(sub, 'official-runtime-operation.json'), bytes);
      });
      assert.equal(broken.StartupRepairReceipt, null, name);
    }
  });
