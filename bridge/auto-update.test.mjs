import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  AUTO_UPDATE_CONTROL_FILENAME,
  AUTO_UPDATE_EVENTS_FILENAME,
  AUTO_UPDATE_STATE_FILENAME,
  compareSemver,
  downloadBounded,
  extractZipAllowlist,
  parseSemver,
  parseSha256Sums,
  readAutoUpdateControl,
  readAutoUpdateState,
  runAutoUpdateCycle,
  selectLatestFormalRelease,
  validateZipEntriesForExtraction,
  writeAutoUpdateState,
} from './auto-update.mjs';
import { REQUIRED_RELEASE_FILES } from './release-manager.mjs';

const NOW = new Date('2026-12-23T04:00:00.000Z');
const CURRENT_VERSION = '5.22.0';
const CURRENT_RELEASE_ID = '5.22.0-aaaaaaaaaaaa';
const CANDIDATE_VERSION = '5.23.0';
const CANDIDATE_RELEASE_ID = '5.23.0-bbbbbbbbbbbb';
const ZIP_NAME = 'agent-continue-windows-bridge.zip';
const SUMS_NAME = 'SHA256SUMS';
const ZIP_SHA = 'a'.repeat(64);
const LATEST_URL = 'https://api.github.com/repos/Spartina-Technology/agent-continue/releases/latest';

function makeTempDir(t, prefix = 'ac-auto-update-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeState(overrides = {}) {
  return {
    schemaVersion: 1,
    generation: 0,
    lastCheckAt: null,
    lastResult: null,
    latestVersion: null,
    stagedReleaseId: null,
    activeReleaseId: CURRENT_RELEASE_ID,
    lastError: null,
    nextCheckAt: null,
    ...overrides,
  };
}

function makeRelease(version = CANDIDATE_VERSION, overrides = {}) {
  return {
    id: 123,
    tag_name: `v${version}`,
    draft: false,
    prerelease: false,
    assets: [
      {
        name: ZIP_NAME,
        browser_download_url: `https://github.com/Spartina-Technology/agent-continue/releases/download/v${version}/${ZIP_NAME}`,
      },
      {
        name: SUMS_NAME,
        browser_download_url: `https://github.com/Spartina-Technology/agent-continue/releases/download/v${version}/${SUMS_NAME}`,
      },
    ],
    ...overrides,
  };
}

function makeManifest(releaseId, version, overrides = {}) {
  return {
    schemaVersion: 1,
    releaseId,
    version,
    capability: 'immutable-release-v1',
    bundleSha256: ZIP_SHA,
    workspacePolicyVersion: 1,
    stateSchemaVersion: 1,
    autoUpdateAllowMajor: false,
    requiresInstallerUpgrade: false,
    files: {},
    ...overrides,
  };
}

function makeHarness(t, overrides = {}) {
  const installDir = makeTempDir(t);
  const calls = { fetch: [], download: [], extract: [], stage: [], verify: [], labels: [], idle: [], activate: [] };
  let candidateManifest = makeManifest(CANDIDATE_RELEASE_ID, CANDIDATE_VERSION);
  const options = {
    installDir,
    currentReleaseId: CURRENT_RELEASE_ID,
    currentVersion: CURRENT_VERSION,
    stateSchemaVersion: 1,
    now: () => NOW,
    force: false,
    generation: 1,
    env: {},
    tempRoot: path.join(installDir, 'tmp'),
    fetchImpl: async (url, init) => {
      calls.fetch.push({ url, init });
      return new Response(JSON.stringify(makeRelease(candidateManifest.version)), { status: 200, headers: { 'content-type': 'application/json' } });
    },
    downloadImpl: async (url, dest, downloadOptions) => {
      calls.download.push({ url, dest, options: downloadOptions });
      const sums = String(url).endsWith(`/${SUMS_NAME}`);
      const body = sums ? `${ZIP_SHA}  ${ZIP_NAME}\n` : 'synthetic zip bytes';
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, body);
      return {
        bytes: Buffer.byteLength(body),
        sha256: sums ? crypto.createHash('sha256').update(body).digest('hex') : ZIP_SHA,
      };
    },
    extractImpl: async (zipPath, dest, extractOptions) => {
      calls.extract.push({ zipPath, dest, options: extractOptions });
      fs.mkdirSync(dest, { recursive: true });
      return { entries: [] };
    },
    stageRelease: async stageOptions => {
      calls.stage.push(stageOptions);
      return {
        ok: true,
        releaseId: candidateManifest.releaseId,
        releaseDir: path.join(installDir, 'releases', candidateManifest.releaseId),
        manifest: candidateManifest,
        manifestSha256: 'c'.repeat(64),
      };
    },
    verifyStagedRelease: async verifyOptions => {
      calls.verify.push(verifyOptions);
      const current = verifyOptions.releaseId === CURRENT_RELEASE_ID;
      const releaseId = current ? CURRENT_RELEASE_ID : candidateManifest.releaseId;
      const version = current ? CURRENT_VERSION : candidateManifest.version;
      return {
        ok: true,
        releaseId,
        releaseDir: path.join(installDir, 'releases', releaseId),
        manifest: current ? makeManifest(releaseId, version) : candidateManifest,
        mcpEntry: path.join(installDir, 'releases', releaseId, 'native', 'desktop-commander', 'windows-full-mcp.mjs'),
      };
    },
    inspectLabels: verified => {
      calls.labels.push(verified);
      return { state: 'LabelsMatch' };
    },
    isIdle: async idleOptions => {
      calls.idle.push(idleOptions);
      return true;
    },
    activate: async activateOptions => {
      calls.activate.push(activateOptions);
      return { outcome: 'updated', activeReleaseId: candidateManifest.releaseId };
    },
    ...overrides,
  };
  return {
    installDir,
    calls,
    options,
    dataDir: overrides.dataDir ?? installDir,
    setCandidateManifest(manifest) { candidateManifest = manifest; },
  };
}

