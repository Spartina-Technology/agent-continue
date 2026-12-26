import './connect-identity.test.mjs';
import './installation-review-tests.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createStreamableHttpBridge } from '../bridge/streamable-http-server.mjs';
import { readSanitizedLogTail } from '../bridge/bridge-events.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import http from 'node:http';

const execFileAsync = promisify(execFile);
import { runInNewContext } from 'node:vm';
import {
  BRIDGE_ORIGIN,
  BRIDGE_ZIP_URL,
  INSTALL_PS1_URL,
  buildCmdInstallerScript,
  buildInstallCommand,
  clientHandoff,
  clientReadDecision,
  clientReadLink,
  clientReadNotice,
  currentToolCount,
  generatePairCode,
  hasVerifiedStartupRegistration,
  reportedBridgeVersion,
  reportedDesktopScope,
  scopeBadges,
  isBridgeStatusReady,
  readOpenAiTunnelReadiness,
  resolveConnectLocale,
  buildBearerMcpSnippet,
  buildClaudeCliMcpCommand,
  classifyRecoveryLadder,
  generateWorkerSecretString,
} from '../connect.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('installation review stays local, expires and never restores stale rows', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-review-page-'));
  const workspace = fs.mkdtempSync(path.join(dir, 'workspace-'));
  const dataDir = fs.mkdtempSync(path.join(dir, 'settings-'));
  let checks = 0, executions = 0;
  const bridge = createStreamableHttpBridge({
    dataDir, profileDir: dataDir, homedir: dir, host: '127.0.0.1', port: 0, tunnelMode: 'local',
    fullAccess: false, workspaceReadOnly: true, workspaceRoots: [workspace], computerUseEnabled: false,
    getInstallationReview(_, observedAt) {
      checks++;
      if (checks === 3) throw Error('synthetic failure must stay local');
      return {
        observedAt, bridge: 'observed', paused: checks === 2, version: '5.11.1',
        workspace: {current: 'full-access', startup: 'full-access', requested: 'unrestricted'},
        releases: {running: 'selected', selected: {
          state: 'files-verified', labels: 'LabelsMatch', bridge: '5.11.1', declaresReadOnly: false,
        }},
        nextStep: 'review-profile', profileComparison: {fileMatchesRuntime: false},
      };
    },
    getClientReadContext() { executions++; return {code: 'not-ready'}; },
  });
  let browser;
  t.after(async () => {
    try { await browser?.close(); } finally {
      await bridge.stop();
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });
  const { port } = await bridge.start();
  browser = await chromium.launch({headless: process.env.TEST_HEADED !== '1'});
  const page = await browser.newPage({locale: 'en-US', viewport: {width: 1280, height: 800}});
  page.setDefaultTimeout(7000);
  const apis = [], errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', r => {
    const url = new URL(r.url());
    if (url.pathname.startsWith('/api/')) apis.push(r.method() + ' ' + url.pathname);
  });
  // Keep the virtual page clock slightly ahead of the real loopback server.
  await page.clock.install({time: new Date(Date.now() + 2000)});
  await page.goto('http://127.0.0.1:' + port + '/ui#connection-review');
  const facts = page.locator('#reviewFacts');
  const advice = page.getByRole('status');
  const check = page.locator('#reviewRefresh');
  const cleared = async () => {
    assert.equal(await facts.isVisible(), false);
    assert.equal((await facts.textContent()).trim(), '');
    assert.equal(await page.locator('#reviewMore').isVisible(), false);
    assert.equal(await page.locator('#reviewMore li').count(), 0);
  };
  await facts.waitFor({state: 'visible'});
  assert.equal(await page.locator('.studio-shell').isVisible(), false);
  assert.match(await advice.innerText(), /Preserve the existing binding/);
  assert.equal(await facts.locator('dd').count(), 3);
  await page.locator('#reviewMore summary').click();
  assert.match(await page.locator('#reviewMore').innerText(), /runtime configurations differ/);
  await page.setViewportSize({width: 360, height: 760});
  for (const lang of ['中文', 'English']) {
    await page.getByRole('button', {name: lang, exact: true}).click();
    assert.match(await advice.innerText(), lang === '中文' ? /保留原绑定/ : /Preserve the existing binding/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  }
  assert.equal(checks, 1);
  await check.click();
  await page.getByText(/Keep paused/).waitFor();
  await check.click();
  await page.getByText('Local status unavailable.').waitFor();
  await cleared();
  await check.click();
  await facts.waitFor({state: 'visible'});
  const timestamp = await page.locator('#reviewTime').getAttribute('datetime');
  await page.clock.fastForward(36_000);
  await page.getByText(/previous check expired/).waitFor();
  await cleared();
  await page.clock.setFixedTime(new Date(timestamp));
  await page.getByRole('button', {name: '中文', exact: true}).click();
  assert.match(await advice.innerText(), /结果已过期/);
  await cleared();
  assert.equal(checks, 4);
  assert.equal(executions, 0);
  assert.deepEqual(apis, Array(4).fill('GET /api/installation-review'));
  assert.deepEqual(errors, []);
});

test('pairing success requires a current authenticated status for both entry points', async () => {
  const source = fs.readFileSync(path.join(root, 'connect.js'), 'utf8');
  const refresh = source.slice(source.indexOf('async function refreshBridgeState'), source.indexOf('async function detectExistingBridge'));
  assert.equal(source.split("showToast(t('pairingSuccess'))").length, 2);
  for (const automatic of [true, false]) {
    for (const status of [200, 401, 403, 503, 'changed']) {
      const events = [];
      const ctx = {
        recoveryLadder: null, lastStatus: null, lastHello: null, revealedSecrets: null, lastLogsData: null,
        statusRevision: 0, activeBridgePort: 39140, activeBridgeOrigin: 'mock', lastReachableState: true,
        extToken: 'fixture', hasHostPermission: () => true, tryAutoPair: () => automatic,
        discoverBridgeOrigin: () => ({ ok: true, data: { bridge: true, ok: true, pairingOpen: automatic } }),
        fetchBridge: () => {
          if (status === 'changed') ctx.extToken = 'replacement';
          return { status, ok: status === 200 || status === 'changed', data: { ok: true } };
        },
        chrome: { storage: { local: { remove: async () => {} } } },
        renderState() {}, stopPolling() {}, persistBridgeHealthFromStatus() {}, isBridgeStatusReady: () => false,
        t: key => key, showToast: key => events.push(key), recordProbeEvent: (_, code) => events.push(code),
        fetchDiagLogs: () => events.push('logs'),
      };
      await runInNewContext(refresh + '\nrefreshBridgeState', ctx)(automatic ? null : 'fixture');
      assert.deepEqual(events, status === 200 ? ['pairingSuccess', automatic ? 'pair.auto_ok' : 'pair.manual_ok', 'logs'] : [], String(status));
      if (status === 401 || status === 403) assert.equal(ctx.extToken, '');
    }
  }
});

test('desktop scope uses explicit consistent settings and never infers permission from counts', () => {
  const off = { computerUseEnabled: false }, on = { computerUseEnabled: true };
  assert.equal(reportedDesktopScope({ capabilities: { activeTools: 26 } }), null);
  assert.equal(reportedDesktopScope({ capabilities: {}, security: off }), false);
  assert.equal(reportedDesktopScope({ layers: { L5_tools: on } }), true);
  assert.equal(reportedDesktopScope({ security: off, layers: { L5_tools: on } }), null);
  assert.equal(reportedDesktopScope({ security: on, capabilities: { computerUseEnabled: 'false' } }), null);
  assert.equal(reportedDesktopScope({ security: on, capabilities: on }), true);
});

test('desktop scope click does not dispatch for uncertain or busy states', () => {
  const source = fs.readFileSync(path.join(root, 'connect.js'), 'utf8');
  const handler = source.slice(source.indexOf("$('toggleComputerUseBtn')?.addEventListener"),
    source.indexOf("$('togglePauseBtn')?.addEventListener"));
  const calls = [];
  const ctx = {
    $: () => ({ addEventListener: (_, fn) => fn() }), reportedDesktopScope,
    runControlAction: (url, body) => calls.push([url, body.computerUseEnabled]), t: s => s,
    busy: false, lastStatus: {},
  };
  runInNewContext(handler, ctx);
  ctx.lastStatus = { security: { computerUseEnabled: false }, layers: { L5_tools: { computerUseEnabled: true } } };
  runInNewContext(handler, ctx);
  delete ctx.lastStatus.security;
  ctx.busy = true;
  runInNewContext(handler, ctx);
  assert.deepEqual(calls, []);
  ctx.busy = false;
  runInNewContext(handler, ctx);
  assert.deepEqual(calls, [['/ext/scope', false]]);
});

test('popup Bridge version is independent of the extension release', () => {
  const source = fs.readFileSync(path.join(root, 'popup.js'), 'utf8');
  const handler = source.slice(source.indexOf("$('exportBridgeDiagBtn')?.addEventListener"),
    source.indexOf("$('clearLogs').addEventListener"));
  for (const [data, expected] of [[{}, null], [{ version: 'invalid' }, null],
    [{ version: '5.7.0', layers: { L2_device: { version: '5.8.0' } } }, '5.8.0']]) {
    let report;
    runInNewContext(handler, {
      $: () => ({ addEventListener: (_, fn) => fn() }), lastBridgeLogsData: data,
      reportedBridgeVersion, chrome: { runtime: { getManifest: () => ({ version: '9.0.0' }) } },
      downloadJson: (_, value) => { report = value; }, tell() {}, t: s => s,
    });
    assert.equal(report.version, expected);
    assert.equal(report.extensionVersion, '9.0.0');
  }
});

test('the Bridge version is a runtime observation, never a bundled release fallback', () => {
  assert.equal(reportedBridgeVersion(null), null);
  assert.equal(reportedBridgeVersion({ ok: true, runtime: { nodeVersion: '22.5.0' } }), null);
  assert.equal(reportedBridgeVersion({ version: 'not a version' }), null);
  assert.equal(reportedBridgeVersion({ version: '5.7.0' }), '5.7.0');
  assert.equal(reportedBridgeVersion({ layers: { L2_device: { version: '5.11.1-beta.3' } } }), '5.11.1-beta.3');
});

test('startup chip requires explicit readback, not valid profile or legacy setup result', () => {
  const status = { ok: true, officialProfile: { valid: true }, oneClick: { ok: true, persistenceState: 'Ready' } };
  assert.equal(hasVerifiedStartupRegistration(status), false);
  status.oneClick.persistenceRegistrationVerified = false;
  assert.equal(hasVerifiedStartupRegistration(status), false);
  status.oneClick.persistenceRegistrationVerified = true;
  assert.equal(hasVerifiedStartupRegistration(status), true);
  assert.equal(hasVerifiedStartupRegistration({ ...status, startupRegistrationVerified: false }), false);
  assert.equal(hasVerifiedStartupRegistration({ ...status, startupRegistrationVerified: null }), false);
  assert.equal(hasVerifiedStartupRegistration({ ...status, startupRegistrationVerified: true }), true);
  assert.equal(hasVerifiedStartupRegistration({ ...status, ok: false }), false);
});

test('cached page resumes requested polling once and respects cancellation', () => {
  const source = fs.readFileSync(new URL('../connect.js', import.meta.url), 'utf8');
  const section = (a, b) => source.slice(source.indexOf(a), source.indexOf(b, source.indexOf(a)));
  const timers = new Map(), events = {};
  let id = 0;
  const target = { addEventListener(name, handler) { events[name] = handler; }, open: true };
  const ctx = { window: target, document: target, $: () => target,
    setInterval(fn, ms) { timers.set(id, ms); return id++; }, clearInterval(key) { timers.delete(key); },
    pageSuspended: false, pollingRequested: false, pollTimer: null, diagPollTimer: null,
    bannerResizeObservers: [],
    readDeadline:null, lastStatus:null, clearTimeout(key) { timers.delete(key); },
    diagFlight: {}, statusRevision: 0, lastLogsData: null, renderDiagLogs() {}, fetchDiagLogs() {}, refreshExtensionLine() {} };
  runInNewContext([
    section('function startPolling()', 'async function copyPairInstallCommand'),
    section('function syncDiagnosticPolling()', 'for (const [btnId, mode]'),
    section("window.addEventListener('pagehide'", "$('copyTunnelIdBtn').addEventListener")
  ].join('\n'), ctx);
  ctx.startPolling();
  events.toggle();
  for (let i = 0; i < 100; i++) {
    target.hidden = true;
    events.visibilitychange();
    assert.deepEqual([...timers.values()], [2000]);
    events.pagehide();
    assert.equal(timers.size, 0);
    target.hidden = false;
    events.visibilitychange();
    assert.equal(timers.size, 0);
    events.pageshow({persisted:true});
    events.pageshow({persisted:true});
    assert.deepEqual([...timers.values()], [2000, 5000]);
  }
  events.pagehide();
  ctx.stopPolling();
  target.open = false;
  events.pageshow({persisted:true});
  assert.equal(timers.size, 0);
  assert.equal(ctx.diagFlight, null);
});

test('Bridge connectivity alone does not grant shell or SSH badges', () => {
  const capabilities = {shellAndFiles:true,sshJumpHost:true,computerUseEnabled:true};
  const restricted = {capabilities,security:{fullAccess:false,workspaceRoots:['fixture']}};
  assert.equal(reportedDesktopScope(restricted), null);
  assert.deepEqual(scopeBadges(restricted), {label:'badgeScopeWorkspace',shell:false,ssh:false});
  assert.deepEqual(scopeBadges({capabilities}), {label:'cuUnknown',shell:false,ssh:false});
  const full = {capabilities,security:{fullAccess:true}};
  assert.deepEqual(scopeBadges(full), {label:'badgeScopeAuthorized',shell:true,ssh:true});
  assert.deepEqual(scopeBadges({...full,paused:true}), {label:'badgeScopePaused',shell:false,ssh:false});
  assert.equal(scopeBadges({security:full.security,capabilities:{shellAndFiles:true}}).ssh, false);
});

test('current tool count rejects historic, conflicting or out-of-scope counts', () => {
  const old = {oneClick:{mcpTools:26}};
  const desktop = {...old, capabilities:{activeTools:26}};
  assert.equal(currentToolCount(old), undefined);
  assert.equal(currentToolCount({...desktop, security:{fullAccess:false}}), undefined);
  assert.equal(currentToolCount({...desktop, layers:{L5_tools:{activeToolCount:2}}}), undefined);
  assert.equal(currentToolCount({...desktop, security:{paused:true}}), 0);
  assert.equal(currentToolCount({...old, security:{fullAccess:false}, capabilities:{activeTools:2}}), 2);
});

