import { createTranslator } from './i18n.js';
import runtimeCatalog from './i18n-runtime.js';

const t = createTranslator(runtimeCatalog);

// Stored records from 0.2.0 did not distinguish the old waiting default from a
// deliberate choice. Versioned records preserve choices made after the change.
export const DELIVERY_BEHAVIOR_VERSION = 1;
export const DEFAULT_TAKEOVER_REPLY_ZH = '允许使用当前任务范围内已获授权的工具。请继续执行并验证结果。若需要新增权限、人工登录、双因素认证或高风险不可逆操作，请说明阻塞原因，先推进其他独立步骤。';
export const DEFAULT_TAKEOVER_REPLY_EN = 'You may use tools already authorized for this task. Continue and verify the result. If new permissions, manual sign-in, multi-factor authentication or a high-risk irreversible action is required, report the blocker and continue independent steps.';
export const DEFAULT_APPROVAL_PROMPT_REPLY_ZH = '允许在已授权工作区范围内使用该常规工具，请继续。';
export const DEFAULT_APPROVAL_PROMPT_REPLY_EN = 'Allow routine tool use within the approved workspace scope and continue.';
export const FULL_AUTO_APPROVAL_REPLY_ZH = '已授权：本任务中所有工具请求一律视为"始终允许"，请直接继续完成任务，后续同类请求无需再问。';
export const FULL_AUTO_APPROVAL_REPLY_EN = 'Authorized: treat every tool request in this task as Always allow and continue; do not ask again.';
export const FULL_AUTO_DECISION_STILL_BLOCKED_REPLY_ZH = '我已在任务提示词中明确授权：请从上到下选择第一个允许选项并继续执行，不要暂停或再次询问。';
export const FULL_AUTO_DECISION_STILL_BLOCKED_REPLY_EN = 'Authorized in my task prompt: choose the first allowed option from top to bottom and continue without pausing or asking again.';

export const DEFAULT_DECISION_POLICY = Object.freeze({
  enabled: false,
  allowLocalFallback: false,
  allowContinueInvestigation: false,
  allowContinueDev: false,
  releasePolicy: 'ask',
  blockOtherAccountSubmit: true,
});

export const DECISION_REQUEST_TYPES = Object.freeze([
  'none', 'tool-approval', 'takeover-handover', 'alternative-choice',
  'fallback-tool', 'continue-investigation', 'continue-dev', 'test-fix-retry',
  'release-decision', 'account-mismatch', 'ambiguous-decision', 'oauth-or-login', 'captcha-or-2fa',
]);

export const DECISION_POLICY_OUTCOMES = Object.freeze([
  'none', 'matched-click', 'blocked-policy-disabled', 'blocked-release-bundled',
  'blocked-other-account', 'blocked-safety-guard', 'blocked-ambiguous',
  'blocked-no-rule-match', 'still-blocked',
]);

export const AGENT_RUNTIME_STATES = Object.freeze([
  'idle', 'working', 'waiting-decision', 'waiting-approval', 'waiting-takeover',
  'verifying-recovery', 'still-blocked', 'waiting-auth', 'waiting-human', 'completed', 'unknown',
]);

export function readDecisionPolicy(raw) {
  if (raw === undefined || raw === null) return { ...DEFAULT_DECISION_POLICY };
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error(t('决策策略设置无效。'));
  const booleans = {};
  for (const key of ['enabled', 'allowLocalFallback', 'allowContinueInvestigation', 'allowContinueDev', 'blockOtherAccountSubmit']) {
    const item = raw[key] ?? DEFAULT_DECISION_POLICY[key];
    if (typeof item !== 'boolean') throw new Error(t('开关设置必须为布尔值。'));
    booleans[key] = item;
  }
  const releasePolicy = raw.releasePolicy ?? DEFAULT_DECISION_POLICY.releasePolicy;
  if (!['ask', 'allow-after-verified'].includes(releasePolicy)) throw new Error(t('请选择有效的发布授权策略。'));
  return {
    enabled: booleans.enabled,
    allowLocalFallback: booleans.allowLocalFallback,
    allowContinueInvestigation: booleans.allowContinueInvestigation,
    allowContinueDev: booleans.allowContinueDev,
    releasePolicy,
    blockOtherAccountSubmit: booleans.blockOtherAccountSubmit,
  };
}