function readEvents(dataDir) {
  const filename = path.join(dataDir, AUTO_UPDATE_EVENTS_FILENAME);
  if (!fs.existsSync(filename)) return [];
  return fs.readFileSync(filename, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function requiredZipEntries() {
  return REQUIRED_RELEASE_FILES.map(name => ({ FullName: name, Length: 1, ExternalAttributes: 0 }));
}

test('semver parsing is strict and comparison is numeric', () => {
  assert.deepEqual(parseSemver('5.22.0'), { major: 5, minor: 22, patch: 0 });
  assert.deepEqual(parseSemver('6.0.0'), { major: 6, minor: 0, patch: 0 });
  for (const value of ['v1.2.3', '01.2.3', '1.02.3', '1.2.03', '1.2', '1.2.3-beta', '1.2.3+build', '', null, 123]) {
    assert.equal(parseSemver(value), null, String(value));
  }
  assert.equal(compareSemver('5.22.0', '5.23.0'), -1);
  assert.equal(compareSemver('5.23.0', '5.22.0'), 1);
  assert.equal(compareSemver('5.22.0', '5.22.0'), 0);
  assert.equal(compareSemver('10.0.0', '9.99.99'), 1);
  assert.equal(compareSemver('bad', '1.0.0'), null);
});

test('latest formal release selection enforces exact tags and assets', () => {
  const selected = selectLatestFormalRelease(makeRelease(), CURRENT_VERSION);
  assert.equal(selected.version, CANDIDATE_VERSION);
  assert.equal(selected.assets.zip.name, ZIP_NAME);
  assert.equal(selected.assets.sums.name, SUMS_NAME);

  for (const overrides of [{ draft: true }, { prerelease: true }, { tag_name: '5.23.0' }, { tag_name: 'v05.23.0' }, { tag_name: 'v5.23.0-beta' }]) {
    assert.throws(() => selectLatestFormalRelease(makeRelease(CANDIDATE_VERSION, overrides), CURRENT_VERSION), { code: 'invalid-release' });
  }
  assert.throws(() => selectLatestFormalRelease(makeRelease(CANDIDATE_VERSION, { assets: [] }), CURRENT_VERSION), { code: 'asset-missing' });
  const duplicate = makeRelease();
  duplicate.assets.push({ ...duplicate.assets[0] });
  assert.throws(() => selectLatestFormalRelease(duplicate, CURRENT_VERSION), { code: 'asset-missing' });
  assert.throws(() => selectLatestFormalRelease(makeRelease(CURRENT_VERSION), CURRENT_VERSION), { code: 'not-newer' });
  assert.throws(() => selectLatestFormalRelease(makeRelease('5.21.0'), CURRENT_VERSION), { code: 'not-newer' });
});

test('SHA256SUMS parser accepts only one exact lowercase ZIP checksum', () => {
  assert.equal(parseSha256Sums(`\n${ZIP_SHA}  ${ZIP_NAME}\n\n`, ZIP_NAME), ZIP_SHA);
  assert.equal(parseSha256Sums(`${ZIP_SHA}\t*${ZIP_NAME}\r\n`, ZIP_NAME), ZIP_SHA);
  for (const text of [
    '',
    `${ZIP_SHA}  other.zip\n`,
    `${ZIP_SHA}  ${ZIP_NAME}\n${ZIP_SHA}  ${ZIP_NAME}\n`,
    `${ZIP_SHA.toUpperCase()}  ${ZIP_NAME}\n`,
    `${ZIP_SHA} ${ZIP_NAME}\nmalformed\n`,
    `garbage  ${ZIP_NAME}\n`,
  ]) {
    assert.throws(() => parseSha256Sums(text, ZIP_NAME), { code: 'checksum-invalid' });
  }
});

test('bounded download writes a file and returns its byte count and digest', async t => {
  const dir = makeTempDir(t);
  const dest = path.join(dir, 'release.json');
  const body = Buffer.from('{"ok":true}');
  let seen;
  const result = await downloadBounded('https://api.github.com/repos/example', dest, {
    maxBytes: 1024,
    timeoutMs: 1000,
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return new Response(body, { status: 200 });
    },
  });
  assert.equal(result.bytes, body.length);
  assert.equal(result.sha256, crypto.createHash('sha256').update(body).digest('hex'));
  assert.deepEqual(fs.readFileSync(dest), body);
  assert.match(seen.init.headers['User-Agent'], /Agent.Continue/i);
  assert.equal(seen.init.redirect, 'manual');
});

test('bounded download rejects oversized bodies and removes partial files', async t => {
  const dir = makeTempDir(t);
  const dest = path.join(dir, 'too-large.bin');
  await assert.rejects(downloadBounded('https://github.com/example', dest, {
    maxBytes: 4,
    maxRetries: 0,
    fetchImpl: async () => new Response('12345', { status: 200 }),
  }), { code: 'download-failed' });
  assert.equal(fs.existsSync(dest), false);

  const streamingDest = path.join(dir, 'stream.bin');
  await assert.rejects(downloadBounded('https://github.com/example', streamingDest, {
    maxBytes: 4,
    maxRetries: 0,
    fetchImpl: async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('1234'));
        controller.enqueue(new TextEncoder().encode('5'));
        controller.close();
      },
    }), { status: 200 }),
  }), { code: 'download-failed' });
  assert.equal(fs.existsSync(streamingDest), false);
});

test('bounded download retries transient statuses twice with bounded backoff', async t => {
  const dir = makeTempDir(t);
  const dest = path.join(dir, 'retry.bin');
  const sleeps = [];
  let attempts = 0;
  const result = await downloadBounded('https://github.com/example', dest, {
    maxRetries: 2,
    sleepImpl: async ms => sleeps.push(ms),
    fetchImpl: async () => {
      attempts += 1;
      if (attempts < 3) return new Response('retry', { status: 503 });
      return new Response('ok', { status: 200 });
    },
  });
  assert.equal(attempts, 3);
  assert.deepEqual(sleeps, [1000, 2000]);
  assert.equal(result.bytes, 2);
});

