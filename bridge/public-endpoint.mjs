import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { detectAvailableTransports, parseQuickTunnelUrl, parseTailscaleDnsName } from './tunnel-supervisor.mjs';
import { protectSecretFileWindows } from './one-click-engine.mjs';
import { createWorkerRelayClient, normalizeWorkerRelayUrl } from './worker-relay-client.mjs';

export const PINNED_CLOUDFLARED_VERSION = '2026.12.0';
export const PINNED_CLOUDFLARED_URL = `https://github.com/cloudflare/cloudflared/releases/download/${PINNED_CLOUDFLARED_VERSION}/cloudflared-windows-amd64.exe`;
export const PINNED_CLOUDFLARED_SHA256 = 'd0e5ea55d46d0d28e5b55029f5a960b08751594634eb75e43652aeeb0082bcba';
export const PUBLIC_ENDPOINT_PROVIDERS = new Set(['cloudflare-quick', 'cloudflare-named', 'cloudflare-worker', 'tailscale-funnel']);
export const BACKUP_ENDPOINT_PROVIDERS = new Set(['cloudflare-quick', 'cloudflare-named', 'tailscale-funnel']);

const CLOUDFLARE_TOKEN_FILE = 'cloudflared-token.txt';
const WORKER_SECRET_FILE = 'worker-relay-secret.txt';
const HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

export function normalizePublicHostname(input) {
  let clean = typeof input === 'string' ? input.trim() : '';
  if (!clean) return '';
  if (/^https?:\/\//i.test(clean)) {
    try {
      clean = new URL(clean).hostname;
    } catch {
      return '';
    }
  }
  clean = clean.replace(/\/+$/, '').toLowerCase();
  return HOSTNAME_RE.test(clean) ? clean : '';
}

