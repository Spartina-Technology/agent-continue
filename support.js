import { initializeLanguage, getLanguage, setLanguage, subscribeLanguage } from './i18n.js';
import { DEVELOPER_CONTACT } from './support-info.js';
import { SPONSORSHIP_LINKS } from './sponsorship.js';
import { buildActivityExport, readExportHealth } from './activity-export.js';

const copy = {
  en: {
    language: 'Language', project: 'FREE & OPEN SOURCE', title: 'Developer & support',
    repository: 'GitHub repository', issue: 'Report an issue', diagnostics: 'Activity diagnostics',
    whatsNew: "What's new",
    freeForever: '100% free · MIT open source · zero feature limits · voluntary support only.',
    officialShop: 'Spartina Studio (Official Shop)',
    report: 'Bug reports and suggestions are welcome on GitHub. Include the extension version, browser and OS, steps to reproduce, and an exported diagnostic file when useful.',
    privacy: 'GitHub Issues are public. Review the JSON before attaching it. Never include credentials, cookies, private prompts, conversation URLs, screenshots of private chats, or documents.',
    export: 'Export diagnostics', timestamps: 'Include exact timestamps (off by default)', local: 'Nothing is uploaded automatically. Exported files stay on this device until you share them.',
    preview: 'Review exported JSON', independent: 'An independent personal project. A university email address does not imply university endorsement or support.',
    saved: 'Diagnostic download requested. Review the JSON before sharing; export does not create a GitHub issue.',
    failed: 'Diagnostics could not be exported. No file was uploaded.', languageFailed: 'The language preference could not be saved.',
    developerLogs: 'Developer logs', filter: 'Filter event or code', refresh: 'Refresh', clear: 'Clear local logs',
    clearConfirm: 'Clear local activity and delivery diagnostics? This does not change prompts, schedules, pause, revocation, or device access.',
    cleared: 'Local diagnostics cleared. No schedule, pause, revocation, or device access state was changed.',
    clearFailed: 'Local diagnostics could not be cleared. The current preview was kept.', logsFailed: 'Developer logs could not be read.',
  },
  zh_CN: {
    language: '语言', project: '免费开源', title: '开发者与支持', repository: 'GitHub 项目仓库', issue: '提交问题', diagnostics: '运行诊断',
    whatsNew: '更新说明',
    freeForever: '100% 免费 · MIT 开源 · 无功能限制 · 仅接受自愿支持。',
    officialShop: 'Spartina Studio（官方商店）',
    report: '欢迎在 GitHub 提交问题与建议。请提供扩展版本、浏览器与操作系统、复现步骤，并按需附上导出的诊断文件。',
    privacy: 'GitHub Issue 是公开的。附加文件前请先检查 JSON。不要包含凭据、Cookie、私人提示词、会话地址、私人聊天截图或文档。',
    export: '导出诊断日志', timestamps: '包含精确时间（默认关闭）', local: '不会自动上传任何内容。导出的文件保留在本机，是否分享由你决定。',
    preview: '检查导出的 JSON', independent: '这是独立的个人项目。大学邮箱不代表大学的认可或技术支持。',
    saved: '已请求下载诊断文件。分享前请检查 JSON；导出不会自动创建 GitHub Issue。',
    failed: '未能导出诊断文件。没有上传文件。', languageFailed: '未能保存语言偏好。',
    developerLogs: '开发日志', filter: '筛选事件或诊断代码', refresh: '刷新', clear: '清空本机日志',
    clearConfirm: '清空本机活动与发送诊断？这不会更改提示词、调度、暂停、撤销或设备访问。',
    cleared: '本机诊断已清空。调度、暂停、撤销和设备访问状态均未更改。',
    clearFailed: '未能清空本机诊断；当前预览已保留。', logsFailed: '未能读取开发日志。',
  },
};
const $ = id => document.getElementById(id);
let statusKey = 'local';
let developerStatusKey = '';
let lastReport = null;
let exporting = false;
let languageSaveFailed = false;
let languageSaving = false;
function render() {
  const language = getLanguage();
  document.documentElement.lang = language === 'zh_CN' ? 'zh-CN' : 'en';
  document.title = 'Agent Continue - ' + copy[language].title;
  for (const node of document.querySelectorAll('[data-copy]')) node.textContent = copy[language][node.dataset.copy];
  $('export-status').textContent = copy[language][statusKey];
  $('developer-log-status').textContent = developerStatusKey ? copy[language][developerStatusKey] : '';
  $('language-status').textContent = languageSaveFailed ? copy[language].languageFailed : '';
  $('language-status').hidden = !languageSaveFailed;
  $('language').value = language;
  $('language').disabled = languageSaving;
}
function clearPreview() {
  $('export-preview').hidden = true;
  $('export-preview').open = false;
  $('diagnostic-preview').textContent = '';
}
$('developer-email').href = DEVELOPER_CONTACT.emailUrl;
$('developer-email').textContent = DEVELOPER_CONTACT.email;
for (const [id, key] of [['project-link', 'repository'], ['issue-link', 'issues'], ['linkedin-link', 'linkedin']]) {
  $(id).href = DEVELOPER_CONTACT[key];
}
const sponsorshipLinks = typeof SPONSORSHIP_LINKS === 'object' && SPONSORSHIP_LINKS ? SPONSORSHIP_LINKS : null;
const officialShopLink = $('official-shop-link');
if (officialShopLink && sponsorshipLinks?.officialShopUrl) {
  officialShopLink.href = sponsorshipLinks.officialShopUrl;
}
let extensionVersion = 'unknown';
let versionLabel = '';
try {
  const manifest = chrome.runtime.getManifest();
  extensionVersion = manifest.version;
  const prefix = extensionVersion + ' Windows device preview (';
  versionLabel = typeof manifest.version_name === 'string' && manifest.version_name.startsWith(prefix) &&
    /^[a-f0-9]{16}\)$/.test(manifest.version_name.slice(prefix.length))
    ? manifest.version_name : 'v' + extensionVersion;
} catch { /* Preview contexts have no extension manifest. */ }
$('version').textContent = versionLabel;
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
    env.viewportBucket = w < 520 ? 'xs' : w < 800 ? 'sm' : w < 1100 ? 'md' : w < 1440 ? 'lg' : 'xl';
  }
  const dpr = Number(globalThis.devicePixelRatio);
  if (Number.isFinite(dpr) && dpr > 0) {
    env.dprBucket = dpr < 1.25 ? '1' : dpr < 1.75 ? '1.5' : dpr < 2.5 ? '2' : '3';
  }
  return env;
}
async function readReport({ refreshSummary = false } = {}) {
  let telemetrySummary = null;
  if (refreshSummary) {
    try {
      const response = await chrome.runtime.sendMessage?.({ type: 'GET_TELEMETRY_SUMMARY' });
      if (response?.ok === true && response.summary && typeof response.summary === 'object') {
        telemetrySummary = response.summary;
      }
    } catch { /* Summary refresh is optional during export. */ }
  }
  const stored = await chrome.storage.local.get([
    'logs', 'deliveryDiagnostics', 'deliveryEvictions', 'incidentLogs', 'incidentDeliveries',
    'activityStats', 'diagnosticsHealth', 'resumeJob',
    'perfTimeline', 'swTimeline', 'perfHourly', 'memoryEvents', 'telemetryMeta', 'perfLatestSummary',
  ]);
  const sessionJobRaw = await chrome.storage.session?.get?.('job').catch(() => ({}));
  const sessionJob = sessionJobRaw?.job && typeof sessionJobRaw.job === 'object' ? sessionJobRaw.job : null;
  const sessionHealth = await readExportHealth(chrome.storage.session, stored.diagnosticsHealth);
  let platform = 'unknown';
  try {
    const info = await chrome.runtime.getPlatformInfo?.();
    if (['win32', 'mac', 'linux', 'openbsd', 'android', 'cros'].includes(info?.os)) platform = info.os;
  } catch { /* Environment metadata is optional. */ }
  const pagePerf = telemetrySummary?.pagePerf
    ?? stored.perfLatestSummary?.sample
    ?? sessionJob?.pagePerf
    ?? stored.resumeJob?.pagePerf;
  return buildActivityExport({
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
    diagnosticsHealth: sessionHealth || stored.diagnosticsHealth,
    extensionVersion,
    includeTimestamps: $('include-timestamps').checked,
    environment: buildCoarseEnvironment(platform, getLanguage()),
  });
}
function renderDeveloperLogs() {
  if (!lastReport) return;
  $('developer-log-summary').textContent = JSON.stringify({
    extensionVersion: lastReport.extensionVersion,
    environment: lastReport.environment,
    summary: lastReport.summary,
    nativeBridge: lastReport.nativeBridge,
    coverage: lastReport.coverage,
    diagnosticsHealth: lastReport.diagnosticsHealth,
    retention: lastReport.retention,
  }, null, 2);
  const filter = $('log-filter').value.trim().toLowerCase();
  const logs = lastReport.logs.filter(entry => {
    if (!filter) return true;
    const diagnostic = entry.diagnostic;
    return [entry.event, diagnostic?.code, diagnostic?.action, diagnostic?.reason, diagnostic?.outcome]
      .some(value => typeof value === 'string' && value.toLowerCase().includes(filter));
  });
  $('developer-log-preview').textContent = JSON.stringify(logs, null, 2);
}
async function refreshDeveloperLogs() {
  try {
    lastReport = await readReport();
    developerStatusKey = '';
    renderDeveloperLogs();
  } catch { developerStatusKey = 'logsFailed'; }
  render();
}
async function clearDeveloperLogs() {
  if (!globalThis.confirm?.(copy[getLanguage()].clearConfirm)) return;
  try {
    const result = await chrome.runtime.sendMessage({ type: 'CLEAR_LOGS' });
    if (result?.ok !== true) throw new Error('clear_failed');
    lastReport = null;
    $('developer-log-summary').textContent = '';
    $('developer-log-preview').textContent = '';
    developerStatusKey = 'cleared';
  } catch { developerStatusKey = 'clearFailed'; }
  render();
}
$('log-filter').addEventListener('input', renderDeveloperLogs);
$('refresh-logs').addEventListener('click', () => refreshDeveloperLogs());
$('clear-logs').addEventListener('click', () => clearDeveloperLogs());
function applySupportAppearance(theme, accent) {
  const root = document.documentElement;
  if (root?.dataset) {
    const resolvedTheme = theme === 'dark' ? 'dark' : 'light';
    root.dataset.theme = resolvedTheme;
    if (root.style) root.style.colorScheme = resolvedTheme;
    const validAccents = ['ikb', 'safety-orange', 'lemon-green', 'lemon'];
    root.dataset.accent = validAccents.includes(accent) ? accent : 'ikb';
  }
}

