import fs from 'node:fs';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  analyzeTunnelProcessEntries,
  controlPollRetrying,
  discoverOfficialProfiles,
  inspectOfficialProfile,
  inspectRunningTunnelProcesses,
  probeTunnelLoopbackHealth,
  readBridgePausedFailClosed,
  reconcileTunnelProcesses,
  resolveHealthUrlCandidates,
  resolveProfileDir,
} from './one-click-engine.mjs';
import { sanitizeAuditString } from './mcp-security.mjs';

const QUICK_TUNNEL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;

function firstExisting(candidates) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch { /* ignore */ }
  }
  return null;
}

function whichBinary(name, env = process.env, platform = process.platform) {
  const cmd = platform === 'win32' ? 'where.exe' : 'which';
  try {
    const r = spawnSync(cmd, [name], { encoding: 'utf8', windowsHide: true, timeout: 5000, env });
    if (r.status === 0 && r.stdout) {
      const first = r.stdout.split(/\r?\n/).map(s => s.trim()).find(Boolean);
      if (first && fs.existsSync(first)) return first;
    }
  } catch { /* ignore */ }
  return null;
}

export function detectAvailableTransports(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const programFiles = env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const localAppData = env.LOCALAPPDATA || '';

  const tailscale = firstExisting([
    options.tailscalePath,
    platform === 'win32' ? path.join(programFiles, 'Tailscale', 'tailscale.exe') : null,
    platform === 'win32' ? path.join(programFilesX86, 'Tailscale', 'tailscale.exe') : null,
    whichBinary(platform === 'win32' ? 'tailscale.exe' : 'tailscale', env, platform),
  ]);

  const cloudflared = firstExisting([
    options.cloudflaredPath,
    platform === 'win32' ? path.join(programFiles, 'cloudflared', 'cloudflared.exe') : null,
    platform === 'win32' ? path.join(programFilesX86, 'cloudflared', 'cloudflared.exe') : null,
    platform === 'win32' ? 'C:\\Cloudflare\\cloudflared.exe' : null,
    localAppData ? path.join(localAppData, 'AgentContinueBridge', 'bin', 'cloudflared.exe') : null,
    whichBinary(platform === 'win32' ? 'cloudflared.exe' : 'cloudflared', env, platform),
  ]);

  let runtimeRecordedClient = null;
  if (localAppData) {
    try {
      const rt = JSON.parse(fs.readFileSync(path.join(localAppData, 'AgentContinue', 'official-runtime.json'), 'utf8'));
      if (typeof rt?.clientPath === 'string' && rt.clientPath) runtimeRecordedClient = rt.clientPath;
    } catch { /* ignore */ }
  }

  const tunnelClient = firstExisting([
    options.tunnelClientPath,
    env.AGENT_CONTINUE_TUNNEL_CLIENT,
    localAppData ? path.join(localAppData, 'AgentContinueBridge', 'bin', 'tunnel-client.exe') : null,
    localAppData ? path.join(localAppData, 'AgentContinueBridge', 'bin', 'tunnel-client-0.0.22.exe') : null,
    localAppData ? path.join(localAppData, 'AgentContinue', 'client', 'tunnel-client-runtime.exe') : null,
    runtimeRecordedClient,
    whichBinary(platform === 'win32' ? 'tunnel-client.exe' : 'tunnel-client', env, platform),
  ]);

  return {
    tailscale: { available: Boolean(tailscale), path: tailscale },
    cloudflared: { available: Boolean(cloudflared), path: cloudflared },
    openai: { available: Boolean(tunnelClient), path: tunnelClient },
  };
}

export function parseTailscaleDnsName(statusJsonText) {
  try {
    const parsed = JSON.parse(statusJsonText);
    const raw = parsed?.Self?.DNSName || '';
    const cleaned = String(raw).trim().replace(/\.+$/, '');
    if (cleaned && /^[a-z0-9.-]+$/i.test(cleaned)) return cleaned;
  } catch { /* ignore */ }
  return null;
}

export function parseQuickTunnelUrl(chunkText) {
  const match = QUICK_TUNNEL_RE.exec(String(chunkText || ''));
  return match ? match[0].toLowerCase() : null;
}

export function observeStdioActivity(id, parent) {
  if (process.platform !== 'win32' || !/^[a-f0-9]{32}$/.test(id ?? '') ||
      !Number.isSafeInteger(parent) || parent < 1) return Promise.resolve(null);
  return new Promise(resolve => {
    const socket = net.createConnection('\\\\.\\pipe\\ac-stdio-' + id);
    const timeout = setTimeout(() => finish(null), 500);
    let data = '';
    function finish(result) {
      clearTimeout(timeout);
      socket.destroy();
      resolve(result);
    }
    socket.on('error', () => finish(null));
    socket.on('data', chunk => {
      if (data.length + chunk.length > 128) return finish(null);
      data += chunk.toString('utf8');
    });
    socket.on('end', () => {
      try {
        const snapshot = JSON.parse(data);
        if (snapshot.parent === parent && typeof snapshot.idle === 'boolean') {
          return finish(snapshot.idle ? 'idle' : 'busy');
        }
      } catch { /* incomplete snapshot */ }
      finish(null);
    });
  });
}

