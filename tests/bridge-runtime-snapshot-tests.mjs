import test from 'node:test';
import assert from 'node:assert/strict';
import { bridgeRuntimeSnapshot } from '../bridge/windows-bridge-cli.mjs';

test('setup receipts and undated health do not establish a live observation', () => {
  for (const checkedAt of [undefined, null, 0, -1, 101, '90']) {
    const result = bridgeRuntimeSnapshot({
      oneClick: { tunnelReady: true }, tunnelHealth: { checkedAt, ready: true },
    }, 100);
    assert.equal(result.tunnelObservation, null);
    assert.equal(result.runningVersion, null);
  }
});

test('report server version, elapsed time and negative health without copying profile data', () => {
  assert.deepEqual(bridgeRuntimeSnapshot({
    version: '5.7.0', startupRegistrationVerified: false,
    tunnelHealth: { checkedAt: 25, ready: false, healthy: false, profile: 'private' },
  }, 100), {
    runningVersion: '5.7.0', startupRegistrationVerified: false,
    runningReleaseId: null, selectedReleaseId: null, releaseMatches: null,
    upgradeBlockers: null,
    tunnelObservation: { checkedAt: 25, ageMs: 75, pollOverdue: null, ready: false, healthy: false,
      reachable: null, mcpState: 'not_observed' },
  });
});

test('an overdue poll overrides stale healthy flags without denying HTTP reachability', () => {
  const {tunnelObservation: t} = bridgeRuntimeSnapshot({tunnelHealth:{
    checkedAt:40, pollOverdue:true, ready:true, healthy:true, reachable:true,
  }}, 50);
  assert.equal(t.ready, false);
  assert.equal(t.healthy, false);
  assert.equal(t.reachable, true);
});

test('same-version rebuilds compare by release identity, not version or missing data', () => {
  const id = '5.9.2-aaaaaaaaaaaa';
  const snapshot = other => bridgeRuntimeSnapshot({ runningReleaseId: id }, 100, other);
  assert.equal(snapshot(id).releaseMatches, true);
  assert.equal(snapshot('5.9.2-bbbbbbbbbbbb').releaseMatches, false);
  assert.equal(snapshot('private/path').selectedReleaseId, null);
  assert.equal(snapshot(null).releaseMatches, null);
  assert.equal(bridgeRuntimeSnapshot({}, 100, id).releaseMatches, null);
});
