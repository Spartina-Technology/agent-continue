import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pythonCmd = process.platform === 'win32' ? 'python' : 'python3';

test('Chrome Web Store Pure build (--cws-pure) passes compliance invariants and runs cleanly in Chromium MV3', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-cws-pure-test-'));
  const unpacked = path.join(scratch, 'ext');
  const userDataDir = path.join(scratch, 'profile');
  fs.mkdirSync(unpacked, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });

  let context = null;
  try {
    const out = execFileSync(pythonCmd, [path.join(root, 'scripts', 'package.py'), '--cws-pure', '--output-dir', scratch], {
      cwd: root,
      encoding: 'utf8',
    }).trim();
    const zipPath = out.split(/\r?\n/).pop().trim();
    assert.ok(zipPath.endsWith('-cws-store.zip') && fs.existsSync(zipPath), `Expected CWS Pure ZIP: ${zipPath}`);

    execFileSync(pythonCmd, ['-m', 'zipfile', '-e', zipPath, unpacked], { cwd: root });
    const manifest = JSON.parse(fs.readFileSync(path.join(unpacked, 'manifest.json'), 'utf8'));
    assert.equal(manifest.key, undefined);
    assert.deepEqual(manifest.optional_host_permissions, [
      ...Array.from({ length: 11 }, (_, idx) => `http://127.0.0.1:${39140 + idx}/*`),
      'https://gemini.google.com/*',
      'https://claude.ai/*',
    ]);
    assert.deepEqual(manifest.optional_permissions, ['power']);
    assert.deepEqual(manifest.host_permissions, ['https://chatgpt.com/*']);
    const expectedLoopbackCsp = Array.from({ length: 11 }, (_, idx) => `http://127.0.0.1:${39140 + idx}`).join(' ');
    assert.equal(manifest.content_security_policy.extension_pages, `script-src 'self'; object-src 'self'; worker-src 'self'; connect-src 'self' ${expectedLoopbackCsp}; frame-src 'self'`);
    assert.equal(fs.existsSync(path.join(unpacked, 'connect.html')), true);
    assert.equal(fs.existsSync(path.join(unpacked, 'devices.html')), false);
    assert.equal(fs.existsSync(path.join(unpacked, 'setup.html')), false);
    assert.equal(fs.existsSync(path.join(unpacked, 'native')), false);

    // Verify zero JS syntax errors across every packaged JS module
    for (const entry of fs.readdirSync(unpacked)) {
      if (entry.endsWith('.js')) {
        execFileSync(process.execPath, ['--check', path.join(unpacked, entry)], { stdio: 'pipe' });
      }
    }

    // Boot real Chromium MV3 with the extracted CWS Pure extension
    context = await chromium.launchPersistentContext(userDataDir, {
      headless: false,
      locale: 'en-US',
      args: [
        `--disable-extensions-except=${unpacked}`,
        `--load-extension=${unpacked}`,
        '--no-sandbox',
      ],
    });
    let sw = context.serviceWorkers()[0];
    if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
    const extId = new URL(sw.url()).host;
    assert.ok(/^[a-p]{32}$/.test(extId), `Unexpected extension id: ${extId}`);

    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });

    await page.setViewportSize({ width: 1280, height: 820 });
    await page.goto(`chrome-extension://${extId}/popup.html?view=full`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#start', { timeout: 10000 });

    const domAudit = await page.evaluate(() => ({
      hasManageDevices: Boolean(document.getElementById('manageDevices')),
      hasSetupWindows: Boolean(document.getElementById('setupWindows')),
      hasCheckDeviceMcp: Boolean(document.getElementById('checkDeviceMcp')),
      hasConnectComputer: Boolean(document.getElementById('connectComputer')),
      hasMaintenanceCard: Boolean(document.getElementById('maintenancePromptCard')),
      hasBridgeLogsCard: Boolean(document.getElementById('bridgeLogsCard')),
      hasStartBtn: Boolean(document.getElementById('start')),
      hasUnlimitedBtn: Boolean(document.getElementById('enableUnlimitedMode')),
      overflowX: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
    }));
    assert.equal(domAudit.hasManageDevices, false);
    assert.equal(domAudit.hasSetupWindows, false);
    assert.equal(domAudit.hasCheckDeviceMcp, false);
    assert.equal(domAudit.hasConnectComputer, true);
    assert.equal(domAudit.hasMaintenanceCard, true);
    assert.equal(domAudit.hasBridgeLogsCard, true);
    assert.equal(domAudit.hasStartBtn, true);
    assert.equal(domAudit.hasUnlimitedBtn, true);
    assert.equal(domAudit.overflowX, 0);

    // Every tab in default English mode must have zero untranslated CJK text and zero horizontal overflow
    for (const tabId of ['tab-task', 'tab-prompt', 'tab-settings', 'tab-logs']) {
      await page.click(`#${tabId}`);
      await page.waitForTimeout(100);
      const tabCheck = await page.evaluate(id => {
        const panel = document.getElementById(id.replace('tab-', 'panel-'));
        const text = panel ? panel.innerText : '';
        // Allow the explicit language option label "简体中文" in #language selector
        const cleaned = text.replace(/简体中文/g, '');
        return {
          hasCjk: /[\u4e00-\u9fff]/.test(cleaned),
          overflowX: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
        };
      }, tabId);
      assert.equal(tabCheck.hasCjk, false, `Untranslated CJK text found in English CWS Pure ${tabId}`);
      assert.equal(tabCheck.overflowX, 0, `Horizontal overflow in CWS Pure ${tabId}: ${tabCheck.overflowX}px`);
    }
    await page.click('#tab-task');

    // Narrow popup/sidebar width check (380x700)
    await page.setViewportSize({ width: 380, height: 700 });
    await page.waitForTimeout(150);
    const narrowOverflow = await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth));
    assert.equal(narrowOverflow, 0, `Unexpected narrow horizontal overflow: ${narrowOverflow}px`);

    // Verify connect.html in CWS Pure build (default English mode, zero overflow at 1280 & 380, zero console errors)
    await page.setViewportSize({ width: 1280, height: 820 });
    await page.goto(`chrome-extension://${extId}/connect.html`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#firstInstallTitle', { timeout: 10000 });
    assert.ok(await page.locator('#copyInstallBtn').isHidden());
    assert.ok(await page.locator('#apiKeyInput').isHidden());
    await page.click('#firstInstallTitle');
    await page.waitForSelector('#copyInstallBtn', { timeout: 10000 });
    const connectDesktopAudit = await page.evaluate(() => {
      const cleaned = (document.body.innerText || '').replace(/简体中文/g, '');
      const drawer = document.getElementById('diagDrawer');
      return {
        hasCjk: /[\u4e00-\u9fff]/.test(cleaned),
        cjkSamples: cleaned.match(/[\u4e00-\u9fff]+/g)?.slice(0, 20) || [],
        overflowX: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
        hasCopyBtn: Boolean(document.getElementById('copyInstallBtn')),
        hasDetectBtn: Boolean(document.getElementById('detectBridgeBtn')),
        hasConfigureBtn: Boolean(document.getElementById('configureBtn')),
        hasDrawer: Boolean(drawer),
        drawerOpen: Boolean(drawer?.open),
      };
    });
    assert.equal(connectDesktopAudit.hasCopyBtn, true);
    assert.equal(connectDesktopAudit.hasDetectBtn, true);
    assert.equal(connectDesktopAudit.hasConfigureBtn, true);
    assert.equal(connectDesktopAudit.hasDrawer, true);
    assert.equal(connectDesktopAudit.drawerOpen, false);
    assert.equal(connectDesktopAudit.hasCjk, false, `Untranslated CJK text found in English connect.html: ${connectDesktopAudit.cjkSamples.join(' | ')}`);
    assert.equal(connectDesktopAudit.overflowX, 0, `Horizontal overflow in connect.html 1280px: ${connectDesktopAudit.overflowX}px`);

    await page.setViewportSize({ width: 380, height: 700 });
    await page.click('#layerMatrixTitle');
    await page.waitForTimeout(150);
    const connectNarrowOverflow = await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth));
    assert.equal(connectNarrowOverflow, 0, `Horizontal overflow in connect.html 380px: ${connectNarrowOverflow}px`);

    assert.deepEqual(errors, [], `Console/page errors in CWS Pure MV3: ${errors.join('; ')}`);
  } finally {
    if (context) await context.close().catch(() => {});
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
