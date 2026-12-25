import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(process.env.EXTENSION_ROOT || path.dirname(here));
const { DEFAULT_CONFIG } = await import(pathToFileURL(path.join(root, 'config.js')).href);
const playwright = process.env.PLAYWRIGHT_MODULE_PATH
  ? await import(pathToFileURL(path.resolve(process.env.PLAYWRIGHT_MODULE_PATH)).href)
  : await import('playwright');

const screenshotDir = process.env.PARALLEL_SCREENSHOT_DIR ? path.resolve(process.env.PARALLEL_SCREENSHOT_DIR) : null;
const resources = new Set([
  'popup.html', 'popup.css', 'popup.js', 'config.js', 'file-import.js', 'bridge-origin.mjs',
  'static-locale.js', 'i18n.js', 'i18n-html.js', 'i18n-popup.js', 'i18n-runtime.js',
  'telemetry-store.js', 'activity-export.js', 'delivery-diagnostics.js', 'native-bridge-diagnostics.js',
  'popup-device-status.js', 'connect.html', 'connect.js', 'connect.css',
]);

const baseConfig = {
  ...structuredClone(DEFAULT_CONFIG),
  prompt: 'SYNTHETIC-DRAFT-PROMPT-ONLY',
  intervalMinutes: 15,
  mode: 'repeat',
  queue: [],
};

const browser = await playwright.chromium.launch({
  headless: true,
  executablePath: process.env.TEST_CHROMIUM_PATH || undefined,
  args: ['--no-sandbox'],
});

const checks = [];
const pass = name => {
  checks.push(name);
  console.log('PASS ' + name);
};

