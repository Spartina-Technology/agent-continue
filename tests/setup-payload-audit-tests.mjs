import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePayloadAuditResult, renderPayloadAuditResult, renderRuntimePayloadState } from '../setup-payload-audit.js';

test('protected browser receipts never enable the replace command', () => {
  for (const payloadStatus of ['upgrade-required', 'installed-baseline-unverified']) {
    const receipt = {ok:false, error:'browser_wake_invalid_install', payloadStatus,
      replacementBlocked:'existing_install_connection_state', changed:false};
    const result = parsePayloadAuditResult(JSON.stringify(receipt));
    assert.equal(result.status, 'replacement-blocked');
    assert.match(renderPayloadAuditResult(result, 'zh-CN'), /已阻止替换安装/);
    assert.match(renderPayloadAuditResult(result), /Replacement blocked/);
    assert.throws(() => parsePayloadAuditResult(JSON.stringify({...receipt, changed:true})));
  }
});

const current = {
  ok: true,
  status: 'current',
  currentFiles: 25,
  installedFiles: 25,
  installedProviderVersion: '0.3.1',
  missing: [],
  drifted: [],
  extra: [],
  manifestDrift: [],
  manifestMatches: true,
};
const upgrade = {
  ...current,
  status: 'upgrade-required',
  installedFiles: 17,
  missing: ['runtime-diagnostics.mjs'],
  drifted: ['host.mjs'],
  extra: ['device-native-binding.json'],
  manifestDrift: ['host.mjs'],
  manifestMatches: false,
};

test('payload audit parser accepts current and upgrade-required results', () => {
  assert.deepEqual(parsePayloadAuditResult(JSON.stringify(current)), current);
  assert.deepEqual(parsePayloadAuditResult(JSON.stringify(upgrade)), upgrade);
});

test('payload audit parser keeps absent and invalid results bounded', () => {
  assert.deepEqual(parsePayloadAuditResult('{"ok":false,"status":"absent","error":"installation_absent"}'),
    {kind:'invalid',status:'absent',error:'installation_absent'});
  assert.deepEqual(parsePayloadAuditResult('{"ok":false,"status":"invalid","error":"installed_manifest_invalid"}'),
    {kind:'invalid',status:'invalid',error:'installed_manifest_invalid'});
});

test('payload audit parser accepts bounded space and Unicode filenames', () => {
  const value = {...upgrade, extra:['notes archive.txt','研究 数据.bin']};
  assert.deepEqual(parsePayloadAuditResult(JSON.stringify(value)), value);
});

test('payload audit parser rejects inconsistent or unsafe pasted data', () => {
  for (const value of [
    {...current, status:'upgrade-required'},
    {...upgrade, status:'current'},
    {...current, extra:['../secret']},
    {...current, extra:['bad/name']},
    {...current, extra:['bad\\name']},
    {...current, extra:['bad\u0000name']},
    {...current, extra:['C:drive']},
    {...current, missing:new Array(257).fill('a.mjs')},
    {...current, unexpected:true},
    {...current, currentFiles:'25'},
  ]) assert.throws(() => parsePayloadAuditResult(JSON.stringify(value)), /invalid_payload_audit/);
  assert.throws(() => parsePayloadAuditResult('x'.repeat(65537)), /invalid_payload_audit/);
});

test('payload audit renderer reports counts and bounded filenames without claiming repair', () => {
  const text = renderPayloadAuditResult(parsePayloadAuditResult(JSON.stringify(upgrade)), 'en');
  assert.match(text, /Upgrade required/i);
  assert.match(text, /17\/25/);
  assert.match(text, /runtime-diagnostics\.mjs/);
  assert.match(text, /host\.mjs/);
  assert.match(text, /device-native-binding\.json/);
  assert.match(text, /not changed|no repair|without/i);
  assert.ok(text.length <= 4096);
});

const runtimePayload = (over = {}) => ({
  status: 'current', expectedFiles: 25, installedFiles: 25, manifestMatches: true,
  expectedManifestSha256: 'b'.repeat(64), installedManifestSha256: 'b'.repeat(64),
  drifted: [], missing: [], extra: [], ...over,
});

