import { createTranslator, initializeLanguage, setLanguage, getLanguage, subscribeLanguage } from './i18n.js';
import catalog from './i18n-popup.js';

const translate = createTranslator(catalog);
// Only the two live message destinations retain translation recipes.
const messageRecipes = new Map();
let lastTranslation = null;
function t(key, ...values) {
  const message = translate(key, ...values);
  lastTranslation = { message, render: () => translate(key, ...values) };
  return message;
}
await initializeLanguage();

import { BUNDLE_VERSION, DEFAULT_CONFIG, isSupportedSiteOrigin, normalizeUrl, readConfig, siteKindFromUrl, validateTarget } from './config.js';
import { reportedBridgeVersion } from './bridge-origin.mjs';
import { DEFAULT_BRIDGE_ORIGIN, discoverBridgeOrigin, getDeclaredBridgeHostPattern, getDeclaredBridgeHostPatterns, getSupportedBridgePorts } from './bridge-origin.mjs';
import { importPromptFile, SUPPORTED_ACCEPT } from './file-import.js';
import { buildActivityExport, readExportHealth } from './activity-export.js';
import { sanitizeDeliveryDiagnostics } from './delivery-diagnostics.js';

const $ = id => document.getElementById(id);
const clone = value => structuredClone(value);
const request = message => chrome.runtime.sendMessage(message);
const DEFAULT_DECISION_POLICY_FALLBACK = Object.freeze({
  enabled: false,
  allowLocalFallback: false,
  allowContinueInvestigation: false,
  allowContinueDev: false,
  releasePolicy: 'ask',
  blockOtherAccountSubmit: true,
});
const SAFE_DECISION_POLICY_PRESET = Object.freeze({
  enabled: true,
  allowLocalFallback: true,
  allowContinueInvestigation: true,
  allowContinueDev: true,
  releasePolicy: 'ask',
  blockOtherAccountSubmit: true,
});
function isSafeDecisionPolicyPreset(policy) {
  return policy.enabled === true
    && policy.allowLocalFallback === true
    && policy.allowContinueInvestigation === true
    && policy.allowContinueDev === true
    && policy.releasePolicy === 'ask'
    && policy.blockOtherAccountSubmit === true;
}
const TASK_ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
const AGENT_RUNTIME_STATES_SET = new Set([
  'idle', 'working', 'waiting-decision', 'waiting-approval', 'waiting-takeover',
  'verifying-recovery', 'still-blocked', 'waiting-auth', 'waiting-human', 'completed', 'unknown',
]);
const BANNER_AGENT_STATES = new Set([
  'waiting-decision', 'waiting-approval', 'waiting-takeover',
  'verifying-recovery', 'still-blocked', 'waiting-auth', 'waiting-human',
]);
const isValidTaskId = value => typeof value === 'string' && (value === '' || TASK_ID_PATTERN.test(value));
function sameJsonValue(a, b) {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((item, index) => sameJsonValue(item, b[index]));
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  return keysA.length === keysB.length && keysA.every(key => Object.hasOwn(b, key) && sameJsonValue(a[key], b[key]));
}
function normalizeDecisionPolicy(value) {
  const base = DEFAULT_CONFIG.decisionPolicy ?? DEFAULT_DECISION_POLICY_FALLBACK;
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : base.enabled,
    allowLocalFallback: typeof raw.allowLocalFallback === 'boolean' ? raw.allowLocalFallback : base.allowLocalFallback,
    allowContinueInvestigation: typeof raw.allowContinueInvestigation === 'boolean' ? raw.allowContinueInvestigation : base.allowContinueInvestigation,
    allowContinueDev: typeof raw.allowContinueDev === 'boolean' ? raw.allowContinueDev : base.allowContinueDev,
    releasePolicy: ['ask', 'allow-after-verified'].includes(raw.releasePolicy) ? raw.releasePolicy : base.releasePolicy,
    blockOtherAccountSubmit: typeof raw.blockOtherAccountSubmit === 'boolean' ? raw.blockOtherAccountSubmit : base.blockOtherAccountSubmit,
  };
}
function formatElapsedMmSs(sinceAt, now = Date.now()) {
  if (!Number.isFinite(sinceAt) || sinceAt <= 0) return '00:00';
  const totalSec = Math.max(0, Math.floor((now - sinceAt) / 1000));
  return `${String(Math.floor(totalSec / 60)).padStart(2, '0')}:${String(totalSec % 60).padStart(2, '0')}`;
}
function resolveAgentStatus(job) {
  const raw = job?.agentStatus && typeof job.agentStatus === 'object' ? job.agentStatus : null;
  let state = AGENT_RUNTIME_STATES_SET.has(raw?.state) ? raw.state : '';
  if (!state) {
    if (!job?.enabled) {
      state = job?.needsAttention && ['oauth-required', 'captcha-required', 'session-expired'].includes(job?.lastDiagnosticCode)
        ? 'waiting-auth'
        : (job?.needsAttention && job?.lastDiagnosticCode === 'decision-still-blocked' ? 'still-blocked' : 'idle');
    } else if (job.lastDiagnosticCode === 'approval-required') state = 'waiting-approval';
    else if (job.lastDiagnosticCode === 'takeover-needed') state = 'waiting-takeover';
    else if (job.lastDiagnosticCode === 'hold-human-only') state = 'waiting-human';
    else if (['oauth-required', 'captcha-required', 'session-expired'].includes(job.lastDiagnosticCode)) state = 'waiting-auth';
    else if (job.lastDiagnosticCode === 'decision-still-blocked') state = 'still-blocked';
    else if (job.lastDiagnosticCode === 'decision-required' || job.lastDiagnosticCode === 'decision-blocked-safety') state = 'waiting-decision';
    else if (job.needsAttention || ['waiting', 'blocked', 'unknown'].includes(job.phase)) state = 'waiting-approval';
    else state = 'working';
  }
  return {
    state,
    requestType: typeof raw?.requestType === 'string' ? raw.requestType : 'none',
    policyOutcome: typeof raw?.policyOutcome === 'string' ? raw.policyOutcome : 'none',
    sinceAt: Number.isFinite(raw?.sinceAt) && raw.sinceAt > 0 ? raw.sinceAt : null,
    decisionFingerprint: typeof raw?.decisionFingerprint === 'string' ? raw.decisionFingerprint : '',
    recoveryStep: typeof raw?.recoveryStep === 'string' ? raw.recoveryStep : '',
    lastVerifiedAt: Number.isFinite(raw?.lastVerifiedAt) ? raw.lastVerifiedAt : null,
  };
}
const fallbackConfig = {
  ...DEFAULT_CONFIG, intervalMinutes: DEFAULT_CONFIG.intervalMinutes ?? 20,
  mode: 'repeat', queue: [], scheduleMode: 'interval', keepAwake: false,
  autoAllow: false, autoAllowPromptFallback: false, autoAuthorizeTakeover: false, unlimitedTakeover: false, autoContinueGeneration: false, fullAutoApproval: false, takeoverReply: '',
  startImmediately: false, waitForIdle: false, sendMethod: 'auto',
  quietHours: { enabled: false, start: '23:00', end: '07:00' },
  decisionPolicy: clone(DEFAULT_CONFIG.decisionPolicy ?? DEFAULT_DECISION_POLICY_FALLBACK),
  taskId: DEFAULT_CONFIG.taskId ?? '',
};
const normalized = value => ({ ...clone(fallbackConfig), ...clone(value || {}),
  extensionPriority: true,
  queue: Array.isArray(value?.queue) ? clone(value.queue) : [],
  quietHours: { ...fallbackConfig.quietHours, ...(value?.quietHours || {}) },
  decisionPolicy: normalizeDecisionPolicy(value?.decisionPolicy),
  taskId: typeof value?.taskId === 'string' ? value.taskId : (DEFAULT_CONFIG.taskId ?? ''),
});
const parameters = new URLSearchParams(location.search);
const fullView = parameters.get('view') === 'full';
const initialTabId = Number(parameters.get('targetTabId'));
const initialTargetUrl = parameters.get('targetUrl');
const pinnedInitialTarget = Number.isInteger(initialTabId) && initialTabId > 0 && validateTarget(initialTargetUrl);
let selectedTabId = pinnedInitialTarget ? initialTabId : null;
let selectedTabUrl = pinnedInitialTarget ? normalizeUrl(initialTargetUrl) : null;
let explicitTargetSelection = parameters.has('targetTabId') || parameters.has('targetUrl');
let selectSavedTarget = fullView && !explicitTargetSelection;
let latestJob = null;
let draftConfig = normalized();
let persistedDraft = null;
let draftGeneration = null;
let draftRevision = null;
let draftSaveQueue = Promise.resolve();
let loaded = false;
let pendingAction = null;
let actionSequence = 0;
let startPreparation = null;
let importing = false;
let contentEpoch = 0;
let saveTimer;
let revealed = false;
let queueEditing = null;
let templates = [];
let templateRevision = 0;
let logs = [];
let deliveryDiagnostics = [];
let telemetrySummary = null;
let currentMemoryPolicy = null;
let memoryPolicyDirty = false;
let memoryPolicySaving = false;
let telemetrySummaryRequest = 0;
let cachedBridgeHealth = null;
let bridgeHealthRevision = 0;
let safeReloadBusy = false;
let safeReloadStatusState = null;
const SAFE_RELOAD_CODES = Object.freeze({
  ok: ['已安全重载当前标签页。', 'ok'],
  draft_present: ['未重载：检测到未发送草稿，请先处理草稿。', 'warn'],
  assistant_busy: ['未重载：Agent 正在回复中，请稍后再试。', 'warn'],
  modal_open: ['未重载：页面存在打开的对话框，请先关闭或处理。', 'warn'],
  in_flight: ['未重载：当前有发送任务正在执行。', 'warn'],
  tab_unavailable: ['未重载：目标标签页不可用、正在播放音频或未加载完成。', 'error'],
  stagger_deferred: ['未重载：主机正处于错峰保护期，请稍后重试。', 'warn'],
  preflight_failed: ['未重载：安全预检未通过，请稍后重试。', 'error'],
  task_not_found: ['未重载：未找到对应的绑定任务。', 'error'],
  reload_failed: ['未重载：标签页重载失败，请稍后重试。', 'error'],
});
const DEFAULT_MEMORY_POLICY_UI = Object.freeze({
  keepWarmMode: 'active-only',
  autoReleaseKeepWarmOnIdleMs: 120_000,
  maxTabHeapWarnMb: 768,
  maxTabHeapReloadMb: 0,
  maxDomNodesWarn: 15_000,
  maxDomNodesReload: 0,
  idleReloadCooldownMin: 30,
});
let diagnosticHealth = null;
let localDiagnosticHealth = null;
let sessionDiagnosticHealth = null;
let localDiagnosticHealthRevision = 0;
let sessionDiagnosticHealthRevision = 0;
let diagnosticHealthRequest = 0;
let diagnosticListRevision = 0;
let logRevision = 0;
let jobRevision = 0;
let stateRequest = 0;
let appliedStateRequest = 0;
let degradedDiagnosticHealth = null;
let diagnosticsReadUnconfirmed = false;
let targets = [];
let parallelTasks = [];
let activeTaskId = null;
let maxParallelTasks = 8;
let hasServerTasks = false;
let tasksRevision = 0;
let parallelAddOpen = false;
let parallelActionBusy = false;
let parallelTargetSignature = '';
let parallelListSignature = '';
let lastParallelSyncAt = 0;
let optionalSites = { gemini: false, claude: false };
let activePopupTab = null;
let permissionRequestInFlight = false;
let extUpdateState = null;
let extUpdateDismissedVersion = '';
let extUpdateBusy = false;
let lastObservedSwOutdated = false;
let lastObservedAnySending = false;
function detectSwSplitBrain(state) {
  const proto = typeof location?.protocol === 'string' ? location.protocol : '';
  if (proto !== 'chrome-extension:' && proto !== 'moz-extension:') {
    return { swOutdated: false, liveSwVersion: BUNDLE_VERSION, anySending: false };
  }
  const manifestObj = typeof chrome.runtime?.getManifest === 'function' ? chrome.runtime.getManifest() : null;
  if (manifestObj?.update_url || typeof chrome.runtime?.reload !== 'function') {
    return { swOutdated: false, liveSwVersion: manifestObj?.version || BUNDLE_VERSION, anySending: false };
  }
  const liveSwVersion = typeof state?.swVersion === 'string' && state.swVersion
    ? state.swVersion
    : (typeof manifestObj?.version === 'string' ? manifestObj.version : '');
  const anySending = state?.job?.phase === 'sending'
    || (Array.isArray(state?.tasks) && state.tasks.some(item => item?.phase === 'sending'));
  return {
    swOutdated: state?.swVersion !== BUNDLE_VERSION,
    liveSwVersion,
    anySending,
  };
}
const EXT_RELEASE_URL_RE_POPUP = /^https:\/\/github\.com\/Spartina-Technology\/agent-continue\/releases(?:\/tag\/v\d+\.\d+\.\d+|\/latest)?\/?$/i;
const optionalSiteOrigins = {
  gemini: 'https://gemini.google.com/*',
  claude: 'https://claude.ai/*',
};
let activePanel = 'task';
let targetSignature = '';
let queueSignature = '';
let currentSourceIdentity = null;
let showingTaskIdError = false;
const configFields = ['interval', 'maxSends', 'stopMarkers', 'preventDiscard', 'mode',
  'scheduleMode', 'startImmediately', 'waitForIdle', 'autoAllow', 'autoAllowPromptFallback', 'autoAuthorizeTakeover', 'unlimitedTakeover', 'autoContinueGeneration', 'takeoverReply', 'sendMethod', 'quietEnabled', 'quietStart', 'quietEnd',
  'decisionPolicyEnabled', 'policyAllowLocalFallback', 'policyAllowContinueInvestigation', 'policyAllowContinueDev', 'policyReleasePolicy', 'policyBlockOtherAccount', 'taskCorrelationId'];
const editableButtons = ['importPrompt', 'importQueue', 'addToQueue', 'loadTemplate', 'deleteTemplate', 'exportPromptTxt',
  'saveTemplate', 'importConfig', 'saveQueueItem', 'fillMaintenancePrompt'];
const eventLabels = () => ({
  started: t('任务已开始'), start: t('任务已开始'), resumed: t('已继续'), resume: t('已继续'),
  paused: t('已暂停'), pause: t('已暂停'), sent: t('发送已确认'), busy: t('等待 Agent'),
  'manual-sent': t('手动提交已确认'),
  draft: t('保留已有草稿'), unknown: t('本轮结果未知'), blocked: t('等待页面可用'),
  error: t('本轮未完成'), restored: t('已恢复任务'), recovered: t('已恢复任务'),
  unconfirmed: t('本轮结果未知'), 'reply-complete': t('回复已结束'), 'limit-reached': t('达到次数上限'),
  'queue-complete': t('队列已完成'), 'marker-reached': t('匹配停止标记'), 'target-closed': t('等待目标重开'),
  quiet: t('静默时段'), skipped: t('本轮跳过'), done: t('达到停止条件'), stopped: t('任务已停止'),
  'browser-restored': t('已从重启恢复'), 'takeover-replied': t('已回复接管授权'),
  'timing-diagnostics': t('只读计时诊断'), 'auto-allowed': t('自动确认权限'),
  'exception-detected': t('检测到未知对话框，需要手动检查。'),
  'bridge-heal': t('连接器自检'),
  'decision-detected': t('检测到决策卡片'),
  'policy-matched': t('命中决策策略'),
  'action-executed': t('已执行自动决策'),
  'decision-dismissed': t('决策卡片已消退'),
  'agent-resumed': t('Agent 已恢复推进'),
  'progress-observed': t('观测到新进展'),
  'action-executed-but-still-blocked': t('执行后仍处于阻塞'),
  'held-human-only': t('仅人工操作已保留'),
  'memory-threshold-warn': t('内存阈值告警'),
  'memory-idle-reload': t('空闲标签页重载'),
  'memory-reload-skipped': t('跳过空闲重载'),
  'keepwarm-acquired': t('已获取保活锁'),
  'keepwarm-released': t('已释放保活锁'),
  'tab-discarded': t('标签页已被丢弃'),
  'tab-frozen': t('标签页已冻结'),
  'telemetry-shed': t('遥测已裁剪'),
  'memory-safe-reload': t('手动安全重载'),
});

if (fullView) {
  document.body.classList.add('full');
  document.documentElement.classList.add('full');
}
$('promptFile').accept = SUPPORTED_ACCEPT;
$('queueFiles').accept = SUPPORTED_ACCEPT;

