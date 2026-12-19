import test from 'node:test';
import assert from 'node:assert/strict';
import {recovery} from '../scripts/activity-recovery.mjs';
const row = (event,diagnostic) => ({event,diagnostic});
const run = (logs,deliveries=[]) => recovery({version:7,format:'agent-continue-activity',logs,deliveries});

test('approval evidence distinguishes a click from a wait without echoing labels or guessing older layouts',()=>{
  const approval = {code:'auto-allowed-prompt',evidence:['approval-card'],optionKind:'always-allow',optionCount:3};
  const click = row('auto-allowed',approval);
  assert.deepEqual(run([click]).lastRetainedApproval,{optionCount:3,clickAttempt:'always-allow',reason:null});
  const wait = row('busy',{...approval,code:'approval-required',evidence:['approval-card','approval-repeated']});
  assert.deepEqual(run([click,wait]).lastRetainedApproval,{optionCount:3,clickAttempt:null,reason:'approval-repeated'});
  const authWait = row('busy',{code:'approval-required',optionCount:2,evidence:['approval-card','oauth-text']});
  assert.deepEqual(run([authWait]).lastRetainedApproval,{optionCount:2,clickAttempt:null,reason:'oauth-text'});
  const twoFaWait = row('busy',{code:'approval-required',optionCount:2,evidence:['approval-card','2fa-text']});
  assert.deepEqual(run([twoFaWait]).lastRetainedApproval,{optionCount:2,clickAttempt:null,reason:'2fa-text'});
  const unclickableWait = row('busy',{code:'approval-unclickable',optionCount:3,evidence:['approval-card','unclickable-routine']});
  assert.deepEqual(run([unclickableWait]).lastRetainedApproval,{optionCount:3,clickAttempt:null,reason:'unclickable-routine'});
  const promptReply = row('takeover-replied',{code:'approval-prompt-replied',optionCount:3,evidence:['approval-card','unclickable-routine'],secret:'private'});
  assert.deepEqual(run([promptReply]).lastRetainedApproval,{optionCount:3,clickAttempt:null,reason:'unclickable-routine'});
  assert.doesNotMatch(JSON.stringify(run([promptReply])),/private/);
  const legacy = row('busy',{code:'approval-required',evidence:['approval-card']});
  assert.deepEqual(run([legacy]).lastRetainedApproval,{optionCount:null,clickAttempt:null,reason:null});
  const privateRow = row('auto-allowed',{...approval,optionKind:'private',optionCount:'private',evidence:['approval-card','private']});
  assert.doesNotMatch(JSON.stringify(run([privateRow])),/private/);
  assert.equal(run([]).lastRetainedApproval,null);
});