test('bounded download does not retry 404 and rejects off-allowlist redirects', async t => {
  const dir = makeTempDir(t);
  let attempts = 0;
  await assert.rejects(downloadBounded('https://github.com/example', path.join(dir, '404.bin'), {
    maxRetries: 2,
    sleepImpl: async () => {},
    fetchImpl: async () => { attempts += 1; return new Response('missing', { status: 404 }); },
  }), { code: 'download-failed' });
  assert.equal(attempts, 1);

  let redirects = 0;
  await assert.rejects(downloadBounded('https://github.com/example', path.join(dir, 'redirect.bin'), {
    maxRetries: 0,
    fetchImpl: async () => {
      redirects += 1;
      return new Response(null, { status: 302, headers: { location: 'https://evil.example/payload' } });
    },
  }), { code: 'download-failed' });
  assert.equal(redirects, 1);
});

test('bounded download aborts timed-out requests and cleans up', async t => {
  const dir = makeTempDir(t);
  const dest = path.join(dir, 'timeout.bin');
  await assert.rejects(downloadBounded('https://github.com/example', dest, {
    timeoutMs: 5,
    maxRetries: 0,
    fetchImpl: async (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }),
  }), { code: 'download-failed' });
  assert.equal(fs.existsSync(dest), false);
});

test('bounded download re-resolves redirects from the original URL on retry', async t => {
  const dir = makeTempDir(t);
  const dest = path.join(dir, 'redirect-retry.bin');
  const originUrl = 'https://github.com/Spartina-Technology/agent-continue/releases/download/v6.0.0/agent-continue-windows-bridge.zip';
  const signedFirst = 'https://objects.githubusercontent.com/signed-token-1';
  const signedSecond = 'https://objects.githubusercontent.com/signed-token-2';
  const requestedUrls = [];
  const sleeps = [];
  let redirectCount = 0;
  const result = await downloadBounded(originUrl, dest, {
    maxRetries: 2,
    sleepImpl: async ms => sleeps.push(ms),
    fetchImpl: async url => {
      requestedUrls.push(url);
      if (url === originUrl) {
        redirectCount += 1;
        return new Response(null, {
          status: 302,
          headers: { location: redirectCount === 1 ? signedFirst : signedSecond },
        });
      }
      if (url === signedFirst) {
        return new Response('expired', { status: 503 });
      }
      if (url === signedSecond) {
        return new Response('fresh-payload', { status: 200 });
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });
  assert.deepEqual(requestedUrls, [originUrl, signedFirst, originUrl, signedSecond]);
  assert.deepEqual(sleeps, [1000]);
  assert.equal(result.bytes, Buffer.byteLength('fresh-payload'));
  assert.equal(fs.readFileSync(dest, 'utf8'), 'fresh-payload');
});

test('bounded download retries aborted or errored response streams but never retries oversized responses', async t => {
  const dir = makeTempDir(t);

  // 1. Signal aborted right as a chunk arrives in readResponseBounded -> retryable
  const abortDest = path.join(dir, 'stream-abort-retry.bin');
  const abortSleeps = [];
  let abortAttempts = 0;
  const abortResult = await downloadBounded('https://github.com/example', abortDest, {
    timeoutMs: 25,
    maxRetries: 2,
    sleepImpl: async ms => abortSleeps.push(ms),
    fetchImpl: async (_url, { signal }) => {
      abortAttempts += 1;
      if (abortAttempts === 1) {
        return {
          status: 200,
          headers: new Headers(),
          body: {
            getReader() {
              let delivered = false;
              return {
                async read() {
                  if (delivered) return { done: true, value: undefined };
                  delivered = true;
                  await new Promise(resolve => {
                    if (signal.aborted) resolve();
                    else signal.addEventListener('abort', resolve, { once: true });
                  });
                  return { done: false, value: new TextEncoder().encode('late-chunk') };
                },
                releaseLock() {},
              };
            },
            async cancel() {},
          },
        };
      }
      return new Response('recovered-after-abort', { status: 200 });
    },
  });
  assert.equal(abortAttempts, 2);
  assert.deepEqual(abortSleeps, [1000]);
  assert.equal(abortResult.bytes, Buffer.byteLength('recovered-after-abort'));
  assert.equal(fs.readFileSync(abortDest, 'utf8'), 'recovered-after-abort');

  // 2. Mid-stream read error -> retryable
  const streamErrDest = path.join(dir, 'stream-error-retry.bin');
  const streamErrSleeps = [];
  let streamErrAttempts = 0;
  const streamErrResult = await downloadBounded('https://github.com/example', streamErrDest, {
    maxRetries: 2,
    sleepImpl: async ms => streamErrSleeps.push(ms),
    fetchImpl: async () => {
      streamErrAttempts += 1;
      if (streamErrAttempts === 1) {
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('partial'));
            controller.error(new Error('stream aborted'));
          },
        }), { status: 200 });
      }
      return new Response('recovered-stream', { status: 200 });
    },
  });
  assert.equal(streamErrAttempts, 2);
  assert.deepEqual(streamErrSleeps, [1000]);
  assert.equal(streamErrResult.bytes, Buffer.byteLength('recovered-stream'));
  assert.equal(fs.readFileSync(streamErrDest, 'utf8'), 'recovered-stream');

  // 3. Oversized streaming response -> strictly non-retryable even with maxRetries=2
  const oversizeStreamDest = path.join(dir, 'oversize-stream.bin');
  const oversizeSleeps = [];
  let oversizeStreamAttempts = 0;
  await assert.rejects(downloadBounded('https://github.com/example', oversizeStreamDest, {
    maxBytes: 4,
    maxRetries: 2,
    sleepImpl: async ms => oversizeSleeps.push(ms),
    fetchImpl: async () => {
      oversizeStreamAttempts += 1;
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('1234'));
          controller.enqueue(new TextEncoder().encode('5'));
          controller.close();
        },
      }), { status: 200 });
    },
  }), { code: 'download-failed' });
  assert.equal(oversizeStreamAttempts, 1);
  assert.deepEqual(oversizeSleeps, []);
  assert.equal(fs.existsSync(oversizeStreamDest), false);

  // 4. Oversized non-streaming (arrayBuffer) response -> strictly non-retryable even with maxRetries=2
  const oversizeBufDest = path.join(dir, 'oversize-buf.bin');
  let oversizeBufAttempts = 0;
  await assert.rejects(downloadBounded('https://github.com/example', oversizeBufDest, {
    maxBytes: 4,
    maxRetries: 2,
    sleepImpl: async ms => oversizeSleeps.push(ms),
    fetchImpl: async () => {
      oversizeBufAttempts += 1;
      return {
        status: 200,
        headers: new Headers(),
        body: null,
        async arrayBuffer() { return new TextEncoder().encode('12345').buffer; },
      };
    },
  }), { code: 'download-failed' });
  assert.equal(oversizeBufAttempts, 1);
  assert.deepEqual(oversizeSleeps, []);
  assert.equal(fs.existsSync(oversizeBufDest), false);
});

