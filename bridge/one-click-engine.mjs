import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { detectAvailableTransports } from './tunnel-supervisor.mjs';
import { readReleasePointer, resolveActiveRelease, isRegularNonSymlinkFile as isSafeRegularFile } from './release-manager.mjs';
import { createSecurityGuard, sanitizeAuditString } from './mcp-security.mjs';
import { resolveWorkspaceScope } from '../native/desktop-commander/windows-full-mcp.mjs';

const execFileAsync = promisify(execFile);

export const PINNED_TUNNEL_CLIENT_VERSION = '0.0.22';
export const DEFAULT_OPENAI_PROFILE = 'private-research';
const GITHUB_TUNNEL_RELEASE_BASE = `https://github.com/openai/tunnel-client/releases/download/v${PINNED_TUNNEL_CLIENT_VERSION}`;

function safeReadJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export function resolveProfileDir(env = process.env, platform = process.platform) {
  if (platform === 'win32' && env.APPDATA) {
    return path.join(env.APPDATA, 'tunnel-client');
  }
  return path.join(os.homedir(), '.config', 'tunnel-client');
}

export function resolveStateDir(env = process.env, platform = process.platform) {
  if (platform === 'win32' && env.LOCALAPPDATA) {
    return path.join(env.LOCALAPPDATA, 'state', 'tunnel-client');
  }
  return path.join(env.USERPROFILE || os.homedir(), '.local', 'state', 'tunnel-client');
}

export function resolveHealthUrlCandidates(alias, explicitUrlFile = null, options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const cleanAlias = String(alias || DEFAULT_OPENAI_PROFILE).trim() || DEFAULT_OPENAI_PROFILE;
  const candidates = [];
  if (typeof explicitUrlFile === 'string' && explicitUrlFile.trim()) {
    candidates.push(explicitUrlFile.trim());
  }
  if (options.stateDir) {
    candidates.push(path.join(options.stateDir, 'health', `${cleanAlias}.url`));
  }
  if (env.LOCALAPPDATA) {
    candidates.push(path.join(env.LOCALAPPDATA, 'state', 'tunnel-client', 'health', `${cleanAlias}.url`));
  }
  const userHome = env.USERPROFILE || env.HOME || os.homedir();
  if (userHome) {
    candidates.push(path.join(userHome, '.local', 'state', 'tunnel-client', 'health', `${cleanAlias}.url`));
  }
  const seen = new Set();
  const out = [];
  for (const item of candidates) {
    const resolved = path.resolve(item);
    const key = platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

export function readBridgePausedFailClosed(dataDir) {
  if (typeof dataDir !== 'string' || !dataDir) return false;
  const policyPath = path.join(dataDir, 'bridge-policy.json');
  try {
    const st = fs.lstatSync(policyPath);
    if (st.isSymbolicLink() || !st.isFile()) return true;
    const parsed = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return true;
    return parsed.paused === true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    return true;
  }
}

function stripYamlComment(line) {
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquoteYamlScalar(raw) {
  const s = String(raw ?? '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?\d+$/.test(s)) return Number(s);
  return s;
}

export function parseOfficialProfileText(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return null;
  try {
    const json = JSON.parse(rawText);
    if (json && typeof json === 'object' && !Array.isArray(json)) return json;
  } catch { /* fall through to YAML subset parser */ }

  const result = {};
  let section = '';
  let inCommands = false;
  let currentCmd = null;

  for (const rawLine of rawText.split(/\r?\n/)) {
    const clean = stripYamlComment(rawLine).replace(/\s+$/, '');
    if (!clean.trim()) continue;
    const indent = clean.match(/^(\s*)/)?.[1]?.length || 0;
    const trimmed = clean.trim();

    if (indent === 0) {
      inCommands = false;
      currentCmd = null;
      const m = /^([A-Za-z0-9_]+)\s*:\s*(.*)$/.exec(trimmed);
      if (!m) continue;
      const [, key, val] = m;
      if (!val) {
        section = key;
        if (!result[section] || typeof result[section] !== 'object') result[section] = {};
      } else {
        section = '';
        result[key] = unquoteYamlScalar(val);
      }
      continue;
    }

    if (!section) continue;
    if (section === 'mcp' && inCommands && trimmed.startsWith('-')) {
      const rest = trimmed.slice(1).trim();
      currentCmd = {};
      if (!Array.isArray(result.mcp.commands)) result.mcp.commands = [];
      result.mcp.commands.push(currentCmd);
      const km = /^([A-Za-z0-9_]+)\s*:\s*(.*)$/.exec(rest);
      if (km && km[2]) {
        currentCmd[km[1]] = unquoteYamlScalar(km[2]);
      } else if (rest) {
        const scalar = unquoteYamlScalar(rest);
        if (typeof scalar === 'string') {
          const eq = /^([A-Za-z0-9_-]+)=(.+)$/.exec(scalar);
          if (eq) {
            currentCmd.channel = eq[1];
            currentCmd.command = eq[2];
          } else {
            currentCmd.command = scalar;
          }
        }
      }
      continue;
    }
    if (section === 'mcp' && inCommands && currentCmd && indent >= 4) {
      const km = /^([A-Za-z0-9_]+)\s*:\s*(.*)$/.exec(trimmed);
      if (km) currentCmd[km[1]] = km[2] ? unquoteYamlScalar(km[2]) : '';
      continue;
    }

    const kv = /^([A-Za-z0-9_]+)\s*:\s*(.*)$/.exec(trimmed);
    if (!kv) continue;
    const [, k, v] = kv;
    if (section === 'mcp' && k === 'commands' && !v) {
      inCommands = true;
      currentCmd = null;
      if (!Array.isArray(result.mcp.commands)) result.mcp.commands = [];
      continue;
    }
    inCommands = false;
    currentCmd = null;
    if (v) result[section][k] = unquoteYamlScalar(v);
  }
  return Object.keys(result).length ? result : null;
}

function splitCommandArgs(commandText) {
  const s = String(commandText || '').trim();
  if (!s || /[&|;><\r\n]/.test(s)) return null;
  const tokens = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) quote = '';
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { tokens.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (quote) return null;
  if (cur) tokens.push(cur);
  return tokens;
}

export function isFullWindowsMcpCommands(commands) {
  if (!Array.isArray(commands) || commands.length !== 1) return false;
  const entry = commands[0];
  if (!entry || typeof entry !== 'object') return false;
  if (entry.channel !== undefined && String(entry.channel) !== 'main') return false;
  const tokens = splitCommandArgs(entry.command);
  if (!tokens || tokens.length < 2) return false;
  const binName = path.win32.basename(tokens[0]).toLowerCase();
  if (binName !== 'node' && binName !== 'node.exe') return false;
  let scriptIndex = 1;
  while (scriptIndex < tokens.length && tokens[scriptIndex].startsWith('-')) {
    scriptIndex += 1;
  }
  if (scriptIndex !== tokens.length - 1) return false;
  const scriptBase = path.win32.basename(tokens[scriptIndex]).toLowerCase();
  return scriptBase === 'windows-full-mcp.mjs';
}

export function parseTunnelProfileFromCmd(commandLine) {
  if (typeof commandLine !== 'string' || !commandLine) return null;
  const m = /(?:^|\s)--profile(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s"']+))/.exec(commandLine);
  if (m) {
    const raw = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    return /^[a-z0-9][a-z0-9_-]{0,48}$/i.test(raw) ? raw : null;
  }
  const mf = /(?:^|\s)--profile-file(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s"']+))/.exec(commandLine);
  if (mf) {
    const filePath = (mf[1] ?? mf[2] ?? mf[3] ?? '').trim();
    const base = path.win32.basename(filePath).replace(/\.ya?ml$/i, '');
    return /^[a-z0-9][a-z0-9_-]{0,48}$/i.test(base) ? base : null;
  }
  return null;
}

export function inspectRunningTunnelProcesses(options = {}) {
  if (typeof options.inspectProcesses === 'function') {
    try { return options.inspectProcesses(); } catch { return { ok: false, entries: [] }; }
  }
  const platform = options.platform ?? process.platform;
  const runSpawnSync = options.spawnSync ?? spawnSync;
  const env = options.env ?? process.env;
  try {
    if (platform === 'win32') {
      const systemRoot = env.SystemRoot || 'C:\\Windows';
      const ps = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const script = "$ErrorActionPreference='SilentlyContinue'; $items=@(Get-CimInstance Win32_Process -Filter \"Name LIKE 'tunnel-client%'\" | Select-Object -First 64 @{N='pid';E={[int]$_.ProcessId}},@{N='cmd';E={[string]$_.CommandLine}}); ConvertTo-Json -InputObject @($items) -Compress";
      const r = runSpawnSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8', windowsHide: true, timeout: 4000,
      });
      if (r.status !== 0 || !r.stdout || !r.stdout.trim()) return { ok: false, entries: [] };
      const parsed = JSON.parse(r.stdout);
      const list = Array.isArray(parsed) ? parsed : (parsed ? [parsed] : []);
      return {
        ok: true,
        entries: list
          .filter(it => it && Number.isInteger(it.pid) && typeof it.cmd === 'string')
          .map(it => ({ pid: it.pid, alias: parseTunnelProfileFromCmd(it.cmd) })),
      };
    }
    const r = runSpawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8', timeout: 4000 });
    if (r.status !== 0 || !r.stdout) return { ok: false, entries: [] };
    const entries = [];
    for (const line of r.stdout.split(/\r?\n/)) {
      const m = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (!m || !/tunnel-client/i.test(m[2])) continue;
      entries.push({ pid: Number(m[1]), alias: parseTunnelProfileFromCmd(m[2]) });
    }
    return { ok: true, entries };
  } catch {
    return { ok: false, entries: [] };
  }
}

export function analyzeTunnelProcessEntries(procCheck, targetProfile = DEFAULT_OPENAI_PROFILE) {
  const ok = Boolean(procCheck?.ok);
  const rawEntries = Array.isArray(procCheck?.entries) ? procCheck.entries : [];
  const entries = rawEntries.filter(e => e && Number.isInteger(e.pid) && e.pid > 0);
  const sameAliasEntries = entries.filter(e => e.alias === targetProfile);
  const otherAliasEntries = entries.filter(e => e.alias !== targetProfile);
  return {
    ok,
    totalCount: entries.length,
    sameAliasCount: sameAliasEntries.length,
    otherCount: otherAliasEntries.length,
    sameAliasEntries,
    otherAliasEntries,
    sameAliasAmbiguous: sameAliasEntries.length > 1,
    // Classification is diagnostic only; it does not confer ownership.
    processScope: !ok || entries.length < 2 ? null
      : sameAliasEntries.length > 1 ? 'same_profile_multiple'
      : otherAliasEntries.some(e => !e.alias) ? 'unidentified'
      : sameAliasEntries.length === 1 ? 'distinct_from_target' : 'target_not_seen',
    totalAmbiguous: entries.length > 1,
    ambiguous: entries.length > 1,
  };
}

function terminateTunnelPid(pid, { platform = process.platform, env = process.env, spawnSync: runSpawnSync = spawnSync, killProcess = null } = {}) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  if (typeof killProcess === 'function') {
    try {
      return killProcess(pid) !== false;
    } catch {
      return false;
    }
  }
  try {
    if (platform === 'win32') {
      const systemRoot = env.SystemRoot || 'C:\\Windows';
      const ps = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const script = `$ErrorActionPreference='SilentlyContinue'; $p=Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($p -and $p.Name -like 'tunnel-client*') { Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue; 'killed' }`;
      const r = runSpawnSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 4000,
      });
      return r.status === 0 && String(r.stdout || '').includes('killed');
    }
    const check = runSpawnSync('ps', ['-p', String(pid), '-o', 'comm='], { encoding: 'utf8', timeout: 3000 });
    if (check.status !== 0 || !/tunnel-client/i.test(String(check.stdout || ''))) return false;
    process.kill(pid, 'SIGTERM');
    return true;
  } catch {
    return false;
  }
}

export function reconcileTunnelProcesses({
  entries = [],
  ok = true,
  profile = DEFAULT_OPENAI_PROFILE,
  healthReady = false,
  managedPid = null,
  allowTerminate = false,
  terminateHung = false,
  killProcess = null,
  protectedPids = [],
  onEvent = null,
  spawnSync: runSpawnSync = spawnSync,
  env = process.env,
  platform = process.platform,
} = {}) {
  const analysis = analyzeTunnelProcessEntries({ ok, entries }, profile);
  const protectedSet = new Set([process.pid, ...(Array.isArray(protectedPids) ? protectedPids : [])].filter(n => Number.isInteger(n) && n > 0));
  const samePids = analysis.sameAliasEntries.map(e => e.pid);

  if (analysis.sameAliasAmbiguous && typeof onEvent === 'function') {
    try {
      onEvent({
        level: 'warn',
        category: 'tunnel',
        code: 'tunnel_duplicate_detected',
        message: `Detected ${analysis.sameAliasCount} concurrent tunnel-client processes for profile '${profile}' (PIDs: ${samePids.join(', ')}).`,
      });
    } catch { /* ignore */ }
  }

  const canTerminate = typeof killProcess === 'function' || allowTerminate === true;
  let survivingPid = null;
  let targets = [];
  if (analysis.sameAliasCount > 1) {
    if (healthReady) {
      survivingPid = (Number.isInteger(managedPid) && samePids.includes(managedPid))
        ? managedPid
        : (samePids.find(pid => protectedSet.has(pid)) ?? samePids[0]);
      targets = samePids.filter(pid => pid !== survivingPid && !protectedSet.has(pid));
    } else if (terminateHung) {
      targets = samePids.filter(pid => !protectedSet.has(pid));
    } else {
      survivingPid = (Number.isInteger(managedPid) && samePids.includes(managedPid)) ? managedPid : samePids[0];
      targets = samePids.filter(pid => pid !== survivingPid && !protectedSet.has(pid));
    }
  } else if (analysis.sameAliasCount === 1 && !healthReady && terminateHung) {
    if (!protectedSet.has(samePids[0])) {
      targets = [samePids[0]];
    }
  }

  const killedPids = [];
  if (canTerminate && targets.length > 0) {
    for (const pid of targets) {
      if (terminateTunnelPid(pid, { platform, env, spawnSync: runSpawnSync, killProcess })) {
        killedPids.push(pid);
      }
    }
  }

  const killedSet = new Set(killedPids);
  const remainingEntries = (Array.isArray(entries) ? entries : []).filter(e => e && !killedSet.has(e.pid));
  const remainingAnalysis = analyzeTunnelProcessEntries({ ok, entries: remainingEntries }, profile);
  const action = killedPids.length > 0
    ? (!healthReady && terminateHung && !remainingAnalysis.sameAliasCount ? 'terminated_stale' : 'reconciled_duplicates')
    : (analysis.sameAliasAmbiguous ? 'ambiguous_unterminated' : 'noop');

  if (killedPids.length > 0 && typeof onEvent === 'function') {
    try {
      onEvent({
        level: 'info',
        category: 'tunnel',
        code: action === 'terminated_stale' ? 'tunnel_stale_terminated' : 'tunnel_reconciled',
        message: action === 'terminated_stale'
          ? `Terminated stale unresponsive tunnel-client PID(s) [${killedPids.join(', ')}] for profile '${profile}' before auto-heal.`
          : `Reconciled duplicate tunnel-client PID(s) [${killedPids.join(', ')}] for profile '${profile}'${survivingPid ? `; kept PID ${survivingPid}` : ''}.`,
      });
    } catch { /* ignore */ }
  }

  return {
    ok,
    action,
    profile,
    ambiguous: remainingAnalysis.ambiguous,
    sameAliasAmbiguous: remainingAnalysis.sameAliasAmbiguous,
    totalCount: remainingAnalysis.totalCount,
    sameAliasCount: remainingAnalysis.sameAliasCount,
    otherCount: remainingAnalysis.otherCount,
    killedPids,
    survivingPid,
    sameAliasAliveAfter: remainingAnalysis.sameAliasCount > 0,
    remainingEntries,
  };
}

export const MIN_SUPPORTED_NODE_VERSION = '22.13.0';

export function parseSemverTuple(text) {
  if (typeof text !== 'string') return null;
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  if (!m) return null;
  const tuple = [Number(m[1]), Number(m[2]), Number(m[3])];
  return tuple.every(n => Number.isSafeInteger(n) && n >= 0) ? tuple : null;
}

function parseStrictSemver(text) {
  if (typeof text !== 'string') return null;
  const m = /^\s*[vV]?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?\s*$/.exec(text);
  if (!m) return null;
  const tuple = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (!tuple.every(n => Number.isSafeInteger(n) && n >= 0)) return null;
  return { tuple, prerelease: m[4] || '' };
}

function isValidSemverTuple(value) {
  return Array.isArray(value) && value.length === 3 && value.every(n => Number.isSafeInteger(n) && n >= 0);
}

export function compareSemver(a, b) {
  const ta = isValidSemverTuple(a) ? a : parseSemverTuple(a);
  const tb = isValidSemverTuple(b) ? b : parseSemverTuple(b);
  if (!ta || !tb) return 0;
  for (let i = 0; i < 3; i++) {
    if (ta[i] !== tb[i]) return ta[i] > tb[i] ? 1 : -1;
  }
  return 0;
}

export function isSupportedNodeVersion(v, min = MIN_SUPPORTED_NODE_VERSION) {
  const parsed = parseStrictSemver(v);
  const minParsed = parseStrictSemver(min);
  if (!parsed || !minParsed) return false;
  const cmp = compareSemver(parsed.tuple, minParsed.tuple);
  if (cmp !== 0) return cmp > 0;
  if (parsed.prerelease && !minParsed.prerelease) return false;
  return true;
}

export function parseTunnelClientVersion(exePath, runSpawnSync = spawnSync) {
  if (!exePath || !fs.existsSync(exePath)) return null;
  for (const args of [['--version'], ['version']]) {
    try {
      const r = runSpawnSync(exePath, args, { encoding: 'utf8', windowsHide: true, timeout: 6000 });
      const combined = `${r.stdout || ''}\n${r.stderr || ''}`.trim();
      const tup = parseSemverTuple(combined);
      if (tup) return tup.join('.');
    } catch { /* ignore */ }
  }
  const fromPath = parseSemverTuple(exePath);
  return fromPath ? fromPath.join('.') : null;
}

function defaultWindowsMcpScriptPath(dataDir) {
  const fromLauncher = path.join(dataDir, 'launcher', 'windows-full-mcp.mjs');
  if (fs.existsSync(fromLauncher)) return fromLauncher;
  const fromDataDir = path.join(dataDir, 'app', 'native', 'desktop-commander', 'windows-full-mcp.mjs');
  if (fs.existsSync(fromDataDir)) return fromDataDir;
  const fromBridgeRepo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'native', 'desktop-commander', 'windows-full-mcp.mjs');
  if (fs.existsSync(fromBridgeRepo)) return fromBridgeRepo;
  const fromLocalAc = path.join(process.env.LOCALAPPDATA || '', 'AgentContinue', 'app', 'windows-full-mcp.mjs');
  if (fs.existsSync(fromLocalAc)) return fromLocalAc;
  return fromBridgeRepo;
}

