import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createClientReadCheck } from '../bridge/bridge-events.mjs';
import {
  TASK_ID_RE,
  createSecurityGuard,
  readAuditReceipts,
} from '../bridge/mcp-security.mjs';
import { createStreamableHttpBridge } from '../bridge/streamable-http-server.mjs';
import { persistStartupConfig } from '../bridge/windows-bridge-cli.mjs';
import { buildPackage } from '../native/bootstrap/build-package.mjs';
import {
  TOOLS,
  WORKSPACE_TOOL_NAMES,
  createWindowsFullMcpRuntime,
  resolveWorkspaceScope,
} from '../native/desktop-commander/windows-full-mcp.mjs';
import {
  prepareReversibleDelivery,
  revertReversibleDelivery,
  verifyIndependentReadback,
} from '../scripts/hosted-reversible-delivery-acceptance.mjs';

function makeTempDir(prefix = 'ac-rev-test-') {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test('contract: all 26 tools expose taskId, write_file exposes create_only+idempotencyKey, and flat-MCP import stays clean', t => {
  assert.equal(TOOLS.length, 26);
  assert.deepEqual([...WORKSPACE_TOOL_NAMES], ['read_file', 'write_file']);

  for (const tool of TOOLS) {
    assert.equal(tool.inputSchema.additionalProperties, false, `${tool.name} must keep additionalProperties: false`);
    assert.deepEqual(tool.inputSchema.properties.taskId, {
      type: 'string',
      minLength: 1,
      maxLength: 128,
    }, `${tool.name} must expose taskId`);
  }

  const writeTool = TOOLS.find(tool => tool.name === 'write_file');
  assert.deepEqual(writeTool.inputSchema.properties.mode, {
    type: 'string',
    enum: ['overwrite', 'append', 'create_only'],
  });
  assert.deepEqual(writeTool.inputSchema.properties.idempotencyKey, {
    type: 'string',
    minLength: 1,
    maxLength: 128,
  });

  const statusTool = TOOLS.find(tool => tool.name === 'windows_status');
  assert.deepEqual(statusTool.inputSchema.properties.includeTaskReceipts, { type: 'boolean' });
  assert.deepEqual(statusTool.inputSchema.properties.receiptLimit, {
    type: 'integer',
    minimum: 1,
    maximum: 50,
  });

  // Verify check_flat_mcp single-import invariant and buildPackage compatibility
  const mcpSource = fs.readFileSync(new URL('../native/desktop-commander/windows-full-mcp.mjs', import.meta.url), 'utf8');
  const specifier = '../../bridge/mcp-security.mjs';
  assert.equal(mcpSource.split(specifier).length - 1, 1, 'windows-full-mcp.mjs must contain strictly one mcp-security import');
  assert.ok(mcpSource.includes(`\n} from '${specifier}';`), 'windows-full-mcp.mjs import block must end cleanly');

  const pkgDir = makeTempDir('ac-rev-flatpkg-');
  t.after(() => fs.rmSync(pkgDir, { recursive: true, force: true }));
  const pkgOut = path.join(pkgDir, 'pkg');
  buildPackage(pkgOut);
  assert.ok(fs.existsSync(path.join(pkgOut, 'payload', 'windows-full-mcp.mjs')));

  // Read-only workspace scope stays limited to read_file (with dataDir separate from workspace root)
  const roDataDir = path.join(pkgDir, 'control');
  const roDir = path.join(pkgDir, 'ro');
  fs.mkdirSync(roDataDir);
  fs.mkdirSync(roDir);
  const roScope = resolveWorkspaceScope({ fullAccess: false, workspaceReadOnly: true, workspaceRoots: [roDir] }, roDataDir);
  assert.deepEqual([...roScope.tools], ['read_file']);
  assert.deepEqual([...roScope.active], ['read_file']);
});

test('central taskId validation rejects malformed taskIds before callTool execution', async () => {
  const runtime = createWindowsFullMcpRuntime();
  for (const badTaskId of ['', 'has space', 'bad/slash', 'a'.repeat(129), 123, null]) {
    const res = await runtime.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'echo', arguments: { message: 'hi', taskId: badTaskId } },
    });
    assert.equal(res.result.isError, true, `Expected rejection for taskId=${JSON.stringify(badTaskId)}`);
    assert.match(res.result.structuredContent.error, /Invalid taskId/);
  }
  const emptyStatus = await runtime.callTool('windows_status', {
    includeSshHosts: false,
    includeVpnAdapters: false,
    taskId: 'no-audit-file-1',
  });
  assert.deepEqual(emptyStatus.taskReceipts, []);
  assert.equal(emptyStatus.taskReceiptCount, 0);
  assert.deepEqual(emptyStatus.receiptQuery, { taskId: 'no-audit-file-1', matched: false });
});

