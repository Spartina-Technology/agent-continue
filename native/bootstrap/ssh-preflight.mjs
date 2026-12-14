import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

function stripComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble) return line.slice(0, i);
  }
  return line;
}

function splitTokens(line) {
  const tokens = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && (/\s/.test(ch) || (tokens.length === 1 && ch === '=' && !current))) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    if (tokens.length === 0 && ch === '=' && !inSingle && !inDouble) {
      if (current) tokens.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

export function parseSshConfig(text) {
  if (typeof text !== 'string' || !text) return [];
  const entries = [];
  let active = null;
  let ignoreBlock = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const cleaned = stripComment(rawLine).trim();
    if (!cleaned) continue;
    const tokens = splitTokens(cleaned);
    if (tokens.length < 2) continue;
    const keyword = tokens[0].toLowerCase();
    const values = tokens.slice(1);

    if (keyword === 'match') {
      active = null;
      ignoreBlock = true;
      continue;
    }
    if (keyword === 'host') {
      const concrete = values.filter(alias => alias && !/[*?]|^!/.test(alias));
      if (!concrete.length) {
        active = null;
        ignoreBlock = true;
        continue;
      }
      ignoreBlock = false;
      active = {
        aliases: concrete,
        hostName: null,
        port: 22,
        user: null,
        hasIdentityFile: false,
        proxyJump: null,
        hasProxyCommand: false,
      };
      entries.push(active);
      continue;
    }
    if (ignoreBlock || !active) continue;
    const value = values.join(' ');
    if (keyword === 'hostname' && active.hostName === null) active.hostName = values[0];
    else if (keyword === 'port' && !active.portSet) {
      const parsed = Number(values[0]);
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
        active.port = parsed;
        active.portSet = true;
      }
    } else if (keyword === 'user' && active.user === null) active.user = values[0];
    else if (keyword === 'identityfile' && !active.identitySet) {
      active.hasIdentityFile = Boolean(value) && value.toLowerCase() !== 'none';
      active.identitySet = true;
    } else if (keyword === 'proxyjump' && !active.proxyJumpSet) {
      active.proxyJump = value.toLowerCase() === 'none' ? null : value;
      active.proxyJumpSet = true;
    } else if (keyword === 'proxycommand' && !active.proxyCommandSet) {
      active.hasProxyCommand = value.toLowerCase() !== 'none';
      active.proxyCommandSet = true;
    }
  }

  const hosts = [];
  const seenAliases = new Set();
  for (const group of entries) {
    for (const alias of group.aliases) {
      if (seenAliases.has(alias)) continue;
      seenAliases.add(alias);
      hosts.push({
        alias,
        hostName: group.hostName || alias,
        port: group.port,
        user: group.user,
        hasIdentityFile: group.hasIdentityFile,
        hasProxyJump: Boolean(group.proxyJump),
        proxyJump: group.proxyJump,
        hasProxyCommand: group.hasProxyCommand,
      });
    }
  }
  return hosts;
}

export function detectSshExecutable({
  platform = process.platform,
  env = process.env,
  allowPathLookup = true,
  existsSync = fs.existsSync,
  runSync = spawnSync,
} = {}) {
  if (platform === 'win32') {
    const systemRoot = env.SystemRoot || 'C:\\Windows';
    const defaultExe = path.win32.join(systemRoot, 'System32', 'OpenSSH', 'ssh.exe');
    if (existsSync(defaultExe)) return { available: true, path: defaultExe };
    if (!allowPathLookup) return { available: false, path: null };
    const lookup = runSync('where.exe', ['ssh'], {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 3000,
    });
    if (lookup?.status === 0 && typeof lookup.stdout === 'string') {
      const first = lookup.stdout.split(/\r?\n/).map(line => line.trim()).find(Boolean);
      if (first) return { available: true, path: first };
    }
    return { available: false, path: null };
  }

  const lookup = runSync('which', ['ssh'], {
    encoding: 'utf8',
    shell: false,
    timeout: 3000,
  });
  if (lookup?.status === 0 && typeof lookup.stdout === 'string') {
    const first = lookup.stdout.split(/\r?\n/).map(line => line.trim()).find(Boolean);
    if (first) return { available: true, path: first };
  }
  return { available: false, path: null };
}