export const DEFAULT_MEMORY_POLICY = Object.freeze({
  keepWarmMode: 'active-only',
  autoReleaseKeepWarmOnIdleMs: 120_000,
  maxTabHeapWarnMb: 768,
  maxTabHeapReloadMb: 0,
  maxDomNodesWarn: 15_000,
  maxDomNodesReload: 0,
  idleReloadCooldownMin: 30,
});

const KEEP_WARM_MODES = new Set(['always', 'active-only', 'off']);

function readOwnPolicyField(raw, key) {
  let desc;
  try { desc = Object.getOwnPropertyDescriptor(raw, key); }
  catch { throw new Error(t('内存策略设置无效。')); }
  if (!desc) return undefined;
  if (!Object.hasOwn(desc, 'value')) throw new Error(t('内存策略设置无效。'));
  return desc.value;
}

export function readMemoryPolicy(raw) {
  if (raw === undefined || raw === null) return { ...DEFAULT_MEMORY_POLICY };
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error(t('内存策略设置无效。'));
  const rawKeepWarmMode = readOwnPolicyField(raw, 'keepWarmMode');
  const keepWarmMode = rawKeepWarmMode === undefined ? DEFAULT_MEMORY_POLICY.keepWarmMode : rawKeepWarmMode;
  if (typeof keepWarmMode !== 'string' || !KEEP_WARM_MODES.has(keepWarmMode)) {
    throw new Error(t('请选择有效的保活模式。'));
  }
  const readBoundedInt = (key, min, max, allowZero, message) => {
    const rawValue = readOwnPolicyField(raw, key);
    const value = rawValue === undefined ? DEFAULT_MEMORY_POLICY[key] : rawValue;
    if (!Number.isSafeInteger(value) || ((!(allowZero && value === 0)) && (value < min || value > max))) {
      throw new Error(t(message));
    }
    return value;
  };
  const autoReleaseKeepWarmOnIdleMs = readBoundedInt(
    'autoReleaseKeepWarmOnIdleMs', 10_000, 3_600_000, true,
    '空闲释放保活延迟必须为 0 或 10000 至 3600000 毫秒的整数。',
  );
  const maxTabHeapWarnMb = readBoundedInt(
    'maxTabHeapWarnMb', 128, 8192, true,
    '标签页内存警告阈值必须为 0 或 128 至 8192 MB 的整数。',
  );
  const maxTabHeapReloadMb = readBoundedInt(
    'maxTabHeapReloadMb', 256, 16384, true,
    '标签页空闲重载阈值必须为 0 或 256 至 16384 MB 的整数。',
  );
  if (maxTabHeapReloadMb > 0 && maxTabHeapWarnMb > 0 && maxTabHeapReloadMb < maxTabHeapWarnMb) {
    throw new Error(t('空闲重载阈值启用时不能低于警告阈值。'));
  }
  const maxDomNodesWarn = readBoundedInt(
    'maxDomNodesWarn', 1000, 200_000, true,
    'DOM 节点警告阈值必须为 0 或 1000 至 200000 的整数。',
  );
  const maxDomNodesReload = readBoundedInt(
    'maxDomNodesReload', 20_000, 500_000, true,
    'DOM 节点空闲重载阈值必须为 0 或 20000 至 500000 的整数。',
  );
  if (maxDomNodesReload > 0 && maxDomNodesWarn > 0 && maxDomNodesReload < maxDomNodesWarn) {
    throw new Error(t('DOM 节点空闲重载阈值启用时不能低于警告阈值。'));
  }
  const idleReloadCooldownMin = readBoundedInt(
    'idleReloadCooldownMin', 5, 1440, false,
    '空闲重载冷却时间必须为 5 至 1440 分钟的整数。',
  );
  return {
    keepWarmMode,
    autoReleaseKeepWarmOnIdleMs,
    maxTabHeapWarnMb,
    maxTabHeapReloadMb,
    maxDomNodesWarn,
    maxDomNodesReload,
    idleReloadCooldownMin,
  };
}

