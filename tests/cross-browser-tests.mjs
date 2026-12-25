import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.dirname(here);
const root = path.resolve(process.env.EXTENSION_ROOT || repoRoot);
const { DEFAULT_CONFIG } = await import(pathToFileURL(path.join(root, 'config.js')).href);
const playwright = process.env.PLAYWRIGHT_MODULE_PATH
  ? await import(pathToFileURL(path.resolve(process.env.PLAYWRIGHT_MODULE_PATH)).href)
  : await import('playwright');

const resources = new Set([
  'popup.html', 'popup.css', 'popup.js', 'config.js', 'file-import.js', 'bridge-origin.mjs',
  'static-locale.js', 'i18n.js', 'i18n-html.js', 'i18n-popup.js', 'i18n-runtime.js',
  'telemetry-store.js', 'activity-export.js', 'delivery-diagnostics.js', 'native-bridge-diagnostics.js',
  'popup-device-status.js',
]);

async function connectMarionette(port) {
  const deadline = Date.now() + 10000;
  let sock;
  while (Date.now() < deadline) {
    try {
      sock = await new Promise((resolve, reject) => {
        const client = net.connect(port, '127.0.0.1');
        client.once('connect', () => resolve(client));
        client.once('error', reject);
      });
      break;
    } catch {
      await new Promise(resolve => setTimeout(resolve, 150));
    }
  }
  if (!sock) throw new Error(`Marionette socket did not listen on port ${port}`);
  let raw = Buffer.alloc(0);
  const waiters = [];
  let helloDone = false;
  let resolveHello;
  const hello = new Promise(resolve => { resolveHello = resolve; });
  sock.on('data', chunk => {
    raw = Buffer.concat([raw, chunk]);
    while (true) {
      const colon = raw.indexOf(0x3a);
      if (colon === -1) break;
      const len = Number(raw.subarray(0, colon).toString('ascii'));
      if (raw.length < colon + 1 + len) break;
      const message = JSON.parse(raw.subarray(colon + 1, colon + 1 + len).toString('utf8'));
      raw = raw.subarray(colon + 1 + len);
      if (!helloDone) {
        helloDone = true;
        resolveHello(message);
      } else {
        const waiter = waiters.shift();
        if (waiter) waiter(message);
      }
    }
  });
  await hello;
  let nextId = 1;
  const send = (command, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    const payload = JSON.stringify([0, id, command, params]);
    const timeout = setTimeout(() => reject(new Error(`Marionette timeout: ${command}`)), 8000);
    waiters.push(msg => {
      clearTimeout(timeout);
      resolve(msg);
    });
    sock.write(`${Buffer.byteLength(payload, 'utf8')}:${payload}`);
  });
  return { sock, send };
}

test('popup.js recovers cleanly when Firefox throws synchronously on unsupported power permission', async () => {
  const browser = await playwright.chromium.launch({
    headless: true,
    executablePath: process.env.TEST_CHROMIUM_PATH || undefined,
    args: ['--no-sandbox'],
  });
  try {
    const context = await browser.newContext({ viewport: { width: 800, height: 800 } });
    await context.route('**/*', async route => {
      const name = new URL(route.request().url()).pathname.slice(1);
      if (!resources.has(name)) return route.abort();
      const contentType = name.endsWith('.html') ? 'text/html' : name.endsWith('.css') ? 'text/css' : 'application/javascript';
      return route.fulfill({ status: 200, contentType, body: await fs.readFile(path.join(root, name)) });
    });
    const configWithPower = { ...structuredClone(DEFAULT_CONFIG), prompt: 'Continue Firefox test', keepAwake: true, intervalMinutes: 5 };
    await context.addInitScript(({ initialConfig }) => {
      const mock = {
        config: structuredClone(initialConfig),
        requests: [],
        draftGeneration: crypto.randomUUID(),
        draftRevision: 0,
        tab: { id: 7, title: 'Your dot', url: 'https://chatgpt.com/dots/home' },
      };
      globalThis.__ffUiMock = mock;
      globalThis.chrome = {
        runtime: {
          id: 'firefox-mock-ext',
          getURL: resource => 'https://ui-fixture.invalid/' + resource,
          async sendMessage(message) {
            mock.requests.push(structuredClone(message));
            if (message.type === 'GET_STATE') {
              return {
                ok: true,
                configAvailable: true,
                config: structuredClone(mock.config),
                draftGeneration: mock.draftGeneration,
                draftRevision: mock.draftRevision,
                job: null,
                logs: [],
                deliveryDiagnostics: [],
                availableTargets: [structuredClone(mock.tab)],
              };
            }
            if (message.type === 'PREPARE_START') return { ok: true, startToken: 'tok-ff-1' };
            if (message.type === 'SAVE_DRAFT') {
              mock.config = structuredClone(message.config);
              mock.draftRevision++;
              return { ok: true, draftGeneration: mock.draftGeneration, draftRevision: mock.draftRevision };
            }
            if (message.type === 'START') {
              return {
                ok: true,
                job: { ...structuredClone(message.config), id: 'job-1', enabled: true, tabId: mock.tab.id, url: mock.tab.url, title: mock.tab.title, sentCount: 0 },
              };
            }
            return { ok: true };
          },
          onMessage: { addListener() {} },
        },
        storage: {
          local: { async get() { return {}; }, async set() {} },
          session: { async get() { return {}; } },
          onChanged: { addListener() {} },
        },
        tabs: {
          async query() { return [structuredClone(mock.tab)]; },
          async get(id) { if (id !== mock.tab.id) throw new Error('missing'); return structuredClone(mock.tab); },
          onCreated: { addListener() {} },
          onUpdated: { addListener() {} },
          onRemoved: { addListener() {} },
          onReplaced: { addListener() {} },
        },
        permissions: {
          contains(query) {
            if (query?.permissions?.includes('power')) {
              throw new TypeError('Type error for parameter permissions: Value "power" is unsupported in Firefox');
            }
            return Promise.resolve(false);
          },
          request(query) {
            if (query?.permissions?.includes('power')) {
              throw new TypeError('Type error for parameter permissions: Value "power" is unsupported in Firefox');
            }
            return Promise.resolve(false);
          },
        },
      };
    }, { initialConfig: configWithPower });

    const page = await context.newPage();
    await page.goto('https://ui-fixture.invalid/popup.html');
    await page.waitForFunction(() => document.querySelector('#interval')?.value === '5' && !document.querySelector('#start').disabled);
    assert.equal(await page.locator('#keepAwake').isChecked(), true);
    await page.locator('#start').click();
    await page.waitForFunction(() => globalThis.__ffUiMock.requests.some(item => item.type === 'START'));
    const startReq = await page.evaluate(() => globalThis.__ffUiMock.requests.find(item => item.type === 'START'));
    assert.equal(startReq.config.keepAwake, false);
    assert.equal(await page.locator('#keepAwake').isChecked(), false);
  } finally {
    await browser.close();
  }
});

