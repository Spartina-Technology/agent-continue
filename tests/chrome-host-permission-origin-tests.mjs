import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { createStreamableHttpBridge } from '../bridge/streamable-http-server.mjs';
import { writePairCodeFile } from '../bridge/extension-pairing.mjs';

test('Real Chromium MV3 extension with host_permissions succeeds on POST /ext/* and legacy privileged GET /ext/*', { timeout: 45000 }, async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ac-hp-bridge-data-'));
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ac-hp-bridge-prof-'));
  const extDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ac-hp-ext-'));
  const browserProfile = await fs.mkdtemp(path.join(os.tmpdir(), 'ac-hp-chrome-'));

  const bridge = createStreamableHttpBridge({
    dataDir,
    profileDir,
    port: 0,
    tunnelMode: 'local',
    fullAccess: true,
  });

  let context = null;
  try {
    const { port } = await bridge.start();
    const base = `http://127.0.0.1:${port}`;
    const pairCode = 'real_chromium_host_perm_pair_code_01';
    writePairCodeFile(dataDir, pairCode, { nowMs: Date.now(), ttlMs: 120_000, maxUses: 2 });

    await fs.writeFile(path.join(extDir, 'manifest.json'), JSON.stringify({
      manifest_version: 3,
      name: 'host-perm-origin-probe',
      version: '1.0.0',
      background: { service_worker: 'bg.js', type: 'module' },
      host_permissions: ['http://127.0.0.1/*'],
    }, null, 2));
    await fs.writeFile(path.join(extDir, 'bg.js'), 'self.addEventListener("install", () => self.skipWaiting());\n');
    await fs.writeFile(path.join(extDir, 'probe.html'), '<!doctype html><html><body>probe</body></html>\n');

    context = await chromium.launchPersistentContext(browserProfile, {
      channel: 'chromium',
      headless: process.env.TEST_HEADED !== '1',
      args: [
        '--no-first-run',
        '--no-sandbox',
        `--disable-extensions-except=${extDir}`,
        `--load-extension=${extDir}`,
      ],
    });

    const sw = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 15000 });
    const extId = new URL(sw.url()).hostname;
    const extOrigin = `chrome-extension://${extId}`;

    const page = await context.newPage();
    await page.goto(`${extOrigin}/probe.html`);

    const pageResult = await page.evaluate(async ({ baseUrl, code }) => {
      const helloPost = await fetch(`${baseUrl}/ext/hello`, { method: 'POST' });
      const pairPost = await fetch(`${baseUrl}/ext/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pairCode: code }),
      });
      const pairJson = await pairPost.json();
      const token = pairJson.token;
      const statusPost = await fetch(`${baseUrl}/ext/status`, {
        method: 'POST',
        headers: { 'X-Agent-Continue-Ext-Token': token },
      });
      const logsPost = await fetch(`${baseUrl}/ext/logs?limit=5`, {
        method: 'POST',
        headers: { 'X-Agent-Continue-Ext-Token': token },
      });
      // Legacy v5.11.1 CWS behavior: GET where Chromium strips Origin due to host_permissions
      const helloGet = await fetch(`${baseUrl}/ext/hello`, { method: 'GET' });
      const statusGet = await fetch(`${baseUrl}/ext/status`, {
        method: 'GET',
        headers: { 'X-Agent-Continue-Ext-Token': token },
      });
      return {
        tokenOk: Boolean(token),
        helloPost: helloPost.status,
        pairPost: pairPost.status,
        statusPost: statusPost.status,
        logsPost: logsPost.status,
        helloGet: helloGet.status,
        statusGet: statusGet.status,
        statusVersion: (await statusPost.json()).version,
      };
    }, { baseUrl: base, code: pairCode });

    assert.equal(pageResult.tokenOk, true);
    assert.equal(pageResult.helloPost, 200);
    assert.equal(pageResult.pairPost, 200);
    assert.equal(pageResult.statusPost, 200);
    assert.equal(pageResult.logsPost, 200);
    assert.equal(pageResult.helloGet, 200);
    assert.equal(pageResult.statusGet, 200);
    assert.equal(pageResult.statusVersion, '6.6.1');

    // Service Worker context with host_permissions must also work cleanly on POST and legacy GET
    const swResult = await sw.evaluate(async ({ baseUrl, code }) => {
      const pairPost = await fetch(`${baseUrl}/ext/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pairCode: code }),
      });
      const token = (await pairPost.json()).token;
      const helloPost = await fetch(`${baseUrl}/ext/hello`, { method: 'POST' });
      const statusPost = await fetch(`${baseUrl}/ext/status`, {
        method: 'POST',
        headers: { 'X-Agent-Continue-Ext-Token': token },
      });
      const helloGet = await fetch(`${baseUrl}/ext/hello`, { method: 'GET' });
      const statusGet = await fetch(`${baseUrl}/ext/status`, {
        method: 'GET',
        headers: { 'X-Agent-Continue-Ext-Token': token },
      });
      return {
        pairPost: pairPost.status,
        helloPost: helloPost.status,
        statusPost: statusPost.status,
        helloGet: helloGet.status,
        statusGet: statusGet.status,
      };
    }, { baseUrl: base, code: pairCode });

    assert.deepEqual(swResult, {
      pairPost: 200,
      helloPost: 200,
      statusPost: 200,
      helloGet: 200,
      statusGet: 200,
    });
  } finally {
    if (context) await context.close().catch(() => {});
    await bridge.stop().catch(() => {});
    await fs.rm(extDir, { recursive: true, force: true }).catch(() => {});
    await fs.rm(browserProfile, { recursive: true, force: true }).catch(() => {});
    await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
    await fs.rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
});