function toPosixCmdPath(p) {
  return String(p || '').replace(/\\/g, '/');
}

export function resolveShortPathIfSpaced(filePath, platform = process.platform, runSpawnSync = spawnSync) {
  if (platform !== 'win32' || !/\s/.test(filePath)) return toPosixCmdPath(filePath);
  const pathOps = path.win32;
  const dir = pathOps.dirname(filePath);
  const base = pathOps.basename(filePath);
  // Shorten only the directory prefix when the filename itself has no whitespace,
  // preserving literal "windows-full-mcp.mjs" for profile inspection & policy resolution.
  const target = !/\s/.test(base) ? dir : filePath;
  try {
    const r = runSpawnSync('cmd.exe', ['/d', '/c', `for %I in ("${target}") do @echo %~sI`], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 4000,
    });
    const shortTarget = (r.stdout || '').trim().split(/\r?\n/)[0]?.trim();
    const candidate = !/\s/.test(base) && shortTarget ? pathOps.join(shortTarget, base) : shortTarget;
    if (candidate && !/\s/.test(candidate) && (runSpawnSync !== spawnSync || fs.existsSync(candidate))) {
      return toPosixCmdPath(candidate);
    }
  } catch { /* ignore */ }
  return toPosixCmdPath(filePath);
}

function formatMcpArgPath(filePath, platform = process.platform, runSpawnSync = spawnSync) {
  const resolved = resolveShortPathIfSpaced(filePath, platform, runSpawnSync);
  return /\s/.test(resolved) ? `"${resolved}"` : resolved;
}

export function classifyOpenAIKey(key) {
  const trimmed = typeof key === 'string' ? key.trim() : '';
  if (trimmed.startsWith('sk-admin-')) return 'admin';
  if (trimmed.startsWith('sk-proj-')) return 'project';
  return 'other';
}

function readSecretFromRefOrLiteral(keyOrRef) {
  const trimmed = typeof keyOrRef === 'string' ? keyOrRef.trim() : '';
  if (!trimmed) return '';
  if (trimmed.startsWith('file:')) {
    const target = trimmed.slice(5);
    try { return fs.readFileSync(target, 'utf8').trim(); } catch { return ''; }
  }
  if (trimmed.startsWith('env:')) {
    const varName = trimmed.slice(4).trim();
    return typeof process.env[varName] === 'string' ? process.env[varName].trim() : '';
  }
  return trimmed;
}

function extractFirstOrgIdFromObject(node) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = extractFirstOrgIdFromObject(item);
      if (found) return found;
    }
    return null;
  }
  for (const key of ['organization_id', 'org_id']) {
    const val = node[key];
    if (typeof val === 'string' && /^org[-_][a-zA-Z0-9]+$/.test(val.trim())) {
      return val.trim();
    }
  }
  if (typeof node.organization?.id === 'string' && /^org[-_][a-zA-Z0-9]+$/.test(node.organization.id.trim())) {
    return node.organization.id.trim();
  }
  for (const val of Object.values(node)) {
    if (val && typeof val === 'object') {
      const found = extractFirstOrgIdFromObject(val);
      if (found) return found;
    }
  }
  return null;
}

export async function discoverOrganizationId({
  apiKey,
  baseUrl = 'https://api.openai.com',
  fetch: fetchImpl = globalThis.fetch,
} = {}) {
  const secret = readSecretFromRefOrLiteral(apiKey);
  if (!secret || typeof fetchImpl !== 'function') return null;
  const cleanBase = String(baseUrl || 'https://api.openai.com').replace(/\/+$/, '');
  const headers = { Authorization: `Bearer ${secret}` };

  try {
    const meRes = await fetchImpl(`${cleanBase}/v1/me`, { headers, signal: AbortSignal.timeout(10000) });
    if (meRes.ok) {
      const me = await meRes.json().catch(() => null);
      const orgs = Array.isArray(me?.orgs?.data) ? me.orgs.data : [];
      const ownerOrg = orgs.find(o => String(o?.role || '').toLowerCase() === 'owner' && typeof o?.id === 'string' && o.id.trim());
      const firstOrg = orgs.find(o => typeof o?.id === 'string' && o.id.trim());
      if (ownerOrg) return ownerOrg.id.trim();
      if (firstOrg) return firstOrg.id.trim();
    }
  } catch { /* fallback below */ }

  try {
    const projRes = await fetchImpl(`${cleanBase}/v1/organization/projects?limit=1`, { headers, signal: AbortSignal.timeout(10000) });
    const headerOrg = typeof projRes.headers?.get === 'function' ? projRes.headers.get('openai-organization') : '';
    if (projRes.ok) {
      const data = await projRes.json().catch(() => null);
      const fromBody = extractFirstOrgIdFromObject(data);
      if (fromBody) return fromBody;
    }
    if (typeof headerOrg === 'string' && /^org[-_][a-zA-Z0-9]+$/.test(headerOrg.trim())) {
      return headerOrg.trim();
    }
  } catch { /* ignore */ }

  return null;
}

function parseJsonFromMixedOutput(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
}

function isTunnelNotFoundOutput(result) {
  const combined = `${result?.stdout || ''}\n${result?.stderr || ''}`;
  const parsed = parseJsonFromMixedOutput(combined);
  if (parsed?.error?.status_code === 404 || parsed?.error?.code === 'not_found' || parsed?.error?.code === 'tunnel_not_found') {
    return true;
  }
  return result?.status !== 0 && /\b404\b|not_found|tunnel_not_found|not found/i.test(combined);
}

