import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const read = name => fs.readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');

test('device access is optional and does not expose a website-to-native API', () => {
  const manifest = JSON.parse(read('manifest.json'));
  assert.ok(manifest.optional_permissions.includes('nativeMessaging'));
  assert.equal(manifest.permissions.includes('nativeMessaging'), false);
  assert.equal(manifest.externally_connectable, undefined);
  assert.equal(manifest.web_accessible_resources, undefined);
  assert.deepEqual(manifest.host_permissions, ['https://chatgpt.com/*']);
  for (const script of ['content.js', 'background.js', 'adapter.js']) {
    assert.equal(/sendNativeMessage|connectNative/.test(read(script)), false, script);
  }
});

test('unified Connect wizard replaces legacy device buttons without changing the four scheduler panels', () => {
  const html = read('popup.html');
  assert.doesNotMatch(html, /id="manageDevices"/);
  assert.doesNotMatch(html, /id="setupWindows"/);
  assert.doesNotMatch(html, /id="checkDeviceMcp"/);
  assert.match(html, /<header\b[^>]*>[\s\S]*?<button[^>]+id="connectComputer"[^>]*>[\s\S]*?<\/header>/);
  assert.match(html, /id="bridgeStatusCard"[\s\S]*?id="openConnectWizard"/);
  assert.match(html, /id="maintenancePromptCard"[\s\S]*?id="copyMaintenancePrompt"[\s\S]*?id="fillMaintenancePrompt"/);
  assert.match(html, /id="bridgeLogsCard"[\s\S]*?id="bridgeEventList"[\s\S]*?id="bridgeAuditList"/);
  const popup = read('popup.js');
  assert.doesNotMatch(popup, /setup\.html|devices\.html|popup-device-status\.js/);
  assert.match(popup, /openExtensionPage\(chrome\.runtime\.getURL\(step3 && continueChatGPTSetup \? 'connect\.html#cardStep3' : 'connect\.html'\)\)/);
  const wizard = read('connect.html');
  assert.match(wizard, /id="cardStep3"/);
  assert.match(wizard, /id="openChatGptBtn"[^>]+href="https:\/\/chatgpt\.com\/plugins"[^>]+rel="noopener noreferrer"/);
  assert.match(wizard, /Add custom MCP server → Tunnel/);
  assert.match(read('connect.js'), /CHATGPT_CONNECTORS_URL = 'https:\/\/chatgpt\.com\/plugins'/);
  assert.match(popup, /if \(loaded\) await persistDraftNow\(\)\.catch\(\(\) => undefined\);/);
  assert.equal((html.match(/role="tabpanel"/g) || []).length, 4);
  assert.equal((read('devices.html').match(/https:\/\/chatgpt\.com\//g) || []).length, 2);
  assert.match(read('devices.html'), /<a href="https:\/\/chatgpt\.com\/plugins" target="_blank" rel="noopener noreferrer"/);
  assert.match(read('devices.html'), /<a href="https:\/\/chatgpt\.com\/settings\/plugins-settings" target="_blank" rel="noopener noreferrer"/);
});

test('candidate device resources are explicit packaging inputs, not a recursive code scan', () => {
  const packager = read('scripts/package.py');
  for (const name of ['devices.html', 'devices.css', 'devices.js', 'device-control.js']) {
    assert.ok(packager.includes(`"${name}"`), name);
    assert.ok(read(name).length > 0);
  }
  assert.equal(packager.includes('native-host.json'), false);
  assert.equal(packager.includes('device-native-install.json'), false);
});

test('setup handoff stays separate from permissions, scheduling and native control and is packaged explicitly', () => {
  const packager = read('scripts/package.py');
  for (const name of ['setup.html', 'setup.css', 'setup.js', 'setup-model.js']) {
    assert.ok(packager.includes(`"${name}"`), `Missing setup resource: ${name}`);
  }
  assert.match(read('devices.html'), /href="setup\.html"/);
  // Setup may use the shared decoder, but may only ask for a read-only status.
  const setup = read('setup.js');
  assert.match(setup, /import \{ controlDevice, readOfficialTunnelStatus \} from '\.\/device-control\.js'/);
  assert.deepEqual([...setup.matchAll(/\bcontrolDevice\(([^)\n]*)\)/g)].map(match => match[1]),
    ["runtime, 'status', undefined, 1500", "runtime, 'status', undefined, 5000"]);
  assert.doesNotMatch(setup, /\b(?:sendNativeMessage|connectNative)\s*\(|\bfetch\s*\(|chrome\.downloads|window\.open/);
  assert.deepEqual([...setup.matchAll(/\bchrome\.tabs\??\.(\w+)/g)].map(match => match[1]), ['getCurrent', 'create']);
  assert.deepEqual([...setup.matchAll(/\bpermissions\??\.request\(([^)]*)\)/g)].map(match => match[1]),
    ['permissions', "{ permissions: ['nativeMessaging'] }"]);
  assert.match(setup, /const permissions = \{ origins: \[\.\.\.WINDOWS_GRAPHICAL_DOWNLOAD_PERMISSIONS\] \};/);
  assert.match(setup, /if \(!event\.isTrusted \|\| \$\('downloadWindowsInstaller'\)\.disabled \|\| installerController\) return;/);
  const html = read('setup.html');
  assert.deepEqual([...html.matchAll(/<iframe\s+([^>]+)/g)].map(row => row[1]),
    ['id="localControlFrame" title="Agent Continue local transport" sandbox="allow-scripts allow-same-origin" referrerpolicy="no-referrer" hidden']);
  assert.deepEqual([...html.matchAll(/<form\s+id="([^"]+)"/g)].map(row => row[1]), ['localControlForm']);
  assert.doesNotMatch(html, /rel="prefetch"|<form[^>]+action=|<input[^>]+name=/);
  assert.equal(JSON.parse(read('manifest.json')).permissions.includes('downloads'), false);
});
