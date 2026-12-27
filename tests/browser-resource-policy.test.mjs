import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  BROWSER_POLICY_PRESETS,
  CONTINUITY_STATES,
  createBrowserResourceGovernor,
  explainSubsystemState,
  normalizePolicyUrlPattern,
  parseProlassoIni,
  updateFirefoxUserJsText,
} from '../bridge/continuity-diagnostics.mjs';
import { createSecurityGuard, isSensitivePath } from '../bridge/mcp-security.mjs';
import { readBridgePausedFailClosed } from '../bridge/one-click-engine.mjs';

function makeTempDir(prefix = 'ac-brp-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeEnv(rootDir) {
  const localAppData = path.join(rootDir, 'Users', 'SecretAlice', 'AppData', 'Local');
  const appData = path.join(rootDir, 'Users', 'SecretAlice', 'AppData', 'Roaming');
  const programFiles = path.join(rootDir, 'Program Files');
  const programFilesX86 = path.join(rootDir, 'Program Files (x86)');
  const programData = path.join(rootDir, 'ProgramData');
  for (const d of [localAppData, appData, programFiles, programFilesX86, programData]) {
    fs.mkdirSync(d, { recursive: true });
  }
  return {
    LOCALAPPDATA: localAppData,
    APPDATA: appData,
    PROGRAMFILES: programFiles,
    'PROGRAMFILES(X86)': programFilesX86,
    ProgramData: programData,
  };
}

function createFakeRegistry({ hkcu = {}, hklm = {} } = {}) {
  const cloneVendor = src => ({
    scalars: structuredClone(src?.scalars || {}),
    lists: structuredClone(src?.lists || {}),
  });
  const ensureList = (vendorObj, listName) => {
    if (!vendorObj.lists[listName]) {
      vendorObj.lists[listName] = { subkeyExisted: false, entries: [] };
    }
  };
  const state = {
    hkcu: { edge: cloneVendor(hkcu.edge), chrome: cloneVendor(hkcu.chrome) },
    hklm: { edge: cloneVendor(hklm.edge), chrome: cloneVendor(hklm.chrome) },
  };
  ensureList(state.hkcu.edge, 'SleepingTabsBlockedForUrls');
  ensureList(state.hkcu.chrome, 'TabDiscardingExceptions');
  ensureList(state.hklm.edge, 'SleepingTabsBlockedForUrls');
  ensureList(state.hklm.chrome, 'TabDiscardingExceptions');

  const calls = [];
  const runPowerShell = async payload => {
    calls.push(structuredClone(payload));
    if (payload.op === 'read_all') {
      return {
        ok: true,
        hkcu: structuredClone(state.hkcu),
        hklm: structuredClone(state.hklm),
      };
    }
    if (payload.op === 'apply_batch') {
      for (const op of payload.ops) {
        const target = state.hkcu[op.vendor];
        if (!target) return { ok: false, error: 'reg_write_failed' };
        if (op.kind === 'set_scalar') {
          target.scalars[op.name] = { present: true, type: 'DWord', value: op.value };
        } else if (op.kind === 'delete_scalar') {
          delete target.scalars[op.name];
        } else if (op.kind === 'restore_scalar') {
          target.scalars[op.name] = { present: true, type: op.valueType, value: op.value };
        } else if (op.kind === 'add_list_entries') {
          const list = target.lists[op.name];
          list.subkeyExisted = true;
          for (const e of op.entries) {
            list.entries.push({ name: String(e.name), type: 'String', value: String(e.value) });
          }
        } else if (op.kind === 'replace_list_subkey') {
          const entries = Array.isArray(op.entries) ? op.entries : [];
          if (entries.length === 0 && op.deleteIfEmpty) {
            target.lists[op.name] = { subkeyExisted: false, entries: [] };
          } else {
            target.lists[op.name] = {
              subkeyExisted: true,
              entries: entries.map(e => ({ name: String(e.name), type: 'String', value: String(e.value) })),
            };
          }
        } else {
          return { ok: false, error: 'reg_write_failed' };
        }
      }
      return { ok: true };
    }
    return { ok: false, error: 'reg_write_failed' };
  };
  return { state, calls, runPowerShell };
}

function createFirefoxFixture(env, folderName = 'abcd1234.default-beta', { userJsBuffer = null, extraSections = '' } = {}) {
  const ffRoot = path.join(env.APPDATA, 'Mozilla', 'Firefox');
  const profilesRoot = path.join(ffRoot, 'Profiles');
  const profileDir = path.join(profilesRoot, folderName);
  fs.mkdirSync(profileDir, { recursive: true });
  const ini = `\uFEFF[Profile0]\r\nName=Default Beta\r\nIsRelative=1\r\nPath=Profiles/${folderName}\r\nDefault=1\r\n${extraSections}`;
  fs.writeFileSync(path.join(ffRoot, 'profiles.ini'), ini, 'utf8');
  const userJsPath = path.join(profileDir, 'user.js');
  if (userJsBuffer !== null) {
    fs.writeFileSync(userJsPath, userJsBuffer);
  }
  const expectedId = `ff-${crypto.createHash('sha256').update(folderName.toLowerCase(), 'utf8').digest('hex').slice(0, 12)}`;
  return { ffRoot, profilesRoot, profileDir, userJsPath, expectedId };
}

function assertNoRawPathLeak(obj, secrets = []) {
  const text = JSON.stringify(obj);
  assert.doesNotMatch(text, /[A-Za-z]:\\\\/);
  assert.doesNotMatch(text, /SecretAlice/);
  for (const s of secrets) {
    if (s) assert.equal(text.includes(s), false, `Unexpected leaked secret substring: ${s}`);
  }
}

test('existing continuity-diagnostics exports remain intact', () => {
  assert.ok(CONTINUITY_STATES.includes('ready'));
  assert.equal(explainSubsystemState({ ready: true }).continuityState, 'ready');
});

test('presets are frozen, contain expected caps, and exclude all banned flags', () => {
  assert.equal(Object.isFrozen(BROWSER_POLICY_PRESETS), true);
  assert.equal(Object.isFrozen(BROWSER_POLICY_PRESETS.balanced.firefox), true);
  assert.equal(BROWSER_POLICY_PRESETS.balanced.totalMemoryLimitMb, 4096);
  assert.equal(BROWSER_POLICY_PRESETS.strict.totalMemoryLimitMb, 2048);
  assert.equal(BROWSER_POLICY_PRESETS.unattended.totalMemoryLimitMb, 3072);
  assert.equal(BROWSER_POLICY_PRESETS.strict.edge.SleepingTabsTimeout, 30);
  assert.equal(BROWSER_POLICY_PRESETS.strict.chrome.MemorySaverModeSavings, 2);
  assert.equal(BROWSER_POLICY_PRESETS.unattended.edge.WindowOcclusionEnabled, 0);
  assert.equal(BROWSER_POLICY_PRESETS.unattended.chrome.WindowOcclusionEnabled, 0);

  const serialized = JSON.stringify(BROWSER_POLICY_PRESETS);
  for (const banned of [
    'accessibility.force_disabled',
    'fission.autostart',
    'MOZ_DISABLE_CONTENT_SANDBOX',
    'SitePerProcess',
    'SmartTrim',
    'EmptyWorkingSet',
    'max-old-space-size',
  ]) {
    assert.equal(serialized.includes(banned), false, `Banned flag found in presets: ${banned}`);
  }
});

test('normalizePolicyUrlPattern normalizes schemes, wildcards, paths, queries, and case', () => {
  assert.equal(normalizePolicyUrlPattern('HTTPS://ChatGPT.COM/c/123?foo=bar'), 'chatgpt.com');
  assert.equal(normalizePolicyUrlPattern('http://[*.]gemini.google.com/'), 'gemini.google.com');
  assert.equal(normalizePolicyUrlPattern('  [*.]CLAUDE.AI  '), 'claude.ai');
  assert.equal(normalizePolicyUrlPattern('https://intranet.corp:8443/app#top'), 'intranet.corp:8443');
  assert.equal(normalizePolicyUrlPattern(''), '');
  assert.equal(normalizePolicyUrlPattern(null), '');
});

