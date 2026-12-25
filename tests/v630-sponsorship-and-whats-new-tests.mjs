import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { SPONSORSHIP_LINKS, getActiveDonationLinks } from '../sponsorship.js';
import { DEVELOPER_CONTACT } from '../support-info.js';

const execFileAsync = promisify(execFile);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readText = rel => fs.readFileSync(path.join(root, rel), 'utf8');

const CWS_PURE_BANNED_CODE_TOKENS = [
  'nativeMessaging',
  'connectNative',
  'sendNativeMessage',
  'install.ps1',
  'install-administrator.ps1',
  'devices.html',
  'setup.html',
];

const CWS_PURE_FORBIDDEN_LOOPBACK_RE = /https?:\/\/(?:127(?:\.\d{1,3}){3}(?!:391(?:4\d|50)(?:[^\d]|$))|localhost|\[::1\])/i;

test('sponsorship.js exports frozen verified URLs with zero fabricated donation handles', () => {
  assert.equal(Object.isFrozen(SPONSORSHIP_LINKS), true);
  assert.deepEqual(SPONSORSHIP_LINKS, {
    repositoryUrl: 'https://github.com/Spartina-Technology/agent-continue',
    releasesUrl: 'https://github.com/Spartina-Technology/agent-continue/releases/latest',
    issuesUrl: 'https://github.com/Spartina-Technology/agent-continue/issues/new/choose',
    organizationUrl: 'https://github.com/Spartina-Technology',
    officialShopUrl: 'https://studio.spartina.tech',
    buyMeACoffeeUrl: null,
    paypalDonateUrl: null,
    githubSponsorsUrl: null,
  });
  assert.deepEqual(getActiveDonationLinks(), []);
  assert.deepEqual(getActiveDonationLinks({
    buyMeACoffeeUrl: 'https://buymeacoffee.com/verified-example',
    paypalDonateUrl: 'http://insecure.example/paypal',
    githubSponsorsUrl: 'javascript:alert(1)',
  }).map(item => ({ id: item.id, url: item.url })), [
    { id: 'buy-me-a-coffee', url: 'https://buymeacoffee.com/verified-example' },
  ]);
  assert.deepEqual(getActiveDonationLinks({
    buyMeACoffeeUrl: '   ',
    paypalDonateUrl: 'https://paypal.me/verified example',
    githubSponsorsUrl: 'https://github.com/sponsors/verified-org',
  }).map(item => ({ id: item.id, url: item.url })), [
    { id: 'github-sponsors', url: 'https://github.com/sponsors/verified-org' },
  ]);
  assert.deepEqual(getActiveDonationLinks(null), []);
});

test('support-info.js remains untouched with the exact frozen 6-key DEVELOPER_CONTACT', () => {
  assert.equal(Object.isFrozen(DEVELOPER_CONTACT), true);
  assert.deepEqual(Object.keys(DEVELOPER_CONTACT).sort(), [
    'email',
    'emailUrl',
    'issues',
    'linkedin',
    'name',
    'repository',
  ]);
  assert.deepEqual(DEVELOPER_CONTACT, {
    name: 'Zhentong Ye',
    email: 'zhentongye2028@u.northwestern.edu',
    emailUrl: 'mailto:zhentongye2028@u.northwestern.edu',
    repository: 'https://github.com/Spartina-Technology/agent-continue',
    issues: 'https://github.com/Spartina-Technology/agent-continue/issues/new/choose',
    linkedin: 'https://www.linkedin.com/in/tony-zhentong-ye/',
  });
});

