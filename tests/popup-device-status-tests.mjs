import test from 'node:test';
import { reportedBridgeVersion } from '../bridge-origin.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { renderDeviceStatusLine, readDeviceTunnelState, renderStartupStatusLine, readDeviceStartupState } from '../popup-device-status.js';

const officialState = (overrides = {}) => Object.freeze({
  mcp: 'configured', mcpHealth: 'ready', configuration: 'configured', client: 'running',
  tunnel: 'ready', paused: false, chatAuthorization: 'not-observed', ...overrides,
});

test('popup device status line starts unobserved in both languages', () => {
  assert.equal(renderDeviceStatusLine(null, 'en'), 'Not observed');
  assert.equal(renderDeviceStatusLine(undefined, 'zh_CN'), '未观测');
  assert.equal(renderDeviceStatusLine({ status: 'idle' }, 'en'), 'Not observed');
});

test('popup device status line renders checking and permission-degraded states without touching the bridge', () => {
  assert.equal(renderDeviceStatusLine({ status: 'checking' }, 'zh_CN'), '正在检查');
  assert.equal(renderDeviceStatusLine({ status: 'checking' }, 'en'), 'Checking');
  assert.equal(renderDeviceStatusLine({ status: 'notPermitted' }, 'zh_CN'), '未授权本机桥接');
  assert.equal(renderDeviceStatusLine({ status: 'notPermitted' }, 'en'), 'Native bridge not permitted');
  assert.equal(renderDeviceStatusLine({ status: 'unavailable', reason: 'host-absent' }, 'zh_CN'), '未知：未找到本机桥接');
  assert.equal(renderDeviceStatusLine({ status: 'unavailable', reason: 'host-absent' }, 'en'), 'Unknown: native host absent');
  assert.equal(renderDeviceStatusLine({ status: 'unavailable' }, 'en'), 'Unknown: native bridge unavailable');
});

test('popup device status line renders the full observed official state in both languages', () => {
  assert.equal(
    renderDeviceStatusLine({ status: 'observed', state: officialState() }, 'zh_CN'),
    'MCP 已配置 · 健康就绪 · 隧道配置已配置 · 客户端运行中 · 官方隧道就绪 · 未暂停 · 对话授权未观测');
  assert.equal(
    renderDeviceStatusLine({ status: 'observed', state: officialState() }, 'en'),
    'MCP configured · health ready · tunnel configuration configured · client running · official tunnel ready · not paused · chat authorization not observed');
});

test('popup device status line degrades every abnormal enum instead of echoing it', () => {
  const zh = renderDeviceStatusLine({ status: 'observed', state: officialState({
    mcp: 'missing', mcpHealth: 'failed', configuration: 'invalid', client: 'ambiguous',
    tunnel: 'unreachable', paused: true,
  }) }, 'zh_CN');
  assert.equal(zh, 'MCP 配置缺失 · 健康失败 · 隧道配置无效 · 客户端多实例歧义 · 官方隧道不可达 · 已暂停 · 对话授权未观测');
  const nonsense = renderDeviceStatusLine({ status: 'observed', state: officialState({ tunnel: 'SYNTHETIC-PRIVATE-TEXT' }) }, 'en');
  assert.doesNotMatch(nonsense, /SYNTHETIC/);
  assert.match(nonsense, /official tunnel unknown/);
  assert.equal(renderDeviceStatusLine({ status: 'nonsense' }, 'en'), 'Not observed');
});

const fakeRuntime = ({ granted = true, response, throws = false } = {}) => {
  const fake = {
    permissionCalls: [], nativeCalls: [],
    permissions: {},
    async sendNativeMessage(host, request) {
      fake.nativeCalls.push([host, structuredClone(request)]);
      if (throws) throw new Error('channel error');
      return typeof response === 'function' ? response(request) : response;
    },
    async sendMessage() { return {}; },
  };
  fake.permissions.contains = async ({ permissions }) => { fake.permissionCalls.push([...permissions]); return granted; };
  return fake;
};