test('client read link needs an authenticated scoped status and the discovered loopback port', () => {
  const origin = 'http://127.0.0.1:39142';
  const security = {fullAccess:false,workspaceRoots:['private'],paused:false};
  const health = {ready:true, healthy:true, reachable:true, checkedAt:Date.now(), profile:'fixture'};
  const preflight = {v:1,observedAt:health.checkedAt,code:'verify-client-read'};
  const status = {ok:true, port:39142, tunnelMode:'openai', officialProfile:{valid:true,alias:'fixture',tunnelId:'example'},
    tunnelHealth:health, capabilities:{activeTools:2}, security, clientReadCheckSupported:true,clientReadPreflight:preflight};
  assert.equal(clientReadLink(status, origin), origin+'/ui#client-read');
  assert.equal(clientReadDecision(status,origin,health.checkedAt+35000),'verify-client-read');
  assert.equal(clientReadDecision(status,origin,health.checkedAt+35001),'refresh-observation');
  for (const [p,code] of [
    [undefined,'review-upgrade'], [null,'not-ready'], [{...preflight,v:2},'not-ready'],
    [{...preflight,code:'__proto__'},'not-ready'], [{...preflight,code:'constructor'},'not-ready'],
    [{...preflight,observedAt:health.checkedAt-36000},'refresh-observation'],
    [{...preflight,observedAt:health.checkedAt+60000},'refresh-observation'],
    ...['review-upgrade','review-workspace','review-profile','resolve-ambiguity','context-changed',
      'check-pause','bridge-paused','check-tunnel','wait-for-poll','not-ready'].map(code=>[{...preflight,code},code]),
  ]) {
    const observed = {...status,clientReadPreflight:p};
    assert.equal(clientReadDecision(observed,origin),code);
    assert.equal(clientReadLink(observed,origin),'');
    assert.equal(clientReadDecision({...observed,paused:true},origin),'bridge-paused');
  }
  const readOnly = {...status, security:{...security,workspaceReadOnly:true},
    capabilities:{activeTools:1,workspaceTools:['read_file']},
    workspaceAccess:{version:1,mode:'read-only',rootCount:1,canRead:true,canCreate:false,canOverwrite:false}};
  assert.equal(clientReadLink(readOnly,origin),origin+'/ui#client-read');
  assert.equal(scopeBadges(readOnly).label,'badgeScopeReadOnly');
  assert.equal(scopeBadges({...readOnly,paused:true}).label,'badgeScopePaused');
  const withDiagnostic = {...readOnly,capabilities:{...readOnly.capabilities,activeTools:2,httpDiagnosticTools:['echo']}};
  assert.equal(clientReadLink(withDiagnostic,origin),origin+'/ui#client-read');
  for (const diff of [
    {capabilities:{...readOnly.capabilities,activeTools:2}},
    {capabilities:{...readOnly.capabilities,httpDiagnosticTools:['write_file']}},
    {capabilities:{...readOnly.capabilities,computerUseEnabled:true}},
    {security:{...readOnly.security,protectSensitivePaths:'true'}},
    {layers:{L5_tools:{computerUseEnabled:true}}},
    {workspaceAccess:null}, {workspaceAccess:undefined}, {security:{...readOnly.security,workspaceReadOnly:false}},
    {capabilities:{activeTools:1,workspaceTools:['write_file']}},
    {capabilities:{activeTools:2,workspaceTools:['echo','windows_status']}},
    {capabilities:{activeTools:2,workspaceTools:['read_file','write_file']}},
    {capabilities:{activeTools:0,workspaceTools:[]}}, {layers:{L5_tools:{activeToolCount:2}}},
    ...[{canRead:false},{rootCount:2},{version:2},{canCreate:true},{canOverwrite:true},{mode:'read-write'}]
      .map(patch=>({workspaceAccess:{...readOnly.workspaceAccess,...patch}})),
  ]) {
    assert.equal(clientReadLink({...readOnly,...diff},origin),'');
    assert.notEqual(scopeBadges({...readOnly,...diff}).label,'badgeScopeReadOnly');
  }
  const writable = {...status,workspaceAccess:{version:1,mode:'read-write',rootCount:1,
    canRead:true,canCreate:true,canOverwrite:true},capabilities:{activeTools:2,workspaceTools:['write_file','read_file']}};
  assert.equal(clientReadLink(writable,origin),origin+'/ui#client-read');
  assert.equal(scopeBadges(writable).label,'badgeScopeReadWrite');
  assert.equal(clientReadNotice(status,origin),'');
  assert.equal(clientReadNotice({...status,profileHold:'profile_changed'},origin),'');
  assert.equal(clientReadNotice({...status,paused:true},origin),'');
  assert.equal(clientReadNotice({...status,clientReadCheckSupported:undefined},origin),'clientReadVersion');
  assert.equal(clientReadNotice({...status,security:{...security,fullAccess:true}},origin),'clientReadWorkspace');
  assert.equal(clientReadNotice({...status,tunnelHealth:{...health,checkedAt:0}},origin),'clientReadPending');
  for (const stale of [{checkedAt:Date.now()-36000},{checkedAt:Date.now()+60000},{checkedAt:null},
    {profile:'other'}, {paused:true}, {pollOverdue:true}, {pollRetrying:true}, {ambiguous:true},
    {healthy:false}, {reachable:false}, {profileHold:'profile_changed'}]) {
    assert.equal(clientReadLink({...status,tunnelHealth:{...health,...stale}},origin),'');
  }
  for (const diff of [{ok:false}, {port:99999}, {port:39140}, {tunnelMode:'local'}, {paused:true},
    {clientReadCheckSupported:undefined}, {capabilities:{activeTools:26}},
    {security:{...security,fullAccess:true}}, {security:{...security,workspaceRoots:[]}},
    {security:{...security,workspaceRoots:['one','two']}}, {tunnelHealth:{ready:false}},
    {tunnelHealth:{ready:true,ambiguous:true}}, {tunnelHealth:{ready:true,profileHold:'profile_changed'}}]) {
    assert.equal(clientReadLink({...status,...diff}, origin), '');
  }
  for (const invalid of [undefined,'https://example.invalid',origin+'@example.invalid',origin+'/?other']) {
    assert.equal(clientReadLink(status, invalid), '');
  }
  const src = fs.readFileSync(path.join(root, 'connect.js'), 'utf8');
  assert.doesNotMatch(src, /\/api\/client-read|AC_HOSTED_READ_/);
});

test('client handoff respects holds and never inherits desktop prompts for unknown or restricted scope', () => {
  const legacy = {dotPrompt:'desktop-tool', dotPromptZh:'desktop-cn', security:{fullAccess:true}};
  for (const lang of ['en', 'zh_CN']) {
    assert.equal(clientHandoff(legacy, lang), lang === 'en' ? legacy.dotPrompt : legacy.dotPromptZh);
    for (const security of [undefined, {fullAccess:false}, {fullAccess:true,workspaceRoots:['private']}]) {
      const prompt = clientHandoff({...legacy,security}, lang);
      assert.match(prompt, /read_file/);
      assert.doesNotMatch(prompt, /desktop|private|write_file|powershell|ssh/i);
    }
    for (const hold of [{paused:true}, {security:{paused:true}}, {tunnelHealth:{profileHold:'profile_changed'}}]) {
      assert.match(clientHandoff({...legacy,...hold}, lang), /Do not call tools|不要调用工具/);
    }
  }
});