test('workspaceReadOnly blocks create_only before writeFileTool and preserves retryability once writable', async t => {
  const dir = makeTempDir('ac-rev-ro-');
  const dataDir = path.join(dir, 'control');
  const root = path.join(dir, 'work');
  fs.mkdirSync(dataDir);
  fs.mkdirSync(root);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const managedConfig = path.join(dataDir, 'bridge-config.json');
  const policyFilePath = path.join(dataDir, 'bridge-policy.json');
  const auditLogPath = path.join(dataDir, 'audit.jsonl');
  persistStartupConfig(managedConfig, { fullAccess: false, workspaceReadOnly: true, workspaceRoots: [root] });

  const plan = prepareReversibleDelivery({ workspace: root, taskId: 'task-ro-1', idempotencyKey: 'idem-ro-1' });

  // 1. Blocked over HTTP while workspaceReadOnly: true
  const bridge = createStreamableHttpBridge({
    dataDir,
    profileDir: dataDir,
    homedir: dir,
    host: '127.0.0.1',
    port: 0,
    tunnelMode: 'local',
    fullAccess: false,
    workspaceReadOnly: true,
    workspaceRoots: [root],
  });
  const { port } = await bridge.start();
  t.after(() => bridge.stop());
  const httpRes = await (await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bridge.oauth.getStaticBearerToken()}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'write_file', arguments: plan.request },
    }),
  })).json();
  assert.equal(httpRes.result.isError, true);
  assert.equal(fs.existsSync(plan.artifactPath), false);

  // 2. Blocked over managed stdio while workspaceReadOnly: true
  const stdioRuntime = createWindowsFullMcpRuntime({
    managedConfig,
    env: {},
    homedir: dir,
    policyFilePath,
    auditLogPath,
  });
  const stdioRes = await stdioRuntime.handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'write_file', arguments: plan.request },
  });
  assert.equal(stdioRes.result.isError, true);
  assert.equal(fs.existsSync(plan.artifactPath), false);

  const blockedReceipts = readAuditReceipts({ auditLogPath, taskId: plan.taskId });
  assert.equal(blockedReceipts.length, 2);
  assert.ok(blockedReceipts.every(r => r.outcome === 'blocked' && r.idempotencyKey === plan.idempotencyKey && !r.artifactSha256));

  // 3. After switching managed config to read-write, the earlier blocked idempotencyKey has NO 'ok' receipt so create_only commits cleanly
  persistStartupConfig(managedConfig, { fullAccess: false, workspaceReadOnly: false, workspaceRoots: [root] });
  const rwRuntime = createWindowsFullMcpRuntime({
    managedConfig,
    env: {},
    homedir: dir,
    policyFilePath,
    auditLogPath,
  });
  const okRes = await rwRuntime.handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'write_file', arguments: plan.request },
  });
  assert.equal(okRes.result.isError, false);
  assert.equal(okRes.result.structuredContent.created, true);
  assert.equal(okRes.result.structuredContent.sha256, plan.expectedSha256);

  const readback = verifyIndependentReadback(plan, { auditLogPath });
  assert.equal(readback.ok, true);
  const reverted = revertReversibleDelivery(plan, { inodeSnapshot: readback.inodeSnapshot });
  assert.equal(reverted.ok, true);
  assert.equal(reverted.zeroResidue, true);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('scoped read-write create_only, independent SHA-256 readback, duplicate rejections, lost response recovery, user modification preservation, and clean revert', async t => {
  const dir = makeTempDir('ac-rev-e2e-');
  const dataDir = path.join(dir, 'control');
  const root = path.join(dir, 'work');
  fs.mkdirSync(dataDir);
  fs.mkdirSync(root);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const managedConfig = path.join(dataDir, 'bridge-config.json');
  const policyFilePath = path.join(dataDir, 'bridge-policy.json');
  const auditLogPath = path.join(dataDir, 'audit.jsonl');
  persistStartupConfig(managedConfig, { fullAccess: false, workspaceRoots: [root] });

  const extOrigin = 'chrome-extension://cccccccccccccccccccccccccccccccc';
  const bridge = createStreamableHttpBridge({
    dataDir,
    profileDir: dataDir,
    homedir: dir,
    host: '127.0.0.1',
    port: 0,
    tunnelMode: 'local',
    fullAccess: false,
    workspaceRoots: [root],
  });
  const { port, localControlToken } = await bridge.start();
  t.after(() => bridge.stop());
  const base = `http://127.0.0.1:${port}`;
  const localHeaders = { 'X-Bridge-Local-Token': localControlToken };

  const { pairCode } = await (await fetch(`${base}/api/open-pairing`, {
    method: 'POST',
    headers: localHeaders,
  })).json();
  const { token: extToken } = await (await fetch(`${base}/ext/pair`, {
    method: 'POST',
    headers: { Origin: extOrigin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairCode }),
  })).json();
  const extHeaders = { Origin: extOrigin, 'X-Agent-Continue-Ext-Token': extToken };

  const plan = prepareReversibleDelivery({
    workspace: root,
    taskId: 'task-deliver-001',
    idempotencyKey: 'idem-deliver-001',
    filename: 'artifact-one.txt',
    content: 'Reversible payload line 1\n中文校验 line 2\n',
  });

  // 1. Execute via separate stdio worker (simulating client losing the RPC response!)
  const mcpEntry = fileURLToPath(new URL('../native/desktop-commander/windows-full-mcp.mjs', import.meta.url));
  const stdioCall = {
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: { name: 'write_file', arguments: plan.request },
  };
  const spawned = spawnSync(process.execPath, [mcpEntry], {
    cwd: dir,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
    input: JSON.stringify(stdioCall) + '\n',
    env: {
      SystemRoot: process.env.SystemRoot,
      HOME: dir,
      USERPROFILE: dir,
      LOCALAPPDATA: dir,
      AC_BRIDGE_POLICY_FILE: policyFilePath,
      AC_BRIDGE_AUDIT_LOG: auditLogPath,
    },
  });
  assert.equal(spawned.status, 0);
  // Pretend the client lost `spawned.stdout` and recovers purely via receipts + read_file!

  // 2. Recover via HTTP GET /api/logs?taskId=... and GET /ext/logs?taskId=...
  const apiLogs = await (await fetch(`${base}/api/logs?taskId=${encodeURIComponent(plan.taskId)}`, {
    headers: localHeaders,
  })).json();
  assert.equal(apiLogs.taskIdFilter, plan.taskId);
  assert.equal(apiLogs.audit.length, 1);
  assert.equal(apiLogs.audit[0].tool, 'write_file');
  assert.equal(apiLogs.audit[0].outcome, 'ok');
  assert.equal(apiLogs.audit[0].taskId, plan.taskId);
  assert.equal(apiLogs.audit[0].idempotencyKey, plan.idempotencyKey);
  assert.equal(apiLogs.audit[0].artifactSha256, plan.expectedSha256);

  const extLogs = await (await fetch(`${base}/ext/logs?taskId=${encodeURIComponent(plan.taskId)}`, {
    headers: extHeaders,
  })).json();
  assert.equal(extLogs.taskIdFilter, plan.taskId);
  assert.equal(extLogs.audit.length, 1);
  assert.equal(extLogs.audit[0].artifactSha256, plan.expectedSha256);

  // Invalid taskId query param must not leak unfiltered logs
  const badLogs = await (await fetch(`${base}/api/logs?taskId=${encodeURIComponent('invalid task id')}`, {
    headers: localHeaders,
  })).json();
  assert.equal(badLogs.taskIdFilter, null);
  assert.deepEqual(badLogs.audit, []);

  // 3. Recover via windows_status({ taskId }) (on an unrestricted diagnostic runtime sharing the same auditLogPath)
  const statusRuntime = createWindowsFullMcpRuntime({
    enforceSecurity: true,
    fullAccess: true,
    policyFilePath,
    auditLogPath,
  });
  const recoveredStatus = await statusRuntime.callTool('windows_status', {
    includeSshHosts: false,
    includeVpnAdapters: false,
    taskId: plan.taskId,
  });
  assert.equal(recoveredStatus.taskReceiptCount, 1);
  assert.deepEqual(recoveredStatus.receiptQuery, { taskId: plan.taskId, matched: true });
  assert.equal(recoveredStatus.taskReceipts[0].artifactSha256, plan.expectedSha256);

  const recentStatus = await statusRuntime.callTool('windows_status', {
    includeSshHosts: false,
    includeVpnAdapters: false,
    includeTaskReceipts: true,
    receiptLimit: 5,
  });
  assert.equal(recentStatus.taskReceiptCount, 1);
  assert.deepEqual(recentStatus.receiptQuery, { taskId: null, matched: true });
  await assert.rejects(
    statusRuntime.callTool('windows_status', { includeSshHosts: false, includeVpnAdapters: false, receiptLimit: 51 }),
    /receiptLimit must be an integer between 1 and 50/,
  );

  // 4. Independent read_file via HTTP + verifyIndependentReadback
  const readReply = await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bridge.oauth.getStaticBearerToken()}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'read_file', arguments: { path: plan.artifactPath, taskId: plan.taskId } },
    }),
  })).json();
  assert.equal(readReply.result.isError, false);
  const readback = verifyIndependentReadback(plan, {
    auditLogPath,
    readbackContent: readReply.result.structuredContent.content,
  });
  assert.equal(readback.ok, true);
  assert.equal(readback.diskMatched, true);
  assert.equal(readback.readbackMatched, true);
  assert.equal(readback.auditMatched, true);

  // Both stdio and HTTP receipts now appear unified under GET /api/logs?taskId=...
  const unifiedLogs = await (await fetch(`${base}/api/logs?taskId=${encodeURIComponent(plan.taskId)}`, {
    headers: localHeaders,
  })).json();
  assert.equal(unifiedLogs.audit.length, 2);
  assert.deepEqual(unifiedLogs.audit.map(r => r.tool), ['read_file', 'write_file']);

  // 5a. Reject duplicate create_only on SAME path even with a brand new idempotencyKey
  const dupPathReply = await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bridge.oauth.getStaticBearerToken()}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: {
        name: 'write_file',
        arguments: {
          path: plan.artifactPath,
          content: 'MUST NOT OVERWRITE',
          mode: 'create_only',
          idempotencyKey: 'idem-fresh-key',
          taskId: 'task-dup-path',
        },
      },
    }),
  })).json();
  assert.equal(dupPathReply.result.isError, true);
  assert.match(dupPathReply.result.structuredContent.error, /EEXIST/i);
  assert.equal(fs.readFileSync(plan.artifactPath, 'utf8'), plan.content);

  // 5b. Reject duplicate create_only with SAME idempotencyKey even targeting a DIFFERENT path
  const otherTarget = path.join(root, 'other-artifact.txt');
  const dupKeyReply = await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bridge.oauth.getStaticBearerToken()}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: {
        name: 'write_file',
        arguments: {
          path: otherTarget,
          content: 'MUST NOT CREATE SECOND FILE',
          mode: 'create_only',
          idempotencyKey: plan.idempotencyKey,
          taskId: 'task-dup-idem',
        },
      },
    }),
  })).json();
  assert.equal(dupKeyReply.result.isError, true);
  assert.match(dupKeyReply.result.structuredContent.error, /EEXIST_IDEMPOTENT/);
  assert.equal(fs.existsSync(otherTarget), false);

  // 6. User/IDE modification preservation: modify content, verify revert refuses deletion and preserves user edits
  fs.writeFileSync(plan.artifactPath, plan.content + '# user edit\n', 'utf8');
  const preserved = revertReversibleDelivery(plan, { inodeSnapshot: readback.inodeSnapshot });
  assert.equal(preserved.ok, false);
  assert.equal(preserved.reverted, false);
  assert.equal(preserved.preserved, true);
  assert.equal(preserved.code, 'user_modified_artifact_preserved');
  assert.equal(preserved.zeroResidue, false);
  assert.equal(fs.readFileSync(plan.artifactPath, 'utf8'), plan.content + '# user edit\n');

  // 7. Replaced-inode preservation: even with identical content, a different inode fails inode guard
  const plan2 = prepareReversibleDelivery({
    workspace: root,
    taskId: 'task-deliver-002',
    idempotencyKey: 'idem-deliver-002',
    filename: 'artifact-two.txt',
    content: 'Exact content for inode check\n',
  });
  const create2 = await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bridge.oauth.getStaticBearerToken()}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: { name: 'write_file', arguments: plan2.request },
    }),
  })).json();
  assert.equal(create2.result.isError, false);
  const readback2 = verifyIndependentReadback(plan2, { auditLogPath });
  assert.equal(readback2.ok, true);

  // Replace artifact-two.txt with a new file having the exact same bytes (new inode)
  const swapTmp = path.join(root, 'swap.tmp');
  fs.writeFileSync(swapTmp, plan2.content, 'utf8');
  fs.renameSync(swapTmp, plan2.artifactPath);
  const inodeMismatch = revertReversibleDelivery(plan2, { inodeSnapshot: readback2.inodeSnapshot });
  assert.equal(inodeMismatch.ok, false);
  assert.equal(inodeMismatch.reverted, false);
  assert.equal(inodeMismatch.preserved, true);
  assert.equal(inodeMismatch.code, 'user_modified_artifact_preserved');
  assert.equal(inodeMismatch.inodeMatched, false);

  // 8. Clean hash + inode guarded revert removes unmodified artifact with zero residue
  const plan3 = prepareReversibleDelivery({
    workspace: root,
    subdir: true,
    taskId: 'task-deliver-003',
    idempotencyKey: 'idem-deliver-003',
    filename: 'clean-artifact.txt',
    content: 'Clean reversible artifact\n',
  });
  const create3 = await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bridge.oauth.getStaticBearerToken()}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 15,
      method: 'tools/call',
      params: { name: 'write_file', arguments: plan3.request },
    }),
  })).json();
  assert.equal(create3.result.isError, false);
  const readback3 = verifyIndependentReadback(plan3, { auditLogPath });
  assert.equal(readback3.ok, true);
  const cleanRevert = revertReversibleDelivery(plan3, { inodeSnapshot: readback3.inodeSnapshot });
  assert.equal(cleanRevert.ok, true);
  assert.equal(cleanRevert.reverted, true);
  assert.equal(cleanRevert.preserved, false);
  assert.equal(cleanRevert.code, 'reverted_cleanly');
  assert.equal(cleanRevert.zeroResidue, true);
  assert.equal(fs.existsSync(plan3.artifactPath), false);
  assert.equal(fs.existsSync(plan3.runDir), false);
});

