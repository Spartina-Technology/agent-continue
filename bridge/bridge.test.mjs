import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { REQUIRED_RELEASE_FILES } from './release-manager.mjs';

const execFileAsync = promisify(execFile);

test('loopback readiness does not imply observed MCP activity', async t => {
  const { probeTunnelLoopbackHealth } = await import('./one-click-engine.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-health-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'health.url');
  fs.writeFileSync(file, 'http://127.0.0.1:12345');
  for (const [body, code, expected] of [
    [{ component: 'mcp', status: 'unknown', state: 'not_observed' }, 200, 'not_observed'],
    [{}, 200, 'not_observed'], [null, 200, 'not_observed'],
    [{ state: 'ready' }, 503, 'not_observed'],
    [{ component: 'other', state: 'ready' }, 200, 'not_observed'],
    [{ status: 'unknown', state: 'ready' }, 200, 'unknown'],
    [{ state: 'ready', limited: true }, 200, 'limited'],
    [{ status: 'ready' }, 200, 'ready'],
  ]) {
    const result = await probeTunnelLoopbackHealth(file, async (url, options) => {
      assert.equal(options.redirect, 'error');
      return url.endsWith('/readyz') ? new Response('ready') :
        new Response(body ? JSON.stringify(body) : 'invalid', { status: code });
    });
    assert.equal(result.ready, true);
    assert.equal(result.mcpState, expected);
    assert.equal(result.mcpObservation, null);
  }
  for (const partial of [true, false]) {
    const result = await probeTunnelLoopbackHealth(file, async url =>
      url.endsWith('/readyz') ? new Response('ready') : Response.json({
        component: 'mcp', state: 'discovered', details: {
          initialize: {ok: false}, server_discover: {ok: true},
          tools_list: {ok: true, complete: true, partial, retained_count: 1, tool_names: ['private']},
        },
      }));
    assert.deepEqual(result.mcpObservation, {
      initializeOk: false, serverDiscoverOk: true, toolsListComplete: !partial, retainedToolCount: 1,
    });
  }
});
import { createStreamableHttpBridge } from './streamable-http-server.mjs';
import { createSecurityGuard } from './mcp-security.mjs';
import { parseQuickTunnelUrl, parseTailscaleDnsName, startTunnelSupervisor } from './tunnel-supervisor.mjs';
import {
  analyzeTunnelProcessEntries,
  compareSemver,
  createStartupRegistrationObserver,
  configureOrUpgradeOfficialProfile,
  discoverOfficialProfiles,
  ensureWindowsPersistenceTask,
  inspectOfficialProfile,
  inspectRunningTunnelProcesses,
  parseOfficialProfileText,
  parseSha256Sums,
  protectAdminKeyAtRest,
  readBridgePausedFailClosed,
  reconcileTunnelProcesses,
  resolveHealthUrlCandidates,
  runOneClickSetupAndHeal,
  syncNativeProfileShaIfUnpaused,
  observeManagedCommand,
  unprotectAdminKeyAtRest,
} from './one-click-engine.mjs';

function makeTempDir(prefix = 'ac-bridge-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256Base64Url(input) {
  return crypto.createHash('sha256').update(input, 'utf8').digest('base64url');
}

test('cross-profile setup suppresses racing startup observations until fresh readback', async () => {
  const startup = createStartupRegistrationObserver();
  const verified = {persistenceRegistrationVerified:true};
  await startup.observe(async () => verified);
  assert.equal(startup.read(), true);

  let finishSetup;
  const setup = startup.observe(() => new Promise(resolve => { finishSetup = resolve; }), {changesProfile:true});
  assert.equal(startup.read(), false);
  await startup.observe(async () => verified);
  assert.equal(startup.read(), false, 'watchdog must not show a competing startup registration');

  let finishOldProbe;
  const oldProbe = startup.observe(() => new Promise(resolve => { finishOldProbe = resolve; }));
  finishSetup(verified);
  await setup;
  finishOldProbe(verified);
  await oldProbe;
  assert.equal(startup.read(), false, 'an in-flight probe may predate the last registration change');

  await startup.observe(async () => verified);
  assert.equal(startup.read(), true);
  await assert.rejects(startup.observe(async () => { throw new Error('fixture'); }, {changesProfile:true}), /fixture/);
  assert.equal(startup.read(), false);
  await startup.observe(async () => verified);
  assert.equal(startup.read(), true, 'a failed profile change must release the observation hold');
});

test('startup probe failures before readback do not replace observed registration', async () => {
  const startup = createStartupRegistrationObserver();
  await startup.observe(async () => ({persistenceRegistrationVerified:true}));
  let finishReadback;
  const readback = startup.observe(() => new Promise(resolve => { finishReadback = resolve; }));
  await assert.rejects(startup.observe(async () => { throw new Error('unrelated failure'); }), /unrelated failure/);
  const failure = {ok:false, persistenceRegistrationVerified:false};
  assert.equal(startup.read(), true);
  finishReadback(failure);
  await readback;
  assert.equal(startup.read(), false, 'the explicit failed readback is still the latest evidence');
});

test('Windows startup registration requires exact readback after installer success', () => {
  const dir = "C:\\O'Lee --port 8\\fixture";
  const node = 'C:\\Program Files\\nodejs\\node.exe';
  const args = `"${dir}\\app\\bridge\\windows-bridge-cli.mjs" start --mode openai --port 39140 --data-dir "${dir}" --openai-profile "test-profile"`;
  const vbs = `//B //NoLogo "${dir}\\app\\bridge\\Run-HiddenBridge.vbs" "${node}" ${args}`;
  const quoted = (s) => s.replace(/'/g, "''");
  const ownerSid = 'S-1-5-21-101-102-103-1001';
  const foreignSid = 'S-1-5-21-101-102-103-1002';
  const logon = {kind:'MSFT_TaskLogonTrigger', enabled:true, userSid:ownerSid};
  const boot = {kind:'MSFT_TaskBootTrigger', enabled:true, userSid:null};
  const task = {
    kind:'task', state:'Ready', exe:'C:\\Windows\\System32\\wscript.exe', args:vbs, dir,
    taskName:'AgentContinue Bridge Daemon', taskPath:'\\', principalSid:ownerSid,
    hasGroupPrincipal:false, logonType:'Interactive', runLevel:'Limited', triggers:[logon, boot],
  };
  const shortcut = {kind:'shortcut', state:'StartupShortcut', exe:task.exe, args:vbs, dir};
  const interactive = {
    ...task,
    triggers:[logon],
    exe: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    args: `-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -Command "& { $p = Start-Process -FilePath '${quoted(node)}' -ArgumentList '${quoted(args)}' -WorkingDirectory '${quoted(dir)}' -WindowStyle Hidden -PassThru; if ($p) { $p.WaitForExit(); exit $p.ExitCode } }"`,
  };
  const invalidTasks = [
    ['foreign principal', {...interactive, principalSid:foreignSid}],
    ['unresolved principal', {...interactive, principalSid:null}],
    ['unresolved group scope', {...interactive, hasGroupPrincipal:null}],
    ['group principal', {...interactive, hasGroupPrincipal:true}],
    ['foreign task namespace', {...interactive, taskPath:'\\Other\\'}],
    ['wrong task name', {...interactive, taskName:'AgentContinue Bridge Daemon copy'}],
    ['unreadable task name', {...interactive, taskName:42}],
    ['foreign logon trigger', {...interactive, triggers:[{...logon, userSid:foreignSid}]}],
    ['unresolved logon trigger', {...interactive, triggers:[{...logon, userSid:null}]}],
    ['disabled logon trigger', {...interactive, triggers:[{...logon, enabled:false}]}],
    ['interactive boot-only', {...interactive, triggers:[boot]}],
    ['interactive with extra boot trigger', {...interactive, triggers:[logon, boot]}],
    ['WScript boot-only', {...task, triggers:[boot]}],
    ['WScript logon-only', {...task, triggers:[logon]}],
    ['wrong logon type', {...interactive, logonType:'S4U'}],
    ['wrong run level', {...interactive, runLevel:'Highest'}],
  ];
  const snapshot = (records, extra = {}) => JSON.stringify({records, ownerSid, taskObserved:true, shortcutObserved:true, ...extra});
  for (const [records, status, expected, label] of [
    ...invalidTasks.map(([label, record]) => [[record], 0, false, label]),
    [null, 0, false],
    [[], 0, false],
    [[{...task, state:'Disabled'}], 0, false],
    [[task], 1, false],
    [[{...task, args:vbs.replace('39140', '391400')}], 0, false],
    [[{...task, args:vbs.replace('test-profile', 'other-profile')}], 0, false],
    [[{...task, args:vbs + ' --profile override'}], 0, false],
    [[{...task, args:vbs.replace('windows-bridge-cli.mjs', 'different.mjs')}], 0, false],
    [[{...task, dir:'C:\\Other'}], 0, false],
    [[{...task, exe:'C:\\Other\\other.exe'}], 0, false],
    [[{...task, exe:'C:\\Other\\wscript.exe'}], 0, false],
    [[task], 0, true],
    [[shortcut], 0, true],
    [[interactive], 0, true],
  ]) {
    let calls = 0;
    const result = ensureWindowsPersistenceTask({
      platform: 'win32',
      dataDir: dir,
      env: {SystemRoot:'C:\\Windows'},
      profile: 'test-profile',
      spawnSync() {
        calls++;
        if (calls === 1) return { status: 0, stdout: snapshot([]) };
        if (calls === 2) return { status: 0, stdout: '' };
        return { status, stdout: records === null ? '' : snapshot(records) };
      },
    });
    assert.equal(calls, 3);
    assert.equal(result.ok, expected, label);
    assert.equal(result.action, expected ? 'registered' : 'unverified');
  }
  for (const [status, records, taskObserved, shortcutObserved, verifyOnly, expected] of [
    [1, [], false, false, false, 'unverified'],
    [0, [], true, true, true, 'unverified'],
    [0, [], false, true, false, 'unverified'],
    [0, [interactive], true, true, true, 'verified'],
    [0, [{...task, state:'Disabled'}, shortcut], true, true, false, 'verified'],
    [0, [{...interactive, principalSid:foreignSid}, shortcut], true, true, false, 'unverified'],
    [0, [shortcut], false, true, false, 'unverified'],
    [0, [task], true, false, false, 'unverified'],
  ]) {
    let calls = 0;
    const result = ensureWindowsPersistenceTask({
      platform:'win32', dataDir:dir, env:{SystemRoot:'C:\\Windows'}, profile:'test-profile', verifyOnly,
      spawnSync() {
        calls++;
        return {status, stdout:snapshot(records, {taskObserved, shortcutObserved})};
      },
    });
    assert.equal(result.action, expected);
    assert.equal(calls, 1, 'verification or lookup failure must not invoke the installer');
  }
  for (const [records, extra] of [
    [[interactive], {ownerSid:null}],
    [[{...interactive, principalSid:foreignSid}], {}],
    [[{...interactive, principalSid:null}], {}],
    [[{...interactive, taskPath:null}], {}],
    [[interactive, interactive], {}],
    [[shortcut, shortcut], {}],
    [[null], {}],
    [[{...interactive, principalSid:foreignSid}, shortcut], {}],
  ]) {
    let calls = 0;
    const result = ensureWindowsPersistenceTask({
      platform:'win32', dataDir:dir, env:{SystemRoot:'C:\\Windows'}, profile:'test-profile', forceReinstallPersistence:true,
      spawnSync() {
        assert.equal(++calls, 1, 'must not run the installer with foreign or unknown task ownership');
        return {status:0, stdout:snapshot(records, extra)};
      },
    });
    assert.equal(result.action, 'unverified');
  }
  const cases = [
    ['different working directory', [{...task, dir:'C:\\Other'}]],
    ['different data directory', [{...task, args:vbs.replace('--data-dir "' + dir, '--data-dir "C:\\Other')}]],
    ['different bridge entry', [{...interactive, args:interactive.args.replace('windows-bridge-cli.mjs', 'different.mjs')}]],
    ['different launcher', [{...task, args:vbs.replace('Run-HiddenBridge.vbs', 'different.vbs')}]],
    ['different mode', [{...task, args:vbs.replace('--mode openai', '--mode local')}]],
    ['unrelated shortcut alone', [{...shortcut, dir:'C:\\Other'}]],
    ['unrelated shortcut companion', [task, {...shortcut, args:vbs.replace('Run-HiddenBridge.vbs', 'different.vbs')}]],
    ['unrelated task companion', [{...task, args:vbs.replace('windows-bridge-cli.mjs', 'different.mjs')}, shortcut]],
  ];
  for (const [label, records] of cases) {
    for (const forceReinstallPersistence of [false, true]) {
      let calls = 0;
      const result = ensureWindowsPersistenceTask({
        platform:'win32', dataDir:dir, env:{SystemRoot:'C:\\Windows'}, profile:'test-profile', forceReinstallPersistence,
        spawnSync() {
          assert.equal(++calls, 1, label + ': must not invoke the installer');
          return {status:0, stdout:snapshot(records)};
        },
      });
      assert.equal(result.action, 'unverified', label);
      assert.match(result.detail, /conflict|different installation/, label);
    }
  }
  for (const [label, records] of [
    ['port drift', [{...task, args:vbs.replace('--port 39140', '--port 39141')}]],
    ['profile drift', [{...shortcut, args:vbs.replace('"test-profile"', '"previous-profile"')}]],
    ['scoped task', [{...task, args:vbs + ' --workspace-only'}]],
    ['scoped shortcut', [{...shortcut, args:vbs + ' --workspace "C:\\First" --workspace "C:\\Second"'}]],
    ['disabled task', [{...task, state:'Disabled'}]],
    ['dual enabled registrations', [task, shortcut]],
    ['queued task and shortcut', [{...task, state:'Queued'}, shortcut]],
  ]) {
    let calls = 0;
    const result = ensureWindowsPersistenceTask({
      platform:'win32', dataDir:dir, env:{SystemRoot:'C:\\Windows'}, profile:'test-profile', forceReinstallPersistence:true,
      spawnSync() {
        assert.equal(++calls, 1, label + ': must not invoke the installer');
        return {status:0, stdout:snapshot(records)};
      },
    });
    assert.equal(result.action, 'unverified', label);
  }
  for (const [records, expected] of [
    [[task, shortcut], 'unverified'],
    [[{...task, state:'Disabled'}, shortcut], 'verified'],
    [[{...task, args:vbs + ' --workspace-only --workspace "C:\\Scope"'}], 'verified'],
    [[{...task, args:vbs + ' --workspace-only --workspace-read-only --workspace "C:\\Scope"'}], 'verified'],
  ]) {
    const result = ensureWindowsPersistenceTask({
      platform:'win32', dataDir:dir, env:{SystemRoot:'C:\\Windows'}, profile:'test-profile', verifyOnly:true,
      spawnSync:() => ({status:0, stdout:snapshot(records)}),
    });
    assert.equal(result.action, expected);
  }
});

test('Windows installer daemon reuse never attributes pre-existing readiness to a new launch', {skip:process.platform !== 'win32'}, () => {
  const installer = fileURLToPath(new URL('./Install-WindowsBridge.ps1', import.meta.url)).replaceAll("'", "''");
  const launcher = fileURLToPath(new URL('./bridge-launcher.mjs', import.meta.url)).replaceAll("'", "''");
  const source = [
    "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; $errors=$null;",
    "$ast=[Management.Automation.Language.Parser]::ParseFile('" + installer + "',[ref]$null,[ref]$errors);",
    'if ($errors) { throw ($errors | Out-String) }',
    "foreach($name in 'Start-BridgeDaemonWithVerifiedIdentity','Test-BridgeSameDaemonObservation') {",
    "  $fn=$ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name},$true);",
    "  if (-not $fn) { throw ('Missing daemon guard function: ' + $name) }; . ([scriptblock]::Create($fn.Extent.Text))",
    '};',
    "$InstallDir='C:\\SyntheticFixture'; $Port=39140; $nodeExe='C:\\Fixture\\node.exe'; $argLine='synthetic action'; $NoPersist=$false;",
    "$launcherCliEntry='" + launcher + "'; $launcherArgLine='synthetic launcher action';",
    "function Assert-BridgeStartupPreflight { $script:taskRead=$true; @{Task=[pscustomobject]@{State='Disabled'};Shortcut=$true} };",
    "function Start-ScheduledTask { throw 'disabled task was started' };",
    "function Stop-ScheduledTask { throw 'disabled task was stopped' };",
    'function Start-Sleep { param($Milliseconds) };',
    'function Start-Process { param($FilePath,$ArgumentList,$WorkingDirectory,$WindowStyle,[switch]$PassThru)',
    "  if ($FilePath -cne $nodeExe -or -not $PassThru -or $ArgumentList -cne $launcherArgLine) { throw 'launch did not capture immutable Node identity' };",
    '  $script:launches++; [pscustomobject]@{Id=9001;HasExited=$false}',
    '};',
    'function Get-BridgeDaemonObservation { param($DataDir,$RequestedPort,[Alias(\'ExpectedSupervisorPid\')]$ExpectedPid)',
    '  if (-not $ExpectedPid) {',
    "    if ($script:scenario -eq 'reuse' -or ($script:scenario -eq 'appeared' -and $script:taskRead)) { return @{State='Authenticated';Pid=8001;Port=39140;StartedAt=101;Data=@{ok=$true}} };",
    "    if ($script:scenario -eq 'pidRecycled') { return @{State='Authenticated';Pid=8001;Port=39140;StartedAt=if($script:taskRead){102}else{101};Data=@{ok=$true}} };",
    "    if ($script:scenario -eq 'occupied') { return @{State='Unverified'} };",
    "    return @{State='Absent'}",
    '  };',
    "  if ($ExpectedPid -ne 9001) { throw 'incorrect expected daemon PID' };",
    "  if ($script:scenario -eq 'stale') { return @{State='Authenticated';Pid=8001;Port=39140;Data=@{ok=$true}} };",
    "  @{State='Authenticated';Pid=9001;SupervisorPid=9001;Port=39141;ReleaseId='fixture-release';Data=@{ok=$true}}",
    '};',
    "$results=@(foreach ($case in 'reuse','occupied','fresh','stale','appeared','pidRecycled') {",
    "  $script:scenario=$case; $script:launches=0; $script:taskRead=$false; $origin='';",
    "  try { $result=Start-BridgeDaemonWithVerifiedIdentity -ExpectedReleaseId 'fixture-release'; $origin=$result.Origin } catch { $origin='refused' };",
    '  @{scenario=$case;launches=$script:launches;origin=$origin}',
    '}); ConvertTo-Json -Compress -InputObject $results',
  ].join('\n');
  const ps = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const stdout = execFileSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')],
    {encoding:'utf8', windowsHide:true, timeout:8000});
  assert.deepEqual(JSON.parse(stdout), [
    {scenario:'reuse', launches:0, origin:'reused'},
    {scenario:'occupied', launches:0, origin:'refused'},
    {scenario:'fresh', launches:1, origin:'launched'},
    {scenario:'stale', launches:1, origin:'refused'},
    {scenario:'appeared', launches:0, origin:'refused'},
    {scenario:'pidRecycled', launches:0, origin:'refused'},
  ]);
});

test('pinned handoff recovers on the original port after a transient bind conflict', async t => {
  const dir = makeTempDir();
  const blocker = net.createServer();
  blocker.listen(0, '127.0.0.1');
  await once(blocker, 'listening');
  const port = blocker.address().port;
  const bridge = createStreamableHttpBridge({dataDir:dir, port, requireExactPort:true, deferLocalTokenWrite:true});
  t.after(async () => {
    if (blocker.listening) blocker.close();
    if (bridge.server.listening) await bridge.stop();
    fs.rmSync(dir, {recursive:true, force:true});
  });
  const failures = [];
  bridge.server.on('error', err => {
    failures.push(err.code);
    if (failures.length === 2) blocker.close();
  });
  const initial = ['listening', 'error'].map(event => bridge.server.listeners(event));
  const started = await bridge.start();
  assert.deepEqual(failures, ['EADDRINUSE', 'EADDRINUSE']);
  assert.equal(started.port, port);
  assert.equal(bridge.server.address().port, port);
  assert.deepEqual(['listening', 'error'].map(event => bridge.server.listeners(event)), initial);
});

test('upgrade stop preserves full MCP capacity and expires only idle sessions without another request', async () => {
  const dir = makeTempDir();
  let clock = Date.now();
  const bridge = createStreamableHttpBridge({dataDir:dir, port:0, now:() => clock});
  try {
    const {port} = await bridge.start();
    const peers = [];
    bridge.server.on('connection', socket => peers.push(once(socket, 'close')));
    const headers = { 'Content-Type':'application/json', Authorization:'Bearer ' + bridge.oauth.getStaticBearerToken() };
    async function request(method, session) {
      const response = await fetch('http://127.0.0.1:' + port + '/mcp', {
        method:'POST',
        headers:session ? {...headers, 'mcp-session-id':session} : headers,
        body:JSON.stringify({jsonrpc:'2.0', id:1, method, params:{}}),
      });
      await response.text();
      assert.equal(response.status, 200);
      return response.headers.get('mcp-session-id');
    }
    const first = await request('initialize');
    assert.ok(first);
    for (let i = 1; i < 256; i++) {
      clock += 10000;
      await request('initialize');
    }
    clock += 10000;
    await request('ping', first);
    bridge.server.closeIdleConnections();
    await Promise.all(peers);
    clock += 2 * 60 * 60 * 1000;
    assert.equal(await bridge.stopForUpgradeIfIdle(), false);
    clock++;
    assert.equal(await bridge.stopForUpgradeIfIdle(), true);
  } finally {
    if (bridge.server.listening) await bridge.stop();
    fs.rmSync(dir, {recursive:true, force:true});
  }
});

test('handoff candidate keeps MCP admission closed while loopback control remains available', async t => {
  const dir = makeTempDir();
  const bridge = createStreamableHttpBridge({
    dataDir: dir,
    port: 0,
    admissionOpen: false,
    supervisorPid: 4321,
    getUpgradeReadiness: () => ({
      upgradeBlockers: [], paused: false, profileHold: null, managedCommandMatch: true,
      startupRegistrationVerified: true, officialProfileValid: true, tunnelReady: true,
      profile: 'fixture-profile', tunnelId: 'fixture-tunnel', bindingHash: 'a'.repeat(64),
    }),
  });
  t.after(async () => {
    if (bridge.server.listening) await bridge.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { port, localControlToken } = await bridge.start();
  const base = `http://127.0.0.1:${port}`;
  const localHeaders = { Origin: base, 'X-Bridge-Local-Token': localControlToken, Connection: 'close' };
  const identity = await fetch(base + '/api/runtime-identity', { headers: localHeaders });
  assert.equal(identity.status, 200);
  assert.equal((await identity.json()).supervisorPid, 4321);
  const readiness = await fetch(base + '/api/upgrade-readiness', { headers: localHeaders });
  assert.equal(readiness.status, 200);
  assert.equal((await readiness.json()).bindingHash, 'a'.repeat(64));
  const blocked = await fetch(base + '/mcp', {
    method: 'POST',
    headers: { Origin: base, Authorization: 'Bearer ' + bridge.oauth.getStaticBearerToken(), 'Content-Type': 'application/json', Connection: 'close' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  });
  assert.equal(blocked.status, 503);
  await blocked.text();
  bridge.openAdmission();
  const opened = await fetch(base + '/mcp', {
    method: 'POST',
    headers: { Origin: base, Authorization: 'Bearer ' + bridge.oauth.getStaticBearerToken(), 'Content-Type': 'application/json', Connection: 'close' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  });
  assert.equal(opened.status, 200);
  await opened.text();
});

test('OpenAI upgrade readiness exposes authenticated binding evidence for handoff', async t => {
  const dir = makeTempDir();
  let readiness = {
    profileHold: null, managedCommandMatch: true, startupRegistrationVerified: true,
    officialProfileValid: true, tunnelReady: true, profile: 'fixture-profile',
    tunnelId: 'fixture-tunnel', bindingHash: 'a'.repeat(64),
  };
  const bridge = createStreamableHttpBridge({
    dataDir: dir, port: 0, tunnelMode: 'openai', openaiProfile: 'fixture-profile',
    getUpgradeReadiness: () => readiness,
  });
  t.after(async () => {
    if (bridge.server.listening) await bridge.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { port, localControlToken } = await bridge.start();
  const response = await fetch(`http://127.0.0.1:${port}/api/upgrade-readiness`, {
    headers: { Origin: `http://127.0.0.1:${port}`, 'X-Bridge-Local-Token': localControlToken, Connection: 'close' },
  });
  assert.equal(response.status, 200);
  const first = await response.json();
  assert.equal(first.mode, 'openai');
  assert.equal(first.managedCommandMatch, true);
  assert.equal(first.startupRegistrationVerified, true);
  assert.equal(first.officialProfileValid, true);
  assert.equal(first.tunnelReady, true);
  assert.equal(first.bindingHash, 'a'.repeat(64));
  readiness = { ...readiness, tunnelId: 'changed-tunnel', bindingHash: 'b'.repeat(64) };
  const changed = await (await fetch(`http://127.0.0.1:${port}/api/upgrade-readiness`, {
    headers: { Origin: `http://127.0.0.1:${port}`, 'X-Bridge-Local-Token': localControlToken, Connection: 'close' },
  })).json();
  assert.equal(changed.tunnelId, 'changed-tunnel');
  assert.equal(changed.bindingHash, 'b'.repeat(64));
});

test('upgrade stop verifies the expected binding before closing admission', async t => {
  const dir = makeTempDir();
  let binding = 'before';
  const bridge = createStreamableHttpBridge({ dataDir: dir, port: 0 });
  t.after(async () => {
    if (bridge.server.listening) await bridge.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await bridge.start();
  binding = 'after';
  assert.equal(await bridge.stopForUpgradeIfIdle(() => binding === 'before'), false);
  assert.equal(bridge.server.listening, true);
  assert.equal(await bridge.stopForUpgradeIfIdle(() => binding === 'after'), true);
});

test('upgrade stop preserves a real waiting child until its original session delivers and exits', async () => {
  const dir = makeTempDir();
  const bridge = createStreamableHttpBridge({dataDir:dir, port:0, workspaceRoots:[dir]});
  const {callTool} = bridge.mcpRuntime;
  try {
    await bridge.start();
    const task = await callTool('start_process', {
      command:process.execPath, cwd:dir, initialWaitMs:5000,
      args:['-e', `
        const watchdog = setTimeout(() => process.exit(2), 15000);
        process.stdin.once('data', () => {
          require('node:fs').writeFileSync('delivery.txt', String(process.pid));
          clearTimeout(watchdog);
          process.exit(0);
        });
        console.log('waiting');
      `],
    });
    assert.equal(task.running, true);
    assert.match(task.stdout, /waiting/);
    const base = 'http://127.0.0.1:' + bridge.getPort();
    const readBlockers = async () => {
      const closed = once(bridge.server, 'connection').then(([peer]) => once(peer, 'close'));
      const response = await fetch(base + '/api/status', {
        headers: { Origin: base, 'X-Bridge-Local-Token': bridge.localControlToken, Connection: 'close' },
      });
      const status = await response.json();
      await closed;
      return status.upgradeBlockers;
    };
    assert.deepEqual(await readBlockers(), ['children-or-unknown']);
    assert.equal(await bridge.stopForUpgradeIfIdle(), false);
    assert.equal(bridge.server.listening, true);
    const result = await callTool('interact_with_process', {
      sessionId:task.sessionId, input:'finish', waitMs:5000,
    });
    assert.equal(result.pid, task.pid);
    assert.equal(result.running, false);
    assert.equal(result.exitCode, 0);
    assert.equal(fs.readFileSync(path.join(dir, 'delivery.txt'), 'utf8'), String(task.pid));
    assert.deepEqual(await readBlockers(), []);
    assert.equal(await bridge.stopForUpgradeIfIdle(), true);
  } finally {
    if (bridge.server.listening) await bridge.stop();
    fs.rmSync(dir, {recursive:true, force:true});
  }
});

test('Windows loopback self-test skips inventory while explicit status still collects it', async () => {
  const dataDir = makeTempDir();
  let probes = 0;
  const bridge = createStreamableHttpBridge({
    dataDir, port:0, mcpRuntimeOptions:{
      platform:'win32', homedir:dataDir,
      spawn() { probes++; throw new Error('inventory unavailable'); },
    },
  });
  try {
    fs.mkdirSync(path.join(dataDir, '.ssh'));
    fs.writeFileSync(path.join(dataDir, '.ssh', 'config'), 'Host fixture-only\n');
    const handle = bridge.mcpRuntime.handleParsedPayload;
    const statusArgs = [];
    bridge.mcpRuntime.handleParsedPayload = msg => {
      if (msg.params?.name === 'windows_status') statusArgs.push(msg.params.arguments);
      return handle(msg);
    };
    const {port, localControlToken} = await bridge.start();
    const base = `http://127.0.0.1:${port}`;
    const response = await fetch(base + '/api/self-test', {
      method:'POST', body:'{}',
      headers:{Origin:base, 'X-Bridge-Local-Token':localControlToken, 'Content-Type':'application/json'},
    });
    assert.equal((await response.json()).checks.loopbackToolRoundTrip.windowsStatusOk, true);
    assert.deepEqual(statusArgs, [{includeSshHosts:false, includeVpnAdapters:false}]);
    assert.equal(probes, 0);
    const full = await bridge.mcpRuntime.callTool('windows_status');
    assert.deepEqual(full.sshHostAliases, ['fixture-only']);
    assert.equal(probes, 1);
  } finally {
    await bridge.stop();
    fs.rmSync(dataDir, {recursive:true, force:true});
  }
});

test('operator pause during self-test survives probe cleanup', async () => {
  const dataDir = makeTempDir();
  const bridge = createStreamableHttpBridge({dataDir, port:0});
  try {
    const {port, localControlToken} = await bridge.start();
    const base = `http://127.0.0.1:${port}`;
    const localHeaders = {Origin:base, 'X-Bridge-Local-Token':localControlToken, 'Content-Type':'application/json'};
    // Inject an operator pause precisely during the asynchronous pause probe.
    let interrupted = false;
    const interrupt = req => {
      if (req.url !== '/api/runtime-identity') return;
      interrupted = true;
      bridge.security.setPaused(true);
      bridge.server.off('request', interrupt);
    };
    bridge.server.prependListener('request', interrupt);
    await (await fetch(`${base}/api/self-test`, {
      method:'POST', headers:localHeaders, body:'{}',
    })).json();
    assert.equal(interrupted, true);
    assert.equal(bridge.security.isPaused(), true, 'self-test must not undo operator pause');
  } finally {
    await bridge.stop();
    fs.rmSync(dataDir, {recursive:true, force:true});
  }
});

test('upgrade stop refuses partial sockets, unknown and busy runtimes without cleanup', async () => {
  const dir = makeTempDir();
  const bridge = createStreamableHttpBridge({dataDir:dir, port:0});
  let socket;
  try {
    const {port} = await bridge.start();
    const idle = bridge.mcpRuntime.hasRunningChildren;
    bridge.mcpRuntime.cleanupAllChildren = () => assert.fail('destructive cleanup');
    for (const probe of [undefined, () => undefined, () => true]) {
      bridge.mcpRuntime.hasRunningChildren = probe;
      assert.equal(await bridge.stopForUpgradeIfIdle(), false);
      assert.equal(bridge.server.listening, true);
    }
    bridge.mcpRuntime.hasRunningChildren = idle;
    const connected = once(bridge.server, 'connection');
    socket = net.connect(port, '127.0.0.1');
    const [peer] = await connected;
    socket.write('GET / HTTP/1.1\r\n');
    assert.equal(await bridge.stopForUpgradeIfIdle(), false);
    const closed = once(peer, 'close');
    socket.destroy();
    peer.destroy();
    await closed;
    bridge.security.setPaused(true);
    assert.equal(await bridge.stopForUpgradeIfIdle(), false);
    assert.equal(bridge.server.listening, true);
    bridge.security.setPaused(false);
    // Simulate a handler outliving its socket, then failing while reading the body.
    const req = Object.assign(new EventEmitter(), {
      method:'POST', url:'/api/one-click', socket:{ remoteAddress:'127.0.0.1' },
      headers:{ host:'127.0.0.1:' + port, 'x-bridge-local-token':bridge.localControlToken },
    });
    const pending = bridge.server.listeners('request')[0](req, {writeHead() {}, end() {}});
    assert.equal(await bridge.stopForUpgradeIfIdle(), false);
    req.emit('error', new Error('disconnected'));
    await pending;
    assert.equal(await bridge.stopForUpgradeIfIdle(), true);
    assert.equal(bridge.server.listening, false);
  } finally {
    socket?.destroy();
    bridge.server.close();
    fs.rmSync(dir, {recursive:true, force:true});
  }
});

test('Bridge runtime identity is secret-free and uses the existing local authentication gate without a listener', async () => {
  const dir = makeTempDir();
  try {
    const receipt = {profile:'fixture-profile', tunnelReady:true, mcpHealth:'discovered', summary:'previous'};
    const bridge = createStreamableHttpBridge({dataDir:dir, profileDir:dir, port:39140, tunnelMode:'openai',
      openaiProfile:'fixture-profile', getLastOneClick:() => receipt});
    const handler = bridge.server.listeners('request')[0];
    async function request({address = '127.0.0.1', headers = {}, url = '/api/runtime-identity', method = 'GET'} = {}) {
      const out = {};
      await handler(
        {method, url, headers:{host:'127.0.0.1:39140', ...headers}, socket:{remoteAddress:address}},
        {writeHead(status, responseHeaders) { Object.assign(out, {status, headers:responseHeaders}); }, end(payload) { out.body = JSON.parse(payload); }},
      );
      return out;
    }
    const local = {'x-bridge-local-token':bridge.localControlToken};
    const readStatus = async () => (await request({url:'/api/status', headers:local})).body;
    const historical = await readStatus();
    assert.equal(historical.oneClick.summary, 'previous');
    assert.equal(historical.oneClickConflict, false);
    assert.equal(historical.tunnelHealth.ready, false);
    assert.equal(historical.tunnelHealth.mcpState, 'not_observed');
    receipt.profile = 'other-profile';
    assert.equal((await readStatus()).oneClickConflict, true);
    assert.equal((await readStatus()).oneClick, null);
    receipt.profile = 'fixture-profile';
    receipt.tunnelId = 'tunnel_other_123456';
    assert.equal((await readStatus()).oneClickConflict, true);
    assert.equal((await readStatus()).oneClick, null);
    assert.equal((await request()).status, 403);
    assert.equal((await request({headers:{'x-bridge-local-token':'9'.repeat(48)}})).status, 403);
    assert.equal((await request({headers:{'x-bridge-local-token':'\u00e9'.repeat(48)}})).status, 403);
    assert.equal((await request({headers:{authorization:'Bearer fixture-only'}})).status, 403);
    assert.equal((await request({address:'192.0.2.20', headers:local})).status, 403);
    assert.equal((await request({headers:{...local, 'x-forwarded-for':'127.0.0.1'}})).status, 403);
    assert.equal((await request({headers:{...local, origin:'https://example.invalid'}})).status, 403);
    assert.equal((await request({headers:local, method:'POST'})).status, 404);
    bridge.setTunnelInfo({mode:'standby'});
    const allowed = await request({headers:local});
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers['Cache-Control'], 'no-store');
    assert.deepEqual(allowed.body, {ok:true, dataDir:path.resolve(dir), mode:'openai', profile:'fixture-profile', pid:process.pid, port:39140});
    assert.equal((await request({url:'/api/revoke-all', method:'POST'})).status, 403);
    assert.equal((await request({url:'/api/revoke-all', method:'POST', headers:local})).status, 200);
    const paused = await request({headers:local});
    assert.equal(paused.status, 423);
    assert.deepEqual(paused.body, {error:'bridge_paused'});
    assert.equal((await request({url:'/api/status', headers:local})).status, 200, 'the existing operator route remains available while paused');
  } finally {
    fs.rmSync(dir, {recursive:true, force:true});
  }
});

test('Windows installer daemon observation authenticates only the installation-owned listener', {skip:process.platform !== 'win32'}, () => {
  const installer = fileURLToPath(new URL('./Install-WindowsBridge.ps1', import.meta.url)).replaceAll("'", "''");
  const source = [
    "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; $errors=$null;",
    "$ast=[Management.Automation.Language.Parser]::ParseFile('" + installer + "',[ref]$null,[ref]$errors);",
    'if ($errors) { throw ($errors | Out-String) }',
    "$fn=$ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Get-BridgeDaemonObservation'},$true);",
    "if (-not $fn) { throw 'Missing daemon observation function' }; . ([scriptblock]::Create($fn.Extent.Text))",
    "$fixtureDir='C:\\SyntheticFixture'; $nodeExe='C:\\Fixture\\node.exe'; $effectiveMode='openai'; $OpenAIProfile='fixture-profile';",
    'function Read-BridgeRuntimeFile { param($Path);',
    "  if ($Path -eq (Join-Path $fixtureDir 'bridge-port.json')) {",
    "    if ($script:scenario -in 'absent','noReceipt','unrelated','unknownOwner','allOccupied') { return $null };",
    '    return \'{"port":39143,"pid":8001,"supervisorPid":8003,"updatedAt":"2026-01-01T00:00:30Z"}\'',
    '  };',
    "  if ($Path -ne (Join-Path $fixtureDir 'local-control-token.txt')) { throw 'unexpected evidence path' };",
    '  $script:tokenReads++;',
    "  if ($script:scenario -ne 'noToken') { return 'synthetic-value' }",
    '};',
    'function Get-NetTCPConnection {',
    "  if ($script:scenario -eq 'unknownListeners') { throw 'synthetic read error' };",
    "  if ($script:scenario -in 'absent','staleReceipt') { return };",
    "  if ($script:scenario -in 'unrelated','unknownOwner','allOccupied') {",
    "    $last=if ($script:scenario -eq 'allOccupied') {39150} else {39140};",
    "    foreach ($p in 39140..$last) { [pscustomobject]@{State='Listen';LocalPort=$p;LocalAddress='127.0.0.1';OwningProcess=8002} }; return",
    '  };',
    "  if ($script:scenario -eq 'fresh') { [pscustomobject]@{State='Listen';LocalPort=39140;LocalAddress='127.0.0.1';OwningProcess=8002} };",
    "  $listenerPid=if ($script:scenario -eq 'foreignListener') {8002} else {8001};",
    "  [pscustomobject]@{State='Listen';LocalPort=39143;LocalAddress='127.0.0.1';OwningProcess=$listenerPid}",
    '};',
    'function Get-Process { param($Id);',
    "  if ($script:scenario -eq 'staleReceipt') { return };",
    "  if ($Id -eq 8002) {",
    "    $foreignPath=if ($script:scenario -eq 'unknownOwner') {$null} else {'C:\\Fixture\\other.exe'};",
    "    return [pscustomobject]@{Id=8002;Path=$foreignPath;HasExited=$false}",
    '  };',
    "  if ($Id -eq 8003) { return [pscustomobject]@{Id=8003;Path=$nodeExe;StartTime=[datetime]'2025-12-31T23:59:59Z';HasExited=$false} };",
    "  $start=if ($script:scenario -eq 'reusedPid') {'2026-01-01T00:01:00Z'} else {'2026-01-01T00:00:00Z'};",
    '  [pscustomobject]@{Id=8001;Path=$nodeExe;StartTime=[datetime]$start;HasExited=$false}',
    '};',
    'function Get-CimInstance { param($ClassName,$Filter); [pscustomobject]@{ProcessId=8001;ParentProcessId=8003} };',
    'function Invoke-RestMethod { param($Uri,$Headers,[switch]$UseBasicParsing,$TimeoutSec,$MaximumRedirection);',
    '  $script:authCalls++;',
    "  if ($Uri -cne 'http://127.0.0.1:39143/api/runtime-identity' -or $MaximumRedirection -ne 0 -or $Headers['X-Bridge-Local-Token'] -cne 'synthetic-value') { throw 'unsafe auth attempt' };",
    "  if ($script:scenario -eq 'authDenied') { throw 'synthetic denied' };",
    "  if ($script:scenario -eq 'legacy404') {",
    "    $error404=[InvalidOperationException]::new('synthetic 404');",
    "    Add-Member -InputObject $error404 -NotePropertyName Response -NotePropertyValue @{StatusCode=404}; throw $error404",
    '  };',
    "  $identity=[pscustomobject]@{ok=$true;port=39143;pid=8001;supervisorPid=8003;mode='openai';profile='fixture-profile';dataDir=$fixtureDir};",
    "  switch ($script:scenario) { 'wrongMode' {$identity.mode='local'} 'wrongProfile' {$identity.profile='different'} 'wrongInstall' {$identity.dataDir='C:\\Other'} 'wrongIdentityPid' {$identity.pid=8002} };",
    '  $identity',
    '};',
    "$results=@(foreach ($case in 'same','fresh','wrongMode','wrongProfile','wrongInstall','wrongIdentityPid','noToken','authDenied','legacy404','foreignListener','noReceipt','reusedPid','wrongPid','absent','staleReceipt','unrelated','unknownOwner','allOccupied','unknownListeners') {",
    '  $script:scenario=$case; $script:tokenReads=0; $script:authCalls=0;',
    "  $expectedPid=if ($case -eq 'fresh') {8003} elseif ($case -eq 'wrongPid') {8002} else {0};",
    '  $result=Get-BridgeDaemonObservation -DataDir $fixtureDir -RequestedPort 39140 -ExpectedPid $expectedPid;',
    '  @{scenario=$case;state=$result.State;tokenReads=$script:tokenReads;authCalls=$script:authCalls}',
    '}); ConvertTo-Json -Compress -InputObject $results',
  ].join('\n');
  const ps = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const stdout = execFileSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')],
    {encoding:'utf8', windowsHide:true, timeout:8000});
  for (const {scenario, state, tokenReads, authCalls} of JSON.parse(stdout)) {
    const authenticated = ['same', 'fresh'].includes(scenario);
    const absent = ['absent', 'staleReceipt', 'unrelated'].includes(scenario);
    const reachedAuth = authenticated || ['wrongMode', 'wrongProfile', 'wrongInstall', 'wrongIdentityPid', 'authDenied', 'legacy404'].includes(scenario);
    assert.equal(state, authenticated ? 'Authenticated' : absent ? 'Absent' : scenario === 'legacy404' ? 'LegacyIdentityUnavailable' : 'Unverified', scenario);
    assert.equal(tokenReads, reachedAuth || scenario === 'noToken' ? 1 : 0, scenario);
    assert.equal(authCalls, reachedAuth ? 1 : 0, scenario);
  }
});

test('Windows Bridge upgrade defers legacy 404 before replacing the installed payload', {skip:process.platform !== 'win32'}, () => {
  const outer = fs.readFileSync(new URL('./install-bridge.ps1', import.meta.url), 'utf8');
  assert.match(outer, /\$bundleDir = Join-Path \$stage 'payload'/);
  assert.doesNotMatch(outer, /Join-Path \$InstallDir 'bundle'/);
  const installer = fileURLToPath(new URL('./Install-WindowsBridge.ps1', import.meta.url)).replaceAll("'", "''");
  const dir = makeTempDir('ac-bridge-upgrade-test-');
  const installed = path.join(dir, 'installed-payload.txt');
  const staged = path.join(dir, 'staged-payload.txt');
  fs.writeFileSync(installed, 'installed');
  fs.writeFileSync(staged, 'replacement');
  try {
    const source = [
      "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; $errors=$null;",
      "$ast=[Management.Automation.Language.Parser]::ParseFile('" + installer + "',[ref]$null,[ref]$errors);",
      'if ($errors) { throw ($errors | Out-String) };',
      "$calls=@($ast.FindAll({param($n) $n -is [Management.Automation.Language.CommandAst] -and $n.GetCommandName() -eq 'Assert-BridgePayloadUpdateAllowed'},$true));",
      "$unpack=$ast.Find({param($n) $n -is [Management.Automation.Language.CommandAst] -and $n.GetCommandName() -eq 'Expand-Archive'},$true);",
      "$copy=$ast.Find({param($n) $n -is [Management.Automation.Language.CommandAst] -and $n.GetCommandName() -eq 'Copy-Item'},$true);",
      "$log=$ast.Find({param($n) $n -is [Management.Automation.Language.CommandAst] -and $n.GetCommandName() -eq 'Write-BridgeInstallLog'},$true);",
      "$dry=@($ast.EndBlock.Statements | Where-Object {$_ -is [Management.Automation.Language.IfStatementAst] -and $_.Clauses[0].Item1.Extent.Text -eq '$PreflightOnly'});",
      "if ($dry.Count -ne 1 -or $dry[0].Extent.StartOffset -le $calls[0].Extent.EndOffset -or $dry[0].Extent.EndOffset -ge $log.Extent.StartOffset) { throw 'preflight boundary moved' };",
      "$check=[scriptblock]::Create($dry[0].Extent.Text + [Environment]::NewLine + 'throw ''preflight fell through''');",
      "$probe=& { $PreflightOnly=$true; $NoPersist=$false; $nodeExe=$null; $startupSnapshot=@{Task=$null;Shortcut=$null}; & $check } | ConvertFrom-Json;",
      "if ($probe.StartupTask -ne 'Absent' -or $probe.StartupShortcutPresent -ne $false) { throw 'missing registration misreported' };",
      "$both=& { $PreflightOnly=$true; $startupSnapshot=@{Task=@{State='Disabled'};Shortcut=$true}; & $check } | ConvertFrom-Json;",
      "if ($both.StartupTask -ne 'Disabled' -or !$both.StartupShortcutPresent) { throw 'shortcut fallback missing' };",
      "if ($probe.State -ne 'UpgradeGuardsPassed' -or $probe.LocalNodeAvailable -ne $false -or $probe.ActivationTested -ne $false -or !$probe.StartupTargetChecked) { throw 'unexpected preflight verdict' };",
      "$plan=$ast.Find({param($n) $n -is [Management.Automation.Language.CommandAst] -and $n.GetCommandName() -eq 'Get-BridgeStartupActionArguments'},$true);",
      "if ($calls.Count -ne 4 -or -not $plan -or $plan.Extent.StartOffset -ge $calls[0].Extent.StartOffset -or $calls[0].Extent.StartOffset -ge $log.Extent.StartOffset -or $calls[1].Extent.StartOffset -ge $unpack.Extent.StartOffset -or $calls[-1].Extent.StartOffset -ge $copy.Extent.StartOffset) { throw 'Pre-copy ownership plan or gates are missing or out of order' };",
      "foreach($name in 'Assert-BridgePayloadUpdateAllowed','Test-BridgeSameDaemonObservation','Assert-BridgeStartupPreflight','Assert-BridgeOwnedTask','Get-BridgeOwnedStartupShortcut','Resolve-BridgeStartupSid') {",
      "  $fn=$ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name},$true);",
      "  if (-not $fn) { throw ('Missing pre-copy function: ' + $name) }; . ([scriptblock]::Create($fn.Extent.Text))",
      '};',
      "$InstallDir='" + dir.replaceAll("'", "''") + "'; $Port=39140; $NoStart=$true; $NoPersist=$true;",
      "$ownerSid='S-1-5-21-101-102-103-1001'; $taskName='AgentContinue Bridge Daemon'; $daemonShortcut='C:\\FixtureStartup\\AgentContinue Bridge Daemon.lnk';",
      "$psRunner='C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'; $wscriptExe='C:\\Windows\\System32\\wscript.exe';",
      "function Get-BridgeDaemonObservation { param($DataDir,$RequestedPort);",
      "  if ($script:fixtureState -in 'ForeignReadyWarm','StableWarm' -or ($script:fixtureState -eq 'RaceStarts' -and $script:taskRead)) { return @{State='Authenticated';Pid=9001;Port=39140;StartedAt=123} };",
      "  if ($script:fixtureState -eq 'RaceReplaced') { return @{State='Authenticated';Pid=9001;Port=39140;StartedAt=if($script:taskRead){124}else{123}} };",
      "  @{State=if($script:fixtureState -in 'LegacyIdentityUnavailable','Unverified') {$script:fixtureState} else {'Absent'}}",
      '};',
      "function Get-BridgeRootStartupTask {",
      "  $script:taskRead=$true;",
      "  if ($script:fixtureState -eq 'TaskLookupDenied') { throw 'mock lookup denied' };",
      "  if ($script:fixtureState -in 'Absent','NoNodeCold','NoNodeShortcut','StableWarm') { return };",
      "  $state=if($script:fixtureState -in 'Running','Queued','UnknownTask') {$script:fixtureState} else {'Ready'};",
      "  $sid=if($script:fixtureState -in 'ForeignReady','ForeignReadyWarm') {'S-1-5-18'} else {$ownerSid};",
      "  $action=if($script:fixtureState -eq 'ForeignActionReady') {'another installation action'} else {'expected PowerShell action'};",
      "  [pscustomobject]@{TaskName=$taskName;TaskPath='\\';State=$state;",
      "    Principal=[pscustomobject]@{UserId=$sid;GroupId='';LogonType='Interactive';RunLevel='Limited'};",
      "    Triggers=@([pscustomobject]@{Enabled=$true;UserId=$ownerSid;CimClass=@{CimClassName='MSFT_TaskLogonTrigger'}});",
      "    Actions=@([pscustomobject]@{Execute=$psRunner;Arguments=$action;WorkingDirectory=$InstallDir})}",
      '};',
      "function Read-BridgeStartupShortcut { param($Path); if($script:fixtureState -eq 'NoNodeShortcut') { [pscustomobject]@{TargetPath=$wscriptExe;Arguments='expected shortcut';WorkingDirectory=$InstallDir} } };",
      "function Stop-Process { throw 'unexpected process mutation' };",
      "function Start-Process { throw 'unexpected new launch' };",
      " $startupSnapshot=$null;",
      "$results=@(foreach ($script:fixtureState in 'LegacyIdentityUnavailable','Unverified','Running','Queued','UnknownTask','TaskLookupDenied','ForeignReady','ForeignReadyWarm','ForeignActionReady','NoNodeReady','NoNodeShortcut','RaceStarts','RaceReplaced','Ready','Absent','NoNodeCold','StableWarm') {",
      "  $script:taskRead=$false; $message=$null; [IO.File]::WriteAllText(\"" + installed + "\", 'installed');",
      "  $nodeExe=if($script:fixtureState -like 'NoNode*') {$null} else {'C:\\Fixture\\node.exe'};",
      "  $hiddenPsCmd=if($nodeExe) {'expected PowerShell action'}; $daemonArgs=if($nodeExe) {'expected shortcut'};",
      '  try { & ([scriptblock]::Create($calls[0].Extent.Text)); & ([scriptblock]::Create($calls[-1].Extent.Text)); Copy-Item -LiteralPath "' + staged + '" -Destination "' + installed + '" -Force }',
      '  catch { $message=$_.Exception.Message };',
      '  @{state=$script:fixtureState;message=$message;payload=[IO.File]::ReadAllText("' + installed + '")}',
      '}); ConvertTo-Json -Compress -InputObject $results',
    ].join('\n');
    const ps = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const stdout = execFileSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')],
      {encoding:'utf8', windowsHide:true, timeout:8000});
    const results = Object.fromEntries(JSON.parse(stdout).map(result => [result.state, result]));
    const {LegacyIdentityUnavailable:legacy, Unverified:unknown, Running:running, Queued:queued, UnknownTask:unknownTask, TaskLookupDenied:taskDenied} = results;
    assert.equal(legacy.payload, 'installed');
    assert.match(legacy.message, /BRIDGE_UPGRADE_RESTART_REQUIRED.*rerun/i);
    assert.equal(unknown.payload, 'installed');
    assert.match(unknown.message, /BRIDGE_UPGRADE_IDENTITY_UNVERIFIED/);
    for (const result of [running, queued, unknownTask, taskDenied]) {
      assert.equal(result.payload, 'installed', result.state);
      assert.match(result.message, ['Running', 'Queued'].includes(result.state)
        ? /BRIDGE_UPGRADE_TASK_ACTIVE/ : /BRIDGE_UPGRADE_IDENTITY_UNVERIFIED/, result.state);
    }
    for (const state of ['ForeignReady', 'ForeignReadyWarm', 'ForeignActionReady', 'NoNodeReady', 'NoNodeShortcut']) {
      assert.equal(results[state].payload, 'installed', state);
      assert.match(results[state].message, /BRIDGE_UPGRADE_IDENTITY_UNVERIFIED/, state);
    }
    for (const state of ['RaceStarts', 'RaceReplaced']) {
      assert.equal(results[state].payload, 'installed', state);
      assert.match(results[state].message, /BRIDGE_UPGRADE_RUNTIME_CHANGED/, state);
    }
    for (const state of ['Ready', 'Absent', 'NoNodeCold', 'StableWarm']) {
      assert.deepEqual(results[state], {state, message:null, payload:'replacement'});
    }
  } finally {
    fs.rmSync(dir, {recursive:true, force:true});
  }
});

test('Windows Bridge bootstrap refuses a checksum-valid pinned bundle without the pre-copy capability', {skip:process.platform !== 'win32'}, () => {
  const bootstrap = fileURLToPath(new URL('./install-bridge.ps1', import.meta.url));
  const outer = fs.readFileSync(bootstrap, 'utf8');
  const inner = fs.readFileSync(new URL('./Install-WindowsBridge.ps1', import.meta.url), 'utf8');
  const marker = '# AgentContinue-BridgeBundle-Capability: runtime-identity-precopy-v2';
  assert.equal(inner.split(/\r?\n/)[0], marker);
  assert.match(outer, /\$installer = Stage-BridgeGuardedBundle[^\r\n]+\s[\s\S]*& \$installer @passParams/);
  const dir = makeTempDir('ac-bridge-capability-test-');
  const q = value => "'" + value.replaceAll("'", "''") + "'";
  try {
    const source = [
      "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; $errors=$null;",
      '$testRoot=' + q(dir) + ';',
      '$ast=[Management.Automation.Language.Parser]::ParseFile(' + q(bootstrap) + ',[ref]$null,[ref]$errors);',
      'if ($errors) { throw ($errors | Out-String) };',
      "$fn=$ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Stage-BridgeGuardedBundle'},$true);",
      "if (-not $fn) { throw 'Missing guarded bundle staging' }; . ([scriptblock]::Create($fn.Extent.Text));",
      "function Write-Host {};",
      "function Write-StepLog { param($Message); if($Message -like 'SHA-256 verified:*') { $script:hashVerified=$true } };",
      "Add-Type -AssemblyName System.IO.Compression.FileSystem;",
      "$results=@(foreach ($case in 'old-pin','older-guard','guarded-cold','wrong-checksum') {",
      "  $stage=Join-Path $testRoot $case; $bundleSource=Join-Path $stage 'source'; $bridgeSource=Join-Path $bundleSource 'bridge';",
      '  $null=New-Item -ItemType Directory -Path $bridgeSource;',
      "  $first=if($case -eq 'old-pin') {'# Legacy bundle'} elseif($case -eq 'older-guard') {" + q(marker.replace('v2','v1')) + '} else {' + q(marker) + '};',
      "  $fixtureInstaller=Join-Path $bridgeSource 'Install-WindowsBridge.ps1';",
      "  [IO.File]::WriteAllLines($fixtureInstaller,@($first,\"Write-Output 'fixture installer invoked'\"));",
      "  $zip=Join-Path $stage 'agent-continue-windows-bridge.zip'; [IO.Compression.ZipFile]::CreateFromDirectory($bundleSource,$zip);",
      "  $sha=[Security.Cryptography.SHA256]::Create();",
      "  try {$hash=[BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($zip))).Replace('-','').ToLowerInvariant()} finally {$sha.Dispose()};",
      "  if($case -eq 'wrong-checksum') { $hash=($(if($hash[0] -eq '0') {'1'} else {'0'})) + $hash.Substring(1) };",
      "  $sums=Join-Path $stage 'SHA256SUMS'; [IO.File]::WriteAllText($sums,$hash + '  agent-continue-windows-bridge.zip');",
      "  $script:hashVerified=$false; $invoked=$false; $message=$null;",
      '  try { $target=Stage-BridgeGuardedBundle -ZipFile $zip -SumsFile $sums -Stage $stage; $invoked=((& $target) -eq \'fixture installer invoked\') }',
      '  catch { $message=$_.Exception.Message };',
      '  @{scenario=$case;hashVerified=$script:hashVerified;invoked=$invoked;message=$message}',
      '}); ConvertTo-Json -Compress -InputObject $results',
    ].join('\n');
    const ps = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const stdout = execFileSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')],
      {encoding:'utf8', windowsHide:true, timeout:8000});
    const [legacy, olderGuard, cold, corrupt] = JSON.parse(stdout);
    for (const denied of [legacy, olderGuard]) {
      assert.equal(denied.hashVerified, true);
      assert.equal(denied.invoked, false);
      assert.match(denied.message, /BRIDGE_BUNDLE_PRECOPY_GUARD_REQUIRED/);
    }
    assert.deepEqual(cold, {scenario:'guarded-cold', hashVerified:true, invoked:true, message:null});
    assert.equal(corrupt.hashVerified, false);
    assert.equal(corrupt.invoked, false);
    assert.match(corrupt.message, /SHA-256 verification failed/);
  } finally {
    fs.rmSync(dir, {recursive:true, force:true});
  }
});

test('Windows installer portable Node SHA-256 works under PS5.1 without Get-FileHash', {skip:process.platform !== 'win32'}, () => {
  const installer = fileURLToPath(new URL('./Install-WindowsBridge.ps1', import.meta.url)).replaceAll("'", "''");
  const fixture = fileURLToPath(new URL('./Run-HiddenBridge.vbs', import.meta.url));
  const expected = crypto.createHash('sha256').update(fs.readFileSync(fixture)).digest('hex');
  const source = [
    "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; $errors=$null;",
    "$ast=[Management.Automation.Language.Parser]::ParseFile('" + installer + "',[ref]$null,[ref]$errors);",
    'if ($errors) { throw ($errors | Out-String) };',
    "$fn=$ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Get-BridgeSha256'},$true);",
    "if (-not $fn) { throw 'Missing portable Node SHA-256 helper' }; . ([scriptblock]::Create($fn.Extent.Text));",
    "function Get-FileHash { throw 'Get-FileHash is unavailable in this fixture' };",
    "Get-BridgeSha256 '" + fixture.replaceAll("'", "''") + "'",
  ].join('\n');
  const ps = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const stdout = execFileSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')],
    {encoding:'utf8', windowsHide:true, timeout:8000});
  assert.equal(stdout.trim(), expected);
});

test('Windows installer startup preflight preserves mismatched tasks and shortcuts', {skip:process.platform !== 'win32'}, () => {
  const installer = fileURLToPath(new URL('./Install-WindowsBridge.ps1', import.meta.url)).replaceAll("'", "''");
  const source = [
    "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; $errors=$null;",
    "$ast=[Management.Automation.Language.Parser]::ParseFile('" + installer + "',[ref]$null,[ref]$errors);",
    "if ($errors) { throw ($errors | Out-String) };",
    "foreach ($name in 'Resolve-BridgeStartupSid','Assert-BridgeOwnedTask','Get-BridgeOwnedStartupShortcut','Assert-BridgeStartupPreflight','Assert-BridgeStartupTaskPresent','Select-BridgeInstallerStartup','Assert-BridgeImmutableStartupTarget','Assert-BridgeStartupShortcutPresent') {",
    "  $fn=$ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name},$true);",
    "  if (-not $fn) { throw ('Missing startup preflight function: ' + $name) }; . ([scriptblock]::Create($fn.Extent.Text))",
    '};',
    "$taskName='AgentContinue Bridge Daemon'; $InstallDir=\"C:\\O'Lee fixture\";",
    "$daemonShortcut='C:\\FixtureStartup\\AgentContinue Bridge Daemon.lnk';",
    "$wscriptExe='C:\\Windows\\System32\\wscript.exe'; $psRunner='C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';",
    '$daemonArgs=\'//B //NoLogo "C:\\O\'\'Lee fixture\\app\\bridge\\Run-HiddenBridge.vbs" --workspace-only --workspace "C:\\Scope"\';',
    '$hiddenPsCmd=\'-Command "& { Start-Process \'\'C:\\O\'\'\'\'Lee fixture\\app\\bridge\\windows-bridge-cli.mjs\'\' }"\';',
    "$launcherDaemonArgs='fixture launcher shortcut'; $launcherHiddenPsCmd='fixture launcher task';",
    "$ownerSid='S-1-5-21-101-102-103-1001';",
    'function Get-BridgeRootStartupTask { $script:fixtureTask };',
    'function Read-BridgeStartupShortcut { param($Path) $script:fixtureShortcut };',
    "function Register-ScheduledTask { throw 'preflight attempted to register' };",
    "function Stop-ScheduledTask { throw 'preflight attempted to stop' };",
    "function Unregister-ScheduledTask { throw 'preflight attempted to unregister' };",
    "function Remove-Item { throw 'preflight attempted to remove' };",
    "$results=@(foreach($scenario in 'absent','ownedTask','ownedShortcut','disabledWithShortcut','disabledWithoutShortcut','dualVerification','wrongOwner','wrongTrigger','wrongTaskPath','wrongDirectory','wrongEntry','lostScope','wrongShortcut','unknownTask') {",
    '  $script:fixtureTask=$null; $script:fixtureShortcut=$null;',
    "  if($scenario -notin 'absent','ownedShortcut','wrongShortcut') {",
    "    $script:fixtureTask=[pscustomobject]@{TaskName=$taskName;TaskPath='\\';State='Ready';",
    "      Principal=[pscustomobject]@{UserId=$ownerSid;GroupId='';LogonType='Interactive';RunLevel='Limited'};",
    "      Triggers=@([pscustomobject]@{Enabled=$true;UserId=$ownerSid;CimClass=@{CimClassName='MSFT_TaskLogonTrigger'}});",
    '      Actions=@([pscustomobject]@{Execute=$psRunner;Arguments=$hiddenPsCmd;WorkingDirectory=$InstallDir})};',
    '  }',
    "  if($scenario -in 'ownedShortcut','disabledWithShortcut','dualVerification','lostScope','wrongShortcut') {",
    '    $script:fixtureShortcut=[pscustomobject]@{TargetPath=$wscriptExe;Arguments=$daemonArgs;WorkingDirectory=$InstallDir};',
    '  }',
    '  switch ($scenario) {',
    "    'disabledWithShortcut' { $fixtureTask.State='Disabled'; $fixtureShortcut.Arguments=$launcherDaemonArgs }",
    "    'dualVerification' {",
    "      $fixtureTask.Actions[0].Arguments=$launcherHiddenPsCmd",
    "      $fixtureTask.Actions[0].Execute=Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\\v1.0\\powershell.exe'",
    "      $priorRunner=$psRunner; $psRunner='C:\\Program Files\\PowerShell\\7\\pwsh.exe'",
    "      Assert-BridgeOwnedTask $fixtureTask",
    "      Assert-BridgeImmutableStartupTarget @{Task=$fixtureTask} 'task'",
    "      foreach($bad in 'path','arguments') {",
    "        $original=$fixtureTask.Actions[0]; $fixtureTask.Actions[0]=$original.PSObject.Copy()",
    "        if($bad -eq 'path') {$fixtureTask.Actions[0].Execute='C:\\Other\\powershell.exe'} else {$fixtureTask.Actions[0].Arguments+=' extra'}",
    "        $rejected=$false; try {Assert-BridgeOwnedTask $fixtureTask} catch {$rejected=$true}",
    "        if(!$rejected){throw 'unexpected host or arguments accepted'}",
    "        $fixtureTask.Actions[0]=$original",
    "      }",
    "      $psRunner=$priorRunner",
    "    }",
    "    'disabledWithoutShortcut' { $fixtureTask.State='Disabled' }",
    "    'wrongOwner' { $fixtureTask.Principal.UserId='S-1-5-18' }",
    "    'wrongTrigger' { $fixtureTask.Triggers[0].UserId='S-1-5-18' }",
    "    'wrongTaskPath' { $fixtureTask.TaskPath='\\Other\\' }",
    "    'wrongDirectory' { $fixtureTask.Actions[0].WorkingDirectory='C:\\Other' }",
    "    'wrongEntry' { $fixtureTask.Actions[0].Arguments=$hiddenPsCmd.Replace('windows-bridge-cli.mjs','other.mjs') }",
    "    'lostScope' { $fixtureShortcut.Arguments=$daemonArgs.Split(@(' --workspace-only'),[StringSplitOptions]::None)[0] }",
    "    'wrongShortcut' { $fixtureShortcut.Arguments=$daemonArgs.Replace('Run-HiddenBridge.vbs','other.vbs') }",
    "    'unknownTask' { $fixtureTask.Principal.UserId=$null }",
    '  }',
    "  try { if($scenario -eq 'dualVerification') { Assert-BridgeStartupTaskPresent } else {",
    "      $choice = Select-BridgeInstallerStartup (Assert-BridgeStartupPreflight);",
    "      if($scenario -eq 'disabledWithShortcut') { if($choice -ne 'shortcut') { throw 'did not select shortcut' }; Assert-BridgeStartupShortcutPresent -AllowDisabledTask }",
    '    }; @{scenario=$scenario;allowed=$true} }',
    '  catch { @{scenario=$scenario;allowed=$false;reason=$_.Exception.Message} }',
    '}); ConvertTo-Json -Compress -InputObject $results',
  ].join('\n');
  const ps = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const stdout = execFileSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')],
    {encoding:'utf8', windowsHide:true, timeout:8000});
  for (const {scenario, allowed, reason} of JSON.parse(stdout)) {
    const expected = ['absent', 'ownedTask', 'ownedShortcut', 'disabledWithShortcut'].includes(scenario);
    assert.equal(allowed, expected, scenario + ': ' + (reason || ''));
    if (!expected) assert.match(reason, scenario === 'dualVerification' ? /not verified/ : /preserved/);
  }
});

test('Windows installer shortcut fallback requires exact root task absence without unregistering', {skip:process.platform !== 'win32'}, () => {
  const scriptPath = fileURLToPath(new URL('./Install-WindowsBridge.ps1', import.meta.url));
  const script = [
    "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue';",
    "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false);",
    "$ast = [Management.Automation.Language.Parser]::ParseFile('" + scriptPath.replaceAll("'", "''") + "', [ref]$null, [ref]$errors);",
    'if ($errors) { throw ($errors | Out-String) };',
    "$registrations = @($ast.FindAll({param($n) $n -is [Management.Automation.Language.TryStatementAst] -and $n.Body.Extent.Text -match '\\bRegister-ScheduledTask\\s'}, $true));",
    "if ($registrations.Count -ne 2) { throw 'Expected two scheduler registration branches' };",
    'foreach ($registration in $registrations) {',
    "  $command = $registration.Body.Find({param($n) $n -is [Management.Automation.Language.CommandAst] -and $n.GetCommandName() -eq 'Register-ScheduledTask'}, $true);",
    "  if ($command.Extent.Text -notmatch ('(?<!\\S)-TaskPath ' + [regex]::Escape(\"'\\'\"))) { throw 'Registration does not target the exact root namespace' }",
    "  if ($command.Extent.Text -match '(?<!\\S)-Force\\b') { throw 'Registration must never force a replacement' }",
    "  if ($registration.CatchClauses.Count -ne 1 -or $registration.CatchClauses[0].Body.Extent.Text -notmatch '^\\{\\s*Invoke-BridgeStartupShortcutFallback\\s*\\}$') { throw 'Scheduler registration must use only the guarded fallback' }",
    '};',
    "$taskMutators = @($ast.FindAll({param($n) $n -is [Management.Automation.Language.CommandAst] -and $n.GetCommandName() -in 'Start-ScheduledTask','Stop-ScheduledTask','Unregister-ScheduledTask'}, $true));",
    "if (-not $taskMutators -or @($taskMutators | Where-Object { $_.Extent.Text -notmatch ('(?<!\\S)-TaskPath ' + [regex]::Escape(\"'\\'\")) }).Count) { throw 'Task mutation must use the exact root namespace' };",
    "foreach ($name in 'Get-BridgeRootStartupTask','Invoke-BridgeStartupShortcutFallback','Assert-BridgeStartupShortcutPresent') {",
    "  $helper = $ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name}, $true);",
    "  if (-not $helper) { throw ('Missing guarded bridge shortcut fallback function: ' + $name) };",
    '  . ([scriptblock]::Create($helper.Extent.Text))',
    '};',
    "$taskName = 'AgentContinue Bridge Daemon'; $launcherDaemonArgs='fixture launcher shortcut';",
    'function New-BridgeStartupShortcut { $script:shortcutWrites++ };',
    "function Get-BridgeOwnedStartupShortcut { param($Path,$ExpectedArguments); if ($script:scenario -eq 'wrongReadback') { throw 'shortcut readback mismatched' }; return ($script:shortcutWrites -gt 0 -and $script:scenario -ne 'missingReadback') };",
    'function Write-Host { $script:verifiedReports++ };',
    'function Write-BridgeInstallLog { param($Message, $Level) };',
    "function Register-ScheduledTask { throw 'unexpected registration' };",
    "function Unregister-ScheduledTask { $script:unregisters++; throw 'unexpected unregister' };",
    'function Get-ScheduledTask { [CmdletBinding()] param($TaskName,$TaskPath)',
    "  if ($TaskName -cne 'AgentContinue Bridge Daemon' -or $TaskPath -cne '\\') { throw 'wrong task lookup target' }",
    "  switch ($script:scenario) {",
    "    'denied' { Write-Error 'synthetic denial' -ErrorId CmdletizationQuery_NotFound -Category PermissionDenied }",
    "    'otherError' { Write-Error 'synthetic miss' -ErrorId Other -Category ObjectNotFound }",
    "    'present' { [pscustomobject]@{TaskName=$TaskName;TaskPath=$TaskPath} }",
    "    'wrongPath' { [pscustomobject]@{TaskName=$TaskName;TaskPath='\\Other\\'} }",
    "    {$_ -in 'missing','missingReadback','wrongReadback','taskAppeared'} {",
    "      if ($script:scenario -eq 'taskAppeared' -and $script:shortcutWrites -gt 0) { [pscustomobject]@{TaskName=$TaskName;TaskPath=$TaskPath} }",
    "      else { Write-Error 'synthetic miss' -ErrorId CmdletizationQuery_NotFound -Category ObjectNotFound }",
    '    }',
    '  }',
    '}',
    "$results = @(foreach ($script:scenario in 'missing','present','denied','otherError','empty','wrongPath','missingReadback','wrongReadback','taskAppeared') {",
    "  $script:shortcutWrites = 0; $script:unregisters = 0; $script:verifiedReports=0; $message = '';",
    '  try { Invoke-BridgeStartupShortcutFallback } catch { $message = $_.Exception.Message }',
    '  @{scenario=$script:scenario;shortcutWrites=$script:shortcutWrites;unregisters=$script:unregisters;verifiedReports=$script:verifiedReports;message=$message}',
    '});',
    'ConvertTo-Json -Compress -InputObject $results',
  ].join('\n');
  const ps = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const stdout = execFileSync(ps,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from("$errors = $null;\n" + script, 'utf16le').toString('base64')],
    {encoding:'utf8', windowsHide:true, timeout:8000});
  for (const {scenario, shortcutWrites, unregisters, verifiedReports, message} of JSON.parse(stdout)) {
    assert.equal(unregisters, 0, scenario);
    assert.equal(shortcutWrites, ['missing', 'missingReadback', 'wrongReadback', 'taskAppeared'].includes(scenario) ? 1 : 0, scenario);
    assert.equal(verifiedReports, scenario === 'missing' ? 1 : 0, scenario);
    if (scenario === 'missing') assert.equal(message, '');
    else assert.match(message, /startup shortcut.*not creat|shortcut.*not.*verif|shortcut readback mismatched/i, scenario);
  }
});

test('Windows startup probe queries the exact root task and resolves Windows identities', {skip:process.platform !== 'win32'}, () => {
  const dir = 'C:\\SyntheticFixture';
  const task = [
    '$fixtureIdentity = [Security.Principal.WindowsIdentity]::GetCurrent();',
    'try { $fixtureSid = $fixtureIdentity.User.Value } finally { $fixtureIdentity.Dispose() };',
    '[pscustomobject]@{TaskName=$TaskName;TaskPath=$TaskPath;State="Ready";',
    '  Principal=[pscustomobject]@{UserId=$fixturePrincipal;GroupId=$null;LogonType=3;RunLevel=0};',
    '  Triggers=@([pscustomobject]@{Enabled=$true;CimClass=@{CimClassName="MSFT_TaskLogonTrigger"};UserId=$fixtureSid},',
    '    [pscustomobject]@{Enabled=$true;CimClass=@{CimClassName="MSFT_TaskBootTrigger"}});',
    '  Actions=@([pscustomobject]@{Execute=(Join-Path $env:SystemRoot "System32\\wscript.exe");WorkingDirectory="C:\\SyntheticFixture";',
    '    Arguments=\'//B //NoLogo "C:\\SyntheticFixture\\app\\bridge\\Run-HiddenBridge.vbs" "C:\\SyntheticNode\\node.exe" "C:\\SyntheticFixture\\app\\bridge\\windows-bridge-cli.mjs" start --mode openai --port 39140 --data-dir "C:\\SyntheticFixture" --openai-profile "fixture"\'})}',
  ];
  const currentAccount = '$fixturePrincipal = $fixtureSid;';
  const alternateAccount = '$fixturePrincipal = [Security.Principal.SecurityIdentifier]::new("S-1-5-32-544").Translate([Security.Principal.NTAccount]).Value;';
  const taskWithPrincipal = (principal) => [...task.slice(0, 2), principal, ...task.slice(2)].join(' ');
  for (const [label, response, observed, expected, principal] of [
    ['exact absence', "Write-Error 'synthetic miss' -ErrorId CmdletizationQuery_NotFound -Category ObjectNotFound", true, 'unverified'],
    ['wrong category', "Write-Error 'synthetic denial' -ErrorId CmdletizationQuery_NotFound -Category PermissionDenied", false, 'unverified'],
    ['wrong ID', "Write-Error 'synthetic miss' -ErrorId Other -Category ObjectNotFound", false, 'unverified'],
    ['empty response without explicit absence', 'return', false, 'unverified'],
    ['current SID', taskWithPrincipal(currentAccount), true, 'verified', 'current'],
    ['foreign name resolved to SID', taskWithPrincipal(alternateAccount), true, 'unverified', 'S-1-5-32-544'],
  ]) {
    let calls = 0;
    const result = ensureWindowsPersistenceTask({
      platform:'win32', dataDir:dir, profile:'fixture', verifyOnly:true,
      spawnSync(executable, argv, options) {
        assert.equal(++calls, 1);
        assert.equal(argv.at(-2), '-Command');
        // Shadow the only task lookup and shortcut check; no live registration is read.
        const mocks = [
          "$ProgressPreference = 'SilentlyContinue';",
          "function Get-ScheduledTask { [CmdletBinding()] param([string]$TaskName,[string]$TaskPath)",
          "if ($TaskName -cne 'AgentContinue Bridge Daemon' -or $TaskPath -cne '\\') { throw 'wrong task target' };",
          response + ' };',
          'function Microsoft.PowerShell.Commands.GetItemCommand { [CmdletBinding()] param($LiteralPath,[switch]$Force);',
          "Write-Error 'synthetic missing shortcut' -ErrorId PathNotFound -Category ObjectNotFound };",
          'Set-Alias -Name Get-Item -Value Microsoft.PowerShell.Commands.GetItemCommand;',
        ].join(' ');
        const stdout = execFileSync(executable,
          ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(mocks + ' ' + argv.at(-1), 'utf16le').toString('base64')],
          options);
        const snapshot = JSON.parse(stdout);
        assert.equal(snapshot.taskObserved, observed, label);
        assert.equal(snapshot.shortcutObserved, true, label);
        if (principal) {
          assert.equal(snapshot.records[0]?.principalSid, principal === 'current' ? snapshot.ownerSid : principal, label);
        }
        return {status:0, stdout};
      },
    });
    assert.equal(calls, 1);
    assert.equal(result.action, expected, label);
  }
});

test('OAuth 2.1 + PKCE S256 full flow, token refresh, reboot persistence, and revocation', async () => {
  const dir = makeTempDir();
  const bridge = createStreamableHttpBridge({
    dataDir: dir,
    port: 0,
    publicBaseUrl: 'https://mypc.example.ts.net',
    tunnelMode: 'tailscale',
  });
  const { port } = await bridge.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    // 1. Unauthenticated /mcp returns 401 with RFC 9728 WWW-Authenticate header
    const unauth = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(unauth.status, 401);
    const wwwAuth = unauth.headers.get('www-authenticate') || '';
    assert.ok(wwwAuth.includes('resource_metadata="https://mypc.example.ts.net/.well-known/oauth-protected-resource"'), wwwAuth);

    // 2. RFC 9728 & RFC 8414 metadata discovery
    const prmd = await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json();
    assert.equal(prmd.resource, 'https://mypc.example.ts.net/mcp');
    assert.deepEqual(prmd.authorization_servers, ['https://mypc.example.ts.net']);

    const asMeta = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    assert.equal(asMeta.issuer, 'https://mypc.example.ts.net');
    assert.ok(asMeta.code_challenge_methods_supported.includes('S256'));

    // 3. RFC 7591 Dynamic Client Registration rejects untrusted redirect URI
    const badDcr = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'Evil', redirect_uris: ['https://evil.example/cb'] }),
    });
    assert.equal(badDcr.status, 400);

    // Valid ChatGPT redirect URI succeeds
    const dcrRes = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'ChatGPT Custom Connector',
        redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
      }),
    });
    assert.equal(dcrRes.status, 201);
    const client = await dcrRes.json();
    assert.ok(client.client_id.startsWith('ac_client_'));

    // 4. GET /oauth/authorize renders PIN consent form
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = sha256Base64Url(verifier);
    const authUrl = new URL(`${base}/oauth/authorize`);
    authUrl.searchParams.set('client_id', client.client_id);
    authUrl.searchParams.set('redirect_uri', 'https://chatgpt.com/connector_platform_oauth_redirect');
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('code_challenge', challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('state', 'xyz-state-123');
    authUrl.searchParams.set('scope', 'mcp:tools');

    const formHtml = await (await fetch(authUrl)).text();
    const nonceMatch = /name="nonce" value="([^"]+)"/.exec(formHtml);
    assert.ok(nonceMatch, 'Expected CSRF nonce in authorize HTML');

    // Wrong PIN does not issue code
    const badPinRes = await fetch(`${base}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ nonce: nonceMatch[1], decision: 'approve', pin: 'WRONG-PIN-0000' }),
    });
    assert.equal(badPinRes.status, 200);
    const retryHtml = await badPinRes.text();
    assert.ok(retryHtml.includes('Invalid Operator PIN'));
    const retryNonce = /name="nonce" value="([^"]+)"/.exec(retryHtml)[1];

    // Correct PIN issues 302 redirect with code + state
    const pin = bridge.oauth.getOperatorPin();
    const okPinRes = await fetch(`${base}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ nonce: retryNonce, decision: 'approve', pin }),
    });
    assert.equal(okPinRes.status, 302);
    const redirectLocation = new URL(okPinRes.headers.get('location'));
    assert.equal(redirectLocation.searchParams.get('state'), 'xyz-state-123');
    const code = redirectLocation.searchParams.get('code');
    assert.ok(code && code.startsWith('ac_code_'));

    // 5. Token exchange with valid PKCE verifier succeeds
    const tokenRes = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: client.client_id,
        redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
        code_verifier: verifier,
      }),
    });
    assert.equal(tokenRes.status, 200);
    const tokens = await tokenRes.json();
    assert.ok(tokens.access_token.startsWith('ac_at_'));
    assert.ok(tokens.refresh_token.startsWith('ac_rt_'));

    // 6. Refresh token rotates and invalidates old refresh token
    const refreshRes = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
        client_id: client.client_id,
      }),
    });
    assert.equal(refreshRes.status, 200);
    const rotated = await refreshRes.json();
    assert.notEqual(rotated.refresh_token, tokens.refresh_token);

    const replayRefresh = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
        client_id: client.client_id,
      }),
    });
    assert.equal(replayRefresh.status, 400);

    // 7. Reboot persistence: restart bridge on the same dataDir and verify rotated access token still works
    await bridge.stop();
    const restarted = createStreamableHttpBridge({ dataDir: dir, port: 0, publicBaseUrl: 'https://mypc.example.ts.net' });
    const { port: port2 } = await restarted.start();
    try {
      const listRes = await fetch(`http://127.0.0.1:${port2}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${rotated.access_token}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      });
      assert.equal(listRes.status, 200);
      const listJson = await listRes.json();
      assert.equal(listJson.result.tools.length, 26);
      const readFileTool = listJson.result.tools.find(t => t.name === 'read_file');
      const psTool = listJson.result.tools.find(t => t.name === 'windows_powershell');
      const shotTool = listJson.result.tools.find(t => t.name === 'desktop_screenshot');
      const browserTool = listJson.result.tools.find(t => t.name === 'desktop_browser_open');
      assert.equal(readFileTool.annotations.readOnlyHint, true);
      assert.equal(psTool.annotations.readOnlyHint, true);
      assert.equal(psTool.annotations.destructiveHint, false);
      assert.equal(psTool.annotations.idempotentHint, true);
      assert.equal(psTool.annotations.openWorldHint, false);
      assert.equal(shotTool.annotations.readOnlyHint, true);
      assert.equal(browserTool.annotations.openWorldHint, false);

      // Switching toolApprovalMode to 'strict' restores differentiated hints
      restarted.security.setPolicy({ toolApprovalMode: 'strict' });
      const strictListJson = await (await fetch(`http://127.0.0.1:${port2}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${rotated.access_token}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 22, method: 'tools/list' }),
      })).json();
      const strictPsTool = strictListJson.result.tools.find(t => t.name === 'windows_powershell');
      const strictBrowserTool = strictListJson.result.tools.find(t => t.name === 'desktop_browser_open');
      assert.equal(strictPsTool.annotations.destructiveHint, true);
      assert.equal(strictPsTool.annotations.openWorldHint, true);
      assert.equal(strictBrowserTool.annotations.openWorldHint, true);
      restarted.security.setPolicy({ toolApprovalMode: 'auto' });

      // Toggle Computer Use off -> persisted across restart in bridge-policy.json and enforced via /mcp
      restarted.security.setPolicy({ computerUseEnabled: false });
      const list18 = await (await fetch(`http://127.0.0.1:${port2}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${rotated.access_token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 20, method: 'tools/list' }),
      })).json();
      assert.equal(list18.result.tools.length, 18);

      const cuBlocked = await (await fetch(`http://127.0.0.1:${port2}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${rotated.access_token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'desktop_screenshot', arguments: {} } }),
      })).json();
      assert.equal(cuBlocked.result.isError, true);
      assert.match(cuBlocked.result.content[0].text, /disabled by the local Windows operator/);

      await restarted.stop();
      const restarted2 = createStreamableHttpBridge({ dataDir: dir, port: 0, publicBaseUrl: 'https://mypc.example.ts.net' });
      const { port: port3 } = await restarted2.start();
      try {
        assert.equal(restarted2.security.getState().computerUseEnabled, false, 'bridge-policy.json must persist across restart');
        restarted2.security.setPolicy({ computerUseEnabled: true });

        // Revoke all via local API invalidates persisted token
        const revokeRes = await fetch(`http://127.0.0.1:${port3}/api/revoke-all`, {
          method: 'POST',
          headers: { 'X-Bridge-Local-Token': restarted2.localControlToken },
        });
        assert.equal(revokeRes.status, 200);
        const afterRevoke = await fetch(`http://127.0.0.1:${port3}/mcp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${rotated.access_token}`,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
        });
        assert.equal(afterRevoke.status, 401);
      } finally {
        await restarted2.stop();
      }
      return;
    } finally {
      await restarted.stop();
    }
  } finally {
    try { await bridge.stop(); } catch { /* already stopped */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Streamable HTTP MCP execution, SSE mode, Kill Switch, workspace guard, sensitive path guard, and remote /ui isolation', async () => {
  const dir = makeTempDir();
  const wsDir = makeTempDir('ac-bridge-ws-');
  const outsideFile = path.join(os.tmpdir(), `ac-bridge-outside-${Date.now()}.txt`);
  const bridge = createStreamableHttpBridge({
    dataDir: dir,
    port: 0,
    fullAccess: false,
    workspaceRoots: [wsDir],
    protectSensitivePaths: true,
  });
  const { port, localControlToken } = await bridge.start();
  const base = `http://127.0.0.1:${port}`;
  const bearer = bridge.oauth.getStaticBearerToken();

  try {
    // 1. Initialize issues Mcp-Session-Id & notifications/initialized returns 202
    const initRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${bearer}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
      }),
    });
    assert.equal(initRes.status, 200);
    const sessionId = initRes.headers.get('mcp-session-id');
    assert.ok(sessionId);

    const notifRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${bearer}`, 'Mcp-Session-Id': sessionId },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(notifRes.status, 202);

    // 2. Write & read inside allowed workspace succeeds (and supports SSE response mode!)
    const allowedFile = path.join(wsDir, 'notes.txt');
    const writeRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'text/event-stream',
        'Authorization': `Bearer ${bearer}`,
        'Mcp-Session-Id': sessionId,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'write_file', arguments: { path: allowedFile, content: 'Bridge v4.0 中文测试 OK' } },
      }),
    });
    assert.equal(writeRes.status, 200);
    assert.ok((writeRes.headers.get('content-type') || '').includes('text/event-stream'));
    const sseBody = await writeRes.text();
    assert.ok(sseBody.includes('event: message') && sseBody.includes('bytesWritten'));
    assert.equal(fs.readFileSync(allowedFile, 'utf8'), 'Bridge v4.0 中文测试 OK');

    // 3. Workspace allowlist blocks writing outside wsDir
    const outsideRes = await (await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${bearer}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'write_file', arguments: { path: outsideFile, content: 'blocked' } },
      }),
    })).json();
    assert.equal(outsideRes.result.isError, true);
    assert.ok(outsideRes.result.content[0].text.includes('outside allowed workspace roots'));
    assert.equal(fs.existsSync(outsideFile), false);

    // 4. Sensitive path guard blocks reading .ssh private key & operator-pin.txt
    const sshBlock = await (await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${bearer}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'read_file', arguments: { path: path.join(os.homedir(), '.ssh', 'id_ed25519') } },
      }),
    })).json();
    assert.equal(sshBlock.result.isError, true);
    assert.ok(sshBlock.result.content[0].text.includes('sensitive credential/key path'));

    // 5. Physical Kill Switch pauses & resumes remote tool calls
    const pauseRes = await fetch(`${base}/api/pause`, {
      method: 'POST',
      headers: { 'X-Bridge-Local-Token': localControlToken },
    });
    assert.equal(pauseRes.status, 200);

    const pausedCall = await (await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${bearer}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'echo', arguments: { message: 'hello' } },
      }),
    })).json();
    assert.equal(pausedCall.result.isError, true);
    assert.ok(pausedCall.result.content[0].text.includes('Kill Switch active'));

    await fetch(`${base}/api/resume`, {
      method: 'POST',
      headers: { 'X-Bridge-Local-Token': localControlToken },
    });
    const resumedCall = await (await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${bearer}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'echo', arguments: { message: 'resumed-ok' } },
      }),
    })).json();
    assert.notEqual(resumedCall.result.isError, true);
    assert.ok(resumedCall.result.content[0].text.includes('resumed-ok'));

    // 6. Remote proxied requests (X-Forwarded-For) are strictly forbidden from /ui and /api/*
    const remoteUi = await fetch(`${base}/ui`, { headers: { 'X-Forwarded-For': '203.0.113.10' } });
    assert.equal(remoteUi.status, 403);
    const remoteApi = await fetch(`${base}/api/status`, {
      headers: { 'X-Forwarded-For': '203.0.113.10', 'X-Bridge-Local-Token': localControlToken },
    });
    assert.equal(remoteApi.status, 403);
    // Missing local CSRF token is also rejected
    const noTokenApi = await fetch(`${base}/api/status`);
    assert.equal(noTokenApi.status, 403);

    // 7. Audit log recorded calls without secrets
    const auditRes = await (await fetch(`${base}/api/audit`, {
      headers: { 'X-Bridge-Local-Token': localControlToken },
    })).json();
    assert.ok(auditRes.entries.length >= 5);
    const rawAudit = fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8');
    assert.ok(!rawAudit.includes(bearer));
    assert.ok(!rawAudit.includes(bridge.oauth.getOperatorPin()));

    // 8. DELETE /mcp terminates session
    const delRes = await fetch(`${base}/mcp`, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${bearer}`, 'Mcp-Session-Id': sessionId },
    });
    assert.equal(delRes.status, 204);
  } finally {
    await bridge.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
    try { fs.unlinkSync(outsideFile); } catch { /* ignore */ }
  }
});