export async function ensureTunnelForKey(options = {}) {
  const dataDir = options.dataDir;
  const tunnelClientPath = options.tunnelClientPath;
  const runSpawnSync = options.spawnSync ?? spawnSync;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const env = options.env ?? process.env;
  const baseUrl = options.baseUrl || 'https://api.openai.com';
  const existingTunnelId = typeof options.existingTunnelId === 'string' ? options.existingTunnelId.trim() : '';
  const apiKey = typeof options.apiKey === 'string' ? options.apiKey.trim() : '';
  const literalKey = readSecretFromRefOrLiteral(apiKey || options.existingApiKeyRef || '');
  const keyClass = classifyOpenAIKey(literalKey);

  // 1. Reuse existing tunnel ID when present (verify via `admin tunnels get`; treat explicit 404 as missing)
  if (existingTunnelId) {
    let verified = false;
    let is404 = false;
    if (tunnelClientPath && fs.existsSync(tunnelClientPath) && literalKey) {
      const childEnv = { ...process.env, CONTROL_PLANE_API_KEY: literalKey, OPENAI_API_KEY: literalKey };
      const getRes = runSpawnSync(tunnelClientPath, ['admin', 'tunnels', 'get', existingTunnelId, '--json'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15000,
        env: childEnv,
      });
      if (getRes?.status === 0) {
        const parsed = parseJsonFromMixedOutput(getRes.stdout);
        if (!parsed?.error && (parsed?.id === existingTunnelId || !parsed?.id)) {
          verified = true;
        }
      } else if (isTunnelNotFoundOutput(getRes)) {
        is404 = true;
      }
    }
    if (!is404) {
      return {
        ok: true,
        action: verified ? 'verified' : 'reused',
        tunnelId: existingTunnelId,
        verified,
        detail: verified
          ? `Verified existing OpenAI Tunnel (${existingTunnelId}).`
          : `Using configured OpenAI Tunnel (${existingTunnelId}).`,
      };
    }
  }

  if (!literalKey) {
    return {
      ok: false,
      needsApiKey: true,
      needsTunnelId: false,
      detail: 'OpenAI API Key is required.',
    };
  }

  // 2. Non-admin runtime/project keys cannot create tunnels automatically
  if (keyClass !== 'admin') {
    return {
      ok: false,
      needsTunnelId: true,
      detail: 'Project API key cannot auto-create a tunnel; enter an existing Tunnel ID (or use an Admin Key sk-admin-...).',
    };
  }

  // 3. Admin key auto-creates an OpenAI tunnel and waits until visible
  if (!tunnelClientPath || !fs.existsSync(tunnelClientPath)) {
    return {
      ok: false,
      error: 'tunnel_client_missing',
      detail: 'Official tunnel-client binary is required before auto-creating a tunnel.',
    };
  }

  const orgId = (typeof options.organizationId === 'string' && options.organizationId.trim())
    || await discoverOrganizationId({ apiKey: literalKey, baseUrl, fetch: fetchImpl });
  if (!orgId) {
    return {
      ok: false,
      needsOrgId: true,
      needsTunnelId: true,
      detail: 'Could not discover OpenAI Organization ID from this Admin Key; provide a Tunnel ID or check admin permissions.',
    };
  }

  if (!dataDir) throw new Error('dataDir_required_for_admin_key_file');
  const secretsDir = path.join(dataDir, 'secrets');
  fs.mkdirSync(secretsDir, { recursive: true });
  const legacyAdminKeyFile = path.join(secretsDir, 'openai-admin-key.txt');
  const adminKeyFile = path.join(secretsDir, `.openai-admin-key.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  protectAdminKeyAtRest({
    key: literalKey,
    dataDir,
    platform: options.platform ?? process.platform,
    env,
    spawnSync: runSpawnSync,
  });

  const hostLabel = String(env.COMPUTERNAME || os.hostname() || 'Windows')
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .slice(0, 32) || 'Windows';

  const createArgs = [
    'admin', 'tunnels', 'create',
    '--name', `Agent Continue - ${hostLabel}`,
    '--description', 'Agent Continue Windows bridge',
    '--organization-id', orgId,
    '--json',
    '--admin-key', `file:${adminKeyFile}`,
  ];
  let createRes;
  try {
    fs.writeFileSync(adminKeyFile, literalKey + '\n', { encoding: 'utf8', mode: 0o600 });
    protectSecretFileWindows(adminKeyFile, runSpawnSync);
    createRes = runSpawnSync(tunnelClientPath, createArgs, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 25000,
    });
  } finally {
    for (const wipeTarget of [adminKeyFile, legacyAdminKeyFile]) {
      try {
        if (fs.existsSync(wipeTarget)) {
          const st = fs.statSync(wipeTarget);
          if (st.isFile() && st.size > 0) {
            fs.writeFileSync(wipeTarget, '\0'.repeat(Math.min(4096, st.size)), { encoding: 'utf8', mode: 0o600 });
          }
          fs.rmSync(wipeTarget, { force: true });
        }
      } catch { /* best-effort wipe */ }
    }
  }
  const createOut = `${createRes?.stdout || ''}\n${createRes?.stderr || ''}`;
  const createdJson = parseJsonFromMixedOutput(createRes?.stdout) || parseJsonFromMixedOutput(createOut);
  const newTunnelId = createdJson?.id
    || createdJson?.tunnel?.id
    || (/\b(tunnel_[a-zA-Z0-9_-]{6,128})\b/.exec(createOut)?.[1] ?? '');

  if (createRes?.status !== 0 || !/^tunnel_[a-zA-Z0-9_-]{6,128}$/.test(newTunnelId)) {
    const safeErr = createdJson?.error?.message || createdJson?.error?.code || `exit ${createRes?.status}`;
    return {
      ok: false,
      error: 'tunnel_create_failed',
      detail: `Failed to auto-create OpenAI Tunnel (${String(safeErr).slice(0, 180)}).`,
    };
  }

  const pollTimeoutMs = Number.isFinite(options.createPollTimeoutMs) ? options.createPollTimeoutMs : 45000;
  const pollIntervalMs = Number.isFinite(options.createPollIntervalMs) ? options.createPollIntervalMs : 3000;
  const deadline = Date.now() + Math.max(0, pollTimeoutMs);
  let readyVisible = false;
  let attempts = 0;

  while (attempts === 0 || Date.now() < deadline) {
    attempts += 1;
    const getRes = runSpawnSync(tunnelClientPath, [
      'admin', 'tunnels', 'get', newTunnelId, '--json',
    ], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
      env: { ...process.env, CONTROL_PLANE_API_KEY: literalKey, OPENAI_API_KEY: literalKey },
    });
    const parsedGet = parseJsonFromMixedOutput(getRes?.stdout);
    if (getRes?.status === 0 && parsedGet && !parsedGet.error && (parsedGet.id === newTunnelId || !parsedGet.id)) {
      readyVisible = true;
      break;
    }
    if (Date.now() + pollIntervalMs > deadline) break;
    if (pollIntervalMs > 0) await new Promise(r => setTimeout(r, pollIntervalMs));
  }

  return {
    ok: true,
    action: 'created',
    tunnelId: newTunnelId,
    organizationId: orgId,
    verified: readyVisible,
    detail: readyVisible
      ? `Created & verified OpenAI Tunnel ${newTunnelId} (org: ${orgId}).`
      : `Created OpenAI Tunnel ${newTunnelId} (org: ${orgId}); propagation pending.`,
  };
}

export function detectEnvironment(options = {}) {
  const runSpawnSync = options.spawnSync ?? spawnSync;
  const platform = options.platform ?? process.platform;
  const nodeVersion = Object.prototype.hasOwnProperty.call(options, 'nodeVersion') && options.nodeVersion !== undefined
    ? options.nodeVersion
    : process.versions.node;
  const nodeOk = isSupportedNodeVersion(nodeVersion, MIN_SUPPORTED_NODE_VERSION);

  let sshPath = null;
  try {
    const r = runSpawnSync(platform === 'win32' ? 'where.exe' : 'which', [platform === 'win32' ? 'ssh.exe' : 'ssh'], {
      encoding: 'utf8', windowsHide: true, timeout: 4000,
    });
    if (r.status === 0) sshPath = r.stdout.split(/\r?\n/).map(s => s.trim()).find(Boolean) || null;
  } catch { /* ignore */ }

  let powershellOk = platform !== 'win32';
  if (platform === 'win32') {
    try {
      const r = runSpawnSync('powershell.exe', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], {
        encoding: 'utf8', windowsHide: true, timeout: 5000,
      });
      powershellOk = r.status === 0 && Number((r.stdout || '').trim()) >= 5;
    } catch { powershellOk = false; }
  }

  let taskState = 'unavailable';
  if (platform === 'win32') {
    try {
      const detectCmd = [
        "$t = Get-ScheduledTask -TaskName 'AgentContinue Bridge Daemon' -ErrorAction SilentlyContinue;",
        "if ($t) { $t.State.ToString() }",
        "else {",
        "  $lnk = Join-Path ([Environment]::GetFolderPath('Startup')) 'AgentContinue Bridge Daemon.lnk';",
        "  if (Test-Path -LiteralPath $lnk) { 'StartupShortcut' } else { 'NotInstalled' }",
        "}",
      ].join(' ');
      const r = runSpawnSync('powershell.exe', ['-NoProfile', '-Command', detectCmd], { encoding: 'utf8', windowsHide: true, timeout: 6000 });
      if (r.status === 0) taskState = (r.stdout || '').trim() || 'Unknown';
    } catch { taskState = 'Unknown'; }
  }

  const detected = detectAvailableTransports(options);
  const tunnelClientVersion = detected.openai.path ? parseTunnelClientVersion(detected.openai.path, runSpawnSync) : null;

  return {
    platform,
    arch: process.arch,
    nodeVersion,
    nodeOk,
    powershellOk,
    sshAvailable: Boolean(sshPath),
    scheduledTaskState: taskState,
    transports: detected,
    tunnelClientVersion,
  };
}

export function parseSha256Sums(text) {
  const map = new Map();
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
    if (m) map.set(m[2].trim(), m[1].toLowerCase());
  }
  return map;
}

export async function ensureManagedTunnelClient(options = {}) {
  const dataDir = options.dataDir;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const runSpawnSync = options.spawnSync ?? spawnSync;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const allowDownload = options.allowDownload !== false;

  const binDir = path.join(dataDir, 'bin');
  const managedExe = path.join(binDir, platform === 'win32' ? 'tunnel-client.exe' : 'tunnel-client');
  const managedVer = parseTunnelClientVersion(managedExe, runSpawnSync);
  if (managedVer && compareSemver(managedVer, PINNED_TUNNEL_CLIENT_VERSION) >= 0) {
    return {
      ok: true,
      action: 'verified',
      path: managedExe,
      version: managedVer,
      managed: true,
      detail: `Managed official tunnel-client v${managedVer} verified.`,
    };
  }

  const detected = detectAvailableTransports({ ...options, env: options.env ?? process.env, platform });
  const existingPath = detected.openai?.path;
  const existingVer = existingPath ? parseTunnelClientVersion(existingPath, runSpawnSync) : null;
  if (existingPath && existingVer && compareSemver(existingVer, PINNED_TUNNEL_CLIENT_VERSION) >= 0 && !options.forceManagedCopy) {
    return {
      ok: true,
      action: 'verified-existing',
      path: existingPath,
      version: existingVer,
      managed: false,
      detail: `Official tunnel-client v${existingVer} ready.`,
    };
  }

  if (!allowDownload || typeof fetchImpl !== 'function') {
    if (existingPath) {
      return {
        ok: true,
        action: 'kept-existing',
        path: existingPath,
        version: existingVer || 'unknown',
        managed: false,
        detail: `Using installed tunnel-client (${existingVer || 'unknown'}); offline mode skipped upgrade to v${PINNED_TUNNEL_CLIENT_VERSION}.`,
      };
    }
    return {
      ok: false,
      action: 'missing',
      path: null,
      version: null,
      managed: false,
      detail: `Official openai/tunnel-client v${PINNED_TUNNEL_CLIENT_VERSION} not found and auto-download disabled.`,
    };
  }

  const osSlug = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'darwin' : 'linux';
  const archSlug = arch === 'arm64' ? 'arm64' : 'amd64';
  const assetName = `tunnel-client-v${PINNED_TUNNEL_CLIENT_VERSION}-${osSlug}-${archSlug}.zip`;
  const sumsUrl = `${GITHUB_TUNNEL_RELEASE_BASE}/SHA256SUMS.txt`;
  const zipUrl = `${GITHUB_TUNNEL_RELEASE_BASE}/${assetName}`;

  const sumsRes = await fetchImpl(sumsUrl);
  if (!sumsRes.ok) {
    throw new Error(`Failed to fetch official tunnel-client SHA256SUMS.txt (HTTP ${sumsRes.status})`);
  }
  const sums = parseSha256Sums(await sumsRes.text());
  const expectedHash = sums.get(assetName);
  if (!expectedHash) {
    throw new Error(`SHA-256 entry missing for ${assetName}`);
  }

  const zipRes = await fetchImpl(zipUrl);
  if (!zipRes.ok) {
    throw new Error(`Failed to download ${assetName} (HTTP ${zipRes.status})`);
  }
  const zipBuf = Buffer.from(await zipRes.arrayBuffer());
  const actualHash = crypto.createHash('sha256').update(zipBuf).digest('hex');
  if (actualHash !== expectedHash) {
    throw new Error(`SHA-256 mismatch for ${assetName}`);
  }

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-tc-'));
  const zipFile = path.join(stageDir, assetName);
  const extractDir = path.join(stageDir, 'out');
  try {
    fs.writeFileSync(zipFile, zipBuf);
    fs.mkdirSync(extractDir, { recursive: true });
    if (platform === 'win32') {
      const ex = runSpawnSync('powershell.exe', [
        '-NoProfile', '-Command',
        `Expand-Archive -LiteralPath '${zipFile.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
      ], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
      if (ex.status !== 0) {
        throw new Error(`Expand-Archive failed: ${(ex.stderr || ex.stdout || '').trim().slice(0, 200)}`);
      }
    } else {
      const ex = runSpawnSync('unzip', ['-o', zipFile, '-d', extractDir], { encoding: 'utf8', timeout: 60000 });
      if (ex.status !== 0) {
        throw new Error(`unzip failed: ${(ex.stderr || ex.stdout || '').trim().slice(0, 200)}`);
      }
    }

    const targetName = platform === 'win32' ? 'tunnel-client.exe' : 'tunnel-client';
    let foundBinary = null;
    const walk = dir => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.toLowerCase() === targetName) foundBinary = full;
      }
    };
    walk(extractDir);
    if (!foundBinary) throw new Error(`Archive ${assetName} did not contain ${targetName}`);

    fs.mkdirSync(binDir, { recursive: true });
    const tmpDst = managedExe + '.new';
    fs.copyFileSync(foundBinary, tmpDst);
    if (platform !== 'win32') fs.chmodSync(tmpDst, 0o755);
    try {
      fs.renameSync(tmpDst, managedExe);
    } catch {
      // Binary may be in use; copy into versioned fallback name if locked
      const verPath = path.join(binDir, `tunnel-client-${PINNED_TUNNEL_CLIENT_VERSION}${platform === 'win32' ? '.exe' : ''}`);
      fs.renameSync(tmpDst, verPath);
      const v = parseTunnelClientVersion(verPath, runSpawnSync) || PINNED_TUNNEL_CLIENT_VERSION;
      return {
        ok: true,
        action: 'installed-versioned',
        path: verPath,
        version: v,
        managed: true,
        sha256Verified: true,
        detail: `Downloaded & SHA-256 verified official tunnel-client v${v}.`,
      };
    }

    const installedVer = parseTunnelClientVersion(managedExe, runSpawnSync) || PINNED_TUNNEL_CLIENT_VERSION;
    return {
      ok: true,
      action: existingPath ? 'upgraded' : 'installed',
      path: managedExe,
      version: installedVer,
      managed: true,
      sha256Verified: true,
      detail: `Downloaded & SHA-256 verified official tunnel-client v${installedVer}.`,
    };
  } finally {
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

export function inspectOfficialProfile(options = {}) {
  const alias = String(options.profile || DEFAULT_OPENAI_PROFILE).trim() || DEFAULT_OPENAI_PROFILE;
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const profileDir = options.profileDir ?? resolveProfileDir(env, platform);
  const profilePath = path.join(profileDir, `${alias}.yaml`);
  if (!fs.existsSync(profilePath)) {
    return { exists: false, alias, profileDir, profilePath, valid: false, healthUrlCandidates: resolveHealthUrlCandidates(alias, null, { env, platform }) };
  }
  const raw = fs.readFileSync(profilePath, 'utf8');
  const parsed = parseOfficialProfileText(raw);
  const explicitUrlFile = parsed?.health?.url_file || null;
  const healthUrlCandidates = resolveHealthUrlCandidates(alias, explicitUrlFile, { env, platform });
  const hasFullMcp = isFullWindowsMcpCommands(parsed?.mcp?.commands);
  const tid = parsed?.control_plane?.tunnel_id || null;
  const hasApiKeyRef = Boolean(parsed?.control_plane?.api_key);
  return {
    exists: true,
    alias,
    profileDir,
    profilePath,
    valid: Boolean(tid && hasApiKeyRef),
    tunnelId: tid,
    hasApiKeyRef,
    hasFullMcp,
    initGateEnabled: parsed?.mcp?.stdio_send_initialized_notification === true,
    healthUrlFile: explicitUrlFile || healthUrlCandidates[0] || null,
    healthUrlCandidates,
    parsed,
  };
}

function readLocalPausedAliasesFailClosed(env = process.env, platform = process.platform) {
  const pausedSet = new Set();
  const shaByAlias = new Map();
  const runtimeHashes = new Map();
  const registeredHashes = new Map();
  let corruptAllPaused = false;
  if (platform !== 'win32' || !env.LOCALAPPDATA) {
    return { pausedSet, shaByAlias, corruptAllPaused, registeredHashes, runtimeHashes };
  }
  const acDir = path.join(env.LOCALAPPDATA, 'AgentContinue');
  const tunnelsPath = path.join(acDir, 'official-tunnels.json');
  try {
    if (fs.existsSync(tunnelsPath)) {
      const data = JSON.parse(fs.readFileSync(tunnelsPath, 'utf8'));
      if (!data || typeof data !== 'object' || Array.isArray(data) || !data.entries || typeof data.entries !== 'object') {
        corruptAllPaused = true;
      } else {
        for (const [k, entry] of Object.entries(data.entries)) {
          if (!entry || typeof entry !== 'object' || typeof entry.paused !== 'boolean' || entry.alias !== k) {
            corruptAllPaused = true;
            break;
          }
          if (entry.paused) pausedSet.add(k);
          if (typeof entry.profileSha256 === 'string') {
            registeredHashes.set(k, entry.profileSha256.toLowerCase());
            shaByAlias.set(k, entry.profileSha256.toLowerCase());
          }
        }
      }
    }
  } catch {
    corruptAllPaused = true;
  }

  const runtimePath = path.join(acDir, 'official-runtime.json');
  try {
    if (fs.existsSync(runtimePath)) {
      const rt = JSON.parse(fs.readFileSync(runtimePath, 'utf8'));
      if (!rt || typeof rt !== 'object' || Array.isArray(rt) || typeof rt.alias !== 'string' || !rt.alias || typeof rt.paused !== 'boolean') {
        corruptAllPaused = true;
      } else {
        if (rt.paused === true) pausedSet.add(rt.alias);
        if (typeof rt.profileSha256 === 'string') runtimeHashes.set(rt.alias, rt.profileSha256.toLowerCase());
        if (typeof rt.profileSha256 === 'string' && !shaByAlias.has(rt.alias)) {
          shaByAlias.set(rt.alias, rt.profileSha256.toLowerCase());
        }
      }
    }
  } catch {
    corruptAllPaused = true;
  }
  return { pausedSet, shaByAlias, corruptAllPaused, registeredHashes, runtimeHashes };
}

// Evidence only: never repair a mismatch or return profile material.
export function observeProfileAgreement(alias, env = process.env, platform = process.platform) {
  if (platform !== 'win32' || !env.APPDATA || !env.LOCALAPPDATA ||
      typeof alias !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,48}$/i.test(alias)) return null;
  const registry = readLocalPausedAliasesFailClosed(env, platform);
  if (registry.corruptAllPaused || registry.pausedSet.has(alias)) return null;
  const registered = registry.registeredHashes.get(alias);
  const runtime = registry.runtimeHashes.get(alias);
  if (![registered, runtime].every(v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v))) return null;
  try {
    const file = path.join(resolveProfileDir(env, platform), alias + '.yaml');
    if (!fs.lstatSync(file).isFile()) return null;
    const actual = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const result = { recordsAgree: registered === runtime, matchesRegistry: actual === registered, matchesRuntime: actual === runtime };
    // Startup is a separate snapshot without an alias. Never infer ownership or trust from it.
    const startupPath = path.join(env.LOCALAPPDATA, 'AgentContinue', 'official-runtime-startup.json');
    try {
      const stat = fs.lstatSync(startupPath);
      result.startup = null;
      if (!stat.isFile() || stat.size > 4096) return result;
      const snapshot = JSON.parse(fs.readFileSync(startupPath, 'utf8'));
      if (snapshot?.format === 'agent-continue-official-startup' && snapshot.version === 1 &&
          typeof snapshot.enabled === 'boolean' && typeof snapshot.profileSha256 === 'string' &&
          /^[a-f0-9]{64}$/i.test(snapshot.profileSha256)) {
        const digest = snapshot.profileSha256.toLowerCase();
        result.startup = { enabled: snapshot.enabled, matchesRuntime: digest === runtime, matchesFile: digest === actual };
      }
    } catch (error) {
      if (error.code !== 'ENOENT') result.startup = null;
    }
    return result;
  } catch { return null; }
}

function profileHold(alias, fullPath, registry) {
  if (registry.corruptAllPaused) return 'registry_invalid';
  if (registry.pausedSet.has(alias)) return 'pause_recorded';
  // A partial publication may leave the file matching only one registration.
  if (registry.registeredHashes.has(alias) && registry.runtimeHashes.has(alias) &&
      registry.registeredHashes.get(alias) !== registry.runtimeHashes.get(alias)) return 'profile_changed';
  const expected = registry.shaByAlias.get(alias);
  if (!expected) return null;
  try {
    if (!fs.lstatSync(fullPath).isFile()) return 'profile_unreadable';
    const actual = crypto.createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex');
    return actual === expected ? null : 'profile_changed';
  } catch { return 'profile_unreadable'; }
}

export function observeProfileHold(alias, env = process.env, platform = process.platform) {
  if (typeof alias !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,48}$/i.test(alias)) return 'unknown';
  const dir = resolveProfileDir(env, platform);
  if (!dir) return 'unknown';
  return profileHold(alias, path.join(dir, alias + '.yaml'), readLocalPausedAliasesFailClosed(env, platform));
}

