import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveTunnelId, readOpenAiTunnelReadiness, isBridgeStatusReady } from '../connect.js';

test('held official channel is neither ready nor a repair target; relay stays independent', () => {
  for (const flag of ['paused', 'ambiguous']) {
    const status = {ok:true, tunnelMode:'openai', officialProfile:{valid:true},
      tunnelHealth:{ready:true, healthy:true, [flag]:true},
      layers:{L3_transport:{anyChannelReady:true, openaiTunnel:{ready:true}}}};
    assert.equal(isBridgeStatusReady(status), false);
    assert.equal(readOpenAiTunnelReadiness(status), null);
    status.publicEndpoint = {enabled:true, state:'running', url:'https://relay.example.org', mcpUrl:'https://relay.example.org/mcp'};
    assert.equal(isBridgeStatusReady(status), true);
    assert.equal(readOpenAiTunnelReadiness(status), null);
  }
});

test('conflicting identities are neither ready nor confirmed down', () => {
  for (const ready of [true, false]) {
    const status = {
      tunnelMode: 'openai',
      officialProfile: { valid: true, tunnelId: 'a' },
      oneClick: { tunnelId: 'b' },
      layers: { L3_transport: { openaiTunnel: { ready } } }
    };
    assert.equal(resolveTunnelId(status), null);
    assert.equal(readOpenAiTunnelReadiness(status), null);
    status.oneClick.tunnelId = 'a';
    assert.equal(resolveTunnelId(status), 'a');
    assert.equal(readOpenAiTunnelReadiness(status), ready);
  }
});

test('single-source and missing identity remain compatible', () => {
  assert.equal(resolveTunnelId({ oneClick: { tunnelId: 'a' } }), 'a');
  assert.equal(resolveTunnelId({ officialProfile: { tunnelId: 'b' } }), 'b');
  assert.equal(resolveTunnelId(null), '');
});