test('runtime payload renderer labels each native payload status in both languages', () => {
  assert.equal(renderRuntimePayloadState(null, 'en'), 'Not verified');
  assert.equal(renderRuntimePayloadState(null, 'zh_CN'), '未验证');
  assert.equal(renderRuntimePayloadState(runtimePayload(), 'en'), 'Current');
  assert.equal(renderRuntimePayloadState(runtimePayload(), 'zh_CN'), '当前');
  assert.equal(renderRuntimePayloadState(runtimePayload({ status: 'invalid' }), 'en'), 'Invalid');
  assert.equal(renderRuntimePayloadState(runtimePayload({ status: 'invalid' }), 'zh_CN'), '无效');
  assert.equal(renderRuntimePayloadState(runtimePayload({ status: 'not-observed' }), 'en'), 'Not observed');
  assert.equal(renderRuntimePayloadState(runtimePayload({ status: 'not-observed' }), 'zh_CN'), '未观测');
  assert.equal(renderRuntimePayloadState({ status: 'nonsense' }, 'en'), 'Not observed',
    'an unexpected status degrades to Not observed instead of rendering a guess');
});

test('runtime payload renderer reports the upgrade-required drift as a bounded one-line summary', () => {
  const drift = { status: 'upgrade-required', installedFiles: 17, manifestMatches: false,
    missing: ['runtime-diagnostics.mjs', 'host.mjs', 'extra-a.mjs'], drifted: ['host.mjs'], extra: [] };
  const en = renderRuntimePayloadState(runtimePayload(drift), 'en');
  assert.match(en, /Upgrade required/i);
  assert.match(en, /17\/25/);
  assert.match(en, /missing 3/i);
  assert.match(en, /drifted 1/i);
  assert.match(en, /extra 0/i);
  assert.match(en, /manifest mismatch/i);
  const zh = renderRuntimePayloadState(runtimePayload(drift), 'zh_CN');
  assert.match(zh, /需要升级/);
  assert.match(zh, /17\/25/);
  assert.match(zh, /缺失 3/);
  assert.match(zh, /漂移 1/);
  assert.match(zh, /额外 0/);
  assert.match(zh, /清单不一致/);
  assert.doesNotMatch(zh, /已修复|已升级|已安装|已替换/, 'a status label never claims an action');
  assert.doesNotMatch(en, /repaired|upgraded|installed the|replaced/i);
  for (const text of [en, zh]) {
    assert.ok(text.length <= 220, `the status cell stays bounded: ${text.length}`);
    assert.ok(!text.includes('\n'), 'one line');
  }
  const matched = renderRuntimePayloadState(runtimePayload({ ...drift, manifestMatches: true }), 'en');
  assert.match(matched, /manifest matched/i);
});

test('upgrade-required renderer offers the confirmed replace-install remedy in both languages', () => {
  const en = renderPayloadAuditResult(parsePayloadAuditResult(JSON.stringify(upgrade)), 'en');
  assert.match(en, /saved tunnel binding or sign-in recovery, do not run the replacement command.*Devices/s);
  assert.match(en, /Copy the replacement command below/i);
  assert.match(en, /install\.cmd guided-browser-replace/);
  assert.doesNotMatch(en, /install\.ps1|powershell\.exe|-ReplaceExisting/, 'the remedy is the pinned CMD route only');
  const zh = renderPayloadAuditResult(parsePayloadAuditResult(JSON.stringify(upgrade)), 'zh_CN');
  assert.match(zh, /已绑定隧道或设置了登录恢复，请勿运行替换命令.*「设备」/s);
  assert.match(zh, /复制下方替换安装命令/);
  assert.match(zh, /install\.cmd guided-browser-replace/);
  assert.doesNotMatch(zh, /已修复|已升级|已安装/, 'the remedy is an instruction, never a claimed action');
  for (const text of [en, zh]) assert.ok(text.length <= 4096);
  const currentText = renderPayloadAuditResult(parsePayloadAuditResult(JSON.stringify(current)), 'en');
  assert.doesNotMatch(currentText, /guided-browser-replace/, 'a current payload offers no replace remedy');
});