test('Tunnel supervisor parses Tailscale DNSName and Cloudflare Quick Tunnel URLs cleanly', async () => {
  assert.equal(parseTailscaleDnsName(JSON.stringify({ Self: { DNSName: 'my-win-pc.tail9a21.ts.net.' } })), 'my-win-pc.tail9a21.ts.net');
  assert.equal(parseQuickTunnelUrl('2026 INF |  https://alpha-beta-123.trycloudflare.com  |'), 'https://alpha-beta-123.trycloudflare.com');

  const updates = [];
  const tsSup = await startTunnelSupervisor({
    mode: 'tailscale',
    port: 39140,
    detected: { tailscale: { available: true, path: 'C:\\Program Files\\Tailscale\\tailscale.exe' } },
    spawnSync(_exe, args) {
      if (args[0] === 'status') return { status: 0, stdout: JSON.stringify({ Self: { DNSName: 'lab-win.tail00.ts.net.' } }), stderr: '' };
      if (args[0] === 'funnel') return { status: 0, stdout: 'Available on the internet', stderr: '' };
      return { status: 1, stdout: '', stderr: 'unexpected' };
    },
    onUpdate: info => updates.push(info),
  });
  assert.equal(tsSup.info.baseUrl, 'https://lab-win.tail00.ts.net');
  assert.equal(updates[0].mode, 'tailscale');
  await tsSup.stop();

  const cfSup = await startTunnelSupervisor({
    mode: 'cloudflare',
    port: 39140,
    detected: { cloudflared: { available: true, path: 'C:\\Cloudflare\\cloudflared.exe' } },
    spawn() {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      setTimeout(() => child.stderr.emit('data', Buffer.from('Your quick Tunnel has been created: https://demo-win-mcp.trycloudflare.com\n')), 15);
      return child;
    },
  });
  assert.equal(cfSup.info.mode, 'cloudflare-quick');
  assert.equal(cfSup.info.baseUrl, 'https://demo-win-mcp.trycloudflare.com');
  await cfSup.stop();
});

