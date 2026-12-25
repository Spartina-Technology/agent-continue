import { initializeLanguage, getLanguage, setLanguage, subscribeLanguage } from './i18n.js';
import { SPONSORSHIP_LINKS, getActiveDonationLinks } from './sponsorship.js';

const copy = {
  en: {
    pageTitle: "Agent Continue - What's New",
    supportNav: 'Support',
    language: 'Language',
    eyebrow: 'RELEASE NOTES · MIT LICENSE',
    title: "What's new in Agent Continue",
    subtitle: 'Thank you for using Agent Continue. Here is what changed in this update, along with optional ways to support the free, open-source project.',
    openGithub: 'Open GitHub Homepage',
    fullReleaseNotes: 'Full Release Notes',
    reportIssue: 'Report an issue',
    highlightsHeading: 'v6.6.0 release highlights',
    hlParallelTitle: 'Opt-In Browser Resource Governor (Windows)',
    hlParallelBody: 'Manage Chrome/Edge HKCU policies and Firefox user.js lean memory caps (Balanced 4 GB, Strict 2 GB, Unattended 3 GB) from the Logs tab with optional GPU acceleration toggle and AI-site tab-discard exemptions — zero elevation and never auto-applied.',
    hlPreflightTitle: 'Optimizer Conflict Warnings',
    hlPreflightBody: 'Read-only detection of aggressive Process Lasso SmartTrim settings, RealTime foreground boost (0x100), and dual-optimizer clashes with Energy Star X, surfacing actionable warnings without modifying third-party tools.',
    hlGeminiTitle: 'Preview-Before-Apply & 1-Click Rollback',
    hlGeminiBody: 'Requires a scoped dry-run planToken and shows a full diff table with organization-managed and Firefox prefs.js caveats before applying. Saves atomic backup snapshots (up to 10), compacts numbered REG_SZ lists, and keeps rollback available while Bridge is paused.',
    hlSupportTitle: 'Read-Only MCP Telemetry & Free Forever',
    hlSupportBody: 'Added an optional includeBrowserPolicies flag on windows_status (preserving 26 tools and zero raw OS paths), strict backup/state tamper guards, and seamless v6.5.0 to v6.6.0 updates. Always 100% free and MIT open source.',
    supportHeading: 'Keep it free & open source',
    freePledge: '100% free · MIT open source · zero feature limits · voluntary support only. Every feature in Agent Continue works without payment, login, or subscription.',
    noDonationNote: 'Direct voluntary donation links are not configured yet. Starring the GitHub repository, sharing Agent Continue with teammates, or visiting the official shop below are optional ways to help.',
    donateBmc: 'Buy Me a Coffee',
    donatePaypal: 'PayPal',
    donateGithubSponsors: 'GitHub Sponsors',
    shopBadge: 'OFFICIAL SHOP · NOT A DONATION',
    shopTitle: 'Spartina Studio (Official Shop)',
    shopBody: 'Phone cases and wallpapers created by Spartina Technology. This is a retail shop rather than a donation endpoint.',
    visitShop: 'Visit Spartina Studio (Official Shop)',
    orgLink: 'GitHub Organization',
    supportPageLink: 'Developer & support',
    backToApp: 'Back to Agent Continue',
    independent: 'An independent personal project. A university email address does not imply university endorsement or support. Links open only when you click them.',
    languageFailed: 'The language preference could not be saved.',
  },
  zh_CN: {
    pageTitle: 'Agent Continue - 更新说明',
    supportNav: '支持',
    language: '语言',
    eyebrow: '更新说明 · MIT 开源协议',
    title: 'Agent Continue 更新内容',
    subtitle: '感谢使用 Agent Continue。以下为本次更新亮点，以及支持这款免费开源项目的可选方式。',
    openGithub: '打开 GitHub 主页',
    fullReleaseNotes: '完整发布说明',
    reportIssue: '提交问题',
    highlightsHeading: 'v6.6.0 更新亮点',
    hlParallelTitle: '可选浏览器资源调控（Windows）',
    hlParallelBody: '可在日志页按需配置 Chrome / Edge HKCU 策略与 Firefox user.js 轻量内存上限（均衡 4 GB / 严格 2 GB / 无人值守 3 GB），支持可选禁用 GPU 硬件加速与 AI 网站免丢弃白名单——无需提权，绝不静默修改。',
    hlPreflightTitle: '第三方优化器冲突检测',
    hlPreflightBody: '只读检测激进的 Process Lasso SmartTrim、前台加速 RealTime（0x100）以及与 Energy Star X 并存的双重优化器冲突，提供明确告警，绝不自动篡改第三方工具。',
    hlGeminiTitle: '先预览差异，再一键应用与回滚',
    hlGeminiBody: '应用前必须生成绑定作用域的干跑预览令牌并展示差异表及“组织管理”/ Firefox prefs.js 说明；写入前自动保存原子备份快照（最多 10 份），支持编号 REG_SZ 列表压缩恢复，且桥接暂停时仍可回滚。',
    hlSupportTitle: '只读 MCP 遥测与永久免费开源',
    hlSupportBody: '在 windows_status 新增可选 includeBrowserPolicies 参数（维持 26 工具且零原始系统路径泄漏）、加固状态与备份篡改防护，并支持 v6.5.0 到 v6.6.0 无缝自动更新。永久 100% 免费开源。',
    supportHeading: '保持免费与开源',
    freePledge: '100% 免费 · MIT 开源 · 无功能限制 · 仅接受自愿支持。Agent Continue 的全部功能无需付费、登录或订阅即可使用。',
    noDonationNote: '直接自愿赞助链接尚未配置。欢迎在 GitHub 点星、推荐给朋友，或按需访问下方官方商店。',
    donateBmc: 'Buy Me a Coffee',
    donatePaypal: 'PayPal',
    donateGithubSponsors: 'GitHub Sponsors',
    shopBadge: '官方商店 · 非赞助入口',
    shopTitle: 'Spartina Studio（官方商店）',
    shopBody: '由 Spartina Technology 提供的手机壳与壁纸零售商店。此链接为官方商店，并非直接赞助入口。',
    visitShop: '访问 Spartina Studio（官方商店）',
    orgLink: 'GitHub 组织主页',
    supportPageLink: '开发者与支持',
    backToApp: '返回 Agent Continue',
    independent: '这是独立的个人项目。大学邮箱不代表大学的认可或技术支持。所有外部链接仅在您点击时打开。',
    languageFailed: '未能保存语言偏好。',
  },
};