export function inspectWindowsSshAgentService({ env = process.env, runSync = spawnSync } = {}) {
  const systemRoot = env.SystemRoot || 'C:\\Windows';
  const powershell = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "try { $service = Get-Service -Name 'ssh-agent' } catch { if ($_.FullyQualifiedErrorId -like 'NoServiceFoundForGivenName,*') { 'not-installed'; return }; exit 1 }",
    "if ($service.Status -eq 'Running') { 'running' } elseif ($service.StartType -eq 'Disabled') { 'disabled' } elseif ($service.Status -eq 'Stopped') { 'stopped' } else { 'not-running' }",
  ].join('; ');
  try {
    const result = runSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8', shell: false, windowsHide: true, timeout: 5000, maxBuffer: 4096,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const state = result?.stdout?.trim();
    if (!result?.error && result?.status === 0 && ['running', 'disabled', 'stopped', 'not-running', 'not-installed'].includes(state)) return { state };
  } catch { /* A failed local query is not an absent service. */ }
  return { state: 'unverified' };
}

export function inspectEasyConnectVnic({
  platform = process.platform,
  env = process.env,
  runSync = spawnSync,
} = {}) {
  if (platform !== 'win32') {
    return { platform, inspectionAvailable: false, anyConnected: false, adapters: [] };
  }
  const systemRoot = env.SystemRoot || 'C:\\Windows';
  const powershell = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = '$items = @(Get-CimInstance Win32_NetworkAdapter | Where-Object { $_.Name -like "*Sangfor*" -or $_.NetConnectionID -like "*EasyConnect*" } | Select-Object Name,NetConnectionID,NetConnectionStatus); $items | ConvertTo-Json -Compress';
  const res = runSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 5000,
  });
  if (res?.error || res?.status !== 0 || typeof res?.stdout !== 'string') {
    return { platform: 'win32', inspectionAvailable: false, anyConnected: false, adapters: [] };
  }
  const raw = res.stdout.trim();
  if (!raw) {
    return { platform: 'win32', inspectionAvailable: true, anyConnected: false, adapters: [] };
  }
  try {
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    const adapters = list.filter(Boolean).map(item => {
      const code = Number.isInteger(item.NetConnectionStatus) ? item.NetConnectionStatus : null;
      return {
        name: typeof item.Name === 'string' ? item.Name : null,
        netConnectionId: typeof item.NetConnectionID === 'string' ? item.NetConnectionID : null,
        netConnectionStatus: code,
        // WMI Win32_NetworkAdapter uses integer 2 for Connected (not string "Connected").
        connected: code === 2,
      };
    });
    return {
      platform: 'win32',
      inspectionAvailable: true,
      anyConnected: adapters.some(adapter => adapter.connected),
      adapters,
    };
  } catch {
    return { platform: 'win32', inspectionAvailable: false, anyConnected: false, adapters: [] };
  }
}

export function probeTcpPort(host, port, { timeoutMs = 1500, connect = net.createConnection } = {}) {
  if (typeof host !== 'string' || !host.trim() || /\s|[\x00-\x1f]/.test(host)
      || !Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.resolve({ host: String(host ?? ''), port, reachable: false, latencyMs: null, reason: 'invalid_target' });
  }
  const started = Date.now();
  return new Promise(resolve => {
    let settled = false;
    let socket;
    const finish = (reachable, reason) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket?.destroy(); } catch {}
      resolve({ host, port, reachable, latencyMs: Date.now() - started, reason });
    };
    const timer = setTimeout(() => finish(false, 'timeout'), timeoutMs);
    try {
      socket = connect({ host, port });
      socket.once('connect', () => finish(true, 'connected'));
      socket.once('error', error => {
        const code = error?.code === 'ECONNREFUSED' ? 'refused' : error?.code === 'ENOTFOUND' ? 'dns_not_found' : 'error';
        finish(false, code);
      });
    } catch {
      finish(false, 'error');
    }
  });
}