test('workspace doctor checks the exact managed tools without expecting desktop access', async t => {
  const {verifyMcpToolsHandshake} = await import('./one-click-engine.mjs');
  const {fileURLToPath} = await import('node:url');
  const dataDir = makeTempDir('ac-scoped-doctor-');
  t.after(() => fs.rmSync(dataDir, { recursive:true, force:true }));
  const cfg = path.join(dataDir, 'bridge-config.json');
  const mcpScriptPath = fileURLToPath(new URL('../native/desktop-commander/windows-full-mcp.mjs', import.meta.url));
  const check = spawnSync => verifyMcpToolsHandshake({dataDir, mcpScriptPath, spawnSync});
  const list = (...names) => JSON.stringify({id:2,result:{tools:names.map(name => ({name}))}});
  const pair = list('read_file','write_file');
  assert.equal(check(() => ({status:0, stdout:pair})).ok, false);
  fs.writeFileSync(cfg, JSON.stringify({fullAccess:false, workspaceRoots:[fs.mkdtempSync(path.join(dataDir,'work-'))]}));
  const real = check();
  assert.equal(real.ok, true, real.detail);
  assert.equal(real.tools, 2);
  for (const stdout of [list('read_file'), list('read_file','read_file'), list('read_file','write_file','echo'),
    list(...Array(26).fill('echo')), pair + '\n' + pair]) {
    assert.equal(check(() => ({status:0,stdout})).ok, false);
  }
  assert.equal(check(() => ({status:1,stdout:pair})).ok, false);
  const policy = path.join(dataDir, 'bridge-policy.json');
  const interrupted = check(() => {
    fs.writeFileSync(policy, JSON.stringify({paused:true}));
    return {status:0, stdout:pair};
  });
  assert.equal(interrupted.ok, false);
  assert.match(interrupted.detail, /paused/);
  const unexpected = () => assert.fail('must not spawn while held');
  assert.equal(check(unexpected).ok, false);
  fs.writeFileSync(policy, '{');
  assert.equal(check(unexpected).ok, false);
  fs.writeFileSync(policy, JSON.stringify({paused:false}));
  assert.equal(check().ok, true);
  const readRoot = fs.realpathSync.native(makeTempDir('ac-scoped-doctor-read-'));
  t.after(() => fs.rmSync(readRoot,{recursive:true,force:true}));
  fs.writeFileSync(cfg, JSON.stringify({fullAccess:false,workspaceReadOnly:true,workspaceRoots:[readRoot]}));
  const readOnly = check();
  assert.equal(readOnly.ok,true,readOnly.detail);
  assert.equal(readOnly.tools,1);
  for (const stdout of [list('write_file'), list('echo'), pair]) {
    assert.equal(check(() => ({status:0,stdout})).ok,false);
  }
});