test('parseProlassoIni supports UTF-16LE BOM, UTF-16BE BOM (incl. odd-byte), NUL heuristic, and UTF-8', () => {
  const sample = [
    '; comment line',
    '# hash comment',
    '[SmartTrim]',
    'SmartTrimIsEnabled=True',
    'ClearStandbyList=0',
    'ClearFileCache=false',
    'IntervalMins=5',
    'AutoMinimumRAMLoad=90',
    '[ForegroundBoosting]',
    'ForegroundBoostPriorityClass=0x100',
    '[Options]',
    'UseEfficiencyMode=1',
  ].join('\r\n');

  // UTF-16LE with BOM
  const leBuf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(sample, 'utf16le')]);
  const leParsed = parseProlassoIni(leBuf);
  assert.equal(leParsed.encoding, 'utf16le');
  assert.equal(leParsed.smartTrimIsEnabled, true);
  assert.equal(leParsed.smartTrimIntervalMins, 5);
  assert.equal(leParsed.autoMinimumRamLoad, 90);
  assert.equal(leParsed.smartTrimAggressive, true);
  assert.equal(leParsed.foregroundBoostPriorityClass, 256);
  assert.equal(leParsed.foregroundBoostRealtime, true);
  assert.equal(leParsed.useEfficiencyMode, true);

  // UTF-16BE with BOM + odd trailing byte (must not throw or mutate caller buffer)
  const bePayload = Buffer.from(sample, 'utf16le');
  bePayload.swap16();
  const beOddBuf = Buffer.concat([Buffer.from([0xfe, 0xff]), bePayload, Buffer.from([0x41])]);
  const beSnapshot = Buffer.from(beOddBuf);
  const beParsed = parseProlassoIni(beOddBuf);
  assert.equal(beParsed.encoding, 'utf16be');
  assert.equal(beParsed.smartTrimAggressive, true);
  assert.equal(beParsed.foregroundBoostPriorityClass, 256);
  assert.equal(beParsed.foregroundBoostRealtime, true);
  assert.deepEqual(beOddBuf, beSnapshot);

  // BOM-less UTF-16LE detected by NUL-interleaving heuristic
  const noBomLeBuf = Buffer.from(sample, 'utf16le');
  const noBomParsed = parseProlassoIni(noBomLeBuf);
  assert.equal(noBomParsed.encoding, 'utf16le');
  assert.equal(noBomParsed.foregroundBoostRealtime, true);

  // UTF-8 with BOM + decimal 256 + ClearStandbyList=true + non-aggressive disabled case
  const utf8Sample = '\uFEFF[MEMORYMANAGEMENT]\nSmartTrimIsEnabled=0\nClearStandbyList=true\nForegroundBoostPriorityClass=256\n';
  const utf8Parsed = parseProlassoIni(Buffer.from(utf8Sample, 'utf8'));
  assert.equal(utf8Parsed.encoding, 'utf8');
  assert.equal(utf8Parsed.smartTrimIsEnabled, false);
  assert.equal(utf8Parsed.smartTrimAggressive, false);
  assert.equal(utf8Parsed.foregroundBoostRealtime, true);

  // AutoMinimumRAMLoad <= 85 triggers aggressive when enabled
  const ramBuf = Buffer.from('[SmartTrim]\nSmartTrimIsEnabled=1\nIntervalMins=60\nAutoMinimumRAMLoad=85\n', 'utf8');
  assert.equal(parseProlassoIni(ramBuf).smartTrimAggressive, true);
  const calmBuf = Buffer.from('[SmartTrim]\nSmartTrimIsEnabled=1\nIntervalMins=60\nAutoMinimumRAMLoad=86\n', 'utf8');
  assert.equal(parseProlassoIni(calmBuf).smartTrimAggressive, false);
});

test('updateFirefoxUserJsText preserves BOM at byte 0, CRLF/LF, missing newline, and rejects bad markers', () => {
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const crlfExisting = Buffer.concat([bom, Buffer.from('user_pref("user.custom", 1);', 'utf8')]);
  const added = updateFirefoxUserJsText(crlfExisting, { 'dom.ipc.processCount.webIsolated': 1 });
  assert.equal(added.ok, true);
  assert.equal(added.hasBom, true);
  assert.equal(added.eol, '\n');
  assert.deepEqual(added.buffer.subarray(0, 3), bom);
  const addedText = added.buffer.subarray(3).toString('utf8');
  assert.match(addedText, /^user_pref\("user\.custom", 1\);\n\/\/ BEGIN AgentContinue Lean Browser Policy\n/);

  // CRLF preservation
  const multiCrlf = Buffer.concat([
    bom,
    Buffer.from('user_pref("a", 1);\r\nuser_pref("b", 2);\r\n', 'utf8'),
  ]);
  const crlfRes = updateFirefoxUserJsText(multiCrlf, { 'network.prefetch-next': false });
  assert.equal(crlfRes.ok, true);
  assert.equal(crlfRes.eol, '\r\n');
  assert.deepEqual(crlfRes.buffer.subarray(0, 3), bom);
  assert.ok(crlfRes.text.includes('\r\n// BEGIN AgentContinue Lean Browser Policy\r\n'));

  // Remove managed block leaves user content intact and flags isEmptyAfterRemoval=false
  const removedWithUser = updateFirefoxUserJsText(crlfRes.buffer, null);
  assert.equal(removedWithUser.ok, true);
  assert.equal(removedWithUser.isEmptyAfterRemoval, false);
  assert.deepEqual(removedWithUser.buffer.subarray(0, 3), bom);
  assert.equal(removedWithUser.buffer.subarray(3).toString('utf8'), 'user_pref("a", 1);\r\nuser_pref("b", 2);\r\n');

  // Remove from managed-only file reports isEmptyAfterRemoval=true
  const managedOnly = updateFirefoxUserJsText(null, { 'network.prefetch-next': false });
  assert.equal(managedOnly.ok, true);
  const emptied = updateFirefoxUserJsText(managedOnly.buffer, null);
  assert.equal(emptied.ok, true);
  assert.equal(emptied.isEmptyAfterRemoval, true);

  // Invalid markers fail closed
  const badCases = [
    '// BEGIN AgentContinue Lean Browser Policy\nuser_pref("a", 1);\n',
    '// END AgentContinue Lean Browser Policy\n',
    '// BEGIN AgentContinue Lean Browser Policy\n// BEGIN AgentContinue Lean Browser Policy\n// END AgentContinue Lean Browser Policy\n',
    '// BEGIN AgentContinue Lean Browser Policy\n// END AgentContinue Lean Browser Policy\n// END AgentContinue Lean Browser Policy\n',
    '// END AgentContinue Lean Browser Policy\n// BEGIN AgentContinue Lean Browser Policy\n',
  ];
  for (const text of badCases) {
    const res = updateFirefoxUserJsText(Buffer.from(text, 'utf8'), { 'network.prefetch-next': false });
    assert.deepEqual(res, { ok: false, error: 'user_js_marker_invalid' });
  }
  // Banned pref rejected
  assert.deepEqual(
    updateFirefoxUserJsText(null, { 'accessibility.force_disabled': 1 }),
    { ok: false, error: 'invalid_override' },
  );
});

test('non-Windows fallback returns clean unsupported responses without throwing', async () => {
  const gov = createBrowserResourceGovernor({ platform: 'linux', dataDir: null });
  const status = await gov.getStatus();
  assert.equal(status.ok, true);
  assert.equal(status.supported, false);
  assert.equal(status.reason, 'windows_only');
  assert.deepEqual(status.browsers, []);
  assert.deepEqual(status.snapshots, []);
  assert.equal(status.lastApplied, null);

  const summary = await gov.getMcpSummary();
  assert.equal(summary.supported, false);
  assert.equal(summary.reason, 'windows_only');

  assert.deepEqual(await gov.plan({ preset: 'balanced' }), { ok: false, error: 'windows_only', status: 501 });
  assert.deepEqual(await gov.apply({ confirm: true, planToken: 'x' }), { ok: false, error: 'windows_only', status: 501 });
  assert.deepEqual(await gov.rollback({ confirm: true }), { ok: false, error: 'windows_only', status: 501 });
  assert.deepEqual(await gov.listSnapshots(), []);
});

