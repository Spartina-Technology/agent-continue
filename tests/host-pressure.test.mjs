import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  CWS_EXTENSION_ID,
  DEV_EXTENSION_ID,
  writePairCodeFile,
} from '../bridge/extension-pairing.mjs';
import {
  createResourceCoordinator,
  nextHostPressureLevel,
} from '../bridge/continuity-diagnostics.mjs';
import {
  createStreamableHttpBridge,
  nextMemoryPressure,
} from '../bridge/streamable-http-server.mjs';

const GIB = 1024 ** 3;

async function makeTempRoot(t, prefix = 'ac-budget-') {
  const tmp = path.resolve(os.tmpdir());
  const root = await fs.mkdtemp(path.join(tmp, prefix));
  t.after(async () => {
    assert.equal(path.dirname(root), tmp);
    assert.ok(path.basename(root).startsWith(prefix));
    await fs.rm(root, { recursive: true, force: true });
  });
  return root;
}

async function pairOrigin(base, dataDir, origin, nowMs, pairCode) {
  writePairCodeFile(dataDir, pairCode, nowMs);
  const res = await fetch(`${base}/ext/pair`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairCode }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(typeof body.token, 'string');
  return body.token;
}

function rawPostJson(port, pathname, headers, rawBody) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: pathname,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(rawBody, 'utf8'),
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, text });
      });
    });
    req.on('error', reject);
    req.write(rawBody);
    req.end();
  });
}

test('paired browser hint reacts to aggregate host pressure, with hysteresis and a high-RAM ceiling', () => {
  let pressure = false;
  assert.deepEqual([4, 2, 3, 4, 3].map(free => {
    pressure = nextMemoryPressure(pressure, free * GIB, 32 * GIB);
    return pressure;
  }), [false, true, true, false, false]);
  assert.equal(nextMemoryPressure(false, 3 * GIB, 256 * GIB), false);
  assert.equal(nextMemoryPressure(false, 0, 8 * GIB), true);
  for (const [free, total] of [[-1, 12], [NaN, 32], [1, Infinity], [5, 4], [0, 0]]) {
    assert.equal(nextMemoryPressure(true, free, total), false);
  }
});

test('nextHostPressureLevel applies 3-state hysteresis, high-RAM caps, and fails safe on invalid inputs', () => {
  // For 32 GiB: constrained = 2.56 GiB (clears >= 3.84 GiB), severe = 1.28 GiB (clears >= 1.92 GiB).
  let level = 'normal';
  const seq = [3.0, 2.0, 3.0, 4.0, 1.0, 1.5, 2.2, 4.0, 3.0].map(free => {
    level = nextHostPressureLevel(level, free * GIB, 32 * GIB);
    return level;
  });
  assert.deepEqual(seq, [
    'normal',
    'constrained',
    'constrained',
    'normal',
    'severe',
    'severe',
    'constrained',
    'normal',
    'normal',
  ]);

  // High-RAM ceilings: constrained capped at 3 GiB, severe capped at 1.5 GiB on 256 GiB host.
  assert.equal(nextHostPressureLevel('normal', 3.0 * GIB, 256 * GIB), 'normal');
  assert.equal(nextHostPressureLevel('normal', 2.9 * GIB, 256 * GIB), 'constrained');
  assert.equal(nextHostPressureLevel('normal', 1.5 * GIB, 256 * GIB), 'constrained');
  assert.equal(nextHostPressureLevel('normal', 1.49 * GIB, 256 * GIB), 'severe');
  assert.equal(nextHostPressureLevel('severe', 2.2 * GIB, 256 * GIB), 'severe');
  assert.equal(nextHostPressureLevel('severe', 2.3 * GIB, 256 * GIB), 'constrained');
  assert.equal(nextHostPressureLevel('constrained', 4.4 * GIB, 256 * GIB), 'constrained');
  assert.equal(nextHostPressureLevel('constrained', 4.5 * GIB, 256 * GIB), 'normal');

  // Unknown previousLevel is normalized to 'normal' (does not stay stuck in hysteresis band).
  assert.equal(nextHostPressureLevel('bogus', 3.0 * GIB, 32 * GIB), 'normal');
  assert.equal(nextHostPressureLevel(undefined, 1.0 * GIB, 32 * GIB), 'severe');

  // Invalid memory inputs return 'normal'.
  for (const [free, total] of [[-1, 12], [NaN, 32], [1, Infinity], [5, 4], [0, 0]]) {
    assert.equal(nextHostPressureLevel('severe', free, total), 'normal');
  }
});