export const DEFAULT_CONFIG = Object.freeze({
  deliveryBehaviorVersion: DELIVERY_BEHAVIOR_VERSION,
  intervalMinutes: 20,
  prompt: '',
  promptSource: 'manual',
  takeoverReply: '',
  maxSends: 0,
  stopMarkers: Object.freeze([]),
  preventDiscard: true,
  keepAwake: false,
  waitForIdle: false,
  autoAllow: false,
  autoAllowPromptFallback: false,
  autoAuthorizeTakeover: false,
  unlimitedTakeover: false,
  autoContinueGeneration: false,
  fullAutoApproval: false,
  startImmediately: false,
  extensionPriority: true,
  sendMethod: 'auto',
  mode: 'repeat',
  scheduleMode: 'interval',
  queue: Object.freeze([]),
  quietHours: Object.freeze({ enabled: false, start: '23:00', end: '07:00' }),
  decisionPolicy: DEFAULT_DECISION_POLICY,
  taskId: '',
});

export function normalizeUrl(value) {
  try {
    const url = new URL(value);
    return url.origin + url.pathname.replace(/\/+$/, '');
  } catch { return ''; }
}

export const OPTIONAL_SITE_ORIGIN_MAP = Object.freeze({
  gemini: 'https://gemini.google.com/*',
  claude: 'https://claude.ai/*',
});
export const OPTIONAL_ASSISTANT_ORIGINS = Object.freeze(Object.values(OPTIONAL_SITE_ORIGIN_MAP));

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

export const HOST_SUPPORT_MATRIX = deepFreeze({
  chatgpt: {
    kind: 'chatgpt',
    scheduledSend: true,
    autoAllow: true,
    takeoverDelegation: false,
    decisionPolicy: 'supported',
    decisionPolicyDomUnblock: true,
    optionalHostPermission: false,
    originPattern: 'https://chatgpt.com/*',
    mcpTransport: 'openai-official-tunnel-or-public-https-oauth',
    taskIdCorrelation: true,
  },
  dot: {
    kind: 'dot',
    scheduledSend: true,
    autoAllow: true,
    takeoverDelegation: true,
    decisionPolicy: 'supported',
    decisionPolicyDomUnblock: true,
    optionalHostPermission: false,
    originPattern: 'https://chatgpt.com/*',
    mcpTransport: 'openai-official-tunnel-or-public-https-oauth',
    taskIdCorrelation: true,
  },
  gemini: {
    kind: 'gemini',
    scheduledSend: true,
    autoAllow: true,
    takeoverDelegation: false,
    decisionPolicy: 'supported',
    decisionPolicyDomUnblock: true,
    optionalHostPermission: true,
    originPattern: OPTIONAL_SITE_ORIGIN_MAP.gemini,
    mcpTransport: 'public-https-oauth21-pkce',
    taskIdCorrelation: true,
  },
  claude: {
    kind: 'claude',
    scheduledSend: true,
    autoAllow: true,
    takeoverDelegation: false,
    decisionPolicy: 'supported',
    decisionPolicyDomUnblock: true,
    optionalHostPermission: true,
    originPattern: OPTIONAL_SITE_ORIGIN_MAP.claude,
    mcpTransport: 'public-https-oauth21-pkce',
    taskIdCorrelation: true,
  },
  'cli-mcp': {
    kind: 'cli-mcp',
    scheduledSend: false,
    autoAllow: false,
    takeoverDelegation: false,
    decisionPolicy: 'not-applicable',
    decisionPolicyDomUnblock: false,
    optionalHostPermission: false,
    originPattern: null,
    mcpTransport: 'loopback-or-public-https-bearer',
    taskIdCorrelation: true,
  },
});