function setMessage(id, message) {
  if (lastTranslation?.message === message) messageRecipes.set(id, lastTranslation.render);
  else messageRecipes.delete(id);
  lastTranslation = null;
  $(id).textContent = message;
}
function tell(message, error = false) {
  setMessage('feedback', message);
  $('feedback').classList.toggle('error', error);
}
function safeFailure(error, fallback = t('操作未完成，请重试。')) {
  // Our parser and background return content-free errors. Never stringify an
  // imported object or include file text/name in diagnostics.
  if (typeof error?.message === 'string' && error.message.length < 600) {
    if (lastTranslation?.message !== error.message) lastTranslation = null;
    return error.message;
  }
  return fallback;
}
function canEdit() { return loaded && !latestJob?.enabled && !pendingAction && !startPreparation && !importing && !permissionRequestInFlight; }
function displayedConfig() { return latestJob?.enabled ? normalized(latestJob.config || latestJob) : draftConfig; }
function setField(id, value) { if ($(id).value !== String(value ?? '')) $(id).value = String(value ?? ''); }
function hidePrompt() {
  revealed = false;
  $('prompt').value = '';
  $('prompt').hidden = true;
  $('sealedPrompt').hidden = false;
  $('togglePrompt').textContent = latestJob?.enabled ? t('显示正文（只读）') : t('显示 / 编辑正文');
}
function closeQueueEditor() {
  queueEditing = null;
  $('queueText').value = '';
  $('queueName').value = '';
  $('queueEditor').hidden = true;
}
function showPanel(name, focus = false) {
  if (!['task', 'prompt', 'settings', 'logs'].includes(name)) return;
  if (activePanel === 'prompt' && name !== 'prompt') { hidePrompt(); closeQueueEditor(); }
  activePanel = name;
  for (const panel of ['task', 'prompt', 'settings', 'logs']) {
    $(`panel-${panel}`).hidden = panel !== name;
    $(`tab-${panel}`).setAttribute('aria-selected', String(panel === name));
    $(`tab-${panel}`).tabIndex = panel === name ? 0 : -1;
  }
  if (name === 'logs' || name === 'settings') {
    void refreshBridgeSummaryAndLogs();
  }
  heroArt?.setActive?.(name === 'task' && latestJob?.enabled === true);
  if (name === 'task') heroArt?.renderNow?.();
  document.querySelector('main').scrollTop = 0;
  if (focus) $(`tab-${name}`).focus();
  if (name === 'logs') {
    refresh();
    void refreshTelemetrySummary();
    if ($('browserPolicyDetails')?.open) void refreshBrowserPolicyStatus();
  }
}
function gatherConfig() {
  return {
    ...clone(draftConfig),
    intervalMinutes: Number($('interval').value),
    maxSends: Number($('maxSends').value),
    stopMarkers: $('stopMarkers').value.split(/\r?\n/).map(value => value.trim()).filter(Boolean),
    preventDiscard: $('preventDiscard').checked,
    mode: $('mode').value,
    scheduleMode: $('scheduleMode').value,
    startImmediately: $('startImmediately').checked,
    waitForIdle: $('waitForIdle').checked,
    autoAllow: $('autoAllow').checked,
    autoAllowPromptFallback: $('autoAllowPromptFallback').checked,
    autoAuthorizeTakeover: $('autoAuthorizeTakeover').checked,
    unlimitedTakeover: $('unlimitedTakeover').checked,
    autoContinueGeneration: $('autoContinueGeneration').checked,
    fullAutoApproval: $('taskFullAutoApproval')?.checked === true,
    takeoverReply: $('takeoverReply').value,
    sendMethod: $('sendMethod').value,
    keepAwake: $('keepAwake').checked,
    quietHours: { enabled: $('quietEnabled').checked, start: $('quietStart').value, end: $('quietEnd').value },
    decisionPolicy: {
      enabled: $('decisionPolicyEnabled').checked,
      allowLocalFallback: $('policyAllowLocalFallback').checked,
      allowContinueInvestigation: $('policyAllowContinueInvestigation').checked,
      allowContinueDev: $('policyAllowContinueDev').checked,
      releasePolicy: $('policyReleasePolicy').value,
      blockOtherAccountSubmit: $('policyBlockOtherAccount').checked,
    },
    taskId: $('taskCorrelationId').value.trim(),
  };
}
async function persistDraftNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (!loaded || pendingAction === 'CLEAR_DATA' || !draftGeneration || !Number.isSafeInteger(draftRevision))
    throw new Error(t('本机保存失败，请检查扩展存储空间。'));
  if (!isValidTaskId(draftConfig.taskId ?? '')) {
    throw new Error(t('任务 ID 仅支持 1-64 位字母、数字及 . _ : -。'));
  }
  const snapshot = readConfig(clone(draftConfig), { allowEmpty: true });
  const epoch = contentEpoch;
  const work = draftSaveQueue.then(async () => {
    if (!loaded || pendingAction === 'CLEAR_DATA' || epoch !== contentEpoch || !persistedDraft)
      throw new Error(t('本机保存失败，请检查扩展存储空间。'));
    const generation = draftGeneration;
    const response = await request({ type: 'SAVE_DRAFT', generation, revision: draftRevision,
      base: clone(persistedDraft), config: snapshot });
    if (!loaded || pendingAction === 'CLEAR_DATA' || generation !== draftGeneration)
      throw new Error(t('本机保存失败，请检查扩展存储空间。'));
    if (!response?.ok) {
      if (response?.conflict && response.draftGeneration === generation && Number.isSafeInteger(response.draftRevision)) {
        draftRevision = response.draftRevision;
      }
      throw new Error(t('本机保存失败，请检查扩展存储空间。'));
    }
    if (response.draftGeneration !== generation)
      throw new Error(t('本机保存失败，请检查扩展存储空间。'));
    draftRevision = response.draftRevision;
    persistedDraft = snapshot;
  });
  draftSaveQueue = work.catch(() => undefined);
  await work;
}
function saveDraft() {
  const epoch = ++contentEpoch;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    persistDraftNow().catch(() => {
      if (epoch === contentEpoch) tell(t('本机保存失败，请检查扩展存储空间。'), true);
    });
  }, 180);
}
function onConfigurationInput() {
  if (!canEdit()) return;
  draftConfig = gatherConfig();
  if (!isValidTaskId(draftConfig.taskId)) {
    clearTimeout(saveTimer);
    saveTimer = null;
    showingTaskIdError = true;
    tell(t('任务 ID 仅支持 1-64 位字母、数字及 . _ : -。'), true);
    paint(latestJob);
    return;
  }
  if (showingTaskIdError) {
    showingTaskIdError = false;
    tell('');
  }
  saveDraft();
  paint(latestJob);
}
function renderPromptMeta(config) {
  const length = String(config.prompt || '').length;
  $('promptCount').textContent = t`${length.toLocaleString()} 字符`;
  $('sealedLabel').textContent = length ? t('正文已隐藏') : t('还没有提示词');
  $('promptSummary').textContent = config.mode === 'repeat'
    ? length ? t`正文已准备 · ${length.toLocaleString()} 字符` : t('请先输入或导入提示词')
    : config.mode === 'queue-loop' && config.queue.length > 0 ? t`队列 ${config.queue.length} 条 · 循环发送（每轮 ${config.queue.length * config.intervalMinutes} 分钟）` : t`队列 ${config.queue.length} 条 · ${config.mode === 'queue-loop' ? t('循环发送') : t('执行一遍')}`;
  $('promptLabel').textContent = latestJob?.enabled ? t('当前任务的提示词') : t('重复发送的提示词');
  if (revealed) {
    setField('prompt', config.prompt || '');
    $('prompt').hidden = false;
    $('sealedPrompt').hidden = true;
    $('togglePrompt').textContent = t('隐藏正文');
  }
}
function renderQueue(config) {
  // Use only safe item labels and counts in DOM; prompt text stays in memory.
  const signature = JSON.stringify({ language: getLanguage(), items: config.queue.map(item => [item.name, item.text.length]),
    enabled: !!latestJob?.enabled, index: latestJob?.queueIndex, editable: canEdit() });
  if (signature === queueSignature) return;
  queueSignature = signature;
  $('queueList').replaceChildren();
  $('queueCount').textContent = `${config.queue.length} / 50`;
  $('queueEmpty').hidden = config.queue.length > 0;
  config.queue.forEach((item, index) => {
    const row = document.createElement('li');
    row.className = 'queue-item';
    if (latestJob?.enabled && config.mode !== 'repeat' && latestJob.queueIndex === index) row.classList.add('current');
    const number = document.createElement('span'); number.className = 'queue-number'; number.textContent = String(index + 1).padStart(2, '0');
    const body = document.createElement('div'); body.className = 'queue-item-body';
    const name = document.createElement('span'); name.className = 'queue-item-name'; name.textContent = item.name || t`提示词 ${index + 1}`;
    const count = document.createElement('span'); count.className = 'queue-item-count'; count.textContent = t`${item.text.length.toLocaleString()} 字符 · 正文隐藏`;
    body.append(name, count);
    const actions = document.createElement('div'); actions.className = 'queue-actions';
    for (const [action, label, symbol] of [['up', t('上移'), '↑'], ['down', t('下移'), '↓'], ['edit', t('编辑正文'), '✎'], ['remove', t('删除'), '×']]) {
      const button = document.createElement('button');
      button.textContent = symbol; button.title = label; button.setAttribute('aria-label', t`${label}第 ${index + 1} 项`);
      button.disabled = !canEdit() || (action === 'up' && index === 0) || (action === 'down' && index === config.queue.length - 1);
      button.addEventListener('click', () => queueAction(action, index)); actions.append(button);
    }
    row.append(number, body, actions); $('queueList').append(row);
  });
}
function queueAction(action, index) {
  if (!canEdit()) return;
  if (action === 'edit') {
    queueEditing = index;
    $('queueName').value = draftConfig.queue[index].name || t`提示词 ${index + 1}`;
    $('queueText').value = draftConfig.queue[index].text;
    $('queueEditor').hidden = false;
    $('queueName').focus();
    return;
  }
  closeQueueEditor();
  if (action === 'remove') draftConfig.queue.splice(index, 1);
  else {
    const other = action === 'up' ? index - 1 : index + 1;
    [draftConfig.queue[index], draftConfig.queue[other]] = [draftConfig.queue[other], draftConfig.queue[index]];
  }
  queueSignature = ''; saveDraft(); paint(latestJob);
}
function fallbackTargetLabel(url) {
  const u = String(url || '');
  if (u.includes('/dots/')) return 'Your dot';
  if (/^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?agent(?:\/|\?|#|$)/.test(u)) return 'Gemini Agent';
  if (/^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?gem\/[^/?#]+/.test(u)) return 'Gemini Gem';
  if (/^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?app\/[^/?#]+/.test(u)) return 'Gemini Chat';
  if (u.includes('gemini.google.com/')) return 'Google Gemini';
  if (u.includes('claude.ai/')) return 'Claude';
  return t('ChatGPT 对话');
}
function formatDisplayTargetLabel(url, title) {
  const raw = typeof title === 'string'
    ? title.replace(/[\u200b-\u200f\u202a-\u202e\ufeff]/g, '').replace(/\s+/g, ' ').trim()
    : '';
  const u = String(url || '');
  const isGenericGemini = !raw || /^(?:google\s+)?gemini$/i.test(raw);
  if (isGenericGemini && /^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?(?:agent(?:\/|\?|#|$)|gem\/[^/?#]+|app\/[^/?#]+)/.test(u)) {
    return fallbackTargetLabel(u);
  }
  return raw || fallbackTargetLabel(u);
}
function renderTargets() {
  // Tab IDs can disappear or be reused after Chrome reloads. Resolve an
  // inherited selection by the saved URL, never by its old ID or page title.
  if (selectSavedTarget) {
    const savedUrl = normalizeUrl(latestJob?.url);
    const matches = savedUrl ? targets.filter(target => normalizeUrl(target.url) === savedUrl) : [];
    const bound = latestJob?.enabled ? matches.find(target => target.id === latestJob.tabId) : null;
    selectedTabId = (bound || (matches.length === 1 ? matches[0] : null))?.id ?? null;
    selectedTabUrl = selectedTabId === null ? null : savedUrl;
  }
  const signature = JSON.stringify([getLanguage(), targets.map(target => [target.id, target.title, target.url])]);
  if (signature !== targetSignature) {
    targetSignature = signature;
    $('targetSelect').replaceChildren();
    const current = document.createElement('option'); current.value = ''; current.textContent = fullView ? t('请选择目标标签页') : t('当前标签页');
    $('targetSelect').append(current);
    for (const target of targets) {
      const option = document.createElement('option'); option.value = String(target.id);
      option.textContent = formatDisplayTargetLabel(target.url, target.title);
      $('targetSelect').append(option);
    }
  }
  const value = latestJob?.enabled && !selectSavedTarget ? latestJob.tabId : selectedTabId;
  const expected = latestJob?.enabled && !selectSavedTarget ? normalizeUrl(latestJob.url) : selectedTabUrl;
  const target = targets.find(item => item.id === value);
  if (target && (!expected || normalizeUrl(target.url) === expected)) {
    if (value === selectedTabId && !selectedTabUrl) selectedTabUrl = normalizeUrl(target.url);
    $('targetSelect').value = String(value);
  }
  else $('targetSelect').value = '';
}
function renderTemplates() {
  const previous = $('templateSelect').value;
  $('templateSelect').replaceChildren();
  const empty = document.createElement('option'); empty.value = ''; empty.textContent = t('选择已保存的模板'); $('templateSelect').append(empty);
  for (const template of templates) {
    const option = document.createElement('option'); option.value = template.id; option.textContent = template.name; $('templateSelect').append(option);
  }
  if (templates.some(template => template.id === previous)) $('templateSelect').value = previous;
}
function renderLogs() {
  renderDeliveryDiagnostics();
  const entries = (Array.isArray(logs) ? logs : []).filter(log => log !== null && typeof log === 'object' && !Array.isArray(log)).slice(-500);
  const labels = eventLabels();
  $('logCount').textContent = t`${entries.length} 条记录`;
  $('logsEmpty').hidden = entries.length > 0;
  $('logList').replaceChildren();
  for (const log of [...entries].reverse()) {
    const row = document.createElement('li'); row.className = 'log-item';
    if (['unknown', 'unconfirmed', 'error', 'blocked', 'action-executed-but-still-blocked', 'held-human-only'].includes(log.event)
        || ['decision-still-blocked', 'decision-blocked-safety', 'decision-required', 'hold-human-only'].includes(log.diagnostic?.code)) {
      row.classList.add('warning');
    }
    const time = document.createElement('time');
    const date = new Date(typeof log.at === 'number' ? log.at : NaN);
    time.textContent = Number.isFinite(date.getTime()) ? date.toLocaleString(getLanguage() === 'zh_CN' ? 'zh-CN' : 'en-US') : t('时间未提供');
    if (Number.isFinite(date.getTime())) time.dateTime = date.toISOString();
    const title = document.createElement('strong');
    title.textContent = typeof log.event === 'string' && Object.hasOwn(labels, log.event) ? labels[log.event] : t('运行状态');
    const message = document.createElement('p'); message.textContent = typeof log.message === 'string' ? log.message : '';
    row.append(time, title, message);
    if (log.diagnostic && typeof log.diagnostic === 'object') {
      const diag = document.createElement('span');
      diag.className = 'log-diagnostic';
      diag.style.fontSize = '11px';
      diag.style.opacity = '0.75';
      diag.style.display = 'block';
      const parts = [];
      if (log.diagnostic.code) {
        const codeLabel = decisionCodeLabel(log.diagnostic.code);
        parts.push(codeLabel ? `${codeLabel} (${log.diagnostic.code})` : log.diagnostic.code);
      }
      if (log.diagnostic.requestType && log.diagnostic.requestType !== 'none') parts.push(requestTypeLabel(log.diagnostic.requestType));
      if (log.diagnostic.policyOutcome && log.diagnostic.policyOutcome !== 'none') parts.push(policyOutcomeLabel(log.diagnostic.policyOutcome));
      if (typeof log.diagnostic.taskId === 'string' && log.diagnostic.taskId) parts.push(`task:${log.diagnostic.taskId}`);
      if (typeof log.diagnostic.decisionFingerprint === 'string' && log.diagnostic.decisionFingerprint) parts.push(`fp:${log.diagnostic.decisionFingerprint}`);
      if (log.diagnostic.trigger) parts.push(log.diagnostic.trigger);
      if (log.diagnostic.targetKind) parts.push(log.diagnostic.targetKind);
      if (log.diagnostic.surface) parts.push(log.diagnostic.surface);
      if (log.diagnostic.optionKind) parts.push(log.diagnostic.optionKind);
      if (Number.isFinite(log.diagnostic.durationMs)) parts.push(`${Math.round(log.diagnostic.durationMs / 100) / 10}s`);
      if (Number.isSafeInteger(log.diagnostic.sentCount) && log.diagnostic.sentCount > 0) parts.push(t`第 ${log.diagnostic.sentCount} 次`);
      if (Number.isSafeInteger(log.diagnostic.sequence) && log.diagnostic.sequence > 0) parts.push(`#${log.diagnostic.sequence}`);
      if (Number.isSafeInteger(log.diagnostic.domWrites) && log.diagnostic.domWrites > 0) parts.push(`dw:${log.diagnostic.domWrites}`);
      if (Number.isFinite(log.diagnostic.maxDomWriteMs) && log.diagnostic.maxDomWriteMs > 0) parts.push(`max:${Math.round(log.diagnostic.maxDomWriteMs)}ms`);
      if (Number.isSafeInteger(log.diagnostic.suppressedCount) && log.diagnostic.suppressedCount > 0) parts.push(`sup:${log.diagnostic.suppressedCount}`);
      if (Array.isArray(log.diagnostic.evidence) && log.diagnostic.evidence.length > 0) parts.push(log.diagnostic.evidence.join(','));
      if (parts.length > 0) {
        diag.textContent = `[${parts.join(' · ')}]`;
        row.append(diag);
      }
    }
    $('logList').append(row);
  }
}
function renderDeliveryDiagnostics() {
  const list = $('deliveryDiagnosticList');
  if (!list) return;
  const expanded = new Set([...list.querySelectorAll('details[open]')].map(item => item.dataset.sequence));
  $('deliveryDiagnosticHealth').textContent = diagnosticHealth?.persistence === 'degraded'
    ? t('记录保存失败；导出可能不完整。') : diagnosticsReadUnconfirmed
      ? t('诊断记录暂时无法读取；显示可能不完整。') : '';
  list.replaceChildren();
  const traces = deliveryDiagnostics.map(sanitizeDeliveryDiagnostics).filter(Boolean).slice(-60).reverse();
  if (!traces.length) { list.textContent = t('尚无新版发送诊断。'); return; }
  for (const trace of traces) {
    const details = document.createElement('details');
    details.dataset.sequence = String(trace.sequence); details.open = expanded.has(String(trace.sequence));
    const summary = document.createElement('summary');
    const backoffs = trace.counters.preSubmitTransportBackoffs ?? 0;
    const backoffSummary = backoffs > 0 ? t`提交前传输等待：${backoffs} 次` : '';
    const attempts = trace.counters.dispatchAttempts;
    const attemptSummary = attempts === undefined ? t('未记录提交尝试次数') : t`记录到的提交尝试：${attempts} 次`;
    const longestWrite = trace.timings.maxDomWriteMs;
    const writeSummary = longestWrite > 0 ? t`最长 DOM 写入：${Math.round(longestWrite)} 毫秒` : '';
    const stage = [trace.stage, trace.reason].filter(Boolean).join(' / ');
    summary.textContent = [`#${trace.sequence} | ${trace.state} | ${stage} | ${Math.round((trace.updatedAt - trace.startedAt) / 1000)} s`,
      attemptSummary, writeSummary, backoffSummary].filter(Boolean).join(' | ');
    const data = document.createElement('pre');
    data.style.whiteSpace = 'pre-wrap'; data.style.overflowWrap = 'anywhere';
    // Only the shared fixed-field codec reaches the UI or export.
    data.textContent = JSON.stringify({ method: trace.method, resultChannel: trace.resultChannel, counters: trace.counters, timings: trace.timings,
      observations: trace.observations, history: trace.history, droppedHistory: trace.droppedHistory }, null, 2);
    details.append(summary, data); list.append(details);
  }
}
function decisionCodeLabel(code) {
  const map = {
    'decision-required': t('等待决策'),
    'decision-policy-acted': t('已按策略选择'),
    'decision-still-blocked': t('操作后仍阻塞'),
    'decision-blocked-safety': t('安全护栏拦截'),
    'recovery-probe': t('恢复验证探针'),
    'decision-detected': t('检测到决策卡片'),
    'policy-matched': t('命中决策策略'),
    'action-executed': t('已执行自动决策'),
    'decision-dismissed': t('决策卡片已消退'),
    'agent-resumed': t('Agent 已恢复推进'),
    'progress-observed': t('观测到新进展'),
    'action-executed-but-still-blocked': t('执行后仍处于阻塞'),
    'hold-human-only': t('仅人工操作'),
  };
  return typeof code === 'string' && Object.hasOwn(map, code) ? map[code] : '';
}
function requestTypeLabel(requestType, fallbackState = '') {
  const resolved = requestType && requestType !== 'none'
    ? requestType
    : ({
      'waiting-approval': 'tool-approval',
      'waiting-takeover': 'takeover-handover',
      'waiting-auth': 'oauth-or-login',
      'still-blocked': 'ambiguous-decision',
      'waiting-decision': 'alternative-choice',
    }[fallbackState] || 'none');
  const map = {
    'tool-approval': t('请求类型：工具权限确认'),
    'takeover-handover': t('请求类型：接管 / 交还控制权'),
    'alternative-choice': t('请求类型：方案选择'),
    'fallback-tool': t('请求类型：本地替代工具'),
    'continue-investigation': t('请求类型：继续排查'),
    'continue-dev': t('请求类型：继续开发'),
    'test-fix-retry': t('请求类型：修复并重测'),
    'release-decision': t('请求类型：上线发布决策'),
    'account-mismatch': t('请求类型：跨账号操作'),
    'ambiguous-decision': t('请求类型：需人工裁决'),
    'oauth-or-login': t('请求类型：登录 / OAuth 授权'),
    'captcha-or-2fa': t('请求类型：人机验证 / 2FA'),
    none: fallbackState === 'verifying-recovery' ? t('请求类型：验证恢复') : t('请求类型：等待确认'),
  };
  return Object.hasOwn(map, resolved) ? map[resolved] : t('请求类型：等待确认');
}
function policyOutcomeLabel(policyOutcome, fallbackState = '') {
  const map = {
    'matched-click': t('策略结果：已匹配规则并自动选择'),
    'blocked-policy-disabled': t('策略结果：Auto-Unblock 未开启'),
    'blocked-release-bundled': t('策略结果：已拦截捆绑上线'),
    'blocked-other-account': t('策略结果：已拦截他人账号提交'),
    'blocked-safety-guard': t('策略结果：安全护栏拦截'),
    'blocked-ambiguous': t('策略结果：选项存在歧义需确认'),
    'blocked-no-rule-match': t('策略结果：未命中允许规则'),
    'still-blocked': t('策略结果：操作后卡片仍阻塞'),
  };
  if (typeof policyOutcome === 'string' && Object.hasOwn(map, policyOutcome)) return map[policyOutcome];
  if (fallbackState === 'waiting-approval') return t('策略结果：等待权限确认');
  if (fallbackState === 'waiting-takeover') return t('策略结果：等待接管确认');
  if (fallbackState === 'waiting-auth') return t('策略结果：等待手动登录或验证');
  if (fallbackState === 'waiting-human') return t('策略结果：需人工处理后继续');
  if (fallbackState === 'verifying-recovery') return t('策略结果：正在验证恢复进度');
  return t('策略结果：等待人工确认');
}
function currentSendChip(job, now) {
  if (!job?.enabled || job.phase !== 'sending' || !['send', 'takeover-reply'].includes(job.runKind)
      || !Number.isFinite(job.lastRunAt)) return null;
  const last = deliveryDiagnostics.at(-1);
  const trace = last?.state === 'running' && last.startedAt >= job.lastRunAt && last.updatedAt <= now
    ? sanitizeDeliveryDiagnostics(last) : null;
  if (now - (trace?.updatedAt ?? job.lastRunAt) >= 30000) return [t('页面：等待进度更新'), 'attention'];
  if (trace?.stage === 'receipt') return [t('页面：等待发送回执'), 'running'];
  if (trace?.stage === 'prepare') {
    const slow = trace.timings.maxDomWriteMs >= 2000;
    return slow ? [t('页面：输入框写入缓慢'), 'attention'] : [t('页面：正在填写'), 'running'];
  }
  return [t('页面：检查中'), 'running'];
}
function renderCountdown() {
  const config = displayedConfig();
  let seconds = Math.max(0, Math.ceil((latestJob?.enabled && latestJob.nextAt ? latestJob.nextAt - Date.now() : config.intervalMinutes * 60_000) / 1000));
  if (latestJob?.phase === 'sending' && Number.isFinite(latestJob.lastRunAt)) {
    seconds = Math.max(0, Math.floor((Date.now() - latestJob.lastRunAt) / 1000));
  }
  if (!Number.isFinite(seconds)) seconds = 1200;
  $('countdown').textContent = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
  $('countdownLabel').textContent = latestJob?.phase === 'sending' ? t('正在检查 / 发送') : latestJob?.awaitingReply ? t('等待回复结束') : latestJob?.enabled ? t('下一次检查') : t('设定的发送间隔');
  if (latestJob?.phase === 'sending') renderAgentChip(latestJob, resolveAgentStatus(latestJob));
  const waitEl = $('decisionWaitText');
  const bannerEl = $('agentDecisionBanner');
  if (waitEl && bannerEl && !bannerEl.hidden) {
    const agentStatus = resolveAgentStatus(latestJob);
    if (BANNER_AGENT_STATES.has(agentStatus.state)) {
      const elapsed = formatElapsedMmSs(agentStatus.sinceAt);
      waitEl.textContent = t`已等待 ${elapsed}`;
    }
  }
  renderParallelCountdowns();
  syncSafeReloadButtonState();
}
function inferSiteKind(taskOrUrl) {
  const explicit = taskOrUrl && typeof taskOrUrl === 'object' ? taskOrUrl.siteKind : '';
  if (['dot', 'chatgpt', 'gemini', 'claude'].includes(explicit)) return explicit;
  const raw = String(taskOrUrl && typeof taskOrUrl === 'object' ? taskOrUrl.url || '' : taskOrUrl || '');
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    if (host === 'chatgpt.com' && parsed.pathname.startsWith('/dots/')) return 'dot';
    if (host === 'chatgpt.com' || host === 'chat.openai.com') return 'chatgpt';
    if (host === 'gemini.google.com') return 'gemini';
    if (host === 'claude.ai') return 'claude';
  } catch { /* ignore malformed URL */ }
  return 'unknown';
}
function siteBadgeLabel(kind) {
  if (kind === 'dot') return 'Dot';
  if (kind === 'chatgpt') return 'ChatGPT';
  if (kind === 'gemini') return 'Gemini';
  if (kind === 'claude') return 'Claude';
  return t('对话');
}
function projectStorageTask(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id) return null;
  const enabled = raw.enabled === true;
  const nextAt = Number.isFinite(raw.nextAt) ? raw.nextAt : null;
  return {
    id: raw.id,
    tabId: Number.isInteger(raw.tabId) ? raw.tabId : null,
    url: typeof raw.url === 'string' ? raw.url : '',
    title: typeof raw.title === 'string' ? raw.title : '',
    siteKind: inferSiteKind(raw),
    enabled,
    phase: typeof raw.phase === 'string' ? raw.phase : 'idle',
    needsAttention: raw.needsAttention === true,
    nextAt,
    remainingMs: Number.isFinite(raw.remainingMs) ? Math.max(0, raw.remainingMs) : (enabled && nextAt !== null ? Math.max(0, nextAt - now) : null),
    lastRunAt: Number.isFinite(raw.lastRunAt) ? raw.lastRunAt : null,
    sentCount: Number.isFinite(raw.sentCount) ? raw.sentCount : 0,
    manualSentCount: Number.isFinite(raw.manualSentCount) ? raw.manualSentCount : 0,
    intervalMinutes: Number.isFinite(raw.intervalMinutes) ? raw.intervalMinutes : 20,
    mode: typeof raw.mode === 'string' ? raw.mode : 'repeat',
    statusText: typeof raw.statusText === 'string' ? raw.statusText : '',
    lastDiagnosticCode: typeof raw.lastDiagnosticCode === 'string' ? raw.lastDiagnosticCode : '',
    agentStatus: raw.agentStatus && typeof raw.agentStatus === 'object' ? { state: raw.agentStatus.state } : null,
  };
}
function sortTaskSummariesLocal(list) {
  return [...list].sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    if (a.needsAttention !== b.needsAttention) return a.needsAttention ? -1 : 1;
    const aNext = Number.isFinite(a.nextAt) ? a.nextAt : Number.POSITIVE_INFINITY;
    const bNext = Number.isFinite(b.nextAt) ? b.nextAt : Number.POSITIVE_INFINITY;
    if (aNext !== bNext) return aNext - bNext;
    return String(a.id).localeCompare(String(b.id));
  });
}
function normalizeTaskSummaries(state) {
  const now = Date.now();
  const source = Array.isArray(state?.tasks) ? state.tasks : (state?.job ? [state.job] : []);
  const projected = source.map(item => projectStorageTask(item, now)).filter(Boolean);
  return Array.isArray(state?.tasks) ? projected : sortTaskSummariesLocal(projected);
}
function parallelTaskStatus(task) {
  const agentState = task?.agentStatus?.state || '';
  if (task?.enabled && task?.phase === 'sending') return ['sending', t('发送中')];
  if (task?.needsAttention || (task?.enabled && (['waiting', 'blocked', 'unknown'].includes(task?.phase) || BANNER_AGENT_STATES.has(agentState)))) {
    return ['attention', t('需检查')];
  }
  if (task?.enabled) return ['running', t('运行中')];
  return ['paused', t('已暂停')];
}
function formatTaskCountdown(task, now = Date.now()) {
  if (!task?.enabled) return '--:--';
  let seconds = NaN;
  if (task.phase === 'sending' && Number.isFinite(task.lastRunAt)) {
    seconds = Math.max(0, Math.floor((now - task.lastRunAt) / 1000));
  } else if (Number.isFinite(task.nextAt)) {
    seconds = Math.max(0, Math.ceil((task.nextAt - now) / 1000));
  } else if (Number.isFinite(task.remainingMs) && lastParallelSyncAt > 0) {
    seconds = Math.max(0, Math.ceil((task.remainingMs - (now - lastParallelSyncAt)) / 1000));
  }
  if (!Number.isFinite(seconds)) return '--:--';
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}
function setParallelFeedback(message, error = false) {
  const el = $('parallelFeedback');
  if (!el) return;
  if (!message) {
    messageRecipes.delete('parallelFeedback');
    lastTranslation = null;
    el.textContent = '';
    el.hidden = true;
    el.classList.remove('error');
    return;
  }
  setMessage('parallelFeedback', message);
  el.hidden = false;
  el.classList.toggle('error', error);
}
function getUnboundTargets() {
  const boundTabIds = new Set(
    parallelTasks
      .map(task => task.tabId)
      .filter(id => Number.isInteger(id) && id >= 0),
  );
  return targets.filter(target => Number.isInteger(target?.id) && target.id >= 0 && validateTarget(target.url) && !boundTabIds.has(target.id));
}
function renderParallelCountdowns() {
  const list = $('parallelTaskList');
  if (!list || list.hidden) return;
  const now = Date.now();
  const taskById = new Map(parallelTasks.map(task => [task.id, task]));
  for (const el of list.querySelectorAll('[data-task-countdown]')) {
    const task = taskById.get(el.dataset.taskCountdown);
    if (!task) continue;
    const next = formatTaskCountdown(task, now);
    if (el.textContent !== next) el.textContent = next;
  }
}
function renderParallelTargets() {
  const row = $('parallelAddRow');
  const select = $('parallelTargetSelect');
  const controls = $('parallelAddControls');
  const empty = $('parallelAddEmpty');
  const addBtn = $('addParallelTaskBtn');
  if (!row || !select || !controls || !empty || !addBtn) return;
  row.hidden = !parallelAddOpen;
  if (!parallelAddOpen) return;
  const atLimit = parallelTasks.length >= maxParallelTasks;
  const available = getUnboundTargets();
  const busy = !loaded || parallelActionBusy || importing || pendingAction === 'CLEAR_DATA' || permissionRequestInFlight;
  if (atLimit) {
    controls.hidden = true;
    empty.hidden = false;
    empty.textContent = t`已达上限（${maxParallelTasks} / ${maxParallelTasks} 个标签页）。请先移除一个任务后再添加。`;
    addBtn.disabled = true;
    return;
  }
  if (!available.length) {
    controls.hidden = true;
    empty.hidden = false;
    empty.textContent = t('请另开一个 ChatGPT、Gemini 或 Claude 标签页后在此添加。');
    addBtn.disabled = true;
    return;
  }
  controls.hidden = false;
  empty.hidden = true;
  const previous = select.value;
  const signature = JSON.stringify([getLanguage(), available.map(item => [item.id, item.title, item.url])]);
  if (signature !== parallelTargetSignature) {
    parallelTargetSignature = signature;
    select.replaceChildren();
    for (const target of available) {
      const option = document.createElement('option');
      option.value = String(target.id);
      option.textContent = formatDisplayTargetLabel(target.url, target.title);
      select.append(option);
    }
    if (available.some(item => String(item.id) === previous)) select.value = previous;
    else select.value = String(available[0].id);
  }
  select.disabled = busy;
  addBtn.disabled = busy;
}
function renderParallelTasks() {
  const card = $('parallelTasksCard');
  const titleEl = $('parallelTasksTitle');
  const countEl = $('parallelTasksCount');
  const pauseAllBtn = $('pauseAllTasksBtn');
  const resumeAllBtn = $('resumeAllTasksBtn');
  const toggleBtn = $('toggleParallelAddBtn');
  const listEl = $('parallelTaskList');
  if (!card || !titleEl || !countEl || !pauseAllBtn || !resumeAllBtn || !toggleBtn || !listEl) return;

  const total = parallelTasks.length;
  const enabledCount = parallelTasks.filter(task => task.enabled).length;
  const pausedCount = total - enabledCount;
  const multi = total >= 2;
  const busy = !loaded || parallelActionBusy || importing || pendingAction === 'CLEAR_DATA' || permissionRequestInFlight;
  const atLimit = total >= maxParallelTasks;
  const resolvedActiveId = activeTaskId && parallelTasks.some(task => task.id === activeTaskId)
    ? activeTaskId
    : (latestJob?.id || null);

  if (multi) {
    titleEl.textContent = t`活跃标签页（运行 ${enabledCount} / 共 ${total} · 最多 ${maxParallelTasks}）`;
    countEl.hidden = true;
  } else {
    titleEl.textContent = t('并行标签页');
    countEl.hidden = false;
    countEl.textContent = `${total} / ${maxParallelTasks}`;
  }

  pauseAllBtn.hidden = !multi;
  pauseAllBtn.disabled = busy || enabledCount === 0;
  pauseAllBtn.textContent = t('全部暂停');
  resumeAllBtn.hidden = !multi;
  resumeAllBtn.disabled = busy || pausedCount === 0;
  resumeAllBtn.textContent = t('全部继续');

  toggleBtn.textContent = parallelAddOpen ? t('收起') : t('+ 添加标签');
  toggleBtn.setAttribute('aria-expanded', String(parallelAddOpen));
  toggleBtn.disabled = busy || (!parallelAddOpen && atLimit);

  renderParallelTargets();

  listEl.hidden = !multi;
  if (!multi) {
    parallelListSignature = '';
    listEl.replaceChildren();
    return;
  }

  const signature = JSON.stringify([
    getLanguage(),
    busy,
    resolvedActiveId,
    parallelTasks.map(task => [
      task.id, task.tabId, task.title, task.url, task.siteKind,
      task.enabled, task.phase, task.needsAttention, task.agentStatus?.state || '',
    ]),
  ]);
  if (signature !== parallelListSignature) {
    parallelListSignature = signature;
    listEl.replaceChildren();
    for (const task of parallelTasks) {
      const [tone, statusLabel] = parallelTaskStatus(task);
      const isSelected = resolvedActiveId === task.id;
      const siteKind = inferSiteKind(task);
      const displayTitle = formatDisplayTargetLabel(task.url, task.title);

      const li = document.createElement('li');
      li.className = `parallel-task-row ${tone}${isSelected ? ' active' : ''}`;
      li.dataset.taskId = task.id;

      const mainBtn = document.createElement('button');
      mainBtn.type = 'button';
      mainBtn.className = 'parallel-task-main';
      mainBtn.disabled = busy;
      mainBtn.title = displayTitle;
      mainBtn.setAttribute('aria-current', isSelected ? 'true' : 'false');
      mainBtn.addEventListener('click', () => {
        void runParallelAction('SELECT_ACTIVE_TASK', { taskId: task.id });
      });

      const siteBadge = document.createElement('span');
      siteBadge.className = 'parallel-site-badge';
      siteBadge.dataset.site = siteKind;
      siteBadge.textContent = siteBadgeLabel(siteKind);

      const titleSpan = document.createElement('span');
      titleSpan.className = 'parallel-task-title';
      titleSpan.textContent = displayTitle;
      mainBtn.append(siteBadge, titleSpan);

      const meta = document.createElement('div');
      meta.className = 'parallel-task-meta';

      const statusChip = document.createElement('span');
      statusChip.className = 'parallel-status-chip';
      statusChip.dataset.tone = tone;
      statusChip.textContent = statusLabel;

      const countdown = document.createElement('span');
      countdown.className = 'parallel-task-countdown';
      countdown.dataset.taskCountdown = task.id;
      countdown.textContent = formatTaskCountdown(task);

      const actions = document.createElement('div');
      actions.className = 'parallel-task-actions';

      const toggleTaskBtn = document.createElement('button');
      toggleTaskBtn.type = 'button';
      toggleTaskBtn.textContent = task.enabled ? t('暂停') : t('继续');
      toggleTaskBtn.setAttribute('aria-label', task.enabled ? t`暂停 ${displayTitle}` : t`继续 ${displayTitle}`);
      toggleTaskBtn.disabled = busy;
      toggleTaskBtn.addEventListener('click', event => {
        event.stopPropagation();
        void runParallelAction(task.enabled ? 'PAUSE_TASK' : 'RESUME_TASK', { taskId: task.id });
      });

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'parallel-remove-btn';
      removeBtn.textContent = '×';
      removeBtn.title = t('移除任务');
      removeBtn.setAttribute('aria-label', t`移除 ${displayTitle}`);
      removeBtn.disabled = busy;
      removeBtn.addEventListener('click', event => {
        event.stopPropagation();
        void runParallelAction('REMOVE_TASK', { taskId: task.id });
      });

      actions.append(toggleTaskBtn, removeBtn);
      meta.append(statusChip, countdown, actions);
      li.append(mainBtn, meta);
      listEl.append(li);
    }
  }
  renderParallelCountdowns();
  syncSafeReloadButtonState();
}
async function runParallelAction(type, extras = {}) {
  if (!loaded || parallelActionBusy || importing || pendingAction === 'CLEAR_DATA' || permissionRequestInFlight) return;
  parallelActionBusy = true;
  renderParallelTasks();
  try {
    const response = await request({ type, ...extras });
    if (!response?.ok) {
      const fallbacks = {
        SELECT_ACTIVE_TASK: t('无法切换当前任务。'),
        PAUSE_TASK: t('无法暂停该标签页任务。'),
        RESUME_TASK: t('无法继续该标签页任务。'),
        REMOVE_TASK: t('无法移除该标签页任务。'),
        PAUSE_ALL: t('无法全部暂停。'),
        RESUME_ALL: t('无法全部继续。'),
      };
      setParallelFeedback(response?.error || fallbacks[type] || t('操作未完成，请重试。'), true);
      return;
    }
    if (type === 'PAUSE_ALL') {
      setParallelFeedback(t('已暂停所有并行标签页任务。'));
    } else if (type === 'RESUME_ALL') {
      const resumed = Array.isArray(response.resumed) ? response.resumed.length : Number(response.resumed || 0);
      const skipped = Array.isArray(response.skipped) ? response.skipped.length : 0;
      setParallelFeedback(skipped > 0 ? t`已继续 ${resumed} 个，跳过 ${skipped} 个。` : t`已继续 ${resumed} 个标签页任务。`);
    } else if (type === 'SELECT_ACTIVE_TASK') {
      const matched = parallelTasks.find(item => item.id === extras.taskId);
      const label = matched ? formatDisplayTargetLabel(matched.url, matched.title) : extras.taskId;
      setParallelFeedback(t`已切换到：${label}`);
    } else {
      setParallelFeedback('');
    }
  } catch (error) {
    setParallelFeedback(safeFailure(error, t('操作未完成，请重试。')), true);
  } finally {
    parallelActionBusy = false;
    await refresh();
  }
}
function readParallelDraftConfig() {
  // Clone draftConfig directly (NOT gatherConfig(), because form inputs reflect latestJob when running).
  const draftClone = clone(draftConfig);
  if (!isValidTaskId(draftClone.taskId ?? '')) {
    throw new Error(t('任务 ID 仅支持 1-64 位字母、数字及 . _ : -。'));
  }
  if (draftClone.mode === 'repeat' && !String(draftClone.prompt || '').trim()) {
    throw new Error(t('请先在“提示词”中输入或导入提示词，再添加并行标签页。'));
  }
  if (draftClone.mode !== 'repeat' && (!Array.isArray(draftClone.queue) || !draftClone.queue.some(item => String(item?.text || '').trim()))) {
    throw new Error(t('请先在“提示词”中向队列添加至少一条提示词，再添加并行标签页。'));
  }
  return readConfig(draftClone);
}
async function addParallelTask() {
  if (!loaded || parallelActionBusy || importing || pendingAction === 'CLEAR_DATA' || permissionRequestInFlight) return;
  if (parallelTasks.length >= maxParallelTasks) {
    setParallelFeedback(t`已达上限（${maxParallelTasks} / ${maxParallelTasks} 个标签页）。请先移除一个任务后再添加。`, true);
    return;
  }
  const rawId = $('parallelTargetSelect')?.value ?? '';
  const tabId = rawId === '' ? NaN : Number(rawId);
  const available = getUnboundTargets();
  let target = Number.isInteger(tabId) && tabId >= 0 ? available.find(item => item.id === tabId) : null;
  if (!target || !validateTarget(target.url)) {
    setParallelFeedback(t('请选择一个未绑定的目标标签页。'), true);
    return;
  }
  let config;
  try {
    config = readParallelDraftConfig();
  } catch (error) {
    setParallelFeedback(safeFailure(error, t('无法添加并行标签页。')), true);
    return;
  }
  const candidateUrl = resolveGestureTargetCandidate('parallel');
  if (needsOptionalSitePermission(candidateUrl)) {
    const perm = await ensureOptionalSitePermissionInGesture(candidateUrl);
    if (!perm.ok) {
      if (perm.error) setParallelFeedback(perm.error, true);
      return;
    }
    if (!loaded || parallelActionBusy || importing || pendingAction === 'CLEAR_DATA' || permissionRequestInFlight) return;
    if (parallelTasks.length >= maxParallelTasks) {
      setParallelFeedback(t`已达上限（${maxParallelTasks} / ${maxParallelTasks} 个标签页）。请先移除一个任务后再添加。`, true);
      return;
    }
    target = getUnboundTargets().find(item => item.id === tabId) || null;
    if (!target || !validateTarget(target.url) || normalizeUrl(target.url) !== normalizeUrl(candidateUrl)) {
      setParallelFeedback(t('请选择一个未绑定的目标标签页。'), true);
      return;
    }
    try {
      config = readParallelDraftConfig();
    } catch (error) {
      setParallelFeedback(safeFailure(error, t('无法添加并行标签页。')), true);
      return;
    }
  }
  let powerUnavailable = false;
  if (config.keepAwake) {
    let granted = false;
    try { granted = (await chrome.permissions?.contains?.({ permissions: ['power'] })) === true; }
    catch { granted = false; }
    if (!granted) { powerUnavailable = true; config.keepAwake = false; }
  }
  parallelActionBusy = true;
  renderParallelTasks();
  try {
    const response = await request({
      type: 'START',
      parallel: true,
      tabId: target.id,
      targetUrl: normalizeUrl(target.url),
      config,
    });
    if (!response?.ok) {
      setParallelFeedback(response?.error || t('无法添加并行标签页。'), true);
      return;
    }
    parallelAddOpen = false;
    setParallelFeedback(powerUnavailable
      ? t('并行标签页已启动，但未获防休眠权限；系统仍可休眠。')
      : t('并行标签页已启动。'));
  } catch (error) {
    setParallelFeedback(safeFailure(error, t('无法添加并行标签页。')), true);
  } finally {
    parallelActionBusy = false;
    await refresh();
  }
}
const BRIDGE_ORIGIN_POPUP = DEFAULT_BRIDGE_ORIGIN;
const BRIDGE_HOST_PATTERN_POPUP = getDeclaredBridgeHostPattern();
function currentMaintenancePrompt() {
  if (getLanguage() === 'zh_CN') {
    return [
      '请立即检查并维持这台 Windows 电脑上的 Agent Continue Windows Bridge（18 个核心工具 + 8 个可切换 Computer Use = 共 26 个工具）：',
      '1. 先调用 `windows_status` 确认主机名、当前登录 Windows 用户名及 PowerShell 可用状态。',
      '2. 调用 `windows_powershell` 执行 `$PSVersionTable.PSVersion; Get-Location` 与 `Get-Command ssh`，验证 PowerShell 全权限执行与 OpenSSH 跳板能力（后续可使用 `ssh_exec` / `research_ssh` 连接远程 Linux 服务器）。',
      '3. 当操作者启用桌面 Computer Use 时，仅在当前登录桌面中按需调用 `desktop_list_windows`、`desktop_screenshot`、`desktop_ui_tree`、`desktop_browser_open` 完成可视化协同。',
      '4. 若遇连接、409 初始化门控或 OAuth 异常：运行非破坏性 `tunnel-client doctor --json` 或检查公网 OAuth `.well-known` 发现端点，核对 `mcp.stdio_send_initialized_notification: true` 与单客户端归属；严禁覆盖现有 profile、更改现有 VPN / SSH 跳板路由或绕过急停开关，且定时任务维护须严格限制在用户明确授权范围内（更新后请在 ChatGPT Plugins / Connectors 点击 Refresh）。',
      '5. 在报告结果前，逐项简明汇报实际观测到的 18 核心 + 8 Computer Use 工具与通道健康回执。',
    ].join('\n');
  }
  return [
    'Please verify and maintain our Agent Continue Windows Bridge MCP connection right now (18 core + 8 toggleable Computer Use = 26 tools):',
    '1. Call `windows_status` to confirm hostname, current Windows username, and PowerShell readiness.',
    '2. Call `windows_powershell` with `$PSVersionTable.PSVersion; Get-Location` and `Get-Command ssh` to confirm shell execution and OpenSSH jump-host access (`ssh_exec` / `research_ssh`).',
    '3. When Computer Use is enabled by the operator, verify desktop automation (`desktop_list_windows`, `desktop_screenshot`, `desktop_ui_tree`, `desktop_browser_open`) strictly inside the active signed-in session.',
    '4. If any call hits a transport, 409 init-gate, or OAuth error: run non-destructive `tunnel-client doctor --json` or verify `.well-known` discovery, confirm `mcp.stdio_send_initialized_notification: true` and single client ownership; never overwrite profiles, alter active VPN / SSH jump-host routes, bypass the Kill Switch, or schedule tasks outside explicit user-approved scope (click Refresh in ChatGPT Plugins / Connectors after updates).',
    '5. Before claiming success, report observed core + Computer Use tool health and channel receipts concisely.',
  ].join('\n');
}
function renderMaintenancePromptCard() {
  const preview = $('maintenancePromptPreview');
  if (preview) preview.textContent = currentMaintenancePrompt();
}
function setConnectStatusDot(state) {
  const dot = $('connectStatusDot');
  if (!dot) return;
  dot.classList.remove('ok', 'warn', 'paused');
  if (state === 'ok') {
    dot.hidden = false;
    dot.classList.add('ok');
  } else if (state === 'paused') {
    dot.hidden = false;
    dot.classList.add('paused');
  } else if (state === 'degraded' || state === 'unreachable' || state === 'needs-pair') {
    dot.hidden = false;
    dot.classList.add('warn');
  } else {
    dot.hidden = true;
  }
}
function renderBridgeListItems(listEl, items, emptyText, formatItem) {
  if (!listEl) return;
  listEl.replaceChildren();
  if (!items.length) {
    const empty = document.createElement('li');
    empty.className = 'bridge-log-item';
    empty.textContent = emptyText;
    listEl.append(empty);
    return;
  }
  for (const item of items) {
    const { level, left, right, body } = formatItem(item);
    const li = document.createElement('li');
    li.className = `bridge-log-item${level === 'error' ? ' error' : level === 'warn' ? ' warn' : ''}`;
    const head = document.createElement('div');
    head.className = 'bridge-log-head';
    const leftSpan = document.createElement('span');
    leftSpan.textContent = left;
    const rightSpan = document.createElement('span');
    rightSpan.textContent = right;
    head.append(leftSpan, rightSpan);
    const msg = document.createElement('div');
    msg.className = 'bridge-log-msg';
    msg.textContent = body;
    li.append(head, msg);
    listEl.append(li);
  }
}
function bridgeSummaryTextForState(state, toolsCount, official) {
  if (state === 'ok') {
    const parts = [official ? t('官方隧道就绪') : t('传输通道就绪')];
    if (Number.isSafeInteger(toolsCount) && toolsCount >= 0) parts.push(t`本机工具：${toolsCount}`);
    parts.push(official ? t('ChatGPT 调用未验证') : t('客户端调用未验证'));
    return parts.join(' · ');
  }
  if (state === 'paused') return t('已暂停（可在向导中恢复）');
  if (state === 'needs-pair') return t('连接器需要重新配对');
  if (state === 'degraded') return t('传输通道尚未就绪');
  if (state === 'unreachable') return t('本机连接器暂未启动或未响应');
  return t('已配对 · 点击连接向导查看详细状态');
}
function bridgeBadgeTextForState(state) {
  if (state === 'ok') return t('通道就绪');
  if (state === 'paused') return t('已暂停');
  if (state === 'needs-pair') return t('需配对');
  if (state === 'degraded') return t('降级');
  if (state === 'unreachable') return t('离线');
  return t('未配对');
}
let bridgeFilterMode = 'all';
let lastBridgeLogsData = null;

function renderBridgeLogPanels() {
  const data = lastBridgeLogsData;
  $('bridgeFilterAll')?.classList.toggle('active', bridgeFilterMode === 'all');
  $('bridgeFilterWarn')?.classList.toggle('active', bridgeFilterMode === 'warn');
  if (!data || data.ok !== true) return;

  const rawEvents = Array.isArray(data.events) ? data.events.slice(-60).reverse() : [];
  const filteredEvents = bridgeFilterMode === 'warn'
    ? rawEvents.filter(ev => ev.level === 'warn' || ev.level === 'error')
    : rawEvents;
  renderBridgeListItems(
    $('bridgeEventList'),
    filteredEvents.slice(0, 30),
    bridgeFilterMode === 'warn' ? t('当前筛选下暂无告警或错误事件。') : t('当前暂无后台事件记录。'),
    ev => ({
      level: ev.level || 'info',
      left: `[${String(ev.category || 'heal')}] ${String(ev.code || '')}`,
      right: ev.at ? new Date(ev.at).toLocaleTimeString([], { hour12: false }) : '',
      body: String(ev.message || '') + (ev.detail ? ` — ${String(ev.detail)}` : ''),
    }),
  );

  const sysLines = [];
  for (const line of (Array.isArray(data.installLog) ? [...data.installLog].reverse().slice(0, 15) : [])) {
    sysLines.push({
      level: /\bERROR\b|FAILED/i.test(line) ? 'error' : (/\bWARN\b/i.test(line) ? 'warn' : 'info'),
      left: line.startsWith('[ac.log]') ? 'Win+R ac.log' : 'install.log',
      right: '',
      body: line,
    });
  }
  for (const line of (Array.isArray(data.daemonLog) ? [...data.daemonLog].reverse().slice(0, 20) : [])) {
    sysLines.push({
      level: /\bERROR\b|Fatal/i.test(line) ? 'error' : (/\bWARN\b/i.test(line) ? 'warn' : 'info'),
      left: 'daemon.log',
      right: '',
      body: line,
    });
  }
  const filteredSys = bridgeFilterMode === 'warn'
    ? sysLines.filter(item => item.level === 'warn' || item.level === 'error')
    : sysLines;
  renderBridgeListItems($('bridgeSystemLogList'), filteredSys, t('当前暂无安装或守护进程日志。'), item => item);

  const rawAudit = Array.isArray(data.audit) ? data.audit.slice(0, 35) : [];
  const filteredAudit = bridgeFilterMode === 'warn'
    ? rawAudit.filter(entry => entry.outcome === 'error' || entry.allowed === false || entry.outcome === 'blocked')
    : rawAudit;
  renderBridgeListItems($('bridgeAuditList'), filteredAudit.slice(0, 25), t('当前暂无 MCP 工具审计记录。'), entry => ({
    level: entry.outcome === 'error' ? 'error' : ((entry.allowed === false || entry.outcome === 'blocked') ? 'warn' : 'info'),
    left: `${String(entry.tool || 'tool')} (${String(entry.outcome || '')})`,
    right: entry.at ? new Date(entry.at).toLocaleTimeString([], { hour12: false }) : '',
    body: String(entry.summary || entry.reason || entry.outcome || ''),
  }));
}

let heroArt = null;

function bridgeChannelState(data) {
  const pe = data.publicEndpoint;
  const publicOk = Boolean(
    pe && typeof pe === 'object'
    && (String(pe.mcpUrl || pe.url || '').trim() || (pe.backup?.activeFailover === true && String(pe.backup?.mcpUrl || pe.backup?.url || '').trim()))
    && (['running', 'failover_active'].includes(String(pe.state || pe.status || '').toLowerCase()) || pe.backup?.activeFailover === true)
  );
  const transport = data.layers?.L3_transport;
  const legacyReady = (data.tunnelHealth?.ready ?? data.tunnelHealth?.healthy) === true;
  const profileId = data.officialProfile?.tunnelId;
  const runtimeId = data.oneClick?.tunnelId;
  const conflictingIds = profileId && runtimeId && profileId !== runtimeId;
  const held = data.tunnelHealth?.paused === true || data.tunnelHealth?.ambiguous === true || Boolean(data.tunnelHealth?.profileHold || data.profileHold);
  const official = !held && !conflictingIds && data.tunnelMode === 'openai' && (transport?.openaiTunnel?.ready ??
    (data.officialProfile?.valid === true && legacyReady)) === true;
  const tunnelOk = official || publicOk || (data.tunnelMode !== 'openai' &&
    (transport?.anyChannelReady ?? legacyReady) === true);
  const paused = data.paused === true || data.security?.paused === true || data.capabilities?.paused === true ||
    data.layers?.L6_revocation?.paused === true;
  const liveState = paused ? 'paused' : (tunnelOk ? 'ok' : 'degraded');
  return { liveState, official, paused };
}

function buildBridgeSummaryMarkdown(data) {
  const d = data || {};
  const version = reportedBridgeVersion(d);
  const lines = [
    `Agent Continue Bridge${version ? ' v' + version : ''} (${String(d.tunnelMode || '--')})`,
    `Ready: ${bridgeChannelState(d).liveState === 'ok'} | Doctor: ${d.doctor ? (d.doctor.ok ? 'PASS' : 'FAIL') : '--'}`,
  ];
  if (d.summary) {
    lines.push(`Alerts: warn=${d.summary.warnCount || 0}, error=${d.summary.errorCount || 0}, events=${d.summary.eventTotal || 0}`);
  }
  const mem = d.runtime?.memory;
  if (mem && typeof mem === 'object') {
    lines.push(`Memory: rss=${mem.rssMb ?? '--'} MB, heap=${mem.heapUsedMb ?? '--'}/${mem.heapTotalMb ?? '--'} MB, osFree=${mem.osFreeMb ?? '--'}/${mem.osTotalMb ?? '--'} MB`);
  }
  for (const ev of (Array.isArray(d.events) ? d.events.slice(-8) : [])) {
    lines.push(`- [${ev.level || 'info'}][${ev.category || 'heal'}] ${ev.code || ''}: ${ev.message || ''}`);
  }
  for (const l of (Array.isArray(d.installLog) ? d.installLog.slice(-4) : [])) {
    lines.push(`- [install] ${l}`);
  }
  for (const l of (Array.isArray(d.daemonLog) ? d.daemonLog.slice(-4) : [])) {
    lines.push(`- [daemon] ${l}`);
  }
  return lines.join('\n');
}
let bridgeRefreshId = 0;
let continueChatGPTSetup = false;
function setBridgeSetupAction(ready) {
  continueChatGPTSetup = ready;
  const button = $('openConnectWizard');
  if (button) button.textContent = ready ? t('继续配置 ChatGPT') : t('打开连接向导');
}
async function refreshBridgeSummaryAndLogs() {
  if (!$('bridgeSummaryState') && !$('bridgeLogsCard')) return;
  const refreshId = ++bridgeRefreshId;
  setBridgeSetupAction(false);
  setConnectStatusDot(null);
  lastBridgeLogsData = null;
  renderMemoryHealth();
  if ($('bridgeLogsBody')) $('bridgeLogsBody').hidden = true;
  if ($('bridgeLogsUnpaired')) $('bridgeLogsUnpaired').hidden = true;
  if ($('bridgeSummaryState')) $('bridgeSummaryState').textContent = t('连接状态未确认');
  if ($('bridgeLogBadge')) $('bridgeLogBadge').textContent = t('连接状态未确认');
  if ($('bridgeLogMeta')) $('bridgeLogMeta').textContent = '';
  try {
    const currentHealthRev = bridgeHealthRevision;
    const stored = await chrome.storage?.local?.get?.(['acExtToken', 'acBridgeHealth']).catch(() => null);
    const token = typeof stored?.acExtToken === 'string' ? stored.acExtToken.trim() : '';
    const cachedHealth = stored?.acBridgeHealth && typeof stored.acBridgeHealth === 'object' && !Array.isArray(stored.acBridgeHealth)
      ? stored.acBridgeHealth
      : null;
    if (currentHealthRev === bridgeHealthRevision) {
      cachedBridgeHealth = cachedHealth;
      renderHostPressurePill();
    }
    let permitted = false;
    try {
      const patterns = getDeclaredBridgeHostPatterns();
      permitted = (await chrome.permissions?.contains?.({ origins: patterns })) === true
        || (await chrome.permissions?.contains?.({ origins: [BRIDGE_HOST_PATTERN_POPUP] })) === true;
    } catch {
      permitted = false;
    }

    if (refreshId !== bridgeRefreshId) return;
    if (!permitted) {
      setConnectStatusDot(null);
      if ($('bridgeSummaryState')) {
        $('bridgeSummaryState').textContent = token
          ? t('未授权本机地址 · 打开向导完成连接')
          : t('未配对 · 打开向导 3 步一键打通');
      }
      if ($('bridgeLogBadge')) $('bridgeLogBadge').textContent = t('未授权');
      if ($('bridgeLogMeta')) $('bridgeLogMeta').textContent = t(`尚未授权访问本机连接器（${BRIDGE_ORIGIN_POPUP}）。`);
      if ($('bridgeLogsEmptyText')) $('bridgeLogsEmptyText').textContent = t('打开一键连接向导完成本机连接器配对后，可在此实时查看自愈事件、Doctor 体检与 MCP 审计日志。');
      if ($('bridgeLogsUnpaired')) $('bridgeLogsUnpaired').hidden = false;
      if ($('bridgeLogsBody')) $('bridgeLogsBody').hidden = true;
      return;
    }

    if (!token) {
      const state = cachedHealth?.state === 'needs-pair' ? 'needs-pair' : '';
      setConnectStatusDot(state || null);
      if ($('bridgeSummaryState')) {
        $('bridgeSummaryState').textContent = state === 'needs-pair'
          ? t('连接器需要重新配对')
          : t('未配对 · 打开向导 3 步一键打通');
      }
      if ($('bridgeLogBadge')) $('bridgeLogBadge').textContent = bridgeBadgeTextForState(state);
      if ($('bridgeLogMeta')) $('bridgeLogMeta').textContent = t('尚未配对本机连接器。');
      if ($('bridgeLogsEmptyText')) $('bridgeLogsEmptyText').textContent = t('打开一键连接向导完成本机连接器配对后，可在此实时查看自愈事件、Doctor 体检与 MCP 审计日志。');
      if ($('bridgeLogsUnpaired')) $('bridgeLogsUnpaired').hidden = false;
      if ($('bridgeLogsBody')) $('bridgeLogsBody').hidden = true;
      return;
    }

    // Cached readiness is not evidence of a live channel. Preserve a known pause.
    if (cachedHealth?.state === 'paused') {
      setConnectStatusDot('paused');
      if ($('bridgeSummaryState')) $('bridgeSummaryState').textContent = bridgeSummaryTextForState('paused');
      if ($('bridgeLogBadge')) $('bridgeLogBadge').textContent = bridgeBadgeTextForState('paused');
    }

    let activeOrigin = BRIDGE_ORIGIN_POPUP;
    if (getSupportedBridgePorts().length > 1) {
      const discovery = await discoverBridgeOrigin();
      if (refreshId !== bridgeRefreshId) return;
      activeOrigin = discovery.origin || BRIDGE_ORIGIN_POPUP;
    }

    let res = null;
    try {
      res = await fetch(`${activeOrigin}/ext/logs?limit=50`, {
        method: 'POST',
        headers: { 'X-Agent-Continue-Ext-Token': token },
        signal: AbortSignal.timeout(2500),
      });
    } catch {
      res = null;
    }

    if (refreshId !== bridgeRefreshId) return;
    if (!res) {
      if ($('bridgeLogsEmptyText')) $('bridgeLogsEmptyText').textContent = t('本机连接器暂未启动或未响应');
      setConnectStatusDot('unreachable');
      if ($('bridgeSummaryState')) $('bridgeSummaryState').textContent = t('本机连接器暂未启动或未响应');
      if ($('bridgeLogBadge')) $('bridgeLogBadge').textContent = t('离线');
      if ($('bridgeLogMeta')) $('bridgeLogMeta').textContent = t('无法连接本机连接器日志接口，请确认本地桥接服务已运行。');
      if ($('bridgeLogsUnpaired')) $('bridgeLogsUnpaired').hidden = false;
      if ($('bridgeLogsBody')) $('bridgeLogsBody').hidden = true;
      return;
    }

    if (res.status === 401 || res.status === 403) {
      if ($('bridgeLogsEmptyText')) $('bridgeLogsEmptyText').textContent = t('连接器需要重新配对');
      setConnectStatusDot('needs-pair');
      if ($('bridgeSummaryState')) $('bridgeSummaryState').textContent = t('连接器需要重新配对');
      if ($('bridgeLogBadge')) $('bridgeLogBadge').textContent = t('需配对');
      if ($('bridgeLogMeta')) $('bridgeLogMeta').textContent = t('尚未配对本机连接器。');
      if ($('bridgeLogsUnpaired')) $('bridgeLogsUnpaired').hidden = false;
      if ($('bridgeLogsBody')) $('bridgeLogsBody').hidden = true;
      return;
    }

    const data = res.ok ? await res.json().catch(() => null) : null;
    if (refreshId !== bridgeRefreshId) return;
    if (data?.ok !== true) {
      if ($('bridgeLogMeta')) $('bridgeLogMeta').textContent = t('日志暂不可用，请稍后刷新。');
      if ($('bridgeLogsEmptyText')) $('bridgeLogsEmptyText').textContent = t('日志暂不可用，请稍后刷新。');
      if ($('bridgeLogsUnpaired')) $('bridgeLogsUnpaired').hidden = false;
      return;
    }

    const { liveState, official, paused } = bridgeChannelState(data);
    const tunnelId = data.oneClick?.tunnelId || data.officialProfile?.tunnelId;
    setBridgeSetupAction(!paused && official && typeof tunnelId === 'string' && Boolean(tunnelId.trim()));
    setConnectStatusDot(liveState);
    if ($('bridgeSummaryState')) $('bridgeSummaryState').textContent = bridgeSummaryTextForState(liveState, data.capabilities?.activeTools, official);
    if ($('bridgeLogBadge')) $('bridgeLogBadge').textContent = bridgeBadgeTextForState(liveState);

    const fleetTotal = Number(data.fleet?.totalProfiles || 0);
    const fleetHealthy = Number(data.fleet?.healthyProfiles || 0);
    const docSummary = data.doctor ? `Doctor: ${data.doctor.ok ? 'PASS' : 'FAIL'}` : 'Doctor: --';
    const version = reportedBridgeVersion(data);
    const metaParts = [version ? `Bridge v${version}` : 'Bridge', docSummary];
    if (fleetTotal > 0) metaParts.push(`Profiles: ${fleetHealthy}/${fleetTotal}`);
    const warnCnt = Number(data.summary?.warnCount || 0);
    const errCnt = Number(data.summary?.errorCount || 0);
    if (warnCnt > 0 || errCnt > 0) metaParts.push(t`告警 ${warnCnt} · 错误 ${errCnt}`);
    if ($('bridgeLogMeta')) $('bridgeLogMeta').textContent = metaParts.join(' · ');

    lastBridgeLogsData = data;
    if ($('bridgeLogsUnpaired')) $('bridgeLogsUnpaired').hidden = true;
    if ($('bridgeLogsBody')) $('bridgeLogsBody').hidden = false;
    renderBridgeLogPanels();
    renderMemoryHealth();
  } catch {
    /* Non-fatal read-only popup summary refresh */
  }
}
function agentStateChipInfo(state) {
  const labels = {
    idle: [t('Agent：空闲'), 'idle'],
    working: [t('Agent：正常推进'), 'running'],
    'waiting-decision': [t('Agent：等待决策'), 'attention'],
    'waiting-approval': [t('Agent：等待权限'), 'attention'],
    'waiting-takeover': [t('Agent：等待接管'), 'attention'],
    'verifying-recovery': [t('Agent：验证恢复中'), 'attention'],
    'still-blocked': [t('Agent：操作后仍阻塞'), 'blocked'],
    'waiting-auth': [t('Agent：等待登录验证'), 'blocked'],
    'waiting-human': [t('Agent：等待人工处理'), 'attention'],
    completed: [t('Agent：已完成'), 'running'],
    unknown: [t('Agent：状态未知'), 'attention'],
  };
  return Object.hasOwn(labels, state) ? labels[state] : [t('Agent：状态未知'), 'attention'];
}
function renderAgentChip(job, agentStatus) {
  const agentEl = $('agentStateText');
  if (!agentEl) return;
  const stage = ['working', 'idle', 'unknown'].includes(agentStatus.state) && currentSendChip(job, Date.now());
  const [label, tone] = stage || agentStateChipInfo(agentStatus.state);
  if (agentEl.textContent !== label) agentEl.textContent = label;
  if (agentEl.dataset.tone !== tone) agentEl.dataset.tone = tone;
}
function renderDualStatus(job, agentStatus = resolveAgentStatus(job)) {
  const enabled = job?.enabled === true;
  const schedEl = $('schedulerStateText');
  if (schedEl) {
    schedEl.textContent = enabled ? t('调度器：运行中') : job ? t('调度器：已暂停') : t('调度器：未开始');
    schedEl.dataset.tone = enabled ? 'running' : job ? 'paused' : 'idle';
  }
  renderAgentChip(job, agentStatus);
  const bannerEl = $('agentDecisionBanner');
  if (bannerEl) {
    const showBanner = BANNER_AGENT_STATES.has(agentStatus.state);
    bannerEl.hidden = !showBanner;
    bannerEl.classList.toggle('danger', agentStatus.state === 'still-blocked' || agentStatus.state === 'waiting-auth' || agentStatus.state === 'waiting-human');
    if (showBanner) {
      $('decisionTypeText').textContent = requestTypeLabel(agentStatus.requestType, agentStatus.state);
      const elapsed = formatElapsedMmSs(agentStatus.sinceAt);
      $('decisionWaitText').textContent = t`已等待 ${elapsed}`;
      $('decisionPolicyText').textContent = policyOutcomeLabel(agentStatus.policyOutcome, agentStatus.state);
    } else {
      $('decisionTypeText').textContent = '';
      $('decisionWaitText').textContent = '';
      $('decisionPolicyText').textContent = '';
    }
  }
}
function paint(job) {
  const sourceIdentity = job?.enabled ? `job:${job.id}` : 'draft';
  latestJob = job;
  if (currentSourceIdentity !== sourceIdentity) { hidePrompt(); closeQueueEditor(); currentSourceIdentity = sourceIdentity; }
  const config = displayedConfig();
  const policy = normalizeDecisionPolicy(config.decisionPolicy ?? DEFAULT_DECISION_POLICY_FALLBACK);
  const taskId = typeof config.taskId === 'string' ? config.taskId : '';
  const enabled = job?.enabled === true;
  const busy = !!pendingAction || !!startPreparation || importing || permissionRequestInFlight;
  const activating = !!startPreparation || pendingAction === 'START' || pendingAction === 'RESUME';
  const blocked = job?.needsAttention || ['waiting', 'blocked', 'unknown'].includes(job?.phase);
  const agentStatus = resolveAgentStatus(job);
  const badgeAttention = (enabled && (blocked || BANNER_AGENT_STATES.has(agentStatus.state)))
    || ['waiting-decision', 'still-blocked', 'waiting-auth', 'waiting-human'].includes(agentStatus.state);
  const heroState = badgeAttention ? 'attention' : (!enabled ? (job ? 'paused' : 'idle') : 'running');
  const heroStage = $('heroStage');
  if (heroStage && heroStage.dataset.heroState !== heroState) {
    heroStage.dataset.heroState = heroState;
    heroArt?.renderNow?.();
  }
  heroArt?.setActive?.(enabled && activePanel === 'task');
  let badgeText;
  if (agentStatus.state === 'waiting-decision') badgeText = t('等待决策');
  else if (agentStatus.state === 'still-blocked') badgeText = t('仍阻塞');
  else if (agentStatus.state === 'waiting-auth') badgeText = t('待人工验证');
  else if (agentStatus.state === 'waiting-human') badgeText = t('待人工处理');
  else if (enabled) badgeText = (blocked || BANNER_AGENT_STATES.has(agentStatus.state)) ? t('运行 · 等待') : t('运行中');
  else badgeText = job ? t('已暂停') : t('未开始');
  $('badge').textContent = badgeText;
  $('badge').classList.toggle('on', enabled && !badgeAttention);
  $('badge').classList.toggle('attention', badgeAttention);
  renderDualStatus(job, agentStatus);
  $('target').textContent = job ? formatDisplayTargetLabel(job.url, job.title) : t('选择你希望持续推进的页面');
  $('targetState').textContent = enabled ? t('已绑定') : job ? t('已暂停') : t('尚未绑定');
  $('statusText').textContent = job?.statusText || t('先设置提示词，再绑定你的 dot、ChatGPT、Gemini 或 Claude 会话。');
  const automaticSent = job?.sentCount || 0;
  const manualSent = job?.manualSentCount || 0;
  $('sentCount').textContent = String(automaticSent + manualSent);
  $('sentCount').title = t`扩展发送：${automaticSent}；手动发送：${manualSent}`;
  $('nextAt').textContent = enabled && job?.nextAt ? new Date(job.nextAt).toLocaleTimeString(getLanguage() === 'zh_CN' ? 'zh-CN' : 'en-US', { hour: '2-digit', minute: '2-digit' }) : t('尚未计时');
  $('runMode').textContent = config.mode === 'queue-once' ? t('队列 · 执行一遍') : config.maxSends > 0 ? t`上限 ${config.maxSends} 次` : t('无限循环');
  $('protection').textContent = t('标签保护 · ') + (!enabled ? t('待启动') : ({ active: t('已启用'), off: t('关闭'), unavailable: t('不可用') }[job.discardProtection] || t('检查中')));
  $('powerStatus').textContent = t('电脑防休眠 · ') + (enabled && config.keepAwake ? (job.systemAwake === true ? t('已启用') : t('不可用')) : t('关闭'));
  for (const [id, value] of Object.entries({ interval: config.intervalMinutes, maxSends: config.maxSends,
    stopMarkers: (config.stopMarkers || []).join('\n'), mode: config.mode, scheduleMode: config.scheduleMode, takeoverReply: config.takeoverReply ?? '', sendMethod: config.sendMethod,
    quietStart: config.quietHours.start, quietEnd: config.quietHours.end,
    policyReleasePolicy: policy.releasePolicy, taskCorrelationId: taskId })) setField(id, value);
  $('taskCorrelationId')?.setAttribute('aria-invalid', isValidTaskId(taskId) ? 'false' : 'true');
  for (const [id, value] of Object.entries({ preventDiscard: config.preventDiscard, keepAwake: config.keepAwake,
    startImmediately: config.startImmediately, waitForIdle: config.waitForIdle, autoAllow: config.autoAllow, taskAutoAllow: config.autoAllow, autoAllowPromptFallback: config.autoAllowPromptFallback, autoAuthorizeTakeover: config.autoAuthorizeTakeover, taskAutoAuthorizeTakeover: config.autoAuthorizeTakeover, unlimitedTakeover: config.unlimitedTakeover, autoContinueGeneration: config.autoContinueGeneration, quietEnabled: config.quietHours.enabled,
    decisionPolicyEnabled: policy.enabled, taskAutoUnblockSafe: policy.enabled, policyAllowLocalFallback: policy.allowLocalFallback, policyAllowContinueInvestigation: policy.allowContinueInvestigation, policyAllowContinueDev: policy.allowContinueDev, policyBlockOtherAccount: policy.blockOtherAccountSubmit })) $(id).checked = !!value;
  if ($('taskFullAutoApproval')) $('taskFullAutoApproval').checked = !!config.fullAutoApproval;
  const safePresetActive = isSafeDecisionPolicyPreset(policy);
  const taskUnblockStateEl = $('taskAutoUnblockState');
  if (taskUnblockStateEl) {
    if (!policy.enabled && config.autoAllow) {
      taskUnblockStateEl.textContent = t('未开 · 卡片暂停');
      taskUnblockStateEl.dataset.tone = 'warn';
      taskUnblockStateEl.title = t('常规工具自动允许已开启，但结构化决策 Auto-Unblock 仍关闭；遇到 Dot 2-4 项选择卡片会暂停等待。');
    } else if (!policy.enabled) {
      taskUnblockStateEl.textContent = t('已关闭');
      taskUnblockStateEl.dataset.tone = 'off';
      taskUnblockStateEl.title = t('结构化 Dot 决策卡片默认暂停等待人工选择。');
    } else if (safePresetActive) {
      taskUnblockStateEl.textContent = t('安全预设已开');
      taskUnblockStateEl.dataset.tone = 'on';
      taskUnblockStateEl.title = t('已开启本地替代、排查与开发重试；正式发布仍需询问，他人账号提交保持拦截。');
    } else if (policy.releasePolicy !== 'ask' || !policy.blockOtherAccountSubmit) {
      taskUnblockStateEl.textContent = t('自定义 · 含放宽');
      taskUnblockStateEl.dataset.tone = 'warn';
      taskUnblockStateEl.title = t('当前决策策略与安全预设不同（发布策略或跨账号保护已调整）。');
    } else {
      taskUnblockStateEl.textContent = t('自定义已开');
      taskUnblockStateEl.dataset.tone = 'custom';
      taskUnblockStateEl.title = t('已按自定义子规则开启 Auto-Unblock（正式发布仍需询问，他人账号提交保持拦截）。');
    }
  }
  $('start').hidden = enabled || activating; $('start').disabled = !loaded || busy;
  $('pause').hidden = !enabled && !activating; $('pause').disabled = false;
  $('resume').hidden = enabled || activating || !job; $('resume').disabled = !loaded || busy;
  $('check').disabled = !loaded || busy; $('sendNow').disabled = busy || !enabled;
  $('targetSelect').disabled = !loaded || busy || enabled;
  for (const id of [...configFields, 'taskFullAutoApproval', 'taskAutoAllow', 'taskAutoAuthorizeTakeover', 'taskAutoUnblockSafe', 'enableSafeDecisionPreset', 'enableUnlimitedMode', 'keepAwake', 'encoding', 'queueName', 'queueText', 'templateName', 'templateSelect', 'manualSubmissionSequence']) { if ($(id)) $(id).disabled = !canEdit(); }
  $('prompt').readOnly = enabled || busy; $('prompt').disabled = !loaded;
  $('togglePrompt').disabled = !loaded || importing;
  for (const id of editableButtons) $(id).disabled = !canEdit();
  $('dropZone').setAttribute('aria-disabled', String(!canEdit()));
  for (const button of document.querySelectorAll('[data-interval]')) {
    button.disabled = !canEdit(); button.classList.toggle('selected', Number(button.dataset.interval) === config.intervalMinutes);
  }
  $('quietStart').disabled = !canEdit() || !config.quietHours.enabled;
  $('quietEnd').disabled = !canEdit() || !config.quietHours.enabled;
  const optStateEl = $('optionalSitesState');
  const optBtnEl = $('enableOptionalSites');
  if (optStateEl && optBtnEl) {
    const hasGemini = optionalSites?.gemini === true;
    const hasClaude = optionalSites?.claude === true;
    if (hasGemini && hasClaude) {
      optStateEl.textContent = t('Gemini & Claude · 已授权');
      optBtnEl.hidden = true;
      optBtnEl.disabled = true;
    } else if (hasGemini) {
      optStateEl.textContent = t('已授权 Gemini · Claude 未授权');
      optBtnEl.textContent = t('授权访问 Claude');
      optBtnEl.hidden = false;
      optBtnEl.disabled = !loaded || busy;
    } else if (hasClaude) {
      optStateEl.textContent = t('已授权 Claude · Gemini 未授权');
      optBtnEl.textContent = t('授权访问 Gemini');
      optBtnEl.hidden = false;
      optBtnEl.disabled = !loaded || busy;
    } else {
      optStateEl.textContent = t('Gemini / Claude · 未授权');
      optBtnEl.textContent = t('授权访问 Gemini / Claude');
      optBtnEl.hidden = false;
      optBtnEl.disabled = !loaded || busy;
    }
  }
  const deliveryHint = config.waitForIdle ? t('当前方式：等待 Agent 空闲再发送。') : t('当前方式：到点打断并发送。');
  const submitHint = t('提交方式：') + ({ auto: t('自动选择单次提交'), 'ctrl-enter': t('仅 Ctrl+Enter'), button: t('仅发送按钮') }[config.sendMethod] || t('自动选择单次提交')) + t('。');
  const cadenceHint = (config.scheduleMode === 'after-reply' ? t('已选择回复结束后才开始下一间隔。') : '') + (config.fullAutoApproval ? t('已开启全自动授权接管（提示词已授权 · 无限同意 · 永不暂停）。') : '') + (config.autoAllow ? t('已开启常规权限自动允许。') : '') + (config.autoAllow && config.autoAllowPromptFallback ? t('已开启无法点击工具确认时的聊天授权回退。') : '') + (config.autoAuthorizeTakeover ? t('已开启 Dot 接管与登录授权自动回复。') : '') + (config.autoAuthorizeTakeover && config.unlimitedTakeover ? t('已解除接管上限。') : '') + (config.autoContinueGeneration ? t('已开启继续生成与错误重试。') : '') + (policy.enabled ? t('已开启 Auto-Unblock 决策策略。') : '');
  $('configHint').textContent = deliveryHint + submitHint + cadenceHint + (enabled
    ? t('这里显示正在运行任务的实际配置。暂停后可编辑；“继续原任务”会沿用原配置。')
    : job ? t('修改设置后点击“绑定目标并开始”建立新任务。“继续原任务”沿用原提示词、间隔和计数。')
      : t('默认每 20 分钟重复同一条提示词，不设发送次数上限。首次发送从启动时计时。'));
  renderPromptMeta(config); renderQueue(config); renderTargets(); renderCountdown(); renderParallelTasks(); syncSafeReloadButtonState();
}
async function refresh() {
  const requestId = ++stateRequest;
  const listRevision = diagnosticListRevision;
  const currentLogRevision = logRevision;
  const currentJobRevision = jobRevision;
  const currentTasksRevision = tasksRevision;
  const currentContentEpoch = contentEpoch;
  void refreshDiagnosticHealth();
  try {
    const localRevision = localDiagnosticHealthRevision;
    const sessionRevision = sessionDiagnosticHealthRevision;
    const state = await request({ type: 'GET_STATE' });
    if (!state?.ok) throw new Error(state?.error || t('无法读取扩展状态。'));
    if (requestId < appliedStateRequest) return;
    appliedStateRequest = requestId;
    const split = detectSwSplitBrain(state);
    lastObservedSwOutdated = split.swOutdated;
    lastObservedAnySending = split.anySending;
    if ($('heroVersionTag')) {
      $('heroVersionTag').textContent = split.swOutdated
        ? `V${split.liveSwVersion || '?'}→${BUNDLE_VERSION}`
        : `V${BUNDLE_VERSION}`;
    }
    if (split.swOutdated) {
      if (!split.anySending) {
        const guard = await chrome.storage?.local?.get?.(['acSwAutoReloadVer', 'acSwAutoReloadAt']).catch(() => null);
        const triedRecently = guard?.acSwAutoReloadVer === BUNDLE_VERSION
          && Number.isFinite(guard?.acSwAutoReloadAt)
          && (Date.now() - guard.acSwAutoReloadAt < 60_000);
        if (!triedRecently) {
          await chrome.storage?.local?.set?.({ acSwAutoReloadVer: BUNDLE_VERSION, acSwAutoReloadAt: Date.now() }).catch(() => undefined);
          tell(t('检测到扩展已更新至新版本，正在自动重载后台服务…'));
          setTimeout(() => { try { chrome.runtime.reload(); } catch {} }, 60);
          return;
        }
      }
      extUpdateState = {
        ...(extUpdateState || {}),
        currentVersion: split.liveSwVersion || 'old',
        appliedVersion: BUNDLE_VERSION,
        latestVersion: BUNDLE_VERSION,
        reloadRequired: true,
        storeManaged: false,
      };
      renderExtUpdateBanner();
      tell(
        split.anySending
          ? t('扩展文件已更新；当前有消息正在发送，完成后请点击“立即重新加载”。')
          : t('后台服务仍是旧版本，请点击“立即重新加载”同步新版本。'),
        true,
      );
    }
    if (state.configAvailable !== false && currentContentEpoch === contentEpoch
        && typeof state.draftGeneration === 'string' && Number.isSafeInteger(state.draftRevision)) {
      if (!loaded) { draftConfig = normalized(state.config); loaded = true; }
      persistedDraft = readConfig(normalized(state.config), { allowEmpty: true });
      draftGeneration = state.draftGeneration;
      draftRevision = state.draftRevision;
    }
    if (!loaded && state.configAvailable === false && currentContentEpoch === contentEpoch) {
      tell(t('配置暂时无法读取；暂停仍可使用，重试前不会覆盖本地配置。'), true);
    }
    targets = Array.isArray(state.availableTargets) ? state.availableTargets : targets;
    if (state.optionalSites && typeof state.optionalSites === 'object') {
      optionalSites = {
        gemini: state.optionalSites.gemini === true,
        claude: state.optionalSites.claude === true,
      };
    }
    if (currentLogRevision === logRevision && Array.isArray(state.logs)) { logs = state.logs; renderLogs(); }
    if (localRevision === localDiagnosticHealthRevision && sessionRevision === sessionDiagnosticHealthRevision) {
      diagnosticsReadUnconfirmed = state.diagnosticsReadIncomplete === true || state.diagnosticsHealth?.persistence === 'unknown';
    }
    if (listRevision === diagnosticListRevision && Array.isArray(state.deliveryDiagnostics)) deliveryDiagnostics = state.deliveryDiagnostics;
    if (localRevision === localDiagnosticHealthRevision && sessionRevision === sessionDiagnosticHealthRevision &&
        state.diagnosticsHealth?.persistence === 'degraded') {
      degradedDiagnosticHealth = state.diagnosticsHealth;
      void refreshDiagnosticHealth();
    }
    diagnosticHealth = degradedDiagnosticHealth || sessionDiagnosticHealth || localDiagnosticHealth;
    renderDeliveryDiagnostics();
    if (currentTasksRevision === tasksRevision) {
      if (Number.isInteger(state.maxTasks) && state.maxTasks > 0) maxParallelTasks = state.maxTasks;
      hasServerTasks = Array.isArray(state.tasks);
      parallelTasks = normalizeTaskSummaries(state);
      activeTaskId = typeof state.activeTaskId === 'string' && state.activeTaskId
        ? state.activeTaskId
        : (state.job?.id || parallelTasks[0]?.id || null);
      lastParallelSyncAt = Date.now();
    }
    paint(currentJobRevision === jobRevision ? state.job || null : latestJob);
  } catch (error) { if (requestId === stateRequest) tell(safeFailure(error), true); }
}
function buildCoarseEnvironment(platform, language) {
  const ua = typeof globalThis.navigator?.userAgent === 'string' ? globalThis.navigator.userAgent : '';
  let browserFlavor = 'other';
  let browserMajor = null;
  const edgeMatch = /\bEdg(?:A|iOS)?\/(\d{1,3})\b/.exec(ua);
  const firefoxMatch = /\bFirefox\/(\d{1,3})\b/.exec(ua);
  const chromeMatch = /\b(Chrome|Chromium|CriOS)\/(\d{1,3})\b/.exec(ua);
  if (edgeMatch) { browserFlavor = 'edge'; browserMajor = Number(edgeMatch[1]); }
  else if (firefoxMatch) { browserFlavor = 'firefox'; browserMajor = Number(firefoxMatch[1]); }
  else if (chromeMatch) {
    browserFlavor = chromeMatch[1] === 'Chromium' ? 'chromium' : 'chrome';
    browserMajor = Number(chromeMatch[2]);
  }
  const hasValidMajor = Number.isSafeInteger(browserMajor) && browserMajor >= 1 && browserMajor <= 999;
  const browserLabel = { edge: 'Edge', firefox: 'Firefox', chrome: 'Chrome', chromium: 'Chromium' }[browserFlavor] || '';
  const browser = browserLabel && hasValidMajor ? `${browserLabel} ${browserMajor}` : 'unknown';
  const env = { platform, browser, browserFlavor, language };
  if (hasValidMajor) env.browserMajor = browserMajor;
  const w = Number(globalThis.innerWidth);
  if (Number.isFinite(w) && w > 0) {
    env.viewportBucket = w < 640 ? 'xs' : w < 960 ? 'sm' : w < 1280 ? 'md' : w < 1680 ? 'lg' : 'xl';
  }
  const dpr = Number(globalThis.devicePixelRatio);
  if (Number.isFinite(dpr) && dpr > 0) {
    env.dprBucket = dpr < 1.25 ? '1' : dpr < 1.75 ? '1.5' : dpr < 2.5 ? '2' : '3';
  }
  return env;
}
function formatUptimeShort(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '--';
  const totalSec = Math.floor(ms / 1000);
  const d = Math.floor(totalSec / 86400);
  const h = Math.floor((totalSec % 86400) / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}
function formatMemoryNum(val) {
  return Number.isFinite(val) && val >= 0 ? String(Math.round(val)) : '--';
}
function setMemoryPolicyStatus(text, isError = false) {
  const el = $('memoryPolicyStatus');
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('error', isError);
}
function syncMemoryPolicyForm(policy) {
  if (!policy || typeof policy !== 'object') return;
  const modeEl = $('memoryKeepWarmMode');
  const warnEl = $('memoryMaxHeapWarnMb');
  const reloadEl = $('memoryMaxHeapReloadMb');
  const domEl = $('memoryMaxDomNodesWarn');
  const domReloadEl = $('memoryMaxDomNodesReload');
  const coolEl = $('memoryIdleReloadCooldownMin');
  if (modeEl && ['active-only', 'always', 'off'].includes(policy.keepWarmMode)) modeEl.value = policy.keepWarmMode;
  if (warnEl && Number.isFinite(policy.maxTabHeapWarnMb)) warnEl.value = String(policy.maxTabHeapWarnMb);
  if (reloadEl && Number.isFinite(policy.maxTabHeapReloadMb)) reloadEl.value = String(policy.maxTabHeapReloadMb);
  if (domEl && Number.isFinite(policy.maxDomNodesWarn)) domEl.value = String(policy.maxDomNodesWarn);
  if (domReloadEl && Number.isFinite(policy.maxDomNodesReload)) domReloadEl.value = String(policy.maxDomNodesReload);
  if (coolEl && Number.isFinite(policy.idleReloadCooldownMin)) coolEl.value = String(policy.idleReloadCooldownMin);
}
function resolveHostPressureLevel(health) {
  if (!health || typeof health !== 'object' || Array.isArray(health)) return null;
  if (health.pressureLevel === 'normal' || health.pressureLevel === 'constrained' || health.pressureLevel === 'severe') {
    return health.pressureLevel;
  }
  if (health.memoryConstrained === true) return 'constrained';
  if (health.memoryConstrained === false) return 'normal';
  return null;
}
function renderHostPressurePill() {
  const pill = $('memoryHostPressure');
  if (!pill) return;
  const level = resolveHostPressureLevel(cachedBridgeHealth);
  if (level === 'severe') {
    pill.textContent = t('严重受限');
    pill.dataset.tone = 'danger';
  } else if (level === 'constrained') {
    pill.textContent = t('资源受限');
    pill.dataset.tone = 'warn';
  } else if (level === 'normal') {
    pill.textContent = t('压力正常');
    pill.dataset.tone = 'ok';
  } else {
    pill.textContent = '--';
    pill.dataset.tone = '';
  }
}
function resolveActiveReloadTarget() {
  if (activeTaskId) {
    const activeMatch = parallelTasks.find(task => task && task.id === activeTaskId);
    if (activeMatch) {
      if (Number.isInteger(activeMatch.tabId) && activeMatch.tabId >= 0) {
        return {
          tabId: activeMatch.tabId,
          taskId: typeof activeMatch.id === 'string' && activeMatch.id ? activeMatch.id : undefined,
        };
      }
      return null;
    }
  }
  if (latestJob && (!activeTaskId || latestJob.id === activeTaskId)) {
    if (Number.isInteger(latestJob.tabId) && latestJob.tabId >= 0) {
      return {
        tabId: latestJob.tabId,
        taskId: typeof latestJob.id === 'string' && latestJob.id ? latestJob.id : undefined,
      };
    }
    if (activeTaskId && latestJob.id === activeTaskId) return null;
  }
  const candidates = [];
  if (latestJob) candidates.push(latestJob);
  for (const task of parallelTasks) {
    if (task && !candidates.includes(task)) candidates.push(task);
  }
  for (const candidate of candidates) {
    if (Number.isInteger(candidate?.tabId) && candidate.tabId >= 0) {
      return {
        tabId: candidate.tabId,
        taskId: typeof candidate.id === 'string' && candidate.id ? candidate.id : undefined,
      };
    }
  }
  return null;
}
function syncSafeReloadButtonState() {
  const btn = $('safeReloadTabBtn');
  if (!btn) return;
  const next = safeReloadBusy || !resolveActiveReloadTarget();
  if (btn.disabled !== next) btn.disabled = next;
}
function renderSafeReloadStatus() {
  const el = $('safeReloadStatus');
  if (!el) return;
  if (!safeReloadStatusState) {
    el.textContent = '';
    el.dataset.tone = '';
    el.hidden = true;
    return;
  }
  if (safeReloadStatusState.pending) {
    el.textContent = t('正在检查并安全重载标签页…');
    el.dataset.tone = '';
    el.hidden = false;
    return;
  }
  const entry = safeReloadStatusState.code && Object.hasOwn(SAFE_RELOAD_CODES, safeReloadStatusState.code)
    ? SAFE_RELOAD_CODES[safeReloadStatusState.code]
    : null;
  if (entry) {
    el.textContent = t(entry[0]);
    el.dataset.tone = entry[1];
  } else {
    el.textContent = t('安全重载未完成，请稍后重试。');
    el.dataset.tone = 'error';
  }
  el.hidden = false;
}
async function handleSafeReloadTab() {
  if (safeReloadBusy) return;
  const target = resolveActiveReloadTarget();
  if (!target) {
    safeReloadStatusState = { code: 'task_not_found' };
    syncSafeReloadButtonState();
    renderSafeReloadStatus();
    return;
  }
  safeReloadBusy = true;
  safeReloadStatusState = { pending: true };
  syncSafeReloadButtonState();
  renderSafeReloadStatus();
  try {
    const message = { type: 'SAFE_RELOAD_TAB', tabId: target.tabId };
    if (target.taskId) message.taskId = target.taskId;
    const response = await request(message);
    if (response?.ok === true) {
      safeReloadStatusState = { code: 'ok' };
      void refreshTelemetrySummary();
    } else {
      const matchedCode = [response?.reason, response?.code, response?.error]
        .find(candidate => typeof candidate === 'string' && Object.hasOwn(SAFE_RELOAD_CODES, candidate));
      safeReloadStatusState = matchedCode ? { code: matchedCode } : { fallback: true };
    }
  } catch {
    safeReloadStatusState = { fallback: true };
  } finally {
    safeReloadBusy = false;
    syncSafeReloadButtonState();
    renderSafeReloadStatus();
  }
}
function renderMemoryHealth() {
  if (!$('memoryHealthCard')) return;
  renderHostPressurePill();
  syncSafeReloadButtonState();
  renderSafeReloadStatus();
  const sum = telemetrySummary;
  const badge = $('memoryHealthBadge');
  const storageText = $('memoryStorageText');
  const shedBadge = $('memoryShedBadge');
  const barWrap = $('memoryStorageBarWrap');
  const barFill = $('memoryStorageBar');
  const uptimeEl = $('memorySwUptime');
  const bootsEl = $('memorySwBoots');
  const kwEl = $('memoryKeepWarm');
  const bridgeEl = $('memoryBridgeRam');
  const warnHint = $('memoryWarnHint');
  const emptyEl = $('memorySlotEmpty');
  const tableWrap = $('memorySlotTableWrap');
  const tbody = $('memorySlotTableBody');

  const bridgeMem = lastBridgeLogsData?.runtime?.memory;
  if (bridgeEl) {
    if (bridgeMem && Number.isFinite(bridgeMem.rssMb) && Number.isFinite(bridgeMem.osFreeMb)) {
      bridgeEl.textContent = `${Math.round(bridgeMem.rssMb)} / ${Math.round(bridgeMem.osFreeMb)} MB`;
      bridgeEl.title = Number.isFinite(bridgeMem.osTotalMb)
        ? `Bridge RSS ${bridgeMem.rssMb} MB · OS free ${bridgeMem.osFreeMb} / ${bridgeMem.osTotalMb} MB`
        : `Bridge RSS ${bridgeMem.rssMb} MB · OS free ${bridgeMem.osFreeMb} MB`;
    } else {
      bridgeEl.textContent = '--';
      bridgeEl.title = '';
    }
  }

  if (!sum) {
    if (badge) { badge.textContent = t('未加载'); badge.dataset.tone = ''; }
    if (storageText) storageText.textContent = '-- / 10 MB';
    if (shedBadge) shedBadge.hidden = true;
    if (barFill) { barFill.style.width = '0%'; barFill.dataset.tone = ''; }
    if (barWrap) barWrap.setAttribute('aria-valuenow', '0');
    if (uptimeEl) uptimeEl.textContent = '--';
    if (bootsEl) bootsEl.textContent = '--';
    if (kwEl) kwEl.textContent = '-- / --';
    if (warnHint) warnHint.hidden = true;
    if (emptyEl) emptyEl.hidden = false;
    if (tableWrap) tableWrap.hidden = true;
    return;
  }

  const totalBytes = Number.isFinite(sum.storageBytesTotal) && sum.storageBytesTotal >= 0 ? sum.storageBytesTotal : 0;
  const quotaBytes = Number.isFinite(sum.storageQuotaBytes) && sum.storageQuotaBytes > 0 ? sum.storageQuotaBytes : 10 * 1024 * 1024;
  const usedMb = totalBytes / (1024 * 1024);
  const quotaMb = Math.max(1, Math.round(quotaBytes / (1024 * 1024)));
  const pct = Math.min(100, Math.max(0, Math.round((totalBytes / quotaBytes) * 100)));
  if (storageText) storageText.textContent = `${usedMb.toFixed(2)} / ${quotaMb} MB`;
  if (barFill) {
    barFill.style.width = `${pct}%`;
    barFill.dataset.tone = pct >= 85 ? 'danger' : (pct >= 70 ? 'warn' : '');
  }
  if (barWrap) barWrap.setAttribute('aria-valuenow', String(pct));

  const shedCount = Number.isSafeInteger(sum.shedCount) && sum.shedCount > 0 ? sum.shedCount : 0;
  if (shedBadge) {
    shedBadge.hidden = shedCount === 0;
    if (shedCount > 0) shedBadge.textContent = t`已裁剪：${shedCount}`;
  }
  if (uptimeEl) uptimeEl.textContent = formatUptimeShort(sum.swUptimeMs);
  if (bootsEl) {
    bootsEl.textContent = Number.isSafeInteger(sum.swBootCount) && sum.swBootCount >= 0 ? String(sum.swBootCount) : '--';
    bootsEl.title = typeof sum.swBootReason === 'string' && sum.swBootReason ? sum.swBootReason : '';
  }
  if (kwEl) {
    const active = Number.isSafeInteger(sum.keepWarmActive) && sum.keepWarmActive >= 0 ? sum.keepWarmActive : '--';
    const desired = Number.isSafeInteger(sum.keepWarmDesired) && sum.keepWarmDesired >= 0 ? sum.keepWarmDesired : '--';
    kwEl.textContent = `${active} / ${desired}`;
  }

  const slots = Array.isArray(sum.slots) ? sum.slots.filter(slot => slot && typeof slot === 'object') : [];
  let anyWarn = false;
  if (tbody) {
    tbody.replaceChildren();
    for (const slot of slots) {
      const tr = document.createElement('tr');
      if (slot.overWarn === true) {
        tr.classList.add('is-warn');
        anyWarn = true;
      }
      const visText = slot.visibilityState === 'visible' ? t('可见')
        : (slot.visibilityState === 'hidden' ? t('隐藏') : '--');
      const kwText = slot.keepWarmHeld === true ? t('是')
        : (slot.keepWarmHeld === false ? t('否') : '--');
      const heapText = Number.isFinite(slot.heapUsedMb)
        ? `${formatMemoryNum(slot.heapUsedMb)}/${formatMemoryNum(slot.heapLimitMb)}`
        : '--';
      const cells = [
        Number.isSafeInteger(slot.slotIdx) ? `#${slot.slotIdx}` : '--',
        typeof slot.targetKind === 'string' && slot.targetKind ? slot.targetKind : '--',
        heapText,
        formatMemoryNum(slot.domNodes),
        formatMemoryNum(slot.turns),
        visText,
        kwText,
      ];
      for (const value of cells) {
        const td = document.createElement('td');
        td.textContent = value;
        tr.append(td);
      }
      tbody.append(tr);
    }
  }
  if (emptyEl) emptyEl.hidden = slots.length > 0;
  if (tableWrap) tableWrap.hidden = slots.length === 0;
  if (warnHint) warnHint.hidden = !anyWarn;
  if (badge) {
    if (anyWarn || pct >= 85 || shedCount > 0) {
      badge.textContent = t('高占用');
      badge.dataset.tone = 'warn';
    } else if (pct >= 70) {
      badge.textContent = t('偏高');
      badge.dataset.tone = 'warn';
    } else {
      badge.textContent = t('正常');
      badge.dataset.tone = 'ok';
    }
  }
}
async function refreshTelemetrySummary() {
  if (!$('memoryHealthCard')) return;
  const reqId = ++telemetrySummaryRequest;
  try {
    const response = await request({ type: 'GET_TELEMETRY_SUMMARY' });
    if (reqId !== telemetrySummaryRequest) return;
    if (response?.ok === true && response.summary && typeof response.summary === 'object') {
      telemetrySummary = response.summary;
      if (response.summary.policy && typeof response.summary.policy === 'object') {
        currentMemoryPolicy = response.summary.policy;
        if (!memoryPolicyDirty) syncMemoryPolicyForm(currentMemoryPolicy);
      }
      renderMemoryHealth();
      if (response.summary.policy) return;
    }
    if (!currentMemoryPolicy) {
      const policyRes = await request({ type: 'GET_MEMORY_POLICY' }).catch(() => null);
      if (reqId !== telemetrySummaryRequest) return;
      if (policyRes?.ok === true && policyRes.policy && typeof policyRes.policy === 'object') {
        currentMemoryPolicy = policyRes.policy;
        if (!memoryPolicyDirty) syncMemoryPolicyForm(currentMemoryPolicy);
      }
    }
  } catch {
    /* Non-fatal when SW does not expose telemetry summary yet. */
  }
}
async function saveMemoryPolicy() {
  if (memoryPolicySaving) return;
  const mode = $('memoryKeepWarmMode')?.value || 'active-only';
  const readNum = (id) => {
    const raw = $(id)?.value;
    if (typeof raw !== 'string' || raw.trim() === '') return NaN;
    return Number(raw.trim());
  };
  const maxTabHeapWarnMb = readNum('memoryMaxHeapWarnMb');
  const maxTabHeapReloadMb = readNum('memoryMaxHeapReloadMb');
  const maxDomNodesWarn = readNum('memoryMaxDomNodesWarn');
  const maxDomNodesReload = readNum('memoryMaxDomNodesReload');
  const idleReloadCooldownMin = readNum('memoryIdleReloadCooldownMin');
  if (![maxTabHeapWarnMb, maxTabHeapReloadMb, maxDomNodesWarn, maxDomNodesReload, idleReloadCooldownMin].every(n => Number.isFinite(n))) {
    setMemoryPolicyStatus(t('请填写有效的内存策略数值。'), true);
    return;
  }
  if (maxTabHeapReloadMb > 0 && maxTabHeapWarnMb > 0 && maxTabHeapReloadMb < maxTabHeapWarnMb) {
    setMemoryPolicyStatus(t('空闲重载阈值需为 0，或不低于堆告警阈值。'), true);
    return;
  }
  if (maxDomNodesReload > 0 && maxDomNodesWarn > 0 && maxDomNodesReload < maxDomNodesWarn) {
    setMemoryPolicyStatus(t('DOM 空闲重载阈值需为 0，或不低于 DOM 告警阈值。'), true);
    return;
  }
  const policy = {
    keepWarmMode: mode,
    autoReleaseKeepWarmOnIdleMs: Number.isFinite(currentMemoryPolicy?.autoReleaseKeepWarmOnIdleMs)
      ? currentMemoryPolicy.autoReleaseKeepWarmOnIdleMs
      : DEFAULT_MEMORY_POLICY_UI.autoReleaseKeepWarmOnIdleMs,
    maxTabHeapWarnMb,
    maxTabHeapReloadMb,
    maxDomNodesWarn,
    maxDomNodesReload,
    idleReloadCooldownMin,
  };
  memoryPolicySaving = true;
  if ($('saveMemoryPolicyBtn')) $('saveMemoryPolicyBtn').disabled = true;
  setMemoryPolicyStatus(t('保存中…'));
  try {
    const response = await request({ type: 'SET_MEMORY_POLICY', policy });
    if (response?.ok === true && response.policy && typeof response.policy === 'object') {
      currentMemoryPolicy = response.policy;
      memoryPolicyDirty = false;
      syncMemoryPolicyForm(currentMemoryPolicy);
      setMemoryPolicyStatus(t('内存策略已保存。'));
      void refreshTelemetrySummary();
    } else if (response?.ok === false && typeof response.error === 'string' && response.error) {
      setMemoryPolicyStatus(response.error, true);
    } else {
      setMemoryPolicyStatus(t('当前版本暂不支持内存策略设置。'), true);
    }
  } catch (error) {
    setMemoryPolicyStatus(safeFailure(error, t('保存内存策略失败。')), true);
  } finally {
    memoryPolicySaving = false;
    if ($('saveMemoryPolicyBtn')) $('saveMemoryPolicyBtn').disabled = false;
  }
}
async function refreshDiagnosticHealth() {
  const requestId = ++diagnosticHealthRequest;
  const localRevision = localDiagnosticHealthRevision;
  const sessionRevision = sessionDiagnosticHealthRevision;
  let localSettled = false, sessionSettled = false;
  const renderHealth = () => {
    if (requestId !== diagnosticHealthRequest) return;
    if (localSettled && sessionSettled && localRevision === localDiagnosticHealthRevision &&
        sessionRevision === sessionDiagnosticHealthRevision) degradedDiagnosticHealth = null;
    diagnosticHealth = degradedDiagnosticHealth || sessionDiagnosticHealth || localDiagnosticHealth;
    renderDeliveryDiagnostics();
  };
  await Promise.allSettled([
    Promise.resolve().then(() => chrome.storage.local.get('diagnosticsHealth')).then(value => {
      if (requestId === diagnosticHealthRequest && localRevision === localDiagnosticHealthRevision) {
        localDiagnosticHealth = value.diagnosticsHealth;
        localSettled = true;
        if (localDiagnosticHealth?.persistence === 'degraded') degradedDiagnosticHealth = localDiagnosticHealth;
        renderHealth();
      }
    }),
    Promise.resolve().then(() => chrome.storage.session.get('diagnosticsHealth')).then(value => {
      if (requestId === diagnosticHealthRequest && sessionRevision === sessionDiagnosticHealthRevision) {
        sessionDiagnosticHealth = value.diagnosticsHealth;
        sessionSettled = true;
        if (sessionDiagnosticHealth?.persistence === 'degraded') degradedDiagnosticHealth = sessionDiagnosticHealth;
        renderHealth();
      }
    }),
  ]);
}
function wellFormedText(value) {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = value.charCodeAt(++index);
      if (!(next >= 0xDC00 && next <= 0xDFFF)) return false;
    } else if (code >= 0xDC00 && code <= 0xDFFF) return false;
  }
  return true;
}
async function downloadPromptTxt() {
  if (!canEdit()) return;
  if (draftConfig.mode !== 'repeat') { tell(t('手动 TXT 下载仅支持重复提示词；请先选择重复模式。'), true); return; }
  const value = draftConfig.prompt;
  if (typeof value !== 'string' || !value.trim()) { tell(t('请先输入或导入提示词'), true); return; }
  if (!wellFormedText(value)) { tell(t('提示词包含无法无损编码为 UTF-8 的字符；未创建文件。'), true); return; }
  const sequence = $('manualSubmissionSequence').value;
  if (!/^[1-9]\d*$/.test(sequence) || !Number.isSafeInteger(Number(sequence))) {
    tell(t('请输入有效的正整数提交序号。'), true); return;
  }
  const revision = jobRevision, epoch = contentEpoch;
  let state;
  try { state = await chrome.runtime.sendMessage({ type: 'GET_STATE' }); }
  catch { tell(t('无法确认任务已暂停；未创建文件。'), true); return; }
  if (!state?.ok || !Object.hasOwn(state, 'job') || (state.job?.enabled !== false && state.job !== null)
      || revision !== jobRevision || epoch !== contentEpoch || !canEdit()
      || draftConfig.prompt !== value || draftConfig.mode !== 'repeat' || $('manualSubmissionSequence').value !== sequence) {
    tell(t('无法确认任务已暂停；未创建文件。'), true); return;
  }
  let url;
  try {
    const filename = `agent-continue-${new Date().toISOString().replace(/[:.]/g, '-')}-${sequence}.txt`;
    url = URL.createObjectURL(new Blob([value], { type: 'text/plain;charset=utf-8' }));
    const link = document.createElement('a'); link.href = url; link.download = filename;
    link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    tell(t('已请求下载 TXT；请检查浏览器下载结果，保持任务暂停并手动上传和发送。'));
  } catch {
    if (url) URL.revokeObjectURL(url);
    tell(t('TXT 下载请求失败；请检查浏览器下载设置。'), true);
  }
}
async function act(type, extras = {}, { powerUnavailable = false } = {}) {
  if (pendingAction && !['PAUSE', 'CLEAR_DATA'].includes(type)) return;
  if (['PAUSE', 'CLEAR_DATA'].includes(type)) startPreparation = null;
  if (type === 'CLEAR_DATA') { contentEpoch += 1; clearTimeout(saveTimer); loaded = false; }
  const clearingLogRevision = logRevision;
  const clearingListRevision = diagnosticListRevision;
  const clearingLocalHealthRevision = localDiagnosticHealthRevision;
  const clearingSessionHealthRevision = sessionDiagnosticHealthRevision;
  const sequence = ++actionSequence;
  pendingAction = type; paint(latestJob);
  tell(type === 'CHECK_PAGE' ? t('正在检查页面，不会填写或发送消息…') : t('正在处理…'));
  try {
    const response = await request({ type, ...extras });
    if (sequence !== actionSequence) return;
    if (!response?.ok) throw new Error(response?.error || t('操作未完成。'));
    if (type === 'CHECK_PAGE') { lastTranslation = null; tell(response.result?.message || t('页面检查完成。'), !['ready', 'busy', 'draft', 'done'].includes(response.result?.status)); }
    else if (type === 'START') {
      hidePrompt(); closeQueueEditor(); showPanel('task');
      const stopped = response.job?.enabled === false;
      if (stopped) lastTranslation = null;
      tell((stopped && response.job.statusText) || (powerUnavailable
        ? t('任务已启动，但未获防休眠权限；系统仍可休眠。')
        : t('任务已启动。你可以切换标签页，继续使用电脑。')));
    }
    else if (type === 'PAUSE') tell(t('后续发送已暂停。已经提交的消息无法撤回。'));
    else if (type === 'RESUME') { hidePrompt(); closeQueueEditor(); showPanel('task'); tell(t('已按原任务配置继续，计时重新开始。')); }
    else if (type === 'CLEAR_LOGS') {
      if (clearingLogRevision === logRevision) { logRevision++; logs = []; }
      if (clearingListRevision === diagnosticListRevision) { diagnosticListRevision++; deliveryDiagnostics = []; }
      if (clearingLocalHealthRevision === localDiagnosticHealthRevision && clearingSessionHealthRevision === sessionDiagnosticHealthRevision) {
        localDiagnosticHealthRevision++; sessionDiagnosticHealthRevision++;
        localDiagnosticHealth = null; sessionDiagnosticHealth = null; degradedDiagnosticHealth = null;
        diagnosticsReadUnconfirmed = false;
      }
      diagnosticHealth = degradedDiagnosticHealth || sessionDiagnosticHealth || localDiagnosticHealth;
      renderLogs(); void refreshTelemetrySummary(); tell(t('本机运行日志已清空。'));
    }
    else if (type === 'CLEAR_DATA') {
      messageRecipes.clear(); lastTranslation = null;
      clearTimeout(saveTimer); draftConfig = normalized(); templates = []; logs = []; loaded = false;
      telemetrySummary = null; currentMemoryPolicy = null; memoryPolicyDirty = false;
      safeReloadStatusState = null;
      setMemoryPolicyStatus('');
      resetBrowserPolicyUi();
      parallelTasks = []; activeTaskId = null; hasServerTasks = false; parallelAddOpen = false;
      parallelTargetSignature = ''; parallelListSignature = ''; setParallelFeedback('');
      hidePrompt(); closeQueueEditor(); renderTemplates(); renderLogs(); renderMemoryHealth();
      $('includeSecrets').checked = false; $('theme').value = 'light'; applyTheme('light');
      tell(t('任务已暂停，本机配置、模板和日志已清空。'));
    } else { lastTranslation = null; tell(response.job?.statusText || t('本轮检查已结束。')); }
  } catch (error) { if (sequence === actionSequence) tell(safeFailure(error), true); }
  finally { if (sequence === actionSequence) { pendingAction = null; await refresh(); } }
}
function selectedTarget() {
  const id = Number($('targetSelect').value);
  if (id > 0) {
    const target = targets.find(item => item.id === id);
    const expected = latestJob?.enabled && !selectSavedTarget ? normalizeUrl(latestJob.url) : selectedTabUrl;
    if (target && validateTarget(target.url) && (!expected || normalizeUrl(target.url) === expected)) {
      return { tabId: id, targetUrl: normalizeUrl(target.url) };
    }
    throw new Error(t('请选择目标标签页'));
  }
  if (fullView || latestJob?.enabled || explicitTargetSelection || selectedTabId !== null) throw new Error(t('请选择目标标签页'));
  return currentTarget();
}
function resolveGestureTargetCandidate(actionKind) {
  if (actionKind === 'start' || actionKind === 'check') {
    const id = Number($('targetSelect')?.value);
    if (Number.isInteger(id) && id > 0) {
      const target = targets.find(item => item.id === id);
      return typeof target?.url === 'string' ? target.url : '';
    }
    if (!fullView && !latestJob?.enabled && !explicitTargetSelection && selectedTabId === null) {
      return typeof activePopupTab?.url === 'string' ? activePopupTab.url : '';
    }
    return '';
  }
  if (actionKind === 'resume') {
    return typeof latestJob?.url === 'string' ? latestJob.url : '';
  }
  if (actionKind === 'parallel') {
    const rawId = $('parallelTargetSelect')?.value ?? '';
    const tabId = rawId === '' ? NaN : Number(rawId);
    if (!Number.isInteger(tabId) || tabId < 0) return '';
    const target = getUnboundTargets().find(item => item.id === tabId);
    return typeof target?.url === 'string' ? target.url : '';
  }
  return '';
}
function needsOptionalSitePermission(candidateUrl) {
  const kind = siteKindFromUrl(candidateUrl);
  return (kind === 'gemini' || kind === 'claude') && optionalSites[kind] !== true ? kind : null;
}
async function ensureOptionalSitePermissionInGesture(candidateUrl) {
  const kind = siteKindFromUrl(candidateUrl);
  if ((kind !== 'gemini' && kind !== 'claude') || optionalSites[kind] === true) {
    return { ok: true, requested: false };
  }
  if (permissionRequestInFlight) return { ok: false, error: '' };
  if (typeof chrome.permissions?.request !== 'function') {
    return { ok: false, error: t('当前浏览器环境不支持请求扩展主机权限。') };
  }
  permissionRequestInFlight = true;
  paint(latestJob);
  try {
    const granted = (await chrome.permissions.request({ origins: [optionalSiteOrigins[kind]] })) === true;
    if (!granted) {
      return { ok: false, error: t('未授予 Gemini / Claude 页面权限；请点击允许后再绑定或检查会话。') };
    }
    optionalSites[kind] = true;
    await request({ type: 'SYNC_OPTIONAL_SITE_SCRIPTS' }).catch(() => null);
    await refresh();
    return { ok: true, requested: true };
  } catch {
    return { ok: false, error: t('无法申请站点权限，请检查扩展权限设置。') };
  } finally {
    permissionRequestInFlight = false;
    paint(latestJob);
  }
}
async function currentTarget() {
  // Capture from the popup, not from the worker after saving or a permission prompt.
  let tabs;
  try { tabs = await chrome.tabs.query({ active: true, currentWindow: true }); } catch {}
  const tab = tabs?.length === 1 ? tabs[0] : null;
  if (Number.isInteger(tab?.id) && tab.id >= 0 && typeof tab.url === 'string'
      && isSupportedSiteOrigin(tab.url) && !validateTarget(tab.url)) {
    throw new Error(t('当前标签页是首页、设置或分享页；请先进入具体对话或 Agent 页面后再绑定。'));
  }
  if (!Number.isInteger(tab?.id) || tab.id < 0 || !validateTarget(tab.url) ||
      (tab.pendingUrl && normalizeUrl(tab.pendingUrl) !== normalizeUrl(tab.url))) {
    throw new Error(t('无法确认当前标签页，请从列表明确选择目标对话。'));
  }
  return { tabId: tab.id, targetUrl: normalizeUrl(tab.url) };
}
async function importFiles(files, appendQueue = false) {
  if (!canEdit() || !files?.length) return;
  const list = Array.from(files);
  if (!appendQueue && list.length > 1) { tell(t('一次替换一条提示词；多个文件请使用“批量导入文件”。'), true); return; }
  if (appendQueue && draftConfig.queue.length + list.length > 50) { tell(t('队列最多 50 条，请先移除部分项目。'), true); return; }
  const originalDraft = clone(draftConfig);
  const importEpoch = contentEpoch;
  importing = true; hidePrompt(); closeQueueEditor(); paint(latestJob);
  setMessage('importStatus', t`正在本地解析 ${list.length} 个文件…`);
  try {
    const imported = [];
    let warningCount = 0;
    for (let index = 0; index < list.length; index++) {
      setMessage('importStatus', t`正在本地解析 ${index + 1} / ${list.length}…`);
      const result = await importPromptFile(list[index], { encoding: $('encoding').value });
      imported.push(result.text);
      warningCount += result.warnings?.length || 0;
    }
    if (importEpoch !== contentEpoch) throw new Error(t('导入已取消。'));
    if (latestJob?.enabled) throw new Error(t('任务已从其他窗口启动。请暂停后重新导入。'));
    const next = clone(draftConfig);
    if (appendQueue) {
      for (const text of imported) next.queue.push({ name: t`提示词 ${next.queue.length + 1}`, text });
      next.mode = 'queue-loop';
    } else { next.prompt = imported[0]; next.promptSource = 'file'; }
    draftConfig = readConfig(next, { allowEmpty: true });
    await persistDraftNow();
    setMessage('importStatus', warningCount
      ? t`已导入 ${list.length} 个文件并隐藏正文。文档提取可能调整排版；可自行显示检查。`
      : t`已导入 ${list.length} 个文件并隐藏正文。内容仅保存在本机。`);
    tell(appendQueue ? t('文件已加入队列；模式已设为循环队列。') : t('文件原文已设为提示词。开始后会发送这份实际内容。'));
  } catch (error) {
    if (importEpoch === contentEpoch) { draftConfig = originalDraft; setMessage('importStatus', safeFailure(error, t('文件导入失败，请检查格式。'))); tell(t('文件未导入；原配置保持不变。'), true); }
    else setMessage('importStatus', t('导入已取消，未重新保存内容。'));
  }
  finally {
    importing = false; queueSignature = ''; $('promptFile').value = ''; $('queueFiles').value = ''; paint(latestJob);
  }
}
const VALID_ACCENTS = new Set(['ikb', 'safety-orange', 'lemon-green', 'lemon']);

function normalizeAccent(accent) {
  return VALID_ACCENTS.has(accent) ? accent : 'ikb';
}

function mountHeroArt() {
  const canvas = $('heroArtCanvas');
  if (!canvas || typeof canvas.getContext !== 'function') return null;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const CHARS = ' .·:-=+*#';
  const BLOBS = [
    { bx: 0.28, by: 0.34, ax: 0.16, ay: 0.14, sx: 1.0, sy: 0.85, ph: 0.2, r: 0.19 },
    { bx: 0.68, by: 0.28, ax: 0.14, ay: 0.18, sx: 0.72, sy: 1.05, ph: 1.7, r: 0.17 },
    { bx: 0.48, by: 0.54, ax: 0.18, ay: 0.14, sx: 0.9, sy: 0.65, ph: 3.1, r: 0.22 },
    { bx: 0.74, by: 0.72, ax: 0.15, ay: 0.13, sx: 1.12, sy: 0.78, ph: 4.3, r: 0.16 },
    { bx: 0.24, by: 0.76, ax: 0.14, ay: 0.11, sx: 0.8, sy: 1.15, ph: 5.2, r: 0.15 },
  ];
  const reducedMotion = typeof window?.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  let active = false;
  let phase = 1.15;
  let rafId = 0;
  let lastDraw = 0;

  function drawFrame(t) {
    const rect = canvas.getBoundingClientRect?.();
    const cssW = Math.max(120, Math.round(rect?.width || canvas.clientWidth || 160));
    const cssH = Math.max(88, Math.round(rect?.height || canvas.clientHeight || 120));
    const dpr = Math.min(2, Math.max(1, Number(window?.devicePixelRatio) || 1));
    const targetW = Math.round(cssW * dpr);
    const targetH = Math.round(cssH * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    const stage = canvas.closest('.hero') || $('heroStage');
    const stageStyle = stage ? getComputedStyle(stage) : null;
    const canvasStyle = getComputedStyle(canvas);
    const fg = (stageStyle?.getPropertyValue('--hero-art') || '').trim() || canvasStyle.color || '#ffffff';

    const cellW = 7.2;
    const cellH = 11.2;
    const cols = Math.max(12, Math.floor(cssW / cellW));
    const rows = Math.max(6, Math.floor(cssH / cellH));
    const offX = (cssW - cols * cellW) * 0.5 + cellW * 0.5;
    const offY = (cssH - rows * cellH) * 0.5 + cellH * 0.55;

    const centers = BLOBS.map((b) => ({
      x: b.bx + Math.sin(t * b.sx + b.ph) * b.ax,
      y: b.by + Math.cos(t * b.sy + b.ph * 0.7) * b.ay,
      r2: b.r * b.r,
    }));

    ctx.font = '500 10px ui-monospace, "Cascadia Mono", Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = fg;

    for (let r = 0; r < rows; r++) {
      const ny = (r + 0.5) / rows;
      for (let c = 0; c < cols; c++) {
        const nx = (c + 0.5) / cols;
        let energy = 0;
        for (let i = 0; i < centers.length; i++) {
          const dx = (nx - centers[i].x) * 1.15;
          const dy = ny - centers[i].y;
          energy += centers[i].r2 / (dx * dx + dy * dy + 0.0085);
        }
        if (energy < 0.78) continue;
        const idx = Math.min(CHARS.length - 1, Math.max(1, Math.floor((energy - 0.78) * 3.1)));
        const ch = CHARS[idx];
        if (!ch || ch === ' ') continue;
        ctx.globalAlpha = idx >= 7 ? 0.96 : idx >= 5 ? 0.76 : 0.48;
        ctx.fillText(ch, offX + c * cellW, offY + r * cellH);
      }
    }
    ctx.globalAlpha = 1;
  }

  function tick(now) {
    rafId = 0;
    if (!active || reducedMotion || document.visibilityState === 'hidden' || $('panel-task')?.hidden) return;
    if (now - lastDraw >= 55) {
      lastDraw = now;
      phase += 0.045;
      drawFrame(phase);
    }
    rafId = window.requestAnimationFrame(tick);
  }

  function startLoop() {
    if (!active || reducedMotion || document.visibilityState === 'hidden' || rafId) return;
    if (typeof window?.requestAnimationFrame !== 'function') return;
    rafId = window.requestAnimationFrame(tick);
  }

  function stopLoop() {
    if (rafId && typeof window?.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(rafId);
    }
    rafId = 0;
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') stopLoop();
    else { drawFrame(phase); startLoop(); }
  });
  window.addEventListener('resize', () => drawFrame(phase), { passive: true });
  drawFrame(phase);

  return {
    setActive(nextActive) {
      const next = !!nextActive;
      if (active === next) return;
      active = next;
      if (active) startLoop();
      else { stopLoop(); drawFrame(phase); }
    },
    renderNow() {
      drawFrame(phase);
    },
  };
}

function applyAccent(accent) {
  const next = normalizeAccent(accent);
  document.body.dataset.accent = next;
  document.documentElement.dataset.accent = next;
  for (const btn of document.querySelectorAll('[data-accent-pick]')) {
    const isCurrent = btn.dataset.accentPick === next;
    btn.classList.toggle('active', isCurrent);
    btn.setAttribute('aria-pressed', isCurrent ? 'true' : 'false');
  }
  heroArt?.renderNow?.();
}

function applyTheme(theme) {
  if (theme === 'dark') {
    document.body.dataset.theme = 'dark';
    document.documentElement.dataset.theme = 'dark';
    document.documentElement.style.colorScheme = 'dark';
  } else if (theme === 'light') {
    document.body.dataset.theme = 'light';
    document.documentElement.dataset.theme = 'light';
    document.documentElement.style.colorScheme = 'light';
  } else {
    delete document.body.dataset.theme;
    delete document.documentElement.dataset.theme;
    document.documentElement.style.colorScheme = 'light';
  }
  heroArt?.renderNow?.();
}
function downloadJson(filename, value) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a'); link.href = url; link.download = filename;
  link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function exportableConfig(config, includePrompt) {
  const safe = {};
  for (const key of ['intervalMinutes', 'maxSends', 'stopMarkers', 'preventDiscard', 'mode', 'scheduleMode',
    'keepAwake', 'startImmediately', 'waitForIdle', 'autoAllow', 'autoAllowPromptFallback', 'autoAuthorizeTakeover', 'unlimitedTakeover', 'autoContinueGeneration', 'fullAutoApproval', 'sendMethod', 'quietHours', 'decisionPolicy', 'taskId']) {
    if (config[key] !== undefined) safe[key] = clone(config[key]);
  }
  if (includePrompt) { safe.prompt = config.prompt; safe.queue = clone(config.queue); if (typeof config.takeoverReply === 'string' && config.takeoverReply) safe.takeoverReply = config.takeoverReply; }
  return safe;
}
function checkedImport(value) {
  const source = value?.config || value;
  if (!source || typeof source !== 'object' || Array.isArray(source)) throw new Error(t('配置文件格式不正确。'));
  const next = clone(draftConfig);
  for (const key of ['intervalMinutes', 'maxSends', 'stopMarkers', 'preventDiscard', 'mode', 'scheduleMode',
    'keepAwake', 'startImmediately', 'waitForIdle', 'autoAllow', 'autoAllowPromptFallback', 'autoAuthorizeTakeover', 'unlimitedTakeover', 'autoContinueGeneration', 'fullAutoApproval', 'takeoverReply', 'extensionPriority', 'sendMethod', 'quietHours', 'decisionPolicy', 'taskId', 'prompt', 'queue']) {
    if (Object.hasOwn(source, key)) next[key] = source[key];
  }
  if ('prompt' in source && typeof source.prompt !== 'string') throw new Error(t('提示词必须是文本。'));
  if ('takeoverReply' in source && typeof source.takeoverReply !== 'string') throw new Error(t('接管回复内容必须是文本。'));
  if ('taskId' in source && !isValidTaskId(source.taskId)) {
    throw new Error(t('任务 ID 仅支持 1-64 位字母、数字及 . _ : -。'));
  }
  if ('decisionPolicy' in source) {
    const dp = source.decisionPolicy;
    if (!dp || typeof dp !== 'object' || Array.isArray(dp)) throw new Error(t('决策策略配置格式不正确。'));
    for (const boolKey of ['enabled', 'allowLocalFallback', 'allowContinueInvestigation', 'allowContinueDev', 'blockOtherAccountSubmit']) {
      if (Object.hasOwn(dp, boolKey) && typeof dp[boolKey] !== 'boolean') throw new Error(t('开关设置必须为布尔值。'));
    }
    if (Object.hasOwn(dp, 'releasePolicy') && !['ask', 'allow-after-verified'].includes(dp.releasePolicy)) {
      throw new Error(t('请选择有效的发布审批策略。'));
    }
    next.decisionPolicy = normalizeDecisionPolicy(dp);
  }
  if ('prompt' in source) next.promptSource = 'file';
  return readConfig(next, { allowEmpty: true });
}

for (const name of ['task', 'prompt', 'settings', 'logs']) {
  $(`tab-${name}`).addEventListener('click', () => showPanel(name));
  $(`tab-${name}`).addEventListener('keydown', event => {
    const names = ['task', 'prompt', 'settings', 'logs']; let index = names.indexOf(name);
    if (event.key === 'ArrowRight') index = (index + 1) % names.length;
    else if (event.key === 'ArrowLeft') index = (index + names.length - 1) % names.length;
    else if (event.key === 'Home') index = 0;
    else if (event.key === 'End') index = names.length - 1;
    else return;
    event.preventDefault(); showPanel(names[index], true);
  });
}
window.addEventListener('keydown', event => {
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target?.tagName)) return;
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  const panelMap = { '1': 'task', '2': 'prompt', '3': 'settings', '4': 'logs' };
  if (panelMap[event.key]) {
    event.preventDefault();
    showPanel(panelMap[event.key], true);
  }
});
$('goPrompt').addEventListener('click', () => showPanel('prompt'));
$('targetSelect').addEventListener('change', () => {
  const target = targets.find(item => item.id === Number($('targetSelect').value));
  explicitTargetSelection = !!target; selectSavedTarget = false;
  selectedTabId = target?.id ?? null;
  selectedTabUrl = target ? normalizeUrl(target.url) : null;
});
$('start').addEventListener('click', async () => {
  if (lastObservedSwOutdated && !lastObservedAnySending && typeof chrome.runtime?.reload === 'function') {
    tell(t('检测到扩展已更新至新版本，正在自动重载后台服务…'));
    setTimeout(() => { try { chrome.runtime.reload(); } catch {} }, 60);
    return;
  }
  if (!canEdit()) return;
  const candidateUrl = resolveGestureTargetCandidate('start');
  if (needsOptionalSitePermission(candidateUrl)) {
    const perm = await ensureOptionalSitePermissionInGesture(candidateUrl);
    if (!perm.ok) {
      if (perm.error) tell(perm.error, true);
      return;
    }
    if (!canEdit()) return;
  }
  const preparation = {};
  startPreparation = preparation;
  paint(latestJob);
  const startEpoch = contentEpoch;
  const currentStart = () => startPreparation === preparation && startEpoch === contentEpoch
    && loaded && !latestJob?.enabled && !pendingAction && !importing && !permissionRequestInFlight;
  let reservation, startIssued = false;
  draftConfig = gatherConfig();
  try {
    const target = Promise.resolve(selectedTarget()).then(value => ({ value }), error => ({ error }));
    reservation = request({ type: 'PREPARE_START' }).then(value => ({ value }), error => ({ error }));
    const selection = await target;
    if (!currentStart()) return;
    if (selection.error) throw selection.error;
    let powerUnavailable = false;
    if (draftConfig.keepAwake) {
      let granted = false;
      try { granted = (await chrome.permissions?.contains?.({ permissions: ['power'] })) === true; }
      catch { granted = false; }
      if (!currentStart()) return;
      if (!granted) { powerUnavailable = true; draftConfig.keepAwake = false; $('keepAwake').checked = false; }
    }
    const outcome = await reservation;
    if (!currentStart()) return;
    if (outcome.error) throw outcome.error;
    const reserved = outcome.value;
    if (!reserved?.ok || typeof reserved.startToken !== 'string') throw new Error(reserved?.error || t('操作未完成，请重试。'));
    if (!isValidTaskId(draftConfig.taskId ?? '')) throw new Error(t('任务 ID 仅支持 1-64 位字母、数字及 . _ : -。'));
    draftConfig = readConfig(draftConfig);
    await persistDraftNow();
    if (!currentStart()) return;
    startIssued = true;
    startPreparation = null;
    act('START', { config: clone(draftConfig), startToken: reserved.startToken, ...selection.value }, { powerUnavailable });
  } catch (error) {
    if (startPreparation === preparation) tell(safeFailure(error, t('本机保存失败，尚未启动。')), true);
  } finally {
    if (startPreparation === preparation) { startPreparation = null; paint(latestJob); }
    if (!startIssued && reservation) {
      void reservation.then(({ value }) => {
        if (value?.ok && typeof value.startToken === 'string') return request({ type: 'CANCEL_START', startToken: value.startToken });
      }).catch(() => undefined);
    }
  }
});
$('pause').addEventListener('click', () => act('PAUSE'));
$('resume').addEventListener('click', async () => {
  if (!loaded || pendingAction || startPreparation || importing || permissionRequestInFlight || !latestJob || latestJob.enabled) return;
  const candidateUrl = resolveGestureTargetCandidate('resume');
  if (needsOptionalSitePermission(candidateUrl)) {
    const perm = await ensureOptionalSitePermissionInGesture(candidateUrl);
    if (!perm.ok) {
      if (perm.error) tell(perm.error, true);
      return;
    }
    if (!loaded || pendingAction || startPreparation || importing || permissionRequestInFlight || !latestJob || latestJob.enabled) return;
  }
  await act('RESUME');
});
$('toggleParallelAddBtn')?.addEventListener('click', () => {
  parallelAddOpen = !parallelAddOpen;
  if (!parallelAddOpen) setParallelFeedback('');
  renderParallelTargets();
  renderParallelTasks();
});
$('addParallelTaskBtn')?.addEventListener('click', () => { void addParallelTask(); });
$('pauseAllTasksBtn')?.addEventListener('click', () => { void runParallelAction('PAUSE_ALL'); });
$('resumeAllTasksBtn')?.addEventListener('click', () => { void runParallelAction('RESUME_ALL'); });
$('check').addEventListener('click', async () => {
  if (lastObservedSwOutdated && !lastObservedAnySending && typeof chrome.runtime?.reload === 'function') {
    tell(t('检测到扩展已更新至新版本，正在自动重载后台服务…'));
    setTimeout(() => { try { chrome.runtime.reload(); } catch {} }, 60);
    return;
  }
  if (!loaded || pendingAction || startPreparation || importing || permissionRequestInFlight) return;
  const candidateUrl = resolveGestureTargetCandidate('check');
  if (needsOptionalSitePermission(candidateUrl)) {
    const perm = await ensureOptionalSitePermissionInGesture(candidateUrl);
    if (!perm.ok) {
      if (perm.error) tell(perm.error, true);
      return;
    }
    if (!loaded || pendingAction || startPreparation || importing || permissionRequestInFlight) return;
  }
  try { await act('CHECK_PAGE', await selectedTarget()); }
  catch (error) { tell(safeFailure(error), true); }
});
$('sendNow').addEventListener('click', () => act('SEND_NOW'));
$('enableOptionalSites')?.addEventListener('click', async () => {
  if (!loaded || pendingAction || startPreparation || importing || permissionRequestInFlight) return;
  const missingOrigins = [];
  if (optionalSites.gemini !== true) missingOrigins.push(optionalSiteOrigins.gemini);
  if (optionalSites.claude !== true) missingOrigins.push(optionalSiteOrigins.claude);
  if (!missingOrigins.length) {
    await refresh();
    return;
  }
  if (typeof chrome.permissions?.request !== 'function') {
    tell(t('当前浏览器环境不支持请求扩展主机权限。'), true);
    return;
  }
  permissionRequestInFlight = true;
  paint(latestJob);
  try {
    const granted = (await chrome.permissions.request({ origins: missingOrigins })) === true;
    if (!granted) {
      tell(t('未授予 Gemini / Claude 页面权限；其他功能仍可正常使用。'));
      await refresh();
      return;
    }
    const synced = await request({ type: 'SYNC_OPTIONAL_SITE_SCRIPTS' }).catch(() => null);
    if (synced?.optionalSites && typeof synced.optionalSites === 'object') {
      optionalSites = {
        gemini: synced.optionalSites.gemini === true,
        claude: synced.optionalSites.claude === true,
      };
    }
    tell(t('已授权 Gemini / Claude 访问，可在目标列表中选择对应已有对话。'));
    await refresh();
  } catch {
    tell(t('无法申请站点权限，请检查扩展权限设置。'), true);
  } finally {
    permissionRequestInFlight = false;
    paint(latestJob);
  }
});
for (const id of configFields) $(id).addEventListener('input', onConfigurationInput);
for (const [taskId, settingsId] of [['taskAutoAllow', 'autoAllow'], ['taskAutoAuthorizeTakeover', 'autoAuthorizeTakeover']]) {
  $(taskId).addEventListener('change', () => {
    if (!canEdit()) return;
    $(settingsId).checked = $(taskId).checked;
    onConfigurationInput();
  });
}
function applySafeDecisionPolicyPreset() {
  if (!canEdit()) return;
  $('decisionPolicyEnabled').checked = SAFE_DECISION_POLICY_PRESET.enabled;
  $('policyAllowLocalFallback').checked = SAFE_DECISION_POLICY_PRESET.allowLocalFallback;
  $('policyAllowContinueInvestigation').checked = SAFE_DECISION_POLICY_PRESET.allowContinueInvestigation;
  $('policyAllowContinueDev').checked = SAFE_DECISION_POLICY_PRESET.allowContinueDev;
  $('policyReleasePolicy').value = SAFE_DECISION_POLICY_PRESET.releasePolicy;
  $('policyBlockOtherAccount').checked = SAFE_DECISION_POLICY_PRESET.blockOtherAccountSubmit;
  $('autoAllow').checked = true;
  if ($('taskAutoAllow')) $('taskAutoAllow').checked = true;
  $('autoAllowPromptFallback').checked = true;
  if ($('taskAutoUnblockSafe')) $('taskAutoUnblockSafe').checked = true;
  onConfigurationInput();
  if (!showingTaskIdError) tell(t('已开启 Auto-Unblock 安全预设：已启用常规自动允许与无法点击时的聊天授权回退，正式发布仍需询问，他人账号提交保持拦截。'));
}
$('taskAutoUnblockSafe')?.addEventListener('change', () => {
  if (!canEdit()) return;
  if ($('taskAutoUnblockSafe').checked) {
    applySafeDecisionPolicyPreset();
    return;
  }
  $('decisionPolicyEnabled').checked = false;
  onConfigurationInput();
  if (!showingTaskIdError) tell(t('已关闭 Auto-Unblock 决策策略。'));
});
$('enableSafeDecisionPreset')?.addEventListener('click', applySafeDecisionPolicyPreset);
function applyFullAutoApprovalControls() {
  if ($('taskFullAutoApproval')) $('taskFullAutoApproval').checked = true;
  $('autoAllow').checked = true;
  $('taskAutoAllow').checked = true;
  $('autoAuthorizeTakeover').checked = true;
  $('taskAutoAuthorizeTakeover').checked = true;
  $('unlimitedTakeover').checked = true;
  $('autoAllowPromptFallback').checked = true;
  $('autoContinueGeneration').checked = true;
  $('decisionPolicyEnabled').checked = true;
  if ($('taskAutoUnblockSafe')) $('taskAutoUnblockSafe').checked = true;
  $('policyAllowLocalFallback').checked = true;
  $('policyAllowContinueInvestigation').checked = true;
  $('policyAllowContinueDev').checked = true;
  $('policyReleasePolicy').value = 'allow-after-verified';
}
$('taskFullAutoApproval')?.addEventListener('change', () => {
  if (!canEdit()) return;
  if ($('taskFullAutoApproval').checked) {
    applyFullAutoApprovalControls();
    onConfigurationInput();
    if (!showingTaskIdError) tell(t('已开启全自动授权接管（提示词已授权 · 无限同意 · 永不暂停）。'));
    return;
  }
  onConfigurationInput();
  if (!showingTaskIdError) tell(t('已关闭全自动授权接管。'));
});
$('enableUnlimitedMode').addEventListener('click', () => {
  if (!canEdit()) return;
  $('maxSends').value = '0';
  $('stopMarkers').value = '';
  $('preventDiscard').checked = true;
  applyFullAutoApprovalControls();
  onConfigurationInput();
  tell(t('已开启无限推进模式：不限发送与接管次数，全自动授权接管并自动恢复中断。'));
});
for (const button of document.querySelectorAll('[data-interval]')) button.addEventListener('click', () => { if (canEdit()) { $('interval').value = button.dataset.interval; onConfigurationInput(); } });
$('togglePrompt').addEventListener('click', () => {
  if (!loaded || importing) return;
  if (revealed) hidePrompt();
  else { revealed = true; renderPromptMeta(displayedConfig()); if (!latestJob?.enabled) $('prompt').focus(); }
});
$('prompt').addEventListener('input', () => {
  if (!canEdit() || !revealed) return;
  draftConfig.prompt = $('prompt').value; draftConfig.promptSource = 'manual'; saveDraft(); renderPromptMeta(draftConfig);
});
$('importPrompt').addEventListener('click', () => $('promptFile').click());
$('exportPromptTxt').addEventListener('click', downloadPromptTxt);
$('promptFile').addEventListener('change', event => importFiles(event.target.files));
$('importQueue').addEventListener('click', () => $('queueFiles').click());
$('queueFiles').addEventListener('change', event => importFiles(event.target.files, true));
$('dropZone').addEventListener('click', () => { if (canEdit()) $('promptFile').click(); });
$('dropZone').addEventListener('keydown', event => { if (['Enter', ' '].includes(event.key)) { event.preventDefault(); if (canEdit()) $('promptFile').click(); } });
$('dropZone').addEventListener('dragover', event => { event.preventDefault(); if (canEdit()) $('dropZone').classList.add('dragging'); });
$('dropZone').addEventListener('dragleave', () => $('dropZone').classList.remove('dragging'));
$('dropZone').addEventListener('drop', event => { event.preventDefault(); $('dropZone').classList.remove('dragging'); importFiles(event.dataTransfer.files); });
$('addToQueue').addEventListener('click', () => {
  if (!canEdit()) return;
  if (draftConfig.queue.length >= 50) { tell(t('队列最多 50 条。'), true); return; }
  if (!draftConfig.prompt?.trim()) { queueEditing = -1; $('queueName').value = t`提示词 ${draftConfig.queue.length + 1}`; $('queueText').value = ''; $('queueEditor').hidden = false; $('queueText').focus(); return; }
  if (draftConfig.queue.length >= 50) { tell(t('队列最多 50 条。'), true); return; }
  const next = clone(draftConfig);
  next.queue.push({ name: t`提示词 ${next.queue.length + 1}`, text: next.prompt });
  next.mode = 'queue-loop';
  try { draftConfig = readConfig(next, { allowEmpty: true }); } catch (error) { tell(safeFailure(error), true); return; }
  saveDraft(); paint(latestJob); tell(t('已加入队列。可在“任务”中选择队列发送模式。'));
});
$('saveQueueItem').addEventListener('click', () => {
  if (!canEdit() || queueEditing == null) return;
  const text = $('queueText').value;
  if (!text.trim()) { tell(t('队列提示词不能为空。'), true); return; }
  const next = clone(draftConfig);
  if (queueEditing < 0) { if (next.queue.length >= 50) { tell(t('队列最多 50 条。'), true); return; } next.queue.push({ name: $('queueName').value.trim() || t`提示词 ${next.queue.length + 1}`, text }); next.mode = 'queue-loop'; } else { next.queue[queueEditing] = { name: $('queueName').value.trim() || t`提示词 ${queueEditing + 1}`, text }; }
  try { draftConfig = readConfig(next, { allowEmpty: true }); } catch (error) { tell(safeFailure(error), true); return; }
  closeQueueEditor(); saveDraft(); queueSignature = ''; paint(latestJob); tell(t('队列项已更新，正文已隐藏。'));
});
$('cancelQueueEdit').addEventListener('click', closeQueueEditor);
$('keepAwake').addEventListener('change', async () => {
  if (!canEdit()) return;
  if ($('keepAwake').checked) {
    try {
      // Request directly from the user's gesture, before any unrelated await.
      const granted = await chrome.permissions.request({ permissions: ['power'] });
      if (!granted) { $('keepAwake').checked = false; tell(t('未授予防休眠权限；其他功能仍可使用。')); }
    } catch { $('keepAwake').checked = false; tell(t('无法申请防休眠权限，请检查浏览器扩展设置。'), true); }
  }
  onConfigurationInput();
});
$('theme').addEventListener('change', () => { const theme = $('theme').value; applyTheme(theme); chrome.storage.local.set({ uiTheme: theme }).catch(() => tell(t('主题保存失败。'), true)); });
for (const btn of document.querySelectorAll('[data-accent-pick]')) {
  btn.addEventListener('click', () => {
    const next = normalizeAccent(btn.dataset.accentPick);
    applyAccent(next);
    chrome.storage.local.set({ uiAccent: next }).catch(() => tell(t('主题保存失败。'), true));
  });
}
heroArt = mountHeroArt();
if (typeof window?.matchMedia === 'function') {
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => heroArt?.renderNow?.());
}
// Embedded browsers may drop an extension tab request without throwing.
async function openExtensionPage(url) {
  try { if (Number.isInteger((await chrome.tabs.create({ url }))?.id)) return; }
  catch { /* Same-tab navigation is available when a new tab is not. */ }
  location.assign(url);
}
async function openConnectWizardPage(event) {
  try {
    const step3 = event?.currentTarget?.id === 'openConnectWizard' && continueChatGPTSetup;
    if (loaded) await persistDraftNow().catch(() => undefined);
    await openExtensionPage(chrome.runtime.getURL(step3 && continueChatGPTSetup ? 'connect.html#cardStep3' : 'connect.html'));
  } catch { tell(t('无法打开电脑连接向导。'), true); }
}
function sanitizeExtReleaseUrlPopup(raw) {
  if (typeof raw !== 'string') return 'https://github.com/Spartina-Technology/agent-continue/releases/latest';
  const trimmed = raw.trim();
  return EXT_RELEASE_URL_RE_POPUP.test(trimmed) ? trimmed : 'https://github.com/Spartina-Technology/agent-continue/releases/latest';
}
function renderExtUpdateBanner() {
  const banner = $('extUpdateBanner');
  if (!banner) return;
  const st = extUpdateState && typeof extUpdateState === 'object' ? extUpdateState : null;
  const storeManaged = Boolean(st?.storeManaged || chrome.runtime?.getManifest?.()?.update_url);
  const reloadRequired = Boolean(!storeManaged && st?.reloadRequired === true);
  const updateAvailable = Boolean(st?.updateAvailable === true);
  const targetVer = reloadRequired ? (st?.appliedVersion || st?.latestVersion || '') : (st?.latestVersion || '');
  if (!st || (!reloadRequired && !updateAvailable) || (!reloadRequired && extUpdateDismissedVersion && extUpdateDismissedVersion === targetVer)) {
    banner.hidden = true;
    return;
  }
  banner.hidden = false;
  if ($('extUpdateVersion')) $('extUpdateVersion').textContent = targetVer ? `v${targetVer}` : '';
  if ($('extUpdateReleaseLink')) {
    $('extUpdateReleaseLink').href = sanitizeExtReleaseUrlPopup(st.releaseUrl);
    $('extUpdateReleaseLink').textContent = t('查看发布页');
  }
  if ($('extUpdateDismissBtn')) $('extUpdateDismissBtn').textContent = t('暂不提示');
  if (reloadRequired) {
    if ($('extUpdateTitle')) $('extUpdateTitle').textContent = t('扩展更新已就绪，需要重新加载');
    if ($('extUpdateDesc')) $('extUpdateDesc').textContent = t('新版本文件已安全写入扩展目录；点击立即重新加载以生效。');
    if ($('extUpdateApplyBtn')) $('extUpdateApplyBtn').hidden = true;
    if ($('extUpdateReloadBtn')) {
      $('extUpdateReloadBtn').hidden = false;
      $('extUpdateReloadBtn').disabled = extUpdateBusy;
      $('extUpdateReloadBtn').textContent = t('立即重新加载');
    }
  } else {
    if ($('extUpdateTitle')) $('extUpdateTitle').textContent = t('发现新版本扩展');
    if ($('extUpdateDesc')) {
      $('extUpdateDesc').textContent = storeManaged
        ? t('当前为应用商店托管安装，浏览器会自动跟进更新，也可打开 Release 查看变更。')
        : (st.canAutoApply
          ? t('可一键更新本地解压扩展目录并重新加载，或打开 GitHub Release 查看详情。')
          : t('打开 GitHub Release 下载最新压缩包，或运行 windows-bridge-cli.mjs extension-dir --set <解压目录> 启用一键更新。'));
    }
    const showApply = Boolean(!storeManaged && st.canAutoApply === true);
    if ($('extUpdateApplyBtn')) {
      $('extUpdateApplyBtn').hidden = !showApply;
      $('extUpdateApplyBtn').disabled = extUpdateBusy;
      $('extUpdateApplyBtn').textContent = t('应用并重新加载');
    }
    if ($('extUpdateReloadBtn')) $('extUpdateReloadBtn').hidden = true;
  }
}
$('extUpdateApplyBtn')?.addEventListener('click', async () => {
  if (extUpdateBusy) return;
  extUpdateBusy = true;
  renderExtUpdateBanner();
  tell(t('正在应用扩展更新…'));
  try {
    const res = await request({ type: 'APPLY_EXTENSION_UPDATE' });
    if (!res?.ok) {
      tell(t('扩展更新失败，请打开 Release 手动更新。'), true);
      return;
    }
    extUpdateState = res.state || {
      ...(extUpdateState || {}),
      appliedVersion: res.appliedVersion || extUpdateState?.latestVersion || null,
      reloadRequired: true,
      canAutoApply: false,
    };
    renderExtUpdateBanner();
    const reloadRes = await request({ type: 'RELOAD_EXTENSION_FOR_UPDATE' });
    if (!reloadRes?.ok && reloadRes?.error === 'send_in_progress') {
      tell(t('当前有消息正在发送，更新已写入磁盘；发送完成后点击“立即重新加载”生效。'), true);
    }
  } catch {
    tell(t('扩展更新失败，请打开 Release 手动更新。'), true);
  } finally {
    extUpdateBusy = false;
    renderExtUpdateBanner();
  }
});
$('extUpdateReloadBtn')?.addEventListener('click', async () => {
  if (extUpdateBusy) return;
  extUpdateBusy = true;
  renderExtUpdateBanner();
  try {
    const res = await request({ type: 'RELOAD_EXTENSION_FOR_UPDATE' });
    if (!res?.ok && res?.error === 'send_in_progress') {
      tell(t('当前有消息正在发送，请待本轮发送完成后再点击重新加载。'), true);
    }
  } catch {
    tell(t('扩展更新失败，请打开 Release 手动更新。'), true);
  } finally {
    extUpdateBusy = false;
    renderExtUpdateBanner();
  }
});
$('extUpdateDismissBtn')?.addEventListener('click', () => {
  extUpdateDismissedVersion = extUpdateState?.latestVersion || extUpdateState?.appliedVersion || 'dismissed';
  if ($('extUpdateBanner')) $('extUpdateBanner').hidden = true;
});
$('connectComputer')?.addEventListener('click', openConnectWizardPage);
$('openConnectWizard')?.addEventListener('click', openConnectWizardPage);
$('openConnectFromLogs')?.addEventListener('click', openConnectWizardPage);
$('copyMaintenancePrompt')?.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(currentMaintenancePrompt());
    tell(t('已复制交接提示词。'));
  } catch {
    tell(t('无法复制交接提示词，请展开预览手动复制。'), true);
  }
});
$('fillMaintenancePrompt')?.addEventListener('click', () => {
  if (!canEdit()) return;
  draftConfig.prompt = currentMaintenancePrompt();
  draftConfig.mode = 'repeat';
  draftConfig.promptSource = 'template';
  hidePrompt(); closeQueueEditor(); saveDraft(); queueSignature = ''; paint(latestJob);
  tell(t('已将交接提示词填入当前草稿（不会自动发送）。'));
});
$('expand').addEventListener('click', async () => {
  let target;
  try {
    if (explicitTargetSelection) target = await selectedTarget();
    else if (!latestJob && !fullView) target = await currentTarget().catch(() => null);
  } catch (error) { tell(safeFailure(error), true); return; }
  try {
    await persistDraftNow();
    const url = new URL(chrome.runtime.getURL('popup.html')); url.searchParams.set('view', 'full');
    if (target) {
      url.searchParams.set('targetTabId', String(target.tabId));
      url.searchParams.set('targetUrl', target.targetUrl);
    }
    await openExtensionPage(url.href);
  } catch { tell(t('无法打开完整控制台。'), true); }
});
$('saveTemplate').addEventListener('click', async () => {
  if (!canEdit()) return;
  const name = $('templateName').value.trim();
  if (!name) { tell(t('请先填写模板名称。'), true); return; }
  if (!draftConfig.prompt?.trim() && !draftConfig.queue.length) { tell(t('当前还没有可保存的提示词。'), true); return; }
  if (templates.length >= 30) { tell(t('最多保存 30 个模板，请先删除不需要的模板。'), true); return; }
  const generation = draftGeneration, revision = templateRevision;
  const base = clone(templates);
  const next = [...base, { id: crypto.randomUUID(), name, prompt: draftConfig.prompt, queue: clone(draftConfig.queue), mode: draftConfig.mode }];
  try {
    const response = await request({ type: 'SAVE_TEMPLATES', generation, base, templates: next });
    if (!response?.ok || !loaded || generation !== draftGeneration) throw new Error();
    if (revision === templateRevision) templates = next;
    renderTemplates(); $('templateName').value = ''; tell(t('模板已保存在本机。'));
  } catch { tell(t('模板保存失败，请检查本机存储空间。'), true); }
});
$('loadTemplate').addEventListener('click', () => {
  if (!canEdit()) return;
  const template = templates.find(item => item.id === $('templateSelect').value);
  if (!template) { tell(t('请先选择模板。'), true); return; }
  draftConfig.prompt = template.prompt; draftConfig.queue = clone(template.queue); draftConfig.mode = template.mode; draftConfig.promptSource = 'template';
  hidePrompt(); closeQueueEditor(); saveDraft(); queueSignature = ''; paint(latestJob); tell(t('模板已载入，正文已隐藏；尚未开始发送。'));
});
$('deleteTemplate').addEventListener('click', async () => {
  if (!canEdit()) return;
  const id = $('templateSelect').value;
  if (!templates.some(item => item.id === id)) { tell(t('请先选择模板。'), true); return; }
  const generation = draftGeneration, revision = templateRevision;
  const base = clone(templates), remaining = base.filter(item => item.id !== id);
  try {
    const response = await request({ type: 'SAVE_TEMPLATES', generation, base, templates: remaining });
    if (!response?.ok || !loaded || generation !== draftGeneration) throw new Error();
    if (revision === templateRevision) templates = remaining;
    renderTemplates(); tell(t('所选模板已删除。当前提示词保持不变。'));
  }
  catch { tell(t('模板未能删除。'), true); }
});
$('exportConfig').addEventListener('click', () => {
  const includesPrompt = $('includeSecrets').checked;
  downloadJson('agent-continue-settings.json', { format: 'agent-continue-settings', version: 1, includesPrompt, config: exportableConfig(displayedConfig(), includesPrompt) });
  $('includeSecrets').checked = false;
  tell(includesPrompt ? t('已导出包含正文的配置，请自行妥善保存。') : t('已导出发送设置；文件不包含提示词正文。'));
});
$('importConfig').addEventListener('click', () => { if (canEdit()) $('configFile').click(); });
$('configFile').addEventListener('change', async event => {
  const file = event.target.files?.[0];
  if (!canEdit() || !file) return;
  const importEpoch = contentEpoch;
  const originalDraft = clone(draftConfig);
  importing = true; hidePrompt(); closeQueueEditor(); paint(latestJob);
  try {
    let value; try { value = JSON.parse(await file.text()); } catch { throw new Error(t('配置文件不是有效的 JSON。')); }
    if (importEpoch !== contentEpoch) throw new Error(t('导入已取消。'));
    const next = checkedImport(value);
    if (latestJob?.enabled) throw new Error(t('任务已经启动，请暂停后再导入配置。'));
    draftConfig = next; await persistDraftNow(); queueSignature = '';
    tell(t('配置已导入，正文已隐藏。未开始发送；请检查设置后绑定。'));
  } catch (error) {
    if (importEpoch === contentEpoch) { draftConfig = originalDraft; tell(safeFailure(error, t('配置导入失败。')), true); }
  } finally { importing = false; $('configFile').value = ''; paint(latestJob); }
});
$('refreshLogs').addEventListener('click', () => {
  void refresh();
  void refreshBridgeSummaryAndLogs();
  void refreshTelemetrySummary();
  if ($('browserPolicyDetails')?.open) void refreshBrowserPolicyStatus();
});
for (const policyInputId of ['memoryKeepWarmMode', 'memoryMaxHeapWarnMb', 'memoryMaxHeapReloadMb', 'memoryMaxDomNodesWarn', 'memoryMaxDomNodesReload', 'memoryIdleReloadCooldownMin']) {
  $(policyInputId)?.addEventListener('change', () => { memoryPolicyDirty = true; });
  $(policyInputId)?.addEventListener('input', () => { memoryPolicyDirty = true; });
}
$('saveMemoryPolicyBtn')?.addEventListener('click', () => { void saveMemoryPolicy(); });
$('safeReloadTabBtn')?.addEventListener('click', () => { void handleSafeReloadTab(); });