test('createResourceCoordinator enforces priority, pressure tiers, eviction, capacity/scope limits, cooldown, ttl clamp, and throw safety', () => {
  let clock = 1_000_000;
  let mem = { free: 16 * GIB, total: 32 * GIB };
  let shouldThrow = false;

  const coord = createResourceCoordinator({
    now: () => clock,
    getMemoryInfo: () => {
      if (shouldThrow) throw new Error('mem_unavailable');
      return mem;
    },
    maxLeases: 3,
    maxPerScope: 2,
  });

  // Invalid kind rejected.
  assert.deepEqual(coord.acquire({ kind: 'bogus', callerScope: 'a' }), { ok: false, error: 'invalid_lease_kind' });

  // Normal mode: TTL clamped [5_000, 60_000], reason sanitized <= 48 safe chars.
  const r1 = coord.acquire({
    kind: 'recovery',
    reason: 'draft<script>\nC:\\Users\\Alice\\' + 'a'.repeat(80),
    ttlMs: 1_000,
    callerScope: 'scopeA',
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.granted, true);
  assert.equal(r1.ttlMs, 5_000);
  assert.equal(r1.expiresAt, clock + 5_000);
  assert.equal(r1.pressureLevel, 'normal');
  assert.equal(r1.memoryConstrained, false);

  // Normal mode recovery minGapMs = 2_000.
  const rGap = coord.acquire({ kind: 'recovery', callerScope: 'scopeB' });
  assert.equal(rGap.granted, false);
  assert.equal(rGap.reason, 'stagger_cooldown');
  assert.equal(rGap.retryAfterMs, 2_000);

  // Heavy denied while recovery is active.
  clock += 2_000;
  const hWhileRec = coord.acquire({ kind: 'heavy', callerScope: 'scopeB' });
  assert.equal(hWhileRec.granted, false);
  assert.equal(hWhileRec.reason, 'recovery_busy');
  assert.equal(hWhileRec.retryAfterMs, 30_000);

  // Second concurrent recovery allowed under normal mode (maxConcurrent = 2).
  const r2 = coord.acquire({ kind: 'recovery', ttlMs: 999_999, callerScope: 'scopeA' });
  assert.equal(r2.granted, true);
  assert.equal(r2.ttlMs, 60_000);

  // Third concurrent recovery denied under normal mode.
  clock += 2_000;
  const r3 = coord.acquire({ kind: 'recovery', callerScope: 'scopeB' });
  assert.equal(r3.granted, false);
  assert.equal(r3.reason, 'recovery_busy');
  assert.equal(r3.retryAfterMs, 2_000);

  // Cross-scope release is denied and preserves active leases.
  const wrongRelease = coord.release({ leaseId: r2.leaseId, callerScope: 'scopeB' });
  assert.equal(wrongRelease.ok, true);
  assert.equal(wrongRelease.released, false);
  assert.equal(wrongRelease.summary.active.recovery, 2);
  assert.equal(coord.release({ leaseId: r1.leaseId, callerScope: 'scopeA' }).released, true);
  assert.equal(coord.release({ leaseId: r2.leaseId, callerScope: 'scopeA' }).released, true);

  // Cooldown is preserved even after immediate release.
  const rCool = coord.acquire({ kind: 'recovery', callerScope: 'scopeA' });
  assert.equal(rCool.granted, true);
  assert.equal(coord.release({ leaseId: rCool.leaseId, callerScope: 'scopeA' }).released, true);
  const rAfterRel = coord.acquire({ kind: 'recovery', callerScope: 'scopeB' });
  assert.equal(rAfterRel.granted, false);
  assert.equal(rAfterRel.reason, 'stagger_cooldown');
  assert.equal(rAfterRel.retryAfterMs, 2_000);

  // Advance past recovery cooldown, test heavy grant + 10s cooldown preserved on release.
  clock += 2_000;
  const h1 = coord.acquire({ kind: 'heavy', ttlMs: 5_000, callerScope: 'scopeB' });
  assert.equal(h1.granted, true);
  assert.equal(coord.release({ leaseId: h1.leaseId, callerScope: 'scopeB' }).released, true);
  const hCooldown = coord.acquire({ kind: 'heavy', callerScope: 'scopeB' });
  assert.equal(hCooldown.granted, false);
  assert.equal(hCooldown.reason, 'stagger_cooldown');
  assert.equal(hCooldown.retryAfterMs, 10_000);

  // Constrained pressure: heavy denied, recovery limited to 1 active & 8s cooldown & blocked by critical.
  clock += 10_000;
  mem = { free: 2.0 * GIB, total: 32 * GIB };
  const hConstrained = coord.acquire({ kind: 'heavy', callerScope: 'scopeB' });
  assert.equal(hConstrained.granted, false);
  assert.equal(hConstrained.reason, 'host_memory_constrained');
  assert.equal(hConstrained.retryAfterMs, 30_000);
  assert.equal(hConstrained.pressureLevel, 'constrained');
  assert.equal(hConstrained.memoryConstrained, true);

  const rc1 = coord.acquire({ kind: 'recovery', ttlMs: 30_000, callerScope: 'scopeB' });
  assert.equal(rc1.granted, true);
  const rcBusy = coord.acquire({ kind: 'recovery', callerScope: 'scopeC' });
  assert.equal(rcBusy.granted, false);
  assert.equal(rcBusy.reason, 'recovery_busy');
  assert.equal(rcBusy.retryAfterMs, 8_000);
  assert.equal(coord.release({ leaseId: rc1.leaseId, callerScope: 'scopeB' }).released, true);
  clock += 3_000;
  const rcGap = coord.acquire({ kind: 'recovery', callerScope: 'scopeC' });
  assert.equal(rcGap.granted, false);
  assert.equal(rcGap.reason, 'stagger_cooldown');
  assert.equal(rcGap.retryAfterMs, 5_000);

  // Critical always grants; under constrained, recovery is blocked while critical active.
  const c1 = coord.acquire({ kind: 'critical', ttlMs: 30_000, callerScope: 'scopeA' });
  assert.equal(c1.granted, true);
  clock += 8_000;
  const rcCrit = coord.acquire({ kind: 'recovery', callerScope: 'scopeC' });
  assert.equal(rcCrit.granted, false);
  assert.equal(rcCrit.reason, 'critical_active');
  assert.equal(rcCrit.retryAfterMs, 6_000);

  // Severe pressure denies both recovery (15s) and heavy (30s); critical still grants.
  mem = { free: 1.0 * GIB, total: 32 * GIB };
  const rSevere = coord.acquire({ kind: 'recovery', callerScope: 'scopeC' });
  assert.equal(rSevere.granted, false);
  assert.equal(rSevere.reason, 'host_memory_severe');
  assert.equal(rSevere.retryAfterMs, 15_000);
  const hSevere = coord.acquire({ kind: 'heavy', callerScope: 'scopeC' });
  assert.equal(hSevere.granted, false);
  assert.equal(hSevere.reason, 'host_memory_severe');
  assert.equal(hSevere.retryAfterMs, 30_000);

  // Critical per-scope eviction (maxPerScope = 2) and global eviction priority (heavy -> recovery -> critical).
  const c2 = coord.acquire({ kind: 'critical', ttlMs: 30_000, callerScope: 'scopeA' });
  assert.equal(c2.granted, true);
  const c3 = coord.acquire({ kind: 'critical', ttlMs: 30_000, callerScope: 'scopeA' });
  assert.equal(c3.granted, true);
  assert.equal(coord.release({ leaseId: c1.leaseId, callerScope: 'scopeA' }).released, false); // evicted oldest critical in scopeA

  // Reset to normal with a heavy lease + 2 critical leases filling maxLeases = 3.
  assert.equal(coord.release({ leaseId: c2.leaseId, callerScope: 'scopeA' }).released, true);
  assert.equal(coord.release({ leaseId: c3.leaseId, callerScope: 'scopeA' }).released, true);
  mem = { free: 16 * GIB, total: 32 * GIB };
  clock += 30_000;
  const hFill = coord.acquire({ kind: 'heavy', ttlMs: 60_000, callerScope: 'scopeH' });
  assert.equal(hFill.granted, true);
  const cFill1 = coord.acquire({ kind: 'critical', ttlMs: 60_000, callerScope: 'scopeC1' });
  const cFill2 = coord.acquire({ kind: 'critical', ttlMs: 60_000, callerScope: 'scopeC2' });
  assert.equal(cFill1.granted, true);
  assert.equal(cFill2.granted, true);
  // Adding a 4th lease as critical evicts heavy first (not critical!).
  const cEvict = coord.acquire({ kind: 'critical', ttlMs: 60_000, callerScope: 'scopeC3' });
  assert.equal(cEvict.granted, true);
  const sumAfterEvict = coord.getSummary();
  assert.deepEqual(sumAfterEvict.active, { critical: 3, recovery: 0, heavy: 0 });
  assert.equal(coord.release({ leaseId: hFill.leaseId, callerScope: 'scopeH' }).released, false);

  // Non-critical capacity_limit when maxLeases is full.
  const recCap = coord.acquire({ kind: 'recovery', callerScope: 'scopeR' });
  assert.equal(recCap.granted, false);
  assert.equal(recCap.reason, 'capacity_limit');
  assert.equal(recCap.retryAfterMs, 10_000);

  // Non-critical scope_limit when scope already holds maxPerScope non-critical leases.
  const scopeCoord = createResourceCoordinator({ now: () => clock, getMemoryInfo: () => mem, maxLeases: 10, maxPerScope: 2 });
  assert.equal(scopeCoord.acquire({ kind: 'recovery', callerScope: 's1' }).granted, true);
  clock += 2_000;
  assert.equal(scopeCoord.acquire({ kind: 'recovery', callerScope: 's1' }).granted, true);
  clock += 2_000;
  const scLim = scopeCoord.acquire({ kind: 'heavy', callerScope: 's1' });
  assert.equal(scLim.granted, false);
  assert.equal(scLim.reason, 'scope_limit');
  assert.equal(scLim.retryAfterMs, 10_000);

  // Pressure hints take precedence over scope_limit so saturated scopes get the longer backoff.
  let pressureMem = { free: 2.0 * GIB, total: 32 * GIB };
  const pressScopeCoord = createResourceCoordinator({
    now: () => clock,
    getMemoryInfo: () => pressureMem,
    maxLeases: 10,
    maxPerScope: 1,
  });
  // First fill the scope under normal pressure.
  pressureMem = { free: 16 * GIB, total: 32 * GIB };
  assert.equal(pressScopeCoord.acquire({ kind: 'recovery', callerScope: 'sat' }).granted, true);
  pressureMem = { free: 2.0 * GIB, total: 32 * GIB };
  const heavyUnderConstrained = pressScopeCoord.acquire({ kind: 'heavy', callerScope: 'sat' });
  assert.equal(heavyUnderConstrained.granted, false);
  assert.equal(heavyUnderConstrained.reason, 'host_memory_constrained');
  assert.equal(heavyUnderConstrained.retryAfterMs, 30_000);
  pressureMem = { free: 1.0 * GIB, total: 32 * GIB };
  const recUnderSevere = pressScopeCoord.acquire({ kind: 'recovery', callerScope: 'sat' });
  assert.equal(recUnderSevere.granted, false);
  assert.equal(recUnderSevere.reason, 'host_memory_severe');
  assert.equal(recUnderSevere.retryAfterMs, 15_000);
  const heavyUnderSevere = pressScopeCoord.acquire({ kind: 'heavy', callerScope: 'sat' });
  assert.equal(heavyUnderSevere.granted, false);
  assert.equal(heavyUnderSevere.reason, 'host_memory_severe');
  assert.equal(heavyUnderSevere.retryAfterMs, 30_000);

  // getMemoryInfo() throwing fails safe to 'normal'.
  shouldThrow = true;
  const thrown = coord.refreshPressure();
  assert.deepEqual(thrown, { pressureLevel: 'normal', memoryConstrained: false });
  const summary = coord.getSummary();
  assert.equal('free' in summary || 'total' in summary || 'leaseId' in summary, false);
});

test('local bridge exposes pressure and resource-lease only to authenticated extensions with size and origin guards', async t => {
  const root = await makeTempRoot(t);
  const dataDir = path.join(root, 'data');
  let clock = 2_000_000;
  let mem = { free: 2.0 * GIB, total: 32 * GIB };
  const bridge = createStreamableHttpBridge({
    dataDir,
    profileDir: path.join(root, 'profiles'),
    tunnelMode: 'local',
    port: 0,
    now: () => clock,
    getMemoryInfo: () => mem,
  });
  t.after(async () => {
    await bridge.stop();
  });
  const { port } = await bridge.start();
  const base = `http://127.0.0.1:${port}`;
  const originA = `chrome-extension://${DEV_EXTENSION_ID}`;
  const originB = `chrome-extension://${CWS_EXTENSION_ID}`;

  // Unauthenticated /ext/status and /ext/resource-lease leak zero pressure/lease fields.
  const deniedStatus = await fetch(`${base}/ext/status`, { method: 'POST', headers: { Origin: originA } });
  assert.ok([401, 403].includes(deniedStatus.status));
  const deniedStatusBody = await deniedStatus.json();
  assert.equal('memoryConstrained' in deniedStatusBody, false);
  assert.equal('pressureLevel' in deniedStatusBody, false);
  assert.equal('schedulerSummary' in deniedStatusBody, false);

  const deniedLease = await fetch(`${base}/ext/resource-lease`, {
    method: 'POST',
    headers: { Origin: originA, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'status' }),
  });
  assert.ok([401, 403].includes(deniedLease.status));
  const deniedLeaseBody = await deniedLease.json();
  assert.equal('pressureLevel' in deniedLeaseBody || 'memoryConstrained' in deniedLeaseBody || 'granted' in deniedLeaseBody, false);

  const tokenA = await pairOrigin(base, dataDir, originA, clock, 'pressure-test-synthetic-code-a');
  const tokenB = await pairOrigin(base, dataDir, originB, clock, 'pressure-test-synthetic-code-b');

  // Authenticated /ext/status returns pressureLevel + memoryConstrained + schedulerSummary without OS sizes.
  const statusRes = await fetch(`${base}/ext/status`, {
    method: 'POST',
    headers: { Origin: originA, 'X-Agent-Continue-Ext-Token': tokenA },
  });
  assert.equal(statusRes.status, 200);
  const statusBody = await statusRes.json();
  assert.equal(statusBody.memoryConstrained, true);
  assert.equal(statusBody.pressureLevel, 'constrained');
  assert.equal(statusBody.schedulerSummary.pressureLevel, 'constrained');
  assert.equal('osFreeMb' in statusBody || 'osTotalMb' in statusBody, false);

  // Oversize body on POST /ext/resource-lease returns 413 with Connection: close.
  const tooLarge = JSON.stringify({ action: 'acquire', kind: 'recovery', reason: 'x'.repeat(2200) });
  const res413 = await rawPostJson(
    port,
    '/ext/resource-lease',
    { Origin: originA, 'X-Agent-Continue-Ext-Token': tokenA },
    tooLarge,
  );
  assert.equal(res413.status, 413);
  assert.match(String(res413.headers.connection || ''), /close/i);
  assert.deepEqual(JSON.parse(res413.text), { ok: false, error: 'payload_too_large' });

  // Acquire as originA, deny release from originB, succeed release from originA.
  const leaseRes = await fetch(`${base}/ext/resource-lease`, {
    method: 'POST',
    headers: { Origin: originA, 'X-Agent-Continue-Ext-Token': tokenA, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'acquire', kind: 'recovery', reason: 'tab_recover', ttlMs: 15_000 }),
  });
  assert.equal(leaseRes.status, 200);
  assert.match(leaseRes.headers.get('cache-control') || '', /no-store/i);
  const leaseBody = await leaseRes.json();
  assert.equal(leaseBody.granted, true);
  assert.equal(typeof leaseBody.leaseId, 'string');

  const crossRel = await fetch(`${base}/ext/resource-lease`, {
    method: 'POST',
    headers: { Origin: originB, 'X-Agent-Continue-Ext-Token': tokenB, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'release', leaseId: leaseBody.leaseId }),
  });
  assert.equal(crossRel.status, 200);
  assert.equal((await crossRel.json()).released, false);

  const ownRel = await fetch(`${base}/ext/resource-lease`, {
    method: 'POST',
    headers: { Origin: originA, 'X-Agent-Continue-Ext-Token': tokenA, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'release', leaseId: leaseBody.leaseId }),
  });
  assert.equal(ownRel.status, 200);
  const ownRelBody = await ownRel.json();
  assert.equal(ownRelBody.released, true);
  assert.equal(ownRelBody.summary.active.recovery, 0);

  // /api/status includes scheduler summary.
  const localToken = (await fs.readFile(path.join(dataDir, 'local-control-token.txt'), 'utf8')).trim();
  const apiStatus = await fetch(`${base}/api/status`, {
    headers: { 'x-bridge-local-token': localToken },
  });
  assert.equal(apiStatus.status, 200);
  const apiStatusBody = await apiStatus.json();
  assert.equal(apiStatusBody.scheduler.pressureLevel, 'constrained');
  assert.equal(apiStatusBody.scheduler.grantedCount, 1);

  // Flip to severe and confirm status action reflects it.
  mem = { free: 1.0 * GIB, total: 32 * GIB };
  const leaseStatus = await fetch(`${base}/ext/resource-lease`, {
    method: 'POST',
    headers: { Origin: originA, 'X-Agent-Continue-Ext-Token': tokenA, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'status' }),
  });
  assert.equal(leaseStatus.status, 200);
  const leaseStatusBody = await leaseStatus.json();
  assert.equal(leaseStatusBody.pressureLevel, 'severe');
  assert.equal(leaseStatusBody.summary.pressureLevel, 'severe');
});

