import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const exe = process.env.AC_TEST_OFFICIAL_CLIENT;
test('official offline client reaches health listener without unread startup logs', {
  skip:!exe || process.platform !== 'win32', timeout:30000
}, async t => {
  for (const mode of ['pipe','ignore']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),'ac-pressure-'));
    t.after(() => fs.promises.rm(dir,{recursive:true,force:true,maxRetries:6}));
    const health = path.join(dir,'health.url');
    const child = spawn(exe,['run','--profile-dir',dir,'--health.url-file',health,
      '--health.listen-addr','127.0.0.1:0',
      '--control-plane.base-url','https://127.0.0.1:1','--control-plane.api-key','env:AC_TEST_PLACEHOLDER',
      '--control-plane.tunnel-id','tunnel_'+'0'.repeat(32),'--log.file','',
      '--embedded-mcp-stub'],
      {cwd:dir, windowsHide:true, timeout:11000, stdio:['ignore',mode,mode],env:{
        SystemRoot:process.env.SystemRoot, PATH:process.env.PATH, USERPROFILE:dir,
        HOME:dir, LOCALAPPDATA:dir, APPDATA:dir, TEMP:dir, TMP:dir, AC_TEST_PLACEHOLDER:'offline-only'
      }});
    const closed = once(child,'close');
    try {
      const started = performance.now();
      for(let i=0;i<140 && !fs.existsSync(health);i++) await wait(30);
      const before = fs.existsSync(health);
      assert.equal(child.exitCode, null);
      const drainAt = performance.now();
      const pendingBytes = (child.stderr?.readableLength ?? 0) + (child.stdout?.readableLength ?? 0);
      child.stdout?.resume();
      child.stderr?.resume();
      for(let i=0;i<100 && !fs.existsSync(health);i++) await wait(30);
      t.diagnostic(JSON.stringify({mode,before,pendingBytes,after:fs.existsSync(health),
        initialMs:Math.round(drainAt-started),afterDrainMs:Math.round(performance.now()-drainAt)}));
      const base = fs.readFileSync(health,'utf8').trim();
      assert.match(base,/^http:\/\/127\.0\.0\.1:\d+$/);
      const sample = async () => {
        const res = await fetch(base+'/health/control-plane',{redirect:'error',signal:AbortSignal.timeout(1200)});
        const {details} = await res.json();
        return details.last_attempt;
      };
      await wait(300);
      assert.ok(await sample());
      if(mode === 'ignore') assert.equal(before,true);
    } finally {
      child.kill();
      await closed;
    }
  }
});