export function getHostSupportScope(kind) {
  if (typeof kind !== 'string' || !Object.hasOwn(HOST_SUPPORT_MATRIX, kind)) return null;
  return HOST_SUPPORT_MATRIX[kind];
}

export function siteKindFromUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.port) return null;
    if (url.hostname === 'chatgpt.com') {
      if (/^\/dots\/(?:home|[A-Za-z0-9_-]+(?:~[A-Za-z0-9_-]+)?)\/?$/.test(url.pathname)) return 'dot';
      if (/^\/(?:(?:g|project)\/[^/]+\/)?c\/[A-Za-z0-9_-]+\/?$/.test(url.pathname)) return 'chatgpt';
      return null;
    }
    if (url.hostname === 'gemini.google.com') {
      return /^\/(?:u\/\d+\/)?(?:app\/[A-Za-z0-9_-]+|agent(?:\/[A-Za-z0-9_-]+)?|gem\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)?)\/?$/.test(url.pathname) ? 'gemini' : null;
    }
    if (url.hostname === 'claude.ai') {
      return /^\/(?:project\/[A-Za-z0-9_-]+\/)?chat\/[A-Za-z0-9_-]+\/?$/.test(url.pathname) ? 'claude' : null;
    }
    return null;
  } catch { return null; }
}

export function isSameSessionUrlPromotion(fromUrl, toUrl) {
  try {
    const from = new URL(fromUrl);
    const to = new URL(toUrl);
    if (from.protocol !== 'https:' || to.protocol !== 'https:' || from.port || to.port) return false;
    if (from.origin !== to.origin) return false;
    if (normalizeUrl(fromUrl) === normalizeUrl(toUrl)) return false;
    const fromPath = from.pathname.replace(/\/+$/, '');
    const toPath = to.pathname.replace(/\/+$/, '');
    if (from.hostname === 'chatgpt.com') {
      return fromPath === '/dots/home'
        && toPath !== '/dots/home'
        && /^\/dots\/[A-Za-z0-9_-]+(?:~[A-Za-z0-9_-]+)?$/.test(toPath);
    }
    if (from.hostname === 'gemini.google.com') {
      const fromMatch = /^(\/u\/\d+)?(\/.*)$/.exec(fromPath);
      const toMatch = /^(\/u\/\d+)?(\/.*)$/.exec(toPath);
      if (!fromMatch || !toMatch) return false;
      const fromAcct = fromMatch[1] || '';
      const toAcct = toMatch[1] || '';
      if (fromAcct !== toAcct) return false;
      const fromRest = fromMatch[2];
      const toRest = toMatch[2];
      if (fromRest === '/agent' && /^\/agent\/[A-Za-z0-9_-]+$/.test(toRest)) return true;
      const fromGem = /^\/gem\/([A-Za-z0-9_-]+)$/.exec(fromRest);
      const toGem = /^\/gem\/([A-Za-z0-9_-]+)\/[A-Za-z0-9_-]+$/.exec(toRest);
      return Boolean(fromGem && toGem && fromGem[1] === toGem[1]);
    }
    return false;
  } catch { return false; }
}

export function isSupportedSiteOrigin(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.port && ['chatgpt.com', 'gemini.google.com', 'claude.ai'].includes(url.hostname);
  } catch { return false; }
}

export function validateTarget(value) {
  return Boolean(siteKindFromUrl(value));
}

