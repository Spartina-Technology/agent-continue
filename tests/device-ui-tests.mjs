import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(process.env.EXTENSION_ROOT || path.dirname(path.dirname(fileURLToPath(import.meta.url))));
assert.ok(await fs.stat(path.join(root, 'devices.html')).catch(() => null), 'device page exists in canonical repository');
const playwright = process.env.PLAYWRIGHT_MODULE_PATH
  ? await import(pathToFileURL(path.resolve(process.env.PLAYWRIGHT_MODULE_PATH)).href) : await import('playwright');
const browser = await playwright.chromium.launch({ headless: true, executablePath: process.env.TEST_CHROMIUM_PATH || undefined });
const resources = new Set(['devices.html', 'devices.css', 'devices.js', 'device-control.js', 'native-bridge-diagnostics.js', 'browser-wake.js', 'admin-browser.js', 'admin-control.js', 'i18n.js', 'setup-payload-audit.js']);
const screenshots = process.env.DEVICE_SCREENSHOT_DIR;
const pauseKey = 'windowsAdministratorPauseLastV1';
const pauseRequest = { type: 'WINDOWS_ADMINISTRATOR_PAUSE_V1' };
const pauseRead = operationId => ({ type: 'WINDOWS_ADMINISTRATOR_PAUSE_STATUS_V1', operationId });
const pauseReconcile = operationId => ({ type: 'WINDOWS_ADMINISTRATOR_PAUSE_RECONCILE_V1', operationId });
const pauseId = 'a'.repeat(32);
const otherPauseId = 'b'.repeat(32);
let checks = 0;
const pass = name => { checks++; console.log('PASS ' + name); };

async function createPage({ granted = false, uiLanguage, mode = 'ready', width = 1100, paused = false, connection = 'ready',
  query = '', adminObservation = null, standardBrowser = false, lastPause, account = 'administrator',
  officialState = null, officialDoctorState = null, officialMcpToolsState = null, officialControlMode = 'settled', officialAutoRepair = false, officialBlockedOperation = null,
  startupState = null, startupControlMode = 'settled', clock = false,
  officialStatusMode = 'ready', runtimeStatusMode = 'ready', startupStatusMode = 'ready',
  payloadManifest = null, payloadState = null } = {}) {
  const context = await browser.newContext({ viewport: { width, height: 820 }, locale: 'zh-CN' });
  const network = [], errors = [];
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    const name = url.pathname.slice(1);
    if (url.origin !== 'https://device-fixture.invalid' || !resources.has(name)) {
      network.push(route.request().url());
      return route.abort();
    }
    return route.fulfill({ status: 200, contentType: name.endsWith('.html') ? 'text/html' : name.endsWith('.css') ? 'text/css' : 'application/javascript',
      body: await fs.readFile(path.join(root, name)) });
  });
  await context.addInitScript(({ granted, uiLanguage, mode, paused, connection, adminObservation, standardBrowser, pauseKey, lastPause, officialState, officialDoctorState, officialMcpToolsState, officialControlMode, officialAutoRepair, officialBlockedOperation, startupState, startupControlMode, officialStatusMode, runtimeStatusMode, startupStatusMode, payloadManifest, payloadState }) => {
    const data = JSON.parse(localStorage.getItem('fixture-data') ||
      JSON.stringify({ uiLanguage, [pauseKey]: lastPause, officialRuntimeAutoRepairV1: officialAutoRepair, officialRuntimeRepairBlockedV1: officialBlockedOperation }));
    const mock = { data, granted, mode, paused, connection, adminObservation, listeners: [], calls: [], diagnosticCalls: [], diagnosticCompletions: [], officialCalls: [], officialCompletions: [], doctorCalls: [], doctorCompletions: [], mcpToolsCalls: [], officialFleetCalls: [], officialControlCalls: [], officialControlCompletions: [], startupCalls: [], startupCompletions: [], startupControlCalls: [], startupControlCompletions: [], schedulerCalls: [], adminCalls: [],
      diagnosticMessages: [],
      pauseReceiptCalls: [], pauseReceiptCompletions: [], pauseReceipt: null, pauseCalls: [], pauseCompletions: [],
      reconcileCalls: [], standardBrowserCalls: [], clipboard: [],
      permissionRequests: [], writes: [], reads: [], accept: true };
    const startupOperationKey = 'officialStartupOperationV1';
    const sharedStartupOperation = () => JSON.parse(localStorage.getItem('fixture-data') || '{}')[startupOperationKey];
    mock.save = async values => {
      const changes = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { oldValue: data[key], newValue: value }]));
      if (!Object.hasOwn(values, startupOperationKey)) data[startupOperationKey] = sharedStartupOperation();
      Object.assign(data, structuredClone(values));
      localStorage.setItem('fixture-data', JSON.stringify(data));
      for (const listener of mock.listeners) listener(changes, 'local');
    };
    const permissionListeners = [], permissionAddedListeners = [];
    mock.grantPermission = () => {
      mock.granted = true;
      for (const listener of permissionAddedListeners) listener({ permissions: ['nativeMessaging'] });
    };
    mock.removePermission = () => {
      mock.granted = false;
      for (const listener of permissionListeners) listener({ permissions: ['nativeMessaging'] });
    };
    globalThis.__deviceMock = mock;
    mock.officialState = officialState;
    mock.officialDoctorState = officialDoctorState;
    mock.officialMcpToolsState = officialMcpToolsState;
    mock.officialFleetState = {
      fleetAvailable: true,
      clientCount: 2,
      aliases: [
        { alias: 'dot-2', tunnelIdSuffix: '2222bbbb', configuration: 'configured', paused: false, profileInitNotification: true, client: 'stopped', tunnel: 'unreachable', mcpState: 'not_observed', initializeOk: false, serverDiscoverOk: false, toolCount: 0 },
        { alias: 'private-research', tunnelIdSuffix: '1111aaaa', configuration: 'configured', paused: false, profileInitNotification: true, client: 'running', tunnel: 'ready', mcpState: 'discovered', initializeOk: false, serverDiscoverOk: true, toolCount: 4 },
      ],
    };
    mock.officialControlMode = officialControlMode;
    mock.startupState = startupState ? { entry: 'not-observed',
      mechanism: startupState.task === 'ready' ? 'task-scheduler' : startupState.task === 'conflict' ? 'conflict' : 'none',
      ...startupState } : null;
    mock.startupControlMode = startupControlMode;
    mock.startupOperationCalls = [];
    mock.officialStatusMode = officialStatusMode;
    mock.runtimeStatusMode = runtimeStatusMode;
    mock.startupStatusMode = startupStatusMode;
    mock.payloadManifest = payloadManifest;
    mock.payloadState = payloadState;
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      async writeText(text) { mock.clipboard.push(text); },
    } });
    globalThis.chrome = {
      storage: {
        onChanged: { addListener(listener) { mock.listeners.push(listener); } },
        local: {
          async get(keys) {
            mock.reads.push(keys);
            return Object.fromEntries(keys.map(key => [key, structuredClone(key === startupOperationKey ? sharedStartupOperation() : data[key])]));
          },
          async set(values) {
            mock.writes.push(structuredClone(values));
            await mock.save(values);
          },
        },
      },
      permissions: {
        async contains() {
          const granted = mock.granted;
          if (mock.holdPermissionCheck) {
            mock.holdPermissionCheck = false;
            await new Promise(resolve => { mock.releasePermissionCheck = resolve; });
          }
          return granted;
        },
        request(options) { mock.permissionRequests.push(options); mock.granted = mock.accept; return Promise.resolve(mock.accept); },
        onRemoved: { addListener(listener) { permissionListeners.push(listener); } },
        onAdded: { addListener(listener) { permissionAddedListeners.push(listener); } },
      },
      runtime: {
        getURL: value => 'chrome-extension://fixture/' + value,
        async fetch(value) {
          if (value !== 'chrome-extension://fixture/native/bootstrap/payload-manifest.json' || !mock.payloadManifest) return { ok: false };
          return { ok: true, json: async () => mock.payloadManifest };
        },
        async sendMessage(...args) {
          if (args[0]?.type === 'WINDOWS_ADMINISTRATOR_STATUS_V1') {
            mock.adminCalls.push(args[0]); return mock.adminObservation;
          }
          if (args[0]?.type === 'WINDOWS_ADMINISTRATOR_PAUSE_STATUS_V1') {
            mock.pauseReceiptCalls.push(args[0]);
            try {
              if (mock.holdReceipt) await new Promise(resolve => { mock.releaseReceipt = resolve; });
              return mock.pauseReceipt;
            } finally { mock.pauseReceiptCompletions.push(args[0]); }
          }
          if (args[0]?.type === 'WINDOWS_ADMINISTRATOR_PAUSE_RECONCILE_V1') {
            mock.reconcileCalls.push(args[0]);
            if (mock.holdReconcile) await new Promise(resolve => { mock.releaseReconcile = resolve; });
            if (mock.dropReconcileReply) throw Error('C:\\private\\secret');
            return mock.reconcileReply;
          }
          if (args[0]?.type === 'WINDOWS_ADMINISTRATOR_PAUSE_V1') {
            mock.pauseCalls.push(args[0]);
            try {
              if (mock.pausePersist) await mock.save({ [pauseKey]: mock.pausePersist });
              if (mock.holdPause) await new Promise(resolve => { mock.releasePause = resolve; });
              if (mock.dropPauseReply) throw Error('C:\\private\\secret');
              if (Object.hasOwn(mock, 'pauseReply')) return mock.pauseReply;
              return mock.pausePersist ?? data[pauseKey] ?? null;
            } finally { mock.pauseCompletions.push(args[0]); }
          }
          if (standardBrowser && args[0]?.type === 'BROWSER_DEVICE_CONTROL_V1') {
            const { request, ownerId } = args[0];
            mock.standardBrowserCalls.push({ request, ownerId });
            if (mock.mode === 'absent') return { id: request.id, error: 'host-absent' };
            if (mock.mode === 'transport') return null;
            const owner = 'standard-fixture-owner';
            if (request.action === 'disconnect-and-pause' && ownerId === owner) {
              mock.paused = true;
              mock.connection = 'disconnected';
            }
            if (request.action === 'repair-saved-connection') {
              mock.diagnosticState = { installation: 'verified', configuration: 'configured',
                manager: 'ready', tunnel: 'ready', paused: false, chatAuthorization: 'not-observed' };
            }
            const state = { paused: mock.paused, connection: mock.connection };
            if (request.action !== 'status') state.operation = { id: request.id, action: request.action, status: 'settled' };
            return { ownerId: owner, response: { ...request, ok: true, state } };
          }
          if (args[0]?.type === 'ACTIVITY_DIAGNOSTIC') {
            mock.diagnosticMessages.push(args[0]);
            return { ok: true };
          }
          mock.schedulerCalls.push(args); throw Error('Scheduling must not be touched');
        },
        async sendNativeMessage(host, request) {
          if (request.action === 'official-startup-operation-status') {
            mock.startupOperationCalls.push({ host, request });
            return { version: request.version, id: request.id, action: request.action, ok: true,
              operation: mock.startupOperationResult ?? null };
          }
          if (request.action === 'official-startup-status') {
            mock.startupCalls.push({ host, request });
            if (mock.startupStatusMode === 'primary-absent' && host === 'com.agentcontinue.device_control') {
              throw Error('Specified native messaging host not found.');
            }
            if (mock.startupStatusMode === 'wake-exited' && host === 'com.agentcontinue.device_wake') {
              throw Error('Native host has exited.');
            }
            if (mock.startupStatusMode === 'transport') throw Error('C:\\private\\secret');
            if (mock.startupStatusMode === 'invalid') return { ...request, ok: true, state: {} };
            return { ...request, ok: true, state: mock.startupState ?? { enabled: 'not-configured', task: 'not-observed',
              entry: 'not-observed', mechanism: 'none', helper: 'not-observed', profile: 'not-observed', user: 'not-observed' } };
          }
          if (['official-startup-enable', 'official-startup-disable'].includes(request.action)) {
            mock.startupControlCalls.push({ host, request });
            if (mock.holdStartupControl) await new Promise(resolve => { mock.releaseStartupControl = resolve; });
            if (mock.startupControlMode === 'transport') throw Error('C:\\private\\secret');
            if (mock.startupControlMode === 'reject') return { ...request, ok: false };
            if (mock.startupControlMode === 'invalid') return { ...request, ok: true, state: {}, operation: { id: request.id, action: 'enable', status: 'settled', output: 'C:\\private\\secret' } };
            const action = request.action.slice('official-startup-'.length);
            const state = structuredClone(mock.startupState ?? { enabled: 'not-configured', task: 'not-observed',
              entry: 'not-observed', mechanism: 'none', helper: 'not-observed', profile: 'not-observed', user: 'not-observed' });
            state.enabled = action === 'enable' ? 'enabled' : 'disabled';
            if (mock.startupControlMode === 'startup-fallback' && action === 'enable') {
              state.task = 'not-observed'; state.entry = 'ready'; state.mechanism = 'startup-folder';
            } else {
              state.task = action === 'enable' ? 'ready' : 'disabled';
              state.entry = 'not-observed';
              state.mechanism = state.task === 'ready' ? 'task-scheduler' : 'none';
            }
            mock.startupState = state;
            return { ...request, ok: true, state, operation: { id: request.id, action,
              status: mock.startupControlMode === 'unknown' ? 'unknown' : mock.startupControlMode === 'not-executed' ? 'not-executed' : 'settled' } };
          }
          if (request.action === 'official-mcp-tools') {
            mock.mcpToolsCalls.push({ host, request });
            if (mock.mcpToolsMode === 'transport') throw Error('C:\\private\\secret');
            return { ...request, ok: true, state: mock.officialMcpToolsState ?? {
              available: true, profileInitNotification: true, mcpState: 'discovered',
              initializeOk: false, serverDiscoverOk: true, toolCount: 3, toolNames: ['echo', 'research_ssh', 'windows_status'],
            } };
          }
          if (request.action === 'official-tunnel-fleet-status') {
            mock.officialFleetCalls.push({ host, request });
            return { ...request, ok: true, fleet: structuredClone(mock.officialFleetState) };
          }
          if (request.action === 'official-tunnel-fleet-recover') {
            mock.officialFleetCalls.push({ host, request });
            for (const entry of mock.officialFleetState.aliases) {
              if (entry.paused === false) {
                entry.client = 'running';
                entry.tunnel = 'ready';
              }
            }
            mock.officialFleetState.clientCount = mock.officialFleetState.aliases.filter(a => a.client === 'running').length;
            return { version: 1, id: request.id, action: request.action, ok: true, operation: { id: request.id, action: 'recover-all', status: 'settled' }, fleet: structuredClone(mock.officialFleetState) };
          }
          if (['official-tunnel-alias-adopt', 'official-tunnel-alias-repair', 'official-tunnel-alias-revoke'].includes(request.action)) {
            mock.officialFleetCalls.push({ host, request });
            const opAction = request.action.slice('official-tunnel-alias-'.length);
            const target = mock.officialFleetState.aliases.find(a => a.alias === request.alias);
            if (target) {
              if (opAction === 'adopt') target.paused = false;
              else if (opAction === 'revoke') { target.paused = true; target.client = 'stopped'; target.tunnel = 'not-observed'; }
              else if (opAction === 'repair') { target.paused = false; target.client = 'running'; target.tunnel = 'ready'; }
            }
            mock.officialFleetState.clientCount = mock.officialFleetState.aliases.filter(a => a.client === 'running').length;
            return { version: 1, id: request.id, action: request.action, ok: true, operation: { id: request.id, action: opAction, status: 'settled' }, fleet: structuredClone(mock.officialFleetState) };
          }
          if (request.action === 'official-tunnel-alias-provision') {
            mock.officialFleetCalls.push({ host, request });
            mock.officialFleetState.aliases.push({
              alias: request.alias, tunnelIdSuffix: request.tunnelId.slice(-8), configuration: 'configured',
              paused: false, profileInitNotification: true, client: 'running', tunnel: 'ready', mcpState: 'discovered',
              initializeOk: false, serverDiscoverOk: true, toolCount: 4,
            });
            mock.officialFleetState.clientCount = mock.officialFleetState.aliases.filter(a => a.client === 'running').length;
            return { version: 1, id: request.id, action: request.action, ok: true, operation: { id: request.id, action: 'provision', status: 'settled' }, fleet: structuredClone(mock.officialFleetState) };
          }
          if (request.action === 'official-tunnel-doctor') {
            mock.doctorCalls.push({ host, request });
            try {
              const hostMode = mock.doctorHostMode?.[host];
              if (hostMode === 'host-absent' || mock.mode === 'absent') throw Error('Specified native messaging host not found.');
              if (hostMode === 'transport') throw Error('C:\\private\\secret');
              return { ...request, ok: true, state: mock.officialDoctorState ?? { result: 'ok', failedChecks: [], checks: [
                { id: 'profile_load', status: 'PASS' }, { id: 'transport', status: 'SKIP' },
              ] } };
            } finally { mock.doctorCompletions.push(request); }
          }
          if (request.action === 'official-tunnel-status') {
            mock.officialCalls.push({ host, request });
            try {
              if (mock.holdOfficial) await new Promise(resolve => { mock.releaseOfficial = resolve; });
              const hostMode = mock.officialHostMode?.[host];
              if (hostMode === 'host-absent') throw Error('Specified native messaging host not found.');
              if (hostMode === 'transport') throw Error('C:\\private\\secret');
              if (mock.fixedOfficialUnavailable && host === 'com.agentcontinue.device_control') throw Error('Native host has exited.');
              if (mock.officialStatusMode === 'transport') throw Error('C:\\private\\secret');
              if (mock.officialStatusFailFromCall && mock.officialCalls.length >= mock.officialStatusFailFromCall) throw Error('C:\\private\\secret');
              if (mock.officialStatusMode === 'invalid') return { ...request, ok: true, state: {} };
              return { ...request, ok: true, state: mock.officialState ?? { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured',
                client: 'running', tunnel: 'ready', paused: null, chatAuthorization: 'not-observed' } };
            } finally { mock.officialCompletions.push(request); }
          }
          if (['official-runtime-adopt', 'official-runtime-repair', 'official-runtime-revoke', 'official-runtime-upgrade-mcp'].includes(request.action)) {
            mock.officialControlCalls.push({ host, request });
            try {
              if (mock.holdOfficialControl) await new Promise(resolve => { mock.releaseOfficialControl = resolve; });
              if (mock.officialControlMode === 'transport') throw Error('C:\\private\\secret');
              if (mock.officialControlMode === 'defer') return new Promise(() => {});
              if (mock.officialControlMode === 'reject') return { ...request, ok: false };
              if (mock.officialControlMode === 'invalid') return { ...request, ok: true, state: {}, operation: { id: request.id, action: 'repair', status: 'settled', output: 'C:\\private\\secret' } };
              const action = request.action.slice('official-runtime-'.length);
              const state = structuredClone(mock.officialState ?? { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured',
                client: 'running', tunnel: 'ready', paused: null, chatAuthorization: 'not-observed' });
              if (action === 'adopt') {
                state.paused = false;
                if (mock.adoptBindsStartupState && mock.startupState) {
                  Object.assign(mock.startupState, { enabled: 'disabled', task: 'disabled', entry: 'not-observed',
                    mechanism: 'none', helper: 'valid', profile: 'bound', user: 'current' });
                }
              }
              if (action === 'upgrade-mcp' && mock.officialControlMode !== 'not-executed') {
                state.paused = false;
                state.client = 'running';
                state.tunnel = 'ready';
                state.mcpHealth = 'ready';
                mock.officialMcpToolsState = {
                  available: true, profileInitNotification: true, mcpState: 'discovered',
                  initializeOk: true, serverDiscoverOk: true, toolCount: 18,
                  toolNames: ['echo', 'windows_status', 'windows_powershell', 'start_process', 'read_file', 'write_file', 'edit_file', 'ssh_exec'],
                };
              }
              if (action === 'repair' && mock.officialControlMode !== 'not-executed') {
                state.client = 'running';
                state.tunnel = 'ready';
                state.mcpHealth = 'ready';
              }
              if (action === 'revoke') {
                state.paused = true;
                state.client = 'stopped';
                state.tunnel = 'not-observed';
              }
              mock.officialState = state;
              return { ...request, ok: true, state, operation: { id: request.id, action,
                status: mock.officialControlMode === 'unknown' ? 'unknown' : mock.officialControlMode === 'not-executed' ? 'not-executed' : 'settled' } };
            } finally { mock.officialControlCompletions.push(request); }
          }
          if (request.action === 'runtime-status') {
            mock.diagnosticCalls.push({ host, request });
            try {
              if (mock.holdDiagnostic) await new Promise(resolve => { mock.releaseDiagnostic = resolve; });
              const hostMode = mock.runtimeHostMode?.[host];
              if (hostMode === 'host-absent') throw Error('Specified native messaging host not found.');
              if (hostMode === 'transport' || mock.runtimeStatusMode === 'transport') throw Error('C:\\private\\secret');
              if (mock.runtimeStatusMode === 'invalid') return { ...request, ok: true, state: {} };
              // The real host echoes only version, id and action; the audited manifest is a request field.
              const { payloadManifest: _echoed, ...echo } = request;
              return { ...echo, ok: true, state: mock.diagnosticState ?? { installation: 'verified', configuration: 'configured',
                manager: 'stopped', tunnel: 'ready', paused: true, chatAuthorization: 'not-observed' },
                ...(request.payloadManifest && mock.payloadState ? { payload: mock.payloadState } : {}) };
            } finally { mock.diagnosticCompletions.push(request); }
          }
          mock.calls.push({ host, request });
          if (request.action === 'repair-saved-connection') {
            mock.diagnosticState = { installation: 'verified', configuration: 'configured',
              manager: 'ready', tunnel: 'ready', paused: false, chatAuthorization: 'not-observed' };
          }
          if (mock.mode === 'absent') throw Error('Specified native messaging host not found.');
          if (mock.mode === 'transport') throw Error('C:\\private\\secret');
          if (mock.mode === 'timeout') return new Promise(() => {});
          if (mock.mode === 'invalid') return { ...request, ok: true, state: { paused: true, connection: 'ready', output: 'C:\\private\\secret' } };
          const state = { paused: mock.paused, connection: mock.connection };
          if (mock.mode === 'pending') {
            const pending = request.action === 'status' ? data.deviceControlPendingV1 : request;
            if (pending) state.operation = { id: pending.id, action: pending.action, status: 'in-progress' };
          }
          if (['settled', 'not-executed'].includes(mock.mode)) {
            const pending = data.deviceControlPendingV1;
            if (pending) state.operation = { id: pending.id, action: pending.action, status: mock.mode };
          }
          if (['unrelated', 'wrong-action', 'unknown-operation'].includes(mock.mode)) {
            const pending = data.deviceControlPendingV1;
            if (pending) state.operation = {
              id: mock.mode === 'unrelated' ? 'unrelated' : pending.id,
              action: mock.mode === 'wrong-action' ? (pending.action === 'reconnect' ? 'disconnect-and-pause' : 'reconnect') : pending.action,
              status: mock.mode === 'unknown-operation' ? 'unknown' : 'settled',
            };
          }
          return { ...request, ok: true, state };
        },
      },
    };
  }, { granted, uiLanguage, mode, paused, connection, adminObservation, standardBrowser, pauseKey, lastPause, officialState, officialDoctorState, officialMcpToolsState, officialControlMode, officialAutoRepair, officialBlockedOperation, startupState, startupControlMode, officialStatusMode, runtimeStatusMode, startupStatusMode, payloadManifest, payloadState });
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  if (clock) await page.clock.install();
  await page.goto('https://device-fixture.invalid/devices.html' + query);
  await page.waitForFunction(() => !document.querySelector('#language')?.disabled);
  // Existing browser-managed cases exercise administrator controls. Choose
  // that surface explicitly instead of relying on the retired two-panel UI.
  if (query === '?mode=browser-managed' && account === 'administrator') {
    await page.locator('#account-administrator').check();
  }
  assert.notEqual(await page.locator('#device-advanced').getAttribute('open'), null, 'Advanced starts open by default');
  return { page, context, errors, network };
}
async function openDetails(page, selector) {
  const details = page.locator(selector);
  if (await details.getAttribute('open') === null) await details.locator(':scope > summary').click();
  assert.notEqual(await details.getAttribute('open'), null, `${selector} opens`);
}
async function closeDetails(page, selector) {
  const details = page.locator(selector);
  if (await details.getAttribute('open') !== null) await details.locator(':scope > summary').click();
  assert.equal(await details.getAttribute('open'), null, `${selector} closes`);
}
async function openAdvanced(page) {
  await openDetails(page, '#device-advanced');
}
async function waitForPauseCompletion(page, requests, receipts) {
  // Unlocked controls do not imply that the detached initial receipt read has completed.
  await page.waitForFunction(({ requests, receipts }) =>
    __deviceMock.pauseCompletions.length === requests && __deviceMock.pauseReceiptCompletions.length === receipts,
  { requests, receipts });
}
async function layout(page) {
  const violations = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth > innerWidth + 1,
    controls: [...document.querySelectorAll('button,select,input,summary')].filter(element => {
      if (!element.getClientRects().length) return false;
      const rect = element.getBoundingClientRect();
      return rect.left < -1 || rect.right > innerWidth + 1 || element.scrollWidth > element.clientWidth + 1;
    }).map(element => element.id),
    radii: [...document.querySelectorAll('section,button,dialog')].filter(element => parseFloat(getComputedStyle(element).borderTopLeftRadius) > 8).map(element => element.tagName),
  }));
  assert.deepEqual(violations, { overflow: false, controls: [], radii: [] });
}
async function check(page) {
  const returnToAdministrator = await page.locator('#account-selector').isVisible() &&
    await page.locator('#account-administrator').isChecked();
  if (returnToAdministrator) await page.locator('#account-current').check();
  await page.locator('[data-action="status"]').click();
  await page.waitForFunction(() => !document.querySelector('[data-action="status"]').disabled);
  if (returnToAdministrator) await page.locator('#account-administrator').check();
}
async function capture(page, name) {
  if (!screenshots) return;
  await fs.mkdir(screenshots, { recursive: true });
  await page.screenshot({ path: path.join(screenshots, name), fullPage: true });
}