async function createPage({
  full = false,
  viewport = null,
  uiLanguage = 'en',
  uiTheme = 'light',
  uiAccent = 'ikb',
  config = baseConfig,
  job = null,
  tasks = undefined,
  activeTaskId = undefined,
  maxTasks = 8,
  availableTargets = [],
  grantPower = true,
  startError = null,
  resumeAllResult = null,
} = {}) {
  const vp = viewport || (full ? { width: 1280, height: 820 } : { width: 650, height: 585 });
  const context = await browser.newContext({ viewport: vp, locale: 'zh-CN', colorScheme: uiTheme === 'dark' ? 'dark' : 'light' });
  await context.route('**/*', async route => {
    const name = new URL(route.request().url()).pathname.slice(1);
    if (name === 'whats-new.html' || name === 'support.html') {
      return route.fulfill({ status: 200, contentType: 'text/html', body: `<title>${name}</title><p>${name}</p>` });
    }
    if (!resources.has(name)) return route.abort();
    const contentType = name.endsWith('.html') ? 'text/html' : name.endsWith('.css') ? 'text/css' : 'application/javascript';
    return route.fulfill({ status: 200, contentType, body: await fs.readFile(path.join(root, name)) });
  });

  await context.addInitScript(({ config, job, tasks, activeTaskId, maxTasks, availableTargets, uiLanguage, uiTheme, uiAccent, grantPower, startError, resumeAllResult }) => {
    const mock = {
      config: structuredClone(config),
      job: structuredClone(job),
      tasks: tasks === undefined ? undefined : structuredClone(tasks),
      activeTaskId: activeTaskId === undefined ? (job?.id || null) : activeTaskId,
      maxTasks,
      availableTargets: structuredClone(availableTargets),
      templates: [],
      logs: [],
      deliveryDiagnostics: [],
      uiLanguage,
      uiTheme,
      uiAccent,
      grantPower,
      startError,
      resumeAllResult,
      draftGeneration: 'gen-parallel-1',
      draftRevision: 0,
      listeners: [],
      requests: [],
      optionalSites: { gemini: true, claude: true },
    };
    globalThis.__parallelMock = mock;
    const notify = (key, oldValue, newValue, area = 'local') => {
      for (const listener of mock.listeners) {
        listener({ [key]: { oldValue: structuredClone(oldValue), newValue: structuredClone(newValue) } }, area);
      }
    };
    globalThis.chrome = {
      runtime: {
        id: 'ext-parallel-test',
        getURL: resource => 'https://ui-fixture.invalid/' + resource,
        getManifest: () => ({ version: '6.2.0' }),
        onMessage: { addListener() {} },
        async sendMessage(message) {
          mock.requests.push(structuredClone(message));
          if (message.type === 'GET_STATE') {
            const payload = {
              ok: true,
              configAvailable: true,
              config: structuredClone(mock.config),
              draftGeneration: mock.draftGeneration,
              draftRevision: mock.draftRevision,
              job: structuredClone(mock.job),
              activeTaskId: mock.activeTaskId,
              maxTasks: mock.maxTasks,
              availableTargets: structuredClone(mock.availableTargets),
              optionalSites: structuredClone(mock.optionalSites),
              logs: structuredClone(mock.logs),
              deliveryDiagnostics: structuredClone(mock.deliveryDiagnostics),
            };
            if (mock.tasks !== undefined) payload.tasks = structuredClone(mock.tasks);
            return payload;
          }
          if (message.type === 'SAVE_DRAFT') {
            mock.config = structuredClone(message.config);
            mock.draftRevision += 1;
            return { ok: true, draftGeneration: mock.draftGeneration, draftRevision: mock.draftRevision };
          }
          if (message.type === 'PREPARE_START') return { ok: true, startToken: 'tok-1' };
          if (message.type === 'CANCEL_START') return { ok: true };
          if (message.type === 'START' && message.parallel === true) {
            if (mock.startError) return { ok: false, error: mock.startError };
            const newId = `task-tab-${message.tabId}`;
            const created = {
              id: newId,
              tabId: message.tabId,
              url: message.targetUrl,
              title: (mock.availableTargets.find(t => t.id === message.tabId)?.title) || 'Parallel Tab',
              enabled: true,
              phase: 'idle',
              needsAttention: false,
              nextAt: Date.now() + message.config.intervalMinutes * 60_000,
              sentCount: 0,
              manualSentCount: 0,
              intervalMinutes: message.config.intervalMinutes,
              mode: message.config.mode,
              statusText: 'Running parallel.',
            };
            if (!Array.isArray(mock.tasks)) mock.tasks = mock.job ? [structuredClone(mock.job)] : [];
            mock.tasks.push(created);
            return { ok: true, job: structuredClone(created), tasks: structuredClone(mock.tasks) };
          }
          if (message.type === 'SELECT_ACTIVE_TASK') {
            mock.activeTaskId = message.taskId;
            if (Array.isArray(mock.tasks)) {
              const found = mock.tasks.find(t => t.id === message.taskId);
              if (found) mock.job = structuredClone(found);
            }
            return { ok: true, activeTaskId: mock.activeTaskId };
          }
          if (message.type === 'PAUSE_TASK') {
            if (Array.isArray(mock.tasks)) {
              const found = mock.tasks.find(t => t.id === message.taskId);
              if (found) { found.enabled = false; found.phase = 'idle'; found.nextAt = null; }
            }
            return { ok: true };
          }
          if (message.type === 'RESUME_TASK') {
            if (Array.isArray(mock.tasks)) {
              const found = mock.tasks.find(t => t.id === message.taskId);
              if (found) { found.enabled = true; found.phase = 'idle'; found.nextAt = Date.now() + 60_000; }
            }
            return { ok: true };
          }
          if (message.type === 'REMOVE_TASK') {
            if (Array.isArray(mock.tasks)) {
              mock.tasks = mock.tasks.filter(t => t.id !== message.taskId);
              if (mock.activeTaskId === message.taskId) {
                mock.activeTaskId = mock.tasks[0]?.id || null;
                mock.job = mock.tasks[0] ? structuredClone(mock.tasks[0]) : null;
              }
            }
            return { ok: true };
          }
          if (message.type === 'PAUSE_ALL') {
            if (Array.isArray(mock.tasks)) {
              for (const t of mock.tasks) { t.enabled = false; t.phase = 'idle'; t.nextAt = null; }
            }
            if (mock.job) mock.job.enabled = false;
            return { ok: true };
          }
          if (message.type === 'RESUME_ALL') {
            if (mock.resumeAllResult) return structuredClone(mock.resumeAllResult);
            const resumed = [];
            if (Array.isArray(mock.tasks)) {
              for (const t of mock.tasks) {
                if (!t.enabled) { t.enabled = true; t.nextAt = Date.now() + 60_000; resumed.push(t.id); }
              }
            }
            return { ok: true, resumed, skipped: [] };
          }
          if (message.type === 'CLEAR_DATA') {
            mock.tasks = [];
            mock.job = null;
            mock.activeTaskId = null;
            return { ok: true };
          }
          return { ok: true };
        },
      },
      storage: {
        onChanged: { addListener(listener) { mock.listeners.push(listener); } },
        session: { async get() { return { diagnosticsHealth: null }; } },
        local: {
          async get(keys) {
            const out = {};
            const list = typeof keys === 'string' ? [keys] : (Array.isArray(keys) ? keys : []);
            for (const key of list) out[key] = structuredClone(mock[key]);
            return out;
          },
          async set(values) {
            for (const [key, value] of Object.entries(values)) {
              const old = mock[key];
              mock[key] = structuredClone(value);
              notify(key, old, value, 'local');
            }
          },
        },
      },
      permissions: {
        async contains(query) {
          if (Array.isArray(query?.permissions) && query.permissions.includes('power')) return Boolean(mock.grantPower);
          return false;
        },
        async request() { return Boolean(mock.grantPower); },
      },
      tabs: {
        async query() { return structuredClone(mock.availableTargets.slice(0, 1)); },
        async create() { return { id: 999 }; },
      },
    };
    for (const event of ['onCreated', 'onUpdated', 'onRemoved', 'onReplaced']) {
      chrome.tabs[event] = { addListener() {} };
    }
  }, { config, job, tasks, activeTaskId, maxTasks, availableTargets, uiLanguage, uiTheme, uiAccent, grantPower, startError, resumeAllResult });

  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  const url = new URL('https://ui-fixture.invalid/popup.html');
  if (full) url.searchParams.set('view', 'full');
  await page.goto(url.href);
  await page.waitForFunction(() => document.querySelector('#parallelTasksCard') !== null && document.querySelector('#targetSelect') !== null);
  await page.waitForFunction(() => !document.querySelector('#toggleParallelAddBtn').disabled || document.querySelector('#parallelTasksCount')?.textContent?.startsWith('8') || document.querySelector('#parallelTasksTitle')?.textContent?.includes('8 total'));
  return { page, context, errors };
}