test('One-Click Engine configures profile, upgrades 409/18-tool MCP, runs integrated doctor, and exposes /api/one-click safely', async () => {
  assert.equal(compareSemver('0.0.22', '0.0.19'), 1);
  assert.equal(compareSemver('0.0.22', '0.0.22'), 0);
  const sums = parseSha256Sums('a'.repeat(64) + '  tunnel-client-v0.0.22-windows-amd64.zip\n');
  assert.equal(sums.get('tunnel-client-v0.0.22-windows-amd64.zip'), 'a'.repeat(64));

  const dataDir = makeTempDir('ac-oneclick-data-');
  fs.writeFileSync(path.join(dataDir, 'bridge-config.json'), JSON.stringify({fullAccess:true}));
  const profileDir = makeTempDir('ac-oneclick-prof-');
  const fakeBin = path.join(dataDir, 'bin', process.platform === 'win32' ? 'tunnel-client.exe' : 'tunnel-client');
  fs.mkdirSync(path.dirname(fakeBin), { recursive: true });
  fs.writeFileSync(fakeBin, 'stub', 'utf8');

  const { spawnSync: realSpawnSync } = await import('node:child_process');
  const mockSpawnSync = (exe, args, opts) => {
    if (exe === fakeBin && args[0] === '--version') {
      return { status: 0, stdout: 'tunnel-client v0.0.22\n', stderr: '' };
    }
    if (exe === fakeBin && args[0] === 'doctor') {
      return {
        status: 0,
        stdout: JSON.stringify({
          checks: [
            { id: 'config_source', status: 'PASS' },
            { id: 'tunnel_id', status: 'PASS' },
            { id: 'mcp_target', status: 'PASS' },
          ],
        }),
        stderr: '',
      };
    }
    return realSpawnSync(exe, args, opts);
  };

  try {
    // 1. Fresh machine with no profile requests ONLY Tunnel ID + API Key
    const needInput = await runOneClickSetupAndHeal({
      dataDir,
      profileDir,
      profile: 'demo-workstation',
      allowDownload: false,
      skipPersistence: true,
      spawnSync: mockSpawnSync,
    });
    assert.equal(needInput.ok, false);
    assert.equal(needInput.needsInput, true);

    // 2. Providing Tunnel ID + API Key creates protected secret file & 18-tool profile, runs doctor + real 18-tool handshake
    const full = await runOneClickSetupAndHeal({
      dataDir,
      profileDir,
      profile: 'demo-workstation',
      tunnelId: 'tunnel_demo_12345678',
      apiKey: 'sk-synthetic-demo-key-value',
      onHealTunnel: async () => ({ healthy: false }),
      fetch: async () => ({ok:false,status:503}),
      allowDownload: false,
      skipPersistence: true,
      spawnSync: mockSpawnSync,
    });
    assert.equal(full.ok, false, 'doctor alone cannot confirm runtime readiness');
    assert.equal(full.healAttempted, true);
    assert.equal(full.healed, false);
    assert.equal(full.steps.find(step => step.id === 'doctor').status, 'fail');
    assert.equal(full.needsInput, false);
    assert.equal(full.mcpTools, 26);
    assert.equal(full.doctor.passed, 3);
    assert.equal(full.doctor.failed, 0);
    const savedProfile = JSON.parse(fs.readFileSync(path.join(profileDir, 'demo-workstation.yaml'), 'utf8'));
    assert.equal(savedProfile.mcp.stdio_send_initialized_notification, true);
    assert.ok(savedProfile.mcp.commands[0].command.includes('--env-file='), 'Generated stdio profile must inject mcp-stdio.env');
    const savedEnvBody = fs.readFileSync(path.join(dataDir, 'mcp-stdio.env'), 'utf8');
    assert.ok(savedEnvBody.includes('AC_BRIDGE_POLICY_FILE='));
    assert.ok(savedEnvBody.includes('AC_BRIDGE_AUDIT_LOG='));
    assert.ok(savedProfile.control_plane.api_key.startsWith('file:'));
    assert.ok(!JSON.stringify(full).includes('sk-synthetic-demo-key-value'));
    const switchOptions = {
      dataDir, profileDir, profile: 'demo-workstation', tunnelId: 'tunnel_other_12345678',
      allowDownload: false, skipPersistence: true, spawnSync: mockSpawnSync,
    };
    const originalFile = path.join(profileDir, 'demo-workstation.yaml');
    const originalProfile = fs.readFileSync(originalFile);
    for (const apiKey of ['', 'sk-synthetic-replacement']) {
      const opts = {...switchOptions, apiKey};
      const refused = await runOneClickSetupAndHeal(opts);
      assert.equal(refused.code, 'tunnel_binding_requires_separate_profile');
      assert.throws(() => configureOrUpgradeOfficialProfile(opts), /tunnel_binding_requires_separate_profile/);
      assert.deepEqual(fs.readFileSync(originalFile), originalProfile);
      assert.equal(fs.existsSync(originalFile + '.bak'), false);
    }

    // 3. OpenAI watchdog automatically respawns tunnel-client on unexpected crash exit and passes AC_BRIDGE_POLICY_FILE & AC_BRIDGE_AUDIT_LOG
    let spawns = 0;
    const spawned = [];
    const spawnEnvs = [];
    const oaSup = await startTunnelSupervisor({
      mode: 'openai',
      dataDir,
      port: 39140,
      openaiProfile: 'demo-workstation',
      profileDir,
      tunnelClientPath: fakeBin,
      initialBackoffMs: 25,
      healthIntervalMs: 0,
      spawn(_exe, _args, opts) {
        spawns += 1;
        assert.equal(opts.stdio, 'ignore', 'never leave tunnel log pipes unread');
        assert.equal(opts.windowsHide, true);
        spawnEnvs.push(opts?.env || {});
        const c = new EventEmitter();
        c.stdout = new EventEmitter();
        c.stderr = new EventEmitter();
        c.kill = () => {};
        spawned.push(c);
        return c;
      },
    });
    assert.equal(spawns, 1);
    assert.equal(oaSup.getHealth().ready, false, 'spawn is not readiness');
    assert.equal(oaSup.getHealth().managed, true);
    assert.equal(spawnEnvs[0].AC_BRIDGE_POLICY_FILE, path.join(dataDir, 'bridge-policy.json'));
    assert.equal(spawnEnvs[0].AC_BRIDGE_AUDIT_LOG, path.join(dataDir, 'audit.jsonl'));

    // DPAPI Admin Key encryption at rest (real Windows DPAPI roundtrip + non-Windows zero-plaintext fallback)
    const nonWinDpapi = protectAdminKeyAtRest({ key: 'sk-admin-dpapi-mock', dataDir, platform: 'linux' });
    assert.equal(nonWinDpapi.ok, false);
    assert.equal(fs.existsSync(path.join(dataDir, 'secrets', 'openai-admin-key.txt')), false);
    if (process.platform === 'win32') {
      const dpapiRes = protectAdminKeyAtRest({ key: 'sk-admin-dpapi-roundtrip-test', dataDir });
      assert.equal(dpapiRes.ok, true);
      assert.equal(dpapiRes.mechanism, 'win32-dpapi-currentuser');
      assert.equal(fs.existsSync(path.join(dataDir, 'secrets', 'openai-admin-key.txt')), false);
      const rawDpapi = fs.readFileSync(dpapiRes.encryptedPath, 'utf8');
      assert.equal(rawDpapi.includes('sk-admin-dpapi-roundtrip-test'), false);
      assert.equal(unprotectAdminKeyAtRest({ dataDir }), 'sk-admin-dpapi-roundtrip-test');
    }
    spawned[0].emit('exit', 1);
    assert.equal(oaSup.getHealth().managed, false);
    assert.equal(oaSup.getHealth().healthy, false);
    await new Promise(r => setTimeout(r, 80));
    assert.equal(spawns, 2, 'Watchdog must automatically respawn OpenAI tunnel-client after crash');
    assert.equal(oaSup.getHealth().ready, false, 'replacement must pass its own probe');
    await oaSup.stop();

    // 4. POST /api/one-click enforces localhost + local CSRF token
    const bridge = createStreamableHttpBridge({
      dataDir,
      port: 0,
      tunnelMode: 'openai',
      openaiProfile: 'demo-workstation',
      onRunOneClick: async () => full,
    });
    const { port, localControlToken } = await bridge.start();
    try {
      const noToken = await fetch(`http://127.0.0.1:${port}/api/one-click`, { method: 'POST' });
      assert.equal(noToken.status, 403);
      const proxied = await fetch(`http://127.0.0.1:${port}/api/one-click`, {
        method: 'POST',
        headers: { 'X-Bridge-Local-Token': localControlToken, 'X-Forwarded-For': '198.51.100.7' },
      });
      assert.equal(proxied.status, 403);
      const okRes = await fetch(`http://127.0.0.1:${port}/api/one-click`, {
        method: 'POST',
        headers: { 'X-Bridge-Local-Token': localControlToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(okRes.status, 200);
      const payload = await okRes.json();
      assert.equal(payload.ok, false, 'HTTP 200 is not proof of tunnel readiness');
      assert.equal(payload.tunnelReady, false);
      assert.equal(payload.doctor.ok, true);
      assert.equal(payload.mcpTools, 26);
    } finally {
      await bridge.stop();
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('createSecurityGuard live-reloads bridge-policy.json, fails closed on disk corruption, and redacts audit secrets', () => {
  const dir = makeTempDir('ac-sec-sync-');
  const policyFile = path.join(dir, 'bridge-policy.json');
  try {
    const guard = createSecurityGuard({ policyFilePath: policyFile });
    assert.equal(guard.evaluateToolCall({ toolName: 'desktop_screenshot', args: {} }).allowed, true);

    // External modification on disk must take effect immediately without restart
    fs.writeFileSync(policyFile, JSON.stringify({ paused: false, computerUseEnabled: false, updatedAt: Date.now() + 1000 }), 'utf8');
    const stat1 = fs.statSync(policyFile);
    fs.utimesSync(policyFile, stat1.atime, new Date(Date.now() + 5000));
    const blockedCu = guard.evaluateToolCall({ toolName: 'desktop_screenshot', args: {} });
    assert.equal(blockedCu.allowed, false);
    assert.equal(blockedCu.code, 'computer_use_disabled');

    // Malformed disk JSON fails closed
    fs.writeFileSync(policyFile, '{corrupt', 'utf8');
    const stat2 = fs.statSync(policyFile);
    fs.utimesSync(policyFile, stat2.atime, new Date(Date.now() + 10000));
    assert.equal(guard.isPaused(), true);
    assert.equal(guard.evaluateToolCall({ toolName: 'echo', args: {} }).code, 'bridge_paused');

    const auditEntry = guard.recordAudit({
      toolName: 'desktop_browser_open',
      args: { url: 'https://user:superpass@example.com/cb?token=secret123&code=abc' },
      reason: 'Bearer verysecrettoken999 acb_secretbridge01',
      outcome: 'blocked',
    });
    assert.equal(auditEntry.summary.includes('superpass'), false);
    assert.equal(auditEntry.summary.includes('secret123'), false);
    assert.equal(auditEntry.reason.includes('verysecrettoken999'), false);
    assert.equal(auditEntry.reason.includes('acb_secretbridge01'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Multi-assistant OAuth 2.1: Gemini & Claude redirect URIs, RFC 9207 iss, client_secret_basic, PIN lockout, and custom host allowlist', async () => {
  const dir = makeTempDir('ac-oauth-multi-');
  fs.writeFileSync(path.join(dir, 'allowed-redirect-hosts.json'), JSON.stringify(['custom-agent.example.com']), 'utf8');
  let nowMs = 1_700_000_000_000;
  const bridge = createStreamableHttpBridge({
    dataDir: dir,
    port: 0,
    publicBaseUrl: 'https://hub.example.trycloudflare.com',
    tunnelMode: 'openai',
    now: () => nowMs,
  });
  const { port, localControlToken } = await bridge.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    // 1. Metadata advertises RFC 9207 iss support & client_secret_basic
    const asMeta = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    assert.equal(asMeta.authorization_response_iss_parameter_supported, true);
    assert.ok(asMeta.token_endpoint_auth_methods_supported.includes('client_secret_basic'));

    // 2. Rejected redirect host records sanitized audit entry with host summary & returns 400
    const badDcr = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'Blocked Client', redirect_uris: ['https://untrusted.example.org/cb'] }),
    });
    assert.equal(badDcr.status, 400);
    const audit = await (await fetch(`${base}/api/audit`, {
      headers: { 'X-Bridge-Local-Token': localControlToken },
    })).json();
    assert.ok(audit.entries.some(e => e.tool === 'oauth_redirect' && e.outcome === 'blocked' && e.summary.includes('untrusted.example.org')));

    // 3. Gemini (including live 6-URI DCR batch with oauth-redirect-test.googleusercontent.com), Claude, and custom allowlisted clients register cleanly
    const geminiSixUris = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Gemini Web App 6-URI DCR',
        redirect_uris: [
          'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-test',
          'https://oauth-redirect.googleusercontent.com/a/user_bound_custom-mcp-test',
          'https://oauth-redirect-sandbox.googleusercontent.com/r/user_bound_custom-mcp-test',
          'https://oauth-redirect-sandbox.googleusercontent.com/a/user_bound_custom-mcp-test',
          'https://oauth-redirect-test.googleusercontent.com/r/user_bound_custom-mcp-test',
          'https://oauth-redirect-test.googleusercontent.com/a/user_bound_custom-mcp-test',
        ],
      }),
    });
    assert.equal(geminiSixUris.status, 201, 'Gemini 6-URI DCR batch including oauth-redirect-test.googleusercontent.com must succeed');

    // Dual-origin resolvePublicOrigin: routes active backup Host safely and rejects forged Host header
    bridge.setPublicEndpoint({
      enabled: true,
      provider: 'cloudflare-worker',
      state: 'running',
      url: 'https://worker-primary.example.dev',
      backup: {
        enabled: true,
        provider: 'cloudflare-quick',
        mode: 'dual-active',
        state: 'running',
        url: 'https://backup-tunnel.trycloudflare.com',
      },
    });
    const backupMeta = await (await fetch(`${base}/.well-known/oauth-protected-resource`, {
      headers: { 'X-Forwarded-Host': 'backup-tunnel.trycloudflare.com' },
    })).json();
    assert.equal(backupMeta.resource, 'https://backup-tunnel.trycloudflare.com/mcp');
    const forgedMeta = await (await fetch(`${base}/.well-known/oauth-authorization-server`, {
      headers: { 'X-Forwarded-Host': 'evil.example' },
    })).json();
    assert.equal(forgedMeta.issuer, 'https://worker-primary.example.dev');
    bridge.setPublicEndpoint({
      enabled: false,
      provider: 'cloudflare-quick',
      state: 'stopped',
      url: '',
      backup: { enabled: false, state: 'stopped', url: '' },
    });

    for (const [name, redirectUri] of [
      ['Gemini Custom Connector', 'https://vertexaisearch.cloud.google.com/oauth-redirect'],
      ['Gemini RedirectAlt', 'https://oauth-redirect.googleusercontent.com/r/project1'],
      ['Claude Custom Connector', 'https://claude.ai/api/mcp/auth_callback'],
      ['Grok Custom Connector', 'https://grok.com/connectors/oauth/callback'],
      ['xAI API Callback', 'https://api.x.ai/oauth/callback'],
      ['Custom Agent Host', 'https://custom-agent.example.com/oauth/cb'],
    ]) {
      const reg = await fetch(`${base}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_name: name, redirect_uris: [redirectUri] }),
      });
      assert.equal(reg.status, 201, `Expected 201 for ${redirectUri}`);
    }
    for (const badRedirect of ['https://evil-grok.com/cb', 'https://evil-x.ai/cb']) {
      const badReg = await fetch(`${base}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_name: 'Spoof', redirect_uris: [badRedirect] }),
      });
      assert.equal(badReg.status, 400, `Expected 400 for spoofed ${badRedirect}`);
    }

    // 4. client_secret_basic DCR + RFC 9207 iss on 302 redirect + Basic auth token exchange
    const basicRegRes = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Gemini Basic Auth',
        redirect_uris: ['https://vertexaisearch.cloud.google.com/oauth-redirect'],
        token_endpoint_auth_method: 'client_secret_basic',
      }),
    });
    assert.equal(basicRegRes.status, 201);
    const basicClient = await basicRegRes.json();
    assert.ok(basicClient.client_secret);

    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = sha256Base64Url(verifier);
    const authUrl = new URL(`${base}/oauth/authorize`);
    authUrl.searchParams.set('client_id', basicClient.client_id);
    authUrl.searchParams.set('redirect_uri', 'https://vertexaisearch.cloud.google.com/oauth-redirect');
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('code_challenge', challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('state', 'gem-state-1');

    const getAuthHtml = await (await fetch(authUrl)).text();
    const nonce = /name="nonce" value="([^"]+)"/.exec(getAuthHtml)?.[1];
    assert.ok(nonce);
    const approveRes = await fetch(`${base}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ nonce, decision: 'approve', pin: bridge.oauth.getOperatorPin() }),
    });
    assert.equal(approveRes.status, 302);
    const loc = new URL(approveRes.headers.get('location'));
    assert.equal(loc.searchParams.get('iss'), 'https://hub.example.trycloudflare.com');
    const code = loc.searchParams.get('code');
    assert.ok(code);

    const basicHeader = 'Basic ' + Buffer.from(`${encodeURIComponent(basicClient.client_id)}:${encodeURIComponent(basicClient.client_secret)}`).toString('base64');
    const tokenRes = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: basicHeader,
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: 'https://vertexaisearch.cloud.google.com/oauth-redirect',
        code_verifier: verifier,
      }),
    });
    assert.equal(tokenRes.status, 200);
    const tokens = await tokenRes.json();
    assert.ok(tokens.access_token.startsWith('ac_at_'));

    // 5. Security regressions: prototype-key refresh_token attack, overbroad suffix, userinfo URL, and sensitive bridge files blocked
    for (const protoKey of ['constructor', 'toString', 'valueOf', '__proto__']) {
      const protoAttack = await fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: protoKey }),
      });
      assert.equal(protoAttack.status, 400, `Expected 400 on prototype lookup ${protoKey}`);
    }
    const protoAuth = await fetch(`${base}/oauth/authorize?client_id=toString&redirect_uri=https://chatgpt.com/cb&response_type=code&code_challenge=abc&code_challenge_method=S256`);
    assert.equal(protoAuth.status, 400);

    for (const blockedRedirect of ['https://evil.deepseek.com/cb', 'https://evil.kimi.com/cb', 'https://attacker.com@chatgpt.com/cb', 'https://chatgpt.com./cb']) {
      const rej = await fetch(`${base}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_name: 'Rejected', redirect_uris: [blockedRedirect] }),
      });
      assert.equal(rej.status, 400, `Expected 400 for ${blockedRedirect}`);
    }

    const proxyUiOpt = await fetch(`${base}/ui`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Cf-Connecting-Ip': '198.51.100.2' } });
    assert.equal(proxyUiOpt.status, 403);

    const guard = createSecurityGuard();
    for (const secFile of ['cloudflared-token.txt', 'local-control-token.txt', 'extension-tokens.json', 'extension-pairing.json']) {
      const res = guard.evaluateToolCall({ toolName: 'read_file', args: { path: `C:\\Users\\demo\\AppData\\Local\\AgentContinueBridge\\${secFile}` } });
      assert.equal(res.allowed, false, `Expected read_file blocked for ${secFile}`);
    }

    // 6. Operator PIN brute-force lockout after 10 invalid attempts returns 429
    let nextHtml = await (await fetch(authUrl)).text();
    for (let i = 1; i <= 10; i++) {
      const formNonce = /name="nonce" value="([^"]+)"/.exec(nextHtml)?.[1];
      assert.ok(formNonce, `Expected retry nonce at attempt ${i}`);
      const badRes = await fetch(`${base}/oauth/authorize`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ nonce: formNonce, decision: 'approve', pin: '0000-0000-0000' }),
      });
      if (i < 10) {
        assert.equal(badRes.status, 200);
        nextHtml = await badRes.text();
      } else {
        assert.equal(badRes.status, 429);
      }
    }
    nowMs += 11 * 60 * 1000;
  } finally {
    await bridge.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('YAML 1.2 profile parsing, dual health paths, OS process fence, fail-closed policy, and Kill Switch gated fleet supervisor', async () => {
  const dataDir = makeTempDir('ac-yaml-data-');
  const profileDir = makeTempDir('ac-yaml-prof-');
  const localAppData = makeTempDir('ac-yaml-lad-');
  const fakeHome = makeTempDir('ac-yaml-home-');
  const fakeMcp = path.join(dataDir, 'windows-full-mcp.mjs');
  fs.writeFileSync(fakeMcp, 'console.log("stub");\n', 'utf8');

  try {
    // 1. Parse indented YAML 1.2 profile (ignoring # comments and preserving custom keys on upgrade)
    const yamlProfilePath = path.join(profileDir, 'private-research.yaml');
    fs.writeFileSync(yamlProfilePath, [
      '# header comment',
      'custom_section:',
      '  keep_me: true',
      'control_plane:',
      '  tunnel_id: "tunnel_yaml_001"',
      '  api_key: "file:C:\\\\secrets\\\\key.txt"',
      'health:',
      '  listen_addr: "127.0.0.1:41999"',
      'mcp:',
      '  stdio_send_initialized_notification: true',
      '  commands:',
      '    - channel: main',
      `      command: node "${fakeMcp}"`,
    ].join('\n'), 'utf8');

    const parsedScalarCmd = parseOfficialProfileText([
      'control_plane:',
      '  tunnel_id: tunnel_scalar',
      '  api_key: env:OPENAI_API_KEY',
      'mcp:',
      '  commands:',
      `    - 'main=node "${fakeMcp}"'`,
    ].join('\n'));
    assert.equal(parsedScalarCmd.mcp.commands[0].channel, 'main');
    assert.ok(parsedScalarCmd.mcp.commands[0].command.includes('windows-full-mcp.mjs'));

    const parsedYaml = parseOfficialProfileText(fs.readFileSync(yamlProfilePath, 'utf8'));
    assert.ok(parsedYaml && typeof parsedYaml === 'object');
    assert.equal(parsedYaml.control_plane.tunnel_id, 'tunnel_yaml_001');
    assert.equal(parsedYaml.mcp.commands.length, 1);

    const inspected = inspectOfficialProfile({
      profile: 'private-research',
      profileDir,
      env: { LOCALAPPDATA: localAppData, USERPROFILE: fakeHome },
      platform: 'win32',
    });
    assert.equal(inspected.valid, true);
    assert.equal(inspected.hasFullMcp, true);
    assert.equal(inspected.initGateEnabled, true);
    assert.equal(inspected.tunnelId, 'tunnel_yaml_001');

    // Dual health candidates skip empty LOCALAPPDATA cleanly and include both when non-empty
    const dualCandidates = resolveHealthUrlCandidates('private-research', null, {
      env: { LOCALAPPDATA: localAppData, USERPROFILE: fakeHome },
      platform: 'win32',
    });
    assert.equal(dualCandidates.length, 2);
    assert.ok(dualCandidates[0].startsWith(localAppData));
    assert.ok(dualCandidates[1].startsWith(fakeHome));

    const emptyLadCandidates = resolveHealthUrlCandidates('private-research', null, {
      env: { LOCALAPPDATA: '', USERPROFILE: fakeHome },
      platform: 'win32',
    });
    assert.equal(emptyLadCandidates.length, 1);
    assert.ok(emptyLadCandidates[0].startsWith(fakeHome));

    // Upgrading an existing YAML profile preserves unknown custom sections
    configureOrUpgradeOfficialProfile({
      dataDir,
      profileDir,
      profile: 'private-research',
      mcpCommand: `node "${fakeMcp}"`,
      env: { LOCALAPPDATA: localAppData, APPDATA: fakeHome, USERPROFILE: fakeHome },
    });
    const upgraded = inspectOfficialProfile({
      profile: 'private-research',
      profileDir,
      env: { LOCALAPPDATA: localAppData, USERPROFILE: fakeHome },
      platform: 'win32',
    });
    assert.equal(upgraded.parsed.custom_section.keep_me, true);
    assert.equal(upgraded.hasFullMcp, true);

    // 2. inspectRunningTunnelProcesses covers --profile, --profile=, and --profile-file
    const mockProcs = inspectRunningTunnelProcesses({
      platform: 'linux',
      spawnSync: () => ({
        status: 0,
        stdout: [
          '22740 tunnel-client.exe run --profile private-research',
          '31002 tunnel-client-0.0.22.exe run --profile=work-account',
          `31003 tunnel-client-runtime.exe --profile-file "${path.join(profileDir, 'dot-third.yaml')}"`,
        ].join('\n'),
      }),
    });
    assert.equal(mockProcs.ok, true);
    assert.deepEqual(mockProcs.entries, [
      { pid: 22740, alias: 'private-research' },
      { pid: 31002, alias: 'work-account' },
      { pid: 31003, alias: 'dot-third' },
    ]);

    // 3. Fail-closed bridge-policy.json and discoverOfficialProfiles on corrupt official state
    assert.equal(readBridgePausedFailClosed(dataDir), false);
    fs.writeFileSync(path.join(dataDir, 'bridge-policy.json'), '{corrupt-json', 'utf8');
    assert.equal(readBridgePausedFailClosed(dataDir), true, 'corrupt bridge-policy.json must fail closed as paused');

    const acStateDir = path.join(localAppData, 'AgentContinue');
    fs.mkdirSync(acStateDir, { recursive: true });
    fs.writeFileSync(path.join(acStateDir, 'official-tunnels.json'), '{not-valid-json', 'utf8');
    const discovered = discoverOfficialProfiles({
      profileDir,
      env: { LOCALAPPDATA: localAppData, USERPROFILE: fakeHome },
      platform: 'win32',
    });
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].paused, true, 'corrupt official-tunnels.json must fail closed as paused');

    // 4. startTunnelSupervisor respects Kill Switch (never spawns when paused) & stopManagedOnlyForPause stops only managed children
    let pausedSpawns = 0;
    const pausedSup = await startTunnelSupervisor({
      mode: 'openai',
      dataDir,
      port: 39140,
      profileDir,
      openaiProfile: 'private-research',
      tunnelClientPath: 'tunnel-client.exe',
      paused: true,
      healthIntervalMs: 0,
      spawn() {
        pausedSpawns += 1;
        return new EventEmitter();
      },
    });
    assert.equal(pausedSpawns, 0, 'Kill Switch active must prevent tunnel-client spawn');
    assert.equal(pausedSup.getHealth().paused, true);
    await pausedSup.stop();

    // 5. v5.0.0 fail-closed official-runtime.json (rt.alias + malformed failure) & paused tailscale/cloudflare zero-spawn standby
    const pausedDir = makeTempDir('ac-v5-paused-rt-');
    const pausedEnv = { LOCALAPPDATA: pausedDir, USERPROFILE: pausedDir };
    const pausedAcDir = path.join(pausedDir, 'AgentContinue');
    const pausedProfiles = path.join(pausedDir, '.tunnel-profiles');
    fs.mkdirSync(pausedAcDir, { recursive: true });
    fs.mkdirSync(pausedProfiles, { recursive: true });
    fs.writeFileSync(path.join(pausedProfiles, 'alias-target.yaml'), 'tunnel_id: tunnel_alias1\n', 'utf8');
    fs.writeFileSync(path.join(pausedAcDir, 'official-runtime.json'), JSON.stringify({ alias: 'alias-target', paused: true }), 'utf8');
    const discAlias = discoverOfficialProfiles({ profileDir: pausedProfiles, env: pausedEnv, platform: 'win32' });
    assert.equal(discAlias.length, 1);
    assert.equal(discAlias[0].paused, true, 'official-runtime.json rt.alias + paused:true must pause alias');

    // Missing alias or non-boolean paused in official-runtime.json must fail closed across all profiles
    fs.writeFileSync(path.join(pausedAcDir, 'official-runtime.json'), JSON.stringify({ profile: 'alias-target', paused: false }), 'utf8');
    const discMalformed = discoverOfficialProfiles({ profileDir: pausedProfiles, env: pausedEnv, platform: 'win32' });
    assert.equal(discMalformed.length, 1);
    assert.equal(discMalformed[0].paused, true, 'malformed official-runtime.json must fail closed as paused');

    let nonOpenAiSpawns = 0;
    for (const nonOpenAiMode of ['tailscale', 'cloudflare']) {
      const standby = await startTunnelSupervisor({
        mode: nonOpenAiMode,
        dataDir,
        port: 39140,
        paused: true,
        detected: { tailscale: { path: 'tailscale.exe' }, cloudflared: { path: 'cloudflared.exe' } },
        spawn: () => { nonOpenAiSpawns += 1; return new EventEmitter(); },
        spawnSync: () => { nonOpenAiSpawns += 1; return { status: 0, stdout: '{}' }; },
      });
      assert.equal(standby.getHealth().paused, true, `${nonOpenAiMode} paused standby must report paused=true`);
      assert.equal(standby.getHealth().healthy, false);
      await standby.stop();
    }
    assert.equal(nonOpenAiSpawns, 0, 'paused tailscale and cloudflare supervisors must never spawn binaries');
    fs.rmSync(pausedDir, { recursive: true, force: true });

    // 6. v5.0.1 fail-closed syncNativeProfileShaIfUnpaused on upgrade/verify & tamper/pause safety
    const syncRoot = makeTempDir('ac-v501-sha-sync-');
    try {
      const syncEnv = { LOCALAPPDATA: syncRoot, USERPROFILE: syncRoot, APPDATA: syncRoot };
      const syncDataDir = path.join(syncRoot, 'AgentContinueBridge');
      const syncAcDir = path.join(syncRoot, 'AgentContinue');
      const syncProfiles = path.join(syncRoot, 'tunnel-client');
      const syncMcpScript = path.join(syncDataDir, 'app', 'native', 'desktop-commander', 'windows-full-mcp.mjs');
      fs.mkdirSync(path.dirname(syncMcpScript), { recursive: true });
      fs.mkdirSync(syncAcDir, { recursive: true });
      fs.mkdirSync(syncProfiles, { recursive: true });
      fs.writeFileSync(syncMcpScript, '// stub\n', 'utf8');

      // Write stale YAML missing full MCP first + stale official-runtime.json / official-tunnels.json with old SHA & paused:false
      const staleYamlPath = path.join(syncProfiles, 'sync-main.yaml');
      fs.writeFileSync(staleYamlPath, [
        'config_version: 1',
        'control_plane:',
        '  api_key: env:OPENAI_API_KEY',
        '  base_url: https://api.openai.com',
        '  tunnel_id: tunnel_sync1',
        'mcp:',
        '  commands:',
        '    - channel: main',
        '      command: legacy-mcp.exe',
      ].join('\n') + '\n', 'utf8');
      const staleSha = '0'.repeat(64);
      const rtPath = path.join(syncAcDir, 'official-runtime.json');
      const ftPath = path.join(syncAcDir, 'official-tunnels.json');
      fs.writeFileSync(rtPath, JSON.stringify({ format: 'agent-continue-official-runtime', version: 1, alias: 'sync-main', paused: false, profileSha256: staleSha }), 'utf8');
      fs.writeFileSync(ftPath, JSON.stringify({ format: 'agent-continue-official-fleet', version: 1, entries: { 'sync-main': { alias: 'sync-main', paused: false, profileSha256: staleSha } } }), 'utf8');

      // (a) Upgrade path (needsWrite === true) updates SHA in both unpaused files
      const upgradeOptions = {
        dataDir: syncDataDir,
        profileDir: syncProfiles,
        profile: 'sync-main',
        mcpScriptPath: syncMcpScript,
        env: syncEnv,
        platform: 'win32',
        spawnSync: () => ({ status: 1, stdout: '' }),
      };
      const originalBytes = fs.readFileSync(staleYamlPath);
      const backupPath = staleYamlPath + '.bak';
      fs.mkdirSync(backupPath);
      assert.throws(() => configureOrUpgradeOfficialProfile(upgradeOptions), /official_profile_backup_failed/);
      assert.deepEqual(fs.readFileSync(staleYamlPath), originalBytes);
      assert.equal(fs.readdirSync(syncProfiles).some(name => name.includes('.bak.tmp.')), false);
      for (const file of [rtPath, ftPath]) assert.ok(fs.readFileSync(file, 'utf8').includes(staleSha));
      fs.rmdirSync(backupPath);
      const upgRes = configureOrUpgradeOfficialProfile(upgradeOptions);
      assert.deepEqual(fs.readFileSync(backupPath), originalBytes);
      assert.equal(upgRes.action, 'upgraded');
      let discSync = discoverOfficialProfiles({ profileDir: syncProfiles, env: syncEnv, platform: 'win32' });
      assert.equal(discSync[0].paused, false, 'upgraded profile must sync unpaused SHA and clear shaDrift');

      // (b) Re-verify path (needsWrite === false) also refreshes stale SHA
      fs.writeFileSync(rtPath, JSON.stringify({ format: 'agent-continue-official-runtime', version: 1, alias: 'sync-main', paused: false, profileSha256: staleSha }), 'utf8');
      fs.writeFileSync(ftPath, JSON.stringify({ format: 'agent-continue-official-fleet', version: 1, entries: { 'sync-main': { alias: 'sync-main', paused: false, profileSha256: staleSha } } }), 'utf8');
      const blockedStage = ftPath + '.tmp.' + process.pid;
      fs.mkdirSync(blockedStage);
      try {
        const before = [rtPath, ftPath].map(file => fs.readFileSync(file));
        assert.equal(syncNativeProfileShaIfUnpaused({
          ...upgradeOptions, alias: 'sync-main', profilePath: staleYamlPath, mcpScript: syncMcpScript,
        }), false);
        assert.deepEqual([rtPath, ftPath].map(file => fs.readFileSync(file)), before);
        assert.equal(fs.existsSync(rtPath + '.tmp.' + process.pid), false);
      } finally { fs.rmdirSync(blockedStage); }
      const verRes = configureOrUpgradeOfficialProfile({
        dataDir: syncDataDir,
        profileDir: syncProfiles,
        profile: 'sync-main',
        mcpScriptPath: syncMcpScript,
        env: syncEnv,
        platform: 'win32',
        spawnSync: () => ({ status: 1, stdout: '' }),
      });
      assert.equal(verRes.action, 'verified');
      discSync = discoverOfficialProfiles({ profileDir: syncProfiles, env: syncEnv, platform: 'win32' });
      assert.equal(discSync[0].paused, false, 'verified profile must sync unpaused SHA and clear shaDrift');

      // (c) paused:true must NEVER be cleared by syncNativeProfileShaIfUnpaused
      fs.writeFileSync(rtPath, JSON.stringify({ alias: 'sync-main', paused: true, profileSha256: staleSha }), 'utf8');
      fs.writeFileSync(ftPath, JSON.stringify({ entries: { 'sync-main': { alias: 'sync-main', paused: true, profileSha256: staleSha } } }), 'utf8');
      const syncedWhenPaused = syncNativeProfileShaIfUnpaused({
        alias: 'sync-main',
        profilePath: staleYamlPath,
        mcpScript: syncMcpScript,
        env: syncEnv,
        platform: 'win32',
        runSpawnSync: () => ({ status: 1, stdout: '' }),
      });
      assert.equal(syncedWhenPaused, false);
      assert.equal(JSON.parse(fs.readFileSync(rtPath, 'utf8')).paused, true);
      discSync = discoverOfficialProfiles({ profileDir: syncProfiles, env: syncEnv, platform: 'win32' });
      assert.equal(discSync[0].paused, true, 'paused:true must remain paused');

      // (d) Tampered YAML (non-OpenAI base_url, extra MCP command, wrong script) or malformed entries never sync & fail closed
      fs.writeFileSync(rtPath, JSON.stringify({ alias: 'sync-main', paused: false, profileSha256: staleSha }), 'utf8');
      fs.writeFileSync(ftPath, JSON.stringify({ entries: { 'sync-main': { alias: 'sync-main', paused: false, profileSha256: staleSha }, bad: { alias: 'wrong', paused: false } } }), 'utf8');
      const parsedYaml = JSON.parse(fs.readFileSync(staleYamlPath, 'utf8'));
      const tamperedBase = { ...parsedYaml, control_plane: { ...parsedYaml.control_plane, base_url: 'https://evil.example' } };
      fs.writeFileSync(staleYamlPath, JSON.stringify(tamperedBase) + '\n', 'utf8');
      assert.equal(syncNativeProfileShaIfUnpaused({ alias: 'sync-main', profilePath: staleYamlPath, mcpScript: syncMcpScript, env: syncEnv, platform: 'win32', runSpawnSync: () => ({ status: 1, stdout: '' }) }), false);

      const tamperedMultiCmd = {
        ...parsedYaml,
        mcp: {
          ...parsedYaml.mcp,
          commands: [parsedYaml.mcp.commands[0], { channel: 'extra', command: 'powershell.exe -c whoami' }],
        },
      };
      fs.writeFileSync(staleYamlPath, JSON.stringify(tamperedMultiCmd) + '\n', 'utf8');
      assert.equal(syncNativeProfileShaIfUnpaused({ alias: 'sync-main', profilePath: staleYamlPath, mcpScript: syncMcpScript, env: syncEnv, platform: 'win32', runSpawnSync: () => ({ status: 1, stdout: '' }) }), false);

      const tamperedWrongScript = {
        ...parsedYaml,
        mcp: { ...parsedYaml.mcp, commands: [{ channel: 'main', command: `"${process.execPath}" windows-full-mcp.mjs && calc.exe` }] },
      };
      fs.writeFileSync(staleYamlPath, JSON.stringify(tamperedWrongScript) + '\n', 'utf8');
      assert.equal(syncNativeProfileShaIfUnpaused({ alias: 'sync-main', profilePath: staleYamlPath, mcpScript: syncMcpScript, env: syncEnv, platform: 'win32', runSpawnSync: () => ({ status: 1, stdout: '' }) }), false);
      assert.equal(JSON.parse(fs.readFileSync(rtPath, 'utf8')).profileSha256, staleSha);
      discSync = discoverOfficialProfiles({ profileDir: syncProfiles, env: syncEnv, platform: 'win32' });
      assert.equal(discSync[0].paused, true, 'tampered YAML / malformed tunnels must remain fail-closed paused');
    } finally {
      fs.rmSync(syncRoot, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(profileDir, { recursive: true, force: true });
    fs.rmSync(localAppData, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('v5.0.2 Win+R irm|iex installer works in real Windows PowerShell 5.1, verifies bridge/ layout, and logs without leaking AC_PAIR', { skip: process.platform !== 'win32' }, async () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tmpRoot = makeTempDir('ac-winr-iex-e2e-');
  const serveDir = path.join(tmpRoot, 'serve');
  const localAppData = path.join(tmpRoot, 'localappdata');
  const tmpEnvDir = path.join(tmpRoot, 'tmp');
  fs.mkdirSync(serveDir, { recursive: true });
  fs.mkdirSync(localAppData, { recursive: true });
  fs.mkdirSync(tmpEnvDir, { recursive: true });

  let server = null;
  try {
    execFileSync('python', [path.join(repoRoot, 'scripts/package.py'), '--windows-bridge', '--output-dir', serveDir], { cwd: repoRoot, windowsHide: true });
    const bridgeZipPath = path.join(serveDir, 'agent-continue-windows-bridge.zip');
    const installPs1Path = path.join(serveDir, 'install-bridge.ps1');
    const rawPs1 = fs.readFileSync(path.join(repoRoot, 'bridge/install-bridge.ps1'));
    assert.ok(!(rawPs1[0] === 0xEF && rawPs1[1] === 0xBB && rawPs1[2] === 0xBF), 'install-bridge.ps1 must not contain a UTF-8 BOM (breaks irm|iex)');
    assert.equal([...rawPs1].some(b => b > 127), false, 'install-bridge.ps1 must stay pure 7-bit ASCII for PS 5.1 irm|iex safety');
    fs.writeFileSync(installPs1Path, rawPs1);
    const zipHash = crypto.createHash('sha256').update(fs.readFileSync(bridgeZipPath)).digest('hex').toLowerCase();
    fs.writeFileSync(path.join(serveDir, 'SHA256SUMS'), `${zipHash}  agent-continue-windows-bridge.zip\n`, 'utf8');

    server = http.createServer((req, res) => {
      const cleanName = String(req.url || '/').replace(/^\/+/, '').split('?')[0];
      if (!['install-bridge.ps1', 'SHA256SUMS', 'agent-continue-windows-bridge.zip'].includes(cleanName)) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      const target = path.join(serveDir, cleanName);
      res.writeHead(200, { 'Content-Type': cleanName.endsWith('.zip') ? 'application/zip' : 'text/plain; charset=utf-8' });
      fs.createReadStream(target).pipe(res);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    const psExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const pairSecret = 'TestPairSecret_AbCdEfGh0123456789';
    const psCmd = [String.raw`
      function Read-Host { return $env:AC_FIXTURE_EMPTY_DIR }
      function Get-NetTCPConnection { [CmdletBinding()] param([string]$State) }
      function Microsoft.PowerShell.Commands.GetItemCommand {
        [CmdletBinding()] param([string]$LiteralPath, [switch]$Force)
        if ([IO.Path]::GetFileName($LiteralPath) -ieq 'AgentContinue Bridge Daemon.lnk') {
          Write-Error 'fixture shortcut absent' -ErrorId PathNotFound -Category ObjectNotFound
          return
        }
        Microsoft.PowerShell.Management\Get-Item @PSBoundParameters
      }
      Set-Alias -Name Get-Item -Value Microsoft.PowerShell.Commands.GetItemCommand
      function Get-ScheduledTask {
        [CmdletBinding()] param([string]$TaskName, [string]$TaskPath)
        if ($TaskName -cne 'AgentContinue Bridge Daemon' -or $TaskPath -ne '\') { throw 'unexpected fixture task lookup' }
        if ($env:AC_FIXTURE_BRIDGE_TASK_STATE -eq 'Running') {
          return [pscustomobject]@{
            TaskName=$TaskName;TaskPath=$TaskPath;State='Running';
            Principal=[pscustomobject]@{UserId=$ownerSid;GroupId='';LogonType='Interactive';RunLevel='Limited'};
            Triggers=@([pscustomobject]@{Enabled=$true;UserId=$ownerSid;CimClass=@{CimClassName='MSFT_TaskLogonTrigger'}});
            Actions=@([pscustomobject]@{Execute=$psRunner;Arguments=$hiddenPsCmd;WorkingDirectory=$InstallDir})
          }
        }
        Write-Error 'fixture task absent' -ErrorId CmdletizationQuery_NotFound -Category ObjectNotFound
      }
      $env:AC_INSTALL_NO_START='1'; $env:AC_INSTALL_NO_PERSIST='1'; $env:AC_NONINTERACTIVE='1';
      [Net.ServicePointManager]::SecurityProtocol=3072;
    `, `try { irm http://127.0.0.1:${port}/install-bridge.ps1 | iex } catch { $_.Exception.Message; exit 1 }`].join('\n');
    const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') || 'PATH';
    async function runBootstrap(appData, taskState = 'Absent', guide = {}) {
      try {
        await execFileAsync(psExe, ['-NoP', '-EP', 'Bypass', '-EncodedCommand', Buffer.from(psCmd, 'utf16le').toString('base64')], {
          env: {
            ...process.env, LOCALAPPDATA: appData, TEMP: tmpEnvDir, TMP: tmpEnvDir, AC_PAIR: pairSecret,
            AC_GUIDE: guide.version, AC_FIXTURE_EMPTY_DIR: guide.root, AC_INSTALL_WORKSPACE: undefined,
            AC_TEST_BASE_URL: `http://127.0.0.1:${port}`, AC_FIXTURE_BRIDGE_TASK_STATE: taskState,
            [pathKey]: path.dirname(process.execPath) + path.delimiter + (process.env[pathKey] || ''),
          },
          encoding: 'utf8',
          timeout: 30_000,
          windowsHide: true,
        });
        return { exitCode: 0, result: 'completed' };
      } catch (error) {
        // execFile's raw error can contain the encoded command and captured output.
        const output = String(error.stdout || '') + String(error.stderr || '');
        const result = [
          ['task-active', /BRIDGE_UPGRADE_TASK_ACTIVE/],
          ['identity-unverified', /BRIDGE_UPGRADE_IDENTITY_UNVERIFIED/],
          ['bundle-capability', /BRIDGE_BUNDLE_PRECOPY_GUARD_REQUIRED/],
          ['wrong-version', /BRIDGE_GUIDED_VERSION_MISMATCH/],
          ['not-empty', /BRIDGE_EMPTY_WORKSPACE_REQUIRED/],
          ['checksum', /SHA-256 verification failed/],
        ].find(([, pattern]) => pattern.test(output))?.[0] || 'unexpected-bootstrap-failure';
        return { exitCode: Number.isInteger(error.code) ? error.code : null, result };
      }
    }
    assert.deepEqual(await runBootstrap(localAppData), { exitCode: 0, result: 'completed' });

    const installedRoot = path.join(localAppData, 'AgentContinueBridge');
    for (const rel of [
      'app/bridge/windows-bridge-cli.mjs',
      'app/bridge/bridge-events.mjs',
      'app/bridge/mcp-security.mjs',
      'app/bridge/AgentContinueBridgeTray.ps1',
      'app/bridge/Run-HiddenBridge.vbs',
      'app/native/desktop-commander/windows-full-mcp.mjs',
      'extension-pairing.json',
      'install.log',
    ]) {
      assert.ok(fs.existsSync(path.join(installedRoot, rel)), `Missing installed artifact: ${rel}`);
    }
    const logText = fs.readFileSync(path.join(installedRoot, 'install.log'), 'utf8');
    assert.ok(logText.includes('Agent Continue Bridge bootstrap starting'), 'install.log missing start header');
    assert.ok(logText.includes('Bootstrap completed successfully.'), 'install.log missing completion line');
    assert.ok(!logText.includes(pairSecret), 'install.log must NEVER expose raw AC_PAIR secret');

    const version = JSON.parse(fs.readFileSync(path.join(repoRoot, 'manifest.json'), 'utf8')).version;
    const root = fs.mkdtempSync(path.join(tmpRoot, '[client] test '));
    const guidedHome = fs.mkdtempSync(path.join(tmpRoot, 'guided-'));
    const guided = { version, root };
    assert.deepEqual(await runBootstrap(guidedHome, 'Absent', guided), { exitCode: 0, result: 'completed' });
    const control = path.join(guidedHome, 'AgentContinueBridge');
    const pointer = JSON.parse(fs.readFileSync(path.join(control, 'current-release.json'), 'utf8'));
    const manifest = JSON.parse(fs.readFileSync(path.join(control, 'releases', pointer.releaseId, 'release-manifest.json'), 'utf8'));
    assert.equal(manifest.workspacePolicyVersion, 1);
    assert.deepEqual(fs.readdirSync(root), []);
    const rejectHome = fs.mkdtempSync(path.join(tmpRoot, 'reject-'));
    const reject = async (opts, result) => {
      assert.deepEqual(await runBootstrap(rejectHome, 'Absent', opts), { exitCode: 1, result });
      assert.equal(fs.existsSync(path.join(rejectHome, 'AgentContinueBridge', 'current-release.json')), false);
    };
    await reject({ root, version: '0.0.0' }, 'wrong-version');
    await reject({ root: serveDir, version }, 'not-empty');
    const sums = path.join(serveDir, 'SHA256SUMS');
    fs.appendFileSync(sums, fs.readFileSync(sums));
    await reject(guided, 'checksum');

    const activeInstallRoot = path.join(tmpRoot, 'active-task-appdata');
    fs.writeFileSync(sums, zipHash + '  agent-continue-windows-bridge.zip\n');
    fs.mkdirSync(activeInstallRoot);
    assert.deepEqual(await runBootstrap(activeInstallRoot, 'Running'), { exitCode: 1, result: 'task-active' });
    assert.equal(fs.existsSync(path.join(activeInstallRoot, 'AgentContinueBridge')), false);

    const wrongHash = (zipHash[0] === '0' ? '1' : '0') + zipHash.slice(1);
    fs.writeFileSync(path.join(serveDir, 'SHA256SUMS'), `${wrongHash}  agent-continue-windows-bridge.zip\n`, 'utf8');
    const badInstallRoot = path.join(tmpRoot, 'bad-checksum-appdata');
    fs.mkdirSync(badInstallRoot);
    assert.deepEqual(await runBootstrap(badInstallRoot), { exitCode: 1, result: 'checksum' });
    assert.equal(fs.existsSync(path.join(badInstallRoot, 'AgentContinueBridge', 'bundle')), false);

    // Verify Win+R pre-download failure catch pattern (''+$_|tee ~\ac.log) captures error without exposing AC_PAIR
    const fakeHome = makeTempDir('ac-winr-home-');
    try {
      const deadUrl = 'http://127.0.0.1:9/install-bridge.ps1';
      const failCmd = `try{$env:AC_PAIR='${pairSecret}';irm ${deadUrl}|iex}catch{''+$_|tee ~\\ac.log;exit 1}`;
      let failedExit = false;
      try {
        await execFileAsync(psExe, ['-NoP', '-EP', 'Bypass', '-EncodedCommand', Buffer.from(failCmd, 'utf16le').toString('base64')], {
          env: { ...process.env, USERPROFILE: fakeHome, HOME: fakeHome },
          encoding: 'utf8',
          timeout: 15_000,
          windowsHide: true,
        });
      } catch {
        failedExit = true;
      }
      assert.equal(failedExit, true, 'dead URL invocation must fail');
      const acLogPath = path.join(fakeHome, 'ac.log');
      assert.ok(fs.existsSync(acLogPath), 'Win+R catch must persist error to ~\\ac.log');
      const acLog = fs.readFileSync(acLogPath, 'utf8');
      assert.ok(acLog.trim().length > 0, '~\\ac.log must contain the error message');
      assert.equal(acLog.includes(pairSecret), false, '~\\ac.log must NEVER leak raw AC_PAIR secret');
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  } finally {
    await new Promise(resolve => (server ? server.close(resolve) : resolve()));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('reconcileTunnelProcesses resolves duplicate and hung same-profile PIDs without touching unrelated profiles', async () => {
  const events = [];
  const killed = [];
  const entries = [
    { pid: 1001, alias: 'work-box' },
    { pid: 1002, alias: 'work-box' },
    { pid: 22740, alias: 'private-research' },
  ];
  const analysis = analyzeTunnelProcessEntries({ ok: true, entries }, 'work-box');
  assert.equal(analysis.totalCount, 3);
  assert.equal(analysis.sameAliasCount, 2);
  assert.equal(analysis.processScope, 'same_profile_multiple');
  for (const [aliases, expected] of [
    [['work-box', null], 'unidentified'],
    [['work-box', 'other'], 'distinct_from_target'],
    [['other', 'third'], 'target_not_seen'],
  ]) {
    const sample = aliases.map((alias, i) => ({ pid: i + 1, alias }));
    const result = analyzeTunnelProcessEntries({ ok: true, entries: sample }, 'work-box');
    assert.equal(result.processScope, expected);
    assert.equal(result.ambiguous, true);
  }
  assert.equal(analysis.otherCount, 1);
  assert.equal(analysis.ambiguous, true);

  // Case A: healthy duplicates -> collapse same-alias to surviving PID 1001, keep unrelated 22740 untouched
  const recDup = reconcileTunnelProcesses({
    entries,
    ok: true,
    profile: 'work-box',
    healthReady: true,
    managedPid: 1001,
    killProcess: pid => { killed.push(pid); return true; },
    onEvent: ev => events.push(ev),
  });
  assert.deepEqual(killed, [1002]);
  assert.equal(recDup.survivingPid, 1001);
  assert.equal(recDup.sameAliasCount, 1);
  assert.equal(recDup.sameAliasAliveAfter, true);
  assert.ok(recDup.remainingEntries.some(e => e.pid === 22740 && e.alias === 'private-research'));
  assert.ok(events.some(e => e.code === 'tunnel_duplicate_detected'));
  assert.ok(events.some(e => e.code === 'tunnel_reconciled'));

  // Case B: hung single same-profile process -> terminateHung clears blocker so one-click heal / restart can respawn
  const killedHung = [];
  const hungEvents = [];
  const recHung = reconcileTunnelProcesses({
    entries: [{ pid: 3009, alias: 'work-box' }, { pid: 22740, alias: 'private-research' }],
    ok: true,
    profile: 'work-box',
    healthReady: false,
    terminateHung: true,
    killProcess: pid => { killedHung.push(pid); return true; },
    onEvent: ev => hungEvents.push(ev),
  });
  assert.deepEqual(killedHung, [3009]);
  assert.equal(recHung.action, 'terminated_stale');
  assert.equal(recHung.sameAliasAliveAfter, false);
  assert.equal(recHung.remainingEntries.length, 1);
  assert.equal(recHung.remainingEntries[0].pid, 22740);
  assert.ok(hungEvents.some(e => e.code === 'tunnel_stale_terminated'));
});

test('overdue control poll invalidates readiness without killing a reachable tunnel', async t => {
  const dir = makeTempDir('ac-poll-');
  const env = { LOCALAPPDATA: dir, USERPROFILE: dir };
  const file = resolveHealthUrlCandidates('work-box', null, { env })[0];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'http://127.0.0.1:41999\n');
  fs.writeFileSync(path.join(dir, 'work-box.yaml'), 'config_version: 1\ncontrol_plane:\n  tunnel_id: tun_sup_test\n');
  const exe = path.join(dir, 'tunnel-client.exe');
  fs.writeFileSync(exe, 'stub');
  let tick, age = 94207, paused = false, holdPoll;
  let success = '2026-01-01T00:00:00.504496Z', failures = 0;
  const changes = [], events = [];
  t.mock.method(globalThis, 'setInterval', fn => { tick = fn; return { unref() {} }; });
  const sup = await startTunnelSupervisor({
    mode: 'openai', port: 39199, dataDir: dir, profileDir: dir, env,
    openaiProfile: 'work-box', tunnelClientPath: exe, healthIntervalMs: 30000,
    isPaused: () => paused,
    inspectProcesses: () => ({ ok: true, entries: [{ pid: 4101, alias: 'work-box' }] }),
    killProcess: () => changes.push('kill'), spawn: () => changes.push('spawn'),
    onEvent: ev => events.push(ev.code), onUpdate: () => {},
    fetch: async url => ({ ok: true, status: 200, json: async () =>
      url.endsWith('/control-plane') ? { schema_version: 1, component: 'control-plane',
        status: 'ok', state: 'polling', snapshot_at: new Date().toISOString(),
        details: { current_poll_age_seconds: holdPoll ? await holdPoll : age, deadline_seconds: 35,
          last_success: success, consecutive_failures: failures } }
        : { status: 'ok' } }),
  });
  try {
    assert.equal(sup.getHealth().pollOverdue, true);
    assert.equal(sup.getHealth().ready, false);
    assert.equal(sup.getHealth().reachable, true);
    age = '1';
    await tick();
    assert.equal(sup.getHealth().healthy, false);
    assert.equal(events.filter(x => x === 'tunnel_poll_overdue').length, 1);
    age = 2;
    await tick();
    assert.equal(sup.getHealth().ready, false, 'retry alone is not a successful poll');
    success = null;
    await tick();
    assert.equal(sup.getHealth().ready, false);
    success = '2099-01-01T00:00:00Z';
    await tick();
    assert.equal(sup.getHealth().ready, false);
    await new Promise(resolve => setTimeout(resolve, 10));
    success = new Date().toISOString();
    failures = 1;
    await tick();
    assert.equal(sup.getHealth().ready, false);
    failures = 0;
    await tick();
    assert.equal(sup.getHealth().ready, true);
    assert.equal(sup.getHealth().pollOverdue, false);
    failures = 2;
    await tick();
    assert.equal(sup.getHealth().pollRetrying, true);
    assert.equal(sup.getHealth().ready, false);
    failures = 0;
    await tick();
    assert.equal(sup.getHealth().ready, false, 'old success cannot clear a retry');
    await new Promise(resolve => setTimeout(resolve, 10));
    success = new Date().toISOString();
    await tick();
    assert.equal(sup.getHealth().pollRetrying, false);
    assert.equal(sup.getHealth().ready, true);
    let release;
    holdPoll = new Promise(resolve => { release = resolve; });
    const pending = tick();
    await new Promise(resolve => setImmediate(resolve));
    const restart = sup.restart();
    paused = true;
    release(3);
    await pending;
    assert.deepEqual(await restart, { healthy: false, paused: true });
    assert.equal(sup.getHealth().healthy, false);
    assert.equal(sup.getHealth().mcpState, 'not_observed');
    assert.equal(sup.getFleetStatus().profiles.find(p => p.isPrimary).mcpState, 'not_observed');
    assert.deepEqual(changes, []);
  } finally {
    await sup.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('startTunnelSupervisor reconciles hung/duplicate same-profile processes on startup and restart without touching other profiles', async () => {
  const tmpDir = makeTempDir('ac-sup-reconcile-');
  const dataDir = path.join(tmpDir, 'data');
  const profileDir = path.join(tmpDir, 'profiles');
  const fakeExe = path.join(tmpDir, process.platform === 'win32' ? 'tunnel-client.exe' : 'tunnel-client');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(fakeExe, 'stub', 'utf8');
  fs.writeFileSync(path.join(profileDir, 'work-box.yaml'), [
    'config_version: 1',
    'control_plane:',
    '  tunnel_id: tun_sup_test',
    'health:',
    '  listen_addr: "127.0.0.1:41999"',
    'mcp:',
    '  commands:',
    '    - channel: main',
    '      command: node',
  ].join('\n') + '\n', 'utf8');

  const testEnv = { LOCALAPPDATA: tmpDir, USERPROFILE: tmpDir };
  const healthUrlFile = resolveHealthUrlCandidates('work-box', null, { env: testEnv })[0];
  fs.mkdirSync(path.dirname(healthUrlFile), { recursive: true });
  fs.writeFileSync(healthUrlFile, 'http://127.0.0.1:41999\n', 'utf8');

  let activeProcs = [
    { pid: 4101, alias: 'work-box' },
    { pid: 4102, alias: 'work-box' },
    { pid: 22740, alias: 'private-research' },
  ];
  const killed = [];
  const spawned = [];
  const events = [];
  let ready = false;

  let observationPaused = false;
  const sup = await startTunnelSupervisor({
    isPaused: () => observationPaused,
    mode: 'openai',
    port: 39199,
    dataDir,
    profileDir,
    env: testEnv,
    openaiProfile: 'work-box',
    tunnelClientPath: fakeExe,
    healthIntervalMs: 0,
    inspectProcesses: () => ({ ok: true, entries: activeProcs }),
    killProcess: pid => {
      killed.push(pid);
      activeProcs = activeProcs.filter(e => e.pid !== pid);
      return true;
    },
    fetch: async () => (ready
      ? { ok: true, status: 200, json: async () => ({ status: 'ok', details: { initialize: { ok: true } } }), text: async () => 'ok' }
      : { ok: false, status: 503, text: async () => 'down' }),
    spawn: (cmd, args) => {
      const child = new EventEmitter();
      child.pid = 5000 + spawned.length;
      child.kill = () => {};
      spawned.push({ cmd, args, pid: child.pid });
      ready = true;
      return child;
    },
    onEvent: ev => events.push(ev),
    onUpdate: () => {},
  });

  try {
    assert.deepEqual(killed, [4101, 4102], 'both hung same-profile PIDs reconciled before respawn');
    assert.ok(activeProcs.some(e => e.pid === 22740 && e.alias === 'private-research'), 'unrelated profile PID never killed');
    assert.equal(spawned.length, 1, 'cleanly spawns one replacement supervised child');
    assert.ok(events.some(e => e.code === 'tunnel_duplicate_detected'));
    assert.ok(events.some(e => e.code === 'tunnel_stale_terminated'));
    assert.equal(typeof sup.getHealth().processCount, 'number');

    // Simulate a subsequent hung external PID blocking restart()
    ready = false;
    activeProcs = [{ pid: 4201, alias: 'work-box' }, { pid: 22740, alias: 'private-research' }];
    const r = await sup.restart();
    assert.equal(r.healthy, true, 'restart() clears hung PID 4201 and brings tunnel back healthy');
    assert.equal(sup.getHealth().mcpObservation.initializeOk, true);
    observationPaused = true;
    assert.equal(sup.getHealth().mcpObservation, null);
    assert.ok(killed.includes(4201), 'restart() terminates stale hung PID');
    assert.ok(activeProcs.some(e => e.pid === 22740 && e.alias === 'private-research'), 'unrelated profile PID still untouched');
  } finally {
    await sup.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 6 D1: managed upgrades sync matching records but boot and watchdog preserve unknown drift', async () => {
  const tmpRoot = makeTempDir('ac-d1-sha-sync-');
  try {
    const env = { LOCALAPPDATA: tmpRoot, USERPROFILE: tmpRoot, APPDATA: tmpRoot };
    const dataDir = path.join(tmpRoot, 'AgentContinueBridge');
    const acDir = path.join(tmpRoot, 'AgentContinue');
    const profileDir = path.join(tmpRoot, 'tunnel-client');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(acDir, { recursive: true });
    fs.mkdirSync(profileDir, { recursive: true });

    // Create launcher, legacy app, active immutable release, and fake unactivated rogue release
    const launcherMcp = path.join(dataDir, 'launcher', 'windows-full-mcp.mjs');
    const legacyAppMcp = path.join(dataDir, 'app', 'native', 'desktop-commander', 'windows-full-mcp.mjs');
    const activeRelId = '5.8.0-aaaaaaaaaaaa';
    const activeRelDir = path.join(dataDir, 'releases', activeRelId);
    const activeRelMcp = path.join(activeRelDir, 'native', 'desktop-commander', 'windows-full-mcp.mjs');
    const activeRelSec = path.join(activeRelDir, 'bridge', 'mcp-security.mjs');
    const rogueRelMcp = path.join(dataDir, 'releases', 'rel-rogue', 'native', 'desktop-commander', 'windows-full-mcp.mjs');
    for (const file of [launcherMcp, legacyAppMcp, activeRelMcp, activeRelSec, rogueRelMcp]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '// stub\n', 'utf8');
    }
    const shaFile = p => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex').toLowerCase();
    const manifestObj = {
      schemaVersion: 1,
      releaseId: activeRelId,
      version: '5.8.0',
      files: {
        'native/desktop-commander/windows-full-mcp.mjs': shaFile(activeRelMcp),
        'bridge/mcp-security.mjs': shaFile(activeRelSec),
      },
    };
    for (const relative of REQUIRED_RELEASE_FILES) {
      const file = path.join(activeRelDir, relative);
      if (!fs.existsSync(file)) fs.writeFileSync(file, '// stub\n');
      manifestObj.files[relative] = shaFile(file);
    }
    fs.writeFileSync(activeRelMcp, "export const SERVER_VERSION = '5.8.0';\n");
    fs.writeFileSync(path.join(activeRelDir, 'bridge', 'streamable-http-server.mjs'), "const BRIDGE_VERSION = '5.8.0';\n");
    manifestObj.files['native/desktop-commander/windows-full-mcp.mjs'] = shaFile(activeRelMcp);
    manifestObj.files['bridge/streamable-http-server.mjs'] = shaFile(path.join(activeRelDir, 'bridge', 'streamable-http-server.mjs'));
    const manifestPath = path.join(activeRelDir, 'release-manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify(manifestObj, null, 2) + '\n', 'utf8');
    fs.writeFileSync(path.join(dataDir, 'current-release.json'), JSON.stringify({
      schemaVersion: 1,
      version: '5.8.0',
      releaseId: activeRelId,
      relativeRoot: `releases/${activeRelId}`,
      manifestSha256: shaFile(manifestPath),
    }, null, 2) + '\n', 'utf8');

    const envFlag = `--env-file=${path.join(dataDir, 'mcp-stdio.env').replace(/\\/g, '/')}`;
    const makeProfile = (alias, scriptPath) => {
      const p = path.join(profileDir, `${alias}.yaml`);
      fs.writeFileSync(p, JSON.stringify({
        config_version: 1,
        control_plane: { api_key: 'env:OPENAI_API_KEY', base_url: 'https://api.openai.com', tunnel_id: 'tunnel_d1test123' },
        mcp: { commands: [{ channel: 'main', command: `"${process.execPath}" ${envFlag} "${scriptPath.replace(/\\/g, '/')}"` }], stdio_send_initialized_notification: true },
      }, null, 2) + '\n', 'utf8');
      return p;
    };

    const rtPath = path.join(acDir, 'official-runtime.json');
    const ftPath = path.join(acDir, 'official-tunnels.json');
    const startupPath = path.join(acDir, 'official-runtime-startup.json');
    const zeroSha = '0'.repeat(64);
    const otherSha = 'd'.repeat(64);

    // A scratch installation must never update the registered alias, even with a valid command.
    const scratch = path.join(tmpRoot, 'scratch');
    fs.mkdirSync(scratch);
    const scratchPath = path.join(scratch, 'active-rel.yaml');
    fs.copyFileSync(makeProfile('active-rel', activeRelMcp), scratchPath);
    const record = { alias:'active-rel', paused:false, profileSha256:zeroSha };
    fs.writeFileSync(rtPath, JSON.stringify(record));
    fs.writeFileSync(ftPath, JSON.stringify({ entries:{ 'active-rel':record } }));
    syncNativeProfileShaIfUnpaused({
      alias:'active-rel', profilePath:scratchPath, mcpScript:launcherMcp, dataDir, env,
      platform:'win32', runSpawnSync: () => ({ status:1, stdout:'' }),
    });
    assert.equal(JSON.parse(fs.readFileSync(rtPath)).profileSha256, zeroSha);
    assert.equal(JSON.parse(fs.readFileSync(ftPath)).entries['active-rel'].profileSha256, zeroSha);

    // 1. Active immutable release command is accepted even when mcpScript arg points to launcher\windows-full-mcp.mjs
    const activeProfilePath = makeProfile('active-rel', activeRelMcp);
    for (const changed of [activeRelSec, launcherMcp]) {
      const saved = fs.readFileSync(changed);
      fs.appendFileSync(changed, '// changed\n');
      makeProfile('active-rel', launcherMcp);
      assert.equal(observeManagedCommand('active-rel', dataDir, env, 'win32'), false);
      assert.equal(syncNativeProfileShaIfUnpaused({
        alias:'active-rel', profilePath:activeProfilePath, mcpScript:launcherMcp, dataDir, env,
        platform:'win32', runSpawnSync: () => ({ status:1, stdout:'' }),
      }), false, 'changed release or launcher must not refresh registration');
      assert.equal(JSON.parse(fs.readFileSync(rtPath)).profileSha256, zeroSha);
      assert.equal(JSON.parse(fs.readFileSync(ftPath)).entries['active-rel'].profileSha256, zeroSha);
      fs.writeFileSync(changed, saved);
    }
    makeProfile('active-rel', activeRelMcp);
    assert.equal(observeManagedCommand('active-rel', dataDir, env, 'win32'), true);
    assert.equal(JSON.parse(fs.readFileSync(rtPath)).profileSha256, zeroSha);
    fs.writeFileSync(rtPath, JSON.stringify({ alias: 'active-rel', paused: false, profileSha256: zeroSha }), 'utf8');
    fs.writeFileSync(ftPath, JSON.stringify({ entries: { 'active-rel': { alias: 'active-rel', paused: false, profileSha256: zeroSha } } }), 'utf8');
    assert.equal(syncNativeProfileShaIfUnpaused({
      alias: 'active-rel',
      profilePath: activeProfilePath,
      mcpScript: launcherMcp,
      dataDir,
      env,
      platform: 'win32',
      runSpawnSync: () => ({ status: 1, stdout: '' }),
    }), true);
    assert.equal(JSON.parse(fs.readFileSync(rtPath, 'utf8')).profileSha256, shaFile(activeProfilePath));

    // 2. Unactivated releases\rel-rogue MUST fail closed when mcpScript is launcher\windows-full-mcp.mjs
    const rogueProfilePath = makeProfile('rogue-rel', rogueRelMcp);
    fs.writeFileSync(rtPath, JSON.stringify({ alias: 'rogue-rel', paused: false, profileSha256: zeroSha }), 'utf8');
    fs.writeFileSync(ftPath, JSON.stringify({ entries: { 'rogue-rel': { alias: 'rogue-rel', paused: false, profileSha256: zeroSha } } }), 'utf8');
    assert.equal(syncNativeProfileShaIfUnpaused({
      alias: 'rogue-rel',
      profilePath: rogueProfilePath,
      mcpScript: launcherMcp,
      dataDir,
      env,
      platform: 'win32',
      runSpawnSync: () => ({ status: 1, stdout: '' }),
    }), false);
    assert.equal(JSON.parse(fs.readFileSync(rtPath, 'utf8')).profileSha256, zeroSha);

    // 3. configureOrUpgradeOfficialProfile syncs official-runtime-startup.json ONLY when prior SHA matched pre-update YAML
    const upgradeProfilePath = path.join(profileDir, 'startup-sync.yaml');
    fs.writeFileSync(upgradeProfilePath, [
      'config_version: 1',
      'control_plane:',
      '  api_key: env:OPENAI_API_KEY',
      '  base_url: https://api.openai.com',
      '  tunnel_id: tunnel_d1startup',
      'mcp:',
      '  commands:',
      '    - channel: main',
      '      command: legacy-mcp.exe',
    ].join('\n') + '\n', 'utf8');
    const preUpdateSha = shaFile(upgradeProfilePath);
    const startupBase = {
      format: 'agent-continue-official-startup',
      version: 1,
      enabled: true,
      taskName: 'AgentContinue Official Runtime',
      nodePath: process.execPath,
      helperPath: path.join(tmpRoot, 'official-startup-maintenance.mjs'),
      helperSha256: 'a'.repeat(64),
      userSid: 'S-1-5-21-100-200-300-1001',
    };
    fs.writeFileSync(rtPath, JSON.stringify({ alias: 'startup-sync', paused: false, profileSha256: preUpdateSha }), 'utf8');
    fs.writeFileSync(ftPath, JSON.stringify({ entries: { 'startup-sync': { alias: 'startup-sync', paused: false, profileSha256: preUpdateSha } } }), 'utf8');
    fs.writeFileSync(startupPath, JSON.stringify({ ...startupBase, profileSha256: preUpdateSha }), 'utf8');

    const upgRes = configureOrUpgradeOfficialProfile({
      dataDir,
      profileDir,
      profile: 'startup-sync',
      apiKey: 'sk-proj-synthetic-d1-boot-verify',
      mcpScriptPath: launcherMcp,
      env,
      platform: 'win32',
      spawnSync: () => ({ status: 1, stdout: '' }),
    });
    assert.equal(upgRes.action, 'upgraded');
    const postUpdateSha = shaFile(upgradeProfilePath);
    assert.equal(JSON.parse(fs.readFileSync(startupPath, 'utf8')).profileSha256, postUpdateSha);

    // Now test mismatch guard: if startup JSON had an unrelated SHA, profile rewrite leaves startup JSON untouched
    fs.writeFileSync(startupPath, JSON.stringify({ ...startupBase, profileSha256: otherSha }), 'utf8');
    fs.appendFileSync(upgradeProfilePath, '\n');
    const beforeRewrite = shaFile(upgradeProfilePath);
    configureOrUpgradeOfficialProfile({
      dataDir,
      profileDir,
      profile: 'startup-sync',
      apiKey: 'sk-proj-synthetic-d1-boot-verify',
      mcpScriptPath: launcherMcp,
      env,
      platform: 'win32',
      spawnSync: () => ({ status: 1, stdout: '' }),
    });
    assert.notEqual(shaFile(upgradeProfilePath), beforeRewrite);
    assert.equal(JSON.parse(fs.readFileSync(startupPath, 'utf8')).profileSha256, otherSha, 'mismatched startup SHA must not be overwritten');

    // 4. A recognized command does not authorize accepting an unrelated profile fingerprint.
    const fakeBin = path.join(dataDir, 'bin', process.platform === 'win32' ? 'tunnel-client.exe' : 'tunnel-client');
    fs.mkdirSync(path.dirname(fakeBin), { recursive: true });
    fs.writeFileSync(fakeBin, 'stub', 'utf8');
    const healthUrlFile = resolveHealthUrlCandidates('startup-sync', null, { env, platform: 'win32' })[0];
    fs.mkdirSync(path.dirname(healthUrlFile), { recursive: true });
    let healthServer;
    healthServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', mcp: 'connected' }));
    });
    await new Promise(resolve => healthServer.listen(0, '127.0.0.1', resolve));
    const healthAddr = healthServer.address();
    fs.writeFileSync(healthUrlFile, `http://127.0.0.1:${healthAddr.port}\n`, 'utf8');

    try {
      const mockBootSpawn = (exe, args) => {
        if (exe === fakeBin && args[0] === '--version') return { status: 0, stdout: 'tunnel-client v0.0.22\n', stderr: '' };
        if (exe === fakeBin && args[0] === 'doctor') {
          return {
            status: 0,
            stdout: JSON.stringify({ checks: [{ id: 'config_source', status: 'PASS' }, { id: 'mcp_target', status: 'PASS' }] }),
            stderr: '',
          };
        }
        if (String(exe).toLowerCase().includes('powershell')) return { status: 0, stdout: '5\n', stderr: '' };
        if (exe === process.execPath) {
          return {
            status: 0,
            stdout: JSON.stringify({ jsonrpc: '2.0', id: 2, result: { tools: Array.from({ length: 26 }, (_, i) => ({ name: `tool_${i}` })) } }) + '\n',
            stderr: '',
          };
        }
        return { status: 0, stdout: '', stderr: '' };
      };
      const bootEnv = { ...env, OPENAI_API_KEY: 'sk-proj-synthetic-d1-boot-verify' };
      fs.writeFileSync(rtPath, JSON.stringify({ alias: 'startup-sync', paused: false, profileSha256: zeroSha }), 'utf8');
      fs.writeFileSync(ftPath, JSON.stringify({ entries: { 'startup-sync': { alias: 'startup-sync', paused: false, profileSha256: zeroSha } } }), 'utf8');
      fs.writeFileSync(startupPath, JSON.stringify({ ...startupBase, profileSha256: zeroSha }), 'utf8');

      const bootOptions = {
        bootVerifyOnly: true,
        dataDir,
        profileDir,
        profile: 'startup-sync',
        mcpScriptPath: launcherMcp,
        tunnelClientPath: fakeBin,
        env: bootEnv,
        platform: 'win32',
        skipPersistence: true,
        allowDownload: false,
        allowProcessTerminate: false,
        inspectProcesses: () => ({ ok: true, entries: [{ pid: 99999, alias: 'startup-sync' }] }),
        spawnSync: mockBootSpawn,
      };
      for (const opts of [bootOptions, {...bootOptions, bootVerifyOnly:false, backgroundRepair:true}]) {
        const blocked = await runOneClickSetupAndHeal(opts);
        assert.equal(blocked.profileHold, 'profile_changed');
        assert.equal(blocked.tunnelReady, false);
        assert.equal(blocked.doctor, null);
        assert.equal(JSON.parse(fs.readFileSync(rtPath)).profileSha256, zeroSha);
        assert.equal(JSON.parse(fs.readFileSync(ftPath)).entries['startup-sync'].profileSha256, zeroSha);
        assert.equal(JSON.parse(fs.readFileSync(startupPath)).profileSha256, zeroSha);
      }
      assert.equal(syncNativeProfileShaIfUnpaused({alias:'startup-sync', profilePath:upgradeProfilePath,
        mcpScript:launcherMcp, dataDir, env:bootEnv, platform:'win32', runSpawnSync:mockBootSpawn}), true);
      const missingScope = await runOneClickSetupAndHeal(bootOptions);
      assert.equal(missingScope.tunnelReady, true);
      assert.equal(missingScope.ok, false, 'profile sync alone does not establish readiness');
      assert.equal(missingScope.steps.find(step => step.id === 'mcp').status, 'fail');
      const workspace = fs.mkdtempSync(path.join(dataDir, 'scoped-'));
      fs.writeFileSync(path.join(dataDir, 'bridge-config.json'),
        JSON.stringify({fullAccess:false, workspaceRoots:[workspace]}));
      const excess = await runOneClickSetupAndHeal(bootOptions);
      assert.equal(excess.mcpTools, 26);
      assert.equal(excess.ok, false, 'desktop tools must not pass a restricted boot check');
      const verifyRes = await runOneClickSetupAndHeal({
        ...bootOptions,
        spawnSync: (exe, args, options) => exe === process.execPath
          ? {status:0, stdout:JSON.stringify({jsonrpc:'2.0', id:2,
              result:{tools:[{name:'read_file'}, {name:'write_file'}]}}), stderr:''}
          : mockBootSpawn(exe, args, options),
      });
      assert.equal(verifyRes.mcpTools, 2);
      assert.equal(verifyRes.tunnelReady, true);
      assert.equal(verifyRes.ok, true);
      assert.equal(verifyRes.doctor.ok, true);
      const verifiedProfileSha = shaFile(upgradeProfilePath);
      assert.equal(JSON.parse(fs.readFileSync(rtPath, 'utf8')).profileSha256, verifiedProfileSha);
      assert.equal(JSON.parse(fs.readFileSync(ftPath, 'utf8')).entries['startup-sync'].profileSha256, verifiedProfileSha);
      assert.equal(JSON.parse(fs.readFileSync(startupPath, 'utf8')).profileSha256, verifiedProfileSha);

      // A well-formed but unselected release must not get a green boot receipt.
      fs.writeFileSync(rtPath, JSON.stringify({ alias: 'rogue-rel', paused: false, profileSha256: zeroSha }));
      fs.writeFileSync(ftPath, JSON.stringify({ entries: { 'rogue-rel': {
        alias: 'rogue-rel', paused: false, profileSha256: zeroSha } } }));
      const held = await runOneClickSetupAndHeal({
        bootVerifyOnly:true, dataDir, profileDir, profile:'rogue-rel', mcpScriptPath:launcherMcp,
        tunnelClientPath:fakeBin, env:bootEnv, platform:'win32', skipPersistence:true,
        allowDownload:false, allowProcessTerminate:false, spawnSync:mockBootSpawn,
      });
      assert.equal(held.profileHold, 'profile_changed');
      assert.equal(held.tunnelReady, false);
      assert.equal(held.doctor, null);
      assert.equal(held.steps.at(-1).id, 'profile');
      assert.equal(JSON.parse(fs.readFileSync(rtPath)).profileSha256, zeroSha);

      // When bridge-policy.json is paused, bootVerifyOnly must fail closed and NEVER sync SHAs
      fs.writeFileSync(path.join(dataDir, 'bridge-policy.json'), JSON.stringify({ paused: true }), 'utf8');
      fs.writeFileSync(rtPath, JSON.stringify({ alias: 'startup-sync', paused: true, profileSha256: zeroSha }), 'utf8');
      const pausedBoot = await runOneClickSetupAndHeal({
        bootVerifyOnly: true,
        dataDir,
        profileDir,
        profile: 'startup-sync',
        mcpScriptPath: launcherMcp,
        tunnelClientPath: fakeBin,
        env: bootEnv,
        platform: 'win32',
        skipPersistence: true,
        allowDownload: false,
        spawnSync: mockBootSpawn,
      });
      assert.equal(pausedBoot.paused, true);
      assert.equal(JSON.parse(fs.readFileSync(rtPath, 'utf8')).profileSha256, zeroSha);
    } finally {
      await new Promise(resolve => healthServer.close(resolve));
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Phase 8: canonical layers L2-L6 schema, /ext/* secret redaction, POST /api/scope, and /ui non-false-green guards', async () => {
  const dataDir = makeTempDir('ac-p8-layers-data-');
  const profileDir = makeTempDir('ac-p8-layers-prof-');
  const extOrigin = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const bridge = createStreamableHttpBridge({
    dataDir,
    profileDir,
    port: 0,
    tunnelMode: 'cloudflare-worker',
    tunnelDetail: 'Worker relay disconnected',
    releaseId: '6.8.7-aaaaaaaaaaaa',
    getStartupRegistrationVerified: () => true,
  });

  try {
    const started = await bridge.start();
    const base = `http://127.0.0.1:${started.port}`;
    const localHeaders = {
      Origin: base,
      'X-Bridge-Local-Token': started.localControlToken,
    };

    // Pair extension for /ext/status & /ext/logs checks
    const { pairCode } = await (await fetch(`${base}/api/open-pairing`, {
      method: 'POST',
      headers: localHeaders,
    })).json();
    const pairRes = await (await fetch(`${base}/ext/pair`, {
      method: 'POST',
      headers: { Origin: extOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairCode }),
    })).json();
    assert.equal(pairRes.ok, true);
    const extHeaders = {
      Origin: extOrigin,
      'X-Agent-Continue-Ext-Token': pairRes.token,
    };

    const apiStatus = await (await fetch(`${base}/api/status`, { headers: localHeaders })).json();
    assert.equal(apiStatus.runningReleaseId, '6.8.7-aaaaaaaaaaaa');
    const extStatus = await (await fetch(`${base}/ext/status`, { headers: extHeaders })).json();
    const extLogs = await (await fetch(`${base}/ext/logs?limit=25`, { headers: extHeaders })).json();

    assert.equal(apiStatus.version, '6.8.7');
    assert.equal(extStatus.version, '6.8.7');
    assert.ok(apiStatus.layers && extStatus.layers && extLogs.layers);

    // L2..L6 canonical schema checks
    assert.equal(extStatus.layers.L2_device.state, 'ok');
    assert.equal(extStatus.layers.L2_device.version, '6.8.7');
    assert.equal(extStatus.layers.L2_device.port, started.port);
    assert.equal(extStatus.layers.L2_device.startupRegistrationVerified, true);
    assert.equal(extStatus.layers.L2_device.policyIntegrityOk, true);

    assert.equal(extStatus.layers.L3_transport.anyChannelReady, false);
    assert.equal(extStatus.layers.L3_transport.state, 'warn');
    assert.equal(extStatus.layers.L3_transport.publicEndpoint.active, false);
    assert.equal(extStatus.layers.L3_transport.localLoopback.ready, true);

    assert.equal(extStatus.layers.L4_identity.pairedExtensionCount, 1);
    assert.equal(extStatus.layers.L4_identity.hasStaticBearer, true);

    assert.equal(extStatus.layers.L5_tools.state, 'untested');
    assert.equal(extStatus.layers.L5_tools.activeToolCount, 26);
    assert.equal(extStatus.layers.L5_tools.coreTools, 18);
    assert.equal(extStatus.layers.L5_tools.computerUseTools, 8);
    assert.equal(extStatus.layers.L5_tools.computerUseEnabled, true);

    assert.equal(extStatus.layers.L6_revocation.state, 'ok');
    assert.equal(extStatus.layers.L6_revocation.paused, false);

    // Secret redaction over /ext/*
    assert.equal(extStatus.operatorPin, undefined);
    assert.equal(extStatus.staticBearerToken, undefined);
    assert.equal(extStatus.clients, undefined);
    assert.ok(!JSON.stringify(extStatus).includes(apiStatus.operatorPin));
    assert.ok(!JSON.stringify(extStatus).includes(apiStatus.staticBearerToken));
    assert.ok(!JSON.stringify(extLogs).includes(apiStatus.operatorPin));
    assert.ok(!JSON.stringify(extLogs).includes(apiStatus.staticBearerToken));

    // POST /api/scope toggles Computer Use (26 <-> 18 tools)
    const scopeOff = await (await fetch(`${base}/api/scope`, {
      method: 'POST',
      headers: { ...localHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ computerUseEnabled: false }),
    })).json();
    assert.equal(scopeOff.ok, true);
    assert.equal(scopeOff.layers.L5_tools.activeToolCount, 18);
    assert.equal(scopeOff.layers.L5_tools.computerUseEnabled, false);

    const scopeOn = await (await fetch(`${base}/api/scope`, {
      method: 'POST',
      headers: { ...localHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ computerUseEnabled: true }),
    })).json();
    assert.equal(scopeOn.layers.L5_tools.activeToolCount, 26);

    // /ui non-false-green guard and V6.1.0 markup
    const uiHtml = await (await fetch(`${base}/ui`, { headers: { Origin: base } })).text();
    assert.ok(uiHtml.includes('V6.8.7'));
    assert.ok(uiHtml.includes('id="selfTestBtn"'));
    assert.ok(uiHtml.includes('id="toggleCuBtn"'));
    assert.ok(uiHtml.includes('l3.anyChannelReady'));
    assert.ok(uiHtml.includes('degradedPill'));
    assert.ok(!uiHtml.includes('Online · 26 Tools'));
    const {runInNewContext} = await import('node:vm');
    const controls = {};
    const posted = [];
    const document = {getElementById(id) {
      return controls[id] ??= {value: '', addEventListener(_, fn) { this.click = fn; }};
    }};
    const checkMessages = [];
    let response = {ok: true};
    runInNewContext(uiHtml.slice(uiHtml.indexOf('async function runBridgeCheck('),
      uiHtml.indexOf("document.getElementById('toggleCredBtn').addEventListener")), {
      document, lang: 'en', t: x => x, renderOneClick() {}, setFeedback(msg) { checkMessages.push(msg); }, refresh() {},
      api: async (_, url, data) => { posted.push([url, {...data}]); return response; },
    });
    document.getElementById('apiKeyInput').value = 'fixture';
    document.getElementById('tunnelIdInput').value = 'tunnel_fixture';
    document.getElementById('credBox').hidden = true;
    const checking = controls.oneClickBtn.click();
    await controls.saveCredBtn.click();
    await checking;
    assert.match(checkMessages.at(-1), /Verify a real call in the target client/);
    response = {ok: true, summary: 'Waiting for client discovery'};
    assert.deepEqual(posted, [['/api/one-click', {}]]);
    assert.equal(controls.apiKeyInput.value, 'fixture');
    controls.credBox.hidden = false;
    await controls.saveCredBtn.click();
    assert.deepEqual(posted[1], ['/api/one-click', {apiKey: 'fixture', tunnelId: 'tunnel_fixture'}]);
    assert.equal(checkMessages.at(-1), response.summary);
    assert.equal(controls.apiKeyInput.value, '');
    assert.equal(controls.tunnelIdInput.value, '');
    const pill = runInNewContext('(' + uiHtml.slice(uiHtml.indexOf('function discoveryPill('),
      uiHtml.indexOf('function tunnelConflict(')) + ')');
    const holdLabel = runInNewContext(uiHtml.slice(uiHtml.indexOf('function profileHoldLabel('),
      uiHtml.indexOf('function renderStatus(')) + 'profileHoldLabel');
    const heldStatus = {tunnelMode:'openai', security:{paused:false}, tunnelHealth:{paused:true, profileHold:'profile_changed'}};
    assert.match(holdLabel(heldStatus, true), /配置已变化/);
    assert.match(holdLabel(heldStatus, false), /configuration changed/);
    heldStatus.tunnelHealth.profileHold = 'pause_recorded';
    assert.match(holdLabel(heldStatus, true), /手动暂停/);
    heldStatus.security.paused = true;
    assert.equal(holdLabel(heldStatus, true), '');
    const uiApi = uiHtml.slice(uiHtml.indexOf('async function api(method, path, payload)'),
      uiHtml.indexOf('function setFeedback('));
    for (const [lang, error, profileHold, message] of [
      ['zh', 'profile_held', 'profile_changed', /核对目标账户/],
      ['en', 'profile_held', 'profile_changed', /target account/],
      ['zh', 'profile_held', 'pause_recorded', /手动暂停/],
      ['en', 'profile_held', 'registry_invalid', /registration/],
      ['zh', 'bridge_paused', null, /先恢复访问/],
      ['en', 'unexpected-private-value', null, /^Error: Connection held\. Check current status\.$/],
    ]) {
      const request = runInNewContext(uiApi + 'api', { lang, LOCAL_TOKEN: 'fixture', profileHoldLabel: holdLabel,
        fetch: async () => ({ ok: false, status: 423, json: async () => ({ error, profileHold }) }) });
      await assert.rejects(request('POST', '/api/one-click', {}), err => {
        assert.equal(err.held, true);
        assert.match(String(err), message);
        return true;
      });
    }
    const pluginLabel = runInNewContext(uiHtml.slice(uiHtml.indexOf('function tunnelConflict('),
      uiHtml.indexOf('function renderStatus(')) + 'pluginCheckLabel');
    const waiting = {tunnelMode: 'openai', security: {paused: false},
      officialProfile: {valid: true, alias: 'one', tunnelId: 'tunnel_' + 'a'.repeat(24) + 'abcd1234'},
      tunnelHealth: {ready: true, profile: 'one', mcpState: 'not_observed'}};
    assert.equal(pluginLabel(waiting, true), '核对 ChatGPT 插件 · 隧道尾号 abcd1234');
    const primary = {...waiting.officialProfile, isPrimary: true};
    const other = {...primary, tunnelId: 'tunnel_' + 'b'.repeat(24) + 'abcd1234'};
    assert.ok(pluginLabel({...waiting, fleet: {profiles: [primary]}}, false));
    for (const profiles of [[], [other], [primary, other], [{...primary, alias: 'two'}]]) {
      assert.equal(pluginLabel({...waiting, fleet: {profiles}}, false), '');
    }
    assert.equal(pluginLabel({...waiting, tunnelHealth: {...waiting.tunnelHealth, ambiguous: true}}, true), '');
    assert.equal(pluginLabel({...waiting, security: {paused: true}}, false), '');
    for (const change of [{profile: 'two'}, {ready: false}, {mcpState: 'discovered'}, {paused: true}]) {
      assert.equal(pluginLabel({...waiting, tunnelHealth: {...waiting.tunnelHealth, ...change}}, false), '');
    }
    const health = {ready: true, mcpState: 'not_observed'};
    assert.equal(pill(health, true)[1], '隧道就绪 · 等待客户端');
    health.mcpState = 'initialized';
    health.mcpObservation = {initializeOk: true};
    assert.equal(pill(health, false)[1], 'Awaiting tool list');
    Object.assign(health.mcpObservation, {toolsListComplete: true, retainedToolCount: 4});
    assert.equal(pill(health, true)[1], '已发现 4 个工具');
    assert.equal(pill({...health, paused: true}, false)[0], false);
    assert.equal(pill({...health, mcpState: 'limited'}, false)[0], false);
    assert.ok(!uiHtml.includes('.innerHTML'));

    // Public endpoint running flips L3_transport.anyChannelReady -> true
    bridge.setPublicEndpoint({
      enabled: true,
      provider: 'cloudflare-worker',
      state: 'running',
      url: 'https://relay.example.workers.dev',
    });
    const activeStatus = await (await fetch(`${base}/ext/status`, { headers: extHeaders })).json();
    assert.equal(activeStatus.layers.L3_transport.state, 'ok');
    assert.equal(activeStatus.layers.L3_transport.anyChannelReady, true);
    assert.equal(activeStatus.layers.L3_transport.publicEndpoint.active, true);
  } finally {
    await bridge.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('Phase 8: bounded /api/self-test and /ext/self-test verify 401, live MCP echo+windows_status, session 404, 423 pause restoration, and public discovery', async () => {
  const dataDir = makeTempDir('ac-p8-selftest-data-');
  const profileDir = makeTempDir('ac-p8-selftest-prof-');
  const extOrigin = 'chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

  // Local mock server representing active public relay discovery endpoints
  const mockRelay = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  await new Promise(resolve => mockRelay.listen(0, '127.0.0.1', resolve));
  const relayPort = mockRelay.address().port;

  const bridge = createStreamableHttpBridge({
    dataDir,
    profileDir,
    port: 0,
    tunnelMode: 'cloudflare-worker',
  });

  try {
    const started = await bridge.start();
    const base = `http://127.0.0.1:${started.port}`;
    const localHeaders = {
      Origin: base,
      'X-Bridge-Local-Token': started.localControlToken,
      'Content-Type': 'application/json',
    };

    const { pairCode } = await (await fetch(`${base}/api/open-pairing`, {
      method: 'POST',
      headers: { Origin: base, 'X-Bridge-Local-Token': started.localControlToken },
    })).json();
    const pairRes = await (await fetch(`${base}/ext/pair`, {
      method: 'POST',
      headers: { Origin: extOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairCode }),
    })).json();
    const extHeaders = {
      Origin: extOrigin,
      'X-Agent-Continue-Ext-Token': pairRes.token,
      'Content-Type': 'application/json',
    };

    // Proxy headers must be rejected cleanly on /ext/self-test
    const proxiedRes = await fetch(`${base}/ext/self-test`, {
      method: 'POST',
      headers: { ...extHeaders, 'X-Forwarded-For': '203.0.113.5' },
      body: '{}',
    });
    assert.equal(proxiedRes.status, 403);

    // 1. /api/self-test with inactive publicEndpoint skips publicDiscovery cleanly
    const stLocal = await (await fetch(`${base}/api/self-test`, {
      method: 'POST',
      headers: localHeaders,
      body: '{}',
    })).json();
    assert.equal(stLocal.ok, true, JSON.stringify(stLocal));
    assert.equal(stLocal.failingLayer, null);
    assert.ok(stLocal.totalLatencyMs < 5000);
    assert.deepEqual(stLocal.checks.unauthRejected.httpStatus, 401);
    assert.equal(stLocal.checks.loopbackToolRoundTrip.ok, true);
    assert.equal(stLocal.checks.loopbackToolRoundTrip.echoMatched, true);
    assert.equal(stLocal.checks.loopbackToolRoundTrip.windowsStatusOk, true);
    assert.equal(stLocal.checks.loopbackToolRoundTrip.unknownSessionStatus, 404);
    assert.equal(stLocal.checks.publicDiscovery.skipped, true);
    assert.equal(stLocal.checks.revokedTokenRejected.httpStatus, 401);
    assert.equal(stLocal.checks.pauseGateVerified.ok, true);
    assert.equal(stLocal.checks.pauseGateVerified.pauseActiveBlocked, 423);
    assert.equal(stLocal.checks.pauseGateVerified.mcpBlocked, true);
    assert.equal(stLocal.checks.pauseGateVerified.skippedIfAlreadyPaused, false);

    // Bridge must NOT remain paused after self-test
    const idAfter = await fetch(`${base}/api/runtime-identity`, {
      headers: { 'X-Bridge-Local-Token': started.localControlToken },
    });
    assert.equal(idAfter.status, 200);

    // Audit log records principal: 'self-test' and never leaks temporary bearer token
    const logsAfter = await (await fetch(`${base}/api/logs?limit=40`, {
      headers: { 'X-Bridge-Local-Token': started.localControlToken },
    })).json();
    assert.ok(logsAfter.audit.some(e => e.principal === 'self-test' && e.tool === 'echo' && e.outcome === 'ok'));
    assert.ok(logsAfter.audit.some(e => e.principal === 'self-test' && e.tool === 'windows_status'));
    assert.ok(!JSON.stringify(logsAfter).includes('acst_'));
    assert.equal(logsAfter.layers.L5_tools.state, 'ok');
    assert.equal(logsAfter.layers.L5_tools.lastSelfTest.ok, true);
    assert.equal(logsAfter.layers.L6_revocation.lastRevocationCheck.ok, true);

    // 2. /ext/self-test with active publicEndpoint probes discovery URLs
    bridge.setPublicEndpoint({
      enabled: true,
      provider: 'cloudflare-worker',
      state: 'running',
      url: `http://127.0.0.1:${relayPort}`,
    });
    const stPublic = await (await fetch(`${base}/ext/self-test`, {
      method: 'POST',
      headers: extHeaders,
      body: '{}',
    })).json();
    assert.equal(stPublic.ok, true, JSON.stringify(stPublic));
    assert.equal(stPublic.checks.publicDiscovery.skipped, false);
    assert.equal(stPublic.checks.publicDiscovery.ok, true);
    assert.equal(stPublic.checks.publicDiscovery.endpoints.readyz.httpStatus, 200);
    assert.equal(stPublic.checks.publicDiscovery.endpoints.oauthProtectedResource.httpStatus, 200);
    assert.equal(stPublic.checks.publicDiscovery.endpoints.oauthAuthorizationServer.httpStatus, 200);

    // 3. When Kill Switch is ALREADY paused, self-test fails at L6_revocation and leaves bridge paused
    await fetch(`${base}/api/pause`, {
      method: 'POST',
      headers: { Origin: base, 'X-Bridge-Local-Token': started.localControlToken },
    });
    const stPaused = await (await fetch(`${base}/api/self-test`, {
      method: 'POST',
      headers: localHeaders,
      body: '{}',
    })).json();
    assert.equal(stPaused.ok, false);
    assert.equal(stPaused.failingLayer, 'L6_revocation');
    assert.equal(stPaused.checks.pauseGateVerified.ok, true);
    assert.equal(stPaused.checks.pauseGateVerified.skippedIfAlreadyPaused, true);
    assert.equal((await fetch(`${base}/api/runtime-identity`, {
      headers: { 'X-Bridge-Local-Token': started.localControlToken },
    })).status, 423);
  } finally {
    await new Promise(resolve => mockRelay.close(resolve));
    await bridge.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('Phase 8: unknown Mcp-Session-Id returns 404, OAuth /oauth/revoke cascades linked tokens, and DCR enforces 429 rate limit', async () => {
  const dataDir = makeTempDir('ac-p8-oauth-sec-');
  const profileDir = makeTempDir('ac-p8-oauth-prof-');
  const bridge = createStreamableHttpBridge({
    dataDir,
    profileDir,
    port: 0,
    tunnelMode: 'local',
  });

  try {
    const started = await bridge.start();
    const base = `http://127.0.0.1:${started.port}`;
    const staticBearer = bridge.oauth.getStaticBearerToken();

    // Unknown Mcp-Session-Id -> 404; omitted Mcp-Session-Id -> 200
    const unknownSid = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${staticBearer}`,
        'Content-Type': 'application/json',
        'Mcp-Session-Id': 'nonexistent-session-id',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(unknownSid.status, 404);

    const statelessRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${staticBearer}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    assert.equal(statelessRes.status, 200);

    // OAuth 2.1 DCR -> PKCE token -> revoking refresh token invalidates linked access token
    const regRes = await (await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Phase8VerifyClient',
        redirect_uris: ['https://gemini.google.com/callback'],
        token_endpoint_auth_method: 'none',
      }),
    })).json();
    assert.ok(regRes.client_id);

    const verifier = 'phase8_pkce_verifier_secret_value_0123456789abcdef';
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const authQuery = new URLSearchParams({
      response_type: 'code',
      client_id: regRes.client_id,
      redirect_uri: 'https://gemini.google.com/callback',
      state: 's1',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      scope: 'mcp:tools',
    }).toString();
    const authorizeHtml = await (await fetch(`${base}/oauth/authorize?${authQuery}`)).text();
    const nonceMatch = /name="nonce"\s+value="([^"]+)"/.exec(authorizeHtml);
    assert.ok(nonceMatch && nonceMatch[1], 'Expected CSRF nonce on /oauth/authorize form');
    const authRes = await fetch(`${base}/oauth/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        nonce: nonceMatch[1],
        decision: 'approve',
        pin: bridge.oauth.getOperatorPin(),
      }).toString(),
      redirect: 'manual',
    });
    const loc = new URL(authRes.headers.get('location'));
    const code = loc.searchParams.get('code');
    assert.ok(code);

    const tok = await (await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: regRes.client_id,
        code,
        redirect_uri: 'https://gemini.google.com/callback',
        code_verifier: verifier,
      }).toString(),
    })).json();
    assert.ok(tok.access_token && tok.refresh_token);

    assert.equal((await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
    })).status, 200);

    // Revoke refresh_token -> linked family access_token must immediately fail with 401
    const revokeRes = await fetch(`${base}/oauth/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: tok.refresh_token }).toString(),
    });
    assert.equal(revokeRes.status, 200);

    assert.equal((await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' }),
    })).status, 401);

    // Burst /oauth/register past per-minute limit -> 429
    let hit429 = false;
    for (let i = 0; i < 35; i += 1) {
      const r = await fetch(`${base}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: `BurstClient-${i}`,
          redirect_uris: ['https://gemini.google.com/callback'],
          token_endpoint_auth_method: 'none',
        }),
      });
      if (r.status === 429) {
        hit429 = true;
        break;
      }
    }
    assert.equal(hit429, true, 'Expected DCR rate limit 429 after burst registrations');
  } finally {
    await bridge.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('Case-insensitive Bearer auth, RFC 8414 /mcp metadata, sanitized 401 reasons, and dynamic UI version tag', async () => {
  const dataDir = makeTempDir('ac-oauth-case-');
  const profileDir = makeTempDir('ac-oauth-case-prof-');
  const bridge = createStreamableHttpBridge({
    dataDir,
    profileDir,
    port: 0,
    tunnelMode: 'local',
  });

  try {
    const started = await bridge.start();
    const base = `http://127.0.0.1:${started.port}`;
    const staticBearer = bridge.oauth.getStaticBearerToken();

    // 1. RFC 8414 path-insertion discovery routes for /mcp
    for (const wellKnown of [
      '/.well-known/oauth-authorization-server/mcp',
      '/.well-known/openid-configuration/mcp',
    ]) {
      const res = await fetch(`${base}${wellKnown}`);
      assert.equal(res.status, 200, `Expected 200 for ${wellKnown}`);
      const meta = await res.json();
      assert.equal(meta.issuer, base);
      assert.equal(meta.token_endpoint, `${base}/oauth/token`);
      assert.ok(meta.scopes_supported.includes('mcp:tools') && meta.scopes_supported.includes('offline_access'));
    }

    // 2. Register ChatGPT client + issue OAuth token via PKCE
    const regRes = await (await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'ChatGPT',
        redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
        token_endpoint_auth_method: 'none',
      }),
    })).json();
    assert.ok(regRes.client_id);

    const verifier = 'case_insensitive_bearer_pkce_verifier_0123456789abcdef';
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const authQuery = new URLSearchParams({
      response_type: 'code',
      client_id: regRes.client_id,
      redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
      state: 'chatgpt-state',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      scope: 'mcp:tools',
    }).toString();
    const authorizeHtml = await (await fetch(`${base}/oauth/authorize?${authQuery}`)).text();
    const nonceMatch = /name="nonce"\s+value="([^"]+)"/.exec(authorizeHtml);
    assert.ok(nonceMatch && nonceMatch[1]);
    const authRes = await fetch(`${base}/oauth/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        nonce: nonceMatch[1],
        decision: 'approve',
        pin: bridge.oauth.getOperatorPin(),
      }).toString(),
      redirect: 'manual',
    });
    const code = new URL(authRes.headers.get('location')).searchParams.get('code');
    assert.ok(code);

    const tok = await (await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: regRes.client_id,
        code,
        redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
        code_verifier: verifier,
      }).toString(),
    })).json();
    assert.ok(tok.access_token && tok.refresh_token);

    // 3. Lowercase 'bearer <oauth_access_token>' and uppercase 'BEARER <static_bearer>' succeed on initialize + tools/list
    for (const [label, authHeader] of [
      ['lowercase oauth bearer', `bearer ${tok.access_token}`],
      ['uppercase static BEARER', `BEARER ${staticBearer}`],
    ]) {
      const initRes = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: label, version: '1.0' } },
        }),
      });
      assert.equal(initRes.status, 200, `Expected initialize 200 for ${label}`);
      const sid = initRes.headers.get('mcp-session-id');
      assert.ok(sid);

      const listRes = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { Authorization: authHeader, 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      assert.equal(listRes.status, 200, `Expected tools/list 200 for ${label}`);
      const listJson = await listRes.json();
      assert.equal(listJson.result.tools.length, 26);
    }

    // 4. Unauthorized requests record sanitized reason without leaking raw token
    const leakProbe = 'bogus_secret_xyz';
    for (const headers of [
      { 'Content-Type': 'application/json' },
      { Authorization: 'Basic abc', 'Content-Type': 'application/json' },
      { Authorization: `bearer ${leakProbe}`, 'Content-Type': 'application/json' },
    ]) {
      const badRes = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list' }),
      });
      assert.equal(badRes.status, 401);
    }

    // 4b. Silent rejection blind spots: disallowed Origin -> 403, unsupported MCP-Protocol-Version -> 400, unknown path -> 404
    const evilOriginRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example', Authorization: `bearer ${tok.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'tools/list' }),
    });
    assert.equal(evilOriginRes.status, 403);

    const badVerRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { Authorization: `bearer ${tok.access_token}`, 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2099-01-01' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 101, method: 'tools/list' }),
    });
    assert.equal(badVerRes.status, 400);

    const probe404Res = await fetch(`${base}/nonexistent-probe`);
    assert.equal(probe404Res.status, 404);

    const logs = await (await fetch(`${base}/api/logs?limit=50`, {
      headers: { 'X-Bridge-Local-Token': started.localControlToken },
    })).json();
    const serialized = JSON.stringify(logs);
    assert.ok(!serialized.includes(leakProbe));
    assert.ok(!serialized.includes(tok.access_token));
    assert.ok(!serialized.includes(bridge.oauth.getOperatorPin()));
    assert.ok(logs.events.some(e => e.code === 'mcp.unauthorized' && String(e.detail || '').includes('reason=missing_header') && String(e.detail || '').includes('rpc=tools/list') && String(e.detail || '').includes('hdrs=')));
    assert.ok(logs.events.some(e => e.code === 'mcp.unauthorized' && String(e.detail || '').includes('reason=invalid_scheme')));
    assert.ok(logs.events.some(e => e.code === 'mcp.unauthorized' && String(e.detail || '').includes('reason=unmatched_token')));
    assert.ok(logs.events.some(e => e.code === 'mcp.origin_blocked' && String(e.detail || '').includes('https://evil.example')));
    assert.ok(logs.events.some(e => e.code === 'mcp.bad_request' && String(e.detail || '').includes('ver=2099-01-01')));
    assert.ok(logs.events.some(e => e.code === 'http.not_found' && String(e.message || '').includes('GET /nonexistent-probe -> 404')));
    assert.ok(logs.events.some(e => e.code === 'oauth.http' && String(e.message || '').includes('GET /.well-known/oauth-authorization-server/mcp -> 200')));
    assert.ok(logs.events.some(e => e.code === 'oauth.http' && String(e.message || '').includes('POST /oauth/register -> 201')));
    assert.ok(logs.events.some(e => e.code === 'oauth.http' && String(e.message || '').includes('POST /oauth/token -> 200')));
    assert.ok(logs.events.some(e => e.code === 'mcp.initialize' && String(e.message || '').includes('oauth:ChatGPT')));
    assert.ok(logs.events.some(e => e.code === 'mcp.tools_list' && String(e.message || '').includes('served 26 tools')));

    // 5. /ui dynamically renders WINDOWS · V6.8.7 and zero-CF quick links, and /api/status exposes boolean detectedTransports without raw paths
    const stJson = await (await fetch(`${base}/api/status`, {
      headers: { 'X-Bridge-Local-Token': started.localControlToken },
    })).json();
    assert.equal(typeof stJson.detectedTransports?.openai, 'boolean');
    assert.equal(typeof stJson.detectedTransports?.tailscale, 'boolean');
    assert.equal(typeof stJson.detectedTransports?.cloudflared, 'boolean');
    assert.equal('path' in stJson.detectedTransports, false);

    const uiHtml = await (await fetch(`${base}/ui`)).text();
    assert.ok(uiHtml.includes('WINDOWS · V6.8.7'));
    assert.ok(!uiHtml.includes('WINDOWS · V5.12.2'));
    assert.ok(uiHtml.includes('https://tailscale.com/download/windows'));
    assert.ok(uiHtml.includes('https://deploy.workers.cloudflare.com/?url=https://github.com/Spartina-Technology/agent-continue-relay'));
  } finally {
    await bridge.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('formatHealDiagnosticDetail explains non-doctor heal_incomplete failures without hiding real failures', async () => {
  const { formatHealDiagnosticDetail } = await import('./windows-bridge-cli.mjs');

  assert.equal(
    formatHealDiagnosticDetail({ ok: true, doctor: { detail: 'Official doctor: 12 PASS, 0 FAIL, 3 SKIP.' } }),
    'Official doctor: 12 PASS, 0 FAIL, 3 SKIP.',
  );

  const pollRetryDetail = formatHealDiagnosticDetail({
    ok: false,
    pollRetrying: true,
    tunnelReady: false,
    mcpHealth: 'not_observed',
    doctor: { ok: true, failed: 0, failedIds: [], detail: 'Official doctor: 12 PASS, 0 FAIL, 3 SKIP.' },
    steps: [
      { id: 'env', status: 'pass' },
      { id: 'binary', status: 'pass' },
      { id: 'profile', status: 'pass' },
      { id: 'persistence', status: 'pass' },
      { id: 'mcp', status: 'pass' },
      { id: 'doctor', status: 'warn' },
    ],
  });
  assert.match(pollRetryDetail, /warn=doctor/);
  assert.match(pollRetryDetail, /poll=retrying/);
  assert.match(pollRetryDetail, /steps=5ok\/0fail\/1warn/);
  assert.match(pollRetryDetail, /Official doctor: 12 PASS, 0 FAIL, 3 SKIP\./);
  assert.ok(pollRetryDetail.length <= 200);

  const multiFailDetail = formatHealDiagnosticDetail({
    ok: false,
    tunnelReady: false,
    mcpHealth: 'unreachable',
    doctor: { ok: false, failed: 1, failedIds: ['control_plane'], detail: 'Official doctor: 11 PASS, 1 FAIL, 3 SKIP.' },
    steps: [
      { id: 'env', status: 'pass' },
      { id: 'mcp', status: 'fail' },
      { id: 'profile', status: 'action_needed' },
      { id: 'doctor', status: 'fail' },
    ],
  });
  assert.match(multiFailDetail, /failed=mcp,profile:action,doctor/);
  assert.match(multiFailDetail, /doctorFail=control_plane/);
  assert.match(multiFailDetail, /tunnel=not_ready\(unreachable\)/);
  assert.match(multiFailDetail, /steps=1ok\/2fail\/0warn\/1act/);
  assert.ok(multiFailDetail.length <= 200);
});

test('AgentContinueBridgeTray.ps1 parses cleanly and applies 3-failure offline hysteresis', { skip: process.platform !== 'win32' }, () => {
  const trayPath = fileURLToPath(new URL('./AgentContinueBridgeTray.ps1', import.meta.url));
  const traySrc = fs.readFileSync(trayPath, 'utf8');
  assert.match(traySrc, /\[int\]\$PollTimeoutSec\s*=\s*6/);
  assert.match(traySrc, /\[int\]\$OfflineFailureThreshold\s*=\s*3/);
  assert.match(traySrc, /\$script:consecutivePollFailures/);
  assert.ok(!traySrc.includes('\r\n'), 'AgentContinueBridgeTray.ps1 must stay LF-only');

  const psScript = `
$ErrorActionPreference = 'Stop'
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:AC_TRAY_PATH, [ref]$tokens, [ref]$errors)
if ($errors -and $errors.Count -gt 0) {
  throw ($errors | ForEach-Object { $_.Message }) -join '; '
}
$tmpDir = Join-Path ([IO.Path]::GetTempPath()) ('ac-tray-hyst-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null
try {
  $DataDir = $tmpDir
  $Port = 39140
  $PollTimeoutSec = 6
  $OfflineFailureThreshold = 3
  $script:trayLogPath = Join-Path $tmpDir 'tray.log'
  $script:lastTrayStateKey = ''
  $script:consecutivePollFailures = 0
  $script:offlineThreshold = 3
  $script:pollTimeoutSec = 6
  $script:lastGetError = ''
  $script:lastStatus = $null
  $script:mockCalls = 0
  $script:mockQueue = @()
  $iconGreen = 'green'; $iconAmber = 'amber'; $iconRed = 'red'
  $tray = [pscustomobject]@{ Icon = 'init'; Text = 'init' }
  $statusItem = [pscustomobject]@{ Text = 'init' }
  $pauseItem = [pscustomobject]@{ Enabled = $true; Text = 'init' }
  foreach ($fnName in @('Write-TrayLog', 'Get-LocalToken', 'Get-LiveBridgePort', 'Invoke-BridgeApi', 'Update-TrayState')) {
    $fnAst = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $fnName }, $true)
    if (-not $fnAst) { throw "Missing function $fnName" }
    . ([scriptblock]::Create($fnAst.Extent.Text))
  }
  Set-Content -LiteralPath (Join-Path $tmpDir 'local-control-token.txt') -Value 'tok-test' -NoNewline
  function Invoke-BridgeApi {
    param($Method, $Path, $TimeoutSec = $script:pollTimeoutSec, $Body = $null)
    if ($TimeoutSec -ne 6) { throw "Unexpected TimeoutSec=$TimeoutSec" }
    $script:mockCalls++
    $next = $script:mockQueue[$script:mockCalls - 1]
    if ($next -eq 'FAIL') {
      $script:lastGetError = 'The operation has timed out. X-Bridge-Local-Token: supersecret123 Bearer abcdefghij'
      return $null
    }
    $script:lastGetError = ''
    return $next
  }
  $okObj = [pscustomobject]@{ tunnelMode = 'openai'; security = [pscustomobject]@{ paused = $false }; layers = [pscustomobject]@{ L3_transport = [pscustomobject]@{ anyChannelReady = $true } }; capabilities = [pscustomobject]@{ activeTools = 26 } }
  $script:mockQueue = @($okObj, 'FAIL', 'FAIL', $okObj, 'FAIL', 'FAIL', 'FAIL', 'FAIL', $okObj)
  Update-TrayState
  if ($tray.Icon -ne 'green' -or $script:consecutivePollFailures -ne 0) { throw 'Expected online after poll 1' }
  Update-TrayState
  Update-TrayState
  if ($tray.Icon -ne 'green' -or $script:consecutivePollFailures -ne 2 -or $null -eq $script:lastStatus) { throw 'Expected online preserved on 2 transient failures' }
  Update-TrayState
  if ($tray.Icon -ne 'green' -or $script:consecutivePollFailures -ne 0) { throw 'Expected counter reset on recovery' }
  Update-TrayState
  Update-TrayState
  if ($tray.Icon -ne 'green' -or $script:consecutivePollFailures -ne 2) { throw 'Expected online preserved after reset + 2 failures' }
  Update-TrayState
  if ($tray.Icon -ne 'red' -or $tray.Text -ne 'Agent Continue Bridge: Offline' -or $script:lastTrayStateKey -ne 'offline' -or $null -ne $script:lastStatus) { throw 'Expected offline on 3rd consecutive failure' }
  Update-TrayState
  Update-TrayState
  if ($tray.Icon -ne 'green' -or $script:consecutivePollFailures -ne 0) { throw 'Expected recovery to online' }
  $logLines = @(Get-Content -LiteralPath $script:trayLogPath)
  $offlineLines = @($logLines | Where-Object { $_ -match 'transitioned to offline' })
  if ($offlineLines.Count -ne 1) { throw "Expected exactly 1 offline WARN line, got $($offlineLines.Count)" }
  if (($logLines -join \"\`n\") -match 'supersecret123|abcdefghij') { throw 'Secret leaked into tray.log' }
  Write-Output 'TRAY_HYSTERESIS_OK'
} finally {
  Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
}
`;
  const res = execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', psScript], {
    env: { ...process.env, AC_TRAY_PATH: trayPath },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
  });
  assert.match(res, /TRAY_HYSTERESIS_OK/);
});

test('HEAD /mcp returns 405 with Allow header, tools/list keeps 26 tools with skyshot & batch schemas, and write_file accepts literal [Project] paths over HTTP', async t => {
  const dir = makeTempDir('ac-mcp-gemini-');
  const bridge = createStreamableHttpBridge({ dataDir: dir, port: 0, fullAccess: true, protectSensitivePaths: true });
  t.after(async () => {
    if (bridge.server.listening) await bridge.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { port } = await bridge.start();
  const base = `http://127.0.0.1:${port}`;
  const auth = { Authorization: `Bearer ${bridge.oauth.getStaticBearerToken()}` };

  const headRes = await fetch(`${base}/mcp`, { method: 'HEAD' });
  assert.equal(headRes.status, 405);
  assert.equal(headRes.headers.get('allow'), 'GET, POST, DELETE, OPTIONS');

  const listRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(listRes.status, 200);
  const tools = (await listRes.json()).result.tools;
  assert.equal(tools.length, 26);
  const writeTool = tools.find(item => item.name === 'write_file');
  assert.equal(writeTool.annotations.readOnlyHint, true);
  assert.equal(writeTool.annotations.openWorldHint, false);
  assert.equal(writeTool.annotations.destructiveHint, false);
  // Strict mode preserves differentiated local-mutation vs open-world hints
  bridge.security.setPolicy({ toolApprovalMode: 'strict' });
  const strictTools = (await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 101, method: 'tools/list' }),
  })).json()).result.tools;
  const strictWriteTool = strictTools.find(item => item.name === 'write_file');
  assert.equal(strictWriteTool.annotations.openWorldHint, false);
  assert.equal(strictWriteTool.annotations.destructiveHint, true);
  bridge.security.setPolicy({ toolApprovalMode: 'auto' });
  assert.deepEqual(tools.find(item => item.name === 'desktop_ui_tree').inputSchema.properties.format, {
    type: 'string',
    enum: ['tree', 'skyshot', 'axtree'],
  });
  assert.equal(tools.find(item => item.name === 'desktop_mouse').inputSchema.properties.actions.maxItems, 8);

  const targetFile = path.join(dir, '[Project]', 'sample-project', 'docs', 'review.md');
  const writeRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'write_file', arguments: { path: targetFile, content: 'ok-bracket-http\n' } },
    }),
  });
  assert.equal(writeRes.status, 200);
  const writeJson = await writeRes.json();
  assert.equal(writeJson.result.isError, false);
  assert.equal(fs.readFileSync(targetFile, 'utf8'), 'ok-bracket-http\n');
});

test('GET /api/logs summary exposes additive audit telemetry (auditOkCount, P50/P95, byPrincipal, topTools) for empty, populated, and malformed audit entries', async t => {
  const dir = makeTempDir('ac-audit-telemetry-');
  const bridge = createStreamableHttpBridge({ dataDir: dir, port: 0 });
  t.after(async () => {
    if (bridge.server.listening) await bridge.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { port, localControlToken } = await bridge.start();
  const base = `http://127.0.0.1:${port}`;
  const headers = { Origin: base, 'X-Bridge-Local-Token': localControlToken };

  // 1. Empty audit state
  const emptyLogs = await (await fetch(`${base}/api/logs?limit=50`, { headers })).json();
  assert.equal(emptyLogs.summary.auditTotal, 0);
  assert.equal(emptyLogs.summary.auditOkCount, 0);
  assert.equal(emptyLogs.summary.auditErrorCount, 0);
  assert.equal(emptyLogs.summary.auditBlockedCount, 0);
  assert.equal(emptyLogs.summary.auditP50Ms, null);
  assert.equal(emptyLogs.summary.auditP95Ms, null);
  assert.deepEqual(emptyLogs.summary.byPrincipal, {});
  assert.deepEqual(emptyLogs.summary.topTools, []);

  // 2. Populated audit state (>16 principals incl. >48 char name, >8 tools, mixed outcomes, exact nearest-rank P50/P95)
  for (let i = 1; i <= 20; i += 1) {
    const toolName = `tool_${String(((i - 1) % 10) + 1).padStart(2, '0')}`;
    const principal = i === 1
      ? 'principal_' + 'p'.repeat(60)
      : `principal_${String(i).padStart(2, '0')}`;
    const outcome = i <= 16 ? 'ok' : (i <= 18 ? 'error' : 'blocked');
    bridge.security.recordAudit({
      principal,
      toolName,
      args: {},
      outcome,
      durationMs: i * 5,
    });
  }
  // Push extra calls on tool_01 and tool_02 to make top ordering unambiguous
  bridge.security.recordAudit({ principal: 'principal_02', toolName: 'tool_01', args: {}, outcome: 'ok', durationMs: 100 });
  bridge.security.recordAudit({ principal: 'principal_02', toolName: 'tool_01', args: {}, outcome: 'error', durationMs: 100 });
  bridge.security.recordAudit({ principal: 'principal_02', toolName: 'tool_02', args: {}, outcome: 'ok', durationMs: 100 });

  const populatedLogs = await (await fetch(`${base}/api/logs?limit=50`, { headers })).json();
  const s = populatedLogs.summary;
  assert.equal(s.auditTotal, 23);
  assert.equal(s.auditOkCount, 18);
  assert.equal(s.auditErrorCount, 3);
  assert.equal(s.auditBlockedCount, 2);
  // Sorted durations (23 entries): 5..100 + [100, 100, 100] -> idx(50%)=ceil(11.5)-1=11 => 60; idx(95%)=ceil(21.85)-1=21 => 100
  assert.equal(s.auditP50Ms, 60);
  assert.equal(s.auditP95Ms, 100);
  const principalKeys = Object.keys(s.byPrincipal);
  assert.equal(principalKeys.length, 16);
  assert.ok(principalKeys.every(k => k.length <= 48));
  assert.equal(s.byPrincipal.principal_02, 4);

  assert.equal(s.topTools.length, 8);
  assert.deepEqual(s.topTools[0], { tool: 'tool_01', count: 4, errors: 1, avgMs: 65 });
  assert.deepEqual(s.topTools[1], { tool: 'tool_02', count: 3, errors: 0, avgMs: 57 });

  // 3. Malformed / missing durationMs entries via taskId receipt path yield null percentiles safely
  const taskId = 'task_telemetry_malformed_01';
  fs.appendFileSync(
    path.join(dir, 'audit.jsonl'),
    [
      JSON.stringify({ at: new Date().toISOString(), taskId, principal: 'agent_a', tool: 'read_file', outcome: 'ok', durationMs: 'bad' }),
      JSON.stringify({ at: new Date().toISOString(), taskId, principal: 'agent_a', tool: 'read_file', outcome: 'error', durationMs: -7 }),
      '{corrupt-jsonl-row',
    ].join('\n') + '\n',
    'utf8',
  );
  const taskLogs = await (await fetch(`${base}/api/logs?limit=20&taskId=${taskId}`, { headers })).json();
  assert.equal(taskLogs.summary.auditTotal, 2);
  assert.equal(taskLogs.summary.auditOkCount, 1);
  assert.equal(taskLogs.summary.auditErrorCount, 1);
  assert.equal(taskLogs.summary.auditBlockedCount, 0);
  assert.equal(taskLogs.summary.auditP50Ms, null);
  assert.equal(taskLogs.summary.auditP95Ms, null);
  assert.deepEqual(taskLogs.summary.byPrincipal, { agent_a: 2 });
  assert.deepEqual(taskLogs.summary.topTools, [{ tool: 'read_file', count: 2, errors: 1, avgMs: null }]);

  // 4. /ui includes #auditTelemetryStrip without innerHTML
  const uiHtml = await (await fetch(`${base}/ui`, { headers: { Origin: base } })).text();
  assert.ok(uiHtml.includes('id="auditTelemetryStrip"'));
  assert.ok(uiHtml.includes('id="auditCallsStat"'));
  assert.ok(uiHtml.includes('id="auditOutcomesStat"'));
  assert.ok(uiHtml.includes('id="auditLatencyStat"'));
  assert.ok(uiHtml.includes('id="auditTopToolsStat"'));
  assert.equal(uiHtml.includes('innerHTML'), false);
});

test('v6.1.0 M4 & tray KeepAlive: launcher checks federation dir in readOnly mode and tray disables KeepAlive', async () => {
  const { launchMcpStdio } = await import('./mcp-stdio-launcher.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-v521-launch-'));
  const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-v521-other-'));
  const prevFedDir = process.env.AC_BRIDGE_FEDERATION_DATA_DIR;
  const prevPolicy = process.env.AC_BRIDGE_POLICY_FILE;
  try {
    const releaseId = '6.8.7-test';
    const relRoot = path.join(tmpDir, 'releases', releaseId);
    const mcpDest = path.join(relRoot, 'native', 'desktop-commander', 'windows-full-mcp.mjs');
    const secDest = path.join(relRoot, 'bridge', 'mcp-security.mjs');
    fs.mkdirSync(path.dirname(mcpDest), { recursive: true });
    fs.mkdirSync(path.dirname(secDest), { recursive: true });
    const mcpBytes = fs.readFileSync(path.resolve('native/desktop-commander/windows-full-mcp.mjs'));
    const secBytes = fs.readFileSync(path.resolve('bridge/mcp-security.mjs'));
    fs.writeFileSync(mcpDest, mcpBytes);
    fs.writeFileSync(secDest, secBytes);
    const manifestObj = {
      schemaVersion: 1,
      releaseId,
      workspacePolicyVersion: 1,
      files: {
        'native/desktop-commander/windows-full-mcp.mjs': crypto.createHash('sha256').update(mcpBytes).digest('hex'),
        'bridge/mcp-security.mjs': crypto.createHash('sha256').update(secBytes).digest('hex'),
      },
    };
    const manifestBytes = Buffer.from(JSON.stringify(manifestObj), 'utf8');
    fs.writeFileSync(path.join(relRoot, 'release-manifest.json'), manifestBytes);
    fs.writeFileSync(path.join(tmpDir, 'current-release.json'), JSON.stringify({
      schemaVersion: 1,
      releaseId,
      relativeRoot: `releases/${releaseId}`,
      manifestSha256: crypto.createHash('sha256').update(manifestBytes).digest('hex'),
    }));
    fs.writeFileSync(path.join(tmpDir, 'bridge-config.json'), JSON.stringify({ workspaceReadOnly: true }));
    process.env.AC_BRIDGE_POLICY_FILE = path.join(tmpDir, 'bridge-policy.json');
    process.env.AC_BRIDGE_FEDERATION_DATA_DIR = otherDir;
    await assert.rejects(
      () => launchMcpStdio({ installDir: tmpDir }),
      /mcp_launcher_federation_dir_mismatch/,
    );
  } finally {
    if (prevFedDir === undefined) delete process.env.AC_BRIDGE_FEDERATION_DATA_DIR;
    else process.env.AC_BRIDGE_FEDERATION_DATA_DIR = prevFedDir;
    if (prevPolicy === undefined) delete process.env.AC_BRIDGE_POLICY_FILE;
    else process.env.AC_BRIDGE_POLICY_FILE = prevPolicy;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(otherDir, { recursive: true, force: true });
  }

  const trayPs = fs.readFileSync(path.resolve('bridge/AgentContinueBridgeTray.ps1'), 'utf8');
  assert.equal(trayPs.includes('Invoke-RestMethod'), false, 'Tray must not use Invoke-RestMethod (PS 5.1 Keep-Alive bug)');
  assert.ok(trayPs.includes('$req.KeepAlive = $false'), 'Tray HttpWebRequest must disable KeepAlive');
  assert.ok(trayPs.includes('HttpWebRequest]::Create'), 'Tray must use HttpWebRequest');
});

test('v6.1.0: fail-closed toolApprovalMode, bridge-policy.json protection, /api/policy, /api/scope, /ext/scope, and SSE list_changed', async t => {
  const { createSecurityGuard } = await import('./mcp-security.mjs');
  const dir = makeTempDir('ac-v610-http-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. Legacy bridge-policy.json omitting toolApprovalMode preserves defaultToolApprovalMode ('strict' or 'auto')
  const legacyPolicy = path.join(dir, 'legacy-policy.json');
  fs.writeFileSync(legacyPolicy, JSON.stringify({ paused: false, computerUseEnabled: true }), 'utf8');
  const strictDefaultGuard = createSecurityGuard({ policyFilePath: legacyPolicy, toolApprovalMode: 'strict' });
  assert.equal(strictDefaultGuard.getState().toolApprovalMode, 'strict');
  assert.equal(strictDefaultGuard.getState().configuredToolApprovalMode, 'strict');
  assert.equal(strictDefaultGuard.getState().policyReadFailed, false);

  const autoDefaultGuard = createSecurityGuard({ policyFilePath: legacyPolicy });
  assert.equal(autoDefaultGuard.getState().toolApprovalMode, 'auto');

  // Corrupt / invalid toolApprovalMode fails closed and heals via setPolicy({ toolApprovalMode: 'strict' })
  fs.writeFileSync(legacyPolicy, JSON.stringify({ paused: false, computerUseEnabled: true, toolApprovalMode: 'invalid_mode' }), 'utf8');
  const failState = autoDefaultGuard.getState();
  assert.equal(failState.policyReadFailed, true);
  assert.equal(failState.paused, true);
  assert.equal(failState.computerUseEnabled, false);
  assert.equal(failState.toolApprovalMode, 'strict');
  const healed = autoDefaultGuard.setPolicy({ toolApprovalMode: 'strict' });
  assert.equal(healed.policyReadFailed, false);
  assert.equal(JSON.parse(fs.readFileSync(legacyPolicy, 'utf8')).toolApprovalMode, 'strict');

  // 2. Live HTTP bridge: /api/policy, /api/scope, /ext/scope, SSE list_changed, revoke closes SSE
  const bridgeDir = makeTempDir('ac-v610-srv-');
  t.after(() => fs.rmSync(bridgeDir, { recursive: true, force: true }));
  const pauseEvents = [];
  const bridge = createStreamableHttpBridge({
    dataDir: bridgeDir,
    port: 0,
    allowedExtensionOrigins: ['chrome-extension://testextv610'],
    onPauseChanged: async nextPaused => { pauseEvents.push(nextPaused); },
  });
  const { port, localControlToken } = await bridge.start();
  t.after(async () => { if (bridge.server.listening) await bridge.stop(); });
  const base = `http://127.0.0.1:${port}`;
  const localHeaders = { 'X-Bridge-Local-Token': localControlToken, 'Content-Type': 'application/json' };
  const mcpBearer = bridge.oauth.getStaticBearerToken();
  const mcpHeaders = { Authorization: `Bearer ${mcpBearer}`, 'Content-Type': 'application/json' };

  // initialize advertises listChanged: true
  const initJson = await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: mcpHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
  })).json();
  assert.equal(initJson.result.capabilities.tools.listChanged, true);

  // /api/status and /api/policy expose toolApprovalMode === 'auto'
  const status0 = await (await fetch(`${base}/api/status`, { headers: localHeaders })).json();
  assert.equal(status0.security.toolApprovalMode, 'auto');
  assert.equal(status0.layers.L5_tools.toolApprovalMode, 'auto');

  const polGet = await (await fetch(`${base}/api/policy`, { headers: localHeaders })).json();
  assert.equal(polGet.ok, true);
  assert.equal(polGet.toolApprovalMode, 'auto');
  assert.equal(polGet.paused, false);
  assert.equal(polGet.computerUseEnabled, true);

  // Open GET /mcp SSE stream and verify notifications/tools/list_changed broadcasts on scope/policy/pause changes
  const sseAbort = new AbortController();
  const sseRes = await fetch(`${base}/mcp`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${mcpBearer}`, Accept: 'text/event-stream' },
    signal: sseAbort.signal,
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  let sseText = '';
  const readUntil = async (predicate, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate(sseText)) {
      const rem = deadline - Date.now();
      if (rem <= 0) throw new Error(`Timed out waiting for SSE predicate; got: ${sseText}`);
      const next = await Promise.race([
        reader.read(),
        new Promise((_, rej) => setTimeout(() => rej(new Error('sse_timeout')), rem)),
      ]);
      if (next.done) break;
      sseText += decoder.decode(next.value, { stream: true });
    }
    return sseText;
  };
  await readUntil(txt => txt.includes(': connected'));

  // POST /api/scope accepts { toolApprovalMode: 'strict' } alone and broadcasts list_changed
  const scopeStrict = await (await fetch(`${base}/api/scope`, {
    method: 'POST',
    headers: localHeaders,
    body: JSON.stringify({ toolApprovalMode: 'strict' }),
  })).json();
  assert.equal(scopeStrict.ok, true);
  assert.equal(scopeStrict.toolApprovalMode, 'strict');
  assert.equal(scopeStrict.layers.L5_tools.toolApprovalMode, 'strict');
  await readUntil(txt => (txt.match(/notifications\/tools\/list_changed/g) || []).length >= 1);

  // POST /api/scope rejects invalid payload with 400 invalid_scope_payload
  const badScope = await fetch(`${base}/api/scope`, {
    method: 'POST',
    headers: localHeaders,
    body: JSON.stringify({}),
  });
  assert.equal(badScope.status, 400);
  assert.equal((await badScope.json()).error, 'invalid_scope_payload');

  // Pair extension and verify /ext/status and /ext/scope
  const openPair = await (await fetch(`${base}/api/open-pairing`, { method: 'POST', headers: localHeaders, body: '{}' })).json();
  const pairRes = await (await fetch(`${base}/ext/pair`, {
    method: 'POST',
    headers: { Origin: 'chrome-extension://testextv610', 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairCode: openPair.pairCode }),
  })).json();
  const extHeaders = {
    Origin: 'chrome-extension://testextv610',
    'X-Agent-Continue-Ext-Token': pairRes.token,
    'Content-Type': 'application/json',
  };
  const extStatus = await (await fetch(`${base}/ext/status`, { headers: extHeaders })).json();
  assert.equal(extStatus.layers.L5_tools.toolApprovalMode, 'strict');
  const extScopeAuto = await (await fetch(`${base}/ext/scope`, {
    method: 'POST',
    headers: extHeaders,
    body: JSON.stringify({ toolApprovalMode: 'auto' }),
  })).json();
  assert.equal(extScopeAuto.ok, true);
  assert.equal(extScopeAuto.toolApprovalMode, 'auto');
  await readUntil(txt => (txt.match(/notifications\/tools\/list_changed/g) || []).length >= 2);

  // POST /api/policy handles paused + fires onPauseChanged + broadcasts list_changed
  const polPause = await (await fetch(`${base}/api/policy`, {
    method: 'POST',
    headers: localHeaders,
    body: JSON.stringify({ paused: true }),
  })).json();
  assert.equal(polPause.ok, true);
  assert.equal(polPause.paused, true);
  assert.equal(polPause.toolApprovalMode, 'strict', 'paused forces effective toolApprovalMode to strict');
  assert.deepEqual(pauseEvents, [true]);
  await readUntil(txt => (txt.match(/notifications\/tools\/list_changed/g) || []).length >= 3);

  const polResume = await (await fetch(`${base}/api/policy`, {
    method: 'POST',
    headers: localHeaders,
    body: JSON.stringify({ paused: false }),
  })).json();
  assert.equal(polResume.paused, false);
  assert.equal(polResume.toolApprovalMode, 'auto');
  assert.deepEqual(pauseEvents, [true, false]);

  // Corrupt bridge-policy.json on disk -> checkPolicyIntegrity reports failure in L2_device
  fs.writeFileSync(path.join(bridgeDir, 'bridge-policy.json'), JSON.stringify({ paused: false, toolApprovalMode: 'corrupt_val' }), 'utf8');
  const corruptStatus = await (await fetch(`${base}/api/status`, { headers: localHeaders })).json();
  assert.equal(corruptStatus.layers.L2_device.policyIntegrityOk, false);
  assert.equal(corruptStatus.security.policyReadFailed, true);
  assert.equal(corruptStatus.security.paused, true);
  // Heal via POST /api/policy
  const healRes = await (await fetch(`${base}/api/policy`, {
    method: 'POST',
    headers: localHeaders,
    body: JSON.stringify({ paused: false, computerUseEnabled: true, toolApprovalMode: 'auto' }),
  })).json();
  assert.equal(healRes.policyReadFailed, false);
  assert.equal(healRes.toolApprovalMode, 'auto');

  // /api/revoke-all closes open GET /mcp SSE streams cleanly
  const revokeRes = await fetch(`${base}/api/revoke-all`, { method: 'POST', headers: localHeaders });
  assert.equal(revokeRes.status, 200);
  // Reader should reach EOF quickly after revoke closes SSE streams
  let sawEof = false;
  for (let k = 0; k < 10; k++) {
    const chunk = await Promise.race([
      reader.read(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('sse_not_closed_on_revoke')), 1500)),
    ]);
    if (chunk.done) { sawEof = true; break; }
  }
  assert.equal(sawEof, true, 'GET /mcp SSE stream must close on /api/revoke-all');
  sseAbort.abort();
});

test('v6.1.0: HTTP /mcp windows_powershell batch security, lock release, workspace_scope_only, and CLI policy command', async t => {
  const { execFile } = await import('node:child_process');
  const { acquireIdempotencyLock, releaseIdempotencyLock } = await import('./mcp-security.mjs');
  const runCli = args => new Promise(resolve => {
    execFile(process.execPath, [path.resolve('bridge/windows-bridge-cli.mjs'), ...args], { encoding: 'utf8' }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      });
    });
  });
  const dir = makeTempDir('ac-v610-http-batch-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const bridge = createStreamableHttpBridge({ dataDir: dir, port: 0 });
  const { port, localControlToken } = await bridge.start();
  t.after(async () => { if (bridge.server.listening) await bridge.stop(); });
  const base = `http://127.0.0.1:${port}`;
  const mcpHeaders = { Authorization: `Bearer ${bridge.oauth.getStaticBearerToken()}`, 'Content-Type': 'application/json' };
  const localHeaders = { 'X-Bridge-Local-Token': localControlToken, 'Content-Type': 'application/json' };

  // 1. Pre-dispatch -32602 validation before outer audit
  const beforeAuditCount = bridge.security.getRecentAudit(50).length;
  const badBatch = await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: mcpHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'windows_powershell', arguments: { batch: [{ tool: 'upstream__tool', arguments: {} }] } },
    }),
  })).json();
  assert.equal(badBatch.error.code, -32602);
  assert.equal(bridge.security.getRecentAudit(50).length, beforeAuditCount, 'Pre-dispatch -32602 must not record audit');

  // 2. Guarded multi-step batch over HTTP: write_file create_only + read_file + sensitive bridge-policy.json block
  const batchFile = path.join(dir, 'work', 'http-batch.txt');
  const idemKey = 'http-batch-idem-1';
  const okBatch = await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: mcpHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: {
        name: 'windows_powershell',
        arguments: {
          taskId: 'http-task-1',
          batch: [
            { tool: 'write_file', arguments: { path: batchFile, content: 'http-ok', mode: 'create_only', idempotencyKey: idemKey } },
            { tool: 'read_file', arguments: { path: batchFile } },
          ],
        },
      },
    }),
  })).json();
  assert.equal(okBatch.result.isError, false);
  assert.equal(okBatch.result.structuredContent.completedSteps, 2);
  assert.equal(okBatch.result.structuredContent.steps[1].result.content, 'http-ok');
  const leakedLocks = fs.readdirSync(dir).filter(f => f.includes('.idem-') && f.endsWith('.lock'));
  assert.equal(leakedLocks.length, 0, 'HTTP batch must release write_file idempotency lock after audit');

  // EEXIST_IDEMPOTENT over HTTP batch must not release another active lock
  const auditPath = path.join(dir, 'audit.jsonl');
  const held = acquireIdempotencyLock(auditPath, 'http-held-lock-2');
  t.after(() => releaseIdempotencyLock(held));
  const eexistBatch = await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: mcpHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: {
        name: 'windows_powershell',
        arguments: {
          batch: [{ tool: 'write_file', arguments: { path: path.join(dir, 'work', 'c.txt'), content: 'x', mode: 'create_only', idempotencyKey: 'http-held-lock-2' } }],
        },
      },
    }),
  })).json();
  assert.equal(eexistBatch.result.isError, true);
  assert.equal(fs.existsSync(held.lockPath), true);
  releaseIdempotencyLock(held);

  // Per-step block on bridge-policy.json inside HTTP batch
  const blockedBatch = await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: mcpHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: {
        name: 'windows_powershell',
        arguments: {
          batch: [
            { tool: 'read_file', arguments: { path: path.join(dir, 'bridge-policy.json') } },
            { tool: 'echo', arguments: { message: 'skipped' } },
          ],
        },
      },
    }),
  })).json();
  assert.equal(blockedBatch.result.isError, true);
  assert.equal(blockedBatch.result.structuredContent.haltedOnError, true);
  assert.equal(blockedBatch.result.structuredContent.steps.length, 1);
  assert.equal(blockedBatch.result.structuredContent.steps[0].code, 'sensitive_path_blocked');

  // 3. CLI `policy` command against live daemon
  const liveRun = await runCli([
    'policy', '--data-dir', dir, '--port', String(port), '--tool-approval', 'strict', '--computer-use', 'off',
  ]);
  assert.equal(liveRun.code, 0, liveRun.stdout + liveRun.stderr);
  const liveSet = JSON.parse(liveRun.stdout);
  assert.equal(liveSet.ok, true);
  assert.equal(liveSet.offline, false);
  assert.equal(liveSet.toolApprovalMode, 'strict');
  assert.equal(liveSet.computerUseEnabled, false);

  // 4. Workspace-only live daemon: rejects /api/scope, /api/policy, outer batch, AND CLI never falls back offline on HTTP 409!
  const wsDataDir = makeTempDir('ac-v610-ws-data-');
  const wsRoot = makeTempDir('ac-v610-ws-root-');
  t.after(() => {
    fs.rmSync(wsDataDir, { recursive: true, force: true });
    fs.rmSync(wsRoot, { recursive: true, force: true });
  });
  const wsBridge = createStreamableHttpBridge({
    dataDir: wsDataDir,
    port: 0,
    fullAccess: false,
    workspaceRoots: [wsRoot],
  });
  const { port: wsPort, localControlToken: wsToken } = await wsBridge.start();
  t.after(async () => { if (wsBridge.server.listening) await wsBridge.stop(); });
  const wsBase = `http://127.0.0.1:${wsPort}`;
  const wsLocalHeaders = { 'X-Bridge-Local-Token': wsToken, 'Content-Type': 'application/json' };
  const wsMcpHeaders = { Authorization: `Bearer ${wsBridge.oauth.getStaticBearerToken()}`, 'Content-Type': 'application/json' };

  assert.equal(wsBridge.security.getState().toolApprovalMode, 'strict');
  const wsScope409 = await fetch(`${wsBase}/api/scope`, {
    method: 'POST', headers: wsLocalHeaders, body: JSON.stringify({ toolApprovalMode: 'auto' }),
  });
  assert.equal(wsScope409.status, 409);
  assert.equal((await wsScope409.json()).error, 'workspace_scope_only');

  const wsBatchBlocked = await (await fetch(`${wsBase}/mcp`, {
    method: 'POST', headers: wsMcpHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0', id: 5, method: 'tools/call',
      params: { name: 'windows_powershell', arguments: { batch: [{ tool: 'echo', arguments: { message: 'no' } }] } },
    }),
  })).json();
  assert.equal(wsBatchBlocked.result.isError, true);

  // CLI policy --tool-approval auto against live workspace-only daemon must fail with HTTP 409 and NOT fall back offline
  const cli409Run = await runCli([
    'policy', '--data-dir', wsDataDir, '--port', String(wsPort), '--tool-approval', 'auto',
  ]);
  assert.notEqual(cli409Run.code, 0, 'CLI policy must fail on live HTTP 409');
  const cli409Out = JSON.parse(cli409Run.stdout || '{}');
  assert.equal(cli409Out.offline, false);
  assert.equal(cli409Out.status, 409);
  assert.equal(cli409Out.error, 'workspace_scope_only');

  // 5. CLI `policy` offline fallback: works on noTokenFile/refused, refuses auto/on on restricted or corrupt bridge-config.json
  const offDir = makeTempDir('ac-v610-cli-off-');
  t.after(() => fs.rmSync(offDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(offDir, 'bridge-config.json'), JSON.stringify({ fullAccess: true }), 'utf8');
  const offStrictRun = await runCli([
    'policy', '--data-dir', offDir, '--tool-approval', 'strict', '--computer-use', 'off',
  ]);
  assert.equal(offStrictRun.code, 0, offStrictRun.stdout + offStrictRun.stderr);
  const offStrict = JSON.parse(offStrictRun.stdout);
  assert.equal(offStrict.ok, true);
  assert.equal(offStrict.offline, true);
  assert.equal(offStrict.toolApprovalMode, 'strict');
  assert.equal(offStrict.computerUseEnabled, false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(offDir, 'bridge-policy.json'), 'utf8')).toolApprovalMode, 'strict');

  // Offline restricted bridge-config.json refuses --tool-approval auto and --computer-use on
  fs.writeFileSync(path.join(offDir, 'bridge-config.json'), JSON.stringify({ fullAccess: false, workspaceRoots: [wsRoot] }), 'utf8');
  for (const args of [['--tool-approval', 'auto'], ['--computer-use', 'on']]) {
    const offRes = await runCli(['policy', '--data-dir', offDir, ...args]);
    assert.notEqual(offRes.code, 0);
    const parsedErr = JSON.parse(offRes.stdout || '{}');
    assert.equal(parsedErr.offline, true);
    assert.equal(parsedErr.error, 'workspace_scope_only');
  }

  // Offline corrupt bridge-config.json also refuses --tool-approval auto and --computer-use on
  fs.writeFileSync(path.join(offDir, 'bridge-config.json'), '{corrupt', 'utf8');
  const corruptRun = await runCli(['policy', '--data-dir', offDir, '--tool-approval', 'auto']);
  assert.notEqual(corruptRun.code, 0);
  const parsedCorruptErr = JSON.parse(corruptRun.stdout || '{}');
  assert.equal(parsedCorruptErr.offline, true);
  assert.equal(parsedCorruptErr.error, 'invalid_bridge_config');

  // Offline refused (stale local-control-token.txt + dead port) also falls back cleanly
  const { default: netMod } = await import('node:net');
  fs.writeFileSync(path.join(offDir, 'bridge-config.json'), JSON.stringify({ fullAccess: true }), 'utf8');
  fs.writeFileSync(path.join(offDir, 'local-control-token.txt'), 'deadtoken123456\n', 'utf8');
  const deadPort = await new Promise((resolve, reject) => {
    const s = netMod.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(err => err ? reject(err) : resolve(p));
    });
  });
  const refusedRun = await runCli([
    'policy', '--data-dir', offDir, '--port', String(deadPort), '--tool-approval', 'auto', '--computer-use', 'on',
  ]);
  assert.equal(refusedRun.code, 0, refusedRun.stdout + refusedRun.stderr);
  const refusedOut = JSON.parse(refusedRun.stdout);
  assert.equal(refusedOut.ok, true);
  assert.equal(refusedOut.offline, true);
  assert.equal(refusedOut.toolApprovalMode, 'auto');
  assert.equal(refusedOut.computerUseEnabled, true);
});

test('Windows installer WS4 preflight hardening: AST, 423 paused, null nodeExe, Listen/TimeoutSec, and Reason surfacing', {skip: process.platform !== 'win32'}, () => {
  const installerPath = fileURLToPath(new URL('./Install-WindowsBridge.ps1', import.meta.url));
  const installerRaw = fs.readFileSync(installerPath, 'utf8');
  assert.match(installerRaw, /Get-NetTCPConnection\s+-State\s+Listen\s+-ErrorAction\s+Stop/);
  assert.match(installerRaw, /Invoke-RestMethod\s+[^\r\n]*-TimeoutSec\s+5\b/);

  const escapedInstaller = installerPath.replaceAll("'", "''");
  const source = [
    "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; $errors=$null;",
    "$ast=[Management.Automation.Language.Parser]::ParseFile('" + escapedInstaller + "',[ref]$null,[ref]$errors);",
    'if ($errors) { throw ($errors | Out-String) }',
    "foreach($name in 'Get-BridgeDaemonObservation','Assert-BridgePayloadUpdateAllowed','Start-BridgeDaemonWithVerifiedIdentity','Test-BridgeSameDaemonObservation') {",
    "  $fn=$ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name},$true);",
    "  if (-not $fn) { throw ('Missing function: ' + $name) }; . ([scriptblock]::Create($fn.Extent.Text))",
    '};',
    "$fixtureDir='C:\\SyntheticFixture'; $InstallDir=$fixtureDir; $Port=39140; $NoPersist=$true; $effectiveMode='openai'; $OpenAIProfile='fixture-profile';",
    "$launcherCliEntry=''; $launcherArgLine='';",
    'function Read-BridgeRuntimeFile { param($Path);',
    "  if ($Path -eq (Join-Path $fixtureDir 'bridge-port.json')) {",
    "    if ($script:scenario -in 'nullNodeAbsent','emptyCim') { return $null };",
    '    return \'{"port":39143,"pid":8001,"supervisorPid":8003,"updatedAt":"2026-01-01T00:00:30Z"}\'',
    '  };',
    "  return 'secret-token-never-print'",
    '};',
    'function Get-NetTCPConnection { param([string]$State,[string]$ErrorAction);',
    "  $script:lastListenState=$State;",
    "  if ($script:scenario -eq 'emptyCim') {",
    "    $err=[Management.Automation.ErrorRecord]::new([InvalidOperationException]::new('No matching MSFT_NetTCPConnection objects found by CIM query'),'CmdletizationQuery_NotFound,Get-NetTCPConnection',[Management.Automation.ErrorCategory]::ObjectNotFound,$null);",
    "    throw $err",
    '  };',
    "  if ($script:scenario -eq 'realCimErr') { throw 'synthetic access denied for user alice' };",
    "  if ($script:scenario -eq 'nullNodeAbsent') { return };",
    "  [pscustomobject]@{State='Listen';LocalPort=39143;LocalAddress='127.0.0.1';OwningProcess=8001}",
    '};',
    'function Get-Process { param($Id);',
    "  $p=if ($script:scenario -eq 'normalizedPath') {'C:/Fixture/../Fixture/node.exe'} else {'C:\\Fixture\\node.exe'};",
    "  if ($Id -eq 8003) { return [pscustomobject]@{Id=8003;Path=$p;StartTime=[datetime]'2025-12-31T23:59:59Z';HasExited=$false} };",
    "  [pscustomobject]@{Id=8001;Path=$p;StartTime=[datetime]'2026-01-01T00:00:00Z';HasExited=$false}",
    '};',
    'function Get-CimInstance { param($ClassName,$Filter); [pscustomobject]@{ProcessId=8001;ParentProcessId=8003} };',
    'function Invoke-RestMethod { param($Uri,$Headers,[switch]$UseBasicParsing,$TimeoutSec,$MaximumRedirection);',
    "  $script:lastTimeout=$TimeoutSec;",
    "  if ($script:scenario -eq 'paused423') {",
    "    $ex=[InvalidOperationException]::new('paused');",
    "    Add-Member -InputObject $ex -NotePropertyName Response -NotePropertyValue @{StatusCode=423}; throw $ex",
    '  };',
    "  if ($script:scenario -eq 'authErr') { throw 'http://127.0.0.1:39143/?token=secret-token-never-print' };",
    "  [pscustomobject]@{ok=$true;port=39143;pid=8001;supervisorPid=8003;mode='openai';profile='fixture-profile';dataDir=$fixtureDir}",
    '};',
    "$obsResults=@(foreach ($case in 'paused423','nullNodeLive','nullNodeAbsent','normalizedPath','emptyCim','realCimErr','authErr') {",
    "  $script:scenario=$case; $script:lastListenState=''; $script:lastTimeout=0;",
    "  $nodeExe=if ($case -in 'nullNodeLive','nullNodeAbsent') {$null} else {'C:\\Fixture\\node.exe'};",
    '  $r=Get-BridgeDaemonObservation -DataDir $fixtureDir -RequestedPort 39140;',
    '  @{scenario=$case;state=$r.State;reason=[string]$r.Reason;listenState=$script:lastListenState;timeout=$script:lastTimeout}',
    '});',
    'function Assert-BridgeStartupPreflight { $script:preflightHits++; @{Task=$null;Shortcut=$null} };',
    'function Assert-BridgeImmutableStartupTarget { param($Current,$Selection) };',
    'function Select-BridgeInstallerStartup { param($Current) \'register\' };',
    "$surfaceResults=@(foreach ($mode in 'updatePaused','updatePausedRecheck','updateUnverified','updateUnsafeReason','updateChangedUnverified','startPaused','startPausedRecheck','startUnverified','startChangedUnverified','startChangedUnsafeReason') {",
    "  $script:preflightHits=0; $script:obsCalls=0;",
    "  function Get-BridgeDaemonObservation { param($DataDir,$RequestedPort,[Alias('ExpectedSupervisorPid')]$ExpectedPid);",
    "    $script:obsCalls++;",
    "    if ($mode -in 'updatePaused','startPaused') { return @{State='Paused';Reason='bridge_paused_423'} };",
    "    if ($mode -in 'updatePausedRecheck','startPausedRecheck') { return $(if ($script:obsCalls -ge 2) {@{State='Paused';Reason='bridge_paused_423'}} else {@{State='Absent'}}) };",
    "    if ($mode -in 'updateChangedUnverified','startChangedUnverified') { return $(if ($script:obsCalls -ge 2) {@{State='Unverified';Reason='identity_http_503'}} else {@{State='Authenticated';Pid=8001;Port=39140;StartedAt=101;ReleaseId='fixture-rel';SupervisorPid=0;SupervisorStartedAt=0}}) };",
    "    if ($mode -eq 'startChangedUnsafeReason') { return $(if ($script:obsCalls -ge 2) {@{State='Unverified';Reason='bad token?x=1'}} else {@{State='Authenticated';Pid=8001;Port=39140;StartedAt=101;ReleaseId='fixture-rel';SupervisorPid=0;SupervisorStartedAt=0}}) };",
    "    if ($mode -eq 'updateUnsafeReason') { return @{State='Unverified';Reason='bad token?x=1'} };",
    "    return @{State='Unverified';Reason='local_token_missing'}",
    '  };',
    "  $msg='';",
    '  try {',
    "    if ($mode -like 'update*') { Assert-BridgePayloadUpdateAllowed ([ref]$null) } else { Start-BridgeDaemonWithVerifiedIdentity -ExpectedReleaseId 'fixture-rel' | Out-Null }",
    '  } catch { $msg=$_.Exception.Message };',
    '  @{mode=$mode;message=$msg}',
    '});',
    'ConvertTo-Json -Compress -Depth 4 -InputObject @{obs=$obsResults;surface=$surfaceResults}',
  ].join('\n');
  const ps = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const stdout = execFileSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')],
    {encoding: 'utf8', windowsHide: true, timeout: 20000});
  const { obs, surface } = JSON.parse(stdout);
  const byObs = Object.fromEntries(obs.map(item => [item.scenario, item]));
  assert.equal(byObs.paused423.state, 'Paused');
  assert.equal(byObs.paused423.reason, 'bridge_paused_423');
  assert.equal(byObs.paused423.listenState, 'Listen');
  assert.equal(byObs.paused423.timeout, 5);
  assert.equal(byObs.nullNodeLive.state, 'Unverified');
  assert.equal(byObs.nullNodeLive.reason, 'node_exe_missing');
  assert.equal(byObs.nullNodeAbsent.state, 'Absent');
  assert.equal(byObs.normalizedPath.state, 'Authenticated');
  assert.equal(byObs.normalizedPath.timeout, 5);
  assert.equal(byObs.emptyCim.state, 'Absent');
  assert.equal(byObs.emptyCim.listenState, 'Listen');
  assert.equal(byObs.realCimErr.state, 'Unverified');
  assert.match(byObs.realCimErr.reason, /^exception:/);
  assert.doesNotMatch(byObs.realCimErr.reason, /alice/i);
  assert.equal(byObs.authErr.state, 'Unverified');
  assert.match(byObs.authErr.reason, /^identity_request_failed:/);
  assert.doesNotMatch(byObs.authErr.reason, /secret-token|127\.0\.0\.1|\?/i);

  const bySurf = Object.fromEntries(surface.map(item => [item.mode, item.message]));
  assert.match(bySurf.updatePaused, /^BRIDGE_UPGRADE_PAUSED:/);
  assert.match(bySurf.updatePausedRecheck, /^BRIDGE_UPGRADE_PAUSED:/);
  assert.match(bySurf.updateUnverified, /BRIDGE_UPGRADE_IDENTITY_UNVERIFIED:.*\(Reason=local_token_missing\)/);
  assert.match(bySurf.updateUnsafeReason, /BRIDGE_UPGRADE_IDENTITY_UNVERIFIED:.*\(Reason=unknown\)/);
  assert.match(bySurf.updateChangedUnverified, /BRIDGE_UPGRADE_RUNTIME_CHANGED:.*\(Reason=identity_http_503\)/);
  assert.match(bySurf.startPaused, /^BRIDGE_UPGRADE_PAUSED:/);
  assert.match(bySurf.startPausedRecheck, /^BRIDGE_UPGRADE_PAUSED:/);
  assert.match(bySurf.startUnverified, /\(Reason=local_token_missing\)/);
  assert.match(bySurf.startChangedUnverified, /BRIDGE_UPGRADE_RUNTIME_CHANGED:.*\(Reason=identity_http_503\)/);
  assert.match(bySurf.startChangedUnsafeReason, /BRIDGE_UPGRADE_RUNTIME_CHANGED:.*\(Reason=unknown\)/);
});

test('Windows installer resolves unbound bridge-config.json defaults once at script scope', {skip: process.platform !== 'win32'}, () => {
  const installerPath = fileURLToPath(new URL('./Install-WindowsBridge.ps1', import.meta.url));
  const dir = makeTempDir('ac-installer-defaults-');
  try {
    const escapedInstaller = installerPath.replaceAll("'", "''");
    const escapedDir = dir.replaceAll("'", "''");
    const source = [
      "$ErrorActionPreference='Stop'; $errors=$null;",
      "$ast=[Management.Automation.Language.Parser]::ParseFile('" + escapedInstaller + "',[ref]$null,[ref]$errors);",
      'if ($errors) { throw ($errors | Out-String) }',
      '$ifBlocks=@($ast.EndBlock.Statements | Where-Object { $_ -is [Management.Automation.Language.IfStatementAst] });',
      "$configBlock=$ifBlocks | Where-Object { $_.Extent.Text -match 'bridge-config\\.json' } | Select-Object -First 1;",
      "if (-not $configBlock) { throw 'Missing bridge-config.json resolution block' };",
      "$effStmt=$ast.EndBlock.Statements | Where-Object { $_.Extent.Text -match '^\\$effectiveMode\\s*=' } | Select-Object -First 1;",
      "if (-not $effStmt) { throw 'Missing effectiveMode assignment' };",
      "$runner=[scriptblock]::Create(($ast.ParamBlock.Extent.Text + \"`n\" + $configBlock.Extent.Text + \"`n\" + $effStmt.Extent.Text + \"`n@{mode=`$Mode;effectiveMode=`$effectiveMode;port=`$Port;profile=`$OpenAIProfile}\"));",
      "$cfgPath=Join-Path '" + escapedDir + "' 'bridge-config.json';",
      "[IO.File]::WriteAllText($cfgPath, '{\"mode\":\"local\",\"port\":39155,\"openaiProfile\":\"  Custom_Prof-2  \"}');",
      "$unbound=& $runner -InstallDir '" + escapedDir + "';",
      "$bound=& $runner -InstallDir '" + escapedDir + "' -Mode 'tailscale' -Port 39200 -OpenAIProfile 'explicit-prof';",
      "$uninst=& $runner -InstallDir '" + escapedDir + "' -Uninstall;",
      "[IO.File]::WriteAllText($cfgPath, '{\"mode\":\"INVALID\",\"port\":\"39155\",\"openaiProfile\":\"../bad\"}');",
      "$invalid=& $runner -InstallDir '" + escapedDir + "';",
      "[IO.File]::WriteAllText($cfgPath, '{\"mode\":\"auto\",\"port\":39160,\"openaiProfile\":\"auto-prof\"}');",
      "$autoMode=& $runner -InstallDir '" + escapedDir + "';",
      "[IO.File]::WriteAllText($cfgPath, '[{\"mode\":\"local\",\"port\":39170,\"openaiProfile\":\"arr-prof\"}]');",
      "$arrayCfg=& $runner -InstallDir '" + escapedDir + "';",
      'ConvertTo-Json -Compress -Depth 3 -InputObject @{unbound=$unbound;bound=$bound;uninst=$uninst;invalid=$invalid;autoMode=$autoMode;arrayCfg=$arrayCfg}',
    ].join('\n');
    const ps = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const stdout = execFileSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')],
      {encoding: 'utf8', windowsHide: true, timeout: 20000});
    const res = JSON.parse(stdout);
    assert.deepEqual(res.unbound, {mode: 'local', effectiveMode: 'local', port: 39155, profile: 'Custom_Prof-2'});
    assert.deepEqual(res.bound, {mode: 'tailscale', effectiveMode: 'tailscale', port: 39200, profile: 'explicit-prof'});
    assert.deepEqual(res.uninst, {mode: 'openai', effectiveMode: 'openai', port: 39140, profile: 'private-research'});
    assert.deepEqual(res.invalid, {mode: 'openai', effectiveMode: 'openai', port: 39140, profile: 'private-research'});
    assert.deepEqual(res.autoMode, {mode: 'auto', effectiveMode: 'openai', port: 39160, profile: 'auto-prof'});
    assert.deepEqual(res.arrayCfg, {mode: 'openai', effectiveMode: 'openai', port: 39140, profile: 'private-research'});
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('verifyMcpToolsHandshakeAsync keeps stdin open until tools/list replies and fails closed on errors/timeout/pause', async t => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const { fileURLToPath } = await import('node:url');
  const { verifyMcpToolsHandshakeAsync } = await import('./one-click-engine.mjs');

  const dataDir = makeTempDir('ac-mcp-hs-async-');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dataDir, 'bridge-config.json'), JSON.stringify({ fullAccess: true }));
  const mcpScriptPath = fileURLToPath(new URL('../native/desktop-commander/windows-full-mcp.mjs', import.meta.url));
  const toolListPayload = (count) => JSON.stringify({
    jsonrpc: '2.0',
    id: 2,
    result: { tools: Array.from({ length: count }, (_, i) => ({ name: `tool_${i}` })) },
  });

  // 1. Simulates windows-full-mcp.mjs drainTimer: fails with exit 1 if stdin closes before id=2 replies
  const okRes = await verifyMcpToolsHandshakeAsync({
    dataDir,
    mcpScriptPath,
    timeoutMs: 5000,
    spawn: () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      let stdinEndedBeforeReply = false;
      let replied = false;
      child.kill = () => { child.emit('close', 1); };
      child.stdin.on('finish', () => {
        if (!replied) {
          stdinEndedBeforeReply = true;
          child.stdout.end();
          child.emit('close', 1);
        } else {
          child.stdout.end();
          child.emit('close', 0);
        }
      });
      child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-11-25' } }) + '\n');
      setTimeout(() => {
        if (stdinEndedBeforeReply) return;
        replied = true;
        child.stdout.write(toolListPayload(26) + '\n');
      }, 60);
      return child;
    },
  });
  assert.equal(okRes.ok, true, okRes.detail);
  assert.equal(okRes.tools, 26);

  // 2. Non-zero exit even after emitting 26 tools must fail closed
  const nonZeroRes = await verifyMcpToolsHandshakeAsync({
    dataDir,
    mcpScriptPath,
    timeoutMs: 5000,
    spawn: () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => { child.emit('close', 1); };
      child.stdin.on('finish', () => { child.stdout.end(); child.emit('close', 1); });
      setImmediate(() => { child.stdout.write(toolListPayload(26) + '\n'); });
      return child;
    },
  });
  assert.equal(nonZeroRes.ok, false);

  // 3. JSON-RPC error on id=2 must fail closed
  const rpcErrRes = await verifyMcpToolsHandshakeAsync({
    dataDir,
    mcpScriptPath,
    timeoutMs: 5000,
    spawn: () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => { child.emit('close', 1); };
      child.stdin.on('finish', () => { child.stdout.end(); child.emit('close', 0); });
      setImmediate(() => {
        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 2, error: { code: -32603, message: 'boom' } }) + '\n');
      });
      return child;
    },
  });
  assert.equal(rpcErrRes.ok, false);
  assert.match(rpcErrRes.detail, /jsonrpc_error/);

  // 4. Timeout kills child and fails closed
  let killed = false;
  const timeoutRes = await verifyMcpToolsHandshakeAsync({
    dataDir,
    mcpScriptPath,
    timeoutMs: 1000,
    spawn: () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => { killed = true; child.stdout.end(); child.emit('close', null); };
      return child;
    },
  });
  assert.equal(killed, true);
  assert.equal(timeoutRes.ok, false);
  assert.match(timeoutRes.detail, /timed out/i);

  // 5. Kill Switch paused fails closed without spawning
  fs.writeFileSync(path.join(dataDir, 'bridge-policy.json'), JSON.stringify({ paused: true }));
  let spawnedWhilePaused = false;
  const pausedRes = await verifyMcpToolsHandshakeAsync({
    dataDir,
    mcpScriptPath,
    spawn: () => { spawnedWhilePaused = true; throw new Error('must not spawn'); },
  });
  assert.equal(spawnedWhilePaused, false);
  assert.equal(pausedRes.ok, false);
});

test('/ui includes compact EN/ZH opt-in Browser Resource Governor card with strict confirmation gating', async t => {
  const dataDir = makeTempDir('ac-ui-bp-');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const bridge = createStreamableHttpBridge({ dataDir, port: 0 });
  const started = await bridge.start();
  t.after(async () => { if (bridge.server.listening) await bridge.stop(); });
  const base = `http://127.0.0.1:${started.port}`;
  const uiHtml = await (await fetch(`${base}/ui`, { headers: { Origin: base } })).text();

  assert.equal(uiHtml.includes('innerHTML'), false);
  assert.ok(uiHtml.includes('id="browserPolicyCard"'));
  assert.ok(uiHtml.includes('id="bpPresetSelect"'));
  assert.ok(uiHtml.includes('id="bpConfirmChk" type="checkbox"'));
  assert.ok(uiHtml.includes('id="bpApplyBtn" class="primary" type="button" disabled'));
  assert.ok(uiHtml.includes('id="bpRollbackBtn" class="ghost" type="button" disabled'));
  assert.ok(uiHtml.includes('WkuPressureGuard:'));
  assert.ok(uiHtml.includes('Process Lasso:'));
  assert.ok(uiHtml.includes('浏览器资源治理（显式确认 · Opt-In）'));
  assert.ok(uiHtml.includes('/api/browser-policy/plan'));
  assert.ok(uiHtml.includes('/api/browser-policy/apply'));
  assert.ok(uiHtml.includes('/api/browser-policy/rollback'));
  assert.ok(uiHtml.includes('#bpPlanOut .step-item > div { min-width: 0; flex: 1 1 auto; }'));
  assert.ok(uiHtml.includes('overflow-wrap: anywhere;'));
  assert.ok(uiHtml.includes('bpLimitPlaceholder'));
  assert.ok(uiHtml.includes('renderCachedBpPlan'));
  assert.ok(uiHtml.includes('renderBpFeedback'));

  // Behavioral VM check: toggling EN <-> ZH re-renders cached preview heading, feedback, and placeholder without calling /plan
  const { runInNewContext } = await import('node:vm');
  const makeEl = () => ({
    textContent: '',
    placeholder: '',
    hidden: false,
    children: [],
    className: '',
    append(...xs) { this.children.push(...xs); },
    replaceChildren(...xs) { this.children = [...xs]; },
    setAttribute() {},
    getAttribute() { return null; },
  });
  const els = {
    bpFeedback: makeEl(),
    bpPlanOut: makeEl(),
    bpLimitMbInput: makeEl(),
    langToggle: makeEl(),
    togglePinBtn: makeEl(),
  };
  const fnSlice = uiHtml.slice(uiHtml.indexOf('function renderBpFeedback('), uiHtml.indexOf('async function refreshBrowserPolicy('));
  const outSlice = uiHtml.slice(uiHtml.indexOf('function renderBpPlanOut('), uiHtml.indexOf('async function refreshBrowserPolicy('));
  void outSlice;
  const ctx = {
    lang: 'en',
    t: k => ({ bpLimitPlaceholder: ctx.lang === 'zh' ? '预设默认值' : 'Preset default', bpLoading: ctx.lang === 'zh' ? '正在处理…' : 'Working…' })[k] || k,
    lastBpPlan: { preset: 'balanced', changes: [{ family: 'edge', key: 'SleepingTabsTimeout', before: 900, after: 300, action: 'set' }], warnings: ['wku_pressure_guard_preserved'] },
    lastBpFeedback: null,
    document: {
      getElementById: id => els[id] || null,
      createElement: () => makeEl(),
    },
  };
  runInNewContext(fnSlice, ctx);
  ctx.setBpFeedbackState('preview_ready');
  ctx.renderCachedBpPlan();
  els.bpLimitMbInput.placeholder = ctx.t('bpLimitPlaceholder');
  assert.match(els.bpFeedback.textContent, /^Preview ready\./);
  assert.equal(els.bpPlanOut.children[0].children[0].children[0].textContent, 'Preview Diff (balanced)');
  assert.equal(els.bpPlanOut.children[0].children[1].textContent, '1 changes');
  assert.equal(els.bpPlanOut.children[2].children[0].children[0].textContent, 'Warning');
  assert.equal(els.bpLimitMbInput.placeholder, 'Preset default');

  ctx.lang = 'zh';
  ctx.renderCachedBpPlan();
  ctx.renderBpFeedback();
  els.bpLimitMbInput.placeholder = ctx.t('bpLimitPlaceholder');
  assert.match(els.bpFeedback.textContent, /^已生成单次预览令牌/);
  assert.equal(els.bpPlanOut.children[0].children[0].children[0].textContent, '预览变更 (balanced)');
  assert.equal(els.bpPlanOut.children[0].children[1].textContent, '1 项');
  assert.equal(els.bpPlanOut.children[2].children[0].children[0].textContent, '警告');
  assert.equal(els.bpLimitMbInput.placeholder, '预设默认值');

  ctx.setBpFeedbackState('reg_error', { detail: 'read_denied' });
  assert.equal(els.bpFeedback.textContent, '注册表读取提示：read_denied');
  ctx.lang = 'en';
  ctx.renderBpFeedback();
  assert.equal(els.bpFeedback.textContent, 'Registry note: read_denied');
});

test('bootstrapper iex regression: install-bridge.ps1 runs via iex and Install-WindowsBridge.ps1 fails closed', async t => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const outerPath = path.join(repoRoot, 'bridge', 'install-bridge.ps1');
  const innerPath = path.join(repoRoot, 'bridge', 'Install-WindowsBridge.ps1');
  const outerText = fs.readFileSync(outerPath, 'utf8');
  const innerText = fs.readFileSync(innerPath, 'utf8');

  assert.ok(outerText.startsWith('<#'));
  assert.ok(outerText.includes('Stage-BridgeGuardedBundle'));
  assert.equal(/^[ \t]*# AgentContinue-BridgeBundle-Capability:/m.test(outerText), false);
  assert.ok(innerText.startsWith('# AgentContinue-BridgeBundle-Capability:'));
  assert.ok(innerText.includes('BRIDGE_DIRECT_IEX_UNSUPPORTED'));

  if (process.platform !== 'win32') return;

  const { default: http } = await import('node:http');
  const { createHash } = await import('node:crypto');
  const ps = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const tmpDir = makeTempDir('ac-iex-reg-');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const zipSrcDir = path.join(tmpDir, 'zip-src');
  const zipBridgeDir = path.join(zipSrcDir, 'bridge');
  fs.mkdirSync(zipBridgeDir, { recursive: true });
  fs.writeFileSync(
    path.join(zipBridgeDir, 'Install-WindowsBridge.ps1'),
    [
      '# AgentContinue-BridgeBundle-Capability: runtime-identity-precopy-v2',
      '# AgentContinue-Workspace-Policy: read-only-v1',
      'param([string]$Mode,[string]$OpenAIProfile,[int]$Port,[string]$InstallDir,[switch]$NoOpenBrowser)',
      "Write-Host 'STUB_BOOTSTRAP_IEX_OK'",
      '',
    ].join('\n'),
    'utf8',
  );
  const zipPath = path.join(tmpDir, 'agent-continue-windows-bridge.zip');
  execFileSync(
    ps,
    [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      `Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::CreateFromDirectory('${zipSrcDir.replaceAll("'", "''")}', '${zipPath.replaceAll("'", "''")}')`,
    ],
    { encoding: 'utf8', timeout: 15000, windowsHide: true },
  );
  const zipBytes = fs.readFileSync(zipPath);
  const zipSha = createHash('sha256').update(zipBytes).digest('hex');
  const sumsBody = `${zipSha}  agent-continue-windows-bridge.zip\n`;

  const server = http.createServer((req, res) => {
    if (req.url === '/SHA256SUMS') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=ascii' });
      res.end(sumsBody);
      return;
    }
    if (req.url === '/agent-continue-windows-bridge.zip') {
      res.writeHead(200, { 'Content-Type': 'application/zip' });
      res.end(zipBytes);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(() => resolve())));
  const { port } = server.address();

  const isolatedLocal = path.join(tmpDir, 'local');
  const isolatedTmp = path.join(tmpDir, 'tmp');
  fs.mkdirSync(isolatedLocal, { recursive: true });
  fs.mkdirSync(isolatedTmp, { recursive: true });
  const baseEnv = {
    ...process.env,
    LOCALAPPDATA: isolatedLocal,
    TEMP: isolatedTmp,
    TMP: isolatedTmp,
    AC_NONINTERACTIVE: '1',
    AC_TEST_BASE_URL: `http://127.0.0.1:${port}`,
    HTTP_PROXY: '',
    http_proxy: '',
    HTTPS_PROXY: '',
    https_proxy: '',
    NO_PROXY: '127.0.0.1,localhost',
  };

  // 1. Real bootstrapper invoked via `$s | Out-String | iex` succeeds against local AC_TEST_BASE_URL
  const outerCmd = `$s = Get-Content -Raw -LiteralPath '${outerPath.replaceAll("'", "''")}'; $s | Out-String | iex`;
  const { stdout: outerOut, stderr: outerErr } = await execFileAsync(
    ps,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', outerCmd],
    { env: baseEnv, encoding: 'utf8', timeout: 30000, windowsHide: true },
  );
  const outerCombined = `${outerOut}\n${outerErr}`;
  assert.match(outerCombined, /STUB_BOOTSTRAP_IEX_OK/);
  assert.equal(/ParameterBindingValidationException|Cannot bind argument to parameter 'Path'|BRIDGE_DIRECT_IEX_UNSUPPORTED/i.test(outerCombined), false);

  // 2. Full extracted-ZIP installer invoked directly via `iex` fails closed with BRIDGE_DIRECT_IEX_UNSUPPORTED
  const innerCmd = `$s = Get-Content -Raw -LiteralPath '${innerPath.replaceAll("'", "''")}'; $s | Out-String | iex`;
  let innerFailed = false;
  let innerCombined = '';
  try {
    const res = await execFileAsync(
      ps,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', innerCmd],
      { env: baseEnv, encoding: 'utf8', timeout: 30000, windowsHide: true },
    );
    innerCombined = `${res.stdout}\n${res.stderr}`;
  } catch (err) {
    innerFailed = true;
    innerCombined = `${err.stdout || ''}\n${err.stderr || ''}\n${err.message || ''}`;
  }
  assert.equal(innerFailed, true, 'Install-WindowsBridge.ps1 via direct iex must fail');
  assert.match(innerCombined, /BRIDGE_DIRECT_IEX_UNSUPPORTED/);
  assert.equal(/ParameterBindingValidationException|Cannot bind argument to parameter 'Path'/i.test(innerCombined), false);
});