export function discoverOfficialProfiles(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const profileDir = options.profileDir ?? resolveProfileDir(env, platform);
  if (!profileDir || !fs.existsSync(profileDir)) return [];
  const registry = readLocalPausedAliasesFailClosed(env, platform);
  const profiles = [];
  let dirEntries = [];
  try {
    dirEntries = fs.readdirSync(profileDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
  for (const entry of dirEntries) {
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    const fname = entry.name;
    if (!fname.toLowerCase().endsWith('.yaml') || /\.bak$/i.test(fname) || /\.tmp/i.test(fname)) continue;
    const alias = fname.slice(0, -5);
    if (!/^[a-z0-9][a-z0-9_-]{0,48}$/i.test(alias)) continue;
    const fullPath = path.join(profileDir, fname);
    const hold = profileHold(alias, fullPath, registry);
    const inspected = inspectOfficialProfile({ profile: alias, profileDir, env, platform });
    if (!inspected.exists) continue;
    profiles.push({
      alias: inspected.alias,
      profilePath: inspected.profilePath,
      tunnelId: inspected.tunnelId || null,
      valid: Boolean(inspected.valid),
      hasApiKeyRef: Boolean(inspected.hasApiKeyRef),
      hasFullMcp: Boolean(inspected.hasFullMcp),
      initGateEnabled: Boolean(inspected.initGateEnabled),
      healthUrlFile: inspected.healthUrlFile || null,
      healthUrlCandidates: inspected.healthUrlCandidates || [],
      paused: Boolean(hold),
      profileHold: hold,
    });
  }
  return profiles;
}

export function protectSecretFileWindows(filePath, runSpawnSync = spawnSync) {
  if (process.platform !== 'win32') {
    try { fs.chmodSync(filePath, 0o600); } catch { /* ignore */ }
    return;
  }
  try {
    const user = process.env.USERNAME || '';
    if (user) {
      runSpawnSync('icacls.exe', [filePath, '/inheritance:r', '/grant:r', `${user}:(R,W)`], {
        encoding: 'utf8', windowsHide: true, timeout: 5000,
      });
    }
  } catch { /* best-effort ACL tightening */ }
}

export function protectAdminKeyAtRest({
  key,
  dataDir,
  platform = process.platform,
  env = process.env,
  spawnSync: runSpawnSync = spawnSync,
} = {}) {
  const literal = String(key || '').trim();
  if (!literal || !dataDir) return { ok: false, mechanism: 'none', encryptedPath: null };
  const secretsDir = path.join(dataDir, 'secrets');
  const dpapiFile = path.join(secretsDir, 'openai-admin-key.dpapi');
  const legacyPlainFile = path.join(secretsDir, 'openai-admin-key.txt');
  try { fs.rmSync(legacyPlainFile, { force: true }); } catch { /* ignore */ }
  if (platform !== 'win32') {
    return { ok: false, mechanism: 'none', encryptedPath: null };
  }
  const systemRoot = env?.SystemRoot || 'C:\\Windows';
  const ps = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = [
    "$ErrorActionPreference = 'Stop';",
    'Add-Type -AssemblyName System.Security;',
    '$raw = [Console]::In.ReadToEnd();',
    'if (-not $raw -or -not $raw.Trim()) { exit 2 }',
    '$bytes = [Text.Encoding]::UTF8.GetBytes($raw.Trim());',
    '$enc = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser);',
    '[Convert]::ToBase64String($enc)',
  ].join(' ');
  let res;
  try {
    res = runSpawnSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
      input: literal,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000,
    });
  } catch {
    return { ok: false, mechanism: 'none', encryptedPath: null };
  }
  const b64 = String(res?.stdout || '').trim();
  if (res?.status !== 0 || !b64 || !/^[A-Za-z0-9+/=]+$/.test(b64)) {
    return { ok: false, mechanism: 'none', encryptedPath: null };
  }
  fs.mkdirSync(secretsDir, { recursive: true });
  const tmpFile = `${dpapiFile}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmpFile, b64 + '\n', { encoding: 'utf8', mode: 0o600 });
    protectSecretFileWindows(tmpFile, runSpawnSync);
    fs.renameSync(tmpFile, dpapiFile);
    protectSecretFileWindows(dpapiFile, runSpawnSync);
    return { ok: true, mechanism: 'win32-dpapi-currentuser', encryptedPath: dpapiFile };
  } catch {
    try { fs.rmSync(tmpFile, { force: true }); } catch { /* ignore */ }
    return { ok: false, mechanism: 'none', encryptedPath: null };
  }
}

export function unprotectAdminKeyAtRest({
  dataDir,
  platform = process.platform,
  env = process.env,
  spawnSync: runSpawnSync = spawnSync,
} = {}) {
  if (!dataDir || platform !== 'win32') return '';
  const dpapiFile = path.join(dataDir, 'secrets', 'openai-admin-key.dpapi');
  if (!fs.existsSync(dpapiFile)) return '';
  let b64 = '';
  try {
    b64 = fs.readFileSync(dpapiFile, 'utf8').trim();
  } catch {
    return '';
  }
  if (!b64 || !/^[A-Za-z0-9+/=]+$/.test(b64)) return '';
  const systemRoot = env?.SystemRoot || 'C:\\Windows';
  const ps = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = [
    "$ErrorActionPreference = 'Stop';",
    'Add-Type -AssemblyName System.Security;',
    '$b64 = ([Console]::In.ReadToEnd()).Trim();',
    '$enc = [Convert]::FromBase64String($b64);',
    '$dec = [Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser);',
    '[Text.Encoding]::UTF8.GetString($dec)',
  ].join(' ');
  try {
    const res = runSpawnSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
      input: b64,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000,
    });
    return res?.status === 0 ? String(res.stdout || '').trim() : '';
  } catch {
    return '';
  }
}

function normalizeComparePath(p, platform = process.platform) {
  if (typeof p !== 'string' || !p) return '';
  const slash = p.replace(/\\/g, '/').replace(/\/+$/, '');
  return platform === 'win32' ? slash.toLowerCase() : slash;
}

function parseExactMcpCommandParts(cmd) {
  if (typeof cmd !== 'string') return null;
  const trimmed = cmd.trim();
  if (!trimmed || /[&|;<>\r\n`$']/.test(trimmed)) return null;
  const tokens = [];
  let i = 0;
  while (i < trimmed.length) {
    while (i < trimmed.length && /\s/.test(trimmed[i])) i += 1;
    if (i >= trimmed.length) break;
    if (trimmed[i] === '"') {
      const end = trimmed.indexOf('"', i + 1);
      if (end < 0) return null;
      tokens.push(trimmed.slice(i + 1, end));
      i = end + 1;
      if (i < trimmed.length && !/\s/.test(trimmed[i])) return null;
    } else {
      let end = i;
      while (end < trimmed.length && !/\s/.test(trimmed[end]) && trimmed[end] !== '"') end += 1;
      if (end < trimmed.length && trimmed[end] === '"') return null;
      tokens.push(trimmed.slice(i, end));
      i = end;
    }
    if (tokens.length > 3) return null;
  }
  if (tokens.length === 2 && tokens[0] && tokens[1]) return tokens;
  if (tokens.length === 3 && tokens[0] && tokens[1].startsWith('--env-file=') && tokens[2]) return tokens;
  return null;
}

function isStrictBridgeManagedProfile(inspected, mcpScript, platform = process.platform, runSpawnSync = spawnSync, dataDir = null) {
  if (!inspected?.exists || !inspected.valid || !inspected.hasFullMcp || !inspected.initGateEnabled) {
    return false;
  }
  const baseUrl = String(inspected.parsed?.control_plane?.base_url || 'https://api.openai.com').trim().replace(/\/+$/, '');
  if (baseUrl !== 'https://api.openai.com') return false;
  const cmds = inspected.parsed?.mcp?.commands;
  if (!Array.isArray(cmds) || cmds.length !== 1) return false;
  const parts = parseExactMcpCommandParts(cmds[0]?.command);
  if (!parts) return false;
  const exeTok = parts[0];
  const scriptTok = parts.length === 3 ? parts[2] : parts[1];

  const installRoots = [];
  const seenRoots = new Set();
  const addInstallRoot = (candidate) => {
    if (typeof candidate !== 'string' || !candidate) return;
    const norm = normalizeComparePath(candidate, platform);
    if (!norm || seenRoots.has(norm)) return;
    seenRoots.add(norm);
    installRoots.push(candidate);
  };
  if (typeof dataDir === 'string' && dataDir) addInstallRoot(dataDir);
  if (typeof mcpScript === 'string' && mcpScript) {
    const parentDir = path.dirname(mcpScript);
    if (path.basename(parentDir).toLowerCase() === 'launcher') {
      addInstallRoot(path.resolve(mcpScript, '..', '..'));
    } else if (
      path.basename(parentDir).toLowerCase() === 'desktop-commander'
      && path.basename(path.dirname(parentDir)).toLowerCase() === 'native'
    ) {
      const containerDir = path.resolve(mcpScript, '..', '..', '..');
      const containerBase = path.basename(containerDir).toLowerCase();
      if (containerBase === 'app') {
        addInstallRoot(path.dirname(containerDir));
      } else if (path.basename(path.dirname(containerDir)).toLowerCase() === 'releases') {
        addInstallRoot(path.resolve(containerDir, '..', '..'));
      }
    }
  }

  const candidateScripts = [];
  const seenScripts = new Set();
  const addCandidateScript = (candidate) => {
    if (typeof candidate !== 'string' || !candidate) return;
    const norm = normalizeComparePath(candidate, platform);
    if (!norm || seenScripts.has(norm)) return;
    seenScripts.add(norm);
    candidateScripts.push(candidate);
  };
  addCandidateScript(mcpScript);
  for (const rootDir of installRoots) {
    const launcherCandidate = path.join(rootDir, 'launcher', 'windows-full-mcp.mjs');
    if (isSafeRegularFile(launcherCandidate)) addCandidateScript(launcherCandidate);
    const appCandidate = path.join(rootDir, 'app', 'native', 'desktop-commander', 'windows-full-mcp.mjs');
    if (isSafeRegularFile(appCandidate)) addCandidateScript(appCandidate);
    try {
      if (!readReleasePointer(rootDir).exists) continue;
      const active = resolveActiveRelease({
        installDir: rootDir,
        verifyIntegrity: true,
        allowLegacyFallback: false,
        platform,
      });
      if (!active.ok) return false;
      // The installed launcher is outside the immutable release tree.
      if (fs.existsSync(launcherCandidate)) {
        const source = path.join(active.releaseDir, 'bridge', 'mcp-stdio-launcher.mjs');
        if (!isSafeRegularFile(launcherCandidate, fs.statSync(source).size) ||
            !fs.readFileSync(source).equals(fs.readFileSync(launcherCandidate))) return false;
      }
      addCandidateScript(active.mcpEntry);
    } catch { return false; }
  }

  if (parts.length === 3) {
    const envPath = parts[1].slice('--env-file='.length);
    if (!envPath) return false;
    const expectedEnvCandidates = new Set();
    const envRoots = [...installRoots];
    if (typeof mcpScript === 'string' && mcpScript) {
      envRoots.push(path.resolve(mcpScript, '..', '..', '..'), path.resolve(mcpScript, '..', '..'));
    }
    for (const rootDir of envRoots.filter(Boolean)) {
      const candidate = path.join(rootDir, 'mcp-stdio.env');
      expectedEnvCandidates.add(normalizeComparePath(candidate, platform));
      expectedEnvCandidates.add(normalizeComparePath(resolveShortPathIfSpaced(candidate, platform, runSpawnSync), platform));
    }
    if (!expectedEnvCandidates.has(normalizeComparePath(envPath, platform))) return false;
  }

  const exeNorm = normalizeComparePath(exeTok, platform);
  const scriptNorm = normalizeComparePath(scriptTok, platform);
  const allowedExes = new Set([
    normalizeComparePath(process.execPath, platform),
    normalizeComparePath(resolveShortPathIfSpaced(process.execPath, platform, runSpawnSync), platform),
  ]);
  const allowedScripts = new Set();
  for (const candidate of candidateScripts) {
    allowedScripts.add(normalizeComparePath(candidate, platform));
    allowedScripts.add(normalizeComparePath(resolveShortPathIfSpaced(candidate, platform, runSpawnSync), platform));
  }
  return allowedExes.has(exeNorm) && allowedScripts.has(scriptNorm);
}

function isRegularNonSymlinkFile(filePath) {
  return isSafeRegularFile(filePath);
}

// Diagnostic only: command compatibility does not establish account ownership.
export function observeManagedCommand(alias, dataDir, env = process.env, platform = process.platform) {
  if (platform !== 'win32' || !env.APPDATA || !dataDir || typeof alias !== 'string' ||
      !/^[a-z0-9][a-z0-9_-]{0,48}$/i.test(alias)) return null;
  try {
    const inspected = inspectOfficialProfile({ profile: alias, env, platform });
    if (!inspected.exists || !readReleasePointer(dataDir).exists) return null;
    return isStrictBridgeManagedProfile(inspected, defaultWindowsMcpScriptPath(dataDir), platform, spawnSync, dataDir);
  } catch { return null; }
}

export function syncNativeProfileShaIfUnpaused({
  alias,
  profilePath,
  mcpScript,
  dataDir = null,
  previousProfileSha = null,
  env = process.env,
  platform = process.platform,
  runSpawnSync = spawnSync,
} = {}) {
  try {
    if (platform !== 'win32' || !env?.LOCALAPPDATA || !env.APPDATA || !alias || !profilePath || !mcpScript) return false;
    // Native registration belongs to the user's canonical profile, not a same-name staging copy.
    if (!/^[a-z0-9][a-z0-9_-]{0,48}$/i.test(alias) || !path.isAbsolute(env.APPDATA)) return false;
    const registeredDir = resolveProfileDir(env, platform);
    if (path.relative(path.join(registeredDir, alias + '.yaml'), profilePath) !== '' ||
        !fs.lstatSync(registeredDir).isDirectory()) return false;
    if (dataDir && readBridgePausedFailClosed(dataDir)) return false;
    if (!isRegularNonSymlinkFile(profilePath)) return false;
    const profileDigest = () => crypto.createHash('sha256').update(fs.readFileSync(profilePath)).digest('hex');
    const newSha = profileDigest();
    const profileUnchanged = () => fs.lstatSync(registeredDir).isDirectory() &&
      isRegularNonSymlinkFile(profilePath) && profileDigest() === newSha;
    const inspected = inspectOfficialProfile({
      profile: alias,
      profileDir: path.dirname(profilePath),
      env,
      platform,
    });
    if (!isStrictBridgeManagedProfile(inspected, mcpScript, platform, runSpawnSync, dataDir)) {
      return false;
    }
    if (!profileUnchanged()) return false;
    const acDir = path.join(env.LOCALAPPDATA, 'AgentContinue');
    const shaHexRe = /^[a-f0-9]{64}$/i;

    const rtPath = path.join(acDir, 'official-runtime.json');
    const originals = new Map();
    const readSnapshot = file => {
      const raw = fs.readFileSync(file, 'utf8');
      const parsed = JSON.parse(raw);
      originals.set(file, raw);
      return parsed;
    };
    let rt = null;
    let preSyncRtSha = null;
    if (fs.existsSync(rtPath)) {
      if (!isRegularNonSymlinkFile(rtPath)) return false;
      try {
        rt = readSnapshot(rtPath);
      } catch {
        return false;
      }
      if (!rt || typeof rt !== 'object' || Array.isArray(rt)) return false;
      if (rt.alias === alias) {
        if (rt.paused !== false) return false;
        if (typeof rt.profileSha256 === 'string' && shaHexRe.test(rt.profileSha256)) {
          preSyncRtSha = rt.profileSha256.toLowerCase();
        }
      }
    }

    const tunnelsPath = path.join(acDir, 'official-tunnels.json');
    let tunnelsData = null;
    let tunnelsEntries = null;
    let targetEntry = null;
    if (fs.existsSync(tunnelsPath)) {
      if (!isRegularNonSymlinkFile(tunnelsPath)) return false;
      try {
        tunnelsData = readSnapshot(tunnelsPath);
      } catch {
        return false;
      }
      tunnelsEntries = tunnelsData?.entries;
      if (!tunnelsData || typeof tunnelsData !== 'object' || Array.isArray(tunnelsData)
        || !tunnelsEntries || typeof tunnelsEntries !== 'object' || Array.isArray(tunnelsEntries)) {
        return false;
      }
      for (const [k, entry] of Object.entries(tunnelsEntries)) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.paused !== 'boolean' || entry.alias !== k) {
          return false;
        }
      }
      targetEntry = tunnelsEntries[alias] ?? null;
      if (targetEntry && targetEntry.paused !== false) return false;
    }

    let updated = false;
    const pending = [];

    if (
      rt
      && rt.alias === alias
      && rt.paused === false
      && typeof rt.profileSha256 === 'string'
      && rt.profileSha256.toLowerCase() !== newSha
    ) {
      const nextRt = { ...rt, profileSha256: newSha };
      pending.push([rtPath, nextRt]);
    }

    if (
      targetEntry
      && targetEntry.paused === false
      && typeof targetEntry.profileSha256 === 'string'
      && targetEntry.profileSha256.toLowerCase() !== newSha
    ) {
      const nextData = {
        ...tunnelsData,
        entries: {
          ...tunnelsEntries,
          [alias]: { ...targetEntry, profileSha256: newSha },
        },
      };
      pending.push([tunnelsPath, nextData]);
    }

    const expectedStartupPrevSha = typeof previousProfileSha === 'string' && shaHexRe.test(previousProfileSha)
      ? previousProfileSha.toLowerCase()
      : preSyncRtSha;
    const startupPath = path.join(acDir, 'official-runtime-startup.json');
    if (expectedStartupPrevSha && isSafeRegularFile(startupPath, 4096)) {
      try {
        const startup = readSnapshot(startupPath);
        if (
          startup
          && typeof startup === 'object'
          && !Array.isArray(startup)
          && startup.format === 'agent-continue-official-startup'
          && startup.version === 1
          && typeof startup.enabled === 'boolean'
          && typeof startup.profileSha256 === 'string'
          && shaHexRe.test(startup.profileSha256)
          && startup.profileSha256.toLowerCase() === expectedStartupPrevSha
          && startup.profileSha256.toLowerCase() !== newSha
        ) {
          pending.push([startupPath, { ...startup, profileSha256: newSha }]);
        }
      } catch { /* ignore malformed or inaccessible official-runtime-startup.json */ }
    }

    // Stage all eligible snapshots before publishing any. Separate renames are not crash-atomic.
    const staged = new Map();
    const committed = [];
    let complete = false;
    const matches = (file, raw) => isRegularNonSymlinkFile(file) && fs.readFileSync(file, 'utf8') === raw;
    try {
      for (const [dest, data] of pending) {
        const temp = `${dest}.tmp.${process.pid}`;
        const fd = fs.openSync(temp, 'wx', 0o600);
        const published = JSON.stringify(data) + '\n';
        staged.set(temp, {dest, published});
        try { fs.writeFileSync(fd, published, 'utf8'); }
        finally { fs.closeSync(fd); }
      }
      for (const [temp, {dest, published}] of staged) {
        // A pause or reconfiguration can arrive during staging or between renames.
        if (dataDir && readBridgePausedFailClosed(dataDir)) return false;
        for (const file of [rtPath, tunnelsPath, startupPath]) {
          if (!originals.has(file)) {
            if (file !== startupPath && fs.existsSync(file)) return false;
          } else if (!isRegularNonSymlinkFile(file) || fs.readFileSync(file, 'utf8') !== originals.get(file)) {
            return false;
          }
        }
        if (!matches(temp, published)) return false;
        if (!profileUnchanged()) return false;
        fs.renameSync(temp, dest);
        committed.push({dest, published, before: originals.get(dest)});
        originals.set(dest, published);
        staged.delete(temp);
        updated = true;
      }
      complete = true;
    } finally {
      // Compensate in reverse order, never intentionally replacing a later edit or pause.
      if (!complete) for (const {dest, published, before} of committed.reverse()) {
        const undo = `${dest}.rollback.${process.pid}`;
        let created = false;
        try {
          if (!matches(dest, published)) continue;
          const fd = fs.openSync(undo, 'wx', 0o600);
          created = true;
          try { fs.writeFileSync(fd, before, 'utf8'); }
          finally { fs.closeSync(fd); }
          if (!matches(undo, before) || !matches(dest, published)) continue;
          fs.renameSync(undo, dest);
          created = false;
        } catch { /* preserve the failed result and attempt remaining restores */ }
        finally {
          if (created) try { fs.unlinkSync(undo); } catch { /* best effort */ }
        }
      }
      for (const temp of staged.keys()) {
        try { fs.unlinkSync(temp); } catch { /* best effort */ }
      }
    }

    return updated;
  } catch {
    return false;
  }
}

