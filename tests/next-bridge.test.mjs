import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {selectNextBridge} from '../scripts/select-next-bridge.mjs';
import {createStreamableHttpBridge} from '../bridge/streamable-http-server.mjs';
import {activateImmutableRelease, stageImmutableRelease} from '../bridge/release-manager.mjs';
import {observeLocalBridge, observeOpenAIRelease} from '../bridge/windows-bridge-cli.mjs';

test('OpenAI next-start selection preserves actual fallback without enabling local handoff', async t => {
  const installDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-next-'));
  t.after(() => fs.rmSync(installDir, {recursive:true, force:true}));
  const stage = version => stageImmutableRelease({installDir, version,
    sourceBridgeDir:path.resolve('bridge'),
    sourceMcpPath:path.resolve('native/desktop-commander/windows-full-mcp.mjs')}).releaseId;
  const live = stage('0.0.1'), current = stage('0.0.2'), mixed = stage('0.0.3');
  const next = stage(JSON.parse(fs.readFileSync('package.json', 'utf8')).version);
  for (const releaseId of [live,current]) await activateImmutableRelease({installDir,releaseId});
  const server = createStreamableHttpBridge({dataDir:installDir,port:0,tunnelMode:'openai',releaseId:live});
  const {port} = await server.start();
  t.after(() => server.stop());
  const args = {installDir,port,expectedPid:process.pid,expectedCurrent:current,releaseId:next};
  assert.equal((await observeLocalBridge(installDir,port)).state,'Unknown');
  await assert.rejects(selectNextBridge({...args,expectedPid:process.pid+1}),/Unverified/);
  await assert.rejects(selectNextBridge({...args,expectedCurrent:live}),/changed/);
  const pointers = () => ['current', 'previous'].map(slot =>
    fs.readFileSync(path.join(installDir, slot + '-release.json'), 'utf8'));
  const before = pointers();
  await assert.rejects(selectNextBridge({...args,releaseId:mixed}),/BRIDGE_VERSION_MISMATCH/);
  assert.deepEqual(pointers(), before);
  const result = await selectNextBridge(args);
  assert.equal(result.ok,true);
  assert.equal(result.previousReleaseId,live);
  assert.equal(result.activeReleaseId,next);
  assert.equal((await observeOpenAIRelease(installDir,port)).releaseId,live);
});
