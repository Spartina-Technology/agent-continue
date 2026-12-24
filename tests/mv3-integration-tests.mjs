// Real MV3 extension APIs in an isolated throwaway Chromium profile. All chat
// pages are intercepted synthetic fixtures; no signed-in browser or user file.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(process.env.EXTENSION_ROOT || path.dirname(here));
const playwright = process.env.PLAYWRIGHT_MODULE_PATH
  ? await import(pathToFileURL(path.resolve(process.env.PLAYWRIGHT_MODULE_PATH)).href)
  : await import('playwright');
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-continue-mv3-'));
const chromePath = process.env.FULL_CHROMIUM_PATH || undefined;
const headed = process.env.TEST_HEADED === '1';
const testRealDueAlarm = process.env.TEST_REAL_DUE_ALARM === '1';
const sentinel = 'MV3_SYNTHETIC_PROMPT\nContinue the local fixture only.';
const checks = [];
let context;
let browser;
let browserProcess;
let welcomeChecked = false;
const pass = name => { checks.push(name); console.log('PASS ' + name); };
// Chromium exposes rich-text paragraph boundaries as double innerText line breaks.
// Config is checked verbatim; rendered-message assertions normalize that layout.
const renderedText = value => value.replace(/\r\n?/g, '\n').replace(/\n{2,}/g, '\n').trim();

