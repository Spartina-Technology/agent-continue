import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {prepareHostedAppendProbe, prepareHostedShellProbe, summarizeHostedReadEvidence, hostedReadGate} from '../scripts/hosted-read-acceptance.mjs';

import {localReadPreflight} from '../scripts/hosted-read-acceptance.mjs';

test('local readiness never certifies a hosted read', () => {
  const scope = {mode:'restricted', matchesRequested:true, rootCount:1};
  const status = {
    ok:true, paused:false, scopeCheck:'matched', workspace:scope, startupWorkspace:scope,
    releaseMatches:true, runningReleaseId:'a', selectedReleaseId:'a',
    tunnelMode:'openai', nextStep:{code:'verify-client-read'},
    tunnelObservation:{checkedAt:50000, ready:true, healthy:true, reachable:true}
  };
  assert.deepEqual(localReadPreflight(status, 50000), {
    localPrerequisitesMet:true, blockers:[], nextAction:'verify-client-read', clientRead:'not-tested'
  });
  for (const now of [49999, 85001])
    assert.deepEqual(localReadPreflight(status, now).blockers, ['official-path-unverified']);
  assert.equal(localReadPreflight(null).localPrerequisitesMet, false);
  for (const [code,blocker,action=code] of [
    ['bridge-paused','pause-not-cleared','check-pause'], ['review-profile','profile-held'],
    ['review-workspace','workspace-not-matched'], ['review-upgrade','release-not-matched'],
    ['wait-for-poll','official-path-unverified'], ['resolve-ambiguity','official-path-unverified'],
    ['refresh-observation','official-path-unverified'], ['official-not-selected','official-path-unverified'],
    ['context-changed','status-unverified','refresh-observation'],
    ['unexpected private text','status-unverified','refresh-observation'],
    [undefined,'status-unverified','refresh-observation']
  ]) {
    const input = {...status,nextStep:{code}};
    assert.deepEqual(localReadPreflight(input,50000),{
      localPrerequisitesMet:false,blockers:[blocker],nextAction:action,clientRead:'not-tested'
    });
    assert.equal(localReadPreflight({...input,paused:true},50000).nextAction,'check-pause');
  }
  for (const flag of ['paused', 'ambiguous', 'stale']) {
    const tunnelObservation = {...status.tunnelObservation, [flag]:true};
    assert.equal(localReadPreflight({...status, tunnelObservation}, 50000).nextAction, 'check-tunnel');
  }
  const held = {...status, profileHold:'profile_changed', scopeCheck:'mismatch', releaseMatches:false};
  assert.equal(localReadPreflight(held, 50000).nextAction, 'review-profile');
  assert.equal(localReadPreflight({...held, paused:true}, 50000).nextAction, 'check-pause');
  assert.deepEqual(localReadPreflight({...status, profileHold:'private', selectedReleaseId:'b',
    startupWorkspace:{mode:'unrestricted'}}, 50000).blockers,
    ['profile-held', 'workspace-not-matched', 'release-not-matched']);
});

const cli = fileURLToPath(new URL('../scripts/hosted-read-acceptance.mjs', import.meta.url));
const surfaces = ['chatgpt', 'dot'];
const stdinLimit = 64 * 1024;

function assertInside(parent, candidate) {
  const relative = path.relative(parent, candidate);
  assert.ok(relative && relative !== '..' && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative), 'expected a path inside the owned fixture directory');
}

function fixturePath(parent, candidate) {
  assert.ok(typeof candidate === 'string' && path.isAbsolute(candidate));
  assertInside(parent, candidate);
  assert.ok(realpathSync.native(candidate) === candidate, 'fixture paths must not be aliases');
  return candidate;
}