function changesTunnelBinding(existing, requested) {
  return Boolean(existing.exists && requested && existing.tunnelId !== requested);
}

// Standalone releases omit runtime-diagnostics.mjs. Use the same recovery
// sentinel so only one participant can inspect an abandoned lock at a time.
function recoverOfficialProfileLock(file) {
  const guard = file + '.recovery';
  const fd = fs.openSync(guard, 'wx', 0o600);
  try {
    const before = fs.lstatSync(file, {bigint:true, throwIfNoEntry:false});
    if (!before) return;
    if (!before.isFile() || before.size > 256n || before.nlink !== 1n) return;
    const raw = fs.readFileSync(file, 'utf8');
    const owner = JSON.parse(raw);
    if (owner?.format !== 'agent-continue-official-lock' || owner.version !== 1 ||
        Object.keys(owner).length !== 3 || !Number.isInteger(owner.pid) ||
        owner.pid <= 0 || owner.pid > 0x7fffffff) return;
    try { process.kill(owner.pid, 0); return; }
    catch (error) { if (error.code !== 'ESRCH') return; }
    const now = fs.lstatSync(file, {bigint:true});
    if (before.dev === now.dev && before.ino === now.ino && now.isFile() &&
        fs.readFileSync(file, 'utf8') === raw) fs.unlinkSync(file);
  } finally {
    const original = fs.fstatSync(fd, {bigint:true});
    fs.closeSync(fd);
    if (sameLockFile(guard, original)) fs.unlinkSync(guard);
  }
}

// Compare two handles: older Windows Node builds may report dev=0 for lstat.
function sameLockFile(file, original) {
  const current = fs.lstatSync(file, {bigint:true, throwIfNoEntry:false});
  if (!current?.isFile() || current.nlink !== 1n || current.ino !== original.ino ||
      current.birthtimeNs !== original.birthtimeNs || original.ino === 0n) return false;
  const fd = fs.openSync(file, 'r');
  try {
    const opened = fs.fstatSync(fd, {bigint:true});
    return opened.dev === original.dev && opened.ino === original.ino &&
      opened.birthtimeNs === original.birthtimeNs && opened.nlink === 1n;
  } finally { fs.closeSync(fd); }
}

function withOfficialProfileLock(env, run) {
  const root = path.join(env.LOCALAPPDATA, 'AgentContinue');
  fs.mkdirSync(root, {recursive:true, mode:0o700});
  if (!fs.lstatSync(root).isDirectory()) throw new Error('invalid_official_control_state');
  const file = path.join(root, 'official-runtime.lock');
  let fd;
  try { fd = fs.openSync(file, 'wx', 0o600); }
  catch (error) {
    if (error.code !== 'EEXIST') throw new Error('official_control_lock_failed');
    try {
      recoverOfficialProfileLock(file);
      fd = fs.openSync(file, 'wx', 0o600);
    } catch { throw new Error('official_control_busy'); }
  }
  let identity;
  try {
    identity = fs.fstatSync(fd, {bigint:true});
    fs.writeFileSync(fd, JSON.stringify({format:'agent-continue-official-lock',version:1,pid:process.pid}) + '\n');
    return run();
  } finally {
    fs.closeSync(fd);
    try {
      if (identity && sameLockFile(file, identity)) fs.unlinkSync(file);
    } catch { /* never remove an unverified lock */ }
  }
}

export function configureOrUpgradeOfficialProfile(options = {}) {
  const dataDir = options.dataDir;
  const alias = String(options.profile || DEFAULT_OPENAI_PROFILE).trim() || DEFAULT_OPENAI_PROFILE;
  if (!/^[a-z0-9][a-z0-9_-]{0,48}$/i.test(alias)) {
    throw new Error('invalid_profile_alias');
  }
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const runSpawnSync = options.spawnSync ?? spawnSync;
  const profileDir = options.profileDir ?? resolveProfileDir(env, platform);
  const stateDir = options.stateDir ?? resolveStateDir(env);
  // A sandbox or secondary bridge must not take over the desktop's shared profile.
  if (platform === 'win32' && process.env.APPDATA) {
    const shared = resolveProfileDir(process.env, 'win32');
    if (path.win32.relative(shared, profileDir) === '' &&
        (!process.env.LOCALAPPDATA || !dataDir ||
         path.win32.relative(path.join(process.env.LOCALAPPDATA, 'AgentContinueBridge'), dataDir) !== '')) {
      throw new Error('isolated_bridge_requires_separate_profile_dir');
    }
  }
  const run = () => configureProfileUnderLock(options, {alias, dataDir, env, platform, runSpawnSync, profileDir, stateDir});
  if (platform === 'win32' && env.APPDATA && env.LOCALAPPDATA &&
      !path.win32.relative(resolveProfileDir(env, platform), profileDir)) {
    return withOfficialProfileLock(env, run);
  }
  return run();
}

function configureProfileUnderLock(options, {alias, dataDir, env, platform, runSpawnSync, profileDir, stateDir}) {
  const target = path.join(profileDir, `${alias}.yaml`);
  const digest = () => crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex');
  const previousProfileSha = isRegularNonSymlinkFile(target) ? digest() : null;
  const existing = inspectOfficialProfile({ profile: alias, profileDir, env, platform });
  function checkOriginal() {
    if (existing.exists !== (previousProfileSha !== null) ||
        (existing.exists ? !isRegularNonSymlinkFile(target) || digest() !== previousProfileSha : fs.existsSync(target)))
      throw new Error('official_profile_changed_during_setup');
  }
  checkOriginal();

  const inputTunnelId = typeof options.tunnelId === 'string' ? options.tunnelId.trim() : '';
  const inputApiKey = typeof options.apiKey === 'string' ? options.apiKey.trim() : '';

  if (inputTunnelId && !/^tunnel_[a-zA-Z0-9_-]{6,128}$/.test(inputTunnelId)) {
    throw new Error('invalid_tunnel_id: Tunnel ID must start with tunnel_');
  }

  if (changesTunnelBinding(existing, inputTunnelId)) {
    throw new Error('tunnel_binding_requires_separate_profile');
  }
  let effectiveTunnelId = inputTunnelId || existing.tunnelId || '';
  let effectiveApiKeyRef = existing.parsed?.control_plane?.api_key || '';

  let backupReady = false;
  function ensureProfileBackup() {
    checkOriginal();
    if (!existing.exists || backupReady) return;
    const backup = existing.profilePath + '.bak';
    const temp = backup + '.tmp.' + crypto.randomUUID();
    try {
      if (!isRegularNonSymlinkFile(existing.profilePath)) throw new Error();
      fs.copyFileSync(existing.profilePath, temp, fs.constants.COPYFILE_EXCL);
      if (!fs.readFileSync(temp).equals(fs.readFileSync(existing.profilePath))) throw new Error();
      fs.renameSync(temp, backup);
      backupReady = true;
    } catch {
      try { fs.unlinkSync(temp); } catch { /* not created */ }
      throw new Error('official_profile_backup_failed');
    }
  }

  if (inputApiKey) {
    if (inputApiKey.startsWith('file:') || inputApiKey.startsWith('env:')) {
      effectiveApiKeyRef = inputApiKey;
    } else {
      ensureProfileBackup();
      const secretsDir = path.join(dataDir, 'secrets');
      fs.mkdirSync(secretsDir, { recursive: true });
      const keyFile = path.join(secretsDir, `${alias}.key`);
      fs.writeFileSync(keyFile, inputApiKey + '\n', { encoding: 'utf8', mode: 0o600 });
      protectSecretFileWindows(keyFile, runSpawnSync);
      effectiveApiKeyRef = `file:${keyFile}`;
    }
  }

  if (!effectiveTunnelId || !effectiveApiKeyRef) {
    return {
      ok: false,
      needsInput: true,
      alias,
      profilePath: existing.profilePath,
      hasTunnelId: Boolean(effectiveTunnelId),
      hasApiKey: Boolean(effectiveApiKeyRef),
      detail: 'OpenAI Tunnel ID and API Key are required for initial setup.',
    };
  }

  const mcpScript = options.mcpScriptPath || defaultWindowsMcpScriptPath(dataDir);
  const nodeCmd = formatMcpArgPath(process.execPath, platform, runSpawnSync);
  const scriptCmd = formatMcpArgPath(mcpScript, platform, runSpawnSync);
  let envFlagCmd = '';
  if (dataDir) {
    fs.mkdirSync(dataDir, { recursive: true });
    const mcpEnvPath = path.join(dataDir, 'mcp-stdio.env');
    const policyFilePosix = toPosixCmdPath(path.join(dataDir, 'bridge-policy.json'));
    const auditLogPosix = toPosixCmdPath(path.join(dataDir, 'audit.jsonl'));
    const desiredEnvBody = `AC_BRIDGE_POLICY_FILE=${policyFilePosix}\nAC_BRIDGE_AUDIT_LOG=${auditLogPosix}\n`;
    const curEnvBody = (() => {
      try { return fs.readFileSync(mcpEnvPath, 'utf8'); } catch { return ''; }
    })();
    if (curEnvBody !== desiredEnvBody) {
      const tmpEnvPath = `${mcpEnvPath}.tmp.${process.pid}`;
      fs.writeFileSync(tmpEnvPath, desiredEnvBody, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpEnvPath, mcpEnvPath);
      protectSecretFileWindows(mcpEnvPath, runSpawnSync);
    }
    const resolvedEnvPath = resolveShortPathIfSpaced(mcpEnvPath, platform, runSpawnSync);
    envFlagCmd = /\s/.test(resolvedEnvPath) ? `"--env-file=${resolvedEnvPath}"` : `--env-file=${resolvedEnvPath}`;
  }
  const desiredCommand = envFlagCmd ? `${nodeCmd} ${envFlagCmd} ${scriptCmd}` : `${nodeCmd} ${scriptCmd}`;
  const currentCommand = String(existing.parsed?.mcp?.commands?.[0]?.command || '').trim();

  const needsWrite = !existing.exists
    || Boolean(inputTunnelId)
    || Boolean(inputApiKey)
    || !existing.hasFullMcp
    || !existing.initGateEnabled
    || currentCommand !== desiredCommand;

  if (!needsWrite) {
    syncNativeProfileShaIfUnpaused({
      alias,
      profilePath: existing.profilePath,
      mcpScript,
      dataDir,
      env,
      platform,
      runSpawnSync,
    });
    return {
      ok: true,
      action: 'verified',
      alias,
      tunnelId: effectiveTunnelId,
      profilePath: existing.profilePath,
      healthUrlFile: existing.healthUrlFile,
      detail: `Official profile '${alias}' already uses full Windows + SSH + Computer Use MCP with 409 init gate enabled.`,
    };
  }

  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(path.join(stateDir, 'health'), { recursive: true });
  fs.mkdirSync(path.join(stateDir, 'logs'), { recursive: true });

  ensureProfileBackup();

  const baseObj = existing.parsed && typeof existing.parsed === 'object'
    ? JSON.parse(JSON.stringify(existing.parsed))
    : {};

  const nextProfile = {
    ...baseObj,
    admin_ui: { ...(baseObj.admin_ui || {}), open_browser: false },
    config_version: 1,
    control_plane: {
      ...(baseObj.control_plane || {}),
      api_key: effectiveApiKeyRef,
      base_url: baseObj.control_plane?.base_url || 'https://api.openai.com',
      tunnel_id: effectiveTunnelId,
    },
    health: {
      ...(baseObj.health || {}),
      listen_addr: baseObj.health?.listen_addr || '127.0.0.1:0',
      url_file: baseObj.health?.url_file || path.join(stateDir, 'health', `${alias}.url`),
    },
    log: {
      ...(baseObj.log || {}),
      file: baseObj.log?.file || path.join(stateDir, 'logs', `${alias}.log`),
      format: 'json',
      level: 'info',
    },
    mcp: {
      ...(baseObj.mcp || {}),
      commands: [
        {
          channel: 'main',
          command: desiredCommand,
        },
      ],
      stdio_send_initialized_notification: true,
    },
  };

  const tmpFile = `${existing.profilePath}.tmp.${process.pid}`;
  const fd = fs.openSync(tmpFile, 'wx', 0o600);
  let cleanup = true;
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(nextProfile, null, 2) + '\n', 'utf8');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    checkOriginal();
    if (existing.exists) {
      fs.renameSync(tmpFile, target);
      cleanup = false;
    } else {
      // Create without replacing a profile that appeared after the last check.
      fs.linkSync(tmpFile, target);
    }
  } finally {
    if (cleanup) try { fs.unlinkSync(tmpFile); } catch { /* best effort */ }
  }
  syncNativeProfileShaIfUnpaused({
    alias,
    profilePath: existing.profilePath,
    mcpScript,
    dataDir,
    previousProfileSha,
    env,
    platform,
    runSpawnSync,
  });

  return {
    ok: true,
    action: existing.exists ? 'upgraded' : 'created',
    alias,
    tunnelId: effectiveTunnelId,
    profilePath: existing.profilePath,
    healthUrlFile: nextProfile.health.url_file,
    detail: existing.exists
      ? `Upgraded '${alias}' to full Windows + SSH + Computer Use MCP with 409 init gate (backup saved).`
      : `Created official profile '${alias}' with full Windows + SSH + Computer Use MCP and protected API key file.`,
  };
}

function parseDoctorOutputPayload(raw, exitCode) {
  let parsed = null;
  try {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start >= 0 && end > start) {
      parsed = JSON.parse(raw.slice(start, end + 1));
    }
  } catch { /* ignore */ }

  const rawChecks = Array.isArray(parsed?.checks) ? parsed.checks.slice(0, 32) : [];
  const checks = rawChecks.map(c => {
    const msg = c?.detail ?? c?.message;
    const cleanMsg = msg !== undefined && msg !== null ? sanitizeAuditString(msg, 120) : '';
    return {
      id: sanitizeAuditString(String(c?.id || c?.name || 'unknown'), 64) || 'unknown',
      status: String(c?.status || 'UNKNOWN').toUpperCase(),
      ...(cleanMsg ? { detail: cleanMsg } : {}),
    };
  });
  const passed = checks.filter(c => c.status === 'PASS' || c.status === 'OK').length;
  const failedChecks = checks.filter(c => c.status === 'FAIL' || c.status === 'ERROR');
  const skipped = checks.filter(c => c.status === 'SKIP' || c.status === 'WARN').length;

  return {
    ok: failedChecks.length === 0 && checks.length > 0,
    exitCode,
    checks,
    passed,
    failed: failedChecks.length,
    failedIds: failedChecks.map(c => c.id),
    skipped,
    detail: sanitizeAuditString(checks.length
      ? `Official doctor: ${passed} PASS, ${failedChecks.length} FAIL, ${skipped} SKIP.`
      : `Official doctor returned no structured output (exit ${exitCode}).`, 180),
  };
}

export function runOfficialDoctorJson(options = {}) {
  const exePath = options.tunnelClientPath;
  const alias = String(options.profile || DEFAULT_OPENAI_PROFILE).trim() || DEFAULT_OPENAI_PROFILE;
  const profileDir = options.profileDir ?? resolveProfileDir(options.env ?? process.env, options.platform ?? process.platform);
  const runSpawnSync = options.spawnSync ?? spawnSync;

  if (!exePath || !fs.existsSync(exePath)) {
    return { ok: false, checks: [], passed: 0, failed: 0, skipped: 0, detail: 'tunnel-client binary missing.' };
  }

  const r = runSpawnSync(exePath, ['doctor', '--profile-dir', profileDir, '--profile', alias, '--json'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 25000,
  });

  const raw = (r.stdout || '').trim() || (r.stderr || '').trim();
  return parseDoctorOutputPayload(raw, r.status);
}

export async function runOfficialDoctorJsonAsync(options = {}) {
  if (typeof options.spawnSync === 'function') {
    return runOfficialDoctorJson(options);
  }
  const exePath = options.tunnelClientPath;
  const alias = String(options.profile || DEFAULT_OPENAI_PROFILE).trim() || DEFAULT_OPENAI_PROFILE;
  const profileDir = options.profileDir ?? resolveProfileDir(options.env ?? process.env, options.platform ?? process.platform);
  if (!exePath || !fs.existsSync(exePath)) {
    return { ok: false, checks: [], passed: 0, failed: 0, skipped: 0, detail: 'tunnel-client binary missing.' };
  }
  try {
    const r = await execFileAsync(exePath, ['doctor', '--profile-dir', profileDir, '--profile', alias, '--json'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 25000,
    });
    const raw = (r.stdout || '').trim() || (r.stderr || '').trim();
    return parseDoctorOutputPayload(raw, 0);
  } catch (err) {
    const raw = String(err?.stdout || '').trim() || String(err?.stderr || '').trim();
    return parseDoctorOutputPayload(raw, typeof err?.code === 'number' ? err.code : 1);
  }
}