chrome.storage?.onChanged?.addListener((changes, area) => {
  if (area !== 'local') return;
  if (Object.hasOwn(changes, 'uiTheme') || Object.hasOwn(changes, 'uiAccent')) {
    const root = document.documentElement;
    const curTheme = Object.hasOwn(changes, 'uiTheme') ? changes.uiTheme.newValue : root?.dataset?.theme;
    const curAccent = Object.hasOwn(changes, 'uiAccent') ? changes.uiAccent.newValue : root?.dataset?.accent;
    applySupportAppearance(curTheme, curAccent);
  }
  if (['logs', 'deliveryDiagnostics', 'deliveryEvictions', 'incidentLogs', 'incidentDeliveries', 'activityStats', 'diagnosticsHealth', 'perfTimeline', 'swTimeline', 'perfHourly', 'memoryEvents', 'telemetryMeta', 'perfLatestSummary']
    .some(key => Object.hasOwn(changes, key))) void refreshDeveloperLogs();
});
$('language').addEventListener('change', async event => {
  if (languageSaving) return;
  languageSaving = true;
  $('language').disabled = true;
  try { await setLanguage(event.target.value); languageSaveFailed = false; }
  catch { languageSaveFailed = true; }
  finally { languageSaving = false; render(); }
});
$('export-diagnostics').addEventListener('click', async () => {
  if (exporting) return;
  exporting = true;
  $('export-diagnostics').disabled = true;
  clearPreview();
  try {
    const report = await readReport({ refreshSummary: true });
    lastReport = report;
    renderDeveloperLogs();
    const text = JSON.stringify(report, null, 2);
    $('diagnostic-preview').textContent = text;
    $('export-preview').hidden = false;
    $('export-preview').open = true;
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'agent-continue-activity.json';
    document.body.append(link);
    try { link.click(); } finally { link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
    statusKey = 'saved';
  } catch { clearPreview(); statusKey = 'failed'; }
  finally { exporting = false; $('export-diagnostics').disabled = false; render(); }
});
subscribeLanguage(render);
try {
  const prefs = await chrome.storage?.local?.get?.(['uiTheme', 'uiAccent']);
  applySupportAppearance(prefs?.uiTheme, prefs?.uiAccent);
} catch { /* read-only theme sync is optional */ }
await initializeLanguage();
render();
await refreshDeveloperLogs();