test('editor costs distinguish legacy missing metrics from zero, never echo input fields',()=>{
  const sample = {state:'running',stage:'prepare',counters:{textChunks:37,dispatchAttempts:0},
    timings:{elapsedMs:785085,domWriteMs:723505.5,maxDomWriteMs:56078.4}};
  assert.deepEqual(run([],[sample]).lastEditorCost,{chunks:37,batched:null,inputEvents:null,
    writeMs:723506,longestWriteMs:56078,elapsedMs:785085,dispatchAttempts:0,
    batchMode:null,batchSkipReason:null,modelCommitKind:null});
  Object.assign(sample.counters,{batchedChunks:37,chunkInputEvents:37,secret:'private'});
  assert.equal(run([],[sample]).lastEditorCost.inputEvents,37);
  Object.assign(sample.counters,{batchedChunks:'private',chunkInputEvents:-1});
  assert.doesNotMatch(JSON.stringify(run([],[sample])),/private/);
  assert.equal(run([],[sample]).lastEditorCost.inputEvents,null);

  const validObs = {batchMode:'br-html',batchSkipReason:'mismatch-fallback',modelCommitKind:'unsupported',extra:'private'};
  const withValid = run([],[{...sample,observations:validObs}]);
  assert.equal(withValid.lastEditorCost.batchMode,'br-html');
  assert.equal(withValid.lastEditorCost.batchSkipReason,'mismatch-fallback');
  assert.equal(withValid.lastEditorCost.modelCommitKind,'unsupported');
  assert.doesNotMatch(JSON.stringify(withValid),/private/);

  for (const batchMode of ['none','pre-html','br-html']) assert.equal(run([],[{...sample,observations:{batchMode}}]).lastEditorCost.batchMode,batchMode);
  for (const batchSkipReason of ['none','not-dot','no-newlines','nested-ce-false','block-root','exec-rejected','mismatch-fallback']) {
    assert.equal(run([],[{...sample,observations:{batchSkipReason}}]).lastEditorCost.batchSkipReason,batchSkipReason);
  }
  for (const modelCommitKind of ['tiptap','prosemirror','unsupported']) {
    assert.equal(run([],[{...sample,observations:{modelCommitKind}}]).lastEditorCost.modelCommitKind,modelCommitKind);
  }

  const badStr = 'private-' + 'x'.repeat(512);
  for (const bad of ['',badStr,'arbitrary',true,123,null,undefined,{toString:()=>'pre-html'}]) {
    const res = run([],[{...sample,observations:{batchMode:bad,batchSkipReason:bad,modelCommitKind:bad}}]);
    assert.equal(res.lastEditorCost.batchMode,null);
    assert.equal(res.lastEditorCost.batchSkipReason,null);
    assert.equal(res.lastEditorCost.modelCommitKind,null);
    assert.doesNotMatch(JSON.stringify(res),/private-/);
  }
  const hostile = {};
  Object.defineProperty(hostile,'batchMode',{get(){throw new Error('boom');}});
  Object.setPrototypeOf(hostile,{batchSkipReason:'not-dot',modelCommitKind:'tiptap'});
  const hostileRes = run([],[{...sample,observations:hostile}]);
  assert.equal(hostileRes.lastEditorCost.batchMode,null);
  assert.equal(hostileRes.lastEditorCost.batchSkipReason,null);
  assert.equal(hostileRes.lastEditorCost.modelCommitKind,null);
});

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
test('an earlier send never settles a newer attempt waiting for a receipt',()=>{
  const logs = [row('browser-restored',{enabled:true}),row('sent',{enabled:true})];
  const deliveries = [{state:'sent',reason:'receipt-confirmed'},{state:'running',stage:'receipt'}];
  const result = run(logs, deliveries);
  assert.equal(result.afterRestoreSends,1);
  assert.equal(result.lastDeliveryAwaitingReceipt,true);
  assert.equal(result.next,'check-original-receipt');
  assert.equal(run([...logs,row('paused',{enabled:false})],deliveries).next,'preserve-pause');
  assert.equal(run(logs,[{state:'running',stage:'readiness'}]).next,'check-existing-attempt');
});

test('pagePerf sanitizes bounded safe integer fields only and drops unknown keys',()=>{
  const valid = { longTasks: 2, maxLongTaskMs: 140, scanCount: 19, scanMsMax: 45, scanMsP95: 32, extra: 'PRIVATE_NOISE' };
  const result = recovery({ version: 7, format: 'agent-continue-activity', logs: [], deliveries: [], pagePerf: valid });
  assert.deepEqual(result.pagePerf, { longTasks: 2, maxLongTaskMs: 140, scanCount: 19, scanMsMax: 45, scanMsP95: 32 });
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_NOISE/);
  assert.equal(recovery({ version: 7, format: 'agent-continue-activity', logs: [], deliveries: [] }).pagePerf, null);
  assert.equal(recovery({ version: 7, format: 'agent-continue-activity', logs: [], deliveries: [], pagePerf: { ...valid, scanMsMax: -1 } }).pagePerf, null);
  assert.equal(recovery({ version: 7, format: 'agent-continue-activity', logs: [], deliveries: [], pagePerf: { ...valid, longTasks: 1.5 } }).pagePerf, null);
  assert.equal(recovery({ version: 7, format: 'agent-continue-activity', logs: [], deliveries: [], pagePerf: { longTasks: 1 } }).pagePerf, null);
});