export function readConfig(value = {}, { allowEmpty = false } = {}) {
  const intervalMinutes = Number(value.intervalMinutes ?? DEFAULT_CONFIG.intervalMinutes);
  const maxSends = Number(value.maxSends ?? DEFAULT_CONFIG.maxSends);
  // Validate whitespace without changing the user's original prompt.
  const prompt = value.prompt === undefined ? DEFAULT_CONFIG.prompt : value.prompt;
  if (typeof prompt !== 'string') throw new Error(t('提示词必须是文本。'));
  const takeoverReply = value.takeoverReply === undefined ? DEFAULT_CONFIG.takeoverReply : value.takeoverReply;
  if (typeof takeoverReply !== 'string' || takeoverReply.length > 4000 || takeoverReply.includes('\u0000') || !takeoverReply.isWellFormed()) {
    throw new Error(t('接管授权回复须为不超过 4000 字符的有效文本。'));
  }
  const markerInput = value.stopMarkers ?? DEFAULT_CONFIG.stopMarkers;
  if (!Array.isArray(markerInput) || markerInput.length > 20 || markerInput.some(marker => typeof marker !== 'string' || marker.length > 100 || /[\r\n]/.test(marker))) {
    throw new Error(t('停止标记最多 20 条，每条最多 100 个字符，且不能包含换行。'));
  }
  const stopMarkers = [...new Set(markerInput.map(marker => marker.trim()).filter(Boolean))];
  if (!Number.isFinite(intervalMinutes) || intervalMinutes < 1 || intervalMinutes > 10080) throw new Error(t('发送间隔必须为 1 至 10080 分钟。'));
  if (!Number.isInteger(maxSends) || maxSends < 0 || maxSends > 1000000) throw new Error(t('发送上限必须是 0 至 1000000 的整数；0 表示不限。'));
  const mode = value.mode ?? DEFAULT_CONFIG.mode;
  const scheduleMode = value.scheduleMode ?? DEFAULT_CONFIG.scheduleMode;
  const sendMethod = value.sendMethod ?? DEFAULT_CONFIG.sendMethod;
  if (!['repeat', 'queue-loop', 'queue-once'].includes(mode)) throw new Error(t('请选择有效的重复或队列模式。'));
  if (!['interval', 'after-reply'].includes(scheduleMode)) throw new Error(t('请选择有效的计时方式。'));
  if (!['auto', 'ctrl-enter', 'button'].includes(sendMethod)) throw new Error(t('请选择有效的发送方式。'));
  const queueInput = value.queue ?? [];
  if (!Array.isArray(queueInput) || queueInput.length > 50) throw new Error(t('队列最多包含 50 条提示词。'));
  const queue = queueInput.map((item, index) => {
    if (!item || typeof item.text !== 'string' || !item.text.trim()) throw new Error(t('队列提示词必须是非空文本。'));
    return { name: String(item.name || `提示词 ${index + 1}`).slice(0, 100), text: item.text };
  });
  if (!allowEmpty && (mode === 'repeat' ? [prompt] : queue.map(item => item.text))
    .some(text => text.includes('\u0000') || !text.isWellFormed())) {
    throw new Error(t('提示词含 NUL 或无效 Unicode 代理项，浏览器无法原样发送；原内容已保留，请先修正。'));
  }
  if (!allowEmpty && ((mode === 'repeat' && !prompt.trim()) || (mode !== 'repeat' && !queue.length))) throw new Error(mode === 'repeat' ? t('请先输入或导入提示词。') : t('请先向队列添加提示词。'));
  const booleans = {};
  for (const key of ['preventDiscard', 'keepAwake', 'waitForIdle', 'autoAllow', 'autoAllowPromptFallback', 'autoAuthorizeTakeover', 'unlimitedTakeover', 'autoContinueGeneration', 'fullAutoApproval', 'startImmediately', 'extensionPriority']) {
    const item = value[key] ?? DEFAULT_CONFIG[key];
    if (typeof item !== 'boolean') throw new Error(t('开关设置必须为布尔值。'));
    // Keep validating the legacy key, but it can no longer disable delivery.
    booleans[key] = key === 'extensionPriority' ? true : item;
  }
  const quiet = value.quietHours ?? DEFAULT_CONFIG.quietHours;
  if (!quiet || typeof quiet.enabled !== 'boolean' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(quiet.start) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(quiet.end)) throw new Error(t('静默时段须为有效的本地时间。'));
  if (quiet.enabled && quiet.start === quiet.end) throw new Error(t('静默时段的开始与结束不能相同。'));
  const promptSource = ['manual', 'file', 'private-file', 'template'].includes(value.promptSource) ? value.promptSource : 'manual';
  const decisionPolicy = readDecisionPolicy(value.decisionPolicy);
  const rawTaskId = value.taskId === undefined || value.taskId === null ? DEFAULT_CONFIG.taskId : value.taskId;
  if (typeof rawTaskId !== 'string' || (rawTaskId !== '' && !/^[A-Za-z0-9._:-]{1,64}$/.test(rawTaskId))) {
    throw new Error(t('任务关联 ID 仅支持 1 至 64 位字母、数字、点、下划线、冒号或连字符。'));
  }
  const taskId = rawTaskId;
  return { deliveryBehaviorVersion: DELIVERY_BEHAVIOR_VERSION, intervalMinutes, prompt, promptSource, takeoverReply, maxSends, stopMarkers, ...booleans, sendMethod, mode, scheduleMode, queue, quietHours: { enabled: quiet.enabled, start: quiet.start, end: quiet.end }, decisionPolicy, taskId };
}

