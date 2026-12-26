// Run from the repo: node tests/manual/pressure-dom.mjs BASE_COMMIT
// One loopback page, six synthetic documents per variant; no real provider, tokens or extension API.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { freemem } from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const base = process.argv[2];
if (!/^[0-9a-f]{7,40}$/.test(base ?? '')) throw new Error('Pass a trusted base commit hash.');
if (freemem() < 1536 * 1024 ** 2) throw new Error('Insufficient memory headroom; defer this test.');
const scripts = [
  execFileSync('git', ['show', base + ':content.js'], { cwd: root, encoding: 'utf8' }),
  readFileSync(new URL('../../content.js', import.meta.url), 'utf8'),
];

function frame() {
  let listener;
  const mock = { runtime: {
    id: 'offline-pressure-test',
    sendMessage: async () => null,
    onMessage: { addListener(fn) { listener = fn; }, removeListener() {} },
  } };
  Object.defineProperty(document, 'visibilityState', { value: 'hidden' });
  const container = document.createElement('main');
  document.body.append(container);
  container.innerHTML = '<article><p>Sample</p><code>test</code><b>reply</b></article>'.repeat(600);
  const calls = { tags: 0, selectors: 0, receipts: 0, ms: 0 };
  for (const [method, key] of [['getElementsByTagName', 'tags'], ['querySelectorAll', 'selectors']]) {
    const native = document[method].bind(document);
    document[method] = (...args) => { calls[key]++; return native(...args); };
  }
  return { mock, measure() {
    calls.tags = calls.selectors = 0;
    for (let i = 0; i < 5; i++) {
      container.append(document.createElement('article'));
      const start = performance.now();
      listener({ type: 'AC_PERF_PING', metricsOnly: true, hostPressureUntil: Date.now() + 300000 },
        {}, res => { if (res?.ok && res.sample.visibilityState === 'hidden') calls.receipts++; });
      calls.ms += performance.now() - start;
    }
    return calls;
  } };
}

async function run() {
  const pre = document.querySelector('pre');
  for (const [idx, variant] of ['baseline', 'candidate'].entries()) {
    const frames = Array.from({ length: 6 }, () => document.createElement('iframe'));
    try {
      const results = await Promise.all(frames.map(f => new Promise((resolve, reject) => {
        f.hidden = true;
        f.onload = () => {
          try { resolve(f.contentWindow.fixture.measure()); } catch (error) { reject(error); }
        };
        f.srcdoc = '<!doctype html><body><script>window.fixture=(' + frame.toString()
          + ')();((chrome)=>{' + scripts[idx] + '\n})(fixture.mock);<\/script>';
        document.body.append(f);
      })));
      const sum = key => results.reduce((n, row) => n + row[key], 0);
      pre.textContent += [variant, sum('receipts'), sum('tags'), sum('selectors'), sum('ms').toFixed(2)].join(' ') + '\n';
    } finally {
      frames.forEach(f => f.remove());
    }
  }
  pre.textContent += 'Done';
}

const path = '/' + randomUUID();
const server = createServer((req, res) => {
  if (req.method !== 'GET' || req.url !== path || req.headers.host !== '127.0.0.1:' + server.address().port) {
    res.writeHead(404).end();
    return;
  }
  const encoded = JSON.stringify(scripts).replaceAll('<', '\\u003c');
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close',
    'Content-Security-Policy': "default-src 'none'; frame-src 'self'; script-src 'unsafe-inline'; frame-ancestors 'none'",
  });
  res.end('<!doctype html><title>Agent Continue DOM comparison</title><pre>version replies tagReads selectorReads elapsedMs\n</pre>'
    + '<script>const scripts=' + encoded + ';' + frame.toString() + ';(' + run.toString()
    + ')().catch(e=>document.querySelector("pre").textContent+=e.message);</script>');
  server.close();
});
server.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:' + server.address().port + path));
setTimeout(() => server.close(), 90000).unref();
