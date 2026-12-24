import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FIREFOX_EXTENSION_ID = 'agent-continue@zhentongye.dev';
const isFirefoxWakeArgs = args => {
  if (!Array.isArray(args) || args.length !== 2 || args[0] !== `firefox:${FIREFOX_EXTENSION_ID}`) return false;
  try {
    const manifestPath = path.resolve(args[1]);
    if (!['host-firefox.json', 'native-host-firefox.json'].includes(path.basename(manifestPath))) return false;
    const info = fs.lstatSync(manifestPath);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 16384 || info.nlink !== 1) return false;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    return manifest?.type === 'stdio' && Array.isArray(manifest.allowed_extensions) &&
      manifest.allowed_extensions.includes(FIREFOX_EXTENSION_ID);
  } catch { return false; }
};
const matchesOrigin = (args, origin) => isFirefoxWakeArgs(args) || (args[0] === origin &&
  (args.length === 1 || process.platform === 'win32' && args.length === 2 && /^--parent-window=\d{1,20}$/.test(args[1])));

const preparedActions = new Set(['prepared-review', 'prepared-revoke']);
const diagnosticActions = new Set(['runtime-status', 'official-tunnel-status', 'official-tunnel-doctor', 'official-mcp-tools', 'official-tunnel-fleet-status', 'official-startup-status', 'official-startup-operation-status']);
const officialRuntimeActions = new Map([
  ['official-runtime-adopt', 'adopt'],
  ['official-runtime-repair', 'repair'],
  ['official-runtime-revoke', 'revoke'],
]);
const officialFleetAliasActions = new Map([
  ['official-tunnel-alias-adopt', 'adopt'],
  ['official-tunnel-alias-repair', 'repair'],
  ['official-tunnel-alias-revoke', 'revoke'],
]);
const officialFleetSpecialActions = new Set(['official-tunnel-fleet-recover', 'official-tunnel-alias-provision']);
const officialStartupActions = new Map([
  ['official-startup-enable', 'enable'],
  ['official-startup-disable', 'disable'],
]);
const officialUpgradeAction = 'official-runtime-upgrade-mcp';
const directActions = new Set([...diagnosticActions, ...officialRuntimeActions.keys(), officialUpgradeAction, ...officialFleetAliasActions.keys(), ...officialFleetSpecialActions, ...officialStartupActions.keys()]);
const validAliasArg = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(value);
const validTunnelArg = value => typeof value === 'string' && /^tunnel_(?:[a-z0-9]{4}_)?[a-z0-9]{32}$/.test(value);
const validKeyRefArg = value => typeof value === 'string' && /^(?:file|env):[^\x00-\x1f\x7f]{1,1024}$/.test(value);
const exact = (value,keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key=>Object.hasOwn(value,key));
const validDiagnostic = (request, action) => action === request?.action && directActions.has(action) &&
  (action === 'official-startup-operation-status'
    ? exact(request,['version','id','action','startupAction']) && ['enable','disable'].includes(request.startupAction)
    : officialFleetAliasActions.has(action)
      ? exact(request,['version','id','action','alias']) && validAliasArg(request.alias)
      : action === 'official-tunnel-alias-provision'
        ? exact(request,['version','id','action','alias','tunnelId','apiKeyRef','mcpCommand']) &&
          validAliasArg(request.alias) && validTunnelArg(request.tunnelId) && validKeyRefArg(request.apiKeyRef) &&
          (request.mcpCommand === null || typeof request.mcpCommand === 'string' && request.mcpCommand.length <= 4096 && !/[\x00-\x1f\x7f]/.test(request.mcpCommand))
        : exact(request,['version','id','action']) || action === 'runtime-status' &&
          exact(request,['version','id','action','payloadManifest']) && request.payloadManifest !== null &&
          typeof request.payloadManifest === 'object' && !Array.isArray(request.payloadManifest)) && request.version === 1 &&
  typeof request.id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(request.id);

function officialRepairStatePath() {
  return typeof process.env.LOCALAPPDATA === 'string' && path.isAbsolute(process.env.LOCALAPPDATA)
    ? path.join(process.env.LOCALAPPDATA, 'AgentContinue', 'official-runtime.json') : null;
}

