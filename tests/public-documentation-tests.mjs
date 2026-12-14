import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildActivityExport } from '../activity-export.js';
import { createDeliveryTrace } from '../delivery-diagnostics.js';
import { PACKAGE_FILES } from '../native/bootstrap/payload-layout.mjs';

const read = name => fs.readFileSync(new URL('../' + name, import.meta.url), 'utf8');
const disclosureFiles = ['PRIVACY.md', 'README.md', 'README.zh-CN.md', 'docs/STORE-LISTING.en.md'];
const packageSource = read('scripts/package.py');
const packageFiles = JSON.parse(read('package.json')).files;

function literalTuple(name) {
  const body = packageSource.match(new RegExp(`^${name} = \\(([\\s\\S]*?)^\\)`, 'm'))?.[1];
  assert.ok(body, `Missing package tuple: ${name}`);
  return [...body.matchAll(/"([^"\n]+)"/g)].map(match => match[1]);
}

const extensionFiles = new Set([...literalTuple('RUNTIME_FILES'), ...literalTuple('PUBLIC_DOCS')]);
const bootstrapFiles = new Set(PACKAGE_FILES.map(name => 'native/bootstrap/' + name));
const npmContains = name => ['package.json', 'README.md', 'LICENSE'].includes(name) ||
  packageFiles.some(entry => entry.endsWith('/') ? name.startsWith(entry) : name === entry);

test('the Store review source and both readmes point to the same current listing', () => {
  const item = /https:\/\/chromewebstore\.google\.com\/detail\/(?:[\w-]+\/)?([a-p]{32})(?![\w-])/g;
  const listedItems = name => [...new Set(Array.from(read(name).matchAll(item), match => match[1]))];
  const reviewItems = listedItems('docs/STORE-LISTING.en.md');
  assert.equal(reviewItems.length, 1, 'The review source should link only the current public item');
  for (const name of ['README.md', 'README.zh-CN.md']) {
    assert.deepEqual(listedItems(name), reviewItems, `${name} points to a different item`);
  }
});

for (const name of disclosureFiles) {
  test(`${name} describes schema 7 without rewriting historical schema 3`, () => {
    const text = read(name);
    assert.ok(/schema 7/i.test(text), `${name} must describe the current schema 7`);
    for (const line of text.split(/\r?\n/)) {
      if (/schema 3|version: 3/i.test(line)) {
        assert.match(line, /v2\.2\.[01]|historical/i, 'Schema 3 must be explicitly historical');
      }
    }
  });
}

test('privacy disclosure names the actual default and opt-in report fields', () => {
  const policy = read('PRIVACY.md');
  for (const includeTimestamps of [false, true]) {
    const report = buildActivityExport({ logs: [{ at: 100, event: 'sent' }],
      extensionVersion: '3.0.0', now: 200, includeTimestamps });
    assert.equal(report.version, 7);
    for (const key of [...Object.keys(report), ...Object.keys(report.logs[0])]) {
      assert.ok(policy.includes('`' + key + '`') || policy.includes('`logs[].' + key + '`'),
        `Undisclosed report field: ${key}`);
    }
    assert.ok(policy.includes(report.format));
    assert.ok(policy.includes(report.timestampMode));
  }
  assert.match(policy, /relative.*(?:identify|activity)/i);
  assert.match(policy, /not.*guarantee anonymity/i);
});

test('privacy and listing disclose actual timing-probe fields and enums', () => {
  const policy = read('PRIVACY.md');
  const listing = read('docs/STORE-LISTING.en.md').split('## Detailed Review Reference (Not Store Copy)')[1].split('## Permission Justifications')[0];
  for (const kind of ['authorization', 'page-timers']) {
    for (const status of ['result', 'invalid-result', 'api-rejected', 'watchdog-expired']) {
      const report = buildActivityExport({ now: 200, extensionVersion: '3.0.0', logs: [{ at: 100,
        event: 'timing-diagnostics', diagnostic: { code: 'timing-probe', kind, status,
          durationMs: 120001, firstMs: 1.5, hidden: true, ok: false, allowed: false } }] });
      const detail = report.logs[0].diagnostic;
      assert.equal(detail.durationMs, 120001);
      assert.equal(detail.firstMs, 2);
      for (const key of Object.keys(detail)) {
        assert.ok(policy.includes('`' + key + '`'), `Undisclosed timing field: ${key}`);
        assert.ok(listing.includes(key), `Missing Store timing field: ${key}`);
      }
      for (const value of [detail.code, detail.kind, detail.status]) {
        assert.ok(policy.includes('`' + value + '`'), `Undisclosed timing enum: ${value}`);
      }
    }
  }
  for (const name of ['README.md', 'README.zh-CN.md']) {
    const text = read(name);
    for (const field of ['timing-probe', 'kind', 'status', 'durationMs', 'firstMs', 'hidden', 'ok', 'allowed']) {
      assert.ok(text.includes(field), `${name} omits timing metadata: ${field}`);
    }
  }
});