test('bounded download sanitizes filesystem failures', async t => {
  const dir = makeTempDir(t);
  const blocker = path.join(dir, 'blocker');
  fs.writeFileSync(blocker, 'not a directory');
  await assert.rejects(downloadBounded('https://github.com/example', path.join(blocker, 'release.bin'), {
    fetchImpl: async () => new Response('ok', { status: 200 }),
  }), { code: 'download-failed' });
});

test('ZIP entry validation accepts the exact runtime allowlist and ignores safe extras', () => {
  const entries = [...requiredZipEntries(), { FullName: 'docs/readme.txt', Length: 50, ExternalAttributes: 0 }];
  const selected = validateZipEntriesForExtraction(entries);
  assert.deepEqual(selected.map(entry => entry.FullName), [...REQUIRED_RELEASE_FILES]);
});

test('ZIP entry validation rejects malicious fixture entries before extraction', () => {
  const malicious = [
    { FullName: '../escape.mjs', Length: 1, ExternalAttributes: 0 },
    { FullName: '/absolute.mjs', Length: 1, ExternalAttributes: 0 },
    { FullName: 'C:/drive.mjs', Length: 1, ExternalAttributes: 0 },
    { FullName: '\\\\server\\share\\file.mjs', Length: 1, ExternalAttributes: 0 },
    { FullName: 'bridge\\mixed.mjs', Length: 1, ExternalAttributes: 0 },
    { FullName: 'bridge/./dot.mjs', Length: 1, ExternalAttributes: 0 },
    { FullName: 'bridge/../dot.mjs', Length: 1, ExternalAttributes: 0 },
    { FullName: 'bridge/file.mjs:ads', Length: 1, ExternalAttributes: 0 },
    { FullName: 'CON', Length: 1, ExternalAttributes: 0 },
    { FullName: 'bridge/AUX.txt', Length: 1, ExternalAttributes: 0 },
    { FullName: 'bridge/link.mjs', Length: 1, ExternalAttributes: 0o120777 << 16 },
    { FullName: 'bridge/reparse.mjs', Length: 1, ExternalAttributes: 0x400 },
    { FullName: 'bridge/huge.mjs', Length: 128 * 1024 * 1024 + 1, ExternalAttributes: 0 },
  ];
  for (const entry of malicious) {
    assert.throws(() => validateZipEntriesForExtraction([...requiredZipEntries(), entry]), { code: 'zip-invalid' }, entry.FullName);
  }
  assert.throws(() => validateZipEntriesForExtraction([
    ...requiredZipEntries(),
    { FullName: 'bridge/DUPLICATE.mjs', Length: 1, ExternalAttributes: 0 },
    { FullName: 'bridge/duplicate.mjs', Length: 1, ExternalAttributes: 0 },
  ]), { code: 'zip-invalid' });
  assert.throws(() => validateZipEntriesForExtraction([
    ...requiredZipEntries(),
    { FullName: 'extra/one.bin', Length: 80 * 1024 * 1024, ExternalAttributes: 0 },
    { FullName: 'extra/two.bin', Length: 80 * 1024 * 1024, ExternalAttributes: 0 },
    { FullName: 'extra/three.bin', Length: 80 * 1024 * 1024, ExternalAttributes: 0 },
    { FullName: 'extra/four.bin', Length: 80 * 1024 * 1024, ExternalAttributes: 0 },
  ]), { code: 'zip-invalid' });
  assert.throws(() => validateZipEntriesForExtraction([
    ...requiredZipEntries(),
    { FullName: 'bridge/', Length: 0, ExternalAttributes: 0 },
    { FullName: 'bridge', Length: 1, ExternalAttributes: 0 },
  ]), { code: 'zip-invalid' });
  assert.throws(() => validateZipEntriesForExtraction(requiredZipEntries().slice(1)), { code: 'zip-invalid' });
  assert.throws(() => validateZipEntriesForExtraction(requiredZipEntries().map((entry, index) => index === 0
    ? { ...entry, FullName: entry.FullName.toUpperCase() }
    : entry)), { code: 'zip-invalid' });
});

test('allowlist extraction uses injected extraction only after preflight validation', async t => {
  const dir = makeTempDir(t);
  const zipPath = path.join(dir, 'release.zip');
  fs.writeFileSync(zipPath, 'synthetic zip bytes');
  let extracted = false;
  await extractZipAllowlist(zipPath, path.join(dir, 'out'), {
    entries: requiredZipEntries(),
    extractImpl: async () => { extracted = true; },
  });
  assert.equal(extracted, true);

  await assert.rejects(extractZipAllowlist(zipPath, path.join(dir, 'bad-out'), {
    entries: [...requiredZipEntries(), { FullName: '../escape.mjs', Length: 1, ExternalAttributes: 0 }],
    extractImpl: async () => { extracted = false; },
  }), { code: 'zip-invalid' });
  assert.equal(extracted, true);
});