test('plan validates presets and overrides', async () => {
  const root = makeTempDir();
  try {
    const env = makeFakeEnv(root);
    const dataDir = path.join(root, 'data');
    const reg = createFakeRegistry();
    const gov = createBrowserResourceGovernor({
      platform: 'win32', env, dataDir, runPowerShell: reg.runPowerShell, listRunningProcesses: async () => [],
    });

    assert.equal((await gov.plan({ preset: 'turbo' })).error, 'invalid_preset');
    assert.equal((await gov.plan({ preset: '__proto__' })).error, 'invalid_preset');
    assert.equal((await gov.plan({ preset: 'constructor' })).error, 'invalid_preset');
    for (const badLimit of [512, 65536, 2048.5, '2048', Number.NaN, null]) {
      assert.equal((await gov.plan({ preset: 'balanced', limitMb: badLimit })).error, 'invalid_limit_mb');
    }
    assert.equal((await gov.plan({ preset: 'balanced', disableHardwareAcceleration: 'yes' })).error, 'invalid_override');

    const okPlan = await gov.plan({
      preset: 'unattended',
      limitMb: 3584,
      disableHardwareAcceleration: true,
      excludeAiSites: true,
    });
    assert.equal(okPlan.ok, true);
    assert.ok(okPlan.changes.some(c => c.key === 'TotalMemoryLimitMb' && c.after.value === 3584));
    assert.ok(okPlan.changes.some(c => c.key === 'WindowOcclusionEnabled' && c.after.value === 0));
    assert.ok(okPlan.changes.some(c => c.key === 'HardwareAccelerationModeEnabled' && c.after.value === 0));
    assert.ok(okPlan.changes.some(c => c.key === 'SleepingTabsBlockedForUrls'));
    assert.ok(okPlan.changes.some(c => c.key === 'TabDiscardingExceptions'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('numbered REG_SZ list subkeys: dedup, validation, compaction preserving intranet URL, and subkeyExisted:false deletion', async () => {
  const root = makeTempDir();
  try {
    const env = makeFakeEnv(root);
    const dataDir = path.join(root, 'data');

    // Invalid entry tests: "0", "01", MultiString
    for (const badEntry of [
      { name: '0', type: 'String', value: 'a.com' },
      { name: '01', type: 'String', value: 'a.com' },
      { name: '1', type: 'MultiString', value: 'a.com' },
    ]) {
      const badReg = createFakeRegistry({
        hkcu: { edge: { lists: { SleepingTabsBlockedForUrls: { subkeyExisted: true, entries: [badEntry] } } } },
      });
      const badGov = createBrowserResourceGovernor({
        platform: 'win32', env, dataDir, runPowerShell: badReg.runPowerShell, listRunningProcesses: async () => [],
      });
      const badPlan = await badGov.plan({ preset: 'balanced', excludeAiSites: true });
      assert.equal(badPlan.ok, false);
      assert.equal(badPlan.error, 'list_subkey_invalid_entry');
    }

    // Valid existing entry + duplicate normalized form + empty (default) ignored
    const reg = createFakeRegistry({
      hkcu: {
        edge: {
          lists: {
            SleepingTabsBlockedForUrls: {
              subkeyExisted: true,
              entries: [
                { name: '', type: 'String', value: '' },
                { name: '1', type: 'String', value: 'https://intranet.corp:8443/app' },
                { name: '2', type: 'String', value: 'https://CHATGPT.COM/c/1' },
              ],
            },
          },
        },
        // chrome TabDiscardingExceptions does NOT exist yet (subkeyExisted: false)
      },
    });
    const events = [];
    const gov = createBrowserResourceGovernor({
      platform: 'win32',
      env,
      dataDir,
      runPowerShell: reg.runPowerShell,
      listRunningProcesses: async () => [],
      eventLog: { record: e => events.push(e) },
    });

    const p = await gov.plan({ preset: 'balanced', excludeAiSites: true });
    assert.equal(p.ok, true);
    const edgeListChange = p.changes.find(c => c.family === 'edge' && c.key === 'SleepingTabsBlockedForUrls');
    assert.deepEqual(edgeListChange.after.addedPatterns, ['gemini.google.com', 'claude.ai']);
    assert.deepEqual(edgeListChange.after.additions, [
      { name: '3', type: 'String', value: 'gemini.google.com' },
      { name: '4', type: 'String', value: 'claude.ai' },
    ]);

    const applied = await gov.apply({ confirm: true, planToken: p.planToken });
    assert.equal(applied.ok, true);
    assert.equal(events.at(-1).category, 'security');
    assert.equal(events.at(-1).code, 'browser_policy.applied');

    // Simulate user removing gemini ("3") and adding "[*.]contoso.edu" ("5") after apply
    reg.state.hkcu.edge.lists.SleepingTabsBlockedForUrls.entries = [
      { name: '1', type: 'String', value: 'https://intranet.corp:8443/app' },
      { name: '2', type: 'String', value: 'https://CHATGPT.COM/c/1' },
      { name: '4', type: 'String', value: 'claude.ai' },
      { name: '5', type: 'String', value: '[*.]contoso.edu' },
    ];

    const rbPreview = await gov.rollback({ snapshotId: applied.snapshotId, confirm: false });
    assert.equal(rbPreview.ok, true);
    assert.equal(rbPreview.requiresConfirm, true);

    const rb = await gov.rollback({ snapshotId: applied.snapshotId, confirm: true });
    assert.equal(rb.ok, true);
    assert.equal(events.at(-1).category, 'security');
    assert.equal(events.at(-1).code, 'browser_policy.rolled_back');

    // Edge subkey compacted sequentially 1..N preserving intranet & contoso without gaps
    assert.deepEqual(reg.state.hkcu.edge.lists.SleepingTabsBlockedForUrls, {
      subkeyExisted: true,
      entries: [
        { name: '1', type: 'String', value: 'https://intranet.corp:8443/app' },
        { name: '2', type: 'String', value: 'https://CHATGPT.COM/c/1' },
        { name: '3', type: 'String', value: '[*.]contoso.edu' },
      ],
    });
    // Chrome subkey had subkeyExisted: false and is now empty -> deleted
    assert.deepEqual(reg.state.hkcu.chrome.lists.TabDiscardingExceptions, {
      subkeyExisted: false,
      entries: [],
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('HKLM shadows are surfaced read-only in status and plan warnings without writing HKLM', async () => {
  const root = makeTempDir();
  try {
    const env = makeFakeEnv(root);
    const dataDir = path.join(root, 'data');
    const reg = createFakeRegistry({
      hklm: {
        edge: { scalars: { TotalMemoryLimitMb: { present: true, type: 'DWord', value: 8192 } } },
        chrome: { lists: { TabDiscardingExceptions: { subkeyExisted: true, entries: [{ name: '1', type: 'String', value: 'corp.local' }] } } },
      },
    });
    const gov = createBrowserResourceGovernor({
      platform: 'win32', env, dataDir, runPowerShell: reg.runPowerShell, listRunningProcesses: async () => [],
    });
    const status = await gov.getStatus();
    assert.ok(status.hklmShadows.some(s => s.family === 'edge' && s.key === 'TotalMemoryLimitMb'));
    const p = await gov.plan({ preset: 'balanced', excludeAiSites: true });
    assert.ok(p.warnings.includes('hklm_policy_shadow:edge:TotalMemoryLimitMb'));
    assert.ok(p.warnings.includes('hklm_policy_shadow:chrome:TabDiscardingExceptions'));
    const res = await gov.apply({ confirm: true, planToken: p.planToken });
    assert.equal(res.ok, true);
    assert.equal(reg.state.hklm.edge.scalars.TotalMemoryLimitMb.value, 8192);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('planToken CSPRNG uniqueness, scope, expiry, single-use, cap-16 eviction, and TOCTOU 409', async () => {
  const root = makeTempDir();
  try {
    const env = makeFakeEnv(root);
    const dataDir = path.join(root, 'data');
    const reg = createFakeRegistry();
    let clock = 1700000000000;
    const gov = createBrowserResourceGovernor({
      platform: 'win32', env, dataDir, runPowerShell: reg.runPowerShell, listRunningProcesses: async () => [], now: () => clock,
    });

    const p1 = await gov.plan({ preset: 'balanced', callerScope: 'ext:chrome-extension://abc' });
    const p2 = await gov.plan({ preset: 'balanced', callerScope: 'ext:chrome-extension://abc' });
    assert.notEqual(p1.planToken, p2.planToken);
    assert.ok(p1.planToken.length >= 43);

    assert.equal((await gov.apply({ confirm: false, planToken: p1.planToken, callerScope: 'ext:chrome-extension://abc' })).error, 'confirmation_required');
    assert.deepEqual(
      await gov.apply({ confirm: true, planToken: p1.planToken, callerScope: 'local-ui' }),
      { ok: false, error: 'plan_scope_mismatch', status: 403 },
    );

    // Expire p1
    clock += 10 * 60 * 1000 + 1;
    assert.deepEqual(
      await gov.apply({ confirm: true, planToken: p1.planToken, callerScope: 'ext:chrome-extension://abc' }),
      { ok: false, error: 'plan_expired', status: 400 },
    );

    // Cap-16: create 17 tokens; #1 must be evicted while #17 works
    const tokens = [];
    for (let i = 0; i < 17; i++) {
      const pi = await gov.plan({ preset: 'balanced', callerScope: 'cli' });
      tokens.push(pi.planToken);
    }
    assert.deepEqual(
      await gov.apply({ confirm: true, planToken: tokens[0], callerScope: 'cli' }),
      { ok: false, error: 'invalid_plan_token', status: 400 },
    );

    // TOCTOU drift check
    reg.state.hkcu.edge.scalars.TotalMemoryLimitMb = { present: true, type: 'DWord', value: 6144 };
    assert.deepEqual(
      await gov.apply({ confirm: true, planToken: tokens[16], callerScope: 'cli' }),
      { ok: false, error: 'plan_stale', status: 409 },
    );
    // Single-use: reusing tokens[16] now yields invalid_plan_token
    assert.deepEqual(
      await gov.apply({ confirm: true, planToken: tokens[16], callerScope: 'cli' }),
      { ok: false, error: 'invalid_plan_token', status: 400 },
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cross-process lockfile blocks live contention and recovers stale locks', async () => {
  const root = makeTempDir();
  try {
    const env = makeFakeEnv(root);
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const lockPath = path.join(dataDir, 'browser-policy.lock');
    const reg = createFakeRegistry();
    const clock = 1700000000000;
    const gov = createBrowserResourceGovernor({
      platform: 'win32',
      env,
      dataDir,
      runPowerShell: reg.runPowerShell,
      listRunningProcesses: async () => [],
      now: () => clock,
      pidAlive: pid => pid === 4242,
    });

    // Live PID + fresh timestamp -> 409
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 4242, at: clock - 1000, token: 'other' }), 'utf8');
    const pLive = await gov.plan({ preset: 'balanced' });
    assert.deepEqual(
      await gov.apply({ confirm: true, planToken: pLive.planToken }),
      { ok: false, error: 'browser_policy_in_progress', status: 409 },
    );

    // Dead PID -> recovered and lock removed in finally
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999, at: clock - 1000, token: 'dead' }), 'utf8');
    const pDead = await gov.plan({ preset: 'balanced' });
    const applied = await gov.apply({ confirm: true, planToken: pDead.planToken });
    assert.equal(applied.ok, true);
    assert.equal(fs.existsSync(lockPath), false);

    // Expired timestamp even with live PID -> recovered
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 4242, at: clock - 120000, token: 'old' }), 'utf8');
    const rb = await gov.rollback({ snapshotId: applied.snapshotId, confirm: true });
    assert.equal(rb.ok, true);
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('snapshotId rejects traversal, symlinks, hardlinks, oversize, realpath escape, and prunes to latest 10', async () => {
  const root = makeTempDir();
  try {
    const env = makeFakeEnv(root);
    const dataDir = path.join(root, 'data');
    const backupsDir = path.join(dataDir, 'browser-policy-backups');
    fs.mkdirSync(backupsDir, { recursive: true });
    const reg = createFakeRegistry();
    const badId = '1700000000000-abcdef012345';
    const badSnapPath = path.join(backupsDir, `${badId}.json`);
    fs.writeFileSync(badSnapPath, JSON.stringify({ snapshotId: badId, createdAt: '2025-01-01T00:00:00.000Z', preset: 'balanced', changeCount: 1 }));

    const gov = createBrowserResourceGovernor({
      platform: 'win32', env, dataDir, runPowerShell: reg.runPowerShell, listRunningProcesses: async () => [],
    });
    assert.deepEqual(await gov.rollback({ snapshotId: '../evil', confirm: true }), { ok: false, error: 'snapshot_invalid', status: 400 });
    assert.deepEqual(await gov.rollback({ snapshotId: 'bad-id', confirm: true }), { ok: false, error: 'snapshot_invalid', status: 400 });

    // Symlink check via fsImpl wrapper
    const symlinkFs = {
      ...fs,
      lstatSync(p, ...rest) {
        const st = fs.lstatSync(p, ...rest);
        if (path.resolve(p) === path.resolve(badSnapPath)) {
          return { ...st, isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false, nlink: 1, size: st.size };
        }
        return st;
      },
      realpathSync: fs.realpathSync,
    };
    const symGov = createBrowserResourceGovernor({
      platform: 'win32', env, dataDir, fsImpl: symlinkFs, runPowerShell: reg.runPowerShell, listRunningProcesses: async () => [],
    });
    assert.deepEqual(await symGov.rollback({ snapshotId: badId, confirm: true }), { ok: false, error: 'snapshot_invalid', status: 400 });

    // Hardlink nlink === 2 rejected
    const hardlinkFs = {
      ...fs,
      lstatSync(p, ...rest) {
        const st = fs.lstatSync(p, ...rest);
        if (path.resolve(p) === path.resolve(badSnapPath)) {
          return { ...st, isSymbolicLink: () => false, isFile: () => true, isDirectory: () => false, nlink: 2, size: st.size };
        }
        return st;
      },
      realpathSync: fs.realpathSync,
    };
    const hlGov = createBrowserResourceGovernor({
      platform: 'win32', env, dataDir, fsImpl: hardlinkFs, runPowerShell: reg.runPowerShell, listRunningProcesses: async () => [],
    });
    assert.deepEqual(await hlGov.rollback({ snapshotId: badId, confirm: true }), { ok: false, error: 'snapshot_invalid', status: 400 });

    // realpathSync.native escape rejected
    const escapeFs = {
      ...fs,
      realpathSync: Object.assign(p => fs.realpathSync(p), {
        native(p) {
          if (path.resolve(p) === path.resolve(badSnapPath)) return path.join(root, 'outside.json');
          return fs.realpathSync.native(p);
        },
      }),
    };
    const escGov = createBrowserResourceGovernor({
      platform: 'win32', env, dataDir, fsImpl: escapeFs, runPowerShell: reg.runPowerShell, listRunningProcesses: async () => [],
    });
    assert.deepEqual(await escGov.rollback({ snapshotId: badId, confirm: true }), { ok: false, error: 'snapshot_invalid', status: 400 });

    // Pruning keeps latest 10 snapshots
    let t = 1700000001000;
    const pruneGov = createBrowserResourceGovernor({
      platform: 'win32', env, dataDir, runPowerShell: reg.runPowerShell, listRunningProcesses: async () => [], now: () => t++,
    });
    for (let i = 0; i < 12; i++) {
      const pi = await pruneGov.plan({ preset: i % 2 === 0 ? 'balanced' : 'strict' });
      const ai = await pruneGov.apply({ confirm: true, planToken: pi.planToken });
      assert.equal(ai.ok, true);
    }
    const list = await pruneGov.listSnapshots();
    assert.equal(list.length, 10);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Firefox profiles discovery rejects IsRelative=0 outside Profiles, retries renameSync with backoff, cleans temp, and handles partial-apply', async () => {
  const root = makeTempDir();
  try {
    const env = makeFakeEnv(root);
    const dataDir = path.join(root, 'data');
    const outsideDir = path.join(root, 'outside-profile');
    fs.mkdirSync(outsideDir, { recursive: true });
    const ff = createFirefoxFixture(env, 'abcd1234.default-beta', {
      extraSections: `\r\n[Profile1]\r\nName=Evil\r\nIsRelative=0\r\nPath=${outsideDir}\r\n`,
    });

    // Inject EPERM twice then succeed; verify sleep backoff delays 20, 40
    const sleeps = [];
    let renameCalls = 0;
    const retryFs = {
      ...fs,
      renameSync(src, dst) {
        if (path.resolve(dst) === path.resolve(ff.userJsPath)) {
          renameCalls += 1;
          if (renameCalls <= 2) {
            const err = new Error('busy');
            err.code = renameCalls === 1 ? 'EPERM' : 'EBUSY';
            throw err;
          }
        }
        return fs.renameSync(src, dst);
      },
      realpathSync: fs.realpathSync,
    };
    const reg = createFakeRegistry();
    const gov = createBrowserResourceGovernor({
      platform: 'win32',
      env,
      dataDir,
      fsImpl: retryFs,
      runPowerShell: reg.runPowerShell,
      listRunningProcesses: async () => [],
      sleep: async ms => { sleeps.push(ms); },
    });

    const status = await gov.getStatus();
    assert.equal(status.firefoxProfiles.length, 1);
    assert.equal(status.firefoxProfiles[0].id, ff.expectedId);
    assertNoRawPathLeak(status, [ff.profileDir, outsideDir, env.APPDATA, env.LOCALAPPDATA, env.ProgramData]);

    const p = await gov.plan({ preset: 'balanced' });
    const a = await gov.apply({ confirm: true, planToken: p.planToken });
    assert.equal(a.ok, true);
    assert.equal(renameCalls, 3);
    assert.deepEqual(sleeps, [20, 40]);
    assert.equal(fs.existsSync(ff.userJsPath), true);

    // Rollback deletes user.js because existed:false and file is empty after block removal
    const rb = await gov.rollback({ snapshotId: a.snapshotId, confirm: true });
    assert.equal(rb.ok, true);
    assert.equal(fs.existsSync(ff.userJsPath), false);

    // Partial-apply recovery: renameSync fails all 6 attempts -> keeps snapshotId on disk and cleans temp file
    const failSleeps = [];
    let failRenames = 0;
    const failFs = {
      ...fs,
      renameSync(src, dst) {
        if (path.resolve(dst) === path.resolve(ff.userJsPath)) {
          failRenames += 1;
          const err = new Error(`locked ${ff.userJsPath}`);
          err.code = 'EACCES';
          throw err;
        }
        return fs.renameSync(src, dst);
      },
      realpathSync: fs.realpathSync,
    };
    const partialGov = createBrowserResourceGovernor({
      platform: 'win32',
      env,
      dataDir,
      fsImpl: failFs,
      runPowerShell: reg.runPowerShell,
      listRunningProcesses: async () => [],
      sleep: async ms => { failSleeps.push(ms); },
    });
    const p2 = await partialGov.plan({ preset: 'strict' });
    const a2 = await partialGov.apply({ confirm: true, planToken: p2.planToken });
    assert.equal(a2.ok, false);
    assert.equal(a2.error, 'user_js_write_failed');
    assert.equal(a2.status, 500);
    assert.equal(a2.partialFailure, true);
    assert.match(a2.snapshotId, /^\d{13}-[a-f0-9]{12}$/);
    assert.equal(failRenames, 6);
    assert.deepEqual(failSleeps, [20, 40, 60, 80, 100]);
    assert.ok((await partialGov.listSnapshots()).some(s => s.snapshotId === a2.snapshotId));
    assert.equal(fs.readdirSync(ff.profileDir).filter(f => f.endsWith('.tmp')).length, 0);
    assertNoRawPathLeak(a2, [ff.userJsPath, env.APPDATA]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('conflict detection reports UTF-16LE prolasso.ini conflicts, dual optimizer, and zero raw paths', async () => {
  const root = makeTempDir();
  try {
    const env = makeFakeEnv(root);
    const dataDir = path.join(root, 'data');
    const lassoDir = path.join(env.ProgramData, 'ProcessLasso', 'config');
    fs.mkdirSync(lassoDir, { recursive: true });
    const iniText = '[SmartTrim]\r\nSmartTrimIsEnabled=1\r\nIntervalMins=1\r\n[ForegroundBoosting]\r\nForegroundBoostPriorityClass=0x100\r\n[Options]\r\nUseEfficiencyMode=true\r\n';
    fs.writeFileSync(path.join(lassoDir, 'prolasso.ini'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(iniText, 'utf16le')]));

    const reg = createFakeRegistry();
    const gov = createBrowserResourceGovernor({
      platform: 'win32',
      env,
      dataDir,
      runPowerShell: reg.runPowerShell,
      listRunningProcesses: async () => ['EnergyStarX.exe', 'ProcessGovernor.exe', 'chrome.exe'],
    });
    const status = await gov.getStatus();
    assert.equal(status.conflicts.prolassoIniFound, true);
    assert.equal(status.conflicts.smartTrimAggressive, true);
    assert.equal(status.conflicts.foregroundBoostRealtime, true);
    assert.equal(status.conflicts.dualOptimizerConflict, true);
    assert.equal(status.conflicts.efficiencyModeEnabled, true);
    assertNoRawPathLeak(status, [env.ProgramData, lassoDir, env.LOCALAPPDATA, env.APPDATA]);

    const mcp = await gov.getMcpSummary();
    assert.equal(mcp.conflicts.dualOptimizerConflict, true);
    assertNoRawPathLeak(mcp, [env.ProgramData, lassoDir, env.LOCALAPPDATA, env.APPDATA]);

    // Symlinked prolasso.ini skipped safely
    const symFs = {
      ...fs,
      lstatSync(p, ...rest) {
        const st = fs.lstatSync(p, ...rest);
        if (path.resolve(p) === path.resolve(path.join(lassoDir, 'prolasso.ini'))) {
          return { ...st, isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false, nlink: 1, size: st.size };
        }
        return st;
      },
      realpathSync: fs.realpathSync,
    };
    const safeGov = createBrowserResourceGovernor({
      platform: 'win32', env, dataDir, fsImpl: symFs, runPowerShell: reg.runPowerShell, listRunningProcesses: async () => [],
    });
    const safeStatus = await safeGov.getStatus();
    assert.equal(safeStatus.conflicts.prolassoIniFound, false);
    assertNoRawPathLeak(safeStatus, [env.ProgramData, lassoDir]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('mcp-security protects browser-policy-state.json, browser-policy.lock, and browser-policy-backups in all 4 guards', () => {
  const root = makeTempDir();
  try {
    const customPolicy = path.join(root, 'custom-data', 'bridge-policy.json');
    const customDir = path.dirname(customPolicy);
    fs.mkdirSync(path.join(customDir, 'browser-policy-backups'), { recursive: true });
    const guard = createSecurityGuard({
      platform: 'win32',
      policyFilePath: customPolicy,
      fullAccess: true,
      protectSensitivePaths: true,
    });

    // 1. SENSITIVE_PATH_PATTERNS (anchored under AgentContinueBridge AND standalone)
    const blockedPaths = [
      'C:\\Users\\alice\\AppData\\Local\\AgentContinueBridge\\browser-policy-state.json',
      'C:\\Users\\alice\\AppData\\Local\\AgentContinueBridge\\browser-policy-state.json.tmp.1234.abcd',
      'C:\\Users\\alice\\AppData\\Local\\AgentContinueBridge\\browser-policy.lock',
      'C:\\Users\\alice\\AppData\\Local\\AgentContinueBridge\\browser-policy.lock.tmp.99',
      'C:\\Users\\alice\\AppData\\Local\\AgentContinueBridge\\browser-policy-backups\\1700000000000-abcdef012345.json',
      path.join(customDir, 'browser-policy-state.json'),
      path.join(customDir, 'browser-policy-state.json.tmp.42.ab12'),
      path.join(customDir, 'browser-policy.lock'),
      path.join(customDir, 'browser-policy.lock.tmp.42'),
      path.join(customDir, 'browser-policy-backups'),
      path.join(customDir, 'browser-policy-backups', 'nested', '1700000000000-abcdef012345.json'),
    ];
    for (const p of blockedPaths) {
      assert.equal(
        isSensitivePath(p, { policyFilePath: customPolicy, platform: 'win32' }),
        true,
        `Expected sensitive path blocked: ${p}`,
      );
      assert.equal(guard.evaluateToolCall({ toolName: 'read_file', args: { path: p } }).allowed, false);
    }

    // Sibling prefix must NOT falsely match unrelated directory name
    assert.equal(
      isSensitivePath(path.join(customDir, 'browser-policy-backups-other', 'ok.txt'), { policyFilePath: customPolicy, platform: 'win32' }),
      false,
    );

    // 2. SENSITIVE_CONTAINER_DIR_PATTERNS
    assert.equal(
      isSensitivePath(path.join(customDir, 'browser-policy-backups'), {
        policyFilePath: customPolicy,
        includeContainerDirs: true,
        platform: 'win32',
      }),
      true,
    );
    assert.equal(
      guard.evaluateToolCall({
        toolName: 'move_file',
        args: { source: path.join(customDir, 'browser-policy-backups'), destination: path.join(root, 'stolen') },
      }).allowed,
      false,
    );

    // 3. SENSITIVE_SHELL_PATTERNS
    for (const cmd of [
      'Get-Content $env:LOCALAPPDATA\\AgentContinueBridge\\browser-policy-state.json',
      'Remove-Item C:\\data\\browser-policy.lock',
      'Get-ChildItem C:\\data\\browser-policy-backups',
    ]) {
      assert.equal(
        guard.evaluateToolCall({ toolName: 'windows_powershell', args: { script: cmd } }).code,
        'sensitive_shell_blocked',
      );
    }

    // 4. Custom --data-dir protectedSiblings prefix check via guard
    assert.equal(
      guard.evaluateToolCall({
        toolName: 'write_file',
        args: { path: path.join(customDir, 'browser-policy-backups', 'tamper.json'), content: '{}' },
      }).code,
      'sensitive_path_blocked',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Goldfish regression: two-arg plan(body, { callerScope }) overrides spoofed callerScope', async () => {
  const root = makeTempDir('ac-brp-scope2-');
  try {
    const env = makeFakeEnv(root);
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const reg = createFakeRegistry();
    const gov = createBrowserResourceGovernor({
      platform: 'win32',
      env,
      dataDir,
      runPowerShell: reg.runPowerShell,
      listRunningProcesses: async () => [],
      now: () => 1700000000000,
    });
    const plan = await gov.plan(
      { preset: 'balanced', callerScope: 'local-ui' },
      { callerScope: 'ext:chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
    );
    assert.equal(plan.ok, true);
    const wrongApply = await gov.apply({ confirm: true, planToken: plan.planToken, callerScope: 'local-ui' });
    assert.equal(wrongApply.ok, false);
    assert.equal(wrongApply.error, 'plan_scope_mismatch');
    assert.equal(wrongApply.status, 403);

    const plan2 = await gov.plan(
      { preset: 'balanced', callerScope: 'local-ui' },
      { callerScope: 'ext:chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
    );
    const okApply = await gov.apply({
      confirm: true,
      planToken: plan2.planToken,
      callerScope: 'ext:chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    });
    assert.equal(okApply.ok, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Goldfish regression: Firefox rollback restores prior managed block and skips already rolled-back default snapshot', async () => {
  const root = makeTempDir('ac-brp-ffrb-');
  try {
    const env = makeFakeEnv(root);
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const ffRoot = path.join(env.APPDATA, 'Mozilla', 'Firefox');
    const profDir = path.join(ffRoot, 'Profiles', 'abc123.default');
    fs.mkdirSync(profDir, { recursive: true });
    fs.writeFileSync(path.join(ffRoot, 'profiles.ini'), '[Profile0]\nName=default\nIsRelative=1\nPath=Profiles/abc123.default\nDefault=1\n');
    const userJs = path.join(profDir, 'user.js');
    fs.writeFileSync(userJs, 'user_pref("custom.pref", true);\n', 'utf8');

    const reg = createFakeRegistry();
    let ts = 1700000000000;
    const gov = createBrowserResourceGovernor({
      platform: 'win32',
      env,
      dataDir,
      runPowerShell: reg.runPowerShell,
      listRunningProcesses: async () => [],
      now: () => (ts += 1000),
    });

    const p1 = await gov.plan({ preset: 'balanced' }, { callerScope: 'cli' });
    assert.equal((await gov.apply({ confirm: true, planToken: p1.planToken, callerScope: 'cli' })).ok, true);
    const afterBalanced = fs.readFileSync(userJs, 'utf8');
    assert.match(afterBalanced, /browser\.cache\.memory\.capacity", 65536/);

    const p2 = await gov.plan({ preset: 'strict' }, { callerScope: 'cli' });
    const a2 = await gov.apply({ confirm: true, planToken: p2.planToken, callerScope: 'cli' });
    assert.equal(a2.ok, true);
    assert.match(fs.readFileSync(userJs, 'utf8'), /browser\.cache\.memory\.capacity", 32768/);

    const rb = await gov.rollback({ confirm: true });
    assert.equal(rb.ok, true);
    assert.equal(rb.snapshotId, a2.snapshotId);
    const afterRollback = fs.readFileSync(userJs, 'utf8');
    assert.match(afterRollback, /custom\.pref", true/);
    assert.match(afterRollback, /browser\.cache\.memory\.capacity", 65536/, 'prior balanced managed block must be restored');

    // Repeated default rollback must not re-target the already rolled-back snapshot.
    const rbAgain = await gov.rollback({ confirm: true });
    assert.equal(rbAgain.ok, false);
    assert.equal(rbAgain.error, 'snapshot_not_found');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Goldfish regression: unreadable Firefox user.js fails closed in plan() and CLI scopes governor flags', async () => {
  const { parseBridgeCliArgs } = await import('../bridge/windows-bridge-cli.mjs');
  const root = makeTempDir('ac-brp-fferr-');
  try {
    const env = makeFakeEnv(root);
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const ffRoot = path.join(env.APPDATA, 'Mozilla', 'Firefox');
    const profDir = path.join(ffRoot, 'Profiles', 'def456.default');
    fs.mkdirSync(profDir, { recursive: true });
    fs.writeFileSync(path.join(ffRoot, 'profiles.ini'), '[Profile0]\nName=default\nIsRelative=1\nPath=Profiles/def456.default\nDefault=1\n');
    const userJs = path.join(profDir, 'user.js');
    fs.writeFileSync(userJs, 'user_pref("custom.pref", true);\n', 'utf8');

    const realRead = fs.readFileSync.bind(fs);
    const fsWrapper = {
      ...fs,
      readFileSync(p, ...rest) {
        if (path.resolve(String(p)) === path.resolve(userJs)) {
          throw Object.assign(new Error('EACCES secret'), { code: 'EACCES' });
        }
        return realRead(p, ...rest);
      },
    };
    const reg = createFakeRegistry();
    const gov = createBrowserResourceGovernor({
      platform: 'win32',
      env,
      fsImpl: fsWrapper,
      dataDir,
      runPowerShell: reg.runPowerShell,
      listRunningProcesses: async () => [],
      now: () => 1700000000000,
    });
    const plan = await gov.plan({ preset: 'balanced' }, { callerScope: 'cli' });
    assert.equal(plan.ok, false);
    assert.equal(plan.error, 'user_js_read_failed');
    assert.equal(plan.status, 500);

    // CLI scoping check: flags ignored/unparsed outside browser-policy
    const otherCmd = parseBridgeCliArgs(['status', '--limit-mb', '999', '--confirm']);
    assert.equal(otherCmd.limitMb, null);
    assert.equal(otherCmd.confirm, false);
    const bpCmd = parseBridgeCliArgs(['browser-policy', 'apply', '--preset', 'strict', '--limit-mb', '3072', '--confirm']);
    assert.equal(bpCmd.subcommand, 'apply');
    assert.equal(bpCmd.preset, 'strict');
    assert.equal(bpCmd.limitMb, 3072);
    assert.equal(bpCmd.confirm, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Goldfish regression: HTTP /ext/browser-policy/plan -> apply binds callerScope to origin and blocks spoofing', async () => {
  const { createStreamableHttpBridge } = await import('../bridge/streamable-http-server.mjs');
  const { DEV_EXTENSION_ID } = await import('../bridge/extension-pairing.mjs');
  const root = makeTempDir('ac-brp-http-');
  let bridge;
  try {
    const env = makeFakeEnv(root);
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const reg = createFakeRegistry();
    const gov = createBrowserResourceGovernor({
      platform: 'win32',
      env,
      dataDir,
      runPowerShell: reg.runPowerShell,
      listRunningProcesses: async () => [],
      now: () => 1700000000000,
    });
    bridge = createStreamableHttpBridge({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      browserPolicyGovernor: gov,
      version: '6.8.0',
    });
    const { port, localControlToken: localToken } = await bridge.start();
    const base = `http://127.0.0.1:${port}`;
    const extOrigin = `chrome-extension://${DEV_EXTENSION_ID}`;
    const openPair = await fetch(`${base}/api/open-pairing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: base,
        'X-Bridge-Local-Token': localToken,
      },
      body: JSON.stringify({ maxUses: 1, ttlSec: 60 }),
    });
    const openBody = await openPair.json();
    assert.equal(openBody.ok, true);
    const pairRes = await fetch(`${base}/ext/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: extOrigin },
      body: JSON.stringify({ pairCode: openBody.pairCode }),
    });
    const pairBody = await pairRes.json();
    assert.equal(pairBody.ok, true);

    // Attempt callerScope spoofing in request body; server must bind token strictly to ext:<origin>
    const planRes = await fetch(`${base}/ext/browser-policy/plan`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: extOrigin,
        'X-Agent-Continue-Ext-Token': pairBody.token,
      },
      body: JSON.stringify({ preset: 'balanced', callerScope: 'local-ui' }),
    });
    assert.equal(planRes.status, 200);
    const planBody = await planRes.json();
    assert.equal(planBody.ok, true);

    // Local /api apply must fail with 403 plan_scope_mismatch
    const spoofTry = await fetch(`${base}/api/browser-policy/apply`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: base,
        'X-Bridge-Local-Token': localToken,
      },
      body: JSON.stringify({ confirm: true, planToken: planBody.planToken }),
    });
    assert.equal(spoofTry.status, 403);
    assert.equal((await spoofTry.json()).error, 'plan_scope_mismatch');

    // Fresh /ext plan -> /ext apply must succeed (200)
    const plan2Res = await fetch(`${base}/ext/browser-policy/plan`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: extOrigin,
        'X-Agent-Continue-Ext-Token': pairBody.token,
      },
      body: JSON.stringify({ preset: 'balanced', callerScope: 'local-ui' }),
    });
    const plan2Body = await plan2Res.json();
    const applyRes = await fetch(`${base}/ext/browser-policy/apply`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: extOrigin,
        'X-Agent-Continue-Ext-Token': pairBody.token,
      },
      body: JSON.stringify({ confirm: true, planToken: plan2Body.planToken }),
    });
    assert.equal(applyRes.status, 200);
    const applyBody = await applyRes.json();
    assert.equal(applyBody.ok, true);
  } finally {
    await bridge?.stop?.();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('WS-A regression: parseProlassoIni resolves SmartTrim* aliases, section precedence, OutOfControlProcessRestraint, and BoostForegroundProcess gating', () => {
  const toUtf16Le = text => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);

  // (a) UTF-16LE SmartTrim* aliases with SmartTrimIsEnabled=true vs false
  const aliasedEnabled = toUtf16Le([
    '[OutOfControlProcessRestraint]',
    'SmartTrimIsEnabled=true',
    'SmartTrimClearStandbyList=true',
    'SmartTrimClearFileCache=true',
    'SmartTrimAutoMinimumRAMLoad=80',
  ].join('\r\n'));
  const enabledParsed = parseProlassoIni(aliasedEnabled);
  assert.equal(enabledParsed.encoding, 'utf16le');
  assert.equal(enabledParsed.smartTrimIsEnabled, true);
  assert.equal(enabledParsed.clearStandbyList, true);
  assert.equal(enabledParsed.clearFileCache, true);
  assert.equal(enabledParsed.autoMinimumRamLoad, 80);
  assert.equal(enabledParsed.smartTrimAggressive, true);

  const aliasedDisabled = toUtf16Le([
    '[OutOfControlProcessRestraint]',
    'SmartTrimIsEnabled=false',
    'SmartTrimClearStandbyList=true',
    'SmartTrimClearFileCache=true',
    'SmartTrimAutoMinimumRAMLoad=80',
  ].join('\r\n'));
  const disabledParsed = parseProlassoIni(aliasedDisabled);
  assert.equal(disabledParsed.encoding, 'utf16le');
  assert.equal(disabledParsed.smartTrimIsEnabled, false);
  assert.equal(disabledParsed.clearStandbyList, true);
  assert.equal(disabledParsed.clearFileCache, true);
  assert.equal(disabledParsed.autoMinimumRamLoad, 80);
  assert.equal(disabledParsed.smartTrimAggressive, false);

  // (b) Same-section unprefixed false/0 wins over SmartTrim* alias
  const sameSectionPrimary = parseProlassoIni(toUtf16Le([
    '[SmartTrim]',
    'SmartTrimIsEnabled=true',
    'ClearStandbyList=false',
    'SmartTrimClearStandbyList=true',
    'ClearFileCache=0',
    'SmartTrimClearFileCache=true',
    'AutoMinimumRAMLoad=0',
    'SmartTrimAutoMinimumRAMLoad=95',
    'SmartTrimIntervalMins=30',
    'IntervalMins=2',
  ].join('\r\n')));
  assert.equal(sameSectionPrimary.clearStandbyList, false);
  assert.equal(sameSectionPrimary.clearFileCache, false);
  assert.equal(sameSectionPrimary.autoMinimumRamLoad, 0);
  assert.equal(sameSectionPrimary.smartTrimIntervalMins, 30);
  assert.equal(sameSectionPrimary.smartTrimAggressive, true);

  // Same-section unprefixed false/90 keeps aggressive false (not overridden by alias)
  const sameSectionNonAgg = parseProlassoIni(toUtf16Le([
    '[SmartTrim]',
    'SmartTrimIsEnabled=true',
    'ClearStandbyList=false',
    'SmartTrimClearStandbyList=true',
    'ClearFileCache=false',
    'SmartTrimClearFileCache=true',
    'AutoMinimumRAMLoad=92',
    'SmartTrimAutoMinimumRAMLoad=70',
    'SmartTrimIntervalMins=30',
    'IntervalMins=1',
  ].join('\r\n')));
  assert.equal(sameSectionNonAgg.clearStandbyList, false);
  assert.equal(sameSectionNonAgg.clearFileCache, false);
  assert.equal(sameSectionNonAgg.autoMinimumRamLoad, 92);
  assert.equal(sameSectionNonAgg.smartTrimIntervalMins, 30);
  assert.equal(sameSectionNonAgg.smartTrimAggressive, false);

  // Higher-priority section SmartTrim* alias is NOT overridden by lower-priority section unprefixed key
  const crossSectionAlias = parseProlassoIni(toUtf16Le([
    '[SmartTrim]',
    'SmartTrimIsEnabled=true',
    'SmartTrimClearStandbyList=true',
    'SmartTrimClearFileCache=true',
    'SmartTrimAutoMinimumRAMLoad=80',
    '[OutOfControlProcessRestraint]',
    'ClearStandbyList=false',
    'ClearFileCache=false',
    'AutoMinimumRAMLoad=95',
    '[Options]',
    'ClearStandbyList=false',
    'ClearFileCache=false',
    'AutoMinimumRAMLoad=99',
  ].join('\r\n')));
  assert.equal(crossSectionAlias.clearStandbyList, true);
  assert.equal(crossSectionAlias.clearFileCache, true);
  assert.equal(crossSectionAlias.autoMinimumRamLoad, 80);
  assert.equal(crossSectionAlias.smartTrimAggressive, true);

  // OutOfControlProcessRestraint precedes ProcessDefaults/Options/General and follows ForegroundBoosting
  const restraintOrder = parseProlassoIni(toUtf16Le([
    '[ProcessDefaults]',
    'ClearStandbyList=false',
    'ForegroundBoostPriorityClass=0x80',
    '[OutOfControlProcessRestraint]',
    'SmartTrimIsEnabled=true',
    'SmartTrimClearStandbyList=true',
    'ForegroundBoostPriorityClass=0x20',
    '[ForegroundBoosting]',
    'ForegroundBoostPriorityClass=0x100',
  ].join('\r\n')));
  assert.equal(restraintOrder.clearStandbyList, true);
  assert.equal(restraintOrder.foregroundBoostPriorityClass, 256);
  assert.equal(restraintOrder.foregroundBoostRealtime, true);

  // Empty primary SmartTrimIntervalMins= wins strictly over same-section IntervalMins=5 (no fallback)
  const emptyPrimaryInterval = parseProlassoIni(toUtf16Le([
    '[SmartTrim]',
    'SmartTrimIsEnabled=true',
    'SmartTrimIntervalMins=',
    'IntervalMins=5',
  ].join('\r\n')));
  assert.equal(emptyPrimaryInterval.smartTrimIntervalMins, null);
  assert.equal(emptyPrimaryInterval.smartTrimAggressive, false);

  // (c) BoostForegroundProcess gating on foregroundBoostRealtime
  const boostFalse = parseProlassoIni(toUtf16Le([
    '[ForegroundBoosting]',
    'BoostForegroundProcess=false',
    'ForegroundBoostPriorityClass=0x100',
  ].join('\r\n')));
  assert.equal(boostFalse.foregroundBoostPriorityClass, 256);
  assert.equal(boostFalse.foregroundBoostRealtime, false);

  const boostZero = parseProlassoIni(toUtf16Le([
    '[ForegroundBoosting]',
    'BoostForegroundProcess=0',
    'ForegroundBoostPriorityClass=0x100',
  ].join('\r\n')));
  assert.equal(boostZero.foregroundBoostPriorityClass, 256);
  assert.equal(boostZero.foregroundBoostRealtime, false);

  const boostTrue = parseProlassoIni(toUtf16Le([
    '[ForegroundBoosting]',
    'BoostForegroundProcess=true',
    'ForegroundBoostPriorityClass=0x100',
  ].join('\r\n')));
  assert.equal(boostTrue.foregroundBoostPriorityClass, 256);
  assert.equal(boostTrue.foregroundBoostRealtime, true);

  const boostOmitted = parseProlassoIni(toUtf16Le([
    '[ForegroundBoosting]',
    'ForegroundBoostPriorityClass=0x100',
  ].join('\r\n')));
  assert.equal(boostOmitted.foregroundBoostPriorityClass, 256);
  assert.equal(boostOmitted.foregroundBoostRealtime, true);

  // Verify return object schema has no extra fields
  assert.deepEqual(
    Object.keys(boostOmitted).sort(),
    [
      'autoMinimumRamLoad',
      'clearFileCache',
      'clearStandbyList',
      'encoding',
      'foregroundBoostPriorityClass',
      'foregroundBoostRealtime',
      'sections',
      'smartTrimAggressive',
      'smartTrimIntervalMins',
      'smartTrimIsEnabled',
      'useEfficiencyMode',
    ],
  );
});

test('WS-A regression: CLI browser-policy apply fails closed when paused or unreadable while rollback stays allowed', async () => {
  const { runBridgeCli } = await import('../bridge/windows-bridge-cli.mjs');
  const root = makeTempDir('ac-brp-paused-cli-');
  const prevExitCode = process.exitCode;
  const origLog = console.log;
  const capture = async (argv, governor) => {
    const lines = [];
    process.exitCode = undefined;
    console.log = (...args) => lines.push(args.map(String).join(' '));
    try {
      await runBridgeCli(argv, { browserPolicyGovernor: governor });
      return { exitCode: process.exitCode ?? 0, output: lines.join('\n') };
    } finally {
      console.log = origLog;
      process.exitCode = prevExitCode;
    }
  };
  try {
    const pausedDir = path.join(root, 'paused');
    fs.mkdirSync(pausedDir, { recursive: true });
    fs.writeFileSync(path.join(pausedDir, 'bridge-policy.json'), JSON.stringify({ paused: true }), 'utf8');

    const corruptDir = path.join(root, 'corrupt');
    fs.mkdirSync(corruptDir, { recursive: true });
    fs.writeFileSync(path.join(corruptDir, 'bridge-policy.json'), '{not-valid-json', 'utf8');

    let planCalls = 0;
    let applyCalls = 0;
    let rollbackCalls = 0;
    const gov = {
      async plan() {
        planCalls += 1;
        return { ok: true, planToken: 'tok-test', preset: 'unattended', changes: [] };
      },
      async apply() {
        applyCalls += 1;
        return { ok: true, preset: 'unattended', snapshotId: '1700000000000-abcdef012345' };
      },
      async rollback(args) {
        rollbackCalls += 1;
        return { ok: true, snapshotId: args.snapshotId || 'latest', restored: true };
      },
    };

    // Paused --json apply
    const pausedJson = await capture(
      ['browser-policy', 'apply', '--preset', 'unattended', '--confirm', '--data-dir', pausedDir, '--json'],
      gov,
    );
    assert.notEqual(pausedJson.exitCode, 0);
    assert.deepEqual(JSON.parse(pausedJson.output), { ok: false, error: 'bridge_paused', status: 423 });
    assert.equal(planCalls, 0);
    assert.equal(applyCalls, 0);

    // Paused human apply
    const pausedHuman = await capture(
      ['browser-policy', 'apply', '--preset', 'unattended', '--confirm', '--data-dir', pausedDir],
      gov,
    );
    assert.notEqual(pausedHuman.exitCode, 0);
    assert.match(pausedHuman.output, /bridge_paused/);
    assert.match(pausedHuman.output, /in-process/);
    assert.match(pausedHuman.output, /--port/);
    assert.match(pausedHuman.output, /readBridgePausedFailClosed/);
    assert.match(pausedHuman.output, /probeHolds > 0/);
    assert.equal(applyCalls, 0);

    // Paused apply WITHOUT --confirm remains allowed (dry-run/plan only, zero mutations)
    const planBeforeDryRun = planCalls;
    const applyBeforeDryRun = applyCalls;
    const pausedDryRun = await capture(
      ['browser-policy', 'apply', '--preset', 'unattended', '--data-dir', pausedDir, '--json'],
      gov,
    );
    assert.equal(pausedDryRun.exitCode, 0);
    const pausedDryRunBody = JSON.parse(pausedDryRun.output);
    assert.equal(pausedDryRunBody.ok, true);
    assert.equal(pausedDryRunBody.confirmationRequired, true);
    assert.equal(pausedDryRunBody.applied, false);
    assert.equal(planCalls - planBeforeDryRun, 1);
    assert.equal(applyCalls - applyBeforeDryRun, 0);

    // Usage help discloses in-process / --port / readBridgePausedFailClosed limitation
    const helpOut = await capture(['browser-policy', 'help'], gov);
    assert.equal(helpOut.exitCode, 0);
    assert.match(helpOut.output, /in-process/);
    assert.match(helpOut.output, /--port/);
    assert.match(helpOut.output, /readBridgePausedFailClosed/);
    assert.match(helpOut.output, /probeHolds > 0/);

    // Unreadable/corrupt bridge-policy.json fails closed
    const corruptJson = await capture(
      ['browser-policy', 'apply', '--preset', 'unattended', '--confirm', '--data-dir', corruptDir, '--json'],
      gov,
    );
    assert.notEqual(corruptJson.exitCode, 0);
    assert.deepEqual(JSON.parse(corruptJson.output), { ok: false, error: 'bridge_paused', status: 423 });
    assert.equal(applyCalls, 0);

    // TOCTOU: paused flips during plan() before apply()
    const flipDir = path.join(root, 'flip');
    fs.mkdirSync(flipDir, { recursive: true });
    fs.writeFileSync(path.join(flipDir, 'bridge-policy.json'), JSON.stringify({ paused: false }), 'utf8');
    const flippingGov = {
      ...gov,
      async plan() {
        planCalls += 1;
        fs.writeFileSync(path.join(flipDir, 'bridge-policy.json'), JSON.stringify({ paused: true }), 'utf8');
        return { ok: true, planToken: 'tok-flip', preset: 'unattended', changes: [] };
      },
    };
    const planBeforeFlip = planCalls;
    const flipJson = await capture(
      ['browser-policy', 'apply', '--preset', 'unattended', '--confirm', '--data-dir', flipDir, '--json'],
      flippingGov,
    );
    assert.notEqual(flipJson.exitCode, 0);
    assert.deepEqual(JSON.parse(flipJson.output), { ok: false, error: 'bridge_paused', status: 423 });
    assert.equal(planCalls - planBeforeFlip, 1);
    assert.equal(applyCalls, 0);

    // Rollback remains allowed while paused
    const rbJson = await capture(
      ['browser-policy', 'rollback', '--confirm', '--data-dir', pausedDir, '--json'],
      gov,
    );
    assert.equal(rbJson.exitCode, 0);
    assert.equal(JSON.parse(rbJson.output).ok, true);
    assert.equal(rollbackCalls, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('WS-A regression: readBridgePausedFailClosed returns false on ENOENT', () => {
  const freshDir = makeTempDir('ac-brp-enoent-');
  try {
    assert.equal(readBridgePausedFailClosed(freshDir), false);
  } finally {
    fs.rmSync(freshDir, { recursive: true, force: true });
  }
});

test('WS-A regression: readBridgePausedFailClosed returns true on symlinked bridge-policy.json', t => {
  const root = makeTempDir('ac-brp-symlink-');
  try {
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const targetPath = path.join(root, 'unpaused-target.json');
    fs.writeFileSync(targetPath, JSON.stringify({ paused: false }), 'utf8');
    const linkPath = path.join(dataDir, 'bridge-policy.json');
    try {
      fs.symlinkSync(targetPath, linkPath, 'file');
    } catch (err) {
      if (err && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'ENOTSUP')) {
        t.skip(`symlink creation not permitted (${err.code})`);
        return;
      }
      throw err;
    }
    assert.equal(readBridgePausedFailClosed(dataDir), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('WkuPressureGuard compatibility preserves Edge SleepingTabsTimeout=900 for unattended & balanced, stays TOCTOU-safe, and enforces strict/absent defaults', async () => {
  const root = makeTempDir('ac-brp-wku-');
  try {
    const env = makeFakeEnv(root);
    const dataDir = path.join(root, 'data');
    const receiptDir = path.join(env.PROGRAMFILES, 'WkuPressureGuard');
    const receiptPath = path.join(receiptDir, 'install.json');

    const makeWkuRegistry = () => createFakeRegistry({
      hkcu: {
        edge: {
          scalars: {
            SleepingTabsEnabled: { present: true, type: 'DWord', value: 1 },
            SleepingTabsTimeout: { present: true, type: 'DWord', value: 900 },
          },
        },
      },
    });

    // 1. Receipt present -> unattended preserves 900, emits warning, and apply() stays TOCTOU-safe if receipt disappears after plan()
    fs.mkdirSync(receiptDir, { recursive: true });
    fs.writeFileSync(receiptPath, JSON.stringify({ installed: true }), 'utf8');

    const regUnattended = makeWkuRegistry();
    const govUnattended = createBrowserResourceGovernor({
      platform: 'win32',
      env,
      dataDir,
      runPowerShell: regUnattended.runPowerShell,
      listRunningProcesses: async () => [],
      now: () => 1700000001000,
    });
    const unattendedPlan = await govUnattended.plan({ preset: 'unattended' });
    assert.equal(unattendedPlan.ok, true);
    assert.ok(unattendedPlan.warnings.includes('wku_pressure_guard_preserved'));
    assert.equal(
      unattendedPlan.changes.some(c => c.family === 'edge' && c.key === 'SleepingTabsTimeout'),
      false,
      'unattended plan must not overwrite Edge SleepingTabsTimeout=900 when WkuPressureGuard is installed',
    );
    assert.ok(
      unattendedPlan.changes.some(c => c.family === 'edge' && c.key === 'TotalMemoryLimitMb' && c.after.value === 3072),
    );
    assertNoRawPathLeak(unattendedPlan, [receiptPath, env.PROGRAMFILES]);

    // Remove receipt between plan() and apply() to verify TOCTOU safety against planRecord.desired
    fs.unlinkSync(receiptPath);
    const unattendedApply = await govUnattended.apply({ confirm: true, planToken: unattendedPlan.planToken });
    assert.equal(unattendedApply.ok, true);
    assert.equal(regUnattended.state.hkcu.edge.scalars.SleepingTabsTimeout.value, 900);
    assert.equal(regUnattended.state.hkcu.edge.scalars.TotalMemoryLimitMb.value, 3072);
    assert.equal(regUnattended.state.hkcu.edge.scalars.WindowOcclusionEnabled.value, 0);

    // 2. Receipt present -> balanced preserves 900 and emits warning
    fs.writeFileSync(receiptPath, JSON.stringify({ installed: true }), 'utf8');
    const regBalanced = makeWkuRegistry();
    const govBalanced = createBrowserResourceGovernor({
      platform: 'win32',
      env,
      dataDir,
      runPowerShell: regBalanced.runPowerShell,
      listRunningProcesses: async () => [],
      now: () => 1700000002000,
    });
    const balancedPlan = await govBalanced.plan({ preset: 'balanced' });
    assert.equal(balancedPlan.ok, true);
    assert.ok(balancedPlan.warnings.includes('wku_pressure_guard_preserved'));
    assert.equal(
      balancedPlan.changes.some(c => c.family === 'edge' && c.key === 'SleepingTabsTimeout'),
      false,
    );
    const balancedApply = await govBalanced.apply({ confirm: true, planToken: balancedPlan.planToken });
    assert.equal(balancedApply.ok, true);
    assert.equal(regBalanced.state.hkcu.edge.scalars.SleepingTabsTimeout.value, 900);
    assert.equal(regBalanced.state.hkcu.edge.scalars.TotalMemoryLimitMb.value, 4096);

    // 3. Receipt present -> strict still enforces 30 without warning
    const regStrict = makeWkuRegistry();
    const govStrict = createBrowserResourceGovernor({
      platform: 'win32',
      env,
      dataDir,
      runPowerShell: regStrict.runPowerShell,
      listRunningProcesses: async () => [],
      now: () => 1700000003000,
    });
    const strictPlan = await govStrict.plan({ preset: 'strict' });
    assert.equal(strictPlan.ok, true);
    assert.equal(strictPlan.warnings.includes('wku_pressure_guard_preserved'), false);
    assert.ok(
      strictPlan.changes.some(c => c.family === 'edge' && c.key === 'SleepingTabsTimeout' && c.after.value === 30),
    );
    const strictApply = await govStrict.apply({ confirm: true, planToken: strictPlan.planToken });
    assert.equal(strictApply.ok, true);
    assert.equal(regStrict.state.hkcu.edge.scalars.SleepingTabsTimeout.value, 30);

    // 4. Symlinked receipt is rejected via lstatSync -> writes 300
    const symlinkFs = {
      ...fs,
      lstatSync(p, ...rest) {
        const st = fs.lstatSync(p, ...rest);
        if (path.resolve(String(p)) === path.resolve(receiptPath)) {
          return { ...st, isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false };
        }
        return st;
      },
      realpathSync: fs.realpathSync,
    };
    const regSymlink = makeWkuRegistry();
    const govSymlink = createBrowserResourceGovernor({
      platform: 'win32',
      env,
      fsImpl: symlinkFs,
      dataDir,
      runPowerShell: regSymlink.runPowerShell,
      listRunningProcesses: async () => [],
      now: () => 1700000004000,
    });
    const symlinkPlan = await govSymlink.plan({ preset: 'unattended' });
    assert.equal(symlinkPlan.ok, true);
    assert.equal(symlinkPlan.warnings.includes('wku_pressure_guard_preserved'), false);
    assert.ok(
      symlinkPlan.changes.some(c => c.family === 'edge' && c.key === 'SleepingTabsTimeout' && c.after.value === 300),
    );

    // 5. Explicit wkuGuardReceiptPath override and registry drift TOCTOU guard
    const customReceipt = path.join(root, 'custom-wku.json');
    fs.writeFileSync(customReceipt, '{}', 'utf8');
    const regDrift = makeWkuRegistry();
    const govCustom = createBrowserResourceGovernor({
      platform: 'win32',
      env,
      dataDir,
      wkuGuardReceiptPath: customReceipt,
      runPowerShell: regDrift.runPowerShell,
      listRunningProcesses: async () => [],
      now: () => 1700000005000,
    });
    const driftPlan = await govCustom.plan({ preset: 'unattended' });
    assert.equal(driftPlan.ok, true);
    assert.ok(driftPlan.warnings.includes('wku_pressure_guard_preserved'));
    regDrift.state.hkcu.edge.scalars.SleepingTabsTimeout.value = 600;
    const driftApply = await govCustom.apply({ confirm: true, planToken: driftPlan.planToken });
    assert.deepEqual(driftApply, { ok: false, error: 'plan_stale', status: 409 });
    assert.equal(regDrift.state.hkcu.edge.scalars.SleepingTabsTimeout.value, 600);

    // 6. Receipt absent -> writes 300 for both unattended and balanced (isolated from live host ProgramFiles)
    fs.unlinkSync(receiptPath);
    for (const preset of ['unattended', 'balanced']) {
      const regAbsent = makeWkuRegistry();
      const govAbsent = createBrowserResourceGovernor({
        platform: 'win32',
        env,
        dataDir,
        runPowerShell: regAbsent.runPowerShell,
        listRunningProcesses: async () => [],
        now: () => 1700000006000,
      });
      const absentPlan = await govAbsent.plan({ preset });
      assert.equal(absentPlan.ok, true);
      assert.equal(absentPlan.warnings.includes('wku_pressure_guard_preserved'), false);
      assert.ok(
        absentPlan.changes.some(c => c.family === 'edge' && c.key === 'SleepingTabsTimeout' && c.after.value === 300),
      );
      const absentApply = await govAbsent.apply({ confirm: true, planToken: absentPlan.planToken });
      assert.equal(absentApply.ok, true);
      assert.equal(regAbsent.state.hkcu.edge.scalars.SleepingTabsTimeout.value, 300);
    }

    // 7. Empty injected env: {} never falls back to live C:\Program Files\WkuPressureGuard\install.json
    const probedPaths = [];
    const probeFs = {
      ...fs,
      lstatSync(p, ...rest) {
        probedPaths.push(String(p));
        if (/WkuPressureGuard/i.test(String(p))) {
          return { isSymbolicLink: () => false, isFile: () => true, isDirectory: () => false, nlink: 1, size: 16 };
        }
        return fs.lstatSync(p, ...rest);
      },
      realpathSync: fs.realpathSync,
    };
    const regEmptyEnv = makeWkuRegistry();
    const govEmptyEnv = createBrowserResourceGovernor({
      platform: 'win32',
      env: {},
      fsImpl: probeFs,
      dataDir,
      runPowerShell: regEmptyEnv.runPowerShell,
      listRunningProcesses: async () => [],
      now: () => 1700000007000,
    });
    const emptyEnvPlan = await govEmptyEnv.plan({ preset: 'unattended' });
    assert.equal(emptyEnvPlan.ok, true);
    assert.equal(emptyEnvPlan.warnings.includes('wku_pressure_guard_preserved'), false);
    assert.equal(
      probedPaths.some(p => /WkuPressureGuard/i.test(p)),
      false,
      'empty injected env must never probe live C:\\Program Files\\WkuPressureGuard\\install.json',
    );
    assert.ok(
      emptyEnvPlan.changes.some(c => c.family === 'edge' && c.key === 'SleepingTabsTimeout' && c.after.value === 300),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
