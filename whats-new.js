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
    highlightsHeading: 'v6.8.3 release highlights',
    hlParallelTitle: 'Gemini Probe Batching & Clear Tab Labels',
    hlParallelBody: 'Enables fail-closed probe-based pre-html batching for Gemini Quill editors (with sync + 50 ms async fallback to insertText) and labels generic Gemini tabs clearly as Gemini Agent, Gemini Gem, or Gemini Chat.',
    hlPreflightTitle: 'Live Gemini Vega DOM & Auto-Approval Parity',
    hlPreflightBody: 'Hardens live Gemini Agent vega-turn-list (aria-live="polite" safe), locale-independent Send button matching, Grammarly-safe empty composer detection, onboarding guidance, and Gemini/Claude MCP Run tool & Approve auto-approval.',
    hlGeminiTitle: 'Built-In Auto-Healing SSH Tunnel Supervisor',
    hlGeminiBody: 'Configured sshTunnels in local upstream-mcps.json now auto-start hidden inside Bridge, adopt open ports without conflicts, auto-reconnect with exponential backoff, and reset upstream breakers automatically.',
    hlSupportTitle: 'Grok Remote MCP OAuth & Seamless Updates',
    hlSupportBody: 'Adds .grok.com and .x.ai to the OAuth 2.1 redirect allowlist for Grok Custom Remote MCP connectors over Cloudflare Relay, with seamless v6.8.1 to v6.8.2 auto-updates. Always 100% free and MIT open source.',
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
    highlightsHeading: 'v6.8.3 更新亮点',
    hlParallelTitle: 'Gemini 探测式批量输入与会话标签消歧',
    hlParallelBody: '为 Gemini Quill 编辑器开放 fail-closed 探测式 pre-html 批量注入（同步 + 50 ms 异步校验，不匹配即回退 insertText），并将通用 Gemini 标签清晰显示为 Gemini Agent、Gemini Gem 或 Gemini Chat。',
    hlPreflightTitle: '实机 Gemini Vega DOM 与全自动审批对齐',
    hlPreflightBody: '加固真实 Gemini Agent 的 vega-turn-list（兼容 aria-live="polite"）、跨语言发送按钮、Grammarly 共存空输入框消歧、首次启用提示，以及 Gemini 与 Claude 的 MCP Run tool / Approve 自动确认。',
    hlGeminiTitle: '内置全自动自愈 SSH 隧道守护器',
    hlGeminiBody: '本机 upstream-mcps.json 配置 sshTunnels 后将随 Bridge 自动隐藏启动、无冲突接管已有端口、指数退避自动重连并在恢复瞬间重置上游熔断器。',
    hlSupportTitle: 'Grok 远程 MCP OAuth 与无缝自动更新',
    hlSupportBody: 'OAuth 2.1 白名单新增 .grok.com 与 .x.ai，适配 Grok Custom Remote MCP 经 Cloudflare 中继接入，支持 v6.8.1 到 v6.8.2 无缝自动更新。永久 100% 免费 MIT 开源。',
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