test('state writes are atomic, exact-schema, and whitelist-only', t => {
  const dir = makeTempDir(t);
  const state = makeState({ generation: 3, lastResult: 'up-to-date', latestVersion: CURRENT_VERSION });
  writeAutoUpdateState(dir, { ...state, secret: 'do-not-write', path: 'C:\\private' });
  assert.deepEqual(readAutoUpdateState(dir), state);
  const raw = JSON.parse(fs.readFileSync(path.join(dir, AUTO_UPDATE_STATE_FILENAME), 'utf8'));
  assert.deepEqual(Object.keys(raw), Object.keys(state));
  assert.equal(fs.readdirSync(dir).some(name => name.includes('.tmp.')), false);
});

test('state writes sanitize filesystem failures', t => {
  const dir = makeTempDir(t);
  fs.mkdirSync(path.join(dir, AUTO_UPDATE_STATE_FILENAME));
  assert.throws(() => writeAutoUpdateState(dir, makeState()), { code: 'state-schema-unsupported' });
});

test('invalid state is treated as absent', t => {
  const dir = makeTempDir(t);
  fs.writeFileSync(path.join(dir, AUTO_UPDATE_STATE_FILENAME), '{broken');
  assert.equal(readAutoUpdateState(dir), null);
  fs.writeFileSync(path.join(dir, AUTO_UPDATE_STATE_FILENAME), JSON.stringify({ ...makeState(), extra: true }));
  assert.equal(readAutoUpdateState(dir), null);
});

test('runtime control file overrides the environment and malformed control fails closed', t => {
  const dir = makeTempDir(t);
  assert.deepEqual(readAutoUpdateControl(dir, { AC_BRIDGE_AUTO_UPDATE: '0' }), { schemaVersion: 1, disabled: true, generation: 0 });
  assert.deepEqual(readAutoUpdateControl(dir, { AC_BRIDGE_AUTO_UPDATE: 'anything' }), { schemaVersion: 1, disabled: false, generation: 0 });
  fs.writeFileSync(path.join(dir, AUTO_UPDATE_CONTROL_FILENAME), JSON.stringify({ schemaVersion: 1, disabled: false, generation: 7 }));
  assert.deepEqual(readAutoUpdateControl(dir, { AC_BRIDGE_AUTO_UPDATE: '0' }), { schemaVersion: 1, disabled: false, generation: 7 });
  fs.writeFileSync(path.join(dir, AUTO_UPDATE_CONTROL_FILENAME), JSON.stringify({ schemaVersion: 1, disabled: false, generation: 7, extra: true }));
  assert.deepEqual(readAutoUpdateControl(dir, {}), { schemaVersion: 1, disabled: true, generation: 0 });
});

test('disabled cycle performs no release work and clears the next check', async t => {
  const h = makeHarness(t, { env: { AC_BRIDGE_AUTO_UPDATE: '0' } });
  const result = await runAutoUpdateCycle(h.options);
  assert.equal(result.outcome, 'disabled');
  assert.equal(result.state.nextCheckAt, null);
  assert.equal(result.state.activeReleaseId, CURRENT_RELEASE_ID);
  assert.equal(h.calls.fetch.length, 0);
  assert.equal(h.calls.verify.length, 0);
});

test('unsupported installation fails closed without release or pointer work', async t => {
  const h = makeHarness(t, { currentReleaseId: 'not-an-immutable-release' });
  const result = await runAutoUpdateCycle(h.options);
  assert.equal(result.outcome, 'unsupported-install');
  assert.equal(result.state.lastError, 'unsupported-install');
  assert.equal(result.state.nextCheckAt, null);
  assert.equal(h.calls.fetch.length, 0);
  assert.equal(h.calls.stage.length, 0);
  assert.equal(h.calls.activate.length, 0);
});

test('not-due cycle preserves nextCheckAt and force bypasses only the due check', async t => {
  const h = makeHarness(t);
  const next = '2026-12-24T04:00:00.000Z';
  writeAutoUpdateState(h.installDir, makeState({ generation: 0, lastCheckAt: NOW.toISOString(), lastResult: 'up-to-date', nextCheckAt: next }));
  const skipped = await runAutoUpdateCycle(h.options);
  assert.equal(skipped.outcome, 'skipped-not-due');
  assert.equal(skipped.state.nextCheckAt, next);
  assert.equal(h.calls.fetch.length, 0);

  const forced = await runAutoUpdateCycle({ ...h.options, force: true, generation: 2 });
  assert.equal(forced.outcome, 'updated');
  assert.equal(h.calls.fetch.length, 1);
});

test('up-to-date cycle schedules the next check 24 hours from completion', async t => {
  const h = makeHarness(t, {
    fetchImpl: async () => new Response(JSON.stringify(makeRelease(CURRENT_VERSION)), { status: 200 }),
  });
  const result = await runAutoUpdateCycle(h.options);
  assert.equal(result.outcome, 'up-to-date');
  assert.equal(result.state.latestVersion, CURRENT_VERSION);
  assert.equal(result.state.lastError, null);
  assert.equal(result.state.nextCheckAt, '2026-12-24T04:00:00.000Z');
  assert.equal(h.calls.download.length, 0);
  assert.equal(h.calls.activate.length, 0);
});

