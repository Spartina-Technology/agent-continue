import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { buildPackage } from '../native/bootstrap/build-package.mjs';

for (const loseReceipt of [false, true]) test(
  'packaged MCP reads fresh fixtures and reverses one delivery across a restart' +
    (loseReceipt ? ' after an unobserved edit receipt' : ''), async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-local-read-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pkg = path.join(root, 'bootstrap');
  buildPackage(pkg);
  const name = 'windows-full-mcp.mjs';
  const entry = path.join(root, name);
  const manifest = JSON.parse(fs.readFileSync(path.join(pkg, 'payload-manifest.json'), 'utf8'));
  const kit = process.env.AC_REHEARSAL_PACKAGE;
  const bytes = fs.readFileSync(path.join(kit || pkg, 'payload', name));
  if (kit) {
    assert.ok(path.isAbsolute(kit));
    assert.ok(bytes.equals(fs.readFileSync(path.join(pkg, 'payload', name))), 'kit entry differs from build');
    assert.ok(fs.readFileSync(path.join(kit, 'payload-manifest.json')).equals(
      fs.readFileSync(path.join(pkg, 'payload-manifest.json'))), 'kit manifest differs from build');
    t.diagnostic('Verified extracted WindowsSetup manifest and MCP entry against fresh build');
  }
  assert.equal(createHash('sha256').update(bytes).digest('hex'), manifest.files.find(f => f.path === name).sha256);
  fs.writeFileSync(entry, bytes, { flag: 'wx' });
  const file = path.join(root, 'probe.txt');
  const task = randomUUID();
  const artifact = path.join(root, task + '.txt');
  const original = 'before\r\n' + task + ':pending\r\nafter';
  const delivered = original.replace(':pending', ':delivered');
  fs.writeFileSync(artifact, original, { flag: 'wx' });
  for (let attempt = 0; attempt < 2; attempt++) {
    const marker = randomUUID() + ' \u4e2d\u6587';
    fs.writeFileSync(file, marker);
    const child = spawn(process.execPath, [entry], {
      cwd: root, windowsHide: true, timeout: 12000, stdio: ['pipe', 'pipe', 'ignore'],
      env: { HOME: root, TEMP: root, TMP: root, USERPROFILE: root, LOCALAPPDATA: root, APPDATA: root,
        ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}) },
    });
    const closed = once(child, 'close');
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const send = request => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...request }) + '\n');
    async function call(id, method, params) {
      send({ id, method, params });
      const line = await lines.next();
      assert.equal(line.done, false);
      const reply = JSON.parse(line.value);
      assert.equal(reply.id, id);
      assert.equal(reply.error, undefined);
      return reply.result;
    }
    try {
      const hello = await call(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {},
        clientInfo: { name: 'local-read-test', version: '1' } });
      assert.equal(hello.serverInfo.name, 'agent-continue-windows-full-mcp');
      send({ method: 'notifications/initialized' });
      const catalog = await call(2, 'tools/list', {});
      assert.ok(catalog.tools.some(tool => tool.name === 'read_file'));
      const read = await call(3, 'tools/call', { name: 'read_file', arguments: { path: file } });
      assert.equal(read.isError, false);
      assert.equal(read.structuredContent.content, marker);
      assert.equal(fs.readFileSync(file, 'utf8'), marker);
      assert.ok(catalog.tools.some(tool => tool.name === 'edit_file'));
      const before = attempt ? delivered : original;
      const after = attempt ? original : delivered;
      const observed = await call(4, 'tools/call', { name: 'read_file', arguments: { path: artifact } });
      assert.equal(observed.isError, false);
      assert.equal(observed.structuredContent.content.replace(/\r\n/g, '\n'), before.replace(/\r\n/g, '\n'));
      assert.deepEqual(fs.readFileSync(artifact), Buffer.from(before));
      const edit = { name: 'edit_file', arguments: {
        path: artifact, edits: [{ target: before.split('\r\n')[1], replacement: after.split('\r\n')[1] }],
      } };
      if (!attempt && loseReceipt) {
        // Drop the application receipt. The next process must reconcile by reading the same task.
        send({ id: 5, method: 'tools/call', params: edit });
        continue;
      }
      const edited = await call(5, 'tools/call', edit);
      assert.equal(edited.isError, false);
      assert.deepEqual(fs.readFileSync(artifact), Buffer.from(after));
    } finally {
      child.stdin.end();
      assert.deepEqual(await closed, [0, null]);
    }
  }
  assert.deepEqual(fs.readFileSync(artifact), Buffer.from(original));
});