function fixture(t) {
  const temp = realpathSync.native(tmpdir());
  const scratch = mkdtempSync(path.join(temp, 'hosted-read-tests-'));
  t.after(() => {
    assertInside(temp, scratch);
    assert.equal(realpathSync.native(scratch), scratch);
    rmSync(scratch, {recursive: true});
  });

  // Do not inherit credential, proxy, or Node preload configuration.
  const env = {TEMP: scratch, TMP: scratch, TMPDIR: scratch, HOME: scratch, USERPROFILE: scratch};
  if (process.platform === 'win32' && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;

  function invoke(args, input) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: scratch, env, input, encoding: 'utf8', timeout: 10000, maxBuffer: 64 * 1024,
      windowsHide: true,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return result;
  }

  const challenges = new Set();
  function assertRedacted(result) {
    for (const challenge of challenges) {
      assert.ok(!result.stdout.includes(challenge) && !result.stderr.includes(challenge),
        'CLI output must not expose a probe challenge');
    }
  }

  function prepare(withComparison = false) {
    const result = invoke(withComparison ? ['prepare', '--comparison'] : ['prepare']);
    assert.equal(result.status, 0, 'prepare must succeed');
    const {ok, runDir, probes, toolInvocationVerified} = JSON.parse(result.stdout);
    assert.equal(ok, true);
    assert.equal(toolInvocationVerified, false);
    const names = withComparison ? ['chatgpt', 'chatgpt-control', 'dot'] : surfaces;
    assert.deepEqual(Object.keys(probes).sort(), names);
    const run = {dir: fixturePath(scratch, runDir), probes: {}};
    assert.ok(lstatSync(run.dir).isDirectory());
    for (const surface of names) {
      const {file, prompt} = probes[surface];
      const probe = fixturePath(run.dir, file);
      const stat = lstatSync(probe);
      assert.ok(stat.isFile() && stat.nlink === 1, 'probe must be an independent regular file');
      assert.ok(typeof prompt === 'string' && prompt.includes(file), 'prompt must name its probe');
      const other = surface === 'chatgpt' ? 'dot' : 'chatgpt';
      assert.ok(!prompt.includes(probes[other].file), 'prompt must not name the other probe');
      const raw = readFileSync(probe, 'utf8');
      const marker = raw.trim().match(new RegExp(`^AC_HOSTED_READ_${surface}_([0-9a-f]{64})$`));
      assert.ok(marker, 'probe must contain a single marker for its surface');
      const [, challenge] = marker;
      challenges.add(challenge);
      run.probes[surface] = {file: probe, raw, challenge};
    }
    for (const surface of names) {
      for (const challenge of challenges) {
        assert.ok(!probes[surface].prompt.includes(challenge), 'prompt must not expose a probe challenge');
      }
    }
    assertRedacted(result);
    return run;
  }

  function compare(run, surface, input, match, {allowError = false} = {}) {
    const result = invoke(['compare', run.dir, surface], input);
    assertRedacted(result);
    if (match) assert.equal(result.status, 0);
    else assert.ok(Number.isInteger(result.status) && result.status > 0, 'must exit nonzero');

    // Invalid input and damaged fixtures may produce a fixed error instead of a mismatch receipt.
    const receipt = JSON.parse(allowError ? result.stdout || result.stderr : result.stdout);
    if (allowError && receipt.ok === false) {
      assert.match(receipt.error, /^[a-z][a-z0-9_-]*$/i);
      if ('match' in receipt) assert.equal(receipt.match, false);
      if ('toolInvocationVerified' in receipt) assert.equal(receipt.toolInvocationVerified, false);
    } else {
      assert.deepEqual(receipt, {ok: true, match, surface, toolInvocationVerified: false});
    }
  }

  function history(run, surface, entries, expected) {
    const file = path.join(scratch, 'provider-history.jsonl');
    writeFileSync(file, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
    const result = invoke(['history', run.dir, surface, file, '1000', '2000']);
    assertRedacted(result);
    assert.equal(result.status, expected.markerMatched ? 0 : 1);
    assert.deepEqual(JSON.parse(result.stdout), { surface, otherReadCalls: 0, providerErrors: 0,
      origins: {ui: 0, llm: 0, unattributed: expected.exactCalls}, ...expected });
    return JSON.parse(result.stdout);
  }

  return {prepare, compare, challenges, history, invoke, assertRedacted, env, scratch};
}

test('explicit workspace binds hosted read probes to one canonical directory', t => {
  const {invoke, scratch} = fixture(t);
  const workspace = path.join(scratch, 'Scoped work');
  mkdirSync(workspace);
  const flags = ['--workspace', workspace];
  const prepared = invoke([...flags, 'prepare']);
  assert.equal(prepared.status, 0);
  const {runDir} = JSON.parse(prepared.stdout);
  assert.equal(path.dirname(runDir), workspace);
  for (const surface of surfaces) {
    const marker = readFileSync(path.join(runDir, surface + '.txt'), 'utf8');
    const args = ['compare', runDir, surface];
    const result = invoke([...flags, ...args], marker);
    assert.equal(result.status, 0);
    assert.equal(JSON.parse(result.stdout).toolInvocationVerified, false);
    assert.equal(invoke(['--workspace', scratch, ...args], marker).status, 2);
    assert.equal(invoke(args, marker).status, 2);
  }
  assert.equal(invoke(['--workspace', '.', 'prepare']).status, 2);
});

test('compare rejects a local marker changed while awaiting the client', t => {
  const {prepare, env, assertRedacted} = fixture(t);
  const run = prepare();
  const result = spawnSync(process.execPath, ['-e', `
    process.stdin[Symbol.asyncIterator] = async function* () {
      const file = require('node:path').join(process.argv[3], 'dot.txt');
      const fs = require('node:fs');
      const original = fs.readFileSync(file);
      fs.writeFileSync(file, 'changed');
      yield original;
    };
    import(require('node:url').pathToFileURL(process.argv[1]).href);
  `, cli, 'compare', run.dir, 'dot'], {env, encoding: 'utf8', windowsHide: true, timeout: 10000});
  assert.ifError(result.error);
  assertRedacted(result);
  assert.equal(result.status, 2);
  assert.equal(JSON.parse(result.stderr).error, 'INVALID_MARKER_FILE');
});

function auditFixture(t, surface = 'chatgpt') {
  const {prepare, invoke, assertRedacted} = fixture(t);
  const run = prepare();
  const closedAt = Date.now();
  const openedAt = closedAt - 2000;
  const file = path.join(run.dir, 'audit.jsonl');
  const probe = run.probes[surface];
  const other = run.probes[surface === 'chatgpt' ? 'dot' : 'chatgpt'];
  const entry = {
    at: new Date(openedAt + 500).toISOString(), tool: 'read_file',
    principal: 'openai-tunnel-stdio:openai-official-tunnel',
    summary: probe.file, outcome: 'ok', durationMs: 2,
  };

  function check(entries, status, {input = probe.raw, name = surface, start = openedAt, end = closedAt,
    markerMatched = true, callsInWindow = 1, auditMatched = false} = {}) {
    if (entries !== null) {
      writeFileSync(file, typeof entries === 'string' ? entries :
        entries.map(row => JSON.stringify(row)).join('\n') + '\n');
    }
    const result = invoke(['audit', run.dir, name, String(start), String(end)], input);
    assertRedacted(result);
    for (const value of [run.dir, JSON.stringify(run.dir).slice(1, -1), entry.principal, entry.at, 'private-audit-data']) {
      assert.ok(!result.stdout.includes(value) && !result.stderr.includes(value), 'raw audit data leaked');
    }
    assert.equal(result.status, status);
    if (status === 2) {
      const error = JSON.parse(result.stderr || result.stdout);
      assert.match(error.error, /^[a-z][a-z0-9_-]*$/i);
      assert.deepEqual(error, {ok: false, error: error.error});
      return;
    }
    assert.equal(result.stderr, '');
    assert.deepEqual(JSON.parse(result.stdout), {
      surface, correlated: status === 0, toolInvocationVerified: false,
      markerMatched, callsInWindow, auditMatched,
    });
  }
  return {check, entry, other, openedAt, closedAt};
}

for (const surface of surfaces) {
  test('audit correlates one official read without claiming invocation proof: ' + surface, t => {
    const {check, entry, openedAt, closedAt} = auditFixture(t, surface);
    check([{...entry, at: new Date(openedAt - 1).toISOString()}, entry], 0, {auditMatched: true});
    check([entry], 0, {start: closedAt - 120000, auditMatched: true});
  });
}

for (const scoped of [false, true]) test('a real local runtime read can correlate without proving a hosted invocation: ' +
    (scoped ? 'workspace' : 'temporary'), async t => {
  const {createWindowsFullMcpRuntime} = await import('../native/desktop-commander/windows-full-mcp.mjs');
  const {prepare, invoke, assertRedacted, scratch, challenges} = fixture(t);
  const workspace = path.join(scratch, '研究-' + 'w'.repeat(Math.max(1, 121 - scratch.length)));
  if (scoped) mkdirSync(workspace);
  const flags = scoped ? ['--workspace', workspace] : [];
  const prepared = scoped ? JSON.parse(invoke([...flags, 'prepare']).stdout) : prepare();
  const dir = prepared.runDir ?? prepared.dir;
  const {probes} = prepared;
  if (scoped) challenges.add(readFileSync(probes.chatgpt.file, 'utf8').trim());
  const runtime = createWindowsFullMcpRuntime({
    env: {}, homedir: dir, enforceSecurity: true, fullAccess: false, workspaceRoots: [dir],
    policyFilePath: path.join(dir, 'test-policy.json'), auditLogPath: path.join(dir, 'audit.jsonl'),
  });
  const start = Date.now() - 1;
  const {result} = await runtime.handleJsonRpcMessage({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: {name: 'read_file', arguments: {path: probes.chatgpt.file}},
  });
  assert.equal(result.isError, false);
  const receipt = invoke([...flags, 'audit', dir, 'chatgpt', String(start), String(Date.now())], result.content[0].text);
  assertRedacted(receipt);
  assert.equal(receipt.status, 0);
  assert.deepEqual(JSON.parse(receipt.stdout), {
    surface: 'chatgpt', correlated: true, toolInvocationVerified: false,
    markerMatched: true, callsInWindow: 1, auditMatched: true,
  });
  if (scoped) {
    assert.equal(probes.chatgpt.file.slice(0, 120), probes.dot.file.slice(0, 120));
    const other = invoke([...flags, 'audit', dir, 'dot', String(start), String(Date.now())],
      readFileSync(probes.dot.file, 'utf8'));
    assert.equal(other.status, 1);
    assert.equal(JSON.parse(other.stdout).auditMatched, false);
    assert.equal(JSON.parse(other.stdout).markerMatched, true);
  }
});

test('audit checks the returned marker independently of the selected probe path', t => {
  const {check, entry, other} = auditFixture(t);
  check([entry], 1, {input: other.raw, markerMatched: false, auditMatched: true});
  check([{...entry, summary: other.file}], 1);
});

test('audit rejects unsuccessful, foreign and UI reads even with the right marker', t => {
  const {check, entry} = auditFixture(t);
  for (const patch of [{outcome: 'blocked'}, {outcome: 'error'}, {principal: 'ui'}, {origin: 'ui'}]) {
    check([{...entry, ...patch}], 1);
  }
});

test('audit counts all calls in the window and rejects ambiguous or absent reads', t => {
  const {check, entry, openedAt, closedAt} = auditFixture(t);
  check([entry, entry], 1, {callsInWindow: 2});
  check([entry, {...entry, tool: 'list_directory', summary: 'private-audit-data'}], 1, {callsInWindow: 2});
  check([{...entry, at: new Date(openedAt - 1).toISOString()},
    {...entry, at: new Date(closedAt).toISOString()}], 1, {end: closedAt - 1, callsInWindow: 0});
});

test('audit refuses invalid surfaces and reversed, empty or overlong windows', t => {
  const {check, entry, openedAt, closedAt} = auditFixture(t);
  check([entry], 2, {name: 'invalid'});
  check([entry], 2, {start: closedAt, end: openedAt});
  check([entry], 2, {start: closedAt});
  check([entry], 2, {start: closedAt - 120001});
});

test('audit fails closed on missing, malformed or oversized local JSONL', t => {
  const {check, entry} = auditFixture(t);
  check(null, 2);
  const valid = JSON.stringify(entry);
  check(valid + '\n{private-audit-data\n', 2);
  check(valid + ' '.repeat(stdinLimit) + '\n', 2);
});

test('prepare isolates the surface probes and does not reveal either challenge', t => {
  const {prepare} = fixture(t);
  const {probes: {chatgpt, dot}} = prepare();
  assert.notEqual(chatgpt.file, dot.file);
  assert.notEqual(chatgpt.challenge, dot.challenge);
});

test('one expected marker matches on each surface without verifying any hosted call', t => {
  const {prepare, compare} = fixture(t);
  const run = prepare();
  for (const surface of surfaces) {
    const result = JSON.stringify({content: [{type: 'text', text: run.probes[surface].raw}]});
    compare(run, surface, result, true);
  }
});

test('a valid marker for the other surface cannot match', t => {
  const {prepare, compare} = fixture(t);
  const run = prepare();
  compare(run, 'chatgpt', run.probes.dot.raw, false);
  compare(run, 'dot', run.probes.chatgpt.raw, false);
});

test('a marker from an earlier run cannot match the same surface', t => {
  const {prepare, compare} = fixture(t);
  const stale = prepare();
  const current = prepare();
  assert.notEqual(stale.dir, current.dir);
  for (const surface of surfaces) compare(current, surface, stale.probes[surface].raw, false);
});

test('missing, duplicate, or mixed markers cannot match', t => {
  const {prepare, compare} = fixture(t);
  const run = prepare();
  const {chatgpt, dot} = run.probes;
  compare(run, 'chatgpt', 'synthetic tool result without a marker', false);
  compare(run, 'chatgpt', `${chatgpt.raw}\n${chatgpt.raw}`, false);
  compare(run, 'chatgpt', `${chatgpt.raw}\n${dot.raw}`, false);
  compare(run, 'chatgpt', `${dot.raw}\n${chatgpt.raw}`, false);
});

test('stdin limit is measured in bytes even when the marker occurs first', t => {
  const {prepare, compare} = fixture(t);
  const run = prepare();
  const {raw} = run.probes.chatgpt;
  const prefix = raw + 'x'.repeat(stdinLimit - Buffer.byteLength(raw) - 1);
  compare(run, 'chatgpt', prefix + 'x', true);
  compare(run, 'chatgpt', prefix + '\u00e9', false, {allowError: true});
});

test('a well-formed replacement marker cannot match the retained digest', t => {
  const {prepare, compare, challenges} = fixture(t);
  const run = prepare();
  const {file, raw, challenge} = run.probes.chatgpt;
  compare(run, 'chatgpt', raw, true);
  const replacement = (challenge[0] === '0' ? '1' : '0') + challenge.slice(1);
  challenges.add(replacement);
  const mutated = raw.replace(challenge, replacement);
  writeFileSync(file, mutated, 'utf8');
  compare(run, 'chatgpt', raw, false, {allowError: true});
  compare(run, 'chatgpt', mutated, false, {allowError: true});
  compare(run, 'dot', run.probes.dot.raw, true);
});

test('local receipt requires one exact post-reopen read and matching result, with no raw output', t => {
  const {prepare, history} = fixture(t);
  const run = prepare();
  const {file, raw} = run.probes.chatgpt;
  const valid = { timestamp: new Date(1500).toISOString(), toolName: 'read_file', arguments: { path: file },
    output: {content: [{type: 'text', text: raw}]} };
  history(run, 'chatgpt', [valid], {exactCalls: 1, matchingCalls: 1, markerMatched: true});
  history(run, 'dot', [valid], {exactCalls: 0, matchingCalls: 0, markerMatched: false});
  history(run, 'chatgpt', [valid, valid], {exactCalls: 2, matchingCalls: 2, markerMatched: false});
  history(run, 'chatgpt', [{...valid, timestamp: new Date(999).toISOString()},
    {...valid, toolName: 'start_process'}, {...valid, arguments: {path: file, isUrl: true}}],
  {exactCalls: 0, matchingCalls: 0, markerMatched: false});
  history(run, 'chatgpt', [{...valid, output: {content: [{type: 'text', text: run.probes.dot.raw}]}}],
    {exactCalls: 1, matchingCalls: 0, markerMatched: false});
  history(run, 'chatgpt', [{...valid, output: {isError: true, content: [{type: 'text', text: raw}]}}],
    {exactCalls: 1, matchingCalls: 0, providerErrors: 1, markerMatched: false});
});

test('comparison separates preview attribution and catches alternate-tool reads of its probe', t => {
  const {prepare, history} = fixture(t);
  const run = prepare(true), surface = 'chatgpt-control';
  const {file, raw} = run.probes[surface];
  const valid = { timestamp: new Date(1500).toISOString(), toolName: 'read_multiple_files',
    arguments: { paths: [file], origin: 'llm' }, output: {content: [{type: 'text', text: raw}]} };
  const expected = {exactCalls: 1, matchingCalls: 1, markerMatched: true,
    origins: {ui: 0, llm: 1, unattributed: 0}};
  history(run, surface, [valid], expected);
  history(run, surface, [valid, {...valid, toolName: 'read_file', arguments: {path: file, origin: 'ui'}}],
    {...expected, otherReadCalls: 1, markerMatched: false});
  history(run, surface, [{...valid, arguments: {paths: [file, run.probes.dot.file]}}],
    {exactCalls: 0, otherReadCalls: 1, matchingCalls: 0, markerMatched: false});
});

test('Windows case variants count as traffic but cannot prove a read', {skip: process.platform !== 'win32'}, t => {
  const {prepare, history} = fixture(t);
  const run = prepare(true);
  for (const surface of ['chatgpt', 'dot', 'chatgpt-control']) {
    const {file, raw} = run.probes[surface];
    const alias = file === file.toUpperCase() ? file.toLowerCase() : file.toUpperCase();
    const multi = surface === 'chatgpt-control';
    history(run, surface, [{timestamp: new Date(1500).toISOString(),
      toolName: multi ? 'read_multiple_files' : 'read_file',
      arguments: multi ? {paths: [alias]} : {path: alias},
      output: {content: [{type: 'text', text: raw}]}}],
      {exactCalls: 0, otherReadCalls: 1, matchingCalls: 0, markerMatched: false});
  }
});

test('a UI preview is transport evidence, never a passing single read', t => {
  const {prepare, history} = fixture(t);
  const run = prepare();
  for (const surface of surfaces) {
    const {file, raw} = run.probes[surface];
    const selected = new Set([surface]);
    for (const [origin, diagnostic] of [['ui', 'ui-preview'], [undefined, 'origin-unconfirmed'], ['llm', 'llm-tagged']]) {
      const entries = [{
        timestamp: new Date(1500).toISOString(), toolName: 'read_file', arguments: {path: file, origin},
        output: {content: [{type: 'text', text: raw}]} },
      ];
      const receipt = history(run, surface, entries, {exactCalls: 1, matchingCalls: 1, markerMatched: true,
        origins: {ui: Number(origin === 'ui'), llm: Number(origin === 'llm'), unattributed: Number(!origin)}});
      const idle = history(run, surfaces.find(name => name !== surface), entries,
        {exactCalls: 0, matchingCalls: 0, markerMatched: false});
      const evidence = summarizeHostedReadEvidence([receipt, idle], selected);
      assert.equal(hostedReadGate(evidence, selected, {requireSingle: false}), true);
      assert.equal(hostedReadGate(evidence, selected), origin !== 'ui');
      assert.equal(evidence[0].diagnostic, diagnostic);
      assert.equal(evidence[0].singleRead, origin === 'ui' ? 'failed' : 'verified');
      if (origin === 'ui') {
        assert.equal(hostedReadGate([{...evidence[0], singleRead: 'verified'}, evidence[1]], selected), false);
      }
    }
  }
});

test('hosted evidence separates working transport from repeated reads and untested surfaces', () => {
  const regular = {surface: 'chatgpt', exactCalls: 3, otherReadCalls: 0, matchingCalls: 3, markerMatched: false};
  const dot = {surface: 'dot', exactCalls: 0, otherReadCalls: 0, matchingCalls: 0, markerMatched: false};
  const actual = summarizeHostedReadEvidence([regular, dot], new Set(['chatgpt']));
  assert.deepEqual(actual.map(({surface, readPath, singleRead}) => ({surface, readPath, singleRead})), [
    {surface: 'chatgpt', readPath: 'verified', singleRead: 'failed'},
    {surface: 'dot', readPath: 'not-tested', singleRead: 'not-tested'},
  ]);
  assert.equal(summarizeHostedReadEvidence([dot], new Set(['dot']))[0].readPath, 'not-observed');
  assert.equal(summarizeHostedReadEvidence([{...dot, otherReadCalls: 1}], new Set())[0].readPath, 'unexpected-traffic');
  assert.equal(summarizeHostedReadEvidence([{...dot, exactCalls: 1}], new Set(['dot']))[0].readPath, 'unverified');
  assert.equal(summarizeHostedReadEvidence([{...regular, exactCalls: 1, matchingCalls: 1, markerMatched: true,
    origins: {ui: 0, llm: 0, unattributed: 1}}],
    new Set(['chatgpt']))[0].singleRead, 'verified');
  const [unobserved, error, mismatch, duplicate, alternate] = summarizeHostedReadEvidence([
    dot, {...dot, exactCalls: 1, providerErrors: 1}, {...dot, exactCalls: 1}, regular,
    {...dot, otherReadCalls: 1},
  ], new Set(['chatgpt', 'dot']));
  assert.deepEqual([unobserved, error, mismatch, duplicate, alternate].map(item => item.diagnostic), [
    'not-observed', 'provider-error', 'marker-unconfirmed', 'repeated-read', 'unexpected-read',
  ]);
});

test('hosted release gate cannot pass missing, repeated, or out-of-scope reads', () => {
  const one = surface => ({surface, exactCalls: 1, matchingCalls: 1, otherReadCalls: 0, markerMatched: true,
    origins: {ui: 0, llm: 1, unattributed: 0}});
  const selected = new Set(['chatgpt', 'dot']);
  const summarize = values => summarizeHostedReadEvidence(values, selected);
  for (const [active, idle] of [['chatgpt', 'dot'], ['dot', 'chatgpt']]) {
    const single = new Set([active]);
    const quiet = surface => ({surface, exactCalls: 0, otherReadCalls: 0, matchingCalls: 0, markerMatched: false});
    const pair = summarizeHostedReadEvidence([one(active), quiet(idle)], single);
    for (const requireSingle of [true, false]) {
      assert.equal(hostedReadGate(pair, single, {requireSingle}), true);
      assert.equal(hostedReadGate(pair.slice(0, 1), single, {requireSingle}), false);
      assert.equal(hostedReadGate([...pair, {...quiet('chatgpt-control'), readPath: 'not-tested'}],
        single, {requireSingle, comparisonEnabled: true}), true);
      assert.equal(hostedReadGate(pair, single, {requireSingle, comparisonEnabled: true}), false);
      const control = new Set(['chatgpt-control']);
      const controlOnly = summarizeHostedReadEvidence([quiet(active), quiet(idle), one('chatgpt-control')], control);
      assert.equal(hostedReadGate(controlOnly, control, {requireSingle}), false);
      assert.equal(hostedReadGate(controlOnly, control, {requireSingle, comparisonEnabled: true}), true);
    }
  }
  assert.equal(hostedReadGate(summarize([one('chatgpt'), one('dot')]), selected), true);
  assert.equal(hostedReadGate(summarize([one('chatgpt')]), selected), false);
  assert.equal(hostedReadGate(summarize([one('chatgpt'), one('dot'), one('dot')]), selected), false);
  const repeated = {...one('chatgpt'), exactCalls: 3, matchingCalls: 3, markerMatched: false,
    origins: {ui: 1, llm: 0, unattributed: 2}};
  const receipts = summarize([repeated, one('dot')]);
  assert.equal(hostedReadGate(receipts, selected), false);
  assert.equal(hostedReadGate(receipts, selected, {requireSingle: false}), true);
  assert.equal(hostedReadGate(summarize([one('chatgpt'), one('dot'), one('chatgpt-control')]), selected), false);
  const verified = summarize([one('chatgpt'), one('dot')]);
  for (const origins of [undefined, {}, {ui: 0, llm: 1, unattributed: 1}, {ui: 0, llm: '1', unattributed: 0}]) {
    assert.equal(hostedReadGate([{...verified[0], origins}, verified[1]], selected), false);
  }
  for (const inconsistent of [{exactCalls: 0}, {matchingCalls: 0}, {exactCalls: 2}, {matchingCalls: 2}, {markerMatched: false}]) {
    assert.equal(hostedReadGate([{...verified[0], ...inconsistent}, verified[1]], selected), false);
  }
});

test('hosted append requires exact bytes, one timed write, and an independently created receipt', t => {
  const scratch = mkdtempSync(path.join(realpathSync.native(tmpdir()), 'ac-browser-native-start-'));
  t.after(() => {
    assertInside(realpathSync.native(tmpdir()), scratch);
    assert.equal(realpathSync.native(scratch), scratch);
    rmSync(scratch, {recursive: true});
  });
  const state = path.join(scratch, 'device', 'state');
  mkdirSync(path.join(state, 'work'), {recursive: true});
  const {request, verify} = prepareHostedAppendProbe(state);
  const time = {openedAt: 1000, closedAt: 2000};
  const initial = readFileSync(request.path, 'utf8');
  assert.equal(verify(time).fileState, 'unchanged');
  assert.equal(verify(time).verified, false);
  const receipts = path.join(state, 'mcp-operation-receipts');
  mkdirSync(receipts);
  const key = createHash('sha256').update(request.agent_continue_operation_id).digest('hex');
  writeFileSync(path.join(receipts, key + '.admitted'), 'admitted\nblocked-by-local-control\n');
  const blocked = verify(time);
  assert.equal(blocked.receiptState, 'blocked-by-local-control');
  assert.equal(blocked.fileState, 'unchanged');
  assert.equal(blocked.verified, false);
  writeFileSync(path.join(receipts, key + '.admitted'), 'admitted\nprovider-reported-result\n');
  writeFileSync(request.path, initial + request.content);
  assert.equal(verify(time).verified, false, 'matching receipt and bytes without a correlated write are insufficient');
  const logs = path.join(state, 'home', '.claude-server-commander');
  mkdirSync(logs, {recursive: true});
  const history = path.join(logs, 'tool-history.jsonl');
  const {agent_continue_operation_id, ...providerArgs} = request;
  const entry = {timestamp: new Date(1500).toISOString(), toolName: 'write_file', arguments: providerArgs,
    output: {content: [{type: 'text', text: 'ok'}]}};
  writeFileSync(history, JSON.stringify({...entry, timestamp: new Date(999).toISOString()}) + '\n');
  assert.equal(verify(time).verified, false);
  writeFileSync(history, JSON.stringify(entry) + '\n');
  const observed = verify(time);
  assert.deepEqual(observed, {fileState: 'appended-once', receiptState: 'provider-reported-result',
    targetWriteCalls: 1, matchingWriteCalls: 1, verified: true});
  assert.equal(JSON.stringify(observed).includes(agent_continue_operation_id), false);
  writeFileSync(request.path, initial + request.content.repeat(2));
  assert.equal(verify(time).fileState, 'appended-more-than-once');
  assert.equal(verify(time).verified, false);
  assert.throws(() => prepareHostedAppendProbe(path.join(scratch, 'device')));
});

test('guarded append also requires an ordered provider read and independently observed browser bytes', t => {
  const temp = realpathSync.native(tmpdir()), scratch = mkdtempSync(path.join(temp, 'ac-browser-native-start-'));
  t.after(() => {
    assertInside(temp, scratch);
    assert.equal(realpathSync.native(scratch), scratch);
    rmSync(scratch, {recursive: true});
  });
  const state = path.join(scratch, 'device', 'state');
  mkdirSync(path.join(state, 'work'), {recursive: true});
  const {request, readRequest, verify} = prepareHostedAppendProbe(state, {requireReadback: true});
  assert.deepEqual(readRequest, {path: request.path, length: 10});
  const initial = readFileSync(request.path, 'utf8'), expected = initial + request.content;
  const window = {openedAt: 1000, closedAt: 2000};
  const browserDigest = createHash('sha256').update(expected).digest('hex');
  const receipts = path.join(state, 'mcp-operation-receipts');
  mkdirSync(receipts);
  const {agent_continue_operation_id: id, ...args} = request;
  writeFileSync(path.join(receipts, createHash('sha256').update(id).digest('hex') + '.admitted'),
    'admitted\nprovider-reported-result\n');
  writeFileSync(request.path, expected);
  const logs = path.join(state, 'home', '.claude-server-commander');
  mkdirSync(logs, {recursive: true});
  const record = (...entries) => writeFileSync(path.join(logs, 'tool-history.jsonl'), entries.map(row => JSON.stringify(row)).join('\n'));
  const write = {timestamp: new Date(1500).toISOString(), toolName: 'write_file', arguments: args,
    output: {content: [{type: 'text', text: 'ok'}]}};
  const read = {timestamp: new Date(1600).toISOString(), toolName: 'read_file', arguments: readRequest,
    output: {content: [{type: 'text', text: 'header\n' + expected}]}};
  const batch = {...read, toolName: 'read_multiple_files', arguments: {paths: [request.path]}};
  record(write, batch, read);
  const duplicate = verify(window, {browserDigest});
  assert.equal(duplicate.readCalls, 2);
  assert.equal(duplicate.verified, false);
  for (const events of [[write], [read, write], [write, read, read], [write, {...read, output: write.output}],
    [write, batch], [write, {...read, timestamp: new Date(1400).toISOString()}],
    [write, {...read, arguments: {...readRequest, origin: 'ui'}}]]) {
    record(...events);
    assert.equal(verify(window, {browserDigest}).verified, false);
  }
  if (process.platform === 'win32') {
    const alias = request.path.toUpperCase();
    assert.notEqual(alias, request.path);
    for (const event of [write, read]) {
      const variant = {...event, arguments: {...event.arguments, path: alias}};
      record(write, variant, read);
      assert.equal(verify(window, {browserDigest}).verified, false);
      record(event === write ? variant : write, event === read ? variant : read);
      assert.equal(verify(window, {browserDigest}).verified, false);
    }
  }
  record(write, read);
  assert.equal(verify(window).verified, false);
  assert.equal(verify(window, {browserDigest: '0'.repeat(64)}).verified, false);
  assert.deepEqual(verify(window, {browserDigest}), {fileState: 'appended-once', receiptState: 'provider-reported-result',
    targetWriteCalls: 1, matchingWriteCalls: 1, readCalls: 1, matchingReadCalls: 1, browserProof: true, verified: true});
});

test('hosted shell requires an exact command, finished output and a unique receipt', {skip: process.platform !== 'win32'}, t => {
  const scratch = mkdtempSync(path.join(realpathSync.native(tmpdir()), 'ac-browser-native-start-'));
  t.after(() => {
    assertInside(realpathSync.native(tmpdir()), scratch);
    assert.equal(realpathSync.native(scratch), scratch);
    rmSync(scratch, {recursive: true});
  });
  const state = path.join(scratch, 'device', 'state');
  mkdirSync(path.join(state, 'work'), {recursive: true});
  const {request, verify} = prepareHostedShellProbe(state);
  assert.match(request.shell, /^[A-Za-z]:\/[^\\]+\/System32\/WindowsPowerShell\/v1\.0\/powershell\.exe$/i);
  assert.equal(path.normalize(request.shell).toLowerCase(),
    path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe').toLowerCase());
  const time = {openedAt: 1000, closedAt: 2000};
  const token = /'([a-f0-9]{32})'/.exec(request.command)?.[1];
  assert.ok(token);
  const marker = 'AC_WEB_SHELL_' + token;
  assert.equal(JSON.stringify(request).includes(marker), false);
  assert.equal(verify(time).verified, false);
  const receipts = path.join(state, 'mcp-operation-receipts');
  const logs = path.join(state, 'home', '.claude-server-commander');
  mkdirSync(receipts);
  mkdirSync(logs, {recursive: true});
  const {agent_continue_operation_id, ...providerArgs} = request;
  const key = createHash('sha256').update(agent_continue_operation_id).digest('hex');
  const history = path.join(logs, 'tool-history.jsonl');
  const row = {timestamp: new Date(1500).toISOString(), toolName: 'start_process', arguments: providerArgs,
    output: {content: [{type: 'text', text: `Process started with PID 55\nInitial output:\n${marker}\r\nProcess 55 has finished execution`}]}};
  const records = (...rows) => writeFileSync(history, rows.map(item => JSON.stringify(item)).join('\n') + '\n');
  records(row);
  assert.equal(verify(time).verified, false, 'output without the operation receipt is insufficient');
  writeFileSync(path.join(receipts, key + '.admitted'), 'admitted\nprovider-reported-result\n');
  const observed = verify(time);
  assert.deepEqual(observed, {receiptState: 'provider-reported-result', shellCalls: 1, exactCommandCalls: 1,
    exactShellCalls: 1, exactTimeoutCalls: 1, markerOutputCalls: 1, finishedProcessCalls: 1,
    finishedMarkerCalls: 1, matchingFinishedCalls: 1, verified: true});
  assert.equal(JSON.stringify(observed).includes(marker), false);
  records({...row, arguments: {...row.arguments, shell: 'cmd.exe'}});
  assert.equal(verify(time).verified, false);
  assert.equal(verify(time).exactShellCalls, 0);
  records({...row, arguments: {...row.arguments, command: "Write-Output '" + marker + "'"}});
  const normalized = verify(time);
  assert.equal(normalized.exactCommandCalls, 0, 'equivalent output does not prove exact command forwarding');
  assert.equal(normalized.finishedMarkerCalls, 1);
  assert.equal(normalized.matchingFinishedCalls, 0);
  assert.equal(normalized.verified, false);
  assert.equal(JSON.stringify(normalized).includes(marker), false);
  records({...row, arguments: {...row.arguments, timeout_ms: 9999}});
  assert.equal(verify(time).exactTimeoutCalls, 0);
  assert.equal(verify(time).verified, false);
  records({...row, output: {content: [{type: 'text', text: `Process started with PID 55\n${marker}\nProcess 56 has finished execution`}]}});
  assert.equal(verify(time).markerOutputCalls, 1);
  assert.equal(verify(time).finishedProcessCalls, 0);
  assert.equal(verify(time).finishedMarkerCalls, 0, 'start and finish must refer to the same process');
  assert.equal(verify(time).verified, false);
  records({...row, output: {content: [{type: 'text', text: 'Process started with PID 55\nProcess 55 has finished execution'}]}});
  assert.equal(verify(time).markerOutputCalls, 0);
  assert.equal(verify(time).finishedProcessCalls, 1);
  assert.equal(verify(time).verified, false, 'finished state alone does not prove the expected output');
  records({...row, output: {content: [{type: 'text', text: marker}]}});
  assert.equal(verify(time).verified, false, 'initial output alone is not completion');
  records(row, row);
  assert.equal(verify(time).verified, false, 'two process starts cannot pass');
});

test('the hosted shell scenario fails on a negative receipt after rechecking persistent pause', () => {
  const source = readFileSync(new URL('./windows-browser-native-startup-tests.mjs', import.meta.url), 'utf8');
  assert.match(source, /browser did not preserve explicit pause[^\n]*\n\s*if \(shellEvidence\) assert\.equal\(shellEvidence\.verified, true,/);
});

test('the guarded hosted shell probe supplies its exact tool name and independently computed digest',
  {skip: process.platform !== 'win32'}, t => {
    const scratch = mkdtempSync(path.join(realpathSync.native(tmpdir()), 'ac-browser-native-start-'));
    t.after(() => {
      assertInside(realpathSync.native(tmpdir()), scratch);
      assert.equal(realpathSync.native(scratch), scratch);
      rmSync(scratch, {recursive: true});
    });
    const state = path.join(scratch, 'device', 'state');
    mkdirSync(path.join(state, 'work'), {recursive: true});
    const {tool, request, verify} = prepareHostedShellProbe(state, {exact: true});
    const expected = createHash('sha256').update(JSON.stringify([request.command, request.shell, request.timeout_ms]), 'utf8').digest('hex');
    assert.equal(tool, 'agent_continue_start_process_exact');
    assert.equal(request.agent_continue_process_sha256, expected);
    const plain = prepareHostedShellProbe(state);
    assert.equal(plain.tool, 'start_process');
    assert.equal(Object.hasOwn(plain.request, 'agent_continue_process_sha256'), false);
    const marker = 'AC_WEB_SHELL_' + /'([a-f0-9]{32})'/.exec(request.command)[1];
    const window = {openedAt: 1000, closedAt: 2000};
    const receipts = path.join(state, 'mcp-operation-receipts');
    const logs = path.join(state, 'home', '.claude-server-commander');
    mkdirSync(receipts);
    mkdirSync(logs, {recursive: true});
    const id = createHash('sha256').update(request.agent_continue_operation_id).digest('hex');
    const receipt = path.join(receipts, id + '.admitted');
    writeFileSync(path.join(logs, 'tool-history.jsonl'), JSON.stringify({
      timestamp: new Date(1500).toISOString(), toolName: 'start_process',
      arguments: {command: request.command, shell: request.shell, timeout_ms: request.timeout_ms},
      output: {content: [{type: 'text', text: `Process started with PID 55\n${marker}\nProcess 55 has finished execution`}]},
    }) + '\n');
    writeFileSync(receipt, 'admitted\nprovider-reported-result\n');
    assert.equal(verify(window).matchingFinishedCalls, 1);
    assert.equal(verify(window).exactReceipt, false);
    assert.equal(verify(window).verified, false, 'a perfect result from the legacy tool cannot pass');
    writeFileSync(receipt, 'admitted-exact\nprovider-reported-result\n');
    assert.equal(verify(window).exactReceipt, true);
    assert.equal(verify(window).verified, true);
    writeFileSync(receipt, 'admitted-exact\nprovider-reported-result\ncorrupt');
    assert.equal(verify(window).exactReceipt, false);
    assert.equal(verify(window).verified, false);
  });

test('token acceptance requires the selected account, actual elevation, high integrity and matching PID',
  {skip: process.platform !== 'win32'}, t => {
    const scratch = mkdtempSync(path.join(realpathSync.native(tmpdir()), 'ac-browser-native-start-'));
    t.after(() => {
      assertInside(realpathSync.native(tmpdir()), scratch);
      assert.equal(realpathSync.native(scratch), scratch);
      rmSync(scratch, {recursive: true});
    });
    const state = path.join(scratch, 'device', 'state'), work = path.join(state, 'work');
    mkdirSync(work, {recursive: true});
    assert.throws(() => prepareHostedShellProbe(state, {expectedWindowsToken: 'administrator'}));
    assert.throws(() => prepareHostedShellProbe(state, {exact: true, expectedWindowsToken: 'unknown'}));
    const sid = 'S-1-5-21-100-200-300-1001';
    const {request, verify} = prepareHostedShellProbe(state, {
      exact: true, expectedWindowsToken: 'administrator', expectedWindowsSid: sid,
    });
    const nonce = /:([a-f0-9]{32}):'\+\$challenge/.exec(request.command)[1];
    assert.match(request.command, /\[IO\.Path\]::Combine\(\[Environment\]::CurrentDirectory,'ac-web-token-[a-f0-9]{32}\.proof'\)/);
    assert.doesNotMatch(request.command, /Base64/);
    assert.equal(request.command.includes(work), false);
    assert.equal(request.command.includes(sid), false);
    const challenge = '9'.repeat(32), marker = 'AC_WEB_SHELL_' + challenge;
    const browserDigest = createHash('sha256').update(marker).digest('hex');
    assert.equal(request.command.includes(challenge), false);
    const receipts = path.join(state, 'mcp-operation-receipts');
    const logs = path.join(state, 'home', '.claude-server-commander');
    mkdirSync(receipts);
    mkdirSync(logs, {recursive: true});
    const {agent_continue_operation_id: id, agent_continue_process_sha256: _, ...args} = request;
    const at = Date.now(), window = {openedAt: at - 1000, closedAt: at + 1000};
    writeFileSync(path.join(logs, 'tool-history.jsonl'), JSON.stringify({
      timestamp: new Date(at).toISOString(), toolName: 'start_process', arguments: args,
      output: {content: [{type: 'text', text: `Process started with PID 55\n${marker}\nProcess 55 has finished execution`}]},
    }) + '\n');
    writeFileSync(path.join(receipts, createHash('sha256').update(id).digest('hex') + '.admitted'),
      'admitted-exact\nprovider-reported-result\n');
    const proof = path.join(work, 'ac-web-token-' + nonce + '.proof');
    assert.equal(verify(window).childProof, 'missing');
    const claim = ({pid = 55, user = sid, elevated = 1, integrity = 12288, admin = 1, n = nonce, c = challenge} = {}) =>
      `v2:${pid}:${user}:${elevated}:${integrity}:${admin}:${n}:${c}`;
    for (const [bytes, status] of [
      ['55:administrator:' + nonce + ':' + challenge, 'invalid'],
      [claim({n: 'a'.repeat(32)}), 'invalid'],
      [claim({pid: 56}), 'pid-or-output-unconfirmed'],
      [claim({c: '8'.repeat(32)}), 'pid-or-output-unconfirmed'],
      [claim({user: sid.replace('1001', '1002')}), 'account-mismatch'],
      [claim({user: 'S-1-5-18'}), 'invalid'],
      [claim({elevated: 0}), 'token-mismatch'],
      [claim({integrity: 8192}), 'token-mismatch'],
      [claim({integrity: 16384}), 'token-mismatch'],
      [claim({admin: 0}), 'token-mismatch'],
    ]) {
      writeFileSync(proof, bytes);
      const result = verify(window);
      assert.equal(result.exactCommandCalls, 1);
      assert.equal(result.childProof, status);
      assert.equal(result.verified, false);
      assert.equal(JSON.stringify(result).includes(nonce), false);
      assert.equal(JSON.stringify(result).includes(sid), false);
    }
    writeFileSync(proof, claim());
    assert.equal(verify(window, {browserDigest: null}).verified, false);
    assert.equal(verify(window, {browserDigest: '0'.repeat(64)}).verified, false);
    assert.equal(verify(window, {browserDigest}).verified, true);
    assert.equal(verify(window, {browserDigest}).childAccountMatches, true);
    assert.equal(verify({openedAt: at - 5000, closedAt: at - 2500}).childProof, 'invalid');
  });