test('audit size rotation keeps .previous.jsonl queryable, blocks sensitive access to audit.previous.jsonl, and preserves clientRead compatibility', async t => {
  const dir = makeTempDir('ac-rev-rotate-');
  const dataDir = path.join(dir, 'control');
  const root = path.join(dir, 'work');
  fs.mkdirSync(dataDir);
  fs.mkdirSync(root);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const auditLogPath = path.join(dataDir, 'audit.jsonl');
  const prevAuditLogPath = path.join(dataDir, 'audit.previous.jsonl');
  const policyFilePath = path.join(dataDir, 'bridge-policy.json');

  // 1. Sensitive path & shell patterns block AgentContinueBridge/audit.previous.jsonl
  const sensitiveGuard = createSecurityGuard();
  const prevPathDecision = sensitiveGuard.evaluateToolCall({
    toolName: 'read_file',
    args: { path: path.join(dir, 'AgentContinueBridge', 'audit.previous.jsonl') },
  });
  assert.equal(prevPathDecision.allowed, false);
  assert.equal(prevPathDecision.code, 'sensitive_path_blocked');

  const prevShellDecision = sensitiveGuard.evaluateToolCall({
    toolName: 'windows_powershell',
    args: { script: 'Get-Content $env:LOCALAPPDATA\\AgentContinueBridge\\audit.previous.jsonl' },
  });
  assert.equal(prevShellDecision.allowed, false);
  assert.equal(prevShellDecision.code, 'sensitive_shell_blocked');

  // 2. Rotation floor (>= 4096) and queryability across audit.previous.jsonl + audit.jsonl
  const bridge = createStreamableHttpBridge({
    dataDir,
    profileDir: dataDir,
    homedir: dir,
    host: '127.0.0.1',
    port: 0,
    tunnelMode: 'local',
    fullAccess: true,
    maxAuditFileBytes: 100, // floored to 4096 bytes
  });
  const { port, localControlToken } = await bridge.start();
  t.after(() => bridge.stop());
  const base = `http://127.0.0.1:${port}`;
  const bearer = bridge.oauth.getStaticBearerToken();

  const plan = prepareReversibleDelivery({
    workspace: root,
    taskId: 'task-rotated-1',
    idempotencyKey: 'idem-rotated-1',
    filename: 'rotated-artifact.txt',
    content: 'Payload before audit rotation\n',
  });

  // Commit create_only via HTTP
  const createRes = await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'write_file', arguments: plan.request },
    }),
  })).json();
  assert.equal(createRes.result.isError, false);

  // Append enough audited echo calls with long messages to rotate audit.jsonl into audit.previous.jsonl
  for (let i = 0; i < 40; i++) {
    const res = await (await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 100 + i,
        method: 'tools/call',
        params: {
          name: 'echo',
          arguments: {
            message: `pad-${i}-` + 'x'.repeat(80),
            taskId: `task-pad-${i}`,
          },
        },
      }),
    })).json();
    assert.equal(res.result.isError, false);
  }

  assert.equal(fs.existsSync(prevAuditLogPath), true, 'audit.jsonl must rotate to audit.previous.jsonl once >= 4096 bytes');
  assert.equal(fs.existsSync(auditLogPath), true);
  assert.ok(fs.statSync(prevAuditLogPath).size >= 4096);
  assert.equal(fs.readFileSync(auditLogPath, 'utf8').includes('task-rotated-1'), false);
  assert.equal(fs.readFileSync(prevAuditLogPath, 'utf8').includes('task-rotated-1'), true);

  // Querying via readAuditReceipts, windows_status, and GET /api/logs?taskId=... still finds task-rotated-1!
  const directReceipts = readAuditReceipts({ auditLogPath, taskId: plan.taskId });
  assert.equal(directReceipts.length, 1);
  assert.equal(directReceipts[0].artifactSha256, plan.expectedSha256);

  const statusRes = await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 200,
      method: 'tools/call',
      params: {
        name: 'windows_status',
        arguments: { includeSshHosts: false, includeVpnAdapters: false, taskId: plan.taskId },
      },
    }),
  })).json();
  assert.equal(statusRes.result.isError, false);
  assert.equal(statusRes.result.structuredContent.taskReceiptCount, 1);
  assert.equal(statusRes.result.structuredContent.receiptQuery.matched, true);

  const httpLogs = await (await fetch(`${base}/api/logs?taskId=${encodeURIComponent(plan.taskId)}`, {
    headers: { 'X-Bridge-Local-Token': localControlToken },
  })).json();
  assert.equal(httpLogs.taskIdFilter, plan.taskId);
  assert.equal(httpLogs.audit.some(r => r.tool === 'write_file' && r.artifactSha256 === plan.expectedSha256), true);

  // Idempotency guard STILL blocks duplicate create_only even after receipt rotated to .previous.jsonl
  const replayRes = await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 201,
      method: 'tools/call',
      params: {
        name: 'write_file',
        arguments: {
          path: path.join(root, 'after-rotation.txt'),
          content: 'MUST NOT BYPASS ROTATION',
          mode: 'create_only',
          idempotencyKey: plan.idempotencyKey,
        },
      },
    }),
  })).json();
  assert.equal(replayRes.result.isError, true);
  assert.match(replayRes.result.structuredContent.error, /EEXIST_IDEMPOTENT/);

  // Trigger a second rotation to confirm overwriting an existing audit.previous.jsonl works cleanly
  for (let i = 0; i < 40; i++) {
    const res = await (await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 300 + i,
        method: 'tools/call',
        params: {
          name: 'echo',
          arguments: {
            message: `pad2-${i}-` + 'y'.repeat(80),
            taskId: `task-pad2-${i}`,
          },
        },
      }),
    })).json();
    assert.equal(res.result.isError, false);
  }
  assert.equal(fs.existsSync(prevAuditLogPath), true);
  assert.equal(readAuditReceipts({ auditLogPath, taskId: 'task-pad2-39' }).length, 1);

  // 3. Preserve bridge-events.mjs clientRead readReceipt() exact 6-key strict compatibility
  const crDir = makeTempDir('ac-rev-clientread-');
  const crControl = path.join(crDir, 'control');
  const crWork = path.join(crDir, 'work');
  fs.mkdirSync(crControl);
  fs.mkdirSync(crWork);
  t.after(() => fs.rmSync(crDir, { recursive: true, force: true }));

  const crAudit = path.join(crControl, 'audit.jsonl');
  const crPolicy = path.join(crControl, 'bridge-policy.json');
  const crConfig = path.join(crControl, 'bridge-config.json');
  persistStartupConfig(crConfig, { fullAccess: false, workspaceReadOnly: true, workspaceRoots: [crWork] });

  const check = createClientReadCheck({
    dataDir: crControl,
    context: () => ({ root: crWork, binding: 'compat-test' }),
  });
  const probe = check.start('chatgpt');
  assert.equal(probe.ok, true);

  const crRuntime = createWindowsFullMcpRuntime({
    managedConfig: crConfig,
    env: {},
    homedir: crDir,
    policyFilePath: crPolicy,
    auditLogPath: crAudit,
  });
  const crRead = await crRuntime.handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 300,
    method: 'tools/call',
    params: { name: 'read_file', arguments: { path: probe.file } },
  });
  assert.equal(crRead.result.isError, false);

  const crRow = JSON.parse(fs.readFileSync(crAudit, 'utf8').trim());
  assert.deepEqual(
    Object.keys(crRow).sort(),
    ['at', 'durationMs', 'outcome', 'principal', 'summary', 'tool'],
    'standard read_file audit row must keep strictly the 6 keys expected by readReceipt()',
  );

  if (process.platform === 'win32') await new Promise(resolve => setTimeout(resolve, 32));
  const finished = check.finish(probe.id, crRead.result.structuredContent.content);
  assert.deepEqual(finished, {
    ok: true,
    code: 'read-correlated',
    cleaned: true,
    clientIdentityVerified: false,
  });
});