function chatFixture(dot) {
  const history = dot
    ? '<article class="message-row self" data-message-id="test-user~test-thread~1"><div class="message-body">Synthetic task.</div></article><article class="message-row" data-message-id="test-user~test-thread~2"><div class="message-body">Synthetic answer.</div></article>'
    : '<div data-message-author-role="user">Synthetic task.</div><div data-message-author-role="assistant">Synthetic answer.</div>';
  const editor = dot
    ? '<div data-composer-input><div id="editor" data-composer-markdown contenteditable="true" role="textbox" aria-label="Message"><p><br></p></div></div>'
    : '<div id="prompt-textarea" contenteditable="true" role="textbox" aria-label="Message"><p><br></p></div>';
  return `<!doctype html><meta charset="utf-8"><title>${dot ? 'Your dot' : 'Synthetic ChatGPT'}</title><style>body{padding:20px;font:16px sans-serif}[contenteditable]{min-height:70px;border:1px solid;padding:10px}.message-body,[data-message-author-role]{white-space:pre-wrap}</style><main><div id="history">${history}</div><form data-composer-root>${editor}<button type="button" aria-label="Send" disabled>Send</button></form></main><script>
  const dot=${JSON.stringify(dot)};
  let editor=document.querySelector('[contenteditable]');
  const send=document.querySelector('button[aria-label="Send"]');
  window.fixture={sendClicks:0,keyboardSends:0,submits:0,keyEvents:[],sentTexts:[],focusCalls:0};
  window.focus=()=>{fixture.focusCalls++};
  function onEditorInput(){
    send.disabled=!editor.innerText.trim();
    if(!fixture.remountAfterFill||fixture.remounts)return;
    const replacement=editor.cloneNode(false);
    replacement.textContent='Synthetic replacement draft';
    editor.replaceWith(replacement);editor=replacement;
    editor.addEventListener('input',onEditorInput);
    fixture.remounts=1;
  }
  editor.addEventListener('input',onEditorInput);
  const submit=method=>{
    const text=editor.innerText;
    if(method==='button')fixture.sendClicks++;else fixture.keyboardSends++;
    if(!text.trim())return;
    fixture.submits++;fixture.sentTexts.push(text);
    const row=document.createElement(dot?'article':'div');
    if(dot){row.className='message-row self';row.dataset.messageId='test-user~test-thread~'+(fixture.submits+2);const body=document.createElement('div');body.className='message-body';body.textContent=text;row.append(body)}
    else{row.dataset.messageAuthorRole='user';row.textContent=text}
    if(fixture.receiptDelayMs)setTimeout(()=>document.querySelector('#history').append(row),fixture.receiptDelayMs);
    else document.querySelector('#history').append(row);
    editor.replaceChildren(document.createElement('p'));send.disabled=true;
  };
  send.addEventListener('click',()=>submit('button'));
  if(dot)for(const type of ['keydown','keyup'])editor.addEventListener(type,event=>{
    fixture.keyEvents.push({type,key:event.key,code:event.code,keyCode:event.keyCode,ctrlKey:event.ctrlKey,trusted:event.isTrusted});
    if(type==='keydown'&&event.key==='Enter'&&event.ctrlKey&&!event.altKey&&!event.metaKey&&!event.shiftKey&&!event.repeat){event.preventDefault();submit('keyboard')}
  });
  </script>`;
}
// Models the failure boundary that a plain contenteditable fixture misses:
// the page's submission model changes only through a handled beforeinput event.
// While busy, Stop occupies Send's place and replaces the composer after stopping.
function controlledDotFixture(busy) {
  return `<!doctype html><meta charset="utf-8"><title>Your dot controlled fixture</title>
  <style>body{padding:20px;font:16px sans-serif}[contenteditable]{min-height:70px;border:1px solid;padding:10px}.message-body,[contenteditable] p{white-space:pre-wrap}</style>
  <main><div id="history"><article class="message-row self" data-message-id="test-user~test-thread~1"><div class="message-body">Synthetic task.</div></article><article class="message-row" data-message-id="test-user~test-thread~2"><div class="message-body">Synthetic answer.</div></article></div><div id="composerMount"></div><aside><button id="unrelated-stop" aria-label="Stop response">Unrelated stop</button></aside></main>
  <script>
  window.fixture={sendClicks:0,stopClicks:0,unrelatedStopClicks:0,beforeInputs:0,sentTexts:[],focusCalls:0,mounts:0,order:[]};
  window.focus=()=>{fixture.focusCalls++};
  document.querySelector('#unrelated-stop').addEventListener('click',()=>{fixture.unrelatedStopClicks++});
  function mount(busy){
    const form=document.createElement('form');form.dataset.composerRoot='';
    form.innerHTML='<div data-composer-input><div id="controlled-editor" data-composer-markdown contenteditable="true" role="textbox" aria-label="Message"><p><br></p></div></div>';
    const editor=form.querySelector('[contenteditable]');
    const button=document.createElement('button');button.type='button';
    button.setAttribute('aria-label',busy?'Stop response':'Send');button.textContent=busy?'Stop':'Send';button.disabled=!busy;
    form.append(button);document.querySelector('#composerMount').replaceChildren(form);fixture.mounts++;
    if(busy){
      const typing=document.createElement('span');typing.className='typing-indicator';typing.textContent='Synthetic work in progress';form.append(typing);
      button.addEventListener('click',()=>{fixture.stopClicks++;fixture.order.push('stop');setTimeout(()=>mount(false),40)});
      return;
    }
    let model='';
    editor.addEventListener('beforeinput',event=>{
      event.preventDefault();fixture.beforeInputs++;fixture.order.push('beforeinput');
      model=event.inputType==='deleteContentBackward'?'':String(event.data||'');
      const paragraph=document.createElement('p');paragraph.textContent=model;editor.replaceChildren(paragraph);button.disabled=!model.trim();
    });
    button.addEventListener('click',()=>{
      if(!model.trim())return;
      fixture.sendClicks++;fixture.order.push('send');fixture.sentTexts.push(model);
      const row=document.createElement('article');row.className='message-row self';row.dataset.messageId='test-user~test-thread~'+(fixture.sendClicks+2);
      const body=document.createElement('div');body.className='message-body';body.textContent=model;row.append(body);document.querySelector('#history').append(row);
      model='';editor.replaceChildren(document.createElement('p'));button.disabled=true;
    });
  }
  mount(${JSON.stringify(busy)});
  </script>`;
}
const workFixture = '<!doctype html><title>Unrelated work</title><textarea id="work">Ordinary document, keep my cursor here.</textarea><button id="other">Other</button>';
function syntheticPdf(text) {
  const stream = `BT /F1 12 Tf 30 80 Td (${text}) Tj ET`;
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 120] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`];
  let output = '%PDF-1.4\n'; const offsets = [];
  objects.forEach((body, index) => { offsets.push(Buffer.byteLength(output)); output += `${index + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = Buffer.byteLength(output); output += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) output += String(offset).padStart(10, '0') + ' 00000 n \n';
  return Buffer.from(output + `trailer\n<< /Root 1 0 R /Size ${objects.length + 1} >>\nstartxref\n${xref}\n%%EOF\n`);
}
async function launch() {
  // Playwright's launch path enables focus emulation in its own CDP session.
  // Sending false from a second session cannot release that session's capture
  // handle, which keeps inactive tabs visible. The public noDefaults option
  // prevents this override at its source; normal browser visibility is retained.
  browserProcess = spawn(chromePath || playwright.chromium.executablePath(), [
    '--no-sandbox', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-component-extensions-with-background-pages',
    '--disable-default-apps', '--disable-dev-shm-usage', '--window-size=1200,1000',
    '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, `--disable-extensions-except=${root}`, `--load-extension=${root}`,
    ...headed ? [] : ['--headless=new'], 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  const endpoint = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Isolated Chrome startup timed out')), 15000);
    let stderr = '';
    browserProcess.stderr.on('data', chunk => {
      stderr = (stderr + chunk).slice(-8000);
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) { clearTimeout(timeout); resolve(match[1]); }
    });
    browserProcess.once('error', error => { clearTimeout(timeout); reject(error); });
    browserProcess.once('exit', (code, signal) => { clearTimeout(timeout); reject(new Error(`Isolated Chrome exited (${signal ?? code}) before connecting`)); });
  });
  browser = await playwright.chromium.connectOverCDP(endpoint, { noDefaults: true });
  const launched = browser.contexts()[0];
  await launched.route('https://**/*', async route => {
    const url = new URL(route.request().url());
    if (url.hostname === 'chatgpt.com' && ['/dots/mv3-interrupt', '/dots/mv3-controlled'].includes(url.pathname)) return route.fulfill({ status: 200, contentType: 'text/html', body: controlledDotFixture(url.pathname.endsWith('interrupt')) });
    if (url.hostname === 'chatgpt.com' && url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html', body: chatFixture(true) });
    if (url.hostname === 'chatgpt.com' && /^\/dots\//.test(url.pathname)) return route.fulfill({ status: 200, contentType: 'text/html', body: chatFixture(true) });
    if (url.hostname === 'chatgpt.com' && /^\/c\//.test(url.pathname)) return route.fulfill({ status: 200, contentType: 'text/html', body: chatFixture(false) });
    if (url.hostname === 'unrelated-work.invalid') return route.fulfill({ status: 200, contentType: 'text/html', body: workFixture });
    return route.abort();
  });
  const worker = launched.serviceWorkers().find(item => item.url().endsWith('/background.js'))
    || await launched.waitForEvent('serviceworker', { predicate: item => item.url().endsWith('/background.js'), timeout: 15000 });
  const id = new URL(worker.url()).host;
  const control = await newTestPage(launched);
  await control.goto(`chrome-extension://${id}/popup.html?view=full`);
  await control.waitForFunction(() => !document.querySelector('#check').disabled, null, { timeout: 15000 });
  if (!welcomeChecked) {
    let welcome = null;
    const deadline = Date.now() + 8000;
    while (!welcome && Date.now() < deadline) {
      for (const page of launched.pages()) {
        if (page === control) continue;
        if (page.url() && page.url() !== 'about:blank') {
          await page.waitForLoadState('domcontentloaded', { timeout: 1000 }).catch(() => {});
        }
        try {
          const parsed = new URL(page.url());
          if (parsed.protocol === 'chrome-extension:' && parsed.host === id && parsed.pathname === '/connect.html') {
            welcome = page;
            break;
          }
        } catch {}
      }
      if (!welcome) {
        await new Promise(resolve => setTimeout(resolve, 200));
      }
    }
    if (!welcome) {
      throw new Error('Fresh install did not open connect.html');
    }
    const welcomeUrl = new URL(welcome.url());
    if (welcomeUrl.pathname !== '/connect.html') {
      throw new Error(`Expected /connect.html welcome page, got ${welcomeUrl.pathname}`);
    }
    await welcome.close();
    welcomeChecked = true;
    pass('Fresh install opens the full-tab connect.html welcome page once.');
  }
  await control.bringToFront();
  return { context: launched, worker, id, control };
}
async function newTestPage(browserContext) {
  return browserContext.newPage();
}
async function closeBrowser() {
  const child = browserProcess;
  if (!child) return;
  if (!child.pid) { browserProcess = null; return; }
  const exited = new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once('exit', resolve);
  });
  // Browser.close acknowledges the request before the process has finished
  // saving its profile. Do not interrupt that normal exit with an immediate
  // SIGTERM: headed Chromium can then treat the next start as crash recovery.
  const timeout = setTimeout(() => child.kill('SIGKILL'), 5000);
  if (browser?.isConnected()) {
    const session = await browser.newBrowserCDPSession();
    await session.send('Browser.close').catch(() => {});
    await browser.close().catch(() => {});
  } else if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  await exited; clearTimeout(timeout);
  browser = null; browserProcess = null;
}
const call = (page, message) => page.evaluate(message => chrome.runtime.sendMessage(message), message);
const state = page => call(page, { type: 'GET_STATE' });
const workerTab = (worker, url) => worker.evaluate(async url => (await chrome.tabs.query({})).find(tab => tab.url === url), url);
async function recoveryDiagnostics(worker, control) {
  const current = await state(control);
  const { tabId, url, targetIdentity, lastResult, statusText } = current.job || {};
  const tabs = await worker.evaluate(async () => (await chrome.tabs.query({}))
    .map(({ id, windowId, url, pendingUrl, status, active }) => ({ id, windowId, url, pendingUrl, status, active })));
  const pages = await Promise.all(context.pages().filter(page => page.url().startsWith('https://chatgpt.com/')).map(page => page.evaluate(() => {
    const last = [...document.querySelectorAll('article.message-row')].at(-1);
    return { url: location.href, readyState: document.readyState, identity: last?.dataset.messageId?.split('~').slice(0, 2).join('~') || null };
  })));
  // This profile contains intercepted synthetic fixtures only. Never log a
  // prompt, editor contents or chat message body even when a test fails.
  return { browser: browser?.version(), job: { tabId, url, targetIdentity, lastResult, statusText }, tabs, pages };
}