async function assertNoOverflow(page, label) {
  const result = await page.evaluate(() => {
    const docOverflow = Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth);
    const bodyOverflow = Math.max(0, document.body.scrollWidth - document.body.clientWidth);
    const card = document.querySelector('#parallelTasksCard');
    const cardRect = card?.getBoundingClientRect();
    const list = document.querySelector('#parallelTaskList');
    const listStyle = list && !list.hidden ? getComputedStyle(list) : null;
    const clipped = [...document.querySelectorAll('#parallelTasksCard button, #parallelTasksCard select')]
      .filter(el => el.getClientRects().length > 0)
      .filter(el => {
        const r = el.getBoundingClientRect();
        return r.left < -1 || r.right > innerWidth + 1 || (cardRect && r.right > cardRect.right + 1.5);
      })
      .map(el => el.id || el.textContent?.trim());
    return {
      docOverflow,
      bodyOverflow,
      clipped,
      listOverflowX: listStyle?.overflowX || null,
      listMaxHeight: listStyle?.maxHeight || null,
    };
  });
  assert.equal(result.docOverflow, 0, `${label} document horizontal overflow: ${JSON.stringify(result)}`);
  assert.equal(result.bodyOverflow, 0, `${label} body horizontal overflow: ${JSON.stringify(result)}`);
  assert.deepEqual(result.clipped, [], `${label} clipped controls: ${JSON.stringify(result)}`);
  if (result.listOverflowX) assert.equal(result.listOverflowX, 'hidden', `${label} list overflow-x must be hidden`);
  if (result.listMaxHeight) assert.equal(result.listMaxHeight, '220px', `${label} list max-height must be 220px`);
}

async function saveShot(page, name) {
  if (!screenshotDir) return;
  await fs.mkdir(screenshotDir, { recursive: true });
  await page.screenshot({ path: path.join(screenshotDir, name), fullPage: false });
}