// ---------- Browser Resource Governor (Windows, opt-in via paired Bridge) ----------
let bpLastStatus = null;
let bpLastPlan = null;
let bpPlanToken = null;
let bpPendingRollbackSnapshotId = null;
let bpBusy = false;
let bpStatusReqId = 0;

function setBpStatusLine(message, tone = '') {
  const el = $('browserPolicyStatusLine');
  if (!el) return;
  setMessage('browserPolicyStatusLine', message);
  el.classList.toggle('error', tone === 'error');
  el.classList.toggle('ok', tone === 'ok');
}
function bpTransportErrorMessage(reason) {
  if (reason === 'permission') return t('尚未授权访问本机连接器，请在连接向导中完成授权。');
  if (reason === 'unpaired') return t('尚未配对本机连接器，请先在连接向导中完成配对。');
  return t('无法连接本机连接器浏览器策略接口，请确认桥接服务已运行。');
}
function clearBrowserPolicyPlan() {
  bpPlanToken = null;
  bpLastPlan = null;
  bpPendingRollbackSnapshotId = null;
  if ($('bpDiffWrap')) $('bpDiffWrap').hidden = true;
  if ($('bpDiffTableBody')) $('bpDiffTableBody').replaceChildren();
  if ($('bpPlanWarnings')) { $('bpPlanWarnings').replaceChildren(); $('bpPlanWarnings').hidden = true; }
  renderBrowserPolicyControls();
}
function resetBrowserPolicyUi() {
  bpStatusReqId++;
  bpLastStatus = null;
  bpBusy = false;
  if ($('bpPreset')) $('bpPreset').value = 'balanced';
  if ($('bpLimitMb')) $('bpLimitMb').value = '';
  if ($('bpDisableHwAccel')) $('bpDisableHwAccel').checked = false;
  if ($('bpExcludeAiSites')) $('bpExcludeAiSites').checked = false;
  clearBrowserPolicyPlan();
  if ($('browserPolicyConflicts')) { $('browserPolicyConflicts').replaceChildren(); $('browserPolicyConflicts').hidden = true; }
  if ($('browserPolicySummary')) $('browserPolicySummary').hidden = true;
  setBpStatusLine(t('展开后从已配对的本机连接器读取当前 Windows 浏览器策略状态。'));
}
async function resolvePairedBridgeClient() {
  const stored = await chrome.storage?.local?.get?.(['acExtToken']).catch(() => null);
  const token = typeof stored?.acExtToken === 'string' ? stored.acExtToken.trim() : '';
  let permitted = false;
  try {
    const patterns = getDeclaredBridgeHostPatterns();
    permitted = (await chrome.permissions?.contains?.({ origins: patterns })) === true
      || (await chrome.permissions?.contains?.({ origins: [BRIDGE_HOST_PATTERN_POPUP] })) === true;
  } catch {
    permitted = false;
  }
  if (!permitted) return { ok: false, reason: 'permission' };
  if (!token) return { ok: false, reason: 'unpaired' };
  let activeOrigin = BRIDGE_ORIGIN_POPUP;
  if (getSupportedBridgePorts().length > 1) {
    const discovery = await discoverBridgeOrigin();
    activeOrigin = discovery.origin || BRIDGE_ORIGIN_POPUP;
  }
  return { ok: true, origin: activeOrigin, token };
}
async function bridgePolicyRequest(endpointPath, { method = 'GET', body, timeoutMs = 8000 } = {}) {
  const client = await resolvePairedBridgeClient();
  if (!client.ok) return { ok: false, reason: client.reason, status: 0, httpOk: false, data: null };
  const headers = { 'X-Agent-Continue-Ext-Token': client.token };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let res = null;
  try {
    res = await fetch(`${client.origin}${endpointPath}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return { ok: false, reason: 'network', status: 0, httpOk: false, data: null };
  }
  const data = await res.json().catch(() => null);
  return { ok: true, reason: null, status: res.status, httpOk: res.ok, data };
}
function bpErrorMessage(status, data) {
  const code = typeof data?.error === 'string' ? data.error : '';
  if (status === 423 || code === 'bridge_paused') return t('桥接服务已暂停，请在连接向导中恢复后再应用策略。');
  if (code === 'plan_expired' || code === 'invalid_plan_token' || code === 'plan_scope_mismatch') return t('预览令牌已过期或无效，请重新点击“预览差异”。');
  if (status === 401 || status === 403) return t('连接器需要重新配对。');
  if (code === 'windows_only') return t('仅支持 Windows 系统。');
  if (code === 'plan_stale') return t('策略状态在预览后已变化，请重新点击“预览差异”。');
  if (code === 'browser_policy_in_progress') return t('已有另一项浏览器策略操作正在执行，请稍后再试。');
  if (code === 'invalid_preset') return t('请选择有效的资源策略预设。');
  if (code === 'invalid_limit_mb') return t('内存上限覆盖值必须是 1024 到 32768 之间的整数。');
  if (code === 'user_js_marker_invalid') return t('检测到 Firefox user.js 受管标记异常，已安全中止写入。');
  if (code === 'user_js_symlink_blocked') return t('检测到 Firefox user.js 符号链接或异常文件，已安全中止写入。');
  if (code === 'list_subkey_invalid_entry') return t('检测到现有浏览器策略列表项格式异常，已安全中止写入。');
  if (code === 'snapshot_not_found' || code === 'snapshot_invalid') return t('未找到有效备份快照，无法回滚。');
  if (code === 'confirmation_required') return t('需要显式确认后才能执行此操作。');
  if (data?.partialFailure === true && typeof data?.snapshotId === 'string' && data.snapshotId) {
    return t`部分应用失败，已保留备份快照（${data.snapshotId}），可点击回滚恢复。`;
  }
  if (code && /^[a-z0-9_:-]{1,64}$/i.test(code)) return t`操作失败（${code}）。`;
  return t('浏览器策略操作未完成，请稍后重试。');
}
function readBpLimitFromSummary(section) {
  if (!section || typeof section !== 'object') return null;
  if (typeof section.TotalMemoryLimitMb === 'number' && Number.isFinite(section.TotalMemoryLimitMb)) {
    return section.TotalMemoryLimitMb;
  }
  if (typeof section.TotalMemoryLimitMb?.value === 'number' && Number.isFinite(section.TotalMemoryLimitMb.value)) {
    return section.TotalMemoryLimitMb.value;
  }
  return null;
}
function formatBpDiffValue(value, kind = '') {
  if (value === undefined || value === null) return t('未设置');
  if (typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return value === '' ? t('空') : String(value);
  }
  if (Array.isArray(value)) return value.length ? value.join(', ') : t('空');
  if (typeof value === 'object') {
    const isNumberedList = kind === 'numbered_list_subkey'
      || value.kind === 'numbered_list_subkey'
      || (Object.hasOwn(value, 'subkeyExisted') && Array.isArray(value.entries));
    if (isNumberedList) {
      if (Array.isArray(value.addedPatterns)) {
        const patterns = value.addedPatterns
          .map(item => (typeof item === 'string' ? item : item?.value))
          .filter(item => typeof item === 'string' && item.length > 0);
        return patterns.length ? patterns.join(', ') : t('空');
      }
      if (value.subkeyExisted === false) return t('未设置');
      if (Array.isArray(value.entries)) {
        const entries = value.entries
          .map(item => (typeof item === 'string' ? item : item?.value))
          .filter(item => typeof item === 'string' && item.length > 0);
        return entries.length ? entries.join(', ') : t('空');
      }
      if (Array.isArray(value.additions)) {
        const additions = value.additions
          .map(item => (typeof item === 'string' ? item : item?.value))
          .filter(item => typeof item === 'string' && item.length > 0);
        return additions.length ? additions.join(', ') : t('空');
      }
      if (Object.hasOwn(value, 'value') && value.value !== undefined) return formatBpDiffValue(value.value, kind);
      return t('空');
    }
    if (Array.isArray(value.addedPatterns)) {
      const patterns = value.addedPatterns
        .map(item => (typeof item === 'string' ? item : item?.value))
        .filter(item => typeof item === 'string' && item.length > 0);
      return patterns.length ? patterns.join(', ') : t('未设置');
    }
    if (value.present === false) return t('未设置');
    if (Object.hasOwn(value, 'value') && value.value !== undefined) return formatBpDiffValue(value.value, kind);
    try { return JSON.stringify(value); } catch { return '--'; }
  }
  return String(value);
}
function renderBrowserPolicyConflicts(conflicts) {
  const el = $('browserPolicyConflicts');
  if (!el) return;
  el.replaceChildren();
  const c = conflicts && typeof conflicts === 'object' && !Array.isArray(conflicts) ? conflicts : null;
  const messages = [];
  if (c?.smartTrimAggressive === true) messages.push(t('Process Lasso SmartTrim 策略过于激进（可能造成页面文件/SSD 频繁抖动）。'));
  if (c?.foregroundBoostRealtime === true) messages.push(t('Process Lasso 前台加速设为 RealTime (0x100)，可能导致后台窗口卡顿。'));
  if (c?.dualOptimizerConflict === true) messages.push(t('检测到 Energy Star X 与 Process Lasso / ProcessGovernor 同时运行（双重优化器冲突）。'));
  if (c?.efficiencyModeEnabled === true) messages.push(t('检测到与 Energy Star X 并存的 Efficiency Mode 配置。'));
  if (!messages.length) {
    el.hidden = true;
    return;
  }
  const heading = document.createElement('strong');
  heading.textContent = t('已检测第三方优化冲突（只读提醒，不会自动修改）：');
  const list = document.createElement('ul');
  for (const msg of messages) {
    const li = document.createElement('li');
    li.textContent = msg;
    list.append(li);
  }
  el.append(heading, list);
  el.hidden = false;
}
function renderBrowserPolicyControls() {
  const supported = bpLastStatus ? bpLastStatus.supported !== false : true;
  const snapshots = Array.isArray(bpLastStatus?.snapshots) ? bpLastStatus.snapshots : [];
  const controlsDisabled = bpBusy || !supported;
  for (const id of ['bpPreset', 'bpLimitMb', 'bpDisableHwAccel', 'bpExcludeAiSites', 'bpPreviewBtn']) {
    if ($(id)) $(id).disabled = controlsDisabled;
  }
  if ($('bpApplyBtn')) $('bpApplyBtn').disabled = controlsDisabled || !bpPlanToken;
  const rollbackBtn = $('bpRollbackBtn');
  if (rollbackBtn) {
    rollbackBtn.disabled = controlsDisabled || snapshots.length === 0;
    rollbackBtn.textContent = bpPendingRollbackSnapshotId ? t('确认回滚') : t('回滚');
  }
  if ($('bpCancelRollbackBtn')) {
    $('bpCancelRollbackBtn').hidden = !bpPendingRollbackSnapshotId;
    $('bpCancelRollbackBtn').disabled = bpBusy;
  }
}
function renderBrowserPolicyDiff() {
  const wrap = $('bpDiffWrap');
  const tbody = $('bpDiffTableBody');
  const warnBox = $('bpPlanWarnings');
  if (!wrap || !tbody || !warnBox) return;
  if (!bpLastPlan || !Array.isArray(bpLastPlan.changes)) {
    wrap.hidden = true;
    tbody.replaceChildren();
    warnBox.replaceChildren();
    warnBox.hidden = true;
    return;
  }
  const warnings = Array.isArray(bpLastPlan.warnings) ? bpLastPlan.warnings : [];
  warnBox.replaceChildren();
  if (warnings.length) {
    const ul = document.createElement('ul');
    for (const rawWarn of warnings) {
      const text = typeof rawWarn === 'string' ? rawWarn : String(rawWarn?.code || rawWarn?.message || '');
      const shadow = /^hklm_policy_shadow:([^:]+):(.+)$/.exec(text);
      const li = document.createElement('li');
      if (shadow) {
        li.textContent = t`HKLM 策略将覆盖 HKCU（只读提示）：${shadow[1]} · ${shadow[2]}`;
      } else if (text === 'wku_pressure_guard_preserved') {
        li.textContent = t('已检测到 WkuPressureGuard，已保留 Edge 900 秒休眠与 Chrome 省内存配置，仅追加内存上限与保活策略。');
      } else {
        li.textContent = text;
      }
      ul.append(li);
    }
    warnBox.append(ul);
    warnBox.hidden = false;
  } else {
    warnBox.hidden = true;
  }
  tbody.replaceChildren();
  if (bpLastPlan.changes.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 5;
    td.textContent = t('当前策略已与所选预设一致，无需修改。');
    tr.append(td);
    tbody.append(tr);
  } else {
    for (const change of bpLastPlan.changes) {
      if (!change || typeof change !== 'object') continue;
      const tr = document.createElement('tr');
      const cells = [
        typeof (change.target ?? change.family ?? change.scope) === 'string' ? (change.target ?? change.family ?? change.scope) : '--',
        typeof (change.key ?? change.name) === 'string' ? (change.key ?? change.name) : '--',
        formatBpDiffValue(change.before, change.kind),
        formatBpDiffValue(change.after, change.kind),
        typeof change.action === 'string' ? change.action : '--',
      ];
      for (const value of cells) {
        const td = document.createElement('td');
        td.textContent = value;
        tr.append(td);
      }
      tbody.append(tr);
    }
  }
  wrap.hidden = false;
}
function renderBrowserPolicyView() {
  if (!$('browserPolicyDetails')) return;
  const data = bpLastStatus;
  const summary = $('browserPolicySummary');
  if (!data || data.ok !== true) {
    if (summary) summary.hidden = true;
    renderBrowserPolicyConflicts(null);
    renderBrowserPolicyControls();
    renderBrowserPolicyDiff();
    return;
  }
  renderBrowserPolicyConflicts(data.conflicts);
  if (data.supported === false) {
    if (summary) summary.hidden = true;
    renderBrowserPolicyControls();
    renderBrowserPolicyDiff();
    return;
  }
  const browsers = Array.isArray(data.browsers) ? data.browsers.filter(b => b && b.installed !== false) : [];
  const edgeLimit = readBpLimitFromSummary(data.hkcuSummary?.edge);
  const chromeLimit = readBpLimitFromSummary(data.hkcuSummary?.chrome);
  const ffProfiles = Array.isArray(data.firefoxProfiles) ? data.firefoxProfiles.length : 0;
  const snapshots = Array.isArray(data.snapshots) ? data.snapshots.length : 0;
  if ($('bpBrowsersCount')) $('bpBrowsersCount').textContent = String(browsers.length);
  if ($('bpEdgeLimit')) $('bpEdgeLimit').textContent = edgeLimit !== null ? `${edgeLimit} MB` : t('未设置');
  if ($('bpChromeLimit')) $('bpChromeLimit').textContent = chromeLimit !== null ? `${chromeLimit} MB` : t('未设置');
  if ($('bpFirefoxProfiles')) $('bpFirefoxProfiles').textContent = String(ffProfiles);
  if ($('bpSnapshotCount')) $('bpSnapshotCount').textContent = String(snapshots);
  if (summary) summary.hidden = false;
  renderBrowserPolicyControls();
  renderBrowserPolicyDiff();
}
async function refreshBrowserPolicyStatus({ preserveMessage = false } = {}) {
  if (!$('browserPolicyDetails')) return;
  const reqId = ++bpStatusReqId;
  if (!preserveMessage) setBpStatusLine(t('正在读取浏览器策略状态…'));
  const res = await bridgePolicyRequest('/ext/browser-policy', { method: 'GET', timeoutMs: 5000 });
  if (reqId !== bpStatusReqId) return;
  if (!res.ok) {
    bpLastStatus = null;
    if (!preserveMessage) setBpStatusLine(bpTransportErrorMessage(res.reason), 'error');
    renderBrowserPolicyView();
    return;
  }
  if (!res.httpOk || res.data?.ok !== true) {
    bpLastStatus = null;
    if (!preserveMessage) setBpStatusLine(bpErrorMessage(res.status, res.data), 'error');
    renderBrowserPolicyView();
    return;
  }
  bpLastStatus = res.data;
  if (!preserveMessage) {
    if (res.data.supported === false) {
      setBpStatusLine(t('当前平台不是 Windows，浏览器资源调控仅支持 Windows。'));
    } else {
      const browsersCount = Array.isArray(res.data.browsers) ? res.data.browsers.filter(b => b && b.installed !== false).length : 0;
      const snapCount = Array.isArray(res.data.snapshots) ? res.data.snapshots.length : 0;
      setBpStatusLine(t`已加载状态（${browsersCount} 个浏览器，${snapCount} 份快照）。`);
    }
  }
  renderBrowserPolicyView();
}
async function previewBrowserPolicyPlan() {
  if (bpBusy) return;
  clearBrowserPolicyPlan();
  const preset = $('bpPreset')?.value || 'balanced';
  const rawLimit = String($('bpLimitMb')?.value ?? '').trim();
  let limitMb = null;
  if (rawLimit !== '') {
    const parsed = Number(rawLimit);
    if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 32768) {
      setBpStatusLine(t('内存上限覆盖值必须是 1024 到 32768 之间的整数。'), 'error');
      return;
    }
    limitMb = parsed;
  }
  const payload = {
    preset,
    ...(limitMb !== null ? { limitMb } : {}),
    disableHardwareAcceleration: $('bpDisableHwAccel')?.checked === true,
    excludeAiSites: $('bpExcludeAiSites')?.checked === true,
  };
  bpBusy = true;
  renderBrowserPolicyControls();
  setBpStatusLine(t('正在生成变更预览…'));
  try {
    const res = await bridgePolicyRequest('/ext/browser-policy/plan', { method: 'POST', body: payload, timeoutMs: 8000 });
    if (!res.ok) {
      setBpStatusLine(bpTransportErrorMessage(res.reason), 'error');
      return;
    }
    if (!res.httpOk || res.data?.ok !== true || !Array.isArray(res.data.changes)) {
      setBpStatusLine(bpErrorMessage(res.status, res.data), 'error');
      return;
    }
    bpLastPlan = res.data;
    bpPlanToken = typeof res.data.planToken === 'string' && res.data.planToken ? res.data.planToken : null;
    if (res.data.changes.length === 0) {
      bpPlanToken = null;
      setBpStatusLine(t('当前已无待写入变更，可查看下方差异确认。'), 'ok');
    } else if (bpPlanToken) {
      setBpStatusLine(t`预览已就绪：${res.data.changes.length} 项变更。核对后点击“应用限制”。`, 'ok');
    } else {
      setBpStatusLine(bpErrorMessage(res.status, res.data), 'error');
    }
    renderBrowserPolicyDiff();
  } finally {
    bpBusy = false;
    renderBrowserPolicyControls();
  }
}
async function applyBrowserPolicyPlan() {
  if (bpBusy || !bpPlanToken) return;
  const tokenToApply = bpPlanToken;
  // Clear in-memory planToken immediately before network mutation regardless of outcome.
  bpPlanToken = null;
  bpPendingRollbackSnapshotId = null;
  bpBusy = true;
  if ($('bpApplyBtn')) $('bpApplyBtn').disabled = true;
  renderBrowserPolicyControls();
  setBpStatusLine(t('正在应用浏览器策略…'));
  try {
    const res = await bridgePolicyRequest('/ext/browser-policy/apply', {
      method: 'POST',
      body: { confirm: true, planToken: tokenToApply },
      timeoutMs: 15000,
    });
    if (!res.ok) {
      setBpStatusLine(bpTransportErrorMessage(res.reason), 'error');
      return;
    }
    if (!res.httpOk || res.data?.ok !== true) {
      setBpStatusLine(bpErrorMessage(res.status, res.data), 'error');
      await refreshBrowserPolicyStatus({ preserveMessage: true });
      return;
    }
    bpLastPlan = null;
    if ($('bpDiffWrap')) $('bpDiffWrap').hidden = true;
    const presetName = typeof res.data.preset === 'string' && res.data.preset ? res.data.preset : ($('bpPreset')?.value || 'balanced');
    const snapId = typeof res.data.snapshotId === 'string' ? res.data.snapshotId : '';
    setBpStatusLine(
      snapId
        ? t`已应用浏览器策略（预设：${presetName}，快照：${snapId}）。请重启浏览器或重新加载策略。`
        : t`已应用浏览器策略（预设：${presetName}）。请重启浏览器或重新加载策略。`,
      'ok',
    );
    await refreshBrowserPolicyStatus({ preserveMessage: true });
  } finally {
    bpPlanToken = null;
    bpBusy = false;
    renderBrowserPolicyControls();
  }
}
async function rollbackBrowserPolicy() {
  if (bpBusy) return;
  bpPlanToken = null;
  if (!bpPendingRollbackSnapshotId) {
    bpBusy = true;
    renderBrowserPolicyControls();
    setBpStatusLine(t('正在准备回滚预览…'));
    try {
      const res = await bridgePolicyRequest('/ext/browser-policy/rollback', {
        method: 'POST',
        body: { confirm: false },
        timeoutMs: 8000,
      });
      if (!res.ok) {
        setBpStatusLine(bpTransportErrorMessage(res.reason), 'error');
        return;
      }
      if (!res.httpOk || res.data?.ok !== true || typeof res.data.snapshotId !== 'string' || !res.data.snapshotId) {
        setBpStatusLine(bpErrorMessage(res.status, res.data), 'error');
        return;
      }
      bpPendingRollbackSnapshotId = res.data.snapshotId;
      const restoreCount = Number.isFinite(res.data.restoreCount) ? res.data.restoreCount : 0;
      setBpStatusLine(t`即将回滚快照 ${bpPendingRollbackSnapshotId}（${restoreCount} 项）。请再次点击“确认回滚”以执行，或点击取消。`);
    } finally {
      bpBusy = false;
      renderBrowserPolicyControls();
    }
    return;
  }
  const snapshotId = bpPendingRollbackSnapshotId;
  bpPendingRollbackSnapshotId = null;
  bpBusy = true;
  renderBrowserPolicyControls();
  setBpStatusLine(t('正在回滚浏览器策略…'));
  try {
    const res = await bridgePolicyRequest('/ext/browser-policy/rollback', {
      method: 'POST',
      body: { confirm: true, snapshotId },
      timeoutMs: 15000,
    });
    if (!res.ok) {
      setBpStatusLine(bpTransportErrorMessage(res.reason), 'error');
      return;
    }
    if (!res.httpOk || res.data?.ok !== true) {
      setBpStatusLine(bpErrorMessage(res.status, res.data), 'error');
      await refreshBrowserPolicyStatus({ preserveMessage: true });
      return;
    }
    bpLastPlan = null;
    if ($('bpDiffWrap')) $('bpDiffWrap').hidden = true;
    const restoredId = typeof res.data.snapshotId === 'string' && res.data.snapshotId ? res.data.snapshotId : snapshotId;
    setBpStatusLine(
      restoredId
        ? t`已回滚快照 ${restoredId}。Firefox 已写入 prefs.js 的项需按需手动重置。`
        : t('已回滚浏览器策略。Firefox 已写入 prefs.js 的项需按需手动重置。'),
      'ok',
    );
    await refreshBrowserPolicyStatus({ preserveMessage: true });
  } finally {
    bpBusy = false;
    renderBrowserPolicyControls();
  }
}
$('browserPolicyDetails')?.addEventListener('toggle', () => {
  if ($('browserPolicyDetails').open) {
    void refreshBrowserPolicyStatus();
  } else {
    clearBrowserPolicyPlan();
  }
});
for (const bpInputId of ['bpPreset', 'bpLimitMb', 'bpDisableHwAccel', 'bpExcludeAiSites']) {
  $(bpInputId)?.addEventListener('change', clearBrowserPolicyPlan);
  $(bpInputId)?.addEventListener('input', clearBrowserPolicyPlan);
}
$('bpPreviewBtn')?.addEventListener('click', () => { void previewBrowserPolicyPlan(); });
$('bpApplyBtn')?.addEventListener('click', () => { void applyBrowserPolicyPlan(); });
$('bpRollbackBtn')?.addEventListener('click', () => { void rollbackBrowserPolicy(); });
$('bpCancelRollbackBtn')?.addEventListener('click', () => {
  bpPendingRollbackSnapshotId = null;
  setBpStatusLine(t('已取消回滚。'));
  renderBrowserPolicyControls();
});
$('bridgeFilterAll')?.addEventListener('click', () => {
  bridgeFilterMode = 'all';
  renderBridgeLogPanels();
});
$('bridgeFilterWarn')?.addEventListener('click', () => {
  bridgeFilterMode = 'warn';
  renderBridgeLogPanels();
});
$('copyBridgeDiagBtn')?.addEventListener('click', async () => {
  if (!lastBridgeLogsData) { tell(t('尚无本机连接器日志可导出。'), true); return; }
  try {
    await navigator.clipboard.writeText(buildBridgeSummaryMarkdown(lastBridgeLogsData));
    tell(t('已复制本机连接器诊断摘要。'));
  } catch {
    tell(t('无法复制诊断摘要，请改用导出 JSON。'), true);
  }
});
$('exportBridgeDiagBtn')?.addEventListener('click', () => {
  if (!lastBridgeLogsData) { tell(t('尚无本机连接器日志可导出。'), true); return; }
  const d = lastBridgeLogsData;
  const pe = d.publicEndpoint && typeof d.publicEndpoint === 'object' ? d.publicEndpoint : null;
  const safePe = pe ? {
    enabled: Boolean(pe.enabled),
    provider: pe.provider || null,
    hostname: pe.hostname || null,
    url: pe.url || null,
    state: pe.state || null,
    error: pe.error || null,
    detail: pe.detail || null,
    backup: pe.backup && typeof pe.backup === 'object' ? {
      enabled: Boolean(pe.backup.enabled),
      provider: pe.backup.provider || null,
      hostname: pe.backup.hostname || null,
      url: pe.backup.url || null,
      state: pe.backup.state || null,
      error: pe.backup.error || null,
      detail: pe.backup.detail || null,
    } : null,
  } : null;
  downloadJson('agent-continue-bridge-diagnostics.json', {
    format: 'agent-continue-bridge-diagnostics',
    exportedAt: new Date().toISOString(),
    online: true,
    version: reportedBridgeVersion(d),
    extensionVersion: chrome.runtime.getManifest?.()?.version ?? null,
    generatedAt: d.generatedAt || new Date().toISOString(),
    tunnelMode: d.tunnelMode || null,
    tunnelDetail: d.tunnelDetail || null,
    tunnelHealth: d.tunnelHealth || null,
    runtime: d.runtime || null,
    summary: d.summary || null,
    doctor: d.doctor || null,
    fleet: d.fleet || null,
    officialProfile: d.officialProfile || null,
    publicEndpoint: safePe,
    capabilities: d.capabilities || null,
    security: d.security || null,
    installLog: Array.isArray(d.installLog) ? d.installLog : [],
    daemonLog: Array.isArray(d.daemonLog) ? d.daemonLog : [],
    events: Array.isArray(d.events) ? d.events : [],
    audit: Array.isArray(d.audit) ? d.audit : [],
  });
  tell(t('已导出本机连接器诊断 JSON。'));
});
$('clearLogs').addEventListener('click', () => act('CLEAR_LOGS'));
$('exportLogs').addEventListener('click', async () => {
  try {
    const extensionVersion = chrome.runtime.getManifest?.()?.version;
    try {
      const freshSummary = await request({ type: 'GET_TELEMETRY_SUMMARY' });
      if (freshSummary?.ok === true && freshSummary.summary && typeof freshSummary.summary === 'object') {
        telemetrySummary = freshSummary.summary;
        if (freshSummary.summary.policy && typeof freshSummary.summary.policy === 'object') {
          currentMemoryPolicy = freshSummary.summary.policy;
          if (!memoryPolicyDirty) syncMemoryPolicyForm(currentMemoryPolicy);
        }
        renderMemoryHealth();
      }
    } catch { /* Summary refresh is optional during export. */ }
    const stored = await chrome.storage.local.get([
      'logs', 'deliveryDiagnostics', 'deliveryEvictions', 'incidentLogs', 'incidentDeliveries',
      'activityStats', 'diagnosticsHealth', 'resumeJob',
      'perfTimeline', 'swTimeline', 'perfHourly', 'memoryEvents', 'telemetryMeta', 'perfLatestSummary',
    ]);
    const sessionJob = (await chrome.storage.session.get('job').catch(() => ({})))?.job;
    const health = await readExportHealth(chrome.storage.session, stored.diagnosticsHealth);
    let platform = 'unknown';
    try {
      const info = await chrome.runtime.getPlatformInfo?.();
      if (['win32', 'mac', 'linux', 'openbsd', 'android', 'cros'].includes(info?.os)) platform = info.os;
    } catch { /* Environment metadata is optional. */ }
    const pagePerf = telemetrySummary?.pagePerf
      ?? stored.perfLatestSummary?.sample
      ?? sessionJob?.pagePerf
      ?? stored.resumeJob?.pagePerf;
    const report = buildActivityExport({
      logs: stored.logs,
      deliveries: stored.deliveryDiagnostics,
      deliveryEvictions: stored.deliveryEvictions,
      incidentLogs: stored.incidentLogs,
      incidentDeliveries: stored.incidentDeliveries,
      activityStats: stored.activityStats,
      perfTimeline: stored.perfTimeline,
      swTimeline: stored.swTimeline,
      perfHourly: stored.perfHourly,
      memoryEvents: stored.memoryEvents,
      telemetryMeta: stored.telemetryMeta,
      pagePerf,
      diagnosticsHealth: health,
      extensionVersion,
      environment: buildCoarseEnvironment(platform, getLanguage()),
    });
    downloadJson('agent-continue-activity.json', report);
    const windowStats = report.coverage.deliveryWindow;
    tell(windowStats.historyCoverage === 'insufficient-snapshots'
      ? t`已请求下载。累计发送 ${windowStats.summarySentEvents} 次，仅保留 ${windowStats.retainedSentSnapshots} 条发送明细。分享前请检查文件。`
      : t('已请求下载诊断日志。分享前请检查文件。'));
  } catch { tell(t('未能导出诊断日志。没有上传文件。'), true); }
});
$('diagnoseTiming')?.addEventListener('click', async () => {
  const button = $('diagnoseTiming');
  button.disabled = true;
  $('timingDiagnostics').textContent = t('正在测量授权与页面计时；不会填写或发送消息。');
  try {
    const response = await request({ type: 'CHECK_TIMING' });
    if (!response?.ok) {
      $('timingDiagnostics').textContent = typeof response?.error === 'string'
        ? response.error : t('诊断暂不可用。');
      return;
    }
    const statuses = { 'invalid-result': t('返回结果无效'), 'watchdog-expired': t('看门狗超时'), 'api-rejected': t('API 调用被拒绝') };
    $('timingDiagnostics').textContent = response.observations.map(item => item.status !== 'result'
      ? `${item.kind === 'authorization' ? t('授权消息') : t('页面计时')}: ${statuses[item.status] || t('返回结果无效')}` : item.kind === 'authorization'
        ? `${t('授权消息')}: ${item.elapsedMs} ms; ok=${item.ok}; allowed=${item.allowed}`
        : `${t('页面计时')}: ${item.firstMs} / ${item.elapsedMs} ms; hidden=${item.hidden}`).join(' | ');
  } catch { $('timingDiagnostics').textContent = t('诊断暂不可用。'); }
  finally { button.disabled = false; }
});
$('clearData').addEventListener('click', () => $('clearDialog').showModal());
$('cancelClear').addEventListener('click', () => $('clearDialog').close());
$('confirmClear').addEventListener('click', () => { $('clearDialog').close(); clearTimeout(saveTimer); act('CLEAR_DATA'); });
function invalidateDraft() {
  contentEpoch++; clearTimeout(saveTimer); saveTimer = null; loaded = false; showingTaskIdError = false;
  persistedDraft = null; draftGeneration = null; draftRevision = null;
  draftConfig = normalized();
  templateRevision++; templates = []; renderTemplates();
  hidePrompt(); closeQueueEditor(); paint(latestJob);
}
chrome.runtime.onMessage?.addListener?.((message, sender) => {
  if (message?.type !== 'DRAFT_DATA_CLEARED' || sender.id !== chrome.runtime.id
      || typeof message.generation !== 'string' || message.generation === draftGeneration) return;
  invalidateDraft();
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.config) {
    if (changes.config.newValue === undefined) {
      invalidateDraft();
    } else if (pendingAction !== 'CLEAR_DATA') {
      const previous = normalized(changes.config.oldValue);
      const next = normalized(changes.config.newValue);
      persistedDraft = readConfig(clone(next), { allowEmpty: true });
      if (loaded) {
        const localPromptChanged = draftConfig.prompt !== previous.prompt;
        for (const key of Object.keys(next)) {
          if (!sameJsonValue(draftConfig[key], previous[key])) next[key] = clone(draftConfig[key]);
        }
        if (localPromptChanged) next.promptSource = draftConfig.promptSource;
      }
      if (!sameJsonValue(next, draftConfig) &&
          !sameJsonValue(next, normalized(draftConfig))) contentEpoch++;
      draftConfig = next; loaded = true;
      queueSignature = ''; paint(latestJob);
    }
  }
  if (area === 'local' && changes.templates) {
    templateRevision++;
    templates = Array.isArray(changes.templates.newValue) ? changes.templates.newValue.filter(item =>
      typeof item?.id === 'string' && typeof item.name === 'string' && typeof item.prompt === 'string' && Array.isArray(item.queue)).slice(0, 30) : [];
    renderTemplates();
  }
  if ((area === 'session' || area === 'local') && changes.job) {
    jobRevision++;
    const nextJob = changes.job.newValue || null;
    const prevJob = changes.job.oldValue || null;
    if (!hasServerTasks) {
      tasksRevision++;
      parallelTasks = nextJob ? [projectStorageTask(nextJob)].filter(Boolean) : [];
      activeTaskId = nextJob?.id || null;
      lastParallelSyncAt = Date.now();
    }
    if ((pendingAction === 'START' || pendingAction === 'RESUME') && prevJob?.enabled === true
        && nextJob?.enabled === false && nextJob?.runId !== prevJob?.runId
        && typeof nextJob?.statusText === 'string' && /手动暂停|Manually paused/.test(nextJob.statusText)) {
      pendingAction = null;
      startPreparation = null;
      actionSequence += 1;
      lastTranslation = null;
      tell(nextJob.statusText);
    }
    paint(nextJob);
  }
  if ((area === 'session' || area === 'local') && Object.hasOwn(changes, 'tasks')) {
    tasksRevision++;
    const rawTasks = changes.tasks.newValue;
    hasServerTasks = Boolean(rawTasks && typeof rawTasks === 'object' && !Array.isArray(rawTasks));
    const list = hasServerTasks ? Object.values(rawTasks).map(item => projectStorageTask(item)).filter(Boolean) : [];
    parallelTasks = sortTaskSummariesLocal(list);
    lastParallelSyncAt = Date.now();
    renderParallelTasks();
  }
  if (area === 'session' && Object.hasOwn(changes, 'activeTaskId')) {
    tasksRevision++;
    activeTaskId = typeof changes.activeTaskId.newValue === 'string' ? changes.activeTaskId.newValue : null;
    renderParallelTasks();
  }
  if (area === 'local' && changes.logs) { logRevision++; logs = Array.isArray(changes.logs.newValue) ? changes.logs.newValue : []; renderLogs(); }
  if (area === 'local' && Object.hasOwn(changes, 'uiTheme')) {
    const nextTheme = ['system', 'light', 'dark'].includes(changes.uiTheme.newValue) ? changes.uiTheme.newValue : 'light';
    if ($('theme')) $('theme').value = nextTheme;
    applyTheme(nextTheme);
  }
  if (area === 'local' && Object.hasOwn(changes, 'uiAccent')) {
    applyAccent(changes.uiAccent.newValue);
  }
  if (area === 'local' && Object.hasOwn(changes, 'acExtUpdateState')) {
    extUpdateState = changes.acExtUpdateState.newValue && typeof changes.acExtUpdateState.newValue === 'object'
      ? changes.acExtUpdateState.newValue
      : null;
    renderExtUpdateBanner();
  }
  if (area === 'local' && Object.hasOwn(changes, 'acBridgeHealth')) {
    bridgeHealthRevision++;
    cachedBridgeHealth = changes.acBridgeHealth.newValue && typeof changes.acBridgeHealth.newValue === 'object'
      && !Array.isArray(changes.acBridgeHealth.newValue)
      ? changes.acBridgeHealth.newValue
      : null;
    renderMemoryHealth();
  }
  if (area === 'local' && Object.hasOwn(changes, 'memoryPolicy')) {
    if (changes.memoryPolicy.newValue && typeof changes.memoryPolicy.newValue === 'object') {
      currentMemoryPolicy = changes.memoryPolicy.newValue;
      if (!memoryPolicyDirty) syncMemoryPolicyForm(currentMemoryPolicy);
    } else if (changes.memoryPolicy.newValue === undefined) {
      currentMemoryPolicy = null;
      memoryPolicyDirty = false;
      syncMemoryPolicyForm(DEFAULT_MEMORY_POLICY_UI);
    }
  }
  if (area === 'local' && activePanel === 'logs' && (Object.hasOwn(changes, 'telemetryMeta') || Object.hasOwn(changes, 'perfLatestSummary'))) {
    void refreshTelemetrySummary();
  }
  if (area === 'local' && changes.deliveryDiagnostics) {
    diagnosticListRevision++;
    deliveryDiagnostics = Array.isArray(changes.deliveryDiagnostics.newValue) ? changes.deliveryDiagnostics.newValue : [];
    diagnosticHealth = degradedDiagnosticHealth || sessionDiagnosticHealth || localDiagnosticHealth;
    renderDeliveryDiagnostics();
  }
  if ((area === 'local' || area === 'session') && changes.diagnosticsHealth) {
    const previous = area === 'local' ? localDiagnosticHealth : sessionDiagnosticHealth;
    if (area === 'local') { localDiagnosticHealthRevision++; localDiagnosticHealth = changes.diagnosticsHealth.newValue; }
    else { sessionDiagnosticHealthRevision++; sessionDiagnosticHealth = changes.diagnosticsHealth.newValue; }
    if (changes.diagnosticsHealth.newValue?.persistence === 'degraded') degradedDiagnosticHealth = changes.diagnosticsHealth.newValue;
    else if (previous?.persistence === 'degraded') {
      degradedDiagnosticHealth = [sessionDiagnosticHealth, localDiagnosticHealth].find(health => health?.persistence === 'degraded') || null;
    }
    diagnosticHealth = degradedDiagnosticHealth || sessionDiagnosticHealth || localDiagnosticHealth;
    renderDeliveryDiagnostics();
  }
});
let targetRefreshTimer;
if (fullView) {
  const refreshTargetList = () => {
    clearTimeout(targetRefreshTimer);
    targetRefreshTimer = setTimeout(() => { void refresh(); }, 150);
  };
  chrome.tabs.onCreated?.addListener(tab => {
    if (validateTarget(tab.url) || validateTarget(tab.pendingUrl)) refreshTargetList();
  });
  chrome.tabs.onUpdated?.addListener((id, change) => {
    if (change.url !== undefined && (validateTarget(change.url) || targets.some(target => target.id === id))) refreshTargetList();
  });
  chrome.tabs.onRemoved?.addListener(id => {
    if (targets.some(target => target.id === id)) refreshTargetList();
  });
  chrome.tabs.onReplaced?.addListener(refreshTargetList);
  chrome.permissions?.onAdded?.addListener(refreshTargetList);
  chrome.permissions?.onRemoved?.addListener(refreshTargetList);
} else {
  chrome.tabs?.onActivated?.addListener(({ tabId, windowId }) => {
    if (!Number.isInteger(tabId) || tabId < 0) return;
    if (Number.isInteger(activePopupTab?.windowId) && Number.isInteger(windowId) && windowId !== activePopupTab.windowId) return;
    Promise.resolve(chrome.tabs?.get?.(tabId))
      .then(tab => {
        if (tab && Number.isInteger(tab.id)
            && (!Number.isInteger(activePopupTab?.windowId) || !Number.isInteger(tab.windowId) || tab.windowId === activePopupTab.windowId)) {
          activePopupTab = tab;
        }
      })
      .catch(() => undefined);
  });
  chrome.tabs?.onUpdated?.addListener((tabId, changeInfo, tab) => {
    if (tab?.active && Number.isInteger(tab.id)
        && (!Number.isInteger(activePopupTab?.windowId) || !Number.isInteger(tab.windowId) || tab.windowId === activePopupTab.windowId)) {
      activePopupTab = tab;
    } else if (activePopupTab && activePopupTab.id === tabId) {
      if (tab && Number.isInteger(tab.id)) activePopupTab = tab;
      else if (typeof changeInfo?.url === 'string') activePopupTab = { ...activePopupTab, url: changeInfo.url };
    }
  });
}
window.addEventListener('pagehide', () => {
  if (loaded && !latestJob?.enabled && !importing && !pendingAction && saveTimer) {
    clearTimeout(saveTimer);
    persistDraftNow().catch(() => undefined);
  }
  hidePrompt(); closeQueueEditor(); clearInterval(countdownTimer); clearTimeout(targetRefreshTimer);
  messageRecipes.clear(); lastTranslation = null;
});
$('language')?.addEventListener('change', event => {
  Promise.resolve(setLanguage(event.target.value)).catch(() => tell(t('语言设置保存失败。'), true));
});
subscribeLanguage(() => {
  if ($('language')) $('language').value = getLanguage();
  hidePrompt();
  queueSignature = ''; targetSignature = ''; parallelTargetSignature = ''; parallelListSignature = '';
  paint(latestJob); renderTemplates(); renderLogs(); renderMemoryHealth(); renderBrowserPolicyView(); renderMaintenancePromptCard(); renderBridgeLogPanels(); renderExtUpdateBanner(); void refreshBridgeSummaryAndLogs();
  for (const [id, render] of messageRecipes) $(id).textContent = render();
  lastTranslation = null;
});
if ($('language')) $('language').value = getLanguage();

const countdownTimer = setInterval(renderCountdown, 1000);
paint(null);
renderMaintenancePromptCard();
void refresh();
if (!fullView) {
  Promise.resolve(chrome.tabs?.query?.({ active: true, currentWindow: true }))
    .then(tabs => {
      if (Array.isArray(tabs) && tabs.length === 1 && Number.isInteger(tabs[0]?.id)) {
        activePopupTab = tabs[0];
      }
    })
    .catch(() => undefined);
}
void refreshBridgeSummaryAndLogs();
(async () => {
  const currentTemplateRevision = templateRevision;
  const currentBridgeHealthRevision = bridgeHealthRevision;
  try {
    const local = await chrome.storage.local.get(['templates', 'uiTheme', 'uiAccent', 'draftClearPending', 'acExtUpdateState', 'acBridgeHealth']);
    if (currentTemplateRevision === templateRevision && local.draftClearPending !== true) {
      templates = Array.isArray(local.templates) ? local.templates.filter(item => typeof item?.id === 'string' && typeof item.name === 'string' && typeof item.prompt === 'string' && Array.isArray(item.queue)).slice(0, 30) : [];
    }
    if (currentBridgeHealthRevision === bridgeHealthRevision) {
      cachedBridgeHealth = local.acBridgeHealth && typeof local.acBridgeHealth === 'object' && !Array.isArray(local.acBridgeHealth)
        ? local.acBridgeHealth
        : null;
    }
    extUpdateState = local.acExtUpdateState && typeof local.acExtUpdateState === 'object' ? local.acExtUpdateState : null;
    const theme = ['system', 'light', 'dark'].includes(local.uiTheme) ? local.uiTheme : 'light';
    $('theme').value = theme; applyTheme(theme); applyAccent(local.uiAccent); renderTemplates(); renderExtUpdateBanner(); renderMemoryHealth();
  } catch { tell(t('部分本机偏好未能载入。'), true); }
})();