test('readDeviceTunnelState asks no permission and sends no native message when nativeMessaging is absent', async () => {
  const runtime = fakeRuntime({ granted: false });
  assert.deepEqual(await readDeviceTunnelState(runtime), { status: 'notPermitted' });
  assert.deepEqual(runtime.permissionCalls, [['nativeMessaging']]);
  assert.equal(runtime.nativeCalls.length, 0);
});

test('readDeviceTunnelState sends exactly one read-only official-tunnel-status request and returns the observed state', async () => {
  const runtime = fakeRuntime({ response: request => ({
    version: 1, id: request.id, action: 'official-tunnel-status', ok: true, state: officialState(),
  }) });
  const result = await readDeviceTunnelState(runtime);
  assert.equal(result.status, 'observed');
  assert.deepEqual({ ...result.state }, officialState());
  assert.equal(runtime.nativeCalls.length, 1);
  assert.equal(runtime.nativeCalls[0][0], 'com.agentcontinue.device_control');
  assert.deepEqual(runtime.nativeCalls[0][1], { version: 1, id: runtime.nativeCalls[0][1].id, action: 'official-tunnel-status' });
});

test('popup does not render an unknown pause state as not paused in either language', async () => {
  const runtime = fakeRuntime({ response: request => ({
    version: 1, id: request.id, action: request.action, ok: true,
    state: officialState({ mcp: 'invalid', mcpHealth: 'unknown', configuration: 'invalid', tunnel: 'unknown', paused: null }),
  }) });
  const view = await readDeviceTunnelState(runtime);
  assert.equal(view.status, 'observed');
  assert.deepEqual(renderDeviceStatusLine(view, 'zh_CN').split(' · ').slice(-3),
    ['官方隧道未知', '暂停状态未知', '对话授权未观测']);
  assert.deepEqual(renderDeviceStatusLine(view, 'en').split(' · ').slice(-3),
    ['official tunnel unknown', 'pause state unknown', 'chat authorization not observed']);
});

test('readDeviceTunnelState fails closed to bridge-unavailable reasons without throwing', async () => {
  assert.deepEqual(await readDeviceTunnelState(fakeRuntime({ throws: true })),
    { status: 'unavailable', reason: 'bridge' });
  const wrongAction = fakeRuntime({ response: request => ({
    version: 1, id: request.id, action: 'runtime-status', ok: true, state: officialState(),
  }) });
  assert.deepEqual(await readDeviceTunnelState(wrongAction), { status: 'unavailable', reason: 'bridge' });
  const missingMethod = fakeRuntime(); delete missingMethod.sendNativeMessage;
  assert.deepEqual(await readDeviceTunnelState(missingMethod), { status: 'unavailable' });
  assert.deepEqual(await readDeviceTunnelState(undefined), { status: 'notPermitted' });
});

const read = file => fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');

test('popup unifies Windows connector status and maintenance prompt without legacy nativeMessaging controls', () => {
  const html = read('popup.html');
  const card = html.match(/<section class="card" id="bridgeStatusCard">[\s\S]*?<\/section>/);
  assert.ok(card, 'bridgeStatusCard section not found');
  assert.match(card[0], /id="bridgeSummaryState"/);
  assert.match(card[0], /id="openConnectWizard"/);
  assert.doesNotMatch(html, /id="manageDevices"|id="setupWindows"|id="checkDeviceMcp"|id="deviceMcpState"|id="deviceStartupState"/);
  assert.doesNotMatch(card[0], /(?:install|silent|exec|powershell)/i,
    'the popup bridge card must stay read-only: only open the full-tab connect wizard');
});