export async function probeTunnelLoopbackHealth(healthUrlOrCandidates, fetchImpl = globalThis.fetch) {
  const candidates = Array.isArray(healthUrlOrCandidates)
    ? healthUrlOrCandidates.filter(c => typeof c === 'string' && c.trim())
    : (typeof healthUrlOrCandidates === 'string' && healthUrlOrCandidates.trim() ? [healthUrlOrCandidates.trim()] : []);
  if (!candidates.length || typeof fetchImpl !== 'function') {
    return { reachable: false, ready: false, mcpState: 'not_observed' };
  }
  let sawUnreachableUrl = false;
  for (const healthUrlFile of candidates) {
    if (!fs.existsSync(healthUrlFile)) continue;
    let baseUrl = '';
    try {
      baseUrl = fs.readFileSync(healthUrlFile, 'utf8').trim().replace(/\/+$/, '');
    } catch {
      continue;
    }
    if (!/^http:\/\/127\.0\.0\.1:\d+$/i.test(baseUrl)) continue;
    sawUnreachableUrl = true;
    try {
      const readyRes = await fetchImpl(`${baseUrl}/readyz`, { signal: AbortSignal.timeout(3000), redirect: 'error' });
      let mcpState = 'not_observed';
      let mcpObservation = null;
      try {
        const mcpRes = await fetchImpl(`${baseUrl}/health/mcp`, { signal: AbortSignal.timeout(3000), redirect: 'error' });
        const mcpJson = await mcpRes.json().catch(() => null);
        // Tunnel 0.0.22 can report HTTP 200 with status=unknown, state=not_observed.
        if (mcpRes.ok && mcpJson && (mcpJson.component === undefined || mcpJson.component === 'mcp')) {
          const detail = mcpJson.state ?? mcpJson.status;
          const info = mcpJson.details;
          if (info && typeof info === 'object' && !Array.isArray(info)) {
            const list = info.tools_list;
            // Only discovery metadata; never retain tool names, identity or call payloads.
            mcpObservation = {
              initializeOk: info.initialize?.ok === true,
              serverDiscoverOk: info.server_discover?.ok === true,
              toolsListComplete: list?.ok === true && list.complete === true &&
                !list.partial && !list.limited && !mcpJson.limited,
              retainedToolCount: Number.isSafeInteger(list?.retained_count) && list.retained_count >= 0
                ? list.retained_count : null,
            };
          }
          if (mcpJson.limited === true) mcpState = 'limited';
          else if (typeof detail === 'string' && /^[a-z][a-z0-9_-]{0,47}$/.test(detail)) {
            mcpState = detail === 'ready' && ['unknown', 'error', 'failed', 'degraded'].includes(mcpJson.status)
              ? mcpJson.status : detail;
          }
        }
      } catch { /* optional endpoint */ }
      return {
        reachable: true,
        ready: readyRes.ok,
        mcpState,
        mcpObservation,
        healthUrl: baseUrl,
        urlFile: healthUrlFile,
      };
    } catch { /* try next candidate */ }
  }
  return { reachable: false, ready: false, mcpState: sawUnreachableUrl ? 'unreachable' : 'not_observed' };
}

export function controlPollRetrying(data) {
  const failures = data?.details?.consecutive_failures;
  return data?.schema_version === 1 && data.component === 'control-plane' &&
    data.state === 'polling' && Number.isSafeInteger(failures) && failures > 0;
}

export async function checkSetupControlPlane(health, fetchImpl = globalThis.fetch) {
  if (!health.ready || !/^http:\/\/127\.0\.0\.1:\d+$/.test(health.healthUrl)) return health;
  try {
    const res = await fetchImpl(health.healthUrl + '/health/control-plane', {
      signal: AbortSignal.timeout(1500), redirect: 'error',
    });
    if (res.status !== 200) return health;
    const data = await res.json();
    const {current_poll_age_seconds: age, deadline_seconds: deadline} = data?.details ?? {};
    if (data?.schema_version === 1 && data.component === 'control-plane' &&
        data.state === 'polling' && Number.isFinite(age) && Number.isFinite(deadline) &&
        deadline > 0 && age > deadline) {
      return {...health, ready:false, pollOverdue:true, mcpState:'not_observed', mcpObservation:null};
    }
    if (controlPollRetrying(data)) {
      return {...health, ready:false, pollRetrying:true, mcpState:'not_observed', mcpObservation:null};
    }
  } catch { /* Older clients may not expose control-plane timing. */ }
  return health;
}

const MCP_HANDSHAKE_TIMEOUT_MS = 15000;
const MCP_HANDSHAKE_MAX_STDOUT_BYTES = 8 * 1024 * 1024;
const MCP_HANDSHAKE_DRAIN_GRACE_MS = 3000;

function buildMcpHandshakeInput() {
  return [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'one-click-doctor', version: '6.8.4' } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
  ].join('\n') + '\n';
}

function buildMcpHandshakeEnv(dataDir) {
  return {
    ...process.env,
    ...(dataDir ? {
      AC_BRIDGE_POLICY_FILE: path.join(dataDir, 'bridge-policy.json'),
      AC_BRIDGE_AUDIT_LOG: path.join(dataDir, 'audit.jsonl'),
    } : {}),
  };
}

function evaluateMcpHandshakeOutput({
  stdout = '',
  status = null,
  error = null,
  dataDir,
  requireCleanExit = false,
  timedOut = false,
  timeoutMs = MCP_HANDSHAKE_TIMEOUT_MS,
}) {
  if (timedOut) {
    return {
      ok: false,
      tools: 0,
      detail: `MCP handshake timed out after ${timeoutMs}ms.`,
    };
  }
  const lines = String(stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  let toolCount = 0;
  let names = [];
  let replies = 0;
  let replyHasError = false;
  for (const line of lines) {
    try {
      const msg = JSON.parse(line);
      if (msg.id === 2) {
        replies++;
        if (msg.error) replyHasError = true;
      }
      if (msg.id === 2 && Array.isArray(msg.result?.tools)) {
        toolCount = msg.result.tools.length;
        if (!msg.error && !msg.result.nextCursor) names = msg.result.tools.map(tool => tool?.name);
      }
    } catch { /* ignore */ }
  }
  if (dataDir) {
    let config;
    try {
      config = JSON.parse(fs.readFileSync(path.join(dataDir, 'bridge-config.json'), 'utf8'));
    } catch { /* No verified workspace configuration. */ }
    const scope = resolveWorkspaceScope(config, dataDir);
    if (scope) {
      const ok = scope.active.length > 0 && status === 0 && !error && replies === 1 && !replyHasError &&
        names.length === scope.active.length && scope.active.every(name => names.includes(name));
      return {
        ok,
        tools: toolCount,
        restricted: true,
        detail: ok ? (config.workspaceReadOnly ? 'Workspace MCP read-only tool list verified.' :
          'Workspace MCP read/write tool list verified.') : 'Workspace MCP scope or tool list unverified.',
      };
    }
  }
  if (requireCleanExit && (error || status !== 0 || replies !== 1 || replyHasError)) {
    const why = error ? (error.code || error.message || 'spawn_error')
      : (replyHasError ? 'jsonrpc_error' : (status !== 0 ? `exit ${status ?? 'unknown'}` : `unexpected reply count ${replies}`));
    return {
      ok: false,
      tools: toolCount,
      detail: sanitizeAuditString(`MCP handshake failed (${why}); returned ${toolCount} tool(s).`, 180),
    };
  }
  return {
    ok: toolCount >= 18,
    tools: toolCount,
    detail: toolCount >= 26
      ? `26-tool Windows + OpenSSH + Computer Use MCP handshake verified (${toolCount} tools).`
      : (toolCount >= 18
        ? `Windows + OpenSSH MCP handshake verified (${toolCount} tools active).`
        : `MCP handshake returned ${toolCount} tool(s).`),
  };
}

export function verifyMcpToolsHandshake(options = {}) {
  const dataDir = options.dataDir;
  // Listing tools can succeed while execution is paused. Re-read after the child exits.
  const held = () => dataDir && createSecurityGuard({
    policyFilePath: path.join(dataDir, 'bridge-policy.json'),
  }).isPaused();
  const unavailable = { ok:false, tools:0, detail:'Bridge paused or local policy unreadable.' };
  if (held()) return unavailable;
  const mcpScript = options.mcpScriptPath || defaultWindowsMcpScriptPath(dataDir);
  const runSpawnSync = options.spawnSync ?? spawnSync;
  if (!fs.existsSync(mcpScript)) {
    return { ok: false, tools: 0, detail: 'windows-full-mcp.mjs not found.' };
  }
  const timeoutMs = Number.isFinite(options.timeoutMs)
    ? Math.max(1000, Math.min(60000, Math.floor(options.timeoutMs)))
    : 12000;
  const r = runSpawnSync(process.execPath, [mcpScript], {
    input: buildMcpHandshakeInput(),
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
    env: buildMcpHandshakeEnv(dataDir),
  });
  if (held()) return unavailable;
  return evaluateMcpHandshakeOutput({
    stdout: r.stdout,
    status: r.status,
    error: r.error,
    dataDir,
    requireCleanExit: false,
    timedOut: r.error?.code === 'ETIMEDOUT',
    timeoutMs,
  });
}

export async function verifyMcpToolsHandshakeAsync(options = {}) {
  const dataDir = options.dataDir;
  const held = () => dataDir && createSecurityGuard({
    policyFilePath: path.join(dataDir, 'bridge-policy.json'),
  }).isPaused();
  const unavailable = { ok:false, tools:0, detail:'Bridge paused or local policy unreadable.' };
  if (held()) return unavailable;
  if (typeof options.spawnSync === 'function') {
    return verifyMcpToolsHandshake(options);
  }
  const mcpScript = options.mcpScriptPath || defaultWindowsMcpScriptPath(dataDir);
  if (!fs.existsSync(mcpScript)) {
    return { ok: false, tools: 0, detail: 'windows-full-mcp.mjs not found.' };
  }
  const runSpawn = typeof options.spawn === 'function' ? options.spawn : spawn;
  const timeoutMs = Number.isFinite(options.timeoutMs)
    ? Math.max(1000, Math.min(60000, Math.floor(options.timeoutMs)))
    : MCP_HANDSHAKE_TIMEOUT_MS;

  // Keep stdin open until tools/list (id=2) replies so stdio servers with a short
  // EOF drain timer (e.g. windows-full-mcp.mjs 2s drainTimer) can complete federation
  // fan-out under RAM pressure instead of self-terminating with exit 1.
  const outcome = await new Promise(resolve => {
    let settled = false;
    let timedOut = false;
    let overflowed = false;
    let spawnError = null;
    let stdinEnded = false;
    let stdoutBytes = 0;
    const chunks = [];
    let scanTail = '';
    let closeGraceTimer = null;
    let exitFallbackTimer = null;

    const finish = (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (closeGraceTimer) clearTimeout(closeGraceTimer);
      if (exitFallbackTimer) clearTimeout(exitFallbackTimer);
      const stdout = chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : '';
      resolve({ stdout, status, error: spawnError, timedOut, overflowed });
    };

    let child;
    try {
      child = runSpawn(process.execPath, [mcpScript], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: buildMcpHandshakeEnv(dataDir),
      });
    } catch (err) {
      spawnError = err;
      finish(null);
      return;
    }

    const endStdin = () => {
      if (stdinEnded) return;
      stdinEnded = true;
      try { child.stdin?.end?.(); } catch { /* ignore */ }
      closeGraceTimer = setTimeout(() => {
        try { child.kill?.(); } catch { /* ignore */ }
      }, MCP_HANDSHAKE_DRAIN_GRACE_MS);
      closeGraceTimer.unref?.();
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      try { child.kill?.(); } catch { /* ignore */ }
      const forceResolve = setTimeout(() => finish(null), 500);
      forceResolve.unref?.();
    }, timeoutMs);
    timeoutTimer.unref?.();

    child.stdin?.on?.('error', () => { /* EPIPE if child exits early */ });
    child.stderr?.on?.('error', () => { /* ignore */ });
    child.stderr?.on?.('data', () => { /* drain so stderr pipe never blocks */ });

    child.stdout?.on?.('error', () => { /* ignore */ });
    child.stdout?.on?.('data', rawChunk => {
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(String(rawChunk ?? ''), 'utf8');
      stdoutBytes += buf.byteLength;
      if (stdoutBytes > MCP_HANDSHAKE_MAX_STDOUT_BYTES) {
        overflowed = true;
        try { child.kill?.(); } catch { /* ignore */ }
        finish(null);
        return;
      }
      chunks.push(buf);
      if (!stdinEnded) {
        scanTail += buf.toString('utf8');
        const lines = scanTail.split(/\r?\n/);
        scanTail = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const msg = JSON.parse(trimmed);
            if (msg && msg.id === 2) {
              endStdin();
              break;
            }
          } catch { /* ignore partial/non-JSON line */ }
        }
      }
    });

    child.once?.('error', err => {
      spawnError = err;
      finish(null);
    });
    child.once?.('close', code => {
      finish(typeof code === 'number' ? code : null);
    });
    child.once?.('exit', code => {
      if (!settled && !exitFallbackTimer) {
        exitFallbackTimer = setTimeout(() => finish(typeof code === 'number' ? code : null), 100);
        exitFallbackTimer.unref?.();
      }
    });

    try {
      child.stdin?.write?.(buildMcpHandshakeInput());
    } catch (err) {
      spawnError = err;
      try { child.kill?.(); } catch { /* ignore */ }
      finish(null);
    }
  });

  if (held()) return unavailable;
  if (outcome.overflowed) {
    return { ok: false, tools: 0, detail: 'MCP handshake stdout exceeded 8 MB limit.' };
  }
  return evaluateMcpHandshakeOutput({
    stdout: outcome.stdout,
    status: outcome.status,
    error: outcome.error,
    dataDir,
    requireCleanExit: true,
    timedOut: outcome.timedOut,
    timeoutMs,
  });
}

export const verifyMcp18ToolsHandshake = verifyMcpToolsHandshake;

export function createStartupRegistrationObserver() {
  let verified = null;
  let started = 0;
  let published = 0;
  let changesInFlight = 0;

  return {
    read: () => changesInFlight > 0 ? false : verified,
    async observe(run, { changesProfile = false } = {}) {
      const sequence = ++started;
      if (changesProfile) changesInFlight++;
      let result;
      try {
        result = await run();
        return result;
      } finally {
        if (changesProfile) {
          // Ignore any probe begun before the shared registration stopped changing.
          verified = false;
          published = ++started;
          changesInFlight--;
        } else if (sequence > published && typeof result?.persistenceRegistrationVerified === 'boolean') {
          published = sequence;
          verified = result.persistenceRegistrationVerified;
        }
      }
    },
  };
}

