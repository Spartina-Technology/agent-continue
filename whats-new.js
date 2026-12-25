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
    highlightsHeading: 'v6.5.0 release highlights',
    hlParallelTitle: 'Active-Only Keep-Warm & Opt-In Idle Reload',
    hlParallelBody: 'Releases the keep-warm WebLock and autoDiscardable lock after 120s idle so Chromium Memory Saver and Edge Sleeping Tabs can reclaim multi-GB idle SPA heaps. Optional safe idle reload (off by default) checks drafts, streaming, modals, and cooldowns first.',
    hlPreflightTitle: 'Schema 8 Full Telemetry (< 1.5 MB)',
    hlPreflightBody: 'Expanded ring buffers (500 logs / 60 deliveries / 300 incidents / 60 incident deliveries) plus bounded time-series memory, DOM, SW, storage, and executeScript telemetry with automatic quota shedding and zero analytics upload.',
    hlGeminiTitle: 'Memory Health Card & Zero-Churn Perf Sampling',
    hlGeminiBody: 'Added a Memory & Storage Health card with per-slot heap/DOM diagnostics and Bridge RSS/OS free RAM in the Logs tab, stopped PAGE_PERF_SAMPLE from rewriting full prompts, and cut WAIT_RUN overhead with a fast permit cache.',
    hlSupportTitle: 'Faster Dot Writes & Cleaner Diagnostics',
    hlSupportBody: 'Added a gated 32,000-char pre-html tier, Dot unsupported-view doc caching, precise wait-timeout diagnostic codes, incident-log noise filtering, and leak-hygiene fixes. Always 100% free and MIT open source.',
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
    highlightsHeading: 'v6.5.0 更新亮点',
    hlParallelTitle: '空闲释放保活与可选安全重载',
    hlParallelBody: '默认改为 active-only 保活策略，空闲 120 秒后释放保活锁并恢复 autoDiscardable，让 Chromium / Edge 能回收多 GB 的空闲 SPA 堆内存；可选高内存空闲自动重载（默认关闭）会先严格确认无草稿、无生成中、无弹窗与冷却时间。',
    hlPreflightTitle: 'Schema 8 全量遥测（< 1.5 MB 有界）',
    hlPreflightBody: '日志上限扩展为 500 日志 / 60 发送明细 / 300 异常日志 / 60 异常明细，并新增压缩时间序列内存、DOM、SW、存储与 executeScript 遥测、自动配额裁剪与零上传隐私保障。',
    hlGeminiTitle: '内存健康面板与零重写采样',
    hlGeminiBody: '在日志页新增内存与存储健康卡片（各槽位堆/DOM、存储进度条、Bridge RSS 与系统可用内存及内存策略开关），彻底消除 PAGE_PERF_SAMPLE 全量任务重写并用许可缓存大幅降低 WAIT_RUN 开销。',
    hlSupportTitle: '更快 Dot 写入与更干净的诊断',
    hlSupportBody: '新增受控 32,000 字符 pre-html 分块档位、Dot 无编辑器视图文档级缓存、精准 wait 超时诊断码、异常日志降噪与多处泄漏清理。永久 100% 免费开源。',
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