test('successful cycle verifies, stages, labels, and activates with the exact callback contract', async t => {
  const h = makeHarness(t);
  const result = await runAutoUpdateCycle(h.options);
  assert.equal(result.outcome, 'updated');
  assert.deepEqual(result.state, makeState({
    generation: 1,
    lastCheckAt: NOW.toISOString(),
    lastResult: 'updated',
    latestVersion: CANDIDATE_VERSION,
    stagedReleaseId: null,
    activeReleaseId: CANDIDATE_RELEASE_ID,
    lastError: null,
    nextCheckAt: '2026-12-24T04:00:00.000Z',
  }));
  assert.equal(h.calls.fetch[0].url, LATEST_URL);
  assert.equal(h.calls.stage[0].version, CANDIDATE_VERSION);
  assert.equal(h.calls.stage[0].bundleSha256, ZIP_SHA);
  assert.deepEqual(h.calls.activate, [{
    installDir: h.installDir,
    releaseId: CANDIDATE_RELEASE_ID,
    version: CANDIDATE_VERSION,
    stagedReleaseId: CANDIDATE_RELEASE_ID,
  }]);
  const events = readEvents(h.installDir);
  assert.deepEqual(events.at(-1), { timestamp: NOW.toISOString(), generation: 1, event: 'updated' });
  assert.equal(JSON.stringify(events).includes(h.installDir), false);
});

test('newly staged busy release is retained and retried hourly without downloading', async t => {
  const h = makeHarness(t, { isIdle: async () => false });
  const first = await runAutoUpdateCycle(h.options);
  assert.equal(first.outcome, 'staged');
  assert.equal(first.state.stagedReleaseId, CANDIDATE_RELEASE_ID);
  assert.equal(first.state.nextCheckAt, '2026-12-23T05:00:00.000Z');
  assert.equal(h.calls.activate.length, 0);

  writeAutoUpdateState(h.installDir, makeState({
    generation: 1,
    lastCheckAt: NOW.toISOString(),
    lastResult: 'staged',
    latestVersion: CANDIDATE_VERSION,
    stagedReleaseId: CANDIDATE_RELEASE_ID,
    nextCheckAt: '2026-12-23T04:30:00.000Z',
  }));
  const second = await runAutoUpdateCycle({
    ...h.options,
    generation: 2,
    now: () => new Date('2026-12-23T04:30:00.000Z'),
    fetchImpl: async () => { throw new Error('must not query while staged'); },
    isIdle: async () => true,
    activate: async () => ({ outcome: 'deferred-busy', lastError: 'busy' }),
  });
  assert.equal(second.outcome, 'deferred-busy');
  assert.equal(second.state.stagedReleaseId, CANDIDATE_RELEASE_ID);
  assert.equal(second.state.lastError, 'busy');
  assert.equal(second.state.nextCheckAt, '2026-12-23T05:30:00.000Z');
  assert.equal(h.calls.download.length, 2);
});

test('failed pending staging is diagnostic only and the next cycle re-queries latest', async t => {
  const h = makeHarness(t);
  writeAutoUpdateState(h.installDir, makeState({
    generation: 4,
    lastCheckAt: NOW.toISOString(),
    lastResult: 'failed',
    latestVersion: '5.23.0',
    stagedReleaseId: '5.23.0-cccccccccccc',
    lastError: 'handoff-failed',
    nextCheckAt: '2026-12-23T04:00:00.000Z',
  }));
  const result = await runAutoUpdateCycle({ ...h.options, generation: 5 });
  assert.equal(result.outcome, 'updated');
  assert.equal(h.calls.fetch.length, 1);
  assert.equal(h.calls.download.length, 2);
  assert.equal(result.state.stagedReleaseId, null);
});

test('activation failure retains staged identity, keeps the old active release, and retries hourly', async t => {
  const h = makeHarness(t, { activate: async () => ({ outcome: 'failed', lastError: 'handoff-failed' }) });
  const result = await runAutoUpdateCycle(h.options);
  assert.equal(result.outcome, 'failed');
  assert.equal(result.state.lastError, 'handoff-failed');
  assert.equal(result.state.stagedReleaseId, CANDIDATE_RELEASE_ID);
  assert.equal(result.state.activeReleaseId, CURRENT_RELEASE_ID);
  assert.equal(result.state.nextCheckAt, '2026-12-23T05:00:00.000Z');
});

test('checksum mismatch prevents extraction, staging, and activation', async t => {
  const h = makeHarness(t, {
    downloadImpl: async (url, dest) => {
      const sums = String(url).endsWith(`/${SUMS_NAME}`);
      const body = sums ? `${ZIP_SHA}  ${ZIP_NAME}\n` : 'different zip bytes';
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, body);
      return { bytes: Buffer.byteLength(body), sha256: crypto.createHash('sha256').update(body).digest('hex') };
    },
  });
  const result = await runAutoUpdateCycle(h.options);
  assert.equal(result.outcome, 'failed');
  assert.equal(result.state.lastError, 'checksum-invalid');
  assert.equal(h.calls.extract.length, 0);
  assert.equal(h.calls.stage.length, 0);
  assert.equal(h.calls.activate.length, 0);
});

test('candidate policy rejects newer state schemas, unapproved major upgrades, and installer upgrades', async t => {
  const cases = [
    { manifest: makeManifest(CANDIDATE_RELEASE_ID, CANDIDATE_VERSION, { stateSchemaVersion: 2 }), error: 'state-schema-unsupported' },
    { manifest: makeManifest('6.0.0-bbbbbbbbbbbb', '6.0.0', { autoUpdateAllowMajor: false }), error: 'invalid-release' },
    { manifest: makeManifest(CANDIDATE_RELEASE_ID, CANDIDATE_VERSION, { requiresInstallerUpgrade: true }), error: 'installer-upgrade-required' },
  ];
  for (const item of cases) {
    await t.test(item.error, async t => {
      const h = makeHarness(t);
      h.setCandidateManifest(item.manifest);
      const result = await runAutoUpdateCycle(h.options);
      assert.equal(result.outcome, 'failed');
      assert.equal(result.state.lastError, item.error);
      assert.equal(h.calls.activate.length, 0);
    });
  }
});