test('mcp-security validates artifactSha256 without redacting it and sanitizes routeUsed to <= 64 chars', t => {
  const dir = makeTempDir('ac-rev-sec-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const auditLogPath = path.join(dir, 'audit.jsonl');
  const guard = createSecurityGuard({ auditLogPath });

  const digest = createHash('sha256').update('hello').digest('hex').toUpperCase();
  const entry = guard.recordAudit({
    principal: 'test-principal',
    toolName: 'ssh_exec',
    args: { host: 'gpu-node-1', command: 'echo ok', taskId: 'task-sec-1' },
    outcome: 'ok',
    durationMs: 12,
    taskId: 'task-sec-1',
    idempotencyKey: 'idem-sec-1',
    artifactSha256: digest,
    routeUsed: 'jump:bastion-' + 'x'.repeat(80) + '?token=secret123',
  });

  assert.equal(entry.taskId, 'task-sec-1');
  assert.equal(entry.idempotencyKey, 'idem-sec-1');
  assert.equal(entry.artifactSha256, digest.toLowerCase());
  assert.ok(TASK_ID_RE.test(entry.taskId));
  assert.ok(entry.routeUsed.length <= 64);
  assert.equal(entry.routeUsed.includes('secret123'), false);

  // Invalid/empty metadata keys must NEVER be emitted on audit rows
  const cleanEntry = guard.recordAudit({
    principal: 'test-principal',
    toolName: 'read_file',
    args: { path: path.join(dir, 'a.txt') },
    outcome: 'ok',
    durationMs: 1,
    taskId: 'invalid space',
    idempotencyKey: '',
    artifactSha256: 'not-a-sha',
    routeUsed: '   ',
  });
  assert.equal(Object.hasOwn(cleanEntry, 'taskId'), false);
  assert.equal(Object.hasOwn(cleanEntry, 'idempotencyKey'), false);
  assert.equal(Object.hasOwn(cleanEntry, 'artifactSha256'), false);
  assert.equal(Object.hasOwn(cleanEntry, 'routeUsed'), false);
});

test('cold-review fixes: >200 retries keep EEXIST_IDEMPOTENT, additionalProperties reject extras, concurrent create_only locks, sensitive search/move/interact block, and inodeMatched: null', async t => {
  const dir = makeTempDir('ac-rev-coldfix-');
  const secretsRoot = path.join(dir, 'AgentContinueBridge');
  const work = path.join(dir, 'work');
  fs.mkdirSync(path.join(secretsRoot, 'secrets'), { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const auditLogPath = path.join(secretsRoot, 'audit.jsonl');
  const prevAuditLogPath = path.join(secretsRoot, 'audit.previous.jsonl');
  fs.writeFileSync(path.join(secretsRoot, 'bearer-token.txt'), 'secret-token-value\n', 'utf8');
  fs.writeFileSync(path.join(secretsRoot, 'secrets', 'secret.txt'), 'nested-secret\n', 'utf8');
  fs.writeFileSync(prevAuditLogPath, JSON.stringify({ at: '2026-12-14T00:00:00Z', tool: 'echo', outcome: 'ok', principal: 't', summary: 'x', durationMs: 1 }) + '\n');

  const guard = createSecurityGuard({ auditLogPath, homedir: dir, fullAccess: true });

  // 1. Cross-tool & extra-property enforcement (additionalProperties: false)
  const runtime = createWindowsFullMcpRuntime({
    enforceSecurity: true,
    fullAccess: true,
    homedir: dir,
    auditLogPath,
    policyFilePath: path.join(secretsRoot, 'bridge-policy.json'),
  });
  const extraEchoRes = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'echo', arguments: { message: 'hi', idempotencyKey: 'cross-tool-key' } },
  });
  assert.ok(extraEchoRes.error || extraEchoRes.result?.isError);

  // 2. Commit once via write_file(create_only), append 205 error rows with same idempotencyKey -> 206th still EEXIST_IDEMPOTENT
  const targetA = path.join(work, 'first.txt');
  const targetB = path.join(work, 'second.txt');
  const firstRes = await runtime.callTool('write_file', {
    path: targetA,
    content: 'hello-1\n',
    mode: 'create_only',
    taskId: 't-retry-200',
    idempotencyKey: 'idem-evict-guard',
  });
  assert.equal(firstRes.created, true);
  guard.recordAudit({
    principal: 't',
    toolName: 'write_file',
    args: { path: targetA },
    outcome: 'ok',
    durationMs: 1,
    taskId: 't-retry-200',
    idempotencyKey: 'idem-evict-guard',
    artifactSha256: firstRes.sha256,
  });
  for (let i = 0; i < 205; i++) {
    guard.recordAudit({
      principal: 't',
      toolName: 'write_file',
      args: { path: targetB },
      outcome: 'error',
      reason: 'EEXIST_IDEMPOTENT',
      durationMs: 1,
      taskId: 't-retry-200',
      idempotencyKey: 'idem-evict-guard',
    });
  }
  await assert.rejects(
    runtime.callTool('write_file', {
      path: targetB,
      content: 'hello-2\n',
      mode: 'create_only',
      taskId: 't-retry-200',
      idempotencyKey: 'idem-evict-guard',
    }),
    /EEXIST_IDEMPOTENT/,
  );
  assert.equal(fs.existsSync(targetB), false);

  // 3. Concurrent multi-path create_only with same idempotencyKey -> strictly 1 succeeds, 0 leftover locks
  const concA = path.join(work, 'conc-a.txt');
  const concB = path.join(work, 'conc-b.txt');
  const [rA, rB] = await Promise.allSettled([
    runtime.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'write_file', arguments: { path: concA, content: 'c1', mode: 'create_only', idempotencyKey: 'idem-conc-1' } },
    }),
    runtime.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'write_file', arguments: { path: concB, content: 'c2', mode: 'create_only', idempotencyKey: 'idem-conc-1' } },
    }),
  ]);
  const createdCount = [rA, rB].filter(r => r.status === 'fulfilled' && r.value?.result?.isError === false).length;
  assert.equal(createdCount, 1);
  assert.equal(fs.readdirSync(secretsRoot).some(name => name.includes('.idem-')), false);

  // 4. search_files / move_file / interact_with_process sensitive protections in full-access mode
  await assert.rejects(
    runtime.callTool('search_files', { path: secretsRoot, pattern: 'secret' }),
    /sensitive credential\/key path/i,
  );
  const parentSearch = await runtime.callTool('search_files', { path: dir, pattern: 'secret-token-value|nested-secret', isRegex: true });
  assert.equal(parentSearch.matches.length, 0);

  await assert.rejects(
    runtime.callTool('move_file', { source: secretsRoot, destination: path.join(dir, 'leaked-copy'), copy: true }),
    /sensitive credential\/key path/i,
  );
  const interactBlock = guard.evaluateToolCall({
    toolName: 'interact_with_process',
    args: { sessionId: 's1', input: 'cat audit.previous.jsonl' },
  });
  assert.equal(interactBlock.allowed, false);
  assert.equal(interactBlock.code, 'sensitive_shell_blocked');

  // 5. revertReversibleDelivery without inodeSnapshot returns inodeMatched: null (not true)
  const plainFile = path.join(work, 'no-inode.txt');
  const body = 'plain-reversible\n';
  fs.writeFileSync(plainFile, body, 'utf8');
  const reverted = revertReversibleDelivery({
    artifactPath: plainFile,
    expectedSha256: createHash('sha256').update(body, 'utf8').digest('hex'),
  });
  assert.equal(reverted.ok, true);
  assert.equal(reverted.reverted, true);
  assert.equal(reverted.inodeMatched, null);
});