function lookupWindowsDefaultRoutes(runSync = spawnSync) {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const powershell = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    "$prefixes = @('0.0.0.0/0', '0.0.0.0/1', '128.0.0.0/1', '::/0')",
    "$ifaces = @{}; foreach ($i in @(Get-NetIPInterface -ErrorAction SilentlyContinue)) { $ifaces[[string]$i.InterfaceIndex + '|' + [string]$i.AddressFamily] = [int]$i.InterfaceMetric }",
    '$routes = @(Get-NetRoute -ErrorAction SilentlyContinue | Where-Object { $prefixes -contains $_.DestinationPrefix } | ForEach-Object {',
    '  $k = [string]$_.InterfaceIndex + \'|\' + [string]$_.AddressFamily',
    '  $im = if ($ifaces.ContainsKey($k)) { $ifaces[$k] } else { 0 }',
    '  [pscustomobject]@{ DestinationPrefix = $_.DestinationPrefix; InterfaceAlias = $_.InterfaceAlias; EffectiveMetric = ([int]$_.RouteMetric + $im) }',
    '})',
    '$routes | ConvertTo-Json -Compress',
  ].join('; ');
  try {
    const result = runSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8', shell: false, windowsHide: true, timeout: 5000,
    });
    if (result?.error || result?.status !== 0 || typeof result.stdout !== 'string') return null;
    const trimmed = result.stdout.trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed);
    const items = Array.isArray(parsed) ? parsed : [parsed];
    return items.filter(item => item && typeof item.DestinationPrefix === 'string' &&
      typeof item.InterfaceAlias === 'string' && Number.isFinite(Number(item.EffectiveMetric)));
  } catch {
    return null;
  }
}

export function inspectEasyConnectSplitRouting({
  platform = process.platform,
  easyConnectVnic,
  runDefaultRouteCommand = spawnSync,
} = {}) {
  if (platform !== 'win32') {
    return { inspected: true, defaultRouteUsesEasyConnect: false, matchingAliases: [] };
  }
  if (!easyConnectVnic?.inspectionAvailable) {
    return { inspected: true, defaultRouteUsesEasyConnect: null, matchingAliases: [] };
  }
  if (!easyConnectVnic.anyConnected) {
    return { inspected: true, defaultRouteUsesEasyConnect: false, matchingAliases: [] };
  }
  const routes = lookupWindowsDefaultRoutes(runDefaultRouteCommand);
  if (routes === null) {
    return { inspected: true, defaultRouteUsesEasyConnect: null, matchingAliases: [] };
  }
  const connectedAliases = new Set(
    (easyConnectVnic.adapters ?? [])
      .filter(adapter => adapter?.connected && typeof adapter.netConnectionId === 'string' && adapter.netConnectionId.trim())
      .map(adapter => adapter.netConnectionId.trim().toLowerCase()),
  );
  const byPrefix = new Map();
  for (const route of routes) {
    const prefix = route.DestinationPrefix.trim();
    const alias = route.InterfaceAlias.trim().toLowerCase();
    const metric = Number(route.EffectiveMetric);
    if (!prefix || !alias) continue;
    const current = byPrefix.get(prefix);
    if (!current || metric < current.metric) {
      byPrefix.set(prefix, { metric, aliases: new Set([alias]) });
    } else if (metric === current.metric) {
      current.aliases.add(alias);
    }
  }
  const matched = new Set();
  for (const winner of byPrefix.values()) {
    for (const alias of winner.aliases) {
      if (connectedAliases.has(alias)) matched.add(alias);
    }
  }
  const matchingAliases = [...matched].sort();
  return {
    inspected: true,
    defaultRouteUsesEasyConnect: matchingAliases.length > 0,
    matchingAliases,
  };
}