try {
  let session = await launch(); context = session.context;
  let { worker, control, id } = session;
  // CDP-attached default contexts do not opt into download events by default.
  // This browser/profile is disposable; never change a user's download policy.
  const downloads = path.join(profile, 'downloads');
  await fs.mkdir(downloads, { recursive: true });
  const downloadPolicy = await browser.newBrowserCDPSession();
  await downloadPolicy.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: downloads, eventsEnabled: true });
  const manifest = await worker.evaluate(() => chrome.runtime.getManifest());
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.host_permissions, ['https://chatgpt.com/*']);
  assert.equal((await state(control)).ok, true, 'Full extension page must pass sender authorization.');
  pass('Real extension: manifest/service worker load and full-control-page runtime messages are authorized.');

  assert.ok(manifest.optional_permissions.includes('nativeMessaging'));
  assert.equal(manifest.permissions.includes('nativeMessaging'), false);
  // Navigation persists the existing draft; seed that ordinary saved state so
  // the checks below still reject any device, permission or scheduler writes.
  await worker.evaluate(config => chrome.storage.local.set({ config }), (await state(control)).config);
  const storedBeforeDevices = await worker.evaluate(() => chrome.storage.local.get(null));
  await control.locator('#tab-settings').click();
  const openedConnect = context.waitForEvent('page', { timeout: 15000 });
  await control.locator('#connectComputer').click();
  const connectPage = await openedConnect;
  await connectPage.waitForLoadState('domcontentloaded');
  assert.equal(connectPage.url(), `chrome-extension://${id}/connect.html`);
  await connectPage.close();
  const devices = await newTestPage(context);
  await devices.goto(`chrome-extension://${id}/devices.html?mode=browser-managed`);
  await devices.waitForFunction(() => !document.querySelector('[data-action="status"]')?.disabled);
  assert.equal(devices.url(), `chrome-extension://${id}/devices.html?mode=browser-managed`);
  assert.equal(await devices.title(), 'Agent Continue | Devices');
  assert.notEqual(await devices.locator('#device-advanced').getAttribute('open'), null);
  assert.equal(await devices.locator('#extension-id').isVisible(), true);
  assert.equal(await devices.locator('#extension-id').innerText(), id);
  assert.equal(await devices.evaluate(() => chrome.permissions.contains({ permissions: ['nativeMessaging'] })), false);
  assert.equal(await devices.locator('#permission').innerText(), 'Not granted');
  assert.equal(await devices.locator('#registration').innerText(), 'Not checked');
  assert.equal(await devices.locator('[data-action="reconnect"]').isDisabled(), true);
  assert.equal(await devices.locator('#grantPermission').isDisabled(), true);
  await devices.locator('[data-action="status"]').click();
  await devices.waitForFunction(() => document.querySelector('#feedback').textContent.includes('no permission prompt or native bridge request was sent'));
  assert.equal(await devices.locator('#registration').innerText(), 'Not checked');
  assert.deepEqual(await worker.evaluate(() => chrome.storage.local.get(null)), storedBeforeDevices);
  assert.equal((await state(control)).job?.enabled || false, false);
  await devices.getByRole('link', { name: 'Windows command setup and local controls', exact: true }).click();
  await devices.waitForFunction(() => !document.querySelector('#language')?.disabled);
  assert.equal(devices.url(), `chrome-extension://${id}/setup.html`);
  assert.notEqual(await devices.locator('#setupAdvanced').getAttribute('open'), null);
  assert.equal(await devices.locator('#extension-id').isVisible(), true);
  assert.equal(await devices.locator('#extension-id').innerText(), id);
  await devices.waitForFunction(() => document.querySelector('#browser-permission').textContent === 'Not granted');
  assert.equal(await devices.locator('#target').inputValue(), 'windows');
  assert.equal(await devices.locator('#reviewSetup').isDisabled(), false);
  await devices.locator('#target').selectOption('windows');
  await devices.locator('#reviewSetup').click();
  const expectedSetup = { format: 'agent-continue-device-setup', version: 1, target: 'windows', extensionId: id, nativeHost: 'com.agentcontinue.device_control' };
  assert.deepEqual(JSON.parse(await devices.locator('#request-preview').innerText()), expectedSetup);
  assert.equal(await devices.locator('#downloadSetup').isDisabled(), true);
  await devices.locator('#exportConsent').check();
  // noDefaults deliberately omits Playwright's download routing. Observe the
  // owned browser's native events and read the completed file, not UI feedback.
  const setupDownload = new Promise((resolve, reject) => {
    let guid;
    const cleanup = () => { clearTimeout(timeout); downloadPolicy.off('Browser.downloadWillBegin', began); downloadPolicy.off('Browser.downloadProgress', progressed); };
    const began = event => {
      if (event.suggestedFilename !== 'agent-continue-setup-request.json') return;
      guid = event.guid;
      if (!/^[a-f0-9-]{36}$/i.test(guid)) { cleanup(); reject(new Error('Unexpected owned download identifier')); }
    };
    const progressed = event => {
      if (event.guid !== guid) return;
      if (event.state === 'completed') { cleanup(); resolve(path.join(downloads, guid)); }
      else if (event.state === 'canceled') { cleanup(); reject(new Error('Owned setup download was canceled')); }
    };
    const timeout = setTimeout(() => { cleanup(); reject(new Error('Owned setup download did not complete')); }, 30000);
    downloadPolicy.on('Browser.downloadWillBegin', began);
    downloadPolicy.on('Browser.downloadProgress', progressed);
  });
  await devices.locator('#downloadSetup').click();
  const exportedSetup = await setupDownload.catch(async error => {
    console.error('Synthetic setup export diagnostic', { feedback: await devices.locator('#export-feedback').innerText(),
      dialogOpen: await devices.locator('#setupReview').evaluate(element => element.open) });
    throw error;
  });
  assert.deepEqual(JSON.parse(await fs.readFile(exportedSetup, 'utf8')), expectedSetup);
  await fs.unlink(exportedSetup);
  assert.equal(await devices.locator('#installation-status').innerText(), 'Not verified');
  assert.equal(await devices.locator('#chat-status').innerText(), 'Not verified');
  assert.equal(await devices.evaluate(() => chrome.permissions.contains({ permissions: ['nativeMessaging'] })), false);
  assert.deepEqual(await worker.evaluate(() => chrome.storage.local.get(null)), storedBeforeDevices);
  assert.equal((await state(control)).job?.enabled || false, false);
  await devices.close();
  pass('Real MV3 Devices navigation loads under extension CSP; native access stays ungranted, Check requests no permission and changes no scheduler storage.');
  pass('Real MV3 setup handoff exports the actual extension identity through explicit review and consent, without native permission or scheduler changes; installation and chat grants stay unverified.');

  const dot = await newTestPage(context); await dot.goto('https://chatgpt.com/dots/home');
  const ordinary = await newTestPage(context); await ordinary.goto('https://chatgpt.com/c/mv3-fixture');
  const dotTab = await workerTab(worker, dot.url());
  const originalDiscard = dotTab.autoDiscardable;
  assert.ok(Number.isInteger(dotTab.id));
  await control.bringToFront(); await control.reload(); await control.waitForFunction(() => !document.querySelector('#check').disabled);
  await control.locator('#tab-prompt').click();
  await control.locator('#promptFile').setInputFiles({ name: 'synthetic-only.txt', mimeType: 'text/plain', buffer: Buffer.from(sentinel) });
  await control.waitForFunction(async expected => (await chrome.storage.local.get('config')).config?.prompt === expected, sentinel);
  assert.equal(await control.locator('#prompt').inputValue(), '');
  await control.locator('#tab-task').click();
  await control.locator('#targetSelect').selectOption(String(dotTab.id));
  await control.locator('#check').click();
  await control.waitForFunction(() => document.querySelector('#feedback').textContent.includes('Composer detected'));
  assert.deepEqual(await dot.evaluate(() => [fixture.sendClicks, fixture.keyboardSends]), [0, 0]);
  await control.locator('#tab-settings').click();
  await control.locator('#sendMethod').selectOption('ctrl-enter');
  await control.waitForFunction(async () => (await chrome.storage.local.get('config')).config?.sendMethod === 'ctrl-enter');
  await control.locator('#tab-task').click();
  await control.locator('#start').click();
  await control.waitForFunction(() => document.querySelector('#badge').textContent === 'Running');
  const started = await state(control);
  assert.equal(started.job.tabId, dotTab.id); assert.equal(started.job.prompt, sentinel); assert.equal(started.job.intervalMinutes, 20);
  assert.equal(started.job.sendMethod, 'ctrl-enter');
  assert.equal(started.job.maxSends, 0); assert.deepEqual(started.job.stopMarkers, []);
  assert.equal((await workerTab(worker, dot.url())).autoDiscardable, false);
  assert.ok((await worker.evaluate(() => chrome.alarms.getAll())).length > 0);
  pass('Actual controls: local TXT import, no-send self-check and Start bind dot, create alarms and prevent discarding.');

  const work = await newTestPage(context); await work.goto('https://unrelated-work.invalid/'); await work.bringToFront();
  await work.locator('#work').focus();
  await work.locator('#work').evaluate(element => element.setSelectionRange(9, 17));
  const before = await work.evaluate(() => ({ value: document.querySelector('#work').value, start: document.querySelector('#work').selectionStart, end: document.querySelector('#work').selectionEnd, focus: document.activeElement.id }));
  const foregroundTab = await worker.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0]);
  const activeBefore = foregroundTab.id;
  const hiddenTab = await workerTab(worker, dot.url());
  assert.equal(hiddenTab.windowId, foregroundTab.windowId, 'Target and foreground must be tabs of the same browser window');
  assert.equal(hiddenTab.active, false);
  await dot.waitForFunction(() => document.visibilityState === 'hidden', null, { polling: 50, timeout: 3000 });
  assert.equal(await dot.evaluate(() => document.visibilityState), 'hidden', 'The target must actually be hidden without any visibility override');
  const sent = await call(control, { type: 'SEND_NOW' });
  assert.equal(sent.ok, true, sent.error); assert.equal(sent.job.sentCount, 1, sent.job.statusText);
  assert.deepEqual(await dot.evaluate(() => [fixture.sendClicks, fixture.keyboardSends, fixture.submits]), [0, 1, 1], 'Selected Ctrl+Enter strategy must submit once and never click Send');
  const keys = await dot.evaluate(() => fixture.keyEvents.filter(event => event.key === 'Enter'));
  assert.deepEqual(keys.map(event => [event.type, event.code, event.keyCode, event.ctrlKey, event.trusted]), [['keydown', 'Enter', 13, true, false], ['keyup', 'Enter', 13, true, false]]);
  assert.equal(renderedText(await dot.evaluate(() => fixture.sentTexts[0])), renderedText(sentinel));
  assert.equal(await ordinary.evaluate(() => fixture.sendClicks), 0);
  assert.deepEqual(await work.evaluate(() => ({ value: document.querySelector('#work').value, start: document.querySelector('#work').selectionStart, end: document.querySelector('#work').selectionEnd, focus: document.activeElement.id })), before);
  assert.equal(await worker.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id), activeBefore);
  assert.equal(await dot.evaluate(() => document.visibilityState), 'hidden');
  assert.equal(await dot.evaluate(() => fixture.focusCalls), 0);
  pass('Real hidden-tab Ctrl+Enter: one dot message confirmed without any Send click; foreground tab, text, selection and focus remain unchanged.');

  const paused = await call(control, { type: 'PAUSE' });
  assert.equal(paused.ok, true); assert.equal(paused.job.enabled, false);
  assert.equal((await worker.evaluate(() => chrome.alarms.getAll())).length, 0);
  assert.equal((await workerTab(worker, dot.url())).autoDiscardable, originalDiscard);
  assert.equal((await call(control, { type: 'SEND_NOW' })).ok, false);
  pass('Pause: actual alarms are removed, original autoDiscardable is restored and Send Now is rejected.');

  const handback = await newTestPage(context);
  await handback.goto('https://chatgpt.com/dots/mv3-return-only');
  const handbackTab = await workerTab(worker, handback.url());
  await handback.evaluate(() => {
    const composer = document.querySelector('[data-composer-root]');
    composer.remove();
    document.querySelector('article.message-row:not(.self) .message-body').textContent = 'Earlier verification code was accepted.';
    const button = document.createElement('button');
    button.id = 'fixture-handback';
    button.type = 'button';
    button.textContent = 'Give control back';
    fixture.handbacks = 0;
    button.addEventListener('click', () => {
      fixture.handbacks++;
      button.replaceWith(composer);
    });
    document.querySelector('main').append(button);
  });
  const handbackTarget = { tabId: handbackTab.id, targetUrl: handback.url() };
  const checkedHandback = await call(control, { type: 'CHECK_PAGE', ...handbackTarget });
  assert.equal(checkedHandback.ok, true, checkedHandback.error);
  assert.equal(checkedHandback.result.status, 'busy');
  assert.equal(checkedHandback.result.diagnosticCode, 'approval-required');
  assert.equal(checkedHandback.result.optionKind, 'give-control-back');
  assert.equal(checkedHandback.result.identity, 'test-user~test-thread');
  assert.equal(await handback.evaluate(() => fixture.handbacks), 0, 'read-only binding check must not take control');
  for (const blocker of ['duplicate', 'live-code']) {
    await handback.evaluate(kind => {
      const marker = kind === 'duplicate'
        ? document.querySelector('#fixture-handback').cloneNode(true) : document.createElement('input');
      marker.id = 'fixture-blocker';
      if (kind === 'live-code') marker.autocomplete = 'one-time-code';
      document.querySelector('main').append(marker);
    }, blocker);
    assert.equal((await call(control, { type: 'CHECK_PAGE', ...handbackTarget })).result.status, 'blocked');
    assert.deepEqual(await handback.evaluate(() => [fixture.handbacks, fixture.submits]), [0, 0]);
    await handback.locator('#fixture-blocker').evaluate(node => node.remove());
  }

  await worker.evaluate(({ tabId, targetUrl }) => {
    globalThis.manualHandbackObservation = new Promise(resolve => {
      const finish = observed => { clearTimeout(timer); chrome.runtime.onMessage.removeListener(listen); resolve(observed); };
      const listen = (message, sender) => {
        if (message?.type !== 'TAKEOVER_PROMPT_OBSERVED' || sender.frameId !== 0 || sender.tab?.id !== tabId || sender.url !== targetUrl) return;
        chrome.storage.session.get('job').then(({ job }) => {
          if (job?.enabled && job.tabId === tabId && job.autoAuthorizeTakeover === false) finish(true);
        });
      };
      const timer = setTimeout(() => finish(false), 8000);
      chrome.runtime.onMessage.addListener(listen);
    });
  }, handbackTarget);
  const manualHandback = await call(control, { type: 'START', ...handbackTarget, config: { prompt: sentinel, startImmediately: true } });
  assert.equal(manualHandback.ok, true, manualHandback.error);
  assert.equal(manualHandback.job.needsAttention, true);
  assert.equal(await worker.evaluate(() => globalThis.manualHandbackObservation), true, 'a real content observer attempted the opted-out handback');
  assert.deepEqual(await handback.evaluate(() => [fixture.handbacks, fixture.submits]), [0, 0]);
  assert.equal((await call(control, { type: 'PAUSE' })).ok, true);

  const autoHandback = await call(control, { type: 'START', ...handbackTarget,
    config: { prompt: sentinel, startImmediately: false, intervalMinutes: 20, autoAuthorizeTakeover: true } });
  assert.equal(autoHandback.ok, true, autoHandback.error);
  assert.equal(autoHandback.job.targetIdentity, 'test-user~test-thread');
  await handback.waitForFunction(() => fixture.handbacks === 1);
  await control.waitForFunction(async () => (await chrome.storage.session.get('job')).job?.lastDiagnosticCode === 'auto-allowed-prompt');
  assert.deepEqual(await handback.evaluate(() => [fixture.handbacks, fixture.submits]), [1, 0]);
  const afterHandback = (await state(control)).job;
  assert.equal(afterHandback.sentCount, 0);
  assert.ok(afterHandback.nextAt >= autoHandback.job.nextAt && afterHandback.nextAt - Date.now() > 19 * 60_000,
    'automatic handback must not move a deferred first prompt forward');
  const handbackLog = await worker.evaluate(async () => (await chrome.storage.local.get('logs')).logs
    .filter(row => row.event === 'auto-allowed' && row.diagnostic?.optionKind === 'give-control-back').at(-1)?.diagnostic);
  assert.equal(handbackLog?.trigger, 'observer');
  assert.equal((await call(control, { type: 'CHECK_PAGE', ...handbackTarget })).result.status, 'ready');
  assert.equal((await call(control, { type: 'PAUSE' })).ok, true);
  await handback.close();
  pass('Dot binds to a no-composer handback without clicking until the persisted opt-in; authorized document handback occurs once without a prompt send.');

  for (const [route, label] of [['dots', 'Dot'], ['c', 'ordinary ChatGPT']]) {
  const priorityPage = await newTestPage(context);
  await priorityPage.goto(`https://chatgpt.com/${route}/mv3-priority`);
  const priorityTab = await workerTab(worker, priorityPage.url());
  const priorityPrompt = 'MV3 configured priority prompt';
  await priorityPage.evaluate(() => {
    const editor = document.querySelector('[contenteditable]');
    editor.textContent = 'Synthetic unsent text';
    editor.addEventListener('input', () => queueMicrotask(() => {
      if (fixture.submits) return;
      editor.textContent = 'Synthetic composer mutation before send';
      fixture.composerMutations = (fixture.composerMutations || 0) + 1;
    }));
  });
  const priorityStart = await call(control, { type: 'START', tabId: priorityTab.id, config: { prompt: priorityPrompt, extensionPriority: false, sendMethod: 'auto' } });
  assert.equal(priorityStart.ok, true, priorityStart.error);
  assert.equal(priorityStart.job.extensionPriority, true);
  assert.equal(await priorityPage.evaluate(() => document.querySelector('[contenteditable]').textContent), 'Synthetic unsent text');
  await work.bringToFront();
  const prioritySend = await call(control, { type: 'SEND_NOW' });
  assert.equal(prioritySend.job.sentCount, 1, prioritySend.job.statusText);
  const priorityProof = await priorityPage.evaluate(() => ({ mutations: fixture.composerMutations, clicks: fixture.sendClicks, keys: fixture.keyboardSends, texts: fixture.sentTexts }));
  assert.equal(priorityProof.mutations, 1, 'the page-restored prepared text must be adopted without reinjection');
  assert.deepEqual({ clicks: priorityProof.clicks, keys: priorityProof.keys, texts: priorityProof.texts },
    { clicks: 1, keys: 0, texts: ['Synthetic composer mutation before send'] });
  await call(control, { type: 'PAUSE' });
  await priorityPage.close();
  pass(`Real isolated-world ${label}: one page-restored prepared payload is adopted and confirmed without reinjection or a second method.`);
  }

  const clockPage = await newTestPage(context);
  await clockPage.goto('https://chatgpt.com/dots/mv3-clock');
  await clockPage.evaluate(() => { fixture.receiptDelayMs = 500; });
  const clockTab = await workerTab(worker, clockPage.url());
  const clockPrompt = 'MV3_EXTENSION_CLOCK_SYNTHETIC';
  assert.equal((await call(control, { type: 'START', tabId: clockTab.id,
    config: { prompt: clockPrompt, extensionPriority: true } })).ok, true);
  await worker.evaluate(async tabId => {
    await chrome.scripting.executeScript({ target: { tabId }, world: 'ISOLATED', func: () => {
      globalThis.fixtureOriginalTimeout = globalThis.setTimeout;
      globalThis.fixturePageTimerCalls = 0;
      globalThis.setTimeout = (callback, ms, ...args) => {
        globalThis.fixturePageTimerCalls++;
        return globalThis.fixtureOriginalTimeout(callback, Math.max(60000, ms), ...args);
      };
    } });
  }, clockTab.id);
  await work.bringToFront();
  const clockSend = await call(control, { type: 'SEND_NOW' });
  assert.equal(clockSend.job.sentCount, 1, clockSend.job.statusText);
  const pageTimerCalls = await worker.evaluate(async tabId => {
    const frames = await chrome.scripting.executeScript({ target: { tabId }, world: 'ISOLATED', func: () => {
      globalThis.setTimeout = globalThis.fixtureOriginalTimeout;
      return globalThis.fixturePageTimerCalls;
    } });
    return frames[0].result;
  }, clockTab.id);
  assert.equal(pageTimerCalls, 0, 'All adapter waits must use the authorized worker clock');
  assert.deepEqual(await clockPage.evaluate(() => ({ clicks: fixture.sendClicks, texts: fixture.sentTexts })),
    { clicks: 1, texts: [clockPrompt] });
  await call(control, { type: 'PAUSE' });
  await clockPage.close();
  pass('Real isolated-world page timers clamped to 60 seconds: worker-clock send confirms one delayed receipt with no page timer calls.');

  for (const busy of [true, false]) {
    const controlled = await newTestPage(context);
    await controlled.goto('https://chatgpt.com/dots/' + (busy ? 'mv3-interrupt' : 'mv3-controlled'));
    const controlledTab = await workerTab(worker, controlled.url());
    const controlledPrompt = 'MV3_CONTROLLED_SYNTHETIC\nOne confirmed message only.';
    // Omit waitForIdle so this exercises the public default through readConfig,
    // storage, runRound and a real isolated-world chrome.scripting invocation.
    const controlledStart = await call(control, { type: 'START', tabId: controlledTab.id, config: { prompt: controlledPrompt, sendMethod: 'button' } });
    assert.equal(controlledStart.ok, true, controlledStart.error);
    assert.equal(controlledStart.job.waitForIdle, false);
    assert.deepEqual(await controlled.evaluate(() => ({ stop: fixture.stopClicks, send: fixture.sendClicks, beforeinput: fixture.beforeInputs })), { stop: 0, send: 0, beforeinput: 0 }, 'Binding remains a read-only self-check');
    await work.bringToFront(); await work.locator('#work').focus();
    await work.locator('#work').evaluate(element => element.setSelectionRange(9, 17));
    const foreground = await worker.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id);
    const controlledSend = await call(control, { type: 'SEND_NOW' });
    assert.equal(controlledSend.ok, true, controlledSend.error);
    assert.equal(controlledSend.job.sentCount, 1, controlledSend.job.statusText);
    const observed = await controlled.evaluate(() => fixture);
    assert.equal(observed.stopClicks, busy ? 1 : 0);
    assert.equal(observed.mounts, busy ? 2 : 1, 'Stop must replace the original composer');
    assert.equal(observed.unrelatedStopClicks, 0, 'Only the selected composer can be interrupted');
    assert.equal(observed.beforeInputs, 1, 'The page model must receive one controlled editing transaction');
    assert.equal(observed.sendClicks, 1);
    assert.deepEqual(observed.sentTexts, [controlledPrompt]);
    assert.deepEqual(observed.order, busy ? ['stop', 'beforeinput', 'send'] : ['beforeinput', 'send']);
    assert.equal(observed.focusCalls, 0);
    assert.equal(await worker.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id), foreground);
    assert.deepEqual(await work.evaluate(() => ({ value: document.querySelector('#work').value, start: document.querySelector('#work').selectionStart, end: document.querySelector('#work').selectionEnd, focus: document.activeElement.id })), before);
    await call(control, { type: 'PAUSE' });
    await controlled.close();
    pass(busy
      ? 'Real default interrupt: scoped Stop remounts the composer, controlled input submits exactly once, and foreground work stays unchanged.'
      : 'Real isolated-world editing: beforeinput updates the controlled page model and confirms one send without foreground focus changes.');
  }

  await control.bringToFront(); await control.locator('#tab-prompt').click();
  const pdfText = 'MV3_LOCAL_PDF_SYNTHETIC';
  const pageErrors = []; control.on('pageerror', error => pageErrors.push(error.message));
  await control.locator('#promptFile').setInputFiles({ name: 'synthetic.pdf', mimeType: 'application/pdf', buffer: syntheticPdf(pdfText) });
  await control.waitForFunction(async expected => (await chrome.storage.local.get('config')).config?.prompt === expected, pdfText, { timeout: 25000 });
  assert.equal(await control.locator('#prompt').inputValue(), '');
  assert.deepEqual(pageErrors, []);
  pass('Real extension CSP: bundled PDF.js worker extracts a synthetic PDF locally without exposing its text in the UI.');

  const ordinaryTab = await workerTab(worker, ordinary.url());
  const config = (await state(control)).config;
  const ordinaryStart = await call(control, { type: 'START', tabId: ordinaryTab.id, config: { ...config, prompt: 'MV3_STANDARD_SYNTHETIC' } });
  assert.equal(ordinaryStart.ok, true, ordinaryStart.error);
  const ordinarySend = await call(control, { type: 'SEND_NOW' });
  assert.equal(ordinarySend.ok, true); assert.equal(ordinarySend.job.sentCount, 1, ordinarySend.job.statusText);
  assert.equal(await ordinary.evaluate(() => fixture.sentTexts[0]), 'MV3_STANDARD_SYNTHETIC');
  pass('Standard ChatGPT: exact target routing and actual isolated-world send also work with the ordinary composer fixture.');

  const spaPage = await newTestPage(context);
  await spaPage.goto('https://chatgpt.com/');
  await spaPage.evaluate(() => history.pushState({}, '', '/dots/mv3-spa-push'));
  const spaTab = await workerTab(worker, spaPage.url());
  const spaPrep = await call(control, { type: 'PREPARE_START' });
  assert.equal(spaPrep.ok, true);
  const spaPrompt = 'MV3_SPA_PUSHSTATE_SYNTHETIC';
  const spaStart = await call(control, {
    type: 'START',
    startToken: spaPrep.startToken,
    tabId: spaTab.id,
    config: { ...config, prompt: spaPrompt, startImmediately: true, autoAllow: true, autoAuthorizeTakeover: true },
  });
  assert.equal(spaStart.ok, true, spaStart.error);
  assert.equal(spaStart.job.sentCount, 1, spaStart.job.statusText);
  assert.equal(renderedText(await spaPage.evaluate(() => fixture.sentTexts[0])), spaPrompt);
  const spaDiags = await worker.evaluate(async () => (await chrome.storage.local.get('deliveryDiagnostics')).deliveryDiagnostics || []);
  assert.notEqual(spaDiags.at(-1)?.reason, 'page-mismatch');
  await spaPage.evaluate(() => {
    window.__spaAllowClicks = 0;
    const msg = document.createElement('article');
    msg.className = 'message-row';
    msg.dataset.messageId = 'test-user~test-thread~allow1';
    msg.innerHTML = '<div class="message-body"><p>Allow ChatGPT to use sample_tool?</p><div><button type="button" id="spa-allow">Allow</button><button type="button" id="spa-deny">Deny</button></div></div>';
    msg.querySelector('#spa-allow').addEventListener('click', () => {
      window.__spaAllowClicks++;
      msg.querySelector('#spa-allow').disabled = true;
    });
    document.querySelector('#history').append(msg);
  });
  await spaPage.waitForFunction(() => window.__spaAllowClicks === 1, null, { timeout: 10000 });
  assert.equal((await call(control, { type: 'PAUSE' })).ok, true);
  await spaPage.close();
  pass('SPA navigation: history.pushState from root to Dot preserves sender verification for immediate autoAllow sends and observer auto-allow.');

  if (testRealDueAlarm) {
    assert.equal((await call(control, { type: 'PAUSE' })).ok, true);
    const duePage = await newTestPage(context);
    await duePage.goto('https://chatgpt.com/c/mv3-due-remount');
    await duePage.evaluate(() => { fixture.remountAfterFill = true; });
    const dueTab = await workerTab(worker, duePage.url());
    const duePrompt = 'MV3_REAL_DUE_CONFIGURED_PROMPT';
    const start = await call(control, { type: 'START', tabId: dueTab.id, config: {
      prompt: duePrompt, intervalMinutes: 1, maxSends: 1, startImmediately: false, sendMethod: 'button',
    } });
    assert.equal(start.ok, true, start.error);
    assert.equal(start.job.sentCount, 0);
    const alarm = await worker.evaluate(() => chrome.alarms.get('agent-continue-heartbeat'));
    assert.equal(alarm.periodInMinutes, 1);
    assert.ok(alarm.scheduledTime >= start.job.nextAt);
    console.log('WAIT Actual one-minute Chromium alarm (no SEND_NOW or clock injection).');
    await control.evaluate(id => new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timeout);
        chrome.storage.onChanged.removeListener(onChange);
      };
      const inspect = job => {
        if (job?.id !== id || job.enabled || job.sentCount !== 1) return;
        cleanup();
        resolve();
      };
      const onChange = (changes, area) => {
        if (area === 'session') inspect(changes.job?.newValue);
      };
      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error('No scheduled send reached the limit after two alarm periods'));
      }, 145000);
      chrome.storage.onChanged.addListener(onChange);
      chrome.storage.session.get('job').then(({ job }) => inspect(job), error => {
        cleanup();
        reject(error);
      });
    }), start.job.id);
    const finished = (await state(control)).job;
    assert.ok(finished.lastRunAt >= start.job.nextAt);
    assert.equal(finished.nextAt, null);
    assert.equal(finished.unknownCount, 0);
    assert.equal(finished.prompt, duePrompt);
    assert.deepEqual(await duePage.evaluate(() => ({
      remounts: fixture.remounts, clicks: fixture.sendClicks, texts: fixture.sentTexts,
    })), { remounts: 1, clicks: 1, texts: [duePrompt] });
    assert.equal((await worker.evaluate(() => chrome.alarms.getAll())).length, 0);
    assert.equal((await call(control, { type: 'SEND_NOW' })).ok, false);
    await duePage.close();
    pass('Actual Chromium alarm refills an in-place remount, confirms one configured send, and pauses at the limit.');
  }

  const restartStart = await call(control, { type: 'START', tabId: dotTab.id, config: { ...config, prompt: sentinel } });
  assert.equal(restartStart.ok, true);
  const oldJobId = restartStart.job.id;
  const oldTabId = restartStart.job.tabId;
  // Closing the entire browser clears session storage, unlike worker suspension.
  await closeBrowser(); context = null;
  session = await launch(); context = session.context; worker = session.worker; control = session.control;
  assert.equal(session.id, id);
  let activeBeforePause;
  try {
    const restored = await state(control);
    assert.equal(restored.job.id, oldJobId); assert.equal(restored.job.enabled, true);
    assert.equal(restored.job.tabId, null, 'Browser restart must not trust a previous session tab ID.');
    assert.equal(restored.job.prompt, sentinel);
    // This scenario deliberately tests recovery while the original page is
    // closed. Chromium may restore its previous tabs during startup; close only
    // pages in this disposable test profile before establishing that precondition.
    const startupTargets = await worker.evaluate(async url => (await chrome.tabs.query({})).filter(tab => tab.url === url || tab.pendingUrl === url)
      .map(({ id, windowId, url, pendingUrl, status }) => ({ id, windowId, url, pendingUrl, status })), restored.job.url);
    if (startupTargets.length) console.log('INFO Synthetic tabs restored by Chromium before the closed-target scenario: ' + JSON.stringify(startupTargets));
    for (const page of context.pages()) if (page !== control) await page.close();
    assert.equal((await worker.evaluate(async url => (await chrome.tabs.query({})).filter(tab => tab.url === url || tab.pendingUrl === url).length, restored.job.url)), 0,
      'The original target must be closed before testing the missing-page recovery state');
    const wrong = await newTestPage(context); await wrong.goto('https://chatgpt.com/c/wrong-target');
    const waiting = await call(control, { type: 'SEND_NOW' });
    assert.equal(waiting.ok, true); assert.equal(waiting.job.enabled, true);
    assert.equal(waiting.job.tabId, null, 'A missing target must remain unbound rather than selecting a restored or unrelated tab');
    assert.equal(waiting.job.lastResult, 'busy');
    assert.equal(waiting.job.sentCount, 0);
    assert.equal(await wrong.evaluate(() => fixture.sendClicks), 0);
    const restoredDot = await newTestPage(context); await restoredDot.goto('https://chatgpt.com/dots/home');
    await control.waitForFunction(async url => (await chrome.tabs.query({ url: 'https://chatgpt.com/*' }))
      .some(tab => tab.url === url && tab.status === 'complete'), restoredDot.url(), { polling: 50, timeout: 5000 });
    const restoredTab = await workerTab(worker, restoredDot.url());
    assert.equal(restoredTab.status, 'complete');
    assert.equal((await worker.evaluate(async url => (await chrome.tabs.query({})).filter(tab => tab.url === url).length, restoredDot.url())), 1,
      'The reopened target must be unique');
    assert.equal(await restoredDot.evaluate(() => [...document.querySelectorAll('article.message-row')].at(-1)?.dataset.messageId?.split('~').slice(0, 2).join('~')), restored.job.targetIdentity,
      'The reopened synthetic conversation must match the saved identity');
    await control.waitForFunction(async expectedId => (await chrome.storage.session.get('job')).job?.tabId === expectedId,
      restoredTab.id, { polling: 50, timeout: 5000 });
    const browserRestoredEvents = await worker.evaluate(async () => ((await chrome.storage.local.get('logs')).logs || []).filter(e => e.event === 'browser-restored').length);
    assert.equal(browserRestoredEvents, 1, 'browser-restored must be logged once per browser restart');
    const resumedSend = await call(control, { type: 'SEND_NOW' });
    assert.equal(resumedSend.ok, true); assert.equal(resumedSend.job.sentCount, 1, resumedSend.job.statusText);
    assert.equal(resumedSend.job.tabId, restoredTab.id);
    assert.equal(renderedText(await restoredDot.evaluate(() => fixture.sentTexts[0])), renderedText(sentinel));
    assert.equal(await wrong.evaluate(() => fixture.sendClicks), 0);
    assert.ok(resumedSend.job.tabId !== oldTabId || restored.job.tabId === null);
    pass('Real browser restart: persisted enabled job ignores stale tab ID, waits for its exact page and resumes without sending to another conversation.');

    // A client-side route change keeps old history and the composer mounted.
    await restoredDot.evaluate(() => history.replaceState(null, '', '/dots/mv3-unrelated'));
    await control.waitForFunction(async () => (await chrome.storage.session.get('job')).job?.tabId === null);
    const changed = await call(control, { type: 'SEND_NOW' });
    assert.equal(changed.ok, true);
    assert.equal(changed.job.url, restored.job.url);
    assert.equal(changed.job.tabId, null);
    assert.equal(changed.job.lastResult, 'busy');
    assert.equal(changed.job.sentCount, 1);
    assert.equal(await restoredDot.evaluate(() => fixture.submits), 1);
    assert.equal(await wrong.evaluate(() => fixture.submits), 0);

    await restoredDot.evaluate(() => history.replaceState(null, '', '/dots/home/?view=2#composer'));
    await control.waitForFunction(async url => (await chrome.tabs.query({ url: 'https://chatgpt.com/*' })).some(tab => tab.url === url),
      restoredDot.url());
    const backOnTarget = await call(control, { type: 'SEND_NOW' });
    assert.equal(backOnTarget.ok, true);
    assert.equal(backOnTarget.job.url, restored.job.url);
    assert.equal(backOnTarget.job.sentCount, 2);
    assert.equal(await restoredDot.evaluate(() => fixture.submits), 2);
    activeBeforePause = backOnTarget.job;
    assert.equal((await call(control, { type: 'PAUSE' })).ok, true);
    pass('A live Dot route change with stale history does not inherit the task; the original normalized address can rebind.');
  } catch (error) {
    try { console.error('Synthetic restart diagnostics: ' + JSON.stringify(await recoveryDiagnostics(worker, control))); }
    catch { console.error('Synthetic restart diagnostics were unavailable.'); }
    throw error;
  }
  const pausedBeforeReopen = (await state(control)).job;
  assert.equal(pausedBeforeReopen.enabled, false);
  await closeBrowser(); context = null;
  session = await launch(); context = session.context; worker = session.worker; control = session.control;
  const afterReopen = (await state(control)).job;
  assert.equal(afterReopen.id, pausedBeforeReopen.id);
  assert.equal(afterReopen.enabled, false);
  assert.equal(afterReopen.nextAt, null);
  assert.equal(afterReopen.sentCount, pausedBeforeReopen.sentCount);
  assert.equal(afterReopen.prompt, pausedBeforeReopen.prompt);
  assert.equal((await worker.evaluate(() => chrome.alarms.getAll())).length, 0);
  assert.equal((await call(control, { type: 'SEND_NOW' })).ok, false);
  pass('A full browser reopen preserves the manual scheduler pause, count and prompt without arming an alarm.');

  // Replay the exact durable checkpoint in the disposable profile, rather
  // than racing a real process kill between two browser storage requests.
  const checkpoint = await worker.evaluate(async job => {
    await chrome.storage.local.set({ resumeJob: job });
    return chrome.storage.local.get(['resumeJob', 'mostRecentPausedRun']);
  }, activeBeforePause);
  assert.equal(checkpoint.resumeJob.enabled, true);
  assert.equal(checkpoint.resumeJob.runId, activeBeforePause.runId);
  assert.equal(checkpoint.mostRecentPausedRun, activeBeforePause.runId);
  await closeBrowser(); context = null;
  session = await launch(); context = session.context; worker = session.worker; control = session.control;
  const recoveredPause = (await state(control)).job;
  assert.equal(recoveredPause.id, activeBeforePause.id);
  assert.equal(recoveredPause.sentCount, activeBeforePause.sentCount);
  assert.match(recoveredPause.statusText, /last pause was restored|已恢复上次的暂停操作/i);
  assert.equal(recoveredPause.enabled, false);
  assert.equal(recoveredPause.nextAt, null);
  assert.equal((await worker.evaluate(() => chrome.alarms.getAll())).length, 0);
  assert.equal((await call(control, { type: 'SEND_NOW' })).ok, false);
  const explicitResume = await call(control, { type: 'RESUME' });
  assert.equal(explicitResume.ok, true);
  assert.equal(explicitResume.job.enabled, true);
  assert.notEqual(explicitResume.job.runId, checkpoint.mostRecentPausedRun);
  assert.equal((await call(control, { type: 'PAUSE' })).ok, true);
  pass('Chromium reopens a replayed Pause checkpoint without enabling stale recovery; explicit Resume still works.');

  const longDot = await newTestPage(context);
  await longDot.goto('https://chatgpt.com/dots/mv3-long-history');
  await longDot.evaluate(() => {
    const history = document.querySelector('#history');
    for (let i = 0; i < 1000; i++) {
      const row = history.children[i % 2].cloneNode(true);
      row.dataset.messageId = 'test-user~test-thread~prior-' + i;
      history.append(row);
    }
    const input = document.querySelector('#editor');
    input.style.whiteSpace = 'pre-wrap';
    fixture.inputs = 0;
    input.addEventListener('input', () => fixture.inputs++);
    fixture.receiptDelayMs = 800;
  });
  const longTab = await workerTab(worker, longDot.url());
  const longText = ('Offline | ' + 'line of text '.repeat(7) + '\n\n').repeat(350) + 'end';
  await control.bringToFront();
  await longDot.waitForFunction(() => document.hidden, null, { polling: 100, timeout: 5000 });
  const longStarted = await call(control, { type: 'START', tabId: longTab.id,
    config: { prompt: longText, sendMethod: 'ctrl-enter', startImmediately: false } });
  assert.equal(longStarted.ok, true, longStarted.error);
  const longSent = await call(control, { type: 'SEND_NOW' });
  assert.equal(longSent.job?.sentCount, 1, longSent.error || longSent.job?.statusText);
  const longResult = await longDot.evaluate(() => ({ ...fixture, hidden: document.hidden }));
  assert.ok(longResult.hidden && longResult.sentTexts.length === 1 && longResult.sentTexts[0] === longText);
  assert.deepEqual([longResult.keyboardSends, longResult.sendClicks], [1, 0]);
  await control.waitForFunction(async () => {
    const latest = (await chrome.storage.local.get('deliveryDiagnostics')).deliveryDiagnostics?.at(-1);
    return latest?.state === 'sent' && latest.counters.batchedChunks > 0;
  }, null, { timeout: 5000 });
  const longTrace = (await state(control)).deliveryDiagnostics.at(-1);
  assert.equal(longTrace.counters.dispatchAttempts, 1);
  assert.equal(longTrace.counters.chunkInputEvents, longResult.inputs);
  assert.equal(longTrace.counters.batchedChunks, longTrace.counters.textChunks);
  assert.ok(longTrace.counters.receiptChecks > 1);
  console.log('Hidden MV3 load', { inputs: longResult.inputs, checks: longTrace.counters.receiptChecks,
    maxWriteMs: longTrace.timings.maxDomWriteMs, elapsedMs: longTrace.timings.elapsedMs });
  assert.equal((await call(control, { type: 'PAUSE' })).ok, true);
  pass('Hidden MV3 long-history Dot receives one full multiline turn and preserves its live diagnostic counters.');

  const packagedManifest = JSON.parse(await fs.readFile(path.join(root, 'manifest.json'), 'utf8'));
  if (packagedManifest.version_name?.includes(' Windows device preview (')) {
    assert.equal((await worker.evaluate(() => chrome.runtime.getManifest())).version_name, packagedManifest.version_name);
    const support = await newTestPage(context);
    await support.goto(`chrome-extension://${session.id}/support.html`);
    assert.equal(await support.locator('#version').textContent(), packagedManifest.version_name);
    await support.close();
    pass('Packaged preview: Support reads back the loaded manifest fingerprint.');
  }
  console.log(`\n${checks.length}/${checks.length} MV3 integration scenarios passed.`);
} finally {
  await closeBrowser();
  await fs.rm(profile, { recursive: true, force: true });
}