test('popup reads bridge summary/logs strictly read-only on open and never requests permissions', () => {
  const popup = read('popup.js');
  assert.match(popup, /function refreshBridgeSummaryAndLogs\(\)[\s\S]*?chrome\.permissions\?\.contains\?\.\(\{ origins: \[BRIDGE_HOST_PATTERN_POPUP\] \}\)/);
  assert.match(popup, /refreshBridgeSummaryAndLogs\(\);/, 'the read-only bridge summary refresh must be invoked at startup');
  const start = popup.indexOf('async function refreshBridgeSummaryAndLogs');
  const end = popup.indexOf('function paint(', start);
  assert.ok(start >= 0 && end > start, 'refreshBridgeSummaryAndLogs slice not found');
  assert.doesNotMatch(popup.slice(start, end), /permissions\.request\(/,
    'refreshBridgeSummaryAndLogs must stay strictly read-only without requesting permissions');
  assert.doesNotMatch(popup, /permissions\.request\([^)]*(?:127\.0\.0\.1|nativeMessaging)/,
    'popup.js must never request localhost bridge or nativeMessaging permissions');
  assert.doesNotMatch(popup, /nativeMessaging|popup-device-status\.js/,
    'popup.js must stay 100% CWS-pure with zero nativeMessaging imports');
});

function popupBridgeFixture(acBridgeHealth) {
  const popup = read('popup.js');
  const start = popup.indexOf('function setConnectStatusDot');
  const end = popup.indexOf('function paint(', start);
  assert.ok(start >= 0 && end > start, 'popup bridge rendering slice not found');

  // Refreshes clear stale telemetry, then render it again for a fresh reply.
  // The two renderers live outside the bridge slice. Use their real
  // missing-card paths so a renamed or missing dependency fails here.
  const healthStart = popup.indexOf('function renderHostPressurePill()');
  const healthEnd = popup.indexOf('async function refreshTelemetrySummary()', healthStart);
  assert.ok(healthStart > end && healthEnd > healthStart, 'memory renderer not found');

  const classes = new Set();
  const button = id => ({
    id, textContent: '',
    addEventListener(type, handler) {
      if (type === 'click') this.click = () => handler({ currentTarget: this });
    },
  });
  const nodes = {
    bridgeSummaryState: { textContent: '' },
    bridgeLogsEmptyText: { textContent: '' },
    bridgeLogsUnpaired: { hidden: true },
    bridgeLogsBody: { hidden: true },
    openConnectWizard: button('openConnectWizard'),
    connectComputer: button('connectComputer'),
    openConnectFromLogs: button('openConnectFromLogs'),
    connectStatusDot: {
      hidden: true,
      classList: {
        add: name => classes.add(name),
        remove: (...names) => names.forEach(name => classes.delete(name)),
      },
    },
  };
  const requests = [];
  const responses = [];
  const origin = 'https://bridge.invalid';
  const context = createContext({
    $: id => nodes[id] ?? null,
    reportedBridgeVersion,
    cachedBridgeHealth: null, bridgeHealthRevision: 0,
    t: (key, ...values) => Array.isArray(key) ? String.raw({ raw: key }, ...values) : key,
    chrome: {
      storage: { local: { get: async () => ({ acExtToken: 'fixture', acBridgeHealth }) } },
      permissions: { contains: async () => true },
    },
    BRIDGE_ORIGIN_POPUP: origin,
    BRIDGE_HOST_PATTERN_POPUP: origin + '/*',
    getDeclaredBridgeHostPatterns: () => [origin + '/*'],
    getSupportedBridgePorts: () => [39140],
    AbortSignal: { timeout: () => undefined },
    fetch: async (url, options) => {
      requests.push([options.method, new URL(url).pathname]);
      return responses.shift();
    },
  });
  runInContext(popup.slice(healthStart, healthEnd), context,
    { filename: 'popup.js', lineOffset: popup.slice(0, healthStart).split('\n').length - 1 });
  const refresh = runInContext(popup.slice(start, end) + '\nrefreshBridgeSummaryAndLogs', context,
    { filename: 'popup.js', lineOffset: popup.slice(0, start).split('\n').length - 1 });

  return {
    ...nodes, context,
    async render(response) {
      const index = requests.length;
      responses.push(response);
      await refresh();
      assert.deepEqual(requests[index], ['POST', '/ext/logs']);
    },
    assertNotReady() {
      assert.ok(nodes.bridgeSummaryState.textContent.trim(), 'expected a rendered status');
      assert.doesNotMatch(nodes.bridgeSummaryState.textContent, /已连接|(?<!未)就绪|调用已验证/);
      assert.notEqual(nodes.openConnectWizard.textContent, '继续配置 ChatGPT');
      assert.equal(classes.has('ok'), false, 'must not retain a green connection dot');
    },
  };
}

function openaiLogs(pausedBy) {
  const data = {
    paused: pausedBy === 'root',
    ok: true, tunnelMode: 'openai', audit: [],
    officialProfile: { valid: true, tunnelId: 'tunnel_fixture' },
    security: { paused: pausedBy === 'security' },
    capabilities: { activeTools: 18, paused: pausedBy === 'capabilities' },
    layers: {
      L3_transport: { anyChannelReady: true, openaiTunnel: { ready: true } },
      L6_revocation: { paused: pausedBy === 'L6_revocation' },
    },
  };
  return { ok: true, status: 200, json: async () => data };
}

test('diagnostic export respects explicit not-ready, pauses and unknown version', () => {
  const source = read('popup.js');
  const summary = runInContext(source.slice(source.indexOf('function bridgeChannelState'), source.indexOf('let bridgeRefreshId')) + '\nbuildBridgeSummaryMarkdown', createContext({ reportedBridgeVersion }));
  const data = { tunnelHealth: { ready: false, healthy: true } };
  assert.match(summary(data), /Ready: false/);
  assert.doesNotMatch(summary(data), /Bridge v/);
  delete data.tunnelHealth.ready;
  assert.match(summary(data), /Ready: true/);
  assert.match(summary({ ...data, security: { paused: true } }), /Ready: false/);
  for (const flag of ['paused','ambiguous']) {
    assert.match(summary({ tunnelMode:'openai', officialProfile:{valid:true},
      tunnelHealth:{ready:true, healthy:true, [flag]:true},
      layers:{L3_transport:{openaiTunnel:{ready:true}}} }), /Ready: false/);
  }
});

test('popup distinguishes local OpenAI tunnel readiness from a verified ChatGPT call', async () => {
  const ui = popupBridgeFixture();
  await ui.render(openaiLogs());
  assert.match(ui.bridgeSummaryState.textContent, /本机工具：18/);
  assert.match(ui.bridgeSummaryState.textContent, /ChatGPT 调用未验证/);
  assert.doesNotMatch(ui.bridgeSummaryState.textContent, /26/);
  assert.equal(ui.openConnectWizard.textContent, '继续配置 ChatGPT');
});

test('popup clears conflicting OpenAI identity and recovers when the IDs agree', async () => {
  const ui = popupBridgeFixture();
  const response = openaiLogs();
  const data = await response.json();
  await ui.render(response);
  data.oneClick = { tunnelId: 'different' };
  await ui.render(response);
  ui.assertNotReady();
  data.oneClick.tunnelId = data.officialProfile.tunnelId;
  await ui.render(response);
  assert.equal(ui.openConnectWizard.textContent, '继续配置 ChatGPT');
});

for (const source of ['root', 'security', 'capabilities', 'L6_revocation']) {
  test(`popup clears ChatGPT setup and readiness when ${source} reports a pause`, async () => {
    const ui = popupBridgeFixture();
    await ui.render(openaiLogs());
    await ui.render(openaiLogs(source));
    assert.match(ui.bridgeSummaryState.textContent, /暂停/);
    ui.assertNotReady();
  });
}

test('popup clears the last successful logs when the next bridge request fails', async () => {
  const ui = popupBridgeFixture();
  const response = openaiLogs();
  await ui.render(response);
  const logs = () => runInContext('lastBridgeLogsData', ui.context);
  assert.equal(logs(), await response.json());
  await ui.render({ ok: false, status: 503 });
  assert.equal(logs(), null);
  ui.assertNotReady();
});

test('popup does not claim cached bridge success after a 503', async () => {
  const ui = popupBridgeFixture({ state: 'ok', activeTools: 18 });
  await ui.render({ ok: false, status: 503 });
  ui.assertNotReady();
});

test('popup replaces stale pairing hints on offline and invalid log responses', async () => {
  const ui = popupBridgeFixture();
  for (const [response, hint] of [
    [{ status: 401 }, /重新配对/],
    [null, /未响应/],
    [{ status: 503 }, /日志暂不可用/],
    [{ status: 403 }, /重新配对/],
    [{ ok: true, json: async () => { throw new SyntaxError(); } }, /日志暂不可用/],
  ]) {
    await ui.render(response);
    ui.assertNotReady();
    assert.equal(ui.bridgeLogsUnpaired.hidden, false);
    assert.match(ui.bridgeLogsEmptyText.textContent, hint);
    assert.equal(ui.bridgeLogsBody.hidden, true);
  }
  await ui.render(openaiLogs());
  assert.equal(ui.bridgeLogsUnpaired.hidden, true);
  assert.equal(ui.bridgeLogsBody.hidden, false);
});

test('popup ignores a slow successful response after a newer pause', async () => {
  const ui = popupBridgeFixture();
  const reading = Promise.withResolvers();
  const body = Promise.withResolvers();
  const older = ui.render({ ok: true, status: 200, json: () => {
    reading.resolve();
    return body.promise;
  } });
  await reading.promise;
  await ui.render(openaiLogs('security'));
  const paused = ui.bridgeSummaryState.textContent;
  assert.match(paused, /暂停/);
  body.resolve(await openaiLogs().json());
  await older;
  assert.equal(ui.bridgeSummaryState.textContent, paused);
  ui.assertNotReady();
});

test('popup wires maintenance prompt card, bridge logs card, and fixture whitelists cleanly', () => {
  const popup = read('popup.js');
  const html = read('popup.html');
  assert.match(html, /id="maintenancePromptCard"[\s\S]*?id="maintenancePromptPreview"[\s\S]*?id="copyMaintenancePrompt"[\s\S]*?id="fillMaintenancePrompt"/);
  assert.match(html, /id="bridgeLogsCard"[\s\S]*?id="bridgeLogBadge"[\s\S]*?id="bridgeEventList"[\s\S]*?id="bridgeAuditList"/);
  assert.match(popup, /const editableButtons = \[[^\]]*'fillMaintenancePrompt'/);
  assert.match(popup, /if \(!canEdit\(\)\) return;/);
  const uiFixture = read('tests/ui-v2-tests.mjs');
  assert.match(uiFixture, /'connect\.html'/);
  assert.match(uiFixture, /'popup-device-status\.js'/);
  const pkg = JSON.parse(read('package.json'));
  assert.match(pkg.scripts.check, /node --check popup-device-status\.js/);
  assert.match(pkg.scripts.check, /node --check bridge\/bridge-events\.mjs/);
});

const officialStartupState = (overrides = {}) => Object.freeze({
  enabled: 'enabled', task: 'not-observed', entry: 'ready', mechanism: 'startup-folder',
  helper: 'valid', profile: 'bound', user: 'current', ...overrides,
});

test('popup startup recovery line starts unobserved in both languages and covers the degraded read states', () => {
  assert.equal(renderStartupStatusLine(null, 'en'), 'Not observed');
  assert.equal(renderStartupStatusLine(undefined, 'zh_CN'), '未观测');
  assert.equal(renderStartupStatusLine({ status: 'checking' }, 'zh_CN'), '正在检查');
  assert.equal(renderStartupStatusLine({ status: 'checking' }, 'en'), 'Checking');
  assert.equal(renderStartupStatusLine({ status: 'notPermitted' }, 'zh_CN'), '未授权本机桥接');
  assert.equal(renderStartupStatusLine({ status: 'unavailable', reason: 'host-absent' }, 'zh_CN'), '未知：未找到本机桥接');
  assert.equal(renderStartupStatusLine({ status: 'nonsense' }, 'en'), 'Not observed');
});

test('popup startup recovery line renders the observed restart self-recovery state in both languages', () => {
  assert.equal(
    renderStartupStatusLine({ status: 'observed', state: officialStartupState() }, 'zh_CN'),
    '重启自恢复 已启用 · 计划任务 未观测 · 启动入口 就绪 · 恢复方式 启动文件夹 · 登录助手 有效 · 配置档案 已绑定 · 登录用户 当前');
  assert.equal(
    renderStartupStatusLine({ status: 'observed', state: officialStartupState() }, 'en'),
    'restart recovery enabled · task not observed · startup entry ready · mechanism startup folder · login helper valid · profile bound · user current');
});

test('popup startup recovery line degrades every abnormal enum instead of echoing it', () => {
  const zh = renderStartupStatusLine({ status: 'observed', state: officialStartupState({
    enabled: 'disabled', task: 'conflict', entry: 'conflict', mechanism: 'conflict',
    helper: 'missing', profile: 'revoked', user: 'mismatch',
  }) }, 'zh_CN');
  assert.equal(zh, '重启自恢复 已停用 · 计划任务 冲突 · 启动入口 冲突 · 恢复方式 冲突 · 登录助手 缺失 · 配置档案 已撤销 · 登录用户 不匹配');
  const nonsense = renderStartupStatusLine({ status: 'observed', state: officialStartupState({ mechanism: 'SYNTHETIC-PRIVATE-TEXT' }) }, 'en');
  assert.doesNotMatch(nonsense, /SYNTHETIC/);
  assert.match(nonsense, /mechanism unknown/);
  const noUnknown = renderStartupStatusLine({ status: 'observed', state: officialStartupState({ helper: 'SYNTHETIC-PRIVATE-TEXT' }) }, 'zh_CN');
  assert.doesNotMatch(noUnknown, /SYNTHETIC/);
  assert.match(noUnknown, /登录助手 未知/);
});

test('readDeviceStartupState sends exactly one read-only official-startup-status request and returns the observed state', async () => {
  const runtime = fakeRuntime({ response: request => ({
    version: 1, id: request.id, action: 'official-startup-status', ok: true, state: officialStartupState(),
  }) });
  const result = await readDeviceStartupState(runtime);
  assert.equal(result.status, 'observed');
  assert.deepEqual({ ...result.state }, officialStartupState());
  assert.equal(runtime.nativeCalls.length, 1);
  assert.equal(runtime.nativeCalls[0][0], 'com.agentcontinue.device_control');
  assert.deepEqual(runtime.nativeCalls[0][1], { version: 1, id: runtime.nativeCalls[0][1].id, action: 'official-startup-status' });
});

test('readDeviceStartupState asks no permission when nativeMessaging is absent and fails closed without throwing', async () => {
  const denied = fakeRuntime({ granted: false });
  assert.deepEqual(await readDeviceStartupState(denied), { status: 'notPermitted' });
  assert.equal(denied.nativeCalls.length, 0, 'a denied permission must not reach the bridge at all');
  assert.deepEqual(await readDeviceStartupState(fakeRuntime({ throws: true })), { status: 'unavailable', reason: 'bridge' });
  const wrongAction = fakeRuntime({ response: request => ({
    version: 1, id: request.id, action: 'official-runtime-repair', ok: true, state: officialStartupState(),
  }) });
  assert.deepEqual(await readDeviceStartupState(wrongAction), { status: 'unavailable', reason: 'bridge' });
  const notOk = fakeRuntime({ response: request => ({
    version: 1, id: request.id, action: 'official-startup-status', ok: false, state: officialStartupState(),
  }) });
  assert.deepEqual(await readDeviceStartupState(notOk), { status: 'unavailable', reason: 'bridge' });
  const drifted = fakeRuntime({ response: request => ({
    version: 1, id: request.id, action: 'official-startup-status', ok: true,
    state: { ...officialStartupState(), mechanism: 'task-scheduler-extra' },
  }) });
  assert.deepEqual(await readDeviceStartupState(drifted), { status: 'unavailable', reason: 'bridge' });
  const missingMethod = fakeRuntime(); delete missingMethod.sendNativeMessage;
  assert.deepEqual(await readDeviceStartupState(missingMethod), { status: 'unavailable' });
  assert.deepEqual(await readDeviceStartupState(undefined), { status: 'notPermitted' });
});

test('popup routes only the ready ChatGPT setup button to wizard step 3', async () => {
  const html = read('popup.html');
  assert.match(html, /id="connectComputer"[\s\S]*?id="connectStatusDot"/);
  const promptSection = html.match(/<section id="panel-prompt"[\s\S]*?<\/section>\s*<section id="panel-settings"/);
  assert.ok(promptSection, 'prompt panel section not found');
  assert.ok(promptSection[0].lastIndexOf('id="maintenancePromptCard"') > promptSection[0].indexOf('class="card template-card"'),
    'maintenancePromptCard must sit at the bottom of the Prompt tab');
  const popup = read('popup.js');
  assert.match(popup, /renderMaintenancePromptCard\(\)/);
  const start = popup.indexOf('async function openConnectWizardPage');
  const end = popup.indexOf("$('copyMaintenancePrompt')", start);
  assert.ok(start >= 0 && end > start, 'popup wizard click handlers not found');

  const ui = popupBridgeFixture();
  const opened = [];
  ui.context.chrome.runtime = { getURL: path => path };
  ui.context.loaded = false;
  ui.context.openExtensionPage = path => opened.push(path);
  runInContext(popup.slice(start, end), ui.context);

  await ui.render(openaiLogs());
  await ui.connectComputer.click();
  await ui.openConnectFromLogs.click();
  await ui.openConnectWizard.click();
  await ui.render(openaiLogs('security'));
  await ui.openConnectWizard.click();
  assert.deepEqual(opened, ['connect.html', 'connect.html', 'connect.html#cardStep3', 'connect.html']);
});

test('readDeviceTunnelState and readDeviceStartupState fall back to device_wake on pre-timeout rejection only', async () => {
  for (const [reader, action, sampleState] of [
    [readDeviceTunnelState, 'official-tunnel-status', officialState()],
    [readDeviceStartupState, 'official-startup-status', officialStartupState()],
  ]) {
    const wakeFallback = fakeRuntime({
      async sendNativeMessage(host, request) {
        if (host === 'com.agentcontinue.device_control') throw new Error('Specified native messaging host not found.');
        assert.equal(host, 'com.agentcontinue.device_wake');
        return { version: 1, id: request.id, action, ok: true, state: sampleState };
      },
    });
    const res = await reader({
      ...wakeFallback,
      async sendNativeMessage(host, request) {
        wakeFallback.nativeCalls.push([host, structuredClone(request)]);
        if (host === 'com.agentcontinue.device_control') throw new Error('Specified native messaging host not found.');
        return { version: 1, id: request.id, action, ok: true, state: sampleState };
      },
    });
    assert.equal(res.status, 'observed');
    assert.deepEqual(wakeFallback.nativeCalls.map(([h]) => h), [
      'com.agentcontinue.device_control',
      'com.agentcontinue.device_wake',
    ]);
  }

  const timedOutCalls = [];
  const timedOutRuntime = {
    permissions: { async contains() { return true; } },
    sendNativeMessage(host, request) {
      timedOutCalls.push([host, request.action]);
      return new Promise(() => {});
    },
  };
  assert.deepEqual(await readDeviceTunnelState(timedOutRuntime, 25), { status: 'unavailable', reason: 'bridge' });
  assert.deepEqual(timedOutCalls, [['com.agentcontinue.device_control', 'official-tunnel-status']]);

  const invalidCalls = [];
  const invalidRuntime = {
    permissions: { async contains() { return true; } },
    async sendNativeMessage(host, request) {
      invalidCalls.push([host, request.action]);
      return { version: 1, id: 'wrong', action: request.action, ok: true, state: officialState() };
    },
  };
  assert.deepEqual(await readDeviceStartupState(invalidRuntime), { status: 'unavailable', reason: 'bridge' });
  assert.deepEqual(invalidCalls, [['com.agentcontinue.device_control', 'official-startup-status']]);
});
