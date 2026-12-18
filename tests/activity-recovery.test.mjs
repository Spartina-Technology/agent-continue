import test from 'node:test';
import assert from 'node:assert/strict';
import {recovery} from '../scripts/activity-recovery.mjs';
const row = (event,diagnostic) => ({event,diagnostic});
const run = (logs,deliveries=[]) => recovery({version:7,format:'agent-continue-activity',logs,deliveries});

test('healthy bridge and stale prepare do not mask unknown paused send',()=>{
  const result=run([row('interrupted',{enabled:false,unknownCount:1}),
    row('browser-restored',{enabled:false,unknownCount:1}),
    row('bridge-heal',{code:'bridge-healthy',enabled:true})],
    [{state:'blocked',reason:'approval-required'},{state:'running',stage:'prepare'}]);
  assert.equal(result.next,'verify-original-before-resume');
  assert.equal(result.retainedApprovalBlocks,1);
  assert.equal(result.lastBridgeReportedHealthy,true);
});
test('only sends after latest restore count, missing boundary is unknown',()=>{
  const sent=row('sent',{enabled:true,durationMs:600001});
  const restore=row('browser-restored',{enabled:true});
  assert.equal(run([sent]).afterRestoreSends,null);
  assert.equal(run([restore,sent,restore]).afterRestoreSends,0);
  assert.equal(run([restore,sent]).next,'send-observed');
  assert.equal(run([restore,sent]).slowSentEvents,1);
  assert.equal(run([restore,sent],[{state:'running',stage:'prepare'}]).next,'check-existing-attempt');
  assert.equal(run([row('paused',{enabled:false})]).next,'preserve-pause');
});