async function dispatchRuntimeRequest(request, binding, observeManager, bridge = 'device-control') {
  const diagnostics = await import('./runtime-diagnostics.mjs');
  if (request.action === 'runtime-status') {
    const [state, payload] = await Promise.all([
      diagnostics.readRuntimeDiagnostics(binding.root, { observeManager }),
      Promise.resolve().then(() => request.payloadManifest
        ? diagnostics.auditInstalledPayload(path.dirname(binding.root), request.payloadManifest) : null),
    ]);
    return { state, ...(payload ? { payload } : {}) };
  }
  if (request.action === 'official-tunnel-status') {
    return { state: await diagnostics.readOfficialTunnelStatus({ repairState: officialRepairStatePath() }) };
  }
  if (request.action === 'official-tunnel-doctor') {
    return { state: await diagnostics.readOfficialDoctor({ repairState: officialRepairStatePath(),
      clientPath: typeof process.env.AGENT_CONTINUE_TUNNEL_CLIENT === 'string' ? process.env.AGENT_CONTINUE_TUNNEL_CLIENT : null }) };
  }
  if (request.action === 'official-mcp-tools') {
    return { state: await diagnostics.readOfficialMcpTools({ repairState: officialRepairStatePath() }) };
  }
  if (request.action === 'official-tunnel-fleet-status') {
    return { fleet: await diagnostics.readOfficialTunnelFleet({ repairState: officialRepairStatePath() }) };
  }
  if (request.action === 'official-tunnel-fleet-recover') {
    const res = await diagnostics.controlOfficialTunnelAlias('recover-all', {
      id: request.id, repairState: officialRepairStatePath(),
      clientPath: typeof process.env.AGENT_CONTINUE_TUNNEL_CLIENT === 'string' ? process.env.AGENT_CONTINUE_TUNNEL_CLIENT : null,
    });
    return { fleet: res.fleet, operation: res.operation };
  }
  if (officialFleetAliasActions.has(request.action)) {
    const fleetAction = officialFleetAliasActions.get(request.action);
    const res = await diagnostics.controlOfficialTunnelAlias(fleetAction, {
      id: request.id, alias: request.alias, adoptIfUnbound: fleetAction === 'repair',
      repairState: officialRepairStatePath(),
      clientPath: typeof process.env.AGENT_CONTINUE_TUNNEL_CLIENT === 'string' ? process.env.AGENT_CONTINUE_TUNNEL_CLIENT : null,
    });
    return { fleet: res.fleet, operation: res.operation };
  }
  if (request.action === 'official-tunnel-alias-provision') {
    const res = await diagnostics.controlOfficialTunnelAlias('provision', {
      id: request.id, alias: request.alias, tunnelId: request.tunnelId,
      apiKeyRef: request.apiKeyRef, mcpCommand: request.mcpCommand || null,
      repairState: officialRepairStatePath(),
      clientPath: typeof process.env.AGENT_CONTINUE_TUNNEL_CLIENT === 'string' ? process.env.AGENT_CONTINUE_TUNNEL_CLIENT : null,
    });
    return { fleet: res.fleet, operation: res.operation };
  }
  if (request.action === 'official-startup-status') {
    const startup = await import('./official-startup-runtime.mjs');
    return { state: await startup.readOfficialStartupStatus() };
  }
  if (request.action === 'official-startup-operation-status') {
    const startup = await import('./official-startup-runtime.mjs');
    return { operation: startup.readOfficialStartupOperation(request.id, request.startupAction, bridge) };
  }
  if (officialStartupActions.has(request.action)) {
    const startup = await import('./official-startup-runtime.mjs');
    const result = await startup.controlOfficialStartup(officialStartupActions.get(request.action), { id: request.id, bridge });
    return { state: result.state, operation: result.operation };
  }
  if (request.action === officialUpgradeAction) {
    const result = await diagnostics.upgradeOfficialRuntimeMcp({
      id: request.id,
      repairState: officialRepairStatePath(),
      clientPath: typeof process.env.AGENT_CONTINUE_TUNNEL_CLIENT === 'string' ? process.env.AGENT_CONTINUE_TUNNEL_CLIENT : null,
    });
    return { state: result.state, operation: result.operation };
  }
  const result = await diagnostics.controlOfficialRuntime(officialRuntimeActions.get(request.action), {
    id: request.id,
    clientPath: typeof process.env.AGENT_CONTINUE_TUNNEL_CLIENT === 'string' ? process.env.AGENT_CONTINUE_TUNNEL_CLIENT : null,
  });
  return { state: result.state, operation: result.operation };
}