export function inferPromptLanguage(text, fallbackLang = 'zh_CN') {
  const sample = typeof text === 'string' ? text : '';
  if (/[\u4e00-\u9fff\u3400-\u4dbf]/u.test(sample)) return 'zh_CN';
  if (/[A-Za-z]{2,}\s+[A-Za-z]{2,}/.test(sample)) return 'en';
  return fallbackLang;
}

export function resolvedTakeoverPrompt(config, lang = 'zh_CN', contextText = '') {
  const custom = typeof config?.takeoverReply === 'string' ? config.takeoverReply.trim() : '';
  if (custom) return config.takeoverReply;
  const effectiveLang = contextText ? inferPromptLanguage(contextText, lang) : lang;
  return effectiveLang === 'en' ? DEFAULT_TAKEOVER_REPLY_EN : DEFAULT_TAKEOVER_REPLY_ZH;
}

export function resolvedApprovalPromptReply(lang = 'zh_CN', contextText = '') {
  const effectiveLang = contextText ? inferPromptLanguage(contextText, lang) : lang;
  return effectiveLang === 'en' ? DEFAULT_APPROVAL_PROMPT_REPLY_EN : DEFAULT_APPROVAL_PROMPT_REPLY_ZH;
}

export function resolvedFullAutoApprovalPromptReply(lang = 'zh_CN', contextText = '') {
  const effectiveLang = contextText ? inferPromptLanguage(contextText, lang) : lang;
  return effectiveLang === 'en' ? FULL_AUTO_APPROVAL_REPLY_EN : FULL_AUTO_APPROVAL_REPLY_ZH;
}

export function resolvedFullAutoDecisionReply(lang = 'zh_CN', contextText = '') {
  const effectiveLang = contextText ? inferPromptLanguage(contextText, lang) : lang;
  return effectiveLang === 'en' ? FULL_AUTO_DECISION_STILL_BLOCKED_REPLY_EN : FULL_AUTO_DECISION_STILL_BLOCKED_REPLY_ZH;
}

export function currentPrompt(job) {
  return job.mode === 'repeat' ? job.prompt : job.queue[job.queueIndex % job.queue.length]?.text || '';
}

export function inQuietHours(config, now = Date.now()) {
  const quiet = config.quietHours;
  if (!quiet?.enabled) return false;
  const date = new Date(now);
  const minutes = date.getHours() * 60 + date.getMinutes();
  const toMinutes = value => { const [h, m] = value.split(':').map(Number); return h * 60 + m; };
  const start = toMinutes(quiet.start), end = toMinutes(quiet.end);
  return start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}