export async function startTunnelSupervisor(options = {}) {
  const mode = options.mode ?? 'local';
  const port = options.port;
  const onUpdate = typeof options.onUpdate === 'function' ? options.onUpdate : () => {};
  const detected = options.detected ?? detectAvailableTransports(options);
  const runSpawn = options.spawn ?? spawn;
  const runSpawnSync = options.spawnSync ?? spawnSync;
  const dataDir = options.dataDir || null;
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {};
  const checkPaused = () => Boolean(options.paused === true)
    || Boolean(typeof options.isPaused === 'function' && options.isPaused())
    || (dataDir ? readBridgePausedFailClosed(dataDir) : false);
  let child = null;
  let stopped = false;

  function createPausedStandbyHandle(standbyMode, baseUrl = `http://127.0.0.1:${port}`) {
    const info = {
      mode: standbyMode,
      baseUrl,
      detail: 'Tunnel paused by Kill Switch; click Resume to start.',
    };
    onUpdate(info);
    return {
      info,
      getHealth: () => ({
        ready: false,
        reachable: false,
        mcpState: 'not_observed',
        healthy: false,
        paused: checkPaused(),
        managed: false,
        restarts: 0,
        profile: options.openaiProfile || null,
        checkedAt: Date.now(),
      }),
      getFleetStatus: () => ({ totalProfiles: 0, healthyProfiles: 0, managedChildren: 0, profiles: [] }),
      stopManagedOnlyForPause() {},
      async stop() { stopped = true; },
    };
  }

  if (mode === 'local' || !mode) {
    const info = { mode: 'local', baseUrl: `http://127.0.0.1:${port}`, detail: 'Loopback only (use Tailscale Funnel, Cloudflare Tunnel, or OpenAI tunnel-client for remote ChatGPT/Dot access).' };
    onUpdate(info);
    return {
      info,
      getHealth: () => ({ ready: true, reachable: true, mcpState: 'not_applicable', healthy: true, managed: false, restarts: 0, profile: null, checkedAt: Date.now() }),
      getFleetStatus: () => ({ totalProfiles: 0, healthyProfiles: 0, managedChildren: 0, profiles: [] }),
      stopManagedOnlyForPause() {},
      async stop() { stopped = true; },
    };
  }

  if (mode === 'tailscale') {
    if (checkPaused()) {
      return createPausedStandbyHandle('tailscale');
    }
    const exe = detected.tailscale?.path;
    if (!exe) {
      throw new Error('tailscale_not_installed: Install Tailscale (winget install Tailscale.Tailscale) and sign in.');
    }
    const statusRes = runSpawnSync(exe, ['status', '--json'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
    const dnsName = statusRes.status === 0 ? parseTailscaleDnsName(statusRes.stdout) : null;
    if (!dnsName) {
      throw new Error('tailscale_not_signed_in: Sign in to Tailscale and ensure the Tailscale Windows Service is running.');
    }
    const funnelRes = runSpawnSync(exe, ['funnel', '--bg', `http://127.0.0.1:${port}`], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    if (funnelRes.status !== 0) {
      throw new Error(`tailscale_funnel_failed: ${sanitizeAuditString((funnelRes.stderr || funnelRes.stdout || '').trim(), 240)}`);
    }
    const baseUrl = `https://${dnsName}`;
    const info = { mode: 'tailscale', baseUrl, detail: 'Tailscale Funnel (native Windows Service, persists across reboots)' };
    onUpdate(info);
    return {
      info,
      getHealth: () => ({ ready: true, reachable: true, mcpState: 'not_applicable', healthy: true, managed: false, restarts: 0, profile: null, checkedAt: Date.now() }),
      getFleetStatus: () => ({ totalProfiles: 0, healthyProfiles: 0, managedChildren: 0, profiles: [] }),
      stopManagedOnlyForPause() {},
      async stop() {
        stopped = true;
        // Intentionally leave tailscale funnel --bg configured so reboot recovery remains active unless explicitly reset.
      },
    };
  }

  if (mode === 'cloudflare') {
    if (checkPaused()) {
      return createPausedStandbyHandle('cloudflare');
    }
    const exe = detected.cloudflared?.path;
    if (!exe) {
      throw new Error('cloudflared_not_installed: Install Cloudflare Tunnel (winget install Cloudflare.cloudflared).');
    }
    const token = options.cloudflareToken || process.env.CLOUDFLARED_TOKEN || '';
    const configuredPublicUrl = typeof options.publicBaseUrl === 'string' && options.publicBaseUrl.startsWith('https://')
      ? options.publicBaseUrl.replace(/\/+$/, '')
      : '';
    if (token) {
      child = runSpawn(exe, ['tunnel', '--no-autoupdate', 'run', '--token', token], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const info = {
        mode: 'cloudflare',
        baseUrl: configuredPublicUrl || `http://127.0.0.1:${port}`,
        detail: configuredPublicUrl ? 'Cloudflare Named Tunnel (active)' : 'Cloudflare Named Tunnel running (set --public-url https://your-domain to lock OAuth issuer)',
      };
      onUpdate(info);
      return {
        info,
        getHealth: () => ({ ready: Boolean(child && !stopped), reachable: true, mcpState: 'not_applicable', healthy: Boolean(child && !stopped), managed: Boolean(child), restarts: 0, profile: null, checkedAt: Date.now() }),
        getFleetStatus: () => ({ totalProfiles: 0, healthyProfiles: 0, managedChildren: child ? 1 : 0, profiles: [] }),
        stopManagedOnlyForPause() { try { child?.kill(); } catch { /* ignore */ } child = null; },
        async stop() {
          stopped = true;
          try { child?.kill(); } catch { /* ignore */ }
        },
      };
    }

    // Zero-account Quick Tunnel mode for immediate testing
    child = runSpawn(exe, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const baseUrl = await new Promise((resolve, reject) => {
      let resolved = false;
      const timer = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          reject(new Error('cloudflared_quick_tunnel_timeout'));
        }
      }, options.quickTunnelTimeoutMs ?? 20000);
      const inspect = chunk => {
        const found = parseQuickTunnelUrl(chunk.toString('utf8'));
        if (found && !resolved) {
          resolved = true;
          clearTimeout(timer);
          resolve(found);
        }
      };
      child.stdout?.on('data', inspect);
      child.stderr?.on('data', inspect);
      child.once('exit', code => {
        if (!resolved) {
          resolved = true;
          clearTimeout(timer);
          reject(new Error(`cloudflared_exited:${code}`));
        }
      });
    });
    const info = { mode: 'cloudflare-quick', baseUrl, detail: 'Cloudflare Quick Tunnel (ephemeral URL; use Named Tunnel or Tailscale Funnel for permanent URL)' };
    onUpdate(info);
    return {
      info,
      getHealth: () => ({ ready: Boolean(child && !stopped), reachable: true, mcpState: 'not_applicable', healthy: Boolean(child && !stopped), managed: Boolean(child), restarts: 0, profile: null, checkedAt: Date.now() }),
      getFleetStatus: () => ({ totalProfiles: 0, healthyProfiles: 0, managedChildren: child ? 1 : 0, profiles: [] }),
      stopManagedOnlyForPause() { try { child?.kill(); } catch { /* ignore */ } child = null; },
      async stop() {
        stopped = true;
        try { child?.kill(); } catch { /* ignore */ }
      },
    };
  }

  if (mode === 'openai') {
    const fetchImpl = options.fetch ?? globalThis.fetch;
    const profile = options.openaiProfile || 'private-research';
    const env = options.env ?? process.env;
    const platform = options.platform ?? process.platform;
    const profileDir = options.profileDir || resolveProfileDir(env, platform);
    const policyFilePath = options.policyFilePath || (dataDir ? path.join(dataDir, 'bridge-policy.json') : null);
    const auditLogPath = options.auditLogPath || (dataDir ? path.join(dataDir, 'audit.jsonl') : null);
    let activeExe = options.tunnelClientPath || detected.openai?.path || null;

    const slots = new Map();
    let healthTimer = null;
    const initialBackoffMs = options.initialBackoffMs ?? 3000;
    const maxBackoffMs = options.maxBackoffMs ?? 30000;
    const canTerminateProcs = typeof options.killProcess === 'function'
      || (options.allowProcessTerminate !== false && typeof options.inspectProcesses !== 'function' && typeof options.spawnSync !== 'function');

    function normPathKey(p) {
      if (!p) return '';
      const resolved = path.resolve(p);
      return platform === 'win32' ? resolved.toLowerCase() : resolved;
    }

    function createEmptySlot(alias, meta = {}) {
      return {
        alias,
        tunnelId: meta.tunnelId || null,
        valid: Boolean(meta.valid),
        paused: Boolean(meta.paused),
        profileHold: meta.profileHold ?? null,
        hasFullMcp: Boolean(meta.hasFullMcp),
        initGateEnabled: Boolean(meta.initGateEnabled),
        isPrimary: alias === profile,
        healthUrlCandidates: meta.healthUrlCandidates || resolveHealthUrlCandidates(alias, meta.healthUrlFile || null, { env, platform }),
        child: null,
        restartTimer: null,
        backoffMs: initialBackoffMs,
        consecutiveFailures: 0,
        restarts: 0,
        ready: false,
        reachable: false,
        mcpState: 'not_observed',
        healthy: false,
        managed: false,
        lastAnnouncedHealthy: null,
        checkedAt: null,
        busy: false,
        processCount: 0,
        sameAliasProcessCount: 0,
        ambiguous: false,
      };
    }

    function refreshFleetRegistry() {
      const discovered = discoverOfficialProfiles({ profileDir, env, platform });
      const byAlias = new Map(discovered.map(p => [p.alias, p]));
      if (!slots.has(profile)) {
        const primaryMeta = byAlias.get(profile) || inspectOfficialProfile({ profile, profileDir, env, platform });
        slots.set(profile, createEmptySlot(profile, primaryMeta));
      } else {
        const pMeta = byAlias.get(profile) || inspectOfficialProfile({ profile, profileDir, env, platform });
        const primarySlot = slots.get(profile);
        primarySlot.tunnelId = pMeta.tunnelId || null;
        primarySlot.valid = Boolean(pMeta.valid);
        primarySlot.paused = Boolean(pMeta.paused);
        primarySlot.profileHold = pMeta.profileHold ?? null;
        primarySlot.hasFullMcp = Boolean(pMeta.hasFullMcp);
        primarySlot.initGateEnabled = Boolean(pMeta.initGateEnabled);
        primarySlot.healthUrlCandidates = pMeta.healthUrlCandidates || primarySlot.healthUrlCandidates;
      }
      for (const p of discovered) {
        if (!slots.has(p.alias)) {
          slots.set(p.alias, createEmptySlot(p.alias, p));
        } else {
          const s = slots.get(p.alias);
          s.tunnelId = p.tunnelId || null;
          s.valid = Boolean(p.valid);
          s.paused = Boolean(p.paused);
          s.profileHold = p.profileHold ?? null;
          s.hasFullMcp = Boolean(p.hasFullMcp);
          s.initGateEnabled = Boolean(p.initGateEnabled);
          s.healthUrlCandidates = p.healthUrlCandidates || s.healthUrlCandidates;
        }
      }
    }

    function emitPrimaryState(detail, extra = {}) {
      const cleanDetail = sanitizeAuditString(detail, 240);
      onUpdate({
        mode: 'openai',
        baseUrl: `http://127.0.0.1:${port}`,
        detail: cleanDetail,
        profile,
        restarts: slots.get(profile)?.restarts || 0,
        ...extra,
      });
    }

    function canAutoSuperviseSlot(slot) {
      if (stopped || checkPaused() || slot.paused) return false;
      if (!activeExe || !fs.existsSync(path.join(profileDir, `${slot.alias}.yaml`))) return false;
      if (slot.isPrimary) return true;
      if (!slot.valid || !slot.hasFullMcp || !slot.tunnelId) return false;
      // Ensure distinct tunnel_id & health_url_file from higher-priority/primary active slots
      const seenTunnels = new Set();
      const seenUrls = new Set();
      for (const other of slots.values()) {
        if (other.alias === slot.alias) continue;
        if (other.isPrimary || other.healthy || other.child) {
          if (other.tunnelId) seenTunnels.add(other.tunnelId);
          for (const u of other.healthUrlCandidates || []) {
            seenUrls.add(normPathKey(u));
          }
        }
      }
      if (seenTunnels.has(slot.tunnelId)) return false;
      if (slot.healthUrlCandidates?.[0] && seenUrls.has(normPathKey(slot.healthUrlCandidates[0]))) return false;
      return true;
    }

    function updateSlotProcessTelemetry(slot, runningProcs) {
      const analysis = analyzeTunnelProcessEntries(runningProcs, slot.alias);
      slot.processScope = analysis.processScope;
      if (runningProcs?.ok) {
        slot.processCount = analysis.totalCount;
        slot.sameAliasProcessCount = analysis.sameAliasCount;
        slot.ambiguous = analysis.ambiguous;
      } else if (slot.child) {
        slot.processCount = Math.max(slot.processCount || 0, 1);
        slot.sameAliasProcessCount = Math.max(slot.sameAliasProcessCount || 0, 1);
      }
      return analysis;
    }

    function reconcileSlotProcesses(slot, runningProcs, { healthReady = false, terminateHung = false } = {}) {
      const protectedPids = [];
      for (const other of slots.values()) {
        if (other.alias !== slot.alias && other.child?.pid) protectedPids.push(other.child.pid);
      }
      const res = reconcileTunnelProcesses({
        entries: runningProcs?.entries,
        ok: Boolean(runningProcs?.ok),
        profile: slot.alias,
        healthReady,
        managedPid: slot.child?.pid ?? null,
        allowTerminate: canTerminateProcs,
        terminateHung,
        killProcess: options.killProcess,
        protectedPids,
        onEvent,
        spawnSync: runSpawnSync,
        env,
        platform,
      });
      if (slot.child?.pid && res.killedPids.includes(slot.child.pid)) {
        slot.child = null;
        slot.managed = false;
      }
      const nextProcs = runningProcs?.ok
        ? { ok: true, entries: res.remainingEntries }
        : runningProcs;
      updateSlotProcessTelemetry(slot, nextProcs);
      return { reconcile: res, procs: nextProcs };
    }

    function spawnSlotChild(slot, runningProcs) {
      if (!canAutoSuperviseSlot(slot) || slot.child) return;
      if (runningProcs?.ok && runningProcs.entries.some(e => e.alias === slot.alias)) {
        slot.managed = false;
        return;
      }
      slot.activityId = randomBytes(16).toString('hex');
      const spawnEnv = {
        ...env,
        AC_STDIO_OBSERVATION_ID: slot.activityId,
        ...(policyFilePath ? { AC_BRIDGE_POLICY_FILE: policyFilePath } : {}),
        ...(auditLogPath ? { AC_BRIDGE_AUDIT_LOG: auditLogPath } : {}),
      };
      let proc;
      try {
        proc = runSpawn(activeExe, ['run', '--profile-dir', profileDir, '--profile', slot.alias, '--log.file', ''], {
          // No consumer for raw client logs: an unread pipe can block the poller.
          stdio: 'ignore',
          windowsHide: true,
          env: spawnEnv,
        });
      } catch {
        scheduleReconnect(slot, null, true);
        return;
      }
      slot.child = proc;
      proc.once('exit', code => {
        if (slot.child === proc) scheduleReconnect(slot, code, false);
      });
      proc.on('error', () => {
        // A failed launch may never emit exit. Errors after launch do not prove death.
        if (slot.child === proc && !proc.pid) scheduleReconnect(slot, null, true);
      });
      slot.managed = true;
      slot.healthy = slot.ready = slot.reachable = false;
      slot.mcpState = 'not_observed';
      slot.mcpObservation = null;
      if (slot.isPrimary) {
        emitPrimaryState(`OpenAI tunnel starting (profile: ${slot.alias}); awaiting health check.`, { healthy: false });
      }
      onEvent({
        level: 'info',
        category: slot.isPrimary ? 'tunnel' : 'fleet',
        code: slot.isPrimary ? 'tunnel_started' : 'fleet_tunnel_started',
        message: `Supervised OpenAI tunnel started for profile '${slot.alias}'.`,
      });
    }

    function scheduleReconnect(slot, code, launchFailed) {
        slot.child = null;
        slot.healthy = slot.ready = slot.reachable = slot.managed = false;
        slot.lastAnnouncedHealthy = null;
        slot.mcpState = 'not_observed';
        slot.mcpObservation = null;
        if (stopped || checkPaused() || slot.paused) {
          return;
        }
        slot.restarts += 1;
        const delay = slot.backoffMs;
        slot.backoffMs = Math.min(maxBackoffMs, Math.round(slot.backoffMs * 1.8));
        if (slot.isPrimary) {
          const reason = launchFailed ? 'failed to launch' : `exited (code ${code})`;
          emitPrimaryState(`OpenAI tunnel-client ${reason}; auto-reconnecting in ${Math.round(delay / 1000)}s (attempt #${slot.restarts}).`, { healthy: false });
        }
        onEvent({
          level: 'warn',
          category: slot.isPrimary ? 'tunnel' : 'fleet',
          code: launchFailed ? 'tunnel_spawn_failed' : 'tunnel_exited',
          message: launchFailed ? 'Tunnel launch failed; retry scheduled.' :
            `Tunnel '${slot.alias}' exited (code ${code}); scheduling reconnect in ${Math.round(delay / 1000)}s.`,
        });
        if (slot.restartTimer) clearTimeout(slot.restartTimer);
        slot.restartTimer = setTimeout(async () => {
          slot.restartTimer = null;
          if (stopped || checkPaused() || slot.paused || slot.busy) return;
          slot.busy = true;
          try {
            const h = await probeSlot(slot);
            if (stopped || checkPaused() || slot.paused || (h.ready && (slot.pollOverdue || slot.pollRetrying))) return;
            const procs = inspectRunningTunnelProcesses({ platform, env, inspectProcesses: options.inspectProcesses, spawnSync: runSpawnSync });
            const hasExt = procs.ok && procs.entries.some(e => e.alias === slot.alias);
            if (h.ready || hasExt) {
              slot.ready = h.ready;
              slot.reachable = h.reachable;
              slot.mcpState = h.mcpState;
              slot.mcpObservation = h.mcpObservation ?? null;
              slot.healthy = h.ready;
              slot.managed = Boolean(slot.child);
              slot.backoffMs = initialBackoffMs;
              slot.consecutiveFailures = 0;
              if (slot.isPrimary) {
                emitPrimaryState(`OpenAI Official Secure MCP Tunnel healthy (profile: ${slot.alias}, watchdog monitoring).`, { healthy: h.ready });
              }
              return;
            }
            spawnSlotChild(slot, procs);
          } finally {
            slot.busy = false;
          }
        }, delay);
        slot.restartTimer.unref?.();
    }

    function controlTime(value) {
      return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value)
        ? Date.parse(value) : NaN;
    }

    async function probeSlot(slot) {
      const h = await probeTunnelLoopbackHealth(slot.healthUrlCandidates, fetchImpl);
      if (!h.ready || stopped || checkPaused() || slot.paused) return h;
      // Legacy clients may lack this endpoint. Missing evidence cannot clear a known stall.
      try {
        const res = await fetchImpl(h.healthUrl + '/health/control-plane', {
          signal: AbortSignal.timeout(1500), redirect: 'error',
        });
        const data = res.status === 200 ? await res.json() : null;
        if (stopped || checkPaused() || slot.paused) return h;
        const { current_poll_age_seconds: age, deadline_seconds: deadline } = data?.details ?? {};
        if (data?.schema_version === 1 && data.component === 'control-plane' &&
            data.state === 'polling' && Number.isFinite(age) && age >= 0 &&
            Number.isFinite(deadline) && deadline > 0) {
          if (controlPollRetrying(data)) {
            if (!slot.pollRetrying && !slot.pollOverdue) slot.stallObservedAt = Date.now();
            slot.pollRetrying = true;
          }
          if (age > deadline) {
            if (!slot.pollOverdue) slot.stallObservedAt = Date.now();
            slot.pollOverdue = true;
          } else if (data.status === 'ok') {
            // A retry resets the poll age even when the previous request failed.
            const success = controlTime(data.details.last_success);
            const snapshot = controlTime(data.snapshot_at);
            if ((!slot.pollOverdue && !slot.pollRetrying) || (data.details.consecutive_failures === 0 &&
                success > slot.stallObservedAt && success <= snapshot && snapshot <= Date.now())) {
              slot.pollOverdue = false;
              slot.pollRetrying = false;
              slot.stallObservedAt = null;
            }
          }
        }
      } catch { /* retain previous observation */ }
      // Do not feed a control-plane delay into the process termination path.
      if (slot.pollOverdue || slot.pollRetrying) {
        slot.ready = slot.healthy = false;
        slot.reachable = true;
        slot.checkedAt = Date.now();
        slot.mcpObservation = null;
        slot.mcpState = 'not_observed';
        if (slot.lastAnnouncedHealthy !== false && !stopped && !checkPaused() && !slot.paused) {
          slot.lastAnnouncedHealthy = false;
          const message = slot.pollOverdue ? 'Control-plane poll exceeded its deadline.' : 'Waiting for a successful control-plane retry.';
          onEvent({ level: 'warn', category: slot.isPrimary ? 'tunnel' : 'fleet',
            code: slot.pollOverdue ? 'tunnel_poll_overdue' : 'tunnel_poll_retrying', message });
          if (slot.isPrimary) emitPrimaryState(message, { healthy: false });
        }
      }
      return h;
    }

    async function probeAndMaintainSlot(slot, runningProcs, { isStartup = false } = {}) {
      if (stopped || slot.busy) return;
      slot.busy = true;
      try {
        const child = slot.child;
        const h = await probeSlot(slot);
        if (child && child === slot.child && !stopped && !checkPaused() && !slot.paused) {
          const state = await observeStdioActivity(slot.activityId, child.pid);
          if (child !== slot.child) return;
          slot.activity = { child, state, at:Date.now() };
        }
        if (stopped || checkPaused() || slot.paused || (h.ready && (slot.pollOverdue || slot.pollRetrying))) return;
        slot.ready = h.ready;
        slot.reachable = h.reachable;
        slot.mcpState = h.mcpState;
        slot.mcpObservation = h.mcpObservation ?? null;
        slot.checkedAt = Date.now();
        let effectiveProcs = runningProcs;
        const procAnalysis = updateSlotProcessTelemetry(slot, effectiveProcs);
        if (procAnalysis.sameAliasAmbiguous) {
          effectiveProcs = reconcileSlotProcesses(slot, effectiveProcs, {
            healthReady: h.ready,
            terminateHung: !h.ready && (isStartup || slot.consecutiveFailures >= 1),
          }).procs;
        }
        let hasProc = Boolean(slot.child) || Boolean(effectiveProcs?.ok && effectiveProcs.entries.some(e => e.alias === slot.alias));

        if (h.ready) {
          slot.healthy = true;
          slot.managed = Boolean(slot.child);
          slot.consecutiveFailures = 0;
          slot.backoffMs = initialBackoffMs;
          if (slot.lastAnnouncedHealthy !== true) {
            slot.lastAnnouncedHealthy = true;
            if (slot.isPrimary) {
              emitPrimaryState(`OpenAI Official Secure MCP Tunnel healthy (profile: ${slot.alias}, watchdog monitoring).`, { healthy: true });
            }
            if (!isStartup) {
              onEvent({
                level: 'info',
                category: slot.isPrimary ? 'tunnel' : 'fleet',
                code: 'tunnel_healthy',
                message: `Tunnel '${slot.alias}' health restored (/readyz 200).`,
              });
            }
          }
          return;
        }

        slot.healthy = false;
        if (checkPaused() || slot.paused) {
          if (slot.child) {
            try { slot.child.kill(); } catch { /* ignore */ }
            slot.child = null;
          }
          slot.managed = false;
          return;
        }

        slot.consecutiveFailures += 1;
        if (!isStartup && slot.consecutiveFailures < 2) {
          if (hasProc) slot.managed = Boolean(slot.child);
          return;
        }

        if (hasProc) {
          const recOut = reconcileSlotProcesses(slot, effectiveProcs, {
            healthReady: false,
            terminateHung: true,
          });
          effectiveProcs = recOut.procs;
          if (slot.child && canTerminateProcs) {
            const staleChild = slot.child;
            slot.child = null;
            slot.managed = false;
            try { staleChild.kill(); } catch { /* ignore */ }
          }
          hasProc = Boolean(slot.child) || Boolean(effectiveProcs?.ok && effectiveProcs.entries.some(e => e.alias === slot.alias));
          if (hasProc) {
            // Unreconcilable or protected process still running; do not duplicate.
            slot.managed = Boolean(slot.child);
            return;
          }
        }
        if (slot.lastAnnouncedHealthy === true) {
          slot.lastAnnouncedHealthy = false;
          if (slot.isPrimary) {
            emitPrimaryState(`OpenAI tunnel heartbeat missed; OS watchdog auto-healing '${slot.alias}'...`, { healthy: false });
          }
          onEvent({
            level: 'warn',
            category: slot.isPrimary ? 'tunnel' : 'fleet',
            code: 'tunnel_unhealthy',
            message: `Tunnel '${slot.alias}' heartbeat missed; attempting watchdog recovery.`,
          });
        }
        if (!slot.restartTimer && canAutoSuperviseSlot(slot)) {
          if (!isStartup) slot.restarts += 1;
          spawnSlotChild(slot, effectiveProcs);
        }
      } finally {
        slot.busy = false;
      }
    }

    refreshFleetRegistry();
    const initialProcs = inspectRunningTunnelProcesses({ platform, env, inspectProcesses: options.inspectProcesses, spawnSync: runSpawnSync });
    for (const slot of slots.values()) {
      await probeAndMaintainSlot(slot, initialProcs, { isStartup: true });
    }
    const primarySlotInit = slots.get(profile);
    if (checkPaused()) {
      emitPrimaryState(`OpenAI Official Tunnel paused by Kill Switch (profile: ${profile}).`, { healthy: false });
    } else if (!primarySlotInit?.healthy) {
      if (!activeExe) {
        emitPrimaryState('OpenAI Official Tunnel awaiting binary (connect via Agent Continue extension).', { healthy: false });
      } else if (!fs.existsSync(path.join(profileDir, `${profile}.yaml`))) {
        emitPrimaryState(`OpenAI Official Tunnel awaiting profile '${profile}' (configure via Agent Continue extension).`, { healthy: false });
      }
    }

    const healthIntervalMs = options.healthIntervalMs ?? 30000;
    if (healthIntervalMs > 0) {
      healthTimer = setInterval(async () => {
        if (stopped) return;
        refreshFleetRegistry();
        const procs = inspectRunningTunnelProcesses({ platform, env, inspectProcesses: options.inspectProcesses, spawnSync: runSpawnSync });
        for (const slot of slots.values()) {
          if (slot.restartTimer) continue;
          await probeAndMaintainSlot(slot, procs, { isStartup: false });
        }
      }, healthIntervalMs);
      healthTimer.unref?.();
    }

    const getHealth = () => {
      const p = slots.get(profile);
      const sample = p?.activity;
      const age = Date.now() - sample?.at;
      const observed = !stopped && p?.child && p.child === sample?.child && !p.paused &&
        !checkPaused() && age >= 0 && age <= Math.min(35000, healthIntervalMs + 5000);
      return {
        ready: Boolean(p?.ready && !p.paused && !checkPaused()),
        pollOverdue: p?.pollOverdue ?? null,
        pollRetrying: p?.pollRetrying ?? null,
        stdioActivity: observed ? sample.state : null,
        stdioObservedAt: observed && sample.state ? sample.at : null,
        reachable: Boolean(p?.reachable),
        mcpState: p?.paused || checkPaused() ? 'not_observed' : p?.mcpState || 'not_observed',
        mcpObservation: p?.ready && !p.paused && !checkPaused() ? p.mcpObservation ?? null : null,
        healthy: Boolean(p?.healthy && !p.paused && !checkPaused()),
        paused: checkPaused() || Boolean(p?.paused),
        profileHold: p?.profileHold ?? null,
        managed: Boolean(p?.managed),
        restarts: p?.restarts || 0,
        profile,
        processCount: p?.processCount || 0,
        sameAliasProcessCount: p?.sameAliasProcessCount || 0,
        ambiguous: Boolean(p?.ambiguous),
        processScope: p?.processScope ?? null,
        checkedAt: p?.checkedAt ?? null,
      };
    };

    const getFleetStatus = () => {
      const list = [...slots.values()].map(s => ({
        alias: s.alias,
        tunnelId: s.tunnelId || null,
        valid: Boolean(s.valid),
        paused: Boolean(s.paused),
        hasFullMcp: Boolean(s.hasFullMcp),
        initGateEnabled: Boolean(s.initGateEnabled),
        ready: Boolean(s.ready && !s.paused && !checkPaused()),
        pollOverdue: s.pollOverdue ?? null,
        pollRetrying: s.pollRetrying ?? null,
        reachable: Boolean(s.reachable),
        mcpState: s.paused || checkPaused() ? 'not_observed' : s.mcpState || 'not_observed',
        mcpObservation: s.ready && !s.paused && !checkPaused() ? s.mcpObservation ?? null : null,
        healthy: Boolean(s.healthy && !s.paused && !checkPaused()),
        managed: Boolean(s.managed),
        restarts: s.restarts || 0,
        isPrimary: Boolean(s.isPrimary),
      }));
      const healthyProfiles = list.filter(item => item.healthy).length;
      const managedChildren = list.filter(item => item.managed).length;
      return {
        totalProfiles: list.length,
        healthyProfiles,
        managedChildren,
        profiles: list,
      };
    };

    const stopManagedOnlyForPause = () => {
      for (const slot of slots.values()) {
        if (slot.restartTimer) {
          clearTimeout(slot.restartTimer);
          slot.restartTimer = null;
        }
        if (slot.child) {
          const proc = slot.child;
          slot.child = null;
          slot.managed = false;
          slot.healthy = false;
          slot.ready = false;
          try { proc.kill(); } catch { /* ignore */ }
        }
      }
      emitPrimaryState(`OpenAI Official Tunnel paused by Kill Switch (profile: ${profile}).`, { healthy: false });
    };

    const info = {
      mode: 'openai',
      baseUrl: `http://127.0.0.1:${port}`,
      detail: primarySlotInit?.healthy
        ? `OpenAI Official Secure MCP Tunnel active (profile: ${profile}, OS watchdog monitoring).`
        : `OpenAI Official Secure MCP Tunnel (profile: ${profile}, OS watchdog supervised).`,
    };

    async function syncProfiles() {
      if (stopped) return getFleetStatus();
      refreshFleetRegistry();
      if (checkPaused()) return getFleetStatus();
      const procs = inspectRunningTunnelProcesses({ platform, env, inspectProcesses: options.inspectProcesses, spawnSync: runSpawnSync });
      for (const slot of slots.values()) {
        if (slot.restartTimer) continue;
        await probeAndMaintainSlot(slot, procs, { isStartup: false });
      }
      return getFleetStatus();
    }

    return {
      info,
      getHealth,
      getFleetStatus,
      syncProfiles,
      stopManagedOnlyForPause,
      async restart(nextOpts = {}) {
        if (nextOpts.tunnelClientPath) activeExe = nextOpts.tunnelClientPath;
        if (stopped || checkPaused()) {
          stopManagedOnlyForPause();
          return { healthy: false, paused: checkPaused() };
        }
        refreshFleetRegistry();
        const targetAlias = (typeof nextOpts.targetProfile === 'string' && nextOpts.targetProfile.trim())
          ? nextOpts.targetProfile.trim()
          : profile;
        if (!slots.has(targetAlias)) {
          slots.set(targetAlias, createEmptySlot(targetAlias, inspectOfficialProfile({ profile: targetAlias, profileDir, env, platform })));
        }
        const slot = slots.get(targetAlias);
        if (slot.restartTimer) { clearTimeout(slot.restartTimer); slot.restartTimer = null; }
        // Acquire mutex before restarting to prevent race with healthTimer
        while (slot.busy) {
          await new Promise(r => setTimeout(r, 50));
        }
        if (stopped || checkPaused() || slot.paused) {
          return { healthy: false, paused: checkPaused() || Boolean(slot.paused) };
        }
        slot.busy = true;
        try {
          if (slot.child) {
            const prev = slot.child;
            slot.child = null;
            slot.managed = false;
            try { prev.kill(); } catch { /* ignore */ }
            await new Promise(r => setTimeout(r, 600));
          }
          slot.backoffMs = initialBackoffMs;
          slot.consecutiveFailures = 0;
          const procs = inspectRunningTunnelProcesses({ platform, env, inspectProcesses: options.inspectProcesses, spawnSync: runSpawnSync });
          const preHealth = await probeSlot(slot);
          if (stopped || checkPaused() || slot.paused || (preHealth.ready && (slot.pollOverdue || slot.pollRetrying))) return { healthy: false };
          if (preHealth.ready) {
            const cleanReady = reconcileSlotProcesses(slot, procs, { healthReady: true, terminateHung: false });
            slot.ready = true;
            slot.reachable = true;
            slot.mcpState = preHealth.mcpState;
            slot.mcpObservation = preHealth.mcpObservation ?? null;
            slot.healthy = true;
            slot.checkedAt = Date.now();
            return { healthy: true, killedPids: cleanReady.reconcile.killedPids };
          }
          const cleaned = reconcileSlotProcesses(slot, procs, { healthReady: false, terminateHung: true });
          if (!checkPaused() && canAutoSuperviseSlot(slot)) {
            spawnSlotChild(slot, cleaned.procs);
            for (let i = 0; i < 12; i++) {
              await new Promise(r => setTimeout(r, 500));
              const h = await probeSlot(slot);
              if (stopped || checkPaused() || slot.paused || (h.ready && (slot.pollOverdue || slot.pollRetrying))) return { healthy: false };
              if (h.ready) {
                slot.ready = true;
                slot.reachable = true;
                slot.mcpState = h.mcpState;
                slot.mcpObservation = h.mcpObservation ?? null;
                slot.healthy = true;
                slot.checkedAt = Date.now();
                return { healthy: true };
              }
            }
          }
          return { healthy: false };
        } finally {
          slot.busy = false;
        }
      },
      async stop() {
        stopped = true;
        if (healthTimer) clearInterval(healthTimer);
        for (const slot of slots.values()) {
          if (slot.restartTimer) clearTimeout(slot.restartTimer);
          if (slot.child) {
            try { slot.child.kill(); } catch { /* ignore */ }
            slot.child = null;
          }
        }
      },
    };
  }

  throw new Error(`unsupported_tunnel_mode:${mode}`);
}