function parseProxyJumpFirstHop(proxyJump) {
  if (typeof proxyJump !== 'string' || !proxyJump.trim()) return null;
  const firstHop = proxyJump.split(',')[0].trim();
  if (!firstHop || firstHop.toLowerCase() === 'none' || /[\s\x00-\x1f]/.test(firstHop)) return null;
  let hostPort = firstHop;
  const atIndex = hostPort.lastIndexOf('@');
  if (atIndex !== -1) {
    const userPart = hostPort.slice(0, atIndex);
    hostPort = hostPort.slice(atIndex + 1);
    if (!userPart || !hostPort || userPart.startsWith('-')) return null;
  }
  let hopHost = '';
  let hopPort = null;
  if (hostPort.startsWith('[')) {
    const bracketMatch = /^\[([^\]]+)\](?::(\d+))?$/.exec(hostPort);
    if (!bracketMatch) return null;
    hopHost = bracketMatch[1].trim();
    if (bracketMatch[2] !== undefined) {
      const parsedPort = Number(bracketMatch[2]);
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) return null;
      hopPort = parsedPort;
    }
  } else {
    const colonCount = (hostPort.match(/:/g) || []).length;
    if (colonCount === 1) {
      const colonIdx = hostPort.indexOf(':');
      hopHost = hostPort.slice(0, colonIdx).trim();
      const portStr = hostPort.slice(colonIdx + 1).trim();
      if (!/^\d+$/.test(portStr)) return null;
      const parsedPort = Number(portStr);
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) return null;
      hopPort = parsedPort;
    } else {
      hopHost = hostPort.trim();
    }
  }
  if (!hopHost || hopHost.startsWith('-') || /[\s\x00-\x1f]/.test(hopHost)) return null;
  return { raw: firstHop, host: hopHost, port: hopPort };
}

export function resolveJumpRoutes(hosts, probes) {
  const hostList = Array.isArray(hosts) ? hosts : [];
  const probeList = Array.isArray(probes) ? probes : [];

  const aliasMap = new Map();
  for (const item of hostList) {
    if (!item || typeof item.alias !== 'string') continue;
    const key = item.alias.trim().toLowerCase();
    if (key && !aliasMap.has(key)) aliasMap.set(key, item);
  }

  const probeMap = new Map();
  for (const probe of probeList) {
    if (!probe || typeof probe.host !== 'string' || !probe.host.trim() || !Number.isInteger(probe.port)) continue;
    const key = `${probe.host.trim().toLowerCase()}:${probe.port}`;
    const existing = probeMap.get(key);
    if (!existing || (existing.reachable !== true && probe.reachable === true)) {
      probeMap.set(key, probe);
    }
  }

  const jumpRoutes = [];
  for (const item of hostList) {
    if (!item || !item.hasProxyJump || !item.proxyJump) continue;
    const visited = new Set();
    if (typeof item.alias === 'string' && item.alias.trim()) {
      visited.add(item.alias.trim().toLowerCase());
    }
    const hops = [];
    const initialHop = parseProxyJumpFirstHop(item.proxyJump);
    let currentJump = item.proxyJump;
    let resolved = null;
    let failureReason = null;

    for (let depth = 0; depth < 8; depth++) {
      const parsed = parseProxyJumpFirstHop(currentJump);
      if (!parsed) {
        failureReason = 'invalid_proxy_jump';
        break;
      }
      const hopKey = parsed.host.toLowerCase();
      if (visited.has(hopKey)) {
        failureReason = 'proxy_jump_cycle';
        break;
      }
      visited.add(hopKey);
      hops.push(parsed.host);

      const hopEntry = aliasMap.get(hopKey);
      if (!hopEntry) {
        const candidatePort = parsed.port ?? 22;
        const directProbe = probeMap.get(`${hopKey}:${candidatePort}`);
        if (directProbe) {
          resolved = {
            bastionAlias: null,
            bastionHost: parsed.host,
            bastionPort: candidatePort,
            probe: directProbe,
          };
        } else {
          failureReason = 'unconfigured_jump_hop';
        }
        break;
      }

      if (hopEntry.hasProxyCommand) {
        failureReason = 'bastion_uses_proxy_command';
        break;
      }

      if (hopEntry.hasProxyJump && hopEntry.proxyJump) {
        currentJump = hopEntry.proxyJump;
        continue;
      }

      const bastionHost = hopEntry.hostName || hopEntry.alias;
      const bastionPort = parsed.port ?? hopEntry.port ?? 22;
      const probe = probeMap.get(`${String(bastionHost).toLowerCase()}:${bastionPort}`);
      resolved = {
        bastionAlias: hopEntry.alias,
        bastionHost,
        bastionPort,
        probe,
      };
      break;
    }

    if (!resolved && !failureReason) {
      failureReason = 'proxy_jump_max_depth';
    }

    let status;
    let reason;
    if (resolved) {
      if (resolved.probe?.reachable === true) {
        status = 'jump-hop-reachable';
        reason = 'bastion_reachable';
      } else if (resolved.probe && resolved.probe.reachable === false) {
        status = 'jump-hop-unreachable';
        reason = resolved.probe.reason || 'bastion_unreachable';
      } else {
        status = 'jump-hop-unconfigured';
        reason = 'bastion_not_probed';
      }
    } else {
      status = 'jump-hop-unconfigured';
      reason = failureReason;
    }

    jumpRoutes.push({
      alias: item.alias,
      host: item.hostName,
      port: item.port,
      proxyJump: item.proxyJump,
      firstHop: initialHop?.raw ?? null,
      bastionAlias: resolved?.bastionAlias ?? null,
      bastionHost: resolved?.bastionHost ?? null,
      bastionPort: resolved?.bastionPort ?? null,
      hops,
      status,
      reason,
    });
  }

  return jumpRoutes;
}