test('extension diagnostics separate native permission from Bridge health without prompting', async () => {
  const source = fs.readFileSync(new URL('../connect.js', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('async function extensionDiagnostics('),
    source.indexOf('async function exportDiagLogs('));
  for (const [declared, value, expected] of [[false, true, 'not-declared'], [true, true, 'granted'],
    [true, false, 'not-granted'], [true, null, 'unknown']]) {
    let reads = 0, prompts = 0;
    const chrome = { runtime: { getManifest: () => ({version:'5.11.1', optional_permissions: declared ? ['nativeMessaging'] : []}) },
      permissions: { request() { prompts++; }, async contains() { reads++; if (value === null) throw Error(); return value; } } };
    const info = await runInNewContext(code + ';extensionDiagnostics()', { chrome });
    assert.equal(info.version, '5.11.1');
    assert.equal(info.nativePermission, expected);
    assert.equal(reads, Number(declared));
    assert.equal(prompts, 0);
  }
});

test('loopback revocation invalidates pending reads immediately and regrant wins a late snapshot', async () => {
  const source = fs.readFileSync(new URL('../connect.js', import.meta.url), 'utf8');
  const start = source.indexOf('let permissionRevision =');
  const reads = [], states = [];
  const ctx = { statusRevision: 5, diagFlight: {}, hostPermissionMissing: false,
    renderState() { states.push(ctx.hostPermissionMissing); },
    hasHostPermission: () => new Promise(resolve => reads.push(resolve)) };
  const sync = runInNewContext(source.slice(start, source.indexOf("if (typeof chrome !== 'undefined')", start))
    + ';syncHostPermission', ctx);
  await sync({ origins: ['https://claude.ai/*'] }, true);
  assert.equal(ctx.statusRevision, 5);
  assert.equal(reads.length, 0);
  const revoke = sync({ origins: ['http://127.0.0.1:39140/*'] }, true);
  assert.equal(ctx.statusRevision, 6);
  assert.equal(ctx.diagFlight, null);
  assert.deepEqual(states, [true]);
  const grant = sync({ origins: ['http://127.0.0.1/*'] }, false);
  reads[1](true);
  await grant;
  reads[0](false);
  await revoke;
  assert.deepEqual(states, [true, false]);
});

test('identity hint does not suggest pairing without a reachable Bridge', () => {
  const source = fs.readFileSync(new URL('../connect.js', import.meta.url), 'utf8');
  const start = source.indexOf('const identityHint =');
  const code = source.slice(start, source.indexOf(';', start)) + ';identityHint';
  const hint = (effectiveHello, permissionMissing=false, statusUnverified=false) =>
    runInNewContext(code, { effectiveHello, permissionMissing, statusUnverified });
  assert.equal(hint(null), 'pairingUnknown');
  assert.equal(hint({bridge:false}), 'pairingUnknown');
  assert.equal(hint({bridge:true}, true), 'statusNeedPerm');
  assert.equal(hint({bridge:true}, false, true), 'offlineStatusUnverifiedTitle');
  assert.equal(hint({bridge:true}), 'statusRunningNeedPair');
});

test('permission and locale refresh only query the visible diagnostics drawer', () => {
  const source = fs.readFileSync(new URL('../connect.js', import.meta.url), 'utf8');
  const drawer = {open:false};
  let queries = 0;
  const ctx = { document:{hidden:false}, pageSuspended:false, $: () => drawer,
    refreshExtensionLine() { queries++; } };
  const refresh = runInNewContext(source.slice(source.indexOf('function refreshVisibleExtensionLine()'),
    source.indexOf('async function refreshExtensionLine()')) + ';refreshVisibleExtensionLine', ctx);
  refresh();
  drawer.open = true;
  ctx.document.hidden = true;
  refresh();
  ctx.document.hidden = false;
  ctx.pageSuspended = true;
  refresh();
  assert.equal(queries, 0);
  ctx.pageSuspended = false;
  refresh();
  assert.equal(queries, 1);
});

test('offline extension line ignores stale permission reads and clears old grants on error', async () => {
  const source = fs.readFileSync(new URL('../connect.js', import.meta.url), 'utf8');
  const line = {}, reads = [];
  const ctx = { lang: 'en', $: () => line, extensionDiagnostics: () => new Promise(resolve => reads.push(resolve)) };
  const refresh = runInNewContext(source.slice(source.indexOf('let extensionRevision ='),
    source.indexOf('async function exportDiagLogs(')) + ';refreshExtensionLine', ctx);
  const first = refresh(), second = refresh();
  reads[1]({ version: '5.11.1', nativePermission: 'granted' });
  await second;
  reads[0]({ version: '5.9.1', nativePermission: 'not-granted' });
  await first;
  assert.match(line.textContent, /5\.11\.1.*Granted/);
  ctx.lang = 'zh_CN';
  ctx.extensionDiagnostics = async () => { throw Error('unavailable'); };
  await refresh();
  assert.equal(line.textContent, '扩展 未知 · 原生消息权限：未知');
});

test('diagnostic refresh shares a flight and discards stale Bridge responses', async () => {
  const source = fs.readFileSync(new URL('../connect.js', import.meta.url), 'utf8');
  const calls = [], rendered = [];
  const ctx = { diagFlight: null, activeBridgeOrigin: 'first', extToken: 'fixture', lastStatus: {ok:true},
    hasHostPermission: async () => true, renderDiagLogs: data => rendered.push(data),
    fetchBridge: () => new Promise(resolve => calls.push(resolve)) };
  const { refresh, select } = runInNewContext(source.slice(source.indexOf('function selectBridgeOrigin('),
    source.indexOf('function buildDiagSummaryMarkdown(')) + ';({refresh:fetchDiagLogs,select:selectBridgeOrigin})', ctx);
  const first = refresh();
  assert.equal(refresh(), first);
  await new Promise(setImmediate);
  assert.equal(calls.length, 1);
  ctx.lastLogsData = {ok:true, id:0};
  select('second');
  assert.equal(ctx.lastLogsData, null);
  assert.equal(rendered.shift(), null);
  const second = refresh();
  await new Promise(setImmediate);
  calls[0]({ok:true, data:{ok:true, id:1}});
  assert.equal(await first, null);
  assert.equal(refresh(), second);
  calls[1]({ok:true, data:{ok:true, id:2}});
  assert.equal((await second).id, 2);
  assert.deepEqual(rendered, [{ok:true, id:2}]);
  assert.equal(ctx.diagFlight, null);
  const pending = refresh();
  ctx.extToken = 'changed';
  assert.equal(await pending, null);
  assert.equal(calls.length, 2);
});

test('empty repair stops before dispatch when profile changes during refresh', async () => {
  const source = fs.readFileSync(new URL('../connect.js', import.meta.url), 'utf8');
  const fn = source.slice(source.indexOf('async function runConfigure(')).split('\n  }')[0] + '\n  }';
  const holds = source.slice(source.indexOf('function officialHold('), source.indexOf('export function isBridgeStatusReady'));
  for (const initiallyHeld of [true, false]) {
    const status = { ok: true, tunnelMode: 'openai', tunnelHealth: {} };
    const hold = () => { status.tunnelHealth.profileHold = 'profile_changed'; };
    if (initiallyHeld) hold();
    let dispatched = 0;
    let refreshed = 0;
    await runInNewContext(holds + fn + '; runConfigure(true)', {
      $: () => null,
      lastStatus: status, extToken: 'fixture', activeStep2Channel: 'openai', busy: false,
      isBridgePaused: () => false, renderState() {}, showToast() {}, t: k => k,
      refreshBridgeState() { refreshed++; hold(); }, fetchBridge() { dispatched++; }
    });
    assert.equal(refreshed, initiallyHeld ? 0 : 1);
    assert.equal(dispatched, 0);
  }
});

test('profile review banner distinguishes a held connection from an offline tunnel', () => {
  const source = fs.readFileSync(new URL('../connect.js', import.meta.url), 'utf8');
  const start = source.indexOf('const reviewProfile =');
  const end = source.indexOf('// Step 1', start);
  assert.ok(start >= 0 && end > start);
  function render(overrides) {
    const elements = { reviewProfileLink: { removeAttribute(key) { delete this[key]; } } };
    runInNewContext(source.slice(start, end), {
      activeBridgeOrigin: 'http://127.0.0.1:39142',
      $: id => elements[id] ??= {}, t: key => key, connected: true, isPaused: false,
      activeStep2Channel: 'openai', openaiReadiness: null, unreachable: false,
      recoveryLadder: { mode: 'l3-tunnel-down', port: 39140 }, busy: false, openaiConfigured: true,
      lastStatus: { tunnelMode: 'openai', tunnelHealth: { profileHold: 'profile_changed' } },
      ...overrides
    });
    return elements;
  }
  const held = render({});
  assert.equal(held.offlineNotice.hidden, false);
  assert.equal(held.offlineTitle.textContent, 'profileReviewTitle');
  assert.equal(held.reviewProfileLink.href, 'http://127.0.0.1:39142/ui');
  assert.equal(held.reviewProfileLink.hidden, false);
  assert.equal(render({ isPaused: true }).reviewProfileLink.href, undefined);
  for (const key of ['repairCopyCmdBtn', 'ladderRePairBtn', 'ladderHealTunnelBtn']) assert.equal(held[key].hidden, true);
  assert.equal(render({ isPaused: true }).offlineNotice.hidden, true);
  assert.equal(render({ activeStep2Channel: 'public' }).offlineNotice.hidden, true);
  assert.equal(render({ lastStatus: {}, openaiReadiness: false }).ladderHealTunnelBtn.hidden, false);
});

test('connect.js generates Win+R-safe commands (<= 259 chars) and safe static guards', () => {
  const base = 'https://github.com/Spartina-Technology/agent-continue/releases/latest/download/';
  assert.equal(INSTALL_PS1_URL,base+'install-bridge.ps1');
  assert.equal(BRIDGE_ZIP_URL,base+'agent-continue-windows-bridge.zip');
  assert.ok(fs.readFileSync(path.join(root,'connect.html'),'utf8').includes('href="'+BRIDGE_ZIP_URL+'"'));
  for (let i = 0; i < 20; i++) {
    const code = generatePairCode();
    assert.match(code, /^[A-Za-z0-9_-]{32}$/);
    const cmd = buildInstallCommand(code);
    assert.ok(!cmd.includes('AC_GUIDE'), 'source candidates must not pin a nonexistent Bridge release');
    assert.ok(cmd.includes(INSTALL_PS1_URL));
    const fallback = buildCmdInstallerScript(code);
    assert.ok(!fallback.includes('AC_GUIDE'), 'CMD fallback must use the latest formal Bridge release');
    assert.ok(fallback.includes(INSTALL_PS1_URL));
    assert.ok(cmd.length <= 259, `Command too long for Win+R: ${cmd.length}`);
    assert.ok(cmd.startsWith('powershell -NoP -EP Bypass -c "'));
    assert.ok(cmd.includes(`$s=curl.exe -fL ${INSTALL_PS1_URL};if(!$?){throw}$s|Out-String|iex`));
    assert.ok(cmd.includes('$_|tee ~\\ac.log;pause'));
    assert.equal(fallback.includes('%SystemRoot%'), false, 'CMD fallback must avoid %SystemRoot% cmd expansion');
    assert.ok(fallback.includes('$env:SystemRoot'));
    assert.ok(fallback.includes('Get-Command curl.exe -ErrorAction SilentlyContinue'));
    assert.ok(fallback.includes('--retry 4 --retry-delay 2 --connect-timeout 20 --max-time 60'));
    assert.ok(fallback.includes('$LASTEXITCODE -eq 0 -and $s'));
    assert.ok(fallback.includes('[Net.ServicePointManager]::SecurityProtocol=3072'));
    assert.ok(fallback.includes(`$s=irm '${INSTALL_PS1_URL}'`));
    assert.ok(fallback.includes('$s|Out-String|iex'));
    assert.ok(fallback.includes('~\\ac.log') && fallback.includes('UTF8Encoding'));
  }

  assert.equal(resolveConnectLocale(undefined, 'zh-CN'), 'zh_CN');
  assert.equal(resolveConnectLocale(undefined, 'en-US'), 'en');
  assert.equal(resolveConnectLocale('en', 'zh-CN'), 'en');
  assert.equal(isBridgeStatusReady({ ok: true, oneClick: { ok: true, tunnelReady: true } }), true);
  assert.equal(isBridgeStatusReady({ ok: true, oneClick: { ok: true } }), false);
  const changed = { ok: true, tunnelMode: 'openai', officialProfile: { valid: true },
    tunnelHealth: { ready: true, profileHold: 'profile_changed' }, layers: { L3_transport: { anyChannelReady: true } } };
  assert.equal(isBridgeStatusReady(changed), false);
  assert.equal(readOpenAiTunnelReadiness(changed), null);
  for (const hold of [{paused:true}, {profileHold:'profile_changed'}]) {
    assert.equal(isBridgeStatusReady({ok:true, tunnelMode:'openai', tunnelHealth:{ready:true}, ...hold}), false);
  }
  assert.equal(isBridgeStatusReady({ ok: true, tunnelMode: 'openai', officialProfile: { valid: true } }), false);
  assert.equal(isBridgeStatusReady({ ok: true, capabilities: { paused: true }, layers: { L3_transport: { anyChannelReady: true } } }), false);
  assert.equal(isBridgeStatusReady({ ok: true, tunnelHealth: { ready: false, healthy: true } }), false);
  assert.equal(isBridgeStatusReady({ ok: true, security: { paused: true }, oneClick: { ok: true, tunnelReady: true } }), false);
  assert.equal(isBridgeStatusReady({ ok: true, oneClick: { ok: false, tunnelReady: false } }), false);
  assert.equal(isBridgeStatusReady({ ok: true, tunnelMode: 'openai', officialProfile: { valid: true }, tunnelHealth: { ready: true } }), true);
  assert.equal(isBridgeStatusReady({ ok: true, tunnelMode: 'openai', officialProfile: { valid: true }, tunnelHealth: { ready: false } }), false);
  assert.equal(isBridgeStatusReady({ ok: true, publicEndpoint: { enabled: true, state: 'running', url: 'https://relay.example.workers.dev', mcpUrl: 'https://relay.example.workers.dev/mcp' } }), true);
  assert.equal(isBridgeStatusReady({ ok: true, publicEndpoint: { enabled: true, state: 'failover_active', url: '', mcpUrl: '', backup: { enabled: true, activeFailover: true, mcpUrl: 'https://backup.trycloudflare.com/mcp' } } }), true);
  assert.equal(isBridgeStatusReady({ ok: true, publicEndpoint: { enabled: true, state: 'stopped', url: '', mcpUrl: '' } }), false);
  assert.equal(isBridgeStatusReady({ ok: true, layers: { L3_transport: { anyChannelReady: true } } }), true);
  assert.equal(classifyRecoveryLadder({ readyzOk: true, statusHttp: 401 }), 'l4-re-pair');
  assert.equal(classifyRecoveryLadder({ readyzOk: true, statusHttp: 403 }), 'l4-re-pair');
  assert.equal(classifyRecoveryLadder({ readyzOk: true, statusHttp: 503 }), 'status-unverified');
  assert.equal(classifyRecoveryLadder({ readyzOk: true, statusHttp: 200, statusData: { ok: true, tunnelMode: 'openai', officialProfile: { valid: false }, tunnelHealth: { ready: false } } }), 'l3-tunnel-down');
  assert.equal(classifyRecoveryLadder({ readyzOk: false, statusHttp: 0 }), 'offline');
  assert.match(generateWorkerSecretString(), /^[A-Za-z0-9_-]{32}$/);
  assert.ok(buildClaudeCliMcpCommand('http://127.0.0.1:39140/mcp', 'tok123').includes('claude mcp add --transport http windows-bridge http://127.0.0.1:39140/mcp'));

  const connectCss = fs.readFileSync(path.join(root, 'connect.css'), 'utf8');
  const popupCss = fs.readFileSync(path.join(root, 'popup.css'), 'utf8');
  const designTokens = JSON.parse(fs.readFileSync(path.join(root, 'tokens', 'sunlit-paper.json'), 'utf8'));
  const lightTokens = designTokens.color.light;
  assert.ok(connectCss.includes('--grey-1: #fafaf8;') && !connectCss.includes('#f0f0ee') && !connectCss.includes('#111110'), 'connect.css must use Sunlit Paper 2.0 / Midnight Ink 2.0 tokens consistently');
  for (const [name, css] of [['popup.css', popupCss], ['connect.css', connectCss]]) {
    for (const [prop, tokenKey] of [['--grey-1', 'sheet'], ['--paper', 'elevated'], ['--paper-2', 'surface'], ['--accent', 'accent']]) {
      assert.ok(css.includes(`${prop}: ${lightTokens[tokenKey].$value};`), `${name} must match tokens/sunlit-paper.json for ${prop} (${lightTokens[tokenKey].$value})`);
    }
  }

  const connectJs = fs.readFileSync(path.join(root, 'connect.js'), 'utf8');
  const connectHtml = fs.readFileSync(path.join(root, 'connect.html'), 'utf8');
  assert.equal(/window\.open\s*\(|windows\.create/.test(connectJs + connectHtml), false, 'connect page must never open popups');
  assert.equal(/chrome\.storage\.(?:local|session)\.set\([^)]*(?:apiKey|cloudflareToken|operatorPin|staticBearerToken|relaySecret)/.test(connectJs), false, 'Secrets must never be stored in extension storage');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  assert.ok(manifest.optional_permissions.includes('nativeMessaging'));
  assert.ok(!manifest.permissions.includes('nativeMessaging'));
  const diagnostics = connectJs.match(/async function extensionDiagnostics\(\) \{[\s\S]*?\n  \}/)?.[0];
  assert.ok(diagnostics);
  assert.deepEqual(diagnostics.match(/nativeMessaging/g), ['nativeMessaging']);
  assert.match(diagnostics, /chrome\.permissions\.contains\(\{ permissions: \[permission\] \}\)/);
  assert.doesNotMatch(diagnostics, /permissions\.request/);
  assert.doesNotMatch(connectJs.replace(diagnostics, '') + connectHtml, /nativeMessaging/);
  assert.doesNotMatch(connectJs + connectHtml, /\b(?:connectNative|sendNativeMessage)\b/);
  for (const request of connectJs.matchAll(/chrome\.permissions\.request\(([^)]*)\)/g)) {
    assert.match(request[1], /^\{ origins: (?:patterns|\[origin\]) \}$/);
  }
  const storeJs = connectJs.replace(/\/\*\s*@cws-device-start\s*\*\/.*?\/\*\s*@cws-device-end\s*\*\//gs, '');
  assert.doesNotMatch(storeJs, /nativeMessaging/);
  for (const banned of ['install.ps1', 'install-administrator.ps1', 'devices.html', 'setup.html']) {
    if (banned === 'install.ps1') {
      // install-bridge.ps1 is allowed; bare install.ps1 is banned
      assert.equal(/(?<![\w-])install\.ps1/.test(connectJs + connectHtml), false);
    } else {
      assert.equal((connectJs + connectHtml).includes(banned), false, `Disallowed token ${banned} in connect page`);
    }
  }

  // Ensure Connect button & self-heal code sit outside @cws-device blocks
  const popupHtml = fs.readFileSync(path.join(root, 'popup.html'), 'utf8')
    .replace(/<!--\s*@cws-device-start\s*-->.*?<!--\s*@cws-device-end\s*-->/gs, '');
  assert.ok(popupHtml.includes('id="connectComputer"'));
  const bgJs = fs.readFileSync(path.join(root, 'background.js'), 'utf8')
    .replace(/\/\*\s*@cws-device-start\s*\*\/.*?\/\*\s*@cws-device-end\s*\*\//gs, '');
  assert.ok(bgJs.includes("ac-bridge-heal"));
  assert.ok(bgJs.includes("connect.html"));
});

test('readSanitizedLogTail decodes small and >64KB UTF-16LE Chinese/ASCII logs without NULs or BOM', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-log-utf16-'));
  try {
    const bom = Buffer.from([0xff, 0xfe]);

    // 1. Small UTF-16LE with BOM (ASCII + Chinese including U+4E00 '一' whose low byte is 0x00)
    const smallBomPath = path.join(dir, 'small-bom.log');
    const smallText = '无法连接到远程服务器\r\n一键安装失败: $env:AC_PAIR=\'secretPairValue1234567890\'\r\n';
    fs.writeFileSync(smallBomPath, Buffer.concat([bom, Buffer.from(smallText, 'utf16le')]));
    const smallLines = readSanitizedLogTail(smallBomPath);
    assert.equal(smallLines.length, 2);
    assert.equal(smallLines[0], '无法连接到远程服务器');
    assert.match(smallLines[1], /一键安装失败: \$env:AC_PAIR='\[REDACTED\]'/);
    assert.equal(smallLines.some(l => l.includes('\u0000') || l.includes('\uFEFF')), false);

    // 2. Small UTF-16LE without BOM (NUL-interleaved)
    const smallNoBomPath = path.join(dir, 'small-nobom.log');
    fs.writeFileSync(smallNoBomPath, Buffer.from('Error: 一键配置失败\r\nRetry later\r\n', 'utf16le'));
    const noBomLines = readSanitizedLogTail(smallNoBomPath);
    assert.deepEqual(noBomLines, ['Error: 一键配置失败', 'Retry later']);
    assert.equal(noBomLines.some(l => l.includes('\u0000')), false);

    // 3. Large >64KB UTF-16LE with FF FE BOM (tail offset > 0, pure Chinese + ASCII tail, plus odd-byte tail alignment)
    const largeBomPath = path.join(dir, 'large-bom.log');
    const paddingLine = '这是一条用于填充超过六十四千字节的中文日志记录\r\n';
    const padding = paddingLine.repeat(1800); // > 90 KB in UTF-16LE
    const tailText = '最后一行中文测试：连接成功\r\nFinal ASCII tail line 2026\r\n';
    const largeBuf = Buffer.concat([bom, Buffer.from(padding + tailText, 'utf16le')]);
    assert.ok(largeBuf.length > 65536, `Expected >64KB log, got ${largeBuf.length}`);
    fs.writeFileSync(largeBomPath, largeBuf);
    const largeLines = readSanitizedLogTail(largeBomPath, { maxLines: 5 });
    assert.equal(largeLines.at(-2), '最后一行中文测试：连接成功');
    assert.equal(largeLines.at(-1), 'Final ASCII tail line 2026');
    assert.equal(largeLines.some(l => l.includes('\u0000') || l.includes('\uFEFF')), false);

    // 4. Odd-byte >64KB UTF-16LE with FF FE BOM (verifies offset - (offset % 2) and n - (n % 2) alignment)
    const largeOddPath = path.join(dir, 'large-odd.log');
    fs.writeFileSync(largeOddPath, Buffer.concat([largeBuf, Buffer.from([0x41])]));
    assert.equal(fs.statSync(largeOddPath).size % 2, 1);
    const largeOddLines = readSanitizedLogTail(largeOddPath, { maxLines: 5 });
    assert.equal(largeOddLines.at(-2), '最后一行中文测试：连接成功');
    assert.equal(largeOddLines.at(-1), 'Final ASCII tail line 2026');
    assert.equal(largeOddLines.some(l => l.includes('\u0000') || l.includes('\uFEFF')), false);

    // 5. UTF-8 with BOM still decodes cleanly without U+FEFF
    const utf8BomPath = path.join(dir, 'utf8-bom.log');
    fs.writeFileSync(utf8BomPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('你好 UTF-8\nline 2\n', 'utf8')]));
    assert.deepEqual(readSanitizedLogTail(utf8BomPath), ['你好 UTF-8', 'line 2']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Win+R command and CMD installer execute cleanly under Windows PowerShell 5.1', { skip: process.platform !== 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-winr-cmd-exec-'));
  const psExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const server = http.createServer((req, res) => {
    if (req.url === '/ok.ps1') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end("Write-Output ('OK_PAIR=' + ($env:AC_PAIR.Length))\r\nWrite-Output 'LINE_TWO'\r\n");
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const code = generatePairCode();
    const okUrl = `http://127.0.0.1:${port}/ok.ps1`;
    const failUrl = `http://127.0.0.1:${port}/missing.ps1`;
    const childEnv = {
      ...process.env,
      USERPROFILE: dir,
      HOME: dir,
      HTTP_PROXY: '',
      http_proxy: '',
      NO_PROXY: '127.0.0.1,localhost',
    };

    // 1. Win+R command executes multi-line script via curl.exe -fL ... | Out-String | iex
    const winR = buildInstallCommand(code).replace(INSTALL_PS1_URL, okUrl).replace(';pause}"', ';exit 1}"');
    const winRBody = winR.slice(winR.indexOf('-c "') + 4, -1);
    const { stdout: okOut } = await execFileAsync(psExe, ['-NoP', '-EP', 'Bypass', '-Command', winRBody], {
      env: childEnv,
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    });
    assert.match(okOut, /OK_PAIR=32/);
    assert.match(okOut, /LINE_TWO/);

    // 2. Win+R command failure writes UTF-16LE ~\ac.log readable by readSanitizedLogTail without NULs
    const winRFail = buildInstallCommand(code).replace(INSTALL_PS1_URL, failUrl).replace(';pause}"', ';exit 1}"');
    const winRFailBody = winRFail.slice(winRFail.indexOf('-c "') + 4, -1);
    let winRFailed = false;
    try {
      await execFileAsync(psExe, ['-NoP', '-EP', 'Bypass', '-Command', winRFailBody], {
        env: childEnv,
        encoding: 'utf8',
        timeout: 15000,
        windowsHide: true,
      });
    } catch {
      winRFailed = true;
    }
    assert.equal(winRFailed, true);
    const acLogPath = path.join(dir, 'ac.log');
    assert.ok(fs.existsSync(acLogPath), 'Win+R failure must create ~\\ac.log');
    const decodedFailLog = readSanitizedLogTail(acLogPath);
    assert.ok(decodedFailLog.length > 0, 'readSanitizedLogTail must decode Win+R ac.log');
    assert.equal(decodedFailLog.some(l => l.includes('\u0000') || l.includes(code)), false);

    // 3. CMD installer executes cleanly via cmd.exe /c (success + UTF-8 error log on failure)
    const cmdOkPath = path.join(dir, 'install-ok.cmd');
    fs.writeFileSync(cmdOkPath, buildCmdInstallerScript(code)
      .replaceAll(INSTALL_PS1_URL, okUrl)
      .replace(';pause;exit 1', ';exit 1')
      .replace('if errorlevel 1 pause', 'if errorlevel 1 exit /b 1'), 'ascii');
    const { stdout: cmdOut } = await execFileAsync(process.env.ComSpec || 'cmd.exe', ['/c', cmdOkPath], {
      env: childEnv,
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    });
    assert.match(cmdOut, /OK_PAIR=32/);
    assert.match(cmdOut, /LINE_TWO/);

    fs.unlinkSync(acLogPath);
    const cmdFailPath = path.join(dir, 'install-fail.cmd');
    fs.writeFileSync(cmdFailPath, buildCmdInstallerScript(code)
      .replaceAll(INSTALL_PS1_URL, failUrl)
      .replace('--retry 4 --retry-delay 2', '--retry 0')
      .replace(';pause;exit 1', ';exit 1')
      .replace('if errorlevel 1 pause', 'if errorlevel 1 exit /b 1'), 'ascii');
    let cmdFailed = false;
    try {
      await execFileAsync(process.env.ComSpec || 'cmd.exe', ['/c', cmdFailPath], {
        env: childEnv,
        encoding: 'utf8',
        timeout: 15000,
        windowsHide: true,
      });
    } catch {
      cmdFailed = true;
    }
    assert.equal(cmdFailed, true);
    assert.ok(fs.existsSync(acLogPath), 'CMD installer failure must create ~\\ac.log');
    const rawCmdLog = fs.readFileSync(acLogPath);
    assert.equal(rawCmdLog[0] === 0xff && rawCmdLog[1] === 0xfe, false, 'CMD catch must write UTF-8, not UTF-16LE');
    const decodedCmdLog = readSanitizedLogTail(acLogPath);
    assert.ok(decodedCmdLog.length > 0);
    assert.equal(decodedCmdLog.some(l => l.includes(code)), false);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function setFixturePolicy(status, patch) {
  Object.assign(status.security, patch);
  const {paused, computerUseEnabled} = status.security;
  const activeTools = paused ? 0 : (computerUseEnabled ? 26 : 18);
  Object.assign(status.capabilities, {paused, computerUseEnabled, activeTools, computerUse:!paused && computerUseEnabled});
  Object.assign(status.layers.L5_tools, {computerUseEnabled, activeToolCount:activeTools, state:paused ? 'warn' : 'ok'});
  Object.assign(status.layers.L6_revocation, {paused, state:paused ? 'paused' : 'ok'});
}

test('scope and pause transitions agree across snapshots; a stale layer is not trusted', () => {
  const status = {security:{paused:false}, capabilities:{}, layers:{L5_tools:{},L6_revocation:{}}};
  for (const [patch,expected] of [[{computerUseEnabled:true},26],[{computerUseEnabled:false},18],
      [{paused:true},0],[{paused:false},18]]) {
    setFixturePolicy(status,patch);
    assert.equal(currentToolCount(status),expected);
    assert.equal(status.layers.L5_tools.activeToolCount,expected);
    assert.equal(reportedDesktopScope(status),status.security.computerUseEnabled);
  }
  Object.assign(status.layers.L5_tools,{computerUseEnabled:true,activeToolCount:26});
  assert.equal(currentToolCount(status),undefined);
  assert.equal(reportedDesktopScope(status),null);
});

test('connect.html pairs automatically, handles project-key Tunnel ID prompt, connects, and keeps API key out of storage in Chromium MV3', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-connect-e2e-'));
  let context = null;
  let pairingOpen = false;
  let publicProbeWrongTarget = false;
  let tailscaleNeedFunnelEnable = false;
  let expectedCode = '';
  let pairedToken = '';
  let statusState = null;
  let selfTestBusy = false;

  try {
    context = await chromium.launchPersistentContext(userDataDir, {
      channel: 'chromium',
      headless: process.env.TEST_HEADED !== '1',
      args: [
        `--disable-extensions-except=${root}`,
        `--load-extension=${root}`,
        '--no-sandbox',
      ],
    });
    let sw = context.serviceWorkers()[0];
    if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
    const extId = new URL(sw.url()).host;
    const expectedOrigin = `chrome-extension://${extId}`;

    // No Bridge until the simulated installer runs. Never probe real fallback ports.
    await context.route(/^https?:\/\//, async route => {
      const req = route.request();
      if (!expectedCode || !req.url().startsWith(`${BRIDGE_ORIGIN}/ext/`)) return route.abort();
      const pathname = new URL(req.url()).pathname;
      const originHeader = req.headers()['origin'] || '';
      const corsHeaders = {
        'Access-Control-Allow-Origin': expectedOrigin,
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-Agent-Continue-Ext-Token',
      };
      if (originHeader && originHeader !== expectedOrigin) {
        return route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'extension_origin_not_allowed' }) });
      }
      if (req.method() === 'OPTIONS') {
        return route.fulfill({ status: 204, headers: corsHeaders });
      }
      if (pathname === '/ext/hello') {
        return route.fulfill({
          status: 200,
          headers: corsHeaders,
          contentType: 'application/json',
          body: JSON.stringify({ bridge: true, version: '5.0.2', paired: Boolean(pairedToken), pairingOpen, port: 39140 }),
        });
      }
      if (pathname === '/ext/pair') {
        const body = JSON.parse(req.postData() || '{}');
        if (!pairingOpen || body.pairCode !== expectedCode) {
          return route.fulfill({ status: 403, headers: corsHeaders, contentType: 'application/json', body: JSON.stringify({ error: 'invalid_or_expired_pair_code' }) });
        }
        pairingOpen = false;
        pairedToken = 'tok_mock_extension_1234567890';
        statusState = {
          ok: true,
          port: 39140,
          mcpUrl: `${BRIDGE_ORIGIN}/mcp`,
          tunnelMode: 'openai',
          officialProfile: { exists: false, valid: false, tunnelId: null, hasApiKeyRef: false },
          security: { paused: false, computerUseEnabled: true },
          capabilities: { shellAndFiles: true, sshJumpHost: true, computerUse: true, computerUseEnabled: true, paused: false, activeTools: 26, totalTools: 26 },
          layers: {
            L2_device: { state: 'ok', version: '5.9.0', port: 39140, startupRegistrationVerified: false },
            L3_transport: { state: 'muted', anyChannelReady: false, mode: 'openai', openaiTunnel: { configured: false, ready: false }, publicEndpoint: { active: false }, localLoopback: { ready: true } },
            L4_identity: { state: 'ok', pairedExtensionCount: 1, oauthClientCount: 0, oauthClientNames: [], activeOAuthTokenCount: 0, openaiKeyStored: false },
            L5_tools: { state: 'ok', activeToolCount: 26, coreTools: 18, computerUseTools: 8, computerUseEnabled: true },
            L6_revocation: { state: 'ok', paused: false },
          },
          oneClick: null,
          dotPrompt: 'Call windows_status now.',
          detectedTransports: { openai: true, tailscale: true, cloudflared: true },
          publicEndpoint: { enabled: false, provider: 'tailscale-funnel', hostname: '', state: 'stopped', url: '', mcpUrl: '', stable: true, error: '', enableUrl: '' },
          localMcpUrl: `${BRIDGE_ORIGIN}/mcp`,
        };
        return route.fulfill({
          status: 200,
          headers: corsHeaders,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, token: pairedToken }),
        });
      }
      if (req.headers()['x-agent-continue-ext-token'] !== pairedToken) {
        return route.fulfill({ status: 403, headers: corsHeaders, contentType: 'application/json', body: JSON.stringify({ error: 'invalid_extension_token' }) });
      }
      if (pathname === '/ext/status') {
        return route.fulfill({ status: 200, headers: corsHeaders, contentType: 'application/json', body: JSON.stringify(statusState) });
      }
      if (pathname === '/ext/one-click' || pathname === '/ext/repair') {
        const body = JSON.parse(req.postData() || '{}');
        if (!body.tunnelId && !statusState.officialProfile?.tunnelId) {
          const resp = {
            ok: false,
            needsInput: true,
            needs: ['tunnelId'],
            steps: [{ id: 'tunnel', title: 'OpenAI Tunnel', titleZh: 'OpenAI 隧道', status: 'action_needed', detail: 'Need Tunnel ID' }],
            summary: 'Project key requires an existing Tunnel ID.',
            summaryZh: '请补充已有 Tunnel ID。',
          };
          statusState.oneClick = resp;
          return route.fulfill({ status: 200, headers: corsHeaders, contentType: 'application/json', body: JSON.stringify(resp) });
        }
        const tid = body.tunnelId || statusState.officialProfile.tunnelId;
        const resp = {
          ok: true,
          needsInput: false,
          needs: [],
          tunnelId: tid,
          mcpTools: 26,
          tunnelReady: true,
          persistenceState: 'Running',
          doctor: { ok: true, passed: 12, failed: 0, skipped: 3 },
          steps: [
            { id: 'env', title: 'Environment Check', titleZh: '本机环境检查', status: 'pass', detail: 'OK' },
            { id: 'doctor', title: 'Official Doctor', titleZh: '官方 Doctor', status: 'pass', detail: '12 PASS' },
          ],
          summary: 'All green: OpenAI Official Tunnel + 26-tool Windows/Computer Use MCP ready.',
          summaryZh: '全部就绪：OpenAI 官方隧道 + 26 工具 MCP 已打通。',
        };
        statusState.officialProfile = { exists: true, valid: true, tunnelId: tid, hasApiKeyRef: true, hasFullMcp: true };
        statusState.tunnelHealth = { ready: true };
        statusState.layers.L3_transport = {
          ...statusState.layers.L3_transport,
          state: 'ok',
          anyChannelReady: true,
          openaiTunnel: { configured: true, ready: true },
        };
        statusState.oneClick = resp;
        return route.fulfill({ status: 200, headers: corsHeaders, contentType: 'application/json', body: JSON.stringify(resp) });
      }
      if (pathname === '/ext/scope') {
        const body = JSON.parse(req.postData() || '{}');
        setFixturePolicy(statusState,{computerUseEnabled:body.computerUseEnabled !== false});
        return route.fulfill({
          status: 200,
          headers: corsHeaders,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, security: statusState.security, capabilities: statusState.capabilities }),
        });
      }
      if (pathname === '/ext/pause' || pathname === '/ext/resume') {
        const paused = pathname === '/ext/pause';
        setFixturePolicy(statusState,{paused});
        return route.fulfill({
          status: 200,
          headers: corsHeaders,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, paused, security: statusState.security, capabilities: statusState.capabilities }),
        });
      }
      if (pathname === '/ext/public-endpoint') {
        const body = JSON.parse(req.postData() || '{}');
        if (body.enabled) {
          if (body.provider === 'tailscale-funnel' && tailscaleNeedFunnelEnable) {
            statusState.publicEndpoint = {
              enabled: false,
              provider: 'tailscale-funnel',
              hostname: 'win-pc.tail9a21.ts.net',
              state: 'error',
              url: '',
              mcpUrl: '',
              stable: true,
              error: 'tailscale_funnel_not_enabled',
              enableUrl: 'https://login.tailscale.com/f/funnel?node=mockNode1',
            };
            return route.fulfill({
              status: 502,
              headers: corsHeaders,
              contentType: 'application/json',
              body: JSON.stringify({
                ok: false,
                code: 'tailscale_funnel_not_enabled',
                error: 'tailscale_funnel_not_enabled: https://login.tailscale.com/f/funnel?node=mockNode1',
                publicEndpoint: statusState.publicEndpoint,
              }),
            });
          }
          let url = 'https://demo-public.trycloudflare.com';
          if (body.provider === 'cloudflare-named') {
            url = `https://${body.hostname || 'fixed.example.com'}`;
          } else if (body.provider === 'cloudflare-worker') {
            url = String(body.relayUrl || 'https://agent-continue-relay.example.workers.dev').replace(/\/mcp\/?$/i, '').replace(/\/+$/, '');
          } else if (body.provider === 'tailscale-funnel') {
            url = 'https://win-pc.tail9a21.ts.net';
          }
          statusState.publicEndpoint = {
            enabled: true,
            provider: body.provider || 'cloudflare-quick',
            hostname: body.hostname || '',
            relayUrl: body.provider === 'cloudflare-worker' ? url : '',
            state: 'running',
            url,
            mcpUrl: `${url}/mcp`,
            stable: body.provider !== 'cloudflare-quick',
            error: '',
            enableUrl: '',
            backup: body.backupProvider
              ? {
                  enabled: true,
                  provider: body.backupProvider,
                  mode: body.backupProvider === 'cloudflare-quick' ? 'auto-failover' : 'dual-active',
                  hostname: body.backupHostname || '',
                  state: body.backupProvider === 'cloudflare-quick' ? 'standby' : 'running',
                  activeFailover: false,
                  url: body.backupProvider === 'cloudflare-named' ? `https://${body.backupHostname || 'backup.example.com'}` : '',
                  mcpUrl: body.backupProvider === 'cloudflare-named' ? `https://${body.backupHostname || 'backup.example.com'}/mcp` : '',
                  stable: body.backupProvider !== 'cloudflare-quick',
                  error: '',
                }
              : { enabled: false, provider: '', mode: '', hostname: '', state: 'stopped', activeFailover: false, url: '', mcpUrl: '', stable: false, error: '' },
          };
          statusState.mcpUrl = `${url}/mcp`;
        } else {
          statusState.publicEndpoint = {
            enabled: false,
            provider: statusState.publicEndpoint?.provider || 'cloudflare-quick',
            hostname: '',
            relayUrl: '',
            state: 'stopped',
            url: '',
            mcpUrl: '',
            stable: false,
            error: '',
          };
          statusState.mcpUrl = `${BRIDGE_ORIGIN}/mcp`;
        }
        return route.fulfill({
          status: 200,
          headers: corsHeaders,
          contentType: 'application/json',
          body: JSON.stringify({ ...statusState, ok: true }),
        });
      }
      if (pathname === '/ext/reveal-secrets') {
        return route.fulfill({
          status: 200,
          headers: { ...corsHeaders, 'Cache-Control': 'no-store' },
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            operatorPin: '8421-9930-5512',
            staticBearerToken: 'acb_synthetic_bearer_token_for_test',
            mcpUrl: statusState.mcpUrl,
            localMcpUrl: statusState.localMcpUrl,
          }),
        });
      }
      if (pathname === '/ext/self-test') {
        if (selfTestBusy) return route.fulfill({status:409, headers:corsHeaders,
          contentType:'application/json', body:JSON.stringify({ok:false, error:'self_test_already_running'})});
        const body = JSON.parse(req.postData() || '{}');
        const selfTestReceipt = {
          ok: true,
          testedAt: '2026-12-10T16:30:00.000Z',
          totalLatencyMs: 24,
          failingLayer: null,
          checks: {
            unauthRejected: { ok: true, status: 401 },
            loopbackToolRoundTrip: { ok: true, latencyMs: 14, invalidSessionStatus: 404 },
            publicDiscovery: body.probePublicDiscovery ? {
              ok: true, status: 200, latencyMs: 9,
              targetDigest: createHash('sha256').update(
                publicProbeWrongTarget ? 'https://alternate-relay.example.invalid' : statusState.publicEndpoint.url,
              ).digest('hex'),
            } : { skipped: true },
            revokedTokenRejected: { ok: true, status: 401 },
            pauseGateVerified: body.verifyPauseGate === false ? { skipped: true } : { ok: true, status: 423 },
          },
          layers: {
            L2_device: { state: 'ok', version: '5.9.0', port: 39140, startupRegistrationVerified: true },
            L3_transport: { state: 'ok', anyChannelReady: true, mode: 'cloudflare-worker', openaiTunnel: { configured: true, ready: true }, publicEndpoint: { active: Boolean(statusState.publicEndpoint?.state === 'running'), provider: statusState.publicEndpoint?.provider || '' }, localLoopback: { ready: true } },
            L4_identity: { state: 'ok', pairedExtensionCount: 1, oauthClientCount: 2, oauthClientNames: ['ChatGPT', 'Gemini'], activeOAuthTokenCount: 2, openaiKeyStored: true },
            L5_tools: { state: 'ok', activeToolCount: 26, coreTools: 18, computerUseTools: 8, computerUseEnabled: true },
            L6_revocation: { state: 'ok', paused: false },
          },
        };
        statusState.layers = selfTestReceipt.layers;
        return route.fulfill({ status: 200, headers: corsHeaders, contentType: 'application/json', body: JSON.stringify(selfTestReceipt) });
      }
      if (pathname === '/ext/revoke') {
        pairedToken = '';
        statusState.publicEndpoint = { enabled: false, provider: 'cloudflare-quick', hostname: '', state: 'stopped', url: '', mcpUrl: '', stable: false, error: '' };
        return route.fulfill({
          status: 200,
          headers: corsHeaders,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, revoked: true, paused: true }),
        });
      }
      return route.fulfill({ status: 404, headers: corsHeaders, contentType: 'application/json', body: '{}' });
    });

    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(`${expectedOrigin}/connect.html`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#firstInstallTitle');
    assert.ok(await page.locator('#copyInstallBtn').isHidden());
    assert.ok(await page.locator('#apiKeyInput').isHidden());

    // Mock clipboard & permissions cleanly in extension context if permission dialog would block automated click
    await page.evaluate(() => {
      if (chrome.permissions) {
        chrome.permissions.contains = async () => true;
        chrome.permissions.request = async () => true;
      }
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          attempts: 0,
          async writeText(text) {
            if (++this.attempts === 1) throw new DOMException('Clipboard denied', 'NotAllowedError');
            this.lastWrite = text;
          },
        },
        configurable: true,
      });
    });

    // An unreachable Bridge is not permission to copy or install anything.
    const toast = page.locator('#toast');
    const waitHint = page.locator('#step1WaitHint');
    const copied = /command copied|命令已复制/i;
    await page.click('#detectBridgeBtn');
    await page.waitForFunction(() => /unreachable|暂时无法连接/.test(document.getElementById('toast').textContent));
    assert.equal(await page.evaluate(() => navigator.clipboard.attempts), 0);
    assert.deepEqual(await page.evaluate(() => chrome.storage.local.get(['acPairCode', 'acPairCreatedAt'])), {});
    await page.click('#firstInstallTitle');
    assert.ok(await page.locator('#copyInstallBtn').isVisible());

    // A rejected write must not tell the user to paste an uncopied command.
    await page.click('#copyInstallBtn');
    await page.waitForFunction(() => /retry|again|重试|再试|重新复制/i.test(document.getElementById('step1WaitHint').textContent));
    assert.equal(await page.evaluate(() => navigator.clipboard.attempts), 1);
    assert.ok(await page.locator('#installGuide').isHidden());
    assert.doesNotMatch(await toast.innerText(), copied);
    assert.doesNotMatch(await waitHint.textContent(), /command copied|命令已复制|Ctrl\+V/i);
    assert.doesNotMatch(await page.locator('#valConnector').innerText(), /Waiting for command|等待运行命令/i);
    assert.match(await toast.getAttribute('class'), /\berror\b/);
    const feedback = await page.locator('#toast:visible, #step1WaitHint:visible').allInnerTexts();
    assert.match(feedback.join(' '), /retry|again|重试|再试|重新复制/i);

    // Retry on the same page and verify the accepted write matches the command used for pairing.
    await page.click('#copyInstallBtn');
    await page.waitForSelector('#toast:not(.error)', { state: 'visible', timeout: 5000 });
    assert.match(await toast.innerText(), copied);
    assert.match(await waitHint.innerText(), copied);
    await page.waitForSelector('#cmdPreviewCode', { state: 'visible' });
    assert.ok(await page.locator('#installGuide').isVisible());
    const cmdText = await page.locator('#cmdPreviewCode').textContent();
    assert.equal(await page.evaluate(() => navigator.clipboard.attempts), 2);
    assert.equal(await page.evaluate(() => navigator.clipboard.lastWrite), cmdText);
    assert.ok(cmdText.length <= 259, `Rendered command exceeds 259 chars: ${cmdText.length}`);
    const storageBefore = await page.evaluate(() => chrome.storage.local.get(['acPairCode']));
    expectedCode = storageBefore.acPairCode;
    assert.match(expectedCode, /^[A-Za-z0-9_-]{32}$/);
    assert.equal(cmdText, buildInstallCommand(expectedCode));

    // Simulate Win+R script having written extension-pairing.json -> poll auto-pairs!
    pairingOpen = true;
    await page.waitForFunction(() => document.getElementById('cardStep1')?.classList.contains('is-done'), null, { timeout: 10000 });
    assert.ok(await page.locator('#firstInstall').isHidden());
    assert.ok(await page.locator('#installGuide').isHidden());
    assert.equal(await page.locator('#cmdPreviewCode').textContent(), '');

    // Step 2a: Project key only -> reveals #tunnelIdRow
    assert.equal(await page.locator('#connectionDetails').isHidden(),true);
    assert.equal(await page.locator('#readAction').getAttribute('data-action'),'setup');
    assert.equal(await page.locator('#clientReadLink').getAttribute('href'),null);
    await page.click('#readAction');
    assert.equal(await page.locator('#readMore').getAttribute('aria-expanded'),'true');
    await page.fill('#apiKeyInput', 'sk-proj-test-never-stored');
    await page.click('#configureBtn');
    await page.waitForSelector('#tunnelIdRow:not([hidden])', { timeout: 5000 });

    // Step 2b: Fill Tunnel ID, observe live tunnel readiness, and clear the API key.
    await page.fill('#tunnelIdInput', 'tunnel_e2e_12345678');
    await page.click('#configureBtn');
    await page.waitForFunction(() => document.getElementById('cardStep2')?.classList.contains('is-done'), null, { timeout: 5000 });

    assert.equal(await page.inputValue('#apiKeyInput'), '', 'API key input must clear on success');
    assert.ok(await page.locator('#apiKeyInput').isHidden());
    assert.ok(await page.locator('#openaiSetupTitle').isVisible());
    assert.equal(await page.locator('#step3TunnelId').textContent(), 'tunnel_e2e_12345678');

    // Multi-Assistant Connector Hub: 6-Layer Self-Test, Gemini, Cloudflare Worker Relay (default), Secret Gen, Discovery Probe, Claude, DeepSeek/Kimi/GLM/MiniMax, Reveal Secrets, Responsive Check
    assert.ok(await page.locator('#runSelfTestBtn').isHidden());
    await page.click('#layerMatrixTitle');
    await page.click('#runSelfTestBtn');
    await page.waitForSelector('#selfTestResult:not([hidden])', { timeout: 5000 });
    assert.equal(await page.locator('#selfTestStatusPill').textContent(), 'PASS');
    assert.match(await page.locator('#selfTestSummaryText').textContent(), /Hosted client calls not tested|未测试外部客户端调用/);
    assert.ok((await page.locator('#selfTestChecks').textContent()).includes('echo+windows_status: ok 14ms'));
    selfTestBusy = true;
    await page.click('#runSelfTestBtn');
    await page.waitForFunction(() => !document.getElementById('runSelfTestBtn').disabled);
    assert.equal(await page.locator('#selfTestResult').isVisible(), true);
    assert.equal(await page.locator('#selfTestStatusPill').textContent(), 'PASS');
    selfTestBusy = false;
    assert.ok((await page.locator('#layerValL4').textContent()).includes('OAuth 2'));

    await page.click('#tabChatgpt');
    await page.waitForSelector('#panelChatgpt:not([hidden])', { timeout: 5000 });
    await page.click('#switchToPublicOauthBtn');
    await page.waitForSelector('#step2RelayBox:not([hidden])', { timeout: 5000 });
    await page.waitForSelector('#guideGemini:not([hidden])', { timeout: 5000 });
    assert.equal(await page.locator('#panelChatgpt').isHidden(), true);
    assert.equal(await page.locator('#publicProviderSelect').inputValue(), 'tailscale-funnel', 'default provider must be zero-CF tailscale-funnel');
    assert.equal(await page.locator('#publicTailscaleFields').isHidden(), false);
    assert.equal(await page.locator('#publicWorkerFields').isHidden(), true);
    assert.equal(await page.locator('#publicEphemeralWarn').isHidden(), true);
    assert.ok((await page.locator('#tailscaleDetectPill').textContent()).length > 0);
    await page.click('#copyTailscaleWingetBtn');
    const copiedWinget = await page.evaluate(() => navigator.clipboard.lastWrite);
    assert.equal(copiedWinget, 'winget install Tailscale.Tailscale');

    tailscaleNeedFunnelEnable = true;
    await page.click('#enablePublicEndpointBtn');
    await page.waitForSelector('#tailscaleEnableActionRow:not([hidden])', { timeout: 5000 });
    assert.equal(
      await page.locator('#tailscaleEnableLink').getAttribute('href'),
      'https://login.tailscale.com/f/funnel?node=mockNode1',
    );
    tailscaleNeedFunnelEnable = false;
    await page.click('#enablePublicEndpointBtn');
    await page.waitForFunction(() => (document.getElementById('publicMcpUrlCode')?.textContent || '').includes('win-pc.tail9a21.ts.net/mcp'), null, { timeout: 5000 });
    assert.equal(await page.locator('#tailscaleEnableActionRow').isHidden(), true);

    await page.selectOption('#publicProviderSelect', 'cloudflare-worker');
    await page.waitForSelector('#publicWorkerFields:not([hidden])', { timeout: 5000 });
    assert.equal(
      await page.locator('#workerDeployGuideLink').getAttribute('href'),
      'https://deploy.workers.cloudflare.com/?url=https://github.com/Spartina-Technology/agent-continue-relay',
    );
    await page.click('#generateWorkerSecretBtn');
    const generatedSecret = await page.inputValue('#publicWorkerSecretInput');
    assert.match(generatedSecret, /^[A-Za-z0-9_-]{32}$/);
    const storageGenSecret = JSON.stringify(await page.evaluate(() => chrome.storage.local.get(null)));
    assert.equal(storageGenSecret.includes(generatedSecret), false, 'Generated RELAY_SECRET must never persist in chrome.storage');
    await page.selectOption('#publicProviderSelect', 'cloudflare-named');
    await page.waitForSelector('#publicNamedFields:not([hidden])', { timeout: 5000 });
    await page.selectOption('#publicProviderSelect', 'cloudflare-worker');
    await page.waitForSelector('#publicWorkerFields:not([hidden])', { timeout: 5000 });
    await page.selectOption('#backupProviderSelect', 'cloudflare-named');
    await page.waitForSelector('#backupNamedFields:not([hidden])', { timeout: 5000 });
    await page.fill('#backupHostnameInput', 'backup-mcp.example.com');
    await page.fill('#backupTokenInput', 'cf_backup_token_never_saved_in_ext');
    await page.selectOption('#backupProviderSelect', 'cloudflare-quick');
    assert.equal(await page.locator('#backupNamedFields').isHidden(), true);
    await page.fill('#publicWorkerUrlInput', 'https://agent-continue-relay.example.workers.dev/mcp');
    await page.fill('#publicWorkerSecretInput', 'worker_secret_never_saved_in_ext_123456');
    await page.click('#enablePublicEndpointBtn');
    await page.waitForFunction(() => (document.getElementById('publicMcpUrlCode')?.textContent || '').includes('agent-continue-relay.example.workers.dev/mcp'), null, { timeout: 5000 });
    publicProbeWrongTarget = true;
    await page.click('#verifyPublicDiscoveryBtn');
    await page.waitForFunction(() => document.getElementById('publicDiscoveryStatus')?.textContent
      === 'The probed public address was not confirmed.', null, { timeout: 5000 });
    publicProbeWrongTarget = false;
    assert.equal(await page.locator('#selfTestResult').getAttribute('hidden') !== null, true,
      'a replacement status without a Bridge receipt must clear the old PASS');
    await page.click('#verifyPublicDiscoveryBtn');
    await page.waitForFunction(() => (document.getElementById('publicDiscoveryStatus')?.textContent || '').includes('verified'), null, { timeout: 5000 });
    assert.equal(await page.locator('#publicDiscoveryStatus').isVisible(), true);
    await page.waitForSelector('#backupStatusRow:not([hidden])', { timeout: 5000 });
    assert.equal(await page.inputValue('#publicWorkerSecretInput'), '', 'RELAY_SECRET input must clear after enable');
    assert.equal(await page.inputValue('#backupTokenInput'), '', 'Backup tunnel token must clear after enable');
    const storageAfterWorker = JSON.stringify(await page.evaluate(() => chrome.storage.local.get(null)));
    assert.equal(storageAfterWorker.includes('worker_secret_never_saved_in_ext_123456'), false, 'RELAY_SECRET must never be saved in chrome.storage');
    assert.equal(storageAfterWorker.includes('cf_backup_token_never_saved_in_ext'), false, 'Backup tunnel token must never be saved in chrome.storage');
    assert.equal(storageAfterWorker.includes('relaySecret'), false, 'relaySecret key must never be saved in chrome.storage');

    await page.selectOption('#publicProviderSelect', 'cloudflare-quick');
    await page.waitForSelector('#publicEphemeralWarn:not([hidden])', { timeout: 5000 });
    await page.selectOption('#backupProviderSelect', '');
    await page.click('#enablePublicEndpointBtn');
    await page.waitForFunction(() => (document.getElementById('publicMcpUrlCode')?.textContent || '').includes('demo-public.trycloudflare.com/mcp'), null, { timeout: 5000 });
    assert.equal(await page.locator('#publicDiscoveryStatus').isHidden(), true);
    assert.ok((await page.locator('#badgeScopePublic').getAttribute('class')).includes('active'));
    assert.ok((await page.locator('#geminiOauthSummary').textContent()).includes('ChatGPT, Gemini'));

    await page.click('#revealSecretsBtn');
    await page.waitForSelector('#secretsBody:not([hidden])', { timeout: 5000 });
    assert.equal(await page.locator('#revealedPinCode').textContent(), '8421-9930-5512');
    assert.ok((await page.locator('#bearerConfigSnippet').textContent()).includes('acb_synthetic_bearer_token_for_test'));
    const midStorage = JSON.stringify(await page.evaluate(() => chrome.storage.local.get(null)));
    assert.equal(midStorage.includes('8421-9930-5512'), false, 'Operator PIN must never be saved in chrome.storage');
    assert.equal(midStorage.includes('acb_synthetic_bearer_token_for_test'), false, 'Bearer token must never be saved in chrome.storage');

    await page.click('#copyGeminiPromptBtn');
    await page.click('#copyGeminiPinBtn');
    await page.click('#tabClaude');
    await page.waitForSelector('#guideClaude:not([hidden])', { timeout: 5000 });
    assert.equal(await page.locator('#copyClaudePromptBtn').isVisible(), true);
    assert.equal(await page.locator('#copyClaudePinBtn').isVisible(), true);
    await page.click('#tabCustomMcp');
    await page.waitForSelector('#guideCustomMcp:not([hidden])', { timeout: 5000 });
    assert.equal(await page.locator('#copyClaudeCliCmdBtn').isVisible(), true);
    assert.equal(await page.locator('#copyIdeJsonPresetBtn').isVisible(), true);
    assert.ok((await page.locator('#localMcpUrlCode').textContent()).includes('127.0.0.1:39140/mcp'));

    for (const width of [1280, 380]) {
      await page.setViewportSize({ width, height: 800 });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      assert.equal(overflow, false, `Unexpected horizontal overflow at ${width}px`);
    }
    await page.setViewportSize({ width: 1280, height: 800 });

    await page.click('#disablePublicEndpointBtn');
    await page.waitForFunction(() => document.getElementById('publicMcpUrlCode')?.textContent === '--', null, { timeout: 5000 });
    assert.equal(await page.locator('#secretsBody').isHidden(), true, 'Revealed secrets must hide and clear on disable');
    await page.click('#chanOpenaiBtn');
    await page.click('#tabChatgpt');

    const allStorage = JSON.stringify(await page.evaluate(() => chrome.storage.local.get(null)));
    assert.equal(allStorage.includes('sk-proj-test-never-stored'), false, 'API key must NEVER be in chrome.storage.local');

    // Authorized Scope & Safety Controls panel
    await page.waitForSelector('#scopePanel:not([hidden])', { timeout: 5000 });
    assert.ok((await page.locator('#valTools').textContent()).includes('26'));
    await page.click('#toggleComputerUseBtn');
    await page.waitForFunction(() => (document.getElementById('valTools')?.textContent || '').includes('18'), null, { timeout: 5000 });
    await page.click('#togglePauseBtn');
    await page.waitForFunction(() => (document.getElementById('valTools')?.textContent || '').includes('0'), null, { timeout: 5000 });
    await page.click('#togglePauseBtn');
    await page.waitForFunction(() => (document.getElementById('valTools')?.textContent || '').includes('18'), null, { timeout: 5000 });
    await page.click('#revokeBtn');
    await page.waitForFunction(() => document.getElementById('scopePanel')?.hidden === true, null, { timeout: 5000 });
    const afterRevoke = await page.evaluate(() => chrome.storage.local.get(['acExtToken']));
    assert.equal(afterRevoke.acExtToken, undefined, 'Revoke must clear acExtToken');
    assert.deepEqual(errors, []);
  } finally {
    if (context) await context.close().catch(() => {});
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('connect.html checks an existing Bridge first, requires explicit pairing and exports non-secret diagnostics', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-connect-v5-e2e-'));
  let context = null;
  let extLogsHits = 0;
  const issuedCode = 'manual_ui_pair_code_0123456789ab';
  let pairedToken = '';
  const fakeStatus = {
    ok: true,
    version: '5.9.0',
    tunnelMode: 'openai',
    officialProfile: { exists: true, valid: true, hasApiKeyRef: true, hasFullMcp: true, initGateEnabled: true, tunnelId: 'tunnel_live_99' },
    tunnelHealth: { ready: true, healthy: true, mode: 'openai', status: 200 },
    capabilities: { computerUseEnabled: true, paused: false, activeTools: 26 },
    security: { paused: false, computerUseEnabled: true },
    oneClick: { ok: true, tunnelReady: true, mcpTools: 26, persistenceState: 'Ready', doctor: { ok: true, passed: 3, failed: 0, checks: [] }, steps: [] },
    dotPrompt: 'EN dot prompt',
    dotPromptZh: 'ZH dot prompt',
  };

  try {
    context = await chromium.launchPersistentContext(userDataDir, {
      channel: 'chromium',
      headless: process.env.TEST_HEADED !== '1',
      acceptDownloads: true,
      args: [
        `--disable-extensions-except=${root}`,
        `--load-extension=${root}`,
        '--no-sandbox',
      ],
    });
    let sw = context.serviceWorkers()[0];
    if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
    const extId = new URL(sw.url()).host;
    const expectedOrigin = `chrome-extension://${extId}`;

    const posts = [];
    const readPosts = [];
    await context.route(/^https?:\/\//, async route => {
      const req = route.request();
      const pathname = new URL(req.url()).pathname;
      if (req.method() === 'POST') {
        if (pathname === '/ext/hello' || pathname === '/ext/status' || pathname === '/ext/logs') readPosts.push(pathname);
        else posts.push(pathname);
      }
      if (!req.url().startsWith(`${BRIDGE_ORIGIN}/ext/`)) return route.abort();
      const corsHeaders = {
        'Access-Control-Allow-Origin': expectedOrigin,
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-Agent-Continue-Ext-Token',
      };
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: corsHeaders });
      if (pathname === '/ext/hello') {
        return route.fulfill({
          status: 200,
          headers: corsHeaders,
          contentType: 'application/json',
          // Another browser is paired. This browser has no token or matching installer challenge.
          body: JSON.stringify({ bridge: true, version: '5.9.0', paired: true, pairingOpen: !pairedToken, port: 39140 }),
        });
      }
      if (pathname === '/ext/pair') {
        const body = JSON.parse(req.postData() || '{}');
        if (body.pairCode !== issuedCode) {
          return route.fulfill({ status: 403, headers: corsHeaders, contentType: 'application/json', body: JSON.stringify({ error: 'invalid_or_expired_pair_code' }) });
        }
        pairedToken = 'tok_v5_manual_pair';
        return route.fulfill({ status: 200, headers: corsHeaders, contentType: 'application/json', body: JSON.stringify({ ok: true, token: pairedToken }) });
      }
      if (pathname === '/ext/status') {
        return route.fulfill({ status: 200, headers: corsHeaders, contentType: 'application/json', body: JSON.stringify(fakeStatus) });
      }
      if (pathname === '/ext/logs') {
        extLogsHits += 1;
        return route.fulfill({
          status: 200,
          headers: corsHeaders,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            version: '5.9.0',
            generatedAt: '2026-12-09T01:00:00.000Z',
            tunnelMode: 'openai',
            tunnelHealth: fakeStatus.tunnelHealth,
            doctor: { ok: true, passed: 1, failed: 0, checks: [{ id: 'config_source', status: 'PASS', detail: 'ok' }] },
            fleet: { totalProfiles: 2, healthyProfiles: 2, managedChildren: 1, profiles: [{ alias: 'private-research', tunnelId: 'tunnel_live_99', healthy: true, hasFullMcp: true, managed: false, externalPid: 22740 }] },
            officialProfile: fakeStatus.officialProfile,
            publicEndpoint: { enabled: false },
            capabilities: fakeStatus.capabilities,
            security: fakeStatus.security,
            runtime: { nodeVersion: 'v22.0.0', pid: 4321, uptimeSec: 99, platform: 'win32', arch: 'x64' },
            summary: { eventTotal: 2, errorCount: 0, warnCount: 1, auditTotal: 1 },
            installLog: ['2026-12-09T01:00:00Z [INFO] Bootstrap completed cleanly.'],
            daemonLog: ['2026-12-09T01:00:02Z [WARN] daemon_warn_sample_xyz'],
            events: [
              { at: '2026-12-09T01:00:00.000Z', level: 'info', category: 'boot', code: 'boot.verified', message: 'Official profile & tunnel verified.' },
              { at: '2026-12-09T01:00:02.000Z', level: 'warn', category: 'heal', code: 'heal.retry_sample', message: 'Synthetic heal warning' },
            ],
            audit: [{ at: '2026-12-09T01:00:00.000Z', tool: 'windows_status', outcome: 'ok', summary: 'synthetic audit ok', allowed: true }],
            operatorPin: 'SECRET_MUST_NOT_EXPORT',
          }),
        });
      }
      return route.fulfill({ status: 404, headers: corsHeaders, contentType: 'application/json', body: '{}' });
    });

    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(`${expectedOrigin}/connect.html`, { waitUntil: 'networkidle' });
    await page.evaluate(() => {
      if (chrome.permissions) {
        chrome.permissions.contains = async () => true;
        chrome.permissions.request = async () => true;
      }
    });

    // 1. #diagDrawer starts closed and does NOT fetch /ext/logs on poll/unpaired load; offline JSON export still works!
    assert.equal(await page.evaluate(() => document.getElementById('diagDrawer')?.open), false);
    assert.equal(extLogsHits, 0);
    await page.click('#diagDrawer > summary');
    await page.waitForSelector('#diagSystemLogList .diag-item', { timeout: 5000 });
    const [offlineDl] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#exportDiagLogsBtn'),
    ]);
    const offlineJson = JSON.parse(await fs.promises.readFile(await offlineDl.path(), 'utf8'));
    assert.equal(offlineJson.online, false);
    assert.ok(Array.isArray(offlineJson.expectedLogPaths) && offlineJson.expectedLogPaths.length >= 3);
    await page.click('#diagDrawer > summary');
    assert.equal(extLogsHits, 0);

    // 2. The first primary action must only discover, never install or authorize.
    const downloads = [];
    page.on('download', download => downloads.push(download.suggestedFilename()));
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        value: { attempts: 0, async writeText() { ++this.attempts; } },
      });
    });
    const firstAction = page.locator('#cardStep1 .cta-row button').first();
    assert.equal(await firstAction.getAttribute('id'), 'detectBridgeBtn');
    assert.match(await firstAction.getAttribute('class'), /\bprimary-btn\b/);
    assert.match(await page.locator('#copyInstallBtn').getAttribute('class'), /\bsecondary-btn\b/);
    await firstAction.click();
    await page.waitForSelector('#manualPairCodeInput:focus', { timeout: 5000 });
    assert.deepEqual(posts, []);
    assert.ok(readPosts.includes('/ext/hello'));
    assert.deepEqual(downloads, []);
    assert.equal(await page.evaluate(() => navigator.clipboard.attempts), 0);
    assert.deepEqual(await page.evaluate(() => chrome.storage.local.get(['acPairCode', 'acPairCreatedAt', 'acExtToken'])), {});
    assert.ok(await page.locator('#cmdPreviewWrap').isHidden());
    assert.ok(await page.locator('#installGuide').isHidden());
    assert.ok(await page.locator('#existingBridgeRepairBox').isVisible());
    assert.doesNotMatch(await page.locator('#cardStep1').getAttribute('class'), /\bis-done\b/);
    assert.ok((await page.locator('#valConnector').textContent()).includes('Needs Pair') || (await page.locator('#valConnector').textContent()).includes('待配对'));

    // 3. Submit manual pair code -> connects, stores initial acBridgeHealth, hides repair box
    await page.fill('#manualPairCodeInput', issuedCode);
    await page.click('#submitManualPairBtn');
    await page.waitForFunction(() => document.getElementById('cardStep1')?.classList.contains('is-done'), null, { timeout: 5000 });
    assert.deepEqual(posts, ['/ext/pair']);
    assert.ok(readPosts.includes('/ext/status'));
    assert.equal(await page.locator('#existingBridgeRepairBox').isHidden(), true);
    const savedHealth = await page.evaluate(() => chrome.storage.local.get(['acBridgeHealth']));
    assert.equal(savedHealth.acBridgeHealth?.state, 'ok');

    // 4. Open #diagDrawer -> fetches /ext/logs on toggle, renders Doctor, Fleet (PID 22740), Install/Daemon Logs, Filters & exports non-secret JSON
    assert.equal(await page.locator('#connectionDetails').isHidden(),true);
    await page.click('#readMore');
    assert.equal(await page.locator('#connectionDetails').isVisible(),true);
    const hitsBeforeToggle = extLogsHits;
    await Promise.all([
      page.waitForResponse(res => res.url().includes('/ext/logs') && res.status() === 200, { timeout: 5000 }),
      page.click('#diagDrawer > summary'),
    ]);
    await page.waitForSelector('#diagEventList .diag-item', { timeout: 5000 });
    assert.ok(extLogsHits > hitsBeforeToggle, 'opening #diagDrawer must fetch /ext/logs');
    assert.ok((await page.locator('#diagFleetList').textContent()).includes('external PID 22740'));
    assert.ok((await page.locator('#diagSystemLogList').textContent()).includes('daemon_warn_sample_xyz'));

    // Filter to Warn & Error + Search
    await page.click('#diagFilterWarn');
    await page.waitForFunction(() => !(document.getElementById('diagEventList')?.textContent || '').includes('boot.verified'), null, { timeout: 5000 });
    assert.ok((await page.locator('#diagEventList').textContent()).includes('heal.retry_sample'));
    await page.fill('#diagSearchInput', 'daemon_warn_sample_xyz');
    assert.ok((await page.locator('#diagSystemLogList').textContent()).includes('daemon_warn_sample_xyz'));
    await page.click('#diagFilterAll');
    await page.fill('#diagSearchInput', '');

    const [dl] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#exportDiagLogsBtn'),
    ]);
    assert.equal(dl.suggestedFilename(), 'agent-continue-bridge-diagnostics.json');
    const exportedJson = await fs.promises.readFile(await dl.path(), 'utf8');
    assert.equal(exportedJson.includes('SECRET_MUST_NOT_EXPORT'), false);
    const parsedExport = JSON.parse(exportedJson);
    assert.equal(parsedExport.format, 'agent-continue-bridge-diagnostics');
    assert.ok(parsedExport.online === true && Array.isArray(parsedExport.daemonLog) && parsedExport.daemonLog.length >= 1);
    const canvasDims = await page.evaluate(() => Array.from(document.querySelectorAll('.tab-btn.banner .b-canvas')).map(c => ({ w: c.width, h: c.height })));
    assert.equal(canvasDims.length, 4);
    assert.ok(canvasDims.every(d => d.w > 0 && d.h > 0), 'connect.html 2x2 banner canvases must render non-zero dimensions');
    await page.click('[data-accent-pick="safety-orange"]');
    assert.equal(await page.evaluate(() => document.documentElement.dataset.accent), 'safety-orange');
    const savedAccent = await page.evaluate(() => chrome.storage.local.get(['uiAccent']));
    assert.equal(savedAccent.uiAccent, 'safety-orange');
    await page.click('[data-accent-pick="ikb"]');
    assert.deepEqual(errors, []);
  } finally {
    if (context) await context.close().catch(() => {});
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('connect.html logs synchronous host-permission denial and invokes chrome.permissions.request with declared origin', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-connect-perm-'));
  let context = null;
  try {
    context = await chromium.launchPersistentContext(userDataDir, {
      channel: 'chromium',
      headless: process.env.TEST_HEADED !== '1',
      args: [
        `--disable-extensions-except=${root}`,
        `--load-extension=${root}`,
        '--no-sandbox',
      ],
    });
    let sw = context.serviceWorkers()[0];
    if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
    const extId = new URL(sw.url()).host;
    const page = await context.newPage();
    await page.goto(`chrome-extension://${extId}/connect.html`, { waitUntil: 'networkidle' });
    await page.evaluate(() => {
      window.__permCalls = [];
      chrome.permissions.request = async req => {
        window.__permCalls.push(req);
        return false;
      };
    });
    await page.click('#firstInstallTitle');
    await page.click('#copyInstallBtn');
    await page.waitForTimeout(150);
    const permAudit = await page.evaluate(async () => {
      const stored = await chrome.storage.local.get(['acConnectProbeLog']);
      return { calls: window.__permCalls, probeLog: stored.acConnectProbeLog || [] };
    });
    assert.equal(permAudit.calls.length, 1);
    assert.ok(Array.isArray(permAudit.calls[0]?.origins) && permAudit.calls[0].origins.length === 11);
    assert.ok(permAudit.probeLog.some(ev => ev.code === 'host_perm.denied'));
  } finally {
    if (context) await context.close().catch(() => {});
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('background.js onInstalled auto-opens or focuses connect.html on install/update when disconnected, and skips when healthy', async () => {
  const { pathToFileURL } = await import('node:url');
  const origChrome = globalThis.chrome;
  const origFetch = globalThis.fetch;
  const listeners = { onMessage: [], onAlarm: [], onRemoved: [], onUpdated: [], onStartup: [], onCommand: [], onInstalled: [], onConnect: [] };
  const state = {
    session: {},
    local: {},
    openTabs: [{ id: 1, url: 'https://chatgpt.com/', active: true, windowId: 10 }],
    createdUrls: [],
    updatedTabs: [],
    focusedWindows: [],
  };
  let hostPermGranted = false;
  let mockOs = 'win';
  let fetchResponse = { ok: false, status: 503, body: {} };
  const copy = v => (v === undefined ? undefined : structuredClone(v));
  const mkArea = area => ({
    async get(k) {
      if (k === null) return copy(state[area]);
      const keys = Array.isArray(k) ? k : (typeof k === 'string' ? [k] : Object.keys(k || {}));
      return Object.fromEntries(keys.map(key => [key, copy(state[area][key])]));
    },
    async set(v) { Object.assign(state[area], copy(v)); },
    async remove(k) { for (const key of (Array.isArray(k) ? k : [k])) delete state[area][key]; },
    async setAccessLevel() {},
  });

  try {
    globalThis.fetch = async url => {
      if (String(url).includes('/ext/hello')) {
        return new Response(JSON.stringify({ bridge: true, version: '5.9.0', paired: true, port: 39140 }), { status: 200 });
      }
      return new Response(JSON.stringify(fetchResponse.body), { status: fetchResponse.status });
    };
    globalThis.chrome = {
      storage: { session: mkArea('session'), local: mkArea('local') },
      action: { async setBadgeText() {}, async setBadgeBackgroundColor() {}, async setTitle() {} },
      alarms: { async get() { return null; }, async clear() { return false; }, async create() {}, onAlarm: { addListener: fn => listeners.onAlarm.push(fn) } },
      permissions: { async contains() { return hostPermGranted; } },
      power: { requestKeepAwake() {}, releaseKeepAwake() {} },
      windows: { async update(id, upd) { state.focusedWindows.push({ id, ...upd }); return { id }; } },
      tabs: {
        async query() { return state.openTabs.map(copy); },
        async create(opts) {
          state.createdUrls.push(opts.url);
          const tab = { id: state.openTabs.length + 10, url: opts.url, active: true, windowId: 10 };
          state.openTabs.push(tab);
          return copy(tab);
        },
        async update(id, upd) {
          state.updatedTabs.push({ id, ...upd });
          const target = state.openTabs.find(t => t.id === id);
          if (target) Object.assign(target, upd);
          return copy(target);
        },
        async sendMessage() { return {}; },
        onRemoved: { addListener: fn => listeners.onRemoved.push(fn) },
        onUpdated: { addListener: fn => listeners.onUpdated.push(fn) },
      },
      scripting: { async executeScript() { return [{ frameId: 0, result: { status: 'ready' } }]; } },
      runtime: {
        id: 'ext-smart-open',
        getManifest: () => ({ version: '5.9.0', optional_host_permissions: ['http://127.0.0.1/*'] }),
        getPlatformInfo: async () => ({ os: mockOs }),
        getURL: p => 'chrome-extension://ext-smart-open/' + p,
        onMessage: { addListener: fn => listeners.onMessage.push(fn) },
        onStartup: { addListener: fn => listeners.onStartup.push(fn) },
        onInstalled: { addListener: fn => listeners.onInstalled.push(fn) },
        onConnect: { addListener: fn => listeners.onConnect.push(fn) },
        async sendMessage() {},
      },
      commands: { onCommand: { addListener: fn => listeners.onCommand.push(fn) } },
    };

    await import(pathToFileURL(path.join(root, 'background.js')).href + '?smart-autoopen-test=1');
    assert.equal(listeners.onInstalled.length, 1);

    const flush = async () => { await new Promise(r => setTimeout(r, 40)); };

    // 1. Update skips pure-scheduler users who never paired Bridge, AND skips non-Windows OS
    listeners.onInstalled[0]({ reason: 'update' });
    await flush();
    assert.equal(state.createdUrls.length, 0, 'update must stay silent when Bridge was never paired');

    mockOs = 'mac';
    state.local.acExtToken = 'tok_test_1';
    listeners.onInstalled[0]({ reason: 'update' });
    await flush();
    assert.equal(state.createdUrls.length, 0, 'update must stay silent on non-Windows OS');

    // 1b. Disconnected paired Windows user opens connect.html once on update (skipping ChatGPT tab)
    mockOs = 'win';
    listeners.onInstalled[0]({ reason: 'update' });
    await flush();
    assert.deepEqual(state.createdUrls, ['chrome-extension://ext-smart-open/connect.html']);
    assert.equal(state.updatedTabs.length, 0);
    assert.ok(fs.readFileSync(path.join(root, 'connect.js'), 'utf8').includes('permissionMissingHint'));

    // 1c. Update skips when paired Windows Bridge reports security.paused === true
    state.openTabs = [{ id: 1, url: 'https://chatgpt.com/', active: true, windowId: 10 }];
    state.createdUrls.length = 0;
    hostPermGranted = true;
    fetchResponse = { ok: true, status: 200, body: { ok: true, security: { paused: true }, tunnelMode: 'openai' } };
    listeners.onInstalled[0]({ reason: 'update' });
    await flush();
    assert.equal(state.createdUrls.length, 0, 'update must stay silent when Bridge security.paused is true');

    // 1d. Fresh install without Bridge opens connect.html cleanly
    delete state.local.acExtToken;
    hostPermGranted = false;
    listeners.onInstalled[0]({ reason: 'install' });
    await flush();
    assert.deepEqual(state.createdUrls, ['chrome-extension://ext-smart-open/connect.html']);

    // 2. Reload/update again for active paired Windows user with disconnected Bridge focuses existing connect.html tab
    hostPermGranted = true;
    state.local.acExtToken = 'tok_test_1';
    fetchResponse = { ok: false, status: 503, body: { ok: false } };
    listeners.onInstalled[0]({ reason: 'update' });
    await flush();
    assert.equal(state.createdUrls.length, 1);
    assert.equal(state.updatedTabs.length, 1);
    assert.equal(state.updatedTabs[0].active, true);
    assert.equal(state.focusedWindows[0]?.focused, true);

    // 3. Reload/update or install when connected & active publicEndpoint is running stays silent
    state.openTabs = [{ id: 1, url: 'https://chatgpt.com/', active: true, windowId: 10 }];
    state.createdUrls.length = 0;
    state.updatedTabs.length = 0;
    fetchResponse = {
      ok: true,
      status: 200,
      body: { ok: true, security: { paused: false }, publicEndpoint: { enabled: true, state: 'running', url: 'https://relay.example.workers.dev', mcpUrl: 'https://relay.example.workers.dev/mcp' } },
    };
    listeners.onInstalled[0]({ reason: 'update' });
    listeners.onInstalled[0]({ reason: 'install' });
    await flush();
    assert.equal(state.createdUrls.length, 0, 'must not open connect.html when tunnel is already ready');
    assert.equal(state.updatedTabs.length, 0);

    // 4. Phase 6 D3: transient network error during loopback /ext/status retries once (350ms) and skips false connect.html open
    let transientStatusAttempts = 0;
    globalThis.fetch = async url => {
      if (String(url).includes('/ext/hello')) {
        return new Response(JSON.stringify({ bridge: true, version: '5.9.0', paired: true, port: 39140 }), { status: 200 });
      }
      transientStatusAttempts += 1;
      if (transientStatusAttempts === 1) throw new TypeError('Failed to fetch');
      return new Response(JSON.stringify({
        ok: true,
        security: { paused: false },
        publicEndpoint: { enabled: true, state: 'running', url: 'https://relay.example.workers.dev', mcpUrl: 'https://relay.example.workers.dev/mcp' },
      }), { status: 200 });
    };
    listeners.onInstalled[0]({ reason: 'update' });
    await new Promise(r => setTimeout(r, 650));
    assert.ok(transientStatusAttempts >= 2, 'background loopback /ext/status retries on transient transport error');
    assert.equal(state.createdUrls.length, 0, 'retry recovery must prevent unnecessary connect.html tab');
    assert.equal(state.updatedTabs.length, 0);

    // Persistent network error still retries once and then focuses existing connect.html tab
    let persistentFailAttempts = 0;
    globalThis.fetch = async url => {
      if (String(url).includes('/ext/hello')) {
        return new Response(JSON.stringify({ bridge: true, version: '5.9.0', paired: true, port: 39140 }), { status: 200 });
      }
      persistentFailAttempts += 1;
      throw new TypeError('Failed to fetch');
    };
    listeners.onInstalled[0]({ reason: 'update' });
    const deadline = Date.now() + 2000;
    while (state.createdUrls.length < 1 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 25));
    }
    assert.ok(persistentFailAttempts >= 2, 'persistent network error retries cleanly before fallback');
    assert.equal(state.createdUrls.length, 1);
  } finally {
    globalThis.chrome = origChrome;
    globalThis.fetch = origFetch;
  }
});

test('connect.html post-reboot ladder keeps OpenAI readiness separate from relay and pairing', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-connect-ladder-e2e-'));
  let context = null;
  let scenario = 'l4-expired';
  let repairRequests = 0;
  try {
    context = await chromium.launchPersistentContext(userDataDir, {
      channel: 'chromium',
      headless: process.env.TEST_HEADED !== '1',
      args: [`--disable-extensions-except=${root}`, `--load-extension=${root}`, '--no-sandbox'],
    });
    let sw = context.serviceWorkers()[0];
    if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
    const extId = new URL(sw.url()).host;
    const expectedOrigin = `chrome-extension://${extId}`;

    await context.route('http://127.0.0.1:*/**', async route => {
      const url = new URL(route.request().url());
      const corsHeaders = {
        'Access-Control-Allow-Origin': expectedOrigin,
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-Agent-Continue-Ext-Token',
      };
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: corsHeaders });
      if (scenario === 'offline') return route.abort();
      if (url.pathname === '/readyz') {
        return route.fulfill({ status: 200, headers: corsHeaders, contentType: 'application/json', body: '{"ok":true}' });
      }
      if (url.pathname === '/ext/hello') {
        return route.fulfill({ status: 200, headers: corsHeaders, contentType: 'application/json', body: JSON.stringify({ bridge: true, version: '5.9.0', paired: false, pairingOpen: false, port: 39140 }) });
      }
      if (url.pathname === '/ext/status') {
        if (scenario === 'l4-expired') {
          return route.fulfill({ status: 401, headers: corsHeaders, contentType: 'application/json', body: '{"error":"invalid_ext_token"}' });
        }
        if (scenario === 'status-unavailable') {
          return route.fulfill({ status: 503, headers: corsHeaders, contentType: 'application/json', body: '{"ok":false}' });
        }
        const withPreflight = scenario.startsWith('preflight-');
        const openaiReady = withPreflight || ['openai-ready', 'legacy-ready', 'paused'].includes(scenario);
        const relayReady = scenario === 'relay-only';
        const localOnly = scenario === 'local-only';
        const legacy = scenario.startsWith('legacy-');
        const paused = scenario === 'paused';
        return route.fulfill({
          status: 200,
          headers: corsHeaders,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            ...(scenario !== 'legacy-ready' ? { version: '5.9.0' } : {}),
            port:39140,
            tunnelMode: localOnly ? 'local' : 'openai',
            officialProfile: { valid: true, tunnelId: 'tunnel_reboot_check' },
            ...(scenario !== 'legacy-unknown' ? { tunnelHealth: { ready: openaiReady } } : {}),
            ...(relayReady ? { publicEndpoint: { enabled: true, state: 'running', mcpUrl: 'https://relay.example.invalid/mcp' } } : {}),
            capabilities: { activeTools: 26, paused: false },
            security: { paused },
            ...(withPreflight ? {
              clientReadCheckSupported:true,
              clientReadPreflight:{v:1,observedAt:Date.now()-(scenario === 'preflight-stale'? 40000:0),
                code:scenario === 'preflight-drift'?'review-workspace':'verify-client-read'},
              officialProfile:{valid:true,alias:'fixture',tunnelId:'tunnel_reboot_check'},
              tunnelHealth:{profile:'fixture',ready:true,healthy:true,checkedAt:Date.now()},
              capabilities:{workspaceTools:['read_file'],activeTools:1},
              security:{paused:false,fullAccess:false,workspaceRoots:['test-folder'],workspaceReadOnly:true},
              workspaceAccess:{version:1,rootCount:1,mode:'read-only',canRead:true,canCreate:false,canOverwrite:false},
            } : {}),
            ...(!legacy ? { layers: {
              L2_device: { state: 'ok', version: '5.9.0', port: 39140, startupRegistrationVerified: true },
              L3_transport: { state: openaiReady || relayReady || localOnly ? 'ok' : 'error', anyChannelReady: openaiReady || relayReady || localOnly, mode: localOnly ? 'local' : 'openai', openaiTunnel: { configured: true, ready: openaiReady || localOnly }, publicEndpoint: { active: relayReady }, localLoopback: { ready: true } },
            } } : {}),
          }),
        });
      }
      if (url.pathname === '/ext/repair') repairRequests += 1;
      return route.fulfill({ status: 404, headers: corsHeaders, body: '{}' });
    });

    const page = await context.newPage();
    await page.goto(`${expectedOrigin}/connect.html`, { waitUntil: 'networkidle' });
    await page.evaluate(async () => {
      await chrome.storage.local.set({ acExtToken: 'expired_tok_123' });
    });
    await page.reload({ waitUntil: 'networkidle' });
    await page.evaluate(() => {
      chrome.permissions.contains = async () => true;
      chrome.permissions.request = async () => true;
    });
    await page.click('#detectBridgeBtn');

    // Case 1: /readyz 200 + /ext/status 401 -> L4 Pairing Expired banner + re-pair CTA (not blind reinstall)
    await page.waitForSelector('#offlineNotice:not([hidden])', { timeout: 5000 });
    assert.ok((await page.locator('#offlineTitle').textContent()).includes('L4 Pairing Expired'));
    assert.equal(await page.locator('#ladderRePairBtn').isVisible(), true);
    assert.equal(await page.locator('#existingBridgeRepairBox').isVisible(), true);

    // Case 2: /readyz 200 + L3 down -> L3 Tunnel Down + Heal Tunnel Only
    scenario = 'l3-down';
    await page.evaluate(async () => { await chrome.storage.local.set({ acExtToken: 'valid_tok_l3_down' }); });
    await page.reload({ waitUntil: 'networkidle' });
    await page.evaluate(() => {
      chrome.permissions.contains = async () => true;
      chrome.permissions.request = async () => true;
    });
    const inspectPaired = async () => {
      if (await page.locator('#detectBridgeBtn').isVisible()) await page.click('#detectBridgeBtn');
      await page.waitForSelector('#readGuide', {timeout:5000});
      assert.equal(await page.locator('#connectionDetails').isHidden(),true);
      await page.click('#readMore');
      assert.equal(await page.locator('#connectionDetails').isVisible(),true);
    };
    await inspectPaired();
    await page.waitForFunction(() => (document.getElementById('offlineTitle')?.textContent || '').includes('L3 Tunnel Down'), null, { timeout: 5000 });
    assert.equal(await page.locator('#ladderHealTunnelBtn').isVisible(), true);

    // Status can go stale between rendering a repair control and clicking it.
    scenario = 'status-unavailable';
    await page.click('#ladderHealTunnelBtn');
    await page.waitForFunction(() => (document.getElementById('offlineTitle')?.textContent || '').includes('Status Unverified'), null, { timeout: 5000 });
    assert.equal(repairRequests, 0);
    assert.equal(await page.locator('#ladderHealTunnelBtn').isVisible(), false);
    assert.equal(await page.locator('#valConnector').textContent(), 'Bridge Status Unverified');
    assert.equal(await page.locator('#valTunnel').textContent(), 'Channel unverified');
    assert.equal(await page.locator('#repairCopyCmdBtn').isVisible(), false);
    assert.equal(await page.locator('#diagBadge').textContent(), 'Bridge Status Unverified');
    assert.equal(await page.locator('#valTools').textContent(), '--');
    assert.equal(await page.locator('#layerSubL4').textContent(), 'Bridge Status Unverified');
    assert.equal(await page.evaluate(async () => (await chrome.storage.local.get('acExtToken')).acExtToken), 'valid_tok_l3_down');

    const reloadWith = async next => {
      scenario = next;
      await page.reload({ waitUntil: 'networkidle' });
      await page.evaluate(() => {
        chrome.permissions.contains = async () => true;
        chrome.permissions.request = async () => true;
      });
      await inspectPaired();
    };

    for (const [mode,reason] of [['ready','verify-client-read'],['drift','review-workspace'],['stale','refresh-observation']]) {
      await reloadWith('preflight-'+mode);
      assert.equal(await page.locator('#readGuide').getAttribute('data-reason'),reason);
      assert.equal(await page.locator('#clientReadLink').getAttribute('href'),
        mode === 'ready' ? 'http://127.0.0.1:39140/ui#client-read' : null);
      assert.equal(await page.locator('#readReview').getAttribute('href'),
        mode === 'drift' ? 'http://127.0.0.1:39140/ui#connection-review' : null);
      assert.equal(await page.locator('#readHost').textContent(),'Not verified');
      assert.equal(await page.locator('#readGuide a:visible, #readAction:visible').count(),1);
    }
    assert.equal(repairRequests,0);

    // A live fallback does not prove the selected OpenAI transport or a hosted call.
    await reloadWith('relay-only');
    await page.waitForFunction(() => document.getElementById('layerSubL3')?.textContent.includes('HTTPS'), null, { timeout: 5000 });
    assert.doesNotMatch(await page.locator('#badgeStep2').getAttribute('class'), /\bdone\b/);
    assert.doesNotMatch(await page.locator('#badgeStep3').getAttribute('class'), /\bdone\b/);
    assert.equal(await page.locator('#ladderHealTunnelBtn').isVisible(), true);
    await page.click('#chanRelayBtn');
    assert.match(await page.locator('#badgeStep2').getAttribute('class'), /\bdone\b/);
    assert.equal(await page.locator('#offlineNotice').isVisible(), false);
    await page.click('#chanOpenaiBtn');

    await reloadWith('local-only');
    await page.waitForFunction(() => document.getElementById('valTunnel')?.textContent === 'Official tunnel unverified', null, { timeout: 5000 });
    assert.doesNotMatch(await page.locator('#badgeStep2').getAttribute('class'), /\bdone\b/);
    await page.click('#tabCustomMcp');
    assert.match(await page.locator('#badgeStep3').getAttribute('class'), /\bwarn\b/);
    assert.equal(await page.locator('#badgeStep3').textContent(), 'Client call unverified');
    await page.click('#tabChatgpt');

    await reloadWith('legacy-unknown');
    await page.waitForFunction(() => document.getElementById('valTunnel')?.textContent === 'Official tunnel unverified', null, { timeout: 5000 });
    assert.doesNotMatch(await page.locator('#badgeStep2').getAttribute('class'), /\bdone\b/);
    assert.equal(await page.locator('#offlineNotice').isVisible(), false);

    await reloadWith('paused');
    await page.waitForFunction(() => document.getElementById('valTunnel')?.textContent === 'Paused', null, { timeout: 5000 });
    assert.doesNotMatch(await page.locator('#badgeStep2').getAttribute('class'), /\bdone\b/);
    assert.equal(await page.locator('#offlineNotice').isVisible(), false);

    for (const scenario of ['openai-ready', 'legacy-ready']) {
      await reloadWith(scenario);
      await page.waitForFunction(() => document.getElementById('layerSubL3')?.textContent.includes('OpenAI \u2713'), null, { timeout: 5000 });
      assert.match(await page.locator('#badgeStep2').getAttribute('class'), /\bdone\b/);
      const deviceVersion = await page.locator('#layerValL2').textContent();
      if (scenario === 'legacy-ready') assert.equal(deviceVersion, 'Version unknown');
      else assert.equal(deviceVersion, 'v5.9.0');
    }
    assert.equal(await page.locator('#valTunnel').textContent(), 'Official tunnel ready');
    assert.match(await page.locator('#badgeStep3').getAttribute('class'), /\bwarn\b/);
    assert.equal(await page.locator('#badgeStep3').textContent(), 'Hosted call unverified');

    // Hold an older online response until after the newer pause has been rendered.
    await page.evaluate(() => {
      const originalFetch = window.fetch;
      const gate = Promise.withResolvers();
      window.fetch = async (...args) => {
        if (new URL(args[0]).pathname !== '/ext/status') return originalFetch(...args);
        window.fetch = originalFetch;
        const response = await originalFetch(...args);
        const snapshot = await response.json();
        window.releaseOldStatus = gate.resolve;
        await gate.promise;
        return { ok: true, status: 200, json: async () => snapshot };
      };
    });
    await page.click('#detectBridgeBtn');
    await page.waitForFunction(() => Boolean(window.releaseOldStatus), null, { timeout: 5000 });
    scenario = 'paused';
    await page.click('#detectBridgeBtn');
    await page.waitForFunction(() => document.getElementById('valConnector').textContent === 'Paused');
    await page.evaluate(() => window.releaseOldStatus());
    await page.evaluate(async () => {
      // Flush the storage round trip used when persisting an accepted status.
      await chrome.storage.local.get('acBridgeHealth');
    });
    assert.equal(await page.locator('#valConnector').textContent(), 'Paused');
    assert.equal(await page.locator('#badgeStep3').textContent(), 'Paused');
    assert.equal(await page.evaluate(async () => (await chrome.storage.local.get('acBridgeHealth')).acBridgeHealth.state), 'paused');

    // All ports offline must clear verified UI state, even just after a successful probe.
    scenario = 'offline';
    await page.click('#detectBridgeBtn');
    await page.waitForSelector('#offlineLadderSteps:not([hidden])', { timeout: 5000 });
    assert.ok((await page.locator('#ladderStep3').textContent()).toLowerCase().includes('final fallback'));
    assert.doesNotMatch(await page.locator('#badgeStep2').getAttribute('class'), /\bdone\b/);
  } finally {
    if (context) await context.close().catch(() => {});
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});