export function ensureWindowsPersistenceTask(options = {}) {
  const platform = options.platform ?? process.platform;
  const runSpawnSync = options.spawnSync ?? spawnSync;
  const dataDir = options.dataDir;
  const port = options.port || 39140;
  const profile = options.profile || DEFAULT_OPENAI_PROFILE;
  const mode = options.mode || 'openai';

  if (platform !== 'win32') {
    return { ok: true, mechanism: 'non-windows', state: 'skipped', detail: 'OS persistence skipped on non-Windows host.' };
  }

  const installerScript = path.join(dataDir, 'app', 'bridge', 'Install-WindowsBridge.ps1');
  const repoInstaller = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'Install-WindowsBridge.ps1');
  const scriptToUse = fs.existsSync(repoInstaller) ? repoInstaller : installerScript;
  const taskName = 'AgentContinue Bridge Daemon';

  const checkCmd = [
    "$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $records = @();",
    "$taskObserved = $false; $shortcutObserved = $false; $pwsh = (Get-Command pwsh.exe -ErrorAction SilentlyContinue | Select-Object -First 1).Source;",
    "$identity = [Security.Principal.WindowsIdentity]::GetCurrent(); try { $ownerSid = $identity.User.Value } finally { $identity.Dispose() };",
    "function Resolve-BridgeSid([string]$value) {",
    "  if ([string]::IsNullOrWhiteSpace($value)) { return $null };",
    "  try {",
    "    if ($value -match '^S-\\d+(?:-\\d+)+$') { return [Security.Principal.SecurityIdentifier]::new($value).Value };",
    "    return [Security.Principal.NTAccount]::new($value).Translate([Security.Principal.SecurityIdentifier]).Value",
    "  } catch { return $null }",
    "};",
    "try {",
    "  $t = Get-ScheduledTask -TaskName 'AgentContinue Bridge Daemon' -TaskPath '\\' -ErrorAction Stop;",
    "  if (-not $t -or @($t).Count -ne 1) { throw 'invalid_task_observation' };",
    "  $triggers = @(foreach ($trigger in $t.Triggers) {",
    "    $kind = $trigger.CimClass.CimClassName; $userSid = $null;",
    "    if ($kind -eq 'MSFT_TaskLogonTrigger') { $userSid = Resolve-BridgeSid $trigger.UserId };",
    "    @{kind=$kind;enabled=$trigger.Enabled;userSid=$userSid}",
    "  });",
    "  $a = $null; if (@($t.Actions).Count -eq 1) { $a = $t.Actions[0] };",
    "  $p = $t.Principal;",
    "  $records += @{kind='task';taskName=$t.TaskName;taskPath=$t.TaskPath;state=[string]$t.State;",
    "    principalSid=(Resolve-BridgeSid $p.UserId);hasGroupPrincipal=[bool]$p.GroupId;",
    "    logonType=[string]$p.LogonType;runLevel=[string]$p.RunLevel;triggers=$triggers;",
    "    exe=$a.Execute;args=$a.Arguments;dir=$a.WorkingDirectory};",
    "  $taskObserved = $true",
    "} catch { $taskObserved = ($_.FullyQualifiedErrorId -eq 'CmdletizationQuery_NotFound,Get-ScheduledTask' -and $_.CategoryInfo.Category -eq 'ObjectNotFound') };",
    "try { $lnk = Join-Path ([Environment]::GetFolderPath('Startup')) 'AgentContinue Bridge Daemon.lnk';",
    "  $item = Get-Item -LiteralPath $lnk -Force -ErrorAction Stop;",
    "  if ($item -isnot [IO.FileInfo] -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'invalid_shortcut_observation' };",
    "  $wsh = New-Object -ComObject WScript.Shell; $sc = $wsh.CreateShortcut($lnk);",
    "  $records += @{kind='shortcut';state='StartupShortcut';exe=$sc.TargetPath;args=$sc.Arguments;dir=$sc.WorkingDirectory};",
    "  $shortcutObserved = $true",
    "} catch { $shortcutObserved = ($_.FullyQualifiedErrorId -eq 'PathNotFound,Microsoft.PowerShell.Commands.GetItemCommand' -and $_.CategoryInfo.Category -eq 'ObjectNotFound') };",
    "ConvertTo-Json -Compress -Depth 6 -InputObject @{records=@($records);ownerSid=$ownerSid;taskObserved=$taskObserved;shortcutObserved=$shortcutObserved;pwsh=$pwsh}",
  ].join(' ');

  const win = path.win32;
  const system32 = win.join(options.env?.SystemRoot || process.env.SystemRoot || 'C:\\Windows', 'System32');
  const wscript = win.join(system32, 'wscript.exe');
  const powershell = win.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const samePath = (value, expected) => typeof value === 'string' && win.isAbsolute(value)
    && win.resolve(value).toLowerCase() === win.resolve(expected).toLowerCase();
  const isExe = (value, name) => typeof value === 'string' && win.isAbsolute(value)
    && win.basename(value).toLowerCase() === name;
  const splitArgs = (args) => {
    if (!/^(?:"[^"]*"|[^\s"]+)(?:\s+(?:"[^"]*"|[^\s"]+))*$/.test(args)) return [];
    return [...args.matchAll(/"([^"]*)"|([^\s"]+)/g)].map((m) => m[1] ?? m[2]);
  };
  function readBridgeArgs(record, pwsh) {
    if (!samePath(record.dir, dataDir) || typeof record.args !== 'string') return [];
    if (samePath(record.exe, wscript)) {
      const [batch, logo, vbs, node, ...rest] = splitArgs(record.args);
      const validVbs = samePath(vbs, win.join(dataDir, 'launcher', 'Launch-BridgeHidden.vbs'))
        || samePath(vbs, win.join(dataDir, 'app', 'bridge', 'Run-HiddenBridge.vbs'));
      if (batch !== '//B' || logo !== '//NoLogo' || !isExe(node, 'node.exe') || !validVbs) return [];
      return rest;
    }
    if (record.kind !== 'task' || (!samePath(record.exe, powershell)
      && !(isExe(pwsh, 'pwsh.exe') && samePath(record.exe, pwsh)))) return [];
    // The installer stores a fixed Start-Process wrapper with PowerShell single-quoted literals.
    const wrapper = /^-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -Command "& \{ \$p = Start-Process -FilePath '((?:[^']|'')*)' -ArgumentList '((?:[^']|'')*)' -WorkingDirectory '((?:[^']|'')*)' -WindowStyle Hidden -PassThru; if \(\$p\) \{ \$p\.WaitForExit\(\); exit \$p\.ExitCode \} \}"$/;
    const match = record.args.match(wrapper);
    if (!match) return [];
    const [node, args, dir] = match.slice(1).map((value) => value.replace(/''/g, "'"));
    return isExe(node, 'node.exe') && samePath(dir, dataDir) ? splitArgs(args) : [];
  }
  function installationFlags(record, pwsh) {
    const [entry, verb, ...argv] = readBridgeArgs(record, pwsh);
    const validEntry = samePath(entry, win.join(dataDir, 'launcher', 'bridge-launcher.mjs'))
      || samePath(entry, win.join(dataDir, 'app', 'bridge', 'windows-bridge-cli.mjs'));
    if (!validEntry || verb !== 'start') return null;
    const flags = new Map();
    for (let i = 0; i < argv.length; i++) {
      const flag = argv[i] === '--profile' ? '--openai-profile' : argv[i];
      if (flag === '--workspace-only' || flag === '--workspace-read-only' || flag === '--supervisor') {
        if (flags.has(flag)) return null;
        flags.set(flag, true);
        continue;
      }
      if (!['--mode', '--port', '--openai-profile', '--data-dir', '--public-url', '--cloudflare-token', '--workspace'].includes(flag)) return null;
      const value = argv[++i];
      if (!value || value.startsWith('--') || (flags.has(flag) && flag !== '--workspace')) return null;
      if (flag === '--workspace' && flags.has(flag) && argv.includes('--workspace-read-only')) return null;
      flags.set(flag, value);
    }
    if (flags.has('--workspace-read-only') && !flags.has('--workspace')) return null;
    const registeredPort = flags.get('--port');
    if (flags.get('--mode') !== (mode === 'auto' ? 'openai' : mode)
      || !samePath(flags.get('--data-dir'), dataDir)
      || !/^[1-9]\d{0,4}$/.test(registeredPort) || Number(registeredPort) > 65535
      || !flags.get('--openai-profile')?.trim()) return null;
    return flags;
  }
  function matchesRequestedSettings(flags) {
    return flags.get('--port') === String(port) && flags.get('--openai-profile') === profile;
  }
  function matchesInstallerTask(record, { ownerSid, pwsh }) {
    if (record.taskPath !== '\\' || typeof record.taskName !== 'string' || record.taskName.toLowerCase() !== taskName.toLowerCase()
      || record.principalSid !== ownerSid || record.hasGroupPrincipal !== false
      || !['Interactive', '3'].includes(record.logonType) || !['Limited', '0'].includes(record.runLevel)
      || !Array.isArray(record.triggers) || !record.triggers.every((trigger) => trigger?.enabled === true)) return false;
    const ownedLogon = record.triggers.filter((trigger) =>
      trigger.kind === 'MSFT_TaskLogonTrigger' && trigger.userSid === ownerSid);
    if (ownedLogon.length !== 1) return false;
    // The per-user PowerShell action has only AtLogOn. The WScript task adds AtStartup.
    if (samePath(record.exe, wscript)) {
      return record.triggers.length === 2 && record.triggers.some((trigger) => trigger.kind === 'MSFT_TaskBootTrigger');
    }
    return record.triggers.length === 1 && (samePath(record.exe, powershell)
      || (isExe(pwsh, 'pwsh.exe') && samePath(record.exe, pwsh)));
  }
  function readRegistration() {
    const query = runSpawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', checkCmd], {
      encoding: 'utf8', windowsHide: true, timeout: 8000,
    });
    if (query.error || query.status !== 0 || typeof query.stdout !== 'string') return { observed: false };
    let snapshot;
    try { snapshot = JSON.parse(query.stdout); } catch { return { observed: false }; }
    if (!Array.isArray(snapshot?.records) || typeof snapshot.ownerSid !== 'string'
      || !/^S-1-\d+(?:-\d+)+$/.test(snapshot.ownerSid)
      || snapshot.records.some((record) => record?.kind !== 'task' && record?.kind !== 'shortcut')) return { observed: false };
    const tasks = snapshot.records.filter((record) => record?.kind === 'task');
    const shortcuts = snapshot.records.filter((record) => record?.kind === 'shortcut');
    const task = tasks.length === 1 && ['Disabled', 'Ready', 'Running', 'Queued'].includes(tasks[0].state)
      && matchesInstallerTask(tasks[0], snapshot) ? tasks[0] : null;
    const shortcut = shortcuts.length === 1 && shortcuts[0].state === 'StartupShortcut' ? shortcuts[0] : null;
    const taskFlags = task && installationFlags(task, snapshot.pwsh);
    const shortcutFlags = shortcut && installationFlags(shortcut, snapshot.pwsh);
    const observed = snapshot.taskObserved === true && snapshot.shortcutObserved === true;
    const conflict = (tasks.length > 0 && !taskFlags) || (shortcuts.length > 0 && !shortcutFlags);
    const settingsAgree = (!taskFlags || matchesRequestedSettings(taskFlags))
      && (!shortcutFlags || matchesRequestedSettings(shortcutFlags));
    const duplicate = Boolean(task && task.state !== 'Disabled' && shortcut);
    const disabledTask = task?.state === 'Disabled';
    // The automatic installer invocation does not round-trip these launch options.
    const protectedOptions = [taskFlags, shortcutFlags].some((flags) => flags
      && ['--workspace-only', '--workspace-read-only', '--workspace', '--public-url', '--cloudflare-token'].some((flag) => flags.has(flag)));
    const clear = observed && !conflict && !duplicate && settingsAgree;
    const canRepair = clear && !protectedOptions && !disabledTask;
    if (clear && task && ['Running', 'Ready'].includes(task.state)) {
      return { canRepair, protectedOptions, matched: { mechanism: 'windows-task-scheduler', state: task.state } };
    }
    if (clear && shortcut) {
      return { canRepair, protectedOptions, disabledTask, matched: { mechanism: 'startup-shortcut', state: shortcut.state } };
    }
    return { observed, canRepair, conflict, duplicate, settingsAgree, protectedOptions, disabledTask };
  }

  const current = readRegistration();
  if (current.matched && (options.verifyOnly || !options.forceReinstallPersistence)) {
    return { ok: true, action: 'verified', ...current.matched, detail: 'Windows startup registration matched this installation.' };
  }
  if (!current.canRepair || options.verifyOnly) {
    let detail = 'No matching Windows startup registration could be verified.';
    if (current.conflict) detail = 'A Windows startup registration conflicts with this installation.';
    else if (current.duplicate) detail = 'Both a Windows startup task and Startup shortcut are enabled.';
    else if (current.protectedOptions) detail = 'Automatic repair cannot preserve all existing Windows startup launch options.';
    else if (current.settingsAgree === false) detail = 'Existing Windows startup settings differ; automatic repair requires an exact match.';
    else if (current.disabledTask) detail = 'The matching Windows startup task is disabled.';
    else if (current.observed === false) detail = 'Windows startup registrations could not both be read.';
    return {
      ok: false, action: 'unverified', mechanism: 'none', state: 'Unverified',
      detail: detail + ' No change attempted.',
    };
  }

  if (!fs.existsSync(scriptToUse)) {
    return {
      ok: false,
      action: 'missing-installer',
      mechanism: 'none',
      state: 'Unverified',
      detail: 'Install-WindowsBridge.ps1 not found to register startup persistence.',
    };
  }

  const reg = runSpawnSync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass',
    '-File', scriptToUse,
    '-Mode', mode,
    '-Port', String(port),
    '-OpenAIProfile', profile,
    '-InstallDir', dataDir,
    '-NoStart',
    '-NoTray',
  ], { encoding: 'utf8', windowsHide: true, timeout: 30000 });

  if (reg.status !== 0) {
    return {
      ok: false,
      action: 'failed',
      mechanism: 'none',
      state: 'Unverified',
      detail: `Startup persistence update failed: ${(reg.stderr || reg.stdout || '').trim().slice(0, 180)}`,
    };
  }

  const { matched: registered } = readRegistration();
  if (!registered) {
    return {
      ok: false, action: 'unverified', mechanism: 'none', state: 'Unverified',
      detail: 'Installer exited successfully, but no matching Windows startup registration was read back.',
    };
  }

  return {
    ok: true, action: 'registered', ...registered,
    detail: 'Registered and read back matching Windows startup configuration.',
  };
}

/**
 * Literal One-Click Pipeline:
 * 1. Environment check (Node, PowerShell, OpenSSH, Task Scheduler)
 * 2. Official openai/tunnel-client v0.0.22 auto-install/upgrade + SHA-256 verification
 * 3. Profile auto-configure / 18-tool Windows MCP + 409 init gate upgrade
 * 4. OS-level persistent daemon registration (Windows Task Scheduler + System Tray)
 * 5. Integrated Official `tunnel-client doctor --json` + 18-tool MCP handshake
 * 6. Auto-heal & reconnect if tunnel is offline or doctor detects recoverable issue
 */
