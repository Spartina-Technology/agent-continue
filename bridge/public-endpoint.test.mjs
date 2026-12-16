import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  PINNED_CLOUDFLARED_SHA256,
  PINNED_CLOUDFLARED_VERSION,
  createPublicEndpointManager,
  diagnoseTailscaleFailure,
  ensureCloudflared,
  normalizePublicHostname,
  parseTailscaleFunnelEnableUrl,
} from './public-endpoint.mjs';

function makeTempDir(prefix = 'ac-public-ep-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeSpawn() {
  const children = [];
  const spawn = (exe, args, opts) => {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.killed = false;
    proc.kill = () => {
      proc.killed = true;
    };
    proc._meta = { exe, args, opts };
    children.push(proc);
    return proc;
  };
  return { spawn, children };
}

test('normalizePublicHostname and ensureCloudflared enforce SHA-256 verification and cleanup', async () => {
  assert.equal(PINNED_CLOUDFLARED_VERSION, '2026.12.0');
  assert.match(PINNED_CLOUDFLARED_SHA256, /^[0-9a-f]{64}$/);
  assert.equal(normalizePublicHostname('MCP.Example.com'), 'mcp.example.com');
  assert.equal(normalizePublicHostname('https://Mcp.Example.com/mcp'), 'mcp.example.com');
  assert.equal(normalizePublicHostname('http://127.0.0.1:8080'), '');
  assert.equal(normalizePublicHostname('bad host name'), '');

  const dataDir = makeTempDir();
  try {
    const payload = Buffer.from('synthetic-cloudflared-binary-v1');
    const goodHash = crypto.createHash('sha256').update(payload).digest('hex');

    await assert.rejects(
      () => ensureCloudflared({
        dataDir,
        platform: 'win32',
        env: { PATH: '' },
        spawnSync: () => ({ status: 1, stdout: '', stderr: '' }),
        fetch: async () => new Response(payload, { status: 200 }),
        expectedSha256: '0'.repeat(64),
      }),
      /cloudflared_sha256_mismatch/,
    );
    const binDir = path.join(dataDir, 'bin');
    assert.deepEqual(fs.existsSync(binDir) ? fs.readdirSync(binDir) : [], []);

    const exe = await ensureCloudflared({
      dataDir,
      platform: 'win32',
      env: { PATH: '' },
      spawnSync: () => ({ status: 1, stdout: '', stderr: '' }),
      fetch: async () => new Response(payload, { status: 200 }),
      expectedSha256: goodHash,
    });
    assert.equal(exe, path.join(dataDir, 'bin', 'cloudflared.exe'));
    assert.equal(fs.readFileSync(exe, 'utf8'), 'synthetic-cloudflared-binary-v1');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('createPublicEndpointManager supports Quick Tunnel auto-restart, Named Tunnel env token, and Tailscale Funnel', async () => {
  const dataDir = makeTempDir();
  const fakeCloudflared = path.join(dataDir, 'fake-cloudflared.exe');
  fs.writeFileSync(fakeCloudflared, 'stub', 'utf8');
  const updates = [];
  const { spawn, children } = makeFakeSpawn();
  let tick = 1000;

  const tsCommands = [];
  const mgr = createPublicEndpointManager({
    dataDir,
    port: 39140,
    platform: 'win32',
    cloudflaredPath: fakeCloudflared,
    tailscalePath: 'fake-tailscale',
    spawn,
    spawnSync: (_exe, args) => {
      if (args[0] === 'status') {
        return { status: 0, stdout: JSON.stringify({ Self: { DNSName: 'win-host.tail123.ts.net.' } }), stderr: '' };
      }
      if (args[0] === 'funnel') {
        tsCommands.push(args);
        return { status: 0, stdout: 'Funnel OK', stderr: '' };
      }
      return { status: 1, stdout: '', stderr: 'unexpected' };
    },
    now: () => {
      tick += 50;
      return tick;
    },
    initialBackoffMs: 25,
    maxBackoffMs: 50,
    onUpdate: st => updates.push(st),
  });

  try {
    // 1. Unsupported provider rejects cleanly
    await assert.rejects(() => mgr.enable({ provider: 'ngrok' }), /unsupported_public_endpoint_provider/);

    // 2. Cloudflare Quick Tunnel parses URL and auto-restarts on exit
    const quickPromise = mgr.enable({ provider: 'cloudflare-quick' });
    await new Promise(r => setTimeout(r, 15));
    children[0].stderr.emit('data', Buffer.from('INF +----------------------------+\nINF | https://alpha-111.trycloudflare.com |\n'));
    const st1 = await quickPromise;
    assert.equal(st1.enabled, true);
    assert.equal(st1.state, 'running');
    assert.equal(st1.url, 'https://alpha-111.trycloudflare.com');
    assert.equal(st1.mcpUrl, 'https://alpha-111.trycloudflare.com/mcp');
    assert.equal(st1.stable, false);
    const firstChangedAt = st1.urlChangedAt;

    children[0].emit('exit', 1);
    await new Promise(r => setTimeout(r, 50));
    assert.ok(children.length >= 2, 'Quick tunnel must respawn on exit');
    children[1].stderr.emit('data', Buffer.from('https://beta-222.trycloudflare.com\n'));
    await new Promise(r => setTimeout(r, 20));
    const st2 = mgr.getState();
    assert.equal(st2.url, 'https://beta-222.trycloudflare.com');
    assert.ok(st2.urlChangedAt > firstChangedAt);

    // 3. Invalid Named Tunnel input must NOT kill an active Quick Tunnel!
    await assert.rejects(
      () => mgr.enable({ provider: 'cloudflare-named', hostname: 'bad host' }),
      /invalid_public_hostname/,
    );
    await assert.rejects(
      () => mgr.enable({ provider: 'cloudflare-named', hostname: 'mcp.example.com' }),
      /cloudflare_token_required/,
    );
    assert.equal(children[1].killed, false, 'Validation error must not kill active tunnel');
    assert.equal(mgr.getState().state, 'running');
    const namedState = await mgr.enable({
      provider: 'cloudflare-named',
      hostname: 'https://MCP.Example.com/ignored',
      cloudflareToken: 'cf_secret_token_never_in_argv',
    });
    assert.equal(namedState.state, 'running');
    assert.equal(namedState.stable, true);
    assert.equal(namedState.url, 'https://mcp.example.com');
    assert.equal(namedState.mcpUrl, 'https://mcp.example.com/mcp');
    const namedSpawn = children.at(-1)._meta;
    assert.equal(namedSpawn.args.some(a => String(a).includes('cf_secret_token')), false);
    assert.equal(namedSpawn.opts.env.TUNNEL_TOKEN, 'cf_secret_token_never_in_argv');
    assert.equal(fs.existsSync(path.join(dataDir, 'cloudflared-token.txt')), true);

    // 4. Tailscale Funnel parses DNSName and disable turns off funnel cleanly
    const tsState = await mgr.enable({ provider: 'tailscale-funnel' });
    assert.equal(tsState.state, 'running');
    assert.equal(tsState.stable, true);
    assert.equal(tsState.url, 'https://win-host.tail123.ts.net');
    assert.equal(tsState.mcpUrl, 'https://win-host.tail123.ts.net/mcp');

    // 5. disable({ clearSecrets: true }) turns off Tailscale funnel, removes cloudflared-token.txt, and stops active child
    const stopped = await mgr.disable({ clearSecrets: true });
    assert.equal(stopped.enabled, false);
    assert.equal(stopped.state, 'stopped');
    assert.equal(stopped.mcpUrl, '');
    assert.ok(tsCommands.some(a => a.includes('off')), 'Must turn off Tailscale Funnel on disable');
    assert.equal(fs.existsSync(path.join(dataDir, 'cloudflared-token.txt')), false);

    // 6. Cloudflare Workers Relay validates inputs, keeps prior active tunnel on validation/start error, saves secret with ACL, and cleans up on clearSecrets
    await mgr.enable({
      provider: 'cloudflare-named',
      hostname: 'mcp.example.com',
      cloudflareToken: 'cf_secret_before_worker_test',
    });
    const workerCalls = [];
    let failNextWorkerStart = true;
    const workerMgr = createPublicEndpointManager({
      dataDir,
      port: 39140,
      platform: 'win32',
      cloudflaredPath: fakeCloudflared,
      tailscalePath: 'fake-tailscale',
      spawn,
      spawnSync: (_exe, args) => (args[0] === 'status' ? { status: 0, stdout: '{}', stderr: '' } : { status: 0, stdout: '', stderr: '' }),
      createWorkerRelayClient: opts => {
        const entry = {
          opts,
          relayUrl: opts.relayUrl.replace(/\/mcp\/?$/i, ''),
          mcpUrl: `${opts.relayUrl.replace(/\/mcp\/?$/i, '')}/mcp`,
          stopped: false,
          async start() {
            if (failNextWorkerStart) {
              throw new Error('worker_relay_auth_failed: HTTP 401');
            }
            opts.onState?.({ state: 'running', error: '', detail: 'Worker Relay active' });
            return { url: this.relayUrl, mcpUrl: this.mcpUrl };
          },
          stop() {
            this.stopped = true;
          },
        };
        workerCalls.push(entry);
        return entry;
      },
    });
    const quickAgain = workerMgr.enable({ provider: 'cloudflare-quick' });
    await new Promise(r => setTimeout(r, 15));
    children.at(-1).stderr.emit('data', Buffer.from('https://keep-alive.trycloudflare.com\n'));
    await quickAgain;
    const activeQuickChild = children.at(-1);

    await assert.rejects(
      () => workerMgr.enable({ provider: 'cloudflare-worker', relayUrl: 'http://localhost:8787', relaySecret: 's'.repeat(40) }),
      /invalid_worker_relay_url/,
    );
    await assert.rejects(
      () => workerMgr.enable({ provider: 'cloudflare-worker', relayUrl: 'https://relay.example.workers.dev', relaySecret: 'short' }),
      /worker_relay_secret_required/,
    );
    await assert.rejects(
      () => workerMgr.enable({ provider: 'cloudflare-worker', relayUrl: 'https://relay.example.workers.dev', relaySecret: 'x'.repeat(40) }),
      /worker_relay_auth_failed/,
    );
    assert.equal(activeQuickChild.killed, false, 'Failed worker start must keep prior active tunnel alive');

    failNextWorkerStart = false;
    const wState1 = await workerMgr.enable({
      provider: 'cloudflare-worker',
      relayUrl: 'https://agent-continue-relay.example.workers.dev/mcp',
      relaySecret: 'worker_secret_never_saved_in_extension_1234',
    });
    assert.equal(wState1.enabled, true);
    assert.equal(wState1.provider, 'cloudflare-worker');
    assert.equal(wState1.state, 'running');
    assert.equal(wState1.stable, true);
    assert.equal(wState1.url, 'https://agent-continue-relay.example.workers.dev');
    assert.equal(wState1.mcpUrl, 'https://agent-continue-relay.example.workers.dev/mcp');
    const workerSecretPath = path.join(dataDir, 'worker-relay-secret.txt');
    assert.equal(fs.existsSync(workerSecretPath), true);
    assert.equal(fs.readFileSync(workerSecretPath, 'utf8').trim(), 'worker_secret_never_saved_in_extension_1234');

    // Re-enable without resupplying relaySecret reuses worker-relay-secret.txt
    const wState2 = await workerMgr.enable({
      provider: 'cloudflare-worker',
      relayUrl: 'https://agent-continue-relay.example.workers.dev',
    });
    assert.equal(wState2.state, 'running');
    assert.equal(workerCalls.at(-1).opts.relaySecret, 'worker_secret_never_saved_in_extension_1234');

    await workerMgr.disable({ clearSecrets: true });
    assert.equal(workerCalls.at(-1).stopped, true);
    assert.equal(fs.existsSync(workerSecretPath), false);

    // 7. Concurrent disable({ clearSecrets: true }) while client.start() is in flight must abort supersede & not recreate secret file
    let resolveDeferredStart;
    let deferredEntry;
    const raceMgr = createPublicEndpointManager({
      dataDir,
      port: 39140,
      platform: 'win32',
      cloudflaredPath: fakeCloudflared,
      tailscalePath: 'fake-tailscale',
      spawn,
      spawnSync: () => ({ status: 0, stdout: '{}', stderr: '' }),
      createWorkerRelayClient: opts => {
        deferredEntry = {
          opts,
          stopped: false,
          start() {
            return new Promise(resolve => {
              resolveDeferredStart = () => resolve({ url: opts.relayUrl, mcpUrl: `${opts.relayUrl}/mcp` });
            });
          },
          stop() {
            this.stopped = true;
          },
        };
        return deferredEntry;
      },
    });
    const inFlightEnable = raceMgr.enable({
      provider: 'cloudflare-worker',
      relayUrl: 'https://agent-continue-relay.example.workers.dev',
      relaySecret: 'worker_secret_race_test_minimum_32_characters',
    });
    await new Promise(r => setTimeout(r, 15));
    await raceMgr.disable({ clearSecrets: true });
    resolveDeferredStart();
    await assert.rejects(inFlightEnable, /public_endpoint_superseded/);
    assert.equal(deferredEntry.stopped, true);
    assert.equal(fs.existsSync(workerSecretPath), false, 'Superseded enable must not recreate deleted worker-relay-secret.txt');
    assert.equal(raceMgr.getState().enabled, false);
    assert.ok(updates.length >= 4);

    // 8. Overlapping enable B immediately stops in-flight pending client A; failed second attempt preserves existing active client state updates; secret write failure stops candidate client
    const lifeClients = [];
    let nextBehavior = 'defer-then-open';
    const lifeUpdates = [];
    const lifeMgr = createPublicEndpointManager({
      dataDir,
      port: 39140,
      platform: 'win32',
      cloudflaredPath: fakeCloudflared,
      tailscalePath: 'fake-tailscale',
      spawn,
      spawnSync: () => ({ status: 0, stdout: '{}', stderr: '' }),
      onUpdate: st => lifeUpdates.push(st),
      createWorkerRelayClient: opts => {
        const entry = {
          opts,
          stopped: false,
          resolveStart: null,
          behavior: nextBehavior,
          start() {
            if (this.behavior === 'reject') {
              return Promise.reject(new Error('worker_relay_auth_failed: bad secret'));
            }
            if (this.behavior === 'instant') {
              return Promise.resolve({ url: opts.relayUrl, mcpUrl: `${opts.relayUrl}/mcp` });
            }
            return new Promise(resolve => {
              this.resolveStart = () => resolve({ url: opts.relayUrl, mcpUrl: `${opts.relayUrl}/mcp` });
            });
          },
          stop() {
            this.stopped = true;
          },
        };
        lifeClients.push(entry);
        return entry;
      },
    });
    // 8a: In-flight enable A is stopped immediately when enable B begins (before A resolves)
    const enableA = lifeMgr.enable({
      provider: 'cloudflare-worker',
      relayUrl: 'https://agent-continue-relay.example.workers.dev',
      relaySecret: 'worker_secret_overlap_a_minimum_32_characters',
    });
    await new Promise(r => setTimeout(r, 15));
    const clientA = lifeClients[0];
    assert.equal(clientA.stopped, false);
    nextBehavior = 'instant';
    const enableB = lifeMgr.enable({
      provider: 'cloudflare-worker',
      relayUrl: 'https://agent-continue-relay.example.workers.dev',
      relaySecret: 'worker_secret_overlap_b_minimum_32_characters',
    });
    assert.equal(clientA.stopped, true, 'Superseded pending client A must be stopped immediately when enable B starts');
    const stB = await enableB;
    const clientB = lifeClients[1];
    assert.equal(stB.state, 'running');
    assert.equal(clientB.stopped, false);
    clientA.resolveStart?.();
    await assert.rejects(enableA, /public_endpoint_superseded/);

    // 8b: Failed second enable attempt keeps existing active clientB running & preserves its onState updates
    nextBehavior = 'reject';
    await assert.rejects(
      () => lifeMgr.enable({
        provider: 'cloudflare-worker',
        relayUrl: 'https://agent-continue-relay.example.workers.dev',
        relaySecret: 'wrong_secret_value_minimum_32_characters_long',
      }),
      /worker_relay_auth_failed/,
    );
    assert.equal(clientB.stopped, false, 'Failed second enable must keep active clientB running');
    clientB.opts.onState({ state: 'reconnecting', error: 'transient_drop', detail: 'Reconnecting...' });
    assert.equal(lifeMgr.getState().state, 'reconnecting');
    assert.equal(lifeMgr.getState().error, 'transient_drop');
    clientB.opts.onState({ state: 'running', error: '', detail: 'Recovered' });
    assert.equal(lifeMgr.getState().state, 'running');

    // 8c: Secret persistence failure stops newly started candidate client cleanly
    await lifeMgr.disable({ clearSecrets: true });
    assert.equal(clientB.stopped, true);
    nextBehavior = 'instant';
    fs.mkdirSync(workerSecretPath);
    await assert.rejects(
      () => lifeMgr.enable({
        provider: 'cloudflare-worker',
        relayUrl: 'https://agent-continue-relay.example.workers.dev',
        relaySecret: 'worker_secret_persist_fail_32_characters_long',
      }),
    );
    assert.equal(lifeClients.at(-1).stopped, true, 'Candidate client must be stopped if saving secret throws');
    fs.rmSync(workerSecretPath, { recursive: true, force: true });
  } finally {
    await mgr.stop({ clearSecrets: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('createPublicEndpointManager supports auto-failover standby, dual-active zero-quota backups, and fail-closed cleanup', async () => {
  const dataDir = makeTempDir('ac-public-failover-');
  const fakeCloudflared = path.join(dataDir, 'fake-cloudflared.exe');
  fs.writeFileSync(fakeCloudflared, 'stub', 'utf8');
  const { spawn, children } = makeFakeSpawn();
  const tsCommands = [];
  let workerClient = null;
  let tick = 5000;

  const mgr = createPublicEndpointManager({
    dataDir,
    port: 39140,
    platform: 'win32',
    cloudflaredPath: fakeCloudflared,
    tailscalePath: 'fake-tailscale',
    spawn,
    spawnSync: (_exe, args) => {
      if (args[0] === 'status') {
        return { status: 0, stdout: JSON.stringify({ Self: { DNSName: 'pc-backup.tail99.ts.net.' } }), stderr: '' };
      }
      if (args[0] === 'funnel') {
        tsCommands.push(args);
        return { status: 0, stdout: 'Funnel OK', stderr: '' };
      }
      return { status: 1, stdout: '', stderr: 'unexpected' };
    },
    now: () => {
      tick += 50;
      return tick;
    },
    initialBackoffMs: 15,
    maxBackoffMs: 40,
    quickTunnelTimeoutMs: 60,
    namedStandDownMs: 40,
    failoverStandDownDelayMs: 0,
    createWorkerRelayClient: opts => {
      workerClient = {
        opts,
        stopped: false,
        async start() {
          opts.onState?.({ state: 'running', error: '', consecutiveFailures: 0, lastHttpStatus: null, detail: 'Online' });
          return { url: opts.relayUrl, mcpUrl: `${opts.relayUrl}/mcp` };
        },
        stop() {
          this.stopped = true;
        },
      };
      return workerClient;
    },
  });

  try {
    // 1. Same backup provider as primary rejects
    await assert.rejects(
      () => mgr.enable({ provider: 'cloudflare-quick', backupProvider: 'cloudflare-quick' }),
      /backup_provider_matches_primary/,
    );
    await assert.rejects(
      () => mgr.enable({ provider: 'tailscale-funnel', backupProvider: 'tailscale-funnel' }),
      /backup_provider_matches_primary/,
    );

    // 2. Worker primary + Quick Tunnel auto-failover: immediate trigger on 429 & stand-down on recovery
    const stInit = await mgr.enable({
      provider: 'cloudflare-worker',
      relayUrl: 'https://relay.example.workers.dev',
      relaySecret: 'failover_test_worker_secret_minimum_32_chars',
      backupProvider: 'cloudflare-quick',
      failoverThreshold: 3,
    });
    assert.equal(stInit.state, 'running');
    assert.equal(stInit.backup.enabled, true);
    assert.equal(stInit.backup.provider, 'cloudflare-quick');
    assert.equal(stInit.backup.mode, 'auto-failover');
    assert.equal(stInit.backup.state, 'standby');

    // 1 and 2 non-429 failures keep Quick Tunnel in standby
    workerClient.opts.onState({ state: 'starting', error: '', consecutiveFailures: 1, lastHttpStatus: null });
    assert.equal(mgr.getState().backup.state, 'standby');
    workerClient.opts.onState({ state: 'starting', error: '', consecutiveFailures: 2, lastHttpStatus: null });
    assert.equal(mgr.getState().backup.state, 'standby');

    // 3rd consecutive failure triggers Quick Tunnel failover
    workerClient.opts.onState({ state: 'starting', error: '', consecutiveFailures: 3, lastHttpStatus: 502 });
    await new Promise(r => setTimeout(r, 15));
    const failoverProc1 = children.at(-1);
    failoverProc1.stderr.emit('data', Buffer.from('https://standby-1.trycloudflare.com\n'));
    await new Promise(r => setTimeout(r, 15));
    assert.equal(mgr.getState().backup.state, 'running');
    assert.equal(mgr.getState().backup.activeFailover, true);
    assert.equal(mgr.getState().backup.mcpUrl, 'https://standby-1.trycloudflare.com/mcp');

    // Primary recovers -> auto-standdown stops failover child & returns to standby
    workerClient.opts.onState({ state: 'running', error: '', consecutiveFailures: 0, lastHttpStatus: null });
    assert.equal(failoverProc1.killed, true);
    assert.equal(mgr.getState().backup.state, 'standby');
    assert.equal(mgr.getState().backup.activeFailover, false);
    assert.equal(mgr.getState().backup.mcpUrl, '');

    // HTTP 429 triggers failover on the very first failure
    workerClient.opts.onState({ state: 'starting', error: 'worker_relay_quota_exceeded', consecutiveFailures: 1, lastHttpStatus: 429 });
    await new Promise(r => setTimeout(r, 15));
    const failoverProc2 = children.at(-1);
    failoverProc2.stderr.emit('data', Buffer.from('https://quota-backup.trycloudflare.com\n'));
    await new Promise(r => setTimeout(r, 15));
    assert.equal(mgr.getState().backup.state, 'running');
    assert.equal(mgr.getState().backup.mcpUrl, 'https://quota-backup.trycloudflare.com/mcp');

    // 3. Dual-active Worker + Tailscale Funnel -> both active, disable({ clearSecrets: true }) turns off Funnel too
    const stTsDual = await mgr.enable({
      provider: 'cloudflare-worker',
      relayUrl: 'https://relay.example.workers.dev',
      backupProvider: 'tailscale-funnel',
    });
    assert.equal(failoverProc2.killed, true);
    assert.equal(stTsDual.state, 'running');
    assert.equal(stTsDual.backup.provider, 'tailscale-funnel');
    assert.equal(stTsDual.backup.mode, 'dual-active');
    assert.equal(stTsDual.backup.state, 'running');
    assert.equal(stTsDual.backup.mcpUrl, 'https://pc-backup.tail99.ts.net/mcp');

    // 4. Dual-active Worker + Named Tunnel -> disable({ clearSecrets: true }) cleans everything fail-closed
    const stNamedDual = await mgr.enable({
      provider: 'cloudflare-worker',
      relayUrl: 'https://relay.example.workers.dev',
      backupProvider: 'cloudflare-named',
      backupHostname: 'backup.example.com',
      backupCloudflareToken: 'cf_backup_token_never_exposed',
    });
    assert.ok(tsCommands.some(a => a.includes('off')), 'Switching away from Tailscale backup must turn off Funnel');
    assert.equal(stNamedDual.backup.provider, 'cloudflare-named');
    assert.equal(stNamedDual.backup.mode, 'dual-active');
    assert.equal(stNamedDual.backup.state, 'running');
    assert.equal(stNamedDual.backup.mcpUrl, 'https://backup.example.com/mcp');
    const namedBackupProc = children.at(-1);

    await mgr.disable({ clearSecrets: true });
    assert.equal(namedBackupProc.killed, true);
    assert.equal(fs.existsSync(path.join(dataDir, 'cloudflared-token.txt')), false);
    assert.equal(fs.existsSync(path.join(dataDir, 'worker-relay-secret.txt')), false);
    assert.equal(mgr.getState().backup.state, 'stopped');

    // 5. Failed primary Quick Tunnel start must NOT activate backup
    const failPrimaryP = mgr.enable({
      provider: 'cloudflare-quick',
      backupProvider: 'tailscale-funnel',
    });
    await new Promise(r => setTimeout(r, 15));
    children.at(-1).emit('exit', 1);
    await assert.rejects(failPrimaryP, /cloudflared_exited/);
    assert.equal(mgr.getState().backup.state, 'stopped');

    // 6. Named Tunnel crash loop activates Quick Tunnel failover and keeps it active across transient restart crashes
    await mgr.enable({
      provider: 'cloudflare-named',
      hostname: 'primary.example.com',
      cloudflareToken: 'cf_primary_named_tok',
      backupProvider: 'cloudflare-quick',
      failoverThreshold: 2,
    });
    const named1 = children.at(-1);
    named1.emit('exit', 1);
    assert.equal(mgr.getState().backup.state, 'standby');
    await new Promise(r => setTimeout(r, 25));
    const named2 = children.at(-1);
    named2.emit('exit', 1);
    await new Promise(r => setTimeout(r, 15));
    const quickOverNamed = children.at(-1);
    quickOverNamed.stderr.emit('data', Buffer.from('https://over-named.trycloudflare.com\n'));
    await new Promise(r => setTimeout(r, 25));
    assert.equal(mgr.getState().backup.state, 'running');
    // Respawned named3 exits right away (< 40ms) -> failover stays running; named4 stays alive > 40ms -> stands down
    const named3 = children.findLast(p => p._meta.args.includes('run'));
    named3.emit('exit', 1);
    assert.equal(mgr.getState().backup.state, 'running');
    await new Promise(r => setTimeout(r, 120));
    assert.equal(quickOverNamed.killed, true);
    assert.equal(mgr.getState().backup.state, 'standby');

    // 7. Failover grace cooldown keeps active backup Quick Tunnel alive across primary recovery window
    let cooldownWorker = null;
    const cooldownMgr = createPublicEndpointManager({
      dataDir,
      port: 39140,
      platform: 'win32',
      cloudflaredPath: fakeCloudflared,
      spawn,
      initialBackoffMs: 15,
      maxBackoffMs: 40,
      quickTunnelTimeoutMs: 60,
      failoverStandDownDelayMs: 120,
      createWorkerRelayClient: opts => {
        cooldownWorker = {
          opts,
          async start() {
            opts.onState?.({ state: 'running', error: '', consecutiveFailures: 0, lastHttpStatus: null, detail: 'Online' });
            return { url: opts.relayUrl, mcpUrl: `${opts.relayUrl}/mcp` };
          },
          stop() {},
        };
        return cooldownWorker;
      },
    });
    try {
      await cooldownMgr.enable({
        provider: 'cloudflare-worker',
        relayUrl: 'https://cooldown.example.workers.dev',
        relaySecret: 'failover_cooldown_worker_secret_32_chars',
        backupProvider: 'cloudflare-quick',
        failoverThreshold: 2,
      });
      cooldownWorker.opts.onState({ state: 'starting', error: '429', consecutiveFailures: 1, lastHttpStatus: 429 });
      await new Promise(r => setTimeout(r, 15));
      const warmBackupProc = children.at(-1);
      warmBackupProc.stderr.emit('data', Buffer.from('https://warm-grace.trycloudflare.com\n'));
      await new Promise(r => setTimeout(r, 15));
      assert.equal(cooldownMgr.getState().backup.state, 'running');

      // Primary recovers: backup must stay alive during the 120ms cooldown window
      cooldownWorker.opts.onState({ state: 'running', error: '', consecutiveFailures: 0, lastHttpStatus: null });
      await new Promise(r => setTimeout(r, 40));
      assert.equal(warmBackupProc.killed, false, 'Active backup must stay warm during grace cooldown');
      assert.equal(cooldownMgr.getState().backup.state, 'running');

      // After cooldown expires with healthy primary, backup stands down cleanly
      await new Promise(r => setTimeout(r, 140));
      assert.equal(warmBackupProc.killed, true);
      assert.equal(cooldownMgr.getState().backup.state, 'standby');
    } finally {
      await cooldownMgr.stop({ clearSecrets: true });
    }
  } finally {
    await mgr.stop({ clearSecrets: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Phase 8: public-endpoint classifies TUN Fake-IP (198.18.0.0/15) and Cloudflare 429/Error 1033 failures', async () => {
  const dataDir = makeTempDir('ac-public-diag-');
  const fakeCloudflared = path.join(dataDir, process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
  fs.writeFileSync(fakeCloudflared, 'fake', 'utf8');
  const { spawn, children } = makeFakeSpawn();

  const mgr = createPublicEndpointManager({
    dataDir,
    port: 39140,
    platform: 'win32',
    cloudflaredPath: fakeCloudflared,
    spawn,
    initialBackoffMs: 25,
    maxBackoffMs: 60,
    quickTunnelTimeoutMs: 120,
  });

  try {
    // 1. TUN Fake-IP output classification
    const pEnable1 = mgr.enable({ provider: 'cloudflare-quick' });
    await new Promise(r => setTimeout(r, 10));
    const proc1 = children.at(-1);
    proc1.stderr.emit('data', Buffer.from('ERR failed to dial origin dial tcp 198.18.0.15:443 fake-ip clash tun\n'));
    proc1.emit('exit', 1);
    await assert.rejects(pEnable1);
    assert.equal(mgr.getState().error, 'cloudflared_tun_fake_ip');

    // 2. Cloudflare Error 1033 / 429 classification
    const pEnable2 = mgr.enable({ provider: 'cloudflare-quick' });
    await new Promise(r => setTimeout(r, 10));
    const proc2 = children.at(-1);
    proc2.stderr.emit('data', Buffer.from('error code: 1033 Unable to resolve tunnel · 429 Too Many Requests\n'));
    proc2.emit('exit', 1);
    await assert.rejects(pEnable2);
    assert.equal(mgr.getState().error, 'cloudflared_rate_limited');
  } finally {
    await mgr.stop({ clearSecrets: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Zero-CF Tailscale Funnel parser extracts only login.tailscale.com enable URLs and clears on success', async () => {
  assert.equal(
    parseTailscaleFunnelEnableUrl('Funnel is not enabled. Visit https://login.tailscale.com/f/funnel?node=n123.).'),
    'https://login.tailscale.com/f/funnel?node=n123',
  );
  assert.equal(parseTailscaleFunnelEnableUrl('Visit https://evil.example/f/funnel?node=n1'), '');
  assert.equal(parseTailscaleFunnelEnableUrl('Visit http://login.tailscale.com/f/funnel?node=n1'), '');
  const diag = diagnoseTailscaleFailure('To allow, visit:\nhttps://login.tailscale.com/f/funnel?node=nXYZ\n');
  assert.equal(diag.code, 'tailscale_funnel_not_enabled');
  assert.equal(diag.enableUrl, 'https://login.tailscale.com/f/funnel?node=nXYZ');

  const dataDir = makeTempDir('ac-ts-funnel-');
  let funnelEnabledOnTailnet = false;
  const mgr = createPublicEndpointManager({
    dataDir,
    port: 39140,
    platform: 'win32',
    tailscalePath: 'fake-tailscale',
    spawnSync: (_exe, args) => {
      if (args[0] === 'status') {
        return { status: 0, stdout: JSON.stringify({ Self: { DNSName: 'zero-cf-pc.tail88.ts.net.' } }), stderr: '' };
      }
      if (args[0] === 'funnel' && args[1] === '--bg') {
        if (!funnelEnabledOnTailnet) {
          return { status: 1, stdout: '', stderr: 'Funnel is not enabled on your tailnet. Visit https://login.tailscale.com/f/funnel?node=abc123.' };
        }
        return { status: 0, stdout: 'Available on the internet: https://zero-cf-pc.tail88.ts.net', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  try {
    await assert.rejects(() => mgr.enable({ provider: 'tailscale-funnel' }), /tailscale_funnel_not_enabled/);
    assert.equal(mgr.getState().error, 'tailscale_funnel_not_enabled');
    assert.equal(mgr.getState().enableUrl, 'https://login.tailscale.com/f/funnel?node=abc123');

    funnelEnabledOnTailnet = true;
    const running = await mgr.enable({ provider: 'tailscale-funnel' });
    assert.equal(running.state, 'running');
    assert.equal(running.mcpUrl, 'https://zero-cf-pc.tail88.ts.net/mcp');
    assert.equal(running.enableUrl, '');
  } finally {
    await mgr.stop({ clearSecrets: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