test('pre-send wait fields are disclosed without implying elapsed time or submission', () => {
  const report = buildActivityExport({ extensionVersion: '3.2.1', now: 200, deliveries: [createDeliveryTrace(1, 100)] });
  const [delivery] = report.deliveries;
  assert.equal(delivery.counters.preSubmitTransportBackoffs, 0);
  assert.equal(delivery.timings.maxPreSubmitTransportBackoffMs, 0);
  for (const name of ['PRIVACY.md', 'docs/STORE-LISTING.en.md']) {
    const paragraph = read(name).split(/\r?\n/).find(line => line.includes('preSubmitTransportBackoffs'));
    assert.match(paragraph, /scheduled pre-send transport waits/);
    assert.match(paragraph, /longest requested interval in milliseconds .*maxPreSubmitTransportBackoffMs/);
    assert.match(paragraph, /cancelled.*schedul|cancelled.*actual wait duration/);
  }
});

test('execution progress disclosure includes every exported stage and result channel', () => {
  const stages = ['page', 'prepare', 'readiness', 'authorization', 'dispatch', 'receipt'];
  const channels = ['none', 'execute-script', 'extension-message', 'page-readback'];
  for (const name of ['PRIVACY.md', 'docs/STORE-LISTING.en.md']) {
    const paragraph = read(name).split(/\r?\n/).find(line => /Execution diagnostics/.test(line));
    assert.ok(paragraph, `${name} is missing execution progress disclosure`);
    for (const [key, values] of [['stage', stages], ['resultChannel', channels]]) {
      for (const value of values) {
        const report = buildActivityExport({ now: 200, extensionVersion: '3.0.12', logs: [{ at: 100,
          event: 'busy', diagnostic: { code: 'send-not-ready', [key]: value } }] });
        assert.equal(report.logs[0].diagnostic[key], value);
        assert.ok(new RegExp('\\b' + value + '\\b').test(paragraph),
          `${name} omits exported ${key}: ${value}`);
      }
    }
  }
});

test('Windows disclosure distinguishes the local argument audit from tool result history', () => {
  const lines = read('PRIVACY.md').split(/\r?\n/);
  const audit = lines.find(line => line.includes('home/.claude-server-commander/claude_tool_call.log'));
  const history = lines.find(line => line.includes('home/.claude-server-commander/tool-history.jsonl'));
  assert.ok(audit && history && audit !== history, 'Disclose both Desktop Commander records separately');
  assert.match(audit, /unredacted tool arguments/i);
  assert.match(audit, /does not record tool results/i);
  assert.match(audit, /does not prune rotated files/i);
  assert.match(history, /results/i);
  const listing = read('docs/STORE-LISTING.en.md');
  assert.match(listing, /local argument audit log.*unredacted tool arguments/i);
  assert.match(listing, /Telemetry opt-out does not disable these local records/i);
});

test('optional installer download disclosure names every origin and the manual execution boundary', () => {
  for (const name of ['PRIVACY.md', 'docs/STORE-LISTING.en.md']) {
    const text = read(name);
    for (const origin of ['https://github.com', 'https://release-assets.githubusercontent.com',
      'https://objects.githubusercontent.com']) assert.ok(text.includes(origin), `${name} misses ${origin}`);
    assert.match(text, /optional.*(?:host|origin).*permission/i);
    assert.match(text, /(?:explicit|trusted).*click|click.*(?:request|permission)/i);
    assert.match(text, /SHA-256/i);
    assert.match(text, /(?:does not|never).*(?:run|execute).*installer|run.*installer.*yourself/i);
    assert.match(text, /Windows.*(?:confirmation|approval)|manual.*(?:run|execution)/i);
  }
});