export async function runOneClickSetupAndHeal(options = {}) {
  const dataDir = options.dataDir;
  const profile = String(options.profile || DEFAULT_OPENAI_PROFILE).trim() || DEFAULT_OPENAI_PROFILE;
  const mode = options.mode || 'openai';
  const port = options.port || 39140;
  const steps = [];
  const startedAt = Date.now();
  const profileDir = options.profileDir ?? resolveProfileDir(options.env ?? process.env, options.platform ?? process.platform);
  const pausedNow = Boolean(options.paused)
    || Boolean(typeof options.isPaused === 'function' && options.isPaused())
    || readBridgePausedFailClosed(dataDir);
  if (pausedNow) {
    const existingPausedProf = inspectOfficialProfile({ profile, profileDir, env: options.env, platform: options.platform });
    return {
      ok: false,
      paused: true,
      needsInput: false,
      needs: [],
      error: 'bridge_paused',
      durationMs: Date.now() - startedAt,
      profile,
      mode,
      tunnelId: existingPausedProf.tunnelId || null,
      tunnelClientVersion: null,
      mcpTools: 0,
      tunnelReady: false,
      reachable: false,
      mcpHealth: 'paused',
      persistenceState: 'Paused',
      doctor: null,
      steps: [{
        id: 'kill-switch',
        title: 'Kill Switch Active',
        titleZh: '急停暂停生效中',
        status: 'warn',
        detail: 'Bridge is paused by local Kill Switch. Resume before repairing or starting tunnels.',
      }],
      summary: 'Bridge is paused by Kill Switch. Resume before repairing or connecting tunnels.',
      summaryZh: '本机连接器处于急停暂停状态，请先恢复访问后再执行修复或启动隧道。',
    };
  }

  const currentHold = () => profileHold(profile, path.join(profileDir, profile + '.yaml'),
    readLocalPausedAliasesFailClosed(options.env ?? process.env, options.platform ?? process.platform));
  const heldResult = reason => {
    const summary = 'Official profile held: ' + reason;
    steps.push({ id: 'profile', title: 'Official Tunnel Profile', titleZh: '官方隧道配置',
      status: 'action_needed', detail: summary });
    return { ok: false, paused: true, error: 'profile_held', profileHold: reason,
      needsInput: false, needs: [], profile, mode, steps, durationMs: Date.now() - startedAt,
      doctor: null, mcpTools: 0, tunnelReady: false, mcpHealth: 'not_observed',
      summary, summaryZh: '隧道配置处于保护状态，未继续启动。' };
  };
  const before = currentHold();
  if (before && (options.bootVerifyOnly || options.backgroundRepair || before !== 'profile_changed')) return heldResult(before);
  if (before === 'profile_changed') {
    const inspected = inspectOfficialProfile({ profile, profileDir, env: options.env, platform: options.platform });
    if (!isStrictBridgeManagedProfile(inspected, options.mcpScriptPath || defaultWindowsMcpScriptPath(dataDir),
      options.platform ?? process.platform, options.spawnSync ?? spawnSync, dataDir)) return heldResult(before);
  }

  // Step 1: Environment check
  const envInfo = detectEnvironment(options);
  const formattedNodeVersion = typeof envInfo.nodeVersion === 'string' && envInfo.nodeVersion.trim()
    ? `v${envInfo.nodeVersion.trim().replace(/^v/i, '')}`
    : '(unknown)';
  steps.push({
    id: 'env',
    title: 'Environment Check',
    titleZh: '本机环境检查',
    status: envInfo.nodeOk && envInfo.powershellOk ? 'pass' : 'fail',
    detail: `Node ${formattedNodeVersion}${envInfo.nodeOk ? '' : ` (requires >= ${MIN_SUPPORTED_NODE_VERSION})`} · PowerShell ${envInfo.powershellOk ? 'OK' : 'Missing'} · OpenSSH ${envInfo.sshAvailable ? 'Ready' : 'Optional'}`,
  });

  // Step 2: Official tunnel-client v0.0.22 auto-install / upgrade
  let binaryRes;
  try {
    binaryRes = await ensureManagedTunnelClient({
      ...options,
      dataDir,
      allowDownload: !options.bootVerifyOnly && options.allowDownload !== false,
    });
  } catch (err) {
    binaryRes = { ok: false, path: null, version: null, detail: sanitizeAuditString(err?.message || err, 180) };
  }
  steps.push({
    id: 'binary',
    title: 'Official OpenAI tunnel-client',
    titleZh: 'OpenAI 官方客户端自动安装/校验',
    status: binaryRes.ok ? (binaryRes.action === 'installed' || binaryRes.action === 'upgraded' ? 'fixed' : 'pass') : 'fail',
    detail: sanitizeAuditString(binaryRes.detail, 180),
    version: binaryRes.version,
  });

  // Step 3: Resolve or auto-create OpenAI Tunnel ID from API Key
  const existingProfile = inspectOfficialProfile({ profile, profileDir, env: options.env, platform: options.platform });
  const inputTunnelId = typeof options.tunnelId === 'string' ? options.tunnelId.trim() : '';
  const inputApiKey = typeof options.apiKey === 'string' ? options.apiKey.trim() : '';

  if (inputTunnelId && !/^tunnel_[a-zA-Z0-9_-]{6,128}$/.test(inputTunnelId)) {
    steps.push({
      id: 'tunnel',
      title: 'OpenAI Tunnel Auto-Create / Verify',
      titleZh: 'OpenAI 隧道自动创建/校验',
      status: 'fail',
      detail: 'Invalid Tunnel ID format (must start with tunnel_).',
    });
    return {
      ok: false,
      needsInput: true,
      needs: ['tunnelId'],
      durationMs: Date.now() - startedAt,
      profile,
      mode,
      steps,
      doctor: null,
      mcpTools: 0,
      summary: 'Invalid Tunnel ID format. Enter a valid tunnel_... ID.',
      summaryZh: 'Tunnel ID 格式无效（需以 tunnel_ 开头），请重新输入。',
    };
  }

  if (changesTunnelBinding(existingProfile, inputTunnelId)) {
    return {
      ok: false, needsInput: true, needs: ['profile'], code: 'tunnel_binding_requires_separate_profile',
      durationMs: Date.now() - startedAt, profile, mode, steps, doctor: null, mcpTools: 0,
      summary: 'This profile belongs to another tunnel or its binding is unknown. Choose a separate profile.',
      summaryZh: '当前配置已绑定其他隧道或绑定关系不明。请为目标隧道选择独立配置。',
    };
  }
  const effectiveKeyRef = inputApiKey || (existingProfile.parsed?.control_plane?.api_key || '');
  const resolvedKeyLiteral = readSecretFromRefOrLiteral(effectiveKeyRef);
  const isAdminKey = classifyOpenAIKey(resolvedKeyLiteral) === 'admin';
  let tunnelRes = { ok: false, needsApiKey: true };
  if (!resolvedKeyLiteral) {
    steps.push({
      id: 'tunnel',
      title: 'OpenAI Tunnel Auto-Create / Verify',
      titleZh: 'OpenAI 隧道自动创建/校验',
      status: 'action_needed',
      detail: 'Enter your OpenAI API Key to auto-configure everything.',
    });
    return {
      ok: false,
      needsInput: true,
      needs: ['apiKey'],
      durationMs: Date.now() - startedAt,
      profile,
      mode,
      tunnelId: inputTunnelId || existingProfile.tunnelId || null,
      steps,
      doctor: null,
      mcpTools: 0,
      summary: 'Environment & official tunnel-client ready. Enter your OpenAI API Key to continue.',
      summaryZh: '本机环境与官方客户端已就绪，请填入你的 OpenAI API Key 完成一键接通。',
    };
  }

  tunnelRes = await ensureTunnelForKey({
    ...options,
    dataDir,
    profileDir,
    tunnelClientPath: binaryRes.path,
    existingTunnelId: inputTunnelId || existingProfile.tunnelId || '',
    apiKey: inputApiKey,
    existingApiKeyRef: effectiveKeyRef,
  });

  if (!tunnelRes.ok) {
    const needs = [];
    if (tunnelRes.needsApiKey) needs.push('apiKey');
    if (tunnelRes.needsTunnelId) needs.push('tunnelId');
    const cleanTunnelDetail = sanitizeAuditString(tunnelRes.detail, 200);
    steps.push({
      id: 'tunnel',
      title: 'OpenAI Tunnel Auto-Create / Verify',
      titleZh: 'OpenAI 隧道自动创建/校验',
      status: needs.length ? 'action_needed' : 'fail',
      detail: cleanTunnelDetail,
    });
    return {
      ok: false,
      needsInput: needs.length > 0,
      needs,
      durationMs: Date.now() - startedAt,
      profile,
      mode,
      tunnelId: existingProfile.tunnelId || null,
      steps,
      doctor: null,
      mcpTools: 0,
      summary: cleanTunnelDetail,
      summaryZh: tunnelRes.needsTunnelId
        ? '当前使用的是普通 Project Key，无法自动新建隧道；请补充填入已有 Tunnel ID，或改用 Admin Key（sk-admin-...）全自动创建。'
        : cleanTunnelDetail,
    };
  }

  steps.push({
    id: 'tunnel',
    title: 'OpenAI Tunnel Auto-Create / Verify',
    titleZh: 'OpenAI 隧道自动创建/校验',
    status: tunnelRes.action === 'created' ? 'fixed' : 'pass',
    detail: sanitizeAuditString(tunnelRes.detail, 200),
    tunnelId: tunnelRes.tunnelId,
  });

  // Profile configuration is separate from the tool handshake and active scope.
  let profileRes;
  if (options.bootVerifyOnly && existingProfile.valid && existingProfile.hasFullMcp && existingProfile.initGateEnabled) {
    profileRes = {
      ok: true,
      action: 'verified',
      alias: profile,
      tunnelId: existingProfile.tunnelId,
      profilePath: existingProfile.profilePath,
      healthUrlFile: existingProfile.healthUrlFile,
      healthUrlCandidates: existingProfile.healthUrlCandidates,
      detail: `Official profile '${profile}' verified without changes (managed MCP + 409 init gate).`,
    };
  } else {
    try {
      profileRes = configureOrUpgradeOfficialProfile({
        ...options,
        dataDir,
        profileDir,
        profile,
        tunnelId: tunnelRes.tunnelId,
        apiKey: inputApiKey,
      });
    } catch (err) {
      profileRes = { ok: false, needsInput: false, detail: sanitizeAuditString(err?.message || err, 180) };
    }
  }

  // A verified command alone does not prove native registration was synchronized.
  const remainingHold = currentHold();
  if (remainingHold) return heldResult(remainingHold);
  if (profileRes.needsInput) {
    steps.push({
      id: 'profile',
      title: 'OpenAI Tunnel Profile & Windows MCP',
      titleZh: 'OpenAI 隧道配置与本机全权 MCP',
      status: 'action_needed',
      detail: sanitizeAuditString(profileRes.detail || 'OpenAI Tunnel ID and API Key are required.', 180),
    });
    return {
      ok: false,
      needsInput: true,
      needs: !profileRes.hasApiKey && !profileRes.hasTunnelId ? ['apiKey', 'tunnelId'] : (!profileRes.hasApiKey ? ['apiKey'] : ['tunnelId']),
      durationMs: Date.now() - startedAt,
      profile,
      mode,
      steps,
      doctor: null,
      mcpTools: 0,
      summary: sanitizeAuditString(profileRes.detail, 180),
      summaryZh: '请补充缺失的配置信息以完成一键配置。',
    };
  }

  steps.push({
    id: 'profile',
    title: 'OpenAI Tunnel Profile & Windows MCP',
    titleZh: 'OpenAI 隧道配置与本机全权 MCP',
    status: profileRes.ok ? (profileRes.action === 'verified' ? 'pass' : 'fixed') : 'fail',
    detail: sanitizeAuditString(profileRes.detail, 180),
    tunnelId: profileRes.tunnelId || null,
  });

  // Step 5: OS-level persistent service (Scheduled Task)
  const persistRes = options.skipPersistence && !options.bootVerifyOnly
    ? { ok: true, action: 'skipped', mechanism: 'none', state: 'Skipped', detail: 'Persistence check skipped.' }
    : ensureWindowsPersistenceTask({ ...options, dataDir, port, profile, mode, verifyOnly: options.bootVerifyOnly });
  const persistenceRegistrationVerified = persistRes.ok && ['windows-task-scheduler', 'startup-shortcut'].includes(persistRes.mechanism);
  steps.push({
    id: 'persistence',
    title: 'OS-Level Reboot Persistence Service',
    titleZh: '系统级开机常驻与自愈守护',
    status: persistRes.ok ? (persistRes.action === 'registered' ? 'fixed' : 'pass') : 'warn',
    detail: sanitizeAuditString(persistRes.detail, 180),
    state: persistRes.state,
  });

  // Step 6: Check the tool set for the configured scope independently of tunnel health.
  const mcpCheck = await verifyMcpToolsHandshakeAsync({ ...options, dataDir });
  steps.push({
    id: 'mcp',
    title: mcpCheck.restricted ? 'Workspace MCP Self-Test' : 'Windows + SSH + Computer Use MCP Self-Test',
    titleZh: mcpCheck.restricted ? '工作区 MCP 握手校验' : 'Windows + SSH + Computer Use MCP 握手校验',
    status: mcpCheck.ok ? 'pass' : 'fail',
    detail: sanitizeAuditString(mcpCheck.detail, 180),
    tools: mcpCheck.tools,
  });

  const healthCandidates = resolveHealthUrlCandidates(
    profile,
    profileRes.healthUrlFile || existingProfile.healthUrlFile,
    { env: options.env ?? process.env, platform: options.platform ?? process.platform },
  );
  let health = await probeTunnelLoopbackHealth(healthCandidates, options.fetch ?? globalThis.fetch);
  let procCheck = inspectRunningTunnelProcesses(options);
  const allowProcessTerminate = typeof options.killProcess === 'function'
    || (options.allowProcessTerminate !== false && typeof options.inspectProcesses !== 'function' && typeof options.spawnSync !== 'function');
  const initialProcAnalysis = analyzeTunnelProcessEntries(procCheck, profile);
  const reconcileRes = reconcileTunnelProcesses({
    entries: procCheck.entries,
    ok: procCheck.ok,
    profile,
    healthReady: health.ready,
    allowTerminate: allowProcessTerminate,
    terminateHung: !options.bootVerifyOnly && !pausedNow && !health.ready,
    killProcess: options.killProcess,
    protectedPids: options.protectedPids,
    onEvent: options.onEvent,
    spawnSync: options.spawnSync,
    env: options.env,
    platform: options.platform,
  });
  let externalProcAlive = procCheck.ok && reconcileRes.sameAliasAliveAfter;
  let healAttempted = false;
  const wantsHeal = !health.ready
    || (!options.bootVerifyOnly && !externalProcAlive && (profileRes.action === 'created' || profileRes.action === 'upgraded' || binaryRes.action === 'upgraded'));
  if (wantsHeal && !pausedNow && !externalProcAlive && typeof options.onHealTunnel === 'function') {
    try {
      healAttempted = true;
      await options.onHealTunnel({
        mode,
        profile,
        tunnelClientPath: binaryRes.path,
        profileDir: profileRes.profilePath ? path.dirname(profileRes.profilePath) : resolveProfileDir(options.env ?? process.env, options.platform ?? process.platform),
        healthUrlFile: profileRes.healthUrlFile,
      });
      health = await probeTunnelLoopbackHealth(healthCandidates, options.fetch ?? globalThis.fetch);
      procCheck = inspectRunningTunnelProcesses(options);
    } catch { /* doctor will report */ }
  }

  const doctorRes = options.bootVerifyOnly
    ? await runOfficialDoctorJsonAsync({
        ...options,
        profileDir,
        tunnelClientPath: binaryRes.path,
        profile,
      })
    : runOfficialDoctorJson({
        ...options,
        profileDir,
        tunnelClientPath: binaryRes.path,
        profile,
      });

  // Only affect the reported outcome, never authorize termination from a slow poll.
  health = await checkSetupControlPlane(health, options.fetch ?? globalThis.fetch);
  const healed = healAttempted && health.ready === true;
  const isAuthFailureWithAdminKey = isAdminKey
    && !doctorRes.ok
    && ((doctorRes.failedIds || []).some(id => /auth|key|control|permission|tunnel/i.test(id))
      || /401|403|unauthorized|permission|admin/i.test(doctorRes.detail || ''));

  if (isAuthFailureWithAdminKey) {
    const actionMsg = `Admin key created tunnel ${profileRes.tunnelId}; add a runtime Project Key (sk-proj-...) with Tunnels Read+Use.`;
    steps.push({
      id: 'doctor',
      title: 'Integrated Official Doctor & Live Tunnel',
      titleZh: '集成官方 Doctor 与实时隧道健康',
      status: 'action_needed',
      detail: actionMsg,
      passed: doctorRes.passed,
      failed: doctorRes.failed,
      skipped: doctorRes.skipped,
    });
    return {
      ok: false,
      needsInput: true,
      needs: ['apiKey'],
      healed,
      durationMs: Date.now() - startedAt,
      profile,
      mode,
      tunnelId: profileRes.tunnelId || null,
      tunnelClientVersion: binaryRes.version || null,
      mcpTools: mcpCheck.tools,
      tunnelReady: health.ready,
      mcpHealth: health.mcpState,
      persistenceState: persistRes.state,
      persistenceRegistrationVerified,
      doctor: doctorRes,
      steps,
      summary: sanitizeAuditString(actionMsg, 200),
      summaryZh: sanitizeAuditString(`已用 Admin Key 自动创建隧道（${profileRes.tunnelId}）；请再填入一个具备 Tunnels Read+Use 权限的 Project Key（sk-proj-...）完成运行时授权。`, 200),
    };
  }

  steps.push({
    id: 'doctor',
    title: 'Integrated Official Doctor & Live Tunnel',
    titleZh: '集成官方 Doctor 与实时隧道健康',
    status: health.pollOverdue ? 'fail' : health.pollRetrying ? 'warn' : !health.ready ? 'fail' : doctorRes.ok ? (healed ? 'fixed' : 'pass') : 'warn',
    detail: health.pollOverdue ? 'Control-plane poll exceeded its deadline; local HTTP is reachable.'
      : health.pollRetrying ? 'Control-plane retry in progress; waiting for a successful poll.'
      : !health.ready && doctorRes.ok ? 'Configuration passed; local tunnel readiness not confirmed.'
      : sanitizeAuditString(`${doctorRes.detail}${health.ready ? ' · Loopback /readyz OK' : ''}`, 180),
    passed: doctorRes.passed,
    failed: doctorRes.failed,
    skipped: doctorRes.skipped,
  });

  const allGreen = Boolean(
    envInfo.nodeOk &&
    binaryRes.ok &&
    profileRes.ok &&
    mcpCheck.ok &&
    !health.pollOverdue && !health.pollRetrying && health.ready === true
  );

  const sanitizedSteps = steps.map(s => ({
    ...s,
    detail: sanitizeAuditString(s.detail, 180),
  }));

  return {
    ok: allGreen,
    needsInput: false,
    needs: [],
    healed,
    healAttempted,
    durationMs: Date.now() - startedAt,
    profile,
    mode,
    tunnelId: profileRes.tunnelId || null,
    tunnelClientVersion: binaryRes.version || null,
    mcpTools: mcpCheck.tools,
    tunnelReady: health.ready,
    pollOverdue: health.pollOverdue ?? null,
    pollRetrying: health.pollRetrying ?? null,
    reachable: health.reachable,
    mcpHealth: health.mcpState,
    tunnelProcesses: {
      totalCount: healed ? analyzeTunnelProcessEntries(procCheck, profile).totalCount : reconcileRes.totalCount,
      sameAliasCount: healed ? analyzeTunnelProcessEntries(procCheck, profile).sameAliasCount : reconcileRes.sameAliasCount,
      otherCount: healed ? analyzeTunnelProcessEntries(procCheck, profile).otherCount : reconcileRes.otherCount,
      ambiguous: healed ? analyzeTunnelProcessEntries(procCheck, profile).ambiguous : (initialProcAnalysis.ambiguous && reconcileRes.killedPids.length === 0 ? true : reconcileRes.ambiguous),
      killedPids: reconcileRes.killedPids,
      action: reconcileRes.action,
    },
    persistenceState: persistRes.state,
    persistenceRegistrationVerified,
    doctor: doctorRes,
    steps: sanitizedSteps,
    summary: sanitizeAuditString(allGreen
      ? `Connector checks passed. Windows startup registration: ${persistenceRegistrationVerified ? 'verified' : 'not verified'}. A restart was not tested.`
      : 'One-click pipeline finished with items needing attention — see step details below.', 220),
    summaryZh: sanitizeAuditString(allGreen
      ? `连接器检查通过。Windows 启动注册：${persistenceRegistrationVerified ? '已核对' : '未确认'}。尚未验证重启恢复。`
      : '一键自检已完成，存在需要关注的项目，请查看下方分步结果。', 220),
  };
}