test('/api/logs merges disk audit.jsonl with memory, dedups preferring disk, preserves distinct timestamps, sorts transitively, and isolates scheduler from /ext/logs', async t => {
  const root = await makeTempRoot(t, 'ac-logs-');
  const dataDir = path.join(root, 'data');
  const auditPath = path.join(dataDir, 'audit.jsonl');
  await fs.mkdir(dataDir, { recursive: true });

  const fixedNow = Date.parse('2026-12-26T07:05:00.000Z');
  const bridge = createStreamableHttpBridge({
    dataDir,
    profileDir: path.join(root, 'profiles'),
    tunnelMode: 'local',
    port: 0,
    now: () => fixedNow,
  });
  t.after(async () => {
    await bridge.stop();
  });
  const { port } = await bridge.start();
  const base = `http://127.0.0.1:${port}`;
  const origin = `chrome-extension://${DEV_EXTENSION_ID}`;
  const extToken = await pairOrigin(base, dataDir, origin, fixedNow, 'logs-merge-synthetic-pair-code');
  const localToken = (await fs.readFile(path.join(dataDir, 'local-control-token.txt'), 'utf8')).trim();

  // Create one in-memory + disk audit entry via /ext/reveal-secrets.
  const rev = await fetch(`${base}/ext/reveal-secrets`, {
    method: 'POST',
    headers: { Origin: origin, 'X-Agent-Continue-Ext-Token': extToken },
  });
  assert.equal(rev.status, 200);

  // Clone the written audit entry adding a disk-only marker so we prove disk row wins on identical dedup key.
  const existingLines = (await fs.readFile(auditPath, 'utf8')).trim().split(/\r?\n/);
  assert.equal(existingLines.length, 1);
  const diskCopy = { ...JSON.parse(existingLines[0]), sourceProof: 'disk' };
  const extraRows = [
    diskCopy,
    { at: '2026-12-26T07:00:00.000Z', principal: 'openai', tool: 'disk_only_read', outcome: 'ok', durationMs: 12, summary: 'file' },
    { at: '2026-12-26T07:01:00.000Z', principal: 'openai', tool: 'same_call', outcome: 'ok', durationMs: 5, summary: 'x' },
    { at: '2026-12-26T07:01:01.000Z', principal: 'openai', tool: 'same_call', outcome: 'ok', durationMs: 5, summary: 'x' },
    { at: 'aaa-not-a-date', principal: 'openai', tool: 'invalid_ts_a', outcome: 'ok', durationMs: 1, summary: '' },
    { at: 'zzz-not-a-date', principal: 'openai', tool: 'invalid_ts_z', outcome: 'ok', durationMs: 1, summary: '' },
  ];
  await fs.writeFile(auditPath, extraRows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  const apiLogsRes = await fetch(`${base}/api/logs?limit=50`, {
    headers: { 'x-bridge-local-token': localToken },
  });
  assert.equal(apiLogsRes.status, 200);
  const apiLogs = await apiLogsRes.json();
  assert.equal(apiLogs.summary.auditTotal, 6);
  assert.ok(apiLogs.scheduler && typeof apiLogs.scheduler.pressureLevel === 'string');

  // Verify newest-first finite ordering followed by non-finite descending string order.
  assert.deepEqual(apiLogs.audit.map(r => r.at), [
    '2026-12-26T07:05:00.000Z',
    '2026-12-26T07:01:01.000Z',
    '2026-12-26T07:01:00.000Z',
    '2026-12-26T07:00:00.000Z',
    'zzz-not-a-date',
    'aaa-not-a-date',
  ]);
  assert.equal(apiLogs.audit[0].sourceProof, 'disk');

  // /ext/logs must NOT include scheduler field.
  const extLogsRes = await fetch(`${base}/ext/logs?limit=50`, {
    method: 'GET',
    headers: { Origin: origin, 'X-Agent-Continue-Ext-Token': extToken },
  });
  assert.equal(extLogsRes.status, 200);
  const extLogs = await extLogsRes.json();
  assert.equal('scheduler' in extLogs, false);
  assert.equal(extLogs.summary.auditTotal, 6);

  // Cache invalidates cleanly when audit.jsonl grows or audit.previous.jsonl changes.
  await fs.appendFile(
    auditPath,
    JSON.stringify({ at: '2026-12-26T07:02:00.000Z', principal: 'openai', tool: 'appended_after_cache', outcome: 'ok', durationMs: 3, summary: 'y' }) + '\n',
    'utf8',
  );
  const apiLogsAfterAppend = await (await fetch(`${base}/api/logs?limit=50`, {
    headers: { 'x-bridge-local-token': localToken },
  })).json();
  assert.equal(apiLogsAfterAppend.summary.auditTotal, 7);
  assert.ok(apiLogsAfterAppend.audit.some(r => r.tool === 'appended_after_cache'));

  const rotatedPath = path.join(dataDir, 'audit.previous.jsonl');
  await fs.writeFile(
    rotatedPath,
    JSON.stringify({ at: '2026-12-26T06:59:00.000Z', principal: 'openai', tool: 'from_rotated_file', outcome: 'ok', durationMs: 4, summary: 'r' }) + '\n',
    'utf8',
  );
  const apiLogsAfterRotate = await (await fetch(`${base}/api/logs?limit=50`, {
    headers: { 'x-bridge-local-token': localToken },
  })).json();
  assert.equal(apiLogsAfterRotate.summary.auditTotal, 8);
  assert.ok(apiLogsAfterRotate.audit.some(r => r.tool === 'from_rotated_file'));
});

test('workspaceReadOnly blocks plan/apply with 403 on both /ext/browser-policy and /api/browser-policy while keeping GET and rollback allowed', async t => {
  const root = await makeTempRoot(t, 'ac-ro-');
  const dataDir = path.join(root, 'data');
  const wsDir = path.join(root, 'workspace');
  await fs.mkdir(wsDir, { recursive: true });

  const calls = { status: 0, plan: 0, apply: 0, rollback: 0 };
  const stubGovernor = {
    async getStatus() { calls.status += 1; return { ok: true, supported: false, reason: 'stub' }; },
    async plan() { calls.plan += 1; return { ok: true, planToken: 'tok' }; },
    async apply() { calls.apply += 1; return { ok: true }; },
    async rollback() { calls.rollback += 1; return { ok: true, rolledBack: true }; },
  };

  const bridge = createStreamableHttpBridge({
    dataDir,
    profileDir: path.join(root, 'profiles'),
    tunnelMode: 'local',
    port: 0,
    fullAccess: false,
    workspaceReadOnly: true,
    protectSensitivePaths: true,
    workspaceRoots: [wsDir],
    browserPolicyGovernor: stubGovernor,
  });
  t.after(async () => {
    await bridge.stop();
  });
  const { port } = await bridge.start();
  const base = `http://127.0.0.1:${port}`;
  const origin = `chrome-extension://${DEV_EXTENSION_ID}`;
  const extToken = await pairOrigin(base, dataDir, origin, Date.now(), 'readonly-policy-synthetic-code');
  const localToken = (await fs.readFile(path.join(dataDir, 'local-control-token.txt'), 'utf8')).trim();

  const targets = [
    { prefix: '/ext/browser-policy', headers: { Origin: origin, 'X-Agent-Continue-Ext-Token': extToken } },
    { prefix: '/api/browser-policy', headers: { 'x-bridge-local-token': localToken } },
  ];

  for (const { prefix, headers } of targets) {
    const getRes = await fetch(`${base}${prefix}`, { method: 'GET', headers });
    assert.equal(getRes.status, 200);

    const planRes = await fetch(`${base}${prefix}/plan`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset: 'balanced' }),
    });
    assert.equal(planRes.status, 403);
    assert.deepEqual(await planRes.json(), { ok: false, error: 'workspace_read_only' });

    const applyRes = await fetch(`${base}${prefix}/apply`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true, planToken: 'tok' }),
    });
    assert.equal(applyRes.status, 403);
    assert.deepEqual(await applyRes.json(), { ok: false, error: 'workspace_read_only' });

    const rbRes = await fetch(`${base}${prefix}/rollback`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(rbRes.status, 200);
    assert.equal((await rbRes.json()).ok, true);
  }

  assert.equal(calls.status, 2);
  assert.equal(calls.plan, 0);
  assert.equal(calls.apply, 0);
  assert.equal(calls.rollback, 2);
});