try {
  for (const uiLanguage of ['en', 'zh_CN']) {
    const pluginsUrl = 'https://chatgpt.com/plugins';
    const { page, context, network, errors } = await createPage({ uiLanguage, width: 320 });
    try {
      await page.setViewportSize({ width: 320, height: 600 });
      const shortcut = page.getByRole('region', { name: uiLanguage === 'en'
        ? 'Use an existing MCP connection' : '使用已有 MCP 连接' });
      assert.equal(await shortcut.count(), 1, `${uiLanguage}: Devices has one existing MCP shortcut`);
      assert.equal(await shortcut.evaluate(element => element === document.querySelector('main').firstElementChild), true);
      const link = shortcut.getByRole('link', {
        name: uiLanguage === 'en' ? 'Open ChatGPT Plugins' : '打开 ChatGPT 插件', exact: true
      });
      const settings = shortcut.getByRole('link', {
        name: uiLanguage === 'en' ? 'Manage installed ChatGPT plugins' : '管理已安装的 ChatGPT 插件', exact: true
      });
      assert.equal(await settings.count(), 1, `${uiLanguage}: one installed-plugin settings link`);
      assert.equal(await settings.getAttribute('href'), 'https://chatgpt.com/settings/plugins-settings');
      assert.equal(await link.count(), 1, `${uiLanguage}: shortcut names its ChatGPT Plugins destination`);
      assert.equal(await link.getAttribute('href'), pluginsUrl);
      assert.equal(await link.getAttribute('target'), '_blank');
      assert.deepEqual((await link.getAttribute('rel')).split(/\s+/).sort(), ['noopener', 'noreferrer']);
      const bounds = await link.boundingBox();
      assert.ok(bounds && bounds.y >= 0 && bounds.y + bounds.height <= 600 && bounds.x >= 0 && bounds.x + bounds.width <= 320);
      const operations = () => page.evaluate(() => {
        const { calls, schedulerCalls, adminCalls, standardBrowserCalls, permissionRequests, writes, data } = __deviceMock;
        return { calls, schedulerCalls, adminCalls, standardBrowserCalls, permissionRequests, writes, data };
      });
      const before = await operations();
      const requests = [];
      await context.route(pluginsUrl, async route => {
        requests.push([route.request().method(), route.request().isNavigationRequest()]);
        await route.fulfill({ contentType: 'text/html', body: '<title>Synthetic Plugins</title>' });
      });
      const focused = () => link.evaluate(element => element === document.activeElement);
      for (let i = 0; i < 12 && !(await focused()); i++) await page.keyboard.press('Tab');
      assert.equal(await focused(), true, `${uiLanguage}: shortcut is reachable by keyboard`);
      assert.equal(await link.evaluate(element => element.matches(':focus-visible')), true);
      const [plugins] = await Promise.all([context.waitForEvent('page'), page.keyboard.press('Enter')]);
      await plugins.waitForURL(pluginsUrl);
      assert.deepEqual(requests, [['GET', true]]);
      assert.equal(context.pages().length, 2);
      assert.deepEqual(await operations(), before);
      assert.deepEqual([network.length, errors.length], [0, 0]);
      assert.notEqual(await page.locator('#device-advanced').getAttribute('open'), null);
      pass(`${uiLanguage}: Devices opens the ChatGPT Plugins fixture via Enter without local permission or scheduler effects`);
    } finally { await context.close(); }
  }
  for (const granted of [false, true]) {
    const fixture = await createPage({ granted, uiLanguage: 'en' });
    const { page } = fixture;
    try {
      assert.equal(await page.locator('#checkRuntimeStatus').isDisabled(), !granted);
      if (granted) {
        await page.waitForFunction(() => document.querySelector('#runtimeTunnel').textContent === 'Ready');
        assert.equal(await page.locator('#runtimeInstallation').textContent(), 'Verified');
        assert.equal(await page.locator('#runtimeConfiguration').textContent(), 'Configured');
        assert.equal(await page.locator('#runtimeChat').textContent(), 'Not verified');
        let calls = await page.evaluate(() => __deviceMock.diagnosticCalls);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].host, 'com.agentcontinue.device_control');
        const transportBoundary = page.locator('#runtimeDiagnostics p.muted').filter({ hasText: '429' });
        assert.match(await transportBoundary.textContent(), /429.*409|409.*429/);
        assert.match(await transportBoundary.textContent(), /remote execution/);
        await page.locator('#checkRuntimeStatus').click();
        await page.waitForFunction(() => __deviceMock.diagnosticCalls.length === 2);
        calls = await page.evaluate(() => __deviceMock.diagnosticCalls);
        assert.equal(calls.length, 2);
      } else {
        assert.equal(await page.evaluate(() => __deviceMock.diagnosticCalls.length), 0);
      }
      assert.deepEqual(await page.evaluate(() => __deviceMock.schedulerCalls), []);
      assert.deepEqual(fixture.errors, []);
      pass(`runtime diagnostics are read-only and permission-gated (granted=${granted})`);
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: false, uiLanguage: 'en' });
    const { page } = fixture;
    try {
      assert.equal(await page.evaluate(() => __deviceMock.diagnosticCalls.length), 0);
      await page.evaluate(() => __deviceMock.grantPermission());
      await page.waitForFunction(() => __deviceMock.diagnosticCalls.length === 1 &&
        document.querySelector('#runtimeTunnel').textContent === 'Ready');
      await page.evaluate(() => __deviceMock.removePermission());
      await page.waitForFunction(() => document.querySelector('#runtimeTunnel').textContent === 'Not verified' &&
        document.querySelector('#checkRuntimeStatus').disabled);
      assert.equal(await page.locator('#runtimeFeedback').textContent(),
        'Local bridge permission is not granted; diagnostics were not requested.');
      assert.equal(await page.evaluate(() => __deviceMock.diagnosticCalls.length), 1);
      assert.deepEqual(await page.evaluate(() => __deviceMock.schedulerCalls), []);
      assert.deepEqual(fixture.errors, []);
      pass('runtime diagnostics refresh after permission grant and invalidate after removal');
    } finally { await fixture.context.close(); }
  }
  for (const granted of [false, true]) {
    const fixture = await createPage({ granted, uiLanguage: 'en' });
    const { page } = fixture;
    try {
      assert.equal(await page.locator('#checkOfficialTunnelStatus').isDisabled(), !granted);
      if (granted) {
        await page.waitForFunction(() => document.querySelector('#officialTunnel').textContent === 'Ready');
        assert.equal(await page.locator('#officialMcp').textContent(), 'Configured');
        assert.equal(await page.locator('#officialMcpHealth').textContent(), 'Ready');
        assert.equal(await page.locator('#officialConfiguration').textContent(), 'Configured');
        assert.equal(await page.locator('#officialClient').textContent(), 'Running');
        assert.equal(await page.locator('#officialChat').textContent(), 'Not observed');
        let calls = await page.evaluate(() => __deviceMock.officialCalls);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].host, 'com.agentcontinue.device_control');
        assert.equal(calls[0].request.action, 'official-tunnel-status');
        await page.locator('#checkOfficialTunnelStatus').click();
        await page.waitForFunction(() => __deviceMock.officialCalls.length === 2);
        calls = await page.evaluate(() => __deviceMock.officialCalls);
        assert.equal(calls.length, 2);
      } else {
        assert.equal(await page.evaluate(() => __deviceMock.officialCalls.length), 0);
        assert.equal(await page.locator('#officialMcp').textContent(), 'Not verified');
      }
      assert.deepEqual(await page.evaluate(() => __deviceMock.calls), []);
      assert.deepEqual(await page.evaluate(() => __deviceMock.schedulerCalls), []);
      assert.deepEqual(fixture.errors, []);
      pass(`existing official MCP diagnostics are read-only and permission-gated (granted=${granted})`);
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', officialState: {
      mcp: 'configured', mcpHealth: 'failed', configuration: 'configured', client: 'running',
      tunnel: 'ready', paused: false, chatAuthorization: 'not-observed',
    } });
    const { page } = fixture;
    try {
      await page.waitForFunction(() => document.querySelector('#officialMcpHealth').textContent === 'Failed');
      assert.equal(await page.locator('#officialTunnel').textContent(), 'Ready');
      assert.equal(await page.locator('#officialRuntimeRepair').isDisabled(), false);
      await openDetails(page, '.official-runtime-controls');
      await page.locator('#officialRuntimeRepair').click();
      assert.equal(await page.locator('#operationDialog').evaluate(element => element.open), true);
      await page.locator('#confirmOperation').click();
      await page.waitForFunction(() => __deviceMock.officialControlCalls.length === 1 &&
        document.querySelector('#officialMcpHealth').textContent === 'Ready');
      assert.deepEqual(await page.evaluate(() => __deviceMock.officialControlCalls.map(call => call.request.action)),
        ['official-runtime-repair']);
      assert.deepEqual(await page.evaluate(() => __deviceMock.schedulerCalls), []);
      assert.deepEqual(fixture.errors, []);
      pass('MCP initialization failure remains visible beside tunnel readiness and enables explicit repair');
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: false, uiLanguage: 'en' });
    const { page } = fixture;
    try {
      await page.evaluate(() => __deviceMock.grantPermission());
      await page.waitForFunction(() => __deviceMock.officialCalls.length === 1 &&
        document.querySelector('#officialTunnel').textContent === 'Ready');
      await page.evaluate(() => __deviceMock.removePermission());
      await page.waitForFunction(() => document.querySelector('#officialTunnel').textContent === 'Not verified' &&
        document.querySelector('#checkOfficialTunnelStatus').disabled);
      assert.equal(await page.locator('#officialFeedback').textContent(),
        'Local bridge permission is not granted; diagnostics were not requested.');
      assert.equal(await page.evaluate(() => __deviceMock.officialCalls.length), 1);
      assert.deepEqual(fixture.errors, []);
      pass('existing official MCP diagnostics refresh after permission grant and invalidate after removal');
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', officialState: {
      mcp: 'configured', mcpHealth: 'failed', configuration: 'configured', client: 'stopped',
      tunnel: 'unreachable', paused: false, chatAuthorization: 'not-observed',
    } });
    const { page } = fixture;
    try {
      await page.waitForFunction(() => document.querySelector('#officialTunnel').textContent === 'Unreachable');
      await openDetails(page, '.official-runtime-controls');
      assert.equal(await page.locator('#officialRuntimeRepair').isDisabled(), false);
      await page.evaluate(() => { __deviceMock.officialStatusMode = 'transport'; });
      await page.locator('#checkOfficialTunnelStatus').click();
      await page.waitForFunction(() => __deviceMock.officialCalls.length === 3 &&
        /last successful state/i.test(document.querySelector('#officialFeedback').textContent));
      assert.deepEqual(await page.evaluate(() => __deviceMock.officialCalls.slice(1).map(c => c.host)),
        ['com.agentcontinue.device_control', 'com.agentcontinue.device_wake']);
      assert.equal(await page.locator('#officialTunnel').textContent(), 'Unreachable');
      assert.equal(await page.locator('#officialRuntimeRepair').isDisabled(), true);
      await page.evaluate(() => { __deviceMock.officialStatusMode = 'invalid'; });
      await page.locator('#checkOfficialTunnelStatus').click();
      await page.waitForFunction(() => __deviceMock.officialCalls.length === 4 &&
        /bridge.*(?:outdated|invalid)/i.test(document.querySelector('#officialFeedback').textContent));
      assert.equal(await page.evaluate(() => __deviceMock.officialCalls.at(-1).host), 'com.agentcontinue.device_control');
      assert.equal(await page.locator('#officialTunnel').textContent(), 'Unreachable');
      assert.equal(await page.locator('#officialRuntimeRepair').isDisabled(), true);
      assert.doesNotMatch(await page.locator('body').innerText(), /C:\\private/);
      await page.evaluate(() => { __deviceMock.officialStatusMode = 'ready'; });
      await page.locator('#checkOfficialTunnelStatus').click();
      await page.waitForFunction(() => __deviceMock.officialCalls.length === 5 &&
        document.querySelector('#officialRuntimeRepair').disabled === false);
      assert.deepEqual(fixture.errors, []);
      pass('official diagnostics retain last good state on refresh failure and block stale repairs');
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en' });
    const { page } = fixture;
    try {
      await page.evaluate(() => { __deviceMock.diagnosticState = { installation: 'verified', configuration: 'configured',
        manager: 'stopped', tunnel: 'unreachable', paused: false, chatAuthorization: 'not-observed' }; });
      await page.locator('#checkRuntimeStatus').click();
      await page.waitForFunction(() => __deviceMock.diagnosticCalls.length === 2 &&
        document.querySelector('#runtimeTunnel').textContent === 'Unreachable');
      await page.evaluate(() => { __deviceMock.runtimeStatusMode = 'transport'; });
      await page.locator('#checkRuntimeStatus').click();
      await page.waitForFunction(() => __deviceMock.diagnosticCalls.length === 4 &&
        /last successful state/i.test(document.querySelector('#runtimeFeedback').textContent));
      assert.deepEqual(await page.evaluate(() => __deviceMock.diagnosticCalls.slice(2).map(c => c.host)),
        ['com.agentcontinue.device_control', 'com.agentcontinue.device_wake']);
      assert.equal(await page.locator('#runtimeTunnel').textContent(), 'Unreachable');
      await page.evaluate(() => { __deviceMock.runtimeStatusMode = 'invalid'; });
      await page.locator('#checkRuntimeStatus').click();
      await page.waitForFunction(() => __deviceMock.diagnosticCalls.length === 5 &&
        /bridge.*(?:outdated|invalid)/i.test(document.querySelector('#runtimeFeedback').textContent));
      assert.equal(await page.evaluate(() => __deviceMock.diagnosticCalls.at(-1).host), 'com.agentcontinue.device_control');
      assert.equal(await page.locator('#runtimeTunnel').textContent(), 'Unreachable');
      assert.doesNotMatch(await page.locator('body').innerText(), /C:\\private/);
      assert.deepEqual(fixture.errors, []);
      pass('runtime diagnostics retain last good state and explain invalid bridge responses');
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', startupState: {
      enabled: 'disabled', task: 'disabled', helper: 'valid', profile: 'bound', user: 'current',
    } });
    const { page } = fixture;
    try {
      await openDetails(page, '.startup-recovery');
      await page.locator('#checkOfficialStartup').click();
      await page.waitForFunction(() => __deviceMock.startupCalls.length === 1 &&
        document.querySelector('#startupEnabled').textContent === 'Disabled');
      assert.equal(await page.locator('#officialStartupEnable').isDisabled(), false);
      await page.evaluate(() => { __deviceMock.startupStatusMode = 'transport'; });
      await page.locator('#checkOfficialStartup').click();
      await page.waitForFunction(() => __deviceMock.startupCalls.length === 2 &&
        /last successful state/i.test(document.querySelector('#startupFeedback').textContent));
      assert.equal(await page.locator('#startupEnabled').textContent(), 'Disabled');
      assert.equal(await page.locator('#officialStartupEnable').isDisabled(), true);
      await page.evaluate(() => { __deviceMock.startupStatusMode = 'ready'; });
      await page.locator('#checkOfficialStartup').click();
      await page.waitForFunction(() => __deviceMock.startupCalls.length === 3 &&
        document.querySelector('#officialStartupEnable').disabled === false);
      assert.deepEqual(fixture.errors, []);
      pass('startup diagnostics retain last good state and block stale changes');
    } finally { await fixture.context.close(); }
  }
  for (const granted of [false, true]) {
    const fixture = await createPage({ granted, uiLanguage: 'en', officialDoctorState: { result: 'fail', failedChecks: ['profile_load'], checks: [
      { id: 'profile_load', status: 'FAIL' }, { id: 'transport', status: 'PASS' }, { id: 'stdio_probe', status: 'SKIP' },
    ] } });
    const { page } = fixture;
    try {
      assert.equal(await page.locator('#runOfficialDoctor').isDisabled(), !granted);
      assert.equal(await page.evaluate(() => __deviceMock.doctorCalls.length), 0);
      if (granted) {
        await openDetails(page, '.official-doctor');
        await page.locator('#runOfficialDoctor').click();
        await page.waitForFunction(() => __deviceMock.doctorCompletions.length === 1);
        assert.deepEqual(await page.locator('#officialDoctorChecks li').allTextContents(),
          ['profile_load: FAIL', 'transport: PASS', 'stdio_probe: SKIP']);
        assert.equal(await page.locator('#officialDoctorFeedback').textContent(),
          'Official doctor completed: 1 PASS, 1 FAIL, 1 SKIP. Raw descriptions were discarded.');
        assert.equal(await page.evaluate(() => __deviceMock.doctorCalls[0].host), 'com.agentcontinue.device_control');
        assert.equal(await page.evaluate(() => __deviceMock.doctorCalls[0].request.action), 'official-tunnel-doctor');
        await page.evaluate(() => { __deviceMock.officialDoctorState = { result: 'ok', failedChecks: [], checks: [
          { id: 'profile_load', status: 'PASS', summary: 'C:\\private\\secret' },
        ] }; });
        await page.locator('#runOfficialDoctor').click();
        await page.waitForFunction(() => __deviceMock.doctorCompletions.length === 2);
        assert.equal(await page.locator('#officialDoctorChecks li').count(), 0);
        assert.equal(await page.locator('#officialDoctorFeedback').textContent(),
          'Official doctor returned no valid bounded result; nothing was repaired.');
        assert.equal((await page.locator('#officialDoctorFeedback').textContent() +
          await page.locator('#officialDoctorChecks').textContent()).includes('private'), false);
      }
      assert.deepEqual(await page.evaluate(() => __deviceMock.schedulerCalls), []);
      assert.deepEqual(fixture.errors, []);
      pass(`official doctor is manual, read-only and bounded (granted=${granted})`);
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', query: '?mode=browser-managed', account: 'current' });
    const { page } = fixture;
    try {
      await page.waitForFunction(() => __deviceMock.officialCalls.length === 1);
      await openDetails(page, '.official-doctor');
      await page.locator('#runOfficialDoctor').click();
      await page.waitForFunction(() => __deviceMock.doctorCompletions.length === 1);
      assert.equal(await page.evaluate(() => __deviceMock.doctorCalls[0].host), 'com.agentcontinue.device_wake');
      await page.evaluate(() => __deviceMock.removePermission());
      await page.waitForFunction(() => document.querySelector('#runOfficialDoctor').disabled &&
        document.querySelector('#officialDoctorChecks').children.length === 0);
      assert.equal(await page.evaluate(() => __deviceMock.doctorCalls.length), 1);
      assert.deepEqual(fixture.errors, []);
      pass('official doctor uses the current-account bridge and invalidates after permission removal');
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', query: '?mode=browser-managed', account: 'current' });
    const { page } = fixture;
    try {
      await page.waitForFunction(() => __deviceMock.officialCalls.length === 1 &&
        document.querySelector('#officialTunnel').textContent === 'Ready');
      assert.equal(await page.evaluate(() => __deviceMock.officialCalls[0].host), 'com.agentcontinue.device_wake');
      await page.locator('#account-administrator').check();
      await page.waitForFunction(() => document.querySelector('#officialTunnel').textContent === 'Not verified');
      assert.equal(await page.evaluate(() => __deviceMock.officialCalls.length), 1);
      await page.locator('#account-current').check();
      await page.waitForFunction(() => __deviceMock.officialCalls.length === 2 &&
        document.querySelector('#officialTunnel').textContent === 'Ready');
      await page.evaluate(() => globalThis.dispatchEvent(new Event('pagehide')));
      await page.waitForFunction(() => document.querySelector('#officialTunnel').textContent === 'Not verified');
      await page.evaluate(() => globalThis.dispatchEvent(new Event('focus')));
      await page.waitForFunction(() => __deviceMock.officialCalls.length === 3 &&
        document.querySelector('#officialTunnel').textContent === 'Ready');
      assert.deepEqual(await page.evaluate(() => __deviceMock.schedulerCalls), []);
      assert.deepEqual(fixture.errors, []);
      pass('existing official MCP diagnostics use the current-account bridge and invalidate off-surface');
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: false, uiLanguage: 'en' });
    const { page } = fixture;
    try {
      await page.evaluate(() => { __deviceMock.holdOfficial = true; __deviceMock.grantPermission(); });
      await page.waitForFunction(() => __deviceMock.officialCalls.length === 1);
      await page.evaluate(() => globalThis.dispatchEvent(new Event('pagehide')));
      await page.waitForFunction(() => document.querySelector('#officialTunnel').textContent === 'Not verified');
      await page.evaluate(() => { __deviceMock.holdOfficial = false; __deviceMock.releaseOfficial(); });
      await page.waitForFunction(() => __deviceMock.officialCompletions.length === 1);
      assert.equal(await page.locator('#officialTunnel').textContent(), 'Not verified');
      assert.equal(await page.locator('#officialFeedback').textContent(), 'Existing MCP and official tunnel have not been checked.');
      assert.deepEqual(fixture.errors, []);
      pass('pagehide invalidates official diagnostics and ignores a late native response');
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', clock: true });
    const { page } = fixture;
    try {
      await page.waitForFunction(() => __deviceMock.officialCalls.length === 1 && __deviceMock.diagnosticCalls.length === 1);
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await page.clock.fastForward(30000);
      assert.equal(await page.evaluate(() => __deviceMock.officialCalls.length), 1);
      assert.equal(await page.evaluate(() => __deviceMock.diagnosticCalls.length), 1);
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await page.waitForFunction(() => __deviceMock.officialCalls.length === 2 && __deviceMock.diagnosticCalls.length === 2);
      await page.clock.fastForward(1);
      assert.equal(await page.evaluate(() => __deviceMock.officialCalls.length), 2, 'visibility refresh must settle before focus');
      await page.evaluate(() => globalThis.dispatchEvent(new Event('focus')));
      await page.clock.fastForward(1);
      assert.equal(await page.evaluate(() => __deviceMock.officialCalls.length), 2);
      const runtimeReadsAfterFocus = await page.evaluate(() => __deviceMock.diagnosticCalls.length);
      await page.clock.fastForward(15000);
      await page.waitForFunction(count => __deviceMock.diagnosticCalls.length > count, runtimeReadsAfterFocus);
      assert.equal(await page.evaluate(() => __deviceMock.officialCalls.length), 2);
      await page.clock.fastForward(45000);
      await page.waitForFunction(() => __deviceMock.officialCalls.length === 3);
      assert.deepEqual(await page.evaluate(() => __deviceMock.officialControlCalls), []);
      assert.deepEqual(await page.evaluate(() => __deviceMock.schedulerCalls), []);
      assert.deepEqual(fixture.errors, []);
      pass('visible runtime diagnostics poll lightly every 15 seconds and official status at most every 60 seconds');
    } finally { await fixture.context.close(); }
  }
  {
    const payloadManifest = { format: 'agent-continue-payload', version: 1,
      provider: { name: '@wonderwhy-er/desktop-commander', version: '0.3.1' },
      files: [{ path: 'runtime-diagnostics.mjs', bytes: 10, sha256: 'a'.repeat(64) }] };
    const payloadState = { status: 'current', expectedFiles: 1, installedFiles: 1, manifestMatches: true,
      expectedManifestSha256: 'b'.repeat(64), installedManifestSha256: 'b'.repeat(64),
      drifted: [], missing: [], extra: [] };
    const fixture = await createPage({ granted: true, uiLanguage: 'en', clock: true, payloadManifest, payloadState });
    const { page } = fixture;
    try {
      await page.waitForFunction(() => __deviceMock.diagnosticCalls.length === 1);
      assert.equal(await page.evaluate(() => Object.hasOwn(__deviceMock.diagnosticCalls[0].request, 'payloadManifest')), true);
      await page.clock.fastForward(15000);
      await page.waitForFunction(() => __deviceMock.diagnosticCalls.length === 2);
      assert.equal(await page.evaluate(() => Object.hasOwn(__deviceMock.diagnosticCalls[1].request, 'payloadManifest')), false);
      await page.locator('#checkRuntimeStatus').click();
      await page.waitForFunction(() => __deviceMock.diagnosticCalls.length === 3);
      assert.equal(await page.evaluate(() => Object.hasOwn(__deviceMock.diagnosticCalls[2].request, 'payloadManifest')), true);
      assert.deepEqual(fixture.errors, []);
      pass('payload integrity is audited on load and manual check, not on lightweight polling');
    } finally { await fixture.context.close(); }
  }
  {
    const payloadManifest = { format: 'agent-continue-payload', version: 1,
      provider: { name: '@wonderwhy-er/desktop-commander', version: '0.3.1' },
      files: [{ path: 'runtime-diagnostics.mjs', bytes: 10, sha256: 'a'.repeat(64) }] };
    const payloadState = { status: 'upgrade-required', expectedFiles: 25, installedFiles: 17, manifestMatches: false,
      expectedManifestSha256: 'b'.repeat(64), installedManifestSha256: 'c'.repeat(64),
      drifted: ['host.mjs'], missing: ['runtime-diagnostics.mjs', 'host.mjs', 'extra-a.mjs'], extra: [] };
    const fixture = await createPage({ granted: true, uiLanguage: 'en', clock: true, payloadManifest, payloadState });
    const { page } = fixture;
    try {
      await page.waitForFunction(() => __deviceMock.diagnosticCalls.length === 1);
      await page.waitForFunction(() => document.getElementById('runtimePayload').textContent.includes('Upgrade required'));
      const en = await page.locator('#runtimePayload').textContent();
      assert.match(en, /17\/25/);
      assert.match(en, /missing 3/i);
      assert.match(en, /manifest mismatch/i);
      assert.ok(en.length <= 220, 'the installed payload row stays a bounded status, not a dump');
      await page.evaluate(() => {
        __deviceMock.data.uiLanguage = 'zh_CN';
        for (const listener of __deviceMock.listeners) listener({ uiLanguage: { newValue: 'zh_CN' } }, 'local');
      });
      await page.waitForFunction(() => document.getElementById('runtimePayload').textContent.includes('需要升级'));
      const zh = await page.locator('#runtimePayload').textContent();
      assert.match(zh, /缺失 3/);
      assert.doesNotMatch(zh, /已修复|已升级|已安装|已替换/, 'the drift row never claims an action');
      assert.deepEqual(fixture.errors, []);
      pass('the runtime diagnostics table shows the installed payload drift in both languages');
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', officialAutoRepair: true, clock: true });
    const { page } = fixture;
    try {
      await page.waitForFunction(() => __deviceMock.officialCalls.length === 1);
      await page.evaluate(() => {
        __deviceMock.officialState = { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured',
          client: 'stopped', tunnel: 'unreachable', paused: false, chatAuthorization: 'not-observed' };
      });
      await page.clock.fastForward(15000);
      assert.equal(await page.evaluate(() => __deviceMock.officialCalls.length), 1);
      assert.deepEqual(await page.evaluate(() => __deviceMock.officialControlCalls), []);
      assert.deepEqual(await page.evaluate(() => __deviceMock.schedulerCalls), []);
      assert.deepEqual(fixture.errors, []);
      pass('visible status polling never invokes automatic repair');
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', officialAutoRepair: true,
      officialControlMode: 'not-executed', clock: true,
      officialState: { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured', client: 'stopped', tunnel: 'unreachable', paused: false, chatAuthorization: 'not-observed' } });
    const { page } = fixture;
    try {
      await page.waitForFunction(() => __deviceMock.officialControlCalls.length === 1);
      await page.clock.fastForward(60000);
      assert.equal(await page.evaluate(() => __deviceMock.officialControlCalls.length), 1);
      await page.clock.fastForward(10000);
      await page.waitForFunction(() => __deviceMock.officialControlCalls.length === 2);
      assert.deepEqual(await page.evaluate(() => __deviceMock.officialControlCalls.map(call => call.request.action)),
        ['official-runtime-repair', 'official-runtime-repair']);
      assert.deepEqual(await page.evaluate(() => __deviceMock.schedulerCalls), []);
      assert.deepEqual(fixture.errors, []);
      pass('visible maintenance retries a definite non-executed repair only after the cooldown');
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', officialAutoRepair: true, clock: true,
      officialState: { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured', client: 'running', tunnel: 'unreachable', paused: false, chatAuthorization: 'not-observed' } });
    const { page } = fixture;
    try {
      await page.waitForFunction(() => __deviceMock.officialControlCalls.length === 1 && document.querySelector('#officialTunnel').textContent === 'Ready');
      await page.evaluate(() => {
        __deviceMock.officialState = { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured',
          client: 'running', tunnel: 'unreachable', paused: false, chatAuthorization: 'not-observed' };
      });
      await page.clock.fastForward(65000);
      await page.waitForFunction(() => __deviceMock.officialControlCalls.length === 2 && document.querySelector('#officialTunnel').textContent === 'Ready');
      assert.deepEqual(fixture.errors, []);
      pass('visible maintenance repairs a later single-client unreachable runtime');
    } finally { await fixture.context.close(); }
  }
  for (const [name, enabled, paused] of [['default-off', false, false], ['paused', true, true]]) {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', officialAutoRepair: enabled, clock: true,
      officialState: { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured', client: 'running', tunnel: 'unreachable', paused, chatAuthorization: 'not-observed' } });
    const { page } = fixture;
    try {
      await page.waitForFunction(() => __deviceMock.officialCalls.length === 1);
      await page.clock.fastForward(70000);
      assert.deepEqual(await page.evaluate(() => __deviceMock.officialControlCalls), []);
      assert.deepEqual(fixture.errors, []);
      pass(`visible maintenance makes no repair call when ${name}`);
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', officialAutoRepair: true, clock: true });
    const { page } = fixture;
    try {
      await page.waitForFunction(() => __deviceMock.officialCalls.length === 1);
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
        document.dispatchEvent(new Event('visibilitychange'));
        __deviceMock.officialState = { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured',
          client: 'running', tunnel: 'unreachable', paused: false, chatAuthorization: 'not-observed' };
      });
      await page.clock.fastForward(70000);
      assert.deepEqual(await page.evaluate(() => __deviceMock.officialControlCalls), []);
      assert.deepEqual(fixture.errors, []);
      pass('hidden device pages stop the automatic maintenance cycle');
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', officialState: {
      mcp: 'configured', mcpHealth: 'idle', configuration: 'configured', client: 'running',
      tunnel: 'ready', paused: false, chatAuthorization: 'not-observed',
    } });
    const { page } = fixture;
    try {
      await page.waitForFunction(() => document.querySelector('#officialMcpHealth').textContent === 'No discovery observed');
      assert.equal(await page.locator('#officialTunnel').textContent(), 'Ready');
      assert.equal(await page.locator('#officialRuntimeRepair').isDisabled(), true);
      assert.deepEqual(await page.evaluate(() => __deviceMock.officialControlCalls), []);
      assert.deepEqual(fixture.errors, []);
      pass('MCP not_observed is labeled as missing discovery evidence without implying a failed session');
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: false, uiLanguage: 'en' });
    const { page } = fixture;
    try {
      const prompt = await page.locator('#officialMaintenancePrompt').inputValue();
      assert.match(prompt, /server_discovered/);
      assert.match(prompt, /not_observed means no discovery has been observed/i);
      assert.match(prompt, /health reads are historical evidence/i);
      assert.match(prompt, /successful tools\/call does not by itself move not_observed/i);
      assert.doesNotMatch(prompt, /no session has been observed/i);
      assert.match(prompt, /tunnel-client doctor/);
      assert.match(prompt, /tunnel-client health/);
      assert.match(prompt, /tunnel-client runtimes status/);
      assert.match(prompt, /Do not expose|do not expose/);
      assert.match(prompt, /pause|revocation/);
      assert.match(prompt, /429/);
      assert.match(prompt, /409/);
      assert.match(prompt, /mcp_initialization_required/);
      assert.match(prompt, /notifications\/initialized/);
      assert.match(prompt, /local MCP dispatch/i);
      assert.match(prompt, /remote tool execution/i);
      assert.match(prompt, /downstream process/i);
      assert.match(prompt, /never replay|do not replay/i);
      assert.match(prompt, /Task Scheduler/);
      assert.match(prompt, /EasyConnect/);
      assert.match(prompt, /Remember me/);
      assert.match(prompt, /Auto login/);
      assert.match(prompt, /User not login/);
      assert.match(prompt, /By User Action/);
      assert.match(prompt, /do not claim unattended/i);
      assert.match(prompt, /explicit approval/);
      assert.match(prompt, /ChatGPT Plugins/);
      assert.match(prompt, /select.{0,30}Refresh|Refresh.{0,40}connection/i);
      assert.match(prompt, /do not re-register|never re-register|without re-registering/i);
      assert.match(prompt, /ssh-preflight --local-only --check-split-routing/);
      assert.match(prompt, /~\/\.ssh\/config/);
      assert.match(prompt, /Multi-account ChatGPT \/ Multi-Dot \/ Multi-Browser sharing/i);
      assert.match(prompt, /one active tunnel_id/i);
      assert.match(await page.locator('#officialMultiAccountNote').textContent(), /OpenAI Organization/i);
      await openDetails(page, '.maintenance-handoff');
      await page.locator('#copyOfficialMaintenancePrompt').click();
      await page.waitForFunction(() => __deviceMock.clipboard.length === 1);
      assert.equal(await page.evaluate(() => __deviceMock.clipboard[0]), prompt);
      assert.equal(await page.locator('#officialMaintenanceFeedback').textContent(), 'Maintenance prompt copied.');
      assert.deepEqual(await page.evaluate(() => __deviceMock.officialCalls), []);
      assert.deepEqual(await page.evaluate(() => __deviceMock.schedulerCalls), []);
      assert.deepEqual(fixture.errors, []);
      pass('official tunnel maintenance prompt is copyable without device or scheduler effects');
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', officialState: { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured',
      client: 'stopped', tunnel: 'unreachable', paused: false, chatAuthorization: 'not-observed' } });
    const { page } = fixture;
    try {
      await page.waitForFunction(() => document.querySelector('#officialTunnel').textContent === 'Unreachable');
      await openDetails(page, '.official-runtime-controls');
      assert.equal(await page.locator('#officialRuntimeAutoRepair').isChecked(), false);
      assert.equal(await page.evaluate(() => __deviceMock.data.officialRuntimeAutoRepairV1), false);
      assert.equal(await page.evaluate(() => __deviceMock.officialControlCalls.length), 0);
      assert.equal(await page.locator('#officialRuntimeRepair').isDisabled(), false);
      assert.deepEqual(await page.evaluate(() => __deviceMock.schedulerCalls), []);
      pass('official runtime automatic repair is default-off and manual repair remains available');
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', officialAutoRepair: true,
      officialState: { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured', client: 'stopped', tunnel: 'unreachable', paused: false, chatAuthorization: 'not-observed' } });
    const { page } = fixture;
    try {
      await page.waitForFunction(() => __deviceMock.officialControlCalls.length === 1 && document.querySelector('#officialTunnel').textContent === 'Ready');
      const calls = await page.evaluate(() => __deviceMock.officialControlCalls);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].request.action, 'official-runtime-repair');
      assert.equal(calls[0].host, 'com.agentcontinue.device_control');
      await openDetails(page, '.official-runtime-controls');
      assert.equal(await page.locator('#operationDialog').evaluate(element => element.open), false);
      const statusReads = await page.evaluate(() => __deviceMock.officialCalls.length);
      await page.evaluate(() => globalThis.dispatchEvent(new Event('focus')));
      await page.waitForFunction(count => __deviceMock.officialCalls.length > count, statusReads);
      assert.equal(await page.evaluate(() => __deviceMock.officialControlCalls.length), 1);
      assert.deepEqual(await page.evaluate(() => __deviceMock.schedulerCalls), []);
      assert.deepEqual(fixture.errors, []);
      pass('opt-in official repair runs once without confirmation and stops after readiness');
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', officialAutoRepair: true, officialControlMode: 'not-executed',
      officialState: { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured', client: 'stopped', tunnel: 'unreachable', paused: false, chatAuthorization: 'not-observed' } });
    const { page } = fixture;
    try {
      await page.waitForFunction(() => __deviceMock.officialControlCalls.length === 1);
      await openDetails(page, '.official-runtime-controls');
      assert.equal(await page.locator('#officialRuntimeFeedback').textContent(), 'Not executed; no readiness or chat access is established.');
      const statusReads = await page.evaluate(() => __deviceMock.officialCalls.length);
      await page.evaluate(() => globalThis.dispatchEvent(new Event('focus')));
      await page.waitForFunction(count => __deviceMock.officialCalls.length > count, statusReads);
      assert.equal(await page.evaluate(() => __deviceMock.officialControlCalls.length), 1);
      assert.deepEqual(fixture.errors, []);
      pass('official automatic repair enforces its cooldown after a non-executed receipt');
    } finally { await fixture.context.close(); }
  }
  for (const [name, officialState] of [
    ['paused', { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured', client: 'stopped', tunnel: 'unreachable', paused: true, chatAuthorization: 'not-observed' }],
    ['missing-configuration', { mcp: 'configured', configuration: 'missing', client: 'stopped', tunnel: 'not-configured', paused: false, chatAuthorization: 'not-observed' }],
  ]) {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', officialAutoRepair: true, officialState });
    const { page } = fixture;
    try {
      await page.waitForFunction(() => __deviceMock.officialCalls.length === 1);
      await openDetails(page, '.official-runtime-controls');
      assert.equal(await page.locator('#officialRuntimeRepair').isDisabled(), true);
      assert.equal(await page.evaluate(() => __deviceMock.officialControlCalls.length), 0);
      assert.deepEqual(fixture.errors, []);
      await fixture.context.close();
    } catch (error) { await fixture.context.close(); throw error; }
    pass(`official automatic repair never runs when ${name}`);
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', officialAutoRepair: true,
      officialState: { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured', client: 'ambiguous', tunnel: 'unreachable', paused: false, chatAuthorization: 'not-observed' } });
    const { page } = fixture;
    try {
      await page.waitForFunction(() => __deviceMock.officialCalls.length === 1);
      await openDetails(page, '.official-runtime-controls');
      assert.equal(await page.locator('#officialClient').textContent(), 'Multiple instances');
      assert.equal(await page.locator('#officialRuntimeAdopt').isDisabled(), true);
      assert.equal(await page.locator('#officialRuntimeRepair').isDisabled(), true);
      assert.equal(await page.locator('#officialRuntimeRevoke').isDisabled(), false);
      assert.equal(await page.evaluate(() => __deviceMock.officialControlCalls.length), 0);
      assert.deepEqual(fixture.errors, []);
      pass('ambiguous official clients block adoption and repair while revocation remains available');
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en',
      startupState: { enabled: 'disabled', task: 'disabled', helper: 'valid', profile: 'bound', user: 'current' } });
    const { page } = fixture;
    try {
      await openDetails(page, '.startup-recovery');
      await page.locator('#checkOfficialStartup').click();
      await page.waitForFunction(() => __deviceMock.startupCalls.length === 1 && document.querySelector('#startupEnabled').textContent === 'Disabled');
      await page.locator('#officialStartupEnable').click();
      assert.equal(await page.locator('#operationDialog').evaluate(element => element.open), true);
      assert.match(await page.locator('#dialog-risk').textContent(), /current user.*logon.*limited|current-user.*logon/i);
      assert.equal(await page.evaluate(() => __deviceMock.startupControlCalls.length), 0);
      await page.locator('#confirmOperation').click();
      await page.waitForFunction(() => __deviceMock.startupControlCalls.length === 1 && document.querySelector('#startupEnabled').textContent === 'Enabled');
      assert.equal(await page.evaluate(() => __deviceMock.startupControlCalls[0].request.action), 'official-startup-enable');
      await page.locator('#officialStartupDisable').click();
      await page.locator('#confirmOperation').click();
      await page.waitForFunction(() => __deviceMock.startupControlCalls.length === 2 && document.querySelector('#startupEnabled').textContent === 'Disabled');
      assert.equal(await page.evaluate(() => __deviceMock.startupControlCalls[1].request.action), 'official-startup-disable');
      assert.deepEqual(await page.evaluate(() => __deviceMock.schedulerCalls), []);
      assert.deepEqual(fixture.errors, []);
      pass('startup recovery is explicit, confirmed and keeps scheduling separate');
    } finally { await fixture.context.close(); }
  }
  for (const [startupStatusMode, observedHosts] of [
    ['ready', ['com.agentcontinue.device_control']],
    ['primary-absent', ['com.agentcontinue.device_control', 'com.agentcontinue.device_wake']],
  ]) {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', query: '?mode=browser-managed',
      account: 'current', startupStatusMode,
      startupState: { enabled: 'disabled', task: 'disabled', helper: 'valid', profile: 'bound', user: 'current' } });
    const { page } = fixture;
    try {
      await openDetails(page, '.startup-recovery');
      await page.locator('#checkOfficialStartup').click();
      await page.waitForFunction(() => !document.querySelector('#officialStartupEnable').disabled);
      assert.deepEqual(await page.evaluate(() => __deviceMock.startupCalls.map(item => item.host)), observedHosts);
      await page.locator('#officialStartupEnable').click();
      assert.equal(await page.evaluate(() => __deviceMock.startupControlCalls.length), 0);
      await page.locator('#confirmOperation').click();
      await page.waitForFunction(() => document.querySelector('#startupEnabled').textContent === 'Enabled');
      assert.deepEqual(await page.evaluate(() => __deviceMock.startupControlCalls.map(item => item.host)),
        [observedHosts.at(-1)]);
      assert.deepEqual(fixture.errors, []);
      pass(`browser-managed startup uses the exact readback host for one confirmed mutation (${startupStatusMode})`);
    } finally { await fixture.context.close(); }
  }
  for (const [initialMode, failedMode, sendHost, initialReads] of [
    ['primary-absent', 'wake-exited', 'com.agentcontinue.device_wake',
      ['com.agentcontinue.device_control', 'com.agentcontinue.device_wake']],
    ['ready', 'primary-absent', 'com.agentcontinue.device_control', ['com.agentcontinue.device_control']],
  ]) {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', query: '?mode=browser-managed', account: 'current',
      startupStatusMode: initialMode, startupControlMode: 'unknown',
      startupState: { enabled: 'disabled', task: 'disabled', helper: 'valid', profile: 'bound', user: 'current' } });
    const { page } = fixture;
    try {
      const check = page.locator('#checkOfficialStartup'), disable = page.locator('#officialStartupDisable');
      await openDetails(page, '.startup-recovery');
      await check.click();
      await page.waitForFunction(() => !document.querySelector('#officialStartupEnable').disabled);
      await page.locator('#officialStartupEnable').click();
      await page.locator('#confirmOperation').click();
      await page.waitForFunction(() => /unknown/i.test(document.querySelector('#startupFeedback').textContent));
      await page.evaluate(mode => { __deviceMock.startupStatusMode = mode; }, failedMode);
      await check.click();
      await page.waitForFunction(count => __deviceMock.startupCalls.length === count &&
        !document.querySelector('#checkOfficialStartup').disabled, initialReads.length + 1);
      assert.equal(await disable.isDisabled(), true);
      assert.deepEqual(await page.evaluate(() => __deviceMock.startupCalls.map(item => item.host)), [...initialReads, sendHost]);
      await page.evaluate(() => { __deviceMock.startupStatusMode = 'ready'; });
      await check.click();
      await page.waitForFunction(() => !document.querySelector('#officialStartupDisable').disabled);
      assert.deepEqual(await page.evaluate(() => __deviceMock.startupControlCalls.map(item => item.host)),
        [sendHost]);
      assert.deepEqual(await page.evaluate(() => __deviceMock.startupCalls.map(item => item.host)),
        [...initialReads, sendHost, sendHost]);
      assert.deepEqual(fixture.errors, []);
      pass(`unresolved startup stays on its original bridge when discovery would change (${initialMode})`);
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', query: '?mode=browser-managed', account: 'current',
      officialState: { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured',
        client: 'running', tunnel: 'ready', paused: false, chatAuthorization: 'not-observed' } });
    const { page } = fixture;
    try {
      await page.waitForFunction(() => document.querySelector('#officialTunnel').textContent === 'Ready');
      await page.evaluate(() => { __deviceMock.fixedOfficialUnavailable = true; });
      await openDetails(page, '.startup-recovery');
      const check = page.locator('#checkOfficialStartup'), enable = page.locator('#officialStartupEnable');
      await check.click();
      await page.waitForFunction(() => __deviceMock.officialCalls.some(item => item.host === 'com.agentcontinue.device_control') &&
        !document.querySelector('#checkOfficialStartup').disabled);
      assert.equal(await enable.isDisabled(), true);
      await page.evaluate(() => { __deviceMock.fixedOfficialUnavailable = false; });
      await check.click();
      await page.waitForFunction(() => !document.querySelector('#officialStartupEnable').disabled);
      assert.deepEqual(await page.evaluate(() => __deviceMock.startupCalls.map(item => item.host)),
        ['com.agentcontinue.device_control', 'com.agentcontinue.device_control']);
      assert.equal(await page.evaluate(() => __deviceMock.startupControlCalls.length), 0);
      assert.deepEqual(fixture.errors, []);
      pass('first startup enable needs fresh tunnel prerequisites on the selected bridge');
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', query: '?mode=browser-managed', account: 'current',
      startupStatusMode: 'primary-absent', startupControlMode: 'transport',
      startupState: { enabled: 'disabled', task: 'disabled', helper: 'valid', profile: 'bound', user: 'current' } });
    const { page } = fixture;
    try {
      await openDetails(page, '.startup-recovery');
      await page.locator('#checkOfficialStartup').click();
      await page.waitForFunction(() => !document.querySelector('#officialStartupEnable').disabled);
      await page.locator('#officialStartupEnable').click();
      await page.locator('#confirmOperation').click();
      await page.waitForFunction(() => /unknown/i.test(document.querySelector('#startupFeedback').textContent));
      const original = await page.evaluate(async () =>
        (await chrome.storage.local.get(['officialStartupOperationV1'])).officialStartupOperationV1);
      assert.equal(original.host, 'com.agentcontinue.device_wake');
      assert.equal(original.status, 'unknown');
      assert.equal(original.replyObserved, false);
      await page.reload();
      await openDetails(page, '.startup-recovery');
      await page.evaluate(() => { __deviceMock.startupStatusMode = 'ready'; });
      await page.locator('#checkOfficialStartup').click();
      await page.waitForFunction(() => __deviceMock.startupCalls.length === 1 &&
        !document.querySelector('#checkOfficialStartup').disabled);
      assert.equal(await page.locator('#officialStartupEnable').isDisabled(), true);
      assert.deepEqual(await page.evaluate(() => __deviceMock.startupCalls.map(item => item.host)),
        ['com.agentcontinue.device_wake']);
      assert.equal(await page.evaluate(() => __deviceMock.startupControlCalls.length), 0);
      assert.deepEqual(await page.evaluate(async () =>
        (await chrome.storage.local.get(['officialStartupOperationV1'])).officialStartupOperationV1), original);
      assert.deepEqual(fixture.errors, []);
      pass('reopened Devices retains the unknown startup request and only probes the original bridge');
    } finally { await fixture.context.close(); }
  }
  for (const [nativeStatus, savedStartup, entry, expectedFeedback] of [
    ['settled', 'enabled', 'not-observed', /previous operation receipt.*not sent again/i],
    ['not-executed', 'not-configured', 'not-observed', /previous operation receipt.*not sent again/i],
    ['unknown', 'disabled', 'not-observed', /confirmed sign-in recovery is disabled.*remains unconfirmed/i],
    ['unknown', 'disabled', 'ready', /confirmed sign-in recovery is disabled.*remains unconfirmed/i],
  ]) {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', query: '?mode=browser-managed', account: 'current',
      startupStatusMode: 'primary-absent', startupControlMode: 'transport',
      startupState: { enabled: 'disabled', task: 'disabled', helper: 'valid', profile: 'bound', user: 'current' } });
    const { page } = fixture;
    try {
      await openDetails(page, '.startup-recovery');
      await page.locator('#checkOfficialStartup').click();
      await page.waitForFunction(() => !document.querySelector('#officialStartupEnable').disabled);
      await page.locator('#officialStartupEnable').click();
      await page.locator('#confirmOperation').click();
      await page.waitForFunction(() => /unknown/i.test(document.querySelector('#startupFeedback').textContent));
      const original = await page.evaluate(async () =>
        (await chrome.storage.local.get(['officialStartupOperationV1'])).officialStartupOperationV1);
      await page.reload();
      await openDetails(page, '.startup-recovery');
      await page.evaluate(({ id, action, savedStartup, nativeStatus, entry }) => {
        __deviceMock.startupStatusMode = 'ready';
        Object.assign(__deviceMock.startupState, savedStartup === 'not-configured'
          ? { enabled: savedStartup, task: 'not-observed', entry, mechanism: 'none',
              helper: 'not-observed', profile: 'not-observed', user: 'not-observed' }
          : { enabled: savedStartup, task: 'ready', entry, mechanism: entry === 'ready' ? 'conflict' : 'task-scheduler' });
        if (savedStartup === 'not-configured') __deviceMock.officialState = {
          mcp: 'configured', mcpHealth: 'ready', configuration: 'configured',
          client: 'running', tunnel: 'ready', paused: false, chatAuthorization: 'not-observed',
        };
        __deviceMock.startupOperationResult = { id, action, status: nativeStatus };
      }, { ...original, savedStartup, nativeStatus, entry });
      await page.locator('#checkOfficialStartup').click();
      await page.waitForFunction(id => !document.querySelector(id).disabled,
        nativeStatus === 'not-executed' ? '#officialStartupEnable' : '#officialStartupDisable');
      assert.equal(await page.evaluate(() => __deviceMock.startupControlCalls.length), 0);
      assert.deepEqual(await page.evaluate(() => __deviceMock.startupOperationCalls),
        [{ host: 'com.agentcontinue.device_wake', request: {
          version: 1, id: original.id, action: 'official-startup-operation-status', startupAction: 'enable',
        } }]);
      assert.deepEqual(await page.evaluate(() => __deviceMock.startupCalls.map(x => x.host)), ['com.agentcontinue.device_wake']);
      assert.match(await page.locator('#startupFeedback').textContent(), expectedFeedback);
      if (nativeStatus === 'unknown') {
        await page.evaluate(() => { __deviceMock.startupControlMode = 'settled'; });
        await page.locator('#officialStartupDisable').click();
        assert.equal(await page.evaluate(() => __deviceMock.startupControlCalls.length), 0);
        await page.locator('#confirmOperation').click();
        await page.waitForFunction(() => document.querySelector('#startupMechanism').textContent === 'None');
        const [cleanup] = await page.evaluate(() => __deviceMock.startupControlCalls);
        assert.equal(cleanup.host, 'com.agentcontinue.device_wake');
        assert.equal(cleanup.request.action, 'official-startup-disable');
        assert.notEqual(cleanup.request.id, original.id);
      }
      assert.deepEqual(fixture.errors, []);
      pass(`reopened Devices reconciles the original bridge without replay (${nativeStatus}, ${entry})`);
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', startupControlMode: 'unknown',
      startupState: { enabled: 'disabled', task: 'disabled', helper: 'valid', profile: 'bound', user: 'current' } });
    const { page, context } = fixture;
    const peer = await context.newPage();
    peer.on('pageerror', error => fixture.errors.push(error.message));
    try {
      await peer.goto(page.url());
      for (const tab of [page, peer]) {
        await openDetails(tab, '.startup-recovery');
        await tab.locator('#checkOfficialStartup').click();
        await tab.waitForFunction(() => !document.querySelector('#officialStartupEnable').disabled);
        await tab.evaluate(() => { __deviceMock.holdStartupControl = true; });
        await tab.locator('#officialStartupEnable').click();
      }
      await Promise.all([page, peer].map(tab => tab.locator('#confirmOperation').click()));
      const counts = await Promise.all([page, peer].map(async tab => {
        await tab.waitForFunction(() => __deviceMock.startupControlCalls.length === 1 ||
          /unknown|unavailable or changed/i.test(document.querySelector('#startupFeedback').textContent));
        return tab.evaluate(() => __deviceMock.startupControlCalls.length);
      }));
      assert.deepEqual(counts.sort(), [0, 1]);
      assert.deepEqual(fixture.errors, []);
      pass('two Devices tabs sharing a fresh observation dispatch only one startup change');
    } finally { await fixture.context.close(); }
  }
  for (const [action, button] of [['enable', 'officialStartupEnable'], ['disable', 'officialStartupDisable']]) {
    const fixture = await createPage({ granted: true, uiLanguage: 'en',
      startupState: { enabled: 'disabled', task: 'ready', helper: 'valid', profile: 'bound', user: 'current' } });
    const { page } = fixture;
    try {
      await openDetails(page, '.startup-recovery');
      await page.locator('#checkOfficialStartup').click();
      await page.waitForFunction(() => __deviceMock.startupCalls.length === 1);
      assert.equal(await page.locator('#officialStartupEnable').isDisabled(), false);
      assert.equal(await page.locator('#officialStartupDisable').isDisabled(), false);
      await page.locator('#' + button).click();
      await page.locator('#confirmOperation').click();
      await page.waitForFunction(() => __deviceMock.startupControlCalls.length === 1);
      assert.equal(await page.evaluate(() => __deviceMock.startupControlCalls[0].request.action), 'official-startup-' + action);
      assert.deepEqual(await page.evaluate(() => __deviceMock.schedulerCalls), []);
      assert.deepEqual(fixture.errors, []);
      pass(`partial startup transition permits explicit ${action} recovery`);
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en',
      startupState: { enabled: 'disabled', task: 'ready', helper: 'valid', profile: 'unknown', user: 'current' } });
    const { page } = fixture;
    try {
      await openDetails(page, '.startup-recovery');
      await page.locator('#checkOfficialStartup').click();
      await page.waitForFunction(() => __deviceMock.startupCalls.length === 1 &&
        document.querySelector('#startupProfile').textContent === 'Unknown');
      const enable = page.locator('#officialStartupEnable');
      assert.equal(await enable.isDisabled(), true);
      await enable.evaluate(button => button.click());
      assert.equal(await page.locator('#operationDialog').evaluate(dialog => dialog.open), false);
      assert.equal(await page.evaluate(() => __deviceMock.startupControlCalls.length), 0);
      await page.locator('#officialStartupDisable').click();
      assert.equal(await page.evaluate(() => __deviceMock.startupControlCalls.length), 0);
      await page.locator('#confirmOperation').click();
      await page.waitForFunction(() => __deviceMock.startupControlCalls.length === 1);
      assert.equal(await page.evaluate(() => __deviceMock.startupControlCalls[0].request.action), 'official-startup-disable');
      assert.deepEqual(await page.evaluate(() => __deviceMock.schedulerCalls), []);
      assert.deepEqual(fixture.errors, []);
      pass('unknown startup binding blocks enable while explicit disable remains available');
    } finally { await fixture.context.close(); }
  }
  for (const [uiLanguage, helper, helperLabel, readyLabel, validLabel, explanation, nextStep] of [
    ['en', 'invalid', 'Invalid', 'Ready', 'Valid', /does not mean the current tunnel is disconnected/i,
      /trusted Agent Continue release.*Check sign-in recovery/i],
    ['zh_CN', 'missing', '缺失', '就绪', '有效', /不表示当前隧道已断开/,
      /可信的 Agent Continue 发布包.*检查登录恢复/],
  ]) {
    const fixture = await createPage({ granted: true, uiLanguage, officialAutoRepair: true,
      officialState: { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured', client: 'running',
        tunnel: 'ready', paused: false, chatAuthorization: 'not-observed' },
      startupState: { enabled: 'enabled', task: 'ready', helper, profile: 'bound', user: 'current' } });
    const { page } = fixture;
    try {
      await page.waitForFunction(label => document.querySelector('#officialTunnel').textContent === label, readyLabel);
      await openDetails(page, '.startup-recovery');
      await page.locator('#checkOfficialStartup').click();
      await page.waitForFunction(label => document.querySelector('#startupHelper').textContent === label, helperLabel);
      const feedback = page.locator('#startupFeedback');
      assert.match(await feedback.innerText(), explanation);
      assert.match(await feedback.innerText(), nextStep);
      assert.equal(await page.locator('#officialTunnel').textContent(), readyLabel);
      assert.equal(await page.locator('#officialStartupEnable').isDisabled(), true);
      assert.equal(await page.locator('#officialStartupDisable').isEnabled(), true);
      if (uiLanguage === 'en') {
        await page.evaluate(() => { __deviceMock.startupStatusMode = 'transport'; });
        await page.locator('#checkOfficialStartup').click();
        await page.waitForFunction(() => /last successful state/i.test(document.querySelector('#startupFeedback').textContent));
        assert.doesNotMatch(await feedback.innerText(), explanation);
      }
      await page.evaluate(() => { __deviceMock.startupStatusMode = 'ready'; __deviceMock.startupState.helper = 'valid'; });
      await page.locator('#checkOfficialStartup').click();
      await page.waitForFunction(label => document.querySelector('#startupHelper').textContent === label, validLabel);
      assert.doesNotMatch(await feedback.innerText(), explanation);
      assert.deepEqual(await page.evaluate(() => [__deviceMock.startupControlCalls, __deviceMock.officialControlCalls,
        __deviceMock.schedulerCalls]), [[], [], []]);
      assert.deepEqual(fixture.errors, []);
      pass(`unavailable sign-in helper has a distinct read-only next step (${uiLanguage})`);
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', startupControlMode: 'startup-fallback',
      startupState: { enabled: 'disabled', task: 'not-observed', entry: 'ready', mechanism: 'startup-folder',
        helper: 'valid', profile: 'bound', user: 'current' } });
    const { page } = fixture;
    try {
      await openDetails(page, '.startup-recovery');
      await page.locator('#checkOfficialStartup').click();
      await page.waitForFunction(() => __deviceMock.startupCalls.length === 1 &&
        document.querySelector('#startupMechanism').textContent === 'Startup folder');
      assert.equal(await page.locator('#startupEntry').textContent(), 'Ready');
      assert.equal(await page.locator('#officialStartupEnable').isDisabled(), false);
      await page.locator('#officialStartupEnable').click();
      assert.match(await page.locator('#dialog-risk').textContent(), /Startup folder/i);
      await page.locator('#confirmOperation').click();
      await page.waitForFunction(() => __deviceMock.startupControlCalls.length === 1 &&
        document.querySelector('#startupEnabled').textContent === 'Enabled');
      assert.equal(await page.evaluate(() => __deviceMock.startupState.mechanism), 'startup-folder');
      await page.locator('#officialStartupDisable').click();
      await page.locator('#confirmOperation').click();
      await page.waitForFunction(() => __deviceMock.startupControlCalls.length === 2 &&
        document.querySelector('#startupMechanism').textContent === 'None');
      assert.deepEqual(fixture.errors, []);
      pass('startup folder fallback is visible, confirmed and separately disabled');
    } finally { await fixture.context.close(); }
  }
  for (const [name, startupState] of [
    ['conflict', { enabled: 'disabled', task: 'conflict', helper: 'valid', profile: 'bound', user: 'current' }],
    ['wrong-user', { enabled: 'disabled', task: 'disabled', helper: 'valid', profile: 'bound', user: 'mismatch' }],
    ['revoked', { enabled: 'disabled', task: 'disabled', helper: 'valid', profile: 'revoked', user: 'current' }],
  ]) {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', startupState });
    const { page } = fixture;
    try {
      await openDetails(page, '.startup-recovery');
      await page.locator('#checkOfficialStartup').click();
      await page.waitForFunction(() => __deviceMock.startupCalls.length === 1);
      assert.equal(await page.locator('#officialStartupEnable').isDisabled(), true);
      assert.equal(await page.evaluate(() => __deviceMock.startupControlCalls.length), 0);
      assert.deepEqual(fixture.errors, []);
      pass(`startup recovery fails closed when ${name}`);
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', startupControlMode: 'unknown',
      startupState: { enabled: 'disabled', task: 'disabled', helper: 'valid', profile: 'bound', user: 'current' } });
    const { page } = fixture;
    try {
      const check = page.locator('#checkOfficialStartup'), disable = page.locator('#officialStartupDisable');
      await openDetails(page, '.startup-recovery');
      await check.click();
      await page.waitForFunction(() => !document.querySelector('#officialStartupEnable').disabled);
      await page.locator('#officialStartupEnable').click();
      await page.locator('#confirmOperation').click();
      await page.waitForFunction(() => __deviceMock.startupControlCalls.length === 1 &&
        /unknown/i.test(document.querySelector('#startupFeedback').textContent));
      assert.equal(await disable.isDisabled(), true);
      await check.click();
      await page.waitForFunction(() => !document.querySelector('#officialStartupDisable').disabled);
      assert.match(await page.locator('#startupFeedback').textContent(), /verified the current configuration.*remains unconfirmed/i);
      assert.equal(await page.evaluate(() => __deviceMock.startupControlCalls.length), 1);
      assert.deepEqual(fixture.errors, []);
      pass('verified readback unlocks a replied unknown startup operation without replay');
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', startupControlMode: 'unknown',
      query: '?mode=browser-managed', account: 'current',
      startupState: { enabled: 'disabled', task: 'disabled', helper: 'valid', profile: 'bound', user: 'current' } });
    const { page } = fixture;
    try {
      const check = page.locator('#checkOfficialStartup'), enable = page.locator('#officialStartupEnable');
      await openDetails(page, '.startup-recovery');
      await check.click();
      await page.waitForFunction(() => !document.querySelector('#officialStartupEnable').disabled);
      await page.evaluate(() => { __deviceMock.holdStartupControl = true; });
      await enable.click();
      await page.locator('#confirmOperation').click();
      await page.waitForFunction(() => typeof __deviceMock.releaseStartupControl === 'function');
      await page.locator('#account-administrator').check();
      await page.locator('#account-current').check();
      await check.click();
      await page.waitForFunction(() => document.querySelector('#startupEnabled').textContent === 'Disabled');
      assert.equal(await enable.isDisabled(), true);
      await page.evaluate(() => { __deviceMock.releaseStartupControl(); });
      await page.waitForFunction(() => __deviceMock.startupState.enabled === 'enabled');
      await check.click();
      await page.waitForFunction(() => !document.querySelector('#officialStartupDisable').disabled);
      assert.equal(await page.evaluate(() => __deviceMock.startupControlCalls.length), 1);
      assert.deepEqual(fixture.errors, []);
      pass('switching accounts preserves an in-flight startup lock until the matching reply and readback');
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', startupControlMode: 'transport',
      startupState: { enabled: 'disabled', task: 'disabled', helper: 'valid', profile: 'bound', user: 'current' } });
    const { page } = fixture;
    try {
      await openDetails(page, '.startup-recovery');
      await page.locator('#checkOfficialStartup').click();
      await page.waitForFunction(() => __deviceMock.startupCalls.length === 1);
      await page.locator('#officialStartupEnable').click();
      await page.locator('#confirmOperation').click();
      await page.waitForFunction(() => __deviceMock.startupControlCalls.length === 1 &&
        /unavailable|failed|unknown/i.test(document.querySelector('#startupFeedback').textContent));
      assert.match(await page.locator('#startupFeedback').textContent(), /unavailable|failed|unknown/i);
      await page.evaluate(() => {
        Object.assign(__deviceMock.startupState, { enabled: 'enabled', task: 'ready', entry: 'not-observed',
          mechanism: 'task-scheduler' });
      });
      await page.locator('#checkOfficialStartup').click();
      await page.waitForFunction(() => __deviceMock.startupCalls.length === 2 &&
        document.querySelector('#startupEnabled').textContent === 'Enabled');
      assert.equal(await page.locator('#officialStartupDisable').isDisabled(), true);
      assert.equal(await page.evaluate(() => __deviceMock.startupControlCalls.length), 1);
      assert.doesNotMatch(await page.locator('body').innerText(), /C:\\private/);
      assert.deepEqual(fixture.errors, []);
      pass('startup transport failure stays bounded and does not expose private details');
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', officialState: { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured',
      client: 'running', tunnel: 'ready', paused: null, chatAuthorization: 'not-observed' } });
    const { page } = fixture;
    try {
      await page.waitForFunction(() => document.querySelector('#officialTunnel').textContent === 'Ready');
      await openDetails(page, '.official-runtime-controls');
      await page.locator('#officialRuntimeAdopt').click();
      assert.equal(await page.locator('#operationDialog').evaluate(element => element.open), true);
      assert.match(await page.locator('#dialog-risk').textContent(), /existing official profile.*does not create.*tunnel/i);
      assert.equal(await page.evaluate(() => __deviceMock.officialControlCalls.length), 0);
      await page.locator('#confirmOperation').click();
      await page.waitForFunction(() => __deviceMock.officialControlCalls.length === 1 && document.querySelector('#officialPause').textContent === 'Not paused');
      assert.equal(await page.evaluate(() => __deviceMock.officialControlCalls[0].request.action), 'official-runtime-adopt');
      await page.locator('#officialRuntimeRevoke').click();
      assert.equal(await page.locator('#operationDialog').evaluate(element => element.open), true);
      assert.match(await page.locator('#dialog-risk').textContent(), /denies future device access.*does not pause.*scheduling/i);
      assert.match(await page.locator('#dialog-risk').textContent(), /stops? the active tunnel.*interrupts? Dot/i);
      assert.equal(await page.evaluate(() => __deviceMock.officialControlCalls.length), 1);
      await page.locator('#confirmOperation').click();
      await page.waitForFunction(() => __deviceMock.officialControlCalls.length === 2 && document.querySelector('#officialPause').textContent === 'Paused');
      assert.equal(await page.evaluate(() => __deviceMock.officialControlCalls[1].request.action), 'official-runtime-revoke');
      assert.equal(await page.locator('#officialRuntimeRepair').isDisabled(), true);
      assert.equal(await page.locator('#officialRuntimeAdopt').isDisabled(), false);
      assert.deepEqual(await page.evaluate(() => __deviceMock.schedulerCalls), []);
      assert.deepEqual(fixture.errors, []);
      pass('official adoption and revocation require separate confirmation and only adoption can resume access');
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', officialState: { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured',
      client: 'stopped', tunnel: 'unreachable', paused: false, chatAuthorization: 'not-observed' } });
    const { page } = fixture;
    try {
      await page.waitForFunction(() => document.querySelector('#officialTunnel').textContent === 'Unreachable');
      await openDetails(page, '.official-runtime-controls');
      await page.locator('#officialRuntimeRepair').click();
      assert.equal(await page.evaluate(() => __deviceMock.officialControlCalls.length), 0);
      await page.locator('#confirmOperation').click();
      await page.waitForFunction(() => __deviceMock.officialControlCalls.length === 1 && document.querySelector('#officialTunnel').textContent === 'Ready');
      assert.equal(await page.evaluate(() => __deviceMock.officialControlCalls[0].request.action), 'official-runtime-repair');
      assert.deepEqual(fixture.errors, []);
      pass('manual official repair requires confirmation and reports only the bounded returned state');
    } finally { await fixture.context.close(); }
  }
  for (const [name, fields, label, pauseLabel, uiLanguage = 'en'] of [
    ['pause is unknown', { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured', tunnel: 'unreachable', paused: null }, 'Unreachable', 'Unknown'],
    ['saved binding is invalid', { mcp: 'invalid', mcpHealth: 'not-configured', configuration: 'invalid', tunnel: 'unknown', paused: false }, 'Unknown', 'Not paused'],
    ['saved binding is unreadable', { mcp: 'invalid', mcpHealth: 'not-configured', configuration: 'invalid', tunnel: 'unknown', paused: null }, '未知', '未知', 'zh_CN'],
  ]) {
    const fixture = await createPage({ granted: true, uiLanguage, clock: true, officialAutoRepair: true,
      officialState: { ...fields, client: 'stopped', chatAuthorization: 'not-observed' } });
    const { page } = fixture;
    try {
      const waitForRead = reads => page.waitForFunction(({ reads, label }) =>
        __deviceMock.officialCalls.length > reads && document.querySelector('#officialTunnel').textContent === label &&
        document.querySelector('#officialRuntimeAutoRepair').checked && !document.querySelector('#checkOfficialTunnelStatus').disabled,
      { reads, label });
      await waitForRead(0);
      assert.equal(await page.locator('#officialPause').textContent(), pauseLabel);
      const reads = await page.evaluate(() => __deviceMock.officialCalls.length);
      assert.equal(await page.locator('#officialRuntimeRepair').isDisabled(), true);
      assert.deepEqual(await page.evaluate(() => __deviceMock.officialControlCalls), []);
      await page.clock.setSystemTime(await page.evaluate(() => Date.now()) + 61_000);
      await page.evaluate(() => globalThis.dispatchEvent(new Event('focus')));
      await waitForRead(reads);
      assert.deepEqual(await page.evaluate(() => __deviceMock.officialControlCalls), []);
      assert.deepEqual(await page.evaluate(() => __deviceMock.schedulerCalls), []);
      assert.deepEqual(fixture.errors, []);
      pass(`official auto-repair stays read-only on open and focus when ${name}`);
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', officialAutoRepair: true, officialControlMode: 'unknown',
      officialState: { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured', client: 'stopped', tunnel: 'unreachable', paused: false, chatAuthorization: 'not-observed' } });
    const { page } = fixture;
    try {
      await page.waitForFunction(() => __deviceMock.officialControlCalls.length === 1);
      await openDetails(page, '.official-runtime-controls');
      assert.match(await page.locator('#officialRuntimeFeedback').textContent(), /outcome is unknown.*no automatic retry/i);
      assert.equal(await page.locator('#officialRuntimeRepair').isDisabled(), true);
      assert.equal(await page.locator('#officialRuntimeAdopt').isDisabled(), false);
      assert.equal(await page.locator('#officialRuntimeRevoke').isDisabled(), false);
      const statusReads = await page.evaluate(() => __deviceMock.officialCalls.length);
      await page.evaluate(() => globalThis.dispatchEvent(new Event('focus')));
      await page.waitForFunction(count => __deviceMock.officialCalls.length > count, statusReads);
      assert.equal(await page.evaluate(() => __deviceMock.officialControlCalls.length), 1);
      assert.deepEqual(fixture.errors, []);
      pass('unknown official repair blocks replay while explicit adoption and revocation remain available');
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', officialAutoRepair: true, officialControlMode: 'unknown',
      officialState: { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured', client: 'stopped', tunnel: 'unreachable', paused: false, chatAuthorization: 'not-observed' } });
    const { page } = fixture;
    try {
      await page.waitForFunction(() => __deviceMock.officialControlCalls.length === 1);
      await page.waitForFunction(() => __deviceMock.data.officialRuntimeRepairBlockedV1?.status === 'unknown', null, { timeout: 5000 });
      await openDetails(page, '.official-runtime-controls');
      await page.reload();
      await page.waitForFunction(() => __deviceMock.officialCalls.length === 1 && document.querySelector('#officialTunnel').textContent === 'Unreachable');
      await openDetails(page, '.official-runtime-controls');
      assert.equal(await page.locator('#officialRuntimeRepair').isDisabled(), true);
      assert.equal(await page.locator('#officialRuntimeAdopt').isDisabled(), false);
      assert.equal(await page.locator('#officialRuntimeRevoke').isDisabled(), false);
      assert.match(await page.locator('#officialRuntimeFeedback').textContent(), /outcome is unknown.*no automatic retry/i);
      assert.equal(await page.evaluate(() => __deviceMock.officialControlCalls.length), 0);
      assert.deepEqual(fixture.errors, []);
      pass('unknown official repair remains blocked after reload without another native request');
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', officialAutoRepair: true,
      officialBlockedOperation: { id: 'malformed-block', action: 'repair', status: 'unknown', extra: true },
      officialState: { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured', client: 'stopped', tunnel: 'unreachable', paused: false, chatAuthorization: 'not-observed' } });
    const { page } = fixture;
    try {
      await page.waitForFunction(() => __deviceMock.officialCalls.length === 1);
      await openDetails(page, '.official-runtime-controls');
      assert.equal(await page.locator('#officialRuntimeRepair').isDisabled(), true);
      assert.match(await page.locator('#officialRuntimeFeedback').textContent(), /safety record could not be read.*repair remains disabled/i);
      assert.equal(await page.evaluate(() => __deviceMock.officialControlCalls.length), 0);
      assert.deepEqual(fixture.errors, []);
      pass('malformed official repair safety records fail closed without automatic repair');
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', query: '?mode=browser-managed', account: 'current',
      officialState: { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured', client: 'stopped', tunnel: 'unreachable', paused: false, chatAuthorization: 'not-observed' } });
    const { page } = fixture;
    try {
      await page.waitForFunction(() => document.querySelector('#officialTunnel').textContent === 'Unreachable');
      await openDetails(page, '.official-runtime-controls');
      await page.evaluate(() => { __deviceMock.holdOfficialControl = true; });
      await page.locator('#officialRuntimeRepair').click();
      await page.locator('#confirmOperation').click();
      await page.waitForFunction(() => __deviceMock.officialControlCalls.length === 1);
      await page.locator('#account-administrator').check();
      await page.waitForFunction(() => document.querySelector('#officialTunnel').textContent === 'Not verified');
      assert.equal(await page.locator('#officialRuntimeRepair').isDisabled(), true);
      await page.evaluate(() => { __deviceMock.holdOfficialControl = false; __deviceMock.releaseOfficialControl(); });
      await page.waitForFunction(() => __deviceMock.officialControlCompletions.length === 1);
      assert.equal(await page.locator('#officialTunnel').textContent(), 'Not verified');
      assert.equal(await page.evaluate(() => __deviceMock.officialControlCalls[0].host), 'com.agentcontinue.device_wake');
      assert.deepEqual(await page.evaluate(() => __deviceMock.schedulerCalls), []);
      assert.deepEqual(fixture.errors, []);
      pass('account changes invalidate official controls and ignore late native results');
    } finally { await fixture.context.close(); }
  }
  for (const mode of ['transport', 'invalid', 'reject']) {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', officialControlMode: mode,
      officialState: { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured', client: 'stopped', tunnel: 'unreachable', paused: false, chatAuthorization: 'not-observed' } });
    const { page } = fixture;
    try {
      await page.waitForFunction(() => document.querySelector('#officialTunnel').textContent === 'Unreachable');
      await openDetails(page, '.official-runtime-controls');
      await page.locator('#officialRuntimeRepair').click();
      await page.locator('#confirmOperation').click();
      await page.waitForFunction(() => __deviceMock.officialControlCompletions.length === 1);
      assert.equal(await page.locator('#officialRuntimeRepair').isDisabled(), true);
      assert.doesNotMatch(await page.locator('body').innerText(), /C:\\private/);
      assert.deepEqual(fixture.errors, []);
      await fixture.context.close();
    } catch (error) { await fixture.context.close(); throw error; }
    pass(`official ${mode} control response fails closed without exposing transport details`);
  }
  {
    const fixture = await createPage({ granted: false, uiLanguage: 'en' });
    const { page } = fixture;
    try {
      await page.evaluate(() => {
        __deviceMock.diagnosticState = { installation: 'verified', configuration: 'configured',
          manager: 'stopped', tunnel: 'unreachable', paused: false, chatAuthorization: 'not-observed' };
        __deviceMock.grantPermission();
      });
      await page.waitForFunction(() => document.querySelector('#runtimeTunnel').textContent === 'Unreachable');
      await page.locator('[data-action="status"]').click();
      await page.waitForFunction(() => !document.querySelector('[data-action="status"]').disabled &&
        !document.querySelector('#repairSavedConnection').disabled);
      await page.locator('#repairSavedConnection').click();
      assert.equal(await page.locator('#operationDialog').evaluate(element => element.open), true);
      assert.equal(await page.evaluate(() => __deviceMock.calls.filter(call => call.request.action === 'repair-saved-connection').length), 0);
      await page.locator('#confirmOperation').click();
      await page.waitForFunction(() => __deviceMock.calls.some(call => call.request.action === 'repair-saved-connection') &&
        document.querySelector('#runtimeTunnel').textContent === 'Ready');
      const calls = await page.evaluate(() => __deviceMock.calls.map(call => call.request.action));
      assert.deepEqual(calls, ['status', 'repair-saved-connection']);
      assert.deepEqual(await page.evaluate(() => __deviceMock.schedulerCalls), []);
      assert.deepEqual(fixture.errors, []);
      pass('saved-connection repair requires diagnostics, a fresh unpaused status, and explicit confirmation');
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: false, uiLanguage: 'en' });
    const { page } = fixture;
    try {
      await page.evaluate(() => {
        __deviceMock.diagnosticState = { installation: 'verified', configuration: 'configured',
          manager: 'stopped', tunnel: 'unreachable', paused: false, chatAuthorization: 'not-observed' };
      });
      await page.locator('#autoRepairSavedConnection').check();
      assert.equal(await page.evaluate(() => __deviceMock.data.deviceRuntimeAutoRepairV1), true);
      await page.evaluate(() => __deviceMock.grantPermission());
      await page.waitForFunction(() => __deviceMock.calls.some(call => call.request.action === 'repair-saved-connection') &&
        document.querySelector('#runtimeTunnel').textContent === 'Ready');
      const calls = await page.evaluate(() => __deviceMock.calls.map(call => call.request.action));
      assert.deepEqual(calls, ['status', 'repair-saved-connection']);
      assert.equal(await page.locator('#operationDialog').evaluate(element => element.open), false);
      await page.evaluate(() => globalThis.dispatchEvent(new Event('focus')));
      await page.waitForFunction(() => __deviceMock.diagnosticCalls.length >= 3);
      assert.equal(await page.evaluate(() => __deviceMock.calls.filter(call => call.request.action === 'repair-saved-connection').length), 1);
      assert.deepEqual(await page.evaluate(() => __deviceMock.schedulerCalls), []);
      assert.deepEqual(fixture.errors, []);
      pass('opt-in automatic repair rechecks status, repairs once, and cools down without opening confirmation');
    } finally { await fixture.context.close(); }
  }
  for (const [name, enabled, diagnosticState] of [
    ['default-off', false, { installation: 'verified', configuration: 'configured', manager: 'stopped', tunnel: 'unreachable', paused: false }],
    ['paused', true, { installation: 'verified', configuration: 'configured', manager: 'stopped', tunnel: 'unreachable', paused: true }],
    ['missing-configuration', true, { installation: 'verified', configuration: 'missing', manager: 'stopped', tunnel: 'not-configured', paused: false }],
  ]) {
    const fixture = await createPage({ granted: false, uiLanguage: 'en' });
    const { page } = fixture;
    try {
      await page.evaluate(state => {
        __deviceMock.diagnosticState = { ...state, chatAuthorization: 'not-observed' };
      }, diagnosticState);
      if (enabled) await page.locator('#autoRepairSavedConnection').check();
      await page.evaluate(() => __deviceMock.grantPermission());
      await page.waitForFunction(() => __deviceMock.diagnosticCalls.length === 1);
      await page.evaluate(() => globalThis.dispatchEvent(new Event('focus')));
      await page.waitForFunction(() => __deviceMock.diagnosticCalls.length === 2);
      assert.deepEqual(await page.evaluate(() => __deviceMock.calls), []);
      assert.deepEqual(await page.evaluate(() => __deviceMock.standardBrowserCalls), []);
      assert.deepEqual(fixture.errors, []);
      pass(`automatic repair makes no native call when ${name}`);
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: false, uiLanguage: 'en', query: '?mode=browser-managed', account: 'current', standardBrowser: true });
    const { page } = fixture;
    try {
      await page.evaluate(() => {
        __deviceMock.diagnosticState = { installation: 'verified', configuration: 'configured',
          manager: 'stopped', tunnel: 'unreachable', paused: false, chatAuthorization: 'not-observed' };
      });
      await page.locator('#autoRepairSavedConnection').check();
      await page.evaluate(() => __deviceMock.grantPermission());
      await page.waitForFunction(() => __deviceMock.standardBrowserCalls.some(call => call.request.action === 'repair-saved-connection') &&
        document.querySelector('#runtimeTunnel').textContent === 'Ready');
      assert.deepEqual(await page.evaluate(() => __deviceMock.standardBrowserCalls.map(call => call.request.action)),
        ['status', 'repair-saved-connection']);
      assert.deepEqual(await page.evaluate(() => __deviceMock.calls), []);
      assert.equal(await page.evaluate(() => __deviceMock.diagnosticCalls[0].host), 'com.agentcontinue.device_wake');
      assert.deepEqual(await page.evaluate(() => __deviceMock.adminCalls), []);
      assert.deepEqual(await page.evaluate(() => __deviceMock.schedulerCalls), []);
      assert.deepEqual(fixture.errors, []);
      pass('browser-managed automatic repair stays on the current-account bridge without legacy fallback');
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en', query: '?mode=browser-managed', account: 'current' });
    const { page } = fixture;
    try {
      await page.waitForFunction(() => __deviceMock.diagnosticCalls.length === 1 &&
        document.querySelector('#runtimeTunnel').textContent === 'Ready');
      let calls = await page.evaluate(() => __deviceMock.diagnosticCalls);
      assert.equal(calls[0].host, 'com.agentcontinue.device_wake');
      await page.locator('#account-administrator').check();
      assert.equal(await page.locator('#device-diagnostics').isHidden(), true);
      assert.equal(await page.evaluate(() => __deviceMock.diagnosticCalls.length), 1);
      await page.locator('#account-current').check();
      await page.waitForFunction(() => __deviceMock.diagnosticCalls.length === 2);
      calls = await page.evaluate(() => __deviceMock.diagnosticCalls);
      assert.equal(calls[1].host, 'com.agentcontinue.device_wake');
      await page.evaluate(() => globalThis.dispatchEvent(new Event('pagehide')));
      await page.waitForFunction(() => document.querySelector('#runtimeTunnel').textContent === 'Not verified');
      await page.evaluate(() => globalThis.dispatchEvent(new Event('focus')));
      await page.waitForFunction(() => __deviceMock.diagnosticCalls.length === 3 &&
        document.querySelector('#runtimeTunnel').textContent === 'Ready');
      assert.deepEqual(await page.evaluate(() => __deviceMock.schedulerCalls), []);
      assert.deepEqual(await page.evaluate(() => __deviceMock.adminCalls), []);
      assert.deepEqual(fixture.errors, []);
      pass('browser-managed diagnostics use the current-account bridge and refresh only on the current surface');
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: true, uiLanguage: 'en',
      query: '?mode=browser-managed&account=administrator', account: 'administrator' });
    const { page } = fixture;
    try {
      await page.waitForFunction(() => document.querySelector('#account-administrator').checked &&
        !document.querySelector('#administrator-controls').hidden);
      assert.equal(await page.evaluate(() => __deviceMock.diagnosticCalls.length), 0);
      await page.locator('#account-current').check();
      await page.waitForFunction(() => __deviceMock.diagnosticCalls.length === 1);
      assert.deepEqual(fixture.errors, []);
      pass('administrator account selection never triggers current-account diagnostics');
    } finally { await fixture.context.close(); }
  }
  {
    const fixture = await createPage({ granted: false, uiLanguage: 'en' });
    const { page } = fixture;
    try {
      await page.evaluate(() => {
        __deviceMock.holdDiagnostic = true;
        __deviceMock.grantPermission();
      });
      await page.waitForFunction(() => __deviceMock.diagnosticCalls.length === 1);
      await page.evaluate(() => globalThis.dispatchEvent(new Event('pagehide')));
      await page.waitForFunction(() => document.querySelector('#runtimeTunnel').textContent === 'Not verified');
      await page.evaluate(() => { __deviceMock.holdDiagnostic = false; __deviceMock.releaseDiagnostic(); });
      await page.waitForFunction(() => __deviceMock.diagnosticCompletions.length === 1);
      assert.equal(await page.locator('#runtimeTunnel').textContent(), 'Not verified');
      assert.equal(await page.locator('#runtimeFeedback').textContent(), 'MCP and tunnel have not been checked.');
      await page.evaluate(() => globalThis.dispatchEvent(new Event('focus')));
      await page.waitForFunction(() => __deviceMock.diagnosticCalls.length === 2 &&
        document.querySelector('#runtimeTunnel').textContent === 'Ready');
      assert.deepEqual(fixture.errors, []);
      pass('pagehide invalidates diagnostics and ignores a late native response');
    } finally { await fixture.context.close(); }
  }
  for (const width of [1100, 320]) {
    for (const uiLanguage of ['en', 'zh_CN']) {
      for (const outcome of ['requested', 'cancelled', 'unconfirmed', 'predispatch']) {
        const { page, context, errors, network } = await createPage({ granted: true, query: '?mode=browser-managed', width, uiLanguage });
        try {
          await page.evaluate(outcome => {
            const mock = __deviceMock, original = chrome.runtime.sendMessage;
            mock.summarySubmissions = [];
            mock.summaryChanged = false;
            chrome.runtime.sendMessage = async message => {
              if (message.type === 'WINDOWS_ADMINISTRATOR_CONTROL_SUPPORT_V1') return {
                control: message.control, state: 'supported', bundleSha256: 'e'.repeat(64),
                target: message.control === 'revoke' ? null : 'f'.repeat(32) + ':idle',
                ownerState: mock.summaryChanged && message.control === 'connect' ? 'paused' : 'running', eligible: true,
              };
              if (message.type === 'WINDOWS_ADMINISTRATOR_CONTROL_RECONCILE_V1') {
                mock.summarySubmissions.push(structuredClone(message));
                if (mock.summaryHold) await new Promise(resolve => { mock.releaseSummary = resolve; });
                return { bundleSha256: message.bundleSha256, operationId: message.operationId, control: message.control,
                  outcome: mock.summaryReplyOutcome ?? outcome };
              }
              return original(message);
            };
            return mock.save({ windowsAdministratorControlJournalV1: { version: 1, operations: [
              { bundleSha256: 'e'.repeat(64), operationId: 'a'.repeat(32), control: 'connect', target: 'f'.repeat(32) + ':idle',
                outcome: 'requested', state: 'reserved', progress: null, createdAt: Date.now() - 2000 },
              { bundleSha256: 'e'.repeat(64), operationId: 'b'.repeat(32), control: 'revoke', target: null,
                outcome: 'requested', state: ['unconfirmed', 'predispatch'].includes(outcome) ? 'revocation-recorded' : 'stopped',
                progress: null, createdAt: Date.now() - 1000 },
            ] } });
          }, outcome);
          await openAdvanced(page);
          await page.locator('#administrator-control-operation').selectOption('e'.repeat(64) + ':' + 'a'.repeat(32));
          await page.locator('#administrator-control-support-check').click();
          await page.waitForFunction(() => !document.querySelector('#administrator-control-recover').disabled);
          await page.locator('#administrator-control-recover').click();
          if (outcome === 'predispatch') await page.evaluate(() => { __deviceMock.summaryChanged = true; });
          await page.locator('#administrator-control-confirm').click();
          const advancedNotes = {
            requested: ['This action was requested. Actual effects are not verified; read the receipt for this same ID.', '此操作已请求。尚未核实实际效果；请查询同一编号的回执。'],
            cancelled: ['The Windows request was cancelled. The same ID remains available for receipt readback.', 'Windows 请求已取消。仍可查询同一编号的回执。'],
            unconfirmed: ['The request outcome is unconfirmed. Records are retained; no retry or new operation ID is generated.', '请求结果未确认。已保留记录；不会重试或生成新编号。'],
            predispatch: ['Native support or operation records changed. No request was sent; check again.', '原生支持或操作记录已变化。未发出请求；请重新核对。'],
          };
          await page.waitForFunction(expected => document.querySelector('#administrator-control-feedback').textContent === expected,
            advancedNotes[outcome][uiLanguage === 'en' ? 0 : 1]);
          await closeDetails(page, '#device-advanced');
          const expected = {
            requested: [/request sent.*not verified/i, /请求已发送.*未核实/],
            cancelled: [/approval was cancelled.*unknown.*no automatic retry/i, /授权已取消.*未确认.*不会自动重试/],
            unconfirmed: [/outcome unknown.*no automatic retry/i, /结果未确认.*不会自动重试/],
            predispatch: [/changed.*no request was sent/i, /已变化.*未发出请求/],
          }[outcome][uiLanguage === 'en' ? 0 : 1];
          const summary = page.locator('#administrator-control-summary');
          assert.match(await summary.innerText(), expected, `${outcome} must not be masked by an older terminal record`);
          assert.doesNotMatch(await summary.innerText(), /shutdown was verified|revocation recorded|已核实停止|撤销已记录/i);
          await capture(page, `windows-admin-attempt-${outcome}-${uiLanguage}-${width}.png`);
          const attemptSummary = await summary.innerText();
          await page.evaluate(() => __deviceMock.save({ windowsAdministratorControlJournalV1:
            structuredClone(__deviceMock.data.windowsAdministratorControlJournalV1) }));
          assert.equal(await summary.innerText(), attemptSummary, 'identical journal reads retain the latest attempt');
          await page.evaluate(() => {
            const journal = structuredClone(__deviceMock.data.windowsAdministratorControlJournalV1);
            journal.operations[0].progress = { phase: 'verifying-full', verifiedFiles: 2, totalFiles: 4 };
            return __deviceMock.save({ windowsAdministratorControlJournalV1: journal });
          });
          assert.equal(await summary.innerText(), attemptSummary, 'progress alone does not supersede an attempt outcome');
          await page.evaluate(outcome => {
            const journal = structuredClone(__deviceMock.data.windowsAdministratorControlJournalV1);
            if (['unconfirmed', 'predispatch'].includes(outcome)) journal.operations[1].state = 'stopped';
            else {
              journal.operations[0].state = 'fenced';
              journal.operations.push({ ...journal.operations[0], operationId: 'c'.repeat(32), state: 'launch-requested',
                progress: null, createdAt: Date.now() });
            }
            return __deviceMock.save({ windowsAdministratorControlJournalV1: journal });
          }, outcome);
          assert.match(await summary.innerText(), uiLanguage === 'en'
            ? ['unconfirmed', 'predispatch'].includes(outcome) ? /shutdown.*verified.*last request/i : /startup request.*recorded.*readiness.*not verified/i
            : ['unconfirmed', 'predispatch'].includes(outcome) ? /上次请求.*已核实停止/ : /启动请求.*记录.*未.*就绪/);
          assert.doesNotMatch(await summary.innerText(), /approval was cancelled|request sent|no request was sent|授权已取消|请求已发送|未发出请求/i,
            'new records or terminal refinements supersede transient attempt notes');
          const latestSummary = await summary.innerText();
          await openAdvanced(page);
          assert.equal(await page.locator('#administrator-control-id').innerText(), 'a'.repeat(32), 'the older selection is retained');
          await page.locator('#administrator-control-operation').selectOption('e'.repeat(64) + ':' + 'b'.repeat(32));
          assert.equal(await summary.innerText(), latestSummary, 'selection does not change the latest summary');
          assert.equal(await page.locator('#administrator-pause').isDisabled(), false);
          const messages = await page.evaluate(() => __deviceMock.summarySubmissions);
          assert.deepEqual(messages, outcome === 'predispatch' ? [] : [{ type: 'WINDOWS_ADMINISTRATOR_CONTROL_RECONCILE_V1',
            bundleSha256: 'e'.repeat(64), operationId: 'a'.repeat(32), control: 'connect' }]);
          if (outcome === 'unconfirmed') {
            await page.locator('#administrator-control-operation').selectOption('e'.repeat(64) + ':' + 'a'.repeat(32));
            await page.evaluate(() => { __deviceMock.summaryHold = true; __deviceMock.summaryReplyOutcome = 'cancelled'; });
            await page.locator('#administrator-control-recover').click();
            await page.locator('#administrator-control-confirm').click();
            await page.waitForFunction(() => typeof __deviceMock.releaseSummary === 'function');
            await page.evaluate(async () => {
              const journal = structuredClone(__deviceMock.data.windowsAdministratorControlJournalV1);
              journal.operations[0].state = 'fenced';
              journal.operations.push({ ...journal.operations[0], operationId: 'c'.repeat(32), state: 'launch-requested',
                progress: null, createdAt: Date.now() });
              await __deviceMock.save({ windowsAdministratorControlJournalV1: journal });
              __deviceMock.releaseSummary();
            });
            await page.waitForFunction(expected => document.querySelector('#administrator-control-feedback').textContent === expected,
              advancedNotes.cancelled[uiLanguage === 'en' ? 0 : 1]);
            assert.match(await summary.innerText(), uiLanguage === 'en'
              ? /startup request.*recorded.*readiness.*not verified/i : /启动请求.*记录.*未.*就绪/);
            assert.doesNotMatch(await summary.innerText(), /cancelled|已取消/i, 'a late old reply cannot rebind its note to a newer snapshot');
            assert.equal(await page.evaluate(() => __deviceMock.summarySubmissions.length), 2, 'only the two explicit same-ID recovery clicks were sent');
          }
          assert.deepEqual(await page.evaluate(() => ({ calls: __deviceMock.calls, scheduler: __deviceMock.schedulerCalls,
            writes: __deviceMock.writes, permissions: __deviceMock.permissionRequests })),
          { calls: [], scheduler: [], writes: [], permissions: [] });
          await closeDetails(page, '#device-advanced');
          assert.doesNotMatch(await page.locator('main').innerText(), /receipt|operation ID|saved operation progress|回执|操作编号|已存操作进度/i);
          await layout(page);
          assert.deepEqual(errors, []);
          assert.deepEqual(network, []);
          pass(`latest ${outcome} attempt and journal supersession at ${width}px (${uiLanguage})`);
        } finally { await context.close(); }
      }
    }
  }
  for (const uiLanguage of ['en', 'zh_CN']) {
    const { page, context, errors, network } = await createPage({ granted: true, query: '?mode=browser-managed', width: 320, uiLanguage });
    try {
      await page.evaluate(() => {
        const mock = __deviceMock, original = chrome.runtime.sendMessage;
        mock.summarySubmissions = [];
        chrome.runtime.sendMessage = async message => {
          if (message.type === 'WINDOWS_ADMINISTRATOR_CONTROL_SUPPORT_V1') return {
            control: message.control, state: 'supported', bundleSha256: 'e'.repeat(64), target: null, ownerState: 'paused', eligible: true,
          };
          if (message.type === 'WINDOWS_ADMINISTRATOR_CONTROL_V1') {
            mock.summarySubmissions.push(structuredClone(message));
            return null;
          }
          return original(message);
        };
        return mock.save({ windowsAdministratorControlJournalV1: { version: 1, operations: [
          { bundleSha256: 'e'.repeat(64), operationId: 'a'.repeat(32), control: 'revoke', target: null,
            outcome: 'requested', state: 'stopped', progress: null, createdAt: Date.now() - 1000 },
        ] } });
      });
      await closeDetails(page, '#device-advanced');
      await page.locator('#administrator-revoke').click();
      await page.waitForFunction(() => document.querySelector('#administrator-control-dialog').open);
      await page.locator('#administrator-control-confirm').click();
      await page.waitForFunction(() => __deviceMock.summarySubmissions.length === 1 &&
        /outcome is unconfirmed|请求结果未确认/.test(document.querySelector('#administrator-control-feedback').textContent));
      assert.match(await page.locator('#administrator-control-summary').innerText(), uiLanguage === 'en'
        ? /outcome unknown.*no automatic retry/i : /结果未确认.*不会自动重试/);
      assert.doesNotMatch(await page.locator('#administrator-control-summary').innerText(), /shutdown was verified|已核实停止/i);
      assert.equal(await page.locator('#device-advanced').evaluate(element => element.open), false);
      await capture(page, `windows-admin-revoke-unconfirmed-${uiLanguage}-320.png`);
      assert.deepEqual(await page.evaluate(() => __deviceMock.summarySubmissions),
        [{ type: 'WINDOWS_ADMINISTRATOR_CONTROL_V1', control: 'revoke', bundleSha256: 'e'.repeat(64) }]);
      assert.equal(await page.evaluate(() => __deviceMock.data.windowsAdministratorControlJournalV1.operations.length), 1);
      assert.deepEqual(await page.evaluate(() => ({ calls: __deviceMock.calls, scheduler: __deviceMock.schedulerCalls,
        writes: __deviceMock.writes, permissions: __deviceMock.permissionRequests })),
      { calls: [], scheduler: [], writes: [], permissions: [] });
      await layout(page);
      assert.deepEqual(errors, []);
      assert.deepEqual(network, []);
      pass(`a fresh unconfirmed Revoke without a new journal row supersedes old stop evidence (${uiLanguage})`);
    } finally { await context.close(); }
  }
  for (const uiLanguage of ['en', 'zh_CN']) {
    const { page, context, errors, network } = await createPage({ granted: true, query: '?mode=browser-managed', uiLanguage });
    try {
      const states = [
        ['launch-requested', /startup request.*recorded.*readiness.*not verified/i, /启动请求.*记录.*未.*就绪/],
        ['revocation-recorded', /revocation.*recorded.*shutdown.*not verified/i, /撤销已记录.*未确认停止/],
        ['stopped', /shutdown.*verified.*last request/i, /上次请求.*已核实停止/],
        ['superseded', /last request.*superseded.*not current/i, /上次请求.*取代.*不代表当前/],
        ['rejected', /last request.*rejected.*not current/i, /上次请求.*拒绝.*不代表当前/],
        ['fenced', /last request.*fenced.*earlier effects.*not verified/i, /上次请求.*阻止再次接收.*先前影响.*未确认/],
        ['abandoned', /last request.*abandoned.*not replayed/i, /上次请求.*放弃.*未重放/],
        ['recovered-paused', /last request.*pause.*shutdown.*not verified/i, /上次请求.*暂停.*未确认停止/],
      ];
      for (const control of ['connect', 'resume-saved', 'revoke']) {
        for (const [state, en, zh] of states) {
          if (control === 'revoke' ? ['launch-requested', 'recovered-paused'].includes(state) :
            ['revocation-recorded', 'stopped'].includes(state)) continue;
          const record = { bundleSha256: 'e'.repeat(64), operationId: 'b'.repeat(32), control,
            target: control === 'revoke' ? null : 'f'.repeat(32) + ':idle', outcome: 'requested', state,
            progress: null, createdAt: Date.now() - 1000 };
          await page.evaluate(record => __deviceMock.save({ windowsAdministratorControlJournalV1: { version: 1, operations: [record] } }), record);
          await page.reload();
          await page.waitForFunction(() => !document.querySelector('#language')?.disabled);
          await page.locator('#account-administrator').check();
          assert.equal(await page.locator('#device-advanced').evaluate(element => element.open), true);
          assert.match(await page.locator('#administrator-control-summary').innerText(), uiLanguage === 'en' ? en : zh,
            `${control}/${state} has a truthful terminal summary after reopening`);
          const primaryText = await page.locator('#administrator-controls').innerText();
          assert.doesNotMatch(primaryText, /receipt|operation ID|saved operation progress|回执|操作编号|已存操作进度/i);
          assert.equal(primaryText.includes(record.operationId) || primaryText.includes(record.bundleSha256), false);
          await closeDetails(page, '#device-advanced');
          const visible = await page.locator('main').innerText();
          assert.doesNotMatch(visible, /receipt|operation ID|saved operation progress|回执|操作编号|已存操作进度/i);
          assert.equal(visible.includes(record.operationId) || visible.includes(record.bundleSha256), false);
          for (const width of [1100, 320]) {
            await page.setViewportSize({ width, height: 820 });
            await layout(page);
            if (control === 'connect' && ['launch-requested', 'rejected'].includes(state) &&
                (uiLanguage === 'en' && width === 1100 || uiLanguage === 'zh_CN' && width === 320)) {
              await capture(page, `windows-admin-terminal-${state}-${uiLanguage}-${width}.png`);
            }
          }
          assert.deepEqual(await page.evaluate(() => ({ calls: __deviceMock.calls, scheduler: __deviceMock.schedulerCalls,
            writes: __deviceMock.writes, permissions: __deviceMock.permissionRequests })),
          { calls: [], scheduler: [], writes: [], permissions: [] });
        }
      }
      assert.deepEqual(errors, []);
      assert.deepEqual(network, []);
      pass(`all valid administrator terminal states survive reopening (${uiLanguage})`);
    } finally { await context.close(); }
  }
  for (const width of [1100, 320]) {
    for (const uiLanguage of ['en', 'zh_CN']) {
      const fixture = await createPage({ granted: true, query: '?mode=browser-managed', width, uiLanguage });
      const { page, context } = fixture;
      try {
        const cases = [
          ['connect', 'reserved', 'requested', /pending.*new connections.*disabled/i, /等待.*新连接.*禁用/],
          ['connect', 'unconfirmed', 'cancelled', /cancelled.*unknown.*no automatic retry/i, /已取消.*未确认.*不会自动重试/],
          ['connect', 'launch-unconfirmed', 'unconfirmed', /unknown.*new connections.*disabled/i, /未确认.*新连接.*禁用/],
          ['connect', 'recovered-paused', 'requested', /last request.*pause.*shutdown.*not verified/i, /上次请求.*暂停.*未确认停止/],
          ['revoke', 'revocation-recorded', 'requested', /revocation.*recorded.*shutdown.*not verified/i, /撤销已记录.*未确认停止/],
          ['revoke', 'stopped', 'requested', /shutdown.*verified.*last request/i, /上次请求.*已核实停止/],
        ];
        for (const [index, [control, state, outcome, en, zh]] of cases.entries()) {
          const record = { bundleSha256: 'e'.repeat(64), operationId: (index + 1).toString(16).repeat(32), control,
            target: control === 'revoke' ? null : 'f'.repeat(32) + ':idle', outcome, state,
            progress: state === 'reserved' ? { phase: 'verifying-full', verifiedFiles: 2, totalFiles: 4 } : null,
            createdAt: Date.now() - 1000 };
          await page.evaluate(record => __deviceMock.save({ windowsAdministratorControlJournalV1: { version: 1, operations: [record] } }), record);
          const primaryText = await page.locator('#administrator-controls').innerText();
          assert.doesNotMatch(primaryText, /receipt|operation ID|saved operation progress|回执|操作编号|已存操作进度/i);
          assert.equal(primaryText.includes(record.operationId) || primaryText.includes(record.bundleSha256), false);
          await closeDetails(page, '#device-advanced');
          for (const id of ['administrator-control-feedback', 'administrator-control-progress', 'administrator-control-id']) {
            assert.equal(await page.locator('#' + id).isVisible(), false, id + ' stays in closed Advanced');
          }
          const summary = page.locator('#administrator-control-summary');
          assert.equal(await summary.isVisible(), true);
          assert.equal(await summary.getAttribute('role'), 'status');
          assert.equal(await summary.getAttribute('aria-live'), 'polite');
          assert.match(await summary.innerText(), uiLanguage === 'en' ? en : zh);
          const visible = await page.locator('main').innerText();
          assert.doesNotMatch(visible, /receipt|operation ID|saved operation progress|回执|操作编号|已存操作进度/i);
          assert.equal(visible.includes(record.operationId) || visible.includes(record.bundleSha256), false);
          assert.equal(await page.locator('#administrator-guided-connect').isDisabled(),
            ['reserved', 'unconfirmed', 'launch-unconfirmed'].includes(state), 'existing terminal admission semantics are unchanged');
          await openAdvanced(page);
          assert.equal(await page.locator('#administrator-control-id').innerText(), record.operationId);
          assert.equal(await page.locator('#administrator-control-bundle').innerText(), record.bundleSha256);
          assert.notEqual(await page.locator('#administrator-control-outcome').innerText(), '');
          assert.notEqual(await page.locator('#administrator-control-state').innerText(), '');
          if (state === 'reserved') assert.match(await page.locator('#administrator-control-progress').innerText(), /2 \/ 4/);
          if (outcome !== 'unconfirmed') assert.match(await page.locator('#administrator-control-outcome').innerText(), /receipt|回执/i);
          await closeDetails(page, '#device-advanced');
        }
        await page.evaluate(() => __deviceMock.save({ windowsAdministratorControlJournalV1: { version: 1, operations: [
          { bundleSha256: 'e'.repeat(64), operationId: '6'.repeat(32), control: 'revoke', target: null,
            outcome: 'requested', state: 'stopped', progress: null, createdAt: Date.now() - 2000 },
          { bundleSha256: 'e'.repeat(64), operationId: '7'.repeat(32), control: 'revoke', target: null,
            outcome: 'requested', state: 'revocation-recorded', progress: null, createdAt: Date.now() - 1000 },
        ] } }));
        assert.match(await page.locator('#administrator-control-summary').innerText(), uiLanguage === 'en'
          ? /revocation.*recorded.*shutdown.*not verified/i : /撤销已记录.*未确认停止/);
        assert.equal(await page.locator('#administrator-control-id').textContent(), '6'.repeat(32), 'Advanced retains its original selected identity');
        await page.evaluate(() => __deviceMock.save({ windowsAdministratorControlJournalV1: { version: 1, operations: 'invalid' } }));
        assert.match(await page.locator('#administrator-control-summary').innerText(), uiLanguage === 'en'
          ? /could not be verified.*new connections.*disabled/i : /无法核实.*新连接.*禁用/);
        assert.equal(await page.locator('#administrator-guided-connect').isDisabled(), true);
        assert.deepEqual(await page.evaluate(() => {
          const { calls, schedulerCalls, adminCalls, pauseCalls, reconcileCalls, permissionRequests, writes } = __deviceMock;
          return { calls, schedulerCalls, adminCalls, pauseCalls, reconcileCalls, permissionRequests, writes };
        }), { calls: [], schedulerCalls: [], adminCalls: [], pauseCalls: [], reconcileCalls: [], permissionRequests: [], writes: [] });
        assert.deepEqual(fixture.errors, []);
        assert.deepEqual(fixture.network, []);
        await layout(page);
        await capture(page, `windows-admin-summary-${uiLanguage}-${width}.png`);
        pass(`concise administrator warnings and exact Advanced details at ${width}px (${uiLanguage})`);
      } finally { await context.close(); }
    }
  }
  for (const width of [1100, 320]) {
    for (const uiLanguage of ['en', 'zh_CN']) {
      const { page, context, errors, network } = await createPage({ granted: true, query: '?mode=browser-managed', width, uiLanguage });
      try {
        const advanced = page.locator('#device-advanced');
        const summary = advanced.locator(':scope > summary');
        for (const id of ['administrator-guided-connect', 'administrator-check', 'administrator-pause', 'administrator-revoke',
          'permissionRisk', 'riskConsent']) {
          assert.equal(await page.locator('#' + id).isVisible(), true, `${id} remains primary`);
        }
        assert.notEqual(await advanced.getAttribute('open'), null, 'Advanced starts expanded by default');
        assert.equal(await page.locator('#permission-check').isVisible(), true);
        assert.equal(await page.locator('#administrator-pause-id').isVisible(), true);
        await layout(page);
        await summary.focus();
        await summary.press('Enter');
        assert.equal(await advanced.getAttribute('open'), null, 'Enter closes native details');
        assert.equal(await page.locator('#permission-check').isVisible(), false);
        assert.equal(await page.locator('#administrator-pause-id').isVisible(), false);
        assert.equal(await summary.evaluate(element => element === document.activeElement), true);
        await layout(page);
        await summary.press('Space');
        assert.notEqual(await advanced.getAttribute('open'), null, 'Space opens native details');
        assert.equal(await page.locator('#permission-check').isVisible(), true);
        await layout(page);
        await summary.press('Space');
        assert.equal(await advanced.getAttribute('open'), null, 'Space also closes native details');
        await summary.press('Enter');
        assert.notEqual(await advanced.getAttribute('open'), null, 'Enter also opens native details');
        assert.equal(await summary.evaluate(element => element === document.activeElement), true);
        await layout(page);
        assert.deepEqual(await page.evaluate(() => {
          const { calls, schedulerCalls, adminCalls, pauseCalls, reconcileCalls, permissionRequests, writes } = __deviceMock;
          return { calls, schedulerCalls, adminCalls, pauseCalls, reconcileCalls, permissionRequests, writes };
        }), { calls: [], schedulerCalls: [], adminCalls: [], pauseCalls: [], reconcileCalls: [], permissionRequests: [], writes: [] });
        assert.deepEqual(errors, []);
        assert.deepEqual(network, []);
        pass(`Advanced starts expanded and supports Enter/Space without overflow or device effects at ${width}px (${uiLanguage})`);
      } finally { await context.close(); }
    }
  }
  {
    const { page, context, errors } = await createPage({ query: '?mode=browser-managed' });
    try {
      const feedback = page.locator('#permission-feedback');
      assert.equal(await feedback.count(), 1, 'permission outcome is visible beside the consent control');
      await page.locator('#riskConsent').check();
      assert.match(await feedback.innerText(), /consent.*not.*permission|permission.*not.*granted/i);
      assert.deepEqual(await page.evaluate(() => __deviceMock.permissionRequests), []);
      await page.evaluate(() => { __deviceMock.accept = false; });
      await page.locator('#grantPermission').click();
      await page.waitForFunction(() => document.querySelector('#permission-feedback').textContent.includes('denied'));
      assert.match(await feedback.innerText(), /denied/i);
      await page.evaluate(() => { __deviceMock.granted = true; });
      await openAdvanced(page);
      await page.locator('#permission-check').click();
      await page.waitForFunction(() => !document.querySelector('#administrator-check').disabled);
      assert.equal(await page.locator('#permission').innerText(), 'Granted');
      assert.match(await feedback.innerText(), /permission.*granted/i);
      assert.match(await feedback.innerText(), /not.*connect|connection.*not/i);
      assert.deepEqual(await page.evaluate(() => ({ calls: __deviceMock.calls, admin: __deviceMock.adminCalls,
        standard: __deviceMock.standardBrowserCalls, scheduler: __deviceMock.schedulerCalls,
        writes: __deviceMock.writes })), { calls: [], admin: [], standard: [], scheduler: [], writes: [] });
      assert.equal(await page.locator('#grantPermission').innerText(), 'Browser permission granted');
      assert.deepEqual(errors, []);
      await layout(page);
      pass('consent, denial and granted readback are visible locally; permission recheck never starts or mutates a device');
    } finally { await context.close(); }
  }
  {
    const { page, context, errors } = await createPage({ query: '?mode=browser-managed', granted: true });
    try {
      await page.evaluate(() => { __deviceMock.granted = false; });
      await openAdvanced(page);
      await page.locator('#permission-check').click();
      await page.waitForFunction(() => document.querySelector('#permission').textContent === 'Not granted');
      assert.equal(await page.locator('#administrator-check').isDisabled(), true);
      assert.deepEqual(await page.evaluate(() => __deviceMock.permissionRequests), []);
      assert.deepEqual(await page.evaluate(() => __deviceMock.writes), []);
      assert.deepEqual(errors, []);
      pass('permission recheck also removes stale administrator eligibility without requesting access');
    } finally { await context.close(); }
  }
  {
    const { page, context, errors, network } = await createPage({ granted: true, query: '?mode=browser-managed', width: 320,
      adminObservation: { state: 'ready', generation: pauseId }, standardBrowser: true });
    try {
      const action = page.locator('#administrator-pause');
      const dialog = page.locator('#administrator-pause-dialog');
      const confirm = page.locator('#administrator-pause-confirm');
      const requestFeedback = page.locator('#administrator-pause-request-feedback');
      const id = page.locator('#administrator-pause-id');
      const receiptCheck = page.locator('#administrator-pause-check');
      const receiptFeedback = page.locator('#administrator-pause-feedback');
      const status = page.locator('#administrator-status');
      assert.equal(await action.count(), 1, 'dedicated administrator Pause button exists');
      await page.locator('#administrator-check').click();
      await check(page);
      assert.match(await status.textContent(), /local runtime reported ready/i);
      await action.click();
      assert.equal(await dialog.isVisible(), true);
      assert.match(await dialog.innerText(), /Windows.*prompt/i);
      assert.match(await dialog.innerText(), /only the administrator MCP/i);
      assert.match(await dialog.innerText(), /standard.*schedul/i);
      await layout(page);
      await capture(page, 'windows-administrator-pause-confirm-mobile.png');
      await page.keyboard.press('Escape');
      assert.equal(await dialog.isVisible(), false);
      assert.deepEqual(await page.evaluate(() => __deviceMock.pauseCalls), []);
      await page.evaluate(record => {
        __deviceMock.pausePersist = record;
        __deviceMock.holdPause = true;
      }, { operationId: pauseId, outcome: 'requested' });
      await action.click();
      await confirm.click();
      await page.waitForFunction(() => Boolean(__deviceMock.releasePause));
      await page.evaluate(() => document.querySelector('#administrator-pause-confirm').dispatchEvent(new MouseEvent('click')));
      assert.equal(await action.isDisabled(), true);
      assert.equal(await receiptCheck.isDisabled(), true);
      assert.equal(await status.textContent(), 'Administrator status has not been checked.');
      assert.deepEqual(await page.evaluate(() => __deviceMock.pauseReceiptCalls), []);
      assert.doesNotMatch(await requestFeedback.textContent(), /was not running|stopped/i);
      await page.evaluate(() => __deviceMock.releasePause());
      await page.waitForFunction(() => !document.querySelector('#administrator-pause').disabled);
      // The duplicate confirmation is a newer action, so it cancels automatic feedback, not the original Pause.
      await waitForPauseCompletion(page, 1, 0);
      assert.equal(await id.inputValue(), pauseId);
      assert.match(await requestFeedback.textContent(), /requested.*not verified/i);
      assert.equal(await status.textContent(), 'Administrator status has not been checked.');
      assert.deepEqual(await page.evaluate(() => __deviceMock.pauseCalls), [pauseRequest]);
      assert.deepEqual(await page.evaluate(() => __deviceMock.pauseReceiptCalls), []);

      // The worker returns the existing record when the previous operation blocks admission.
      await page.evaluate(() => { __deviceMock.pausePersist = null; __deviceMock.holdPause = false; });
      await action.click();
      assert.match(await dialog.innerText(), /unresolved.*no new request/i);
      await confirm.click();
      await page.waitForFunction(() => !document.querySelector('#administrator-pause').disabled);
      await waitForPauseCompletion(page, 2, 1);
      assert.equal(await id.inputValue(), pauseId);
      assert.match(await requestFeedback.textContent(), /no new request.*existing operation/i);
      assert.deepEqual(await page.evaluate(() => __deviceMock.pauseCalls), [pauseRequest, pauseRequest]);
      assert.deepEqual(await page.evaluate(() => __deviceMock.pauseReceiptCalls), [pauseRead(pauseId)]);

      await page.evaluate(operationId => { __deviceMock.pauseReceipt = { operationId, state: 'stopped' }; }, pauseId);
      await openAdvanced(page);
      await receiptCheck.click();
      assert.match(await receiptFeedback.textContent(), /was not running.*not the current connection status/i);
      assert.equal(await requestFeedback.textContent(), await receiptFeedback.textContent());
      assert.equal(await status.textContent(), 'Administrator status has not been checked.');
      assert.equal(await page.locator('#pause').textContent(), 'Not paused');
      assert.equal(await page.locator('#connection').textContent(), 'Ready');
      const effects = await page.evaluate(() => {
        const { adminCalls, pauseCalls, pauseReceiptCalls, standardBrowserCalls, calls, schedulerCalls, permissionRequests, writes } = __deviceMock;
        return { adminCalls, pauseCalls, pauseReceiptCalls, standardActions: standardBrowserCalls.map(call => call.request.action),
          calls, schedulerCalls, permissionRequests, writes };
      });
      assert.deepEqual(effects, { adminCalls: [{ type: 'WINDOWS_ADMINISTRATOR_STATUS_V1' }], pauseCalls: [pauseRequest, pauseRequest],
        pauseReceiptCalls: [pauseRead(pauseId), pauseRead(pauseId)],
        standardActions: ['status'], calls: [], schedulerCalls: [], permissionRequests: [], writes: [] });
      await page.evaluate(() => { __deviceMock.adminObservation = { state: 'unobserved', generation: null }; });
      await page.locator('#administrator-check').click();
      assert.match(await status.textContent(), /readiness was not observed/i);
      assert.match(await receiptFeedback.textContent(), /was not running.*not the current connection status/i);
      assert.deepEqual(errors, []);
      assert.deepEqual(network, []);
      await layout(page);
      pass('administrator Pause is explicitly confirmed, single-send, scoped, and separate from historical stop evidence');
    } finally { await context.close(); }
  }
  for (const [outcome, dropReply] of [['cancelled', false], ['requested', true], ['unconfirmed', false]]) {
    const { page, context, errors } = await createPage({ granted: true, query: '?mode=browser-managed' });
    try {
      const record = { operationId: pauseId, outcome };
      await page.evaluate(({ record, dropReply }) => {
        __deviceMock.pausePersist = record;
        __deviceMock.dropPauseReply = dropReply;
      }, { record, dropReply });
      await page.locator('#administrator-pause').click();
      await page.locator('#administrator-pause-confirm').click();
      const receipt = page.locator('#administrator-pause-check');
      const id = page.locator('#administrator-pause-id');
      await page.waitForFunction(() => !document.querySelector('#administrator-pause-check').disabled);
      await waitForPauseCompletion(page, 1, 1);
      assert.equal(await id.inputValue(), pauseId);
      if (outcome === 'cancelled') assert.match(await page.locator('#administrator-pause-request-feedback').textContent(), /cancelled/i);
      assert.doesNotMatch(await page.locator('#administrator-pause-request-feedback').textContent(), /private|was not running|stopped/i);
      assert.deepEqual(await page.evaluate(() => __deviceMock.pauseReceiptCalls), [pauseRead(pauseId)]);
      await openAdvanced(page);
      await receipt.click();
      assert.match(await page.locator('#administrator-pause-feedback').textContent(), /No verified pause receipt.*not resent/i);
      assert.deepEqual(await page.evaluate(() => __deviceMock.pauseCalls), [pauseRequest]);
      assert.deepEqual(await page.evaluate(() => __deviceMock.pauseReceiptCalls), [pauseRead(pauseId), pauseRead(pauseId)]);

      await page.reload();
      await page.waitForFunction(() => !document.querySelector('#administrator-pause-check').disabled);
      await page.locator('#account-administrator').check();
      assert.equal(await id.inputValue(), pauseId);
      assert.deepEqual(await page.evaluate(() => __deviceMock.pauseReceiptCalls), []);
      assert.notEqual(await page.locator('#device-advanced').getAttribute('open'), null, 'reload preserves expanded Advanced disclosure');
      await openAdvanced(page);
      await receipt.click();
      assert.deepEqual(await page.evaluate(() => __deviceMock.pauseCalls), []);
      assert.deepEqual(await page.evaluate(() => __deviceMock.pauseReceiptCalls), [pauseRead(pauseId)]);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }
  pass('cancelled, unconfirmed, and lost Pause replies retain read-only receipt access across reopen without resending');

  for (const lastPause of [
    { operationId: pauseId, outcome: 'requested', extra: true },
    { operationId: otherPauseId.toUpperCase(), outcome: 'cancelled' },
    { operationId: pauseId, outcome: 'stopped' },
  ]) {
    const { page, context } = await createPage({ granted: true, query: '?mode=browser-managed', lastPause });
    try {
      await page.waitForFunction(key => __deviceMock.reads.some(keys => keys.includes(key)), pauseKey);
      assert.equal(await page.locator('#administrator-pause-id').inputValue(), '');
      assert.equal(await page.locator('#administrator-pause-check').isDisabled(), true);
      assert.deepEqual(await page.evaluate(() => __deviceMock.pauseCalls), []);
      assert.deepEqual(await page.evaluate(() => __deviceMock.pauseReceiptCalls), []);
    } finally { await context.close(); }
  }
  pass('reopen ignores non-exact Pause records and does not turn a stored outcome into a stop receipt');

  {
    const { page, context } = await createPage({ granted: true, query: '?mode=browser-managed' });
    try {
      await page.evaluate(({ operationId, state }) => {
        __deviceMock.pauseReply = { operationId, outcome: state };
      }, { operationId: pauseId, state: 'requested' });
      await page.locator('#administrator-pause').click();
      await page.locator('#administrator-pause-confirm').click();
      await page.waitForFunction(() => !document.querySelector('#administrator-pause').disabled);
      await waitForPauseCompletion(page, 1, 0);
      assert.equal(await page.locator('#administrator-pause-id').inputValue(), '');
      assert.equal(await page.locator('#administrator-pause-reconcile').isVisible(), false);
      assert.equal(await page.locator('#administrator-check').isDisabled(), false);
      assert.deepEqual(await page.evaluate(() => __deviceMock.pauseReceiptCalls), []);
      await openAdvanced(page);
      await page.locator('#administrator-pause-id').fill(pauseId);
      await page.locator('#administrator-pause-check').click();
      assert.deepEqual(await page.evaluate(() => __deviceMock.pauseCalls), [pauseRequest]);
      assert.deepEqual(await page.evaluate(() => __deviceMock.pauseReceiptCalls), [pauseRead(pauseId)]);
    } finally { await context.close(); }
  }
  pass('a launch acknowledgement without a stored ID leaves manual receipt and current status checks available but cannot be reconciled');

  {
    const { page, context } = await createPage({ granted: true, query: '?mode=browser-managed' });
    try {
      const id = page.locator('#administrator-pause-id');
      await page.evaluate(operationId => {
        __deviceMock.pausePersist = { operationId, outcome: 'requested' };
        __deviceMock.holdPause = true;
      }, pauseId);
      await page.locator('#administrator-pause').click();
      await page.locator('#administrator-pause-confirm').click();
      await page.waitForFunction(() => Boolean(__deviceMock.releasePause));
      await page.evaluate(async ({ pauseKey, operationId }) => {
        await __deviceMock.save({ [pauseKey]: { operationId, outcome: 'cancelled' } });
        __deviceMock.releasePause();
      }, { pauseKey, operationId: otherPauseId });
      await page.waitForFunction(() => !document.querySelector('#administrator-pause').disabled);
      await waitForPauseCompletion(page, 1, 1);
      assert.equal(await id.inputValue(), otherPauseId);
      assert.match(await page.locator('#administrator-pause-request-feedback').textContent(), /cancelled/i);
      assert.deepEqual(await page.evaluate(() => __deviceMock.pauseReceiptCalls), [pauseRead(otherPauseId)]);

      await page.evaluate(operationId => {
        __deviceMock.holdReceipt = true;
        __deviceMock.pauseReceipt = { operationId, state: 'stopped' };
      }, otherPauseId);
      await openAdvanced(page);
      await page.locator('#administrator-pause-check').click();
      await page.waitForFunction(() => Boolean(__deviceMock.releaseReceipt));
      await id.fill(pauseId);
      await page.evaluate(() => __deviceMock.releaseReceipt());
      await page.waitForFunction(() => !document.querySelector('#administrator-pause-check').disabled);
      assert.equal(await page.locator('#administrator-pause-feedback').isVisible(), false);
      assert.deepEqual(await page.evaluate(() => __deviceMock.pauseCalls), [pauseRequest]);
      assert.deepEqual(await page.evaluate(() => __deviceMock.pauseReceiptCalls), [pauseRead(otherPauseId), pauseRead(otherPauseId)]);
    } finally { await context.close(); }
  }
  pass('late mutation and historical receipt replies cannot overwrite newer storage or a newly selected receipt ID');

  {
    const { page, context } = await createPage({ granted: true, query: '?mode=browser-managed' });
    try {
      await page.locator('#administrator-pause').click();
      await page.evaluate(() => {
        __deviceMock.removePermission();
        document.querySelector('#administrator-pause-confirm').dispatchEvent(new MouseEvent('click'));
      });
      await page.waitForFunction(() => !document.querySelector('#administrator-pause-dialog').open);
      assert.equal(await page.locator('#administrator-pause').isDisabled(), true);
      assert.deepEqual(await page.evaluate(() => __deviceMock.pauseCalls), []);
      assert.deepEqual(await page.evaluate(() => __deviceMock.permissionRequests), []);
    } finally { await context.close(); }
  }
  for (const change of ['permission', 'route']) {
    const { page, context } = await createPage({ granted: true, query: '?mode=browser-managed' });
    try {
      await page.locator('#administrator-pause').click();
      await page.evaluate(() => { __deviceMock.holdPermissionCheck = true; });
      await page.locator('#administrator-pause-confirm').click();
      await page.waitForFunction(() => Boolean(__deviceMock.releasePermissionCheck));
      await page.evaluate(change => {
        if (change === 'permission') __deviceMock.removePermission();
        else history.replaceState(null, '', '/devices.html');
        __deviceMock.releasePermissionCheck();
      }, change);
      await page.waitForFunction(() => !document.querySelector('#administrator-pause-id').disabled);
      assert.equal(await page.locator('#administrator-pause').isDisabled(), true);
      assert.deepEqual(await page.evaluate(() => __deviceMock.pauseCalls), []);
    } finally { await context.close(); }
  }
  for (const [query, granted] of [['?mode=browser-managed', false], ['', true], ['?mode=%62rowser-managed', true],
    ['?mode=browser-managed&mode=browser-managed', true]]) {
    const { page, context } = await createPage({ query, granted });
    try {
      assert.equal(await page.locator('#administrator-pause').isDisabled(), true);
      await page.evaluate(() => {
        for (const id of ['administrator-pause', 'administrator-pause-confirm']) {
          document.getElementById(id).dispatchEvent(new MouseEvent('click'));
        }
      });
      assert.deepEqual(await page.evaluate(() => __deviceMock.pauseCalls), []);
      assert.deepEqual(await page.evaluate(() => __deviceMock.permissionRequests), []);
    } finally { await context.close(); }
  }
  pass('administrator Pause fails closed on permission loss and non-administrator routes');

  {
    const lastPause = { operationId: pauseId, outcome: 'unconfirmed' };
    const { page, context, errors, network } = await createPage({ granted: true, query: '?mode=browser-managed', width: 320,
      adminObservation: { state: 'ready', generation: pauseId }, lastPause, standardBrowser: true });
    try {
      const action = page.locator('#administrator-pause-reconcile');
      const dialog = page.locator('#administrator-pause-reconcile-dialog');
      const confirm = page.locator('#administrator-pause-reconcile-confirm');
      const feedback = page.locator('#administrator-pause-reconcile-feedback');
      const id = page.locator('#administrator-pause-id');
      assert.equal(await action.count(), 1, 'separate administrator Pause reconciliation action exists');
      await page.locator('#administrator-check').click();
      await check(page);
      await openAdvanced(page);
      await id.fill(otherPauseId);
      await action.click();
      assert.match(await dialog.innerText(), new RegExp(pauseId));
      assert.doesNotMatch(await dialog.innerText(), new RegExp(otherPauseId));
      assert.match(await dialog.innerText(), /local Windows authorization/i);
      assert.match(await dialog.innerText(), /only.*this ID.*admitted again/i);
      assert.match(await dialog.innerText(), /does not reconnect.*change the current connection/i);
      assert.match(await dialog.innerText(), /does not.*prove.*never ran/i);
      await layout(page);
      await capture(page, 'windows-administrator-pause-reconcile-mobile.png');
      await page.keyboard.press('Escape');
      assert.equal(await dialog.isVisible(), false);
      assert.deepEqual(await page.evaluate(() => __deviceMock.reconcileCalls), []);

      await page.evaluate(operationId => {
        __deviceMock.holdReconcile = true;
        __deviceMock.reconcileReply = { operationId, outcome: 'requested' };
      }, pauseId);
      await action.click();
      await confirm.click();
      await page.waitForFunction(() => Boolean(__deviceMock.releaseReconcile));
      await confirm.dispatchEvent('click');
      assert.equal(await action.isDisabled(), true);
      assert.equal(await page.locator('#administrator-pause').isDisabled(), true);
      assert.equal(await page.locator('#administrator-pause-check').isDisabled(), true);
      await page.evaluate(() => __deviceMock.releaseReconcile());
      await page.waitForFunction(() => !document.querySelector('#administrator-pause-reconcile').disabled);
      assert.match(await feedback.textContent(), /launch.*requested.*fence.*not verified/i);
      assert.equal(await id.inputValue(), otherPauseId);
      assert.match(await page.locator('#administrator-status').textContent(), /local runtime reported ready/i);
      assert.equal(await page.locator('#pause').textContent(), 'Not paused');
      assert.equal(await page.locator('#connection').textContent(), 'Ready');
      assert.deepEqual(await page.evaluate(key => {
        const { data, reconcileCalls, pauseCalls, pauseReceiptCalls, writes, calls, schedulerCalls, permissionRequests } = __deviceMock;
        return { record: data[key], reconcileCalls, pauseCalls, pauseReceiptCalls, writes, calls, schedulerCalls, permissionRequests };
      }, pauseKey), { record: lastPause, reconcileCalls: [pauseReconcile(pauseId)], pauseCalls: [], pauseReceiptCalls: [],
        writes: [], calls: [], schedulerCalls: [], permissionRequests: [] });
      await page.reload();
      await page.waitForFunction(() => !document.querySelector('#administrator-pause-reconcile').disabled);
      assert.equal(await feedback.isVisible(), false);
      assert.deepEqual(await page.evaluate(() => __deviceMock.reconcileCalls), []);
      assert.deepEqual(await page.evaluate(() => __deviceMock.pauseCalls), []);
      assert.deepEqual(await page.evaluate(() => __deviceMock.pauseReceiptCalls), []);
      assert.deepEqual(errors, []);
      assert.deepEqual(network, []);
      pass('reconciliation requires separate confirmation, targets only the persisted latest ID, and never treats launch as completion');
    } finally { await context.close(); }
  }

  for (const [state, message] of [
    ['superseded', /not applied to its original target.*not the current connection status/i],
    ['fenced', /cannot be admitted again.*prior effect is unknown.*not the current connection status/i],
    ['stopped', /was not running.*not the current connection status/i],
    ['pause-recorded', /was recorded.*shutdown was not verified/i],
  ]) {
    const lastPause = { operationId: pauseId, outcome: 'requested' };
    const { page, context } = await createPage({ granted: true, query: '?mode=browser-managed', lastPause,
      adminObservation: { state: 'ready', generation: pauseId } });
    try {
      const action = page.locator('#administrator-pause-reconcile');
      const id = page.locator('#administrator-pause-id');
      const receipt = page.locator('#administrator-pause-check');
      const feedback = page.locator('#administrator-pause-feedback');
      await page.locator('#administrator-check').click();
      await openAdvanced(page);
      await id.fill(otherPauseId);
      await page.evaluate(value => { __deviceMock.pauseReceipt = value; }, { operationId: otherPauseId, state });
      await receipt.click();
      assert.match(await feedback.textContent(), message);
      assert.equal(await action.isVisible(), true, 'unrelated receipt cannot settle the latest Pause');
      await id.fill(pauseId);
      await page.evaluate(value => { __deviceMock.pauseReceipt = value; }, { operationId: pauseId, state });
      await receipt.click();
      assert.match(await feedback.textContent(), message);
      assert.equal(await action.isVisible(), false);
      await id.fill(otherPauseId);
      await id.fill(pauseId);
      await page.evaluate(() => { __deviceMock.pauseReceipt = null; });
      await receipt.click();
      assert.match(await feedback.textContent(), /No verified pause receipt/i);
      assert.equal(await action.isVisible(), false, 'an unconfirmed later read does not erase known readback');
      assert.match(await page.locator('#administrator-status').textContent(), /local runtime reported ready/i);
      assert.deepEqual(await page.evaluate(() => __deviceMock.reconcileCalls), []);
      assert.deepEqual(await page.evaluate(() => __deviceMock.pauseCalls), []);
      assert.deepEqual(await page.evaluate(() => __deviceMock.pauseReceiptCalls), [pauseRead(otherPauseId), pauseRead(pauseId), pauseRead(pauseId)]);
      if (state === 'fenced' || state === 'superseded') {
        await page.locator('#administrator-pause').click();
        assert.deepEqual(await page.evaluate(() => __deviceMock.pauseCalls), []);
        await page.locator('#administrator-pause-confirm').click();
        await page.waitForFunction(() => !document.querySelector('#administrator-pause').disabled);
        await waitForPauseCompletion(page, 1, 4);
        assert.deepEqual(await page.evaluate(() => __deviceMock.pauseCalls), [pauseRequest]);
        assert.deepEqual(await page.evaluate(() => __deviceMock.pauseReceiptCalls),
          [pauseRead(otherPauseId), pauseRead(pauseId), pauseRead(pauseId), pauseRead(pauseId)]);
        assert.equal(await page.locator('#administrator-status').textContent(), 'Administrator status has not been checked.');
      }
    } finally { await context.close(); }
    pass(`historical ${state} readback blocks reconciliation for the exact latest ID without changing current status or replaying Pause`);
  }

  for (const [reconcileReply, dropReconcileReply, message] of [
    [{ operationId: pauseId, outcome: 'cancelled' }, false, /authorization was cancelled.*check.*receipt/i],
    [{ operationId: pauseId, outcome: 'unconfirmed' }, false, /launch.*unconfirmed.*check.*receipt/i],
    [{ operationId: otherPauseId, outcome: 'requested' }, false, /launch.*unconfirmed/i],
    [{ operationId: pauseId, outcome: 'requested', state: 'fenced' }, false, /launch.*unconfirmed/i],
    [undefined, true, /launch.*unconfirmed/i],
  ]) {
    const lastPause = { operationId: pauseId, outcome: 'requested' };
    const { page, context } = await createPage({ granted: true, query: '?mode=browser-managed', lastPause });
    try {
      await openAdvanced(page);
      await page.locator('#administrator-pause-check').click();
      await page.evaluate(values => Object.assign(__deviceMock, values), { reconcileReply, dropReconcileReply });
      await page.locator('#administrator-pause-reconcile').click();
      await page.locator('#administrator-pause-reconcile-confirm').click();
      await page.waitForFunction(() => !document.querySelector('#administrator-pause-reconcile').disabled);
      const feedback = await page.locator('#administrator-pause-reconcile-feedback').textContent();
      assert.match(feedback, message);
      assert.doesNotMatch(feedback, /secret|is fenced|was stopped/i);
      assert.deepEqual(await page.evaluate(key => __deviceMock.data[key], pauseKey), lastPause);
      assert.deepEqual(await page.evaluate(() => __deviceMock.writes), []);
      assert.deepEqual(await page.evaluate(() => __deviceMock.reconcileCalls), [pauseReconcile(pauseId)]);
      assert.deepEqual(await page.evaluate(() => __deviceMock.pauseReceiptCalls), [pauseRead(pauseId)]);
      assert.deepEqual(await page.evaluate(() => __deviceMock.pauseCalls), []);
    } finally { await context.close(); }
  }
  pass('cancelled, unconfirmed, mismatched, extra-field, and lost reconciliation acknowledgements never overwrite the saved Pause');

  {
    const lastPause = { operationId: pauseId, outcome: 'unconfirmed' };
    const { page, context } = await createPage({ granted: true, query: '?mode=browser-managed', lastPause });
    try {
      const action = page.locator('#administrator-pause-reconcile');
      const feedback = page.locator('#administrator-pause-feedback');
      await openAdvanced(page);
      for (const result of [
        { operationId: pauseId, state: ['fenced'] },
        { operationId: pauseId, state: 'fenced', currentConnection: 'stopped' },
        { operationId: otherPauseId, state: 'superseded' },
      ]) {
        await page.evaluate(value => { __deviceMock.pauseReceipt = value; }, result);
        await page.locator('#administrator-pause-check').click();
        assert.match(await feedback.textContent(), /No verified pause receipt/i);
        assert.equal(await action.isVisible(), true);
      }
      assert.deepEqual(await page.evaluate(() => __deviceMock.reconcileCalls), []);
      assert.deepEqual(await page.evaluate(() => __deviceMock.pauseCalls), []);
    } finally { await context.close(); }
    pass('malformed or mismatched terminal receipt projections do not settle the latest Pause');
  }

  for (const [query, granted, lastPause] of [
    ['?mode=browser-managed', true, undefined],
    ['?mode=browser-managed', true, { operationId: pauseId, outcome: 'cancelled' }],
    ['?mode=browser-managed', true, { operationId: pauseId, outcome: 'requested', extra: true }],
    ['?mode=browser-managed', false, { operationId: pauseId, outcome: 'requested' }],
    ['?mode=%62rowser-managed', true, { operationId: pauseId, outcome: 'requested' }],
  ]) {
    const { page, context } = await createPage({ query, granted, lastPause });
    try {
      await openAdvanced(page);
      const receiptId = page.locator('#administrator-pause-id');
      if (query === '?mode=%62rowser-managed') {
        assert.equal(await receiptId.isVisible(), false, 'manual administrator diagnostics remain hidden on an invalid route');
      } else {
        await receiptId.fill(otherPauseId);
      }
      assert.equal(await page.locator('#administrator-pause-reconcile').isVisible(), false);
      await page.locator('#administrator-pause-reconcile').dispatchEvent('click');
      await page.locator('#administrator-pause-reconcile-confirm').dispatchEvent('click');
      assert.deepEqual(await page.evaluate(() => __deviceMock.reconcileCalls), []);
    } finally { await context.close(); }
  }
  pass('a manually typed receipt ID cannot authorize reconciliation without an eligible saved record, route and permission');

  for (const change of ['permission', 'storage-event', 'storage-only']) {
    const lastPause = { operationId: pauseId, outcome: 'requested' };
    const { page, context } = await createPage({ granted: true, query: '?mode=browser-managed', lastPause });
    try {
      await openAdvanced(page);
      await page.locator('#administrator-pause-reconcile').click();
      await page.evaluate(() => { __deviceMock.holdPermissionCheck = true; });
      await page.locator('#administrator-pause-reconcile-confirm').click();
      await page.waitForFunction(() => Boolean(__deviceMock.releasePermissionCheck));
      await page.evaluate(async ({ change, key, operationId }) => {
        const replacement = { operationId, outcome: 'requested' };
        if (change === 'permission') __deviceMock.removePermission();
        if (change === 'storage-event') await __deviceMock.save({ [key]: replacement });
        if (change === 'storage-only') __deviceMock.data[key] = replacement;
        __deviceMock.releasePermissionCheck();
      }, { change, key: pauseKey, operationId: otherPauseId });
      await page.waitForFunction(() => !document.querySelector('#administrator-pause-id').disabled);
      assert.deepEqual(await page.evaluate(() => __deviceMock.reconcileCalls), []);
      assert.deepEqual(await page.evaluate(() => __deviceMock.pauseCalls), []);
    } finally { await context.close(); }
  }
  pass('reconciliation confirmation fails closed when permission or the persisted latest operation changes');

  const priorityPause = await createPage({ granted: true, query: '?mode=browser-managed',
    standardBrowser: true, account: 'current' });
  try {
    const { page } = priorityPause;
    await check(page);
    await page.evaluate(async () => {
      await __deviceMock.save({ 'deviceControlPendingV1:browser-managed': {
        version: 1, id: 'waiting-reconnect', action: 'reconnect', ownerId: 'standard-fixture-owner',
      }, 'deviceControlRevisionV1:browser-managed': crypto.randomUUID() });
    });
    await page.waitForFunction(() => document.querySelector('[data-action="reconnect"]').disabled);
    assert.equal(await page.locator('[data-action="disconnect-and-pause"]').isDisabled(), false);
    assert.match(await page.locator('#lockNotice').textContent(), /pause.*available/i);
    await page.locator('[data-action="disconnect-and-pause"]').click();
    assert.equal(await page.locator('#operationDialog').isVisible(), true);
    await page.locator('#confirmOperation').click();
    await page.waitForFunction(() => __deviceMock.standardBrowserCalls.some(value => value.request.action === 'disconnect-and-pause'));
    assert.equal(await page.evaluate(() => __deviceMock.data['deviceControlPendingV1:browser-managed'].id), 'waiting-reconnect');
    assert.equal(await page.locator('[data-action="reconnect"]').isDisabled(), true);
    assert.deepEqual(priorityPause.errors, []);
    pass('browser-managed Pause remains actionable over an unresolved Reconnect without replacing its record');
  } finally { await priorityPause.context.close(); }

  const admin = await createPage({ granted: true, query: '?mode=browser-managed', width: 390,
    adminObservation: { state: 'ready', generation: 'a'.repeat(32) }, standardBrowser: true });
  try {
    const { page } = admin, restore = page.locator('#administrator-restore');
    assert.equal(await page.locator('#connection-label').textContent(), 'Standard MCP connection');
    assert.equal(await page.locator('#pause-label').textContent(), 'Standard connection pause');
    assert.equal(await page.locator('[data-action="disconnect-and-pause"]').textContent(), 'Disconnect and pause standard connection');
    assert.equal(await page.locator('[data-action="reconnect"]').textContent(), 'Reconnect standard connection');
    assert.match(await page.locator('#administrator-controls').textContent(), /administrator actions require local Windows authorization and corresponding native support/i);
    assert.equal(await restore.isDisabled(), true);
    await page.locator('#administrator-check').click();
    await page.waitForFunction(() => !document.querySelector('#administrator-restore').disabled);
    assert.match(await page.locator('#administrator-status').textContent(), /local runtime reported ready.*not verified/i);
    await restore.check();
    await page.waitForFunction(() => window.__deviceMock.data.windowsAdministratorBrowserRestoreV1 === true);
    await restore.uncheck();
    await page.waitForFunction(() => window.__deviceMock.data.windowsAdministratorBrowserRestoreV1 === false);
    assert.deepEqual(await page.evaluate(() => window.__deviceMock.adminCalls), [{ type: 'WINDOWS_ADMINISTRATOR_STATUS_V1' }]);
    const receiptId = 'a'.repeat(32);
    const receiptInput = page.locator('#administrator-pause-id');
    const receiptCheck = page.locator('#administrator-pause-check');
    const receiptFeedback = page.locator('#administrator-pause-feedback');
    assert.equal(await receiptCheck.isDisabled(), true);
    await openAdvanced(page);
    await receiptInput.fill('bad-id');
    assert.equal(await receiptCheck.isDisabled(), true);
    await receiptInput.fill(receiptId);
    await page.evaluate(() => { window.__deviceMock.pauseReceipt = { operationId: 'b'.repeat(32), state: 'stopped' }; });
    await receiptCheck.click();
    assert.match(await receiptFeedback.textContent(), /No verified pause receipt.*not resent/i);
    await page.evaluate(operationId => { window.__deviceMock.pauseReceipt = { operationId, state: 'pause-recorded' }; }, receiptId);
    await receiptCheck.click();
    assert.match(await receiptFeedback.textContent(), /Pause was recorded.*not verified/i);
    await page.evaluate(operationId => { window.__deviceMock.pauseReceipt = { operationId, state: 'stopped' }; }, receiptId);
    await receiptCheck.click();
    assert.match(await receiptFeedback.textContent(), /runtime was not running.*not the current connection status/i);
    assert.match(await page.locator('#administrator-status').textContent(), /local runtime reported ready/i);
    assert.deepEqual(await page.evaluate(() => window.__deviceMock.pauseReceiptCalls),
      Array.from({ length: 3 }, () => ({ type: 'WINDOWS_ADMINISTRATOR_PAUSE_STATUS_V1', operationId: receiptId })));
    assert.deepEqual(await page.evaluate(() => window.__deviceMock.calls), []);
    await check(page);
    await page.locator('#account-current').check();
    await page.locator('[data-action="disconnect-and-pause"]').click();
    assert.match(await page.locator('#dialog-risk').textContent(), /does not pause the administrator runtime/i);
    await page.locator('#confirmOperation').click();
    await page.waitForFunction(() => document.querySelector('#pause').textContent === 'Paused');
    assert.match(await page.locator('#administrator-status').textContent(), /local runtime reported ready/i);
    assert.deepEqual(await page.evaluate(() => window.__deviceMock.standardBrowserCalls.map(
      ({ ownerId, request }) => [ownerId, request.action])), [[null, 'status'], ['standard-fixture-owner', 'disconnect-and-pause']]);
    assert.deepEqual(await page.evaluate(() => window.__deviceMock.adminCalls), [{ type: 'WINDOWS_ADMINISTRATOR_STATUS_V1' }]);
    assert.deepEqual(admin.errors, []);
    await layout(page);
    await capture(page, 'windows-administrator-status-mobile.png');
    pass('administrator opt-in stays separate from standard pause and its confirmation');
  } finally { await admin.context.close(); }
  const adminZh = await createPage({ granted: true, query: '?mode=browser-managed', width: 390, uiLanguage: 'zh_CN' });
  try {
    assert.equal(await adminZh.page.locator('#connection-label').textContent(), '普通权限 MCP 连接');
    assert.equal(await adminZh.page.locator('[data-action="disconnect-and-pause"]').textContent(), '断开并暂停普通权限连接');
    assert.match(await adminZh.page.locator('#administrator-controls').textContent(), /普通权限连接的操作不会影响管理员连接/);
    assert.equal(await adminZh.page.locator('#administrator-pause').textContent(), '暂停管理员连接');
    await adminZh.page.locator('#administrator-pause').click();
    assert.match(await adminZh.page.locator('#administrator-pause-dialog').innerText(), /本机 Windows 会提示授权/);
    await layout(adminZh.page);
    await adminZh.page.keyboard.press('Escape');
    pass('Chinese administrator and standard connection controls remain visibly distinct');
  } finally { await adminZh.context.close(); }
  for (const width of [1100, 390]) {
    const controls = await createPage({ granted: true, query: '?mode=browser-managed', width });
    try {
      const { page } = controls;
      await page.evaluate(() => {
        const mock = __deviceMock, original = chrome.runtime.sendMessage;
        const digest = 'e'.repeat(64), target = 'f'.repeat(32) + ':idle';
        mock.adminControlCalls = [];
        chrome.runtime.sendMessage = async message => {
          if (!message.type?.startsWith('WINDOWS_ADMINISTRATOR_CONTROL')) return original(message);
          mock.adminControlCalls.push(structuredClone(message));
          if (message.type === 'WINDOWS_ADMINISTRATOR_CONTROL_SUPPORT_V1') return {
            control: message.control, state: 'supported', bundleSha256: digest,
            target: message.control === 'revoke' ? null : target,
            ownerState: 'running', eligible: true,
          };
          if (message.type === 'WINDOWS_ADMINISTRATOR_CONTROL_V1') {
            const record = { bundleSha256: digest, operationId: (message.control === 'revoke' ? 'b' : 'a').repeat(32),
              control: message.control, target: message.control === 'revoke' ? null : target,
              outcome: 'requested', state: message.control === 'revoke' ? 'revocation-recorded' : 'reserved',
              progress: null, createdAt: Date.now() };
            await mock.save({ windowsAdministratorControlJournalV1: { version: 1, operations: [
              ...(mock.data.windowsAdministratorControlJournalV1?.operations ?? []), record,
            ] } });
            return record;
          }
          return null;
        };
        const banner = document.createElement('p');
        banner.textContent = 'SIMULATED UI TEST - no Windows command, UAC, tunnel or native control is executed.';
        banner.style.cssText = 'padding:12px;border:2px solid #986e00;color:#ffe1a0;background:#171d20';
        document.querySelector('main').prepend(banner);
      });
      await openAdvanced(page);
      await page.locator('#administrator-control-support-check').click();
      await page.waitForFunction(() => !document.querySelector('#administrator-connect').disabled);
      await page.locator('#administrator-connect').click();
      assert.match(await page.locator('#administrator-control-risk').innerText(), /clear.*pause/i);
      await page.locator('#administrator-control-confirm').click();
      await page.waitForFunction(() => document.querySelector('#administrator-control-id').textContent === 'a'.repeat(32));
      assert.equal(await page.locator('#administrator-connect').isDisabled(), true);
      assert.equal(await page.locator('#administrator-revoke').isDisabled(), false);
      await page.locator('#administrator-revoke').click();
      await page.evaluate(async () => {
        const journal = structuredClone(__deviceMock.data.windowsAdministratorControlJournalV1);
        journal.operations[0].progress = { phase: 'verifying-full', verifiedFiles: 120, totalFiles: 1000 };
        await __deviceMock.save({ windowsAdministratorControlJournalV1: journal });
      });
      assert.equal(await page.locator('#administrator-control-dialog').evaluate(e => e.open), true,
        'unrelated verification progress cannot close installation-wide Revoke consent');
      await page.locator('#administrator-control-confirm').click();
      await page.waitForFunction(() => document.querySelector('#administrator-control-id').textContent === 'b'.repeat(32));
      assert.equal(await page.locator('#administrator-control-state').innerText(),
        'Revocation was recorded for this installation; stopped processes are not verified.');
      const mutations = await page.evaluate(() => __deviceMock.adminControlCalls.filter(message => message.type === 'WINDOWS_ADMINISTRATOR_CONTROL_V1'));
      assert.deepEqual(mutations, [
        { type: 'WINDOWS_ADMINISTRATOR_CONTROL_V1', control: 'connect', bundleSha256: 'e'.repeat(64), target: 'f'.repeat(32) + ':idle' },
        { type: 'WINDOWS_ADMINISTRATOR_CONTROL_V1', control: 'revoke', bundleSha256: 'e'.repeat(64) },
      ]);
      assert.deepEqual(await page.evaluate(() => __deviceMock.calls), []);
      assert.deepEqual(await page.evaluate(() => __deviceMock.schedulerCalls), []);
      assert.deepEqual(controls.errors, []);
      assert.deepEqual(controls.network, []);
      await layout(page);
      await capture(page, `windows-admin-control-next-source-${width}.png`);
      pass(`administrator Connect/Revoke rendered workflow at ${width}px is simulated, single-send and progress-resilient`);
    } finally { await controls.context.close(); }
  }
  for (const [uiLanguage, windowsLabel, chatLabel, bridgeLabel] of [
    ['en', 'Windows command setup and local controls', 'Connect ChatGPT or Dot', 'Optional native bridge'],
    ['zh_CN', 'Windows 命令安装与本机控制', '连接 ChatGPT 或 Dot', '可选的原生桥接'],
  ]) {
    const { page, context, errors, network } = await createPage({ uiLanguage, granted: uiLanguage === 'zh_CN' });
    try {
      assert.equal(page.url(), 'https://device-fixture.invalid/devices.html');
      await openAdvanced(page);
      assert.equal(page.url(), 'https://device-fixture.invalid/devices.html', 'disclosure does not navigate');
      const guide = page.locator('#install-guide');
      assert.equal(await guide.isVisible(), true);
      assert.deepEqual(await guide.getByRole('link').evaluateAll(links => links.map(link => link.getAttribute('href'))),
        ['setup.html', 'setup.html#chat-connection-title']);
      assert.equal(await guide.getByRole('link', { name: windowsLabel, exact: true }).isVisible(), true);
      assert.equal(await guide.getByRole('link', { name: chatLabel, exact: true }).isVisible(), true);
      assert.equal(await page.locator('#access-title').textContent(), bridgeLabel);
      assert.equal(await page.locator('#grantPermission').isDisabled(), true);
      const effects = await page.evaluate(() => {
        const { calls, schedulerCalls, permissionRequests, writes } = __deviceMock;
        return { calls, schedulerCalls, permissionRequests, writes };
      });
      assert.deepEqual(effects, { calls: [], schedulerCalls: [], permissionRequests: [], writes: [] });
      assert.equal(context.pages().length, 1);
      assert.deepEqual(errors, []);
      assert.deepEqual(network, []);
    } finally { await context.close(); }
  }
  pass('bilingual installation guide links to Windows setup and hosted chat steps without changing device or scheduler state');

  {
    const target = 'a'.repeat(64), remote = await createPage({ granted: true, query: '?target=' + target });
    assert.equal(await remote.page.locator('#selected-target').textContent(), target);
    assert.deepEqual(await remote.page.evaluate(() => __deviceMock.calls), []);
    await check(remote.page);
    assert.deepEqual((await remote.page.evaluate(() => __deviceMock.calls)).map(call => call.request),
      [{ version: 2, target, id: (await remote.page.evaluate(() => __deviceMock.calls))[0].request.id, action: 'status' }]);
    await remote.page.locator('[data-action="reconnect"]').click();
    assert.match(await remote.page.locator('#dialog-risk').textContent(), /selected device/);
    await remote.page.locator('#cancelOperation').click(); await remote.context.close();
    const invalid = await createPage({ granted: true, query: '?target=invalid' });
    assert.equal(await invalid.page.locator('#selected-target').textContent(), 'Invalid device selection');
    assert.equal(await invalid.page.locator('[data-action="status"]').isDisabled(), true);
    assert.equal(await invalid.page.locator('[data-action="reconnect"]').isDisabled(), true);
    assert.deepEqual(await invalid.page.evaluate(() => __deviceMock.calls), []);
    await invalid.context.close(); pass('remote opaque selection is fixed to v2; invalid target cannot fall back to local control');
    const mixed = await createPage({ granted: true, query: '?mode=browser-managed&target=' + target });
    assert.equal(await mixed.page.locator('#selected-target').textContent(), 'Invalid device selection');
    assert.equal(await mixed.page.locator('[data-action="status"]').isDisabled(), true);
    assert.deepEqual(await mixed.page.evaluate(() => __deviceMock.calls), []);
    await mixed.context.close(); pass('mixed browser and remote routes fail closed');
  }
  const f = await createPage();
  const { page } = f;
  assert.equal(await page.locator('html').getAttribute('lang'), 'en');
  assert.equal(await page.title(), 'Agent Continue | Devices');
  assert.equal(/[\u3400-\u9fff]/u.test(await page.locator('body').innerText()), false);
  assert.equal(await page.locator('#grantPermission').isDisabled(), true);
  assert.equal(await page.locator('[data-action="reconnect"]').isDisabled(), true);
  assert.deepEqual(await page.evaluate(() => __deviceMock.permissionRequests), []);
  assert.deepEqual(await page.evaluate(() => __deviceMock.calls), []);
  await check(page);
  assert.deepEqual(await page.evaluate(() => __deviceMock.permissionRequests), []);
  assert.deepEqual(await page.evaluate(() => __deviceMock.calls), []);
  pass('English default, no native call on load, no permission prompt on check');

  await page.locator('#riskConsent').check();
  await page.locator('#grantPermission').click();
  await page.waitForFunction(() => __deviceMock.permissionRequests.length === 1);
  assert.deepEqual(await page.evaluate(() => __deviceMock.permissionRequests), [{ permissions: ['nativeMessaging'] }]);
  assert.deepEqual(await page.evaluate(() => __deviceMock.calls), []);
  assert.equal(await page.locator('[data-action="reconnect"]').isDisabled(), true);
  await check(page);
  assert.equal(await page.locator('[data-action="reconnect"]').isDisabled(), false);
  pass('explicit risk consent requests only optional nativeMessaging, then requires a separate check');

  await page.evaluate(() => { __deviceMock.mode = 'pending'; });
  await page.locator('[data-action="reconnect"]').click();
  assert.equal(await page.locator('#operationDialog').isVisible(), true);
  await page.locator('#cancelOperation').click();
  assert.equal((await page.evaluate(() => __deviceMock.calls)).length, 1);
  await page.locator('[data-action="reconnect"]').click();
  await page.locator('#confirmOperation').click();
  await page.waitForFunction(() => Boolean(__deviceMock.data.deviceControlPendingV1));
  await page.waitForFunction(() => !document.querySelector('[data-action="status"]').disabled);
  assert.equal(await page.locator('[data-action="reconnect"]').isDisabled(), true);
  assert.equal(await page.locator('[data-action="disconnect-and-pause"]').isDisabled(), true);
  assert.equal(await page.locator('#grantPermission').isDisabled(), true);
  assert.equal(await page.locator('[data-action="status"]').isDisabled(), false);
  const pending = await page.evaluate(() => __deviceMock.data.deviceControlPendingV1);
  await page.reload();
  await page.waitForFunction(() => !document.querySelector('[data-action="status"]').disabled);
  await page.evaluate(() => { __deviceMock.granted = true; });
  await check(page);
  assert.equal(await page.locator('[data-action="reconnect"]').isDisabled(), true);
  assert.deepEqual(await page.evaluate(() => __deviceMock.data.deviceControlPendingV1), pending);
  await page.evaluate(() => { __deviceMock.mode = 'settled'; });
  await check(page);
  assert.equal(await page.locator('[data-action="reconnect"]').isDisabled(), false);
  pass('confirmed actions, pending operation locks across reload, matching status evidence unlocks');

  await page.evaluate(() => { __deviceMock.mode = 'pending'; });
  await page.locator('[data-action="reconnect"]').click();
  await page.locator('#confirmOperation').click();
  await page.waitForFunction(() => Boolean(__deviceMock.data.deviceControlPendingV1) && !document.querySelector('[data-action="status"]').disabled);
  await page.evaluate(() => { __deviceMock.mode = 'not-executed'; });
  await check(page);
  await openAdvanced(page);
  assert.equal(await page.locator('#operation').innerText(), 'Not executed');
  assert.equal(await page.locator('[data-action="reconnect"]').isDisabled(), false);
  pass('not-executed receipt is distinct from settlement and releases only its matching pending intent');

  for (const [language, lang] of [['zh_CN', 'zh-CN'], ['en', 'en']]) {
    await page.locator('#language').selectOption(language);
    await page.waitForFunction(expected => document.documentElement.lang === expected, lang);
    assert.equal(await page.locator('#language').inputValue(), language);
    assert.equal(await page.title(), language === 'en' ? 'Agent Continue | Devices' : 'Agent Continue | 设备');
    assert.ok((await page.locator('body').innerText()).includes(language === 'en' ? 'Installation guide' : '安装指南'));
    if (language === 'en') assert.equal(/[\u3400-\u9fff]/u.test(await page.locator('body').innerText()), false);
    await layout(page);
    await capture(page, `devices-${language}-desktop.png`);
    await page.setViewportSize({ width: 320, height: 600 });
    await layout(page);
    await capture(page, `devices-${language}-mobile.png`);
    await page.setViewportSize({ width: 1100, height: 820 });
  }
  await page.evaluate(() => {
    __deviceMock.data.uiLanguage = 'zh_CN';
    for (const listener of __deviceMock.listeners) listener({ uiLanguage: { newValue: 'zh_CN' } }, 'local');
  });
  await page.waitForFunction(() => document.documentElement.lang === 'zh-CN');
  assert.equal(await page.locator('#language').inputValue(), 'zh_CN');
  const dynamicIDs = new Set(['permission', 'registration', 'connection', 'pause', 'operation', 'operation-id', 'observed', 'feedback',
    'officialMcp', 'officialConfiguration', 'officialClient', 'officialTunnel', 'officialPause', 'officialChat', 'officialFeedback', 'officialRuntimeFeedback',
    'runtimeInstallation', 'runtimeConfiguration', 'runtimeTunnel', 'runtimeChat', 'runtimePayload', 'runtimeFeedback']);
  const untranslated = await page.locator('[data-i18n]').evaluateAll((elements, excluded) => elements
    .filter(element => !excluded.includes(element.id) && element.textContent !== element.dataset.i18n).map(element => element.dataset.i18n), [...dynamicIDs]);
  assert.deepEqual(untranslated, []);
  pass('shared language preference, live external changes, complete static and dynamic localization, desktop/mobile layout');

  const keys = await page.evaluate(() => [...new Set(__deviceMock.writes.flatMap(Object.keys))].sort());
  assert.deepEqual(keys, ['deviceControlPendingV1', 'deviceControlRevisionV1', 'uiLanguage']);
  assert.deepEqual(await page.evaluate(() => __deviceMock.schedulerCalls), []);
  assert.deepEqual(f.errors, []);
  assert.deepEqual(f.network, []);
  assert.deepEqual(await page.locator('a[href^="http"]').evaluateAll(links => links.map(link => link.href)),
    ['https://chatgpt.com/plugins', 'https://platform.openai.com/settings/organization/tunnels',
      'https://platform.openai.com/settings/organization/api-keys', 'https://chatgpt.com/settings/plugins-settings']);
  assert.equal(await page.locator('a[download],iframe,img,section section').count(), 0);
  pass('only the official external navigation; no scheduling writes, remote resources, downloads, or nested sections');
  await f.context.close();

  for (const [mode, expected] of [['absent', 'Bridge not found'], ['transport', 'Unknown']]) {
    const g = await createPage({ granted: true, mode, query: '?mode=browser-managed', standardBrowser: true, account: 'current' });
    try {
      await check(g.page);
      assert.equal(await g.page.locator('#registration').textContent(), expected);
      assert.equal(await g.page.locator('#connection').textContent(), 'Unknown');
      assert.equal(await g.page.locator('[data-action="reconnect"]').isDisabled(), true);
      if (mode === 'absent') {
        assert.match(await g.page.locator('#feedback').textContent(), /Chrome or Edge.*Installation guide.*before reinstalling/);
        assert.equal(await g.page.locator('#setup-entry').getAttribute('href'), 'setup.html');
      }
      assert.deepEqual(await g.page.evaluate(() => __deviceMock.standardBrowserCalls.map(call => call.request.action)), ['status']);
      assert.deepEqual(await g.page.evaluate(() => __deviceMock.calls), []);
    } finally { await g.context.close(); }
  }
  pass('current-account browser-managed status separates missing bridge from unknown and never reconnects');

  for (const mode of ['absent', 'transport', 'invalid']) {
    const g = await createPage({ granted: true, mode });
    await check(g.page);
    assert.equal(await g.page.locator('#registration').textContent(), mode === 'absent' ? 'Not registered' : 'Unknown');
    assert.equal(await g.page.locator('#permission').textContent(), 'Granted');
    assert.equal(await g.page.locator('[data-action="reconnect"]').isDisabled(), true);
    assert.ok(!(await g.page.locator('body').innerText()).includes('C:\\private'));
    assert.deepEqual(g.errors, []);
    await g.context.close();
  }
  pass('registration absent, permission absent, transport unknown, and invalid response remain distinct');

  for (const paused of [true, false]) {
    for (const action of ['reconnect', 'disconnect-and-pause']) {
      const g = await createPage({ granted: true, paused, connection: 'unknown' });
      await check(g.page);
      assert.equal(await g.page.locator('#registration').textContent(), 'Bridge reachable');
      assert.equal(await g.page.locator('#connection').textContent(), 'Unknown');
      assert.equal(await g.page.locator('#pause').textContent(), paused ? 'Paused' : 'Not paused');
      assert.ok((await g.page.locator('#feedback').textContent()).includes('does not establish chat grants or successful remote access'));
      assert.equal(await g.page.locator(`[data-action="${action}"]`).isDisabled(), false);
      await g.page.locator(`[data-action="${action}"]`).click();
      assert.equal(await g.page.locator('#operationDialog').isVisible(), true);
      assert.equal((await g.page.evaluate(() => __deviceMock.calls)).length, 1);
      await g.page.locator('#cancelOperation').click();
      assert.equal((await g.page.evaluate(() => __deviceMock.calls)).length, 1);
      await g.page.evaluate(() => { __deviceMock.mode = 'settled'; });
      await g.page.locator(`[data-action="${action}"]`).click();
      await g.page.locator('#confirmOperation').click();
      await g.page.waitForFunction(() => document.querySelector('#operation').textContent === 'Settled, not proof of success');
      assert.deepEqual(await g.page.evaluate(() => __deviceMock.calls.map(call => call.request.action)), ['status', action]);
      assert.equal(await g.page.locator('#connection').textContent(), 'Unknown');
      assert.equal(await g.page.evaluate(() => __deviceMock.data.deviceControlPendingV1), null);
      assert.deepEqual(g.errors, []);
      assert.deepEqual(g.network, []);
      await g.context.close();
    }
  }
  pass('boolean pause and unknown tunnel allow only explicitly confirmed manual actions, without claiming access or success');

  for (const connection of ['unknown', 'ready', 'disconnected']) {
    const g = await createPage({ granted: true, paused: true, connection: 'unknown' });
    await check(g.page);
    assert.equal(await g.page.locator('[data-action="reconnect"]').isDisabled(), false);
    await g.page.evaluate(connection => { __deviceMock.paused = null; __deviceMock.connection = connection; }, connection);
    await check(g.page);
    assert.equal(await g.page.locator('#pause').textContent(), 'Unknown');
    assert.equal(await g.page.locator('[data-action="reconnect"]').isDisabled(), true);
    assert.equal(await g.page.locator('[data-action="disconnect-and-pause"]').isDisabled(), true);
    assert.deepEqual(await g.page.evaluate(() => __deviceMock.calls.map(call => call.request.action)), ['status', 'status']);
    assert.deepEqual(g.errors, []);
    await g.context.close();
  }
  pass('fresh null pause relocks manual controls even after a boolean observation, regardless of tunnel label');

  const uncertain = await createPage({ granted: true, paused: true, connection: 'unknown' });
  await check(uncertain.page);
  await uncertain.page.evaluate(() => { __deviceMock.mode = 'pending'; });
  await uncertain.page.locator('[data-action="reconnect"]').click();
  await uncertain.page.locator('#confirmOperation').click();
  await uncertain.page.waitForFunction(() => document.querySelector('#operation').textContent === 'In progress, not complete');
  const uncertainPending = await uncertain.page.evaluate(() => structuredClone(__deviceMock.data.deviceControlPendingV1));
  await uncertain.page.reload();
  await uncertain.page.waitForFunction(() => !document.querySelector('[data-action="status"]').disabled);
  for (const [mode, connection] of [['ready', 'unknown'], ['ready', 'ready'], ['unrelated', 'unknown'],
    ['wrong-action', 'unknown'], ['unknown-operation', 'unknown']]) {
    await uncertain.page.evaluate(({ mode, connection }) => { __deviceMock.mode = mode; __deviceMock.connection = connection; }, { mode, connection });
    await check(uncertain.page);
    assert.deepEqual(await uncertain.page.evaluate(() => __deviceMock.data.deviceControlPendingV1), uncertainPending);
    assert.equal(await uncertain.page.locator('[data-action="reconnect"]').isDisabled(), true);
    assert.equal(await uncertain.page.locator('[data-action="disconnect-and-pause"]').isDisabled(), true);
    assert.equal(await uncertain.page.locator('[data-action="status"]').isDisabled(), false);
    assert.equal(await uncertain.page.evaluate(() => __deviceMock.calls.filter(call => call.request.action !== 'status').length), 0);
  }
  await uncertain.page.evaluate(() => { __deviceMock.mode = 'settled'; });
  await check(uncertain.page);
  assert.equal(await uncertain.page.locator('#connection').textContent(), 'Unknown');
  assert.equal(await uncertain.page.locator('[data-action="reconnect"]').isDisabled(), false);
  assert.equal(await uncertain.page.evaluate(() => __deviceMock.data.deviceControlPendingV1), null);
  assert.deepEqual(uncertain.errors, []);
  await uncertain.context.close();
  pass('generic healthy, unrelated, mismatched, and unknown operation receipts never clear a pending mutation across reload');

  const chinese = await createPage({ granted: true, uiLanguage: 'zh_CN', width: 320 });
  await check(chinese.page);
  await chinese.page.locator('[data-action="disconnect-and-pause"]').click();
  assert.ok((await chinese.page.locator('#operationDialog').innerText()).includes('断开并暂停'));
  await layout(chinese.page);
  await capture(chinese.page, 'devices-zh_CN-consent-mobile.png');
  await chinese.page.keyboard.press('Escape');
  assert.equal(await chinese.page.locator('#operationDialog').isVisible(), false);
  assert.equal((await chinese.page.evaluate(() => __deviceMock.calls)).length, 1);
  assert.deepEqual(chinese.errors, []);
  await chinese.context.close();
  pass('stored Chinese is honored on first render, accessible action dialog cancels with Escape');

  const stopped = await createPage({ granted: true });
  await check(stopped.page);
  await stopped.page.evaluate(() => { __deviceMock.mode = 'pending'; });
  await stopped.page.locator('[data-action="disconnect-and-pause"]').click();
  await stopped.page.locator('#confirmOperation').click();
  await stopped.page.waitForFunction(() => __deviceMock.calls.length === 2 && document.querySelector('[data-action="reconnect"]').disabled);
  assert.equal(await stopped.page.evaluate(() => __deviceMock.calls[1].request.action), 'disconnect-and-pause');
  const dark = stopped.page;
  await dark.emulateMedia({ colorScheme: 'dark' });
  await dark.setViewportSize({ width: 320, height: 600 });
  await layout(dark);
  await capture(dark, 'devices-en-pending-dark-mobile.png');
  await stopped.context.close();
  pass('disconnect-and-pause sends the exact fixed action, dark mobile pending layout remains bounded');
  {
    const fallbackFix = await createPage({ granted: true, uiLanguage: 'en', query: '?mode=browser-managed', account: 'current',
      officialState: { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured', client: 'running', tunnel: 'ready', paused: false, chatAuthorization: 'not-observed' } });
    const { page } = fallbackFix;
    try {
      await page.waitForFunction(() => document.querySelector('#officialTunnel').textContent === 'Ready');
      await page.evaluate(() => {
        __deviceMock.officialHostMode = { 'com.agentcontinue.device_wake': 'host-absent' };
        __deviceMock.runtimeHostMode = { 'com.agentcontinue.device_wake': 'transport' };
        __deviceMock.doctorHostMode = { 'com.agentcontinue.device_wake': 'host-absent' };
      });
      await page.locator('#checkOfficialTunnelStatus').click();
      await page.waitForFunction(() => /fell back to the working local bridge/i.test(document.querySelector('#officialFeedback').textContent));
      assert.deepEqual(await page.evaluate(() => __deviceMock.officialCalls.slice(1).map(c => c.host)),
        ['com.agentcontinue.device_wake', 'com.agentcontinue.device_control']);
      await page.locator('#checkRuntimeStatus').click();
      await page.waitForFunction(() => __deviceMock.diagnosticCalls.some(c => c.host === 'com.agentcontinue.device_control'));
      await openDetails(page, '.official-doctor');
      await page.locator('#runOfficialDoctor').click();
      await page.waitForFunction(() => __deviceMock.doctorCalls.some(c => c.host === 'com.agentcontinue.device_control'));
      assert.deepEqual(fallbackFix.errors, []);
      pass('Devices official, runtime, and doctor diagnostics fall back between device_wake and device_control on host-absent/transport');
    } finally { await fallbackFix.context.close(); }
  }
  {
    const recFix = await createPage({ granted: true, uiLanguage: 'en', query: '?mode=browser-managed', account: 'current',
      officialState: { mcp: 'configured', mcpHealth: 'failed', configuration: 'configured', client: 'stopped', tunnel: 'unreachable', paused: null, chatAuthorization: 'not-observed' },
      startupState: { enabled: 'not-configured', task: 'not-observed', entry: 'not-observed', mechanism: 'none', helper: 'not-observed', profile: 'not-observed', user: 'not-observed' } });
    const { page } = recFix;
    try {
      await page.waitForFunction(() => document.querySelector('#officialTunnel').textContent === 'Unreachable');
      await page.evaluate(() => { __deviceMock.adoptBindsStartupState = true; });
      await openDetails(page, '.official-runtime-controls');
      const btn = page.locator('#officialEnableAutoRecovery');
      assert.equal(await btn.isDisabled(), false, 'unbound paused=null runtime allows consented auto-recovery onboarding');
      await btn.click();
      assert.equal(await page.locator('#operationDialog').evaluate(el => el.open), true);
      await page.locator('#confirmOperation').click();
      await page.waitForFunction(() => document.querySelector('#officialTunnel').textContent === 'Ready');
      assert.equal(await page.evaluate(() => __deviceMock.data.officialRuntimeAutoRepairV1), true);
      assert.equal(await page.locator('#officialRuntimeAutoRepair').isChecked(), true);
      assert.deepEqual(await page.evaluate(() => __deviceMock.officialControlCalls.map(c => c.request.action)),
        ['official-runtime-adopt', 'official-runtime-repair']);
      assert.deepEqual(await page.evaluate(() => __deviceMock.startupControlCalls.map(c => c.request.action)),
        ['official-startup-enable']);
      assert.equal(await page.evaluate(() => __deviceMock.data.officialRuntimeRepairBlockedV1), null);
      assert.deepEqual(recFix.errors, []);
      pass('#officialEnableAutoRecovery adopts, configures sign-in recovery, enables auto-repair, and repairs unhealthy tunnel');
    } finally { await recFix.context.close(); }
  }
  for (const [label, officialState, startupState] of [
    ['paused=true', { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured', client: 'stopped', tunnel: 'unreachable', paused: true, chatAuthorization: 'not-observed' },
      { enabled: 'disabled', task: 'disabled', helper: 'valid', profile: 'bound', user: 'current' }],
    ['revoked profile', { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured', client: 'stopped', tunnel: 'unreachable', paused: false, chatAuthorization: 'not-observed' },
      { enabled: 'disabled', task: 'disabled', helper: 'valid', profile: 'revoked', user: 'current' }],
  ]) {
    const fencedFix = await createPage({ granted: true, uiLanguage: 'en', officialState, startupState });
    const { page } = fencedFix;
    try {
      await page.waitForFunction(() => document.querySelector('#officialTunnel').textContent === 'Unreachable');
      await openDetails(page, '.startup-recovery');
      await page.locator('#checkOfficialStartup').click();
      await page.waitForFunction(() => __deviceMock.startupCalls.length === 1 && !document.querySelector('#checkOfficialStartup').disabled);
      assert.equal(await page.locator('#officialEnableAutoRecovery').isDisabled(), true, `${label} forbids #officialEnableAutoRecovery`);
      assert.deepEqual(fencedFix.errors, []);
    } finally { await fencedFix.context.close(); }
  }
  pass('#officialEnableAutoRecovery strictly stays disabled for paused=true and revoked profiles');
  {
    const unavailableStartup = await createPage({ granted: true, uiLanguage: 'en', query: '?mode=browser-managed', account: 'current',
      officialState: { mcp: 'configured', mcpHealth: 'failed', configuration: 'configured', client: 'stopped', tunnel: 'unreachable', paused: null, chatAuthorization: 'not-observed' } });
    const { page } = unavailableStartup;
    try {
      await page.waitForFunction(() => document.querySelector('#officialTunnel').textContent === 'Unreachable');
      await page.evaluate(() => {
        __deviceMock.startupStatusMode = 'transport';
      });
      await openDetails(page, '.startup-recovery');
      await openDetails(page, '.official-runtime-controls');
      await page.locator('#checkOfficialStartup').click();
      await page.waitForFunction(() => /Sign-in recovery diagnostics are unavailable/i.test(document.querySelector('#startupFeedback').textContent));
      const beforeClickProbes = await page.evaluate(() => __deviceMock.startupCalls.length);
      const btn = page.locator('#officialEnableAutoRecovery');
      assert.equal(await btn.isDisabled(), false);
      await btn.click();
      await page.waitForFunction(n => __deviceMock.startupCalls.length > n && !document.querySelector('#checkOfficialStartup').disabled, beforeClickProbes);
      assert.equal(await page.locator('#operationDialog').evaluate(el => el.open), false,
        'unavailable officialStartupDiagnostic re-probes on click and refuses to open modal or adopt');
      assert.deepEqual(await page.evaluate(() => __deviceMock.officialControlCalls), []);
      assert.match(await page.locator('#officialRuntimeFeedback').textContent(), /Conditions for enabling auto-recovery are not met/i);
      assert.deepEqual(unavailableStartup.errors, []);
      pass('#officialEnableAutoRecovery re-probes unavailable startup state and refuses dialog/adopt until observed');
    } finally { await unavailableStartup.context.close(); }
  }
  {
    const autoRepairProbeFail = await createPage({ granted: true, uiLanguage: 'en', query: '?mode=browser-managed', account: 'current',
      officialState: { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured', client: 'stopped', tunnel: 'unreachable', paused: false, chatAuthorization: 'not-observed' } });
    const { page } = autoRepairProbeFail;
    try {
      await page.waitForFunction(() => document.querySelector('#officialTunnel').textContent === 'Unreachable');
      await page.evaluate(() => { __deviceMock.officialStatusFailFromCall = 3; });
      await openDetails(page, '.official-runtime-controls');
      await page.locator('#officialRuntimeAutoRepair').check();
      await page.waitForFunction(() => __deviceMock.officialCalls.length >= 4 && /Could not refresh existing MCP and official tunnel/i.test(document.querySelector('#officialRuntimeFeedback').textContent));
      const feedback = await page.locator('#officialRuntimeFeedback').textContent();
      assert.doesNotMatch(feedback, /Recovery settings saved/i);
      assert.deepEqual(await page.evaluate(() => __deviceMock.officialControlCalls), []);
      assert.deepEqual(autoRepairProbeFail.errors, []);
      pass('background official auto-repair probe failure never emits onboarding copy');
    } finally { await autoRepairProbeFail.context.close(); }
  }
  for (const mechanism of ['none', 'unknown']) {
    const brokenMech = await createPage({ granted: true, uiLanguage: 'en', query: '?mode=browser-managed', account: 'current',
      officialState: { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured', client: 'stopped', tunnel: 'unreachable', paused: false, chatAuthorization: 'not-observed' },
      startupState: { enabled: 'enabled', task: 'not-observed', entry: 'not-observed', mechanism, helper: 'valid', profile: 'bound', user: 'current' } });
    const { page } = brokenMech;
    try {
      await page.waitForFunction(() => document.querySelector('#officialTunnel').textContent === 'Unreachable');
      await openDetails(page, '.startup-recovery');
      await page.locator('#checkOfficialStartup').click();
      await page.waitForFunction(() => __deviceMock.startupCalls.length === 1 && !document.querySelector('#checkOfficialStartup').disabled);
      assert.equal(await page.locator('#officialEnableAutoRecovery').isDisabled(), true, `enabled startup with mechanism=${mechanism} forbids #officialEnableAutoRecovery`);
      assert.deepEqual(brokenMech.errors, []);
    } finally { await brokenMech.context.close(); }
  }
  pass('#officialEnableAutoRecovery rejects pre-enabled startup records without active task-scheduler or startup-folder mechanism');
  {
    const unverifiedPostEnable = await createPage({ granted: true, uiLanguage: 'en', query: '?mode=browser-managed', account: 'current',
      officialState: { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured', client: 'stopped', tunnel: 'unreachable', paused: false, chatAuthorization: 'not-observed' },
      startupState: { enabled: 'disabled', task: 'disabled', entry: 'not-observed', mechanism: 'none', helper: 'valid', profile: 'bound', user: 'current' } });
    const { page } = unverifiedPostEnable;
    try {
      await page.waitForFunction(() => document.querySelector('#officialTunnel').textContent === 'Unreachable');
      await openDetails(page, '.startup-recovery');
      await openDetails(page, '.official-runtime-controls');
      await page.locator('#checkOfficialStartup').click();
      await page.waitForFunction(() => !document.querySelector('#officialEnableAutoRecovery').disabled);
      await page.locator('#officialEnableAutoRecovery').click();
      await page.waitForFunction(() => document.querySelector('#operationDialog').open);
      await page.evaluate(() => {
        const orig = chrome.runtime.sendNativeMessage;
        let enableSeen = false;
        chrome.runtime.sendNativeMessage = async (host, req) => {
          const res = await orig(host, req);
          if (req.action === 'official-startup-enable') {
            enableSeen = true;
            __deviceMock.startupState = { enabled: 'enabled', task: 'not-observed', entry: 'not-observed', mechanism: 'none', helper: 'valid', profile: 'bound', user: 'current' };
            return { ...res, state: structuredClone(__deviceMock.startupState) };
          }
          if (enableSeen && req.action === 'official-startup-status') {
            return { ...res, state: { enabled: 'enabled', task: 'not-observed', entry: 'not-observed', mechanism: 'none', helper: 'valid', profile: 'bound', user: 'current' } };
          }
          return res;
        };
      });
      await page.locator('#confirmOperation').click();
      await page.waitForFunction(() => /Sign-in recovery setup did not complete/i.test(document.querySelector('#officialRuntimeFeedback').textContent));
      assert.notEqual(await page.evaluate(() => __deviceMock.data.officialRuntimeAutoRepairV1), true);
      assert.equal(await page.locator('#officialRuntimeAutoRepair').isChecked(), false);
      assert.deepEqual(unverifiedPostEnable.errors, []);
      pass('#officialEnableAutoRecovery startupVerified rejects post-enable enabled state with mechanism=none');
    } finally { await unverifiedPostEnable.context.close(); }
  }
  {
    const mcpToolsPage = await createPage({
      granted: true, uiLanguage: 'en', query: '?mode=browser-managed', account: 'current',
      officialState: { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured', client: 'running', tunnel: 'ready', paused: false, chatAuthorization: 'not-observed' },
      officialMcpToolsState: { available: true, profileInitNotification: true, mcpState: 'discovered', initializeOk: false, serverDiscoverOk: true, toolCount: 4, toolNames: ['echo', 'research_ssh', 'windows_powershell', 'windows_status'] },
    });
    const { page } = mcpToolsPage;
    try {
      await page.waitForFunction(() => document.querySelector('#officialTunnel').textContent === 'Ready');
      assert.equal(await page.evaluate(() => __deviceMock.mcpToolsCalls.length), 0, 'MCP tools check must be opt-in on explicit click');
      await page.locator('#checkOfficialMcpTools').click();
      await page.waitForFunction(() => __deviceMock.mcpToolsCalls.length === 1 && /4 tools:/.test(document.querySelector('#officialMcpTools').textContent));
      assert.equal(await page.locator('#officialInitGate').textContent(), 'Enabled (409-safe)');
      assert.equal(await page.locator('#officialMcpTools').textContent(), '4 tools: echo, research_ssh, windows_powershell, windows_status');
      assert.deepEqual(mcpToolsPage.errors, []);
      pass('#checkOfficialMcpTools runs read-only inspection on click and renders 409 gate and discovered tool names');
    } finally { await mcpToolsPage.context.close(); }
  }
  {
    const fleetPage = await createPage({
      granted: true, uiLanguage: 'en', query: '?mode=browser-managed', account: 'current',
      officialState: { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured', client: 'running', tunnel: 'ready', paused: false, chatAuthorization: 'not-observed' },
    });
    const { page } = fleetPage;
    try {
      await page.waitForFunction(() => document.querySelector('#officialTunnel').textContent === 'Ready');
      assert.equal(await page.evaluate(() => __deviceMock.officialFleetCalls.length), 0, 'fleet scan must be opt-in on click');
      await openDetails(page, '.official-runtime-controls');
      await page.locator('#refreshOfficialFleet').click();
      await page.waitForFunction(() => document.querySelectorAll('#officialFleetList .fleet-entry').length === 2);
      await page.locator('button[data-fleet-alias="dot-2"][data-fleet-action="repair"]').click();
      await page.waitForFunction(() => /dot-2/.test(document.querySelector('#officialFleetFeedback').textContent) &&
        !document.querySelector('button[data-fleet-alias="dot-2"][data-fleet-action="revoke"]').disabled);
      await page.locator('button[data-fleet-alias="dot-2"][data-fleet-action="revoke"]').click();
      await page.waitForFunction(() => document.querySelector('button[data-fleet-alias="dot-2"][data-fleet-action="revoke"]').disabled);
      await page.locator('button[data-fleet-alias="dot-2"][data-fleet-action="adopt"]').click();
      await page.waitForFunction(() => !document.querySelector('button[data-fleet-alias="dot-2"][data-fleet-action="revoke"]').disabled);
      await page.locator('#fleetAliasInput').fill('dot-3');
      await page.locator('#fleetTunnelIdInput').fill('tunnel_cccccccccccccccccccccccccccccccc');
      await page.locator('#fleetApiKeyRefInput').fill('sk-plaintext-invalid');
      await page.locator('#provisionOfficialAlias').click();
      await page.waitForFunction(() => /file: or env:/i.test(document.querySelector('#officialFleetFeedback').textContent));
      assert.equal(await page.locator('#officialFleetList .fleet-entry').count(), 2);
      await page.locator('#fleetApiKeyRefInput').fill('env:TUNNEL_KEY_3');
      await page.locator('#provisionOfficialAlias').click();
      await page.waitForFunction(() => document.querySelectorAll('#officialFleetList .fleet-entry').length === 3);
      assert.equal(await page.locator('#fleetAliasInput').inputValue(), '');
      await page.locator('#officialFleetAutoRepair').check();
      assert.equal(await page.evaluate(() => __deviceMock.data.officialFleetAutoRepairV1), true);
      await page.locator('#recoverOfficialFleet').click();
      await page.waitForFunction(() => __deviceMock.officialFleetCalls.some(c => c.request.action === 'official-tunnel-fleet-recover'));
      assert.deepEqual(fleetPage.errors, []);
      pass('multi-account fleet UI scans, repairs, revokes, provisions with file:/env: validation, and persists fleet auto-repair');
    } finally { await fleetPage.context.close(); }
  }
  {
    const turnkeyPage = await createPage({
      granted: false, uiLanguage: 'en', query: '?mode=browser-managed', account: 'current',
      officialState: { mcp: 'configured', mcpHealth: 'idle', configuration: 'configured', client: 'stopped', tunnel: 'not-observed', paused: null, chatAuthorization: 'not-observed' },
      startupState: { enabled: 'not-configured', task: 'not-observed', entry: 'not-observed', mechanism: 'none', helper: 'not-observed', profile: 'not-observed', user: 'not-observed' },
    });
    const { page } = turnkeyPage;
    try {
      await page.evaluate(() => { __deviceMock.adoptBindsStartupState = true; });
      assert.equal(await page.locator('#turnkeyFullSetup').isDisabled(), true);
      await page.locator('#turnkeyConsent').check();
      assert.equal(await page.locator('#turnkeyFullSetup').isDisabled(), false);
      await page.locator('#turnkeyFullSetup').click();
      await page.waitForFunction(() => /Express setup complete/i.test(document.querySelector('#turnkeyFeedback').textContent));
      assert.equal(await page.locator('#permission').textContent(), 'Granted');
      assert.equal(await page.locator('#officialTunnel').textContent(), 'Ready');
      assert.equal(await page.locator('#officialRuntimeAutoRepair').isChecked(), true);
      assert.equal(await page.locator('#officialFleetAutoRepair').isChecked(), true);
      assert.match(await page.locator('#officialMcpTools').textContent(), /^18 tools:/);
      assert.match(await page.locator('#turnkeyStepSummary').textContent(), /MCP: 18 tools discovered/);
      assert.equal(await page.locator('#turnkeyStepSummary li').count(), 4);
      assert.match(await page.locator('#turnkeyFeedback').textContent(), /Verify calls separately in ChatGPT and Dot/);
      assert.equal(await page.locator('#turnkeyCopyPrompt').isVisible(), true);
      await page.evaluate(() => {
        __deviceMock.officialState = { ...__deviceMock.officialState, mcpHealth: 'idle' };
        document.querySelector('#checkOfficialTunnelStatus').click();
      });
      await page.waitForFunction(() => document.querySelector('#officialMcpHealth').textContent === 'No discovery observed');
      assert.equal(await page.locator('#officialTunnel').textContent(), 'Ready');
      assert.equal(await page.locator('#turnkeyCopyPrompt').isVisible(), false);
      await page.evaluate(() => {
        __deviceMock.officialState = { ...__deviceMock.officialState, paused: true };
        document.querySelector('#checkOfficialTunnelStatus').click();
      });
      await page.waitForFunction(() => document.querySelector('#turnkeyFeedback').textContent.includes('Tunnel paused.'));
      assert.equal(await page.locator('#turnkeyCopyPrompt').isVisible(), false);
      assert.ok(await page.evaluate(() => __deviceMock.doctorCalls.length >= 1), '#turnkeyFullSetup automatically integrates official doctor');
      assert.equal(await page.evaluate(() => __deviceMock.data.officialRuntimeRepairBlockedV1 ?? null), null);
      assert.ok(await page.evaluate(() => __deviceMock.officialControlCalls.some(c => c.request.action === 'official-runtime-upgrade-mcp')));
      assert.deepEqual(turnkeyPage.errors, []);
      pass('#turnkeyFullSetup requests permission synchronously, adopts profile, upgrades to 18-tool Windows MCP, enables sign-in & browser recovery, and verifies tools');
    } finally { await turnkeyPage.context.close(); }
  }
  {
    const d1Page = await createPage({
      granted: true, uiLanguage: 'en', query: '?mode=browser-managed', account: 'current', clock: true,
      officialState: { mcp: 'configured', mcpHealth: 'ready', configuration: 'configured', client: 'running', tunnel: 'ready', paused: false, chatAuthorization: 'not-observed' },
    });
    const { page } = d1Page;
    try {
      await page.waitForFunction(() => __deviceMock.officialCalls.length === 1 && __deviceMock.diagnosticCalls.length === 1);
      await page.evaluate(() => {
        const orig = chrome.runtime.sendNativeMessage;
        window.__d1Trace = [];
        window.__d1Mode = 'pass';
        window.__d1FailedOnce = Object.create(null);
        chrome.runtime.sendNativeMessage = async (host, req) => {
          const tracked = ['runtime-status', 'official-tunnel-status', 'official-startup-status'].includes(req?.action);
          if (tracked) {
            window.__d1Trace.push({ action: req.action, host });
            if (window.__d1Mode === 'always-transport') {
              throw new Error('Native host has exited.');
            }
            if (window.__d1Mode === 'transient-once' && !window.__d1FailedOnce[req.action]) {
              window.__d1FailedOnce[req.action] = true;
              throw new Error('Native host has exited.');
            }
          }
          return orig(host, req);
        };
        window.__d1Mode = 'always-transport';
      });
      await page.locator('#checkRuntimeStatus').click();
      await page.waitForFunction(() => !document.querySelector('#checkRuntimeStatus').disabled);
      await page.clock.fastForward(1000);
      const manualRuntime = await page.evaluate(() => window.__d1Trace.filter(e => e.action === 'runtime-status'));
      assert.equal(manualRuntime.length, 2, 'manual runtime check sends one attempt per host');
      assert.equal(new Set(manualRuntime.map(e => e.host)).size, 2, 'manual runtime check never retries transport on same host');
      await page.evaluate(() => { window.__d1Trace = []; });
      await page.locator('#checkOfficialTunnelStatus').click();
      await page.waitForFunction(() => !document.querySelector('#checkOfficialTunnelStatus').disabled);
      await page.clock.fastForward(1000);
      const manualOfficial = await page.evaluate(() => window.__d1Trace.filter(e => e.action === 'official-tunnel-status'));
      assert.equal(manualOfficial.length, 2, 'manual official tunnel check sends one attempt per host');
      assert.equal(new Set(manualOfficial.map(e => e.host)).size, 2, 'manual official tunnel check never retries transport on same host');
      await page.evaluate(() => { window.__d1Trace = []; });
      await openDetails(page, '.startup-recovery');
      await page.locator('#checkOfficialStartup').click();
      await page.waitForFunction(() => !document.querySelector('#checkOfficialStartup').disabled);
      await page.clock.fastForward(1000);
      const manualStartup = await page.evaluate(() => window.__d1Trace.filter(e => e.action === 'official-startup-status'));
      assert.equal(manualStartup.length, 2, 'manual startup check sends one attempt per host');
      assert.equal(new Set(manualStartup.map(e => e.host)).size, 2, 'manual startup check never retries transport on same host');

      const [diagBefore, officialBefore] = await page.evaluate(() => {
        window.__d1Trace = [];
        window.__d1FailedOnce = Object.create(null);
        window.__d1Mode = 'transient-once';
        return [__deviceMock.diagnosticCalls.length, __deviceMock.officialCalls.length];
      });
      await page.clock.fastForward(15000);
      await page.clock.fastForward(400);
      await page.waitForFunction(n => __deviceMock.diagnosticCalls.length === n + 1, diagBefore);
      const runtimeRetry = await page.evaluate(() => window.__d1Trace.filter(e => e.action === 'runtime-status'));
      assert.equal(runtimeRetry.length, 2, 'automatic poll retries transient transport once on same host');
      assert.equal(runtimeRetry[0].host, runtimeRetry[1].host);

      await page.clock.fastForward(60000);
      await page.clock.fastForward(400);
      await page.waitForFunction(n => __deviceMock.officialCalls.length === n + 1 && document.querySelector('#officialTunnel').textContent === 'Ready', officialBefore);
      const officialRetry = await page.evaluate(() => window.__d1Trace.filter(e => e.action === 'official-tunnel-status'));
      assert.equal(officialRetry.length, 2, 'automatic official poll retries transient transport once on same host');
      assert.equal(officialRetry[0].host, officialRetry[1].host);
      assert.deepEqual(d1Page.errors, []);
      pass('automatic runtime/official polls retry transient transport once on same host while manual checks remain single-attempt');
    } finally { await d1Page.context.close(); }
  }
  console.log(`Device UI: ${checks}/${checks} checks passed (synthetic only; no installed extension or native host).`);
} finally { await browser.close(); }