export function createPreparedControl(binding, { openPreparedProcesses, operationField, processDigestField }) {
  return frame => {
    if (!frame || !preparedActions.has(frame.action) || frame.version !== 1 ||
        typeof frame.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(frame.id)) throw new Error('invalid_prepared_control');
    const header = { version: 1, id: frame.id, action: frame.action };
    try {
      if (Object.keys(frame).length !== 5 || !Object.hasOwn(frame, 'operationId') ||
          !Object.hasOwn(frame, 'sha256')) throw new Error('invalid_prepared_control');
      binding.assertCurrent();
      const store = openPreparedProcesses(binding.root);
      const reference = { [operationField]: frame.operationId, [processDigestField]: frame.sha256 };
      const { status, expiresAt } = store.inspect(reference);
      let observed = status;
      if (frame.action === 'prepared-revoke') {
        if (status === 'expired') return { ...header, ok: false };
        if (status === 'staged') {
          binding.assertCurrent();
          observed = store.revoke(reference).status;
        }
      }
      binding.assertCurrent();
      return { ...header, ok: true, status: observed, expiresAt };
    } catch { return { ...header, ok: false }; }
  };
}

export async function serveBrowserWake({ input, output, origin, args, startOwner, handlePrepared, binding }) {
  if (!matchesOrigin(args, origin)) throw new Error('invalid_browser_wake');
  const { readFrame, writeFrame, sendExistingBrowserControl, sendDeviceRequest } = await import('./device-owner.mjs');
  const { validateDeviceRequest, readCurrentAccountSetupReceipt, dispatchCurrentAccountSetup } = await import('./device-operations.mjs');
  const request = await readFrame(input);
  if (directActions.has(request?.action)) {
    const action = request.action;
    if (!validDiagnostic(request, action)) throw new Error('invalid_runtime_status');
    const payload = await dispatchRuntimeRequest(request, binding, async () => {
      try {
        const response = await sendDeviceRequest(binding, { version: 1, id: request.id.slice(0, 48) + '-manager', action: 'status' }, { timeoutMs: 1000 });
        return response?.ok === true ? { paused: response.state?.paused, connection: response.state?.connection } : null;
      } catch { return null; }
    }, 'device-wake');
    binding.assertCurrent();
    await writeFrame(output, { version: 1, id: request.id, action, ok: true, ...payload });
    return;
  }
  if (request?.action === 'current-account-setup-status') {
    if (!exact(request,['version','id','action','scope','extensionId','setupId']) || request.version !== 1 ||
        typeof request.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(request.id) ||
        request.scope !== 'current-account' || !binding || binding.origin !== origin ||
        request.extensionId !== binding.extensionId || typeof request.setupId !== 'string' ||
        request.setupId.length !== 32 || !/^[a-f0-9]{32}$/.test(request.setupId)) throw new Error('invalid_current_account_setup');
    const receipt=readCurrentAccountSetupReceipt(binding,request.setupId);
    await writeFrame(output,{...request,state:receipt.state,bindingSha256:receipt.bindingSha256});
    return;
  }
  if (request?.version === 2 || request?.action === 'attach-control') {
    try {
      if (!request || Array.isArray(request) || Object.keys(request).length !== 4 ||
          request.version !== 2 || request.action !== 'attach-control' ||
          !binding || binding.origin !== origin) throw new Error('invalid_browser_control');
      const response = await sendExistingBrowserControl(binding, request.ownerId, request.request, { timeoutMs: 5000 });
      await writeFrame(output, { version: 2, action: 'attach-control', ownerId: request.ownerId, response });
      return;
    } catch { throw new Error('device_bridge_unavailable'); }
  }
  if (!request || Object.keys(request).length !== 3 || request.version !== 1 ||
      request.action !== 'wake' || typeof request.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(request.id)) {
    throw new Error('invalid_browser_wake');
  }
  const lifetime = new AbortController();
  let owner, finish;
  const disconnected = new Promise(resolve => { finish = resolve; });
  const stop = () => { lifetime.abort(); owner?.beginQuiesce?.(); finish(); };
  const inputEvents = ['end', 'close', 'error', 'data'];
  const outputEvents = ['close', 'error'];
  for (const event of inputEvents) input.on(event, stop);
  for (const event of outputEvents) output.on(event, stop);
  input.resume();
  try {
    if (input.readableEnded || input.destroyed || output.destroyed) stop();
    if (lifetime.signal.aborted) return;
    owner = await startOwner(lifetime.signal, request.id);
    if (lifetime.signal.aborted) owner?.beginQuiesce?.();
    if (!lifetime.signal.aborted) {
      if (typeof owner.request === 'function') {
        input.pause();
        input.off('data', stop);
      }
      // Acknowledges ownership, not upstream connectivity or chat authorization.
      await writeFrame(output, { version: 1, id: request.id, action: 'wake', ok: true });
      if (typeof owner.request !== 'function') await disconnected;
      else while (!lifetime.signal.aborted) {
        let frame;
        try { frame = await readFrame(input, null, lifetime.signal); }
        catch (error) {
          if (lifetime.signal.aborted || input.readableEnded || input.destroyed) break;
          throw error;
        }
        if (lifetime.signal.aborted) break;
        let response;
        if (frame?.action === 'current-account-setup-connect') {
          if (!binding || binding.origin !== origin) throw new Error('invalid_current_account_setup');
          response=await dispatchCurrentAccountSetup(binding,frame,value=>{
            if (lifetime.signal.aborted) return {...value,ok:false};
            binding.assertCurrent();
            return owner.request(value);
          });
        } else response = handlePrepared && preparedActions.has(frame?.action)
          ? handlePrepared(frame) : await owner.request(validateDeviceRequest(frame));
        if (lifetime.signal.aborted || output.destroyed || output.writableEnded) break;
        try { await writeFrame(output, response); }
        catch { break; } // The receipt is already durable; a lost reply is not replayed.
      }
    }
  } finally {
    stop();
    input.pause();
    try { await owner?.close(); }
    finally {
      for (const event of inputEvents) input.off(event, stop);
      for (const event of outputEvents) output.off(event, stop);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    // Local imports and configuration errors stay inside this sanitized boundary.
    const { readNativeBinding, readFrame, writeFrame, sendDeviceRequest, startDeviceOwner } = await import('./device-owner.mjs');
    const directory = path.dirname(fileURLToPath(import.meta.url));
    const bindingFile = path.join(directory, 'device-native-binding.json');
    const binding = readNativeBinding(bindingFile);
    const args = process.argv.slice(2);
    // Only a separately installed local wrapper may select the browser-owned mode.
    if (process.platform === 'win32' && args[0] === '--browser-wake') {
      const prepared = await import('./prepared-process.mjs');
      await serveBrowserWake({ input: process.stdin, output: process.stdout, origin: binding.origin, binding,
        args: args.slice(1), handlePrepared: createPreparedControl(binding, prepared), startOwner(signal, browserOwnerId) {
          binding.assertCurrent();
          return startDeviceOwner(bindingFile, { signal, expectedOrigin: binding.origin, browserOwnerId });
        } });
    } else {
      if (!matchesOrigin(args, binding.origin)) throw new Error('invalid_device_origin');
      const request = await readFrame(process.stdin);
      if (directActions.has(request?.action)) {
        const action = request.action;
        if (!validDiagnostic(request, action)) throw new Error('invalid_runtime_status');
        const payload = await dispatchRuntimeRequest(request, binding, async () => {
          try {
            const response = await sendDeviceRequest(binding, { version: 1, id: request.id.slice(0, 48) + '-manager', action: 'status' }, { timeoutMs: 1000 });
            return response?.ok === true ? { paused: response.state?.paused, connection: response.state?.connection } : null;
          } catch { return null; }
        });
        binding.assertCurrent();
        await writeFrame(process.stdout, { version: 1, id: request.id, action, ok: true, ...payload });
      } else {
        const response = request?.version === 2
          ? await (await import('./device-ssh.mjs')).routeDeviceRequest(binding, request,
            path.join(directory, 'device-ssh-targets.json'))
          : await sendDeviceRequest(binding, request);
        binding.assertCurrent();
        await writeFrame(process.stdout, response);
      }
    }
  } catch {
    process.exitCode = 1;
    process.stderr.write('device_bridge_unavailable\n');
  } finally { process.stdin.destroy(); }
}
