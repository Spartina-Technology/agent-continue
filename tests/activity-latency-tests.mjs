import test from 'node:test';
import assert from 'node:assert/strict';
import { latency } from '../scripts/activity-latency.mjs';

test('latency reports only retained confirmed sends and never raw input', () => {
  const one = {state:'sent',reason:'receipt-confirmed', observations:{hidden:true},
    timings:{elapsedMs:10}, counters:{dispatchAttempts:1}};
  const report = {format:'agent-continue-activity',version:7,summary:{countsByEvent:{sent:130}},
    deliveries:[one,{...one,timings:{elapsedMs:31},counters:{dispatchAttempts:2}},
      {...one,state:'running'}, {...one,observations:{hidden:'private'},timings:{elapsedMs:-1},counters:{}}]};
  const out = latency(report);
  assert.equal(out.confirmed,3);
  assert.equal(out.sentEvents,130);
  assert.deepEqual(out.hidden.elapsedMs,{samples:2,p50:10,p95:31,max:31});
  assert.equal(out.hidden.extraDispatchAttempts,1);
  assert.equal(out.unknown.extraDispatchAttempts,null);
  assert.equal(out.unknown.elapsedMs.samples,0);
  assert.equal(out.visible.elapsedMs.max,null);
  assert.doesNotMatch(JSON.stringify(out),/private/);
  assert.throws(()=>latency({...report,version:0}));
});