const $ = id => document.getElementById(id);
let languageSaveFailed = false;
let languageSaving = false;

function readVersionLabel() {
  try {
    const manifest = globalThis.chrome?.runtime?.getManifest?.();
    if (!manifest || typeof manifest.version !== 'string') return '';
    const version = manifest.version;
    const prefix = version + ' Windows device preview (';
    if (typeof manifest.version_name === 'string' && manifest.version_name.startsWith(prefix) &&
      /^[a-f0-9]{16}\)$/.test(manifest.version_name.slice(prefix.length))) {
      return manifest.version_name;
    }
    return 'v' + version;
  } catch {
    return '';
  }
}

function applyAppearance(theme, accent) {
  const root = document.documentElement;
  if (!root?.dataset) return;
  const resolvedTheme = theme === 'dark'
    ? 'dark'
    : theme === 'system' && globalThis.matchMedia?.('(prefers-color-scheme: dark)')?.matches
      ? 'dark'
      : 'light';
  root.dataset.theme = resolvedTheme;
  if (root.style) root.style.colorScheme = resolvedTheme;
  const validAccents = ['ikb', 'safety-orange', 'lemon-green', 'lemon'];
  root.dataset.accent = validAccents.includes(accent) ? accent : 'ikb';
}

function wireStaticLinks() {
  const linkTargets = [
    ['github-home-link', SPONSORSHIP_LINKS.repositoryUrl],
    ['release-notes-link', SPONSORSHIP_LINKS.releasesUrl],
    ['issues-link', SPONSORSHIP_LINKS.issuesUrl],
    ['official-shop-link', SPONSORSHIP_LINKS.officialShopUrl],
    ['organization-link', SPONSORSHIP_LINKS.organizationUrl],
  ];
  for (const [id, url] of linkTargets) {
    const el = $(id);
    if (el && typeof url === 'string') el.href = url;
  }
}

function renderDonationLinks(dict) {
  const container = $('donation-links');
  const note = $('no-donation-note');
  if (!container) return;
  const entries = getActiveDonationLinks();
  if (entries.length === 0) {
    container.replaceChildren();
    container.hidden = true;
    if (note) note.hidden = false;
    return;
  }
  const nodes = entries.map(entry => {
    const link = document.createElement('a');
    link.className = 'btn secondary';
    link.href = entry.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.dataset.donationId = entry.id;
    link.textContent = dict[entry.labelKey] || entry.label;
    return link;
  });
  container.replaceChildren(...nodes);
  container.hidden = false;
  if (note) note.hidden = true;
}

function render() {
  const language = getLanguage();
  const dict = copy[language] || copy.en;
  document.documentElement.lang = language === 'zh_CN' ? 'zh-CN' : 'en';
  document.title = dict.pageTitle;
  for (const node of document.querySelectorAll('[data-copy]')) {
    const key = node.dataset.copy;
    if (key && Object.hasOwn(dict, key)) node.textContent = dict[key];
  }
  renderDonationLinks(dict);
  const languageStatus = $('language-status');
  if (languageStatus) {
    languageStatus.textContent = languageSaveFailed ? dict.languageFailed : '';
    languageStatus.hidden = !languageSaveFailed;
  }
  const languageSelect = $('language');
  if (languageSelect) {
    languageSelect.value = language;
    languageSelect.disabled = languageSaving;
  }
}

wireStaticLinks();
const versionEl = $('version');
if (versionEl) versionEl.textContent = readVersionLabel();

globalThis.chrome?.storage?.onChanged?.addListener((changes, area) => {
  if (area !== 'local') return;
  if (Object.hasOwn(changes, 'uiTheme') || Object.hasOwn(changes, 'uiAccent')) {
    const root = document.documentElement;
    const curTheme = Object.hasOwn(changes, 'uiTheme') ? changes.uiTheme.newValue : root?.dataset?.theme;
    const curAccent = Object.hasOwn(changes, 'uiAccent') ? changes.uiAccent.newValue : root?.dataset?.accent;
    applyAppearance(curTheme, curAccent);
  }
});

$('language')?.addEventListener('change', async event => {
  if (languageSaving) return;
  languageSaving = true;
  const select = $('language');
  if (select) select.disabled = true;
  try {
    await setLanguage(event.target.value);
    languageSaveFailed = false;
  } catch {
    languageSaveFailed = true;
  } finally {
    languageSaving = false;
    render();
  }
});

subscribeLanguage(render);
try {
  const prefs = await globalThis.chrome?.storage?.local?.get?.(['uiTheme', 'uiAccent']);
  applyAppearance(prefs?.uiTheme, prefs?.uiAccent);
} catch { /* Optional appearance sync. */ }
await initializeLanguage();
render();