test('label mismatch and staging failures map to fixed sanitized errors', async t => {
  await t.test('label-mismatch', async t => {
    const h = makeHarness(t, {
      inspectLabels: verified => verified.releaseId === CURRENT_RELEASE_ID
        ? { state: 'LabelsMatch' }
        : { state: 'LabelsDiffer' },
    });
    const result = await runAutoUpdateCycle(h.options);
    assert.equal(result.outcome, 'failed');
    assert.equal(result.state.lastError, 'label-mismatch');
    assert.equal(h.calls.activate.length, 0);
  });
  await t.test('stage-failed', async t => {
    const h = makeHarness(t, { stageRelease: async () => { throw new Error('raw /private/path detail'); } });
    const result = await runAutoUpdateCycle(h.options);
    assert.equal(result.outcome, 'failed');
    assert.equal(result.state.lastError, 'stage-failed');
    assert.equal(JSON.stringify(result.state).includes('/private/path'), false);
  });
});

test('stale generation cannot overwrite newer state', async t => {
  const h = makeHarness(t);
  const newer = makeState({ generation: 5, lastResult: 'up-to-date', nextCheckAt: '2026-12-24T04:00:00.000Z' });
  writeAutoUpdateState(h.installDir, newer);
  let writes = 0;
  const result = await runAutoUpdateCycle({
    ...h.options,
    generation: 4,
    writeState: () => { writes += 1; },
  });
  assert.equal(result.outcome, 'failed');
  assert.equal(result.state.generation, 5);
  assert.equal(writes, 0);
  assert.deepEqual(readAutoUpdateState(h.installDir), newer);
  assert.equal(readEvents(h.installDir).at(-1).event, 'generation-stale');
});

test('corrupt state produces a sanitized state-corrupt event before the cycle event', async t => {
  const h = makeHarness(t, {
    fetchImpl: async () => new Response(JSON.stringify(makeRelease(CURRENT_VERSION)), { status: 200 }),
  });
  fs.writeFileSync(path.join(h.installDir, AUTO_UPDATE_STATE_FILENAME), '{broken');
  const result = await runAutoUpdateCycle(h.options);
  assert.equal(result.outcome, 'up-to-date');
  assert.deepEqual(readEvents(h.installDir).map(event => event.event), ['state-corrupt', 'up-to-date']);
});

test('live control file can disable a cycle even when the environment is enabled', async t => {
  const h = makeHarness(t, { env: { AC_BRIDGE_AUTO_UPDATE: '1' } });
  fs.writeFileSync(path.join(h.installDir, AUTO_UPDATE_CONTROL_FILENAME), JSON.stringify({ schemaVersion: 1, disabled: true, generation: 9 }));
  const result = await runAutoUpdateCycle(h.options);
  assert.equal(result.outcome, 'disabled');
  assert.equal(h.calls.fetch.length, 0);
  assert.equal(result.state.nextCheckAt, null);
});

test('release asset URLs must remain in the fixed repository', () => {
  const release = makeRelease();
  release.assets[0].browser_download_url = 'https://github.com/another-owner/another-repo/releases/download/v5.23.0/agent-continue-windows-bridge.zip';
  assert.throws(() => selectLatestFormalRelease(release, CURRENT_VERSION), { code: 'invalid-release' });
});

test('downloads keep the descriptive unauthenticated request boundary', async t => {
  const dir = makeTempDir(t);
  let seen;
  await downloadBounded('https://api.github.com/repos/example', path.join(dir, 'release.json'), {
    fetchImpl: async (_url, init) => {
      seen = init;
      return new Response('{}', { status: 200 });
    },
    headers: { 'User-Agent': 'caller-override', Authorization: 'Bearer must-not-be-sent' },
  });
  assert.match(seen.headers['User-Agent'], /Agent.Continue/i);
  assert.equal(Object.keys(seen.headers).some(name => name.toLowerCase() === 'authorization'), false);
});

test('download timeout cannot be bypassed by a fetch implementation that ignores abort', async t => {
  const dir = makeTempDir(t);
  const started = Date.now();
  await assert.rejects(downloadBounded('https://github.com/example', path.join(dir, 'timeout.bin'), {
    timeoutMs: 10,
    maxRetries: 0,
    fetchImpl: async () => new Promise(() => {}),
  }), { code: 'download-failed' });
  assert.ok(Date.now() - started < 1000);
});

test('malformed redirects are validation failures and are not retried', async t => {
  const dir = makeTempDir(t);
  let attempts = 0;
  await assert.rejects(downloadBounded('https://github.com/example', path.join(dir, 'redirect.bin'), {
    maxRetries: 2,
    sleepImpl: async () => {},
    fetchImpl: async () => {
      attempts += 1;
      return new Response(null, { status: 302, headers: { location: 'https://[' } });
    },
  }), { code: 'download-failed' });
  assert.equal(attempts, 1);
});

test('approved major upgrades activate when release policy allows them', async t => {
  const h = makeHarness(t);
  h.setCandidateManifest(makeManifest('6.0.0-bbbbbbbbbbbb', '6.0.0', { autoUpdateAllowMajor: true }));
  const result = await runAutoUpdateCycle(h.options);
  assert.equal(result.outcome, 'updated');
  assert.equal(result.state.activeReleaseId, '6.0.0-bbbbbbbbbbbb');
});

test('valid pending staging activates without querying or downloading a newer release', async t => {
  const h = makeHarness(t);
  writeAutoUpdateState(h.installDir, makeState({
    generation: 1,
    lastCheckAt: NOW.toISOString(),
    lastResult: 'staged',
    latestVersion: CANDIDATE_VERSION,
    stagedReleaseId: CANDIDATE_RELEASE_ID,
    nextCheckAt: NOW.toISOString(),
  }));
  const result = await runAutoUpdateCycle({
    ...h.options,
    generation: 2,
    fetchImpl: async () => { throw new Error('must not query'); },
  });
  assert.equal(result.outcome, 'updated');
  assert.equal(h.calls.fetch.length, 0);
  assert.equal(h.calls.download.length, 0);
  assert.equal(h.calls.activate.length, 1);
});

