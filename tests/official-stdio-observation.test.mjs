import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { observeStdioActivity } from '../bridge/tunnel-supervisor.mjs';

const exe = process.env.AC_TEST_OFFICIAL_CLIENT;
test('official run passes managed observation ID to a local stdio child',
  {skip: !exe || process.platform !== 'win32', timeout:15000}, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-offline-'));
  t.after(() => fs.promises.rm(dir, {recursive:true, force:true, maxRetries:8}));
  const id = randomBytes(16).toString('hex');
  const driver = path.join(dir, 'driver.mjs');
  const entry = new URL('../native/desktop-commander/windows-full-mcp.mjs', import.meta.url);
  fs.writeFileSync(driver, `
    import fs from 'node:fs';
    import { startStdioServer } from '${entry.href}';
    fs.writeFileSync(new URL('./started', import.meta.url), String(process.ppid));
    const server = startStdioServer();
    setTimeout(() => server.shutdown(), 2500);
  `);
  const client = spawn(exe, ['run','--profile-dir',dir,
    '--control-plane.base-url','https://127.0.0.1:1',
    '--control-plane.api-key','env:AC_TEST_PLACEHOLDER',
    '--control-plane.tunnel-id','tunnel_' + '0'.repeat(32),
    '--mcp.command',`command="${process.execPath.replaceAll('\\','/')}" "${driver.replaceAll('\\','/')}",channel=main`],
    { cwd:dir, windowsHide:true, timeout:3500, env:{
      SystemRoot:process.env.SystemRoot, PATH:process.env.PATH,
      USERPROFILE:dir, HOME:dir, LOCALAPPDATA:dir, APPDATA:dir, TEMP:dir, TMP:dir,
      AC_TEST_PLACEHOLDER:'offline-only', AC_STDIO_OBSERVATION_ID:id,
    }});
  const closed = once(client,'close');
  client.stdout.resume();
  client.stderr.resume();
  let seen = null;
  while (client.exitCode === null && !client.signalCode && !seen) {
    seen = await observeStdioActivity(id, client.pid);
    await wait(5);
  }
  if (seen) client.kill();
  await closed;
  assert.ok(fs.existsSync(path.join(dir,'started')), 'official run did not start stdio');
  assert.equal(Number(fs.readFileSync(path.join(dir,'started'))), client.pid);
  assert.ok(seen === 'idle' || seen === 'busy');
  for (let i = 0; i < 60; i++) {
    if (await observeStdioActivity(id, client.pid) === null) return;
    await wait(50);
  }
  assert.fail('diagnostic pipe still present after isolated client exit');
});