try {
  // 1. Compact mode, graceful fallback when state.tasks is absent, support & whats-new links intact
  {
    const runningJob = {
      ...structuredClone(baseConfig),
      id: 'legacy-running-1',
      tabId: 41,
      url: 'https://chatgpt.com/dots/home',
      title: 'Dot Main Workspace',
      enabled: true,
      phase: 'idle',
      intervalMinutes: 45,
      prompt: 'RUNNING-JOB-PROMPT',
      nextAt: Date.now() + 9 * 60_000,
    };
    const { page, context, errors } = await createPage({
      full: false,
      job: runningJob,
      tasks: undefined,
      availableTargets: [
        { id: 41, title: 'Dot Main Workspace', url: 'https://chatgpt.com/dots/home' },
        { id: 42, title: 'Gemini Research Thread', url: 'https://gemini.google.com/app/abc' },
        { id: null, title: 'Null Tab Should Ignore', url: 'https://claude.ai/chat/null' },
        { id: 99, title: 'Unsupported', url: 'https://example.com/' },
      ],
    });
    try {
      assert.equal(await page.locator('#parallelTasksTitle').textContent(), 'Parallel tabs');
      assert.equal(await page.locator('#parallelTasksCount').textContent(), '1 / 8');
      assert.equal(await page.locator('#parallelAddRow').isVisible(), false);
      assert.equal(await page.locator('#parallelTaskList').isVisible(), false);
      assert.equal(await page.locator('#pauseAllTasksBtn').isVisible(), false);
      assert.equal(await page.locator('#resumeAllTasksBtn').isVisible(), false);
      // Preserve existing #targetSelect and #start invariants!
      assert.equal(await page.locator('#targetSelect').isDisabled(), true);
      assert.equal(await page.locator('#start').isVisible(), false);
      // Links intact in footer and settings
      assert.equal(await page.locator('footer a[href="support.html"]').count(), 1);
      assert.equal(await page.locator('footer a[href="whats-new.html"]').textContent(), "What's new · Support");
      await page.locator('#tab-settings').click();
      assert.equal(await page.locator('#panel-settings a[href="support.html"]').count(), 1);
      assert.equal(await page.locator('#panel-settings a[href="whats-new.html"]').textContent(), "What's new · Support");
      await page.locator('#tab-task').click();

      // Zero CJK in EN mode across parallel card, settings entry, and footer
      assert.equal(/[\u4e00-\u9fff]/.test(await page.locator('#parallelTasksCard').innerText()), false);
      assert.equal(/[\u4e00-\u9fff]/.test(await page.locator('footer').innerText()), false);
      await saveShot(page, 'ws2-popup-compact-650x585-en-light.png');

      // Opening inline drawer works while active task is running, filters bound/null/unsupported tabs
      await page.locator('#toggleParallelAddBtn').click();
      assert.equal(await page.locator('#parallelAddRow').isVisible(), true);
      const optionValues = await page.locator('#parallelTargetSelect option').evaluateAll(opts => opts.map(o => o.value));
      assert.deepEqual(optionValues, ['42'], 'must include only unbound integer-ID supported tabs');
      assert.equal(await page.locator('#addParallelTaskBtn').isDisabled(), false);

      // Sends draftConfig directly (intervalMinutes: 15, SYNTHETIC-DRAFT-PROMPT-ONLY), NOT runningJob (45, RUNNING-JOB-PROMPT)!
      await page.locator('#addParallelTaskBtn').click();
      await page.waitForFunction(() => __parallelMock.requests.some(r => r.type === 'START' && r.parallel === true));
      const startReq = await page.evaluate(() => __parallelMock.requests.find(r => r.type === 'START' && r.parallel === true));
      assert.equal(startReq.tabId, 42);
      assert.equal(startReq.targetUrl, 'https://gemini.google.com/app/abc');
      assert.equal(startReq.config.intervalMinutes, 15, 'must clone draftConfig, not form-displayed runningJob');
      assert.equal(startReq.config.prompt, 'SYNTHETIC-DRAFT-PROMPT-ONLY');
      assert.equal(await page.locator('#parallelAddRow').isVisible(), false);
      assert.equal(await page.locator('#parallelTaskList').isVisible(), true);
      await assertNoOverflow(page, 'compact->2 tasks 650x585');
      assert.deepEqual(errors, []);
      pass('Compact header, graceful missing-tasks fallback, preserved #targetSelect/#start invariants, links, unbound filter, and draftConfig clone.');
    } finally { await context.close(); }
  }

  // 2. Empty draftConfig prompt error & zero unbound tabs helper & power denial handling & backend error
  {
    const runningJob = {
      ...structuredClone(baseConfig),
      id: 'running-1',
      tabId: 41,
      url: 'https://chatgpt.com/c/one',
      title: 'ChatGPT Active',
      enabled: true,
      phase: 'idle',
      prompt: 'NONEMPTY-RUNNING-PROMPT',
      nextAt: Date.now() + 60_000,
    };
    const emptyDraft = { ...structuredClone(baseConfig), prompt: '', keepAwake: true };
    const { page, context, errors } = await createPage({
      full: false,
      config: emptyDraft,
      job: runningJob,
      tasks: [runningJob],
      availableTargets: [
        { id: 41, title: 'ChatGPT Active', url: 'https://chatgpt.com/c/one' },
        { id: 43, title: 'Claude Draft Check', url: 'https://claude.ai/chat/c3' },
      ],
      grantPower: false,
    });
    try {
      await page.locator('#toggleParallelAddBtn').click();
      await page.locator('#addParallelTaskBtn').click();
      assert.equal(await page.locator('#parallelFeedback').isVisible(), true);
      assert.equal(await page.locator('#parallelFeedback').evaluate(el => el.classList.contains('error')), true);
      assert.match(await page.locator('#parallelFeedback').textContent(), /Enter or import a prompt in Prompts/);
      assert.equal(await page.evaluate(() => __parallelMock.requests.some(r => r.type === 'START')), false);
      assert.deepEqual(errors, []);
      pass('Inline error in #parallelFeedback when draftConfig prompt is empty (even if running job has a prompt).');
    } finally { await context.close(); }
  }
  {
    const runningJob = {
      ...structuredClone(baseConfig),
      id: 'only-bound',
      tabId: 41,
      url: 'https://chatgpt.com/c/one',
      title: 'Only Tab',
      enabled: true,
      phase: 'idle',
      nextAt: Date.now() + 60_000,
    };
    const { page, context } = await createPage({
      config: baseConfig,
      job: runningJob,
      tasks: [runningJob],
      availableTargets: [{ id: 41, title: 'Only Tab', url: 'https://chatgpt.com/c/one' }],
    });
    try {
      await page.locator('#toggleParallelAddBtn').click();
      assert.equal(await page.locator('#parallelAddControls').isVisible(), false);
      assert.equal(await page.locator('#parallelAddEmpty').isVisible(), true);
      assert.equal(await page.locator('#parallelAddEmpty').textContent(), 'Open another ChatGPT, Gemini, or Claude tab to add it here.');
      assert.equal(await page.locator('#addParallelTaskBtn').isDisabled(), true);
      pass('Zero unbound tabs shows concise helper message and disables Start parallel tab.');
    } finally { await context.close(); }
  }
  {
    const { page, context } = await createPage({
      config: { ...structuredClone(baseConfig), keepAwake: true },
      job: { ...structuredClone(baseConfig), id: 't1', tabId: 41, url: 'https://chatgpt.com/c/1', title: 'T1', enabled: true, phase: 'idle', nextAt: Date.now() + 60_000 },
      tasks: [{ ...structuredClone(baseConfig), id: 't1', tabId: 41, url: 'https://chatgpt.com/c/1', title: 'T1', enabled: true, phase: 'idle', nextAt: Date.now() + 60_000 }],
      availableTargets: [
        { id: 41, title: 'T1', url: 'https://chatgpt.com/c/1' },
        { id: 42, title: 'T2', url: 'https://claude.ai/chat/2' },
      ],
      grantPower: false,
    });
    try {
      await page.locator('#toggleParallelAddBtn').click();
      await page.locator('#addParallelTaskBtn').click();
      await page.waitForFunction(() => __parallelMock.requests.some(r => r.type === 'START' && r.parallel === true));
      const req = await page.evaluate(() => __parallelMock.requests.find(r => r.type === 'START' && r.parallel === true));
      assert.equal(req.config.keepAwake, false, 'denied power permission must clear keepAwake on cloned config');
      assert.match(await page.locator('#parallelFeedback').textContent(), /without keep-awake permission/);
      pass('Denied power permission gracefully starts parallel tab with keepAwake=false and reports inline.');
    } finally { await context.close(); }
  }
  {
    const { page, context } = await createPage({
      config: baseConfig,
      job: { ...structuredClone(baseConfig), id: 't1', tabId: 41, url: 'https://chatgpt.com/c/1', title: 'T1', enabled: true, phase: 'idle', nextAt: Date.now() + 60_000 },
      tasks: [{ ...structuredClone(baseConfig), id: 't1', tabId: 41, url: 'https://chatgpt.com/c/1', title: 'T1', enabled: true, phase: 'idle', nextAt: Date.now() + 60_000 }],
      availableTargets: [
        { id: 41, title: 'T1', url: 'https://chatgpt.com/c/1' },
        { id: 42, title: 'T2', url: 'https://gemini.google.com/app/2' },
      ],
      startError: 'Maximum 8 parallel tabs reached.',
    });
    try {
      await page.locator('#toggleParallelAddBtn').click();
      await page.locator('#addParallelTaskBtn').click();
      await page.waitForFunction(() => document.querySelector('#parallelFeedback')?.textContent?.includes('Maximum 8 parallel tabs'));
      assert.equal(await page.locator('#parallelFeedback').evaluate(el => el.classList.contains('error')), true);
      pass('Backend START error surfaces inline inside #parallelFeedback.');
    } finally { await context.close(); }
  }

  // 3. Multi-tab view: 4 sites, statuses, live countdowns, row actions, Pause all / Resume all, EN/zh_CN/EN, screenshots & 0px overflow
  const makeFourTasks = () => {
    const now = Date.now();
    return [
      { id: 't-dot', tabId: 11, url: 'https://chatgpt.com/dots/home', title: '设置 · Dot Build & Verification Pipeline Long Title', siteKind: 'dot', enabled: true, phase: 'idle', needsAttention: false, nextAt: now + 125_000, sentCount: 4, manualSentCount: 0, intervalMinutes: 20, mode: 'repeat', statusText: 'Monitoring workspace.' },
      { id: 't-gpt', tabId: 12, url: 'https://chatgpt.com/c/alpha', title: 'ChatGPT Code Review Session Alpha', siteKind: 'chatgpt', enabled: true, phase: 'sending', needsAttention: false, nextAt: now + 30_000, lastRunAt: now - 12_000, sentCount: 2, manualSentCount: 0, intervalMinutes: 15, mode: 'repeat', statusText: 'Sending prompt.' },
      { id: 't-gem', tabId: 13, url: 'https://gemini.google.com/app/beta', title: 'Gemini MCP Architecture Notes', siteKind: 'gemini', enabled: true, phase: 'waiting', needsAttention: true, nextAt: now + 240_000, sentCount: 1, manualSentCount: 0, intervalMinutes: 30, mode: 'repeat', statusText: 'Waiting for check.' },
      { id: 't-cld', tabId: 14, url: 'https://claude.ai/chat/gamma', title: 'Claude Documentation Draft', siteKind: 'claude', enabled: false, phase: 'idle', needsAttention: false, nextAt: null, sentCount: 0, manualSentCount: 0, intervalMinutes: 20, mode: 'repeat', statusText: 'Paused.' },
    ];
  };

  {
    const four = makeFourTasks();
    const { page, context, errors } = await createPage({
      full: true,
      viewport: { width: 1280, height: 820 },
      uiLanguage: 'en',
      uiTheme: 'light',
      uiAccent: 'ikb',
      job: four[0],
      tasks: four,
      activeTaskId: 't-dot',
      availableTargets: [
        { id: 11, title: four[0].title, url: four[0].url },
        { id: 12, title: four[1].title, url: four[1].url },
        { id: 13, title: four[2].title, url: four[2].url },
        { id: 14, title: four[3].title, url: four[3].url },
        { id: 15, title: 'ChatGPT Extra Unbound Tab', url: 'https://chatgpt.com/c/extra' },
      ],
      resumeAllResult: { ok: true, resumed: ['t-cld'], skipped: [{ id: 't-gem', reason: 'needs-check' }] },
    });
    try {
      assert.equal(await page.locator('#parallelTasksTitle').textContent(), 'Active tabs (3 running / 4 total · max 8)');
      assert.equal(await page.locator('#parallelTasksCount').isVisible(), false);
      assert.equal(await page.locator('#parallelTaskList .parallel-task-row').count(), 4);
      assert.deepEqual(
        await page.locator('.parallel-site-badge').allTextContents(),
        ['Dot', 'ChatGPT', 'Gemini', 'Claude'],
      );
      assert.deepEqual(
        await page.locator('.parallel-status-chip').allTextContents(),
        ['Running', 'Sending', 'Needs check', 'Paused'],
      );
      const cdTexts = await page.locator('.parallel-task-countdown').allTextContents();
      assert.match(cdTexts[0], /^\d{2}:\d{2}$/);
      assert.match(cdTexts[1], /^\d{2}:\d{2}$/);
      assert.equal(cdTexts[3], '--:--');
      const fvn = await page.locator('.parallel-task-countdown').first().evaluate(el => getComputedStyle(el).fontVariantNumeric);
      assert.match(fvn, /tabular-nums/);
      assert.equal(await page.locator('#parallelTasksCard').evaluate(el => el.innerText.includes('设置 · Dot')), true, 'user tab title preserved verbatim');

      // Ensure EN controls have zero CJK (excluding the user title we intentionally seeded with 设置)
      const enControlText = await page.evaluate(() => [
        document.querySelector('#parallelTasksTitle')?.textContent || '',
        document.querySelector('#pauseAllTasksBtn')?.textContent || '',
        document.querySelector('#resumeAllTasksBtn')?.textContent || '',
        document.querySelector('#toggleParallelAddBtn')?.textContent || '',
        ...[...document.querySelectorAll('.parallel-site-badge, .parallel-status-chip, .parallel-task-actions button')].map(el => el.textContent || ''),
      ].join(' '));
      assert.equal(/[\u4e00-\u9fff]/.test(enControlText), false, `EN parallel UI controls leaked CJK: ${enControlText}`);

      // Verify layout across 1280x820, 650x585, and 380x700 + all 4 accents
      for (const accent of ['ikb', 'safety-orange', 'lemon-green', 'lemon']) {
        await page.evaluate(a => {
          chrome.storage.local.set({ uiAccent: a });
        }, accent);
        await assertNoOverflow(page, `1280x820 accent=${accent}`);
      }
      await page.evaluate(() => chrome.storage.local.set({ uiAccent: 'ikb' }));
      await page.waitForFunction(() => document.documentElement.dataset.accent === 'ikb');
      await page.waitForTimeout(220);
      await saveShot(page, 'ws2-parallel-1280x820-en-light.png');

      await page.setViewportSize({ width: 650, height: 585 });
      await page.waitForTimeout(220);
      await assertNoOverflow(page, '650x585 EN light');
      await saveShot(page, 'ws2-parallel-650x585-en-light.png');

      await page.setViewportSize({ width: 380, height: 700 });
      await page.evaluate(() => chrome.storage.local.set({ uiTheme: 'dark' }));
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
      await page.waitForTimeout(220);
      await assertNoOverflow(page, '380x700 EN dark');
      await saveShot(page, 'ws2-parallel-380x700-en-dark.png');

      // Switch to zh_CN and verify localized chrome + preserved user title
      await page.setViewportSize({ width: 1280, height: 820 });
      await page.evaluate(() => chrome.storage.local.set({ uiTheme: 'light', uiLanguage: 'zh_CN' }));
      await page.waitForFunction(() => document.querySelector('#parallelTasksTitle')?.textContent?.includes('活跃标签页'));
      await page.waitForTimeout(220);
      assert.equal(await page.locator('#parallelTasksTitle').textContent(), '活跃标签页（运行 3 / 共 4 · 最多 8）');
      assert.deepEqual(
        await page.locator('.parallel-status-chip').allTextContents(),
        ['运行中', '发送中', '需检查', '已暂停'],
      );
      assert.equal(await page.locator('#pauseAllTasksBtn').textContent(), '全部暂停');
      assert.equal(await page.locator('#resumeAllTasksBtn').textContent(), '全部继续');
      await assertNoOverflow(page, '1280x820 zh_CN light');
      await saveShot(page, 'ws2-parallel-1280x820-zh-light.png');

      // Switch back to EN and check row interactions
      await page.evaluate(() => chrome.storage.local.set({ uiLanguage: 'en' }));
      await page.waitForFunction(() => document.querySelector('#parallelTasksTitle')?.textContent?.includes('Active tabs'));
      await page.locator('.parallel-task-row[data-task-id="t-gem"] .parallel-task-main').click();
      await page.waitForFunction(() => __parallelMock.requests.some(r => r.type === 'SELECT_ACTIVE_TASK' && r.taskId === 't-gem'));

      await page.locator('.parallel-task-row[data-task-id="t-dot"] .parallel-task-actions button').first().click();
      await page.waitForFunction(() => __parallelMock.requests.some(r => r.type === 'PAUSE_TASK' && r.taskId === 't-dot'));

      await page.locator('.parallel-task-row[data-task-id="t-cld"] .parallel-task-actions button').first().click();
      await page.waitForFunction(() => __parallelMock.requests.some(r => r.type === 'RESUME_TASK' && r.taskId === 't-cld'));

      await page.locator('#pauseAllTasksBtn').click();
      await page.waitForFunction(() => __parallelMock.requests.some(r => r.type === 'PAUSE_ALL'));

      await page.locator('#resumeAllTasksBtn').click();
      await page.waitForFunction(() => __parallelMock.requests.some(r => r.type === 'RESUME_ALL'));
      assert.equal(await page.locator('#parallelFeedback').textContent(), 'Resumed 1; skipped 1.');

      await page.locator('.parallel-task-row[data-task-id="t-gem"] .parallel-remove-btn').click();
      await page.waitForFunction(() => __parallelMock.requests.some(r => r.type === 'REMOVE_TASK' && r.taskId === 't-gem'));

      assert.deepEqual(errors, []);
      pass('Multi-tab 4-site view: badges, chips, tabular-nums countdowns, EN/zh_CN/EN, 4 accents, dark/light, 0px overflow at 380/650/1280, and all row/bulk actions.');
    } finally { await context.close(); }
  }

  // 4. Max 8 tasks disables + Add tab and scrolls cleanly inside 220px container
  {
    const now = Date.now();
    const eightTasks = Array.from({ length: 8 }, (_, idx) => ({
      id: `t-${idx + 1}`,
      tabId: 100 + idx,
      url: `https://chatgpt.com/c/long-session-${idx + 1}`,
      title: `Very Long Parallel Conversation Title Number ${idx + 1} Without Breaking Layout`,
      siteKind: ['dot', 'chatgpt', 'gemini', 'claude'][idx % 4],
      enabled: idx < 5,
      phase: idx === 0 ? 'sending' : 'idle',
      needsAttention: idx === 1,
      nextAt: idx < 5 ? now + (idx + 1) * 60_000 : null,
      lastRunAt: idx === 0 ? now - 5_000 : null,
      sentCount: idx,
      manualSentCount: 0,
      intervalMinutes: 15,
      mode: 'repeat',
      statusText: 'OK',
    }));
    const { page, context, errors } = await createPage({
      full: true,
      viewport: { width: 1280, height: 820 },
      job: eightTasks[0],
      tasks: eightTasks,
      availableTargets: [
        ...eightTasks.map(t => ({ id: t.tabId, title: t.title, url: t.url })),
        { id: 999, title: 'Ninth Tab', url: 'https://claude.ai/chat/ninth' },
      ],
    });
    try {
      assert.equal(await page.locator('#parallelTasksTitle').textContent(), 'Active tabs (5 running / 8 total · max 8)');
      assert.equal(await page.locator('#parallelTaskList .parallel-task-row').count(), 8);
      assert.equal(await page.locator('#toggleParallelAddBtn').isDisabled(), true);
      const scrollMetrics = await page.locator('#parallelTaskList').evaluate(el => ({
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        overflowY: getComputedStyle(el).overflowY,
        overflowX: getComputedStyle(el).overflowX,
      }));
      assert.equal(scrollMetrics.overflowY, 'auto');
      assert.equal(scrollMetrics.overflowX, 'hidden');
      assert.ok(scrollMetrics.scrollHeight > scrollMetrics.clientHeight, '8 rows must scroll vertically inside 220px');
      await assertNoOverflow(page, '8 tasks 1280x820');
      assert.deepEqual(errors, []);
      pass('Max 8 tasks disables + Add tab and scrolls vertically inside max-height 220px with zero horizontal overflow.');
    } finally { await context.close(); }
  }

  console.log(`\n${checks.length}/${checks.length} parallel tabs UI scenarios passed.`);
} finally {
  await browser.close();
}