function lookupWindowsRouteAlias(ipv4, runSync = spawnSync) {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const powershell = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = `$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; $routes = @(Find-NetRoute -RemoteIPAddress '${ipv4}' | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_NetRoute' }); if ($routes.Count -eq 1) { $routes[0].InterfaceAlias | ConvertTo-Json -Compress }`;
  try {
    const result = runSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8', shell: false, windowsHide: true, timeout: 5000,
    });
    if (result?.error || result?.status !== 0 || typeof result.stdout !== 'string') return null;
    const alias = JSON.parse(result.stdout.trim());
    return typeof alias === 'string' && alias.trim() ? alias.trim().toLowerCase() : null;
  } catch {
    return null;
  }
}

export async function runSshPreflight(options = {}) {
  const platform = options.platform ?? process.platform;
  const requireEasyConnect = options.requireEasyConnect === true;
  const localOnly = options.localOnly === true;
  if (localOnly && (platform !== 'win32' || options.targetPort !== undefined || options.timeoutMs !== undefined ||
      options.sshConfigPath !== undefined || (options.targetHost !== undefined && !requireEasyConnect))) {
    throw new Error('invalid_arguments');
  }
  if (requireEasyConnect && (platform !== 'win32' || !net.isIPv4(options.targetHost))) {
    throw new Error('invalid_arguments');
  }
  const timeoutMs = options.timeoutMs ?? 1500;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 200 || timeoutMs > 10000) {
    throw new Error('invalid_arguments');
  }
  if (options.targetHost !== undefined) {
    if (typeof options.targetHost !== 'string' || !options.targetHost.trim() || /\s|[\x00-\x1f]/.test(options.targetHost)) {
      throw new Error('invalid_arguments');
    }
  }
  const targetPort = options.targetPort ?? 22;
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    throw new Error('invalid_arguments');
  }

  const checkSsh = options.checkSsh ?? detectSshExecutable;
  const checkVnic = options.checkVnic ?? inspectEasyConnectVnic;
  const probeFn = options.probeTcp ?? probeTcpPort;
  const readConfigFile = options.readFileSync ?? fs.readFileSync;
  const configExists = options.existsSync ?? fs.existsSync;

  const sshExecutable = checkSsh({ platform, allowPathLookup: !localOnly });
  const easyConnectVnic = checkVnic({ platform });
  const checkSplitRouting = options.checkSplitRouting === true || typeof options.runDefaultRouteCommand === 'function';
  const splitRouting = checkSplitRouting
    ? inspectEasyConnectSplitRouting({ platform, easyConnectVnic, runDefaultRouteCommand: options.runDefaultRouteCommand })
    : null;
  const splitWarnings = splitRouting?.defaultRouteUsesEasyConnect === true ? ['easyconnect_default_route_not_split'] : [];

  let routeBlocker;
  if (requireEasyConnect) {
    if (!easyConnectVnic.inspectionAvailable) {
      routeBlocker = 'easyconnect_route_unverified';
    } else if (!easyConnectVnic.anyConnected) {
      routeBlocker = 'easyconnect_vnic_disconnected';
    } else {
      const alias = lookupWindowsRouteAlias(options.targetHost, options.runRouteCommand);
      if (alias === null) {
        routeBlocker = 'easyconnect_route_unverified';
      } else if (!easyConnectVnic.adapters.some(adapter =>
        adapter.connected && adapter.netConnectionId?.trim().toLowerCase() === alias)) {
        routeBlocker = 'easyconnect_route_mismatch';
      }
    }
  }

  if (localOnly) {
    const { state } = (options.checkSshAgent ?? inspectWindowsSshAgentService)();
    const blockers = [];
    if (!sshExecutable.available) blockers.push('windows_openssh_client_missing');
    if (state !== 'running') blockers.push('windows_ssh_agent_service_' + state.replaceAll('-', '_'));
    if (routeBlocker) blockers.push(routeBlocker);
    else if (!requireEasyConnect) {
      if (!easyConnectVnic.inspectionAvailable) blockers.push('easyconnect_vnic_unverified');
      else if (!easyConnectVnic.anyConnected) blockers.push('easyconnect_vnic_disconnected');
    }
    return {
      ok: true, command: 'ssh-preflight', mode: 'local-only', platform,
      systemOpenSshAvailable: sshExecutable.available,
      windowsSshAgentService: state,
      easyConnectVnicConnected: easyConnectVnic.inspectionAvailable ? easyConnectVnic.anyConnected : null,
      easyConnectRouteSelected: requireEasyConnect && routeBlocker !== 'easyconnect_route_unverified' ? !routeBlocker : null,
      ...(splitRouting ? { splitRouting } : {}),
      summary: {
        readyForDirectSsh: false, hostIdentityVerified: false, authenticationVerified: false, blockers,
        ...(splitRouting ? { warnings: splitWarnings } : {}),
      },
    };
  }

  let configPresent = false;
  let hosts = [];
  const sshConfigPath = options.sshConfigPath ?? path.join(os.homedir(), '.ssh', 'config');
  if (sshConfigPath && configExists(sshConfigPath)) {
    configPresent = true;
    try {
      hosts = parseSshConfig(readConfigFile(sshConfigPath, 'utf8'));
    } catch {
      hosts = [];
    }
  }

  const directEndpoints = [];
  const skippedHosts = [];
  const seenEndpoints = new Set();

  if (options.targetHost) {
    const key = `${options.targetHost}:${targetPort}`;
    seenEndpoints.add(key);
    directEndpoints.push({ alias: options.targetHost, host: options.targetHost, port: targetPort });
  } else {
    for (const item of hosts) {
      if (item.hasProxyJump || item.hasProxyCommand) {
        skippedHosts.push({
          alias: item.alias,
          host: item.hostName,
          port: item.port,
          reason: item.hasProxyJump ? 'uses-proxy-jump' : 'uses-proxy-command',
          ...(item.proxyJump ? { proxyJump: item.proxyJump } : {}),
        });
        continue;
      }
      const key = `${item.hostName}:${item.port}`;
      if (seenEndpoints.has(key)) continue;
      seenEndpoints.add(key);
      directEndpoints.push({ alias: item.alias, host: item.hostName, port: item.port });
    }
    const hostByAlias = new Map(hosts.map(h => [h.alias.toLowerCase(), h]));
    for (const item of hosts) {
      if (!item.hasProxyJump || !item.proxyJump) continue;
      const firstHop = parseProxyJumpFirstHop(item.proxyJump);
      if (!firstHop || !firstHop.port) continue;
      const hopEntry = hostByAlias.get(firstHop.host.toLowerCase());
      if (!hopEntry || hopEntry.hasProxyCommand || hopEntry.hasProxyJump) continue;
      const jumpHost = hopEntry.hostName || hopEntry.alias;
      const jumpKey = `${jumpHost}:${firstHop.port}`;
      if (!seenEndpoints.has(jumpKey)) {
        seenEndpoints.add(jumpKey);
        directEndpoints.push({ alias: hopEntry.alias, host: jumpHost, port: firstHop.port });
      }
    }
  }

  const probes = routeBlocker ? [] : await Promise.all(
    directEndpoints.map(async endpoint => {
      const outcome = await probeFn(endpoint.host, endpoint.port, { timeoutMs });
      return { alias: endpoint.alias, ...outcome };
    }),
  );

  const blockers = [];
  const recommendations = [];
  if (!sshExecutable.available) {
    blockers.push('ssh_executable_missing');
    recommendations.push('Install or enable the OpenSSH Client on Windows before running SSH commands.');
  }
  if (routeBlocker === 'easyconnect_vnic_disconnected' ||
      (easyConnectVnic.adapters.length > 0 && !easyConnectVnic.anyConnected)) {
    blockers.push('easyconnect_vnic_disconnected');
    recommendations.push('Complete interactive EasyConnect sign-in so the Sangfor/EasyConnect VNIC reports NetConnectionStatus === 2 before connecting to private LAN targets.');
  }
  if (routeBlocker && routeBlocker !== 'easyconnect_vnic_disconnected') {
    blockers.push(routeBlocker);
    recommendations.push('Confirm that Windows selects the connected EasyConnect adapter for this target before retrying; no TCP probe was sent.');
  }
  if (directEndpoints.length === 0) {
    if (skippedHosts.length > 0) {
      blockers.push('no_direct_ssh_targets');
      recommendations.push('This preflight does not test SSH proxy or jump routes. Verify these targets through their configured SSH route.');
    } else {
      blockers.push('no_ssh_targets_configured');
      recommendations.push('Add at least one Host stanza to ~/.ssh/config or pass --host and --port.');
    }
  }
  const unreachable = probes.filter(probe => !probe.reachable);
  if (unreachable.length > 0) {
    blockers.push('target_tcp_unreachable');
    recommendations.push(`Check EasyConnect VPN or network route for unreachable target(s): ${unreachable.map(p => `${p.host}:${p.port}`).join(', ')}.`);
  }
  const jumpRoutes = resolveJumpRoutes(hosts, probes);
  const reachableDirectCount = probes.filter(probe => probe.reachable === true).length;
  const reachableJumpRoutes = jumpRoutes.filter(route => route.status === 'jump-hop-reachable');
  const reachableJumpCount = reachableJumpRoutes.length;
  const unreachableTargets = new Set(
    unreachable.map(probe => `${String(probe.host).toLowerCase()}:${probe.port}`),
  );
  const fallbackJumpRoutes = unreachableTargets.size > 0
    ? reachableJumpRoutes.filter(route =>
        typeof route.host === 'string' && unreachableTargets.has(`${route.host.toLowerCase()}:${route.port}`))
    : [];
  const jumpFallbackAvailable = fallbackJumpRoutes.length > 0;
  if (jumpFallbackAvailable) {
    for (const route of fallbackJumpRoutes) {
      const bastionLabel = route.bastionAlias
        ? `${route.bastionAlias} (${route.bastionHost}:${route.bastionPort})`
        : `${route.bastionHost}:${route.bastionPort}`;
      recommendations.push(
        `Direct TCP to ${route.host}:${route.port} failed, but jump route '${route.alias}' via reachable bastion ${bastionLabel} is available; use jump alias '${route.alias}' or jumpHost '${route.bastionAlias || route.bastionHost}'.`,
      );
    }
  }
  if (splitRouting?.defaultRouteUsesEasyConnect === true) {
    recommendations.push(`EasyConnect currently captures default route(s) (${splitRouting.matchingAliases.join(', ')}); verify split routing keeps api.openai.com and chatgpt.com direct.`);
  }

  return {
    ok: true,
    command: 'ssh-preflight',
    platform,
    sshExecutable,
    sshConfig: {
      present: configPresent,
      hostCount: hosts.length,
      hosts,
    },
    easyConnectVnic,
    ...(splitRouting ? { splitRouting } : {}),
    probes,
    skippedHosts,
    jumpRoutes,
    summary: {
      readyForDirectSsh: blockers.length === 0 && probes.some(probe => probe.reachable === true),
      hostIdentityVerified: false,
      authenticationVerified: false,
      reachableDirectCount,
      reachableJumpCount,
      jumpFallbackAvailable,
      blockers,
      ...(splitRouting ? { warnings: splitWarnings } : {}),
      recommendations,
    },
  };
}
