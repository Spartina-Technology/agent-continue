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
    highlightsHeading: 'v6.4.0 release highlights',
    hlParallelTitle: 'Bounded Receipt Timeouts',
    hlParallelBody: 'Added bounded idle (90s) and hard (180s) receipt confirmation limits so a stalled tab settles cleanly as receipt-timeout instead of hanging indefinitely, letting queue-loop advance safely.',
    hlPreflightTitle: '3x-7x Faster Dot Delivery & Safe Fallback',
    hlPreflightBody: 'Empty Dot composers start pre-html writes at 8,000 chars (cutting 28 KB prompts from ~29 writes to 3), resolve single descendant ProseMirror views safely, add hidden slow-write bailouts, and back off cleanly on chunk errors without wiping drafts.',
    hlGeminiTitle: 'Unbound-Tab Hygiene & Heavy-Page Throttling',
    hlGeminiBody: "Stopped unbound-tab retries from evicting real delivery logs, added exponential backoff when tabs close, raised heavy-page scan caps (30s/60s), and recovered diagnostics health after clean writes.",
    hlSupportTitle: 'Smarter Safety Holds & Zero Paywalls',
    hlSupportBody: 'Stopped code/quote prose mentioning OAuth or login from triggering false human-only holds while keeping real login, CAPTCHA, 2FA, payment, and legal gates strictly enforced. Always 100% free and MIT open source.',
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
    highlightsHeading: 'v6.4.0 更新亮点',
    hlParallelTitle: '有界回执超时保护',
    hlParallelBody: '为回执确认增加空闲 90 秒 / 硬上限 180 秒的超时上限，卡住的标签页会以 receipt-timeout 安全结束并继续推进队列，避免长期挂起。',
    hlPreflightTitle: 'Dot 更快写入与无损回退',
    hlPreflightBody: '空输入框 pre-html 初始分块提升至 8,000 字符（28 KB 提示词从约 29 次写入降至 3 次），安全支持子级 ProseMirror 视图识别、后台慢写早停与不清空草稿的回退机制。',
    hlGeminiTitle: '未绑定标签页降噪与长对话降载',
    hlGeminiBody: '停止将未绑定标签页重试写入空诊断记录以免冲掉真实发送日志，补充标签页关闭后的指数退避、长对话 30s/60s 扫描上限以及洁净写入后的诊断健康度自动恢复。',
    hlSupportTitle: '减少误拦截并保持永久免费',
    hlSupportBody: '排除代码块/引用及普通技术讨论中提及 OAuth/登录造成的误拦截，同时严格保留真实登录、验证码、2FA、付款及法务安全门禁。100% 免费开源。',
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