test('packaged --firefox MV3 build installs cleanly into Firefox when available', async t => {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ac-ff-pkg-'));
  try {
    const py = process.platform === 'win32' ? 'python' : 'python3';
    const { stdout } = await execFileAsync(py, [path.join(repoRoot, 'scripts/package.py'), '--firefox', '--output-dir', workDir], { cwd: repoRoot });
    const zipPath = stdout.trim();
    assert.match(path.basename(zipPath), /^agent-continue-\d+\.\d+\.\d+-firefox\.zip$/);

    const extractDir = path.join(workDir, 'unpacked');
    await fs.mkdir(extractDir, { recursive: true });
    if (process.platform === 'win32') {
      await execFileAsync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
        `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`]);
    } else {
      await execFileAsync('unzip', ['-q', zipPath, '-d', extractDir]);
    }
    const manifest = JSON.parse(await fs.readFile(path.join(extractDir, 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.background, { scripts: ['background.js'], type: 'module' });
    assert.equal(manifest.key, undefined);
    assert.equal(manifest.minimum_chrome_version, undefined);
    assert.ok(!manifest.optional_permissions?.includes('power'));

    const candidates = [
      process.env.FIREFOX_PATH,
      'C:\\Program Files\\Mozilla Firefox\\firefox.exe',
      'C:\\Program Files (x86)\\Mozilla Firefox\\firefox.exe',
    ].filter(Boolean);
    let firefoxExe = null;
    for (const candidate of candidates) {
      try { await fs.access(candidate); firefoxExe = candidate; break; } catch {}
    }
    if (!firefoxExe) {
      t.skip('Firefox binary not installed on host; verified --firefox manifest & archive offline.');
      return;
    }

    const prof = await fs.mkdtemp(path.join(os.tmpdir(), 'ac-ff-prof-'));
    const port = 29400 + Math.floor(Math.random() * 500);
    await fs.writeFile(path.join(prof, 'user.js'), [
      `user_pref("marionette.port", ${port});`,
      'user_pref("browser.shell.checkDefaultBrowser", false);',
      'user_pref("xpinstall.signatures.required", false);',
    ].join('\n') + '\n');
    const child = spawn(firefoxExe, ['--headless', '--no-remote', '--profile', prof, '--marionette'], {
      stdio: 'ignore',
      env: { ...process.env, MOZ_NO_REMOTE: '1' },
    });
    let conn;
    try {
      conn = await connectMarionette(port);
      await conn.send('WebDriver:NewSession', { capabilities: {} });
      const installed = await conn.send('Addon:Install', { path: extractDir, temporary: true });
      assert.equal(installed[2], null, 'Firefox must accept the packaged extension without manifest errors');
      assert.equal(installed[3]?.value, manifest.browser_specific_settings.gecko.id);
    } finally {
      await conn?.send('Marionette:Quit').catch(() => {});
      conn?.sock?.destroy();
      child.kill();
      await new Promise(resolve => setTimeout(resolve, 300));
      await fs.rm(prof, { recursive: true, force: true }).catch(() => {});
    }
  } finally {
    await fs.rm(workDir, { recursive: true, force: true });
  }
});