test('missing pending staging fails closed, retains diagnostics, and permits a later fresh query', async t => {
  const h = makeHarness(t);
  writeAutoUpdateState(h.installDir, makeState({
    generation: 1,
    lastCheckAt: NOW.toISOString(),
    lastResult: 'staged',
    latestVersion: CANDIDATE_VERSION,
    stagedReleaseId: CANDIDATE_RELEASE_ID,
    nextCheckAt: NOW.toISOString(),
  }));
  const failed = await runAutoUpdateCycle({
    ...h.options,
    generation: 2,
    verifyStagedRelease: async ({ releaseId }) => releaseId === CURRENT_RELEASE_ID
      ? h.options.verifyStagedRelease({ releaseId })
      : { ok: false, error: 'release_dir_missing' },
  });
  assert.equal(failed.outcome, 'failed');
  assert.equal(failed.state.lastError, 'stage-failed');
  assert.equal(failed.state.stagedReleaseId, CANDIDATE_RELEASE_ID);
  assert.equal(h.calls.fetch.length, 0);

  const retried = await runAutoUpdateCycle({
    ...h.options,
    generation: 3,
    now: () => new Date('2026-12-23T05:00:00.000Z'),
  });
  assert.equal(retried.outcome, 'updated');
  assert.equal(h.calls.fetch.length, 1);
});

test('pending activation exceptions are handoff failures, not staging failures', async t => {
  const h = makeHarness(t);
  writeAutoUpdateState(h.installDir, makeState({
    generation: 1,
    lastCheckAt: NOW.toISOString(),
    lastResult: 'staged',
    latestVersion: CANDIDATE_VERSION,
    stagedReleaseId: CANDIDATE_RELEASE_ID,
    nextCheckAt: NOW.toISOString(),
  }));
  const result = await runAutoUpdateCycle({
    ...h.options,
    generation: 2,
    activate: async () => { throw new Error('raw activation detail'); },
  });
  assert.equal(result.outcome, 'failed');
  assert.equal(result.state.lastError, 'handoff-failed');
  assert.equal(result.state.stagedReleaseId, CANDIDATE_RELEASE_ID);
});

test('single-flight rejects a concurrent cycle without starting release work', async t => {
  const h = makeHarness(t);
  let unblock;
  let markFetchStarted;
  const fetchStarted = new Promise(resolve => { markFetchStarted = resolve; });
  const gate = new Promise(resolve => { unblock = resolve; });
  const first = runAutoUpdateCycle({
    ...h.options,
    fetchImpl: async () => {
      markFetchStarted();
      await gate;
      return new Response(JSON.stringify(makeRelease()), { status: 200 });
    },
  });
  await fetchStarted;
  const second = await runAutoUpdateCycle({ ...h.options, generation: 2 });
  assert.equal(second.outcome, 'failed');
  assert.equal(second.lastError, 'generation-stale');
  unblock();
  assert.equal((await first).outcome, 'updated');
});

test('update events are append-only and never rewritten', async t => {
  const h = makeHarness(t, {
    fetchImpl: async () => new Response(JSON.stringify(makeRelease(CURRENT_VERSION)), { status: 200 }),
  });
  const eventPath = path.join(h.installDir, AUTO_UPDATE_EVENTS_FILENAME);
  fs.writeFileSync(eventPath, '{"sentinel":true}\n');
  await runAutoUpdateCycle(h.options);
  const lines = fs.readFileSync(eventPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(lines[0], { sentinel: true });
  assert.equal(lines.at(-1).event, 'up-to-date');
});

test('state and results never retain unvalidated release identifiers or raw activation errors', async t => {
  await t.test('disabled state sanitizes the current identifier', async t => {
    const h = makeHarness(t, { env: { AC_BRIDGE_AUTO_UPDATE: '0' }, currentReleaseId: 'C:\\private\\release' });
    const result = await runAutoUpdateCycle(h.options);
    assert.equal(result.outcome, 'disabled');
    assert.equal(result.state.activeReleaseId, null);
    assert.equal(JSON.stringify(result.state).includes('private'), false);
  });
  await t.test('activation identity is sanitized', async t => {
    const h = makeHarness(t, {
      activate: async () => ({ outcome: 'updated', activeReleaseId: 'C:\\private\\release', lastError: 'raw /private/path' }),
    });
    const result = await runAutoUpdateCycle(h.options);
    assert.equal(result.outcome, 'updated');
    assert.equal(result.state.activeReleaseId, CANDIDATE_RELEASE_ID);
    assert.equal(JSON.stringify(result.state).includes('private'), false);
  });
});

test('production PowerShell/.NET extraction copies only the immutable runtime allowlist', { skip: process.platform !== 'win32' }, async t => {
  const dir = makeTempDir(t);
  const source = path.join(dir, 'source');
  const zipPath = path.join(dir, 'release.zip');
  const dest = path.join(dir, 'extracted');
  for (const rel of REQUIRED_RELEASE_FILES) {
    const file = path.join(source, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `fixture:${rel}`);
  }
  const command = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$source = '${source.replace(/'/g, "''")}'
$zipPath = '${zipPath.replace(/'/g, "''")}'
$archive = [System.IO.Compression.ZipFile]::Open($zipPath, [System.IO.Compression.ZipArchiveMode]::Create)
try {
  Get-ChildItem -LiteralPath $source -Recurse -File | ForEach-Object {
    $relative = $_.FullName.Substring($source.Length + 1).Replace('\\', '/')
    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $_.FullName, $relative) | Out-Null
  }
} finally { $archive.Dispose() }
`;
  execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], {
    windowsHide: true,
    stdio: 'pipe',
  });
  const result = await extractZipAllowlist(zipPath, dest);
  assert.deepEqual(result.entries.map(entry => entry.FullName), [...REQUIRED_RELEASE_FILES]);
  for (const rel of REQUIRED_RELEASE_FILES) {
    assert.equal(fs.readFileSync(path.join(dest, ...rel.split('/')), 'utf8'), `fixture:${rel}`);
  }
});