test('.github/FUNDING.yml lists only verified official shop and keeps donation handles commented', () => {
  const funding = readText('.github/FUNDING.yml');
  assert.match(funding, /^custom:\s*\['https:\/\/studio\.spartina\.tech'\]/m);
  assert.match(funding, /^#\s*github:/m);
  assert.match(funding, /^#\s*buy_me_a_coffee:/m);
  assert.match(funding, /^#\s*ko_fi:/m);
  assert.doesNotMatch(funding, /^(?:github|buy_me_a_coffee|ko_fi):/m);
});

test('scripts/package.py includes all 5 new v6.3.0 files in both CWS_PURE_RUNTIME_FILES and RUNTIME_FILES', () => {
  const source = readText('scripts/package.py');
  const cwsMatch = source.match(/CWS_PURE_RUNTIME_FILES\s*=\s*\(([\s\S]*?)\n\)/);
  const runtimeMatch = source.match(/^RUNTIME_FILES\s*=\s*\(([\s\S]*?)\n\)/m);
  assert.ok(cwsMatch, 'CWS_PURE_RUNTIME_FILES tuple missing');
  assert.ok(runtimeMatch, 'RUNTIME_FILES tuple missing');
  const required = ['task-pool.js', 'sponsorship.js', 'whats-new.html', 'whats-new.css', 'whats-new.js'];
  for (const name of required) {
    assert.ok(cwsMatch[1].includes(`"${name}"`), `Missing "${name}" in CWS_PURE_RUNTIME_FILES`);
    assert.ok(runtimeMatch[1].includes(`"${name}"`), `Missing "${name}" in RUNTIME_FILES`);
  }
});

test('sponsorship.js and whats-new.* satisfy CWS Pure compliance with zero banned tokens or external assets', () => {
  const files = ['sponsorship.js', 'whats-new.html', 'whats-new.css', 'whats-new.js'];
  for (const file of files) {
    const text = readText(file);
    for (const token of CWS_PURE_BANNED_CODE_TOKENS) {
      assert.equal(text.includes(token), false, `Banned CWS Pure token "${token}" found in ${file}`);
    }
    assert.equal(CWS_PURE_FORBIDDEN_LOOPBACK_RE.test(text), false, `Forbidden loopback URL found in ${file}`);
    assert.doesNotMatch(text, /\bfetch\s*\(|XMLHttpRequest|sendBeacon/i, `Unexpected network API in ${file}`);
  }
  const html = readText('whats-new.html');
  assert.doesNotMatch(html, /<form|<iframe|https?:\/\/[^"'\s]+\.(?:js|css|png|jpg|jpeg|webp|svg)/i);
  assert.match(html, /lang="en"/);
  assert.match(html, /href="https:\/\/github\.com\/Spartina-Technology\/agent-continue"/);
  assert.match(html, /href="https:\/\/studio\.spartina\.tech"/);
  assert.match(html, /Official Shop/i);
});

test('support.html and support.js link cleanly to whats-new.html and sponsorship.js without breaking support contracts', () => {
  const html = readText('support.html');
  const js = readText('support.js');
  assert.match(html, /id="whats-new-link"[^>]*href="whats-new\.html"/);
  assert.match(html, /id="official-shop-link"[^>]*href="https:\/\/studio\.spartina\.tech"/);
  assert.match(html, /100% free/);
  assert.match(js, /import\s*\{\s*SPONSORSHIP_LINKS(?:\s*,\s*getActiveDonationLinks)?\s*\}\s*from\s*'\.\/sponsorship\.js'/);
  assert.doesNotMatch(js, /\bfetch\s*\(|XMLHttpRequest|sendBeacon|sendNativeMessage|requestKeepAwake|\.tabs\.|clipboard/);
});

test('Google Gemini MCP approval honesty notes exist in docs/ASSISTANTS.md, connect.html, and connect.js with balanced @cws-device markers', () => {
  const docs = readText('docs/ASSISTANTS.md');
  assert.match(docs, /### Google Gemini Custom MCP Approval Behavior/);
  assert.match(docs, /Don't allow/);
  assert.match(docs, /Allow once/);
  assert.match(docs, /Always allow/);
  assert.match(docs, /persistence issue/i);
  assert.match(docs, /annotations\.readOnlyHint:\s*true/);
  assert.match(docs, /Gemini Enterprise/);
  assert.match(docs, /Gemini CLI/);

  const connectHtml = readText('connect.html');
  assert.match(connectHtml, /id="gemChk5"/);
  assert.match(connectHtml, /Don't allow/);
  assert.match(connectHtml, /Allow once/);
  assert.match(connectHtml, /Always allow/);
  assert.match(connectHtml, /readOnlyHint:\s*true/);
  assert.equal(/[\u4e00-\u9fff]/.test(connectHtml.replace(/简体中文/g, '')), false, 'Unexpected CJK in English connect.html');

  const connectJs = readText('connect.js');
  const starts = (connectJs.match(/\/\*\s*@cws-device-start\s*\*\//g) || []).length;
  const ends = (connectJs.match(/\/\*\s*@cws-device-end\s*\*\//g) || []).length;
  assert.ok(starts >= 1 && starts === ends, `Unbalanced @cws-device markers in connect.js: ${starts} vs ${ends}`);
  assert.match(connectJs, /'gemChk4',\s*'gemChk5',\s*'cldChk1'/);
  assert.equal((connectJs.match(/^\s*gemChk5:/gm) || []).length, 2, 'Expected gemChk5 in both zh_CN and en locale tables');
});

function startFixtureServer(initialPrefs = {}) {
  const assets = new Set(['whats-new.html', 'whats-new.css', 'whats-new.js', 'sponsorship.js', 'i18n.js', 'i18n-runtime.js', 'config.js', 'telemetry-store.js', 'support.html', 'support.css', 'support.js', 'support-info.js', 'activity-export.js', 'delivery-diagnostics.js', 'native-bridge-diagnostics.js']);
  const mime = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
  const fixtureScript = `
    (() => {
      const store = ${JSON.stringify(initialPrefs)};
      const listeners = [];
      globalThis.chrome = {
        runtime: {
          getManifest: () => ({ version: '6.3.0', name: 'Agent Continue' }),
          getURL: p => location.origin + '/' + p,
          sendMessage: async () => ({ ok: true }),
          getPlatformInfo: async () => ({ os: 'win32' }),
        },
        storage: {
          local: {
            get: async keys => {
              const list = Array.isArray(keys) ? keys : (typeof keys === 'string' ? [keys] : Object.keys(store));
              return Object.fromEntries(list.filter(k => Object.hasOwn(store, k)).map(k => [k, store[k]]));
            },
            set: async values => {
              const changes = {};
              for (const [k, v] of Object.entries(values)) {
                changes[k] = { oldValue: store[k], newValue: v };
                store[k] = v;
              }
              for (const fn of listeners) fn(changes, 'local');
            },
          },
          session: { get: async () => ({}) },
          onChanged: { addListener: fn => listeners.push(fn) },
        },
      };
    })();
  `;
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (pathname === '/fixture.js') {
      res.writeHead(200, { 'content-type': mime['.js'] });
      res.end(fixtureScript);
      return;
    }
    if (pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    const name = pathname.slice(1) || 'whats-new.html';
    if (!assets.has(name)) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    let body = fs.readFileSync(path.join(root, name));
    if (name.endsWith('.html')) {
      body = Buffer.from(body.toString('utf8').replace('<head>', '<head><script src="/fixture.js"></script>'), 'utf8');
    }
    res.writeHead(200, { 'content-type': mime[path.extname(name)] || 'application/octet-stream' });
    res.end(body);
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` });
  }));
}

test('whats-new.html renders cleanly across EN/zh_CN, Clear Paper/Night Ink, and 1280x820 / 380x700 viewports', async t => {
  const { server, baseUrl } = await startFixtureServer({ uiLanguage: 'en', uiTheme: 'light', uiAccent: 'ikb' });
  const captureDir = process.env.AC_CAPTURE_SCREENSHOTS_DIR || '';
  if (captureDir) fs.mkdirSync(captureDir, { recursive: true });
  let browser = null;
  let playwrightMod = null;
  try {
    playwrightMod = await import('playwright');
  } catch (err) {
    if (err?.code !== 'ERR_MODULE_NOT_FOUND') throw err;
  }
  try {
    if (!playwrightMod) {
      const pyScript = `
import json, os, sys
from playwright.sync_api import sync_playwright
base_url, capture_dir = sys.argv[1], sys.argv[2]
errors = []
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1280, "height": 820})
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
    page.goto(f"{base_url}/whats-new.html", wait_until="networkidle")
    page.wait_for_selector("#version")
    en_audit = page.evaluate("""() => {
      const cleaned = (document.body.innerText || '').replace(/\\u7b80\\u4f53\\u4e2d\\u6587/g, '');
      const linkInfo = id => {
        const el = document.getElementById(id);
        return el ? { href: el.href, target: el.target, rel: el.rel, text: el.textContent.trim() } : null;
      };
      return {
        lang: document.documentElement.lang,
        theme: document.documentElement.dataset.theme,
        version: document.getElementById('version')?.textContent?.trim(),
        hasCjk: /[\\u4e00-\\u9fff]/.test(cleaned),
        overflowX: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
        donationHidden: Boolean(document.getElementById('donation-links')?.hidden),
        donationCount: document.getElementById('donation-links')?.children.length || 0,
        noDonationVisible: !document.getElementById('no-donation-note')?.hidden,
        github: linkInfo('github-home-link'),
        releases: linkInfo('release-notes-link'),
        shop: linkInfo('official-shop-link'),
        pledge: document.getElementById('free-pledge')?.textContent?.trim() || '',
      };
    }""")
    if capture_dir:
        page.screenshot(path=os.path.join(capture_dir, "whats-new-en-light-1280x820.png"), full_page=True)
    page.evaluate("async () => { await globalThis.chrome.storage.local.set({ uiTheme: 'dark', uiAccent: 'safety-orange' }); }")
    page.wait_for_timeout(80)
    dark_audit = page.evaluate("""() => ({
      theme: document.documentElement.dataset.theme,
      accent: document.documentElement.dataset.accent,
      overflowX: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
    })""")
    if capture_dir:
        page.screenshot(path=os.path.join(capture_dir, "whats-new-en-dark-1280x820.png"), full_page=True)
    page.evaluate("async () => { await globalThis.chrome.storage.local.set({ uiTheme: 'light', uiAccent: 'ikb' }); }")
    page.set_viewport_size({"width": 380, "height": 700})
    page.wait_for_timeout(100)
    narrow_overflow = page.evaluate("() => Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth)")
    if capture_dir:
        page.screenshot(path=os.path.join(capture_dir, "whats-new-en-narrow-380x700.png"), full_page=True)
    page.set_viewport_size({"width": 1280, "height": 820})
    page.select_option("#language", "zh_CN")
    page.wait_for_timeout(80)
    zh_audit = page.evaluate("""() => ({
      lang: document.documentElement.lang,
      title: document.getElementById('whats-new-title')?.textContent?.trim(),
      openGithub: document.getElementById('github-home-link')?.textContent?.trim(),
      shopBadge: document.querySelector('.shop-badge')?.textContent?.trim(),
      overflowX: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
    })""")
    page.goto(f"{base_url}/support.html", wait_until="networkidle")
    page.wait_for_selector("#whats-new-link")
    support_audit = page.evaluate("""() => ({
      whatsNewHref: document.getElementById('whats-new-link')?.getAttribute('href'),
      shopHref: document.getElementById('official-shop-link')?.href,
    })""")
    browser.close()
print(json.dumps({"enAudit": en_audit, "darkAudit": dark_audit, "narrowOverflow": narrow_overflow, "zhAudit": zh_audit, "supportAudit": support_audit, "errors": errors}))
`;
      const pythonBin = process.platform === 'win32' ? 'python' : 'python3';
      const { stdout: raw } = await execFileAsync(pythonBin, ['-c', pyScript, baseUrl, captureDir], { encoding: 'utf8', timeout: 60000 });
      const { enAudit, darkAudit, narrowOverflow, zhAudit, supportAudit, errors } = JSON.parse(raw.trim());
      assert.equal(enAudit.lang, 'en');
      assert.equal(enAudit.theme, 'light');
      assert.equal(enAudit.version, 'v6.3.0');
      assert.equal(enAudit.hasCjk, false, 'Untranslated CJK text leaked into English whats-new.html');
      assert.equal(enAudit.overflowX, 0, `Horizontal overflow at 1280x820 EN light: ${enAudit.overflowX}px`);
      assert.equal(enAudit.donationHidden, true);
      assert.equal(enAudit.donationCount, 0);
      assert.equal(enAudit.noDonationVisible, true);
      assert.equal(enAudit.github.href, SPONSORSHIP_LINKS.repositoryUrl);
      assert.equal(enAudit.github.target, '_blank');
      assert.equal(enAudit.github.rel, 'noopener noreferrer');
      assert.equal(enAudit.github.text, 'Open GitHub Homepage');
      assert.equal(enAudit.releases.href, SPONSORSHIP_LINKS.releasesUrl);
      assert.equal(enAudit.shop.href, `${SPONSORSHIP_LINKS.officialShopUrl}/`);
      assert.match(enAudit.shop.text, /Official Shop/i);
      assert.match(enAudit.pledge, /100% free/i);
      assert.match(enAudit.pledge, /MIT/i);
      assert.match(enAudit.pledge, /voluntary support only/i);
      assert.equal(darkAudit.theme, 'dark');
      assert.equal(darkAudit.accent, 'safety-orange');
      assert.equal(darkAudit.overflowX, 0);
      assert.equal(narrowOverflow, 0, `Horizontal overflow at 380x700 EN light: ${narrowOverflow}px`);
      assert.equal(zhAudit.lang, 'zh-CN');
      assert.match(zhAudit.title, /更新内容/);
      assert.equal(zhAudit.openGithub, '打开 GitHub 主页');
      assert.match(zhAudit.shopBadge, /非赞助入口/);
      assert.equal(zhAudit.overflowX, 0);
      assert.equal(supportAudit.whatsNewHref, 'whats-new.html');
      assert.equal(supportAudit.shopHref, `${SPONSORSHIP_LINKS.officialShopUrl}/`);
      assert.deepEqual(errors, [], `Console/page errors: ${errors.join('; ')}`);
      t.diagnostic('Ran browser audit via Python Playwright fallback (Node playwright package absent).');
      return;
    }
    const { chromium } = playwrightMod;
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });

    await page.goto(`${baseUrl}/whats-new.html`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#version');

    const enAudit = await page.evaluate(() => {
      const cleaned = (document.body.innerText || '').replace(/简体中文/g, '');
      const linkInfo = id => {
        const el = document.getElementById(id);
        return el ? { href: el.href, target: el.target, rel: el.rel, text: el.textContent.trim() } : null;
      };
      return {
        lang: document.documentElement.lang,
        theme: document.documentElement.dataset.theme,
        version: document.getElementById('version')?.textContent?.trim(),
        hasCjk: /[\u4e00-\u9fff]/.test(cleaned),
        overflowX: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
        donationHidden: Boolean(document.getElementById('donation-links')?.hidden),
        donationCount: document.getElementById('donation-links')?.children.length || 0,
        noDonationVisible: !document.getElementById('no-donation-note')?.hidden,
        github: linkInfo('github-home-link'),
        releases: linkInfo('release-notes-link'),
        shop: linkInfo('official-shop-link'),
        pledge: document.getElementById('free-pledge')?.textContent?.trim() || '',
      };
    });
    assert.equal(enAudit.lang, 'en');
    assert.equal(enAudit.theme, 'light');
    assert.equal(enAudit.version, 'v6.3.0');
    assert.equal(enAudit.hasCjk, false, 'Untranslated CJK text leaked into English whats-new.html');
    assert.equal(enAudit.overflowX, 0, `Horizontal overflow at 1280x820 EN light: ${enAudit.overflowX}px`);
    assert.equal(enAudit.donationHidden, true);
    assert.equal(enAudit.donationCount, 0);
    assert.equal(enAudit.noDonationVisible, true);
    assert.equal(enAudit.github.href, SPONSORSHIP_LINKS.repositoryUrl);
    assert.equal(enAudit.github.target, '_blank');
    assert.equal(enAudit.github.rel, 'noopener noreferrer');
    assert.equal(enAudit.github.text, 'Open GitHub Homepage');
    assert.equal(enAudit.releases.href, SPONSORSHIP_LINKS.releasesUrl);
    assert.equal(enAudit.shop.href, `${SPONSORSHIP_LINKS.officialShopUrl}/`);
    assert.match(enAudit.shop.text, /Official Shop/i);
    assert.match(enAudit.pledge, /100% free/i);
    assert.match(enAudit.pledge, /MIT/i);
    assert.match(enAudit.pledge, /voluntary support only/i);

    if (captureDir) {
      await page.screenshot({ path: path.join(captureDir, 'whats-new-en-light-1280x820.png'), fullPage: true });
    }

    // Night Ink dark theme live sync via chrome.storage.local.set
    await page.evaluate(async () => {
      await globalThis.chrome.storage.local.set({ uiTheme: 'dark', uiAccent: 'safety-orange' });
    });
    await page.waitForTimeout(80);
    const darkAudit = await page.evaluate(() => ({
      theme: document.documentElement.dataset.theme,
      accent: document.documentElement.dataset.accent,
      overflowX: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
    }));
    assert.equal(darkAudit.theme, 'dark');
    assert.equal(darkAudit.accent, 'safety-orange');
    assert.equal(darkAudit.overflowX, 0);
    if (captureDir) {
      await page.screenshot({ path: path.join(captureDir, 'whats-new-en-dark-1280x820.png'), fullPage: true });
    }

    // Switch back to Clear Paper IKB and test narrow 380x700 viewport
    await page.evaluate(async () => {
      await globalThis.chrome.storage.local.set({ uiTheme: 'light', uiAccent: 'ikb' });
    });
    await page.setViewportSize({ width: 380, height: 700 });
    await page.waitForTimeout(100);
    const narrowOverflow = await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth));
    assert.equal(narrowOverflow, 0, `Horizontal overflow at 380x700 EN light: ${narrowOverflow}px`);
    if (captureDir) {
      await page.screenshot({ path: path.join(captureDir, 'whats-new-en-narrow-380x700.png'), fullPage: true });
    }

    // Test zh_CN switching via language selector
    await page.setViewportSize({ width: 1280, height: 820 });
    await page.selectOption('#language', 'zh_CN');
    await page.waitForTimeout(80);
    const zhAudit = await page.evaluate(() => ({
      lang: document.documentElement.lang,
      title: document.getElementById('whats-new-title')?.textContent?.trim(),
      openGithub: document.getElementById('github-home-link')?.textContent?.trim(),
      shopBadge: document.querySelector('.shop-badge')?.textContent?.trim(),
      overflowX: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
    }));
    assert.equal(zhAudit.lang, 'zh-CN');
    assert.match(zhAudit.title, /更新内容/);
    assert.equal(zhAudit.openGithub, '打开 GitHub 主页');
    assert.match(zhAudit.shopBadge, /非赞助入口/);
    assert.equal(zhAudit.overflowX, 0);

    // Also ensure support.html loads cleanly with sponsorship.js wired
    await page.goto(`${baseUrl}/support.html`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#whats-new-link');
    const supportAudit = await page.evaluate(() => ({
      whatsNewHref: document.getElementById('whats-new-link')?.getAttribute('href'),
      shopHref: document.getElementById('official-shop-link')?.href,
    }));
    assert.equal(supportAudit.whatsNewHref, 'whats-new.html');
    assert.equal(supportAudit.shopHref, `${SPONSORSHIP_LINKS.officialShopUrl}/`);

    assert.deepEqual(errors, [], `Console/page errors: ${errors.join('; ')}`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.closeAllConnections?.();
    server.close();
  }
});