export async function ensureCloudflared(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const runSpawnSync = options.spawnSync ?? spawnSync;
  const allowDownload = options.allowDownload !== false;
  const dataDir = options.dataDir;

  if (options.cloudflaredPath && fs.existsSync(options.cloudflaredPath)) {
    return options.cloudflaredPath;
  }

  const detected = detectAvailableTransports({ env, platform, spawnSync: runSpawnSync });
  if (detected.cloudflared?.available && detected.cloudflared.path) {
    return detected.cloudflared.path;
  }

  if (!dataDir || platform !== 'win32' || !allowDownload || typeof fetchImpl !== 'function') {
    throw new Error('cloudflared_not_installed: Install Cloudflare Tunnel (cloudflared) or allow automatic portable download.');
  }

  const binDir = path.join(dataDir, 'bin');
  const targetExe = path.join(binDir, 'cloudflared.exe');
  if (fs.existsSync(targetExe)) return targetExe;

  fs.mkdirSync(binDir, { recursive: true });
  const res = await fetchImpl(PINNED_CLOUDFLARED_URL, {
    headers: { 'User-Agent': 'agent-continue-bridge' },
    signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(60000) : undefined,
  });
  if (!res || !res.ok) {
    throw new Error(`cloudflared_download_failed:HTTP_${res?.status || 'ERR'}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  const tmpFile = `${targetExe}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmpFile, buf);
    const actualSha = crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
    const expectedSha = String(options.expectedSha256 || PINNED_CLOUDFLARED_SHA256).toLowerCase();
    if (actualSha !== expectedSha) {
      throw new Error(`cloudflared_sha256_mismatch: expected ${expectedSha}, got ${actualSha}`);
    }
    fs.renameSync(tmpFile, targetExe);
    return targetExe;
  } catch (err) {
    try { fs.rmSync(tmpFile, { force: true }); } catch { /* ignore */ }
    try { fs.rmSync(targetExe, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

function diagnoseCloudflaredFailure(rawOutput, fallbackCode) {
  const text = String(rawOutput || '');
  if (/\b198\.1[89]\.\d{1,3}\.\d{1,3}\b|fake[-_\s]?ip/i.test(text)) {
    return 'cloudflared_tun_fake_ip: Cloudflare tunnel blocked by VPN/proxy TUN Fake-IP route (198.18.0.0/15). Exclude *.trycloudflare.com and *.cfargotunnel.com from TUN Fake-IP routing or switch to Cloudflare Worker Relay.';
  }
  if (/\b(?:429|1033)\b|error\s*1033|too\s+many\s+requests|rate\s*limit/i.test(text)) {
    return 'cloudflared_rate_limited: Cloudflare Quick Tunnel returned HTTP 429 or Error 1033. Switch to persistent Cloudflare Worker Relay or Named Tunnel, or wait before retrying.';
  }
  return fallbackCode;
}

/** Extract an official login.tailscale.com Funnel activation URL from CLI output. */
export function parseTailscaleFunnelEnableUrl(rawOutput) {
  const text = String(rawOutput || '');
  const match = /https:\/\/login\.tailscale\.com\/(?:f\/funnel|admin)[A-Za-z0-9/_?=&.%-]*/i.exec(text);
  if (!match) return '';
  const cleaned = match[0].replace(/[.,);\]'"]+$/, '');
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'login.tailscale.com') {
      return '';
    }
    return parsed.toString();
  } catch {
    return '';
  }
}

/** Classify Tailscale Funnel CLI errors and extract a verified admin activation URL when present. */
export function diagnoseTailscaleFailure(rawOutput) {
  const text = String(rawOutput || '').trim();
  const enableUrl = parseTailscaleFunnelEnableUrl(text);
  if (enableUrl || /funnel\s+is\s+not\s+enabled|not\s+enabled\s+on\s+your\s+tailnet/i.test(text)) {
    return {
      code: 'tailscale_funnel_not_enabled',
      enableUrl,
      detail: enableUrl
        ? 'Tailscale Funnel is not enabled on your tailnet yet. Open the Tailscale approval link to enable Funnel, then retry.'
        : 'Tailscale Funnel is not enabled on your tailnet yet. Enable Funnel in Tailscale Admin, then retry.',
    };
  }
  const tail = text.slice(0, 200);
  return {
    code: 'tailscale_funnel_failed',
    enableUrl: '',
    detail: tail ? `Tailscale Funnel failed: ${tail}` : 'Tailscale Funnel failed.',
  };
}

function createEmptyBackupState() {
  return {
    enabled: false,
    provider: '',
    mode: '',
    hostname: '',
    state: 'stopped',
    activeFailover: false,
    url: '',
    mcpUrl: '',
    stable: false,
    urlChangedAt: null,
    detail: '',
    error: '',
    enableUrl: '',
  };
}

function inspectTailscaleDns({ detected, tailscalePath, spawnSync }) {
  const tsExe = tailscalePath || detected.tailscale?.path;
  if (!tsExe) throw new Error('tailscale_not_installed: Install Tailscale and sign in to use Tailscale Funnel.');
  const statusRes = spawnSync(tsExe, ['status', '--json'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  const dnsName = statusRes.status === 0 ? parseTailscaleDnsName(statusRes.stdout) : null;
  if (!dnsName) throw new Error('tailscale_not_signed_in: Sign in to Tailscale before enabling Funnel.');
  return { tsExe, dnsName };
}

function runTailscaleFunnelOff({ tsExe, spawnSync }) {
  if (!tsExe) return;
  const offRes = spawnSync(tsExe, ['funnel', '--https=443', 'off'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  if (offRes.status !== 0) {
    spawnSync(tsExe, ['funnel', 'reset'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  }
}

export function createPublicEndpointManager(options = {}) {
  const dataDir = options.dataDir;
  if (typeof dataDir !== 'string' || !dataDir) {
    throw new Error('public_endpoint_data_dir_required');
  }
  const port = Number.isInteger(options.port) ? options.port : 39140;
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const runSpawn = options.spawn ?? spawn;
  const runSpawnSync = options.spawnSync ?? spawnSync;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const now = options.now ?? (() => Date.now());
  const initialBackoffMs = options.initialBackoffMs ?? 3000;
  const maxBackoffMs = options.maxBackoffMs ?? 30000;
  const quickTunnelTimeoutMs = options.quickTunnelTimeoutMs ?? 30000;
  const namedStandDownMs = options.namedStandDownMs ?? 5000;
  const failoverStandDownDelayMs = Number.isFinite(Number(options.failoverStandDownDelayMs))
    ? Math.max(0, Number(options.failoverStandDownDelayMs))
    : 120000;
  const onUpdate = typeof options.onUpdate === 'function' ? options.onUpdate : () => {};

  const tokenFile = path.join(dataDir, CLOUDFLARE_TOKEN_FILE);
  const workerSecretFile = path.join(dataDir, WORKER_SECRET_FILE);
  let tailscaleExeUsed = '';
  let backupTailscaleExeUsed = '';

  function teardownTailscaleFunnel() {
    if (state.provider === 'tailscale-funnel' && state.enabled) {
      const detected = detectAvailableTransports({ env, platform, spawnSync: runSpawnSync });
      runTailscaleFunnelOff({ tsExe: tailscaleExeUsed || options.tailscalePath || detected.tailscale?.path, spawnSync: runSpawnSync });
    }
  }

  function teardownBackupTailscaleFunnel() {
    if (backupState.provider === 'tailscale-funnel' && backupState.enabled && backupState.state === 'running') {
      const detected = detectAvailableTransports({ env, platform, spawnSync: runSpawnSync });
      runTailscaleFunnelOff({ tsExe: backupTailscaleExeUsed || options.tailscalePath || detected.tailscale?.path, spawnSync: runSpawnSync });
    }
  }

  let restartTimer = null;
  let backupRestartTimer = null;
  let namedStandDownTimer = null;
  let failoverCooldownTimer = null;
  let runGeneration = 0;
  let backupGeneration = 0;
  let pendingWorkerSeq = 0;
  let child = null;
  let backupChild = null;
  let workerRelayClient = null;
  let failoverThreshold = 3;
  let backupCloudflaredExe = '';
  const pendingWorkerClients = new Set();

  let backupState = createEmptyBackupState();
  let state = {
    enabled: false,
    provider: 'cloudflare-quick',
    hostname: '',
    state: 'stopped',
    url: '',
    mcpUrl: '',
    stable: false,
    urlChangedAt: null,
    detail: 'Public HTTPS endpoint disabled (loopback & OpenAI tunnel unaffected).',
    error: '',
    enableUrl: '',
    backup: createEmptyBackupState(),
  };

  function snapshotState() {
    return { ...state, backup: { ...backupState } };
  }

  function emit(next = {}) {
    const clearingEnableUrl = !Object.hasOwn(next, 'enableUrl') && (next.state === 'running' || next.state === 'starting');
    state = {
      ...state,
      ...next,
      ...(clearingEnableUrl ? { enableUrl: '' } : {}),
      backup: { ...backupState },
    };
    const snap = snapshotState();
    onUpdate(snap);
    return snap;
  }

  function emitBackup(nextBackup = {}) {
    backupState = { ...backupState, ...nextBackup };
    return emit({});
  }

  function stopPendingWorkerClients(exceptClient = null) {
    for (const pending of [...pendingWorkerClients]) {
      if (pending === exceptClient) continue;
      pendingWorkerClients.delete(pending);
      try { pending.stop(); } catch { /* ignore */ }
    }
  }

  function clearRuntimeTimersAndChild() {
    if (namedStandDownTimer) {
      clearTimeout(namedStandDownTimer);
      namedStandDownTimer = null;
    }
    if (failoverCooldownTimer) {
      clearTimeout(failoverCooldownTimer);
      failoverCooldownTimer = null;
    }
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    if (child) {
      const proc = child;
      child = null;
      try { proc.kill(); } catch { /* ignore */ }
    }
    if (workerRelayClient) {
      const client = workerRelayClient;
      workerRelayClient = null;
      try { client.stop(); } catch { /* ignore */ }
    }
  }

  function clearBackupRuntimeTimersAndChild() {
    if (failoverCooldownTimer) {
      clearTimeout(failoverCooldownTimer);
      failoverCooldownTimer = null;
    }
    if (backupRestartTimer) {
      clearTimeout(backupRestartTimer);
      backupRestartTimer = null;
    }
    if (backupChild) {
      const proc = backupChild;
      backupChild = null;
      try { proc.kill(); } catch { /* ignore */ }
    }
  }

  function readSecretFile(filePath) {
    try {
      if (!fs.existsSync(filePath)) return '';
      return fs.readFileSync(filePath, 'utf8').trim();
    } catch {
      return '';
    }
  }

  function writeSecretFile(filePath, secretValue) {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.writeFileSync(tmp, String(secretValue).trim() + '\n', { encoding: 'utf8', mode: 0o600 });
      protectSecretFileWindows(tmp, runSpawnSync);
      fs.renameSync(tmp, filePath);
      protectSecretFileWindows(filePath, runSpawnSync);
    } catch (err) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      throw err;
    }
  }

  function readSavedToken() {
    return readSecretFile(tokenFile);
  }

  function writeSavedToken(token) {
    writeSecretFile(tokenFile, token);
  }

  async function spawnQuickProcess(exePath, { isCurrentGen, setChild, clearIfSameChild, setTimer, clearExisting, onRunning, onCrash }, backoffMs) {
    if (!isCurrentGen()) return '';
    clearExisting();

    const proc = runSpawn(exePath, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env,
    });
    setChild(proc);

    const url = await new Promise((resolve, reject) => {
      let settled = false;
      let recentOutput = '';
      const appendOutput = chunk => {
        recentOutput = (recentOutput + chunk.toString('utf8')).slice(-4096);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        clearIfSameChild(proc);
        try { proc.kill(); } catch { /* ignore */ }
        reject(new Error(diagnoseCloudflaredFailure(recentOutput, 'cloudflared_quick_tunnel_timeout')));
      }, quickTunnelTimeoutMs);
      timer.unref?.();

      const inspect = chunk => {
        appendOutput(chunk);
        if (settled) return;
        const found = parseQuickTunnelUrl(chunk.toString('utf8'));
        if (found) {
          settled = true;
          clearTimeout(timer);
          resolve(found.replace(/\/+$/, ''));
        }
      };
      proc.stdout?.on('data', inspect);
      proc.stderr?.on('data', inspect);
      proc.once('exit', code => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(diagnoseCloudflaredFailure(recentOutput, `cloudflared_exited:${code}`)));
        }
      });
    });

    if (!isCurrentGen()) {
      clearIfSameChild(proc);
      try { proc.kill(); } catch { /* ignore */ }
      return '';
    }

    onRunning(url);

    proc.once('exit', code => {
      if (!isCurrentGen()) return;
      clearIfSameChild(proc);
      const nextDelay = Math.min(maxBackoffMs, Math.round(backoffMs * 1.8));
      onCrash(code, backoffMs, nextDelay, timer => setTimer(timer));
    });

    return url;
  }

  async function spawnQuickTunnel(exePath, gen, backoffMs) {
    return spawnQuickProcess(exePath, {
      isCurrentGen: () => gen === runGeneration,
      setChild: proc => { child = proc; },
      clearIfSameChild: proc => { if (child === proc) child = null; },
      setTimer: t => { restartTimer = t; },
      clearExisting: clearRuntimeTimersAndChild,
      onRunning: url => {
        emit({
          enabled: true,
          provider: 'cloudflare-quick',
          hostname: '',
          state: 'running',
          url,
          mcpUrl: `${url}/mcp`,
          stable: false,
          urlChangedAt: now(),
          detail: 'Cloudflare Quick Tunnel active (URL changes on restart; reconnect Gemini/Claude if restarted).',
          error: '',
        });
      },
      onCrash: (code, delayMs, nextDelay, registerTimer) => {
        emit({
          state: 'starting',
          error: `cloudflared_exited:${code}`,
          detail: `Cloudflare Quick Tunnel exited (code ${code}); restarting in ${Math.round(delayMs / 1000)}s...`,
        });
        const timer = setTimeout(() => {
          restartTimer = null;
          if (gen !== runGeneration) return;
          spawnQuickTunnel(exePath, gen, nextDelay).catch(err => {
            if (gen !== runGeneration) return;
            emit({
              state: 'error',
              url: '',
              mcpUrl: '',
              error: String(err?.message || err),
              detail: `Cloudflare Quick Tunnel restart failed: ${String(err?.message || err)}`,
            });
          });
        }, delayMs);
        timer.unref?.();
        registerTimer(timer);
      },
    }, backoffMs);
  }

  async function spawnBackupQuickTunnel(exePath, bGen, backoffMs) {
    if (bGen !== backupGeneration) return '';
    emitBackup({
      enabled: true,
      provider: 'cloudflare-quick',
      mode: 'auto-failover',
      state: 'starting',
      activeFailover: true,
      error: '',
      detail: 'Primary relay unavailable; starting automatic Quick Tunnel failover...',
    });
    try {
      return await spawnQuickProcess(exePath, {
        isCurrentGen: () => bGen === backupGeneration && backupState.enabled && backupState.mode === 'auto-failover',
        setChild: proc => { backupChild = proc; },
        clearIfSameChild: proc => { if (backupChild === proc) backupChild = null; },
        setTimer: t => { backupRestartTimer = t; },
        clearExisting: clearBackupRuntimeTimersAndChild,
        onRunning: url => {
          emitBackup({
            enabled: true,
            provider: 'cloudflare-quick',
            mode: 'auto-failover',
            hostname: '',
            state: 'running',
            activeFailover: true,
            url,
            mcpUrl: `${url}/mcp`,
            stable: false,
            urlChangedAt: now(),
            detail: `Auto-failover Quick Tunnel active at ${url} (will stand down automatically when primary recovers).`,
            error: '',
          });
        },
        onCrash: (code, delayMs, nextDelay, registerTimer) => {
          emitBackup({
            state: 'starting',
            activeFailover: true,
            error: `cloudflared_exited:${code}`,
            detail: `Failover Quick Tunnel exited (code ${code}); restarting in ${Math.round(delayMs / 1000)}s...`,
          });
          const timer = setTimeout(() => {
            backupRestartTimer = null;
            if (bGen !== backupGeneration || !backupState.enabled) return;
            spawnBackupQuickTunnel(exePath, bGen, nextDelay).catch(() => {});
          }, delayMs);
          timer.unref?.();
          registerTimer(timer);
        },
      }, backoffMs);
    } catch (err) {
      if (bGen === backupGeneration && backupState.enabled) {
        emitBackup({
          state: 'error',
          activeFailover: true,
          url: '',
          mcpUrl: '',
          error: String(err?.message || err).split(':')[0],
          detail: `Failover Quick Tunnel failed: ${String(err?.message || err)}`,
        });
      }
      return '';
    }
  }

  function spawnNamedProcess(exePath, cleanHost, token, { isCurrentGen, setChild, clearIfSameChild, setTimer, clearExisting, onStart, onExit }, backoffMs, crashCount = 0) {
    if (!isCurrentGen()) return;
    clearExisting();

    const proc = runSpawn(exePath, ['tunnel', '--no-autoupdate', 'run'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...env, TUNNEL_TOKEN: token },
    });
    setChild(proc);

    let recentNamedOutput = '';
    const recordNamedOutput = chunk => {
      recentNamedOutput = (recentNamedOutput + chunk.toString('utf8')).slice(-4096);
    };
    proc.stdout?.on('data', recordNamedOutput);
    proc.stderr?.on('data', recordNamedOutput);

    const url = `https://${cleanHost}`;
    onStart(url, cleanHost);

    proc.once('exit', code => {
      if (!isCurrentGen()) return;
      clearIfSameChild(proc);
      const nextCrash = crashCount + 1;
      const nextDelay = Math.min(maxBackoffMs, Math.round(backoffMs * 1.8));
      const diagError = diagnoseCloudflaredFailure(recentNamedOutput, `cloudflared_exited:${code}`);
      onExit(diagError, backoffMs, nextDelay, nextCrash, t => setTimer(t));
    });
  }

  function triggerAutoFailoverIfReady() {
    if (failoverCooldownTimer) {
      clearTimeout(failoverCooldownTimer);
      failoverCooldownTimer = null;
    }
    if (!backupState.enabled || backupState.mode !== 'auto-failover') return;
    if (backupState.state === 'starting' || backupState.state === 'running') return;
    if (!backupCloudflaredExe) return;
    void spawnBackupQuickTunnel(backupCloudflaredExe, backupGeneration, initialBackoffMs);
  }

  function performStandDownAutoFailover() {
    if (failoverCooldownTimer) {
      clearTimeout(failoverCooldownTimer);
      failoverCooldownTimer = null;
    }
    if (!backupState.enabled || backupState.mode !== 'auto-failover') return;
    if (backupState.state === 'standby' && !backupChild && !backupRestartTimer) return;
    backupGeneration += 1;
    clearBackupRuntimeTimersAndChild();
    emitBackup({
      state: 'standby',
      activeFailover: false,
      url: '',
      mcpUrl: '',
      error: '',
      detail: 'Primary recovered; failover Quick Tunnel returned to standby.',
    });
  }

  function standDownAutoFailoverIfActive() {
    if (!backupState.enabled || backupState.mode !== 'auto-failover') return;
    if (backupState.state === 'standby' && !backupChild && !backupRestartTimer) return;
    if (failoverStandDownDelayMs <= 0) {
      performStandDownAutoFailover();
      return;
    }
    if (failoverCooldownTimer) return;
    const bGen = backupGeneration;
    emitBackup({
      detail: `Primary recovered; keeping failover Quick Tunnel warm for ${Math.round(failoverStandDownDelayMs / 1000)}s cooldown before returning to standby.`,
    });
    failoverCooldownTimer = setTimeout(() => {
      failoverCooldownTimer = null;
      if (bGen !== backupGeneration) return;
      performStandDownAutoFailover();
    }, failoverStandDownDelayMs);
    failoverCooldownTimer.unref?.();
  }

  function spawnNamedTunnel(exePath, cleanHost, token, gen, backoffMs, crashCount = 0) {
    spawnNamedProcess(exePath, cleanHost, token, {
      isCurrentGen: () => gen === runGeneration,
      setChild: proc => { child = proc; },
      clearIfSameChild: proc => { if (child === proc) child = null; },
      setTimer: t => { restartTimer = t; },
      clearExisting: clearRuntimeTimersAndChild,
      onStart: (url, hostVal) => {
        emit({
          enabled: true,
          provider: 'cloudflare-named',
          hostname: hostVal,
          state: 'running',
          url,
          mcpUrl: `${url}/mcp`,
          stable: true,
          urlChangedAt: state.url === url ? state.urlChangedAt : now(),
          detail: `Cloudflare Named Tunnel active at ${url} (stable URL; token passed via env).`,
          error: '',
        });
        if (crashCount === 0) {
          standDownAutoFailoverIfActive();
        } else {
          if (namedStandDownTimer) clearTimeout(namedStandDownTimer);
          namedStandDownTimer = setTimeout(() => {
            namedStandDownTimer = null;
            if (gen === runGeneration && child) {
              standDownAutoFailoverIfActive();
            }
          }, namedStandDownMs);
          namedStandDownTimer.unref?.();
        }
      },
      onExit: (code, delayMs, nextDelay, nextCrash, registerTimer) => {
        if (namedStandDownTimer) {
          clearTimeout(namedStandDownTimer);
          namedStandDownTimer = null;
        }
        emit({
          state: 'starting',
          error: `cloudflared_exited:${code}`,
          detail: `Cloudflare Named Tunnel exited (code ${code}); restarting in ${Math.round(delayMs / 1000)}s...`,
        });
        if (nextCrash >= failoverThreshold) {
          triggerAutoFailoverIfReady();
        }
        const timer = setTimeout(() => {
          restartTimer = null;
          if (gen !== runGeneration) return;
          const latestToken = readSavedToken() || token;
          spawnNamedTunnel(exePath, cleanHost, latestToken, gen, nextDelay, nextCrash);
        }, delayMs);
        timer.unref?.();
        registerTimer(timer);
      },
    }, backoffMs, crashCount);
  }

  function spawnBackupNamedTunnel(exePath, cleanHost, token, bGen, backoffMs) {
    spawnNamedProcess(exePath, cleanHost, token, {
      isCurrentGen: () => bGen === backupGeneration && backupState.enabled,
      setChild: proc => { backupChild = proc; },
      clearIfSameChild: proc => { if (backupChild === proc) backupChild = null; },
      setTimer: t => { backupRestartTimer = t; },
      clearExisting: clearBackupRuntimeTimersAndChild,
      onStart: (url, hostVal) => {
        emitBackup({
          enabled: true,
          provider: 'cloudflare-named',
          mode: 'dual-active',
          hostname: hostVal,
          state: 'running',
          activeFailover: false,
          url,
          mcpUrl: `${url}/mcp`,
          stable: true,
          urlChangedAt: backupState.url === url ? backupState.urlChangedAt : now(),
          detail: `Dual-active backup Named Tunnel online at ${url}.`,
          error: '',
        });
      },
      onExit: (code, delayMs, nextDelay, _nextCrash, registerTimer) => {
        emitBackup({
          state: 'starting',
          error: `cloudflared_exited:${code}`,
          detail: `Backup Named Tunnel exited (code ${code}); restarting in ${Math.round(delayMs / 1000)}s...`,
        });
        const timer = setTimeout(() => {
          backupRestartTimer = null;
          if (bGen !== backupGeneration || !backupState.enabled) return;
          const latestToken = readSavedToken() || token;
          spawnBackupNamedTunnel(exePath, cleanHost, latestToken, bGen, nextDelay);
        }, delayMs);
        timer.unref?.();
        registerTimer(timer);
      },
    }, backoffMs, 0);
  }

  return {
    getState: () => snapshotState(),

    async enable(req = {}) {
      const provider = String(req.provider || 'cloudflare-quick').trim();
      if (!PUBLIC_ENDPOINT_PROVIDERS.has(provider)) {
        throw new Error(`unsupported_public_endpoint_provider:${provider}`);
      }

      const rawBackup = typeof req.backupProvider === 'string' ? req.backupProvider.trim() : '';
      if (rawBackup && !BACKUP_ENDPOINT_PROVIDERS.has(rawBackup)) {
        throw new Error(`unsupported_backup_endpoint_provider:${rawBackup}`);
      }
      if (rawBackup && rawBackup === provider) {
        throw new Error('backup_provider_matches_primary: Standby backup tunnel must use a different provider than the primary.');
      }

      const thresholdVal = Number.isFinite(Number(req.failoverThreshold))
        ? Math.max(1, Math.min(10, Math.round(Number(req.failoverThreshold))))
        : 3;

      const allowDownload = req.allowDownload !== false;
      const detected = detectAvailableTransports({ env, platform, spawnSync: runSpawnSync });

      let backupPrepared = { provider: '', mode: '' };
      if (rawBackup === 'cloudflare-quick') {
        const exe = await ensureCloudflared({
          dataDir, env, platform, fetch: fetchImpl, spawnSync: runSpawnSync,
          allowDownload, cloudflaredPath: options.cloudflaredPath,
        });
        backupPrepared = { provider: 'cloudflare-quick', mode: 'auto-failover', cloudflaredExe: exe };
      } else if (rawBackup === 'cloudflare-named') {
        const cleanBackupHost = normalizePublicHostname(req.backupHostname || '');
        if (!cleanBackupHost) {
          throw new Error('invalid_public_hostname: Provide a valid HTTPS domain hostname for backup Named Tunnel.');
        }
        const suppliedBackupTok = typeof req.backupCloudflareToken === 'string' ? req.backupCloudflareToken.trim() : '';
        if (suppliedBackupTok.length > 4096) throw new Error('invalid_cloudflare_token');
        const effectiveBackupTok = suppliedBackupTok || readSavedToken();
        if (!effectiveBackupTok) {
          throw new Error('cloudflare_token_required: Enter your Cloudflare Tunnel token for backup Named Tunnel.');
        }
        const exe = await ensureCloudflared({
          dataDir, env, platform, fetch: fetchImpl, spawnSync: runSpawnSync,
          allowDownload, cloudflaredPath: options.cloudflaredPath,
        });
        backupPrepared = {
          provider: 'cloudflare-named',
          mode: 'dual-active',
          hostname: cleanBackupHost,
          suppliedToken: suppliedBackupTok,
          token: effectiveBackupTok,
          cloudflaredExe: exe,
        };
      } else if (rawBackup === 'tailscale-funnel') {
        const tsInfo = inspectTailscaleDns({
          detected,
          tailscalePath: options.tailscalePath,
          spawnSync: runSpawnSync,
        });
        backupPrepared = { provider: 'tailscale-funnel', mode: 'dual-active', ...tsInfo };
      }

      function activatePreparedBackup() {
        backupGeneration += 1;
        const bGen = backupGeneration;
        clearBackupRuntimeTimersAndChild();
        failoverThreshold = thresholdVal;

        if (!backupPrepared.provider) {
          backupCloudflaredExe = '';
          backupState = createEmptyBackupState();
          return;
        }
        if (backupPrepared.provider === 'cloudflare-quick') {
          backupCloudflaredExe = backupPrepared.cloudflaredExe;
          backupState = {
            enabled: true,
            provider: 'cloudflare-quick',
            mode: 'auto-failover',
            hostname: '',
            state: 'standby',
            activeFailover: false,
            url: '',
            mcpUrl: '',
            stable: false,
            urlChangedAt: null,
            detail: `Auto-failover standby ready (activates on HTTP 429 or ${thresholdVal} consecutive primary disconnects).`,
            error: '',
          };
          return;
        }
        if (backupPrepared.provider === 'cloudflare-named') {
          backupCloudflaredExe = '';
          if (backupPrepared.suppliedToken) writeSavedToken(backupPrepared.suppliedToken);
          spawnBackupNamedTunnel(backupPrepared.cloudflaredExe, backupPrepared.hostname, backupPrepared.token, bGen, initialBackoffMs);
          return;
        }
        if (backupPrepared.provider === 'tailscale-funnel') {
          backupCloudflaredExe = '';
          backupTailscaleExeUsed = backupPrepared.tsExe;
          const funnelRes = runSpawnSync(backupPrepared.tsExe, ['funnel', '--bg', `http://127.0.0.1:${port}`], {
            encoding: 'utf8',
            windowsHide: true,
            timeout: 15000,
          });
          if (funnelRes.status !== 0) {
            const diag = diagnoseTailscaleFailure((funnelRes.stderr || funnelRes.stdout || '').trim());
            backupState = {
              enabled: true,
              provider: 'tailscale-funnel',
              mode: 'dual-active',
              hostname: backupPrepared.dnsName,
              state: 'error',
              activeFailover: false,
              url: '',
              mcpUrl: '',
              stable: true,
              urlChangedAt: null,
              error: diag.code,
              enableUrl: diag.enableUrl,
              detail: diag.detail,
            };
            return;
          }
          const url = `https://${backupPrepared.dnsName}`;
          backupState = {
            enabled: true,
            provider: 'tailscale-funnel',
            mode: 'dual-active',
            hostname: backupPrepared.dnsName,
            state: 'running',
            activeFailover: false,
            url,
            mcpUrl: `${url}/mcp`,
            stable: true,
            urlChangedAt: now(),
            detail: `Dual-active backup Tailscale Funnel online at ${url}.`,
            error: '',
          };
        }
      }

      if (provider === 'tailscale-funnel') {
        const { tsExe, dnsName } = inspectTailscaleDns({
          detected,
          tailscalePath: options.tailscalePath,
          spawnSync: runSpawnSync,
        });

        pendingWorkerSeq += 1;
        runGeneration += 1;
        backupGeneration += 1;
        teardownBackupTailscaleFunnel();
        stopPendingWorkerClients();
        clearRuntimeTimersAndChild();
        clearBackupRuntimeTimersAndChild();
        tailscaleExeUsed = tsExe;

        const funnelRes = runSpawnSync(tsExe, ['funnel', '--bg', `http://127.0.0.1:${port}`], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
        if (funnelRes.status !== 0) {
          const diag = diagnoseTailscaleFailure((funnelRes.stderr || funnelRes.stdout || '').trim());
          backupState = createEmptyBackupState();
          emit({
            enabled: false,
            state: 'error',
            url: '',
            mcpUrl: '',
            error: diag.code,
            enableUrl: diag.enableUrl,
            detail: diag.detail,
          });
          throw new Error(`${diag.code}: ${diag.enableUrl || diag.detail}`);
        }
        const url = `https://${dnsName}`;
        activatePreparedBackup();
        return emit({
          enabled: true,
          provider,
          hostname: dnsName,
          state: 'running',
          url,
          mcpUrl: `${url}/mcp`,
          stable: true,
          urlChangedAt: now(),
          detail: `Tailscale Funnel active at ${url} (stable URL).`,
          error: '',
        });
      }

      if (provider === 'cloudflare-worker') {
        const cleanUrl = normalizeWorkerRelayUrl(req.relayUrl || req.url || '');
        if (!cleanUrl) {
          throw new Error('invalid_worker_relay_url: Provide a valid https:// Cloudflare Workers URL.');
        }
        const suppliedSecret = typeof req.relaySecret === 'string' ? req.relaySecret.trim() : '';
        if (suppliedSecret.length > 4096) throw new Error('invalid_worker_relay_secret');
        const effectiveSecret = suppliedSecret || readSecretFile(workerSecretFile);
        if (!effectiveSecret || effectiveSecret.length < 32) {
          throw new Error('worker_relay_secret_required: Enter your Cloudflare Worker RELAY_SECRET (at least 32 characters).');
        }

        const seq = ++pendingWorkerSeq;
        const genAtStart = runGeneration;
        stopPendingWorkerClients();
        const makeRelay = options.createWorkerRelayClient ?? createWorkerRelayClient;
        let client;
        client = makeRelay({
          relayUrl: cleanUrl,
          relaySecret: effectiveSecret,
          localPort: port,
          WebSocket: options.WebSocket,
          initialBackoffMs: options.initialBackoffMs ?? 2000,
          maxBackoffMs: options.maxBackoffMs ?? 30000,
          onState(relayState) {
            if (client !== workerRelayClient) return;
            if (relayState.state === 'running' && !relayState.error) {
              standDownAutoFailoverIfActive();
            } else if (
              relayState.lastHttpStatus === 429
              || (relayState.state !== 'running' && (relayState.consecutiveFailures || 0) >= failoverThreshold)
            ) {
              triggerAutoFailoverIfReady();
            }
            emit({
              enabled: true,
              provider: 'cloudflare-worker',
              hostname: new URL(cleanUrl).hostname,
              url: cleanUrl,
              mcpUrl: `${cleanUrl}/mcp`,
              stable: true,
              state: relayState.state || 'running',
              error: relayState.error || '',
              detail: relayState.detail || `Cloudflare Workers Relay (${cleanUrl})`,
            });
          },
        });

        pendingWorkerClients.add(client);
        try {
          await client.start();
        } catch (err) {
          try { client.stop(); } catch { /* ignore */ }
          if (seq !== pendingWorkerSeq || genAtStart !== runGeneration) {
            throw new Error('public_endpoint_superseded: Public endpoint configuration changed while connecting.');
          }
          throw err;
        } finally {
          pendingWorkerClients.delete(client);
        }
        if (seq !== pendingWorkerSeq || genAtStart !== runGeneration) {
          try { client.stop(); } catch { /* ignore */ }
          throw new Error('public_endpoint_superseded: Public endpoint configuration changed while connecting.');
        }

        if (suppliedSecret) {
          try {
            writeSecretFile(workerSecretFile, suppliedSecret);
          } catch (err) {
            try { client.stop(); } catch { /* ignore */ }
            throw err;
          }
        }

        teardownTailscaleFunnel();
        teardownBackupTailscaleFunnel();
        runGeneration += 1;
        clearRuntimeTimersAndChild();
        workerRelayClient = client;
        activatePreparedBackup();
        return emit({
          enabled: true,
          provider: 'cloudflare-worker',
          hostname: new URL(cleanUrl).hostname,
          state: 'running',
          url: cleanUrl,
          mcpUrl: `${cleanUrl}/mcp`,
          stable: true,
          urlChangedAt: state.url === cleanUrl ? state.urlChangedAt : now(),
          detail: `Cloudflare Workers Relay active at ${cleanUrl} (permanent HTTPS URL).`,
          error: '',
        });
      }

      if (provider === 'cloudflare-named') {
        const cleanHost = normalizePublicHostname(req.hostname || '');
        if (!cleanHost) {
          throw new Error('invalid_public_hostname: Provide a valid HTTPS domain hostname (e.g. mcp.yourdomain.com).');
        }
        const suppliedToken = typeof req.cloudflareToken === 'string' ? req.cloudflareToken.trim() : '';
        if (suppliedToken.length > 4096) throw new Error('invalid_cloudflare_token');
        const effectiveToken = suppliedToken || readSavedToken();
        if (!effectiveToken) {
          throw new Error('cloudflare_token_required: Enter your Cloudflare Tunnel token to start Named Tunnel.');
        }
        const exe = await ensureCloudflared({
          dataDir, env, platform, fetch: fetchImpl, spawnSync: runSpawnSync,
          allowDownload, cloudflaredPath: options.cloudflaredPath,
        });
        if (suppliedToken) writeSavedToken(suppliedToken);

        teardownTailscaleFunnel();
        teardownBackupTailscaleFunnel();
        pendingWorkerSeq += 1;
        runGeneration += 1;
        const gen = runGeneration;
        stopPendingWorkerClients();
        clearRuntimeTimersAndChild();
        activatePreparedBackup();
        emit({ enabled: true, provider, hostname: cleanHost, state: 'starting', url: '', mcpUrl: '', stable: true, error: '', detail: 'Starting Cloudflare Named Tunnel...' });
        spawnNamedTunnel(exe, cleanHost, effectiveToken, gen, initialBackoffMs);
        return snapshotState();
      }

      const exe = await ensureCloudflared({
        dataDir, env, platform, fetch: fetchImpl, spawnSync: runSpawnSync,
        allowDownload, cloudflaredPath: options.cloudflaredPath,
      });

      teardownTailscaleFunnel();
      teardownBackupTailscaleFunnel();
      pendingWorkerSeq += 1;
      runGeneration += 1;
      const gen = runGeneration;
      stopPendingWorkerClients();
      clearRuntimeTimersAndChild();
      emit({ enabled: true, provider: 'cloudflare-quick', hostname: '', state: 'starting', url: '', mcpUrl: '', stable: false, error: '', detail: 'Starting Cloudflare Quick Tunnel (ephemeral HTTPS URL)...' });
      try {
        await spawnQuickTunnel(exe, gen, initialBackoffMs);
        if (gen === runGeneration) {
          activatePreparedBackup();
        }
      } catch (err) {
        if (gen === runGeneration) {
          backupGeneration += 1;
          clearBackupRuntimeTimersAndChild();
          backupCloudflaredExe = '';
          backupState = createEmptyBackupState();
          emit({
            enabled: false,
            state: 'error',
            url: '',
            mcpUrl: '',
            error: String(err?.message || err).split(':')[0],
            detail: `Cloudflare Quick Tunnel failed: ${String(err?.message || err)}`,
          });
        }
        throw err;
      }
      return snapshotState();
    },

    async disable({ clearSecrets = false } = {}) {
      pendingWorkerSeq += 1;
      runGeneration += 1;
      backupGeneration += 1;
      teardownTailscaleFunnel();
      teardownBackupTailscaleFunnel();
      stopPendingWorkerClients();
      clearRuntimeTimersAndChild();
      clearBackupRuntimeTimersAndChild();
      backupCloudflaredExe = '';
      backupState = createEmptyBackupState();
      if (clearSecrets) {
        try { fs.rmSync(tokenFile, { force: true }); } catch { /* ignore */ }
        try { fs.rmSync(workerSecretFile, { force: true }); } catch { /* ignore */ }
      }
      return emit({
        enabled: false,
        state: 'stopped',
        url: '',
        mcpUrl: '',
        stable: false,
        detail: 'Public HTTPS endpoint disabled (loopback & OpenAI tunnel unaffected).',
        error: '',
        enableUrl: '',
      });
    },

    async stop(stopOpts = {}) {
      return this.disable(stopOpts);
    },
  };
}
