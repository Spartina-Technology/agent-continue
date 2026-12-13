import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveLocalPath, verifyProviderStage } from './bootstrap.mjs';
import { createWinRegistry } from './registry-win.mjs';

const HOST = 'com.agentcontinue.device_wake';
const FIREFOX_EXTENSION_ID = 'agent-continue@zhentongye.dev';
const KEY = '\\Software\\Google\\Chrome\\NativeMessagingHosts\\' + HOST;
const here = path.dirname(fileURLToPath(import.meta.url));
const fail = code => { throw new Error(code); };
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
const safePathPart = value => value.length > 0 && !/[\x00-\x1f\x7f-\x9f/\\:*?"%!^&|<>()]/.test(value) &&
  !/[. ]$/.test(value) && !/^(?:CON|PRN|AUX|NUL|COM[1-9\u00b9\u00b2\u00b3]|LPT[1-9\u00b9\u00b2\u00b3])(?:\.|$)/i.test(value);
const safeLocalPath = value => typeof value === 'string' && value.isWellFormed() && /^[A-Z]:\\.+/i.test(value) &&
  path.normalize(value) === value && value.slice(3).split('\\').every(safePathPart);
const safeCmdPath = value => safeLocalPath(value) && /^[ -~]+$/.test(value);
const safeRelativeCmdPath = value => /^[ -~]+$/.test(value) && !path.isAbsolute(value) &&
  path.normalize(value) === value && value.split('\\').every(part => part === '..' || safePathPart(part));

function nodeCmdToken(directory, node) {
  if (safeCmdPath(node)) return node;
  const relative = path.relative(directory, node);
  // Only cancel a shared Unicode prefix; never serialize Unicode into the batch file.
  if (!safeRelativeCmdPath(relative) || path.resolve(directory, relative) !== node) fail('browser_wake_invalid_install');
  try {
    if (resolveLocalPath(directory) !== directory || resolveLocalPath(node) !== node) fail('invalid');
  } catch { fail('browser_wake_invalid_install'); }
  return '%~dp0' + relative;
}

function assertDirectory(file, original) {
  const current = fs.lstatSync(file, { bigint: true });
  if (!current.isDirectory() || current.isSymbolicLink() || current.ino === 0n ||
      original && !same(current, original)) fail('browser_wake_bundle_conflict');
  return current;
}

function assertFile(file, bytes) {
  const before = fs.lstatSync(file, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.ino === 0n ||
      before.size !== BigInt(bytes.length) || !fs.readFileSync(file).equals(bytes) ||
      !same(before, fs.lstatSync(file, { bigint: true }))) fail('browser_wake_bundle_conflict');
  return before;
}

function put(file, bytes) {
  let fd;
  try { fd = fs.openSync(file, 'wx', 0o600); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  if (fd !== undefined) {
    try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
  }
  return assertFile(file, bytes);
}

function browserWakeLayout({ app, binding, node }) {
  if (process.platform !== 'win32') fail('unsupported_platform');
  if (!/^[a-p]{32}$/.test(binding?.extensionId ?? '') || typeof binding.assertCurrent !== 'function' ||
      !safeLocalPath(app) || !safeLocalPath(node) || path.basename(node).toLowerCase() !== 'node.exe') fail('browser_wake_invalid_install');
  const directory = path.join(app, 'browser-wake'), launcher = path.join(directory, 'wake.cmd');
  const nodeToken = nodeCmdToken(directory, node);
  const manifest = path.join(directory, 'host.json');
  const origin = 'chrome-extension://' + binding.extensionId + '/';
  const environment = ['NODE_OPTIONS', 'NODE_PATH', 'NODE_CHANNEL_FD', 'NODE_CHANNEL_SERIALIZATION_MODE',
    'NODE_V8_COVERAGE', 'NODE_EXTRA_CA_CERTS', 'OPENSSL_CONF', 'SSLKEYLOGFILE',
    'CONTROL_PLANE_API_KEY', 'CONTROL_PLANE_TUNNEL_ID', 'AGENT_CONTINUE_TUNNEL_CLIENT'];
  // Chrome's first argument is the origin. Do not expand %* or forward window arguments.
  const cmd = Buffer.from(['@echo off', 'setlocal DisableDelayedExpansion', ...environment.map(name => 'set "' + name + '="'),
    '"' + nodeToken + '" "%~dp0..\\device-native-host.mjs" --browser-wake "%~1"', ''].join('\r\n'), 'ascii');
  const json = Buffer.from(JSON.stringify({ name: HOST, description: 'AgentContinue Windows browser wake',
    path: launcher, type: 'stdio', allowed_origins: [origin] }) + '\n');
  const views = ['32', '64'].flatMap(view => ['HKCU', 'HKLM'].map(hive => ({ view, hive, keyPath: hive + KEY })));
  return { directory, launcher, manifest, cmd, json, views };
}

export function preflightBrowserWake({ installDir, extensionId, node = process.execPath, registry = createWinRegistry() }) {
  if (!safeLocalPath(installDir)) fail('browser_wake_invalid_install');
  const { views } = browserWakeLayout({ app: path.join(installDir, 'app'), binding: { extensionId, assertCurrent() {} }, node });
  for (const view of views) {
    let record;
    try { record = registry.inspect(view); } catch { fail('browser_wake_registry_unconfirmed'); }
    if (typeof record?.present !== 'boolean') fail('browser_wake_registry_unconfirmed');
    // A fresh install never owns a pre-existing registration, even if the path matches.
    if (record.present) fail('browser_wake_registry_conflict');
  }
  return { ok: true };
}

// Trusted installer entry, never called by the browser or by a native message.
export function publishBrowserWake({ app, binding, node, registry }) {
  const { directory, launcher, manifest, cmd, json, views } = browserWakeLayout({ app, binding, node });
  const readRegistry = () => {
    let own = false;
    for (const view of views) {
      let record;
      try { record = registry.inspect(view); } catch { fail('browser_wake_registry_unconfirmed'); }
      if (!record || typeof record.present !== 'boolean') fail('browser_wake_registry_unconfirmed');
      if (!record.present) continue;
      if (view.hive !== 'HKCU' || record.value !== manifest) fail('browser_wake_registry_conflict');
      own = true;
    }
    return own;
  };
  const appIdentity = assertDirectory(app);
  binding.assertCurrent();
  const registered = readRegistry();
  let directoryIdentity, launcherIdentity, manifestIdentity;
  try {
    if (!registered) {
      try { fs.mkdirSync(directory, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    directoryIdentity = assertDirectory(directory);
    launcherIdentity = registered ? assertFile(launcher, cmd) : put(launcher, cmd);
    manifestIdentity = registered ? assertFile(manifest, json) : put(manifest, json);
  } catch { fail('browser_wake_bundle_conflict'); }
  const assertBundle = () => {
    try {
      binding.assertCurrent();
      assertDirectory(app, appIdentity);
      assertDirectory(directory, directoryIdentity);
      if (!same(launcherIdentity, assertFile(launcher, cmd)) ||
          !same(manifestIdentity, assertFile(manifest, json))) fail('browser_wake_bundle_conflict');
    } catch { fail('browser_wake_bundle_conflict'); }
  };
  let written = false;
  if (!readRegistry()) {
    assertBundle();
    try { written = registry.createOnly({ ...views[0], regSzValue: manifest }); }
    catch { fail('browser_wake_registry_unconfirmed'); }
    if (!readRegistry()) fail(written ? 'browser_wake_registry_unconfirmed' : 'browser_wake_registry_conflict');
  }
  assertBundle();
  return { ok: true, status: written ? 'written' : 'already-present', host: HOST,
    registered: true, launchVerified: false, activated: false, chatAuthorizationVerified: false };
}

function inspectRegisteredManifest(file) {
  if (!safeLocalPath(file)) return { status: 'unsafe' };
  const root = path.parse(file).root, components = ['', ...file.slice(root.length).split(path.sep)];
  const observed = [];
  const identity = (info, last) => [info.dev, info.ino,
    ...(last ? [info.size, info.mtimeNs, info.ctimeNs] : [])].join(':');
  const finish = status => {
    for (const entry of observed) {
      try {
        const current = fs.lstatSync(entry.file, { bigint: true });
        if (current.isSymbolicLink() || identity(current, entry.last) !== entry.identity ||
            (entry.last ? !current.isFile() || current.nlink !== 1n : !current.isDirectory())) {
          return { status: 'changing' };
        }
      } catch { return { status: 'changing' }; }
    }
    return { status, identity: observed.map(entry => entry.identity).join('/') };
  };
  let current = root;
  for (let index = 0; index < components.length; index++) {
    current = path.join(current, components[index]);
    const last = index === components.length - 1;
    let info;
    try { info = fs.lstatSync(current, { bigint: true }); }
    catch (error) {
      return finish(error.code === 'ENOENT' && index > 0 ? 'missing'
        : ['EACCES', 'EPERM'].includes(error.code) ? 'inaccessible' : 'unconfirmed');
    }
    if (info.isSymbolicLink() || info.ino === 0n ||
        (last ? !info.isFile() || info.nlink !== 1n : !info.isDirectory())) return finish('unsafe');
    observed.push({ file: current, last, identity: identity(info, last) });
  }
  return finish('present');
}

export function inspectPublishedBrowserWake({ app, binding, node, registry }) {
  const layout = browserWakeLayout({ app, binding, node });
  let appIdentity;
  const assertOwner = () => {
    try { binding.assertCurrent(); assertDirectory(app, appIdentity); }
    catch { fail('browser_wake_invalid_install'); }
  };
  try { appIdentity = assertDirectory(app); } catch { fail('browser_wake_invalid_install'); }
  assertOwner();
  const inspectBundle = () => {
    try { fs.lstatSync(layout.directory); }
    catch (error) { return error.code === 'ENOENT' ? 'absent' : 'conflict'; }
    try {
      const directory = assertDirectory(layout.directory);
      assertFile(layout.launcher, layout.cmd);
      assertFile(layout.manifest, layout.json);
      assertDirectory(layout.directory, directory);
      return 'verified';
    } catch { return 'conflict'; }
  };
  const inspectRegistry = () => {
    return layout.views.map(view => {
      try {
        const entry = registry.inspect(view);
        if (!entry || typeof entry.present !== 'boolean') return { state: 'unconfirmed' };
        if (!entry.present) return { state: 'absent' };
        const value = typeof entry.value === 'string' ? entry.value : null;
        return { state: view.hive === 'HKCU' && value === layout.manifest ? 'owned' : 'conflict', value };
      } catch { return { state: 'unconfirmed' }; }
    });
  };
  const before = inspectBundle();
  const first = inspectRegistry(), present = first.filter(entry => Object.hasOwn(entry, 'value'));
  const viewConflict = first.some((entry, index) => Object.hasOwn(entry, 'value') && layout.views[index].hive !== 'HKCU') ||
    present.some(entry => entry.value !== present[0].value);
  // Missing bytes are only a diagnostic, never previous ownership, idle state or repair consent.
  const target = present.length && !viewConflict ? present[0].value : undefined;
  const manifestBefore = target !== undefined ? inspectRegisteredManifest(target) : null;
  const second = inspectRegistry(), slots = [...first, ...second].map(entry => entry.state);
  // Registry reads can outlive the files they name; refresh filesystem proof afterwards.
  const after = inspectBundle();
  const manifestAfter = target !== undefined ? inspectRegisteredManifest(target) : null;
  const registryComplete = !slots.includes('unconfirmed') && first.every((entry, index) =>
    entry.state === second[index].state && entry.value === second[index].value);
  const registration = slots.includes('conflict') ? 'conflict' : !registryComplete ? 'unconfirmed'
    : slots.includes('owned') ? 'matched' : 'absent';
  const registrationIssue = slots.includes('unconfirmed') ? 'registration-unconfirmed'
    : !registryComplete ? 'registration-changing'
    : viewConflict ? 'registry-view-conflict'
    : manifestBefore && (manifestBefore.status !== manifestAfter.status || manifestBefore.identity !== manifestAfter.identity)
      ? 'registered-manifest-changing'
    : manifestAfter && manifestAfter.status !== 'present' ? 'registered-manifest-' + manifestAfter.status : null;
  assertOwner();
  const bundle = before === after ? after : 'conflict';
  return { registration, registryComplete, bundle,
    registered: registration === 'matched' && bundle === 'verified' && !registrationIssue ? true : registration === 'absent' ? false : null,
    runtime: 'not-observed', mutationPerformed: false, ...(registrationIssue ? { registrationIssue } : {}) };
}

function recordedWakeNode(app, binding) {
  const file = path.join(app, 'browser-wake', 'wake.cmd');
  try {
    const directory = path.dirname(file), identity = assertDirectory(directory);
    const record = snapshot(file), bytes = record.bytes;
    if (bytes.some(byte => byte > 127)) return null;
    const match = /\r\n"([^"\r\n]+)" "%~dp0\.\.\\device-native-host\.mjs" --browser-wake "%~1"\r\n$/.exec(bytes.toString('ascii'));
    if (!match) return null;
    const token = match[1];
    let node = token;
    if (token.startsWith('%~dp0')) {
      const relative = token.slice(5);
      if (!safeRelativeCmdPath(relative)) return null;
      node = path.resolve(directory, relative);
    }
    const layout = browserWakeLayout({ app, binding, node });
    assertFile(file, layout.cmd);
    assertDirectory(directory, identity);
    record.assertCurrent();
    return node;
  } catch { return null; }
}

function sameInterpreterFile(recorded, current) {
  try {
    const first = fs.lstatSync(recorded, { bigint: true });
    const second = fs.lstatSync(current, { bigint: true });
    return first.isFile() && second.isFile() && !first.isSymbolicLink() && !second.isSymbolicLink() &&
      first.ino !== 0n && second.ino !== 0n && same(first, second);
  } catch { return false; }
}

export async function inspectBrowserWake({ installDir, expectedExtensionId }, { packageRoot } = {}) {
  if (process.platform !== 'win32') fail('unsupported_platform');
  if (expectedExtensionId !== undefined && !/^[a-p]{32}$/.test(expectedExtensionId)) fail('invalid_arguments');
  let app, binding, inspectTunnelProfile;
  try {
    installDir = resolveLocalPath(installDir);
    app = path.join(installDir, 'app');
    await verifyProviderStage(installDir, packageRoot);
    const { readNativeBinding } = await import(pathToFileURL(path.join(app, 'device-owner.mjs')).href);
    binding = readNativeBinding(path.join(app, 'device-native-binding.json'));
    if (binding.root !== path.join(installDir, 'state')) fail('browser_wake_invalid_install');
    if (expectedExtensionId !== undefined && binding.extensionId !== expectedExtensionId) fail('setup_identity_mismatch');
    ({ inspectTunnelProfile } = await import(pathToFileURL(path.join(app, 'profile.mjs')).href));
    await verifyProviderStage(installDir, packageRoot);
    binding.assertCurrent();
  } catch (error) {
    if (expectedExtensionId !== undefined && (error.message === 'setup_identity_mismatch' ||
        ['EACCES', 'EPERM'].includes(error.code))) throw error;
    fail('browser_wake_invalid_install');
  }
  const currentNode = resolveLocalPath(process.execPath);
  const installedNode = recordedWakeNode(app, binding);
  let interpreterMismatch = installedNode !== null && !sameInterpreterFile(installedNode, currentNode);
  let configurationVerified = null;
  const assertConfiguration = () => {
    try {
      binding.assertCurrent();
      if (installedNode !== null && !sameInterpreterFile(installedNode, currentNode)) interpreterMismatch = true;
      if (interpreterMismatch) configurationVerified = false;
      else {
        let configured = false;
        try { configured = inspectTunnelProfile(binding.root).configured === true; } catch { /* Report missing interpreter evidence without a corruption verdict. */ }
        if (!configured && (installedNode !== null || configurationVerified === true)) fail('invalid');
        configurationVerified = configurationVerified === false ? false : configured;
      }
      binding.assertCurrent();
    } catch { fail('browser_wake_invalid_install'); }
  };
  assertConfiguration();
  const observation = inspectPublishedBrowserWake({ app, binding,
    node: installedNode ?? currentNode, registry: createWinRegistry() });
  try { await verifyProviderStage(installDir, packageRoot); } catch { fail('browser_wake_invalid_install'); }
  assertConfiguration();
  return { ok: true, mode: 'browser-managed', configuration: configurationVerified ? 'verified' : 'not-verified',
    interpreter: installedNode === null ? 'not-recorded' : interpreterMismatch ? 'mismatch' : 'matched', ...observation,
    chatAuthorizationVerified: false };
}

function existingResult(extensionId, status, reason, payloadManifestSha256 = null) {
  const matched = status === 'existing-matched';
  return { ok: matched, action: 'existing-install', mode: 'browser-managed', status, reason, extensionId,
    payloadManifestSha256, configuration: matched ? 'verified' : 'unconfirmed',
    registration: matched ? 'matched' : 'unconfirmed', runtime: 'not-observed', mutationPerformed: false,
    chatAuthorizationVerified: false, next: matched ? 'open-devices' : 'review-existing-installation',
    devicesUrl: matched ? `chrome-extension://${extensionId}/devices.html?mode=browser-managed` : null };
}

function snapshot(file) {
  const before = fs.lstatSync(file, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.ino === 0n ||
      before.size <= 0n || before.size > 65536n) fail('browser_wake_invalid_install');
  const bytes = fs.readFileSync(file);
  const assertCurrent = () => {
    const after = fs.lstatSync(file, { bigint: true });
    if (!same(before, after) || before.size !== after.size || before.mtimeNs !== after.mtimeNs ||
        before.ctimeNs !== after.ctimeNs || after.nlink !== 1n || !after.isFile() || after.isSymbolicLink() ||
        !fs.readFileSync(file).equals(bytes)) fail('browser_wake_invalid_install');
  };
  assertCurrent();
  return { bytes, assertCurrent, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
}

// This is recognition, not repair, registration, startup or fresh-install consent.
export async function inspectExistingBrowserWake({ installDir, extensionId }, { packageRoot = here } = {}) {
  if (process.platform !== 'win32') fail('unsupported_platform');
  if (typeof extensionId !== 'string' || !/^[a-p]{32}$/.test(extensionId)) fail('invalid_arguments');
  const result = (status, reason) => existingResult(extensionId, status, reason);
  try {
    installDir = resolveLocalPath(installDir);
    const root = fs.lstatSync(installDir, { bigint: true });
    if (!root.isDirectory() || root.isSymbolicLink()) return result('existing-incompatible', 'invalid-root');
  } catch (error) {
    if (error.message === 'invalid_install_path') return result('existing-incompatible', 'invalid-root');
    if (error.code === 'ENOENT') return result('existing-absent', 'missing-root');
    return result(['EACCES', 'EPERM'].includes(error.code) ? 'existing-denied' : 'existing-unconfirmed', 'root-unreadable');
  }
  try {
    const root = assertDirectory(installDir), app = path.join(installDir, 'app');
    let binding;
    try { binding = snapshot(path.join(app, 'device-native-binding.json')); }
    catch (error) {
      if (error.code === 'ENOENT') return result('existing-partial', 'binding-missing');
      throw error;
    }
    const record = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(binding.bytes));
    if (binding.bytes.toString('utf8') !== JSON.stringify({ format: 'agent-continue-native-binding', version: 1,
      extensionId: record.extensionId, stateRoot: path.join(installDir, 'state') }) + '\n') {
      return result('existing-incompatible', 'binding-invalid');
    }
    if (record.extensionId !== extensionId) return result('existing-incompatible', 'extension-mismatch');
    let receipt;
    try { receipt = snapshot(path.join(installDir, 'setup-receipt.json')); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      // Mirror the replacement veto without opening connection state or trusting it.
      for (const marker of ['official-runtime.json', 'official-runtime-startup.json']) {
        try { fs.lstatSync(path.join(installDir, marker)); }
        catch (markerError) {
          if (markerError.code === 'ENOENT') continue;
          throw markerError;
        }
        return result('existing-partial', 'receipt-missing-protected');
      }
      return result('existing-partial', 'receipt-missing');
    }
    const saved = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(receipt.bytes));
    const expected = { format: 'agent-continue-device-setup-result', version: 1, status: 'configured',
      providerVersion: '0.3.1', tunnelRelease: 'v0.0.19', target: 'windows', extensionId,
      nativeHost: 'com.agentcontinue.device_control', requestSha256: saved.requestSha256, configured: true,
      activated: false, authenticationVerified: false, nativeRegistrationVerified: false,
      chatAuthorizationVerified: false, protectedInstallationVerified: false, nativeDependenciesVerified: false };
    if (typeof saved.requestSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(saved.requestSha256) ||
        receipt.bytes.toString('utf8') !== JSON.stringify(expected) + '\n') return result('existing-incompatible', 'receipt-invalid');
    // Capture the caller's release manifest; verifyProviderStage checks its complete
    // payload/lock/provider chain before any installed module is imported.
    const manifest = snapshot(resolveLocalPath(path.join(packageRoot, 'payload-manifest.json')));
    for (const name of ['state/binding.json', 'state/tunnel.yaml', 'app/browser-wake/wake.cmd', 'app/browser-wake/host.json']) {
      const file = resolveLocalPath(path.join(installDir, name));
      const info = fs.lstatSync(file);
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) return result('existing-incompatible', 'invalid-component');
    }
    const observation = await inspectBrowserWake({ installDir, expectedExtensionId: extensionId }, { packageRoot });
    binding.assertCurrent(); receipt.assertCurrent(); manifest.assertCurrent(); assertDirectory(installDir, root);
    if (observation.registration === 'conflict' || observation.bundle === 'conflict' || observation.interpreter === 'mismatch') {
      return result('existing-incompatible', 'registration-or-interpreter-mismatch');
    }
    if (observation.registration === 'absent' || observation.bundle === 'absent') return result('existing-partial', 'registration-missing');
    if (observation.registryComplete !== true || observation.registered !== true || observation.bundle !== 'verified' ||
        observation.registration !== 'matched' || observation.configuration !== 'verified' || observation.interpreter !== 'matched') {
      return result('existing-unconfirmed', 'verification-incomplete');
    }
    return existingResult(extensionId, 'existing-matched', 'verified', manifest.sha256);
  } catch (error) {
    const status = ['EACCES', 'EPERM'].includes(error.code) ? 'existing-denied' : error.code === 'ENOENT'
      ? 'existing-partial' : error.message === 'setup_identity_mismatch' ? 'existing-incompatible' : 'existing-unconfirmed';
    return result(status, 'verification-incomplete');
  }
}

function syncCompanionNativeHost({ registryRoot, host, manifestPath, registry = createWinRegistry(), allowCreate = true } = {}) {
  if (typeof registryRoot !== 'string' || !registryRoot.startsWith('HKCU\\Software\\') ||
      typeof host !== 'string' || !/^[A-Za-z0-9._]+$/.test(host) ||
      typeof manifestPath !== 'string' || !safeLocalPath(manifestPath)) {
    fail('invalid_arguments');
  }
  const companionPlan = view => ({
    hive: 'HKCU',
    view,
    keyPath: registryRoot + host,
    regSzValue: manifestPath,
  });
  let matched = false;
  let conflicted = false;
  for (const view of ['32', '64']) {
    let record;
    try { record = registry.inspect(companionPlan(view)); }
    catch { return { ok: false, status: 'error', host, path: manifestPath, error: 'registry_unconfirmed' }; }
    if (!record || typeof record.present !== 'boolean') {
      return { ok: false, status: 'error', host, path: manifestPath, error: 'registry_unconfirmed' };
    }
    if (!record.present) continue;
    if (typeof record.value !== 'string' || record.value !== manifestPath) {
      conflicted = true;
      continue;
    }
    matched = true;
  }
  if (conflicted) return { ok: false, status: 'conflict', host, path: manifestPath };
  if (matched) return { ok: true, status: 'already-present', host, path: manifestPath };
  if (!allowCreate) return { ok: true, status: 'absent', host, path: manifestPath };
  let written = false;
  try { written = registry.createOnly(companionPlan('32')); }
  catch { return { ok: false, status: 'error', host, path: manifestPath, error: 'registry_create_failed' }; }
  return written
    ? { ok: true, status: 'written', host, path: manifestPath }
    : { ok: false, status: 'conflict', host, path: manifestPath };
}

/**
 * Synchronize the companion HKCU Edge NativeMessagingHosts entry without touching foreign values.
 * @param {object} options
 * @returns {object}
 */
export function syncEdgeNativeHost({ host, manifestPath, registry = createWinRegistry(), allowCreate = true } = {}) {
  return syncCompanionNativeHost({
    registryRoot: 'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\',
    host, manifestPath, registry, allowCreate,
  });
}

/**
 * Synchronize the companion HKCU Firefox NativeMessagingHosts entry without touching foreign values.
 * @param {object} options
 * @returns {object}
 */
export function syncFirefoxNativeHost({ host, manifestPath, registry = createWinRegistry(), allowCreate = true } = {}) {
  return syncCompanionNativeHost({
    registryRoot: 'HKCU\\Software\\Mozilla\\NativeMessagingHosts\\',
    host, manifestPath, registry, allowCreate,
  });
}

function firefoxWakeLayout({ app, node }) {
  if (process.platform !== 'win32') fail('unsupported_platform');
  if (!safeLocalPath(app) || !safeLocalPath(node) || path.basename(node).toLowerCase() !== 'node.exe') fail('browser_wake_invalid_install');
  const directory = path.join(app, 'browser-wake-firefox');
  const launcher = path.join(directory, 'wake.cmd');
  const manifest = path.join(directory, 'host-firefox.json');
  const nodeToken = nodeCmdToken(directory, node);
  const environment = ['NODE_OPTIONS', 'NODE_PATH', 'NODE_CHANNEL_FD', 'NODE_CHANNEL_SERIALIZATION_MODE',
    'NODE_V8_COVERAGE', 'NODE_EXTRA_CA_CERTS', 'OPENSSL_CONF', 'SSLKEYLOGFILE',
    'CONTROL_PLANE_API_KEY', 'CONTROL_PLANE_TUNNEL_ID', 'AGENT_CONTINUE_TUNNEL_CLIENT'];
  // Firefox passes [manifestPath, extensionId] on Windows. Prefix extensionId explicitly.
  const cmd = Buffer.from(['@echo off', 'setlocal DisableDelayedExpansion', ...environment.map(name => 'set "' + name + '="'),
    '"' + nodeToken + '" "%~dp0..\\device-native-host.mjs" --browser-wake "firefox:%~2" "%~1"', ''].join('\r\n'), 'ascii');
  const json = Buffer.from(JSON.stringify({ name: HOST, description: 'AgentContinue Windows Firefox wake',
    path: launcher, type: 'stdio', allowed_extensions: [FIREFOX_EXTENSION_ID] }) + '\n');
  return { directory, launcher, manifest, cmd, json };
}

export async function registerBrowserWake({ installDir, extensionId, consent }, { packageRoot, signal } = {}) {
  if (consent !== 'accept-browser-wake') fail('consent_required');
  if (process.platform !== 'win32') fail('unsupported_platform');
  if (!/^[a-p]{32}$/.test(extensionId ?? '')) fail('browser_wake_invalid_install');
  if (signal?.aborted) fail('setup_cancelled');
  let app, binding;
  try {
    installDir = resolveLocalPath(installDir);
    app = path.join(installDir, 'app');
    await verifyProviderStage(installDir, packageRoot);
    const { readNativeBinding } = await import(pathToFileURL(path.join(app, 'device-owner.mjs')).href);
    binding = readNativeBinding(path.join(app, 'device-native-binding.json'));
    if (binding.root !== path.join(installDir, 'state') || binding.extensionId !== extensionId) fail('browser_wake_invalid_install');
    const { inspectTunnelProfile } = await import(pathToFileURL(path.join(app, 'profile.mjs')).href);
    if (inspectTunnelProfile(binding.root).configured !== true) fail('browser_wake_invalid_install');
    await verifyProviderStage(installDir, packageRoot);
    binding.assertCurrent();
  } catch { fail('browser_wake_invalid_install'); }
  if (signal?.aborted) fail('setup_cancelled');
  for (const name of ['device-channel.json', 'controller.lease', 'device-operations.lease']) {
    try { fs.lstatSync(path.join(binding.root, name)); fail('browser_wake_owner_present'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const resolvedNode = resolveLocalPath(process.execPath);
  const registry = createWinRegistry();
  const result = publishBrowserWake({ app, binding, node: resolvedNode, registry });
  // Companion Edge and Firefox keys keep the Chrome 4-view layout and 7-key installer receipt unchanged.
  try {
    const { manifest } = browserWakeLayout({ app, binding, node: resolvedNode });
    syncEdgeNativeHost({ host: HOST, manifestPath: manifest, registry, allowCreate: true });
    const ff = firefoxWakeLayout({ app, node: resolvedNode });
    try { fs.mkdirSync(ff.directory, { recursive: true, mode: 0o700 }); } catch {}
    if (!fs.existsSync(ff.launcher)) put(ff.launcher, ff.cmd);
    if (!fs.existsSync(ff.manifest)) put(ff.manifest, ff.json);
    syncFirefoxNativeHost({ host: HOST, manifestPath: ff.manifest, registry, allowCreate: true });
  } catch {}
  return result;
}