const contexts = [
  ['README.md', 'extension ZIP', name => extensionFiles.has(name)],
  ['README.md', 'root npm package', npmContains],
  ['README.zh-CN.md', 'extension ZIP', name => extensionFiles.has(name)],
  ['PRIVACY.md', 'extension ZIP', name => extensionFiles.has(name)],
  ['docs/STORE-LISTING.en.md', 'extension ZIP', name => extensionFiles.has(name)],
  ['native/bootstrap/README.md', 'bootstrap source package', name => bootstrapFiles.has(name)],
];

for (const [name, context, contains] of contexts) {
  test(`${name} has no missing relative file links in the ${context}`, () => {
    const text = read(name);
    const matches = [
      ...text.matchAll(/\]\(([^)\s]+)\)/g),
      ...text.matchAll(/\b(?:src|href)=["']([^"'\s>]+)["']/gi),
    ];
    for (const match of matches) {
      const destination = match[1];
      if (/^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i.test(destination)) continue;
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(name), destination.split(/[?#]/)[0]));
      const line = text.slice(0, match.index).split('\n').length;
      assert.ok(contains(target), `${name}:${line}: ${target} is absent from the ${context}; use a public repository URL`);
    }
  });
}

test('bootstrap documentation makes command-only setup primary and retires custom launchers', () => {
  const text = read('native/bootstrap/README.md');
  const overview = text.slice(0, text.indexOf('Build a reviewable package directory'));
  assert.ok(/\[Windows command installation\]\(#windows-command-installation\)/.test(overview),
    'The overview must link directly to Windows command installation');
  assert.ok(/command-only/i.test(overview), 'The overview must identify command-only delivery');
  const retired = text.split('## Retired Custom Launcher Source')[1];
  assert.ok(retired, 'Legacy launcher sources need a clearly retired section');
  assert.match(retired, /not.*(?:supported|installation route)/i);
  assert.doesNotMatch(text, /Add `-PrepareNative`|add \*\*both\*\* `-PrepareNative -RegisterNative`/);
  assert.doesNotMatch(text, /The package also includes `Build-NativeLauncher\.ps1`/);
});

test('both readmes give the official in-place update path for an already-bound plugin', () => {
  const english = read('README.md');
  assert.match(english, /restart the local MCP host.*Refresh/is, 'English README must give the Refresh step');
  assert.match(english, /new conversation/i, 'the refreshed tool list is only proven in a new conversation');
  assert.match(english, /do not (?:add|re-?register)[^.]{0,80}duplicate/i, 'a metadata update must not add a duplicate connector');
  const chinese = read('README.zh-CN.md');
  assert.ok(chinese.includes('重启本机 MCP 宿主'), 'Chinese README must give the host restart step');
  assert.ok(chinese.includes('刷新'), 'Chinese README must name the Refresh action');
  assert.ok(chinese.includes('重复的自定义 MCP 服务器'), 'Chinese README must forbid a duplicate connector');
});

test('composer guidance discloses prepared-text adoption rather than a retired mismatch stop', () => {
  const priority = read('docs/COMPOSER-PRIORITY.md');
  assert.match(priority, /persistent delivery.*adopt/is);
  assert.match(priority, /approximate.*partial/is);
  assert.match(priority, /does not rewrite the saved prompt/i);
  assert.doesNotMatch(priority, /candidate pauses with `chunk-mismatch`/);
  const english = read('README.md');
  const chinese = read('README.zh-CN.md');
  assert.match(english, /prepared composer text.*adopt/is);
  assert.match(english, /approximate.*partial/is);
  assert.doesNotMatch(english, /two complete chunked passes.*pauses without dispatching/i);
  assert.ok(chinese.includes('采用准备后的输入框文字'));
  assert.ok(chinese.includes('近似或部分匹配'));
  assert.ok(!chinese.includes('两次完整分段均出现相同可见差异时，当前候选会暂停而不提交'));
});
